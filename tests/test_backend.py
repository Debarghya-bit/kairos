import tempfile

from app import create_app
from tests.auth_helpers import login_as


def make_app(csrf_enabled=False):
    return create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": csrf_enabled,
            "SQLALCHEMY_DATABASE_URI": "sqlite:///:memory:",
            "RATELIMIT_ENABLED": False,
            "BACKUP_DIR": tempfile.gettempdir() + "/kairos-test-backups",
        }
    )


def signup(client, username="tester", password="long-enough", confirm="long-enough"):
    return client.post(
        "/signup",
        data={"username": username, "password": password, "confirm_password": confirm, "gender": "male"},
        follow_redirects=False,
    )


def test_signup_validation_and_duplicate():
    app = make_app()
    client = app.test_client()

    # Blank, short username, short password, mismatch -> stay on login (redirect) and not authenticated
    for payload in [
        {},
        {"username": "ab", "password": "long-enough", "confirm_password": "long-enough"},
        {"username": "valid_user", "password": "short", "confirm_password": "short"},
        {"username": "valid_user", "password": "long-enough", "confirm_password": "mismatch"},
    ]:
        resp = client.post("/signup", data=payload)
        assert resp.status_code == 302
        assert client.get("/api/notes").status_code == 302

    # Valid signup
    resp = signup(client)
    assert resp.status_code == 302
    assert client.get("/api/notes").status_code == 200

    # Duplicate username blocked
    client2 = app.test_client()
    signup(client2, username="tester")
    assert client2.get("/api/notes").status_code == 302


def test_login_required_across_all_api_routes():
    app = make_app()
    client = app.test_client()

    for method, path in [
        ("GET", "/api/notes"),
        ("POST", "/api/notes"),
        ("GET", "/api/notes/1"),
        ("PUT", "/api/notes/1"),
        ("DELETE", "/api/notes/1"),
        ("GET", "/api/tasks"),
        ("POST", "/api/tasks"),
        ("PATCH", "/api/tasks/1"),
        ("DELETE", "/api/tasks/1"),
        ("GET", "/api/stats?date=2026-12-02"),
    ]:
        resp = client.open(path, method=method)
        assert resp.status_code == 302, f"Expected auth redirect on {method} {path}"

    assert client.get("/uploads/secret.txt").status_code == 404


def test_csrf_enforced():
    app = make_app(csrf_enabled=True)
    client = app.test_client()

    # POST without CSRF token must fail with 400
    assert client.post("/signup", data={"username": "u1", "password": "long-enough", "confirm_password": "long-enough"}).status_code == 400
    assert client.post("/login", data={"username": "u1", "password": "long-enough"}).status_code == 400


def test_tasks_crud_and_validation():
    app = make_app()
    client = app.test_client()
    signup(client)

    assert client.post("/api/tasks", json={"content": "", "date": "2026-12-02"}).status_code == 400
    assert client.post("/api/tasks", json={"content": "Bad date", "date": "not-a-date"}).status_code == 400
    assert client.post("/api/tasks", json={"content": "Bad prio", "date": "2026-12-02", "priority": "Urgent"}).status_code == 400

    created = client.post("/api/tasks", json={"content": "Write test", "date": "2026-12-02", "priority": "High"})
    assert created.status_code == 201
    task_id = created.get_json()["id"]

    assert client.patch(f"/api/tasks/{task_id}", json={"completed": "yes"}).status_code == 400
    assert client.patch(f"/api/tasks/{task_id}", json={"completed": True}).get_json()["completed"] is True
    assert client.delete(f"/api/tasks/{task_id}").status_code == 204
    assert client.delete(f"/api/tasks/{task_id}").status_code == 404


