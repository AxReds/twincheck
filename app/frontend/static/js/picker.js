import { h, mount, button, field, table, instant } from './dom.js';
import { t, fmt } from './i18n.js';
import { get, post } from './api.js';
import { pager } from './components.js';

const contexts = {
  folder: { titleKey: 'picker.source_title', helpKey: 'picker.folder_help', mode: 'folder', confirmKey: 'picker.choose_folder', extensions: [] },
  database: { titleKey: 'picker.database_title', helpKey: 'picker.database_help', mode: 'file', confirmKey: 'picker.select_file', extensions: ['.sqlite3', '.db'] },
  database_new: { titleKey: 'picker.database_new_title', helpKey: 'picker.database_new_help', mode: 'new_file', confirmKey: 'picker.create_file', extensions: ['.sqlite3', '.db'] },
  import: { titleKey: 'picker.import_title', helpKey: 'picker.import_help', mode: 'file', confirmKey: 'picker.select_file', extensions: ['.tcarc'] },
  export: { titleKey: 'picker.export_title', helpKey: 'picker.export_help', mode: 'new_file', confirmKey: 'picker.create_file', extensions: ['.tcarc'] },
};

// String callers retain their contextual defaults; editors can provide more specific labels.
export function pickPath(options = 'folder') {
  const config = typeof options === 'string' ? { purpose: options } : options;
  const purpose = config.purpose || 'folder';
  const { titleKey, helpKey, mode, confirmKey, extensions } = { ...contexts[purpose], ...config };
  const creating = mode === 'new_file' || mode === 'new file';
  const database = purpose === 'database' || purpose === 'database_new';
  return new Promise((resolve) => {
    const previous = document.activeElement;
    let path = '', selected = '', result = null, offset = 0, generation = 0, entries = [], busy = false, rejectedName = '';
    const content = h('div', {});
    const crumbs = h('nav', { class: 'picker-breadcrumb', 'aria-label': t('picker.location') });
    const error = h('small', { class: 'rc17-picker-error crit', id: 'picker-error-' + Math.random().toString(36).slice(2), role: 'alert' });
    const name = h('input', { type: 'text', autocomplete: 'off', 'aria-label': t('picker.new_name'), 'aria-describedby': error.id });
    const selectedLabel = h('p', { class: 'rc17-picker-selected', role: 'status' });
    const normalizedName = () => {
      const value = name.value.trim();
      return value && !value.includes('.') ? value + (extensions?.[0] || '') : value;
    };
    const nameError = () => {
      const value = normalizedName();
      if (!value) return '';
      if (/[/\\]/.test(value) || value.startsWith('.') || !extensions?.some((suffix) => value.toLowerCase().endsWith(suffix))) return t('picker.invalid_name');
      return value === rejectedName || entries.some((entry) => entry.name === value) ? t('picker.name_exists') : '';
    };
    const select = button(confirmKey, async () => {
      if (select.disabled) return;
      const snapshot = JSON.stringify([path, selected, name.value]);
      busy = true;
      updateSelection();
      try {
        const validated = await post('/api/picker/validate', { purpose, path: creating ? path : selected || path,
          new_name: creating ? normalizedName() : '' });
        if (snapshot !== JSON.stringify([path, selected, name.value])) return;
        result = validated;
        dialog.close();
      } catch (failure) {
        if (failure.code === 'already_exists') rejectedName = normalizedName();
        mount(error, failure.code === 'already_exists' ? t('picker.name_exists') : failure.message);
        name.setAttribute('aria-invalid', 'true');
      } finally { busy = false; updateSelection(); }
    }, 'primary');
    const updateSelection = () => {
      const invalid = creating ? nameError() : '';
      const valid = creating ? !!normalizedName() && !invalid : mode === 'folder' ? !!(selected || path) : !!selected;
      select.disabled = busy || !valid;
      select.title = select.disabled ? t(busy ? 'picker.validating' : creating ? 'picker.enter_name' : mode === 'folder' ? 'picker.select_folder_first' : 'picker.select_file_first') : '';
      select.setAttribute('aria-description', select.title);
      mount(selectedLabel, t('picker.selected', { name: creating ? normalizedName() || t('picker.no_selection') : (selected || path).split('/').pop() || t('picker.no_selection') }));
      content.querySelectorAll('tr[data-path]').forEach((row) => {
        const active = row.dataset.path === selected;
        row.classList.toggle('rc17-picker-selected-row', active);
        row.setAttribute('aria-selected', String(active));
      });
    };
    name.addEventListener('input', () => {
      selected = ''; rejectedName = '';
      const invalid = nameError();
      mount(error, invalid);
      name.setAttribute('aria-invalid', String(!!invalid));
      updateSelection();
    });
    const navigate = (next) => {
      path = next; selected = ''; name.value = ''; rejectedName = ''; offset = 0;
      mount(error); load();
    };
    const choose = (entry) => {
      if (creating || !entry.selectable) return;
      selected = entry.path; mount(error); updateSelection();
    };
    const load = async () => {
      const current = ++generation;
      select.disabled = true;
      try {
        const data = await get('/api/picker?' + new URLSearchParams({ purpose, path, offset, limit: 200 }));
        if (current !== generation || !dialog.isConnected) return;
        path = database ? '' : data.path;
        entries = data.entries.filter((entry) => database ?
          !entry.directory && !entry.name.startsWith('.') && /\.(sqlite3|db)$/i.test(entry.name) && !entry.path.includes('/') :
          entry.directory || !extensions?.length || extensions.some((suffix) => entry.name.toLowerCase().endsWith(suffix)));
        const pieces = path.split('/').filter(Boolean);
        mount(crumbs, h('button', { type: 'button', class: 'link', onclick: () => navigate('') }, data.root),
          pieces.map((piece, index) => [' / ', h('button', { type: 'button', class: 'link',
            onclick: () => navigate(pieces.slice(0, index + 1).join('/')) }, piece)]));
        mount(content, table(['picker.name', 'report.col_size', 'transfer.col_date'], entries.map((entry) => {
          const selectable = !creating && entry.selectable && (mode === 'folder' ? entry.directory : !entry.directory &&
            (!extensions?.length || extensions.some((suffix) => entry.name.toLowerCase().endsWith(suffix))));
          const item = { ...entry, selectable };
          return h('tr', { class: selectable ? 'rc17-picker-row' : 'muted', dataset: { path: entry.path },
            tabindex: selectable ? '0' : undefined,
            onclick: () => choose(item),
            ondblclick: () => { if (selectable) { choose(item); select.click(); } },
            onkeydown: (event) => {
              if (!selectable || !['Enter', ' '].includes(event.key)) return;
              event.preventDefault(); choose(item); if (event.key === 'Enter') select.click();
            } },
          h('td', {}, h('span', {}, entry.name, entry.directory ? '/' : ''),
            entry.directory ? button('picker.open_folder', (event) => { event.stopPropagation(); navigate(entry.path); }, 'rc17-picker-open') : null),
          h('td', {}, entry.size == null ? '—' : fmt.bytes(entry.size)), h('td', {}, entry.date ? instant(entry.date) : '—'));
        })), pager(data.total, offset, 200, (next) => { offset = next; load(); }));
        updateSelection();
      } catch (failure) {
        mount(error, failure.message); select.disabled = true;
        select.title = failure.message; select.setAttribute('aria-description', failure.message);
      }
    };
    const dialog = h('dialog', { class: 'picker-dialog rc17-picker', 'aria-label': t(titleKey) },
      h('h2', {}, t(titleKey)), h('p', { class: 'hint' }, t(helpKey)), crumbs, content,
      creating ? field('picker.new_name', h('div', { class: 'rc17-picker-name' }, name,
        h('span', { class: 'hint' }, extensions?.[0] || ''))) : null,
      error, selectedLabel,
      h('div', { class: 'actions' }, button('common.cancel', () => dialog.close()), select));
    dialog.addEventListener('close', () => {
      generation++;
      dialog.remove();
      if (previous?.isConnected) previous.focus();
      resolve(result);
    });
    document.body.appendChild(dialog);
    updateSelection();
    dialog.showModal();
    load();
  });
}
