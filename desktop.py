import sys

from windows import site_blocker

if __name__ == "__main__" and sys.argv[1:2] == [site_blocker.GUARD_ARG]:
    # The website blocker's crash helper: runs before the imports below to stay small.
    site_blocker.guard(*sys.argv[2:4])
    raise SystemExit

import argparse
import ctypes
import gc
import logging
import logging.handlers
import os
import socket
import tempfile
import threading
import urllib.request
import webbrowser
from pathlib import Path

from windows.backdrop import BackdropController, DesktopApi
from windows.tray import Companion, bring_to_front

PREFERRED_PORT = 52140
PORT_SCAN_LIMIT = 20
# One person uses the app at a time; 4 worker threads are plenty and use less memory.
SERVER_THREADS = 4
# Kept from before the rename so an old Routine.exe and Kairos.exe never run on the same data at once.
MUTEX_NAME = "Local\\RoutineProductivityAppSingleInstance"
APP_TITLE = "Kairos"
WINDOW_BACKGROUND = "#f5efe6"
# Keep timers (Pomodoro, countdown, reminders) on time while the window is minimised
# or covered: Chromium otherwise throttles background timers to once a minute.
# This env var replaces pywebview's own arguments, so it repeats its overscroll flag.
# The network service runs inside the WebView2 browser process instead of a process
# of its own: the window only ever talks to 127.0.0.1, so it needs no isolation, and
# it saves a process and its memory. (Do not add --in-process-gpu: WebView2 then
# falls back to software drawing, and the glass effects cost far more CPU.)
WEBVIEW2_ARGS = (
    "--disable-features=ElasticOverscroll "
    "--enable-features=NetworkServiceInProcess2 "
    "--disable-background-timer-throttling "
    "--disable-renderer-backgrounding "
    "--disable-backgrounding-occluded-windows"
)


def _ensure_stdio() -> None:
    """Prevent crashes when windowed PyInstaller builds set stdout/stderr to None."""
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")


def _configure_logging(log_file: Path) -> logging.Logger:
    log_file.parent.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=[logging.handlers.RotatingFileHandler(log_file, maxBytes=1_000_000, backupCount=1, encoding="utf-8")],
    )
    return logging.getLogger("kairos.desktop")


def _show_error_box(title: str, message: str) -> None:
    if os.name == "nt":
        ctypes.windll.user32.MessageBoxW(None, message, title, 0x10)
    else:
        print(f"{title}: {message}", file=sys.stderr)


def _acquire_single_instance_mutex():
    """Return mutex handle if this is the primary instance, or None if already running."""
    if os.name != "nt":
        return object()
    # use_last_error: ctypes can overwrite GetLastError() between calls, hiding ERROR_ALREADY_EXISTS.
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = kernel32.CreateMutexW(None, False, MUTEX_NAME)
    if not handle:
        return object()
    if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
        kernel32.CloseHandle(handle)
        return None
    return handle


def _focus_existing_window() -> bool:
    if os.name != "nt":
        return False
    # Other programs' windows can have the same title (a folder called "Kairos"), so check the kind of window too.
    user32 = ctypes.windll.user32
    kind = ctypes.create_unicode_buffer(64)
    hwnd = None
    while hwnd := user32.FindWindowExW(None, hwnd, None, APP_TITLE):
        user32.GetClassNameW(hwnd, kind, 64)
        if kind.value.startswith("WindowsForms10."):
            bring_to_front(hwnd)
            return True
    return False


def _start_server(flask_app, preferred: int = PREFERRED_PORT):
    """Bind Waitress directly on a deterministic localhost port (or fallback)."""
    from waitress import create_server

    for candidate in [*range(preferred, preferred + PORT_SCAN_LIMIT), 0]:
        # Not Waitress's own socket: it asks Windows to share the port, so the Kairos of a second
        # Windows account would open on the first one's port and could show that person's data.
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            listener.bind(("127.0.0.1", candidate))
        except OSError:
            listener.close()
            continue
        return create_server(flask_app, sockets=[listener], threads=SERVER_THREADS)
    raise OSError("Windows has no free port left for Kairos.")


def _resource_path(rel_path: str) -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / rel_path
    return Path(__file__).resolve().parent / rel_path


def _run_browser_fallback(url: str, logger: logging.Logger) -> None:
    """Open the system browser and keep the server alive until the user quits.

    A native message box stands in for a controller window, so the build needs no
    GUI toolkit (Tcl/Tk alone added several MB to every start-up).
    """
    webbrowser.open(url)
    if os.name != "nt":
        logger.info("Running in the browser at %s; press Ctrl+C to quit.", url)
        threading.Event().wait()
        return
    message = (
        f"Kairos is running in your web browser at {url}\n\n"
        "Keep this box open while you use Kairos.\n\n"
        "Yes: open the browser again\nNo: quit Kairos"
    )
    MB_YESNO, MB_ICONINFORMATION, MB_SETFOREGROUND, IDYES = 0x4, 0x40, 0x10000, 6
    while ctypes.windll.user32.MessageBoxW(None, message, APP_TITLE, MB_YESNO | MB_ICONINFORMATION | MB_SETFOREGROUND) == IDYES:
        webbrowser.open(url)


