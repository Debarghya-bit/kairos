"""The scheduling engine: plain functions on plain data, so the same input always gives the same plan.

Tasks are placed one by one, in the order the user prefers and never before the task they wait for. Every day from the
first allowed one to the deadline offers its free stretches inside working hours; each possible start gets points:

    -10 for every day later                    sooner is safer
    -10 x (planned minutes / daily limit)      spread the work
    +15 demanding work in the focus period     demanding: high priority, or an hour and longer
     -5 light work in the focus period         keep it for demanding work

The highest score wins, and the earliest start when scores are equal. Nothing is placed over an event, another task or
a habit's time, over the daily limit, or after a deadline that can still be met.
"""
from datetime import date, timedelta

HORIZON = 14  # days a task without a deadline may move
LOOK_AHEAD = 60  # days of commitments the engine sees; later deadlines are planned within them
ASSUMED = 30  # minutes for a task without an estimate or a time
SMALLEST = 30  # minutes of the smallest session a task is split into
MAX_SESSIONS = 200  # more sessions of one task: enough for the longest estimate, 100 hours, in the smallest ones
STEP = 5
RANK = {"High": 0, "Medium": 1, "Low": 2}


def to_minutes(clock):
    return int(clock[:2]) * 60 + int(clock[3:5])


def to_clock(minutes):
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def length(minutes):
    hours, rest = divmod(minutes, 60)
    return " ".join(part for part in (f"{hours} h" if hours else "", f"{rest} min" if rest or not hours else "") if part)


def nice_day(day):
    return f"{day.strftime('%a')} {day.day} {day.strftime('%b')}"


def demanding(task, minutes=None):
    return task["priority"] == "High" or (minutes or task.get("estimate") or 0) >= 60


def needed(task):
    """Minutes to plan: the estimate, or else the length of the time the task already had."""
    had = [(task["start_time"], task["end_time"])] + [(s["start"], s["end"]) for s in task["sessions"]]
    return task["estimate"] or sum(to_minutes(end) - to_minutes(start) for start, end in had if start) or ASSUMED


def last_slot(task):
    """The latest of a task's slots. That can be its first one: each of them can be dragged to another day."""
    own = {"date": task["date"], "start": task["start_time"], "end": task["end_time"]}
    return max([own, *task["sessions"]], key=lambda slot: (slot["date"] or "", slot["end"] or "24:00"))


