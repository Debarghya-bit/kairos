"""The real page with a real mouse and keyboard in a hidden Edge or Chrome window: the way that everything depends on, and what
went wrong on it before.

Node talks to the browser (Chrome DevTools Protocol), so nothing has to be installed. Any script error on the way fails the test.
"""
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

import pytest
from werkzeug.serving import make_server

from app import create_app
from app.extensions import db

BROWSERS = [Path(os.environ.get(base, "")) / name for base in ("ProgramFiles(x86)", "ProgramFiles", "LocalAppData")
            for name in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe")]

HELPERS = r"""
  const [base, port] = process.argv.slice(1);
  const sleep = ms => new Promise(done => setTimeout(done, ms));
  const same = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
  };

  const [page] = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(target => target.type === 'page');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  const waiting = new Map();
  const problems = [];
  let last = 0;
  socket.onmessage = ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (id) waiting.get(id)(error ? { failed: error.message } : result);
    else if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    else if (method === 'Log.entryAdded' && params.entry.level === 'error') problems.push(`${params.entry.text} ${params.entry.url || ''}`);
  };
  const send = async (method, params = {}) => {
    const answer = new Promise(done => waiting.set(++last, done));
    socket.send(JSON.stringify({ id: last, method, params }));
    const result = await answer;
    if (result.failed) throw new Error(`${method}: ${result.failed}`);
    return result;
  };
  const js = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description || exceptionDetails.text}`);
    return result.value;
  };
  /** Wait until something on the page is true, and give it back. */
  const until = async (what, expression) => {
    for (const end = Date.now() + 10000; Date.now() < end; await sleep(40)) {
      const value = await js(expression).catch(() => null); // the page may just be changing
      if (value) return value;
    }
    throw new Error(`Never happened: ${what}. Errors on the page: ${problems.join(' | ') || 'none'}`);
  };
  /** The middle of an element that can really be clicked: visible, enabled, nothing in front of it, and no longer moving.
      A new page has to be painted first: the browser drops clicks that come earlier. */
  const middle = async selector => {
    for (let before = {}; ; await sleep(60)) {
      const now = await until(`${selector} can be clicked`, `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (document.readyState !== 'complete' || !performance.getEntriesByType('paint').length || !el || el.disabled) return null;
        el.scrollIntoView({ block: 'nearest' });
        const box = el.getBoundingClientRect();
        const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const top = document.elementFromPoint(point.x, point.y);
        return box.width && top && (el.contains(top) || top.contains(el)) ? point : null;
      })()`);
      if (now.x === before.x && now.y === before.y) return now;
      before = now;
    }
  };
  const mouse = (type, { x, y }, held = 1) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: held, clickCount: 1 });
  /** Drag to `where()`. Near its edge the calendar scrolls, so look again where that is before letting go. */
  const drag = async (from, where) => {
    let to = await where();
    await mouse('mousePressed', from);
    for (let step = 1; step <= 8; step++) await mouse('mouseMoved', { x: from.x + ((to.x - from.x) * step) / 8, y: from.y + ((to.y - from.y) * step) / 8 });
    await sleep(100);
    to = await where();
    await mouse('mouseMoved', to);
    await mouse('mouseReleased', to, 0);
  };
  const click = async selector => {
    const point = await middle(selector);
    await mouse('mousePressed', point);
    await mouse('mouseReleased', point, 0);
  };
  const type = async (selector, text) => {
    await click(selector);
    await send('Input.insertText', { text });
  };
  const task = (title, wanted = 'true') => until(`“${title}”: ${wanted}`, `fetch('/api/tasks?date=2026-12-21').then(r => r.json())
    .then(list => list.find(t => t.content === ${JSON.stringify(title)})).then(t => t && (${wanted}) && t)`);
  /** A point in the day's grid: so many pixels below an hour. */
  const hour = (h, below) => until('the day', `(() => {
    const box = document.querySelector('.gcal-day-col').getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + ${h} * 56 + ${below} };
  })()`);

  await Promise.all(['Page', 'Runtime', 'Log'].map(part => send(`${part}.enable`)));
  // For the page it is always the same Monday morning, so there is always room to plan.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const shift = new Date('2026-12-21T09:00:00') - Date.now();
    const Real = Date;
    globalThis.Date = class extends Real {
      constructor(...given) { if (given.length) super(...given); else super(Real.now() + shift); }
      static now() { return Real.now() + shift; }
    };
  }` });

  const signUp = async (gender, clicks = 1) => {
    await send('Page.navigate', { url: `${base}/login?mode=signup` });
    await type('#signup-form [name="username"]', 'walker');
    for (const field of ['password', 'confirm_password']) await type(`#signup-form [name="${field}"]`, 'only-for-this-test');
    await click(`#signup-form .gender-option:has([value="${gender}"])`);
    const button = await middle('#signup-form [type="submit"]');
    for (let n = 0; n < clicks; n++) {
      await mouse('mousePressed', button);
      await mouse('mouseReleased', button, 0);
    }
    await until('signed in', `document.querySelector('#view-home.is-active') !== null`);
  };
  const open = async view => {
    await click(`#app-sidebar [data-view="${view}"]:not(.mobile-only-nav)`);
    await until(`${view} is open`, `document.querySelector('.view.is-active')?.id === 'view-${view}'`);
  };
"""

MAIN_WAY = r"""
  // Make an account, sign out, sign in.
  await signUp('male');
  await click('.sidebar-logout-btn');
  await click('.account-tile');
  await type('#unlock-password', 'only-for-this-test');
  await click('#unlock-form [type="submit"]');

  // Every page opens.
  for (const view of ['notes', 'projects', 'habits', 'analytics', 'settings', 'home', 'tasks']) await open(view);

  // Add a task, drag it from the list to 10:00, then on to 12:00, and tick it.
  await click('[data-cal-view="day"]');
  await type('#task-input', 'Write report');
  await click('#task-form [type="submit"]');
  same('it starts without a time', (await task('Write report')).all_day, true);
  await drag(await middle('#task-list .task-item .task-content'), () => hour(10, 12));
  const planned = await task('Write report', 't.start_time');
  same('dropped at 10', [planned.start_time, planned.end_time, planned.all_day], ['10:00', '11:00', false]);
  await until('it is in the grid', `document.querySelector('.gcal-event') !== null`);
  const grip = await middle('.gcal-event .gcal-event-time');
  const held = grip.y - (await hour(10, 0)).y;
  await drag(grip, () => hour(12, held));
  same('moved to 12', (await task('Write report', `t.start_time !== '10:00'`)).end_time, '13:00');
  await click('.gcal-event .gcal-chip-check');
  await task('Write report', 't.completed');
  await until('it is crossed out', `document.querySelector('.gcal-event').classList.contains('is-complete')`);

  // A task with an estimate gets a time from the planner.
  await click('[data-action="new-event"]');
  await type('#event-content', 'Prepare talk');
  if (!(await js(`document.querySelector('#event-all-day').checked`))) await click('#event-all-day');
  await click('#event-planning summary');
  await type('#event-estimate', '60');
  await click('#event-form [type="submit"]');
  same('it waits for a time', (await task('Prepare talk')).start_time, null);
  await until('the window is closed', `!document.querySelector('dialog[open]')`);
  await click('#gcal-shell [data-action="open-planner"]');
  await until('there is a suggestion', `document.querySelector('[data-plan="suggestions"]') !== null`);
  await click('#plan-apply');
  const talk = await task('Prepare talk', 't.start_time');
  same('an hour in the working day', [talk.start_time >= '09:00', talk.end_time <= '18:00', talk.all_day], [true, true, false]);
  await until('the plan is closed', `!document.querySelector('dialog[open]')`);
"""

WENT_WRONG = r"""
  const ask = (path, method = 'GET', body = undefined) => js(`fetch('${path}', {
    method: '${method}', body: ${JSON.stringify(JSON.stringify(body))},
    headers: { 'Content-Type': 'application/json', 'X-CSRFToken': document.querySelector('meta[name="csrf-token"]').content },
  }).then(r => (r.status === 204 ? null : r.json()))`);
  const tell = (name, detail = {}) => js(`document.dispatchEvent(new CustomEvent('routine:${name}', { detail: ${JSON.stringify(detail)} }))`);
  const texts = selector => js(`[...document.querySelectorAll('${selector}')].map(el => el.textContent.trim())`);
  const set = (selector, value) => js(`(() => {
    const el = document.querySelector('${selector}');
    el.value = '${value}';
    for (const name of ['input', 'change']) el.dispatchEvent(new Event(name, { bubbles: true }));
  })()`);
  /** Kairos was open all the time, and so many minutes went by. */
  const later = minutes => js(`{
    const Before = Date;
    globalThis.Date = class extends Before {
      constructor(...given) { if (given.length) super(...given); else super(Before.now() + ${minutes} * 60000); }
      static now() { return Before.now() + ${minutes} * 60000; }
    };
    document.dispatchEvent(new Event('visibilitychange'));
  }`);

  // A double click on "Create account" makes one account and opens it.
  await signUp('female', 2);

  // The page is drawn again every minute while the focus timer runs. What is being typed in a project stays.
  await open('notes');
  await until('the first note', `document.querySelector('#note-title').value === 'Welcome'`);
  await ask('/api/projects', 'POST', { title: 'Garden' });
  await open('projects');
  await click('[data-project-tab="tasks"]');
  await type('[data-add="task"] input', 'Plant ro');
  await js(`document.querySelector('.project-head').dataset.old = 'yes'`);
  await tell('focus-changed');
  await until('drawn again', `document.querySelector('.project-head:not([data-old])') !== null`);
  await send('Input.insertText', { text: 'ses' });
  await click('[data-add="task"] [type="submit"]');
  await task('Plant roses');
  await until('the field is empty', `document.querySelector('[data-add="task"] input').value === ''`);

  // The Kairos window sends this before it closes (windows/tray.py): what was just typed is saved at once.
  await open('notes');
  await js(`{ const real = fetch; window.sent = []; window.fetch = (url, options = {}) => { sent.push([options.method, options.keepalive, options.body]); return real(url, options); }; }`);
  await type('#notepad', 'Typed at the end. ');
  await js(`dispatchEvent(new Event('pagehide'))`);
  await until('the note was sent', `sent.some(([method, last, body]) => method === 'PATCH' && last && body.includes('Typed at the end.'))`);
  await open('projects');

  // A note made in a project is in the list and in the tabs of Notes, which was open before.
  await click('[data-project-tab="notes"]');
  await click('[data-project-action="new-note"]');
  await until('the new note', `document.querySelector('#note-title').value === 'Garden notes'`);
  await until('its tab', `[...document.querySelectorAll('.note-tab-open')].some(el => el.textContent === 'Garden notes')`);
  same('it is in the list', (await texts('.note-item-title')).includes('Garden notes'), true);

  // When the last note is closed or deleted, nothing of it is left in the tabs and in the panel beside it.
  const folder = await ask('/api/folders', 'POST', { name: 'Old' });
  const plan = await ask('/api/notes', 'POST', { title: 'Plan', content: '# Milestones\n[[Nowhere]]', folder_id: folder.id });
  const beside = async () => (await Promise.all(['.note-tab-open', '#notes-outline-list > *', '#outgoing-links > *'].map(texts))).flat();
  const openPlan = async () => {
    await tell('open-note', { id: plan.id });
    await until('the plan', `document.querySelector('.outline-item')?.textContent === 'Milestones'`);
    same('beside the plan', await beside(), ['Plan', 'Milestones', 'Nowhere']);
  };
  const menu = async (button, item) => {
    await js(`document.querySelector('${button}').click()`);
    await js(`[...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.startsWith('${item}')).click()`);
  };
  await js('window.confirm = () => true');
  await tell('open-note', { id: plan.id });
  await until('the plan is open', `document.querySelector('#note-title').value === 'Plan'`);
  for (const { id } of (await ask('/api/notes')).filter(note => note.id !== plan.id)) {
    await until('its menu', `document.querySelector('[data-note-menu="${id}"]') !== null`);
    await menu(`[data-note-menu="${id}"]`, 'Delete');
    await until('it is gone', `document.querySelector('[data-note-menu="${id}"]') === null`);
  }
  await openPlan();
  await click('.note-tab-close');
  await until('closed', `document.querySelector('#note-title').value === ''`);
  same('after closing it', await beside(), []);
  await openPlan();
  await menu(`[data-folder-menu="${folder.id}"]`, 'Delete');
  await click('#folder-del-all');
  await until('deleted', `document.querySelector('#save-status').textContent === 'Folder deleted.'`);
  same('after deleting it', await beside(), []);

  // A link finds a note whose title was too long to be kept whole, and its own text is shown as it was written.
  const long = 'How '.repeat(30) + 'it ends';
  const target = await ask('/api/notes', 'POST', { title: long });
  const source = await ask('/api/notes', 'POST', { title: 'Source', content: `[[${long}|==a== \\#1]] ==b==` });
  await tell('open-note', { id: source.id });
  await until('the preview', `document.querySelector('#note-preview').textContent.trim() === '==a== #1 b'`);
  await click('#outgoing-links .wikilink:not(.is-unresolved)');
  await until('the linked note', `document.querySelector('#note-title').value === ${JSON.stringify(target.title)}`);

  // Pinning a note makes a new version of it. What is typed at that moment is saved without a question about it.
  await js(`{
    const real = fetch;
    window.fetch = async (path, options) => {
      const answer = await real(path, options);
      if (/"pinned"/.test(options?.body)) await new Promise(done => setTimeout(done, 300));
      return answer;
    };
  }`);
  await click('#note-pin-btn');
  await type('#notepad', 'Typed meanwhile');
  await until('it is saved', `fetch('/api/notes/${target.id}').then(r => r.json()).then(note => note.pinned && note.content === 'Typed meanwhile')`);
  same('one save was not up to date', problems.splice(0).map(text => /409/.test(text)), [true]);
  same('no question', await js(`document.querySelector('#note-conflict-bar').hidden`), true);

  // Without animations the graph stands still at once.
  await js(`document.documentElement.dataset.motion = 'off'`);
  await click('#notes-graph-toggle');
  await until('the graph', `document.querySelector('#graph-count').textContent.startsWith('2 notes')`);
  await sleep(150);
  const picture = () => js(`document.querySelector('#notes-graph-canvas').toDataURL()`);
  const first = await picture();
  await sleep(250);
  same('the graph moves', (await picture()) !== first, false);

  // A weekly task keeps its days when its date moves, and an end "until a date" needs the date.
  const gym = await ask('/api/tasks', 'POST', { content: 'Gym', date: '2026-12-21', recurrence: 'weekly', repeat: { days: ['MO', 'WE', 'FR'] } });
  await open('tasks');
  await tell('open-task-modal', { task: gym });
  await set('#event-date', '2026-12-23');
  await set('#event-repeat-end', 'until');
  await click('#event-form [type="submit"]');
  same('it is not saved without the last day', await js(`document.querySelector('#event-modal').open && document.querySelector('#event-repeat-until').matches(':invalid')`), true);
  await set('#event-repeat-until', '2027-01-31');
  await click('#event-form [type="submit"]');
  await until('the window is closed', `!document.querySelector('dialog[open]')`);
  const saved = await ask(`/api/tasks/${gym.id}`);
  same('the repeat', [saved.date, saved.repeat], ['2026-12-23', { days: ['MO', 'WE', 'FR'], until: '2027-01-31' }]);

  // A snoozed notice comes back with its buttons, unless its habit is done by then.
  const known = () => js(`performance.getEntriesByType('resource').filter(entry => entry.name.includes('/api/reminders')).length`);
  const readAgain = async () => {
    const before = await known();
    await tell('habits-changed');
    await until('the reminders are read', `performance.getEntriesByType('resource').filter(entry => entry.name.includes('/api/reminders')).length > ${before}`);
    await sleep(100);
  };
  const notices = () => js(`[...document.querySelectorAll('.notify-toast')].map(el => el.textContent.replace(/\\s+/g, ' ')).filter(text => /Two things|Read/.test(text)).map(text => /Two things/.test(text) ? (/View/.test(text) ? 'clash with View' : 'clash') : 'habit')`);
  for (const [content, start_time, end_time] of [['Meeting', '15:00', '16:00'], ['Call', '15:30', '16:30']]) {
    await ask('/api/tasks', 'POST', { content, date: '2026-12-21', kind: 'event', all_day: false, start_time, end_time });
  }
  const [habit] = await ask('/api/habits?today=2026-12-21', 'POST', { name: 'Read', at_time: '09:30' });
  await readAgain();
  await later(40);
  await until('both notices', `document.querySelectorAll('.notify-toast').length > 1`);
  same('at first', (await notices()).sort(), ['clash with View', 'habit']);
  await js(`document.querySelectorAll('.notify-toast [data-toast-action]').forEach(el => { if (el.textContent.startsWith('Snooze')) el.click(); })`);
  await js(`document.querySelectorAll('.notify-toast').forEach(el => el.remove())`);
  await ask(`/api/habits/${habit.id}/days/2026-12-21?today=2026-12-21`, 'PUT', { done: true });
  await readAgain();
  await later(60);
  await until('the snoozed notice', `document.querySelector('.notify-toast') !== null`);
  same('after the snooze', await notices(), ['clash with View']);

  // The buttons of a habit stay inside its row.
  await open('habits');
  await until('the habit', `document.querySelector('.habit-actions') !== null`);
  same('the row is wide enough', await js(`(({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth)(document.querySelector('.habit-actions').parentElement)`), true);

  // "Saved." is about the last change: it goes when the next one can't be saved.
  await open('settings');
  const planning = `document.querySelector('[data-account-settings="plan"]')`;
  await until('the settings', `${planning}.elements.session.value === '90'`);
  await set('[data-account-settings="plan"] [name="session"]', '60');
  await until('saved', `${planning}.nextElementSibling.textContent === 'Saved.'`);
  await set('[data-account-settings="plan"] [name="session"]', '5');
  same('5 minutes are too short', await js(`${planning}.nextElementSibling.textContent`), '');

  // The hormone curves peak in the ovulatory phase, also when the period is late. The server has the real date.
  const start = new Date(Date.now() - 39 * 86400000).toLocaleDateString('sv');
  const { summary } = await ask('/api/cycle/period', 'POST', { start, days: 5 });
  await send('Page.reload');
  await open('cycle');
  const peak = await until('the chart', `(() => {
    const lh = window.Chart?.getChart('cycle-hormone-chart')?.data.datasets.find(curve => curve.label === 'LH').data;
    return lh && lh.indexOf(Math.max(...lh)) + 1;
  })()`);
  const [from, to] = summary.phase_ranges.ovulatory;
  same(`the peak on day ${peak} is in ${from}-${to}`, peak >= from && peak <= to, true);

  // What the home page and the analytics say about the cycle follows the log, also when it is cleared.
  const cycleTexts = async (phase, chart) => {
    await open('home');
    await until(`home: ${phase}`, `document.querySelector('#home-cycle-phase').textContent.startsWith('${phase}')`);
    await open('analytics');
    await until(`analytics: ${chart}`, `document.querySelector('#cycle-chart-sub').textContent.startsWith('${chart}')`);
  };
  await cycleTexts('Day 40', 'Last 6 months');
  for (let n = 0; n < 5; n++) await ask(`/api/cycle/day/${new Date(Date.parse(start) + n * 86400000).toISOString().slice(0, 10)}`, 'PUT', {});
  await cycleTexts('Log a period', 'Log your periods');
  await ask('/api/cycle/period', 'POST', { start, days: 5 });
  await cycleTexts('Day 40', 'Last 6 months');

  // Kairos stays open for a week: the report shows the new one.
  await open('analytics');
  await click('[data-analytics-tab="report"]');
  const week = await until('the report', `document.querySelector('#report-range').textContent`);
  await later(7 * 24 * 60);
  await until('the next week', `document.querySelector('#report-range').textContent !== ${JSON.stringify(week)}`);

  // The quick-add box closes a moment after a task was added, but not on the next one that is being typed.
  await send('Page.navigate', { url: `${base}/quick-add` });
  await middle('#quick-input');
  await js(`{ window.putAway = 0; window.pywebview = { api: { close: () => { window.putAway += 1; } } }; }`);
  const add = async () => {
    await click('#quick-form [type="submit"]');
    await until('it is added', `document.querySelector('#quick-preview').textContent.startsWith('Added')`);
  };
  await type('#quick-input', 'Water plants');
  await add();
  await type('#quick-input', 'Feed the cat');
  await sleep(1000);
  same('it stays open', [await js('window.putAway'), await js(`document.querySelector('#quick-input').value`)], [0, 'Feed the cat']);
  await add();
  await until('it closes', 'window.putAway === 1');
"""

END = r"""
  same('no errors on the page', problems, []);
  await send('Browser.close').catch(() => {});
  process.exit(0);
"""


@pytest.fixture
def browser(tmp_path):
    """A hidden browser with an empty profile that reaches this computer only. Gives the port it listens on."""
    program = next((path for path in BROWSERS if path.is_file()), None)
    if not program:
        pytest.skip("Edge or Chrome is not installed")
    profile = tmp_path / "profile"
    process = subprocess.Popen([
        program, "--headless=new", "--remote-debugging-port=0", f"--user-data-dir={profile}", "--window-size=1400,1000", "--no-first-run",
        "--no-default-browser-check", "--disable-background-networking", "--disable-sync", "--disable-extensions",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank",
    ])
    try:
        listening = profile / "DevToolsActivePort"
        end = time.monotonic() + 30
        while not (listening.exists() and listening.read_text().strip()):
            assert process.poll() is None and time.monotonic() < end, "The browser did not start"
            time.sleep(0.05)
        yield listening.read_text().split()[0]
    finally:
        process.kill()
        process.wait(10)


@pytest.mark.parametrize("steps", [MAIN_WAY, WENT_WRONG], ids=["main way", "went wrong before"])
def test_the_page(tmp_path, browser, steps):
    node = shutil.which("node")
    if not node or subprocess.run([node, "-p", "typeof WebSocket"], capture_output=True, text=True).stdout.strip() != "function":
        pytest.skip("node 22 or newer is not installed")
    app = create_app({"TESTING": True, "RATELIMIT_ENABLED": False, "SQLALCHEMY_DATABASE_URI": f"sqlite:///{tmp_path / 'page.db'}",
                      "DB_KEY_FILE": str(tmp_path / ".db.key.dpapi"), "BACKUP_DIR": tmp_path / "copies"})
    server = make_server("127.0.0.1", 0, app, threaded=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        run = subprocess.run([node, "--input-type=module", "-e", HELPERS + steps + END, "--", f"http://127.0.0.1:{server.server_port}", browser],
                             capture_output=True, text=True, encoding="utf-8", timeout=90)
        assert run.returncode == 0, run.stderr
    finally:
        server.shutdown()
        with app.app_context():
            db.engine.dispose()
