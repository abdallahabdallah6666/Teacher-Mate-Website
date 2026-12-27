import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';

// Isolate test completely from production/dev Cloud SQL and disk files
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-chargily-test-'));
delete process.env.SQL_HOST;
delete process.env.SQL_USER;
delete process.env.SQL_DB_NAME;
delete process.env.SQL_PASSWORD;
delete process.env.DB_HOST;
delete process.env.DB_USER;
delete process.env.DB_NAME;
delete process.env.DB_PASS;

process.env.NODE_ENV = 'test';
process.env.PORT = '3099';
process.env.DATA_DIR = tempDataDir;
process.env.CHARGILY_SECRET_KEY = 'test_sk_mock_only_0123456789abcdef0123456789abcdef';
process.env.APP_URL = 'http://localhost:3099';
process.env.LICENSESEAT_SECRET_KEY = 'sk_placeholder_only';
process.env.LICENSESEAT_PRODUCT_SLUG = 'teacher-mate';
process.env.LICENSESEAT_PLAN_KEY_PRO = 'pro-annual';

// Start a local mock SMTP server so Nodemailer executes the real SMTP protocol end-to-end
const smtpMessages = [];
const failedSmtpRecipients = new Set();
let failNextSmtpForRecipient = null;

function decodeQuotedPrintable(str) {
  return str
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function decodeMimeRaw(raw) {
  // Extract raw headers + body (decode quoted-printable & base64 MIME chunks for assertions)
  const parts = raw.split(/\r?\n\r?\n/);
  const decodedParts = parts.map((chunk) => {
    const trimmed = chunk.trim();
    if (/^[A-Za-z0-9+/=\r\n]{40,}$/.test(trimmed) && !trimmed.includes(' ')) {
      try {
        return Buffer.from(trimmed.replace(/\r?\n/g, ''), 'base64').toString('utf8');
      } catch {
        return chunk;
      }
    }
    return decodeQuotedPrintable(chunk);
  });
  return decodedParts.join('\n');
}

function startMockSmtpServer() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      let buffer = '';
      let inData = false;
      let dataLines = [];
      let mailFrom = '';
      let rcptTo = [];

      socket.write('220 mock-smtp.local ESMTP Ready\r\n');

      const handleLine = (line) => {
        if (inData) {
          if (line === '.') {
            inData = false;
            const raw = dataLines.join('\r\n');
            dataLines = [];
            const shouldFail =
              failNextSmtpForRecipient &&
              rcptTo.some((r) => r.includes(failNextSmtpForRecipient)) &&
              !failedSmtpRecipients.has(failNextSmtpForRecipient);
            if (shouldFail) {
              failedSmtpRecipients.add(failNextSmtpForRecipient);
              socket.write('450 4.2.1 Temporary SMTP failure simulated\r\n');
            } else {
              smtpMessages.push({
                from: mailFrom,
                to: [...rcptTo],
                raw,
                decoded: decodeMimeRaw(raw),
              });
              socket.write('250 2.0.0 OK queued as mock-msg-' + smtpMessages.length + '\r\n');
            }
            mailFrom = '';
            rcptTo = [];
            return;
          }
          dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          return;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('AUTH LOGIN')) {
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          mailFrom = line.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          rcptTo.push(line.slice(8).trim().toLowerCase());
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'RSET') {
          mailFrom = '';
          rcptTo = [];
          inData = false;
          dataLines = [];
          socket.write('250 2.0.0 OK\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else if (upper.startsWith('NOOP')) {
          socket.write('250 2.0.0 OK\r\n');
        } else {
          // Handle AUTH LOGIN username/password responses
          socket.write('235 2.7.0 Authentication successful\r\n');
        }
      };

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          handleLine(line);
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

const mockSmtp = await startMockSmtpServer();
process.env.SMTP_SERVICE = 'custom';
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = String(mockSmtp.port);
process.env.SMTP_SECURE = 'false';
process.env.SMTP_USER = 'mock-sender@example.invalid';
process.env.SMTP_PASS = 'mock-smtp-password';
process.env.SMTP_FROM_NAME = 'Teacher Mate DZ Test';
process.env.SMTP_FROM_EMAIL = 'mock-sender@example.invalid';

const externalRequests = [];
const unknownLicenseOrders = new Set();
let checkoutCount = 0;
let failNextCheckout = false;

globalThis.fetch = async (url, init = {}) => {
  const request = { url: String(url), init };
  externalRequests.push(request);
  if (
    request.url === 'https://pay.chargily.net/test/api/v2/checkouts' ||
    request.url === 'https://pay.chargily.net/api/v2/checkouts'
  ) {
    if (failNextCheckout) {
      failNextCheckout = false;
      throw new Error('simulated checkout timeout');
    }
    checkoutCount += 1;
    return jsonResponse(201, {
      id: `checkout-test-${checkoutCount}`,
      status: 'pending',
      checkout_url: `https://pay.chargily.dz/test/checkouts/checkout-test-${checkoutCount}/pay`,
    });
  }
  if (request.url.includes('/api/v2/checkouts/')) {
    return jsonResponse(200, {
      id: 'checkout-test-1',
      status: 'pending',
    });
  }
  if (request.url === 'https://licenseseat.com/api/v1/products/teacher-mate/licenses') {
    const licenseBody = JSON.parse(init.body);
    if (unknownLicenseOrders.has(licenseBody.metadata.order_id)) {
      throw new Error('simulated LicenseSeat timeout');
    }
    return jsonResponse(201, {
      object: 'license',
      license: {
        id: 'license-seat-test-1',
        key: 'LS-TEST-1234-5678',
        plan_key: 'pro-annual',
        expires_at: '2027-09-25T00:00:00Z',
        seat_limit: 3,
      },
    });
  }
  if (request.url === 'https://licenseseat.com/api/v1/products/teacher-mate/licenses/validate') {
    const body = JSON.parse(init.body);
    return jsonResponse(200, {
      object: 'validation_result',
      valid: body.license_key === 'LS-TEST-1234-5678',
      license: {
        key: body.license_key,
        plan_key: 'pro-annual',
        expires_at: '2027-09-25T00:00:00Z',
      },
    });
  }
  throw new Error(`Unexpected outbound request in mock test: ${request.url}`);
};

function jsonResponse(status, data) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

await import('../server.ts');

function request(method, reqPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined ? '' : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: 3099,
        path: reqPath,
        method,
        headers: {
          ...(payload.length
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on('error', reject);
    if (payload.length) req.write(payload);
    req.end();
  });
}

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const result = await request('GET', '/api/health');
      if (result.status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('server did not start');
}

function cleanup() {
  try {
    mockSmtp.server.close();
  } catch {}
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {}
}

try {
  await waitForServer();

  // 1. User Registration (must stay trial until payment succeeds)
  const registration = await request('POST', '/api/auth/register', {
    firstName: 'Test',
    lastName: 'Teacher',
    fullName: 'Test Teacher',
    email: 'licenseseat-test@example.invalid',
    password: 'not-a-real-password',
    primaryGrade: '4AP',
  });
  assert.equal(registration.status, 200, registration.body);
  assert.equal(
    JSON.parse(registration.body).user.licenseStatus,
    'trial',
    'signup must not activate before payment',
  );

  // Confirm registration admin notification arrives over SMTP without password hash (register fires it async)
  for (let i = 0; i < 40; i += 1) {
    if (smtpMessages.some((m) => m.to.some((t) => t.includes('abdallahbourrich66@gmail.com')))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(
    smtpMessages.some((m) => m.to.some((t) => t.includes('abdallahbourrich66@gmail.com'))),
    'admin notification email must be sent on account creation',
  );
  for (const m of smtpMessages) {
    assert.ok(!m.raw.includes('scrypt$'), 'outbound SMTP email must never contain password hash');
  }
  const smtpCountAfterSignup = smtpMessages.length;

  // 2. Chargily Checkout Creation + Idempotent Retry
  const firstOrderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const firstCheckoutRequest = {
    planId: 'pro',
    userEmail: 'licenseseat-test@example.invalid',
    userName: 'Test Teacher',
    orderId: firstOrderId,
  };
  const checkoutResponse = await request('POST', '/api/checkout/chargily', firstCheckoutRequest);
  assert.equal(checkoutResponse.status, 200, checkoutResponse.body);
  const checkout = JSON.parse(checkoutResponse.body);
  assert.equal(checkout.success, true);
  assert.equal(checkout.orderId, firstOrderId);
  assert.equal(checkout.licenseKey, undefined, 'license key must not be disclosed before paid event');
  assert.equal(externalRequests[0].url, 'https://pay.chargily.net/test/api/v2/checkouts');
  const checkoutPayload = JSON.parse(externalRequests[0].init.body);
  assert.equal(checkoutPayload.amount, 3000, 'default Pro plan price must be 3000 DZD');
  assert.equal(checkoutPayload.currency, 'dzd');
  assert.match(checkoutPayload.webhook_endpoint, /\/api\/webhooks\/chargily$/);
  assert.equal(checkoutPayload.metadata.orderId, checkout.orderId);

  const retrySameCheckout = await request('POST', '/api/checkout/chargily', firstCheckoutRequest);
  assert.equal(retrySameCheckout.status, 200);
  assert.equal(JSON.parse(retrySameCheckout.body).checkoutUrl, checkout.checkoutUrl);
  assert.equal(checkoutCount, 1, 'retrying an active checkout must not create another checkout');

  let status = await request('GET', `/api/checkout/chargily/status/${checkout.orderId}`);
  assert.equal(JSON.parse(status.body).status, 'pending');
  assert.equal(JSON.parse(status.body).emailSent, false);

  // 3. Chargily Webhook Signature Verification + LicenseSeat Issuance + SMTP Delivery
  const event = {
    id: 'event-test-123',
    entity: 'event',
    type: 'checkout.paid',
    data: {
      id: 'checkout-test-1',
      entity: 'checkout',
      amount: 3000,
      currency: 'dzd',
      status: 'paid',
      metadata: checkoutPayload.metadata,
    },
  };
  const rawEvent = Buffer.from(JSON.stringify(event));
  const validSignature = createHmac('sha256', process.env.CHARGILY_SECRET_KEY)
    .update(rawEvent)
    .digest('hex');

  const badWebhook = await request('POST', '/api/webhooks/chargily', rawEvent, {
    signature: '0'.repeat(64),
  });
  assert.equal(badWebhook.status, 403, 'invalid webhook signatures must be rejected');

  const validWebhook = await request('POST', '/api/webhooks/chargily', rawEvent, {
    signature: validSignature,
  });
  assert.equal(validWebhook.status, 200, validWebhook.body);

  const licenseReq = externalRequests.find((r) => r.url.includes('licenseseat.com'));
  assert.ok(licenseReq, 'LicenseSeat creation request must be made');
  const licenseRequest = JSON.parse(licenseReq.init.body);
  assert.equal(licenseRequest.plan_key, 'pro-annual');
  assert.equal(licenseRequest.metadata.order_id, checkout.orderId);
  assert.equal(licenseRequest.metadata.buyer_email, 'licenseseat-test@example.invalid');

  // Verify real Nodemailer SMTP sent customer license email FIRST, then admin notification
  const paymentEmails = smtpMessages.slice(smtpCountAfterSignup);
  assert.equal(paymentEmails.length, 2, `expected customer + admin SMTP emails, got ${paymentEmails.length}`);
  assert.ok(
    paymentEmails[0].to.some((t) => t.includes('licenseseat-test@example.invalid')),
    'first payment email must go to the customer',
  );
  assert.match(paymentEmails[0].decoded, /LS-TEST-1234-5678/, 'customer email must include license key');
  assert.ok(
    paymentEmails[1].to.some((t) => t.includes('abdallahbourrich66@gmail.com')),
    'second payment email must go to admin abdallahbourrich66@gmail.com',
  );
  assert.match(paymentEmails[1].decoded, /LS-TEST-1234-5678/, 'admin email must include license key');
  assert.match(paymentEmails[1].decoded, /3,000/, 'admin email must include paid amount');
  for (const m of paymentEmails) {
    assert.ok(!m.raw.includes('scrypt$'), 'payment SMTP emails must never contain password hash');
  }

  // 4. Duplicate Webhook Deduplication
  const duplicateWebhook = await request('POST', '/api/webhooks/chargily', rawEvent, {
    signature: validSignature,
  });
  assert.equal(JSON.parse(duplicateWebhook.body).duplicate, true);
  assert.equal(smtpMessages.length, smtpCountAfterSignup + 2, 'duplicate webhook must not resend emails');

  status = await request('GET', `/api/checkout/chargily/status/${checkout.orderId}`);
  assert.equal(JSON.parse(status.body).status, 'paid');
  assert.equal(JSON.parse(status.body).licenseKey, 'LS-TEST-1234-5678');
  assert.equal(JSON.parse(status.body).emailSent, true);

  // 5. License Key Verification (valid key accepted, invalid key rejected)
  const verification = await request('POST', '/api/license/verify', {
    licenseKey: 'LS-TEST-1234-5678',
    userEmail: 'licenseseat-test@example.invalid',
  });
  assert.equal(verification.status, 200);
  assert.equal(JSON.parse(verification.body).valid, true);
  const verifyReq = externalRequests.find((r) => r.url.includes('/validate'));
  assert.ok(verifyReq, 'LicenseSeat validation request must be made');
  assert.equal(JSON.parse(verifyReq.init.body).license_key, 'LS-TEST-1234-5678');

  const badVerification = await request('POST', '/api/license/verify', {
    licenseKey: 'INVALID-KEY-0000',
  });
  assert.equal(badVerification.status, 400);
  assert.equal(JSON.parse(badVerification.body).valid, false);

  // 6. Ambiguous Chargily Checkout Timeout Deduplication
  const ambiguousCheckoutId = '11111111-1111-4111-8111-111111111111';
  failNextCheckout = true;
  const timedOutCheckout = await request('POST', '/api/checkout/chargily', {
    planId: 'pro',
    userEmail: 'checkout-retry@example.invalid',
    userName: 'Checkout Retry',
    orderId: ambiguousCheckoutId,
  });
  assert.equal(timedOutCheckout.status, 502);
  assert.equal(JSON.parse(timedOutCheckout.body).orderId, ambiguousCheckoutId);
  const checkoutCallsAfterTimeout = externalRequests.filter((item) =>
    item.url.includes('/checkouts'),
  ).length;
  const duplicateTimedOutCheckout = await request('POST', '/api/checkout/chargily', {
    planId: 'pro',
    userEmail: 'checkout-retry@example.invalid',
    userName: 'Checkout Retry',
    orderId: ambiguousCheckoutId,
  });
  assert.equal(duplicateTimedOutCheckout.status, 409);
  assert.equal(JSON.parse(duplicateTimedOutCheckout.body).needsSupport, true);
  assert.equal(
    externalRequests.filter((item) => item.url.includes('/checkouts')).length,
    checkoutCallsAfterTimeout,
    'ambiguous checkout must not be created again',
  );

  // 7. Ambiguous LicenseSeat Timeout -> Manual Reconciliation (no blind retry)
  const unknownLicenseCheckoutResponse = await request('POST', '/api/checkout/chargily', {
    planId: 'pro',
    userEmail: 'license-unknown@example.invalid',
    userName: 'Unknown License',
  });
  const unknownLicenseCheckout = JSON.parse(unknownLicenseCheckoutResponse.body);
  const unknownLicenseCreate = externalRequests.filter((item) =>
    item.url.endsWith('/licenses'),
  ).length;
  unknownLicenseOrders.add(unknownLicenseCheckout.orderId);
  const unknownLicensePayload = externalRequests.findLast((item) =>
    item.url.endsWith('/api/v2/checkouts'),
  );
  const unknownLicenseEvent = {
    id: 'event-license-unknown',
    type: 'checkout.paid',
    data: {
      id: 'checkout-test-2',
      amount: 3000,
      currency: 'dzd',
      status: 'paid',
      metadata: JSON.parse(unknownLicensePayload.init.body).metadata,
    },
  };
  const unknownLicenseRaw = Buffer.from(JSON.stringify(unknownLicenseEvent));
  const unknownLicenseSig = createHmac('sha256', process.env.CHARGILY_SECRET_KEY)
    .update(unknownLicenseRaw)
    .digest('hex');
  const unknownLicenseWebhook = await request('POST', '/api/webhooks/chargily', unknownLicenseRaw, {
    signature: unknownLicenseSig,
  });
  assert.equal(unknownLicenseWebhook.status, 200);
  status = await request('GET', `/api/checkout/chargily/status/${unknownLicenseCheckout.orderId}`);
  assert.equal(JSON.parse(status.body).needsSupport, true);
  unknownLicenseEvent.id = 'event-license-unknown-redelivery';
  const unknownLicenseReplayRaw = Buffer.from(JSON.stringify(unknownLicenseEvent));
  const unknownLicenseReplaySig = createHmac('sha256', process.env.CHARGILY_SECRET_KEY)
    .update(unknownLicenseReplayRaw)
    .digest('hex');
  await request('POST', '/api/webhooks/chargily', unknownLicenseReplayRaw, {
    signature: unknownLicenseReplaySig,
  });
  assert.equal(
    externalRequests.filter((item) => item.url.endsWith('/licenses')).length,
    unknownLicenseCreate + 1,
    'ambiguous LicenseSeat creation must not be retried blindly',
  );

  // 8. Temporary SMTP Failure -> Safe Retry Without Recreating License
  const retryEmailResponse = await request('POST', '/api/checkout/chargily', {
    planId: 'pro',
    userEmail: 'email-retry@example.invalid',
    userName: 'Email Retry',
  });
  const retryEmailCheckout = JSON.parse(retryEmailResponse.body);
  const retryEmailCreate = externalRequests.filter((item) =>
    item.url.endsWith('/licenses'),
  ).length;
  const retryEmailPayload = externalRequests.findLast((item) =>
    item.url.endsWith('/api/v2/checkouts'),
  );
  const retryEmailEvent = {
    id: 'event-email-retry',
    type: 'checkout.paid',
    data: {
      id: 'checkout-test-3',
      amount: 3000,
      currency: 'dzd',
      status: 'paid',
      metadata: JSON.parse(retryEmailPayload.init.body).metadata,
    },
  };
  const retryEmailRaw = Buffer.from(JSON.stringify(retryEmailEvent));
  const retryEmailSig = createHmac('sha256', process.env.CHARGILY_SECRET_KEY)
    .update(retryEmailRaw)
    .digest('hex');
  failNextSmtpForRecipient = 'email-retry@example.invalid';
  const failedEmailAttempt = await request('POST', '/api/webhooks/chargily', retryEmailRaw, {
    signature: retryEmailSig,
  });
  assert.equal(failedEmailAttempt.status, 503, 'temporary SMTP failure must return 503 for retry');
  status = await request('GET', `/api/checkout/chargily/status/${retryEmailCheckout.orderId}`);
  assert.equal(JSON.parse(status.body).emailSent, false, 'emailSent must stay false after SMTP failure');

  const successfulEmailRetry = await request('POST', '/api/webhooks/chargily', retryEmailRaw, {
    signature: retryEmailSig,
  });
  assert.equal(successfulEmailRetry.status, 200, successfulEmailRetry.body);
  assert.equal(
    externalRequests.filter((item) => item.url.endsWith('/licenses')).length,
    retryEmailCreate + 1,
    'email retry must not recreate the license',
  );
  status = await request('GET', `/api/checkout/chargily/status/${retryEmailCheckout.orderId}`);
  assert.equal(JSON.parse(status.body).emailSent, true);
  assert.ok(
    smtpMessages.some((m) => m.to.some((t) => t.includes('email-retry@example.invalid'))),
    'retried customer license email must be delivered over SMTP',
  );

  // 9. Failed Checkout Webhook Marks Order Failed
  const failedOrderRes = await request('POST', '/api/checkout/chargily', {
    planId: 'pro',
    userEmail: 'failed-pay@example.invalid',
    userName: 'Failed Payment',
  });
  const failedOrder = JSON.parse(failedOrderRes.body);
  const failedCheckoutPayload = externalRequests.findLast((item) =>
    item.url.endsWith('/api/v2/checkouts'),
  );
  const failedEvent = {
    id: 'event-checkout-failed',
    type: 'checkout.failed',
    data: {
      id: 'checkout-test-4',
      status: 'failed',
      metadata: JSON.parse(failedCheckoutPayload.init.body).metadata,
    },
  };
  const failedRaw = Buffer.from(JSON.stringify(failedEvent));
  const failedSig = createHmac('sha256', process.env.CHARGILY_SECRET_KEY)
    .update(failedRaw)
    .digest('hex');
  const failedWebhookRes = await request('POST', '/api/webhooks/chargily', failedRaw, {
    signature: failedSig,
  });
  assert.equal(failedWebhookRes.status, 200);
  status = await request('GET', `/api/checkout/chargily/status/${failedOrder.orderId}`);
  assert.equal(JSON.parse(status.body).status, 'failed');

  console.log(
    `PASS: All 9 workflow checks succeeded (${smtpMessages.length} real Nodemailer SMTP messages verified locally; zero live provider or database writes).`,
  );
  cleanup();
  process.exit(0);
} catch (err) {
  cleanup();
  console.error('FAIL:', err);
  process.exit(1);
}
