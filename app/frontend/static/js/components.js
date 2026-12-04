// Reusable UI pieces: job progress, polling, source picker, folder browser.
import { h, button, badge, progress, mount, toast, instant, field, modal, dataView, actionAvailability, bindFieldValidation } from './dom.js';
import { t, fmt, currentLang, setLanguage } from './i18n.js';
import { get, post, ApiError } from './api.js';
import { inlineNote } from './notifications.js';
export { inlineNote, pageHeader } from './notifications.js';

const pollers = new Set();
const copyTimers = new WeakMap();

export function copyControl(input) {
  const hint = h('small', { class: 'hint copy-hint', role: 'status', hidden: true }, t('admin.password_copy_manual'));
  const control = button('common.copy', async () => {
    let copied = false;
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(input.value); copied = true; }
      catch { /* The legacy clipboard is also needed on HTTP LAN origins. */ }
    }
    if (!copied) {
      const buffer = h('textarea', { class: 'clipboard-buffer', readonly: true, tabindex: '-1', 'aria-hidden': 'true', value: input.value });
      document.body.appendChild(buffer);
      try {
        buffer.select();
        copied = Boolean(document.execCommand?.('copy'));
      } catch { copied = false; }
      finally { buffer.remove(); control.focus(); }
    }
    hint.hidden = copied;
    if (!copied) { input.focus(); input.select(); return; }
    control.focus();
    toast(t('common.copied'), 'ok');
    clearTimeout(copyTimers.get(control));
    control.textContent = t('common.copied') + ' ✓';
    copyTimers.set(control, setTimeout(() => { control.textContent = t('common.copy'); }, 2000));
  });
  return h('div', { class: 'copy-control' }, control, hint);
}

export function exportPassphraseFields() {
  const pass = h('input', { type: 'password', autocomplete: 'new-password', class: 'export-passphrase' });
  const repeat = h('input', { type: 'password', autocomplete: 'new-password', class: 'export-passphrase' });
  bindFieldValidation(pass, (value) => value.length >= 12 ? '' : t(value ? 'error.weak_passphrase' : 'validation.required'));
  bindFieldValidation(repeat, (value) => value && value === pass.value ? '' : t(value ? 'error.password_mismatch' : 'validation.required'));
  const copy = copyControl(pass);
  copy.hidden = true;
  const generate = button('common.generate', () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const chars = [];
    const limit = 256 - 256 % alphabet.length;
    while (chars.length < 24) {
      for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
        if (byte < limit && chars.length < 24) chars.push(alphabet[byte % alphabet.length]);
      }
    }
    pass.type = repeat.type = 'text';
    pass.value = repeat.value = chars.join('').match(/.{4}/g).join('-');
    copy.hidden = false;
    for (const input of [pass, repeat]) input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return { pass, repeat, el: h('div', { class: 'export-passphrase-fields' },
    h('p', {}, t('transfer.encryption_help')),
    field('transfer.passphrase', pass, 'transfer.passphrase_hint'),
    field('transfer.passphrase_confirm', repeat), h('div', { class: 'actions' }, generate, copy)) };
}

let pollingEnabled = false;
let pollingGeneration = 0;
let preferenceUser = null;
export function setPreferenceUser(user) { preferenceUser = user; }
export function savePreference(key, value) {
  if (!preferenceUser) return Promise.resolve();
  preferenceUser.preferences ||= {};
  preferenceUser.preferences[key] = value;
  return post('/api/me/preferences', { key, value }).catch((error) => toast(error.message, 'error'));
}
export function resetPageFilters(table) { return savePreference('filters:' + table, {}); }
export function restorePageFilters() {
  const [route, query = ''] = location.hash.split('?');
  if (!/^#\/(?:duplicates|metadata|jobs|logs|report|security-activity)$/.test(route)) return;
  const saved = preferenceUser?.preferences?.['filters:' + route.split('/')[1].replace(/-/g, '_')] || {};
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries(saved)) {
    if (!params.has(key) && value !== '' && !['scope', 'return', 'job_id', 'operation'].includes(key)) params.set(key, value);
  }
  if (params.size) history.replaceState(null, '', route + '?' + params);
}
export function resumePolling() { pollingEnabled = true; }
export function stopPolling() {
  pollingEnabled = false;
  pollingGeneration++;
  for (const stop of pollers) stop();
}

