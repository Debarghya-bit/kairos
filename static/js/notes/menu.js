import { escapeHtml } from '../text.js';

/** Right-click menu for the file list. Items are {label, run, danger}, or null for a line. */
export function createContextMenu(root) {
  const menu = document.createElement('div');
  menu.className = 'surface notes-dropdown-menu notes-context-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  root.append(menu);
  let items = [];
  let opener = null;

  const close = (refocus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    if (refocus) opener?.focus();
  };

  const open = (x, y, nextItems, from = null) => {
    items = nextItems;
    opener = from;
    menu.innerHTML = items
      .map((item, i) => (item
        ? `<button type="button" class="keycap mini-keycap notes-menu-item${item.danger ? ' is-danger' : ''}" role="menuitem" data-menu-idx="${i}">${escapeHtml(item.label)}</button>`
        : '<hr>'))
      .join('');
    menu.hidden = false;
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8))}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });
  };

  menu.addEventListener('click', e => {
    const btn = e.target.closest('[data-menu-idx]');
    if (!btn) return;
    close();
    items[Number(btn.dataset.menuIdx)].run();
  });
  menu.addEventListener('keydown', e => {
    const buttons = [...menu.querySelectorAll('button')];
    const at = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') buttons[(at + 1) % buttons.length].focus();
    else if (e.key === 'ArrowUp') buttons[(at - 1 + buttons.length) % buttons.length].focus();
    else if (e.key === 'Escape' || e.key === 'Tab') close(true);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  document.addEventListener('pointerdown', e => { if (!menu.contains(e.target)) close(); });
  document.addEventListener('scroll', () => close(), true);
  window.addEventListener('resize', () => close());

  return { open, close };
}
