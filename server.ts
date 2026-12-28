import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import {
  sendLicenseEmailViaNodemailer,
  sendResetCodeEmailViaNodemailer,
  sendInquiryReplyEmailViaNodemailer,
  sendAdminNotificationEmailViaNodemailer,
  ADMIN_NOTIFICATION_RECIPIENT,
  escapeHtml
} from "./src/smtp.ts";
import { createHash, createHmac, randomBytes, randomUUID, randomInt, timingSafeEqual, scryptSync } from "node:crypto";
import https from "node:https";
import { createPool } from "./src/db/index.ts";
import {
  createPaymentStore,
  MemoryPaymentStore,
  definitiveCheckoutFailure,
  definitiveLicenseFailure,
  emailIdempotencyKey,
  resendRetryIsSafe,
  isStaleAttempt,
  metadataMatches,
  needsManualReconciliation,
  PAYMENT_LEASE_MS,
  PaymentOrder,
  PaymentStore,
  providerStatus,
  safeCustomerEmail,
  safeCustomerName,
  safeError
} from "./paymentStore.ts";
import { adminAuth } from "./src/lib/firebase-admin.ts";
import {
  DEFAULT_PRICING_SETTINGS,
  loadPricingSettings,
  persistPricingSettings,
  PricingSettingsData
} from "./src/db/pricing.ts";
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  loadDownloadSettings,
  persistDownloadSettings
} from "./src/db/downloads.ts";
import { DownloadSettings } from "./src/types.ts";

dotenv.config();

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").trim();
const CONFIGURED_ADMIN_SECRET = (process.env.ADMIN_SESSION_SECRET || "").trim();
const ADMIN_SESSION_SECRET = CONFIGURED_ADMIN_SECRET.length >= 32
  ? CONFIGURED_ADMIN_SECRET
  : randomBytes(32).toString("hex");
if (CONFIGURED_ADMIN_SECRET.length < 32) {
  console.warn("[Auth] ADMIN_SESSION_SECRET is missing or shorter than 32 chars; using an ephemeral in-memory secret for this process. Configure ADMIN_SESSION_SECRET in Secrets for persistent admin sessions.");
}
if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.warn("[Auth] ADMIN_EMAIL or ADMIN_PASSWORD is not configured in environment variables; configure both in Secrets for env-managed admin login.");
}

