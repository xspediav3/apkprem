// Informasi (pop-up saat login) + Notif (lonceng) yang dikelola dari halaman admin /admin/informasi.
// Semua data disimpan di MongoDB, jadi tidak perlu edit notif.json / deploy ulang tiap ganti isi.
// Gambar diunggah ke MongoDB juga (tidak bergantung layanan luar seperti catbox yang sering gagal).
const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { requireAdmin, requireLogin } = require("../index.js");

const router = express.Router(); // publik / user login  -> /api/informasi
const adminRouter = express.Router(); // admin saja        -> /admin/informasi

// ===================== MODEL =====================
const informasiSchema = new mongoose.Schema(
  {
    judul: { type: String, required: true, maxlength: 120 },
    isi: { type: String, default: "", maxlength: 4000 },
    gambar: { type: String, default: "" }, // /api/informasi/img/<id> atau URL https
    tombolLabel: { type: String, default: "", maxlength: 40 },
    tombolUrl: { type: String, default: "", maxlength: 500 },
    aktif: { type: Boolean, default: true },
    mulai: { type: Date, default: null }, // opsional: jadwal tayang
    selesai: { type: Date, default: null },
    urutan: { type: Number, default: 0 },
  },
  { timestamps: true }
);
const Informasi = mongoose.models.Informasi || mongoose.model("Informasi", informasiSchema);

const notifSchema = new mongoose.Schema(
  {
    nid: { type: Number, unique: true, index: true }, // id numerik, kompatibel dengan notif.json lama
    judul: { type: String, required: true, maxlength: 120 },
    pesan: { type: String, default: "", maxlength: 1000 },
    tipe: { type: String, default: "info", enum: ["info", "promo", "maintenance", "success"] },
    url: { type: String, default: "", maxlength: 500 },
    aktif: { type: Boolean, default: true },
    created_at: { type: Date, default: Date.now },
  },
  { collection: "notifs" }
);
const Notif = mongoose.models.Notif || mongoose.model("Notif", notifSchema);

const infoImageSchema = new mongoose.Schema(
  {
    data: Buffer,
    mime: String,
    size: Number,
  },
  { timestamps: true, collection: "infoimages" }
);
const InfoImage = mongoose.models.InfoImage || mongoose.model("InfoImage", infoImageSchema);

const infoMetaSchema = new mongoose.Schema({ key: { type: String, unique: true }, value: mongoose.Schema.Types.Mixed }, { collection: "infometas" });
const InfoMeta = mongoose.models.InfoMeta || mongoose.model("InfoMeta", infoMetaSchema);

// ===================== HELPER =====================
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

