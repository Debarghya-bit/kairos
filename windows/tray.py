"""What Kairos offers outside its window: a tray icon, a global hotkey and the small quick-add box."""

import ctypes
import json
import logging
import threading
import time
from ctypes import wintypes
from pathlib import Path

from windows import site_blocker

HOTKEY_LABEL = "Ctrl+Alt+K"
_MODIFIERS, _KEY = 0x4001 | 0x2, ord("K")  # Alt + "do not repeat while held", Ctrl
_WM_HOTKEY, _WM_QUIT = 0x0312, 0x0012
DEFAULTS = {"hotkey": True, "tray": False}
SAVE_SECONDS = 0.3  # for the page's last requests, before its window closes

logger = logging.getLogger("kairos.desktop.tray")


def bring_to_front(hwnd) -> None:
    """Show a hidden or minimised window as it was, and give it the focus."""
    user32 = ctypes.windll.user32
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
    elif not user32.IsWindowVisible(hwnd):
        user32.ShowWindow(hwnd, 5)  # SW_SHOW
    user32.SetForegroundWindow(hwnd)


class _QuickAddApi:
    """What the quick-add page may ask for as window.pywebview.api."""

    def __init__(self, companion):
        self._companion = companion

    def close(self):
        self._companion.close_quick_add()

    def open_main(self):
        self._companion.close_quick_add()
        self._companion.open_window()


