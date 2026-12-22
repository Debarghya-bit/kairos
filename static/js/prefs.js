const STORAGE_KEY = 'routine.prefs';

export const defaults = {
  theme: 'clay',
  accent: 'tangerine',
  motion: 'on',
  glass: 'off',
  glassBackdrop: 'ambient',
  transparencyEnabled: false,
  transparency: 24,
  depth: 0,
  clockFormat: 'auto',
};

export const themes = [
  {
    id: 'clay',
    label: 'Clay',
    color: '#ece7dd',
    ground: '#f5f2ec',
    surface: '#fdfcf9',
    ink: '#1f1b16',
  },
  {
    id: 'graphite',
    label: 'Graphite',
    color: '#1b1b1d',
    ground: '#141415',
    surface: '#1b1b1d',
    ink: '#ededed',
  },
  {
    id: 'paper',
    label: 'Paper',
    color: '#e6dac3',
    ground: '#f1e8d6',
    surface: '#faf4e7',
    ink: '#2d2217',
  },
  {
    id: 'sage',
    label: 'Sage',
    color: '#e0e6dc',
    ground: '#eef1eb',
    surface: '#fafbf8',
    ink: '#1c241c',
  },
  {
    id: 'system',
    label: 'System',
    color: 'linear-gradient(135deg, #ece7dd 50%, #1b1b1d 50%)',
    ground: 'linear-gradient(135deg, #f5f2ec 50%, #141415 50%)',
    surface: 'linear-gradient(135deg, #fdfcf9 50%, #1b1b1d 50%)',
    ink: '#585148',
  },
];

export const accents = [
  { id: 'tangerine', label: 'Tangerine', color: '#c5480f' },
  { id: 'sage', label: 'Sage', color: '#43663b' },
  { id: 'terracotta', label: 'Terracotta', color: '#a64628' },
  { id: 'teal', label: 'Teal', color: '#25665a' },
];

export const GLASS_STYLES = ['off', 'frosted', 'clear'];
export const GLASS_BACKDROPS = ['ambient', 'desktop'];
export const GLASS_MAX = 60;

/**
 * Glass material for a style and intensity (0-60). Frosted is milky with a heavy
 * blur; clear is mostly see-through with a light blur and brighter edges.
 * Keep in step with the copy inlined in templates/base.html.
 */
export function glassMaterial(glass, intensity) {
  const t = Math.min(GLASS_MAX, Math.max(0, Number(intensity) || 0)) / GLASS_MAX;
  if (glass === 'frosted') return { alpha: Math.round(86 - 28 * t), blur: Math.round(18 + 16 * t), saturate: 170 };
  if (glass === 'clear') return { alpha: Math.round(44 - 30 * t), blur: Math.round(3 + 5 * t), saturate: 140 };
  return { alpha: 100, blur: 0, saturate: 100 };
}

/** True when this page runs inside the Kairos desktop window (Edge WebView2 exposes chrome.webview). */
export function isDesktopShell() {
  return Boolean(window.chrome?.webview);
}

export function getPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const merged = { ...defaults, ...raw };
    // Support legacy stored shape where transparency > 0 implied enabled without transparencyEnabled flag
    if (raw.transparency !== undefined && raw.transparencyEnabled === undefined) {
      merged.transparencyEnabled = Number(raw.transparency) > 0;
      if (Number(raw.transparency) === 0) merged.transparency = defaults.transparency;
    }
    // The first look shipped with 4px deep buttons. Drop that old default once; a depth picked later is kept.
    if (raw.look !== 2 && raw.depth === 4) merged.depth = defaults.depth;
    // Before glass styles existed, "transparency on" meant a frosted surface.
    if (raw.glass === undefined) merged.glass = merged.transparencyEnabled ? 'frosted' : 'off';
    if (!accents.some(a => a.id === merged.accent) && !/^#[0-9a-fA-F]{6}$/.test(merged.accent || '')) {
      merged.accent = defaults.accent;
    }
    return merged;
  } catch {
    return { ...defaults };
  }
}

