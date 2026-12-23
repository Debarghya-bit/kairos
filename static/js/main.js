import { initAccountSettings, syncAccountSettings } from './account-settings.js';
import { applyPrefs, defaults, getPrefs, isMotionEnabled } from './prefs.js';
import { bindPrefs, settingsMarkup, syncSettingsUI, syncWorkspaceSettingsUI } from './settings.js';
import { initModals } from './modal.js';
import { initNotes } from './notes/index.js';
import { initTasks } from './tasks.js';
import { recolorChart, showAnalytics } from './analytics.js';
import { initClock } from './clock.js';
import { initCalculator } from './calculator.js';
import { initBlocker } from './blocker.js';
import { initOverview } from './overview.js';
import { initResizableWorkspaces, reapplyFolderResize } from './resizable.js';
import { initSession } from './session.js';
import { initNotifications } from './notifications.js';
import { initCycle } from './cycle.js';
import { initHabits } from './habits.js';
import { initCycleInsights } from './cycle-insights.js';
import { initBackup, syncAutoBackup } from './backup.js';
import { initCalendarFile } from './calendar-file.js';
import { initDesktopOptions, syncDesktopOptions } from './desktop-options.js';
import { initOverdue } from './overdue.js';
import { initPlanner } from './planner.js';
import { initProjects } from './projects.js';
import { initReport } from './report.js';
import { localDateString } from './task-format.js';
import { initSidebarAnimations, initSidebarGlass } from './sprite-anim.js';

const VIEWS = new Set(['home', 'notes', 'tasks', 'projects', 'habits', 'analytics', 'cycle', 'settings']);

applyPrefs(getPrefs(), false);
initModals();
initNotes();
initTasks();
initClock();
initCalculator();
initBlocker();
initNotifications();
initCycle();
initHabits();
initCycleInsights();
initBackup();
initCalendarFile();
initDesktopOptions();
initOverdue();
initPlanner();
initProjects();
initAccountSettings();
initReport();
initSidebarAnimations(document.getElementById('app-sidebar'));
initSidebarGlass(document.getElementById('app-sidebar'));

const username = document.querySelector('.user-name')?.textContent?.trim()
  || document.querySelector('.user-menu span')?.textContent?.trim()
  || '';

