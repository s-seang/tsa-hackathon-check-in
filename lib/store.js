// ---------------------------------------------------------------
// store.js — keeps the list of participants in a database.
//
// The database is one SQLite file (data/checkin.db), using the
// SQLite built into Node.js, so there is nothing extra to install.
// Tables:
//   participants  one row per person (id is what goes in the QR code)
//   checkins      one row per scan (participant_id, at)
//   email_log     one row per QR email tried: to whom, from which Gmail, sent or failed
//   sends         the result of each "Send" (totals, failures), as JSON
//   activity      imports, exports, deletes, logins… (see lib/audit.js)
//   settings      small things to remember, e.g. the email draft
//
// The list is also kept in memory for speed. Every change is written
// to the database right away (save()), so nothing is lost if the
// server is stopped.
// ---------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { formatName } = require('./names');

// Tests point DB_FILE at a temporary file so real data is never touched.
const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'checkin.db');
// The old JSON file. If it exists when the database is new, its data is copied in once.
const OLD_JSON_FILE = path.join(path.dirname(DB_FILE), 'participants.json');

let db = null;
let participants = [];
// What each participant looked like when last saved, so save() only writes rows that changed.
let savedRows = new Map();
// Goes up with every saved change, so automatic backups only run when there is something new.
let changes = 0;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS participants (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    email       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    extra       TEXT NOT NULL DEFAULT '{}',   -- other CSV columns, as JSON
    qr_sent     INTEGER NOT NULL DEFAULT 0,
    qr_sent_at  TEXT,
    qr_error    TEXT,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS checkins (
    participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    at             TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS checkins_by_participant ON checkins(participant_id);
  -- No foreign key: the history stays even if the participant is deleted later.
  CREATE TABLE IF NOT EXISTS email_log (
    id             INTEGER PRIMARY KEY,
    at             TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    name           TEXT NOT NULL,
    email          TEXT NOT NULL,
    subject        TEXT,
    sent_from      TEXT,
    status         TEXT NOT NULL,   -- 'sent' or 'failed'
    error          TEXT
  );
  CREATE TABLE IF NOT EXISTS sends (started_at TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS activity (
    id      INTEGER PRIMARY KEY,
    at      TEXT NOT NULL,
    action  TEXT NOT NULL,
    ip      TEXT,
    details TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Open the database and load participants into memory (called once when the server starts). */
function load() {
  try {
    // mode 0o700 / 0o600 = only your user account on this computer can read the data.
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true, mode: 0o700 });
    const isNew = !fs.existsSync(DB_FILE);
    if (db) db.close();
    db = new DatabaseSync(DB_FILE);
    if (isNew) fs.chmodSync(DB_FILE, 0o600);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA);

    participants = readAll();
    savedRows = new Map(participants.map((p) => [p.id, snapshot(p)]));

    if (!participants.length && fs.existsSync(OLD_JSON_FILE)) migrateFromJson();
    importOlderHistory();
  } catch (err) {
    throw new Error(`Could not open the database ${DB_FILE}: ${err.message}. Fix or move the file, then restart.`);
  }
}

/** Once: bring in what was recorded before these tables existed (emails already sent, and data/audit.log). */
function importOlderHistory() {
  if (getSetting('history_imported')) return;
  const auditFile = path.join(path.dirname(DB_FILE), 'audit.log');
  const lines = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean) : [];
  db.exec('BEGIN');
  try {
    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; } // a half-written line
      if (entry && entry.time && entry.action) addActivity(entry);
    }
    for (const p of participants) {
      if (p.qr_sent && p.qr_sent_at) logEmail({ at: p.qr_sent_at, participant: p, status: 'sent' });
      else if (p.qr_error) logEmail({ participant: p, status: 'failed', error: p.qr_error });
    }
    setSetting('history_imported', new Date().toISOString());
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---- Settings, email history and activity ----

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : null;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

