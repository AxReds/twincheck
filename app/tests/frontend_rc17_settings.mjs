// Synthetic DOM regressions. Run: PLAYWRIGHT_ENTRY=<installed index.mjs> node app/tests/frontend_rc17_settings.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, rm, symlink } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function runRc17SettingsRegressions(page, base) {
  const checks = [];
  const initialViewport = page.viewportSize();
  const check = async (name, fn) => { await fn(); checks.push(name); };
  await page.route(base + '/tests/rc17-settings-fixture', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html lang="en"><link rel="stylesheet" href="../frontend/static/css/app.css"><body><main class="content"></main></body></html>',
  }));
  await page.goto(base + '/tests/rc17-settings-fixture');
  await page.evaluate(async () => {
    const admin = await import('../frontend/static/js/views/admin.js');
    const dom = await import('../frontend/static/js/dom.js');
    const { excludedNames } = await import('../frontend/static/js/exclusions.js');
    const { t, setLanguage } = await import('../frontend/static/js/i18n.js');
    const data = { users: Array.from({ length: 14 }, (_, index) => ({
      id: 'user-' + index, username: index ? 'synthetic-' + index : 'pippo',
      role: 'user', fixed: false, active: true, groups: [],
      sources: index ? [] : [{ path: 'pippo', dest: '', label: '' }],
    })), groups: [] };
    const builtin = { id: 'builtin', username: 'admin', role: 'admin', fixed: true, active: true, groups: [], sources: [] };
    data.users.push(builtin);
    const harness = window.rc17Settings = {
      data, state: { user: builtin, perms: { manage_users: true, security_settings: true } },
      requests: [], failSource: false, t, setLanguage,
      defaults: ['.*', '@eaDir', '#recycle', '$RECYCLE.BIN', 'lost+found', 'Thumbs.db', 'desktop.ini'],
      async render(kind = 'users', query = '') {
        history.replaceState(null, '', '#/admin/' + kind + query);
        await admin[kind](document.querySelector('main'), this.state);
      },
      exclusions(patterns = null) {
        history.replaceState(null, '', '#/admin/settings');
        this.editor = excludedNames({ exclude: patterns || [...this.defaults, 'Custom1', 'Custom2', 'Custom3', 'Custom4', 'Custom5'] }, this.defaults);
        dom.mount(document.querySelector('main'), this.editor.el);
      },
    };
    const fallback = window.fetch.bind(window);
    window.fetch = async (url, opts = {}) => {
      const path = String(url).split('?')[0];
      const method = opts.method || 'GET';
      const body = opts.body ? JSON.parse(opts.body) : null;
      harness.requests.push({ url: String(url), method, body });
      const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
      if (path.startsWith('/api/locales/')) return fallback('../frontend/locales/' + path.split('/').at(-1) + '.json');
      if (path === '/api/admin/users' && method === 'GET') return response(data);
      if (path === '/api/admin/users/available') return response({
        available: !data.users.some((user) => user.username.toLowerCase() ===
          new URL(String(url), location.href).searchParams.get('username').toLowerCase()),
      });
      if (path === '/api/admin/sources/validate') return harness.failSource
        ? response({ error: 'source_overlap_other_user', params: { path: '/data/another-source', owner: 'another user' } }, 400)
        : response({ sources: body.sources });
      if (path === '/api/admin/users' && method === 'POST') {
        const user = { ...body, id: 'created-user', active: true, fixed: false };
        data.users.push(user);
        return response({ id: user.id }, 201);
      }
      if (/^\/api\/admin\/users\/[^/]+$/.test(path) && method === 'PATCH') {
        if (harness.failSource) return response({ error: 'source_overlap_other_user' }, 400);
        Object.assign(data.users.find((u) => u.id === path.split('/').at(-1)), body);
        return response({ ok: true });
      }
      if (path === '/api/admin/groups' && method === 'POST') {
        const group = { id: 'created-group', name: body.name, active: true };
        data.groups.push(group); return response({ id: group.id }, 201);
      }
      if (/^\/api\/admin\/groups\/[^/]+$/.test(path) && method === 'PATCH') {
        const id = path.split('/').at(-1);
        Object.assign(data.groups.find((g) => g.id === id), body);
        if (body.members) for (const user of data.users) user.groups = body.members.includes(user.id) ? [id] : [];
        return response({ ok: true });
      }
      if (path === '/api/picker') {
        const query = new URL(String(url), location.href).searchParams;
        const folder = query.get('path') || '';
        return response({ root: '/data', path: folder, total: folder ? 0 : 1, entries: folder ? [] :
          [{ name: 'source', path: 'source', directory: true, selectable: true }] });
      }
      if (path === '/api/picker/validate') return response({ path: body.path, absolute_path: '/data/' + body.path });
      if (path === '/api/admin/settings/exclusions/test') {
        if (harness.delayExclusion) {
          harness.delayExclusion = false;
          await new Promise((resolve) => { harness.completeExclusion = resolve; });
        }
        const code = body.exclude.some((pattern) => !pattern.trim()) ? 'exclusion_empty' :
          new Set(body.exclude).size !== body.exclude.length ? 'exclusion_duplicate' :
          body.exclude.includes('*') ? 'exclusion_all' : body.exclude.includes('[abc') ? 'exclusion_invalid' : null;
        if (code) return response({ error: code }, 400);
        return response({ matches: body.exclude.filter((pattern) => pattern === body.name) });
      }
      return fallback(url, opts);
    };
    await setLanguage('en');
    await harness.render();
  });
  const render = (kind = 'users', query = '') => page.evaluate(([kind, query]) => window.rc17Settings.render(kind, query), [kind, query]);
  const cancel = async () => { await page.locator('.modal > .actions').getByRole('button', { name: 'Cancel', exact: true }).click(); };
  const fixed = () => page.locator('main tbody tr').filter({ has: page.locator('strong', { hasText: /^admin$/ }) });
  const pippo = () => page.locator('main tbody tr').filter({ has: page.locator('strong', { hasText: /^pippo$/ }) });
  const edit = async (row) => { await row.locator('.settings-rc17-row-actions > button').first().click(); };

  await check('P35: fixed action slots, built-in protection, title and navigation', async () => {
    assert.equal(await page.locator('.settings-rc17-row-actions').count(), 15);
    assert.equal(await fixed().locator('.settings-rc17-row-actions > button').count(), 3);
    assert.match(await fixed().innerText(), /Built-in[\s\S]*Active/);
    const remove = fixed().locator('.settings-rc17-row-actions > button').nth(1);
    assert.equal(await remove.isDisabled(), true);
    assert.equal(await remove.getAttribute('title'), 'The built-in admin cannot be removed');
    assert.match(await remove.getAttribute('aria-label'), /The built-in admin cannot be removed/);
    assert.equal(await page.locator('main .back-link').count(), 0);
    const heading = await page.locator('.page-heading').boundingBox();
    const create = await page.getByRole('button', { name: 'New User', exact: true }).boundingBox();
    assert.ok(create.x > heading.x + heading.width / 2);
    assert.equal(await fixed().locator('td').first().evaluate((node) => getComputedStyle(node).verticalAlign), 'middle');
  });

  await check('P35: last-row menu is portaled, upward, bounded and accessible', async () => {
    await page.setViewportSize({ width: 1000, height: 480 });
    const trigger = fixed().locator('.settings-rc17-menu-trigger');
    await trigger.scrollIntoViewIfNeeded();
    await trigger.click();
    const menu = page.locator('.settings-rc17-row-menu');
    assert.equal(await menu.evaluate((node) => node.parentElement === document.body), true);
    assert.equal(await menu.evaluate((node) => node.classList.contains('settings-rc17-upward')), true);
    assert.equal(await menu.evaluate((node) => {
      const rect = node.getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
    }), true);
    const deactivate = menu.getByRole('menuitem', { name: /Deactivate/ });
    assert.equal(await deactivate.isDisabled(), true);
    assert.equal(await deactivate.getAttribute('title'), 'The built-in admin cannot be deactivated');
    assert.equal(await menu.locator('.settings-rc17-disabled-reason').innerText(), 'The built-in admin cannot be deactivated');
    assert.equal(await menu.getByRole('menuitem', { name: 'Reset Password', exact: true }).isEnabled(), true);
    await page.keyboard.press('Escape');
    assert.equal(await menu.count(), 0);
    assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
    await trigger.press('ArrowDown');
    await page.locator('main h1').click();
    assert.equal(await menu.count(), 0);
    await page.setViewportSize(initialViewport);
  });

  await check('P35: immediate selects, Enter search, conditional Clear and URL restoration', async () => {
    const clear = page.getByRole('button', { name: 'Clear Filters', exact: true });
    assert.equal(await page.locator('.filter-apply').count(), 0);
    assert.equal(await clear.isVisible(), false);
    const search = page.locator('.filters input[type="search"]');
    await search.fill('pippo');
    assert.equal(await page.locator('main tbody tr').count(), 15);
    await page.locator('.filters select').last().selectOption('1');
    assert.equal(await page.locator('main tbody tr').count(), 15);
    assert.ok(!page.url().includes('search='));
    await search.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 1);
    assert.ok(page.url().includes('search=pippo') && page.url().includes('active=1'));
    await render('users', '?search=pippo&active=1');
    assert.equal(await page.locator('main tbody tr').count(), 1);
    await page.getByRole('button', { name: 'Clear Filters', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 15);
    assert.equal(await clear.isVisible(), false);
    assert.ok(!page.url().split('#')[1].includes('?'));
  });

  await check('P34/P36: Edit User has locked username, inline source errors and an empty Groups link', async () => {
    await edit(pippo());
    assert.equal(await page.locator('.modal h2').innerText(), 'Edit User · pippo');
    const username = page.locator('.settings-rc17-user-dialog input').first();
    assert.equal(await username.evaluate((node) => node.readOnly), true);
    assert.equal(await username.getAttribute('aria-description'), 'The username cannot be changed');
    assert.ok((await page.locator('.modal-body').innerText()).includes('No groups yet'));
    assert.equal(await page.locator('.modal a[href="#/admin/groups"]').count(), 1);
    assert.equal(await page.locator('.sources-editor > button').count(), 1);
    assert.equal(await page.locator('.sources-editor > button').innerText(), 'Add Source Folder');
    await page.evaluate(() => { window.rc17Settings.failSource = true; });
    const before = await page.locator('.toast.error').count();
    await page.locator('.modal > .actions').getByRole('button', { name: 'Save', exact: true }).click();
    await page.locator('.settings-rc17-user-dialog .sources-editor .field-error').waitFor({ state: 'visible' });
    assert.match(await page.locator('.settings-rc17-user-dialog .sources-editor .field-error').innerText(), /another user/);
    assert.equal(await page.locator('.settings-rc17-user-dialog .settings-rc17-inline-error').isVisible(), false);
    assert.equal(await page.locator('.modal-overlay').count(), 1);
    assert.equal(await page.locator('.toast.error').count(), before);
    await page.evaluate(() => { window.rc17Settings.failSource = false; });
    await cancel();
    await edit(fixed());
    assert.equal(await page.locator('.settings-rc17-user-dialog input').first().getAttribute('title'), 'The built-in admin username cannot be changed');
    const role = page.locator('.settings-rc17-user-dialog select');
    assert.equal(await role.isDisabled(), true);
    assert.ok(await role.getAttribute('aria-description'));
    await cancel();
    assert.equal(await pippo().locator('.source-path').getAttribute('title'), '/data/pippo');
    assert.ok((await pippo().innerText()).includes('Same as source'));
  });

  await check('P34/P44: one contextual source picker and same New/Edit User dialog', async () => {
    await page.getByRole('button', { name: 'New User', exact: true }).click();
    assert.equal(await page.locator('.settings-rc17-user-dialog').count(), 1);
    assert.equal(await page.locator('.settings-rc17-user-dialog input').first().evaluate((node) => node.readOnly), false);
    await page.locator('.settings-rc17-user-dialog input').first().fill('new-synthetic');
    await page.locator('.sources-editor > button').click();
    assert.equal(await page.locator('.picker-dialog h2').innerText(), 'Select Source Folder');
    assert.ok((await page.locator('.picker-dialog').innerText()).includes('inside /data'));
    await page.locator('.picker-dialog tbody tr').first().click();
    const choose = page.locator('.picker-dialog').getByRole('button', { name: 'Choose This Folder', exact: true });
    await page.waitForFunction(() => document.querySelector('.picker-dialog .actions .primary')?.disabled === false);
    await choose.click();
    await page.locator('.picker-dialog').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.sources-editor tbody tr').count(), 1);
    await page.locator('.modal > .actions').getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('.modal-overlay').waitFor({ state: 'detached' });
    const request = await page.evaluate(() => window.rc17Settings.requests.findLast((request) =>
      request.url === '/api/admin/users' && request.method === 'POST'));
    assert.equal(request.body.username, 'new-synthetic');
    assert.equal(request.body.sources[0].path, 'source');
    await render('users', '?edit=user-0');
    assert.equal(await page.locator('.modal h2').innerText(), 'Edit User · pippo');
    assert.ok(!page.url().includes('edit='));
    await page.locator('.modal a[href="#/admin/groups"]').click();
    await page.locator('.modal-overlay').waitFor({ state: 'detached' });
  });

  await check('P35: administrator restrictions keep all action slots visible with reasons', async () => {
    await page.evaluate(async () => {
      const fixture = window.rc17Settings;
      fixture.state.user = { id: 'manager', role: 'administrator' };
      await fixture.render();
    });
    const buttons = fixed().locator('.settings-rc17-row-actions > button');
    assert.equal(await buttons.count(), 3);
    assert.equal(await buttons.first().isDisabled(), true);
    assert.equal(await buttons.first().getAttribute('title'), 'Only the built-in admin can manage administrators');
    await buttons.last().click();
    const reset = page.locator('.settings-rc17-row-menu [role="menuitem"]').first();
    assert.equal(await reset.isDisabled(), true);
    assert.ok(await reset.getAttribute('aria-description'));
    await page.keyboard.press('Escape');
    await page.evaluate(async () => {
      const fixture = window.rc17Settings;
      fixture.state.user = fixture.data.users.find((user) => user.fixed);
      await fixture.render();
    });
  });

  await check('P55: empty Groups, distinct icon, New/Edit dialogs and row menu', async () => {
    await render('groups');
    assert.equal(await page.locator('main .filters').count(), 0);
    assert.match(await page.locator('.empty-state').innerText(), /No groups yet\. Groups let you manage several users together/);
    const usersIcon = await page.locator('.subnav a[href="#/admin/users"] svg').innerHTML();
    const groupsIcon = await page.locator('.subnav a[href="#/admin/groups"] svg').innerHTML();
    assert.notEqual(groupsIcon, usersIcon);
    await page.locator('.settings-rc17-heading-actions').getByRole('button', { name: 'New Group', exact: true }).click();
    await page.locator('.settings-rc17-group-dialog input[type="text"]').fill('Synthetic Group');
    await page.locator('.settings-rc17-group-dialog input[type="checkbox"]').first().check();
    await page.locator('.modal > .actions').getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('.modal-overlay').waitFor({ state: 'detached' });
    await page.locator('main .settings-rc17-menu-trigger').waitFor();
    assert.equal(await page.locator('main .filter-apply').count(), 0);
    assert.equal(await page.locator('.settings-rc17-row-actions > button').count(), 3);
    assert.match(await page.locator('main tbody').innerText(), /pippo/);
    await page.locator('main .settings-rc17-menu-trigger').click();
    await page.getByRole('menuitem', { name: 'Deactivate', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('main tbody')?.textContent.includes('Inactive'));
    await page.locator('main .settings-rc17-menu-trigger').click();
    assert.equal(await page.getByRole('menuitem', { name: 'Activate', exact: true }).count(), 1);
    await page.keyboard.press('Escape');
    await edit(page.locator('main tbody tr'));
    assert.equal(await page.locator('.modal h2').innerText(), 'Edit Group');
    assert.equal(await page.locator('.settings-rc17-group-dialog input[type="text"]').inputValue(), 'Synthetic Group');
    await page.locator('.settings-rc17-group-dialog input[type="text"]').fill('Renamed Group');
    await page.locator('.modal > .actions').getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('main tbody')?.textContent.includes('Renamed Group'));
  });

  await check('P54: compact scroll list, count, search, muted descriptions and spaced icons', async () => {
    await page.evaluate(() => window.rc17Settings.exclusions());
    assert.equal(await page.locator('.exclusions-list tbody tr').count(), 12);
    assert.equal(await page.locator('.exclusions-list .badge').count(), 7);
    assert.equal(await page.locator('.settings-rc17-exclusions-toolbar [role="status"]').innerText(), '12 names');
    assert.equal(await page.locator('.settings-rc17-exclusions-scroll').evaluate((node) => node.scrollHeight > node.clientHeight), true);
    if (initialViewport.width > 640) assert.ok((await page.locator('.exclusions-list tbody tr').first().boundingBox()).height <= 45);
    else assert.equal(await page.locator('.exclusions-list tbody tr').first().evaluate(row =>
      getComputedStyle(row).display === 'block' && [...row.children].every(cell => cell.dataset.label?.trim())), true);
    assert.equal(await page.locator('.settings-rc17-exclusion-actions .danger-outline').first().evaluate((node) =>
      getComputedStyle(node).borderStyle === 'none' && getComputedStyle(node).color !== getComputedStyle(document.documentElement).getPropertyValue('--crit').trim()), true);
    await page.locator('.settings-rc17-exclusions-toolbar input').fill('Custom3');
    assert.equal(await page.locator('.exclusions-list tbody tr').count(), 1);
    assert.equal(await page.locator('.exclusions-list tbody code').innerText(), 'Custom3');
    assert.equal(await page.locator('.settings-rc17-exclusions-toolbar [role="status"]').innerText(), '12 names');
    await page.locator('.settings-rc17-exclusions-toolbar input').fill('');
    assert.match(await page.locator('.settings-rc17-exclusions-help').innerText(), /never move or change your files/);
    assert.match(await page.locator('.settings-rc17-exclusions-help').innerText(), /\.twincheck-\* files are always excluded/);
  });

  await check('B82 group-name uniqueness clears on edit and rechecks on blur', async () => {
    await render('groups');
    await page.locator('.settings-rc17-heading-actions').getByRole('button', { name: 'New Group', exact: true }).click();
    const name = page.locator('.settings-rc17-group-dialog input[type="text"]');
    await name.fill('Renamed Group');
    await name.blur();
    await page.waitForFunction(() => document.querySelector('.settings-rc17-group-dialog input')?.getAttribute('aria-invalid') === 'true');
    assert.match(await page.locator('.settings-rc17-group-dialog .field-error').innerText(), /already/);
    await name.fill('Another Group');
    assert.equal(await name.getAttribute('aria-invalid'), null);
    await name.blur();
    assert.equal(await name.getAttribute('aria-invalid'), null);
    await cancel();
    await page.evaluate(() => window.rc17Settings.exclusions());
  });

  await check('P54: Add via Enter, optional description, duplicate/invalid errors inline and staged confirmation', async () => {
    const pattern = page.locator('.settings-rc17-exclusion-add input').first();
    for (const invalid of ['.*', '', '*', '[abc']) {
      await pattern.fill(invalid); await pattern.press('Enter');
      await page.locator('.settings-rc17-exclusion-add [role="alert"]').waitFor({ state: 'visible' });
      assert.equal(await pattern.getAttribute('aria-invalid'), 'true');
      assert.equal(await page.locator('.modal-overlay').count(), 0);
    }
    await pattern.fill('.*'); await pattern.blur();
    await page.waitForFunction(() => document.querySelector('.settings-rc17-exclusion-add input')?.getAttribute('aria-invalid') === 'true');
    await pattern.fill('Backup');
    assert.equal(await pattern.getAttribute('aria-invalid'), null);
    await page.locator('.settings-rc17-exclusion-add input').nth(1).fill('Synthetic backup');
    await pattern.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.exclusions-list tbody tr').length === 13);
    assert.match(await page.locator('.exclusions-list tbody tr').last().innerText(), /Backup[\s\S]*Synthetic backup/);
    await page.evaluate(() => { window.rc17Settings.pending = window.rc17Settings.editor.changes(); });
    await page.locator('.modal-overlay').waitFor();
    assert.match(await page.locator('.modal-body').innerText(), /Added: Backup/);
    await page.locator('.modal > .actions').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await page.evaluate(() => window.rc17Settings.pending), false);
    await page.evaluate(() => { window.rc17Settings.pending = window.rc17Settings.editor.changes(); });
    await page.locator('.modal > .actions').getByRole('button', { name: 'Confirm', exact: true }).click();
    const value = await page.evaluate(() => window.rc17Settings.pending);
    assert.equal(value.confirm, true);
    assert.equal(value.exclude_descriptions.Backup, 'Synthetic backup');
    assert.equal(await page.evaluate(() => window.rc17Settings.requests.some((request) =>
      request.url === '/api/admin/settings' && request.method === 'PATCH')), false);
  });

  await check('P54: Edit keeps name testing and validation inside the dialog', async () => {
    const row = page.locator('.exclusions-list tbody tr').filter({ hasText: 'Backup' });
    await row.locator('button').first().click();
    const pattern = page.locator('.exclusion-dialog input').first();
    await pattern.fill('.*');
    await page.locator('.modal > .actions').getByRole('button', { name: 'Save', exact: true }).click();
    await page.locator('.exclusion-dialog [role="alert"]').waitFor({ state: 'visible' });
    assert.match(await page.locator('.exclusion-dialog [role="alert"]').innerText(), /already in the list/);
    await pattern.fill('Backup2');
    await page.locator('.exclusion-dialog input').nth(2).fill('Backup2');
    await page.waitForFunction(() => document.querySelector('.exclusion-dialog [role="status"]').textContent.includes('Excluded by: Backup2'));
    await page.locator('.modal > .actions').getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.exclusions-list').textContent.includes('Backup2'));
  });

  await check('P54: Restore Defaults confirms, respects Cancel and restores the default tags/count', async () => {
    const restore = page.getByRole('button', { name: 'Restore Defaults', exact: true });
    await restore.click(); await cancel();
    assert.equal(await page.locator('.exclusions-list tbody tr').count(), 13);
    await restore.click();
    await page.locator('.modal > .actions').getByRole('button', { name: 'Confirm', exact: true }).click();
    assert.equal(await page.locator('.exclusions-list tbody tr').count(), 7);
    assert.equal(await page.locator('.exclusions-list .badge').count(), 7);
    assert.equal(await page.locator('.settings-rc17-exclusions-toolbar [role="status"]').innerText(), '7 names');
  });

  await check('P54: asynchronous validation saves only the validated pattern snapshot', async () => {
    const pattern = page.locator('.settings-rc17-exclusion-add input').first();
    await page.evaluate(() => { window.rc17Settings.delayExclusion = true; });
    await pattern.fill('Queued');
    await pattern.press('Enter');
    const add = page.locator('.settings-rc17-exclusion-add button');
    assert.equal(await add.isDisabled(), true);
    assert.equal(await add.getAttribute('title'), 'Checking the pattern');
    assert.equal(await add.getAttribute('aria-description'), 'Checking the pattern');
    await pattern.fill('*');
    await page.evaluate(() => window.rc17Settings.completeExclusion());
    await page.waitForFunction(() => document.querySelectorAll('.exclusions-list tbody tr').length === 8);
    assert.equal(await page.locator('.exclusions-list tbody tr').last().locator('code').innerText(), 'Queued');
    assert.equal(await pattern.inputValue(), '*');
    await page.locator('.exclusions-list tbody tr').last().locator('button').first().click();
    await page.locator('.exclusion-dialog input').first().fill('Safe');
    await page.evaluate(() => { window.rc17Settings.delayExclusion = true; });
    await page.locator('.modal > .actions').getByRole('button', { name: 'Save', exact: true }).click();
    await page.locator('.exclusion-dialog input').first().fill('*');
    await page.evaluate(() => window.rc17Settings.completeExclusion());
    await page.locator('.modal-overlay').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.exclusions-list tbody tr').last().locator('code').innerText(), 'Safe');
    await pattern.fill('');
  });

  await check('P35/P54/P55: all ten locales resolve strings and plurals, including RTL menus', async () => {
    for (const code of ['en', 'it', 'es', 'fr', 'de', 'pt-BR', 'zh-Hans', 'ja', 'ru', 'ar']) {
      await page.evaluate(async (code) => {
        const fixture = window.rc17Settings;
        await fixture.setLanguage(code);
        await fixture.render();
      }, code);
      await fixed().locator('.settings-rc17-menu-trigger').click();
      assert.equal(await page.locator('.settings-rc17-row-menu').evaluate((node) => {
        const rect = node.getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth;
      }), true, code);
      assert.equal(await page.locator('.settings-rc17-row-menu').evaluate((node) => !/…|\{\w+\}/.test(node.textContent)), true, code);
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.rc17Settings.exclusions());
      assert.equal(await page.locator('.settings-rc17-exclusions').evaluate((node) => !/…|\{\w+\}/.test(node.textContent)), true, code);
      for (const count of [0, 1, 2, 5, 11]) {
        assert.ok(!/…|\{\w+\}/.test(await page.evaluate((count) => window.rc17Settings.t('settings_rc17.exclusions_count', { count }), count)), code);
      }
    }
  });
  return { checks: checks.length, passed: checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
  const runtime = resolve(process.env.TWINCHECK_BROWSER_RUNTIME || '.', '.rc17-settings-runtime-' + process.pid);
  await mkdir(runtime, { recursive: true });
  const runtimeLink = runtime.length > 55 ? resolve('.rc17-s-' + process.pid) : null;
  if (runtimeLink) await symlink(runtime, runtimeLink, 'dir');
  process.env.TMPDIR = runtimeLink || runtime;
  const mime = { '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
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
    let checks = 0;
    for (const theme of ['light', 'dark'])     for (const width of [1600, 1280, 900, 375, 400]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: theme });
      try {
        const page = await context.newPage();
        const result = await runRc17SettingsRegressions(page, base);
        checks += result.checks;
        console.log(JSON.stringify({ theme, width, ...result }));
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({ settings_dom_scenarios: checks }));
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
    if (runtimeLink) await rm(runtimeLink, { force: true });
    await rm(runtime, { recursive: true, force: true });
  }
}
