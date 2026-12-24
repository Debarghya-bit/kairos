"""Repeat rules, the scheduling engine, the planner, projects, focus sessions, reports and settings."""
from datetime import date, datetime, timedelta, timezone

import pytest

from app.extensions import db
from app.models import FocusSession, Habit, HabitLog, Task, User, utcnow
from app.recurrence import advance, clean_rule, series
from app.scheduler import conflicts, plan, to_minutes
from app.settings import DEFAULTS
from tests.auth_helpers import login_as
from tests.test_backend import make_app, signup
from tests.test_features import client_for
from tests.test_safety_features import events

MON = date(2026, 12, 21)
NOW = "2026-12-21T09:00"
PREFS = DEFAULTS["plan"]


def days(recurrence, rule, start, n=5, day=None):
    found = []
    for _, due in series(recurrence, clean_rule(recurrence, rule), start, day):
        found.append(due.isoformat()[2:])
        if len(found) == n:
            break
    return found


def make(client, content, day=MON, **fields):
    resp = client.post("/api/tasks", json={"content": content, "date": str(day), **fields})
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


def timed(client, content, start, end, day=MON, **fields):
    return make(client, content, day, all_day=False, start_time=start, end_time=end, **fields)


def get(client, path):
    resp = client.get(path)
    assert resp.status_code == 200, resp.data
    return resp.get_json()


# --- Repeat rules ---


@pytest.mark.parametrize("recurrence, rule, start, expected", [
    ("daily", {"every": 3}, MON, ["26-12-21", "26-12-24", "26-12-27", "26-12-30", "27-01-02"]),
    ("weekly", {"days": ["WE", "MO"]}, MON, ["26-12-21", "26-12-23", "26-12-28", "26-12-30", "27-01-04"]),
    ("weekly", {"every": 2, "days": ["MO", "FR"]}, MON, ["26-12-21", "26-12-25", "27-01-04", "27-01-08", "27-01-18"]),
    ("weekly", {"count": 3, "skip": ["2026-12-28"]}, MON, ["26-12-21", "27-01-04"]),  # a skipped day is counted, as in RFC 5545
    ("daily", {"until": "2026-12-22"}, MON, ["26-12-21", "26-12-22"]),
    ("weekdays", {}, date(2026, 12, 24), ["26-12-24", "26-12-25", "26-12-28", "26-12-29", "26-12-30"]),
    ("monthly", {"days": ["2TU"]}, date(2026, 12, 8), ["26-12-08", "27-01-12", "27-02-09", "27-03-09", "27-04-13"]),
    ("monthly", {"days": ["-1FR"], "every": 2}, date(2026, 12, 25), ["26-12-25", "27-02-26", "27-04-30", "27-06-25", "27-08-27"]),
    ("monthly", {"days": ["5MO"]}, date(2027, 3, 29), ["27-03-29", "27-05-31", "27-08-30", "27-11-29", "28-01-31"]),
    ("yearly", {"days": ["4TH"]}, date(2026, 11, 26), ["26-11-26", "27-11-25", "28-11-23", "29-11-22", "30-11-28"]),
    ("monthly", {}, date(2027, 1, 31), ["27-01-31", "27-02-28", "27-03-31", "27-04-30", "27-05-31"]),
    ("yearly", {}, date(2028, 2, 29), ["28-02-29", "29-02-28", "30-02-28", "31-02-28", "32-02-29"]),
])
def test_series(recurrence, rule, start, expected):
    assert days(recurrence, rule, start) == expected


def test_a_series_ends_and_keeps_its_count():
    assert advance("weekly", {"count": 3}, MON, MON) == (date(2026, 12, 28), {"count": 2})
    assert advance("weekly", {"count": 3, "skip": ["2026-12-28"]}, MON, MON) == (date(2027, 1, 4), {"count": 1})
    assert advance("weekly", {"count": 1}, MON, MON) is None
    assert days("daily", {}, date(9999, 12, 30)) == ["99-12-30", "99-12-31"]
    for recurrence, bad in (("weekly", {"days": ["2TU"]}), ("monthly", {"days": ["TU"]}), ("daily", {"every": 0}), ("daily", {"every": True}),
                            ("daily", {"until": "soon"}), ("daily", {"until": "2027-01-01", "count": 2}), ("daily", {"skip": "x"}), ("daily", [1])):
        with pytest.raises(ValueError):
            clean_rule(recurrence, bad)


def test_repeating_tasks_show_on_later_days_without_copies():
    _, client = client_for()
    t = timed(client, "Gym", "18:00", "19:00", recurrence="weekly", repeat={"days": ["MO", "TH"], "count": 4}, deadline=str(MON), estimate=60)
    shown = get(client, f"/api/tasks?start={MON}&end=2027-01-31&expand=1")
    assert [(i["id"], i["date"], i.get("occurrence", False)) for i in shown] == [
        (t["id"], "2026-12-21", False), (t["id"], "2026-12-24", True), (t["id"], "2026-12-28", True), (t["id"], "2026-12-31", True)]
    assert shown[1]["base"]["date"] == "2026-12-21" and len(get(client, "/api/tasks")) == 1

    url = f"/api/tasks/{t['id']}/occurrence"
    assert client.post(url, json={"date": "2026-12-22"}).status_code == 400  # not one of its days
    assert client.post(url, json={"date": "2026-12-24"}).status_code == 200
    moved = client.post(url, json={"date": "2026-12-28", "move": {"date": "2026-12-29", "start_time": "07:00", "end_time": "08:00"}}).get_json()
    assert (moved["moved"]["date"], moved["moved"]["recurrence"], moved["task"]["repeat"]["skip"]) == ("2026-12-29", "", ["2026-12-24", "2026-12-28"])
    shown = get(client, f"/api/tasks?start={MON}&end=2027-01-31&expand=1")
    assert [i["date"] for i in shown] == ["2026-12-21", "2026-12-29", "2026-12-31"]

    client.patch(f"/api/tasks/{t['id']}", json={"completed": True})  # the last one of four
    [left] = [i for i in get(client, "/api/tasks") if i["recurrence"]]
    assert (left["date"], left["repeat"], left["deadline"], left["estimate"]) == ("2026-12-31", {"days": ["MO", "TH"], "count": 1}, "2026-12-31", 60)
    assert client.post(f"/api/tasks/{left['id']}/occurrence", json={"date": left["date"]}).status_code == 400  # nothing after it
    client.patch(f"/api/tasks/{left['id']}", json={"completed": True})
    assert not [i for i in get(client, "/api/tasks") if i["recurrence"] or not i["completed"] and i["date"] != "2026-12-29"]


def test_skipping_the_day_a_task_stands_on_moves_it_to_the_next():
    _, client = client_for()
    t = make(client, "Rent", date(2027, 1, 31), recurrence="monthly")
    after = client.post(f"/api/tasks/{t['id']}/occurrence", json={"date": "2027-01-31"}).get_json()["task"]
    assert (after["date"], after["repeat_day"]) == ("2027-02-28", 31)
    assert client.patch(f"/api/tasks/{t['id']}", json={"recurrence": "weekly"}).get_json()["repeat"] == {}


