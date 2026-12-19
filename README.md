# Kairos

Kairos is a personal productivity app for Windows that runs entirely on your own computer. It brings a calendar, Markdown notes, habits, focus tools and analytics into one window. All data is kept in an encrypted local database, and nothing is sent to a server.

It runs as a desktop app (`Kairos.exe`) or as a local web app in your browser.

To just use it, download [`release/Kairos.exe`](release/Kairos.exe) and run it. Nothing needs to be installed except Microsoft Edge WebView2, which comes with Windows 10 and 11.

## Features

**Calendar and tasks**
- Day, week, month and schedule views with drag-and-drop and resizing
- Time-blocking: drag a task from the day list onto the grid to give it a time
- Plain-text quick add: `Pay rent fri 5pm !high every month` fills in the date, time, priority and repeat, and shows a preview while you type
- Repeating tasks (daily, weekdays, weekly, monthly, yearly) and subtask checklists
- Priorities, colours and up to five reminders per task, shown as in-app notifications and a daily summary

**Notes**
- Markdown editor with source, split and reading modes
- `[[Wikilinks]]`, embeds, backlinks, unlinked mentions, tags, aliases and frontmatter properties
- Daily notes from a template, a link graph, a quick switcher (`Ctrl+K`) and a command palette (`Ctrl+Shift+P`)
- Full-text search with `tag:`, `path:`, `"exact"` and `-exclude`
- Tasks written in notes: `- [ ] Book flights @2026-12-20 !high` shows up on the calendar. Ticking it in either place ticks it in the other.
- A built-in guide (the **Guide** button) explains how to get the most out of the notes features
- Import and export as Markdown `.zip`

**Habits and insights**
- Daily habit tracking with streaks and a 30-day completion chart
- Analytics: completion trends, priority breakdown, peak hours and a 12-week heatmap
- Optional cycle tracker with predictions, and planning tips based on how your own task completion varies by cycle phase

**Tools**
- Clock, timer, stopwatch and Pomodoro timer
- Calculator
- Themes, accent colours and glass effects

## Privacy and security

- **Encrypted database.** The SQLite database is encrypted with SQLCipher. On Windows, the key is protected with DPAPI and tied to your Windows account.
- **Encrypted backups.** Settings → Backup exports your tasks, notes, habits and cycle log to one `.kairos-backup` file locked with a password you choose. Restoring from a backup replaces the account's current data.
- **Sessions held by the server.** The session cookie only carries a random token, and the server can revoke it. You are signed out when the app closes, after a few minutes of inactivity, and every time the app starts.
- **Lockout.** Failed sign-ins are counted on the server, per account and per client, with lockouts that get longer after each one.
- **Hardened requests.** CSRF protection, a strict Content Security Policy with a nonce for each page, rate limiting on sensitive routes, and no caching of signed-in pages.
- **Multiple accounts.** Several people can use the same install, each with separate data.

## Performance

Kairos is built to stay light while it sits open all day:

- **Single small executable.** `Kairos.exe` is about 18 MB. Python bytecode is built without docstrings and asserts, and unused parts of the standard library (Tcl/Tk, unittest, pydoc and others) are left out.
- **Fewer background processes.** WebView2's network service runs inside its browser process instead of a process of its own. GPU drawing stays on, so the glass effects are not drawn on the CPU.
- **Lean server.** The local Waitress server runs 4 worker threads, and objects created at start-up are frozen out of Python's garbage collector.
- **Timers wake once a second.** The timer and Pomodoro update only when the shown second changes, not on every screen refresh. The stopwatch only draws while the clock window is open. The clock stops ticking while the window is hidden.
- **Charts load on demand.** Chart.js (about 200 KB) loads the first time you open Habits, Analytics or Cycle, and charts are drawn only for the view on screen.

If WebView2 is not available, Kairos opens in your default browser and shows a small message box. Keep it open while you use the app, and choose **No** to quit.

## Getting started

Requirements: Windows 10 or 11 and Python 3.13.

### Run as a desktop app

```powershell
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python desktop.py
```

### Run in the browser (development)

```powershell
pip install -r requirements.txt
python run.py
```

Then open http://127.0.0.1:5000.

