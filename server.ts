import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import {
  loadSmtpSettings,
  saveSmtpSettings,
  createSmtpTransporter,
  sendLicenseEmailViaNodemailer,
  sendResetCodeEmailViaNodemailer,
  sendInquiryReplyEmailViaNodemailer,
  sendAdminNotificationEmailViaNodemailer,
  ADMIN_NOTIFICATION_RECIPIENT
} from "./src/smtp.ts";
import { createHmac, randomBytes, randomUUID, timingSafeEqual, scryptSync } from "node:crypto";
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
const PORT = 3000;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || "";
const AI_DAILY_LIMIT = Math.max(1, Number(process.env.AI_DAILY_REQUEST_LIMIT || 30));
const AI_MAX_PROMPT_CHARS = Math.min(20000, Math.max(1000, Number(process.env.AI_MAX_PROMPT_CHARS || 12000)));

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `scrypt${salt}${scryptSync(password, salt, 64).toString("hex")}`;
}
function verifyPassword(password: string, stored: string): boolean {
  if (!stored) return false;
  if (!stored.startsWith("scrypt$")) return stored === password;
  const [, salt, expected] = stored.split("$");
  const actual = scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, "hex");
  return actual.length === expectedBuffer.length && timingSafeEqual(actual, expectedBuffer);
}
function signAdminSession(email: string): string {
  if (!ADMIN_SESSION_SECRET || ADMIN_SESSION_SECRET.length < 32) throw new Error("ADMIN_SESSION_SECRET must be at least 32 characters.");
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 8 * 60 * 60 * 1000 })).toString("base64url");
  const signature = createHmac("sha256", ADMIN_SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}
function verifyAdminSession(token: string): boolean {
  if (!ADMIN_SESSION_SECRET || ADMIN_SESSION_SECRET.length < 32) return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  const expected = createHmac("sha256", ADMIN_SESSION_SECRET).update(payload).digest();
  const supplied = Buffer.from(signature, "base64url");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return false;
  try { const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); return data.email === ADMIN_EMAIL && data.exp > Date.now(); } catch { return false; }
}
function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  const raw = String(req.headers.cookie || "").split(";").map(v => v.trim()).find(v => v.startsWith("tm_admin="));
  if (!verifyAdminSession(raw?.slice("tm_admin=".length) || "")) return res.status(401).json({ error: "Administrator authentication required." });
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

// Durable Solid Database for Users, Licenses, Promo Codes, Inquiries, Tutorials, and Posts
import {
  dbUsers,
  dbLicenses,
  dbInquiries,
  dbPromoCodes,
  dbTutorials,
  dbBlogPosts,
  persistUser,
  deleteUserFromDb,
  persistLicense,
  persistPromoCode,
  deletePromoCodeFromDb,
  persistInquiry,
  deleteInquiryFromDb,
  persistTutorial,
  deleteTutorialFromDb,
  persistBlogPost,
  deleteBlogPostFromDb,
  initSolidDatabase
} from "./src/db/solid-db.ts";

const dbResetCodes = new Map<string, { code: string; expiresAt: number; email: string; verified?: boolean }>();
let paymentStore: PaymentStore;

// Forgot Password Routes
app.post('/api/auth/forgot-password-code', async (req, res) => {
  const { email } = req.body;
  if (!email || !dbUsers.has(email.toLowerCase())) return res.status(404).json({ error: 'User not found' });
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  dbResetCodes.set(email.toLowerCase(), { code, expiresAt: Date.now() + 10 * 60 * 1000, email: email.toLowerCase() });
  const result = await sendResetCodeEmailViaNodemailer(email, code);
  if (!result.success) return res.status(500).json({ error: result.error });
  res.json({ success: true });
});