const STATUS_CLASS = { queued: 'muted', running: 'info', paused: 'warn', interrupted: 'warn', completed: 'ok', failed: 'error', cancelled: 'muted' };

export function langSelect(locales, onChange) {
  const select = h('select', { 'aria-label': t('common.language'), class: 'lang-select' },
    locales.map((locale) => h('option', { value: locale.code, selected: locale.code === currentLang() }, locale.name)));
  select.addEventListener('change', async () => {
    await setLanguage(select.value);
    if (onChange) onChange(select.value);
  });
  return select;
}

export function passwordChecklist(input, { username = () => '', minLength = 12, generated = false } = {}) {
  const rules = () => {
    const value = input.value;
    const classes = [/\p{Ll}/u, /\p{Lu}/u, /\p{Nd}/u, /[^\p{L}\p{N}]/u].filter((pattern) => pattern.test(value)).length;
    const name = username().trim().toLowerCase();
    return [
      ['error.password_too_short', value.length >= minLength],
      ['error.password_too_simple', classes >= 3 || value.length >= 20],
      ['error.password_contains_username', Boolean(value) && (!name || !value.toLowerCase().includes(name))],
    ];
  };
  const neutral = h('p', { class: 'hint password-empty' }, t(generated ? 'admin.password_generated' : 'setup.password_rules'));
  const checklist = h('ul', { id: 'password-rules-' + Math.random().toString(36).slice(2),
    class: 'password-checklist', 'aria-label': t('admin.password_check.title') });
  input.dataset.passwordChecklist = checklist.id;
  input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), checklist.id].filter(Boolean).join(' '));
  const render = () => {
    neutral.hidden = Boolean(input.value);
    checklist.hidden = !input.value || Boolean(input.closest('.field')?.querySelector('.field-error'));
    mount(checklist, input.value ? rules().map(([key, valid]) => h('li', { class: valid ? 'ok' : 'muted' },
      h('span', { 'aria-hidden': 'true' }, valid ? '✓ ' : '✗ '),
      h('span', { class: 'sr-only' }, t(valid ? 'admin.password_check.met' : 'admin.password_check.unmet'), ' '),
      t(key, { min_length: minLength }))) : []);
  };
  input.addEventListener('input', render);
  input.addEventListener('tc:validation', render);
  render();
  return { el: h('div', { class: 'password-guidance' }, neutral, checklist), render,
    validate: () => !input.value ? generated ? '' : t('validation.required') :
      rules().filter(([, valid]) => !valid).map(([key]) => t(key, { min_length: minLength })).join(' ') };
}

export function helpDetails(titleKey, ...body) {
  return h('details', { class: 'panel help-details' }, h('summary', {}, t(titleKey)), ...body);
}

let dismissCombo = null;
document.addEventListener('pointerdown', (event) => { if (dismissCombo) dismissCombo(event); });

