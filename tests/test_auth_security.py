import re
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

import pytest

from app import create_app
from app import security
from app.extensions import db
from app.models import AuthSession

ROOT = Path(__file__).resolve().parents[1]
JSON = {"Accept": "application/json"}


def make_app(db_uri="sqlite:///:memory:", **extra):
    config = {
        "TESTING": True,
        "WTF_CSRF_ENABLED": False,
        "SQLALCHEMY_DATABASE_URI": db_uri,
        "RATELIMIT_ENABLED": False,
    }
    config.update(extra)
    return create_app(config)


def signup(client, username="alice", password="correct-horse"):
    return client.post(
        "/signup", data={"username": username, "password": password, "confirm_password": password, "gender": "male"}
    )


def login(client, username="alice", password="correct-horse", json=True):
    return client.post("/login", data={"username": username, "password": password}, headers=JSON if json else {})


def logout(client):
    return client.post("/logout")


def authed(client):
    return client.get("/api/notes").status_code == 200


class Clock:
    """Controls app.security.utcnow so lockouts/expiry can be tested instantly."""

    def __init__(self):
        self.offset = timedelta()
        self._real = security.utcnow

    def __call__(self):
        return self._real() + self.offset

    def advance(self, **kw):
        self.offset += timedelta(**kw)


@pytest.fixture
def clock():
    c = Clock()
    with patch("app.security.utcnow", c):
        yield c


# --------------------------------------------------------------------------- lockout


def test_three_failures_lock_for_30_seconds_then_unlock(clock):
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)

    r1 = login(client, password="wrong-1")
    assert r1.status_code == 401 and r1.get_json()["attempts_left"] == 2
    r2 = login(client, password="wrong-2")
    assert r2.status_code == 401 and r2.get_json()["attempts_left"] == 1
    r3 = login(client, password="wrong-3")
    assert r3.status_code == 429
    body = r3.get_json()
    assert body["locked"] is True and 29 <= body["retry_after"] <= 30
    assert r3.headers["Retry-After"]

    # Even the correct password is refused during the lock.
    assert login(client).status_code == 429
    assert not authed(client)

    clock.advance(seconds=31)
    ok = login(client)
    assert ok.status_code == 200 and ok.get_json()["ok"] is True
    assert authed(client)


def test_lockout_escalates_at_five_and_beyond(clock):
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)

    for _ in range(3):
        login(client, password="nope")
    clock.advance(seconds=31)
    r4 = login(client, password="nope")
    assert r4.status_code == 401 and r4.get_json()["attempts_left"] == 1
    r5 = login(client, password="nope")
    assert r5.status_code == 429 and 59 <= r5.get_json()["retry_after"] <= 60
    clock.advance(seconds=61)
    r6 = login(client, password="nope")
    assert r6.status_code == 429 and 119 <= r6.get_json()["retry_after"] <= 120
    clock.advance(seconds=121)
    r7 = login(client, password="nope")
    assert 299 <= r7.get_json()["retry_after"] <= 300

    assert [security.lock_seconds_for(n) for n in range(1, 12)] == [0, 0, 30, 0, 60, 120, 300, 900, 1800, 1800, 1800]


def test_password_not_checked_while_locked(clock):
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)
    for _ in range(3):
        login(client, password="nope")
    with patch("app.auth.check_password_hash") as checker:
        assert login(client).status_code == 429
        checker.assert_not_called()


def test_lockout_survives_refresh_reopen_and_account_switch(clock):
    app = make_app()
    c = app.test_client()
    signup(c, "alice")
    logout(c)
    signup(c, "bob", "bob-password")
    logout(c)

    for _ in range(3):
        login(c, "alice", "nope")

    # "Reopen the app": a brand-new client with no cookies, same device.
    fresh = app.test_client()
    page = fresh.get("/login").get_data(as_text=True)
    lock = int(re.search(r'data-device-lock="(\d+)"', page).group(1))
    assert 25 <= lock <= 30
    assert login(fresh, "alice").status_code == 429

    # Switching to another account on the same device does not get around it.
    assert login(fresh, "bob", "bob-password").status_code == 429

    # A different device is not affected by this device's lock, but alice's
    # account-level counter still applies there.
    other_device = app.test_client()
    other_env = {"REMOTE_ADDR": "10.0.0.9"}
    r = other_device.post("/login", data={"username": "alice", "password": "correct-horse"}, headers=JSON, environ_base=other_env)
    assert r.status_code == 429
    r = other_device.post("/login", data={"username": "bob", "password": "bob-password"}, headers=JSON, environ_base=other_env)
    assert r.status_code == 200


