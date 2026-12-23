"""Trash, overdue tasks, automatic backups, calendar files, focus time and the weekly review."""

from datetime import date, datetime, timedelta, timezone

import pytest

from app import backup
from app.calendar_file import read_events
from app.extensions import db
from app.models import Note, Task, User
from app.notes.models import NoteTag
from app.notes.trash import TRASH_DAYS, purge_trash
from tests.test_features import client_for

TODAY = date(2026, 12, 23)  # a Wednesday


def note(client, title, content=""):
    return client.post("/api/notes", json={"title": title, "content": content}).get_json()


def task(client, content, day, **fields):
    return client.post("/api/tasks", json={"content": content, "date": str(day), **fields}).get_json()


def test_trashed_note_disappears_everywhere_and_comes_back_whole():
    app, client = client_for()
    plan = note(client, "Plan", "#work [[Other]]\n- [ ] Book flights @2026-12-30")
    other = note(client, "Other", "See [[Plan]] and Plan")
    assert client.delete(f"/api/notes/{plan['id']}").status_code == 204

    assert client.get(f"/api/notes/{plan['id']}").status_code == 404
    assert client.patch(f"/api/notes/{plan['id']}", json={"content": "x"}).status_code == 404
    assert "Plan" not in [n["title"] for n in client.get("/api/notes").get_json()]
    assert client.get("/api/notes?q=flights").get_json() == []
    assert client.get("/api/tags").get_json() == []
    assert client.get("/api/notes/resolve?title=Plan").get_json()["found"] is False
    assert client.get(f"/api/notes/{other['id']}/backlinks").get_json()["linked"] == []
    ghosts = [n["title"] for n in client.get("/api/graph").get_json()["nodes"] if n["ghost"]]
    assert ghosts == ["Plan"]
    assert b"Book flights" not in client.get("/api/notes/export").data

    # Its task stays on the calendar, and edits made there reach the note in the trash.
    [linked] = client.get("/api/tasks?date=2026-12-30").get_json()
    client.patch(f"/api/tasks/{linked['id']}", json={"date": "2026-12-31", "completed": True})
    note(client, "Plan", "a new note took the title")
    assert client.get("/api/trash").get_json() == [{"id": plan["id"], "title": "Plan", "days_left": TRASH_DAYS}]

    back = client.post(f"/api/trash/{plan['id']}").get_json()
    assert back["title"] == "Plan 2" and "- [x] Book flights @2026-12-31" in back["content"] and back["tags"] == ["work"]
    assert [t["id"] for t in client.get("/api/tasks").get_json()] == [linked["id"]]  # no second copy
    assert client.get("/api/trash").get_json() == []
    with app.app_context():
        assert NoteTag.query.count() == 1


def test_trash_is_emptied_by_hand_or_after_30_days_and_is_private():
    app, client = client_for()
    ids = [note(client, f"n{i}")["id"] for i in range(3)]
    for i in ids:
        client.delete(f"/api/notes/{i}")
    stranger = app.test_client()
    stranger.post("/signup", data={"username": "other", "password": "long-enough", "confirm_password": "long-enough", "gender": "male"})
    assert stranger.get("/api/trash").get_json() == []
    assert stranger.post(f"/api/trash/{ids[0]}").status_code == 404
    stranger.delete("/api/trash")
    assert len(client.get("/api/trash").get_json()) == 3

    assert client.delete(f"/api/trash/{ids[0]}").status_code == 204
    with app.app_context():
        old = Note.query.execution_options(with_trash=True).filter_by(id=ids[1]).one()
        old.deleted_at = datetime.now(timezone.utc) - timedelta(days=TRASH_DAYS + 1)
        db.session.commit()
        purge_trash()
    assert [n["id"] for n in client.get("/api/trash").get_json()] == [ids[2]]
    client.delete("/api/trash")
    assert client.get("/api/trash").get_json() == []
    assert [n["title"] for n in client.get("/api/notes").get_json()] == ["Welcome"]


