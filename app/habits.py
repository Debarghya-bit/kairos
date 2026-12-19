"""Daily habits: a name and the days it was done."""

from datetime import date, timedelta

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required

from .extensions import db, json_body
from .models import Habit, HabitLog

bp = Blueprint("habits", __name__, url_prefix="/api/habits")
MAX_HABITS = 30


def streaks(days, today):
    """(current, best) runs of consecutive days; today not done yet keeps yesterday's run alive."""
    done = set(days)
    best = run = 0
    prev = None
    for day in sorted(done):
        run = run + 1 if prev and (day - prev).days == 1 else 1
        best = max(best, run)
        prev = day
    cursor = today if today in done else today - timedelta(days=1)
    current = 0
    while cursor in done:
        current += 1
        cursor -= timedelta(days=1)
    return current, best


def _today():
    try:
        return date.fromisoformat(str(request.args.get("today")))
    except ValueError:
        return date.today()


def _serialize(habit, days, today):
    current, best = streaks(days, today)
    return {
        "id": habit.id,
        "name": habit.name,
        "created_at": habit.created_at.isoformat(),
        "days": sorted(d.isoformat() for d in days),
        "streak": current,
        "best": best,
    }


def _all(today):
    habits = Habit.query.filter_by(user_id=current_user.id).order_by(Habit.id).all()
    logs = {}
    if habits:
        for log in HabitLog.query.filter(HabitLog.habit_id.in_([h.id for h in habits])):
            logs.setdefault(log.habit_id, []).append(log.day)
    return [_serialize(h, logs.get(h.id, []), today) for h in habits]


def _clean_name(value):
    name = value.strip() if isinstance(value, str) else ""
    return name[:60] or None


def _owned(habit_id):
    return Habit.query.filter_by(id=habit_id, user_id=current_user.id).first()


@bp.route("", methods=["GET", "POST"])
@login_required
def collection():
    if request.method == "GET":
        return jsonify(_all(_today()))
    name = _clean_name(json_body().get("name"))
    if not name:
        return jsonify({"error": "Give the habit a name."}), 400
    if Habit.query.filter_by(user_id=current_user.id).count() >= MAX_HABITS:
        return jsonify({"error": f"You can track up to {MAX_HABITS} habits."}), 400
    db.session.add(Habit(user_id=current_user.id, name=name, created_at=_today()))
    db.session.commit()
    return jsonify(_all(_today())), 201


@bp.route("/<int:habit_id>", methods=["PATCH", "DELETE"])
@login_required
def detail(habit_id):
    habit = _owned(habit_id)
    if not habit:
        return jsonify({"error": "Habit not found."}), 404
    if request.method == "DELETE":
        HabitLog.query.filter_by(habit_id=habit.id).delete()
        db.session.delete(habit)
    else:
        name = _clean_name(json_body().get("name"))
        if not name:
            return jsonify({"error": "Give the habit a name."}), 400
        habit.name = name
    db.session.commit()
    return jsonify(_all(_today()))


@bp.route("/<int:habit_id>/days/<day_str>", methods=["PUT"])
@login_required
def set_day(habit_id, day_str):
    habit = _owned(habit_id)
    if not habit:
        return jsonify({"error": "Habit not found."}), 404
    try:
        day = date.fromisoformat(day_str)
    except ValueError:
        return jsonify({"error": "Date must use YYYY-MM-DD."}), 400
    if day > _today() + timedelta(days=1):
        return jsonify({"error": "You can only check off days up to today."}), 400
    done = json_body().get("done")
    if not isinstance(done, bool):
        return jsonify({"error": "done must be true or false."}), 400
    row = HabitLog.query.filter_by(habit_id=habit.id, day=day).first()
    if done and not row:
        db.session.add(HabitLog(habit_id=habit.id, day=day))
    elif not done and row:
        db.session.delete(row)
    db.session.commit()
    return jsonify(_all(_today()))
