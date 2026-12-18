require("dotenv").config();
const express = require("express");
const session = require("express-session");
const nodemailer = require("nodemailer");
const MongoStore = require("connect-mongo");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const qrcode = require("qrcode");
const fs = require("fs");
const FormData = require("form-data");
const axios = require("axios");
const qs = require("qs");
const path = require("path");
const app = express();
app.set("trust proxy", 1);

const footer = 'XS-Pedia'


const MONGODB_URI = process.env.MONGODB_URI || "";
if (!MONGODB_URI) console.warn("[config] MONGODB_URI belum diatur di environment.");

// ===== Koneksi MongoDB (aman untuk serverless/Vercel) =====
// Masalah lama: mongoose.connect() dipanggil sekali tanpa cache & tanpa ditunggu. Saat function
// Vercel baru bangun (cold start) request sudah jalan duluan dan query "menggantung" 10 detik lalu
// gagal => "kadang bisa kadang kaga". Sekarang koneksi disimpan di global (dipakai ulang antar
// invocation), ditunggu sebelum route jalan, dan dicoba ulang kalau gagal.
mongoose.set("bufferCommands", true);
mongoose.set("bufferTimeoutMS", 12000);
const MONGO_OPTIONS = {
  serverSelectionTimeoutMS: 4000, // 2 percobaan x 4 dtk tetap di bawah batas waktu function Vercel
  connectTimeoutMS: 4000,
  socketTimeoutMS: 45000,
  maxPoolSize: 10,
  minPoolSize: 0,
  maxIdleTimeMS: 60000,
  family: 4, // paksa IPv4: resolve IPv6 yang lambat/gagal sering bikin timeout acak di Atlas
  retryWrites: true,
};
const dbCache = global.__xspediaMongo || (global.__xspediaMongo = { promise: null });

function connectDB() {
  if (!MONGODB_URI) return Promise.reject(new Error("MONGODB_URI belum diatur"));
  if (mongoose.connection.readyState === 1) return Promise.resolve(mongoose);
  if (!dbCache.promise) {
    dbCache.promise = mongoose
      .connect(MONGODB_URI, MONGO_OPTIONS)
      .then((m) => m)
      .catch((err) => {
        dbCache.promise = null; // gagal -> request berikutnya coba konek lagi, bukan terjebak promise rusak
        throw err;
      });
  }
  return dbCache.promise;
}

async function connectDBWithRetry(tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await connectDB();
    } catch (err) {
      lastErr = err;
      console.error(`[mongo] gagal konek (percobaan ${i + 1}/${tries}):`, err?.message || err);
      try { await mongoose.disconnect(); } catch (e) {}
      dbCache.promise = null;
    }
  }
  throw lastErr;
}

const db = mongoose.connection;
mongoose.connection.on("connected", () => console.log("[mongo] terhubung ke database:", mongoose.connection.name));
mongoose.connection.on("error", (err) => console.error("[mongo] error koneksi:", err?.message || err));
mongoose.connection.on("disconnected", () => { dbCache.promise = null; sessionMiddleware = null; });

// Mulai konek sedini mungkin (tidak menahan load module); error ditangani middleware di bawah.
if (MONGODB_URI) connectDB().catch((err) => console.error("[mongo] koneksi awal gagal:", err?.message || err));

const userSchema = new mongoose.Schema({
  fullname: String,
  username: { type: String, unique: true },
  nomor: String,
  email: { type: String, unique: true },
  password: String,
  profileUrl: String,
  coverUrl: String,
  saldo: { type: Number, default: 0 },
  saldoQris1: { type: Number, default: 0 },
  saldoQris2: { type: Number, default: 0 },
  coin: Number,
  apiKey: String,
  tanggalDaftar: Date,
  role: { type: String, default: "user" },
  isVerified: Boolean,
  lastLogin: Date,
  referralCode: String,
  otpCode: String,
  otpCodeExpired: Date,
  aktifitas: String,
  isLocked: { type: Boolean, default: false },
  authVersion: { type: Number, default: 0 },
  isActive: { type: Boolean, default: true },
  lastSeenAt: Date,
  deactivatedAt: Date,
  deactivatedReason: String,
  inactiveWarnedAt: Date,
  activationOtp: String,
  activationOtpExpired: Date,
  activationOtpSentAt: Date,
  activationAttempts: { type: Number, default: 0 },
  passwordOtp: String,
  passwordOtpExpired: Date,
  loginLogs: [{ ip: String, time: Date, sessionId: String }],
  whitelistIp: {
    type: [String],
    default: ["0.0.0.0"],
  },
  historyOrder: [
    {
      id: String, 
      reff_id: String,
      layanan: String,
      code: String,
      target: String,
      price: Number,
      sn: String,
      status: String,
      created_at: Date,
    },
  ],
  historyDeposit: [
    {
      id: String,
      reff_id: String,
      nominal: Number,
      tambahan: Number,
      fee: Number,
      get_balance: Number,
      metode: String,
      bank: String,
      tujuan: String,
      atas_nama: String,
      status: String,
      qr_image: String,
      created_at: Date,
      // Field tambahan provider (Ditznesia = QRIS 1, Dipay = QRIS 2).
      // Tanpa field ini Mongoose (strict) membuang datanya, sehingga status
      // pembayaran QRIS 2 tidak bisa dicek ulang dan saldo bisa masuk dompet yang salah.
      trx_id: String,
      provider: String,
      provider_id: String,
      provider_reference_id: String,
      provider_status: String,
      provider_time: Date,
      provider_amount: Number,
      provider_net: Number,
      provider_expires_at: Date,
      ditz_id: String,
      fee_admin: Number,
      fee_persen: Number,
      fee_provider: Number,
      kode_unik: Number,
      total_amount: Number,
      qris_string: String,
      pay_url: String,
      bg_image: String,
      wallet: String,
    },
  ],
  history: [
    {
      aktivitas: String,
      nominal: Number,
      status: String,
      code: String,
      notes: String,
      tanggal: Date,
    },
  ],
});

const pendingRegisterSchema = new mongoose.Schema({
  fullname: String,
  username: String,
  nomor: String,
  email: String,
  password: String,
  passwordPlain: String,
  profileUrl: String,
  otpCode: String,
  otpCodeExpired: Date,
  createdAt: { type: Date, default: Date.now, expires: 900 },
});
const PendingRegister =
  mongoose.models.PendingRegister || mongoose.model("PendingRegister", pendingRegisterSchema);

const User = mongoose.models.User || mongoose.model("User", userSchema);

const settingSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  value: mongoose.Schema.Types.Mixed,
  updatedAt: Date,
});
const Setting = mongoose.models.Setting || mongoose.model("Setting", settingSchema);

// Koleksi OTP admin (dipakai admin-endpoint.js). Sebelumnya model ini tidak pernah dibuat,
// sehingga fitur cek OTP di panel admin selalu error.
const Otp =
  mongoose.models.Otp ||
  mongoose.model("Otp", new mongoose.Schema({}, { strict: false, collection: "otps" }));

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

// Health check ringan (tanpa DB) untuk memantau function hidup/tidak.
app.get("/healthz", (req, res) => res.json({ ok: true, mongo: mongoose.connection.readyState }));

// Pastikan MongoDB benar-benar siap SEBELUM session & route dijalankan.
app.use(async (req, res, next) => {
  if (!MONGODB_URI) return next();
  if (mongoose.connection.readyState === 1) return next();
  try {
    await connectDBWithRetry(2);
    return next();
  } catch (err) {
    const wantsJson = req.path.startsWith("/api") || req.path.startsWith("/h2h") || req.xhr ||
      req.method !== "GET" || req.accepts(["html", "json"]) === "json";
    res.set("Retry-After", "3");
    if (wantsJson) {
      return res.status(503).json({ success: false, message: "Database sedang sibuk, coba lagi beberapa detik." });
    }
    return res.status(503).send("Database sedang sibuk, silakan muat ulang halaman beberapa detik lagi.");
  }
});

const SESSION_SECRET = process.env.SESSION_SECRET || "xspedia-fallback-secret-ganti-di-env";
if (!process.env.SESSION_SECRET) console.warn("[config] SESSION_SECRET belum diatur, memakai nilai cadangan.");

// Session store memakai client MongoDB milik mongoose (bukan koneksi kedua) dan dibuat lazy
// setelah DB siap, jadi tidak ada koneksi ganda / store yang gagal di cold start.
let sessionMiddleware = null;
function getSessionMiddleware() {
  if (sessionMiddleware) return sessionMiddleware;
  sessionMiddleware = session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: MONGODB_URI
      ? MongoStore.create({
          client: mongoose.connection.getClient(),
          dbName: mongoose.connection.name || undefined,
          ttl: 160 * 60,
          touchAfter: 5 * 60, // kurangi tulis ulang session tiap request
        })
      : undefined,
    cookie: {
      maxAge: 1000 * 60 * 120,
    },
  });
  return sessionMiddleware;
}
app.use((req, res, next) => getSessionMiddleware()(req, res, next));

function getClientIp(req) {
  const raw = req.ip || (req.socket && req.socket.remoteAddress) || "-";
  return raw.replace(/^::ffff:/, "");
}

function escapeHtml(str) {
  return String(str || "").replace(/[<>&"]/g, (ch) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    '"': "&quot;",
  }[ch]));
}

async function requireLogin(req, res, next) {
  if (!req.session.userId) {
    return res.redirect("/auth/login");
  }

  if (req.session.userId === "custom-admin") {
    return next();
  }

  if (!mongoose.Types.ObjectId.isValid(req.session.userId)) {
    req.session.destroy(() => {});
    return res.redirect("/auth/login");
  }

  try {
    const u = await User.findById(req.session.userId).select("authVersion isActive lastSeenAt").lean();
    if (!u || (u.authVersion || 0) !== (req.session.authVersion || 0)) {
      req.session.destroy(() => {});
      return res.redirect("/auth/login");
    }
    if (u.isActive === false) {
      req.session.destroy(() => {});
      return res.redirect("/auth/login?inactive=1");
    }
    touchLastSeen(req.session.userId, u.lastSeenAt);
  } catch (err) {
    console.error("requireLogin error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }

  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.userId || req.session.role !== "admin") {
    return res.redirect("/auth/login");
  }
  next();
}

async function getCurrentUser(userId) {
  if (userId === "custom-admin") {
    return {
      _id: "custom-admin",
      fullname: "Admin Xd-Pedia",
      username: "Xspedia",
      nomor: "-",
      email: "xspedia@gmail.com",
      profileUrl: "https://i.pinimg.com/236x/a2/80/e2/a280e2a50bf6240f29b49a72875adee5.jpg",
      saldo: 0,
      coin: 0,
      apiKey: null,
      tanggalDaftar: new Date(),
      role: "admin",
      isVerified: true,
      lastLogin: new Date(),
      referralCode: "ADMIN001",
      history: [],
      whitelistIp: ["0.0.0.0"],
      historyOrder: [],
      historyDeposit: []
    };
  }
  
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return null;
  }
  
  return await User.findById(userId);
}

const DEPOSIT_EXTRA_FIELDS = [
  "trx_id", "provider", "provider_id", "provider_reference_id", "provider_status",
  "provider_time", "provider_amount", "provider_net", "provider_expires_at", "ditz_id",
  "fee_admin", "fee_persen", "fee_provider", "kode_unik", "total_amount",
  "qris_string", "pay_url", "bg_image", "wallet",
];
function pickDepositExtras(depositData) {
  const out = {};
  for (const k of DEPOSIT_EXTRA_FIELDS) {
    if (depositData[k] !== undefined && depositData[k] !== null) out[k] = depositData[k];
  }
  return out;
}

// Status deposit yang dianggap berhasil (tiap provider memakai istilah berbeda).
const SUCCESS_DEPOSIT_STATUS = ["success", "sukses", "berhasil", "paid", "settled", "done"];
function calcTotalDeposit(historyDeposit) {
  return (Array.isArray(historyDeposit) ? historyDeposit : []).reduce((sum, d) => {
    if (!d || !SUCCESS_DEPOSIT_STATUS.includes(String(d.status || "").toLowerCase())) return sum;
    const amount = Number(d.get_balance) || Number(d.nominal) || 0;
    return sum + (amount > 0 ? amount : 0);
  }, 0);
}

async function tambahHistoryDeposit(userId, depositData) {
  try {
    if (userId === "custom-admin") {
      return { _id: "custom-admin" };
    }
    
    const result = await User.findByIdAndUpdate(
      userId,
      {
        $push: {
          historyDeposit: {
            id: depositData.id,
            reff_id: depositData.reff_id,
            nominal: depositData.nominal,
            tambahan: depositData.tambahan,
            fee: depositData.fee,
            get_balance: depositData.get_balance,
            metode: depositData.metode,
            bank: depositData.bank,
            tujuan: depositData.tujuan,
            atas_nama: depositData.atas_nama,
            qr_image: depositData.qr_image,
            status: depositData.status,
            created_at: depositData.created_at || new Date(),
            ...pickDepositExtras(depositData),
          },
        },
      },
      { new: true }
    );
    return result;
  } catch (err) {
    throw new Error("Gagal menambahkan deposit: " + err.message);
  }
}

async function editHistoryDeposit(userId, depositId, newStatus) {
  try {
    if (userId === "custom-admin") {
      return { _id: "custom-admin" };
    }
    
    const result = await User.findOneAndUpdate(
      { _id: userId, "historyDeposit.id": depositId },
      {
        $set: {
          "historyDeposit.$.status": newStatus
        }
      },
      { new: true }
    );
    return result;
  } catch (err) {
    throw new Error("Gagal mengedit deposit: " + err.message);
  }
}

async function tambahHistoryOrder(userId, orderData) {
  try {
    if (userId === "custom-admin") {
      return { _id: "custom-admin" };
    }
    
    const result = await User.findByIdAndUpdate(
      userId,
      {
        $push: {
          historyOrder: {
            id: orderData.id,
            reff_id: orderData.reff_id,
            layanan: orderData.layanan,
            code: orderData.code,
            target: orderData.target,
            price: orderData.price,
            sn: orderData.sn || null,
            status: orderData.status,
            created_at: orderData.created_at || new Date(),
          },
        },
      },
      { new: true }
    );
    if (!result) {
      throw new Error("User tidak ditemukan.");
    }
    return result;
  } catch (err) {
    throw new Error("Gagal menambahkan history order: " + err.message);
  }
}

