import { applyPrefs, defaults, getPrefs } from './prefs.js';
import { bindPrefs, settingsMarkup, syncSettingsUI, syncWorkspaceSettingsUI } from './settings.js';
import { initModals } from './modal.js';
import { initNotes } from './notes.js';
import { initTasks } from './tasks.js';
import { recolorChart, showAnalytics } from './analytics.js';
import { initClock } from './clock.js';
import { initCalculator } from './calculator.js';
import { initOverview } from './overview.js';
import { initResizableWorkspaces, reapplyFolderResize } from './resizable.js';
import { initSession } from './session.js';
import { initNotifications } from './notifications.js';
import { initCycle } from './cycle.js';
import { initHabits } from './habits.js';
import { initCycleInsights } from './cycle-insights.js';
import { initBackup } from './backup.js';
import { initSidebarAnimations, initSidebarGlass } from './sprite-anim.js';

const VIEWS = new Set(['home', 'notes', 'tasks', 'habits', 'analytics', 'cycle', 'settings']);

applyPrefs(getPrefs(), false);
initModals();
initNotes();
initTasks();
initClock();
initCalculator();
initNotifications();
initCycle();
initHabits();
initCycleInsights();
initBackup();
initSidebarAnimations(document.getElementById('app-sidebar'));
initSidebarGlass(document.getElementById('app-sidebar'));

const username = document.querySelector('.user-name')?.textContent?.trim()
  || document.querySelector('.user-menu span')?.textContent?.trim()
  || '';

function initSidebar() {
  const sidebar = document.querySelector('#app-sidebar');
  const modeBtn = document.querySelector('#sidebar-mode-btn');
  const menu = document.querySelector('#sidebar-mode-menu');
  const appShell = document.querySelector('.app-shell');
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
    const prevExpanded = root.dataset.sidebarExpanded;
    root.dataset.sidebarMode = mode;
    root.dataset.sidebarExpanded = expanded ? 'true' : 'false';
    modeBtn.title = `Sidebar mode: ${MODE_LABELS[mode]}`;
    options.forEach(opt => {
      const active = opt.dataset.sidebarModeOption === mode;
      opt.classList.toggle('is-active', active);
      opt.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    if (prevExpanded !== root.dataset.sidebarExpanded) {
      document.dispatchEvent(new CustomEvent('routine:sidebar-resized', { detail: { expanded, mode } }));
    }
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

  appShell?.addEventListener('transitionend', event => {
    if (event.target === appShell && event.propertyName === 'grid-template-columns') {
      window.dispatchEvent(new Event('resize'));
      if (isMenuOpen) positionMenu();
    }
  });

  syncSidebarState();
}

function homeHeaderCopy() {
  const now = new Date();
  const kicker = now.toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).toUpperCase();
  const h = now.getHours();
  const greeting = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const suffix = username ? `, ${username}.` : '.';
  return [kicker, `${greeting}${suffix}`];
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
  const kickerEl = document.querySelector('#view-kicker');
  const titleEl = document.querySelector('#view-title');
  if (pageTopEl) pageTopEl.classList.toggle('is-compact', !isHome);
  if (headingEl) headingEl.hidden = !isHome;
  if (isHome) {
    const [kicker, title] = homeHeaderCopy();
    if (kickerEl) kickerEl.textContent = kicker;
    if (titleEl) titleEl.textContent = title;
  } else {
    if (kickerEl) kickerEl.textContent = '';
    if (titleEl) titleEl.textContent = '';
  }
  document.dispatchEvent(new CustomEvent('routine:view-changed', { detail: { view: name } }));
  if (name === 'analytics') showAnalytics(true);
  if (name === 'settings') {
    const settingsRoot = document.querySelector('#settings-root');
    syncSettingsUI(settingsRoot, getPrefs());
    syncWorkspaceSettingsUI(settingsRoot);
  }
}

const initialHeader = homeHeaderCopy();
const initialKickerEl = document.querySelector('#view-kicker');
const initialTitleEl = document.querySelector('#view-title');
if (initialKickerEl) initialKickerEl.textContent = initialHeader[0];
if (initialTitleEl) initialTitleEl.textContent = initialHeader[1];

function mountSettings(prefs = getPrefs()) {
  const root = document.querySelector('#settings-root');
  if (!root) return;
  root.innerHTML = settingsMarkup(prefs, { username });
  syncSettingsUI(root, prefs);
  bindPrefs(root, () => recolorChart(), { username });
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
showAnalytics(false);
// Only refetch stats when Analytics is on screen; opening it calls showAnalytics() anyway.
document.addEventListener('routine:tasks-changed', () => {
  if (document.querySelector('#view-analytics')?.classList.contains('is-active')) showAnalytics(false);
});
// The app can stay open across midnight (or the PC can sleep through it): when the
// local date changes, refresh everything that shows "today".
let currentDay = new Date().toDateString();
let dayTimer = 0;
function checkDayRollover() {
  const day = new Date().toDateString();
  if (day !== currentDay) {
    currentDay = day;
    if (document.querySelector('#view-home')?.classList.contains('is-active')) {
      const [kicker, title] = homeHeaderCopy();
      const kickerEl = document.querySelector('#view-kicker');
      const titleEl = document.querySelector('#view-title');
      if (kickerEl) kickerEl.textContent = kicker;
      if (titleEl) titleEl.textContent = title;
    }
    document.dispatchEvent(new CustomEvent('routine:tasks-changed'));
  }
  clearTimeout(dayTimer);
  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
  dayTimer = setTimeout(checkDayRollover, Math.min(nextMidnight - now, 60 * 60 * 1000));
}
checkDayRollover();
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkDayRollover(); });
document.addEventListener('routine:open-calendar-date', () => showView('tasks'));
document.addEventListener('routine:open-note', () => showView('notes'));
document.addEventListener('routine:open-daily-note', () => showView('notes'));
document.addEventListener('routine:create-note', () => showView('notes'));