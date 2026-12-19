# Event QR Check-in

A small web app for running check-in at an event:

1. **Import** your participant list from a CSV file.
2. **Email** every participant their own QR code (through Gmail).
3. **Scan** QR codes at the door with the laptop camera (or a USB scanner) to check people in.
4. **Export** the full list, or an attendance log with every check-in by day and time, as CSV.

Everything runs on your own laptop. Participants, check-ins, the email draft, the history of every QR email and the activity log are saved in a database file, `data/checkin.db` (SQLite, built into Node.js, so there is nothing extra to install).
Everyone must **log in**. On the first visit, the laptop running the app asks you to create the admin username and password. By default only that laptop can open the app. See **[SECURITY.md](SECURITY.md)**.

---

## How to run it

You need **Node.js 22.13 or newer** (for the built-in database). Check with `node -v`, or download it from https://nodejs.org.

```bash
# 1. Install the libraries (only the first time)
npm install

# 2. Start the app
npm start
```

3. Open **http://localhost:3000** in Chrome, Edge or Safari.

To stop the app, press `Ctrl + C` in the terminal.

> Gmail is only needed for "Send QR Codes". You connect it inside the app (see below), so there's no file to edit.
> A `.env` file is optional, for other settings (copy `.env.example` to `.env`).

---

## Create a Gmail App Password

Gmail does not let apps log in with your normal password. You need an **App Password** instead:

1. Go to https://myaccount.google.com/security and turn on **2-Step Verification** (required).
2. Go to https://myaccount.google.com/apppasswords
3. Type a name such as `Event check-in` and click **Create**.
4. Google shows a 16-letter password like `abcd efgh ijkl mnop`. Copy it.
5. In the app, open **Send QR Codes** and fill in **Connect Gmail**: your Gmail address, the App Password, and a sender name.
   Click **Connect**. The app checks the login with Google and saves it in `.env` on this laptop. No restart needed.
   To switch accounts later, click **Change** next to "Sending from".

Notes:
- If you don't see the App Passwords page, your account may be a school or work account where the admin has turned it off. Use a personal Gmail account instead.
- A normal Gmail account can send about **500 emails per day**. Google Workspace accounts can send more.

---

## The CSV file

The app takes only these four columns and ignores everything else in the file:

| Column | Needed? |
| --- | --- |
| **Full Name** (or `name`, or `first name` + `last name`) | Yes |
| **Email** | Yes |
| **Team Name** (or `team`) | No |
| **Member #** | No |

```csv
full name,email,team name,member #
Sok Dara,dara@example.com,Rocket,1
Chan Sophea,sophea@example.com,Rocket,2
```

- The column titles can be lower down (for example on row 4, under a heading). The app looks for them in the first 30 rows.
- A team name in merged cells is given to every member of that team. A new team starts when Member # starts again from 1.
- Names are always written last name first, in capitals: `SOK Dara`. The first word is taken as the last name, unless another part is typed in capitals (`Dara SOK` also becomes `SOK Dara`).
- Use `{{Team Name}}` and `{{Member #}}` in emails.
- Rows with a missing or invalid email are skipped and listed, with their row number, so you can fix them.
- A person whose email is already in the list is not added twice. Their team name and member # are updated instead (shown as **Updated**). Their name, QR code and check-ins stay the same.
- From Excel: **File → Save As → CSV UTF-8**.

A sample file is in `public/sample-participants.csv` (also downloadable from the Import page).

---

## Using it at the event

### Sending QR codes (before the event)
1. Go to **Send QR Codes** and connect Gmail (once).
2. **To:** choose **Not sent yet** (usual) or **Everyone**. Click **Cc** / **Bcc** to copy other addresses on every email (type an address and press Enter).
3. Write a subject and message. Use the **Insert** buttons for `{{name}}`, `{{email}}`, `{{id}}`, `{{Team Name}}` and `{{Member #}}`.
4. The preview on the right updates as you type. Use ‹ › (or the arrow keys) to check each person's email, or open **Recipients** and click a name.
5. Click **Send test to me** and check it on your phone. Tests go only to you, never to Cc/Bcc.
6. Click **Send to N people**, check the summary, and confirm. Emails go out one every 1.5 seconds with a live progress bar (sent / failed / left).
7. If some fail, the reason is listed. Click **Retry N unsent** to send only to those who didn't get it.

You can leave the page while sending; it continues on the server. Come back to see progress.

### Check-in (at the door)
1. Click **Check-in Scanner**. The camera opens full screen (allow camera access the first time).
2. Hold up a QR code. A pop-up shows the person's name:
   - **green** "Welcome" → checked in ("Welcome back · Check-in #2 today" for later scans)
   - **amber** "Already scanned" → the same code was scanned less than a minute ago, so it is not counted twice
   - **red** "Not found" → this code is not in the list
3. No camera? Type the ID at the bottom, or plug in a USB QR scanner (it types the code automatically).
4. Press the **←** arrow (top-left) or `Esc` to leave the scanner.
5. People can check in many times, on many days (e.g. morning and afternoon sessions). Every scan is saved with its date and time.
   Change the 1-minute repeat protection with `CHECKIN_COOLDOWN_SECONDS` in `.env`.
