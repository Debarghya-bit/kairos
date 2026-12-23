"""Which notices are due (static/js/reminders.js) and the figures of a report, run in Node without a page."""
import json

from tests.test_features import client_for, run_node

DATA = r"""
  const { dueNotices, dueReminders, isQuiet, lateNewNotices } = await import('./static/js/reminders.js');
  const settings = { events: true, tasks: true, focus: true, deadlines: true, milestones: true, habits: true, planning: true, overdue: true, review: true,
                     conflicts: true, digest_time: '08:00', review_time: '20:00', deadline_days: 1, priority: 'Low', quiet_start: null, quiet_end: null };
  const day = '2026-12-21';
  const task = (id, over = {}) => ({ id, content: `T${id}`, kind: 'task', date: day, all_day: false, start_time: '15:00', end_time: '16:00', reminders: [30],
                                     priority: 'Medium', completed: false, ...over });
  const data = (over = {}, prefs = {}) => ({ settings: { ...settings, planning: false, overdue: false, review: false, ...prefs }, tasks: [], deadlines: [],
                                             milestones: [], habits: [], overdue: [], focus_minutes: 0, ...over });
  const at = clock => new Date(clock.includes('T') ? clock : `${day}T${clock}`).getTime();
  const got = (d, clock, fired) => dueNotices(d, at(clock), fired).map(n => n.category);
"""


def test_each_notice_comes_once_and_never_for_what_is_done_or_over():
    run_node(DATA + r"""
      const one = data({ tasks: [task(1)] });
      same('too early', got(one, '14:29'), []);
      same('on time', got(one, '14:30'), ['tasks']);
      const fired = {};
      for (const n of dueNotices(one, at('14:30'), fired)) for (const key of n.keys) fired[key] = 1;
      same('not twice, also after a restart', got(one, '14:31', JSON.parse(JSON.stringify(fired))), []);
      same('again when it is moved', got(data({ tasks: [task(1, { start_time: '14:50' })] }), '14:31', fired), ['tasks']);
      same('done', got(data({ tasks: [task(1, { completed: true })] }), '15:10'), []);
      same('event over', got(data({ tasks: [task(1, { kind: 'event' })] }), '16:00'), []);
      same('event running, app opened late', got(data({ tasks: [task(1, { kind: 'event' })] }), '15:10'), ['events']);
      same('stale', got(data({ tasks: [task(1, { date: '2026-12-20', reminders: [30] })] }), '14:30'), []);
      same('focus block', got(data({ tasks: [task(1, { reminders: [] })] }), '15:00'), ['focus']);
      same('focus block over', got(data({ tasks: [task(1, { reminders: [] })] }), '16:00'), []);
      same('switched off', got(data({ tasks: [task(1)] }, { tasks: false, focus: false }), '15:00'), []);
      same('low priority muted', got(data({ tasks: [task(1)] }, { priority: 'High' }), '15:00'), []);
      same('high priority kept', got(data({ tasks: [task(1, { priority: 'High' })] }, { priority: 'High' }), '14:40'), ['tasks']);
      const later = data({ tasks: [task(1), task(2, { start_time: '09:00', end_time: '09:30' }), task(3, { start_time: '14:30', end_time: '15:00' })] });
      same('planning the past does not ring, only what is due now', lateNewNotices(one, later, at('14:00')).map(key => key.split('|')[0]), ['2']);
    """)


