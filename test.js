'use strict';
// Uji otomatis backend. Jalankan: node test.js
// Mencerminkan TC-01 s.d. TC-08 di laporan (bab 9), ditambah uji kasus baru yang ada di daftar tugas QA.
const assert = require('node:assert/strict');
const { createServer } = require('./server');

let pass = 0, fail = 0;
const results = [];
async function t(name, fn) {
  try { await fn(); pass++; results.push('  OK   ' + name); }
  catch (e) { fail++; results.push('  GAGAL ' + name + '\n         ' + (e.message || e).split('\n')[0]); }
}
// Hari ini (diatur) = Senin 23 November 2026, pukul 07.00 WIB
const NOW = { date: '2026-11-23', hour: 7, minute: 0 };
const MON = '2026-11-30', TUE = '2026-12-01';

function client(base) {
  let cookie = '';
  async function call(method, path, body, extra) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}, extra || {});
    const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0].endsWith('=') ? '' : sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : new TextDecoder('utf-8', { ignoreBOM: true }).decode(await r.arrayBuffer()); // BOM dipertahankan agar bisa diperiksa
    return { status: r.status, data, headers: r.headers };
  }
  return { get: (p) => call('GET', p), post: (p, b, h) => call('POST', p, b === undefined ? {} : b, h), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p, {}), call };
}
const book = (o) => Object.assign({ roomId: 'd21', date: MON, start: 10, end: 12, people: 5, purpose: 'Rapat divisi acara' }, o || {});