Settings can be overridden through environment variables. See [.env.example](.env.example). If `SECRET_KEY` is not set, the app generates a private key on first run.

## Building Kairos.exe

```powershell
python -m venv .venv-build
.venv-build\Scripts\pip install -r requirements-dev.txt
.\build_exe.ps1
```

The single-file executable (about 18 MB) is written to `release\Kairos.exe`. PyInstaller's intermediate files go to `%TEMP%\kairos-pyinstaller-work`, so `release\` only ever holds the exe. Run the script without redirecting its output: PowerShell treats PyInstaller's log on stderr as an error when it is redirected. To check that a build works without touching real data:

```powershell
$env:KAIROS_DATA_DIR = "$env:TEMP\kairos-smoke"; .\release\Kairos.exe --smoke-test
```

## Where data is stored

| Mode | Location |
| --- | --- |
| Desktop app | `%LOCALAPPDATA%\Kairos\` |
| Portable | an `instance\` folder next to `Kairos.exe`, if it already exists |
| `python run.py` | `instance\` in the project folder |
| Any mode | the folder named by the `KAIROS_DATA_DIR` environment variable |

The `instance` folder holds the encrypted database and its keys. Never share or commit it.

Kairos was called Routine before. On first start it moves an existing `%LOCALAPPDATA%\Routine\` folder to `%LOCALAPPDATA%\Kairos\`, and it still reads `ROUTINE_DATA_DIR` and restores `.routine-backup` files.

## Animations

The logo and the "Kairos" wordmark are animated with [manim](https://www.manim.community/). The app does not run manim: `tools/kairos_anim/build.py` renders every animation ahead of time into WebP sprite sheets in `static/anim/`, and `static/js/sprite-anim.js` plays them. The logo intro plays on the sign-in screen, and the sidebar logo animates on hover. Sidebar options lift onto a pane of glass on hover (`static/css/sidebar-glass.css`). All of it respects the Motion setting.

To change an animation, edit its scene in `build.py` and render again:

```powershell
py -3.13 -m venv .venv-manim
.venv-manim\Scripts\python -m pip install -r requirements-anim.txt
.venv-manim\Scripts\python tools\kairos_anim\build.py
```

Pass sheet names (for example `logo-hover name-kairos`) to render only those. The script also writes the app icon, `build_assets\kairos.ico`. The wordmark is rendered in DM Sans, which is served from `static/fonts/` (SIL Open Font License, see `static/fonts/OFL.txt`).

## Running the tests

```powershell
pip install -r requirements-dev.txt
python -m pytest -q --ignore=tests/e2e_cdp.py
```

`tests/e2e_cdp.py` is a helper for driving the live app window over the Chrome DevTools Protocol, not a test file.

`tests/check_contrast.py` checks that every theme and accent combination meets WCAG AA contrast:

```powershell
python tests/check_contrast.py
```

## Project structure

```
app/                Flask backend
  __init__.py       app factory, schema migrations
  auth.py           sign-in, sign-up, multi-account login
  security.py       sessions, lockout, security headers
  db_crypto.py      SQLCipher encryption and DPAPI key storage
  tasks.py          task API (recurrence, subtasks, quick add)
  quickadd.py       plain-text task parser
  note_tasks.py     syncs dated note checkboxes with calendar tasks
  habits.py         habits API
  cycle.py          cycle tracker and phase statistics
  stats.py          analytics API
  backup.py         encrypted backup and restore
  notes/            notes API: links, tags, search, graph, import/export
static/             CSS, JavaScript modules, vendored libraries, fonts
  js/vendor-loader.js loads Chart.js the first time a chart is drawn
  anim/             pre-rendered logo and wordmark animations
templates/          Jinja templates
tests/              pytest suite and browser end-to-end helpers
desktop.py          desktop launcher (waitress + pywebview)
desktop_backdrop.py Windows 11 acrylic glass behind the window
run.py              development server
tools/kairos_anim/  manim scenes that render the logo and wordmark animations
Kairos.spec         PyInstaller build definition
build_exe.ps1       build script
```

## Tech stack

Python, Flask, SQLAlchemy and SQLCipher on the backend. Plain JavaScript modules, Chart.js, markdown-it and DOMPurify on the frontend. The desktop app uses pywebview with WebView2 and is packaged with PyInstaller.
