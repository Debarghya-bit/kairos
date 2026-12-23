"""Focus time: minutes per day, and the sessions they were spent in."""
from datetime import date, timedelta

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required
from sqlalchemy.dialects.sqlite import insert

from .extensions import db, json_body
from .models import FocusDay, FocusSession, Habit, HabitLog, Project, Task

bp = Blueprint("focus", __name__, url_prefix="/api")
DAY_MINUTES = 24 * 60


def close_open_sessions(user_id=None):
    """A session still open when Kairos starts, or when the next one starts, was cut off. One that ran for less than a minute is dropped."""
    rows = FocusSession.query.filter_by(status="active")
    if user_id is not None:
        rows = rows.filter_by(user_id=user_id)
    rows.filter(FocusSession.minutes == 0).delete()
    rows.update({"status": "interrupted"})
    db.session.commit()


def _serialize(row, titles):
    return {
        "id": row.id, "day": row.day.isoformat(), "started_at": row.started_at.isoformat() + "Z", "planned": row.planned,
        "minutes": row.minutes, "status": row.status, "task_id": row.task_id, "project_id": row.project_id,
        "task": titles[Task].get(row.task_id), "project": titles[Project].get(row.project_id),
    }


def sessions_json(rows):
    rows, titles = list(rows), {}
    for model, key, name in ((Task, "task_id", Task.content), (Project, "project_id", Project.title)):
        ids = {getattr(row, key) for row in rows} - {None}
        titles[model] = dict(db.session.query(model.id, name).filter(model.id.in_(ids)).all()) if ids else {}
    return [_serialize(row, titles) for row in rows]


def _owned(model, value):
    if value is None:
        return None
    row = model.query.filter_by(id=value, user_id=current_user.id).first() if type(value) is int else None
    if row is None:
        raise ValueError(f"{model.__name__} not found.")
    return row


@bp.route("/stats/focus", methods=["POST"])
@login_required
def log_focus():
    """Add measured focus minutes to a day, and to the session they were spent in."""
    body = json_body()
    minutes = body.get("minutes")
    try:
        day = date.fromisoformat(str(body.get("date")))
    except ValueError:
        return jsonify({"error": "Date must use YYYY-MM-DD."}), 400
    if type(minutes) is not int or not 1 <= minutes <= DAY_MINUTES:
        return jsonify({"error": "Minutes must be 1 to 1440."}), 400
    session = None
    if body.get("session_id") is not None:
        session = FocusSession.query.filter_by(id=body["session_id"], user_id=current_user.id).first() if type(body["session_id"]) is int else None
        if session is None:
            return jsonify({"error": "Focus session not found."}), 404
    # One statement, so that two windows saving at once both count.
    row = insert(FocusDay).values(user_id=current_user.id, day=day, minutes=minutes)
    db.session.execute(row.on_conflict_do_update(
        index_elements=["user_id", "day"], set_={"minutes": db.func.min(DAY_MINUTES, FocusDay.minutes + row.excluded.minutes)}))
    if session:
        session.minutes = FocusSession.minutes + minutes
    total = db.session.query(FocusDay.minutes).filter_by(user_id=current_user.id, day=day).scalar()
    # Habits with a focus goal are ticked when the day reaches it; only then, so that they can be unticked by hand.
    for habit in Habit.query.filter(Habit.user_id == current_user.id, Habit.focus_goal > total - minutes, Habit.focus_goal <= total):
        db.session.execute(insert(HabitLog).values(habit_id=habit.id, day=day).on_conflict_do_nothing())
    db.session.commit()
    return jsonify({"minutes": total})


@bp.route("/focus", methods=["GET", "POST"])
@login_required
def sessions():
    if request.method == "GET":
        try:
            start, end = (date.fromisoformat(request.args.get(key, "")) for key in ("start", "end"))
        except ValueError:
            return jsonify({"error": "Start and end must use YYYY-MM-DD."}), 400
        rows = FocusSession.query.filter(
            FocusSession.user_id == current_user.id, FocusSession.day.between(start, min(end, start + timedelta(days=400)))
        ).order_by(FocusSession.id.desc()).limit(500)
        return jsonify(sessions_json(rows))
    body = json_body()
    planned = body.get("planned")
    if type(planned) is not int or not 1 <= planned <= DAY_MINUTES:
        return jsonify({"error": "Planned minutes must be 1 to 1440."}), 400
    try:
        day = date.fromisoformat(str(body.get("date")))
        task, project = _owned(Task, body.get("task_id")), _owned(Project, body.get("project_id"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    close_open_sessions(current_user.id)
    row = FocusSession(user_id=current_user.id, day=day, planned=planned, task_id=task.id if task else None,
                       project_id=task.project_id if task else project.id if project else None)
    db.session.add(row)
    db.session.commit()
    return jsonify(sessions_json([row])[0]), 201


@bp.route("/focus/<int:session_id>", methods=["PATCH"])
@login_required
def finish(session_id):
    row = FocusSession.query.filter_by(id=session_id, user_id=current_user.id).first()
    if not row:
        return jsonify({"error": "Focus session not found."}), 404
    status = json_body().get("status")
    if status not in ("completed", "interrupted"):
        return jsonify({"error": "Status must be completed or interrupted."}), 400
    if row.minutes == 0 and status == "interrupted":  # stopped at once: nothing was measured
        db.session.delete(row)
        db.session.commit()
        return jsonify(None)
    row.status = status
    db.session.commit()
    return jsonify(sessions_json([row])[0])


def focus_by_task(task_ids):
    """{task id: measured focus minutes}."""
    rows = db.session.query(FocusSession.task_id, db.func.sum(FocusSession.minutes)).filter(FocusSession.task_id.in_(task_ids))
    return dict(rows.group_by(FocusSession.task_id).all()) if task_ids else {}