(async () => {
  const app = createServer({ clock: () => NOW });
  await new Promise((ok) => app.server.listen(0, ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const adm = client(base), s1 = client(base), s2 = client(base), anon = client(base);

  await t('Kesehatan server', async () => { const r = await anon.get('/api/health'); assert.equal(r.status, 200); });

  // ---- KF-01 / KNF-03 ----
  await t('KF-01 daftar: kata sandi < 6 karakter ditolak', async () => {
    const r = await anon.post('/api/auth/register', { name: 'Tes', email: 'tes@kampus.ac.id', password: '123' });
    assert.equal(r.status, 400); assert.ok(r.data.errors.password);
  });
  await t('KF-01 daftar berhasil; peran selalu mahasiswa walau klien mengirim admin', async () => {
    const r = await s1.post('/api/auth/register', { name: 'Mahasiswa Satu', org: 'HMTI', email: 'satu@kampus.ac.id', password: 'rahasia1', role: 'admin' });
    assert.equal(r.status, 201); assert.equal(r.data.user.role, 'mahasiswa');
    await s2.post('/api/auth/register', { name: 'Mahasiswa Dua', email: 'dua@kampus.ac.id', password: 'rahasia2' });
  });
  await t('KNF-03 kata sandi tersimpan sebagai hash, bukan teks biasa', async () => {
    const rows = app.db.prepare('SELECT email, password FROM users').all();
    rows.forEach((u) => { assert.ok(u.password.startsWith('scrypt$') || u.password === '!sso', u.email); assert.ok(!u.password.includes('rahasia') && !u.password.includes('admin123')); });
  });
  await t('TC-08 login dengan kata sandi salah ditolak', async () => {
    const r = await anon.post('/api/auth/login', { email: 'satu@kampus.ac.id', password: 'salah' });
    assert.equal(r.status, 401); assert.match(r.data.error, /salah/);
  });
  await t('Login admin benar; peran tidak cocok ditolak', async () => {
    assert.equal((await client(base).post('/api/auth/login', { email: 'admin@kampus.ac.id', password: 'admin123', role: 'mahasiswa' })).status, 403);
    const r = await adm.post('/api/auth/login', { email: 'admin@kampus.ac.id', password: 'admin123', role: 'admin' });
    assert.equal(r.status, 200); assert.equal(r.data.user.role, 'admin');
  });
  await t('Percobaan masuk berulang dikunci sementara (429)', async () => {
    let last; for (let i = 0; i < 6; i++) last = await anon.post('/api/auth/login', { email: 'kunci@kampus.ac.id', password: 'x' + i });
    assert.equal(last.status, 429);
  });

  // ---- KNF-01 ----
  await t('TC-06 / KNF-01 mahasiswa tidak bisa approve, lihat log, atau kelola ruangan', async () => {
    assert.equal((await s1.post('/api/bookings/decide', { ids: ['x'], status: 'approved' })).status, 403);
    assert.equal((await s1.get('/api/audit')).status, 403);
    assert.equal((await s1.post('/api/rooms', { name: 'Ruang X' })).status, 403);
    assert.equal((await s1.get('/api/recap')).status, 403);
  });
  await t('Pengajuan tanpa login ditolak (401)', async () => { assert.equal((await anon.post('/api/bookings', book())).status, 401); });
  await t('AB-11 admin tidak bisa membuat booking', async () => { assert.equal((await adm.post('/api/bookings', book())).status, 403); });

  // ---- KF-06 / KF-07 ----
  let first;
  await t('TC-01 pengajuan pada slot kosong tersimpan pending', async () => {
    const r = await s1.post('/api/bookings', book()); assert.equal(r.status, 201);
    first = r.data.bookings[0]; assert.equal(first.status, 'pending');
  });
  await t('TC-02 jam sama persis ditolak', async () => {
    const r = await s2.post('/api/bookings', book()); assert.equal(r.status, 400); assert.match(r.data.errors.time, /bentrok/);
  });
  await t('TC-03 beririsan sebagian ditolak', async () => {
    const r = await s2.post('/api/bookings', book({ start: 9, end: 11 })); assert.equal(r.status, 400); assert.match(r.data.errors.time, /bentrok/);
  });
  await t('TC-04 jam bersambung bukan bentrok', async () => {
    const r = await s2.post('/api/bookings', book({ start: 8, end: 10 })); assert.equal(r.status, 201);
  });
  await t('TC-05 di luar jam operasional ditolak', async () => {
    const r = await s2.post('/api/bookings', book({ start: 16, end: 18 })); assert.equal(r.status, 400); assert.match(r.data.errors.time, /operasional/);
  });
  await t('AB-08 melewati istirahat 12.00-13.00 ditolak', async () => {
    const r = await s2.post('/api/bookings', book({ roomId: 'd22', start: 11, end: 13 })); assert.equal(r.status, 400); assert.match(r.data.errors.time, /istirahat/);
  });
  await t('AB-06 durasi lebih dari 3 jam ditolak', async () => {
    const r = await s2.post('/api/bookings', book({ roomId: 'd22', start: 13, end: 17 })); assert.equal(r.status, 400); assert.match(r.data.errors.time, /3 jam/);
  });
  await t('AB-07 peserta melebihi kapasitas ditolak', async () => {
    const r = await s2.post('/api/bookings', book({ roomId: 'd11', people: 5 })); assert.equal(r.status, 400); assert.match(r.data.errors.people, /kapasitas/);
  });
  await t('Jam yang sudah lewat ditolak', async () => {
    const r = await s2.post('/api/bookings', book({ date: NOW.date, start: 7, end: 8, roomId: 'd22' })); assert.equal(r.status, 400); assert.match(r.data.errors.time, /lewat/);
  });
  await t('Hari tutup (Minggu) ditolak; tanggal lewat ditolak', async () => {
    const r = await s2.post('/api/bookings', book({ date: '2026-11-29', roomId: 'd22' })); assert.equal(r.status, 400); assert.match(r.data.errors.time, /tidak beroperasi/);
    assert.equal((await s2.post('/api/bookings', book({ date: '2026-11-20', roomId: 'd22' }))).status, 400);
  });
  await t('Data tidak lengkap ditolak dengan pesan jelas', async () => {
    const r = await s2.post('/api/bookings', { roomId: 'd22', date: MON, start: 13, end: 14 }); assert.equal(r.status, 400); assert.ok(r.data.errors.people && r.data.errors.purpose);
  });

  // ---- KNF-02 ----
  await t('KNF-02 dua pengajuan hampir bersamaan di slot yang sama: hanya satu tersimpan', async () => {
    const reqs = []; for (let i = 0; i < 10; i++) reqs.push((i % 2 ? s1 : s2).post('/api/bookings', book({ roomId: 'd13', date: TUE, start: 13, end: 15, people: 3 })));
    const out = await Promise.all(reqs);
    assert.equal(out.filter((r) => r.status === 201).length, 1);
    assert.equal(app.db.prepare("SELECT COUNT(*) n FROM reservasi WHERE ruangan_id='d13' AND tanggal=?").get(TUE).n, 1);
  });

  // ---- KF-08 / KF-09 / KF-13 ----
  await t('TC-07 menolak tanpa alasan diminta mengisi alasan', async () => {
    const r = await adm.post('/api/bookings/decide', { ids: [first.id], status: 'rejected', reason: '  ' }); assert.equal(r.status, 400); assert.ok(r.data.errors.reason);
    assert.equal((await adm.get('/api/bookings?status=pending')).data.bookings.some((b) => b.id === first.id), true);
  });
  await t('KF-08 admin menyetujui; keputusan tercatat; pemohon menerima notifikasi', async () => {
    const r = await adm.post('/api/bookings/decide', { ids: [first.id], status: 'approved' }); assert.equal(r.status, 200); assert.equal(r.data.done[0].status, 'approved'); assert.equal(r.data.done[0].decidedBy, 'Admin Ruang');
    const n = (await s1.get('/api/notifications')).data; assert.ok(n.unread >= 1); assert.match(n.notifications[0].text, /disetujui/);
    const log = (await adm.get('/api/audit')).data.log; assert.equal(log[0].action, 'approved'); assert.equal(log[0].adminName, 'Admin Ruang');
    await s1.post('/api/notifications/read'); assert.equal((await s1.get('/api/notifications')).data.unread, 0);
  });
  await t('Keputusan ulang pada pengajuan yang sudah diputuskan ditolak (409)', async () => {
    assert.equal((await adm.post('/api/bookings/decide', { ids: [first.id], status: 'rejected', reason: 'x' })).status, 409);
  });
  await t('Menolak dengan alasan: status rejected dan alasan terlihat pemohon', async () => {
    const p = (await s2.post('/api/bookings', book({ roomId: 'd22', start: 13, end: 14, people: 4 }))).data.bookings[0];
    const r = await adm.post('/api/bookings/decide', { ids: [p.id], status: 'rejected', reason: 'Dipakai kegiatan fakultas.' }); assert.equal(r.data.done[0].status, 'rejected');
    assert.match((await s2.get('/api/notifications')).data.notifications[0].sub, /kegiatan fakultas/);
  });
  await t('Pengaman bentrok saat menyetujui (data lama yang beririsan tidak ikut disetujui)', async () => {
    app.db.prepare(`INSERT INTO reservasi (id, email_pemohon, ruangan_id, tanggal, jam_mulai, jam_selesai, keperluan, jumlah_peserta, status, dibuat_pada)
      VALUES ('stale1','dua@kampus.ac.id','d21',?, '11:00','12:00','Data uji beririsan',3,'pending',1)`).run(MON);
    const r = await adm.post('/api/bookings/decide', { ids: ['stale1'], status: 'approved' });
    assert.equal(r.status, 200); assert.equal(r.data.done.length, 0); assert.equal(r.data.skipped.length, 1);
    assert.equal(app.db.prepare("SELECT status FROM reservasi WHERE id='stale1'").get().status, 'pending');
  });

  // ---- KF-10 / privasi ----
  await t('KF-10 mahasiswa hanya melihat reservasi miliknya; admin melihat semua', async () => {
    const mine = (await s2.get('/api/bookings')).data.bookings; assert.ok(mine.length > 0); assert.ok(mine.every((b) => b.email === 'dua@kampus.ac.id'));
    const all = (await adm.get('/api/bookings')).data.bookings; assert.ok(all.some((b) => b.email === 'satu@kampus.ac.id') && all.some((b) => b.email === 'dua@kampus.ac.id'));
  });
  await t('KF-05 ketersediaan 7 hari hanya memuat status slot, tanpa data pemohon', async () => {
    const r = await anon.get('/api/availability?roomId=d21&date=' + MON + '&days=7'); assert.equal(r.status, 200); assert.equal(r.data.days.length, 7);
    assert.equal(r.data.days[0].slots['10'], 'booked'); assert.equal(r.data.days[0].slots['12'], undefined);
    assert.ok(!JSON.stringify(r.data).includes('kampus.ac.id'));
  });

  // ---- Pengajuan berulang ----
  let series;
  await t('Pengajuan berulang mingguan: tanggal bentrok dilewati, sisanya satu seri', async () => {
    await s2.post('/api/bookings', book({ roomId: 'r21', date: '2026-12-14', start: 15, end: 16, people: 5 })); // menutup tanggal ke-3
    const r = await s1.post('/api/bookings', book({ roomId: 'r21', date: MON, start: 15, end: 16, people: 8, repeat: 'weekly', count: 4 }));
    assert.equal(r.status, 201); assert.equal(r.data.bookings.length, 3); assert.equal(r.data.skipped.length, 1); assert.equal(r.data.skipped[0].date, '2026-12-14');
    series = r.data.bookings[0].seriesId; assert.ok(series); assert.ok(r.data.bookings.every((b) => b.seriesId === series && b.repeat === 'weekly'));
  });
  await t('Jumlah pertemuan lebih dari 12 ditolak dengan pesan (BUG-02)', async () => {
    const r = await s1.post('/api/bookings', book({ roomId: 'r21', date: MON, start: 15, end: 16, people: 8, repeat: 'weekly', count: 13 }));
    assert.equal(r.status, 400); assert.match(r.data.errors.count, /maksimal 12/);
  });
  await t('Admin menyetujui seluruh seri sekaligus', async () => {
    const ids = (await adm.get('/api/bookings?roomId=r21')).data.bookings.filter((b) => b.seriesId === series).map((b) => b.id);
    const r = await adm.post('/api/bookings/decide', { ids, status: 'approved' }); assert.equal(r.data.done.length, 3);
    assert.match((await s1.get('/api/notifications')).data.notifications[0].text, /3 pertemuan berulang/);
  });

  // ---- KF-12 ----
  await t('KF-12 pembatalan: milik orang lain ditolak, milik sendiri berhasil, slot kembali kosong', async () => {
    assert.equal((await s2.post('/api/bookings/' + first.id + '/cancel')).status, 403);
    const r = await s1.post('/api/bookings/' + first.id + '/cancel'); assert.equal(r.status, 200); assert.equal(r.data.booking.status, 'cancelled');
    assert.equal((await anon.get('/api/availability?roomId=d21&date=' + MON)).data.days[0].slots['10'], 'free');
    assert.equal((await s1.post('/api/bookings/' + first.id + '/cancel')).status, 409);
  });
  await t('Batalkan seri berulang: sisa pertemuan dibatalkan, admin dikabari', async () => {
    const r = await s1.post('/api/series/' + series + '/cancel'); assert.equal(r.data.cancelled, 3);
    assert.match((await adm.get('/api/notifications')).data.notifications[0].text, /membatalkan seri/);
  });
  await t('Pembatalan oleh admin dinonaktifkan secara bawaan (menunggu keputusan tim)', async () => {
    const p = (await s1.post('/api/bookings', book({ roomId: 'd12', start: 9, end: 10, people: 3 }))).data.bookings[0];
    await adm.post('/api/bookings/decide', { ids: [p.id], status: 'approved' });
    assert.equal((await adm.post('/api/bookings/' + p.id + '/cancel', { reason: 'x' })).status, 403);
  });

  // ---- Ruangan (KF-03, KF-04) ----
  await t('KF-03 admin menambah ruangan; nama kembar ditolak', async () => {
    const body = { name: 'Ruang Uji D4.1', gedung: 'Gedung D', type: 'Diskusi', cap: 6, fas: ['AC'], days: [1, 2, 3], open: 8, close: 16 };
    const r = await adm.post('/api/rooms', body); assert.equal(r.status, 201); assert.equal(r.data.room.cap, 6);
    assert.equal((await adm.post('/api/rooms', body)).status, 400);
  });
  await t('KF-03 jam operasional tidak boleh bertentangan dengan reservasi aktif; ruangan beraktivitas tidak bisa dihapus', async () => {
    const act = (await adm.get('/api/bookings?status=approved&roomId=d12')).data.bookings[0];
    const rm = (await adm.get('/api/rooms')).data.rooms.find((x) => x.id === 'd12');
    const r = await adm.put('/api/rooms/d12', { name: rm.name, gedung: rm.gedung, type: rm.type, cap: rm.cap, fas: rm.fas, days: [1, 2, 3, 4, 5, 6], open: 13, close: 17 });
    assert.equal(r.status, 400); assert.match(r.data.errors.time, /reservasi aktif/);
    const d = await adm.del('/api/rooms/d12'); assert.equal(d.status, 409); assert.ok(act);
  });
  await t('KF-04 ruangan tanpa reservasi aktif bisa diubah dan dihapus', async () => {
    const id = (await adm.get('/api/rooms')).data.rooms.find((x) => x.name === 'Ruang Uji D4.1').id;
    const u = await adm.put('/api/rooms/' + id, { name: 'Ruang Uji D4.1', gedung: 'Gedung D', type: 'Rapat', cap: 8, fas: [], days: [1], open: 9, close: 12 });
    assert.equal(u.status, 200); assert.equal(u.data.room.type, 'Rapat');
    assert.equal((await adm.del('/api/rooms/' + id)).status, 200);
  });

  // ---- Rekap & ekspor ----
  await t('Ekspor rekap CSV: berisi header dan data, rumus berbahaya dinetralkan, tercatat di log', async () => {
    await s2.post('/api/bookings', book({ roomId: 'd14', start: 14, end: 15, people: 4, purpose: '=HYPERLINK("http://x")' }));
    const r = await adm.get('/api/recap?format=csv&from=2026-11-23&to=2026-12-31'); assert.equal(r.status, 200);
    assert.ok(r.headers.get('content-type').includes('text/csv')); assert.ok(r.data.startsWith('\ufeffTanggal;Hari;'));
    assert.ok(r.data.includes("'=HYPERLINK")); assert.ok(!/;=HYPERLINK/.test(r.data));
    assert.equal((await adm.get('/api/audit')).data.log[0].action, 'export');
    assert.equal((await adm.get('/api/recap?from=2026-12-31&to=2026-11-01')).status, 400);
    const j = (await adm.get('/api/recap?status=approved')).data; assert.ok(j.stats.approved >= 1 && j.stats.hours >= 1);
  });

  // ---- SSO ----
  await t('SSO simulasi: mahasiswa, admin, dan kredensial salah', async () => {
    const m = client(base), a = client(base);
    const r = await m.post('/api/auth/sso', { id: '2210511002', password: 'mhs123' }); assert.equal(r.status, 200); assert.equal(r.data.user.role, 'mahasiswa'); assert.equal(r.data.user.sso, true);
    assert.equal((await a.post('/api/auth/sso', { id: 'ADM001', password: 'admin123' })).data.user.role, 'admin');
    assert.equal((await client(base).post('/api/auth/sso', { id: '2210511002', password: 'salah' })).status, 401);
    assert.equal(app.db.prepare("SELECT password FROM users WHERE email='dewi@kampus.ac.id'").get().password, '!sso'); // sandi kampus tidak disimpan
    assert.equal((await client(base).post('/api/auth/login', { email: 'dewi@kampus.ac.id', password: '!sso' })).status, 401);
  });
  await t('Logout menghapus sesi', async () => {
    const c = client(base); await c.post('/api/auth/login', { email: 'satu@kampus.ac.id', password: 'rahasia1' });
    assert.ok((await c.get('/api/auth/me')).data.user); await c.post('/api/auth/logout'); assert.equal((await c.get('/api/auth/me')).data.user, null);
  });

  // ---- Keamanan permintaan & berkas statis ----
  await t('Permintaan non-JSON (CSRF form) dan Origin asing ditolak', async () => {
    const r = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' }); assert.equal(r.status, 415);
    const o = await anon.post('/api/auth/logout', {}, { Origin: 'http://situs-lain.example' }); assert.equal(o.status, 403);
  });
  await t('Berkas antarmuka disajikan; berkas server dan database tidak bisa diunduh', async () => {
    const fs = require('node:fs'), path = require('node:path'), dir = path.join(__dirname, '_tmp_public'); fs.mkdirSync(dir, { recursive: true });
    ['index.html', 'style.css', 'app.js'].forEach((f) => fs.writeFileSync(path.join(dir, f), 'x'));
    const a2 = createServer({ clock: () => NOW, publicDir: dir }); await new Promise((ok) => a2.server.listen(0, ok));
    const b2 = 'http://127.0.0.1:' + a2.server.address().port;
    assert.equal((await fetch(b2 + '/app.js')).status, 200); assert.equal((await fetch(b2 + '/')).status, 200);
    assert.equal((await fetch(b2 + '/server.js')).status, 404); assert.equal((await fetch(b2 + '/data/reservasi.db')).status, 404); assert.equal((await fetch(b2 + '/../server/db.js')).status, 404);
    await a2.close(); fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---- Fitur admin membatalkan (aktif) ----
  await t('Opsi ADMIN_CANCEL aktif: admin membatalkan reservasi disetujui dengan alasan wajib', async () => {
    const a3 = createServer({ clock: () => NOW, adminCancel: true }); await new Promise((ok) => a3.server.listen(0, ok));
    const b3 = 'http://127.0.0.1:' + a3.server.address().port, ad = client(b3), st = client(b3);
    await ad.post('/api/auth/login', { email: 'admin@kampus.ac.id', password: 'admin123' }); await st.post('/api/auth/login', { email: 'mahasiswa@kampus.ac.id', password: 'mahasiswa123' });
    const p = (await st.post('/api/bookings', book())).data.bookings[0]; await ad.post('/api/bookings/decide', { ids: [p.id], status: 'approved' });
    assert.equal((await ad.post('/api/bookings/' + p.id + '/cancel', {})).status, 400);
    const r = await ad.post('/api/bookings/' + p.id + '/cancel', { reason: 'Ruangan dipakai rapat rektorat.' }); assert.equal(r.status, 200); assert.equal(r.data.booking.status, 'cancelled');
    assert.match((await st.get('/api/notifications')).data.notifications[0].sub, /rektorat/);
    assert.equal((await ad.get('/api/audit')).data.log[0].action, 'admin-cancel');
    await a3.close();
  });

  await app.close();
  console.log(results.join('\n')); console.log('\n' + pass + ' lulus, ' + fail + ' gagal'); process.exit(fail ? 1 : 0);
})();
