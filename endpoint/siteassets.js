// Logo & banner website. Gambar diunggah lewat halaman admin (/admin/tampilan)
// lalu disimpan di MongoDB (collection site_assets), jadi TIDAK ada lagi file
// gambar di folder media/ dan ukuran zip proyek tetap kecil.
//
// Aturan: 1 logo, banner minimal 1 dan maksimal 5.
const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");

const MIN_BANNER = 1;
const MAX_BANNER = 5;
const MAX_BYTES = 2 * 1024 * 1024; // 2 MB per gambar (klien sudah mengecilkan otomatis)

const siteAssetSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["logo", "banner"], required: true, index: true },
    order: { type: Number, default: 0 },
    data: { type: Buffer, required: true },
    mime: { type: String, required: true },
    size: { type: Number, default: 0 },
    name: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: "site_assets" }
);
const SiteAsset = mongoose.models.SiteAsset || mongoose.model("SiteAsset", siteAssetSchema);

// Logo bawaan (SVG) dipakai selama admin belum mengunggah logo.
const FALLBACK_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#2563eb"/><text x="64" y="82" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-weight="800" font-size="52" fill="#facc15">XS</text></svg>`;

function detectMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function requireAdminJson(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ success: false, message: "Sesi habis, silakan login ulang." });
  }
  if (req.session.role !== "admin") {
    return res.status(403).json({ success: false, message: "Khusus admin." });
  }
  next();
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1 } });
function oneFile(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE"
        ? "Ukuran gambar maksimal 2 MB."
        : "Upload gagal: " + err.message;
      return res.status(400).json({ success: false, message: msg });
    }
    next();
  });
}

function readImage(req) {
  const f = req.file;
  if (!f || !f.buffer || !f.buffer.length) return { error: "Pilih gambar terlebih dahulu." };
  const mime = detectMime(f.buffer);
  if (!mime) return { error: "File harus gambar PNG, JPG, atau WEBP." };
  return { buf: f.buffer, mime, name: String(f.originalname || "").slice(0, 120) };
}

const v = (d) => new Date(d || Date.now()).getTime();

async function buildConfig() {
  const [logo, banners] = await Promise.all([
    SiteAsset.findOne({ kind: "logo" }).select("-data").lean(),
    SiteAsset.find({ kind: "banner" }).select("-data").sort({ order: 1, createdAt: 1 }).lean(),
  ]);
  return {
    logo: { custom: !!logo, url: "/site/logo?v=" + (logo ? v(logo.updatedAt) : 0), size: logo ? logo.size : 0, mime: logo ? logo.mime : null },
    banners: banners.map((b) => ({
      id: String(b._id),
      url: `/site/banner/${b._id}?v=${v(b.updatedAt)}`,
      size: b.size,
      mime: b.mime,
      name: b.name,
    })),
    limits: { min: MIN_BANNER, max: MAX_BANNER },
  };
}

// Dengan .lean(), field Buffer kembali sebagai objek BSON Binary (bukan Buffer),
// jadi harus diubah dulu ke Buffer agar yang terkirim benar-benar byte gambar.
function toBuffer(d) {
  if (Buffer.isBuffer(d)) return d;
  if (d && d.buffer) return Buffer.from(d.buffer);
  return Buffer.from(d || []);
}

function sendImage(res, doc) {
  const buf = toBuffer(doc.data);
  if (!buf.length) return res.status(404).end();
  res.set("Content-Type", doc.mime);
  res.set("Content-Length", String(buf.length));
  res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=600");
  res.set("X-Content-Type-Options", "nosniff");
  return res.end(buf);
}

const router = express.Router();

// ---------- PUBLIK ----------
router.get("/api/site/config", async (req, res) => {
  res.set("Cache-Control", "no-cache");
  try {
    res.json({ success: true, ...(await buildConfig()) });
  } catch (e) {
    console.error("[site] config:", e?.message || e);
    res.json({ success: true, logo: { custom: false, url: "/site/logo" }, banners: [], limits: { min: MIN_BANNER, max: MAX_BANNER } });
  }
});

router.get("/site/logo", async (req, res) => {
  try {
    const doc = await SiteAsset.findOne({ kind: "logo" }).lean();
    if (doc) return sendImage(res, doc);
  } catch (e) {
    console.error("[site] logo:", e?.message || e);
  }
  res.set("Content-Type", "image/svg+xml");
  res.set("Cache-Control", "public, max-age=60");
  res.send(FALLBACK_LOGO);
});

// Banner pertama (dipakai ilustrasi di halaman login/daftar)
router.get("/site/banner", async (req, res) => {
  try {
    const doc = await SiteAsset.findOne({ kind: "banner" }).sort({ order: 1, createdAt: 1 }).lean();
    if (doc) return sendImage(res, doc);
  } catch (e) {
    console.error("[site] banner:", e?.message || e);
  }
  res.status(404).end();
});

