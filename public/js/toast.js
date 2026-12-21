/* Nearby — tiny toast notifications */
(function () {
  'use strict';

  const container = () => document.getElementById('toasts');

  function toast(message, type = 'info', duration = 3200) {
    const host = container();
    if (!host) return;
    const icons = { info: 'ℹ️', ok: '✅', warn: '⚠️', error: '⛔' };
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');

    const ico = document.createElement('span');
    ico.className = 'toast-ico';
    ico.textContent = icons[type] || icons.info;

    const text = document.createElement('span');
    text.textContent = message;

    el.append(ico, text);
    host.appendChild(el);

    const remove = () => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 220);
    };
    const timer = setTimeout(remove, duration);
    el.addEventListener('click', () => {
      clearTimeout(timer);
      remove();
    });
  }

  window.toast = toast;
})();