/** Record one QR email that was sent, or that failed. */
function logEmail({ at, participant: p, subject = null, from = null, status, error = null }) {
  db.prepare('INSERT INTO email_log (at, participant_id, name, email, subject, sent_from, status, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(at || new Date().toISOString(), p.id, p.name, p.email, subject, from, status, error);
}
const emailLog = () => db.prepare('SELECT * FROM email_log ORDER BY at, id').all();

/** Keep the progress/result of a send, so it is still there after a restart. */
function saveSend(job) {
  db.prepare('INSERT INTO sends (started_at, data) VALUES (?, ?) ON CONFLICT(started_at) DO UPDATE SET data = excluded.data')
    .run(job.startedAt, JSON.stringify(job));
}
function lastSend() {
  const row = db.prepare('SELECT data FROM sends ORDER BY started_at DESC LIMIT 1').get();
  return row ? JSON.parse(row.data) : null;
}

function addActivity({ time, action, ip = null, ...details }) {
  db.prepare('INSERT INTO activity (at, action, ip, details) VALUES (?, ?, ?, ?)').run(time, action, ip, JSON.stringify(details));
}

/** Read every participant (with their check-ins) from the database. */
function readAll() {
  const times = new Map();
  for (const c of db.prepare('SELECT participant_id, at FROM checkins ORDER BY at').all()) {
    if (!times.has(c.participant_id)) times.set(c.participant_id, []);
    times.get(c.participant_id).push(c.at);
  }
  return db.prepare('SELECT * FROM participants ORDER BY rowid').all().map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    extra: JSON.parse(r.extra || '{}'),
    checkins: times.get(r.id) || [],
    qr_sent: Boolean(r.qr_sent),
    qr_sent_at: r.qr_sent_at,
    qr_error: r.qr_error,
    created_at: r.created_at,
  }));
}

/** One-time copy of the old data/participants.json into the database. The JSON file is kept, renamed. */
function migrateFromJson() {
  const old = JSON.parse(fs.readFileSync(OLD_JSON_FILE, 'utf8'));
  if (!Array.isArray(old)) throw new Error(`${OLD_JSON_FILE} is not a list of participants`);
  participants = old.map(upgrade);
  save();
  fs.renameSync(OLD_JSON_FILE, OLD_JSON_FILE.replace(/\.json$/, '.migrated.json'));
  console.log(`  Moved ${participants.length} participants from participants.json into the database.`);
}

const snapshot = (p) =>
  JSON.stringify([p.name, p.email, p.extra || {}, p.checkins, Boolean(p.qr_sent), p.qr_sent_at || null, p.qr_error || null, p.created_at]);

/**
 * Write changes to the database: new or edited participants, their check-ins,
 * and removals. All in one transaction, so a crash can't leave half a change.
 */
function save({ replaceAll = false } = {}) {
  const upsert = db.prepare(`
    INSERT INTO participants (id, name, email, extra, qr_sent, qr_sent_at, qr_error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, email = excluded.email, extra = excluded.extra,
      qr_sent = excluded.qr_sent, qr_sent_at = excluded.qr_sent_at, qr_error = excluded.qr_error`);
  const clearCheckins = db.prepare('DELETE FROM checkins WHERE participant_id = ?');
  const addCheckin = db.prepare('INSERT INTO checkins (participant_id, at) VALUES (?, ?)');
  const removeOne = db.prepare('DELETE FROM participants WHERE id = ?');

  const next = new Map();
  const before = savedRows;
  db.exec('BEGIN');
  try {
    if (replaceAll) {
      db.exec('DELETE FROM participants'); // their check-ins go too
      savedRows = new Map();
    }
    for (const p of participants) {
      const snap = snapshot(p);
      next.set(p.id, snap);
      if (savedRows.get(p.id) === snap) continue; // unchanged
      upsert.run(p.id, p.name, p.email, JSON.stringify(p.extra || {}), p.qr_sent ? 1 : 0,
        p.qr_sent_at || null, p.qr_error || null, p.created_at || new Date().toISOString());
      clearCheckins.run(p.id);
      for (const at of p.checkins) addCheckin.run(p.id, at);
    }
    for (const id of savedRows.keys()) if (!next.has(id)) removeOne.run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    savedRows = before;
    throw err;
  }
  savedRows = next;
  changes++;
}

/** A complete copy of the database file, for automatic backups. */
function copyTo(file) {
  db.exec(`VACUUM INTO '${String(file).replace(/'/g, "''")}'`);
}
const version = () => changes;

/**
 * Put back check-ins kept on a scanning device (e.g. after the server lost them).
 * items: [{ id, at }]. Already-saved ones are skipped, so sending the same list twice is safe.
 */
function addCheckins(items) {
  let added = 0;
  let unknown = 0;
  const latest = Date.now() + 5 * 60 * 1000; // allow for a device clock a little ahead
  for (const item of items) {
    const p = findById(item && item.id);
    const at = item && typeof item.at === 'string' && !Number.isNaN(Date.parse(item.at)) ? new Date(item.at).toISOString() : null;
    if (!p) { unknown++; continue; }
    if (!at || Date.parse(at) > latest || p.checkins.includes(at)) continue;
    p.checkins.push(at);
    p.checkins.sort();
    added++;
  }
  if (added) save();
  return { added, unknown };
}

