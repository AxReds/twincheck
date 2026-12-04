// Administration: users, groups, sources, settings, database, audit, security.
import { h, mount, button, field, table, modal, toast, badge, instant, actionAvailability,
  bindFieldValidation, fieldError, clearFieldError, validateFields, warningIcon, sourcePathText } from '../dom.js';
import { t, fmt } from '../i18n.js';
import { get, post, patch, del } from '../api.js';
import { kv, pager, comboBox, filterControls, pageHeader, inlineNote, passwordChecklist, copyControl } from '../components.js';
import { testResult } from './setup.js';
import { icon, iconButton } from '../icons.js';
import { securityActivity } from './tool.js';
import { excludedNames } from '../exclusions.js';
import { maintenancePanel } from '../maintenance.js';
import { pickPath } from '../picker.js';
import { databaseInventory } from '../database-inventory.js';

export function adminNav(state, active) {
  const items = [['settings', 'admin.settings', 'sliders-horizontal'], ['users', 'admin.users', 'users-round'], ['groups', 'admin.groups', 'group-network'], ['database', 'admin.database', 'database']];
  if (state.perms.transfer_database) items.push(['transfer', 'admin.transfer', 'arrow-right-left']);
  if (state.perms.security_settings) items.push(['security', 'admin.security', 'shield']);
  return h('nav', { class: 'subnav', 'aria-label': t('nav.admin') }, items.map(([k, label, name]) => h('a', { href: '#/admin/' + k, title: t(label), 'aria-label': t(label), 'aria-current': k === active ? 'page' : undefined }, icon(name), h('span', { class: 'nav-label' }, t(label)))));
}

function shell(main, state, active, titleKey, ...body) {
  const actions = body[0]?.classList?.contains('settings-rc17-heading-actions') ? body.shift() : null;
  const notes = body.filter((node) => node?.matches?.('.inline-note, .page-notes'));
  mount(main, adminNav(state, active), pageHeader({ titleKey, actions,
    notes: [location.protocol === 'http:' ? inlineNote(t('admin.http_warning')) : null, notes] }),
    ...body.filter((node) => !notes.includes(node)));
}

function unavailable(control, reasonKey) {
  const reason = t(reasonKey);
  actionAvailability(control, false, reason);
  if ('disabled' in control) control.disabled = true;
  control.setAttribute('aria-label', [control.getAttribute('aria-label') || control.textContent.trim(), reason].filter(Boolean).join(' · '));
  return control;
}

let closeSettingsMenu = null;
function rowMenu(target, items) {
  let close = null;
  const trigger = h('button', { type: 'button', class: 'btn icon-button settings-rc17-menu-trigger',
    title: t('settings_rc17.more_actions'), 'aria-label': t('settings_rc17.more_actions') + ' · ' + target,
    'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => close ? close(true) : open() },
  h('span', { 'aria-hidden': 'true' }, '⋯'));
  const open = () => {
    closeSettingsMenu?.();
    const id = 'settings-menu-' + Math.random().toString(36).slice(2);
    const menu = h('div', { id, class: 'settings-rc17-row-menu', role: 'menu',
      'aria-label': t('settings_rc17.more_actions') + ' · ' + target }, items.map((item, index) => {
      const control = button(item.key, async () => { close(true); await item.action(); });
      control.setAttribute('role', 'menuitem');
      control.tabIndex = -1;
      if (item.reason) {
        unavailable(control, item.reason);
        const reasonId = `${id}-reason-${index}`;
        control.setAttribute('aria-describedby', reasonId);
        return h('div', { role: 'presentation' }, control,
          h('small', { id: reasonId, class: 'muted settings-rc17-disabled-reason' }, t(item.reason)));
      }
      return control;
    }));
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const height = Math.min(menu.scrollHeight, window.innerHeight - 16);
      const upward = window.innerHeight - rect.bottom < height + 12 && rect.top > window.innerHeight - rect.bottom;
      menu.classList.toggle('settings-rc17-upward', upward);
      menu.style.maxHeight = Math.max(40, (upward ? rect.top : window.innerHeight - rect.bottom) - 12) + 'px';
      menu.style.top = Math.max(8, upward ? rect.top - Math.min(height, rect.top - 12) - 4 : rect.bottom + 4) + 'px';
      menu.style.left = Math.max(8, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    };
    const outside = (event) => {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) close(false);
    };
    const navigate = (event) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        close(true);
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const controls = [...menu.querySelectorAll('button:not([disabled])')];
        const index = controls.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 :
          (index + (event.key === 'ArrowDown' ? 1 : -1) + controls.length) % controls.length;
        controls[next]?.focus();
      }
    };
    close = (restore) => {
      menu.remove();
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-controls');
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', navigate);
      window.removeEventListener('hashchange', dismiss);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      close = null;
      closeSettingsMenu = null;
      if (restore && trigger.isConnected) trigger.focus();
    };
    const dismiss = () => close?.(false);
    closeSettingsMenu = close;
    document.body.appendChild(menu);
    trigger.setAttribute('aria-controls', id);
    trigger.setAttribute('aria-expanded', 'true');
    position();
    menu.querySelector('button:not([disabled])')?.focus();
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', navigate);
    window.addEventListener('hashchange', dismiss);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
  };
  trigger.addEventListener('keydown', (event) => {
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); if (!close) open(); }
  });
  return trigger;
}

function settingsFilters(fields, load) {
  const filters = filterControls(fields, () => { closeSettingsMenu?.(); refresh(); load(); });
  const refresh = () => {
    filters.clear.hidden = !Object.values(fields).some((control) => control.value !== '');
  };
  for (const control of Object.values(fields)) control.addEventListener('input', refresh);
  refresh();
  return filters;
}

function newAction(labelKey, action) {
  return button(labelKey, action, 'primary');
}

async function showPassword(pw) {
  const password = h('input', { type: 'text', value: pw, readonly: true, class: 'temporary-password', autocomplete: 'off' });
  await modal({ titleKey: 'admin.generated_password', dismissible: false,
    body: h('div', {}, h('p', {}, t('admin.generated_password_once')),
      h('div', { class: 'temporary-password-row' }, field('admin.generated_password', password), copyControl(password))),
    confirmKey: 'common.close' });
}

// --- sources editor -----------------------------------------------------------------------------
function sourceCode(path) {
  return h('code', {}, sourcePathText(path));
}