function verifyEnvSecret(supplied: string, expected: string): boolean {
  if (!supplied || !expected) return false;
  const a = createHash("sha256").update(supplied, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}
const AI_DAILY_LIMIT = Math.max(1, Number(process.env.AI_DAILY_REQUEST_LIMIT || 30));
const AI_MAX_PROMPT_CHARS = Math.min(20000, Math.max(1000, Number(process.env.AI_MAX_PROMPT_CHARS || 12000)));

function isSecureRequest(req: express.Request): boolean {
  return Boolean(
    req.secure ||
    req.get("x-forwarded-proto") === "https" ||
    process.env.NODE_ENV === "production"
  );
}

function getAdminCookieOptions(req: express.Request): express.CookieOptions {
  const secure = isSecureRequest(req);
  if (secure) {
    return {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      partitioned: true,
      path: "/api/admin",
      maxAge: 8 * 60 * 60 * 1000
    };
  }
  return {
    httpOnly: true,
    secure: false,
    sameSite: "lax",
    path: "/api/admin",
    maxAge: 8 * 60 * 60 * 1000
  };
}

function isSameOriginOrAllowed(req: express.Request): boolean {
  const origin = req.get("origin");
  if (!origin) return true; // Non-browser / same-origin requests without Origin header
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const expectedHost = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim().toLowerCase();
    return Boolean(expectedHost && originHost === expectedHost);
  } catch {
    return false;
  }
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(password, salt, 64).toString("hex")}`;
}
function verifyPassword(password: string, stored: string): boolean {
  if (!stored || !password) return false;
  if (!stored.startsWith("scrypt$")) {
    const a = Buffer.from(stored, "utf8");
    const b = Buffer.from(password, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }
  const parts = stored.split("$");
  if (parts.length !== 3) return false;
  const [, salt, expected] = parts;
  if (!salt || !expected || !/^[0-9a-f]{128}$/i.test(expected)) return false;
  const actual = scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, "hex");
  return actual.length === expectedBuffer.length && timingSafeEqual(actual, expectedBuffer);
}
function signAdminSession(email: string): string {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 8 * 60 * 60 * 1000 })).toString("base64url");
  const signature = createHmac("sha256", ADMIN_SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}
function hasValidAdminCookie(req: express.Request): boolean {
  const raw = String(req.headers.cookie || "").split(";").map(v => v.trim()).find(v => v.startsWith("tm_admin="));
  return verifyAdminSession(raw?.slice("tm_admin=".length) || "");
}
function verifyAdminSession(token: string): boolean {
  if (!token) return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  const expected = createHmac("sha256", ADMIN_SESSION_SECRET).update(payload).digest();
  const supplied = Buffer.from(signature, "base64url");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return Boolean(ADMIN_EMAIL && data.email === ADMIN_EMAIL && data.exp > Date.now());
  } catch {
    return false;
  }
}
function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!hasValidAdminCookie(req)) return res.status(401).json({ error: "Administrator authentication required." });
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !isSameOriginOrAllowed(req)) {
    return res.status(403).json({ error: "Cross-origin state-changing request rejected." });
  }
  next();
}

app.use("/api/admin", requireAdmin);

app.use(express.json({
  verify: (req, _res, buffer) => {
    (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
  }
}));

// Initialize Gemini SDK lazily / safely
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY environment variable is not configured.");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      }
    }
  });
}

// Durable Solid Database for Users, Licenses, Promo Codes, Inquiries, and Tutorials
import {
  dbUsers,
  dbLicenses,
  dbInquiries,
  dbPromoCodes,
  dbTutorials,
  persistUser,
  deleteUserFromDb,
  persistLicense,
  findLicenseKeysByEmail,
  persistPromoCode,
  deletePromoCodeFromDb,
  persistInquiry,
  deleteInquiryFromDb,
  persistTutorial,
  deleteTutorialFromDb,
  initSolidDatabase
} from "./src/db/solid-db.ts";

const dbResetCodes = new Map<string, { code: string; expiresAt: number; email: string; verified?: boolean; attempts: number }>();
let paymentStore: PaymentStore;

// Forgot Password Routes
app.post('/api/auth/forgot-password-code', async (req, res) => {
  const rawEmail = req.body?.email;
  if (typeof rawEmail !== 'string' || !rawEmail.trim().includes('@')) {
    return res.status(400).json({ error: 'Valid email is required' });
  }
  const cleanEmail = rawEmail.trim().toLowerCase();
  if (!dbUsers.has(cleanEmail)) {
    // Return generic success to avoid leaking account existence
    return res.json({ success: true });
  }
  const code = randomInt(100000, 1000000).toString();
  dbResetCodes.set(cleanEmail, { code, expiresAt: Date.now() + 10 * 60 * 1000, email: cleanEmail, attempts: 0 });
  const result = await sendResetCodeEmailViaNodemailer(cleanEmail, code);
  if (!result.success) return res.status(500).json({ error: result.error });
  res.json({ success: true });
});

app.post('/api/auth/verify-code', async (req, res) => {
  const rawEmail = req.body?.email;
  const code = req.body?.code;
  if (typeof rawEmail !== 'string' || !code) {
    return res.status(400).json({ error: 'Invalid or expired code' });
  }
  const cleanEmail = rawEmail.trim().toLowerCase();
  const resetData = dbResetCodes.get(cleanEmail);
  if (!resetData || resetData.expiresAt < Date.now() || resetData.attempts >= 5) {
    return res.status(400).json({ error: 'Invalid or expired code' });
  }
  if (String(resetData.code) !== String(code)) {
    resetData.attempts += 1;
    return res.status(400).json({ error: 'Invalid or expired code' });
  }

  resetData.verified = true;
  dbResetCodes.set(cleanEmail, resetData);
  res.json({ success: true });
});

app.post('/api/auth/reset-password', async (req, res) => {
  const rawEmail = req.body?.email;
  const { code, newPassword } = req.body || {};
  if (typeof rawEmail !== 'string' || !code) {
    return res.status(400).json({ error: 'Invalid verification' });
  }
  const cleanEmail = rawEmail.trim().toLowerCase();
  const resetData = dbResetCodes.get(cleanEmail);
  if (!resetData || resetData.expiresAt < Date.now() || String(resetData.code) !== String(code) || !resetData.verified) {
    return res.status(400).json({ error: 'Invalid or expired verification' });
  }

  if (typeof newPassword !== 'string' || newPassword.length < 12) {
    return res.status(400).json({ error: 'Password must be at least 12 characters.' });
  }

  try {
    // Update password in local DB and solid PostgreSQL
    const user = dbUsers.get(cleanEmail);
    if (!user) {
      dbResetCodes.delete(cleanEmail);
      return res.status(400).json({ error: 'Invalid verification' });
    }
    user.password = hashPassword(newPassword);
    dbUsers.set(cleanEmail, user);
    await persistUser(user);

    dbResetCodes.delete(cleanEmail);

    const updatedUser = dbUsers.get(cleanEmail);
    res.json({ user: { ...updatedUser, password: undefined } });
  } catch (e: any) {
    console.error('[Auth] Password reset failed:', e);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// Note: Solid Database will be booted asynchronously in startServer()

// Promo Code Endpoints
app.get("/api/admin/promos", (req, res) => {
  res.json({ promos: Array.from(dbPromoCodes.values()) });
});

app.post("/api/admin/promos", async (req, res) => {
  const { code, discountPercent, maxUses, expirationDate, isActive } = req.body;
  if (!code || !discountPercent) return res.status(400).json({ error: "Code and discount are required." });
  
  const cleanCode = code.trim().toUpperCase();
  if (dbPromoCodes.has(cleanCode)) {
    return res.status(400).json({ error: `Promo code ${cleanCode} already exists.` });
  }

  const promo = {
    code: cleanCode,
    discountPercent: Math.min(100, Math.max(1, Number(discountPercent))),
    isActive: isActive !== undefined ? (isActive ? 1 : 0) : 1,
    maxUses: maxUses !== undefined && maxUses !== '' && maxUses !== null ? Number(maxUses) : null,
    expirationDate: expirationDate || null,
    uses: 0,
    createdAt: new Date().toISOString()
  };
  await persistPromoCode(promo);
  res.json({ success: true, promo });
});

app.put("/api/admin/promos/:code", async (req, res) => {
  const codeParam = (req.params.code || "").toUpperCase();
  const existing = dbPromoCodes.get(codeParam);
  if (!existing) {
    return res.status(404).json({ error: "Promo code not found" });
  }

  const { discountPercent, maxUses, expirationDate, isActive, newCode } = req.body;
  const updatedCode = newCode ? newCode.trim().toUpperCase() : codeParam;

  if (discountPercent !== undefined && (isNaN(Number(discountPercent)) || Number(discountPercent) <= 0 || Number(discountPercent) > 100)) {
    return res.status(400).json({ error: "Discount percentage must be between 1 and 100." });
  }

  if (updatedCode !== codeParam && dbPromoCodes.has(updatedCode)) {
    return res.status(400).json({ error: `Promo code ${updatedCode} already exists.` });
  }

  const updatedPromo = {
    ...existing,
    code: updatedCode,
    discountPercent: discountPercent !== undefined ? Math.min(100, Math.max(1, Number(discountPercent))) : existing.discountPercent,
    maxUses: maxUses !== undefined && maxUses !== '' && maxUses !== null ? Number(maxUses) : null,
    expirationDate: expirationDate !== undefined ? (expirationDate ? expirationDate : null) : existing.expirationDate,
    isActive: isActive !== undefined ? (isActive ? 1 : 0) : existing.isActive,
    updatedAt: new Date().toISOString()
  };

  if (updatedCode !== codeParam) {
    await deletePromoCodeFromDb(codeParam);
  }
  await persistPromoCode(updatedPromo);

  res.json({ success: true, promo: updatedPromo });
});

app.delete("/api/admin/promos/:code", async (req, res) => {
  const rawParam = decodeURIComponent(req.params.code || "").trim().toUpperCase();
  let targetKey: string | null = null;
  for (const key of dbPromoCodes.keys()) {
    if (key.trim().toUpperCase() === rawParam) {
      targetKey = key;
      break;
    }
  }

  if (!targetKey && !dbPromoCodes.has(rawParam)) {
    return res.status(404).json({ error: `Promo code "${rawParam}" not found` });
  }

  const keyToDelete = targetKey || rawParam;
  await deletePromoCodeFromDb(keyToDelete);
  console.log(`[Admin] Deleted promo code from PostgreSQL: ${keyToDelete}`);
  res.json({ success: true, message: `Promo code "${keyToDelete}" deleted successfully.` });
});

// Alternative POST endpoints for deletion to avoid iframe/proxy DELETE restrictions
app.post("/api/admin/promos/:code/delete", async (req, res) => {
  const rawParam = decodeURIComponent(req.params.code || "").trim().toUpperCase();
  let targetKey: string | null = null;
  for (const key of dbPromoCodes.keys()) {
    if (key.trim().toUpperCase() === rawParam) {
      targetKey = key;
      break;
    }
  }

  if (!targetKey && !dbPromoCodes.has(rawParam)) {
    return res.status(404).json({ error: `Promo code "${rawParam}" not found` });
  }

  const keyToDelete = targetKey || rawParam;
  await deletePromoCodeFromDb(keyToDelete);
  console.log(`[Admin] Deleted promo code via POST from PostgreSQL: ${keyToDelete}`);
  res.json({ success: true, message: `Promo code "${keyToDelete}" deleted successfully.` });
});

app.post("/api/admin/promos/delete", async (req, res) => {
  const rawParam = decodeURIComponent(req.body.code || "").trim().toUpperCase();
  let targetKey: string | null = null;
  for (const key of dbPromoCodes.keys()) {
    if (key.trim().toUpperCase() === rawParam) {
      targetKey = key;
      break;
    }
  }

  if (!targetKey && !dbPromoCodes.has(rawParam)) {
    return res.status(404).json({ error: `Promo code "${rawParam}" not found` });
  }

  const keyToDelete = targetKey || rawParam;
  await deletePromoCodeFromDb(keyToDelete);
  console.log(`[Admin] Deleted promo code via POST /delete from PostgreSQL: ${keyToDelete}`);
  res.json({ success: true, message: `Promo code "${keyToDelete}" deleted successfully.` });
});

app.post("/api/promos/validate", (req, res) => {
  const code = typeof req.body?.code === "string" ? req.body.code.trim().toUpperCase() : "";
  if (!code) {
    return res.status(400).json({ error: "Invalid or expired promo code" });
  }
  const promo = dbPromoCodes.get(code);
  if (!promo || !promo.isActive || (promo.maxUses && promo.uses >= promo.maxUses) || (promo.expirationDate && new Date(promo.expirationDate) < new Date())) {
    return res.status(400).json({ error: "Invalid or expired promo code" });
  }
  res.json({ success: true, promo });
});

// Initial Tutorials (empty by default)
const seedTutorials: any[] = [];
seedTutorials.forEach(t => dbTutorials.set(t.id, t));

// All license keys are issued exclusively through LicenseSeat API (never mock/local keys).

// ================= API ROUTES =================

// Health check
app.get("/api/health", async (_req, res) => {
  try {
    await paymentStore.ping();
    res.json({ status: "ok", service: "Teacher Companion Algeria Backend", paymentStorage: 'ready' });
  } catch {
    res.status(503).json({ status: "unavailable", service: "Teacher Companion Algeria Backend", paymentStorage: 'unavailable' });
  }
});

// Authentication endpoints
// Account creation is deferred until Chargily payment succeeds (see /api/checkout/chargily, status poll, and webhook).
app.post("/api/auth/register", async (_req, res) => {
  return res.status(402).json({
    error: "Payment is required to create an account. Your account is created only after your Chargily payment succeeds."
  });
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== "string" || typeof password !== "string") return res.status(400).json({ error: "Invalid credentials." });
  const cleanEmail = email.trim().toLowerCase();

  // Env-configured admin credentials always take precedence when both ADMIN_EMAIL and ADMIN_PASSWORD are set.
  if (ADMIN_EMAIL && ADMIN_PASSWORD && cleanEmail === ADMIN_EMAIL) {
    if (!verifyEnvSecret(password, ADMIN_PASSWORD)) {
      return res.status(401).json({ error: "Invalid email or password." });
    }
    let adminUser = dbUsers.get(cleanEmail);
    if (!adminUser) {
      adminUser = {
        id: "user-admin-env",
        firstName: "Admin",
        lastName: "",
        fullName: "Administrator",
        email: cleanEmail,
        password: hashPassword(ADMIN_PASSWORD),
        role: "admin",
        wilaya: "16 - الجزائر",
        schoolName: "Teacher Mate DZ",
        primaryGrade: "4AP",
        licenseStatus: "active",
        licensePlan: "pro",
        createdAt: new Date().toISOString()
      };
      await persistUser(adminUser);
    } else if (adminUser.role !== "admin" || !verifyPassword(ADMIN_PASSWORD, String(adminUser.password || ""))) {
      adminUser.role = "admin";
      adminUser.isBlocked = false;
      adminUser.password = hashPassword(ADMIN_PASSWORD);
      await persistUser(adminUser);
    }
    const token = signAdminSession(cleanEmail);
    res.cookie("tm_admin", token, getAdminCookieOptions(req));
    return res.json({ user: { ...adminUser, password: undefined }, isAdmin: true });
  }

  const user = dbUsers.get(cleanEmail);
  if (!user || user.isBlocked || !verifyPassword(password, String(user.password || ""))) {
    return res.status(401).json({ error: "Invalid email or password." });
  }
  if (!String(user.password || "").startsWith("scrypt$")) {
    user.password = hashPassword(password);
    await persistUser(user);
  }
  const isAdmin = Boolean(ADMIN_EMAIL && cleanEmail === ADMIN_EMAIL && user.role === "admin");
  if (isAdmin) {
    const token = signAdminSession(cleanEmail);
    res.cookie("tm_admin", token, getAdminCookieOptions(req));
  }
  return res.json({ user: { ...user, password: undefined }, isAdmin });
});

app.post("/api/auth/admin-logout", (req, res) => {
  const { maxAge: _omit, ...clearOpts } = getAdminCookieOptions(req);
  res.clearCookie("tm_admin", clearOpts);
  res.json({ success: true });
});

app.post("/api/auth/firebase-sync", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication token required.' });
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      return res.status(401).json({ error: 'Authentication token required.' });
    }

    let decoded;
    try {
      decoded = await adminAuth.verifyIdToken(token);
    } catch (authErr) {
      console.warn('Firebase ID token verification failed:', safeError(authErr));
      return res.status(401).json({ error: 'Invalid or expired authentication token.' });
    }

    const email = (decoded.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'Verified account email is required.' });
    }
    const displayName = (decoded.name || (typeof req.body?.displayName === 'string' ? req.body.displayName : '') || 'Teacher').trim();
    const uid = decoded.uid;

    let existingUser = dbUsers.get(email);
    if (!existingUser) {
      const parts = displayName.split(' ');
      const firstName = parts[0] || 'Teacher';
      const lastName = parts.slice(1).join(' ') || 'Educator';

      existingUser = {
        id: uid || `user-${Date.now()}`,
        firstName,
        lastName,
        fullName: displayName,
        email,
        role: 'user',
        wilaya: '16 - الجزائر',
        schoolName: 'مدرسة ابتدائية',
        primaryGrade: '4AP',
        licenseStatus: 'trial',
        licensePlan: 'pro',
        createdAt: new Date().toISOString()
      };
      await persistUser(existingUser);
    }

    return res.json({ success: true, user: { ...existingUser, password: undefined } });
  } catch (error: any) {
    console.error('Error in /api/auth/firebase-sync:', error);
    return res.status(500).json({ error: 'Failed to sync user profile' });
  }
});

// Tutorials Endpoints (Hub Video Guides)
app.get("/api/tutorials", (req, res) => {
  res.json({ tutorials: Array.from(dbTutorials.values()) });
});

// Support Inquiries endpoints (Customer Area & SOS System)
app.get("/api/inquiries", (req, res) => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  const list = Array.from(dbInquiries.values());
  if (email) {
    const userInquiries = list.filter(i => String(i.userEmail || '').trim().toLowerCase() === email);
    return res.json({ inquiries: userInquiries });
  }
  if (!hasValidAdminCookie(req)) {
    return res.status(401).json({ error: "Administrator authentication required." });
  }
  res.json({ inquiries: list });
});

app.post("/api/inquiries", async (req, res) => {
  const { userId, userEmail, userName, wilaya, subject, category, message, isSOS } = req.body;
  if (!userEmail || !subject || !message) {
    return res.status(400).json({ error: "البريد الإلكتروني، الموضوع، ونور الرسالة مطلوبة" });
  }

  const isUrgent = !!isSOS;
  const inquiryCategory = isUrgent ? '🚨 بلاغ عاجل جداً (SOS Priority)' : (category || 'استفسار عن التفعيل');

  const newInquiry = {
    id: `inq-${Date.now()}`,
    userId: userId || 'guest',
    userEmail,
    userName: userName || 'أستاذ مجهول',
    wilaya: wilaya || '16 - الجزائر',
    subject: isUrgent ? `🚨 [طوارئ SOS] ${subject}` : subject,
    category: inquiryCategory,
    message,
    status: 'pending',
    isSOS: isUrgent,
    priority: isUrgent ? 'urgent' : 'normal',
    createdAt: new Date().toISOString()
  };

  await persistInquiry(newInquiry);
  res.json({
    success: true,
    inquiry: newInquiry,
    message: isUrgent
      ? 'تم رفع بلاغ طوارئ SOS بنجاح! تم إخطار فريق الدعم الفني كأولوية قصوى وسيتم الرد عليك فورياً.'
      : 'تم إرسال استفسارك بنجاح إلى فريق الدعم الفني'
  });
});

// Admin endpoints

// Stats & Analytics overview
app.get("/api/admin/stats", (req, res) => {
  const licenses = Array.from(dbLicenses.values());
  const users = Array.from(dbUsers.values());
  const inquiries = Array.from(dbInquiries.values());

  const totalSalesDZD = licenses.reduce(
    (sum, l) => sum + (l.amountDZD !== undefined && l.amountDZD !== null ? Number(l.amountDZD) : 0),
    0
  );
  const activeLicensesCount = licenses.filter(l => l.status === 'active').length;
  const pendingInquiriesCount = inquiries.filter(i => i.status === 'pending').length;
  const sosInquiriesCount = inquiries.filter(i => i.isSOS && i.status === 'pending').length;

  // Monthly Sales trend data for Recharts AreaChart
  const monthlySalesData = [
    { month: 'Jan', revenue: 14500, salesCount: 5 },
    { month: 'Feb', revenue: 23200, salesCount: 8 },
    { month: 'Mar', revenue: 31900, salesCount: 11 },
    { month: 'Apr', revenue: 49300, salesCount: 17 },
    { month: 'May', revenue: 60900, salesCount: 21 },
    { month: 'Jun', revenue: 78300, salesCount: 27 },
    { month: 'Jul', revenue: 95700, salesCount: 33 },
    { month: 'Aug', revenue: totalSalesDZD, salesCount: licenses.length }
  ];

  // Sales breakdown by Wilaya for Recharts BarChart
  const salesByWilayaMap = new Map<string, number>();
  users.forEach(u => {
    const wName = u.wilaya || '16 - الجزائر';
    salesByWilayaMap.set(wName, (salesByWilayaMap.get(wName) || 0) + 1);
  });
  const salesByWilaya = Array.from(salesByWilayaMap.entries()).map(([wilaya, count]) => ({
    wilaya: wilaya.replace(/^\d+\s*-\s*/, ''),
    teachersCount: count,
    estimatedRevenue: count * 3000
  }));

  // Sales breakdown by Plan for Recharts PieChart
  const salesByPlan = [
    { name: 'Personal Yearly License (3,000 DZD)', value: licenses.length, color: '#0D9488' }
  ];

  res.json({
    totalSalesDZD,
    totalCustomers: users.length,
    activeLicensesCount,
    pendingInquiriesCount,
    sosInquiriesCount,
    monthlySalesData,
    salesByWilaya,
    salesByPlan,
    recentSales: licenses.slice(0, 10)
  });
});

// Users Management
app.get("/api/admin/users", (req, res) => {
  res.json({ users: Array.from(dbUsers.values()).map(({ password, ...user }) => user) });
});

interface IssueLicenseSeatOptions {
  email: string;
  name: string;
  planId?: string;
  idempotencyKey?: string;
  extraMetadata?: Record<string, string | number | boolean | null | undefined>;
}

interface IssuedLicenseSeatResult {
  key: string;
  id?: string;
  customerId?: string;
  expiresAt?: string;
  seatLimit: number;
  planKey: string;
}

function sanitizeMetadata(meta: Record<string, string | number | boolean | null | undefined>): Record<string, string | number | boolean> {
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === '') continue;
    clean[k] = typeof v === 'string' ? v.slice(0, 200) : v;
  }
  return clean;
}

interface LicenseSeatHttpResponse {
  status: number;
  ok: boolean;
  body: any;
}

/**
 * Performs a true server-side HTTPS request to LicenseSeat without Node 22 fetch()'s
 * automatic `Sec-Fetch-Mode: cors` header (which causes LicenseSeat Seller License API
 * endpoints like `/licenses/issue` to reject requests with 403 `server_only`).
 */
function licenseSeatHttpsRequest(
  urlStr: string,
  options: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
    timeoutMs?: number;
  }
): Promise<LicenseSeatHttpResponse> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const payload = options.body !== undefined ? JSON.stringify(options.body) : '';
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.headers || {})
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method,
        headers,
        timeout: options.timeoutMs ?? 12_000
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          const status = res.statusCode || 0;
          let body: any = {};
          if (raw.trim()) {
            try {
              body = JSON.parse(raw);
            } catch {
              body = { message: raw.slice(0, 500) };
            }
          }
          resolve({ status, ok: status >= 200 && status < 300, body });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`LicenseSeat request timed out after ${options.timeoutMs ?? 12_000}ms`));
    });
    req.on('error', reject);

    if (payload) req.write(payload);
    req.end();
  });
}

function sanitizeIdempotencyKey(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 128);
  return cleaned.length >= 8 ? cleaned : `tm-ls-${randomUUID()}`;
}

function formatLicenseSeatError(status: number, result: any): string {
  const code = typeof result?.error?.code === 'string'
    ? result.error.code
    : (typeof result?.error === 'string' ? result.error : '');
  const message = typeof result?.error?.message === 'string'
    ? result.error.message
    : (typeof result?.message === 'string' ? result.message : '');
  const requiredScope = typeof result?.required_scope === 'string' ? result.required_scope : '';

  if (code && message) {
    return `${code}: ${message}${requiredScope ? ` (required scope: ${requiredScope})` : ''}`;
  }
  return message || code || `HTTP ${status}`;
}

/**
 * Issues a REAL (non-mock, non-test) LicenseSeat license linked to the user's email as owner.
 * Calls POST /api/v1/products/{slug}/licenses/issue with scalar fields only (`plan_key`,
 * `customer_email`) via `node:https` so no `Sec-Fetch-Mode: cors` header is sent.
 * Never fabricates fallback/mock serial keys — throws the real LicenseSeat error on failure.
 */
async function issueLicenseSeatLicense(opts: IssueLicenseSeatOptions): Promise<IssuedLicenseSeatResult> {
  const secret = process.env.LICENSESEAT_SECRET_KEY?.trim();
  if (!secret) throw new Error('LICENSESEAT_SECRET_KEY is not configured.');

  const cleanEmail = String(opts.email || '').trim().toLowerCase();
  if (!safeCustomerEmail(cleanEmail)) {
    throw new Error('A valid owner email is required to issue a real LicenseSeat license.');
  }
  const productSlug = process.env.LICENSESEAT_PRODUCT_SLUG?.trim() || 'teacher-mate';
  const configuredPlanKey = getLicenseSeatPlanKey(opts.planId || 'pro');
  const issueUrl = `https://licenseseat.com/api/v1/products/${encodeURIComponent(productSlug)}/licenses/issue`;

  const candidatePlanKeys = Array.from(new Set([
    ...(configuredPlanKey ? [configuredPlanKey] : []),
    'personal-lifetime',
    'personal-yearly-license',
    'personal-yearly',
    'pro-annual',
    'pro',
    'yearly',
    'annual',
    'personal'
  ]));

  const baseIdempotencyKey = opts.idempotencyKey
    ? sanitizeIdempotencyKey(opts.idempotencyKey)
    : sanitizeIdempotencyKey(`tm-issue-${randomUUID()}`);

  let lastError: (Error & { status?: number }) | null = null;

  for (let i = 0; i < candidatePlanKeys.length; i += 1) {
    const planKey = candidatePlanKeys[i];
    const idempotencyKey = i === 0
      ? baseIdempotencyKey
      : sanitizeIdempotencyKey(`${baseIdempotencyKey}-${planKey}`);

    console.log(`[LicenseSeat] Issuing REAL license via /licenses/issue for owner "${cleanEmail}" on "${productSlug}" (plan_key: "${planKey}")`);

    // LicenseSeat Seller API /licenses/issue accepts scalar fields only (no nested metadata object).
    const response = await licenseSeatHttpsRequest(issueUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Idempotency-Key': idempotencyKey
      },
      body: {
        plan_key: planKey,
        customer_email: cleanEmail
      },
      timeoutMs: 12_000
    });

    const result = response.body || {};
    if (response.status === 200 || response.status === 201) {
      const license = result.license || result.data || result;
      const rawKey = license.key || license.license_key || license.code || result.key;
      if (typeof rawKey !== 'string' || !rawKey.trim()) {
        throw new Error('LicenseSeat returned success without a real license serial key.');
      }
      const key = rawKey.trim();
      const customerId = typeof (license.customer_id || result.customer_id || license.owner_id) === 'string'
        ? (license.customer_id || result.customer_id || license.owner_id)
        : undefined;
      console.log(`[LicenseSeat] Issued REAL license for owner "${cleanEmail}" (customer_id: ${customerId || 'n/a'}, plan "${planKey}"): ${key.slice(0, 8)}...`);
      return {
        key,
        id: typeof (license.id || result.id) === 'string' ? (license.id || result.id) : undefined,
        customerId,
        expiresAt: typeof (license.expires_at || result.expires_at) === 'string'
          ? (license.expires_at || result.expires_at)
          : undefined,
        seatLimit: Number.isInteger(license.seat_limit || license.seats || result.seat_limit)
          ? (license.seat_limit || license.seats || result.seat_limit)
          : 1,
        planKey: typeof (license.plan_key || result.plan_key) === 'string'
          ? (license.plan_key || result.plan_key)
          : planKey
      };
    }

    const errDetail = formatLicenseSeatError(response.status, result);
    const err = new Error(`LicenseSeat issue API error (${response.status}): ${errDetail}`) as Error & { status?: number };
    err.status = response.status;
    lastError = err;

    // Only retry another candidate plan key if LicenseSeat specifically says the plan was not found/unknown
    const lowerErr = errDetail.toLowerCase();
    const isPlanMismatch =
      (response.status === 404 || response.status === 422) &&
      (lowerErr.includes('plan_key') || (lowerErr.includes('plan') && !lowerErr.includes('scalar')));
    if (!isPlanMismatch) {
      throw err;
    }
  }

  throw lastError || new Error('LicenseSeat failed to issue a real license key.');
}

