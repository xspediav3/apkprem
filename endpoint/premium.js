// ============================================================
//  APLIKASI PREMIUM  —  produk, stok akun, order, QRIS, email
//  Di-mount di index.js sebagai:  app.use("/api/premium", require("./premium"));
// ============================================================
const express = require("express");
const mongoose = require("mongoose");
const axios = require("axios");
const { composeQrisBuffer } = require("./qrisbg");
const { createDipayInvoice, getDipayInvoiceStatus, cancelDipayInvoice, normalizeDipayStatus } = require("./dipay");
const { getPaymentSettings } = require("./settings");
const router = express.Router();

const {
  User,
  requireLogin,
  sendViaWebhookOrSmtp,
  tambahHistoryOrder,
  renderComicEmailCard,
  formatWibTime,
  resolveChibiImageUrl,
} = require("../index.js");


async function getPremiumFee(role) {
  const cfg = await getPaymentSettings();
  return role === "reseller" ? cfg.qris2_fee_reseller : cfg.qris2_fee_user;
}

// ---------- KONFIGURASI ----------
const ORDER_TTL_MS = 15 * 60 * 1000; // default masa berlaku QRIS (order web / API tanpa parameter expire)
const EXPIRE_MIN_MENIT = 5;   // batas bawah masa berlaku QRIS yang boleh diatur lewat API
const EXPIRE_MAX_MENIT = 60;  // batas atas (stok dikunci selama order pending)
const EXPIRE_GRACE_MS = 60 * 1000;
const MAX_QTY = 50;
const MAX_PENDING_PER_USER = 5;

// ---------- MODEL ----------
const productSchema = new mongoose.Schema({
  productId: { type: String, unique: true, index: true }, // contoh: canva1b
  nama: String,
  deskripsi: String,
  snk: String,
  harga: Number,
  logo: String,
  kategori: String, // nama kategori aplikasi (mis. "Alight Motion")
  kategoriDetail: { type: String, default: "" }, // kategori detail (mis. "Editing", "Streaming") untuk memisahkan jenis aplikasi
  createdAt: { type: Date, default: Date.now },
  updatedAt: Date,
});
const PremiumProduct =
  mongoose.models.PremiumProduct || mongoose.model("PremiumProduct", productSchema);

// Logo aplikasi hasil upload admin (disimpan di MongoDB karena hosting serverless tidak punya disk permanen).
const logoSchema = new mongoose.Schema({
  data: Buffer,
  mime: String,
  createdAt: { type: Date, default: Date.now },
});
const PremiumLogo = mongoose.models.PremiumLogo || mongoose.model("PremiumLogo", logoSchema);

// Daftar pilihan kategori detail (dropdown admin). Admin bisa menambah sendiri.
const detailCategorySchema = new mongoose.Schema({
  nama: { type: String, unique: true, index: true },
  createdAt: { type: Date, default: Date.now },
});
const PremiumDetailCategory =
  mongoose.models.PremiumDetailCategory || mongoose.model("PremiumDetailCategory", detailCategorySchema);

const stockSchema = new mongoose.Schema({
  productId: { type: String, index: true },
  email: String,
  password: String,
  profil: String,
  pin: String,
  twofa: String,
  status: { type: String, default: "available", index: true }, // available | reserved | sold
  orderId: String,
  createdAt: { type: Date, default: Date.now },
  soldAt: Date,
});
const PremiumStock =
  mongoose.models.PremiumStock || mongoose.model("PremiumStock", stockSchema);

const orderSchema = new mongoose.Schema({
  orderId: { type: String, unique: true, index: true },
  userId: { type: String, index: true },
  username: String,
  userEmail: String,
  productId: String,
  nama: String,
  qty: Number,
  hargaSatuan: Number,
  subtotal: Number,
  kodeUnik: Number,
  total: Number, // yang harus dibayar user
  fee: { type: Number, default: 0 },
  status: { type: String, default: "pending", index: true }, // pending | success | cancelled | expired | failed
  ditzId: String,
  ditzTrxId: String,
  provider: { type: String, default: "ditznesia" },
  providerId: String,
  qrImage: String,
  qrisString: String,
  providerFee: { type: Number, default: 0 },
  providerNet: Number,
  providerReference: String,
  expiresAt: Date,
  expireMenit: Number, // masa berlaku QRIS yang dipilih saat order (menit), null = bawaan provider
  paidAt: Date,
  cancelledAt: Date,
  accounts: [
    {
      email: String,
      password: String,
      profil: String,
      pin: String,
      twofa: String,
    },
  ],
  metode: { type: String, default: "qris" }, // qris | saldo
  walletSource: { type: String, default: null }, // qris1 | qris2 untuk pembayaran dari saldo
  source: { type: String, default: "web" }, // web | api
  reffId: { type: String, index: true }, // idempotency key dari order via API
  emailUserStatus: String, // sent | failed | skipped
  emailAdminStatus: String,
  createdAt: { type: Date, default: Date.now, index: true },
});
const PremiumOrder =
  mongoose.models.PremiumOrder || mongoose.model("PremiumOrder", orderSchema);

// ---------- HELPER UMUM ----------
const esc = (s) =>
  String(s == null ? "" : s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c]));

const rupiah = (n) => "Rp" + Number(n || 0).toLocaleString("id-ID");

function cleanOptional(v) {
  const s = String(v == null ? "" : v).trim();
  if (!s) return "";
  const low = s.toLowerCase();
  if (low === "opsional" || low === "-" || low === "null") return "";
  return s;
}

function normProductId(v) {
  return String(v || "").trim().toLowerCase();
}

function isValidProductId(v) {
  return /^[a-z0-9_-]{2,40}$/.test(v);
}

function cleanKategori(v) {
  return String(v || "").trim().replace(/\s+/g, " ").slice(0, 60);
}

function cleanDetail(v) {
  return String(v || "").trim().replace(/\s+/g, " ").slice(0, 40);
}

// Pakai kategori yang diisi admin; kalau produk lama belum punya, fallback ke kata pertama nama.
function groupNameOf(nama, kategori) {
  const k = cleanKategori(kategori);
  if (k) return k;
  return String(nama || "").trim().split(/\s+/)[0] || "Lainnya";
}

function newOrderId() {
  return "PRM-" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
}

async function requireAdminJson(req, res, next) {
  try {
    if (!req.session || !req.session.userId) return res.status(403).json({ success: false, message: "Khusus admin." });
    if (req.session.userId !== "custom-admin") {
      const current = await User.findById(req.session.userId).select("role").lean();
      if (!current || current.role !== "admin") return res.status(403).json({ success: false, message: "Khusus admin." });
      req.session.role = current.role;
    } else if (req.session.role !== "admin") return res.status(403).json({ success: false, message: "Khusus admin." });
    next();
  } catch (e) { res.status(500).json({ success: false, message: "Gagal memeriksa hak akses." }); }
}

function requireRealUser(req, res, next) {
  if (!req.session || req.session.userId === "custom-admin") {
    return res.status(400).json({ success: false, message: "Akun admin bawaan tidak bisa membeli. Login dengan akun user." });
  }
  next();
}

