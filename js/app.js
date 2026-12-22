/*
 * GPS Map Camera — aplikasi PWA dokumentasi lapangan (offline-first).
 *
 * Alur utama:
 *   1. watchPosition merekam koordinat (HTTPS/localhost).
 *   2. Reverse geocoding Nominatim OSM (timeout 8 dtk, fallback offline).
 *   3. Foto dari kamera/galeri digambar ke Canvas (maks 1600 px) + watermark.
 *   4. Hasil diunduh sebagai 2 file: JPG ber-watermark (0.92) dan foto asli tanpa
 *      watermark. Keduanya juga disimpan ke IndexedDB untuk riwayat offline.
 *   5. Isi & tata letak watermark (logo, nama pekerjaan, geotag, peta + posisinya)
 *      diatur di tab Atur dan disimpan di localStorage.
 *
 * Tidak ada API key. Semua layanan memakai endpoint publik tanpa kunci.
 */
(() => {
  'use strict';

  // =====================================================================
  // 1. KONSTANTA
  // =====================================================================
  const MAX_DIMENSION = 1600;          // sisi terpanjang kanvas output (px)
  const JPEG_QUALITY = 0.92;
  const DB_NAME = 'gps-map-camera';
  const DB_VERSION = 1;
  const STORE = 'photos';
  const LS_NOTE = 'gpsmapcamera.note';
  const LS_NOTE_LOCK = 'gpsmapcamera.noteLocked';
  const LS_SETTINGS = 'gpsmapcamera.watermark';
  const TZ = 'Asia/Jakarta';           // WIB (UTC+7, tanpa DST)
  const OFFLINE_ADDRESS = 'Mode Offline (Koordinat saja)';
  const REVERSE_TIMEOUT_MS = 8000;
  const TILE_TIMEOUT_MS = 6000;
  const TILE_ZOOM = 16;
  const TILE_CACHE_LIMIT = 24;         // cache tile mini-map di memori
  const WATCH_OPTS = { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 };
  const REFRESH_OPTS = { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 };
  const FONT_STACK = '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
  const TOAST_MS = 3800;
  const LOGO_MAX_SIDE = 320;       // sisi terpanjang logo yang disimpan (px)

  // =====================================================================
  // 2. ELEMEN & STATE
  // =====================================================================
  const els = {};

  const state = {
    online: typeof navigator.onLine === 'boolean' ? navigator.onLine : true,
    insecure: false,
    // GPS
    position: null,            // { lat, lng, accuracy }
    posTimestamp: 0,
    geoDenied: false,
    geoMessage: '',
    watchId: null,
    // Alamat (reverse geocoding)
    address: '',
    addressSource: 'none',     // none | loading | online | offline | error
    geocodeSeq: 0,
    lastGeocodedAt: 0,
    lastGeocodedPos: null,
    // Foto & render
    photo: null,               // { image, width, height, file }
    renderQueued: false,
    busy: null,                // null | 'download' | 'save'
    // Mini-map
    mapBitmap: null,           // { key, bitmap }
    // Logo pengguna untuk watermark
    logoImage: null,           // HTMLImageElement
    // Riwayat
    history: [],
  };

  const db = { promise: null };
  const tile = { cache: new Map(), loadingKey: null, failedKey: null };
  const retry = { geocodeTimer: null, tileTimer: null };
  const historyUrls = [];

  // =====================================================================
  // 3. UTILITAS UMUM
  // =====================================================================
  function accuracyText(acc) {
    if (typeof acc !== 'number' || !isFinite(acc)) return '-';
    return `${Math.max(1, Math.round(acc))} m`;
  }

  function wibParts(date) {
    const fmt = new Intl.DateTimeFormat('id-ID', {
      timeZone: TZ,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = {};
    for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
    if (parts.hour === '24') parts.hour = '00';
    return parts;
  }

  function formatDateTimeWib(date) {
    const p = wibParts(date);
    return `${p.weekday}, ${p.day} ${p.month} ${p.year} • ${p.hour}.${p.minute} WIB`;
  }

  function formatShortWib(date) {
    const p = wibParts(date);
    return `${p.day} ${p.month} ${p.year} • ${p.hour}.${p.minute} WIB`;
  }

  function buildFilename(date) {
    // Nama file memakai tanggal-jam WIB versi angka (stabil untuk nama file).
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const p = {};
    for (const x of fmt.formatToParts(date)) p[x.type] = x.value;
    const hour = p.hour === '24' ? '00' : p.hour;
    return `gps-map-camera_${p.year}${p.month}${p.day}_${hour}${p.minute}${p.second}.jpg`;
  }

  function extForImageType(type) {
    const t = String(type || '').toLowerCase();
    if (t === 'image/png') return 'png';
    if (t === 'image/webp') return 'webp';
    if (t === 'image/gif') return 'gif';
    return 'jpg';
  }

  function baseNameFrom(filename) {
    const m = /^(.*)\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.exec(String(filename || ''));
    if (m) return m[1];
    return String(filename || 'gps-map-camera');
  }

  // Foto asli tanpa watermark memakai nama yang sama + akhiran "_asli".
  function buildOriginalFilename(date, type) {
    return `${baseNameFrom(buildFilename(date))}_asli.${extForImageType(type)}`;
  }

  function distanceMeters(a, b) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function makeId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  let toastTimer = null;
  function toast(message, type = 'info') {
    const el = els.toast;
    el.textContent = message;
    el.className = `toast toast--${type}`;
    el.hidden = false;
    // Paksa reflow agar animasi muncul kembali saat toast diganti cepat.
    void el.offsetWidth;
    el.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('is-visible');
      setTimeout(() => {
        if (!el.classList.contains('is-visible')) el.hidden = true;
      }, 200);
    }, TOAST_MS);
  }

  function cacheElements() {
    const ids = [
      'gpsBadge', 'tabKamera', 'tabRiwayat', 'queueBadge', 'panelKamera', 'panelRiwayat',
      'secureWarn', 'permWarn', 'locDot', 'locCoords', 'locAcc', 'locAddress', 'btnRefreshGps',
      'noteInput', 'noteLock', 'noteHint', 'cameraInput', 'galleryInput', 'btnCamera', 'btnGallery',
      'mapStatus', 'previewEmpty', 'previewWrap', 'previewCanvas', 'previewMeta', 'btnDownload',
      'btnDownloadWm', 'btnDownloadOriginal', 'btnSave', 'queueInfo', 'historySummary', 'historyEmpty',
      'historyList', 'toast',
      'tabAtur', 'panelAtur', 'swLogo', 'btnLogoPick', 'btnLogoRemove', 'logoInput', 'logoPreview',
      'logoThumb', 'logoHint', 'projectInput', 'swGeotag', 'swMap', 'selMapPos', 'geoHint',
    ];
    for (const id of ids) els[id] = document.getElementById(id);
  }

  // =====================================================================
  // 4. INDEXEDDB & RIWAYAT OFFLINE
  // =====================================================================
  function openDb() {
    if (db.promise) return db.promise;
    db.promise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('Browser tidak mendukung IndexedDB'));
        return;
      }
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(STORE)) {
          const store = database.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };
      req.onsuccess = () => {
        const database = req.result;
        database.onversionchange = () => database.close();
        resolve(database);
      };
      req.onerror = () => reject(req.error || new Error('Gagal membuka basis data offline'));
      req.onblocked = () => reject(new Error('Basis data offline sedang dipakai tab lain'));
    });
    return db.promise;
  }

  async function dbGetAll() {
    const database = await openDb();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      tx.oncomplete = () => resolve(Array.from(req.result || []));
      tx.onerror = () => reject(tx.error || new Error('Gagal membaca riwayat'));
      tx.onabort = () => reject(tx.error || new Error('Gagal membaca riwayat'));
    });
  }

  async function dbAdd(record) {
    const database = await openDb();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Gagal menyimpan foto'));
      tx.onabort = () => reject(tx.error || new Error('Gagal menyimpan foto'));
    });
  }

  async function dbDelete(id) {
    const database = await openDb();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Gagal menghapus foto'));
      tx.onabort = () => reject(tx.error || new Error('Gagal menghapus foto'));
    });
  }

  function updateQueueUI() {
    const count = state.history.length;
    els.queueBadge.textContent = count > 99 ? '99+' : String(count);
    els.queueBadge.hidden = count === 0;
    if (count > 0) {
      els.queueInfo.hidden = false;
      els.queueInfo.textContent =
        `Antrean offline: ${count} foto tersimpan di perangkat ini. Buka tab Riwayat untuk mengunduh ulang atau menghapus.`;
    } else {
      els.queueInfo.hidden = true;
      els.queueInfo.textContent = '';
    }
  }

  async function refreshHistory() {
    try {
      const records = await dbGetAll();
      records.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      state.history = records;
      renderHistory();
      updateQueueUI();
    } catch (err) {
      console.error('Gagal membaca riwayat:', err);
      state.history = [];
      renderHistory();
      updateQueueUI();
      toast(`Gagal membaca riwayat offline: ${err.message || 'kesalahan tidak diketahui'}.`, 'error');
    }
  }

  function renderHistory() {
    for (const url of historyUrls) URL.revokeObjectURL(url);
    historyUrls.length = 0;
    els.historyList.textContent = '';

    const records = state.history;
    els.historySummary.textContent = records.length
      ? `${records.length} foto tersimpan di perangkat ini`
      : 'Belum ada foto tersimpan';
    els.historyEmpty.hidden = records.length > 0;
    els.historyList.hidden = records.length === 0;

    for (const rec of records) {
      const li = document.createElement('li');
      li.className = 'history-item';
      li.dataset.id = rec.id;

      const created = new Date(rec.createdAt || Date.now());
      const timeLabel = rec.datetimeText || formatDateTimeWib(created);

      const img = document.createElement('img');
      img.className = 'history-thumb';
      img.alt = `Foto ${timeLabel}`;
      img.loading = 'lazy';
      img.decoding = 'async';
      if (rec.blob instanceof Blob) {
        const url = URL.createObjectURL(rec.blob);
        historyUrls.push(url);
        img.src = url;
      }

      const body = document.createElement('div');
      body.className = 'history-body';

      const time = document.createElement('p');
      time.className = 'history-time';
      time.textContent = timeLabel;

      const coords = document.createElement('p');
      coords.className = 'history-coords';
      coords.textContent =
        `${Number(rec.lat).toFixed(6)}, ${Number(rec.lng).toFixed(6)} • ±${accuracyText(rec.accuracy)}`;

      body.append(time, coords);

      if (rec.address) {
        const addr = document.createElement('p');
        addr.className = 'history-address';
        addr.textContent = rec.address;
        body.append(addr);
      }
      if (rec.note) {
        const note = document.createElement('p');
        note.className = 'history-note';
        note.textContent = `Catatan: ${rec.note}`;
        body.append(note);
      }
      if (rec.originalBlob instanceof Blob) {
        const files = document.createElement('p');
        files.className = 'history-files';
        files.textContent = '2 file: ber-watermark + asli';
        body.append(files);
      }

      const actions = document.createElement('div');
      actions.className = 'history-actions';

      const btnDl = document.createElement('button');
      btnDl.type = 'button';
      btnDl.className = 'btn btn--primary btn--sm';
      btnDl.dataset.action = 'download';
      btnDl.textContent = 'Unduh Ulang';

      const btnOrig = document.createElement('button');
      btnOrig.type = 'button';
      btnOrig.className = 'btn btn--ghost btn--sm';
      btnOrig.dataset.action = 'download-original';
      btnOrig.textContent = 'Unduh Asli';
      btnOrig.hidden = !(rec.originalBlob instanceof Blob);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn btn--danger btn--sm';
      btnDel.dataset.action = 'delete';
      btnDel.textContent = 'Hapus';

      actions.append(btnDl, btnOrig, btnDel);
      body.append(actions);
      li.append(img, body);
      els.historyList.append(li);
    }
  }

  function historyOriginalInfo(rec) {
    if (!(rec.originalBlob instanceof Blob)) return null;
    const when = new Date(rec.createdAt || Date.now());
    return {
      blob: rec.originalBlob,
      filename: rec.originalFilename || buildOriginalFilename(when, rec.originalBlob.type),
    };
  }

  async function handleHistoryClick(event) {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const item = btn.closest('.history-item');
    const id = item && item.dataset.id;
    if (!id) return;
    const rec = state.history.find((r) => r.id === id);
    if (!rec) return;

    if (btn.dataset.action === 'download') {
      if (!(rec.blob instanceof Blob)) {
        toast('File foto tidak ditemukan di riwayat.', 'error');
        return;
      }
      const wmName = rec.filename || buildFilename(new Date(rec.createdAt || Date.now()));
      const orig = historyOriginalInfo(rec);
      btn.disabled = true;
      let result;
      try {
        result = await deliverPair(rec.blob, wmName, orig ? orig.blob : null, orig ? orig.filename : '');
      } finally {
        btn.disabled = false;
      }
      reportPairResult(result, { again: true });
      return;
    }

    if (btn.dataset.action === 'download-original') {
      const orig = historyOriginalInfo(rec);
      if (!orig) {
        toast('File foto asli tidak ditemukan di riwayat.', 'error');
        return;
      }
      btn.disabled = true;
      let res;
      try {
        res = await saveFile(orig.blob, orig.filename);
      } finally {
        btn.disabled = false;
      }
      reportSingleResult(res, 'Foto asli tanpa watermark diunduh ulang.', 'Foto asli tanpa watermark disimpan ulang.');
      return;
    }

    if (btn.dataset.action === 'delete') {
      const ok = window.confirm('Hapus foto ini (ber-watermark dan asli) dari riwayat offline? File yang sudah diunduh ke perangkat tidak terpengaruh.');
      if (!ok) return;
      btn.disabled = true;
      try {
        await dbDelete(id);
        toast('Foto dihapus dari riwayat offline.', 'success');
        await refreshHistory();
      } catch (err) {
        console.error('Gagal menghapus foto:', err);
        btn.disabled = false;
        toast(`Gagal menghapus foto: ${err.message || 'kesalahan tidak diketahui'}.`, 'error');
      }
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    // Beri waktu browser memulai unduhan sebelum URL dilepas.
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  // ---------- Simpan file ----------
  // Chrome Android (159) gagal menyimpan unduhan dari blob:/data: URL: muncul
  // pesan "download gagal" dan tidak ada file di folder Download. Bila
  // showSaveFilePicker tersedia (Chrome Android & desktop), file ditulis lewat
  // dialog Simpan bawaan sistem (DocumentsUI) sehingga file masuk ke folder
  // pilihan pengguna (bawaan: Download) dengan nama yang benar. Browser lain
  // (Safari iOS, Firefox) memakai tautan unduhan biasa (blob + atribut download).
  const HAS_SAVE_PICKER = typeof window.showSaveFilePicker === 'function';

  function errText(err) {
    return (err && err.message) || 'kesalahan tidak diketahui';
  }

  function pickerTypesFor(filename, blob) {
    const ext = (/\.[a-z0-9]+$/i.exec(filename || '') || [''])[0].slice(1).toLowerCase();
    const type = blob && blob.type ? String(blob.type).toLowerCase() : '';
    const known = { 'image/jpeg': ['jpg', 'jpeg'], 'image/png': ['png'], 'image/webp': ['webp'], 'image/gif': ['gif'] };
    if (!ext || !type || !known[type] || !known[type].includes(ext)) return undefined;
    return [{ description: `Gambar ${ext.toUpperCase()}`, accept: { [type]: [`.${ext}`] } }];
  }

  // Simpan satu file. Hasil: { status: 'saved' | 'aborted' | 'anchor' | 'failed', error? }
  // 'anchor' = unduhan biasa (blob) sudah dipicu; 'aborted' = pengguna menutup dialog.
  async function saveFile(blob, filename) {
    if (!HAS_SAVE_PICKER) {
      triggerDownload(blob, filename);
      return { status: 'anchor' };
    }
    const options = { suggestedName: filename };
    const types = pickerTypesFor(filename, blob);
    if (types) options.types = types;
    let handle;
    try {
      handle = await window.showSaveFilePicker(options);
    } catch (err) {
      if (err && err.name === 'AbortError') return { status: 'aborted' };
      console.warn('Dialog Simpan gagal dibuka:', err);
      return { status: 'failed', error: err };
    }
    try {
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { status: 'saved' };
    } catch (err) {
      console.error('Gagal menulis file yang dipilih:', err);
      return { status: 'failed', error: err };
    }
  }

  // Simpan 2 file (ber-watermark lalu asli) atau 1 file bila asli tidak ada.
  // Mode picker: dialog Simpan muncul berurutan dalam ketukan yang sama dan
  // nama file sudah terisi, jadi pengguna cukup menekan SIMPAN dua kali.
  // Hasil: { mode: 'anchor' | 'picker', saved, total, status, error? }
  async function deliverPair(watermarkedBlob, watermarkedName, originalBlob, originalName) {
    const hasOriginal = originalBlob instanceof Blob;
    const total = hasOriginal ? 2 : 1;
    if (!HAS_SAVE_PICKER) {
      // Kedua klik dijalankan langsung di dalam gestur pengguna yang sama, tanpa
      // setTimeout, karena Safari iOS memblokir unduhan yang lepas dari gestur.
      triggerDownload(watermarkedBlob, watermarkedName);
      if (hasOriginal) triggerDownload(originalBlob, originalName);
      return { mode: 'anchor', saved: total, total, status: 'anchor' };
    }
    const items = [[watermarkedBlob, watermarkedName]];
    if (hasOriginal) items.push([originalBlob, originalName]);
    let saved = 0;
    for (const [blob, name] of items) {
      const res = await saveFile(blob, name);
      if (res.status === 'saved') { saved++; continue; }
      return { mode: 'picker', saved, total, status: res.status, error: res.error };
    }
    return { mode: 'picker', saved, total, status: 'saved' };
  }

  function reportPairResult(result, { again = false, clear = false } = {}) {
    const withNote = (msg) => {
      if (clear && clearNoteAfterFinal()) return `${msg} Catatan dikosongkan (tidak dikunci).`;
      return msg;
    };
    const two = result.total === 2;

    if (result.mode === 'anchor') {
      let msg;
      if (again) {
        msg = two
          ? '2 foto diunduh ulang: ber-watermark dan foto asli. Izinkan unduhan ganda bila browser meminta.'
          : 'Foto ber-watermark diunduh ulang dari riwayat offline.';
      } else {
        msg = two
          ? '2 foto diunduh: ber-watermark dan foto asli. Izinkan unduhan ganda bila browser meminta.'
          : 'Foto ber-watermark diunduh.';
      }
      toast(withNote(msg), 'success');
      return;
    }

    if (result.saved === result.total) {
      let msg;
      if (two) msg = again ? '2 foto disimpan ulang: ber-watermark dan foto asli.' : '2 foto tersimpan: ber-watermark dan foto asli.';
      else msg = again ? 'Foto ber-watermark disimpan ulang dari riwayat offline.' : 'Foto ber-watermark tersimpan.';
      toast(withNote(msg), 'success');
      return;
    }

    if (result.saved > 0) {
      const msg = result.status === 'aborted'
        ? 'Foto ber-watermark tersimpan. Foto asli tidak disimpan karena dialog Simpan dibatalkan.'
        : `Foto ber-watermark tersimpan. Foto asli gagal disimpan: ${errText(result.error)}.`;
      toast(withNote(msg), result.status === 'aborted' ? 'info' : 'error');
      return;
    }

    if (result.status === 'aborted') {
      toast('Unduhan dibatalkan. Tidak ada file yang disimpan.', 'info');
      return;
    }
    toast(`Gagal menyimpan file: ${errText(result.error)}.`, 'error');
  }

  function reportSingleResult(result, anchorMsg, pickerMsg) {
    if (result.status === 'anchor') toast(anchorMsg, 'success');
    else if (result.status === 'saved') toast(pickerMsg, 'success');
    else if (result.status === 'aborted') toast('Unduhan dibatalkan. Tidak ada file yang disimpan.', 'info');
    else toast(`Gagal menyimpan file: ${errText(result.error)}.`, 'error');
  }

  // =====================================================================
  // 4b. PENGATURAN WATERMARK (logo, nama pekerjaan, geotag, peta)
  // =====================================================================
  const settings = {
    logoDataUrl: '',           // data URL logo (sudah diperkecil) atau ''
    useLogo: false,            // tampilkan logo di watermark
    projectName: '',           // nama pekerjaan (baris pertama watermark)
    useGeotag: true,           // tampilkan koordinat & alamat
    useMap: true,              // tampilkan peta mini
    mapPosition: 'left',       // 'left' | 'right'
  };

  function loadSettings() {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}') || {};
    } catch (_) {
      saved = {};
    }
    settings.logoDataUrl =
      typeof saved.logoDataUrl === 'string' && saved.logoDataUrl.startsWith('data:image/')
        ? saved.logoDataUrl
        : '';
    settings.useLogo = saved.useLogo !== false && !!settings.logoDataUrl;
    settings.projectName = typeof saved.projectName === 'string' ? saved.projectName.slice(0, 80) : '';
    settings.useGeotag = saved.useGeotag !== false;
    settings.useMap = saved.useMap !== false;
    settings.mapPosition = saved.mapPosition === 'right' ? 'right' : 'left';
  }

  function saveSettings() {
    try {
      localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    } catch (_) { /* localStorage penuh atau tidak tersedia */ }
  }

  function applySettingsUI() {
    const hasLogo = !!settings.logoDataUrl;
    els.swLogo.checked = settings.useLogo && hasLogo;
    els.swGeotag.checked = settings.useGeotag;
    els.swMap.checked = settings.useMap;
    els.projectInput.value = settings.projectName;
    els.selMapPos.value = settings.mapPosition;
    els.selMapPos.disabled = !settings.useMap;
    els.logoPreview.hidden = !hasLogo;
    if (hasLogo) els.logoThumb.src = settings.logoDataUrl;
    else els.logoThumb.removeAttribute('src');
    els.btnLogoRemove.hidden = !hasLogo;
    els.btnLogoPick.textContent = hasLogo ? 'Ganti Logo…' : 'Pilih Logo…';
    if (hasLogo) {
      els.logoHint.textContent = settings.useLogo
        ? 'Logo tampil di watermark (sebelah kiri kotak).'
        : 'Logo tersimpan, tetapi tidak dipakai. Nyalakan sakelar "Pakai Logo" untuk memakainya.';
    } else {
      els.logoHint.textContent = 'Belum ada logo. Pilih file JPG/PNG; logo disimpan di perangkat ini.';
    }
    if (!settings.useGeotag && !settings.useMap) {
      els.geoHint.textContent = 'Tanpa geotag dan tanpa peta: watermark hanya berisi nama pekerjaan, tanggal-jam WIB, dan catatan.';
    } else if (!settings.useGeotag) {
      els.geoHint.textContent = 'Tanpa geotag: koordinat dan alamat tidak tampil. Peta mini tetap tampil.';
    } else if (!settings.useMap) {
      els.geoHint.textContent = 'Tanpa peta mini: koordinat dan alamat tetap tampil.';
    } else {
      els.geoHint.textContent = 'Peta mini tampil di kiri atau kanan kotak watermark sesuai pilihan "Posisi peta".';
    }
  }

  function loadImageSrc(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Gambar tidak bisa dibaca'));
      img.src = src;
    });
  }

  async function handleLogoFile(file) {
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
      toast('File logo harus gambar (JPG/PNG).', 'error');
      return;
    }
    const url = URL.createObjectURL(file);
    let img;
    try {
      img = await loadImageSrc(url);
    } catch (err) {
      URL.revokeObjectURL(url);
      console.error('Logo tidak bisa dibaca:', err);
      toast('Logo tidak bisa dibaca. Coba file JPG/PNG lain.', 'error');
      return;
    }
    const iw = img.naturalWidth || img.width || 0;
    const ih = img.naturalHeight || img.height || 0;
    if (!iw || !ih) {
      URL.revokeObjectURL(url);
      toast('Ukuran logo tidak valid.', 'error');
      return;
    }
    // Perkecil logo agar muat disimpan di localStorage (sisi terpanjang maks 320 px).
    const scale = Math.min(1, LOGO_MAX_SIDE / Math.max(iw, ih));
    const cw = Math.max(1, Math.round(iw * scale));
    const ch = Math.max(1, Math.round(ih * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    URL.revokeObjectURL(url);
    if (!ctx) {
      toast('Canvas 2D tidak tersedia untuk mengolah logo.', 'error');
      return;
    }
    ctx.drawImage(img, 0, 0, cw, ch);
    let dataUrl = canvas.toDataURL('image/png');
    if (dataUrl.length > 1400000) dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    if (dataUrl.length > 1400000) {
      toast('Logo terlalu besar. Pakai gambar logo yang lebih sederhana.', 'error');
      return;
    }
    settings.logoDataUrl = dataUrl;
    settings.useLogo = true;
    state.logoImage = null;
    try {
      state.logoImage = await loadImageSrc(dataUrl);
    } catch (_) {
      state.logoImage = null;
    }
    saveSettings();
    applySettingsUI();
    queueRender();
    toast('Logo terpasang. Watermark memakai logo ini.', 'success');
  }

  function removeLogo() {
    settings.logoDataUrl = '';
    settings.useLogo = false;
    state.logoImage = null;
    saveSettings();
    applySettingsUI();
    queueRender();
    toast('Logo dihapus dari watermark.', 'success');
  }

  function restoreLogo() {
    if (!settings.logoDataUrl) return;
    loadImageSrc(settings.logoDataUrl)
      .then((img) => {
        state.logoImage = img;
        queueRender();
      })
      .catch(() => {
        settings.logoDataUrl = '';
        settings.useLogo = false;
        saveSettings();
        applySettingsUI();
      });
  }

  function settingsChanged(render = true) {
    saveSettings();
    applySettingsUI();
    if (render) queueRender();
  }

  // =====================================================================
  // 5. GPS, STATUS, REVERSE GEOCODING, MINI-MAP
  // =====================================================================
  function renderPermWarn() {
    if (state.geoMessage) {
      els.permWarn.textContent = state.geoMessage;
      els.permWarn.hidden = false;
    } else {
      els.permWarn.hidden = true;
      els.permWarn.textContent = '';
    }
  }

  function updateStatusUI() {
    let text;
    let cls;
    if (state.geoDenied) {
      text = 'Izin GPS Gagal';
      cls = 'badge--error';
    } else if (!state.online) {
      text = 'Mode Offline';
      cls = 'badge--offline';
    } else if (state.position) {
      text = 'GPS Terkunci';
      cls = 'badge--locked';
    } else {
      text = 'Mencari GPS';
      cls = 'badge--searching';
    }
    els.gpsBadge.textContent = text;
    els.gpsBadge.className = `badge ${cls}`;
  }

  function updateLocationUI() {
    const pos = state.position;
    if (pos) {
      els.locCoords.textContent = `${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}`;
      els.locAcc.textContent = pos.accuracy == null ? '-' : `±${accuracyText(pos.accuracy)}`;
      els.locAddress.textContent = state.address || (state.online ? 'Mencari alamat…' : OFFLINE_ADDRESS);
      els.locDot.classList.add('is-active');
    } else {
      els.locCoords.textContent = '-';
      els.locAcc.textContent = '-';
      els.locAddress.textContent = state.online ? 'Menunggu sinyal GPS…' : OFFLINE_ADDRESS;
      els.locDot.classList.remove('is-active');
    }
  }

  function updateMapHint() {
    const pos = state.position;
    if (!pos) {
      els.mapStatus.textContent = '';
      return;
    }
    const t = tileKeyFor(pos);
    if (state.mapBitmap && state.mapBitmap.key === t.key) {
      els.mapStatus.textContent = 'Mini-map aktif';
    } else if (tile.loadingKey === t.key) {
      els.mapStatus.textContent = 'Memuat mini-map…';
    } else if (!state.online) {
      els.mapStatus.textContent = 'Mini-map offline';
    } else if (tile.failedKey === t.key) {
      els.mapStatus.textContent = 'Mini-map gagal dimuat';
    } else {
      els.mapStatus.textContent = 'Mini-map menunggu…';
    }
  }

  function startGeolocation() {
    if (state.insecure) {
      state.geoDenied = true;
      state.geoMessage = 'Kamera dan GPS butuh koneksi aman (HTTPS atau localhost). Buka aplikasi lewat https:// lalu izinkan lokasi.';
      renderPermWarn();
      updateStatusUI();
      return;
    }
    if (!('geolocation' in navigator)) {
      state.geoDenied = true;
      state.geoMessage = 'Browser ini tidak mendukung GPS (Geolocation API).';
      renderPermWarn();
      updateStatusUI();
      return;
    }
    try {
      state.watchId = navigator.geolocation.watchPosition(
        (p) => handlePosition(p, false),
        handleGeoError,
        WATCH_OPTS
      );
    } catch (err) {
      console.error('watchPosition gagal dimulai:', err);
      state.geoDenied = true;
      state.geoMessage = 'GPS tidak bisa dimulai di browser ini.';
      renderPermWarn();
      updateStatusUI();
    }
  }

  function handleGeoError(err) {
    const code = err && err.code;
    if (code === 1) {
      state.geoDenied = true;
      state.geoMessage = 'Izin lokasi ditolak. Aktifkan izin lokasi untuk situs ini di pengaturan browser, lalu tekan "Perbarui GPS".';
    } else if (code === 2) {
      state.geoMessage = 'Lokasi tidak tersedia. Pastikan GPS aktif, lalu tekan "Perbarui GPS".';
    } else {
      // Timeout (code 3): watchPosition akan mencoba lagi otomatis.
      if (!state.geoDenied) state.geoMessage = '';
    }
    renderPermWarn();
    updateStatusUI();
  }

  function handlePosition(p, forceGeocode) {
    const c = p.coords;
    const lat = Number(c.latitude);
    const lng = Number(c.longitude);
    if (!isFinite(lat) || !isFinite(lng)) return;
    state.position = {
      lat,
      lng,
      accuracy: typeof c.accuracy === 'number' && isFinite(c.accuracy) ? c.accuracy : null,
    };
    state.posTimestamp = p.timestamp || Date.now();
    state.geoDenied = false;
    state.geoMessage = '';
    renderPermWarn();
    updateStatusUI();
    updateLocationUI();
    geocodeCurrent(!!forceGeocode).catch((err) => console.error('Geocoding error:', err));
    ensureMapTile();
    queueRender();
  }

  async function refreshGps() {
    if (state.insecure) {
      toast('GPS butuh HTTPS atau localhost.', 'error');
      return;
    }
    if (!('geolocation' in navigator)) {
      toast('Browser ini tidak mendukung GPS.', 'error');
      return;
    }
    if (els.btnRefreshGps.disabled) return;
    els.btnRefreshGps.disabled = true;
    els.btnRefreshGps.textContent = 'Memperbarui GPS…';
    try {
      const p = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, REFRESH_OPTS);
      });
      handlePosition(p, true);
      toast('Posisi GPS diperbarui.', 'success');
    } catch (err) {
      const code = err && err.code;
      if (code === 1) {
        state.geoDenied = true;
        state.geoMessage = 'Izin lokasi ditolak. Aktifkan izin lokasi untuk situs ini di pengaturan browser, lalu tekan "Perbarui GPS".';
        renderPermWarn();
        updateStatusUI();
        toast('Izin GPS ditolak.', 'error');
      } else if (code === 2) {
        state.geoMessage = 'Lokasi tidak tersedia. Pastikan GPS aktif, lalu tekan "Perbarui GPS".';
        renderPermWarn();
        updateStatusUI();
        toast('Lokasi tidak tersedia. Pastikan GPS aktif.', 'error');
      } else {
        toast('GPS belum merespons (timeout). Coba lagi di area terbuka.', 'error');
      }
    } finally {
      els.btnRefreshGps.disabled = false;
      els.btnRefreshGps.textContent = 'Perbarui GPS';
    }
  }

  // ---------- Reverse geocoding (Nominatim OSM) ----------
  function pickFirst(...values) {
    for (const v of values) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  }

  function buildShortAddress(data) {
    if (!data || typeof data !== 'object') return '';
    const a = data.address || {};
    const road = pickFirst(a.road, a.pedestrian, a.footway, a.cycleway, a.path, a.residential);
    const village = pickFirst(a.village, a.neighbourhood, a.hamlet, a.suburb, a.quarter, a.allotments);
    const district = pickFirst(a.city_district, a.district, a.municipality, a.subdistrict, a.borough);
    const city = pickFirst(a.city, a.town, a.county);
    const region = pickFirst(a.state, a.region, a.province);
    const postcode = pickFirst(a.postcode);

    const parts = [];
    const add = (v) => { if (v && !parts.includes(v)) parts.push(v); };
    if (road) add(road);
    add(village);
    if (district && district !== village) add(district);
    if (city && city !== district) add(city);
    if (parts.length < 2) add(region);

    let out = parts.join(', ');
    if (postcode) out = out ? `${out} ${postcode}` : postcode;
    if (!out && typeof data.display_name === 'string') {
      out = data.display_name.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 4).join(', ');
    }
    return out;
  }

  async function reverseGeocode(lat, lng) {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', lat.toFixed(7));
    url.searchParams.set('lon', lng.toFixed(7));
    url.searchParams.set('zoom', '18');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('accept-language', 'id');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REVERSE_TIMEOUT_MS);
    try {
      const res = await fetch(url.toString(), {
        method: 'GET',
        signal: controller.signal,
        credentials: 'omit',
      });
      if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
      const data = await res.json();
      if (data && data.error) return '';
      return buildShortAddress(data);
    } finally {
      clearTimeout(timer);
    }
  }

  function clearGeocodeRetry() {
    if (retry.geocodeTimer) {
      clearTimeout(retry.geocodeTimer);
      retry.geocodeTimer = null;
    }
  }

  // Coba ulang alamat otomatis bila sebelumnya gagal karena gangguan jaringan.
  function scheduleGeocodeRetry() {
    clearGeocodeRetry();
    retry.geocodeTimer = setTimeout(() => {
      retry.geocodeTimer = null;
      if (navigator.onLine && state.position && state.addressSource === 'error') {
        geocodeCurrent(true).catch((err) => console.error('Geocoding retry error:', err));
      }
    }, 15000);
  }

  async function geocodeCurrent(force) {
    const pos = state.position;
    if (!pos) return;

    if (!navigator.onLine) {
      state.geocodeSeq++;
      clearGeocodeRetry();
      state.address = OFFLINE_ADDRESS;
      state.addressSource = 'offline';
      state.lastGeocodedPos = null;
      updateLocationUI();
      queueRender();
      return;
    }

    // Hemat kuota Nominatim: lewati bila masih di titik yang sama (< 20 m, < 60 dtk).
    if (
      !force &&
      state.addressSource === 'online' &&
      state.lastGeocodedPos &&
      distanceMeters(pos, state.lastGeocodedPos) < 20 &&
      Date.now() - state.lastGeocodedAt < 60000
    ) {
      return;
    }

    const seq = ++state.geocodeSeq;
    const hadOnlineAddress = state.addressSource === 'online';
    if (!hadOnlineAddress) {
      state.address = 'Mencari alamat…';
      state.addressSource = 'loading';
      updateLocationUI();
      queueRender();
    }

    try {
      const address = await reverseGeocode(pos.lat, pos.lng);
      if (seq !== state.geocodeSeq) return;
      if (address) {
        state.address = address;
        state.addressSource = 'online';
        state.lastGeocodedAt = Date.now();
        state.lastGeocodedPos = { lat: pos.lat, lng: pos.lng };
        clearGeocodeRetry();
      } else {
        state.address = 'Alamat tidak ditemukan (Koordinat saja)';
        state.addressSource = 'none';
      }
    } catch (err) {
      if (seq !== state.geocodeSeq) return;
      console.warn('Reverse geocoding gagal:', err);
      if (!navigator.onLine) {
        state.address = OFFLINE_ADDRESS;
        state.addressSource = 'offline';
      } else {
        state.address = err && err.name === 'AbortError'
          ? 'Alamat gagal dimuat: timeout (Koordinat saja)'
          : 'Alamat gagal dimuat (Koordinat saja)';
        state.addressSource = 'error';
        scheduleGeocodeRetry();
      }
    }

    updateLocationUI();
    queueRender();
  }

  // ---------- Mini-map statis (tile OpenStreetMap) ----------
  function tileKeyFor(pos) {
    const z = TILE_ZOOM;
    const n = 2 ** z;
    const lat = Math.max(-85.0511, Math.min(85.0511, pos.lat));
    const fx = ((pos.lng + 180) / 360) * n;
    const latRad = (lat * Math.PI) / 180;
    const fy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
    const x = Math.floor(fx);
    const y = Math.floor(fy);
    return { key: `${z}/${x}/${y}`, z, x, y, px: (fx - x) * 256, py: (fy - y) * 256 };
  }

  async function fetchTile(t) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TILE_TIMEOUT_MS);
    try {
      const res = await fetch(`https://tile.openstreetmap.org/${t.z}/${t.x}/${t.y}.png`, {
        mode: 'cors',
        credentials: 'omit',
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Tile HTTP ${res.status}`);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function decodeTile(res) {
    const blob = await res.blob();
    if ('createImageBitmap' in window) {
      try {
        return await createImageBitmap(blob);
      } catch (_) {
        // lanjut ke fallback elemen Image
      }
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Tile tidak bisa didekode')); };
      img.src = url;
    });
  }

  function pruneTileCache(keepKey) {
    while (tile.cache.size > TILE_CACHE_LIMIT) {
      const oldest = tile.cache.keys().next().value;
      if (oldest === keepKey) break;
      const bmp = tile.cache.get(oldest);
      tile.cache.delete(oldest);
      if (bmp && typeof bmp.close === 'function') {
        try { bmp.close(); } catch (_) { /* abaikan */ }
      }
    }
  }

  function clearTileRetry() {
    if (retry.tileTimer) {
      clearTimeout(retry.tileTimer);
      retry.tileTimer = null;
    }
  }

  // Coba ulang tile yang gagal (misalnya saat sinyal sedang buruk).
  function scheduleTileRetry(key) {
    clearTileRetry();
    retry.tileTimer = setTimeout(() => {
      retry.tileTimer = null;
      if (navigator.onLine && state.position && tileKeyFor(state.position).key === key) {
        tile.failedKey = null;
        ensureMapTile();
      }
    }, 20000);
  }

  async function ensureMapTile() {
    const pos = state.position;
    if (!pos) {
      state.mapBitmap = null;
      tile.loadingKey = null;
      updateMapHint();
      queueRender();
      return;
    }

    const t = tileKeyFor(pos);
    state.mapBitmap = null;

    if (tile.cache.has(t.key)) {
      state.mapBitmap = { key: t.key, bitmap: tile.cache.get(t.key) };
      tile.failedKey = null;
      clearTileRetry();
      updateMapHint();
      queueRender();
      return;
    }

    if (!navigator.onLine) {
      clearTileRetry();
      tile.failedKey = null;
      updateMapHint();
      queueRender();
      return;
    }

    if (tile.loadingKey === t.key) {
      updateMapHint();
      return;
    }
    if (tile.failedKey === t.key) {
      updateMapHint();
      queueRender();
      return;
    }

    tile.loadingKey = t.key;
    updateMapHint();
    queueRender();

    try {
      const res = await fetchTile(t);
      const bitmap = await decodeTile(res);
      tile.cache.set(t.key, bitmap);
      pruneTileCache(t.key);
      tile.failedKey = null;
      clearTileRetry();
      const cur = state.position;
      if (cur && tileKeyFor(cur).key === t.key) {
        state.mapBitmap = { key: t.key, bitmap };
      }
    } catch (err) {
      console.warn('Tile mini-map gagal dimuat:', err);
      tile.failedKey = t.key;
      scheduleTileRetry(t.key);
    } finally {
      if (tile.loadingKey === t.key) tile.loadingKey = null;
      updateMapHint();
      queueRender();
    }
  }

  // =====================================================================
  // 6. WATERMARK (HTML5 CANVAS)
  // =====================================================================
  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  // Potong teks satu baris dengan elipsis bila melebihi lebar.
  function ellipsizeToWidth(ctx, text, maxWidth) {
    const s = String(text || '');
    if (ctx.measureText(s).width <= maxWidth) return s;
    const ell = '…';
    let cut = s;
    while (cut.length > 1 && ctx.measureText(cut + ell).width > maxWidth) {
      cut = cut.slice(0, -1);
    }
    return `${cut.replace(/[\s,.;:-]+$/, '')}${ell}`;
  }

  /**
   * Bungkus teks per kata ke dalam maksimal maxLines baris.
   * Kata yang lebih lebar dari kolom dipotong per karakter.
   * Bila melebihi maxLines, baris terakhir diberi elipsis.
   */
  function wrapText(ctx, text, maxWidth, maxLines) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    let overflow = false;
    const fits = (s) => ctx.measureText(s).width <= maxWidth;
    const flush = () => { lines.push(cur); cur = ''; };

    outer:
    for (let i = 0; i < words.length; i++) {
      let word = words[i];
      while (!fits(word)) {
        if (cur) {
          flush();
          if (lines.length > maxLines) { overflow = true; break outer; }
        }
        let chunk = '';
        for (const ch of word) {
          if (chunk && !fits(chunk + ch)) break;
          chunk += ch;
        }
        if (!chunk) chunk = word.slice(0, 1);
        lines.push(chunk);
        if (lines.length > maxLines) { overflow = true; break outer; }
        word = word.slice(chunk.length);
        if (!word) break;
      }
      if (!word) continue;

      const test = cur ? `${cur} ${word}` : word;
      if (fits(test)) {
        cur = test;
      } else {
        flush();
        if (lines.length > maxLines) { overflow = true; break; }
        cur = word;
      }
    }
    if (!overflow && cur) flush();

    const truncated = overflow || lines.length > maxLines;
    const result = lines.slice(0, maxLines);
    if (result.length === 0) return { lines: [], truncated: false };
    if (truncated) {
      result[result.length - 1] = ellipsizeToWidth(ctx, result[result.length - 1], maxWidth);
    }
    return { lines: result, truncated };
  }

  function drawPin(ctx, tipX, tipY, r) {
    // r = radius kepala pin. Tinggi total pin = 3.33 * r, ujung bawah di (tipX, tipY).
    const headCy = tipY - r * 2.333;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = r * 0.7;
    ctx.shadowOffsetY = r * 0.18;
    ctx.fillStyle = '#ff3b30';
    ctx.beginPath();
    ctx.arc(tipX, headCy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(tipX - r * 0.9, tipY - r * 1.9);
    ctx.lineTo(tipX + r * 0.9, tipY - r * 1.9);
    ctx.lineTo(tipX, tipY);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(tipX, headCy, r * 0.42, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /**
   * Gambar kotak mini-map di kiri watermark.
   * tile = { bitmap, px, py } bila tile OSM tersedia; null = placeholder aman (offline).
   */
  function drawMiniMap(ctx, x, y, size, tileData, radius, s) {
    ctx.save();
    roundRectPath(ctx, x, y, size, size, radius);
    ctx.clip();

    if (tileData && tileData.bitmap) {
      ctx.drawImage(tileData.bitmap, 0, 0, 256, 256, x, y, size, size);
      const px = x + (tileData.px / 256) * size;
      const py = y + (tileData.py / 256) * size;
      drawPin(ctx, px, py, size * 0.075);

      // Atribusi wajib untuk tile OpenStreetMap.
      const attrFont = Math.max(7, Math.round(size * 0.085));
      ctx.font = `600 ${attrFont}px ${FONT_STACK}`;
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'right';
      const label = '© OpenStreetMap';
      const tw = ctx.measureText(label).width;
      const boxH = attrFont * 1.5;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.58)';
      ctx.fillRect(x + size - tw - attrFont * 0.8, y + size - boxH, tw + attrFont * 0.8, boxH);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.fillText(label, x + size - attrFont * 0.4, y + size - attrFont * 0.35);
    } else {
      // Placeholder aman saat offline atau tile gagal dimuat.
      const g = ctx.createLinearGradient(x, y, x + size, y + size);
      g.addColorStop(0, '#16294a');
      g.addColorStop(1, '#0b1729');
      ctx.fillStyle = g;
      ctx.fillRect(x, y, size, size);

      ctx.strokeStyle = 'rgba(120, 170, 255, 0.16)';
      ctx.lineWidth = Math.max(1, size * 0.008);
      const step = size / 4;
      ctx.beginPath();
      for (let i = 1; i < 4; i++) {
        ctx.moveTo(x + i * step, y);
        ctx.lineTo(x + i * step, y + size);
        ctx.moveTo(x, y + i * step);
        ctx.lineTo(x + size, y + i * step);
      }
      ctx.stroke();

      drawPin(ctx, x + size * 0.5, y + size * 0.5, size * 0.085);

      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      const fs = Math.max(8, Math.round(size * 0.115));
      ctx.font = `600 ${fs}px ${FONT_STACK}`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
      ctx.fillText('Peta offline', x + size / 2, y + size - fs * 0.4);
    }
    ctx.restore();

    // Bingkai tipis di sekeliling mini-map.
    ctx.save();
    roundRectPath(ctx, x, y, size, size, radius);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = Math.max(1, 2 * s);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Gambar logo pengguna di kotak putih transparan (logo gelap tetap terbaca).
   */
  function drawLogo(ctx, x, y, size, img, radius, s) {
    ctx.save();
    roundRectPath(ctx, x, y, size, size, radius);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fill();
    ctx.clip();
    const iw = img.naturalWidth || img.width || 1;
    const ih = img.naturalHeight || img.height || 1;
    const padL = size * 0.09;
    const avail = size - padL * 2;
    const k = Math.min(avail / iw, avail / ih);
    const dw = iw * k;
    const dh = ih * k;
    ctx.drawImage(img, x + (size - dw) / 2, y + (size - dh) / 2, dw, dh);
    ctx.restore();

    ctx.save();
    roundRectPath(ctx, x, y, size, size, radius);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = Math.max(1, 2 * s);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Gambar watermark di bagian bawah kanvas W x H.
   * info = { datetime, coords, address, note, tile, project, useGeotag, useMap, mapPosition, logo }
   */
  function drawWatermark(ctx, W, H, info) {
    const s = W / 1600; // skala relatif terhadap kanvas 1600 px
    const pad = Math.max(8, Math.round(30 * s));
    const barW = Math.max(4, Math.round(11 * s));
    const innerPad = Math.max(8, Math.round(22 * s));
    const gap = Math.max(8, Math.round(22 * s));
    const radius = Math.max(4, Math.round(12 * s));

    const useGeo = info.useGeotag !== false;
    const useMap = info.useMap !== false;
    const useLogo = !!info.logo;
    const mapRight = info.mapPosition === 'right';

    const f1 = Math.max(12, Math.round(50 * s));
    const f2 = Math.max(11, Math.round(38 * s));
    const f3 = Math.max(10, Math.round(31 * s));
    const f4 = f3;
    const lh1 = Math.round(f1 * 1.3);
    const lh2 = Math.round(f2 * 1.34);
    const lh3 = Math.round(f3 * 1.32);
    const lh4 = Math.round(f4 * 1.32);
    const blockGap = Math.max(2, Math.round(5 * s));

    const boxX = pad;
    const boxW = W - pad * 2;
    const square = Math.round(Math.max(44, Math.min(W * 0.2, 320 * s, H * 0.26)));

    // Item di kiri dan kanan kolom teks: logo (selalu kiri) dan peta mini.
    const leftItems = [];
    const rightItems = [];
    if (useLogo) leftItems.push('logo');
    if (useMap) (mapRight ? rightItems : leftItems).push('map');
    const itemCount = leftItems.length + rightItems.length;
    const textColW = Math.max(40, boxW - barW - innerPad * 2 - itemCount * (square + gap));

    ctx.save();
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    // Siapkan semua blok teks lebih dulu untuk menghitung tinggi kotak.
    const blocks = [];
    const project = String(info.project || '').trim();
    if (project) {
      ctx.font = `700 ${f1}px ${FONT_STACK}`;
      const p = wrapText(ctx, project, textColW, 2);
      if (p.lines.length) {
        blocks.push({ lines: p.lines, lh: lh1, color: '#ffffff', font: `700 ${f1}px ${FONT_STACK}` });
      }
    }

    // Baris hari, tanggal, jam WIB. Bila ada nama pekerjaan, ukuran huruf lebih kecil.
    const dateFont = project ? `700 ${f2}px ${FONT_STACK}` : `700 ${f1}px ${FONT_STACK}`;
    const dateLh = project ? lh2 : lh1;
    ctx.font = dateFont;
    blocks.push({
      lines: [ellipsizeToWidth(ctx, info.datetime, textColW)],
      lh: dateLh,
      color: project ? '#cfe6ff' : '#ffffff',
      font: dateFont,
    });

    if (useGeo) {
      ctx.font = `600 ${f2}px ${FONT_STACK}`;
      blocks.push({
        lines: [ellipsizeToWidth(ctx, info.coords, textColW)],
        lh: lh2,
        color: '#a9d6ff',
        font: `600 ${f2}px ${FONT_STACK}`,
      });
      ctx.font = `500 ${f3}px ${FONT_STACK}`;
      const addr = wrapText(ctx, info.address, textColW, 3);
      if (addr.lines.length) {
        blocks.push({ lines: addr.lines, lh: lh3, color: '#eef4fc', font: `500 ${f3}px ${FONT_STACK}` });
      }
    }

    if (info.note) {
      ctx.font = `600 ${f4}px ${FONT_STACK}`;
      const note = wrapText(ctx, `Catatan: ${info.note}`, textColW, 2);
      if (note.lines.length) {
        blocks.push({ lines: note.lines, lh: lh4, color: '#ffd166', font: `600 ${f4}px ${FONT_STACK}` });
      }
    }

    const textH = blocks.reduce((sum, b, i) => sum + b.lines.length * b.lh + (i ? blockGap : 0), 0);
    const boxH = Math.max(textH, itemCount ? square : 0) + innerPad * 2;
    const boxY = H - pad - boxH;

    // Kotak gelap semi-transparan.
    roundRectPath(ctx, boxX, boxY, boxW, boxH, radius);
    ctx.fillStyle = 'rgba(6, 12, 24, 0.74)';
    ctx.fill();

    // Isi kotak: gradasi halus + aksen biru di sisi kiri (di-clip ke bentuk kotak).
    ctx.save();
    ctx.clip();
    const grad = ctx.createLinearGradient(boxX, 0, boxX + boxW, 0);
    grad.addColorStop(0, 'rgba(6, 12, 24, 0.28)');
    grad.addColorStop(0.6, 'rgba(6, 12, 24, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(boxX, boxY, boxW, boxH);
    ctx.fillStyle = '#2f9bff';
    ctx.fillRect(boxX, boxY, barW, boxH);
    ctx.restore();

    // Gambar logo dan peta mini sesuai posisinya.
    const contentX = boxX + barW + innerPad;
    const itemY = Math.round(boxY + (boxH - square) / 2);
    const itemRadius = Math.max(2, radius * 0.75);
    const drawItem = (kind, x) => {
      if (kind === 'logo') drawLogo(ctx, x, itemY, square, info.logo, itemRadius, s);
      else drawMiniMap(ctx, x, itemY, square, info.tile, itemRadius, s);
    };
    let leftX = contentX;
    for (const kind of leftItems) {
      drawItem(kind, leftX);
      leftX += square + gap;
    }
    let rightX = boxX + boxW - innerPad - square;
    for (const kind of rightItems) {
      drawItem(kind, rightX);
      rightX -= square + gap;
    }

    // Kolom teks di antara item kiri dan kanan.
    const textX = contentX + leftItems.length * (square + gap);
    let y = boxY + (boxH - textH) / 2;
    blocks.forEach((b, i) => {
      if (i) y += blockGap;
      ctx.fillStyle = b.color;
      ctx.font = b.font;
      for (const line of b.lines) {
        ctx.fillText(line, textX, y);
        y += b.lh;
      }
    });

    ctx.restore();
  }

  // =====================================================================
  // 7. FOTO, PREVIEW, UNDUH & SIMPAN
  // =====================================================================
  function outputSize(photo) {
    const scale = Math.min(1, MAX_DIMENSION / Math.max(photo.width, photo.height));
    return {
      width: Math.max(1, Math.round(photo.width * scale)),
      height: Math.max(1, Math.round(photo.height * scale)),
      scaled: scale < 1,
    };
  }

  function buildWatermarkInfo() {
    const pos = state.position;
    const when = new Date(pos ? state.posTimestamp || Date.now() : Date.now());
    let tileData = null;
    if (pos && state.mapBitmap) {
      const t = tileKeyFor(pos);
      if (t.key === state.mapBitmap.key) {
        tileData = { bitmap: state.mapBitmap.bitmap, px: t.px, py: t.py };
      }
    }
    return {
      datetime: formatDateTimeWib(when),
      coords: pos
        ? `${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}  •  ±${accuracyText(pos.accuracy)}`
        : 'Lokasi belum tersedia',
      address: pos
        ? (state.address || 'Mencari alamat…')
        : (state.online ? 'Menunggu sinyal GPS…' : OFFLINE_ADDRESS),
      note: els.noteInput.value.trim(),
      tile: tileData,
      project: settings.projectName,
      useGeotag: settings.useGeotag,
      useMap: settings.useMap,
      mapPosition: settings.mapPosition,
      logo: settings.useLogo && state.logoImage ? state.logoImage : null,
    };
  }

  let renderScheduled = false;
  function queueRender() {
    if (!state.photo || renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      renderPreview().catch((err) => {
        console.error('Render pratinjau gagal:', err);
        toast('Gagal memperbarui pratinjau watermark.', 'error');
      });
    });
  }

  async function renderPreview() {
    const photo = state.photo;
    if (!photo) return;
    const { width: W, height: H, scaled } = outputSize(photo);
    const canvas = els.previewCanvas;
    if (canvas.width !== W) canvas.width = W;
    if (canvas.height !== H) canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D tidak tersedia');
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(photo.image, 0, 0, W, H);
    drawWatermark(ctx, W, H, buildWatermarkInfo());

    els.previewEmpty.hidden = true;
    els.previewWrap.hidden = false;
    els.previewMeta.hidden = false;
    els.previewMeta.textContent = scaled
      ? `${W} × ${H} px (asli ${photo.width} × ${photo.height}, diperkecil ke maks ${MAX_DIMENSION} px) • Output JPG kualitas ${JPEG_QUALITY}`
      : `${W} × ${H} px • Output JPG kualitas ${JPEG_QUALITY}`;
  }

  // Render ulang pada kanvas baru (resolusi penuh) lalu ekspor ke Blob JPG.
  async function composeBlob() {
    const photo = state.photo;
    if (!photo) throw new Error('Belum ada foto');
    const { width: W, height: H } = outputSize(photo);
    const info = buildWatermarkInfo();
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D tidak tersedia');
    ctx.drawImage(photo.image, 0, 0, W, H);
    drawWatermark(ctx, W, H, info);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('Gagal mengodekan gambar JPG'));
      }, 'image/jpeg', JPEG_QUALITY);
    });
    return { blob, width: W, height: H, info };
  }

  function syncActionButtons() {
    const hasPhoto = !!state.photo;
    const hasOriginal = hasPhoto && state.photo.file instanceof Blob;
    const busy = !!state.busy;
    els.btnDownload.disabled = !hasPhoto || busy;
    els.btnDownloadWm.disabled = !hasPhoto || busy;
    els.btnDownloadOriginal.disabled = !hasOriginal || busy;
    els.btnSave.disabled = !hasPhoto || busy;
    els.btnDownload.textContent = '';
    els.btnDownload.append(
      makeButtonIcon('download'),
      state.busy === 'download' ? 'Menyiapkan 2 foto…' : 'Unduh 2 Foto (Geotag + Asli)'
    );
    els.btnDownloadWm.textContent = state.busy === 'download-wm' ? 'Menyiapkan…' : 'Unduh Geotag Saja';
    els.btnDownloadOriginal.textContent = state.busy === 'download-original' ? 'Menyiapkan…' : 'Unduh Asli Saja';
    els.btnSave.textContent = '';
    els.btnSave.append(
      makeButtonIcon('save'),
      state.busy === 'save' ? 'Menyimpan ke Riwayat…' : 'Simpan ke Riwayat Offline'
    );
  }

  function makeButtonIcon(kind) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const paths = kind === 'download'
      ? ['M12 3v12', 'm7 10 5 5 5-5', 'M5 21h14']
      : ['M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z', 'M17 21v-8H7v8', 'M7 3v5h8'];
    for (const d of paths) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  function loadImageViaElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Gambar tidak bisa didekode')); };
      img.src = url;
    });
  }

  async function decodePhoto(file) {
    if ('createImageBitmap' in window) {
      try {
        // Hormati orientasi EXIF dari kamera HP.
        return await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch (_) {
        try {
          return await createImageBitmap(file);
        } catch (_err) {
          // lanjut ke fallback elemen Image
        }
      }
    }
    return loadImageViaElement(file);
  }

  async function handleFile(file) {
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
      toast('File yang dipilih bukan gambar. Pilih JPG, PNG, atau WebP.', 'error');
      return;
    }

    let image;
    try {
      image = await decodePhoto(file);
    } catch (err) {
      console.error('Gagal membaca foto:', err);
      toast('Foto tidak bisa dibaca. Coba pilih foto lain (JPG/PNG/WebP).', 'error');
      return;
    }

    const width = image.width || image.naturalWidth || 0;
    const height = image.height || image.naturalHeight || 0;
    if (!width || !height) {
      toast('Ukuran foto tidak valid.', 'error');
      return;
    }

    const prev = state.photo;
    if (prev && prev.image && typeof prev.image.close === 'function') {
      try { prev.image.close(); } catch (_) { /* abaikan */ }
    }
    state.photo = { image, width, height, file };

    try {
      await renderPreview();
    } catch (err) {
      console.error('Render pratinjau gagal:', err);
      toast('Gagal menampilkan pratinjau foto.', 'error');
    }
    syncActionButtons();

    if (!state.position) {
      toast('Foto dimuat. GPS belum terkunci: watermark memakai status lokasi saat ini.', 'info');
    }
  }

  // Catatan dikosongkan setelah foto final bila "Kunci Catatan" tidak aktif.
  function clearNoteAfterFinal() {
    if (els.noteLock.checked) return false;
    if (!els.noteInput.value) return false;
    els.noteInput.value = '';
    saveNote();
    queueRender();
    return true;
  }

  async function handleDownload() {
    if (state.busy) return;
    if (!state.photo) {
      toast('Ambil foto terlebih dahulu.', 'error');
      return;
    }
    if (!state.position) {
      toast('GPS belum terkunci. Tunggu badge "GPS Terkunci" lalu coba lagi.', 'error');
      return;
    }
    state.busy = 'download';
    syncActionButtons();
    try {
      const now = new Date();
      const { blob } = await composeBlob();
      const filename = buildFilename(now);
      const original = state.photo.file instanceof Blob ? state.photo.file : null;
      const originalFilename = original ? buildOriginalFilename(now, original.type) : '';
      const result = await deliverPair(blob, filename, original, originalFilename);
      reportPairResult(result, { clear: true });
    } catch (err) {
      console.error('Unduh gagal:', err);
      toast(`Gagal membuat file JPG: ${errText(err)}.`, 'error');
    } finally {
      state.busy = null;
      syncActionButtons();
    }
  }

  // Unduh satu file saja (fallback bila browser memblokir unduhan ganda).
  async function handleDownloadSingle(kind) {
    if (state.busy) return;
    if (!state.photo) {
      toast('Ambil foto terlebih dahulu.', 'error');
      return;
    }
    const now = new Date();
    if (kind === 'original') {
      const original = state.photo.file instanceof Blob ? state.photo.file : null;
      if (!original) {
        toast('File foto asli tidak tersedia. Muat ulang foto lalu coba lagi.', 'error');
        return;
      }
      const res = await saveFile(original, buildOriginalFilename(now, original.type));
      reportSingleResult(res, 'Foto asli tanpa watermark diunduh.', 'Foto asli tanpa watermark tersimpan.');
      return;
    }
    if (!state.position) {
      toast('GPS belum terkunci. Tunggu badge "GPS Terkunci" lalu coba lagi.', 'error');
      return;
    }
    state.busy = 'download-wm';
    syncActionButtons();
    try {
      const { blob } = await composeBlob();
      const res = await saveFile(blob, buildFilename(now));
      if (res.status === 'saved' || res.status === 'anchor') {
        const msg = res.status === 'saved' ? 'Foto ber-watermark tersimpan.' : 'Foto ber-watermark diunduh.';
        const cleared = clearNoteAfterFinal();
        toast(cleared ? `${msg} Catatan dikosongkan (tidak dikunci).` : msg, 'success');
      } else {
        reportSingleResult(res, '', '');
      }
    } catch (err) {
      console.error('Unduh gagal:', err);
      toast(`Gagal membuat file JPG: ${errText(err)}.`, 'error');
    } finally {
      state.busy = null;
      syncActionButtons();
    }
  }

  async function handleSave() {
    if (state.busy) return;
    if (!state.photo) {
      toast('Ambil foto terlebih dahulu.', 'error');
      return;
    }
    if (!state.position) {
      toast('GPS belum terkunci. Tunggu badge "GPS Terkunci" lalu coba lagi.', 'error');
      return;
    }
    state.busy = 'save';
    syncActionButtons();
    try {
      const now = new Date();
      const { blob, width, height, info } = await composeBlob();
      const original = state.photo.file instanceof Blob ? state.photo.file : null;
      const record = {
        id: makeId(),
        createdAt: Date.now(),
        blob,
        originalBlob: original,
        originalFilename: original ? buildOriginalFilename(now, original.type) : null,
        width,
        height,
        lat: state.position.lat,
        lng: state.position.lng,
        accuracy: state.position.accuracy,
        address: info.address,
        note: info.note,
        datetimeText: info.datetime,
        usedMapTile: !!info.tile,
        filename: buildFilename(now),
      };
      await dbAdd(record);
      await refreshHistory();
      const cleared = clearNoteAfterFinal();
      toast(
        cleared
          ? 'Foto geotag + asli tersimpan di riwayat offline. Catatan dikosongkan.'
          : 'Foto geotag + asli tersimpan di riwayat offline.',
        'success'
      );
    } catch (err) {
      console.error('Simpan ke riwayat gagal:', err);
      const isQuota = err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || ''));
      if (isQuota) {
        toast('Penyimpanan perangkat penuh. Hapus beberapa foto di tab Riwayat lalu coba lagi.', 'error');
      } else {
        toast(`Gagal menyimpan ke riwayat: ${errText(err)}.`, 'error');
      }
    } finally {
      state.busy = null;
      syncActionButtons();
    }
  }

  // =====================================================================
  // 8. CATATAN, KONEKTIVITAS, TAB, EVENT
  // =====================================================================
  function loadNote() {
    let note = '';
    let locked = false;
    try {
      note = localStorage.getItem(LS_NOTE) || '';
      locked = localStorage.getItem(LS_NOTE_LOCK) === '1';
    } catch (_) { /* localStorage tidak tersedia */ }
    els.noteInput.value = note;
    els.noteLock.checked = locked;
    updateNoteHint();
  }

  function saveNote() {
    try {
      if (els.noteInput.value) localStorage.setItem(LS_NOTE, els.noteInput.value);
      else localStorage.removeItem(LS_NOTE);
    } catch (_) { /* abaikan */ }
  }

  function saveNoteLock() {
    try {
      localStorage.setItem(LS_NOTE_LOCK, els.noteLock.checked ? '1' : '0');
    } catch (_) { /* abaikan */ }
  }

  function updateNoteHint() {
    els.noteHint.textContent = els.noteLock.checked
      ? 'Terkunci: catatan tetap dipakai untuk foto berikutnya.'
      : 'Tidak terkunci: catatan dikosongkan setelah foto diunduh atau disimpan.';
  }

  function handleOnline() {
    state.online = true;
    tile.failedKey = null;
    clearTileRetry();
    updateStatusUI();
    updateLocationUI();
    toast('Koneksi kembali online. Alamat dan peta akan dimuat ulang.', 'info');
    if (state.position) {
      geocodeCurrent(true).catch((err) => console.error('Geocoding error:', err));
      ensureMapTile();
    } else {
      updateMapHint();
    }
    queueRender();
  }

  function handleOffline() {
    state.online = false;
    state.geocodeSeq++; // batalkan hasil geocoding yang masih dalam perjalanan
    clearGeocodeRetry();
    clearTileRetry();
    if (state.position) {
      state.address = OFFLINE_ADDRESS;
      state.addressSource = 'offline';
      state.lastGeocodedPos = null;
    }
    state.mapBitmap = null;
    updateStatusUI();
    updateLocationUI();
    updateMapHint();
    ensureMapTile(); // pakai tile dari cache bila ada; jika tidak, placeholder
    queueRender();
    toast('Koneksi terputus. Mode offline aktif: koordinat tetap direkam.', 'info');
  }

  function switchTab(name) {
    const active = name === 'riwayat' || name === 'atur' ? name : 'kamera';
    const tabs = {
      kamera: [els.tabKamera, els.panelKamera],
      riwayat: [els.tabRiwayat, els.panelRiwayat],
      atur: [els.tabAtur, els.panelAtur],
    };
    for (const [key, [tab, panel]] of Object.entries(tabs)) {
      const on = key === active;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', String(on));
      panel.hidden = !on;
    }
    if (active === 'riwayat') refreshHistory();
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (!window.isSecureContext) return;
    const register = () => {
      navigator.serviceWorker.register('./sw.js').catch((err) => {
        console.warn('Registrasi service worker gagal:', err);
      });
    };
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  }

  function bindEvents() {
    els.tabKamera.addEventListener('click', () => switchTab('kamera'));
    els.tabRiwayat.addEventListener('click', () => switchTab('riwayat'));
    els.tabAtur.addEventListener('click', () => switchTab('atur'));

    els.btnCamera.addEventListener('click', () => els.cameraInput.click());
    els.btnGallery.addEventListener('click', () => els.galleryInput.click());

    const onPick = (event) => {
      const input = event.target;
      const file = input.files && input.files[0];
      input.value = ''; // izinkan memilih file yang sama lagi
      if (file) handleFile(file);
    };
    els.cameraInput.addEventListener('change', onPick);
    els.galleryInput.addEventListener('change', onPick);

    els.btnRefreshGps.addEventListener('click', () => { refreshGps(); });

    els.noteInput.addEventListener('input', () => {
      saveNote();
      queueRender();
    });
    els.noteLock.addEventListener('change', () => {
      saveNoteLock();
      updateNoteHint();
    });

    // Pengaturan watermark (tab Atur).
    els.btnLogoPick.addEventListener('click', () => els.logoInput.click());
    els.logoInput.addEventListener('change', (event) => {
      const input = event.target;
      const file = input.files && input.files[0];
      input.value = '';
      if (file) handleLogoFile(file);
    });
    els.btnLogoRemove.addEventListener('click', removeLogo);
    els.swLogo.addEventListener('change', () => {
      if (els.swLogo.checked && !(settings.logoDataUrl && state.logoImage)) {
        els.swLogo.checked = false;
        toast('Pilih logo terlebih dahulu.', 'info');
        els.logoInput.click();
        return;
      }
      settings.useLogo = els.swLogo.checked;
      settingsChanged();
    });
    els.projectInput.addEventListener('input', () => {
      settings.projectName = els.projectInput.value.slice(0, 80);
      saveSettings();
      queueRender();
    });
    els.swGeotag.addEventListener('change', () => {
      settings.useGeotag = els.swGeotag.checked;
      settingsChanged();
      if (settings.useGeotag) ensureMapTile();
    });
    els.swMap.addEventListener('change', () => {
      settings.useMap = els.swMap.checked;
      settingsChanged();
      if (settings.useMap) ensureMapTile();
    });
    els.selMapPos.addEventListener('change', () => {
      settings.mapPosition = els.selMapPos.value === 'right' ? 'right' : 'left';
      settingsChanged();
    });

    els.btnDownload.addEventListener('click', () => { handleDownload(); });
    els.btnDownloadWm.addEventListener('click', () => { handleDownloadSingle('wm'); });
    els.btnDownloadOriginal.addEventListener('click', () => { handleDownloadSingle('original'); });
    els.btnSave.addEventListener('click', () => { handleSave(); });
    els.historyList.addEventListener('click', (event) => { handleHistoryClick(event); });

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
  }

  // =====================================================================
  // 9. INISIALISASI
  // =====================================================================
  function init() {
    cacheElements();
    state.online = navigator.onLine !== false;
    loadNote();
    loadSettings();
    bindEvents();

    if (!window.isSecureContext) {
      state.insecure = true;
      els.secureWarn.hidden = false;
      els.btnCamera.disabled = true;
      els.btnCamera.title = 'Kamera membutuhkan HTTPS atau localhost';
    }

    renderPermWarn();
    updateStatusUI();
    updateLocationUI();
    updateMapHint();
    updateQueueUI();
    syncActionButtons();
    applySettingsUI();
    restoreLogo();

    refreshHistory();
    registerServiceWorker();
    startGeolocation();
  }

  init();
})();
