from urllib.parse import urlparse

from flask import Blueprint, current_app, flash, jsonify, make_response, redirect, render_template, request, url_for
from flask_login import current_user, login_required
from werkzeug.security import check_password_hash, generate_password_hash

from windows import site_blocker

from .backup import auto_backup
from .extensions import db, json_body, limiter, login_manager
from .models import Note, User
from .security import (
    MAX_PASSWORD_LENGTH,
    attempts_before_lock,
    clear_failures,
    end_other_sessions,
    end_session,
    forget_account,
    known_accounts,
    lock_remaining,
    mark_session_closing,
    record_failure,
    remember_account,
    start_session,
    throttle_keys,
)

bp = Blueprint("auth", __name__)
# Hash checked when the username does not exist, so a failed login takes the same
# time either way and does not reveal which usernames are registered. Stored rather
# than computed because one hash costs ~0.1 s of every launch; it must use the same
# scrypt settings as real passwords (tests/test_auth_security.py checks that).
_DUMMY_PASSWORD_HASH = (
    "scrypt:32768:8:1$7DKBp59bKVX3w7dO$"
    "935ac711e711f97392190c6e70193136be20d004738b6657c3a27f3765f985b9"
    "30ed56c9543d00aa0d1ecd98a0fca0750b5a6939c19cfbf825c4fca4fe80637e"
)
_GENERIC_LOGIN_ERROR = "We could not sign you in with those details."


@login_manager.user_loader
def load_user(user_id):
    try:
        uid = int(user_id)
    except (TypeError, ValueError):
        return None
    return db.session.get(User, uid)


def _safe_next(value):
    """Only allow same-site relative paths (blocks //evil, /\\evil, schemes, CR/LF)."""
    if not value or not isinstance(value, str) or len(value) > 512:
        return None
    if not value.startswith("/") or value.startswith("//") or "\\" in value:
        return None
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        return None
    parsed = urlparse(value)
    if parsed.scheme or parsed.netloc:
        return None
    return value


GENDERS = {"female", "male"}


def _validate_signup(username, password, confirmation, gender):
    if not username or not password or not confirmation:
        return "Enter a username, password and confirmation."
    if gender not in GENDERS:
        return "Select your gender."
    if not 3 <= len(username) <= 32 or not username.isascii() or not username.replace("_", "").isalnum():
        return "Use 3–32 letters, numbers or underscores for your username."
    return _password_error(password, confirmation)


def _password_error(password, confirmation):
    if len(password) < 8:
        return "Use a password with at least 8 characters."
    if len(password) > MAX_PASSWORD_LENGTH:
        return f"Use a password with at most {MAX_PASSWORD_LENGTH} characters."
    if password != confirmation:
        return "Passwords do not match."
    return None


def _wants_json():
    return request.accept_mimetypes.best == "application/json"


def _lock_message(seconds):
    if seconds >= 120:
        minutes = (seconds + 59) // 60
        return f"Too many incorrect attempts. Sign-in is paused for {minutes} minutes."
    return f"Too many incorrect attempts. Sign-in is paused for {seconds} seconds."


def _account_tiles():
    tiles = []
    for user in known_accounts():
        tiles.append({"username": user.username, "lock": lock_remaining(throttle_keys(user.username))})
    return tiles


def _render_login(status=200, *, error=None, lock=0, selected=None):
    accounts = _account_tiles()
    device_lock = max(lock, lock_remaining(throttle_keys("")))
    return (
        render_template(
            "login.html",
            accounts=accounts,
            device_lock=device_lock,
            login_error=error,
            selected_account=selected,
        ),
        status,
    )


def _login_failure(status, error, *, lock=0, attempts_left=None, username=""):
    if _wants_json():
        payload = {"ok": False, "error": error}
        if lock:
            payload.update(locked=True, retry_after=lock)
        if attempts_left is not None:
            payload["attempts_left"] = attempts_left
        response = jsonify(payload)
        response.status_code = status
    else:
        response = make_response(*_render_login(status, error=error, lock=lock, selected=username or None))
    if lock:
        response.headers["Retry-After"] = str(lock)
    return response


@bp.route("/")
@login_required
def home():
    return render_template("index.html", name=current_user.username, gender=current_user.gender or "")


@bp.route("/login", methods=["GET", "POST"])
@limiter.limit("12 per minute", methods=["POST"])
def login():
    if request.method == "GET":
        if current_user.is_authenticated:
            return redirect(url_for("auth.home"))
        return _render_login()

    # A POST always authenticates from scratch, even if a session already exists:
    # choosing an account on the login screen must never skip the password.
    username = (request.form.get("username") or "").strip()
    password = request.form.get("password") or ""
    if not username or not password:
        return _login_failure(400, "Enter both your username and password.", username=username)
    if len(username) > 64 or len(password) > MAX_PASSWORD_LENGTH:
        return _login_failure(400, _GENERIC_LOGIN_ERROR, username=username)

    keys = throttle_keys(username)
    locked_for = lock_remaining(keys)
    if locked_for:
        # Do not even evaluate the password while locked.
        return _login_failure(429, _lock_message(locked_for), lock=locked_for, username=username)

    user = User.query.filter_by(username=username).first()
    password_ok = check_password_hash(user.password if user else _DUMMY_PASSWORD_HASH, password)
    if not user or not password_ok:
        locked_for = record_failure(keys)
        if locked_for:
            return _login_failure(429, _lock_message(locked_for), lock=locked_for, username=username)
        left = attempts_before_lock(keys)
        hint = f" {left} attempt{'s' if left != 1 else ''} left before sign-in is paused."
        return _login_failure(401, _GENERIC_LOGIN_ERROR + hint, attempts_left=left, username=username)

    clear_failures(keys)
    if current_user.is_authenticated:
        end_session()
    start_session(user)
    target = _safe_next(request.args.get("next")) or url_for("auth.home")
    if _wants_json():
        response = jsonify({"ok": True, "redirect": target})
    else:
        response = redirect(target)
    remember_account(response, user)
    return response


