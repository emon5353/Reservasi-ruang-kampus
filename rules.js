'use strict';
// Aturan bisnis AB-01 s.d. AB-10 dijalankan di server (KNF-01, KNF-02).
const DAY_NAMES = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const SLOT_HOURS = [8, 9, 10, 11, 13, 14, 15, 16]; // 12.00-13.00 istirahat (AB-08)
const MAX_HOURS = 3;                               // AB-06
const MAX_REPEAT = 12;
const REPEAT_STEP = { weekly: 7, biweekly: 14 };

const pad = (n) => String(n).padStart(2, '0');
const hh = (n) => pad(n) + ':00';
const hr = (s) => parseInt(String(s).slice(0, 2), 10);
const fmtRange = (s, e) => pad(s) + '.00\u2013' + pad(e) + '.00';
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => typeof s === 'string' && ISO.test(s) && !isNaN(new Date(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const weekday = (s) => new Date(s + 'T00:00:00Z').getUTCDay();
function addDays(s, n) { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

// Waktu sekarang menurut zona kampus (WIB). Bisa diganti saat pengujian.
function realNow(tz) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  return { date: g('year') + '-' + g('month') + '-' + g('day'), hour: +g('hour') % 24, minute: +g('minute') };
}
const isPast = (date, h, now) => date < now.date || (date === now.date && h <= now.hour);
const isEnded = (b, now) => b.tanggal < now.date || (b.tanggal === now.date && hr(b.jam_selesai) <= now.hour);

// Baris tabel ruangan -> objek kerja
function roomObj(r) {
  return r && { id: r.id, name: r.nama_ruangan, gedung: r.gedung, type: r.jenis_ruangan, cap: r.kapasitas,
    fas: r.fasilitas ? r.fasilitas.split(',') : [], days: r.hari_operasional.split(',').filter(Boolean).map(Number),
    open: hr(r.jam_buka), close: hr(r.jam_tutup), foto: r.foto || null };
}

function openHour(room, date, h) { return room.days.includes(weekday(date)) && h >= room.open && h < room.close; }

function outsideReason(room, date, start, end) {
  const day = weekday(date);
  if (!room.days.includes(day)) return room.name + ' tidak beroperasi pada hari ' + DAY_NAMES[day] + '.';
  if (start < room.open || end > room.close) return 'Di luar jam operasional ' + room.name + ' (' + fmtRange(room.open, room.close) + ').';
  for (let h = start; h < end; h++) if (!SLOT_HOURS.includes(h)) return 'Jam ' + fmtRange(start, end) + ' melewati waktu istirahat 12.00\u201313.00. Pilih jam lain.';
  return '';
}

function findClash(db, roomId, date, start, end, ignoreId) {
  return db.prepare(`SELECT * FROM reservasi WHERE ruangan_id = ? AND tanggal = ? AND status IN ('pending','approved')
    AND jam_mulai < ? AND ? < jam_selesai AND id <> ? LIMIT 1`).get(roomId, date, hh(end), hh(start), ignoreId || '');
}

// Validasi waktu satu tanggal. Mengembalikan teks masalah, atau '' bila lolos (KF-07).
function timeProblem(db, room, date, start, end, now) {
  if (!room) return 'Ruangan tidak ditemukan. Pilih ruangan lain.';
  if (!Number.isInteger(start) || !Number.isInteger(end)) return 'Jam mulai dan selesai harus berupa jam bulat.';
  if (!(end > start)) return 'Jam selesai harus lebih besar dari jam mulai.';
  if (end - start > MAX_HOURS) return 'Durasi maksimal ' + MAX_HOURS + ' jam per pengajuan.';
  if (isPast(date, start, now)) return 'Jam mulai sudah lewat. Pilih jam lain atau tanggal lain.';
  const out = outsideReason(room, date, start, end);
  if (out) return out;
  const c = findClash(db, room.id, date, start, end);
  if (c) return 'Jam ' + fmtRange(start, end) + ' bentrok dengan reservasi lain (' + fmtRange(hr(c.jam_mulai), hr(c.jam_selesai)) + ', ' + (c.status === 'approved' ? 'disetujui' : 'menunggu') + ').';
  return '';
}

function slotMap(db, room, date, now) {
  const m = {};
  SLOT_HOURS.forEach((h) => { m[h] = !openHour(room, date, h) ? 'closed' : isPast(date, h, now) ? 'past' : 'free'; });
  db.prepare(`SELECT jam_mulai, jam_selesai, status FROM reservasi WHERE ruangan_id = ? AND tanggal = ? AND status IN ('pending','approved')`)
    .all(room.id, date).forEach((b) => { for (let h = hr(b.jam_mulai); h < hr(b.jam_selesai); h++) if (m[h]) m[h] = b.status === 'approved' ? 'booked' : 'pending'; });
  return m;
}

// Validasi data ruangan (sama dengan saveRoom di app.js)
function roomErrors(db, body, old, now) {
  const e = {};
  const name = String(body.name || '').trim(), gedung = String(body.gedung || '').trim();
  const cap = Number(body.cap), open = Number(body.open), close = Number(body.close);
  const days = Array.isArray(body.days) ? [...new Set(body.days.map(Number))] : [];
  if (name.length < 3) e.name = 'Isi nama ruangan (minimal 3 karakter).';
  else if (db.prepare('SELECT 1 FROM ruangan WHERE nama_ruangan = ? AND id <> ?').get(name, old ? old.id : '')) e.name = 'Nama ruangan ini sudah dipakai.';
  if (!gedung) e.gedung = 'Isi nama gedung.';
  if (!['Diskusi', 'Rapat', 'Kelas', 'Aula'].includes(body.type)) e.type = 'Jenis ruangan tidak valid.';
  if (!Number.isInteger(cap) || cap < 1) e.cap = 'Kapasitas harus bilangan bulat, minimal 1.';
  else if (cap > 500) e.cap = 'Kapasitas maksimal 500 orang.';
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) e.days = 'Pilih minimal satu hari operasional.';
  if (!Number.isInteger(open) || !Number.isInteger(close) || open < 0 || close > 24) e.time = 'Jam operasional tidak valid.';
  else if (!(close > open)) e.time = 'Jam tutup harus lebih besar dari jam buka.';
  else if (old && !e.days) {
    const cand = { name: old.name, days, open, close };
    const n = db.prepare(`SELECT tanggal, jam_mulai, jam_selesai FROM reservasi WHERE ruangan_id = ? AND status IN ('pending','approved')`).all(old.id)
      .filter((b) => !isEnded(b, now) && outsideReason(cand, b.tanggal, hr(b.jam_mulai), hr(b.jam_selesai))).length;
    if (n) e.time = 'Ada ' + n + ' reservasi aktif di luar hari atau jam baru. Tolak atau batalkan dulu reservasi itu.';
  }
  const foto = body.foto == null ? null : String(body.foto);
  if (foto && (!/^data:image\/(jpeg|png|webp);base64,/.test(foto) || foto.length > 1500000)) e.foto = 'Foto harus JPG, PNG, atau WebP dan maksimal sekitar 1 MB.';
  return { e, v: { name, gedung, type: body.type, cap, open, close, days, foto,
    fas: String(Array.isArray(body.fas) ? body.fas.join(',') : body.fas || '').split(',').map((x) => x.trim()).filter(Boolean) } };
}

module.exports = { DAY_NAMES, SLOT_HOURS, MAX_HOURS, MAX_REPEAT, REPEAT_STEP, pad, hh, hr, fmtRange, validDate, weekday, addDays, realNow, isPast, isEnded,
  roomObj, openHour, outsideReason, findClash, timeProblem, slotMap, roomErrors };
