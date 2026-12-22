# GPS Map Camera

PWA dokumentasi lapangan (survei proyek, kunjungan tim, audit lokasi). Aplikasi menempelkan watermark geotag ke foto langsung di perangkat memakai HTML5 Canvas: tanggal-jam WIB, koordinat GPS, akurasi, alamat hasil reverse geocoding, catatan proyek, nama pekerjaan, logo pengguna, dan mini-map statis. Isi dan tata letak watermark diatur di tab **Atur**. Dibuat dengan HTML, CSS, dan JavaScript murni tanpa framework, tanpa API key, dan siap dipakai offline.

## Alamat aplikasi

Aplikasi sudah dipasang di alamat tetap (HTTPS):

**https://gps-map-camera-41hksa.freebuff.site**

Alamat ini bisa dibuka langsung dari HP tanpa tunnel dan tanpa server laptop. Versi uji (preview): `https://gps-map-camera-41hksa-preview.freebuff.site`.

## Struktur file

```
FotoTag/
├── index.html                  # Kerangka UI: header, tab Kamera/Riwayat/Atur, kartu, preview, riwayat
├── css/
│   └── style.css               # Tema gelap, mobile-first, max-width 480px
├── js/
│   └── app.js                  # GPS, reverse geocoding, canvas watermark, IndexedDB, unduh 2 file/simpan
├── sw.js                       # Service Worker: precache app shell, cache tile OSM, fallback offline
├── manifest.webmanifest        # Manifest PWA (nama, ikon, standalone, start_url)
├── icons/
│   ├── icon-192.png
│   ├── icon-512.png
│   ├── icon-maskable-512.png
│   └── apple-touch-icon-180.png
├── deploy.json                 # Manifest deploy Freebuff Sites (entrypoint, folder dist)
├── site-worker.js              # Worker kecil yang menyajikan file statis situs
└── README.md
```

## Fitur

- **Header** dengan badge status GPS: "Mencari GPS", "GPS Terkunci", "Mode Offline", "Izin GPS Gagal".
- **Kartu Status Lokasi**: koordinat (6 desimal), akurasi (± meter), alamat singkat, tombol "Perbarui GPS".
- **Kartu Catatan Proyek**: catatan tersimpan di `localStorage` + toggle "Kunci Catatan". Bila tidak dikunci, catatan dikosongkan otomatis setelah foto diunduh atau disimpan; bila dikunci, catatan dipakai lagi untuk foto berikutnya.
- **Aksi kamera**: tombol besar "Ambil Foto Kamera" (`input type="file" capture="environment"`) dan "Pilih dari Galeri".
- **Preview & watermark** di kanvas responsif. Output JPG kualitas `0.92`, sisi terpanjang maksimal `1600 px`, orientasi EXIF dihormati.
- **Pengaturan watermark (tab Atur)** — tersimpan di `localStorage` (`gpsmapcamera.watermark`) dan langsung dipakai untuk pratinjau, foto baru dari kamera/galeri, dan file yang diunduh:
  - **Logo sendiri**: sakelar "Pakai Logo di Watermark", tombol "Pilih Logo…"/"Ganti Logo…"/"Hapus Logo". Logo JPG/PNG diperkecil ke sisi terpanjang maks 320 px dan disimpan di perangkat; tampil di kotak putih transparan pada sisi kiri kotak watermark.
  - **Nama pekerjaan**: teks bebas (maks 80 karakter), tampil sebagai baris pertama watermark bila diisi.
  - **Geotag**: sakelar "Pakai Geotag (koordinat & alamat)". Bila mati, baris koordinat dan alamat tidak tampil.
  - **Peta mini**: sakelar "Pakai Peta Mini" dan pilihan "Posisi peta" (Kiri/Kanan). Terpisah dari geotag; bila peta mati, kolom teks memakai lebar penuh.
- **Isi watermark** (kotak gelap semi-transparan, aksen biru di kiri):
  1. Nama pekerjaan (opsional, bold) — dari tab Atur.
  2. Hari, tanggal, jam WIB (`Asia/Jakarta`) — bold.
  3. Koordinat & akurasi (`± meter`) — bila geotag aktif.
  4. Alamat otomatis, maksimal 3 baris + elipsis — bila geotag aktif.
  5. Catatan proyek bila diisi, maksimal 2 baris.
  6. Logo pengguna (opsional) di sisi kiri kotak watermark.
  7. Mini-map dari tile OpenStreetMap (zoom 16) dengan pin di kiri atau kanan; saat offline atau tile gagal dimuat diganti placeholder "Peta offline".
