import io
import json
import shutil
import subprocess
import time
from datetime import date, timedelta
from pathlib import Path

import pytest

from app import backup
from app.cycle import phase_productivity
from app.extensions import db
from app.habits import streaks
from app.models import Task, User
from app.note_tasks import LINE_RE, _match
from app.quickadd import next_occurrence, parse_quick
from tests.test_backend import make_app, signup
from tests.test_notes_backend import TAGS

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


DETAILS = {"all_day": False, "start_time": "15:00", "end_time": "15:30", "recurrence": "weekly", "reminders": [10],
           "subtasks": [{"text": "bring card", "done": False}], "color": "blue"}


def test_a_long_note_keeps_all_its_tasks():
    _, client = client_for()
    lines = [f"- [ ] Task {i} @2026-12-20" for i in range(300)]
    note = client.post("/api/notes", json={"title": "Plan", "content": "\n".join(lines)}).get_json()
    last = client.get("/api/tasks").get_json()[-1]
    client.patch(f"/api/tasks/{last['id']}", json={"reminders": [10]})
    client.patch(f"/api/notes/{note['id']}", json={"content": "\n".join(["- [ ] New @2026-12-20", *lines])})
    tasks = client.get("/api/tasks").get_json()
    assert len(tasks) == 301
    assert next(t for t in tasks if t["id"] == last["id"])["reminders"] == [10]


def test_two_note_tasks_with_the_same_title_and_day_stay_apart():
    _, client = client_for()
    text = "- [ ] Gym @2026-12-28 !low\n- [ ] Gym @2026-12-28 !high"
    note = client.post("/api/notes", json={"title": "Plan", "content": text}).get_json()

    def tasks():
        return {t["description"]: (t["priority"], t["completed"]) for t in client.get("/api/tasks").get_json()}

    for task in client.get("/api/tasks").get_json():
        client.patch(f"/api/tasks/{task['id']}", json={"description": f"was {task['priority']}"})
    assert tasks() == {"was Low": ("Low", False), "was High": ("High", False)}
    high = next(t["id"] for t in client.get("/api/tasks").get_json() if t["priority"] == "High")
    client.patch(f"/api/tasks/{high}", json={"priority": "Medium"})
    content = client.get(f"/api/notes/{note['id']}").get_json()["content"]
    assert content == "- [ ] Gym @2026-12-28 !low\n- [ ] Gym @2026-12-28"
    # The next save of the note, here with the lines the other way round, gives each task its own line again.
    client.patch(f"/api/notes/{note['id']}", json={"content": "\n".join(reversed(content.split("\n")))})
    assert tasks() == {"was Low": ("Low", False), "was High": ("Medium", False)}
    client.patch(f"/api/tasks/{high}", json={"completed": True})
    assert client.get(f"/api/notes/{note['id']}").get_json()["content"] == "- [x] Gym @2026-12-28\n- [ ] Gym @2026-12-28 !low"


def test_editing_a_note_line_keeps_everything_else_of_its_task():
    _, client = client_for()
    note = client.post("/api/notes", json={"title": "Plan", "content": "- [ ] Cal dentist @2026-12-28"}).get_json()

    def tasks():
        return client.get("/api/tasks").get_json()

    first = tasks()[0]["id"]
    client.patch(f"/api/tasks/{first}", json=DETAILS)
    # Every step is one autosave while someone types; the last text is what the task must say.
    for lines, want in (
        ("- [ ] Call dentist @2026-12-28", ("Call dentist", "2026-12-28")),
        ("- [ ] Call dentist @2026-12-2", ("Call dentist", "2026-12-28")),
        ("- [ ] Call dentist @", ("Call dentist", "2026-12-28")),
        ("- [ ] Call dentist @2026-12-30 !high", ("Call dentist", "2026-12-30")),
        ("- [ ]  @2026-12-30", ("Call dentist", "2026-12-30")),
        ("- [ ] Ring Anna @2026-12-30", ("Ring Anna", "2026-12-30")),
        ("- [ ] New first line @2026-12-24\n- [ ] Ring Anna! @2026-12-30", ("Ring Anna!", "2026-12-30")),
    ):
        client.patch(f"/api/notes/{note['id']}", json={"content": lines})
        kept = [t for t in tasks() if t["id"] == first]
        assert [(t["content"], t["date"]) for t in kept] == [want], lines
        assert {key: kept[0][key] for key in DETAILS} == DETAILS, lines
    assert len(tasks()) == 2
    # Taking the date away for good removes the task, and so does removing the line.
    client.patch(f"/api/notes/{note['id']}", json={"content": "- [ ] New first line @2026-12-24\n- [ ] Ring Anna!"})
    assert [t["content"] for t in tasks()] == ["New first line"]
    # A date word is still a date on its way, any other word after the @ is not.
    client.patch(f"/api/notes/{note['id']}", json={"content": "- [ ] New first line @Tom"})
    assert len(tasks()) == 1
    client.patch(f"/api/notes/{note['id']}", json={"content": "- [ ] New first line @work"})
    assert tasks() == []
    client.patch(f"/api/notes/{note['id']}", json={"content": ""})
    assert tasks() == []