def test_deleting_a_folder_moves_its_notes_to_the_trash():
    _, client = client_for()
    folder = client.post("/api/folders", json={"name": "Old"}).get_json()
    kept = client.post("/api/notes", json={"title": "Kept", "folder_id": folder["id"]}).get_json()
    client.delete(f"/api/folders/{folder['id']}?mode=delete")
    assert client.post(f"/api/trash/{kept['id']}").get_json()["folder_id"] is None


def test_overdue_tasks_move_or_drop_together():
    _, client = client_for()
    a = task(client, "A", "2026-12-20")
    b = task(client, "B", "2026-12-21")
    rent = task(client, "Rent", "2026-11-30", recurrence="monthly")
    task(client, "Today", TODAY)
    late = client.get(f"/api/tasks/overdue?today={TODAY}").get_json()
    assert [t["content"] for t in late] == ["Rent", "A", "B"]

    def move(ids, day):
        return client.post("/api/tasks/overdue", json={"ids": ids, "date": day, "today": str(TODAY)})

    assert move([], None).status_code == move([a["id"]], "2026-12-01").status_code == move(["1"], None).status_code == 400
    assert move([a["id"], rent["id"]], str(TODAY)).get_json() == {"count": 2}
    assert move([b["id"]], None).get_json() == {"count": 1}
    left = {(t["content"], t["date"], t["recurrence"]) for t in client.get("/api/tasks").get_json()}
    # The rent due on the 30th moved once; the series goes on from the 30th.
    assert left == {("A", "2026-12-23", ""), ("Rent", "2026-12-23", ""), ("Rent", "2026-12-30", "monthly"), ("Today", "2026-12-23", "")}


def test_dropping_an_overdue_repeating_task_keeps_the_series():
    _, client = client_for()
    gym = task(client, "Gym", "2026-12-18", recurrence="daily")
    client.post("/api/tasks/overdue", json={"ids": [gym["id"]], "date": None, "today": str(TODAY)})
    [following] = client.get("/api/tasks").get_json()
    assert (following["date"], following["recurrence"]) == ("2026-12-23", "daily")


@pytest.fixture
def dpapi(monkeypatch):
    monkeypatch.setattr(backup, "_dpapi_protect", lambda raw: raw[::-1])
    monkeypatch.setattr(backup, "_dpapi_unprotect", lambda raw: raw[::-1])


def test_automatic_backups(tmp_path, dpapi, monkeypatch):
    app, client = client_for()
    app.config["BACKUP_DIR"] = tmp_path / "copies"
    assert client.get("/api/backup/auto").get_json()["on"] is False
    assert client.post("/api/backup/auto", json={"on": True}).status_code == 400  # no password yet
    assert client.post("/api/backup/auto", json={"password": "short"}).status_code == 400
    client.post("/api/auth/heartbeat")
    assert not (tmp_path / "copies").exists()

    deleted = note(client, "Deleted")
    client.delete(f"/api/notes/{deleted['id']}")
    state = client.post("/api/backup/auto", json={"password": "backup password"}).get_json()
    assert state["on"] and state["latest"] == date.today().isoformat() and state["error"] == ""
    [made] = (tmp_path / "copies").iterdir()
    saved = backup.decrypt(made.read_bytes(), "backup password")
    assert {n["title"]: bool(n["deleted_at"]) for n in saved["notes"]} == {"Welcome": False, "Deleted": True}

    # Older copies are thinned out; another account's copies and other files are left alone.
    for day in range(1, 10):
        made.with_name(made.name.replace(date.today().isoformat(), f"2020-01-0{day}")).write_bytes(b"old")
    keep = [made.with_name("kairos-auto-someone-9-2020-01-01.kairos-backup"), made.with_name("mine.kairos-backup")]
    for path in keep:
        path.write_bytes(b"x")
    made.unlink()
    client.post("/api/auth/heartbeat")
    assert made.exists() and all(path.exists() for path in keep)
    assert len(list((tmp_path / "copies").iterdir())) == backup.AUTO_COPIES + len(keep)

    # Paused: nothing is made, and the password is kept for later.
    made.unlink()
    assert client.post("/api/backup/auto", json={"on": False}).get_json()["has_password"] is True
    client.post("/api/auth/heartbeat")
    assert not made.exists()

    # A failure is reported and never breaks the page's heartbeat.
    monkeypatch.setattr(backup, "_atomic_write_bytes", lambda *a: (_ for _ in ()).throw(PermissionError(13, "Access is denied")))
    client.post("/api/backup/auto", json={"on": True})
    assert client.post("/api/auth/heartbeat").status_code == 204
    assert "Access is denied" in client.get("/api/backup/auto").get_json()["error"]