function isDarkTheme(theme) {
  if (theme === 'graphite') return true;
  if (theme === 'system') return window.matchMedia('(prefers-color-scheme: dark)').matches;
  return false;
}

let nativeBackdropSent = '';
let nativeBackdropPending = null;

/** Ask the desktop window for (or to drop) the Windows acrylic backdrop. */
function syncNativeBackdrop(prefs) {
  if (!isDesktopShell()) return;
  const mode = prefs.glass !== 'off' && prefs.glassBackdrop === 'desktop' ? 'acrylic' : 'none';
  const dark = isDarkTheme(prefs.theme);
  const key = `${mode}:${dark}`;
  const send = () => {
    const api = window.pywebview?.api;
    if (!api?.set_backdrop) return false;
    if (key === nativeBackdropSent) return true;
    nativeBackdropSent = key;
    api.set_backdrop(mode, dark).then(ok => {
      if (mode === 'acrylic' && !ok) {
        // Older Windows: no acrylic. Fall back to the in-page ambient backdrop.
        nativeBackdropSent = '';
        document.documentElement.dataset.glassBackdrop = 'ambient';
      }
    }).catch(() => { nativeBackdropSent = ''; });
    return true;
  };
  if (send()) return;
  if (nativeBackdropPending) window.removeEventListener('pywebviewready', nativeBackdropPending);
  nativeBackdropPending = () => { nativeBackdropPending = null; send(); };
  window.addEventListener('pywebviewready', nativeBackdropPending, { once: true });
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
  const clampedTransparency = Math.min(GLASS_MAX, Math.max(0, Number(merged.transparency) || 0));
  const rawDepth = Number(merged.depth);
  const clampedDepth = Math.min(4, Math.max(0, Number.isFinite(rawDepth) ? rawDepth : defaults.depth));
  const glass = GLASS_STYLES.includes(merged.glass) ? merged.glass : defaults.glass;
  const glassBackdrop = GLASS_BACKDROPS.includes(merged.glassBackdrop) ? merged.glassBackdrop : defaults.glassBackdrop;
  const effectiveTransparency = glass !== 'off' ? clampedTransparency : 0;

  const prefs = {
    look: 2,
    theme: themes.some(t => t.id === merged.theme) ? merged.theme : defaults.theme,
    // Only a preset id or a #rrggbb colour: the value is written into settings markup.
    accent: accents.some(a => a.id === merged.accent) || /^#[0-9a-fA-F]{6}$/.test(merged.accent || '')
      ? merged.accent
      : defaults.accent,
    motion: ['on', 'off', 'system'].includes(merged.motion) ? merged.motion : defaults.motion,
    glass,
    glassBackdrop,
    transparencyEnabled: glass !== 'off',
    transparency: clampedTransparency,
    depth: clampedDepth,
    clockFormat: ['auto', '12h', '24h'].includes(merged.clockFormat) ? merged.clockFormat : defaults.clockFormat,
  };

  const root = document.documentElement;
  root.dataset.theme = prefs.theme;
  root.dataset.accent = prefs.accent.startsWith('#') ? 'custom' : prefs.accent;
  root.dataset.motion = prefs.motion;
  root.dataset.glass = glass;
  root.dataset.glassBackdrop = glass !== 'off' && glassBackdrop === 'desktop' && isDesktopShell() ? 'desktop' : 'ambient';
  root.dataset.depth = String(prefs.depth);
  root.dataset.clockFormat = prefs.clockFormat;

  root.style.setProperty('--transparency-num', String(effectiveTransparency));
  root.style.setProperty('--transparency', `${effectiveTransparency}%`);
  root.style.setProperty('--depth', `${prefs.depth}px`);
  if (glass === 'off') {
    root.style.removeProperty('--surface-alpha');
    root.style.removeProperty('--blur');
    root.style.removeProperty('--glass-saturate');
  } else {
    const material = glassMaterial(glass, clampedTransparency);
    root.style.setProperty('--surface-alpha', `${material.alpha}%`);
    root.style.setProperty('--blur', `${material.blur}px`);
    root.style.setProperty('--glass-saturate', `${material.saturate}%`);
  }
  syncNativeBackdrop(prefs);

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