function sourcesEditor(initial, { ownerId = '' } = {}) {
  const list = initial.map((s) => ({ ...s }));
  const box = h('div', { class: 'sources-editor settings-rc17-sources' });
  const sourcePath = (path) => path.startsWith('/') ? path : '/data/' + path;
  const value = () => list.map((s) => ({ id: s.id, path: s.path, dest: s.dest || '', label: s.label || '',
    different_disk_ack: Boolean(s.different_disk_ack) }));
  const overlapMessage = (error) => error.code === 'source_overlap_other_user' && error.params?.path && error.params?.owner
    ? t('admin.source_overlap', error.params) : error.message;
  const pathSnapshot = () => JSON.stringify(list.map((source) => [source.path, source.dest || '']));
  const validate = async (changed = null) => {
    const snapshot = pathSnapshot();
    try {
      const response = await post('/api/admin/sources/validate', { owner_id: ownerId, sources: value() });
      if (snapshot !== pathSnapshot()) return false;
      for (const [index, source] of list.entries()) {
        source.disk = response.disks?.[index];
        source.error = '';
        if (source.errorNode) { source.errorNode.hidden = true; source.errorNode.textContent = ''; }
      }
      return true;
    } catch (error) {
      if (snapshot !== pathSnapshot()) return false;
      const source = changed || list.find((item) => item.path === error.params?.path || item.dest === error.params?.path) || list.at(-1);
      if (!source) throw error;
      source.error = overlapMessage(error);
      if (source.errorNode) { mount(source.errorNode, warningIcon(), ' ', source.error); source.errorNode.hidden = false; }
      return false;
    }
  };
  const pickerOptions = { ownerId };
  const render = () => {
    mount(box,
    list.length ? table(['admin.src_path', 'admin.src_dest', 'admin.src_label', ''], list.map((s, i) => {
      const separate = s.dest && s.dest !== s.path;
      const dest = h('div', { class: 'source-destination' }, separate
        ? sourceCode(sourcePath(s.dest)) : h('span', { class: 'muted' }, t('admin.src_dest_same')),
        separate ? iconButton('admin.use_source', 'x', sourcePath(s.path), async () => {
          s.dest = ''; s.different_disk_ack = false; await validate(s); render();
        }) : null);
      const label = h('input', { type: 'text', value: s.label || '', 'aria-label': t('admin.src_label') + ' · ' + sourcePath(s.path) });
      label.addEventListener('input', () => { s.label = label.value; });
      const browseDest = button('admin.src_dest', async () => {
        const selected = await pickPath({ ...pickerOptions, purpose: 'folder', mode: 'folder',
          titleKey: 'settings_rc17.select_destination_folder', helpKey: 'settings_rc17.source_picker_help', confirmKey: 'settings_rc17.choose_folder' });
        if (selected) { s.dest = selected.path; s.different_disk_ack = false; await validate(s); render(); }
      }, 'secondary small');
      const errorId = 'source-error-' + Math.random().toString(36).slice(2);
      s.errorNode = h('small', { id: errorId, class: 'field-error', role: 'alert', hidden: !s.error },
        s.error ? [warningIcon(), ' ', s.error] : null);
      dest.setAttribute('aria-describedby', errorId);
      const acknowledge = h('input', { type: 'checkbox', checked: Boolean(s.different_disk_ack) });
      bindFieldValidation(acknowledge, (_, input) => !s.disk?.different_disk || input.checked ? '' : t('error.different_disk_ack_required'));
      acknowledge.addEventListener('change', () => { s.different_disk_ack = acknowledge.checked; });
      return h('tr', {}, h('td', {}, sourceCode(sourcePath(s.path)), s.errorNode),
        h('td', {}, dest, s.disk?.different_disk ? [
          h('p', { class: 'context-message warn' }, warningIcon(), ' ', t('disk.different_warning')),
          field('disk.acknowledge', acknowledge)] : null,
        s.disk?.network ? h('p', { class: 'muted' }, t('disk.network_note')) : null), h('td', {}, label),
        h('td', {}, h('div', { class: 'actions' }, browseDest,
          iconButton('common.remove', 'trash', s.label || s.path, () => { list.splice(i, 1); render(); }, true))));
    })) : h('p', { class: 'muted' }, t('admin.no_sources')),
    button('admin.add_source', async () => {
      const selected = await pickPath({ ...pickerOptions, purpose: 'folder', mode: 'folder',
        titleKey: 'settings_rc17.select_source_folder', helpKey: 'settings_rc17.source_picker_help', confirmKey: 'settings_rc17.choose_folder' });
      if (selected) {
        const source = { path: selected.path, dest: '', label: '' };
        list.push(source); render(); await validate(source);
      }
    }),
    h('p', { class: 'hint' }, t('admin.sources_rules')));
    box.querySelector('thead th:nth-child(3)')?.appendChild(h('small', { class: 'hint table-heading-help' }, t('admin.source_label_help')));
    box.dispatchEvent(new Event('tc:validation', { bubbles: true }));
  };
  render();
  if (list.length) validate().then(() => {
    if (list.some((source) => source.disk?.different_disk || source.disk?.network)) render();
  }).catch((error) => toast(error.message, 'error'));
  return { el: box, value, validate };
}

