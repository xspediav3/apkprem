// Pengaturan biaya & keuntungan yang disimpan di MongoDB (collection payment_settings)
// dan diatur dari halaman admin. Semua nilai dalam persen (1.5 = 1,5%).
const mongoose = require("mongoose");

const paymentSettingSchema = new mongoose.Schema(
  { key: { type: String, unique: true }, value: mongoose.Schema.Types.Mixed },
  { collection: "payment_settings" }
);
const PaymentSetting =
  mongoose.models.PaymentSetting || mongoose.model("PaymentSetting", paymentSettingSchema);

// key -> nilai default (persen)
const DEFAULTS = {
  qris1_fee_user: () => Number(process.env.FEE_PERCENT_USER || 1.5),
  qris1_fee_reseller: () => Number(process.env.FEE_PERCENT_RESELLER || 0.7),
  qris2_fee_user: () => Number(process.env.QRIS2_FEE_PERCENT_USER || 1.5),
  qris2_fee_reseller: () => Number(process.env.QRIS2_FEE_PERCENT_RESELLER || 0.7),
  // Biaya admin tetap (Rp) ditambahkan di atas biaya persen. Default 0.
  qris1_fee_flat_user: () => Number(process.env.QRIS1_FEE_FLAT_USER || 0),
  qris1_fee_flat_reseller: () => Number(process.env.QRIS1_FEE_FLAT_RESELLER || 0),
  qris2_fee_flat_user: () => Number(process.env.QRIS2_FEE_FLAT_USER || 0),
  qris2_fee_flat_reseller: () => Number(process.env.QRIS2_FEE_FLAT_RESELLER || 0),
  topup_profit_user: () => Number(process.env.TOPUP_PROFIT_PERCENT_USER || 30),
  topup_profit_reseller: () => Number(process.env.TOPUP_PROFIT_PERCENT_RESELLER || 30),
};
const SETTING_KEYS = Object.keys(DEFAULTS);

async function getPaymentSettings() {
  let rows = [];
  try {
    rows = await PaymentSetting.find({ key: { $in: SETTING_KEYS } }).lean();
  } catch (e) {
    console.error("[settings] gagal membaca payment_settings:", e.message);
  }
  const stored = Object.fromEntries(rows.map((r) => [r.key, Number(r.value)]));
  const out = {};
  for (const k of SETTING_KEYS) {
    out[k] = Number.isFinite(stored[k]) && stored[k] >= 0 ? stored[k] : DEFAULTS[k]();
  }
  return out;
}

async function savePaymentSettings(input = {}) {
  const saved = {};
  for (const k of SETTING_KEYS) {
    if (input[k] === undefined || input[k] === null || input[k] === "") continue;
    const n = Number(String(input[k]).replace(",", "."));
    const isFlat = k.includes("_fee_flat_");
    const maxVal = isFlat ? 1000000 : 1000;
    if (!Number.isFinite(n) || n < 0 || n > maxVal) {
      throw new Error(`Nilai ${k} harus angka antara 0 sampai ${maxVal}.`);
    }
    const rounded = isFlat ? Math.round(n) : Math.round(n * 100) / 100;
    await PaymentSetting.updateOne({ key: k }, { $set: { value: rounded } }, { upsert: true });
    saved[k] = rounded;
  }
  return saved;
}

// Biaya admin deposit = persen dari nominal (dibulatkan ke atas) + biaya tetap (Rp).
// Pengaturan per metode (qris1/qris2) dan per role (user/reseller) dari halaman admin.
function calcDepositFee(settings, metode, role, nominal) {
  const m = metode === "qris2" ? "qris2" : "qris1";
  const r = role === "reseller" ? "reseller" : "user";
  const pct = Number(settings[`${m}_fee_${r}`]) || 0;
  const flat = Number(settings[`${m}_fee_flat_${r}`]) || 0;
  return { pct, flat, fee: Math.ceil(Number(nominal) * pct / 100) + Math.round(flat) };
}

// Persen keuntungan topup sesuai role (user / reseller).
async function getTopupProfitPercent(role) {
  const s = await getPaymentSettings();
  return role === "reseller" ? s.topup_profit_reseller : s.topup_profit_user;
}

// Harga jual = harga modal + keuntungan (persen). Dibulatkan ke rupiah.
function applyProfit(rawPrice, percent) {
  const num = parseFloat(String(rawPrice ?? 0).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(num) || num <= 0) return 0;
  const pct = Number.isFinite(Number(percent)) ? Number(percent) : 30;
  return Math.round(num * (1 + pct / 100));
}

module.exports = { calcDepositFee, PaymentSetting, getPaymentSettings, savePaymentSettings, getTopupProfitPercent, applyProfit, SETTING_KEYS };
