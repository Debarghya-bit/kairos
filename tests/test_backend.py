from unittest.mock import patch

from app import create_app
from tests.auth_helpers import login_as


def make_app(csrf_enabled=False):
    return create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": csrf_enabled,
            "SQLALCHEMY_DATABASE_URI": "sqlite:///:memory:",
            "RATELIMIT_ENABLED": False,
        }
    )


def signup(client, username="tester", password="long-enough", confirm="long-enough"):
    return client.post(
        "/signup",
        data={"username": username, "password": password, "confirm_password": confirm},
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
        ("GET", "/api/music/search?q=lofi"),
        ("GET", "/api/music/suggest?q=lofi"),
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


def test_music_search_mocked_and_errors():
    app = make_app()
    client = app.test_client()
    signup(client)

    assert client.get("/api/music/search?q=").status_code == 400

    fake_items = [
        {
            "videoId": "abc123",
            "title": "Tum Hi Ho",
            "artists": [{"name": "Arijit Singh"}],
            "album": {"name": "Aashiqui 2"},
            "duration": "4:22",
            "duration_seconds": 262,
            "thumbnails": [{"url": "https://lh3.googleusercontent.com/art=w60-h60-l90-rj"}],
        },
        {"title": "Missing videoId"},
    ]

    with patch("app.music._ytmusic") as mock_ytm:
        mock_ytm.return_value.search.return_value = fake_items
        resp = client.get("/api/music/search?q=arijit")
        assert resp.status_code == 200
        results = resp.get_json()["results"]
        assert len(results) == 1
        assert results[0]["id"] == "abc123"
        assert results[0]["thumb"].endswith("=w544-h544-l90-rj")

        mock_ytm.return_value.search.side_effect = RuntimeError("Network down")
        err = client.get("/api/music/search?q=uncached-query")
        assert err.status_code == 503
        assert "error" in err.get_json()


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
