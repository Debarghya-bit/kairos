"""What the reminder check in static/js/notifications.js needs, in one answer."""
from datetime import timedelta

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required

from .extensions import db
from .models import FocusDay, Habit, HabitLog, Milestone, Project, Task
from .settings import get_settings
from .tasks import _client_today, agenda, last_day

bp = Blueprint("reminders", __name__, url_prefix="/api/reminders")
AHEAD = 29  # reminders can be up to 4 weeks before a task
DEADLINE_AHEAD = 14


@bp.route("")
@login_required
def reminders():
    user, today = current_user._get_current_object(), _client_today()
    soon = today, today + timedelta(days=DEADLINE_AHEAD)
    mine = Task.query.filter(Task.user_id == user.id, Task.completed.is_(False), Task.kind == "task")
    habits = Habit.query.filter(Habit.user_id == user.id, Habit.at_time.isnot(None)).all()
    done = {row[0] for row in db.session.query(HabitLog.habit_id).filter(HabitLog.habit_id.in_([h.id for h in habits]), HabitLog.day == today)}
    milestones = Milestone.query.join(Project).filter(
        Project.user_id == user.id, Project.status.in_(("planned", "active")), Milestone.done.is_(False), Milestone.due_date.between(*soon))
    focus = FocusDay.query.filter_by(user_id=user.id, day=today).first()
    return jsonify({
        "today": today.isoformat(),
        "settings": get_settings(user)["notify"],
        "tasks": agenda(user.id, today - timedelta(days=1), today + timedelta(days=AHEAD)),
        "overdue": [t.content for t in mine.filter(Task.due_date < today).order_by(Task.due_date, Task.id) if last_day(t) < today],
        "deadlines": [{"id": t.id, "content": t.content, "deadline": t.deadline.isoformat(), "priority": t.priority}
                      for t in mine.filter(Task.deadline.between(*soon)).order_by(Task.deadline, Task.id)],
        "milestones": [{"id": m.id, "title": m.title, "due_date": m.due_date.isoformat(), "project_id": m.project_id} for m in milestones.order_by(Milestone.due_date)],
        "habits": [{"id": h.id, "name": h.name, "at_time": h.at_time, "done": h.id in done} for h in habits],
        "focus_minutes": focus.minutes if focus else 0,
    })