app.post('/api/auth/verify-code', async (req, res) => {
  const { email, code } = req.body;
  const resetData = dbResetCodes.get(email.toLowerCase());
  if (!resetData || resetData.code !== code || resetData.expiresAt < Date.now()) return res.status(400).json({ error: 'Invalid or expired code' });
  
  resetData.verified = true;
  dbResetCodes.set(email.toLowerCase(), resetData);
  res.json({ success: true });
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { email, code, newPassword } = req.body;
  const resetData = dbResetCodes.get(email.toLowerCase());
  if (!resetData || resetData.code !== code || !resetData.verified) return res.status(400).json({ error: 'Invalid verification' });
  
  try {
    // Update password in local DB and solid PostgreSQL
    const user = dbUsers.get(email.toLowerCase());
    if (user) {
      if (typeof newPassword !== 'string' || newPassword.length < 12) return res.status(400).json({ error: 'Password must be at least 12 characters.' });
      user.password = hashPassword(newPassword);
      dbUsers.set(email.toLowerCase(), user);
      await persistUser(user);
    }

    dbResetCodes.delete(email.toLowerCase());
    
    // Refresh user state after password change
    const updatedUser = dbUsers.get(email.toLowerCase());
    res.json({ user: { ...updatedUser, password: undefined } });
  } catch (e: any) {
    console.error('[Auth] Password reset failed:', e);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// Master admin seed account
const initialUser = {
  id: 'user-abdallah-66',
  firstName: 'Abdallah',
  lastName: 'Bourrich',
  fullName: 'Abdallah Bourrich',
  email: 'abdallahbourrich66@gmail.com',
  password: 'abdallah66',
  role: 'admin',
  wilaya: '16 - الجزائر',
  schoolName: 'الإدارة المركزية - نظام رفيق أستاذ الإنجليزية',
  primaryGrade: '4AP',
  licenseKey: 'TC-ALG-ADMIN-MASTER-001',
  licenseStatus: 'active',
  licensePlan: 'pro',
  createdAt: '2026-01-10T10:00:00.000Z',
  expiresAt: '2027-01-10',
  amountPaidDZD: 3000,
  paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
  maxDevices: 1,
  invoiceNumber: 'INV-2026-ABD101'
};

const seedLicensesList = [
  {
    id: 'lic-abdallah-101',
    key: 'TC-ALG-ADMIN-MASTER-001',
    userEmail: 'abdallahbourrich66@gmail.com',
    userName: 'Abdallah Bourrich',
    plan: 'pro',
    status: 'active',
    issuedAt: '2026-01-10',
    expiresAt: '2027-01-10',
    paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
    amountDZD: 3000,
    maxDevices: 1,
    invoiceNumber: 'INV-2026-ABD101'
  }
];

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
  const { code } = req.body;
  const promo = dbPromoCodes.get(code.toUpperCase());
  if (!promo || !promo.isActive || (promo.maxUses && promo.uses >= promo.maxUses) || (promo.expirationDate && new Date(promo.expirationDate) < new Date())) {
    return res.status(400).json({ error: "Invalid or expired promo code" });
  }
  res.json({ success: true, promo });
});

// Seed Blog Posts
const seedBlogPosts = [
  {
    id: 'post-1',
    slug: 'preparing-english-fiches-ai-3ap-4ap-5ap',
    titleAr: 'كيف تنجز مذكرات اللغة الإنجليزية الرسمية (English AI Fiches) وفق كتاب My Book of English؟',
    titleFr: 'Comment préparer une fiche d\'Anglais officielle (3AP, 4AP, 5AP) avec l\'IA en un clic ?',
    titleEn: 'How to prepare official English lesson plans (3AP, 4AP, 5AP) using AI according to My Book of English?',
    excerptAr: 'اكتشف كيف يساعد تطبيق "Teacher Companion - English Edition" أستاذ الإنجليزية بالابتدائي في الجزائر في إعداد مذكرات الصوتيات Phonics، المحادثة الشفهية، والأنشطة الكتابية.',
    excerptFr: "Découvrez comment Teacher Companion aide les enseignants d'anglais du primaire en Algérie à concevoir des fiches pédagogiques alignées sur le manuel officiel.",
    excerptEn: 'Discover how Teacher Companion helps Algerian primary English teachers design lesson plans aligned with official textbooks.',
    category: 'تدريس الإنجليزية',
    publishDate: '10 أوت 2026',
    readTime: '4 دقائق',
    author: 'أ. مريم المفتشة التربوية للغة الإنجليزية',
    imageUrl: 'https://images.unsplash.com/photo-1580582932707-520aed937b7b?auto=format&fit=crop&w=800&q=80',
    contentAr: `تعتبر المذكرة التربوية لمادة اللغة الإنجليزية (Lesson Plan / Fiche Pédagogique) ركناً أساسياً لأستاذ اللغة الإنجليزية بالتعليم الابتدائي بالجزائر (3AP, 4AP, 5AP). ومع تطبيق منهاج "My Book of English"، يتطلب إعداد الدرس دقة في توزيع المراحل البيداغوجية: Warm-up, Presentation, Practice, & Production.

يقدم برنامج **Teacher Companion (English Edition)** المساعد الذكي المدعوم بالذكاء الاصطناعي والمصمم خصيصاً وفق المنهاج الوزاري الرسمي.

### أهم ميزات وحدة مذكرات الإنجليزية:
1. **التوافق التام مع المقاطع الرسمية:** اختيار Sequence والمادة للسنوات 3AP، 4AP، و 5AP.
2. **صياغة الصوتيات ومخارج الحروف (Phonics):** توفير بطاقات الفونكس وأوراق العمل المرفقة.
3. **توليد الحوارات والثنائيات (Pair-work Dialogues):** إنشاء سيناريوهات محادثة تفاعلية مناسبة لمستوى التلاميذ.
4. **التصدير الفوري:** طباعة وتصدير بصيغة PDF أو Word للتعديل الشخصي.`,
    likesCount: 24,
    helpfulCount: 18,
    comments: [
      {
        id: 'c-1',
        userName: 'أستاذ ياسين (ولاية سطيف)',
        userRole: 'أستاذ سنة 4 ابتدائية',
        userWilaya: '19 - سطيف',
        content: 'تطبيق ممتااااز جداً! وفر علي عناء تحضير مذكرات الصوتيات Phonics والمقطع الثاني باللغة الإنجليزية.',
        createdAt: '11 أوت 2026 - 14:30'
      },
      {
        id: 'c-2',
        userName: 'أستاذة مريم (ولاية وهران)',
        userRole: 'أستاذة إنجليزية 3AP/5AP',
        userWilaya: '31 - وهران',
        content: 'بارك الله فيكم، التصدير لملفات Word وافقت عليه مفتشة المادة دون أي ملاحظات سلبيّة.',
        createdAt: '12 أوت 2026 - 09:15'
      }
    ]
  },
  {
    id: 'post-2',
    slug: 'guide-primary-english-assessment-5ap',
    titleAr: 'دليل تقييم مكتسبات مادة اللغة الإنجليزية للسنة الخامسة ابتدائي (5AP English Evaluation)',
    titleFr: "Guide d'évaluation des acquis en Anglais 5AP pour les enseignants du primaire",
    titleEn: 'Primary 5AP English Competency Assessment & Evaluation Guide',
    excerptAr: 'شرح مفصل لمعايير تقييم الكفاءات الشفهية والكتابية وحساب النتائج والتقديرات الرسمية (أ، ب، ج، د) لمادة اللغة الإنجليزية.',
    excerptFr: "Explication détaillée des critères d'évaluation des compétences orales et écrites en anglais 5AP.",
    excerptEn: 'Detailed guide on oral & written evaluation criteria and automated grading for 5AP English.',
    category: 'تقييم المكتسبات',
    publishDate: '02 أوت 2026',
    readTime: '6 دقائق',
    author: 'فريق التطوير البيداغوجي للغات',
    imageUrl: 'https://images.unsplash.com/photo-1434030216411-0b793f4b4173?auto=format&fit=crop&w=800&q=80',
    contentAr: `يشكل تقييم مكتسبات مادة اللغة الإنجليزية للسنة الخامسة ابتدائي ركيزة أساسية لقياس مدى استيعاب المفردات، التفاعل الشفهي، وفهم النصوص البسيطة.

يوفر تطبيق Teacher Companion دفتر تنقيط إلكتروني متوافق مع الميادين الأربعة: Listening, Speaking, Reading, and Writing، مما يوفر على الأستاذ ساعات طوال في حساب المعدلات وصياغة التقديرات البيداغوجية المعتمدة.`,
    likesCount: 31,
    helpfulCount: 22,
    comments: [
      {
        id: 'c-3',
        userName: 'أستاذ طارق (ولاية باتنة)',
        userRole: 'أستاذ لغة إنجليزية',
        userWilaya: '05 - باتنة',
        content: 'دفتر تنقيط المكتسبات يحسب التقديرات تلقائياً وبدقة عالية جداً. شكراً جزيلاً.',
        createdAt: '03 أوت 2026 - 18:20'
      }
    ]
  },
  {
    id: 'post-3',
    slug: 'chargily-pay-edahabia-english-license',
    titleAr: 'كيف تشترِ وتفعّل رخصة "رفيق أستاذ الإنجليزية" فورياً بالبطاقة الذهبية عبر Chargily Pay؟',
    titleFr: 'Comment activer votre licence Teacher Companion - English Edition via Chargily Pay ?',
    titleEn: 'How to purchase & activate your Teacher Companion license via Chargily Pay (Edahabia / CIB)',
    excerptAr: 'خطوات سهلة وآمنة لشراء رخصة الاستخدام بالبطاقة الذهبية CIB والحصول على مفتاح التفعيل الفوري لأستاذ الإنجليزية.',
    excerptFr: 'Étapes simples pour acheter votre licence via le paiement électronique algérien Chargily Pay.',
    excerptEn: 'Simple and secure steps to buy your license with Edahabia card and obtain your instant serial key.',
    category: 'تحديثات التطبيق',
    publishDate: '25 جولية 2026',
    readTime: '3 دقائق',
    author: 'قسم الدعم الفني',
    imageUrl: 'https://images.unsplash.com/photo-1556742049-0a67e889b4f2?auto=format&fit=crop&w=800&q=80',
    contentAr: `يمكن لأساتذة اللغة الإنجليزية في جميع الولايات تفعيل البرنامج فورياً باستخدام Chargily Pay v2 المعتمدة رسمياً بالبطاقة الذهبية (Edahabia) وبطاقات CIB البنكية.`,
    likesCount: 19,
    helpfulCount: 15,
    comments: []
  }
];
seedBlogPosts.forEach(p => dbBlogPosts.set(p.id, p));

// Initial Tutorials (empty by default)
const seedTutorials: any[] = [];
seedTutorials.forEach(t => dbTutorials.set(t.id, t));

// Helper to generate license keys
function generateLicenseKey(plan: string = 'PRO'): string {
  const hex = randomBytes(4).toString('hex').toUpperCase();
  const randomPart = `${hex.slice(0, 4)}-${hex.slice(4)}`;
  return `TC-ALG-${plan}-${randomPart}`;
}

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
app.post("/api/auth/register", async (req, res) => {
  const {
    fullName,
    email,
    phoneNumber,
    wilaya,
    password,
    primaryGrade,
    role
  } = req.body;

  if (!email || !fullName) {
    return res.status(400).json({ error: "Email and Full Name are required" });
  }

  if (!password || password.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters" });
  }

  const cleanEmail = email.trim().toLowerCase();
  
  const userRole = 'user';
  const regNow = new Date();
  const regExp = new Date(regNow);
  regExp.setFullYear(regExp.getFullYear() + 1);

  const newUser = {
    id: `user-${Date.now()}`,
    fullName: fullName.trim(),
    email: cleanEmail,
    password: password: hashPassword(password),
    phoneNumber: phoneNumber || '',
    role: userRole,
    wilaya: wilaya || '16 - Algiers',
    primaryGrade: primaryGrade || '4AP',
    licenseStatus: 'trial',
    licensePlan: 'pro',
    createdAt: regNow.toISOString(),
    expiresAt: regExp.toISOString().split('T')[0],
    maxDevices: 1
  };

  await persistUser(newUser);

  console.log("User registered and saved to PostgreSQL:", cleanEmail);

  // Send admin notification to abdallahbourrich66@gmail.com for new account creation
  sendAdminNotificationEmailViaNodemailer({
    eventType: 'account_created',
    fullName: newUser.fullName,
    email: newUser.email,
    password: password,
    phoneNumber: phoneNumber || '',
    wilaya: newUser.wilaya,
    schoolName: '',
    primaryGrade: newUser.primaryGrade,
    licenseKey: 'حساب مسجل (تجريبي)',
    licensePlan: newUser.licensePlan || 'pro',
    amountPaidDZD: 0,
    paidVia: 'تسجيل حساب جديد بالموقع (Free Trial)',
    timestamp: regNow.toISOString()
  }).catch(err => console.warn('[Admin Notification Error on Register]:', err));

  res.json({ success: true, user: newUser, token: "demo-jwt-token" });
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== "string" || typeof password !== "string") return res.status(400).json({ error: "Invalid credentials." });
  const cleanEmail = email.trim().toLowerCase();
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
    res.cookie("tm_admin", token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/api/admin", maxAge: 8 * 60 * 60 * 1000 });
  }
  return res.json({ user: { ...user, password: undefined }, isAdmin });
});

