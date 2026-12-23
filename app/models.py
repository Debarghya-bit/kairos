from datetime import datetime, timezone

from flask_login import UserMixin
from sqlalchemy import event

from .extensions import db


def utcnow():
    """Naive UTC: SQLite drops the time zone on read."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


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
    # JSON: {"plan": {...}, "notify": {...}}; see settings.py.
    settings = db.Column(db.Text, default="{}", server_default="{}", nullable=False)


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
    project_id = db.Column(db.Integer, db.ForeignKey("project.id", ondelete="SET NULL"), nullable=True, index=True)


class Project(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False, index=True)
    title = db.Column(db.String(100), nullable=False)
    description = db.Column(db.Text, default="", nullable=False)
    status = db.Column(db.String(10), default="active", nullable=False)
    priority = db.Column(db.String(10), default="Medium", nullable=False)
    start_date = db.Column(db.Date, nullable=True)
    deadline = db.Column(db.Date, nullable=True)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)


class Milestone(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    project_id = db.Column(db.Integer, db.ForeignKey("project.id", ondelete="CASCADE"), nullable=False, index=True)
    title = db.Column(db.String(200), nullable=False)
    due_date = db.Column(db.Date, nullable=True)
    done = db.Column(db.Boolean, default=False, nullable=False)


class Task(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    content = db.Column(db.String(200), nullable=False)
    # The day the task is planned for. With start_time and end_time it is the confirmed slot; `deadline` is separate.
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
    # "task" is work to finish; "event" is a commitment that simply passes.
    kind = db.Column(db.String(5), default="task", server_default="task", nullable=False)
    # Rescheduling never changes the deadline.
    deadline = db.Column(db.Date, nullable=True)
    earliest = db.Column(db.Date, nullable=True)
    estimate = db.Column(db.Integer, nullable=True)  # minutes
    pinned = db.Column(db.Boolean, default=False, server_default="0", nullable=False)  # the planner leaves its slot alone
    project_id = db.Column(db.Integer, db.ForeignKey("project.id", ondelete="SET NULL"), nullable=True, index=True)
    after_id = db.Column(db.Integer, db.ForeignKey("task.id", ondelete="SET NULL"), nullable=True, index=True)  # waits for this task
    ref_note_id = db.Column(db.Integer, db.ForeignKey("note.id", ondelete="SET NULL"), nullable=True, index=True)  # related, not its source
    # JSON list of {"date", "start", "end"}: the later sessions of a task that was split over several slots.
    sessions = db.Column(db.Text, default="[]", server_default="[]", nullable=False)
    # JSON {every, days, until, count, skip}: refines `recurrence`; see recurrence.py.
    repeat_rule = db.Column(db.Text, default="{}", server_default="{}", nullable=False)
    # Naive UTC. NULL on tasks from before these were recorded: unknown, not zero.
    created_at = db.Column(db.DateTime, default=utcnow, nullable=True)
    completed_at = db.Column(db.DateTime, nullable=True)

    # Calendar, stats and overview all filter by (user_id, date range).
    __table_args__ = (db.Index("ix_task_user_date", "user_id", "date"),)


@event.listens_for(Task.completed, "set", active_history=True)
def _stamp_completion(task, done, before, _initiator):
    """Tasks are ticked in the calendar, in notes and by restores; this one place records when."""
    if done and before is not True:
        task.completed_at = utcnow()
    elif not done:
        task.completed_at = None


class ScheduleChange(db.Model):
    """One accepted plan: what each task's slot was and became, so it can be undone."""

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    source = db.Column(db.String(10), nullable=False)  # assisted, auto or replan
    items = db.Column(db.Text, nullable=False)  # JSON list of {task_id, title, before, after, why}
    undone_at = db.Column(db.DateTime, nullable=True)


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
    project_id = db.Column(db.Integer, db.ForeignKey("project.id", ondelete="SET NULL"), nullable=True, index=True)
    # A daily time reserves `minutes` in the plan and allows a reminder.
    at_time = db.Column(db.String(5), nullable=True)
    minutes = db.Column(db.Integer, nullable=True)
    focus_goal = db.Column(db.Integer, nullable=True)  # minutes of focus in a day that tick this habit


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


class FocusSession(db.Model):
    """One Pomodoro focus phase. FocusDay holds the day totals, also from before sessions were recorded."""

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False)
    day = db.Column(db.Date, nullable=False)
    started_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    planned = db.Column(db.Integer, nullable=False)  # minutes
    minutes = db.Column(db.Integer, default=0, nullable=False)  # measured
    status = db.Column(db.String(11), default="active", nullable=False)  # active, completed or interrupted
    task_id = db.Column(db.Integer, db.ForeignKey("task.id", ondelete="SET NULL"), nullable=True, index=True)
    project_id = db.Column(db.Integer, db.ForeignKey("project.id", ondelete="SET NULL"), nullable=True, index=True)

    __table_args__ = (db.Index("ix_focus_session_user_day", "user_id", "day"),)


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
