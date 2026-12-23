"""Suggest, preview, apply and undo schedules. Nothing moves until the user accepts it, except new slots in automatic mode."""
import json
from datetime import date, datetime, timedelta

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required
from sqlalchemy import or_

from .extensions import db, json_body
from .focus import focus_by_task
from .models import Habit, HabitLog, ScheduleChange, Task, utcnow
from .scheduler import HORIZON, LOOK_AHEAD, RANK, Agenda, conflicts, last_slot, length, nice_day, plan, preference_problems, slot_of, to_clock, to_minutes
from .settings import get_settings
from .tasks import _payload, _serialize as task_json, agenda, set_slot, spawn_next

bp = Blueprint("planner", __name__, url_prefix="/api/plan")
KEEP_CHANGES = 50
OFTEN = 3  # moves in two weeks after which a task needs a decision instead of another slot


def client_now():
    """The user's clock time. The server's own is the same computer's, unless a test or another client says otherwise."""
    try:
        return datetime.strptime(str(request.args.get("now") or json_body().get("now")), "%Y-%m-%dT%H:%M")
    except ValueError:
        return datetime.now()


def _others(items, moving):
    """The items that stay while the tasks with these ids get a new slot. Of a repeating task only its own day moves."""
    return [i for i in items if i["id"] not in moving or i.get("occurrence")]


def commitments(user_id, today):
    """Everything planned in the days the engine sees."""
    last = today + timedelta(days=LOOK_AHEAD)
    return agenda(user_id, today, last) + habit_items(user_id, today, last)


def habit_items(user_id, start, end):
    """Habits with a daily time, as calendar items: planned time that tasks keep away from."""
    habits = Habit.query.filter(Habit.user_id == user_id, Habit.at_time.isnot(None)).order_by(Habit.at_time, Habit.id).all()
    done = set(db.session.query(HabitLog.habit_id, HabitLog.day).filter(
        HabitLog.habit_id.in_([h.id for h in habits]), HabitLog.day.between(start, end)).all()) if habits else set()
    items = []
    for offset in range((end - start).days + 1 if habits else 0):
        day = start + timedelta(days=offset)
        for h in habits:
            finish = min(to_minutes(h.at_time) + (h.minutes or 15), 24 * 60 - 1)
            items.append({"id": f"habit-{h.id}", "habit_id": h.id, "content": h.name, "date": day.isoformat(), "start_time": h.at_time,
                          "end_time": to_clock(finish), "all_day": False, "kind": "habit", "completed": (h.id, day) in done,
                          "priority": "Low", "deadline": None, "after_id": None, "sessions": [], "project_id": h.project_id})
    return items