function initSidebar() {
  const sidebar = document.querySelector('#app-sidebar');
  const modeBtn = document.querySelector('#sidebar-mode-btn');
  const menu = document.querySelector('#sidebar-mode-menu');
  const page = document.querySelector('.main-content');
  if (!sidebar || !modeBtn || !menu) return;

  const STORAGE_KEY = 'routine.sidebarMode';
  const MODE_LABELS = {
    expanded: 'Expanded',
    collapsed: 'Collapsed',
    hover: 'Expand when hovered',
  };
  const VALID_MODES = new Set(Object.keys(MODE_LABELS));
  const stored = localStorage.getItem(STORAGE_KEY);
  let mode = VALID_MODES.has(stored) ? stored : 'expanded';
  let isHovered = false;
  let isMenuOpen = false;
  let isKeyboardFocus = false;
  let usedKeyboard = false;

  const options = [...menu.querySelectorAll('[data-sidebar-mode-option]')];

  const syncSidebarState = () => {
    const expanded = mode === 'expanded' || (mode === 'hover' && (isHovered || isMenuOpen || isKeyboardFocus));
    const root = document.documentElement;
    const pageLeft = page.getBoundingClientRect().left;
    root.dataset.sidebarMode = mode;
    root.dataset.sidebarExpanded = expanded ? 'true' : 'false';
    // Pinning or unpinning lays the page out once at its new width; it then slides there
    // in step with the sidebar (same time and easing as layout.css).
    const shift = pageLeft - page.getBoundingClientRect().left;
    if (shift && isMotionEnabled()) {
      page.animate([{ transform: `translateX(${shift}px)` }, { transform: 'none' }], {
        duration: 220,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
    modeBtn.title = `Sidebar mode: ${MODE_LABELS[mode]}`;
    options.forEach(opt => {
      const active = opt.dataset.sidebarModeOption === mode;
      opt.classList.toggle('is-active', active);
      opt.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  };

  const positionMenu = () => {
    if (menu.hidden) return;
    const rect = modeBtn.getBoundingClientRect();
    const sidebarRect = sidebar.getBoundingClientRect();
    const expanded = document.documentElement.dataset.sidebarExpanded !== 'false';
    const menuWidth = menu.offsetWidth || 228;
    const menuHeight = menu.offsetHeight || 180;
    let left = expanded ? rect.left : sidebarRect.right + 10;
    let top = expanded ? rect.bottom + 8 : rect.top;
    left = Math.max(12, Math.min(window.innerWidth - menuWidth - 12, left));
    top = Math.max(12, Math.min(window.innerHeight - menuHeight - 12, top));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  };

  const closeMenu = (restoreFocus = false) => {
    if (!isMenuOpen) return;
    isMenuOpen = false;
    menu.hidden = true;
    modeBtn.setAttribute('aria-expanded', 'false');
    syncSidebarState();
    if (restoreFocus) modeBtn.focus();
  };

  const openMenu = () => {
    isMenuOpen = true;
    syncSidebarState();
    menu.hidden = false;
    modeBtn.setAttribute('aria-expanded', 'true');
    positionMenu();
    requestAnimationFrame(positionMenu);
  };

  modeBtn.addEventListener('click', event => {
    event.stopPropagation();
    if (isMenuOpen) closeMenu(false);
    else openMenu();
  });

  menu.addEventListener('click', event => {
    const opt = event.target.closest('[data-sidebar-mode-option]');
    if (!opt) return;
    const nextMode = opt.dataset.sidebarModeOption;
    if (!VALID_MODES.has(nextMode)) return;
    mode = nextMode;
    localStorage.setItem(STORAGE_KEY, mode);
    isHovered = false;
    isKeyboardFocus = false;
    closeMenu(false);
    syncSidebarState();
  });

  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const idx = options.indexOf(document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const nextIdx = idx === -1 ? 0 : (idx + step + options.length) % options.length;
    options[nextIdx]?.focus();
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Tab') usedKeyboard = true;
    if (event.key === 'Escape' && isMenuOpen) {
      closeMenu(true);
    }
  });

  document.addEventListener('pointerdown', event => {
    usedKeyboard = false;
    if (isMenuOpen && !event.target.closest('#sidebar-mode-menu') && !event.target.closest('#sidebar-mode-btn')) {
      closeMenu(false);
    }
  });

  sidebar.addEventListener('mouseenter', () => {
    if (mode !== 'hover') return;
    isHovered = true;
    syncSidebarState();
  });

  sidebar.addEventListener('mouseleave', () => {
    isHovered = false;
    if (mode !== 'hover') return;
    syncSidebarState();
  });

  sidebar.addEventListener('focusin', () => {
    if (mode !== 'hover' || !usedKeyboard) return;
    isKeyboardFocus = true;
    syncSidebarState();
  });

  sidebar.addEventListener('focusout', event => {
    if (!sidebar.contains(event.relatedTarget) && !menu.contains(event.relatedTarget)) {
      isKeyboardFocus = false;
      if (mode === 'hover') syncSidebarState();
    }
  });

  window.addEventListener('resize', positionMenu);

  sidebar.addEventListener('transitionend', event => {
    if (event.target === sidebar && event.propertyName === 'transform') {
      window.dispatchEvent(new Event('resize'));
      if (isMenuOpen) positionMenu();
    }
  });

  syncSidebarState();
}

/** The home page is titled with today's date. */
function homeTitle() {
  return new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

function showView(name) {
  if (!VIEWS.has(name)) return;
  document.querySelectorAll('.view').forEach(view => {
    view.classList.toggle('is-active', view.id === `view-${name}`);
  });
  document.querySelectorAll('[data-view]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.view === name);
  });
  const isHome = name === 'home';
  const pageTopEl = document.querySelector('#page-top');
  const headingEl = document.querySelector('#view-heading');
  const titleEl = document.querySelector('#view-title');
  if (pageTopEl) pageTopEl.classList.toggle('is-compact', !isHome);
  if (headingEl) headingEl.hidden = !isHome;
  if (titleEl) titleEl.textContent = isHome ? homeTitle() : '';
  document.dispatchEvent(new CustomEvent('routine:view-changed', { detail: { view: name } }));
  if (name === 'analytics') showAnalytics(true);
  if (name === 'settings') {
    const settingsRoot = document.querySelector('#settings-root');
    syncSettingsUI(settingsRoot, getPrefs());
    syncWorkspaceSettingsUI(settingsRoot);
    syncAutoBackup();
    syncDesktopOptions();
    syncAccountSettings();
  }
}

const initialTitleEl = document.querySelector('#view-title');
if (initialTitleEl) initialTitleEl.textContent = homeTitle();

function mountSettings(prefs = getPrefs()) {
  const root = document.querySelector('#settings-root');
  if (!root) return;
  root.innerHTML = settingsMarkup(prefs, { username });
  syncSettingsUI(root, prefs);
  bindPrefs(root, () => recolorChart());
  reapplyFolderResize('settings');
}

document.addEventListener('click', event => {
  const viewTrigger = event.target.closest('[data-view]');
  if (viewTrigger) {
    showView(viewTrigger.dataset.view);
    return;
  }
  if (event.target.closest('[data-action="reset-prefs"]')) {
    const prefs = applyPrefs(defaults, true);
    mountSettings(prefs);
    syncAutoBackup();
    syncDesktopOptions();
    syncAccountSettings();
    recolorChart();
    return;
  }
  if (event.target.closest('[data-action="trigger-logout"]')) {
    // requestSubmit() fires the submit event so other tabs are told about the logout.
    document.querySelector('#logout-form')?.requestSubmit();
  }
});

initSession();
initSidebar();
mountSettings();
initOverview();
initResizableWorkspaces();
// Only fetch stats while Analytics is on screen; opening it calls showAnalytics() anyway.
document.addEventListener('routine:tasks-changed', () => {
  if (document.querySelector('#view-analytics')?.classList.contains('is-active')) showAnalytics(false);
});
// The app can stay open across midnight (or the PC can sleep through it): when the
// local date changes, refresh everything that shows "today".
let currentDay = localDateString();
let dayTimer = 0;
function checkDayRollover() {
  const day = localDateString();
  if (day !== currentDay) {
    document.dispatchEvent(new CustomEvent('routine:day-changed', { detail: { from: currentDay, to: day } }));
    currentDay = day;
    showView(document.querySelector('.view.is-active').id.replace('view-', '')); // opening a view loads it again
    document.dispatchEvent(new CustomEvent('routine:tasks-changed'));
  }
  clearTimeout(dayTimer);
  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
  dayTimer = setTimeout(checkDayRollover, Math.min(nextMidnight - now, 60 * 60 * 1000));
}
checkDayRollover();
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkDayRollover(); });
// A task added in the quick-add box (quick-window.js).
new BroadcastChannel('routine-tasks').addEventListener('message', () => {
  document.dispatchEvent(new CustomEvent('routine:drilldown-changed'));
  document.dispatchEvent(new CustomEvent('routine:tasks-changed'));
});
document.addEventListener('routine:open-calendar-date', () => showView('tasks'));
document.addEventListener('routine:open-note', () => showView('notes'));
document.addEventListener('routine:open-daily-note', () => showView('notes'));
document.addEventListener('routine:create-note', () => showView('notes'));