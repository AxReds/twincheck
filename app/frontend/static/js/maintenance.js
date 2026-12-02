import { h, mount, field, button, table, toast, modal, bindFieldValidation, validateFields, fieldError, actionAvailability, primaryAvailability } from './dom.js';
import { t, fmt } from './i18n.js';
import { get, post } from './api.js';
import { jobList, poll, waitForJob, inlineNote } from './components.js';
import { databaseInventory } from './database-inventory.js';
import { dialogMessage } from './notifications.js';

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

function resetSummary(result) {
  return ['files', 'dup_groups', 'jobs', 'plan_items', 'review_items']
    .map((key) => t('reset.summary.' + key, { count: result.counts[key] || 0 })).join(' · ');
}

export async function maintenancePanel(container) {
  const data = await get('/api/admin/users');
  const me = data.users.find((user) => user.role === 'admin');
  const reset = h('section', { class: 'rc17-maintenance-section' });
  const orphans = h('section', { class: 'orphan-maintenance rc17-maintenance-section' });
  const lockNote = inlineNote(t('reset.other_wizard'));
  lockNote.hidden = true;
  container.closest('main')?.querySelector('.header-note-slot')?.appendChild(lockNote);
  const resetBody = h('fieldset', { class: 'rc17-maintenance-body wizard-step' });
  const orphanBody = h('fieldset', { class: 'rc17-maintenance-body wizard-step' });
  const jobs = h('section', { class: 'maintenance-jobs' });
  mount(reset, resetBody); mount(orphans, orphanBody);
  mount(container, reset, orphans, jobs);
  let stop = () => {}, active = null, destroyed = false, orphanGeneration = 0;
  const ownJobs = new Set();
  let choices = { owner: '', history: false, diagnostics: false, security: false };
  const savedDescriptions = new WeakMap();
  const lockOther = () => {
    lockNote.hidden = !active;
    for (const [section, body, locked] of [[reset, resetBody, active === 'orphan'], [orphans, orphanBody, active === 'reset']]) {
      body.disabled = locked;
      section.setAttribute('aria-disabled', String(locked));
      body.title = locked ? t('reset.other_wizard') : '';
      body.setAttribute('aria-description', body.title);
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
  const historyWarning = (result) => result.options.history
    ? h('p', { class: 'context-message error' }, t('reset.history_warning', { count: result.history_moves || 0 })) : null;
  const cancelReset = () => { choices = { owner: '', history: false, diagnostics: false, security: false }; renderReset(); };
  const exportFirst = async (wizard, refreshPreview) => {
    try {
      const preview = await post('/api/admin/transfer/preview', { mode: 'export' });
      const password = h('input', { type: 'password', autocomplete: 'new-password' });
      const repeat = h('input', { type: 'password', autocomplete: 'new-password' });
      const body = h('div', {}, h('p', { class: 'context-message' }, t('reset.export_all_users')),
        h('p', {}, t('transfer.rows') + ': ' + fmt.number(preview.source?.rows || 0)),
        field('transfer.passphrase', password, 'transfer.passphrase_hint'), field('transfer.passphrase_confirm', repeat));
      bindFieldValidation(password, (value) => value.length >= 12 ? '' : t(value ? 'error.weak_passphrase' : 'validation.required'));
      bindFieldValidation(repeat, (value) => value && value === password.value ? '' : t(value ? 'error.password_mismatch' : 'validation.required'));
      await modal({ titleKey: 'reset.export_first', body, confirmKey: 'transfer.start', onConfirm: async () => {
        if (!validateFields(password, repeat)) return false;
        const response = await post('/api/admin/transfer/start', { mode: 'export', passphrase: password.value, confirm: true });
        ownJobs.add(response.job_id);
        password.value = repeat.value = '';
        const job = await waitForJob(response.job_id);
        if (job.status !== 'completed') throw new Error(job.error || t('job.status.' + job.status));
        if (wizard.isConnected) await refreshPreview();
        if (wizard.isConnected) wizard.appendChild(h('p', { class: 'context-message ok' },
          h('a', { class: 'btn secondary', href: '/api/admin/archives/exports/' + encodeURIComponent(response.name), download: response.name }, t('transfer.download'))));
        return true;
      } });
    } catch (error) { dialogMessage(wizard, error.message); }
  };
  const watchJob = (jobId, wizard, onComplete) => {
    ownJobs.add(jobId);
    stop();
    mount(wizard, h('p', { role: 'status' }, t('validation.pending')));
    stop = poll(async () => {
      const job = await get('/api/jobs/' + jobId);
      if (destroyed || !wizard.isConnected) return;
      await maintenanceJobs.refresh();
      if (['completed', 'failed', 'interrupted', 'cancelled'].includes(job.status)) {
        stop(); active = null; lockOther();
        mount(wizard);
        if (job.status === 'completed') await onComplete(job);
        else wizard.appendChild(button('common.cancel', cancelReset));
      }
    }, 1000, wizard);
  };
  const showConfirmation = (result, wizard, showPreview) => {
    const text = h('input', { type: 'text', autocomplete: 'off', placeholder: 'RESET' });
    const password = h('input', { type: 'password', autocomplete: 'current-password' });
    const target = result.target_username || t('reset.all_users');
    let pending = false;
    const confirm = button('reset.run', async () => {
      if (pending || !validateFields(text, password)) return;
      pending = true;
      primaryAvailability(confirm, false, t('validation.pending'));
      try {
        const response = await post('/api/admin/db/reset/confirm', { ...result.options, fingerprint: result.fingerprint,
          confirm: text.value, password: password.value });
        password.value = '';
        watchJob(response.job_id, wizard, async () => {
          const anotherUser = result.options.owner && result.options.owner !== me?.id;
          wizard.append(h('p', { class: 'context-message ok' }, t('reset.done')),
            anotherUser ? h('p', {}, t('reset.owner_must_analyze', { user: target })) : h('a', { href: '#/analyze', class: 'btn primary' }, t('scan.analyze_library')),
            h('a', { href: '#/home', class: 'btn secondary' }, t('nav.home')),
            button('common.cancel', cancelReset));
          await loadOrphans();
        });
      } catch (error) {
        pending = false;
        if (error.code === 'wrong_password') fieldError(password, error.message, { clear: true, focus: true });
        else dialogMessage(wizard, error.message);
        validate();
      }
    }, 'danger solid');
    const validate = () => primaryAvailability(confirm, !pending && text.value === 'RESET' && Boolean(password.value),
      t(pending ? 'validation.pending' : 'reset.confirm_required'), () => { if (!pending) validateFields(text, password); });
    mount(wizard, h('h3', {}, t('reset.step3')),
      h('p', { class: 'context-message' }, t('reset.confirm_summary', { user: target, summary: resetSummary(result) })),
      resetPreview(result), historyWarning(result),
      field('reset.type_reset', text), field('reset.password', password),
      h('div', { class: 'actions' }, confirm, button('common.back', showPreview), button('common.cancel', cancelReset)));
    bindFieldValidation(text, (value) => value === 'RESET' ? '' : t(value ? 'validation.confirm_token' : 'validation.required', { token: 'RESET' }));
    bindFieldValidation(password, (value) => value ? '' : t('validation.required'));
    text.addEventListener('input', validate); password.addEventListener('input', validate);
    wizard.onkeydown = (event) => {
      if (event.key === 'Enter' && event.target.matches('input')) {
        event.preventDefault();
        confirm.click();
      }
      if (event.key === 'Escape') { event.preventDefault(); cancelReset(); }
    };
    validate();
    text.focus();
  };
  const renderReset = () => {
    active = null; lockOther();
    const owner = h('select', {}, h('option', { value: '' }, t('reset.choose_user')),
      h('option', { value: '__all__' }, t('reset.all_users')),
      data.users.map((user) => h('option', { value: user.id }, user.username)));
    owner.value = choices.owner;
    const checks = Object.fromEntries(['history', 'diagnostics', 'security'].map((key) => [key, h('input', { type: 'checkbox', checked: choices[key] })]));
    const warning = h('p', { class: 'context-message error', hidden: !choices.history }, t('reset.history_warning', { count: 0 }));
    const wizard = h('div', { class: 'reset-wizard dialog-message-slot wizard-step' });
    wizard.onkeydown = (event) => { if (event.key === 'Escape') { event.preventDefault(); cancelReset(); } };
    const options = () => ({ owner: owner.value === '__all__' ? null : owner.value,
      ...Object.fromEntries(Object.entries(checks).map(([key, input]) => [key, input.checked])) });
    let warningRequest = 0;
    const remember = async () => {
      choices = { ...options(), owner: owner.value };
      warning.hidden = !choices.history;
      const request = ++warningRequest;
      if (choices.history && choices.owner) {
        try {
          const result = await post('/api/admin/db/reset/preview', options());
          if (request === warningRequest && warning.isConnected) warning.textContent = t('reset.history_warning', { count: result.history_moves || 0 });
        } catch (error) {
          if (request === warningRequest && warning.isConnected) {
            warning.hidden = true;
            dialogMessage(wizard, error.message);
          }
        }
      }
    };
    owner.addEventListener('change', remember);
    Object.values(checks).forEach((input) => input.addEventListener('change', remember));
    const preview = button('reset.preview', async () => {
      if (active || !validateFields(owner)) return;
      actionAvailability(preview, false, t('validation.pending'));
      active = 'reset'; lockOther();
      try {
        let result = await post('/api/admin/db/reset/preview', options());
        const refreshPreview = async () => {
          for (let attempt = 0; ; attempt++) {
            try { result = await post('/api/admin/db/reset/preview', result.options); break; }
            catch (error) {
              if (attempt >= 4 || !['reset_busy', 'maintenance'].includes(error.code)) throw error;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
          showPreview();
        };
        const showPreview = () => {
          wizard.onkeydown = null;
          mount(wizard, h('h3', {}, t('reset.step2')),
            databaseInventory(result.inventory, result.target_username || (result.options.owner ? owner.selectedOptions[0].textContent : null)),
            resetPreview(result), historyWarning(result), h('h4', {}, t('reset.kept')), h('p', {}, t('reset.kept_list')),
            button('reset.export_first', () => exportFirst(wizard, refreshPreview)),
            h('p', { class: 'hint' }, t('reset.export_all_users')),
            h('div', { class: 'actions' }, button('common.continue', () => showConfirmation(result, wizard, showPreview), 'primary'),
              button('common.back', renderReset), button('common.cancel', cancelReset)));
          wizard.onkeydown = (event) => { if (event.key === 'Escape') { event.preventDefault(); cancelReset(); } };
        };
        showPreview();
      } catch (error) { dialogMessage(wizard, error.message); active = null; lockOther(); actionAvailability(preview, true, ''); }
    }, 'primary');
    mount(resetBody, h('legend', {}, t('reset.title')), h('p', {}, t('reset.intro')), wizard);
    mount(wizard, h('h3', {}, t('reset.step1')), field('reset.scope', owner),
      h('div', { class: 'rc17-reset-options' }, Object.entries(checks).map(([key, input]) => field('reset.' + key, input, 'reset.' + key + '_hint'))),
      warning, h('div', { class: 'actions' }, preview, button('common.cancel', cancelReset)));
    bindFieldValidation(owner, (value) => value ? '' : t('reset.choose_user'));
    if (choices.history) remember();
  };
  const orphanRows = (result) => {
    const counts = { ...result.counts, dup_groups: result.counts.dup_groups ?? result.counts.duplicate_groups ?? 0 };
    delete counts.duplicate_groups;
    return table(['reset.category', 'reset.deleted'], Object.entries(counts).map(([key, count]) =>
      h('tr', {}, h('td', {}, t('reset.count.' + key)), h('td', {}, fmt.number(count)))));
  };
  const loadOrphans = async () => {
    const request = ++orphanGeneration;
    const preview = await post('/api/admin/db/orphans/preview');
    if (destroyed || request !== orphanGeneration) return;
    const showPreview = async () => {
      if (active && active !== 'orphan') return;
      active = 'orphan'; lockOther();
      try {
        const result = await post('/api/admin/db/orphans/preview');
        const password = h('input', { type: 'password', autocomplete: 'current-password' });
        let pending = false;
        const confirm = button('common.confirm', async () => {
          if (pending || !validateFields(password)) return;
          pending = true;
          primaryAvailability(confirm, false, t('validation.pending'));
          try {
            const response = await post('/api/admin/db/orphans/confirm', { fingerprint: result.fingerprint, confirm: true, password: password.value });
            password.value = '';
            watchJob(response.job_id, orphanBody, async () => { toast(t('orphan.done'), 'ok'); await loadOrphans(); });
          } catch (error) {
            pending = false;
            if (error.code === 'wrong_password') fieldError(password, error.message, { clear: true, focus: true });
            else dialogMessage(orphanBody, error.message);
            available();
          }
        }, 'danger solid');
        const available = () => primaryAvailability(confirm, !pending && Boolean(password.value),
          t(pending ? 'validation.pending' : 'reset.password_required'), () => { if (!pending) validateFields(password); });
        const cancel = () => { active = null; lockOther(); loadOrphans().catch((error) => toast(error.message, 'error')); };
        mount(orphanBody, h('legend', {}, t('orphan.remove')), databaseInventory(result.inventory), orphanRows(result),
          h('p', { class: 'context-message' }, t('orphan.no_files')), field('reset.password', password),
          h('div', { class: 'actions' }, confirm, button('common.back', cancel), button('common.cancel', cancel)));
        bindFieldValidation(password, (value) => value ? '' : t('validation.required'));
        password.addEventListener('input', available);
        password.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') { event.preventDefault(); confirm.click(); }
        });
        orphanBody.onkeydown = (event) => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } };
        available();
        password.focus();
      } catch (error) { active = null; lockOther(); dialogMessage(orphanBody, error.message); }
    };
    const remove = button('orphan.remove', showPreview, 'danger-outline');
    orphanBody.onkeydown = null;
    const any = Object.values(preview.counts).some((count) => count > 0);
    actionAvailability(remove, any, t('common.empty_list'));
    if (any) remove.title = t('orphan.help');
    mount(orphanBody, h('legend', {}, t('orphan.remove')), h('p', {}, t('orphan.count', { count: preview.counts.files })),
      databaseInventory(preview.inventory), h('p', { class: 'hint' }, t('orphan.help')),
      preview.kept_history_previews ? h('p', { class: 'hint' }, t('reset.kept_history_previews', { count: preview.kept_history_previews })) : null,
      h('div', { class: 'actions' }, remove));
    lockOther();
  };
  const completed = (event) => {
    if (!['completed', 'failed', 'cancelled'].includes(event.detail?.job?.status)) return;
    if (ownJobs.has(event.detail.job.id)) return;
    if (active) {
      renderReset();
      resetBody.prepend(h('p', { class: 'context-message warn' }, t('error.reset_stale')));
    }
    loadOrphans().catch((error) => toast(error.message, 'error'));
    maintenanceJobs.refresh().catch((error) => toast(error.message, 'error'));
  };
  window.addEventListener('po:job-completed', completed);
  const maintenanceJobs = jobList(jobs, 'kind=maintenance');
  renderReset();
  try { await loadOrphans(); }
  catch (error) {
    mount(orphanBody, h('legend', {}, t('orphan.remove')), h('p', { class: 'hint' }, error.message),
      button('reset.refresh', () => loadOrphans().catch((error) => toast(error.message, 'error'))));
  }
  return { destroy: () => {
    destroyed = true; orphanGeneration++; stop(); maintenanceJobs.stop();
    lockNote.remove();
    window.removeEventListener('po:job-completed', completed);
  } };
}
