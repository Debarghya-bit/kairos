"""Calendar import and export as .ics files (RFC 5545), which Google Calendar, Outlook and Apple Calendar all use."""

import html
import json
import re
from datetime import date, datetime, timedelta, timezone

from flask import Blueprint, Response, jsonify, request
from flask_login import current_user, login_required

from .extensions import db
from .models import Task
from .recurrence import NTH_RE, WEEKDAYS, advance
from .tasks import _payload

bp = Blueprint("calendar_file", __name__, url_prefix="/api/calendar")
MAX_BYTES = 10 * 1024 * 1024
MAX_EVENTS = 5000
RULES = {
    "daily": "FREQ=DAILY", "weekdays": "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "weekly": "FREQ=WEEKLY",
    "monthly": "FREQ=MONTHLY", "yearly": "FREQ=YEARLY",
}
MONTH_ENDS = ["28", "29", "30", "31"]


class CalendarError(ValueError):
    """A problem with the whole file, worded for the user."""


# --- Reading ---


def _unescape(value):
    return re.sub(r"\\(.)", lambda m: "\n" if m[1] in "nN" else m[1], value, flags=re.S)


def _parse_line(line):
    """'DTSTART;TZID="Asia/Kolkata":20261224T090000' -> ('DTSTART', {'TZID': 'Asia/Kolkata'}, '20261224T090000')."""
    match = re.match(r'([^:;"]+)((?:;[^=:;]+=(?:"[^"]*"|[^:;,"]*)(?:,(?:"[^"]*"|[^:;,"]*))*)*):(.*)', line, re.S)
    if not match:
        return None
    params = dict(re.findall(r';([^=:;]+)=("[^"]*"|[^:;]*)', match[2]))
    return match[1].upper(), {k.upper(): v.strip('"') for k, v in params.items()}, match[3]


def _components(text):
    """Every BEGIN..END block as (name, {property: (params, value)}, [inner blocks]), outermost list first."""
    root = ("", {}, [])
    stack = [root]
    for line in re.sub(r"\r?\n[ \t]", "", text).splitlines():
        parsed = _parse_line(line)
        if not parsed:
            continue
        name, params, value = parsed
        if name == "BEGIN":
            block = (value.strip().upper(), {}, [])
            stack[-1][2].append(block)
            stack.append(block)
        elif name == "END":
            if len(stack) > 1:
                stack.pop()
        elif name in ("EXDATE", "RDATE"):  # the two that may come on several lines, each with its own zone
            stack[-1][1].setdefault(name, []).extend((params, part) for part in value.split(",") if part.strip())
        else:
            stack[-1][1].setdefault(name, (params, value))
    return root[2]


def _rule(value):
    return dict(part.split("=", 1) for part in value.upper().split(";") if "=" in part)


def _stamp(value):
    return datetime.strptime(value.rstrip("Z"), "%Y%m%dT%H%M%S")


