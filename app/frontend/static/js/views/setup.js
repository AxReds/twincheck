// First-run wizard: token -> database -> admin password -> summary.
import { h, mount, field, button, toast, instant, bindFieldValidation, validateFields, fieldError, actionAvailability, primaryAvailability, fieldsValid } from '../dom.js';
import { t } from '../i18n.js';
import { post } from '../api.js';
import { kv, langSelect, passwordChecklist } from '../components.js';

export function renderSetup(root, state) {
  const s = { step: 0, token: '', db: { type: 'sqlite', filename: 'twincheck.sqlite3', host: '', port: 3306, database: 'twincheck', user: '', password: '' },
    test: null, password: '', password2: '', confirmMigration: false };

  const render = () => {
    const steps = ['setup.step_token', 'setup.step_database', 'setup.step_admin', 'setup.step_summary'];
    mount(root, h('div', { class: 'auth-page' },
      h('div', { class: 'auth-card wide wizard-step' },
        h('div', { class: 'auth-head' }, h('img', { src: '/static/img/logo.svg', alt: '', class: 'logo' }), h('h1', {}, t('setup.title')),
          langSelect(state.locales, () => render())),
        h('ol', { class: 'steps' }, steps.map((k, i) => h('li', { class: i === s.step ? 'current' : i < s.step ? 'done' : '' }, t(k)))),
        [stepToken, stepDb, stepAdmin, stepSummary][s.step]())));
    root.querySelector('input:not([type="checkbox"]), select')?.focus();
  };

  const stepToken = () => {
    const inp = h('input', { type: 'password', autocomplete: 'off', value: s.token, required: true });
    const next = h('button', { type: 'submit', class: 'btn primary' }, t('common.next'));
    let pending = false;
    const form = h('form', { class: 'form', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      if (pending || !validateFields(inp)) return;
      pending = true;
      s.token = inp.value.trim();
      primaryAvailability(next, false, t('validation.pending'));
      try { await post('/api/setup/check-token', { token: s.token }); s.step = 1; render(); }
      catch (err) {
        if (err.code === 'bad_setup_token') { s.token = ''; fieldError(inp, err.message, { clear: true, focus: true }); }
        else toast(err.message, 'error');
      } finally { pending = false; available(); }
    } }, h('p', {}, t('setup.token_help')), h('pre', { class: 'cmd' }, 'docker compose logs app | grep SETUP_TOKEN'),
    field('setup.token', inp), h('div', { class: 'actions' }, next));
    const available = () => primaryAvailability(next, fieldsValid(inp), t('validation.required'), () => validateFields(inp));
    inp.addEventListener('input', available);
    available();
    return form;
  };

  const stepDb = () => {
    const type = h('select', {}, h('option', { value: 'sqlite', selected: s.db.type === 'sqlite' }, t('db.type.sqlite')),
      h('option', { value: 'mariadb', selected: s.db.type === 'mariadb' }, t('db.type.mariadb')));
    type.addEventListener('change', () => { s.db.type = type.value; s.test = null; render(); });
    const inputs = {};
    const next = button('common.next', () => { read(); s.step = 2; render(); }, 'primary');
    const mk = (k, typeAttr = 'text') => {
      inputs[k] = h('input', { type: typeAttr, value: s.db[k] ?? '', autocomplete: 'off',
        required: ['filename', 'host', 'port', 'database'].includes(k),
        min: k === 'port' ? 1 : undefined, max: k === 'port' ? 65535 : undefined });
      if (k === 'filename') bindFieldValidation(inputs[k], (value) => !value.trim() ? t('validation.required') :
        /[/\\]/.test(value) || value.startsWith('.') || !/\.(sqlite3?|db)$/.test(value) ? t('error.bad_sqlite_name') : '');
      inputs[k].addEventListener('input', () => {
        s.db[k] = inputs[k].value;
        s.test = null;
        primaryAvailability(next, false, t('db.test_first'));
      });
      return inputs[k];
    };
    const fields = s.db.type === 'sqlite'
      ? [field('db.filename', mk('filename'), 'db.filename_hint')]
      : [field('db.host', mk('host')), field('db.port', mk('port', 'number')), field('db.database', mk('database')),
        field('db.user', mk('user')), field('db.password', mk('password', 'password')), h('p', { class: 'hint' }, t('db.mariadb_privileges'))];
    const read = () => { for (const [k, el] of Object.entries(inputs)) s.db[k] = el.value; };
    const result = s.test ? testResult(s.test) : null;
    primaryAvailability(next, Boolean(s.test?.reachable && s.test.compatible !== false), t('db.test_first'),
      () => validateFields(Object.values(inputs)));
    return h('div', { class: 'form' }, field('db.type', type), fields, result,
      h('div', { class: 'actions' },
        next,
        button('common.back', () => { read(); s.step = 0; render(); }),
        button('db.test', async () => {
          if (!validateFields(Object.values(inputs))) return;
          read();
          try { s.test = await post('/api/setup/test-db', { token: s.token, database: s.db }); render(); }
          catch (error) {
            s.test = null;
            const input = inputs[error.params?.field] || (error.code === 'bad_sqlite_name' ? inputs.filename : null);
            if (input) fieldError(input, error.message, { focus: true });
            else toast(error.message, 'error');
          }
        })));
  };

  const stepAdmin = () => {
    const p1 = h('input', { type: 'password', autocomplete: 'new-password', value: s.password, required: true });
    const p2 = h('input', { type: 'password', autocomplete: 'new-password', value: s.password2, required: true });
    const checklist = passwordChecklist(p1, { username: () => 'admin' });
    bindFieldValidation(p1, checklist.validate);
    bindFieldValidation(p2, (value) => !value ? t('validation.required') : value !== p1.value ? t('error.password_mismatch') : '');
    const next = h('button', { type: 'submit', class: 'btn primary' }, t('common.next'));
    const available = () => primaryAvailability(next, fieldsValid(p1, p2), t('setup.password_rules'), () => validateFields(p1, p2));
    for (const input of [p1, p2]) input.addEventListener('input', available);
    const form = h('form', { class: 'form', novalidate: true, onsubmit: (e) => {
      e.preventDefault();
      if (!validateFields(p1, p2)) return;
      s.password = p1.value; s.password2 = p2.value;
      s.step = 3; render();
    } },
    kv([['setup.admin_username', 'admin']]), h('p', { class: 'hint' }, t('setup.admin_fixed')),
    field('setup.password', p1), checklist.el, field('setup.password_confirm', p2),
    h('div', { class: 'actions' }, next, button('common.back', () => {
      s.password = p1.value; s.password2 = p2.value; s.step = 1; render();
    })));
    available();
    if (s.passwordError) {
      const error = s.passwordError;
      s.passwordError = null;
      queueMicrotask(() => fieldError(error.code === 'password_mismatch' ? p2 : p1, error.message, { focus: true, server: true }));
    }
    return form;
  };

  const stepSummary = () => {
    const needsMig = s.test && s.test.structure === 'present' && s.test.schema_version < s.test.app_schema_version;
    const mig = h('input', { type: 'checkbox', checked: s.confirmMigration });
    mig.addEventListener('change', () => { s.confirmMigration = mig.checked; });
    const finish = button('setup.finish', async () => {
      primaryAvailability(finish, false, t('validation.pending'));
      try {
        await post('/api/setup/complete', { token: s.token, database: s.db, password: s.password, password_confirm: s.password2,
          lang: document.documentElement.lang, confirm_migration: s.confirmMigration });
        toast(t('setup.done'), 'ok');
        setTimeout(() => location.reload(), 600);
      } catch (e) {
        if (e.code === 'weak_password' || e.code === 'password_mismatch') {
          s.passwordError = e; s.step = 2; render();
        } else toast(e.message, 'error');
        available();
      }
    }, 'primary');
    const available = () => primaryAvailability(finish, !needsMig || mig.checked, t('db.confirm_migration'),
      () => { fieldError(mig, t('db.confirm_migration')); mig.focus(); });
    mig.addEventListener('change', available);
    available();
    return h('div', { class: 'form' },
      kv([['db.type', t('db.type.' + s.db.type)], ['db.target', s.db.type === 'sqlite' ? '/state/' + s.db.filename : `${s.db.user}@${s.db.host}:${s.db.port}/${s.db.database}`],
        ['db.structure', s.test ? t('db.structure.' + s.test.structure) : null], ['setup.admin_username', 'admin'], ['common.language', state.locales.find((l) => l.code === document.documentElement.lang)?.name]]),
      needsMig ? h('label', { class: 'check context-message warn' }, mig, ' ', t('db.confirm_migration')) : null,
      h('p', { class: 'context-message' }, t('setup.final_warning')),
      h('div', { class: 'actions' }, finish, button('common.back', () => { s.step = 2; render(); })));
  };

  render();
}

