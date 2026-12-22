# Paanz Remote

Kendalikan komputer Windows dari HP (iOS/Android) atau laptop lain: buka/matikan/restart aplikasi, mirror layar, kirim input, atur daya — semua lewat browser.

| Bagian | Folder | Dijalankan di |
|---|---|---|
| Dashboard (web statis, gaya liquid glass iOS) | `web/` | Vercel **atau** langsung dari agent |
| Agent device (Node, tanpa dependensi) | `agent/` | Komputer yang mau dikontrol |

Butuh **Node.js 18.17+**. Tidak ada `npm install`.

---

## 1. Daftar akun & sambung device (sekali saja)

```bat
cd agent
node cli.mjs setup        :: daftar: nama akun, user, password device
node cli.mjs start        :: agent jalan
node cli.mjs pair         :: link sambung untuk HP (sekali pakai, 10 menit)
```

Buka link dari `pair` di HP: **langsung masuk tanpa ngetik password**, dan tetap tersambung **30 hari** (token diperpanjang otomatis selama dipakai). Password tidak pernah keluar dari device; yang dikirim hanya hash.

Masuk manual tetap bisa: akun + user + password yang sama dengan saat `setup`. Browser menghitung `sha256(salt|akun|user|password)` dan mengirim hasilnya saja.

## 2. Jarak jauh (di luar wifi rumah)

1. Install **Tailscale** (gratis) di device dan HP, login akun sama.
2. Di device: `tailscale serve --https=443 8712`
3. Di device: `node cli.mjs pair` — pakai link nomor 2 (Vercel), atau tambahkan `https://nama-device.<tailnet>.ts.net` di halaman Device.

Sertifikat Tailscale valid, jadi halaman HTTPS boleh menghubungi device.

## 3. Mirror layar — izin sekali, aktif selamanya

Mirror native mulai otomatis saat agent hidup. Kalau antivirus memblokirnya (`capture.ps1` dianggap stealer), cukup **sekali**:

- Di dashboard: tab Layar → tombol **Izin sekali, aktif selamanya** (muncul saat mirror diblok). Satu jendela UAC di device, selesai.
- Atau di device: `node cli.mjs allow-mirror`.

Itu mengecualikan folder `agent/` dari Windows Defender — folder aplikasi sendiri, bukan bypass apa pun. Cadangan: tombol **Bagikan layar dari device ini** (Chrome `getDisplayMedia`).

## 4. Layar kunci

Panel Layar → **Buka layar kunci**: agent mengetik password lalu memeriksa desktop aktif. Windows memakai Secure Desktop, jadi kalau ditolak, pakai **Jangan kunci layar** di tab Sistem — itu jalur paling andal sehari-hari.

## 5. Keamanan

- Password tidak pernah dikirim mentah; HP menyimpan token, bukan password.
- Token acak 48 char, TTL 30 hari + perpanjangan otomatis, diikat sesi; header `Authorization` atau `?t=` untuk `<img>`.
- Link pairing sekali pakai, 10 menit, dan dihapus dari address bar setelah dibuka.
- CORS hanya untuk dashboard resmi; semua respons membawa CSP, `no-referrer`, `nosniff`.
- Salah 5 kali dari satu IP → diblok sementara (429). Semua aksi tercatat di `GET /api/log`.
- Config (termasuk password Windows untuk unlock) ada di `~/.paanz-remote` (atau `PAANZ_REMOTE_HOME`), tidak pernah masuk repo.

## 6. Cek sendiri

```bat
node tools/verify.mjs      :: cek statis
set PR_URL=http://127.0.0.1:8712 & set PR_ACCOUNT=... & set PR_USER=... & set PR_PASS=...
node tools/live-check.mjs  :: 22 cek HTTP ke agent yang jalan
```

## 7. Struktur

```
web/     index.html, app.js, styles.css, sha256.js, manifest, ikon
agent/   server.mjs, cli.mjs, lib/ (core, apps, mirror), win/ (act, apps, capture, allow, install .ps1)
tools/   verify.mjs, live-check.mjs, build-web.mjs
```

`dist/` hasil `npm run build` khusus deploy Vercel — tidak ikut commit.

## 8. Troubleshooting

| Gejala | Solusi |
|---|---|
| HP tidak bisa konek | Beda wifi / firewall. `node cli.mjs install` bikin rule firewall, atau pakai Tailscale. |
| Login "user atau akun tidak sama" | Harus persis sama dengan saat `setup`. |
| Ikon aplikasi jadi huruf | Store app tanpa logo; tekan muat-ulang daftar aplikasi. |
| Mirror hitam/mati | Tab Layar → **Izin sekali, aktif selamanya**, atau `node cli.mjs allow-mirror`. |
| Buka layar kunci gagal terus | Secure Desktop. Pakai **Jangan kunci layar**. |
| Vercel 404 | Build belum selesai / project belum terhubung ke repo. |
