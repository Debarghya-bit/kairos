import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { closeOpenModal, openModal } from './modal.js';
import { notify } from './notifications.js';
import { localDateString } from './tasks.js';
import { chartReady } from './vendor-loader.js';

const PHASES = ['menstrual', 'follicular', 'ovulatory', 'luteal'];
const FLOWS = [['', 'None'], ['spotting', 'Spotting'], ['light', 'Light'], ['medium', 'Medium'], ['heavy', 'Heavy']];
const SYMPTOMS = {
  cramps: 'Cramps', headache: 'Headache', bloating: 'Bloating', tender_breasts: 'Tender breasts', acne: 'Acne',
  fatigue: 'Fatigue', cravings: 'Cravings', mood_swings: 'Mood swings', back_pain: 'Back pain', nausea: 'Nausea',
  insomnia: 'Poor sleep', anxiety: 'Anxiety',
};
const MOODS = [['happy', 'Happy'], ['calm', 'Calm'], ['energetic', 'Energetic'], ['sensitive', 'Sensitive'],
  ['irritable', 'Irritable'], ['sad', 'Sad'], ['anxious', 'Anxious']];

// Sources: Cleveland Clinic & NICHD (phases, normal ranges), Bull et al. 2019 npj Digital
// Medicine (612k cycles: luteal phase ~12–14 days, follicular phase varies most),
// Wilcox et al. 1995 NEJM (6-day fertile window), FIGO 2018 (normal ranges).
const PHASE_INFO = {
  menstrual: {
    name: 'Menstrual',
    what: 'The uterine lining sheds. Estrogen and progesterone are at their lowest, and FSH starts to rise to prepare the next egg.',
    feel: 'Cramps, lower back pain, tiredness, headaches; some people feel relief as PMS fades.',
    tips: 'Heat and gentle movement ease cramps. Eat iron-rich foods and drink water. Plan lighter days and leave room for rest.',
  },
  follicular: {
    name: 'Follicular',
    what: 'Follicles in the ovary grow and rising estrogen rebuilds the lining. This is the part of the cycle that varies most in length.',
    feel: 'Energy, mood and focus usually climb day by day.',
    tips: 'A good window to start projects, learn something new and schedule harder workouts.',
  },
  ovulatory: {
    name: 'Ovulatory',
    what: 'Estrogen peaks and an LH surge releases an egg about 24–36 hours later. The egg lives 12–24 hours; sperm up to 5 days, so the fertile window is about 6 days ending on ovulation day.',
    feel: 'Peak energy and libido, clear stretchy discharge, sometimes a brief one-sided ache (mittelschmerz).',
    tips: 'Good for presentations, meetings and social plans. A calendar estimate alone cannot confirm ovulation.',
  },
  luteal: {
    name: 'Luteal',
    what: 'The empty follicle (corpus luteum) makes progesterone, which thickens the lining. If no pregnancy happens it breaks down, hormones fall and the next period starts. It lasts about 12–14 days.',
    feel: 'Late in this phase: bloating, breast tenderness, cravings, acne, poorer sleep and mood changes (PMS).',
    tips: 'Keep meals regular, ease off salt, caffeine and alcohol, protect your sleep, and wrap up tasks rather than start big ones.',
  },
};

const PHASE_COLORS = { menstrual: '#c0392b', follicular: '#b7791f', ovulatory: '#0f8b8d', luteal: '#7b4b94' };
const HORMONE_COLORS = { Estrogen: '#d6336c', Progesterone: '#7b4b94', LH: '#0f8b8d', FSH: '#b7791f' };

let state = null;
let monthCursor = null;
const charts = {};

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value == null ? '' : String(value);
  return span.innerHTML.replace(/"/g, '&quot;');
}

