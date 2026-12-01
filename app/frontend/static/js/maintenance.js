import { h, mount, field, button, table, toast, modal } from './dom.js';
import { t, fmt } from './i18n.js';
import { get, post } from './api.js';
import { jobCard, poll, waitForJob } from './components.js';
import { databaseInventory } from './database-inventory.js';

const analysisCategories = ['files', 'dup_groups', 'review_items', 'plan_items', 'jobs'];
const optionalCategories = { manifest: 'history', move_journal: 'history', meta_changes: 'history', run_log: 'diagnostics', security: 'security' };

function resetPreview(result) {
  const counts = { ...result.counts, dup_groups: result.counts.dup_groups ?? result.counts.duplicate_groups ?? 0 };
  delete counts.duplicate_groups;
  const categories = [...new Set([...analysisCategories, ...Object.keys(optionalCategories), ...Object.keys(counts)])];
  return table(['reset.category', 'reset.deleted', 'reset.kept_column'], categories.map((key) => {
    const removed = !optionalCategories[key] || result.options[optionalCategories[key]];
    return h('tr', {}, h('td', {}, t('reset.count.' + key)),
      h('td', {}, removed ? fmt.number(counts[key] || 0) : '—'),
      h('td', {}, removed ? '—' : result.kept_counts?.[key] == null ? t('reset.kept_state') : fmt.number(result.kept_counts[key])));
  }));
}