class Situation:
    """Everything a plan depends on, read once."""

    def __init__(self, user, now):
        self.user, self.now, self.today = user, now, now.date()
        self.prefs = get_settings(user)["plan"]
        self.items = commitments(user.id, self.today)
        rows = Task.query.filter(Task.user_id == user.id, Task.completed.is_(False), Task.kind == "task", or_(
            Task.due_date <= self.today + timedelta(days=HORIZON), Task.due_date.is_(None),
            Task.deadline <= self.today + timedelta(days=HORIZON), Task.after_id.isnot(None),
            Task.id.in_(db.session.query(Task.after_id).filter(Task.user_id == user.id, Task.after_id.isnot(None)))))
        self.open = {t.id: task_json(t) for t in rows}
        self.spent = focus_by_task(list(self.open))

    def ended(self, task):
        if not task["date"]:
            return False
        last = last_slot(task)
        return (last["date"], last["end"] or "24:00") <= (self.today.isoformat(), self.now.strftime("%H:%M"))

    def plan(self, tasks):
        """(new slots, tasks without one). A task that finds no room keeps the slot it has, so the others are planned again around it."""
        stuck = []
        while True:
            placed, unplaced = plan(tasks, _others(self.items, {t["id"] for t in tasks}), self.prefs, self.now, self.spent, self.open)
            stuck += unplaced
            kept = {t["id"] for t in tasks} - {p["task_id"] for p in placed}
            if not any(i["id"] in kept and i["start_time"] and not i.get("occurrence") for i in self.items):
                return placed, stuck
            tasks = [t for t in tasks if t["id"] not in kept]

    def unscheduled(self):
        """Open tasks from today on that have a day but no time."""
        limit = (self.today + timedelta(days=HORIZON)).isoformat()
        return [t for t in self.open.values() if t["all_day"] and not t["pinned"] and not self.ended(t)
                and min(t["date"] or "", t["deadline"] or "9") <= limit]

    def problems(self):
        near = (self.today + timedelta(days=HORIZON)).isoformat()  # a daily habit would name the same clash for two months
        return conflicts([i for i in self.items if i["kind"] != "habit" or i["date"] <= near], self.prefs, self.now, self.open)

    def slipped(self):
        """{task id: why it needs a new slot}. Events, pinned slots and everything that still works stay where they are."""
        why = {}
        for t in self.open.values():
            if t["date"] and self.ended(t) and not (t["recurrence"] and t["date"] < self.today.isoformat()) and not (t["pinned"] and not t["all_day"]):
                why[t["id"]] = "Its time has passed" if t["date"] == self.today.isoformat() else f"Unfinished since {nice_day(date.fromisoformat(t['date']))}"
        for problem in self.problems():
            sides = [self.open.get(problem[side]["id"]) for side in "ab" if side in problem]
            # Of a repeating task only the day it stands on can move, and only to another time.
            movable = [t for t in sides if t and not t["pinned"] and t["id"] not in why
                       and (not t["recurrence"] or problem["date"] == t["date"] and problem["type"] != "deadline")]
            if problem["type"] == "overlap" and len(sides) == 2 and not any(problem[side]["id"] in why for side in "ab") and movable:
                loser = max(movable, key=lambda t: (RANK[t["priority"]], t["id"]))
                keeper = problem["b" if problem["a"]["id"] == loser["id"] else "a"]
                why[loser["id"]] = f"Overlaps “{keeper['title']}”"
            elif problem["type"] == "deadline" and movable and movable[0]["deadline"] >= self.today.isoformat():  # else no day meets it
                why[movable[0]["id"]] = "Planned after its deadline"
            elif problem["type"] == "order" and sides[0] in movable:
                why[sides[0]["id"]] = f"Begins before “{problem['b']['title']}” is finished"
        return why


def _changes(user_id):
    return ScheduleChange.query.filter_by(user_id=user_id).order_by(ScheduleChange.id.desc())


def _often_moved(user_id):
    recent = _changes(user_id).filter(ScheduleChange.created_at > utcnow() - timedelta(days=14), ScheduleChange.undone_at.is_(None))
    counts = {}
    for change in recent:
        if change.source == "replan":
            for item in json.loads(change.items):
                counts[item["task_id"]] = counts.get(item["task_id"], 0) + 1
    return {tid for tid, times in counts.items() if times >= OFTEN}


def propose(s):
    """New times for what slipped and first times for what has none: (moves, no room for these, suggestions, no room for these).
    Planned in one go, so that no two of them get the same hour."""
    why = s.slipped()
    placed, unplaced = s.plan([s.open[tid] for tid in why] + [t for t in s.unscheduled() if t["id"] not in why])
    moves, suggestions = ([p for p in placed if (p["task_id"] in why) == slipped] for slipped in (True, False))
    stuck, no_room = ([p for p in unplaced if (p["task_id"] in why) == slipped] for slipped in (True, False))
    often = _often_moved(s.user.id) if moves else set()
    for move in moves:
        move["why"].insert(0, why[move["task_id"]])
        if s.open[move["task_id"]]["recurrence"]:
            move["why"].append("Only this day moves")
        if move["task_id"] in often:
            move["note"] = f"Moved {OFTEN} times or more in two weeks. Consider a smaller first step or another deadline."
    return moves, stuck, suggestions, no_room


