import http.client
import json
import shutil
import socket
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

import pytest

from windows import site_blocker
from app.blocker import clean_sites
from tests.test_backend import make_app, signup

ORIGINAL = (0x9, "")  # direct, with "automatically detect settings" on


@pytest.fixture
def proxy(monkeypatch, tmp_path):
    """A stand-in for the Windows setting, so tests never touch the real one."""
    setting = {"now": ORIGINAL, "guards": 0}
    monkeypatch.setattr(site_blocker.os, "name", "nt")
    monkeypatch.setattr(site_blocker, "read_proxy", lambda: setting["now"])
    monkeypatch.setattr(site_blocker, "write_proxy", lambda flags, url: setting.update(now=(flags, url)))
    monkeypatch.setattr(site_blocker, "_start_guard", lambda file: setting.update(guards=setting["guards"] + 1))
    monkeypatch.setattr("app.blocker.restore_file", lambda app: tmp_path / "restore.json")
    setting["file"] = tmp_path / "restore.json"
    yield setting
    site_blocker.stop()


@pytest.fixture
def client(proxy):
    client = make_app().test_client()
    signup(client)
    return client


def ask(url, method="GET", path=None):
    parts = urlsplit(url)
    connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=5)
    connection.request(method, path or parts.path)
    response = connection.getresponse()
    return response.status, response.read().decode()


def test_clean_sites():
    typed = ["https://www.YouTube.com/feed?x=1", " youtube.com. ", "", "m.reddit.com:443", "bücher.de"]
    assert clean_sites(typed) == ["youtube.com", "m.reddit.com", "xn--bcher-kva.de"]
    for bad in ["localhost", "127.0.0.1", "com", "a b.com", 'x".com', "http://[::1", "-a.com", "*.com"]:
        with pytest.raises(ValueError):
            clean_sites([bad])


def test_start_blocks_and_stop_restores(client, proxy):
    state = client.post("/api/blocker/start", json={"sites": ["youtube.com"], "minutes": None}).get_json()
    assert state == {"sites": ["youtube.com"], "active": True, "paused": False, "remaining": None, "total": None}
    flags, url = proxy["now"]
    assert flags == ORIGINAL[0] | site_blocker.FLAG_SCRIPT and url.startswith("http://127.0.0.1:")
    assert proxy["guards"] == 1
    assert "youtube.com" in ask(url)[1]
    assert ask(url, "CONNECT", "youtube.com:443")[0] == 403
    assert ask(url, "GET", "http://youtube.com/")[0] == 403

    assert client.post("/api/blocker/stop").get_json()["active"] is False
    assert proxy["now"] == ORIGINAL and not proxy["file"].exists()
    with pytest.raises(OSError):  # nothing is left to refuse a site
        ask(url)


def test_a_burst_of_connections_is_queued_not_refused(proxy):
    # A refused connection makes browsers bypass the block, so a busy page must fit in the queue.
    with site_blocker._Session(["youtube.com"], None, proxy["file"]) as listener:  # not serving yet
        with ThreadPoolExecutor(100) as pool:
            clients = list(pool.map(lambda _: socket.create_connection(listener.server_address, timeout=10), range(100)))
    for client in clients:
        client.close()


def test_rejects_bad_input_without_touching_windows(client, proxy):
    for body in [{"sites": []}, {"sites": "youtube.com"}, {"sites": ["nope"]}, {},
                 *({"sites": ["a.com"], "minutes": m} for m in (0, -5, 1441, 2.5, True, "25"))]:
        assert client.post("/api/blocker/start", json=body).status_code == 400
    assert proxy["now"] == ORIGINAL
    assert make_app().test_client().post("/api/blocker/start", json={"sites": ["a.com"]}).status_code == 302


@pytest.mark.parametrize("existing", [(0x3, ""), (0x5, "http://work.example/proxy.pac")])
def test_leaves_an_existing_proxy_alone(client, proxy, existing):
    proxy["now"] = existing
    assert client.post("/api/blocker/start", json={"sites": ["a.com"]}).status_code == 409
    assert proxy["now"] == existing


