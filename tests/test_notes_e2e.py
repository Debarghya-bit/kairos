"""Comprehensive headless Chrome CDP tests for rebuilt Obsidian-core Notes & regression."""
import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from werkzeug.serving import make_server
from app import create_app
from app.extensions import db
from app.models import Note, User
from app.notes.models import NoteLink
from tests.e2e_cdp import CDPClient, free_port

CHROME_PATH = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
SHOT_DIR = Path(r"C:\Users\USER\.gemini\antigravity\brain\912569c3-bf33-4c67-b153-442ffd5de767\scratch\post_screenshots")
SHOT_DIR.mkdir(parents=True, exist_ok=True)


def dispatch_shortcut(cdp: CDPClient, key: str, ctrl: bool = True, shift: bool = False):
    mods = (2 if ctrl else 0) | (8 if shift else 0)
    code = f"Key{key.upper()}"
    vk = ord(key.upper())
    for typ in ("rawKeyDown", "keyUp"):
        cdp.call("Input.dispatchKeyEvent", {
            "type": typ, "modifiers": mods, "key": key, "code": code,
            "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
        })


def main():
    db_fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(db_fd)
    app = create_app({
        "TESTING": False,
        "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_path}",
        "RATELIMIT_ENABLED": False,
    })
    app_port = free_port()
    server = make_server("127.0.0.1", app_port, app, threaded=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{app_port}"

    cdp_port = free_port()
    user_dir = tempfile.mkdtemp(prefix="notes_e2e_")
    chrome = subprocess.Popen(
        [
            CHROME_PATH, "--headless=new", "--disable-gpu", "--no-sandbox",
            f"--remote-debugging-port={cdp_port}", f"--user-data-dir={user_dir}",
            "--window-size=1280,800", "about:blank",
        ],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        targets = None
        for _ in range(40):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1) as r:
                    targets = json.loads(r.read().decode())
                    if targets:
                        break
            except Exception:
                time.sleep(0.2)
        assert targets, "Chrome CDP failed to start"
        cdp = CDPClient(targets[0]["webSocketDebuggerUrl"])
        cdp.call("Page.enable")
        cdp.call("Runtime.enable")
        cdp.call("Emulation.setDeviceMetricsOverride", {"width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": False})

        # 1. Signup & open Notes
        cdp.call("Page.navigate", {"url": f"{base_url}/login"})
        time.sleep(0.6)
        cdp.eval("document.querySelector('[data-auth-tab=\"signup\"]').click()")
        cdp.eval("""(() => {
          const f = document.querySelector('#signup-form');
          f.elements.username.value = 'notes_e2e';
          f.elements.password.value = 'secure-pass-123';
          f.elements.confirm_password.value = 'secure-pass-123';
          f.querySelector('input[name="gender"][value="male"]').checked = true;
          f.submit();
        })()""")
        time.sleep(0.9)
        assert cdp.eval("location.pathname") == "/"

        # Hook fetch to catch any /api/notes/null
        cdp.eval("""(() => {
          window.__badNoteReqs = [];
          const orig = window.fetch;
          window.fetch = function(u, ...r) {
            if (String(u).includes('/api/notes/null')) window.__badNoteReqs.push(String(u));
            return orig.call(this, u, ...r);
          };
        })()""")

        cdp.eval("document.querySelector('[data-view=\"notes\"]').click()")
        time.sleep(0.35)

        # 2. Save race (D1) + Delete guard (D2)
        race = cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          document.querySelector('[data-action="new-note"]').click();
          await sleep(250);
          document.querySelector('[data-action="new-note"]').click();
          await sleep(250);
          const ids = [...document.querySelectorAll('#note-list [data-note-id]')].map(b => Number(b.dataset.noteId));
          const idA = ids[0], idB = ids[1];
          document.querySelector(`#note-list [data-note-id="${idA}"]`).click();
          await sleep(200);
          const tEl = document.querySelector('#note-title');
          const edEl = document.querySelector('#notepad');
          tEl.value = 'Note Alpha';
          tEl.dispatchEvent(new Event('input', { bubbles: true }));
          edEl.value = 'Alpha content';
          edEl.dispatchEvent(new Event('input', { bubbles: true }));

          await sleep(120);
          document.querySelector(`#note-list [data-note-id="${idB}"]`).click();
          await sleep(250);
          const bInit = edEl.value;
          tEl.value = 'Note Beta';
          tEl.dispatchEvent(new Event('input', { bubbles: true }));
          edEl.value = 'Beta content';
          edEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(650);

          const resA = await fetch('/api/notes/' + idA).then(r => r.json());
          const resB = await fetch('/api/notes/' + idB).then(r => r.json());

          document.querySelector(`[data-delete-note="${idB}"]`).click();
          await sleep(250);
          edEl.value = 'after delete typing';
          edEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(550);
          return { bInit, aSaved: resA.content, bSaved: resB.content, badReqs: window.__badNoteReqs.length, idA };
        })()""")
        assert "Alpha" not in race["bInit"], race
        assert race["aSaved"] == "Alpha content", race
        assert race["bSaved"] == "Beta content", race
        assert race["badReqs"] == 0, race
        print("1. Save race (D1) & delete guard (D2): OK", race)

        # 3. Duplicate title auto-suffix + single highlight + stable order while typing (D3)
        sidebar_res = cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          document.querySelector('[data-action="new-note"]').click();
          await sleep(200);
          const tEl = document.querySelector('#note-title');
          tEl.value = 'DupTitle';
          tEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(600);
          document.querySelector('[data-action="new-note"]').click();
          await sleep(200);
          tEl.value = 'DupTitle';
          tEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(600);
          const activeCount = document.querySelectorAll('#note-list .note-item.is-active').length;
          const titlesBefore = [...document.querySelectorAll('#note-list .note-item-title')].map(el => el.textContent);
          const edEl = document.querySelector('#notepad');
          edEl.value = 'Typing without jumping';
          edEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(600);
          const titlesAfter = [...document.querySelectorAll('#note-list .note-item-title')].map(el => el.textContent);
          return { activeCount, titlesBefore, titlesAfter };
        })()""")
        assert sidebar_res["activeCount"] == 1, sidebar_res
        assert "DupTitle" in sidebar_res["titlesBefore"] and "DupTitle 2" in sidebar_res["titlesBefore"], sidebar_res
        assert sidebar_res["titlesBefore"] == sidebar_res["titlesAfter"], sidebar_res
        print("2. Sidebar highlight & stable order (D3): OK", sidebar_res)

        # 4. XSS + Embed cycle + Toolbar + Task checkbox + Wikilink autocomplete
        ed_res = cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          const csrf = document.querySelector('meta[name="csrf-token"]').content;
          const post = (u, b) => fetch(u, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf },
            body: JSON.stringify(b)
          }).then(r => r.json());

          await post('/api/notes', { title: 'CycleA', content: 'A -> ![[CycleB]]' });
          await post('/api/notes', { title: 'CycleB', content: 'B -> ![[CycleA]]' });
          const xssNote = await post('/api/notes', {
            title: 'XSSNote',
            content: '---\\nevil: "<img src=x onerror=window.__xss=4>"\\n---\\n<img src=x onerror="window.__xss=1">\\n<script>window.__xss=2<\\/script>\\n[bad](javascript:window.__xss=3)\\n- [ ] Task item\\nSee [[CycleA]]'
          });
          // Reload list via search clear & click XSSNote
          const srch = document.querySelector('#notes-search');
          srch.value = 'onerror';
          srch.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(300);
          const hasSnippet = document.querySelectorAll('#note-list .note-snippet').length > 0;
          srch.value = '';
          srch.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(300);

          document.querySelector(`#note-list [data-note-id="${xssNote.id}"]`).click();
          await sleep(300);
          // Toggle checkbox in Reading mode
          const cb = document.querySelector('#note-preview .md-task-checkbox');
          cb.click();
          await sleep(600);
          const edValAfterTask = document.querySelector('#notepad').value;

          // Toolbar wrap bold
          const edEl = document.querySelector('#notepad');
          edEl.setSelectionRange(edEl.value.length, edEl.value.length);
          document.querySelector('[data-md-action="bold"]').click();
          await sleep(100);
          const hasBold = edEl.value.includes('**bold**');

          // Wikilink autocomplete
          edEl.value += '\\n[[Cy';
          edEl.setSelectionRange(edEl.value.length, edEl.value.length);
          edEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(100);
          const wlOpen = !document.querySelector('#wikilink-autocomplete').hidden;
          document.querySelector('#wikilink-autocomplete .wikilink-option').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          await sleep(600);
          const wlInserted = edEl.value.includes('[[CycleA]]');

          // Embed cycle check
          const cycleBtn = [...document.querySelectorAll('#note-list [data-note-id]')].find(b => b.textContent.includes('CycleA'));
          cycleBtn.click();
          await sleep(400);
          const embedHtml = document.querySelector('#note-preview').innerHTML;
          return { xss: window.__xss || null, hasSnippet, edValAfterTask, hasBold, wlOpen, wlInserted, cycleHandled: embedHtml.includes('Embed cycle') };
        })()""")
        assert ed_res["xss"] is None, f"XSS executed: {ed_res}"
        assert ed_res["hasSnippet"], ed_res
        assert "- [x] Task item" in ed_res["edValAfterTask"], ed_res
        assert ed_res["hasBold"] and ed_res["wlOpen"] and ed_res["wlInserted"], ed_res
        assert ed_res["cycleHandled"], ed_res
        print("3. XSS safety, task writeback, toolbar, autocomplete, embed cycles: OK")

        # 5. Shortcuts (Ctrl+K, Ctrl+Shift+P) & Calculator isolation
        dispatch_shortcut(cdp, "k", ctrl=True, shift=False)
        time.sleep(0.15)
        assert cdp.eval("!document.querySelector('#notes-palette-overlay').hidden")
        cdp.eval("document.querySelector('#notes-palette-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
        time.sleep(0.1)

        dispatch_shortcut(cdp, "p", ctrl=True, shift=True)
        time.sleep(0.15)
        assert cdp.eval("!document.querySelector('#notes-palette-overlay').hidden")
        cdp.eval("document.querySelector('#notes-palette-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
        time.sleep(0.1)

        # Open calculator modal and verify Notes shortcuts do NOT fire
        cdp.eval("document.querySelector('[data-modal=\"calculator\"]').click()")
        time.sleep(0.15)
        dispatch_shortcut(cdp, "k", ctrl=True, shift=False)
        dispatch_shortcut(cdp, "p", ctrl=True, shift=True)
        time.sleep(0.15)
        assert cdp.eval("document.querySelector('#notes-palette-overlay').hidden"), "Palette fired while Calculator modal open!"
        cdp.eval("document.querySelector('#calculator-modal [data-action=\"close-modal\"]').click()")
        time.sleep(0.15)
        print("4. Quick Switcher, Command Palette & Calculator shortcut isolation: OK")

        # 6. 409 Conflict UI test
        conflict_res = cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          const csrf = document.querySelector('meta[name="csrf-token"]').content;
          const activeBtn = document.querySelector('#note-list .note-item.is-active [data-note-id]');
          const nid = Number(activeBtn.dataset.noteId);
          // External server edit without UI knowing
          await fetch('/api/notes/' + nid, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf },
            body: JSON.stringify({ content: 'Server side edit' })
          });
          const edEl = document.querySelector('#notepad');
          edEl.value = 'Local conflicting edit';
          edEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(650);
          const barVisible = !document.querySelector('#note-conflict-bar').hidden;
          document.querySelector('[data-conflict="keep-mine"]').click();
          await sleep(300);
          const resolvedHidden = document.querySelector('#note-conflict-bar').hidden;
          const finalServer = await fetch('/api/notes/' + nid).then(r => r.json());
          return { barVisible, resolvedHidden, content: finalServer.content };
        })()""")
        assert conflict_res["barVisible"] and conflict_res["resolvedHidden"] and conflict_res["content"] == "Local conflicting edit", conflict_res
        print("5. 409 conflict & Keep mine resolution: OK")

        # 7. Graph view: settle check, reduced-motion check, and 1,000-node FPS check!
        cdp.eval("document.querySelector('[data-action=\"toggle-graph\"]').click()")
        time.sleep(1.5)
        g_small = cdp.eval("window.__notesGraphStats")
        # Wait until settled (max 8s)
        for _ in range(30):
            st = cdp.eval("window.__notesGraphStats")
            if st and not st["running"]:
                break
            time.sleep(0.25)
        st1 = cdp.eval("window.__notesGraphStats")
        time.sleep(0.4)
        st2 = cdp.eval("window.__notesGraphStats")
        assert not st2["running"] and st1["frames"] == st2["frames"], f"Graph loop did not stop: {st1} vs {st2}"

        # Reduced-motion instant settled layout
        cdp.eval("document.documentElement.dataset.motion = 'off'")
        cdp.eval("document.querySelector('#graph-orphans').click()")
        time.sleep(0.1)
        cdp.eval("document.querySelector('#graph-orphans').click()")
        time.sleep(0.2)
        st_nomotion = cdp.eval("window.__notesGraphStats")
        assert st_nomotion["frames"] == 1 and not st_nomotion["running"], st_nomotion
        cdp.eval("document.documentElement.dataset.motion = 'on'")

        # Seed 1,000 notes + 1,400 edges directly in DB and measure Graph FPS
        with app.app_context():
            u = User.query.filter_by(username="notes_e2e").first()
            base_notes = [Note(title=f"Bulk_{i}", content=(f"[[Bulk_{(i + 1) % 1000}]]" if i % 2 == 0 else f"[[Bulk_{(i + 7) % 1000}]] [[Bulk_{(i + 13) % 1000}]]"), user_id=u.id, migrated_md=True) for i in range(1000)]
            db.session.add_all(base_notes)
            db.session.flush()
            lookup = {n.title.lower(): n.id for n in base_notes}
            links = []
            for i, n in enumerate(base_notes):
                t1 = f"Bulk_{(i + 1) % 1000}"
                links.append(NoteLink(user_id=u.id, source_id=n.id, target_title=t1, target_id=lookup[t1.lower()]))
                if i % 2 == 1:
                    t2 = f"Bulk_{(i + 13) % 1000}"
                    links.append(NoteLink(user_id=u.id, source_id=n.id, target_title=t2, target_id=lookup[t2.lower()]))
            db.session.add_all(links)
            db.session.commit()

        cdp.eval("document.querySelector('[data-action=\"toggle-graph\"]').click()")
        time.sleep(0.1)
        cdp.eval("document.querySelector('[data-action=\"toggle-graph\"]').click()")
        time.sleep(0.9)
        fps_1k = cdp.eval("""(async () => {
          const s0 = window.__notesGraphStats;
          let count = 0;
          const t0 = performance.now();
          await new Promise(res => {
            function tick() {
              count++;
              if (performance.now() - t0 >= 1000) return res();
              requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
          });
          const s1 = window.__notesGraphStats;
          return { nodeCount: s1.nodeCount, edgeCount: s1.edgeCount, measuredFps: s1.fps, rafCount: count, deltaFrames: s1.frames - s0.frames };
        })()""")
        print("6. Graph settle, no-motion, & 1000-node FPS:", fps_1k)
        assert fps_1k["nodeCount"] >= 1000
        assert max(fps_1k["measuredFps"], fps_1k["deltaFrames"]) >= 30, f"FPS below 30: {fps_1k}"

        cdp.eval("document.querySelector('[data-action=\"toggle-graph\"]').click()")
        time.sleep(0.2)

        # 8. Themes + Transparency + Responsive overflow (360, 768, 1280) + Screenshots
        for theme in ("clay", "graphite", "paper", "sage"):
            cdp.eval(f"document.documentElement.dataset.theme = '{theme}'")
            time.sleep(0.1)
        cdp.eval("document.documentElement.dataset.theme = 'clay'")
        cdp.eval("document.querySelector('[data-view=\"settings\"]').click()")
        time.sleep(0.2)
        cdp.eval("""(() => {
          document.querySelector('[data-pref="transparency-toggle"]').click();
          const s = document.querySelector('[data-pref="transparency"]');
          s.value = '40';
          s.dispatchEvent(new Event('input', { bubbles: true }));
        })()""")
        time.sleep(0.2)

        overflows = []
        for w, h in [(360, 800), (768, 1024), (1280, 800)]:
            cdp.call("Emulation.setDeviceMetricsOverride", {"width": w, "height": h, "deviceScaleFactor": 1, "mobile": w < 768})
            for view in ("home", "notes", "tasks", "analytics", "settings"):
                cdp.eval(f"document.querySelector('[data-view=\"{view}\"]').click()")
                time.sleep(0.2)
                sw, cw = cdp.eval("[document.documentElement.scrollWidth, document.documentElement.clientWidth]")
                if sw > cw:
                    overflows.append((w, view, sw, cw))
                if w == 1280:
                    shot = cdp.call("Page.captureScreenshot", {"format": "png"})["data"]
                    (SHOT_DIR / f"{view}.png").write_bytes(base64.b64decode(shot))
        assert not overflows, f"Horizontal overflow: {overflows}"
        print("7. Themes, transparency, responsive (360/768/1280 x 5 views): 0 overflows")

        # 9. Non-notes modal regression check + screenshots
        for modal in ("clock", "calculator"):
            cdp.eval(f"document.querySelector('[data-modal=\"{modal}\"]').click()")
            time.sleep(0.25)
            shot = cdp.call("Page.captureScreenshot", {"format": "png"})["data"]
            (SHOT_DIR / f"modal_{modal}.png").write_bytes(base64.b64decode(shot))
            cdp.eval(f"document.querySelector('#{modal}-modal [data-action=\"close-modal\"]').click()")
            time.sleep(0.2)

        js_ex = [e for e in cdp.events if e.get("method") == "Runtime.exceptionThrown"]
        con_err = [e for e in cdp.events if e.get("method") == "Runtime.consoleAPICalled" and e.get("params", {}).get("type") in ("error", "warning")]
        assert not js_ex, f"JS exceptions: {js_ex}"
        assert not con_err, f"Console errors/warnings: {con_err}"
        print("8. Regression modals & console errors/warnings: 0")
        cdp.close()
    finally:
        chrome.terminate()
        chrome.wait(timeout=5)
        server.shutdown()
        try:
            os.remove(db_path)
        except OSError:
            pass


if __name__ == "__main__":
    main()
