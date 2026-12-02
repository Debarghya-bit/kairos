from urllib.parse import urljoin, urlparse

from flask import Blueprint, flash, redirect, render_template, request, url_for
from flask_login import current_user, login_required, login_user, logout_user
from werkzeug.security import check_password_hash, generate_password_hash

from .extensions import db, limiter, login_manager
from .models import Note, User

bp = Blueprint("auth", __name__)


@login_manager.user_loader
def load_user(user_id):
    return db.session.get(User, int(user_id))


def _safe_next(value):
    if not value:
        return None
    target = urlparse(urljoin(request.host_url, value))
    return value if target.scheme in {"http", "https"} and target.netloc == request.host else None


def _validate_signup(username, password, confirmation):
    if not username or not password or not confirmation:
        return "Enter a username, password and confirmation."
    if not 3 <= len(username) <= 32 or not username.replace("_", "").isalnum():
        return "Use 3–32 letters, numbers or underscores for your username."
    if len(password) < 8:
        return "Use a password with at least 8 characters."
    if password != confirmation:
        return "Passwords do not match."
    return None


@bp.route("/")
@login_required
def home():
    return render_template("index.html", name=current_user.username)


@bp.route("/login", methods=["GET", "POST"])
@limiter.limit("8 per minute", methods=["POST"])
def login():
    if current_user.is_authenticated:
        return redirect(url_for("auth.home"))
    if request.method == "POST":
        username = (request.form.get("username") or "").strip()
        password = request.form.get("password") or ""
        user = User.query.filter_by(username=username).first()
        if not user or not check_password_hash(user.password, password):
            flash("We could not sign you in with those details.", "error")
        else:
            login_user(user)
            return redirect(_safe_next(request.args.get("next")) or url_for("auth.home"))
    return render_template("login.html")


@bp.route("/signup", methods=["POST"])
@limiter.limit("5 per hour")
def signup():
    username = (request.form.get("username") or "").strip()
    password = request.form.get("password") or ""
    error = _validate_signup(username, password, request.form.get("confirm_password") or "")
    if error or User.query.filter_by(username=username).first():
        flash(error or "We could not create that account.", "error")
        return redirect(url_for("auth.login"))
    user = User(username=username, password=generate_password_hash(password, method="scrypt"))
    db.session.add(user)
    db.session.flush()
    db.session.add(Note(title="Welcome", content="<p>Start with one small task.</p>", user_id=user.id))
    db.session.commit()
    login_user(user)
    return redirect(url_for("auth.home"))


@bp.route("/logout", methods=["POST"])
@login_required
def logout():
    logout_user()
    return redirect(url_for("auth.login"))
