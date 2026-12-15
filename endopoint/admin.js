const express = require("express");
const axios = require("axios");
const fetch = require("node-fetch");
const qs = require("qs");
const app = express();
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const router = express.Router();
app.use(express.urlencoded({
  extended: true
}));
app.use(express.json());

const {
  validateApiKey,
  User,
  tambahHistoryDeposit,
  generateReffId,
  editHistoryDeposit,
  tambahHistoryOrder,
  editHistoryOrder,
  requireAdmin,
  sendViaWebhookOrSmtp,
  renderComicEmailCard,
  formatWibTime,
  resolveChibiImageUrl
} = require("../index.js");

// Import model OTP
const { Otp } = require("../index.js");

// Cari user dengan _id (utama) atau username (cadangan)
async function resolveTargetUser(body) {
  const { userId, username } = body || {};
  try {
    if (userId) return await User.findById(userId);
  } catch (e) {
    return null;
  }
  if (username) return await User.findOne({ username });
  return null;
}

// ===== Notifikasi Gmail: akun dinonaktifkan / diaktifkan kembali oleh admin =====
async function sendAccountStatusEmail(user, makeActive) {
  if (!user || !user.email) return "skipped";
  try {
    const nama = user.fullname || user.username || "Pengguna";
    const waktu = formatWibTime(new Date());
    const chibiUrl = resolveChibiImageUrl(user.profileUrl || user.profilePicture || "");
    const subject = makeActive
      ? "Akun XS-Pedia Anda Telah Diaktifkan Kembali"
      : "Akun XS-Pedia Anda Dinonaktifkan";
    const html = renderComicEmailCard({
      badge: makeActive ? "AKUN DIAKTIFKAN" : "AKUN DINONAKTIFKAN",
      title: makeActive ? "Akun Aktif Kembali" : "Akun Dinonaktifkan",
      greeting: `Halo ${nama}!`,
      message: makeActive
        ? "Kabar baik! Akun XS-Pedia Anda telah diaktifkan kembali oleh admin. Sekarang Anda bisa login dan memakai semua layanan seperti biasa."
        : "Akun XS-Pedia Anda dinonaktifkan oleh admin. Anda tidak dapat memakai layanan sampai akun diaktifkan kembali. Silakan hubungi admin atau lakukan aktivasi lewat halaman login jika diperlukan.",
      metaRows: [
        { label: "Username", value: user.username || "-" },
        { label: "Email", value: user.email },
        { label: "Status", value: makeActive ? "Aktif" : "Nonaktif" },
        { label: "Waktu", value: waktu },
      ],
      chibiUrl,
      footerNote: makeActive
        ? "Jika Anda merasa tidak meminta ini, segera ganti password akun Anda."
        : "Jika Anda merasa ini sebuah kesalahan, silakan hubungi admin XS-Pedia.",
      accentColor: makeActive ? "#22c55e" : "#ef4444",
      badgeBg: "#fef08a",
    });
    const text = makeActive
      ? `Akun XS-Pedia Anda (@${user.username}) telah diaktifkan kembali oleh admin.\nWaktu: ${waktu}`
      : `Akun XS-Pedia Anda (@${user.username}) dinonaktifkan oleh admin.\nWaktu: ${waktu}\nHubungi admin jika ini sebuah kesalahan.`;
    await sendViaWebhookOrSmtp({ to: user.email, subject, html, text, chibiUrl });
    return "sent";
  } catch (e) {
    console.error("[admin] gagal kirim email status akun:", e && e.message);
    return "failed";
  }
}

async function applyActiveState(user, makeActive) {
  if (makeActive) {
    await User.updateOne(
      { _id: user._id },
      {
        $set: { isActive: true, lastSeenAt: new Date() },
        $unset: {
          deactivatedAt: "",
          deactivatedReason: "",
          inactiveWarnedAt: "",
          activationOtp: "",
          activationOtpExpired: "",
          activationOtpSentAt: "",
          activationAttempts: "",
        },
      }
    );
  } else {
    await User.updateOne(
      { _id: user._id },
      { $set: { isActive: false, deactivatedAt: new Date(), deactivatedReason: "manual" } }
    );
  }
}

function generateTempPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (const b of crypto.randomBytes(10)) out += chars[b % chars.length];
  return out;
}

// /admin (tanpa path) -> langsung ke dashboard admin, supaya tidak 404
router.get("/", requireAdmin, (req, res) => {
  return res.redirect("/admin/dashboard");
});

  
router.get("/data/users", requireAdmin, async (req, res) => {
  try {
    const users = await User.find({}, "-password -__v");
    res.json(users);
  } catch (err) {
    res.status(500).send("Server Error");
  }
});

// Endpoint untuk toggle verifikasi H2H (aktif/nonaktif)
router.post("/user/toggle-verify", requireAdmin, async (req, res) => {
  const { username } = req.body;
  
  if (!username) {
    return res.status(400).json({
      success: false,
      message: "Username wajib diisi"
    });
  }

  try {
    const user = await User.findOne({ username });
    
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User tidak ditemukan"
      });
    }

    // Toggle status verifikasi
    user.isVerified = !user.isVerified;
    await user.save();

    const status = user.isVerified ? "diaktifkan" : "dinonaktifkan";
    
    return res.status(200).json({
      success: true,
      message: `Verifikasi H2H user ${username} berhasil ${status}`,
      data: {
        username: user.username,
        isVerified: user.isVerified
      }
    });

  } catch (error) {
    console.error("Error toggling verification:", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan server saat mengubah status verifikasi"
    });
  }
});

router.post('/user/update', requireAdmin, async (req, res) => {
  try {
    const { fullname, newUsername, email, nomor, role, saldoQris2 } = req.body;
    const user = await resolveTargetUser(req.body);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    const oldUsername = user.username;
    const finalUsername = String(newUsername || oldUsername || "").trim();
    if (!fullname || !finalUsername || !email || !role) {
      return res.status(400).json({
        success: false,
        message: "Semua field wajib diisi (kecuali nomor telepon)",
      });
    }
    if (finalUsername !== oldUsername) {
      const usernameTaken = await User.findOne({ username: finalUsername, _id: { $ne: user._id } });
      if (usernameTaken) {
        return res.status(400).json({ success: false, message: "Username baru sudah digunakan oleh user lain" });
      }
    }
    if (email !== user.email) {
      const emailTaken = await User.findOne({ email, _id: { $ne: user._id } });
      if (emailTaken) {
        return res.status(400).json({ success: false, message: "Email sudah digunakan oleh user lain" });
      }
    }
    user.fullname = fullname;
    user.username = finalUsername;
    user.email = email;
    user.nomor = nomor || user.nomor;
    user.role = role;
    if (saldoQris2 !== undefined && Number.isFinite(Number(saldoQris2)) && Number(saldoQris2) >= 0) user.saldoQris2 = Number(saldoQris2);
    if (saldoQris2 !== undefined) user.saldo = Number(user.saldoQris2 || 0);
    await user.save();

    return res.status(200).json({
      success: true,
      message: `Data user ${finalUsername} berhasil diperbarui`,
      data: {
        username: user.username,
        fullname: user.fullname,
        email: user.email,
        nomor: user.nomor,
        role: user.role,
        saldoQris2: Number(user.saldoQris2 || 0),
      },
    });
  } catch (error) {
    console.error("Error saat update data user:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan pada server", error: error.message });
  }
});

// Endpoint untuk menghapus user
router.delete("/user/delete", requireAdmin, async (req, res) => {
  try {
    const user = await resolveTargetUser(req.body);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (user.username === "Felix") {
      return res.status(400).json({ success: false, message: "Tidak dapat menghapus admin utama" });
    }
    await User.deleteOne({ _id: user._id });
    return res.status(200).json({
      success: true,
      message: `User ${user.username || user._id} berhasil dihapus dari database`,
    });
  } catch (error) {
    console.error("Error deleting user:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server saat menghapus user" });
  }
});

