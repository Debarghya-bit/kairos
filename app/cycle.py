"""Menstrual cycle tracker: logged days in, cycle statistics and predictions out.

Prediction model (calendar method, like Clue/Flo before they have sensor data):
- A period is a run of bleeding days (light/medium/heavy; spotting does not count),
  allowing a one-day gap inside the run.
- Next period = last period start + average of the last 6 cycle lengths.
- Ovulation = LUTEAL_DAYS before the next period. The luteal phase is the most
  stable part of the cycle (mean 12.4 days, 95% range 7-17, in 612k cycles:
  Bull et al., npj Digit Med 2019); 13 days fits that data better than the
  textbook 14.
- Fertile window = the 5 days before ovulation + ovulation day (Wilcox et al.,
  NEJM 1995) plus one buffer day for ovulation-timing uncertainty.
- Regularity uses FIGO 2018 terms: normal frequency 24-38 days, normal
  duration up to 8 days, cycle-to-cycle variation up to 7-9 days.
"""

import json
from datetime import date, timedelta
from statistics import mean, pstdev

from flask import Blueprint, jsonify
from flask_login import current_user, login_required

from .extensions import db, json_body
from .models import CycleDay, Task

bp = Blueprint("cycle", __name__, url_prefix="/api/cycle")

FLOWS = ("", "spotting", "light", "medium", "heavy")
BLEEDING = {"light", "medium", "heavy"}
SYMPTOMS = (
    "cramps", "headache", "bloating", "tender_breasts", "acne", "fatigue", "cravings",
    "mood_swings", "back_pain", "nausea", "insomnia", "anxiety",
)
MOODS = ("", "happy", "calm", "energetic", "sensitive", "irritable", "sad", "anxious")
PHASES = ("menstrual", "follicular", "ovulatory", "luteal")
LUTEAL_DAYS = 13
MAX_GAP_DAYS = 2  # bleeding days at most this far apart belong to the same period
HISTORY_CYCLES = 6  # cycles averaged for predictions
MIN_VALID_CYCLE, MAX_VALID_CYCLE = 15, 90  # outside this a period was probably not logged
DEFAULT_CYCLE, DEFAULT_PERIOD = 28, 5


def find_periods(bleeding_days):
    """Group sorted bleeding dates into [start, end] runs."""
    runs = []
    for day in sorted(bleeding_days):
        if runs and (day - runs[-1][1]).days <= MAX_GAP_DAYS:
            runs[-1][1] = day
        else:
            runs.append([day, day])
    return runs


def phase_for(cycle_day, cycle_len, period_len):
    """Phase name for a 1-based cycle day."""
    ovulation = cycle_len - LUTEAL_DAYS
    if cycle_day <= period_len:
        return "menstrual"
    if cycle_day < ovulation - 1:
        return "follicular"
    if cycle_day <= ovulation + 1:
        return "ovulatory"
    return "luteal"


def phase_ranges(cycle_len, period_len):
    ovulation = cycle_len - LUTEAL_DAYS
    return {
        "menstrual": [1, period_len],
        "follicular": [period_len + 1, max(period_len, ovulation - 2)],
        "ovulatory": [max(period_len + 1, ovulation - 1), ovulation + 1],
        "luteal": [ovulation + 2, cycle_len],
    }


def _regularity(lengths):
    if len(lengths) < 2:
        return None, None, "Log at least 3 periods to see how regular your cycle is."
    variation = max(lengths) - min(lengths)
    if variation <= 7:
        return variation, "regular", "Your cycle length varies by 7 days or less, which is considered regular."
    if variation <= 20:
        return variation, "variable", "Your cycle length varies by 8–20 days. Some variation is common, especially in the teens, after birth or near menopause."
    return variation, "irregular", "Your cycle length varies by more than 20 days, which is considered irregular. Consider mentioning it to a clinician."


