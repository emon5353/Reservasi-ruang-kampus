# Backend Reservasi Ruang Kampus (Increment 5, bagian Arzeti)

REST API (JSON) + database SQLite + penyajian berkas antarmuka. Tanpa library tambahan (hanya modul bawaan Node.js).

## Menjalankan
Syarat: Node.js 22.13 atau lebih baru (pada 22.5–22.12 tambahkan `--experimental-sqlite`). Teruji di Node 22.23.5.

    cd reservasi-ruang-kampus/server
    npm start                 # buka http://localhost:3000
    npm test                  # 44 uji otomatis

Database otomatis dibuat di `server/data/reservasi.db` beserta 15 ruangan dan dua akun demo
(admin@kampus.ac.id / admin123, mahasiswa@kampus.ac.id / mahasiswa123).

| Variabel | Bawaan | Fungsi |
|---|---|---|
| PORT | 3000 | port server |
| DB_PATH | server/data/reservasi.db | lokasi berkas database |
| SSO_MODE | simulasi | `simulasi` (direktori contoh) atau `oidc` (belum diisi, menunggu data IdP kampus) |
| ADMIN_CANCEL | 0 | `1` mengaktifkan admin membatalkan reservasi yang sudah disetujui |
| COOKIE_SECURE | 0 | `1` bila dipasang di belakang https |
| TZ_NAME | Asia/Jakarta | zona waktu untuk menilai "jam sudah lewat" |

Sebelum dipasang online: ganti kata sandi akun admin dan jangan pakai `SSO_MODE=simulasi`.

## Berkas
- `server.js` : API, pembatasan akses per peran, pengaman CSRF, penyajian berkas statis
- `rules.js`  : aturan bisnis AB-01 s.d. AB-10 (jam operasional, istirahat, durasi, kapasitas, bentrok)
- `auth.js`   : hash kata sandi (scrypt), sesi, modul SSO
- `db.js`     : skema tabel sesuai ERD dan data awal
- `test.js`   : pengujian otomatis

## Endpoint
| Metode dan alamat | Akses | Kebutuhan |
|---|---|---|
| POST /api/auth/register, /login, /sso, /logout; GET /api/auth/me | umum | KF-01, KNF-03 |
| GET /api/rooms | umum | KF-02 |
| GET /api/availability?roomId=&date=&days= | umum (hanya status slot) | KF-05 |
| POST /api/rooms; PUT, DELETE /api/rooms/:id | admin | KF-03, KF-04 |
| GET /api/bookings (mahasiswa: milik sendiri, admin: semua) | login | KF-10, KF-11 |
| POST /api/bookings (termasuk `repeat` dan `count`) | mahasiswa | KF-06, KF-07 |
| POST /api/bookings/decide `{ids, status, reason}` | admin | KF-08 |
| POST /api/bookings/:id/cancel; POST /api/series/:sid/cancel | pemilik (admin bila ADMIN_CANCEL=1) | KF-12 |
| GET /api/notifications; POST /api/notifications/read | login | KF-09 |
| GET /api/audit | admin | KF-13 |
| GET /api/recap?from=&to=&status=&roomId=&format=csv | admin | ekspor rekap |

Kesalahan dikirim sebagai `{error, errors:{field:pesan}}` dengan kode 400/401/403/404/409/429.

## Catatan perbedaan dengan ERD
- Jam disimpan `HH:MM` (teks), waktu keputusan/pembatalan sebagai epoch milidetik.
- `ruangan.id` berupa teks (mengikuti id di app.js, misalnya `d21`).
- `users` ditambah `nim` dan `via_sso`; tabel `seri_reservasi` (pengajuan berulang) dan `sesi` (login) ditambahkan.
- Alasan pembatalan oleh admin memakai kolom `alasan_penolakan`.

## Catatan keamanan
- `POST /api/auth/register` (akun email, kata sandi di-hash scrypt) masih ada untuk pengujian; laporan menyatakan tidak ada akun umum, jadi nonaktifkan endpoint ini sebelum dipasang online.
- Jangan menyertakan berkas database (`server/data/`) atau berkas cookie hasil uji curl dalam pengumpulan.

## Belum termasuk
- app.js belum dihubungkan ke API (masih memakai localStorage; login hanya lewat SSO simulasi, form Daftar dan kata sandi teks biasa sudah dihapus); itu pekerjaan tampilan bersama Natasya (Increment 6).
- Check-in QR belum divalidasi di server.
- SSO asli (OIDC/SAML).
