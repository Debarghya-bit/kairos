import { setText } from './frame.js';
import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { isMotionEnabled } from './prefs.js';
import { localDateString } from './tasks.js';
import { chartReady } from './vendor-loader.js';

let mainChart = null;
let priorityChart = null;
let hoursChart = null;
let latest = null;
let initialized = false;
let statsRequestSeq = 0;
const animFrames = new Map();

const state = {
  range: '7',
  anchor: localDateString(new Date()),
  priority: 'All',
  chartMode: 'bars',
  goal: Math.max(1, Math.min(15, Number(localStorage.getItem(accountKey('routine.dailyGoal'))) || 3)),
  drillDate: localDateString(new Date()),
};

const targetLinePlugin = {
  id: 'routineTargetLine',
  afterDatasetsDraw(chartInstance, _args, pluginOptions) {
    if (!pluginOptions?.enabled || !pluginOptions?.value) return;
    const yScale = chartInstance.scales?.y;
    const area = chartInstance.chartArea;
    if (!yScale || !area) return;
    const y = yScale.getPixelForValue(pluginOptions.value);
    if (y < area.top || y > area.bottom) return;

    const ctx = chartInstance.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([6, 5]);
    ctx.lineWidth = 1.75;
    ctx.strokeStyle = pluginOptions.color || '#c5480f';
    ctx.moveTo(area.left, y);
    ctx.lineTo(area.right, y);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.fillStyle = pluginOptions.color || '#c5480f';
    ctx.font = '600 11px "DM Sans", system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(`Goal: ${pluginOptions.value}`, area.right - 4, Math.max(area.top + 12, y - 6));
    ctx.restore();
  },
};

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value == null ? '' : String(value);
  // Also escape quotes: callers put the result inside attribute values.
  return span.innerHTML.replace(/"/g, '&quot;');
}

function shiftDate(iso, deltaDays) {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + deltaDays);
  return localDateString(d);
}

function shiftMonth(iso, deltaMonths) {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(1); // Jan 31 + 1 month would land in March
  d.setMonth(d.getMonth() + deltaMonths);
  return localDateString(d);
}

export function cssVars() {
  const style = getComputedStyle(document.documentElement);
  return {
    ink: style.getPropertyValue('--ink').trim(),
    muted: style.getPropertyValue('--muted').trim(),
    line: style.getPropertyValue('--line').trim(),
    surface: style.getPropertyValue('--surface').trim(),
    well: style.getPropertyValue('--well').trim(),
    accent: style.getPropertyValue('--accent').trim(),
    accentText: style.getPropertyValue('--accent-text').trim(),
    success: style.getPropertyValue('--success').trim(),
    danger: style.getPropertyValue('--danger').trim(),
  };
}

