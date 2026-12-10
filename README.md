# JigudaWA+ Pro

A local-first WhatsApp workspace for small businesses: bulk campaigns with CSV/Excel import,
templates with media and buttons, auto-replies, reminders, message links and group building —
all from one desktop app, with your data stored in a folder you own.

**Version A.1.4.2** · Windows 10/11 · MIT licensed

> **Unofficial connection.** JigudaWA+ talks to WhatsApp through the open-source
> [Baileys](https://github.com/WhiskeySockets/Baileys) library, not the official WhatsApp
> Business API. That can violate WhatsApp's Terms of Service and can get a number banned.
> Read [Safety and ban risk](#safety-and-ban-risk) before sending your first campaign.

![Send Message](docs/screenshots/01-send-message.png)

## Contents

- [What it does](#what-it-does)
- [Screenshots](#screenshots)
- [How it is built](#how-it-is-built)
- [Install on Windows](#install-on-windows)
- [First run](#first-run)
- [Everyday use](#everyday-use)
- [Multiple computers and multiple numbers](#multiple-computers-and-multiple-numbers)
- [Safety and ban risk](#safety-and-ban-risk)
- [Privacy: what is stored, what is shared](#privacy-what-is-stored-what-is-shared)
- [Troubleshooting](#troubleshooting)
- [Files in this repository](#files-in-this-repository)
- [Uploading this folder to Git](#uploading-this-folder-to-git)
- [License](#license)

## What it does

**Campaigns**

- Import contacts from CSV or Excel, paste numbers manually, or tick saved contacts.
- Repeated numbers are **kept and sent again** — useful when two rows are two different
  orders for the same person. A **Remove Duplicates** button is there when you do not want that.
- Personalise every message with `{{name}}`, `{{business}}`, `{{var1}}`, `{{var2}}`,
  `{{date}}`, `{{time}}`, `{{day}}` and `{{greeting}}`.
- Two send modes: **manual drafts** (opens WhatsApp Desktop/Web with the text ready and you
  press send) and **auto send** (the app sends through the linked number).
- Batch size, pause between messages, slow/safe auto speed, live progress, pause/resume,
  retry, and a campaign report with CSV export.

**Templates**

- Save messages with an image/video/document, a footer and up to three interactive buttons
  (quick reply, URL, call).
- Search by name, message, footer or button; filter by type; alternate row colours.
- "Use" copies a template into the current draft without touching the saved template.

**Auto reply**

- **Welcome message** for a new contact, and again only after a chosen number of quiet days
  (`0` = never repeat). Normal back-and-forth chat never re-triggers it.
- **Business hours** away message outside your working days/hours.
- **Keyword rules** with any/all matching, per-number enable, media and buttons.
- Rules and cards are collapsed by default, searchable, and can all be opened at once.
- Built-in rate limits: typing delay, one reply per person per 6 hours, daily cap per number,
  private chats only, no groups/status.

**Reminders**

- Type naturally: `remind me tomorrow at 3pm to call Raj`, `every Monday 9am team meeting`,
  `kal subah 8 baje dawai lena`.
- Repeats (minutes/hours/daily/weekly/monthly/yearly), snooze, nag until acknowledged,
  calendar feed (ICS), birthdays, daily agenda.
- **Late reminders are sent late, not dropped.** If the PC or helper was off at the due time,
  the reminder fires as soon as the app starts again, and repeating reminders resume normally.
- Send-later commands from your own WhatsApp number, with delivery confirmation.

**Message Link**

- Build a `wa.me` link with a pre-filled message (bold, italic, lists, line breaks) for
  Instagram bios, Google Business profiles, posters or email. No helper needed to use the link.

**Group Maker**

- Pick which linked number creates the group, import members from CSV/Excel, paste numbers.
- Members are added in small batches with 20–35 s gaps; progress is visible and can be stopped.
- Produces and saves the invite link; reports numbers that failed or blocked the group.

**Contacts, lists, report, settings**

- Contacts with phone, lists and last-message time; CSV/Excel import with remembered columns.
- Campaign report with per-recipient status and CSV export.
- Business name, country code, batch size, pause, send mode and shared-folder sync.

## Screenshots

| Templates | Auto Reply |
| --- | --- |
| ![Templates](docs/screenshots/02-templates.png) | ![Auto Reply](docs/screenshots/03-auto-reply.png) |

| Reminders | Message Link |
| --- | --- |
| ![Reminders](docs/screenshots/04-reminders.png) | ![Message Link](docs/screenshots/05-message-link.png) |

| Group Maker | Report |
| --- | --- |
| ![Group Maker](docs/screenshots/06-group-maker.png) | ![Report](docs/screenshots/07-report.png) |

| Contacts | Settings |
| --- | --- |
| ![Contacts](docs/screenshots/08-contacts.png) | ![Settings](docs/screenshots/09-settings.png) |

The screenshots use imaginary demo contacts (`9190000000xx`, "Demo Business"). No real
number, session or message is included in this repository.

## How it is built

```
JigudaWA+ Pro (this folder)
├─ index_v2.html        single-page UI (vanilla HTML/CSS/JS)
├─ server.js            local helper: HTTP API, WhatsApp sessions, scheduler, campaigns
├─ autoreply.js         welcome / business hours / keyword rules
├─ remind_runtime.js    reminders engine, natural-language parser, calendar
├─ reminders.js         date/time parsing helpers
├─ buttons_engine.js    interactive messages with text fallback
├─ vars.js              {{variable}} rendering
├─ session_lease.js     one computer per linked number
├─ shared_sync.js       contacts/templates/rules sync through a shared folder
├─ google_sync.js       optional Google Calendar/Tasks read-only sync
├─ main.js              Electron shell (window, tray, helper process)
├─ local-modules.js     resolves node_modules from the local runtime, not the Drive
├─ install-runtime.*    one-time runtime installer (portable Node + Electron + packages)
├─ Start JigudaWA+.vbs  silent launcher
├─ data/                [created at runtime, git-ignored] your workspace, rules, queues
├─ media/               [created at runtime, git-ignored] uploaded images/documents
└─ wa_auth*/            [created at runtime, git-ignored] WhatsApp sessions
```

The UI talks to the helper on `127.0.0.1:3050` (set `PORT` to change it). The helper keeps
WhatsApp sessions in `wa_auth*`, the workspace in `data/`, and the Electron shell starts the
helper automatically and hides to the tray.

The heavy runtime (Node, Electron, `node_modules`) is installed **outside** the app folder on
a normal local disk (default `D:\JigudaWA-Runtime`, configurable with `JWA_RUNTIME`), because
Google Drive/OneDrive folders and FAT32 volumes are far too slow for thousands of small files.
The chosen path is remembered in `runtime-path.txt` so each computer can use its own disk
while sharing the same app folder.

## Install on Windows

Requirements: Windows 10/11 (64-bit), an internet connection for the first setup, and about
1 GB of free space on a local disk.

1. Put this folder anywhere you like — for example `C:\JigudaWA+` or a synced Drive folder.
2. Double-click **`install-runtime.cmd`** and let it finish. It downloads a portable Node,
   installs Electron and the backend packages, and names the runtime processes `JigudaWA.exe`
   and `jiguda-helper.exe`.
3. Optional: double-click **`Create Desktop Shortcut.bat`** once.
4. Start the app with **`Start JigudaWA+.vbs`** (or the desktop shortcut).

`install-runtime.cmd` writes `install-log.txt` next to itself; that file is git-ignored but
very useful when setup fails on another PC.

If you prefer npm: `npm install` in this folder, then `npm start` for the Electron shell and
`npm run helper` for the backend alone.

### Where the runtime goes

- Default: the `runtime` folder inside the app folder.
- `Use local runtime.cmd`: moves the runtime to the first writable local disk
  (`D:\JigudaWA-Runtime`, `E:\...`, else `%LOCALAPPDATA%\JigudaWA-Runtime`) and records it in
  `runtime-path.txt`.
- When the app folder is detected on Google Drive or a FAT32 volume, the installer chooses a
  local disk automatically.

## First run

1. **Devices** → scan the QR with WhatsApp on the phone
   (WhatsApp → Settings → Linked devices → Link a device).
2. Add a second number the same way if you use two businesses. Each number is a separate
   "device" inside the app.
3. **Settings** → set the business name (used by `{{business}}`), default country code,
   batch size, pause and send mode.
4. **Contacts** → import a CSV/Excel file, or add contacts one by one.
5. **Templates** → save your first message, optionally with an image and buttons.
6. **Send Message** → pick the template, tick recipients, preview, then *Open drafts* or
   *Auto send*.
7. **Auto Reply** → switch on Welcome / Business hours / rules for each number.

The helper must stay running for auto-replies, reminders and auto send. Closing the window
keeps it in the tray; quitting from the tray stops everything.

## Everyday use

The full walkthrough — campaigns, variables, buttons, reminders syntax, auto-reply rules,
group building, multi-PC setup and troubleshooting — is in **[docs/MANUAL.md](docs/MANUAL.md)**.

## Multiple computers and multiple numbers

- **Data** (contacts, lists, templates, auto-reply rules, reminders, campaigns) can be shared
  through a synced folder (Google Drive, OneDrive, Dropbox, LAN share) — see *Settings →
  Shared Database across Devices*.
- **WhatsApp sessions are per computer.** Only one computer may keep a number connected;
  connecting the same number on two PCs makes WhatsApp disconnect both (error `440`).
- The app uses a **lease** per number: the PC that connected first owns it, the other PC stays
  on standby and shows *Use this PC* for a deliberate takeover.
- Every PC must run the same version. An old build on the second laptop can still fight over
  the session; close and reopen the app there after updating.

## Safety and ban risk

- This is an **unofficial** WhatsApp client. Bulk or automated messaging can get a number
  banned, including numbers that were fine for years.
- Use auto-replies and campaigns sparingly; keep batches small (10–20), keep the slow speed,
  and never send to people who did not ask to hear from you.
- Prefer manual drafts for cold lists, and treat auto send as a tool for your own customers.
- For groups, an invite link is much safer than adding strangers; people can also block being
  added through their privacy settings.
- The app already limits auto-replies (typing delay, 6-hour per-person gap, 20/day per number,
  private chats only). Do not raise those limits casually.

## Privacy: what is stored, what is shared

Nothing leaves your computer except WhatsApp traffic, optional Google Calendar requests, and
the sync folder you choose.

| Path | Contents | In Git? |
| --- | --- | --- |
| `data/` | contacts, lists, templates, rules, reminders, campaigns, queue, locks | no |
| `media/` | uploaded images, video, documents | no |
| `wa_auth*/` | WhatsApp session keys (equivalent to a logged-in phone) | **never** |
| `runtime/`, `runtime-path.txt` | local runtime and its path | no |
| `install-log.txt`, `*.log` | setup and helper logs | no |
| `_backup-*/` | timestamped backups | no |

Treat `wa_auth*` like a password. Anyone who copies it can read your WhatsApp messages.

## Troubleshooting

**"Helper not running" in the page.** Start the app with `Start JigudaWA+.vbs`; wait ~30 s the
first time. If it persists, run `Start (DEBUG).cmd` to see the console.

**"Packages are missing".** Run `install-runtime.cmd` again (or `npm install`).

**Port 3050 already in use.** Another helper is still running (tray icon, Task Manager →
`jiguda-helper.exe`). Close it, or start with `set PORT=3051`.

**QR keeps refreshing / number disconnects with error 440.** The same number is open on
another computer. Close JigudaWA+ there (quit from the tray, not just the window), wait a
minute, then reconnect here.

**A reminder or campaign did not fire at the exact time.** The PC or helper was off. Reminders
are sent late on the next start; repeating reminders send one catch-up and continue. Campaigns
resume from the queue.

**Auto-reply does not answer.** Check that the rule is on for that number, the message is a
private chat (not a group), and the person has not already received a reply in the last six
hours or hit the daily cap.

**Slow start on Google Drive.** The runtime should live on a local disk. Run
`Use local runtime.cmd`, or set `JWA_RUNTIME` before starting.

## Files in this repository

| File | Purpose |
| --- | --- |
| `index_v2.html` | app UI |
| `server.js` | helper/API, sessions, scheduler, campaigns, groups |
| `autoreply.js` | welcome, business hours, keyword replies |
| `remind_runtime.js`, `reminders.js` | reminders engine and date parsing |
| `buttons_engine.js` | interactive buttons and fallbacks |
| `vars.js` | `{{variable}}` rendering |
| `session_lease.js` | per-number ownership between computers |
| `shared_sync.js`, `google_sync.js` | folder sync, Google Calendar/Tasks |
| `main.js`, `local-modules.js` | Electron shell, module resolution |
| `package.json` | dependencies and scripts |
| `install-runtime.ps1`, `install-runtime.cmd` | one-time setup |
| `Start JigudaWA+.vbs`, `Start (DEBUG).cmd` | launch silently / with console |
| `Use local runtime.cmd` | move runtime to a local disk |
| `Create Desktop Shortcut.bat` | desktop shortcut |
| `import-chatbot-wonder.js` | optional importer for the older "Chatbot Wonder" app |
| `docs/MANUAL.md` | full user manual |
| `docs/UPLOAD-TO-GIT.md` | what to upload / what to exclude |
| `docs/screenshots/` | screenshots used in this README |

## Uploading this folder to Git

This folder is already sanitized: it contains no phone numbers, sessions, templates,
contacts, media, logs or local paths. A short checklist and the exact commands are in
**[docs/UPLOAD-TO-GIT.md](docs/UPLOAD-TO-GIT.md)**. Short version:

```bat
cd "path\to\this\folder"
git init
git add .
git commit -m "JigudaWA+ Pro A.1.4.2"
git branch -M main
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

`.gitignore` already excludes `data/`, `media/`, `wa_auth*/`, `runtime/`, logs and backups.

## License

MIT — see [LICENSE](LICENSE). The bundled dependencies keep their own licenses
(Baileys is MIT; `xlsx` is Apache-2.0; Electron is MIT).