@bp.route("")
@login_required
def overview():
    s = Situation(current_user._get_current_object(), client_now())
    moves, stuck, suggestions, no_room = propose(s)
    day = Agenda(s.items, s.prefs, s.now)
    free = day.free(s.today, spaced=False)
    return jsonify({
        "mode": s.prefs["mode"], "suggestions": suggestions, "unplaced": no_room, "moves": moves, "stuck": stuck,
        "conflicts": s.problems(), "problems": preference_problems(s.prefs),
        "free": [{"start": to_clock(a), "end": to_clock(b)} for a, b in free],
        "free_text": length(sum(b - a for a, b in free)) if free else "",
    })


def _apply(user, now, wanted, source):
    """Give tasks their new slots, each checked against the calendar as it is at this moment."""
    prefs, moving, done, skipped = get_settings(user)["plan"], {}, [], []
    for item in wanted:
        task = Task.query.filter_by(id=item["task_id"], user_id=user.id, completed=False, kind="task").first()
        after = item["after"]
        slots = [{"date": after["date"], "start": after["start_time"], "end": after["end_time"]}, *after["sessions"]]
        spans = [(date.fromisoformat(x["date"]), to_minutes(x["start"]), to_minutes(x["end"])) for x in slots]
        if not task or task.id in moving or slot_of(task_json(task)) != item["before"]:
            why = "It changed after this plan was made."
        elif task.pinned and not task.all_day:
            why = "Its slot is pinned."
        elif min(span[0] for span in spans) < now.date():
            why = "That day is over."
        else:
            moving[task.id] = task, item, spans
            continue
        skipped.append({"title": task.content if task else str(item.get("title") or "A task")[:200], "why": why})

    items, refused = commitments(user.id, now.date()), True
    while refused:  # a task that is skipped keeps its old slot, which can be in the way of another one
        calendar, refused = Agenda(_others(items, moving), prefs, now), []
        for task, _, spans in moving.values():
            if taken := next((hit for span in spans for hit in calendar.overlaps(*span)), None):
                refused.append(task.id)
                skipped.append({"title": task.content, "why": f"“{taken['content']}” is there now."})
                continue
            for span in spans:
                calendar.add(*span, {**task_json(task), "completed": False})
        for task_id in refused:
            del moving[task_id]

    for task, item, _ in moving.values():
        if task.recurrence and task.start_time:  # like dragging it: the other days keep their time
            spawn_next(task)
        set_slot(task, item["after"])
        done.append({"task_id": task.id, "title": task.content, "before": item["before"], "after": slot_of(task_json(task)), "why": item.get("why") or []})
    change = None
    if done:
        change = ScheduleChange(user_id=user.id, source=source, items=json.dumps(done))
        db.session.add(change)
        db.session.flush()
        for old in _changes(user.id).offset(KEEP_CHANGES):
            db.session.delete(old)
    db.session.commit()
    return {"applied": done, "skipped": skipped, "change_id": change.id if change else None}


def _clean_items(raw):
    """The accepted part of a preview. Its slots go through the same checks as any other edit of a task."""
    if not isinstance(raw, list) or not raw or len(raw) > 200:
        raise ValueError("Choose at least one change.")
    items = []
    for item in raw:
        if not isinstance(item, dict) or type(item.get("task_id")) is not int or not all(isinstance(item.get(k), dict) for k in ("before", "after")):
            raise ValueError("That plan can't be read. Make a new one.")
        after, why = item["after"], item.get("why")
        fields, error = _payload({"content": "x", "all_day": False, **{k: after.get(k) for k in ("date", "start_time", "end_time")},
                                  "sessions": after.get("sessions") or []})
        if error:
            raise ValueError(error)
        items.append({
            "task_id": item["task_id"], "title": item.get("title"), "before": item["before"],
            "after": {"date": fields["due_date"].isoformat(), "start_time": fields["start_time"], "end_time": fields["end_time"],
                      "sessions": json.loads(fields["sessions"])},
            "why": [str(w)[:200] for w in why[:10]] if isinstance(why, list) else [],
        })
    return items