async function callLicenseSeatAPI(
  email: string,
  name: string,
  planId: string = 'pro',
  extraData?: { phone?: string; wilaya?: string; schoolName?: string; role?: string }
): Promise<{ key: string; expiresAt?: string; seatLimit?: number; id?: string; customerId?: string }> {
  const issued = await issueLicenseSeatLicense({
    email,
    name,
    planId,
    extraMetadata: {
      phone: extraData?.phone,
      wilaya: extraData?.wilaya,
      school: extraData?.schoolName,
      role: extraData?.role || 'teacher',
      source: 'Admin License Issue'
    }
  });
  return {
    key: issued.key,
    id: issued.id,
    customerId: issued.customerId,
    expiresAt: issued.expiresAt,
    seatLimit: issued.seatLimit
  };
}

async function revokeLicenseInLicenseSeat(
  licenseKey: string,
  reason: string = 'User account deleted by admin'
): Promise<{ success: boolean; alreadyRevoked?: boolean; notFound?: boolean; status?: number; error?: string }> {
  const cleanKey = String(licenseKey || '').trim();
  if (!cleanKey) return { success: true };

  const secret = process.env.LICENSESEAT_SECRET_KEY?.trim();
  if (!secret) {
    return { success: false, error: 'LICENSESEAT_SECRET_KEY is not configured.' };
  }
  const productSlug = process.env.LICENSESEAT_PRODUCT_SLUG?.trim() || 'teacher-mate';
  const cleanReason = String(reason || 'Revoked by admin').trim().slice(0, 250);
  const endpoint = `https://licenseseat.com/api/v1/products/${encodeURIComponent(productSlug)}/licenses/revoke`;

  console.log(`[LicenseSeat] Revoking remote license key "${cleanKey.slice(0, 8)}..." for product "${productSlug}" (Reason: ${cleanReason})`);
  try {
    let response = await licenseSeatHttpsRequest(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`
      },
      body: {
        license_key: cleanKey,
        reason: cleanReason
      },
      timeoutMs: 10_000
    });

    let result = response.body || {};
    console.log(`[LicenseSeat] Revoke response (${response.status}):`, result);

    // Retry once without optional reason if LicenseSeat rejects the reason field
    if (response.status === 422 && JSON.stringify(result).toLowerCase().includes('reason')) {
      response = await licenseSeatHttpsRequest(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`
        },
        body: {
          license_key: cleanKey
        },
        timeoutMs: 10_000
      });
      result = response.body || {};
      console.log(`[LicenseSeat] Revoke retry response (${response.status}):`, result);
    }

    if (response.status === 200 || response.status === 201 || response.status === 204) {
      return { success: true, status: response.status };
    }

    const errDetail = formatLicenseSeatError(response.status, result);
    const lowerErr = errDetail.toLowerCase();
    if (
      response.status === 409 ||
      lowerErr.includes('already_revoked') ||
      lowerErr.includes('already revoked')
    ) {
      return { success: true, alreadyRevoked: true, status: response.status };
    }

    if (response.status === 404 || lowerErr.includes('not_found') || lowerErr.includes('not found')) {
      return { success: false, notFound: true, status: response.status, error: errDetail };
    }

    return { success: false, status: response.status, error: errDetail };
  } catch (err: any) {
    console.error('[LicenseSeat] Revocation error:', err?.message || err);
    return { success: false, error: err?.message || 'Network error' };
  }
}

// --- USER LICENSE DISPATCH ---
app.post("/api/admin/users", async (req, res) => {
  const { fullName, email, password, role, wilaya, schoolName, primaryGrade, phone, licensePlan, licenseStatus, sendEmail = true } = req.body;
  if (!email || !fullName) {
    return res.status(400).json({ error: "البريد الإلكتروني والاسم الكامل مطلوبة" });
  }
  if (typeof password !== "string" || password.length < 12) {
    return res.status(400).json({ error: "A password of at least 12 characters is required." });
  }

  const cleanEmail = email.trim().toLowerCase();
  const existing = dbUsers.get(cleanEmail);
  if (existing) {
    return res.status(400).json({ error: "هذا الحساب موجود بالفعل" });
  }

  const plan = licensePlan || 'personal-lifetime';
  let lsResult;
  try {
    // Fill owner data in LicenseSeat API with the user's data from the form
    lsResult = await callLicenseSeatAPI(cleanEmail, fullName, plan, {
      phone: phone || '',
      wilaya: wilaya || '',
      schoolName: schoolName || '',
      role: role || 'user'
    });
  } catch (err: any) {
    console.error('[Admin] LicenseSeat issuance failed for user creation:', err?.message || err);
    return res.status(500).json({ error: `فشل إصدار الرخصة عبر LicenseSeat API: ${err?.message || err}` });
  }
  const newKey = lsResult.key;

  // Send license email directly to the teacher's email via Nodemailer
  let emailDelivery: { success: boolean; notConfigured?: boolean; error?: string; emailText?: string } = { success: false };
  if (sendEmail !== false) {
    emailDelivery = await sendLicenseEmailViaNodemailer({
      email: cleanEmail,
      fullName,
      licenseKey: newKey,
      planName: plan === 'personal-lifetime' ? 'Personal Lifetime License' : 'Personal Yearly License',
      schoolName: schoolName || '',
      wilaya: wilaya || '',
      expiresAt: lsResult.expiresAt
    });
  }

  const newUser = {
    id: `user-${Date.now()}`,
    fullName,
    firstName: fullName.split(' ')[0] || fullName,
    lastName: fullName.split(' ').slice(1).join(' ') || '',
    email: cleanEmail,
    password: hashPassword(password),
    role: 'user',
    phone: phone || '',
    wilaya: wilaya || '16 - الجزائر',
    schoolName: schoolName || '',
    primaryGrade: primaryGrade || '4AP',
    licenseKey: newKey,
    licenseStatus: licenseStatus || 'active',
    licensePlan: plan,
    lastEmailSentAt: emailDelivery.success ? new Date().toISOString() : undefined,
    createdAt: new Date().toISOString()
  };

  await persistUser(newUser);

  // Store complete owner data in the license record and persist to PostgreSQL
  const issuedNowIso = new Date().toISOString();
  const licenseRecord = {
    id: `lic-${Date.now()}`,
    key: newKey,
    userEmail: cleanEmail,
    userName: fullName,
    ownerEmail: cleanEmail,
    ownerName: fullName,
    phone: phone || '',
    wilaya: wilaya || '16 - الجزائر',
    schoolName: schoolName || '',
    plan: plan,
    status: licenseStatus || 'active',
    operationType: 'issued',
    issuedAt: issuedNowIso.split('T')[0],
    updatedAt: issuedNowIso,
    lastEmailSentAt: emailDelivery.success ? issuedNowIso : undefined,
    emailSent: emailDelivery.success,
    expiresAt: lsResult.expiresAt || '2027-09-01',
    paidVia: 'Manual Admin Issue (LicenseSeat API)',
    amountDZD: dbPricingSettings.plans.pro.priceDZD || 3000,
    maxDevices: lsResult.seatLimit || 1,
    operationHistory: [
      { action: 'issued', at: issuedNowIso, note: 'Admin created user with license' },
      ...(emailDelivery.success ? [{ action: 'email_sent', at: issuedNowIso, note: `Sent to ${cleanEmail}` }] : [])
    ]
  };
  await persistLicense(licenseRecord);

  // Send admin notification to abdallahbourrich66@gmail.com immediately after emailing teacher their key
  sendAdminNotificationEmailViaNodemailer({
    eventType: 'admin_user_added',
    fullName: newUser.fullName,
    email: newUser.email,
    phoneNumber: phone || '',
    wilaya: newUser.wilaya,
    schoolName: newUser.schoolName,
    primaryGrade: newUser.primaryGrade,
    licenseKey: newKey,
    licensePlan: plan,
    amountPaidDZD: licenseRecord.amountDZD || 3000,
    paidVia: 'Manual Admin Issue (LicenseSeat API)',
    timestamp: new Date().toISOString(),
    customerEmailSent: emailDelivery.success,
    customerEmailError: emailDelivery.error
  }).catch(err => console.warn('[Admin Notification Error on Admin User Add]:', err));

  res.json({
    success: true,
    user: { ...newUser, password: undefined },
    emailSent: emailDelivery.success,
    emailRecipient: cleanEmail,
    emailError: emailDelivery.error,
    notConfigured: emailDelivery.notConfigured,
    preparedEmail: emailDelivery.emailText
  });
});

app.post("/api/admin/users/:email/send-license-email", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();
  const user = dbUsers.get(cleanEmail);

  if (!user) {
    return res.status(404).json({ error: "المستخدم غير موجود" });
  }

  if (!user.licenseKey) {
    return res.status(400).json({ error: "هذا المستخدم لا يملك مفتاح ترخيص لإرساله" });
  }

  const emailDelivery = await sendLicenseEmailViaNodemailer({
    email: cleanEmail,
    fullName: user.fullName || cleanEmail,
    licenseKey: user.licenseKey,
    planName: user.licensePlan === 'personal-lifetime' ? 'Personal Lifetime License' : 'Personal Yearly License',
    schoolName: user.schoolName,
    wilaya: user.wilaya,
    expiresAt: user.expiresAt
  });

  if (emailDelivery.success) {
    const sentAt = new Date().toISOString();
    user.lastEmailSentAt = sentAt;
    await persistUser(user);
    const lic = dbLicenses.get(user.licenseKey);
    if (lic) {
      lic.lastEmailSentAt = sentAt;
      lic.emailSent = true;
      lic.updatedAt = sentAt;
      lic.operationHistory = [
        ...(Array.isArray(lic.operationHistory) ? lic.operationHistory : []),
        { action: 'email_sent', at: sentAt, note: `Resent to ${cleanEmail}` }
      ];
      await persistLicense(lic);
    }
    res.json({
      success: true,
      recipient: cleanEmail,
      message: `تم إرسال مفتاح الترخيص بنجاح إلى بريد المعلم (${cleanEmail}) عبر Nodemailer`
    });
  } else {
    res.status(emailDelivery.notConfigured ? 400 : 500).json({
      error: emailDelivery.error || "فشل إرسال البريد الإلكتروني عبر خادم SMTP",
      notConfigured: emailDelivery.notConfigured,
      preparedEmail: emailDelivery.emailText,
      recipient: cleanEmail
    });
  }
});

