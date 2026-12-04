// Managed scan exclusions; matching and validation use the scanner's server semantics.
import { h, mount, button, field, modal, badge, fieldError, clearFieldError } from './dom.js';
import { t } from './i18n.js';
import { post } from './api.js';
import { iconButton } from './icons.js';

const DESCRIPTIONS = {
  '.*': 'hidden', '@eaDir': 'synology_thumbnails', '#recycle': 'synology_recycle',
  '$RECYCLE.BIN': 'windows_recycle', 'lost+found': 'linux_recovery',
  'Thumbs.db': 'windows_thumbnails', 'desktop.ini': 'windows_settings',
};

export function excludedNames(scan, defaults) {
  const original = scan.exclude.map((pattern) => ({ pattern, description: scan.exclude_descriptions?.[pattern] || '' }));
  let rows = original.map((row) => ({ ...row }));
  const box = h('div', { class: 'exclusions-list settings-rc17-exclusions' });
  const addPattern = h('input', { type: 'text', maxlength: '100', autocomplete: 'off' });
  const addDescription = h('input', { type: 'text', maxlength: '300' });
  const search = h('input', { type: 'search', 'aria-label': t('filters.search') });
  const count = h('span', { class: 'muted', role: 'status', 'aria-live': 'polite' });
  const list = h('div', { class: 'settings-rc17-exclusions-scroll', tabindex: '0',
    role: 'region', 'aria-label': t('settings.exclude') });
  const patterns = () => rows.map((row) => row.pattern);
  const validate = async (exclude, name = '') => post('/api/admin/settings/exclusions/test', { exclude, name });
  const edit = async (index) => {
    const pattern = h('input', { type: 'text', maxlength: '100', value: rows[index]?.pattern || '', autocomplete: 'off', required: true });
    const description = h('input', { type: 'text', maxlength: '300', value: rows[index]?.description || '' });
    const name = h('input', { type: 'text', autocomplete: 'off' });
    const result = h('p', { class: 'context-message', role: 'status', 'aria-live': 'polite' }, t('exclusions.test_hint'));
    let generation = 0, candidate;
    const proposed = (value = pattern.value) => patterns().map((p, i) => i === index ? value : p);
    const test = async () => {
      const current = ++generation;
      try {
        const data = await validate(proposed(), name.value);
        if (current !== generation || !result.isConnected) return;
        clearFieldError(pattern);
        result.textContent = !name.value ? t('exclusions.test_hint') : data.matches.length
          ? t('exclusions.matches', { patterns: data.matches.join(' · ') }) : t('exclusions.no_match');
      } catch (e) {
        if (current === generation && result.isConnected) {
          if (e.code?.startsWith('exclusion_')) fieldError(pattern, e.message, { server: true });
          else result.textContent = e.message;
        }
      }
    };
    pattern.addEventListener('blur', test);
    pattern.addEventListener('input', () => { generation++; });
    name.addEventListener('input', test);
    const body = h('div', { class: 'form exclusion-dialog' }, field('exclusions.pattern', pattern),
      h('p', { class: 'hint' }, t('exclusions.pattern_hint')), field('exclusions.description', description),
      field('exclusions.test_name', name), result);
    const saved = await modal({ titleKey: 'admin.edit', body,
      confirmKey: 'common.save', onConfirm: async () => {
        candidate = { pattern: pattern.value, description: description.value };
        try { await validate(proposed(candidate.pattern)); return true; }
        catch (e) {
          fieldError(pattern, e.message, { focus: true, server: true }).classList.add('settings-rc17-inline-error');
          return false;
        }
      } });
    generation++;
    if (!saved) return;
    rows[index] = candidate;
    renderList();
  };
  const renderList = () => {
    const term = search.value.trim().toLocaleLowerCase();
    const shown = rows.map((row, index) => ({ row, index })).filter(({ row }) =>
      (row.pattern + ' ' + description(row)).toLocaleLowerCase().includes(term));
    count.textContent = t('settings_rc17.exclusions_count', { count: rows.length });
    mount(list, shown.length ? h('table', {},
      h('thead', {}, h('tr', {}, ['exclusions.pattern', 'exclusions.description', 'common.actions'].map(key =>
        h('th', { scope: 'col' }, t(key))))),
      h('tbody', {}, shown.map(({ row, index }) => h('tr', {},
      h('td', {}, h('code', {}, row.pattern), defaults.includes(row.pattern) ? [' ', badge(t('exclusions.default'), 'muted')] : null),
      h('td', { class: 'muted' }, description(row)),
      h('td', {}, h('div', { class: 'settings-rc17-exclusion-actions' }, iconButton('admin.edit', 'pencil', row.pattern, () => edit(index)),
        iconButton('common.remove', 'trash', row.pattern, async () => {
        if (await modal({ titleKey: 'common.remove', body: h('p', {}, t('exclusions.remove_confirm', { pattern: row.pattern })) })) {
          rows.splice(index, 1); renderList();
        }
      }, true))))))) : h('p', { class: 'muted' }, t(rows.length ? 'common.empty_list' : 'exclusions.empty')));
  };
  const description = (row) => row.description || (DESCRIPTIONS[row.pattern] ? t('exclusions.default.' + DESCRIPTIONS[row.pattern]) : '');
  const add = button('exclusions.add', async () => {
    const pattern = addPattern.value, description = addDescription.value;
    add.disabled = true;
    add.title = t('settings_rc17.validating');
    add.setAttribute('aria-description', add.title);
    try {
      await validate([...patterns(), pattern]);
      rows.push({ pattern, description });
      if (addPattern.value === pattern) addPattern.value = '';
      if (addDescription.value === description) addDescription.value = '';
      clearFieldError(addPattern);
      renderList(); addPattern.focus();
    } catch (e) {
      fieldError(addPattern, e.message, { focus: true, server: true }).classList.add('settings-rc17-inline-error');
    } finally { add.disabled = false; add.title = ''; add.removeAttribute('aria-description'); }
  });
  for (const input of [addPattern, addDescription]) input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); if (!add.disabled) add.click(); }
  });
  search.addEventListener('input', renderList);
  const patternField = field('exclusions.pattern', addPattern);
  let patternRequest = 0;
  addPattern.addEventListener('input', () => { patternRequest++; });
  addPattern.addEventListener('blur', async () => {
    const value = addPattern.value, request = ++patternRequest;
    if (!value.trim()) return;
    try {
      await validate([...patterns(), value]);
      if (request === patternRequest && addPattern.isConnected) clearFieldError(addPattern);
    } catch (error) {
      if (request === patternRequest && addPattern.isConnected) fieldError(addPattern, error.message, { server: true });
    }
  });
  const searchField = field('filters.search', search);
  searchField.appendChild(count);
  mount(box,
    h('p', { class: 'hint settings-rc17-exclusions-help' }, t('exclusions.next_analysis'), ' ', t('exclusions.internal')),
    h('div', { class: 'settings-rc17-exclusion-add' }, patternField, field('exclusions.description', addDescription), add),
    h('div', { class: 'settings-rc17-exclusions-toolbar' }, searchField),
    list, button('exclusions.restore', async () => {
      if (await modal({ titleKey: 'exclusions.restore', body: h('p', {}, t('exclusions.restore_confirm')) })) {
        rows = defaults.map((pattern) => ({ pattern, description: '' })); search.value = ''; renderList();
      }
    }, 'link settings-rc17-restore'));
  renderList();
  return {
    el: box,
    async changes() {
      if (JSON.stringify(rows) === JSON.stringify(original)) return null;
      await validate(patterns());
      const added = rows.filter((row) => !original.some((old) => old.pattern === row.pattern)).map((row) => row.pattern);
      const removed = original.filter((row) => !rows.some((next) => next.pattern === row.pattern)).map((row) => row.pattern);
      const edited = rows.filter((row) => original.some((old) => old.pattern === row.pattern && old.description !== row.description)).map((row) => row.pattern);
      const body = h('div', {}, h('p', {}, t('exclusions.next_analysis')),
        added.length ? h('p', {}, t('exclusions.added', { patterns: added.join(' · ') })) : null,
        removed.length ? h('p', {}, t('exclusions.removed', { patterns: removed.join(' · ') })) : null,
        edited.length ? h('p', {}, t('exclusions.edited', { patterns: edited.join(' · ') })) : null);
      if (!await modal({ titleKey: 'exclusions.save_title', body })) return false;
      return { exclude: patterns(), exclude_descriptions: Object.fromEntries(rows.filter((row) => row.description)
        .map((row) => [row.pattern, row.description])), confirm: true };
    },
    saved() { original.splice(0, original.length, ...rows.map((row) => ({ ...row }))); },
  };
}
