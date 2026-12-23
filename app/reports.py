"""Reports over any period, and what stands out in them. Every number comes from stored rows; measured time (focus) and
planned time (slots, estimates) are never added together.
"""
import json
from datetime import date, datetime, time, timedelta, timezone
from statistics import median

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required
from sqlalchemy import or_

from .extensions import db
from .habits import streaks
from .models import FocusDay, FocusSession, Habit, HabitLog, Project, Task
from .scheduler import length, to_minutes
from .settings import get_settings
from .tasks import PRIORITIES

bp = Blueprint("reports", __name__, url_prefix="/api/reports")
MAX_DAYS = 731
PARTS = (("Morning", 5, 12), ("Afternoon", 12, 17), ("Evening", 17, 24), ("Night", 0, 5))


def _local(stamp):
    return stamp.replace(tzinfo=timezone.utc).astimezone().replace(tzinfo=None)


def _utc(day):
    """The start of a local day in naive UTC. Python looks up the clock change for that very day."""
    return datetime.combine(day, time()).astimezone(timezone.utc).replace(tzinfo=None)


def _percent(part, whole):
    return round(part / whole * 100, 1) if whole else None


def _slot_minutes(row):
    return max(0, to_minutes(row.end_time) - to_minutes(row.start_time)) if row.start_time and row.end_time else 0


def _tasks(user_id, start, end, today, project_id, priority):
    columns = (Task.id, Task.content, Task.due_date, Task.start_time, Task.end_time, Task.sessions, Task.priority, Task.completed, Task.kind,
               Task.deadline, Task.estimate, Task.project_id, Task.created_at, Task.completed_at)
    first, last = _utc(start), _utc(end + timedelta(days=1))
    rows = db.session.query(*columns).filter(Task.user_id == user_id, or_(
        Task.due_date.between(start, end), Task.deadline.between(start, end),
        Task.created_at.between(first, last), Task.completed_at.between(first, last)))
    if project_id is not None:
        rows = rows.filter(Task.project_id == project_id)
    if priority:
        rows = rows.filter(Task.priority == priority)
    return rows.all()


def _habits(user_id, start, end, today):
    habits, logs = Habit.query.filter_by(user_id=user_id).order_by(Habit.id).all(), {}
    if habits:
        for habit_id, day in db.session.query(HabitLog.habit_id, HabitLog.day).filter(HabitLog.habit_id.in_([h.id for h in habits])):
            logs.setdefault(habit_id, set()).add(day)
    last, found = min(end, today), []
    for h in habits:
        days = logs.get(h.id, set())
        first = max(start, min([h.created_at, *days]))
        counted = last - timedelta(days=1) if last == today and today not in days else last  # today can still be kept
        possible = (counted - first).days + 1
        if possible < 1:
            continue
        done = sum(first <= d <= counted for d in days)
        current, best = streaks([d for d in days if d <= last], last)
        month, before = (sum(last - timedelta(days=a) < d <= last - timedelta(days=b) for d in days) for a, b in ((30, 0), (60, 30)))
        found.append({
            "id": h.id, "name": h.name, "done": done, "possible": possible, "missed": possible - done, "rate": _percent(done, possible),
            "streak": current, "best": best, "per_week": round(done / possible * 7, 1), "last_30": month,
            "previous_30": before if min([h.created_at, *days]) <= last - timedelta(days=59) else None,
        })
    return found, logs