def test_timer_ends_the_block(client, proxy):
    state = client.post("/api/blocker/start", json={"sites": ["a.com"], "minutes": 25}).get_json()
    assert 1495 <= state["remaining"] <= 1500
    site_blocker.stop()
    site_blocker.start(["a.com"], 0.005, proxy["file"])  # 0.3 s, and nobody asks for the status
    time.sleep(1)
    assert proxy["now"] == ORIGINAL


def test_pause_opens_the_sites_and_resume_keeps_the_time(client, proxy, monkeypatch):
    assert client.post("/api/blocker/pause").get_json()["paused"] is False  # nothing to pause
    client.post("/api/blocker/start", json={"sites": ["a.com"], "minutes": 25})
    now = time.time()
    monkeypatch.setattr(site_blocker.time, "time", lambda: now + 600)
    state = client.post("/api/blocker/pause").get_json()
    assert (state["active"], state["paused"], state["total"]) == (False, True, 1500) and 899 <= state["remaining"] <= 900
    assert proxy["now"] == ORIGINAL and not proxy["file"].exists()  # nothing of it is left in Windows

    monkeypatch.setattr(site_blocker.time, "time", lambda: now + 6000)
    proxy["now"] = (0x3, "")  # a VPN was switched on meanwhile
    assert client.post("/api/blocker/resume").status_code == 409
    proxy["now"] = ORIGINAL
    state = client.post("/api/blocker/resume").get_json()
    assert (state["active"], state["paused"], state["total"]) == (True, False, 1500) and 899 <= state["remaining"] <= 900
    assert proxy["now"] != ORIGINAL

    client.post("/api/blocker/pause")
    assert client.post("/api/blocker/stop").get_json()["paused"] is False
    client.post("/api/blocker/resume")
    assert proxy["now"] == ORIGINAL


def test_logout_ends_the_block(client, proxy):
    client.post("/api/blocker/start", json={"sites": ["a.com"]})
    client.post("/logout")
    assert proxy["now"] == ORIGINAL


def test_switched_off_in_windows_ends_the_block_and_is_respected(client, proxy):
    client.post("/api/blocker/start", json={"sites": ["a.com"]})
    proxy["now"] = (0x5, "http://other.example/new.pac")
    assert client.get("/api/blocker").get_json()["active"] is False
    assert proxy["now"] == (0x5, "http://other.example/new.pac")


def test_restore_after_a_crash(proxy):
    proxy["file"].write_text(json.dumps({"flags": 9, "url": "", "rule_url": "http://127.0.0.1:1/x.pac"}))
    proxy["now"] = (0xD, "http://127.0.0.1:1/x.pac")
    site_blocker.restore(proxy["file"])
    assert proxy["now"] == ORIGINAL and not proxy["file"].exists()


def test_failed_change_leaves_nothing_behind(client, proxy, monkeypatch):
    def no_guard(file):
        raise OSError("blocked by antivirus")

    monkeypatch.setattr(site_blocker, "_start_guard", no_guard)
    assert client.post("/api/blocker/start", json={"sites": ["a.com"]}).status_code == 500
    assert proxy["now"] == ORIGINAL and client.get("/api/blocker").get_json()["active"] is False


def test_stop_says_when_windows_refuses(client, proxy, monkeypatch):
    client.post("/api/blocker/start", json={"sites": ["youtube.com"]})

    def refuse(_file):
        raise OSError("denied")

    monkeypatch.setattr(site_blocker, "restore", refuse)
    answer = client.post("/api/blocker/stop")
    assert answer.status_code == 500 and "Windows" in answer.get_json()["error"]
    assert client.get("/api/blocker").get_json()["active"] is False


def test_rule_matches_subdomains_only():
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    hosts = ["youtube.com", "www.youtube.com", "M.YouTube.com.", "notyoutube.com", "youtube.com.evil.org", "example.com"]
    script = site_blocker._RULE % (json.dumps(["youtube.com"]), 5) + (
        f"console.log(JSON.stringify({json.dumps(hosts)}.map(h => FindProxyForURL('', h))))"
    )
    out = json.loads(subprocess.run([node, "-e", script], capture_output=True, text=True, timeout=60).stdout)
    assert out == ["PROXY 127.0.0.1:5; DIRECT"] * 3 + ["DIRECT"] * 3
