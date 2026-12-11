'use strict';
// Server aplikasi Reservasi Ruang Kampus (Increment 5 - backend).
// REST API (JSON) + database SQLite + penyajian berkas antarmuka. Tanpa library tambahan.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb } = require('./db');
const A = require('./auth');
const R = require('./rules');

class HttpError extends Error {
  constructor(status, message, errors) { super(message); this.status = status; this.errors = errors; }
}
const bad = (m, errors) => new HttpError(400, m, errors);
const STATUS_ID = { pending: 'Menunggu', approved: 'Disetujui', rejected: 'Ditolak', cancelled: 'Dibatalkan' };
const fmtShort = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const newId = (p) => p + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

function createServer(opts) {
  opts = opts || {};
  const tz = opts.tz || 'Asia/Jakarta';
  const clock = opts.clock || (() => R.realNow(tz));
  const ssoMode = opts.ssoMode || 'simulasi';
  const adminCancel = !!opts.adminCancel; // tombol admin membatalkan reservasi yang sudah disetujui (masih menunggu keputusan tim)
  const secureCookie = !!opts.secureCookie;
  const publicDir = opts.publicDir || path.join(__dirname, '..');
  const db = openDb(opts.dbPath || ':memory:');
  const DUMMY = A.hashPassword('dummy');
  const fails = new Map();

  /* ---------- Util ---------- */
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE'); // kunci tulis: dua pengajuan hampir bersamaan diproses satu per satu (KNF-02)
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const userOut = (u) => u && { email: u.email, name: u.nama, org: u.organisasi, role: u.role, nim: u.nim || null, sso: !!u.via_sso };
  const roomRow = (id) => db.prepare('SELECT * FROM ruangan WHERE id = ?').get(id);
  const room = (id) => R.roomObj(roomRow(id));
  const BOOKING_SQL = `SELECT r.*, u.nama AS nama, u.organisasi AS organisasi, d.nama AS diputuskan_nama, s.pola AS pola, s.jumlah AS seri_n,
      g.nama_ruangan AS nama_ruangan FROM reservasi r JOIN users u ON u.email = r.email_pemohon LEFT JOIN users d ON d.email = r.diputuskan_oleh
      LEFT JOIN seri_reservasi s ON s.id = r.seri_id LEFT JOIN ruangan g ON g.id = r.ruangan_id`;
  const toBooking = (b) => ({
    id: b.id, email: b.email_pemohon, name: b.nama, org: b.organisasi, roomId: b.ruangan_id, roomName: b.nama_ruangan || '(ruangan dihapus)',
    date: b.tanggal, start: R.hr(b.jam_mulai), end: R.hr(b.jam_selesai), purpose: b.keperluan, people: b.jumlah_peserta,
    status: b.status, reason: b.alasan_penolakan, decidedBy: b.diputuskan_nama || null, decidedAt: b.waktu_keputusan,
    cancelledAt: b.waktu_pembatalan, createdAt: b.dibuat_pada,
    seriesId: b.seri_id, seriesNo: b.seri_no, seriesN: b.seri_n, repeat: b.pola || null
  });
  const getBooking = (id) => db.prepare(BOOKING_SQL + ' WHERE r.id = ?').get(id);
  const bookingText = (b) => b.nama + ', ' + (b.nama_ruangan || '(ruangan dihapus)') + ', ' + fmtShort(b.tanggal) + ', ' + R.fmtRange(R.hr(b.jam_mulai), R.hr(b.jam_selesai));

  function notify(email, kind, text, sub) {
    db.prepare('INSERT INTO notifikasi (email_penerima, jenis, teks, rincian, sudah_dibaca, dibuat_pada) VALUES (?,?,?,?,0,?)').run(email, kind, text, sub || '', Date.now());
  }
  const notifyAdmins = (kind, text, sub) => db.prepare("SELECT email FROM users WHERE role = 'admin'").all().forEach((a) => notify(a.email, kind, text, sub));
  function audit(adm, aksi, rincian, ket) {
    db.prepare('INSERT INTO approval_log (waktu, admin_email, admin_nama, aksi, rincian, keterangan) VALUES (?,?,?,?,?,?)').run(Date.now(), adm.email, adm.nama, aksi, rincian || '', ket || '');
  }
  const needLogin = (u) => { if (!u) throw new HttpError(401, 'Masuk dulu untuk melanjutkan.'); return u; };
  const needAdmin = (u) => { needLogin(u); if (u.role !== 'admin') throw new HttpError(403, 'Hanya admin yang dapat melakukan ini.'); return u; };
  const needStudent = (u) => { needLogin(u); if (u.role !== 'mahasiswa') throw new HttpError(403, 'Admin tidak membuat reservasi.'); return u; }; // AB-11

  /* ---------- Handler ---------- */
  const routes = [];
  const on = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:[a-z]+/g, '([^/]+)') + '$'), fn });

  // Autentikasi
  function startSession(ctx, u) {
    const t = A.createSession(db, u.email);
    ctx.setCookie = 'sid=' + t + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + 7 * 86400 + (secureCookie ? '; Secure' : '');
  }
  on('POST', '/api/auth/register', (c) => {
    const b = c.body, name = String(b.name || '').trim(), org = String(b.org || '').trim(), email = String(b.email || '').trim().toLowerCase(), pass = String(b.password || '');
    const e = {};
    if (name.length < 2) e.name = 'Isi nama lengkap.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) e.email = 'Format email belum benar. Contoh: nama@kampus.ac.id';
    else if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) e.email = 'Email ini sudah terdaftar. Silakan masuk.';
    if (pass.length < 6) e.password = 'Kata sandi minimal 6 karakter.'; // KF-01
    if (Object.keys(e).length) throw bad('Data pendaftaran belum benar.', e);
    db.prepare('INSERT INTO users (email, nama, organisasi, password, role) VALUES (?,?,?,?,?)').run(email, name, org || 'Pribadi', A.hashPassword(pass), 'mahasiswa'); // peran tidak diambil dari klien
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    startSession(c, u);
    return [201, { user: userOut(u) }];
  });
  on('POST', '/api/auth/login', (c) => {
    const email = String(c.body.email || '').trim().toLowerCase(), pass = String(c.body.password || ''), want = c.body.role;
    if (!email || !pass) throw bad('Isi email dan kata sandi dulu.');
    const key = c.ip + '|' + email, f = fails.get(key);
    if (f && f.until > Date.now()) throw new HttpError(429, 'Terlalu banyak percobaan masuk. Coba lagi sebentar lagi.');
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const ok = A.verifyPassword(pass, u ? u.password : DUMMY) && !!u;
    if (!ok) {
      const n = (f ? f.n : 0) + 1; fails.set(key, { n, until: n >= 5 ? Date.now() + 60000 : 0 });
      throw new HttpError(401, 'Email atau kata sandi salah. Periksa lagi, lalu coba masuk.');
    }
    fails.delete(key);
    if (want === 'admin' && u.role !== 'admin') throw new HttpError(403, 'Akun ini bukan akun admin.');
    if (want === 'mahasiswa' && u.role === 'admin') throw new HttpError(403, 'Ini akun admin. Masuk sebagai Admin.');
    startSession(c, u);
    return { user: userOut(u) };
  });
  on('POST', '/api/auth/sso', (c) => {
    const id = String(c.body.id || '').trim(), pass = String(c.body.password || '');
    if (!id || !pass) throw bad('Isi NIM/NIP dan kata sandi kampus.');
    let p;
    try { p = A.ssoLogin(ssoMode, id, pass); } catch (err) { throw new HttpError(501, err.message); }
    if (!p) throw new HttpError(401, 'NIM/NIP atau kata sandi kampus salah. Periksa lagi, lalu coba masuk.');
    const u = A.provisionSSO(db, p);
    startSession(c, u);
    return { user: userOut(u) };
  });
  on('POST', '/api/auth/logout', (c) => { A.destroySession(db, c.token); c.setCookie = 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'; return { ok: true }; });
  on('GET', '/api/auth/me', (c) => ({ user: userOut(c.user) }));
  on('GET', '/api/health', () => ({ ok: true, ssoMode, adminCancel }));

  // Ruangan
  const roomOut = (r) => R.roomObj(r);
  on('GET', '/api/rooms', () => ({ rooms: db.prepare('SELECT * FROM ruangan ORDER BY gedung, nama_ruangan').all().map(roomOut) }));
  on('GET', '/api/availability', (c) => {
    const rm = room(c.query.get('roomId')), date = c.query.get('date') || c.now.date, days = Math.min(14, Math.max(1, parseInt(c.query.get('days') || '1', 10) || 1));
    if (!rm) throw new HttpError(404, 'Ruangan tidak ditemukan.');
    if (!R.validDate(date)) throw bad('Tanggal tidak valid.');
    const out = [];
    for (let i = 0; i < days; i++) {
      const d = R.addDays(date, i), slots = R.slotMap(db, rm, d, c.now);
      out.push({ date: d, slots, free: R.SLOT_HOURS.filter((h) => slots[h] === 'free').length });
    }
    return { roomId: rm.id, days: out }; // hanya status slot, tanpa data pemohon
  });
  function saveRoom(c, id) {
    const adm = needAdmin(c.user), old = id ? room(id) : null;
    if (id && !old) throw new HttpError(404, 'Ruangan tidak ditemukan.');
    const { e, v } = R.roomErrors(db, c.body, old, c.now);
    if (Object.keys(e).length) throw bad('Data ruangan belum benar.', e);
    const rid = id || newId('r');
    tx(() => {
      if (id) db.prepare('UPDATE ruangan SET nama_ruangan=?, gedung=?, jenis_ruangan=?, kapasitas=?, fasilitas=?, hari_operasional=?, jam_buka=?, jam_tutup=?, foto=? WHERE id=?')
        .run(v.name, v.gedung, v.type, v.cap, v.fas.join(','), v.days.join(','), R.hh(v.open), R.hh(v.close), c.body.foto === undefined ? old.foto : v.foto, id);
      else db.prepare('INSERT INTO ruangan (id, nama_ruangan, gedung, jenis_ruangan, kapasitas, fasilitas, hari_operasional, jam_buka, jam_tutup, foto) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(rid, v.name, v.gedung, v.type, v.cap, v.fas.join(','), v.days.join(','), R.hh(v.open), R.hh(v.close), v.foto);
      audit(adm, id ? 'room-edit' : 'room-add', v.name + ', ' + v.gedung, '');
    });
    return [id ? 200 : 201, { room: room(rid) }];
  }
  on('POST', '/api/rooms', (c) => saveRoom(c, null));
  on('PUT', '/api/rooms/:id', (c) => saveRoom(c, c.params[0]));
  on('DELETE', '/api/rooms/:id', (c) => {
    const adm = needAdmin(c.user), r = room(c.params[0]);
    if (!r) throw new HttpError(404, 'Ruangan tidak ditemukan.');
    if (db.prepare('SELECT COUNT(*) AS n FROM ruangan').get().n <= 1) throw new HttpError(409, 'Minimal harus ada satu ruangan.');
    const n = db.prepare(`SELECT tanggal, jam_selesai FROM reservasi WHERE ruangan_id = ? AND status IN ('pending','approved')`).all(r.id).filter((b) => !R.isEnded(b, c.now)).length;
    if (n) throw new HttpError(409, r.name + ' masih punya ' + n + ' reservasi aktif. Tolak atau batalkan dulu.'); // KF-03
    tx(() => { db.prepare('DELETE FROM ruangan WHERE id = ?').run(r.id); audit(adm, 'room-del', r.name + ', ' + r.gedung, ''); });
    return { ok: true };
  });

  // Reservasi
  on('GET', '/api/bookings', (c) => {
    needLogin(c.user);
    const where = [], args = [], q = c.query;
    if (c.user.role !== 'admin') { where.push('r.email_pemohon = ?'); args.push(c.user.email); } // KF-10: milik orang lain tidak terlihat
    if (q.get('status')) { where.push('r.status = ?'); args.push(q.get('status')); }
    if (q.get('date')) { where.push('r.tanggal = ?'); args.push(q.get('date')); }
    if (q.get('roomId')) { where.push('r.ruangan_id = ?'); args.push(q.get('roomId')); }
    const rows = db.prepare(BOOKING_SQL + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY r.tanggal, r.jam_mulai').all(...args);
    return { bookings: rows.map(toBooking) };
  });
  on('POST', '/api/bookings', (c) => {
    const u = needStudent(c.user), b = c.body, now = c.now;
    return tx(() => {
      const rm = room(b.roomId), e = {};
      const date = String(b.date || ''), start = Number(b.start), end = Number(b.end);
      if (!rm) e.room = 'Ruangan tidak ditemukan. Pilih ruangan lain.';
      if (!R.validDate(date)) e.date = 'Pilih tanggal.';
      else if (date < now.date) e.date = 'Tanggal tidak boleh sudah lewat.';
      if (!e.date && !e.room) { const p = R.timeProblem(db, rm, date, start, end, now); if (p) e.time = p; }
      const raw = String(b.people == null ? '' : b.people).trim(), p = Number(raw);
      if (!raw) e.people = 'Isi jumlah peserta.';
      else if (!Number.isInteger(p)) e.people = 'Jumlah peserta harus bilangan bulat.';
      else if (p < 1) e.people = 'Jumlah peserta minimal 1 orang.';
      else if (rm && p > rm.cap) e.people = 'Jumlah peserta melebihi kapasitas ruangan (maks. ' + rm.cap + ' orang).'; // AB-07
      const purpose = String(b.purpose || '').trim();
      if (purpose.length < 5) e.purpose = 'Tulis keperluan singkat, minimal 5 karakter.';
      else if (purpose.length > 200) e.purpose = 'Keperluan maksimal 200 karakter.';
      const rep = b.repeat || 'none';
      if (rep !== 'none' && !R.REPEAT_STEP[rep]) e.repeat = 'Pola pengulangan tidak dikenal.';
      if (rep !== 'none' && R.REPEAT_STEP[rep]) {
        const cn = parseInt(b.count, 10);
        if (!Number.isInteger(cn) || cn < 2) e.count = 'Pengajuan berulang minimal 2 pertemuan.';
        else if (cn > R.MAX_REPEAT) e.count = 'Jumlah pertemuan maksimal ' + R.MAX_REPEAT + '.';
      }
      if (Object.keys(e).length) throw new HttpError(400, 'Pengajuan belum valid.', e);

      const step = R.REPEAT_STEP[rep], n = step ? Math.max(2, Math.min(R.MAX_REPEAT, parseInt(b.count, 10) || 2)) : 1;
      const plan = [];
      for (let i = 0; i < n; i++) {
        const d = R.addDays(date, i * (step || 0)), pr = i === 0 ? '' : R.timeProblem(db, rm, d, start, end, now);
        plan.push({ date: d, ok: !pr, problem: pr });
      }
      const okDates = plan.filter((x) => x.ok).map((x) => x.date);
      let sid = null;
      if (okDates.length > 1) {
        sid = newId('S');
        db.prepare('INSERT INTO seri_reservasi (id, email_pemohon, ruangan_id, pola, jumlah) VALUES (?,?,?,?,?)').run(sid, u.email, rm.id, rep, okDates.length);
      }
      const ins = db.prepare(`INSERT INTO reservasi (id, email_pemohon, ruangan_id, tanggal, jam_mulai, jam_selesai, keperluan, jumlah_peserta, status, dibuat_pada, seri_id, seri_no)
        VALUES (?,?,?,?,?,?,?,?, 'pending', ?, ?, ?)`);
      const ids = okDates.map((d, i) => { const id = newId('b') + i; ins.run(id, u.email, rm.id, d, R.hh(start), R.hh(end), purpose, p, Date.now(), sid, sid ? i + 1 : null); return id; });
      const multi = ids.length > 1;
      notifyAdmins('pending', (multi ? 'Pengajuan berulang baru dari ' : 'Pengajuan baru dari ') + u.nama + '.',
        rm.name + ', ' + (multi ? ids.length + ' pertemuan mulai ' : '') + fmtShort(date) + ', ' + R.fmtRange(start, end));
      return [201, { bookings: ids.map((id) => toBooking(getBooking(id))), skipped: plan.filter((x) => !x.ok).map((x) => ({ date: x.date, problem: x.problem })) }];
    });
  });

  // Persetujuan admin (KF-08, UC-02)
  on('POST', '/api/bookings/decide', (c) => {
    const adm = needAdmin(c.user), status = c.body.status, reason = String(c.body.reason || '').trim();
    const ids = Array.isArray(c.body.ids) ? c.body.ids.map(String).slice(0, 200) : [];
    if (!ids.length) throw bad('Pilih pengajuan yang akan diputuskan.');
    if (status !== 'approved' && status !== 'rejected') throw bad('Keputusan harus approved atau rejected.');
    if (status === 'rejected' && !reason) throw bad('Alasan penolakan wajib diisi.', { reason: 'Alasan penolakan wajib diisi.' }); // AB-04
    if (reason.length > 200) throw bad('Alasan maksimal 200 karakter.');
    return tx(() => {
      const done = [], skipped = [], now = Date.now();
      ids.forEach((id) => {
        const b = getBooking(id);
        if (!b || b.status !== 'pending') return;
        if (status === 'approved') {
          const clash = db.prepare(`SELECT id FROM reservasi WHERE id <> ? AND status = 'approved' AND ruangan_id = ? AND tanggal = ? AND jam_mulai < ? AND ? < jam_selesai`)
            .get(b.id, b.ruangan_id, b.tanggal, b.jam_selesai, b.jam_mulai);
          if (clash) { skipped.push({ id: b.id, date: b.tanggal, clashWith: clash.id }); return; } // pengaman bentrok saat menyetujui
        }
        db.prepare('UPDATE reservasi SET status = ?, alasan_penolakan = ?, diputuskan_oleh = ?, waktu_keputusan = ? WHERE id = ?').run(status, reason, adm.email, now, b.id);
        done.push(getBooking(b.id));
      });
      if (!done.length && !skipped.length) throw new HttpError(409, 'Pengajuan ini sudah diputuskan atau tidak ditemukan.');
      const byUser = {};
      done.forEach((b) => (byUser[b.email_pemohon] = byUser[b.email_pemohon] || []).push(b));
      Object.keys(byUser).forEach((email) => {
        const list = byUser[email].sort((x, y) => (x.tanggal + x.jam_mulai < y.tanggal + y.jam_mulai ? -1 : 1)), f = list[0], n = list.length;
        notify(email, status, 'Reservasi ' + (f.nama_ruangan || '') + (n > 1 ? ' (' + n + ' pertemuan berulang)' : '') + (status === 'approved' ? ' disetujui.' : ' ditolak.'),
          (n > 1 ? 'Mulai ' : '') + fmtShort(f.tanggal) + ', ' + R.fmtRange(R.hr(f.jam_mulai), R.hr(f.jam_selesai)) + (reason ? '. Alasan: ' + reason : ''));
        audit(adm, status, bookingText(f) + (n > 1 ? ' (+' + (n - 1) + ' pertemuan berulang)' : ''), reason);
      });
      return { done: done.map(toBooking), skipped };
    });
  });

  // Pembatalan (KF-12, AB-10). Admin hanya bila ADMIN_CANCEL aktif.
  on('POST', '/api/bookings/:id/cancel', (c) => {
    const u = needLogin(c.user), b = getBooking(c.params[0]);
    if (!b) throw new HttpError(404, 'Reservasi tidak ditemukan.');
    const reason = String(c.body.reason || '').trim();
    if (u.role === 'admin') {
      if (!adminCancel) throw new HttpError(403, 'Pembatalan oleh admin belum diaktifkan.');
      if (!reason) throw bad('Alasan pembatalan wajib diisi.', { reason: 'Alasan pembatalan wajib diisi.' });
    } else if (b.email_pemohon !== u.email) throw new HttpError(403, 'Reservasi ini bukan milik Anda.');
    if (b.status !== 'pending' && b.status !== 'approved') throw new HttpError(409, 'Reservasi ini tidak bisa dibatalkan.');
    if (R.isEnded(b, c.now)) throw new HttpError(409, 'Reservasi ini sudah lewat dan tidak bisa dibatalkan.');
    tx(() => {
      db.prepare('UPDATE reservasi SET status = ?, waktu_pembatalan = ?, alasan_penolakan = CASE WHEN ? <> \'\' THEN ? ELSE alasan_penolakan END WHERE id = ?').run('cancelled', Date.now(), reason, reason, b.id);
      if (u.role === 'admin') {
        notify(b.email_pemohon, 'cancelled', 'Reservasi ' + (b.nama_ruangan || '') + ' dibatalkan oleh admin.', fmtShort(b.tanggal) + ', ' + R.fmtRange(R.hr(b.jam_mulai), R.hr(b.jam_selesai)) + '. Alasan: ' + reason);
        audit(u, 'admin-cancel', bookingText(b), reason);
      } else notifyAdmins('cancelled', u.nama + ' membatalkan reservasi.', (b.nama_ruangan || '') + ', ' + fmtShort(b.tanggal) + ', ' + R.fmtRange(R.hr(b.jam_mulai), R.hr(b.jam_selesai)));
    });
    return { booking: toBooking(getBooking(b.id)) };
  });
  on('POST', '/api/series/:sid/cancel', (c) => {
    const u = needStudent(c.user);
    return tx(() => {
      const list = db.prepare(BOOKING_SQL + " WHERE r.seri_id = ? AND r.email_pemohon = ? AND r.status IN ('pending','approved') ORDER BY r.tanggal").all(c.params[0], u.email).filter((b) => !R.isEnded(b, c.now));
      if (!list.length) throw new HttpError(404, 'Tidak ada pertemuan yang bisa dibatalkan pada seri ini.');
      const upd = db.prepare("UPDATE reservasi SET status = 'cancelled', waktu_pembatalan = ? WHERE id = ?");
      list.forEach((b) => upd.run(Date.now(), b.id));
      notifyAdmins('cancelled', u.nama + ' membatalkan seri reservasi berulang (' + list.length + ' pertemuan).', (list[0].nama_ruangan || '') + ', mulai ' + fmtShort(list[0].tanggal) + ', ' + R.fmtRange(R.hr(list[0].jam_mulai), R.hr(list[0].jam_selesai)));
      return { cancelled: list.length };
    });
  });

  // Notifikasi (KF-09) dan riwayat keputusan (KF-13)
  on('GET', '/api/notifications', (c) => {
    needLogin(c.user);
    const rows = db.prepare('SELECT * FROM notifikasi WHERE email_penerima = ? ORDER BY id DESC LIMIT 100').all(c.user.email);
    return { unread: rows.filter((n) => !n.sudah_dibaca).length, notifications: rows.map((n) => ({ id: n.id, kind: n.jenis, text: n.teks, sub: n.rincian, read: !!n.sudah_dibaca, at: n.dibuat_pada })) };
  });
  on('POST', '/api/notifications/read', (c) => { needLogin(c.user); db.prepare('UPDATE notifikasi SET sudah_dibaca = 1 WHERE email_penerima = ?').run(c.user.email); return { ok: true }; });
  on('GET', '/api/audit', (c) => {
    needAdmin(c.user);
    return { log: db.prepare('SELECT * FROM approval_log ORDER BY id DESC LIMIT 200').all().map((a) => ({ id: a.id, at: a.waktu, adminEmail: a.admin_email, adminName: a.admin_nama, action: a.aksi, target: a.rincian, note: a.keterangan })) };
  });

  // Rekap dan ekspor (Increment 5)
  const csvCell = (v) => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // cegah rumus berbahaya saat dibuka di Excel
    return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  on('GET', '/api/recap', (c) => {
    const adm = needAdmin(c.user), q = c.query, from = q.get('from') || '', to = q.get('to') || '', status = q.get('status') || '', rid = q.get('roomId') || '';
    if ((from && !R.validDate(from)) || (to && !R.validDate(to))) throw bad('Format tanggal harus YYYY-MM-DD.');
    if (from && to && from > to) throw bad('Tanggal akhir harus sama dengan atau setelah tanggal awal.');
    if (status && !STATUS_ID[status]) throw bad('Status tidak dikenal.');
    const where = [], args = [];
    if (from) { where.push('r.tanggal >= ?'); args.push(from); }
    if (to) { where.push('r.tanggal <= ?'); args.push(to); }
    if (status) { where.push('r.status = ?'); args.push(status); }
    if (rid) { where.push('r.ruangan_id = ?'); args.push(rid); }
    const rows = db.prepare(BOOKING_SQL + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY r.tanggal, r.jam_mulai, g.nama_ruangan').all(...args);
    const period = !from && !to ? 'Semua periode' : (from || 'awal') + ' s.d. ' + (to || 'akhir');
    const appr = rows.filter((b) => b.status === 'approved');
    const stats = { total: rows.length, approved: appr.length, hours: appr.reduce((a, b) => a + R.hr(b.jam_selesai) - R.hr(b.jam_mulai), 0) };
    if ((q.get('format') || 'json') !== 'csv') return { period, stats, bookings: rows.map(toBooking) };
    if (!rows.length) throw new HttpError(404, 'Tidak ada data untuk diekspor pada filter ini.');
    const head = ['Tanggal', 'Hari', 'Jam mulai', 'Jam selesai', 'Ruangan', 'Gedung', 'Pemohon', 'Email', 'Organisasi', 'Jumlah peserta', 'Keperluan', 'Status', 'Alasan', 'Diputuskan oleh', 'Pengulangan'];
    const gd = db.prepare('SELECT id, gedung FROM ruangan').all().reduce((m, r) => (m[r.id] = r.gedung, m), {});
    const body = rows.map((b) => [b.tanggal, R.DAY_NAMES[R.weekday(b.tanggal)], b.jam_mulai, b.jam_selesai, b.nama_ruangan || '(ruangan dihapus)', gd[b.ruangan_id] || '-', b.nama, b.email_pemohon,
      b.organisasi, b.jumlah_peserta, b.keperluan, STATUS_ID[b.status], b.alasan_penolakan, b.diputuskan_nama || '',
      b.seri_id ? (b.pola === 'biweekly' ? 'dua mingguan ' : 'mingguan ') + b.seri_no + '/' + b.seri_n : 'Tidak']);
    audit(adm, 'export', 'Rekap CSV, ' + rows.length + ' baris', period);
    const csv = '\ufeff' + [head].concat(body).map((l) => l.map(csvCell).join(';')).join('\r\n');
    return { csv, filename: 'rekap-reservasi_' + (from || 'awal') + '_' + (to || 'akhir') + '.csv' };
  });

  /* ---------- Dispatcher ---------- */
  const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] };
  const parseCookie = (h) => (h || '').split(';').reduce((m, p) => { const i = p.indexOf('='); if (i > 0) m[p.slice(0, i).trim()] = p.slice(i + 1).trim(); return m; }, {});
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const parts = []; let size = 0;
      req.on('data', (d) => { size += d.length; if (size > 2e6) { reject(new HttpError(413, 'Data terlalu besar.')); req.destroy(); } else parts.push(d); });
      req.on('end', () => {
        const t = Buffer.concat(parts).toString('utf8');
        if (!t) return resolve({});
        try { const j = JSON.parse(t); resolve(j && typeof j === 'object' ? j : {}); } catch (e) { reject(bad('Isi permintaan bukan JSON yang valid.')); }
      });
      req.on('error', reject);
    });
  }
  function send(res, status, data, headers) {
    const h = Object.assign({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store' }, headers || {});
    if (typeof data === 'string' || Buffer.isBuffer(data)) { res.writeHead(status, h); res.end(data); }
    else { h['Content-Type'] = 'application/json; charset=utf-8'; res.writeHead(status, h); res.end(JSON.stringify(data)); }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (!url.pathname.startsWith('/api/')) {
        const f = STATIC[url.pathname];
        if (req.method !== 'GET' || !f) return send(res, 404, 'Tidak ditemukan', { 'Content-Type': 'text/plain; charset=utf-8' });
        return send(res, 200, fs.readFileSync(path.join(publicDir, f[0])), { 'Content-Type': f[1] });
      }
      const token = parseCookie(req.headers.cookie).sid || '';
      const ctx = { req, query: url.searchParams, token, user: A.userFromToken(db, token), now: clock(), ip: req.socket.remoteAddress || '', body: {}, params: [], setCookie: null };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // Pertahanan CSRF: wajib JSON (tidak bisa dikirim form lintas situs) dan Origin harus sama bila ada
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw new HttpError(403, 'Asal permintaan tidak diizinkan.');
        if (!/application\/json/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Content-Type harus application/json.');
        ctx.body = await readBody(req);
      }
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) throw new HttpError(404, 'Endpoint tidak ditemukan.');
      ctx.params = url.pathname.match(r.re).slice(1).map(decodeURIComponent);
      let out = r.fn(ctx), status = 200;
      if (Array.isArray(out)) { status = out[0]; out = out[1]; }
      const headers = ctx.setCookie ? { 'Set-Cookie': ctx.setCookie } : {};
      if (out && out.csv) return send(res, 200, out.csv, Object.assign(headers, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + out.filename + '"' }));
      send(res, status, out, headers);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message, errors: err.errors });
      console.error(err);
      send(res, 500, { error: 'Terjadi kesalahan di server.' });
    }
  });
  return { server, db, close: () => new Promise((ok) => server.close(() => { db.close(); ok(); })) };
}

module.exports = { createServer };

if (require.main === module) {
  const dir = path.join(__dirname, 'data'); fs.mkdirSync(dir, { recursive: true });
  const app = createServer({
    dbPath: process.env.DB_PATH || path.join(dir, 'reservasi.db'),
    ssoMode: process.env.SSO_MODE || 'simulasi',
    adminCancel: process.env.ADMIN_CANCEL === '1',
    secureCookie: process.env.COOKIE_SECURE === '1',
    tz: process.env.TZ_NAME || 'Asia/Jakarta'
  });
  const port = Number(process.env.PORT) || 3000;
  app.server.listen(port, () => console.log('Reservasi Ruang Kampus berjalan di http://localhost:' + port));
}
