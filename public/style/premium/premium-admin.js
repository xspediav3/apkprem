// Helper bersama untuk halaman admin Premium
(function () {
  const $ = (id) => document.getElementById(id);

  // sidebar mobile
  document.addEventListener('DOMContentLoaded', () => {
    const overlay = $('modalOverlay');
    const sidebar = $('sidebar');
    const btn = $('sidebarToggleBtn');
    if (!sidebar || !btn) return;
    const toggle = () => { sidebar.classList.toggle('active'); overlay.classList.toggle('active'); };
    btn.addEventListener('click', toggle);
    sidebar.addEventListener('click', (e) => e.stopPropagation());
    overlay.addEventListener('click', () => { if (sidebar.classList.contains('active')) toggle(); });
  });

  window.PA = {
    $,
    rupiah: (n) => 'Rp' + Number(n || 0).toLocaleString('id-ID'),
    esc: (s) => String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtDate: (d) => d ? new Date(d).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-',
    toast(msg, ms = 3200) {
      let box = $('toast-container');
      if (!box) { box = document.createElement('div'); box.id = 'toast-container'; document.body.appendChild(box); }
      const t = document.createElement('div');
      t.className = 'toast-message';
      t.textContent = msg;
      box.appendChild(t);
      requestAnimationFrame(() => t.classList.add('show'));
      setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, ms);
    },
    async api(url, opts = {}) {
      const o = { credentials: 'same-origin', ...opts };
      if (o.body && typeof o.body !== 'string') {
        o.headers = { 'Content-Type': 'application/json', ...(o.headers || {}) };
        o.body = JSON.stringify(o.body);
      }
      const r = await fetch(url, o);
      if (r.redirected && /\/auth\/login/.test(r.url)) { location.href = '/auth/login'; throw new Error('Sesi habis'); }
      let j = null;
      try { j = await r.json(); } catch (e) { j = { success: false, message: 'Respons server tidak valid.' }; }
      return j;
    },
    logo(url) {
      return url
        ? `<img class="pa-logo" src="${PA.esc(url)}" alt="" onerror="this.outerHTML='<div class=&quot;pa-logo ph&quot;>📦</div>'">`
        : '<div class="pa-logo ph">📦</div>';
    },
    sidebar(active) {
      const items = [
        ['/admin/dashboard', 'bi-speedometer2', 'Dashboard'],
        ['/admin/users', 'bi-people-fill', 'Global User'],
        ['/admin/deposit', 'bi-wallet2', 'Global Deposit'],
        ['/admin/premium', 'bi-box-seam-fill', 'Produk Premium'],
        ['/admin/addstok', 'bi-database-fill-add', 'Add Stok'],
        ['/admin/premium-order', 'bi-receipt-cutoff', 'Order Premium'],
        ['/admin/notif-member', 'bi-megaphone-fill', 'Notif Member'],
        ['/admin/informasi', 'bi-newspaper', 'Informasi & Notif'],
      ];
      return `
      <div class="sidebar-brand"><div class="brand-lockup"><div class="brand-badge"><i class="bi bi-lightning-charge-fill"></i></div>
        <div><div class="brand-text">Xs-Pedia</div><span class="brand-sub">Comic Admin HQ</span></div></div></div>
      <ul class="sidebar-nav">
        ${items.map(([h, i, t]) => `<li class="nav-item"><a class="nav-link${h === active ? ' active' : ''}" href="${h}"><i class="bi ${i}"></i> ${t}</a></li>`).join('')}
        <li class="nav-item logout"><a class="nav-link" href="/auth/logout"><i class="bi bi-box-arrow-right"></i> Logout</a></li>
      </ul>`;
    },
  };
})();
