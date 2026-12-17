// ============================================================
//  DEPOSIT SALDO QRIS  —  satu-satunya metode top up saldo
//  Provider: XS-PEDIA Pay (lihat ./dipay.js). Saldo masuk ke Saldo QRIS.
//  Di-mount di index.js sebagai:  app.use("/api/deposit", require("./deposit"));
// ============================================================
const express = require("express");
const axios = require("axios");
const { composeQrisBuffer } = require("./qrisbg");
const { createDipayInvoice, getDipayInvoiceStatus, cancelDipayInvoice, getDipayApiKey, normalizeDipayStatus } = require("./dipay");
const { getPaymentSettings, calcDepositFee } = require("./settings");
const router = express.Router();
const {
  requireLogin,
  User,
  tambahHistoryDeposit,
  editHistoryDeposit,
} = require("../index.js");

async function getPaymentFees() {
  return getPaymentSettings();
}


// ================= METODE DEPOSIT (QRIS) =================
router.post("/metode", requireLogin, async (req, res) => {
  try {
    const fullUrl = `${req.protocol}://${req.get("host")}`;
    const reseller = (req.session.role || "user") === "reseller";
    const fees = await getPaymentFees();
    const aktif = !!getDipayApiKey();
    return res.status(200).json({
      success: true,
      message: "Metode deposit QRIS",
      metode: [
        {
          metode: "qris2",
          type: "qris",
          name: "QRIS",
          min: 200,
          max: 5000000,
          fee: reseller ? fees.qris2_fee_flat_reseller : fees.qris2_fee_flat_user,
          fee_persen: reseller ? fees.qris2_fee_reseller : fees.qris2_fee_user,
          status: aktif ? "aktif" : "nonaktif",
          img_url: `${fullUrl}/media/metode/qrisfast.png`,
        },
      ],
    });
  } catch (error) {
    console.error("Error deposit/metode:", error);
    return res.status(500).json({ success: false, message: "Gagal mengambil metode." });
  }
});