// Hanya izinkan link internal (/...) atau http(s). Memblokir javascript: dsb.
function cleanLink(v) {
  const s = str(v, 500);
  if (!s) return "";
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  if (/^https?:\/\//i.test(s)) return s;
  return null; // tidak valid
}

function cleanImage(v) {
  const s = str(v, 500);
  if (!s) return "";
  if (/^\/api\/informasi\/img\/[a-f0-9]{24}$/i.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return s;
  return null;
}

function parseDate(v) {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function bool(v, def) {
  if (v === undefined) return def;
  return v === true || v === "true" || v === 1 || v === "1" || v === "on";
}

const fail = (res, code, message) => res.status(code).json({ success: false, message });

// Seed sekali dari notif.json lama bila koleksi masih kosong (dan admin belum pernah mengelolanya).
async function seedNotifIfNeeded() {
  const seeded = await InfoMeta.findOne({ key: "notifSeeded" }).lean();
  if (seeded) return;
  if ((await Notif.estimatedDocumentCount()) > 0) {
    await InfoMeta.updateOne({ key: "notifSeeded" }, { $set: { value: true } }, { upsert: true });
    return;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "notif.json"), "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
    for (const n of list) {
      const nid = Number(n.id);
      if (!Number.isFinite(nid)) continue;
      await Notif.updateOne(
        { nid },
        {
          $setOnInsert: {
            nid,
            judul: str(n.judul, 120) || "Notifikasi",
            pesan: str(n.pesan, 1000),
            tipe: ["info", "promo", "maintenance", "success"].includes(n.tipe) ? n.tipe : "info",
            url: cleanLink(n.url) || "",
            aktif: true,
            created_at: n.created_at ? new Date(n.created_at) : new Date(),
          },
        },
        { upsert: true }
      );
    }
  } catch (e) {
    console.warn("[informasi] seed notif.json dilewati:", e?.message || e);
  }
  await InfoMeta.updateOne({ key: "notifSeeded" }, { $set: { value: true } }, { upsert: true });
}

async function nextNotifId() {
  const last = await Notif.findOne({}, "nid").sort({ nid: -1 }).lean();
  return (last?.nid || 0) + 1;
}

// ===================== PUBLIK: /api/notif =====================
// Bentuk respons tetap sama seperti versi file notif.json: { success, total, data: [...] }
async function notifHandler(req, res) {
  res.set("Cache-Control", "no-store");
  try {
    await seedNotifIfNeeded();
    const rows = await Notif.find({ aktif: true }).sort({ created_at: -1, nid: -1 }).limit(50).lean();
    const data = rows.map((n) => ({
      id: n.nid,
      judul: n.judul,
      pesan: n.pesan,
      tipe: n.tipe,
      url: n.url || "",
      created_at: new Date(n.created_at).toISOString(),
    }));
    return res.status(200).json({ success: true, total: data.length, data });
  } catch (err) {
    console.error("[informasi] /api/notif dari DB gagal, pakai notif.json:", err?.message || err);
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "notif.json"), "utf8"));
      const data = Array.isArray(raw) ? raw : raw.data || [];
      return res.status(200).json({ success: true, total: data.length, data });
    } catch (e) {
      return fail(res, 500, "Gagal membaca notifikasi.");
    }
  }
}

// ===================== PUBLIK: gambar =====================
router.get("/img/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).end();
    const img = await InfoImage.findById(req.params.id).lean();
    if (!img || !img.data) return res.status(404).end();
    res.set("Content-Type", img.mime || "image/jpeg");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    return res.send(Buffer.from(img.data.buffer ? img.data.buffer : img.data));
  } catch (err) {
    console.error("[informasi] gagal baca gambar:", err?.message || err);
    return res.status(500).end();
  }
});

// ===================== USER LOGIN: popup =====================
// Tampil sekali tiap login (flag session.popupSeen di-reset saat login di index.js).
router.get("/popup", requireLogin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if (req.session.popupSeen) return res.json({ success: true, show: false, items: [] });
    const now = new Date();
    const rows = await Informasi.find({
      aktif: true,
      $and: [
        { $or: [{ mulai: null }, { mulai: { $lte: now } }] },
        { $or: [{ selesai: null }, { selesai: { $gte: now } }] },
      ],
    })
      .sort({ urutan: 1, createdAt: -1 })
      .limit(10)
      .lean();
    const items = rows.map((r) => ({
      id: String(r._id),
      judul: r.judul,
      isi: r.isi,
      gambar: r.gambar,
      tombolLabel: r.tombolLabel,
      tombolUrl: r.tombolUrl,
    }));
    return res.json({ success: true, show: items.length > 0, items });
  } catch (err) {
    console.error("[informasi] gagal ambil popup:", err?.message || err);
    // popup tidak boleh mengganggu user: balas kosong
    return res.json({ success: true, show: false, items: [] });
  }
});

router.post("/popup/seen", requireLogin, (req, res) => {
  req.session.popupSeen = true;
  req.session.save(() => res.json({ success: true }));
});

// ===================== ADMIN =====================
adminRouter.get("/", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "admin", "informasi.html"));
});