def test_backup_restores_trash_and_focus_time(tmp_path):
    app, client = client_for()
    gone = note(client, "Gone", "#hidden words")
    client.delete(f"/api/notes/{gone['id']}")
    client.post("/api/stats/focus", json={"date": "2026-12-22", "minutes": 25})
    with app.app_context():
        user = User.query.one()
        data = backup.collect(user.id)
        backup.restore(user, data)
        db.session.commit()
        again = backup.collect(user.id)
    assert again["focus_days"] == [{"day": "2026-12-22", "minutes": 25}]
    assert [n["title"] for n in client.get("/api/trash").get_json()] == ["Gone"]
    assert client.get("/api/notes?q=hidden").get_json() == client.get("/api/tags").get_json() == []


ICS = """BEGIN:VCALENDAR
BEGIN:VTIMEZONE
TZID:Eastern Standard Time
BEGIN:STANDARD
DTSTART:16010101T020000
TZOFFSETFROM:-0400
TZOFFSETTO:-0500
RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:16010101T020000
TZOFFSETFROM:-0500
TZOFFSETTO:-0400
RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3
END:DAYLIGHT
END:VTIMEZONE
%s
END:VCALENDAR
"""


def events(*bodies, today=TODAY):
    blocks = "\n".join(f"BEGIN:VEVENT\n{body}\nEND:VEVENT" for body in bodies)
    return read_events((ICS % blocks).replace("\n", "\r\n"), today)


def local(*args, offset=0):
    return datetime(*args, tzinfo=timezone(timedelta(hours=offset))).astimezone()


def test_calendar_times_become_local_through_the_files_own_zones():
    found, _ = events(
        "SUMMARY:Winter\nDTSTART;TZID=Eastern Standard Time:20270115T120000\nDTEND;TZID=Eastern Standard Time:20270115T123000",
        "SUMMARY:Summer\nDTSTART;TZID=\"Eastern Standard Time\":20270715T120000\nDURATION:PT45M",
        "SUMMARY:Zulu\nDTSTART:20270115T120000Z\nDTEND:20270115T121500Z",
        "SUMMARY:Floating\nDTSTART:20270115T090000\nDTEND:20270115T100000",
    )
    expected = [local(2027, 1, 15, 12, offset=-5), local(2027, 7, 15, 12, offset=-4), local(2027, 1, 15, 12), datetime(2027, 1, 15, 9)]
    assert [(t["date"], t["start_time"]) for t in found] == [(str(e.date()), e.strftime("%H:%M")) for e in expected]


