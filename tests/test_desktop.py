"""The desktop shell without a window: its port, and the quick-add box and notifications of the tray."""

import logging
import os
import socket
import sys
from types import SimpleNamespace

import pytest

import desktop
from windows import tray


def test_a_second_kairos_gets_its_own_port(monkeypatch):
    monkeypatch.setitem(sys.modules, "waitress", SimpleNamespace(create_server=lambda _app, sockets, threads: sockets[0]))
    first = desktop._start_server(None, 52200)
    second = desktop._start_server(None, 52200)
    try:
        ports = first.getsockname()[1], second.getsockname()[1]
        assert ports[0] != ports[1]
        if os.name == "nt":
            sharing = socket.socket()
            sharing.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            with sharing, pytest.raises(OSError):
                sharing.bind(("127.0.0.1", ports[0]))
    finally:
        first.close()
        second.close()


def test_the_log_stays_small(monkeypatch, tmp_path):
    monkeypatch.setattr(logging.root, "handlers", [])
    logger = desktop._configure_logging(tmp_path / "logs" / "kairos.log")
    for n in range(300):
        logger.error("The automatic backup failed again. %s", "x" * 10_000)
    logging.root.handlers[0].close()
    assert sum(path.stat().st_size for path in (tmp_path / "logs").iterdir()) < 2_100_000


def test_the_hotkey_still_works_after_the_box_was_closed_from_outside(monkeypatch, tmp_path):
    class Closed(list):
        __iadd__ = lambda self, handler: self.append(handler) or self

    boxes = []

    def create_window(*_args, **_kw):
        handle = SimpleNamespace(ToInt64=lambda: len(boxes))
        boxes.append(SimpleNamespace(native=SimpleNamespace(Handle=handle), events=SimpleNamespace(closed=Closed())))
        return boxes[-1]

    monkeypatch.setitem(sys.modules, "webview", SimpleNamespace(create_window=create_window))
    monkeypatch.setattr(tray, "bring_to_front", lambda _hwnd: None)
    companion = tray.Companion(None, "http://x", tmp_path / "i.ico", tmp_path / "desktop.json")
    companion.open_quick_add()
    companion.open_quick_add()
    assert len(boxes) == 1  # an open box only comes to the front
    for handler in boxes[0].events.closed:  # Alt+F4
        handler()
    companion.open_quick_add()
    assert len(boxes) == 2


def test_windows_is_only_told_when_the_window_is_not_in_front(monkeypatch, tmp_path):
    forms = SimpleNamespace(ToolTipIcon=SimpleNamespace(Info="info"))
    for name, module in (("System", SimpleNamespace(Action=lambda run: run)), ("System.Windows", SimpleNamespace()), ("System.Windows.Forms", forms)):
        monkeypatch.setitem(sys.modules, name, module)
    front = {"hwnd": 7}
    monkeypatch.setattr(tray, "ctypes", SimpleNamespace(windll=SimpleNamespace(user32=SimpleNamespace(GetForegroundWindow=lambda: front["hwnd"]))))
    window = SimpleNamespace(native=SimpleNamespace(Handle=SimpleNamespace(ToInt64=lambda: 7), BeginInvoke=lambda action: action()))
    companion = tray.Companion(window, "http://x", tmp_path / "i.ico", tmp_path / "desktop.json")
    shown = []
    front["hwnd"] = 8
    companion.notify("No icon yet", "")
    front["hwnd"] = 7
    companion._icon = SimpleNamespace(ShowBalloonTip=lambda *args: shown.append(args))
    companion.notify("Seen in the window", "")
    front["hwnd"] = 8
    companion.notify("T" * 100, "")
    # Windows refuses a longer title and an empty text.
    assert shown == [(10000, "T" * 63, " ", "info")]