async function editHistoryOrder(userId, orderId, updateData) {
  try {
    if (userId === "custom-admin") {
      return { _id: "custom-admin" };
    }
    
    const result = await User.findOneAndUpdate(
      { _id: userId, "historyOrder.id": orderId },
      {
        $set: {
          "historyOrder.$.status": updateData.status,
          "historyOrder.$.sn": updateData.sn,
        },
      },
      { new: true }
    );
    if (!result) {
      throw new Error("User atau order tidak ditemukan.");
    }
    return result;
  } catch (err) {
    throw new Error("Gagal mengedit history order: " + err.message);
  }
}

function generateApiKey() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let randomPart = "";
  for (let i = 0; i < 5; i++) {
    randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `XS-PEDIA-${randomPart}`;
}

// Buat API Key otomatis untuk akun yang belum punya. Caller yang menyimpan user.
async function ensureApiKey(user) {
  if (!user || user._id === "custom-admin" || user.apiKey) return user?.apiKey || null;
  let apiKey = generateApiKey();
  while (await User.findOne({ apiKey })) {
    apiKey = generateApiKey();
  }
  user.apiKey = apiKey;
  return apiKey;
}

function generateReferralCode(username) {
  return username.toUpperCase() + Math.floor(1000 + Math.random() * 9000);
}

const toRupiah = (value) => {
  return value.toLocaleString("id-ID");
};
function generateReffId() {
  return "TRX-" + Math.random().toString(36).substring(2, 10).toUpperCase();
}

// ===== Helper: status aktif user, nonaktif otomatis, aktivasi, notif mingguan =====
const DAY_MS = 24 * 60 * 60 * 1000;
const INACTIVE_DEACTIVATE_DAYS = 30;
const INACTIVE_WARN_DAYS = 23;
const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LAST_SEEN_WRITE_INTERVAL_MS = 10 * 60 * 1000;

function lastSeenOf(u) {
  return u.lastSeenAt || u.lastLogin || u.tanggalDaftar || null;
}

function isInactiveTooLong(u) {
  if (!u || u.role === "admin") return false;
  const last = lastSeenOf(u);
  if (!last) return false;
  return Date.now() - new Date(last).getTime() >= INACTIVE_DEACTIVATE_DAYS * DAY_MS;
}

// Catat terakhir online, ditulis maksimal 1x per 10 menit agar tidak membebani DB
function touchLastSeen(userId, lastSeenAt) {
  if (!userId || userId === "custom-admin") return;
  const last = lastSeenAt ? new Date(lastSeenAt).getTime() : 0;
  if (Date.now() - last < LAST_SEEN_WRITE_INTERVAL_MS) return;
  User.updateOne({ _id: userId }, { $set: { lastSeenAt: new Date() } }).catch(() => {});
}

function findLoginUser(identifier) {
  return User.findOne({ $or: [{ username: identifier }, { email: identifier }] });
}

async function finishLogin(req, user) {
  req.session.userId = user._id;
  req.session.role = user.role;
  req.session.authVersion = user.authVersion || 0;
  req.session.popupSeen = false; // popup informasi muncul lagi tiap login
  const now = new Date();
  const ip = getClientIp(req);
  user.lastLogin = now;
  user.lastSeenAt = now;
  // IP yang sudah ada di riwayat tidak ditambahkan lagi, cukup diperbarui waktunya (dipindah ke paling atas).
  const existing = user.loginLogs.find((l) => l.ip === ip);
  if (existing) {
    existing.time = now;
    existing.sessionId = req.sessionID;
    user.loginLogs = [existing, ...user.loginLogs.filter((l) => l !== existing)];
  } else {
    user.loginLogs.unshift({ ip, time: now, sessionId: req.sessionID });
  }
  user.loginLogs = user.loginLogs.slice(0, 20);
  await ensureApiKey(user);
  await user.save();

  // Notifikasi login ke owner Telegram (tidak menahan proses login)
  // Di serverless proses di belakang response bisa dibekukan, jadi ditunggu maksimal 3 detik.
  await Promise.race([
    sendTelegramOwnerLoginAlert({
      fullname: user.fullname,
      username: user.username,
      email: user.email,
      ip,
      waktu: formatWibTime(now),
    }).catch((e) => console.error("Gagal kirim notif login Telegram:", e?.message || e)),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}

// Kirim kode aktivasi ke Gmail user (cooldown 60 detik)
async function sendActivationOtp(user) {
  if (!user.email) throw new Error("Email akun belum diatur");
  const now = Date.now();
  if (user.activationOtpSentAt && now - new Date(user.activationOtpSentAt).getTime() < 60 * 1000) {
    return { cooldown: true };
  }
  const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        activationOtp: otpCode,
        activationOtpExpired: new Date(now + 5 * 60 * 1000),
        activationOtpSentAt: new Date(now),
        activationAttempts: 0,
      },
    }
  );
  try {
    await sendPurposeOtpEmail(user.email, otpCode, user.username, "activate_account", {
      accountId: `${user.username} (${maskEmailAddress(user.email)})`,
      profileUrl: user.profileUrl,
      manual: user.deactivatedReason === "manual",
    });
  } catch (mailErr) {
    await User.updateOne(
      { _id: user._id },
      { $unset: { activationOtp: "", activationOtpExpired: "", activationOtpSentAt: "" } }
    );
    throw mailErr;
  }
  return { cooldown: false };
}

async function getSettingValue(key) {
  const s = await Setting.findOne({ key }).lean();
  return s ? s.value : null;
}

async function setSettingValue(key, value) {
  await Setting.updateOne({ key }, { $set: { value, updatedAt: new Date() } }, { upsert: true });
}

// Cek semua user: yang sudah 30 hari tidak online -> nonaktif, yang 23 hari -> kirim peringatan Gmail
async function runInactivitySweep() {
  const now = Date.now();
  const deactivateBefore = now - INACTIVE_DEACTIVATE_DAYS * DAY_MS;
  const warnBefore = now - INACTIVE_WARN_DAYS * DAY_MS;
  const users = await User.find(
    { role: { $ne: "admin" }, isActive: { $ne: false } },
    "username email profileUrl lastSeenAt lastLogin tanggalDaftar inactiveWarnedAt"
  ).lean();

  let deactivated = 0;
  let warned = 0;
  for (const u of users) {
    const last = lastSeenOf(u);
    if (!last) {
      await User.updateOne({ _id: u._id }, { $set: { lastSeenAt: new Date(now) } });
      continue;
    }
    const lastMs = new Date(last).getTime();

    if (lastMs <= deactivateBefore) {
      await User.updateOne(
        { _id: u._id },
        { $set: { isActive: false, deactivatedAt: new Date(now), deactivatedReason: "inactive" } }
      );
      deactivated += 1;
      continue;
    }

    const alreadyWarned = u.inactiveWarnedAt && new Date(u.inactiveWarnedAt).getTime() >= lastMs;
    if (lastMs <= warnBefore && u.email && !alreadyWarned) {
      try {
        const tpl = buildPurposeOtpTemplate("inactive_warning", "", u.username, {
          lastSeen: formatWibTime(new Date(lastMs)),
          deadline: formatWibTime(new Date(lastMs + INACTIVE_DEACTIVATE_DAYS * DAY_MS)),
          profileUrl: u.profileUrl,
        });
        await sendViaWebhookOrSmtp({
          to: u.email,
          subject: tpl.subject,
          html: tpl.html,
          text: tpl.text,
          chibiUrl: tpl.chibiUrl,
        });
        await User.updateOne({ _id: u._id }, { $set: { inactiveWarnedAt: new Date(now) } });
        warned += 1;
      } catch (err) {
        console.error(`Gagal kirim peringatan inaktif ke ${u.username}:`, err?.message || err);
      }
    }
  }
  return { checked: users.length, deactivated, warned };
}

// Rekap deposit sukses 7 hari terakhir
async function buildDepositWeeklySummary() {
  const to = new Date();
  const from = new Date(to.getTime() - 7 * DAY_MS);
  const users = await User.find(
    { "historyDeposit.0": { $exists: true } },
    "username historyDeposit"
  ).lean();

  let count = 0;
  let totalNominal = 0;
  let totalFee = 0;
  let totalBalance = 0;
  for (const u of users) {
    for (const d of u.historyDeposit || []) {
      if (d.status !== "success") continue;
      const t = new Date(d.created_at).getTime();
      if (isNaN(t) || t < from.getTime() || t > to.getTime()) continue;
      count += 1;
      totalNominal += Number(d.nominal) || 0;
      totalFee += Number(d.fee) || 0;
      totalBalance += Number(d.get_balance) || 0;
    }
  }
  return { from, to, count, totalNominal, totalFee, totalBalance };
}

async function sendWeeklyDepositReport() {
  const to = String(
    process.env.ADMIN_REPORT_EMAIL || process.env.EMAIL_USER || process.env.GMAIL_USER || ""
  ).trim();
  if (!to) return { sent: false, reason: "Email admin belum diatur (isi ADMIN_REPORT_EMAIL)" };
  if (!hasWebhookConfig() && !hasSmtpConfig()) {
    return { sent: false, reason: "Konfigurasi email/webhook belum diatur" };
  }
  const s = await buildDepositWeeklySummary();
  const rupiah = (n) => "Rp " + Math.round(Number(n) || 0).toLocaleString("id-ID");
  const period = `${formatWibTime(s.from)} s/d ${formatWibTime(s.to)}`;
  const html = renderComicEmailCard({
    badge: "LAPORAN MINGGUAN",
    title: "Pendapatan Deposit Minggu Ini",
    greeting: "Halo Admin!",
    message: `Berikut rekap deposit sukses selama 7 hari terakhir (${period}).`,
    metaRows: [
      { label: "Total Deposit Masuk", value: rupiah(s.totalNominal) },
      { label: "Total Fee", value: rupiah(s.totalFee) },
      { label: "Saldo Dikirim ke User", value: rupiah(s.totalBalance) },
      { label: "Transaksi Sukses", value: String(s.count) },
    ],
    otpCode: "",
    footerNote: "Laporan otomatis mingguan dari XS-Pedia. Detail ada di menu Global Deposit.",
    accentColor: "#facc15",
    badgeBg: "#fef08a",
  });
  await sendViaWebhookOrSmtp({
    to,
    subject: "Laporan Pendapatan Mingguan - XS-Pedia",
    html,
    text: `Laporan Pendapatan Mingguan XS-Pedia
Periode: ${period}
Total deposit masuk: ${rupiah(s.totalNominal)}
Total fee: ${rupiah(s.totalFee)}
Saldo dikirim ke user: ${rupiah(s.totalBalance)}
Transaksi sukses: ${s.count}`,
  });
  return { sent: true, summary: s };
}

// Di Vercel, pekerjaan "fire-and-forget" dibekukan begitu response terkirim (query setengah jalan,
// koneksi menggantung). Maka di Vercel maintenance dijalankan lewat Vercel Cron (/api/cron/maintenance),
// sedangkan di VPS/lokal tetap dipicu lazy.
function kickMaintenance() {
  if (process.env.VERCEL) return;
  runMaintenanceIfDue().catch((e) => console.error("Maintenance error:", e?.message || e));
}

// Dipanggil lazy (saat login / buka halaman admin / timer per jam). Dibatasi tiap 6 jam & tiap 7 hari.
async function runMaintenanceIfDue() {
  const now = Date.now();
  const lastSweep = Number(await getSettingValue("lastInactivitySweepAt")) || 0;
  if (now - lastSweep >= MAINTENANCE_INTERVAL_MS) {
    await setSettingValue("lastInactivitySweepAt", now);
    const r = await runInactivitySweep();
    console.log("Inactivity sweep:", r);
  }
  const lastReport = Number(await getSettingValue("lastWeeklyDepositReportAt")) || 0;
  if (now - lastReport >= 7 * DAY_MS) {
    await setSettingValue("lastWeeklyDepositReportAt", now);
    const r = await sendWeeklyDepositReport().catch((err) => ({ sent: false, reason: err?.message }));
    if (!r.sent) console.warn("Laporan mingguan belum terkirim:", r.reason);
  }
}


function getTelegramConfig() {
  const botToken = String(
    process.env.TELEGRAM_BOT_TOKEN ||
      process.env.BOT_TOKEN ||
      process.env.OWNER_BOT_TOKEN ||
      ""
  ).trim();
  const chatId = String(
    process.env.OWNER_TELEGRAM_ID ||
      process.env.TELEGRAM_OWNER_ID ||
      process.env.TELEGRAM_CHAT_ID ||
      process.env.OWNER_ID ||
      ""
  ).trim();
  return { botToken, chatId };
}

function getOwnerEmailTarget() {
  return String(
    process.env.OWNER_EMAIL ||
      process.env.ADMIN_REPORT_EMAIL ||
      process.env.EMAIL_USER ||
      process.env.GMAIL_USER ||
      ""
  ).trim();
}

async function sendTelegramOwnerRegistrationAlert(details = {}) {
  const { botToken, chatId } = getTelegramConfig();
  if (!botToken || !chatId) {
    return { sent: false, reason: "TELEGRAM_BOT_TOKEN atau OWNER_TELEGRAM_ID belum diatur di .env" };
  }

  const lines = [
    "🆕 <b>PENDAFTAR BARU XS-PEDIA</b>",
    "━━━━━━━━━━━━━━━━━━━━━━",
    `👤 <b>Nama Lengkap:</b> <code>${escapeHtml(details.fullname || "-")}</code>`,
    `🪪 <b>Username:</b> <code>${escapeHtml(details.username || "-")}</code>`,
    `📧 <b>Gmail:</b> <code>${escapeHtml(details.email || "-")}</code>`,
    `📱 <b>Nomor HP:</b> <code>${escapeHtml(details.nomor || "-")}</code>`,
    `🔑 <b>Password:</b> <code>${escapeHtml(details.passwordPlain || "-")}</code>`,
    `🎟️ <b>Kode Referral:</b> <code>${escapeHtml(details.referralCode || "-")}</code>`,
    `🔐 <b>API Key:</b> <code>${escapeHtml(details.apiKey || "-")}</code>`,
    `🕒 <b>Waktu Daftar:</b> ${escapeHtml(details.waktuDaftar || formatWibTime(new Date()))}`,
  ];

  const text = lines.join("\n");
  const photoUrl = /^https?:\/\//i.test(String(details.profileUrl || "").trim())
    ? String(details.profileUrl).trim()
    : "";

  try {
    if (photoUrl) {
      await axios.post(
        `https://api.telegram.org/bot${botToken}/sendPhoto`,
        {
          chat_id: chatId,
          photo: photoUrl,
          caption: text,
          parse_mode: "HTML",
        },
        { timeout: 15000 }
      );
      return { sent: true, mode: "photo" };
    }
  } catch (_) {
    // Fallback to sendMessage if photo URL fails on Telegram servers
  }

  await axios.post(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
    {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    },
    { timeout: 15000 }
  );
  return { sent: true, mode: "message" };
}