const PAID = ["berhasil", "paid", "success", "sukses"];
const DEAD = ["failed", "expired", "cancel", "cancelled", "batal", "gagal"];

function normStatus(s) {
  const low = String(s || "").toLowerCase();
  if (PAID.includes(low)) return "success";
  if (low === "batal" || low === "cancelled" || low === "cancel") return "cancelled";
  if (low === "gagal") return "failed";
  return low;
}

// Cek status invoice QRIS (XS-PEDIA Pay) ke provider.
async function checkPayment(order) {
  const data = await getDipayInvoiceStatus(order.providerId || order.ditzId);
  return normalizeDipayStatus(data.status);
}

// ---------- STOK ----------
async function reserveStock(productId, qty, orderId) {
  const got = [];
  for (let i = 0; i < qty; i++) {
    const s = await PremiumStock.findOneAndUpdate(
      { productId, status: "available" },
      { $set: { status: "reserved", orderId } },
      { new: true }
    );
    if (!s) break;
    got.push(s);
  }
  if (got.length < qty) {
    await releaseStock(orderId);
    return false;
  }
  return true;
}

async function releaseStock(orderId) {
  await PremiumStock.updateMany(
    { orderId, status: "reserved" },
    { $set: { status: "available" }, $unset: { orderId: "" } }
  );
}

// ---------- EMAIL ----------
// Memakai template "ID Card" komik yang sama dengan notifikasi transaksi lainnya.
function buildAccountEmail(order, forAdmin) {
  const when = formatWibTime(order.paidAt || new Date());
  const chibiUrl = resolveChibiImageUrl("");

  const metaRows = [];
  if (forAdmin) {
    metaRows.push({ label: "Pembeli", value: `${order.username || "-"} (${order.userEmail || "-"})` });
  }
  metaRows.push(
    { label: "Order ID", value: order.orderId, mono: true },
    { label: "Produk", value: `${order.nama} (${order.productId})` },
    { label: "Jumlah", value: `${order.qty} akun` },
    { label: "Total Harga", value: rupiah(order.total) },
    { label: "Metode Bayar", value: order.metode === "saldo" ? "Saldo QRIS" : "QRIS XS-PEDIA Pay" },
    { label: "Waktu Sukses", value: when }
  );

  (order.accounts || []).forEach((a, i) => {
    metaRows.push({ heading: `Akun #${i + 1}` });
    metaRows.push({ label: "Email", value: a.email, mono: true });
    metaRows.push({ label: "Password", value: a.password, mono: true });
    if (a.profil) metaRows.push({ label: "Profil", value: a.profil, mono: true });
    if (a.pin) metaRows.push({ label: "PIN", value: a.pin, mono: true });
    if (a.twofa) metaRows.push({ label: "2FA", value: a.twofa, mono: true });
  });

  const html = renderComicEmailCard({
    badge: forAdmin ? "ORDER PREMIUM BARU" : "TRANSAKSI SUKSES",
    title: forAdmin ? "Order Aplikasi Premium Baru" : "ID Card Aplikasi Premium",
    greeting: forAdmin ? "Halo Admin!" : `Halo ${order.username || "Pengguna"}!`,
    message: forAdmin
      ? `Ada order ${order.nama} x${order.qty} yang berstatus SUKSES. Berikut rinciannya:`
      : `Pesanan ${order.nama} Anda telah berstatus SUKSES. Berikut detail ID card transaksi dan akun Anda:`,
    metaRows,
    chibiUrl,
    footerNote: forAdmin
      ? "Notifikasi otomatis order Aplikasi Premium XS-Pedia."
      : "Simpan data ini dengan aman. Jangan ubah password/profil yang bukan milik Anda. Bukti transaksi resmi XS-Pedia.",
    accentColor: forAdmin ? "#f59e0b" : "#22c55e",
    badgeBg: "#fef08a",
  });

  const text =
    `${forAdmin ? "ORDER PREMIUM BARU" : "TRANSAKSI SUKSES"} - XS-Pedia\n` +
    (forAdmin ? `Pembeli: ${order.username} (${order.userEmail})\n` : "") +
    `Order ID: ${order.orderId}\nProduk: ${order.nama} x${order.qty}\nTotal: ${rupiah(order.total)}\nWaktu: ${when}\n\n` +
    (order.accounts || [])
      .map(
        (a, i) =>
          `Akun #${i + 1}\nEmail: ${a.email}\nPassword: ${a.password}` +
          (a.profil ? `\nProfil: ${a.profil}` : "") +
          (a.pin ? `\nPIN: ${a.pin}` : "") +
          (a.twofa ? `\n2FA: ${a.twofa}` : "")
      )
      .join("\n\n");

  return {
    subject: forAdmin
      ? `[Admin] Order Premium ${order.orderId} - ${order.nama} x${order.qty}`
      : `Detail Akun ${order.nama} - ${order.orderId}`,
    html,
    text,
    chibiUrl,
  };
}

async function sendOrderEmails(order) {
  let userStatus = "skipped";
  let adminStatus = "skipped";

  if (order.userEmail) {
    try {
      const m = buildAccountEmail(order, false);
      await sendViaWebhookOrSmtp({ to: order.userEmail, subject: m.subject, html: m.html, text: m.text, chibiUrl: m.chibiUrl });
      userStatus = "sent";
    } catch (e) {
      console.error("[premium] gagal email user:", e && e.message);
      userStatus = "failed";
    }
  }

  const adminTo = process.env.OWNER_EMAIL || process.env.ADMIN_EMAIL;
  if (adminTo) {
    try {
      const m = buildAccountEmail(order, true);
      await sendViaWebhookOrSmtp({ to: adminTo, subject: m.subject, html: m.html, text: m.text, chibiUrl: m.chibiUrl });
      adminStatus = "sent";
    } catch (e) {
      console.error("[premium] gagal email admin:", e && e.message);
      adminStatus = "failed";
    }
  }

  await PremiumOrder.updateOne(
    { orderId: order.orderId },
    { $set: { emailUserStatus: userStatus, emailAdminStatus: adminStatus } }
  );
  return { userStatus, adminStatus };
}

// ---------- FINALISASI ORDER ----------
// Aman dipanggil berkali-kali: hanya satu pemanggil yang berhasil mengubah pending -> success.
async function finalizeOrder(orderId) {
  const order = await PremiumOrder.findOneAndUpdate(
    { orderId, status: "pending" },
    { $set: { status: "success", paidAt: new Date() } },
    { new: true }
  );
  if (!order) return null;

  const stocks = await PremiumStock.find({ orderId }).lean();
  const accounts = stocks.map((s) => ({
    email: s.email,
    password: s.password,
    profil: s.profil,
    pin: s.pin,
    twofa: s.twofa,
  }));
  await PremiumStock.updateMany({ orderId }, { $set: { status: "sold", soldAt: new Date() } });
  const done = await PremiumOrder.findOneAndUpdate({ orderId }, { $set: { accounts } }, { new: true });

  sendOrderEmails(done).catch((e) => console.error("[premium] email error:", e && e.message));
  return done;
}