adminRouter.get("/data", requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    await seedNotifIfNeeded();
    const [informasi, notif] = await Promise.all([
      Informasi.find({}).sort({ urutan: 1, createdAt: -1 }).lean(),
      Notif.find({}).sort({ created_at: -1, nid: -1 }).lean(),
    ]);
    return res.json({
      success: true,
      informasi: informasi.map((r) => ({ ...r, id: String(r._id) })),
      notif: notif.map((n) => ({ ...n, id: String(n._id) })),
    });
  } catch (err) {
    console.error("[informasi] admin data gagal:", err?.message || err);
    return fail(res, 500, "Gagal memuat data");
  }
});

// ---- upload gambar ----
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });
function detectMime(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.slice(0, 4).toString() === "GIF8") return "image/gif";
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

adminRouter.post(
  "/upload",
  requireAdmin,
  (req, res, next) =>
    upload.single("gambar")(req, res, (err) => {
      if (err) {
        return fail(res, 400, err.code === "LIMIT_FILE_SIZE" ? "Ukuran gambar maksimal 3 MB" : "Upload gagal: " + err.message);
      }
      next();
    }),
  async (req, res) => {
    try {
      if (!req.file) return fail(res, 400, "Pilih gambar terlebih dahulu");
      const mime = detectMime(req.file.buffer); // cek isi file, bukan hanya ekstensi
      if (!mime) return fail(res, 400, "Format harus JPG, PNG, WEBP, atau GIF");
      const doc = await InfoImage.create({ data: req.file.buffer, mime, size: req.file.size });
      return res.json({ success: true, message: "Gambar berhasil diupload", url: `/api/informasi/img/${doc._id}` });
    } catch (err) {
      console.error("[informasi] upload gagal:", err?.message || err);
      return fail(res, 500, "Gagal menyimpan gambar. Coba lagi.");
    }
  }
);

// ---- informasi (popup) ----
function buildInfoPayload(body, partial = false) {
  const out = {};
  const judul = str(body.judul, 120);
  if (!partial || body.judul !== undefined) {
    if (!judul) return { error: "Judul wajib diisi" };
    out.judul = judul;
  }
  if (body.isi !== undefined) out.isi = str(body.isi, 4000);
  if (body.gambar !== undefined) {
    const g = cleanImage(body.gambar);
    if (g === null) return { error: "URL gambar tidak valid" };
    out.gambar = g;
  }
  if (body.tombolLabel !== undefined) out.tombolLabel = str(body.tombolLabel, 40);
  if (body.tombolUrl !== undefined) {
    const l = cleanLink(body.tombolUrl);
    if (l === null) return { error: "Link tombol harus diawali / atau https://" };
    out.tombolUrl = l;
  }
  if (body.aktif !== undefined) out.aktif = bool(body.aktif, true);
  for (const k of ["mulai", "selesai"]) {
    if (body[k] !== undefined) {
      const d = parseDate(body[k]);
      if (d === undefined) return { error: `Tanggal ${k} tidak valid` };
      out[k] = d;
    }
  }
  if (body.urutan !== undefined) out.urutan = Number.isFinite(Number(body.urutan)) ? Math.trunc(Number(body.urutan)) : 0;
  if (out.mulai && out.selesai && out.selesai < out.mulai) return { error: "Tanggal selesai harus setelah tanggal mulai" };
  if (!partial && !out.isi && !out.gambar) return { error: "Isi pesan atau gambar minimal salah satu harus diisi" };
  return { data: out };
}

adminRouter.post("/info", requireAdmin, async (req, res) => {
  try {
    const { data, error } = buildInfoPayload(req.body || {});
    if (error) return fail(res, 400, error);
    const doc = await Informasi.create(data);
    return res.json({ success: true, message: "Informasi disimpan", item: { ...doc.toObject(), id: String(doc._id) } });
  } catch (err) {
    console.error("[informasi] simpan gagal:", err?.message || err);
    return fail(res, 500, "Gagal menyimpan informasi");
  }
});