def summarize(days, today, pref_cycle=None, pref_period=None):
    """Compute stats and predictions from logged days.

    days: {date: {"flow": str, "symptoms": [str], ...}}
    """
    runs = find_periods([d for d, v in days.items() if v.get("flow") in BLEEDING])
    starts = [start for start, _ in runs]
    # The newest period may still be going on; leave it out of the length average.
    ongoing = bool(runs) and (today - runs[-1][1]).days <= MAX_GAP_DAYS - 1
    finished_periods = [(end - start).days + 1 for start, end in (runs[:-1] if ongoing else runs)]
    cycle_lengths = [(b - a).days for a, b in zip(starts, starts[1:])]
    valid = [c for c in cycle_lengths if MIN_VALID_CYCLE <= c <= MAX_VALID_CYCLE][-HISTORY_CYCLES:]

    avg_cycle = round(mean(valid)) if valid else (pref_cycle or DEFAULT_CYCLE)
    avg_period = round(mean(finished_periods[-HISTORY_CYCLES:])) if finished_periods else (pref_period or DEFAULT_PERIOD)
    avg_period = max(1, min(avg_period, avg_cycle - LUTEAL_DAYS - 2))
    sd = pstdev(valid) if len(valid) >= 2 else None
    variation, regularity, regularity_text = _regularity(valid)

    flags = []
    if valid and avg_cycle < 24:
        flags.append("Your average cycle is shorter than 24 days (frequent periods).")
    if valid and avg_cycle > 38:
        flags.append("Your average cycle is longer than 38 days (infrequent periods).")
    if finished_periods and mean(finished_periods[-HISTORY_CYCLES:]) > 8:
        flags.append("Your periods usually last more than 8 days (prolonged bleeding).")

    history = [
        {"start": a.isoformat(), "length": length, "period": (runs[i][1] - runs[i][0]).days + 1}
        for i, (a, length) in enumerate(zip(starts, cycle_lengths))
    ][-12:]

    result = {
        "has_data": bool(runs),
        "today": today.isoformat(),
        "avg_cycle": avg_cycle,
        "avg_period": avg_period,
        "cycles_tracked": len(valid),
        "variation": variation,
        "sd": round(sd, 1) if sd is not None else None,
        "regularity": regularity,
        "regularity_text": regularity_text,
        "flags": flags,
        "history": history,
        "luteal_days": LUTEAL_DAYS,
        "phase_ranges": phase_ranges(avg_cycle, avg_period),
        "symptom_stats": _symptom_stats(days, runs, avg_cycle),
    }
    if not runs:
        return result

    last_start = starts[-1]
    cycle_day = (today - last_start).days + 1
    current_period = (runs[-1][1] - runs[-1][0]).days + 1
    if ongoing:
        current_period = max(current_period, avg_period)  # assume it lasts the usual length
    next_start = last_start + timedelta(days=avg_cycle)
    late_by = max(0, (today - next_start).days)
    if late_by:
        next_start = today  # expected any day now; shift later predictions from here
    window = max(1, round(sd)) if sd is not None else 2
    if (today - last_start).days > MAX_VALID_CYCLE:
        # Nothing logged for months: show no stale predictions.
        result.update(cycle_day=None, phase=None, stale=True, predicted=[])
        return result

    def projected(start, actual_period=None):
        ovulation = start + timedelta(days=avg_cycle - LUTEAL_DAYS - 1)
        period_days = actual_period or avg_period
        return {
            "start": start.isoformat(),
            "period_end": (start + timedelta(days=period_days - 1)).isoformat(),
            "ovulation": ovulation.isoformat(),
            "fertile_start": (ovulation - timedelta(days=5)).isoformat(),
            "fertile_end": (ovulation + timedelta(days=1)).isoformat(),
            "predicted": actual_period is None,
        }

    cycles = [projected(last_start, current_period)]
    cycles += [projected(next_start + timedelta(days=avg_cycle * k)) for k in range(6)]
    upcoming_ov = next(
        (c for c in cycles if date.fromisoformat(c["fertile_end"]) >= today), cycles[-1]
    )
    current = cycles[0]
    in_fertile = date.fromisoformat(current["fertile_start"]) <= today <= date.fromisoformat(current["fertile_end"])
    result.update(
        cycle_day=cycle_day,
        phase="luteal" if late_by else phase_for(min(cycle_day, avg_cycle), avg_cycle, current_period),
        late_by=late_by,
        last_start=last_start.isoformat(),
        next_period=next_start.isoformat(),
        next_window=[(next_start - timedelta(days=window)).isoformat(), (next_start + timedelta(days=window)).isoformat()],
        days_until_next=(next_start - today).days,
        next_ovulation=upcoming_ov["ovulation"],
        next_fertile=[upcoming_ov["fertile_start"], upcoming_ov["fertile_end"]],
        in_fertile_window=in_fertile and not late_by,
        predicted=cycles,
    )
    return result