router.get("/site/banner/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).end();
    const doc = await SiteAsset.findOne({ _id: req.params.id, kind: "banner" }).lean();
    if (!doc) return res.status(404).end();
    return sendImage(res, doc);
  } catch (e) {
    res.status(500).end();
  }
});

// ---------- ADMIN ----------
router.get("/api/site/admin", requireAdminJson, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    res.json({ success: true, ...(await buildConfig()) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal memuat data tampilan." });
  }
});

// Ganti / unggah logo
router.post("/api/site/admin/logo", requireAdminJson, oneFile, async (req, res) => {
  try {
    const img = readImage(req);
    if (img.error) return res.status(400).json({ success: false, message: img.error });
    await SiteAsset.findOneAndUpdate(
      { kind: "logo" },
      { $set: { data: img.buf, mime: img.mime, size: img.buf.length, name: img.name, updatedAt: new Date() }, $setOnInsert: { kind: "logo", createdAt: new Date() } },
      { upsert: true, new: true }
    );
    res.json({ success: true, message: "Logo berhasil disimpan.", ...(await buildConfig()) });
  } catch (e) {
    console.error("[site] simpan logo:", e);
    res.status(500).json({ success: false, message: "Gagal menyimpan logo." });
  }
});

// Kembalikan logo ke bawaan
router.delete("/api/site/admin/logo", requireAdminJson, async (req, res) => {
  try {
    await SiteAsset.deleteMany({ kind: "logo" });
    res.json({ success: true, message: "Logo dikembalikan ke bawaan.", ...(await buildConfig()) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal menghapus logo." });
  }
});

// Tambah banner (maks 5)
router.post("/api/site/admin/banners", requireAdminJson, oneFile, async (req, res) => {
  try {
    const img = readImage(req);
    if (img.error) return res.status(400).json({ success: false, message: img.error });
    const count = await SiteAsset.countDocuments({ kind: "banner" });
    if (count >= MAX_BANNER) {
      return res.status(400).json({ success: false, message: `Banner maksimal ${MAX_BANNER}. Hapus atau ganti salah satu dulu.` });
    }
    const last = await SiteAsset.findOne({ kind: "banner" }).sort({ order: -1 }).select("order").lean();
    await SiteAsset.create({
      kind: "banner",
      order: last ? (last.order || 0) + 1 : 0,
      data: img.buf, mime: img.mime, size: img.buf.length, name: img.name,
    });
    res.json({ success: true, message: "Banner ditambahkan.", ...(await buildConfig()) });
  } catch (e) {
    console.error("[site] tambah banner:", e);
    res.status(500).json({ success: false, message: "Gagal menambah banner." });
  }
});

// Ganti gambar banner di posisinya
router.put("/api/site/admin/banners/:id", requireAdminJson, oneFile, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: "Banner tidak ditemukan." });
    const img = readImage(req);
    if (img.error) return res.status(400).json({ success: false, message: img.error });
    const r = await SiteAsset.updateOne(
      { _id: req.params.id, kind: "banner" },
      { $set: { data: img.buf, mime: img.mime, size: img.buf.length, name: img.name, updatedAt: new Date() } }
    );
    if (!r.matchedCount) return res.status(404).json({ success: false, message: "Banner tidak ditemukan." });
    res.json({ success: true, message: "Banner diganti.", ...(await buildConfig()) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal mengganti banner." });
  }
});

// Urutan banner: body { ids: [id1, id2, ...] }
router.post("/api/site/admin/banners/reorder", requireAdminJson, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    if (!ids.length || !ids.every((x) => mongoose.isValidObjectId(x))) {
      return res.status(400).json({ success: false, message: "Urutan tidak valid." });
    }
    await Promise.all(ids.map((id, i) => SiteAsset.updateOne({ _id: id, kind: "banner" }, { $set: { order: i } })));
    res.json({ success: true, message: "Urutan banner disimpan.", ...(await buildConfig()) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal menyimpan urutan." });
  }
});

// Hapus banner (sisakan minimal 1)
router.delete("/api/site/admin/banners/:id", requireAdminJson, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: "Banner tidak ditemukan." });
    const count = await SiteAsset.countDocuments({ kind: "banner" });
    if (count <= MIN_BANNER) {
      return res.status(400).json({ success: false, message: `Banner minimal ${MIN_BANNER}. Gunakan "Ganti" untuk menukar gambarnya.` });
    }
    const r = await SiteAsset.deleteOne({ _id: req.params.id, kind: "banner" });
    if (!r.deletedCount) return res.status(404).json({ success: false, message: "Banner tidak ditemukan." });
    res.json({ success: true, message: "Banner dihapus.", ...(await buildConfig()) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Gagal menghapus banner." });
  }
});

module.exports = { router, SiteAsset, MIN_BANNER, MAX_BANNER };