async function closeOrder(orderId, status) {
  const order = await PremiumOrder.findOneAndUpdate(
    { orderId, status: "pending" },
    { $set: { status, ...(status === "cancelled" ? { cancelledAt: new Date() } : {}) } },
    { new: true }
  );
  if (order) await releaseStock(orderId);
  return order;
}

// Cek satu order ke provider lalu proses hasilnya.
async function syncOrder(order) {
  if (order.status !== "pending") return order;
  let st = null;
  try {
    st = await checkPayment(order);
  } catch (e) {
    st = null;
  }
  if (st === "success") {
    return (await finalizeOrder(order.orderId)) || (await PremiumOrder.findOne({ orderId: order.orderId }));
  }
  if (st && DEAD.includes(st)) {
    const status = st === "expired" ? "expired" : st === "cancelled" ? "cancelled" : "failed";
    await closeOrder(order.orderId, status);
    return await PremiumOrder.findOne({ orderId: order.orderId });
  }
  // Batas waktu order (bisa diatur lewat parameter expire) sudah lewat.
  // Invoice di provider dibatalkan dulu supaya QR tidak bisa dibayar lagi setelah stok dilepas.
  if (order.expiresAt && order.expiresAt.getTime() + EXPIRE_GRACE_MS < Date.now()) {
    if (order.provider === "dipay") {
      try {
        const r = await cancelDipayInvoice(order.providerId || order.ditzId);
        if (!r.cancelled && r.status === "success") {
          return (await finalizeOrder(order.orderId)) || (await PremiumOrder.findOne({ orderId: order.orderId }));
        }
      } catch (e) {
        // Provider tidak bisa dihubungi: biarkan pending dan coba lagi di sinkronisasi berikutnya,
        // supaya pembayaran yang masuk belakangan tidak hilang.
        return order;
      }
    }
    await closeOrder(order.orderId, "expired");
    return await PremiumOrder.findOne({ orderId: order.orderId });
  }
  return order;
}

async function expireOldOrders() {
  try {
    const now = Date.now();
    const olds = await PremiumOrder.find({
      status: "pending",
      $or: [
        { expiresAt: { $lt: new Date(now - EXPIRE_GRACE_MS) } },
        { expiresAt: { $exists: false }, createdAt: { $lt: new Date(now - ORDER_TTL_MS - EXPIRE_GRACE_MS) } },
      ],
    }).limit(30);
    for (const o of olds) await syncOrder(o);
  } catch (e) {
    console.error("[premium] expireOldOrders:", e && e.message);
  }
}

function watchOrder(orderId, ttlMs = ORDER_TTL_MS) {
  const timer = setInterval(async () => {
    try {
      const o = await PremiumOrder.findOne({ orderId });
      if (!o || o.status !== "pending") return clearInterval(timer);
      await syncOrder(o);
    } catch (e) {
      /* abaikan */
    }
  }, 10000);
  setTimeout(() => clearInterval(timer), ttlMs + 90 * 1000);
}

// Batalkan order QRIS yang masih pending (dipakai web & API).
// Mengembalikan { ok, http, code, message, order, sudahDibayar }.
async function cancelPendingOrder(o) {
  if (o.status !== "pending") {
    return { ok: false, http: 400, code: "BUKAN_PENDING", message: `Order sudah ${o.status}.`, order: o };
  }
  // Jangan batalkan kalau ternyata sudah dibayar
  const synced = await syncOrder(o);
  if (synced.status === "success") {
    return { ok: false, http: 409, code: "SUDAH_DIBAYAR", sudahDibayar: true, message: "Pembayaran ternyata sudah masuk, pesanan diproses.", order: synced };
  }
  if (synced.status !== "pending") return { ok: true, order: synced };

  if (o.provider === "dipay") {
    let cancelRes;
    try {
      cancelRes = await cancelDipayInvoice(o.providerId || o.ditzId);
    } catch (e) {
      return { ok: false, http: 502, code: "PROVIDER_GAGAL", message: e.message || "Gagal membatalkan tagihan.", order: synced };
    }
    if (!cancelRes.cancelled) {
      const again = await syncOrder(o);
      return { ok: false, http: 409, code: "SUDAH_DIBAYAR", message: cancelRes.message || "Pembayaran ternyata sudah masuk.", order: again };
    }
  }
  // Order lama (provider Ditznesia) hanya ditutup secara lokal.
  await closeOrder(o.orderId, "cancelled");
  const after = await PremiumOrder.findOne({ orderId: o.orderId });
  return { ok: true, order: after };
}

// ---------- VIEW ----------
function viewOrder(o, { withAccounts }) {
  return {
    orderId: o.orderId,
    username: o.username,
    productId: o.productId,
    nama: o.nama,
    qty: o.qty,
    hargaSatuan: o.hargaSatuan,
    subtotal: o.subtotal,
    kodeUnik: o.kodeUnik,
    fee: o.fee || 0,
    total: o.total,
    status: o.status,
    qrImage: o.status === "pending" ? o.qrImage : null,
    qrisString: o.status === "pending" ? o.qrisString : null,
    expiresAt: o.expiresAt,
    paidAt: o.paidAt,
    createdAt: o.createdAt,
    metode: o.metode || "qris",
    walletSource: o.walletSource || null,
    source: o.source || "web",
    reffId: o.reffId || null,
    emailUserStatus: o.emailUserStatus,
    emailAdminStatus: o.emailAdminStatus,
    accounts: withAccounts && o.status === "success" ? o.accounts : undefined,
  };
}

