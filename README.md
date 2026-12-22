# Paanz Remote

Kendalikan komputer Windows dari HP (iOS/Android) atau laptop lain: **hidupkan/matikan/restart aplikasi**, **buka aplikasi apa pun yang ada di device** (ikonnya diambil asli dari device), **mirror layar**, **kirim input**, dan **atur daya** — semua lewat browser, tanpa aplikasi tambahan.

Dua bagian:

| Bagian | Folder | Dijalankan di |
|---|---|---|
| Dashboard (web statis, tanpa build) | `web/` | Vercel **atau** langsung dari agent |
| Agent device (Node, tanpa dependensi) | `agent/` | Komputer yang mau dikontrol |

Butuh **Node.js 18.17+** di device. Tidak ada `npm install` — agent cuma pakai modul bawaan Node.

---

## 1. Setup di device (Windows)

```bat
cd agent
node cli.mjs setup      :: isi nama akun, user, password device, port
node cli.mjs start      :: agent jalan + alamat tampil di terminal
node cli.mjs url        :: lihat alamat LAN untuk dibuka dari HP
node cli.mjs status     :: cek agent hidup & fiturnya
node cli.mjs install    :: autostart (scheduled task "PaanzRemote", auto-restart)
node cli.mjs uninstall  :: hapus autostart
```

`setup` menyimpan config di `%LOCALAPPDATA%\PaanzRemote\config.json` (atau `PAANZ_REMOTE_HOME` kalau di-set). Yang disimpan adalah **hash** `sha256(salt|akun|user|password)`, bukan passwordnya. Password Windows untuk buka layar kunci disimpan terpisah dan tidak pernah dikirim ke browser.

## 2. Buka dari HP / laptop lain

**A. Satu wifi (paling cepat)**
Buka `http://IP-device:8712` di browser HP. Agent sudah menyajikan dashboard-nya sendiri, jadi tidak perlu Vercel.

**B. Lewat internet (Tailscale, gratis)**
1. Install Tailscale di device dan di HP, login akun Google yang sama.
2. Di device: `tailscale serve --https=443 8712`
3. Di HP, buka dashboard Vercel lalu tambahkan device `https://nama-device.<tailnet>.ts.net`.

Sertifikat Tailscale valid, jadi halaman HTTPS boleh menghubungi device.

**C. Dashboard dari Vercel**
Situs ini hanya berisi tampilan; semua aksi tetap ke alamat device yang diketik di halaman **Device**.

## 3. Aturan akun sama

Device dan pengendali wajib **nama akun + user + password yang sama**. Browser menghitung `sha256(salt|akun|user|password)` dan mengirim hasilnya saja — password mentah tidak pernah lewat jaringan. Salah 5 kali dari satu IP → diblok sementara (429).

Setelah login dapat token 12 jam. Tanpa token, semua `/api/*` dan `/icons/*` balas 401; halaman login sendiri tetap terbuka supaya HP bisa mulai dari nol.

## 4. Layar kunci

Panel **Layar → Buka layar kunci**: agent menekan Enter, mengetik password (dari input atau dari config), lalu Enter lagi, dan membaca ulang desktop aktif untuk memastikan apakah benar-benar terbuka.

Jujur: layar kunci Windows memakai **Secure Desktop**. Input sintetis dari proses biasa sering ditolak. Kalau diblok, pesan di panel memberi tahu penyebabnya (butuh service yang jalan sebagai SYSTEM). Tombol **Tahan tetap terjaga** dan **Jangan kunci layar** di tab Sistem mencegah layar terkunci sejak awal — itu jalur yang paling andal dipakai sehari-hari.

## 5. Mirror layar

Dua jalur, otomatis:

1. **Native** — `agent/win/capture.ps1` merekam layar jadi JPEG dan mengalirkannya lewat satu proses PowerShell (bingkai `PRF1`).
2. **Kirim-bingkai dari browser** — di device, tekan **Bagikan layar dari device ini** (Chrome `getDisplayMedia`), atau di HP pakai **Mulai cermin HP**. Bingkai dikirim ke `POST /api/mirror/push` dan diteruskan ke pengendali.

