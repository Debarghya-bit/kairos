"""Desktop entrypoint for Kairos (Waitress + Edge WebView2 / browser fallback)."""

import argparse
import ctypes
import logging
import os
import sys
import threading
import urllib.request
import webbrowser
from pathlib import Path

from waitress import create_server

from app import create_app, default_data_dir
from app.extensions import db
from desktop_backdrop import BackdropController, DesktopApi

PREFERRED_PORT = 52140
PORT_SCAN_LIMIT = 20
# Kept from before the rename so an old Routine.exe and Kairos.exe never run on the same data at once.
MUTEX_NAME = "Local\\RoutineProductivityAppSingleInstance"
APP_TITLE = "Kairos"
WINDOW_BACKGROUND = "#f5efe6"
# Keep timers (Pomodoro, countdown, reminders) on time while the window is minimised
# or covered: Chromium otherwise throttles background timers to once a minute.
# This env var replaces pywebview's own arguments, so it repeats its overscroll flag.
WEBVIEW2_ARGS = (
    "--disable-features=ElasticOverscroll "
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
        handlers=[logging.FileHandler(log_file, encoding="utf-8")],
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
    user32 = ctypes.windll.user32
    hwnd = user32.FindWindowW(None, APP_TITLE)
    if not hwnd:
        return False
    user32.ShowWindow(hwnd, 9)  # SW_RESTORE
    user32.SetForegroundWindow(hwnd)
    return True


def _start_server(flask_app, preferred: int = PREFERRED_PORT):
    """Bind Waitress directly on a deterministic localhost port (or fallback)."""
    for candidate in range(preferred, preferred + PORT_SCAN_LIMIT):
        try:
            return create_server(flask_app, host="127.0.0.1", port=candidate, threads=8)
        except OSError:
            continue
    return create_server(flask_app, host="127.0.0.1", port=0, threads=8)


def _resource_path(rel_path: str) -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / rel_path
    return Path(__file__).resolve().parent / rel_path


def _run_browser_fallback(url: str, logger: logging.Logger) -> None:
    """Open the system browser and show a minimal controller window to shut down cleanly."""
    webbrowser.open(url)
    try:
        import tkinter as tk

        root = tk.Tk()
        root.title(APP_TITLE)
        root.resizable(False, False)
        root.geometry("360x145")

        frame = tk.Frame(root, padx=18, pady=16)
        frame.pack(fill="both", expand=True)

        tk.Label(
            frame,
            text="Kairos is running in your web browser.",
            font=("Segoe UI", 10, "bold"),
        ).pack(anchor="w")
        tk.Label(
            frame,
            text="Keep this window open while using Kairos.",
            font=("Segoe UI", 9),
            pady=6,
        ).pack(anchor="w")

        btns = tk.Frame(frame)
        btns.pack(fill="x", pady=(8, 0))
        tk.Button(btns, text="Open Browser", command=lambda: webbrowser.open(url), width=14).pack(side="left")
        tk.Button(btns, text="Quit Kairos", command=root.destroy, width=14).pack(side="right")

        root.mainloop()
    except Exception:
        logger.exception("Browser fallback UI failed; keeping process alive until Ctrl+C.")
        threading.Event().wait()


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
    window = webview.create_window(
        APP_TITLE,
        url,
        width=1280,
        height=840,
        min_size=(900, 620),
        text_select=True,
        zoomable=True,
        background_color=WINDOW_BACKGROUND,
        js_api=DesktopApi(backdrop),
    )
    backdrop.attach(window)
    window.events.shown += backdrop.apply_saved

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

    data_dir = default_data_dir()
    log_file = data_dir / "kairos.log"
    logger = _configure_logging(log_file)

    mutex = None
    if not args.smoke_test:
        mutex = _acquire_single_instance_mutex()
        if mutex is None:
            if not _focus_existing_window():
                webbrowser.open(f"http://127.0.0.1:{PREFERRED_PORT}")
            return 0

    flask_app = None
    server = None
    try:
        flask_app = create_app()
        preferred = 0 if args.smoke_test else PREFERRED_PORT
        if preferred == 0:
            server = create_server(flask_app, host="127.0.0.1", port=0, threads=8)
        else:
            server = _start_server(flask_app, preferred)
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
            if not _run_webview(url, data_dir / "webview", icon_path, logger):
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
