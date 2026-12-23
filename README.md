<p align="center">
  <img src="static/img/kairos.svg" alt="Kairos logo" width="96" height="96">
</p>

<h1 align="center">Kairos</h1>

<p align="center">
  A private productivity app for Windows: calendar, notes, habits, focus tools and analytics in one window.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4" alt="Windows 10 and 11">
  <img src="https://img.shields.io/badge/Python-3.13-3776AB" alt="Python 3.13">
  <img src="https://img.shields.io/badge/works-offline-2b5e3b" alt="Works offline">
  <img src="https://img.shields.io/badge/database-encrypted-c5480f" alt="Encrypted database">
</p>

<p align="center">
  <a href="https://github.com/Debarghya-bit/kairos/releases">Download</a> ·
  <a href="#features">Features</a> ·
  <a href="#security-and-privacy">Security</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="docs/overview.png" alt="The Kairos overview page: today's tasks, the next task, quick add and the daily goal" width="860">
</p>

Kairos runs entirely on your own computer. Your data is stored in an encrypted local database, and the app has no cloud service, online account or telemetry. It needs no installer, and it can also run as a local web app in your browser.

## Contents

- [Installation](#installation)
- [Features](#features)
- [Shortcuts](#shortcuts)
- [Security and privacy](#security-and-privacy)
- [Data storage](#data-storage)
- [Development](#development)
- [Architecture](#architecture)
- [Acknowledgements](#acknowledgements)

## Installation

1. Download `Kairos.zip` (about 18 MB) from the [Releases page](https://github.com/Debarghya-bit/kairos/releases).
2. Extract it anywhere and run `Kairos.exe` in the extracted folder. Keep the `_internal` folder next to it. To start Kairos from the desktop, make a shortcut to `Kairos.exe` instead of moving it.
3. Create an account. It exists only on your computer.

**To update,** close Kairos, extract the new zip and open the new `Kairos.exe`. Your data is stored separately and is kept. For a portable copy, first move your `instance` folder next to the new `Kairos.exe`.

**Requirements:** Windows 10 or 11 (64-bit) with Microsoft Edge WebView2, which is included with Windows 11 and most Windows 10 installations. If WebView2 is missing, Kairos opens in your default browser instead and shows a small message box. Keep the box open while you use the app, and choose **No** to quit.

> [!IMPORTANT]
> There is no password recovery. Keep your account password and any backup passwords somewhere safe.

## Features

### Calendar and tasks

- Day, week, month and schedule views, with drag-and-drop and resizing
- Time-blocking by dragging tasks from the day list onto the grid
- Plain-text quick add with a live preview: `Pay rent fri 5pm !high every month`
- **Quick add from any program:** while you are signed in, press `Ctrl+Alt+K` and type a task
- Repeating tasks, subtask checklists, priorities and colours
- **Reminders:** up to five per task, plus a daily summary. When the Kairos window is not in front, they appear as Windows notifications.
- **Overdue tasks:** once each morning, Kairos offers to move them to today, move them to another date or drop them, all at once. A repeating task keeps its usual days.
- **Calendar files:** import `.ics` files from Google Calendar, Outlook or Apple Calendar, and export your tasks as one

<details>
<summary>What a calendar import does</summary>

- Events from today onward are added, and past ones are skipped. Importing the same file again adds nothing twice.
- Tasks in Kairos repeat daily, on weekdays, weekly, monthly or yearly. An event with any other rule, such as every second week, is added once, on its first day. If that day is over, it is not added.
- End dates and skipped days of a repeating event are not imported, and neither is a later change to one of its days.
- After the import, Kairos tells you how many events it did not add and how many later changes it could not follow.

</details>

### Notes

- Markdown editor with source, split and reading modes
- `[[Wikilinks]]`, embeds of a note or one section, link previews on hover, backlinks, aliases and frontmatter properties
- Tags in any language, also nested: `#work`, `#café`, `#project/kairos`
- Link graph with filters, colour groups and adjustable forces, plus a small graph of the open note
- Daily notes, templates, quick switcher, command palette, find in note, and back and forward
- **Calendar sync in both directions:** `- [ ] Book flights @2026-12-20 !high` also appears on the calendar. Editing the line keeps the task's time, reminders, subtasks and repeat.
- **Weekly review:** a note with the week's finished and slipped tasks, habit streaks and focus time, with a layout you can change
- **Trash:** deleted notes can be restored for 30 days
- Full-text search with `tag:`, `path:`, `"exact"` and `-exclude` filters
- Foldable callouts, lists that continue on `Enter`, and right-click menus for notes and folders
- Import `.md` files or a `.zip` of them, and export all notes as a Markdown `.zip`

Titles can't contain `#`, `|`, `[` or `]`, because links use them. Imported files are renamed to fit.

### Habits and analytics

- Daily habit tracking with streaks and a 30-day completion chart
- Completion trends, priority breakdown, peak hours and a 12-week heatmap
- Menstrual cycle tracker with predictions and planning insights, for accounts whose gender is set to Female

### Tools and appearance

- Clock, stopwatch, timer and Pomodoro timer, with a bar that fills as time passes. Open them from **Tools** in the sidebar or the time at the top right.
- Calculator with standard, scientific, programmer (32-bit) and BMI modes, by mouse or keyboard
- Four themes plus one that follows Windows, four accent colours or your own, and frosted or clear glass
- Tray icon, with an option to keep Kairos running when you close its window

> [!NOTE]
> Cycle predictions and BMI results are general estimates, not medical advice.

### Website blocker

Pick from 12 popular services by icon, such as YouTube, Instagram, TikTok and Reddit, add any other website, and start with or without a timer. You can pause, resume or stop at any moment. Pausing keeps the remaining time, and also works from the tray icon.

**What it blocks:** the listed sites and their subdomains, in browsers that follow the Windows proxy setting. Chrome, Edge, Brave and Firefox do so by default.

**What it changes:** one Windows setting of your account, **Use setup script**. It needs no administrator rights. Kairos restores the previous value when you pause or stop blocking, log out or quit the app. If Kairos crashes, sites open again at once and a small helper process restores the setting.

**What it can't do:** it blocks websites, not installed apps, and does not start if Windows is already using a proxy. VPNs and Tor windows can bypass it, and a page the browser has already saved may still appear.

## Shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl+Alt+K` | Add a task from any program (can be turned off in **Settings → Desktop**) |

In Notes:

| Keys | Action |
| --- | --- |
| `Ctrl+O` or `Ctrl+K` | Open a note |
| `Ctrl+P` | Show every command and its shortcut |
| `Ctrl+N` | New note |
| `Ctrl+W` | Close the open tab |
| `Ctrl+F` | Find in the open note |
| `Ctrl+E` | Switch between editing and reading |
| `Ctrl+G` | Link graph |
| `Alt+←` / `Alt+→` | Back and forward |
| `Ctrl+B` / `Ctrl+I` / `Ctrl+L` | Bold, italic, link |
| `Ctrl+Enter` | Tick or untick the checkbox on this line |

## Security and privacy

| Area | Protection |
| --- | --- |
| Database | Encrypted with SQLCipher. On Windows, the key is protected by DPAPI and tied to your Windows account. |
| Backups | Saved as `.kairos-backup` files, encrypted with a password you choose. For automatic backups, Kairos stores that password in the encrypted database, protected by DPAPI. |
| Sessions | Held by the server and revocable. The desktop app signs you out when you quit it and each time it starts. Closing its window to the tray keeps you signed in, also overnight and after the computer slept. In a web browser you are signed out when you close the page, after 12 hours, or when the computer slept for more than 5 minutes. |
| Sign-in | Failed attempts are counted per account and per client, with progressively longer lockouts. |
| Password changes | Require the current password and sign out the account's other open sessions. |
| Requests | CSRF protection, a strict Content Security Policy, rate limits on sensitive routes, and no caching of signed-in pages. |
| Accounts | Several people can share one installation, each with separate data. |

### Backups

Under **Settings → Backup** you can download a backup or turn on automatic ones. Automatic backups are made once a day while you use Kairos, and the last seven are kept. You can pause them at any time.

Restoring a backup replaces all current data in the account. If you forget your account password, create a new account and restore a backup into it.

## Data storage

| How Kairos is run | Data location |
| --- | --- |
| Desktop app, also from source with `desktop.py` | `%LOCALAPPDATA%\Kairos\` |
| Portable | The folder of `Kairos.exe`, if its `instance\` already contains `productivity.db` |
| Development server (`run.py`) | The project folder |
| Custom | The folder set in the `KAIROS_DATA_DIR` environment variable |

Each location has an `instance` folder with the encrypted database and its keys. Do not share or commit it. The keys work only with your Windows account on this computer, so use a backup to move to another one.

Automatic backups are saved in `Documents\Kairos Backups`. Portable, development and custom setups use `instance\backups` instead.

<details>
<summary>Upgrading from Routine</summary>

Kairos was previously called Routine. On first start, it moves an existing `%LOCALAPPDATA%\Routine\` folder to `%LOCALAPPDATA%\Kairos\`. It also accepts `ROUTINE_DATA_DIR` and can restore `.routine-backup` files.

</details>

## Development

### Setup

Development requires Windows 10 or 11 and Python 3.13.

```powershell
git clone https://github.com/Debarghya-bit/kairos.git
cd kairos
py -3.13 -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
```

`requirements.txt` covers the app, the tests and the executable build.

### Running

| Command | Result |
| --- | --- |
| `python desktop.py` | Opens the desktop window |
| `python desktop.py --browser` | Opens the app in your default browser |
| `python run.py` | Starts the development server at http://127.0.0.1:5000 |

### Configuration

Settings are read from environment variables. The common ones are explained in [`.env.example`](.env.example), and all of them are optional. If `SECRET_KEY` is not set, Kairos generates a private key on first run.

### Testing

```powershell
python -m pytest -q
python tests/check_contrast.py
```

The first command runs the test suite. The tests of the page scripts need [Node.js](https://nodejs.org/) and are skipped without it. The second command checks that every theme and accent combination meets the WCAG AA contrast ratio.

### Building the executable

The build script expects its own environment in `.venv-build`:

```powershell
py -3.13 -m venv .venv-build
.venv-build\Scripts\pip install -r requirements.txt
.\build_assets\build_exe.ps1
```

The app is written to `release\` (`Kairos.exe` and the `_internal` folder it needs), along with `release\Kairos.zip` for the Releases page. Close Kairos first if it is running from `release\`. Do not redirect the script's output: PowerShell treats PyInstaller's log as an error when it is redirected.

To check a build:

```powershell
(Start-Process .\release\Kairos.exe --smoke-test -Wait -PassThru).ExitCode
```

This starts Kairos without a window, opens the sign-in page once and prints `0` if that worked. It uses a new temporary folder, so your own data is not touched.

### Rendering the animations

The logo and wordmark animations are rendered ahead of time with [Manim](https://www.manim.community/), so the app itself does not need it. To change one, edit its scene in `tools/kairos_anim/build.py` and render again:

```powershell
py -3.13 -m venv .venv-manim
.venv-manim\Scripts\python -m pip install "manim>=0.19" "pillow>=10"
.venv-manim\Scripts\python tools\kairos_anim\build.py
```

Add sheet names, such as `logo-hover name-kairos`, to render only those. Rendering everything also writes the app icon.

## Architecture

| Layer | Technology |
| --- | --- |
| Backend | Python, Flask, SQLAlchemy, SQLCipher |
| Frontend | JavaScript modules, Chart.js, markdown-it, DOMPurify, D3 |
| Desktop | pywebview with WebView2, served by Waitress |
| Packaging | PyInstaller |

```
app/                  Flask backend
  __init__.py         App factory and schema migrations
  models.py           Database tables
  extensions.py       Database, sign-in, CSRF and rate-limit objects
  auth.py             Sign-in, sign-up and password changes
  security.py         Sessions, lockout and security headers
  db_crypto.py        Database encryption and key storage
  tasks.py            Task API
  quickadd.py         Plain-text task parser
  note_tasks.py       Sync between notes and calendar tasks
  habits.py           Habits API
  cycle.py            Cycle tracker
  stats.py            Analytics API and focus time
  calendar_file.py    Calendar (.ics) import and export
  backup.py           Encrypted backup, automatic backups and restore
  blocker.py          Website blocker API
  notes/              Notes API: links, tags, search, graph, trash, weekly review, import and export
    markdown_spec.md  The exact Markdown, link and tag rules
static/               Styles, scripts, fonts, animations and vendored libraries
  js/                 One module per page or tool, started by main.js
  js/notes/           The notes editor, link graph, search and dialogs
templates/            Jinja templates
tests/                Test suite
tools/kairos_anim/    Animation source
docs/                 Images for this page
windows/              Windows-only features
  backdrop.py         Windows 11 acrylic window effect
  site_blocker.py     Website blocking through the Windows proxy setting
  tray.py             Tray icon, notifications, global hotkey and quick-add window
build_assets/         App icon, PyInstaller configuration and build script
desktop.py            Desktop launcher
run.py                Development server
```

Kairos is designed to stay light while it is open all day. Charts load only when first needed, timers update once a second, and the clock stops while the window is hidden.

## Acknowledgements

Kairos uses the [DM Sans](https://github.com/googlefonts/dm-fonts) typeface under the [SIL Open Font License](static/fonts/OFL.txt). The app names and logos in the website blocker belong to their owners and are used only to identify those services.
