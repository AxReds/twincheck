import { h, mount, field, button, table, toast } from './dom.js';
import { t, fmt } from './i18n.js';
import { get, post } from './api.js';
import { jobCard, poll } from './components.js';

export async function maintenancePanel(container) {
  const data = await get('/api/admin/users');
  let stop = () => {};
  const render = () => {
    const owner = h('select', {}, h('option', { value: '' }, t('reset.all_users')),
      data.users.map((user) => h('option', { value: user.id }, user.username)));
    const checks = Object.fromEntries(['history', 'diagnostics', 'security'].map((key) => [key, h('input', { type: 'checkbox' })]));
    const wizard = h('div', { class: 'reset-wizard' });
    const options = () => ({ owner: owner.value || null, ...Object.fromEntries(Object.entries(checks).map(([key, input]) => [key, input.checked])) });
    const preview = async (event) => {
      event.currentTarget.disabled = true;
      try {
        const result = await post('/api/admin/db/reset/preview', options());
        const confirmation = () => {
          const text = h('input', { type: 'text', autocomplete: 'off', placeholder: 'RESET' });
          const password = h('input', { type: 'password', autocomplete: 'current-password' });
          const confirm = button('reset.run', async (event) => {
            event.currentTarget.disabled = true;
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
            } catch (error) { toast(error.message, 'error'); event.currentTarget.disabled = false; }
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
      } catch (error) { toast(error.message, 'error'); event.currentTarget.disabled = false; }
    };
    mount(container, h('h3', {}, t('reset.title')), h('p', {}, t('reset.intro')), wizard);
    mount(wizard, h('h3', {}, t('reset.step1')), field('reset.scope', owner),
      Object.entries(checks).map(([key, input]) => field('reset.' + key, input)),
      h('p', { class: 'notice error' }, t('reset.history_warning')),
      h('div', { class: 'actions' }, button('reset.preview', preview, 'primary')));
  };
  render();
  return { destroy: () => stop() };
}