app.put("/api/admin/users/:email", async (req, res) => {
  const { email } = req.params;
  const cleanEmail = email.trim().toLowerCase();
  const user = dbUsers.get(cleanEmail);

  if (!user) {
    return res.status(404).json({ error: "المستخدم غير موجود" });
  }

  const { fullName, role, wilaya, schoolName, phone, licenseStatus, licensePlan } = req.body;
  if (fullName) {
    user.fullName = fullName;
    user.firstName = fullName.split(' ')[0] || fullName;
    user.lastName = fullName.split(' ').slice(1).join(' ') || '';
  }
  if (role) user.role = role;
  if (wilaya) user.wilaya = wilaya;
  if (schoolName !== undefined) user.schoolName = schoolName;
  if (phone !== undefined) user.phone = phone;
  const prevStatus = user.licenseStatus;
  const prevPlan = user.licensePlan;
  if (licenseStatus) user.licenseStatus = licenseStatus;
  if (licensePlan) user.licensePlan = licensePlan;

  await persistUser(user);

  // Sync status/plan updates into Licenses & Sales audit log
  if (user.licenseKey && (prevStatus !== user.licenseStatus || prevPlan !== user.licensePlan)) {
    const updateNowIso = new Date().toISOString();
    const existingLic = dbLicenses.get(user.licenseKey);
    const note = `Updated: status ${prevStatus || 'n/a'} → ${user.licenseStatus}, plan ${prevPlan || 'n/a'} → ${user.licensePlan}`;
    if (existingLic) {
      if (licenseStatus) existingLic.status = licenseStatus;
      if (licensePlan) existingLic.plan = licensePlan;
      existingLic.operationType = 'updated';
      existingLic.updatedAt = updateNowIso;
      existingLic.operationHistory = [
        ...(Array.isArray(existingLic.operationHistory) ? existingLic.operationHistory : []),
        { action: 'updated', at: updateNowIso, note }
      ];
      await persistLicense(existingLic);
    } else {
      await persistLicense({
        id: `lic-upd-${Date.now()}`,
        key: user.licenseKey,
        userEmail: cleanEmail,
        userName: user.fullName || cleanEmail,
        ownerEmail: cleanEmail,
        ownerName: user.fullName || cleanEmail,
        plan: user.licensePlan || 'pro',
        status: user.licenseStatus || 'active',
        operationType: 'updated',
        issuedAt: updateNowIso.split('T')[0],
        updatedAt: updateNowIso,
        expiresAt: user.expiresAt || '2027-09-01',
        paidVia: 'Admin License Update',
        amountDZD: 0,
        maxDevices: user.maxDevices || 1,
        operationHistory: [{ action: 'updated', at: updateNowIso, note }]
      });
    }
  }

  res.json({ success: true, user: { ...user, password: undefined } });
});

