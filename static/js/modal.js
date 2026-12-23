let previousFocus = null;

function focusableControls(modal) {
  return [
    ...modal.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    ),
  ].filter(el => el.offsetParent !== null);
}

export function initModals() {
  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-modal]');
    if (trigger) {
      openModal(`${trigger.dataset.modal}-modal`);
      return;
    }
    if (event.target.closest('[data-action="close-modal"]') || event.target.id === 'modal-backdrop') {
      closeOpenModal();
    }
  });

  document.addEventListener('keydown', event => {
    const modal = document.querySelector('dialog[open]');
    if (!modal) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeOpenModal();
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = focusableControls(modal);
    if (!controls.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
}

export function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal || modal.open) return;
  previousFocus = document.activeElement;
  document.body.classList.add('has-modal');
  modal.showModal();
  (modal.querySelector('[autofocus]') || modal.querySelector('button, input, select, [tabindex]'))?.focus();
}

export function closeOpenModal() {
  const modal = document.querySelector('dialog[open]');
  if (!modal || modal.hasAttribute('data-required')) return;
  modal.close();
  document.body.classList.remove('has-modal');
  previousFocus?.focus?.();
}