export function comboBox({ options, value = '', onChange = () => {}, searchKey = 'logs.search_events', emptyKey = 'logs.no_matching_event' }) {
  const id = 'combo-' + Math.random().toString(36).slice(2);
  const label = h('span', { class: 'combo-value' });
  const input = h('button', { type: 'button', class: 'combo-trigger', role: 'combobox',
    'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': id }, label, h('span', { 'aria-hidden': 'true' }, '▾'));
  const search = h('input', { type: 'search', role: 'combobox', autocomplete: 'off', placeholder: t(searchKey),
    'aria-label': t(searchKey), 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': id });
  const list = h('div', { id, role: 'listbox', class: 'combo-list' });
  const clearSearch = h('button', { type: 'button', class: 'icon combo-clear', 'aria-label': t('common.clear_search'),
    onclick: () => { search.value = ''; render(); search.focus(); } }, '✕');
  const popup = h('div', { class: 'combo-popup', hidden: true },
    h('div', { class: 'combo-search' }, h('span', { 'aria-hidden': 'true' }, '⌕'), search, clearSearch), list);
  const el = h('div', { class: 'combobox' }, input, popup);
  let committed = value;
  let active = -1;
  let filtered = [];
  const match = () => options.find((option) => option.value === committed);
  const mark = () => {
    const nodes = [...list.querySelectorAll('[role="option"]')];
    nodes.forEach((node, i) => node.classList.toggle('active', i === active));
    for (const control of [input, search]) {
      if (nodes[active] && !popup.hidden) control.setAttribute('aria-activedescendant', nodes[active].id);
      else control.removeAttribute('aria-activedescendant');
    }
    if (nodes[active] && !popup.hidden) nodes[active].scrollIntoView({ block: 'nearest' });
  };
  const close = (restoreFocus = false) => {
    popup.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    search.setAttribute('aria-expanded', 'false');
    search.value = '';
    dismissCombo = null;
    mark();
    if (restoreFocus) input.focus();
  };
  const choose = (option) => {
    committed = option.value;
    input.value = option.label;
    label.textContent = option.label;
    close(true);
    render();
    onChange(committed, true);
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const render = () => {
    const term = search.value.trim().toLowerCase();
    filtered = options.filter((option) => (option.label + ' ' + option.value).toLowerCase().includes(term));
    active = filtered.findIndex((option) => option.value === committed);
    mount(list, filtered.length ? filtered.map((option, i) => [
      option.section && (i === 0 || option.section !== filtered[i - 1].section)
        ? h('div', { role: 'presentation', class: 'combo-section' }, t(option.section)) :
        option.muted && i > 0 && !filtered[i - 1].muted ? h('div', { role: 'separator', class: 'combo-separator' }) : null,
      h('div', { id: `${id}-${i}`, role: 'option', 'aria-selected': String(option.value === committed),
        class: 'combo-option' + (option.muted ? ' muted' : ''),
        onpointerdown: (event) => event.preventDefault(),
        onpointermove: () => { active = i; mark(); },
        onclick: () => choose(option) }, h('span', {}, option.label),
        option.value === committed ? h('span', { 'aria-hidden': 'true' }, '✓') : null),
    ]) : h('div', { class: 'hint', role: 'status' }, t(emptyKey)));
    queueMicrotask(mark);
  };
  const open = () => {
    if (!popup.hidden) return;
    if (dismissCombo) dismissCombo();
    popup.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    search.setAttribute('aria-expanded', 'true');
    render();
    popup.classList.remove('upward');
    const rect = input.getBoundingClientRect();
    if (innerHeight - rect.bottom < popup.getBoundingClientRect().height && rect.top > innerHeight - rect.bottom) popup.classList.add('upward');
    search.focus();
    dismissCombo = (event) => { if (!event || !el.contains(event.target)) close(); };
  };
  input.addEventListener('click', () => popup.hidden ? open() : close());
  input.addEventListener('keydown', (event) => {
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); open(); }
    else if (event.key === 'Escape') { event.preventDefault(); close(true); }
  });
  search.addEventListener('input', render);
  search.addEventListener('keydown', (event) => {
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      active = filtered.length ? (active < 0
        ? (event.key === 'ArrowDown' ? 0 : filtered.length - 1)
        : (active + (event.key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length) : -1;
      mark();
    } else if (event.key === 'Enter' && filtered[active]) {
      event.preventDefault(); choose(filtered[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab') {
      close();
    }
  });
  input.value = match()?.label || value;
  label.textContent = input.value;
  render();
  return { el, input, search, close, value: () => match()?.value, valid: () => Boolean(match()),
    setOptions(next) { options = next; render(); },
    setValue(next) {
      const option = options.find((option) => option.value === next);
      committed = next;
      label.textContent = input.value = option?.label || next;
      render();
    } };
}

export function analysisSummary(population) {
  if (!population) return null;
  const counters = { ...population, flagged: population.needs_recheck || 0 };
  const unreadable = population.analysis_unreadable !== undefined
    ? ' ' + t('meta.unreadable_scope', { analysis: population.analysis_unreadable, current: population.unreadable }) : '';
  const description = t('meta.latest_population', counters) + ' ' + t('meta.current_population', population) + ' ' +
    t('meta.compact_summary.flagged', { count: counters.flagged }) + ' ' + t('meta.flagged_help') + unreadable;
  return h('div', { class: 'analysis-population' },
    h('p', { class: 'summary' }, t('progress.metadata_summary', { ...counters,
      current: counters.current ?? counters.analysed ?? 0, review_files: counters.review_files ?? counters.pending ?? 0 }), ' ',
      h('span', { tabindex: '0', role: 'note', title: description, 'aria-label': description }, 'ⓘ')),
    population.unreadable > 0 ? unreadableNotice(population.unreadable, population.unreadable_paths,
      '#/logs?level=WARNING&event=FILE_UNREADABLE' + (population.analysis_job_id ? '&job_id=' + population.analysis_job_id : '')) : null);
}

export function unreadableNotice(count, paths = [], href) {
  return h('p', { class: 'unreadable-help' }, h('a', { href }, t('progress.unreadable_files', { count })),
    paths.length ? [': ', h('code', {}, paths.join(' · '))] : null, ' — ', t('progress.unreadable_help'));
}

export function diskNotes(disk, { estimate = false } = {}) {
  if (!disk) return null;
  return h('div', { class: 'disk-notes' },
    disk.different_disk ? h('p', { class: 'context-message warn' }, t('disk.different_warning')) : null,
    disk.network ? h('p', { class: 'muted network-disk' }, t('disk.network_note')) : null,
    !disk.different_disk && !disk.network ? h('p', { class: 'muted' }, t('disk.instant_note')) : null,
    estimate ? h('p', { class: 'muted move-estimate' }, t('disk.estimate', { duration: fmt.duration(disk.estimate_seconds) })) : null);
}

export function moveExample(kind) {
  const duplicates = kind === 'duplicates';
  const before = duplicates
    ? [['Photos/', false], ['|-- IMG_0001.jpg', false], ['|-- Trips/IMG_0001 copy.jpg', true]]
    : [['Photos/', false], ['|-- Trips/IMG_0001.jpg', true], ['|-- undated.jpg', false], ['|-- _Duplicates_/', false]];
  const after = duplicates
    ? [['Photos/', false], ['|-- IMG_0001.jpg', false], ['|-- _Duplicates_/Trips/IMG_0001 copy.jpg', true]]
    : [['Photos/', false], ['|-- 2019/12/25/IMG_0001.jpg', true], ['|-- Trips/', false], ['|-- undated.jpg', false], ['|-- _Duplicates_/', false]];
  const tree = (title, lines) => h('div', {}, h('h3', {}, t(title)), h('pre', {}, lines.map(([path, moved]) =>
    h('span', { class: 'tree-line' + (moved ? ' tree-moved' : '') }, path, '\n'))));
  return h('div', { class: 'move-example' }, h('div', { class: 'folder-trees' }, tree('tools.before', before), tree('tools.after', after)),
    h('p', { class: 'hint' }, t(duplicates ? 'dup.tree_legend' : 'org.tree_legend')));
}

export function tablePaging(userId, name, go) {
  const key = `tc-rows:${userId}:${name}`;
  let choice = '50';
  try { choice = localStorage.getItem(key) || choice; }
  catch (error) { toast(t('common.rows_storage_unavailable'), 'warn'); }
  if (preferenceUser?.id === userId) choice = preferenceUser.preferences?.['rows:' + name] || choice;
  const requested = new URLSearchParams(location.hash.split('?')[1] || '').get('limit');
  if (requested) choice = requested;
  if (!['10', '50', '100', 'all'].includes(choice)) choice = '50';
  const select = h('select', { class: 'rows-per-page', 'data-table': name },
    ['10', '50', '100', 'all'].map((value) => h('option', { value, selected: value === choice },
      value === 'all' ? t('common.all_rows') : value)));
  let total = null;
  let confirmed = false;
  let confirming = null;
  const range = h('div', { class: 'page-range' });
  const updateRange = dataView(range);
  const controls = h('div', { class: 'pager' }, field('common.rows_per_page', select), range);
  const approve = async () => {
    if (choice !== 'all' || total === null || total <= 1000 || confirmed) return true;
    if (!confirming) confirming = modal({ titleKey: 'common.all_rows', body: h('p', {}, t('common.confirm_all_rows', { count: total })) });
    confirmed = await confirming;
    confirming = null;
    return confirmed;
  };
  select.addEventListener('change', async () => {
    const previous = choice;
    choice = select.value; confirmed = false;
    if (!await approve()) { choice = previous; select.value = choice; return; }
    try { localStorage.setItem(key, choice); }
    catch (error) { toast(t('common.rows_storage_unavailable'), 'warn'); }
    savePreference('rows:' + name, choice);
    pageFilters().save({ limit: choice, offset: '', scroll: '' });
    go(0);
  });
  return {
    query: () => choice === 'all' ? (total !== null && (total <= 1000 || confirmed) ? 'all' : 50) : Number(choice),
    async check(count, loaded) {
      total = count;
      if (await approve()) {
        if (choice !== 'all' || loaded >= count) return true;
      } else {
        choice = '50'; select.value = choice;
      }
      go(0); return false;
    },
    render(count, offset) {
      total = count;
      controls.hidden = count === 0;
      updateRange([count, offset, choice], () =>
        pager(count, offset, choice === 'all' ? Math.max(1, count) : Number(choice), go) ||
        h('span', {}, t('common.page_range', { from: count ? offset + 1 : 0, to: count, total: count })));
      return controls;
    },
  };
}

export function jobBadge(status) { return badge(t('job.status.' + status), STATUS_CLASS[status] || ''); }

export function libraryScope(state, name, fallback = 'all') {
  setPreferenceUser(state.user);
  const key = `tc-scope:${state.user.id}`;
  let stored = state.perms.see_all_sources ? fallback : 'user';
  try { stored = localStorage.getItem(key) || stored; }
  catch (error) { toast(t('common.rows_storage_unavailable'), 'warn'); }
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  const select = h('select', { class: 'library-scope', hidden: !state.perms.see_all_sources },
    h('option', { value: 'user' }, t('dup.scope_user')),
    state.perms.see_all_sources ? h('option', { value: 'all' }, t('dashboard.all_libraries')) : null);
  select.value = state.perms.see_all_sources ? query.get('scope') || state.user.preferences?.scope || stored : 'user';
  if (!select.value) select.value = 'user';
  const remember = () => {
    try { localStorage.setItem(key, select.value); }
    catch (error) { toast(t('common.rows_storage_unavailable'), 'warn'); }
    savePreference('scope', select.value);
    window.dispatchEvent(new CustomEvent('po:scope-changed', { detail: { scope: select.value } }));
  };
  select.addEventListener('change', remember);
  select.addEventListener('tc:scope-save', remember);
  if (query.has('scope')) remember();
  return select;
}

let ownWorkflow = null;
export function setWorkflow(status) { ownWorkflow = status; }

export function stepGuide(current, status) {
  return null;
}

export function databaseNotice(state) {
  const note = inlineNote(
    state.perms.switch_database
      ? h('a', { class: 'btn secondary small', href: '#/admin/database' }, t('db.update_required'))
      : t('db.update_required'));
  note.classList.add('warn', 'database-note');
  return note;
}

export function jobCard(job, onChange) {
  const actions = [];
  const wizardJob = ['reset_analysis', 'remove_orphan_analysis'].includes(job.kind);
  if (job.status === 'completed' && ['organize_apply', 'dedupe_apply'].includes(job.kind) && job.result)
    actions.push(h('a', { class: 'history-result', href: '#/report?operation=' + job.id },
      t('report.moved_link', { count: job.result.moved || 0 })));
  if (!wizardJob && (job.status === 'running' || job.status === 'queued')) actions.push(button('job.pause', () => act(job, 'pause', onChange)));
  if (['paused', 'interrupted', 'failed'].includes(job.status) && !wizardJob && !['export', 'import', 'migrate'].includes(job.kind)) {
    actions.push(button('job.resume', () => act(job, 'resume', onChange), 'primary'));
  }
  if (!wizardJob && ['running', 'queued', 'paused', 'interrupted'].includes(job.status)) actions.push(button('job.cancel', () => act(job, 'cancel', onChange), 'danger-outline'));
  if (job.status === 'completed' && job.apply_kind && (job.kind !== 'analyze_library' || job.result?.metadata?.fills > 0))
    actions.push(h('a', { class: 'btn secondary', href: '#/plans/' + job.id }, t('job.open_plan')));
  const count = job.progress_total > 0
    ? t('job.progress_of', { done: job.progress_done, total: job.progress_total })
    : t('job.progress_items', { count: job.progress_done || 0 });
  const scanResult = job.kind === 'scan' && job.status === 'completed' && job.result
    ? t(job.result.reused === undefined ? 'job.scan_result_legacy' : 'job.scan_result', job.result) : null;
  const pipeline = job.kind === 'analyze_library' && job.status === 'completed' ? job.result?.scan : null;
  const pipelineResult = pipeline ? [
    t('job.library_result', { found: pipeline.found ?? pipeline.indexed, changed: (pipeline.new || 0) + (pipeline.changed || 0),
      unchanged: pipeline.unchanged ?? pipeline.reused, hashed: pipeline.hashed }),
    ...(pipeline.unreadable > 0 ? [] : [' · ', t('job.unreadable', { count: 0 })]),
  ] : null;
  const phaseMatch = String(job.phase || '').match(/^([1-5])\/5\s+(.+)$/);
  const phaseText = phaseMatch
    ? t('job.pipeline_phase', { phase: phaseMatch[1], name: t('job.analysis_phase.' + phaseMatch[2]) })
    : job.phase ? t('job.phase', { phase: job.phase }) : '';
  if (job.can_write === false) {
    for (const control of actions.filter((node) => node.tagName === 'BUTTON'))
      actionAvailability(control, false, t('error.library_owner_only'));
  }
  return h('div', { class: 'job-card' },
    h('div', { class: 'job-head' }, h('strong', {}, jobLabel(job)), ' ', jobBadge(job.status),
      job.owner ? h('span', { class: 'muted' }, ' · ' + job.owner) : null),
    job.status === 'running' || job.status === 'queued' ? progress(job.progress_done, job.progress_total) : null,
    job.message === 'waiting_for_job' ? h('p', { class: 'hint', role: 'status' }, t('job.waiting_for_job')) : null,
    h('div', { class: 'job-meta' }, job.kind === 'verify' && job.status === 'completed' && job.result
      ? verificationBreakdown(job.result) : pipelineResult || scanResult || [(phaseText ? phaseText + ' · ' : ''), count].join(''),
      job.updated_at ? [' · ', instant(job.updated_at)] : ''),
    pipeline?.unreadable > 0 ? unreadableNotice(pipeline.unreadable, job.unreadable_paths,
      `#/logs?job_id=${job.id}&level=WARNING&event=FILE_UNREADABLE`) : null,
    job.kind === 'verify' ? h('p', { class: 'verification-scope' },
      verificationScope(job.result || job.params || {})) : null,
    job.status === 'interrupted' && !['scan', 'verify', 'reconcile'].includes(job.kind) ? h('p', { class: 'context-message warn' }, t('job.needs_confirmation')) : null,
    job.error ? h('p', { class: 'context-message error' }, h('code', {}, job.error)) : null,
    actions.length ? h('div', { class: 'actions' }, actions) : null);
}

export function jobLabel(job) {
  return t('progress.job_label', { id: job.id, kind: t('job.kind.' + job.kind) }) +
    (job.params?.target_username ? ' · ' + job.params.target_username : '');
}

export function verificationBreakdown(result) {
  return t('progress.verify_breakdown', { ok: result.ok ?? Math.max(0, (result.checked || 0) - (result.mismatches || 0)),
    moved: result.moved || 0, missing: result.missing || 0, changed: result.changed ?? result.mismatches ?? 0 });
}

export function verificationScope(result) {
  const all = result.scope === 'all';
  return (result.checked == null ? '' : t('progress.operation_units.files', { count: result.checked }) + ' ') +
    t(all ? 'report.verify_scope_all' : 'report.verify_scope_user') +
    (all && result.owner_counts?.length ? ' (' + result.owner_counts.map((owner) =>
      owner.user + ': ' + fmt.number(owner.count)).join(', ') + ')' : '');
}

const jobStates = new Map();
const announced = new Map();
export function observeJobs(jobs, completedSince = null) {
  for (const job of jobs) {
    const previous = jobStates.get(job.id);
    jobStates.set(job.id, job.status);
    if (!['completed', 'failed', 'cancelled'].includes(job.status)) announced.delete(job.id);
    if (['completed', 'failed', 'cancelled'].includes(job.status) && announced.get(job.id) !== job.status &&
      (previous && previous !== job.status || completedSince && job.finished_at >= completedSince)) {
      announced.set(job.id, job.status);
      toast(jobLabel(job) + ' · ' + t('job.status.' + job.status),
        job.status === 'completed' ? 'ok' : job.status === 'failed' ? 'error' : 'info', { global: true });
      window.dispatchEvent(new CustomEvent('po:job-completed', { detail: { job } }));
    }
  }
}

export function resetJobProgress() { jobStates.clear(); announced.clear(); }

async function act(job, action, onChange) {
  try { await post(`/api/jobs/${job.id}/${action}`); if (onChange) onChange(); } catch (e) { toast(e.message, 'error'); }
}

// Polls a function while the tab is visible; returns a stop function.
export function refreshBlocked(container) {
  const selection = window.getSelection();
  if (container && selection && !selection.isCollapsed && container.contains(selection.anchorNode)) return true;
  return Boolean(container && (container.contains(document.activeElement) &&
    document.activeElement.matches('input, select, textarea, button, summary, [role="combobox"]') ||
    container.querySelector('details[open], [aria-expanded="true"]') ||
    document.querySelector('.modal-overlay, .menu-panel:not([hidden])')));
}

export function poll(fn, ms, container = null) {
  if (!pollingEnabled) return () => {};
  let timer = null; let stopped = false; let running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    if (!document.hidden && !refreshBlocked(container)) {
      try { await fn(); }
      catch (e) { if (e.name !== 'AbortError' && e.status !== 401) toast(e.message || t('error.network'), 'error'); }
    }
    running = false;
    if (!stopped) timer = setTimeout(tick, ms);
  };
  const vis = () => { if (!document.hidden && !stopped) { clearTimeout(timer); tick(); } };
  const stop = () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', vis); pollers.delete(stop); };
  pollers.add(stop);
  document.addEventListener('visibilitychange', vis);
  tick();
  return stop;
}

export function jobList(container, query, opts = {}) {
  const box = h('div', { class: 'jobs' });
  const update = dataView(box);
  container.appendChild(box);
  let generation = 0;
  const refresh = async (automatic = false) => {
    const request = ++generation;
    const params = new URLSearchParams(query);
    params.delete('limit');
    params.set('card', '1');
    const data = await get('/api/jobs?' + params);
    if (!box.isConnected || request !== generation) return;
    observeJobs(data.items);
    const job = data.items.find((job) => ['running', 'queued'].includes(job.status)) || data.items[0];
    const total = data.total ?? data.items.length;
    const linkParams = new URLSearchParams(params);
    linkParams.delete('card'); linkParams.set('status', 'all');
    update([job, total], () => [
      job ? jobCard(job, refresh) : h('p', { class: 'muted' }, t(opts.emptyKey || 'job.none')),
      h('p', { class: 'job-history-link' }, h('a', { href: '#/jobs?' + linkParams }, t('progress.all_jobs')),
        total > 1 ? ' · ' + t('progress.more_jobs', { count: total - 1 }) : ''),
    ]);
    if (opts.onData) opts.onData(data.items);
  };
  return { refresh, stop: poll(() => refresh(true), opts.interval || 1500) };
}

export function pageFilters(defaults = {}) {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const table = (location.hash.split('?')[0].split('/')[1] || 'home').replace(/-/g, '_');
  const saved = preferenceUser?.preferences?.['filters:' + table] || {};
  return {
    get: (key) => params.get(key) ?? saved[key] ?? defaults[key] ?? '',
    save(values) {
      const params = new URLSearchParams(location.hash.split('?')[1] || '');
      for (const [key, value] of Object.entries(values)) {
        if (value === '' || value === null || value === defaults[key]) params.delete(key);
        else params.set(key, value);
      }

      const query = params.toString();
      history.replaceState(null, '', location.hash.split('?')[0] + (query ? '?' + query : ''));
      const filters = Object.fromEntries([...params].filter(([key]) => !['scope', 'offset', 'scroll', 'return', 'job_id', 'operation', 'limit'].includes(key)));
      const changed = Object.fromEntries(Object.entries(values)
        .filter(([key]) => !['scope', 'offset', 'scroll', 'return', 'job_id', 'operation', 'limit'].includes(key)));
      if (Object.keys(changed).length) savePreference('filters:' + table, { ...saved, ...filters, ...changed });
    },
  };
}

// Immediate controls commit only themselves; text fields retain their last applied value.
export function filterControls(fields, onApply, defaults = {}) {
  const url = pageFilters(defaults);
  const applied = {};
  const deferred = [];
  const read = (control) => control.input ? control.value() || '' :
    control.type === 'checkbox' ? (control.checked ? '1' : '0') : control.value;
  const write = (control, value) => {
    if (control.input) control.setValue(value);
    else if (control.type === 'checkbox') control.checked = value === '1';
    else control.value = control.type === 'date' ? value.slice(0, 10) : value;
  };
  const apply = button('logs.apply', () => {
    for (const [key, control] of deferred) applied[key] = read(control);
    commit();
  }, 'filter-apply');
  const dirty = () => {
    const pending = deferred.some(([key, control]) => read(control) !== applied[key]);
    apply.classList.toggle('pending', pending);
    apply.setAttribute('aria-label', t(pending ? 'filters.pending' : 'logs.apply'));
    if (clear) clear.hidden = !Object.keys(fields).some((key) => applied[key] !== (defaults[key] ?? ''));
  };
  const commit = () => {
    url.save(applied);
    dirty();
    Promise.resolve().then(onApply).catch((error) => toast(error.message, 'error'));
  };
  let clear = null;
  for (const [key, control] of Object.entries(fields)) {
    applied[key] = url.get(key);
    write(control, applied[key]);
    const input = control.input || control;
    if (input.matches('input:not([type="checkbox"]):not([type="date"]):not([type="datetime-local"])') && !control.input) {
      deferred.push([key, control]);
      input.addEventListener('input', dirty);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); apply.click(); }
      });
    } else input.addEventListener('change', () => { applied[key] = read(control); commit(); });
  }
  clear = button('logs.clear', () => {
    for (const [key, control] of Object.entries(fields)) {
      applied[key] = defaults[key] ?? '';
      write(control, applied[key]);
    }
    commit();
  });
  dirty();
  return { get: (key) => applied[key], apply: deferred.length ? apply : null, clear };
}

