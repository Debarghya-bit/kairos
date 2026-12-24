import { api } from './api.js';
import { cssVars } from './analytics.js';
import { isMotionEnabled } from './prefs.js';
import { chartReady } from './vendor-loader.js';

const PHASES = ['menstrual', 'follicular', 'ovulatory', 'luteal'];
const LABEL = { menstrual: 'Menstrual', follicular: 'Follicular', ovulatory: 'Ovulation', luteal: 'Luteal' };
// General patterns many people report; the personal numbers below matter more.
const TIP = {
  menstrual: 'Energy is often lower now. Lighter work, admin and planning fit well.',
  follicular: 'Energy often rises in this phase. A good time to start hard or new work.',
  ovulatory: 'Many people feel most energetic and social now. Put demanding tasks and meetings here.',
  luteal: 'Energy can dip late in this phase. Finishing and tidying up existing work fits well.',
};

/** Home panel and Analytics chart that relate the cycle phase to finished tasks. */
export function initCycleInsights() {
  if (document.querySelector('meta[name="user-gender"]')?.content !== 'female') return;
  let chart = null;
  // What the page says while no period is logged; clearing the log brings it back.
  const phaseHint = document.querySelector('#home-cycle-phase')?.textContent;
  const chartText = document.querySelector('#cycle-chart-sub')?.textContent;

  const load = async () => {
    try {
      return await api('/api/cycle/productivity');
    } catch {
      return null;
    }
  };

  const renderHome = data => {
    const phaseEl = document.querySelector('#home-cycle-phase');
    const tipEl = document.querySelector('#home-cycle-tip');
    if (!phaseEl || !data) return;
    if (!data.phase) {
      phaseEl.textContent = phaseHint;
      tipEl.textContent = '';
      return;
    }
    phaseEl.textContent = `Day ${data.cycle_day} · ${LABEL[data.phase]} phase`;
    const mine = data.phases[data.phase];
    const all = PHASES.map(p => data.phases[p]).filter(p => p.days);
    const avg = all.reduce((sum, p) => sum + p.done, 0) / Math.max(1, all.reduce((sum, p) => sum + p.days, 0));
    let personal = '';
    // Only compare once there is finished work to compare.
    if (mine?.done_per_day != null && all.length >= 2 && all.some(p => p.done)) {
      const diff = mine.done_per_day - avg;
      personal = Math.abs(diff) < 0.2
        ? ' In your history you get about as much done in this phase as usual.'
        : ` In your history you finish ${mine.done_per_day} tasks a day in this phase, ${diff > 0 ? 'more' : 'fewer'} than your ${avg.toFixed(1)} average.`;
    }
    tipEl.textContent = TIP[data.phase] + personal;
  };

  const renderChart = data => {
    const canvas = document.querySelector('#cycle-phase-chart');
    // The chart sits in Analytics; opening that view refreshes and draws it.
    if (!canvas || !data || !document.querySelector('#view-analytics.is-active')) return;
    if (!chartReady(() => renderChart(data))) return;
    const sub = document.querySelector('#cycle-chart-sub');
    if (sub) sub.textContent = data.has_data ? chartText : 'Log your periods in the Cycle tab to compare phases.';
    const v = cssVars();
    chart?.destroy();
    chart = new window.Chart(canvas, {
      data: {
        labels: PHASES.map(p => LABEL[p]),
        datasets: [
          {
            type: 'bar',
            label: 'Tasks done per day',
            data: PHASES.map(p => data.phases[p].done_per_day),
            backgroundColor: v.accent,
            borderRadius: 6,
            yAxisID: 'y',
          },
          {
            type: 'line',
            label: 'Planned tasks finished',
            data: PHASES.map(p => data.phases[p].rate),
            borderColor: v.success,
            backgroundColor: v.success,
            yAxisID: 'rate',
            tension: 0.3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: isMotionEnabled() ? { duration: 500 } : false,
        scales: {
          x: { grid: { display: false }, ticks: { color: v.muted } },
          y: { beginAtZero: true, ticks: { color: v.muted }, grid: { color: v.line } },
          rate: { position: 'right', min: 0, max: 100, grid: { display: false }, ticks: { color: v.muted, callback: x => `${x}%` } },
        },
        plugins: {
          legend: { labels: { color: v.muted } },
          tooltip: {
            callbacks: {
              afterBody: items => {
                const phase = data.phases[PHASES[items[0].dataIndex]];
                return `${phase.days} days logged`;
              },
            },
          },
        },
      },
    });
  };

  const refresh = async view => {
    const data = await load();
    if (view !== 'analytics') renderHome(data);
    if (view !== 'home') renderChart(data);
  };

  document.addEventListener('routine:view-changed', event => {
    const view = event.detail?.view;
    if (view === 'home' || view === 'analytics') refresh(view);
  });
  document.addEventListener('routine:tasks-changed', () => refresh());
  refresh('home');
}