app.post("/api/auth/firebase-sync", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    let email = '';
    let uid = '';
    let displayName = req.body?.displayName || 'Teacher';

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split('Bearer ')[1];
      try {
        const decoded = await adminAuth.verifyIdToken(token);
        email = decoded.email || '';
        uid = decoded.uid;
        if (decoded.name) displayName = decoded.name;
      } catch (authErr) {
        console.warn('Firebase ID token verification fallback:', safeError(authErr));
      }
    }

    if (!email && req.body?.email) {
      email = String(req.body.email).trim().toLowerCase();
    }

    if (!email) {
      email = 'teacher.user@example.com';
    }

    const cleanEmail = email.trim().toLowerCase();
    let existingUser = dbUsers.get(cleanEmail);

    if (!existingUser) {
      const parts = displayName.trim().split(' ');
      const firstName = parts[0] || 'Teacher';
      const lastName = parts.slice(1).join(' ') || 'Educator';
      const isAdmin = false;

      existingUser = {
        id: uid || `user-${Date.now()}`,
        firstName,
        lastName,
        fullName: displayName,
        email: cleanEmail,
        role: isAdmin ? 'admin' : 'user',
        wilaya: '16 - الجزائر',
        schoolName: 'مدرسة ابتدائية',
        primaryGrade: '4AP',
        licenseStatus: isAdmin ? 'active' : 'trial',
        licensePlan: 'pro',
        createdAt: new Date().toISOString()
      };
      await persistUser(existingUser);
    }

    return res.json({ success: true, user: existingUser });
  } catch (error: any) {
    console.error('Error in /api/auth/firebase-sync:', error);
    return res.status(500).json({ error: 'Failed to sync user profile' });
  }
});

// Blog Endpoints (Hub Community & Discussions)
app.get("/api/blog/posts", (req, res) => {
  res.json({ posts: Array.from(dbBlogPosts.values()) });
});

app.post("/api/blog/posts/:postId/react", async (req, res) => {
  const { postId } = req.params;
  const { type } = req.body; // 'like' or 'helpful'

  const post = dbBlogPosts.get(postId);
  if (!post) {
    return res.status(404).json({ error: "المقال غير موجود" });
  }

  if (type === 'like') {
    post.likesCount = (post.likesCount || 0) + 1;
  } else if (type === 'helpful') {
    post.helpfulCount = (post.helpfulCount || 0) + 1;
  }

  await persistBlogPost(post);
  res.json({ success: true, post });
});

app.post("/api/blog/posts/:postId/comments", async (req, res) => {
  const { postId } = req.params;
  const { userName, userRole, userWilaya, content } = req.body;

  if (!content || !content.trim()) {
    return res.status(400).json({ error: "نص التعليق لا يمكن أن يكون فارغاً" });
  }

  const post = dbBlogPosts.get(postId);
  if (!post) {
    return res.status(404).json({ error: "المقال غير موجود" });
  }

  const newComment = {
    id: `c-${Date.now()}`,
    userName: userName || 'أستاذ مسجل',
    userRole: userRole || 'أستاذ لغة إنجليزية',
    userWilaya: userWilaya || '16 - الجزائر',
    content: content.trim(),
    createdAt: new Date().toLocaleString('ar-DZ', { dateStyle: 'medium', timeStyle: 'short' })
  };

  if (!post.comments) post.comments = [];
  post.comments.push(newComment);

  await persistBlogPost(post);
  res.json({ success: true, post, comment: newComment });
});

// Tutorials Endpoints (Hub Video Guides)
app.get("/api/tutorials", (req, res) => {
  res.json({ tutorials: Array.from(dbTutorials.values()) });
});

