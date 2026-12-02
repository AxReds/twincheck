// DOM helpers. Text is always inserted as text nodes (never innerHTML).
// Every visible string must come from t(...) or from data (paths, values).
import { t, fmt } from './i18n.js';

const listeners = new WeakMap();
const availabilityGuards = new WeakSet();
const validations = new WeakMap();
const fieldErrors = new WeakMap();
const intentClasses = ['primary', 'secondary', 'danger', 'icon'];

function buttonClass(value = '') {
  const classes = new Set(String(value).split(/\s+/).filter(Boolean));
  if (classes.has('icon-button')) classes.add('icon');
  if (classes.has('danger-outline')) classes.add('danger');
  if (!intentClasses.some((name) => classes.has(name))) classes.add('secondary');
  return [...classes].join(' ');
}

function styleProperty(name) {
  return name.startsWith('--') ? name : name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
}

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = tag === 'button' ? buttonClass(v) : v;
    else if (k.startsWith('on') && typeof v === 'function') {
      const event = k.slice(2).toLowerCase();
      el.addEventListener(event, v);
      if (!listeners.has(el)) listeners.set(el, {});
      listeners.get(el)[event] = v;
    }
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k === 'style' && typeof v === 'object') {
      for (const [name, value] of Object.entries(v)) el.style.setProperty(styleProperty(name), value);
    }
    else el.setAttribute(k, v === true ? '' : v);
  }
  if (tag === 'button' && !el.className) el.className = 'secondary';
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    if (el.tagName === 'CODE' && typeof c === 'string' && c.includes('/')) {
      const parts = c.split('/');
      parts.forEach((part, index) => {
        el.appendChild(h('span', { class: 'path-component' }, part + (index < parts.length - 1 ? '/' : '')));
        if (index < parts.length - 1) el.appendChild(document.createElement('wbr'));
      });
      continue;
    }
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export function mount(el, ...children) { clear(el); append(el, children); return el; }

export function svg(tag, attrs, children = []) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  for (const child of children) element.append(child instanceof Node ? child : document.createTextNode(child));
  return element;
}

function reconcile(current, next) {
  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
    current.replaceWith(next);
    return;
  }
  if (current.nodeType === Node.TEXT_NODE) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
    return;
  }
  // CSSOM writes remain CSP-safe; copying a serialized style attribute does not.
  for (const name of [...current.style]) if (!next.style.getPropertyValue(name)) current.style.removeProperty(name);
  for (const name of next.style) current.style.setProperty(name, next.style.getPropertyValue(name), next.style.getPropertyPriority(name));
  const runtimeAttribute = (name) => name === 'style' || (name === 'open' && current.tagName === 'DETAILS');
  for (const attr of [...current.attributes]) if (!runtimeAttribute(attr.name) && !next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
  for (const attr of next.attributes) if (!runtimeAttribute(attr.name) && current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
  const oldEvents = listeners.get(current) || {};
  const newEvents = listeners.get(next) || {};
  for (const [event, fn] of Object.entries(oldEvents)) current.removeEventListener(event, fn);
  for (const [event, fn] of Object.entries(newEvents)) current.addEventListener(event, fn);
  listeners.set(current, newEvents);
  const oldChildren = [...current.childNodes], newChildren = [...next.childNodes];
  newChildren.forEach((child, index) => {
    if (oldChildren[index]) reconcile(oldChildren[index], child);
    else current.appendChild(child);
  });
  oldChildren.slice(newChildren.length).forEach((child) => child.remove());
  if (current !== document.activeElement) {
    if (current.matches('input, select, textarea') && current.value !== next.value) current.value = next.value;
    if (current.matches('input') && current.checked !== next.checked) current.checked = next.checked;
  }
}

export function dataView(container) {
  let previous = null;
  return (data, render) => {
    const signature = JSON.stringify(data);
    if (signature === previous) return false;
    const next = h(container.tagName, {}, render(data));
    const scroll = window.scrollY;
    const positions = [container, ...container.querySelectorAll('*')]
      .filter((node) => node.scrollTop || node.scrollLeft)
      .map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft }));
    const oldChildren = [...container.childNodes], newChildren = [...next.childNodes];
    newChildren.forEach((child, index) => {
      if (oldChildren[index]) reconcile(oldChildren[index], child);
      else container.appendChild(child);
    });
    oldChildren.slice(newChildren.length).forEach((child) => child.remove());
    window.scrollTo(0, scroll);
    for (const { node, top, left } of positions) {
      node.scrollTop = top;
      node.scrollLeft = left;
    }
    previous = signature;
    return true;
  };
}