// ---------- ORDER VIA PEMBAYARAN OTOMATIS QRIS (dipakai web & API) ----------
// Stok di-reserve, invoice QRIS dibuat, lalu order menunggu pembayaran (dicek otomatis).
async function createQrisOrder(user, { productId, qty, reffId = "", source = "web", expireMenit = null }) {
  productId = normProductId(productId);
  qty = parseInt(qty, 10);
  const userId = String(user._id);
  if (!productId || !Number.isFinite(qty) || qty < 1) return { ok: false, status: 400, message: "Produk atau jumlah tidak valid." };
  if (qty > MAX_QTY) return { ok: false, status: 400, message: `Maksimal ${MAX_QTY} per order.` };
  if (reffId && !/^[A-Za-z0-9_-]{1,64}$/.test(reffId)) {
    return { ok: false, status: 400, message: "reff_id hanya boleh huruf, angka, - dan _ (maks 64 karakter)." };
  }
  // Idempotent: reff_id yang sama mengembalikan order sebelumnya.
  if (reffId) {
    const dup = await PremiumOrder.findOne({ userId, reffId });
    if (dup) return { ok: true, duplicate: true, order: dup };
  }
  const pendingCount = await PremiumOrder.countDocuments({ userId, status: "pending" });
  if (pendingCount >= MAX_PENDING_PER_USER) {
    return { ok: false, status: 429, message: "Masih ada beberapa pesanan menunggu pembayaran. Selesaikan atau batalkan dulu." };
  }
  const product = await PremiumProduct.findOne({ productId }).lean();
  if (!product) return { ok: false, status: 404, message: "Produk tidak ditemukan." };
  const subtotal = Math.round(product.harga) * qty;

  const orderId = newOrderId();
  const reserved = await reserveStock(productId, qty, orderId);
  if (!reserved) return { ok: false, status: 409, message: "Stok tidak cukup. Kurangi jumlah atau coba lagi nanti." };

  const isReseller = String(user.role || "user") === "reseller";
  const feePercent = await getPremiumFee(isReseller ? "reseller" : "user");
  const fee = Math.ceil(subtotal * feePercent / 100);
  let invoice;
  try {
    invoice = await createDipayInvoice({ amount: subtotal + fee, ref: orderId, note: `Pembelian aplikasi premium ${product.nama}` });
  } catch (providerError) {
    await releaseStock(orderId);
    return { ok: false, status: 502, message: providerError.message || "Gagal membuat tagihan QRIS." };
  }
  let expiresAt = invoice.expiresAt ? new Date(invoice.expiresAt) : new Date(Date.now() + 10 * 60 * 1000);
  if (Number.isNaN(expiresAt.getTime())) expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  // Masa berlaku dipilih sendiri lewat API (parameter expire, menit). Tanpa parameter = ikut provider.
  const pilihMenit = Number(expireMenit);
  if (Number.isFinite(pilihMenit) && pilihMenit >= EXPIRE_MIN_MENIT) {
    expiresAt = new Date(Date.now() + Math.min(pilihMenit, EXPIRE_MAX_MENIT) * 60 * 1000);
  }

  let order;
  try {
    order = await PremiumOrder.create({
      orderId,
      userId,
      username: user.username,
      userEmail: user.email,
      productId,
      nama: product.nama,
      qty,
      hargaSatuan: product.harga,
      subtotal,
      kodeUnik: invoice.uniqueCode,
      fee,
      total: invoice.total,
      status: "pending",
      metode: "qris",
      source,
      reffId: reffId || undefined,
      ditzId: invoice.id,
      ditzTrxId: invoice.id,
      provider: "dipay",
      providerId: invoice.id,
      qrImage: invoice.qrImage,
      qrisString: invoice.qrisString,
      providerFee: invoice.fee,
      providerNet: invoice.net,
      providerReference: invoice.ref,
      expiresAt,
      expireMenit: Number.isFinite(pilihMenit) && pilihMenit >= EXPIRE_MIN_MENIT ? Math.min(pilihMenit, EXPIRE_MAX_MENIT) : undefined,
    });
  } catch (e) {
    await releaseStock(orderId).catch(() => {});
    throw e;
  }
  watchOrder(orderId, Math.max(expiresAt.getTime() - Date.now(), 0));
  return { ok: true, order };
}

// ---------- ORDER VIA SALDO QRIS 1 / QRIS 2 ----------
// Stok di-reserve -> wallet pilihan dipotong atomik -> order langsung SUKSES -> email dikirim.
// Kalau salah satu langkah gagal, wallet dan saldo gabungan dikembalikan.
async function createSaldoOrder(user, { productId, qty, reffId, source = "api", saldoSource }) {
  productId = normProductId(productId);
  qty = parseInt(qty, 10);
  const userId = String(user._id);
  // Hanya satu dompet saldo: QRIS (saldoQris2). "qris2" dan "qris" dianggap sama.
  saldoSource = saldoSource === "qris2" || saldoSource === "qris" ? "qris2" : null;
  const walletField = saldoSource === "qris2" ? "saldoQris2" : null;

  if (!productId) return { ok: false, status: 400, message: "Parameter 'id' (ID produk) wajib diisi." };
  if (!Number.isFinite(qty) || qty < 1) return { ok: false, status: 400, message: "Parameter 'qty' harus angka minimal 1." };
  if (qty > MAX_QTY) return { ok: false, status: 400, message: `Maksimal ${MAX_QTY} akun per order.` };
  if (!walletField) return { ok: false, status: 400, message: "Pilih Saldo QRIS terlebih dahulu." };
  if (reffId && !/^[A-Za-z0-9_-]{1,64}$/.test(reffId)) {
    return { ok: false, status: 400, message: "reff_id hanya boleh huruf, angka, - dan _ (maks 64 karakter)." };
  }

  // Idempotent: reff_id yang sama tidak akan memotong saldo dua kali.
  if (reffId) {
    const dup = await PremiumOrder.findOne({ userId, reffId });
    if (dup) return { ok: true, duplicate: true, order: dup };
  }

  const product = await PremiumProduct.findOne({ productId }).lean();
  if (!product) return { ok: false, status: 404, message: "Produk tidak ditemukan." };

  const subtotal = Math.round(product.harga) * qty;
  const orderId = newOrderId();

  // Cek stok dan saldo dulu (sebelum stok direservasi), supaya API bisa beralih ke pembayaran QRIS.
  const availableNow = await PremiumStock.countDocuments({ productId, status: "available" });
  if (availableNow < qty) {
    return { ok: false, status: 409, message: `Stok tidak cukup. Tersisa ${availableNow}.`, stok: availableNow };
  }
  const balance = await User.findById(userId).select("saldoQris2").lean();
  const saldoNow = Number(balance?.saldoQris2 || 0);
  if (saldoNow < subtotal) {
    return {
      ok: false, status: 400, code: "SALDO_KURANG", subtotal, saldo: saldoNow, kurang: subtotal - saldoNow,
      message: "Saldo QRIS tidak mencukupi. Gunakan pembayaran QRIS.",
    };
  }

  const reserved = await reserveStock(productId, qty, orderId);
  if (!reserved) {
    const left = await PremiumStock.countDocuments({ productId, status: "available" });
    return { ok: false, status: 409, message: `Stok tidak cukup. Tersisa ${left}.`, stok: left };
  }

  // Potong wallet yang dipilih dan saldo gabungan dalam satu operasi atomik.
  const debited = await User.findOneAndUpdate(
    { _id: user._id, [walletField]: { $gte: subtotal }, saldo: { $gte: subtotal } },
    { $inc: { [walletField]: -subtotal, saldo: -subtotal } },
    { new: true }
  );
  if (!debited) {
    await releaseStock(orderId);
    return { ok: false, status: 400, message: "Saldo QRIS tidak mencukupi. Gunakan pembayaran QRIS." };
  }

  let order;
  try {
    const stocks = await PremiumStock.find({ orderId }).lean();
    const accounts = stocks.map((x) => ({ email: x.email, password: x.password, profil: x.profil, pin: x.pin, twofa: x.twofa }));
    order = await PremiumOrder.create({
      orderId,
      userId,
      username: debited.username,
      userEmail: debited.email,
      productId,
      nama: product.nama,
      qty,
      hargaSatuan: product.harga,
      subtotal,
      kodeUnik: 0,
      total: subtotal,
      status: "success",
      metode: "saldo",
      walletSource: saldoSource,
      source,
      reffId: reffId || undefined,
      paidAt: new Date(),
      accounts,
    });
    const soldResult = await PremiumStock.updateMany({ orderId, status: "reserved" }, { $set: { status: "sold", soldAt: new Date() } });
    if (soldResult.modifiedCount !== qty) throw new Error("Jumlah stok yang berhasil ditandai terjual tidak sesuai.");
  } catch (e) {
    console.error("[premium] createSaldoOrder:", e);
    await PremiumOrder.deleteOne({ orderId }).catch(() => {});
    await User.updateOne({ _id: user._id }, { $inc: { [walletField]: subtotal, saldo: subtotal } }).catch(() => {});
    await PremiumStock.updateMany({ orderId }, { $set: { status: "available" }, $unset: { orderId: "", soldAt: "" } }).catch(() => {});
    return { ok: false, status: 500, message: "Terjadi kesalahan saat memproses order. Saldo dikembalikan." };
  }

  // Catat di Mutasi Order biasa supaya terlihat di riwayat saldo.
  try {
    await tambahHistoryOrder(user._id, {
      id: orderId,
      reff_id: reffId || orderId,
      layanan: `${product.nama} x${qty}`,
      code: productId,
      target: debited.email || "-",
      price: subtotal,
      sn: order.accounts.map((a) => `${a.email}|${a.password}`).join("\n"),
      status: "success",
      created_at: order.paidAt,
    });
  } catch (e) {
    console.error("[premium] gagal catat mutasi:", e && e.message);
  }

  const mail = await sendOrderEmails(order).catch(() => ({ userStatus: "failed", adminStatus: "failed" }));
  const fresh = (await PremiumOrder.findOne({ orderId })) || order;
  return { ok: true, order: fresh, saldo: debited.saldo, saldoQris1: debited.saldoQris1, saldoQris2: debited.saldoQris2, email: mail };
}