// Admin: aksi massal (hapus / aktifkan / nonaktifkan) untuk banyak user sekaligus
router.post("/user/bulk", requireAdmin, async (req, res) => {
  try {
    const action = String(req.body.action || "");
    if (!["delete", "activate", "deactivate"].includes(action)) {
      return res.status(400).json({ success: false, message: "Aksi tidak valid." });
    }
    const ids = [...new Set((Array.isArray(req.body.userIds) ? req.body.userIds : []).map(String))].slice(0, 200);
    if (!ids.length) return res.status(400).json({ success: false, message: "Pilih minimal satu user." });

    const users = await User.find({ _id: { $in: ids } });
    const result = { done: 0, skipped: 0, failed: 0, emailSent: 0, emailFailed: 0, details: [] };
    const found = new Set(users.map((u) => String(u._id)));
    ids.filter((i) => !found.has(i)).forEach((i) => { result.failed++; result.details.push({ id: i, ok: false, reason: "User tidak ditemukan" }); });

    const targets = [];
    for (const u of users) {
      if (u.username === "Felix" && action !== "activate") {
        result.skipped++;
        result.details.push({ id: String(u._id), username: u.username, ok: false, reason: "Admin utama dilindungi" });
        continue;
      }
      if (u.role === "admin" && action === "delete") {
        result.skipped++;
        result.details.push({ id: String(u._id), username: u.username, ok: false, reason: "Akun admin tidak dihapus massal" });
        continue;
      }
      targets.push(u);
    }

    if (action === "delete") {
      const del = await User.deleteMany({ _id: { $in: targets.map((u) => u._id) } });
      result.done = del.deletedCount || 0;
    } else {
      const makeActive = action === "activate";
      for (const u of targets) {
        try {
          await applyActiveState(u, makeActive);
          result.done++;
          result.details.push({ id: String(u._id), username: u.username, ok: true });
        } catch (e) {
          result.failed++;
          result.details.push({ id: String(u._id), username: u.username, ok: false, reason: "Gagal update" });
        }
      }
      // Kirim email paralel per 5 user agar tidak lambat
      const okUsers = targets.filter((u) => result.details.some((d) => d.id === String(u._id) && d.ok));
      for (let i = 0; i < okUsers.length; i += 5) {
        const chunk = okUsers.slice(i, i + 5);
        const statuses = await Promise.all(chunk.map((u) => sendAccountStatusEmail(u, makeActive)));
        statuses.forEach((st) => { if (st === "sent") result.emailSent++; else if (st === "failed") result.emailFailed++; });
      }
    }

    const label = { delete: "dihapus", activate: "diaktifkan", deactivate: "dinonaktifkan" }[action];
    let message = `${result.done} user berhasil ${label}.`;
    if (result.skipped) message += ` ${result.skipped} dilewati.`;
    if (result.failed) message += ` ${result.failed} gagal.`;
    if (action !== "delete") message += ` Email terkirim: ${result.emailSent}${result.emailFailed ? `, gagal: ${result.emailFailed}` : ""}.`;
    return res.status(200).json({ success: true, message, data: result });
  } catch (error) {
    console.error("Error bulk user:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server pada aksi massal." });
  }
});

// Admin: aktifkan / nonaktifkan akun secara manual
router.post("/user/toggle-active", requireAdmin, async (req, res) => {
  const makeActive = req.body.active === true || req.body.active === "true";
  try {
    const user = await resolveTargetUser(req.body);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (!makeActive && user.username === "Felix") {
      return res.status(400).json({ success: false, message: "Admin utama tidak bisa dinonaktifkan" });
    }
    await applyActiveState(user, makeActive);
    const emailStatus = await sendAccountStatusEmail(user, makeActive);
    const fresh = await User.findById(user._id).select("isActive lastSeenAt").lean();
    return res.status(200).json({
      success: true,
      message: `Akun @${user.username || user._id} berhasil ${makeActive ? "diaktifkan" : "dinonaktifkan"}` + (emailStatus === "sent" ? " (notifikasi Gmail terkirim)" : emailStatus === "failed" ? " (notifikasi Gmail gagal terkirim)" : ""),
      data: { isActive: fresh.isActive !== false, lastSeenAt: fresh.lastSeenAt || null, emailStatus },
    });
  } catch (error) {
    console.error("Error toggle status akun:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan pada server" });
  }
});