const parse = iso => new Date(`${iso}T12:00:00`);
const addDays = (iso, n) => {
  const d = parse(iso);
  d.setDate(d.getDate() + n);
  return localDateString(d);
};
const fmt = (iso, opts = { month: 'short', day: 'numeric' }) => (iso ? parse(iso).toLocaleDateString(undefined, opts) : '—');
const inRange = (iso, a, b) => iso >= a && iso <= b;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Relative hormone curves (illustrative), stretched to the user's cycle and anchored on ovulation. */
export function hormoneCurves(cycleLen, periodLen, lutealDays = 13) {
  const ov = cycleLen - lutealDays;
  const g = (x, mu, sl, sr = sl) => Math.exp(-((x - mu) ** 2) / (2 * (x < mu ? sl : sr) ** 2));
  const days = Array.from({ length: cycleLen }, (_, i) => i + 1);
  const follicular = Math.max(3, ov - periodLen);
  return {
    days,
    Estrogen: days.map(x => 0.12 + 0.85 * g(x, ov - 1, follicular / 2.2, 1.4) + 0.35 * g(x, ov + 7, 3, 3)),
    Progesterone: days.map(x => (x <= ov ? 0.05 : 0.05 + 0.95 * g(x, ov + 7, 3, 3.5))),
    LH: days.map(x => 0.08 + 0.92 * g(x, ov - 1, 0.9)),
    FSH: days.map(x => 0.15 + 0.25 * g(x, 3, 3) + 0.45 * g(x, ov - 1, 1)),
  };
}

function ringSvg(s) {
  const L = Math.max(s.avg_cycle, s.cycle_day || 0);
  const R = 88;
  const C = 2 * Math.PI * R;
  const arcs = PHASES.map(phase => {
    let [a, b] = s.phase_ranges[phase];
    if (phase === 'luteal') b = L;
    if (b < a) return '';
    const len = ((b - a + 1) / L) * C;
    const off = ((a - 1) / L) * C;
    return `<circle cx="110" cy="110" r="${R}" fill="none" stroke="${PHASE_COLORS[phase]}" stroke-width="16"
      stroke-dasharray="${len - 2} ${C - len + 2}" stroke-dashoffset="${-off}" transform="rotate(-90 110 110)"
      class="${s.phase === phase ? '' : 'is-dim'}"/>`;
  }).join('');
  const angle = ((Math.min(s.cycle_day, L) - 0.5) / L) * 2 * Math.PI - Math.PI / 2;
  const mx = 110 + R * Math.cos(angle);
  const my = 110 + R * Math.sin(angle);
  return `<svg class="cycle-ring" viewBox="0 0 220 220" role="img" aria-label="Cycle day ${s.cycle_day} of about ${s.avg_cycle}, ${PHASE_INFO[s.phase].name} phase">
    <circle cx="110" cy="110" r="${R}" fill="none" stroke="var(--well)" stroke-width="16"/>
    ${arcs}
    <circle cx="${mx}" cy="${my}" r="11" fill="var(--surface)" stroke="var(--ink)" stroke-width="3"/>
  </svg>`;
}

function heroCard(s) {
  let headline;
  if (s.late_by) headline = `Period is ${plural(s.late_by, 'day')} late`;
  else if (s.days_until_next === 0) headline = 'Period expected today';
  else headline = `Period in ${plural(s.days_until_next, 'day')}`;
  const fertile = s.in_fertile_window ? 'You are in your estimated fertile window.' : `Fertile window ${fmt(s.next_fertile[0])} – ${fmt(s.next_fertile[1])}`;
  return `<article class="surface cycle-card cycle-hero">
    <div class="cycle-ring-wrap">
      ${ringSvg(s)}
      <div class="cycle-ring-center">
        <span class="eyebrow">CYCLE DAY</span>
        <strong>${s.cycle_day}</strong>
        <span class="cycle-phase-pill phase-${s.phase}">${PHASE_INFO[s.phase].name}</span>
      </div>
    </div>
    <div class="cycle-hero-text">
      <h3>${headline}</h3>
      <p>Next period around <strong>${fmt(s.next_period, { weekday: 'short', month: 'short', day: 'numeric' })}</strong>
        <span class="cycle-muted">(likely ${fmt(s.next_window[0])} – ${fmt(s.next_window[1])})</span></p>
      <p>${fertile}</p>
      <p>Estimated ovulation <strong>${fmt(s.next_ovulation, { weekday: 'short', month: 'short', day: 'numeric' })}</strong></p>
      ${s.late_by >= 7 ? '<p class="cycle-warn">A period a week or more late can have many causes (stress, illness, travel, pregnancy). Consider a pregnancy test or a clinician if unsure.</p>' : ''}
      <div class="cycle-hero-actions">
        <button type="button" class="keycap primary" data-cycle-action="period-today">Period started today</button>
        <button type="button" class="keycap" data-cycle-action="log-today">Log symptoms</button>
      </div>
    </div>
  </article>`;
}