// Nama kategori untuk produk yang belum punya kategori detail.
const KATEGORI_LAINNYA = "Lainnya";

// Semua baris stok (satu baris per varian produk), dipakai oleh endpoint API.
async function loadStockRows() {
  const [products, counts] = await Promise.all([
    PremiumProduct.find({}).sort({ createdAt: 1 }).lean(),
    PremiumStock.aggregate([{ $match: { status: "available" } }, { $group: { _id: "$productId", n: { $sum: 1 } } }]),
  ]);
  const stokMap = {};
  counts.forEach((c) => (stokMap[c._id] = c.n));
  return products.map((p) => {
    const stok = stokMap[p.productId] || 0;
    return {
      id: p.productId,
      nama: p.nama,
      group: groupNameOf(p.nama, p.kategori),
      kategori_detail: cleanDetail(p.kategoriDetail),
      deskripsi: p.deskripsi || "",
      snk: p.snk || "",
      harga: p.harga,
      stok,
      status: stok > 0 ? "tersedia" : "habis",
      logo: p.logo || null,
    };
  });
}

// Stok 1: daftar kategori detail (mis. Streaming, Editing) beserta jumlah aplikasi dan stok.
async function listKategori() {
  const rows = await loadStockRows();
  const map = new Map();
  rows.forEach((r) => {
    const name = r.kategori_detail || KATEGORI_LAINNYA;
    const key = name.toLowerCase();
    if (!map.has(key)) map.set(key, { kategori: name, apps: new Set(), jumlah_produk: 0, total_stok: 0 });
    const g = map.get(key);
    g.apps.add(r.group.toLowerCase());
    g.jumlah_produk += 1;
    g.total_stok += r.stok;
  });
  return [...map.values()]
    .map((g) => ({
      kategori: g.kategori,
      jumlah_aplikasi: g.apps.size,
      jumlah_produk: g.jumlah_produk,
      total_stok: g.total_stok,
      status: g.total_stok > 0 ? "tersedia" : "habis",
    }))
    .sort((a, b) => a.kategori.localeCompare(b.kategori));
}

// Stok 2: daftar produk. Filter opsional: id, search, dan kategori (kategori detail, mis. "streaming").
async function listStock({ id, search, kategori } = {}) {
  let list = await loadStockRows();
  if (id) {
    const key = normProductId(id);
    list = list.filter((x) => x.id === key);
  }
  if (kategori) {
    const k = cleanDetail(kategori).toLowerCase();
    list = list.filter((x) => (x.kategori_detail || KATEGORI_LAINNYA).toLowerCase() === k);
  }
  if (search) {
    const q = String(search).toLowerCase();
    list = list.filter((x) => x.nama.toLowerCase().includes(q) || x.id.includes(q));
  }
  return list;
}

// ============================================================
//  ROUTE USER
// ============================================================

// Saldo masing-masing wallet untuk ditampilkan saat checkout premium.
router.get("/balance", requireLogin, requireRealUser, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId).select("saldoQris2").lean();
    if (!user) return res.status(401).json({ success: false, message: "Sesi tidak valid." });
    res.json({
      success: true,
      data: {
        qris: Number(user.saldoQris2 || 0),
      },
    });
  } catch (e) {
    console.error("[premium] balance:", e);
    res.status(500).json({ success: false, message: "Gagal mengambil saldo." });
  }
});

// Daftar produk + stok. Dikelompokkan berdasarkan kata pertama nama produk (Canva, Netflix, dst).
router.get("/products", requireLogin, async (req, res) => {
  try {
    await expireOldOrders();
    const [products, counts] = await Promise.all([
      PremiumProduct.find({}).sort({ createdAt: 1 }).lean(),
      PremiumStock.aggregate([{ $match: { status: "available" } }, { $group: { _id: "$productId", n: { $sum: 1 } } }]),
    ]);
    const stokMap = {};
    counts.forEach((c) => (stokMap[c._id] = c.n));

    const groups = {};
    products.forEach((p) => {
      const g = groupNameOf(p.nama, p.kategori);
      const key = g.toLowerCase();
      if (!groups[key]) groups[key] = { group: g, detail: "", logo: p.logo || "", totalStok: 0, variants: [] };
      if (!groups[key].detail && cleanDetail(p.kategoriDetail)) groups[key].detail = cleanDetail(p.kategoriDetail);
      const stok = stokMap[p.productId] || 0;
      if (!groups[key].logo && p.logo) groups[key].logo = p.logo;
      groups[key].totalStok += stok;
      groups[key].variants.push({
        id: p.productId,
        nama: p.nama,
        deskripsi: p.deskripsi,
        snk: p.snk,
        harga: p.harga,
        logo: p.logo,
        stok,
      });
    });
    res.json({ success: true, data: Object.values(groups) });
  } catch (e) {
    console.error("[premium] products:", e);
    res.status(500).json({ success: false, message: "Gagal memuat produk." });
  }
});