def _preload_window_library() -> None:
    """Load pywebview and .NET (about a second) while the main thread starts the server."""
    try:
        import webview.platforms.winforms  # noqa: F401
    except Exception:
        pass  # _run_webview() meets the same error and reports it


def _run_webview(url: str, storage_dir: Path, icon_path: Path, logger: logging.Logger) -> bool:
    """Launch the native Edge WebView2 window. Returns False if WebView2 cannot start."""
    try:
        import webview
    except Exception:
        logger.exception("pywebview could not be imported.")
        return False

    storage_dir.mkdir(parents=True, exist_ok=True)
    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
    os.environ.setdefault("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", WEBVIEW2_ARGS)

    backdrop = BackdropController(storage_dir.parent / "window.json", WINDOW_BACKGROUND)
    api = DesktopApi(backdrop)
    window = webview.create_window(
        APP_TITLE,
        url,
        width=1280,
        height=840,
        min_size=(900, 620),
        text_select=True,
        zoomable=True,
        background_color=WINDOW_BACKGROUND,
        js_api=api,
    )
    backdrop.attach(window)
    window.events.shown += backdrop.apply_saved
    companion = Companion(window, url, icon_path, storage_dir.parent / "desktop.json")
    api._companion = companion
    window.events.shown += companion.start

    try:
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=str(storage_dir),
            icon=str(icon_path) if icon_path.exists() else None,
        )
        return True
    except Exception:
        logger.exception("Edge WebView2 failed to start; falling back to browser.")
        return False


def _run_smoke_test(url: str) -> int:
    with urllib.request.urlopen(f"{url}/login", timeout=5) as resp:
        body = resp.read().decode("utf-8", errors="replace")
        if resp.status != 200 or "Kairos" not in body:
            return 1
    return 0


def main(argv=None) -> int:
    _ensure_stdio()
    parser = argparse.ArgumentParser(description="Launch the Kairos desktop application.")
    parser.add_argument("--browser", action="store_true", help="Open in default web browser instead of app window.")
    parser.add_argument("--smoke-test", action="store_true", help="Start server, verify /login returns 200, and exit.")
    args = parser.parse_args(argv)

    os.environ["KAIROS_DESKTOP"] = "1"
    os.environ.setdefault("FLASK_ENV", "production")
    os.environ.setdefault("FLASK_DEBUG", "0")

    if args.smoke_test and "KAIROS_DATA_DIR" not in os.environ:  # never on someone's real data: a start signs them out
        os.environ["KAIROS_DATA_DIR"] = tempfile.mkdtemp(prefix="kairos-smoke-")
    mutex = None
    if not args.smoke_test:
        mutex = _acquire_single_instance_mutex()
        if mutex is None:
            if not _focus_existing_window():
                webbrowser.open(f"http://127.0.0.1:{PREFERRED_PORT}")
            return 0

    if os.name == "nt" and not (args.smoke_test or args.browser):
        threading.Thread(target=_preload_window_library, name="kairos-window-preload", daemon=True).start()

    # Imported here, not at the top: a second launch only has to focus the open window,
    # and the first one loads these while the window library loads.
    from app import create_app, default_data_dir
    from app.extensions import db

    data_dir = default_data_dir()
    log_file = data_dir / "kairos.log"
    logger = _configure_logging(log_file)

    flask_app = None
    server = None
    try:
        flask_app = create_app()
        server = _start_server(flask_app, 0 if args.smoke_test else PREFERRED_PORT)
        # Everything imported so far lives until exit: move it out of the garbage
        # collector's reach so later collections only scan objects made at run time.
        gc.collect()
        gc.freeze()
        actual_port = int(server.effective_port)
        url = f"http://127.0.0.1:{actual_port}"

        server_thread = threading.Thread(target=server.run, name="kairos-wsgi", daemon=True)
        server_thread.start()
        logger.info("Started Kairos server at %s (data dir: %s)", url, data_dir)

        if args.smoke_test:
            return _run_smoke_test(url)

        if args.browser:
            _run_browser_fallback(url, logger)
        else:
            icon_path = _resource_path("build_assets/kairos.ico")
            # The window ends with this process, and with it the session. A browser has no such end.
            flask_app.config["SESSION_LIMITS"] = False
            if not _run_webview(url, data_dir / "webview", icon_path, logger):
                flask_app.config["SESSION_LIMITS"] = True
                _run_browser_fallback(url, logger)
        return 0
    except Exception as exc:
        logger.exception("Fatal error starting Kairos")
        if not args.smoke_test:
            _show_error_box(
                "Kairos failed to start",
                f"{exc}\n\nDetails have been written to:\n{log_file}",
            )
        return 1
    finally:
        if server is not None:
            try:
                server.close()
            except Exception:
                pass
        if flask_app is not None:
            try:
                with flask_app.app_context():
                    db.engine.dispose()
            except Exception:
                pass
        if mutex is not None and os.name == "nt" and isinstance(mutex, int):
            try:
                ctypes.windll.kernel32.CloseHandle(mutex)
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
