"""The way through the real page that everything depends on, with a real mouse and keyboard in a hidden Edge or Chrome window.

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

DRIVER = r"""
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
  /** The middle of an element that can really be clicked: visible, enabled, nothing in front of it, and no longer moving. */
  const middle = async selector => {
    for (let before = {}; ; await sleep(60)) {
      const now = await until(`${selector} can be clicked`, `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (document.readyState !== 'complete' || !el || el.disabled) return null;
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

  // Make an account, sign out, sign in.
  await send('Page.navigate', { url: `${base}/login?mode=signup` });
  await type('#signup-form [name="username"]', 'walker');
  await type('#signup-form [name="password"]', 'only-for-this-test');
  await type('#signup-form [name="confirm_password"]', 'only-for-this-test');
  await click('#signup-form .gender-option:last-child');
  await click('#signup-form [type="submit"]');
  await click('.sidebar-logout-btn');
  await click('.account-tile');
  await type('#unlock-password', 'only-for-this-test');
  await click('#unlock-form [type="submit"]');

  // Every page opens.
  for (const view of ['notes', 'projects', 'habits', 'analytics', 'settings', 'home', 'tasks']) {
    await click(`#app-sidebar [data-view="${view}"]:not(.mobile-only-nav)`);
    await until(`${view} is open`, `document.querySelector('.view.is-active')?.id === 'view-${view}'`);
  }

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


def test_the_main_way_through_the_page(tmp_path, browser):
    node = shutil.which("node")
    if not node or subprocess.run([node, "-p", "typeof WebSocket"], capture_output=True, text=True).stdout.strip() != "function":
        pytest.skip("node 22 or newer is not installed")
    app = create_app({"TESTING": True, "RATELIMIT_ENABLED": False, "SQLALCHEMY_DATABASE_URI": f"sqlite:///{tmp_path / 'page.db'}",
                      "DB_KEY_FILE": str(tmp_path / ".db.key.dpapi"), "BACKUP_DIR": tmp_path / "copies"})
    server = make_server("127.0.0.1", 0, app, threaded=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        run = subprocess.run([node, "--input-type=module", "-e", DRIVER, "--", f"http://127.0.0.1:{server.server_port}", browser],
                             capture_output=True, text=True, encoding="utf-8", timeout=90)
        assert run.returncode == 0, run.stderr
    finally:
        server.shutdown()
        with app.app_context():
            db.engine.dispose()
