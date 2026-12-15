// Helper bersama halaman user Aplikasi Premium (list produk, history, popup QRIS)
(function () {
  document.documentElement.setAttribute('data-theme', localStorage.getItem('vp-theme') || 'light');

  const esc = (s) => String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
  const rupiah = (n) => 'Rp' + Number(n || 0).toLocaleString('id-ID');
  const fmtDate = (d) => d ? new Date(d).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-';

  function toast(msg, ms = 3000) {
    const t = document.createElement('div');
    t.className = 'pu-toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  async function api(url, opts = {}) {
    const o = { credentials: 'same-origin', ...opts };
    if (o.body && typeof o.body !== 'string') {
      o.headers = { 'Content-Type': 'application/json', ...(o.headers || {}) };
      o.body = JSON.stringify(o.body);
    }
    const r = await fetch(url, o);
    if (r.redirected && /\/auth\/login/.test(r.url)) { location.href = '/auth/login'; throw new Error('Sesi habis'); }
    try { return await r.json(); } catch (e) { return { success: false, message: 'Respons server tidak valid.' }; }
  }

  const logoHtml = (url, cls = 'pu-logo') => url
    ? `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" onerror="this.outerHTML='<div class=&quot;${cls}&quot;>📦</div>'">`
    : `<div class="${cls}">📦</div>`;

  const STATUS = {
    success: ['Sukses', ''], pending: ['Menunggu bayar', 'wait'], cancelled: ['Dibatalkan', 'bad'],
    expired: ['Kedaluwarsa', 'bad'], failed: ['Gagal', 'bad'],
  };
  const statusBadge = (s) => `<span class="pu-badge ${(STATUS[s] || ['', 'zero'])[1]}">${esc((STATUS[s] || [s])[0])}</span>`;

  function accountsHtml(list) {
    return (list || []).map((a, i) => `
      <div class="pu-acc pu-id-account">
        <div class="pu-acc-head"><span><i class="bi bi-person-badge"></i> AKUN PREMIUM</span><b>#${i + 1}</b></div>
        <div class="pu-acc-field"><small>EMAIL</small><code>${esc(a.email)}</code></div>
        <div class="pu-acc-field"><small>PASSWORD</small><code>${esc(a.password)}</code></div>
        ${a.profil ? `<div class="pu-acc-field"><small>PROFIL</small><code>${esc(a.profil)}</code></div>` : ''}
        ${a.pin ? `<div class="pu-acc-field"><small>PIN</small><code>${esc(a.pin)}</code></div>` : ''}
        ${a.twofa ? `<div class="pu-acc-field"><small>2FA</small><code>${esc(a.twofa)}</code></div>` : ''}
      </div>`).join('');
  }

  function copyAccounts(list) {
    const txt = (list || []).map((a, i) =>
      `Akun #${i + 1}\nEmail: ${a.email}\nPassword: ${a.password}` +
      (a.profil ? `\nProfil: ${a.profil}` : '') + (a.pin ? `\nPIN: ${a.pin}` : '') + (a.twofa ? `\n2FA: ${a.twofa}` : '')
    ).join('\n\n');
    (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(
      () => toast('Detail akun disalin'), () => toast('Gagal menyalin, salin manual saja')
    );
  }

  // ---------- Popup QRIS ----------
  let modal, body, pollTimer = null, tickTimer = null, current = null, onChange = null;

  function ensureModal() {
    if (modal) return;
    modal = document.createElement('div');
    modal.className = 'pu-modal';
    modal.innerHTML = '<div class="pu-sheet"><button class="pu-iconbtn pu-x" id="puX" aria-label="Tutup">✕</button><div id="puBody"></div></div>';
    document.body.appendChild(modal);
    body = modal.querySelector('#puBody');
    modal.querySelector('#puX').addEventListener('click', closeQris);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeQris(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal.classList.contains('open')) closeQris(); });
  }

  function stopTimers() {
    clearInterval(pollTimer); clearInterval(tickTimer); pollTimer = tickTimer = null;
  }

  function closeQris() {
    stopTimers();
    if (modal) modal.classList.remove('open');
    const wasPending = current && current.status === 'pending';
    current = null;
    if (wasPending) toast('Pesanan tetap menunggu pembayaran. Buka lagi QRIS dari History / banner.', 3800);
    if (onChange) onChange();
  }

  function render(o) {
    current = o;
    if (o.status === 'pending') {
      body.innerHTML = `
        <h3>Scan QRIS untuk Bayar</h3>
        <div class="pu-center">
          <img class="pu-qr" src="${esc(o.qrImage)}" alt="QRIS">
          <div class="pu-row total"><span>Total bayar</span><span>${rupiah(o.total)}</span></div>
          <div class="pu-sub">QRIS Otomatis · Pastikan nominal sama persis (termasuk kode unik ${rupiah(o.kodeUnik)} dan biaya admin ${rupiah(o.fee || 0)})</div>
          <div class="pu-sub">Sisa waktu: <span class="pu-timer" id="puTimer">--:--</span></div>
        </div>
        <div class="pu-row" style="margin-top:.7rem"><span>${esc(o.nama)} × ${o.qty}</span><span class="pu-sub">${esc(o.orderId)}</span></div>
        <div class="pu-actions">
          <button class="pu-btn danger" id="puCancel">Cancel</button>
          <button class="pu-btn" id="puCheck">Cek Manual</button>
        </div>
        <div class="pu-sub pu-center" style="margin-top:.6rem">Status dicek otomatis tiap beberapa detik. Menutup jendela ini tidak membatalkan pesanan.</div>`;
      body.querySelector('#puCancel').addEventListener('click', cancelCurrent);
      body.querySelector('#puCheck').addEventListener('click', () => checkCurrent(true));
      startTimers();
      return;
    }

    stopTimers();
    if (o.status === 'success') {
      const paidBy = o.metode === 'saldo' ? 'Saldo QRIS' : 'QRIS Otomatis';
      const paidDate = fmtDate(o.paidAt || o.createdAt);
      body.innerHTML = `
        <section class="pu-success-card">
          <div class="pu-success-topline">
            <div class="pu-success-brand"><span class="pu-brand-mark"><i class="bi bi-lightning-charge-fill"></i></span><span>XS-PEDIA <small>PREMIUM PASS</small></span></div>
            <span class="pu-paid-stamp"><i class="bi bi-check-circle-fill"></i> LUNAS</span>
          </div>
          <div class="pu-success-hero">
            <div class="pu-success-seal"><i class="bi bi-check-lg"></i></div>
            <div><div class="pu-success-kicker">TRANSAKSI BERHASIL</div><h3>Pembayaran diterima!</h3><p>Akses aplikasi premium kamu sudah diproses.</p></div>
          </div>
          <div class="pu-ticket-code"><small>ORDER ID</small><b>${esc(o.orderId)}</b></div>
          <div class="pu-success-details">
            <div><small>APLIKASI</small><b>${esc(o.nama)}</b></div>
            <div><small>JUMLAH</small><b>${Number(o.qty || 0)} akun</b></div>
            <div><small>PEMBAYARAN</small><b>${esc(paidBy)}</b></div>
            <div><small>TANGGAL</small><b>${esc(paidDate)}</b></div>
          </div>
          <div class="pu-success-total"><span>TOTAL DIBAYAR</span><b>${rupiah(o.total || o.subtotal)}</b></div>
          <div class="pu-success-perforation"><span></span><span></span></div>
          <div class="pu-success-foot"><i class="bi bi-shield-check"></i> Simpan detail akun ini dengan aman.</div>
        </section>
        <div class="pu-account-heading"><b><i class="bi bi-key-fill"></i> DETAIL AKUN PREMIUM</b><span>${(o.accounts || []).length} akun</span></div>
        ${accountsHtml(o.accounts)}
        <div class="pu-sub pu-success-note">Detail akun juga dikirim ke email kamu. Kalau belum masuk, cek folder spam atau lihat di History.</div>
        <div class="pu-actions">
          <button class="pu-btn ghost" id="puCopy"><i class="bi bi-copy"></i> Salin akun</button>
          <button class="pu-btn" id="puDone"><i class="bi bi-check2"></i> Selesai</button>
        </div>`;
      body.querySelector('#puCopy').addEventListener('click', () => copyAccounts(o.accounts));
      body.querySelector('#puDone').addEventListener('click', closeQris);
      return;
    }

    const msg = { cancelled: 'Pesanan dibatalkan.', expired: 'Waktu pembayaran habis, pesanan dibatalkan dan stok dikembalikan.', failed: 'Pembayaran gagal.' }[o.status] || ('Status: ' + o.status);
    body.innerHTML = `<h3>${statusBadge(o.status)}</h3><p>${esc(msg)}</p><button class="pu-btn block" id="puDone">Tutup</button>`;
    body.querySelector('#puDone').addEventListener('click', closeQris);
  }

  function startTimers() {
    stopTimers();
    const tick = () => {
      const el = body && body.querySelector('#puTimer');
      if (!el || !current || !current.expiresAt) return;
      const left = Math.max(0, new Date(current.expiresAt).getTime() - Date.now());
      const m = String(Math.floor(left / 60000)).padStart(2, '0');
      const s = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
      el.textContent = `${m}:${s}`;
    };
    tick();
    tickTimer = setInterval(tick, 1000);
    pollTimer = setInterval(() => checkCurrent(false), 5000);
  }

  async function checkCurrent(manual) {
    if (!current) return;
    const id = current.orderId;
    const btn = body.querySelector('#puCheck');
    if (manual && btn) { btn.disabled = true; btn.textContent = 'Mengecek...'; }
    try {
      const r = await api('/api/premium/order/status', { method: 'POST', body: { orderId: id } });
      if (!current || current.orderId !== id) return;
      if (!r.success) { if (manual) toast(r.message || 'Gagal cek status'); return; }
      if (r.data.status === 'pending') { if (manual) toast('Pembayaran belum terdeteksi.'); }
      else render(r.data);
    } catch (e) {
      if (manual) toast('Gagal cek status');
    } finally {
      const b = body && body.querySelector('#puCheck');
      if (b) { b.disabled = false; b.textContent = 'Cek Manual'; }
    }
  }

  async function cancelCurrent() {
    if (!current) return;
    if (!confirm('Batalkan pesanan ini? Jangan batalkan kalau kamu sudah membayar.')) return;
    const btn = body.querySelector('#puCancel');
    if (btn) btn.disabled = true;
    const r = await api('/api/premium/order/cancel', { method: 'POST', body: { orderId: current.orderId } });
    if (r.data) render(r.data);
    else { toast(r.message || 'Gagal membatalkan'); if (btn) btn.disabled = false; }
    if (r.message && r.data && r.data.status === 'success') toast(r.message);
  }

  // order: objek order atau orderId (string). cb dipanggil saat popup ditutup.
  async function openQris(order, cb) {
    ensureModal();
    onChange = cb || null;
    modal.classList.add('open');
    body.innerHTML = '<div class="pu-center" style="padding:2rem"><span class="pu-spin"></span></div>';
    let o = order;
    if (typeof order === 'string') {
      const r = await api('/api/premium/order/detail/' + encodeURIComponent(order));
      if (!r.success) { toast(r.message || 'Order tidak ditemukan'); modal.classList.remove('open'); return; }
      o = r.data;
    }
    render(o);
    if (o.status === 'pending') checkCurrent(false);
  }

  window.PU = { esc, rupiah, fmtDate, toast, api, logoHtml, statusBadge, accountsHtml, copyAccounts, openQris };
})();
