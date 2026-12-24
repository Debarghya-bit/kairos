# Kairos engineering report, 24 December 2026

The work is on the branch `planning-and-fixes`, on top of `22468fe` (`main`).

## 1. Summary

Kairos now has projects, a scheduling engine, a planner that repairs a slipped day, reports with insights, configurable reminders, real repeat rules and a safer restore. They share one task record, one calendar and one set of settings.

- **Tests:** 209 pass, none fail (131 before the work). Four original tests had their expectations changed, see section 12.
- **Existing data:** an old database is upgraded in place, after a checked copy is made. This was tested on copies, never on the real database.
- **Security:** no critical or high-severity problem was found. One medium one was fixed.
- **Desktop app:** `release\Kairos.exe` is rebuilt, and every page was tried in its own window.

## 2. Architecture before the work

| Part | State found |
| --- | --- |
| Backend | Flask app factory with one blueprint per module, SQLAlchemy models, SQLCipher database |
| Frontend | JavaScript modules without a build step; modules talk through `routine:*` page events |
| Desktop | pywebview window on a Waitress server bound to 127.0.0.1, with an exclusive port |
| Migrations | Repeatable `ALTER TABLE` steps at start, without a copy made first |
| Dependencies | Pinned in `requirements.txt`. None were added. |
| Tests | 131 passing, 42.7 s |

The structure was sound, so nothing was rewritten. The main debt:

- A repeating task existed only on its next day, so later days were missing from the calendar, and calendar files lost end dates and skipped days.
- A task had one date for both "planned" and "due".
- Focus time was a total for the day, without a link to a task.
- The restore replaced data without showing what was in the file or keeping what was there.

## 3. Status of each enhancement

"Verified" means automated tests plus a check in the running app, in a browser.

| Enhancement | Status | Evidence or reason |
| --- | --- | --- |
| Dashboard | COMPLETE AND VERIFIED | One request reads real rows (`test_dashboard_shows_real_data_only`). Moving, hiding, showing, reset and keeping the layout after a reload were checked in the app. |
| Animations and interactions | IMPLEMENTED BUT NOT FULLY VERIFIED | New screens reuse the existing motion, toasts and dialogs, and follow the existing "motion off" rules. Keyboard use was spot-checked. No screen reader was used. |
| Scheduling engine | COMPLETE AND VERIFIED | Same input, same plan. It never lands on a commitment, and gives reasons, splits, breaks and limits (6 tests). |
| Adaptive planner | COMPLETE AND VERIFIED | Preview, partial accept, undo and history. Pinned times, events and deadlines stay put (6 tests, and applied and undone in the app). |
| Analytics and reports | COMPLETE AND VERIFIED | Figures are compared with hand-made data. Insights need a minimum amount of data and state their basis. |
| Reminders | IMPLEMENTED BUT NOT FULLY VERIFIED | Duplicates, restarts, quiet hours, clock changes, finished tasks and past events are tested. A reminder and an overlap warning reached Windows while the window was minimised. Other kinds, and a window hidden in the tray, were not tried in the desktop app. |
| Projects | COMPLETE AND VERIFIED | Overview, tasks, board, timeline, calendar filter and notes. Attachments are left out because Kairos has no file attachments anywhere. |
| Calendar and tasks | COMPLETE AND VERIFIED | One record per task. Dragging, overlap hints and the project filter were checked in the app. |
| Notes | COMPLETE AND VERIFIED | Project and task links, related notes, `title:`, `project:`, `is:orphan` and `is:broken`. The link graph was kept as it was. |
| Habits and focus | COMPLETE AND VERIFIED | Sessions belong to a task or project, and record completed or interrupted. Habits can have a time, a project and a focus goal. |
| Security audit | COMPLETE AND VERIFIED | Section 8. |
| Database | COMPLETE AND VERIFIED | Section 6. |
| Backup and recovery | COMPLETE AND VERIFIED | 9 tests in `tests/test_data_safety.py`, plus a preview and restore in the app. |
| Calendar and repeats | COMPLETE AND VERIFIED | Rules, ends, limits and skipped or moved days survive import and export. |
| Google, Outlook and Apple files | IMPLEMENTED BUT NOT FULLY VERIFIED | Tested with files written after their formats, not with fresh exports from the three services. |
| Time zones | PARTIALLY IMPLEMENTED | Imported times are converted to this computer's zone. Tasks store local clock time, so an event cannot keep a zone of its own. |
| Performance | COMPLETE AND VERIFIED | Section 10. |
| Test strategy | COMPLETE AND VERIFIED | The requested path from project to calendar is `test_a_project_from_start_to_finish`. It runs through the API, not through clicks. |