class Companion:
    def __init__(self, window, url: str, icon_path: Path, options_file: Path):
        self._window = window
        self._url = url
        self._icon_path = icon_path
        self._options_file = options_file
        self._options = self._load_options()
        self._icon = None
        self._quick = None
        self._quick_lock = threading.Lock()
        self._hotkey_thread = None
        self._hotkey_error = ""
        self._quitting = False
        self._told = False

    # --- options (Settings > Desktop) ---

    def _load_options(self) -> dict:
        try:
            saved = json.loads(self._options_file.read_text(encoding="utf-8"))
            return {key: bool(saved.get(key, default)) for key, default in DEFAULTS.items()}
        except (OSError, ValueError, AttributeError):
            return dict(DEFAULTS)

    def options(self) -> dict:
        return {**self._options, "hotkey_label": HOTKEY_LABEL, "hotkey_error": self._hotkey_error}

    def set_option(self, name: str, on: bool) -> dict:
        if name in DEFAULTS:
            self._options[name] = bool(on)
            try:
                self._options_file.write_text(json.dumps(self._options), encoding="utf-8")
            except OSError:
                logger.exception("Could not save the desktop options")
            if name == "hotkey":
                self._start_hotkey() if on else self._stop_hotkey()
        return self.options()

    # --- start and stop ---

    def start(self) -> None:
        """Called once the window exists."""
        try:
            from System import Func, Type  # type: ignore  # pythonnet, loaded by pywebview

            self._window.native.Invoke(Func[Type](self._build_icon))
        except Exception:
            logger.exception("The tray icon could not be shown")
        if self._options["hotkey"]:
            self._start_hotkey()

    def _build_icon(self) -> None:
        import System.Windows.Forms as WinForms  # type: ignore
        from System.Drawing import Icon  # type: ignore

        form = self._window.native
        menu = WinForms.ContextMenuStrip()
        menu.Items.Add("Open Kairos").Click += self._later(self.open_window)
        menu.Items.Add("Quick add task").Click += self._later(self.open_quick_add)
        block = menu.Items.Add("Pause website blocking")
        block.Click += self._later(self._toggle_block)
        menu.Items.Add(WinForms.ToolStripSeparator())
        menu.Items.Add("Quit").Click += self._later(self.quit)

        def opening(_sender, _args):
            state = site_blocker.status()
            block.Visible = state["active"] or state["paused"]
            block.Text = "Resume website blocking" if state["paused"] else "Pause website blocking"

        menu.Opening += opening
        icon = WinForms.NotifyIcon()
        icon.Icon = Icon(str(self._icon_path), WinForms.SystemInformation.SmallIconSize)
        icon.Text = "Kairos"
        icon.ContextMenuStrip = menu

        def clicked(_sender, args):
            if args.Button == WinForms.MouseButtons.Left:
                self._later(self.open_window)()

        icon.MouseClick += clicked
        icon.BalloonTipClicked += self._later(self.open_window)
        icon.Visible = True
        self._icon = icon

        def closing(_sender, args):
            # Only the user's own click on X goes to the tray or waits for a save: never hold up a Windows shutdown.
            if self._quitting or args.CloseReason != WinForms.CloseReason.UserClosing:
                return
            args.Cancel = True
            form.Hide()
            if not self._options["tray"]:
                self._later(self.quit)()
            elif not self._told:
                self._told = True
                icon.ShowBalloonTip(4000, "Kairos is still running", "Click this icon to open it again.", WinForms.ToolTipIcon.Info)

        def closed(_sender, _args):
            icon.Visible = False  # otherwise Windows keeps a dead icon until the pointer passes over it
            icon.Dispose()
            self._stop_hotkey()
            self._later(self.close_quick_add)()  # an open box would keep Kairos running

        form.FormClosing += closing
        form.FormClosed += closed

    @staticmethod
    def _later(action):
        """Run an action off the window's own thread, which creating or closing a window has to wait for."""
        return lambda *_: threading.Thread(target=action, daemon=True).start()

    # --- actions ---

    def open_window(self) -> None:
        bring_to_front(self._window.native.Handle.ToInt64())

    def notify(self, title: str, body: str) -> None:
        """Show a Windows notification, unless the user is looking at the window, which shows its own."""
        form, icon = self._window.native, self._icon
        if icon is None or ctypes.windll.user32.GetForegroundWindow() == form.Handle.ToInt64():
            return
        from System import Action  # type: ignore
        from System.Windows.Forms import ToolTipIcon  # type: ignore

        form.BeginInvoke(Action(lambda: icon.ShowBalloonTip(10000, title[:63], body[:255] or " ", ToolTipIcon.Info)))

    def quit(self) -> None:
        self._quitting = True
        self._window.hide()
        # Closing the window ends the sign-in before the page hears of it, and its last save is refused. So tell it first,
        # in a thread of its own: a page that hangs must not keep Kairos open.
        self._later(lambda: self._window.run_js("dispatchEvent(new Event('pagehide'))"))()
        time.sleep(SAVE_SECONDS)
        self._window.destroy()

    @staticmethod
    def _toggle_block() -> None:
        try:
            site_blocker.resume() if site_blocker.status()["paused"] else site_blocker.pause()
        except (site_blocker.BlockerError, OSError):
            logger.exception("Website blocking could not be changed from the tray")

    def open_quick_add(self) -> None:
        import webview

        with self._quick_lock:
            if self._quick is not None:
                bring_to_front(self._quick.native.Handle.ToInt64())
                return
            # A new page each time: it always has the current account and theme, and uses no memory in between.
            quick = self._quick = webview.create_window(
                "Kairos quick add", f"{self._url}/quick-add", width=560, height=148, min_size=(300, 100),
                frameless=True, easy_drag=False, on_top=True, resizable=False, js_api=_QuickAddApi(self),
            )
            quick.events.closed += lambda: self._forget(quick)
            bring_to_front(quick.native.Handle.ToInt64())

    def _forget(self, quick) -> None:
        """The box was closed without asking us, with Alt+F4: the next hotkey opens a new one."""
        if self._quick is quick:
            self._quick = None

    def close_quick_add(self) -> None:
        with self._quick_lock:
            quick, self._quick = self._quick, None
            if quick is not None:
                quick.destroy()

    # --- hotkey: Windows sends it to the message queue of the thread that asked for it ---

    def _start_hotkey(self) -> None:
        if self._hotkey_thread is None:
            ready = threading.Event()
            self._hotkey_thread = threading.Thread(target=self._listen, args=(ready,), name="kairos-hotkey", daemon=True)
            self._hotkey_thread.start()
            ready.wait(2)

    def _stop_hotkey(self) -> None:
        thread, self._hotkey_thread = self._hotkey_thread, None
        if thread is not None and thread.is_alive():
            ctypes.windll.user32.PostThreadMessageW(thread.native_id, _WM_QUIT, 0, 0)
            thread.join(2)

    def _listen(self, ready) -> None:
        user32 = ctypes.windll.user32
        ok = user32.RegisterHotKey(None, 1, _MODIFIERS, _KEY)
        self._hotkey_error = "" if ok else f"Another program already uses {HOTKEY_LABEL}."
        message = wintypes.MSG()
        user32.PeekMessageW(ctypes.byref(message), None, 0, 0, 0)  # creates the queue _stop_hotkey posts to
        ready.set()
        if not ok:
            self._hotkey_thread = None
            return
        while user32.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
            if message.message == _WM_HOTKEY:
                try:
                    self.open_quick_add()
                except Exception:
                    logger.exception("The quick-add box could not be opened")
        user32.UnregisterHotKey(None, 1)