def test_unknown_usernames_lock_identically(clock):
    """Lockout must not reveal whether an account exists."""
    app = make_app()
    client = app.test_client()
    responses = [login(client, "ghost_user", "x" * 10) for _ in range(3)]
    assert [r.status_code for r in responses] == [401, 401, 429]


def test_dummy_hash_costs_the_same_as_a_real_password():
    from werkzeug.security import generate_password_hash

    from app.auth import _DUMMY_PASSWORD_HASH

    method, _salt, digest = _DUMMY_PASSWORD_HASH.split("$")
    real_method, _salt, real_digest = generate_password_hash("x", method="scrypt").split("$")
    assert (method, len(digest)) == (real_method, len(real_digest))


def test_success_resets_counter(clock):
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)
    login(client, password="nope")
    login(client, password="nope")
    assert login(client).status_code == 200
    logout(client)
    assert login(client, password="nope").get_json()["attempts_left"] == 2


def test_form_post_fallback_shows_lock_without_js(clock):
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)
    for _ in range(2):
        assert login(client, password="nope", json=False).status_code == 401
    r = login(client, password="nope", json=False)
    assert r.status_code == 429
    html = r.get_data(as_text=True)
    assert "Too many incorrect attempts" in html
    assert "correct-horse" not in html and "nope" not in html


# --------------------------------------------------------------------------- sessions


def test_forged_cookie_without_server_session_is_rejected():
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)
    with client.session_transaction() as sess:
        sess["_user_id"] = "1"
        sess["_fresh"] = True
    assert not authed(client)


def test_logout_revokes_session_even_if_cookie_is_replayed():
    app = make_app()
    client = app.test_client()
    signup(client)
    assert authed(client)
    with client.session_transaction() as sess:
        stolen = dict(sess)
    logout(client)
    with client.session_transaction() as sess:
        sess.update(stolen)
    assert not authed(client)


def test_restart_requires_password_again(tmp_path):
    db_uri = f"sqlite:///{tmp_path / 'auth.db'}"
    app = make_app(db_uri, SECRET_KEY="k" * 64)
    client = app.test_client()
    signup(client)
    assert authed(client)
    with client.session_transaction() as sess:
        cookie_state = dict(sess)

    app2 = make_app(db_uri, SECRET_KEY="k" * 64)  # app reopened, same signing key
    client2 = app2.test_client()
    with client2.session_transaction() as sess:
        sess.update(cookie_state)
    assert not authed(client2)
    with app2.app_context():
        assert AuthSession.query.count() == 0


def test_closing_beacon_logs_out_after_grace_but_reload_survives(clock):
    app = make_app()
    client = app.test_client()
    signup(client)

    # Reload: beacon, then the new page's requests arrive within the grace period.
    assert client.post("/api/auth/closing").status_code == 204
    clock.advance(seconds=5)
    assert authed(client)
    clock.advance(seconds=60)
    assert authed(client)

    # Close: beacon, then nothing until after the grace period.
    client.post("/api/auth/closing")
    clock.advance(seconds=46)
    assert not authed(client)


def test_idle_and_absolute_expiry(clock):
    app = make_app()
    client = app.test_client()
    signup(client)
    clock.advance(minutes=4)
    assert client.post("/api/auth/heartbeat").status_code == 204
    clock.advance(minutes=6)
    assert not authed(client)

    login(client)
    started = clock.offset
    while authed(client):
        clock.advance(minutes=4)
        assert clock.offset - started < timedelta(hours=13), "session never expired"
    lived = clock.offset - started
    assert timedelta(hours=12) <= lived <= timedelta(hours=12, minutes=4)


def test_the_apps_own_window_stays_signed_in(clock):
    """Reminders run in the page, so it must survive the tray, the night and a sleeping computer."""
    app = make_app(SESSION_LIMITS=False)
    client = app.test_client()
    signup(client)
    clock.advance(hours=30)
    assert authed(client)
    signup(app.test_client(), "bob")  # a new sign-in clears expired sessions; this one is not
    assert authed(client)
    client.post("/api/auth/closing")
    clock.advance(minutes=1)
    assert not authed(client)


def test_logout_works_when_windows_refuses_to_end_the_block():
    client = make_app().test_client()
    signup(client)
    with patch("app.auth.site_blocker.stop", side_effect=OSError("registry")):
        assert logout(client).status_code == 302
    assert not authed(client)


def test_login_rotates_session_and_cookie_flags():
    app = make_app()
    client = app.test_client()
    client.get("/login")
    with client.session_transaction() as sess:
        sess["planted"] = "attacker-value"
    signup(client)
    logout(client)
    r = login(client)
    assert r.status_code == 200
    with client.session_transaction() as sess:
        assert "planted" not in sess
    cookies = r.headers.getlist("Set-Cookie")
    session_cookie = next(c for c in cookies if c.startswith("routine_session="))
    accounts_cookie = next(c for c in cookies if c.startswith("routine_accounts="))
    for c in (session_cookie, accounts_cookie):
        assert "HttpOnly" in c and "SameSite=Lax" in c
    assert "Expires" not in session_cookie and "Max-Age" not in session_cookie  # browser-session only
    assert "remember_token" not in " ".join(cookies)
    body = r.get_data(as_text=True)
    assert "token" not in body and "correct-horse" not in body


