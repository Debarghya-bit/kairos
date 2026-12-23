"""Everything the home page shows, read once: the day's items, what needs attention, focus, projects and insights."""
from datetime import date, timedelta

from flask import Blueprint, jsonify
from flask_login import current_user, login_required

from .extensions import db
from .focus import sessions_json
from .models import FocusDay, FocusSession, Habit, HabitLog, Milestone, Note, Project
from .notes.models import NoteTag
from .planner import Situation, client_now
from .projects import milestone_json, project_list
from .reports import build_report
from .scheduler import RANK, Agenda, nice_day, preference_problems, to_clock

bp = Blueprint("dashboard", __name__, url_prefix="/api/dashboard")
AHEAD = 7  # days of upcoming items
SOON = 3  # days before a deadline at which a task needs attention
INSIGHT_DAYS = 28


def _when(day, today):
    return {0: "today", 1: "tomorrow", -1: "yesterday"}.get((day - today).days) or f"on {nice_day(day)}"


def _attention(s):
    """Open tasks that need a decision or an early start, most urgent first. Late tasks have a list of their own."""
    found = []
    for t in s.open.values():
        why, urgent = [], 9
        if t["deadline"] and not (t["date"] and t["date"] < s.today.isoformat()):
            left = (date.fromisoformat(t["deadline"]) - s.today).days
            if left <= SOON:
                urgent = left
                why.append(f"Deadline {_when(date.fromisoformat(t['deadline']), s.today)}")
                if t["all_day"] and left >= 0:
                    why.append("no time planned yet")
        if t["priority"] == "High" and t["date"] == s.today.isoformat():
            urgent = min(urgent, 1)
            why.append("High priority, planned for today")
        if why:
            found.append(((urgent, RANK[t["priority"]], t["id"]), {**t, "why": ", ".join(why)}))
    return [task for _, task in sorted(found, key=lambda pair: pair[0])]


@bp.route("")
@login_required
def dashboard():
    user, now = current_user._get_current_object(), client_now()
    s, uid = Situation(user, now), user.id
    today, last = s.today, (s.today + timedelta(days=AHEAD)).isoformat()
    late = sorted((t for t in s.open.values() if t["date"] and max([t["date"], *(x["date"] for x in t["sessions"])]) < today.isoformat()),
                  key=lambda t: (t["date"], t["id"]))
    problems, slipped = s.problems(), s.slipped()
    day = Agenda(s.items, s.prefs, now)

    habits = Habit.query.filter_by(user_id=uid).order_by(Habit.at_time.is_(None), Habit.at_time, Habit.id).all()
    done = {row[0] for row in db.session.query(HabitLog.habit_id).filter(HabitLog.habit_id.in_([h.id for h in habits]), HabitLog.day == today)}

    first = today - timedelta(days=13)
    minutes = {row.day: row.minutes for row in FocusDay.query.filter(FocusDay.user_id == uid, FocusDay.day.between(first, today))}
    sessions = FocusSession.query.filter(FocusSession.user_id == uid, FocusSession.day == today).order_by(FocusSession.id.desc()).all()
    active = next((x for x in sessions if x.status == "active"), None)

    projects = [p for p in project_list(uid) if p["status"] == "active"]
    milestones = db.session.query(Milestone, Project.title).join(Project).filter(
        Project.user_id == uid, Project.status == "active", Milestone.done.is_(False), Milestone.due_date <= today + timedelta(days=14)).order_by(Milestone.due_date)

    notes = db.session.query(Note.id, Note.title, Note.pinned, Note.updated_at).filter(Note.user_id == uid, Note.deleted_at.is_(None))
    recent = notes.order_by(Note.pinned.desc(), Note.updated_at.desc()).limit(5).all()
    tags = {}
    for note_id, name in db.session.query(NoteTag.note_id, NoteTag.name).filter(NoteTag.note_id.in_([n.id for n in recent])).order_by(NoteTag.name):
        tags.setdefault(note_id, []).append(name)
    top = db.session.query(NoteTag.name, db.func.count().label("n")).filter_by(user_id=uid).group_by(NoteTag.name).order_by(db.text("n DESC"), NoteTag.name).limit(6)

    report = build_report(user, today - timedelta(days=INSIGHT_DAYS - 1), today, today)
    return jsonify({
        "today": today.isoformat(),
        "tasks": late + [i for i in s.items if i["date"] <= last and i["kind"] != "habit"],
        "attention": _attention(s)[:6],
        "conflicts": [p for p in problems if p["date"] <= last][:5],
        "plan": {"mode": s.prefs["mode"], "slipped": len(slipped), "unscheduled": len(s.unscheduled()), "problems": preference_problems(s.prefs)},
        "free": [{"start": to_clock(a), "end": to_clock(b)} for a, b in day.free(today, spaced=False)],
        "works_today": day.works_on(today),
        "habits": [{"id": h.id, "name": h.name, "done": h.id in done, "at_time": h.at_time, "minutes": h.minutes} for h in habits],
        "focus": {
            "today": minutes.get(today, 0), "days": [{"date": (first + timedelta(days=n)).isoformat(), "minutes": minutes.get(first + timedelta(days=n), 0)} for n in range(14)],
            "completed": sum(x.status == "completed" for x in sessions), "active": sessions_json([active])[0] if active else None,
            "sessions": sessions_json([x for x in sessions if x.status != "active"][:4]),
        },
        "projects": projects[:5], "projects_active": len(projects),
        "milestones": [{**milestone_json(m), "project": title} for m, title in milestones.limit(5)],
        "notes": {"count": notes.count(), "recent": [{"id": n.id, "title": n.title, "pinned": n.pinned, "updated_at": n.updated_at.isoformat() + "Z", "tags": tags.get(n.id, [])} for n in recent],
                  "tags": [{"name": name, "count": n} for name, n in top]},
        "insights": report["insights"][:3],
    })