class Agenda:
    """What each day already holds: blocks of (start, end, item), and the minutes of planned work."""

    def __init__(self, items, prefs, now):
        self.prefs, self.today, self.now = prefs, now.date(), now.hour * 60 + now.minute
        self.blocks, self.load, self.all_day = {}, {}, {}
        for item in items:
            day = date.fromisoformat(item["date"])
            if item["all_day"] or not item["start_time"]:
                if item["kind"] == "event":
                    self.all_day.setdefault(day, []).append(item["content"])
                continue
            self.add(day, to_minutes(item["start_time"]), to_minutes(item["end_time"]), item)

    def add(self, day, start, end, item):
        if item["kind"] == "task":
            self.load[day] = self.load.get(day, 0) + end - start
        if not item["completed"]:  # a task finished early gives its time back
            self.blocks.setdefault(day, []).append((start, end, item))

    def works_on(self, day):
        return self.prefs["weekends"] or day.weekday() < 5

    def free(self, day, hard=False, spaced=True, also=()):
        """Free stretches of a day's working hours, with room for breaks around other tasks. They are free on the days in `also` too."""
        if not self.works_on(day) or day < self.today:
            return []
        start, end = to_minutes(self.prefs["work_start"]), to_minutes(self.prefs["work_end"])
        if day == self.today:
            start = max(start, -(-self.now // STEP) * STEP)
        found = []
        for begin, finish, item in sorted((b for d in (day, *also) for b in self.blocks.get(d, [])), key=lambda b: b[:2]):
            pad = 0
            if spaced and item["kind"] == "task":
                pad = max(self.prefs["break"], self.prefs["gap"] if hard and demanding(item, finish - begin) else 0)
            if begin - pad > start:
                found.append((start, min(begin - pad, end)))
            start = max(start, finish + pad)
        if start < end:
            found.append((start, end))
        return [(a, b) for a, b in found if b > a]

    def overlaps(self, day, start, end, ignore=()):
        return [item for a, b, item in self.blocks.get(day, []) if a < end and b > start and item["id"] not in ignore]

    def best(self, first, last, minutes, hard, not_before=None, also=()):
        """The best (score, day, start) for one session, or None."""
        focus = to_minutes(self.prefs["focus_start"]), to_minutes(self.prefs["focus_end"])
        limit, best = self.prefs["max_daily"], None
        for offset in range((last - first).days + 1):
            day = first + timedelta(days=offset)
            load = self.load.get(day, 0)
            if load + minutes > limit:
                continue
            for a, b in self.free(day, hard, also=also):
                if not_before and day == not_before[0]:
                    a = max(a, not_before[1])
                for start in {a, max(a, focus[0])}:
                    if start + minutes > b:
                        continue
                    in_focus = focus[0] <= start and start + minutes <= focus[1]
                    points = -10 * offset - 10 * load / limit + (15 if hard else -5) * in_focus
                    key = (points, -offset, -start)
                    if best is None or key > best[0]:
                        best = key, day, start
        return best


def _pieces(agenda, first, last, minutes, hard, not_before, split, also=()):
    """Place `minutes` of work, in one go or in sessions. Returns the slots and the minutes that found no room."""
    limit, slots, left, taken = agenda.prefs["session"], [], minutes, []
    least = min(SMALLEST, limit)
    while left > 0 and len(slots) <= MAX_SESSIONS:
        whole = min(left, limit) if split else left
        if split and 0 < left - whole < least:  # no crumb at the end
            whole = left if left <= limit * 1.25 else left - least
        sizes = [whole] + ([size for size in (90, 60, 45, SMALLEST) if size < whole] if split else [])
        found = next(((size, spot) for size in sizes if (spot := agenda.best(first, last, size, hard, not_before, also))), None)
        if not found:
            break
        size, (_, day, start) = found
        block = {"id": None, "kind": "task", "completed": False, "priority": "High" if hard else "Low"}
        agenda.add(day, start, start + size, block)
        taken.append((day, (start, start + size, block)))
        slots.append((day, start, start + size))
        left -= size
    if left:  # all or nothing: give back what was taken
        for day, block in taken:
            agenda.blocks[day].remove(block)
            agenda.load[day] -= block[1] - block[0]
    return sorted(slots), left


def _sort_key(order, today):
    def key(task):
        due = task["deadline"] or task["date"] or today.isoformat()
        rank, size = RANK[task["priority"]], needed(task)
        return {"deadline": (due, rank, -size), "priority": (rank, due, -size), "short": (size, due, rank)}[order] + (task["id"],)
    return key


def plan(tasks, items, prefs, now, spent=None, others=None):
    """Find a slot for every task in `tasks`, around everything in `items`.

    `spent` holds the focus minutes already measured per task id, `others` the unfinished tasks that may be waited for.
    Returns (placements, unplaced): both explain themselves.
    """
    agenda, today, spent, others = Agenda(items, prefs, now), now.date(), spent or {}, others or {}
    by_id, order, placements, unplaced = {t["id"]: t for t in tasks}, [], {}, []
    known = today + timedelta(days=LOOK_AHEAD)

    def visit(task):
        if task in order:
            return
        if task["after_id"] in by_id:
            visit(by_id[task["after_id"]])
        order.append(task)

    for task in sorted(tasks, key=_sort_key(prefs["order"], today)):
        visit(task)

    for task in order:
        why, planned = [], date.fromisoformat(task["date"]) if task["date"] else today
        deadline = date.fromisoformat(task["deadline"]) if task["deadline"] else None
        minutes = needed(task)
        if task["estimate"] and spent.get(task["id"]):
            minutes = max(15, minutes - spent[task["id"]])
            why.append(f"{length(spent[task['id']])} of {length(task['estimate'])} already done")
        elif not task["estimate"]:
            why.append(f"Keeps its length of {length(minutes)}" if task["start_time"] else f"No estimate, so {ASSUMED} min is assumed")

        first = max(today, date.fromisoformat(task["earliest"]) if task["earliest"] else today, today if deadline else planned)
        if deadline and deadline >= today:
            last = deadline
            why.append(f"Due {nice_day(deadline)}")
        else:
            last = first + timedelta(days=HORIZON - 1)
            if deadline:
                why.append(f"The deadline passed on {nice_day(deadline)}, so the next free time")
            elif planned < today:
                why.append(f"Was planned for {nice_day(planned)}")
        if task["recurrence"]:
            first = last = planned  # its days are set by the repeat; only the time is free

        not_before, waits_for = None, task["after_id"]
        if waits_for in others:
            other = others[waits_for]
            slots = placements[waits_for]["slots"] if waits_for in placements else None
            if slots is None and (waits_for in by_id or not other["date"]):
                unplaced.append({"task_id": task["id"], "title": task["content"], "why": f"It waits for “{other['content']}”, which has no slot either.",
                                 "options": [f"Find time for “{other['content']}” first"]})
                continue
            if slots:
                not_before = slots[-1][0], slots[-1][2]
            else:
                end = last_slot(other)
                not_before = date.fromisoformat(end["date"]), to_minutes(end["end"]) if end["end"] else 24 * 60
            first = max(first, not_before[0])
            why.append(f"After “{other['content']}”")
        if first > known:
            continue  # its days are too far off to know what else happens then
        last = min(last, known)

        hard = demanding(task, minutes)
        split = prefs["split"] and not task["recurrence"]
        # A repeating task without a time gets one for all its days, so it should be free on the coming ones as well.
        coming = [] if task["start_time"] else [date.fromisoformat(i["date"]) for i in items if i["id"] == task["id"]]
        slots, left = [], minutes
        for also in [[d for d in coming if d < first + timedelta(days=HORIZON)], []] if coming else [[]]:
            if left and first <= last:
                slots, left = _pieces(agenda, first, last, minutes, hard, not_before, split, also)
        if left:
            unplaced.append(_no_room(agenda, task, first, last, minutes, split))
            continue
        day, start, end = slots[0]
        for later in coming:
            agenda.add(later, start, end, {**task, "completed": False})
        if to_minutes(prefs["focus_start"]) <= start and end <= to_minutes(prefs["focus_end"]) and hard:
            why.append("In your focus period")
        if len(slots) > 1:
            why.append(f"Split into {len(slots)} sessions")
        if task["priority"] == "High":
            why.append("High priority")
        if day in agenda.all_day:
            why.append(f"All day: {', '.join(agenda.all_day[day][:2])}")
        if not why:
            why.append("Free on its planned day" if day == planned else "The next day with good room")
        placements[task["id"]] = {
            "task_id": task["id"], "title": task["content"], "priority": task["priority"], "minutes": minutes, "slots": slots, "why": why,
            "before": slot_of(task),
            "after": {"date": day.isoformat(), "start_time": to_clock(start), "end_time": to_clock(end),
                      "sessions": [{"date": d.isoformat(), "start": to_clock(a), "end": to_clock(b)} for d, a, b in slots[1:]]},
        }
    return [{k: v for k, v in p.items() if k != "slots"} for p in placements.values()], unplaced


def _no_room(agenda, task, first, last, minutes, split):
    days = [first + timedelta(days=n) for n in range((last - first).days + 1)]
    room = sum(min(sum(b - a for a, b in agenda.free(day)), max(0, agenda.prefs["max_daily"] - agenda.load.get(day, 0))) for day in days)
    when = f"{'by' if task['deadline'] == last.isoformat() else 'until'} {nice_day(last)}"
    options = []
    if not split and not task["recurrence"] and room >= minutes:
        why = f"It needs {length(minutes)} in one go. No free stretch {when} is that long."
        options.append("Allow tasks to be split into sessions")
    else:
        why = f"It needs {length(minutes)}, and {length(room) if room else 'nothing'} is free {when}."
    if task["deadline"]:
        options.append("Agree on a later deadline")
    if not agenda.prefs["weekends"] and any(day.weekday() > 4 for day in days):
        options.append("Allow weekends")
    options += ["Shorten the task or its estimate", "Raise your daily limit or working hours"]
    return {"task_id": task["id"], "title": task["content"], "why": why, "options": options}


def slot_of(task):
    """The part of a task's JSON that scheduling may change."""
    return {key: task[key] for key in ("date", "start_time", "end_time", "sessions")}


def _entry(item):
    return {"id": item["id"], "title": item["content"], "start": item["start_time"], "end": item["end_time"], "kind": item["kind"]}


def conflicts(items, prefs, now, others=None):
    """What is wrong with the calendar as it stands, from now on, in words."""
    found, days, others = [], {}, others or {}
    for item in items:
        if item["start_time"] and not item["completed"] and (item["date"], item["end_time"]) > (now.date().isoformat(), now.strftime("%H:%M")):
            days.setdefault(item["date"], []).append(item)
    for day in sorted(days):
        timed = sorted(days[day], key=lambda i: (i["start_time"], i["end_time"], i["id"]))
        name = nice_day(date.fromisoformat(day))
        for n, one in enumerate(timed):
            for two in timed[n + 1:]:
                if two["start_time"] >= one["end_time"]:
                    break
                if one["id"] != two["id"] and not (one["kind"] == two["kind"] == "habit"):
                    found.append({"type": "overlap", "date": day, "a": _entry(one), "b": _entry(two),
                                  "text": f"{name}: “{one['content']}” and “{two['content']}” overlap from {two['start_time']}."})
        load = sum(to_minutes(i["end_time"]) - to_minutes(i["start_time"]) for i in timed if i["kind"] == "task")
        if load > prefs["max_daily"]:
            found.append({"type": "workload", "date": day, "text": f"{name}: {length(load)} of tasks is over your limit of {length(prefs['max_daily'])}."})
    for item in items:
        if item["completed"] or item["kind"] != "task" or item.get("occurrence") or item.get("session"):
            continue
        end = last_slot(item)
        if item["deadline"] and end["date"] > item["deadline"]:
            found.append({"type": "deadline", "date": item["date"], "a": _entry(item),
                          "text": f"“{item['content']}” is planned for {nice_day(date.fromisoformat(end['date']))}, after its deadline on {nice_day(date.fromisoformat(item['deadline']))}."})
        other = others.get(item["after_id"])
        if other and item["start_time"]:
            done = last_slot(other)
            if (item["date"], item["start_time"]) < (done["date"] or "", done["end"] or "24:00"):
                found.append({"type": "order", "date": item["date"], "a": _entry(item), "b": _entry(other),
                              "text": f"“{item['content']}” begins before “{other['content']}”, which it waits for, is finished."})
    return found


def preference_problems(prefs):
    hours = to_minutes(prefs["work_end"]) - to_minutes(prefs["work_start"])
    problems = []
    if prefs["max_daily"] > hours:
        problems.append(f"Your daily limit of {length(prefs['max_daily'])} is longer than your working hours ({length(hours)}).")
    if prefs["session"] > hours:
        problems.append(f"Your longest session ({length(prefs['session'])}) is longer than your working hours ({length(hours)}).")
    return problems
