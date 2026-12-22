/*
 * GPS Map Camera — Service Worker (offline-first app shell).
 *
 * Strategi:
 * - App shell (HTML, CSS, JS, manifest, ikon): precache saat install.
 *   Navigasi: network-first, fallback ke index.html di cache (bekerja offline).
 *   Aset statis same-origin: cache-first + pembaruan di latar belakang.
 * - Tile OpenStreetMap (tile.openstreetmap.org): cache-first, disimpan ke
 *   cache terpisah (maks 60 tile) agar mini-map tetap tampil saat offline.
 * - Nominatim (reverse geocoding): tidak di-cache; selalu lewat jaringan.
 *   Jika offline, halaman menampilkan "Mode Offline (Koordinat saja)".
 *
 * Naikkan VERSION setiap kali file app shell berubah agar cache diperbarui.
 */
const VERSION = 'v1.3.0';
const SHELL_CACHE = `gps-map-camera-shell-${VERSION}`;
const TILE_CACHE = 'gps-map-camera-tiles-v1';
const MAX_TILES = 60;

const SHELL_ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon-180.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('gps-map-camera-shell-') && key !== SHELL_CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  // Tile peta: cache-first agar mini-map bisa dipakai offline.
  if (url.hostname === 'tile.openstreetmap.org') {
    event.respondWith(handleTile(req));
    return;
  }

  // Origin lain (Nominatim, CDN, dll.): biarkan lewat jaringan seperti biasa.
  if (url.origin !== self.location.origin) return;

  // Navigasi halaman: network-first, fallback ke app shell di cache.
  if (req.mode === 'navigate') {
    event.respondWith(handleNavigate(req));
    return;
  }

  event.respondWith(handleAsset(req));
});

async function handleNavigate(req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      cache.put('./index.html', fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch (_) {
    const cached = (await cache.match('./index.html')) || (await cache.match('./'));
    if (cached) return cached;
    return new Response(
      '<!DOCTYPE html><meta charset="utf-8"><title>GPS Map Camera — Offline</title><p style="font-family:sans-serif;padding:16px">Aplikasi belum tersimpan untuk offline. Sambungkan internet lalu muat ulang halaman.</p>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

async function handleAsset(req) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(req, { ignoreSearch: true });
  if (cached) {
    // Perbarui cache di latar belakang tanpa menahan respons.
    fetch(req)
      .then((res) => {
        if (res && res.ok) return cache.put(req, res.clone());
      })
      .catch(() => {});
    return cached;
  }
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch (_) {
    return new Response('Offline', { status: 503, statusText: 'Offline' });
  }
}

async function handleTile(req) {
  const cache = await caches.open(TILE_CACHE);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && res.ok) {
      await cache.put(req, res.clone());
      await trimTileCache(cache);
    }
    return res;
  } catch (_) {
    return new Response('', { status: 504, statusText: 'Tile Offline' });
  }
}

async function trimTileCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_TILES) return;
  const excess = keys.length - MAX_TILES;
  for (let i = 0; i < excess; i++) {
    await cache.delete(keys[i]);
  }
}
