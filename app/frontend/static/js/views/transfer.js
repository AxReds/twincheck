// Export / import / direct migration between databases (admin only).
import { h, mount, button, field, table, modal, toast, instant, bindFieldValidation, validateFields, fieldError, clearFieldError, dataView, primaryAvailability, fieldsValid } from '../dom.js';
import { t, fmt } from '../i18n.js';
import { get, post, del, uploadFile } from '../api.js';
import { jobList, jobCard, observeJobs, kv, poll, pageHeader, inlineNote, exportPassphraseFields } from '../components.js';
import { adminNav, dbForm } from './admin.js';
import { pickPath } from '../picker.js';

export async function transfer(main, state) {
  let mode = 'export';
  const body = h('div', { class: 'wizard-step' });
  const archivesBox = h('div', {});
  const jobsBox = h('div', { class: 'transfer-jobs' });
  const updateJobs = dataView(jobsBox);
  const tabs = h('div', { class: 'tabs', role: 'tablist' });

  const loadArchives = async () => {
    const a = await get('/api/admin/archives');
    const rows = (where) => a[where].map((x) => h('tr', {}, h('td', {}, h('code', {}, x.name)), h('td', {}, fmt.bytes(x.bytes)), h('td', {}, instant(new Date(x.modified * 1000).toISOString())),
      h('td', { class: 'actions' },
        where === 'exports' ? h('a', { class: 'btn small', href: '/api/admin/archives/exports/' + encodeURIComponent(x.name), download: x.name }, t('transfer.download')) : null,
        button('common.delete', async () => {
          if (!await modal({ titleKey: 'transfer.delete_archive', body: h('p', {}, t('transfer.delete_archive_confirm', { name: x.name })), danger: true, confirmKey: 'common.delete' })) return;
          try { await del(`/api/admin/archives/${where}/${encodeURIComponent(x.name)}?confirm=1`); loadArchives(); } catch (e) { toast(e.message, 'error'); }
        }, 'small danger-outline'))));
    mount(archivesBox, h('h3', {}, t('transfer.exports_dir')), a.exports.length ? table(['transfer.col_name', 'transfer.col_size', 'transfer.col_date', ''], rows('exports')) : h('p', { class: 'muted' }, t('transfer.none')),
      h('h3', {}, t('transfer.imports_dir')), a.imports.length ? table(['transfer.col_name', 'transfer.col_size', 'transfer.col_date', ''], rows('imports')) : h('p', { class: 'muted' }, t('transfer.none')));
    return a;
  };

  const passField = (creating = false) => {
    const input = h('input', { type: 'password', autocomplete: 'new-password' });
    bindFieldValidation(input, (value) => !value ? t('validation.required') :
      creating && value.length < 12 ? t('error.weak_passphrase') : '');
    return input;
  };
  const showError = (error, controls = {}) => {
    const input = controls[error.params?.field] || {
      weak_passphrase: controls.pass, password_mismatch: controls.pass2,
      bad_passphrase_or_tampered: controls.pass,
    }[error.code];
    if (input) fieldError(input, error.message, { clear: error.code === 'bad_passphrase_or_tampered', focus: true, server: true });
    else toast(error.message, 'error');
  };

  const preview = async (payload, controls) => {
    try {
      const p = await post('/api/admin/transfer/preview', payload);
      if (controls?.pass) clearFieldError(controls.pass);
      const src = p.source;
      const el = h('div', { class: 'preview', dataset: (p.errors || []).length ? { blocked: '1' } : {} }, h('h3', {}, t('transfer.preview')),
        src ? [kv([['db.db_id', src.db_id], ['db.schema_version', String(src.schema_version)], ['transfer.rows', fmt.number(src.rows)],
          ['transfer.est_size', fmt.bytes(src.est_archive_bytes)], ['transfer.est_time', fmt.duration(src.est_seconds)]]),
        table(['transfer.col_table', 'transfer.rows'], src.tables.map((x) => h('tr', {}, h('td', {}, h('code', {}, x.name)), h('td', {}, fmt.number(x.rows)))))] : null,
        p.archive ? kv([['transfer.archive', p.archive.name], ['transfer.app_version', p.archive.app_version], ['db.schema_version', String(p.archive.schema_version)],
          ['transfer.source_db', p.archive.source_db_id + ' (' + t('db.type.' + p.archive.source_type) + ')'], ['transfer.created', instant(p.archive.created_at)],
          ['transfer.est_time', fmt.duration(p.est_seconds)]]) : null,
        p.destination ? h('div', {}, h('h4', {}, t('transfer.destination')), kv([['db.structure', t('db.structure.' + (p.destination.database_missing ? 'absent' : p.destination.structure || 'absent'))],
          ['db.files', String(p.destination.files ?? 0)]])) : null,
        (p.warnings || []).map((w) => h('p', { class: 'context-message warn' }, t('transfer.warn.' + w))),
        (p.errors || []).map((w) => h('p', { class: 'context-message error' }, t('error.' + w))));
      return el;
    } catch (e) { showError(e, controls); return null; }
  };

  const confirmStart = async (payload, previewEl, controls) => {
    if (!previewEl || (previewEl.dataset && previewEl.dataset.blocked)) return;
    if (!await modal({ titleKey: 'transfer.confirm_title', body: h('div', {}, h('p', {}, t('transfer.confirm_' + payload.mode)), h('p', { class: 'hint' }, t('transfer.source_untouched'))),
      requireCheckKey: 'transfer.confirm_check', confirmKey: 'transfer.start' })) return;
    try { const r = await post('/api/admin/transfer/start', { ...payload, confirm: true }); toast(t('job.started', { id: r.job_id }), 'ok'); }
    catch (e) { showError(e, controls); }
  };

  const renderMode = async () => {
    mount(tabs, ['export', 'import', 'migrate'].map((m) => h('button', { type: 'button', role: 'tab', class: 'tab' + (m === mode ? ' active' : ''), 'aria-selected': String(m === mode),
      onclick: () => { mode = m; renderMode(); } }, t('transfer.mode.' + m))));
    const out = h('div', {});
    if (mode === 'export') {
      const { pass, repeat: pass2, el: passphrases } = exportPassphraseFields();
      for (const input of [pass, pass2]) input.addEventListener('input', () => mount(out));
      mount(body, h('p', { class: 'hint' }, t('transfer.export_help')), passphrases,
        h('div', { class: 'actions' }, button('transfer.preview_btn', async () => {
          if (!validateFields(pass, pass2)) return;
          const pv = await preview({ mode: 'export' }, { pass, pass2 }); if (!pv) return;
          const start = button('transfer.start', () => {
            if (validateFields(pass, pass2)) return confirmStart({ mode: 'export', passphrase: pass.value }, pv, { pass, pass2 });
          }, 'primary');
          primaryAvailability(start, fieldsValid(pass, pass2), t('transfer.passphrase_hint'), () => validateFields(pass, pass2));
          mount(out, pv, h('div', { class: 'actions' }, start));
        })), out);
    } else if (mode === 'import') {
      const a = await loadArchives();
      const sel = h('select', {}, a.imports.map((x) => h('option', { value: 'imports:' + x.name }, '/state/imports/' + x.name)), a.exports.map((x) => h('option', { value: 'exports:' + x.name }, '/state/exports/' + x.name)));
      let archivePath = null;
      const archiveLabel = h('code', {});
      const browse = button('picker.browse', async () => {
        const selection = await pickPath({ purpose: 'import', titleKey: 'picker.import_title', helpKey: 'picker.import_help',
          mode: 'file', extensions: ['.tcarc'], confirmKey: 'picker.select_file' });
        if (selection) { archivePath = selection.absolute_path; mount(archiveLabel, archivePath); }
      });
      sel.addEventListener('change', () => { archivePath = null; mount(archiveLabel); });
      const file = h('input', { type: 'file', accept: '.tcarc' });
      const prog = h('progress', { max: '100', value: '0', hidden: true });
      const pass = passField();
      const dest = dbForm();
      mount(body, h('p', { class: 'hint' }, t('transfer.import_help')),
        h('div', { class: 'form' }, field('transfer.upload', file, 'transfer.upload_hint'), prog, button('transfer.upload_btn', async () => {
          if (!file.files[0]) { fieldError(file, t('validation.required'), { focus: true }); return; }
          prog.hidden = false;
          try { await uploadFile('/api/admin/archives/imports/' + encodeURIComponent(file.files[0].name), file.files[0], (l, tot) => { prog.value = String(Math.round((100 * l) / tot)); }); toast(t('common.saved'), 'ok'); renderMode(); } catch (e) { toast(e.message, 'error'); }
        })),
        field('transfer.archive', h('div', {}, browse, archiveLabel, sel)), field('transfer.passphrase', pass), h('h3', {}, t('transfer.destination')), h('p', { class: 'hint' }, t('transfer.destination_empty')), dest.el,
        h('div', { class: 'actions' }, button('transfer.preview_btn', async () => {
          if (!archivePath && !sel.value) { fieldError(sel, t('validation.required'), { focus: true }); return; }
          if (!validateFields(pass, ...dest.el.querySelectorAll('input,select'))) return;
          const [location, archive] = sel.value.split(/:(.*)/s);
          const payload = { mode: 'import', archive, location, archive_path: archivePath, passphrase: pass.value, database: dest.value() };
          const pv = await preview(payload, { pass, archive: sel }); if (!pv) return;
          mount(out, pv, h('div', { class: 'actions' }, button('transfer.start', () => confirmStart(payload, pv, { pass, archive: sel }), 'primary')));
        })), out);
    } else {
      const dest = dbForm();
      mount(body, h('p', { class: 'hint' }, t('transfer.migrate_help')), h('h3', {}, t('transfer.destination')), h('p', { class: 'hint' }, t('transfer.destination_empty')), dest.el,
        h('div', { class: 'actions' }, button('transfer.preview_btn', async () => {
          if (!validateFields(...dest.el.querySelectorAll('input,select'))) return;
          const payload = { mode: 'migrate', database: dest.value() };
          const pv = await preview(payload); if (!pv) return;
          mount(out, pv, h('div', { class: 'actions' }, button('transfer.start', () => confirmStart(payload, pv), 'primary')));
        })), out);
    }
  };

  // transfer jobs with resume / purge / switch actions
  const tj = async () => {
    const d = await get('/api/jobs?kind=transfer&card=1&limit=1');
    const items = d.items.filter((j) => ['export', 'import', 'migrate'].includes(j.kind)).slice(0, 1);
    observeJobs(items);
    updateJobs([items, d.total], () => [items.length ? items.map((j) => {
      const card = jobCard(j, tj);
      const extra = h('div', { class: 'actions' },
        ['paused', 'interrupted', 'failed'].includes(j.status) ? button('job.resume', async () => {
          const pass = passField();
          await modal({ titleKey: 'transfer.resume', body: j.kind === 'migrate' ? h('p', {}, t('transfer.resume_text')) : field('transfer.passphrase', pass),
            confirmKey: 'job.resume', onConfirm: async () => {
              if (j.kind !== 'migrate' && !validateFields(pass)) return false;
              try { await post(`/api/admin/transfer/${j.id}/resume`, { passphrase: pass.value }); return true; }
              catch (error) { showError(error, { pass }); return false; }
            } });
        }) : null,
        ['failed', 'cancelled', 'paused', 'interrupted'].includes(j.status) && j.kind !== 'export' ? button('transfer.purge', async () => {
          if (!await modal({ titleKey: 'transfer.purge', body: h('p', {}, t('transfer.purge_text')), danger: true, requireCheckKey: 'transfer.purge_check', confirmKey: 'transfer.purge' })) return;
          try { await post(`/api/admin/transfer/${j.id}/purge`, { confirm: true }); toast(t('common.saved'), 'ok'); } catch (e) { toast(e.message, 'error'); }
        }, 'danger-outline') : null,
        j.status === 'completed' && j.kind !== 'export' ? button('transfer.switch_to', async () => {
          if (!await modal({ titleKey: 'db.switch_title', body: h('ul', {}, ['db.switch_point_pause', 'db.switch_point_old_kept', 'db.switch_point_reconcile', 'db.switch_point_rollback'].map((k) => h('li', {}, t(k)))), requireCheckKey: 'db.switch_check', confirmKey: 'db.switch' })) return;
          try { const r = await post('/api/admin/db/switch', { from_transfer: j.id, confirm: true, hash_mode: 'sample' }); toast(t('db.switched', { job: r.reconcile_job_id }), 'ok'); } catch (e) { toast(e.message, 'error'); }
        }, 'primary') : null,
        j.result && j.result.report ? h('details', {}, h('summary', {}, t('transfer.report')), table(['transfer.col_table', 'transfer.rows', 'transfer.checksum'],
          j.result.report.tables.map((r) => h('tr', {}, h('td', {}, r.name), h('td', {}, fmt.number(r.rows_dest) + ' / ' + fmt.number(r.rows_source)), h('td', {}, r.ok ? '✓' : '✗'))))) : null);
      if (extra.childElementCount) card.appendChild(extra);
      return card;
    }) : h('p', { class: 'muted' }, t('transfer.none')),
      h('p', {}, h('a', { href: '#/jobs?kind=transfer&status=all' }, t('progress.all_jobs')),
        d.total > 1 ? [' · ', h('a', { href: '#/jobs?kind=transfer&status=all' }, t('progress.more_jobs', { count: d.total - 1 }))] : null)]);
  };

  mount(main, adminNav(state, 'transfer'), pageHeader({ titleKey: 'admin.transfer', helpKey: 'transfer.intro',
    notes: location.protocol === 'http:' ? inlineNote(t('admin.http_warning')) : [] }),
    tabs, body, h('h2', {}, t('transfer.jobs')), jobsBox, h('h2', {}, t('transfer.archives')), archivesBox);
  await renderMode();
  await loadArchives();
  const completed = (event) => {
    if (['export', 'import', 'migrate'].includes(event.detail?.job?.kind))
      loadArchives().catch((error) => toast(error.message, 'error'));
  };
  window.addEventListener('po:job-completed', completed);
  const stop = poll(tj, 2000);
  return { destroy: () => { stop(); window.removeEventListener('po:job-completed', completed); } };
}

export { jobList };
