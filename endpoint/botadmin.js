// ============================================================
//  API ADMIN UNTUK BOT WHATSAPP  —  lihat daftar user & cek login user
//
//  Di-mount di index.js:
//    app.use("/api/bot",        botAdmin.api);   // API (butuh X-ADMIN-KEY)
//    app.use("/docs/bot-users", botAdmin.docs);  // Docs HTML (butuh password docs)
//
//  ENV yang dipakai:
//    BOT_ADMIN_API_KEY  (WAJIB)   kunci rahasia yang dipakai bot WhatsApp
//    DOCS_PASSWORD      (opsional) password halaman docs, default: xspedia
//
//  Catatan keamanan:
//    Password user disimpan sebagai hash bcrypt, jadi password asli TIDAK
//    bisa ditampilkan. API ini menyediakan "cek password" (benar/salah),
//    bukan menampilkan password.
// ============================================================
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");
const { User } = require("../index.js");

const api = express.Router();
const docs = express.Router();

// ---------- util ----------
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || "-").replace(/^::ffff:/, "");
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Pembatas percobaan sederhana (in-memory, per instance).
function makeLimiter(maxFails, windowMs) {
  const store = new Map();
  return {
    blocked(key) {
      const e = store.get(key);
      if (!e) return 0;
      if (Date.now() > e.reset) {
        store.delete(key);
        return 0;
      }
      return e.fails >= maxFails ? Math.ceil((e.reset - Date.now()) / 1000) : 0;
    },
    fail(key) {
      const now = Date.now();
      const e = store.get(key);
      if (!e || now > e.reset) store.set(key, { fails: 1, reset: now + windowMs });
      else e.fails += 1;
      if (store.size > 5000) {
        for (const [k, v] of store) if (now > v.reset) store.delete(k);
      }
    },
    clear(key) {
      store.delete(key);
    },
  };
}

// ============================================================
//  API  (/api/bot/...)
// ============================================================
function requireBotKey(req, res, next) {
  const expected = String(process.env.BOT_ADMIN_API_KEY || "").trim();
  if (!expected) {
    return res.status(503).json({
      success: false,
      message: "BOT_ADMIN_API_KEY belum diatur di environment server",
    });
  }
  let provided = req.headers["x-admin-key"];
  if (!provided) {
    const auth = String(req.headers.authorization || "");
    if (/^Bearer\s+/i.test(auth)) provided = auth.replace(/^Bearer\s+/i, "");
  }
  if (!provided) {
    return res.status(401).json({
      success: false,
      message: 'Kunci admin wajib dikirim lewat header "X-ADMIN-KEY"',
    });
  }
  if (!safeEqual(provided, expected)) {
    return res.status(401).json({ success: false, message: "Kunci admin tidak valid" });
  }
  next();
}

function userView(u) {
  return {
    id: String(u._id),
    username: u.username || null,
    fullname: u.fullname || null,
    email: u.email || null,
    nomor: u.nomor || null,
    role: u.role || "user",
    saldo: Number(u.saldo || 0),
    saldo_qris1: Number(u.saldoQris1 || 0),
    saldo_qris2: Number(u.saldoQris2 || 0),
    is_verified: !!u.isVerified,
    is_active: u.isActive !== false,
    referral_code: u.referralCode || null,
    tanggal_daftar: u.tanggalDaftar || null,
    last_login: u.lastLogin || null,
    last_seen_at: u.lastSeenAt || null,
  };
}

const USER_FIELDS =
  "username fullname email nomor role saldo saldoQris1 saldoQris2 isVerified isActive referralCode tanggalDaftar lastLogin lastSeenAt";

function dbError(res, err, label) {
  console.error(`[bot-api] ${label}:`, err?.message || err);
  return res.status(500).json({ success: false, message: "Gagal mengakses database" });
}

