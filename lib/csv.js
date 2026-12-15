// ---------------------------------------------------------------
// csv.js — reading the participant CSV and writing export CSVs.
// ---------------------------------------------------------------

const { parse } = require('csv-parse/sync');

// Header names we accept (compared in lowercase, ignoring spaces/underscores).
const NAME_HEADERS = ['name', 'fullname', 'participantname', 'participant'];
const FIRST_NAME_HEADERS = ['firstname', 'givenname'];
const LAST_NAME_HEADERS = ['lastname', 'surname', 'familyname'];
const EMAIL_HEADERS = ['email', 'emailaddress', 'e-mail', 'mail'];

const TEAM_HEADERS = ['teamname', 'team'];
const MEMBER_HEADERS = ['member#', 'memberno', 'memberno.', 'membernumber'];

const normalize = (h) => String(h).toLowerCase().replace(/[\s_]/g, '');
const MAX_EXTRA_VALUE = 5000;
// The column titles may be below a heading, so look for them in the first rows of the file.
const MAX_HEADER_ROW = 30;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Where each column we use is in a row of titles (-1 = not there). */
function findColumns(titles) {
  const at = (options) => titles.findIndex((t) => options.includes(normalize(t)));
  const c = {
    name: at(NAME_HEADERS), first: at(FIRST_NAME_HEADERS), last: at(LAST_NAME_HEADERS),
    email: at(EMAIL_HEADERS), team: at(TEAM_HEADERS), member: at(MEMBER_HEADERS),
  };
  c.hasName = c.name >= 0 || c.first >= 0;
  return c;
}

/**
 * Turn CSV text into participant rows. Only four columns are used: name, email,
 * "Team Name" and "Member #". Everything else in the file is ignored.
 * Returns { rows: [{name, email, extra}], errors: [{row, reason}] }.
 * Throws an Error with a friendly message if the file can't be used at all.
 */
function parseParticipantsCsv(text, { maxRows = 20000, maxName = 200, maxEmail = 254 } = {}) {
  let lines;
  try {
    lines = parse(text, {
      bom: true, // Excel adds an invisible "BOM" character at the start — strip it
      trim: true,
      relax_column_count: true, // tolerate rows with a missing/extra cell
    });
  } catch (err) {
    throw new Error(`This doesn't look like a valid CSV file (${err.message}).`);
  }

  // Remember each row's number in the spreadsheet, then leave out the empty rows.
  const filled = lines.map((cells, i) => ({ cells, row: i + 1 })).filter((l) => l.cells.some(Boolean));
  // The title row is the first one that has both a name and an email column.
  const found = filled.findIndex((l) => {
    const c = findColumns(l.cells);
    return l.row <= MAX_HEADER_ROW && c.hasName && c.email >= 0;
  });
  const start = Math.max(found, 0);
  const records = filled.slice(start + 1);
  if (records.length === 0) throw new Error('The CSV file has no participant rows.');
  if (records.length > maxRows) {
    throw new Error(`The CSV has ${records.length} rows; the maximum is ${maxRows}.`);
  }

  const titles = filled[start].cells;
  const col = findColumns(titles);
  // Say exactly what is missing, so it is easy to fix.
  const missing = [!col.hasName && '"full name" (or "name")', col.email < 0 && '"email"'].filter(Boolean);
  if (missing.length) {
    throw new Error(
      `This CSV has no ${missing.join(' and no ')} column. Columns found: ${titles.filter(Boolean).join(', ').slice(0, 500)}. ` +
        'Add the missing column (every person needs an email to get their QR code), then import again.'
    );
  }

  const rows = [];
  const errors = [];
  let team = '';
  let lastMember = 0;
  for (const { cells, row } of records) {
    const cell = (i) => (i >= 0 ? cells[i] || '' : '');
    // A team name merged over several rows is only in the first of them in a CSV, so give it to
    // the rows below too. When Member # starts over (1, 2, 3, 1…) a new team begins, so a team
    // without a name never gets the previous team's name. Without a Member # column we can't
    // tell, so a blank stays blank. Done before skipping rows: the first member may have no email.
    const member = parseInt(cell(col.member), 10) || 0;
    const sameTeam = col.member >= 0 && (!member || member > lastMember);
    team = cell(col.team) || (sameTeam ? team : '');
    if (member) lastMember = member;
    const name = col.name >= 0 ? cell(col.name) : [cell(col.last).toLocaleUpperCase(), cell(col.first)].filter(Boolean).join(' ');
    const email = cell(col.email);
    let reason = null;
    if (!name) reason = 'Missing name';
    else if (!email) reason = 'Missing email';
    else if (name.length > maxName) reason = `Name longer than ${maxName} characters`;
    else if (email.length > maxEmail || !EMAIL_RE.test(email)) reason = `Invalid email "${email.slice(0, 80)}"`;
    if (reason) {
      errors.push({ row, reason });
      continue;
    }
    const extra = {};
    if (col.team >= 0) extra['Team Name'] = team.slice(0, MAX_EXTRA_VALUE);
    if (col.member >= 0) extra['Member #'] = cell(col.member).slice(0, MAX_EXTRA_VALUE);
    rows.push({ name, email, extra });
  }
  return { rows, errors };
}

