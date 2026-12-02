import { accents, applyPrefs, getPrefs, themes } from './prefs.js';

function themeButtons(selected) {
  return themes
    .map(
      item =>
        `<button type="button" class="choice ${item.id === selected ? 'is-selected' : ''}" data-pref="theme" data-value="${item.id}">
          <span class="swatch" style="background:${item.color}"></span>
          <span>${item.label}</span>
        </button>`
    )
    .join('');
}

function accentButtons(selected) {
  const customValue = selected.startsWith('#') ? selected : '#c5480f';
  const presets = accents
    .map(
      item =>
        `<button type="button" class="choice ${item.id === selected ? 'is-selected' : ''}" data-pref="accent" data-value="${item.id}">
          <span class="swatch" style="background:${item.color}"></span>
          <span>${item.label}</span>
        </button>`
    )
    .join('');
  return `${presets}<input type="color" value="${customValue}" data-pref="accent-custom" aria-label="Custom accent colour">`;
}

function motionButtons(selected) {
  return [
    ['on', 'On'],
    ['off', 'Off'],
    ['system', 'Follow system'],
  ]
    .map(
      ([id, label]) =>
        `<button type="button" class="choice ${id === selected ? 'is-selected' : ''}" data-pref="motion" data-value="${id}">${label}</button>`
    )
    .join('');
}

export function settingsMarkup(prefs, { compact = false, username = '' } = {}) {
  const effectiveAlpha = prefs.transparencyEnabled ? prefs.transparency : 0;
  const appearanceCard = `
    <article class="surface setting-card">
      <p class="eyebrow">APPEARANCE</p>
      <h3>Material and accent</h3>
      <div class="setting-row">
        <label>Theme
          <div class="choice-grid">${themeButtons(prefs.theme)}</div>
        </label>
      </div>
      <div class="setting-row">
        <label>Accent
          <div class="choice-grid">${accentButtons(prefs.accent)}</div>
        </label>
      </div>
    </article>`;

  const motionCard = `
    <article class="surface setting-card">
      <p class="eyebrow">MOTION &amp; DEPTH</p>
      <h3>Interaction feel</h3>
      <div class="setting-row">
        <label>Animations
          <div class="choice-grid">${motionButtons(prefs.motion)}</div>
        </label>
      </div>
      ${
        compact
          ? ''
          : `<div class="setting-row">
              <label>
                <span class="setting-row-inline"><span>Key travel</span><output>${prefs.depth}px</output></span>
                <input type="range" min="0" max="4" step="1" value="${prefs.depth}" data-pref="depth">
              </label>
            </div>`
      }
    </article>`;

  if (compact) {
    return `${appearanceCard}${motionCard}`;
  }

  const transparencyCard = `
    <article class="surface setting-card">
      <p class="eyebrow">TRANSPARENCY</p>
      <h3>Let the backdrop through</h3>
      <div class="setting-row">
        <label class="toggle-switch">
          <input type="checkbox" ${prefs.transparencyEnabled ? 'checked' : ''} data-pref="transparency-toggle">
          <span>Enable surface transparency</span>
        </label>
      </div>
      <div class="setting-row">
        <label>
          <span class="setting-row-inline"><span>Transparency level</span><output>${effectiveAlpha}%</output></span>
          <input type="range" min="0" max="60" step="1" value="${effectiveAlpha}" data-pref="transparency" ${prefs.transparencyEnabled ? '' : 'disabled'}>
        </label>
      </div>
    </article>`;

  const accountCard = username
    ? `<article class="surface setting-card account-card">
        <div>
          <p class="eyebrow">SESSION</p>
          <h3>Signed in as ${escapeHtml(username)}</h3>
        </div>
        <button type="button" class="keycap" data-action="trigger-logout">Log out</button>
      </article>`
    : '';

  return `${appearanceCard}${motionCard}${transparencyCard}${accountCard}`;
}

export function bindPrefs(root, onChange = () => {}, options = {}) {
  const rerender = (partial) => {
    const current = getPrefs();
    const prefs = applyPrefs({ ...current, ...partial });
    root.innerHTML = settingsMarkup(prefs, options);
    onChange(prefs);
  };

  if (root.dataset.prefsBound === '1') return;
  root.dataset.prefsBound = '1';

  root.addEventListener('click', event => {
    const button = event.target.closest('[data-pref]');
    if (button?.dataset.value) {
      rerender({ [button.dataset.pref]: button.dataset.value });
    }
  });

  root.addEventListener('change', event => {
    const target = event.target;
    if (target.dataset.pref === 'transparency-toggle') {
      const current = getPrefs();
      rerender({
        transparencyEnabled: target.checked,
        transparency: current.transparency > 0 ? current.transparency : 24,
      });
    }
  });

  root.addEventListener('input', event => {
    const target = event.target;
    const key = target.dataset.pref;
    if (!key || key === 'transparency-toggle') return;
    if (key === 'accent-custom') {
      rerender({ accent: target.value });
    } else if (key === 'transparency') {
      const val = Number(target.value);
      rerender({ transparencyEnabled: val > 0, transparency: val });
    } else if (key === 'depth') {
      rerender({ depth: Number(target.value) });
    }
  });
}

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value;
  return span.innerHTML;
}