function bindControls() {
  if (initialized) return;
  const view = document.querySelector('#view-analytics');
  if (!view) return;
  initialized = true;

  const slider = document.querySelector('#analytics-goal-slider');
  const goalVal = document.querySelector('#analytics-goal-val');
  if (slider) slider.value = String(state.goal);
  if (goalVal) goalVal.textContent = String(state.goal);

  slider?.addEventListener('input', () => {
    state.goal = Math.max(1, Math.min(15, Number(slider.value) || 3));
    localStorage.setItem(accountKey('routine.dailyGoal'), String(state.goal));
    if (goalVal) goalVal.textContent = String(state.goal);
    updateGoalSummary();
    if (mainChart && state.chartMode === 'bars') {
      mainChart.options.plugins.routineTargetLine.value = state.goal;
      mainChart.update('none');
    }
  });

  document.addEventListener('routine:goal-changed', event => {
    const nextGoal = Math.max(1, Math.min(15, Number(event.detail?.goal) || 3));
    state.goal = nextGoal;
    if (slider) slider.value = String(nextGoal);
    if (goalVal) goalVal.textContent = String(nextGoal);
    updateGoalSummary();
    if (mainChart && state.chartMode === 'bars') {
      mainChart.options.plugins.routineTargetLine.value = nextGoal;
      mainChart.update('none');
    }
  });

  view.addEventListener('click', async event => {
    const rangeBtn = event.target.closest('[data-analytics-range]');
    if (rangeBtn) {
      state.range = rangeBtn.dataset.analyticsRange;
      syncToolbarState();
      await showAnalytics(true);
      return;
    }

    const navBtn = event.target.closest('[data-analytics-nav]');
    if (navBtn) {
      const dir = Number(navBtn.dataset.analyticsNav);
      if (dir === 0) {
        state.anchor = localDateString(new Date());
      } else if (state.range === 'month') {
        state.anchor = shiftMonth(state.anchor, dir);
      } else {
        const span = Number(state.range) || 7;
        state.anchor = shiftDate(state.anchor, dir * span);
      }
      await showAnalytics(true);
      return;
    }

    const prioBtn = event.target.closest('[data-analytics-prio]');
    if (prioBtn) {
      state.priority = prioBtn.dataset.analyticsPrio;
      syncToolbarState();
      await showAnalytics(true);
      return;
    }

    const modeBtn = event.target.closest('[data-chart-mode]');
    if (modeBtn) {
      state.chartMode = modeBtn.dataset.chartMode;
      syncToolbarState();
      if (latest) renderMainChart(latest, isMotionEnabled());
      return;
    }

    const hmCell = event.target.closest('[data-hm-date]');
    if (hmCell) {
      await loadDrilldown(hmCell.dataset.hmDate);
      return;
    }

    const toggleDrill = event.target.closest('[data-drill-toggle]');
    if (toggleDrill) {
      const id = toggleDrill.dataset.drillToggle;
      const done = toggleDrill.dataset.done === 'true';
      await api(`/api/tasks/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ completed: !done }),
      });
      await loadDrilldown(state.drillDate);
      await showAnalytics(false);
      document.dispatchEvent(new CustomEvent('routine:drilldown-changed'));
      return;
    }

    if (event.target.closest('#drilldown-open-cal')) {
      document.dispatchEvent(new CustomEvent('routine:open-calendar-date', { detail: { date: state.drillDate } }));
    }
  });

  const heatmap = document.querySelector('#analytics-heatmap');
  const hoverInfo = document.querySelector('#heatmap-hover-info');
  heatmap?.addEventListener('mouseover', event => {
    const cell = event.target.closest('[data-hm-date]');
    if (cell && hoverInfo) {
      hoverInfo.textContent = cell.dataset.hmSummary || '';
    }
  });

  syncToolbarState();
}

function syncToolbarState() {
  document.querySelectorAll('[data-analytics-range]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.analyticsRange === state.range);
  });
  document.querySelectorAll('[data-analytics-prio]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.analyticsPrio === state.priority);
  });
  document.querySelectorAll('[data-chart-mode]').forEach(btn => {
    const active = btn.dataset.chartMode === state.chartMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}

function updateGoalSummary() {
  if (!latest) return;
  const hitDays = (latest.chart?.completed || []).filter(n => n >= state.goal).length;
  const totalDays = (latest.chart?.completed || []).length;
  const el = document.querySelector('#st-goal-days');
  if (el) el.textContent = `${hitDays} / ${totalDays}`;
}

export async function showAnalytics(animate = true) {
  bindControls();
  const seq = ++statsRequestSeq;
  const params = new URLSearchParams({
    date: state.anchor,
    range: state.range,
  });
  if (state.priority !== 'All') {
    params.set('priorities', state.priority);
  }
  let nextData;
  try {
    nextData = await api(`/api/stats?${params.toString()}`);
  } catch {
    return;
  }
  if (seq !== statsRequestSeq) return;
  latest = nextData;
  requestAnimationFrame(() => render(latest, animate));
  loadDrilldown(state.drillDate);
}

export function recolorChart() {
  if (!latest) return;
  const v = cssVars();
  if (mainChart) {
    if (state.chartMode === 'bars') {
      mainChart.data.datasets[0].backgroundColor = v.accent;
      mainChart.data.datasets[1].backgroundColor = v.line;
      mainChart.options.plugins.routineTargetLine.color = v.muted;
    } else if (state.chartMode === 'rate') {
      mainChart.data.datasets[0].borderColor = v.accent;
      mainChart.data.datasets[0].backgroundColor = `${v.accent}26`;
    } else {
      mainChart.data.datasets[0].backgroundColor = v.accent;
    }
    mainChart.options.scales.x.ticks.color = v.muted;
    mainChart.options.scales.y.ticks.color = v.muted;
    mainChart.options.scales.y.grid.color = v.line;
    mainChart.options.plugins.legend.labels.color = v.muted;
    mainChart.update('none');
  }
  if (priorityChart) {
    priorityChart.data.datasets[0].backgroundColor = [v.danger, v.accent, v.success];
    priorityChart.data.datasets[0].borderColor = v.surface;
    priorityChart.update('none');
  }
  if (hoursChart) {
    hoursChart.data.datasets[0].backgroundColor = v.accent;
    hoursChart.options.scales.x.ticks.color = v.muted;
    hoursChart.options.scales.y.ticks.color = v.muted;
    hoursChart.options.scales.y.grid.color = v.line;
    hoursChart.update('none');
  }
}

function render(data, animate) {
  const motion = isMotionEnabled();
  const animated = Boolean(animate && motion);

  const rangeLabel = document.querySelector('#analytics-range-label');
  if (rangeLabel && data.range?.label) rangeLabel.textContent = data.range.label;

  count('#st-total', data.cards.total, animated);
  count('#st-completed', data.cards.completed, animated);
  count('#st-pending', data.cards.pending, animated);
  count('#st-efficiency', data.cards.efficiency, animated, '%');
  sweepEfficiency(data.cards.efficiency, animated);

  const streakEl = document.querySelector('#st-streak');
  const bestEl = document.querySelector('#st-best-streak');
  const hoursEl = document.querySelector('#st-hours');
  const paceEl = document.querySelector('#st-pace');
  if (streakEl) streakEl.textContent = `${data.summary?.streak ?? 0}d`;
  if (bestEl) bestEl.textContent = `Best: ${data.summary?.best_streak ?? 0}d`;
  if (hoursEl) hoursEl.textContent = `${data.summary?.scheduled_hours ?? 0}h`;
  if (paceEl) paceEl.textContent = `${data.summary?.avg_per_day ?? 0}`;
  updateGoalSummary();

  renderHeatmap(data);
  renderPriorityLegend(data);
  renderMainChart(data, animated);
  renderPriorityChart(data, animated);
  renderHoursChart(data, animated);
}

function renderMainChart(data, animated) {
  const ctx = document.querySelector('#analytics-chart');
  if (!ctx || !chartReady(() => renderMainChart(data, animated))) return;
  const v = cssVars();
  if (mainChart) {
    mainChart.destroy();
    mainChart = null;
  }

  let type = 'bar';
  let datasets = [];
  let stacked = true;
  let maxY;

  if (state.chartMode === 'rate') {
    type = 'line';
    stacked = false;
    maxY = 100;
    datasets = [
      {
        label: 'Completion %',
        data: data.chart.rates || [],
        borderColor: v.accent,
        backgroundColor: `${v.accent}26`,
        fill: true,
        tension: 0.32,
        pointRadius: 4,
        pointHoverRadius: 6,
      },
    ];
  } else if (state.chartMode === 'hours') {
    type = 'bar';
    stacked = false;
    datasets = [
      {
        label: 'Scheduled hours',
        data: data.chart.hours || [],
        backgroundColor: v.accent,
        borderRadius: 6,
      },
    ];
  } else {
    type = 'bar';
    stacked = true;
    datasets = [
      {
        label: 'Completed',
        data: data.chart.completed,
        backgroundColor: v.accent,
        borderRadius: 5,
      },
      {
        label: 'Pending',
        data: data.chart.pending,
        backgroundColor: v.line,
        borderRadius: 5,
      },
    ];
  }

  mainChart = new window.Chart(ctx, {
    type,
    data: { labels: data.chart.labels, datasets },
    plugins: [targetLinePlugin],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      onClick: (_evt, elements) => {
        if (!elements?.length) return;
        const idx = elements[0].index;
        const clickedDate = data.chart.dates?.[idx];
        if (clickedDate) loadDrilldown(clickedDate);
      },
      animation: animated
        ? {
            duration: 750,
            easing: 'easeOutCubic',
            delay: context => (context.type === 'data' ? context.dataIndex * 28 : 0),
          }
        : false,
      scales: {
        x: {
          stacked,
          grid: { display: false },
          ticks: { color: v.muted, maxRotation: 0, autoSkip: true },
        },
        y: {
          stacked,
          beginAtZero: true,
          suggestedMax: maxY,
          ticks: { precision: state.chartMode === 'hours' ? 1 : 0, color: v.muted },
          grid: { color: v.line },
        },
      },
      plugins: {
        routineTargetLine: {
          enabled: state.chartMode === 'bars',
          value: state.goal,
          color: v.muted,
        },
        legend: {
          labels: { color: v.muted, usePointStyle: true },
        },
        tooltip: {
          callbacks: {
            afterBody: items => {
              const i = items?.[0]?.dataIndex;
              if (i == null) return '';
              const rate = data.chart.rates?.[i] ?? 0;
              const hrs = data.chart.hours?.[i] ?? 0;
              return [`Completion: ${rate}%`, `Scheduled: ${hrs}h`, 'Click bar to inspect tasks'];
            },
          },
        },
      },
    },
  });
}

function renderPriorityChart(data, animated) {
  const ctx = document.querySelector('#priority-chart');
  if (!ctx || !chartReady(() => renderPriorityChart(data, animated))) return;
  const v = cssVars();
  if (priorityChart) {
    priorityChart.destroy();
    priorityChart = null;
  }
  const p = data.priorities || {};
  const counts = [p.High?.total || 0, p.Medium?.total || 0, p.Low?.total || 0];
  const hasAny = counts.some(c => c > 0);

  priorityChart = new window.Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: hasAny ? ['High', 'Medium', 'Low'] : ['No tasks'],
      datasets: [
        {
          data: hasAny ? counts : [1],
          backgroundColor: hasAny ? [v.danger, v.accent, v.success] : [v.well],
          borderColor: v.surface,
          borderWidth: 3,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '66%',
      animation: animated ? { duration: 600 } : false,
      plugins: {
        legend: { display: false },
      },
    },
  });
}

function renderPriorityLegend(data) {
  const legend = document.querySelector('#priority-legend');
  if (!legend) return;
  const p = data.priorities || {};
  legend.innerHTML = ['High', 'Medium', 'Low']
    .map(name => {
      const item = p[name] || { total: 0, completed: 0 };
      const pct = item.total ? Math.round((item.completed / item.total) * 100) : 0;
      return `
        <li class="prio-legend-row">
          <span class="prio-dot prio-${name.toLowerCase()}"></span>
          <span class="prio-name">${name}</span>
          <span class="prio-stat">${item.completed}/${item.total} (${pct}%)</span>
        </li>`;
    })
    .join('');
}

function renderHoursChart(data, animated) {
  const ctx = document.querySelector('#hours-chart');
  if (!ctx || !chartReady(() => renderHoursChart(data, animated))) return;
  const v = cssVars();
  if (hoursChart) {
    hoursChart.destroy();
    hoursChart = null;
  }
  const ph = data.peak_hours || {};
  hoursChart = new window.Chart(ctx, {
    type: 'bar',
    data: {
      labels: ['Morning', 'Afternoon', 'Evening', 'All-day'],
      datasets: [
        {
          label: 'Tasks',
          data: [ph.Morning || 0, ph.Afternoon || 0, ph.Evening || 0, ph.AllDay || 0],
          backgroundColor: v.accent,
          borderRadius: 6,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: animated ? { duration: 650 } : false,
      scales: {
        x: { grid: { display: false }, ticks: { color: v.muted } },
        y: { beginAtZero: true, ticks: { precision: 0, color: v.muted }, grid: { color: v.line } },
      },
      plugins: { legend: { display: false } },
    },
  });
}

function renderHeatmap(data) {
  const container = document.querySelector('#analytics-heatmap');
  if (!container) return;
  const cells = data.heatmap || [];
  container.innerHTML = cells
    .map(cell => {
      let lv = 0;
      if (cell.completed >= 5) lv = 4;
      else if (cell.completed >= 3) lv = 3;
      else if (cell.completed === 2) lv = 2;
      else if (cell.completed === 1 || cell.total > 0) lv = 1;
      const summary = `${cell.label}: ${cell.completed}/${cell.total} done (${cell.rate}%) · ${cell.hours}h`;
      const selected = cell.date === state.drillDate ? 'is-selected' : '';
      return `<button type="button" class="hm-cell lv-${lv} ${selected}" data-hm-date="${cell.date}" data-hm-summary="${escapeHtml(summary)}" aria-label="${escapeHtml(summary)}"></button>`;
    })
    .join('');
}

async function loadDrilldown(dateStr) {
  state.drillDate = dateStr;
  document.querySelectorAll('.hm-cell[data-hm-date]').forEach(c => {
    c.classList.toggle('is-selected', c.dataset.hmDate === dateStr);
  });

  const titleEl = document.querySelector('#drilldown-date');
  const metaEl = document.querySelector('#drilldown-meta');
  const listEl = document.querySelector('#drilldown-list');
  if (!titleEl || !metaEl || !listEl) return;

  titleEl.textContent = new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'long',
    day: 'numeric',
  }).format(new Date(`${dateStr}T12:00:00`));

  try {
    const tasks = await api(`/api/tasks?date=${dateStr}`);
    const done = tasks.filter(t => t.completed).length;
    metaEl.textContent = tasks.length
      ? `${done} of ${tasks.length} completed`
      : 'No tasks scheduled for this day.';
    listEl.innerHTML =
      tasks
        .map(t => {
          const timeStr = !t.all_day && t.start_time ? `${t.start_time}${t.end_time ? `–${t.end_time}` : ''} · ` : '';
          return `
            <li class="drilldown-item ${t.completed ? 'is-complete' : ''}">
              <button type="button" class="drilldown-toggle" data-drill-toggle="${t.id}" data-done="${t.completed}" aria-label="Toggle ${escapeHtml(t.content)}"></button>
              <span class="drilldown-text">${escapeHtml(timeStr)}${escapeHtml(t.content)}</span>
              <span class="priority priority-${t.priority.toLowerCase()}">${t.priority}</span>
            </li>`;
        })
        .join('') || '<li class="task-empty">Click any day on the chart or heatmap to view tasks.</li>';
  } catch {
    metaEl.textContent = 'Could not load day tasks.';
  }
}

function count(selector, end, animated, suffix = '') {
  const el = document.querySelector(selector);
  if (!el) return;
  const prevId = animFrames.get(selector);
  if (prevId) {
    cancelAnimationFrame(prevId);
    animFrames.delete(selector);
  }
  if (!animated) {
    el.textContent = `${end}${suffix}`;
    return;
  }
  const started = performance.now();
  const duration = 900;
  const step = now => {
    const progress = Math.max(0, Math.min(1, (now - started) / duration));
    const eased = 1 - (1 - progress) ** 3;
    setText(el, `${Number(end * eased).toFixed(suffix ? 1 : 0)}${suffix}`);
    if (progress < 1) animFrames.set(selector, requestAnimationFrame(step));
    else animFrames.delete(selector);
  };
  animFrames.set(selector, requestAnimationFrame(step));
}

function sweepEfficiency(pct, animated) {
  const fill = document.querySelector('#efficiency-fill');
  if (!fill) return;
  const prevId = animFrames.get('#efficiency-fill');
  if (prevId) {
    cancelAnimationFrame(prevId);
    animFrames.delete('#efficiency-fill');
  }
  const target = Math.max(0, Math.min(1, pct / 100));
  if (!animated) {
    fill.style.transform = `scaleX(${target})`;
    return;
  }
  fill.style.transform = 'scaleX(0)';
  const started = performance.now();
  const duration = 900;
  const step = now => {
    const progress = Math.max(0, Math.min(1, (now - started) / duration));
    const eased = 1 - (1 - progress) ** 3;
    fill.style.transform = `scaleX(${target * eased})`;
    if (progress < 1) animFrames.set('#efficiency-fill', requestAnimationFrame(step));
    else animFrames.delete('#efficiency-fill');
  };
  animFrames.set('#efficiency-fill', requestAnimationFrame(step));
}
