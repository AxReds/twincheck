// Native-browser regressions with synthetic responses; no library or database is modified.
import { database, dbForm } from '../frontend/static/js/views/admin.js';
import { pickPath } from '../frontend/static/js/picker.js';
import { maintenancePanel } from '../frontend/static/js/maintenance.js';
import { setLanguage, t } from '../frontend/static/js/i18n.js';

export async function runRc17DatabaseRegressions() {
  const originalFetch = window.fetch;
  const main = document.createElement('main');
  document.body.append(main);
  const results = [];
  const requests = [];
  let recovery = false, currentType = 'sqlite', sameCurrent = false, rejectValidation = false, delayConnection = false;
  let finishConnection;
  const info = { type: 'sqlite', reachable: true, compatible: true, structure: 'absent', label: '/state/other.sqlite3',
    same_identity: true, test_token: 'synthetic-token', database_missing: true };
  const inventory = { files: { total: 168, inside_sources: 59, outside_sources: 109 },
    duplicate_groups: { total: 42, inside_sources: 5, outside_sources: 37 } };
  const entries = [
    { name: 'first.sqlite3', path: 'first.sqlite3', selectable: true, directory: false, size: 20 },
    { name: 'second.db', path: 'second.db', selectable: true, directory: false, size: 30 },
    { name: 'old.sqlite', path: 'old.sqlite', selectable: true, directory: false },
    { name: 'vault.enc', path: 'vault.enc', selectable: false, directory: false },
    { name: 'first.sqlite3-wal', path: 'first.sqlite3-wal', selectable: false, directory: false },
    { name: 'first.sqlite3-shm', path: 'first.sqlite3-shm', selectable: false, directory: false },
    { name: 'lock', path: 'lock', selectable: false, directory: false },
    { name: 'nested', path: 'nested', selectable: true, directory: true },
  ];
  const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  window.fetch = async (url, options = {}) => {
    const parsed = new URL(url, location.href);
    if (parsed.pathname.startsWith('/api/locales/')) return originalFetch(new URL('../frontend/locales/' + parsed.pathname.split('/').pop() + '.json', import.meta.url));
    const body = options.body ? JSON.parse(options.body) : {};
    requests.push({ path: parsed.pathname, query: parsed.searchParams, body });
    switch (parsed.pathname) {
      case '/api/admin/db': return response({ current: currentType === 'sqlite' ? { type: 'sqlite', path: '/state/current.sqlite3' } :
        { type: 'mariadb', host: 'db', port: 3306, database: 'synthetic', user: 'synthetic' },
        status: { connected: !recovery, schema_version: 6 }, previous: [], recovery_mode: recovery,
        info: { size: 30, files: 59, open_jobs: 0, last_update: '2026-11-25T10:00:00Z', inventory } });
      case '/api/admin/db/current/check': return response({ checks: [{ name: 'reachable', ok: true, ms: 3.2 }] });
      case '/api/admin/db/test': return response({ ...info, is_current: sameCurrent });
      case '/api/admin/db/connection/test':
        if (delayConnection) return new Promise((resolve) => { finishConnection = () => resolve(response(info)); });
        return response(info);
      case '/api/admin/users': return response({ users: [{ id: 'synthetic', username: 'admin' }] });
      case '/api/admin/db/reset/preview': return response({ options: body, fingerprint: 'synthetic', inventory, counts: {
        files: 3, dup_groups: 1, review_items: 2, plan_items: 1, jobs: 2, security: 0,
        ...(body.history ? { manifest: 2, move_journal: 1, meta_changes: 0 } : {}),
        ...(body.diagnostics ? { run_log: 4 } : {}) } });
      case '/api/admin/db/orphans/preview': return response({ counts: { files: 2, duplicate_groups: 0, review_items: 0, plan_items: 0 }, inventory, fingerprint: 'orphan' });
      case '/api/picker': {
        const purpose = parsed.searchParams.get('purpose');
        const path = parsed.searchParams.get('path') || '';
        const rows = purpose === 'folder' ? path ? [] : [{ name: 'library', path: 'library', directory: true, selectable: true }] :
          ['import', 'export'].includes(purpose) ? [{ name: 'sample.tcarc', path: 'sample.tcarc', directory: false, selectable: true, size: 10 },
            { name: 'wrong.db', path: 'wrong.db', directory: false, selectable: true, size: 10 }] : entries;
        return response({ root: purpose === 'folder' ? '/data' : '/state', path, current_selectable: purpose === 'folder' && Boolean(path),
          total: rows.length, entries: rows });
      }
      case '/api/picker/validate':
        return rejectValidation ? response({ error: 'already_exists' }, 409) :
          response({ path: body.new_name || body.path, absolute_path: (body.purpose === 'folder' ? '/data/' : '/state/') + (body.new_name || body.path) });
      default: throw new Error('Unexpected request: ' + parsed.pathname);
    }
  };
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const unavailable = (control) => control.getAttribute('aria-disabled') === 'true';
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const wait = async (predicate) => {
    for (let i = 0; i < 80; i++) { if (predicate()) return; await tick(); }
    throw new Error('Timed out waiting for fixture state');
  };
  const check = async (name, test) => { await test(); results.push({ name, passed: true }); };
  const byText = (root, selector, text) => [...root.querySelectorAll(selector)].find((node) => node.textContent === text);
  const click = async (root, text) => {
    const control = byText(root, 'button', text);
    assert(control, 'Missing button: ' + text); control.click(); await tick(); await tick(); return control;
  };
  const state = { user: { id: 'synthetic', role: 'admin' }, perms: { reset_analysis: true } };
  let view;
  const renderDatabase = async () => { view?.destroy(); view = await database(main, state); };
  const openPicker = async (options) => {
    const selection = pickPath(options);
    await wait(() => document.querySelector('dialog tr[data-path]'));
    return { selection, dialog: document.querySelector('dialog') };
  };
  const cancelPicker = async (dialog, selection) => { dialog.close(); await selection; };
  try {
    await setLanguage('en');
    await renderDatabase();
    await check('P37 no redundant connection row; P38 no unknown schema suffix', () => {
      const current = main.querySelector('#database-connection');
      assert(![...current.querySelectorAll('dt')].some((node) => node.textContent === t('db.connected')), 'Redundant Connected row');
      const schema = [...current.querySelectorAll('dt')].find((node) => node.textContent === t('reset.last_schema_change'));
      assert(!schema.nextElementSibling.textContent.includes('n/a'), 'Unknown schema change suffix still visible');
    });
    const assertInventory = (root) => {
      const rows = [...root.querySelectorAll('.rc17-db-inventory tbody tr')];
      assert(rows.length === 3 && rows.every((row, index) => row.children[1].textContent === ['168', '59', '109'][index] &&
        row.children[2].textContent === ['42', '5', '37'][index]), 'Scoped index partition is missing or incorrect');
      assert(root.textContent.includes(t('db.inventory_help')), 'Raw missing/moved index scope is not explained');
    };
    await check('B47 current database declares whole/current/orphan index and duplicate partitions', () => assertInventory(main));
    await check('P40 locator collapsed normally and opens only in recovery', async () => {
      assert(!main.querySelector('.rc17-db-reconnect').open, 'Locator expanded by default');
      recovery = true; await renderDatabase();
      assert(main.querySelector('.rc17-db-reconnect').open, 'Recovery locator did not open');
      recovery = false; await renderDatabase();
    });
    await check('P39 reachability response label and P43 stable reconnect spacing', async () => {
      const card = main.querySelector('.rc17-db-reconnect');
      const before = getComputedStyle(card).marginBlockStart;
      assert(parseFloat(before) >= 16, 'No spacing without results');
      await click(main, t('db.check_current'));
      assert(main.textContent.includes(t('db.check.reachable') + ' · ' + t('db.response_time', { time: '3.2\u00a0ms' })), 'Missing reachability response time');
      assert(getComputedStyle(card).marginBlockStart === before, 'Result is the only spacer');
    });
    await check('P41 active MariaDB type preselected', async () => {
      currentType = 'mariadb'; await renderDatabase();
      assert(main.querySelector('#database-switch input[value="mariadb"]').checked, 'Active type not preselected');
      currentType = 'sqlite'; await renderDatabase();
    });
    await check('P41 successful connection test is bound to the exact selected file', async () => {
      main.querySelector('.rc17-db-reconnect').open = true;
      const reconnect = main.querySelector('.rc17-db-reconnect');
      const save = byText(reconnect, 'button', t('db.use_file'));
      assert(save.disabled && save.title, 'Use file enabled before a test');
      await click(reconnect, t('db.test_file'));
      assert(!save.disabled, 'Successful test did not enable use');
      reconnect.querySelector('.rc17-db-form').dispatchEvent(new Event('change', { bubbles: true }));
      assert(save.disabled && save.title, 'Changed file retained a successful test');
    });
    await check('P41 failed, incompatible and different-identity tests never enable use', async () => {
      const reconnect = main.querySelector('.rc17-db-reconnect');
      for (const [key, value] of [['reachable', false], ['compatible', false], ['same_identity', false], ['test_token', null]]) {
        const previous = info[key]; info[key] = value;
        try {
          await click(reconnect, t('db.test_file'));
          const save = byText(reconnect, 'button', t('db.use_file'));
          assert(save.disabled && save.title, 'Unsuccessful test enabled use: ' + key);
        } finally { info[key] = previous; }
      }
    });
    await check('P41 stale in-flight connection test cannot enable use', async () => {
      delayConnection = true;
      const reconnect = main.querySelector('.rc17-db-reconnect');
      await click(reconnect, t('db.test_file'));
      const input = reconnect.querySelector('.rc17-db-path input');
      input.value = '/state/changed.sqlite3';
      // Real selections change dbForm state and emit change; change type via a second form render below.
      const browse = byText(reconnect, 'button', t('picker.browse'));
      browse.click(); await wait(() => document.querySelector('dialog tr[data-path]'));
      const dialog = document.querySelector('dialog');
      dialog.querySelector('tr[data-path="second.db"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await wait(() => !document.querySelector('dialog'));
      finishConnection(); await tick(); await tick();
      assert(byText(reconnect, 'button', t('db.use_file')).disabled, 'Stale connection test enabled use');
      delayConnection = false;
    });
    await check('B46 P46 P47 P48 step state, numbering, path and gated controls', async () => {
      await renderDatabase();
      await click(main, t('db.switch_tab'));
      const panel = main.querySelector('#database-switch');
      const steps = [...panel.querySelectorAll('.steps li')];
      assert(steps.length === 3 && !steps.some((node) => /^\d/.test(node.textContent)), 'Double step numbering');
      assert(steps[0].getAttribute('aria-current') === 'step', 'Choose step not active');
      const path = panel.querySelector('.rc17-db-path input');
      assert(path.readOnly && path.placeholder === t('db.no_file'), 'Selected path is not a read-only empty field');
      assert(getComputedStyle(path.parentElement).gap !== 'normal', 'Browse has no spacing');
      assert(!panel.querySelector('select'), 'Disk check appears before successful test');
      const disabled = byText(panel, 'button', t('db.switch'));
      assert(disabled.disabled && disabled.title === t('db.test_different_first'), 'Missing switch disabled reason');
      panel.querySelector('.rc17-db-path button').click();
      await wait(() => document.querySelector('dialog tr[data-path]'));
      document.querySelector('dialog tr[data-path="second.db"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await wait(() => !document.querySelector('dialog'));
      assert(path.value === '/state/second.db' && steps[1].getAttribute('aria-current') === 'step', 'Selected path or test step incorrect');
      await click(panel, t('db.test_new'));
      assert(steps[2].getAttribute('aria-current') === 'step' && panel.querySelector('select') && !byText(panel, 'button', t('db.switch')).disabled,
        'Tested target did not enable final step');
      assert(getComputedStyle(panel.querySelector('.rc17-db-switch-action')).justifyItems === 'start', 'Switch action not left aligned');
      assert([...panel.querySelectorAll('select option')].map((node) => node.textContent).join('|') ===
        ['none', 'sample', 'full'].map((key) => t('db.hash_mode.' + key)).join('|'), 'Hash labels missing');
      panel.querySelector('.rc17-db-form').dispatchEvent(new Event('change', { bubbles: true }));
      assert(!panel.querySelector('select'), 'Edited target retained final controls');
      sameCurrent = true; await click(panel, t('db.test_new')); sameCurrent = false;
      assert(!panel.querySelector('select') && panel.textContent.includes(t('db.same_current')), 'Current database enabled switching');
    });
    await check('P44 existing database root filter, row selection and double-click confirmation', async () => {
      const { selection, dialog } = await openPicker('database');
      assert(dialog.querySelector('h2').textContent === t('picker.database_title') && dialog.textContent.includes(t('picker.database_help')), 'Database context missing');
      assert(!dialog.querySelector('input'), 'Existing picker has a new-name field');
      assert(dialog.querySelectorAll('tbody tr').length === 2, 'Folders or system files exposed');
      const confirm = byText(dialog, 'button', t('picker.select_file'));
      assert(unavailable(confirm) && confirm.title, 'Select file enabled without selection');
      dialog.querySelector('tr[data-path="first.sqlite3"] td:last-child').click();
      assert(!unavailable(confirm) && dialog.querySelector('.rc17-picker-selected-row') && dialog.textContent.includes(t('picker.selected', { name: 'first.sqlite3' })), 'Full row selection/label failed');
      dialog.querySelector('tr[data-path="first.sqlite3"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      assert((await selection).absolute_path === '/state/first.sqlite3', 'Double-click did not confirm');
    });
    await check('P44 create mode auto suffix and inline collision, traversal and extension errors', async () => {
      const { selection, dialog } = await openPicker('database_new');
      const input = dialog.querySelector('input');
      const confirm = byText(dialog, 'button', t('picker.create_file'));
      assert(input && unavailable(confirm) && dialog.textContent.includes('.sqlite3'), 'Create context missing');
      const enter = (value) => {
        input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('blur'));
      };
      enter('first');
      assert(unavailable(confirm) && input.getAttribute('aria-invalid') === 'true' &&
        dialog.querySelector('.field-error').textContent.includes(t('picker.name_exists')) &&
        dialog.querySelector('svg.warning-icon[aria-hidden="true"]'), 'Existing name not caught inline');
      for (const value of ['../escape', 'bad.txt', '.hidden', 'bad\\name']) {
        enter(value); assert(unavailable(confirm) && dialog.querySelector('[role="alert"]').textContent, 'Invalid name accepted: ' + value);
      }
      enter('fresh');
      rejectValidation = true; confirm.click();
      await wait(() => dialog.querySelector('.field-error')?.textContent.includes(t('picker.name_exists')));
      assert(dialog.isConnected && unavailable(confirm) && !document.querySelector('.toast.error')?.textContent.includes(t('picker.name_exists')), 'Server collision went behind dialog or stayed selectable');
      enter('another-collision');
      await wait(() => input.getAttribute('aria-invalid') === 'true');
      assert(unavailable(confirm), 'Changed names are not rechecked on blur after a server collision');
      rejectValidation = false; enter('fresh-again'); confirm.click();
      assert((await selection).absolute_path === '/state/fresh-again.sqlite3', 'Default suffix was not appended');
      const request = requests.filter((request) => request.path === '/api/picker/validate').at(-1);
      assert(request.body.new_name === 'fresh-again.sqlite3' && request.body.path === '', 'Create request did not use state root/name');
    });
    await check('P44 database form offers separate existing/create choices', async () => {
      const form = dbForm(); main.replaceChildren(form.el);
      assert(form.el.querySelectorAll('.rc17-db-file-choices input').length === 2, 'Missing explicit SQLite choices');
      form.el.querySelector('input[value="database_new"]').click();
      form.el.querySelector('.rc17-db-path button').click();
      await wait(() => document.querySelector('dialog tr[data-path]'));
      const dialog = document.querySelector('dialog');
      assert(dialog.querySelector('h2').textContent === t('picker.database_new_title') && dialog.querySelector('input'), 'Create choice opened existing picker');
      dialog.close(); await wait(() => !document.querySelector('dialog'));
      form.el.querySelector('input[value="database"]').click(); form.el.querySelector('.rc17-db-path button').click();
      await wait(() => document.querySelector('dialog tr[data-path]'));
      assert(!document.querySelector('dialog input'), 'Existing choice opened new-name field');
      document.querySelector('dialog').close(); await wait(() => !document.querySelector('dialog'));
    });
    for (const options of ['folder', 'import', 'export',
      { purpose: 'folder', titleKey: 'picker.export_title', helpKey: 'picker.export_help', mode: 'folder', confirmKey: 'picker.choose_folder', extensions: [] }]) {
      const purpose = typeof options === 'string' ? options : options.purpose;
      await check('P44 contextual picker ' + JSON.stringify(options), async () => {
        const { selection, dialog } = await openPicker(options);
        const titles = { folder: 'picker.source_title', import: 'picker.import_title', export: 'picker.export_title' };
        assert(dialog.querySelector('h2').textContent === t(typeof options === 'string' ? titles[purpose] : options.titleKey), 'Incorrect contextual title');
        const label = purpose === 'folder' ? 'picker.choose_folder' : purpose === 'export' ? 'picker.create_file' : 'picker.select_file';
        const confirm = byText(dialog, 'button', t(label));
        assert(unavailable(confirm) && confirm.title, 'Invalid initial confirmation state');
        if (purpose === 'folder') {
          dialog.querySelector('tbody tr').click(); assert(!unavailable(confirm), 'Folder selection not enabled');
          dialog.querySelector('tbody tr').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          await wait(() => dialog.querySelector('.picker-breadcrumb strong')?.textContent === 'library');
          assert(!dialog.querySelector('tbody tr') && !unavailable(confirm), 'Empty current folder cannot be selected');
          confirm.click();
          assert((await selection).absolute_path === '/data/library', 'Current-folder selection after navigation failed');
        } else if (purpose === 'import') {
          assert(!dialog.querySelector('tr[data-path="wrong.db"]'), 'Import extension filter ignored');
          dialog.querySelector('tr[data-path="sample.tcarc"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          assert((await selection).absolute_path === '/state/sample.tcarc', 'Import selection failed');
        } else {
          const input = dialog.querySelector('input'); input.value = 'new-archive'; input.dispatchEvent(new Event('input'));
          assert(!unavailable(confirm), 'Export new-file name not accepted');
          await cancelPicker(dialog, selection);
        }
      });
    }
    await check('P50 conditional undo warning and option explanations', async () => {
      view?.destroy(); view = await maintenancePanel(main);
      const options = main.querySelector('.rc17-reset-options');
      const warning = main.querySelector('.context-message.error');
      assert(warning.hidden && options.querySelectorAll('small').length === 3 &&
        parseFloat(getComputedStyle(options).gap) >= parseFloat(getComputedStyle(document.documentElement).fontSize),
        'Reset options warning/spacing/help incorrect: ' + JSON.stringify({ hidden: warning.hidden, hints: options.querySelectorAll('small').length, gap: getComputedStyle(options).gap }));
      options.querySelector('input').click(); assert(!warning.hidden, 'History warning did not appear');
      options.querySelector('input').click(); assert(warning.hidden, 'History warning did not clear');
    });
    await check('P51 P52 reset category preview separates deleted and kept and locks orphan wizard', async () => {
      const scope = main.querySelector('.reset-wizard select');
      assert(scope.value === '', 'Reset must require an explicit user choice');
      scope.value = '__all__'; scope.dispatchEvent(new Event('change'));
      await click(main, t('reset.preview'));
      const wizard = main.querySelector('.reset-wizard');
      assertInventory(wizard);
      assert(wizard.textContent.includes(t('reset.deleted')) && wizard.textContent.includes(t('reset.kept_column')), 'Deleted/kept columns missing');
      for (const key of ['jobs', 'review_items', 'plan_items']) assert(wizard.textContent.includes(t('reset.count.' + key)), 'Missing category ' + key);
      for (const key of ['security', 'run_log']) {
        const row = [...wizard.querySelectorAll('tbody tr')].find((row) => row.firstChild.textContent === t('reset.count.' + key));
        assert(row.children[1].textContent === '—' && row.children[2].textContent === t('reset.kept_state'), 'Unchecked category not kept: ' + key);
      }
      const fieldset = main.querySelector('.orphan-maintenance fieldset');
      assert(fieldset.disabled && fieldset.title && fieldset.querySelector('button').title === t('reset.other_wizard') &&
        main.querySelector('.orphan-maintenance').getAttribute('aria-disabled') === 'true', 'Orphan wizard not locked or lacks a control-level reason');
      await click(wizard, t('common.continue'));
      const confirm = byText(wizard, 'button', t('reset.run'));
      assert(unavailable(confirm) && !confirm.disabled && confirm.title, 'Reset confirmation lacks a tabbable disabled reason');
      await click(wizard, t('common.back'));
      assert(wizard.textContent.includes(t('reset.deleted')) && fieldset.disabled, 'Confirmation Back lost preview lock');
      await click(wizard, t('common.back'));
      assert(!fieldset.disabled, 'Returning to options did not unlock orphan wizard');
    });
    await check('P51 selected optional categories move to Will Be Deleted', async () => {
      main.querySelectorAll('.rc17-reset-options input').forEach((input) => input.click());
      await click(main, t('reset.preview'));
      for (const key of ['security', 'run_log', 'manifest']) {
        const row = [...main.querySelectorAll('.reset-wizard tbody tr')].find((row) => row.firstChild.textContent === t('reset.count.' + key));
        assert(row.children[1].textContent !== '—' && row.children[2].textContent === '—', 'Selected category kept: ' + key);
      }
      await click(main.querySelector('.reset-wizard'), t('common.back'));
    });
    await check('P52 P53 inline orphan wizard locks reset and includes zero duplicate groups with safety note', async () => {
      await click(main.querySelector('.orphan-maintenance'), t('orphan.remove'));
      await wait(() => main.querySelector('.orphan-maintenance input[type="password"]'));
      const overlay = main.querySelector('.orphan-maintenance');
      assertInventory(overlay);
      const row = [...overlay.querySelectorAll('tbody tr')].find((row) => row.firstChild.textContent === t('reset.count.dup_groups'));
      assert(row && row.lastChild.textContent === '0', 'Zero duplicate group category missing');
      assert(overlay.textContent.includes(t('orphan.no_files')) && !overlay.textContent.includes(t('orphan.help')), 'Missing safety note or repeated orphan help');
      assert(main.querySelector('.rc17-maintenance-section fieldset').disabled, 'Reset wizard not locked');
      await click(overlay, t('common.cancel')); await tick();
      assert(!main.querySelector('.rc17-maintenance-section fieldset').disabled, 'Cancel did not unlock reset');
    });
    for (const locale of ['en', 'it', 'fr', 'de', 'es', 'pt-BR', 'ru', 'ar', 'ja', 'zh-Hans']) {
      await setLanguage(locale);
      for (const purpose of ['folder', 'database', 'database_new', 'import', 'export']) {
        await check('P44 translated context ' + locale + ' ' + purpose, async () => {
          const { selection, dialog } = await openPicker(purpose);
          assert(!dialog.textContent.includes('…') && !/\{\w+\}/.test(dialog.textContent), 'Untranslated contextual picker');
          assert(unavailable(dialog.querySelector('.primary')), 'Unselected picker can confirm');
          if (purpose === 'database_new') {
            const input = dialog.querySelector('input'); input.value = 'first'; input.dispatchEvent(new Event('input'));
            input.dispatchEvent(new Event('blur'));
            assert(dialog.querySelector('.field-error')?.textContent.includes(t('picker.name_exists')), 'Untranslated collision help');
          }
          await cancelPicker(dialog, selection);
        });
      }
    }
    return results;
  } finally {
    view?.destroy();
    document.querySelectorAll('dialog,.modal-overlay,.toasts').forEach((node) => node.remove());
    main.remove(); window.fetch = originalFetch;
  }
}