def test_choosing_an_account_never_skips_password():
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)
    assert client.post("/login", data={"username": "alice"}, headers=JSON).status_code == 400
    assert client.post("/login", data={"username": "alice", "password": ""}, headers=JSON).status_code == 400
    assert not authed(client)


def test_signing_in_as_b_from_a_session_switches_cleanly():
    app = make_app()
    client = app.test_client()
    signup(client, "alice")
    logout(client)
    signup(client, "bob", "bob-password")
    client.post("/api/notes", json={"title": "Bob private", "content": "bob only"})
    logout(client)
    login(client, "alice")
    assert login(client, "bob", "wrong-password").status_code == 401
    titles = [n["title"] for n in client.get("/api/notes").get_json()]
    assert "Bob private" not in titles
    assert login(client, "bob", "bob-password").status_code == 200
    titles = [n["title"] for n in client.get("/api/notes").get_json()]
    assert "Bob private" in titles


def test_stale_tab_of_other_account_is_refused():
    app = make_app()
    client = app.test_client()
    signup(client, "alice")
    page = client.get("/").get_data(as_text=True)
    alice_scope = re.search(r'name="account-scope" content="([0-9a-f]+)"', page).group(1)
    logout(client)
    signup(client, "bob", "bob-password")
    r = client.get("/api/notes", headers={"X-Routine-Account": alice_scope})
    assert r.status_code == 409 and r.get_json()["code"] == "account_changed"
    r = client.post("/api/tasks", json={"content": "x"}, headers={"X-Routine-Account": alice_scope})
    assert r.status_code == 409


# --------------------------------------------------------------------------- multiple accounts


def test_signed_in_accounts_appear_on_login_screen():
    app = make_app()
    client = app.test_client()
    assert "data-account=" not in client.get("/login").get_data(as_text=True)
    signup(client, "alice")
    logout(client)
    signup(client, "bob", "bob-password")
    logout(client)
    page = client.get("/login").get_data(as_text=True)
    assert 'data-account="bob"' in page and 'data-account="alice"' in page
    assert page.index('data-account="bob"') < page.index('data-account="alice"')  # most recent first
    assert "Sign in from another account" in page and "Create account" in page
    assert 'id="login-form"' in page and 'id="signup-form"' in page

    # A failed attempt does not add an account tile.
    other = app.test_client()
    login(other, "alice", "wrong-password")
    assert "data-account=" not in other.get("/login").get_data(as_text=True)


def test_forget_account_and_tampered_cookie():
    app = make_app()
    client = app.test_client()
    signup(client, "alice")
    logout(client)
    client.post("/login/forget", data={"username": "alice"}, headers=JSON)
    assert 'data-account="alice"' not in client.get("/login").get_data(as_text=True)

    client.set_cookie("routine_accounts", "W1sxLDIsM10.forged", domain="localhost")
    assert client.get("/login").status_code == 200
    assert "data-account=" not in client.get("/login").get_data(as_text=True)


# --------------------------------------------------------------------------- frontend leaks & headers


def test_security_headers_and_csp_nonce():
    app = make_app()
    client = app.test_client()
    r = client.get("/login")
    csp = r.headers["Content-Security-Policy"]
    nonce = re.search(r"'nonce-([^']+)'", csp).group(1)
    assert f'nonce="{nonce}"' in r.get_data(as_text=True)
    assert "unsafe-eval" not in csp and "script-src 'self'" in csp and "frame-ancestors 'none'" in csp
    assert r.headers["X-Frame-Options"] == "DENY"
    assert r.headers["X-Content-Type-Options"] == "nosniff"
    assert "no-store" in r.headers["Cache-Control"]
    signup(client)
    assert "no-store" in client.get("/").headers["Cache-Control"]
    assert "no-store" in client.get("/api/notes").headers["Cache-Control"]