// ---- Full backup: move everything to another copy of the app, with the same QR codes ----

function backup() {
  return {
    type: 'event-checkin-backup',
    version: 1,
    created_at: new Date().toISOString(),
    participants,
    email_log: emailLog().map(({ id, ...e }) => e),
    email_draft: getSetting('email_draft'),
  };
}

/** Check a backup file completely before anything is changed. Throws a friendly Error. */
function readBackup(data) {
  if (!data || data.type !== 'event-checkin-backup' || data.version !== 1 || !Array.isArray(data.participants)) {
    throw new Error('This is not a backup file from this app.');
  }
  if (!data.participants.length) throw new Error('This backup has no participants.');
  if (data.participants.length > 20000) throw new Error('This backup has too many participants.');
  const time = (t) => (typeof t === 'string' && !Number.isNaN(Date.parse(t)) ? new Date(t).toISOString() : null);
  const text = (v, max) => (v === null || v === undefined ? null : String(v).slice(0, max));
  const ids = new Set();
  const emails = new Set();
  const list = data.participants.map((p, i) => {
    const bad = (why) => new Error(`The backup is damaged (person ${i + 1}: ${why}). Nothing was changed.`);
    if (!p || typeof p !== 'object') throw bad('no details');
    if (!/^[0-9A-F]{10}$/.test(p.id) || ids.has(p.id)) throw bad('wrong QR code');
    const email = String(p.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || emails.has(email.toLowerCase())) throw bad('wrong email');
    if (!p.name || String(p.name).length > 200) throw bad('wrong name');
    const checkins = Array.isArray(p.checkins) ? p.checkins.map(time) : [];
    if (checkins.includes(null)) throw bad('wrong check-in time');
    ids.add(p.id);
    emails.add(email.toLowerCase());
    const extra = p.extra && typeof p.extra === 'object' && !Array.isArray(p.extra) ? p.extra : {};
    return {
      id: p.id,
      name: String(p.name),
      email,
      extra: Object.fromEntries(Object.entries(extra).filter(([k]) => k !== '__proto__').slice(0, 300).map(([k, v]) => [k, String(v ?? '').slice(0, 5000)])),
      checkins: checkins.sort(),
      qr_sent: Boolean(p.qr_sent),
      qr_sent_at: time(p.qr_sent_at),
      qr_error: text(p.qr_error, 1000),
      created_at: time(p.created_at) || new Date().toISOString(),
    };
  });
  const log = (Array.isArray(data.email_log) ? data.email_log : [])
    .filter((e) => e && time(e.at) && e.participant_id && e.name && e.email)
    .map((e) => ({
      at: time(e.at),
      participant: { id: text(e.participant_id, 20), name: text(e.name, 200), email: text(e.email, 254) },
      subject: text(e.subject, 1000),
      from: text(e.sent_from, 254),
      status: e.status === 'sent' ? 'sent' : 'failed',
      error: text(e.error, 1000),
    }));
  const draft = data.email_draft && typeof data.email_draft === 'object' ? data.email_draft : null;
  return { list, log, draft };
}

/** Replace everything in this copy of the app with a backup. */
function restore(data) {
  const { list, log, draft } = readBackup(data);
  const before = participants;
  participants = list;
  try {
    save({ replaceAll: true });
  } catch (err) {
    participants = before;
    throw err;
  }
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM email_log');
    log.forEach(logEmail);
    if (draft) setSetting('email_draft', draft);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { participants: list.length, checkins: list.reduce((n, p) => n + p.checkins.length, 0) };
}

/**
 * If the list is empty at start-up, fill it from a backup file. Used on Render's free plan, where the
 * database is erased at each restart but a private "Secret File" stays. Never replaces an existing list.
 */
