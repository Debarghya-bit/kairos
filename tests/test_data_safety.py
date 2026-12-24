"""Backups, recovery and database upgrades: nothing the user has saved may get lost."""
import io
import json
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import pytest

from app import backup, create_app
from app.db_crypto import is_plaintext_sqlite
from app.extensions import db
from app.models import FocusSession, Project, Task, User
from app.notes.links import MAX_NOTE_BYTES
from tests.auth_helpers import login_as
from tests.test_backend import make_app, signup
from tests.test_features import client_for
from tests.test_planning import MON, make, timed

PASSWORD = "backup-pass"


def send(client, action, blob, password=PASSWORD):
    return client.post(f"/api/backup/{action}", data={"password": password, "file": (io.BytesIO(blob), "b.kairos-backup")})


def export(client):
    resp = client.post("/api/backup/export", json={"password": PASSWORD})
    assert resp.status_code == 200
    return resp.data


@pytest.fixture
def full(tmp_path):
    """An account with something of everything, linked together."""
    app, client = client_for()
    app.config["BACKUP_DIR"] = tmp_path / "copies"
    project = client.post("/api/projects", json={"title": "Move", "deadline": "2027-01-10"}).get_json()
    client.post(f"/api/projects/{project['id']}/milestones", json={"title": "Keys", "due_date": "2027-01-05"})
    linked = client.post("/api/notes", json={"title": "Plan", "content": "see [[Welcome]]"}).get_json()
    client.patch(f"/api/notes/{linked['id']}", json={"project_id": project["id"]})
    first = make(client, "Pack", estimate=90, deadline="2027-01-02", project_id=project["id"])
    timed(client, "Drive", "09:00", "10:00", after_id=first["id"], ref_note_id=linked["id"], pinned=True)
    make(client, "Gym", recurrence="weekly", repeat={"days": ["MO", "WE"], "skip": ["2026-12-23"]})
    client.post("/api/habits", json={"name": "Walk"})
    client.post("/api/focus", json={"task_id": first["id"], "planned": 25, "date": str(MON)})
    client.patch("/api/settings", json={"plan": {"work_start": "07:00"}, "notify": {"snooze": 25}})
    return app, client


def snapshot(client):
    """Everything in the account, with names in place of the ids that a restore hands out anew."""
    with client.application.app_context():
        data = backup.collect(User.query.one().id)
    data.pop("exported_at")
    names = {kind: {row["id"]: row[title] for row in data[kind]} for kind, title in (("projects", "title"), ("notes", "title"), ("tasks", "content"))}
    kinds = {"project_id": "projects", "note_id": "notes", "ref_note_id": "notes", "after_id": "tasks", "task_id": "tasks"}
    for rows in data.values():
        for row in rows if isinstance(rows, list) else []:
            row.update({key: names[kind].get(row[key]) for key, kind in kinds.items() if key in row})
            row.pop("id", None)
            for milestone in row.get("milestones", []):
                milestone.pop("id")
    return data


def test_a_restore_brings_back_everything_and_its_links(full):
    _, client = full
    before, blob = snapshot(client), export(client)
    assert before["focus_sessions"][0]["task_id"] == "Pack" and before["settings"]["kairos"]["plan"]["work_start"] == "07:00"
    drive = next(t for t in before["tasks"] if t["content"] == "Drive")
    assert (drive["after_id"], drive["ref_note_id"], drive["pinned"]) == ("Pack", "Plan", True)

    make(client, "Later")
    client.patch("/api/settings", json={"plan": {"work_start": "10:00"}})
    preview = send(client, "preview", blob).get_json()
    assert (preview["version"], preview["account"], preview["ignored"]) == (backup.VERSION, "tester", [])
    assert (preview["backup"]["tasks"], preview["current"]["tasks"]) == (3, 4) and preview["made"]
    assert len(client.get("/api/tasks").get_json()) == 4  # looking changes nothing

    resp = send(client, "restore", blob)
    assert resp.status_code == 200, resp.get_json()
    before["focus_sessions"][0]["status"] = "interrupted"  # it cannot still be running
    assert snapshot(client) == before