class _Zone:
    """A VTIMEZONE block. The file carries its own rules, so Outlook's own zone names work like any other."""

    def __init__(self, parts):
        self.parts = []
        for _, props, _ in parts:
            sign, hours, minutes = re.match(r"([+-])(\d\d)(\d\d)", props["TZOFFSETTO"][1]).groups()
            offset = timedelta(hours=int(hours), minutes=int(minutes)) * (-1 if sign == "-" else 1)
            rule = _rule(props["RRULE"][1]) if "RRULE" in props else {}
            self.parts.append((_stamp(props["DTSTART"][1]), rule, offset))

    @staticmethod
    def _change(first, rule, year):
        """When this part starts to apply in `year` (or its only start, when it does not repeat)."""
        by_day = re.fullmatch(r"([+-]?\d)([A-Z]{2})", rule.get("BYDAY", ""))
        year = min(year, int(rule.get("UNTIL", "9999")[:4]))  # after the end of a rule its last change still counts
        if not by_day or year < first.year:
            return first
        month, nth, weekday = int(rule.get("BYMONTH", first.month)), int(by_day[1]), WEEKDAYS.index(by_day[2])
        if nth > 0:
            day = date(year, month, 1)
            day += timedelta(days=(weekday - day.weekday()) % 7 + 7 * (nth - 1))
        else:
            day = date(year + month // 12, month % 12 + 1, 1) - timedelta(days=1)
            day -= timedelta(days=(day.weekday() - weekday) % 7 + 7 * (-nth - 1))
        return datetime.combine(day, first.time())

    def offset(self, local):
        started = [(self._change(first, rule, year), offset)
                   for first, rule, offset in self.parts for year in (local.year - 1, local.year)]
        begun = [item for item in started if item[0] <= local]
        return max(begun, key=lambda item: item[0])[1] if begun else min(started, key=lambda item: item[0])[1]


def _moment(prop, zones):
    """A date for an all-day value, otherwise a datetime in this computer's time zone."""
    params, value = prop
    value = value.strip()
    if params.get("VALUE", "").upper() == "DATE" or re.fullmatch(r"\d{8}", value):
        return datetime.strptime(value[:8], "%Y%m%d").date()
    local = _stamp(value)
    if value.endswith("Z"):
        return local.replace(tzinfo=timezone.utc).astimezone().replace(tzinfo=None)
    zone = zones.get(params.get("TZID"))
    if zone is None:  # "floating": the same clock time everywhere
        return local
    return local.replace(tzinfo=timezone(zone.offset(local))).astimezone().replace(tzinfo=None)


def _duration(value):
    match = re.fullmatch(r"\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?", value.strip().upper())
    weeks, days, hours, minutes, seconds = (int(n or 0) for n in match.groups()) if match else (0,) * 5
    return timedelta(weeks=weeks, days=days, hours=hours, minutes=minutes, seconds=seconds)


def _repeat(rule, raw, shift):
    """(Kairos repeat, its details) for an RRULE, or None when Kairos has no such rule.

    `raw` is the first day as written in the file and `shift` the days added by converting it to local time.
    """
    freq, codes = rule.get("FREQ"), [d.lstrip("+") for d in rule.get("BYDAY", "").split(",") if d]
    every, position = int(rule.get("INTERVAL") or 1), rule.get("BYSETPOS")
    if position and len(codes) == 1 and codes[0] in WEEKDAYS and freq in ("MONTHLY", "YEARLY"):  # Outlook's way to write 2TU
        codes, position = [position + codes[0]], None
    if position or not 1 <= every <= 99 or any(k in rule for k in ("BYYEARDAY", "BYWEEKNO", "BYHOUR", "BYMINUTE", "BYSECOND")):
        return None
    details = {"every": every} if every > 1 else {}
    if "COUNT" in rule:
        if not 1 <= int(rule["COUNT"]) <= 999:
            return None
        details["count"] = int(rule["COUNT"])
    if freq == "WEEKLY" or (freq == "DAILY" and codes and every == 1):
        if any(code not in WEEKDAYS for code in codes) or "BYMONTH" in rule or "BYMONTHDAY" in rule:
            return None
        moved = [WEEKDAYS.index(code) + shift for code in codes]
        # Which week a Sunday belongs to only matters when weeks are left out.
        if every > 1 and (any(not 0 <= day < 7 for day in moved) or (len(codes) > 1 and "SU" in codes and rule.get("WKST", "MO") != "MO")):
            return None
        days = sorted({day % 7 for day in moved})
        if days == [0, 1, 2, 3, 4] and every == 1:
            return "weekdays", details
        if days and days != [(raw.weekday() + shift) % 7]:
            details["days"] = [WEEKDAYS[day] for day in days]
        return "weekly", details
    if freq in ("MONTHLY", "YEARLY") and codes:  # "every second Tuesday"
        month_fits = rule.get("BYMONTH", "") == str(raw.month) if freq == "YEARLY" else "BYMONTH" not in rule
        if shift or "BYMONTHDAY" in rule or not month_fits or not all(NTH_RE.fullmatch(code) for code in codes):
            return None
        return freq.lower(), {**details, "days": codes}
    same_day = rule.get("BYMONTHDAY", str(raw.day)) == str(raw.day) and rule.get("BYMONTH", str(raw.month)) == str(raw.month)
    simple = {"DAILY": "daily", "MONTHLY": "monthly", "YEARLY": "yearly"}.get(freq)
    return (simple, details) if simple and not codes and same_day and (freq == "YEARLY" or "BYMONTH" not in rule) else None


def _describe(props, start, last_day):
    text = _unescape(props.get("DESCRIPTION", ({}, ""))[1])
    if re.search(r"<(?:br|p|a|b|ul|li|span|div)\b", text, re.I):  # Google writes rich descriptions as HTML
        text = html.unescape(re.sub(r"<[^>]+>", "", re.sub(r"<br\s*/?>|</p>|</li>", "\n", text, flags=re.I)))
    place = _unescape(props.get("LOCATION", ({}, ""))[1]).strip()
    until = f"Until {last_day.isoformat()}" if last_day > start else ""
    return "\n".join(part for part in (until, place, text.strip()) if part)[:1000]


def _read_event(props, zones, today, changed=()):
    """Task fields for one VEVENT in a list, empty when it is over, and whether its repeat was dropped.

    `changed` holds the days on which this series was moved or cancelled: it skips them.
    """
    start = _moment(props["DTSTART"], zones)
    all_day = not isinstance(start, datetime)
    first = start if all_day else start.date()
    if "DTEND" in props:
        end = _moment(props["DTEND"], zones)
    else:
        end = start + (_duration(props["DURATION"][1]) if "DURATION" in props else timedelta(days=1 if all_day else 0))
    # An all-day event ends on the morning after its last day.
    last_day = max(first, end - timedelta(days=1) if all_day else (end - timedelta(minutes=1)).date())
    fields = {
        "content": " ".join(_unescape(props.get("SUMMARY", ({}, ""))[1]).split())[:200] or "Untitled event",
        "description": _describe(props, first, last_day), "all_day": all_day,
        "kind": "task" if props.get("X-KAIROS-KIND", ({}, ""))[1].strip().upper() == "TASK" else "event",
    }
    if not all_day:
        if end < start + timedelta(minutes=1):
            end = start + timedelta(hours=1)
        begin, finish = start.strftime("%H:%M"), end.strftime("%H:%M") if end.date() == first else "23:59"
        fields.update({"start_time": min(begin, "23:58"), "end_time": finish})

    rule = _rule(props["RRULE"][1]) if "RRULE" in props else {}
    if "UNTIL" in rule and rule["UNTIL"][:8] < today.strftime("%Y%m%d"):
        rule = {}  # the series is over
    raw = datetime.strptime(props["DTSTART"][1].strip()[:8], "%Y%m%d").date()
    repeat_day, month_days = first.day, rule.get("BYMONTHDAY", "").split(",")
    if rule.get("BYSETPOS") == "-1" and month_days == MONTH_ENDS[:len(month_days)] and rule.get("FREQ") == "MONTHLY":  # see write_events
        repeat_day = int(month_days[-1])
        del rule["BYSETPOS"], rule["BYMONTHDAY"]
    repeat = _repeat(rule, raw, (first - raw).days) if rule else None
    if repeat:
        recurrence, details = repeat
        if "UNTIL" in rule:
            until = _moment(({}, rule["UNTIL"]), zones)
            details["until"] = (until.date() if isinstance(until, datetime) else until).isoformat()
        gone = {_moment(prop, zones) for prop in props.get("EXDATE", [])}
        details["skip"] = sorted({(day.date() if isinstance(day, datetime) else day).isoformat() for day in gone | set(changed)})
        due = first
        if recurrence in ("daily", "weekdays", "weekly") and "count" not in details and due < today:
            step = details.get("every", 1) * (1 if recurrence == "daily" else 7)
            due += timedelta(days=(today - due).days // step * step)  # a series can be decades old
        coming = advance(recurrence, details, due, today - timedelta(days=1), repeat_day)
        if not coming:
            return [], False
        return [{**fields, "date": coming[0].isoformat(), "recurrence": recurrence, "repeat": coming[1],
                 "repeat_day": repeat_day if recurrence in ("monthly", "yearly") else None}], False
    if last_day >= today and first not in changed:
        return [{**fields, "date": max(first, today).isoformat(), "recurrence": "", "repeat_day": None}], bool(rule)
    return [], bool(rule)


def read_events(text, today):
    """Task fields for the events in an .ics file, and how many were past, unreadable or lost their repeat."""
    calendars = [block for block in _components(text) if block[0] == "VCALENDAR"]
    if not calendars:
        raise CalendarError("This is not a calendar (.ics) file.")
    blocks = [block for calendar in calendars for block in calendar[2]]
    events = [props for name, props, _ in blocks
              if name == "VEVENT" and props.get("X-KAIROS-KIND", ({}, ""))[1] != "SESSION"]  # part of a task that is in the file too
    if len(events) > MAX_EVENTS:
        raise CalendarError(f"This file has more than {MAX_EVENTS} events. Export a shorter period and try again.")
    tasks, counts = [], {"past": 0, "once": 0, "missed": 0, "moved": 0, "unreadable": 0}
    zones = {}
    for name, props, inner in blocks:
        if name == "VTIMEZONE" and "TZID" in props:
            zones[props["TZID"][1]] = _Zone(inner)
    changed = {}  # one moved or cancelled day of a series is an event of its own, with the id of the series
    for props in events:
        if "RECURRENCE-ID" in props:
            try:
                day = _moment(props["RECURRENCE-ID"], zones)
            except (ValueError, KeyError, OverflowError, OSError):
                continue
            changed.setdefault(props.get("UID", ({}, ""))[1], set()).add(day.date() if isinstance(day, datetime) else day)
            counts["moved"] += "RANGE" in props["RECURRENCE-ID"][0]  # "this and all later days": only this one is moved
    for props in events:
        if props.get("STATUS", ({}, ""))[1].strip().upper() == "CANCELLED":
            continue
        try:
            days = changed.get(props.get("UID", ({}, ""))[1], set()) if "RRULE" in props else set()
            found, dropped_repeat = _read_event(props, zones, today, days)
        except (ValueError, KeyError, TypeError, AttributeError, OverflowError, OSError):  # like a day as its start and a time as its end
            counts["unreadable"] += 1
            continue
        tasks += found
        if dropped_repeat:
            counts["once" if found else "missed"] += 1
        elif not found:
            counts["past"] += 1
        counts["moved"] += len(props.get("RDATE", [])) if found else 0  # extra days outside the rule
    return tasks, counts


# --- Writing ---


def _escape(value):
    return re.sub(r"([\\;,])", r"\\\1", value).replace("\r\n", "\n").replace("\n", "\\n")


def _fold(line):
    """Lines may hold 75 bytes; longer ones continue on the next line after a space."""
    out, size = [], 0
    for char in line:
        width = len(char.encode("utf-8"))
        if size + width > 74:
            out.append("\r\n ")
            size = 1
        out.append(char)
        size += width
    return "".join(out)


def _repeat_lines(task):
    """RRULE and EXDATE of a repeating task."""
    details, repeat_day = json.loads(task.repeat_rule or "{}"), task.repeat_day or task.due_date.day
    if task.recurrence == "weekly" and details.get("days"):
        rule = f"FREQ=WEEKLY;BYDAY={','.join(details['days'])}"
    elif details.get("days"):
        month = f";BYMONTH={task.due_date.month}" if task.recurrence == "yearly" else ""
        rule = f"FREQ={task.recurrence.upper()}{month};BYDAY={','.join(details['days'])}"
    else:
        rule = RULES[task.recurrence]
        if task.recurrence == "monthly" and repeat_day > 28:  # in a shorter month: its last day
            rule += f";BYMONTHDAY={','.join(map(str, range(28, repeat_day + 1)))};BYSETPOS=-1"
    timed = not task.all_day and task.start_time
    if details.get("every"):
        rule += f";INTERVAL={details['every']}"
    if details.get("count"):
        rule += f";COUNT={details['count']}"
    if details.get("until"):
        rule += f";UNTIL={details['until'].replace('-', '')}" + ("T235959" if timed else "")
    lines = [f"RRULE:{rule}"]
    for day in details.get("skip", []):
        day = day.replace("-", "")
        lines.append(f"EXDATE:{day}T{task.start_time.replace(':', '')}00" if timed else f"EXDATE;VALUE=DATE:{day}")
    return lines


def write_events(tasks):
    now = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Kairos//Calendar//EN", "CALSCALE:GREGORIAN"]
    for task in tasks:
        day = task.due_date.strftime("%Y%m%d")
        lines += ["BEGIN:VEVENT", f"UID:task-{task.id}@kairos.local", f"DTSTAMP:{now}", f"SUMMARY:{_escape(task.content)}"]
        if task.all_day or not task.start_time:
            lines += [f"DTSTART;VALUE=DATE:{day}", f"DTEND;VALUE=DATE:{task.due_date + timedelta(days=1):%Y%m%d}"]
        else:
            # No zone on purpose: the event keeps its clock time in whichever calendar opens it.
            end = task.end_time or task.start_time
            lines += [f"DTSTART:{day}T{task.start_time.replace(':', '')}00", f"DTEND:{day}T{end.replace(':', '')}00"]
        if task.recurrence:
            lines += _repeat_lines(task)
        if task.description:
            lines.append(f"DESCRIPTION:{_escape(task.description)}")
        if task.kind == "task":
            lines.append("X-KAIROS-KIND:TASK")
        lines.append("END:VEVENT")
        for number, slot in enumerate(json.loads(task.sessions or "[]"), 2):  # later sessions, for the other calendar's eyes only
            day = slot["date"].replace("-", "")
            lines += ["BEGIN:VEVENT", f"UID:task-{task.id}-{number}@kairos.local", f"DTSTAMP:{now}", f"SUMMARY:{_escape(task.content)} ({number})",
                      f"DTSTART:{day}T{slot['start'].replace(':', '')}00", f"DTEND:{day}T{slot['end'].replace(':', '')}00",
                      "X-KAIROS-KIND:SESSION", "END:VEVENT"]
    return "\r\n".join(map(_fold, [*lines, "END:VCALENDAR", ""]))


@bp.route("/export")
@login_required
def export_calendar():
    tasks = Task.query.filter(Task.user_id == current_user.id, Task.due_date.isnot(None)).order_by(Task.due_date, Task.id)
    return Response(write_events(tasks), mimetype="text/calendar",
                    headers={"Content-Disposition": 'attachment; filename="kairos-calendar.ics"'})


def _known_by(title, due, start, description, recurrence, repeat_day, rule):
    """What an event is recognised by in a later import: its title, day and start time.

    The day of a series, or of an event that is going on now, moves along with today, so those have a second mark.
    """
    marks = {(title, start, due)}
    if recurrence:
        day, days = repeat_day or due.day, json.loads(rule or "{}").get("days")
        if recurrence == "weekly":  # Kairos used to keep one task for each weekday
            marks |= {(title, start, recurrence, weekday) for weekday in map(WEEKDAYS.index, days or [WEEKDAYS[due.weekday()]])}
        else:
            marks.add((title, start, recurrence, tuple(days or ()) or {"monthly": day, "yearly": (due.month, day)}.get(recurrence)))
    if re.match(r"Until \d{4}-", description):
        marks.add((title, start, description))
    return marks


@bp.route("/import", methods=["POST"])
@login_required
def import_calendar():
    upload = request.files.get("file")
    raw = upload.read(MAX_BYTES + 1) if upload else b""
    if not raw:
        return jsonify({"error": "Choose an .ics file."}), 400
    if len(raw) > MAX_BYTES:
        return jsonify({"error": "That calendar file is larger than 10 MB."}), 400
    try:
        today = date.fromisoformat(str(request.form.get("today")))
    except ValueError:
        today = date.today()
    try:
        events, counts = read_events(raw.decode("utf-8-sig", errors="replace"), today)
    except CalendarError as exc:
        return jsonify({"error": str(exc)}), 400
    except (ValueError, KeyError, AttributeError):  # a damaged time zone block
        return jsonify({"error": "Kairos could not read this calendar file."}), 400

    # Importing the same file again adds nothing.
    existing = set()
    for t in Task.query.filter(Task.user_id == current_user.id, Task.due_date.isnot(None)):
        existing |= _known_by(t.content, t.due_date, t.start_time, t.description or "", t.recurrence, t.repeat_day, t.repeat_rule)
    added = 0
    for event in events:
        fields, error = _payload(event)
        if error:
            continue
        known_by = _known_by(fields["content"], fields["due_date"], fields["start_time"], fields["description"],
                             fields["recurrence"], event["repeat_day"], fields["repeat_rule"])
        if known_by & existing:
            continue
        existing |= known_by
        db.session.add(Task(**fields, repeat_day=event["repeat_day"], user_id=current_user.id))
        added += 1
    db.session.commit()
    return jsonify({"added": added, "known": len(events) - added, **counts})
