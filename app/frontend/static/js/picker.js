import { h, mount, button, field, instant, bindFieldValidation, fieldError, clearFieldError, primaryAvailability, actionAvailability } from './dom.js';
import { t } from './i18n.js';
import { get, post } from './api.js';
import { pager } from './components.js';
import { icon } from './icons.js';

const contexts = {
  folder: { titleKey: 'picker.source_title', helpKey: 'picker.folder_help', mode: 'folder', confirmKey: 'picker.choose_folder', extensions: [] },
  database: { titleKey: 'picker.database_title', helpKey: 'picker.database_help', mode: 'file', confirmKey: 'picker.select_file', extensions: ['.sqlite3', '.db'] },
  database_new: { titleKey: 'picker.database_new_title', helpKey: 'picker.database_new_help', mode: 'new_file', confirmKey: 'picker.create_file', extensions: ['.sqlite3', '.db'] },
  import: { titleKey: 'picker.import_title', helpKey: 'picker.import_help', mode: 'file', confirmKey: 'picker.select_file', extensions: ['.tcarc'] },
  export: { titleKey: 'picker.export_title', helpKey: 'picker.export_help', mode: 'new_file', confirmKey: 'picker.create_file', extensions: ['.tcarc'] },
};

function conflictReason(conflict) {
  return conflict ? t('picker.blocked_' + conflict.relation, conflict) : '';
}