def test_a_zone_rule_that_ended_is_not_used_after_its_end():
    """Apple and Thunderbird files carry the clock changes of every past law, each with its own end."""
    parts = "".join(f"""BEGIN:{kind}
DTSTART:{start}
TZOFFSETFROM:{before}
TZOFFSETTO:{after}
RRULE:FREQ=YEARLY;{rule}
END:{kind}
""" for kind, start, before, after, rule in (
        ("DAYLIGHT", "19870405T020000", "-0500", "-0400", "BYMONTH=4;BYDAY=1SU;UNTIL=20060402T070000Z"),
        ("STANDARD", "19671029T020000", "-0400", "-0500", "BYMONTH=10;BYDAY=-1SU;UNTIL=20061029T060000Z"),
        ("DAYLIGHT", "20070311T020000", "-0500", "-0400", "BYMONTH=3;BYDAY=2SU"),
        ("STANDARD", "20071104T020000", "-0400", "-0500", "BYMONTH=11;BYDAY=1SU"),
    ))
    days = [(2027, 1, 15, -5), (2027, 3, 20, -4), (2027, 11, 2, -4), (2027, 11, 9, -5)]  # 31 October 2027 is a Sunday
    blocks = "".join(f"BEGIN:VEVENT\nSUMMARY:E\nDTSTART;TZID=NY:{y}{m:02}{d:02}T120000\nEND:VEVENT\n" for y, m, d, _ in days)
    text = f"BEGIN:VCALENDAR\nBEGIN:VTIMEZONE\nTZID:NY\n{parts}END:VTIMEZONE\n{blocks}END:VCALENDAR\n"
    found, _ = read_events(text.replace("\n", "\r\n"), TODAY)
    expected = [local(y, m, d, 12, offset=offset) for y, m, d, offset in days]
    assert [(t["date"], t["start_time"]) for t in found] == [(str(e.date()), e.strftime("%H:%M")) for e in expected]


def test_a_task_on_the_31st_keeps_its_day_in_a_calendar_file():
    import io

    _, client = client_for()
    rent = task(client, "Rent", "2027-01-31", recurrence="monthly")
    client.patch(f"/api/tasks/{rent['id']}", json={"completed": True})  # the next one is on 28 February
    data = client.get("/api/calendar/export").data
    assert b"RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30,31;BYSETPOS=-1" in data
    for t in client.get("/api/tasks").get_json():
        client.delete(f"/api/tasks/{t['id']}")
    client.post("/api/calendar/import", data={"file": (io.BytesIO(data), "x.ics"), "today": "2027-02-01"})
    [rent] = [t for t in client.get("/api/tasks").get_json() if t["recurrence"]]
    assert (rent["date"], rent["repeat_day"]) == ("2027-02-28", 31)


def test_calendar_repeats_text_and_past_events():
    found, counts = events(
        "SUMMARY:Stand-up\\, daily\nDTSTART:20240101T090000\nDTEND:20240101T091500\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
        "SUMMARY:Class\nDTSTART:20240101T100000\nDTEND:20240101T110000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TH",
        "SUMMARY:Birth\n day\nDTSTART;VALUE=DATE:19900228\nRRULE:FREQ=YEARLY",
        "SUMMARY:Every second week\nDTSTART:20270104T100000\nRRULE:FREQ=WEEKLY;INTERVAL=2",
        "SUMMARY:Over\nDTSTART:20240101T100000\nRRULE:FREQ=DAILY;UNTIL=20240201T000000Z",
        "SUMMARY:Long ago\nDTSTART;VALUE=DATE:20200101",
        "SUMMARY:Trip\nDTSTART;VALUE=DATE:20261220\nDTEND;VALUE=DATE:20261228\nDESCRIPTION:Bring<br>boots\nLOCATION:Oslo",
        "SUMMARY:Cancelled\nDTSTART:20270104T100000\nSTATUS:CANCELLED",
        "SUMMARY:Broken\nDTSTART:soon",
        "SUMMARY:A day until a time\nDTSTART;VALUE=DATE:20270104\nDTEND:20270105T100000",
        "SUMMARY:A time until a day\nDTSTART:20270104T100000\nDTEND;VALUE=DATE:20270105",
        "SUMMARY:Overnight\nDTSTART:20270104T220000\nDTEND:20270105T020000",
    )
    assert [(t["content"], t["date"], t["recurrence"]) for t in found] == [
        ("Stand-up, daily", "2026-12-23", "weekdays"), ("Class", "2026-12-24", "weekly"),
        ("Birthday", "2027-02-28", "yearly"), ("Every second week", "2027-01-04", "weekly"), ("Trip", "2026-12-23", ""),
        ("Overnight", "2027-01-04", ""),
    ]
    assert counts == {"past": 2, "once": 0, "missed": 0, "moved": 0, "unreadable": 3}  # one of them does not stop the others
    assert found[1]["repeat"] == {"days": ["MO", "TH"]} and found[3]["repeat"] == {"every": 2}  # one record for one series
    assert found[4]["description"] == "Until 2026-12-27\nOslo\nBring\nboots" and found[5]["end_time"] == "23:59"