adminRouter.put("/info/:id", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 400, "ID tidak valid");
    const { data, error } = buildInfoPayload(req.body || {}, true);
    if (error) return fail(res, 400, error);
    const doc = await Informasi.findByIdAndUpdate(req.params.id, { $set: data }, { new: true });
    if (!doc) return fail(res, 404, "Informasi tidak ditemukan");
    return res.json({ success: true, message: "Informasi diperbarui", item: { ...doc.toObject(), id: String(doc._id) } });
  } catch (err) {
    console.error("[informasi] update gagal:", err?.message || err);
    return fail(res, 500, "Gagal memperbarui informasi");
  }
});

adminRouter.delete("/info/:id", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 400, "ID tidak valid");
    const doc = await Informasi.findByIdAndDelete(req.params.id);
    if (!doc) return fail(res, 404, "Informasi tidak ditemukan");
    // hapus file gambar bila tidak dipakai informasi lain
    const m = /^\/api\/informasi\/img\/([a-f0-9]{24})$/i.exec(doc.gambar || "");
    if (m && !(await Informasi.exists({ gambar: doc.gambar }))) await InfoImage.deleteOne({ _id: m[1] });
    return res.json({ success: true, message: "Informasi dihapus" });
  } catch (err) {
    console.error("[informasi] hapus gagal:", err?.message || err);
    return fail(res, 500, "Gagal menghapus informasi");
  }
});

// ---- notif (lonceng) ----
function buildNotifPayload(body, partial = false) {
  const out = {};
  if (!partial || body.judul !== undefined) {
    const judul = str(body.judul, 120);
    if (!judul) return { error: "Judul wajib diisi" };
    out.judul = judul;
  }
  if (body.pesan !== undefined) out.pesan = str(body.pesan, 1000);
  if (body.tipe !== undefined) {
    if (!["info", "promo", "maintenance", "success"].includes(body.tipe)) return { error: "Tipe tidak valid" };
    out.tipe = body.tipe;
  }
  if (body.url !== undefined) {
    const l = cleanLink(body.url);
    if (l === null) return { error: "Link harus diawali / atau https://" };
    out.url = l;
  }
  if (body.aktif !== undefined) out.aktif = bool(body.aktif, true);
  return { data: out };
}

adminRouter.post("/notif", requireAdmin, async (req, res) => {
  try {
    const { data, error } = buildNotifPayload(req.body || {});
    if (error) return fail(res, 400, error);
    await seedNotifIfNeeded();
    // nid unik; ulangi bila dua admin menyimpan bersamaan
    for (let i = 0; i < 5; i++) {
      try {
        const doc = await Notif.create({ ...data, nid: await nextNotifId(), created_at: new Date() });
        return res.json({ success: true, message: "Notif disimpan", item: { ...doc.toObject(), id: String(doc._id) } });
      } catch (e) {
        if (e?.code !== 11000) throw e;
      }
    }
    return fail(res, 500, "Gagal menyimpan notif, coba lagi");
  } catch (err) {
    console.error("[informasi] simpan notif gagal:", err?.message || err);
    return fail(res, 500, "Gagal menyimpan notif");
  }
});

adminRouter.put("/notif/:id", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 400, "ID tidak valid");
    const { data, error } = buildNotifPayload(req.body || {}, true);
    if (error) return fail(res, 400, error);
    const doc = await Notif.findByIdAndUpdate(req.params.id, { $set: data }, { new: true });
    if (!doc) return fail(res, 404, "Notif tidak ditemukan");
    return res.json({ success: true, message: "Notif diperbarui", item: { ...doc.toObject(), id: String(doc._id) } });
  } catch (err) {
    console.error("[informasi] update notif gagal:", err?.message || err);
    return fail(res, 500, "Gagal memperbarui notif");
  }
});

adminRouter.delete("/notif/:id", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 400, "ID tidak valid");
    const doc = await Notif.findByIdAndDelete(req.params.id);
    if (!doc) return fail(res, 404, "Notif tidak ditemukan");
    return res.json({ success: true, message: "Notif dihapus" });
  } catch (err) {
    console.error("[informasi] hapus notif gagal:", err?.message || err);
    return fail(res, 500, "Gagal menghapus notif");
  }
});

module.exports = { router, adminRouter, notifHandler, Informasi, Notif, InfoImage, InfoMeta };
