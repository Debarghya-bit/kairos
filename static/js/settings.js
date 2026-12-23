import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { rafThrottle } from './frame.js';
import { accents, applyPrefs, getPrefs, glassMaterial, GLASS_MAX, isDesktopShell, themes } from './prefs.js';
import { escapeHtml } from './text.js';

const MOTION_OPTIONS = [
  ['on', 'On'],
  ['off', 'Off'],
  ['system', 'System'],
];

const GLASS_OPTIONS = [
  ['off', 'Solid'],
  ['frosted', 'Frosted glass'],
  ['clear', 'Clear glass'],
];

const GLASS_BACKDROP_OPTIONS = [
  ['ambient', 'Ambient colour'],
  ['desktop', 'My desktop'],
];

const CLOCK_FORMAT_OPTIONS = [
  ['auto', 'Auto'],
  ['12h', '12-hour'],
  ['24h', '24-hour'],
];

const CAL_VIEW_OPTIONS = [
  ['day', 'Day'],
  ['week', 'Week'],
  ['month', 'Month'],
  ['schedule', 'Schedule'],
];

function readWorkspacePrefs() {
  const dailyGoal = Math.max(1, Math.min(15, Number(localStorage.getItem(accountKey('routine.dailyGoal'))) || 3));
  const storedCal = localStorage.getItem(accountKey('routine.calView'));
  const calView = ['day', 'week', 'month', 'schedule'].includes(storedCal) ? storedCal : 'month';
  let pomo = { focus: 25, short: 5, long: 15, auto: false };
  try {
    const raw = JSON.parse(localStorage.getItem(accountKey('routine.pomo')) || '{}');
    pomo = {
      focus: Math.max(1, Math.min(120, Number(raw.focus) || 25)),
      short: Math.max(1, Math.min(60, Number(raw.short) || 5)),
      long: Math.max(1, Math.min(90, Number(raw.long) || 15)),
      auto: Boolean(raw.auto),
    };
  } catch {
    // Keep defaults when storage is invalid
  }
  return { dailyGoal, calView, pomo };
}

function savePomoWorkspacePrefs(partial) {
  let existing = {};
  try {
    existing = JSON.parse(localStorage.getItem(accountKey('routine.pomo')) || '{}') || {};
  } catch {
    existing = {};
  }
  const next = {
    ...existing,
    focus: Math.max(1, Math.min(120, Number(partial.focus ?? existing.focus) || 25)),
    short: Math.max(1, Math.min(60, Number(partial.short ?? existing.short) || 5)),
    long: Math.max(1, Math.min(90, Number(partial.long ?? existing.long) || 15)),
    auto: partial.auto !== undefined ? Boolean(partial.auto) : Boolean(existing.auto),
  };
  localStorage.setItem(accountKey('routine.pomo'), JSON.stringify(next));
  document.dispatchEvent(new CustomEvent('routine:pomo-prefs-changed'));
  return next;
}

function themeLabel(id) {
  return themes.find(item => item.id === id)?.label || 'Clay';
}

function accentLabel(id) {
  if (id.startsWith('#')) return id.toUpperCase();
  return accents.find(item => item.id === id)?.label || 'Tangerine';
}

function motionLabel(id) {
  return MOTION_OPTIONS.find(([key]) => key === id)?.[1] || 'On';
}

function glassLabel(id) {
  return GLASS_OPTIONS.find(([key]) => key === id)?.[1] || 'Solid';
}

function glassSpecs(prefs) {
  return glassMaterial(prefs.glass, prefs.transparency);
}


function themeButtons(selected, compact) {
  return themes
    .map(item => {
      const active = item.id === selected;
      if (compact) {
        return `<button type="button" class="choice ${active ? 'is-selected' : ''}" data-pref="theme" data-value="${item.id}" aria-pressed="${active}">
          <span class="swatch" style="background:${item.color}"></span>
          <span>${item.label}</span>
        </button>`;
      }
      return `<button type="button" class="theme-tile ${active ? 'is-selected' : ''}" data-pref="theme" data-value="${item.id}" aria-pressed="${active}">
        <span class="theme-tile-preview" style="background:${item.ground}">
          <span class="theme-tile-card" style="background:${item.surface}">
            <span class="theme-tile-bar" style="background:${item.ink}"></span>
            <span class="theme-tile-dot"></span>
          </span>
        </span>
        <span class="theme-tile-name">${item.label}</span>
      </button>`;
    })
    .join('');
}