- **Hasil 2 file**: tombol "Unduh 2 Foto (Geotag + Asli)" mengunduh dua file sekaligus:
  1. `gps-map-camera_YYYYMMDD_HHMMSS.jpg` — foto ber-watermark geotag (JPG kualitas 0.92, sisi terpanjang maksimal 1600 px).
  2. `gps-map-camera_YYYYMMDD_HHMMSS_asli.jpg` — foto asli tanpa watermark, memakai file asli dari kamera/galeri (ekstensi mengikuti jenis file: `.jpg`, `.png`, `.webp`, atau `.gif`).
  Kedua unduhan dipicu langsung dalam satu ketukan (tanpa `setTimeout`). Bila browser meminta izin unduhan ganda, pilih Izinkan.
  - **Chrome Android & Chrome/Edge desktop** (punya `showSaveFilePicker`): setiap file ditulis lewat dialog **Simpan** bawaan sistem (DocumentsUI di Android), bukan tautan `blob:`. Nama file sudah terisi dan folder bawaan adalah **Download**; tekan **SIMPAN** untuk file pertama, dialog kedua muncul otomatis untuk foto asli dengan akhiran `_asli`. Ini dipakai karena Chrome Android 159 gagal menyimpan unduhan dari `blob:`/`data:` URL (pesan "download gagal", tidak ada file di folder Download).
  - **Browser lain** (Safari iOS, Firefox): memakai tautan unduhan biasa (`blob:` + atribut `download`).
- **Tombol cadangan**: "Unduh Geotag Saja" dan "Unduh Asli Saja" mengunduh satu file per ketukan. Pakai bila browser HP (misalnya Safari iPhone) atau pengaturan "Automatic downloads" hanya mengizinkan satu file per ketukan. Tombol "Unduh Geotag Saja" butuh GPS terkunci; "Unduh Asli Saja" tidak butuh GPS dan tidak mengosongkan catatan.
- **Tombol simpan**: "Simpan ke Riwayat Offline" menyimpan kedua file (ber-watermark dan asli) ke IndexedDB.
- **Tab Riwayat**: daftar foto tersimpan di IndexedDB, badge jumlah antrean, tombol "Unduh Ulang" (mengunduh lagi kedua file), "Unduh Asli" (satu file asli saja), dan "Hapus" per item. Tersedia juga info antrean di tab Kamera.
- **Offline-first**: app shell di-precache Service Worker; tile peta disimpan di cache terpisah; reverse geocoding Nominatim tidak di-cache dan otomatis menampilkan "Mode Offline (Koordinat saja)" saat koneksi putus.

## Menjalankan secara lokal

Kamera dan GPS browser hanya aktif di **HTTPS** atau **localhost**. Jangan buka `index.html` lewat `file://` atau IP HTTP biasa.

```bash
# Opsi 1: Node
npx serve .

# Opsi 2: Python
python -m http.server 8080
```

Lalu buka `http://localhost:8080` di desktop.

### Deploy ke Freebuff Sites (dipakai alamat tetap di atas)

Situs hanya menerima file statis, tidak menjalankan `git` atau Node. Alurnya:

1. Salin app shell ke folder `dist/` (folder ini diabaikan git):

   ```bash
   rm -rf dist && mkdir -p dist
   cp index.html manifest.webmanifest sw.js dist/
   cp -r css js icons dist/
   ```

2. Deploy lewat panel **Sites** di Freebuff Desktop (site **GPS Map Camera**) atau minta agen: `sites deploy` dengan `manifestPath: "deploy.json"`.

`deploy.json` memakai `site-worker.js` sebagai entrypoint dan `dist/` sebagai folder aset. Ulangi langkah 1 setiap kali file aplikasi berubah, lalu deploy ulang. Naikkan `VERSION` di `sw.js` agar HP mengambil file baru.

### Deploy ke GitHub Pages

GitHub Pages di akun GitHub Free hanya jalan di repo **publik**; repo privat butuh GitHub Pro. Bila repo ini dijadikan publik:

1. Buka **Settings → Pages**, pilih **Deploy from a branch**, branch `main`, folder `/ (root)`.
2. Buka `https://cahya42.github.io/FotoTag/`. Semua path memakai path relatif (`./`), jadi tetap berfungsi di subfolder.

