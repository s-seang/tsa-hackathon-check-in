// ---------------------------------------------------------------
// cloud.js — keeps a copy of everything in a Postgres database, so a host
// that erases its files (Render's free plan: at every restart, sleep or push)
// loses nothing.
//
// Turned on by DATABASE_URL. At start-up the app loads everything from that
// database; after that, every change is copied there within about a second.
// A history copy is also kept every 5 minutes (newest 500), to undo mistakes.
//
// Safety rule: nothing is written until the start-up load has succeeded, so a
// database that is briefly unreachable can never be overwritten by an empty
// or older list.
// ---------------------------------------------------------------

const store = require('./store');

let pool = null;
let ready = false; // loaded from the database: only now may we write to it
let failing = false; // the last write failed
let lastSaved = null; // the data last written (to skip writes when nothing changed)
let lastOk = null; // time of the last successful write
let lastHistory = 0;
let queue = Promise.resolve();

const HISTORY_EVERY = 5 * 60 * 1000;
const HISTORY_KEEP = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Everything worth keeping, as text (without the "created at" time, so unchanged data compares equal). */
function content() {
  const { created_at: _, ...rest } = store.backup();
  return JSON.stringify(rest);
}

function needsSsl(url) {
  try {
    const { hostname, searchParams } = new URL(url);
    if (searchParams.has('sslmode')) return false; // let the URL decide
    // Render's internal address has no dots (dpg-…-a); the external one needs SSL.
    return hostname.includes('.') && !['localhost', '127.0.0.1'].includes(hostname);
  } catch {
    return false;
  }
}

/**
 * Connect and load. Returns { enabled, loaded, error }.
 * `client` (anything with an async query(sql, params)) is for tests.
 */
async function init({ url = process.env.DATABASE_URL, client, attempts = 8, wait = 2000 } = {}) {
  if (!url && !client) return { enabled: false };
  if (client) {
    pool = client;
  } else {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: url,
      ssl: needsSsl(url) ? { rejectUnauthorized: false } : undefined,
      max: 3,
      connectionTimeoutMillis: 10000,
      query_timeout: 15000,
    });
    pool.on('error', (err) => console.error('Database connection problem:', err.message));
  }

  let lastError = null;
  for (let i = 1; i <= attempts; i++) {
    let rows;
    try {
      await pool.query('CREATE TABLE IF NOT EXISTS checkin_copy (id INT PRIMARY KEY, saved_at TIMESTAMPTZ NOT NULL, data JSONB NOT NULL)');
      await pool.query('CREATE TABLE IF NOT EXISTS checkin_history (id SERIAL PRIMARY KEY, saved_at TIMESTAMPTZ NOT NULL, data JSONB NOT NULL)');
      ({ rows } = await pool.query('SELECT data FROM checkin_copy WHERE id = 1'));
    } catch (err) {
      lastError = err;
      console.error(`  Database not reachable (try ${i} of ${attempts}): ${err.message}`);
      if (i < attempts) await sleep(wait * i);
      continue;
    }
    let loaded = null;
    const data = rows.length ? (typeof rows[0].data === 'string' ? JSON.parse(rows[0].data) : rows[0].data) : null;
    if (data && Array.isArray(data.participants) && data.participants.length) {
      try {
        loaded = store.restore(data);
      } catch (err) {
        // Don't overwrite a copy we couldn't read: stay off, so it can be fixed by hand.
        console.error(`  The copy in the database could not be read: ${err.message}`);
        return { enabled: true, error: err };
      }
    }
    ready = true;
    lastSaved = loaded ? content() : null;
    return { enabled: true, loaded };
  }
  return { enabled: true, error: lastError };
}

async function writeNow() {
  if (!ready) return false;
  const data = content();
  if (data === lastSaved && !failing) return true;
  try {
    await pool.query(
      `INSERT INTO checkin_copy (id, saved_at, data) VALUES (1, now(), $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET saved_at = excluded.saved_at, data = excluded.data`,
      [data],
    );
    lastSaved = data;
    lastOk = new Date().toISOString();
    failing = false;
  } catch (err) {
    failing = true;
    console.error('Saving to the database failed (will retry):', err.message);
    return false;
  }
  if (Date.now() - lastHistory > HISTORY_EVERY) {
    try {
      await pool.query('INSERT INTO checkin_history (saved_at, data) VALUES (now(), $1::jsonb)', [data]);
      await pool.query('DELETE FROM checkin_history WHERE id NOT IN (SELECT id FROM checkin_history ORDER BY id DESC LIMIT $1)', [HISTORY_KEEP]);
      lastHistory = Date.now();
    } catch (err) {
      console.error('Saving a history copy failed:', err.message);
    }
  }
  return true;
}

/** Write the latest data now (one write at a time). Resolves to true if it is safely saved. */
function flush() {
  queue = queue.then(writeNow, writeNow);
  return queue;
}

/** Copy changes every second, and once more when the host stops the app. */
function startAutoSave(ms = 1000) {
  if (!pool) return;
  setInterval(flush, ms).unref();
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, async () => {
      await Promise.race([flush(), sleep(8000)]);
      process.exit(0);
    });
  }
}

const enabled = () => Boolean(pool);
const ok = () => ready && !failing;
const lastSave = () => lastOk;

/** For tests: forget everything. */
function reset() {
  pool = null;
  ready = false;
  failing = false;
  lastSaved = null;
  lastOk = null;
  lastHistory = 0;
  queue = Promise.resolve();
}

module.exports = { init, flush, startAutoSave, enabled, ok, lastSave, needsSsl, reset };
