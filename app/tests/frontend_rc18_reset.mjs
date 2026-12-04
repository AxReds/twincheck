// Native DOM regressions use synthetic API responses and a repository-local browser runtime.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, rm } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function runRc18ResetRegressions(page, base) {
  const checks = [];
  const check = async (name, fn) => {
    try { await fn(); }
    catch (error) { console.error(JSON.stringify({ scenario: name, visible: (await page.locator('main').innerText()).slice(0, 1800) })); throw error; }
    checks.push(name);
  };
  await page.route(base + '/tests/rc18-reset-fixture', (route) => route.fulfill({
    contentType: 'text/html',
    headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'" },
    body: '<!doctype html><html lang="en"><link rel="stylesheet" href="../frontend/static/css/app.css"><body><main class="content"></main></body></html>',
  }));
  await page.goto(base + '/tests/rc18-reset-fixture');
  await page.evaluate(async () => {
    const maintenance = await import('../frontend/static/js/maintenance.js');
    const { database } = await import('../frontend/static/js/views/admin.js');
    const { resumePolling, stopPolling } = await import('../frontend/static/js/components.js');
    const { setLanguage, t } = await import('../frontend/static/js/i18n.js');
    const harness = window.rc18Reset = {
      t, setLanguage, requests: [], violations: [], jobs: {}, rejectPassword: false, orphanBusy: false, nextJob: 900, resetRevision: 0,
      inventory: { files: { total: 168, inside_sources: 59, outside_sources: 109 },
        duplicate_groups: { total: 42, inside_sources: 5, outside_sources: 37 } },
      orphanCounts: { files: 109, duplicate_groups: 37, review_items: 68, plan_items: 83 },
      data: { password_min_length: 12, users: [
        { id: 'admin-id', username: 'admin', role: 'admin', active: true, sources: [] },
        { id: 'pippo-id', username: 'pippo', role: 'user', active: true, sources: [{ id: 'source', path: 'pippo' }] },
      ] },
      state: { user: { id: 'admin-id', username: 'admin', role: 'admin' },
        perms: { reset_analysis: true, switch_database: true, manage_users: true } },
      async render(current = false) {
        this.view?.destroy();
        stopPolling(); resumePolling();
        this.view = await (current ? database(document.querySelector('main'), this.state) : maintenance.maintenancePanel(document.querySelector('main')));
      },
      complete(kind, total) {
        this.inventory.files = { total, inside_sources: 0, outside_sources: total };
        this.orphanCounts.files = total;
        window.dispatchEvent(new CustomEvent('po:job-completed', { detail: { job: { id: ++this.nextJob, kind, status: 'completed' } } }));
      },
    };
    document.addEventListener('securitypolicyviolation', (event) => harness.violations.push(event.violatedDirective));
    const realFetch = window.fetch.bind(window);
    window.fetch = async (url, options = {}) => {
      const parsed = new URL(url, location.href);
      if (parsed.pathname.startsWith('/api/locales/')) return realFetch('../frontend/locales/' + parsed.pathname.split('/').at(-1) + '.json');
      const body = options.body ? JSON.parse(options.body) : {};
      harness.requests.push({ path: parsed.pathname, body, method: options.method || 'GET' });
      const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
      const job = (kind, params = {}) => {
        const id = ++harness.nextJob;
        harness.jobs[id] = { id, kind, params, owner: 'admin', owner_id: 'admin-id', status: 'completed',
          progress_done: 5, progress_total: 5, result: {}, created_at: '2026-12-01T10:00:00Z' };
        return id;
      };
      switch (parsed.pathname) {
        case '/api/admin/users': return response(harness.data);
        case '/api/admin/db': return response({ current: { type: 'sqlite', path: '/state/synthetic.sqlite3' }, status: { connected: true, schema_version: 6 },
          previous: [], app_schema_version: 6, info: { size: 12, files: 59, open_jobs: 0, inventory: harness.inventory } });
        case '/api/admin/db/orphans/preview':
          return harness.orphanBusy ? response({ error: 'reset_busy' }, 409) :
            response({ counts: harness.orphanCounts, inventory: harness.inventory, kept_history_previews: 35, fingerprint: 'orphan-preview' });
        case '/api/admin/db/reset/preview': return response({ options: body, target_username: body.owner === 'pippo-id' ? 'pippo' : null,
          counts: { files: 94, dup_groups: 5, jobs: 33, plan_items: 107, review_items: 68,
            ...(body.history ? { manifest: 35, move_journal: 35, meta_changes: 0 } : {}) },
          kept_counts: { manifest: 35, move_journal: 35, meta_changes: 0, run_log: 39, security: 7 }, history_moves: 35,
          inventory: harness.inventory, fingerprint: 'reset-preview-' + harness.resetRevision });
        case '/api/admin/db/reset/confirm':
        case '/api/admin/db/orphans/confirm':
          if (harness.rejectPassword) return response({ error: 'wrong_password' }, 403);
          if (parsed.pathname.includes('/reset/') && body.fingerprint !== 'reset-preview-' + harness.resetRevision)
            return response({ error: 'reset_stale' }, 409);
          harness.inventory.files = { total: 74, inside_sources: 0, outside_sources: 74 };
          harness.orphanCounts.files = 74;
          return response({ job_id: job(parsed.pathname.includes('/reset/') ? 'reset_analysis' : 'remove_orphan_analysis',
            parsed.pathname.includes('/reset/') ? { target_username: 'pippo' } : {}) }, 202);
        case '/api/admin/transfer/preview': return response({ source: { rows: 450 } });
        case '/api/admin/transfer/start':
          harness.resetRevision++;
          return response({ job_id: job('export'), name: 'synthetic.tcarc' }, 202);
        case '/api/jobs': {
          const items = Object.values(harness.jobs).filter((job) => ['reset_analysis', 'remove_orphan_analysis'].includes(job.kind)).reverse();
          return response({ items: items.slice(0, 1), total: items.length });
        }
        default:
          if (/^\/api\/jobs\/\d+$/.test(parsed.pathname)) return response(harness.jobs[parsed.pathname.split('/').at(-1)]);
          throw new Error('Unexpected reset fixture request: ' + parsed.pathname);
      }
    };
    await setLanguage('en');
    await harness.render();
  });
  const wizard = () => page.locator('.reset-wizard');
  const buttons = (root, name) => root.getByRole('button', { name, exact: true });
  const cancel = async () => { await buttons(wizard(), 'Cancel').click(); };
  const choose = async (history = false) => {
    await wizard().locator('select').selectOption('pippo-id');
    if (history) await wizard().locator('input[type="checkbox"]').first().check();
    await buttons(wizard(), 'Preview Reset').click();
    await wizard().getByRole('heading', { name: '2. Preview', exact: true }).waitFor();
  };
  const inventoryTotal = (root) => root.locator('.rc17-db-inventory tbody tr').first().locator('td').nth(1);
  for (const theme of ['dark', 'light']) {
    await page.evaluate(async (theme) => { document.documentElement.dataset.theme = theme; await window.rc18Reset.render(); }, theme);
    await check(`${theme}: P91 scope starts empty and every reset options step can cancel`, async () => {
      assert.equal(await wizard().locator('select').inputValue(), '');
      const before = await page.evaluate(() => window.rc18Reset.requests.filter((r) => r.path.endsWith('/reset/preview')).length);
      await buttons(wizard(), 'Preview Reset').click();
      assert.equal(await wizard().locator('select').getAttribute('aria-invalid'), 'true');
      assert.equal(await page.evaluate(() => window.rc18Reset.requests.filter((r) => r.path.endsWith('/reset/preview')).length), before);
      await wizard().locator('select').selectOption('pippo-id');
      await cancel();
      assert.equal(await wizard().locator('select').inputValue(), 'pippo-id');
      for (const checkbox of await wizard().locator('input[type="checkbox"]').all()) await checkbox.check();
      await cancel();
      assert.deepEqual(await wizard().locator('input[type="checkbox"]').evaluateAll(nodes => nodes.map(node => node.checked)), [true, true, true]);
      await wizard().locator('select').selectOption('__all__');
      assert.deepEqual(await wizard().locator('input[type="checkbox"]').evaluateAll(nodes => nodes.map(node => node.checked)), [false, false, false]);
      await wizard().locator('select').selectOption('pippo-id');
    });
    await check(`${theme}: P89 Cancel works from both Preview and Confirm without starting a reset`, async () => {
      const before = await page.evaluate(() => window.rc18Reset.requests.filter((r) => r.path.endsWith('/reset/confirm')).length);
      await choose(); await cancel();
      assert.equal(await wizard().locator('select').inputValue(), 'pippo-id');
      await choose();
      await buttons(wizard(), 'Continue').click();
      await wizard().locator('input[type="text"]').fill('RESET');
      await wizard().locator('input[type="password"]').fill('discard-this');
      await cancel();
      assert.equal(await wizard().locator('select').inputValue(), 'pippo-id');
      await choose();
      await buttons(wizard(), 'Continue').click();
      assert.deepEqual(await wizard().locator('input').evaluateAll(nodes => nodes.map(node => node.value)), ['', '']);
      await cancel();
      assert.equal(await page.evaluate(() => window.rc18Reset.requests.filter((r) => r.path.endsWith('/reset/confirm')).length), before);
    });
    await check(`${theme}: P90 P88 preview names user and warns about exactly 35 moves only when selected`, async () => {
      await choose(true);
      const labels = await wizard().locator('.rc17-db-inventory tbody tr td:first-child').allTextContents();
      assert.deepEqual(labels, ['pippo – All Records', 'pippo – Inside Current Source Folders', 'pippo – Outside Current Source Folders']);
      assert.match(await wizard().locator('.context-message.error').innerText(), /TwinCheck will forget 35 moves.*move them by hand/);
      await buttons(wizard(), 'Back').click();
      assert.equal(await wizard().locator('select').inputValue(), 'pippo-id');
      assert.equal(await wizard().locator('input[type="checkbox"]').first().isChecked(), true);
      await wizard().locator('input[type="checkbox"]').first().uncheck();
      assert.equal(await wizard().locator('.context-message.error').isVisible(), false);
      await buttons(wizard(), 'Preview Reset').click();
      await wizard().getByRole('heading', { name: '2. Preview', exact: true }).waitFor();
      assert.equal(await wizard().locator('.context-message.error').count(), 0);
    });
    await check(`${theme}: P100 export is a modal covering all users and returns to same choices`, async () => {
      const hash = new URL(page.url()).hash;
      await buttons(wizard(), 'Download Export First').click();
      const modal = page.locator('.modal-overlay');
      await modal.waitFor();
      assert.match(await modal.innerText(), /export covers all users/);
      await buttons(modal, 'Cancel').click();
      assert.equal(new URL(page.url()).hash, hash);
      assert.equal(await wizard().getByRole('heading', { name: '2. Preview', exact: true }).count(), 1);
      await buttons(wizard(), 'Download Export First').click();
      const start = modal.locator('.modal > .actions').getByRole('button', { name: 'Start', exact: true });
      assert.equal(await start.getAttribute('aria-disabled'), 'true');
      assert.ok(await start.getAttribute('title'));
      assert.match(await modal.innerText(), /always encrypted.*not stored anywhere/s);
      await buttons(modal, 'Generate').click();
      const generated = await modal.locator('input').first().inputValue();
      assert.match(generated, /^(?:[A-HJ-NP-Za-km-z2-9]{4}-){5}[A-HJ-NP-Za-km-z2-9]{4}$/);
      assert.equal(await modal.locator('input').last().inputValue(), generated);
      assert.equal(await modal.locator('input').first().getAttribute('type'), 'text');
      assert.equal(await start.getAttribute('aria-disabled'), 'false');
      const metrics = await modal.locator('.export-passphrase-fields .actions button').evaluateAll(nodes =>
        nodes.map(node => ({height:node.getBoundingClientRect().height, font:getComputedStyle(node).fontSize})));
      assert.equal(metrics.length, 2);
      assert.equal(metrics[0].height, metrics[1].height);
      assert.equal(metrics[0].font, metrics[1].font);
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        document.execCommand = command => { window.rc20CopyCommand = command; return true; };
      });
      await buttons(modal, 'Copy').click();
      await modal.getByRole('button', { name: 'Copied ✓', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.rc20CopyCommand), 'copy');
      assert.equal(await page.locator('.clipboard-buffer').count(), 0);
      await page.locator('.toast.ok').filter({ hasText: 'Copied' }).waitFor();
      assert.equal(await modal.getByRole('button', { name: 'Copied ✓', exact: true }).evaluate(node => node === document.activeElement), true);
      await page.waitForTimeout(2100);
      await page.evaluate(() => { document.execCommand = () => false; });
      await buttons(modal, 'Copy').click();
      assert.equal(await modal.locator('.copy-hint').isVisible(), true);
      assert.equal(await modal.locator('.copy-hint').innerText(), 'Press Ctrl+C to copy');
      assert.equal(await modal.locator('input').first().evaluate(node => node.selectionStart === 0 && node.selectionEnd === node.value.length), true);
      await modal.locator('.actions').getByRole('button', { name: 'Start', exact: true }).click();
      await modal.waitFor({ state: 'detached' });
      assert.equal(await wizard().locator('a[download="synthetic.tcarc"]').count(), 1);
      assert.equal(await wizard().getByRole('heading', { name: '2. Preview', exact: true }).count(), 1);
    });
    await check(`${theme}: P101 confirm repeats user and all deleted counts with Cancel and Back`, async () => {
      await buttons(wizard(), 'Continue').click();
      assert.match(await wizard().locator('.context-message').innerText(), /Reset analysis data of pippo: 94 files · 5 duplicate groups · 33 jobs · 107 plan items · 68 review items will be deleted\. No library file is touched\./);
      assert.equal(await buttons(wizard(), 'Cancel').count(), 1);
      assert.equal(await buttons(wizard(), 'Confirm Reset').isDisabled(), true);
      assert.ok(await buttons(wizard(), 'Confirm Reset').getAttribute('title'));
      await buttons(wizard(), 'Back').click();
      await buttons(wizard(), 'Continue').click();
    });
    await check(`${theme}: B76 Reset fields tab to Confirm Reset, Back, Cancel and unavailable activation cannot submit`, async () => {
      const text = wizard().locator('input[type="text"]');
      const password = wizard().locator('input[type="password"]');
      const primary = buttons(wizard(), 'Confirm Reset');
      assert.deepEqual(await wizard().locator('.actions button').allTextContents(), ['Confirm Reset', 'Back', 'Cancel']);
      assert.equal(await primary.getAttribute('disabled'), null);
      assert.equal(await primary.getAttribute('aria-disabled'), 'true');
      assert.equal(await text.evaluate((node) => node === document.activeElement), true);
      const before = await page.evaluate(() => window.rc18Reset.requests.filter((r) => r.path.endsWith('/reset/confirm')).length);
      await password.focus();
      for (const label of ['Confirm Reset', 'Back', 'Cancel']) {
        await page.keyboard.press('Tab');
        assert.equal(await buttons(wizard(), label).evaluate((node) => node === document.activeElement), true);
      }
      await page.keyboard.press('Shift+Tab');
      assert.equal(await buttons(wizard(), 'Back').evaluate((node) => node === document.activeElement), true);
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Space');
      assert.equal(await text.getAttribute('aria-invalid'), 'true');
      assert.equal(await password.getAttribute('aria-invalid'), 'true');
      assert.equal(await page.evaluate(() => window.rc18Reset.requests.filter((r) => r.path.endsWith('/reset/confirm')).length), before);
      await buttons(wizard(), 'Back').click();
      await buttons(wizard(), 'Continue').click();
      assert.equal(await text.inputValue(), '');
      assert.equal(await password.inputValue(), '');
    });
    await check(`${theme}: P102 typed confirmation validates on blur, removes errors while typing, and Enter focuses invalid`, async () => {
      const text = wizard().locator('input[type="text"]');
      const password = wizard().locator('input[type="password"]');
      for (const value of ['R', 'RE', 'RES', 'reset']) {
        await text.fill(value);
        assert.notEqual(await text.getAttribute('aria-invalid'), 'true', 'Typing added an error');
      }
      await password.focus();
      assert.equal(await text.getAttribute('aria-invalid'), 'true');
      assert.match(await wizard().locator('.field-error').innerText(), /Type RESET in capital letters/);
      await text.fill('RESET');
      assert.notEqual(await text.getAttribute('aria-invalid'), 'true');
      await text.press('Enter');
      assert.equal(await password.getAttribute('aria-invalid'), 'true');
      assert.equal(await password.evaluate((input) => document.activeElement === input), true);
      await password.fill('wrong');
      assert.notEqual(await password.getAttribute('aria-invalid'), 'true');
      assert.equal(await buttons(wizard(), 'Confirm Reset').isDisabled(), false);
    });
    await check(`${theme}: B69 B70 P102 wrong password is a cleared focused field error, successful reset names pippo`, async () => {
      await page.evaluate(() => { window.rc18Reset.rejectPassword = true; });
      await buttons(wizard(), 'Confirm Reset').click();
      const password = wizard().locator('input[type="password"]');
      await page.waitForFunction(() => document.querySelector('.reset-wizard input[type="password"]')?.getAttribute('aria-invalid') === 'true');
      assert.equal(await password.inputValue(), '');
      assert.equal(await password.evaluate((input) => document.activeElement === input), true);
      assert.ok(await password.getAttribute('aria-describedby'));
      assert.equal(await page.locator('.toast.error').count(), 0);
      assert.equal(await buttons(wizard(), 'Confirm Reset').isDisabled(), true);
      await page.evaluate(() => { window.rc18Reset.rejectPassword = false; });
      await password.fill('Correct-Horse-Battery-9');
      assert.equal(await password.getAttribute('aria-invalid'), 'true', 'Server error must survive retyping');
      await buttons(wizard(), 'Confirm Reset').click();
      await wizard().getByText('pippo must run Analyze Library.', { exact: true }).waitFor();
      assert.match(await page.locator('.maintenance-jobs').innerText(), /Job #\d+ · Reset Analysis Data · pippo/);
      assert.equal(await wizard().locator('a[href="#/analyze"]').count(), 0);
      assert.equal(await wizard().locator('a[href="#/home"].secondary').count(), 1);
      assert.equal(await buttons(wizard(), 'Cancel').count(), 0);
      const gap = await wizard().locator('.reset-complete').evaluate(node => {
        const [one, two] = [...node.children].map(child => child.getBoundingClientRect());
        return two.top >= one.bottom ? two.top - one.bottom : two.left - one.right;
      });
      assert.ok(gap >= 11, gap);
      assert.equal(await inventoryTotal(page.locator('.orphan-maintenance')).innerText(), '74');
      await buttons(wizard(), 'Done').click();
      assert.equal(await wizard().locator('select').inputValue(), 'pippo-id');
    });
    await check(`${theme}: P89 P91 orphan flow is inline with password, Cancel and reset locking`, async () => {
      const orphan = page.locator('.orphan-maintenance');
      await buttons(orphan, 'Remove Orphan Analysis Data').click();
      await orphan.locator('input[type="password"]').waitFor();
      assert.equal(await page.locator('.modal-overlay').count(), 0);
      assert.equal(await page.locator('.rc17-maintenance-section').first().locator('fieldset').isDisabled(), true);
      assert.equal(await buttons(orphan, 'Confirm').isDisabled(), true);
      assert.ok(await buttons(orphan, 'Confirm').getAttribute('title'));
      await orphan.locator('input[type="password"]').fill('Discard-on-Back-9');
      await buttons(orphan, 'Back').click();
      await buttons(orphan, 'Remove Orphan Analysis Data').waitFor();
      await buttons(orphan, 'Remove Orphan Analysis Data').click();
      assert.equal(await orphan.locator('input[type="password"]').inputValue(), '');
      await buttons(orphan, 'Cancel').click();
      await buttons(orphan, 'Remove Orphan Analysis Data').waitFor();
      assert.equal(await page.locator('.rc17-maintenance-section').first().locator('fieldset').isDisabled(), false);
      assert.equal(await wizard().locator('select').inputValue(), 'pippo-id');
    });
    await check(`${theme}: P97 one shared maintenance card survives orphan completion and links to filtered Jobs`, async () => {
      const orphan = page.locator('.orphan-maintenance');
      await buttons(orphan, 'Remove Orphan Analysis Data').click();
      await orphan.locator('input[type="password"]').fill('Correct-Horse-Battery-9');
      await buttons(orphan, 'Confirm').click();
      await buttons(orphan, 'Remove Orphan Analysis Data').waitFor();
      assert.equal(await page.locator('.job-card').count(), 1);
      assert.match(await page.locator('.maintenance-jobs').innerText(), /Job #\d+ · Remove Orphan Analysis Data/);
      assert.match(await page.locator('.maintenance-jobs').innerText(), /\+\d+ more in Jobs/);
      assert.equal(await page.locator('.maintenance-jobs a[href*="kind=maintenance"]').count(), 1);
      // The success notification is general, unlike a wrong-password field error.
      while (await page.locator('.toast .toast-close').count()) await page.locator('.toast .toast-close').first().click();
    });
    await check(`${theme}: B72 maintenance index refreshes after another maintenance job ends`, async () => {
      await page.evaluate(() => window.rc18Reset.complete('remove_orphan_analysis', 19));
      await page.waitForFunction(() => document.querySelector('.orphan-maintenance .rc17-db-inventory tbody tr td:nth-child(2)')?.textContent === '19');
      assert.match(await page.locator('.orphan-maintenance').innerText(), /Kept with History: 35 saved undo previews/);
    });
    await check(`${theme}: B72 external maintenance invalidates stale confirmations, retains choices and refreshes counts`, async () => {
      await cancel();
      await choose(true);
      await buttons(wizard(), 'Continue').click();
      await page.evaluate(() => window.rc18Reset.complete('reset_analysis', 13));
      await page.waitForFunction(() => document.querySelector('.orphan-maintenance .rc17-db-inventory tbody tr td:nth-child(2)')?.textContent === '13');
      assert.equal(await wizard().locator('select').inputValue(), 'pippo-id');
      assert.equal(await wizard().locator('input[type="checkbox"]').first().isChecked(), true);
      assert.equal(await buttons(wizard(), 'Confirm Reset').count(), 0);
      assert.match(await page.locator('.rc17-maintenance-section').first().locator('.context-message.warn').innerText(), /Data changed since the preview/);
      await buttons(wizard(), 'Preview Reset').click();
      await wizard().getByRole('heading', { name: '2. Preview', exact: true }).waitFor();
      assert.equal(await inventoryTotal(wizard()).innerText(), '13');
    });
    await check(`${theme}: B72 Current Database refreshes on reset completion without navigation`, async () => {
      await page.evaluate(() => window.rc18Reset.render(true));
      await page.evaluate(() => window.rc18Reset.complete('reset_analysis', 7));
      await page.waitForFunction(() => document.querySelector('#database-connection .rc17-db-inventory tbody tr td:nth-child(2)')?.textContent === '7');
      const labels = await page.locator('#database-connection .rc17-db-inventory tbody tr td:first-child').allTextContents();
      assert.deepEqual(labels, ['Whole Database', 'Inside Current Source Folders', 'Outside Current Source Folders']);
    });
    await check(`${theme}: B72 a busy initial maintenance preview recovers automatically when analysis finishes`, async () => {
      await page.evaluate(async () => { window.rc18Reset.orphanBusy = true; await window.rc18Reset.render(); });
      assert.equal(await buttons(page.locator('.orphan-maintenance'), 'Refresh Counts').count(), 1);
      await page.evaluate(() => { window.rc18Reset.orphanBusy = false; window.rc18Reset.complete('analyze_library', 9); });
      await page.waitForFunction(() => document.querySelector('.orphan-maintenance .rc17-db-inventory tbody tr td:nth-child(2)')?.textContent === '9');
      assert.equal(await buttons(page.locator('.orphan-maintenance'), 'Refresh Counts').count(), 0);
    });
    await check(`${theme}: B63 P94 no CSP violations, unclassified buttons or unexplained disabled controls`, async () => {
      assert.deepEqual(await page.evaluate(() => window.rc18Reset.violations), []);
      assert.equal(await page.locator('button:not(.primary):not(.secondary):not(.danger):not(.icon)').count(), 0);
      assert.equal(await page.locator('button[disabled]').evaluateAll((buttons) =>
        buttons.filter((button) => !button.title || !button.getAttribute('aria-description')).length), 0);
    });
  }
  await check('all ten locales: reset summaries, kept history and warnings resolve every plural category', async () => {
    for (const code of ['en', 'it', 'fr', 'es', 'de', 'pt-BR', 'ja', 'zh-Hans', 'ru', 'ar']) {
      const values = await page.evaluate(async (code) => {
        const fixture = window.rc18Reset;
        await fixture.setLanguage(code);
        return ['files', 'dup_groups', 'jobs', 'plan_items', 'review_items'].flatMap((category) =>
          [0, 1, 2, 5, 11, 1000000].map((count) => fixture.t('reset.summary.' + category, { count })))
          .concat([0, 1, 2, 5, 11, 1000000].flatMap((count) =>
            [fixture.t('reset.history_warning', { count }), fixture.t('reset.kept_history_previews', { count })]));
      }, code);
      assert.equal(values.some((value) => value === '…' || /\{\w+\}/.test(value)), false, code);
    }
  });
  await page.evaluate(() => window.rc18Reset.view?.destroy());
  return { checks: checks.length, passed: checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
  const runtime = resolve('.rc18-reset-browser-' + process.pid);
  await mkdir(runtime, { recursive: true });
  process.env.TMPDIR = runtime;
  const mime = { '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
  const server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const path = resolve(root, '.' + pathname);
      if (!path.startsWith(root + '/')) { res.writeHead(403); res.end(); return; }
      res.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream');
      res.end(await readFile(path));
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    const { chromium } = await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_ENTRY || '.venv/lib/python3.13/site-packages/playwright/driver/package/index.mjs')).href);
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const results = [];
    for (const width of [1280, 375, 400]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.on('pageerror', (error) => console.error(error));
      results.push({ width, ...await runRc18ResetRegressions(page, 'http://127.0.0.1:' + server.address().port) });
      await page.close();
    }
    console.log(JSON.stringify({ checks: results.reduce((sum, result) => sum + result.checks, 0), results }, null, 2));
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(runtime, { recursive: true, force: true });
  }
}
