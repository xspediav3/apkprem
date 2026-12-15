(() => {
      const API_BASE = '/api/deposit';
      const PROFILE_API = '/profile/users';
      const METODE_QRIS = 'qris2';
      const METODE_LABEL = 'QRIS';
      const MIN_DEPOSIT = 200;
      const POLL_INTERVAL_MS = 10000;
      const TERMINAL_STATUSES = ['success', 'cancel', 'cancelled', 'expired', 'failed'];
      const JSON_HEADERS = { 'Content-Type': 'application/json' };
      const LS_PENDING_DEPOSITS = 'pendingDeposits';

      const depositForm = document.getElementById('depositForm');
      const methodsList = document.getElementById('methodsList');
      const nominalInput = document.getElementById('nominalInput');
      const submitBtn = depositForm.querySelector('button[type="submit"]');
      const depositResult = document.getElementById('depositResult');

      const profileBtn = document.getElementById('profileBtn');
      const profilePopup = document.getElementById('profilePopup');
      const profileFullname = document.getElementById('profileFullname');
      const profileUsernamePopup = document.getElementById('profileUsernamePopup');
      const profileSaldo = document.getElementById('profileSaldo');
      const profileCoin = document.getElementById('profileCoin');
      const profileUsername = document.getElementById('profileUsername');

      const pendingBtn = document.getElementById('pendingBtn');
      const pendingPopup = document.getElementById('pendingPopup');
      const pendingListContainer = document.getElementById('pendingListContainer');
      const pendingCountSpan = document.getElementById('pendingCount');

      const depositTimerOverlay = document.getElementById('depositTimerOverlay');
      const closeTimerBtn = document.getElementById('closeTimerBtn');
      const cancelDepositBtn = document.getElementById('cancelDepositBtn');
      const closeDepositBtn = document.getElementById('closeDepositBtn');

      const timerMethodName = document.getElementById('timerMethodName');
      const timerAmount = document.getElementById('timerAmount');
      const timerFee = document.getElementById('timerFee');
      const timerGetBalance = document.getElementById('timerGetBalance');
      const timerCreatedAt = document.getElementById('timerCreatedAt');
      const timerExpiredAt = document.getElementById('timerExpiredAt');
      const timerStatus = document.getElementById('timerStatus');
      const timerCountdown = document.getElementById('timerCountdown');
      const timerQrContainer = document.getElementById('timerQrContainer');

      let methodData = null;
      let selectedMethod = null;
      let profileData = null;
      let saldoQris = 0;
      let depositTimerData = null;
      let countdownInterval = null;

      function createEl(tag, options = {}) {
        const el = document.createElement(tag);
        if (options.classes) el.className = options.classes;
        if (options.attrs) {
          for (const [k, v] of Object.entries(options.attrs)) {
            if (v === false || v === null) continue;
            if (v === true) el.setAttribute(k, '');
            else el.setAttribute(k, v);
          }
        }
        if (options.text) el.textContent = options.text;
        if (options.html) el.innerHTML = options.html;
        return el;
      }

      function formatIDR(num) {
        return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(num);
      }

      function formatDateTime(value) {
        if (!value) return '-';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '-';
        return date.toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      }

      function normalizeStatus(status) {
        return String(status || 'pending').trim().toLowerCase();
      }

      // Server mengirim expires_at (create/status); riwayat memakai provider_expires_at.
      function expiryOf(d) {
        return d ? (d.expires_at || d.expired_at || d.provider_expires_at || null) : null;
      }

      function showStatusMessage(message, type = 'info') {
        depositResult.style.display = 'block';
        depositResult.innerHTML = '';
        const div = createEl('div', { classes: 'status-message' });
        if (type === 'pending') div.classList.add('status-pending');
        else if (type === 'success') div.classList.add('status-success');
        else if (type === 'cancel') div.classList.add('status-cancel');
        else if (type === 'error') div.classList.add('status-error');
        else div.style.color = '#475569';
        div.innerHTML = `<i class="fas fa-info-circle" aria-hidden="true"></i> ${message}`;
        depositResult.appendChild(div);
        depositResult.scrollIntoView({ behavior: 'smooth' });
      }

      function clearStatusMessage() {
        depositResult.style.display = 'none';
        depositResult.innerHTML = '';
      }

      // ================= METODE: hanya QRIS =================
      async function fetchDepositMethod() {
        methodsList.innerHTML = '';
        methodsList.appendChild(createEl('p', { text: 'Memuat metode deposit...', attrs: { style: 'color:#64748b; font-style:italic; text-align:center; marginTop: 12px; userSelect: "none"' } }));
        try {
          const response = await fetch(`${API_BASE}/metode`, { method: 'POST', headers: JSON_HEADERS });
          if (!response.ok) throw new Error('Gagal memuat metode deposit');
          const data = await response.json();
          if (!data.success || !Array.isArray(data.metode)) throw new Error('Data metode deposit tidak valid');
          methodData = data.metode.find(m => m.metode === METODE_QRIS && m.status !== 'nonaktif') || null;
          renderMethod();
        } catch (err) {
          methodsList.innerHTML = '';
          methodsList.appendChild(createEl('p', { text: 'Gagal memuat metode deposit. Silakan coba lagi.', attrs: { style: 'color:#b91c1c; text-align:center; marginTop: 12px; userSelect: "none"' } }));
          methodData = null;
          selectedMethod = null;
          updateSubmitButtonState();
        }
      }

      function renderMethod() {
        methodsList.innerHTML = '';
        if (!methodData) {
          methodsList.appendChild(createEl('p', { text: 'Metode deposit QRIS sedang tidak tersedia.', attrs: { style: 'color:#64748b; font-style:italic; text-align:center; marginTop: 12px; userSelect: "none"' } }));
          selectedMethod = null;
          updateSubmitButtonState();
          return;
        }
        const item = createEl('div', { classes: 'method-item selected', attrs: { role: 'listitem', tabindex: '0', 'aria-label': `Metode deposit ${METODE_LABEL}, biaya ${methodData.fee_persen}% plus Rp ${methodData.fee}` } });
        const img = createEl('img', { classes: 'method-img', attrs: { src: methodData.img_url || 'https://placehold.co/64x64?text=QRIS', alt: `Logo metode pembayaran ${METODE_LABEL}` } });
        item.appendChild(img);
        const info = createEl('div', { classes: 'method-info' });
        info.appendChild(createEl('div', { classes: 'method-name', html: `${METODE_LABEL} <i class="fas fa-check-circle" aria-hidden="true"></i>` }));
        info.appendChild(createEl('div', { classes: 'method-fee', html: `<i class="fas fa-coins" aria-hidden="true"></i> Biaya: ${methodData.fee_persen}% + Rp ${methodData.fee}` }));
        info.appendChild(createEl('div', { classes: 'method-minmax', text: `Min: Rp ${MIN_DEPOSIT} - Max: Rp ${methodData.max}` }));
        item.appendChild(info);
        methodsList.appendChild(item);
        selectedMethod = methodData;
        updateSubmitButtonState();
      }

      function updateSubmitButtonState() {
        const nominalVal = parseInt(nominalInput.value, 10);
        const isNominalValid = !isNaN(nominalVal) && nominalVal >= MIN_DEPOSIT;
        submitBtn.disabled = !(isNominalValid && selectedMethod !== null);
      }

      // ================= SALDO QRIS =================
      async function fetchSummary() {
        try {
          const response = await fetch(`${API_BASE}/summary`, { credentials: 'same-origin' });
          if (!response.ok) return;
          const data = await response.json();
          if (!data.success) return;
          saldoQris = Number(data.saldoQris2) || 0;
          if (profileSaldo) profileSaldo.textContent = formatIDR(saldoQris);
        } catch {}
      }

      depositForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearStatusMessage();
        submitBtn.disabled = true;
        submitBtn.setAttribute('aria-busy', 'true');
        submitBtn.innerHTML = `<i class="fas fa-spinner fa-spin btn-icon" aria-hidden="true"></i> Memproses...`;

        const resetSubmit = () => {
          submitBtn.setAttribute('aria-busy', 'false');
          submitBtn.innerHTML = `<i class="fas fa-paper-plane btn-icon" aria-hidden="true"></i> Buat Permintaan Deposit`;
          updateSubmitButtonState();
        };

        const nominalVal = parseInt(nominalInput.value, 10);
        if (isNaN(nominalVal) || nominalVal < MIN_DEPOSIT) {
          showStatusMessage(`Nominal deposit minimal Rp ${MIN_DEPOSIT}.`, 'error');
          resetSubmit();
          return;
        }
        if (!selectedMethod) {
          showStatusMessage('Metode deposit QRIS belum tersedia.', 'error');
          resetSubmit();
          return;
        }

        try {
          const response = await fetch(`${API_BASE}/create`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ nominal: nominalVal, metode: METODE_QRIS }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || !data.success || !data.data) {
            throw new Error(data?.message || 'Gagal membuat permintaan deposit');
          }
          savePendingDeposit(data.data);
          openDepositTimer(data.data);
          depositForm.reset();
          clearStatusMessage();
        } catch (err) {
          showStatusMessage(err.message || 'Terjadi kesalahan saat membuat deposit.', 'error');
        } finally {
          resetSubmit();
        }
      });

      nominalInput.addEventListener('input', updateSubmitButtonState);

      // ================= PROFIL & POPUP =================
      profileBtn.addEventListener('click', async () => {
        const expanded = profileBtn.getAttribute('aria-expanded') === 'true';
        if (expanded) closeProfilePopup();
        else await openProfilePopup();
      });

      pendingBtn.addEventListener('click', () => {
        const expanded = pendingBtn.getAttribute('aria-expanded') === 'true';
        if (expanded) closePendingPopup();
        else openPendingPopup();
      });

      document.addEventListener('click', (e) => {
        if (!profileBtn.contains(e.target) && !profilePopup.contains(e.target)) closeProfilePopup();
        if (!pendingBtn.contains(e.target) && !pendingPopup.contains(e.target)) closePendingPopup();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          closeProfilePopup();
          closePendingPopup();
          profileBtn.focus();
          pendingBtn.focus();
        }
      });

      async function openProfilePopup() {
        profileBtn.setAttribute('aria-expanded', 'true');
        profilePopup.classList.add('visible');
        profilePopup.focus();

        if (profileData) {
          fillProfileData(profileData);
          return;
        }
        try {
          const response = await fetch(PROFILE_API, { method: 'GET', headers: JSON_HEADERS, credentials: 'same-origin' });
          if (!response.ok) throw new Error('Gagal memuat data profil');
          const data = await response.json();
          if (!data.success || !data.user) throw new Error('Data profil tidak valid');
          profileData = data.user;
          fillProfileData(profileData);
        } catch (err) {
          profileFullname.textContent = '-';
          profileUsernamePopup.textContent = '-';
          profileCoin.textContent = '-';
          profileUsername.textContent = 'User';
          alert('Gagal memuat data profil. Silakan coba lagi.');
          closeProfilePopup();
        }
      }

      function closeProfilePopup() {
        profileBtn.setAttribute('aria-expanded', 'false');
        profilePopup.classList.remove('visible');
      }

      function fillProfileData(user) {
        profileFullname.textContent = user.fullname || '-';
        profileUsernamePopup.textContent = user.username || '-';
        profileSaldo.textContent = formatIDR(saldoQris);
        profileCoin.textContent = (user.coin != null) ? user.coin : '-';
        profileUsername.textContent = user.username || 'User';
        if (user.profileUrl) {
          const img = profileBtn.querySelector('img');
          img.src = user.profileUrl;
          img.alt = `Foto profil ${user.fullname || user.username || 'User'}`;
        }
      }

      function openPendingPopup() {
        pendingBtn.setAttribute('aria-expanded', 'true');
        pendingPopup.classList.add('visible');
        pendingPopup.focus();
        renderPendingDeposits();
      }

      function closePendingPopup() {
        pendingBtn.setAttribute('aria-expanded', 'false');
        pendingPopup.classList.remove('visible');
      }

      // ================= PENDING (localStorage, per browser) =================
      function getPendingDeposits() {
        try {
          return JSON.parse(localStorage.getItem(LS_PENDING_DEPOSITS) || '[]');
        } catch {
          return [];
        }
      }

      function setPendingDeposits(list) {
        try {
          localStorage.setItem(LS_PENDING_DEPOSITS, JSON.stringify(list));
        } catch {}
        updatePendingCount();
      }

      function savePendingDeposit(deposit) {
        const pending = getPendingDeposits().filter(d => d.id !== deposit.id);
        pending.push(deposit);
        setPendingDeposits(pending);
      }

      function removePendingDeposit(id) {
        setPendingDeposits(getPendingDeposits().filter(d => d.id !== id));
      }

      function updatePendingCount() {
        const count = getPendingDeposits().length;
        pendingCountSpan.textContent = count;
        pendingCountSpan.style.display = count === 0 ? 'none' : 'inline-block';
      }

      function renderPendingDeposits() {
        const pending = getPendingDeposits();
        pendingListContainer.innerHTML = '';
        if (pending.length === 0) {
          pendingListContainer.appendChild(createEl('p', { classes: 'empty-message', text: 'Tidak ada deposit pending saat ini.' }));
          return;
        }
        pending.forEach(deposit => {
          const row = createEl('div', { classes: 'deposit-row' });

          const metaContainer = createEl('div', { classes: 'deposit-meta' });
          metaContainer.appendChild(createEl('div', { classes: 'deposit-label', text: `ID: ${deposit.id}` }));
          metaContainer.appendChild(createEl('div', { classes: 'deposit-value', text: `${formatIDR(deposit.nominal)} - ${normalizeStatus(deposit.status).toUpperCase()}` }));
          row.appendChild(metaContainer);

          const buttonContainer = createEl('div', { classes: 'deposit-buttons-container' });

          const btnPayNow = createEl('button', { classes: 'pay-now-btn', text: 'Bayar Sekarang' });
          btnPayNow.title = `Bayar deposit ${deposit.id}`;
          btnPayNow.addEventListener('click', () => {
            closePendingPopup();
            openDepositTimer(deposit);
          });

          const btnCancel = createEl('button', { classes: 'cancel-btn', text: 'Batalkan' });
          btnCancel.title = `Batalkan deposit ${deposit.id}`;
          btnCancel.addEventListener('click', () => cancelDeposit(deposit.id));

          buttonContainer.appendChild(btnPayNow);
          buttonContainer.appendChild(btnCancel);
          row.appendChild(buttonContainer);
          pendingListContainer.appendChild(row);
        });
      }

      // Terapkan status terbaru dari server ke daftar pending dan ke timer yang sedang terbuka.
      function applyStatusUpdate(id, latest) {
        const status = normalizeStatus(latest.status);
        let pending = getPendingDeposits();
        if (TERMINAL_STATUSES.includes(status)) {
          pending = pending.filter(d => d.id !== id);
        } else {
          pending = pending.map(d => (d.id === id ? { ...d, ...latest, status } : d));
        }
        setPendingDeposits(pending);
        renderPendingDeposits();

        if (depositTimerData && depositTimerData.id === id) {
          depositTimerData = { ...depositTimerData, ...latest, status };
          updateDepositTimerUI();
          if (TERMINAL_STATUSES.includes(status)) {
            setTimeout(closeDepositTimer, 3000);
          }
        }
      }

      async function fetchDepositStatus(id) {
        try {
          const response = await fetch(`${API_BASE}/status`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ id }) });
          if (!response.ok) return null;
          const data = await response.json();
          return data.success && data.data ? data.data : null;
        } catch {
          return null;
        }
      }

      async function cancelDeposit(id) {
        if (!id) return;
        if (!confirm(`Batalkan deposit dengan ID ${id}?`)) return;
        try {
          const response = await fetch(`${API_BASE}/cancel`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ id }) });
          const data = await response.json().catch(() => ({ success: false, message: 'Respons server tidak valid.' }));
          if (!response.ok || !data.success) throw new Error(data.message || 'Gagal membatalkan deposit');
          alert('Deposit berhasil dibatalkan');
          removePendingDeposit(id);
          renderPendingDeposits();
          if (depositTimerData && depositTimerData.id === id) closeDepositTimer();
        } catch (err) {
          alert(err.message || 'Terjadi kesalahan saat membatalkan deposit.');
        }
      }

      // ================= TIMER / QR =================
      function openDepositTimer(deposit) {
        depositTimerData = deposit;
        depositTimerOverlay.style.display = 'flex';
        updateDepositTimerUI();
        startCountdown();
      }

      function closeDepositTimer() {
        depositTimerOverlay.style.display = 'none';
        depositTimerData = null;
        stopCountdown();
      }

      function updateDepositTimerUI() {
        if (!depositTimerData) return;
        const d = depositTimerData;
        const status = normalizeStatus(d.status);

        timerMethodName.textContent = METODE_LABEL;
        timerAmount.textContent = formatIDR(d.nominal || 0);
        timerFee.textContent = formatIDR(d.fee || 0);
        timerGetBalance.textContent = formatIDR(d.get_balance || d.nominal || 0);
        timerCreatedAt.textContent = formatDateTime(d.created_at);
        timerExpiredAt.textContent = formatDateTime(expiryOf(d));

        timerStatus.textContent = `Status: ${status.toUpperCase()}`;
        timerStatus.className = 'deposit-timer-status';
        if (['expired', 'cancel', 'cancelled', 'failed'].includes(status)) {
          timerStatus.classList.add('deposit-timer-expired');
        }

        timerQrContainer.innerHTML = '';
        if (d.qr_image) {
          timerQrContainer.appendChild(createEl('img', { attrs: { src: d.qr_image, alt: 'QR Code untuk pembayaran deposit' } }));
        }
      }

      function startCountdown() {
        stopCountdown();
        const expiry = expiryOf(depositTimerData);
        if (!depositTimerData || !expiry) {
          timerCountdown.textContent = '';
          return;
        }
        const expireDate = new Date(expiry);
        function updateCountdown() {
          const diff = expireDate - new Date();
          if (diff <= 0) {
            timerCountdown.textContent = 'Waktu pembayaran telah habis';
            timerStatus.textContent = 'Status: EXPIRED';
            timerStatus.classList.add('deposit-timer-expired');
            stopCountdown();
            if (depositTimerData) refreshDepositStatus(depositTimerData.id);
            return;
          }
          const minutes = Math.floor(diff / 60000);
          const seconds = Math.floor((diff % 60000) / 1000);
          timerCountdown.textContent = `Waktu tersisa: ${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        }
        updateCountdown();
        countdownInterval = setInterval(updateCountdown, 1000);
      }

      function stopCountdown() {
        if (countdownInterval) {
          clearInterval(countdownInterval);
          countdownInterval = null;
        }
      }

      async function refreshDepositStatus(id) {
        const latest = await fetchDepositStatus(id);
        if (latest) applyStatusUpdate(id, latest);
      }

      // Poll hanya deposit pending; server juga mengecek provider tiap 10 detik.
      async function pollDepositStatus() {
        const pending = getPendingDeposits();
        for (const deposit of pending) {
          const latest = await fetchDepositStatus(deposit.id);
          if (!latest) continue;
          if (normalizeStatus(latest.status) !== normalizeStatus(deposit.status)) {
            applyStatusUpdate(deposit.id, latest);
          }
        }
      }

      setInterval(pollDepositStatus, POLL_INTERVAL_MS);

      closeTimerBtn.addEventListener('click', closeDepositTimer);
      closeDepositBtn.addEventListener('click', closeDepositTimer);
      cancelDepositBtn.addEventListener('click', () => {
        if (depositTimerData) cancelDeposit(depositTimerData.id);
      });

      fetchDepositMethod();
      fetchSummary();
      updatePendingCount();

      (async () => {
        try {
          const response = await fetch(PROFILE_API, { method: 'GET', headers: JSON_HEADERS, credentials: 'same-origin' });
          if (!response.ok) return;
          const data = await response.json();
          if (!data.success || !data.user) return;
          profileData = data.user;
          fillProfileData(profileData);
        } catch {}
      })();
    })();