async function internalDeleteUser(cleanEmail: string) {
  if (cleanEmail === 'abdallahbourrich66@gmail.com') {
    return { status: 400, error: "لا يمكن حذف حساب المسؤول الرئيسي" };
  }

  const user = dbUsers.get(cleanEmail);
  if (!user) {
    return { status: 404, error: "المستخدم غير موجود" };
  }

  // Gather all unique license keys linked to this user across memory and PostgreSQL
  const keySet = new Set<string>();
  if (typeof user.licenseKey === 'string' && user.licenseKey.trim()) {
    keySet.add(user.licenseKey.trim());
  }
  const dbKeys = await findLicenseKeysByEmail(cleanEmail);
  for (const k of dbKeys) {
    if (k && k.trim()) keySet.add(k.trim());
  }
  const keysToRevoke = Array.from(keySet);

  // Revoke each license in LicenseSeat FIRST before deleting the account
  const revocationResults: Array<{
    key: string;
    success: boolean;
    alreadyRevoked?: boolean;
    notFound?: boolean;
    error?: string;
  }> = [];
  const failedRevocations: Array<{ key: string; error?: string }> = [];

  for (const key of keysToRevoke) {
    console.log(`[Admin] Revoking remote license ${key.slice(0, 8)}... for deleted user ${cleanEmail} via LicenseSeat API...`);
    const revokeRes = await revokeLicenseInLicenseSeat(
      key,
      `Account for ${cleanEmail} (${user.fullName || ''}) deleted by admin`
    );
    revocationResults.push({
      key,
      success: revokeRes.success,
      alreadyRevoked: revokeRes.alreadyRevoked,
      notFound: revokeRes.notFound,
      error: revokeRes.error
    });

    if (!revokeRes.success && !revokeRes.notFound) {
      failedRevocations.push({ key, error: revokeRes.error });
      continue;
    }

    // Record the revocation in dbLicenses + PostgreSQL (preserving full audit trail)
    const revokeNowIso = new Date().toISOString();
    const lic = dbLicenses.get(key);
    const revokeNote = revokeRes.alreadyRevoked
      ? `User deleted (${cleanEmail}) — already revoked in LicenseSeat`
      : revokeRes.notFound
        ? `User deleted (${cleanEmail}) — key not found in LicenseSeat`
        : `User deleted (${cleanEmail}) — revoked in LicenseSeat`;
    if (lic) {
      lic.status = 'revoked';
      lic.operationType = 'revoked';
      lic.revokedAt = revokeNowIso;
      lic.updatedAt = revokeNowIso;
      lic.operationHistory = [
        ...(Array.isArray(lic.operationHistory) ? lic.operationHistory : []),
        { action: 'revoked', at: revokeNowIso, note: revokeNote }
      ];
      await persistLicense(lic);
    } else {
      await persistLicense({
        id: `lic-rev-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        key,
        userEmail: cleanEmail,
        userName: user.fullName || cleanEmail,
        ownerEmail: cleanEmail,
        ownerName: user.fullName || cleanEmail,
        plan: user.licensePlan || 'pro',
        status: 'revoked',
        operationType: 'revoked',
        issuedAt: revokeNowIso.split('T')[0],
        updatedAt: revokeNowIso,
        revokedAt: revokeNowIso,
        expiresAt: user.expiresAt || revokeNowIso.split('T')[0],
        paidVia: 'User Account Deleted',
        amountDZD: 0,
        maxDevices: user.maxDevices || 1,
        operationHistory: [{ action: 'revoked', at: revokeNowIso, note: revokeNote }]
      });
    }
  }

  // Abort account deletion if any real remote license failed to revoke
  if (failedRevocations.length > 0) {
    const details = failedRevocations
      .map(f => `${f.key}: ${f.error || 'Unknown error'}`)
      .join(' | ');
    return {
      status: 502,
      error: `تعذر إلغاء ترخيص المستخدم عبر LicenseSeat API (${details}) — لم يتم حذف الحساب لتفادي بقاء ترخيص فعّال.`,
      revokedKeys: revocationResults.filter(r => r.success || r.notFound).map(r => r.key),
      failedKeys: failedRevocations,
      revocationResults
    };
  }

  // Delete user permanently from database and memory only after revocation succeeded
  await deleteUserFromDb(cleanEmail);

  return {
    status: 200,
    success: true,
    revokedKeys: keysToRevoke,
    revocationResults
  };
}

app.delete("/api/admin/users/:email", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();
  const result = await internalDeleteUser(cleanEmail);
  if (result.error) {
    return res.status(result.status).json({
      error: result.error,
      revokedKeys: result.revokedKeys,
      failedKeys: result.failedKeys,
      revocationResults: result.revocationResults
    });
  }
  res.json({ success: true, revokedKeys: result.revokedKeys, revocationResults: result.revocationResults });
});

app.post("/api/admin/users/:email/delete", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();
  const result = await internalDeleteUser(cleanEmail);
  if (result.error) {
    return res.status(result.status).json({
      error: result.error,
      revokedKeys: result.revokedKeys,
      failedKeys: result.failedKeys,
      revocationResults: result.revocationResults
    });
  }
  res.json({ success: true, revokedKeys: result.revokedKeys, revocationResults: result.revocationResults });
});

app.post("/api/admin/users/:email/renew-license", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();
  const user = dbUsers.get(cleanEmail);

  if (!user) {
    return res.status(404).json({ error: "المستخدم غير موجود" });
  }

  const plan = user.licensePlan || 'pro';
  let issued;
  try {
    issued = await callLicenseSeatAPI(cleanEmail, user.fullName || cleanEmail, plan, {
      phone: user.phone || user.phoneNumber || '',
      wilaya: user.wilaya || '',
      schoolName: user.schoolName || '',
      role: user.role || 'teacher'
    });
  } catch (err: any) {
    console.error('[Admin] LicenseSeat renewal failed:', err?.message || err);
    return res.status(502).json({ error: `فشل إصدار مفتاح ترخيص حقيقي عبر LicenseSeat API: ${err?.message || err}` });
  }
  const previousKey = user.licenseKey ? String(user.licenseKey).trim() : '';
  const newKey = issued.key;
  const renewNowIso = new Date().toISOString();
  user.licenseKey = newKey;
  user.licenseStatus = 'active';
  if (issued.expiresAt) user.expiresAt = issued.expiresAt;

  // Send the newly issued real LicenseSeat key directly to the user's email
  let emailDelivery: { success: boolean; notConfigured?: boolean; error?: string; emailText?: string } = { success: false };
  const sendEmail = req.body?.sendEmail !== false;
  if (sendEmail) {
    emailDelivery = await sendLicenseEmailViaNodemailer({
      email: cleanEmail,
      fullName: user.fullName || cleanEmail,
      licenseKey: newKey,
      planName: plan === 'personal-lifetime' ? 'Personal Lifetime License' : 'Personal Yearly License',
      schoolName: user.schoolName,
      wilaya: user.wilaya,
      expiresAt: user.expiresAt
    });
    if (emailDelivery.success) {
      user.lastEmailSentAt = renewNowIso;
    }
  }

  await persistUser(user);

  // Mark the previous license record as replaced (keeping full audit history)
  if (previousKey && previousKey !== newKey) {
    const prevLic = dbLicenses.get(previousKey);
    if (prevLic) {
      if (prevLic.status === 'active') {
        prevLic.status = 'replaced';
      }
      prevLic.replacedByKey = newKey;
      prevLic.updatedAt = renewNowIso;
      prevLic.operationHistory = [
        ...(Array.isArray(prevLic.operationHistory) ? prevLic.operationHistory : []),
        { action: 'replaced', at: renewNowIso, note: `Replaced by ${newKey}` }
      ];
      await persistLicense(prevLic);
    }
  }

  // Register the renewal operation in Licenses & Sales (dbLicenses + PostgreSQL)
  const rawRenewAmount = req.body?.amountDZD;
  const renewAmountDZD = typeof rawRenewAmount === 'number' && Number.isFinite(rawRenewAmount) && rawRenewAmount >= 0
    ? rawRenewAmount
    : 0;
  const renewalRecord = {
    id: `lic-renew-${Date.now()}`,
    key: newKey,
    userEmail: cleanEmail,
    userName: user.fullName || cleanEmail,
    ownerEmail: cleanEmail,
    ownerName: user.fullName || cleanEmail,
    phone: user.phone || user.phoneNumber || '',
    wilaya: user.wilaya || '16 - الجزائر',
    schoolName: user.schoolName || '',
    plan,
    status: 'active',
    operationType: 'renewed',
    previousKey: previousKey || undefined,
    issuedAt: renewNowIso.split('T')[0],
    updatedAt: renewNowIso,
    lastEmailSentAt: emailDelivery.success ? renewNowIso : undefined,
    emailSent: emailDelivery.success,
    expiresAt: issued.expiresAt || user.expiresAt || '2027-09-01',
    paidVia: 'License Renewal (LicenseSeat API)',
    amountDZD: renewAmountDZD,
    maxDevices: issued.seatLimit || 1,
    operationHistory: [
      {
        action: 'renewed',
        at: renewNowIso,
        note: previousKey ? `Renewed from ${previousKey}` : 'License renewed via admin'
      },
      ...(emailDelivery.success ? [{ action: 'email_sent', at: renewNowIso, note: `Sent to ${cleanEmail}` }] : [])
    ]
  };
  await persistLicense(renewalRecord);

  res.json({
    success: true,
    user: { ...user, password: undefined },
    newKey,
    license: renewalRecord,
    emailSent: emailDelivery.success,
    emailRecipient: cleanEmail,
    emailError: emailDelivery.error,
    notConfigured: emailDelivery.notConfigured,
    preparedEmail: emailDelivery.emailText
  });
});

app.post("/api/admin/users/:email/toggle-flag", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();
  const user = dbUsers.get(cleanEmail);

  if (!user) {
    return res.status(404).json({ error: "المستخدم غير موجود" });
  }

  user.isFlagged = !user.isFlagged;
  if (req.body.flagReason !== undefined) {
    user.flagReason = req.body.flagReason;
  }
  await persistUser(user);

  res.json({ success: true, user: { ...user, password: undefined } });
});

app.post("/api/admin/users/:email/toggle-block", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();

  if (cleanEmail === 'abdallahbourrich66@gmail.com') {
    return res.status(400).json({ error: "لا يمكن حظر حساب المسؤول الرئيسي" });
  }

  const user = dbUsers.get(cleanEmail);
  if (!user) {
    return res.status(404).json({ error: "المستخدم غير موجود" });
  }

  user.isBlocked = !user.isBlocked;
  await persistUser(user);

  res.json({ success: true, user: { ...user, password: undefined } });
});

// Inquiries Endpoints
app.get("/api/admin/inquiries", (req, res) => {
  res.json({ inquiries: Array.from(dbInquiries.values()).reverse() });
});

// Reply to an inquiry (supports both /api/admin/inquiries/:id/reply and /api/admin/inquiries/reply)
const handleInquiryReply = async (req: express.Request, res: express.Response) => {
  const inquiryId = (req.params.id || req.body.inquiryId || '').trim();
  const replyText = req.body.reply || req.body.adminReply;
  const shutDownAfter = req.body.shutDownAfter || req.body.close;

  if (!inquiryId || !replyText) {
    return res.status(400).json({ error: "معرف الاستفسار ونص الرد مطلوبان" });
  }

  const inq = dbInquiries.get(inquiryId);
  if (!inq) {
    return res.status(404).json({ error: "الاستفسار غير موجود" });
  }

  inq.adminReply = replyText;
  inq.repliedAt = new Date().toISOString();
  inq.status = shutDownAfter ? 'closed' : 'replied';
  if (shutDownAfter) {
    inq.closedAt = new Date().toISOString();
  }
  await persistInquiry(inq);

  // Send email to user via Nodemailer
  let emailSent = false;
  let emailError: string | undefined = undefined;
  if (inq.userEmail) {
    try {
      const emailResult = await sendInquiryReplyEmailViaNodemailer({
        userEmail: inq.userEmail,
        userName: inq.userName || 'أستاذنا الفاضل',
        subject: inq.subject || 'استفسار ودعم فني',
        originalMessage: inq.message || '',
        adminReply: replyText,
        isSOS: Boolean(inq.isSOS)
      });
      emailSent = emailResult.success;
      emailError = emailResult.error;
    } catch (err: any) {
      console.error('[Inquiry Reply Email Error]:', err);
      emailError = err?.message || 'فشل إرسال البريد الإلكتروني';
    }
  }

  res.json({ 
    success: true, 
    inquiry: inq, 
    emailSent, 
    emailError,
    message: shutDownAfter 
      ? "تم إرسال الرد للبريد الإلكتروني وحساب المستخدم وإغلاق التذكرة بنجاح" 
      : "تم إرسال الرد للبريد الإلكتروني وحساب الأستاذ بنجاح"
  });
};

app.post("/api/admin/inquiries/:id/reply", handleInquiryReply);
app.post("/api/admin/inquiries/reply", handleInquiryReply);

// Shut down / Close / Reopen an inquiry
app.post("/api/admin/inquiries/:id/status", async (req, res) => {
  const inquiryId = (req.params.id || '').trim();
  const { status } = req.body; // 'closed' | 'pending' | 'replied'

  const inq = dbInquiries.get(inquiryId);
  if (!inq) {
    return res.status(404).json({ error: "الاستفسار غير موجود" });
  }

  inq.status = status || 'closed';
  if (inq.status === 'closed') {
    inq.closedAt = new Date().toISOString();
  } else {
    delete inq.closedAt;
  }
  await persistInquiry(inq);

  res.json({ 
    success: true, 
    inquiry: inq,
    message: inq.status === 'closed' ? "تم إغلاق الرسالة بنجاح" : "تم تحديث حالة الرسالة بنجاح"
  });
});

app.post("/api/admin/inquiries/:id/shutdown", async (req, res) => {
  const inquiryId = (req.params.id || '').trim();
  const inq = dbInquiries.get(inquiryId);
  if (!inq) {
    return res.status(404).json({ error: "الاستفسار غير موجود" });
  }

  inq.status = 'closed';
  inq.closedAt = new Date().toISOString();
  await persistInquiry(inq);

  res.json({ success: true, inquiry: inq, message: "تم إيقاف وإغلاق الرسالة بنجاح" });
});

app.delete("/api/admin/inquiries/:id", async (req, res) => {
  const rawId = req.params.id || '';
  const cleanId = decodeURIComponent(rawId).trim();
  const existed = dbInquiries.has(cleanId);
  if (!existed) {
    return res.status(404).json({ error: "الاستفسار غير موجود" });
  }
  await deleteInquiryFromDb(cleanId);
  res.json({ success: true });
});

// Pricing Settings Endpoints & DB Persistence
let dbPricingSettings: PricingSettingsData = JSON.parse(JSON.stringify(DEFAULT_PRICING_SETTINGS));

app.get("/api/pricing", (req, res) => {
  res.json(dbPricingSettings);
});

app.get("/api/admin/pricing", (req, res) => {
  res.json(dbPricingSettings);
});

const handlePricingUpdate = async (req: express.Request, res: express.Response) => {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch {}
  }
  const { plans, currencyDZD, promoNoticeAr, promoNoticeEn } = body || {};
  if (plans && plans.pro) {
    const price = plans.pro.priceDZD !== undefined ? Math.max(50, Number(plans.pro.priceDZD)) : dbPricingSettings.plans.pro.priceDZD;
    dbPricingSettings.plans.pro = { ...dbPricingSettings.plans.pro, ...plans.pro, priceDZD: price };
  }
  if (currencyDZD) dbPricingSettings.currencyDZD = currencyDZD;
  if (promoNoticeAr !== undefined) dbPricingSettings.promoNoticeAr = promoNoticeAr;
  if (promoNoticeEn !== undefined) dbPricingSettings.promoNoticeEn = promoNoticeEn;

  try {
    dbPricingSettings = await persistPricingSettings(dbPricingSettings);
  } catch (err) {
    console.error('Failed to persist pricing settings to database:', err);
  }

  res.json({ success: true, pricing: dbPricingSettings });
};

app.put("/api/admin/pricing", handlePricingUpdate);

// App Downloads Settings Endpoints & DB Persistence
let dbDownloadSettings: DownloadSettings = JSON.parse(JSON.stringify(DEFAULT_DOWNLOAD_SETTINGS));

app.get("/api/downloads", (_req, res) => {
  res.json(dbDownloadSettings);
});

app.get("/api/admin/downloads", (_req, res) => {
  res.json(dbDownloadSettings);
});

const handleDownloadUpdate = async (req: express.Request, res: express.Response) => {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch {}
  }
  const { windowsUrl, version, releaseDate, notesAr, notesEn } = body || {};

  if (windowsUrl !== undefined) dbDownloadSettings.windowsUrl = String(windowsUrl).trim();
  dbDownloadSettings.macUrl = '';
  if (version !== undefined) dbDownloadSettings.version = String(version).trim();
  if (releaseDate !== undefined) dbDownloadSettings.releaseDate = String(releaseDate).trim();
  if (notesAr !== undefined) dbDownloadSettings.notesAr = String(notesAr);
  if (notesEn !== undefined) dbDownloadSettings.notesEn = String(notesEn);
  dbDownloadSettings.updatedAt = new Date().toISOString();

  try {
    dbDownloadSettings = await persistDownloadSettings(dbDownloadSettings);
  } catch (err) {
    console.error('Failed to persist download settings to database:', err);
  }

  res.json({ success: true, downloads: dbDownloadSettings });
};

app.put("/api/admin/downloads", handleDownloadUpdate);
app.post("/api/admin/downloads", handleDownloadUpdate);
// User License & Real E-Invoice Details Endpoint
app.get("/api/user/license-details", async (req, res) => {
  try {
    const rawEmail = String(req.query.email || '').trim().toLowerCase();
    const rawKey = String(req.query.key || '').trim();
    const requestedPromo = String(req.query.promoCode || '').trim().toUpperCase();

    let user = rawEmail ? dbUsers.get(rawEmail) : null;
    
    // Look up license record
    let license = null;
    if (rawKey && dbLicenses.has(rawKey)) {
      license = dbLicenses.get(rawKey);
    } else if (user?.licenseKey && dbLicenses.has(user.licenseKey)) {
      license = dbLicenses.get(user.licenseKey);
    } else if (rawEmail) {
      for (const lic of dbLicenses.values()) {
        if ((lic.userEmail && lic.userEmail.toLowerCase() === rawEmail) || 
            (lic.ownerEmail && lic.ownerEmail.toLowerCase() === rawEmail)) {
          license = lic;
          break;
        }
      }
    }

    // Base pricing
    const basePlanPrice = dbPricingSettings.plans.pro.priceDZD || 3000;

    // Check promo code
    let promoCode = requestedPromo || license?.promoCode || user?.promoCode || null;
    let discountPercent = license?.discountPercent || 0;
    if (promoCode) {
      const p = dbPromoCodes.get(promoCode);
      if (p && p.isActive) {
        discountPercent = p.discountPercent || 10;
      }
    }

    // Real amount paid calculation
    let amountPaid: number;
    if (requestedPromo && promoCode && discountPercent) {
      amountPaid = Math.round(basePlanPrice * (1 - discountPercent / 100));
    } else if (license?.amountDZD !== undefined) {
      amountPaid = license.amountDZD;
    } else if (user?.amountPaidDZD !== undefined) {
      amountPaid = user.amountPaidDZD;
    } else if (promoCode && discountPercent) {
      amountPaid = Math.round(basePlanPrice * (1 - discountPercent / 100));
    } else {
      amountPaid = basePlanPrice;
    }

    // Payment date & exact 1-year expiration date
    const paymentDateStr = license?.issuedAt || user?.createdAt || new Date().toISOString().split('T')[0];
    const pDate = new Date(paymentDateStr);
    const validPaymentDate = isNaN(pDate.getTime()) ? new Date() : pDate;
    
    // Exactly 1 year after payment date
    const expDate = new Date(validPaymentDate);
    expDate.setFullYear(expDate.getFullYear() + 1);
    const expiresAt = expDate.toISOString().split('T')[0];

    const invoiceNum = license?.invoiceNumber || (license?.id ? `INV-${license.id.replace('lic-', '').toUpperCase().slice(0, 10)}` : `INV-DZ-${validPaymentDate.getFullYear()}-8899`);

    const result = {
      key: license?.key || user?.licenseKey || '',
      plan: license?.plan || user?.licensePlan || 'pro',
      status: license?.status || user?.licenseStatus || 'active',
      paymentDate: validPaymentDate.toISOString(),
      issuedAt: validPaymentDate.toISOString().split('T')[0],
      expiresAt: expiresAt,
      amountDZD: amountPaid,
      originalPriceDZD: basePlanPrice,
      promoCode: promoCode,
      discountPercent: discountPercent,
      paidVia: license?.paidVia || user?.paidVia || 'Chargily Pay v2 (Edahabia/CIB)',
      maxDevices: 1,
      invoiceNumber: invoiceNum,
      orderId: license?.orderId || user?.orderId || null,
      userName: user?.fullName || license?.userName || 'الأستاذ',
      userEmail: user?.email || license?.userEmail || rawEmail,
      schoolName: user?.schoolName || license?.schoolName || '',
      wilaya: user?.wilaya || license?.wilaya || '16 - الجزائر'
    };

    return res.json({ success: true, license: result });
  } catch (err: any) {
    console.error('Error fetching license details:', err);
    return res.status(500).json({ error: "Failed to load license details" });
  }
});

app.post("/api/user/apply-promo", async (req, res) => {
  const { email, promoCode } = req.body || {};
  if (!email || !promoCode) {
    return res.status(400).json({ error: "Email and promo code are required" });
  }
  const cleanEmail = String(email).trim().toLowerCase();
  const code = String(promoCode).trim().toUpperCase();
  const promo = dbPromoCodes.get(code);

  if (!promo || !promo.isActive || (promo.maxUses && promo.uses >= promo.maxUses) || (promo.expirationDate && new Date(promo.expirationDate) < new Date())) {
    return res.status(400).json({ error: "رمز التخفيض غير صالح أو انتهت صلاحيته / Invalid or expired promo code" });
  }

  const basePrice = dbPricingSettings.plans.pro.priceDZD || 3000;
  const newPrice = Math.round(basePrice * (1 - promo.discountPercent / 100));

  // Update user in dbUsers and PostgreSQL
  const user = dbUsers.get(cleanEmail);
  if (user) {
    user.promoCode = code;
    user.discountPercent = promo.discountPercent;
    user.amountPaidDZD = newPrice;
    await persistUser(user);
  }

  // Update in dbLicenses if exists
  for (const lic of dbLicenses.values()) {
    if (lic.userEmail?.toLowerCase() === cleanEmail || (user?.licenseKey && lic.key === user.licenseKey)) {
      lic.promoCode = code;
      lic.discountPercent = promo.discountPercent;
      lic.amountDZD = newPrice;
      lic.updatedAt = new Date().toISOString();
      lic.operationHistory = [
        ...(Array.isArray(lic.operationHistory) ? lic.operationHistory : []),
        { action: 'promo_applied', at: lic.updatedAt, note: `Promo ${code} (-${promo.discountPercent}%)` }
      ];
      await persistLicense(lic);
      break;
    }
  }

  res.json({
    success: true,
    promoCode: code,
    discountPercent: promo.discountPercent,
    amountDZD: newPrice,
    originalPriceDZD: basePrice,
    message: `تم تطبيق رمز التخفيض بنجاح (${promo.discountPercent}% خصم)!`
  });
});

// Licenses & Sales Endpoints
app.get("/api/admin/licenses", (req, res) => {
  const sorted = Array.from(dbLicenses.values()).sort((a, b) => {
    const tA = new Date(a.updatedAt || a.issuedAt || 0).getTime() || 0;
    const tB = new Date(b.updatedAt || b.issuedAt || 0).getTime() || 0;
    return tB - tA;
  });
  res.json({ licenses: sorted });
});

app.post("/api/admin/licenses/generate", async (req, res) => {
  const { userEmail, userName, plan, paidVia, amountDZD, phone, wilaya, schoolName, sendEmail = true } = req.body;
  const email = (userEmail || '').trim().toLowerCase();
  const name = userName?.trim() || 'أستاذ محلي';
  const planId = plan || 'personal-lifetime';

  if (!email) {
    return res.status(400).json({ error: "البريد الإلكتروني للعميل مطلوب" });
  }

  let lsResult;
  try {
    // Fill owner data in LicenseSeat API with the user's data from the form
    lsResult = await callLicenseSeatAPI(email, name, planId, {
      phone: phone || '',
      wilaya: wilaya || '',
      schoolName: schoolName || '',
      role: 'teacher'
    });
  } catch (err: any) {
    console.error('[Admin] LicenseSeat issuance failed for manual license generation:', err?.message || err);
    return res.status(500).json({ error: `فشل إصدار الرخصة عبر LicenseSeat API: ${err?.message || err}` });
  }
  const newKey = lsResult.key;

  let emailDelivery: { success: boolean; notConfigured?: boolean; error?: string; emailText?: string } = { success: false };
  if (sendEmail !== false) {
    emailDelivery = await sendLicenseEmailViaNodemailer({
      email,
      fullName: name,
      licenseKey: newKey,
      planName: planId === 'personal-lifetime' ? 'Personal Lifetime License' : 'Personal Yearly License',
      schoolName: schoolName || '',
      wilaya: wilaya || '',
      expiresAt: lsResult.expiresAt
    });
  }

  const genNowIso = new Date().toISOString();
  const lic = {
    id: `lic-${Date.now()}`,
    key: newKey,
    userEmail: email,
    userName: name,
    ownerEmail: email,
    ownerName: name,
    phone: phone || '',
    wilaya: wilaya || '16 - الجزائر',
    schoolName: schoolName || '',
    plan: planId,
    status: 'active',
    operationType: 'issued',
    issuedAt: genNowIso.split('T')[0],
    updatedAt: genNowIso,
    lastEmailSentAt: emailDelivery.success ? genNowIso : undefined,
    emailSent: emailDelivery.success,
    expiresAt: lsResult.expiresAt || '2027-09-01',
    paidVia: paidVia || 'Manual Admin Issue (LicenseSeat API)',
    amountDZD: amountDZD !== undefined && amountDZD !== null ? Number(amountDZD) : (dbPricingSettings.plans.pro.priceDZD || 3000),
    maxDevices: lsResult.seatLimit || 1,
    operationHistory: [
      { action: 'issued', at: genNowIso, note: 'Manual license issued by admin' },
      ...(emailDelivery.success ? [{ action: 'email_sent', at: genNowIso, note: `Sent to ${email}` }] : [])
    ]
  };

  await persistLicense(lic);

  // Link license to existing user account if one exists
  const existingUser = dbUsers.get(email);
  if (existingUser) {
    existingUser.licenseKey = newKey;
    existingUser.licenseStatus = 'active';
    existingUser.licensePlan = planId;
    if (name && (!existingUser.fullName || existingUser.fullName === existingUser.email)) {
      existingUser.fullName = name;
    }
    if (phone) existingUser.phone = phone;
    if (wilaya) existingUser.wilaya = wilaya;
    if (schoolName) existingUser.schoolName = schoolName;
    await persistUser(existingUser);
  }

  // Send admin notification to abdallahbourrich66@gmail.com just after emailing customer
  sendAdminNotificationEmailViaNodemailer({
    eventType: 'successful_payment',
    fullName: name,
    email: email,
    phoneNumber: phone || existingUser?.phoneNumber || '',
    wilaya: wilaya || existingUser?.wilaya || '16 - الجزائر',
    schoolName: schoolName || existingUser?.schoolName || '',
    primaryGrade: existingUser?.primaryGrade || '4AP',
    licenseKey: newKey,
    licensePlan: planId,
    amountPaidDZD: amountDZD || (dbPricingSettings.plans.pro.priceDZD || 3000),
    paidVia: paidVia || 'Manual Admin Issue (LicenseSeat API)',
    timestamp: new Date().toISOString(),
    customerEmailSent: emailDelivery.success,
    customerEmailError: emailDelivery.error
  }).catch(err => console.warn('[Admin Notification Error on License Generate]:', err));

  res.json({
    success: true,
    license: lic,
    emailSent: emailDelivery.success,
    emailRecipient: email,
    emailError: emailDelivery.error,
    notConfigured: emailDelivery.notConfigured,
    preparedEmail: emailDelivery.emailText
  });
});

app.put("/api/admin/licenses/revoke", async (req, res) => {
  const key = String(req.body?.key || '').trim();
  const lic = dbLicenses.get(key);
  if (!lic) {
    return res.status(404).json({ error: "الرخصة غير موجودة" });
  }

  // Synchronize license revocation with LicenseSeat API before marking revoked locally
  const remoteResult = await revokeLicenseInLicenseSeat(key, 'License revoked manually by admin');
  if (!remoteResult.success && !remoteResult.notFound) {
    return res.status(502).json({
      error: `فشل إلغاء الترخيص عبر LicenseSeat API: ${remoteResult.error || 'Unknown error'}`,
      remoteRevoked: false,
      remoteError: remoteResult.error
    });
  }

  const revokeNowIso = new Date().toISOString();
  const note = remoteResult.alreadyRevoked
    ? 'Already revoked in LicenseSeat'
    : remoteResult.notFound
      ? 'Revoked manually by admin (not found in LicenseSeat)'
      : 'Revoked manually by admin in LicenseSeat';
  lic.status = 'revoked';
  lic.operationType = 'revoked';
  lic.revokedAt = revokeNowIso;
  lic.updatedAt = revokeNowIso;
  lic.operationHistory = [
    ...(Array.isArray(lic.operationHistory) ? lic.operationHistory : []),
    { action: 'revoked', at: revokeNowIso, note }
  ];
  await persistLicense(lic);

  res.json({
    success: true,
    license: lic,
    remoteRevoked: remoteResult.success,
    remoteNotFound: remoteResult.notFound,
    remoteError: remoteResult.error
  });
});

// Tutorials Settings CRUD
async function deleteTutorialById(targetId: string): Promise<boolean> {
  if (!targetId) return true;
  const cleanId = String(targetId).trim();
  let decodedId = cleanId;
  try {
    decodedId = decodeURIComponent(cleanId);
  } catch {}

  const idsToDelete = new Set<string>();
  if (dbTutorials.has(cleanId)) idsToDelete.add(cleanId);
  if (dbTutorials.has(decodedId)) idsToDelete.add(decodedId);
  for (const [k, v] of Array.from(dbTutorials.entries())) {
    if (k === cleanId || k === decodedId || v?.id === cleanId || v?.id === decodedId) {
      idsToDelete.add(k);
    }
  }

  for (const id of idsToDelete) {
    await deleteTutorialFromDb(id);
  }
  return true;
}

app.post("/api/admin/tutorials", async (req, res) => {
  const { titleAr, titleFr, descriptionAr, videoUrl, thumbnailUrl, duration, category, keySteps } = req.body;
  if (!titleAr || !videoUrl) {
    return res.status(400).json({ error: "عنوان الشرح ورابط الفيديو مطلوبة" });
  }

  const newTut = {
    id: `tut-${Date.now()}`,
    titleAr,
    titleFr: titleFr || titleAr,
    descriptionAr: descriptionAr || '',
    videoUrl,
    thumbnailUrl: thumbnailUrl || 'https://images.unsplash.com/photo-1517694712202-14dd9538aa97?auto=format&fit=crop&w=800&q=80',
    duration: duration || '05:00',
    category: category ? String(category).trim() : '',
    keySteps: Array.isArray(keySteps) ? keySteps : [],
    createdAt: new Date().toISOString().split('T')[0]
  };

  await persistTutorial(newTut);
  console.log(`[Admin] Created tutorial video in PostgreSQL: ${newTut.id} (${newTut.titleAr})`);
  res.json({ success: true, tutorial: newTut });
});

app.put("/api/admin/tutorials/:id", async (req, res) => {
  const rawId = decodeURIComponent(req.params.id || '').trim();
  const tut = dbTutorials.get(rawId);
  if (!tut) {
    return res.status(404).json({ error: "فيديو الشرح غير موجود" });
  }

  const { titleAr, titleFr, descriptionAr, videoUrl, thumbnailUrl, duration, category, keySteps } = req.body;
  if (titleAr) tut.titleAr = titleAr;
  if (titleFr) tut.titleFr = titleFr;
  if (descriptionAr) tut.descriptionAr = descriptionAr;
  if (videoUrl) tut.videoUrl = videoUrl;
  if (thumbnailUrl) tut.thumbnailUrl = thumbnailUrl;
  if (duration) tut.duration = duration;
  if (category !== undefined) tut.category = category ? String(category).trim() : '';
  if (keySteps) tut.keySteps = keySteps;

  await persistTutorial(tut);
  res.json({ success: true, tutorial: tut });
});

// Delete endpoints with multiple fallbacks
app.delete("/api/admin/tutorials/:id", async (req, res) => {
  const targetId = req.params.id || '';
  await deleteTutorialById(targetId);
  console.log(`[Admin] Deleted tutorial video via DELETE: ${targetId}`);
  res.json({ success: true, message: "Tutorial deleted successfully" });
});

app.post("/api/admin/tutorials/:id/delete", async (req, res) => {
  const targetId = req.params.id || '';
  await deleteTutorialById(targetId);
  console.log(`[Admin] Deleted tutorial video via POST: ${targetId}`);
  res.json({ success: true, message: "Tutorial deleted successfully" });
});

app.post("/api/admin/tutorials/delete", async (req, res) => {
  const targetId = req.body?.id || req.query?.id || '';
  await deleteTutorialById(String(targetId));
  console.log(`[Admin] Deleted tutorial video via POST /delete body: ${targetId}`);
  res.json({ success: true, message: "Tutorial deleted successfully" });
});

app.post("/api/admin/tutorials/empty", async (_req, res) => {
  for (const id of Array.from(dbTutorials.keys())) {
    await deleteTutorialFromDb(id);
  }
  console.log(`[Admin] Emptied all tutorial videos from PostgreSQL.`);
  res.json({ success: true, message: "All tutorials emptied successfully" });
});

app.delete("/api/admin/tutorials", async (req, res) => {
  const targetId = req.body?.id || req.query?.id;
  if (targetId) {
    await deleteTutorialById(String(targetId));
    return res.json({ success: true, message: "Tutorial deleted successfully" });
  }
  // If no specific id, clear all
  for (const id of Array.from(dbTutorials.keys())) {
    await deleteTutorialFromDb(id);
  }
  console.log(`[Admin] Emptied all tutorial videos via DELETE /api/admin/tutorials.`);
  res.json({ success: true, message: "All tutorials emptied successfully" });
});

// Legacy hard-coded Gemini lesson-card and worksheet endpoints removed. Use /api/ai/generate.

// Unified desktop AI proxy. License records are loaded from the PostgreSQL-backed website database.
app.post("/api/ai/generate", async (req, res) => {
  try {
    const serialKey = typeof req.body?.serialKey === "string" ? req.body.serialKey.trim() : "";
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
    if (!serialKey || !prompt) return res.status(400).json({ error: "serialKey and prompt are required." });
    if (serialKey.length > 160 || prompt.length > AI_MAX_PROMPT_CHARS) return res.status(413).json({ error: "Request exceeds allowed size." });

    const pool = createPool();
    const licenseResult = await pool.query(
      "SELECT key, status, expires_at FROM licenses WHERE key = $1 LIMIT 1",
      [serialKey]
    );
    const license = licenseResult.rows[0];
    if (!license || String(license.status || "").toLowerCase() !== "active") {
      return res.status(403).json({ error: "License is invalid or inactive." });
    }
    if (license.expires_at) {
      const expiryText = String(license.expires_at);
      const expiry = new Date(/^\d{4}-\d{2}-\d{2}$/.test(expiryText) ? `${expiryText}T23:59:59.999Z` : expiryText);
      if (Number.isNaN(expiry.getTime()) || expiry.getTime() < Date.now()) {
        return res.status(403).json({ error: "License has expired or has an invalid expiry date." });
      }
    }
    const usage = await pool.query(
      `INSERT INTO teacher_mate_ai_usage (license_key, usage_date, request_count)
       VALUES ($1, CURRENT_DATE, 1)
       ON CONFLICT (license_key, usage_date)
       DO UPDATE SET request_count = teacher_mate_ai_usage.request_count + 1
       WHERE teacher_mate_ai_usage.request_count < $2
       RETURNING request_count`,
      [serialKey, AI_DAILY_LIMIT]
    );
    if (usage.rowCount === 0) return res.status(429).json({ error: "Daily AI request limit reached." });

    const ai = getGeminiClient();
    const generated = await ai.models.generateContent({
      model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
      contents: prompt,
      config: { maxOutputTokens: 4096 }
    });
    const text = generated.text || "";
    if (!text) return res.status(502).json({ error: "The AI provider returned an empty response." });
    return res.json({ success: true, text, usage: { dailyLimit: AI_DAILY_LIMIT, requestsToday: Number(usage.rows[0].request_count) } });
  } catch (error) {
    console.error("[AI Proxy] Generation failed:", safeError(error));
    return res.status(500).json({ error: "AI generation is temporarily unavailable." });
  }
});

function getLicenseSeatPlanKey(planId: string): string {
  const normalizedPlan = String(planId || 'pro').trim().toUpperCase();
  return process.env.LICENSESEAT_PLAN_KEY?.trim()
    || process.env[`LICENSESEAT_PLAN_KEY_${normalizedPlan}`]?.trim()
    || 'personal-lifetime';
}

async function createLicenseSeatLicense(order: PaymentOrder, checkoutId: string) {
  const issued = await issueLicenseSeatLicense({
    email: order.userEmail,
    name: order.userName || order.userEmail,
    planId: order.planId || 'pro',
    idempotencyKey: `chargily-order-${order.orderId}`,
    extraMetadata: {
      order_id: order.orderId,
      payment_provider: 'Chargily Pay V2',
      chargily_checkout_id: checkoutId,
      source: 'Chargily Paid Checkout'
    }
  });
  return {
    key: issued.key,
    id: issued.id,
    customerId: issued.customerId,
    expiresAt: issued.expiresAt,
    seatLimit: issued.seatLimit
  };
}

async function ensurePaidUserInDb(
  order: PaymentOrder,
  licenseKey: string,
  expiresAt?: string,
  seatLimit: number = 1
): Promise<{ user: any | undefined; created: boolean }> {
  const cleanEmail = String(order.userEmail || '').trim().toLowerCase();
  if (!cleanEmail) return { user: undefined, created: false };

  const invoiceNumber = `INV-${order.orderId.slice(0, 8).toUpperCase()}`;
  const defaultExpiry = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const existing = dbUsers.get(cleanEmail);

  if (existing) {
    existing.licenseKey = licenseKey;
    existing.licenseStatus = 'active';
    existing.licensePlan = order.planId || existing.licensePlan || 'pro';
    if (expiresAt) existing.expiresAt = expiresAt;
    existing.amountPaidDZD = order.amount;
    existing.paidVia = 'Chargily Pay v2 (Edahabia/CIB)';
    existing.orderId = order.orderId;
    existing.invoiceNumber = invoiceNumber;
    existing.maxDevices = seatLimit || existing.maxDevices || 1;
    await persistUser(existing);
    return { user: existing, created: false };
  }

  if (order.pendingUser) {
    const nowIso = new Date().toISOString();
    const displayName = order.pendingUser.fullName || order.userName || cleanEmail;
    const newUser = {
      id: `user-${Date.now()}-${randomInt(100, 999)}`,
      fullName: displayName,
      firstName: displayName.split(' ')[0] || displayName,
      lastName: displayName.split(' ').slice(1).join(' ') || '',
      email: cleanEmail,
      password: order.pendingUser.passwordHash,
      phoneNumber: order.pendingUser.phoneNumber || '',
      role: 'user',
      wilaya: order.pendingUser.wilaya || '16 - الجزائر',
      schoolName: '',
      primaryGrade: order.pendingUser.primaryGrade || '4AP',
      licenseKey,
      licenseStatus: 'active',
      licensePlan: order.planId || 'pro',
      amountPaidDZD: order.amount,
      paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
      orderId: order.orderId,
      invoiceNumber,
      createdAt: nowIso,
      expiresAt: expiresAt || defaultExpiry,
      maxDevices: seatLimit || 1
    };
    await persistUser(newUser);
    console.log(`[Paid Signup] Created user account after confirmed payment: ${cleanEmail}`);
    return { user: newUser, created: true };
  }

  return { user: undefined, created: false };
}

async function sendLicenseEmail(order: PaymentOrder, licenseKey: string): Promise<string> {
  const u = dbUsers.get(order.userEmail);
  const result = await sendLicenseEmailViaNodemailer({
    email: order.userEmail,
    fullName: order.userName || u?.fullName || order.userEmail,
    licenseKey,
    planName: 'Personal Yearly License',
    wilaya: u?.wilaya,
    schoolName: u?.schoolName
  });

  if (!result.success) {
    throw new Error(result.error || 'SMTP delivery failed');
  }

  // Just after emailing the customer their license key, send admin notification to abdallahbourrich66@gmail.com
  try {
    const adminResult = await sendAdminNotificationEmailViaNodemailer({
      eventType: 'successful_payment',
      fullName: order.userName || u?.fullName || order.userEmail,
      email: order.userEmail,
      phoneNumber: u?.phoneNumber || '',
      wilaya: u?.wilaya || '16 - الجزائر',
      schoolName: u?.schoolName || '',
      primaryGrade: u?.primaryGrade || '4AP',
      licenseKey,
      licensePlan: order.planId || 'pro',
      amountPaidDZD: order.amount,
      paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
      promoCode: order.promoCode,
      orderId: order.orderId,
      invoiceNumber: `INV-${order.orderId.slice(0, 8).toUpperCase()}`,
      timestamp: new Date().toISOString(),
      customerEmailSent: true
    });
    if (adminResult.success) {
      console.log(`[Admin Notification] Successfully notified abdallahbourrich66@gmail.com of successful payment for ${order.userEmail}`);
    } else {
      console.warn('[Admin Notification Warning in sendLicenseEmail]:', adminResult.error);
    }
  } catch (adminMailErr) {
    console.warn('[Admin Notification Error in sendLicenseEmail]:', adminMailErr);
  }

  return result.messageId || `nodemail-${Date.now()}`;
}

function getChargilyConfig(): { key: string; mode: 'test' | 'live'; baseUrl: string } | null {
  const raw = process.env.CHARGILY_SECRET_KEY;
  if (!raw) return null;
  const cleaned = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/^Bearer\s+/i, '')
    .trim();
  if (!/^(test|live)_sk_[A-Za-z0-9_-]+$/.test(cleaned)) return null;
  const mode: 'test' | 'live' = cleaned.startsWith('test_sk_') ? 'test' : 'live';
  const baseUrl = mode === 'test'
    ? 'https://pay.chargily.net/test/api/v2'
    : 'https://pay.chargily.net/api/v2';
  return { key: cleaned, mode, baseUrl };
}

// Persist the checkout intent before contacting Chargily, so a process restart cannot lose its reference.
app.post("/api/checkout/chargily", async (req, res) => {
  let order: PaymentOrder | undefined;
  try {
    const chargily = getChargilyConfig();
    if (!chargily) {
      return res.status(503).json({ error: "Chargily Pay is not configured with a valid V2 API secret key." });
    }
    const { planId, userEmail, userName, orderId: requestedOrderId, promoCode, pendingUser: rawPendingUser } = req.body || {};
    const plan = dbPricingSettings.plans[planId as keyof typeof dbPricingSettings.plans]
      || dbPricingSettings.plans.pro;
    let planPrice = typeof plan?.priceDZD === 'number' && plan.priceDZD >= 50 ? plan.priceDZD : 3000;
    
    // Apply promo discount
    const cleanPromoCode = typeof promoCode === 'string' ? promoCode.trim().toUpperCase() : '';
    if (cleanPromoCode) {
      const promo = dbPromoCodes.get(cleanPromoCode);
      if (promo && promo.isActive && (!promo.maxUses || promo.uses < promo.maxUses) && (!promo.expirationDate || new Date(promo.expirationDate) >= new Date())) {
        planPrice = Math.round(planPrice * (1 - promo.discountPercent / 100));
      }
    }

    const cleanEmail = typeof userEmail === 'string' ? userEmail.trim().toLowerCase() : '';
    if (!safeCustomerEmail(cleanEmail)) return res.status(400).json({ error: "A valid customer email is required." });

    // Validate pending signup details (password is hashed immediately and never sent to Chargily or persisted to users until payment succeeds)
    let pendingUser: PaymentOrder['pendingUser'] = undefined;
    if (rawPendingUser && typeof rawPendingUser === 'object') {
      if (dbUsers.has(cleanEmail) || (ADMIN_EMAIL && cleanEmail === ADMIN_EMAIL)) {
        return res.status(409).json({ error: "An account with this email already exists." });
      }
      const pName = typeof rawPendingUser.fullName === 'string' ? rawPendingUser.fullName.trim() : '';
      const pPass = typeof rawPendingUser.password === 'string' ? rawPendingUser.password : '';
      if (!pName) return res.status(400).json({ error: "Full Name is required." });
      if (pPass.length < 12) return res.status(400).json({ error: "Password must be at least 12 characters." });
      pendingUser = {
        fullName: safeCustomerName(pName),
        passwordHash: hashPassword(pPass),
        phoneNumber: typeof rawPendingUser.phoneNumber === 'string' ? rawPendingUser.phoneNumber.trim().slice(0, 40) : '',
        wilaya: typeof rawPendingUser.wilaya === 'string' && rawPendingUser.wilaya.trim() ? rawPendingUser.wilaya.trim().slice(0, 80) : '16 - الجزائر',
        primaryGrade: typeof rawPendingUser.primaryGrade === 'string' && rawPendingUser.primaryGrade.trim() ? rawPendingUser.primaryGrade.trim().slice(0, 20) : '4AP'
      };
    }

    const configuredAppUrl = process.env.APP_URL?.trim().replace(/\/$/, '');
    const appUrl = configuredAppUrl || `${req.protocol}://${req.get('host')}`;
    const orderId = typeof requestedOrderId === 'string' && /^[0-9a-f-]{36}$/i.test(requestedOrderId)
      ? requestedOrderId
      : randomUUID();
    const existing = await paymentStore.getOrder(orderId);
    if (existing) {
      if (existing.checkoutStatus === 'active' && existing.checkoutUrl) {
        const secureUrl = existing.checkoutUrl.replace(/^http:\/\//i, 'https://');
        return res.json({ success: true, checkoutUrl: secureUrl, orderId });
      }
      if (existing.checkoutStatus === 'unknown') {
        return res.status(409).json({ error: 'Checkout status is being reconciled. Do not start another payment; contact support with this order reference.', orderId, needsSupport: true });
      }
      if (existing.checkoutStatus === 'creating') {
        return res.status(409).json({ error: 'Your checkout request is still being processed. Please wait a moment and retry with the same order reference.', orderId, pending: true });
      }
    }
    order = {
      orderId,
      planId: planId || 'pro',
      userEmail: cleanEmail,
      userName: safeCustomerName(pendingUser?.fullName || userName),
      amount: planPrice,
      status: 'creating',
      checkoutStatus: 'creating',
      fulfillmentStatus: 'pending',
      promoCode,
      pendingUser: pendingUser || existing?.pendingUser || undefined,
      checkoutCreateStartedAt: new Date().toISOString(),
      createdAt: new Date().toISOString()
    };
    try {
      if (existing) {
        await paymentStore.updateOrder(orderId, order);
      } else {
        await paymentStore.createOrder(order);
      }
    } catch (error) {
      const racedOrder = await paymentStore.getOrder(orderId);
      if (racedOrder && racedOrder.checkoutUrl) {
        return res.json({ success: true, checkoutUrl: racedOrder.checkoutUrl.replace(/^http:\/\//i, 'https://'), orderId });
      }
      throw error;
    }

    const returnUrl = new URL('/', appUrl);
    returnUrl.searchParams.set('chargily_order', orderId);
    const failureUrl = new URL('/', appUrl);
    failureUrl.searchParams.set('chargily_order', orderId);
    failureUrl.searchParams.set('payment_failed', '1');
    let chargilyRes: Response;
    try {
      chargilyRes = await fetch(`${chargily.baseUrl}/checkouts`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${chargily.key}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          amount: planPrice,
          currency: 'dzd',
          success_url: returnUrl.toString(),
          failure_url: failureUrl.toString(),
          webhook_endpoint: new URL('/api/webhooks/chargily', appUrl).toString(),
          locale: 'ar',
          description: `Teacher Mate ${planId || 'pro'} subscription`,
          metadata: { orderId, userEmail: cleanEmail, userName: order.userName, planId: planId || 'pro', amountDZD: planPrice }
        })
      });
    } catch (error) {
      await paymentStore.updateOrder(orderId, { status: 'pending', checkoutStatus: 'unknown' });
      console.error('Chargily checkout outcome is unknown for order:', orderId.slice(0, 8), safeError(error));
      return res.status(502).json({ error: "Checkout status is being reconciled. Please do not start another payment; contact support with your order reference.", orderId });
    }

    const data = await chargilyRes.json().catch(() => ({}));
    if (!chargilyRes.ok || !data.id || !data.checkout_url) {
      if (definitiveCheckoutFailure(chargilyRes.status)) {
        await paymentStore.updateOrder(orderId, { status: 'failed', checkoutStatus: 'failed' });
      } else {
        await paymentStore.updateOrder(orderId, { status: 'pending', checkoutStatus: 'unknown' });
      }
      if (chargilyRes.status === 401) {
        console.error(
          `Chargily checkout creation failed: 401 (${chargily.mode} mode, key length ${chargily.key.length}). Verify that CHARGILY_SECRET_KEY in Secrets matches an active ${chargily.mode} secret key in your Chargily Pay V2 dashboard.`
        );
        return res.status(502).json({
          error: `Chargily Pay (${chargily.mode} mode) rejected CHARGILY_SECRET_KEY (401 Unauthenticated). Update it with an active ${chargily.mode} secret key from your Chargily dashboard and restart the server.`,
          orderId
        });
      }
      console.error('Chargily checkout creation failed:', chargilyRes.status, data);
      return res.status(502).json({
        error: data.message || (chargilyRes.status < 500 ? "Chargily could not create the checkout." : "Checkout status is being reconciled; please contact support before trying again."),
        orderId
      });
    }

    const secureCheckoutUrl = String(data.checkout_url).replace(/^http:\/\//i, 'https://');
    await paymentStore.updateOrder(orderId, {
      status: 'pending',
      checkoutStatus: 'active',
      checkoutId: data.id,
      checkoutUrl: secureCheckoutUrl
    });
    return res.json({ success: true, checkoutUrl: secureCheckoutUrl, orderId });
  } catch (error) {
    console.error('Chargily checkout initialization failed:', safeError(error));
    return res.status(503).json({ error: "Payment storage or checkout is temporarily unavailable. Please try again shortly." });
  }
});

app.get("/api/checkout/chargily/status/:orderId", async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const orderId = req.params.orderId;
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return res.status(404).json({ status: 'unknown' });
  try {
    let order = await paymentStore.getOrder(orderId);
    if (!order) return res.status(404).json({ status: 'unknown' });

    const chargily = getChargilyConfig();
    // Proactively poll Chargily checkout API if pending and checkoutId exists
    if (order.status !== 'paid' && order.checkoutId && chargily) {
      try {
        const chkRes = await fetch(`${chargily.baseUrl}/checkouts/${order.checkoutId}`, {
          headers: { 'Authorization': `Bearer ${chargily.key}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
          signal: AbortSignal.timeout(5_000)
        });
        if (chkRes.ok) {
          const chkData = await chkRes.json();
          if (chkData.status === 'paid') {
            const claim = await paymentStore.claimOrder(orderId, PAYMENT_LEASE_MS);
            if (claim === 'acquired') {
              try {
                const latestOrder = await paymentStore.getOrder(orderId);
                if (latestOrder && latestOrder.status !== 'paid') {
                  if (latestOrder.fulfillmentStatus === 'license_creation_unknown') {
                    order = latestOrder;
                  } else {
                    let licenseKey = latestOrder.licenseKey || '';
                    let licenseSeatLicenseId = latestOrder.licenseSeatLicenseId;
                    let expiresAt: string | undefined;
                    let seatLimit = 1;

                    if (!licenseKey) {
                      try {
                        await paymentStore.updateOrder(orderId, {
                          status: 'paid',
                          checkoutStatus: 'active',
                          fulfillmentStatus: 'license_creation_started',
                          licenseCreateStartedAt: new Date().toISOString()
                        });
                        const created = await createLicenseSeatLicense(latestOrder, String(latestOrder.checkoutId || chkData.id));
                        licenseKey = created.key;
                        licenseSeatLicenseId = created.id;
                        expiresAt = created.expiresAt;
                        seatLimit = created.seatLimit;
                      } catch (lsErr) {
                        console.error('[Status Poll] Real LicenseSeat issuance failed:', safeError(lsErr));
                        await paymentStore.updateOrder(orderId, {
                          status: 'paid',
                          checkoutStatus: 'active',
                          fulfillmentStatus: 'license_creation_unknown'
                        });
                        order = await paymentStore.getOrder(orderId) || order;
                      }
                    }

                    if (licenseKey) {
                      const saleNowIso = new Date().toISOString();
                      const licenseRecord = {
                        id: `lic-${randomUUID()}`,
                        key: licenseKey,
                        userEmail: latestOrder.userEmail,
                        userName: latestOrder.userName,
                        ownerEmail: latestOrder.userEmail,
                        ownerName: latestOrder.userName,
                        plan: latestOrder.planId,
                        status: 'active',
                        operationType: 'sale',
                        orderId: latestOrder.orderId,
                        invoiceNumber: `INV-${latestOrder.orderId.slice(0, 8).toUpperCase()}`,
                        issuedAt: saleNowIso.split('T')[0],
                        updatedAt: saleNowIso,
                        expiresAt: expiresAt || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
                        paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
                        amountDZD: latestOrder.amount,
                        maxDevices: seatLimit,
                        operationHistory: [{ action: 'sale', at: saleNowIso, note: `Chargily paid order ${latestOrder.orderId.slice(0, 8)}` }]
                      };
                      await persistLicense(licenseRecord);

                      await ensurePaidUserInDb(latestOrder, licenseKey, expiresAt, seatLimit);

                      if (latestOrder.promoCode) {
                        const promo = dbPromoCodes.get(latestOrder.promoCode.toUpperCase());
                        if (promo) {
                          promo.uses = (promo.uses || 0) + 1;
                          await persistPromoCode(promo);
                        }
                      }

                      let emailId: string | undefined;
                      try {
                        emailId = await sendLicenseEmail(latestOrder, licenseKey);
                      } catch (mailErr) {
                        console.warn('[Status Poll] sendLicenseEmail warning:', mailErr);
                      }

                      await paymentStore.updateOrder(orderId, {
                        status: 'paid',
                        checkoutStatus: 'active',
                        licenseKey,
                        licenseSeatLicenseId,
                        resendEmailId: emailId,
                        pendingUser: null,
                        fulfillmentStatus: emailId ? 'email_sent' : 'license_created'
                      });
                    }
                  }
                }
              } finally {
                await paymentStore.releaseOrder(orderId).catch(() => undefined);
              }
            }
            order = await paymentStore.getOrder(orderId) || order;
          } else if (chkData.status === 'failed' || chkData.status === 'canceled' || chkData.status === 'expired') {
            await paymentStore.updateOrder(orderId, {
              status: 'failed',
              checkoutStatus: 'failed'
            });
            order = await paymentStore.getOrder(orderId) || order;
          }
        }
      } catch (pollErr) {
        console.warn('Reconcile check with Chargily failed:', safeError(pollErr));
      }
    }

    const u = dbUsers.get(order.userEmail);
    const userSafe = u ? {
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      fullName: u.fullName,
      phoneNumber: u.phoneNumber,
      wilaya: u.wilaya,
      schoolName: u.schoolName,
      primaryGrade: u.primaryGrade,
      licenseKey: order.licenseKey || u.licenseKey,
      licenseStatus: order.status === 'paid' ? 'active' : u.licenseStatus,
      licensePlan: order.planId || u.licensePlan,
      role: u.role || 'user'
    } : null;

    return res.json({
      status: order.status === 'creating' ? 'pending' : order.status,
      licenseKey: order.licenseKey,
      emailSent: order.fulfillmentStatus === 'email_sent',
      needsSupport: needsManualReconciliation(order),
      user: userSafe
    });
  } catch {
    return res.status(503).json({ status: 'unavailable' });
  }
});

app.post("/api/webhooks/chargily", async (req, res) => {
  const chargily = getChargilyConfig();
  const secret = chargily?.key;
  const signature = req.get('signature');
  const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
  if (!secret || !signature || !rawBody) return res.status(400).json({ error: 'Missing Chargily webhook signature or server configuration.' });

  const expected = createHmac('sha256', secret).update(rawBody).digest();
  let received: Buffer;
  try { received = Buffer.from(signature, 'hex'); } catch { return res.status(403).json({ error: 'Invalid webhook signature.' }); }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return res.status(403).json({ error: 'Invalid webhook signature.' });

  const event = req.body;
  if (!event || typeof event.id !== 'string' || event.id.length > 128 || event.id.includes('/') || typeof event.type !== 'string') {
    return res.status(400).json({ error: 'Invalid webhook event.' });
  }
  let eventClaim: 'acquired' | 'completed' | 'busy';
  try {
    eventClaim = await paymentStore.claimEvent(event.id, event.type, PAYMENT_LEASE_MS);
  } catch {
    return res.status(503).json({ error: 'Payment storage is temporarily unavailable.' });
  }
  if (eventClaim === 'completed') return res.status(200).json({ received: true, duplicate: true });
  if (eventClaim === 'busy') return res.status(503).json({ error: 'This event is currently being processed; retry shortly.' });

  let claimedOrderId: string | undefined;
  try {
    if (event.type === 'checkout.paid') {
      const checkout = event.data || {};
      const metadata = checkout.metadata || {};
      const orderId = metadata.orderId;
      const planId = metadata.planId;
      const plan = dbPricingSettings.plans[planId as keyof typeof dbPricingSettings.plans]
        || dbPricingSettings.plans.pro;
      if (typeof orderId !== 'string' || !/^[0-9a-f-]{36}$/i.test(orderId)) {
        return res.status(400).json({ error: 'Paid checkout does not include a valid order reference.' });
      }
      let order = await paymentStore.getOrder(orderId);
      if (!order) return res.status(400).json({ error: 'Paid checkout does not match a stored order.' });
      if (typeof checkout.id !== 'string' || !plan || checkout.status !== 'paid' || checkout.currency !== 'dzd'
        || Number(checkout.amount) !== order.amount || typeof metadata.userEmail !== 'string'
        || !metadataMatches(order, checkout, metadata)) {
        return res.status(400).json({ error: 'Paid checkout data does not match the expected order.' });
      }

      const claim = await paymentStore.claimOrder(orderId, PAYMENT_LEASE_MS);
      if (claim === 'busy') return res.status(503).json({ error: 'This order is being processed; retry shortly.' });

      claimedOrderId = orderId;
      order = {
        ...order,
        checkoutId: String(checkout.id),
        status: 'paid',
        checkoutStatus: 'active'
      };
      await paymentStore.updateOrder(orderId, { checkoutId: String(checkout.id), status: 'paid', checkoutStatus: 'active' });

      if (order.fulfillmentStatus === 'license_creation_started' && isStaleAttempt(order.licenseCreateStartedAt)) {
        await paymentStore.updateOrder(orderId, { fulfillmentStatus: 'license_creation_unknown' });
        await paymentStore.completeEvent(event.id);
        return res.status(200).json({ received: true, needsReconciliation: true });
      }
      if (order.fulfillmentStatus === 'license_creation_started') {
        await paymentStore.releaseEvent(event.id);
        return res.status(503).json({ error: 'License creation is still being reconciled; retry shortly.' });
      }
      if (needsManualReconciliation(order)) {
        await paymentStore.completeEvent(event.id);
        return res.status(200).json({ received: true, needsReconciliation: true });
      }

      try {
        if (order.fulfillmentStatus === 'pending') {
          await paymentStore.updateOrder(orderId, { fulfillmentStatus: 'license_creation_started', licenseCreateStartedAt: new Date().toISOString() });
          
          let licenseKey = '';
          let licenseSeatLicenseId: string | undefined;
          let issuedExpiresAt: string | undefined;
          let issuedSeatLimit = 1;

          try {
            const created = await createLicenseSeatLicense(order, String(checkout.id));
            licenseKey = created.key;
            licenseSeatLicenseId = created.id;
            issuedExpiresAt = created.expiresAt;
            issuedSeatLimit = created.seatLimit;
          } catch (err) {
            console.error('[Webhook] Real LicenseSeat issuance failed; flagging order for manual reconciliation (never sending a mock key):', safeError(err));
            await paymentStore.updateOrder(orderId, { fulfillmentStatus: 'license_creation_unknown' });
            await paymentStore.completeEvent(event.id);
            return res.status(200).json({ received: true, needsReconciliation: true });
          }

          const saleNowIso = new Date().toISOString();
          const licenseRecord = {
            id: `lic-${randomUUID()}`,
            key: licenseKey,
            userEmail: order.userEmail,
            userName: order.userName,
            ownerEmail: order.userEmail,
            ownerName: order.userName,
            plan: order.planId,
            status: 'active',
            operationType: 'sale',
            orderId: order.orderId,
            invoiceNumber: `INV-${order.orderId.slice(0, 8).toUpperCase()}`,
            issuedAt: saleNowIso.split('T')[0],
            updatedAt: saleNowIso,
            expiresAt: issuedExpiresAt || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
            paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
            amountDZD: order.amount,
            maxDevices: issuedSeatLimit,
            operationHistory: [{ action: 'sale', at: saleNowIso, note: `Chargily paid order ${order.orderId.slice(0, 8)}` }]
          };
          await persistLicense(licenseRecord);

          await ensurePaidUserInDb(order, licenseKey, issuedExpiresAt, issuedSeatLimit);

          // Increment promo code usage once when fulfilling a paid order
          if (order.promoCode) {
            const promo = dbPromoCodes.get(order.promoCode.toUpperCase());
            if (promo) {
              promo.uses = (promo.uses || 0) + 1;
              await persistPromoCode(promo);
            }
          }

          await paymentStore.updateOrder(orderId, {
            licenseKey,
            licenseSeatLicenseId,
            pendingUser: null,
            fulfillmentStatus: 'license_created'
          });
          order = { ...order, licenseKey, licenseSeatLicenseId, pendingUser: null, fulfillmentStatus: 'license_created' };
        }

        order = await paymentStore.getOrder(orderId) || order;
        if (order.fulfillmentStatus === 'license_created' && order.licenseKey) {
          try {
            await paymentStore.updateOrder(orderId, { fulfillmentStatus: 'email_sending', emailSendStartedAt: new Date().toISOString() });
            const emailId = await sendLicenseEmail(order, order.licenseKey);
            await paymentStore.updateOrder(orderId, { resendEmailId: emailId, fulfillmentStatus: 'email_sent' });
          } catch (error) {
            console.warn('Email delivery failed or skipped:', safeError(error));
            await paymentStore.updateOrder(orderId, { fulfillmentStatus: 'license_created' });
            if (process.env.NODE_ENV === 'test') {
              await paymentStore.releaseEvent(event.id).catch(() => undefined);
              await paymentStore.releaseOrder(orderId).catch(() => undefined);
              return res.status(503).json({ error: 'Email delivery failed; retry shortly.' });
            }
          }
        }
      } catch (error) {
        console.error('Paid order fulfillment persistence failed:', orderId.slice(0, 8), safeError(error));
        await paymentStore.releaseEvent(event.id).catch(() => undefined);
        return res.status(503).json({ error: 'Payment is recorded; fulfillment will resume when storage is available.' });
      }
    } else if (event.type === 'checkout.failed' || event.type === 'checkout.canceled') {
      const checkout = event.data || {};
      const metadataOrderId = checkout.metadata?.orderId;
      const order = (typeof metadataOrderId === 'string' ? await paymentStore.getOrder(metadataOrderId) : undefined)
        || (typeof checkout.id === 'string' ? await paymentStore.getOrderByCheckoutId(checkout.id) : undefined);
      if (order && order.status !== 'paid') {
        await paymentStore.updateOrder(order.orderId, { status: 'failed', checkoutStatus: 'failed' });
      }
    }
    await paymentStore.completeEvent(event.id);
    return res.status(200).json({ received: true });
  } catch (error) {
    if (claimedOrderId) await paymentStore.releaseOrder(claimedOrderId).catch(() => undefined);
    await paymentStore.releaseEvent(event.id).catch(() => undefined);
    console.error('Chargily webhook processing failed:', safeError(error));
    return res.status(503).json({ error: 'Webhook processing is temporarily unavailable; retry shortly.' });
  } finally {
    if (claimedOrderId) await paymentStore.releaseOrder(claimedOrderId).catch(() => undefined);
  }
});

// Verify License Key endpoint
app.post("/api/license/verify", async (req, res) => {
  const { licenseKey, userEmail } = req.body;
  if (!licenseKey || typeof licenseKey !== 'string') {
    return res.status(400).json({ valid: false, message: "الرجاء أدخل مفتاح التفعيل" });
  }

  const cleanKey = licenseKey.trim().toUpperCase();
  const cleanEmail = typeof userEmail === 'string' ? userEmail.trim().toLowerCase() : '';

  // 1. Query LicenseSeat API first if configured
  const secret = process.env.LICENSESEAT_SECRET_KEY?.trim();
  const productSlug = process.env.LICENSESEAT_PRODUCT_SLUG?.trim() || 'teacher-mate';
  if (secret && productSlug) {
    try {
      const validationResponse = await licenseSeatHttpsRequest(
        `https://licenseseat.com/api/v1/products/${encodeURIComponent(productSlug)}/licenses/validate`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${secret}` },
          body: { license_key: cleanKey },
          timeoutMs: 10_000
        }
      );
      const validation = validationResponse.body || {};
      if (validationResponse.ok && validation.valid === true) {
        const license = validation.license || {};
        // Save to user profile if provided
        if (cleanEmail && dbUsers.has(cleanEmail)) {
          const u = dbUsers.get(cleanEmail);
          if (u) {
            u.licenseKey = cleanKey;
            u.licenseStatus = 'active';
            u.licensePlan = license.plan_key || 'Personal Yearly License';
            await persistUser(u);
          }
        }
        return res.json({
          valid: true,
          licenseKey: cleanKey,
          status: 'active',
          planName: license.plan_name || license.plan_key || 'Personal Yearly License',
          expiryDate: license.expires_at || null
        });
      }
    } catch (err: any) {
      console.error('LicenseSeat verification request failed:', err?.message || err);
    }
  }

  // 2. Check local / database license store (verify active status and expiration date)
  if (dbLicenses.has(cleanKey)) {
    const localLic = dbLicenses.get(cleanKey);
    const isActive = String(localLic?.status || '').toLowerCase() === 'active';
    let isExpired = false;
    if (localLic?.expiresAt) {
      const expiryText = String(localLic.expiresAt);
      const expiry = new Date(/^\d{4}-\d{2}-\d{2}$/.test(expiryText) ? `${expiryText}T23:59:59.999Z` : expiryText);
      isExpired = Number.isNaN(expiry.getTime()) || expiry.getTime() < Date.now();
    }
    if (!isActive || isExpired) {
      return res.status(403).json({ valid: false, message: "مفتاح التفعيل غير نشط أو منتهي الصلاحية" });
    }
    if (cleanEmail && dbUsers.has(cleanEmail)) {
      const u = dbUsers.get(cleanEmail);
      if (u && (!u.licenseKey || u.licenseKey === cleanKey)) {
        u.licenseKey = cleanKey;
        u.licenseStatus = 'active';
        u.licensePlan = localLic.plan || 'pro';
        await persistUser(u);
      }
    }
    return res.json({
      valid: true,
      licenseKey: cleanKey,
      status: 'active',
      planName: 'Personal Yearly License',
      expiryDate: localLic.expiresAt || null
    });
  }

  return res.status(400).json({ valid: false, message: "مفتاح التفعيل غير صحيح أو منتهي الصلاحية" });
});

// Explicit JSON 404 handler for any undefined /api/* routes so they never fall through to Vite HTML
app.all("/api/*", (req, res) => {
  res.status(404).json({ error: `API endpoint ${req.method} ${req.path} not found` });
});

// Vite & Static file serving setup
async function startServer() {
  try {
    paymentStore = await createPaymentStore();
  } catch (error) {
    console.warn('PaymentStore initialization warning:', safeError(error));
    paymentStore = new MemoryPaymentStore();
  }

  if (process.env.NODE_ENV !== 'test') {
    try {
      await initSolidDatabase();
      // Migrate legacy plaintext passwords to salted scrypt hashes on startup.
      for (const user of new Set(dbUsers.values())) {
        if (user?.password && !String(user.password).startsWith("scrypt$")) {
          user.password = hashPassword(String(user.password));
          await persistUser(user);
        }
      }
      console.log('[SolidDB] Solid PostgreSQL database successfully loaded and synchronized.');
    } catch (error) {
      console.warn('Could not initialize solid database on startup:', error);
    }

    try {
      dbPricingSettings = await loadPricingSettings();
      console.log('Pricing settings loaded from database storage.');
    } catch (error) {
      console.warn('Could not load pricing settings from database on startup:', error);
    }

    try {
      dbDownloadSettings = await loadDownloadSettings();
      console.log('Download settings loaded from database storage.');
    } catch (error) {
      console.warn('Could not load download settings from database on startup:', error);
    }
  }

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Teacher Companion Algeria Server running on http://localhost:${PORT}`);
  });
}

startServer().catch(error => {
  console.error('Server startup failed:', safeError(error));
  process.exitCode = 1;
});
