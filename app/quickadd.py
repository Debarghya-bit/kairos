"""Plain-text task entry: "Pay rent fri 5pm !high every month" -> task fields.

Also holds the recurrence date maths shared by the task API.
"""

import calendar
import re
from datetime import date, timedelta

RECURRENCES = ("", "daily", "weekdays", "weekly", "monthly", "yearly")
_DAYS = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4, "sat": 5, "sun": 6}
_DAY_RE = r"(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)"
_MONTHS = {m.lower(): i for i, m in enumerate(calendar.month_abbr) if m}
_MON_RE = r"(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
_PRIORITY = [
    (re.compile(r"(?:^|\s)(?:!high|!h|!1|p1)(?=\s|$)", re.I), "High"),
    (re.compile(r"(?:^|\s)(?:!medium|!med|!m|!2|p2)(?=\s|$)", re.I), "Medium"),
    (re.compile(r"(?:^|\s)(?:!low|!l|!3|p3)(?=\s|$)", re.I), "Low"),
]
_REPEAT = [
    (re.compile(r"\b(?:every\s+day|daily)\b", re.I), "daily"),
    (re.compile(r"\b(?:every\s+weekday|weekdays)\b", re.I), "weekdays"),
    (re.compile(r"\b(?:every\s+week|weekly)\b", re.I), "weekly"),
    (re.compile(r"\b(?:every\s+month|monthly)\b", re.I), "monthly"),
    (re.compile(r"\b(?:every\s+year|yearly|annually)\b", re.I), "yearly"),
]
_EVERY_DAY = re.compile(rf"\bevery\s+{_DAY_RE}\b", re.I)
_TIME = r"(\d{1,2})(?::(\d{2}))?\s*(am|pm)?"
_TIME_RE = re.compile(rf"(?:\bat\s+)?\b{_TIME}(?:\s*(?:-|–|to)\s*{_TIME})?(?=\s|$|[,;](?!\d))", re.I)


def _weekday(token):
    return _DAYS[token[:3].lower()]


def _next_weekday(today, wd):
    """Today if it is that weekday, otherwise the coming one."""
    return today + timedelta(days=(wd - today.weekday()) % 7)


def add_months(d, months, day=None):
    month = d.month - 1 + months
    year, month = d.year + month // 12, month % 12 + 1
    return date(year, month, min(day or d.day, calendar.monthrange(year, month)[1]))


def next_occurrence(rule, d, day=None):
    """The date after `d` on which a task repeating by `rule` falls again.

    `day` is the day of the month the series started on, so Jan 31 -> Feb 28 -> Mar 31.
    """
    if rule == "daily":
        return d + timedelta(days=1)
    if rule == "weekdays":
        d += timedelta(days=1)
        while d.weekday() >= 5:
            d += timedelta(days=1)
        return d
    if rule == "weekly":
        return d + timedelta(days=7)
    if rule == "monthly":
        return add_months(d, 1, day)
    if rule == "yearly":
        return add_months(d, 12, day)
    raise ValueError(rule)


def _clock(h, m, ampm, pair_ampm=None):
    """24h minutes, or None when the numbers are not a time."""
    h, m = int(h), int(m or 0)
    ampm = (ampm or pair_ampm or "").lower()
    if ampm:
        if not 1 <= h <= 12:
            return None
        h = h % 12 + (12 if ampm == "pm" else 0)
    if h > 23 or m > 59:
        return None
    return h * 60 + m