def test_one_day_of_a_repeating_task_keeps_its_day_and_its_deadline():
    _, client = client_for()
    t = timed(client, "Report", "14:00", "15:00", recurrence="weekly", deadline="2026-12-23")
    url = f"/api/tasks/{t['id']}/occurrence"
    # "Change only this day", and pulling its lower edge, send no date.
    for day, move, end in (("2026-12-28", {}, "15:00"), ("2027-01-04", {"end_time": "16:00", "all_day": False}, "16:00")):
        moved = client.post(url, json={"date": day, "move": move}).get_json()["moved"]
        assert (moved["date"], moved["end_time"], moved["deadline"]) == (day, end, str(date.fromisoformat(day) + timedelta(days=2)))
    own = client.post(url, json={"date": str(MON), "move": {"date": "2026-12-22"}}).get_json()
    assert (own["moved"]["date"], own["moved"]["deadline"]) == ("2026-12-22", "2026-12-23")
    assert (own["task"]["date"], own["task"]["deadline"]) == ("2027-01-11", "2027-01-13")  # as when it is ticked off


def test_calendar_files_keep_rules_and_exceptions():
    import io

    found, counts = events(
        "SUMMARY:Board\nDTSTART:20261208T100000\nDTEND:20261208T110000\nRRULE:FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2;COUNT=6",
        "SUMMARY:Sprint\nDTSTART:20261202T100000\nRRULE:FREQ=WEEKLY;WKST=SU;INTERVAL=2;BYDAY=WE,FR;UNTIL=20270301T100000\nEXDATE:20261230T100000\nEXDATE:20270101T100000",
        "SUMMARY:Thanksgiving\nDTSTART;VALUE=DATE:20261126\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH",
        "SUMMARY:Friday 13\nDTSTART;VALUE=DATE:20261113\nRRULE:FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13",
        "SUMMARY:Four times\nDTSTART:20261201T100000\nRRULE:FREQ=WEEKLY;COUNT=2",
    )
    assert [(t["content"], t["date"], t["recurrence"], t["repeat"]) for t in found] == [
        ("Board", "2027-01-12", "monthly", {"count": 5, "days": ["2TU"]}),
        ("Sprint", "2027-01-13", "weekly", {"every": 2, "days": ["WE", "FR"], "until": "2027-03-01"}),
        ("Thanksgiving", "2027-11-25", "yearly", {"days": ["4TH"]}),
    ]
    assert (counts["missed"], counts["past"]) == (1, 1) and all(t["kind"] == "event" for t in found)  # the 13th has no rule here, and says so

    _, client = client_for()
    t = timed(client, "Sprint", "10:00", "11:00", recurrence="weekly", repeat={"every": 2, "days": ["MO", "FR"], "until": "2027-03-01", "skip": ["2026-12-25"]})
    data = client.get("/api/calendar/export").data
    assert b"RRULE:FREQ=WEEKLY;BYDAY=MO,FR;INTERVAL=2;UNTIL=20270301T235959" in data and b"EXDATE:20261225T100000" in data
    client.delete(f"/api/tasks/{t['id']}")
    client.post("/api/calendar/import", data={"file": (io.BytesIO(data), "x.ics"), "today": str(MON)})
    [back] = get(client, "/api/tasks")
    assert (back["repeat"], back["date"], back["kind"]) == (t["repeat"], t["date"], "task")


# --- The engine ---


def job(tid, minutes=60, day=MON, **fields):
    return {"id": tid, "content": f"T{tid}", "date": str(day), "all_day": True, "start_time": None, "end_time": None, "sessions": [], "kind": "task",
            "completed": False, "priority": "Medium", "deadline": None, "earliest": None, "estimate": minutes, "after_id": None, "recurrence": "",
            "pinned": False, **fields}


def busy(tid, start, end, day=MON, kind="event", **fields):
    return {**job(tid, day=day), "all_day": False, "start_time": start, "end_time": end, "kind": kind, **fields}


def slots(placed):
    return [(p["task_id"], p["after"]["date"][5:], p["after"]["start_time"], p["after"]["end_time"]) for p in placed]


def run(tasks, items=(), now=NOW, **prefs):
    return plan(tasks, list(items), {**PREFS, **prefs}, datetime.fromisoformat(now), others={t["id"]: t for t in tasks})


def test_the_engine_works_around_commitments_and_is_repeatable():
    tasks = [job(1, 60, priority="High"), job(2, 60), job(3, 30, priority="Low")]
    items = [busy(90, "09:00", "10:30"), busy(91, "13:00", "14:00", kind="task")]
    placed, missing = run(tasks, items)
    assert not missing and (placed, missing) == run(tasks[::-1], items)  # the order they arrive in changes nothing
    taken = [(i["date"], i["start_time"], i["end_time"]) for i in items]
    for p in placed:
        a = p["after"]
        assert a["start_time"] >= "09:00" and a["end_time"] <= "18:00" and p["why"]
        assert not any(d == a["date"] and s < a["end_time"] and e > a["start_time"] for d, s, e in taken)
        taken.append((a["date"], a["start_time"], a["end_time"]))
    assert slots(placed)[0] == (1, "12-21", "10:30", "11:30") and "In your focus period" in placed[0]["why"]


def test_deadlines_limits_and_reasons():
    # Friday to Monday without weekends: only Friday and Monday count.
    fri = date(2026, 12, 25)
    placed, missing = run([job(1, 120, day=fri, deadline="2026-12-28")], [busy(9, "09:00", "18:00", day=fri)], now="2026-12-25T08:00", split=False)
    assert slots(placed) == [(1, "12-28", "09:00", "11:00")] and not missing
    _, [missing] = run([job(1, 120, day=fri, deadline="2026-12-27")], [busy(9, "09:00", "18:00", day=fri)], now="2026-12-25T08:00")
    assert "nothing is free by Sun 27 Dec" in missing["why"] and "Allow weekends" in missing["options"]
    # Never more than the daily limit.
    placed, _ = run([job(n, 90) for n in range(1, 9)], max_daily=180)
    load = {}
    for p in placed:
        load[p["after"]["date"]] = load.get(p["after"]["date"], 0) + 90
    assert len(placed) == 8 and max(load.values()) == 180
    # A missed deadline does not stop the work, and says so.
    [late], _ = run([job(1, 30, day=date(2026, 12, 18), deadline="2026-12-18")])
    assert late["after"]["date"] == str(MON) and any("deadline passed" in w for w in late["why"])


def test_splitting_breaks_and_gaps():
    [long], _ = run([job(1, 240)], session=90)
    parts = [(long["after"]["date"], long["after"]["start_time"], long["after"]["end_time"]), *[(s["date"], s["start"], s["end"]) for s in long["after"]["sessions"]]]
    assert sum(to_minutes(e) - to_minutes(s) for _, s, e in parts) == 240 and all(to_minutes(e) - to_minutes(s) <= 112 for _, s, e in parts)
    for (day, _, end), (next_day, start, _) in zip(parts, parts[1:]):
        assert (next_day, start) > (day, end) and (day != next_day or to_minutes(start) - to_minutes(end) >= PREFS["gap"])
    _, [stuck] = run([job(1, 240, deadline=str(MON))], [busy(9, "12:00", "13:00"), busy(8, "16:00", "17:00")], split=False)
    assert "in one go" in stuck["why"]