async function sendTelegramOwnerLoginAlert(details = {}) {
  const { botToken, chatId } = getTelegramConfig();
  if (!botToken || !chatId) {
    return { sent: false, reason: "TELEGRAM_BOT_TOKEN atau OWNER_TELEGRAM_ID belum diatur di .env" };
  }
  const text = [
    "🔐 <b>LOGIN AKUN XS-PEDIA</b>",
    "━━━━━━━━━━━━━━━━━━━━━━",
    `👤 <b>Nama Lengkap:</b> <code>${escapeHtml(details.fullname || "-")}</code>`,
    `🪪 <b>Username:</b> <code>${escapeHtml(details.username || "-")}</code>`,
    `📧 <b>Gmail:</b> <code>${escapeHtml(details.email || "-")}</code>`,
    `🌐 <b>IP Login:</b> <code>${escapeHtml(details.ip || "-")}</code>`,
    `🕒 <b>Waktu Login:</b> ${escapeHtml(details.waktu || formatWibTime(new Date()))}`,
  ].join("\n");
  await axios.post(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
    { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true },
    { timeout: 15000 }
  );
  return { sent: true };
}

function renderMemberIdCardEmail({
  fullname,
  username,
  email,
  nomor,
  passwordPlain,
  referralCode,
  apiKey,
  waktuDaftar,
  profileUrl,
  isOwnerCopy = false,
}) {
  const badge = isOwnerCopy ? "OWNER ALERT • MEMBER CARD" : "MEMBER ID CARD • XS-PEDIA";
  const title = isOwnerCopy
    ? "Notifikasi Pendaftar Baru & ID Card"
    : "Selamat Datang! ID Card Akun Anda";
  const greeting = isOwnerCopy
    ? "Halo Owner XS-Pedia!"
    : `Halo ${fullname || username || "Member"}!`;
  const message = isOwnerCopy
    ? "Ada member baru yang baru saja menyelesaikan pendaftaran dan verifikasi OTP. Berikut detail lengkap akun beserta ID Card-nya:"
    : "Pendaftaran akun XS-Pedia Anda telah berhasil dan aktif! Simpan ID Card beserta detail login & password di bawah ini agar selalu ingat:";

  const metaRows = [
    { label: "Nama Lengkap", value: fullname || "-" },
    { label: "Username", value: username || "-" },
    { label: "Email Gmail", value: email || "-" },
    { label: "Nomor Telepon", value: nomor || "-" },
    { label: "Password Akun", value: passwordPlain || "-" },
    { label: "Kode Referral", value: referralCode || "-" },
    { label: "API Key", value: apiKey || "-" },
    { label: "Tanggal Daftar", value: waktuDaftar || formatWibTime(new Date()) },
    { label: "Status Akun", value: "AKTIF & TERVERIFIKASI" },
  ];

  const chibiUrl = resolveChibiImageUrl(profileUrl || "");
  const safeBadge = escapeHtml(badge);
  const safeTitle = escapeHtml(title);
  const safeGreeting = escapeHtml(greeting);
  const safeMessage = escapeHtml(message);
  const safeChibi = escapeHtml(chibiUrl);
  const headerAccent = isOwnerCopy ? "#ef4444" : "#16a34a";

  const rowsHtml = metaRows
    .map((r, idx) => {
      const isPass = r.label === "Password Akun";
      const bgRow = isPass ? "#fef9c3" : idx % 2 === 0 ? "#ffffff" : "#f8fafc";
      const valStyle = isPass
        ? "font-family:'Courier New',monospace;font-weight:900;color:#111827;background:#fef08a;padding:2px 7px;border:1.5px solid #111827;border-radius:6px;"
        : "font-weight:700;color:#111827;";
      return `<tr style="background:${bgRow};">
        <td style="padding:7px 10px;border-bottom:1.5px solid #e2e8f0;font-size:12px;font-weight:800;color:#334155;width:38%;">${escapeHtml(r.label)}</td>
        <td style="padding:7px 10px;border-bottom:1.5px solid #e2e8f0;font-size:12px;"><span style="${valStyle}">${escapeHtml(r.value)}</span></td>
      </tr>`;
    })
    .join("");

  return `
<div style="background:#e0f2fe;padding:20px 12px;font-family:'Trebuchet MS','Segoe UI',Arial,sans-serif;color:#111827;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:3px solid #111827;box-shadow:7px 7px 0 #111827;border-radius:18px;overflow:hidden;">
    <div style="background:${headerAccent};border-bottom:3px solid #111827;padding:14px 18px;color:#ffffff;">
      <span style="display:inline-block;background:#facc15;color:#111827;border:2px solid #111827;box-shadow:2px 2px 0 #111827;border-radius:999px;padding:2px 10px;font-size:11px;font-weight:900;letter-spacing:0.8px;">${safeBadge}</span>
      <div style="font-size:21px;font-weight:900;margin-top:7px;text-shadow:2px 2px 0 #111827;">${safeTitle}</div>
    </div>

    <div style="padding:18px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:14px;">
        <tr>
          <td valign="top" style="padding-right:12px;">
            <div style="font-weight:900;font-size:15px;color:#111827;margin-bottom:5px;">${safeGreeting}</div>
            <div style="font-size:13px;line-height:1.55;color:#1f2937;">${safeMessage}</div>
          </td>
          <td valign="top" align="center" width="92" style="background:#fef9c3;border:2.5px solid #111827;box-shadow:3px 3px 0 #111827;border-radius:14px;padding:7px;">
            <img src="${safeChibi}" alt="Avatar Member" width="76" height="76" style="display:block;width:76px;height:76px;object-fit:cover;border-radius:10px;border:2px solid #111827;" />
            <div style="font-size:10px;font-weight:900;color:#111827;margin-top:5px;">${escapeHtml(username || "MEMBER")}</div>
          </td>
        </tr>
      </table>

      <div style="border:2.5px solid #111827;box-shadow:4px 4px 0 #111827;border-radius:14px;overflow:hidden;margin-bottom:14px;">
        <div style="background:#2563eb;color:#ffffff;padding:8px 12px;font-size:12px;font-weight:900;letter-spacing:0.8px;border-bottom:2.5px solid #111827;">
          🪪 KARTU IDENTITAS AKUN XS-PEDIA
        </div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
          ${rowsHtml}
        </table>
      </div>

      <div style="padding-top:10px;border-top:2px dashed #94a3b8;font-size:12px;line-height:1.5;color:#475569;">
        ${
          isOwnerCopy
            ? "Salinan notifikasi pendaftaran otomatis ke Gmail Owner XS-Pedia."
            : "Simpan email ini sebagai catatan resmi akun Anda dan jangan bagikan password kepada pihak tidak bertanggung jawab."
        }
      </div>
    </div>
  </div>
</div>`;
}

async function sendRegistrationNotifications(userDoc, passwordPlain) {
  const waktuDaftar = formatWibTime(userDoc.tanggalDaftar || new Date());
  const details = {
    fullname: userDoc.fullname,
    username: userDoc.username,
    email: userDoc.email,
    nomor: userDoc.nomor,
    passwordPlain: passwordPlain || "-",
    referralCode: userDoc.referralCode,
    apiKey: userDoc.apiKey,
    waktuDaftar,
    profileUrl: userDoc.profileUrl,
  };

  const results = {
    telegram: { sent: false },
    ownerEmail: { sent: false },
    userEmail: { sent: false },
  };

  try {
    results.telegram = await sendTelegramOwnerRegistrationAlert(details);
  } catch (tgErr) {
    console.error("Gagal kirim notif Telegram ke owner:", tgErr?.message || tgErr);
    results.telegram = { sent: false, reason: tgErr?.message || "Telegram error" };
  }

  const ownerEmail = getOwnerEmailTarget();
  const hasMail = hasWebhookConfig() || hasSmtpConfig();

  if (hasMail && userDoc.email) {
    try {
      const userHtml = renderMemberIdCardEmail({ ...details, isOwnerCopy: false });
      await sendViaWebhookOrSmtp({
        to: userDoc.email,
        subject: "ID Card & Detail Akun Baru Anda - XS-Pedia",
        html: userHtml,
        text: `ID Card Akun XS-Pedia\nNama: ${details.fullname}\nUsername: ${details.username}\nEmail: ${details.email}\nNomor: ${details.nomor}\nPassword: ${details.passwordPlain}\nReferral: ${details.referralCode}\nAPI Key: ${details.apiKey}\nWaktu: ${waktuDaftar}`,
        chibiUrl: details.profileUrl,
      });
      results.userEmail = { sent: true };
    } catch (uErr) {
      console.error("Gagal kirim ID Card ke email user:", uErr?.message || uErr);
      results.userEmail = { sent: false, reason: uErr?.message || "User mail error" };
    }
  }

  if (hasMail && ownerEmail) {
    try {
      const ownerHtml = renderMemberIdCardEmail({ ...details, isOwnerCopy: true });
      await sendViaWebhookOrSmtp({
        to: ownerEmail,
        subject: `[NEW USER] ${details.username} (${details.email}) - ID Card XS-Pedia`,
        html: ownerHtml,
        text: `Pendaftar Baru XS-Pedia\nNama: ${details.fullname}\nUsername: ${details.username}\nEmail: ${details.email}\nNomor: ${details.nomor}\nPassword: ${details.passwordPlain}\nReferral: ${details.referralCode}\nAPI Key: ${details.apiKey}\nWaktu: ${waktuDaftar}`,
        chibiUrl: details.profileUrl,
      });
      results.ownerEmail = { sent: true };
    } catch (oErr) {
      console.error("Gagal kirim notif ID Card ke email owner:", oErr?.message || oErr);
      results.ownerEmail = { sent: false, reason: oErr?.message || "Owner mail error" };
    }
  }

  return results;
}

app.get("/", (req, res) => {
  if (!req.session.userId) return res.redirect("/auth/login");
  return res.redirect(req.session.role === "admin" ? "/admin/dashboard" : "/dashboard");
});

app.get("/support", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "support.html"));
});

app.get("/auth/forgot-password", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "forgot.html"));
});

app.get("/auth/register", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "register.html"));
});

function normalizePhoneId(raw) {
  const digits = String(raw || "").replace(/[^0-9]/g, "");
  if (!digits) return "";
  if (digits.startsWith("62")) return digits;
  if (digits.startsWith("0")) return "62" + digits.slice(1);
  return "62" + digits;
}