// Daftar user (dengan pencarian, filter, dan paginasi)
api.get("/users", requireBotKey, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));

    const filter = {};
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search.slice(0, 60)), "i");
      filter.$or = [{ username: rx }, { fullname: rx }, { email: rx }, { nomor: rx }];
    }
    const role = String(req.query.role || "").trim();
    if (role) filter.role = role;
    if (req.query.verified === "true") filter.isVerified = true;
    if (req.query.verified === "false") filter.isVerified = { $ne: true };
    if (req.query.active === "true") filter.isActive = { $ne: false };
    if (req.query.active === "false") filter.isActive = false;

    const [total, rows] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter, USER_FIELDS)
        .sort({ tanggalDaftar: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);

    return res.json({
      success: true,
      total,
      page,
      limit,
      total_pages: Math.max(1, Math.ceil(total / limit)),
      data: rows.map(userView),
    });
  } catch (err) {
    return dbError(res, err, "GET /users");
  }
});

// Detail satu user berdasarkan username
api.get("/users/:username", requireBotKey, async (req, res) => {
  try {
    const username = String(req.params.username || "").trim();
    const user = await User.findOne({ username }, USER_FIELDS).lean();
    if (!user) return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    return res.json({ success: true, data: userView(user) });
  } catch (err) {
    return dbError(res, err, "GET /users/:username");
  }
});

// Cek username + password (benar / salah)
const loginLimiter = makeLimiter(10, 10 * 60 * 1000);
api.post("/check-login", requireBotKey, async (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password ?? "");
  if (!username || !password) {
    return res.status(400).json({ success: false, message: "username dan password wajib diisi" });
  }

  const limitKey = `${clientIp(req)}|${username.toLowerCase()}`;
  const wait = loginLimiter.blocked(limitKey);
  if (wait) {
    res.set("Retry-After", String(wait));
    return res.status(429).json({
      success: false,
      message: `Terlalu banyak percobaan gagal. Coba lagi dalam ${wait} detik.`,
    });
  }

  try {
    const user = await User.findOne(
      { $or: [{ username }, { email: username.toLowerCase() }] },
      USER_FIELDS + " password"
    ).lean();

    if (!user) {
      loginLimiter.fail(limitKey);
      return res.json({ success: true, valid: false, reason: "user_not_found", message: "Username tidak ditemukan" });
    }

    const ok = await bcrypt.compare(password, user.password || "");
    if (!ok) {
      loginLimiter.fail(limitKey);
      return res.json({ success: true, valid: false, reason: "wrong_password", message: "Password salah" });
    }

    loginLimiter.clear(limitKey);
    return res.json({
      success: true,
      valid: true,
      message: "Username dan password cocok",
      data: userView(user),
    });
  } catch (err) {
    return dbError(res, err, "POST /check-login");
  }
});

api.use((req, res) => {
  res.status(404).json({ success: false, message: "Endpoint tidak ditemukan" });
});

// ============================================================
//  DOCS  (/docs/bot-users)  —  dikunci password
// ============================================================
const DOCS_COOKIE = "xs_docs_bot";
const DOCS_TTL_MS = 2 * 60 * 60 * 1000; // 2 jam
const DOCS_FILE = path.join(__dirname, "..", "private", "docs-bot-users.html");

function docsPassword() {
  return String(process.env.DOCS_PASSWORD || "xspedia");
}
function docsSecret() {
  return (process.env.SESSION_SECRET || "xspedia-fallback-secret-ganti-di-env") + "|" + docsPassword();
}
function signDocsToken(exp) {
  return crypto.createHmac("sha256", docsSecret()).update("docs-bot-users:" + exp).digest("hex");
}
function readCookie(req, name) {
  const raw = String(req.headers.cookie || "");
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}
function isDocsUnlocked(req) {
  const token = readCookie(req, DOCS_COOKIE);
  const [exp, sig] = token.split(".");
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return safeEqual(sig, signDocsToken(exp));
}
function docsCookie(req, value, maxAgeSec) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
  return (
    `${DOCS_COOKIE}=${encodeURIComponent(value)}; Path=/docs/bot-users; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` +
    (secure ? "; Secure" : "")
  );
}
function noStore(res) {
  res.set({
    "Cache-Control": "no-store, max-age=0",
    "X-Robots-Tag": "noindex, nofollow",
  });
}