@pytest.mark.parametrize("session", [15, 20, 25, 30])
def test_short_sessions_find_their_time(session):
    for minutes in (20, 30, 35, 50, 100):
        [placed], _ = run([job(1, minutes)], session=session, **{"break": 0, "gap": 0})
        a = placed["after"]
        lengths = [to_minutes(end) - to_minutes(start) for start, end in [(a["start_time"], a["end_time"]), *((s["start"], s["end"]) for s in a["sessions"])]]
        assert sum(lengths) == minutes and all(0 < n <= session * 1.25 for n in lengths), (minutes, lengths)
    _, [missing] = run([job(1, 6000, deadline="2027-06-30")], session=15)  # 400 sessions: more than a task can hold
    assert missing["task_id"] == 1


def test_a_moved_task_keeps_its_length():
    [moved], _ = run([busy(1, "09:00", "10:00", MON - timedelta(days=1), kind="task", estimate=None)])
    assert moved["minutes"] == 60 and "Keeps its length of 1 h" in moved["why"]
    [untimed], _ = run([job(2, None)])
    assert untimed["minutes"] == 30 and "No estimate, so 30 min is assumed" in untimed["why"]


def test_dependencies_come_in_order():
    placed, _ = run([job(1, 60, after_id=2, priority="High"), job(2, 60, priority="Low")])
    first, second = sorted(placed, key=lambda p: (p["after"]["date"], p["after"]["start_time"]))
    assert (first["task_id"], second["task_id"]) == (2, 1) and "After “T2”" in second["why"]
    placed, missing = run([job(1, after_id=2), job(2, 5000, deadline=str(MON))])
    assert not placed and any("waits for" in m["why"] for m in missing)
    placed, [missing] = plan([job(1, after_id=2)], [], PREFS, datetime.fromisoformat(NOW), others={2: {**job(2), "date": None}})  # from an old database
    assert not placed and "waits for “T2”" in missing["why"]


def test_conflicts_are_named():
    items = [busy(1, "10:00", "11:00"), busy(2, "10:30", "11:30", kind="task"), busy(3, "12:00", "18:30", kind="task"),
             busy(4, "08:00", "08:30", day=date(2026, 12, 30), kind="task", deadline="2026-12-28")]
    found = conflicts(items, PREFS, datetime.fromisoformat(NOW))
    assert [c["type"] for c in found] == ["overlap", "workload", "deadline"] and "“T1” and “T2” overlap" in found[0]["text"]
    assert conflicts([{**i, "completed": True} for i in items], PREFS, datetime.fromisoformat(NOW)) == []


# --- The planner ---


def test_plan_apply_undo():
    _, client = client_for()
    timed(client, "Dentist", "09:00", "11:00", kind="event")
    essay = make(client, "Essay", estimate=60, deadline="2026-12-22", priority="High")
    before = get(client, f"/api/plan?now={NOW}")
    [suggestion] = before["suggestions"]
    assert suggestion["after"]["start_time"] == "11:00" and before["conflicts"] == [] and before["free"][0] == {"start": "11:00", "end": "18:00"}
    assert [t["start_time"] for t in get(client, "/api/tasks") if t["id"] == essay["id"]] == [None]  # a preview changes nothing

    def apply(items):
        return client.post("/api/plan/apply", json={"now": NOW, "items": items})

    result = apply([suggestion]).get_json()
    [saved] = [t for t in get(client, "/api/tasks") if t["id"] == essay["id"]]
    assert (saved["start_time"], saved["deadline"], result["skipped"]) == ("11:00", "2026-12-22", [])  # the deadline never moves
    assert apply([suggestion]).get_json()["skipped"][0]["why"] == "It changed after this plan was made."
    assert client.post(f"/api/plan/undo/{result['change_id']}").get_json() == {"restored": 1, "skipped": []}
    assert client.post(f"/api/plan/undo/{result['change_id']}").status_code == 400
    assert get(client, "/api/plan/history")[0]["undone"] is True

    timed(client, "New call", "11:00", "12:00", kind="event")  # arrived after the preview
    assert apply([suggestion]).get_json()["skipped"][0]["why"] == "“New call” is there now."
    assert apply([]).status_code == apply([{"task_id": 1}]).status_code == 400
    bad = {**suggestion, "after": {**suggestion["after"], "start_time": "25:00"}}
    assert apply([bad]).status_code == 400


def test_undo_leaves_later_changes_alone():
    _, client = client_for()
    t = make(client, "Essay", estimate=60)
    change = client.post("/api/plan/apply", json={"now": NOW, "items": get(client, f"/api/plan?now={NOW}")["suggestions"]}).get_json()
    client.patch(f"/api/tasks/{t['id']}", json={"start_time": "15:00", "end_time": "16:00"})
    assert client.post(f"/api/plan/undo/{change['change_id']}").get_json()["restored"] == 0
    assert get(client, "/api/tasks")[0]["start_time"] == "15:00"


def test_replanning_moves_only_what_slipped():
    _, client = client_for()
    missed = timed(client, "Missed", "09:00", "10:00")
    old = make(client, "From Friday", MON - timedelta(days=3))
    fine = timed(client, "Later today", "16:00", "17:00")
    pinned = timed(client, "Pinned", "14:00", "15:00", pinned=True)
    timed(client, "Clash", "14:30", "15:30", kind="event")
    clash = timed(client, "Under the call", "15:00", "15:30")
    plan_now = get(client, "/api/plan?now=2026-12-21T12:00")
    why = {m["task_id"]: m["why"][0] for m in plan_now["moves"]}
    assert why == {missed["id"]: "Its time has passed", old["id"]: "Unfinished since Fri 18 Dec", clash["id"]: "Overlaps “Clash”"}
    assert all(m["after"]["date"] >= str(MON) and (m["after"]["date"], m["after"]["start_time"]) >= (str(MON), "12:00") for m in plan_now["moves"])
    chosen = [m for m in plan_now["moves"] if m["task_id"] == missed["id"]]  # accept one of three
    client.post("/api/plan/apply", json={"now": "2026-12-21T12:00", "source": "replan", "items": chosen})
    now = {t["id"]: t for t in get(client, "/api/tasks")}
    moved = now[missed["id"]]
    assert (moved["date"], moved["start_time"]) == (chosen[0]["after"]["date"], chosen[0]["after"]["start_time"]) and now[old["id"]]["date"] == "2026-12-18"
    assert (now[fine["id"]]["start_time"], now[pinned["id"]]["start_time"]) == ("16:00", "14:00")
    assert missed["id"] not in {m["task_id"] for m in get(client, "/api/plan?now=2026-12-21T12:00")["moves"]}  # it is not moved again


