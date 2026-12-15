// Integrasi XS-PEDIA Pay (H2H) — https://xspedia.vercel.app/h2h/*
// Tanpa API key & token: cukup panggil endpoint dengan `nominal` (dan `id` untuk status/cancel).
// Nama fungsi export dipertahankan (createDipayInvoice, getDipayInvoiceStatus, dst.)
// supaya file lain (api.js, bacend.js, premium.js) tidak perlu diubah banyak.
const axios = require("axios");
const QRCode = require("qrcode");

const XSPAY_BASE_URL = String(
  process.env.XSPEDIA_PAY_BASE_URL || process.env.DIPAY_BASE_URL || "https://xspedia.vercel.app"
).replace(/\/+$/, "");

// XS-PEDIA Pay tidak memakai API key, jadi selalu dianggap siap.
function getDipayApiKey() {
  return "xspedia-pay";
}

function normalizeDipayStatus(value) {
  const status = String(value || "pending").trim().toLowerCase();
  if (["paid", "success", "successful", "berhasil", "sukses", "settled"].includes(status)) return "success";
  if (["expired", "expire"].includes(status)) return "expired";
  if (["cancel", "cancelled", "canceled", "batal"].includes(status)) return "cancelled";
  if (["failed", "failure", "gagal"].includes(status)) return "failed";
  return status || "pending";
}

function unwrap(body) {
  if (!body || typeof body !== "object") return {};
  return body.data || body.invoice || body.result || body;
}

function errorMessage(raw, response, fallback) {
  return (raw && (raw.message || raw.error)) || `${fallback} (HTTP ${response.status}).`;
}

async function xsGet(path, params, timeout = 20000) {
  return axios.get(`${XSPAY_BASE_URL}${path}`, {
    params,
    timeout,
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
    validateStatus: () => true,
  });
}

function isFail(response, raw) {
  return response.status < 200 || response.status >= 300 || !raw || typeof raw !== "object" || raw.success === false;
}

async function createDipayInvoice({ amount, ref, note } = {}) {
  const numericAmount = Math.round(Number(amount));
  if (!Number.isFinite(numericAmount) || numericAmount < 1) throw new Error("Nominal tagihan tidak valid.");

  const response = await xsGet("/h2h/deposit/create", { nominal: numericAmount });
  const raw = response.data || {};
  if (isFail(response, raw)) throw new Error(errorMessage(raw, response, "XS-PEDIA Pay gagal membuat tagihan"));

  const inv = unwrap(raw);
  const id = String(inv.id || inv.trx_id || "").trim();
  if (!id) throw new Error("Respons XS-PEDIA Pay tidak berisi id deposit.");

  const qrisString = String(inv.qr_string || inv.qris_string || "").trim();
  // Dibuat lokal dari string QRIS -> data URL, supaya <img> & tombol download selalu bisa
  // (tidak kena CORS/tainted canvas). Kalau gagal, pakai URL gambar dari provider.
  let qrImage = "";
  if (qrisString) {
    try { qrImage = await QRCode.toDataURL(qrisString, { width: 480, margin: 2, errorCorrectionLevel: "M" }); } catch (_) {}
  }
  if (!qrImage) qrImage = String(inv.qr_image || "").trim();
  if (!qrImage) throw new Error("Tagihan berhasil dibuat, tetapi qr_image/qr_string tidak tersedia pada respons.");

  return {
    id,
    ref: String(inv.reff_id || ref || ""),
    amount: Number(inv.nominal ?? numericAmount),
    total: Number(inv.nominal ?? numericAmount),
    uniqueCode: 0,
    fee: 0,
    feeBy: "merchant",
    net: Number(inv.nominal ?? numericAmount),
    status: normalizeDipayStatus(inv.status || "pending"),
    note: String(note || ""),
    createdAt: inv.created_at || null,
    expiresAt: inv.expires_at || null,
    paidAt: inv.paid_at || null,
    payUrl: String(inv.pay_url || ""),
    qrImage,
    qrisString,
    raw: inv,
  };
}

async function getDipayInvoiceStatus(id) {
  if (!id) throw new Error("ID tagihan wajib diisi.");
  const response = await xsGet("/h2h/deposit/status", { id: String(id) }, 15000);
  const raw = response.data || {};
  if (isFail(response, raw)) throw new Error(errorMessage(raw, response, "Gagal mengecek status XS-PEDIA Pay"));
  const inv = unwrap(raw);
  return { ...inv, status: normalizeDipayStatus(inv.status) };
}

// Mengembalikan { cancelled, status, data, message }.
// 409 = deposit ternyata sudah dibayar. Status akhir cancelled/expired dianggap berhasil.
async function cancelDipayInvoice(id) {
  if (!id) throw new Error("ID tagihan wajib diisi.");
  const cleanId = String(id).replace(/^DP-/, "");
  let response;
  try {
    response = await xsGet("/h2h/deposit/cancel", { id: cleanId }, 25000);
  } catch (e) {
    throw new Error(`Tidak bisa terhubung ke XS-PEDIA Pay (${e.code || e.message}).`);
  }
  const raw = response.data && typeof response.data === "object" ? response.data : {};
  const inv = unwrap(raw);
  const msg = raw.message || inv.message || "";

  if (response.status === 409) {
    return { cancelled: false, status: "success", data: inv, message: msg || "Deposit sudah dibayar." };
  }
  const remoteStatus = normalizeDipayStatus(inv.status || "");
  if (remoteStatus === "cancelled" || remoteStatus === "expired") {
    return { cancelled: true, status: remoteStatus, data: inv };
  }
  if (isFail(response, raw)) {
    console.error("[xspay] cancel gagal:", response.status, JSON.stringify(response.data).slice(0, 300));
    const code = raw.code ? ` [${raw.code}]` : "";
    throw new Error((msg || `XS-PEDIA Pay menolak pembatalan (HTTP ${response.status})`) + code);
  }
  return { cancelled: true, status: remoteStatus || "cancelled", data: inv };
}

module.exports = {
  getDipayApiKey,
  createDipayInvoice,
  getDipayInvoiceStatus,
  cancelDipayInvoice,
  normalizeDipayStatus,
};
