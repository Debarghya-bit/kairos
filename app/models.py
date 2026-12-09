from datetime import datetime, timezone

from flask_login import UserMixin

from .extensions import db


class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(32), unique=True, nullable=False, index=True)
    password = db.Column(db.String(255), nullable=False)


class Note(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    title = db.Column(db.String(100), default="Untitled note", nullable=False)
    content = db.Column(db.Text, default="", nullable=False)
    updated_at = db.Column(db.DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)
    folder_id = db.Column(db.Integer, db.ForeignKey("folder.id", ondelete="SET NULL"), nullable=True, index=True)
    pinned = db.Column(db.Boolean, default=False, nullable=False)
    created_at = db.Column(db.DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False)
    aliases = db.Column(db.Text, default="[]", nullable=False)
    legacy_html = db.Column(db.Text, nullable=True)
    migrated_md = db.Column(db.Boolean, default=True, nullable=False)


class Task(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    content = db.Column(db.String(200), nullable=False)
    due_date = db.Column("date", db.Date, nullable=True, index=True)
    start_time = db.Column(db.String(5), nullable=True)
    end_time = db.Column(db.String(5), nullable=True)
    all_day = db.Column(db.Boolean, default=True, nullable=False)
    description = db.Column(db.Text, default="", nullable=False)
    color = db.Column(db.String(20), default="", nullable=False)
    priority = db.Column(db.String(10), default="Medium", nullable=False)
    completed = db.Column(db.Boolean, default=False, nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)

    # Calendar, stats and overview all filter by (user_id, date range).
    __table_args__ = (db.Index("ix_task_user_date", "user_id", "date"),)


class AuthSession(db.Model):
    """Server-side record of one signed-in browser session.

    The browser only holds a random token (inside the signed, HttpOnly session
    cookie); the server stores its SHA-256 digest. A session is valid only while a
    row exists, so deleting rows (logout, expiry, app restart) revokes access even
    if an old cookie is replayed.
    """

    __tablename__ = "auth_session"
    # Timestamps in these tables are naive UTC (SQLite drops tzinfo on read).

    token_hash = db.Column(db.String(64), primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at = db.Column(db.DateTime, nullable=False)
    last_seen = db.Column(db.DateTime, nullable=False)
    # Set when the last open page signals it is closing; cleared by later activity.
    closing_at = db.Column(db.DateTime, nullable=True)


class LoginThrottle(db.Model):
    """Consecutive failed sign-in attempts for one key (an account name or a client).

    Stored server-side so the counter survives page refreshes, app restarts and
    switching between accounts on the login screen.
    """

    __tablename__ = "login_throttle"

    key = db.Column(db.String(160), primary_key=True)
    failures = db.Column(db.Integer, default=0, nullable=False)
    locked_until = db.Column(db.DateTime, nullable=True)
    last_failure = db.Column(db.DateTime, nullable=True)
