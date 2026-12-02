// Application shell: boot, fixed header with live system metrics, navigation, router.
import { h, mount, clear, toast, dataView } from './dom.js';
import { t, fmt, setLanguage, listLocales, browserLanguage, onLanguage } from './i18n.js';
import { get, post, setCsrf, cancelReads, setDatabaseNamespace } from './api.js';
import { poll, stopPolling, resumePolling, databaseNotice, refreshBlocked, langSelect, setPreferenceUser, observeJobs, resetJobProgress, resetPageFilters, restorePageFilters, pageHeader } from './components.js';
import { setThemeUser, themeSelect, themeToggle } from './theme.js';
import { icon } from './icons.js';
import { renderSetup } from './views/setup.js';
import { renderLogin } from './views/login.js';
import * as tool from './views/tool.js';
import * as review from './views/review.js';
import * as admin from './views/admin.js';
import * as transferView from './views/transfer.js';

export const state = { boot: null, user: null, locales: [], perms: {}, stopMetrics: null, view: null, scanPath: null };
const root = document.getElementById('app');

const ROUTES = [
  [/^#\/?$/, () => tool.home], [/^#\/home(?:\?.*)?$/, () => tool.home], [/^#\/analyze(?:\?.*)?$/, () => tool.scan],
  [/^#\/duplicates(?:\?.*)?$/, () => tool.duplicates], [/^#\/metadata(?:\/(review))?(?:\?.*)?$/, () => tool.metadata],
  [/^#\/metadata\/review\/(\d+)(?:\?.*)?$/, () => review.item], [/^#\/organize(?:\?.*)?$/, () => tool.organize], [/^#\/plans\/(\d+)(?:\?.*)?$/, () => tool.plan],
  [/^#\/report(?:\?.*)?$/, () => tool.report], [/^#\/jobs(?:\?.*)?$/, () => tool.jobs], [/^#\/logs(?:\?.*)?$/, () => tool.logs], [/^#\/me$/, () => tool.me],
  [/^#\/admin\/users(?:\?.*)?$/, () => admin.users], [/^#\/admin\/groups(?:\?.*)?$/, () => admin.groups], [/^#\/admin\/settings$/, () => admin.settings],
  [/^#\/admin\/database$/, () => admin.database], [/^#\/admin\/transfer$/, () => transferView.transfer],
  [/^#\/admin\/security$/, () => admin.security], [/^#\/admin$/, () => admin.settings],
  [/^#\/security-activity(?:\?.*)?$/, () => (main, state) => tool.securityActivity(main, state)],
];

const NAV = [
  ['#/home', 'nav.home', 'house'], ['#/analyze', 'nav.scan', 'folder-search'], ['#/duplicates', 'nav.duplicates', 'copy'], ['#/metadata', 'nav.metadata', 'file-text'],
  ['#/organize', 'nav.organize', 'folder-tree'], ['#/report', 'nav.report', 'undo-2'], ['#/jobs', 'nav.jobs', 'activity'],
];

async function boot() {
  state.locales = await listLocales();
  const b = await get('/api/bootstrap', { allow401: true });
  state.boot = b;
  setDatabaseNamespace(b.authenticated ? b.database_namespace : null);
  setThemeUser(b.authenticated ? b.user : null);
  const cookieLang = (document.cookie.match(/(?:^|; )tc_lang=([^;]+)/) || [])[1];
  const preferred = (b.user && b.user.lang) || (cookieLang && decodeURIComponent(cookieLang)) || browserLanguage(state.locales) || b.default_lang || 'en';
  await setLanguage(state.locales.some((l) => l.code === preferred) ? preferred : (b.default_lang || 'en'));
  document.title = t('app.name');
  if (b.setup_required) { clearSession(); renderSetup(root, state); return; }
  if (!b.authenticated) { clearSession(); renderLogin(root, state, boot); return; }
  setCsrf(b.csrf);
  if (!state.user || state.user.id !== b.user.id) state.scanPath = null;
  state.user = b.user;
  setPreferenceUser(state.user);
  state.perms = b.permissions;
  await renderShell();
}

function stopMetrics() { if (state.stopMetrics) { state.stopMetrics(); state.stopMetrics = null; } }

let shell = null;
let routeGeneration = 0;
let chromeObserver = null;

function pinChrome(header, nav = null) {
  chromeObserver?.disconnect();
  const chrome = h('div', { class: 'app-chrome' }, header, nav);
  const measure = () => document.documentElement.style.setProperty('--chrome-height', chrome.getBoundingClientRect().height + 'px');
  chromeObserver = new ResizeObserver(measure);
  queueMicrotask(() => { if (chrome.isConnected) { measure(); chromeObserver.observe(chrome); } });
  return chrome;
}

function clearSession() {
  chromeObserver?.disconnect();
  document.documentElement.style.removeProperty('--chrome-height');
  cancelReads();
  stopPolling();
  stopMetrics();
  if (state.view?.destroy) state.view.destroy();
  review.clearPreviewCache();
  state.view = null;
  shell = null;
  routeGeneration++;
  setCsrf('');
  setDatabaseNamespace(null);
  state.user = null;
  setPreferenceUser(null);
  resetJobProgress();
  counterSnapshots.clear();
  progressCursor = null;
  setThemeUser(null);
  state.perms = {};
  state.scanPath = null;
  pendingLiveRefresh = false;
  lastMetrics = null;
}

async function renderShell() {
  const restoreMenuFocus = document.activeElement?.matches('.user-btn');
  stopPolling();
  stopMetrics();
  routeGeneration++;
  if (state.view?.destroy) state.view.destroy();
  state.view = null;
  if (state.user?.must_change_password) {
    await renderPasswordRequired();
    return;
  }
  const metrics = h('div', { class: 'metrics', id: 'metrics' });
  const main = h('main', { class: 'content', id: 'content', tabindex: '-1' });
  const header = h('header', { class: 'topbar' },
    brand('#/home'),
    metrics, h('div', { class: 'header-actions' }, themeToggle(), userMenu()));
  const nav = h('nav', { class: 'mainnav', 'aria-label': t('nav.label') },
    NAV.map(([href, key, name]) => h('a', { href, title: t(key), 'aria-label': t(key), onclick: () => {
      resetPageFilters(href.slice(2));
      if (location.hash === href) route();
    } }, icon(name), h('span', { class: 'nav-label' }, t(key)))));
  shell = { header, nav, main, metrics, updateMetrics: dataView(metrics) };
  const security = state.boot.security_banner;
  mount(root, pinChrome(header, state.boot.recovery_mode ? null : nav), main);
  if (security && !security.dismissed && (security.last || security.failed)) {
    const message = h('div', {},
      security.last ? h('p', {}, t('security.last_login', { date: fmt.date(security.last.ts), ip: security.last.ip })) : null,
      security.failed ? h('p', {}, t('security.failed_since', { count: security.failed }), ' ',
        h('a', { href: '#/security-activity?' + new URLSearchParams({
          event: 'LOGIN_FAILED', ...(security.since ? { since: security.since } : {}), until: security.until,
        }) }, t(state.perms.manage_users ? 'security.activity' : 'dashboard.details'))) : null);
    toast(message, security.failed ? 'warn' : 'info');
    security.dismissed = true;
    post('/api/me/security-banner/dismiss').catch(reportRefreshError);
  }
  stopMetrics();
  resumePolling();
  if (!state.boot.recovery_mode) {
    const stops = [poll(refreshMetrics, 5000, header), poll(refreshCounters, 60000), poll(refreshProgress, 1500)];
    state.stopMetrics = () => stops.forEach((stop) => stop());
  }
  await route();
  if (restoreMenuFocus) header.querySelector('.user-btn').focus({ preventScroll: true });
}

async function renderPasswordRequired() {
  const main = h('main', { class: 'content password-required', id: 'content', tabindex: '-1' });
  const logoutButton = h('button', { type: 'button', class: 'btn small', onclick: logout },
    icon('log-out'), h('span', { class: 'nav-label' }, t('user.logout')));
  const header = h('header', { class: 'topbar' },
    brand('#/me'),
    h('div', { class: 'header-actions' }, themeToggle(), logoutButton));
  shell = { header, nav: null, main, metrics: null, passwordRequired: true };
  history.replaceState(null, '', '#/me');
  mount(root, pinChrome(header), main);
  state.view = await tool.me(main, state);
}

function userMenu() {
  const u = state.user;
  const last = state.boot.security_banner?.last;
  const panel = h('div', { class: 'menu-panel', id: 'user-menu-panel', hidden: true },
    h('div', { class: 'menu-who' }, h('strong', {}, u.username), h('span', { class: 'muted' }, t('role.' + u.role))),
    last ? h('p', { class: 'menu-last-login muted' }, t('security.last_login', { date: fmt.date(last.ts), ip: last.ip })) : null,
    h('label', { class: 'menu-row' }, icon('languages'), t('common.language'), ' ', langSelect(state.locales, async (code) => {
      try { await post('/api/me/lang', { lang: code }); } catch (e) { toast(e.message, 'error'); }
    })),
    h('label', { class: 'menu-row' }, icon('sun-moon'), t('theme.label'), ' ', themeSelect()),
    state.perms.manage_users ? h('a', { class: 'menu-row', href: '#/admin/settings' }, icon('sliders-horizontal'), h('span', { class: 'nav-label' }, t('nav.admin'))) : null,
    h('a', { class: 'menu-row', href: '#/security-activity' }, icon('shield'), h('span', { class: 'nav-label' }, t('security.activity'))),
    h('a', { class: 'menu-row', href: '#/logs' }, icon('scroll-text'), h('span', { class: 'nav-label' }, t('nav.logs'))),
    h('a', { class: 'menu-row', href: '#/me' }, icon('key-round'), h('span', { class: 'nav-label' }, t('user.change_password'))),
    h('button', { type: 'button', class: 'menu-row link', onclick: logout }, icon('log-out'), h('span', { class: 'nav-label' }, t('user.logout'))));
  const btn = h('button', { type: 'button', class: 'btn user-btn', 'aria-controls': panel.id, 'aria-expanded': 'false' }, u.username, ' ▾');
  const open = () => { panel.hidden = false; btn.setAttribute('aria-expanded', 'true'); };
  const controls = () => [...panel.querySelectorAll('select, a, button')];
  const focusItem = (control) => {
    control.focus({ preventScroll: true });
    const item = control.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
    panel.scrollTop += item.top < bounds.top ? item.top - bounds.top : item.bottom > bounds.bottom ? item.bottom - bounds.bottom : 0;
  };
  btn.addEventListener('click', () => {
    if (panel.hidden) open();
    else closeUserMenu(true);
  });
  btn.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    open();
    focusItem(controls().at(event.key === 'ArrowUp' ? -1 : 0));
  });
  panel.addEventListener('keydown', (event) => {
    if (event.target.matches('select') || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = controls(), index = items.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
      (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    focusItem(items[next]);
  });
  panel.addEventListener('change', () => closeUserMenu(true), true);
  panel.addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (link?.getAttribute('href') === location.hash) closeUserMenu(true);
  });
  const menu = h('div', { class: 'usermenu' }, btn, panel);
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') setTimeout(() => {
      if (!menu.contains(document.activeElement)) closeUserMenu();
    }, 0);
  });
  return menu;
}

function brand(href) {
  return h('a', { class: 'brand', href }, h('img', { src: '/static/img/logo.svg', alt: '', class: 'logo' }),
    h('span', { class: 'brand-text' }, h('span', { class: 'brand-name' }, t('app.name')),
      h('small', { class: 'brand-version', title: t('header.version_build', {
        version: state.boot.version || '', date: state.boot.build_date || t('common.na'),
      }) }, state.boot.version ? 'v' + state.boot.version : '')));
}

function closeUserMenu(restoreFocus = false) {
  const menu = shell && shell.header.querySelector('.usermenu');
  if (!menu) return false;
  const panel = menu.querySelector('.menu-panel');
  const btn = menu.querySelector('.user-btn');
  const wasOpen = !panel.hidden;
  panel.hidden = true;
  btn.setAttribute('aria-expanded', 'false');
  if (restoreFocus && wasOpen) btn.focus({ preventScroll: true });
  if (wasOpen && pendingLiveRefresh) queueMicrotask(() => refreshCurrentView().catch(reportRefreshError));
  return wasOpen;
}

document.addEventListener('click', (e) => {
  const menu = shell && shell.header.querySelector('.usermenu');
  if (menu && !menu.contains(e.target)) closeUserMenu(true);
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeUserMenu(true); });
let databaseReloading = false;
window.addEventListener('po:database-changed', () => {
  if (databaseReloading) return;
  databaseReloading = true;
  stopPolling();
  cancelReads();
  location.reload();
});

async function logout() {
  try { await post('/api/logout'); }
  catch (error) { toast(error.message, 'error'); return; }
  clearSession();
  history.replaceState(null, '', '#/login');
  renderLogin(root, state, boot);
}

let lastMetrics = null;
let counterGeneration = 0;
const counterSnapshots = new Map();
let progressCursor = null;
function currentScope() {
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  return state.perms.see_all_sources ? query.get('scope') || state.user?.preferences?.scope || 'all' : 'user';
}

export async function refreshCounters() {
  if (!shell?.nav || !state.user || document.hidden || state.boot.recovery_mode) return;
  const generation = ++counterGeneration, scope = currentScope(), activeShell = shell;
  const data = await get('/api/counters?scope=' + scope);
  if (generation !== counterGeneration || shell !== activeShell || scope !== currentScope() || document.hidden) return;
  const storageKey = `tc-counters:${state.boot.database_namespace || ''}:${state.user.id}:${scope}`;
  if (!counterSnapshots.has(scope)) {
    try { const saved = JSON.parse(localStorage.getItem(storageKey)); if (saved) counterSnapshots.set(scope, saved); }
    catch (error) { toast(t('common.rows_storage_unavailable'), 'warn'); }
  }
  if (!data.analyzing) {
    counterSnapshots.set(scope, data);
    try { localStorage.setItem(storageKey, JSON.stringify(data)); }
    catch (error) { toast(t('common.rows_storage_unavailable'), 'warn'); }
  }
  const snapshot = data.analyzing ? counterSnapshots.get(scope) : data;
  for (const [section, key, color] of [
    ['duplicates', 'duplicates', 'error'], ['metadata', 'metadata', 'warn'], ['organize', 'organize', 'ok'], ['jobs', 'jobs', 'info'],
  ]) {
    const link = shell.nav.querySelector(`a[href="#/${section}"]`);
    if (!link) continue;
    link.querySelector('.nav-counter')?.remove();
    const count = key === 'jobs' ? (data.analysed ? data.jobs : 0) : snapshot?.analysed ? snapshot[key] : 0;
    link.setAttribute('aria-label', t(NAV.find(([href]) => href === '#/' + section)[1]));
    if (!count) continue;
    const label = t('progress.counter_' + key, { count: Number(count) });
    link.setAttribute('aria-label', label);
    link.appendChild(h('span', { class: 'badge nav-counter ' + color, 'aria-hidden': 'true', title: label },
      key === 'organize' ? '●' : count > 999 ? '999+' : fmt.number(count)));
  }
}

async function refreshProgress() {
  if (!state.user || document.hidden) return;
  const since = progressCursor;
  const data = await get('/api/progress' + (since ? '?since=' + encodeURIComponent(since) : ''));
  if (!state.user || document.hidden) return;
  progressCursor = data.cursor;
  observeJobs(data.jobs || [], since);
}

let pendingLiveRefresh = false;
let refreshingView = false;
async function refreshCurrentView() {
  if (!pendingLiveRefresh || refreshingView || !shell || document.hidden) return;
  const main = shell.main;
  if (document.querySelector('.modal-overlay, .menu-panel:not([hidden])') || main.contains(document.activeElement) &&
      document.activeElement.matches('input,textarea,select,[contenteditable="true"]')) return;
  const section = location.hash.split('?')[0];
  if (!['#/analyze', '#/duplicates', '#/metadata', '#/metadata/review', '#/organize', '#/report', '#/jobs', '#/logs'].includes(section)) {
    pendingLiveRefresh = false;
    return;
  }
  pendingLiveRefresh = false;
  refreshingView = true;
  const activeShell = shell, activeHash = location.hash;
  const open = [...main.querySelectorAll('details')].map((node) => node.open);
  const scroll = window.scrollY;
  try {
    await route();
    if (shell === activeShell && location.hash === activeHash) {
      [...main.querySelectorAll('details')].forEach((node, i) => { if (i < open.length) node.open = open[i]; });
      window.scrollTo(0, scroll);
    }
  } finally {
    refreshingView = false;
    if (pendingLiveRefresh) queueMicrotask(() => refreshCurrentView().catch(reportRefreshError));
  }
}

function reportRefreshError(error) {
  if (error.name !== 'AbortError' && error.status !== 401) toast(error.message || t('error.network'), 'error');
}

function requestLiveRefresh() {
  if (!state.user) return;
  refreshCounters().catch(reportRefreshError);
  pendingLiveRefresh = true;
  queueMicrotask(() => refreshCurrentView().catch(reportRefreshError));
}
window.addEventListener('po:job-completed', requestLiveRefresh);
window.addEventListener('po:data-changed', (event) => {
  refreshCounters().catch(reportRefreshError);
  if (/\/api\/(?:organize\/preview|review\/\d+|duplicates\/\d+\/keeper)/.test(event.detail.url)) return;
  requestLiveRefresh();
});
window.addEventListener('po:scope-changed', () => {
  // Views finish updating the URL in the same select change event.
  queueMicrotask(() => refreshCounters().catch(reportRefreshError));
});
window.addEventListener('focus', () => { refreshCounters().catch(reportRefreshError); refreshCurrentView().catch(reportRefreshError); });
document.addEventListener('focusout', () => { setTimeout(() => refreshCurrentView().catch(reportRefreshError), 0); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { refreshCounters().catch(reportRefreshError); refreshCurrentView().catch(reportRefreshError); }
});
async function refreshMetrics() {
  const m = await get('/api/sysinfo');
  if (shell && refreshBlocked(shell.header)) return;
  lastMetrics = m;
  state.boot.db = m.database;
  if (m.database?.connected === false && !shell.main.querySelector('.database-note')) {
    shell.main.querySelector('.header-note-slot')?.appendChild(databaseNotice(state));
  } else if (m.database?.connected !== false) shell.main.querySelector('.database-note')?.remove();
  drawMetrics();
}

function drawMetrics() {
  const m = lastMetrics;
  if (!m || !shell) return;
  shell.updateMetrics(m, () => [
    m.jobs_active ? h('a', { class: 'jobs-pill btn small', href: '#/jobs?status=open' }, '⟳ ',
      t('dashboard.active_jobs', { count: m.jobs_active }),
      m.jobs_progress == null ? '' : ' · ' + fmt.percent(m.jobs_progress)) : null]);
}

export async function route() {
  if (!shell) return;
  if (state.user?.must_change_password) {
    if (!shell.passwordRequired) await renderShell();
    return;
  }
  const generation = ++routeGeneration;
  const activeShell = shell;
  cancelReads();
  const menuClosed = closeUserMenu(true);
  if (state.view && state.view.destroy) state.view.destroy();
  state.view = null;
  restorePageFilters();
  let hash = location.hash || '#/home';
  if (state.boot.recovery_mode && hash !== '#/admin/database') {
    history.replaceState(null, '', '#/admin/database');
    state.view = await admin.database(activeShell.main, state);
    return;
  }
  if (hash.startsWith('#/admin/audit')) {
    history.replaceState(null, '', hash.replace('#/admin/audit', '#/security-activity'));
    return route();
  }
  if (hash === '#/scan') {
    history.replaceState(null, '', '#/analyze');
    return route();
  }
  if (hash === '#/review' || /^#\/review\/\d+$/.test(hash)) {
    history.replaceState(null, '', hash.replace('#/review', '#/metadata/review'));
    return route();
  }
  if ((hash === '#/admin' || hash.startsWith('#/admin/')) && !state.perms.manage_users) {
    mount(clear(activeShell.main), h('h1', {}, t('error.not_allowed')));
    return;
  }
  if (!ROUTES.some(([pattern]) => pattern.test(hash)) || !validParameters(hash)) {
    hash = '#/home';
    history.replaceState(null, '', hash);
  }
  highlightSection(hash);
  const main = clear(shell.main);
  const found = ROUTES.find(([re]) => re.test(hash));
  if (!found) { mount(main, h('p', {}, t('error.not_found'))); return; }
  const m = hash.match(found[0]);
  try {
    if (!state.boot.recovery_mode) refreshCounters().catch(reportRefreshError);
    const view = (await found[1]()(main, state, m.slice(1))) || null;
    if (generation !== routeGeneration || shell !== activeShell) { if (view?.destroy) view.destroy(); return; }
    state.view = view;
    highlightSection((state.view && state.view.section) || hash);
    if (menuClosed) activeShell.header.querySelector('.user-btn').focus({ preventScroll: true });
    else if (!main.contains(document.activeElement) && document.activeElement !== activeShell.header.querySelector('.user-btn'))
      main.focus({ preventScroll: true });
  } catch (e) {
    if (generation === routeGeneration && shell === activeShell) {
      mount(main, pageHeader({ titleKey: 'error.not_found' }));
      toast(e.message || t('error.generic', { code: '' }), 'error');
    }
  }
}

function validParameters(hash) {
  const enums = {
    scope: ['user', 'all'], status: ['all', 'pending', 'decided', 'planned', 'blocked', 'done', 'failed', 'skipped',
      'needs_recheck', 'queued', 'running', 'paused', 'interrupted', 'completed', 'cancelled', 'open', 'undone', 'in_progress'],
    level: ['DEBUG', 'INFO', 'WARNING', 'ERROR'], role: ['admin', 'administrator', 'user'],
    active: ['0', '1'], only_present: ['0', '1'], limit: ['10', '50', '100', 'all'],
  };
  for (const [key, value] of new URLSearchParams(hash.split('?')[1] || '')) {
    if (enums[key]) { if (!enums[key].includes(value)) return false; }
    else if (['offset', 'page', 'scroll', 'operation', 'job_id'].includes(key)) {
      if (!/^\d{1,10}$/.test(value)) return false;
    } else if (['owner', 'user', 'edit', 'kind', 'event', 'since', 'until', 'source_id'].includes(key)) {
      if (!/^[A-Za-z0-9_:T.Z+-]{1,100}$/.test(value)) return false;
    } else if (['search', 'q', 'reason', 'return'].includes(key)) {
      if (value.length > 2000 || /[<>"\\]|javascript:|\.\.\//i.test(value)) return false;
    } else return false;
  }
  return true;
}

function highlightSection(hash) {
  const section = hash === '#' || hash === '#/' ? '#/home' : hash.split('?')[0];
  const adminActive = state.perms.manage_users && (section === '#/admin' || section.startsWith('#/admin/'));
  const userButton = shell.header.querySelector('.user-btn');
  userButton.classList.toggle('active', Boolean(adminActive));
  if (adminActive) userButton.setAttribute('aria-current', 'page');
  else userButton.removeAttribute('aria-current');
  for (const a of shell.nav.querySelectorAll('a')) {
    const href = a.getAttribute('href');
    const active = section === href || section.startsWith(href + '/');
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

window.addEventListener('hashchange', route);
window.addEventListener('pagehide', () => { stopPolling(); stopMetrics(); cancelReads(); state.view?.destroy?.(); });
window.addEventListener('pageshow', (event) => { if (event.persisted) boot(); });
window.addEventListener('po:unauthenticated', () => {
  if (!shell) return;
  clearSession();
  renderLogin(root, state, boot);
});
window.addEventListener('po:password-required', async () => {
  if (!state.user) return;
  state.user.must_change_password = true;
  if (!shell?.passwordRequired) await renderShell();
});
window.addEventListener('po:password-changed', async () => {
  if (!state.user) return;
  state.user.must_change_password = false;
  history.replaceState(null, '', '#/home');
  await renderShell();
});
onLanguage(() => {
  document.title = t('app.name');
  if (shell) { renderShell(); }            // instant language switch, no reload
});

boot().catch(() => { mount(root, h('main', { class: 'content' }, pageHeader({ titleKey: 'app.name' }))); toast(t('error.network'), 'error'); });