def test_only_the_day_that_clashes_moves_of_a_repeating_task():
    _, client = client_for()
    gym = timed(client, "Gym", "10:00", "11:00", recurrence="daily", deadline=str(MON))
    dentist = timed(client, "Dentist", "10:00", "11:00", MON + timedelta(days=2), kind="event")
    times = lambda: [(i["date"][8:], i["start_time"], i["deadline"]) for i in get(client, f"/api/tasks?start={MON}&end={MON + timedelta(days=2)}&expand=1") if i["content"] == "Gym"]
    later = get(client, f"/api/plan?now={NOW}")
    assert later["moves"] == later["stuck"] == [] and [c["type"] for c in later["conflicts"]] == ["overlap"]  # a later day: shown, not guessed at

    client.patch(f"/api/tasks/{dentist['id']}", json={"date": str(MON)})
    [move] = get(client, f"/api/plan?now={NOW}")["moves"]
    assert (move["why"][0], move["why"][-1], move["after"]["date"]) == ("Overlaps “Dentist”", "Only this day moves", str(MON))
    # A new task gets no time that the coming days of the series keep.
    make(client, "Letter", MON + timedelta(days=1), estimate=60)
    [letter] = get(client, "/api/plan?now=2026-12-21T17:30")["suggestions"]
    assert (letter["after"]["date"], letter["after"]["start_time"]) == ("2026-12-22", "11:30")
    done = client.post("/api/plan/apply", json={"now": NOW, "source": "replan", "items": [move]}).get_json()
    assert times() == [("21", move["after"]["start_time"], str(MON)), ("22", "10:00", "2026-12-22"), ("23", "10:00", None)]
    client.post(f"/api/plan/undo/{done['change_id']}")
    assert [start for _, start, _ in times()] == ["10:00"] * 3 and client.get(f"/api/tasks/{gym['id']}").get_json()["date"] == str(MON)


def test_a_repeating_task_gets_a_time_that_fits_all_its_days():
    _, client = client_for()
    water = make(client, "Water the plants", recurrence="daily", estimate=30, priority="High")
    timed(client, "Lecture", "09:00", "12:00", MON + timedelta(days=1), kind="event")
    make(client, "Letter", MON + timedelta(days=2), estimate=60)
    found = {s["task_id"]: s["after"] for s in get(client, f"/api/plan?now={NOW}")["suggestions"]}
    assert (found[water["id"]]["date"], found[water["id"]]["start_time"]) == (str(MON), "12:00")
    client.post("/api/plan/apply", json={"now": NOW, "items": get(client, f"/api/plan?now={NOW}")["suggestions"]})
    after = get(client, f"/api/plan?now={NOW}")
    assert after["conflicts"] == after["suggestions"] == after["moves"] == []
    timed(client, "Every hour", "09:00", "18:00", MON + timedelta(days=3), kind="event")  # nothing is free on all days: its own day counts
    make(client, "Stretch", recurrence="daily", estimate=15)
    assert [s["after"]["date"] for s in get(client, f"/api/plan?now={NOW}")["suggestions"]] == [str(MON)]


def test_a_deadline_that_has_passed_asks_for_one_move_only():
    _, client = client_for()
    make(client, "Late", MON - timedelta(days=3), deadline=str(MON - timedelta(days=3)), estimate=60)
    [move] = get(client, f"/api/plan?now={NOW}")["moves"]
    client.post("/api/plan/apply", json={"now": NOW, "source": "replan", "items": [move]})
    after = get(client, f"/api/plan?now={NOW}")
    assert after["moves"] == after["stuck"] == [] and [c["type"] for c in after["conflicts"]] == ["deadline"]  # still said, but no day can meet it


def test_nothing_is_planned_over_a_task_that_finds_no_room():
    _, client = client_for()
    client.patch("/api/settings", json={"plan": {"split": False, "max_daily": 480}})
    tuesday = MON + timedelta(days=1)
    timed(client, "Course", "09:00", "18:00", kind="event")
    big = timed(client, "Big", "09:00", "15:00", tuesday, deadline=str(tuesday), estimate=600)
    timed(client, "Meeting", "14:00", "14:30", tuesday, kind="event")
    timed(client, "Missed", "09:00", "10:00", MON - timedelta(days=3), deadline=str(tuesday))
    found = get(client, f"/api/plan?now={NOW}")
    assert [m["task_id"] for m in found["stuck"]] == [big["id"]]
    assert [(m["title"], m["after"]["date"], m["after"]["start_time"]) for m in found["moves"]] == [("Missed", str(tuesday), "15:30")]
    assert client.post("/api/plan/apply", json={"now": NOW, "source": "replan", "items": found["moves"]}).get_json()["skipped"] == []


def test_a_pinned_time_is_never_offered_another_one():
    _, client = client_for()
    timed(client, "Pinned", "07:00", "08:00", pinned=True)
    day = make(client, "Pinned to its day", MON - timedelta(days=1), pinned=True)
    moves = get(client, f"/api/plan?now={NOW}")["moves"]
    assert [m["task_id"] for m in moves] == [day["id"]]  # without a time there is no slot to keep
    assert client.post("/api/plan/apply", json={"now": NOW, "source": "replan", "items": moves}).get_json()["skipped"] == []


def test_a_task_that_is_skipped_keeps_its_slot():
    _, client = client_for()
    names = {make(client, name, estimate=60)["id"]: name for name in ("A", "B", "C")}
    slots = {names[s["task_id"]]: s for s in get(client, f"/api/plan?now={NOW}")["suggestions"]}

    def give(name, slot):
        client.patch(f"/api/tasks/{slots[name]['task_id']}", json={"all_day": False, "date": slot["date"], "start_time": slot["start_time"], "end_time": slot["end_time"]})

    b, c = slots["B"]["after"], slots["C"]["after"]
    give("A", b)  # after the preview, A was given the time that is meant for B
    give("B", c)  # and B the one for C, which the plan knows about
    slots["B"]["before"] = {key: c[key] for key in ("date", "start_time", "end_time", "sessions")}
    result = client.post("/api/plan/apply", json={"now": NOW, "items": list(slots.values())}).get_json()
    assert result["applied"] == [] and [s["why"] for s in result["skipped"]] == ["It changed after this plan was made.", "“A” is there now.", "“B” is there now."]
    assert get(client, f"/api/plan?now={NOW}")["conflicts"] == []


def test_a_split_task_ends_with_its_latest_session():
    _, client = client_for()
    essay = timed(client, "Essay", "10:00", "11:00", deadline="2026-12-24", sessions=[{"date": "2026-12-22", "start": "09:00", "end": "10:00"}])
    timed(client, "Send", "12:00", "12:30", "2026-12-23", after_id=essay["id"])
    home = get(client, "/api/dashboard?now=2026-12-22T08:00")
    assert [(t["content"], t["why"]) for t in home["attention"]] == [("Essay", "Deadline on Thu 24 Dec")]  # begun on Monday, but not late
    client.patch(f"/api/tasks/{essay['id']}", json={"date": "2026-12-24"})  # its first session is dragged behind the other one
    found = get(client, "/api/plan?now=2026-12-23T09:00")
    assert [(m["title"], m["after"]["date"], m["why"][0]) for m in found["moves"]] == [("Send", "2026-12-24", "Begins before “Essay” is finished")]
    client.patch(f"/api/tasks/{essay['id']}", json={"date": "2026-12-25"})
    assert "Planned after its deadline" in {m["why"][0] for m in get(client, "/api/plan?now=2026-12-23T09:00")["moves"]}


