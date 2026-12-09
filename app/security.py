"""Authentication hardening: server-side sessions, progressive lockout,
the per-device list of known accounts, and HTTP security headers.

Design notes
------------
* Sessions: Flask's cookie only carries a random token. The server keeps its
  SHA-256 digest in ``auth_session``; a request is authenticated only while that
  row exists and has not expired. Rows are removed on logout, when the last open
  page closes (after a short grace period so reloads survive), after a few minutes
  without any page activity, after an absolute lifetime, and on every app start.
  This is what forces a password prompt each time the app is opened again, even if
  the browser/WebView restores old cookies.
* Lockout: failures are counted server-side per account name *and* per client
  address, so refreshing, restarting or switching accounts on the login screen
  does not reset them. While locked, the password is not even checked.
* Known accounts: a signed, HttpOnly cookie lists the accounts that have signed in
  on this browser. It only drives which tiles the login screen shows; selecting a
  tile never authenticates anything by itself.
"""

import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone

from flask import current_app, g, request, session
from flask_login import login_user, logout_user
from itsdangerous import BadSignature, URLSafeSerializer
from sqlalchemy import or_

from .extensions import db
from .models import AuthSession, LoginThrottle, User

SESSION_TOKEN_KEY = "_sid"

# How long a session may live at most, how long it survives with no request from
# any open page (pages send a heartbeat every 30 s while open), and how long after
# the last page signals it is closing before the session is revoked.
SESSION_MAX_AGE = timedelta(hours=12)
SESSION_IDLE_TIMEOUT = timedelta(minutes=5)
SESSION_CLOSE_GRACE = timedelta(seconds=45)
_LAST_SEEN_WRITE_INTERVAL = timedelta(seconds=15)

# Failed attempts are forgotten after a day without failures.
FAILURE_MEMORY = timedelta(hours=24)

KNOWN_ACCOUNTS_COOKIE = "routine_accounts"
KNOWN_ACCOUNTS_MAX = 8
_KNOWN_ACCOUNTS_SALT = "routine-known-accounts-v1"
_KNOWN_ACCOUNTS_MAX_AGE = 365 * 24 * 3600

MAX_PASSWORD_LENGTH = 256


