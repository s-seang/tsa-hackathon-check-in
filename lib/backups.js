// ---------------------------------------------------------------
// backups.js — automatic copies of the whole database, in data/backups.
//
// A copy is made when the app starts, every time someone logs in, and every
// 5 minutes while things change (check-ins, edits). The newest 200 are kept.
// To go back to a copy: stop the app, copy it over data/checkin.db, start again.
// ---------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const store = require('./store');

const DIR = process.env.BACKUP_DIR || path.join(path.dirname(store.DB_FILE), 'backups');
const KEEP = 200;
let last = null; // { at, file, version }

const stamp = (d) => d.toISOString().replace(/[:.]/g, '-').slice(0, 19);

/** Make a copy now. Returns the time, or null if it failed (the app keeps working either way). */
function backupNow(reason) {
  try {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const now = new Date();
    const file = path.join(DIR, `checkin-${stamp(now)}-${reason}.db`);
    store.copyTo(file);
    fs.chmodSync(file, 0o600);
    last = { at: now.toISOString(), file, version: store.version() };
    const old = fs.readdirSync(DIR).filter((f) => /^checkin-.*\.db$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - KEEP))) fs.unlinkSync(path.join(DIR, f));
    return last.at;
  } catch (err) {
    console.error('Backup failed:', err.message);
    return null;
  }
}

/** Every few minutes: a copy, but only if something changed since the last one. */
function startAutoBackup(minutes = 5) {
  const timer = setInterval(() => {
    if (!last || last.version !== store.version()) backupNow('auto');
  }, minutes * 60 * 1000);
  timer.unref(); // don't keep the process alive just for this
}

const lastBackup = () => (last ? last.at : null);

module.exports = { backupNow, startAutoBackup, lastBackup, BACKUP_DIR: DIR };
