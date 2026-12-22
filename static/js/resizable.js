import { rafThrottle } from './frame.js';
import { isMotionEnabled } from './prefs.js';

const STORAGE_KEY = 'routine.layout.v1';

const BENTO_DEFAULTS = {
  overview: {
    'kpi-today': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'kpi-high': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'kpi-week': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'kpi-streak': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'hero-next': { cols: 7, rows: 2, minCols: 4, maxCols: 12, minRows: 2, maxRows: 4 },
    'hero-capture': { cols: 5, rows: 2, minCols: 4, maxCols: 12, minRows: 2, maxRows: 4 },
    'panel-today': { cols: 7, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'panel-momentum': { cols: 5, rows: 2, minCols: 4, maxCols: 12, minRows: 2, maxRows: 5 },
    'panel-radar': { cols: 7, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'panel-notes': { cols: 5, rows: 2, minCols: 3, maxCols: 12, minRows: 2, maxRows: 5 },
    'panel-tools': { cols: 5, rows: 2, minCols: 3, maxCols: 12, minRows: 1, maxRows: 4 },
    'panel-cycle': { cols: 7, rows: 2, minCols: 4, maxCols: 12, minRows: 1, maxRows: 4 },
  },
  analytics: {
    'stat-total': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'stat-completed': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'stat-pending': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'stat-efficiency': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'insight-streak': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'insight-hours': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'insight-pace': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'insight-goal': { cols: 3, rows: 1, minCols: 2, maxCols: 12, minRows: 1, maxRows: 3 },
    'chart-trend': { cols: 12, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'chart-priority': { cols: 6, rows: 2, minCols: 4, maxCols: 12, minRows: 2, maxRows: 5 },
    'chart-hours': { cols: 6, rows: 2, minCols: 4, maxCols: 12, minRows: 2, maxRows: 5 },
    'card-heatmap': { cols: 6, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'card-drilldown': { cols: 6, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'chart-cycle': { cols: 12, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
  },
  settings: {
    'settings-appearance': { cols: 7, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'settings-preview': { cols: 5, rows: 4, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'settings-motion': { cols: 7, rows: 2, minCols: 4, maxCols: 12, minRows: 2, maxRows: 5 },
    'settings-transparency': { cols: 7, rows: 2, minCols: 4, maxCols: 12, minRows: 1, maxRows: 4 },
    'settings-workspace': { cols: 7, rows: 3, minCols: 4, maxCols: 12, minRows: 2, maxRows: 6 },
    'settings-account': { cols: 5, rows: 1, minCols: 4, maxCols: 12, minRows: 1, maxRows: 3 },
    'settings-password': { cols: 5, rows: 3, minCols: 4, maxCols: 12, minRows: 1, maxRows: 5 },
    'settings-backup': { cols: 7, rows: 2, minCols: 4, maxCols: 12, minRows: 1, maxRows: 4 },
  },
  calculator: {
    'calc-display': { cols: 12, rows: 1, minCols: 4, maxCols: 12, minRows: 1, maxRows: 3 },
    'calc-pad': { cols: 12, rows: 3, minCols: 5, maxCols: 12, minRows: 2, maxRows: 6 },
    'calc-history': { cols: 12, rows: 1, minCols: 4, maxCols: 12, minRows: 1, maxRows: 5 },
  },
};

const WORKSPACE_DEFAULTS = {
  notes: { leftW: 245, rightW: 235, minH: 600, splitRatio: 0.5 },
  calendar: { sidebarW: 268, minH: 620, miniH: 0, filtersH: 0, dayH: 0 },
  modals: {
    calculator: { width: 0, height: 0 },
  },
};

const ALL_CORNERS = [
  ['top-left', 'Drag top-left corner to resize'],
  ['top-right', 'Drag top-right corner to resize'],
  ['bottom-left', 'Drag bottom-left corner to resize'],
  ['bottom-right', 'Drag bottom-right corner to resize'],
];

const ALL_EDGES = [
  ['top', 'Drag top edge to resize height'],
  ['bottom', 'Drag bottom edge to resize height'],
  ['left', 'Drag left edge to resize width'],
  ['right', 'Drag right edge to resize width'],
];

function edgeDirs(edge) {
  const horiz =
    edge === 'right' || edge === 'top-right' || edge === 'bottom-right'
      ? 1
      : edge === 'left' || edge === 'top-left' || edge === 'bottom-left'
        ? -1
        : 0;
  const vert =
    edge === 'bottom' || edge === 'bottom-left' || edge === 'bottom-right'
      ? 1
      : edge === 'top' || edge === 'top-left' || edge === 'top-right'
        ? -1
        : 0;
  return { horiz, vert };
}

function loadStore() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return typeof raw === 'object' && raw !== null ? raw : {};
  } catch {
    return {};
  }
}

function saveStore(store) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota issues
  }
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function ensureHandle(el, edge, title) {
  let h = el.querySelector(`:scope > .android-resize-handle[data-resize-edge="${edge}"]`);
  if (!h) {
    h = document.createElement('div');
    h.className = 'android-resize-handle';
    h.dataset.resizeEdge = edge;
    h.title = title;
    h.setAttribute('aria-hidden', 'true');
    el.appendChild(h);
  }
  return h;
}

function ensureAllHandles(el, edges = ALL_EDGES, corners = ALL_CORNERS) {
  edges.forEach(([edge, title]) => ensureHandle(el, edge, title));
  corners.forEach(([corner, title]) => ensureHandle(el, corner, title));
}

function ensureBadge(el) {
  let badge = el.querySelector(':scope > .android-size-badge');
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'android-size-badge';
    badge.setAttribute('aria-hidden', 'true');
    el.appendChild(badge);
  }
  return badge;
}

function flipReflow(items, mutateFn) {
  if (!isMotionEnabled()) {
    mutateFn();
    return;
  }
  const before = new Map();
  items.forEach(item => {
    before.set(item, item.getBoundingClientRect());
  });
  mutateFn();
  items.forEach(item => {
    if (item.classList.contains('is-resizing-now')) return;
    const prev = before.get(item);
    const next = item.getBoundingClientRect();
    if (!prev || !next.width) return;
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    item.style.transition = 'none';
    item.style.transform = `translate(${dx}px, ${dy}px)`;
    requestAnimationFrame(() => {
      item.style.transition = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
      item.style.transform = '';
      // transitioncancel too: a second reflow mid-animation never sends transitionend,
      // which used to leave the inline transition (and a listener) behind.
      const cleanup = event => {
        if (event && event.propertyName !== 'transform') return;
        item.style.transition = '';
        item.removeEventListener('transitionend', cleanup);
        item.removeEventListener('transitioncancel', cleanup);
      };
      item.addEventListener('transitionend', cleanup);
      item.addEventListener('transitioncancel', cleanup);
    });
  });
}

function syncFolderButtons(folder, active, customized) {
  document.querySelectorAll(`[data-resize-folder="${folder}"]`).forEach(btn => {
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
    const label = btn.querySelector('[data-resize-label]');
    if (label) label.textContent = active ? 'Done' : 'Resize';
  });
  document.querySelectorAll(`[data-resize-reset="${folder}"]`).forEach(btn => {
    btn.hidden = !active && !customized;
  });
  document.querySelectorAll(`[data-resize-folder-root="${folder}"]`).forEach(el => {
    el.dataset.resizeActive = active ? 'true' : 'false';
  });
}

function isBentoCustomized(folder, store) {
  const saved = store[folder];
  if (!saved) return false;
  const defs = BENTO_DEFAULTS[folder];
  return Object.keys(defs).some(id => {
    const s = saved[id];
    const d = defs[id];
    return s && (s.cols !== d.cols || s.rows !== d.rows);
  });
}

function applyBentoLayout(folder, gridEl, store) {
  const defs = BENTO_DEFAULTS[folder];
  if (!gridEl || !defs) return;
  const saved = store[folder] || {};
  const tabs = [...gridEl.querySelectorAll(':scope > [data-resize-tab]')];
  tabs.forEach(tab => {
    const id = tab.dataset.resizeTab;
    const def = defs[id];
    if (!def) return;
    const cur = saved[id] || {};
    const cols = clamp(Number(cur.cols) || def.cols, def.minCols, def.maxCols);
    const rows = clamp(Number(cur.rows) || def.rows, def.minRows, def.maxRows);
    tab.style.gridColumn = `span ${cols}`;
    tab.style.gridRow = `span ${rows}`;
    tab.style.setProperty('--span-md', String(Math.min(6, Math.max(2, Math.round(cols / 2)))));
    ensureAllHandles(tab);
    const badge = ensureBadge(tab);
    badge.textContent = `${cols} × ${rows}`;
  });
}

function bindBentoGrid(folder, gridEl, getStore, persistStore) {
  if (!gridEl || gridEl.dataset.bentoBound === '1') return;
  gridEl.dataset.bentoBound = '1';

  gridEl.addEventListener('pointerdown', event => {
    const handle = event.target.closest('.android-resize-handle');
    if (!handle) return;
    const tab = handle.closest('[data-resize-tab]');
    if (!tab || tab.parentElement !== gridEl) return;

    const edge = handle.dataset.resizeEdge;
    const { horiz, vert } = edgeDirs(edge);
    if (!horiz && !vert) return;

    event.preventDefault();
    event.stopPropagation();

    const defs = BENTO_DEFAULTS[folder];
    const id = tab.dataset.resizeTab;
    const def = defs[id];
    if (!def) return;

    const store = getStore();
    const curSaved = store[folder]?.[id] || {};
    const startCols = clamp(Number(curSaved.cols) || def.cols, def.minCols, def.maxCols);
    const startRows = clamp(Number(curSaved.rows) || def.rows, def.minRows, def.maxRows);

    const gridStyle = getComputedStyle(gridEl);
    const gap = parseFloat(gridStyle.columnGap || gridStyle.gap || '12') || 12;
    const is12To6 = folder === 'overview' || folder === 'analytics' || folder === 'settings';
    const totalCols = gridEl.clientWidth <= 960 && is12To6 ? 6 : 12;
    const colStep = Math.max(28, (gridEl.clientWidth + gap) / totalCols);
    const baseRow =
      folder === 'overview' || folder === 'settings'
        ? 96
        : folder === 'analytics'
          ? 92
          : 78;
    const rowStep = baseRow + gap;

    const startX = event.clientX;
    const startY = event.clientY;
    let activeCols = startCols;
    let activeRows = startRows;

    const allTabs = [...gridEl.querySelectorAll(':scope > [data-resize-tab]')];
    tab.classList.add('is-resizing-now');
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointerId
    }

    const onMove = rafThrottle(moveEvent => {
      const dx = (moveEvent.clientX - startX) * horiz;
      const dy = (moveEvent.clientY - startY) * vert;

      let nextCols = startCols;
      let nextRows = startRows;
      if (horiz !== 0) {
        const stepDelta = totalCols === 6 ? Math.round(dx / colStep) * 2 : Math.round(dx / colStep);
        nextCols = clamp(startCols + stepDelta, def.minCols, def.maxCols);
      }
      if (vert !== 0) {
        nextRows = clamp(startRows + Math.round(dy / rowStep), def.minRows, def.maxRows);
      }

      if (nextCols !== activeCols || nextRows !== activeRows) {
        activeCols = nextCols;
        activeRows = nextRows;
        flipReflow(allTabs, () => {
          tab.style.gridColumn = `span ${activeCols}`;
          tab.style.gridRow = `span ${activeRows}`;
          tab.style.setProperty('--span-md', String(Math.min(6, Math.max(2, Math.round(activeCols / 2)))));
        });
        const badge = tab.querySelector(':scope > .android-size-badge');
        if (badge) badge.textContent = `${activeCols} × ${activeRows}`;
        window.dispatchEvent(new Event('resize'));
      }
    });

    const onEnd = () => {
      onMove.flush();
      tab.classList.remove('is-resizing-now');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);

      const latest = getStore();
      latest[folder] = latest[folder] || {};
      latest[folder][id] = { cols: activeCols, rows: activeRows };
      persistStore(latest);
      const active = document.querySelector(`[data-resize-folder-root="${folder}"]`)?.dataset.resizeActive === 'true';
      syncFolderButtons(folder, active, isBentoCustomized(folder, latest));
      window.dispatchEvent(new Event('resize'));
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  });
}

function setupNotesResizable(getStore, persistStore) {
  const ws = document.querySelector('#notes-workspace');
  if (!ws) return;
  const sidebar = ws.querySelector('#notes-sidebar');
  const center = ws.querySelector('.notes-center');
  const rightPanel = ws.querySelector('#notes-right-panel');
  const sourceWrap = ws.querySelector('.notes-source-wrap');

  const applyNotes = () => {
    const store = getStore();
    const cfg = { ...WORKSPACE_DEFAULTS.notes, ...(store.notes || {}) };
    const leftW = clamp(Number(cfg.leftW) || WORKSPACE_DEFAULTS.notes.leftW, 170, 480);
    const rightW = clamp(Number(cfg.rightW) || WORKSPACE_DEFAULTS.notes.rightW, 170, 480);
    const minH = clamp(Number(cfg.minH) || WORKSPACE_DEFAULTS.notes.minH, 420, 1100);
    const splitRatio = clamp(Number(cfg.splitRatio) || 0.5, 0.24, 0.76);

    ws.style.setProperty('--notes-left-w', `${leftW}px`);
    ws.style.setProperty('--notes-right-w', `${rightW}px`);
    ws.style.setProperty('--notes-min-h', `${minH}px`);
    ws.style.setProperty('--notes-split-left', `${splitRatio.toFixed(3)}fr`);
    ws.style.setProperty('--notes-split-right', `${(1 - splitRatio).toFixed(3)}fr`);

    const wrapRight = ws.clientWidth > 850 && ws.clientWidth - leftW - rightW < 340;
    ws.classList.toggle('is-right-wrapped', wrapRight);

    if (sidebar) {
      ensureAllHandles(sidebar, ALL_EDGES.filter(([e]) => e === 'right' || e === 'bottom' || e === 'top'), ALL_CORNERS);
      ensureBadge(sidebar).textContent = `${Math.round(leftW)}px`;
    }
    if (center) {
      ensureAllHandles(center, ALL_EDGES.filter(([e]) => e === 'top' || e === 'bottom'), ALL_CORNERS);
      ensureBadge(center).textContent = `${Math.round(minH)}px tall`;
    }
    if (rightPanel) {
      ensureAllHandles(rightPanel, ALL_EDGES.filter(([e]) => e === 'left' || e === 'bottom' || e === 'top'), ALL_CORNERS);
      ensureBadge(rightPanel).textContent = `${Math.round(rightW)}px`;
    }
    if (sourceWrap) {
      ensureAllHandles(sourceWrap, ALL_EDGES.filter(([e]) => e === 'right'), ALL_CORNERS);
      ensureBadge(sourceWrap).textContent = `${Math.round(splitRatio * 100)}%`;
    }

    const customized =
      leftW !== WORKSPACE_DEFAULTS.notes.leftW ||
      rightW !== WORKSPACE_DEFAULTS.notes.rightW ||
      minH !== WORKSPACE_DEFAULTS.notes.minH ||
      Math.abs(splitRatio - WORKSPACE_DEFAULTS.notes.splitRatio) > 0.01;
    const active = document.querySelector('[data-resize-folder-root="notes"]')?.dataset.resizeActive === 'true';
    syncFolderButtons('notes', active, customized);
  };

  if (ws.dataset.notesResizeBound !== '1') {
    ws.dataset.notesResizeBound = '1';
    ws.addEventListener('pointerdown', event => {
      const handle = event.target.closest('.android-resize-handle');
      if (!handle) return;
      const tab = handle.closest('[data-resize-tab]');
      if (!tab) return;

      const tabId = tab.dataset.resizeTab;
      const edge = handle.dataset.resizeEdge;
      const { horiz, vert } = edgeDirs(edge);
      if (!horiz && !vert) return;

      event.preventDefault();
      event.stopPropagation();

      const store = getStore();
      const cfg = { ...WORKSPACE_DEFAULTS.notes, ...(store.notes || {}) };
      const startX = event.clientX;
      const startY = event.clientY;
      const startLeft = cfg.leftW;
      const startRight = cfg.rightW;
      const startH = cfg.minH;
      const startSplit = cfg.splitRatio;
      const panesEl = ws.querySelector('.notes-panes');
      const panesW = Math.max(300, panesEl?.clientWidth || 600);

      tab.classList.add('is-resizing-now');
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic events
      }

      const onMove = rafThrottle(moveEvent => {
        const dx = (moveEvent.clientX - startX) * horiz;
        const dy = (moveEvent.clientY - startY) * vert;
        const next = { ...cfg };

        if (tabId === 'notes-sidebar') {
          if (horiz !== 0) next.leftW = clamp(startLeft + dx, 170, 480);
          if (vert !== 0) next.minH = clamp(startH + dy, 420, 1100);
        } else if (tabId === 'notes-right') {
          if (horiz !== 0) next.rightW = clamp(startRight + dx, 170, 480);
          if (vert !== 0) next.minH = clamp(startH + dy, 420, 1100);
        } else if (tabId === 'notes-center') {
          if (vert !== 0) next.minH = clamp(startH + dy, 420, 1100);
          if (horiz !== 0) {
            next.leftW = clamp(startLeft - dx * 0.5, 170, 480);
          }
        } else if (tabId === 'notes-source') {
          if (horiz !== 0) {
            next.splitRatio = clamp(startSplit + dx / panesW, 0.24, 0.76);
          }
          if (vert !== 0) next.minH = clamp(startH + dy, 420, 1100);
        }

        // In memory only while dragging; written to storage once on release.
        getStore().notes = next;
        applyNotes();
      });

      const onEnd = () => {
        onMove.flush();
        persistStore(getStore());
        tab.classList.remove('is-resizing-now');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        window.dispatchEvent(new Event('resize'));
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    });
    window.addEventListener('resize', applyNotes);
  }

  applyNotes();
  return applyNotes;
}

function setupCalendarResizable(getStore, persistStore) {
  const shell = document.querySelector('#gcal-shell');
  if (!shell) return;
  const body = shell.querySelector('.gcal-body');
  const sidebar = shell.querySelector('#gcal-sidebar');
  const main = shell.querySelector('#calendar-grid');
  const miniCard = shell.querySelector('.gcal-mini-card');
  const filterCard = shell.querySelector('.gcal-filter-card');
  const dayPanel = shell.querySelector('.gcal-day-panel');

  const applyCalendar = () => {
    const store = getStore();
    const cfg = { ...WORKSPACE_DEFAULTS.calendar, ...(store.calendar || {}) };
    const sidebarW = clamp(Number(cfg.sidebarW) || WORKSPACE_DEFAULTS.calendar.sidebarW, 200, 520);
    const minH = clamp(Number(cfg.minH) || WORKSPACE_DEFAULTS.calendar.minH, 440, 1100);

    if (body) {
      body.style.setProperty('--cal-sidebar-w', `${sidebarW}px`);
      body.style.setProperty('--cal-min-h', `${minH}px`);
    }
    if (sidebar) {
      ensureAllHandles(sidebar, ALL_EDGES.filter(([e]) => e === 'right' || e === 'bottom' || e === 'top'), ALL_CORNERS);
      ensureBadge(sidebar).textContent = `${Math.round(sidebarW)}px`;
    }
    if (main) {
      ensureAllHandles(main, ALL_EDGES.filter(([e]) => e === 'left' || e === 'bottom' || e === 'top'), ALL_CORNERS);
      ensureBadge(main).textContent = `${Math.round(minH)}px tall`;
    }

    const subCards = [
      [miniCard, 'miniH', 160, 420],
      [filterCard, 'filtersH', 100, 340],
      [dayPanel, 'dayH', 140, 520],
    ];
    subCards.forEach(([el, key, minV, maxV]) => {
      if (!el) return;
      const h = Number(cfg[key]) || 0;
      if (h > 0) {
        const clamped = clamp(h, minV, maxV);
        el.style.minHeight = `${clamped}px`;
        el.style.flex = `0 0 ${clamped}px`;
        ensureBadge(el).textContent = `${Math.round(clamped)}px`;
      } else {
        el.style.minHeight = '';
        el.style.flex = '';
        ensureBadge(el).textContent = 'Auto';
      }
      ensureAllHandles(el, ALL_EDGES.filter(([e]) => e === 'top' || e === 'bottom'), ALL_CORNERS);
    });

    const customized =
      sidebarW !== WORKSPACE_DEFAULTS.calendar.sidebarW ||
      minH !== WORKSPACE_DEFAULTS.calendar.minH ||
      cfg.miniH > 0 ||
      cfg.filtersH > 0 ||
      cfg.dayH > 0;
    const active = document.querySelector('[data-resize-folder-root="calendar"]')?.dataset.resizeActive === 'true';
    syncFolderButtons('calendar', active, customized);
  };

  if (shell.dataset.calResizeBound !== '1') {
    shell.dataset.calResizeBound = '1';
    shell.addEventListener('pointerdown', event => {
      const handle = event.target.closest('.android-resize-handle');
      if (!handle) return;
      const tab = handle.closest('[data-resize-tab]');
      if (!tab) return;

      const tabId = tab.dataset.resizeTab;
      const edge = handle.dataset.resizeEdge;
      const { horiz, vert } = edgeDirs(edge);
      if (!horiz && !vert) return;

      event.preventDefault();
      event.stopPropagation();

      const store = getStore();
      const cfg = { ...WORKSPACE_DEFAULTS.calendar, ...(store.calendar || {}) };
      const startX = event.clientX;
      const startY = event.clientY;
      const startSidebarW = cfg.sidebarW;
      const startH = cfg.minH;
      const startSubH = tab.getBoundingClientRect().height;

      tab.classList.add('is-resizing-now');
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic events
      }

      const onMove = rafThrottle(moveEvent => {
        const dx = (moveEvent.clientX - startX) * horiz;
        const dy = (moveEvent.clientY - startY) * vert;
        const next = { ...cfg };

        if (tabId === 'cal-sidebar') {
          if (horiz !== 0) next.sidebarW = clamp(startSidebarW + dx, 200, 520);
          if (vert !== 0) next.minH = clamp(startH + dy, 440, 1100);
        } else if (tabId === 'cal-main') {
          if (vert !== 0) next.minH = clamp(startH + dy, 440, 1100);
          if (horiz !== 0) next.sidebarW = clamp(startSidebarW - dx, 200, 520);
        } else if (tabId === 'cal-mini') {
          if (vert !== 0) next.miniH = clamp(startSubH + dy, 160, 420);
          if (horiz !== 0) next.sidebarW = clamp(startSidebarW + dx, 200, 520);
        } else if (tabId === 'cal-filters') {
          if (vert !== 0) next.filtersH = clamp(startSubH + dy, 100, 340);
          if (horiz !== 0) next.sidebarW = clamp(startSidebarW + dx, 200, 520);
        } else if (tabId === 'cal-daylist') {
          if (vert !== 0) next.dayH = clamp(startSubH + dy, 140, 520);
          if (horiz !== 0) next.sidebarW = clamp(startSidebarW + dx, 200, 520);
        }

        getStore().calendar = next;
        applyCalendar();
      });

      const onEnd = () => {
        onMove.flush();
        persistStore(getStore());
        tab.classList.remove('is-resizing-now');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        window.dispatchEvent(new Event('resize'));
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    });
  }

  applyCalendar();
  return applyCalendar;
}

function setupModalOuterResize(folder, modalId, getStore, persistStore) {
  const modal = document.getElementById(modalId);
  if (!modal) return () => {};

  const modalEdges = [
    'modal-left',
    'modal-right',
    'modal-top',
    'modal-bottom',
    'modal-top-left',
    'modal-top-right',
    'modal-bottom-left',
    'modal-bottom-right',
  ];

  const applyModalSize = () => {
    const store = getStore();
    const saved = store.modals?.[folder] || {};
    const w = Number(saved.width) || 0;
    const h = Number(saved.height) || 0;
    if (w > 0) {
      modal.style.width = `min(${Math.round(w)}px, calc(100vw - 24px))`;
      modal.classList.add('is-custom-sized');
    } else {
      modal.style.width = '';
    }
    if (h > 0) {
      modal.style.height = `min(${Math.round(h)}px, calc(100dvh - 24px))`;
      modal.classList.add('is-custom-sized');
    } else {
      modal.style.height = '';
    }
    if (!w && !h) modal.classList.remove('is-custom-sized');

    modalEdges.forEach(edge => {
      if (!modal.querySelector(`:scope > .modal-outer-handle[data-resize-edge="${edge}"]`)) {
        const hEl = document.createElement('div');
        hEl.className = 'modal-outer-handle';
        hEl.dataset.resizeEdge = edge;
        hEl.title = 'Drag to resize window';
        hEl.setAttribute('aria-hidden', 'true');
        modal.appendChild(hEl);
      }
    });
  };

  if (modal.dataset.modalOuterBound !== '1') {
    modal.dataset.modalOuterBound = '1';
    modal.addEventListener('pointerdown', event => {
      const handle = event.target.closest('.modal-outer-handle');
      if (!handle || handle.parentElement !== modal) return;

      const rawEdge = handle.dataset.resizeEdge.replace(/^modal-/, '');
      const { horiz, vert } = edgeDirs(rawEdge);
      if (!horiz && !vert) return;

      event.preventDefault();
      event.stopPropagation();

      const rect = modal.getBoundingClientRect();
      const startW = rect.width;
      const startH = rect.height;
      const startX = event.clientX;
      const startY = event.clientY;
      let curW = startW;
      let curH = startH;

      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic events
      }

      const onMove = rafThrottle(moveEvent => {
        const dx = (moveEvent.clientX - startX) * horiz;
        const dy = (moveEvent.clientY - startY) * vert;
        const maxW = Math.max(360, window.innerWidth - 24);
        const maxH = Math.max(320, window.innerHeight - 24);

        if (horiz !== 0) {
          curW = clamp(startW + dx * 2, 340, maxW);
          modal.style.width = `${Math.round(curW)}px`;
        }
        if (vert !== 0) {
          curH = clamp(startH + dy * 2, 320, maxH);
          modal.style.height = `${Math.round(curH)}px`;
        }
        modal.classList.add('is-custom-sized');
      });

      const onEnd = () => {
        onMove.flush();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        const latest = getStore();
        latest.modals = latest.modals || {};
        latest.modals[folder] = {
          width: horiz === 0 ? latest.modals[folder]?.width || 0 : Math.round(curW),
          height: vert === 0 ? latest.modals[folder]?.height || 0 : Math.round(curH),
        };
        persistStore(latest);
        const active = modal.dataset.resizeActive === 'true';
        const customized =
          isBentoCustomized(folder, latest) ||
          Boolean(latest.modals?.[folder]?.width || latest.modals?.[folder]?.height);
        syncFolderButtons(folder, active, customized);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    });
  }

  applyModalSize();
  return applyModalSize;
}

const folderReappliers = {};

export function reapplyFolderResize(folder) {
  folderReappliers[folder]?.();
}

export function initResizableWorkspaces() {
  let store = loadStore();
  const getStore = () => store;
  const persistStore = next => {
    store = next;
    saveStore(store);
  };

  const setupBentoFolder = (folder, gridSelector, modalId = null) => {
    const modalReapply = modalId ? setupModalOuterResize(folder, modalId, getStore, persistStore) : null;
    const apply = () => {
      const grid = document.querySelector(gridSelector);
      if (grid) {
        applyBentoLayout(folder, grid, getStore());
        bindBentoGrid(folder, grid, getStore, persistStore);
      }
      modalReapply?.();
      const active = document.querySelector(`[data-resize-folder-root="${folder}"]`)?.dataset.resizeActive === 'true';
      const customized =
        isBentoCustomized(folder, getStore()) ||
        Boolean(modalId && (getStore().modals?.[folder]?.width || getStore().modals?.[folder]?.height));
      syncFolderButtons(folder, active, customized);
    };
    folderReappliers[folder] = apply;
    apply();
  };

  setupBentoFolder('overview', '#overview-bento-grid');
  setupBentoFolder('analytics', '#analytics-bento-grid');
  setupBentoFolder('settings', '#settings-root .settings-bento');
  setupBentoFolder('calculator', '#calculator-root .calc-bento', 'calculator-modal');

  const applyNotes = setupNotesResizable(getStore, persistStore);
  if (applyNotes) folderReappliers.notes = applyNotes;

  const applyCalendar = setupCalendarResizable(getStore, persistStore);
  if (applyCalendar) folderReappliers.calendar = applyCalendar;

  if (document.documentElement.dataset.resizeEventsBound !== '1') {
    document.documentElement.dataset.resizeEventsBound = '1';
    document.addEventListener('routine:view-changed', event => {
      const view = event.detail?.view;
      const folder = view === 'home' ? 'overview' : view === 'tasks' ? 'calendar' : view;
      if (folderReappliers[folder]) {
        requestAnimationFrame(() => folderReappliers[folder]());
      }
    });
    document.addEventListener('click', event => {
      const toggleBtn = event.target.closest('[data-resize-folder]');
      if (toggleBtn) {
        const folder = toggleBtn.dataset.resizeFolder;
        const root = document.querySelector(`[data-resize-folder-root="${folder}"]`);
        const nextActive = root?.dataset.resizeActive !== 'true';
        if (root) root.dataset.resizeActive = nextActive ? 'true' : 'false';
        folderReappliers[folder]?.();
        return;
      }

      const resetBtn = event.target.closest('[data-resize-reset]');
      if (resetBtn) {
        const folder = resetBtn.dataset.resizeReset;
        const next = { ...getStore() };
        delete next[folder];
        if (next.modals?.[folder]) {
          next.modals = { ...next.modals };
          delete next.modals[folder];
        }
        persistStore(next);
        const gridSelectorMap = {
          overview: '#overview-bento-grid',
          analytics: '#analytics-bento-grid',
          settings: '#settings-root .settings-bento',
          calculator: '#calculator-root .calc-bento',
        };
        const grid = gridSelectorMap[folder] ? document.querySelector(gridSelectorMap[folder]) : null;
        if (grid) {
          const items = [...grid.querySelectorAll(':scope > [data-resize-tab]')];
          flipReflow(items, () => folderReappliers[folder]?.());
        } else {
          folderReappliers[folder]?.();
        }
        const active = document.querySelector(`[data-resize-folder-root="${folder}"]`)?.dataset.resizeActive === 'true';
        syncFolderButtons(folder, active, false);
        window.dispatchEvent(new Event('resize'));
      }
    });
  }
}