export async function waitForJob(id, onUpdate) {
  const generation = pollingGeneration;
  for (;;) {
    if (!pollingEnabled || generation !== pollingGeneration) throw new ApiError(401, 'unauthenticated');
    if (document.hidden) {
      await new Promise((resolve) => {
        const visible = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', visible); pollers.delete(stop); resolve(); } };
        document.addEventListener('visibilitychange', visible);
        const stop = () => { document.removeEventListener('visibilitychange', visible); pollers.delete(stop); resolve(); };
        pollers.add(stop);
      });
      continue;
    }
    const j = await get('/api/jobs/' + id);
    if (!jobStates.has(id)) jobStates.set(id, 'queued');
    observeJobs([j]);
    if (onUpdate) onUpdate(j);
    if (['completed', 'failed', 'cancelled', 'paused', 'interrupted'].includes(j.status)) return j;
    await new Promise((resolve, reject) => {
      const stop = () => { clearTimeout(timer); pollers.delete(stop); reject(new ApiError(401, 'unauthenticated')); };
      const timer = setTimeout(() => { pollers.delete(stop); resolve(); }, document.hidden ? 3000 : 800);
      pollers.add(stop);
    });
  }
}

export async function sourceSelect(allowAll = false, scope = 'user') {
  const data = await get('/api/sources' + (scope === 'all' ? '?scope=all' : ''));
  const sel = h('select', {},
    allowAll ? h('option', { value: '' }, t('sources.all')) : null,
    data.sources.map((s) => h('option', { value: s.id }, s.label + (s.same_as_source ? '' : ' → ' + s.dest))));
  return { select: sel, sources: data.sources, canBrowse: data.can_browse, scanSelection: data.scan_selection };
}

export function kv(pairs) {
  return h('dl', { class: 'kv' }, pairs.map(([k, v]) => [h('dt', {}, t(k)), h('dd', {}, v === null || v === undefined || v === '' ? t('common.na') : v)]));
}

export function pager(total, offset, limit, go) {
  if (total <= limit) return null;
  return h('div', { class: 'pager' },
    actionAvailability(h('button', { type: 'button', class: 'btn small', onclick: () => go(Math.max(0, offset - limit)) }, t('common.previous')),
      offset > 0, t('progress.first_page')),
    h('span', {}, t('common.page_range', { from: offset + 1, to: Math.min(total, offset + limit), total })),
    actionAvailability(h('button', { type: 'button', class: 'btn small', onclick: () => go(offset + limit) }, t('common.next')),
      offset + limit < total, t('progress.last_page')));
}