function accentButtons(selected) {
  const isCustom = selected.startsWith('#');
  const customValue = isCustom ? selected : '#c5480f';
  const presets = accents
    .map(item => {
      const active = item.id === selected;
      return `<button type="button" class="choice ${active ? 'is-selected' : ''}" data-pref="accent" data-value="${item.id}" aria-pressed="${active}">
        <span class="swatch" style="background:${item.color}"></span>
        <span>${item.label}</span>
      </button>`;
    })
    .join('');
  return `${presets}
    <label class="choice choice-custom ${isCustom ? 'is-selected' : ''}" data-custom-accent-pill>
      <span class="swatch" data-custom-accent-swatch style="background:${customValue}"></span>
      <span data-custom-accent-label>${isCustom ? customValue.toUpperCase() : 'Custom'}</span>
      <input type="color" value="${customValue}" data-pref="accent-custom" aria-label="Custom accent colour">
    </label>`;
}

function segmentedButtons(prefAttr, options, selected) {
  return options
    .map(([id, label]) => {
      const active = id === selected;
      return `<button type="button" class="analytics-seg ${active ? 'is-active' : ''}" data-pref="${prefAttr}" data-value="${id}" aria-pressed="${active}">${label}</button>`;
    })
    .join('');
}

function depthStepButtons(selectedDepth) {
  return [0, 1, 2, 3, 4]
    .map(step => {
      const active = step === Number(selectedDepth);
      return `<button type="button" class="depth-step ${active ? 'is-selected' : ''}" data-pref="depth-step" data-value="${step}" aria-pressed="${active}">${step === 0 ? 'Flat' : `${step}px`}</button>`;
    })
    .join('');
}

function previewCardMarkup(prefs) {
  const { alpha: opacityPct, blur: blurPx } = glassSpecs(prefs);
  const summary = `${themeLabel(prefs.theme)} · ${accentLabel(prefs.accent)}`;

  return `
    <aside class="settings-preview-col" aria-label="Live appearance preview" data-resize-tab="settings-preview">
      <div class="settings-preview-sticky">
        <div class="settings-preview-stage">
          <article class="surface setting-card settings-preview-card">
            <div class="settings-preview-head">
              <div>
                <h3>Preview</h3>
              </div>
              <span class="overview-badge is-accent" data-preview-badge>${escapeHtml(summary)}</span>
            </div>

            <div class="preview-sample-task">
              <span class="preview-task-check" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 12.5 10 16.5 18 8"/></svg></span>
              <div class="preview-task-copy">
                <strong>Review weekly routine</strong>
                <small>09:30 – 10:15 · High priority</small>
              </div>
              <span class="overview-badge">Today</span>
            </div>

            <div class="preview-progress-wrap">
              <div class="preview-progress-label">
                <span>Daily goal</span>
                <span>68%</span>
              </div>
              <div class="efficiency-track" aria-hidden="true">
                <div class="efficiency-fill preview-fill"></div>
              </div>
            </div>

            <div class="preview-keycap-row">
              <button type="button" class="keycap primary">Primary</button>
              <button type="button" class="keycap">Secondary</button>
            </div>

            <dl class="preview-specs">
              <div>
                <dt>Button depth</dt>
                <dd data-preview-spec="depth">${prefs.depth}px</dd>
              </div>
              <div>
                <dt>Surface opacity</dt>
                <dd data-preview-spec="opacity">${opacityPct}%</dd>
              </div>
              <div>
                <dt>Glass blur</dt>
                <dd data-preview-spec="blur">${blurPx}px</dd>
              </div>
              <div>
                <dt>Motion</dt>
                <dd data-preview-spec="motion">${motionLabel(prefs.motion)}</dd>
              </div>
            </dl>
          </article>
        </div>
      </div>
    </aside>`;
}