function seedIfEmpty(file) {
  if (participants.length || !file || !fs.existsSync(file)) return null;
  return restore(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/**
 * Older data files had one check-in per person (checked_in / checked_in_at).
 * Now every scan is kept in `checkins` (a list of times), so people can check in many times, on many days.
 */
function upgrade(p) {
  if (!Array.isArray(p.checkins)) p.checkins = p.checked_in_at ? [p.checked_in_at] : [];
  delete p.checked_in;
  delete p.checked_in_at;
  return p;
}

const pad = (n) => String(n).padStart(2, '0');
/** The calendar day of a time, on this computer's clock, like "2026-11-25". */
function dayKey(time) {
  const d = new Date(time);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const today = () => dayKey(new Date());

/**
 * A participant plus a summary of their attendance, for the web page and exports:
 * checked_in = checked in at least once today.
 */
function view(p) {
  const t = today();
  const todayCount = p.checkins.filter((c) => dayKey(c) === t).length;
  return {
    ...p,
    checked_in: todayCount > 0,
    checked_in_at: p.checkins[p.checkins.length - 1] || null, // most recent check-in
    checkins_today: todayCount,
    days_attended: new Set(p.checkins.map(dayKey)).size,
  };
}

/** A short random ID. This is what goes inside each participant's QR code. */
function newId() {
  let id;
  do {
    id = crypto.randomBytes(5).toString('hex').toUpperCase(); // e.g. "9F2A7C01BE"
  } while (participants.some((p) => p.id === id));
  return id;
}

function all() {
  return participants;
}

function findById(id) {
  const wanted = String(id || '').trim().toUpperCase();
  if (!/^[0-9A-F]{10}$/.test(wanted)) return null; // IDs are always 10 hex characters
  return participants.find((p) => p.id === wanted) || null;
}

function findByEmail(email) {
  const wanted = String(email || '').trim().toLowerCase();
  return participants.find((p) => p.email.toLowerCase() === wanted) || null;
}

/** Add one participant. Returns the new record. Caller is responsible for calling save(). */
function add({ name, email, extra = {} }) {
  const p = {
    id: newId(),
    name: formatName(name), // "SOK Dara"
    email: email.trim(),
    extra, // any other CSV columns (e.g. organization), kept for exports
    checkins: [], // the time of every check-in (scan)
    qr_sent: false,
    qr_sent_at: null,
    qr_error: null, // last email error, if sending failed
    created_at: new Date().toISOString(),
  };
  participants.push(p);
  return p;
}

/**
 * Change someone's details. Their ID, so also their QR code, and their check-ins stay the same.
 * With a new email address they count as "not sent": the QR email went to the old one.
 */
function update(p, { name, email, extra }) {
  const before = { name: p.name, email: p.email, extra: p.extra, qr_sent: p.qr_sent, qr_sent_at: p.qr_sent_at, qr_error: p.qr_error };
  p.name = formatName(name);
  if (email.toLowerCase() !== p.email.toLowerCase()) Object.assign(p, { qr_sent: false, qr_sent_at: null, qr_error: null });
  p.email = email;
  p.extra = extra;
  try {
    save();
  } catch (err) {
    Object.assign(p, before); // keep memory and database the same
    throw err;
  }
  return p;
}

/** Remove one participant by ID. Returns the removed record, or null. */
function remove(id) {
  const p = findById(id);
  if (!p) return null;
  participants = participants.filter((x) => x !== p);
  save();
  return p;
}

function removeAll() {
  participants = [];
  save();
}

function stats() {
  const t = today();
  const all = participants.flatMap((p) => p.checkins.map((at) => ({ at, day: dayKey(at), p })));
  // Attendance per day: how many people came, and how many scans in total.
  const byDay = new Map();
  for (const c of all) {
    const d = byDay.get(c.day) || { day: c.day, people: new Set(), checkins: 0 };
    d.people.add(c.p.id);
    d.checkins++;
    byDay.set(c.day, d);
  }
  const days = [...byDay.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((d) => ({ day: d.day, people: d.people.size, checkins: d.checkins }));
  const recent = all
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 8)
    .map((c) => ({ id: c.p.id, name: c.p.name, at: c.at }));
  const todayInfo = days.find((d) => d.day === t);
  return {
    today: t,
    total: participants.length,
    checkedIn: todayInfo ? todayInfo.people : 0, // people present today
    checkinsToday: todayInfo ? todayInfo.checkins : 0,
    days,
    recent,
    qrSent: participants.filter((p) => p.qr_sent).length,
    qrFailed: participants.filter((p) => !p.qr_sent && p.qr_error).length,
  };
}

module.exports = { copyTo, version, addCheckins, backup, restore, seedIfEmpty, getSetting, setSetting, logEmail, emailLog, saveSend, lastSend, addActivity, load, save, all, findById, findByEmail, add, update, remove, removeAll, stats, view, dayKey, upgrade, DB_FILE };