def test_the_engine_looks_as_far_as_it_plans():
    _, client = client_for()
    client.post("/api/habits", json={"name": "Gym", "at_time": "09:00", "minutes": 60})
    timed(client, "Course", "09:00", "18:00", "2027-03-01", kind="event")
    make(client, "In three weeks", estimate=60, earliest="2027-01-11", deadline="2027-01-20")
    make(client, "In spring", estimate=60, earliest="2027-03-01", deadline="2027-04-01")  # what else happens then is not known yet
    make(client, "Some day", estimate=60, deadline="9999-12-31")
    found = get(client, f"/api/plan?now={NOW}")
    assert {s["title"]: (s["after"]["date"], s["after"]["start_time"]) for s in found["suggestions"]} == {
        "In three weeks": ("2027-01-11", "10:00"), "Some day": (str(MON), "10:00")}
    assert not found["unplaced"] and not found["conflicts"]
    [late] = [s for s in found["suggestions"] if s["title"] == "In three weeks"]
    late["after"].update(start_time="09:00", end_time="10:00")
    skipped = client.post("/api/plan/apply", json={"now": NOW, "items": [late]}).get_json()["skipped"]
    assert skipped == [{"title": "In three weeks", "why": "“Gym” is there now."}]


def test_automatic_mode_follows_its_rules():
    _, client = client_for()
    rated, plain = make(client, "With estimate", estimate=30), make(client, "Without")
    auto = lambda: client.post("/api/plan/auto", json={"now": NOW}).get_json()
    assert auto()["applied"] == []  # off by default
    assert client.patch("/api/settings", json={"plan": {"mode": "auto"}}).status_code == 200
    first = auto()
    assert [a["task_id"] for a in first["applied"]] == [rated["id"]]
    assert auto()["applied"] == []
    client.post(f"/api/plan/undo/{first['change_id']}")
    assert auto()["applied"] == []  # undone by the user, so it stays that way
    assert {t["id"]: t["start_time"] for t in get(client, "/api/tasks")} == {rated["id"]: None, plain["id"]: None}


def test_new_times_and_repairs_never_claim_the_same_hour():
    _, client = client_for()
    timed(client, "Slipped", "10:00", "11:00", MON - timedelta(days=1), priority="High")
    make(client, "Untimed", estimate=120, priority="High")
    timed(client, "Fixed", "09:30", "10:00", kind="event")
    plan = get(client, f"/api/plan?now={NOW}")
    assert plan["moves"] and plan["suggestions"]
    spans = []
    for item in plan["moves"] + plan["suggestions"]:
        after = item["after"]
        spans += [(after["date"], after["start_time"], after["end_time"])] + [(x["date"], x["start"], x["end"]) for x in after["sessions"]]
    spans.sort()
    assert all(a[0] != b[0] or a[2] <= b[1] for a, b in zip(spans, spans[1:]))
    for group, source in (("moves", "replan"), ("suggestions", "assisted")):
        done = client.post("/api/plan/apply", json={"now": NOW, "source": source, "items": plan[group]}).get_json()
        assert done["applied"] and not done["skipped"]


def test_a_note_line_follows_its_task_through_the_planner():
    _, client = client_for()
    n = client.post("/api/notes", json={"title": "P", "content": "- [ ] Draft @2026-12-18 !high"}).get_json()
    moves = get(client, f"/api/plan?now={NOW}")["moves"]
    change = client.post("/api/plan/apply", json={"now": NOW, "source": "replan", "items": moves}).get_json()
    assert get(client, f"/api/notes/{n['id']}")["content"] == "- [ ] Draft @2026-12-21 !high"
    client.post(f"/api/plan/undo/{change['change_id']}")
    assert get(client, f"/api/notes/{n['id']}")["content"] == "- [ ] Draft @2026-12-18 !high"


def test_slot_check_names_the_clash_and_offers_another_time():
    _, client = client_for()
    timed(client, "Call", "10:00", "11:00", kind="event")
    client.post("/api/habits", json={"name": "Walk", "at_time": "12:00", "minutes": 30})
    found = get(client, f"/api/plan/check?now={NOW}&date={MON}&start=10:30&end=11:30")
    assert found == {"overlaps": [{"title": "Call", "start": "10:00", "end": "11:00", "kind": "event"}], "free": {"start": "11:00", "end": "12:00"}}
    assert get(client, f"/api/plan/check?now={NOW}&date={MON}&start=12:00&end=12:15")["overlaps"][0]["kind"] == "habit"
    assert get(client, f"/api/plan/check?now={NOW}&date={MON}&start=13:00&end=14:00") == {"overlaps": [], "free": None}


def test_settings_are_checked():
    _, client = client_for()
    for bad in ({"plan": {"work_end": "08:00"}}, {"plan": {"focus_start": "19:00", "focus_end": "20:00"}}, {"plan": {"max_daily": 5}}, {"plan": {"mode": "x"}},
                {"plan": {"nope": 1}}, {"x": {}}, {"notify": {"quiet_start": "22:00"}}, {"notify": {"sound": "yes"}}, {"plan": {"weekends": 1}}, {"plan": []}):
        assert client.patch("/api/settings", json=bad).status_code == 400, bad
    saved = client.patch("/api/settings", json={"notify": {"quiet_start": "22:00", "quiet_end": "07:00"}, "plan": {"weekends": True}}).get_json()
    assert saved == get(client, "/api/settings") and saved["plan"]["weekends"] and saved["notify"]["quiet_end"] == "07:00"


# --- Task fields ---