function statsCard(s) {
  const rows = [
    ['Average cycle', `${s.avg_cycle} days`],
    ['Average period', `${s.avg_period} days`],
    ['Cycle variation', s.variation == null ? '—' : `${s.variation} days`],
    ['Cycles tracked', String(s.cycles_tracked)],
  ];
  return `<article class="surface cycle-card cycle-stats">
    <p class="eyebrow">YOUR NUMBERS</p>
    <dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
    ${s.regularity ? `<p class="cycle-reg reg-${s.regularity}"><strong>${s.regularity[0].toUpperCase()}${s.regularity.slice(1)}.</strong> ${escapeHtml(s.regularity_text)}</p>`
      : `<p class="cycle-muted">${escapeHtml(s.regularity_text)}</p>`}
    ${s.flags.map(f => `<p class="cycle-warn">${escapeHtml(f)} Worth discussing with a clinician.</p>`).join('')}
    <p class="cycle-muted">Typical adult ranges: cycle 24–38 days, period up to 8 days.</p>
  </article>`;
}

function phasesCard(s) {
  return `<article class="surface cycle-card cycle-phases">
    <p class="eyebrow">THE FOUR PHASES</p>
    <div class="cycle-phase-strip" aria-hidden="true">
      ${PHASES.map(p => {
        const [a, b] = s.phase_ranges[p];
        return b >= a ? `<span class="phase-${p}" style="flex:${b - a + 1}"></span>` : '';
      }).join('')}
    </div>
    <div class="cycle-phase-grid">
      ${PHASES.map(p => {
        const [a, b] = s.phase_ranges[p];
        const info = PHASE_INFO[p];
        return `<section class="cycle-phase ${s.phase === p ? 'is-current' : ''}" style="--phase:${PHASE_COLORS[p]}">
          <header><h4>${info.name}</h4><span>${b >= a ? `Days ${a}–${b}` : 'Very short'}</span></header>
          ${s.phase === p ? '<span class="cycle-now">You are here</span>' : ''}
          <p>${info.what}</p>
          <p><strong>Common:</strong> ${info.feel}</p>
          <p><strong>Try:</strong> ${info.tips}</p>
        </section>`;
      }).join('')}
    </div>
  </article>`;
}

