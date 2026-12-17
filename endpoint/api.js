// ============================================================
//  API PREMIUM (h2h)  —  hanya untuk Aplikasi Premium
//  Di-mount di index.js sebagai:  app.use("/h2h", require("./api"));
//  Auth: header "X-APIKEY" atau query "apikey" (validateApiKey dari index.js)
//  Pembayaran: Saldo QRIS (satu-satunya dompet saldo).
// ============================================================
const express = require("express");
const premium = require("./premium");
const deposit = require("./deposit");
const { validateApiKey } = require("../index.js");

const router = express.Router();

function premiumAccountsView(list) {
  return (list || []).map((a) => ({
    email: a.email,
    password: a.password,
    profil: a.profil || null,
    pin: a.pin || null,
    twofa: a.twofa || null,
  }));
}

function baseUrlOf(req) {
  return String(process.env.APP_URL || process.env.BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
}

function premiumOrderView(req, o, extra = {}) {
  return {
    order_id: o.orderId,
    reff_id: o.reffId || null,
    id: o.productId,
    produk: o.nama,
    qty: o.qty,
    harga_satuan: o.hargaSatuan,
    total: o.total,
    status: o.status,
    metode: o.metode || "qris",
    accounts: o.status === "success" ? premiumAccountsView(o.accounts) : [],
    created_at: o.createdAt,
    paid_at: o.paidAt || null,
    ...(o.status === "cancelled" ? { cancelled_at: o.cancelledAt || null } : {}),
    ...(o.metode === "qris" && o.expireMenit ? { expire_menit: o.expireMenit } : {}),
    ...(o.status === "pending" ? { qris_string: o.qrisString || null, qr_image: `${baseUrlOf(req)}/api/premium/qr/${encodeURIComponent(o.orderId)}.png`, qr_image_polos: o.qrImage || null, expires_at: o.expiresAt || null } : {}),
    ...extra,
  };
}

// Profil akun + saldo QRIS
router.get("/profile", validateApiKey, async (req, res) => {
  const user = req.user;
  if (!user) return res.status(404).json({ success: false, message: "User tidak ditemukan" });
  return res.json({
    success: true,
    data: {
      username: user.username,
      fullname: user.fullname,
      email: user.email,
      role: user.role,
      saldo_qris: Number(user.saldoQris2 || 0),
    },
  });
});

// Stok 1: daftar kategori (mis. Streaming, Editing). Pilih kategori lalu panggil /premium/stok?kategori=...
router.get("/premium/kategori", validateApiKey, async (req, res) => {
  try {
    const data = await premium.listKategori();
    return res.status(200).json({ success: true, total: data.length, data });
  } catch (error) {
    console.error("[h2h] premium/kategori:", error);
    return res.status(500).json({ success: false, message: "Gagal mengambil daftar kategori premium." });
  }
});

// Ringkas produk per aplikasi (dikelompokkan dari daftar produk).
function groupAplikasi(list) {
  const map = new Map();
  list.forEach((x) => {
    const key = x.group.toLowerCase();
    if (!map.has(key)) map.set(key, { aplikasi: x.group, total_stok: 0, varian: [] });
    const g = map.get(key);
    g.total_stok += x.stok;
    g.varian.push({ id: x.id, nama: x.nama, harga: x.harga, stok: x.stok, status: x.status });
  });
  return [...map.values()];
}

// Stok 2: aplikasi premium. Tanpa parameter = semua produk (seperti sebelumnya).
// Dengan ?kategori=streaming = hanya aplikasi dari kategori tersebut.
router.get("/premium/stok", validateApiKey, async (req, res) => {
  try {
    const { id, search, kategori } = req.query;
    await premium.expireOldOrders(); // lepas stok dari order QRIS yang sudah lewat batas waktu
    const data = await premium.listStock({ id, search, kategori });
    if (id && !data.length) {
      return res.status(404).json({ success: false, message: "Produk tidak ditemukan." });
    }
    if (kategori && !data.length) {
      return res.status(404).json({ success: false, message: "Kategori tidak ditemukan atau belum ada aplikasi di dalamnya." });
    }
    if (kategori) {
      return res.status(200).json({
        success: true,
        kategori: String(kategori).trim(),
        total: data.length,
        aplikasi: groupAplikasi(data),
        data,
      });
    }
    return res.status(200).json({ success: true, total: data.length, data });
  } catch (error) {
    console.error("[h2h] premium/stok:", error);
    return res.status(500).json({ success: false, message: "Gagal mengambil stok premium." });
  }
});

// Order premium via API. Pilih pembayaran dengan parameter metode:
//   metode=saldo (default) -> potong Saldo QRIS web, langsung sukses.
//   metode=qris            -> buat invoice QRIS otomatis, cek status dengan /premium/order/check.
//                             Opsional expire=<menit> (5-60): batal otomatis setelah N menit.
//                             Bisa dibatalkan kapan saja lewat /premium/order/cancel.
router.get("/premium/order/create", validateApiKey, async (req, res) => {
  try {
    const { id, qty, reff_id } = req.query;
    const metode = String(req.query.metode ?? "saldo").trim().toLowerCase();
    if (!["saldo", "qris"].includes(metode)) {
      return res.status(400).json({ success: false, message: "Parameter 'metode' tidak valid. Gunakan 'saldo' atau 'qris'." });
    }
    const reffId = reff_id ? String(reff_id).trim() : "";
    const jumlah = qty === undefined || qty === "" ? 1 : qty;

    if (metode === "qris") {
      // expire (menit): batas auto-cancel. Kosong = ikut bawaan provider. Minimal 5 menit.
      let expireMenit = null;
      if (req.query.expire !== undefined && req.query.expire !== "") {
        expireMenit = Number(req.query.expire);
        if (!Number.isInteger(expireMenit) || expireMenit < premium.EXPIRE_MIN_MENIT || expireMenit > premium.EXPIRE_MAX_MENIT) {
          return res.status(400).json({
            success: false,
            code: "EXPIRE_TIDAK_VALID",
            message: `Parameter 'expire' (menit) harus bilangan bulat ${premium.EXPIRE_MIN_MENIT} sampai ${premium.EXPIRE_MAX_MENIT}.`,
          });
        }
      }
      await premium.expireOldOrders();
      const made = await premium.createQrisOrder(req.user, { productId: id, qty: jumlah, reffId, source: "api", expireMenit });
      if (!made.ok) {
        return res.status(made.status || 400).json({ success: false, message: made.message, ...(made.stok !== undefined ? { stok: made.stok } : {}) });
      }
      if (made.duplicate) {
        return res.status(200).json({
          success: true, duplicate: true,
          message: "reff_id sudah pernah dipakai. Menampilkan order sebelumnya.",
          data: premiumOrderView(req, made.order),
        });
      }
      return res.status(200).json({
        success: true,
        message: "Order dibuat. Bayar QRIS di bawah, cek status dengan /h2h/premium/order/check, atau batalkan dengan /h2h/premium/order/cancel.",
        data: premiumOrderView(req, made.order),
      });
    }

    const result = await premium.createSaldoOrder(req.user, {
      productId: id,
      qty: jumlah,
      reffId,
      source: "api",
      saldoSource: "qris",
    });

    if (!result.ok && result.code === "SALDO_KURANG") {
      return res.status(400).json({
        success: false,
        code: "SALDO_KURANG",
        message: "Saldo QRIS tidak mencukupi. Kirim ulang dengan metode=qris untuk bayar otomatis via QRIS.",
        total_harga: result.subtotal,
        saldo_qris: result.saldo,
        kurang: result.kurang,
      });
    }
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        message: result.message,
        ...(result.stok !== undefined ? { stok: result.stok } : {}),
      });
    }
    if (result.duplicate) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "reff_id sudah pernah dipakai. Menampilkan order sebelumnya, saldo tidak dipotong lagi.",
        data: premiumOrderView(req, result.order),
      });
    }
    return res.status(200).json({
      success: true,
      message: "Pesanan berhasil. Detail akun juga dikirim ke email Anda.",
      data: premiumOrderView(req, result.order, {
        metode: "saldo",
        sisa_saldo: result.saldo,
        sisa_saldo_qris: Number(result.saldoQris2 || 0),
        email_terkirim: result.email?.userStatus === "sent",
      }),
    });
  } catch (error) {
    console.error("[h2h] premium/order/create:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan internal saat memproses order premium." });
  }
});