def build_report(user, start, end, today, project_id=None, priority=None):
    prefs, uid = get_settings(user)["plan"], user.id
    rows = _tasks(uid, start, end, today, project_id, priority)
    work = [r for r in rows if r.kind == "task"]
    in_period = lambda day: day is not None and start <= day <= end
    planned = [r for r in work if in_period(r.due_date)]
    finished = {r.id: _local(r.completed_at) for r in work if r.completed_at}
    done = [r for r in work if r.completed and in_period(finished[r.id].date() if r.id in finished else r.due_date)]
    created = sum(r.created_at is not None and start <= _local(r.created_at).date() <= end for r in work)
    late = [r for r in planned if not r.completed and r.due_date < today]

    due = [r for r in work if r.deadline and start <= r.deadline <= end and (r.completed or r.deadline < today)]
    known = [r for r in due if not r.completed or r.id in finished]
    met = sum(r.completed and finished[r.id].date() <= r.deadline for r in known)
    took = [(r.completed_at - r.created_at).total_seconds() / 3600 for r in done if r.completed_at and r.created_at]

    sessions = db.session.query(FocusSession).filter(FocusSession.user_id == uid, FocusSession.day.between(start, end), FocusSession.status != "active")
    if project_id is not None:
        sessions = sessions.filter(FocusSession.project_id == project_id)
    sessions = sessions.all()
    focus_days = {d.day: d.minutes for d in FocusDay.query.filter(FocusDay.user_id == uid, FocusDay.day.between(start, end))}
    if project_id is not None:  # day totals know no project; the sessions do
        focus_days = {}
        for s in sessions:
            focus_days[s.day] = focus_days.get(s.day, 0) + s.minutes

    estimated = [r for r in done if r.estimate]
    spent = {}
    if estimated:
        spent = dict(db.session.query(FocusSession.task_id, db.func.sum(FocusSession.minutes)).filter(
            FocusSession.task_id.in_([r.id for r in estimated])).group_by(FocusSession.task_id).all())
    compared = [(r, spent[r.id]) for r in estimated if spent.get(r.id)]

    days = {start + timedelta(days=n): {"planned": 0, "done": 0, "finished": 0, "work_minutes": 0, "event_minutes": 0, "focus_minutes": 0}
            for n in range((end - start).days + 1)}
    for r in rows:
        if r.due_date in days:
            days[r.due_date]["event_minutes" if r.kind == "event" else "work_minutes"] += _slot_minutes(r)
        if r.sessions != "[]":
            for slot in json.loads(r.sessions):
                day = date.fromisoformat(slot["date"])
                if day in days:
                    days[day]["work_minutes"] += to_minutes(slot["end"]) - to_minutes(slot["start"])
    for r in planned:
        days[r.due_date]["planned"] += 1
        days[r.due_date]["done"] += r.completed
    for r in done:
        day = finished[r.id].date() if r.id in finished else r.due_date
        days[day]["finished"] += 1
    for day, minutes in focus_days.items():
        days[day]["focus_minutes"] = minutes

    names = dict(db.session.query(Project.id, Project.title).filter_by(user_id=uid).all())
    shares = {}
    for s in sessions:
        shares.setdefault(s.project_id, [0, 0])[0] += s.minutes
    for r in planned:
        shares.setdefault(r.project_id, [0, 0])[1] += _slot_minutes(r)
    top = {}
    for s in sessions:
        if s.task_id:
            top[s.task_id] = top.get(s.task_id, 0) + s.minutes
    best = sorted(top.items(), key=lambda item: (-item[1], item[0]))[:8]
    titles = dict(db.session.query(Task.id, Task.content).filter(Task.id.in_([tid for tid, _ in best])).all()) if best else {}

    hours = to_minutes(prefs["work_end"]) - to_minutes(prefs["work_start"])
    passed = [d for d in days if d <= today]
    available = hours * sum(prefs["weekends"] or d.weekday() < 5 for d in passed)
    work_minutes = sum(days[d]["work_minutes"] for d in passed)
    habits, logs = _habits(uid, start, end, today) if project_id is None and not priority else ([], {})
    completed_sessions = sum(s.status == "completed" for s in sessions)
    planned_done = sum(r.completed for r in planned)
    past = [r for r in planned if r.due_date <= today]
    report = {
        "start": start.isoformat(), "end": end.isoformat(), "days_count": len(days),
        "tasks": {
            "created": created, "planned": len(planned), "completed": len(done), "overdue": len(late), "rate": _percent(planned_done, len(planned)),
            "typical_hours": round(median(took), 1) if took else None, "typical_from": len(took),
            "priorities": {p: {"planned": sum(r.priority == p for r in planned), "completed": sum(r.priority == p and r.completed for r in planned)}
                           for p in ("High", "Medium", "Low")},
            "deadlines": {"met": met, "missed": len(known) - met, "rate": _percent(met, len(known)), "unknown": len(due) - len(known)},
            "estimates": {"tasks": len(compared), "estimated": sum(r.estimate for r, _ in compared), "actual": sum(m for _, m in compared)},
        },
        "time": {
            "work_minutes": sum(d["work_minutes"] for d in days.values()), "event_minutes": sum(d["event_minutes"] for d in days.values()),
            "focus_minutes": sum(focus_days.values()), "sessions": len(sessions), "sessions_completed": completed_sessions,
            "sessions_interrupted": len(sessions) - completed_sessions,
            "session_average": round(sum(s.minutes for s in sessions) / len(sessions)) if sessions else None,
            "available_minutes": available, "utilisation": _percent(work_minutes, available),
            "projects": sorted(({"id": pid, "title": names.get(pid, "No project"), "focus_minutes": f, "work_minutes": w}
                                for pid, (f, w) in shares.items() if f or w), key=lambda p: (-p["focus_minutes"], -p["work_minutes"])),
            "top_tasks": [{"id": tid, "title": titles.get(tid, "Deleted task"), "minutes": m} for tid, m in best],
        },
        "days": [{"date": d.isoformat(), **values} for d, values in days.items()],
        "habits": habits,
    }
    report["insights"] = _insights(report, past, finished, done, compared, logs, prefs, today)
    return report