function calendarCard(s) {
  const today = s.today;
  const base = monthCursor || today.slice(0, 7);
  const first = parse(`${base}-01`);
  const startOffset = first.getDay();
  const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const predicted = s.predicted || [];
  const cells = [];
  for (let i = 0; i < startOffset; i += 1) cells.push('<span class="cycle-cal-pad"></span>');
  for (let d = 1; d <= daysInMonth; d += 1) {
    const iso = `${base}-${String(d).padStart(2, '0')}`;
    const log = state.days[iso];
    const cls = [];
    if (log?.flow) cls.push(log.flow === 'spotting' ? 'is-spotting' : `is-flow flow-${log.flow}`);
    else if (iso > today && predicted.some(c => c.predicted && inRange(iso, c.start, c.period_end))) cls.push('is-predicted');
    if (predicted.some(c => c.ovulation === iso)) cls.push('is-ovulation');
    else if (!log?.flow && predicted.some(c => inRange(iso, c.fertile_start, c.fertile_end))) cls.push('is-fertile');
    if (iso === today) cls.push('is-today');
    const future = iso > today;
    const dot = log && (log.symptoms?.length || log.mood || log.note) ? '<i class="cycle-cal-dot" aria-hidden="true"></i>' : '';
    cells.push(`<button type="button" class="cycle-cal-day ${cls.join(' ')}" data-cycle-day="${iso}" ${future ? 'disabled' : ''}
      aria-label="${fmt(iso, { weekday: 'long', month: 'long', day: 'numeric' })}${log?.flow ? `, ${log.flow} flow` : ''}">${d}${dot}</button>`);
  }
  const weekdays = Array.from({ length: 7 }, (_, i) => new Date(2026, 1, i + 1).toLocaleDateString(undefined, { weekday: 'narrow' }));
  return `<article class="surface cycle-card cycle-calendar">
    <div class="cycle-card-head">
      <p class="eyebrow">CALENDAR</p>
      <div class="cycle-cal-nav">
        <button type="button" class="icon-button" data-cycle-month="-1" aria-label="Previous month">‹</button>
        <strong>${first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</strong>
        <button type="button" class="icon-button" data-cycle-month="1" aria-label="Next month">›</button>
      </div>
    </div>
    <div class="cycle-cal-grid">
      ${weekdays.map(w => `<span class="cycle-cal-wd">${w}</span>`).join('')}
      ${cells.join('')}
    </div>
    <div class="cycle-legend">
      <span><i class="lg-flow"></i>Period</span><span><i class="lg-predicted"></i>Predicted</span>
      <span><i class="lg-fertile"></i>Fertile</span><span><i class="lg-ovulation"></i>Ovulation</span>
      <span><i class="lg-dot"></i>Notes/symptoms</span>
    </div>
    <p class="cycle-muted">Tap a past day or today to log flow, symptoms and mood.</p>
  </article>`;
}

function chartCard(id, title, sub, extra = '') {
  return `<article class="surface cycle-card cycle-chart-card">
    <p class="eyebrow">${title}</p>
    <p class="cycle-muted">${sub}</p>
    <div class="cycle-chart-box"><canvas id="${id}" aria-label="${title}"></canvas></div>
    ${extra}
  </article>`;
}

function aboutCard() {
  return `<article class="surface cycle-card cycle-about">
    <p class="eyebrow">HOW PREDICTIONS WORK</p>
    <p>Kairos averages your last 6 cycles. Ovulation is placed 13 days before the next period, because the luteal phase is the steadiest part of the cycle (about 12–14 days in a study of 600,000+ cycles), and the fertile window is the 5 days before ovulation plus ovulation day, with a day of buffer.</p>
    <p>These are calendar estimates. Ovulation timing varies even in regular cycles, so do not rely on them for birth control or conception; ovulation tests or basal body temperature are more accurate.</p>
    <p><strong>See a clinician if</strong> your periods come less than 24 or more than 38 days apart, last more than 8 days, vary by more than 20 days, stop for 3 months, are very heavy (soaking a pad or tampon every hour), or pain stops you from daily life.</p>
    <p class="cycle-muted">Your cycle data stays in this app's encrypted local database.</p>
  </article>`;
}

function onboardingCard() {
  const today = localDateString();
  return `<article class="surface cycle-card cycle-onboard">
    <p class="eyebrow">GET STARTED</p>
    <h3>When did your last period start?</h3>
    <p class="cycle-muted">Predictions improve with every period you log. Until then Kairos uses the typical lengths below.</p>
    <form id="cycle-onboard-form" class="cycle-form-grid">
      <label>First day of last period<input type="date" name="start" max="${today}" value="${today}" required></label>
      <label>Period length (days)<input type="number" name="period_len" min="1" max="15" value="5" required></label>
      <label>Cycle length (days)<input type="number" name="cycle_len" min="15" max="90" value="28" required></label>
      <p class="field-error" aria-live="polite"></p>
      <button type="submit" class="keycap primary">Start tracking</button>
    </form>
  </article>`;
}

function destroyCharts() {
  Object.keys(charts).forEach(k => {
    charts[k]?.destroy();
    delete charts[k];
  });
}

const dayMarkerPlugin = {
  id: 'cycleDayMarker',
  afterDatasetsDraw(chart, _args, opts) {
    if (!opts?.index && opts?.index !== 0) return;
    const x = chart.scales.x.getPixelForValue(opts.index);
    const { top, bottom } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = opts.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = opts.color;
    ctx.font = '600 11px "DM Sans", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Today', x, top + 10);
    ctx.restore();
  },
};

