"""Repeat rules. A task stores the rule of its series; the other days are worked out from it, never stored."""
import calendar
import re
from datetime import date, timedelta
from itertools import chain, count

from .quickadd import add_months, next_occurrence

WEEKDAYS = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")
NTH_RE = re.compile(r"(-1|[1-5])(MO|TU|WE|TH|FR|SA|SU)")
MAX_SKIPS = 366


def _day(value):
    try:
        return date.fromisoformat(value)
    except (TypeError, ValueError):
        raise ValueError("Repeat dates must use YYYY-MM-DD.") from None


def clean_rule(recurrence, raw):
    """Validate {every, days, until, count, skip} for a repeat; returns it without empty parts."""
    if not raw or not recurrence:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("Unknown repeat rule.")
    rule = {}
    for key, limit, message in (("every", 99, "Repeat every 1 to 99."), ("count", 999, "End after 1 to 999 times.")):
        value = raw.get(key)
        if value is None:
            continue
        if type(value) is not int or not 1 <= value <= limit:
            raise ValueError(message)
        rule[key] = value
    if rule.get("every") == 1 or recurrence == "weekdays":
        rule.pop("every", None)
    days = raw.get("days") or []
    fits = {"weekly": WEEKDAYS.__contains__, "monthly": NTH_RE.fullmatch, "yearly": NTH_RE.fullmatch}.get(recurrence)
    if not isinstance(days, list) or any(not isinstance(d, str) or not fits or not fits(d) for d in days):
        raise ValueError("Those days don't fit this repeat.")
    if days:
        rule["days"] = sorted(set(days), key=lambda d: (WEEKDAYS.index(d[-2:]), d))
    if raw.get("until"):
        if "count" in rule:
            raise ValueError("End the repeat on a date or after a number of times, not both.")
        rule["until"] = _day(raw["until"]).isoformat()
    skip = raw.get("skip") or []
    if not isinstance(skip, list) or len(skip) > MAX_SKIPS:
        raise ValueError(f"Skip at most {MAX_SKIPS} days.")
    if skip:
        rule["skip"] = sorted({_day(d).isoformat() for d in skip})
    return rule


def nth_weekday(year, month, code):
    """The 2nd Tuesday ('2TU') or last Friday ('-1FR') of a month; None when the month has no 5th one."""
    nth, weekday = int(code[:-2]), WEEKDAYS.index(code[-2:])
    last = calendar.monthrange(year, month)[1]
    if nth == -1:
        day = date(year, month, last)
        return day - timedelta(days=(day.weekday() - weekday) % 7)
    number = 1 + (weekday - date(year, month, 1).weekday()) % 7 + 7 * (nth - 1)
    return date(year, month, number) if number <= last else None


def _later_days(recurrence, rule, start, day):
    every, days = rule.get("every", 1), rule.get("days")
    if recurrence == "daily":
        yield from (start + timedelta(days=every * k) for k in count(1))
    elif recurrence == "weekdays":
        due = start
        while True:
            due = next_occurrence("weekdays", due)
            yield due
    elif recurrence == "weekly":
        monday = start - timedelta(days=start.weekday())
        offsets = sorted(WEEKDAYS.index(d) for d in days) if days else [start.weekday()]
        for k in count():
            for offset in offsets:
                yield monday + timedelta(days=7 * every * k + offset)
    else:
        months = every * (12 if recurrence == "yearly" else 1)
        for k in count():
            if days:
                month = add_months(start.replace(day=1), months * k)
                yield from sorted({nth_weekday(month.year, month.month, code) for code in days} - {None})
            else:
                yield add_months(start, months * k, day)


def series(recurrence, rule, start, day=None):
    """(number, date) of every time a series falls, beginning with `start` as number 0.

    Skipped days are left out but counted, as in RFC 5545. `day` is the day of the month the series began on.
    Endless unless the rule has an end, so the caller stops reading.
    """
    until = date.fromisoformat(rule["until"]) if rule.get("until") else date.max
    skip, number = set(rule.get("skip") or ()), 0
    try:
        for due in chain([start], (d for d in _later_days(recurrence, rule, start, day) if d > start)):
            if due > until or number >= rule.get("count", number + 1):
                return
            if due.isoformat() not in skip:
                yield number, due
            number += 1
    except (OverflowError, ValueError):  # past the year 9999
        return


def advance(recurrence, rule, start, after, day=None):
    """The first day of a series later than `after` with the rule for what is left, or None when it has ended."""
    for number, due in series(recurrence, rule, start, day):
        if due > after:
            rest = dict(rule)
            if "count" in rest:
                rest["count"] -= number
            if "skip" in rest:
                rest["skip"] = [d for d in rest["skip"] if d > due.isoformat()]
            return due, {key: value for key, value in rest.items() if value}
    return None
