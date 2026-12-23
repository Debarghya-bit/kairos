import json
import re
from datetime import date, timedelta

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required
from sqlalchemy import case

from .extensions import db, json_body
from .models import Note, Task
from .note_tasks import detach_note_line, set_note_checkbox, update_note_line
from .quickadd import RECURRENCES, next_occurrence, parse_quick

bp = Blueprint("tasks", __name__, url_prefix="/api/tasks")
PRIORITIES = {"High", "Medium", "Low"}
COLORS = {"", "blue", "emerald", "amber", "crimson", "plum", "teal"}
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
MAX_REMINDERS = 5
MAX_REMINDER_MINUTES = 28 * 24 * 60
MAX_SUBTASKS = 30


def _parse_subtasks(raw):
    if not isinstance(raw, list) or len(raw) > MAX_SUBTASKS:
        raise ValueError(f"Use at most {MAX_SUBTASKS} subtasks.")
    items = []
    for item in raw:
        text = item.get("text") if isinstance(item, dict) else None
        if not isinstance(text, str) or not text.strip() or not isinstance(item.get("done", False), bool):
            raise ValueError("Each subtask needs text.")
        items.append({"text": text.strip()[:200], "done": item.get("done", False)})
    return json.dumps(items)


def _parse_reminders(raw):
    """Validate a list of 'minutes before' offsets; returns the stored JSON text."""
    if not isinstance(raw, list) or len(raw) > MAX_REMINDERS:
        raise ValueError(f"Use at most {MAX_REMINDERS} notifications.")
    offsets = set()
    for value in raw:
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= MAX_REMINDER_MINUTES:
            raise ValueError("Notification times must be 0–40320 minutes before the task.")
        offsets.add(value)
    return json.dumps(sorted(offsets))


def _task(task_id):
    return Task.query.filter_by(id=task_id, user_id=current_user.id).first()


def _note_of(task):
    """The note a task was written in, also while that note is in the trash."""
    if not task.note_id:
        return None
    return Note.query.execution_options(with_trash=True).filter_by(id=task.note_id, user_id=task.user_id).first()


def _delete(task, note):
    line = task.content, task.due_date, task.priority, task.completed
    db.session.delete(task)
    if note:
        detach_note_line(note, *line)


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
    if raw_content is not None and not isinstance(raw_content, str):
        return None, "Task content must be text."
    # A JSON null must not be stored as the text "None".
    content = (raw_content or "").strip()
    if not partial or "content" in data:
        if not content or len(content) > 200:
            return None, "Task content must be between 1 and 200 characters."

    priority = data.get("priority", existing.priority if partial else "Medium")
    if not isinstance(priority, str) or priority not in PRIORITIES:
        return None, "Priority must be High, Medium or Low."

    raw_date = data.get("date", existing.due_date.isoformat() if (partial and existing.due_date) else None)
    # Clearing the date of an existing task would hide it from every calendar view.
    if not raw_date and (not partial or "date" in data):
        return None, "A task date is required."
    try:
        due_date = date.fromisoformat(raw_date) if raw_date else None
    except (TypeError, ValueError):
        return None, "Date must use YYYY-MM-DD."

    raw_desc = data.get("description", existing.description if partial else "")
    if raw_desc is None:
        raw_desc = ""
    if not isinstance(raw_desc, str):
        return None, "Description must be text."
    description = raw_desc[:1000]

    color = data.get("color", existing.color if partial else "")
    if color is None:
        color = ""
    if not isinstance(color, str) or color not in COLORS:
        return None, "Invalid color."

    if "reminders" in data:
        try:
            reminders = _parse_reminders(data["reminders"])
        except ValueError as exc:
            return None, str(exc)
    else:
        reminders = existing.reminders if partial else "[]"

    recurrence = data.get("recurrence", existing.recurrence if partial else "") or ""
    if recurrence not in RECURRENCES:
        return None, "Unknown repeat rule."

    if "subtasks" in data:
        try:
            subtasks = _parse_subtasks(data["subtasks"])
        except ValueError as exc:
            return None, str(exc)
    else:
        subtasks = existing.subtasks if partial else "[]"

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
            start_min = min(start_min, 23 * 60 + 58)
            end_min = min(start_min + 60, 23 * 60 + 59)
            start_str, end_str = _format_minutes(start_min), _format_minutes(end_min)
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
        "reminders": reminders,
        "recurrence": recurrence,
        "subtasks": subtasks,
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
        "reminders": json.loads(task.reminders or "[]"),
        "recurrence": task.recurrence or "",
        "repeat_day": task.repeat_day,
        "subtasks": json.loads(task.subtasks or "[]"),
        "note_id": task.note_id,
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

    data, error = _payload(json_body())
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
    note = _note_of(task)
    if request.method == "DELETE":
        _delete(task, note)
        db.session.commit()
        return "", 204
    body = json_body()
    if "completed" in body and not isinstance(body["completed"], bool):
        return jsonify({"error": "Completed must be true or false."}), 400

    editable_keys = (
        "content", "priority", "date", "start_time", "end_time", "all_day", "description", "color",
        "reminders", "recurrence", "subtasks",
    )
    if any(key in body for key in editable_keys):
        data, error = _payload(body, existing=task)
        if error:
            return jsonify({"error": error}), 400
        before = task.content, task.due_date, task.priority
        if (data["due_date"], data["recurrence"]) != (task.due_date, task.recurrence):
            task.repeat_day = None
        for field, value in data.items():
            setattr(task, field, value)
        if note and before != (task.content, task.due_date, task.priority):
            update_note_line(note, *before, task)
    if "completed" in body and body["completed"] != task.completed:
        task.completed = body["completed"]
        if task.completed and task.recurrence and task.due_date:
            spawn_next(task)
        if note:
            set_note_checkbox(note, task)
    db.session.commit()
    return jsonify(_serialize(task))


