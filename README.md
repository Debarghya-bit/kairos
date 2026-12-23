<p align="center">
  <img src="static/img/kairos.svg" alt="Kairos logo" width="96" height="96">
</p>

<h1 align="center">Kairos</h1>

<p align="center">
  A private productivity app for Windows: calendar, notes, habits, focus tools and analytics in one window.
</p>

<p align="center">
  <a href="https://github.com/Debarghya-bit/kairos/releases">Download</a> ·
  <a href="#features">Features</a> ·
  <a href="#security-and-privacy">Security</a> ·
  <a href="#development">Development</a>
</p>

---

Kairos runs entirely on your own computer. Your data is stored in an encrypted local database, with no cloud service, online account or telemetry. It is available as a single-file desktop app and can also run as a local web app in your browser.

## Contents

- [Installation](#installation)
- [Features](#features)
- [Security and privacy](#security-and-privacy)
- [Data storage](#data-storage)
- [Development](#development)
- [Architecture](#architecture)
- [Acknowledgements](#acknowledgements)

## Installation

1. Download `Kairos.exe` (about 18 MB) from the [Releases page](https://github.com/Debarghya-bit/kairos/releases).
2. Run it. There is no installer.
3. Create an account. It exists only on your computer.

**Requirements:** Windows 10 or 11 (64-bit) with Microsoft Edge WebView2, which is included with Windows 11 and most Windows 10 installations. If WebView2 is missing, Kairos opens in your default browser instead and shows a small message box. Keep the box open while you use the app, and choose **No** to quit.

> [!IMPORTANT]
> There is no password recovery. Keep your account password and any backup passwords somewhere safe.

## Features

### Calendar and tasks

- Day, week, month and schedule views, with drag-and-drop and resizing
- Time-blocking by dragging tasks from the day list onto the grid
- Plain-text quick add with a live preview: `Pay rent fri 5pm !high every month`
- Repeating tasks, subtask checklists, priorities and colours
- Up to five reminders per task, plus a daily summary

### Notes

- Markdown editor with source, split and reading modes
- `[[Wikilinks]]`, embeds, backlinks, tags, aliases and frontmatter properties
- Link graph, daily notes, quick switcher (`Ctrl+K`) and command palette (`Ctrl+Shift+P`)
- Full-text search with `tag:`, `path:`, `"exact"` and `-exclude` filters
- Two-way task sync: `- [ ] Book flights @2026-12-20 !high` also appears on the calendar
- Import and export as a Markdown `.zip`

### Habits and analytics

- Daily habit tracking with streaks and a 30-day completion chart
- Completion trends, priority breakdown, peak hours and a 12-week heatmap
- Optional menstrual cycle tracker with predictions and planning insights

### Tools and appearance

- Clock, timer, stopwatch and Pomodoro timer
- Calculator with standard, scientific, programmer and BMI modes
- Website blocker with an optional timer, which you can stop at any time
- Themes, accent colours and glass effects

### Website blocker

Blocking covers the listed sites and their subdomains in browsers that follow the Windows proxy setting, which Chrome, Edge, Brave and Firefox do by default. It changes one per-user Windows setting, **Use setup script**, and needs no administrator rights. Kairos restores the previous value when you stop blocking, log out or close the app. If Kairos crashes, sites open again at once and a small helper process restores the setting.

It does not start if Windows is already using a proxy. VPNs and Tor windows can bypass it, and a page the browser has already saved may still appear.

> [!NOTE]
> Cycle predictions and BMI results are general estimates, not medical advice.

## Security and privacy

| Area | Protection |
| --- | --- |
| Database | Encrypted with SQLCipher. On Windows, the key is protected by DPAPI and tied to your Windows account. |
| Backups | Exported to a single `.kairos-backup` file, encrypted with a password you choose. |
| Sessions | Held by the server and revocable. You are signed out when the app closes and each time it starts. |
| Sign-in | Failed attempts are counted per account and per client, with progressively longer lockouts. |
| Password changes | Require the current password and sign out the account's other open sessions. |
| Requests | CSRF protection, a strict Content Security Policy, rate limits on sensitive routes, and no caching of signed-in pages. |
| Accounts | Several people can share one installation, each with separate data. |

Restoring a backup replaces all current data in that account.

## Data storage

| How Kairos is run | Data location |
| --- | --- |
| Desktop app | `%LOCALAPPDATA%\Kairos\` |
| Portable | `instance\` next to `Kairos.exe`, if it already contains `productivity.db` |
| Development server | `instance\` in the project folder |
| Custom | The folder set in the `KAIROS_DATA_DIR` environment variable |

The `instance` folder contains the encrypted database and its keys. Do not share or commit it.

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

Settings are read from environment variables, which are listed in [`.env.example`](.env.example). All of them are optional. If `SECRET_KEY` is not set, Kairos generates a private key on first run.

### Testing

```powershell
python -m pytest -q
python tests/check_contrast.py
```

The first command runs the test suite. The second checks that every theme and accent combination meets the WCAG AA contrast ratio.

### Building the executable

The build script expects its own environment in `.venv-build`:

```powershell
py -3.13 -m venv .venv-build
.venv-build\Scripts\pip install -r requirements.txt
.\build_assets\build_exe.ps1
```

The result is written to `release\Kairos.exe`. Do not redirect the script's output: PowerShell treats PyInstaller's log as an error when it is redirected.

To check a build without touching real data:

```powershell
$env:KAIROS_DATA_DIR = "$env:TEMP\kairos-smoke"; .\release\Kairos.exe --smoke-test
```

### Rendering the animations

The logo and wordmark animations are rendered ahead of time with [Manim](https://www.manim.community/), so the app itself does not need it. To change one, edit its scene in `tools/kairos_anim/build.py` and render again:

```powershell
py -3.13 -m venv .venv-manim
.venv-manim\Scripts\python -m pip install "manim>=0.19" "pillow>=10"
.venv-manim\Scripts\python tools\kairos_anim\build.py
```

Add sheet names, such as `logo-hover name-kairos`, to render only those. The script also writes the app icon.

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
  auth.py             Sign-in, sign-up and password changes
  security.py         Sessions, lockout and security headers
  db_crypto.py        Database encryption and key storage
  tasks.py            Task API
  quickadd.py         Plain-text task parser
  note_tasks.py       Sync between notes and calendar tasks
  habits.py           Habits API
  cycle.py            Cycle tracker
  stats.py            Analytics API
  backup.py           Encrypted backup and restore
  blocker.py          Website blocker API
  notes/              Notes API: links, tags, search, graph, import and export
static/               Styles, scripts, fonts, animations and vendored libraries
templates/            Jinja templates
tests/                Test suite
tools/kairos_anim/    Animation source
windows/              Windows-only features
  backdrop.py         Windows 11 acrylic window effect
  site_blocker.py     Website blocking through the Windows proxy setting
build_assets/         App icon, PyInstaller configuration and build script
desktop.py            Desktop launcher
run.py                Development server
```

Kairos is designed to stay light while it is open all day. Charts load only when first needed, timers update once a second, and the clock stops while the window is hidden.

## Acknowledgements

Kairos uses the [DM Sans](https://github.com/googlefonts/dm-fonts) typeface under the [SIL Open Font License](static/fonts/OFL.txt).
