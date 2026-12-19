"""Native Windows 11 glass (acrylic) backdrop for the Kairos desktop window.

The page asks for it through the pywebview JS bridge (``window.pywebview.api``).
When enabled, the WebView2 control is made transparent and DWM paints a blurred
acrylic backdrop of whatever is behind the window, so the page's translucent
glass panels sit over the real desktop.
"""

from __future__ import annotations

import ctypes
import json
import logging
import os
import sys
import threading
from pathlib import Path

DWMWA_USE_IMMERSIVE_DARK_MODE = 20
DWMWA_SYSTEMBACKDROP_TYPE = 38
DWMSBT_NONE = 1
DWMSBT_TRANSIENTWINDOW = 3  # acrylic
ACRYLIC_MIN_BUILD = 22621  # Windows 11 22H2: first build with DWMWA_SYSTEMBACKDROP_TYPE

VALID_MODES = ("none", "acrylic")

logger = logging.getLogger("kairos.desktop.backdrop")


class _Margins(ctypes.Structure):
    _fields_ = [
        ("cxLeftWidth", ctypes.c_int),
        ("cxRightWidth", ctypes.c_int),
        ("cyTopHeight", ctypes.c_int),
        ("cyBottomHeight", ctypes.c_int),
    ]


def acrylic_supported() -> bool:
    if os.name != "nt":
        return False
    try:
        return sys.getwindowsversion().build >= ACRYLIC_MIN_BUILD
    except Exception:
        return False


def _dwm_set_int(hwnd: int, attribute: int, value: int) -> bool:
    val = ctypes.c_int(value)
    result = ctypes.windll.dwmapi.DwmSetWindowAttribute(
        ctypes.c_void_p(hwnd), ctypes.c_uint(attribute), ctypes.byref(val), ctypes.sizeof(val)
    )
    return result == 0


def _extend_frame(hwnd: int, whole: bool) -> None:
    edge = -1 if whole else 0
    margins = _Margins(edge, edge, edge, edge)
    ctypes.windll.dwmapi.DwmExtendFrameIntoClientArea(ctypes.c_void_p(hwnd), ctypes.byref(margins))


class BackdropController:
    """Applies the backdrop to the pywebview WinForms window on its UI thread."""

    def __init__(self, state_file: Path, ground_color: str):
        self._state_file = state_file
        self._ground_color = ground_color
        self._window = None
        self._lock = threading.Lock()
        self._state = self._load_state()

    # --- persisted state -------------------------------------------------
    def _load_state(self) -> dict:
        try:
            raw = json.loads(self._state_file.read_text(encoding="utf-8"))
            mode = raw.get("mode") if raw.get("mode") in VALID_MODES else "none"
            return {"mode": mode, "dark": bool(raw.get("dark"))}
        except Exception:
            return {"mode": "none", "dark": False}

    def _save_state(self) -> None:
        try:
            self._state_file.parent.mkdir(parents=True, exist_ok=True)
            self._state_file.write_text(json.dumps(self._state), encoding="utf-8")
        except Exception:
            logger.exception("Could not save backdrop state")

    @property
    def initial_mode(self) -> str:
        return self._state["mode"]

    # --- window plumbing -------------------------------------------------
    def attach(self, window) -> None:
        self._window = window

    def apply_saved(self) -> None:
        """Re-apply the last mode once the window exists (called on the `shown` event)."""
        if self._state["mode"] != "none":
            self.apply(self._state["mode"], self._state["dark"], persist=False)

    def apply(self, mode: str, dark: bool, persist: bool = True) -> bool:
        if mode not in VALID_MODES:
            mode = "none"
        if mode == "acrylic" and not acrylic_supported():
            mode = "none"
            ok = False
        else:
            ok = self._apply_native(mode, dark)
        with self._lock:
            self._state = {"mode": mode if ok else "none", "dark": bool(dark)}
            if persist:
                self._save_state()
        return ok

    def _apply_native(self, mode: str, dark: bool) -> bool:
        if os.name != "nt" or self._window is None:
            return False
        try:
            from System import Func, Type  # type: ignore  # pythonnet, loaded by pywebview
            from System.Drawing import Color, ColorTranslator  # type: ignore
            from webview.platforms.winforms import BrowserView  # type: ignore
        except Exception:
            logger.exception("WinForms backend unavailable for backdrop")
            return False

        form = BrowserView.instances.get(self._window.uid)
        if form is None:
            return False

        result = {"ok": False}
        ground = self._ground_color

        def _do():
            try:
                hwnd = int(form.Handle.ToInt64())
                enable = mode == "acrylic"
                webview_ctl = getattr(form, "webview", None)
                if enable:
                    # GDI black is alpha 0 inside an extended frame, so DWM's backdrop
                    # shows wherever the (transparent) WebView2 does not paint.
                    form.BackColor = Color.Black
                    if webview_ctl is not None:
                        webview_ctl.DefaultBackgroundColor = Color.Transparent
                    _extend_frame(hwnd, True)
                    _dwm_set_int(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, 1 if dark else 0)
                    result["ok"] = _dwm_set_int(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, DWMSBT_TRANSIENTWINDOW)
                else:
                    if acrylic_supported():
                        _dwm_set_int(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, DWMSBT_NONE)
                    _extend_frame(hwnd, False)
                    form.BackColor = ColorTranslator.FromHtml(ground)
                    if webview_ctl is not None:
                        webview_ctl.DefaultBackgroundColor = ColorTranslator.FromHtml(ground)
                    result["ok"] = True
                form.Invalidate()
            except Exception:
                logger.exception("Applying backdrop %s failed", mode)

        try:
            if form.InvokeRequired:
                form.Invoke(Func[Type](_do))
            else:
                _do()
        except Exception:
            logger.exception("Could not reach the window UI thread")
            return False
        return bool(result["ok"])


class DesktopApi:
    """Exposed to the page as ``window.pywebview.api``. Keep attributes private (_name):
    pywebview publishes every public attribute of this object to JavaScript."""

    def __init__(self, controller: BackdropController):
        self._controller = controller

    def backdrop_support(self) -> dict:
        return {"acrylic": acrylic_supported(), "mode": self._controller.initial_mode}

    def set_backdrop(self, mode="none", dark=False) -> bool:
        return bool(self._controller.apply(str(mode), bool(dark)))