def test_calendar_timed_events_range_and_reschedule():
    app = make_app()
    client = app.test_client()
    signup(client)

    # Validation errors on bad time, end <= start, and invalid color
    assert client.post("/api/tasks", json={"content": "Bad time", "date": "2026-12-02", "all_day": False, "start_time": "25:00"}).status_code == 400
    assert client.post("/api/tasks", json={"content": "Reversed", "date": "2026-12-02", "all_day": False, "start_time": "14:00", "end_time": "13:00"}).status_code == 400
    assert client.post("/api/tasks", json={"content": "Bad color", "date": "2026-12-02", "color": "neon"}).status_code == 400

    # Create timed event (omitted end_time defaults to +60m)
    ev = client.post(
        "/api/tasks",
        json={
            "content": "Deep work",
            "date": "2026-12-02",
            "all_day": False,
            "start_time": "09:30",
            "color": "blue",
            "description": "Focus block",
            "priority": "High",
        },
    )
    assert ev.status_code == 201
    ev_data = ev.get_json()
    assert ev_data["all_day"] is False
    assert ev_data["start_time"] == "09:30"
    assert ev_data["end_time"] == "10:30"
    assert ev_data["color"] == "blue"
    assert ev_data["description"] == "Focus block"

    # Range query
    client.post("/api/tasks", json={"content": "Later", "date": "2026-12-10"})
    assert client.get("/api/tasks?start=2026-12-01").status_code == 400
    ranged = client.get("/api/tasks?start=2026-12-01&end=2026-12-05").get_json()
    assert len(ranged) == 1
    assert ranged[0]["id"] == ev_data["id"]

    # Drag-reschedule + resize + convert to all_day
    moved = client.patch(
        f"/api/tasks/{ev_data['id']}",
        json={"date": "2026-12-04", "start_time": "11:15", "end_time": "12:45", "all_day": False},
    )
    assert moved.status_code == 200
    assert moved.get_json()["date"] == "2026-12-04"
    assert moved.get_json()["start_time"] == "11:15"
    assert moved.get_json()["end_time"] == "12:45"

    to_all_day = client.patch(f"/api/tasks/{ev_data['id']}", json={"all_day": True, "start_time": None, "end_time": None})
    assert to_all_day.status_code == 200
    assert to_all_day.get_json()["all_day"] is True
    assert to_all_day.get_json()["start_time"] is None


def test_legacy_date_str_column_migrated(tmp_path):
    import sqlite3

    db_file = tmp_path / "legacy.db"
    conn = sqlite3.connect(db_file)
    conn.execute("CREATE TABLE user (id INTEGER PRIMARY KEY, username VARCHAR(32) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL)")
    conn.execute(
        "CREATE TABLE task (id INTEGER PRIMARY KEY, content VARCHAR(200) NOT NULL, date_str VARCHAR(10) NOT NULL, priority VARCHAR(20), completed BOOLEAN, user_id INTEGER NOT NULL)"
    )
    conn.execute("INSERT INTO user (id, username, password) VALUES (1, 'legacy_u', 'hash')")
    conn.execute("INSERT INTO task (id, content, date_str, priority, completed, user_id) VALUES (1, 'Old task', '2026-12-01', 'Medium', 0, 1)")
    conn.commit()
    conn.close()

    app = create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}",
            "RATELIMIT_ENABLED": False,
        }
    )
    client = app.test_client()
    login_as(app, client, 1)

    existing = client.get("/api/tasks?date=2026-12-01").get_json()
    assert len(existing) == 1 and existing[0]["content"] == "Old task"

    created = client.post("/api/tasks", json={"content": "New task", "date": "2026-12-02", "priority": "High"})
    assert created.status_code == 201
    assert created.get_json()["content"] == "New task"


def test_stats_ranges_priorities_streaks_and_hours():
    app = make_app()
    client = app.test_client()
    signup(client)

    client.post(
        "/api/tasks",
        json={"content": "Morning focus", "date": "2026-12-01", "priority": "High", "all_day": False, "start_time": "09:00", "end_time": "11:00"},
    )
    t1 = client.get("/api/tasks?date=2026-12-01").get_json()[0]["id"]
    client.patch(f"/api/tasks/{t1}", json={"completed": True})

    client.post(
        "/api/tasks",
        json={"content": "Afternoon block", "date": "2026-12-02", "priority": "Low", "all_day": False, "start_time": "14:00", "end_time": "15:30"},
    )
    t2 = client.get("/api/tasks?date=2026-12-02").get_json()[0]["id"]
    client.patch(f"/api/tasks/{t2}", json={"completed": True})

    assert client.get("/api/stats?date=2026-12-02&range=99").status_code == 400
    assert client.get("/api/stats?date=2026-12-02&priorities=Bogus").status_code == 400

    res = client.get("/api/stats?date=2026-12-02&range=14").get_json()
    assert len(res["chart"]["dates"]) == 14
    assert res["summary"]["streak"] == 2
    assert res["summary"]["scheduled_hours"] == 3.5
    assert res["peak_hours"]["Morning"] == 1
    assert res["peak_hours"]["Afternoon"] == 1
    assert len(res["heatmap"]) == 84

    high_only = client.get("/api/stats?date=2026-12-02&range=month&priorities=High").get_json()
    assert len(high_only["chart"]["dates"]) == 31
    assert high_only["cards"]["total"] == 1
    assert high_only["summary"]["scheduled_hours"] == 2.0