export function settingsMarkup(prefs, { compact = false, username = '' } = {}) {
  const { blur: blurPx } = glassSpecs(prefs);

  const appearanceCard = `
    <article class="surface setting-card" data-resize-tab="settings-appearance">
      <div class="setting-card-head">
        <div>
          <h3>Appearance</h3>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Theme</span>
          <div class="${compact ? 'choice-grid' : 'theme-grid'}">${themeButtons(prefs.theme, compact)}</div>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Accent</span>
          <div class="choice-grid">${accentButtons(prefs.accent)}</div>
        </div>
      </div>
      ${compact ? `<div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Material</span>
          <div class="analytics-segmented settings-segmented" role="group" aria-label="Glass material">
            ${segmentedButtons('glass', GLASS_OPTIONS, prefs.glass)}
          </div>
        </div>
      </div>` : ''}
    </article>`;

  const motionCard = `
    <article class="surface setting-card" data-resize-tab="settings-motion">
      <div class="setting-card-head">
        <div>
          <h3>Motion and buttons</h3>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Animations</span>
          <div class="analytics-segmented settings-segmented" role="group" aria-label="Animations">
            ${segmentedButtons('motion', MOTION_OPTIONS, prefs.motion)}
          </div>
        </div>
      </div>
      ${
        compact
          ? ''
          : `<div class="setting-row">
              <label>
                <span class="setting-row-inline"><span>Button depth</span><output data-output="depth">${prefs.depth}px</output></span>
                <div class="depth-steps" role="group" aria-label="Button depth presets">${depthStepButtons(prefs.depth)}</div>
                <input type="range" min="0" max="4" step="1" value="${prefs.depth}" data-pref="depth" aria-label="Button depth">
              </label>
            </div>`
      }
    </article>`;

  if (compact) {
    return `${appearanceCard}${motionCard}`;
  }

  const ws = readWorkspacePrefs();

  const transparencyCard = `
    <article class="surface setting-card" data-resize-tab="settings-transparency">
      <div class="setting-card-head">
        <div>
          <h3>Glass</h3>
        </div>
        <output class="overview-badge" data-output="blur">${prefs.glass === 'off' ? 'Solid' : `${blurPx}px blur`}</output>
      </div>
      <div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Material</span>
          <div class="analytics-segmented settings-segmented" role="group" aria-label="Glass material">
            ${segmentedButtons('glass', GLASS_OPTIONS, prefs.glass)}
          </div>
        </div>
      </div>
      <div class="setting-row" data-glass-only ${prefs.glass === 'off' ? 'hidden' : ''}>
        <label>
          <span class="setting-row-inline"><span>Glass intensity</span><output data-output="transparency">${prefs.transparency}%</output></span>
          <input type="range" min="0" max="${GLASS_MAX}" step="1" value="${prefs.transparency}" data-pref="transparency" aria-label="Glass intensity">
        </label>
      </div>
      ${isDesktopShell() ? `<div class="setting-row" data-glass-only ${prefs.glass === 'off' ? 'hidden' : ''}>
        <div class="setting-field">
          <span class="setting-field-label">Behind the glass</span>
          <div class="analytics-segmented settings-segmented" role="group" aria-label="Glass backdrop">
            ${segmentedButtons('glassBackdrop', GLASS_BACKDROP_OPTIONS, prefs.glassBackdrop)}
          </div>
          <small class="setting-hint">My desktop uses the Windows 11 acrylic window backdrop.</small>
        </div>
      </div>` : ''}
    </article>`;

  const workspaceCard = `
    <article class="surface setting-card" data-resize-tab="settings-workspace">
      <div class="setting-card-head">
        <div>
          <h3>Defaults</h3>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Clock format</span>
          <div class="analytics-segmented settings-segmented" role="group" aria-label="Clock format">
            ${segmentedButtons('clockFormat', CLOCK_FORMAT_OPTIONS, prefs.clockFormat || 'auto')}
          </div>
        </div>
      </div>
      <div class="setting-row">
        <label>
          <span class="setting-row-inline"><span>Daily task goal</span><output data-output="dailyGoal">${ws.dailyGoal} tasks</output></span>
          <input type="range" min="1" max="15" step="1" value="${ws.dailyGoal}" data-ws-pref="dailyGoal">
        </label>
      </div>
      <div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Default calendar view</span>
          <div class="analytics-segmented settings-segmented" role="group" aria-label="Default calendar view">
            ${CAL_VIEW_OPTIONS.map(([id, label]) => {
              const active = id === ws.calView;
              return `<button type="button" class="analytics-seg ${active ? 'is-active' : ''}" data-ws-pref="calView" data-value="${id}" aria-pressed="${active}">${label}</button>`;
            }).join('')}
          </div>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-field">
          <span class="setting-field-label">Pomodoro durations (minutes)</span>
          <div class="settings-pomo-grid">
            <label class="settings-num-field">
              <span>Focus</span>
              <input type="number" min="1" max="120" value="${ws.pomo.focus}" data-ws-pref="pomo-focus">
            </label>
            <label class="settings-num-field">
              <span>Short break</span>
              <input type="number" min="1" max="60" value="${ws.pomo.short}" data-ws-pref="pomo-short">
            </label>
            <label class="settings-num-field">
              <span>Long break</span>
              <input type="number" min="1" max="90" value="${ws.pomo.long}" data-ws-pref="pomo-long">
            </label>
          </div>
          <label class="toggle-switch settings-subtoggle">
            <input type="checkbox" ${ws.pomo.auto ? 'checked' : ''} data-ws-pref="pomo-auto">
            <span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span>
            <span class="toggle-label">Auto-advance Pomodoro sessions</span>
          </label>
        </div>
      </div>
    </article>`;

  const initial = username ? escapeHtml(username.trim().charAt(0).toUpperCase() || 'U') : '';
  const gender = document.querySelector('meta[name="user-gender"]')?.content || '';
  const accountCard = username
    ? `<article class="surface setting-card account-card" data-resize-tab="settings-account">
        <div class="account-identity">
          <span class="account-avatar" aria-hidden="true">${initial}</span>
          <div>
            <h3>Signed in as ${escapeHtml(username)}</h3>
            <p class="account-shortcuts">
              <span><kbd>Ctrl/⌘</kbd>+<kbd>K</kbd> Quick Switcher</span>
              <span><kbd>Ctrl/⌘</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> Commands</span>
            </p>
          </div>
        </div>
        <div class="account-actions">
          <button type="button" class="keycap" data-action="trigger-logout" title="Sign out and choose another account">Switch account</button>
          <button type="button" class="keycap" data-action="trigger-logout">Log out</button>
        </div>
        <label class="account-gender">
          <span>Gender</span>
          <select data-setting="gender" aria-label="Gender">
            ${gender ? '' : '<option value="" selected disabled>Select…</option>'}
            <option value="female" ${gender === 'female' ? 'selected' : ''}>Female</option>
            <option value="male" ${gender === 'male' ? 'selected' : ''}>Male</option>
          </select>
          <small>Female accounts get the cycle tracker. Cycle data is kept if you switch.</small>
        </label>
        <p class="account-note">For your security, Kairos signs you out when you quit it and asks for your password every time you return.</p>
      </article>
      <article class="surface setting-card backup-card" data-resize-tab="settings-password">
        <h3>Change password</h3>
        <p class="setting-copy">The password you sign in to Kairos with. Backups keep the password they were made with.</p>
        <form class="backup-form password-form" data-password-form>
          <input type="text" name="username" value="${escapeHtml(username)}" autocomplete="username" hidden>
          <input type="password" name="current_password" maxlength="256" required autocomplete="current-password" placeholder="Current password" aria-label="Current password">
          <input type="password" name="new_password" minlength="8" maxlength="256" required autocomplete="new-password" placeholder="New password (min. 8)" aria-label="New password">
          <input type="password" name="confirm_password" minlength="8" maxlength="256" required autocomplete="new-password" placeholder="Repeat new password" aria-label="Repeat new password">
          <button type="submit" class="keycap primary">Change password</button>
        </form>
        <p class="backup-status" data-password-status aria-live="polite"></p>
      </article>`
    : '';

  return `
    <div class="bento-grid settings-bento">
      ${appearanceCard}
      ${previewCardMarkup(prefs)}
      ${motionCard}
      ${transparencyCard}
      ${workspaceCard}
      ${accountCard}
      <article class="surface setting-card backup-card" data-resize-tab="settings-backup">
        <h3>Backup</h3>
        <p class="setting-copy">Saves your tasks, notes, habits and cycle log to one file locked with a password you choose. Keep the password safe: without it the file can't be opened.</p>
        <form class="backup-form" data-backup="export">
          <input type="password" name="password" minlength="8" maxlength="256" required autocomplete="new-password" placeholder="Backup password (8+ characters)" aria-label="Backup password">
          <input type="password" name="confirm" minlength="8" maxlength="256" required autocomplete="new-password" placeholder="Repeat password" aria-label="Repeat backup password">
          <button type="submit" class="keycap primary">Download backup</button>
        </form>
        <form class="backup-form" data-backup="restore">
          <input type="file" name="file" accept=".kairos-backup,.routine-backup" required aria-label="Backup file">
          <input type="password" name="password" minlength="8" maxlength="256" required autocomplete="off" placeholder="Password of that backup" aria-label="Password of the backup">
          <button type="submit" class="keycap">Restore…</button>
        </form>
        <p class="backup-status" data-backup-status aria-live="polite"></p>
        <h3>Automatic backups</h3>
        <p class="setting-copy">Makes one of these files every day you use Kairos and keeps the last 7. Windows keeps the password for you, but write it down too: you need it to restore on another computer.</p>
        <form class="backup-form" data-auto-backup>
          <label class="toggle-switch">
            <input type="checkbox" name="on" disabled>
            <span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span>
            <span class="toggle-label">Back up every day</span>
          </label>
          <input type="password" name="password" minlength="8" maxlength="256" required autocomplete="new-password" placeholder="Password for these backups" aria-label="Password for automatic backups">
          <input type="password" name="confirm" minlength="8" maxlength="256" required autocomplete="new-password" placeholder="Repeat password" aria-label="Repeat password for automatic backups">
          <button type="submit" class="keycap">Turn on</button>
        </form>
        <p class="backup-status" data-auto-status aria-live="polite"></p>
      </article>
      ${isDesktopShell() ? `<article class="surface setting-card backup-card" data-resize-tab="settings-desktop" data-desktop-card>
        <h3>Desktop</h3>
        <label class="toggle-switch">
          <input type="checkbox" data-desktop-option="hotkey" disabled>
          <span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span>
          <span class="toggle-label">Quick add from any program with <kbd data-desktop-hotkey>Ctrl+Alt+K</kbd></span>
        </label>
        <label class="toggle-switch">
          <input type="checkbox" data-desktop-option="tray" disabled>
          <span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span>
          <span class="toggle-label">Keep running in the tray when I close the window</span>
        </label>
        <p class="setting-copy">In the tray Kairos stays signed in, and website blocking, timers and the shortcut keep working. To quit, right-click its icon by the clock.</p>
        <p class="backup-status" data-desktop-error aria-live="polite"></p>
      </article>` : ''}
    </div>`;
}