@bp.route("/quick-add")
def quick_add_box():
    """The small box behind the desktop app's global hotkey."""
    return render_template("quick.html")


@bp.route("/login/forget", methods=["POST"])
@limiter.limit("30 per minute")
def forget():
    """Remove an account tile from this device's login screen (data is untouched)."""
    username = (request.form.get("username") or "").strip()
    user = User.query.filter_by(username=username).first() if username else None
    response = jsonify({"ok": True}) if _wants_json() else redirect(url_for("auth.login"))
    if user is not None:
        forget_account(response, user.id)
    return response


@bp.route("/signup", methods=["POST"])
@limiter.limit("5 per hour")
def signup():
    username = (request.form.get("username") or "").strip()
    password = request.form.get("password") or ""
    gender = request.form.get("gender") or ""
    error = _validate_signup(username, password, request.form.get("confirm_password") or "", gender)
    if error or User.query.filter_by(username=username).first():
        flash(error or "We could not create that account.", "error")
        return redirect(url_for("auth.login", mode="signup"))
    user = User(username=username, password=generate_password_hash(password, method="scrypt"), gender=gender)
    db.session.add(user)
    db.session.flush()
    db.session.add(Note(title="Welcome", content="Start with one small task.", user_id=user.id, migrated_md=True))
    db.session.commit()
    if current_user.is_authenticated:
        end_session()
    start_session(user)
    response = redirect(url_for("auth.home"))
    remember_account(response, user)
    return response


@bp.app_errorhandler(429)
def too_many_requests(_error):
    message = "Too many attempts. Wait a while and try again."
    if request.endpoint == "auth.signup":  # a sent form: a page of its own would have no way back
        flash(message, "error")
        return redirect(url_for("auth.login", mode="signup"))
    return jsonify({"error": message}), 429


@bp.route("/profile/gender", methods=["POST"])
@login_required
def set_gender():
    """Set or change the signed-in user's gender (first-run prompt and Settings)."""
    gender = request.form.get("gender") or json_body().get("gender")
    if not isinstance(gender, str) or gender not in GENDERS:
        if _wants_json() or request.is_json:
            return jsonify({"error": "Select female or male."}), 400
        return redirect(url_for("auth.home"))
    current_user.gender = gender
    db.session.commit()
    if _wants_json() or request.is_json:
        return jsonify({"ok": True, "gender": gender})
    return redirect(url_for("auth.home"))


@bp.route("/profile/password", methods=["POST"])
@login_required
@limiter.limit("12 per minute")
def change_password():
    """Change the signed-in user's password; the current one must be given again."""
    body = json_body()
    current, new, confirmation = (body.get(k) for k in ("current_password", "new_password", "confirm_password"))
    if not all(isinstance(v, str) and v for v in (current, new, confirmation)):
        return jsonify({"error": "Enter your current password, then the new one twice."}), 400
    error = _password_error(new, confirmation)
    if error:
        return jsonify({"error": error}), 400

    # Same counters as the login screen, so an unlocked page can't be used to
    # guess the password without limit.
    keys = throttle_keys(current_user.username)
    locked_for = lock_remaining(keys)
    if not locked_for:
        if len(current) <= MAX_PASSWORD_LENGTH and check_password_hash(current_user.password, current):
            if new == current:
                return jsonify({"error": "Choose a password different from your current one."}), 400
            current_user.password = generate_password_hash(new, method="scrypt")
            end_other_sessions()
            db.session.commit()
            clear_failures(keys)
            return jsonify({"ok": True})
        locked_for = record_failure(keys)
    if locked_for:
        response = jsonify({"error": _lock_message(locked_for)})
        response.headers["Retry-After"] = str(locked_for)
        return response, 429
    left = attempts_before_lock(keys)
    return jsonify({"error": f"Your current password is incorrect. {left} attempt{'s' if left != 1 else ''} left."}), 400


@bp.route("/logout", methods=["POST"])
def logout():
    # Works even if the session already expired, so the button never errors.
    end_session()
    try:
        site_blocker.stop()  # nobody is left signed in to press Stop
    except OSError:
        current_app.logger.exception("Website blocking could not be stopped at sign-out")
    return redirect(url_for("auth.login"))


@bp.route("/api/auth/heartbeat", methods=["POST"])
@login_required
def heartbeat():
    """Keeps the server-side session alive while a page is open, and makes the daily backup when it is due."""
    auto_backup(current_user._get_current_object())
    return ("", 204)


@bp.route("/api/auth/closing", methods=["POST"])
def closing():
    """Sent with navigator.sendBeacon when the last open page is closed."""
    if current_user.is_authenticated:
        mark_session_closing()
    return ("", 204)
