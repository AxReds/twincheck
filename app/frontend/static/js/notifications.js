// Shared placements for transient feedback and page-state notes.
import { h, warningIcon } from './dom.js';
import { t } from './i18n.js';

export const NOTIFICATION_DURATION = 7000;
let toastBox;

export function inlineNote(...content) {
  return h('div', { class: 'inline-note', role: 'status' }, ...content);
}

export function pageHeader({ titleKey, helpKey, scope, notes = [], actions } = {}) {
  return h('div', { class: 'page-header' },
    titleKey ? h('div', { class: 'page-heading' }, h('h1', {}, t(titleKey)),
      helpKey ? h('p', { class: 'intro muted' }, t(helpKey)) : null, actions) : null,
    h('div', { class: 'page-header-row' }, scope,
      h('div', { class: 'header-note-slot' }, notes)));
}

export function dialogMessage(container, text, kind = 'error') {
  let slot = container.querySelector(':scope > .dialog-feedback');
  if (!slot) { slot = h('div', { class: 'dialog-message-slot dialog-feedback' }); container.appendChild(slot); }
  const message = h('p', { class: 'context-message ' + kind, role: kind === 'error' ? 'alert' : 'status' }, text);
  slot.replaceChildren(message);
  return message;
}

export function toast(text, kind = 'info', { global = false } = {}) {
  kind = ({ success: 'ok', warning: 'warn' })[kind] || kind;
  if (!['ok', 'info', 'warn', 'error'].includes(kind)) kind = 'info';
  const dialog = [...document.querySelectorAll('.modal-overlay .modal')].at(-1);
  const wizards = [...document.querySelectorAll('.wizard-step')].filter((node) => !node.closest('[hidden]') &&
    !node.querySelector('.wizard-step') && node.getClientRects().length);
  const wizard = document.activeElement?.closest('.wizard-step') || (wizards.length === 1 ? wizards[0] : null);
  if (!global && kind === 'error' && (dialog || wizard)) return dialogMessage(dialog || wizard, text, kind);
  if (!toastBox?.isConnected) {
    toastBox = h('div', { class: 'toasts', 'aria-label': t('toast.info') });
    document.body.appendChild(toastBox);
  }
  let timer = null, remaining = NOTIFICATION_DURATION, started = 0, hovered = false, focused = false;
  const dismiss = () => { clearTimeout(timer); timer = null; el.remove(); };
  const progress = ['ok', 'info'].includes(kind)
    ? h('div', { class: 'toast-progress', 'aria-hidden': 'true' }) : null;
  const pause = () => {
    if (timer !== null) {
      clearTimeout(timer); timer = null;
      remaining = Math.max(0, remaining - (performance.now() - started));
    }
    if (progress) progress.style.animationPlayState = 'paused';
  };
  const resume = () => {
    if (hovered || focused || timer !== null || !progress) return;
    started = performance.now();
    progress.style.animationPlayState = 'running';
    timer = setTimeout(dismiss, remaining);
  };
  const close = h('button', { type: 'button', class: 'icon toast-close', title: t('common.close'),
    'aria-label': t('common.close'), onclick: dismiss }, h('span', { 'aria-hidden': 'true' }, '×'));
  const el = h('div', { class: 'toast ' + kind, role: kind === 'error' ? 'alert' : 'status',
    'aria-live': kind === 'error' ? 'assertive' : 'polite', 'aria-atomic': 'true' },
    kind === 'warn' ? warningIcon() :
      h('span', { class: 'toast-icon', 'aria-hidden': 'true' }, { ok: '✓', info: 'ⓘ', error: '⊗' }[kind]),
    h('div', {}, h('strong', { class: 'toast-title' }, t('toast.' + kind)), h('div', { class: 'toast-message' }, text)), close,
    progress);
  if (progress) progress.style.animationDuration = NOTIFICATION_DURATION + 'ms';
  el.addEventListener('mouseenter', () => { hovered = true; pause(); });
  el.addEventListener('mouseleave', () => { hovered = false; resume(); });
  el.addEventListener('focusin', () => { focused = true; pause(); });
  el.addEventListener('focusout', (event) => { if (!el.contains(event.relatedTarget)) { focused = false; resume(); } });
  el.addEventListener('toast-dismiss', dismiss);
  while (toastBox.children.length >= 3) toastBox.firstElementChild.dispatchEvent(new Event('toast-dismiss'));
  toastBox.appendChild(el);
  resume();
  return el;
}