export function syncSettingsUI(root, prefs) {
  if (!root) return;
  const { alpha: opacityPct, blur: blurPx } = glassSpecs(prefs);
  const summary = `${themeLabel(prefs.theme)} · ${accentLabel(prefs.accent)}`;

  root.querySelectorAll('[data-pref="theme"]').forEach(btn => {
    const active = btn.dataset.value === prefs.theme;
    btn.classList.toggle('is-selected', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  root.querySelectorAll('[data-pref="accent"]').forEach(btn => {
    const active = btn.dataset.value === prefs.accent;
    btn.classList.toggle('is-selected', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const isCustomAccent = prefs.accent.startsWith('#');
  const customPill = root.querySelector('[data-custom-accent-pill]');
  const customSwatch = root.querySelector('[data-custom-accent-swatch]');
  const customLabel = root.querySelector('[data-custom-accent-label]');
  const customInput = root.querySelector('[data-pref="accent-custom"]');
  const customHex = isCustomAccent ? prefs.accent : '#c5480f';
  if (customPill) customPill.classList.toggle('is-selected', isCustomAccent);
  if (customSwatch) customSwatch.style.background = customHex;
  if (customLabel) customLabel.textContent = isCustomAccent ? customHex.toUpperCase() : 'Custom';
  if (customInput && customInput.value !== customHex) customInput.value = customHex;

  root.querySelectorAll('[data-pref="motion"]').forEach(btn => {
    const active = btn.dataset.value === prefs.motion;
    btn.classList.toggle('is-active', active);
    btn.classList.toggle('is-selected', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  root.querySelectorAll('[data-pref="glass"]').forEach(btn => {
    const active = btn.dataset.value === prefs.glass;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  root.querySelectorAll('[data-pref="glassBackdrop"]').forEach(btn => {
    const active = btn.dataset.value === prefs.glassBackdrop;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  root.querySelectorAll('[data-glass-only]').forEach(row => {
    row.hidden = prefs.glass === 'off';
  });

  root.querySelectorAll('[data-pref="clockFormat"]').forEach(btn => {
    const active = btn.dataset.value === (prefs.clockFormat || 'auto');
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  root.querySelectorAll('[data-pref="depth-step"]').forEach(btn => {
    const active = Number(btn.dataset.value) === prefs.depth;
    btn.classList.toggle('is-selected', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const depthSlider = root.querySelector('[data-pref="depth"]');
  if (depthSlider) depthSlider.value = String(prefs.depth);
  const depthOut = root.querySelector('[data-output="depth"]');
  if (depthOut) depthOut.textContent = `${prefs.depth}px`;

  const transpSlider = root.querySelector('[data-pref="transparency"]');
  if (transpSlider && transpSlider.value !== String(prefs.transparency)) transpSlider.value = String(prefs.transparency);
  const transpOut = root.querySelector('[data-output="transparency"]');
  if (transpOut) transpOut.textContent = `${prefs.transparency}%`;
  const blurOut = root.querySelector('[data-output="blur"]');
  if (blurOut) blurOut.textContent = prefs.glass === 'off' ? 'Solid' : `${blurPx}px blur`;

  const glassSummary = prefs.glass === 'off' ? '' : ` · ${glassLabel(prefs.glass)}`;
  const badge = root.querySelector('[data-preview-badge]');
  if (badge) badge.textContent = summary + glassSummary;

  const summaryEl = document.querySelector('#settings-active-summary');
  if (summaryEl) summaryEl.textContent = summary;

  const depthSpec = root.querySelector('[data-preview-spec="depth"]');
  if (depthSpec) depthSpec.textContent = `${prefs.depth}px`;
  const opacitySpec = root.querySelector('[data-preview-spec="opacity"]');
  if (opacitySpec) opacitySpec.textContent = `${opacityPct}%`;
  const blurSpec = root.querySelector('[data-preview-spec="blur"]');
  if (blurSpec) blurSpec.textContent = `${blurPx}px`;
  const motionSpec = root.querySelector('[data-preview-spec="motion"]');
  if (motionSpec) motionSpec.textContent = motionLabel(prefs.motion);
}

export function syncWorkspaceSettingsUI(root) {
  if (!root) return;
  const ws = readWorkspacePrefs();
  const goalSlider = root.querySelector('[data-ws-pref="dailyGoal"]');
  if (goalSlider) goalSlider.value = String(ws.dailyGoal);
  const goalOut = root.querySelector('[data-output="dailyGoal"]');
  if (goalOut) goalOut.textContent = `${ws.dailyGoal} tasks`;

  root.querySelectorAll('[data-ws-pref="calView"]').forEach(btn => {
    const active = btn.dataset.value === ws.calView;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const focusEl = root.querySelector('[data-ws-pref="pomo-focus"]');
  if (focusEl) focusEl.value = String(ws.pomo.focus);
  const shortEl = root.querySelector('[data-ws-pref="pomo-short"]');
  if (shortEl) shortEl.value = String(ws.pomo.short);
  const longEl = root.querySelector('[data-ws-pref="pomo-long"]');
  if (longEl) longEl.value = String(ws.pomo.long);
  const autoEl = root.querySelector('[data-ws-pref="pomo-auto"]');
  if (autoEl) autoEl.checked = ws.pomo.auto;
}

export function bindPrefs(root, onChange = () => {}, _options = {}) {
  const applyAndSync = partial => {
    const current = getPrefs();
    const prefs = applyPrefs({ ...current, ...partial });
    syncSettingsUI(root, prefs);
    if (partial.clockFormat !== undefined) {
      document.dispatchEvent(new CustomEvent('routine:clock-prefs-changed'));
    }
    onChange(prefs);
  };

  if (root.dataset.prefsBound === '1') return;
  root.dataset.prefsBound = '1';

  root.addEventListener('click', event => {
    const button = event.target.closest('[data-pref]');
    if (button?.dataset.value !== undefined) {
      const key = button.dataset.pref;
      if (key === 'depth-step') {
        applyAndSync({ depth: Number(button.dataset.value) });
      } else {
        applyAndSync({ [key]: button.dataset.value });
      }
      return;
    }

    const calBtn = event.target.closest('[data-ws-pref="calView"]');
    if (calBtn?.dataset.value) {
      localStorage.setItem(accountKey('routine.calView'), calBtn.dataset.value);
      syncWorkspaceSettingsUI(root);
      document.dispatchEvent(
        new CustomEvent('routine:cal-view-changed', { detail: { view: calBtn.dataset.value } })
      );
    }
  });

  root.addEventListener('change', event => {
    const target = event.target;
    if (target.dataset.wsPref === 'pomo-auto') {
      savePomoWorkspacePrefs({ auto: target.checked });
    }

    if (target.dataset.setting === 'gender' && target.value) {
      // The cycle tracker is rendered server-side, so reload to show or hide it.
      api('/profile/gender', { method: 'POST', body: JSON.stringify({ gender: target.value }) })
        .then(() => window.location.reload())
        .catch(err => window.alert(err.message || 'Could not save gender.'));
    }
  });

  root.addEventListener('submit', async event => {
    const form = event.target.closest('[data-password-form]');
    if (!form) return;
    event.preventDefault();
    const status = form.parentElement.querySelector('[data-password-status]');
    const button = form.querySelector('[type="submit"]');
    const body = Object.fromEntries(new FormData(form));
    if (body.new_password !== body.confirm_password) {
      status.textContent = 'The two new passwords do not match.';
      return;
    }
    button.disabled = true;
    status.textContent = 'Changing password…';
    try {
      await api('/profile/password', { method: 'POST', body: JSON.stringify(body) });
      form.reset();
      status.textContent = 'Password changed. Use the new one next time you sign in.';
    } catch (err) {
      status.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });

  // Sliders and the colour picker fire input events far faster than the display
  // refreshes; apply at most one restyle per frame, with the latest value.
  const applyThrottled = rafThrottle(applyAndSync);

  root.addEventListener('input', event => {
    const target = event.target;
    const key = target.dataset.pref;
    if (key) {
      if (key === 'accent-custom') {
        applyThrottled({ accent: target.value });
      } else if (key === 'transparency') {
        applyThrottled({ transparency: Number(target.value) });
      } else if (key === 'depth') {
        applyThrottled({ depth: Number(target.value) });
      }
      return;
    }

    const wsKey = target.dataset.wsPref;
    if (!wsKey) return;
    if (wsKey === 'dailyGoal') {
      const goal = Math.max(1, Math.min(15, Number(target.value) || 3));
      localStorage.setItem(accountKey('routine.dailyGoal'), String(goal));
      const goalOut = root.querySelector('[data-output="dailyGoal"]');
      if (goalOut) goalOut.textContent = `${goal} tasks`;
      document.dispatchEvent(new CustomEvent('routine:goal-changed', { detail: { goal } }));
    } else if (wsKey === 'pomo-focus') {
      savePomoWorkspacePrefs({ focus: target.value });
    } else if (wsKey === 'pomo-short') {
      savePomoWorkspacePrefs({ short: target.value });
    } else if (wsKey === 'pomo-long') {
      savePomoWorkspacePrefs({ long: target.value });
    }
  });
}