const phaseBandsPlugin = {
  id: 'cyclePhaseBands',
  beforeDatasetsDraw(chart, _args, opts) {
    if (!opts?.ranges) return;
    const { top, bottom } = chart.chartArea;
    const x = chart.scales.x;
    const ctx = chart.ctx;
    ctx.save();
    PHASES.forEach(p => {
      const [a, b] = opts.ranges[p];
      if (b < a) return;
      const left = x.getPixelForValue(a - 1) - (x.getPixelForValue(1) - x.getPixelForValue(0)) / 2;
      const right = x.getPixelForValue(b - 1) + (x.getPixelForValue(1) - x.getPixelForValue(0)) / 2;
      ctx.fillStyle = `${PHASE_COLORS[p]}1f`;
      ctx.fillRect(left, top, right - left, bottom - top);
    });
    ctx.restore();
  },
};

const hLinesPlugin = {
  id: 'cycleRangeLines',
  afterDatasetsDraw(chart, _args, opts) {
    if (!opts?.values) return;
    const y = chart.scales.y;
    const { left, right } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = opts.color;
    ctx.fillStyle = opts.color;
    ctx.font = '11px "DM Sans", system-ui, sans-serif';
    opts.values.forEach(v => {
      const py = y.getPixelForValue(v);
      ctx.beginPath();
      ctx.moveTo(left, py);
      ctx.lineTo(right, py);
      ctx.stroke();
      ctx.fillText(`${v}d`, right - 22, py - 4);
    });
    ctx.restore();
  },
};

function renderCharts(s) {
  if (!document.querySelector('#view-cycle.is-active')) return;
  if (!chartReady(() => renderCharts(s))) return;
  const Chart = window.Chart;
  destroyCharts();
  const ink = cssVar('--ink');
  const muted = cssVar('--muted');
  const line = cssVar('--line');
  const motion = document.documentElement.dataset.motion !== 'off';
  const base = {
    responsive: true,
    maintainAspectRatio: false,
    animation: motion ? { duration: 500 } : false,
    plugins: { legend: { labels: { color: ink, boxWidth: 12 } } },
    scales: {
      x: { ticks: { color: muted }, grid: { color: `${line}55` } },
      y: { ticks: { color: muted }, grid: { color: `${line}55` }, beginAtZero: true },
    },
  };

  const L = Math.max(s.avg_cycle, s.cycle_day || 0);
  const curves = hormoneCurves(L, s.avg_period, s.luteal_days);
  const hormoneEl = document.querySelector('#cycle-hormone-chart');
  if (hormoneEl) {
    charts.hormones = new Chart(hormoneEl, {
      type: 'line',
      data: {
        labels: curves.days,
        datasets: Object.keys(HORMONE_COLORS).map(name => ({
          label: name, data: curves[name], borderColor: HORMONE_COLORS[name], backgroundColor: HORMONE_COLORS[name],
          borderWidth: 2.2, pointRadius: 0, tension: 0.35,
        })),
      },
      options: {
        ...base,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { ...base.scales.x, title: { display: true, text: 'Cycle day', color: muted } },
          y: { ...base.scales.y, ticks: { display: false }, title: { display: true, text: 'Relative level', color: muted } },
        },
        plugins: {
          ...base.plugins,
          tooltip: { callbacks: { title: items => `Day ${items[0].label}`, label: item => `${item.dataset.label}: ${Math.round(item.parsed.y * 100)}%` } },
          cycleDayMarker: { index: s.cycle_day ? s.cycle_day - 1 : null, color: ink },
          cyclePhaseBands: { ranges: { ...s.phase_ranges, luteal: [s.phase_ranges.luteal[0], L] } },
        },
      },
      plugins: [dayMarkerPlugin, phaseBandsPlugin],
    });
  }

  const historyEl = document.querySelector('#cycle-history-chart');
  if (historyEl && s.history.length) {
    charts.history = new Chart(historyEl, {
      type: 'bar',
      data: {
        labels: s.history.map(h => fmt(h.start)),
        datasets: [
          { label: 'Cycle length', data: s.history.map(h => h.length), backgroundColor: PHASE_COLORS.luteal, borderRadius: 6 },
          { label: 'Period length', data: s.history.map(h => h.period), backgroundColor: PHASE_COLORS.menstrual, borderRadius: 6 },
        ],
      },
      options: {
        ...base,
        plugins: { ...base.plugins, cycleRangeLines: { values: [24, 38], color: muted } },
        scales: { ...base.scales, y: { ...base.scales.y, suggestedMax: 40, title: { display: true, text: 'Days', color: muted } } },
      },
      plugins: [hLinesPlugin],
    });
  }

  const symptomEl = document.querySelector('#cycle-symptom-chart');
  const stats = Object.entries(s.symptom_stats || {});
  if (symptomEl && stats.length) {
    const total = ([, v]) => PHASES.reduce((sum, p) => sum + v[p], 0);
    stats.sort((a, b) => total(b) - total(a));
    charts.symptoms = new Chart(symptomEl, {
      type: 'bar',
      data: {
        labels: stats.map(([k]) => SYMPTOMS[k] || k),
        datasets: PHASES.map(p => ({ label: PHASE_INFO[p].name, data: stats.map(([, v]) => v[p]), backgroundColor: PHASE_COLORS[p], borderRadius: 4 })),
      },
      options: {
        ...base,
        indexAxis: 'y',
        scales: {
          x: { ...base.scales.x, stacked: true, beginAtZero: true, ticks: { color: muted, precision: 0 }, title: { display: true, text: 'Days logged', color: muted } },
          y: { ...base.scales.y, stacked: true },
        },
      },
    });
  }
}