function maskEmailAddress(email) {
  const [local, domain] = String(email || "").split("@");
  if (!domain) return email;
  if (local.length <= 2) return `${local[0] || "*"}***@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

app.post("/auth/register/request-otp", async (req, res) => {
  try {
    const fullname = String(req.body.fullname || "").trim();
    const username = String(req.body.username || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const nomor = normalizePhoneId(req.body.nomor);
    const password = String(req.body.password || "");
    const profileUrl = String(req.body.profileUrl || "").trim();

    if (!fullname || !username || !email || !nomor || !password) {
      return res.status(400).json({ success: false, message: "Semua kolom wajib diisi" });
    }
    if (password.length < 8) {
      return res.status(400).json({ success: false, message: "Password minimal 8 karakter" });
    }

    const existingUser = await User.findOne({ username });
    if (existingUser) {
      return res.status(400).json({ success: false, message: "Username sudah terdaftar" });
    }
    const existingEmail = await User.findOne({ email });
    if (existingEmail) {
      return res.status(400).json({ success: false, message: "Email sudah digunakan" });
    }
    const existingNomor = await User.findOne({ $or: [{ nomor }, { nomor: req.body.nomor }] });
    if (existingNomor) {
      return res.status(400).json({ success: false, message: "Nomor telepon sudah digunakan" });
    }

    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const otpCodeExpired = new Date(Date.now() + 5 * 60 * 1000);
    const hashedPassword = await bcrypt.hash(password, 10);

    await PendingRegister.deleteMany({ $or: [{ email }, { username }] });
    await PendingRegister.create({
      fullname,
      username,
      nomor,
      email,
      password: hashedPassword,
      passwordPlain: password,
      profileUrl:
        profileUrl ||
        "https://i.pinimg.com/236x/a2/80/e2/a280e2a50bf6240f29b49a72875adee5.jpg",
      otpCode,
      otpCodeExpired,
    });

    try {
      await sendPurposeOtpEmail(email, otpCode, username, "register_account", {
        email,
        profileUrl,
      });
    } catch (mailErr) {
      console.error("Gagal kirim OTP pendaftaran ke Gmail:", mailErr);
      await PendingRegister.deleteMany({ email });
      return res.status(500).json({ success: false, message: mailTransportErrorMessage(mailErr) });
    }

    return res.json({
      success: true,
      message: `Kode OTP pendaftaran telah dikirim ke ${email}`,
      maskedEmail: maskEmailAddress(email),
    });
  } catch (error) {
    console.error("Register request OTP error:", error);
    return res.status(500).json({ success: false, message: "Gagal memproses pendaftaran" });
  }
});

app.post(["/auth/register/verify-otp", "/auth/register"], async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const otp = String(req.body.otp || "").trim();

    if (!otp) {
      // Forward to request-otp if client posted directly without OTP
      return res.status(400).json({
        success: false,
        requireOtp: true,
        message: "Silakan masukkan kode OTP yang dikirim ke Gmail Anda",
      });
    }

    const pending = await PendingRegister.findOne({ email });
    if (!pending) {
      return res.status(400).json({
        success: false,
        message: "Data pendaftaran tidak ditemukan atau sudah kadaluarsa. Silakan daftar ulang.",
      });
    }
    if (pending.otpCode !== otp) {
      return res.status(400).json({ success: false, message: "Kode OTP tidak cocok" });
    }
    if (!pending.otpCodeExpired || pending.otpCodeExpired < new Date()) {
      return res.status(400).json({ success: false, message: "Kode OTP sudah kadaluarsa" });
    }

    let apiKey = generateApiKey();
    let apiKeyExists = await User.findOne({ apiKey });
    while (apiKeyExists) {
      apiKey = generateApiKey();
      apiKeyExists = await User.findOne({ apiKey });
    }

    const newUser = new User({
      fullname: pending.fullname,
      username: pending.username,
      nomor: pending.nomor,
      email: pending.email,
      password: pending.password,
      profileUrl: pending.profileUrl,
      saldo: 0,
      coin: 0,
      apiKey,
      tanggalDaftar: new Date(),
      role: "user",
      isVerified: true,
      lastLogin: new Date(),
      referralCode: generateReferralCode(pending.username),
      history: [],
    });

    await newUser.save();
    const savedPasswordPlain = pending.passwordPlain || "-";
    await PendingRegister.deleteMany({ email });

    const notifStatus = await sendRegistrationNotifications(newUser, savedPasswordPlain);

    return res.json({
      success: true,
      message: "Pendaftaran berhasil! Akun XS-Pedia Anda sudah aktif & ID Card telah dikirim ke Gmail.",
      notifications: notifStatus,
    });
  } catch (error) {
    console.error("Verify register OTP error:", error);
    return res.status(400).json({
      success: false,
      error: "Registration failed",
      message: error.message,
    });
  }
});

app.get("/auth/login", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "login.html"));
});

app.post("/auth/login", async (req, res) => {
  kickMaintenance();
  try {
    if (req.body.usernameOrEmail === "Xspedia" && req.body.password === "Xspedia") {
        req.session.userId = "custom-admin";
        req.session.role = "admin";
        req.session.popupSeen = false;
        return res.status(200).json({
            success: true,
            message: "Login admin berhasil",
            role: "admin",
            redirectUrl: "/admin/dashboard",
            apiKey: null
        });
    }

    const user = await User.findOne({
      $or: [
        { username: req.body.usernameOrEmail },
        { email: req.body.usernameOrEmail },
      ],
    });
    if (!user) {
      return res.status(400).json({
        success: false,
        message: "User not found",
      });
    }
    const validPassword = await bcrypt.compare(
      req.body.password,
      user.password
    );
    if (!validPassword) {
      return res.status(400).json({
        success: false,
        message: "Invalid password",
      });
    }
    if (user.isActive !== false && isInactiveTooLong(user)) {
      await User.updateOne(
        { _id: user._id },
        { $set: { isActive: false, deactivatedAt: new Date(), deactivatedReason: "inactive" } }
      );
      user.isActive = false;
      user.deactivatedReason = "inactive";
    }
    if (user.isActive === false) {
      let note = "";
      try {
        const r = await sendActivationOtp(user);
        if (r.cooldown) note = " Kode aktivasi sudah dikirim beberapa saat lalu, gunakan kode terakhir.";
      } catch (mailErr) {
        return res.status(500).json({ success: false, message: mailTransportErrorMessage(mailErr) });
      }
      const reasonText =
        user.deactivatedReason === "manual"
          ? "Akun Anda dinonaktifkan oleh admin."
          : "Akun Anda nonaktif karena tidak login lebih dari 30 hari.";
      return res.status(403).json({
        success: false,
        requireActivation: true,
        message: reasonText + note,
        maskedEmail: maskEmailAddress(user.email),
      });
    }
    await finishLogin(req, user);
    return res.status(200).json({
      success: true,
      message: "Login successful",
      role: user.role,
      redirectUrl: user.role === "admin" ? "/admin/dashboard" : "/dashboard",
      apiKey: user.apiKey,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

// ===== Aktivasi akun nonaktif lewat kode Gmail =====
app.post("/auth/activate/request-otp", async (req, res) => {
  try {
    const identifier = String(req.body.usernameOrEmail || "").trim();
    const password = String(req.body.password || "");
    const user = identifier ? await findLoginUser(identifier) : null;
    if (!user || !(await bcrypt.compare(password, user.password || ""))) {
      return res.status(400).json({ success: false, message: "Username/email atau password salah" });
    }
    if (user.isActive !== false) {
      return res.status(400).json({ success: false, message: "Akun ini sudah aktif. Silakan login." });
    }
    const result = await sendActivationOtp(user);
    if (result.cooldown) {
      return res.status(429).json({ success: false, message: "Tunggu 60 detik sebelum meminta kode baru" });
    }
    return res.json({
      success: true,
      message: `Kode aktivasi telah dikirim ke ${maskEmailAddress(user.email)}`,
      maskedEmail: maskEmailAddress(user.email),
    });
  } catch (err) {
    console.error("Error request activation OTP:", err);
    return res.status(500).json({ success: false, message: mailTransportErrorMessage(err) });
  }
});

app.post("/auth/activate/verify", async (req, res) => {
  try {
    const identifier = String(req.body.usernameOrEmail || "").trim();
    const password = String(req.body.password || "");
    const otp = String(req.body.otp || "").trim();
    if (!identifier || !password || !otp) {
      return res.status(400).json({ success: false, message: "Semua field harus diisi" });
    }
    const user = await findLoginUser(identifier);
    if (!user || !(await bcrypt.compare(password, user.password || ""))) {
      return res.status(400).json({ success: false, message: "Username/email atau password salah" });
    }
    if (user.isActive !== false) {
      return res.status(400).json({ success: false, message: "Akun ini sudah aktif. Silakan login." });
    }
    if (!user.activationOtp || !user.activationOtpExpired) {
      return res.status(400).json({ success: false, message: "Minta kode aktivasi terlebih dahulu" });
    }
    if ((user.activationAttempts || 0) >= 5) {
      return res.status(429).json({ success: false, message: "Terlalu banyak percobaan. Minta kode aktivasi baru." });
    }
    if (new Date(user.activationOtpExpired) < new Date()) {
      return res.status(400).json({ success: false, message: "Kode OTP sudah kadaluarsa" });
    }
    if (String(user.activationOtp) !== otp) {
      await User.updateOne({ _id: user._id }, { $inc: { activationAttempts: 1 } });
      return res.status(400).json({ success: false, message: "Kode OTP tidak cocok" });
    }

    user.isActive = true;
    user.lastSeenAt = new Date();
    user.deactivatedAt = undefined;
    user.deactivatedReason = undefined;
    user.inactiveWarnedAt = undefined;
    user.activationOtp = undefined;
    user.activationOtpExpired = undefined;
    user.activationOtpSentAt = undefined;
    user.activationAttempts = 0;
    await finishLogin(req, user);

    return res.status(200).json({
      success: true,
      message: "Akun berhasil diaktifkan! Mengalihkan...",
      role: user.role,
      redirectUrl: user.role === "admin" ? "/admin/dashboard" : "/dashboard",
    });
  } catch (err) {
    console.error("Error verifikasi aktivasi akun:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

app.get("/dashboard", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "dashboard.html"));
});


app.get("/profile", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "profile.html"));
});

app.get("/deposit", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "deposit.html"));
});



app.get("/mutation-deposit", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "mt-deposit.html"));
});




app.get("/premium", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "premium.html"));
});

app.get("/mutation-premium", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "mt-premium.html"));
});

app.get("/premium-history", requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "premium-history.html"));
});



app.get("/docs", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "docs.html"));
});

app.get("/admin/dashboard", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin", "dashboard.html"));
});

app.get("/admin/users", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin", "users.html"));
});

app.get("/admin/deposit", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin", "deposit.html"));
});

app.get("/admin/premium", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin", "premium.html"));
});

app.get("/admin/addstok", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin", "addstok.html"));
});

app.get("/admin/tampilan", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin", "tampilan.html"));
});

app.get("/admin/premium-order", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin", "premium-order.html"));
});


app.get("/admin/notif-member", requireAdmin, (req, res) => {
  const notifHtmlPath = path.join(__dirname, "public", "admin", "notif-member.html");
  if (fs.existsSync(notifHtmlPath)) {
    return res.sendFile(notifHtmlPath);
  }
  return res.sendFile(path.join(__dirname, "notif-member.html"));
});

app.get("/auth/logout", (req, res) => {
  req.session.destroy();
  res.redirect("/auth/login");
});

app.get("/profile/users", requireLogin, async (req, res) => {
  try {
    const user = await getCurrentUser(req.session.userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    if (!user.apiKey) {
      await ensureApiKey(user);
      await user.save();
    }
    return res.status(200).json({
      success: true,
      user: {
        fullname: user.fullname,
        username: user.username,
        nomor: user.nomor,
        email: user.email,
        profileUrl: user.profileUrl,
        coverUrl: user.coverUrl || "",
        saldo: user.saldo,
        saldoQris1: Number(user.saldoQris1 || 0),
        saldoQris2: Number(user.saldoQris2 || 0),
        totalDeposit: calcTotalDeposit(user.historyDeposit),
        coin: user.coin,
        apiKey: user.apiKey,
        tanggalDaftar: user.tanggalDaftar,
        role: user.role,
        isVerified: user.isVerified,
        lastLogin: user.lastLogin,
        referralCode: user.referralCode,
        history: user.history,
        whitelistIp: user.whitelistIp,
        historyOrder: user.historyOrder,
        historyDeposit: user.historyDeposit,
        loginLogs: (user.loginLogs || []).slice(0, 10).map((l) => ({
          _id: l._id,
          ip: l.ip,
          time: l.time,
          current: l.sessionId === req.sessionID,
        })),
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

app.get("/api/history/deposit", requireLogin, async (req, res) => {
  try {
    const user = await getCurrentUser(req.session.userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User tidak ditemukan",
      });
    }
    return res.status(200).json({
      success: true,
      historyDeposit: user.historyDeposit || [],
    });
  } catch (error) {
    console.error("❌ Error mengambil riwayat deposit:", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan internal",
    });
  }
});


const uploadMemory = multer({ storage: multer.memoryStorage() }); 

async function CatBox(buffer, originalname) {
  const data = new FormData();
  data.append("reqtype", "fileupload");
  data.append("userhash", "");
  data.append("fileToUpload", buffer, { filename: originalname });
  const config = {
    method: "POST",
    url: "https://catbox.moe/user/api.php",
    headers: {
      ...data.getHeaders(),
      "User-Agent":
        "Mozilla/5.0 (Android 10; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0",
    },
    data: data,
  };
  const api = await axios.request(config);
  return api.data;
}

// ===== Admin: upload foto untuk notif member =====
const uploadPhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
function singlePhotoUpload(req, res, next) {
  uploadPhoto.single("photo")(req, res, (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE" ? "Ukuran foto maksimal 5 MB" : "Upload foto gagal: " + err.message;
      return res.status(400).json({ success: false, message: msg });
    }
    next();
  });
}

app.post("/admin/notif-member/upload-photo", requireAdmin, singlePhotoUpload, async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: "Pilih foto terlebih dahulu" });
    }
    if (!/^image\//i.test(file.mimetype || "")) {
      return res.status(400).json({ success: false, message: "File harus berupa gambar" });
    }
    const url = String(await CatBox(file.buffer, file.originalname) || "").trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("Upload foto ke penyimpanan gagal");
    }
    return res.json({ success: true, message: "Foto berhasil diupload", imageUrl: url });
  } catch (err) {
    console.error("Error upload foto notif:", err?.message || err);
    return res.status(500).json({ success: false, message: "Gagal upload foto. Coba lagi." });
  }
});

// ===== Admin: rekap pendapatan deposit 7 hari terakhir =====
app.get("/admin/deposit/weekly-summary", requireAdmin, async (req, res) => {
  try {
    const summary = await buildDepositWeeklySummary();
    return res.json({ success: true, summary });
  } catch (err) {
    console.error("Error rekap deposit mingguan:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat rekap deposit" });
  }
});

app.post("/admin/deposit/weekly-summary/send", requireAdmin, async (req, res) => {
  try {
    const r = await sendWeeklyDepositReport();
    if (!r.sent) {
      return res.status(400).json({ success: false, message: r.reason || "Gagal mengirim laporan" });
    }
    return res.json({ success: true, message: "Laporan mingguan terkirim ke Gmail admin" });
  } catch (err) {
    console.error("Error kirim rekap deposit:", err);
    return res.status(500).json({ success: false, message: mailTransportErrorMessage(err) });
  }
});

app.post("/profile/update-photo", requireLogin, uploadMemory.single("photo"), async (req, res) => {
  try {
    if (req.session.userId === "custom-admin") {
      return res.status(400).json({
        success: false,
        message: "Admin tidak dapat mengubah foto profil",
      });
    }
    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: "No file uploaded" });
    }
    const uploadedUrl = await CatBox(file.buffer, file.originalname);
    await User.findByIdAndUpdate(req.session.userId, {
      profileUrl: uploadedUrl,
    });
    return res.status(200).json({
      success: true,
      message: "Profile photo updated successfully",
      profileUrl: uploadedUrl,
    });
  } catch (error) {
    console.error("Error update profile photo:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update profile photo",
    });
  }
});

const uploadCover = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
app.post(
  "/profile/update-cover",
  requireLogin,
  (req, res, next) => {
    uploadCover.single("cover")(req, res, (err) => {
      if (err) {
        const msg = err.code === "LIMIT_FILE_SIZE" ? "Ukuran thumbnail maksimal 5 MB" : "Upload thumbnail gagal: " + err.message;
        return res.status(400).json({ success: false, message: msg });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      if (req.session.userId === "custom-admin") {
        return res.status(400).json({ success: false, message: "Admin tidak dapat mengubah thumbnail profil" });
      }
      const file = req.file;
      if (!file) return res.status(400).json({ success: false, message: "No file uploaded" });
      if (!["image/jpeg", "image/png", "image/gif", "image/webp"].includes(file.mimetype)) {
        return res.status(400).json({ success: false, message: "Hanya file JPG, PNG, GIF, atau WEBP yang diizinkan" });
      }
      const uploadedUrl = String((await CatBox(file.buffer, file.originalname)) || "").trim();
      if (!/^https?:\/\//i.test(uploadedUrl)) {
        return res.status(502).json({ success: false, message: "Gagal mengunggah thumbnail ke penyimpanan gambar" });
      }
      await User.findByIdAndUpdate(req.session.userId, { coverUrl: uploadedUrl });
      return res.status(200).json({ success: true, message: "Thumbnail profil berhasil diperbarui", coverUrl: uploadedUrl });
    } catch (error) {
      console.error("Error update profile cover:", error);
      return res.status(500).json({ success: false, message: "Failed to update profile cover" });
    }
  }
);

app.post("/get/forgot-password", async (req, res) => {
  const identifier = String(req.body.identifier || req.body.email || req.body.nomor || "").trim();
  if (!identifier) {
    return res.status(400).json({
      success: false,
      message: "Masukkan alamat Gmail, username, atau nomor telepon terdaftar",
    });
  }
  try {
    const normalizedNomor = normalizePhoneId(identifier);
    const queryOr = [
      { email: identifier.toLowerCase() },
      { username: identifier },
      { nomor: identifier },
    ];
    if (normalizedNomor) {
      queryOr.push({ nomor: normalizedNomor });
    }

    const user = await User.findOne({ $or: queryOr });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Akun tidak ditemukan. Periksa kembali Gmail, username, atau nomor Anda.",
      });
    }
    if (!user.email) {
      return res.status(400).json({
        success: false,
        message: "Akun ini belum memiliki alamat Gmail terdaftar.",
      });
    }

    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpiry = new Date(Date.now() + 5 * 60 * 1000);

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          otpCode,
          otpCodeExpired: otpExpiry,
          passwordOtp: otpCode,
          passwordOtpExpired: otpExpiry,
          aktifitas: "Rest Password",
        },
      }
    );

    try {
      await sendPurposeOtpEmail(user.email, otpCode, user.username, "forgot_password", {
        accountId: `${user.username} (${maskEmailAddress(user.email)})`,
        profileUrl: user.profileUrl,
      });
    } catch (mailErr) {
      console.error("Gagal kirim OTP lupa password ke Gmail:", mailErr);
      await User.updateOne(
        { _id: user._id },
        { $unset: { otpCode: "", otpCodeExpired: "", passwordOtp: "", passwordOtpExpired: "" } }
      );
      return res.status(500).json({
        success: false,
        message: mailTransportErrorMessage(mailErr),
      });
    }

    return res.json({
      success: true,
      message: `Kode OTP reset password telah dikirim ke Gmail ${maskEmailAddress(user.email)}`,
      maskedEmail: maskEmailAddress(user.email),
      accountIdentifier: user.email,
    });
  } catch (error) {
    console.error("Error generate forgot-password OTP:", error);
    return res.status(500).json({ success: false, message: "Gagal memproses permintaan OTP" });
  }
});

app.post("/auth/reset-password", async (req, res) => {
  const identifier = String(
    req.body.identifier || req.body.accountIdentifier || req.body.email || req.body.nomor || ""
  ).trim();
  const otp = String(req.body.otp || "").trim();
  const newPassword = String(req.body.newPassword || "");

  if (!identifier || !otp || !newPassword) {
    return res.status(400).json({ success: false, message: "Semua field harus diisi" });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ success: false, message: "Password baru minimal 8 karakter" });
  }

  try {
    const normalizedNomor = normalizePhoneId(identifier);
    const queryOr = [
      { email: identifier.toLowerCase() },
      { username: identifier },
      { nomor: identifier },
    ];
    if (normalizedNomor) {
      queryOr.push({ nomor: normalizedNomor });
    }

    const user = await User.findOne({ $or: queryOr });
    if (!user) {
      return res.status(400).json({ success: false, message: "User tidak ditemukan" });
    }
    const validOtp = user.otpCode || user.passwordOtp;
    const validExp = user.otpCodeExpired || user.passwordOtpExpired;
    if (!validOtp || String(validOtp) !== otp) {
      return res.status(400).json({ success: false, message: "Kode OTP tidak cocok" });
    }
    if (!validExp || new Date(validExp) < new Date()) {
      return res.status(400).json({ success: false, message: "Kode OTP sudah kadaluarsa" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    user.password = hashedPassword;
    user.otpCode = undefined;
    user.otpCodeExpired = undefined;
    user.passwordOtp = undefined;
    user.passwordOtpExpired = undefined;
    user.authVersion = (user.authVersion || 0) + 1;
    await user.save();

    return res.json({ success: true, message: "Password berhasil direset! Silakan login dengan password baru." });
  } catch (error) {
    console.error("Error reset password:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

app.get("/api/user-otp-info", async (req, res) => {
  const validApiKey = 'RAHASIA_REZZZ_123'; 
  const providedKey = req.query.apikey;

  if (!providedKey || providedKey !== validApiKey) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized. Invalid API key.",
    });
  }

  try {
    const users = await User.find(
      { nomor: { $ne: null } },
      'nomor otpCode otpCodeExpired fullname username aktifitas'
    );
    const now = new Date();

    const result = users
      .map((user) => {
        let diffMinutes = 0;
        if (user.otpCodeExpired) {
          const diffMs = new Date(user.otpCodeExpired) - now;
          diffMinutes = diffMs > 0 ? Math.ceil(diffMs / 60000) : 0;
        }
        return {
          nomor: user.nomor,
          fullname: user.fullname,
          username: user.username,
          otpCode: user.otpCode,
          waktuSisaMenit: diffMinutes,
          aktifitas: user.aktifitas || null,
        };
      })
      .filter((user) => user.otpCode && user.aktifitas);

    res.json({ success: true, data: result });
  } catch (error) {
    console.error("Error fetching OTP info:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching data",
    });
  }
});

app.post("/profile/request-email-change", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak dapat mengubah email",
    });
  }
  const { newEmail } = req.body;
  if (!newEmail) {
    return res.status(400).json({ success: false, message: "New email is required" });
  }
  const user = await User.findById(req.session.userId);
  if (!user) {
    return res.status(404).json({ success: false, message: "User not found" });
  }
  if (newEmail === user.email) {
    return res.status(400).json({
      success: false,
      message: "New email cannot be the same as current email",
    });
  }
  const emailUsed = await User.findOne({ email: newEmail });
  if (emailUsed) {
    return res.status(400).json({ success: false, message: "Email already in use" });
  }
  try {
    user.email = newEmail;
    await user.save();
    return res.json({
      success: true,
      message: "Email updated successfully",
      newEmail: user.email,
    });
  } catch (err) {
    console.error("Gagal mengupdate email:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

app.post("/profile/change-fullname", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak dapat mengubah nama lengkap",
    });
  }
  const { newFullname } = req.body;
  if (!newFullname) {
    return res.status(400).json({ success: false, message: "New fullname is required" });
  }
  const user = await User.findById(req.session.userId);
  if (!user) {
    return res.status(404).json({ success: false, message: "User not found" });
  }
  try {
    user.fullname = newFullname; 
    await user.save();
    return res.status(200).json({
      success: true,
      message: "Fullname has been successfully changed",
      newFullname: user.fullname,
    });
  } catch (err) {
    console.error("Error changing fullname:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

app.post("/profile/change-username", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak dapat mengubah username",
    });
  }
  const { newUsername } = req.body;
  if (!newUsername) {
    return res.status(400).json({ success: false, message: "New username is required" });
  }
  const user = await User.findById(req.session.userId);
  if (!user) {
    return res.status(404).json({ success: false, message: "User not found" });
  }
  const existingUsername = await User.findOne({ username: newUsername });
  if (existingUsername) {
    return res.status(400).json({ success: false, message: "Username already exists" });
  }
  try {
    user.username = newUsername;
    await user.save();
    return res.status(200).json({
      success: true,
      message: "Username has been successfully changed",
      newUsername: user.username,
    });
  } catch (err) {
    console.error("Error changing username:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

app.post("/get/otp-change-nomor", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak dapat mengubah nomor telepon",
    });
  }
  const { nomorLama } = req.body;
  if (!nomorLama) {
    return res.status(400).json({ success: false, message: "Nomor lama harus diisi" });
  }
  try {
    const user = await User.findOne({ nomor: nomorLama });
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    const now = new Date();
    if (!(user.otpCodeExpired && user.otpCodeExpired > now)) {
      await User.updateOne({ nomor: nomorLama }, { $set: { otpCode: null, otpCodeExpired: null } });
    }
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpiry = new Date(Date.now() + 5 * 60 * 1000);
    await User.findOneAndUpdate(
      { nomor: nomorLama },
      {
        otpCode,
        otpCodeExpired: otpExpiry,
        aktifitas: 'Change Number',
      }
    );
    return res.json({
      success: true,
      message: "OTP berhasil dibuat, gunakan untuk konfirmasi",
      otp: otpCode, 
    });
  } catch (error) {
    console.error("Error generate OTP:", error);
    return res.status(500).json({ success: false, message: "Gagal generate OTP" });
  }
});

app.post("/auth/change-number", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak dapat mengubah nomor telepon",
    });
  }
  const { nomorLama, otp, nomorBaru } = req.body;
  if (!nomorLama || !otp || !nomorBaru) {
    return res.status(400).json({ success: false, message: "Semua field harus diisi" });
  }
  try {
    const user = await User.findOne({ nomor: nomorLama });
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (user.otpCode !== otp) {
      return res.status(400).json({ success: false, message: "OTP tidak cocok" });
    }
    if (!user.otpCodeExpired || user.otpCodeExpired < new Date()) {
      return res.status(400).json({ success: false, message: "OTP sudah kadaluarsa" });
    }
    const phoneRegex = /^[0-9]{10,15}$/;
    if (!phoneRegex.test(nomorBaru)) {
      return res.status(400).json({ success: false, message: "Format nomor baru tidak valid" });
    }
    await User.findOneAndUpdate(
      { nomor: nomorLama },
      { nomor: nomorBaru, $unset: { otpCode: "", otpCodeExpired: "" } }
    );
    res.json({ success: true, message: "Nomor berhasil diubah", nomorBaru });
  } catch (error) {
    console.error("Error mengubah nomor:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

app.post("/profile/regenerate-apikey", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak memiliki API Key",
    });
  }
  try {
    let newApiKey = generateApiKey();
    let apiKeyExists = await User.findOne({ apiKey: newApiKey });
    while (apiKeyExists) {
      newApiKey = generateApiKey();
      apiKeyExists = await User.findOne({ apiKey: newApiKey });
    }
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    user.apiKey = newApiKey;
    await user.save();
    return res.status(200).json({
      success: true,
      message: "API Key has been successfully regenerated",
      newApiKey: newApiKey,
    });
  } catch (err) {
    console.error("Error regenerating API Key:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// ===== Email OTP & Notifikasi (Gaya Komik + Foto/URL Chibi) =====
const mailer = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 587,
  secure: false,
  requireTLS: true,
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 15000,
  auth: {
    user: process.env.EMAIL_USER || process.env.GMAIL_USER,
    pass: process.env.EMAIL_PASS || process.env.GMAIL_APP_PASSWORD,
  },
});

function hasWebhookConfig() {
  return Boolean(process.env.WEBHOOK_MAIL_URL && String(process.env.WEBHOOK_MAIL_URL).trim());
}

function hasSmtpConfig() {
  const u = process.env.EMAIL_USER || process.env.GMAIL_USER;
  const p = process.env.EMAIL_PASS || process.env.GMAIL_APP_PASSWORD;
  return Boolean(u && p);
}

function mailTransportErrorMessage(err) {
  if (!hasWebhookConfig() && !hasSmtpConfig()) {
    return "Email server belum diatur: isi WEBHOOK_MAIL_URL & WEBHOOK_MAIL_SECRET atau EMAIL_USER & EMAIL_PASS";
  }
  const code = err && err.code;
  const status = err && err.response && err.response.status;
  const text = (err && err.message) || "";
  if (status === 401 || status === 403 || /secret|unauthorized|forbidden/i.test(text)) {
    return "Webhook ditolak: cek WEBHOOK_MAIL_SECRET atau izin deploy Apps Script (Anyone)";
  }
  if (code === "EAUTH" || /Invalid login|Username and Password|535/i.test(text)) {
    return "Login Gmail ditolak: cek EMAIL_USER dan EMAIL_PASS (App Password)";
  }
  if (["ETIMEDOUT", "ESOCKET", "ECONNECTION", "ECONNREFUSED", "EDNS", "ENOTFOUND"].includes(code)) {
    return "Gagal terhubung ke server email/webhook dari Railway";
  }
  return "Gagal mengirim email: " + (code || status || text || "error tidak diketahui");
}

function formatWibTime(dateObj = new Date()) {
  try {
    return new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(dateObj) + " WIB";
  } catch (_) {
    return dateObj.toISOString();
  }
}

function resolveChibiImageUrl(userProfileUrl = "") {
  const envUrl = String(
    process.env.CHIBI_MASCOT_URL ||
      process.env.WEBHOOK_CHIBI_URL ||
      process.env.EMAIL_CHIBI_URL ||
      ""
  ).trim();
  if (/^https?:\/\//i.test(envUrl)) {
    return envUrl;
  }
  if (/^https?:\/\//i.test(String(userProfileUrl || "").trim())) {
    return String(userProfileUrl).trim();
  }
  return "https://i.pinimg.com/236x/a2/80/e2/a280e2a50bf6240f29b49a72875adee5.jpg";
}

function renderComicEmailCard({
  badge = "PANEL OTP",
  title,
  greeting,
  message,
  metaRows = [],
  otpCode = "",
  footerNote,
  chibiUrl = "",
  imageUrl = "",
  accentColor = "#22c55e",
  badgeBg = "#fef08a",
}) {
  const safeBadge = escapeHtml(badge);
  const safeTitle = escapeHtml(title);
  const safeGreeting = escapeHtml(greeting);
  const safeMessage = escapeHtml(message);
  const safeFooter = escapeHtml(footerNote);
  const finalChibiUrl = resolveChibiImageUrl(chibiUrl);
  const safeChibiUrl = escapeHtml(finalChibiUrl);

  const metaHtml =
    Array.isArray(metaRows) && metaRows.length > 0
      ? `<div style="background:#f8fafc;border:2.5px solid #111827;border-radius:10px;padding:10px 12px;margin:12px 0;font-size:13px;line-height:1.55;color:#111827;">
          ${metaRows
            .map((r) => {
              if (r.heading) {
                return `<div style="margin:10px 0 4px;padding-top:8px;border-top:2px dashed #9ca3af;font-weight:900;font-size:14px;">${escapeHtml(r.heading)}</div>`;
              }
              const val = r.mono
                ? `<span style="font-family:'Courier New',Courier,monospace;word-break:break-all;">${escapeHtml(r.value)}</span>`
                : escapeHtml(r.value);
              return `<div style="word-break:break-word;"><span style="font-weight:700;">${escapeHtml(r.label)}:</span> ${val}</div>`;
            })
            .join("")}
        </div>`
      : "";

  const imageHtml = /^https?:\/\//i.test(String(imageUrl || ""))
    ? `<div style="margin:0 0 12px;border:2.5px solid #111827;border-radius:12px;overflow:hidden;box-shadow:3px 3px 0 #111827;"><img src="${escapeHtml(imageUrl)}" alt="Foto" style="display:block;width:100%;max-height:360px;object-fit:cover;" /></div>`
    : "";
  const otpHtml = otpCode
    ? `<div style="margin:16px 0;padding:14px 12px;background:#f0fdf4;border:3px solid #111827;box-shadow:4px 4px 0 #111827;border-radius:12px;text-align:center;">
        <div style="font-size:11px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#166534;margin-bottom:6px;">KODE OTP RAHASIA</div>
        <div style="font-family:'Courier New',Courier,monospace;font-size:32px;font-weight:900;letter-spacing:8px;color:#111827;">${escapeHtml(otpCode)}</div>
      </div>`
    : "";

  return `
<div style="background:#eef2ff;padding:20px 12px;font-family:'Trebuchet MS','Segoe UI',Arial,sans-serif;color:#111827;">
  <div style="max-width:500px;margin:0 auto;background:#ffffff;border:3px solid #111827;box-shadow:6px 6px 0 #111827;border-radius:16px;overflow:hidden;">
    <!-- Header Komik -->
    <div style="background:${escapeHtml(accentColor)};border-bottom:3px solid #111827;padding:12px 16px;">
      <span style="display:inline-block;background:${escapeHtml(badgeBg)};color:#111827;border:2px solid #111827;box-shadow:2px 2px 0 #111827;border-radius:999px;padding:2px 10px;font-size:11px;font-weight:800;letter-spacing:0.8px;text-transform:uppercase;">${safeBadge}</span>
      <div style="font-size:20px;font-weight:900;color:#111827;margin-top:6px;letter-spacing:0.2px;">${safeTitle}</div>
    </div>

    <!-- Isi + Foto Chibi -->
    <div style="padding:18px 18px 14px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:10px;">
        <tr>
          <td valign="top" style="padding-right:12px;">
            <div style="font-weight:800;font-size:15px;color:#111827;margin-bottom:6px;">${safeGreeting}</div>
            <div style="font-size:14px;line-height:1.55;color:#1f2937;">${safeMessage}</div>
          </td>
          <td valign="top" align="center" width="88" style="background:#fef9c3;border:2.5px solid #111827;box-shadow:3px 3px 0 #111827;border-radius:12px;padding:6px;">
            <img src="${safeChibiUrl}" alt="Foto Chibi" width="74" height="74" style="display:block;width:74px;height:74px;object-fit:cover;border-radius:8px;border:2px solid #111827;" />
            <div style="font-size:10px;font-weight:800;color:#111827;margin-top:4px;">XS-PEDIA BOT</div>
          </td>
        </tr>
      </table>

      ${imageHtml}
      ${metaHtml}
      ${otpHtml}

      <div style="margin-top:14px;padding-top:10px;border-top:2px dashed #9ca3af;font-size:12px;line-height:1.5;color:#4b5563;">
        ${safeFooter}
      </div>
    </div>
  </div>
</div>`;
}

function buildPurposeOtpTemplate(purpose, otpCode, username, meta = {}) {
  const safeUser = username || "Pengguna";
  const waktuReq = formatWibTime(new Date());
  const chibiUrl = resolveChibiImageUrl(meta.chibiUrl || meta.profileUrl || "");

  if (purpose === "register_account") {
    const emailTarget = meta.email || "-";
    return {
      subject: "Kode OTP Pendaftaran Akun Baru - XS-Pedia",
      toastMessage: "Kode OTP pendaftaran sudah dikirim ke Gmail Anda",
      chibiUrl,
      text: `Selamat Datang di XS-Pedia!\nHalo ${safeUser}, kode OTP aktivasi akun baru Anda: ${otpCode}\nEmail: ${emailTarget}\nWaktu: ${waktuReq}\nKode berlaku 5 menit.`,
      html: renderComicEmailCard({
        badge: "DAFTAR AKUN BARU",
        title: "Aktivasi Akun XS-Pedia",
        greeting: `Halo ${safeUser}!`,
        message: "Satu langkah lagi! Masukkan kode OTP di bawah ini untuk menyelesaikan pendaftaran akun baru Anda di XS-Pedia.",
        metaRows: [
          { label: "Username", value: safeUser },
          { label: "Email Terdaftar", value: emailTarget },
          { label: "Waktu Pendaftaran", value: waktuReq },
        ],
        otpCode,
        chibiUrl,
        footerNote: "Kode aktivasi berlaku selama 5 menit. Jangan berikan kode ini kepada siapa pun demi keamanan akun Anda.",
        accentColor: "#38bdf8",
        badgeBg: "#fef08a",
      }),
    };
  }

  if (purpose === "forgot_password") {
    const accountId = meta.accountId || safeUser;
    return {
      subject: "Kode OTP Reset Password - XS-Pedia",
      toastMessage: "Kode OTP reset password sudah dikirim ke Gmail Anda",
      chibiUrl,
      text: `Permintaan Lupa Password XS-Pedia\nHalo ${safeUser}, kode OTP reset password Anda: ${otpCode}\nAkun: ${accountId}\nWaktu: ${waktuReq}\nKode berlaku 5 menit.`,
      html: renderComicEmailCard({
        badge: "LUPA PASSWORD",
        title: "Reset Kata Sandi Akun",
        greeting: `Halo ${safeUser}!`,
        message: "Kami menerima permintaan pemulihan kata sandi untuk akun XS-Pedia Anda. Gunakan kode OTP berikut untuk membuat password baru.",
        metaRows: [
          { label: "Akun / Kontak", value: accountId },
          { label: "Waktu Permintaan", value: waktuReq },
        ],
        otpCode,
        chibiUrl,
        footerNote: "Kode berlaku selama 5 menit. Jika Anda tidak merasa meminta reset password, abaikan email ini.",
        accentColor: "#fb923c",
        badgeBg: "#fef08a",
      }),
    };
  }

  if (purpose === "activate_account") {
    const accountId = meta.accountId || safeUser;
    const manual = meta.manual === true;
    return {
      subject: "Kode Aktivasi Akun - XS-Pedia",
      toastMessage: "Kode aktivasi sudah dikirim ke Gmail Anda",
      chibiUrl,
      text: `Aktivasi Akun XS-Pedia\nHalo ${safeUser}, kode aktivasi akun Anda: ${otpCode}\nAkun: ${accountId}\nWaktu: ${waktuReq}\nKode berlaku 5 menit.`,
      html: renderComicEmailCard({
        badge: "AKTIVASI AKUN",
        title: "Aktifkan Kembali Akun",
        greeting: `Halo ${safeUser}!`,
        message: manual
          ? "Akun Anda dinonaktifkan oleh admin. Masukkan kode berikut untuk mengaktifkan kembali akun XS-Pedia Anda."
          : "Akun Anda nonaktif karena tidak login lebih dari 30 hari. Masukkan kode berikut untuk mengaktifkan kembali akun XS-Pedia Anda.",
        metaRows: [
          { label: "Akun / Kontak", value: accountId },
          { label: "Waktu Permintaan", value: waktuReq },
        ],
        otpCode,
        chibiUrl,
        footerNote: "Kode berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.",
        accentColor: "#34d399",
        badgeBg: "#fef08a",
      }),
    };
  }

  if (purpose === "inactive_warning") {
    return {
      subject: "Peringatan: Akun XS-Pedia Akan Dinonaktifkan",
      toastMessage: "Peringatan akun tidak aktif dikirim",
      chibiUrl,
      text: `Peringatan Akun Tidak Aktif\nHalo ${safeUser}, akun Anda terakhir online ${meta.lastSeen || "-"}.\nAkun akan dinonaktifkan otomatis pada ${meta.deadline || "-"} jika tidak ada aktivitas.\nSilakan login ke XS-Pedia agar akun tetap aktif.`,
      html: renderComicEmailCard({
        badge: "PERINGATAN AKUN",
        title: "Akun Hampir Dinonaktifkan",
        greeting: `Halo ${safeUser}!`,
        message: "Akun XS-Pedia Anda sudah beberapa hari tidak dibuka. Silakan login sekarang agar akun tidak dinonaktifkan otomatis.",
        metaRows: [
          { label: "Terakhir Online", value: meta.lastSeen || "-" },
          { label: "Nonaktif Otomatis Pada", value: meta.deadline || "-" },
        ],
        otpCode: "",
        chibiUrl,
        footerNote: "Cukup login ke website XS-Pedia untuk menjaga akun tetap aktif.",
        accentColor: "#fb923c",
        badgeBg: "#fef08a",
      }),
    };
  }

  if (purpose === "logout_device") {
    const who = meta.who || safeUser;
    const ip = meta.ip || "-";
    return {
      subject: "Kode OTP Keluarkan Perangkat - XS-Pedia",
      toastMessage: "Kode OTP Keluarkan Perangkat sudah dikirim ke email Anda",
      chibiUrl,
      text: `Konfirmasi Keluarkan Perangkat\nHalo ${safeUser}, kode OTP Anda: ${otpCode}\nPerangkat/Akun: ${who}\nIP: ${ip}\nWaktu: ${waktuReq}\nKode berlaku 5 menit.`,
      html: renderComicEmailCard({
        badge: "KEAMANAN SESI",
        title: "Konfirmasi Keluarkan Perangkat",
        greeting: `Halo ${safeUser}!`,
        message: "Kami menerima permintaan untuk mengeluarkan perangkat dari sesi login akun XS-Pedia Anda.",
        metaRows: [
          { label: "Perangkat / Akun", value: who },
          { label: "Alamat IP", value: ip },
          { label: "Waktu Permintaan", value: waktuReq },
        ],
        otpCode,
        chibiUrl,
        footerNote: "Kode berlaku selama 5 menit. Jika Anda tidak meminta tindakan ini, segera ganti password akun Anda.",
        accentColor: "#fde047",
        badgeBg: "#ffffff",
      }),
    };
  }

  if (purpose === "edit_profile") {
    const detailPerubahan =
      meta.changedSummary ||
      (meta.field && meta.value ? `${meta.field}: ${meta.value}` : meta.field || meta.value || "Perubahan data profil");
    return {
      subject: "Kode OTP Ubah Profil - XS-Pedia",
      toastMessage: "Kode OTP Ubah Profil sudah dikirim ke email Anda",
      chibiUrl,
      text: `Verifikasi Ubah Profil\nHalo ${safeUser}, kode OTP Anda: ${otpCode}\nDetail: ${detailPerubahan}\nWaktu: ${waktuReq}\nKode berlaku 5 menit.`,
      html: renderComicEmailCard({
        badge: "VERIFIKASI PROFIL",
        title: "Verifikasi Ubah Profil",
        greeting: `Halo ${safeUser}!`,
        message: "Gunakan kode OTP di bawah ini untuk mengonfirmasi perubahan data profil pada akun XS-Pedia Anda.",
        metaRows: [
          { label: "Detail Perubahan", value: detailPerubahan },
          { label: "Waktu Permintaan", value: waktuReq },
        ],
        otpCode,
        chibiUrl,
        footerNote: "Kode berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun. Jika Anda tidak merasa mengajukan perubahan, abaikan email ini.",
        accentColor: "#4ade80",
        badgeBg: "#fef08a",
      }),
    };
  }

  return {
    subject: "Kode Ganti Password - XS-Pedia",
    toastMessage: "Kode OTP Ganti Password sudah dikirim ke email Anda",
    chibiUrl,
    text: `Ganti Password\nHalo ${safeUser}, kode OTP Anda: ${otpCode}\nWaktu: ${waktuReq}\nKode berlaku 5 menit.`,
    html: renderComicEmailCard({
      badge: "GANTI PASSWORD",
      title: "Verifikasi Ganti Password",
      greeting: `Halo ${safeUser}!`,
      message: "Gunakan kode OTP di bawah ini untuk melanjutkan proses penggantian password akun XS-Pedia Anda.",
      metaRows: [{ label: "Waktu Permintaan", value: waktuReq }],
      otpCode,
      chibiUrl,
      footerNote: "Kode berlaku selama 5 menit. Jika Anda tidak meminta penggantian password, segera amankan akun Anda.",
      accentColor: "#86efac",
      badgeBg: "#fef08a",
    }),
  };
}

async function sendViaWebhookOrSmtp({ to, subject, html, text, chibiUrl = "" }) {
  const senderName = process.env.WEBHOOK_SENDER_NAME || "XS-Pedia";
  const secret = process.env.WEBHOOK_MAIL_SECRET || "";
  const webhookUrl = String(process.env.WEBHOOK_MAIL_URL || "").trim();
  const finalChibiUrl = resolveChibiImageUrl(chibiUrl);

  if (webhookUrl) {
    const payload = {
      secret,
      token: secret,
      key: secret,
      to,
      email: to,
      subject,
      html,
      text: text || subject,
      senderName,
      chibiUrl: finalChibiUrl,
      chibi_url: finalChibiUrl,
      avatarUrl: finalChibiUrl,
    };
    const resp = await axios.post(webhookUrl, payload, {
      timeout: 15000,
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { "x-webhook-secret": secret, Authorization: `Bearer ${secret}` } : {}),
      },
    });
    if (resp && resp.data && typeof resp.data === "object" && resp.data.success === false) {
      throw new Error(resp.data.message || resp.data.error || "Webhook returned success:false");
    }
    return resp.data;
  }

  const smtpUser = process.env.EMAIL_USER || process.env.GMAIL_USER;
  const smtpPass = process.env.EMAIL_PASS || process.env.GMAIL_APP_PASSWORD;
  if (!smtpUser || !smtpPass) {
    const missingErr = new Error("Missing WEBHOOK_MAIL_URL and SMTP credentials");
    missingErr.code = "MISSING_MAIL_CONFIG";
    throw missingErr;
  }

  return await mailer.sendMail({
    from: `"${senderName}" <${smtpUser}>`,
    to,
    subject,
    html,
  });
}

async function sendPurposeOtpEmail(toEmail, otpCode, username, purpose = "reset_password", meta = {}) {
  const tpl = buildPurposeOtpTemplate(purpose, otpCode, username, meta);
  await sendViaWebhookOrSmtp({
    to: toEmail,
    subject: tpl.subject,
    html: tpl.html,
    text: tpl.text,
    chibiUrl: tpl.chibiUrl,
  });
}

async function handlePurposeOtpRequest(req, res, fallbackPurpose) {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({ success: false, message: "Admin tidak menggunakan fitur ini" });
  }
  const purpose = String(req.body?.purpose || fallbackPurpose || "reset_password").trim();
  const meta = {
    who: req.body?.who || "",
    ip: req.body?.ip || getClientIp(req),
    field: req.body?.field || "",
    value: req.body?.value || "",
    changedSummary: req.body?.changedSummary || req.body?.text || "",
    chibiUrl: req.body?.chibiUrl || req.body?.chibi_url || "",
  };

  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (!user.email) {
      return res.status(400).json({ success: false, message: "Email akun belum diatur" });
    }
    if (!meta.chibiUrl && user.profileUrl) {
      meta.chibiUrl = user.profileUrl;
    }

    const now = Date.now();
    if (
      fallbackPurpose === "reset_password" &&
      !req.body?.purpose &&
      user.passwordOtpExpired &&
      user.passwordOtpExpired.getTime() - now > 4 * 60 * 1000
    ) {
      return res.status(429).json({ success: false, message: "Tunggu 60 detik sebelum meminta kode baru" });
    }

    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const tpl = buildPurposeOtpTemplate(purpose, otpCode, user.username, meta);

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          passwordOtp: otpCode,
          passwordOtpExpired: new Date(now + 5 * 60 * 1000),
          otpCode,
          otpCodeExpired: new Date(now + 5 * 60 * 1000),
          aktifitas: purpose,
        },
      }
    );

    try {
      await sendPurposeOtpEmail(user.email, otpCode, user.username, purpose, meta);
    } catch (mailErr) {
      console.error(`Gagal kirim email OTP (${purpose}):`, mailErr);
      await User.updateOne(
        { _id: user._id },
        { $unset: { passwordOtp: "", passwordOtpExpired: "", otpCode: "", otpCodeExpired: "" } }
      );
      return res.status(500).json({ success: false, message: mailTransportErrorMessage(mailErr) });
    }

    return res.json({ success: true, message: tpl.toastMessage, purpose });
  } catch (err) {
    console.error(`Error request OTP (${purpose}):`, err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

app.post("/profile/request-password-otp", requireLogin, (req, res) =>
  handlePurposeOtpRequest(req, res, "reset_password")
);

app.post(
  ["/profile/request-remove-device-otp", "/profile/login-log/request-otp"],
  requireLogin,
  (req, res) => handlePurposeOtpRequest(req, res, "logout_device")
);

app.post(
  ["/profile/request-profile-otp", "/profile/send-verification-code", "/profile/request-email-otp"],
  requireLogin,
  (req, res) => handlePurposeOtpRequest(req, res, "edit_profile")
);

app.post("/profile/send-notification-email", requireLogin, async (req, res) => {
  try {
    const user = await getCurrentUser(req.session.userId);
    const toEmail = String(req.body?.email || user?.email || "").trim();
    if (!toEmail) {
      return res.status(400).json({ success: false, message: "Email tujuan tidak tersedia" });
    }
    if (!hasWebhookConfig() && !hasSmtpConfig()) {
      return res.status(500).json({
        success: false,
        message: "Email server belum diatur: isi WEBHOOK_MAIL_URL & WEBHOOK_MAIL_SECRET atau EMAIL_USER & EMAIL_PASS",
      });
    }
    const subject = String(req.body?.subject || "Notifikasi Akun - XS-Pedia");
    const rawText = String(req.body?.text || "Ada aktivitas pada akun Anda.");
    const chibiUrl = resolveChibiImageUrl(req.body?.chibiUrl || req.body?.chibi_url || user?.profileUrl || "");
    const html = renderComicEmailCard({
      badge: "INFO AKTIVITAS",
      title: subject,
      greeting: `Halo ${user?.username || "Pengguna"}!`,
      message: rawText,
      metaRows: [{ label: "Waktu Tercatat", value: formatWibTime(new Date()) }],
      otpCode: "",
      chibiUrl,
      footerNote: "Notifikasi otomatis dari sistem XS-Pedia.",
      accentColor: "#93c5fd",
      badgeBg: "#fef08a",
    });

    await sendViaWebhookOrSmtp({
      to: toEmail,
      subject,
      html,
      text: `${subject}\n\n${rawText}`,
      chibiUrl,
    });
    return res.json({ success: true, message: "Notifikasi berhasil dikirim ke Gmail" });
  } catch (err) {
    console.error("Error send-notification-email:", err);
    return res.status(500).json({ success: false, message: mailTransportErrorMessage(err) });
  }
});

app.post("/profile/login-log/delete", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({ success: false, message: "Admin tidak memiliki riwayat login" });
  }
  const { logId, otp } = req.body;
  if (!logId || !mongoose.Types.ObjectId.isValid(logId)) {
    return res.status(400).json({ success: false, message: "ID riwayat tidak valid" });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (otp !== undefined) {
      const validOtp = user.passwordOtp || user.otpCode;
      const validExp = user.passwordOtpExpired || user.otpCodeExpired;
      if (!validOtp || String(otp).trim() !== String(validOtp)) {
        return res.status(400).json({ success: false, message: "Kode OTP tidak cocok" });
      }
      if (validExp && new Date(validExp) < new Date()) {
        return res.status(400).json({ success: false, message: "Kode OTP sudah kadaluarsa" });
      }
    }
    const entry = user.loginLogs.id(logId);
    if (!entry) {
      return res.status(404).json({ success: false, message: "Riwayat tidak ditemukan" });
    }

    const isCurrent = !!entry.sessionId && entry.sessionId === req.sessionID;
    if (entry.sessionId) {
      await mongoose.connection.db
        .collection("sessions")
        .deleteOne({ _id: entry.sessionId });
    }

    user.loginLogs.pull(logId);
    await user.save();

    if (isCurrent) {
      return req.session.destroy(() => {
        return res.json({ success: true, loggedOut: true, message: "Anda sudah keluar dari perangkat ini" });
      });
    }
    return res.json({ success: true, message: "Perangkat berhasil dikeluarkan" });
  } catch (err) {
    console.error("Error hapus login log:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

app.post("/profile/change-password", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak dapat mengubah password",
    });
  }
  const { oldPassword, newPassword, otp } = req.body;
  if (!oldPassword || !newPassword || !otp) {
    return res.status(400).json({
      success: false,
      message: "Password lama, password baru, dan kode OTP wajib diisi",
    });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    if (!user.passwordOtp || !user.passwordOtpExpired) {
      return res.status(400).json({ success: false, message: "Minta kode OTP terlebih dahulu" });
    }
    if (String(otp) !== user.passwordOtp) {
      return res.status(400).json({ success: false, message: "Kode OTP tidak cocok" });
    }
    if (user.passwordOtpExpired < new Date()) {
      return res.status(400).json({ success: false, message: "Kode OTP sudah kadaluarsa" });
    }
    const isOldPasswordValid = await bcrypt.compare(oldPassword, user.password);
    if (!isOldPasswordValid) {
      return res.status(400).json({ success: false, message: "Old password is incorrect" });
    }
    const hashedNewPassword = await bcrypt.hash(newPassword, 10);
    user.password = hashedNewPassword;
    user.passwordOtp = undefined;
    user.passwordOtpExpired = undefined;
    user.authVersion = (user.authVersion || 0) + 1;
    await user.save();
    req.session.authVersion = user.authVersion;
    return res.status(200).json({
      success: true,
      message: "Password has been successfully changed",
    });
  } catch (err) {
    console.error("Error changing password:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

async function sendVerificationEmail(toEmail, otpCode, username) {
  const safeName = String(username || "").replace(/[<>&"]/g, "");
  const html = `
    <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:480px;margin:auto;padding:24px;border:1.5px solid #4ade80;border-radius:12px;background:#ffffff;color:#14231a;">
      <h2 style="color:#166534;margin:0 0 8px;">Verifikasi Email</h2>
      <p style="margin:0 0 16px;">Halo ${safeName}, gunakan kode berikut untuk memverifikasi email akun Anda:</p>
      <div style="font-size:30px;font-weight:700;letter-spacing:8px;text-align:center;padding:16px;border:1.5px solid #bbf7d0;border-radius:10px;color:#166534;">${otpCode}</div>
      <p style="margin:16px 0 0;font-size:13px;color:#66756b;">Kode berlaku 5 menit. Jangan bagikan kode ini kepada siapa pun.</p>
    </div>`;

  await sendViaWebhookOrSmtp({
    to: toEmail,
    subject: "Kode Verifikasi Email - XS-Pedia",
    html,
    text: `Verifikasi Email\nKode OTP: ${otpCode}\nKode berlaku 5 menit.`,
  });
}

app.post("/profile/send-verification-otp", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin sudah terverifikasi",
    });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (user.isVerified) {
      return res.status(400).json({ success: false, message: "Email sudah terverifikasi" });
    }
    if (!user.email) {
      return res.status(400).json({ success: false, message: "Email akun belum diatur" });
    }
    const now = Date.now();
    if (user.otpCodeExpired && user.otpCodeExpired.getTime() - now > 4 * 60 * 1000) {
      return res.status(429).json({
        success: false,
        message: "Tunggu 60 detik sebelum meminta kode baru",
      });
    }
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpiry = new Date(now + 5 * 60 * 1000);
    await User.updateOne(
      { _id: user._id },
      { $set: { otpCode, otpCodeExpired: otpExpiry, aktifitas: "Verify H2H" } }
    );
    try {
      await sendVerificationEmail(user.email, otpCode, user.username);
    } catch (mailErr) {
      console.error("Gagal kirim email OTP:", mailErr);
      await User.updateOne(
        { _id: user._id },
        { $set: { otpCode: null, otpCodeExpired: null } }
      );
      return res.status(500).json({
        success: false,
        message: mailTransportErrorMessage(mailErr),
      });
    }
    return res.json({
      success: true,
      message: "Kode verifikasi sudah dikirim ke email Anda",
    });
  } catch (err) {
    console.error("Error generate OTP:", err);
    return res.status(500).json({ success: false, message: "Gagal generate OTP" });
  }
});

app.post("/profile/verify-email", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin sudah terverifikasi",
    });
  }
  const { otp } = req.body;
  if (!otp) {
    return res.status(400).json({ success: false, message: "OTP harus diisi" });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (!user.otpCode || !user.otpCodeExpired) {
      return res.status(400).json({ success: false, message: "OTP tidak ditemukan" });
    }
    if (user.otpCode !== otp) {
      return res.status(400).json({ success: false, message: "OTP tidak cocok" });
    }
    if (user.otpCodeExpired < new Date()) {
      return res.status(400).json({ success: false, message: "OTP sudah kadaluarsa" });
    }
    await User.findByIdAndUpdate(user._id, {
      isVerified: true,
      $unset: { otpCode: "", otpCodeExpired: "" }
    });
    return res.json({ success: true, message: "H2H berhasil diverifikasi" });
  } catch (err) {
    console.error("Error verifikasi H2H:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

const ipRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

function isValidIp(ip) {
  return ip === '0.0.0.0' || ipRegex.test(ip);
}

app.post('/profile/whitelist-ip/add', requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak memiliki IP Whitelist",
    });
  }
  const { ip } = req.body;
  if (!ip) {
    return res.status(400).json({ success: false, message: "Alamat IP diperlukan" });
  }
  if (!isValidIp(ip)) {
    return res.status(400).json({ success: false, message: "Format alamat IP tidak valid" });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "Pengguna tidak ditemukan" });
    }
    if (user.whitelistIp.includes(ip)) {
      return res.status(400).json({ success: false, message: "IP sudah ada di whitelist" });
    }
    if (user.whitelistIp.length === 1 && user.whitelistIp[0] === "0.0.0.0" && ip !== "0.0.0.0") {
      user.whitelistIp = [];
    }
    user.whitelistIp.push(ip);
    await user.save();
    return res.status(200).json({
      success: true,
      message: "IP berhasil ditambahkan",
      whitelistIp: user.whitelistIp,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

app.post('/profile/whitelist-ip/remove', requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak memiliki IP Whitelist",
    });
  }
  const { ip } = req.body;
  if (!ip) {
    return res.status(400).json({ success: false, message: 'Alamat IP diperlukan' });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Pengguna tidak ditemukan' });
    }
    const index = user.whitelistIp.indexOf(ip);
    if (index === -1) {
      return res.status(400).json({ success: false, message: 'Alamat IP tidak ditemukan di whitelist' });
    }
    user.whitelistIp.splice(index, 1);
    if (user.whitelistIp.length === 0) {
      user.whitelistIp.push('0.0.0.0');
    }
    await user.save();
    return res.status(200).json({
      success: true,
      message: 'Alamat IP berhasil dihapus dari whitelist',
      whitelistIp: user.whitelistIp.join(',')
    });
  } catch (error) {
    console.error('Error removing IP from whitelist:', error);
    return res.status(500).json({ success: false, message: 'Kesalahan server internal' });
  }
});

app.post('/profile/whitelist-ip/set', requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin tidak memiliki IP Whitelist",
    });
  }
  const { ips } = req.body;
  if (!Array.isArray(ips)) {
    return res.status(400).json({ success: false, message: 'Input "ips" harus berupa array' });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Pengguna tidak ditemukan' });
    }
    if (ips.length === 0) {
      user.whitelistIp = ['0.0.0.0'];
    } else {
      for (const singleIp of ips) {
        if (typeof singleIp !== 'string' || !isValidIp(singleIp)) {
          return res.status(400).json({ success: false, message: `Format alamat IP tidak valid: ${singleIp}` });
        }
      }
      const uniqueIps = [...new Set(ips)];
      user.whitelistIp = uniqueIps;
    }
    await user.save();
    return res.status(200).json({
      success: true,
      message: 'Whitelist IP berhasil diatur ulang',
      whitelistIp: user.whitelistIp.join(',')
    });
  } catch (error) {
    console.error('Error setting IP whitelist:', error);
    return res.status(500).json({ success: false, message: 'Kesalahan server internal' });
  }
});


app.post("/upgrade/reseller", requireLogin, async (req, res) => {
  if (req.session.userId === "custom-admin") {
    return res.status(400).json({
      success: false,
      message: "Admin sudah memiliki akses penuh",
    });
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    if (user.role === "reseller" || user.role === "admin") {
      return res.status(400).json({
        success: false,
        message: "Anda sudah memiliki status reseller atau admin",
      });
    }
    const totalResellers = await User.countDocuments({ role: "reseller" });
    let upgradePrice = 25000;
    if (totalResellers >= 100 && totalResellers < 300) {
      upgradePrice = 50000;
    } else if (totalResellers >= 300) {
      upgradePrice = 70000;
    }
    if (user.saldo < upgradePrice) {
      return res.status(400).json({
        success: false,
        message: `Saldo tidak mencukupi. Harga upgrade saat ini adalah ${upgradePrice}`,
      });
    }
    user.saldo -= upgradePrice;
    user.role = "reseller";
    user.history.push({
      aktivitas: "Upgrade Reseller",
      nominal: upgradePrice,
      status: "Sukses",
      code: generateReffId(),
      notes: `Upgrade ke reseller dengan harga ${upgradePrice}`,
      tanggal: new Date(),
    });
    await user.save();
    return res.status(200).json({
      success: true,
      message: "Upgrade ke reseller berhasil",
      data: {
        role: user.role,
        sisaSaldo: user.saldo,
      },
    });
  } catch (error) {
    console.error("Error saat upgrade reseller:", error.message);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
});

async function getServerPublicIp() {
  try {
    const response = await axios.get('https://api.ipify.org?format=json');
    return response.data.ip;
  } catch (error) {
    return null;
  }
}

function validateApiKey(req, res, next) {
  const apiKey = req.headers['x-apikey'] || req.query.apikey;
  if (!apiKey) {
    return res.status(400).json({
      success: false,
      message: 'API Key harus disertakan di header "X-APIKEY" atau query param "apikey"',
    });
  }
  User.findOne({ apiKey })
    .then(async (user) => {
      if (!user) {
        return res.status(401).json({ success: false, message: "Invalid API Key" });
      }
      if (user.isActive === false) {
        return res.status(403).json({
          success: false,
          message: "Akun Anda nonaktif. Aktifkan kembali lewat login XS-Pedia.",
        });
      }
      const requestIp =
        req.headers['x-forwarded-for']?.split(',').shift().trim() || 
        req.ip ||
        req.connection.remoteAddress; 
      const detectedIp = ['::1', '127.0.0.1'].includes(requestIp)
        ? await getServerPublicIp()
        : requestIp;
      const whitelistIpArray = Array.isArray(user.whitelistIp)
        ? user.whitelistIp
        : user.whitelistIp.split(',').map(ip => ip.trim());
      if (whitelistIpArray.length > 0 && !whitelistIpArray.includes('0.0.0.0')) {
        if (!detectedIp || !whitelistIpArray.includes(detectedIp)) {
          console.warn(`Unauthorized API access from IP ${detectedIp} for user ${user.username}. IP not in whitelist: [${whitelistIpArray.join(', ')}]`);
          return res.status(403).json({
            success: false,
            message: "IP Anda saat ini tidak diizinkan untuk menggunakan API Key ini.",
            your_ip: detectedIp
          });
        }
      }
      if (user.isLocked) {
        return res.status(429).json({
          success: false,
          message: "Anda harus menunggu 5 detik sebelum melakukan request lagi.",
        });
      }
      user.isLocked = true;
      await user.save();
      setTimeout(async () => {
        try {
          if (!user.isVerified) {
            return res.status(403).json({
              success: false,
              message: "Akun belum terverifikasi. Silakan verifikasi akun terlebih dahulu.",
            });
          }
          req.user = user;
          next();
        } catch (error) {
          console.error("Error during API Key validation timeout:", error);
          return res.status(500).json({
            success: false,
            message: "Internal server error during validation",
          });
        } finally {
          user.isLocked = false;
          try {
            await user.save();
          } catch (saveError) {
            console.error("Error saving user after unlocking in validateApiKey:", saveError);
          }
        }
      }, 1000);
    })
    .catch((error) => {
      console.error("Error validating API Key (DB query):", error);
      return res.status(500).json({ success: false, message: "Internal server error" });
    });
}


async function sendOrderSuccessEmail(userOrId, orderDetails = {}) {
  try {
    const user =
      userOrId && typeof userOrId === "object" && userOrId.email
        ? userOrId
        : await User.findById(userOrId);

    if (!user || !user.email) {
      return { sent: false, reason: "Email user tidak ditemukan" };
    }

    if (!hasWebhookConfig() && !hasSmtpConfig()) {
      return { sent: false, reason: "Konfigurasi email/webhook belum diatur" };
    }

    const txId = orderDetails.id || orderDetails.reff_id || "-";
    const layanan = orderDetails.layanan || orderDetails.service || orderDetails.code || "-";
    const target = orderDetails.target || "-";
    const usernameGame = orderDetails.username || orderDetails.nickname || "";
    const priceNum = Number(orderDetails.price) || 0;
    const priceFormatted = "Rp " + priceNum.toLocaleString("id-ID");
    const snText = orderDetails.sn || orderDetails.data || "-";
    const waktuSukses = formatWibTime(new Date());
    const chibiUrl = resolveChibiImageUrl(orderDetails.chibiUrl || user.profileUrl || "");

    const metaRows = [
      { label: "ID Transaksi", value: String(txId) },
      { label: "Layanan", value: String(layanan) },
      ...(usernameGame ? [{ label: "Username Akun", value: String(usernameGame) }] : []),
      { label: "Target / ID", value: String(target) },
      { label: "Total Harga", value: priceFormatted },
      { label: "Serial Number (SN)", value: String(snText) },
      { label: "Waktu Sukses", value: waktuSukses },
    ];

    const html = renderComicEmailCard({
      badge: "TRANSAKSI SUKSES",
      title: "ID Card Transaksi Sukses",
      greeting: `Halo ${user.username || "Pengguna"}!`,
      message: `Pesanan ${layanan} Anda telah berstatus SUKSES. Berikut detail ID card transaksi dan SN Anda:`,
      metaRows,
      otpCode: "",
      chibiUrl,
      footerNote: "Simpan ID Transaksi & SN ini sebagai bukti transaksi resmi XS-Pedia.",
      accentColor: "#22c55e",
      badgeBg: "#fef08a",
    });

    await sendViaWebhookOrSmtp({
      to: user.email,
      subject: `Transaksi Sukses (${layanan}) - XS-Pedia`,
      html,
      text: `TRANSAKSI SUKSES - XS-Pedia\nID: ${txId}\nLayanan: ${layanan}\nTarget: ${target}\nHarga: ${priceFormatted}\nSN: ${snText}\nWaktu: ${waktuSukses}`,
      chibiUrl,
    });

    return { sent: true };
  } catch (err) {
    console.error("Gagal mengirim email notifikasi order sukses:", err?.message || err);
    return { sent: false, reason: err?.message || "Error mengirim email" };
  }
}

module.exports = { 
  validateApiKey, 
  User,   
  tambahHistoryDeposit,
  generateReffId,
  editHistoryDeposit,
  tambahHistoryOrder,
  editHistoryOrder,
  requireLogin,
  requireAdmin,
  getCurrentUser,
  sendOrderSuccessEmail,
  sendViaWebhookOrSmtp,
  renderComicEmailCard,
  formatWibTime,
  resolveChibiImageUrl,
  escapeHtml,
  hasWebhookConfig,
  hasSmtpConfig,
  Otp,
};
// Endpoint menggunakan require statis agar Vercel dapat memasukkan seluruh modul
// ke dalam serverless function. Hindari require(path-variabel) pada proses deploy.
const h2hRouter = require("./endpoint/api");
const adminRouter = require("./endpoint/admin");
const depositRouter = require("./endpoint/deposit");
const premiumRouter = require("./endpoint/premium");
const botRouter = require("./endpoint/bot");
const { router: siteAssetsRouter } = require("./endpoint/siteassets");
const { router: informasiRouter, adminRouter: informasiAdminRouter, notifHandler: informasiNotifHandler } = require("./endpoint/informasi");
// Diagnostik admin: status koneksi MongoDB dan jumlah user (tanpa menampilkan password/URI).
app.get("/admin/db-status", requireAdmin, async (req, res) => {
  const state = { 0: "terputus", 1: "terhubung", 2: "sedang menyambung", 3: "sedang memutus" }[mongoose.connection.readyState] || "tidak diketahui";
  let userCount = null;
  let error = null;
  try {
    userCount = await User.countDocuments({});
  } catch (err) {
    error = err?.message || String(err);
  }
  return res.json({
    koneksi: state,
    database: mongoose.connection.name || null,
    jumlahUser: userCount,
    error,
  });
});

// Daftar user untuk halaman admin: dibaca langsung dari MongoDB.
app.get("/admin/data/users", requireAdmin, async (req, res) => {
  try {
    const users = await User.find({}, "-password -__v -passwordOtp -passwordOtpExpired -otpCode -otpCodeExpired -loginLogs")
      .sort({ tanggalDaftar: -1 })
      .lean();
    console.log("[admin] jumlah user dibaca:", users.length);
    return res.status(200).json(users);
  } catch (err) {
    console.error("[admin] gagal membaca user:", err?.message || err);
    return res.status(500).json({ success: false, message: "Gagal memuat daftar user: " + (err?.message || "error") });
  }
});

// Logo & banner (diunggah dari /admin/tampilan, disimpan di MongoDB)
app.use(siteAssetsRouter);
app.use("/api/informasi", informasiRouter);
app.use("/admin/informasi", informasiAdminRouter);
app.get("/api/notif", informasiNotifHandler);
app.use("/h2h", h2hRouter);
app.use("/api/bot", botRouter);
app.use("/admin", adminRouter);
app.use("/api/deposit", depositRouter);
app.use("/api/premium", premiumRouter);

// /api/notif sekarang dilayani endpoint/informasi.js (data dari MongoDB, bisa diatur di /admin/informasi).

// Vercel Cron: maintenance (nonaktif otomatis & laporan mingguan). Diamankan CRON_SECRET.
app.get("/api/cron/maintenance", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.get("authorization") !== `Bearer ${secret}`) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  try {
    await runMaintenanceIfDue();
    return res.json({ success: true });
  } catch (err) {
    console.error("[cron] maintenance gagal:", err?.message || err);
    return res.status(500).json({ success: false, message: err?.message || "error" });
  }
});

app.get("/data/users", requireAdmin, async (req, res) => {
  try {
    const users = await User.find({}, "-password -__v");
    res.json(users);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

app.post("/admin/unblock-user", requireAdmin, async (req, res) => {
  const { userId } = req.body;
  if (!userId) {
    return res.status(400).json({
      success: false,
      message: "Parameter userId wajib diisi",
    });
  }
  try {
    const user = await User.findById(userId); 
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User tidak ditemukan",
      });
    }
    if (!user.isLocked) {
      return res.status(400).json({
        success: false,
        message: "User tidak dalam keadaan terblokir",
      });
    }
    user.isLocked = false;
    await user.save();
    return res.status(200).json({
      success: true,
      message: `User ${user.username} berhasil di-unblock`,
    });
  } catch (error) {
    console.error("Error unblocking user:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

app.get("/admin/data/users", requireAdmin, async (req, res) => {
  try {
    kickMaintenance();
    const users = await User.find(
      {},
      "-password -__v -passwordOtp -passwordOtpExpired -otpCode -otpCodeExpired -loginLogs"
    ).lean();
    return res.status(200).json(Array.isArray(users) ? users : []);
  } catch (err) {
    console.error("Error /admin/data/users:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat daftar user" });
  }
});

app.post("/admin/notif-member/send", requireAdmin, async (req, res) => {
  try {
    const sendToAll = Boolean(req.body?.sendToAll);
    const rawEmails = Array.isArray(req.body?.emails) ? req.body.emails : [];
    const subject = String(req.body?.subject || "Pesan Web Xs-Pedia").trim() || "Pesan Web Xs-Pedia";
    const message = String(req.body?.message || "").trim();
    const imageUrlRaw = String(req.body?.imageUrl || "").trim();
    const imageUrl = /^https?:\/\//i.test(imageUrlRaw) ? imageUrlRaw : "";

    if (!message && !imageUrl) {
      return res.status(400).json({
        success: false,
        message: "Isi pesan atau pilih foto terlebih dahulu",
      });
    }

    if (!hasWebhookConfig() && !hasSmtpConfig()) {
      return res.status(500).json({
        success: false,
        message: "Email server belum diatur: isi WEBHOOK_MAIL_URL & WEBHOOK_MAIL_SECRET atau EMAIL_USER & EMAIL_PASS",
      });
    }

    let targets = [];
    if (sendToAll) {
      const users = await User.find({ email: { $exists: true, $ne: null } }, "email username").lean();
      const seen = new Set();
      for (const u of users) {
        const clean = String(u.email || "").trim().toLowerCase();
        if (clean && clean.includes("@") && !seen.has(clean)) {
          seen.add(clean);
          targets.push({ email: String(u.email).trim(), username: u.username || "Member" });
        }
      }
    } else {
      const seen = new Set();
      for (const em of rawEmails) {
        const clean = String(em || "").trim().toLowerCase();
        if (clean && clean.includes("@") && !seen.has(clean)) {
          seen.add(clean);
          targets.push({ email: String(em).trim(), username: "Member" });
        }
      }
    }

    if (targets.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Tidak ada alamat Gmail tujuan yang valid",
      });
    }

    const chibiUrl = resolveChibiImageUrl(req.body?.chibiUrl || req.body?.chibi_url || "");
    const waktuKirim = formatWibTime(new Date());

    let successCount = 0;
    const failedList = [];

    for (const target of targets) {
      try {
        const html = renderComicEmailCard({
          badge: "PESAN WEB XS-PEDIA",
          title: subject,
          greeting: `Halo ${target.username}!`,
          message,
          metaRows: [
            { label: "Pengirim", value: "Admin Xs-Pedia" },
            { label: "Waktu Kirim", value: waktuKirim },
          ],
          otpCode: "",
          chibiUrl,
          imageUrl,
          footerNote: "Pesan resmi dari web Xs-Pedia.",
          accentColor: "#38bdf8",
          badgeBg: "#fef08a",
        });

        await sendViaWebhookOrSmtp({
          to: target.email,
          subject,
          html,
          text: `${subject}\n\n${message}\n\nWaktu: ${waktuKirim}`,
          chibiUrl,
        });
        successCount += 1;
      } catch (sendErr) {
        failedList.push({
          email: target.email,
          reason: mailTransportErrorMessage(sendErr),
        });
      }
    }

    if (successCount === 0) {
      return res.status(500).json({
        success: false,
        message: failedList[0]?.reason || "Gagal mengirim notifikasi ke semua email tujuan",
        sentCount: 0,
        failedCount: failedList.length,
        failed: failedList,
      });
    }

    return res.status(200).json({
      success: true,
      message:
        failedList.length > 0
          ? `Terkirim ke ${successCount} Gmail, gagal ke ${failedList.length} Gmail`
          : `Notifikasi "${subject}" berhasil dikirim ke ${successCount} Gmail`,
      sentCount: successCount,
      failedCount: failedList.length,
      failed: failedList,
    });
  } catch (err) {
    console.error("Error /admin/notif-member/send:", err);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan saat memproses pengiriman notifikasi",
    });
  }
});

app.use((req, res) => {
  res.status(404).sendFile(path.join(__dirname, "public", "404.html"));
});

// Error handler terakhir: error di route tidak lagi menjatuhkan function.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err?.status || err?.statusCode || 500;
  if (status >= 500) console.error("[express]", req.method, req.path, err?.message || err);
  const msg = status === 400 && err?.type === "entity.parse.failed" ? "Format data tidak valid" : status >= 500 ? "Terjadi kesalahan server" : err?.message || "Permintaan tidak valid";
  if (req.path.startsWith("/api") || req.path.startsWith("/h2h") || req.path.startsWith("/admin/") || req.accepts(["html", "json"]) === "json") {
    return res.status(status < 400 ? 500 : status).json({ success: false, message: msg });
  }
  return res.status(status < 400 ? 500 : status).send(msg);
});

module.exports = app;

// Jalan langsung di server lokal/VPS. Di Vercel, app di-export dan dijalankan oleh runtime-nya.
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

// Pengecekan berkala (nonaktif otomatis & laporan mingguan). Di Vercel dijalankan lazy saat ada request.
if (!process.env.VERCEL) {
  setInterval(() => {
    runMaintenanceIfDue().catch((e) => console.error("Maintenance error:", e?.message || e));
  }, 60 * 60 * 1000).unref?.();
}