def test_the_same_line_on_other_days_is_another_task():
    _, client = client_for()
    text = "- [ ] Gym @2026-12-24\n- [ ] Gym @2026-12-26\n- [ ] Gym @2026-12-28"
    note = client.post("/api/notes", json={"title": "Gym", "content": text}).get_json()

    def tasks():
        return {t["date"]: t for t in client.get("/api/tasks").get_json()}

    def content():
        return client.get(f"/api/notes/{note['id']}").get_json()["content"].split("\n")

    ids = {day: t["id"] for day, t in tasks().items()}
    assert sorted(ids) == ["2026-12-24", "2026-12-26", "2026-12-28"]
    # What happens to one of them in the calendar reaches its own line only.
    client.patch(f"/api/tasks/{ids['2026-12-26']}", json={"completed": True})
    assert content() == ["- [ ] Gym @2026-12-24", "- [x] Gym @2026-12-26", "- [ ] Gym @2026-12-28"]
    client.patch(f"/api/tasks/{ids['2026-12-28']}", json={"date": "2026-12-29"})
    assert content()[2] == "- [ ] Gym @2026-12-29"
    client.delete(f"/api/tasks/{ids['2026-12-24']}")
    assert content() == ["- [ ] Gym", "- [x] Gym @2026-12-26", "- [ ] Gym @2026-12-29"]
    # Two on one day: both stay, and each keeps its own tick.
    client.patch(f"/api/tasks/{ids['2026-12-28']}", json={"date": "2026-12-26"})
    client.patch(f"/api/notes/{note['id']}", json={"content": "\n".join(content()) + "\nmore"})
    rows = {t["id"]: (t["date"], t["completed"]) for t in client.get("/api/tasks").get_json()}
    assert rows == {ids["2026-12-26"]: ("2026-12-26", True), ids["2026-12-28"]: ("2026-12-26", False)}
    # The calendar moves, renames and deletes the open one, never the finished one above it.
    client.patch(f"/api/tasks/{ids['2026-12-28']}", json={"date": "2026-12-27"})
    assert content()[1:3] == ["- [x] Gym @2026-12-26", "- [ ] Gym @2026-12-27"]
    client.patch(f"/api/tasks/{ids['2026-12-28']}", json={"date": "2026-12-26"})
    client.patch(f"/api/tasks/{ids['2026-12-28']}", json={"completed": True})
    assert content()[1:3] == ["- [x] Gym @2026-12-26"] * 2
    client.patch(f"/api/tasks/{ids['2026-12-28']}", json={"completed": False})
    line = content().index("- [ ] Gym @2026-12-26")
    client.delete(f"/api/tasks/{ids['2026-12-28']}")
    assert content()[line] == "- [ ] Gym" and "- [x] Gym @2026-12-26" in content()


def test_matching_note_lines_to_tasks_stays_fast():
    old = [Task(content=f"Water plant number {i}", due_date=FRI + timedelta(days=i % 5)) for i in range(200)]
    started = time.perf_counter()
    _match([(f"Buy flower number {i}", FRI + timedelta(days=i % 5), "Medium", False) for i in range(200)], old)
    assert time.perf_counter() - started < 1


