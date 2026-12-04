// Native-DOM validation, notification, theme and metadata regressions under the production CSP.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, rm } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const policy = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'";

function contrast(one, two) {
  const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => value / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const [high, low] = [luminance(one), luminance(two)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

export async function runRc18ValidationRegressions(page, base, theme = 'light') {
  const checks = [];
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const check = async (name, callback) => {
    try { await callback(); }
    catch (error) {
      console.error(JSON.stringify({ scenario: name, pageErrors,
        visible: (await page.locator('main').innerText()).slice(0, 1200) }));
      throw error;
    }
    assert.deepEqual(pageErrors, [], name + ': uncaught page errors');
    assert.deepEqual(await page.evaluate(() => window.cspViolations), [], name + ': CSP violations');
    checks.push(name);
  };
  await page.addInitScript(() => {
    window.cspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.cspViolations.push({ directive: event.violatedDirective, blocked: event.blockedURI });
    });
  });
  await page.route(base + '/tests/rc18-validation-fixture', (route) => route.fulfill({
    contentType: 'text/html', headers: { 'Content-Security-Policy': policy },
    body: '<!doctype html><html lang="en"><link rel="stylesheet" href="../frontend/static/css/app.css"><body><main class="content"></main></body></html>',
  }));
  await page.goto(base + '/tests/rc18-validation-fixture');
  await page.evaluate(async (theme) => {
    localStorage.setItem('tc_theme', theme);
    document.cookie = `tc_theme=${theme}; Path=/; SameSite=Strict`;
    const dom = await import('../frontend/static/js/dom.js');
    const i18n = await import('../frontend/static/js/i18n.js');
    const themeModule = await import('../frontend/static/js/theme.js');
    const admin = await import('../frontend/static/js/views/admin.js');
    const review = await import('../frontend/static/js/views/review.js');
    const login = await import('../frontend/static/js/views/login.js');
    const setup = await import('../frontend/static/js/views/setup.js');
    const transfer = await import('../frontend/static/js/views/transfer.js');
    const components = await import('../frontend/static/js/components.js');
    const users = [
      { id: 'admin-fixture', username: 'admin', role: 'admin', active: true, fixed: true, groups: [], sources: [] },
      { id: 'pippo-fixture', username: 'pippo', role: 'user', active: true, fixed: false, groups: [],
        sources: [{ id: 'pippo-source', path: 'pippo', dest: '', label: '' }] },
    ];
    const harness = window.rc18Validation = {
      dom, i18n, theme: themeModule, admin, review, login, setup, transfer, components, users, requests: [],
      rejectLogin: true, failSource: false, failPassword: false, accountTheme: theme,
      databaseInventory: { files: { total: 168, inside_sources: 59, outside_sources: 109 },
        duplicate_groups: { total: 42, inside_sources: 5, outside_sources: 37 } },
      state: { user: users[0], perms: { manage_users: true, security_settings: true }, locales: [{ code: 'en', name: 'English' }] },
      main: document.querySelector('main'), handle: null,
      async renderUsers() {
        this.handle?.destroy(); this.handle = null;
        history.replaceState(null, '', '#/admin/users');
        await admin.users(this.main, this.state);
      },
      async renderReview() {
        this.handle?.destroy();
        history.replaceState(null, '', '#/metadata/review/1');
        this.handle = await review.item(this.main, this.state, ['1']);
      },
      renderLogin() {
        this.handle?.destroy(); this.handle = null;
        history.replaceState(null, '', '#/login');
        themeModule.setThemeUser(null);
        login.renderLogin(this.main, this.state, async () => {
          themeModule.setThemeUser({ id: 'signed-in-fixture', theme: this.loginTheme || this.accountTheme });
        });
      },
    };
    const fallback = window.fetch.bind(window);
    window.fetch = async (input, options = {}) => {
      const url = new URL(String(input), location.href);
      const body = options.body ? JSON.parse(options.body) : null;
      const method = options.method || 'GET';
      harness.requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method, body });
      const response = (data, status = 200) => new Response(JSON.stringify(data), { status });
      if (url.pathname.startsWith('/api/locales/')) return fallback('../frontend/locales/' + url.pathname.split('/').at(-1) + '.json');
      if (url.pathname === '/api/admin/users/available') {
        const available = !['taken-user', 'pippo', 'admin'].includes(url.searchParams.get('username').toLowerCase());
        return response({ available, ...(available ? {} : { reason: 'username_taken' }) });
      }
      if (url.pathname === '/api/admin/sources/validate') return harness.failSource
        ? response({ error: 'source_overlap_other_user', params: { path: '/data/pippo', owner: 'pippo' } }, 400)
        : response({ sources: body.sources, disks: body.sources.map(source => ({
          different_disk: Boolean(harness.crossDisk && source.dest && source.dest !== source.path), network: Boolean(harness.crossDisk),
        })) });
      if (url.pathname === '/api/admin/users' && method === 'GET') return response({ users, groups: [], password_min_length: 12 });
      if (url.pathname === '/api/admin/users' && method === 'POST') return harness.failPassword
        ? response({ error: 'weak_password', params: { reasons: ['common'] } }, 400) : response({ id: 'created-fixture' }, 201);
      if (/^\/api\/admin\/users\/[^/]+$/.test(url.pathname)) return response({ ok: true });
      if (url.pathname === '/api/admin/db') return response({
        current: { type: 'sqlite', path: '/state/fixture.sqlite3' }, status: { connected: true, schema_version: 6 },
        previous: [], info: { size: 30, files: harness.databaseInventory.files.total, open_jobs: 0,
          last_update: '2026-11-25T10:00:00Z', inventory: harness.databaseInventory },
      });
      if (url.pathname === '/api/picker') {
        const conflict = url.searchParams.get('owner_id') !== 'pippo-fixture'
          ? { relation: 'same', path: '/data/pippo', owner: 'pippo', owner_id: 'pippo-fixture' } : null;
        return response({ root: '/data', path: '', current_selectable: false, total: 2, entries: [
        { name: 'pippo', path: 'pippo', directory: true, selectable: !conflict, overlap: conflict },
        { name: 'free', path: 'free', directory: true, selectable: true },
      ] });
      }
      if (url.pathname === '/api/picker/validate') return response({ path: body.path, absolute_path: '/data/' + body.path });
      if (url.pathname === '/api/me/theme') return response({ ok: true });
      if (url.pathname === '/api/setup/check-token') return body.token === 'synthetic-token'
        ? response({ ok: true }) : response({ error: 'bad_setup_token' }, 403);
      if (url.pathname === '/api/setup/test-db') return response({ reachable: true, compatible: true, structure: 'absent', type: 'sqlite' });
      if (url.pathname === '/api/setup/complete') return response({ error: 'weak_password', params: { reasons: ['too_simple'] } }, 400);
      if (url.pathname === '/api/admin/archives') return response({ exports: [], imports: [{ name: 'synthetic.tcarc', bytes: 10, modified: 0 }] });
      if (url.pathname === '/api/admin/transfer/preview') return body.mode === 'import'
        ? response({ error: 'bad_passphrase_or_tampered' }, 400)
        : response({ source: { rows: 0, tables: [] } });
      if (url.pathname === '/api/jobs') return response({ total: 3, items: [
        { id: 77, kind: 'import', status: 'running', progress_done: 1, progress_total: 10 },
      ] });
      if (url.pathname === '/api/login') {
        if (harness.rejectLogin) return response({ error: 'invalid_credentials' }, 401);
        harness.loginTheme = body.theme;
        return response({ ok: true });
      }
      if (url.pathname === '/api/review/1/preview') return new Response(
        new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], { type: 'image/svg+xml' }));
      if (url.pathname === '/api/review/1' && method === 'POST') return harness.rejectReviewField
        ? response({ error: 'invalid_date', params: { field: harness.rejectReviewField } }, 400)
        : response({ updated: 1 });
      if (url.pathname === '/api/review/1') return response({
        id: 1, kind: 'no_date', status: 'pending', can_write: true, details: {}, proposals: [
          { field: 'datetime_original', value: '2020-01-02T03:04:05', origin: 'mtime_utc', source: 'filesystem_mtime' },
        ],
        fields: ['datetime_original', 'create_date', 'title'].map((field) => ({ field, writable: true, present: false, candidates: [] })),
        file: { name: '00110001.jpg', path: 'library/00110001.jpg', media_kind: 'image', chosen_date: null },
      });
      return fallback(input, options);
    };
    await i18n.setLanguage('en');
    themeModule.setThemeUser(null);
    document.documentElement.dataset.theme = theme;
  }, theme);
  const cancel = async () => page.locator('.modal > .actions').getByRole('button', { name: 'Cancel', exact: true }).click();
  const newUser = async () => {
    await page.evaluate(() => window.rc18Validation.renderUsers());
    await page.getByRole('button', { name: 'New User', exact: true }).click();
  };
  const username = () => page.locator('.settings-rc17-user-dialog input[autocomplete="off"]').first();
  const password = () => page.locator('.settings-rc17-user-dialog input[type="password"]');
  const submitUser = () => page.locator('.modal > .actions').getByRole('button', { name: 'Create', exact: true });

  await check('P102 setup token, database and password failures stay under their field', async () => {
    await page.evaluate(() => {
      const fixture = window.rc18Validation;
      fixture.setup.renderSetup(fixture.main, fixture.state);
    });
    const token = page.locator('main input[type="password"]');
    await token.fill('wrong');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.locator('main .field-error').waitFor();
    assert.equal(await token.inputValue(), '');
    assert.equal(await token.evaluate((input) => document.activeElement === input), true);
    assert.equal(await page.locator('.toast.error').count(), 0);
    await token.fill('synthetic-token');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    const filename = page.locator('main input[type="text"]');
    await filename.fill('../bad.sqlite3');
    assert.equal(await filename.getAttribute('aria-invalid'), null);
    await filename.blur();
    assert.equal(await filename.getAttribute('aria-invalid'), 'true');
    await filename.fill('fresh.sqlite3');
    await page.getByRole('button', { name: 'Test Connection', exact: true }).click();
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await page.locator('main button.primary:not([aria-disabled="true"])').waitFor();
    assert.equal(await next.isEnabled(), true);
    await page.locator('main input[type="text"]').fill('changed.sqlite3');
    assert.equal(await next.isDisabled(), true);
    assert.ok(await next.getAttribute('title'));
    await page.getByRole('button', { name: 'Test Connection', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    const passwords = page.locator('main input[type="password"]');
    assert.equal(await page.locator('main .password-checklist li').count(), 0);
    assert.equal(await page.locator('main .password-empty').isVisible(), true);
    await passwords.nth(0).fill('short');
    assert.equal(await page.locator('main .password-checklist li').count(), 3);
    await passwords.nth(1).fill('short');
    await page.getByRole('button', { name: 'Next', exact: true }).click({ force: true });
    assert.equal(await passwords.nth(0).getAttribute('aria-invalid'), 'true');
    await passwords.nth(0).fill('Synthetic-Long-Password-9');
    await passwords.nth(1).fill('Synthetic-Long-Password-9');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    const finish = await page.evaluate(() => window.rc18Validation.i18n.t('setup.finish'));
    await page.getByRole('button', { name: finish, exact: true }).click();
    await page.locator('main input[aria-invalid="true"]').waitFor();
    assert.equal(await page.locator('.toast.error').count(), 0);
  });
  await check('P102 export validates both passphrases before preview and invalidates edited previews', async () => {
    await page.evaluate(async () => {
      const fixture = window.rc18Validation;
      fixture.handle = await fixture.transfer.transfer(fixture.main, fixture.state);
    });

    await check('P135 Setup Back retains database type, fields and chosen new password', async () => {
      await page.evaluate(() => {
        const fixture = window.rc18Validation;
        fixture.handle?.destroy();
        fixture.setup.renderSetup(fixture.main, fixture.state);
      });
      const text = async key => page.evaluate(key => window.rc18Validation.i18n.t(key), key);
      await page.locator('main input').fill('synthetic-token');
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      const typeLabel = await text('db.type');
      await page.getByLabel(typeLabel, { exact: true }).selectOption('mariadb');
      const values = { host: 'synthetic-db', database: 'synthetic-db-name', user: 'synthetic-user', password: 'Synthetic-DB-Only-9' };
      for (const [key, value] of Object.entries(values)) await page.getByLabel(await text('db.' + key), { exact: true }).fill(value);
      await page.getByLabel(typeLabel, { exact: true }).selectOption('sqlite');
      await page.getByLabel(await text('db.filename'), { exact: true }).fill('retained.sqlite3');
      await page.getByLabel(typeLabel, { exact: true }).selectOption('mariadb');
      for (const [key, value] of Object.entries(values)) assert.equal(await page.getByLabel(await text('db.' + key), { exact: true }).inputValue(), value);
      await page.getByLabel(typeLabel, { exact: true }).selectOption('sqlite');
      assert.equal(await page.getByLabel(await text('db.filename'), { exact: true }).inputValue(), 'retained.sqlite3');
      await page.getByRole('button', { name: await text('db.test'), exact: true }).click();
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await page.locator('main input[type="password"]').first().fill('Synthetic-Setup-Password-9');
      await page.locator('main input[type="password"]').last().fill('Synthetic-Setup-Password-9');
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      assert.deepEqual(await page.locator('main input[type="password"]').evaluateAll(nodes => nodes.map(node => node.value)),
        ['Synthetic-Setup-Password-9', 'Synthetic-Setup-Password-9']);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      assert.equal(await page.getByLabel(await text('db.filename'), { exact: true }).inputValue(), 'retained.sqlite3');
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      assert.equal(await page.locator('main input').inputValue(), 'synthetic-token');
      await page.evaluate(async () => {
        const fixture = window.rc18Validation;
        fixture.handle = await fixture.transfer.transfer(fixture.main, fixture.state);
      });
    });
    const passwords = page.locator('main input[type="password"]');
    const previewText = await page.evaluate(() => window.rc18Validation.i18n.t('transfer.preview_btn'));
    const preview = page.getByRole('button', { name: previewText, exact: true });
    const requestCount = () => page.evaluate(() => window.rc18Validation.requests.filter((r) => r.path === '/api/admin/transfer/preview').length);
    const before = await requestCount();
    await passwords.nth(0).fill('short'); await passwords.nth(1).fill('short');
    await preview.click();
    assert.equal(await requestCount(), before);
    assert.equal(await passwords.nth(0).getAttribute('aria-invalid'), 'true');
    await passwords.nth(0).fill('Synthetic-Archive-Passphrase-9');
    await passwords.nth(1).fill('different');
    await preview.click();
    assert.equal(await requestCount(), before);
    assert.equal(await passwords.nth(1).getAttribute('aria-invalid'), 'true');
    await passwords.nth(1).fill('Synthetic-Archive-Passphrase-9');
    await preview.click();
    await page.locator('main .preview').waitFor();
    await passwords.nth(0).fill('Synthetic-Archive-Passphrase-10');
    assert.equal(await page.locator('main .preview').count(), 0);
    assert.equal(await page.locator('.toast.error').count(), 0);
  });
  await check('P102 import reports empty uploads and wrong archive passwords as field errors', async () => {
    const importText = await page.evaluate(() => window.rc18Validation.i18n.t('transfer.mode.import'));
    await page.getByRole('tab', { name: importText, exact: true }).click();
    const uploadText = await page.evaluate(() => window.rc18Validation.i18n.t('transfer.upload_btn'));
    await page.getByRole('button', { name: uploadText, exact: true }).click();
    assert.equal(await page.locator('input[type="file"]').getAttribute('aria-invalid'), 'true');
    const password = page.locator('main input[type="password"]').first();
    await password.fill('wrong-archive-password');
    const previewText = await page.evaluate(() => window.rc18Validation.i18n.t('transfer.preview_btn'));
    await page.getByRole('button', { name: previewText, exact: true }).click();
    await page.locator('main input[type="password"][aria-invalid="true"]').waitFor();
    assert.equal(await password.inputValue(), '');
    assert.equal(await password.evaluate((input) => document.activeElement === input), true);
    assert.equal(await page.locator('.toast.error').count(), 0);
  });
  await check('P96/P97 transfer shows one globally numbered job and a filtered full-history link', async () => {
    await page.evaluate(async () => {
      const fixture = window.rc18Validation;
      fixture.handle?.destroy();
      fixture.components.resumePolling();
      fixture.handle = await fixture.transfer.transfer(fixture.main, fixture.state);
    });
    await page.locator('.transfer-jobs .job-card').waitFor();
    assert.equal(await page.locator('.transfer-jobs .job-card').count(), 1);
    assert.match(await page.locator('.transfer-jobs').innerText(), /Job #77.*Import/s);
    assert.match(await page.locator('.transfer-jobs').innerText(), /\+2 more in Jobs/);
    assert.equal(await page.locator('.transfer-jobs a[href="#/jobs?kind=transfer&status=all"]').count(), 2);
    assert.equal(await page.evaluate(() => window.rc18Validation.requests.some((r) =>
      r.path === '/api/jobs' && r.query.kind === 'transfer' && r.query.card === '1')), true);
    await page.evaluate(() => {
      window.rc18Validation.handle.destroy();
      window.rc18Validation.components.stopPolling();
    });
  });
  await check('B63/B61 CSSOM reconciliation clears styles and preserves runtime collapsibles', async () => {
    assert.deepEqual(await page.evaluate(() => {
      const { dom, main } = window.rc18Validation;
      const update = dom.dataView(main);
      const render = (data) => dom.h('details', {}, dom.h('summary', {}, 'Fixture'),
        dom.h('div', { class: 'bar', style: data.styled ? { inlineSize: data.width + '%' } : {} }));
      update({ styled: true, width: 10 }, render);
      main.querySelector('details').open = true;
      update({ styled: true, width: 40 }, render);
      const open = main.querySelector('details').open;
      const width = main.querySelector('.bar').style.inlineSize;
      update({ styled: false }, render);
      return { open, width, cleared: main.querySelector('.bar').style.length === 0 };
    }), { open: true, width: '40%', cleared: true });
  });

  await check('P102 blur skips empty, typing never adds an error and submit focuses the first invalid field', async () => {
    await page.evaluate(() => {
      const { dom, main } = window.rc18Validation;
      const token = dom.h('input', { id: 'fixture-token' });
      const secret = dom.h('input', { id: 'fixture-secret', type: 'password', required: true });
      dom.mount(main, dom.field('common.confirm', token), dom.field('login.password', secret));
      dom.bindFieldValidation(token, (value) => value === 'RESET' ? '' : value ? 'Type RESET in capital letters' : 'Required');
      window.rc18Validation.validate = () => dom.validateFields(token, secret);
    });
    const token = page.locator('#fixture-token');
    await token.focus(); await token.blur();
    assert.equal(await page.locator('.field-error').count(), 0);
    await token.pressSequentially('RES');
    assert.equal(await page.locator('.field-error').count(), 0);
    await token.blur();
    assert.equal(await token.getAttribute('aria-invalid'), 'true');
    const errorId = await token.getAttribute('aria-describedby');
    assert.equal((await page.locator('#' + errorId).innerText()).trim(), 'Type RESET in capital letters');
    assert.equal(await page.locator('#' + errorId + ' svg.warning-icon[aria-hidden="true"]').count(), 1);
    await token.fill(''); await token.blur();
    assert.equal(await token.getAttribute('aria-invalid'), 'true');
    await token.fill(' '); await token.blur();
    assert.equal(await token.getAttribute('aria-invalid'), 'true');
    await token.fill('RES'); await token.blur();
    assert.equal(await token.getAttribute('aria-invalid'), 'true');
    await token.fill('RESET');
    assert.equal(await token.getAttribute('aria-invalid'), null);
    await token.fill('reset');
    assert.equal(await page.locator('.field-error').count(), 0);
    assert.equal(await page.evaluate(() => window.rc18Validation.validate()), false);
    assert.equal(await token.evaluate((input) => input === document.activeElement), true);
    await token.fill('RESET');
    assert.equal(await page.evaluate(() => window.rc18Validation.validate()), false);
    assert.equal(await page.locator('#fixture-secret').evaluate((input) => input === document.activeElement), true);
  });

  await check('P85 username format and reserved admin validate on blur, not while typing', async () => {
    await newUser();
    await username().focus(); await username().blur();
    assert.equal(await username().getAttribute('aria-invalid'), null);
    await username().fill('a!');
    assert.equal(await username().getAttribute('aria-invalid'), null);
    await username().blur();
    assert.equal(await username().getAttribute('aria-invalid'), 'true');
    await username().fill('AdMiN');
    await username().blur();
    assert.match(await page.locator('.modal .field-error').innerText(), /reserved/);
    await username().fill('valid-user');
    assert.equal(await username().getAttribute('aria-invalid'), null);
    await cancel();
  });

  await check('P132 New User is right-aligned on the equally tall filter row', async () => {
    await page.evaluate(() => window.rc18Validation.renderUsers());
    const geometry = await page.locator('.filters').evaluate(row => {
      const button = row.querySelector('.filter-main-action button').getBoundingClientRect();
      const controls = [...row.querySelectorAll('input,select')].map(node => node.getBoundingClientRect());
      return { button, controls, row: row.getBoundingClientRect() };
    });
    assert.ok(geometry.button.x > Math.max(...geometry.controls.map(node => node.x)));
    assert.ok(Math.abs(geometry.button.bottom - geometry.controls.at(-1).bottom) < 1);
    assert.ok(Math.abs(geometry.button.height - geometry.controls.at(-1).height) <= 3);
    assert.ok(Math.abs(geometry.row.right - geometry.button.right) < 1);
  });

  await check('P85 asynchronous username availability appears under the field and has no toast', async () => {
    await newUser();
    await username().fill('pippo'); await username().blur();
    await page.waitForFunction(() => document.querySelector('.settings-rc17-user-dialog input')?.getAttribute('aria-invalid') === 'true');
    assert.match(await page.locator('.modal .field-error').innerText(), /already exists/);
    assert.equal(await page.locator('.toast').count(), 0);
    await username().fill('alessior');
    assert.equal(await username().getAttribute('aria-invalid'), null);
    await username().blur();
    await page.waitForFunction(() => window.rc18Validation.requests.some(r =>
      r.path === '/api/admin/users/available' && r.query.username === 'alessior'));
    assert.equal(await username().getAttribute('aria-invalid'), null);
    await submitUser().click();
    await page.locator('.modal-overlay').waitFor({ state: 'detached' });
  });

  await check('P85 password checklist is live but its border changes only on blur', async () => {
    await newUser();
    await username().fill('password-owner');
    await password().fill('weak');
    assert.equal(await password().getAttribute('aria-invalid'), null);
    assert.ok((await page.locator('.password-checklist').innerText()).includes('✗'));
    await password().blur();
    assert.equal(await password().getAttribute('aria-invalid'), 'true');
    assert.equal(await password().locator('..').locator('.field-error').count(), 0);
    assert.equal(await page.locator('.password-checklist').isVisible(), true);
    await password().fill('Strong-Fixture-123!');
    assert.equal(await password().getAttribute('aria-invalid'), null);
    assert.equal(await page.locator('.password-checklist li.ok').count(), 3);
    await password().fill('weak');
    assert.equal(await password().getAttribute('aria-invalid'), null);
    await cancel();
  });

  await check('P144 different-disk Destination requires acknowledgment before Save', async () => {
    await page.evaluate(async () => { window.rc18Validation.crossDisk = true; await window.rc18Validation.renderUsers(); });
    await page.locator('tbody tr').filter({ has: page.locator('strong', { hasText: 'pippo' }) })
      .locator('.settings-rc17-row-actions > button').first().click();
    await page.locator('.sources-editor').getByRole('button', { name: 'Destination', exact: true }).click();
    await page.locator('.picker-dialog [data-path="free"]').click();
    await page.locator('.picker-dialog .actions .primary').click();
    const acknowledgement = page.getByLabel('I understand, use this destination', { exact: true });
    await acknowledgement.waitFor();
    const save = page.locator('.modal > .actions .primary');
    assert.equal(await save.getAttribute('aria-disabled'), 'true');
    assert.match(await save.getAttribute('title'), /different-disk warning/);
    assert.match(await page.locator('.source-destination').locator('..').innerText(), /Different disk:.*free space.*Network disk/s);
    await acknowledgement.check();
    assert.equal(await save.getAttribute('aria-disabled'), 'false');
    await cancel();
    await page.evaluate(() => { window.rc18Validation.crossDisk = false; });
  });

  await check('P85 submit validates every field and focuses username before sending anything', async () => {
    await newUser();
    const before = await page.evaluate(() => window.rc18Validation.requests.filter((r) => r.path === '/api/admin/users' && r.method === 'POST').length);
    await password().fill('weak');
    await submitUser().click({ force: true });
    assert.equal(await username().evaluate((input) => input === document.activeElement), true);
    assert.equal(await page.locator('.modal .field-error').count(), 1);
    assert.equal(await password().getAttribute('aria-invalid'), 'true');
    assert.ok((await page.locator('.password-checklist').innerText()).includes('✗'));
    await password().press('Enter');
    assert.equal(await username().evaluate((input) => input === document.activeElement), true);
    assert.equal(await page.evaluate(() => window.rc18Validation.requests.filter((r) => r.path === '/api/admin/users' && r.method === 'POST').length), before);
    await cancel();
  });

  await check('B76/P116 New User primary is first, tabbable while unavailable, and Enter uses the same guarded submit', async () => {
    await newUser();
    const primary = submitUser();
    assert.deepEqual(await page.locator('.modal > .actions button').allTextContents(), ['Create', 'Cancel']);
    assert.equal(await primary.getAttribute('aria-disabled'), 'true');
    assert.equal(await primary.getAttribute('disabled'), null);
    assert.ok(await primary.getAttribute('title'));
    await password().focus();
    await page.keyboard.press('Tab');
    assert.equal(await primary.evaluate((node) => node === document.activeElement), true);
    const before = await page.evaluate(() => window.rc18Validation.requests.filter((r) =>
      r.path === '/api/admin/users' && r.method === 'POST').length);
    await page.keyboard.press('Enter');
    assert.equal(await username().getAttribute('aria-invalid'), 'true');
    assert.equal(await page.evaluate(() => window.rc18Validation.requests.filter((r) =>
      r.path === '/api/admin/users' && r.method === 'POST').length), before);
    await username().fill('keyboard-fixture');
    await password().fill('Strong-Fixture-123!');
    await password().press('Enter');
    await page.locator('.modal-overlay').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.rc18Validation.requests.filter((r) =>
      r.path === '/api/admin/users' && r.method === 'POST').length), before + 1);
  });

  await check('B77 invalid fields retain normal borders and blue focus with a readable shared error fill', async () => {
    await newUser();
    await username().fill('ab'); await username().blur();
    const values = await username().evaluate((node) => {
      const peer = document.createElement('input');
      node.after(peer);
      const normal = getComputedStyle(peer);
      const border = normal.borderColor;
      peer.style.background = 'var(--field-error-bg)';
      const expected = getComputedStyle(peer).backgroundColor;
      node.focus();
      const error = getComputedStyle(node);
      const result = { border, invalidBorder: error.borderColor, background: error.backgroundColor, expected,
        outline: error.outlineColor, outlineWidth: error.outlineWidth, color: error.color };
      peer.focus();
      result.normalOutline = getComputedStyle(peer).outlineColor;
      peer.remove();
      return result;
    });
    assert.equal(values.background, values.expected);
    assert.equal(values.border, values.invalidBorder);
    assert.equal(values.outline, values.normalOutline);
    assert.equal(values.outlineWidth, '2px');
    assert.ok(contrast(values.color, values.background) >= 4.5);
    const warning = await page.locator('.field-error .warning-icon').evaluate(node => ({
      foreground: getComputedStyle(node).color,
      background: getComputedStyle(node.closest('.modal')).backgroundColor,
      mark: getComputedStyle(node.querySelector('.warning-mark')).fill,
      width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height,
      hidden: node.getAttribute('aria-hidden'),
    }));
    assert.ok(contrast(warning.foreground, warning.background) >= 3, warning);
    assert.ok(contrast(warning.foreground, warning.mark) >= 3, warning);
    assert.equal(warning.width, 16); assert.equal(warning.height, 16);
    assert.equal(warning.hidden, 'true');
    const violations = await page.evaluate(() => {
      const walk = (rules, forced = false) => [...rules].flatMap((rule) => rule.cssRules
        ? walk(rule.cssRules, forced || /forced-colors/.test(rule.conditionText || ''))
        : !forced && /aria-invalid/.test(rule.selectorText || '') &&
          [...rule.style].some((property) => /border|box-shadow/.test(property)) ? [rule.cssText] : []);
      return [...document.styleSheets].flatMap((sheet) => walk(sheet.cssRules));
    });
    assert.deepEqual(violations, []);
    await page.emulateMedia({ forcedColors: 'active' });
    assert.equal(await username().evaluate((node) => getComputedStyle(node).borderTopWidth), '3px');
    await page.emulateMedia({ forcedColors: 'none' });
    await cancel();
  });

  await check('B76 shared destructive/check dialogs focus fields, guard Space/Enter and cancel with Escape', async () => {
    await page.evaluate(() => {
      const { dom } = window.rc18Validation;
      window.rc18Validation.confirmed = 0;
      const secret = dom.h('input', { type: 'password', required: true });
      dom.modal({ titleKey: 'db.switch_title', danger: true, requireCheckKey: 'db.switch_check',
        body: dom.field('reset.password', secret), onConfirm: () => { window.rc18Validation.confirmed++; return true; } });
    });
    const secret = page.locator('.modal input[type="password"]');
    const check = page.locator('.modal input[type="checkbox"]');
    const primary = page.locator('.modal > .actions button').first();
    assert.equal(await secret.evaluate((node) => node === document.activeElement), true);
    await check.focus(); await page.keyboard.press('Tab');
    assert.equal(await primary.evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press('Space');
    assert.equal(await secret.evaluate((node) => node === document.activeElement), true);
    assert.equal(await page.evaluate(() => window.rc18Validation.confirmed), 0);
    await secret.fill('Synthetic-password');
    await check.check();
    await secret.press('Enter');
    await page.locator('.modal-overlay').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.rc18Validation.confirmed), 1);
    await page.evaluate(() => {
      const { dom } = window.rc18Validation;
      dom.modal({ titleKey: 'admin.delete_user', danger: true, body: dom.h('p', {}, 'Synthetic deletion'),
        onConfirm: () => { window.rc18Validation.confirmed++; return true; } });
    });
    assert.equal(await page.locator('.modal .danger').evaluate((node) => node === document.activeElement), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.modal-overlay').count(), 0);
    assert.equal(await page.evaluate(() => window.rc18Validation.confirmed), 1);
  });

  await check('P102 dialog and wizard failures remain beside their buttons without losing typed fields', async () => {
    await page.evaluate(() => {
      const { dom, main } = window.rc18Validation;
      const input = dom.h('input', { value: 'retained' });
      const wizard = dom.h('div', { class: 'wizard-step' }, dom.field('common.confirm', input),
        dom.h('div', { class: 'actions' }, dom.button('common.confirm', () => {})));
      dom.mount(main, wizard);
      input.focus(); dom.toast('Synthetic wizard failure', 'error');
    });
    assert.equal(await page.locator('.wizard-step input').inputValue(), 'retained');
    assert.equal(await page.locator('.wizard-step .dialog-feedback [role="alert"]').innerText(), 'Synthetic wizard failure');
    assert.equal(await page.locator('.toast.error').count(), 0);
    await page.evaluate(() => {
      const { dom } = window.rc18Validation;
      dom.modal({ titleKey: 'common.confirm', body: dom.h('p', {}, 'Synthetic action'),
        onConfirm: () => { throw new Error('Synthetic modal failure'); } });
    });
    await page.locator('.modal > .actions .primary').click();
    assert.equal(await page.locator('.modal .dialog-feedback [role="alert"]').innerText(), 'Synthetic modal failure');
    assert.equal(await page.locator('.toast.error').count(), 0);
    await cancel();
  });

  await check('P85 server password rejection stays under the password, not in a bottom box or toast', async () => {
    await newUser();
    await username().fill('valid-user');
    await password().fill('Strong-Fixture-123!');
    await page.evaluate(() => { window.rc18Validation.failPassword = true; });
    await submitUser().click();
    await page.waitForFunction(() => document.querySelector('.settings-rc17-user-dialog input[type="password"]')?.getAttribute('aria-invalid') === 'true');
    assert.equal(await password().evaluate((input) => input === document.activeElement), true);
    assert.equal(await page.locator('.settings-rc17-inline-error').isVisible(), false);
    assert.equal(await page.locator('.toast.error').count(), 0);
    assert.equal(await page.locator('.password-checklist').isVisible(), false);
    await password().fill('weak');
    assert.equal(await password().getAttribute('aria-invalid'), 'true');
    assert.equal(await page.locator('.password-checklist').isVisible(), false);
    assert.equal(await password().locator('..').locator('.field-error').isVisible(), true);
    await page.evaluate(() => { window.rc18Validation.failPassword = false; });
    await cancel();
  });

  await check('P86 Browse disables other owners with their names and immediately validates the new row', async () => {
    await newUser();
    await page.locator('.sources-editor > button').click();
    const owned = page.locator('.picker-dialog tr[data-path="pippo"]');
    assert.equal(await owned.getAttribute('aria-disabled'), 'true');
    assert.equal(await owned.getAttribute('title'), 'Already used by pippo. Folders of different users must not overlap.');
    assert.equal(await owned.locator('.picker-owner').innerText(), 'pippo');
    assert.equal(await owned.getByRole('button').getAttribute('aria-label'), 'Open Folder · pippo');
    await page.evaluate(() => { window.rc18Validation.failSource = true; });
    await page.locator('.picker-dialog tr[data-path="free"]').click();
    await page.locator('.picker-dialog .actions .primary').click();
    await page.locator('.picker-dialog').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.querySelector('.sources-editor .field-error')?.hidden === false);
    assert.equal((await page.locator('.sources-editor .field-error').innerText()).trim(), 'Overlaps /data/pippo (pippo)');
    assert.equal(await page.locator('.sources-editor .field-error svg.warning-icon').count(), 1);
    assert.equal(await page.locator('.settings-rc17-inline-error').isVisible(), false);
    assert.equal(await page.evaluate(() => window.rc18Validation.requests.some((r) => r.path === '/api/admin/sources/validate')), true);
    await page.evaluate(() => { window.rc18Validation.failSource = false; });
    await cancel();
  });

  await check('P86 editing a user does not disable that user’s own source folder', async () => {
    await page.evaluate(() => window.rc18Validation.renderUsers());
    await page.locator('tbody tr').filter({ has: page.locator('strong', { hasText: /^pippo$/ }) })
      .locator('.settings-rc17-row-actions > button').first().click();
    await page.locator('.sources-editor > button').click();
    assert.equal(await page.locator('.picker-dialog tr[data-path="pippo"]').getAttribute('aria-disabled'), null);
    await page.locator('.picker-dialog .actions').getByRole('button', { name: 'Cancel', exact: true }).click();
    await cancel();
  });

  await check('B72 Current Database refreshes on reset and orphan completion without replacing the active form', async () => {
    await page.evaluate(async () => {
      const fixture = window.rc18Validation;
      fixture.handle = await fixture.admin.database(fixture.main, fixture.state);
      fixture.databaseForm = fixture.main.querySelector('#database-switch .rc17-db-form');
    });
    await page.getByRole('tab', { name: 'Switch Database', exact: true }).click();
    await page.locator('#database-switch input[value="mariadb"]').check();
    for (const [kind, total] of [['reset_analysis', 74], ['remove_orphan_analysis', 20]]) {
      await page.evaluate(([kind, total]) => {
        const fixture = window.rc18Validation;
        fixture.databaseInventory.files = { total, inside_sources: 0, outside_sources: total };
        window.dispatchEvent(new CustomEvent('po:job-completed', { detail: { job: { kind, status: 'completed' } } }));
      }, [kind, total]);
      await page.waitForFunction((total) => document.querySelector('.current-database-inventory tbody tr td:nth-child(2)')?.textContent === String(total), total);
      assert.equal(await page.locator('#database-switch').isVisible(), true);
      assert.equal(await page.locator('#database-switch input[value="mariadb"]').isChecked(), true);
      assert.equal(await page.evaluate(() => window.rc18Validation.databaseForm === document.querySelector('#database-switch .rc17-db-form')), true);
    }
  });

  await check('P107 Decision label, concise help and consistent New Value input widths', async () => {
    await page.evaluate(() => window.rc18Validation.renderReview());
    const decision = page.getByLabel('Decision', { exact: true });
    assert.equal(await decision.evaluate((input) => input.tagName), 'SELECT');
    assert.equal(await page.getByLabel('Proposal', { exact: true }).count(), 0);
    assert.equal(await page.getByText('The date above is used only to organize the file; the file is not changed.', { exact: true }).count(), 1);
    assert.equal(await page.getByText('To write a date into the file, fill a Missing field below and press Preview Writing.', { exact: true }).count(), 1);
    const widths = await page.locator('.metadata-new-value').evaluateAll((inputs) => inputs.map((input) => input.getBoundingClientRect().width));
    assert.equal(widths.length, 3);
    assert.ok(widths.every((width) => Math.abs(width - widths[0]) < 1));
    assert.equal(await page.locator('.review-actions > button.secondary').count(), 1);
    assert.equal(await page.locator('.review-more > summary.secondary').count(), 1);
  });

  await check('P107 both Use Proposal actions do the same organizing-only action without needless confirmation', async () => {
    const top = page.locator('.review-proposal button');
    const row = page.locator('tbody button').first();
    await top.click();
    assert.equal(await page.locator('.organizing-date').inputValue(), '2020-01-02 03:04:05');
    assert.equal(await page.locator('.metadata-new-value').first().inputValue(), '');
    assert.equal(await page.locator('.modal-overlay').count(), 0);
    await page.locator('.organizing-date').fill('');
    await page.locator('.organizing-date').blur();
    await row.click();
    assert.equal(await page.locator('.organizing-date').inputValue(), '2020-01-02 03:04:05');
    assert.equal(await page.locator('.metadata-new-value').first().inputValue(), '');
    assert.equal(await page.locator('.modal-overlay').count(), 0);
    assert.equal(await row.evaluate((button) => button.classList.contains('secondary')), true);
  });

  await check('P107 cancel preserves date edits; confirm clears only unsaved date edits for either proposal action', async () => {
    for (const selector of ['.review-proposal button', 'tbody button']) {
      await page.locator('.metadata-new-value').nth(0).fill('2001-02-03 04:05:06');
      await page.locator('.metadata-new-value').nth(1).fill('2002-03-04 05:06:07');
      await page.locator('.metadata-new-value').nth(2).fill('Keep this title');
      await page.locator(selector).first().click();
      await page.locator('.modal-overlay').waitFor();
      await cancel();
      assert.equal(await page.locator('.metadata-new-value').nth(0).inputValue(), '2001-02-03 04:05:06');
      assert.equal(await page.locator('.metadata-new-value').nth(1).inputValue(), '2002-03-04 05:06:07');
      await page.locator(selector).first().click();
      await page.locator('.modal > .actions .primary').click();
      await page.locator('.modal-overlay').waitFor({ state: 'detached' });
      assert.equal(await page.locator('.metadata-new-value').nth(0).inputValue(), '');
      assert.equal(await page.locator('.metadata-new-value').nth(1).inputValue(), '');
      assert.equal(await page.locator('.metadata-new-value').nth(2).inputValue(), 'Keep this title');
    }
  });

  await check('P102 metadata errors use the same blur timing, calendar validation and server field focus', async () => {
    const taken = page.locator('.metadata-new-value').nth(0);
    await taken.fill('2021-02-29 03:04:05');
    assert.equal(await taken.getAttribute('aria-invalid'), null);
    await taken.blur();
    assert.equal(await taken.getAttribute('aria-invalid'), 'true');
    await taken.fill('2020:02:29 03:04:05');
    assert.equal(await taken.getAttribute('aria-invalid'), null);
    await taken.blur();
    assert.equal(await taken.getAttribute('aria-invalid'), null);
    await page.locator('.metadata-new-value').nth(1).fill('2020-01-02');
    await page.evaluate(() => { window.rc18Validation.rejectReviewField = 'create_date'; });
    await page.getByRole('button', { name: 'Save and Next', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.metadata-new-value')[1]?.getAttribute('aria-invalid') === 'true');
    assert.equal(await page.locator('.metadata-new-value').nth(1).evaluate((input) => input === document.activeElement), true);
    assert.equal(await page.locator('.toast.error').count(), 0);
    await page.locator('.metadata-new-value').nth(1).fill('');
    await taken.fill('');
    await page.evaluate(() => { window.rc18Validation.rejectReviewField = null; });
  });

  await check('P83 secondary List, breadcrumb and Escape return to the same list', async () => {
    assert.equal(await page.locator('.detail-header .secondary').innerText(), 'List');
    assert.match(await page.locator('.detail-header').innerText(), /› 00110001.jpg/);
    await page.keyboard.press('Escape');
    assert.ok(page.url().endsWith('#/metadata/review'));
    await page.evaluate(() => { window.rc18Validation.handle?.destroy(); window.rc18Validation.handle = null; });
  });

  await check('P102 login validation focuses the first field; wrong password clears and focuses its own field', async () => {
    await page.evaluate(() => window.rc18Validation.renderLogin());
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    assert.equal(await page.locator('input[autocomplete="username"]').evaluate((input) => input === document.activeElement), true);
    await page.locator('input[autocomplete="username"]').fill('fixture-user');
    await page.locator('input[autocomplete="current-password"]').fill('wrong-password');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('input[type="password"]')?.value === '');
    assert.equal(await page.locator('input[type="password"]').getAttribute('aria-invalid'), 'true');
    assert.equal(await page.locator('input[type="password"]').evaluate((input) => input === document.activeElement), true);
    assert.equal(await page.locator('.toast.error').count(), 0);
    await page.locator('input[type="password"]').fill('retry-password');
    await page.locator('input[type="password"]').blur();
    assert.equal(await page.locator('input[type="password"]').getAttribute('aria-invalid'), 'true');
    assert.ok(await page.locator('input[type="password"]').getAttribute('aria-describedby'));
  });

  await check('B68 last explicit login theme is immediate and included in login, then kept on logout', async () => {
    const before = await page.locator('html').getAttribute('data-theme');
    await page.locator('.theme-toggle').click();
    const chosen = before === 'dark' ? 'light' : 'dark';
    assert.equal(await page.locator('html').getAttribute('data-theme'), chosen);
    assert.equal(await page.evaluate(() => window.rc18Validation.theme.loginThemePreference()), chosen);
    await page.evaluate(() => { window.rc18Validation.rejectLogin = false; });
    await page.locator('input[type="password"]').fill('fixture-password');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.waitForFunction(() => location.hash === '#/home');
    assert.equal(await page.locator('input[type="password"]').getAttribute('aria-invalid'), null);
    assert.equal(await page.locator('html').getAttribute('data-theme'), chosen);
    assert.equal(await page.evaluate(() => window.rc18Validation.requests.filter((r) => r.path === '/api/login').at(-1).body.theme), chosen);
    assert.equal(await page.evaluate(() => window.rc18Validation.theme.loginThemePreference()), undefined);
    await page.evaluate(() => window.rc18Validation.renderLogin());
    assert.equal(await page.locator('html').getAttribute('data-theme'), chosen);
  });

  await check('B68 without a new explicit prelogin choice another user keeps their stored preference', async () => {
    const stored = await page.locator('html').getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    await page.evaluate((stored) => {
      window.rc18Validation.accountTheme = stored;
      window.rc18Validation.loginTheme = undefined;
    }, stored);
    await page.locator('input[autocomplete="username"]').fill('another-fixture-user');
    await page.locator('input[type="password"]').fill('fixture-password');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.waitForFunction(() => location.hash === '#/home');
    assert.equal(await page.locator('html').getAttribute('data-theme'), stored);
    assert.equal(await page.evaluate(() => 'theme' in window.rc18Validation.requests.filter((r) => r.path === '/api/login').at(-1).body), false);
  });

  await check('P99/P98 theme icon hit area, contrast, light cards and unchanged dark palette', async () => {
    const values = await page.evaluate(() => {
      const { theme, dom, main } = window.rc18Validation;
      const result = {};
      const rgb = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number);
      const contrast = (one, two) => {
        const luminance = (color) => rgb(color).map((value) => value / 255).map((value) =>
          value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
          .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const [a, b] = [luminance(one), luminance(two)].sort((a, b) => b - a);
        return (a + 0.05) / (b + 0.05);
      };
      for (const name of ['light', 'dark']) {
        theme.setThemeUser({ id: 'contrast-fixture', theme: name });
        dom.mount(main, dom.h('header', { class: 'topbar' }, theme.themeToggle()), dom.h('div', { class: 'card' }, dom.h('span', { class: 'muted' }, 'Fixture')));
        const control = main.querySelector('button'), header = main.querySelector('header'), muted = main.querySelector('.muted');
        const style = getComputedStyle(control), rect = control.getBoundingClientRect();
        const card = getComputedStyle(main.querySelector('.card'));
        result[name] = { iconContrast: contrast(style.color, getComputedStyle(header).backgroundColor),
          mutedContrast: contrast(getComputedStyle(muted).color, card.backgroundColor),
          pageMutedContrast: contrast(getComputedStyle(muted).color, getComputedStyle(document.body).backgroundColor),
          width: rect.width, height: rect.height, background: style.backgroundColor, card: card.backgroundColor,
          page: getComputedStyle(document.body).backgroundColor, tooltip: control.title, svg: !!control.querySelector('svg.nav-icon') };
      }
      return result;
    });
    for (const [name, value] of Object.entries(values)) {
      assert.ok(value.iconContrast >= 3, name);
      assert.ok(value.mutedContrast >= 4.5, name);
      assert.ok(value.pageMutedContrast >= 4.5, name);
      assert.ok(value.width >= 32 && value.height >= 32, name);
      assert.equal(value.background, 'rgba(0, 0, 0, 0)');
      assert.ok(value.svg);
      assert.equal(value.tooltip, name === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    }
    assert.equal(values.light.page, 'rgb(233, 237, 241)');
    assert.equal(values.light.card, 'rgb(255, 255, 255)');
    assert.equal(values.dark.page, 'rgb(13, 17, 23)');
    await page.evaluate((theme) => window.rc18Validation.theme.setThemeUser({ id: 'fixture', theme }), theme);
  });

  await check('P94 helper classifies buttons and only the final destructive confirmation is solid', async () => {
    await page.evaluate(() => {
      const { dom, main } = window.rc18Validation;
      dom.mount(main, dom.button('common.cancel', () => {}), dom.h('button', { class: 'btn icon-button' }, '⋯'));
      dom.modal({ titleKey: 'common.confirm', body: dom.h('p', {}, 'Fixture'), danger: true, requireCheckKey: 'common.confirm' });
    });
    assert.equal(await page.locator('.modal > .actions .danger.solid').count(), 1);
    assert.equal(await page.locator('.modal > .actions .danger.solid').isDisabled(), true);
    assert.ok(await page.locator('.modal > .actions .danger.solid').getAttribute('title'));
    assert.ok(await page.locator('.modal > .actions .danger.solid').getAttribute('aria-description'));
    assert.equal(await page.locator('button:not(.primary):not(.secondary):not(.danger):not(.icon)').count(), 0);
    await cancel();
  });

  await check('P102 filled toasts have icon, title, close, ARIA and a maximum of three with oldest removed', async () => {
    await page.clock.install();
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => {
      const { dom } = window.rc18Validation;
      dom.toast('Oldest', 'warn'); dom.toast('Failure', 'error'); dom.toast('Information', 'info'); dom.toast('Saved', 'ok');
    });
    assert.equal(await page.locator('.toast').count(), 3);
    assert.equal(await page.getByText('Oldest', { exact: true }).count(), 0);
    assert.equal(await page.locator('.toast.error').getAttribute('aria-live'), 'assertive');
    assert.equal(await page.locator('.toast.ok').getAttribute('aria-live'), 'polite');
    assert.equal(await page.locator('.toast.ok .toast-title').innerText(), 'Success');
    assert.equal(await page.locator('.toast .toast-icon').count(), 3);
    assert.equal(await page.locator('.toast .toast-close').count(), 3);
    assert.equal(await page.locator('.toast .toast-progress').count(), 2);
    assert.notEqual(await page.locator('.toast.ok').evaluate((node) => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    const position = await page.locator('.toasts').boundingBox();
    const viewport = await page.viewportSize();
    assert.ok(position.x >= 0 && position.x + position.width <= viewport.width);
    assert.ok(Math.abs(position.x + position.width - viewport.width + 15) <= 1);
    if (viewport.width >= 900) assert.ok(position.x > viewport.width / 2);
  });

  await check('P102 success timer lasts seven seconds and pauses on hover; errors and warnings stay until closed', async () => {
    await page.locator('.toast.ok').hover();
    assert.equal(await page.locator('.toast.ok .toast-progress').evaluate((node) => getComputedStyle(node).animationPlayState), 'paused');
    await page.clock.runFor(10000);
    assert.equal(await page.locator('.toast.ok').count(), 1);
    await page.mouse.move(0, 0);
    await page.clock.runFor(6900);
    assert.equal(await page.locator('.toast.ok').count(), 1);
    await page.clock.runFor(101);
    assert.equal(await page.locator('.toast.ok').count(), 0);
    assert.equal(await page.locator('.toast.error').count(), 1);
    await page.evaluate(() => window.rc18Validation.dom.toast('Warning fixture', 'warn'));
    const warning = await page.locator('.toast.warn .warning-icon').evaluate(node => ({
      foreground:getComputedStyle(node).color, background:getComputedStyle(node.closest('.toast')).backgroundColor,
      width:node.getBoundingClientRect().width, hidden:node.getAttribute('aria-hidden'),
    }));
    assert.ok(contrast(warning.foreground, warning.background) >= 3, warning);
    assert.equal(warning.width, 16);
    assert.equal(warning.hidden, 'true');
    await page.clock.runFor(20000);
    assert.equal(await page.locator('.toast.warn').count(), 1);
    await page.locator('.toast.error .toast-close').click();
    assert.equal(await page.locator('.toast.error').count(), 0);
  });

  await check('P102 success timer pauses on keyboard focus and reduced motion removes its animation', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => window.rc18Validation.dom.toast('Keyboard fixture', 'ok'));
    await page.locator('.toast.ok .toast-close').focus();
    await page.clock.runFor(10000);
    assert.equal(await page.locator('.toast.ok').count(), 1);
    assert.equal(await page.locator('.toast.ok').evaluate((node) => getComputedStyle(node).animationName), 'none');
    await page.locator('main > button').first().focus();
    await page.clock.runFor(7001);
    assert.equal(await page.locator('.toast.ok').count(), 0);
    await page.locator('.toast.warn .toast-close').click();
  });

  await check('P102/P107 all ten locales resolve new user-facing messages without placeholders', async () => {
    for (const code of ['en', 'it', 'es', 'fr', 'de', 'pt-BR', 'zh-Hans', 'ja', 'ru', 'ar']) {
      const texts = await page.evaluate(async (code) => {
        const { i18n } = window.rc18Validation;
        await i18n.setLanguage(code);
        return ['validation.required', 'validation.invalid', 'validation.pending', 'toast.ok', 'toast.info', 'toast.warn', 'toast.error',
          'admin.password_check.title', 'admin.password_check.met', 'admin.password_check.unmet',
          'common.copy', 'admin.password_generated', 'admin.password_copied', 'admin.password_copy_manual',
          'admin.username_spaces', 'admin.username_character', 'admin.username_short', 'admin.username_long',
          'picker.show_files', 'picker.modified', 'picker.used_by', 'picker.up', 'picker.at_root', 'picker.selected_current',
          'picker.data_root', 'picker.blocked_same', 'picker.blocked_inside', 'picker.blocked_contains',
          'report.verify_scope_all', 'report.verify_scope_user', 'report.verify_no_sources', 'report.no_metadata_undo',
          'review.list', 'review.back_to_list', 'review.decision_label', 'review.organizing_help', 'review.writing_help',
          'review.clear_unsaved_title', 'review.clear_unsaved'].map((key) => i18n.t(key, { character: '!', path: '/data/pippo', owner: 'pippo' })).concat(
          i18n.t('validation.confirm_token', { token: 'RESET' }), i18n.t('admin.source_overlap', { path: '/data/pippo', owner: 'pippo' }));
      }, code);
      assert.ok(texts.every((text) => text && !/\{\w+\}|^…$/.test(text)), code);
      assert.ok(texts.at(-2).includes('RESET'), code);
      assert.ok(texts.at(-1).includes('/data/pippo') && texts.at(-1).includes('pippo'), code);
    }
  });
  await page.evaluate(() => { window.rc18Validation.handle?.destroy(); window.rc18Validation.components.stopPolling(); });
  return { checks: checks.length, passed: checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
  const runtime = resolve('.rc18-validation-runtime-' + process.pid);
  await mkdir(runtime, { recursive: true });
  process.env.TMPDIR = runtime;
  const mime = { '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css',
    '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
  const server = createServer(async (req, res) => {
    const path = resolve(root, '.' + new URL(req.url, 'http://localhost').pathname);
    if (!path.startsWith(root + sep)) { res.writeHead(403); res.end(); return; }
    try { res.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream'); res.end(await readFile(path)); }
    catch { res.writeHead(404); res.end(); }
  });
  let browser;
  try {
    assert.ok(process.env.PLAYWRIGHT_ENTRY, 'Set PLAYWRIGHT_ENTRY to the existing Playwright index.mjs');
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true });
    const base = 'http://127.0.0.1:' + server.address().port;
    let scenarios = 0;
    for (const theme of ['light', 'dark']) for (const width of [1280, 400]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: theme });
      try {
        const result = await runRc18ValidationRegressions(await context.newPage(), base, theme);
        scenarios += result.checks;
        console.log(JSON.stringify({ theme, width, ...result }));
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({ validation_dom_scenarios: scenarios }));
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(runtime, { recursive: true, force: true });
  }
}
