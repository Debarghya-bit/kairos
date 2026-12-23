import { cssVars } from './analytics.js';
import { api, emit } from './api.js';
import { notify } from './notifications.js';
import { isMotionEnabled } from './prefs.js';
import { addDaysToKey, formatDuration, localDateString, parseLocalDate } from './task-format.js';
import { escapeHtml } from './text.js';
import { chartReady } from './vendor-loader.js';

const MAX_BARS = 45; // more days than this are drawn as weeks
const dayName = key => parseLocalDate(key).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const shortDay = key => parseLocalDate(key).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const percent = value => (value === null ? '–' : `${value}%`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** First and last day of the period around `day`. Weeks start on Monday. */
export function periodOf(kind, day) {
  if (kind === 'week') {
    const start = addDaysToKey(day, -((parseLocalDate(day).getDay() + 6) % 7));
    return [start, addDaysToKey(start, 6)];
  }
  if (kind === 'month') {
    const date = parseLocalDate(day);
    return [`${day.slice(0, 8)}01`, localDateString(new Date(date.getFullYear(), date.getMonth() + 1, 0, 12))];
  }
  return [day, day];
}

/** The figures of a report as tables: `[title, note, head, rows]`. The page and the saved note show the same ones. */
export function reportTables(r) {
  const { tasks, time, habits } = r;
  const [met, estimates] = [tasks.deadlines, tasks.estimates];
  const tables = [
    ['Tasks', '', ['', ''], [
      ['Created', tasks.created], ['Planned for this period', tasks.planned], ['Finished in this period', tasks.completed],
      ['Planned ones that are finished', percent(tasks.rate)], ['Overdue', tasks.overdue],
      ['Typical time from adding to finishing', tasks.typical_hours === null ? '–' : `${tasks.typical_hours < 1 ? 'under an hour' : tasks.typical_hours < 48 ? `${tasks.typical_hours} h` : `${Math.round(tasks.typical_hours / 24)} days`} (${plural(tasks.typical_from, 'task')})`],
      ['Deadlines met', met.rate === null ? '–' : `${met.met} of ${met.met + met.missed} (${met.rate}%)${met.unknown ? `, ${met.unknown} without a known finish time` : ''}`],
    ]],
    ['Time', 'Measured time comes from the focus timer. Planned time is what stands in the calendar. They are never added together.', ['', ''], [
      ['Measured focus', formatDuration(time.focus_minutes)],
      ['Focus sessions', time.sessions ? `${time.sessions}: ${time.sessions_completed} completed, ${time.sessions_interrupted} interrupted, ${time.session_average} min on average` : '0'],
      ['Planned task time', formatDuration(time.work_minutes)], ['Planned event time', formatDuration(time.event_minutes)],
      ['Working hours used by task time', time.utilisation === null ? '–' : `${time.utilisation}% of ${formatDuration(time.available_minutes)}`],
      ['Estimated and measured', estimates.tasks ? `${formatDuration(estimates.estimated)} estimated, ${formatDuration(estimates.actual)} measured (${plural(estimates.tasks, 'finished task')})` : 'No finished task has both'],
    ]],
    ['Priorities', '', ['Priority', 'Planned', 'Finished'], Object.entries(tasks.priorities).map(([name, p]) => [name, p.planned, p.completed])],
  ];
  if (time.projects.length) tables.push(['Projects', '', ['Project', 'Measured focus', 'Planned time'], time.projects.map(p => [p.title, formatDuration(p.focus_minutes), formatDuration(p.work_minutes)])]);
  if (time.top_tasks.length) tables.push(['Most focus time', '', ['Task', 'Measured focus'], time.top_tasks.map(t => [t.title, formatDuration(t.minutes)])]);
  if (habits.length) {
    tables.push(['Habits', '', ['Habit', 'Kept', 'Missed', 'Days a week', 'Streak', 'Longest', 'Last 30 days (30 before)'],
      habits.map(h => [h.name, `${h.done} of ${h.possible} (${h.rate}%)`, h.missed, h.per_week, h.streak, h.best, `${h.last_30}${h.previous_30 === null ? '' : ` (${h.previous_30})`}`])]);
  }
  return tables;
}

/** The report as Markdown, for a note. */
export function reportMarkdown(r) {
  const cell = value => String(value).replace(/\|/g, '\\|');
  const line = cells => `| ${cells.map(cell).join(' | ')} |`;
  return [
    `Report for ${r.start} to ${r.end}`,
    ...(r.insights.length ? ['## What stands out', r.insights.map(i => `- ${i.text} (${i.basis})`).join('\n')] : []),
    ...reportTables(r).flatMap(([title, note, head, rows]) => [`## ${title}`, ...(note ? [note] : []), [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n')]),
  ].join('\n\n');
}

/** Days, or whole weeks when there are too many to read. */
export function chartRows(days) {
  if (days.length <= MAX_BARS) return days.map(d => ({ label: shortDay(d.date), ...d }));
  const weeks = new Map();
  for (const d of days) {
    const [start] = periodOf('week', d.date);
    const week = weeks.get(start) || { label: `Week of ${shortDay(start)}`, focus_minutes: 0, work_minutes: 0, finished: 0 };
    for (const key of ['focus_minutes', 'work_minutes', 'finished']) week[key] += d[key];
    weeks.set(start, week);
  }
  return [...weeks.values()];
}

/** Analytics → Report: any period, by project and priority, as text and tables that can be kept as a note. */
export function initReport() {
  const view = document.querySelector('#view-analytics');
  const root = document.querySelector('#report-root');
  if (!root) return;
  const body = root.querySelector('#report-body');
  const $ = name => root.querySelector(`[name="${name}"]`);
  let kind = 'week';
  let anchor = localDateString();
  let report = null;
  let chart = null;
  let seq = 0;

  const drawChart = () => {
    const canvas = body.querySelector('canvas');
    if (!canvas || !chartReady(drawChart)) return;
    const v = cssVars();
    const rows = chartRows(report.days);
    chart?.destroy();
    chart = new window.Chart(canvas, {
      data: {
        labels: rows.map(d => d.label),
        datasets: [
          { type: 'bar', label: 'Measured focus', data: rows.map(d => +(d.focus_minutes / 60).toFixed(2)), backgroundColor: v.accent, borderRadius: 4 },
          { type: 'bar', label: 'Planned task time', data: rows.map(d => +(d.work_minutes / 60).toFixed(2)), backgroundColor: v.line, borderRadius: 4 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false, animation: isMotionEnabled() ? { duration: 400 } : false,
        scales: {
          x: { grid: { display: false }, ticks: { color: v.muted, maxTicksLimit: 12 } },
          y: { beginAtZero: true, ticks: { color: v.muted, callback: value => `${value} h` }, grid: { color: v.line } },
        },
        plugins: {
          legend: { labels: { color: v.ink } },
          tooltip: { callbacks: { label: c => `${c.dataset.label}: ${formatDuration(Math.round(c.parsed.y * 60))}`, afterBody: ([c]) => plural(rows[c.dataIndex].finished, 'task') + ' finished' } },
        },
      },
    });
  };

  const render = () => {
    body.innerHTML = `
      <section class="surface report-card is-wide"><h3>What stands out</h3><ul class="insight-list">${report.insights.map(i => `<li><p>${escapeHtml(i.text)}</p><small>${escapeHtml(i.basis)}</small></li>`).join('')
        || '<li class="overview-empty">Nothing in this period is based on enough data to draw a conclusion.</li>'}</ul></section>
      ${report.days.length > 1 ? '<section class="surface report-card is-wide"><h3>Measured focus and planned time</h3><div class="report-chart"><canvas role="img" aria-label="Measured focus and planned task time per day; the same totals are in the tables"></canvas></div></section>' : ''}
      ${reportTables(report).map(([title, note, head, rows]) => `
        <section class="surface report-card ${head.length > 4 ? 'is-wide' : ''}"><h3>${escapeHtml(title)}</h3>${note ? `<p class="setting-copy">${escapeHtml(note)}</p>` : ''}
          <div class="report-scroll"><table class="report-table">${head[0] ? `<thead><tr>${head.map(h => `<th scope="col">${escapeHtml(h)}</th>`).join('')}</tr></thead>` : ''}
          <tbody>${rows.map(([first, ...rest]) => `<tr><th scope="row">${escapeHtml(String(first))}</th>${rest.map(c => `<td>${escapeHtml(String(c))}</td>`).join('')}</tr>`).join('')}</tbody></table></div></section>`).join('')}`;
    drawChart();
  };

  const isShown = () => view.classList.contains('is-active') && !root.hidden;

  const load = async () => {
    if (!isShown()) return;
    const mine = ++seq;
    const [start, end] = kind === 'custom' ? [$('start').value, $('end').value] : periodOf(kind, anchor);
    [$('start').value, $('end').value] = [start, end];
    root.querySelectorAll('[data-report-period]').forEach(b => {
      b.classList.toggle('is-active', b.dataset.reportPeriod === kind);
      b.setAttribute('aria-pressed', String(b.dataset.reportPeriod === kind));
    });
    root.querySelector('#report-custom').hidden = kind !== 'custom';
    root.querySelector('#report-nav').hidden = kind === 'custom';
    root.querySelector('#report-range').textContent = start && end ? (start === end ? dayName(start) : `${dayName(start)} – ${dayName(end)}`) : '';
    if (!start || !end) return;
    if (!report) body.innerHTML = '<div class="skeleton-lines" aria-label="Loading"><i></i><i></i><i></i></div>';
    try {
      const query = new URLSearchParams({ start, end, today: localDateString(), project: $('project').value, priority: $('priority').value });
      const answer = await api(`/api/reports?${query}`);
      if (mine !== seq) return;
      report = answer;
      render();
    } catch (err) {
      if (mine !== seq) return;
      report = null;
      body.innerHTML = `<p class="event-form-error">${escapeHtml(err.message)}</p>`;
    }
    root.querySelector('[data-report-save]').disabled = !report;
  };

  const loadProjects = async () => {
    const projects = await api('/api/projects').catch(() => []);
    const chosen = $('project').value;
    $('project').innerHTML = `<option value="">All projects</option>${projects.map(p => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join('')}`;
    $('project').value = projects.some(p => String(p.id) === chosen) ? chosen : '';
  };

  view.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { analyticsTab, reportPeriod, reportNav } = button.dataset;
    if (analyticsTab) {
      root.hidden = analyticsTab !== 'report';
      view.querySelectorAll('[data-overview-part]').forEach(el => { el.hidden = analyticsTab === 'report'; });
      view.querySelectorAll('[data-analytics-tab]').forEach(b => {
        b.classList.toggle('is-active', b === button);
        b.setAttribute('aria-pressed', String(b === button));
      });
      if (isShown()) {
        await loadProjects();
        load();
      } else window.dispatchEvent(new Event('resize')); // the charts were hidden
    } else if (reportPeriod) {
      kind = reportPeriod;
      load();
    } else if (reportNav) {
      const [start, end] = periodOf(kind, anchor);
      anchor = reportNav === '0' ? localDateString() : reportNav === '1' ? addDaysToKey(end, 1) : addDaysToKey(start, -1);
      load();
    } else if (button.matches('[data-report-save]')) {
      try {
        const note = await api('/api/notes', { method: 'POST', body: JSON.stringify({ title: `Report ${report.start} to ${report.end}`, content: reportMarkdown(report), project_id: Number($('project').value) || null }) });
        emit('open-note', { id: note.id });
      } catch (err) {
        notify({ title: 'The report was not saved', body: err.message, sound: false });
      }
    }
  });
  root.addEventListener('change', load);
  for (const name of ['tasks-changed', 'focus-changed', 'habits-changed']) document.addEventListener(`routine:${name}`, () => load());
  document.addEventListener('routine:view-changed', event => { if (event.detail.view === 'analytics') load(); });
  document.addEventListener('routine:day-changed', ({ detail }) => { if (anchor === detail.from) anchor = detail.to; }); // main.js loads the page again
}