function render() {
  const root = document.querySelector('#cycle-root');
  if (!root || !state) return;
  destroyCharts();
  const s = state.summary;
  if (!s.has_data) {
    root.innerHTML = onboardingCard() + phasesCard({ ...s, phase: null }) + aboutCard();
    return;
  }
  if (s.stale || !s.cycle_day) {
    root.innerHTML = `<article class="surface cycle-card cycle-onboard"><p class="eyebrow">WELCOME BACK</p>
      <h3>No period logged for over 3 months</h3>
      <p class="cycle-muted">Log your latest period to restart predictions. If periods stopped and you are not pregnant, on hormonal birth control or near menopause, check in with a clinician.</p>
      <button type="button" class="keycap primary" data-cycle-action="log-period">Log period</button></article>`
      + calendarCard(s) + aboutCard();
    return;
  }
  root.innerHTML = [
    heroCard(s),
    statsCard(s),
    chartCard('cycle-hormone-chart', 'HORMONES THROUGH YOUR CYCLE', `Typical relative levels scaled to your ${s.avg_cycle}-day cycle (illustrative, not measured).`),
    calendarCard(s),
    phasesCard(s),
    s.history.length
      ? chartCard('cycle-history-chart', 'CYCLE HISTORY', 'Cycle and period length per cycle. Dashed lines mark the typical 24–38 day range.')
      : '<article class="surface cycle-card"><p class="eyebrow">CYCLE HISTORY</p><p class="cycle-muted">Log your next period to see cycle-length history.</p></article>',
    Object.keys(s.symptom_stats || {}).length
      ? chartCard('cycle-symptom-chart', 'SYMPTOM PATTERNS', 'How often each logged symptom fell in each phase.')
      : '<article class="surface cycle-card"><p class="eyebrow">SYMPTOM PATTERNS</p><p class="cycle-muted">Log symptoms on a few days to see which phase they cluster in.</p></article>',
    aboutCard(),
  ].join('');
  requestAnimationFrame(() => renderCharts(s));
}

async function load() {
  state = await api('/api/cycle');
  render();
  remind();
}

function apply(next) {
  state = next;
  render();
  document.dispatchEvent(new CustomEvent('routine:cycle-changed'));
}