def _take_time(text):
    """Find '5pm', '17:30', 'at 9', '9-10:30am'; a bare number is never a time."""
    for match in _TIME_RE.finditer(text):
        h1, m1, ap1, h2, m2, ap2 = match.groups()
        explicit = match.group(0).lower().startswith("at") or m1 or ap1 or (h2 and (m2 or ap2))
        if not explicit:
            continue
        bare_at = not (m1 or ap1 or ap2)
        start = _clock(h1, m1, ap1, ap2 if h2 else None)
        if start is not None and bare_at and int(h1) <= 6:
            start += 12 * 60  # "at 5" means 5 pm
        end = _clock(h2, m2, ap2, ap1) if h2 else None
        if start is not None and end is not None and end <= start:
            if (ap2 or "").lower() == "pm" and not ap1:
                start = _clock(h1, m1, "am")  # "11-1pm" starts in the morning
            elif not ap2 and end < 12 * 60:
                end += 12 * 60  # "at 5-7", "11am-1", "10:30-1" end in the afternoon
        if start is None or (h2 and (end is None or end <= start)):
            continue
        return start, end, text[: match.start()] + " " + text[match.end():]
    return None, None, text


def _take_date(text, today):
    patterns = [
        (re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b"), lambda m: date(int(m[1]), int(m[2]), int(m[3]))),
        (re.compile(r"\b(?:today|tod)\b", re.I), lambda m: today),
        (re.compile(r"\b(?:tomorrow|tmrw?|tmr)\b", re.I), lambda m: today + timedelta(days=1)),
        (re.compile(r"\bin\s+(\d{1,3})\s+(day|week)s?\b", re.I),
         lambda m: today + timedelta(days=int(m[1]) * (7 if m[2].lower() == "week" else 1))),
        (re.compile(rf"\b(?:on\s+)?next\s+{_DAY_RE}\b", re.I),
         lambda m: _next_weekday(today, _weekday(m[1])) + timedelta(days=7 if _weekday(m[1]) == today.weekday() else 0)),
        (re.compile(rf"\b(?:on\s+)?{_DAY_RE}\b", re.I), lambda m: _next_weekday(today, _weekday(m[1]))),
        (re.compile(rf"\b(?:on\s+)?{_MON_RE}\s+(\d{{1,2}})(?:,?\s+(\d{{4}}))?\b", re.I),
         lambda m: _month_day(today, m[1], m[2], m[3])),
        (re.compile(rf"\b(?:on\s+)?(\d{{1,2}})\s+{_MON_RE}(?:,?\s+(\d{{4}}))?\b", re.I),
         lambda m: _month_day(today, m[2], m[1], m[3])),
    ]
    for regex, build in patterns:
        match = regex.search(text)
        if not match:
            continue
        try:
            found = build(match)
        except ValueError:
            continue
        return found, text[: match.start()] + " " + text[match.end():]
    return None, text


def _month_day(today, month_name, day, year):
    found = date(int(year) if year else today.year, _MONTHS[month_name[:3].lower()], int(day))
    if not year and found < today:
        found = found.replace(year=today.year + 1)
    return found


def parse_quick(text, today):
    """Split typed text into task fields; anything not recognised stays in the title."""
    rest = f" {text.strip()} "
    priority = None
    for regex, value in _PRIORITY:
        if regex.search(rest):
            priority = value
            rest = regex.sub(" ", rest)
            break

    recurrence = ""
    due = None
    every = _EVERY_DAY.search(rest)
    if every:
        recurrence = "weekly"
        due = _next_weekday(today, _weekday(every[1]))
        rest = rest[: every.start()] + " " + rest[every.end():]
    else:
        for regex, value in _REPEAT:
            if regex.search(rest):
                recurrence = value
                rest = regex.sub(" ", rest)
                break

    start, end, rest = _take_time(rest)
    if due is None:
        due, rest = _take_date(rest, today)

    content = re.sub(r"\s+([,;])", r"\1", re.sub(r"\s+", " ", rest)).strip(" ,;") or text.strip()
    result = {"content": content[:200], "priority": priority, "recurrence": recurrence,
              "date": due.isoformat() if due else None, "start_time": None, "end_time": None}
    if start is not None:
        end = end if end is not None else min(start + 60, 23 * 60 + 59)
        result["start_time"] = f"{start // 60:02d}:{start % 60:02d}"
        result["end_time"] = f"{end // 60:02d}:{end % 60:02d}"
    if recurrence == "weekdays" and due is None:
        due = today
        while due.weekday() >= 5:
            due += timedelta(days=1)
        result["date"] = due.isoformat()
    return result