// Membuat invoice QRIS untuk top up Saldo QRIS dan memantau pembayarannya.
// Dipakai oleh route deposit dan oleh API order (saat saldo tidak cukup).
async function startQrisDeposit(user, parsedNominal, baseUrl) {
  if (!getDipayApiKey()) throw new Error("DIPAY_API_KEY belum dikonfigurasi di server.");
  const fees = await getPaymentFees();
  const role = user.role || "user";
  const { pct: feePct, fee: adminFee } = calcDepositFee(fees, "qris2", role, parsedNominal);
  const localRef = `XS2-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  const invoice = await createDipayInvoice({
    amount: parsedNominal + adminFee,
    ref: localRef,
    note: "Deposit saldo XS-Pedia",
    feeBy: "merchant",
    qrisType: "qris",
  });
  const localId = `DP-${invoice.id}`;
  // URL gambar QR di domain sendiri (publik, PNG) -> kompatibel dengan tombol download di halaman deposit.
  const qrPublicUrl = `${baseUrl}/api/deposit/qr/${encodeURIComponent(localId)}.png`;
  const expiresAt = invoice.expiresAt ? new Date(invoice.expiresAt) : new Date(Date.now() + 10 * 60 * 1000);
  const history = {
    id: localId, trx_id: localId, reff_id: localRef,
    provider: "dipay", provider_id: invoice.id, provider_reference_id: invoice.ref || localRef,
    nominal: parsedNominal, fee: adminFee, fee_admin: adminFee, fee_persen: feePct,
    fee_provider: invoice.fee, kode_unik: invoice.uniqueCode, tambahan: invoice.uniqueCode,
    total_amount: invoice.total, get_balance: parsedNominal, provider_amount: invoice.total,
    provider_net: invoice.net, provider_status: invoice.status, qris_string: invoice.qrisString,
    metode: "QRIS 2", wallet: "qris2", status: "pending",
    qr_image: qrPublicUrl, pay_url: invoice.payUrl || null,
    expires_in_ms: Math.max(0, expiresAt.getTime() - Date.now()), provider_expires_at: expiresAt,
    created_at: new Date(),
  };
  await tambahHistoryDeposit(user._id, history);

  const timer = setInterval(async () => {
    try {
      const latest = await User.findOne({ _id: user._id, "historyDeposit.id": localId }, { "historyDeposit.$": 1 });
      const item = latest?.historyDeposit?.[0];
      if (!item || !["pending", "processing"].includes(String(item.status).toLowerCase())) return clearInterval(timer);
      const statusData = await getDipayInvoiceStatus(invoice.id);
      const status = normalizeDipayStatus(statusData.status);
      if (status === "success") {
        const upd = await User.updateOne(
          { _id: user._id, historyDeposit: { $elemMatch: { id: localId, status: { $in: ["pending", "processing"] } } } },
          { $set: { "historyDeposit.$.status": "success", "historyDeposit.$.provider_status": status, "historyDeposit.$.provider_time": statusData.paid_at || new Date() }, $inc: { saldo: Number(item.get_balance) || 0, saldoQris2: Number(item.get_balance) || 0 } }
        );
        if (upd.modifiedCount) console.log(`[Dipay] Deposit QRIS 2 sukses: ${localId}`);
        clearInterval(timer);
      } else if (["failed", "expired", "cancelled"].includes(status)) {
        await User.updateOne({ _id: user._id, "historyDeposit.id": localId }, { $set: { "historyDeposit.$.status": status, "historyDeposit.$.provider_status": status } });
        clearInterval(timer);
      }
    } catch (e) { console.error("[Dipay] polling deposit:", e.message); }
  }, 10000);
  setTimeout(() => clearInterval(timer), 16 * 60 * 1000);

  return { history, expiresAt, localId, invoice };
}

// ================= BUAT TRANSAKSI DEPOSIT QRIS =================
router.post("/create", requireLogin, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    const { nominal } = req.body;
    const parsedNominal = parseInt(nominal, 10);

    if (!user) {
      return res.status(401).json({ success: false, message: "Sesi tidak valid." });
    }

    const minimumDeposit = 200;
    if (!nominal || !Number.isFinite(parsedNominal) || parsedNominal < minimumDeposit) {
      return res.status(400).json({
        success: false,
        message: `Minimal deposit QRIS Rp${minimumDeposit.toLocaleString("id-ID")}`,
      });
    }

    const metode = "qris2";

    if (metode === "qris2") {
      if (!getDipayApiKey()) return res.status(503).json({ success: false, message: "DIPAY_API_KEY belum dikonfigurasi di server." });
      const baseUrl = `${req.protocol}://${req.get("host")}`;
      const { history, expiresAt, localId, invoice } = await startQrisDeposit(user, parsedNominal, baseUrl);
      return res.status(200).json({ success: true, data: { ...history, trx_id: localId, qr_image: history.qr_image, qr_string: invoice.qrisString, qris_string: invoice.qrisString, expires_at: expiresAt } });
    }

    return res.status(400).json({ success: false, message: "Metode pembayaran tidak dikenal." });

  } catch (err) {
    console.error("Deposit Create Error:", err);
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: err.message
      });
    }
  }
});


// Saldo tersisa pengguna.
router.get("/summary", requireLogin, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId).select("saldo saldoQris2").lean();
    if (!user) return res.status(404).json({ success: false, message: "User tidak ditemukan." });
    return res.json({
      success: true,
      saldo_sisa: Number(user.saldo || 0),
      saldoQris2: Number(user.saldoQris2 || 0),
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: "Gagal mengambil saldo tersisa." });
  }
});