def spawn_next(task, after=None):
    """Completing a repeating task schedules the next one (later than `after`, if given); the series moves to the copy."""
    subtasks = [{**item, "done": False} for item in json.loads(task.subtasks or "[]")]
    day = task.repeat_day or task.due_date.day
    due = next_occurrence(task.recurrence, task.due_date, day)
    while after and due <= after:
        due = next_occurrence(task.recurrence, due, day)
    db.session.add(Task(
        content=task.content, due_date=due,
        repeat_day=day if task.recurrence in ("monthly", "yearly") else None,
        start_time=task.start_time, end_time=task.end_time, all_day=task.all_day,
        description=task.description, color=task.color, priority=task.priority,
        reminders=task.reminders, recurrence=task.recurrence, subtasks=json.dumps(subtasks),
        user_id=task.user_id,
    ))
    # Un-ticking this one later must not create a second copy.
    task.recurrence = ""


def _client_today():
    try:
        return date.fromisoformat(str(request.args.get("today") or json_body().get("today")))
    except ValueError:
        return date.today()


@bp.route("/overdue", methods=["GET", "POST"])
@login_required
def overdue():
    """List unfinished tasks from before today, or move some of them to a date (null drops them)."""
    today = _client_today()
    late = Task.query.filter(Task.user_id == current_user.id, Task.completed.is_(False), Task.due_date < today)
    if request.method == "GET":
        return jsonify([_serialize(task) for task in late.order_by(Task.due_date, Task.id)])
    body = json_body()
    ids = body.get("ids")
    if not isinstance(ids, list) or not ids or any(type(i) is not int for i in ids):
        return jsonify({"error": "Choose at least one task."}), 400
    try:
        target = date.fromisoformat(body["date"]) if body.get("date") else None
    except (TypeError, ValueError):
        return jsonify({"error": "Date must use YYYY-MM-DD."}), 400
    if target and target < today:
        return jsonify({"error": "Choose today or a later date."}), 400
    tasks = late.filter(Task.id.in_(ids)).all()
    for task in tasks:
        note = _note_of(task)
        if task.recurrence:
            # Only this one moves or goes; the series carries on from its own schedule.
            spawn_next(task, after=target or today - timedelta(days=1))
        if target:
            old_due, task.due_date = task.due_date, target
            if note:
                update_note_line(note, task.content, old_due, task.priority, task)
        else:
            _delete(task, note)
    db.session.commit()
    return jsonify({"count": len(tasks)})


@bp.route("/parse")
@login_required
def parse():
    """Preview what quick-add will make of the typed text."""
    return jsonify(parse_quick(str(request.args.get("text") or "")[:300], _client_today()))


@bp.route("/quick", methods=["POST"])
@login_required
def quick_add():
    body = json_body()
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        return jsonify({"error": "Type a task first."}), 400
    parsed = parse_quick(text[:300], _client_today())
    data = {
        "content": parsed["content"],
        "date": parsed["date"] or body.get("date") or _client_today().isoformat(),
        "priority": parsed["priority"] or body.get("priority") or "Medium",
        "recurrence": parsed["recurrence"],
        "all_day": parsed["start_time"] is None,
        "start_time": parsed["start_time"],
        "end_time": parsed["end_time"],
        # All-day quick adds never had a reminder; a typed time gets the calendar's 10-minute default.
        "reminders": [] if parsed["start_time"] is None else [10],
    }
    payload, error = _payload(data)
    if error:
        return jsonify({"error": error}), 400
    task = Task(**payload, user_id=current_user.id)
    db.session.add(task)
    db.session.commit()
    return jsonify(_serialize(task)), 201