// Buat order + QRIS
router.post("/order/create", requireLogin, requireRealUser, async (req, res) => {
  let orderId = null;
  try {
    const productId = normProductId(req.body.productId);
    const qty = parseInt(req.body.qty, 10);
    if (!productId || !Number.isFinite(qty) || qty < 1) {
      return res.status(400).json({ success: false, message: "Produk atau jumlah tidak valid." });
    }
    if (qty > MAX_QTY) {
      return res.status(400).json({ success: false, message: `Maksimal ${MAX_QTY} per order.` });
    }

    await expireOldOrders();

    const user = await User.findById(req.session.userId).lean();
    if (!user) return res.status(401).json({ success: false, message: "Sesi tidak valid." });

    const product = await PremiumProduct.findOne({ productId }).lean();
    if (!product) return res.status(404).json({ success: false, message: "Produk tidak ditemukan." });
    const subtotal = Math.round(product.harga) * qty;
    const paymentMethod = String(req.body.paymentMethod || "qris").toLowerCase();

    // Saldo hanya dipotong setelah user memilih wallet tertentu di halaman checkout.
    if (paymentMethod === "saldo") {
      const saldoSource = "qris2"; // satu-satunya dompet saldo: Saldo QRIS

      const paid = await createSaldoOrder(user, { productId, qty, source: "web", saldoSource });
      if (!paid.ok) return res.status(paid.status || 400).json({ success: false, message: paid.message });
      return res.json({
        success: true,
        paidWithSaldo: true,
        saldoSource: "qris",
        message: "Order berhasil dibayar menggunakan Saldo QRIS.",
        data: viewOrder(paid.order, { withAccounts: true }),
      });
    }
    if (paymentMethod !== "qris") {
      return res.status(400).json({ success: false, message: "Metode pembayaran tidak valid." });
    }

    const made = await createQrisOrder(user, { productId, qty, source: "web" });
    if (!made.ok) return res.status(made.status || 400).json({ success: false, message: made.message });
    res.json({ success: true, data: viewOrder(made.order, { withAccounts: false }) });
  } catch (e) {
    console.error("[premium] order/create:", e);
    if (orderId) await releaseStock(orderId).catch(() => {});
    res.status(500).json({ success: false, message: "Terjadi kesalahan saat membuat order." });
  }
});