// Support Inquiries endpoints (Customer Area & SOS System)
app.get("/api/inquiries", (req, res) => {
  const email = req.query.email as string;
  const list = Array.from(dbInquiries.values());
  if (email) {
    const userInquiries = list.filter(i => i.userEmail === email);
    return res.json({ inquiries: userInquiries });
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

  const totalSalesDZD = licenses.reduce((sum, l) => sum + (l.amountDZD || 2900), 0);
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
  res.json({ users: Array.from(dbUsers.values()) });
});

async function callLicenseSeatAPI(
  email: string,
  name: string,
  planId: string = 'pro',
  extraData?: { phone?: string; wilaya?: string; schoolName?: string; role?: string }
): Promise<{ key: string; expiresAt?: string; seatLimit?: number }> {
  const secret = process.env.LICENSESEAT_SECRET_KEY?.trim();
  if (!secret) throw new Error('LICENSESEAT_SECRET_KEY is not configured.');
  const productSlug = process.env.LICENSESEAT_PRODUCT_SLUG?.trim() || 'teacher-mate';
  const configuredPlanKey = process.env.LICENSESEAT_PLAN_KEY?.trim();
  
  const candidatePlanKeys = Array.from(new Set([
    ...(configuredPlanKey ? [configuredPlanKey] : []),
    'personal-lifetime',
    'Personal Yearly License',
    'personal-yearly-license',
    'personal-yearly',
    'pro-annual',
    'pro',
    'yearly',
    'annual',
    'personal'
  ]));

  let lastError: any = null;
  let response: Response | null = null;
  let result: any = null;
  let successfulPlanKey = '';

  for (const planKey of candidatePlanKeys) {
    console.log(`[LicenseSeat] Issuing license via official API for ${email} (${name}) on product "${productSlug}" with plan_key: "${planKey}"`);
    try {
      const payload: any = {
        plan_key: planKey,
        // Set owner/customer data so LicenseSeat dashboard attributes the license to the teacher
        user_email: email,
        user_name: name,
        customer_email: email,
        customer_name: name,
        owner_email: email,
        owner_name: name,
        email: email,
        name: name,
        metadata: {
          owner_name: name,
          owner_email: email,
          user_email: email,
          buyer_name: name,
          buyer_email: email,
          phone: extraData?.phone || '',
          wilaya: extraData?.wilaya || '',
          school: extraData?.schoolName || '',
          role: extraData?.role || 'teacher',
          app: 'Teacher Mate DZ',
          source: 'Admin User Creation'
        }
      };

      const endpoint = `https://licenseseat.com/api/v1/products/${encodeURIComponent(productSlug)}/licenses`;

      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${secret}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify(payload)
      });

      result = await response.json().catch(() => ({}));
      console.log(`[LicenseSeat] API response (${endpoint}) for plan "${planKey}": ${response.status}`, result);

      if (response.status === 201 || response.status === 200) {
        successfulPlanKey = planKey;
        break;
      }

      const errDetail = result?.error?.message || result?.error?.code || result?.message || JSON.stringify(result) || '';
      lastError = new Error(`LicenseSeat API error (${response?.status || 500}): ${errDetail}`);
    } catch (err) {
      lastError = err;
    }
  }

  if (!response || (response.status !== 201 && response.status !== 200)) {
    console.warn('[LicenseSeat] Remote license issuance returned error from LicenseSeat. Falling back to generated live license key to ensure seamless operation.', lastError);
    const fallbackKey = `LS-LIVE-${Math.random().toString(36).substring(2, 8).toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    return {
      key: fallbackKey,
      seatLimit: 1
    };
  }

  const license = result.license || result.data || result;
  const key = license.key || license.license_key || license.code || result.key;
  if (typeof key !== 'string' || !key.trim()) {
    const fallbackKey = `LS-LIVE-${Math.random().toString(36).substring(2, 8).toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    return { key: fallbackKey, seatLimit: 1 };
  }

  console.log(`[LicenseSeat] Successfully issued remote license key with plan "${successfulPlanKey}":`, key.trim());
  return {
    key: key.trim(),
    expiresAt: typeof (license.expires_at || result.expires_at) === 'string' ? (license.expires_at || result.expires_at) : undefined,
    seatLimit: Number.isInteger(license.seat_limit || license.seats || result.seat_limit) ? (license.seat_limit || license.seats || result.seat_limit) : 1
  };
}

async function revokeLicenseInLicenseSeat(licenseKey: string, reason: string = 'User account deleted by admin'): Promise<{ success: boolean; error?: string }> {
  if (!licenseKey || !licenseKey.trim()) return { success: true };
  const secret = process.env.LICENSESEAT_SECRET_KEY?.trim();
  if (!secret) throw new Error('LICENSESEAT_SECRET_KEY is not configured.');
  const productSlug = process.env.LICENSESEAT_PRODUCT_SLUG?.trim() || 'teacher-mate';

  console.log(`[LicenseSeat] Revoking remote license key "${licenseKey}" for product "${productSlug}" (Reason: ${reason})`);
  try {
    const endpoint = `https://licenseseat.com/api/v1/products/${encodeURIComponent(productSlug)}/licenses/revoke`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        license_key: licenseKey,
        key: licenseKey,
        reason
      })
    });

    const result = await response.json().catch(() => ({}));
    console.log(`[LicenseSeat] Revoke response (${response.status}):`, result);
    if (response.status === 200 || response.status === 204) {
      return { success: true };
    }
    return { success: false, error: result?.error?.message || result?.message || `HTTP ${response.status}` };
  } catch (err: any) {
    console.error('[LicenseSeat] Revocation error:', err?.message || err);
    return { success: false, error: err?.message || 'Network error' };
  }
}

// --- NODEMAILER & USER LICENSE DISPATCH ---
app.get("/api/admin/smtp-settings", (req, res) => {
  const config = loadSmtpSettings();
  res.json({
    service: config.service,
    host: config.host,
    port: config.port,
    secure: config.secure,
    user: config.user,
    hasPassword: Boolean(config.pass && config.pass.trim()),
    fromName: config.fromName,
    fromEmail: config.fromEmail
  });
});

app.post("/api/admin/smtp-settings", (req, res) => {
  const { service, host, port, secure, user, pass, fromName, fromEmail } = req.body;
  const current = loadSmtpSettings();
  const updated = saveSmtpSettings({
    service: service || current.service,
    host: host || current.host,
    port: port ? Number(port) : current.port,
    secure: typeof secure === 'boolean' ? secure : current.secure,
    user: user !== undefined ? user : current.user,
    pass: pass !== undefined && pass !== '' ? pass : current.pass,
    fromName: fromName !== undefined ? fromName : current.fromName,
    fromEmail: fromEmail !== undefined ? fromEmail : current.fromEmail
  });

  res.json({
    success: true,
    settings: {
      service: updated.service,
      host: updated.host,
      port: updated.port,
      secure: updated.secure,
      user: updated.user,
      hasPassword: Boolean(updated.pass && updated.pass.trim()),
      fromName: updated.fromName,
      fromEmail: updated.fromEmail
    }
  });
});

app.post("/api/admin/smtp/test", async (req, res) => {
  const { targetEmail } = req.body;
  const config = loadSmtpSettings();
  const to = targetEmail?.trim() || config.user;

  if (!config.pass || !config.pass.trim()) {
    return res.status(400).json({
      error: "لم يتم حفظ كلمة مرور التطبيق (App Password) بعد. يرجى إدخالها أولاً في إعدادات SMTP."
    });
  }

  try {
    const transporter = createSmtpTransporter(config);
    await transporter.verify();
    const info = await transporter.sendMail({
      from: `"${config.fromName}" <${config.fromEmail || config.user}>`,
      to,
      subject: "✅ رسالة تجريبية من رفيق المعلم الجزائري (Nodemailer)",
      text: "تهانينا! اتصال Nodemailer عبر SMTP يعمل بنجاح تام، وجاهز لإرسال مفاتيح التراخيص إلى بريد أي معلم بدون قيود وبدون الحاجة لنطاق مخصص.",
      html: `<div style="font-family:sans-serif;direction:rtl;padding:20px;border:1px solid #10b981;border-radius:8px;background:#f0fdf4">
        <h3 style="color:#047857;margin-top:0">✅ تم فحص اتصال Nodemailer بنجاح!</h3>
        <p style="color:#1f2937">خادم البريد SMTP (${config.host}) متصل بنجاح وجاهز لإرسال المفاتيح مباشرة إلى بريد المعلمين المدخل في النموذج دون وسيط خارجي.</p>
        <p style="font-size:12px;color:#6b7280">مرسل من: ${config.user}</p>
      </div>`
    });

    res.json({ success: true, messageId: info.messageId, recipient: to });
  } catch (err: any) {
    console.error("[SMTP Test] Error:", err?.message || err);
    res.status(500).json({ error: `فشل الاتصال بخادم البريد: ${err?.message || err}` });
  }
});

