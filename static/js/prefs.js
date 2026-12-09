const STORAGE_KEY = 'routine.prefs';

export const defaults = {
  theme: 'clay',
  accent: 'tangerine',
  motion: 'on',
  transparencyEnabled: false,
  transparency: 24,
  depth: 4,
  clockFormat: 'auto',
};

export const themes = [
  {
    id: 'clay',
    label: 'Clay',
    color: '#dfd7c9',
    ground: '#ded7c9',
    surface: '#f5f0e6',
    ink: '#24201b',
  },
  {
    id: 'graphite',
    label: 'Graphite',
    color: '#24221e',
    ground: '#24221e',
    surface: '#33302a',
    ink: '#f4eee5',
  },
  {
    id: 'paper',
    label: 'Paper',
    color: '#e5d9c3',
    ground: '#e5d9c3',
    surface: '#f8f0e1',
    ink: '#2d2217',
  },
  {
    id: 'sage',
    label: 'Sage',
    color: '#d4dcd0',
    ground: '#d4dcd0',
    surface: '#eef2ea',
    ink: '#1c241c',
  },
  {
    id: 'system',
    label: 'System',
    color: 'linear-gradient(135deg, #dfd7c9 50%, #24221e 50%)',
    ground: 'linear-gradient(135deg, #ded7c9 50%, #24221e 50%)',
    surface: 'linear-gradient(135deg, #f5f0e6 50%, #33302a 50%)',
    ink: '#585148',
  },
];

export const accents = [
  { id: 'tangerine', label: 'Tangerine', color: '#c5480f' },
  { id: 'sage', label: 'Sage', color: '#43663b' },
  { id: 'terracotta', label: 'Terracotta', color: '#a64628' },
  { id: 'teal', label: 'Teal', color: '#25665a' },
];

export function getPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const merged = { ...defaults, ...raw };
    // Support legacy stored shape where transparency > 0 implied enabled without transparencyEnabled flag
    if (raw.transparency !== undefined && raw.transparencyEnabled === undefined) {
      merged.transparencyEnabled = Number(raw.transparency) > 0;
      if (Number(raw.transparency) === 0) merged.transparency = defaults.transparency;
    }
    return merged;
  } catch {
    return { ...defaults };
  }
}

export function isMotionEnabled() {
  const mode = document.documentElement.dataset.motion || 'on';
  if (mode === 'off') return false;
  if (mode === 'system') {
    return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return true;
}

function srgbLinear(channel) {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(r, g, b) {
  return 0.2126 * srgbLinear(r) + 0.7152 * srgbLinear(g) + 0.0722 * srgbLinear(b);
}

function contrast(lumA, lumB) {
  const hi = Math.max(lumA, lumB);
  const lo = Math.min(lumA, lumB);
  return (hi + 0.05) / (lo + 0.05);
}

export function computeCustomAccent(hexColor) {
  const hex = hexColor.replace('#', '');
  const r = parseInt(hex.slice(0, 2), 16) || 0;
  const g = parseInt(hex.slice(2, 4), 16) || 0;
  const b = parseInt(hex.slice(4, 6), 16) || 0;
  const lum = relativeLuminance(r, g, b);
  const whiteContrast = contrast(1.0, lum);
  const darkContrast = contrast(lum, relativeLuminance(24, 20, 16));
  const onAccent = whiteContrast >= darkContrast ? '#ffffff' : '#181410';
  const strong = `#${[r, g, b].map(c => Math.max(0, Math.round(c * 0.72)).toString(16).padStart(2, '0')).join('')}`;
  return { accent: `#${hex}`, strong, onAccent };
}

export function applyPrefs(next, save = true) {
  const merged = { ...defaults, ...next };
  const clampedTransparency = Math.min(60, Math.max(0, Number(merged.transparency) || 0));
  const rawDepth = Number(merged.depth);
  const clampedDepth = Math.min(4, Math.max(0, Number.isFinite(rawDepth) ? rawDepth : defaults.depth));
  const effectiveTransparency = merged.transparencyEnabled ? clampedTransparency : 0;

  const prefs = {
    theme: themes.some(t => t.id === merged.theme) ? merged.theme : defaults.theme,
    accent: merged.accent || defaults.accent,
    motion: ['on', 'off', 'system'].includes(merged.motion) ? merged.motion : defaults.motion,
    transparencyEnabled: Boolean(merged.transparencyEnabled) && clampedTransparency > 0,
    transparency: clampedTransparency,
    depth: clampedDepth,
    clockFormat: ['auto', '12h', '24h'].includes(merged.clockFormat) ? merged.clockFormat : defaults.clockFormat,
  };

  const root = document.documentElement;
  root.dataset.theme = prefs.theme;
  root.dataset.accent = prefs.accent.startsWith('#') ? 'custom' : prefs.accent;
  root.dataset.motion = prefs.motion;
  root.dataset.transparency = String(effectiveTransparency);
  root.dataset.depth = String(prefs.depth);
  root.dataset.clockFormat = prefs.clockFormat;

  root.style.setProperty('--transparency-num', String(effectiveTransparency));
  root.style.setProperty('--transparency', `${effectiveTransparency}%`);
  root.style.setProperty('--depth', `${prefs.depth}px`);

  if (prefs.accent.startsWith('#') && /^#[0-9a-fA-F]{6}$/.test(prefs.accent)) {
    const derived = computeCustomAccent(prefs.accent);
    root.style.setProperty('--accent', derived.accent);
    root.style.setProperty('--accent-strong', derived.strong);
    root.style.setProperty('--accent-text', derived.strong);
    root.style.setProperty('--on-accent', derived.onAccent);
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-strong');
    root.style.removeProperty('--accent-text');
    root.style.removeProperty('--on-accent');
  }

  if (save) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  }
  return prefs;
}
