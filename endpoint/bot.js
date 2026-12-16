// API untuk bot WhatsApp: list user & cek username + password.
// Semua request wajib header X-BOT-KEY yang sama dengan env BOT_API_KEY.
const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { User } = require("../index.js");

const router = express.Router();

const sha = (v) => crypto.createHash("sha256").update(String(v)).digest();

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  const key = String(process.env.BOT_API_KEY || "").trim();
  if (!key) {
    return res.status(503).json({ success: false, message: "BOT_API_KEY belum diatur di server" });
  }
  if (!crypto.timingSafeEqual(sha(req.get("x-bot-key") || ""), sha(key))) {
    return res.status(401).json({ success: false, message: "Bot key tidak valid" });
  }
  next();
});

const FIELDS = "username fullname email nomor role saldo coin isActive isVerified tanggalDaftar lastLogin";

function toPublic(u) {
  return {
    username: u.username,
    fullname: u.fullname,
    email: u.email,
    nomor: u.nomor,
    role: u.role,
    saldo: Number(u.saldo || 0),
    coin: Number(u.coin || 0),
    isActive: u.isActive !== false,
    isVerified: Boolean(u.isVerified),
    tanggalDaftar: u.tanggalDaftar || null,
    lastLogin: u.lastLogin || null,
  };
}

router.get("/users", async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const search = String(req.query.search || "").trim().slice(0, 50);
    const filter = {};
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ username: rx }, { fullname: rx }, { email: rx }, { nomor: rx }];
    }
    const [total, users] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter, FIELDS).sort({ tanggalDaftar: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return res.json({
      success: true,
      total,
      page,
      totalPages: Math.ceil(total / limit),
      data: users.map(toPublic),
    });
  } catch (err) {
    console.error("[bot] list user:", err?.message || err);
    return res.status(500).json({ success: false, message: "Gagal memuat daftar user" });
  }
});

// Maksimal 5x salah per username dalam 10 menit (disimpan di memori server).
const gagal = new Map();
const JEDA = 10 * 60 * 1000;

router.post("/users/check", async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    if (!username || !password) {
      return res.status(400).json({ success: false, message: "username dan password wajib diisi" });
    }
    const id = username.toLowerCase();
    let catatan = gagal.get(id);
    if (catatan && Date.now() - catatan.sejak > JEDA) catatan = undefined;
    if (catatan && catatan.jumlah >= 5) {
      return res.status(429).json({ success: false, message: "Terlalu banyak percobaan, coba lagi 10 menit lagi" });
    }
    const user = await User.findOne(
      { $or: [{ username }, { email: username.toLowerCase() }] },
      FIELDS + " password"
    ).lean();
    const cocok = Boolean(user?.password) && (await bcrypt.compare(password, user.password));
    if (!cocok) {
      gagal.set(id, { jumlah: (catatan?.jumlah || 0) + 1, sejak: catatan?.sejak || Date.now() });
      return res.json({ success: true, valid: false, message: "Username atau password salah" });
    }
    gagal.delete(id);
    return res.json({ success: true, valid: true, message: "Username dan password cocok", data: toPublic(user) });
  } catch (err) {
    console.error("[bot] cek user:", err?.message || err);
    return res.status(500).json({ success: false, message: "Gagal mengecek user" });
  }
});

module.exports = router;