def test_ticking_a_repeating_task_in_its_note_schedules_the_next_one():
    _, client = client_for()
    note = client.post("/api/notes", json={"title": "Plan", "content": "- [ ] Water plants @2026-12-20"}).get_json()

    def tasks():
        rows = client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()
        return sorted((t["date"], t["completed"], t["recurrence"]) for t in rows)

    task_id = client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()[0]["id"]
    client.patch(f"/api/tasks/{task_id}", json={"recurrence": "daily"})
    for _ in range(2):  # saving the ticked note again must not add another copy
        client.patch(f"/api/notes/{note['id']}", json={"content": "- [x] Water plants @2026-12-20"})
        assert tasks() == [("2026-12-20", True, ""), ("2026-12-21", False, "daily")]


def test_renaming_a_note_updates_the_source_shown_on_its_tasks():
    _, client = client_for()
    note = client.post("/api/notes", json={"title": "Plan", "content": "- [ ] One @2026-12-20\n- [ ] Two @2026-12-21"}).get_json()

    def tasks():
        return {t["content"]: t for t in client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()}

    client.patch(f"/api/tasks/{tasks()['Two']['id']}", json={"description": "My own words"})
    client.patch(f"/api/notes/{note['id']}", json={"title": "Garden"})
    assert tasks()["One"]["description"] == "From note [[Garden]]"
    assert tasks()["Two"]["description"] == "My own words"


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
    stranger = client.application.test_client()
    signup(stranger, "stranger")
    assert stranger.put(f"/api/habits/{hid}/days/2026-12-15?today=2026-12-18", json={"done": True}).status_code == 404
    assert stranger.delete(f"/api/habits/{hid}").status_code == 404
    assert client.delete(f"/api/habits/{hid}").get_json() == []


def test_phase_productivity():
    days = {FRI - timedelta(days=30) + timedelta(days=i): {"flow": "medium"} for i in range(5)}
    counts = {FRI - timedelta(days=29): (2, 1)}
    out = phase_productivity(days, counts, FRI, 28)
    assert out["menstrual"]["days"] == 5 and out["menstrual"]["done"] == 1
    assert out["menstrual"]["rate"] == 50

    _, client = client_for("female")
    yesterday = date.today() - timedelta(days=1)
    client.put(f"/api/cycle/day/{yesterday}", json={"flow": "medium"})
    for kind in ("task", "event"):  # a meeting is not a task left undone
        client.post("/api/tasks", json={"content": kind, "date": str(yesterday), "kind": kind})
    assert client.get("/api/cycle/productivity").get_json()["phases"]["menstrual"]["total"] == 1


def test_backup_roundtrip():
    app, client = client_for(gender="female")

    def set_blocked(value):
        with app.app_context():
            User.query.one().blocked_sites = value
            db.session.commit()

    set_blocked("youtube.com\nreddit.com")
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
    set_blocked("other.com")
    resp = client.post("/api/backup/restore", data={"password": "backup-pass", "file": (io.BytesIO(blob), "b.routine-backup")})
    assert resp.status_code == 200, resp.get_json()
    tasks = client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()
    assert sorted(t["content"] for t in tasks) == ["Ship", "Solo"]
    assert sorted(n["title"] for n in client.get("/api/notes").get_json()) == ["A", "B", "Welcome"]
    assert [h["name"] for h in client.get("/api/habits").get_json()] == ["Walk"]
    assert client.get("/api/cycle").get_json()["summary"]["has_data"]
    assert client.get("/api/blocker").get_json()["sites"] == ["youtube.com", "reddit.com"]
    assert client.get("/api/tags").get_json()


def test_quick_add_time_ranges_and_commas():
    def times(text):
        p = parse_quick(text, FRI)
        return p["content"], p["start_time"], p["end_time"]

    assert times("Lunch 11-1pm") == ("Lunch", "11:00", "13:00")
    assert times("Gym at 5-7") == ("Gym", "17:00", "19:00")
    assert times("Class 11am-1") == ("Class", "11:00", "13:00")
    assert times("Call mom 5pm, bring cake") == ("Call mom, bring cake", "17:00", "18:00")
    assert times("Look at 1,000 rows") == ("Look at 1,000 rows", None, None)