## Instal ke layar utama

- **Android (Chrome/Edge)**: buka URL HTTPS → menu ⋮ → **Install app / Tambahkan ke layar utama**.
- **iPhone (Safari)**: buka URL HTTPS → tombol Bagikan → **Tambah ke Layar Utama**.
- **Desktop (Chrome/Edge)**: ikon install di bilah alamat.

### Registrasi Service Worker

Service Worker didaftarkan otomatis oleh `js/app.js` (`registerServiceWorker()`):

```js
navigator.serviceWorker.register('./sw.js');
```

Pendaftaran hanya berjalan di secure context (HTTPS/localhost). Saat pertama kali online, `sw.js` menyimpan app shell ke cache `gps-map-camera-shell-v1.4.0`. Setelah itu aplikasi bisa dibuka tanpa internet. Bila file app shell diubah, naikkan konstanta `VERSION` di `sw.js` agar cache lama dibersihkan.

## Aturan teknis & penanganan kasus khusus

| Kasus | Perilaku |
| --- | --- |
| Foto lebih besar dari 1600 px | Diperkecil proporsional ke sisi terpanjang 1600 px, info ukuran tampil di bawah preview. |
| GPS belum terkunci | Tombol unduh/simpan menampilkan pesan "GPS belum terkunci…"; watermark memakai status lokasi saat itu. |
| Izin lokasi ditolak | Badge "Izin GPS Gagal", panel peringatan berisi langkah perbaikan, tombol "Perbarui GPS" tetap bisa dipakai. |
| Offline | Badge "Mode Offline", alamat menjadi "Mode Offline (Koordinat saja)", mini-map memakai tile cache atau placeholder. Saat online kembali, alamat & peta dimuat ulang otomatis. |
| Nominatim error/timeout | Timeout 8 detik via `AbortController`; alamat menjadi "Alamat gagal dimuat… (Koordinat saja)" atau pesan timeout. Tidak ada API key palsu; endpoint publik tanpa kunci. |
| Tile peta gagal | Timeout 6 detik, mini-map memakai placeholder, status di kartu preview: "Mini-map gagal dimuat". |
| Penyimpanan penuh | Pesan "Penyimpanan perangkat penuh…" dan saran menghapus foto di tab Riwayat. Riwayat menyimpan 2 file per foto (ber-watermark + asli), jadi ruang yang dipakai lebih besar. |
| Unduhan ganda diblokir browser | Foto ber-watermark tetap terunduh lebih dulu. Izinkan unduhan ganda (Chrome/Edge: izin "Automatic downloads"), lalu pakai tombol "Unduh Asli Saja" atau "Unduh Geotag Saja". Di tab Riwayat tersedia "Unduh Asli". |
| Chrome Android gagal unduh `blob:` | Chrome Android 159 menolak unduhan dari `blob:`/`data:` (pesan "1 download gagal"). Aplikasi otomatis memakai `showSaveFilePicker` (dialog Simpan sistem) di Chrome, jadi dua file tetap tersimpan ke folder Download dengan nama benar. |
| Dialog Simpan ditutup di tengah jalan | Foto ber-watermark sudah tersimpan dan tetap aman; aplikasi memberi tahu bahwa foto asli belum disimpan. Tekan "Unduh Asli Saja" atau "Unduh Ulang" untuk mengulang. |
| Safari iPhone | Dua unduhan dipicu dalam satu ketukan. Safari menampilkan dialog konfirmasi unduhan untuk tiap file; ketuk Download/Unduh. Bila hanya satu file yang masuk, pakai tombol "Unduh Geotag Saja" atau "Unduh Asli Saja". |
| HTTP (bukan HTTPS) | Peringatan tampil, tombol kamera dinonaktifkan; galeri & riwayat tetap bekerja. |
| File bukan gambar | Pesan error jelas, foto sebelumnya tidak hilang. |

## Sumber data publik

- Reverse geocoding: `https://nominatim.openstreetmap.org/reverse` (OpenStreetMap Nominatim).
- Tile mini-map: `https://tile.openstreetmap.org/{z}/{x}/{y}.png` dengan atribusi `© OpenStreetMap`.

Keduanya layanan publik tanpa kunci. Untuk pemakaian berat/komersial, ikuti kebijakan penggunaan masing-masing layanan atau ganti dengan penyedia berbayar.