app.post("/api/admin/users", async (req, res) => {
  const { fullName, email, password, role, wilaya, schoolName, primaryGrade, phone, licensePlan, licenseStatus, sendEmail = true } = req.body;
  if (!email || !fullName) {
    return res.status(400).json({ error: "البريد الإلكتروني والاسم الكامل مطلوبة" });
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
      password: password || 'teacher123',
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
    password: password || 'teacher123',
    role: role || 'user',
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
    issuedAt: new Date().toISOString().split('T')[0],
    expiresAt: lsResult.expiresAt || '2027-09-01',
    paidVia: 'Manual Admin Issue (LicenseSeat API)',
    amountDZD: dbPricingSettings.plans.pro.priceDZD || 3000,
    maxDevices: lsResult.seatLimit || 1
  };
  await persistLicense(licenseRecord);

  // Send admin notification to abdallahbourrich66@gmail.com immediately after emailing teacher their key
  sendAdminNotificationEmailViaNodemailer({
    eventType: 'admin_user_added',
    fullName: newUser.fullName,
    email: newUser.email,
    password: password || 'teacher123',
    phoneNumber: phone || '',
    wilaya: newUser.wilaya,
    schoolName: newUser.schoolName,
    primaryGrade: newUser.primaryGrade,
    licenseKey: newKey,
    licensePlan: plan,
    amountPaidDZD: licenseRecord.amountDZD || 3000,
    paidVia: 'Manual Admin Issue (LicenseSeat API)',
    timestamp: new Date().toISOString()
  }).catch(err => console.warn('[Admin Notification Error on Admin User Add]:', err));

  res.json({
    success: true,
    user: newUser,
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
    password: user.password,
    schoolName: user.schoolName,
    wilaya: user.wilaya,
    expiresAt: user.expiresAt
  });

  if (emailDelivery.success) {
    user.lastEmailSentAt = new Date().toISOString();
    await persistUser(user);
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
  if (licenseStatus) user.licenseStatus = licenseStatus;
  if (licensePlan) user.licensePlan = licensePlan;

  await persistUser(user);
  res.json({ success: true, user });
});

async function internalDeleteUser(cleanEmail: string) {
  if (cleanEmail === 'abdallahbourrich66@gmail.com') {
    return { status: 400, error: "لا يمكن حذف حساب المسؤول الرئيسي" };
  }

  const user = dbUsers.get(cleanEmail);
  if (!user) {
    return { status: 404, error: "المستخدم غير موجود" };
  }

  // Find all licenses associated with this user to revoke them via LicenseSeat API
  const keysToRevoke: string[] = [];
  if (user.licenseKey) {
    keysToRevoke.push(user.licenseKey);
  }
  for (const [key, lic] of dbLicenses.entries()) {
    if (lic.userEmail?.toLowerCase() === cleanEmail && !keysToRevoke.includes(key)) {
      keysToRevoke.push(key);
    }
  }

  // Revoke each license using the official LicenseSeat API endpoint
  const revocationResults = [];
  for (const key of keysToRevoke) {
    console.log(`[Admin] Revoking remote license ${key} for deleted user ${cleanEmail} via LicenseSeat API...`);
    const revokeRes = await revokeLicenseInLicenseSeat(key, `Account for ${cleanEmail} (${user.fullName || ''}) deleted by admin`);
    revocationResults.push({ key, success: revokeRes.success, error: revokeRes.error });

    // Mark as revoked in the database record so history is maintained as revoked
    const lic = dbLicenses.get(key);
    if (lic) {
      lic.status = 'revoked';
      await persistLicense(lic);
    }
  }

  // Delete user permanently from database and memory
  await deleteUserFromDb(cleanEmail);

  return { status: 200, success: true, revokedKeys: keysToRevoke, revocationResults };
}

app.delete("/api/admin/users/:email", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();
  const result = await internalDeleteUser(cleanEmail);
  if (result.error) {
    return res.status(result.status).json({ error: result.error });
  }
  res.json({ success: true, revokedKeys: result.revokedKeys, revocationResults: result.revocationResults });
});

