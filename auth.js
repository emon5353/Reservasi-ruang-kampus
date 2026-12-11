'use strict';
// Kata sandi (hash), sesi login, dan modul login kampus (SSO).
const crypto = require('node:crypto');

/* ---------- Hash kata sandi (KNF-03) ---------- */
const N = 16384; // biaya scrypt
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 64, { N, r: 8, p: 1 });
  return ['scrypt', N, salt.toString('hex'), h.toString('hex')].join('$');
}
function verifyPassword(pw, stored) {
  const p = String(stored || '').split('$');
  if (p.length !== 4 || p[0] !== 'scrypt') return false; // termasuk akun SSO ('!sso'), tidak bisa masuk dengan sandi
  const want = Buffer.from(p[3], 'hex');
  const got = crypto.scryptSync(String(pw), Buffer.from(p[2], 'hex'), want.length, { N: +p[1], r: 8, p: 1 });
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/* ---------- Sesi ---------- */
const SESSION_MS = 7 * 24 * 3600 * 1000;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
function createSession(db, email) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sesi (token_hash, email, kedaluwarsa) VALUES (?,?,?)').run(sha(token), email, Date.now() + SESSION_MS);
  return token;
}
function userFromToken(db, token) {
  if (!token) return null;
  const s = db.prepare('SELECT email, kedaluwarsa FROM sesi WHERE token_hash = ?').get(sha(token));
  if (!s) return null;
  if (s.kedaluwarsa < Date.now()) { destroySession(db, token); return null; }
  return db.prepare('SELECT email, nama, organisasi, role, nim, via_sso FROM users WHERE email = ?').get(s.email) || null;
}
function destroySession(db, token) { if (token) db.prepare('DELETE FROM sesi WHERE token_hash = ?').run(sha(token)); }

/* ---------- Login kampus (SSO) ----------
   Antarmukanya sama dengan SSO.login() di app.js: login(id, pass) -> profil.
   Mode 'simulasi' memakai direktori contoh (sama dengan CAMPUS_DIRECTORY di app.js) karena layanan
   login kampus yang sesungguhnya belum ditentukan (lihat B.2.5). Untuk SSO asli (OIDC/SAML),
   isi fungsi pada mode 'oidc' setelah pihak kampus memberi alamat IdP, client id, dan secret. */
const CAMPUS_DIRECTORY = [
  { id: '2210511001', pass: 'mhs123', email: 'mahasiswa@kampus.ac.id', name: 'Rani Pratama', unit: 'Teknik Informatika', title: 'Mahasiswa' },
  { id: '2210511002', pass: 'mhs123', email: 'dewi@kampus.ac.id', name: 'Dewi Anggraini', unit: 'Sistem Informasi', title: 'Mahasiswa' },
  { id: '198503122010', pass: 'dosen123', email: 'hendra@kampus.ac.id', name: 'Dr. Hendra Wijaya', unit: 'Dosen Teknik Informatika', title: 'Dosen' },
  { id: 'ADM001', pass: 'admin123', email: 'admin@kampus.ac.id', name: 'Admin Ruang', unit: 'Biro Akademik', title: 'Staf Akademik', admin: true }
];
const SSO_PROVIDERS = {
  simulasi(id, pass) {
    const p = CAMPUS_DIRECTORY.find((x) => x.id.toLowerCase() === String(id).toLowerCase() && x.pass === String(pass));
    return p ? { id: p.id, email: p.email, name: p.name, unit: p.unit, title: p.title, admin: !!p.admin } : null;
  },
  oidc() { throw new Error('SSO_MODE=oidc belum diimplementasikan. Menunggu data IdP dari pihak kampus.'); }
};
function ssoLogin(mode, id, pass) {
  const fn = SSO_PROVIDERS[mode];
  if (!fn) throw new Error('SSO_MODE tidak dikenal: ' + mode);
  return fn(id, pass);
}
// Akun dibuat atau diperbarui dari profil SSO. Kata sandi kampus tidak pernah disimpan ('!sso' tidak bisa dicocokkan).
function provisionSSO(db, p) {
  const email = p.email.toLowerCase(), role = p.admin ? 'admin' : 'mahasiswa';
  const ex = db.prepare('SELECT email FROM users WHERE email = ?').get(email);
  if (ex) db.prepare('UPDATE users SET nama = ?, nim = ?, role = ?, via_sso = 1 WHERE email = ?').run(p.name, p.id, role, email);
  else db.prepare('INSERT INTO users (email, nama, organisasi, password, role, nim, via_sso) VALUES (?,?,?,?,?,?,1)').run(email, p.name, p.unit || 'Pribadi', '!sso', role, p.id);
  return db.prepare('SELECT email, nama, organisasi, role, nim, via_sso FROM users WHERE email = ?').get(email);
}

module.exports = { hashPassword, verifyPassword, createSession, userFromToken, destroySession, ssoLogin, provisionSSO };