// Detail order (dipakai untuk menampilkan QRIS lagi setelah di-close)
router.get("/order/detail/:orderId", requireLogin, async (req, res) => {
  try {
    const o = await PremiumOrder.findOne({ orderId: req.params.orderId });
    const isAdmin = req.session.role === "admin";
    if (!o || (!isAdmin && o.userId !== String(req.session.userId))) {
      return res.status(404).json({ success: false, message: "Order tidak ditemukan." });
    }
    res.json({ success: true, data: viewOrder(o, { withAccounts: true }) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Server error." });
  }
});

// Cek manual / polling status
router.post("/order/status", requireLogin, async (req, res) => {
  try {
    const o = await PremiumOrder.findOne({ orderId: String(req.body.orderId || "") });
    if (!o || o.userId !== String(req.session.userId)) {
      return res.status(404).json({ success: false, message: "Order tidak ditemukan." });
    }
    const fresh = await syncOrder(o);
    res.json({ success: true, data: viewOrder(fresh, { withAccounts: true }) });
  } catch (e) {
    console.error("[premium] order/status:", e);
    res.status(500).json({ success: false, message: "Gagal cek status." });
  }
});

// Cancel order
router.post("/order/cancel", requireLogin, async (req, res) => {
  try {
    const o = await PremiumOrder.findOne({ orderId: String(req.body.orderId || "") });
    if (!o || o.userId !== String(req.session.userId)) {
      return res.status(404).json({ success: false, message: "Order tidak ditemukan." });
    }
    const r = await cancelPendingOrder(o);
    if (!r.ok) {
      const data = r.order ? viewOrder(r.order, { withAccounts: true }) : undefined;
      if (r.code === "BUKAN_PENDING") return res.status(400).json({ success: false, message: r.message });
      if (r.code === "SUDAH_DIBAYAR" && r.sudahDibayar) return res.json({ success: false, message: r.message, data });
      return res.status(r.http).json({ success: false, message: r.message, data });
    }
    return res.json({ success: true, data: viewOrder(r.order, { withAccounts: r.order.status === "success" }) });
  } catch (e) {
    console.error("[premium] order/cancel:", e);
    res.status(500).json({ success: false, message: "Gagal membatalkan." });
  }
});

// Gambar QRIS + background untuk order yang masih pending (publik, dipakai qr_image di API h2h).
// Jika order sudah tidak pending, gambar tidak tersedia lagi.
router.get("/qr/:id", async (req, res) => {
  try {
    const orderId = String(req.params.id || "").replace(/\.png$/i, "");
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(orderId)) return res.status(404).end();
    const o = await PremiumOrder.findOne({ orderId, status: "pending" }).select("qrisString").lean();
    if (!o || !o.qrisString) return res.status(404).end();
    const buf = await composeQrisBuffer(o.qrisString);
    res.set({
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    });
    res.send(buf);
  } catch (e) {
    console.error("[premium] qr:", e && e.message);
    res.status(500).end();
  }
});

// History order user
router.get("/history", requireLogin, async (req, res) => {
  try {
    await expireOldOrders();
    const list = await PremiumOrder.find({ userId: String(req.session.userId) })
      .sort({ createdAt: -1 })
      .limit(200);
    res.json({ success: true, data: list.map((o) => viewOrder(o, { withAccounts: true })) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal memuat history." });
  }
});

// ============================================================
//  ROUTE ADMIN
// ============================================================

// Daftar produk + jumlah stok
router.get("/admin/products", requireAdminJson, async (req, res) => {
  try {
    const [products, counts] = await Promise.all([
      PremiumProduct.find({}).sort({ createdAt: 1 }).lean(),
      PremiumStock.aggregate([{ $group: { _id: { p: "$productId", s: "$status" }, n: { $sum: 1 } } }]),
    ]);
    const map = {};
    counts.forEach((c) => {
      map[c._id.p] = map[c._id.p] || { available: 0, reserved: 0, sold: 0 };
      map[c._id.p][c._id.s] = c.n;
    });
    res.json({
      success: true,
      data: products.map((p) => ({
        ...p,
        stok: map[p.productId] || { available: 0, reserved: 0, sold: 0 },
      })),
    });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal memuat produk." });
  }
});

// ---- Upload logo aplikasi ----
// Gambar ditampilkan publik (dipakai tag <img>), id acak sehingga tidak bisa ditebak.
router.get("/logo/:id", async (req, res) => {
  try {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(404).end();
    const doc = await PremiumLogo.findById(req.params.id).lean();
    if (!doc || !doc.data) return res.status(404).end();
    res.set("Content-Type", doc.mime || "image/png");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.send(Buffer.from(doc.data.buffer ? doc.data.buffer : doc.data));
  } catch (e) {
    res.status(404).end();
  }
});

router.post("/admin/logo", requireAdminJson, async (req, res) => {
  try {
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.dataUrl || ""));
    if (!m) return res.status(400).json({ success: false, message: "File harus gambar PNG, JPG, WEBP, atau GIF." });
    const buf = Buffer.from(m[2], "base64");
    if (!buf.length || buf.length > 90 * 1024) {
      return res.status(400).json({ success: false, message: "Gambar terlalu besar (maks 90 KB setelah dikompres)." });
    }
    const doc = await PremiumLogo.create({ data: buf, mime: m[1] });
    res.json({ success: true, message: "Logo diunggah.", url: "/api/premium/logo/" + doc._id });
  } catch (e) {
    console.error("[premium] upload logo:", e);
    res.status(500).json({ success: false, message: "Gagal mengunggah logo." });
  }
});

// ---- Kategori detail (dropdown) ----
// Gabungan: yang dibuat admin + yang sudah terpakai di produk.
router.get("/admin/detail-categories", requireAdminJson, async (req, res) => {
  try {
    const [saved, used] = await Promise.all([
      PremiumDetailCategory.find({}).lean(),
      PremiumProduct.distinct("kategoriDetail"),
    ]);
    const set = new Map();
    [...saved.map((x) => x.nama), ...used].forEach((n) => {
      const c = cleanDetail(n);
      if (c) set.set(c.toLowerCase(), set.get(c.toLowerCase()) || c);
    });
    res.json({ success: true, data: [...set.values()].sort((a, b) => a.localeCompare(b)) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal memuat kategori detail." });
  }
});

router.post("/admin/detail-categories", requireAdminJson, async (req, res) => {
  try {
    const nama = cleanDetail(req.body.nama);
    if (!nama) return res.status(400).json({ success: false, message: "Nama kategori detail wajib diisi." });
    const dup = await PremiumDetailCategory.findOne({ nama: new RegExp("^" + nama.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", "i") }).lean();
    if (!dup) await PremiumDetailCategory.create({ nama });
    res.json({ success: true, message: dup ? "Kategori detail sudah ada." : "Kategori detail ditambahkan.", data: dup ? dup.nama : nama });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal menambah kategori detail." });
  }
});

router.delete("/admin/detail-categories/:nama", requireAdminJson, async (req, res) => {
  try {
    const nama = cleanDetail(req.params.nama);
    const used = await PremiumProduct.countDocuments({ kategoriDetail: nama });
    if (used) return res.status(409).json({ success: false, message: `Masih dipakai ${used} produk. Ubah produknya dulu.` });
    await PremiumDetailCategory.deleteOne({ nama });
    res.json({ success: true, message: "Kategori detail dihapus." });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal menghapus kategori detail." });
  }
});

// Tambah produk (id | nama | deskripsi | snk | harga | logo)
router.post("/admin/products", requireAdminJson, async (req, res) => {
  try {
    const productId = normProductId(req.body.id);
    const nama = String(req.body.nama || "").trim();
    const deskripsi = String(req.body.deskripsi || "").trim();
    const snk = String(req.body.snk || "").trim();
    const harga = parseInt(req.body.harga, 10);
    const logo = String(req.body.logo || "").trim();
    const kategori = cleanKategori(req.body.kategori || req.body.category);
    const kategoriDetail = cleanDetail(req.body.kategoriDetail ?? req.body.kategori_detail);

    if (!isValidProductId(productId)) {
      return res.status(400).json({ success: false, message: "ID produk 2-40 karakter: huruf, angka, - atau _ (tanpa spasi)." });
    }
    if (!nama) return res.status(400).json({ success: false, message: "Nama produk wajib diisi." });
    if (!Number.isFinite(harga) || harga < 1) {
      return res.status(400).json({ success: false, message: "Harga harus angka lebih dari 0." });
    }
    if (logo && !/^(https?:\/\/|\/|data:image\/)/i.test(logo)) {
      return res.status(400).json({ success: false, message: "Logo harus berupa link gambar (https://...) atau path seperti /media/logo.png." });
    }

    const exists = await PremiumProduct.findOne({ productId }).lean();
    if (exists) return res.status(409).json({ success: false, message: "ID produk sudah dipakai. Gunakan menu edit." });

    await PremiumProduct.create({ productId, nama, deskripsi, snk, harga, logo, kategori, kategoriDetail });
    if (kategoriDetail) await PremiumDetailCategory.updateOne({ nama: kategoriDetail }, { $setOnInsert: { nama: kategoriDetail } }, { upsert: true }).catch(() => {});
    res.json({ success: true, message: "Produk ditambahkan." });
  } catch (e) {
    console.error("[premium] admin add product:", e);
    res.status(500).json({ success: false, message: "Gagal menambah produk." });
  }
});

// Edit produk
router.put("/admin/products/:id", requireAdminJson, async (req, res) => {
  try {
    const productId = normProductId(req.params.id);
    const upd = { updatedAt: new Date() };
    const newProductId = req.body.id != null ? normProductId(req.body.id) : productId;
    if (!isValidProductId(newProductId)) return res.status(400).json({ success: false, message: "ID produk tidak valid." });
    if (newProductId !== productId) {
      const duplicate = await PremiumProduct.findOne({ productId: newProductId }).lean();
      if (duplicate) return res.status(409).json({ success: false, message: "ID produk baru sudah digunakan." });
      upd.productId = newProductId;
    }
    if (req.body.nama != null) upd.nama = String(req.body.nama).trim();
    if (req.body.deskripsi != null) upd.deskripsi = String(req.body.deskripsi).trim();
    if (req.body.snk != null) upd.snk = String(req.body.snk).trim();
    if (req.body.logo != null) upd.logo = String(req.body.logo).trim();
    if (req.body.kategori != null || req.body.category != null) upd.kategori = cleanKategori(req.body.kategori ?? req.body.category);
    if (req.body.kategoriDetail != null || req.body.kategori_detail != null) {
      upd.kategoriDetail = cleanDetail(req.body.kategoriDetail ?? req.body.kategori_detail);
      if (upd.kategoriDetail) await PremiumDetailCategory.updateOne({ nama: upd.kategoriDetail }, { $setOnInsert: { nama: upd.kategoriDetail } }, { upsert: true }).catch(() => {});
    }
    if (req.body.harga != null) {
      const h = parseInt(req.body.harga, 10);
      if (!Number.isFinite(h) || h < 1) return res.status(400).json({ success: false, message: "Harga tidak valid." });
      upd.harga = h;
    }
    if (upd.nama === "") return res.status(400).json({ success: false, message: "Nama tidak boleh kosong." });
    const r = await PremiumProduct.updateOne({ productId }, { $set: upd });
    if (!r.matchedCount) return res.status(404).json({ success: false, message: "Produk tidak ditemukan." });
    if (newProductId !== productId) {
      await PremiumStock.updateMany({ productId }, { $set: { productId: newProductId } });
      await PremiumOrder.updateMany({ productId }, { $set: { productId: newProductId } });
    }
    res.json({ success: true, message: "Produk dan ID produk diperbarui." });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal memperbarui produk." });
  }
});

// Hapus produk (stok yang masih available ikut terhapus)
router.delete("/admin/products/:id", requireAdminJson, async (req, res) => {
  try {
    const productId = normProductId(req.params.id);
    const pending = await PremiumOrder.countDocuments({ productId, status: "pending" });
    if (pending) {
      return res.status(409).json({ success: false, message: "Masih ada order pending untuk produk ini." });
    }
    await PremiumProduct.deleteOne({ productId });
    await PremiumStock.deleteMany({ productId, status: "available" });
    res.json({ success: true, message: "Produk dihapus (stok yang belum terjual ikut dihapus)." });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal menghapus produk." });
  }
});

// Tambah stok. Bisa satu item: {item:{productId,email,password,profil,pin,twofa}}
// atau banyak baris: {bulk:"idproduk|email|password|profil|pin|2fa\n..."}
router.post("/admin/stock/add", requireAdminJson, async (req, res) => {
  try {
    const rows = [];
    const errors = [];

    if (req.body.item) {
      const i = req.body.item;
      rows.push({ line: 1, productId: normProductId(i.productId), email: i.email, password: i.password, profil: i.profil, pin: i.pin, twofa: i.twofa });
    }
    if (req.body.bulk) {
      String(req.body.bulk)
        .split(/\r?\n/)
        .forEach((raw, idx) => {
          const line = raw.trim();
          if (!line) return;
          const p = line.split("|");
          rows.push({
            line: idx + 1,
            productId: normProductId(p[0]),
            email: p[1],
            password: p[2],
            profil: p[3],
            pin: p[4],
            twofa: p[5],
          });
        });
    }
    if (!rows.length) return res.status(400).json({ success: false, message: "Tidak ada data stok." });
    if (rows.length > 500) return res.status(400).json({ success: false, message: "Maksimal 500 baris sekali kirim." });

    const ids = [...new Set(rows.map((r) => r.productId))];
    const found = await PremiumProduct.find({ productId: { $in: ids } }).select("productId").lean();
    const valid = new Set(found.map((f) => f.productId));

    const docs = [];
    rows.forEach((r) => {
      const email = String(r.email == null ? "" : r.email).trim();
      const password = String(r.password == null ? "" : r.password).trim();
      if (!valid.has(r.productId)) return errors.push(`Baris ${r.line}: ID produk "${r.productId}" belum ada.`);
      if (!email) return errors.push(`Baris ${r.line}: email/username kosong.`);
      if (!password) return errors.push(`Baris ${r.line}: password kosong.`);
      docs.push({
        productId: r.productId,
        email,
        password,
        profil: cleanOptional(r.profil),
        pin: cleanOptional(r.pin),
        twofa: cleanOptional(r.twofa),
        status: "available",
      });
    });

    if (docs.length) await PremiumStock.insertMany(docs);
    res.json({
      success: docs.length > 0,
      added: docs.length,
      failed: errors.length,
      errors: errors.slice(0, 30),
      message: docs.length ? `${docs.length} stok ditambahkan.` : "Tidak ada stok yang valid.",
    });
  } catch (e) {
    console.error("[premium] stock/add:", e);
    res.status(500).json({ success: false, message: "Gagal menambah stok." });
  }
});

// Kirim pemberitahuan penambahan stok ke seluruh email pengguna terdaftar.
router.post("/admin/stock/notify/:productId", requireAdminJson, async (req, res) => {
  try {
    const productId = normProductId(req.params.productId);
    const product = await PremiumProduct.findOne({ productId }).lean();
    if (!product) return res.status(404).json({ success: false, message: "Produk tidak ditemukan." });
    const [available, users] = await Promise.all([PremiumStock.countDocuments({ productId, status: "available" }), User.find({ email: { $exists: true, $ne: "" } }).select("email username fullname").lean()]);
    const recipients = [...new Set(users.map(u => String(u.email || "").trim()).filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))];
    const html = `<div style="font-family:Arial,sans-serif;background:#f0fdf4;padding:24px"><div style="max-width:560px;margin:auto;background:#fff;border:1px solid #bbf7d0;border-radius:18px;overflow:hidden"><div style="background:linear-gradient(120deg,#15803d,#4ade80);padding:22px;color:#fff"><h2 style="margin:0">Stok Produk Diperbarui</h2><p style="margin:6px 0 0">XS-Pedia · Informasi Produk</p></div><div style="padding:22px;color:#14532d"><div style="border:1px solid #dcfce7;border-radius:14px;padding:16px"><div style="font-size:18px;font-weight:800">${esc(product.nama)}</div><div style="margin-top:8px">ID Produk: <b>${esc(product.productId)}</b></div><div>Stok tersedia: <b>${available}</b></div><div>Harga: <b>${rupiah(product.harga)}</b></div></div><p>Stok produk telah diperbarui. Silakan kunjungi halaman Aplikasi Premium untuk melakukan pemesanan.</p><a href="${esc(process.env.APP_URL || process.env.BASE_URL || "https://xspedia.my.id")}/premium" style="display:inline-block;background:#16a34a;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:bold">Lihat Produk</a></div></div></div>`;
    let sent = 0, failed = 0;
    for (const to of recipients) { try { await sendViaWebhookOrSmtp({ to, subject: `Stok ${product.nama} telah diperbarui`, html, text: `Stok ${product.nama} tersedia: ${available}. Harga: ${rupiah(product.harga)}.` }); sent++; } catch (e) { failed++; } }
    res.json({ success: true, message: `Notifikasi selesai: ${sent} email terkirim, ${failed} gagal.`, sent, failed, total: recipients.length });
  } catch (e) { console.error("[premium] stock notify:", e); res.status(500).json({ success: false, message: "Gagal mengirim notifikasi email." }); }
});

// Lihat stok
router.get("/admin/stock", requireAdminJson, async (req, res) => {
  try {
    const q = {};
    if (req.query.productId) q.productId = normProductId(req.query.productId);
    if (req.query.status) q.status = String(req.query.status);
    const list = await PremiumStock.find(q).sort({ createdAt: -1 }).limit(300).lean();
    res.json({ success: true, data: list });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal memuat stok." });
  }
});

// Hapus satu stok (hanya yang masih available)
router.delete("/admin/stock/:id", requireAdminJson, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "ID stok tidak valid." });
    }
    const r = await PremiumStock.deleteOne({ _id: req.params.id, status: "available" });
    if (!r.deletedCount) return res.status(409).json({ success: false, message: "Stok tidak ditemukan atau sudah dipakai." });
    res.json({ success: true, message: "Stok dihapus." });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal menghapus stok." });
  }
});