/** Once a day: tell the user about an upcoming or late period. */
function remind() {
  const s = state?.summary;
  const key = accountKey('routine.cycle.notified');
  if (!s?.has_data || s.stale || localStorage.getItem(key) === s.today) return;
  let msg = null;
  if (s.late_by) msg = { title: `Period ${plural(s.late_by, 'day')} late`, body: 'Log it when it starts so predictions stay accurate.' };
  else if (s.days_until_next <= 2) msg = { title: s.days_until_next ? `Period expected in ${plural(s.days_until_next, 'day')}` : 'Period expected today', body: `Around ${fmt(s.next_period, { weekday: 'long', month: 'short', day: 'numeric' })}.` };
  else if (s.next_fertile[0] === s.today) msg = { title: 'Fertile window starts today', body: `Estimated ovulation ${fmt(s.next_ovulation, { weekday: 'long' })}.` };
  localStorage.setItem(key, s.today);
  if (msg) notify({ ...msg, kind: 'cycle', sound: false });
}

function openDayModal(iso) {
  const form = document.querySelector('#cycle-day-form');
  const log = state.days[iso] || { flow: '', symptoms: [], mood: '', note: '' };
  document.querySelector('#cycle-day-title').textContent = fmt(iso, { weekday: 'long', month: 'long', day: 'numeric' });
  form.dataset.day = iso;
  form.innerHTML = `
    <fieldset class="cycle-chips"><legend class="eyebrow">Flow</legend>
      ${FLOWS.map(([v, label]) => `<label class="cycle-chip"><input type="radio" name="flow" value="${v}" ${log.flow === v ? 'checked' : ''}><span>${label}</span></label>`).join('')}
    </fieldset>
    <fieldset class="cycle-chips"><legend class="eyebrow">Symptoms</legend>
      ${Object.entries(SYMPTOMS).map(([v, label]) => `<label class="cycle-chip"><input type="checkbox" name="symptoms" value="${v}" ${log.symptoms?.includes(v) ? 'checked' : ''}><span>${label}</span></label>`).join('')}
    </fieldset>
    <fieldset class="cycle-chips"><legend class="eyebrow">Mood</legend>
      <label class="cycle-chip"><input type="radio" name="mood" value="" ${!log.mood ? 'checked' : ''}><span>—</span></label>
      ${MOODS.map(([v, label]) => `<label class="cycle-chip"><input type="radio" name="mood" value="${v}" ${log.mood === v ? 'checked' : ''}><span>${label}</span></label>`).join('')}
    </fieldset>
    <label class="event-field"><span class="eyebrow">Note</span><textarea name="note" rows="2" maxlength="500">${escapeHtml(log.note)}</textarea></label>
    <p class="field-error" aria-live="polite"></p>
    <div class="event-modal-actions">
      <div class="event-modal-left"><button type="button" class="keycap danger-btn" data-cycle-action="clear-day">Clear day</button></div>
      <div class="event-modal-right"><button type="button" class="keycap" data-action="close-modal">Cancel</button><button type="submit" class="keycap primary">Save</button></div>
    </div>`;
  openModal('cycle-day-modal');
}

function openFormModal(kind) {
  const form = document.querySelector('#cycle-period-form');
  const s = state.summary;
  form.dataset.kind = kind;
  const today = localDateString();
  document.querySelector('#cycle-period-title').textContent = kind === 'settings' ? 'Cycle settings' : 'Log period';
  form.innerHTML = kind === 'settings'
    ? `<p class="cycle-muted">Used until you have logged two periods; after that Kairos uses your real averages.</p>
       <label class="event-field"><span class="eyebrow">Typical cycle length (days)</span><input type="number" name="cycle_len" min="15" max="90" required value="${state.settings.cycle_len || s.avg_cycle}"></label>
       <label class="event-field"><span class="eyebrow">Typical period length (days)</span><input type="number" name="period_len" min="1" max="15" required value="${state.settings.period_len || s.avg_period}"></label>`
    : `<label class="event-field"><span class="eyebrow">First day</span><input type="date" name="start" max="${today}" min="${addDays(today, -730)}" required value="${today}"></label>
       <label class="event-field"><span class="eyebrow">How many days (fill in what has happened so far)</span><input type="number" name="days" min="1" max="15" required value="${s.avg_period}"></label>
       <p class="cycle-muted">Days after today are not filled in; tap them on the calendar as they happen.</p>`;
  form.insertAdjacentHTML('beforeend', `<p class="field-error" aria-live="polite"></p>
    <div class="event-modal-actions"><div></div><div class="event-modal-right">
      <button type="button" class="keycap" data-action="close-modal">Cancel</button>
      <button type="submit" class="keycap primary">Save</button></div></div>`);
  openModal('cycle-period-modal');
}

