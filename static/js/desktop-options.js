/** Settings → Desktop: what Kairos does outside its window. Only the desktop app has it (windows/tray.py). */
const card = () => document.querySelector('[data-desktop-card]');

function show(options) {
  const root = card();
  if (!root) return;
  root.querySelectorAll('[data-desktop-option]').forEach(box => {
    box.checked = options[box.dataset.desktopOption];
    box.disabled = false;
  });
  root.querySelector('[data-desktop-hotkey]').textContent = options.hotkey_label;
  root.querySelector('[data-desktop-error]').textContent = options.hotkey ? options.hotkey_error : '';
}

export async function syncDesktopOptions() {
  const api = window.pywebview?.api;
  if (card() && api?.desktop_options) show(await api.desktop_options());
}

export function initDesktopOptions() {
  document.addEventListener('change', async event => {
    const name = event.target.dataset?.desktopOption;
    if (name) show(await window.pywebview.api.set_desktop_option(name, event.target.checked));
  });
}