def _symptom_stats(days, runs, avg_cycle):
    """Count logged symptoms per phase, placing each day inside its own cycle."""
    stats = {}
    starts = [start for start, _ in runs]
    for day, value in days.items():
        symptoms = value.get("symptoms") or []
        if not symptoms or not starts or day < starts[0]:
            continue
        idx = max(i for i, s in enumerate(starts) if s <= day)
        length = (starts[idx + 1] - starts[idx]).days if idx + 1 < len(starts) else avg_cycle
        period = (runs[idx][1] - runs[idx][0]).days + 1
        cycle_day = (day - starts[idx]).days + 1
        phase = phase_for(min(cycle_day, length), length, period)
        for symptom in symptoms:
            stats.setdefault(symptom, dict.fromkeys(PHASES, 0))[phase] += 1
    return stats


def _phase_on(day, runs, avg_cycle):
    """Phase of a past day inside its own logged cycle, or None before the first period."""
    starts = [start for start, _ in runs]
    if not starts or day < starts[0]:
        return None
    idx = max(i for i, s in enumerate(starts) if s <= day)
    length = (starts[idx + 1] - starts[idx]).days if idx + 1 < len(starts) else avg_cycle
    cycle_day = (day - starts[idx]).days + 1
    if cycle_day > MAX_VALID_CYCLE:
        return None
    return phase_for(min(cycle_day, length), length, (runs[idx][1] - runs[idx][0]).days + 1)


def phase_productivity(days, task_counts, today, avg_cycle, lookback=180):
    """Average tasks done per day and completion rate in each phase over the last `lookback` days.

    task_counts: {date: (total, completed)}
    """
    runs = find_periods([d for d, v in days.items() if v.get("flow") in BLEEDING])
    out = {p: {"days": 0, "total": 0, "done": 0} for p in PHASES}
    for offset in range(1, lookback + 1):
        day = today - timedelta(days=offset)
        phase = _phase_on(day, runs, avg_cycle)
        if not phase:
            continue
        total, done = task_counts.get(day, (0, 0))
        out[phase]["days"] += 1
        out[phase]["total"] += total
        out[phase]["done"] += done
    for row in out.values():
        row["done_per_day"] = round(row["done"] / row["days"], 2) if row["days"] else None
        row["rate"] = round(100 * row["done"] / row["total"]) if row["total"] else None
    return out


def _require_female():
    if current_user.gender != "female":
        return jsonify({"error": "The cycle tracker is available for female accounts."}), 403
    return None


def _serialize_day(row):
    return {"flow": row.flow, "symptoms": json.loads(row.symptoms or "[]"), "mood": row.mood, "note": row.note}


def _load_days():
    rows = CycleDay.query.filter_by(user_id=current_user.id).all()
    return {row.day: _serialize_day(row) for row in rows}


def _state():
    days = _load_days()
    summary = summarize(days, date.today(), current_user.cycle_len, current_user.period_len)
    return {
        "settings": {"cycle_len": current_user.cycle_len, "period_len": current_user.period_len},
        "days": {d.isoformat(): v for d, v in days.items()},
        "summary": summary,
    }