## 4. Files changed

36 files, about 1,900 lines added and 470 removed. The largest changes are `app/tasks.py`, `app/backup.py`, `app/calendar_file.py`, `static/js/overview.js`, `static/js/tasks.js`, `static/js/notifications.js` and `templates/index.html`.

## 5. New files

- **Backend:** `recurrence.py`, `scheduler.py`, `planner.py`, `projects.py`, `focus.py`, `reports.py`, `dashboard.py`, `reminders.py`, `settings.py` in `app/`
- **Page:** `planner.js`, `projects.js`, `report.js`, `reminders.js`, `account-settings.js`, `task-plan-fields.js` in `static/js/`, and `static/css/planning.css`
- **Tests:** `test_planning.py`, `test_data_safety.py`, `test_reminders.py`, `test_browser.py`, `schema_v1.sql` in `tests/`
- **Documentation:** this report

## 6. Database changes

| Table | Change |
| --- | --- |
| `project`, `milestone`, `focus_session`, `schedule_change` | New |
| `task` | Added `kind`, `deadline`, `earliest`, `estimate`, `pinned`, `project_id`, `after_id`, `ref_note_id`, `sessions`, `repeat_rule`, `created_at`, `completed_at` |
| `habit` | Added `project_id`, `at_time`, `minutes`, `focus_goal` |
| `note` | Added `project_id` |
| `user` | Added `settings` |

- **Migration:** columns are only added, each with a default or empty. No row is rewritten or removed.
- **Way back:** before the first change Kairos copies the encrypted database to `productivity.db.before-upgrade-<date>.bak` and checks that it opens. If that fails, nothing is changed. To go back, close Kairos and rename the copy to `productivity.db`.
- **Compatibility:** old tasks have no known creation or finishing time. Reports say so instead of guessing.
- **Integrity:** deleting a project, note or task empties the links to it and keeps the linked records. Foreign keys are on for every connection.
- **Test:** `test_an_old_database_is_upgraded_with_a_copy_to_go_back_to` builds the old tables, upgrades them, starts twice and then starts from the copy.

## 7. API changes

New, under `/api`:

- `/projects` and `/projects/<id>/milestones`
- `/plan`, `/plan/apply`, `/plan/auto`, `/plan/history`, `/plan/undo/<id>`, `/plan/check`
- `/focus`, `/reports`, `/dashboard`, `/reminders`, `/settings`
- `/tasks/options`, `/tasks/<id>/occurrence`, `GET /tasks/<id>`, `/notes/<id>/related`, `/backup/preview`

Existing routes keep their addresses and fields, and tasks, habits and notes have new ones. `GET /tasks` shows later days of a repeat only with `expand=1`, so older callers see what they saw before.

A backup now has version 2. Version 1 files still restore. An older Kairos refuses version 2 with a clear message.

## 8. Security findings

| Severity | Part | Cause and impact | Result | Checked by |
| --- | --- | --- | --- | --- |
| Medium | Local server | Any `Host` name was answered. A web page could point its own domain at 127.0.0.1 and talk to Kairos as if it were the same site (DNS rebinding). Sign-in still protected the data. | Fixed: only `127.0.0.1` and `localhost` are answered. `TRUSTED_HOSTS` changes that. | `test_only_this_computer_is_served` |
| Medium (data loss) | Restore | The data in the account was replaced without a preview or a copy. | Fixed: check, preview, confirmation, recovery file, one transaction | `test_data_safety.py` |
| Low (data loss) | Upgrade | Tables were changed without a copy. | Fixed, see section 6 | `test_an_old_database_is_upgraded…` |
| Low | Notes | Images from other websites load when a note is opened, which tells that site your address. | Left as it is: blocking them would break existing notes. | Read in `app/security.py` |
| Low | Desktop bridge | Page scripts can call four functions: read or set two desktop options, show a notification, change the window effect. None reads files or runs programs. | No change needed | Read in `windows/backdrop.py` |
| Info | Flask 3.1.0 | Version 3.1.1 fixes a flaw in key rotation. Kairos does not use key rotation. | Update when convenient | Read in `requirements.txt` and `app/__init__.py` |

Reviewed without a finding:

- **Sign-in:** scrypt hashes, equal timing for unknown names, growing lockouts per account and per client, a new session at each sign-in, revocable sessions stored as hashes
- **Requests:** CSRF token on every changing route, a script policy with nonces, HttpOnly and SameSite cookies, no CORS headers, bound database values, sanitised Markdown, zip path checks
- **Encryption:** SQLCipher 4.12.0 is active. The key is random, 256 bits long and protected by Windows DPAPI. A raw read of the file fails in a test.
- **Accounts:** every new route filters by the signed-in account.