def utcnow():
    """Naive UTC 'now' (SQLite returns naive datetimes, so we store them naive)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Server-side sessions
# ---------------------------------------------------------------------------


def start_session(user: User) -> None:
    """Sign ``user`` in with a fresh session (prevents session fixation)."""
    session.clear()
    login_user(user, remember=False)
    token = secrets.token_urlsafe(32)
    now = utcnow()
    db.session.add(AuthSession(token_hash=_hash_token(token), user_id=user.id, created_at=now, last_seen=now))
    _purge_expired_sessions(now)
    db.session.commit()
    session[SESSION_TOKEN_KEY] = token


def end_session() -> None:
    """Revoke the current server-side session and clear the cookie session."""
    token = session.get(SESSION_TOKEN_KEY)
    if token:
        AuthSession.query.filter_by(token_hash=_hash_token(token)).delete()
        db.session.commit()
    logout_user()
    session.clear()


def _current_session_row():
    token = session.get(SESSION_TOKEN_KEY)
    if not token or not isinstance(token, str):
        return None
    return db.session.get(AuthSession, _hash_token(token))


def _session_expired(row: AuthSession, now: datetime) -> bool:
    if now - row.created_at > SESSION_MAX_AGE:
        return True
    if now - row.last_seen > SESSION_IDLE_TIMEOUT:
        return True
    if row.closing_at is not None and now - row.closing_at > SESSION_CLOSE_GRACE:
        return True
    return False


def validate_request_session() -> None:
    """``before_request`` hook: drop the login unless it maps to a live session."""
    if request.endpoint == "static":
        return
    if "_user_id" not in session and SESSION_TOKEN_KEY not in session:
        return
    row = _current_session_row()
    now = utcnow()
    user_id = session.get("_user_id")
    valid = (
        row is not None
        and user_id is not None
        and str(row.user_id) == str(user_id)
        and not _session_expired(row, now)
    )
    if not valid:
        if row is not None:
            db.session.delete(row)
            db.session.commit()
        session.clear()
        g.session_revoked = True
        return
    changed = False
    if row.closing_at is not None:
        row.closing_at = None
        changed = True
    if now - row.last_seen >= _LAST_SEEN_WRITE_INTERVAL:
        row.last_seen = now
        changed = True
    if changed:
        db.session.commit()


def mark_session_closing() -> None:
    """The last open page is going away: revoke after the grace period."""
    row = _current_session_row()
    if row is not None:
        row.closing_at = utcnow()
        db.session.commit()


def purge_all_sessions() -> None:
    """Revoke every session (run at startup so reopening the app needs a password)."""
    AuthSession.query.delete()
    db.session.commit()


def _purge_expired_sessions(now: datetime) -> None:
    AuthSession.query.filter(
        or_(
            AuthSession.created_at < now - SESSION_MAX_AGE,
            AuthSession.last_seen < now - SESSION_IDLE_TIMEOUT,
            AuthSession.closing_at < now - SESSION_CLOSE_GRACE,
        )
    ).delete(synchronize_session=False)


# ---------------------------------------------------------------------------
# Progressive lockout
# ---------------------------------------------------------------------------


def lock_seconds_for(failures: int) -> int:
    """Lock duration triggered by reaching ``failures`` consecutive failures.

    3 -> 30 s, 4 -> no new lock (one more try), 5 -> 1 min, 6 -> 2 min,
    7 -> 5 min, 8 -> 15 min, 9 and every failure after -> 30 min.
    """
    if failures < 3 or failures == 4:
        return 0
    return {3: 30, 5: 60, 6: 120, 7: 300, 8: 900}.get(failures, 1800)


def _next_lock_threshold(failures: int) -> int:
    if failures < 3:
        return 3
    if failures < 5:
        return 5
    return failures + 1


def throttle_keys(username: str) -> list[str]:
    """Counters that apply to an attempt: this account name and this client."""
    keys = [f"client:{request.remote_addr or 'unknown'}"]
    if username:
        keys.append(f"acct:{username.lower()[:120]}")
    return keys


def _load_throttles(keys, now):
    rows = {row.key: row for row in LoginThrottle.query.filter(LoginThrottle.key.in_(keys)).all()}
    for row in rows.values():
        if row.last_failure and now - row.last_failure > FAILURE_MEMORY:
            row.failures = 0
            row.locked_until = None
    return rows


def lock_remaining(keys) -> int:
    """Seconds until sign-in is allowed again for these keys (0 = not locked)."""
    now = utcnow()
    remaining = 0
    for row in _load_throttles(keys, now).values():
        if row.locked_until and row.locked_until > now:
            remaining = max(remaining, int((row.locked_until - now).total_seconds() + 0.999))
    return remaining


def attempts_before_lock(keys) -> int:
    now = utcnow()
    rows = _load_throttles(keys, now)
    left = 3
    for key in keys:
        failures = rows[key].failures if key in rows else 0
        left = min(left, _next_lock_threshold(failures) - failures)
    return max(1, left)


def record_failure(keys) -> int:
    """Count one failed attempt; return the lock (seconds) now in force, if any."""
    now = utcnow()
    rows = _load_throttles(keys, now)
    remaining = 0
    for key in keys:
        row = rows.get(key)
        if row is None:
            row = LoginThrottle(key=key, failures=0)
            db.session.add(row)
        row.failures = (row.failures or 0) + 1
        row.last_failure = now
        seconds = lock_seconds_for(row.failures)
        if seconds:
            row.locked_until = now + timedelta(seconds=seconds)
        if row.locked_until and row.locked_until > now:
            remaining = max(remaining, int((row.locked_until - now).total_seconds() + 0.999))
    LoginThrottle.query.filter(LoginThrottle.last_failure < now - FAILURE_MEMORY).delete(synchronize_session=False)
    db.session.commit()
    return remaining


def clear_failures(keys) -> None:
    LoginThrottle.query.filter(LoginThrottle.key.in_(keys)).delete(synchronize_session=False)
    db.session.commit()


# ---------------------------------------------------------------------------
# Known accounts on this device
# ---------------------------------------------------------------------------


def _accounts_serializer():
    return URLSafeSerializer(current_app.config["SECRET_KEY"], salt=_KNOWN_ACCOUNTS_SALT)


def _known_account_ids() -> list[int]:
    raw = request.cookies.get(KNOWN_ACCOUNTS_COOKIE)
    if not raw:
        return []
    try:
        data = _accounts_serializer().loads(raw)
    except BadSignature:
        return []
    if not isinstance(data, list):
        return []
    return [int(v) for v in data if isinstance(v, int)][:KNOWN_ACCOUNTS_MAX]


def known_accounts() -> list[User]:
    ids = _known_account_ids()
    if not ids:
        return []
    users = {u.id: u for u in User.query.filter(User.id.in_(ids)).all()}
    return [users[i] for i in ids if i in users]


def _write_known_accounts(response, ids) -> None:
    if not ids:
        response.delete_cookie(KNOWN_ACCOUNTS_COOKIE, path="/", samesite="Lax")
        return
    response.set_cookie(
        KNOWN_ACCOUNTS_COOKIE,
        _accounts_serializer().dumps(ids[:KNOWN_ACCOUNTS_MAX]),
        max_age=_KNOWN_ACCOUNTS_MAX_AGE,
        path="/",
        httponly=True,
        samesite="Lax",
        secure=bool(current_app.config.get("SESSION_COOKIE_SECURE")),
    )


def remember_account(response, user: User) -> None:
    ids = [i for i in _known_account_ids() if i != user.id]
    _write_known_accounts(response, [user.id, *ids])


def forget_account(response, user_id: int) -> None:
    _write_known_accounts(response, [i for i in _known_account_ids() if i != user_id])


# ---------------------------------------------------------------------------
# Per-account scope (tab/account-switch detection and browser storage namespacing)
# ---------------------------------------------------------------------------

ACCOUNT_HEADER = "X-Routine-Account"


def account_scope(user) -> str:
    """Opaque, stable identifier for ``user`` that reveals nothing (not the user id)."""
    key = current_app.config["SECRET_KEY"].encode("utf-8")
    return hmac.new(key, f"account-scope:{user.id}".encode(), hashlib.sha256).hexdigest()[:24]


def check_account_header():
    """Reject API calls made by a page that was opened for a different account.

    If account B signs in while a tab of account A is still open, the browser now
    sends B's cookie from A's tab. Pages send the scope they were rendered for, and
    a mismatch is refused so A's page can never read or write B's data.
    """
    expected = request.headers.get(ACCOUNT_HEADER)
    if not expected:
        return None
    from flask_login import current_user

    if not current_user.is_authenticated or not hmac.compare_digest(expected, account_scope(current_user)):
        from flask import jsonify

        response = jsonify({"error": "Your account session changed. Reloading…", "code": "account_changed"})
        response.status_code = 409
        return response
    return None


# ---------------------------------------------------------------------------
# Response hardening
# ---------------------------------------------------------------------------


def csp_nonce() -> str:
    if not hasattr(g, "csp_nonce"):
        g.csp_nonce = secrets.token_urlsafe(16)
    return g.csp_nonce


def apply_security_headers(response):
    headers = response.headers
    headers.setdefault("X-Content-Type-Options", "nosniff")
    headers.setdefault("X-Frame-Options", "DENY")
    headers.setdefault("Referrer-Policy", "same-origin")
    headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
    headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
    if response.mimetype == "text/html":
        headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; "
            f"script-src 'self' 'nonce-{csp_nonce()}' https://www.youtube.com https://s.ytimg.com; "
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' data: https://fonts.gstatic.com; "
            "img-src 'self' data: blob: https:; "
            "media-src 'self' blob: https:; "
            "frame-src https://www.youtube.com https://www.youtube-nocookie.com; "
            "connect-src 'self'; "
            "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
        )
    # Never let authenticated pages/data (or the login page's CSRF token) sit in
    # the HTTP cache or the back/forward cache after logout.
    if request.endpoint != "static":
        headers["Cache-Control"] = "no-store, max-age=0"
        headers["Pragma"] = "no-cache"
    return response
