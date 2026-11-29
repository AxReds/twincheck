import { h, mount, field, button, table, toast, modal } from './dom.js';
import { t, fmt } from './i18n.js';
import { get, post } from './api.js';
import { jobCard, poll, waitForJob } from './components.js';

export async function maintenancePanel(container) {
  const data = await get('/api/admin/users');
  const reset = h('section', {});
  const orphans = h('section', { class: 'orphan-maintenance' });
  mount(container, reset, orphans);
  let stop = () => {};
  const render = () => {
    const owner = h('select', {}, h('option', { value: '' }, t('reset.all_users')),
      data.users.map((user) => h('option', { value: user.id }, user.username)));
    const checks = Object.fromEntries(['history', 'diagnostics', 'security'].map((key) => [key, h('input', { type: 'checkbox' })]));
    const wizard = h('div', { class: 'reset-wizard' });
    const options = () => ({ owner: owner.value || null, ...Object.fromEntries(Object.entries(checks).map(([key, input]) => [key, input.checked])) });
    const preview = async (event) => {
      const control = event.currentTarget;
      control.disabled = true;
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
                if (['completed', 'failed', 'interrupted'].includes(job.status)) stop();
              }, 1500, wizard);
            } catch (error) { toast(error.message, 'error'); control.disabled = false; }
          }, 'danger');
          confirm.disabled = true;
          const validate = () => { confirm.disabled = text.value !== 'RESET' || !password.value; };
          text.addEventListener('input', validate);
          password.addEventListener('input', validate);
          mount(wizard, h('h3', {}, t('reset.step3')), h('p', { class: 'notice' }, t('reset.no_files')),
            field('reset.type_reset', text), field('reset.password', password),
            h('div', { class: 'actions' }, button('common.back', render), confirm));
        };
        mount(wizard, h('h3', {}, t('reset.step2')),
          table(['reset.deleted', 'report.col_count'], Object.entries(result.counts).map(([key, count]) =>
            h('tr', {}, h('td', {}, t('reset.count.' + key)), h('td', {}, fmt.number(count))))),
          h('h4', {}, t('reset.kept')), h('p', {}, t('reset.kept_list')),
          h('a', { href: '#/admin/transfer' }, t('reset.export_first')),
          h('div', { class: 'actions' }, button('common.back', render), button('common.continue', confirmation, 'primary')));
      } catch (error) { toast(error.message, 'error'); control.disabled = false; }
    };
    mount(reset, h('h3', {}, t('reset.title')), h('p', {}, t('reset.intro')), wizard);
    mount(wizard, h('h3', {}, t('reset.step1')), field('reset.scope', owner),
      Object.entries(checks).map(([key, input]) => field('reset.' + key, input)),
      h('p', { class: 'notice error' }, t('reset.history_warning')),
      h('div', { class: 'actions' }, button('reset.preview', preview, 'primary')));
  };
  render();
  const loadOrphans = async () => {
    const preview = await post('/api/admin/db/orphans/preview');
    const remove = button('orphan.remove', async (event) => {
      const control = event.currentTarget;
      control.disabled = true;
      try {
        const current = await post('/api/admin/db/orphans/preview');
        if (!await modal({ titleKey: 'orphan.remove', confirmKey: 'common.confirm', danger: true,
          body: h('div', {}, h('p', {}, t('orphan.help')),
            table(['reset.deleted', 'report.col_count'], Object.entries(current.counts).map(([key, count]) =>
              h('tr', {}, h('td', {}, t('reset.count.' + key)), h('td', {}, fmt.number(count)))))) })) return;
        const response = await post('/api/admin/db/orphans/confirm', { fingerprint: current.fingerprint, confirm: true });
        const job = await waitForJob(response.job_id);
        if (job.status !== 'completed') throw new Error(job.error || t('job.status.' + job.status));
        toast(t('orphan.done'), 'ok');
        await loadOrphans();
      } catch (error) { toast(error.message, 'error'); }
      finally { if (control.isConnected) control.disabled = false; }
    }, 'danger-outline');
    remove.disabled = !preview.counts.files;
    remove.title = preview.counts.files ? t('orphan.help') : t('common.empty_list');
    remove.setAttribute('aria-description', remove.title);
    mount(orphans, h('h3', {}, t('orphan.remove')), h('p', {}, t('orphan.count', { count: preview.counts.files })),
      h('p', { class: 'hint' }, t('orphan.help')), h('div', { class: 'actions' }, remove));
  };
  await loadOrphans();
  return { destroy: () => stop() };
}