async function submit(form, fn) {
  const err = form.querySelector('.field-error');
  if (err) err.textContent = '';
  try {
    apply(await fn());
    return true;
  } catch (e) {
    if (err) err.textContent = e.message || 'Could not save.';
    return false;
  }
}

export function initCycle() {
  const view = document.querySelector('#view-cycle');
  if (!view) return;

  view.addEventListener('click', event => {
    const action = event.target.closest('[data-cycle-action]')?.dataset.cycleAction;
    if (!state) return;
    if (action === 'log-today') openDayModal(localDateString());
    else if (action === 'log-period') openFormModal('period');
    else if (action === 'settings') openFormModal('settings');
    else if (action === 'period-today') {
      api('/api/cycle/period', { method: 'POST', body: JSON.stringify({ start: localDateString(), days: 1 }) })
        .then(apply).catch(e => notify({ title: 'Could not log period', body: e.message, kind: 'info', sound: false }));
    }
    const day = event.target.closest('[data-cycle-day]');
    if (day) openDayModal(day.dataset.cycleDay);
    const month = event.target.closest('[data-cycle-month]');
    if (month) {
      const d = parse(`${monthCursor || state.summary.today.slice(0, 7)}-01`);
      d.setMonth(d.getMonth() + Number(month.dataset.cycleMonth));
      monthCursor = localDateString(d).slice(0, 7);
      render();
    }
  });

  view.addEventListener('submit', async event => {
    if (event.target.id !== 'cycle-onboard-form') return;
    event.preventDefault();
    const f = event.target.elements;
    const days = Number(f.period_len.value);
    await submit(event.target, async () => {
      await api('/api/cycle/settings', { method: 'PUT', body: JSON.stringify({ cycle_len: Number(f.cycle_len.value), period_len: days }) });
      return api('/api/cycle/period', { method: 'POST', body: JSON.stringify({ start: f.start.value, days }) });
    });
  });

  document.querySelector('#cycle-day-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const body = { flow: data.get('flow') || '', mood: data.get('mood') || '', symptoms: data.getAll('symptoms'), note: data.get('note') || '' };
    if (await submit(form, () => api(`/api/cycle/day/${form.dataset.day}`, { method: 'PUT', body: JSON.stringify(body) }))) closeOpenModal();
  });
  document.querySelector('#cycle-day-form')?.addEventListener('click', async event => {
    if (!event.target.closest('[data-cycle-action="clear-day"]')) return;
    const form = event.currentTarget;
    if (await submit(form, () => api(`/api/cycle/day/${form.dataset.day}`, { method: 'PUT', body: '{}' }))) closeOpenModal();
  });

  document.querySelector('#cycle-period-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    const f = form.elements;
    const ok = await submit(form, () => (form.dataset.kind === 'settings'
      ? api('/api/cycle/settings', { method: 'PUT', body: JSON.stringify({ cycle_len: Number(f.cycle_len.value), period_len: Number(f.period_len.value) }) })
      : api('/api/cycle/period', { method: 'POST', body: JSON.stringify({ start: f.start.value, days: Number(f.days.value) }) })));
    if (ok) closeOpenModal();
  });

  document.addEventListener('routine:view-changed', event => {
    if (event.detail?.view === 'cycle' && state) render();
  });

  load().catch(() => {
    const root = document.querySelector('#cycle-root');
    if (root) root.innerHTML = '<p class="cycle-warn">Could not load your cycle data. Try reloading.</p>';
  });
}