New tests go through every `/api/` route: all need a sign-in, and all changing ones need the CSRF token.

## 9. Security improvements

The host check, the restore safeguards, the copy before an upgrade, and validation of every new field, including planning data and backups. No existing protection was weakened.

## 10. Performance

Same computer, same data: 5,000 tasks, 1,500 notes, 10 habits and 365 days of history. Medians.

| Measurement | Before | After |
| --- | --- | --- |
| Start, new process | 1,183 ms | 1,120–1,306 ms |
| Start, warm | 80 ms | 97 ms |
| Home page data in the browser, from first request to last answer | 246 ms | 260 ms |
| Month of tasks | 11 ms | 15 ms |
| Year of tasks | 74 ms | 97 ms |
| Note search, nearly all notes match | 154 ms | 144 ms |
| Note search, few match | 7.7 ms | 8.2 ms |
| Calendar month, week, schedule in the browser | 46, 40, 58 ms | 54, 53, 76 ms |
| Memory in use | 90 MB | 95 MB |
| Dashboard | new | 115 ms, 25 queries |
| Plan with about 900 open tasks | new | 190 ms |
| Report for a year | new | 96 ms (1,652 ms before it was profiled) |

- **Fixed:** the yearly report compared every task with every other. That was the one real hot spot found.
- **Slightly slower:** task lists carry more fields, which costs 4 ms for a month and up to 18 ms per calendar view.
- **The very first start,** with nothing in the file cache, took 2.1 s before the work. It was not measured again, because that needs a restart of Windows.

## 11. Tests executed

| Command or check | Result |
| --- | --- |
| Original suite, before the work | 131 passed |
| Original test files against the new code | Only the four in section 12 fail |
| Full suite after the work, in six parallel parts | 209 passed: 23, 62, 76, 24, 22 and 2 |
| `tests/check_contrast.py` | 352 colour pairs pass |
| `node --check` on every page script | No errors |
| `desktop.py --smoke-test`, and the same with the rebuilt `Kairos.exe` | Exit code 0 each time |
| Rebuilt `Kairos.exe` on a copy of an old database | Upgraded with a copy made first; 5,000 tasks and 1,501 notes readable |
| In the window of `Kairos.exe` | Plan, apply and undo, dragging a board card, all calendar views, report saved as a note, backup made and checked; no script errors |
| Both tests of `tests/test_browser.py`, in the window of `Kairos.exe` | Passed. After that every page, tool and theme was opened, and a backup was made and restored |
| `Kairos.exe` on data made by the version on `main` | Upgraded; tasks, notes, habits and the cycle log are there, and planning works on them |
| Windows notification | Same desktop code run from source with a listener: Windows reported it as shown |
| In the browser | Every screen, dark and light, and at phone width; no script errors |

After the last full run, only a comment and this documentation changed.

## 12. Test results in detail

Four original tests in `tests/test_safety_features.py` expected calendar imports to lose information: an event on Mondays and Thursdays became two tasks, and "every second week" became a single one. They now expect one task with the full rule. No test was deleted or skipped.

Defects found during this work, each with a test unless noted:

- The planner could offer the same hour to a slipped task and a new one.
- A report counted today's habit as missed before the day was over.
- A failed restore could claim that nothing had changed. It is now undone, and only the server says so.
- The project page was too wide for a phone (checked in the app only).
- A task without an estimate lost its length when the planner moved it: an hour became 30 minutes.
- In the week view, "1 of 2" and "due" hid the title of a split task (checked in the app only).

Three checks of the whole code followed. What they and the final check of the `.exe` found is fixed in the commits after `b137a5c`; their messages say what was wrong.

## 13. Known limitations

- Automatic planning places only tasks with an estimate, and never moves a time that is set.
- A task can wait for one other task, not several.
- The layout of the home page is stored in this browser or window, as before, and is not part of a backup.
- Parts of the home page are moved with buttons, not by dragging.
- Reminders appear while Kairos is running, also in the tray. Those missed by less than 12 hours show at the next start.
- Repeats by the hour are imported as one event, and the import says so.

## 14. Outstanding

- Import one real export each from Google Calendar, Outlook and Apple Calendar.
- Retake `docs/overview.png`: the picture in the README shows the old home page.
- Closing Kairos sometimes writes a socket error to the log: the page's last request can arrive while the server stops. No effect was seen. The code for closing was not changed.

**Release decision:** no known security or data-loss problem blocks a release. Section 14 lists what to try first.

## 15. Suggested next steps

1. Update Flask to 3.1.1 or later.
2. Add a setting that blocks images from other websites in notes.