// --- users ------------------------------------------------------------------------------------------
export async function users(main, state) {
  closeSettingsMenu?.();
  const d = await get('/api/admin/users');
  const groupName = (id) => (d.groups.find((g) => g.id === id) || {}).name || id;
  const editable = (u) => state.user.role === 'admin' || u.role === 'user';
  const act = async (fn) => { try { await fn(); toast(t('common.saved'), 'ok'); users(main, state); } catch (e) { toast(e.message, 'error'); } };
  const editUser = async (u = null) => {
    const username = h('input', { type: 'text', value: u?.username || '', autocomplete: 'off', readonly: !!u, required: true });
    if (u) {
      username.title = t(u.fixed ? 'settings_rc17.builtin_username_locked' : 'settings_rc17.username_locked');
      username.setAttribute('aria-description', username.title);
    }
    const roles = u?.fixed ? ['admin'] : state.user.role === 'admin' ? ['user', 'administrator'] : ['user'];
    const role = h('select', {}, roles.map((value) => h('option', { value, selected: (u?.role || 'user') === value }, t('role.' + value))));
    if (u?.fixed || state.user.role !== 'admin') unavailable(role, u?.fixed ? 'settings_rc17.builtin_role_locked' : 'settings_rc17.admin_role_only');
    const password = h('input', { type: 'password', autocomplete: 'new-password', placeholder: t('admin.password_generate_hint') });
    let availability = null, availabilityRequest = 0;
    const usernameError = (value) => !value ? t('validation.required') :
      /\s/.test(value) ? t('admin.username_spaces') +
        (/[^A-Za-z0-9._\s-]/.test(value) ? ' ' + t('admin.username_character', { character: value.match(/[^A-Za-z0-9._\s-]/)[0] }) : '') :
      value.length < 3 ? t('admin.username_short') : value.length > 40 ? t('admin.username_long') :
      /[^A-Za-z0-9._-]/.test(value) ? t('admin.username_character', { character: value.match(/[^A-Za-z0-9._-]/)[0] }) :
        value.trim().toLowerCase() === 'admin' && !u?.fixed ? t('error.reserved_admin_username') :
          availability?.username === value.trim() && !availability.available ? t('error.username_taken') : '';
    bindFieldValidation(username, usernameError);
    const checkUsername = async (show = true, submitting = false) => {
      const name = username.value.trim();
      if (u || !name || usernameError(name) && availability?.username !== name) return !usernameError(name);
      const request = ++availabilityRequest;
      try {
        const data = await get('/api/admin/users/available?' + new URLSearchParams({ username: name, ...(u ? { exclude_user: u.id } : {}) }));
        if (request !== availabilityRequest || username.value.trim() !== name || !username.isConnected) return false;
        availability = { username: name, ...data };
        if (!data.available && show) fieldError(username, t('error.' + (data.reason || 'username_taken')), { server: true });
        else if (data.available && submitting) clearFieldError(username);
        return data.available;
      } catch (error) { if (show) toast(error.message, 'error'); return false; }
    };
    if (!u) {
      username.addEventListener('blur', () => { if (username.value.trim() && !usernameError(username.value)) checkUsername(); });
      username.addEventListener('input', () => { availabilityRequest++; });
    }
    const checklist = passwordChecklist(password, { username: () => username.value,
      minLength: d.password_min_length || 12, generated: true });
    bindFieldValidation(password, checklist.validate);
    username.addEventListener('input', checklist.render);
    const groups = h('div', { class: 'checks' }, d.groups.map((g) => h('label', {},
      h('input', { type: 'checkbox', value: g.id, checked: u?.groups?.includes(g.id) }), ' ', g.name)));
    const groupField = field('admin.groups', d.groups.length ? groups : h('div', {},
      h('span', { class: 'muted' }, t('settings_rc17.no_groups_yet')), ' · ',
      h('a', { href: '#/admin/groups', onclick: () => dialog.querySelector('.modal > .actions > .secondary').click() }, t('admin.groups'))));
    const updateGroups = () => { groupField.hidden = role.value !== 'user'; };
    role.addEventListener('change', updateGroups);
    updateGroups();
    const src = sourcesEditor(u?.sources || [], { ownerId: u?.id || '' });
    const error = h('p', { class: 'context-message error settings-rc17-inline-error', role: 'alert', hidden: true, tabindex: '-1' });
    const passwordField = field('admin.password', password);
    passwordField.appendChild(checklist.el);
    const body = h('div', { class: 'form settings-rc17-user-dialog' }, field('admin.username', username, u ? undefined : 'admin.username_rules'),
      u ? h('small', { class: 'hint' }, username.title) : null, groupField,
      h('h3', {}, t('admin.sources')), h('p', { class: 'hint' }, t('admin.destination_help')), src.el,
      field('admin.role', role), !u ? passwordField : null, error);
    let response;
    const pending = modal({ titleKey: u ? 'admin.edit_user' : 'admin.new_user', body, confirmKey: u ? 'common.save' : 'admin.create',
      onConfirm: async () => {
        error.hidden = true;
        if (!validateFields(username, password)) return false;
        if (!u && !await checkUsername(true, true)) { username.focus(); return false; }
        const payload = { groups: role.value === 'user' ? [...groups.querySelectorAll('input:checked')].map((input) => input.value) : [],
          sources: src.value() };
        if (!u?.fixed && state.user.role === 'admin') payload.role = role.value;
        try {
          response = u ? await patch('/api/admin/users/' + u.id, payload) :
            await post('/api/admin/users', { ...payload, role: role.value, username: username.value.trim(), password: password.value || undefined });
          return true;
        } catch (e) {
          if (['invalid_username', 'reserved_admin_username', 'username_taken'].includes(e.code)) fieldError(username, e.message, { focus: true, server: true });
          else if (e.code === 'weak_password') fieldError(password, e.message, { focus: true, server: true });
          else if (e.code === 'source_overlap_other_user') await src.validate();
          else { error.textContent = e.message; error.hidden = false; error.focus(); }
          return false;
        }
      } });
    const dialog = body.closest('[role="dialog"]');
    if (u) dialog.querySelector('h2').textContent = t('admin.edit_user') + ' · ' + u.username;
    if (!await pending) return;
    toast(t('common.saved'), 'ok');
    await users(main, state);
    if (response?.generated_password) await showPassword(response.generated_password);
  };

  const rows = d.users.map((u) => {
    const allowed = editable(u);
    const edit = iconButton('admin.edit', 'pencil', u.username, () => editUser(u));
    if (!allowed) unavailable(edit, 'settings_rc17.admin_role_only');
    const remove = iconButton('common.remove', 'trash', u.username, async () => {
      if (!await modal({ titleKey: 'admin.delete_user', body: h('p', {}, t('admin.delete_user_confirm', { username: u.username })), danger: true, confirmKey: 'common.delete' })) return;
      await act(() => del('/api/admin/users/' + u.id));
    }, true);
    if (u.fixed || u.id === state.user.id || !allowed) unavailable(remove, u.fixed ? 'settings_rc17.builtin_remove' :
      u.id === state.user.id ? 'settings_rc17.own_remove' : 'settings_rc17.admin_role_only');
    return h('tr', {},
    h('td', {}, h('strong', {}, u.username), u.fixed ? ' ' : null, u.fixed ? badge(t('admin.fixed'), 'muted') : null),
    h('td', {}, t('role.' + u.role)), h('td', {}, u.active ? badge(t('admin.active'), 'ok') : badge(t('admin.inactive'), 'warn')),
    h('td', {}, u.groups.map(groupName).join(', ')),
    h('td', {}, u.sources.map((s) => h('div', {}, sourceCode(s.path.startsWith('/') ? s.path : '/data/' + s.path)))),
    h('td', {}, u.sources.map((s) => h('div', {}, !s.dest || s.dest === s.path
      ? h('span', { class: 'muted' }, t('admin.src_dest_same')) : sourceCode(s.dest.startsWith('/') ? s.dest : '/data/' + s.dest)))),
    h('td', { class: 'settings-rc17-actions-cell' }, h('div', { class: 'settings-rc17-row-actions' }, edit, remove,
      rowMenu(u.username, [{ key: 'admin.reset_password', reason: !allowed ? 'settings_rc17.admin_role_only' : null, action: async () => {
        if (!await modal({ titleKey: 'admin.reset_password', body: h('p', {}, t('admin.reset_password_confirm', { username: u.username })) })) return;
        try { const r = await post(`/api/admin/users/${u.id}/password`); await showPassword(r.generated_password); } catch (e) { toast(e.message, 'error'); }
      } }, { key: u.active ? 'admin.deactivate' : 'admin.activate',
        reason: u.fixed ? 'settings_rc17.builtin_deactivate' : u.id === state.user.id ? 'settings_rc17.own_deactivate' :
          !allowed ? 'settings_rc17.admin_role_only' : null,
        action: () => act(() => patch('/api/admin/users/' + u.id, { active: !u.active })) }]))));
  });

  const search = h('input', { type: 'search' });
  const filterRole = h('select', {}, h('option', { value: '' }, t('review.status.all')),
    ['admin', 'administrator', 'user'].map((role) => h('option', { value: role }, t('role.' + role))));
  const active = h('select', {}, h('option', { value: '' }, t('review.status.all')),
    h('option', { value: '1' }, t('admin.active')), h('option', { value: '0' }, t('admin.inactive')));
  const list = h('div', { class: 'settings-rc17-table' });
  const load = () => mount(list, table(['admin.col_user', 'admin.col_role', 'admin.col_state', 'admin.col_groups', 'admin.sources', 'admin.src_dest', ''],
    rows.filter((row, index) => {
      const u = d.users[index];
      return (!filters.get('search') || u.username.toLowerCase().includes(filters.get('search').toLowerCase())) &&
        (!filters.get('role') || u.role === filters.get('role')) &&
        (!filters.get('active') || String(Number(u.active)) === filters.get('active'));
    })));
  const filters = settingsFilters({ search, role: filterRole, active }, load);
  shell(main, state, 'users', 'admin.users',
    h('div', { class: 'filters' }, field('filters.search', search), field('admin.role', filterRole),
      field('admin.col_state', active), filters.clear,
      h('div', { class: 'filter-main-action' }, button('admin.new_user', () => editUser(), 'primary'))), list,
    state.perms.reassign_owner ? await ownersPanel() : null);
  load();
  const requested = new URLSearchParams(location.hash.split('?')[1] || '').get('edit');
  const selected = requested && d.users.find((u) => u.id === requested && editable(u));
  if (selected) {
    const url = new URL(location.href);
    const params = new URLSearchParams(url.hash.split('?')[1] || '');
    params.delete('edit');
    const query = params.toString();
    url.hash = url.hash.split('?')[0] + (query ? '?' + query : '');
    history.replaceState(null, '', url);
    editUser(selected);
  }
}