router.post("/status", requireLogin, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Sesi tidak valid."
      });
    }

    const { id } = req.body;

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "ID diperlukan."
      });
    }

    let userWithHistory = await User.findOne(
      { _id: user._id, "historyDeposit.id": id },
      { "historyDeposit.$": 1 }
    );

    if (!userWithHistory?.historyDeposit?.length) {
      return res.status(404).json({
        success: false,
        message: "Data tidak ditemukan."
      });
    }

    let localData = userWithHistory.historyDeposit[0];
    let localStatus = String(localData.status || "pending").toLowerCase();
    const displayTrxId = String(localData.trx_id || localData.reff_id || id);

    // ================= STATUS TERMINAL =================
    if (!["pending", "processing"].includes(localStatus)) {
      const nominal = Number(localData.nominal) || 0;
      const kodeUnik = Number(localData.kode_unik || localData.tambahan) || 0;
      const feeTotal = Number(localData.fee) || 0;
      const totalAmount = Number(localData.total_amount) > 0 ? Number(localData.total_amount) : nominal + feeTotal;

      return res.status(200).json({
        success: true,
        data: {
          id,
          trx_id: displayTrxId,
          reff_id: displayTrxId,
          nominal,
          kode_unik: kodeUnik,
          tambahan: kodeUnik,
          fee: feeTotal,
          fee_admin: Number(localData.fee_admin) || 0,
          fee_provider: Number(localData.fee_provider) || 0,
          total_amount: totalAmount,
          get_balance: Number(localData.get_balance) || nominal,
          status: localStatus,
          metode: localData.metode || "QRIS",
          qr_image: localData.qr_image || null,
          bg_image: localData.bg_image || "https://files.catbox.moe/mbhgwo.png",
          qris_string: localData.qris_string || "",
          created_at: localData.created_at || null,
          expires_at: localData.provider_expires_at || null,
          paid_at: localData.provider_time || null,
          provider_id: localData.provider_id || id,
          provider_reference_id: displayTrxId,
          provider_amount: Number(localData.provider_amount) || totalAmount,
          provider_status: localData.provider_status || null,
          provider_time: localData.provider_time || null
        }
      });
    }

    let providerTrx = null;
    const targetPaymentId = localData.provider_id || id;
    const isDipayLocal =
      String(localData.provider || "").toLowerCase() === "dipay" ||
      /qris\s*2/i.test(String(localData.metode || "")) ||
      String(localData.wallet || "").toLowerCase() === "qris2" ||
      String(id || "").startsWith("DP-");
    providerTrx = await getDipayInvoiceStatus(targetPaymentId);

    if (providerTrx) {
      const rawProviderStatus = String(providerTrx.status || localStatus).toLowerCase();
      const providerStatus = ["berhasil", "paid", "success", "sukses"].includes(rawProviderStatus)
        ? "success"
        : rawProviderStatus;

      const pId = String(providerTrx.id || providerTrx.invoice_id || targetPaymentId);
      const pRef = String(providerTrx.ref || providerTrx.trx_id || providerTrx.reff_id || displayTrxId);

      let pPaidAt = providerTrx.paid_at || providerTrx.settlement_time || providerTrx.updated_at || providerTrx.created_at || null;
      if (typeof pPaidAt === "number") {
        pPaidAt = new Date(pPaidAt).toISOString();
      }

      let pExpiresAt = providerTrx.expired_at || providerTrx.expires_at || providerTrx.expires_at_ms || null;
      if (typeof pExpiresAt === "number") {
        pExpiresAt = new Date(pExpiresAt).toISOString();
      }

      if (providerStatus === "success") {
        const updateResult = await User.updateOne(
          {
            _id: user._id,
            historyDeposit: {
              $elemMatch: {
                id,
                status: { $in: ["pending", "processing"] }
              }
            }
          },
          {
            $set: {
              "historyDeposit.$.status": "success",
              "historyDeposit.$.trx_id": pRef,
              "historyDeposit.$.reff_id": pRef,
              "historyDeposit.$.provider_id": pId,
              "historyDeposit.$.provider_reference_id": pRef,
              "historyDeposit.$.provider_amount": Number(providerTrx.total_bayar || providerTrx.total || providerTrx.amount) || 0,
              "historyDeposit.$.provider_status": rawProviderStatus || "success",
              "historyDeposit.$.provider_time": pPaidAt,
              "historyDeposit.$.provider_expires_at": pExpiresAt
            },
            $inc: {
              // Deposit QRIS masuk ke Saldo QRIS.
              saldo: Number(localData.get_balance) || 0,
              saldoQris2: Number(localData.get_balance) || 0
            }
          }
        );

        if (updateResult.modifiedCount > 0) {
          localStatus = "success";
        }
      } else if (["failed", "expired", "cancel", "cancelled", "gagal", "batal"].includes(providerStatus)) {
        const mappedStatus =
          providerStatus === "gagal"
            ? "failed"
            : providerStatus === "batal" || providerStatus === "cancelled"
            ? "cancelled"
            : providerStatus;

        const updateResult = await User.updateOne(
          {
            _id: user._id,
            historyDeposit: {
              $elemMatch: {
                id,
                status: { $in: ["pending", "processing"] }
              }
            }
          },
          {
            $set: {
              "historyDeposit.$.status": mappedStatus,
              "historyDeposit.$.trx_id": pRef,
              "historyDeposit.$.reff_id": pRef,
              "historyDeposit.$.provider_id": pId,
              "historyDeposit.$.provider_reference_id": pRef,
              "historyDeposit.$.provider_amount": Number(providerTrx.total_bayar || providerTrx.total || providerTrx.amount) || 0,
              "historyDeposit.$.provider_status": rawProviderStatus,
              "historyDeposit.$.provider_time": pPaidAt,
              "historyDeposit.$.provider_expires_at": pExpiresAt
            }
          }
        );

        if (updateResult.modifiedCount > 0) {
          localStatus = mappedStatus;
        }
      }
    }

    const refreshedUser = await User.findOne(
      { _id: user._id, "historyDeposit.id": id },
      { "historyDeposit.$": 1 }
    );

    localData = refreshedUser?.historyDeposit?.[0] || localData;
    localStatus = String(localData.status || localStatus || "pending").toLowerCase();
    const updatedTrxId = String(localData.trx_id || localData.reff_id || displayTrxId);

    const nominal = Number(localData.nominal) || 0;
    const kodeUnik = Number(localData.kode_unik || localData.tambahan) || 0;
    const feeTotal = Number(localData.fee) || 0;
    const totalAmount = Number(localData.total_amount) > 0 ? Number(localData.total_amount) : nominal + kodeUnik + feeTotal;

    return res.status(200).json({
      success: true,
      data: {
        id,
        trx_id: updatedTrxId,
        reff_id: updatedTrxId,
        nominal,
        kode_unik: kodeUnik,
        tambahan: kodeUnik,
        fee: feeTotal,
        fee_admin: Number(localData.fee_admin) || 0,
        fee_provider: Number(localData.fee_provider) || 0,
        total_amount: totalAmount,
        get_balance: Number(localData.get_balance) || nominal,
        status: localStatus,
        metode: localData.metode || "QRIS",
        qr_image: localData.qr_image || null,
        bg_image: localData.bg_image || "https://files.catbox.moe/mbhgwo.png",
        qris_string: localData.qris_string || "",
        created_at: localData.created_at || null,
        expires_at: localData.provider_expires_at || null,
        paid_at: localData.provider_time || null,
        provider_id: localData.provider_id || id,
        provider_reference_id: updatedTrxId,
        provider_amount: Number(localData.provider_amount) || totalAmount,
        provider_status: localData.provider_status || null,
        provider_time: localData.provider_time || null
      }
    });

  } catch (error) {
    console.error("Error Status Check Deposit:", error);
    return res.status(500).json({
      success: false,
      message: "Gagal memuat detail terbaru."
    });
  }
});

