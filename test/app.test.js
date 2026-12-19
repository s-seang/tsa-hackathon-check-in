// ---------------------------------------------------------------
// Automated checks. Run with:  npm test
// Uses a temporary data file, so your real participant list is never touched.
// ---------------------------------------------------------------

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-test-'));
process.env.DB_FILE = path.join(tmpDir, 'checkin.db');
process.env.ENV_FILE = path.join(tmpDir, '.env'); // never touch the real .env
process.env.SEND_DELAY_MS = '0';
// Make sure tests never send real email. (Empty strings, so a real .env can't fill them in.)
process.env.GMAIL_USER = '';
process.env.GMAIL_APP_PASSWORD = '';
process.env.ALLOWED_HOSTS = '';
process.env.ADMIN_USER = '';
process.env.ADMIN_PASSWORD_HASH = '';
process.env.SESSION_SECRET = '';

const app = require('../server');

let server;
let base;
let sessionCookie = '';
const realFetch = globalThis.fetch;
// Every request in the tests is logged in, unless it passes { anonymous: true }.
globalThis.fetch = (url, opts = {}) => {
  const headers = { ...(opts.headers || {}) };
  if (!opts.anonymous && sessionCookie) headers.Cookie = sessionCookie;
  return realFetch(url, { ...opts, headers });
};

before(async () => {
  server = app.listen(0); // 0 = any free port
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${server.address().port}`;

  // Create the admin account, then send the login cookie with every request in these tests.
  const res = await realFetch(base + '/api/auth/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'correct horse' }),
  });
  assert.equal(res.status, 200, 'account setup works');
  sessionCookie = res.headers.get('set-cookie').split(';')[0];
});

after(() => {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const get = (url) => fetch(base + url);
const post = (url, body, extraHeaders = {}) =>
  fetch(base + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });

test('server starts and serves the page', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Check-in Scanner/);
  const lib = await get('/vendor/html5-qrcode.min.js');
  assert.equal(lib.status, 200, 'QR scanner library should be served locally');
});

test('CSV import adds valid rows and skips bad/duplicate ones', async () => {
  const csv =
    '﻿Name,Email,Team Name\n' +
    'Sok Dara,dara@example.com,TSA\n' +
    '"Chan, Sophea",sophea@example.com,MPTC\n' +
    'No Email,,X\n' +
    'Bad Email,not-an-email,X\n' +
    'Dara Again,DARA@example.com,TSA\n' +
    'សុខ ដារ៉ា,khmer@example.com,TSA\n';
  const res = await post('/api/participants/import', { csv });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.added, 3);
  assert.equal(data.skipped.length, 3);

  // Importing the same file again adds nobody.
  const again = await (await post('/api/participants/import', { csv })).json();
  assert.equal(again.added, 0);

  const list = await (await get('/api/participants')).json();
  assert.equal(list.length, 3);
  assert.equal(list[1].name, 'CHAN, Sophea');
  assert.equal(list[0].extra['Team Name'], 'TSA');
});

test('CSV import without an email column gives a clear error', async () => {
  const res = await post('/api/participants/import', { csv: 'name,phone\nA,123\n' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /email/i);
});

test('check-in works, then reports "already checked in", and unknown codes are not found', async () => {
  const [p] = await (await get('/api/participants')).json();

  const first = await (await post('/api/checkin', { code: p.id })).json();
  assert.equal(first.status, 'checked_in');
  assert.ok(first.participant.checked_in_at);

  const second = await (await post('/api/checkin', { code: ` ${p.id.toLowerCase()} ` })).json();
  assert.equal(second.status, 'already_checked_in');
  assert.equal(second.participant.checked_in_at, first.participant.checked_in_at);

  const unknown = await post('/api/checkin', { code: 'NOPE123' });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).status, 'not_found');

  const stats = await (await get('/api/stats')).json();
  assert.equal(stats.checkedIn, 1);
});

test('QR code image is a PNG', async () => {
  const [p] = await (await get('/api/participants')).json();
  const res = await get(`/api/participants/${p.id}/qr.png`);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
});

test('export of all participants downloads as CSV', async () => {
  const res = await get('/api/export/all.csv');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="participants-all-.*\.csv"/);
  const text = await res.text();
  const lines = text.trim().split('\r\n');
  assert.equal(lines.length, 4); // header + 3 people
  assert.match(lines[0], /^﻿?Name,Email,Team Name,Check-ins,From team/);
  assert.ok(text.includes(',TSA'), 'team is exported');
  assert.ok(text.includes('"CHAN, Sophea"'), 'commas inside names must be quoted');
  assert.ok(text.includes('សុខ ដារ៉ា'), 'Khmer names must survive');
});

test('present participants export only includes people who checked in', async () => {
  const res = await get('/api/export/present.csv');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /participants-present-.*\.csv/);
  const lines = (await res.text()).trim().split('\r\n');
  assert.equal(lines.length, 2); // header + 1 person
  assert.match(lines[0], /^﻿?Name,Email,Team Name,Check-ins,From team,"\w{3}, \w{3} \d+, \d{4}"/);
  assert.match(lines[1], /,1,[^,]*,\d{1,2}:\d{2} (AM|PM)/);
});

test('attendance log export has one row per check-in', async () => {
  const res = await get('/api/export/attendance.csv');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attendance-log-.*\.csv/);
  const lines = (await res.text()).trim().split('\r\n');
  assert.equal(lines.length, 2); // header + 1 check-in
  assert.match(lines[0], /date,weekday,time,check_in_number_that_day,id,name,email/);
  assert.match(lines[1], /^\d{4}-\d{2}-\d{2},\w+day,\d{1,2}:\d{2} (AM|PM),1,/);
});

test('the same person can check in again later, and on other days', async () => {
  const store = require('../lib/store');
  const added = await (await post('/api/participants', { name: 'Multi Day', email: 'multi@example.com' })).json();
  const rec = store.findById(added.id);
  const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const twoMinAgo = new Date(Date.now() - 120 * 1000).toISOString();
  rec.checkins.push(yesterday, twoMinAgo); // attended yesterday, and once today already
  const r = await (await post('/api/checkin', { code: added.id })).json();
  assert.equal(r.status, 'checked_in', 'a later scan counts as a new check-in');
  assert.equal(r.participant.checkins.length, 3);
  assert.equal(r.participant.days_attended, new Date(yesterday).getDate() === new Date().getDate() ? 1 : 2);
  // Remove one check-in by its time
  const del = await fetch(`${base}/api/participants/${added.id}/checkins`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ at: yesterday }),
  });
  assert.equal(del.status, 200);
  assert.equal((await del.json()).checkins.length, 2);
  const stats = await (await get('/api/stats')).json();
  assert.ok(Array.isArray(stats.days) && stats.days.length >= 1);
  assert.ok(stats.recent[0].name);
  await fetch(`${base}/api/participants/${added.id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' });
});

test('old data files with one check-in are upgraded', () => {
  const store = require('../lib/store');
  const old = { id: 'AAAAAAAAAA', name: 'Old', email: 'o@x.com', checked_in: true, checked_in_at: '2025-01-01T09:00:00.000Z' };
  const p = store.upgrade({ ...old });
  assert.deepEqual(p.checkins, [old.checked_in_at]);
  assert.equal(p.checked_in, undefined);
  assert.deepEqual(store.upgrade({ id: 'B', checked_in: false, checked_in_at: null }).checkins, []);
});

test('email preview shows the right person with placeholders filled in', async () => {
  const res = await post('/api/email/preview', { subject: 'Ticket for {{name}}', body: 'Hi {{name}} ({{email}}) from {{team name}}\n{{qr}}', index: 1 });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.total, 3);
  assert.equal(data.index, 1);
  assert.equal(data.subject, 'Ticket for CHAN, Sophea');
  assert.match(data.html, /Hi CHAN, Sophea \(sophea@example.com\) from MPTC/);
  assert.match(data.html, /data:image\/png;base64,/);
});