export function field(labelKey, input, hintKey) {
  const id = 'f' + Math.random().toString(36).slice(2, 9);
  const control = input.querySelector('[role="combobox"], input:not([type="checkbox"]):not([type="radio"]), select, textarea') || input;
  control.id = control.id || id;
  if (control.matches('input:not([type="checkbox"]):not([type="radio"]), select, textarea') && !validations.has(control)) {
    bindFieldValidation(control, (value) => control.required && !value.trim() ? t('validation.required') :
      control.validity && !control.validity.valid ? t('validation.invalid') : '');
  }
  if (input.matches('input[type="checkbox"]')) {
    return h('div', { class: 'field checkbox-field' },
      h('label', { for: input.id }, input, t(labelKey)),
      hintKey ? h('small', { class: 'hint' }, t(hintKey)) : null);
  }
  return h('div', { class: 'field' + (input.classList.contains('library-scope') ? ' scope-field' : ''), hidden: input.hidden },
    h('label', { for: control.id }, t(input.classList.contains('library-scope') ? 'library.scope' : labelKey)),
    input, hintKey ? h('small', { class: 'hint' }, t(hintKey)) : null);
}

export function clearFieldError(input) {
  const error = fieldErrors.get(input);
  if (!error) return;
  error.remove();
  const described = (input.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== error.id);
  if (described.length) input.setAttribute('aria-describedby', described.join(' '));
  else input.removeAttribute('aria-describedby');
  input.removeAttribute('aria-invalid');
  fieldErrors.delete(input);
}

export function fieldError(input, message, { clear = false, focus = false } = {}) {
  clearFieldError(input);
  if (clear) input.value = '';
  if (!message) return;
  const error = h('small', { class: 'field-error', id: 'error-' + Math.random().toString(36).slice(2), role: 'alert' },
    h('span', { class: 'field-error-icon', 'aria-hidden': 'true' }, '⊗'), ' ', message);
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), error.id].filter(Boolean).join(' '));
  const wrapper = input.closest('.field');
  if (wrapper) wrapper.appendChild(error);
  else input.after(error);
  fieldErrors.set(input, error);
  if (focus) input.focus();
}

export function bindFieldValidation(input, validate) {
  validations.set(input, validate);
  if (!input.dataset.fieldValidation) {
    input.dataset.fieldValidation = 'true';
    input.addEventListener('blur', () => {
      if (!input.value) { clearFieldError(input); return; }
      const message = validations.get(input)(input.value, input);
      if (message) fieldError(input, message);
      else clearFieldError(input);
    });
    input.addEventListener('input', () => {
      if (fieldErrors.has(input) && !validations.get(input)(input.value, input)) clearFieldError(input);
    });
  }
  return {
    validate: ({ submit = false } = {}) => {
      if (!submit && !input.value) return true;
      const message = validations.get(input)(input.value, input);
      if (message) fieldError(input, message);
      else clearFieldError(input);
      return !message;
    },
    clear: () => clearFieldError(input),
    error: (message, options) => fieldError(input, message, options),
  };
}

export function validateFields(...inputs) {
  let first = null;
  for (const input of inputs.flat(Infinity)) {
    if (!input || input.disabled || input.readOnly || !validations.has(input)) continue;
    const message = validations.get(input)(input.value, input);
    if (message) { fieldError(input, message); first ||= input; }
    else clearFieldError(input);
  }
  first?.focus();
  return !first;
}

export function button(labelKey, onClick, cls = 'secondary', params) {
  return h('button', { type: 'button', class: 'btn ' + cls, onclick: onClick }, t(labelKey, params));
}

