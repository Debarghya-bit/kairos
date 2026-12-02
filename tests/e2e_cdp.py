"""End-to-end headless Chrome verification against live Flask server (CDP over stdlib)."""
import base64
import hashlib
import json
import os
import socket
import struct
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

CHROME_PATH = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


class CDPClient:
    def __init__(self, ws_url: str):
        assert ws_url.startswith("ws://")
        rest = ws_url[5:]
        host_port, path = rest.split("/", 1)
        host, port = host_port.split(":")
        self.sock = socket.create_connection((host, int(port)), timeout=15)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            f"GET /{path} HTTP/1.1\r\n"
            f"Host: {host_port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        self.msg_id = 0
        self.events = []

    def _send_frame(self, text: str):
        payload = text.encode("utf-8")
        mask = os.urandom(4)
        header = bytearray([0x81])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def _recv_exact(self, n: int) -> bytes:
        data = bytearray()
        while len(data) < n:
            chunk = self.sock.recv(n - len(data))
            if not chunk:
                raise ConnectionError("WebSocket closed")
            data.extend(chunk)
        return bytes(data)

    def _recv_frame(self) -> str:
        while True:
            b1, b2 = self._recv_exact(2)
            opcode = b1 & 0x0F
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._recv_exact(8))[0]
            if b2 & 0x80:
                mask = self._recv_exact(4)
                raw = self._recv_exact(length)
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(raw))
            else:
                payload = self._recv_exact(length)
            if opcode == 0x8:
                raise ConnectionError("WebSocket closed by peer")
            if opcode == 0x9:
                # pong
                continue
            if opcode == 0x1:
                return payload.decode("utf-8")

    def call(self, method: str, params: dict | None = None):
        self.msg_id += 1
        cid = self.msg_id
        self._send_frame(json.dumps({"id": cid, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(self._recv_frame())
            if msg.get("id") == cid:
                if "error" in msg:
                    raise RuntimeError(f"CDP error {method}: {msg['error']}")
                return msg.get("result", {})
            self.events.append(msg)

    def eval(self, expr: str, await_promise: bool = True):
        res = self.call(
            "Runtime.evaluate",
            {"expression": expr, "awaitPromise": await_promise, "returnByValue": True},
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    def close(self):
        self.sock.close()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def main():
    db_fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(db_fd)
    app = create_app(
        {
            "TESTING": False,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_path}",
            "RATELIMIT_ENABLED": False,
        }
    )
    app_port = free_port()
    server = make_server("127.0.0.1", app_port, app, threaded=True)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    base_url = f"http://127.0.0.1:{app_port}"

    cdp_port = free_port()
    user_dir = tempfile.mkdtemp(prefix="routine_chrome_")
    chrome = subprocess.Popen(
        [
            CHROME_PATH,
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            f"--remote-debugging-port={cdp_port}",
            f"--user-data-dir={user_dir}",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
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
        cdp.call("Network.enable")

        # 1. Login page checks + Appearance persistence
        cdp.call("Page.navigate", {"url": f"{base_url}/login"})
        time.sleep(0.8)
        cdp.eval("document.querySelector('[data-action=\"toggle-appearance\"]').click()")
        cdp.eval("document.querySelector('[data-pref=\"theme\"][data-value=\"graphite\"]').click()")
        cdp.eval("document.querySelector('[data-pref=\"accent\"][data-value=\"teal\"]').click()")
        cdp.eval("document.querySelector('[data-pref=\"motion\"][data-value=\"off\"]').click()")

        cdp.call("Page.reload")
        time.sleep(0.6)
        persisted = cdp.eval("({theme: document.documentElement.dataset.theme, accent: document.documentElement.dataset.accent, motion: document.documentElement.dataset.motion})")
        assert persisted == {"theme": "graphite", "accent": "teal", "motion": "off"}, f"Login prefs mismatch: {persisted}"
        print("1. Login appearance & reload persistence: OK", persisted)

        # Reset motion back to on for animation checks, sign up a user
        cdp.eval("localStorage.setItem('routine.prefs', JSON.stringify({theme:'clay',accent:'tangerine',motion:'on',transparencyEnabled:false,transparency:24,depth:4}))")
        cdp.call("Page.reload")
        time.sleep(0.5)

        cdp.eval("document.querySelector('[data-auth-tab=\"signup\"]').click()")
        cdp.eval("""(() => {
          const f = document.querySelector('#signup-form');
          f.elements.username.value = 'e2e_user';
          f.elements.password.value = 'secure-pass-123';
          f.elements.confirm_password.value = 'secure-pass-123';
          f.submit();
        })()""")
        time.sleep(1.0)
        url_after = cdp.eval("location.pathname")
        assert url_after == "/", f"Expected dashboard '/', got {url_after}"
        print("2. Signup & redirect to dashboard: OK")

        # 3. Calculator engine 27 assertions inside browser V8 ES module!
        calc_res = cdp.eval("""(async () => {
          const { evaluate, evaluateProgrammer, CalcError } = await import('/static/js/calc-engine.js');
          const eq = (expr, exp) => {
            const got = evaluate(expr);
            if (got !== exp) throw new Error(`${expr} => ${got}, expected ${exp}`);
          };
          eq('2+3*4', 14); eq('-2^2', -4); eq('2^3^2', 512); eq('2(3)', 6);
          eq('2pi', 6.28318530718); eq('3sin(30)', 1.5); eq('cos(90)', 0);
          eq('50+10%', 55); eq('200*10%', 20); eq('10 mod 3', 1); eq('5!', 120);
          eq('0.1+0.2', 0.3); eq('asin(1)', 90); eq('ln(e)', 1); eq('log(1000)', 3);
          eq('2^-2', 0.25); eq('4!/2!', 12); eq('root(3, 27)', 3); eq('cbrt(-8)', -2);
          eq('npr(5, 2)', 20); eq('ncr(5, 2)', 10);
          for (const [expr, msg] of [['tan(90)','Undefined'],['1/0','Cannot divide by zero'],['sqrt(-1)','Invalid input'],['(2+3','Missing )']]) {
            let threw = false;
            try { evaluate(expr); } catch (e) { threw = e instanceof CalcError && e.message === msg; }
            if (!threw) throw new Error(`Expected ${msg} for ${expr}`);
          }
          if (evaluateProgrammer('FF AND 0F', 'HEX') !== 15) throw new Error('HEX failed');
          if (evaluateProgrammer('1010 OR 0101', 'BIN') !== 15) throw new Error('BIN failed');
          return '27/27 passed';
        })()""")
        print("3. Calculator engine (browser V8):", calc_res)

        # 4. Notes race test (< 300ms switch + delete active note + no /api/notes/null)
        cdp.eval("""(() => {
          window.__badNoteRequests = [];
          const origFetch = window.fetch;
          window.fetch = function(url, ...rest) {
            if (String(url).includes('/api/notes/null')) window.__badNoteRequests.push(String(url));
            return origFetch.call(this, url, ...rest);
          };
        })()""")
        cdp.eval("document.querySelector('[data-view=\"notes\"]').click()")
        time.sleep(0.3)
        notes_race = cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          document.querySelector('[data-action=\"new-note\"]').click();
          await sleep(300);
          document.querySelector('[data-action=\"new-note\"]').click();
          await sleep(300);
          const ids = [...document.querySelectorAll('#note-list [data-note-id]')].map(b => b.dataset.noteId);
          const idA = ids[1], idB = ids[2];
          document.querySelector(`#note-list [data-note-id="${idA}"]`).click();
          await sleep(250);
          const titleEl = document.querySelector('#note-title');
          const editorEl = document.querySelector('#notepad');
          titleEl.value = 'Note Alpha';
          titleEl.dispatchEvent(new Event('input', { bubbles: true }));
          editorEl.innerHTML = '<p>Alpha body</p>';
          editorEl.dispatchEvent(new Event('input', { bubbles: true }));

          // Switch to Note B within 120ms (< 650ms debounce)
          await sleep(120);
          document.querySelector(`#note-list [data-note-id="${idB}"]`).click();
          await sleep(300);
          const bInitial = editorEl.textContent;
          titleEl.value = 'Note Beta';
          titleEl.dispatchEvent(new Event('input', { bubbles: true }));
          editorEl.innerHTML = '<p>Beta body</p>';
          editorEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(850);

          // Verify both persisted accurately on server
          const resA = await fetch('/api/notes/' + idA).then(r => r.json());
          const resB = await fetch('/api/notes/' + idB).then(r => r.json());

          // Delete open Note B and type -> must not PUT /api/notes/null
          document.querySelector(`[data-delete-note="${idB}"]`).click();
          await sleep(300);
          editorEl.innerHTML = 'after delete';
          editorEl.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(750);

          return {
            bInitial,
            aSaved: resA.content,
            bSaved: resB.content,
            badReqs: window.__badNoteRequests.length,
          };
        })()""")
        assert "Alpha" not in notes_race["bInitial"]
        assert "Alpha body" in notes_race["aSaved"]
        assert "Beta body" in notes_race["bSaved"]
        assert notes_race["badReqs"] == 0
        print("4. Notes race & delete guard:", notes_race)

        # 5. Settings transparency & alpha verification
        cdp.eval("document.querySelector('[data-view=\"settings\"]').click()")
        time.sleep(0.2)
        alpha_check = cdp.eval("""(() => {
          const toggle = document.querySelector('[data-pref=\"transparency-toggle\"]');
          toggle.click();
          const slider = document.querySelector('[data-pref=\"transparency\"]');
          slider.value = '40';
          slider.dispatchEvent(new Event('input', { bubbles: true }));
          const bg = getComputedStyle(document.querySelector('.setting-card')).backgroundColor;
          return { attr: document.documentElement.dataset.transparency, bg };
        })()""")
        assert alpha_check["attr"] == "40"
        print("5. Transparency slider & computed surface:", alpha_check)

        # 6. Clock modal, stopwatch, timer, fullscreen, calculator modal (check no showModal error!)
        clock_calc = cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          document.querySelector('[data-modal=\"clock\"]').click();
          await sleep(100);
          document.querySelector('[data-clock-tab=\"stopwatch\"]').click();
          document.querySelector('#stopwatch-toggle').click();
          await sleep(200);
          document.querySelector('#stopwatch-lap').click();
          const lapText = document.querySelector('#lap-list').textContent;
          document.querySelector('#stopwatch-toggle').click();
          document.querySelector('#stopwatch-reset').click();

          document.querySelector('[data-clock-tab=\"timer\"]').click();
          document.querySelector('[data-timer-preset=\"5\"]').click();
          document.querySelector('#timer-toggle').click();
          await sleep(120);
          document.querySelector('#timer-toggle').click();
          document.querySelector('#timer-reset').click();

          document.querySelector('[data-action=\"fullscreen-clock\"]').click();
          const isFs = document.querySelector('#clock-modal').classList.contains('fullscreen');
          document.querySelector('#clock-modal [data-action=\"close-modal\"]').click();

          document.querySelector('[data-modal=\"calculator\"]').click();
          await sleep(100);
          document.querySelector('[data-calc-mode]').value = 'programmer';
          document.querySelector('[data-calc-mode]').dispatchEvent(new Event('change', { bubbles: true }));
          const progVisible = !document.querySelector('#calc-base-readout').hidden;
          document.querySelector('#calculator-modal [data-action=\"close-modal\"]').click();
          return { hasLap: lapText.includes('Lap 1'), isFs, progVisible };
        })()""")
        assert clock_calc["hasLap"] and clock_calc["isFs"] and clock_calc["progVisible"]
        print("6. Clock, stopwatch, timer, fullscreen & calculator UI:", clock_calc)

        # 6b. Tasks + Analytics animation & chart check
        cdp.eval("document.querySelector('[data-view=\"tasks\"]').click()")
        time.sleep(0.2)
        cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          document.querySelector('#task-input').value = 'Finish report';
          document.querySelector('#task-priority').value = 'High';
          document.querySelector('#task-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await sleep(250);
          document.querySelector('#task-input').value = 'Plan tomorrow';
          document.querySelector('#task-priority').value = 'Low';
          document.querySelector('#task-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await sleep(250);
          document.querySelector('[data-toggle-task]').click();
          await sleep(250);
        })()""")
        cdp.eval("document.querySelector('[data-view=\"analytics\"]').click()")
        time.sleep(1.2)
        analytics_check = cdp.eval("""(() => {
          const canvas = document.querySelector('#analytics-chart');
          const rect = canvas.getBoundingClientRect();
          const eff = document.querySelector('#efficiency-fill').style.transform;
          return {
            width: rect.width,
            height: rect.height,
            total: document.querySelector('#st-total').textContent,
            completed: document.querySelector('#st-completed').textContent,
            pending: document.querySelector('#st-pending').textContent,
            efficiency: document.querySelector('#st-efficiency').textContent,
            eff,
          };
        })()""")
        assert analytics_check["width"] > 0 and analytics_check["height"] > 0
        assert analytics_check["total"] == "2" and analytics_check["completed"] == "1"
        assert analytics_check["efficiency"] == "50.0%"
        print("6b. Tasks & Analytics chart rendered:", analytics_check)

        # 6c. Music modal SVG gramophone & sidebar mini-player check (with mocked search payload)
        music_check = cdp.eval("""(async () => {
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          const origFetch = window.fetch;
          window.fetch = function(url, ...rest) {
            if (String(url).startsWith('/api/music/search')) {
              return Promise.resolve(new Response(JSON.stringify({
                results: [{
                  id: 'dQw4w9WgXcQ',
                  title: 'Test Track',
                  artist: 'Test Artist',
                  album: 'Test Album',
                  duration: '3:32',
                  seconds: 212,
                  thumb: ''
                }]
              }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
            }
            return origFetch.call(this, url, ...rest);
          };
          document.querySelector('[data-modal="music"]').click();
          await sleep(100);
          const q = document.querySelector('#music-query');
          q.value = 'test';
          document.querySelector('[data-music="search"]').click();
          await sleep(200);
          document.querySelector('[data-track="dQw4w9WgXcQ"]').click();
          await sleep(100);
          const hasSvg = !!document.querySelector('#gramophone-host svg.gramophone-svg');
          const miniVisible = !document.querySelector('#sidebar-mini-player').hidden;
          document.querySelector('#music-modal [data-action="close-modal"]').click();
          window.fetch = origFetch;
          return { hasSvg, miniVisible };
        })()""")
        assert music_check["hasSvg"] and music_check["miniVisible"]
        print("6c. Music SVG gramophone & mini-player:", music_check)

        # 7. Responsive overflow check across 360, 768, 1280, 1920 on all views
        overflows = []
        for width, height in [(360, 800), (768, 1024), (1280, 800), (1920, 1080)]:
            cdp.call("Emulation.setDeviceMetricsOverride", {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": width < 768})
            for view in ("home", "notes", "tasks", "analytics", "settings"):
                cdp.eval(f"document.querySelector('[data-view=\"{view}\"]').click()")
                time.sleep(0.15)
                sw, cw = cdp.eval("[document.documentElement.scrollWidth, document.documentElement.clientWidth]")
                if sw > cw:
                    overflows.append((width, view, sw, cw))
        assert not overflows, f"Horizontal overflow detected: {overflows}"
        print("7. Responsive layout check (360/768/1280/1920 x 5 views): 0 horizontal overflows")

        # Check runtime exceptions & console errors/warnings
        local_errors = [
            e for e in cdp.events
            if e.get("method") == "Runtime.exceptionThrown"
        ]
        console_errors = [
            e for e in cdp.events
            if e.get("method") == "Runtime.consoleAPICalled"
            and e.get("params", {}).get("type") in ("error", "warning")
        ]
        assert not local_errors, f"Uncaught JS exceptions: {local_errors}"
        assert not console_errors, f"Console errors/warnings: {console_errors}"
        print("8. Uncaught JS exceptions: 0; Console errors/warnings: 0")

        cdp.close()
    finally:
        chrome.terminate()
        chrome.wait(timeout=5)
        server.shutdown()
        for p in [db_path]:
            try:
                os.remove(p)
            except OSError:
                pass


if __name__ == "__main__":
    main()