const GATE_HTML = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>Docs Terkunci - XS-Pedia</title>
<link rel="icon" type="image/png" href="/media/logo.png">
<link href="https://fonts.googleapis.com/css2?family=Bangers&family=Manrope:wght@400;700;800&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:18px;background:#fdf8e7;background-image:radial-gradient(rgba(17,17,17,.15) 1.3px,transparent 1.3px);background-size:16px 16px;font-family:'Manrope',sans-serif;color:#111}
.card{width:100%;max-width:380px;background:#fff;border:3px solid #111;border-radius:16px;box-shadow:6px 6px 0 #111;overflow:hidden}
.head{background:#ffd426;border-bottom:3px solid #111;padding:14px 18px}
.head h1{margin:0;font-family:'Bangers',sans-serif;letter-spacing:1.2px;font-size:1.5rem;text-transform:uppercase}
.body{padding:18px}
p{margin:0 0 14px;font-size:.92rem;line-height:1.5}
input{width:100%;padding:11px 12px;font:inherit;font-size:1rem;border:3px solid #111;border-radius:10px;outline:none}
input:focus{box-shadow:3px 3px 0 #22c55e}
button{margin-top:12px;width:100%;padding:11px;font:inherit;font-weight:800;font-size:1rem;background:#22c55e;color:#111;border:3px solid #111;border-radius:10px;box-shadow:3px 3px 0 #111;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
.err{min-height:1.3em;margin-top:10px;font-size:.86rem;font-weight:700;color:#dc2626}
</style>
</head>
<body>
<main class="card">
  <div class="head"><h1>🔒 Docs Terkunci</h1></div>
  <form class="body" id="f" autocomplete="off">
    <p>Dokumentasi ini hanya untuk admin. Masukkan password untuk membukanya.</p>
    <input type="password" id="pw" placeholder="Password docs" autofocus required>
    <button type="submit" id="btn">Buka Docs</button>
    <div class="err" id="err" role="alert"></div>
  </form>
</main>
<script>
document.getElementById('f').addEventListener('submit', async function(e){
  e.preventDefault();
  var btn = document.getElementById('btn'), err = document.getElementById('err');
  err.textContent = ''; btn.disabled = true;
  try {
    var r = await fetch('/docs/bot-users/unlock', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({password: document.getElementById('pw').value})
    });
    var j = await r.json().catch(function(){return {};});
    if (r.ok && j.success) { location.reload(); return; }
    err.textContent = j.message || 'Password salah';
  } catch (x) { err.textContent = 'Gagal terhubung ke server'; }
  btn.disabled = false;
});
</script>
</body>
</html>`;

const unlockLimiter = makeLimiter(5, 10 * 60 * 1000);

docs.get("/", (req, res) => {
  noStore(res);
  if (!isDocsUnlocked(req)) return res.status(401).type("html").send(GATE_HTML);
  fs.readFile(DOCS_FILE, "utf8", (err, html) => {
    if (err) {
      console.error("[bot-docs] gagal membaca file docs:", err.message);
      return res.status(500).send("Docs tidak dapat dimuat");
    }
    res.type("html").send(html);
  });
});

docs.post("/unlock", (req, res) => {
  noStore(res);
  const ip = clientIp(req);
  const wait = unlockLimiter.blocked(ip);
  if (wait) {
    res.set("Retry-After", String(wait));
    return res.status(429).json({
      success: false,
      message: `Terlalu banyak percobaan. Coba lagi dalam ${Math.ceil(wait / 60)} menit.`,
    });
  }
  if (!safeEqual(req.body?.password, docsPassword())) {
    unlockLimiter.fail(ip);
    return res.status(401).json({ success: false, message: "Password salah" });
  }
  unlockLimiter.clear(ip);
  const exp = Date.now() + DOCS_TTL_MS;
  res.set("Set-Cookie", docsCookie(req, `${exp}.${signDocsToken(exp)}`, Math.floor(DOCS_TTL_MS / 1000)));
  return res.json({ success: true });
});

docs.get("/lock", (req, res) => {
  noStore(res);
  res.set("Set-Cookie", docsCookie(req, "", 0));
  return res.redirect("/docs/bot-users");
});

module.exports = { api, docs };