// Admin: reset password jadi password sementara (ditampilkan sekali ke admin)
router.post("/user/reset-password", requireAdmin, async (req, res) => {
  try {
    const user = await resolveTargetUser(req.body);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    const tempPassword = generateTempPassword();
    user.password = await bcrypt.hash(tempPassword, 10);
    user.passwordOtp = undefined;
    user.passwordOtpExpired = undefined;
    user.authVersion = (user.authVersion || 0) + 1; // paksa logout sesi lama
    await user.save();
    return res.status(200).json({
      success: true,
      message: `Password sementara untuk @${user.username} sudah dibuat`,
      data: { username: user.username, tempPassword },
    });
  } catch (error) {
    console.error("Error reset password admin:", error);
    return res.status(500).json({ success: false, message: "Gagal reset password" });
  }
});

// Admin: buat kode aktivasi manual (berlaku 30 menit), tanpa perlu email
router.post("/user/generate-activation-code", requireAdmin, async (req, res) => {
  try {
    const user = await resolveTargetUser(req.body);
    if (!user) {
      return res.status(404).json({ success: false, message: "User tidak ditemukan" });
    }
    if (user.isActive !== false) {
      return res.status(400).json({ success: false, message: "Akun ini masih aktif, kode aktivasi tidak diperlukan" });
    }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          activationOtp: code,
          activationOtpExpired: expiresAt,
          activationOtpSentAt: new Date(),
          activationAttempts: 0,
        },
      }
    );
    return res.status(200).json({
      success: true,
      message: `Kode aktivasi untuk @${user.username} sudah dibuat`,
      data: { activationCode: code, expiresAt },
    });
  } catch (error) {
    console.error("Error generate kode aktivasi:", error);
    return res.status(500).json({ success: false, message: "Gagal membuat kode aktivasi" });
  }
});

router.post("/user/update-balance", requireAdmin, async (req, res) => {
  const { username, newSaldo, newSaldoQris2, newCoin } = req.body;
  if (!username) {
    return res.status(400).json({ success: false, message: "Username wajib diisi." });
  }

  const parseOptionalAmount = (value) => {
    if (value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const saldo2 = parseOptionalAmount(newSaldoQris2);
  const saldoLegacy = parseOptionalAmount(newSaldo);
  const coinValue = parseOptionalAmount(newCoin);
  if (saldo2 === null || saldoLegacy === null || coinValue === null) {
    return res.status(400).json({ success: false, message: "Nilai saldo atau coin tidak valid." });
  }

  try {
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({ success: false, message: `User '${username}' tidak ditemukan.` });
    }

    if (saldo2 !== undefined) {
      user.saldoQris2 = saldo2;
      user.saldo = Number(user.saldoQris2 || 0);
    } else if (saldoLegacy !== undefined) {
      user.saldo = saldoLegacy;
    }
    if (coinValue !== undefined) user.coin = coinValue;

    await user.save();
    console.log(`[ADMIN] Saldo QRIS/Coin user ${user.username} diupdate oleh admin ${req.session.userId}.`);

    return res.status(200).json({
      success: true,
      message: `Saldo QRIS dan coin untuk user '${user.username}' berhasil diperbarui.`,
      data: {
        username: user.username,
        saldo: Number(user.saldo || 0),
        saldoQris2: Number(user.saldoQris2 || 0),
        coin: Number(user.coin || 0),
      },
    });
  } catch (error) {
    console.error("Error saat admin update balance:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan pada server." });
  }
});

router.post("/update-deposit-status", requireAdmin, async (req, res) => {
  const { userId, depositId, newStatus } = req.body;

  if (!userId || !depositId || !newStatus) {
    return res.status(400).json({
      success: false,
      message: "Parameter userId, depositId, dan newStatus wajib diisi.",
    });
  }

  try {
    const result = await editHistoryDeposit(userId, depositId, newStatus);
    
    if (!result) {
        return res.status(404).json({ success: false, message: "User atau transaksi deposit tidak ditemukan." });
    }

    return res.status(200).json({
      success: true,
      message: `Status deposit dengan ID ${depositId} berhasil diubah menjadi ${newStatus}.`,
    });

  } catch (error) {
    console.error("❌ Error saat update status deposit oleh admin:", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server.",
      error: error.message,
    });
  }
});