def test_whatever_kairos_stored_itself_can_be_restored(tmp_path):
    app, client = client_for()
    app.config["BACKUP_DIR"] = tmp_path
    client.patch("/api/settings", json={"plan": {"mode": "auto", "session": 30, "weekends": True}})
    thesis = make(client, "Thesis", estimate=100 * 60, deadline="2027-02-28")
    client.post("/api/plan/auto", json={"now": f"{MON}T08:00"})
    assert len(client.get(f"/api/tasks/{thesis['id']}").get_json()["sessions"]) == 199
    target = client.post("/api/notes", json={"title": "A", "content": ""}).get_json()
    full_note = client.post("/api/notes", json={"title": "Full", "content": "[[A]] " + "x" * (MAX_NOTE_BYTES - 6)}).get_json()
    client.patch(f"/api/notes/{target['id']}", json={"title": "A longer title"})  # Kairos writes it into the full note
    before = snapshot(client)
    assert len(next(n for n in before["notes"] if n["title"] == full_note["title"])["content"]) > MAX_NOTE_BYTES
    blob = export(client)
    assert send(client, "preview", blob).status_code == 200
    assert send(client, "restore", blob).status_code == 200 and snapshot(client) == before


def test_the_recovery_file_undoes_a_restore(full):
    app, client = full
    blob = export(client)
    make(client, "Only in the newer data")
    recovery = Path(send(client, "restore", blob).get_json()["recovery"])
    assert "Only in the newer data" not in {t["content"] for t in client.get("/api/tasks").get_json()}
    assert send(client, "restore", recovery.read_bytes()).status_code == 200
    assert "Only in the newer data" in {t["content"] for t in client.get("/api/tasks").get_json()}
    for i in range(4):  # the newest are kept
        recovery.with_name(recovery.name[:-len("2026-01-01-000000.kairos-backup")] + f"2020-01-0{i + 1}-000000.kairos-backup").write_bytes(b"old")
    send(client, "restore", blob)
    assert len(list(Path(app.config["BACKUP_DIR"]).iterdir())) == backup.RECOVERY_COPIES


def test_a_backup_of_the_version_before_still_restores(full):
    _, client = full
    old = {
        "version": 1, "exported_at": "2026-09-01T10:00:00+00:00", "settings": {"cycle_len": 28, "period_len": 5, "blocked_sites": ["x.com"]},
        "folders": [{"id": 4, "name": "Work", "parent_id": None}],
        "notes": [{"id": 9, "title": "Old", "content": "hello", "folder_id": 4, "pinned": True, "created_at": None, "updated_at": None, "deleted_at": None}],
        "tasks": [{"id": 5, "content": "Old task", "date": "2026-09-02", "start_time": "09:00", "end_time": "10:00", "all_day": False, "priority": "High",
                   "completed": True, "reminders": [10], "recurrence": "monthly", "repeat_day": 31, "subtasks": [], "note_id": None, "description": "", "color": "blue"}],
        "habits": [{"name": "Run", "created_at": "2026-08-01", "days": ["2026-08-02"]}], "cycle_days": [], "focus_days": [{"day": "2026-08-02", "minutes": 25}],
        "something_new": [1],
    }
    blob = backup.encrypt(old, PASSWORD)
    preview = send(client, "preview", blob).get_json()
    assert (preview["version"], preview["ignored"]) == (1, ["something_new"])  # said, not silently dropped
    assert send(client, "restore", blob).status_code == 200
    now = snapshot(client)
    assert [(t["content"], t["completed"], t["recurrence"], t["repeat_day"], t["deadline"]) for t in now["tasks"]] == [("Old task", True, "monthly", 31, None)]
    assert now["projects"] == now["focus_sessions"] == [] and now["focus_days"] == old["focus_days"]
    assert now["settings"]["kairos"]["plan"]["work_start"] == "07:00"  # an old backup knows nothing about these

    newer = send(client, "restore", backup.encrypt({**old, "version": 99}, PASSWORD))
    assert newer.status_code == 400 and "different version" in newer.get_json()["error"]