def test_new_task_fields_are_validated_and_private():
    app, client = client_for()
    a, b = make(client, "A"), make(client, "B")
    url = f"/api/tasks/{a['id']}"
    for bad in ({"estimate": 0}, {"estimate": "60"}, {"deadline": "soon"}, {"kind": "party"}, {"pinned": 1}, {"earliest": "2027-01-02", "deadline": "2027-01-01"},
                {"project_id": 99}, {"after_id": a["id"]}, {"after_id": True}, {"ref_note_id": 99}, {"repeat": {"every": 0}, "recurrence": "daily"},
                {"start_time": "09:00", "end_time": "10:00", "sessions": [{"date": "x"}]}):
        assert client.patch(url, json=bad).status_code == 400, bad
    assert client.patch(url, json={"after_id": b["id"]}).status_code == 200
    assert client.patch(f"/api/tasks/{b['id']}", json={"after_id": a["id"]}).status_code == 400  # they would wait for each other
    client.delete(f"/api/tasks/{b['id']}")
    assert get(client, "/api/tasks")[0]["after_id"] is None

    done = client.patch(url, json={"completed": True}).get_json()
    assert done["completed_at"] and done["created_at"]
    assert client.patch(url, json={"content": "A2"}).get_json()["completed_at"] == done["completed_at"]
    assert client.patch(url, json={"completed": False}).get_json()["completed_at"] is None

    other = app.test_client()
    signup(other, "other")
    project = other.post("/api/projects", json={"title": "Secret"}).get_json()
    note = other.post("/api/notes", json={"title": "Secret note"}).get_json()
    theirs = other.post("/api/tasks", json={"content": "Theirs", "date": str(MON)}).get_json()
    session = other.post("/api/focus", json={"date": str(MON), "planned": 25}).get_json()
    for links in ({"project_id": project["id"]}, {"ref_note_id": note["id"]}, {"after_id": theirs["id"]}):
        assert client.patch(url, json=links).status_code == 400
        assert client.post("/api/tasks", json={"content": "x", "date": str(MON), **links}).status_code == 400
    assert client.post("/api/habits", json={"name": "x", "project_id": project["id"]}).status_code == 400
    assert client.put(f"/api/notes/{get(client, '/api/notes')[0]['id']}", json={"project_id": project["id"]}).status_code == 404
    assert client.post("/api/focus", json={"date": str(MON), "planned": 25, "task_id": theirs["id"]}).status_code == 400
    assert client.post("/api/stats/focus", json={"date": str(MON), "minutes": 1, "session_id": session["id"]}).status_code == 404
    for method, path in (("GET", f"/api/projects/{project['id']}"), ("PATCH", f"/api/projects/{project['id']}"), ("DELETE", f"/api/projects/{project['id']}"),
                         ("POST", f"/api/projects/{project['id']}/milestones"), ("PATCH", f"/api/focus/{session['id']}"), ("POST", "/api/plan/undo/1"),
                         ("POST", f"/api/tasks/{theirs['id']}/occurrence"), ("GET", f"/api/reports?start={MON}&end={MON}&project={project['id']}")):
        assert client.open(path, method=method, json={"title": "x"} if method != "GET" else None).status_code == 404, path
    assert get(client, "/api/projects") == [] and get(client, f"/api/focus?start={MON}&end={MON}") == []


def test_every_api_needs_a_sign_in():
    app, _ = client_for()
    nobody = app.test_client()
    with app.app_context():
        rules = [r for r in app.url_map.iter_rules() if r.rule.startswith("/api/")]
    assert len(rules) > 50
    for rule in rules:
        path = rule.rule
        if path == "/api/auth/closing":  # a page says goodbye; without a session it does nothing
            continue
        for name in rule.arguments:
            path = path.replace(f"<int:{name}>", "1").replace(f"<{name}>", "x")
        for method in rule.methods - {"HEAD", "OPTIONS"}:
            resp = nobody.open(path, method=method)
            assert resp.status_code in (302, 401, 403), (method, path, resp.status_code)


def test_every_change_needs_the_pages_own_token():
    app = make_app(csrf_enabled=True)
    with app.app_context():
        db.session.add(User(username="owner", password="x"))
        db.session.commit()
    client = app.test_client()
    login_as(app, client, 1)
    assert client.get("/api/tasks").status_code == 200
    tried = 0
    for rule in app.url_map.iter_rules():
        path = rule.rule
        for name in rule.arguments:
            path = path.replace(f"<int:{name}>", "1").replace(f"<{name}>", "x")
        for method in rule.methods - {"GET", "HEAD", "OPTIONS"} if path.startswith("/api/") else ():
            resp = client.open(path, method=method, json={})
            assert resp.status_code == 400 and b"CSRF" in resp.data, (method, path, resp.status_code, resp.data[:80])
            tried += 1
    assert tried > 40


# --- Projects, focus, reports: one path through all of them ---


def test_a_project_from_start_to_finish():
    app, client = client_for()
    today = date.today()
    now = datetime.now().strftime("%Y-%m-%dT%H:%M")
    client.patch("/api/settings", json={"plan": {"weekends": True, "work_start": "00:00", "work_end": "23:59", "focus_start": "00:00", "focus_end": "23:59"}})
    project = client.post("/api/projects", json={"title": "Launch", "deadline": str(today + timedelta(days=9))}).get_json()
    assert project["progress"] is None  # nothing to measure yet
    url = f"/api/projects/{project['id']}"
    mark = client.post(f"{url}/milestones", json={"title": "Beta", "due_date": str(today)}).get_json()
    t = make(client, "Write page", today, project_id=project["id"], estimate=30, deadline=str(today + timedelta(days=2)))
    make(client, "Ship party", today, project_id=project["id"], kind="event")  # an event is not work to finish
    note = client.post("/api/notes", json={"title": "Plan", "content": "x"}).get_json()
    client.put(f"/api/notes/{note['id']}", json={"project_id": project["id"]})
    client.post("/api/habits", json={"name": "Write", "project_id": project["id"], "focus_goal": 30})
    assert get(client, url)["progress"] == 0

    [suggestion] = get(client, f"/api/plan?now={now}")["suggestions"]
    client.post("/api/plan/apply", json={"now": now, "items": [suggestion]})
    shown = get(client, f"/api/tasks?start={today}&end={today + timedelta(days=3)}&expand=1")
    assert [i["id"] for i in shown if i["start_time"]] == [t["id"]]

    session = client.post("/api/focus", json={"date": str(today), "planned": 45, "task_id": t["id"]}).get_json()
    assert session["project_id"] == project["id"]
    for minutes in (20, 25):
        client.post("/api/stats/focus", json={"date": str(today), "minutes": minutes, "session_id": session["id"]})
    client.patch(f"/api/focus/{session['id']}", json={"status": "completed"})
    assert get(client, f"/api/habits?today={today}")[0]["days"] == [str(today)]  # 45 minutes reached the habit's goal of 30

    client.patch(f"/api/tasks/{t['id']}", json={"completed": True})
    detail = get(client, url)
    assert (detail["progress"], detail["tasks"], detail["tasks_done"], detail["focus_minutes"]) == (50, 1, 1, 45)
    client.patch(f"{url}/milestones/{mark['id']}", json={"done": True})
    detail = get(client, url)
    assert detail["progress"] == 100 and [n["title"] for n in detail["notes"]] == ["Plan"] and detail["sessions"][0]["task"] == "Write page"

    report = get(client, f"/api/reports?start={today}&end={today + timedelta(days=2)}&today={today}")
    assert (report["tasks"]["completed"], report["tasks"]["planned"], report["tasks"]["created"], report["tasks"]["rate"]) == (1, 1, 1, 100)
    assert report["tasks"]["deadlines"]["met"] == 1 and report["tasks"]["estimates"] == {"tasks": 1, "estimated": 30, "actual": 45}
    assert report["time"]["focus_minutes"] == 45 and report["time"]["projects"][0]["title"] == "Launch"
    assert report["insights"] == []  # one task proves nothing

    assert client.delete(url).status_code == 204  # the work stays
    assert all(i["project_id"] is None for i in get(client, "/api/tasks")) and len(get(client, "/api/notes")) == 2