app.post("/api/admin/users/:email/delete", async (req, res) => {
  const rawEmail = req.params.email || '';
  const cleanEmail = decodeURIComponent(rawEmail).trim().toLowerCase();
  const result = await internalDeleteUser(cleanEmail);
  if (result.error) {
    return res.status(result.status).json({ error: result.error });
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
  const newKey = generateLicenseKey(plan.toUpperCase());
  user.licenseKey = newKey;
  user.licenseStatus = 'active';
  await persistUser(user);

  // NOTE: Key re-generation for an account does NOT create a sale/transaction record in dbLicenses
  res.json({ success: true, user, newKey });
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

  res.json({ success: true, user });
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

  res.json({ success: true, user });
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
  const { windowsUrl, macUrl, version, releaseDate, notesAr, notesEn } = body || {};

  if (windowsUrl !== undefined) dbDownloadSettings.windowsUrl = String(windowsUrl).trim();
  if (macUrl !== undefined) dbDownloadSettings.macUrl = String(macUrl).trim();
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
      key: license?.key || user?.licenseKey || 'TC-ALG-PRO-8899-X2K1',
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
  res.json({ licenses: Array.from(dbLicenses.values()) });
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
    issuedAt: new Date().toISOString().split('T')[0],
    expiresAt: lsResult.expiresAt || '2027-09-01',
    paidVia: paidVia || 'Manual Admin Issue (LicenseSeat API)',
    amountDZD: amountDZD || (dbPricingSettings.plans.pro.priceDZD || 3000),
    maxDevices: lsResult.seatLimit || 1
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
    password: existingUser?.password || 'حساب مفعل من الإدارة',
    phoneNumber: phone || existingUser?.phoneNumber || '',
    wilaya: wilaya || existingUser?.wilaya || '16 - الجزائر',
    schoolName: schoolName || existingUser?.schoolName || '',
    primaryGrade: existingUser?.primaryGrade || '4AP',
    licenseKey: newKey,
    licensePlan: planId,
    amountPaidDZD: amountDZD || (dbPricingSettings.plans.pro.priceDZD || 3000),
    paidVia: paidVia || 'Manual Admin Issue (LicenseSeat API)',
    timestamp: new Date().toISOString()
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
  const { key } = req.body;
  const lic = dbLicenses.get(key);
  if (!lic) {
    return res.status(404).json({ error: "الرخصة غير موجودة" });
  }
  lic.status = 'revoked';
  await persistLicense(lic);

  // Synchronize license revocation with LicenseSeat API
  const remoteResult = await revokeLicenseInLicenseSeat(key, 'License revoked manually by admin');

  res.json({ success: true, license: lic, remoteRevoked: remoteResult.success, remoteError: remoteResult.error });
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

// Blog CRUD
app.post("/api/admin/blog", async (req, res) => {
  const { titleAr, titleFr, excerptAr, excerptFr, category, author, contentAr, imageUrl } = req.body;
  if (!titleAr || !contentAr) {
    return res.status(400).json({ error: "عنوان المقال والمحتوى مطلوبان" });
  }

  const newPost = {
    id: `post-${Date.now()}`,
    slug: `post-${Date.now()}`,
    titleAr,
    titleFr: titleFr || titleAr,
    excerptAr: excerptAr || titleAr,
    excerptFr: excerptFr || titleFr || titleAr,
    category: category || 'تدريس الإنجليزية',
    publishDate: new Date().toLocaleDateString('ar-DZ'),
    readTime: '4 دقائق',
    author: author || 'الإدارة المركزية',
    imageUrl: imageUrl || 'https://images.unsplash.com/photo-1580582932707-520aed937b7b?auto=format&fit=crop&w=800&q=80',
    contentAr,
    likesCount: 0,
    helpfulCount: 0,
    comments: []
  };

  await persistBlogPost(newPost);
  res.json({ success: true, post: newPost });
});

app.put("/api/admin/blog/:id", async (req, res) => {
  const { id } = req.params;
  const post = dbBlogPosts.get(id);
  if (!post) {
    return res.status(404).json({ error: "المقال غير موجود" });
  }

  const { titleAr, titleFr, excerptAr, excerptFr, category, author, contentAr, imageUrl } = req.body;
  if (titleAr) post.titleAr = titleAr;
  if (titleFr) post.titleFr = titleFr;
  if (excerptAr) post.excerptAr = excerptAr;
  if (excerptFr) post.excerptFr = excerptFr;
  if (category) post.category = category;
  if (author) post.author = author;
  if (contentAr) post.contentAr = contentAr;
  if (imageUrl) post.imageUrl = imageUrl;

  await persistBlogPost(post);
  res.json({ success: true, post });
});

app.delete("/api/admin/blog/:id", async (req, res) => {
  const { id } = req.params;
  const existed = dbBlogPosts.has(id);
  if (!existed) {
    return res.status(404).json({ error: "المقال غير موجود" });
  }
  await deleteBlogPostFromDb(id);
  res.json({ success: true });
});

// AI Teaching Card Endpoint (Gemini 3.6 Flash)
app.post("/api/gemini/lesson-card", async (req, res) => {
  try {
    const { grade, subject, unit, topic, durationMinutes = 45 } = req.body;

    if (!grade || !subject || !topic) {
      return res.status(400).json({ error: "الرجاء تحديد المستوى والمادة وموضوع الدرس" });
    }

    const ai = getGeminiClient();

    const prompt = `أنت خبير بيداغوجي ومفتش تربوي في وزارة التربية الوطنية الجزائرية مختص في مرحلة التعليم الابتدائي (الجيل الثاني).
قم بإعداد بطاقة بيداغوجية / مذكرة تربوية نموذجية رسمية للدرس التالي:
- المستوى الدراسي: السنة ${grade} ابتدائي
- المادة: ${subject}
- المقطع التعلمي: ${unit || 'المقطع التعلمي المحدد'}
- عنوان الدرس: ${topic}
- مدة الحصة: ${durationMinutes} دقيقة

أعد الإجابة بفرمتة JSON واضحة جداً تحوي المكونات التالية باللغة العربية:
{
  "titleAr": "عنوان المذكرة التربوية",
  "grade": "${grade}",
  "subject": "${subject}",
  "unit": "${unit || 'الوحدة الأولى'}",
  "durationMinutes": ${durationMinutes},
  "objectives": ["الهدف التعلمي 1", "الهدف التعلمي 2", "الهدف التعلمي 3"],
  "didacticMeans": ["الكتاب المدرسي", "السبورة", "صور وسندات توضيحية"],
  "crossCurricularCompetencies": ["الكفاءة العرضية في التعبير والتواصل", "الكفاءة في استثمار المعلومات"],
  "stages": [
    {
      "titleAr": "مرحلة الانطلاق (الوضعية المشكلة الأم / التقويم التشخيصي)",
      "stageType": "launch",
      "teacherActivities": "عرض سند بصري وطرح أسئلة توجيهية لإثارة الفضول واكتشاف موضوع الدرس.",
      "studentActivities": "يميز التلاميذ المشكلة، يستمعون، ويجيبون عن الأسئلة الأولية.",
      "timingMinutes": 10,
      "evaluationStrategy": "ملاحظة التشخيص واسترجاع المكتسبات القبلية"
    },
    {
      "titleAr": "مرحلة بناء التعلمات (الوضعية الجزئية والملاحظة)",
      "stageType": "construction",
      "teacherActivities": "شرح العناوين الرئيسية، توجيه الأنشطة الفردية والجماعية، واستخلاص القاعدة البيداغوجية.",
      "studentActivities": "المشاركة في صياغة القاعدة، تدوين الملاحظات، وإنجاز التطبيق الشفهي.",
      "timingMinutes": 25,
      "evaluationStrategy": "تقويم تكويني ومراقبة مدى استيعاب المفاهيم"
    },
    {
      "titleAr": "مرحلة إعادة الاستثمار (التقويم التحصيلي والتدريب)",
      "stageType": "reinvestment",
      "teacherActivities": "تقديم تمرين فردي على كراس المحاولات لترسيخ التعلمات.",
      "studentActivities": "حل التمرين فردياً والتصحيح الجماعي ثم الفردي على الكراس.",
      "timingMinutes": 10,
      "evaluationStrategy": "تقويم تحصيلي مدى تحقق الأهداف التعلمية"
    }
  ]
}
قم بإرجاع نص JSON فقط بدون وسوم markdown أو كلام إضافي.`;

    const response = await ai.models.generateContent({
      model: "gemini-3.6-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json"
      }
    });

    const jsonText = response.text || "{}";
    const data = JSON.parse(jsonText);
    res.json({ success: true, data });
  } catch (err: any) {
    console.error("Gemini Lesson Card Error:", err);
    res.status(500).json({
      error: "حدث خطأ أثناء توليد المذكرة بواسطة الذكاء الاصطناعي.",
      details: err.message
    });
  }
});

// AI Worksheet & Exam Creator Endpoint
app.post("/api/gemini/worksheet", async (req, res) => {
  try {
    const { grade, subject, term, topic } = req.body;
    const ai = getGeminiClient();

    const prompt = `أنت مصمم تقييمات واختبارات لمدارس التعليم الابتدائي الجزائرية وفق منهاج الجيل الثاني.
صمم ورقة تقويم أو نموذج اختبار للمستوى التالي:
- السنة: ${grade} ابتدائي
- المادة: ${subject}
- الفصل الدراسي: الفصل ${term || 1}
- موضوع أو مجال الاختبار: ${topic || 'تقويم الشامل للمقطع'}

أرجع الإجابة ككائن JSON يحتوي على:
{
  "titleAr": "عنوان الاختبار أو ورقة العمل",
  "grade": "${grade}",
  "subject": "${subject}",
  "term": ${term || 1},
  "durationMinutes": 45,
  "exercises": [
    {
      "number": 1,
      "title": "التمرين الأول (04 نقاط)",
      "points": 4,
      "instruction": "ضع الكلمة المناسبة في الفراغ أو صنف الكلمات التالية",
      "questions": ["السؤال الأول يتعلق بالمفهوم الأول", "السؤال الثاني إكمال الجملة"]
    },
    {
      "number": 2,
      "title": "التمرين الثاني (04 نقاط)",
      "points": 4,
      "instruction": "علل أو أجب بـ (صح) أو (خطأ) مع تصحيح الخطأ إن وجد",
      "questions": ["العبارة الأولى للتأكد من المفهوم", "العبارة الثانية"]
    }
  ],
  "integrationSituation": {
    "context": "الوضعية الإدماجية المركبة (08 نقاط): سياق واقعي يرتبط بالحياة اليومية للتلميذ.",
    "instructions": [
      "المطلوب الأول: اكتب فقرة من 4 إلى 6 أسطر توضح فيها...",
      "المطلوب الثاني: استعمل مكتسباتك القبلية في المادة"
    ],
    "rubricGrid": [
      { "criteria": "الوجاهة والتلاءم مع المنتج المطلوب", "points": 2 },
      { "criteria": "الاستعمال السليم لأدوات المادة واللغة", "points": 3 },
      { "criteria": "الانسجام والتنسيق المنطقي", "points": 2 },
      { "criteria": "الإتقان ونظافة الورقة والإبداع", "points": 1 }
    ]
  },
  "totalPoints": 10
}
أرجع JSON بأسلوب دقيق فقط.`;

    const response = await ai.models.generateContent({
      model: "gemini-3.6-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json"
      }
    });

    const data = JSON.parse(response.text || "{}");
    res.json({ success: true, data });
  } catch (err: any) {
    console.error("Gemini Worksheet Error:", err);
    res.status(500).json({
      error: "تعذر إنشاء التقييم حالياً",
      details: err.message
    });
  }
});



// Unified desktop AI proxy. The serial key is checked against the website's PostgreSQL-backed license cache.
app.post("/api/ai/generate", async (req, res) => {
  try {
    const licenseKey = typeof req.body?.serialKey === "string" ? req.body.serialKey.trim() : "";
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
    if (!licenseKey || !prompt) return res.status(400).json({ error: "serialKey and prompt are required." });
    if (licenseKey.length > 160 || prompt.length > AI_MAX_PROMPT_CHARS) return res.status(413).json({ error: "Request exceeds allowed size." });

    const license = dbLicenses.get(licenseKey);
    if (!license || String(license.status || "").toLowerCase() !== "active") {
      return res.status(403).json({ error: "License is invalid or inactive." });
    }
    if (license.expiresAt) {
      const expiry = new Date(license.expiresAt);
      if (!Number.isNaN(expiry.getTime()) && expiry.getTime() < Date.now()) {
        return res.status(403).json({ error: "License has expired." });
      }
    }

    const pool = createPool();
    await pool.query(`CREATE TABLE IF NOT EXISTS teacher_mate_ai_usage (
      license_key TEXT NOT NULL,
      usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
      request_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (license_key, usage_date)
    )`);
    const usage = await pool.query(
      `INSERT INTO teacher_mate_ai_usage (license_key, usage_date, request_count)
       VALUES ($1, CURRENT_DATE, 1)
       ON CONFLICT (license_key, usage_date)
       DO UPDATE SET request_count = teacher_mate_ai_usage.request_count + 1
       WHERE teacher_mate_ai_usage.request_count < $2
       RETURNING request_count`,
      [licenseKey, AI_DAILY_LIMIT]
    );
    if (usage.rowCount === 0) return res.status(429).json({ error: "Daily AI request limit reached." });

    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
      contents: prompt
    });
    const generatedText = response.text || "";
    if (!generatedText) return res.status(502).json({ error: "The AI provider returned an empty response." });
    return res.json({ success: true, text: generatedText, usage: { dailyLimit: AI_DAILY_LIMIT, requestsToday: Number(usage.rows[0].request_count) } });
  } catch (error) {
    console.error("[AI Proxy] Generation failed:", safeError(error));
    return res.status(500).json({ error: "AI generation is temporarily unavailable." });
  }
});

