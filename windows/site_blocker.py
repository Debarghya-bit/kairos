"""Website blocking through the signed-in user's Windows proxy setting.

While blocking is on, "Use setup script" points at a rule file served from here, and
the rule sends listed sites to this same listener, which refuses them. If Kairos dies,
nothing answers and browsers fall through to DIRECT, so a block cannot outlive the app.
Standard library only: the crash helper runs this module without loading the rest of Kairos.
"""

import atexit
import ctypes
import http.client
import json
import math
import os
import secrets
import socketserver
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlsplit

GUARD_ARG = "--block-guard"
# WinINet flags: a fixed proxy, and "Use setup script".
FLAG_PROXY, FLAG_SCRIPT = 0x2, 0x4

_RULE = """var blocked = %s;
function FindProxyForURL(url, host) {
  var name = host.toLowerCase().replace(/\\.$/, "");
  while (name) {
    if (blocked.indexOf(name) !== -1) return "PROXY 127.0.0.1:%d; DIRECT";
    var dot = name.indexOf(".");
    name = dot === -1 ? "" : name.slice(dot + 1);
  }
  return "DIRECT";
}
"""

_lock = threading.RLock()
_session = None
_paused = None  # what start() needs to carry on with a paused block


class BlockerError(Exception):
    """A reason blocking cannot start, worded for the user."""


# --- Windows proxy setting (documented WinINet API; no admin rights needed) ---


class _Value(ctypes.Union):
    _fields_ = [("number", ctypes.c_uint32), ("text", ctypes.c_void_p), ("filetime", ctypes.c_uint64)]


class _Option(ctypes.Structure):
    _fields_ = [("option", ctypes.c_uint32), ("value", _Value)]


class _OptionList(ctypes.Structure):
    _fields_ = [
        ("size", ctypes.c_uint32),
        ("connection", ctypes.c_void_p),
        ("count", ctypes.c_uint32),
        ("error", ctypes.c_uint32),
        ("options", ctypes.POINTER(_Option)),
    ]


_PER_CONNECTION, _SETTINGS_CHANGED, _REFRESH = 75, 39, 37
_FLAGS, _SCRIPT_URL, _FLAGS_UI = 1, 4, 10


def _option_list(options):
    return _OptionList(ctypes.sizeof(_OptionList), None, len(options), 0, options)


def read_proxy():
    """(flags, setup script address) of the current user's connection."""
    wininet = ctypes.WinDLL("wininet", use_last_error=True)
    options = (_Option * 2)(_Option(_FLAGS_UI), _Option(_SCRIPT_URL))
    request = _option_list(options)
    size = ctypes.c_uint32(ctypes.sizeof(request))
    if not wininet.InternetQueryOptionW(None, _PER_CONNECTION, ctypes.byref(request), ctypes.byref(size)):
        raise ctypes.WinError(ctypes.get_last_error())
    address = options[1].value.text
    url = ctypes.wstring_at(address) if address else ""
    if address:
        ctypes.windll.kernel32.GlobalFree(ctypes.c_void_p(address))
    return options[0].value.number, url


def write_proxy(flags, url):
    wininet = ctypes.WinDLL("wininet", use_last_error=True)
    text = ctypes.create_unicode_buffer(url)
    options = (_Option * 2)(
        _Option(_FLAGS, _Value(number=flags)),
        _Option(_SCRIPT_URL, _Value(text=ctypes.addressof(text) if url else None)),
    )
    request = _option_list(options)
    if not wininet.InternetSetOptionW(None, _PER_CONNECTION, ctypes.byref(request), ctypes.sizeof(request)):
        raise ctypes.WinError(ctypes.get_last_error())
    # Running browsers pick the change up from these two notifications.
    wininet.InternetSetOptionW(None, _SETTINGS_CHANGED, None, 0)
    wininet.InternetSetOptionW(None, _REFRESH, None, 0)