6. To see or fix someone's check-ins: **Participants** → click their **Check-ins** number. It lists every check-in by day, and the trash icon removes one.
   Walk-ins: **Participants** → **+ Add**, then **Check in** or click the QR icon to show their code.

### After the event
On **Participants**, click **Export** → **All participants** (one column per day with every check-in time that day) or **Present Participants** (only people who have checked in). Columns: Name, Email, Team Name, Member #, Check-ins, From team, then one column per day with every check-in time. The files open in Excel and Google Sheets.

---

**Export → QR email history** lists every QR email that was sent or failed, when, and from which address.

## Moving everything to Render (or another computer)

1. On the laptop: **Participants → ⋯ → Download full backup**.
2. On the other copy: **Participants → ⋯ → Restore from backup**, and choose that file. Everyone keeps the same QR code.

**Render free plan:** add the backup as a Secret File named `checkin-backup.json` (Environment → Secret Files). Whenever the app starts
with an empty list, it loads the participants from that file.

**Keeping check-ins on Render (free):** Render's free web service erases its files at every restart, sleep and deploy. Give it a free
Render Postgres database and the app keeps a copy of everything there:

1. Render dashboard → **New → Postgres** → Instance type **Free**, same region as the web service → **Create Database**.
2. When it says *Available*, open it and copy the **Internal Database URL**.
3. Web service → **Environment** → add `DATABASE_URL` = that URL → **Save, rebuild, and deploy**.

At start-up the app loads everything from the database (first time: from the Secret File), then saves every change there within a
second, plus a history copy every 5 minutes. The red banner goes away when it works. Free Render databases expire after 30 days.

Use one copy for check-in at a time: they don't share check-ins. (Paid alternative: a persistent disk at `/var/data` with
`DB_FILE=/var/data/checkin.db`.) The backup holds names and emails: never commit or share it.

## Keeping the data safe

- **Automatic backups** of the whole database go to `data/backups`: when the app starts, every time someone logs in, and every
  5 minutes while things change. The newest 200 are kept. The sidebar shows **✓ Saved · backup 10:32**.
  To go back to one: stop the app, copy it over `data/checkin.db`, start the app again.
- **Every scanning device keeps a copy** of the check-ins it made. If the server ever loses them, open
  **Participants → ⋯ → Check-ins saved on this device** on that device to put them back with their original times.
- A **red banner** (also on the login page) means the data on that server is not permanent, e.g. Render's free plan.

## Settings (`.env`)

| Setting | What it does | Default |
|---|---|---|
| `EVENT_NAME` | Name shown in the app | `Event Check-in` |
| `HOST` | `127.0.0.1` = this laptop only; `0.0.0.0` = other devices too | `127.0.0.1` |
| `ALLOWED_HOSTS` | Extra addresses allowed when `HOST=0.0.0.0`, e.g. `192.168.1.20` | (none) |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | Turn on HTTPS (see SECURITY.md) | (off) |
| `PORT` | Web address port | `3000` |
| `GMAIL_USER` | Gmail address that sends the emails (set by **Connect Gmail**) | (none) |
| `GMAIL_APP_PASSWORD` | Gmail App Password (set by **Connect Gmail**) | (none) |
| `FROM_NAME` | Sender name shown in inboxes | your Gmail address |
| `SEND_DELAY_MS` | Pause between emails, in milliseconds | `1500` |

---

## Running the tests

```bash
npm test
```

This checks that the server starts, that the security protections work, CSV import works (including bad rows and duplicates), check-in works (including "already checked in" and unknown codes), both exports download correctly, email previews fill in placeholders, and the sending loop records sent/failed people correctly. The tests use a temporary data file and never send real email.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `Port 3000 is already in use` | Another copy is running. Close it, or set `PORT=3001` in `.env`. |
| "Gmail rejected the login" | Check `GMAIL_USER`, and make sure `GMAIL_APP_PASSWORD` is an App Password, not your normal password. |
| Camera doesn't start | Allow camera access in the browser (click the camera icon in the address bar). The camera only works on `http://localhost`, not from another computer's IP address. |
| I want to start over | Participants page → **Delete all participants** (asks you to type DELETE), or delete `data/checkin.db` while the app is stopped. |
| Another device can't connect | By default only this laptop can. See "Letting other devices connect" in SECURITY.md. |
| Who did what? | See the `activity` table in the database, or the text copy in `data/audit.log` (imports, exports, deletes, email sends). |
| Backup | Stop the app, then copy `data/checkin.db` somewhere safe. |

---

## Project files

```
server.js              the web server and all /api routes
lib/store.js           saves/loads participants (database: data/checkin.db)
lib/csv.js             reads the import CSV, writes the export CSVs
lib/mailer.js          builds each email with its QR code and sends them in the background
lib/security.js        rate limit, CSRF/host checks, security headers
lib/audit.js           security log (database, with a text copy in data/audit.log)
public/index.html      the page layout
public/styles.css      the look
public/app.js          what the buttons do (scanner, import, email preview, …)
test/app.test.js       automated tests (npm test)
```
# hackathon-check-in-scanner
# tsa-hackathon-check-in
# tsa-hackathon-check-in
# tsa-hackathon-check-in