// Background QRIS diproxy lewat server sendiri supaya canvas (download) tidak kena CORS.
let _qrisBgCache = null;

router.get("/qris-bg.png", async (req, res) => {
  try {
    if (!_qrisBgCache) {
      const r = await axios.get("https://files.catbox.moe/ix1tqb.png", {
        responseType: "arraybuffer", timeout: 15000, headers: { "User-Agent": "Mozilla/5.0" },
      });
      _qrisBgCache = Buffer.from(r.data);
    }
    res.set({ "Content-Type": "image/png", "Cache-Control": "public, max-age=86400", "Access-Control-Allow-Origin": "*" });
    res.send(_qrisBgCache);
  } catch (e) {
    console.error("[qris-bg] gagal:", e.message);
    res.status(502).end();
  }
});

// ================= GAMBAR QR (PUBLIK) =================
// Dipakai sebagai qr_image deposit QRIS 2. Gambar dibuat dari qris_string yang tersimpan.
router.get("/qr/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").replace(/\.png$/i, "");
    if (!id || id.length > 80) return res.status(404).end();
    const doc = await User.findOne({ "historyDeposit.id": id }, { "historyDeposit.$": 1 }).lean();
    const qris = doc?.historyDeposit?.[0]?.qris_string;
    if (!qris) return res.status(404).end();
    const QRCode = require("qrcode");
    const buf = await QRCode.toBuffer(qris, { type: "png", width: 480, margin: 2, errorCorrectionLevel: "M" });
    res.set({
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    });
    res.send(buf);
  } catch (e) {
    console.error("[qr] gagal:", e.message);
    res.status(500).end();
  }
});