def restore(restore_file):
    """Put back the setting saved in restore_file, unless the user has since changed it themselves."""
    try:
        saved = json.loads(Path(restore_file).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if read_proxy()[1] == saved["rule_url"]:
        write_proxy(saved["flags"], saved["url"])
    Path(restore_file).unlink(missing_ok=True)


# --- Listener that serves the rule file and refuses blocked sites ---


class _Handler(BaseHTTPRequestHandler):
    timeout = 10

    def do_GET(self):
        if self.path != self.server.rule_path:
            self.send_error(403, "Blocked by Kairos")
            return
        body = self.server.rule.encode("ascii")
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ns-proxy-autoconfig")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_CONNECT(self):
        self.send_error(403, "Blocked by Kairos")

    do_HEAD = do_POST = do_PUT = do_DELETE = do_OPTIONS = do_PATCH = do_CONNECT

    def log_message(self, *args):
        pass  # never write the user's browsing to a log


class _Session(socketserver.ThreadingTCPServer):
    daemon_threads = True
    # A full queue refuses connections, which browsers take as "Kairos is gone" and go DIRECT
    # for minutes. The default of 5 overflowed as soon as one busy page was blocked.
    request_queue_size = 128

    def __init__(self, sites, minutes, restore_file, total=None):
        super().__init__(("127.0.0.1", 0), _Handler)
        self.sites = sites
        self.total = total or (minutes * 60 if minutes else None)  # seconds, for the progress bar
        port = self.server_address[1]
        self.rule = _RULE % (json.dumps(sites), port)
        self.rule_path = f"/{secrets.token_urlsafe(16)}.pac"
        self.rule_url = f"http://127.0.0.1:{port}{self.rule_path}"
        self.ends_at = time.time() + minutes * 60 if minutes else math.inf
        self.restore_file = Path(restore_file)
        self.ended = threading.Event()

    def handle_error(self, request, client_address):
        pass  # browsers drop connections all the time


def start(sites, minutes, restore_file, total=None):
    """Block sites (and their subdomains) for some minutes, or until stop() when minutes is None."""
    global _session
    if os.name != "nt":
        raise BlockerError("Website blocking is only available on Windows.")
    with _lock:
        stop()
        restore(restore_file)
        flags, url = read_proxy()
        if flags & (FLAG_PROXY | FLAG_SCRIPT):
            raise BlockerError(
                "Windows is already using a proxy or setup script, perhaps from a VPN or your workplace. "
                "Kairos left it alone, so blocking is off."
            )
        session = _Session(sites, minutes, restore_file, total)
        threading.Thread(target=session.serve_forever, name="kairos-blocker", daemon=True).start()
        _session = session
        try:
            # Saved before the change, so a crash at any later point can be undone.
            saved = {"flags": flags, "url": url, "rule_url": session.rule_url}
            with session.restore_file.open("w", encoding="utf-8") as fh:
                json.dump(saved, fh)
                fh.flush()
                os.fsync(fh.fileno())
            write_proxy(flags | FLAG_SCRIPT, session.rule_url)
            _start_guard(session.restore_file)
        except OSError:
            stop()
            raise
        threading.Thread(target=_watch, args=(session,), name="kairos-blocker-timer", daemon=True).start()


def pause():
    """Open the sites again but keep the rest of the time. Windows gets its own setting back meanwhile."""
    global _paused
    with _lock:
        if not status()["active"]:
            return
        session, left = _session, _session.ends_at - time.time()
        stop()
        _paused = {"sites": session.sites, "minutes": None if math.isinf(left) else max(left, 1) / 60,
                   "restore_file": session.restore_file, "total": session.total}


def resume():
    global _paused
    with _lock:
        held = _paused
        if held is None:
            return
        try:
            start(**held)
        except (BlockerError, OSError):
            _paused = held  # still there to try again
            raise


def stop():
    global _session, _paused
    with _lock:
        _paused = None
        session, _session = _session, None
        if session is None:
            return
        # Refusing stops first: even if restoring fails, no site stays blocked.
        session.shutdown()
        session.server_close()
        session.ended.set()
        restore(session.restore_file)


def status():
    """Current state; ends the block if its time is up or the user switched the setting off in Windows."""
    with _lock:
        if _session is not None:
            flags, url = read_proxy()
            if time.time() >= _session.ends_at or url != _session.rule_url or not flags & FLAG_SCRIPT:
                stop()
        if _paused is not None:
            left, total = (_paused["minutes"] or math.inf) * 60, _paused["total"]
        elif _session is not None:
            left, total = _session.ends_at - time.time(), _session.total
        else:
            return {"active": False, "paused": False, "remaining": None, "total": None}
        return {"active": _session is not None, "paused": _paused is not None,
                "remaining": None if math.isinf(left) else max(0, math.ceil(left)), "total": total}


def _watch(session):
    # Short waits against the wall clock: one long wait would not count time spent asleep.
    while not session.ended.wait(min(30, max(0.1, session.ends_at - time.time()))):
        with _lock:
            if _session is session:
                status()


atexit.register(stop)


# --- Crash helper: a separate process that outlives Kairos just long enough to clean up ---


def _start_guard(restore_file):
    command = [sys.executable] if getattr(sys, "frozen", False) else [sys.executable, str(Path(__file__).resolve())]
    # The reset makes the packaged app start its helper as a fresh instance, not as part of Kairos.
    env = {**os.environ, "PYINSTALLER_RESET_ENVIRONMENT": "1"}
    subprocess.Popen(
        [*command, GUARD_ARG, str(os.getpid()), str(restore_file)],
        env=env, creationflags=subprocess.CREATE_NO_WINDOW, close_fds=True,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def _answers(rule_url):
    parts = urlsplit(rule_url)
    connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=5)
    try:
        connection.request("GET", parts.path)
        return connection.getresponse().status == 200
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def guard(pid, restore_file):
    """Wait for Kairos to stop blocking; if it dies or hangs first, restore the setting for it."""
    try:
        rule_url = json.loads(Path(restore_file).read_text(encoding="utf-8"))["rule_url"]
    except (OSError, ValueError):
        return  # already stopped
    kernel32 = ctypes.WinDLL("kernel32")
    kernel32.OpenProcess.restype = ctypes.c_void_p
    process = kernel32.OpenProcess(0x00100000, False, int(pid))  # SYNCHRONIZE
    misses = 0
    while process and misses < 2 and kernel32.WaitForSingleObject(ctypes.c_void_p(process), 2000) != 0:
        if read_proxy()[1] != rule_url:
            return
        misses = 0 if _answers(rule_url) else misses + 1
    restore(restore_file)


if __name__ == "__main__" and sys.argv[1:2] == [GUARD_ARG]:
    guard(*sys.argv[2:4])
