import { h, svg, mount, toast, actionAvailability } from './dom.js';
import { t } from './i18n.js';
import { post } from './api.js';

const system = matchMedia('(prefers-color-scheme: dark)');
const choices = ['auto', 'light', 'dark'];
let user = null;
let saving = false;
let pendingLoginTheme;

function storedTheme() {
  const cookie = document.cookie.match(/(?:^|; )tc_theme=(auto|light|dark)(?:;|$)/)?.[1];
  if (cookie) return cookie;
  try {
    const value = localStorage.getItem('tc_theme');
    return choices.includes(value) ? value : 'auto';
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    console.warn('THEME_STORAGE_UNAVAILABLE', error.name);
    return 'auto';
  }
}

let preference = storedTheme();
const effectiveTheme = () => preference === 'auto' ? (system.matches ? 'dark' : 'light') : preference;

function updateControl(control) {
  actionAvailability(control, !saving, t('validation.pending'));
  if (control.classList.contains('theme-select')) control.value = preference;
  else {
    const dark = effectiveTheme() === 'dark';
    const label = t(dark ? 'theme.to_light' : 'theme.to_dark');
    control.setAttribute('aria-label', label);
    control.title = saving ? t('validation.pending') : label;
    const shape = dark
      ? [svg('circle', { cx: 12, cy: 12, r: 4 }), svg('path', { d: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5' })]
      : [svg('path', { d: 'M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z' })];
    mount(control, svg('svg', { class: 'nav-icon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' }, shape));
  }
}

function apply() {
  document.documentElement.dataset.theme = effectiveTheme();
  document.querySelectorAll('.theme-select, .theme-toggle').forEach(updateControl);
}

function rememberTheme(value) {
  document.cookie = `tc_theme=${value}; Path=/; Max-Age=31536000; SameSite=Strict`;
  try { localStorage.setItem('tc_theme', value); }
  catch (error) {
    if (!(error instanceof DOMException)) throw error;
    console.warn('THEME_STORAGE_UNAVAILABLE', error.name);
    toast(t('theme.storage_unavailable'), 'error');
  }
}

export function setThemeUser(value) {
  user = value;
  const unsavedLoginChoice = value && pendingLoginTheme && value.theme !== pendingLoginTheme ? pendingLoginTheme : null;
  preference = value ? (pendingLoginTheme || (choices.includes(value.theme) ? value.theme : 'auto')) : storedTheme();
  if (value) { value.theme = preference; pendingLoginTheme = undefined; rememberTheme(preference); }
  apply();
  if (unsavedLoginChoice) post('/api/me/theme', { theme: unsavedLoginChoice }).catch((error) => toast(error.message, 'error'));
}

export function loginThemePreference() { return pendingLoginTheme; }

async function changeTheme(value) {
  if (saving) return;
  preference = value;
  rememberTheme(value);
  if (!user) pendingLoginTheme = value;
  saving = true;
  apply();
  const currentUser = user;
  try {
    if (currentUser) await post('/api/me/theme', { theme: value });
    if (user !== currentUser) return;
    if (currentUser) currentUser.theme = value;
  } catch (error) { toast(error.message, 'error'); }
  finally { saving = false; apply(); }
}

export function themeSelect() {
  const control = h('select', { class: 'theme-select', 'aria-label': t('theme.label') },
    choices.map((choice) => h('option', { value: choice }, t('theme.' + choice))));
  control.addEventListener('change', () => changeTheme(control.value));
  updateControl(control);
  return control;
}

export function themeToggle() {
  const control = h('button', { type: 'button', class: 'btn icon theme-toggle' });
  control.addEventListener('click', () => changeTheme(effectiveTheme() === 'dark' ? 'light' : 'dark'));
  updateControl(control);
  return control;
}

system.addEventListener('change', () => { if (preference === 'auto') apply(); });
apply();