@bp.route("", methods=["GET"])
@login_required
def get_state():
    return _require_female() or jsonify(_state())


@bp.route("/productivity", methods=["GET"])
@login_required
def productivity():
    if denied := _require_female():
        return denied
    days = _load_days()
    today = date.today()
    summary = summarize(days, today, current_user.cycle_len, current_user.period_len)
    counts = {}
    since = today - timedelta(days=180)
    for task in Task.query.filter(Task.user_id == current_user.id, Task.due_date.between(since, today)):
        total, done = counts.get(task.due_date, (0, 0))
        counts[task.due_date] = (total + 1, done + bool(task.completed))
    return jsonify({
        "has_data": summary["has_data"],
        "phase": summary.get("phase"),
        "cycle_day": summary.get("cycle_day"),
        "phases": phase_productivity(days, counts, today, summary["avg_cycle"]),
    })


@bp.route("/day/<day_str>", methods=["PUT"])
@login_required
def put_day(day_str):
    if denied := _require_female():
        return denied
    try:
        day = date.fromisoformat(day_str)
    except ValueError:
        return jsonify({"error": "Date must use YYYY-MM-DD."}), 400
    if day > date.today() + timedelta(days=1):
        return jsonify({"error": "You can only log days up to today."}), 400
    body = json_body()
    flow = body.get("flow") or ""
    mood = body.get("mood") or ""
    note = str(body.get("note") or "")[:500]
    symptoms = body.get("symptoms") or []
    if flow not in FLOWS or mood not in MOODS:
        return jsonify({"error": "Unknown flow or mood."}), 400
    if not isinstance(symptoms, list) or any(s not in SYMPTOMS for s in symptoms):
        return jsonify({"error": "Unknown symptom."}), 400
    row = CycleDay.query.filter_by(user_id=current_user.id, day=day).first()
    if not (flow or mood or note.strip() or symptoms):
        if row:
            db.session.delete(row)
    else:
        row = row or CycleDay(user_id=current_user.id, day=day)
        row.flow, row.mood, row.note = flow, mood, note
        row.symptoms = json.dumps(sorted(set(symptoms)))
        db.session.add(row)
    db.session.commit()
    return jsonify(_state())


@bp.route("/period", methods=["POST"])
@login_required
def log_period():
    """Mark a whole period at once: `days` bleeding days starting at `start`."""
    if denied := _require_female():
        return denied
    body = json_body()
    try:
        start = date.fromisoformat(str(body.get("start")))
    except ValueError:
        return jsonify({"error": "Start must use YYYY-MM-DD."}), 400
    length = body.get("days", 1)
    if isinstance(length, bool) or not isinstance(length, int) or not 1 <= length <= 15:
        return jsonify({"error": "A period can be 1–15 days."}), 400
    if start > date.today() or start < date.today() - timedelta(days=730):
        return jsonify({"error": "Pick a start date within the last two years."}), 400
    existing = {r.day: r for r in CycleDay.query.filter_by(user_id=current_user.id).filter(
        CycleDay.day.between(start, start + timedelta(days=length - 1))).all()}
    for offset in range(length):
        day = start + timedelta(days=offset)
        if day > date.today():
            break
        row = existing.get(day) or CycleDay(user_id=current_user.id, day=day, symptoms="[]")
        if row.flow not in BLEEDING:
            row.flow = "medium"
        db.session.add(row)
    db.session.commit()
    return jsonify(_state())


@bp.route("/settings", methods=["PUT"])
@login_required
def put_settings():
    if denied := _require_female():
        return denied
    body = json_body()
    cycle_len, period_len = body.get("cycle_len"), body.get("period_len")
    for value, low, high in ((cycle_len, 15, 90), (period_len, 1, 15)):
        if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
            return jsonify({"error": "Cycle length must be 15–90 days and period length 1–15 days."}), 400
    current_user.cycle_len, current_user.period_len = cycle_len, period_len
    db.session.commit()
    return jsonify(_state())
