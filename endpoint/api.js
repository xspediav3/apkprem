// ============================================================
//  API PREMIUM (h2h)  —  hanya untuk Aplikasi Premium
//  Di-mount di index.js sebagai:  app.use("/h2h", require("./api"));
//  Auth: header "X-APIKEY" atau query "apikey" (validateApiKey dari index.js)
//  Pembayaran: Saldo QRIS (satu-satunya dompet saldo).
// ============================================================
const express = require("express");
const premium = require("./premium");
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

function premiumOrderView(o, extra = {}) {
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

router.get("/premium/order/create", validateApiKey, async (req, res) => {
  try {
    const { id, qty, reff_id } = req.query;
    // Hanya satu dompet: Saldo QRIS. Parameter "saldo" boleh kosong, "qris", atau "auto".
    const saldo = String(req.query.saldo ?? req.query.wallet ?? "qris").trim().toLowerCase().replace(/[\s_-]/g, "");
    if (!["", "qris", "auto"].includes(saldo)) {
      return res.status(400).json({ success: false, message: "Parameter 'saldo' tidak valid. Gunakan qris." });
    }

    const result = await premium.createSaldoOrder(req.user, {
      productId: id,
      qty: qty === undefined || qty === "" ? 1 : qty,
      reffId: reff_id ? String(reff_id).trim() : "",
      source: "api",
      saldoSource: "qris",
    });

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
        data: premiumOrderView(result.order),
      });
    }

    return res.status(200).json({
      success: true,
      message: "Pesanan berhasil. Detail akun juga dikirim ke email Anda.",
      data: premiumOrderView(result.order, {
        saldo_source: "qris",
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

    const order = await premium.PremiumOrder.findOne(filter);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order premium tidak ditemukan di akun Anda." });
    }
    return res.status(200).json({ success: true, data: premiumOrderView(order) });
  } catch (error) {
    console.error("[h2h] premium/order/check:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan internal saat memeriksa order premium." });
  }
});

module.exports = router;
