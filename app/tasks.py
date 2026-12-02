import re
from datetime import date

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required
from sqlalchemy import case

from .extensions import db
from .models import Task

bp = Blueprint("tasks", __name__, url_prefix="/api/tasks")
PRIORITIES = {"High", "Medium", "Low"}
COLORS = {"", "blue", "emerald", "amber", "crimson", "plum", "teal"}
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def _task(task_id):
    return Task.query.filter_by(id=task_id, user_id=current_user.id).first()


def _parse_time(raw):
    if raw is None or raw == "":
        return None, None
    if not isinstance(raw, str):
        raise ValueError("Time must use HH:MM.")
    match = TIME_RE.match(raw.strip())
    if not match:
        raise ValueError("Time must use HH:MM.")
    hh, mm = int(match.group(1)), int(match.group(2))
    return hh * 60 + mm, f"{hh:02d}:{mm:02d}"


def _format_minutes(total_minutes):
    hh, mm = divmod(total_minutes, 60)
    return f"{hh:02d}:{mm:02d}"


def _payload(data, existing=None):
    partial = existing is not None
    raw_content = data.get("content", existing.content if partial else "")
    content = str(raw_content).strip()
    if not partial or "content" in data:
        if not content or len(content) > 200:
            return None, "Task content must be between 1 and 200 characters."

    priority = data.get("priority", existing.priority if partial else "Medium")
    if priority not in PRIORITIES:
        return None, "Priority must be High, Medium or Low."

    raw_date = data.get("date", existing.due_date.isoformat() if (partial and existing.due_date) else None)
    if not raw_date and not partial:
        return None, "A task date is required."
    try:
        due_date = date.fromisoformat(raw_date) if raw_date else None
    except (TypeError, ValueError):
        return None, "Date must use YYYY-MM-DD."

    raw_desc = data.get("description", existing.description if partial else "")
    if raw_desc is None:
        raw_desc = ""
    description = str(raw_desc)[:1000]

    color = data.get("color", existing.color if partial else "")
    if color is None:
        color = ""
    if color not in COLORS:
        return None, "Invalid color."

    # Time & all-day resolution
    if "all_day" in data and not isinstance(data["all_day"], bool):
        return None, "all_day must be true or false."

    has_start_key = "start_time" in data
    has_end_key = "end_time" in data
    raw_start = data["start_time"] if has_start_key else (existing.start_time if partial else None)
    raw_end = data["end_time"] if has_end_key else (existing.end_time if partial else None)

    try:
        start_min, start_str = _parse_time(raw_start)
        end_min, end_str = _parse_time(raw_end)
    except ValueError as exc:
        return None, str(exc)

    if "all_day" in data:
        all_day = data["all_day"]
        if all_day:
            start_str, end_str = None, None
        elif start_str is None:
            return None, "Start time is required for timed events."
    elif has_start_key:
        all_day = start_str is None
        if all_day:
            end_str = None
    elif partial:
        all_day = existing.all_day
        if all_day:
            start_str, end_str = None, None
    else:
        all_day = True

    if not all_day:
        if start_min is None:
            return None, "Start time is required for timed events."
        if end_min is None:
            end_min = min(start_min + 60, 23 * 60 + 59)
            end_str = _format_minutes(end_min)
        if end_min <= start_min:
            return None, "End time must be after start time."

    return {
        "content": content,
        "priority": priority,
        "due_date": due_date,
        "start_time": start_str,
        "end_time": end_str,
        "all_day": all_day,
        "description": description,
        "color": color,
    }, None


def _serialize(task):
    return {
        "id": task.id,
        "content": task.content,
        "date": task.due_date.isoformat() if task.due_date else None,
        "start_time": task.start_time,
        "end_time": task.end_time,
        "all_day": bool(task.all_day),
        "description": task.description or "",
        "color": task.color or "",
        "priority": task.priority,
        "completed": task.completed,
    }


@bp.route("", methods=["GET", "POST"])
@login_required
def collection():
    if request.method == "GET":
        raw_date = request.args.get("date")
        raw_start = request.args.get("start")
        raw_end = request.args.get("end")
        query = Task.query.filter_by(user_id=current_user.id)

        if raw_date:
            try:
                selected = date.fromisoformat(raw_date)
            except ValueError:
                return jsonify({"error": "Date must use YYYY-MM-DD."}), 400
            query = query.filter_by(due_date=selected)
        elif raw_start or raw_end:
            if not (raw_start and raw_end):
                return jsonify({"error": "Both start and end dates are required."}), 400
            try:
                start_d = date.fromisoformat(raw_start)
                end_d = date.fromisoformat(raw_end)
            except ValueError:
                return jsonify({"error": "Start and end must use YYYY-MM-DD."}), 400
            query = query.filter(Task.due_date.between(start_d, end_d))

        prio_order = case((Task.priority == "High", 1), (Task.priority == "Medium", 2), else_=3)
        tasks = query.order_by(
            Task.due_date.asc(),
            Task.all_day.desc(),
            case((Task.start_time.is_(None), 1), else_=0),
            Task.start_time.asc(),
            prio_order,
            Task.id.desc(),
        ).all()
        return jsonify([_serialize(task) for task in tasks])

    data, error = _payload(request.get_json(silent=True) or {})
    if error:
        return jsonify({"error": error}), 400
    task = Task(**data, user_id=current_user.id)
    db.session.add(task)
    db.session.commit()
    return jsonify(_serialize(task)), 201


@bp.route("/<int:task_id>", methods=["PATCH", "DELETE"])
@login_required
def detail(task_id):
    task = _task(task_id)
    if not task:
        return jsonify({"error": "Task not found."}), 404
    if request.method == "DELETE":
        db.session.delete(task)
        db.session.commit()
        return "", 204
    body = request.get_json(silent=True) or {}
    if "completed" in body and not isinstance(body["completed"], bool):
        return jsonify({"error": "Completed must be true or false."}), 400

    editable_keys = ("content", "priority", "date", "start_time", "end_time", "all_day", "description", "color")
    if any(key in body for key in editable_keys):
        data, error = _payload(body, existing=task)
        if error:
            return jsonify({"error": error}), 400
        for field, value in data.items():
            setattr(task, field, value)
    if "completed" in body:
        task.completed = body["completed"]
    db.session.commit()
    return jsonify(_serialize(task))