router.get('/verify-user', requireAdmin, async (req, res) => {
  const { username } = req.query;
  if (!username) {
    return res.status(400).json({
      success: false,
      message: 'Parameter username wajib diisi'
    });
  }
  try {
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User tidak ditemukan'
      });
    }
    if (user.isVerified) {
      return res.status(400).json({
        success: false,
        message: 'User sudah terverifikasi sebelumnya'
      });
    }
    user.isVerified = true;
    await user.save();
    return res.status(200).json({
      success: true,
      message: `User ${username} berhasil diverifikasi`
    });
  } catch (err) {
    console.error('Error saat memverifikasi user:', err);
    return res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan pada server'
    });
  }
});

// Endpoint untuk mendapatkan status OTP saat ini - DIPERBAIKI SESUAI FORMAT DATA
router.get('/user/otp-status', requireAdmin, async (req, res) => {
  try {
    const { username } = req.query;
    
    if (!username) {
      return res.status(400).json({
        success: false,
        message: "Parameter username wajib diisi"
      });
    }

    // Cari user
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User tidak ditemukan"
      });
    }

    // Cek OTP dari field user (format lama)
    if (user.otpCode && user.otpCodeExpired && new Date(user.otpCodeExpired) > new Date()) {
      const waktuSisaMenit = Math.ceil((new Date(user.otpCodeExpired) - new Date()) / (1000 * 60));
      
      return res.status(200).json({
        success: true,
        message: "OTP aktif ditemukan",
        data: {
          hasOtp: true,
          otpCode: user.otpCode,
          expiresAt: user.otpCodeExpired,
          aktifitas: user.aktifitas || "Reset Password",
          waktuSisaMenit: waktuSisaMenit,
          nomor: user.nomor,
          fullname: user.fullname,
          username: user.username
        }
      });
    }

    // Jika tidak ada OTP aktif di field user, coba cari di collection OTP
    try {
      const activeOtp = await Otp.findOne({ 
        nomor: user.nomor,
        expiresAt: { $gt: new Date() },
        used: false
      }).sort({ createdAt: -1 });

      if (activeOtp) {
        const waktuSisaMenit = Math.ceil((new Date(activeOtp.expiresAt) - new Date()) / (1000 * 60));
        
        return res.status(200).json({
          success: true,
          message: "OTP aktif ditemukan",
          data: {
            hasOtp: true,
            otpCode: activeOtp.otpCode,
            expiresAt: activeOtp.expiresAt,
            aktifitas: activeOtp.aktifitas || "Reset Password",
            waktuSisaMenit: waktuSisaMenit,
            nomor: activeOtp.nomor,
            fullname: user.fullname,
            username: user.username
          }
        });
      }
    } catch (otpError) {
      console.log("Collection OTP tidak tersedia, menggunakan data dari field user");
    }

    // Tidak ada OTP aktif
    return res.status(200).json({
      success: true,
      message: "Tidak ada OTP aktif",
      data: {
        hasOtp: false,
        nomor: user.nomor,
        fullname: user.fullname,
        username: user.username
      }
    });

  } catch (error) {
    console.error("❌ Error saat cek status OTP:", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server",
      error: error.message
    });
  }
});