export async function maintenancePanel(container) {
  const data = await get('/api/admin/users');
  const reset = h('section', { class: 'rc17-maintenance-section' });
  const orphans = h('section', { class: 'orphan-maintenance rc17-maintenance-section' });
  const resetLock = h('p', { class: 'hint rc17-maintenance-lock', hidden: true }, t('reset.other_wizard'));
  const orphanLock = h('p', { class: 'hint rc17-maintenance-lock', hidden: true }, t('reset.other_wizard'));
  const resetBody = h('fieldset', { class: 'rc17-maintenance-body' });
  const orphanBody = h('fieldset', { class: 'rc17-maintenance-body' });
  mount(reset, resetLock, resetBody); mount(orphans, orphanLock, orphanBody);
  mount(container, reset, orphans);
  let stop = () => {}, active = null;
  const savedDescriptions = new WeakMap();
  const lockOther = () => {
    for (const [section, body, notice, locked] of [[reset, resetBody, resetLock, active === 'orphan'], [orphans, orphanBody, orphanLock, active === 'reset']]) {
      body.disabled = locked;
      section.setAttribute('aria-disabled', String(locked));
      body.title = locked ? t('reset.other_wizard') : '';
      body.setAttribute('aria-description', body.title);
      notice.hidden = !locked;
      for (const control of body.querySelectorAll('button,input,select')) {
        if (locked) {
          if (!savedDescriptions.has(control)) savedDescriptions.set(control, [control.title, control.getAttribute('aria-description')]);
          control.title = t('reset.other_wizard');
          control.setAttribute('aria-description', control.title);
        } else if (savedDescriptions.has(control)) {
          const [title, description] = savedDescriptions.get(control);
          control.title = title;
          if (description == null) control.removeAttribute('aria-description'); else control.setAttribute('aria-description', description);
          savedDescriptions.delete(control);
        }
      }
    }
  };
  const render = () => {
    active = null; lockOther();
    const owner = h('select', {}, h('option', { value: '' }, t('reset.all_users')),
      data.users.map((user) => h('option', { value: user.id }, user.username)));
    const checks = Object.fromEntries(['history', 'diagnostics', 'security'].map((key) => [key, h('input', { type: 'checkbox' })]));
    const historyWarning = h('p', { class: 'notice error', hidden: true }, t('reset.history_warning'));
    checks.history.addEventListener('change', () => { historyWarning.hidden = !checks.history.checked; });
    const wizard = h('div', { class: 'reset-wizard' });
    const options = () => ({ owner: owner.value || null, ...Object.fromEntries(Object.entries(checks).map(([key, input]) => [key, input.checked])) });
    const preview = async (event) => {
      if (active) return;
      const control = event.currentTarget;
      control.disabled = true;
      active = 'reset'; lockOther();
      try {
        const result = await post('/api/admin/db/reset/preview', options());
        const confirmation = () => {
          const text = h('input', { type: 'text', autocomplete: 'off', placeholder: 'RESET' });
          const password = h('input', { type: 'password', autocomplete: 'current-password' });
          const confirm = button('reset.run', async (event) => {
            const control = event.currentTarget;
            control.disabled = true;
            try {
              const response = await post('/api/admin/db/reset/confirm', { ...result.options, fingerprint: result.fingerprint,
                confirm: text.value, password: password.value });
              password.value = '';
              mount(wizard);
              stop = poll(async () => {
                const job = await get('/api/jobs/' + response.job_id);
                if (!wizard.isConnected) return;
                mount(wizard, jobCard(job), job.status === 'completed' ? [
                  h('p', { class: 'notice ok' }, t('reset.done')), h('a', { href: '#/home' }, t('nav.home')),
                  h('a', { href: '#/analyze', class: 'btn' }, t('scan.analyze_library'))] : null);
                if (['completed', 'failed', 'interrupted'].includes(job.status)) {
                  stop(); active = null; lockOther();
                }
              }, 1500, wizard);
            } catch (error) { toast(error.message, 'error'); control.disabled = false; }
          }, 'danger');
          const validate = () => {
            confirm.disabled = text.value !== 'RESET' || !password.value;
            confirm.title = confirm.disabled ? t('reset.confirm_required') : '';
            confirm.setAttribute('aria-description', confirm.title);
          };
          validate();
          text.addEventListener('input', validate);
          password.addEventListener('input', validate);
          mount(wizard, h('h3', {}, t('reset.step3')), h('p', { class: 'notice' }, t('reset.no_files')),
            result.options.history ? h('p', { class: 'notice error' }, t('reset.history_warning')) : null,
            field('reset.type_reset', text), field('reset.password', password),
            h('div', { class: 'actions' }, button('common.back', showPreview), confirm));
        };
        const showPreview = () => mount(wizard, h('h3', {}, t('reset.step2')), databaseInventory(result.inventory), resetPreview(result),
          result.options.history ? h('p', { class: 'notice error' }, t('reset.history_warning')) : null,
          h('h4', {}, t('reset.kept')), h('p', {}, t('reset.kept_list')),
          h('a', { href: '#/admin/transfer' }, t('reset.export_first')),
          h('div', { class: 'actions' }, button('common.back', render), button('common.continue', confirmation, 'primary')));
        showPreview();
      } catch (error) {
        toast(error.message, 'error'); control.disabled = false;
        active = null; lockOther();
      }
    };
    mount(resetBody, h('legend', {}, t('reset.title')), h('p', {}, t('reset.intro')), wizard);
    mount(wizard, h('h3', {}, t('reset.step1')), field('reset.scope', owner),
      h('div', { class: 'rc17-reset-options' }, Object.entries(checks).map(([key, input]) => field('reset.' + key, input, 'reset.' + key + '_hint'))),
      historyWarning, h('div', { class: 'actions' }, button('reset.preview', preview, 'primary')));
  };
  render();
  const loadOrphans = async () => {
    const preview = await post('/api/admin/db/orphans/preview');
    const remove = button('orphan.remove', async (event) => {
      if (active) return;
      const control = event.currentTarget;
      control.disabled = true; active = 'orphan'; lockOther();
      try {
        const current = await post('/api/admin/db/orphans/preview');
        const counts = { ...current.counts, dup_groups: current.counts.dup_groups ?? current.counts.duplicate_groups ?? 0 };
        delete counts.duplicate_groups;
        const categories = [...new Set(['files', 'dup_groups', 'review_items', 'plan_items', ...Object.keys(counts)])];
        if (!await modal({ titleKey: 'orphan.remove', confirmKey: 'common.confirm', danger: true,
          body: h('div', {}, databaseInventory(current.inventory),
            table(['reset.category', 'reset.deleted'], categories.map((key) =>
              h('tr', {}, h('td', {}, t('reset.count.' + key)), h('td', {}, fmt.number(counts[key] || 0))))),
            h('p', { class: 'notice' }, t('orphan.no_files'))) })) return;
        const response = await post('/api/admin/db/orphans/confirm', { fingerprint: current.fingerprint, confirm: true });
        const job = await waitForJob(response.job_id);
        if (job.status !== 'completed') throw new Error(job.error || t('job.status.' + job.status));
        toast(t('orphan.done'), 'ok');
        await loadOrphans();
      } catch (error) { toast(error.message, 'error'); }
      finally {
        active = null; lockOther();
        if (control.isConnected) control.disabled = false;
      }
    }, 'danger-outline');
    remove.disabled = !preview.counts.files;
    remove.title = preview.counts.files ? t('orphan.help') : t('common.empty_list');
    remove.setAttribute('aria-description', remove.title);
    mount(orphanBody, h('legend', {}, t('orphan.remove')), h('p', {}, t('orphan.count', { count: preview.counts.files })),
      databaseInventory(preview.inventory), h('p', { class: 'hint' }, t('orphan.help')), h('div', { class: 'actions' }, remove));
    lockOther();
  };
  await loadOrphans();
  return { destroy: () => stop() };
}