def test_a_task_can_start_in_the_last_minute_of_the_day():
    _, client = client_for()
    for path, body in (("/api/tasks/quick", {"text": "Submit 11:59pm", "today": "2026-12-18"}),
                       ("/api/tasks", {"content": "Submit", "date": "2026-12-18", "start_time": "23:59"})):
        made = client.post(path, json=body)
        assert made.status_code == 201, made.get_json()
        assert (made.get_json()["start_time"], made.get_json()["end_time"]) == ("23:58", "23:59")


def test_monthly_task_returns_to_its_day_after_a_short_month():
    _, client = client_for()
    client.post("/api/tasks", json={"content": "Rent", "date": "2026-01-31", "recurrence": "monthly"})

    def complete_open():
        tasks = client.get("/api/tasks?start=2026-01-01&end=2026-12-31").get_json()
        (task,) = [t for t in tasks if not t["completed"]]
        client.patch(f"/api/tasks/{task['id']}", json={"completed": True})
        return task

    assert [complete_open()["date"] for _ in range(4)] == ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]
    # Moving a copy by hand starts the series again from the new day.
    tasks = client.get("/api/tasks?start=2026-05-01&end=2026-05-31").get_json()
    client.patch(f"/api/tasks/{tasks[0]['id']}", json={"date": "2026-05-10"})
    assert [complete_open()["date"] for _ in range(2)] == ["2026-05-10", "2026-06-10"]


def test_calendar_edits_reach_the_note():
    _, client = client_for()
    note = client.post("/api/notes", json={"title": "Plan", "content": "- [ ] Call dentist @2026-12-20 !high\n- [ ] Pay @2026-12-21"}).get_json()

    def content():
        return client.get(f"/api/notes/{note['id']}").get_json()["content"].split("\n")

    def tasks():
        return client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()

    task_id = tasks()[0]["id"]
    client.patch(f"/api/tasks/{task_id}", json={"date": "2026-12-24"})
    assert content()[0] == "- [ ] Call dentist @2026-12-24 !high"
    edited = client.patch(f"/api/tasks/{task_id}", json={"content": "Call the dentist", "priority": "Low", "completed": True}).get_json()
    assert edited["id"] == task_id and content()[0] == "- [x] Call the dentist @2026-12-24 !low"
    # Saving the note again keeps the same task instead of bringing the old one back.
    client.patch(f"/api/notes/{note['id']}", json={"content": "\n".join(content())})
    assert sorted((t["id"] == task_id, t["content"]) for t in tasks()) == [(False, "Pay"), (True, "Call the dentist")]
    # A title that reads as note syntax must not crash the request.
    assert client.patch(f"/api/tasks/{task_id}", json={"content": "Ring @2026-12-25 !high"}).status_code == 200
    client.delete(f"/api/tasks/{task_id}")
    assert content()[0] == "- [x] Ring" and [t["content"] for t in tasks()] == ["Pay"]


def test_every_backup_kairos_makes_can_be_restored():
    app, client = client_for()
    assert app.config["MAX_CONTENT_LENGTH"] > backup.MAX_BACKUP_BYTES  # or Flask refuses the upload first
    client.post("/api/notes", json={"title": "Bangla", "content": "ক" * 300_000})
    blob = client.post("/api/backup/export", json={"password": "backup-pass"}).data
    assert len(blob) < 1_100_000  # 3 bytes a letter, not the 6 of an escape such as \\u0995
    # Larger than the old limits: refused for what it is, not for its size.
    junk = client.post("/api/backup/restore", data={"password": "backup-pass", "file": (io.BytesIO(b"x" * 33 * 2**20), "b")})
    assert junk.status_code == 400 and "large" not in junk.get_json()["error"]

    data = backup.decrypt(blob, "backup-pass")
    data["habits"] = [{"name": "Walk", "days": ["2026-12-20", "20261220", "soon", "later", None]}]
    resp = client.post("/api/backup/restore", data={"password": "backup-pass", "file": (io.BytesIO(backup.encrypt(data, "backup-pass")), "b")})
    assert resp.status_code == 200, resp.get_json()
    assert client.get("/api/habits").get_json()[0]["days"] == ["2026-12-20"]