async function ownersPanel() {
  let data;
  try { data = await get('/api/admin/owners'); } catch (e) { return null; }
  const orphans = data.owners.filter((o) => !o.known);
  if (!orphans.length) return null;
  const users = (await get('/api/admin/users')).users;
  return h('details', { class: 'panel' }, h('summary', {}, t('admin.orphans', { count: orphans.length })), h('p', { class: 'hint' }, t('admin.orphans_help')),
    orphans.map((o) => {
      const sel = h('select', {}, users.map((u) => h('option', { value: u.id }, u.username)));
      return h('div', { class: 'row' }, h('code', {}, o.owner_id), ' ', t('admin.orphan_files', { count: o.files }), ' ', sel,
        button('admin.reassign', async () => { try { await post('/api/admin/owners/reassign', { from_owner: o.owner_id, to_user: sel.value }); toast(t('common.saved'), 'ok'); } catch (e) { toast(e.message, 'error'); } }));
    }));
}

// --- groups ------------------------------------------------------------------------------------------
export async function groups(main, state) {
  closeSettingsMenu?.();
  const d = await get('/api/admin/users');
  const baseUsers = d.users.filter((u) => u.role === 'user');
  const reload = () => groups(main, state);
  const editGroup = async (g = null) => {
    let groupId = g?.id;
    const name = h('input', { type: 'text', value: g?.name || '', required: true });
    let nameRequest = 0;
    name.addEventListener('input', () => { nameRequest++; });
    name.addEventListener('blur', async () => {
      const value = name.value.trim(), request = ++nameRequest;
      if (!value) return;
      try {
        const latest = await get('/api/admin/users');
        if (request !== nameRequest || !name.isConnected || value !== name.value.trim()) return;
        if (latest.groups.some((group) => group.id !== groupId && group.name.toLowerCase() === value.toLowerCase()))
          fieldError(name, t('error.name_taken'), { server: true });
        else clearFieldError(name);
      } catch (failure) { if (name.isConnected) toast(failure.message, 'error'); }
    });
    const members = h('div', { class: 'checks' }, baseUsers.map((u) => h('label', {},
      h('input', { type: 'checkbox', value: u.id, checked: g && u.groups.includes(g.id) }), ' ', u.username)));
    const error = h('p', { class: 'context-message error settings-rc17-inline-error', role: 'alert', hidden: true });
    const body = h('div', { class: 'form settings-rc17-group-dialog' }, field('admin.group_name', name), field('admin.col_members', members), error);
    if (!await modal({ titleKey: g ? 'settings_rc17.edit_group' : 'settings_rc17.new_group', body,
      confirmKey: g ? 'common.save' : 'admin.create', onConfirm: async () => {
        error.hidden = true;
        const ids = [...members.querySelectorAll('input:checked')].map((input) => input.value);
        try {
          if (groupId) await patch('/api/admin/groups/' + groupId, { name: name.value.trim(), members: ids });
          else {
            const result = await post('/api/admin/groups', { name: name.value.trim() });
            groupId = result.id;
            if (ids.length) await patch('/api/admin/groups/' + groupId, { members: ids });
          }
          return true;
        } catch (e) {
          if (e.code === 'name_taken' || e.code === 'invalid_name') fieldError(name, e.message, { focus: true, server: true });
          else { error.textContent = e.message; error.hidden = false; }
          return false;
        }
      } })) return;
    toast(t('common.saved'), 'ok'); await reload();
  };
  const rows = d.groups.map((g) => h('tr', {}, h('td', {}, h('strong', {}, g.name)),
    h('td', {}, g.active ? badge(t('admin.active'), 'ok') : badge(t('admin.inactive'), 'warn')),
    h('td', {}, baseUsers.filter((u) => u.groups.includes(g.id)).map((u) => u.username).join(', ')),
    h('td', { class: 'settings-rc17-actions-cell' }, h('div', { class: 'settings-rc17-row-actions' },
      iconButton('admin.edit', 'pencil', g.name, () => editGroup(g)),
      iconButton('common.remove', 'trash', g.name, async () => {
        if (await modal({ titleKey: 'admin.delete_group', body: h('p', {}, t('admin.delete_group_confirm', { name: g.name })), danger: true, confirmKey: 'common.delete' })) {
          try { await del('/api/admin/groups/' + g.id); await reload(); } catch (e) { toast(e.message, 'error'); }
        }
      }, true),
      rowMenu(g.name, [{ key: g.active ? 'admin.deactivate' : 'admin.activate', action: async () => {
        try { await patch('/api/admin/groups/' + g.id, { active: !g.active }); await reload(); } catch (e) { toast(e.message, 'error'); }
      } }])))));
  const search = h('input', { type: 'search' });
  const active = h('select', {}, h('option', { value: '' }, t('review.status.all')),
    h('option', { value: '1' }, t('admin.active')), h('option', { value: '0' }, t('admin.inactive')));
  const list = h('div', { class: 'settings-rc17-table' });
  const load = () => mount(list, d.groups.length ? table(['admin.col_group', 'admin.col_state', 'admin.col_members', ''],
    rows.filter((row, index) => {
      const g = d.groups[index];
      return (!filters.get('search') || g.name.toLowerCase().includes(filters.get('search').toLowerCase())) &&
        (!filters.get('active') || String(Number(g.active)) === filters.get('active'));
    })) : h('div', { class: 'empty-state' }, h('p', {}, t('settings_rc17.empty_groups')),
    button('settings_rc17.new_group', () => editGroup())));
  const filters = settingsFilters({ search, active }, load);
  shell(main, state, 'groups', 'admin.groups',
    h('div', { class: 'settings-rc17-heading-actions' }, newAction('settings_rc17.new_group', () => editGroup())),
    d.groups.length ? h('p', { class: 'hint' }, t('admin.groups_help')) : null,
    d.groups.length ? h('div', { class: 'filters' }, field('filters.search', search), field('admin.col_state', active), filters.clear) : null, list);
  load();
}