def test_project_input_is_checked():
    _, client = client_for()
    for bad in ({}, {"title": " "}, {"title": "x" * 101}, {"title": "x", "status": "gone"}, {"title": "x", "priority": 1}, {"title": "x", "deadline": "y"},
                {"title": "x", "start_date": "2027-01-02", "deadline": "2027-01-01"}, {"title": ["x"]}):
        assert client.post("/api/projects", json=bad).status_code == 400, bad
    p = client.post("/api/projects", json={"title": "x"}).get_json()
    assert client.post(f"/api/projects/{p['id']}/milestones", json={"title": ""}).status_code == 400


def test_focus_sessions():
    app, client = client_for()
    day = str(MON)
    first = client.post("/api/focus", json={"date": day, "planned": 25}).get_json()
    client.post("/api/stats/focus", json={"date": day, "minutes": 5, "session_id": first["id"]})
    second = client.post("/api/focus", json={"date": day, "planned": 25}).get_json()  # the first was cut off
    client.patch(f"/api/focus/{second['id']}", json={"status": "interrupted"})  # stopped at once: not kept
    assert [(s["minutes"], s["status"]) for s in get(client, f"/api/focus?start={day}&end={day}")] == [(5, "interrupted")]
    client.post("/api/stats/focus", json={"date": day, "minutes": 1440})
    assert client.post("/api/stats/focus", json={"date": day, "minutes": 3}).get_json() == {"minutes": 1440}
    for bad in ({"date": day, "planned": 0}, {"date": "x", "planned": 25}, {"date": day, "planned": 25, "project_id": "1"}):
        assert client.post("/api/focus", json=bad).status_code == 400
    assert client.patch(f"/api/focus/{first['id']}", json={"status": "active"}).status_code == 400


def test_report_numbers_and_insights():
    app, client = client_for()
    today = date(2026, 12, 30)
    with app.app_context():
        uid = User.query.one().id
        for n in range(30):
            day = today - timedelta(days=n)
            busy_day = n % 3 == 0
            for k in range(2):
                hours = 5 if busy_day else 1
                t = Task(content=f"t{n}-{k}", due_date=day, user_id=uid, all_day=False, start_time=f"{8 + k * hours:02d}:00", end_time=f"{8 + (k + 1) * hours:02d}:00",
                         estimate=30, completed=not (busy_day and k), created_at=datetime(2026, 11, 1))
                if t.completed:
                    t.completed_at = datetime.combine(day, datetime.min.time()).replace(hour=9).astimezone(timezone.utc).replace(tzinfo=None)
                db.session.add(t)
                db.session.flush()
                if n < 6 and t.completed:
                    db.session.add(FocusSession(user_id=uid, day=day, planned=60, minutes=60, status="completed", task_id=t.id, started_at=utcnow()))
        db.session.commit()
    report = get(client, f"/api/reports?start={today - timedelta(days=29)}&end={today}&today={today}")
    tasks = report["tasks"]
    assert (tasks["planned"], tasks["completed"], tasks["overdue"], tasks["rate"]) == (60, 50, 9, round(50 / 60 * 100, 1))
    assert report["time"]["work_minutes"] == 10 * 600 + 20 * 120
    texts = " ".join(i["text"] for i in report["insights"])
    assert "typically 100% over the estimate" in texts and "50% of the tasks on days planned over your limit and 100%" in texts and "in the morning: 100%" in texts
    assert all("2026-12-01 to 2026-12-30" in i["basis"] for i in report["insights"])
    for bad in ("start=x&end=y", "start=2026-12-02&end=2026-12-01", "start=2020-01-01&end=2026-01-01", "start=2026-12-01&end=2026-12-02&priority=Huge",
                "start=0001-01-01&end=0001-12-31", "start=1969-12-30&end=1969-12-31", "start=9999-12-31&end=9999-12-31"):
        assert client.get(f"/api/reports?{bad}").status_code == 400


def test_events_are_not_overdue_or_counted_as_work():
    _, client = client_for()
    timed(client, "Talk", "10:00", "12:00", kind="event")
    make(client, "Task")
    split = timed(client, "Split", "10:00", "11:00", sessions=[{"date": "2026-12-23", "start": "09:00", "end": "10:00"}])
    late = get(client, "/api/tasks/overdue?today=2026-12-22")
    assert [t["content"] for t in late] == ["Task"]  # the split task still has a session to come
    assert split["id"] in {t["id"] for t in get(client, "/api/tasks/overdue?today=2026-12-24")}
    stats = get(client, f"/api/stats?date={MON}&range=7")
    assert stats["cards"]["total"] == 2 and stats["summary"]["scheduled_hours"] == 3.0


def test_a_split_task_counts_on_every_day_it_has_a_session():
    app, client = client_for()
    project = client.post("/api/projects", json={"title": "Thesis"}).get_json()["id"]
    timed(client, "Split", "10:00", "11:00", project_id=project, sessions=[{"date": "2026-12-23", "start": "09:00", "end": "11:00"}])
    with app.app_context():  # made long before the days that are looked at
        Task.query.one().created_at = datetime(2026, 11, 1)
        db.session.commit()
    for start, day, hours in ((MON, 22, 1.0), (MON, 24, 3.0), (date(2026, 12, 22), 24, 2.0)):
        stats = get(client, f"/api/stats?date=2026-12-{day}&range=7")
        assert stats["summary"]["scheduled_hours"] == (1.0 if day == 22 else 3.0)
        report = get(client, f"/api/reports?start={start}&end=2026-12-{day}&today=2026-12-{day}")
        assert report["time"]["work_minutes"] == hours * 60 == report["time"]["projects"][0]["work_minutes"]
    late = lambda today: (get(client, f"/api/reports?start={MON}&end=2026-12-27&today={today}")["tasks"]["overdue"],
                          "Split" in client.post("/api/notes/weekly", json={"today": today, "date": today}).get_json()["note"]["content"])
    assert late("2026-12-22") == (0, False)  # the same rule as the list of late tasks
    client.delete(f"/api/notes/{next(n['id'] for n in get(client, '/api/notes') if n['title'].startswith('Week of'))}")
    assert late("2026-12-24") == (1, True)


def test_an_event_has_no_tick():
    _, client = client_for()
    talk = timed(client, "Talk", "10:00", "12:00", kind="event")
    assert client.patch(f"/api/tasks/{talk['id']}", json={"completed": True}).status_code == 400
    note = client.post("/api/notes", json={"title": "N", "content": f"- [x] Call @{MON}"}).get_json()
    call = next(t for t in get(client, "/api/tasks") if t["content"] == "Call")
    changed = client.patch(f"/api/tasks/{call['id']}", json={"kind": "event"}).get_json()  # the planner gives the time of what is done to others
    assert changed["completed"] is False and changed["completed_at"] is None
    assert get(client, f"/api/notes/{note['id']}")["content"] == f"- [ ] Call @{MON}"
    assert client.patch(f"/api/tasks/{talk['id']}", json={"kind": "task", "completed": True}).get_json()["completed"] is True


