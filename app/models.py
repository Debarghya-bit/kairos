from datetime import datetime, timezone

from flask_login import UserMixin

from .extensions import db


class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(32), unique=True, nullable=False, index=True)
    password = db.Column(db.String(255), nullable=False)
    # "female" / "male"; NULL for accounts created before gender was required.
    gender = db.Column(db.String(10), nullable=True)
    # Typical lengths the user entered for the cycle tracker (used until history exists).
    cycle_len = db.Column(db.Integer, nullable=True)
    period_len = db.Column(db.Integer, nullable=True)
    # Website blocker list, one domain per line.
    blocked_sites = db.Column(db.Text, default="", server_default="", nullable=False)
    # Automatic backups: the backup password locked to this Windows account, and the on/off switch.
    auto_backup_key = db.Column(db.LargeBinary, nullable=True)
    auto_backup_on = db.Column(db.Boolean, default=False, server_default="0", nullable=False)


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
    # Set while the note is in the trash. Queries skip such notes; see _hide_trash in notes/models.py.
    deleted_at = db.Column(db.DateTime(timezone=True), nullable=True)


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
    # JSON list of minutes before the task (all-day tasks count from 09:00 on the day).
    reminders = db.Column(db.Text, default="[]", nullable=False)
    # "", daily, weekdays, weekly, monthly, yearly: completing it creates the next copy.
    recurrence = db.Column(db.String(10), default="", nullable=False)
    # Day of the month a monthly/yearly series started on; short months only move that one copy.
    repeat_day = db.Column(db.Integer, nullable=True)
    # JSON list of {"text": str, "done": bool}.
    subtasks = db.Column(db.Text, default="[]", nullable=False)
    # Set for tasks written as "- [ ] text @YYYY-MM-DD" in a note; the note is the source.
    note_id = db.Column(db.Integer, db.ForeignKey("note.id", ondelete="SET NULL"), nullable=True, index=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)

    # Calendar, stats and overview all filter by (user_id, date range).
    __table_args__ = (db.Index("ix_task_user_date", "user_id", "date"),)


class CycleDay(db.Model):
    """One logged day of the menstrual cycle tracker (flow, symptoms, mood, note)."""

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False, index=True)
    day = db.Column(db.Date, nullable=False)
    flow = db.Column(db.String(10), default="", nullable=False)
    symptoms = db.Column(db.Text, default="[]", nullable=False)
    mood = db.Column(db.String(12), default="", nullable=False)
    note = db.Column(db.String(500), default="", nullable=False)

    __table_args__ = (db.UniqueConstraint("user_id", "day", name="uq_cycle_day_user_day"),)


class Habit(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False, index=True)
    name = db.Column(db.String(60), nullable=False)
    created_at = db.Column(db.Date, nullable=False)


class HabitLog(db.Model):
    """One day a habit was done."""

    id = db.Column(db.Integer, primary_key=True)
    habit_id = db.Column(db.Integer, db.ForeignKey("habit.id", ondelete="CASCADE"), nullable=False, index=True)
    day = db.Column(db.Date, nullable=False)

    __table_args__ = (db.UniqueConstraint("habit_id", "day", name="uq_habit_log_day"),)


class FocusDay(db.Model):
    """Minutes of Pomodoro focus on one day."""

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False, index=True)
    day = db.Column(db.Date, nullable=False)
    minutes = db.Column(db.Integer, default=0, nullable=False)

    __table_args__ = (db.UniqueConstraint("user_id", "day", name="uq_focus_day_user_day"),)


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