// --- settings ----------------------------------------------------------------------------------------
export async function settings(main, state) {
  const d = await get('/api/admin/settings');
  const s = d.settings;
  const dupDir = h('code', {}, '_Duplicates_');
  const exclude = excludedNames(s.scan, d.scan_exclude_defaults || []);
  const fields = h('div', { class: 'checks' }, ['datetime_original', 'create_date', 'offset', 'gps', 'make', 'model', 'orientation', 'title', 'description']
    .map((f) => h('label', {}, h('input', { type: 'checkbox', value: f, checked: s.metadata.fields.includes(f) }), ' ', t('field.' + f))));
  const height = h('input', { type: 'number', min: '240', max: '2160', value: String(s.previews.transcode_height) });
  const crf = h('input', { type: 'number', min: '18', max: '40', value: String(s.previews.crf) });
  const lang = h('select', { disabled: !state.perms.security_settings }, d.locales.map((l) => h('option', { value: l.code, selected: l.code === s.default_lang }, l.name)));
  if (!state.perms.security_settings) unavailable(lang, 'error.forbidden');
  const saveButton = button('common.save', () => save(), 'primary');
  const timezone = state.user.role === 'admin' ? comboBox({
    value: s.library_timezone,
    searchKey: 'settings.timezone_search', emptyKey: 'settings.no_matching_timezone',
    options: [
      ...[...new Set(['UTC', s.library_timezone])]
        .map((name) => d.timezones.find((zone) => zone.name === name)).filter(Boolean)
        .map((zone) => ({ value: zone.name, label: `${zone.name} (UTC${zone.offset})`, section: 'common.suggested' })),
      ...d.timezones.map((zone) => ({ value: zone.name, label: `${zone.name} (UTC${zone.offset})`, section: 'settings.all_timezones' })),
    ],
    onChange: (value, valid) => { actionAvailability(saveButton, valid, t('error.invalid_timezone')); },
  }) : null;
  if (timezone) timezone.input.classList.add('timezone-input');
  const loginVersion = state.user.role === 'admin' ? h('input', { type: 'checkbox', checked: s.show_version_on_login }) : null;
  const save = async () => {
    if (timezone && !timezone.valid()) return;
    try {
    const changes = await exclude.changes();
    if (changes === false) return;
    const body = { metadata: { fields: [...fields.querySelectorAll('input:checked')].map((i) => i.value) },
      previews: { transcode_height: Number(height.value), crf: Number(crf.value) } };
    if (changes) body.scan = changes;
    if (state.perms.security_settings) body.default_lang = lang.value;
    if (timezone) body.library_timezone = timezone.value();
    if (loginVersion) body.show_version_on_login = loginVersion.checked;
    await patch('/api/admin/settings', body); exclude.saved(); toast(t('common.saved'), 'ok');
    } catch (e) { toast(e.message, 'error'); }
  };
  const sec = d.security;
  const secInputs = sec ? Object.fromEntries(Object.entries(sec).map(([k, v]) => [k, h('input', { type: 'number', value: String(v) })])) : null;
  shell(main, state, 'settings', 'admin.settings',
    h('div', { class: 'form' },
      h('h3', {}, t('settings.organize')), h('p', { class: 'hint' }, t('org.rule_structure'), ' ', t('org.rule_no_date')),
      field('settings.duplicates_folder', dupDir),
      h('h3', {}, t('settings.scan')), h('h4', {}, t('settings.exclude')), exclude.el,
      h('h3', {}, t('settings.metadata')), field('settings.fields', fields),
      h('h3', {}, t('settings.previews')), field('settings.preview_height', height), field('settings.preview_crf', crf),
      h('h3', {}, t('settings.instance')), field('settings.default_lang', lang, 'settings.default_lang_hint'),
      timezone ? field('settings.library_timezone', timezone.el, 'settings.timezone_offset_hint') : null,
      loginVersion ? field('settings.show_version_on_login', loginVersion, 'settings.login_version_hint') : null,
      d.library_timezone_notice ? h('p', { class: 'context-message warn' }, t('settings.library_timezone_notice')) : null,
      h('div', { class: 'actions' }, saveButton)),
    secInputs ? h('div', { class: 'form' }, h('h3', {}, t('settings.security')),
      Object.entries(secInputs).map(([k, el]) => field('settings.sec.' + k, el)),
      h('div', { class: 'actions' }, button('common.save', async () => {
        try { await patch('/api/admin/security', Object.fromEntries(Object.entries(secInputs).map(([k, el]) => [k, Number(el.value)]))); toast(t('common.saved'), 'ok'); } catch (e) { toast(e.message, 'error'); }
      }, 'primary'))) : null);
}