def test_days_habits_overviews_and_conflicts():
    run_node(DATA + r"""
      const due = { id: 7, content: 'Report', deadline: '2026-12-22', priority: 'High' };
      const fired = {};
      const take = (d, clock) => { const list = dueNotices(d, at(clock), fired); for (const n of list) for (const k of n.keys) fired[k] = 1; return list.map(n => n.body); };
      same('day before', take(data({ deadlines: [due] }), '08:00'), ['Deadline tomorrow']);
      same('same day silent', take(data({ deadlines: [due] }), '18:00'), []);
      same('on the day', take(data({ deadlines: [due] }), '2026-12-22T08:00'), ['Deadline today']);
      same('past', take(data({ deadlines: [due] }), '2026-12-23T08:00'), []);
      same('milestone', got(data({ milestones: [{ id: 1, title: 'M', due_date: day }] }), '09:00'), ['milestones']);
      same('habit', [got(data({ habits: [{ id: 1, name: 'H', at_time: '07:00', done: false }] }), '07:00'), got(data({ habits: [{ id: 1, name: 'H', at_time: '07:00', done: true }] }), '07:00')], [['habits'], []]);
      const morning = data({ tasks: [task(1, { reminders: [], priority: 'High' }), task(2, { reminders: [], completed: true })], overdue: ['Old'] }, { planning: true, overdue: true, review: true });
      const [digest] = dueNotices(morning, at('08:00'));
      same('overview', [digest.title, digest.body], ['Today: 1 task to do', '1 high priority: T1 · 1 overdue']);
      same('review', dueNotices(morning, at('20:00')).find(n => n.category === 'review').body, '1 of 2 tasks done');
      const clash = data({ tasks: [task(1), task(2, { start_time: '15:30', end_time: '16:30' }), task(3, { start_time: '16:30', end_time: '17:00' })] });
      const found = dueNotices(clash, at('10:00'));
      same('conflict', [found.length, found[0].category, found[0].keys.length], [1, 'conflicts', 1]);
      same('touching is no conflict', got(data({ tasks: [task(1), task(3, { start_time: '16:00', end_time: '17:00' })] }), '10:00'), []);
    """)


def test_quiet_hours_and_clock_changes():
    run_node("process.env.TZ = 'America/New_York';" + DATA + r"""
      const night = { quiet_start: '22:00', quiet_end: '07:00' };
      same('night', ['21:59', '22:00', '03:00', '06:59', '07:00'].map(t => isQuiet(night, at(t))), [false, true, true, true, false]);
      same('by day', ['12:59', '13:00', '14:00'].map(t => isQuiet({ quiet_start: '13:00', quiet_end: '14:00' }, at(t))), [false, true, false]);
      same('off', isQuiet({ quiet_start: null, quiet_end: null }, at('03:00')), false);
      same('waits for the end of quiet hours', got(data({ tasks: [task(1, { date: day, start_time: '06:00', end_time: '09:00', kind: 'event' })] }), '07:00'), ['events']);
      // The clocks go forward on 14 March 2027 and back on 7 November 2027.
      for (const date of ['2027-03-14', '2027-11-07']) {
        const before = date === '2027-03-14' ? '2027-03-13' : '2027-11-06';
        const when = minutes => dueReminders([task(1, { date, start_time: '09:00', end_time: '10:00', reminders: [minutes] })], at(`${date}T09:00`) + 1000, {})[0]?.at;
        same(`a day before ${date}`, dueReminders([task(1, { date, start_time: '09:00', reminders: [1440] })], at(`${before}T09:00`), {})[0]?.at, at(`${before}T09:00`));
        same(`not an hour early ${date}`, dueReminders([task(1, { date, start_time: '09:00', reminders: [1440] })], at(`${before}T08:59`), {}), []);
        same(`half an hour before ${date}`, when(30), at(`${date}T08:30`));
      }
    """)


def test_periods_and_markdown_of_a_report():
    _, client = client_for()
    habit = client.post("/api/habits", json={"name": "a|b"}).get_json()[0]
    assert client.put(f"/api/habits/{habit['id']}/days/2026-12-21", json={"done": True}).status_code == 200
    client.post("/api/tasks", json={"content": "Timed", "date": "2026-12-21", "all_day": False, "start_time": "09:00", "end_time": "10:30"})
    report = client.get("/api/reports?start=2026-12-21&end=2026-12-27&today=2026-12-21").get_json()
    report["insights"] = [{"text": "Fact", "basis": "9 tasks"}]
    run_node("document.addEventListener = () => {}; const report = " + json.dumps(report) + r""";
      const { chartRows, periodOf, reportMarkdown } = await import('./static/js/report.js');
      same('week', periodOf('week', '2026-12-27'), ['2026-12-21', '2026-12-27']);
      same('month', periodOf('month', '2028-02-10'), ['2028-02-01', '2028-02-29']);
      const days = Array.from({ length: 90 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, 5 + i)).toISOString().slice(0, 10), focus_minutes: 1, work_minutes: 2, finished: 1 }));
      const rows = chartRows(days);
      same('weeks keep the total', [rows.length < 20, rows.reduce((n, r) => n + r.focus_minutes, 0)], [true, 90]);
      same('days', chartRows(days.slice(0, 7)).length, 7);
      const text = reportMarkdown(report);
      for (const part of ['a\\|b', '- Fact (9 tasks)', '| Planned task time | 1 h 30 min |', '| Measured focus | 0 min |']) same(part, text.includes(part), true);
    """)
