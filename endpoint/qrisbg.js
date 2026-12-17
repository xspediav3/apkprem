// ============================================================
//  Gambar QRIS dengan background (sama seperti hasil "Download QRIS + Background" di web)
//  Kanvas 1087 x 1536, QR 420px di dalam kotak abu-abu pada background.
//  Dipakai oleh API order premium (qr_image) lewat route publik /api/premium/qr/:orderId.png
// ============================================================
const axios = require("axios");
const QRCode = require("qrcode");

const BG_URL = process.env.QRIS_BG_URL || "https://files.catbox.moe/ix1tqb.png";
const W = 1087;
const H = 1536;
const QR_SIZE = 420;
const QR_X = (W - QR_SIZE) / 2;
const QR_Y = 554 + (527 - QR_SIZE) / 2;

let bgBuffer = null;
let canvasLib = null;

function loadCanvas() {
  if (canvasLib === null) {
    try { canvasLib = require("@napi-rs/canvas"); } catch (_) { canvasLib = false; }
  }
  return canvasLib || null;
}

async function getBackground() {
  if (bgBuffer) return bgBuffer;
  const r = await axios.get(BG_URL, {
    responseType: "arraybuffer",
    timeout: 15000,
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  bgBuffer = Buffer.from(r.data);
  return bgBuffer;
}

// QR polos (tanpa background) sebagai PNG buffer.
function plainQrBuffer(qrisString) {
  return QRCode.toBuffer(qrisString, { type: "png", width: 480, margin: 2, errorCorrectionLevel: "M" });
}

// QR + background sebagai PNG buffer. Jika background/canvas tidak tersedia, kembali ke QR polos.
async function composeQrisBuffer(qrisString) {
  const lib = loadCanvas();
  if (!lib) return plainQrBuffer(qrisString);
  let bg = null;
  try {
    bg = await lib.loadImage(await getBackground());
  } catch (e) {
    console.error("[qrisbg] background gagal dimuat, pakai QR polos:", e.message);
    return plainQrBuffer(qrisString);
  }
  const qr = await lib.loadImage(await QRCode.toBuffer(qrisString, { type: "png", width: 840, margin: 2, errorCorrectionLevel: "M" }));

  const canvas = lib.createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bg, 0, 0, W, H);

  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,.22)";
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 8;
  ctx.fillStyle = "#fff";
  ctx.fillRect(QR_X - 4, QR_Y - 4, QR_SIZE + 8, QR_SIZE + 8);
  ctx.restore();

  ctx.drawImage(qr, QR_X, QR_Y, QR_SIZE, QR_SIZE);
  return canvas.toBuffer("image/png");
}

module.exports = { composeQrisBuffer, plainQrBuffer };
