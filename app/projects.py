"""Projects group the tasks, notes, habits and focus time that already exist; they hold no copies."""
from datetime import date

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required
from sqlalchemy import case, func

from .extensions import db, json_body
from .focus import sessions_json
from .models import FocusSession, Habit, Milestone, Note, Project, Task
from .tasks import PRIORITIES, _serialize as task_json

bp = Blueprint("projects", __name__, url_prefix="/api/projects")
STATUSES = ("planned", "active", "paused", "done")
MAX_MILESTONES = 100


def _day(value, name):
    try:
        return date.fromisoformat(value) if value else None
    except (TypeError, ValueError):
        raise ValueError(f"{name} must use YYYY-MM-DD.") from None


def clean_project(data, project=None):
    """The fields of a project, or ValueError with what is wrong."""
    def value(key, default):
        return data.get(key, getattr(project, key) if project else default)

    title, description = value("title", ""), value("description", "") or ""
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 100:
        raise ValueError("Give the project a title of up to 100 characters.")
    if not isinstance(description, str):
        raise ValueError("The description must be text.")
    status, priority = value("status", "active"), value("priority", "Medium")
    if status not in STATUSES or priority not in PRIORITIES:
        raise ValueError("Unknown status or priority.")
    days = [_day(data[key], name) if key in data else getattr(project, key, None)
            for key, name in (("start_date", "The start date"), ("deadline", "The deadline"))]
    if all(days) and days[1] < days[0]:
        raise ValueError("The deadline is before the start date.")
    return {"title": title.strip(), "description": description[:5000], "status": status, "priority": priority,
            "start_date": days[0], "deadline": days[1]}


def clean_milestone(data, milestone=None):
    title = data.get("title", milestone.title if milestone else "")
    done = data.get("done", milestone.done if milestone else False)
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 200:
        raise ValueError("Give the milestone a title of up to 200 characters.")
    if not isinstance(done, bool):
        raise ValueError("Done must be true or false.")
    due = _day(data["due_date"], "The date") if "due_date" in data else getattr(milestone, "due_date", None)
    return {"title": title.strip(), "due_date": due, "done": done}


def milestone_json(row):
    return {"id": row.id, "project_id": row.project_id, "title": row.title, "done": row.done,
            "due_date": row.due_date.isoformat() if row.due_date else None}


def project_list(user_id):
    """Every project with its progress: the finished share of its tasks and milestones. Events, and repeating tasks still to come, are not counted."""
    tasks = {row[0]: row[1:] for row in db.session.query(
        Task.project_id, func.count(), func.sum(case((Task.completed, 1), else_=0))
    ).filter(Task.user_id == user_id, Task.project_id.isnot(None), Task.kind == "task", Task.recurrence == "").group_by(Task.project_id)}
    steps = {row[0]: row[1:] for row in db.session.query(
        Milestone.project_id, func.count(), func.sum(case((Milestone.done, 1), else_=0))
    ).join(Project).filter(Project.user_id == user_id).group_by(Milestone.project_id)}
    focus = dict(db.session.query(FocusSession.project_id, func.sum(FocusSession.minutes)).filter(
        FocusSession.user_id == user_id, FocusSession.project_id.isnot(None)).group_by(FocusSession.project_id).all())
    items = []
    for p in Project.query.filter_by(user_id=user_id).order_by(Project.id):
        (total, done), (marks, reached) = tasks.get(p.id, (0, 0)), steps.get(p.id, (0, 0))
        items.append({
            "id": p.id, "title": p.title, "description": p.description, "status": p.status, "priority": p.priority,
            "start_date": p.start_date.isoformat() if p.start_date else None,
            "deadline": p.deadline.isoformat() if p.deadline else None,
            "tasks": total, "tasks_done": done, "milestones": marks, "milestones_done": reached,
            "progress": round((done + reached) / (total + marks) * 100) if total + marks else None,
            "focus_minutes": focus.get(p.id, 0),
        })
    order = {"active": 0, "planned": 1, "paused": 2, "done": 3}
    items.sort(key=lambda p: (order[p["status"]], p["deadline"] or "9999", p["id"]))
    return items


def _project(project_id):
    return Project.query.filter_by(id=project_id, user_id=current_user.id).first()


def _missing():
    return jsonify({"error": "Project not found."}), 404


@bp.route("", methods=["GET", "POST"])
@login_required
def collection():
    if request.method == "GET":
        return jsonify(project_list(current_user.id))
    try:
        project = Project(**clean_project(json_body()), user_id=current_user.id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    db.session.add(project)
    db.session.commit()
    return jsonify(next(p for p in project_list(current_user.id) if p["id"] == project.id)), 201


@bp.route("/<int:project_id>", methods=["GET", "PATCH", "DELETE"])
@login_required
def detail(project_id):
    project = _project(project_id)
    if not project:
        return _missing()
    if request.method == "DELETE":  # its tasks, notes and habits stay, without a project
        db.session.delete(project)
        db.session.commit()
        return "", 204
    if request.method == "PATCH":
        try:
            fields = clean_project(json_body(), project)
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        for key, value in fields.items():
            setattr(project, key, value)
        db.session.commit()
    tasks = Task.query.filter_by(project_id=project.id, user_id=current_user.id).order_by(Task.completed, Task.due_date, Task.id)
    notes = db.session.query(Note.id, Note.title).filter(
        Note.project_id == project.id, Note.user_id == current_user.id, Note.deleted_at.is_(None)).order_by(Note.updated_at.desc())
    habits = db.session.query(Habit.id, Habit.name).filter_by(project_id=project.id, user_id=current_user.id)
    sessions = FocusSession.query.filter_by(project_id=project.id, user_id=current_user.id).order_by(FocusSession.id.desc()).limit(20)
    return jsonify({
        **next(p for p in project_list(current_user.id) if p["id"] == project.id),
        "task_list": [task_json(t) for t in tasks],
        "milestone_list": [milestone_json(m) for m in Milestone.query.filter_by(project_id=project.id).order_by(
            Milestone.due_date.is_(None), Milestone.due_date, Milestone.id)],
        "notes": [{"id": n.id, "title": n.title} for n in notes],
        "habits": [{"id": h.id, "name": h.name} for h in habits],
        "sessions": sessions_json(sessions),
    })


@bp.route("/<int:project_id>/milestones", methods=["POST"])
@login_required
def add_milestone(project_id):
    project = _project(project_id)
    if not project:
        return _missing()
    if Milestone.query.filter_by(project_id=project.id).count() >= MAX_MILESTONES:
        return jsonify({"error": f"A project holds up to {MAX_MILESTONES} milestones."}), 400
    try:
        row = Milestone(**clean_milestone(json_body()), project_id=project.id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    db.session.add(row)
    db.session.commit()
    return jsonify(milestone_json(row)), 201


@bp.route("/<int:project_id>/milestones/<int:milestone_id>", methods=["PATCH", "DELETE"])
@login_required
def milestone(project_id, milestone_id):
    row = Milestone.query.filter_by(id=milestone_id, project_id=project_id).first() if _project(project_id) else None
    if not row:
        return jsonify({"error": "Milestone not found."}), 404
    if request.method == "DELETE":
        db.session.delete(row)
        db.session.commit()
        return "", 204
    try:
        fields = clean_milestone(json_body(), row)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    for key, value in fields.items():
        setattr(row, key, value)
    db.session.commit()
    return jsonify(milestone_json(row))