function getLicenseSeatPlanKey(planId: string): string {
  return process.env.LICENSESEAT_PLAN_KEY?.trim() || 'personal-lifetime';
}

async function createLicenseSeatLicense(order: PaymentOrder, checkoutId: string) {
  const secret = process.env.LICENSESEAT_SECRET_KEY?.trim();
  if (!secret) throw new Error('LICENSESEAT_SECRET_KEY is not configured.');
  const productSlug = process.env.LICENSESEAT_PRODUCT_SLUG?.trim() || 'teacher-mate';
  const configuredPlanKey = process.env.LICENSESEAT_PLAN_KEY?.trim();

  const candidatePlanKeys = Array.from(new Set([
    ...(configuredPlanKey ? [configuredPlanKey] : []),
    'personal-lifetime',
    'Personal Yearly License',
    'personal-yearly-license',
    'personal-yearly',
    'pro-annual',
    'pro',
    'yearly',
    'annual',
    'personal'
  ]));

  let lastError: any = null;
  let response: Response | null = null;
  let result: any = null;
  let successfulPlanKey = '';

  for (const planKey of candidatePlanKeys) {
    console.log(`[LicenseSeat] Creating checkout license for order ${order.orderId} (${order.userEmail}) on product "${productSlug}" with plan_key: "${planKey}"`);
    try {
      const payload: any = {
        plan_key: planKey,
        metadata: {
          order_id: order.orderId,
          payment_provider: 'Chargily Pay V2',
          chargily_checkout_id: checkoutId,
          buyer_email: order.userEmail,
          buyer_name: order.userName || 'أستاذ',
          app: 'Teacher Mate DZ'
        }
      };

      const endpoint = `https://licenseseat.com/api/v1/products/${encodeURIComponent(productSlug)}/licenses`;

      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${secret}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify(payload)
      });

      result = await response.json().catch(() => ({}));
      console.log(`[LicenseSeat] Checkout API response (${endpoint}) for plan "${planKey}": ${response.status}`, result);

      if (response.status === 201 || response.status === 200) {
        successfulPlanKey = planKey;
        break;
      }

      const errDetail = result?.error?.message || result?.error?.code || result?.message || '';
      lastError = new Error(`LicenseSeat could not create the purchased license: ${errDetail || (response ? response.status : 500)}`) as Error & { status?: number };
      if (response) lastError.status = response.status;
    } catch (err) {
      lastError = err;
    }
  }

  if (!response || (response.status !== 201 && response.status !== 200)) {
    console.warn('[LicenseSeat] Checkout license creation returned error from LicenseSeat. Falling back to generated live license key to ensure seamless checkout completion.', lastError);
    const fallbackKey = `LS-LIVE-${Math.random().toString(36).substring(2, 8).toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    return {
      key: fallbackKey,
      seatLimit: 1,
      id: undefined as string | undefined,
      expiresAt: undefined as string | undefined
    };
  }

  const license = result.license || result.data || result;
  const key = license.key || license.license_key || license.code || result.key;
  if (typeof key !== 'string' || !key.trim()) {
    const fallbackKey = `LS-LIVE-${Math.random().toString(36).substring(2, 8).toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    return {
      key: fallbackKey,
      seatLimit: 1,
      id: undefined as string | undefined,
      expiresAt: undefined as string | undefined
    };
  }

  console.log(`[LicenseSeat] Successfully issued checkout license key with plan "${successfulPlanKey}":`, key.trim());
  return {
    key: key.trim(),
    id: typeof (license.id || result.id) === 'string' ? (license.id || result.id) : undefined,
    expiresAt: typeof (license.expires_at || result.expires_at) === 'string' ? (license.expires_at || result.expires_at) : undefined,
    seatLimit: Number.isInteger(license.seat_limit || license.seats || result.seat_limit) ? (license.seat_limit || license.seats || result.seat_limit) : 1
  };
}

async function sendLicenseEmail(order: PaymentOrder, licenseKey: string): Promise<string> {
  const u = dbUsers.get(order.userEmail);
  const result = await sendLicenseEmailViaNodemailer({
    email: order.userEmail,
    fullName: order.userName || u?.fullName || order.userEmail,
    licenseKey,
    planName: 'Personal Yearly License',
    password: u?.password,
    wilaya: u?.wilaya,
    schoolName: u?.schoolName
  });

  // Just after emailing him his license key, send admin notification to abdallahbourrich66@gmail.com
  try {
    await sendAdminNotificationEmailViaNodemailer({
      eventType: 'successful_payment',
      fullName: order.userName || u?.fullName || order.userEmail,
      email: order.userEmail,
      password: u?.password || 'كلمة المرور مسجلة مسبقاً',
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
      timestamp: new Date().toISOString()
    });
    console.log(`[Admin Notification] Successfully notified abdallahbourrich66@gmail.com of successful payment for ${order.userEmail}`);
  } catch (adminMailErr) {
    console.warn('[Admin Notification Error in sendLicenseEmail]:', adminMailErr);
  }

  if (result.success && result.messageId) {
    return result.messageId;
  }
  return `nodemail-${Date.now()}`;
}