def test_notes_sanitization_and_stats_date():
    app = make_app()
    client = app.test_client()
    signup(client)

    created = client.post("/api/notes", json={})
    assert created.status_code == 201
    note_id = created.get_json()["id"]

    updated = client.put(
        f"/api/notes/{note_id}",
        json={"title": "Safe", "content": '<p>Hello</p><script>alert("xss")</script>'},
    )
    assert updated.status_code == 200
    # Notes are stored verbatim as Markdown; HTML is escaped at render time
    # (markdown-it with html:false + DOMPurify in static/js/notes/markdown.js).
    assert updated.get_json()["content"] == '<p>Hello</p><script>alert("xss")</script>'

    client.post("/api/tasks", json={"content": "Done", "date": "2026-12-02", "priority": "Medium"})
    client.post("/api/tasks", json={"content": "Todo", "date": "2026-12-02", "priority": "Low"})
    tasks = client.get("/api/tasks?date=2026-12-02").get_json()
    client.patch(f"/api/tasks/{tasks[0]['id']}", json={"completed": True})

    assert client.get("/api/stats?date=bad").status_code == 400
    stats = client.get("/api/stats?date=2026-12-02").get_json()
    assert stats["cards"] == {"total": 2, "completed": 1, "pending": 1, "efficiency": 50.0}


def test_music_feature_removed():
    app = make_app()
    client = app.test_client()
    signup(client)
    assert client.get("/api/music/search?q=lofi").status_code == 404
    assert b'data-modal="music"' not in client.get("/").data


def test_api_not_throttled_by_global_rate_limit():
    """Regression: a global "240 per hour" default used to 429 normal API use."""
    app = create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "SQLALCHEMY_DATABASE_URI": "sqlite:///:memory:",
            "RATELIMIT_ENABLED": True,
        }
    )
    client = app.test_client()
    signup(client)
    statuses = {client.get("/api/tasks?date=2026-12-02").status_code for _ in range(300)}
    assert statuses == {200}


def test_too_many_sign_ups_lead_back_to_the_form():
    """The app's window has no Back button, so a bare "Too Many Requests" page would be a dead end."""
    app = create_app({
        "TESTING": True, "WTF_CSRF_ENABLED": False, "SQLALCHEMY_DATABASE_URI": "sqlite:///:memory:", "RATELIMIT_ENABLED": True,
    })
    client = app.test_client()
    answers = [client.post("/signup", data={"username": "x"}) for _ in range(6)]
    assert [(a.status_code, a.location) for a in answers] == [(302, "/login?mode=signup")] * 6
    assert b"Too many attempts" in client.get("/login?mode=signup").data


def test_malformed_json_bodies_are_rejected_not_crashing():
    app = make_app()
    client = app.test_client()
    signup(client)

    # Non-object JSON bodies are treated as empty instead of raising a 500.
    assert client.post("/api/tasks", json=["x"]).status_code == 400
    assert client.post("/api/folders", json=[1]).status_code == 201
    assert client.post("/api/notes/daily", json="2026-01-01").status_code == 201
    # Wrong-typed fields get a validation error or are coerced.
    base = {"content": "Task", "date": "2026-12-02"}
    assert client.post("/api/tasks", json={**base, "priority": ["High"]}).status_code == 400
    assert client.post("/api/tasks", json={**base, "color": {"a": 1}}).status_code == 400
    assert client.post("/api/notes", json={"title": 42}).get_json()["title"] == "42"
    assert client.post("/api/folders", json={"name": 7}).get_json()["name"] == "7"
    assert client.post("/api/notes/daily", json={"date": 5}).status_code == 400


def test_null_fields_never_stored_as_text_or_clear_task_date():
    app = make_app()
    client = app.test_client()
    signup(client)

    task = client.post("/api/tasks", json={"content": "Keep me", "date": "2026-12-02"}).get_json()
    # A PATCH must not move the task off every calendar or rename it to "None".
    assert client.patch(f"/api/tasks/{task['id']}", json={"date": None}).status_code == 400
    assert client.patch(f"/api/tasks/{task['id']}", json={"date": ""}).status_code == 400
    assert client.patch(f"/api/tasks/{task['id']}", json={"content": None}).status_code == 400
    assert client.patch(f"/api/tasks/{task['id']}", json={"content": 5}).status_code == 400
    assert client.patch(f"/api/tasks/{task['id']}", json={"description": {"x": 1}}).status_code == 400
    kept = client.get("/api/tasks?date=2026-12-02").get_json()[0]
    assert kept["content"] == "Keep me" and kept["date"] == "2026-12-02"
    assert client.patch(f"/api/tasks/{task['id']}", json={"description": None}).get_json()["description"] == ""

    note = client.post("/api/notes", json={"title": None, "content": None}).get_json()
    assert note["title"] == "Untitled note" and note["content"] == ""
    patched = client.patch(f"/api/notes/{note['id']}", json={"content": None}).get_json()
    assert patched["content"] == ""
    assert client.post(f"/api/notes/{note['id']}/link-mention", json={"source_id": {"a": 1}}).status_code == 404