test('sending without Gmail set up gives a clear message', async () => {
  const cfg = await (await get('/api/config')).json();
  assert.equal(cfg.emailConfigured, false);
  assert.deepEqual(cfg.missingEmailSettings, ['GMAIL_USER', 'GMAIL_APP_PASSWORD']);
  const res = await post('/api/email/send', { subject: 'x', body: 'y' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Gmail/);
});

test('background sending saves qr_sent, records failures, and a retry only sends to the rest', async () => {
  const mailer = require('../lib/mailer');
  const sentTo = [];
  // Fake Gmail: fails for anyone whose address starts with "bad".
  mailer._setTransporter({
    sendMail: async (msg) => {
      if (msg.to.address.includes('bad')) throw Object.assign(new Error('Mailbox not found'), { code: 'EENVELOPE' });
      sentTo.push(msg.to.address);
    },
  });
  const people = [
    { id: 'A1', name: 'Good One', email: 'good1@example.com', qr_sent: false },
    { id: 'B2', name: 'Bad One', email: 'bad@example.com', qr_sent: false },
    { id: 'C3', name: 'Good Two', email: 'good2@example.com', qr_sent: false },
  ];
  const fakeStore = { save() {} };
  const waitForJob = async () => { while (mailer.job.running) await new Promise((r) => setTimeout(r, 5)); };

  mailer.startJob(people, 'Hi {{name}}', 'Your QR', fakeStore);
  await waitForJob();
  assert.equal(mailer.job.sent, 2);
  assert.equal(mailer.job.failed, 1);
  assert.equal(mailer.job.failures[0].email, 'bad@example.com');
  assert.match(mailer.job.failures[0].error, /Mailbox not found/);
  assert.deepEqual(people.map((p) => p.qr_sent), [true, false, true]);

  // Retry: only people without qr_sent.
  sentTo.length = 0;
  people[1].email = 'fixed@example.com';
  mailer.startJob(people.filter((p) => !p.qr_sent), 'Hi', 'Your QR', fakeStore);
  await waitForJob();
  assert.equal(sentTo.length, 1);
  assert.match(sentTo[0], /fixed@example.com/);
  assert.ok(people.every((p) => p.qr_sent));
});

// ======================= Security tests =======================

test('security: requests from another website (CSRF) are blocked', async () => {
  const evil = await post('/api/checkin', { code: 'X' }, { Origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  // A plain HTML form post (not JSON) is refused too.
  const form = await fetch(base + '/api/checkin', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=X',
  });
  assert.equal(form.status, 415);
});

test('security: unknown Host names are refused (DNS rebinding)', async () => {
  const http = require('http');
  const status = await new Promise((resolve) => {
    http.get({ host: 'localhost', port: server.address().port, path: '/', headers: { Host: 'evil.example' } },
      (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(status, 421);
});

test('security: protective headers are sent', async () => {
  const res = await get('/');
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal((await get('/api/stats')).headers.get('cache-control'), 'no-store');
});

test('security: spreadsheet formulas in names are neutralised in exports', async () => {
  const res = await post('/api/participants', { name: '=HYPERLINK("http://evil")', email: 'formula@example.com' });
  assert.equal(res.status, 201);
  const text = await (await get('/api/export/all.csv')).text();
  assert.ok(text.includes(`"'=hyperlink(""http://evil"")"`));
});

test('security: a CSV column named __proto__ cannot pollute objects', async () => {
  const res = await post('/api/participants/import', { csv: 'name,email,__proto__\nProto,proto@example.com,evil\n' });
  assert.equal(res.status, 200);
  assert.equal({}.polluted, undefined);
});

test('deleting everything needs DELETE typed to confirm', async () => {
  const del = (body) => fetch(base + '/api/participants', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await del({})).status, 400);
  assert.equal((await del({ confirm: 'DELETE' })).status, 200);
  assert.equal((await (await get('/api/participants')).json()).length, 0);
});

test('email preview includes Cc and Bcc, and rejects invalid addresses', async () => {
  await post('/api/participants', { name: 'Cc Test', email: 'cctest@example.com' });
  const ok = await post('/api/email/preview', { subject: 'Hi', body: 'Hello', cc: ['Boss@Example.com'], bcc: 'a@example.com, b@example.com' });
  const data = await ok.json();
  assert.equal(ok.status, 200);
  assert.deepEqual(data.cc, ['boss@example.com']);
  assert.deepEqual(data.bcc, ['a@example.com', 'b@example.com']);
  const bad = await post('/api/email/preview', { subject: 'Hi', body: 'Hello', cc: ['not-an-email'] });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Cc/);
});

test('background sending copies Cc/Bcc on every email', async () => {
  const mailer = require('../lib/mailer');
  const seen = [];
  mailer._setTransporter({ sendMail: async (msg) => seen.push(msg) });
  const people = [
    { id: 'A1', name: 'One', email: 'one@example.com', qr_sent: false },
    { id: 'B2', name: 'Two', email: 'two@example.com', qr_sent: false },
  ];
  mailer.startJob(people, 'Hi', 'QR', { save() {} }, { cc: ['cc@example.com'], bcc: ['bcc@example.com'] });
  while (mailer.job.running) await new Promise((r) => setTimeout(r, 5));
  assert.equal(seen.length, 2);
  assert.ok(seen.every((m) => m.cc[0] === 'cc@example.com' && m.bcc[0] === 'bcc@example.com'));
  // "Send test to me" never copies Cc/Bcc.
  seen.length = 0;
  const email = await mailer.buildEmail(people[0], 'Hi', 'QR', { cc: ['cc@example.com'], bcc: [] });
  await mailer.send(email, 'me@example.com');
  assert.equal(seen[0].to, 'me@example.com');
  assert.equal(seen[0].cc, undefined);
});

test('connect Gmail rejects a normal password before contacting Google', async () => {
  const res = await post('/api/email/settings', { gmailUser: 'me@gmail.com', appPassword: 'my normal password1' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /App Password/);
  const env = fs.existsSync(process.env.ENV_FILE) ? fs.readFileSync(process.env.ENV_FILE, 'utf8') : '';
  assert.ok(!env.includes('GMAIL_USER'), 'nothing saved on failure');
});

test('.env writer updates keys and keeps other lines', () => {
  const { setEnvValues } = require('../lib/envfile');
  const file = path.join(tmpDir, 'writer.env');
  fs.writeFileSync(file, '# comment\nPORT=3000\nGMAIL_USER=old@gmail.com\n');
  setEnvValues(file, { GMAIL_USER: 'new@gmail.com', FROM_NAME: 'Open Data Team' });
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text, '# comment\nPORT=3000\nGMAIL_USER=new@gmail.com\nFROM_NAME="Open Data Team"\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('one participant can be deleted on their own', async () => {
  const a = await (await post('/api/participants', { name: 'Keep Me', email: 'keep@example.com' })).json();
  const b = await (await post('/api/participants', { name: 'Delete Me', email: 'deleteme@example.com' })).json();
  const res = await fetch(`${base}/api/participants/${b.id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 200);
  const ids = (await (await get('/api/participants')).json()).map((p) => p.id);
  assert.ok(ids.includes(a.id));
  assert.ok(!ids.includes(b.id));
  const again = await fetch(`${base}/api/participants/${b.id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(again.status, 404);
});

test('{{qr}} puts the QR code where it is typed; without it there is no QR image in the message', async () => {
  const mailer = require('../lib/mailer');
  const p = { id: 'ABCDEF1234', name: 'Q', email: 'q@example.com' };
  const middle = await mailer.buildEmail(p, 'Hi', 'Top text\n{{qr}}\nBottom text');
  assert.ok(middle.html.indexOf('Top text') < middle.html.indexOf('<img'));
  assert.ok(middle.html.indexOf('<img') < middle.html.indexOf('Bottom text'));
  assert.ok(!middle.html.includes('{{qr}}'));
  assert.match(middle.text, /Top text\n\[Your event card with QR code is attached/);
  const none = await mailer.buildEmail(p, 'Hi', 'Only text');
  assert.ok(!none.html.includes('<img'));
  assert.equal(none.attachments.length, 2, 'QR is still attached as a file');
});

test('preview and send skip removed people and use per-person edits', async () => {
  const list = await (await get('/api/participants')).json();
  assert.ok(list.length >= 2);
  const [first, second] = list;
  const body = {
    subject: 'Main', body: 'Main text', onlyUnsent: false,
    exclude: [first.id],
    overrides: { [second.id]: { subject: 'Just for you', body: 'Special {{qr}} text' } },
  };
  const r = await (await post('/api/email/preview', { ...body, index: 0 })).json();
  assert.equal(r.participant.id, second.id, 'removed person is skipped');
  assert.equal(r.total, list.length - 1);
  assert.equal(r.subject, 'Just for you');
  assert.equal(r.edited, true);
  assert.match(r.html, /Special/);

  const bad = await post('/api/email/preview', { ...body, overrides: { [second.id]: { subject: '', body: 'x' } } });
  assert.equal(bad.status, 400);

  const mailer = require('../lib/mailer');
  const seen = [];
  mailer._setTransporter({ sendMail: async (msg) => seen.push(msg) });
  const people = [{ id: 'A1', name: 'One', email: 'one@example.com' }, { id: 'B2', name: 'Two', email: 'two@example.com' }];
  mailer.startJob(people, 'Main', 'Main text', { save() {} }, { overrides: { B2: { subject: 'Custom', body: 'Custom text' } } });
  while (mailer.job.running) await new Promise((res) => setTimeout(res, 5));
  assert.equal(seen[0].subject, 'Main');
  assert.equal(seen[1].subject, 'Custom');
});

// ---------------- Login ----------------

test('login: without logging in, pages go to the login page and the API says 401', async () => {
  const page = await fetch(base + '/', { anonymous: true, redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login.html');
  const api = await fetch(base + '/api/participants', { anonymous: true });
  assert.equal(api.status, 401);
  const exp = await fetch(base + '/api/export/all.csv', { anonymous: true });
  assert.equal(exp.status, 401, 'exports are protected');
  const login = await fetch(base + '/login.html', { anonymous: true });
  assert.equal(login.status, 200, 'the login page itself is public');
  const forged = await fetch(base + '/api/participants', { anonymous: true, headers: { Cookie: 'session=eyJ1IjoiYWRtaW4ifQ.fake' } });
  assert.equal(forged.status, 401, 'a made-up cookie is rejected');
});

test('login: the password is stored as a hash, never as text', () => {
  const env = fs.readFileSync(process.env.ENV_FILE, 'utf8');
  assert.ok(!env.includes('correct horse'));
  assert.match(env, /ADMIN_PASSWORD_HASH=scrypt\$/);
});

test('login: a second account cannot be created', async () => {
  const res = await post('/api/auth/setup', { username: 'evil', password: 'password123' });
  assert.equal(res.status, 409);
});

test('login: right password logs in, wrong one is refused, then locked after 5 tries', async () => {
  const login = (password) => fetch(base + '/api/auth/login', {
    anonymous: true, method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Admin', password }),
  });
  const ok = await login('correct horse');
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const list = await fetch(base + '/api/participants', { anonymous: true, headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(list.status, 200);

  for (let i = 0; i < 5; i++) assert.equal((await login('wrong password')).status, 401);
  const locked = await login('correct horse');
  assert.equal(locked.status, 429, 'locked even with the right password after 5 wrong tries');
  require('../lib/auth').clearFails('::1');
  require('../lib/auth').clearFails('::ffff:127.0.0.1');
  require('../lib/auth').clearFails('127.0.0.1');
});

test('login: changing the password logs out old sessions', async () => {
  const oldCookie = sessionCookie;
  const res = await post('/api/auth/password', { current: 'correct horse', password: 'new password 1' });
  assert.equal(res.status, 200);
  sessionCookie = res.headers.get('set-cookie').split(';')[0];
  const old = await fetch(base + '/api/participants', { anonymous: true, headers: { Cookie: oldCookie } });
  assert.equal(old.status, 401, 'the old session no longer works');
  assert.equal((await get('/api/participants')).status, 200, 'the new session works');
});

// ---------------- Database ----------------

test('database: participants and check-ins are still there after a restart', async () => {
  const store = require('../lib/store');
  const add = await post('/api/participants', { name: 'Db Person', email: 'db.person@example.com' });
  assert.equal(add.status, 201);
  const { id } = await add.json();
  assert.equal((await post('/api/checkin', { code: id })).status, 200);

  store.load(); // read everything back from the database file
  const p = store.findById(id);
  assert.ok(p, 'the participant was saved to the database');
  assert.equal(p.email, 'db.person@example.com');
  assert.equal(p.checkins.length, 1, 'the check-in was saved');

  assert.equal((await fetch(base + `/api/participants/${id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
  store.load();
  assert.equal(store.findById(id), null, 'a deleted participant is gone from the database');
});

test('database: an old participants.json is copied in once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-migrate-'));
  const old = [{ id: 'ABCDEF0123', name: 'Old One', email: 'old@example.com', checked_in: true, checked_in_at: '2026-11-08T09:00:00.000Z', qr_sent: true, created_at: '2026-11-01T00:00:00.000Z' }];
  fs.writeFileSync(path.join(dir, 'participants.json'), JSON.stringify(old));
  const { execFileSync } = require('child_process');
  const out = execFileSync(process.execPath, ['-e', `
    const s = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'store.js'))});
    s.load(); s.load();
    const p = s.findById('ABCDEF0123');
    console.log(JSON.stringify({ n: s.all().length, checkins: p.checkins, sent: p.qr_sent }));
  `], { env: { ...process.env, DB_FILE: path.join(dir, 'checkin.db') } }).toString();
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.deepEqual(r, { n: 1, checkins: ['2026-11-08T09:00:00.000Z'], sent: true });
  assert.ok(fs.existsSync(path.join(dir, 'participants.migrated.json')), 'the old file is kept, renamed');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------- Event card ----------------

test('event card: name in "LAST First" style, served as a PNG, and used in the email', async () => {
  const { formatName } = require('../lib/names');
  const cases = {
    'Sok Dara': 'SOK Dara', 'sok dara': 'SOK Dara', 'SOK DARA': 'SOK Dara', 'SOK Dara': 'SOK Dara',
    'Dara SOK': 'SOK Dara', 'Teang Vong Sarith': 'TEANG Vong Sarith', '  Chhunly ': 'Chhunly',
    'សុខ ដារ៉ា': 'សុខ ដារ៉ា', 'SOK S.': 'SOK S.',
  };
  for (const [typed, shown] of Object.entries(cases)) {
    assert.equal(formatName(typed), shown);
    assert.equal(formatName(shown), shown, 'formatting twice changes nothing');
  }

  const add = await post('/api/participants', { name: 'Card Person', email: 'card.person@example.com' });
  const { id } = await add.json();
  const res = await get(`/api/participants/${id}/card.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const meta = await require('sharp')(Buffer.from(await res.arrayBuffer())).metadata();
  assert.deepEqual([meta.width, meta.height], [827, 1181], 'same size as the design');

  const mailer = require('../lib/mailer');
  const email = await mailer.buildEmail({ id, name: 'Card Person', email: 'card.person@example.com' }, 'Hi', 'Hello\n{{qr}}\nBye');
  assert.match(email.html, /cid:card-/);
  assert.equal(email.attachments[0].filename, 'event-card.png');
});

// ---------------- Import takes only name, email, team name and member # ----------------

test('import finds the titles on row 4 and takes only the four columns', async () => {
  const csv =
    'Open Data Hackathon - participants,,,,,,,,,,,,\n' +
    ',,,,,,,,,,,,\n' +
    ',,,,,,,,,,,,\n' +
    'Team No.,Theme,Rank in Theme,Team Name,Member #,Role,Full Name,Gender,Phone (Telegram),Email,Major / Field of Study,University / Institute,Current Year\n' +
    '1,Health,2,Rocket,1,Team Leader (1st listed),Sheet Person,Male,012 345 678,sheet@example.com,Data Science,RUPP,Year 3\n' +
    '1,Health,2,Rocket,2,Member,No Email,Male,,,Data Science,RUPP,Year 3\n';
  const r = await (await post('/api/participants/import', { csv })).json();
  assert.equal(r.added, 1);
  assert.deepEqual(r.skipped, [{ row: 6, reason: 'Missing email' }], 'row number matches the spreadsheet');
  const find = async () => (await (await get('/api/participants')).json()).find((x) => x.email === 'sheet@example.com');
  const p = await find();
  assert.equal(p.name, 'SHEET Person');
  assert.deepEqual(p.extra, { 'Team Name': 'Rocket', 'Member #': '1' });

  const { fillPlaceholders } = require('../lib/mailer');
  assert.equal(fillPlaceholders('{{Team Name}} {{member #}}', p), 'Rocket 1');

  // Same person again with another team: updated; name and QR code stay the same.
  const again = await (await post('/api/participants/import', { csv: 'Name,Email,Team Name\nOther,SHEET@example.com,Comet\n' })).json();
  assert.deepEqual([again.added, again.updated], [0, 1]);
  const q = await find();
  assert.equal(q.id, p.id);
  assert.equal(q.name, 'SHEET Person');
  assert.deepEqual(q.extra, { 'Team Name': 'Comet', 'Member #': '1' });
});

test('a merged team name goes to every member of that team, and not to the next team', () => {
  const { parseParticipantsCsv } = require('../lib/csv');
  const csv =
    'Heading,,,\nTeam Name,Member #,Full Name,Email\n' +
    '1st prize,1,A1,\n,2,A2,a2@example.com\n,3,A3,a3@example.com\n' + // the first member has no email
    'PreyLangAI,1,B1,b1@example.com\n,2,B2,b2@example.com\n' +
    ',1,C1,c1@example.com\n,2,C2,c2@example.com\n'; // a team with no name
  const teams = parseParticipantsCsv(csv).rows.map((r) => [r.name, r.extra['Team Name']]);
  assert.deepEqual(teams, [['A2', '1st prize'], ['A3', '1st prize'], ['B1', 'PreyLangAI'], ['B2', 'PreyLangAI'], ['C1', ''], ['C2', '']]);
  // No Member # column: a blank team stays blank.
  assert.equal(parseParticipantsCsv('Name,Email,Team\nX,x@example.com,Red\nY,y@example.com,\n').rows[1].extra['Team Name'], '');
});

// ---------------- Everything is kept in the database ----------------

test('email draft, email history, last send and activity are in the database after a restart', async () => {
  const store = require('../lib/store');
  const mailer = require('../lib/mailer');
  const draft = { subject: 'Hello', body: 'Hi {{name}}', cc: [], bcc: ['b@example.com'], exclude: [], overrides: {}, toMode: 'all' };
  const put = (body) => fetch(base + '/api/email/draft', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await put({ draft })).status, 200);
  assert.equal((await put({})).status, 400);
  assert.equal((await fetch(base + '/api/email/draft', { anonymous: true })).status, 401);

  mailer._setTransporter({
    sendMail: async (msg) => { if (msg.to.address.startsWith('bad')) throw new Error('Limit exceeded'); },
  });
  const people = [store.add({ name: 'Log One', email: 'log1@example.com' }), store.add({ name: 'Log Two', email: 'bad.log@example.com' })];
  mailer.startJob(people, 'Pass for {{name}}', 'Text', store);
  while (mailer.job.running) await new Promise((r) => setTimeout(r, 5));

  store.load(); // reads everything from the file again, like a restart
  assert.deepEqual((await (await get('/api/email/draft')).json()).draft, draft);
  const log = store.emailLog().filter((e) => people.some((p) => p.id === e.participant_id));
  assert.deepEqual(log.map((e) => [e.name, e.status, e.error]), [['LOG One', 'sent', null], ['LOG Two', 'failed', 'Limit exceeded']]);
  assert.equal(log[0].subject, 'Pass for LOG One');
  const last = store.lastSend();
  assert.deepEqual([last.sent, last.failed, last.running], [1, 1, false]);
  const csv = await (await get('/api/export/emails.csv')).text();
  assert.match(csv, /LOG Two,bad\.log@example\.com,Failed/);

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(store.DB_FILE, { readOnly: true });
  assert.ok(db.prepare("SELECT COUNT(*) n FROM activity WHERE action = 'export_emails'").get().n >= 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM email_log').get().n, store.emailLog().length, 'loading again does not copy the history twice');
  db.close();

  mailer.restoreJob({ ...last, running: true });
  assert.equal(mailer.job.running, false);
  assert.match(mailer.job.abortReason, /restarted/);
});

test('editing a participant changes their details but not their QR code', async () => {
  const store = require('../lib/store');
  const put = (id, body) => fetch(`${base}/api/participants/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const p = store.add({ name: 'Bunleng Peng', email: 'edit@example.com', extra: { 'Team Name': 'Old', 'Member #': '1' } });
  store.add({ name: 'Other Person', email: 'taken@example.com' });
  p.qr_sent = true;
  p.qr_sent_at = new Date().toISOString();
  p.checkins.push(new Date().toISOString());
  store.save();

  const r = await (await put(p.id, { name: 'Bunleng PENG', email: 'edit@example.com', extra: { 'Team Name': 'New', Hacked: 'x' } })).json();
  assert.equal(r.name, 'PENG Bunleng');
  assert.deepEqual(r.extra, { 'Team Name': 'New', 'Member #': '1' }, 'unknown columns are ignored, others stay');
  assert.deepEqual([r.id, r.qr_sent, r.checkins.length, r.needsNewEmail], [p.id, true, 1, false]);

  assert.equal((await put(p.id, { name: 'X Y', email: 'TAKEN@example.com' })).status, 409);
  assert.equal((await put(p.id, { name: '', email: 'edit@example.com' })).status, 400);
  assert.equal((await put('0000000000', { name: 'X Y', email: 'x@example.com' })).status, 404);

  const moved = await (await put(p.id, { name: 'Bunleng PENG', email: 'new.edit@example.com' })).json();
  assert.deepEqual([moved.qr_sent, moved.needsNewEmail], [false, true]);
  store.load();
  const saved = store.findById(p.id);
  assert.deepEqual([saved.name, saved.email, saved.extra['Team Name'], saved.checkins.length], ['PENG Bunleng', 'new.edit@example.com', 'New', 1]);
});

test('a full backup can be restored with the same QR codes, and a bad file changes nothing', async () => {
  const store = require('../lib/store');
  const p = store.add({ name: 'Backup Person', email: 'backup@example.com', extra: { 'Team Name': 'T' } });
  p.checkins.push('2026-12-19T01:00:00.000Z');
  p.qr_sent = true;
  store.save();
  assert.equal((await fetch(base + '/api/backup.json', { anonymous: true })).status, 401);
  const backup = await (await get('/api/backup.json')).json();
  assert.ok(!JSON.stringify(backup).includes('scrypt$'), 'no login details in the backup');
  const before = JSON.stringify(store.all());

  assert.equal((await post('/api/restore', { backup })).status, 400, 'needs REPLACE when there already are people');
  const twice = { ...backup, participants: [...backup.participants, backup.participants[0]] };
  for (const bad of [{}, { ...backup, participants: [] }, twice, { ...backup, participants: [{ ...p, id: 'x' }] }]) {
    assert.equal((await post('/api/restore', { backup: bad, confirm: 'REPLACE' })).status, 400);
  }
  assert.equal(JSON.stringify(store.all()), before);

  // The other copy has someone with the same email but another QR code: the backup wins.
  store.removeAll();
  store.add({ name: 'Wrong Code', email: 'backup@example.com' });
  store.save();
  const r = await (await post('/api/restore', { backup, confirm: 'REPLACE' })).json();
  assert.equal(r.participants, backup.participants.length);
  store.load();
  assert.equal(JSON.stringify(store.all()), before, 'identical after a restart too');
  assert.equal(store.findById(p.id).checkins.length, 1);
});

test('an empty list is filled from the seed file, but an existing list is never replaced', () => {
  const store = require('../lib/store');
  const file = path.join(tmpDir, 'seed.json');
  fs.writeFileSync(file, JSON.stringify(store.backup()));
  const before = JSON.stringify(store.all());
  assert.equal(store.seedIfEmpty(file), null, 'list is not empty');
  store.removeAll();
  assert.equal(store.seedIfEmpty(path.join(tmpDir, 'missing.json')), null);
  assert.ok(store.seedIfEmpty(file).participants > 0);
  assert.equal(JSON.stringify(store.all()), before, 'same people and QR codes');
});

test('"One person" sends only to that person, and to nobody if nobody is chosen', async () => {
  const store = require('../lib/store');
  const mailer = require('../lib/mailer');
  const sentTo = [];
  mailer._setTransporter({ sendMail: async (m) => { sentTo.push(m.to.address || m.to); } });
  process.env.GMAIL_USER = 'sender@example.com';
  process.env.GMAIL_APP_PASSWORD = 'x';
  try {
    const p = store.add({ name: 'Only Me', email: 'only.me@example.com' });
    p.qr_sent = true; // can be sent again
    store.save();
    const d = { subject: 'Hi', body: '{{qr}}', onlyUnsent: true, exclude: [p.id] };

    for (const onlyId of ['', null, 'nope', '0000000000']) {
      assert.equal((await post('/api/email/send', { ...d, onlyId })).status, 400, `onlyId ${onlyId}`);
      assert.equal((await post('/api/email/preview', { ...d, onlyId })).status, 400);
    }
    assert.deepEqual(sentTo, []);

    const preview = await (await post('/api/email/preview', { ...d, onlyId: p.id, index: 5 })).json();
    assert.deepEqual([preview.total, preview.participant.id], [1, p.id]);
    const r = await (await post('/api/email/send', { ...d, onlyId: p.id })).json();
    assert.equal(r.total, 1);
    while (mailer.job.running) await new Promise((x) => setTimeout(x, 5));
    assert.deepEqual(sentTo, ['only.me@example.com']);
  } finally {
    process.env.GMAIL_USER = '';
    process.env.GMAIL_APP_PASSWORD = '';
  }
});

test('safety: automatic backups, and check-ins kept on a device can be put back', async () => {
  const store = require('../lib/store');
  const backups = require('../lib/backups');
  const at = backups.backupNow('test');
  assert.ok(at, 'a backup was made');
  assert.ok(fs.readdirSync(backups.BACKUP_DIR).some((f) => f.endsWith('-test.db')));
  assert.equal((await (await get('/api/stats')).json()).lastBackup, at);

  const p = store.add({ name: 'Lost Checkin', email: 'lost.checkin@example.com' });
  store.save();
  const items = [{ id: p.id, at: '2026-12-19T01:30:00.000Z' }, { id: '0000000000', at: '2026-12-19T01:31:00.000Z' }, { id: p.id, at: '2099-01-01T00:00:00.000Z' }];
  const r = await (await post('/api/checkins/restore', { items })).json();
  assert.deepEqual(r, { added: 1, unknown: 1 }, 'future times and unknown people are not added');
  assert.deepEqual((await (await post('/api/checkins/restore', { items })).json()).added, 0, 'sending twice adds nothing');
  store.load();
  assert.deepEqual(store.findById(p.id).checkins, ['2026-12-19T01:30:00.000Z']);
  assert.equal((await post('/api/checkins/restore', {})).status, 400);
});

test('the Postgres copy: loads at start, saves every change, and never overwrites when it could not load', async () => {
  const store = require('../lib/store');
  const cloud = require('../lib/cloud');
  // A pretend Postgres that understands the few queries cloud.js sends.
  const fake = () => {
    const db = { copy: null, history: 0, down: false };
    return {
      db,
      async query(sql, params) {
        if (db.down) throw new Error('connection refused');
        if (sql.startsWith('CREATE')) return { rows: [] };
        if (sql.startsWith('SELECT data FROM checkin_copy')) return { rows: db.copy ? [{ data: JSON.parse(db.copy) }] : [] };
        if (sql.includes('INSERT INTO checkin_copy')) { db.copy = params[0]; return { rows: [] }; }
        if (sql.startsWith('INSERT INTO checkin_history')) { db.history++; return { rows: [] }; }
        if (sql.startsWith('DELETE FROM checkin_history')) return { rows: [] };
        throw new Error(`unexpected query ${sql}`);
      },
    };
  };
  try {
    // First start: empty database, the app's list (e.g. from the seed) is written there.
    store.removeAll();
    const p = store.add({ name: 'Cloud Person', email: 'cloud@example.com', extra: { 'Team Name': 'Sky' } });
    store.save();
    const pg = fake();
    const first = await cloud.init({ client: pg });
    assert.deepEqual([first.enabled, first.loaded, first.error], [true, null, undefined]);
    assert.equal(await cloud.flush(), true);
    assert.equal(JSON.parse(pg.db.copy).participants[0].id, p.id);
    assert.ok(cloud.ok() && cloud.lastSave() && pg.db.history === 1);

    // A check-in is copied; a flush with no change writes nothing new.
    p.checkins.push('2026-12-19T02:00:00.000Z');
    store.save();
    await cloud.flush();
    const saved = pg.db.copy;
    assert.equal(JSON.parse(saved).participants[0].checkins.length, 1);
    pg.db.copy = 'unchanged-marker';
    await cloud.flush();
    assert.equal(pg.db.copy, 'unchanged-marker', 'nothing changed, nothing written');
    pg.db.copy = saved;

    // "Restart" with the files erased (Render): everything comes back from the database.
    cloud.reset();
    store.removeAll();
    const second = await cloud.init({ client: pg });
    assert.deepEqual(second.loaded, { participants: 1, checkins: 1 });
    assert.equal(store.findById(p.id).checkins[0], '2026-12-19T02:00:00.000Z');

    // A write that fails shows as not safe, and is retried.
    pg.db.down = true;
    store.findById(p.id).checkins.push('2026-12-19T03:00:00.000Z');
    store.save();
    assert.equal(await cloud.flush(), false);
    assert.equal(cloud.ok(), false);
    pg.db.down = false;
    assert.equal(await cloud.flush(), true);
    assert.equal(JSON.parse(pg.db.copy).participants[0].checkins.length, 2);

    // Start while the database is down: nothing is ever written, so the real copy can't be replaced.
    cloud.reset();
    store.removeAll();
    pg.db.down = true;
    const down = await cloud.init({ client: pg, attempts: 2, wait: 1 });
    assert.ok(down.error);
    pg.db.down = false;
    store.add({ name: 'Seed Only', email: 'seed.only@example.com' });
    store.save();
    assert.equal(await cloud.flush(), false);
    assert.equal(JSON.parse(pg.db.copy).participants[0].id, p.id, 'the database copy is untouched');
    assert.equal(cloud.ok(), false);

    assert.equal(cloud.needsSsl('postgresql://u:p@dpg-abc-a/db'), false, 'Render internal address');
    assert.equal(cloud.needsSsl('postgresql://u:p@dpg-abc-a.singapore-postgres.render.com/db'), true);
  } finally {
    cloud.reset();
  }
});

test('adding a person by hand can include their team and member number', async () => {
  const store = require('../lib/store');
  const r = await post('/api/participants', { name: 'Hand Added', email: 'hand.added@example.com', team: '  Team Hand ', member: '3' });
  assert.equal(r.status, 201);
  const p = store.findById((await r.json()).id);
  assert.deepEqual(p.extra, { 'Team Name': 'Team Hand', 'Member #': '3' });
  const plain = await (await post('/api/participants', { name: 'No Team', email: 'no.team@example.com' })).json();
  assert.deepEqual(store.findById(plain.id).extra, {});
  assert.equal((await post('/api/participants', { name: 'Long', email: 'long.team@example.com', team: 'x'.repeat(201) })).status, 400);
});
