"""Recurring tasks, subtasks, quick add, note tasks, habits, cycle productivity, backup."""

import io
import time
from datetime import date, timedelta

from app.cycle import phase_productivity
from app.habits import streaks
from app.note_tasks import LINE_RE
from app.quickadd import next_occurrence, parse_quick
from tests.test_backend import make_app, signup

FRI = date(2026, 12, 18)


def client_for(gender="male"):
    app = make_app()
    client = app.test_client()
    client.post("/signup", data={"username": "tester", "password": "long-enough",
                                 "confirm_password": "long-enough", "gender": gender})
    return app, client


def test_parse_quick():
    p = parse_quick("Pay rent fri 5pm !high every month", FRI)
    assert p == {"content": "Pay rent", "priority": "High", "recurrence": "monthly", "date": "2026-12-18",
                 "start_time": "17:00", "end_time": "18:00"}
    assert parse_quick("Call mom tomorrow at 9", FRI)["start_time"] == "09:00"
    assert parse_quick("Call mom tomorrow at 5", FRI)["start_time"] == "17:00"
    assert parse_quick("Standup 9-9:30am", FRI)[ "end_time"] == "09:30"
    assert parse_quick("Read chapter 5", FRI) == {"content": "Read chapter 5", "priority": None, "recurrence": "",
                                                  "date": None, "start_time": None, "end_time": None}
    assert parse_quick("Dentist dec 20", FRI)["date"] == "2026-12-20"
    assert parse_quick("Dentist jan 2", FRI)["date"] == "2027-01-02"  # past this year -> next year
    assert parse_quick("Sync every monday", FRI)["date"] == "2026-12-21"
    assert parse_quick("x next fri", FRI)["date"] == "2026-12-25"
    assert parse_quick("tomorrow", FRI)["content"] == "tomorrow"  # never an empty title


def test_next_occurrence():
    assert next_occurrence("weekdays", FRI) == date(2026, 12, 21)
    assert next_occurrence("monthly", date(2026, 1, 31)) == date(2026, 2, 28)
    assert next_occurrence("yearly", date(2028, 2, 29)) == date(2029, 2, 28)


def test_recurring_task_and_subtasks():
    _, client = client_for()
    task = client.post("/api/tasks", json={
        "content": "Water plants", "date": "2026-12-18", "recurrence": "weekly",
        "subtasks": [{"text": "Balcony", "done": True}, {"text": "Kitchen"}],
    }).get_json()
    assert task["subtasks"] == [{"text": "Balcony", "done": True}, {"text": "Kitchen", "done": False}]
    assert client.post("/api/tasks", json={"content": "x", "date": "2026-12-18", "recurrence": "hourly"}).status_code == 400

    client.patch(f"/api/tasks/{task['id']}", json={"completed": True})
    tasks = client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()
    nxt = [t for t in tasks if t["date"] == "2026-12-25"]
    assert len(nxt) == 1 and nxt[0]["recurrence"] == "weekly" and not nxt[0]["completed"]
    assert all(not s["done"] for s in nxt[0]["subtasks"])
    # Un-ticking and ticking again must not make a second copy.
    client.patch(f"/api/tasks/{task['id']}", json={"completed": False})
    client.patch(f"/api/tasks/{task['id']}", json={"completed": True})
    assert len(client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()) == 2


def test_quick_add_endpoint():
    _, client = client_for()
    resp = client.post("/api/tasks/quick", json={"text": "Gym 7am !low", "date": "2026-12-20", "today": "2026-12-18"})
    task = resp.get_json()
    assert resp.status_code == 201
    assert (task["content"], task["date"], task["start_time"], task["priority"]) == ("Gym", "2026-12-20", "07:00", "Low")
    assert client.get("/api/tasks/parse?text=Gym+tomorrow&today=2026-12-18").get_json()["date"] == "2026-12-19"