@bp.route("/apply", methods=["POST"])
@login_required
def apply_plan():
    body = json_body()
    try:
        items = _clean_items(body.get("items"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_apply(current_user._get_current_object(), client_now(), items, "replan" if body.get("source") == "replan" else "assisted"))


@bp.route("/auto", methods=["POST"])
@login_required
def auto_plan():
    """Automatic mode: give a slot to tasks that have an estimate and no time yet. It never moves what has a slot."""
    s = Situation(current_user._get_current_object(), client_now())
    if s.prefs["mode"] != "auto":
        return jsonify({"applied": [], "skipped": [], "change_id": None})
    declined = {item["task_id"] for change in _changes(s.user.id).filter(ScheduleChange.source == "auto", ScheduleChange.undone_at.isnot(None))
                for item in json.loads(change.items)}  # undone by the user: not again
    suggestions, _ = s.plan([t for t in s.unscheduled() if t["estimate"] and t["id"] not in declined])
    return jsonify(_apply(s.user, s.now, suggestions, "auto") if suggestions else {"applied": [], "skipped": [], "change_id": None})


@bp.route("/history")
@login_required
def history():
    return jsonify([{"id": c.id, "created_at": c.created_at.isoformat() + "Z", "source": c.source, "items": json.loads(c.items),
                     "undone": c.undone_at is not None} for c in _changes(current_user.id).limit(20)])


@bp.route("/undo/<int:change_id>", methods=["POST"])
@login_required
def undo(change_id):
    """Put tasks back where a change took them from, except those that were changed again since."""
    change = ScheduleChange.query.filter_by(id=change_id, user_id=current_user.id).first()
    if not change:
        return jsonify({"error": "That change is no longer kept."}), 404
    if change.undone_at:
        return jsonify({"error": "That change was already undone."}), 400
    restored, skipped = 0, []
    for item in json.loads(change.items):
        task = Task.query.filter_by(id=item["task_id"], user_id=current_user.id).first()
        if not task or slot_of(task_json(task)) != item["after"] or not item["before"]["date"]:
            skipped.append({"title": item["title"], "why": "It was changed or deleted since."})
            continue
        set_slot(task, item["before"])
        restored += 1
    change.undone_at = utcnow()
    db.session.commit()
    return jsonify({"restored": restored, "skipped": skipped})


@bp.route("/check")
@login_required
def check():
    """Would this slot clash? Names what is there and offers the nearest free time of the same length that day."""
    try:
        day = date.fromisoformat(request.args.get("date", ""))
        start, end = to_minutes(request.args.get("start", "")), to_minutes(request.args.get("end", ""))
        ignore = int(request.args.get("ignore") or 0)
    except ValueError:
        return jsonify({"error": "Date, start and end are required."}), 400
    if not 0 <= start < end < 24 * 60:
        return jsonify({"overlaps": [], "free": None})
    now, user = client_now(), current_user._get_current_object()
    calendar = Agenda(agenda(user.id, day, day) + habit_items(user.id, day, day), {**get_settings(user)["plan"], "weekends": True}, now)
    taken = calendar.overlaps(day, start, end, (ignore,))
    calendar.blocks[day] = [b for b in calendar.blocks.get(day, []) if b[2]["id"] != ignore]
    fits = [min(max(a, start), b - (end - start)) for a, b in calendar.free(day, spaced=False) if b - a >= end - start] if taken else []
    best = min(fits, key=lambda s: (abs(s - start), s)) if fits else None
    return jsonify({
        "overlaps": [{"title": t["content"], "start": t["start_time"], "end": t["end_time"], "kind": t["kind"]} for t in taken],
        "free": {"start": to_clock(best), "end": to_clock(best + end - start)} if best is not None else None,
    })