/**
 * Escape one value for CSV: wrap in quotes if it contains a comma, quote, or line break.
 *
 * Security: a cell starting with = + - @ is run as a FORMULA by Excel/Sheets.
 * A participant named  =HYPERLINK("http://evil...")  could attack whoever opens
 * the export. Putting a ' in front makes the spreadsheet show it as plain text.
 */
function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const pad = (n) => String(n).padStart(2, '0');
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const BOM = '\uFEFF'; // so Excel opens non-English names (e.g. Khmer) correctly

/** "12:50 PM" (this computer's clock). */
function time12(iso) {
  const d = new Date(iso);
  const h = d.getHours() % 12 || 12;
  return `${h}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}
/** "2026-11-08" → "Sun, Nov 8, 2026" */
function dayLabel(key) {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return `${WEEKDAYS[date.getDay()].slice(0, 3)}, ${MONTHS[m - 1]} ${d}, ${y}`;
}

/**
 * Which column is the team: one called exactly "Team", else any with "team" in its title
 * (e.g. "Team Name" from a Google Form), otherwise "organization". Same rule as in public/app.js.
 */
function teamColumn(keys) {
  return keys.find((k) => /^team$/i.test(k.trim())) || keys.find((k) => /team/i.test(k)) ||
    keys.find((k) => /^(organi[sz]ation|org)$/i.test(k.trim()));
}
function teamOf(p) {
  const key = teamColumn(Object.keys(p.extra || {}));
  return key ? p.extra[key] : '';
}

/**
 * Build CSV text from participants (already passed through store.view):
 * Name, Email, Check-ins, From team, then one column per event day
 * listing every check-in time that day, e.g. "8:31 AM; 1:02 PM",
 * then whether the QR email was sent.
 */
function participantsToCsv(list, dayKey) {
  const dayCols = [...new Set(list.flatMap((p) => p.checkins.map(dayKey)))].sort();
  // Every column from the imported CSV(s), in the order they first appear.
  const extraCols = [...new Set(list.flatMap((p) => Object.keys(p.extra || {})))];
  const header = ['Name', 'Email', ...extraCols, 'Check-ins', 'From team', ...dayCols.map(dayLabel), 'QR email'];
  const lines = [header.map(csvCell).join(',')];
  for (const p of list) {
    lines.push(
      [
        p.name,
        p.email,
        ...extraCols.map((c) => (p.extra || {})[c] ?? ''),
        p.checkins.length,
        teamOf(p),
        ...dayCols.map((d) => p.checkins.filter((c) => dayKey(c) === d).sort().map(time12).join('; ')),
        p.qr_sent ? 'Sent' : 'Not sent',
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return BOM + lines.join('\r\n') + '\r\n';
}

/** One row per check-in, in time order: date, weekday, time, and which check-in of that day it was. */
function attendanceToCsv(list, dayKey) {
  const rows = list
    .flatMap((p) => p.checkins.map((at) => ({ at, p })))
    .sort((a, b) => a.at.localeCompare(b.at));
  const countPerDay = new Map();
  const lines = [['date', 'weekday', 'time', 'check_in_number_that_day', 'id', 'name', 'email'].join(',')];
  for (const { at, p } of rows) {
    const key = `${p.id}|${dayKey(at)}`;
    countPerDay.set(key, (countPerDay.get(key) || 0) + 1);
    lines.push([dayKey(at), WEEKDAYS[new Date(at).getDay()], time12(at), countPerDay.get(key), p.id, p.name, p.email].map(csvCell).join(','));
  }
  return BOM + lines.join('\r\n') + '\r\n';
}

/** One row per QR email tried, in time order. */
function emailLogToCsv(log, dayKey) {
  const lines = [['Date', 'Time', 'Name', 'Email', 'Status', 'Sent from', 'Subject', 'Error'].join(',')];
  for (const e of log) {
    lines.push([dayKey(e.at), time12(e.at), e.name, e.email, e.status === 'sent' ? 'Sent' : 'Failed', e.sent_from, e.subject, e.error].map(csvCell).join(','));
  }
  return BOM + lines.join('\r\n') + '\r\n';
}

module.exports = { parseParticipantsCsv, participantsToCsv, attendanceToCsv, emailLogToCsv, EMAIL_RE };
