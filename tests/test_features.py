import io
import shutil
import subprocess
import time
from datetime import date, timedelta
from pathlib import Path

import pytest

from app.cycle import phase_productivity
from app.extensions import db
from app.habits import streaks
from app.models import Task, User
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
    assert client.delete(f"/api/habits/{hid}").get_json() == []


def test_phase_productivity():
    days = {FRI - timedelta(days=30) + timedelta(days=i): {"flow": "medium"} for i in range(5)}
    counts = {FRI - timedelta(days=29): (2, 1)}
    out = phase_productivity(days, counts, FRI, 28)
    assert out["menstrual"]["days"] == 5 and out["menstrual"]["done"] == 1
    assert out["menstrual"]["rate"] == 50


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
    run_node(r"""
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

      const { sectionOf } = await import('./static/js/notes/markdown.js');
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
      near(evaluate('ncr(200,2)', {}), 19900);
      near(evaluate('npr(200,2)', {}), 39800);
      near(evaluate('ncr(5,0)', {}), 1);
      const { deleteLast } = await import('./static/js/calculator.js');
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
      const { lateNewReminders } = await import('./static/js/notifications.js');
      const task = (id, start_time) => ({ id, date: '2026-12-18', start_time, all_day: false, reminders: [0] });
      const now = new Date('2026-12-18T15:00:00').getTime();
      const late = lateNewReminders([task(1, '09:00')], [task(1, '09:00'), task(2, '09:00'), task(3, '15:00')], now);
      if (late.length !== 1 || !late[0].startsWith('2|')) throw new Error(JSON.stringify(late));
    """)