def test_calendar_file_roundtrip_and_reimport():
    import io

    _, client = client_for()
    long_name = "Zürich; planning, part 1 " + "é" * 60
    task(client, long_name, "2099-01-05", start_time="09:00", end_time="10:30", all_day=False, recurrence="weekly", description="a\nb;c")
    task(client, "Holiday", "2099-01-06")
    exported = client.get("/api/calendar/export").data
    assert all(len(line) <= 75 for line in exported.split(b"\r\n"))

    def send(data):
        return client.post("/api/calendar/import", data={"file": (io.BytesIO(data), "x.ics"), "today": str(TODAY)})

    assert send(exported).get_json() == {"added": 0, "known": 2, "past": 0, "once": 0, "missed": 0, "moved": 0, "unreadable": 0}
    before = client.get("/api/tasks").get_json()
    for t in before:
        client.delete(f"/api/tasks/{t['id']}")
    assert send(exported).get_json()["added"] == 2
    keys = ("content", "date", "start_time", "end_time", "all_day", "recurrence", "description")
    assert [[t[k] for k in keys] for t in client.get("/api/tasks").get_json()] == [[t[k] for k in keys] for t in before]
    assert send(b"hello").status_code == send(b"").status_code == 400


def test_importing_the_same_calendar_weeks_later_adds_nothing():
    import io

    _, client = client_for()
    data = (ICS % "\n".join(f"BEGIN:VEVENT\n{body}\nEND:VEVENT" for body in (
        "SUMMARY:Team\nDTSTART:20260105T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TH",
        "SUMMARY:Stand-up\nDTSTART:20260105T080000\nRRULE:FREQ=DAILY",
        "SUMMARY:Rent\nDTSTART;VALUE=DATE:20260131\nRRULE:FREQ=MONTHLY",
        "SUMMARY:Rent\nDTSTART;VALUE=DATE:20260115\nRRULE:FREQ=MONTHLY",
        "SUMMARY:Birthday\nDTSTART;VALUE=DATE:20200229\nRRULE:FREQ=YEARLY",
        "SUMMARY:Trip\nDTSTART;VALUE=DATE:20261220\nDTEND;VALUE=DATE:20270301",
    ))).replace("\n", "\r\n").encode()

    def send(day):
        return client.post("/api/calendar/import", data={"file": (io.BytesIO(data), "x.ics"), "today": str(day)}).get_json()

    assert send(TODAY)["added"] == 6
    for weeks in (0, 1, 3, 7):
        assert (send(TODAY + timedelta(weeks=weeks))["added"], len(client.get("/api/tasks").get_json())) == (0, 6), weeks


def test_a_moved_day_of_a_repeating_event():
    series = "UID:a\nSUMMARY:Team\nDTSTART:20261228T090000\nRRULE:FREQ=WEEKLY"
    moved = "UID:a\nSUMMARY:Team\nRECURRENCE-ID:%sT090000\nDTSTART:%sT140000"
    # The first day of the series was moved: only the new day shows, then the series goes on.
    found, counts = events(series, moved % ("20261228", "20261229"))
    assert [(t["date"], t["recurrence"]) for t in found] == [("2027-01-04", "weekly"), ("2026-12-29", "")] and counts["moved"] == 0
    # A later day that was moved or cancelled is skipped, and the moved one stands on its new day.
    found, counts = events(series, moved % ("20270111", "20270112"), "UID:a\nRECURRENCE-ID:20270118T090000\nDTSTART:20270118T090000\nSTATUS:CANCELLED")
    assert [t["date"] for t in found] == ["2026-12-28", "2027-01-12"] and counts["moved"] == 0
    assert found[0]["repeat"] == {"skip": ["2027-01-11", "2027-01-18"]}
    # Extra days outside the rule can't be followed; the user is told how many.
    assert events(series + "\nRDATE:20270113T090000,20270114T090000")[1]["moved"] == 2