router.get("/premium/order/check", validateApiKey, async (req, res) => {
  try {
    const id = String(req.query.id || req.query.order_id || "").trim();
    const reff = String(req.query.reff_id || "").trim();
    if (!id && !reff) {
      return res.status(400).json({ success: false, message: "Parameter 'id' (order_id) atau 'reff_id' harus diisi." });
    }
    const filter = { userId: String(req.user._id) };
    if (id) filter.orderId = id;
    else filter.reffId = reff;

    let order = await premium.PremiumOrder.findOne(filter);
    if (order && order.status === "pending") order = (await premium.syncOrder(order)) || order;
    if (!order) {
      return res.status(404).json({ success: false, message: "Order premium tidak ditemukan di akun Anda." });
    }
    return res.status(200).json({ success: true, data: premiumOrderView(req, order) });
  } catch (error) {
    console.error("[h2h] premium/order/check:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan internal saat memeriksa order premium." });
  }
});

// Batalkan order QRIS yang masih pending kapan saja (tidak perlu menunggu expire).
// Stok langsung dikembalikan dan invoice QRIS di provider ikut dibatalkan.
// Jika pembayaran ternyata sudah masuk, order diproses (status success) dan tidak dibatalkan.
async function orderCancel(req, res) {
  try {
    const id = String(req.query.id || req.query.order_id || req.body?.id || req.body?.order_id || "").trim();
    const reff = String(req.query.reff_id || req.body?.reff_id || "").trim();
    if (!id && !reff) {
      return res.status(400).json({ success: false, message: "Parameter 'id' (order_id) atau 'reff_id' harus diisi." });
    }
    const filter = { userId: String(req.user._id) };
    if (id) filter.orderId = id;
    else filter.reffId = reff;

    const order = await premium.PremiumOrder.findOne(filter);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order premium tidak ditemukan di akun Anda." });
    }
    const r = await premium.cancelPendingOrder(order);
    if (!r.ok) {
      return res.status(r.http).json({
        success: false,
        code: r.code,
        message: r.message,
        ...(r.order ? { data: premiumOrderView(req, r.order) } : {}),
      });
    }
    return res.status(200).json({
      success: true,
      message: "Order berhasil dibatalkan. Stok dikembalikan.",
      data: premiumOrderView(req, r.order),
    });
  } catch (error) {
    console.error("[h2h] premium/order/cancel:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan internal saat membatalkan order premium." });
  }
}

