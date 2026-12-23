import calendar
from datetime import date, timedelta

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required

from .extensions import db, json_body
from .models import FocusDay, Task

bp = Blueprint("stats", __name__, url_prefix="/api/stats")
PRIORITIES = ("High", "Medium", "Low")


def _duration_hours(task):
    if task.all_day or not task.start_time or not task.end_time:
        return 0.0
    try:
        sh, sm = map(int, task.start_time.split(":"))
        eh, em = map(int, task.end_time.split(":"))
        mins = (eh * 60 + em) - (sh * 60 + sm)
        return max(0.0, mins / 60.0)
    except (ValueError, AttributeError):
        return 0.0


def _time_bucket(task):
    if task.all_day or not task.start_time:
        return "AllDay"
    try:
        hour = int(task.start_time.split(":")[0])
    except (ValueError, IndexError):
        return "AllDay"
    if 5 <= hour < 12:
        return "Morning"
    if 12 <= hour < 17:
        return "Afternoon"
    return "Evening"


def _resolve_range(anchor, raw_range):
    if raw_range == "month":
        start = anchor.replace(day=1)
        last_day = calendar.monthrange(anchor.year, anchor.month)[1]
        end = anchor.replace(day=last_day)
        return start, end
    if raw_range in ("7", "14", "30"):
        span = int(raw_range)
        return anchor - timedelta(days=span - 1), anchor
    return None, None


@bp.route("/focus", methods=["POST"])
@login_required
def log_focus():
    """Add finished Pomodoro focus minutes to a day."""
    body = json_body()
    minutes = body.get("minutes")
    try:
        day = date.fromisoformat(str(body.get("date")))
    except ValueError:
        return jsonify({"error": "Date must use YYYY-MM-DD."}), 400
    if type(minutes) is not int or not 1 <= minutes <= 24 * 60:
        return jsonify({"error": "Minutes must be 1 to 1440."}), 400
    row = FocusDay.query.filter_by(user_id=current_user.id, day=day).first()
    if row is None:
        row = FocusDay(user_id=current_user.id, day=day, minutes=0)
        db.session.add(row)
    row.minutes = min(24 * 60, row.minutes + minutes)
    db.session.commit()
    return jsonify({"minutes": row.minutes})


@bp.route("")
@login_required
def stats():
    try:
        anchor = date.fromisoformat(request.args.get("date", ""))
    except ValueError:
        return jsonify({"error": "Client date must use YYYY-MM-DD."}), 400

    raw_range = request.args.get("range", "7")
    start, end = _resolve_range(anchor, raw_range)
    if start is None:
        return jsonify({"error": "Range must be 7, 14, 30, or month."}), 400

    raw_priorities = request.args.get("priorities", "")
    if raw_priorities:
        selected_priorities = [p for p in raw_priorities.split(",") if p in PRIORITIES]
        if not selected_priorities:
            return jsonify({"error": "Invalid priorities filter."}), 400
    else:
        selected_priorities = list(PRIORITIES)

    # Heatmap covers 12 full weeks ending on the Saturday of anchor's week (84 days)
    days_until_sat = (5 - anchor.weekday()) % 7
    heatmap_end = anchor + timedelta(days=days_until_sat)
    heatmap_start = heatmap_end - timedelta(days=83)

    fetch_start = min(start, heatmap_start)
    fetch_end = max(end, heatmap_end)

    all_tasks = (
        Task.query.filter(
            Task.user_id == current_user.id,
            Task.due_date.between(fetch_start, fetch_end),
            Task.priority.in_(selected_priorities),
        )
        .all()
    )

    by_day = {}
    for task in all_tasks:
        by_day.setdefault(task.due_date, []).append(task)

    # Selected range metrics
    range_days = (end - start).days + 1
    dates = [start + timedelta(days=offset) for offset in range(range_days)]

    completed_arr = []
    pending_arr = []
    hours_arr = []
    rates_arr = []
    priority_stats = {p: {"total": 0, "completed": 0, "pending": 0} for p in PRIORITIES}
    peak_hours = {"Morning": 0, "Afternoon": 0, "Evening": 0, "AllDay": 0}
    total_hours = 0.0

    for day in dates:
        day_items = by_day.get(day, [])
        done_count = 0
        todo_count = 0
        day_hours = 0.0
        for t in day_items:
            p = t.priority if t.priority in priority_stats else "Medium"
            priority_stats[p]["total"] += 1
            if t.completed:
                done_count += 1
                priority_stats[p]["completed"] += 1
            else:
                todo_count += 1
                priority_stats[p]["pending"] += 1
            day_hours += _duration_hours(t)
            peak_hours[_time_bucket(t)] += 1

        day_total = done_count + todo_count
        completed_arr.append(done_count)
        pending_arr.append(todo_count)
        hours_arr.append(round(day_hours, 2))
        rates_arr.append(round(done_count / day_total * 100, 1) if day_total else 0.0)
        total_hours += day_hours

    done = sum(completed_arr)
    todo = sum(pending_arr)
    total = done + todo

    # Heatmap & streak calculations (up to anchor)
    heatmap = []
    for offset in range(84):
        day = heatmap_start + timedelta(days=offset)
        day_items = by_day.get(day, [])
        d_done = sum(1 for t in day_items if t.completed)
        d_total = len(day_items)
        d_hours = round(sum(_duration_hours(t) for t in day_items), 1)
        heatmap.append(
            {
                "date": day.isoformat(),
                "label": day.strftime("%b %d"),
                "total": d_total,
                "completed": d_done,
                "rate": round(d_done / d_total * 100, 1) if d_total else 0.0,
                "hours": d_hours,
            }
        )

    # Current streak ending at anchor (or yesterday if anchor has no completed tasks yet)
    done_dates = {d for d, items in by_day.items() if any(t.completed for t in items)}
    streak_cursor = anchor if anchor in done_dates else anchor - timedelta(days=1)
    current_streak = 0
    while streak_cursor in done_dates and streak_cursor >= heatmap_start:
        current_streak += 1
        streak_cursor -= timedelta(days=1)

    best_streak = 0
    run = 0
    for offset in range(84):
        day = heatmap_start + timedelta(days=offset)
        if day > anchor:
            break
        if day in done_dates:
            run += 1
            if run > best_streak:
                best_streak = run
        else:
            run = 0

    return jsonify(
        {
            "range": {
                "start": start.isoformat(),
                "end": end.isoformat(),
                "label": f"{start.strftime('%b %d')} – {end.strftime('%b %d, %Y')}",
            },
            "chart": {
                "dates": [day.isoformat() for day in dates],
                "labels": [day.strftime("%b %d") for day in dates],
                "completed": completed_arr,
                "pending": pending_arr,
                "hours": hours_arr,
                "rates": rates_arr,
            },
            "cards": {
                "total": total,
                "completed": done,
                "pending": todo,
                "efficiency": round(done / total * 100, 1) if total else 0,
            },
            "summary": {
                "streak": current_streak,
                "best_streak": best_streak,
                "scheduled_hours": round(total_hours, 1),
                "avg_per_day": round(total / range_days, 1) if range_days else 0.0,
            },
            "priorities": priority_stats,
            "peak_hours": peak_hours,
            "heatmap": heatmap,
        }
    )