def test_no_secrets_reachable_from_frontend(tmp_path):
    secret = "s3cr3t-" + "a1b2c3d4" * 6
    app = make_app(SECRET_KEY=secret)
    client = app.test_client()

    for path in ["/.env", "/.env.example", "/instance/productivity.db", "/static/../.env",
                 "/static/../instance/.secret.key.dpapi", "/app/__init__.py", "/requirements.txt"]:
        assert client.get(path).status_code in (404, 308), path

    pages = [client.get("/login").get_data(as_text=True)]
    signup(client)
    pages.append(client.get("/").get_data(as_text=True))
    text_types = {".js", ".css", ".json", ".svg", ".html", ".txt", ".md"}
    static_files = [p for p in (ROOT / "static").rglob("*")
                    if p.is_file() and "vendor" not in p.parts and p.suffix.lower() in text_types]
    served = [client.get("/static/" + p.relative_to(ROOT / "static").as_posix()).get_data(as_text=True) for p in static_files]
    blob = "\n".join(pages + served)
    assert secret not in blob
    assert app.config["SECRET_KEY"] not in blob
    for marker in ("SECRET_KEY", "DB_ENCRYPTION_KEY", "DATABASE_URL", "scrypt:"):
        assert marker not in blob, marker
    # No password value is ever written to the console or URLs by our scripts.
    assert not re.search(r"console\.(log|debug|info)\([^)]*password", blob, re.I)
    assert "remember_token" not in blob


def test_open_redirect_blocked():
    app = make_app()
    client = app.test_client()
    signup(client)
    logout(client)
    evil_targets = ["//evil.example", "/\\evil.example", "https://evil.example",
                    "/\r\nSet-Cookie:x=1", "/\tevil", "\\\\evil", "javascript:alert(1)"]
    for evil in evil_targets:
        r = client.post("/login", query_string={"next": evil}, data={"username": "alice", "password": "correct-horse"}, headers=JSON)
        assert r.get_json()["redirect"] == "/", evil
        logout(client)
    r = client.post("/login", query_string={"next": "/?view=notes"}, data={"username": "alice", "password": "correct-horse"}, headers=JSON)
    assert r.get_json()["redirect"] == "/?view=notes"


def test_password_never_in_url_or_get():
    app = make_app()
    html = app.test_client().get("/login").get_data(as_text=True)
    for form in re.findall(r"<form[^>]*>", html):
        assert 'method="post"' in form
    assert app.test_client().get("/login?username=a&password=b").status_code == 200  # ignored, not processed


# --------------------------------------------------------------------------- change password


def change(client, current="correct-horse", new="battery-staple", confirm=None):
    body = {"current_password": current, "new_password": new, "confirm_password": new if confirm is None else confirm}
    return client.post("/profile/password", json=body)


def test_change_password_replaces_it_and_ends_other_sessions():
    app = make_app()
    client, other, bob = app.test_client(), app.test_client(), app.test_client()
    signup(client)
    login(other)
    signup(bob, "bob")
    assert change(client).status_code == 200
    assert authed(client) and authed(bob) and not authed(other)
    assert login(other).status_code == 401
    assert login(other, password="battery-staple").status_code == 200


def test_change_password_rejects_bad_input():
    app = make_app()
    client = app.test_client()
    assert change(client).status_code == 302  # signed out
    signup(client)
    assert change(client, confirm="battery-stapler").status_code == 400
    assert change(client, new="short").status_code == 400
    assert change(client, new="x" * 257).status_code == 400
    assert change(client, new="correct-horse").status_code == 400
    assert change(client, current="").status_code == 400
    assert client.post("/profile/password", json={"current_password": ["x"]}).status_code == 400
    logout(client)
    assert login(client).status_code == 200


def test_change_password_shares_the_login_lockout(clock):
    app = make_app()
    client = app.test_client()
    signup(client)
    assert change(client, current="wrong").status_code == 400
    assert change(client, current="wrong").status_code == 400
    assert change(client, current="wrong").status_code == 429
    assert change(client).status_code == 429  # right password, still locked
    assert login(app.test_client()).status_code == 429
    clock.advance(seconds=31)
    assert change(client).status_code == 200


def test_desktop_static_files_are_versioned_and_cached(tmp_path, monkeypatch):
    monkeypatch.setenv("KAIROS_DESKTOP", "1")
    monkeypatch.setenv("KAIROS_DATA_DIR", str(tmp_path))
    client = make_app().test_client()
    page = client.get("/login").get_data(as_text=True)
    assets = re.findall(r'(?:href|src)="(/static/[^"]+)"', page)
    assert assets and all(re.match(r"/static/[0-9a-f]{12}/", a) for a in assets)
    for asset in assets:
        response = client.get(asset)
        assert response.status_code == 200, asset
        assert "max-age=31536000" in response.headers["Cache-Control"]
    # Pages and data must still never be cached.
    assert "no-store" in client.get("/login").headers["Cache-Control"]


def test_static_version_follows_file_changes(tmp_path):
    from app import _static_version

    (tmp_path / "a.js").write_text("one")
    before = _static_version(tmp_path)
    assert before == _static_version(tmp_path)
    (tmp_path / "a.js").write_text("three")
    assert _static_version(tmp_path) != before