def test_backup_restores_undated_tasks_and_gender_rejects_bad_json():
    app, client = client_for()
    with app.app_context():
        db.session.add(Task(content="Old", user_id=User.query.first().id))
        db.session.commit()
    blob = client.post("/api/backup/export", json={"password": "backup-pass"}).data
    resp = client.post("/api/backup/restore", data={"password": "backup-pass", "file": (io.BytesIO(blob), "b.kairos-backup")})
    assert resp.status_code == 200, resp.get_json()
    with app.app_context():
        assert Task.query.one().due_date is None
    for body in (["female"], {"gender": ["female"]}):
        assert client.post("/profile/gender", json=body).status_code == 400


def run_node(script):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    stubs = """
      globalThis.document = { querySelector: () => null, documentElement: { dataset: {} } };
      globalThis.localStorage = { getItem: () => null };
      const same = (name, got, want) => {
        if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
      };
    """
    root = Path(__file__).resolve().parents[1]
    run = subprocess.run([node, "--input-type=module", "-e", stubs + script], cwd=root, capture_output=True, text=True, timeout=60)
    assert run.returncode == 0, run.stderr


def test_notes_editing_rules():
    """Typing rules, suggestions, sections and the graph model, without a page."""
    run_node(f"const TAGS = {json.dumps(TAGS)};" + r"""
      const t = await import('./static/js/notes/text_edit.js');
      const run = (value, e) => e && value.slice(0, e.from) + e.text + value.slice(e.to);
      const enter = v => run(v, t.continueBlock(v, v.length));
      for (const [v, want] of [
        ['- a', '- a\n- '], ['- [x] a', '- [x] a\n- [ ] '], ['9. a', '9. a\n10. '], ['> a', '> a\n> '],
        ['- a\n- ', '- a\n'], ['\t- ', '- '], ['plain', null], ['```\n- a', null],
      ]) same('enter ' + v, enter(v), want);
      const fmt = (v, a, from = 0, to = v.length) => run(v, t.formatEdit(v, from, to, a));
      same('bold', fmt('hi', 'bold'), '**hi**');
      same('bold off', fmt('**hi**', 'bold', 2, 4), 'hi');
      same('italic in bold', fmt('**hi**', 'italic', 2, 4), '***hi***');
      same('list all lines', fmt('a\nb', 'ol'), '1. a\n2. b');
      same('heading off', fmt('## a', 'heading'), 'a');
      same('tick', run('- [ ] a', t.toggleTask('- [ ] a', 7)), '- [x] a');
      same('tick in quote', run('> - [x] a', t.toggleTask('> - [x] a', 9)), '> - [ ] a');

      const { findTrigger } = await import('./static/js/notes/wikilinks.js');
      same('note', findTrigger('see [[Pro'), { kind: 'note', start: 4, query: 'pro', typed: 'Pro' });
      same('heading', findTrigger('[[Pro#in'), { kind: 'heading', start: 0, target: 'Pro', query: 'in' });
      same('alias asks for nothing', findTrigger('[[Pro|x'), null);
      same('closed link', findTrigger('[[Pro]] x'), null);

      const { linkRest } = await import('./static/js/notes/wikilinks.js');
      for (const [after, want] of [[']] x', 2], [' plan]] x', 7], ['|Alias]]', 8], [' and [[B]]', 0], ['\n]]', 0], ['', 0]]) same('rest ' + after, linkRest(after), want);

      const { allMatches } = await import('./static/js/notes/find.js');
      same('find', allMatches('İş foo FOO', 'foo'), [3, 7]);

      const { sectionOf, tagsToButtons } = await import('./static/js/notes/markdown.js');
      const tags = text => tagsToButtons(text, html => `<${html.match(/data-tag="(.*?)"/)[1]}>`);
      same('tags', tags('#a see #b/c (#d) [go](#setup) x#e'), '<a> see <b/c> (#d) [go](#setup) x#e');
      for (const [text, tag] of TAGS) {
        same('tag ' + text, tagsToButtons(`see ${text} there`, html => `<${html}>`).match(/data-tag="(.*?)"/)?.[1] ?? null, tag);
      }
      same('typing a tag', findTrigger('see #Caf\u00e9'), { kind: 'tag', start: 4, query: 'caf\u00e9' });
      same('section', sectionOf('# A\nx\n## B\ny\n### C\nz\n## D\nw', 'B'), '## B\ny\n### C\nz');
      same('no section', sectionOf('# A', 'Q'), null);

      const { buildModel } = await import('./static/js/notes/graph_model.js');
      const raw = {
        nodes: [
          { id: 1, title: 'A', tags: ['work'], folder_id: 7 }, { id: 2, title: 'B', tags: [], folder_id: null },
          { id: 3, title: 'Alone', tags: [], folder_id: null }, { id: 'g', title: 'Ghost', tags: [], ghost: true },
        ],
        edges: [{ source: 1, target: 2 }, { source: 2, target: 1 }, { source: 1, target: 'g' }],
      };
      const show = (o = {}) => buildModel(raw, { orphans: true, size: 1, groups: [], ...o }, id => (id === 7 ? 'Projects/Kairos' : ''));
      const names = o => show(o).nodes.map(n => n.title);
      same('all', names(), ['A', 'B', 'Alone', 'Ghost']);
      same('two way link is one line', show().links.length, 2);
      same('existing', names({ existing: true }), ['A', 'B', 'Alone']);
      same('orphans', names({ orphans: false }), ['A', 'B', 'Ghost']);
      same('#tag', names({ q: '#work' }), ['A']);
      same('path:', names({ q: 'path:projects' }), ['A']);
      same('tags', names({ tags: true, q: '#work' }), ['A', '#work']);
      same('group colour', show({ groups: [{ query: '#work', color: 'red' }] }).nodes.map(n => n.color), ['red', null, null, null]);
    """)