def test_bad_files_are_refused_before_anything_changes(full):
    _, client = full
    before, blob = snapshot(client), export(client)
    middle = len(blob) // 2
    damaged = blob[:middle] + bytes(b ^ 0xFF for b in blob[middle:middle + 64]) + blob[middle + 64:]
    broken = [backup.encrypt({"version": 2, **part}, PASSWORD) for part in (
        {"tasks": ["x"]}, {"tasks": {"a": 1}}, {"tasks": [{"content": ""}]}, {"settings": ["x"]}, {"focus_sessions": [{}]}, {"notes": [{"content": 5}]},
        {"projects": [{"title": ""}]}, {"cycle_days": [{"day": "2026-01-01", "flow": "lots", "symptoms": []}]})]
    for action in ("preview", "restore"):
        for name, resp in {
            "wrong password": send(client, action, blob, "nope-nope"), "damaged": send(client, action, damaged), "cut short": send(client, action, blob[:middle]),
            "empty": send(client, action, b""), "another file": send(client, action, b"hello" * 2000),
            "no file": client.post(f"/api/backup/{action}", data={"password": PASSWORD}), **{f"content {i}": send(client, action, b) for i, b in enumerate(broken)},
        }.items():
            assert resp.status_code == 400 and resp.get_json()["error"], (action, name, resp.status_code)
    assert snapshot(client) == before


def test_an_interrupted_backup_or_restore_leaves_the_data_alone(full, monkeypatch):
    app, client = full
    before, blob = snapshot(client), export(client)
    folder = Path(app.config["BACKUP_DIR"])

    with monkeypatch.context() as m:  # the disk is full while the recovery point is written
        m.setattr("app.db_crypto.os.replace", lambda *a: (_ for _ in ()).throw(OSError(28, "No space left on device")))
        resp = send(client, "restore", blob)
    assert resp.status_code == 507 and "No space left" in resp.get_json()["error"]
    assert snapshot(client) == before and not list(folder.glob("*.kairos-backup"))

    with monkeypatch.context() as m:  # it stops after the old data was removed
        m.setattr(backup, "refresh_incoming_targets", lambda uid: (_ for _ in ()).throw(RuntimeError("stopped")))
        resp = send(client, "restore", blob)
    assert resp.status_code == 500 and "as it was before" in resp.get_json()["error"]
    assert snapshot(client) == before and len(list(folder.glob("*.kairos-backup"))) == 1


def test_a_backup_reaches_only_its_own_account(full):
    app, client = full
    other = app.test_client()
    signup(other, "someone")
    make(other, "Theirs")
    assert "Theirs" not in {t["content"] for t in backup.decrypt(export(client), PASSWORD)["tasks"]}
    assert send(client, "restore", export(client)).status_code == 200
    assert [t["content"] for t in other.get("/api/tasks").get_json()] == ["Theirs"]
    assert app.test_client().post("/api/backup/preview").status_code in (302, 401)


# --- Upgrading a database made by the version before ---