def test_note_checkboxes_become_tasks():
    _, client = client_for()
    note = client.post("/api/notes", json={"title": "Plan", "content": "- [ ] Call dentist @2026-12-20 !high\n- [ ] no date"}).get_json()
    tasks = client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()
    assert [(t["content"], t["priority"], t["note_id"]) for t in tasks] == [("Call dentist", "High", note["id"])]

    # Ticking in the calendar ticks the note.
    client.patch(f"/api/tasks/{tasks[0]['id']}", json={"completed": True})
    assert client.get(f"/api/notes/{note['id']}").get_json()["content"].startswith("- [x] Call dentist")

    # Removing the line removes the task.
    client.patch(f"/api/notes/{note['id']}", json={"content": "nothing here"})
    assert client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json() == []


def test_note_task_scan_is_linear():
    # \s* in LINE_RE used to span newlines: 40k blank lines took ~10 s, 1 MB about 1.5 hours.
    text = "\n" * 1_000_000 + "  - [ ] Indented @2026-12-20"
    started = time.perf_counter()
    matches = [m.group(4) for m in LINE_RE.finditer(text)]
    assert time.perf_counter() - started < 1
    assert matches == ["Indented @2026-12-20"]


def test_habits():
    assert streaks([FRI - timedelta(days=i) for i in (1, 2, 3, 6, 7)], FRI) == (3, 3)
    assert streaks([FRI], FRI) == (1, 1)
    _, client = client_for()
    habits = client.post("/api/habits", json={"name": "Read"}).get_json()
    hid = habits[0]["id"]
    for day in ("2026-12-16", "2026-12-17", "2026-12-18"):
        habits = client.put(f"/api/habits/{hid}/days/{day}?today=2026-12-18", json={"done": True}).get_json()
    assert habits[0]["streak"] == 3
    assert client.put(f"/api/habits/{hid}/days/2027-01-01?today=2026-12-18", json={"done": True}).status_code == 400
    assert client.delete(f"/api/habits/{hid}").get_json() == []


def test_phase_productivity():
    days = {FRI - timedelta(days=30) + timedelta(days=i): {"flow": "medium"} for i in range(5)}
    counts = {FRI - timedelta(days=29): (2, 1)}
    out = phase_productivity(days, counts, FRI, 28)
    assert out["menstrual"]["days"] == 5 and out["menstrual"]["done"] == 1
    assert out["menstrual"]["rate"] == 50


def test_backup_roundtrip():
    _, client = client_for(gender="female")
    client.post("/api/notes", json={"title": "A", "content": "see [[B]]\n- [ ] Ship @2026-12-20"})
    client.post("/api/notes", json={"title": "B", "content": "#tag"})
    client.post("/api/tasks", json={"content": "Solo", "date": "2026-12-19"})
    client.post("/api/habits", json={"name": "Walk"})
    client.post("/api/cycle/period", json={"start": date.today().isoformat(), "days": 1})

    assert client.post("/api/backup/export", json={"password": "short"}).status_code == 400
    blob = client.post("/api/backup/export", json={"password": "backup-pass"}).data

    wrong = client.post("/api/backup/restore", data={"password": "nope-nope", "file": (io.BytesIO(blob), "b.routine-backup")})
    assert wrong.status_code == 400 and "Wrong password" in wrong.get_json()["error"]

    client.post("/api/tasks", json={"content": "after backup", "date": "2026-12-19"})
    resp = client.post("/api/backup/restore", data={"password": "backup-pass", "file": (io.BytesIO(blob), "b.routine-backup")})
    assert resp.status_code == 200, resp.get_json()
    tasks = client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()
    assert sorted(t["content"] for t in tasks) == ["Ship", "Solo"]
    assert sorted(n["title"] for n in client.get("/api/notes").get_json()) == ["A", "B", "Welcome"]
    assert [h["name"] for h in client.get("/api/habits").get_json()] == ["Walk"]
    assert client.get("/api/cycle").get_json()["summary"]["has_data"]
    assert client.get("/api/tags").get_json()