def test_unsaved_note_text_is_never_replaced_without_asking():
    """The editor keeps text on screen that the server did not take, until the user lets it go."""
    run_node(r"""
      const el = () => ({ value: '', textContent: '', innerHTML: '', hidden: false, dataset: {}, style: {}, on: {},
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        addEventListener(type, fn) { (this.on[type] ??= []).push(fn); }, setAttribute() {}, closest: () => null,
        querySelector: () => null, querySelectorAll: () => [], append() {}, replaceChildren() {} });
      document.querySelectorAll = () => [];
      document.createElement = el;
      globalThis.localStorage = { getItem: key => (key === 'routine.notes.mode' ? 'source' : null), setItem() {} };
      const asked = [];
      let answer = false;
      globalThis.window = { confirm: text => { asked.push(text); return answer; }, location: {} };

      const notes = { 1: { id: 1, title: 'A', content: 'a', updated_at: 'v1' }, 2: { id: 2, title: 'B', content: 'b', updated_at: 'v1' } };
      let refuse = null; // [status, body] for every save
      let slow = null; // runs while a note is on its way
      let during = null; // runs while a save is on its way
      const versions = []; // what every save said it was based on
      globalThis.fetch = async (path, options = {}) => {
        const note = notes[path.split('/').pop()];
        let [status, body] = [200, note];
        if (options.method === 'PATCH') {
          versions.push(options.headers.get('If-Match'));
          if (during) { const run = during; during = null; [status, body] = await run() || [status, body]; }
          if (status !== 200) { /* this one save was refused */ }
          else if (refuse) [status, body] = refuse;
          else body = Object.assign(note, JSON.parse(options.body), { updated_at: `v${Number(note.updated_at.slice(1)) + 1}` });
        } else if (slow) { const run = slow; slow = null; await run(); }
        return { status, ok: status < 400, redirected: false, headers: { get: () => 'application/json' }, json: async () => structuredClone(body) };
      };

      const names = ['shell', 'titleEl', 'textarea', 'previewEl', 'propsEl', 'propsBody', 'statusEl', 'wordCountEl', 'pinBtn', 'folderSelect', 'conflictBar', 'tabsEl'];
      const e = Object.fromEntries(names.map(name => [name, el()]));
      const { createEditor } = await import('./static/js/notes/editor.js');
      const editor = createEditor({ elements: e, getKnownTitles: () => new Set(), onSaved() {}, onTitleDraft() {} });
      const type = text => { e.textarea.value = text; e.textarea.on.input.forEach(fn => fn({})); };

      await editor.loadNote(1);
      type('saved on leaving');
      await editor.loadNote(2);
      same('normal switch', [notes[1].content, e.textarea.value, asked.length], ['saved on leaving', 'b', 0]);

      refuse = [400, { error: 'Note exceeds 1 MB size limit.' }];
      type('too long');
      same('stay', [await editor.loadNote(1), e.textarea.value, asked.length], [null, 'too long', 1]);
      if (!asked[0].includes('1 MB') || !e.statusEl.textContent.includes('1 MB')) throw new Error('the reason is missing');
      refuse = null;
      await editor.loadNote(1);
      same('saved once it can be', [notes[2].content, asked.length], ['too long', 1]);

      refuse = [409, { error: 'x', server_note: { ...notes[1], content: 'theirs', updated_at: 'v9' } }];
      type('mine');
      same('conflict stays', [await editor.loadNote(2), e.textarea.value, e.conflictBar.hidden], [null, 'mine', false]);
      same('settle says no', await editor.settle(), false);
      answer = true;
      await editor.loadNote(2);
      same('let go', [e.textarea.value, e.conflictBar.hidden, notes[1].content], ['too long', true, 'saved on leaving']);

      refuse = null;
      slow = async () => type('typed while the other note loads');
      await editor.loadNote(1);
      same('typed during loading', [notes[2].content, e.textarea.value], ['typed while the other note loads', 'saved on leaving']);

      asked.length = 0;
      type('one');
      during = async () => type('one two');
      same('typed during a save is saved too, without a question', [await editor.settle(), notes[1].content, asked], [true, 'one two', []]);
      type('slow');
      const pause = ms => new Promise(done => setTimeout(done, ms));
      during = async () => { type('slow and later'); await pause(500); during = () => pause(50); };
      same('a save that takes longer than the pause in typing', [await editor.settle(), notes[1].content, asked], [true, 'slow and later', []]);
      type('old');
      during = async () => { type('old and new'); return [500, { error: 'x' }]; };
      await editor.flush();
      await editor.flush();
      same('a save that failed does not bring older text back', notes[1].content, 'old and new');
      type('first');
      const saving = editor.flush();
      type('first and last');
      await Promise.all([saving, editor.flush({ keepalive: true })]);
      same('closing the page during a save', [notes[1].content, versions.at(-1)], ['first and last', null]);
    """)