// Versi dengan background (dipakai qr_image di API h2h). Route /qr/:id di atas tetap polos untuk halaman web,
// karena web menempelkan background sendiri di canvas.
router.get("/qr-bg/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").replace(/\.png$/i, "");
    if (!id || id.length > 80) return res.status(404).end();
    const doc = await User.findOne({ "historyDeposit.id": id }, { "historyDeposit.$": 1 }).lean();
    const item = doc?.historyDeposit?.[0];
    if (!item?.qris_string || String(item.status).toLowerCase() !== "pending") return res.status(404).end();
    const buf = await composeQrisBuffer(item.qris_string);
    res.set({ "Content-Type": "image/png", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" });
    res.send(buf);
  } catch (e) {
    console.error("[qr-bg] gagal:", e.message);
    res.status(500).end();
  }
});

// ================= SYNC STATUS DEPOSIT (dipakai web & API) =================
// Cek invoice ke provider. Kalau sudah dibayar, saldo QRIS langsung ditambahkan (sekali saja).
async function syncQrisDeposit(userId, localId) {
  const q = { _id: userId, "historyDeposit.id": localId };
  const doc = await User.findOne(q, { "historyDeposit.$": 1 }).lean();
  const item = doc?.historyDeposit?.[0];
  if (!item) return null;
  if (!["pending", "processing"].includes(String(item.status).toLowerCase())) return item;

  let statusData;
  try {
    statusData = await getDipayInvoiceStatus(item.provider_id || String(localId).replace(/^DP-/, ""));
  } catch (e) {
    return item;
  }
  const status = normalizeDipayStatus(statusData.status);
  if (status === "success") {
    await User.updateOne(
      { _id: userId, historyDeposit: { $elemMatch: { id: localId, status: { $in: ["pending", "processing"] } } } },
      {
        $set: { "historyDeposit.$.status": "success", "historyDeposit.$.provider_status": status, "historyDeposit.$.provider_time": statusData.paid_at || new Date() },
        $inc: { saldo: Number(item.get_balance) || 0, saldoQris2: Number(item.get_balance) || 0 },
      }
    );
  } else if (["failed", "expired", "cancelled"].includes(status)) {
    await User.updateOne(q, { $set: { "historyDeposit.$.status": status, "historyDeposit.$.provider_status": status } });
  }
  const fresh = await User.findOne(q, { "historyDeposit.$": 1 }).lean();
  return fresh?.historyDeposit?.[0] || item;
}

// ================= CANCEL DEPOSIT QRIS (dipakai web & API) =================
// Mengembalikan { status, body } supaya bisa dipakai langsung oleh route.
async function cancelQrisDeposit(userId, id) {
  if (!id) return { status: 400, body: { success: false, message: "ID diperlukan." } };
  const userHistory = await User.findOne({ _id: userId, "historyDeposit.id": id }, { "historyDeposit.$": 1 });
  if (!userHistory || !userHistory.historyDeposit.length) {
    return { status: 404, body: { success: false, message: "Data transaksi tidak ditemukan." } };
  }
  const currentData = userHistory.historyDeposit[0];
  if (currentData.status !== "pending") {
    return { status: 400, body: { success: false, message: `Transaksi tidak bisa dibatalkan karena status sudah ${currentData.status}.` } };
  }
  if (String(currentData.provider || "").toLowerCase() !== "dipay") {
    return { status: 400, body: { success: false, message: "Deposit ini tidak dapat dibatalkan." } };
  }
  const targetPaymentId = currentData.provider_id || id;
  let cancelRes;
  try {
    cancelRes = await cancelDipayInvoice(String(targetPaymentId).replace(/^DP-/, ""));
  } catch (e) {
    return { status: 502, body: { success: false, message: e.message || "Gagal membatalkan deposit." } };
  }
  if (!cancelRes.cancelled) {
    return { status: 409, body: { success: false, message: cancelRes.message || "Deposit ternyata sudah dibayar, tidak bisa dibatalkan." } };
  }
  await editHistoryDeposit(userId, id, "cancelled");
  return { status: 200, body: { success: true, message: "Deposit berhasil dibatalkan.", data: { id, trx_id: id, status: "cancelled" } } };
}

router.post("/cancel", requireLogin, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      return res.status(401).json({ success: false, message: "Sesi tidak valid." });
    }
    const r = await cancelQrisDeposit(user._id, req.body.id);
    return res.status(r.status).json(r.body);
  } catch (error) {
    console.error("Cancel Deposit Error:", error);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan: " + error.message });
  }
});

router.startQrisDeposit = startQrisDeposit;
router.syncQrisDeposit = syncQrisDeposit;
router.cancelQrisDeposit = cancelQrisDeposit;
module.exports = router;