def test_a_repeat_kairos_does_not_have_is_added_on_its_first_day_or_named():
    series = "UID:a\nSUMMARY:Team\nDTSTART:%sT090000\nRRULE:FREQ=HOURLY;INTERVAL=2"
    cancelled = "UID:a\nRECURRENCE-ID:20261228T090000\nDTSTART:20261228T090000\nSTATUS:CANCELLED"
    for parts, days, once, missed in (
        ((series % "20261228",), ["2026-12-28"], 1, 0),
        ((series % "20261130",), [], 0, 1),  # it may well be going on still, so it is not called past
        ((series % "20261228", cancelled), [], 0, 1),
        ((series % "20261130" + ";UNTIL=20261214T090000Z",), [], 0, 0),
        # The last of the 30th and 31st skips February; a Kairos task on the 31st would not.
        (("SUMMARY:Pay\nDTSTART:20261231T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=30,31;BYSETPOS=-1",), ["2026-12-31"], 1, 0),
    ):
        found, counts = events(*parts)
        assert ([t["date"] for t in found], counts["once"], counts["missed"]) == (days, once, missed), parts
        assert counts["past"] == (not found and not missed)


def test_streaks_go_back_further_than_the_heatmap():
    app, client = client_for()
    with app.app_context():
        user = User.query.one()
        for back in [*range(1, 151), *range(200, 400)]:
            db.session.add(Task(user_id=user.id, content="Done", due_date=TODAY - timedelta(days=back), completed=True))
        db.session.commit()
    summary = client.get(f"/api/stats?date={TODAY}&range=7").get_json()["summary"]
    assert (summary["streak"], summary["best_streak"]) == (150, 200)


def test_weekly_review():
    _, client = client_for()
    done = task(client, "Ship it", "2026-12-21")
    client.patch(f"/api/tasks/{done['id']}", json={"completed": True})
    task(client, "Call bank", "2026-12-22")
    task(client, "Later", "2026-12-26")
    task(client, "Next week", "2026-12-27")
    [habit] = client.post(f"/api/habits?today={TODAY}", json={"name": "Read"}).get_json()
    for day in ("2026-12-21", "2026-12-22"):
        client.put(f"/api/habits/{habit['id']}/days/{day}?today={TODAY}", json={"done": True})
    for minutes in (25, 50):
        client.post("/api/stats/focus", json={"date": "2026-12-22", "minutes": minutes})
    assert client.post("/api/stats/focus", json={"date": "2026-12-22", "minutes": 0}).status_code == 400

    res = client.post("/api/notes/weekly", json={"today": str(TODAY)}).get_json()
    text = res["note"]["content"]
    assert res["created"] and res["note"]["title"] == "Week of 2026-12-20"
    assert "**Tasks done:** 1 of 3 · **Focus:** 1 h 15 min" in text
    assert "## Completed\n- Ship it (Mon 21)\n" in text and "## Slipped\n- Call bank (Tue 22)\n" in text
    assert "- Read: 2 of 3 days, 2-day streak" in text and "Later" not in text
    assert len(client.get("/api/tasks").get_json()) == 4  # the review adds no tasks of its own
    assert client.post("/api/notes/weekly", json={"today": str(TODAY)}).get_json()["created"] is False

    folder = client.post("/api/folders", json={"name": "Templates"}).get_json()
    client.post("/api/notes", json={"title": "Weekly review", "folder_id": folder["id"], "content": "{{focus}} / {{slipped}}"})
    earlier = client.post("/api/notes/weekly", json={"today": str(TODAY), "date": "2026-12-16"}).get_json()["note"]
    assert (earlier["title"], earlier["content"]) == ("Week of 2026-12-13", "0 h 0 min / Nothing slipped.")
    assert client.post("/api/notes/weekly", json={"today": "x"}).status_code == 400