export function pickPath(options = 'folder') {
  const config = typeof options === 'string' ? { purpose: options } : options;
  const purpose = config.purpose || 'folder';
  const { titleKey, helpKey, mode, confirmKey, extensions } = { ...contexts[purpose], ...config };
  const creating = mode === 'new_file' || mode === 'new file';
  const folders = mode === 'folder';
  const database = purpose === 'database' || purpose === 'database_new';
  const owner = Object.hasOwn(config, 'ownerId') ? { owner_id: config.ownerId } : {};
  return new Promise((resolve) => {
    const previous = document.activeElement;
    let path = '', selected = null, result = null, offset = 0, generation = 0;
    let entries = [], busy = false, loading = true, rejectedName = '', root = purpose === 'folder' ? '/data' : '/state';
    let currentOverlap = null, currentSelectable = false, active = 0, loaded = false, nameRequest = 0;
    const content = h('div', { class: 'picker-content', onclick: (event) => {
      if (!event.target.closest('[role="option"], .pager, thead')) { selected = null; updateSelection(); }
    } });
    const crumbs = h('nav', { class: 'picker-breadcrumb', 'aria-label': t('picker.location') });
    const error = h('div', { class: 'dialog-message-slot rc17-picker-error crit', role: 'alert' });
    const name = h('input', { type: 'text', autocomplete: 'off', 'aria-label': t('picker.new_name') });
    const selectedLabel = h('p', { class: 'rc17-picker-selected', role: 'status' });
    const showFiles = h('input', { type: 'checkbox', checked: !folders });
    const absolute = (value) => root + (value ? '/' + value : '');
    const normalizedName = () => {
      const value = name.value.trim();
      return value && !value.includes('.') ? value + (extensions?.[0] || '') : value;
    };
    const nameError = () => {
      const value = normalizedName();
      if (!value) return '';
      if (/[/\\]/.test(value) || value.startsWith('.') || !extensions.some((suffix) => value.toLowerCase().endsWith(suffix)))
        return t('picker.invalid_name');
      return value === rejectedName || entries.some((entry) => entry.name === value) ? t('picker.name_exists') : '';
    };
    const selectionError = () => {
      if (busy || loading) return t('picker.validating');
      if (creating) return normalizedName() && !nameError() ? '' : nameError() || t('picker.enter_name');
      if (!folders) return selected?.selectable && !selected.directory ? '' : t('picker.select_file_first');
      const choice = selected || { path, directory: true, selectable: currentSelectable, overlap: currentOverlap };
      return !choice.directory ? t('picker.select_folder_first') : !choice.path ? t('picker.data_root') :
        conflictReason(choice.overlap) || (choice.selectable ? '' : t('picker.select_folder_first'));
    };
    const validatePath = () => post('/api/picker/validate', { purpose,
      path: creating ? path : selected?.path || path, new_name: creating ? normalizedName() : '', ...owner });
    const select = button(confirmKey, async () => {
      if (selectionError()) return;
      const snapshot = JSON.stringify([path, selected?.path, name.value]);
      busy = true; updateSelection();
      try {
        const validated = await validatePath();
        if (snapshot !== JSON.stringify([path, selected?.path, name.value])) return;
        result = validated; dialog.close();
      } catch (failure) {
        if (failure.code === 'already_exists') rejectedName = normalizedName();
        if (creating) fieldError(name, failure.code === 'already_exists' ? t('picker.name_exists') : failure.message, { focus: true, server: true });
        else {
          if (failure.code === 'source_overlap_other_user') {
            if (selected) selected.overlap = failure.params;
            else currentOverlap = failure.params;
          }
          mount(error, failure.code === 'source_overlap_other_user' ? conflictReason(failure.params) : failure.message);
        }
      } finally { busy = false; updateSelection(); }
    }, 'primary');
    const unavailable = () => {
      if (creating) fieldError(name, nameError() || t('picker.enter_name'), { focus: true });
      else mount(error, selectionError());
    };
    const updateSelection = () => {
      const reason = selectionError();
      primaryAvailability(select, !reason, reason, unavailable);
      mount(selectedLabel, folders && !selected
        ? t('picker.selected_current', { path: absolute(path) })
        : t('picker.selected', { name: creating ? normalizedName() || t('picker.no_selection') :
          selected ? folders ? absolute(selected.path) : selected.name : t('picker.no_selection') }),
      folders && reason && !busy && !loading ? [' · ', h('span', { class: 'picker-selection-reason' }, reason)] : null);
      content.querySelectorAll('[role="option"]').forEach((row) => {
        const chosen = row.dataset.path === selected?.path;
        row.classList.toggle('rc17-picker-selected-row', chosen);
        row.setAttribute('aria-selected', String(chosen));
      });
    };
    bindFieldValidation(name, () => !normalizedName() ? t('validation.required') : nameError());
    name.addEventListener('input', () => { nameRequest++; selected = null; rejectedName = ''; mount(error); updateSelection(); });
    name.addEventListener('blur', async () => {
      if (!creating || !normalizedName() || nameError() && nameError() !== t('picker.name_exists')) return;
      const request = ++nameRequest, revision = generation;
      const current = () => request === nameRequest && revision === generation && dialog.isConnected;
      try {
        await validatePath();
        if (!current()) return;
        rejectedName = ''; clearFieldError(name);
      } catch (failure) {
        if (!current()) return;
        if (failure.code === 'already_exists') rejectedName = normalizedName();
        fieldError(name, failure.code === 'already_exists' ? t('picker.name_exists') : failure.message, { server: true });
      }
      updateSelection();
    });
    name.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); select.click(); } });
    const navigate = (next, focusList = true) => {
      path = next; selected = null; name.value = ''; rejectedName = ''; offset = 0; active = 0;
      mount(error); clearFieldError(name); load(focusList);
    };
    const choose = (entry) => {
      if (creating || !entry.directory && folders) return;
      selected = entry; mount(error); updateSelection();
    };
    const up = button('picker.up', () => navigate(path.split('/').slice(0, -1).join('/')), 'secondary picker-up');
    mount(up, icon('arrow-up'));
    up.setAttribute('aria-label', t('picker.up')); up.title = t('picker.up');
    const markActive = (index, focus = true) => {
      const rows = [...content.querySelectorAll('[role="option"]')];
      active = Math.max(0, Math.min(index, rows.length - 1));
      rows.forEach((row, i) => { row.tabIndex = i === active ? 0 : -1; });
      if (focus) { rows[active]?.focus(); rows[active]?.scrollIntoView({ block: 'nearest' }); }
    };
    const load = async (focusList = false) => {
      const current = ++generation;
      loading = true; updateSelection();
      try {
        const data = await get('/api/picker?' + new URLSearchParams({ purpose, path, offset, limit: 200,
          show_files: showFiles.checked ? '1' : '0', ...owner }));
        if (current !== generation || !dialog.isConnected) return;
        root = data.root; path = data.path; currentOverlap = data.current_overlap || null;
        currentSelectable = Boolean(data.current_selectable);
        entries = data.entries.filter((entry) => database
          ? !entry.directory && !entry.name.startsWith('.') && /\.(sqlite3|db)$/i.test(entry.name) && !entry.path.includes('/')
          : entry.directory || (showFiles.checked &&
          (folders || !extensions.length || extensions.some((suffix) => entry.name.toLowerCase().endsWith(suffix)))));
        const pieces = path.split('/').filter(Boolean);
        const crumb = (label, destination, current) => current ? h('strong', { 'aria-current': 'location' }, label) :
          h('button', { type: 'button', class: 'link', onclick: () => navigate(destination) }, label);
        mount(crumbs, crumb(root, '', !pieces.length), pieces.map((piece, index) => [
          h('span', { 'aria-hidden': 'true' }, ' › '),
          crumb(piece, pieces.slice(0, index + 1).join('/'), index === pieces.length - 1)]));
        actionAvailability(up, Boolean(path), t('picker.at_root'));
        if (path) up.title = t('picker.up');
        const rows = entries.map((entry, index) => {
          const reason = conflictReason(entry.overlap) || (!entry.selectable
            ? t(folders ? 'picker.select_folder_first' : 'picker.select_file_first') : '');
          const open = entry.directory ? h('button', { type: 'button', class: 'icon picker-chevron', tabindex: '-1',
            title: t('picker.open_folder'), 'aria-label': t('picker.open_folder') + ' · ' + entry.name,
            onclick: (event) => { event.stopPropagation(); navigate(entry.path); } }, icon('chevron-right')) : null;
          return h('tr', { role: 'option', class: 'rc17-picker-row' + (!entry.selectable ? ' muted' : ''),
            dataset: { path: entry.path }, tabindex: index === active ? '0' : '-1', 'aria-selected': 'false',
            'aria-disabled': entry.overlap || folders && !entry.directory ? 'true' : undefined,
            title: reason || undefined, 'aria-label': reason ? entry.name + ' · ' + reason : entry.name,
            onclick: () => { markActive(index, false); choose(entry); },
            ondblclick: () => { if (entry.directory) navigate(entry.path); else if (!folders && entry.selectable) { choose(entry); select.click(); } } },
          h('td', {}, h('span', { class: 'picker-entry-name' + (!entry.selectable ? ' blocked' : '') },
            icon(entry.directory ? 'folder' : 'file-text'), entry.name),
            entry.reserved_duplicates ? h('small', { class: 'muted' }, t('picker.duplicates_reserved')) : null),
          h('td', {}, entry.date ? instant(entry.date) : '—'),
          h('td', {}, entry.overlap ? h('span', { class: 'picker-owner badge', title: reason, 'aria-label': reason },
            icon('lock'), entry.overlap.owner) : null), h('td', {}, open));
        });
        const revealFiles = button('picker.show_files', () => {
          showFiles.checked = true;
          showFiles.focus();
          showFiles.dispatchEvent(new Event('change'));
        }, 'secondary small');
        mount(content, h('div', { class: 'table-wrap picker-list-area' },
          !rows.length ? h('p', { class: 'picker-empty context-message', role: 'status' },
            folders && data.hidden_files > 0 && !showFiles.checked
              ? [t('picker.files_hidden', { count: data.hidden_files }), ' (', revealFiles, ')']
              : t('picker.empty_folder')) : h('table', {}, h('thead', {}, h('tr', {}, ['picker.name', 'picker.modified', 'picker.used_by', ''].map((key) =>
            h('th', { scope: 'col' }, t(key || 'common.actions'))))),
          h('tbody', { role: 'listbox', 'aria-label': t('picker.location') }, rows))),
        pager(data.total, offset, 200, (next) => { offset = next; active = 0; load(true); }));
        loading = false; updateSelection();
        if (focusList || !loaded) {
          if (creating) name.focus();
          else if (rows.length) markActive(active);
          else select.focus();
        }
        loaded = true;
      } catch (failure) {
        if (current !== generation || !dialog.isConnected) return;
        loading = true;
        mount(error, failure.message);
        primaryAvailability(select, false, failure.message, () => mount(error, failure.message));
      }
    };
    showFiles.addEventListener('change', () => { offset = 0; active = 0; load(); });
    const dialog = h('dialog', { class: 'picker-dialog rc17-picker', 'aria-label': t(titleKey) },
      h('h2', {}, t(titleKey)), h('p', { class: 'hint' }, t(helpKey)),
      h('div', { class: 'picker-toolbar' }, up, crumbs, folders ? field('picker.show_files', showFiles) : null),
      content, creating ? field('picker.new_name', h('div', { class: 'rc17-picker-name' }, name,
        h('span', { class: 'hint' }, extensions?.[0] || ''))) : null,
      selectedLabel, error,
      h('div', { class: 'actions' }, select, button('common.cancel', () => dialog.close())));
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); dialog.close(); return; }
      if (event.target.matches('input:not([type="checkbox"])')) return;
      if (['Backspace', 'ArrowLeft'].includes(event.key)) {
        event.preventDefault(); if (path) navigate(path.split('/').slice(0, -1).join('/'));
      } else if (event.target.closest('[role="option"]')) {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          markActive(event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1 : active + (event.key === 'ArrowDown' ? 1 : -1));
          choose(entries[active]);
        } else if (['Enter', 'ArrowRight', ' '].includes(event.key)) {
          event.preventDefault();
          const entry = entries[active];
          if (event.key !== ' ' && entry.directory) navigate(entry.path);
          else choose(entry);
        }
      }
    });
    dialog.addEventListener('close', () => {
      generation++; dialog.remove();
      if (previous?.isConnected) previous.focus();
      resolve(result);
    });
    document.body.appendChild(dialog);
    updateSelection(); dialog.showModal(); load();
  });
}
