import { h, mount, button, field, table, instant, toast } from './dom.js';
import { t, fmt } from './i18n.js';
import { get, post } from './api.js';
import { pager } from './components.js';

export function pickPath(purpose = 'folder') {
  return new Promise((resolve) => {
    const previous = document.activeElement;
    let path = '', selected = '', result = null, offset = 0, generation = 0;
    const content = h('div', {});
    const crumbs = h('nav', { class: 'picker-breadcrumb', 'aria-label': t('picker.location') });
    const name = h('input', { type: 'text', autocomplete: 'off', 'aria-label': t('picker.new_name') });
    const canCreate = ['database_new', 'export'].includes(purpose);
    const select = button('browser.choose', async () => {
      select.disabled = true;
      try {
        result = await post('/api/picker/validate', { purpose, path: selected || path, new_name: canCreate ? name.value : '' });
        dialog.close();
      } catch (error) { toast(error.message, 'error'); updateSelection(); }
    }, 'primary');
    const updateSelection = () => {
      select.disabled = purpose === 'folder' ? !path : !selected && (!canCreate || !name.value.trim());
    };
    name.addEventListener('input', () => { selected = ''; updateSelection(); });
    const navigate = (next) => { path = next; selected = ''; name.value = ''; offset = 0; load(); };
    const load = async () => {
      const current = ++generation;
      try {
        const data = await get('/api/picker?' + new URLSearchParams({ purpose, path, offset, limit: 200 }));
        if (current !== generation || !dialog.isConnected) return;
        path = data.path;
        const pieces = path.split('/').filter(Boolean);
        mount(crumbs, h('button', { type: 'button', class: 'link', onclick: () => navigate('') }, data.root),
          pieces.map((piece, index) => [' / ', h('button', { type: 'button', class: 'link',
            onclick: () => navigate(pieces.slice(0, index + 1).join('/')) }, piece)]));
        mount(content, table(['picker.name', 'report.col_size', 'transfer.col_date'], data.entries.map((entry) =>
          h('tr', { class: entry.selectable || entry.directory ? '' : 'muted' },
            h('td', {}, h('button', { type: 'button', class: 'link', disabled: !entry.directory && !entry.selectable,
              'aria-pressed': !entry.directory ? String(selected === entry.path) : undefined,
              onclick: (event) => {
                if (entry.directory) navigate(entry.path);
                else {
                  selected = entry.path; name.value = '';
                  content.querySelectorAll('[aria-pressed]').forEach((node) => node.setAttribute('aria-pressed', String(node === event.currentTarget)));
                  updateSelection();
                }
              } }, entry.name, entry.directory ? '/' : '')),
            h('td', {}, entry.size == null ? '—' : fmt.bytes(entry.size)), h('td', {}, entry.date ? instant(entry.date) : '—')))),
          pager(data.total, offset, 200, (next) => { offset = next; load(); }));
        updateSelection();
      } catch (error) { toast(error.message, 'error'); select.disabled = true; }
    };
    const dialog = h('dialog', { class: 'picker-dialog', 'aria-label': t('picker.title') },
      h('h2', {}, t('picker.title')), crumbs, content,
      canCreate ? field('picker.new_name', name) : null,
      h('div', { class: 'actions' }, button('common.cancel', () => dialog.close()), select));
    dialog.addEventListener('close', () => {
      generation++;
      dialog.remove();
      if (previous?.isConnected) previous.focus();
      resolve(result);
    });
    document.body.appendChild(dialog);
    select.disabled = true;
    dialog.showModal();
    load();
  });
}