export function testResult(r) {
  if (!r.reachable) return h('p', { class: 'context-message error' }, t('reset.test_failed'), ' ', t('error.' + (r.error || 'unreachable')));
  const rows = [];
  if (r.structure === 'present') {
    rows.push(['db.db_id', r.db_id], ['db.schema_version', String(r.schema_version)], ['db.files', String(r.files)],
      ['db.open_jobs', String(r.open_jobs)], ['reset.last_schema_change', instant(r.last_update)]);
  }
  return h('div', { class: 'context-message ' + (r.compatible === false ? 'error' : 'ok') },
    h('p', {}, t(r.compatible === false ? 'reset.test_failed' : 'reset.test_passed'), ' ',
      t(r.structure === 'present' ? 'reset.test_existing' : r.type === 'sqlite' ?
        r.database_missing ? 'reset.test_sqlite' : 'reset.test_empty_sqlite' : 'reset.test_mariadb',
        { target: r.label?.split('/').at(-1) || '', version: r.schema_version, files: r.files })),
    rows.length ? kv(rows) : null,
    r.compatible === false ? h('p', {}, t('error.schema_too_new', { version: r.schema_version, supported: r.app_schema_version })) : null,
    r.migration_in_progress ? h('p', {}, t('error.migration_in_progress')) : null,
    r.in_use_by ? h('p', {}, t('db.in_use_by', { host: r.in_use_by.hostname })) : null,
    r.structure === 'present' && r.schema_version < r.app_schema_version ? h('p', {}, t('db.needs_migration', { from: r.schema_version, to: r.app_schema_version })) : null);
}