router.all("/premium/order/cancel", validateApiKey, orderCancel);

// ===== DEPOSIT SALDO QRIS VIA API (top up saldo web / dipakai payment gateway) =====
const DEPOSIT_MIN = 200;
const DEPOSIT_MAX = 5000000;

function normDepositId(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  return s.startsWith("DP-") ? s : `DP-${s}`;
}

function depositQrBg(req, id) {
  return `${baseUrlOf(req)}/api/deposit/qr-bg/${encodeURIComponent(id)}.png`;
}

function depositView(req, item) {
  const pending = String(item.status).toLowerCase() === "pending";
  return {
    trx_id: item.id,
    nominal: item.nominal,
    biaya_admin: item.fee_admin || 0,
    total_bayar: item.total_amount,
    status: item.status,
    created_at: item.created_at || null,
    paid_at: item.status === "success" ? item.provider_time || null : null,
    expires_at: item.provider_expires_at || null,
    ...(pending ? { qris_string: item.qris_string || null, qr_image: depositQrBg(req, item.id), qr_image_polos: item.qr_image || null } : {}),
  };
}

// Buat invoice QRIS untuk top up Saldo QRIS. Saldo bertambah otomatis setelah dibayar.
async function depositCreate(req, res) {
  try {
    const nominal = parseInt(req.query.nominal ?? req.body?.nominal, 10);
    if (!Number.isFinite(nominal) || nominal < DEPOSIT_MIN || nominal > DEPOSIT_MAX) {
      return res.status(400).json({
        success: false,
        message: `Nominal harus antara Rp${DEPOSIT_MIN.toLocaleString("id-ID")} sampai Rp${DEPOSIT_MAX.toLocaleString("id-ID")}.`,
      });
    }
    const baseUrl = `${req.protocol}://${req.get("host")}`;
    const { history, expiresAt, localId, invoice } = await deposit.startQrisDeposit(req.user, nominal, baseUrl);
    return res.status(200).json({
      success: true,
      message: "Invoice QRIS dibuat. Saldo QRIS akan bertambah otomatis setelah pembayaran berhasil.",
      data: {
        trx_id: localId,
        nominal,
        biaya_admin: history.fee_admin,
        total_bayar: history.total_amount,
        status: "pending",
        qris_string: invoice.qrisString,
        qr_image: depositQrBg(req, localId),
        qr_image_polos: history.qr_image,
        expires_at: expiresAt,
      },
    });
  } catch (error) {
    console.error("[h2h] deposit/create:", error);
    return res.status(502).json({ success: false, message: error.message || "Gagal membuat deposit QRIS." });
  }
}

router.all("/deposit/create", validateApiKey, depositCreate);

router.get("/deposit/status", validateApiKey, async (req, res) => {
  try {
    const localId = normDepositId(req.query.id || req.query.trx_id);
    if (!localId) return res.status(400).json({ success: false, message: "Parameter 'id' (trx_id deposit) wajib diisi." });
    const item = await deposit.syncQrisDeposit(req.user._id, localId);
    if (!item) return res.status(404).json({ success: false, message: "Deposit tidak ditemukan di akun Anda." });
    return res.status(200).json({ success: true, data: depositView(req, item) });
  } catch (error) {
    console.error("[h2h] deposit/status:", error);
    return res.status(500).json({ success: false, message: "Gagal mengecek status deposit." });
  }
});

async function depositCancel(req, res) {
  try {
    const localId = normDepositId(req.query.id || req.query.trx_id || req.body?.id);
    const r = await deposit.cancelQrisDeposit(req.user._id, localId);
    return res.status(r.status).json(r.body);
  } catch (error) {
    console.error("[h2h] deposit/cancel:", error);
    return res.status(500).json({ success: false, message: "Gagal membatalkan deposit." });
  }
}

router.all("/deposit/cancel", validateApiKey, depositCancel);

module.exports = router;