def test_an_old_database_is_upgraded_with_a_copy_to_go_back_to(tmp_path):
    file = tmp_path / "productivity.db"
    with closing(sqlite3.connect(file)) as old:
        old.executescript((Path(__file__).parent / "schema_v1.sql").read_text(encoding="utf-8"))
        old.executescript("""
            INSERT INTO user (id, username, password) VALUES (1, 'olduser', 'x'), (2, 'other', 'x');
            INSERT INTO folder VALUES (1, 'Work', NULL, 1, '2026-01-01 10:00:00');
            INSERT INTO note VALUES (1, 'Old note', 'see [[Second]]', '2026-01-02 10:00:00', 1, 1, 0, '2026-01-01 10:00:00', '[]', NULL, 1, NULL),
                                    (2, 'Second', 'text', '2026-01-02 10:00:00', 1, NULL, 0, '2026-01-01 10:00:00', '[]', NULL, 1, NULL);
            INSERT INTO task VALUES (1, 'Timed', '2026-01-05', '09:00', '10:00', 0, 'd', 'blue', 'High', 1, '[10]', 'monthly', 31, '[]', NULL, 1),
                                    (2, 'No date', NULL, NULL, NULL, 1, '', 'blue', 'Low', 0, '[]', '', NULL, '[]', NULL, 1),
                                    (3, 'Not mine', '2026-01-05', NULL, NULL, 1, '', 'blue', 'Low', 0, '[]', '', NULL, '[]', NULL, 2);
            INSERT INTO habit VALUES (1, 1, 'Run', '2026-01-01');
            INSERT INTO habit_log VALUES (1, 1, '2026-01-02');
            INSERT INTO focus_day VALUES (1, 1, '2026-01-02', 50);""")

    def start(path):
        return create_app({"TESTING": True, "WTF_CSRF_ENABLED": False, "RATELIMIT_ENABLED": False, "SQLALCHEMY_DATABASE_URI": f"sqlite:///{path}",
                           "DB_KEY_FILE": str(tmp_path / ".db.key.dpapi"), "BACKUP_DIR": tmp_path / "copies"})

    def check(app):
        with app.app_context():
            assert {t.content: (t.completed, t.start_time, t.recurrence, t.repeat_day, t.kind, t.deadline, t.user_id) for t in Task.query} == {
                "Timed": (True, "09:00", "monthly", 31, "task", None, 1), "No date": (False, None, "", None, "task", None, 1),
                "Not mine": (False, None, "", None, "task", None, 2)}
            assert Project.query.count() == FocusSession.query.count() == 0
            assert db.session.execute(db.text("PRAGMA integrity_check")).scalar() == "ok"
            assert not db.session.execute(db.text("PRAGMA foreign_key_check")).fetchall()
        client = app.test_client()
        login_as(app, client, 1)
        assert {n["title"] for n in client.get("/api/notes").get_json()} == {"Old note", "Second"}
        assert client.get("/api/habits").get_json()[0]["name"] == "Run"
        assert client.get("/api/dashboard?now=2026-01-05T09:00").status_code == 200
        assert client.patch("/api/tasks/2", json={"deadline": "2026-02-01"}).get_json()["deadline"] == "2026-02-01"
        client.patch("/api/tasks/2", json={"deadline": None})
        with app.app_context():
            db.engine.dispose()

    check(start(file))
    [copy] = tmp_path.glob("productivity.db.before-upgrade-*.bak")
    assert not is_plaintext_sqlite(file) and not is_plaintext_sqlite(copy)
    made = copy.stat().st_mtime_ns
    check(start(file))  # the second start changes nothing and copies nothing
    assert [p.stat().st_mtime_ns for p in tmp_path.glob("productivity.db.before-upgrade-*.bak")] == [made]
    back = tmp_path / "back.db"
    copy.replace(back)
    check(start(back))  # going back: the copy is a complete database


def test_only_this_computer_is_served():
    client = make_app().test_client()
    assert client.get("/login").status_code == 200
    assert client.get("/login", headers={"Host": "127.0.0.1:5000"}).status_code == 200
    assert client.get("/login", headers={"Host": "evil.example"}).status_code == 400  # a page that points its own name at 127.0.0.1


def test_settings_in_a_backup_are_checked_like_any_other(full):
    _, client = full
    with client.application.app_context():
        data = backup.collect(User.query.one().id)
    data["settings"]["kairos"]["plan"] = {"work_start": "18:00", "work_end": "09:00"}
    assert send(client, "restore", backup.encrypt(json.loads(json.dumps(data)), PASSWORD)).status_code == 400


def test_a_double_click_counts_once(tmp_path):
    """The same change sent twice at the same moment, as on a busy computer: no error, and nothing is there twice."""
    app = create_app({"TESTING": True, "WTF_CSRF_ENABLED": False, "RATELIMIT_ENABLED": False, "BACKUP_DIR": tmp_path / "copies",
                      "SQLALCHEMY_DATABASE_URI": f"sqlite:///{tmp_path / 'x.db'}", "DB_KEY_FILE": str(tmp_path / ".db.key.dpapi")})
    windows = [app.test_client(), app.test_client()]
    signup(windows[0])
    login_as(app, windows[1], 1)

    def twice(method, path, body):
        together = threading.Barrier(2)

        def press(window):
            together.wait()
            return window.open(path, method=method, json=body).status_code

        with ThreadPoolExecutor(2) as pool:
            return max(pool.map(press, windows))

    [habit] = windows[0].post("/api/habits", json={"name": "Read"}).get_json()
    for n in range(1, 10):
        assert twice("PUT", f"/api/habits/{habit['id']}/days/2026-12-0{n}?today={MON}", {"done": True}) == 200
        gym = make(windows[0], f"Gym {n}", recurrence="daily")
        assert twice("PATCH", f"/api/tasks/{gym['id']}", {"completed": True}) == 200
        assert twice("POST", "/api/notes/daily", {"date": f"2026-12-0{n}"}) == 201
    assert len(windows[0].get("/api/tasks").get_json()) == 18  # each one and its next day
    assert len([n for n in windows[0].get("/api/notes").get_json() if n["title"].startswith("2026-12-0")]) == 9
    with app.app_context():
        db.engine.dispose()
