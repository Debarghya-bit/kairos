from datetime import date, timedelta

from app import create_app
from app.cycle import find_periods, phase_for, summarize


def make_app():
    return create_app({
        "TESTING": True, "WTF_CSRF_ENABLED": False,
        "SQLALCHEMY_DATABASE_URI": "sqlite:///:memory:", "RATELIMIT_ENABLED": False,
    })


def signup(client, gender="female", username="cyc"):
    return client.post("/signup", data={
        "username": username, "password": "long-enough", "confirm_password": "long-enough", "gender": gender,
    })


def bleed(start, n=5):
    return {start + timedelta(days=i): {"flow": "medium"} for i in range(n)}


def test_find_periods_allows_one_day_gap_and_ignores_spotting():
    d = date(2026, 1, 1)
    runs = find_periods([d, d + timedelta(days=1), d + timedelta(days=3), d + timedelta(days=28)])
    assert runs == [[d, d + timedelta(days=3)], [d + timedelta(days=28), d + timedelta(days=28)]]
    days = {d: {"flow": "spotting"}}
    assert summarize(days, d)["has_data"] is False


def test_phases_for_28_day_cycle():
    # Ovulation on cycle day 15 with a 13-day luteal phase.
    assert [phase_for(x, 28, 5) for x in (1, 5, 6, 13, 14, 15, 16, 17, 28)] == [
        "menstrual", "menstrual", "follicular", "follicular", "ovulatory", "ovulatory", "ovulatory", "luteal", "luteal"]


def test_summary_predicts_from_average_cycle():
    start = date(2026, 1, 1)
    days = {}
    for offset in (0, 30, 60, 90):  # three 30-day cycles
        days.update(bleed(start + timedelta(days=offset)))
    today = start + timedelta(days=95)
    s = summarize(days, today)
    assert s["avg_cycle"] == 30 and s["avg_period"] == 5
    assert s["regularity"] == "regular" and s["variation"] == 0
    assert s["cycle_day"] == 6 and s["phase"] == "follicular"
    assert s["next_period"] == (start + timedelta(days=120)).isoformat()
    # Ovulation 13 days before the next period, fertile window = 5 days before .. 1 day after.
    assert s["next_ovulation"] == (start + timedelta(days=106)).isoformat()
    assert s["next_fertile"] == [(start + timedelta(days=101)).isoformat(), (start + timedelta(days=107)).isoformat()]
    assert len(s["history"]) == 3


def test_summary_late_period_and_irregular_flags():
    start = date(2026, 1, 1)
    days = {}
    for offset in (0, 20, 65):  # 20 and 45 day cycles
        days.update(bleed(start + timedelta(days=offset), 3))
    s = summarize(days, start + timedelta(days=65 + 40))
    assert s["regularity"] == "irregular"
    assert s["avg_cycle"] == 32
    assert s["late_by"] == 8 and s["next_period"] == (start + timedelta(days=105)).isoformat()


def test_summary_falls_back_to_user_settings():
    start = date(2026, 3, 1)
    s = summarize(bleed(start, 4), start + timedelta(days=10), pref_cycle=33, pref_period=4)
    assert s["avg_cycle"] == 33 and s["next_period"] == (start + timedelta(days=33)).isoformat()


def test_signup_requires_gender_and_cycle_is_female_only():
    app = make_app()
    client = app.test_client()
    client.post("/signup", data={"username": "nog", "password": "long-enough", "confirm_password": "long-enough"})
    assert client.get("/api/tasks").status_code == 302  # not signed up
    signup(client, gender="male", username="him")
    assert client.get("/api/cycle").status_code == 403
    assert b'data-view="cycle"' not in client.get("/").data

    her = app.test_client()
    signup(her)
    assert b'data-view="cycle"' in her.get("/").data
    today = date.today()
    resp = her.post("/api/cycle/period", json={"start": (today - timedelta(days=3)).isoformat(), "days": 5})
    state = resp.get_json()
    assert resp.status_code == 200 and state["summary"]["has_data"]
    assert state["summary"]["cycle_day"] == 4
    # future days are not filled in
    assert (today + timedelta(days=1)).isoformat() not in state["days"]
    resp = her.put(f"/api/cycle/day/{today.isoformat()}", json={"flow": "light", "symptoms": ["cramps"], "mood": "calm"})
    assert resp.get_json()["days"][today.isoformat()]["symptoms"] == ["cramps"]
    assert her.put(f"/api/cycle/day/{today.isoformat()}", json={"symptoms": ["bad"]}).status_code == 400
    assert her.put("/api/cycle/settings", json={"cycle_len": 30, "period_len": 5}).status_code == 200
    assert her.put("/api/cycle/settings", json={"cycle_len": 3, "period_len": 5}).status_code == 400
    # clearing a day removes it
    assert today.isoformat() not in her.put(f"/api/cycle/day/{today.isoformat()}", json={}).get_json()["days"]


def test_existing_user_without_gender_is_prompted_and_can_set_it():
    app = make_app()
    client = app.test_client()
    signup(client, gender="male", username="old")
    from app.extensions import db
    from app.models import User
    with app.app_context():
        User.query.filter_by(username="old").first().gender = None
        db.session.commit()
    assert b'id="gender-modal"' in client.get("/").data
    assert client.post("/profile/gender", json={"gender": "robot"}).status_code == 400
    assert client.post("/profile/gender", json={"gender": "female"}).get_json()["gender"] == "female"
    page = client.get("/").data
    assert b'id="gender-modal"' not in page and b'data-view="cycle"' in page


def test_task_reminders_validated_and_returned():
    app = make_app()
    client = app.test_client()
    signup(client, gender="male", username="rem")
    base = {"content": "Call", "date": "2026-12-20", "all_day": False, "start_time": "10:00"}
    task = client.post("/api/tasks", json={**base, "reminders": [30, 10, 10]}).get_json()
    assert task["reminders"] == [10, 30]
    assert client.post("/api/tasks", json={**base, "reminders": [1, 2, 3, 4, 5, 6]}).status_code == 400
    assert client.post("/api/tasks", json={**base, "reminders": [-5]}).status_code == 400
    assert client.post("/api/tasks", json={**base, "reminders": "10"}).status_code == 400
    assert client.post("/api/tasks", json=base).get_json()["reminders"] == []
    patched = client.patch(f"/api/tasks/{task['id']}", json={"reminders": [0]}).get_json()
    assert patched["reminders"] == [0]
    # unrelated edits keep reminders
    assert client.patch(f"/api/tasks/{task['id']}", json={"content": "Call mum"}).get_json()["reminders"] == [0]