// History semua order Premium
router.get("/admin/orders", requireAdminJson, async (req, res) => {
  try {
    await expireOldOrders();
    const q = {};
    if (req.query.status) q.status = String(req.query.status);
    const list = await PremiumOrder.find(q).sort({ createdAt: -1 }).limit(300);
    res.json({ success: true, data: list.map((o) => ({ ...viewOrder(o, { withAccounts: true }), userEmail: o.userEmail })) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal memuat order." });
  }
});

// Kirim ulang email detail akun (kalau email sebelumnya gagal)
router.post("/admin/orders/resend", requireAdminJson, async (req, res) => {
  try {
    const o = await PremiumOrder.findOne({ orderId: String(req.body.orderId || "") });
    if (!o || o.status !== "success") {
      return res.status(404).json({ success: false, message: "Order sukses tidak ditemukan." });
    }
    const r = await sendOrderEmails(o);
    res.json({ success: true, message: `Email user: ${r.userStatus}, email admin: ${r.adminStatus}`, data: r });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal kirim ulang email." });
  }
});

router.createSaldoOrder = createSaldoOrder;
router.listStock = listStock;
router.listKategori = listKategori;
router.viewOrder = viewOrder;
router.PremiumOrder = PremiumOrder;
// Dipakai juga oleh API premium (api-endpoint.js)
router.createSaldoOrder = createSaldoOrder;
router.listStock = listStock;

router.createQrisOrder = createQrisOrder;
router.syncOrder = syncOrder;
router.cancelPendingOrder = cancelPendingOrder;
router.expireOldOrders = expireOldOrders;
router.EXPIRE_MIN_MENIT = EXPIRE_MIN_MENIT;
router.EXPIRE_MAX_MENIT = EXPIRE_MAX_MENIT;

module.exports = router;
