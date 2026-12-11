'use strict';
// Database relasional (SQLite bawaan Node.js) sesuai ERD (Gambar 7.2 pada laporan):
// users, ruangan, reservasi, notifikasi, approval_log, ditambah seri_reservasi (pengajuan berulang)
// dan sesi (login). Tidak butuh library tambahan.
const { DatabaseSync } = require('node:sqlite');
const { hashPassword } = require('./auth');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  email       TEXT PRIMARY KEY,
  nama        TEXT NOT NULL,
  organisasi  TEXT NOT NULL DEFAULT 'Pribadi',
  password    TEXT NOT NULL,                       -- hash scrypt, bukan teks biasa (KNF-03)
  role        TEXT NOT NULL CHECK (role IN ('mahasiswa','admin')),
  nim         TEXT,                                -- terisi bila masuk lewat SSO
  via_sso     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ruangan (
  id               TEXT PRIMARY KEY,
  nama_ruangan     TEXT NOT NULL UNIQUE COLLATE NOCASE,
  gedung           TEXT NOT NULL,
  jenis_ruangan    TEXT NOT NULL CHECK (jenis_ruangan IN ('Diskusi','Rapat','Kelas','Aula')),
  kapasitas        INTEGER NOT NULL CHECK (kapasitas BETWEEN 1 AND 500),
  fasilitas        TEXT NOT NULL DEFAULT '',       -- dipisah koma
  hari_operasional TEXT NOT NULL,                  -- angka hari dipisah koma (0=Minggu ... 6=Sabtu)
  jam_buka         TEXT NOT NULL,                  -- 'HH:MM'
  jam_tutup        TEXT NOT NULL,
  foto             TEXT
);
CREATE TABLE IF NOT EXISTS seri_reservasi (
  id             TEXT PRIMARY KEY,
  email_pemohon  TEXT NOT NULL REFERENCES users(email),
  ruangan_id     TEXT REFERENCES ruangan(id) ON DELETE SET NULL,
  pola           TEXT NOT NULL CHECK (pola IN ('weekly','biweekly')),
  jumlah         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reservasi (
  id                TEXT PRIMARY KEY,
  email_pemohon     TEXT NOT NULL REFERENCES users(email),
  ruangan_id        TEXT REFERENCES ruangan(id) ON DELETE SET NULL,
  tanggal           TEXT NOT NULL,                 -- 'YYYY-MM-DD'
  jam_mulai         TEXT NOT NULL,                 -- 'HH:MM'
  jam_selesai       TEXT NOT NULL,
  keperluan         TEXT NOT NULL,
  jumlah_peserta    INTEGER NOT NULL CHECK (jumlah_peserta >= 1),
  status            TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','cancelled')),
  alasan_penolakan  TEXT NOT NULL DEFAULT '',      -- juga dipakai untuk alasan admin saat membatalkan
  diputuskan_oleh   TEXT REFERENCES users(email),
  waktu_keputusan   INTEGER,                       -- epoch milidetik
  waktu_pembatalan  INTEGER,
  dibuat_pada       INTEGER NOT NULL,
  seri_id           TEXT REFERENCES seri_reservasi(id),
  seri_no           INTEGER
);
CREATE INDEX IF NOT EXISTS idx_reservasi_ruang_tgl ON reservasi (ruangan_id, tanggal);
CREATE INDEX IF NOT EXISTS idx_reservasi_pemohon ON reservasi (email_pemohon);
CREATE TABLE IF NOT EXISTS notifikasi (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  email_penerima  TEXT NOT NULL REFERENCES users(email),
  jenis           TEXT NOT NULL,                   -- pending | approved | rejected | cancelled
  teks            TEXT NOT NULL,
  rincian         TEXT NOT NULL DEFAULT '',
  sudah_dibaca    INTEGER NOT NULL DEFAULT 0,
  dibuat_pada     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS approval_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  waktu       INTEGER NOT NULL,
  admin_email TEXT NOT NULL REFERENCES users(email),
  admin_nama  TEXT NOT NULL,
  aksi        TEXT NOT NULL,
  rincian     TEXT NOT NULL DEFAULT '',
  keterangan  TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sesi (
  token_hash   TEXT PRIMARY KEY,
  email        TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  kedaluwarsa  INTEGER NOT NULL
);
`;

const MON_FRI = [1, 2, 3, 4, 5], MON_SAT = [1, 2, 3, 4, 5, 6];
// 15 ruangan awal, sama dengan DEFAULT_ROOMS di app.js (Gedung A, B, C)
const ROOMS = [
  ['d11', 'Ruang Diskusi A1.1', 'Gedung A', 'Diskusi', 4, ['Papan tulis', 'AC'], MON_SAT],
  ['d12', 'Ruang Diskusi A1.2', 'Gedung A', 'Diskusi', 5, ['Papan tulis', 'AC', 'Colokan meja'], MON_SAT],
  ['baca', 'Ruang Belajar Kelompok A1.3', 'Gedung A', 'Diskusi', 12, ['Papan tulis', 'AC', 'Colokan meja'], MON_SAT],
  ['d21', 'Ruang Diskusi A2.1', 'Gedung A', 'Diskusi', 10, ['Papan tulis', 'AC', 'Colokan meja'], MON_SAT],
  ['d22', 'Ruang Diskusi A2.2', 'Gedung A', 'Diskusi', 10, ['Papan tulis', 'AC', 'Colokan meja'], MON_SAT],
  ['lab', 'Lab Presentasi A3.1', 'Gedung A', 'Kelas', 30, ['Proyektor', 'Sound system', 'AC'], MON_FRI],
  ['d13', 'Ruang Diskusi B1.1', 'Gedung B', 'Diskusi', 8, ['Papan tulis', 'AC'], MON_SAT],
  ['d14', 'Ruang Diskusi B1.2', 'Gedung B', 'Diskusi', 6, ['Papan tulis', 'AC'], MON_SAT],
  ['mm', 'Studio Multimedia B2.1', 'Gedung B', 'Kelas', 16, ['Proyektor', 'Sound system', 'Colokan meja'], MON_FRI],
  ['r34', 'Ruang Rapat B3.1', 'Gedung B', 'Rapat', 20, ['Proyektor', 'AC', 'Video conference'], MON_FRI],
  ['aula', 'Aula Mini C1.1', 'Gedung C', 'Aula', 60, ['Panggung kecil', 'Sound system', 'Proyektor'], MON_SAT],
  ['sem', 'Ruang Seminar C1.2', 'Gedung C', 'Aula', 40, ['Proyektor', 'Sound system', 'AC'], MON_FRI],
  ['kb', 'Ruang Kuliah Besar C2.1', 'Gedung C', 'Kelas', 40, ['Proyektor', 'AC', 'Colokan meja'], MON_FRI],
  ['r21', 'Ruang Rapat C2.2', 'Gedung C', 'Rapat', 15, ['Proyektor', 'AC', 'Video conference'], MON_FRI],
  ['sid', 'Ruang Sidang C3.1', 'Gedung C', 'Rapat', 14, ['Proyektor', 'AC', 'Video conference'], MON_FRI]
];

function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  seed(db);
  return db;
}

function seed(db) {
  const hasRooms = db.prepare('SELECT COUNT(*) AS n FROM ruangan').get().n;
  if (!hasRooms) {
    const ins = db.prepare('INSERT INTO ruangan (id, nama_ruangan, gedung, jenis_ruangan, kapasitas, fasilitas, hari_operasional, jam_buka, jam_tutup) VALUES (?,?,?,?,?,?,?,?,?)');
    ROOMS.forEach((r) => ins.run(r[0], r[1], r[2], r[3], r[4], r[5].join(','), r[6].join(','), '08:00', '17:00'));
  }
  const hasUsers = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (!hasUsers) {
    // Akun demo dari laporan (bagian 8). GANTI kata sandi admin sebelum dipasang online.
    const ins = db.prepare('INSERT INTO users (email, nama, organisasi, password, role) VALUES (?,?,?,?,?)');
    ins.run('admin@kampus.ac.id', 'Admin Ruang', 'Biro Akademik', hashPassword('admin123'), 'admin');
    ins.run('mahasiswa@kampus.ac.id', 'Rani Pratama', 'HMTI', hashPassword('mahasiswa123'), 'mahasiswa');
  }
}

module.exports = { openDb };
