"""Settings kept with the account: how to plan and what to be told about."""
import json

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required

from .extensions import db, json_body
from .tasks import TIME_RE

bp = Blueprint("settings", __name__, url_prefix="/api/settings")
CATEGORIES = ("events", "tasks", "deadlines", "overdue", "focus", "habits", "milestones", "conflicts", "planning", "review")
DEFAULTS = {
    "plan": {
        "mode": "assisted", "order": "deadline", "work_start": "09:00", "work_end": "18:00", "focus_start": "09:00",
        "focus_end": "12:00", "max_daily": 360, "session": 90, "break": 10, "gap": 30, "weekends": False, "split": True,
    },
    "notify": {
        **dict.fromkeys(CATEGORIES, True), "review": False, "quiet_start": "", "quiet_end": "",
        "sound": True, "stay": False, "snooze": 10, "deadline_days": 1, "priority": "Low", "digest_time": "08:00",
        "review_time": "20:00",
    },
}
CHOICES = {"mode": ("manual", "assisted", "auto"), "order": ("deadline", "priority", "short"), "priority": ("Low", "Medium", "High")}
LIMITS = {"max_daily": (30, 1440), "session": (15, 480), "break": (0, 120), "gap": (0, 240), "snooze": (1, 240), "deadline_days": (0, 14)}
LABELS = {
    "max_daily": "The daily workload", "session": "The longest session", "break": "The break", "gap": "The gap between demanding sessions",
    "snooze": "The snooze time", "deadline_days": "The days before a deadline",
}


def get_settings(user):
    """The account's settings over the defaults, so that a setting added later has a value."""
    stored = json.loads(user.settings or "{}")
    return {part: {**values, **{k: v for k, v in stored.get(part, {}).items() if k in values}} for part, values in DEFAULTS.items()}


def clean_settings(part, raw, current):
    """`current` with the changes in `raw`. Raises ValueError with the reason a value can't be used."""
    if not isinstance(raw, dict):
        raise ValueError("Unknown setting.")
    new = dict(current)
    for key, value in raw.items():
        default = DEFAULTS[part].get(key)
        if default is None:
            raise ValueError(f"Unknown setting: {str(key)[:40]}.")
        if key in CHOICES:
            valid = value in CHOICES[key]
        elif key in LIMITS:
            low, high = LIMITS[key]
            if type(value) is not int or not low <= value <= high:
                raise ValueError(f"{LABELS[key]} must be {low} to {high}.")
            valid = True
        elif isinstance(default, bool):
            valid = isinstance(value, bool)
        else:
            valid = isinstance(value, str) and (bool(TIME_RE.match(value)) or (value == "" and key.startswith("quiet_")))
        if not valid:
            raise ValueError(f"That value does not fit the setting “{key.replace('_', ' ')}”.")
        new[key] = value
    if part == "plan":
        if new["work_end"] <= new["work_start"]:
            raise ValueError("Working hours must end after they start.")
        if new["focus_end"] <= new["focus_start"]:
            raise ValueError("The focus period must end after it starts.")
        if new["focus_end"] <= new["work_start"] or new["focus_start"] >= new["work_end"]:
            raise ValueError("The focus period lies outside your working hours.")
    elif bool(new["quiet_start"]) != bool(new["quiet_end"]):
        raise ValueError("Quiet hours need both a start and an end.")
    return new


@bp.route("", methods=["GET", "PATCH"])
@login_required
def settings():
    user = current_user._get_current_object()
    values = get_settings(user)
    if request.method == "PATCH":
        try:
            for part, raw in json_body().items():
                if part not in DEFAULTS:
                    raise ValueError("Unknown setting.")
                values[part] = clean_settings(part, raw, values[part])
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        user.settings = json.dumps(values)
        db.session.commit()
    return jsonify(values)