def test_frontend_logic():
    """Plain-logic checks of the JS modules."""
    run_node("""
      const { bmi, evaluate } = await import('./static/js/calc-engine.js');
      const near = (a, b) => { if (Math.abs(a - b) > 1e-9) throw new Error(`${a} != ${b}`); };
      near(evaluate('sinh(1)', { angle: 'DEG' }), 1.1752011936);
      near(evaluate('atanh(0.5)', { angle: 'DEG' }), 0.5493061443);
      near(evaluate('sin(30)', { angle: 'DEG' }), 0.5);
      const cat = (cm, kg) => { const r = bmi(cm, kg); return r && `${r.value} ${r.category}`; };
      for (const [cm, kg, want] of [
        [175, 70, '22.9 Healthy weight'], [100, 18.4, '18.4 Underweight'], [100, 18.5, '18.5 Healthy weight'],
        [100, 24.96, '25 Overweight'], [100, 30, '30 Obesity'], [1.75, 70, null], [175, 0, null],
      ]) if (cat(cm, kg) !== want) throw new Error(`bmi ${cm}/${kg}: ${cat(cm, kg)}`);
      same('long whole numbers stay exact', evaluate('1234567890123+1'), 1234567890124);
      for (const [sum, want] of [
        ['0.1+0.2', 0.3], ['0.1+0.2-0.3', 0], ['1000.1-1000', 0.1], ['(1000.1-1000)-0.1', 0], ['200*1.1', 220], ['0.9 mod 0.3', 0], ['814 mod 0.666', 0.148],
        ['sin(180)', 0], ['cos(90)', 0], ['tan(180)', 0], ['sin(36000030)', 0.5], ['sqrt(2)^2-2', 0], ['asin(0.5)', 30],
      ]) same('rounding noise goes: ' + sum, evaluate(sum), want);
      for (const [sum, want] of [
        ['1.6*10^-19', 1.6e-19], ['6.626*10^-34*3*10^8', 1.9878e-25], ['1/10^13', 1e-13], ['exp(-30)', 9.3576229688402e-14],
        ['sqrt(10^-30)', 1e-15], ['10^-19+2*10^-19', 3e-19], ['12345678901.23+1', 12345678902.23], ['1000000000.005', 1000000000.005],
        ['1234567890123456-1234567890123455', 1], ['10^15 mod 7', 6], ['200+10%', 220],
      ]) same('small and long numbers stay: ' + sum, evaluate(sum), want);
      same('a very small angle', evaluate('sin(10^-13)', { angle: 'RAD' }), 1e-13);
      near(evaluate('2e+1', {}), 2 * Math.E + 1);
      near(evaluate('3e-1', {}), 3 * Math.E - 1);
      near(evaluate('ncr(200,2)', {}), 19900);
      near(evaluate('npr(200,2)', {}), 39800);
      near(evaluate('ncr(5,0)', {}), 1);
      const { asInput, deleteLast, keepAnswer } = await import('./static/js/calculator.js');
      for (const big of [1e21, -2.5e-9]) same('a very big or small answer is read back', evaluate(asInput(big) + '*2'), big * 2);
      const next = (answer, token) => keepAnswer(asInput(answer), token) + token;
      same('the square of a negative answer', evaluate(next(-5, '^2')), 25);
      same('typing after an answer', [next(-5, '+'), next(5, '^2'), next(5, '7'), next(5, 'sin(')], ['-5+', '5^2', '7', 'sin(']);
      for (const [from, want] of [
        ['2*sin(', '2*'], ['asin(', ''], ['log2(', ''], ['12', '1'], ['7 mod ', '7'], ['21/(', '21/'], ['pi', ''],
        ['1 << 2', '1 << '], ['A AND ', 'A'], ['5<<', '5'], ['2ln(', '2'], ['eln(', 'e'], ['', ''],
      ]) same('DEL ' + from, deleteLast(from), want);
      const { parseCallout } = await import('./static/js/notes/callouts.js');
      for (const [html, want] of [
        ['[!tip] T<br>\\nline 1<br>\\nline 2', 'tip|T|line 1<br>\\nline 2'], ['[!NOTE] Only title', 'note|Only title|'],
        ['[!info]<br>\\nbody', 'info|Info|body'], ['plain quote', ''], ['[!other] x', 'note|x|'],
      ]) {
        const c = parseCallout(html);
        const got = c ? [c.kind, c.title, c.body].join('|') : '';
        if (got !== want) throw new Error(`callout ${html}: ${got}`);
      }
      const { dueReminders, lateNewReminders } = await import('./static/js/notifications.js');
      const task = (id, start_time) => ({ id, date: '2026-12-18', start_time, all_day: false, reminders: [0] });
      const now = new Date('2026-12-18T15:00:00').getTime();
      const late = lateNewReminders([task(1, '09:00')], [task(1, '09:00'), task(2, '09:00'), task(3, '15:00')], now);
      if (late.length !== 1 || !late[0].startsWith('2|')) throw new Error(JSON.stringify(late));
      const due = (change, at, fired = {}) => dueReminders([{ ...task(1, '15:00'), reminders: [30], ...change }], new Date(`2026-12-${at}`).getTime(), fired).length;
      same('30 minutes before', [due({}, '18T14:29'), due({}, '18T14:30')], [0, 1]);
      same('missed while closed, but not for longer than 12 hours', [due({}, '19T02:29'), due({}, '19T02:31')], [1, 0]);
      same('an all-day task counts from 09:00', [due({ all_day: true }, '18T08:29'), due({ all_day: true }, '18T08:30')], [0, 1]);
      same('done or already shown', [due({ completed: true }, '18T14:30'), due({}, '18T14:30', { '1|2026-12-18|15:00|30': 1 })], [0, 0]);
    """)