def _insights(report, past, finished, done, compared, logs, prefs, today):
    """Plain statements about this period. Each needs enough data, says what it rests on, and claims no cause."""
    found = []
    period = f"{report['start']} to {report['end']}"

    def add(text, basis):
        found.append({"text": text, "basis": f"{basis}, {period}."})

    if len(compared) >= 5:
        ratio = median(actual / r.estimate for r, actual in compared)
        if ratio >= 1.25 or ratio <= 0.75:
            more = ratio > 1
            add(f"Tasks take {'longer' if more else 'less time'} than you expect: typically {round(abs(ratio - 1) * 100)}% {'over' if more else 'under'} the estimate.",
                f"{len(compared)} finished tasks with both an estimate and measured focus time")

    days = [d for d in report["days"] if d["date"] <= today.isoformat() and d["planned"]]
    full = [d for d in days if d["work_minutes"] > prefs["max_daily"]]
    rest = [d for d in days if d["work_minutes"] <= prefs["max_daily"]]
    if len(full) >= 5 and len(rest) >= 5:
        rates = [sum(d["done"] for d in group) / sum(d["planned"] for d in group) * 100 for group in (full, rest)]
        if rates[1] - rates[0] >= 10:
            add(f"You finish {rates[0]:.0f}% of the tasks on days planned over your limit and {rates[1]:.0f}% on the others.",
                f"{len(full)} full days and {len(rest)} others")
    if len(full) >= 3:
        add(f"{len(full)} days had more task time planned than your limit of {length(prefs['max_daily'])}.", f"{len(days)} days with tasks")

    stamped = [finished[r.id].hour for r in done if r.id in finished]
    if len(stamped) >= 20:
        counts = {name: sum(a <= h < b for h in stamped) for name, a, b in PARTS}
        name = max(counts, key=counts.get)
        if counts[name] / len(stamped) >= 0.45:
            add(f"You finish most tasks in the {name.lower()}: {round(counts[name] / len(stamped) * 100)}% of them.", f"{len(stamped)} finished tasks with a known time")

    marks = report["tasks"]["deadlines"]
    if marks["met"] + marks["missed"] >= 5 and marks["rate"] < 70:
        add(f"{marks['missed']} of {marks['met'] + marks['missed']} deadlines were missed.", "Tasks with a deadline")
    groups = {p: [r for r in past if r.priority == p] for p in PRIORITIES}
    if len(groups["High"]) >= 8 and len(groups["Low"]) >= 8:
        high, low = (sum(r.completed for r in groups[p]) / len(groups[p]) * 100 for p in ("High", "Low"))
        if low - high >= 15:
            add(f"Low-priority tasks get finished more often ({low:.0f}%) than high-priority ones ({high:.0f}%).", f"{len(groups['High'])} high and {len(groups['Low'])} low")

    for h in sorted(report["habits"], key=lambda h: h["rate"]):
        if h["possible"] >= 14 and h["rate"] < 50:
            add(f"“{h['name']}” was missed on {h['missed']} of {h['possible']} days.", "Habit log")
            break
    if len(logs) and len(report["habits"]) >= 1:
        total = len(report["habits"])
        begun = max(date.fromisoformat(report["start"]), min(min(d) for d in logs.values() if d))
        span = [d for d in report["days"] if begun.isoformat() <= d["date"] <= today.isoformat()]
        kept = {d["date"] for d in span if sum(date.fromisoformat(d["date"]) in done_days for done_days in logs.values()) >= total / 2}
        groups = [d for d in span if d["date"] in kept], [d for d in span if d["date"] not in kept]
        if all(len(g) >= 7 for g in groups):
            for key, name, least in (("focus_minutes", "focus time", 15), ("finished", "finished tasks", 1)):
                a, b = (sum(d[key] for d in g) / len(g) for g in groups)
                if abs(a - b) >= least and max(a, b) >= 1.3 * max(min(a, b), 0.01):
                    values = [length(round(v)) if key == "focus_minutes" else f"{v:.1f}" for v in (a, b)]
                    add(f"Days on which you kept at least half of your habits had {values[0]} of {name} on average, the others {values[1]}. "
                        "The two go together; this doesn't show that one causes the other." if key == "focus_minutes" else
                        f"Days on which you kept at least half of your habits had {values[0]} {name} on average, the others {values[1]}. "
                        "The two go together; this doesn't show that one causes the other.", f"{len(groups[0])} and {len(groups[1])} days")
                    break
    return found


@bp.route("")
@login_required
def report():
    try:
        start, end = (date.fromisoformat(request.args.get(key, "")) for key in ("start", "end"))
        project_id = int(request.args["project"]) if request.args.get("project") else None
    except ValueError:
        return jsonify({"error": "Start and end must use YYYY-MM-DD."}), 400
    try:
        today = date.fromisoformat(request.args.get("today", ""))
    except ValueError:
        today = date.today()
    priority = request.args.get("priority") or None
    if priority and priority not in PRIORITIES:
        return jsonify({"error": "Priority must be High, Medium or Low."}), 400
    if not 0 <= (end - start).days < MAX_DAYS:
        return jsonify({"error": "Choose a period of up to two years that ends after it starts."}), 400
    if project_id is not None and not Project.query.filter_by(id=project_id, user_id=current_user.id).first():
        return jsonify({"error": "Project not found."}), 404
    return jsonify(build_report(current_user._get_current_object(), start, end, today, project_id, priority))