export function actionAvailability(control, enabled, reason) {
  control.setAttribute('aria-disabled', String(!enabled));
  control.title = enabled ? '' : reason;
  control.setAttribute('aria-description', control.title);
  if ('disabled' in control) control.disabled = !enabled;
  else {
    control.setAttribute('role', 'button');
    control.tabIndex = 0;
    if (!enabled) control.removeAttribute('href');
  }
  if (!availabilityGuards.has(control)) {
    control.addEventListener('click', (event) => {
      if (control.getAttribute('aria-disabled') === 'true') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    availabilityGuards.add(control);
  }
  return control;
}

export function badge(text, kind = '') { return h('span', { class: 'badge ' + kind }, text); }

export function instant(iso) {
  return h('time', { datetime: iso || undefined, title: fmt.dateTooltip(iso) }, fmt.date(iso));
}

export function progress(done, total) {
  const pct = total > 0 ? Math.min(100, Math.round((100 * done) / total)) : null;
  const bar = h('div', { class: 'progress' + (pct === null ? ' indeterminate' : ''), role: 'progressbar',
    'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': pct === null ? undefined : String(pct) },
  h('div', { class: 'bar', style: { inlineSize: pct === null ? '30%' : pct + '%' } }));
  return bar;
}

export function table(headKeys, rows) {
  if (!rows.length) return h('p', { class: 'empty-state muted' }, t('common.empty_list'));
  return h('div', { class: 'table-wrap', tabindex: '0' }, h('table', {},
    h('thead', {}, h('tr', {}, headKeys.map((k) => h('th', { scope: 'col' }, k ? t(k) : '')))),
    h('tbody', {}, rows)));
}

export function modal({ titleKey, body, confirmKey = 'common.confirm', cancelKey = 'common.cancel', danger = false, requireCheckKey, onConfirm }) {
  return new Promise((resolve) => {
    const previous = document.activeElement;
    const titleId = 'dialog-' + Math.random().toString(36).slice(2);
    const check = requireCheckKey ? h('input', { type: 'checkbox' }) : null;
    const ok = h('button', { type: 'button', class: 'btn ' + (danger ? 'danger solid' : 'primary') }, t(confirmKey));
    const close = (v) => { overlay.remove(); if (previous?.isConnected) previous.focus(); resolve(v); };
    const available = () => actionAvailability(ok, !check || check.checked, t(requireCheckKey || 'validation.pending'));
    available();
    if (check) check.addEventListener('change', available);
    // Validate on submit, before blur errors can move the action under a pointer.
    ok.addEventListener('mousedown', (event) => event.preventDefault());
    ok.addEventListener('click', async () => {
      if (body.querySelectorAll && !validateFields(...body.querySelectorAll('input, select, textarea'))) return;
      actionAvailability(ok, false, t('validation.pending'));
      try {
        if (!onConfirm || await onConfirm()) close(true);
      } catch (e) { toast(e.message, 'error'); }
      finally { if (ok.isConnected) available(); }
    });
    const overlay = h('div', { class: 'modal-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      h('div', { class: 'modal' },
        h('h2', { id: titleId }, t(titleKey)),
        h('div', { class: 'modal-body' }, body),
        check ? h('label', { class: 'check' }, check, ' ', t(requireCheckKey)) : null,
        h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn secondary',
          onmousedown: (event) => event.preventDefault(), onclick: () => close(false) }, t(cancelKey)), ok)));
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target.matches('input:not([type="checkbox"]):not([type="radio"])')) {
        event.preventDefault();
        if (!ok.disabled) ok.click();
      }
    });
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(false); }
      if (e.key === 'Tab') {
        const controls = [...overlay.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]')]
          .filter((node) => node.getClientRects().length);
        if (e.shiftKey && document.activeElement === controls[0]) { e.preventDefault(); controls.at(-1)?.focus(); }
        else if (!e.shiftKey && document.activeElement === controls.at(-1)) { e.preventDefault(); controls[0]?.focus(); }
      }
    });
    document.body.appendChild(overlay);
    (onConfirm ? overlay.querySelector('input, select, textarea') || ok : ok).focus();
  });
}

let toastBox;
export function toast(text, kind = 'info') {
  kind = ({ success: 'ok', warning: 'warn' })[kind] || kind;
  if (!['ok', 'info', 'warn', 'error'].includes(kind)) kind = 'info';
  if (!toastBox?.isConnected) { toastBox = h('div', { class: 'toasts' }); document.body.appendChild(toastBox); }
  let timer = null, remaining = 6000, started = 0, hovered = false, focused = false;
  const dismiss = () => { clearTimeout(timer); el.remove(); };
  const pause = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; remaining = Math.max(0, remaining - (performance.now() - started)); }
  };
  const resume = () => {
    if (hovered || focused || timer !== null || !['ok', 'info'].includes(kind)) return;
    started = performance.now(); timer = setTimeout(dismiss, remaining);
  };
  const close = h('button', { type: 'button', class: 'icon toast-close', title: t('common.close'),
    'aria-label': t('common.close'), onclick: dismiss }, h('span', { 'aria-hidden': 'true' }, '×'));
  const el = h('div', { class: 'toast ' + kind, role: kind === 'error' ? 'alert' : 'status',
    'aria-live': kind === 'error' ? 'assertive' : 'polite', 'aria-atomic': 'true' },
    h('span', { class: 'toast-icon', 'aria-hidden': 'true' }, { ok: '✓', info: 'ⓘ', warn: '⚠', error: '⊗' }[kind]),
    h('div', {}, h('strong', { class: 'toast-title' }, t('toast.' + kind)), h('div', { class: 'toast-message' }, text)), close);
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