// --- database -----------------------------------------------------------------------------------------
export function dbForm(prefill = {}, { existing = false } = {}) {
  const s = { type: prefill.type || 'sqlite', path: prefill.path || '', host: prefill.host || '',
    port: prefill.port || '', database: prefill.database || '', user: prefill.user || '', password: '' };
  const box = h('div', { class: 'form rc17-db-form' });
  const inputs = {};
  let fileMode = 'database';
  const render = () => {
    const group = 'db-type-' + Math.random().toString(36).slice(2);
    const type = h('fieldset', { class: 'database-types' }, h('legend', {}, t('db.type')),
      ['sqlite', 'mariadb'].map((value) => {
        const control = h('input', { type: 'radio', name: group, value, checked: s.type === value, disabled: existing,
          title: existing ? t('db.current_type_locked') : undefined, 'aria-description': existing ? t('db.current_type_locked') : undefined });
        control.addEventListener('change', () => { read(); s.type = value; render(); box.dispatchEvent(new Event('change', { bubbles: true })); });
        return h('label', { class: 'card' }, control, ' ', t('db.type.' + value));
      }));
    const mk = (k, ty = 'text') => { inputs[k] = h('input', { type: ty, value: s[k] ?? '', placeholder: t('db.' + k), autocomplete: 'off' }); return inputs[k]; };
    for (const k of Object.keys(inputs)) delete inputs[k];
    const selected = h('input', { type: 'text', readonly: true, value: s.path, placeholder: t('db.no_file'), 'aria-label': t('db.filename') });
    const fileGroup = 'db-file-mode-' + Math.random().toString(36).slice(2);
    const choices = !existing ? h('fieldset', { class: 'rc17-db-file-choices' }, h('legend', {}, t('db.sqlite_action')),
      ['database', 'database_new'].map((value) => h('label', {}, h('input', { type: 'radio', name: fileGroup, value, checked: fileMode === value,
        onchange: () => { read(); fileMode = value; s.path = ''; render(); box.dispatchEvent(new Event('change', { bubbles: true })); } }),
      ' ', t(value === 'database' ? 'db.use_existing' : 'db.create_empty')))) : null;
    const browse = button('picker.browse', async () => {
      const path = await pickPath({ purpose: existing ? 'database' : fileMode });
      if (path) {
        s.path = path.absolute_path; selected.value = s.path;
        box.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    mount(box, type, s.type === 'sqlite' ? [choices,
      field('db.filename', h('div', { class: 'rc17-db-path' }, selected, browse), existing || fileMode === 'database' ? 'picker.database_help' : 'picker.database_new_help')]
      : [field('db.host', mk('host')), field('db.port', mk('port', 'number')), field('db.database', mk('database')), field('db.user', mk('user')),
        field('db.password', mk('password', 'password'), existing ? 'db.password_keep' : null), h('p', { class: 'hint' }, t('db.mariadb_privileges'))]);
  };
  const read = () => { for (const [k, el] of Object.entries(inputs)) s[k] = el.value; };
  render();
  return { el: box, value: () => { read(); return { ...s }; } };
}

export async function database(main, state) {
  const d = await get('/api/admin/db');
  const reload = () => database(main, state);
  const form = dbForm({ type: d.current?.type });
  const result = h('div', { class: 'rc17-db-result', 'aria-live': 'polite' });
  const hashMode = h('select', {}, ['none', 'sample', 'full'].map((m) => h('option', { value: m }, t('db.hash_mode.' + m))));
  const steps = h('ol', { class: 'steps rc17-db-steps' }, ['db.step_choose', 'db.step_test', 'db.step_switch'].map((key) => h('li', {}, t(key))));
  let lastTest = null; let lastBody = null;
  const testedTarget = () => !!(lastTest?.reachable && lastTest.compatible !== false && !lastTest.is_current);
  const updateSteps = () => {
    const settings = form.value();
    const targetChosen = settings.type === 'sqlite' ? !!settings.path : !!(settings.host && settings.database && settings.user);
    const active = testedTarget() ? 2 : targetChosen ? 1 : 0;
    [...steps.children].forEach((step, index) => {
      step.classList.toggle('active', index === active);
      step.classList.toggle('done', index < active);
      if (index === active) step.setAttribute('aria-current', 'step'); else step.removeAttribute('aria-current');
    });
  };
  const doTest = async (body) => {
    const snapshot = JSON.stringify(form.value());
    try {
      const info = await post('/api/admin/db/test', body);
      if (snapshot !== JSON.stringify(form.value())) return;
      lastTest = info; lastBody = body; updateSteps(); mount(result,
        lastTest.is_current ? h('p', { class: 'context-message' }, t('db.same_current')) : testResult(lastTest), switchButton());
    }
    catch (e) { invalidate(); toast(e.message, 'error'); }
  };
  const switchButton = () => {
    const control = button('db.switch', () => doSwitch(lastBody, lastTest), 'primary');
    control.disabled = !testedTarget();
    control.title = control.disabled ? t(lastTest?.is_current ? 'db.same_current' : 'db.test_different_first') : '';
    control.setAttribute('aria-description', control.title);
    return h('div', { class: 'rc17-db-switch-action' },
      testedTarget() ? field('db.hash_mode', hashMode, 'reset.disk_check_hint') : null,
      h('div', { class: 'actions', hidden: !testedTarget() }, control),
      !testedTarget() ? h('p', { class: 'hint' }, control.title) : null);
  };
  const invalidate = () => { lastTest = null; lastBody = null; updateSteps(); mount(result, switchButton()); };
  form.el.addEventListener('input', invalidate);
  form.el.addEventListener('change', invalidate);
  const doSwitch = async (body, info, confirmMigration = false) => {
    const ok = await modal({ titleKey: 'db.switch_title', danger: false, confirmKey: 'db.switch',
      body: h('div', {}, h('ul', {}, ['db.switch_point_pause', 'db.switch_point_old_kept', 'db.switch_point_reconcile', 'db.switch_point_rollback'].map((k) => h('li', {}, t(k)))),
        kv([['db.target', info.label], ['db.structure', t('db.structure.' + (info.database_missing ? 'absent' : info.structure))], ['db.files', String(info.files ?? 0)]]),
        h('p', { class: 'context-message' }, t('db.reload_notice'))),
      requireCheckKey: 'db.switch_check' });
    if (!ok) return;
    try {
      const r = await post('/api/admin/db/switch', { ...body, confirm: true, hash_mode: hashMode.value, confirm_migration: confirmMigration });
      toast(t('db.switched', { job: r.reconcile_job_id }), 'ok');
      location.reload();
    } catch (e) {
      if (e.code === 'needs_migration') {
        if (await modal({ titleKey: 'db.migration_title', body: h('p', {}, t('db.migration_text', { from: e.params.version, to: e.params.supported })), requireCheckKey: 'db.backup_done', confirmKey: 'db.migrate' })) {
          return doSwitch(body, info, true);
        }
      } else toast(e.message, 'error');
    }
  };
  const cur = d.current || {};
  const currentForm = dbForm(cur, { existing: true });
  const connectionResult = h('div', { class: 'rc17-db-result', 'aria-live': 'polite' });
  const checkResult = h('div', { class: 'rc17-db-result', 'aria-live': 'polite' });
  let connectionTest = null;
  const saveConnection = button(cur.type === 'mariadb' ? 'db.save_connection' : 'db.use_file', async () => {
    if (!await modal({ titleKey: 'db.save_connection', body: h('p', {}, t('db.no_copy')) })) return;
    try {
      await post('/api/admin/db/connection/save', { database: currentForm.value(), keep_password: true,
        confirm: true, test_token: connectionTest?.test_token });
      location.reload();
    } catch (error) { toast(error.message, 'error'); }
  }, 'primary');
  saveConnection.disabled = true;
  saveConnection.title = t('db.test_first');
  saveConnection.setAttribute('aria-description', saveConnection.title);
  const invalidateConnection = () => {
    connectionTest = null; saveConnection.disabled = true;
    saveConnection.title = t('db.test_first'); saveConnection.setAttribute('aria-description', saveConnection.title);
    mount(connectionResult);
  };
  currentForm.el.addEventListener('input', invalidateConnection);
  currentForm.el.addEventListener('change', invalidateConnection);
  const testConnection = async () => {
    try {
      const settings = currentForm.value();
      const data = await post('/api/admin/db/connection/test', { database: settings, keep_password: true });
      if (JSON.stringify(settings) !== JSON.stringify(currentForm.value())) return;
      connectionTest = data;
      saveConnection.disabled = !data.reachable || data.compatible === false || !data.same_identity || !data.test_token;
      saveConnection.title = t(!saveConnection.disabled ? 'db.no_copy' : !data.same_identity ? 'db.identity_refusal' : 'db.test_first');
      saveConnection.setAttribute('aria-description', saveConnection.title);
      mount(connectionResult, testResult(data), !data.same_identity ? h('p', { class: 'context-message error' }, t('db.identity_refusal')) : null);
    } catch (error) { invalidateConnection(); toast(error.message, 'error'); }
  };
  const connection = h('section', { class: 'database-connection', role: 'tabpanel', id: 'database-connection' });
  const switching = h('section', { class: 'database-switch', role: 'tabpanel', id: 'database-switch', hidden: true });
  const maintenance = h('section', { class: 'database-maintenance', role: 'tabpanel', id: 'database-maintenance', hidden: true });
  const inventory = h('div', { class: 'current-database-inventory' }, databaseInventory(d.info?.inventory));
  const fileCount = h('span', {}, d.info ? String(d.info.files) : t('common.na'));
  const openJobs = h('span', {}, d.info ? String(d.info.open_jobs) : t('common.na'));
  let destroyed = false, refreshId = 0;
  const refreshCurrent = async (event) => {
    if (!['reset_analysis', 'remove_orphan_analysis', 'orphan_cleanup'].includes(event.detail?.job?.kind)) return;
    const request = ++refreshId;
    try {
      const data = await get('/api/admin/db');
      if (destroyed || request !== refreshId) return;
      d.info = data.info;
      mount(inventory, databaseInventory(d.info?.inventory));
      mount(fileCount, d.info ? String(d.info.files) : t('common.na'));
      mount(openJobs, d.info ? String(d.info.open_jobs) : t('common.na'));
    } catch (error) { if (!destroyed && error.name !== 'AbortError') toast(error.message, 'error'); }
  };
  window.addEventListener('po:job-completed', refreshCurrent);
  const databaseNotes = h('div', { class: 'page-notes' },
    d.error && d.error.code === 'needs_migration' ? inlineNote(t('db.current_needs_migration', { from: d.error.version, to: d.error.supported }),
      h('div', { class: 'actions' }, button('db.migrate', async () => {
        if (!await modal({ titleKey: 'db.migration_title', body: h('p', {}, t('db.migration_backup')), requireCheckKey: 'db.backup_done', confirmKey: 'db.migrate' })) return;
        try { await post('/api/admin/db/migrate-schema', { confirm_backup: true }); toast(t('common.saved'), 'ok'); reload(); } catch (e) { toast(e.message, 'error'); }
      }, 'secondary small'))) : null,
    d.error && d.error.code !== 'needs_migration' ? inlineNote(t('error.' + d.error.code)) : null,
    d.recovery_mode ? inlineNote(t('db.recovery_banner')) : null);
  mount(connection,
    h('h3', {}, t('db.in_use')), badge(t(d.status.connected ? 'db.connected_status' : 'db.unreachable_status'), d.status.connected ? 'ok' : 'error'),
    kv([['db.type', cur.type ? t('db.type.' + cur.type) : null], ['picker.location', cur.type === 'sqlite' ? h('code', {}, cur.path) : cur.type ? h('code', {}, `${cur.host}:${cur.port}/${cur.database}`) : null],
      ...(cur.type === 'mariadb' ? [['db.user', cur.user], ['db.password', '******** · ' + t('db.stored_vault')]] : []),
      ['db.schema_version', d.status.schema_version ? String(d.status.schema_version) : null],
      ['db.db_id', d.database_id], ['report.col_size', d.info?.size == null ? null : fmt.bytes(d.info.size)],
      ...(!d.info?.inventory ? [['db.files', fileCount]] : []), ['db.open_jobs', openJobs],
      ['reset.last_schema_change', d.info ? h('span', {}, instant(d.info.last_update),
        d.info.schema_change?.version != null && ['created', 'migration'].includes(d.info.schema_change.kind) ?
          ' · ' + t('db.schema_' + d.info.schema_change.kind, { version: d.info.schema_change.version }) : '') : null]]),
    inventory,
    d.info && d.info.provenance ? h('p', { class: 'hint', title: fmt.dateTooltip(d.info.provenance.date) }, t('db.provenance', { source: d.info.provenance.source_db_id, date: fmt.date(d.info.provenance.date) })) : null,
    button('db.check_current', async () => {
      try {
        const data = await post('/api/admin/db/current/check');
        mount(checkResult, h('ul', {}, data.checks.map((check) => h('li', { class: check.ok ? 'ok' : 'crit' },
          check.ok ? '✓ ' : '✕ ', t('db.check.' + check.name),
          check.ms == null ? '' : ' · ' + t('db.response_time', { time: fmt.unit(check.ms, 'millisecond', { maximumFractionDigits: 1 }) }),
          check.hint ? ' · ' + t('error.' + check.hint, { reason: t('db.unreachable_status') }) : ''))));
      } catch (error) { toast(error.message, 'error'); }
    }), checkResult,
    h(cur.type === 'mariadb' ? 'section' : 'details', { class: 'card rc17-db-reconnect', open: !!d.recovery_mode },
      h(cur.type === 'mariadb' ? 'h3' : 'summary', {}, t(cur.type === 'mariadb' ? 'db.edit_connection' : 'db.locate_file')),
      h('p', { class: 'hint' }, t(cur.type === 'mariadb' ? 'db.container_paths' : 'db.locate_help')), currentForm.el,
      h('div', { class: 'actions' }, button(cur.type === 'mariadb' ? 'db.test_settings' : 'db.test_file', testConnection), saveConnection),
      connectionResult));
  mount(switching, steps,
    h('h3', {}, t('db.change')), h('p', { class: 'hint' }, t('db.change_help')), form.el,
    h('div', { class: 'actions' }, button('db.test_new', () => doTest({ database: form.value() }))), result,
    h('a', { href: '#/admin/transfer' }, t('admin.transfer')),
    d.previous.length ? [h('h3', {}, t('db.previous')), table(['db.type', 'db.target', ''], d.previous.map((p, i) => h('tr', {},
      h('td', {}, t('db.type.' + p.type)), h('td', {}, h('code', {}, p.type === 'sqlite' ? p.path : `${p.user}@${p.host}:${p.port}/${p.database}`)),
      h('td', {}, button('db.test', () => doTest({ use_previous: i }))))))] : null);
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': t('admin.database') });
  let maintenanceView = null;
    const connectionTab = h('button', { class: 'tab active', type: 'button', role: 'tab', 'aria-selected': 'true', 'aria-controls': connection.id }, t('db.current_tab'));
    const switchTab = h('button', { class: 'tab', type: 'button', role: 'tab', 'aria-selected': 'false', 'aria-controls': switching.id }, t('db.switch_tab'));
    const maintenanceTab = h('button', { class: 'tab', type: 'button', role: 'tab', 'aria-selected': 'false', 'aria-controls': maintenance.id }, t('reset.maintenance'));
    maintenanceTab.disabled = !state.perms.reset_analysis || d.recovery_mode;
    maintenanceTab.title = maintenanceTab.disabled ? t(d.recovery_mode ? 'db.recovery_banner' : 'error.forbidden') : '';
    maintenanceTab.setAttribute('aria-description', maintenanceTab.title);
    const selectTab = async (selected) => {
      if (selected.disabled) return;
      connection.hidden = selected !== connectionTab;
      switching.hidden = selected !== switchTab;
      maintenance.hidden = selected !== maintenanceTab;
      for (const tab of [connectionTab, switchTab, maintenanceTab]) {
        tab.classList.toggle('active', tab === selected);
        tab.setAttribute('aria-selected', String(tab === selected));
        tab.tabIndex = tab === selected ? 0 : -1;
      }
      if (selected === maintenanceTab && !maintenanceView) {
        try { maintenanceView = await maintenancePanel(maintenance); } catch (error) { toast(error.message, 'error'); }
      }
    };
    connectionTab.addEventListener('click', () => selectTab(connectionTab));
    switchTab.addEventListener('click', () => selectTab(switchTab));
    maintenanceTab.addEventListener('click', () => selectTab(maintenanceTab));
    tabs.append(connectionTab, switchTab, maintenanceTab);
    tabs.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const enabled = [...tabs.querySelectorAll('button:not(:disabled)')];
      const index = enabled.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 :
        (index + (event.key === 'ArrowLeft' ? -1 : 1) + enabled.length) % enabled.length;
      event.preventDefault(); enabled[next].focus(); selectTab(enabled[next]);
    });
  invalidate();
  shell(main, state, 'database', 'admin.database', databaseNotes, tabs, connection, switching, maintenance);
  return { destroy: () => { destroyed = true; window.removeEventListener('po:job-completed', refreshCurrent); maintenanceView?.destroy(); } };
}

// --- audit ------------------------------------------------------------------------------------------------
export async function audit(main, state) {
  const view = await securityActivity(main, state, true);
  main.prepend(...adminNav(state, 'audit'));
  return view;
}

// --- security: key rotation -------------------------------------------------------------------------------
export async function security(main, state) {
  const area = h('div', {});
  const start = async () => {
    if (!await modal({ titleKey: 'security.rotate', body: h('p', {}, t('security.rotate_intro')), confirmKey: 'common.continue' })) return;
    let r;
    try { r = await post('/api/admin/key/prepare'); } catch (e) { toast(e.message, 'error'); return; }
    const confirmInput = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false' });
    mount(area, h('div', { class: 'context-message warn' }, h('p', {}, t('security.new_key_once')), h('pre', { class: 'secret' }, 'APP_MASTER_KEY=' + r.new_key),
      h('ol', {}, ['security.step_save', 'security.step_paste', 'security.step_env', 'security.step_restart'].map((k) => h('li', {}, t(k)))),
      field('security.paste_key', confirmInput),
      h('div', { class: 'actions' }, button('security.commit', async () => {
        try { await post('/api/admin/key/commit', { new_key: confirmInput.value.replace(/^APP_MASTER_KEY=/, '').trim() }); mount(area, h('p', { class: 'context-message ok' }, t('security.rotated'))); } catch (e) { toast(e.message, 'error'); }
      }, 'danger solid'))));
  };
  shell(main, state, 'security', 'admin.security',
    h('h3', {}, t('security.network')), h('p', {}, t('security.network_text')),
    h('h3', {}, t('security.key')), h('p', {}, t('security.key_text')), h('p', { class: 'context-message warn' }, t('security.key_loss')),
    h('div', { class: 'actions' }, button('security.rotate', start, 'primary')), area);
}