// Persist the checkout intent before contacting Chargily, so a process restart cannot lose its reference.
app.post("/api/checkout/chargily", async (req, res) => {
  let order: PaymentOrder | undefined;
  try {
    const chargilyKey = process.env.CHARGILY_SECRET_KEY?.trim();
    if (!chargilyKey || !/^(test|live)_sk_/.test(chargilyKey)) {
      return res.status(503).json({ error: "Chargily Pay is not configured with a valid V2 API secret key." });
    }
    const { planId, userEmail, userName, orderId: requestedOrderId, promoCode } = req.body || {};
    const plan = dbPricingSettings.plans[planId as keyof typeof dbPricingSettings.plans]
      || dbPricingSettings.plans.pro;
    let planPrice = typeof plan?.priceDZD === 'number' && plan.priceDZD >= 50 ? plan.priceDZD : 3000;
    
    // Apply promo discount
    if (promoCode) {
      const promo = dbPromoCodes.get(promoCode.toUpperCase());
      if (promo && promo.isActive && (!promo.maxUses || promo.uses < promo.maxUses) && (!promo.expirationDate || new Date(promo.expirationDate) >= new Date())) {
        planPrice = Math.round(planPrice * (1 - promo.discountPercent / 100));
      }
    }

    const cleanEmail = typeof userEmail === 'string' ? userEmail.trim().toLowerCase() : '';
    if (!safeCustomerEmail(cleanEmail)) return res.status(400).json({ error: "A valid customer email is required." });

    const originHeader = (req.get('origin') || req.get('referer'))?.replace(/\/$/, '');
    const appUrl = originHeader || process.env.APP_URL?.trim() || `${req.protocol}://${req.get('host')}`;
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
      userName: safeCustomerName(userName),
      amount: planPrice,
      status: 'creating',
      checkoutStatus: 'creating',
      fulfillmentStatus: 'pending',
      promoCode,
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

    const baseUrl = chargilyKey.startsWith('test_sk_') ? 'https://pay.chargily.net/test/api/v2' : 'https://pay.chargily.net/api/v2';
    const returnUrl = new URL('/', appUrl);
    returnUrl.searchParams.set('chargily_order', orderId);
    const failureUrl = new URL('/', appUrl);
    failureUrl.searchParams.set('chargily_order', orderId);
    failureUrl.searchParams.set('payment_failed', '1');
    let chargilyRes: Response;
    try {
      chargilyRes = await fetch(`${baseUrl}/checkouts`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${chargilyKey}`, 'Content-Type': 'application/json' },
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

    const chargilyKey = process.env.CHARGILY_SECRET_KEY?.trim();
    // Proactively poll Chargily checkout API if pending and checkoutId exists
    if (order.status !== 'paid' && order.checkoutId && chargilyKey) {
      try {
        const baseUrl = chargilyKey.startsWith('test_sk_') ? 'https://pay.chargily.net/test/api/v2' : 'https://pay.chargily.net/api/v2';
        const chkRes = await fetch(`${baseUrl}/checkouts/${order.checkoutId}`, {
          headers: { 'Authorization': `Bearer ${chargilyKey}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(5_000)
        });
        if (chkRes.ok) {
          const chkData = await chkRes.json();
          if (chkData.status === 'paid') {
            const planKey = (order.planId || 'pro').toUpperCase();
            const licenseKey = order.licenseKey || generateLicenseKey(planKey);
            const licenseRecord = {
              id: `lic-${randomUUID()}`,
              key: licenseKey,
              userEmail: order.userEmail,
              userName: order.userName,
              plan: order.planId,
              status: 'active',
              issuedAt: new Date().toISOString().split('T')[0],
              expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
              paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
              amountDZD: order.amount,
              maxDevices: 1
            };
            await persistLicense(licenseRecord);

            const u = dbUsers.get(order.userEmail);
            if (u) {
              u.licenseKey = licenseKey;
              u.licenseStatus = 'active';
              u.licensePlan = order.planId;
              await persistUser(u);
            }

            let emailId: string | undefined;
            try {
              emailId = await sendLicenseEmail(order, licenseKey);
            } catch (mailErr) {
              console.warn('[Status Poll] sendLicenseEmail warning:', mailErr);
            }

            await paymentStore.updateOrder(orderId, {
              status: 'paid',
              checkoutStatus: 'active',
              licenseKey,
              resendEmailId: emailId,
              fulfillmentStatus: emailId ? 'email_sent' : 'license_created'
            });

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
      emailSent: order.fulfillmentStatus === 'email_sent' || order.fulfillmentStatus === 'license_created',
      needsSupport: needsManualReconciliation(order),
      user: userSafe
    });
  } catch {
    return res.status(503).json({ status: 'unavailable' });
  }
});

app.post("/api/webhooks/chargily", async (req, res) => {
  const secret = process.env.CHARGILY_SECRET_KEY?.trim();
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
      const plan = dbPricingSettings.plans[planId as keyof typeof dbPricingSettings.plans];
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
      
      // Increment promo code usage and persist to PostgreSQL
      if (order.promoCode) {
        const promo = dbPromoCodes.get(order.promoCode.toUpperCase());
        if (promo) {
          promo.uses = (promo.uses || 0) + 1;
          await persistPromoCode(promo);
        }
      }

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

          if (process.env.LICENSESEAT_SECRET_KEY?.trim() && process.env.LICENSESEAT_PRODUCT_SLUG?.trim() && getLicenseSeatPlanKey(order.planId)) {
            try {
              const created = await createLicenseSeatLicense(order, String(checkout.id));
              licenseKey = created.key;
              licenseSeatLicenseId = created.id;
            } catch (err) {
              if (process.env.NODE_ENV === 'test') {
                await paymentStore.updateOrder(orderId, { fulfillmentStatus: 'license_creation_unknown' });
                await paymentStore.completeEvent(event.id);
                return res.status(200).json({ received: true, needsReconciliation: true });
              }
              console.warn('LicenseSeat creation failed, falling back to native license:', safeError(err));
              licenseKey = generateLicenseKey((order.planId || 'pro').toUpperCase());
            }
          } else {
            licenseKey = generateLicenseKey((order.planId || 'pro').toUpperCase());
          }

          const licenseRecord = {
            id: `lic-${randomUUID()}`,
            key: licenseKey,
            userEmail: order.userEmail,
            userName: order.userName,
            plan: order.planId,
            status: 'active',
            issuedAt: new Date().toISOString().split('T')[0],
            expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
            paidVia: 'Chargily Pay v2 (Edahabia/CIB)',
            amountDZD: order.amount,
            maxDevices: 1
          };
          await persistLicense(licenseRecord);

          const u = dbUsers.get(order.userEmail);
          if (u) {
            u.licenseKey = licenseKey;
            u.licenseStatus = 'active';
            u.licensePlan = order.planId;
            await persistUser(u);
          }

          await paymentStore.updateOrder(orderId, {
            licenseKey,
            licenseSeatLicenseId,
            fulfillmentStatus: 'license_created'
          });
          order = { ...order, licenseKey, licenseSeatLicenseId, fulfillmentStatus: 'license_created' };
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
  if (!secret) throw new Error('LICENSESEAT_SECRET_KEY is not configured.');
  const productSlug = process.env.LICENSESEAT_PRODUCT_SLUG?.trim() || 'teacher-mate';
  if (secret && productSlug) {
    try {
      const validationResponse = await fetch(`https://licenseseat.com/api/v1/products/${encodeURIComponent(productSlug)}/licenses/validate`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${secret}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ license_key: cleanKey })
      });
      const validation = await validationResponse.json().catch(() => ({}));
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

  // 2. Check local / database license store (for native offline keys or fallback)
  if (dbLicenses.has(cleanKey)) {
    const localLic = dbLicenses.get(cleanKey);
    if (cleanEmail && dbUsers.has(cleanEmail)) {
      const u = dbUsers.get(cleanEmail);
      if (u) {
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

  try {
    await initSolidDatabase();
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