def test_notes_find_their_project_tasks_and_relatives():
    _, client = client_for()
    project = client.post("/api/projects", json={"title": "Garden 100%"}).get_json()

    def note(title, content="", **extra):
        return client.post("/api/notes", json={"title": title, "content": content, **extra}).get_json()

    hub = note("Hub")
    a = note("A", "#soil [[Hub]]\n- [ ] Dig @2026-12-22", project_id=project["id"])
    b, c, d = note("B", "#soil [[Hub]]"), note("C", "about nothing", project_id=project["id"]), note("D", "[[Nowhere]]")
    gone = note("Gone", "#soil")
    client.delete(f"/api/notes/{gone['id']}")
    make(client, "Buy seeds", ref_note_id=a["id"])

    found = get(client, f"/api/notes/{a['id']}/related")
    assert [(r["id"], r["why"]) for r in found["related"]] == [(b["id"], "#soil · both link to Hub"), (c["id"], "same project")]
    assert [(t["content"], t["written_here"]) for t in found["tasks"]] == [("Buy seeds", False), ("Dig", True)]

    titles = lambda q: sorted(n["title"] for n in client.get("/api/notes", query_string={"q": q}).get_json())
    assert titles('project:"garden 100%"') == ["A", "C"] and titles("project:garden dig") == ["A"] and titles("project:other") == []
    assert titles("is:broken") == ["D"] and not {"A", "B", "Hub"} & set(titles("is:orphan")) and {"C", "D"} <= set(titles("is:orphan"))
    client.patch(f"/api/notes/{hub['id']}", json={"title": "Centre"})  # a rename keeps the links whole
    assert titles("is:broken") == ["D"]


def test_dashboard_shows_real_data_only():
    app, client = client_for()
    empty = get(client, f"/api/dashboard?now={NOW}")
    assert [empty[k] for k in ("tasks", "attention", "conflicts", "habits", "projects", "milestones", "insights")] == [[]] * 7
    assert empty["focus"]["today"] == 0 and empty["free"] == [{"start": "09:00", "end": "18:00"}]

    late = make(client, "Late", MON - timedelta(days=2))
    due = make(client, "Due soon", MON + timedelta(days=5), deadline=str(MON + timedelta(days=1)))
    big = timed(client, "Big", "09:30", "10:30", priority="High")
    call = timed(client, "Call", "10:00", "11:00", kind="event")
    project = client.post("/api/projects", json={"title": "P"}).get_json()
    client.post(f"/api/projects/{project['id']}/milestones", json={"title": "M", "due_date": str(MON)})
    client.post("/api/habits", json={"name": "Read", "at_time": "12:00"})
    client.post("/api/stats/focus", json={"date": str(MON), "minutes": 30})
    client.post("/api/notes", json={"title": "N", "content": "#x"})
    home = get(client, f"/api/dashboard?now={NOW}")
    assert [t["id"] for t in home["tasks"]] == [late["id"], big["id"], call["id"], due["id"]]
    assert [(t["id"], t["why"]) for t in home["attention"]] == [
        (big["id"], "High priority, planned for today"), (due["id"], "Deadline tomorrow, no time planned yet")]
    assert {c["type"] for c in home["conflicts"]} == {"overlap", "deadline"} and home["plan"]["slipped"] == 3
    assert home["free"] == [{"start": "09:00", "end": "09:30"}, {"start": "11:00", "end": "12:00"}, {"start": "12:15", "end": "18:00"}]
    assert (home["focus"]["today"], home["habits"][0]["done"], home["milestones"][0]["project"]) == (30, False, "P")
    assert home["notes"]["recent"][0]["title"] == "N" and home["notes"]["tags"][0] == {"name": "x", "count": 1}

    other = app.test_client()
    signup(other, "other")
    theirs = get(other, f"/api/dashboard?now={NOW}")
    del theirs["notes"], empty["notes"]  # every account starts with a note of its own
    assert theirs == empty


def test_reminder_data_is_current_and_own():
    app, client = client_for()
    make(client, "Late", MON - timedelta(days=1))
    make(client, "Report", MON + timedelta(days=20), deadline=str(MON + timedelta(days=1)))
    done = make(client, "Sent", deadline=str(MON))
    client.patch(f"/api/tasks/{done['id']}", json={"completed": True})
    make(client, "Daily", kind="event", recurrence="daily")
    client.post("/api/habits", json={"name": "Read", "at_time": "21:00"})
    data = get(client, f"/api/reminders?today={MON}")
    assert data["overdue"] == ["Late"] and [d["content"] for d in data["deadlines"]] == ["Report"]
    assert sum(t["content"] == "Daily" for t in data["tasks"]) == 30 and data["habits"][0]["done"] is False and data["settings"]["planning"] is True
    names = get(client, "/api/tasks/options")
    assert [t["title"] for t in names["tasks"]] == ["Late", "Report"]
    other = app.test_client()
    signup(other, "other")
    data = get(other, f"/api/reminders?today={MON}")
    assert not any(data[key] for key in ("tasks", "overdue", "deadlines", "milestones", "habits"))


def test_quick_add_into_a_project_and_one_task_alone():
    app, client = client_for()
    project = client.post("/api/projects", json={"title": "Site"}).get_json()
    added = client.post("/api/tasks/quick", json={"text": "Order hosting !high", "project_id": project["id"]}).get_json()
    assert (added["content"], added["priority"], added["project_id"]) == ("Order hosting", "High", project["id"])
    assert get(client, f"/api/tasks/{added['id']}")["content"] == "Order hosting"
    other = app.test_client()
    signup(other, "other")
    assert other.get(f"/api/tasks/{added['id']}").status_code == 404
    assert other.post("/api/tasks/quick", json={"text": "x", "project_id": project["id"]}).status_code == 400
    assert get(other, "/api/tasks") == []


def test_notes_are_found_by_title_alone():
    _, client = client_for()
    for title, content in (("Trip plan", "x"), ("Groceries", "for the trip plan"), ("Plan B 100%", "x")):
        client.post("/api/notes", json={"title": title, "content": content})
    found = lambda q: sorted(n["title"] for n in client.get("/api/notes", query_string={"q": q}).get_json())
    assert found("title:plan") == ["Plan B 100%", "Trip plan"]
    assert found('title:"trip plan"') == ["Trip plan"]
    assert found("title:%") == ["Plan B 100%"]  # not a wildcard


def test_a_report_does_not_call_today_missed_yet():
    app, client = client_for()
    with app.app_context():
        habit = Habit(user_id=User.query.one().id, name="Walk", created_at=MON - timedelta(days=2))
        db.session.add(habit)
        db.session.flush()
        db.session.add_all(HabitLog(habit_id=habit.id, day=MON - timedelta(days=n)) for n in (1, 2))
        db.session.commit()
        habit_id = habit.id
    row = lambda: get(client, f"/api/reports?start={MON - timedelta(days=2)}&end={MON}&today={MON}")["habits"][0]
    assert (row()["done"], row()["possible"], row()["missed"]) == (2, 2, 0)
    client.put(f"/api/habits/{habit_id}/days/{MON}", json={"done": True})
    assert (row()["done"], row()["possible"], row()["missed"]) == (3, 3, 0)