// Endpoint untuk mendapatkan riwayat OTP - DIPERBAIKI
router.get('/user/otp-history', requireAdmin, async (req, res) => {
  try {
    const { username } = req.query;
    
    if (!username) {
      return res.status(400).json({
        success: false,
        message: "Parameter username wajib diisi"
      });
    }

    // Cari user
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User tidak ditemukan"
      });
    }

    const history = [];

    // Tambahkan OTP aktif dari field user ke riwayat
    if (user.otpCode && user.otpCodeExpired) {
      history.push({
        otpCode: user.otpCode,
        aktifitas: user.aktifitas || "Reset Password",
        nomor: user.nomor,
        createdAt: user.otpCodeExpired ? new Date(user.otpCodeExpired.getTime() - 5 * 60 * 1000) : new Date(), // Estimasi waktu dibuat
        expiresAt: user.otpCodeExpired,
        isExpired: new Date() > new Date(user.otpCodeExpired),
        waktuSisaMenit: new Date() <= new Date(user.otpCodeExpired) 
          ? Math.ceil((new Date(user.otpCodeExpired) - new Date()) / (1000 * 60))
          : null
      });
    }

    // Coba tambahkan dari collection OTP
    try {
      const otpHistory = await Otp.find({ 
        nomor: user.nomor 
      })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('otpCode aktifitas nomor createdAt expiresAt used');

      otpHistory.forEach(otp => {
        history.push({
          otpCode: otp.otpCode,
          aktifitas: otp.aktifitas || "Reset Password",
          nomor: otp.nomor,
          createdAt: otp.createdAt,
          expiresAt: otp.expiresAt,
          isExpired: new Date() > new Date(otp.expiresAt),
          waktuSisaMenit: new Date() <= new Date(otp.expiresAt) 
            ? Math.ceil((new Date(otp.expiresAt) - new Date()) / (1000 * 60))
            : null
        });
      });
    } catch (otpError) {
      console.log("Collection OTP tidak tersedia, hanya menggunakan data dari field user");
    }

    // Urutkan berdasarkan createdAt descending
    history.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return res.status(200).json({
      success: true,
      message: "Riwayat OTP berhasil diambil",
      data: history
    });

  } catch (error) {
    console.error("❌ Error saat mengambil riwayat OTP:", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server",
      error: error.message
    });
  }
});

// Endpoint untuk menghapus OTP aktif - DIPERBAIKI
router.delete('/user/clear-otp', requireAdmin, async (req, res) => {
  try {
    const { username } = req.body;
    
    if (!username) {
      return res.status(400).json({
        success: false,
        message: "Parameter username wajib diisi"
      });
    }

    // Cari user
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User tidak ditemukan"
      });
    }

    // Hapus OTP dari field user
    await User.updateOne(
      { username },
      { 
        $unset: { 
          otpCode: "",
          otpCodeExpired: "",
          aktifitas: ""
        } 
      }
    );

    // Juga hapus dari collection OTP jika ada
    try {
      await Otp.updateMany(
        { 
          nomor: user.nomor,
          expiresAt: { $gt: new Date() },
          used: false
        },
        { used: true }
      );
    } catch (otpError) {
      console.log("Collection OTP tidak tersedia, hanya menghapus dari field user");
    }

    return res.status(200).json({
      success: true,
      message: "OTP aktif berhasil dihapus"
    });

  } catch (error) {
    console.error("❌ Error saat menghapus OTP:", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server",
      error: error.message
    });
  }
});

// ================= PENGATURAN BIAYA QRIS & KEUNTUNGAN TOPUP =================
// Semua nilai dalam persen (1.5 = 1,5%). Dipakai otomatis oleh deposit, order premium, dan topup.
const { getPaymentSettings, savePaymentSettings } = require("./settings");

router.get("/payment-fees", requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, data: await getPaymentSettings() });
  } catch (e) {
    console.error("[ADMIN] payment-fees GET:", e);
    res.status(500).json({ success: false, message: "Gagal memuat pengaturan." });
  }
});

router.put("/payment-fees", requireAdmin, async (req, res) => {
  try {
    const saved = await savePaymentSettings(req.body || {});
    if (!Object.keys(saved).length) {
      return res.status(400).json({ success: false, message: "Tidak ada nilai yang disimpan." });
    }
    console.log(`[ADMIN] Pengaturan biaya/keuntungan diperbarui oleh ${req.session.userId}:`, saved);
    res.json({ success: true, message: "Pengaturan berhasil disimpan.", data: await getPaymentSettings() });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message || "Gagal menyimpan pengaturan." });
  }
});

module.exports = router;