### Kalau mirror native mati

Antivirus/Windows Defender sering menandai skrip perekam layar sebagai perilaku stealer:

```
This script has been blocked by your antivirus software
```

Ini bukan bug kode. Solusinya tambahkan folder `agent\` ke pengecualian Windows Security:

**Windows Security → Virus & threat protection → Manage settings → Exclusions → Add an exclusion → Folder**, isi `D:\...\Paanz-Remote\agent`, lalu nyalakan ulang mirror. Panel Layar juga otomatis menampilkan tombol **Bagikan layar dari device ini** sebagai cadangan kalau jalur native diblok.

## 6. Batasan platform (jujur)

- **Windows** — kontrol penuh: daftar aplikasi + ikon asli, buka/matikan/restart, mirror, input, clipboard, daya.
- **Android** — jadi pengendali, dan bisa di-mirror ke device lain lewat Chrome (Share screen). Android tidak mengizinkan browser menjalankan aplikasi pihak ketiga, jadi kontrol penuh butuh APK pendamping.
- **iPhone/iPad** — jadi pengendali (Safari → Add to Home Screen). iOS tidak mengizinkan browser membaca layar atau mengendalikan app, jadi iPhone tidak bisa di-mirror/dikontrol tanpa app native.
- **Shutdown/restart** butuh izin; agent pakai `shutdown.exe` sebagai cadangan kalau `Stop-Computer` ditolak.

## 7. Keamanan

- Password tidak pernah dikirim mentah; yang dikirim hash dengan salt device.
- Token acak 48 char, TTL 12 jam, diikat ke IP; header `Authorization` atau `?t=` untuk `<img>`.
- File statis tidak bisa keluar dari `web/` (`../` → 403), dan `/icons/<id>` memaksa id hex 12 char.
- Config (termasuk password Windows untuk unlock) ada di `%LOCALAPPDATA%\PaanzRemote`, tidak pernah masuk repo.
- Semua aksi tercatat di `GET /api/log` (60+ entri terakhir) untuk audit cepat.

## 8. Cek sendiri

```bat
node tools/verify.mjs      :: 10 cek statis: hash sha256, parse PowerShell, DOM, aset
node tools/live-check.mjs  :: 20 cek HTTP ke agent yang jalan
```

`live-check` butuh env (tidak ada yang dicetak):

```bat
set PR_URL=http://127.0.0.1:8712
set PR_ACCOUNT=nama-akun
set PR_USER=user
set PR_PASS=password
node tools/live-check.mjs
```

## 9. Struktur

```
web/     index.html, app.js, styles.css, sha256.js, manifest, ikon
agent/   server.mjs, cli.mjs, lib/ (core, apps, mirror), win/ (act, apps, capture, install .ps1)
tools/   verify.mjs, live-check.mjs, build-web.mjs, make-icons.ps1
```

`dist/` hasil `npm run build` khusus untuk deploy Vercel — tidak ikut commit.

## 10. Troubleshooting

| Gejala | Penyebab & solusi |
|---|---|
| HP tidak bisa konek `http://IP:8712` | Beda wifi / firewall. `node cli.mjs install` membuat rule firewall (profil Private); atau pakai Tailscale. |
| Muncul "device belum di-setup" | Jalankan `node cli.mjs setup` di device. |
| Login "user atau akun tidak sama" | Nama akun dan user harus persis sama dengan yang di-setup di device. |
| Ikon aplikasi jadi huruf | Device Store app tanpa aset logo; tekan muat-ulang daftar aplikasi. |
| Mirror hitam/mati | Antivirus blokir `capture.ps1` → lihat bagian 5, atau pakai kirim-bingkai. |
| Buka layar kunci gagal terus | Secure Desktop. Pakai **Jangan kunci layar** atau jalankan agent sebagai SYSTEM. |
| Vercel 404 | Build belum selesai / project belum terhubung ke repo. Cek `dist/` dan Settings → Git. |
