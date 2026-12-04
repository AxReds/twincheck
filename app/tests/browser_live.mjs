// Run against an isolated, signed-in application using a Playwright page.
export async function runRc15Regressions(page, role = 'admin') {
  const base = new URL(page.url()).origin;
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const home = async () => {
    await page.goto(base + '/#/home');
    await page.locator('.dashboard-kpi').first().waitFor();
  };
  const geometry = () => page.evaluate(() => ['.topbar', '.mainnav', 'main'].map((selector) => {
    const rect = document.querySelector(selector).getBoundingClientRect();
    return [rect.top, rect.left, rect.width, rect.height];
  }));
  await home();
  const before = await geometry();
  const btn = page.locator('.user-btn'), panel = page.locator('.menu-panel');
  await btn.click();
  assert(JSON.stringify(await geometry()) === JSON.stringify(before), 'Open user menu changed layout');
  assert(await panel.evaluate((node) => {
    const rect = node.getBoundingClientRect(), button = document.querySelector('.user-btn').getBoundingClientRect();
    return getComputedStyle(node).position === 'absolute' && rect.top >= button.bottom &&
      rect.left >= 0 && rect.right <= innerWidth && Number(getComputedStyle(node).zIndex) > 20;
  }), 'User menu is not a bounded anchored overlay');
  await page.keyboard.press('Escape');
  assert(await panel.isHidden() && await btn.evaluate((node) => node === document.activeElement), 'Escape/focus restoration failed');
  await btn.press('ArrowDown');
  assert(await panel.locator('select').first().evaluate((node) => node === document.activeElement), 'Keyboard entry failed');
  await page.keyboard.press('Tab');
  assert(await panel.locator('select').nth(1).evaluate((node) => node === document.activeElement), 'Tab navigation failed');
  await page.keyboard.press('Tab');
  await page.keyboard.press('End');
  assert(await panel.locator('button').evaluate((node) => node === document.activeElement), 'End navigation failed');
  await page.keyboard.press('Home');
  assert(await panel.locator('select').first().evaluate((node) => node === document.activeElement), 'Home navigation failed');
  await page.keyboard.press('Escape');
  await btn.click();
  await page.locator('.brand').click();
  assert(await panel.isHidden() && await btn.evaluate((node) => node === document.activeElement), 'Outside click/focus failed');
  await btn.click();
  await panel.locator('a[href="#/me"]').click();
  await page.waitForURL('**/#/me');
  await page.locator('main form').waitFor();
  assert(await panel.isHidden() && await btn.evaluate((node) => node === document.activeElement), 'Item selection/focus failed');
  await home();
  await btn.click();
  // The overlay can cover navigation; keyboard activation must still dismiss it.
  await page.locator('.mainnav a[href="#/jobs"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForURL('**/#/jobs');
  await page.locator('main .filters').waitFor();
  assert(await panel.isHidden() && await btn.evaluate((node) => node === document.activeElement), 'Page navigation/focus failed');
  await home();
  await btn.click();
  await panel.locator('select').nth(1).selectOption('auto');
  assert(await panel.isHidden() && await btn.evaluate((node) => node === document.activeElement), 'Theme selection failed to close menu');

  const scope = role === 'admin' ? await page.locator('.library-scope').inputValue() : 'user';
  const data = await page.evaluate(async (scope) => (await fetch('/api/dashboard?scope=' + scope)).json(), scope);
  assert(await page.locator('.dashboard-kpi.amber .kpi-number').innerText() === new Intl.NumberFormat('en').format(data.metadata.pending),
    'Metadata pending count disagrees with API');
  const details = page.locator('.library-details');
  if (await details.count()) {
    const header = await page.locator('.topbar').boundingBox();
    await details.locator('summary').click();
    assert(JSON.stringify(await page.locator('.topbar').boundingBox()) === JSON.stringify(header), 'Library Details changed header');
    assert(await details.locator('.library-block').evaluateAll((nodes) =>
      nodes.every((node) => node.getBoundingClientRect().right <= innerWidth &&
        node.querySelectorAll('.kv dt').length === 6)), 'Library Details overflow or missing labels');
  }
  const injected = { ...data, years: [{ year: '2026', media_kind: 'image', n: 1000000 }],
    types: [{ type: 'Other', n: 1000000 }, { type: 'JPG', n: 0 }] };
  const route = async (route) => route.fulfill({ json: injected });
  const dashboardRequests = /\/api\/dashboard(?:\?.*)?$/;
  await page.route(dashboardRequests, route);
  try {
    for (const years of [1, 40]) {
      injected.years = Array.from({ length: years }, (_, n) => ({ year: String(1980 + n), media_kind: 'image', n: n ? 1 : 1000000 }));
      await page.reload();
      await page.locator('.dashboard-chart').waitFor();
      assert(await page.locator('.dashboard-chart').evaluate((chart) => {
        const bounds = chart.getBoundingClientRect();
        const bars = [...chart.querySelectorAll('rect')];
        return bounds.height === 240 && Math.max(...bars.map((bar) => Number(bar.getAttribute('height')))) === 160 &&
          bars.every((bar) =>
          bar.getBoundingClientRect().top >= bounds.top && bar.getBoundingClientRect().bottom <= bounds.bottom);
      }), 'Year chart overflow');
      assert(await page.locator('.dashboard-chart .chart-label').count() === years, 'Year labels missing');
      assert(await page.locator('.dashboard-donut circle').count() === 1 &&
        await page.locator('.dashboard-donut circle').evaluate((node) => getComputedStyle(node).fill === 'none') &&
        (await page.locator('.dashboard-donut + ul').innerText()).includes('100'), 'Single-type full ring/100% missing');
      if (years > 15) assert(await page.locator('.chart-scroll').evaluate((node) => node.scrollWidth > node.clientWidth), 'Many years not scrollable');
    }
  } finally { await page.unroute(dashboardRequests, route); }

  for (const code of ['en', 'it', 'es', 'fr', 'de', 'pt-BR', 'zh-Hans', 'ja', 'ru', 'ar']) {
    await page.evaluate(async (code) => {
      const { setLanguage } = await import('/static/js/i18n.js' + new URL(document.querySelector('script[src]').src).search);
      await setLanguage(code);
    }, code);
    await page.waitForFunction((code) => document.documentElement.lang === code && document.querySelector('.dashboard-chart'), code);
    assert(await page.locator('.dashboard').evaluate(() => {
      const cards = [...document.querySelectorAll('.dashboard-kpi,.dashboard-card')];
      return cards.every((card) => {
        const rect = card.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth;
      }) && !/\{\w+\}|…/.test(document.querySelector('.dashboard').innerText);
    }), 'Dashboard overflow/untranslated placeholder: ' + code);
    await btn.click();
    assert(await panel.evaluate((node) => {
      const rect = node.getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth;
    }), 'Localized menu overflow: ' + code);
    await page.keyboard.press('Escape');
  }
  await page.evaluate(async () => {
    const { setLanguage } = await import('/static/js/i18n.js' + new URL(document.querySelector('script[src]').src).search); await setLanguage('en');
  });
  await page.waitForFunction(() => document.documentElement.lang === 'en' && document.querySelector('.dashboard-kpi'));
  const cards = await page.locator('.dashboard-card').evaluateAll((nodes) => nodes.map((node) => ({
    title: node.querySelector('h2').textContent, scope: Boolean(node.querySelector('.dashboard-scope')),
  })));
  assert(cards.every((card) => card.scope === (card.title !== 'Users')), 'Only scope-dependent Home cards show Scope');
  assert(await page.locator('.library-scope').count() === (role === 'admin' ? 1 : 0), 'Home must have one admin Scope control and no base-user Scope control');
  if (role === 'admin') assert(await page.locator('.library-scope option').evaluateAll((nodes) =>
    nodes.map((node) => node.value).join(',') === 'user,all'), 'Shared Scope contains unsupported values');
  assert(role === 'admin' || cards.every((card) => !['Users', 'System'].includes(card.title)), 'Private dashboard leaked instance cards');
  return { role, nativeMenu: true, unchangedLayout: true, yearScaling: true, singleTypeRing: true, reviewedLocales: 10 };
}

export async function runLiveRegressions(page) {
  const base = new URL(page.url()).origin;
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const preview = await page.evaluate(async () => (await fetch('/api/organize/preview')).json());
  assert(preview.preview && !preview.preview.stale, 'A fresh synthetic Organize preview is required');
  const path = '/api/plans/' + preview.preview.id;
  let refreshes = 0;
  const response = (res) => { if (new URL(res.url()).pathname === path) refreshes++; };
  page.on('response', response);
  try {
    await page.goto(base + '/#/plans/' + preview.preview.id);
    await page.locator('main .table-wrap').waitFor();
    const table = page.locator('main .table-wrap');
    const originalTable = await table.elementHandle();
    const filter = page.locator('main select');
    const originalFilter = await filter.elementHandle();
    await page.evaluate(() => {
      const filters = document.querySelector('main .filters').getBoundingClientRect();
      const header = document.querySelector('.mainnav').getBoundingClientRect();
      window.scrollTo(0, Math.min(200, Math.max(1, filters.top - header.bottom - 10)));
    });
    await filter.click();
    const scroll = await page.evaluate(() => window.scrollY);
    assert(scroll > 0, 'Synthetic preview must contain enough rows for page scrolling while its filter stays visible');
    assert(await table.evaluate((node) => node.scrollHeight === node.clientHeight && node.scrollTop === 0),
      'Paginated preview must not introduce an inner vertical scrollbar');
    assert(await filter.evaluate((node) => node.matches(':open')), 'Native preview select did not open');
    const before = refreshes;
    await page.waitForTimeout(8300);
    assert(refreshes >= before + 2, 'At least two real preview refreshes are required');
    assert(await filter.evaluate((node) => node.matches(':open')), 'Polling closed the native select');
    assert(await page.evaluate(() => window.scrollY) === scroll, 'Polling reset page scroll');
    assert(await table.evaluate((node, original) => node === original, originalTable), 'Polling replaced the preview table');
    assert(await filter.evaluate((node, original) => node === original, originalFilter), 'Polling replaced the preview filter');
    await page.keyboard.press('Escape');
  } finally { page.off('response', response); }

  for (let n = 0; n < 30; n++) {
    if (n % 2 === 0) await page.reload({ waitUntil: 'domcontentloaded' });
    else {
      await page.goto(base + '/#/' + ['home', 'jobs', 'duplicates', 'metadata', 'report'][n % 5],
        { waitUntil: 'domcontentloaded' });
    }
    await page.locator('.mainnav').waitFor();
  }
  const timings = {};
  for (const path of ['/health', '/']) {
    const result = await page.evaluate(async (path) => {
      const started = performance.now();
      const response = await fetch(path, { signal: AbortSignal.timeout(2000) });
      await response.text();
      return { status: response.status, duration: performance.now() - started };
    }, path);
    assert(result.status === 200 && result.duration < 2000, path + ' must answer within two seconds after 30 reloads/navigations');
    timings[path] = result.duration;
  }
  await page.goto(base + '/#/jobs?status=completed');
  await page.locator('main select').first().waitFor();
  await page.reload();
  await page.locator('main select').first().waitFor();
  assert(await page.locator('main select').first().inputValue() === 'completed', 'F5 lost the Jobs URL filter');
  await page.locator('.mainnav a[href="#/jobs"]').click();
  await page.waitForFunction(() => document.querySelector('main select')?.value === 'all');
  return { previewRefreshes: refreshes, nativeSelectPreserved: true, reloads: 30, responseMilliseconds: timings, urlFilters: true };
}

export async function runRc14Regressions(page) {
  const base = new URL(page.url()).origin;
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const pending = new Set();
  const peaks = [];
  let maximum = 0, requests = 0;
  const request = (req) => {
    if (new URL(req.url()).pathname === '/api/dashboard') {
      pending.add(req); maximum = Math.max(maximum, pending.size); requests++;
      if (pending.size > 1) peaks.push([...pending].map((item) => item.url()));
    }
  };
  const finished = (req) => pending.delete(req);
  page.on('request', request); page.on('requestfinished', finished); page.on('requestfailed', finished);
  try {
    await page.goto(base + '/#/home?scope=all');
    await page.locator('.dashboard-kpi').first().waitFor();
    assert(await page.locator('.dashboard-kpi').count() === 4, 'Home KPIs missing');
    const data = await page.evaluate(async () => (await fetch('/api/dashboard?scope=all')).json());
    const dup = await page.evaluate(async () => (await fetch('/api/duplicates?scope=all')).json());
    assert(data.duplicates.groups === dup.total && data.duplicates.recoverable === dup.recoverable, 'Home and Duplicates disagree');
    await page.locator('.dashboard-kpi.red a').click();
    await page.waitForFunction(() => document.querySelector('.library-scope')?.value === 'all');
    await page.goto(base + '/#/home');
    await page.locator('.dashboard-kpi').first().waitFor();
    const before = requests;
    await page.waitForTimeout(31000);
    assert(requests === before + 1, 'Home refresh is not one request per 30 seconds');
    for (let n = 0; n < 30; n++) {
      await page.locator('.mainnav a[href="#/jobs"]').click();
      await page.locator('.mainnav a[href="#/home"]').click();
      await page.locator('.dashboard-kpi').first().waitFor();
    }
    await page.goto(base + '/#/jobs');
    await page.waitForTimeout(200);
    const stopped = requests;
    await page.waitForTimeout(31000);
    assert(requests === stopped && pending.size === 0, 'Home requests survive navigation');
    assert(maximum <= 1, 'Dashboard requests pile up: ' + JSON.stringify(peaks.slice(0, 5)));
    await page.goto(base + '/#/admin/database');
    await page.getByRole('tab', { name: 'Maintenance', exact: true }).click();
    await page.locator('.reset-wizard select').waitFor();
    assert(await page.locator('.reset-wizard input[type="checkbox"]:checked').count() === 0, 'reset options start ON');
    await page.locator('.reset-wizard select').selectOption({ label: 'pippo' });
    await page.getByRole('button', { name: 'Preview Reset', exact: true }).click();
    await page.locator('.reset-wizard > .table-wrap tbody').waitFor();
    assert(await page.locator('.reset-wizard > .table-wrap thead th').allTextContents().then((labels) =>
      labels.join('|') === 'Category|Will Be Deleted|Kept'), 'reset preview must distinguish deleted and kept records');
    const previewText = await page.locator('.reset-wizard > .table-wrap tbody').innerText();
    await page.getByRole('button', { name: 'Download Export First', exact: true }).click();
    await page.locator('.modal-overlay').waitFor();
    const exportHelp = await page.evaluate(async () => {
      const { t } = await import('/static/js/i18n.js' + new URL(document.querySelector('script[src]').src).search);
      return t('reset.export_all_users');
    });
    assert((await page.locator('.modal-body').innerText()).includes(exportHelp), 'export does not explain its all-user scope');
    await page.locator('.modal').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert(await page.locator('.reset-wizard > .table-wrap tbody').innerText() === previewText,
      'return from Export First lost the reset preview or choices');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    const run = page.locator('.reset-wizard .danger');
    assert(await run.isDisabled(), 'reset is enabled without typed confirmation/password');
    await page.locator('.reset-wizard input[type="text"]').fill('RESET');
    assert(await run.isDisabled(), 'reset is enabled without password');
    // Do not execute: backend tests own the synthetic destructive-reset fixtures.
    for (const path of ['/health', '/']) {
      const start = Date.now();
      const response = await page.request.get(base + path, { timeout: 2000 });
      assert(response.status() === 200 && Date.now() - start < 2000, 'health/home slow after dashboard navigations');
    }
    return { dashboardNavigations: 30, dashboardMaxInFlight: maximum, dashboardPollingStopped: true, maintenancePreview: true };
  } finally {
    page.off('request', request); page.off('requestfinished', finished); page.off('requestfailed', finished);
  }
}

export async function runRc13Regressions(page) {
  const base = new URL(page.url()).origin;
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const go = async (route) => {
    const url = base + '/' + route;
    if (page.url() === url) await page.reload();
    else await page.goto(url);
    await page.locator('main .filters').first().waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector('main'));
  };
  const calls = [];
  const record = (request) => { if (request.url().includes('/api/')) calls.push(new URL(request.url())); };
  page.on('request', record);
  const last = (path) => calls.filter((url) => url.pathname === path).at(-1)?.searchParams;
  const waitQuery = async (path, key, value, action) => {
    const response = page.waitForResponse((res) => {
      const url = new URL(res.url());
      return url.pathname === path && url.searchParams.get(key) === value;
    });
    await action();
    await response;
  };
  const choose = async (trigger, value) => {
    await trigger.click();
    await page.locator('.combo-option').filter({ hasText: value }).first().click();
  };
  try {
    await page.evaluate(async () => {
      const { get, post } = await import('/static/js/api.js' + new URL(document.querySelector('script[src]').src).search);
      const { groups } = await get('/api/admin/users');
      if (!groups.length) await post('/api/admin/groups', { name: 'Native Regression Group' });
    });
    await go('#/jobs');
    await page.keyboard.press('Tab');
    assert(await page.evaluate(() => document.activeElement.matches('a, button, input, select, summary') &&
      document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle === 'solid'),
    'keyboard controls lost visible focus');
    for (let n = 0; n < 8 && !await page.locator('.filters select').first().evaluate((node) => node === document.activeElement); n++)
      await page.keyboard.press('Tab');
    assert(await page.locator('.filters select').first().evaluate((node) =>
      node.matches(':focus-visible') && getComputedStyle(node).outlineStyle === 'solid'), 'keyboard select lost visible focus');
    assert(await page.locator('main').evaluate((node) => getComputedStyle(node).outlineStyle === 'none'), 'main has a navigation ring');
    const immediate = [
      ['#/jobs', '/api/jobs', 'status', 'completed', 'all'],
      ['#/duplicates?scope=user', '/api/duplicates', 'scope', 'all', 'all'],
      ['#/metadata', '/api/review', 'status', 'decided', 'pending'],
    ];
    for (const [route, endpoint, key, value, reset] of immediate) {
      await go(route);
      const selector = key === 'scope' ? '.library-scope' : '.filters select';
      const control = page.locator(selector).first();
      assert(await page.locator('.filter-apply').count() === 0, 'unnecessary Apply on ' + route);
      await waitQuery(endpoint, key, value, () => control.selectOption(value));
      await page.reload();
      await control.waitFor();
      assert(await control.inputValue() === value, 'F5 lost immediate filter on ' + route);
      if (key === 'scope') {
        assert(await page.locator('.library-scope option').evaluateAll((nodes) =>
          nodes.map((node) => node.value).join(',') === 'user,all'), 'Duplicates exposes obsolete Global scope');
        const search = page.locator('.filters input[type="search"]');
        await search.fill('synthetic');
        await waitQuery(endpoint, 'search', 'synthetic', () => search.press('Enter'));
      }
      await page.locator('.filters button').filter({ hasText: /Clear/ }).first().click();
      await page.waitForFunction(({ value, key, selector }) => document.querySelector(selector)?.value === value &&
        (key !== 'scope' || document.querySelector('.filters input[type="search"]')?.value === ''), { value: reset, key, selector });
      if (key !== 'scope') await waitQuery(endpoint, key, value, () => control.selectOption(value));
      await page.locator('.mainnav a[href="' + route.split('?')[0] + '"]').click();
      await page.waitForFunction(({ value, selector }) => document.querySelector(selector)?.value === value, { value: reset, selector });
      assert(await page.locator('.filters button').filter({ hasText: /Clear/ }).first().isHidden(), 'Top-menu entry did not reset filters or treats shared Scope as a filter');
    }

    await go('#/logs?job_id=1');
    await page.locator('.log-export-note').waitFor();
    const job = page.locator('.log-job-filter');
    const apply = page.locator('.filter-apply');
    const before = calls.filter((url) => url.pathname === '/api/logs').length;
    await job.fill('99');
    await page.waitForTimeout(200);
    assert(calls.filter((url) => url.pathname === '/api/logs').length === before, 'typing queries Diagnostics');
    assert(await apply.evaluate((node) => node.classList.contains('pending')), 'Apply lacks pending highlight');
    await waitQuery('/api/logs', 'level', 'WARNING', () => page.locator('.filters select').first().selectOption('WARNING'));
    assert(last('/api/logs').get('job_id') === '1' && await job.inputValue() === '99', 'dropdown applies or overwrites pending number');
    await waitQuery('/api/logs', 'job_id', '99', () => job.press('Enter'));
    await job.fill('14');
    await waitQuery('/api/logs', 'job_id', '14', () => apply.click());
    await page.reload();
    await job.waitFor();
    assert(await job.inputValue() === '14', 'F5 lost applied number');
    await page.locator('.filters button').filter({ hasText: /Clear/ }).first().click();
    await page.waitForFunction(() => location.hash === '#/logs');
    await page.locator('.log-only-present').uncheck();
    await page.waitForFunction(() => location.hash.includes('only_present=0'));
    await waitQuery('/api/logs', 'event', 'FILE_UNREADABLE', () => choose(page.locator('.log-event-filter'), 'FILE_UNREADABLE'));

    await go('#/security-activity');
    assert(await page.locator('.filter-apply').count() === 0, 'unnecessary Security Apply');
    await waitQuery('/api/admin/audit', 'event', 'LOGIN_FAILED', () => choose(page.locator('main .combo-trigger'), 'LOGIN_FAILED'));
    await waitQuery('/api/admin/audit', 'user', 'pippo', () => page.locator('.filters select').selectOption('pippo'));
    await waitQuery('/api/admin/audit', 'since', await page.evaluate(() => new Date('2026-11-24T00:00:00').toISOString()),
      () => page.locator('.filters input[type="date"]').first().fill('2026-11-24'));
    await page.reload();
    await page.locator('.filters input[type="date"]').first().waitFor();
    assert(await page.locator('.filters input[type="date"]').first().inputValue() === '2026-11-24', 'F5 lost Security date');

    for (const route of ['#/admin/users', '#/admin/groups']) {
      await go(route);
      const search = page.locator('.filters input[type="search"]');
      const endpoint = '/api/admin/users';
      const before = calls.filter((url) => url.pathname === endpoint).length;
      await search.fill('missing-name');
      await page.waitForTimeout(100);
      assert(await page.locator('.filter-apply').count() === 0 && calls.filter((url) => url.pathname === endpoint).length === before,
        'admin search queries before Enter or exposes obsolete Apply');
      await page.locator('.filters select').last().selectOption('1');
      await page.waitForFunction(() => location.hash.includes('active=1'));
      assert(!new URL(page.url()).hash.includes('search='), 'state applies pending admin text');
      assert(await search.inputValue() === 'missing-name', 'state overwrites pending admin text');
      await search.press('Enter');
      await page.waitForFunction(() => location.hash.includes('search=missing-name'));
      await page.reload();
      await search.waitFor();
      assert(await search.inputValue() === 'missing-name', 'F5 loses admin text');
      await search.fill('');
      await search.press('Enter');
      await page.waitForFunction(() => !location.hash.includes('search='));
      await page.locator('.filters button').filter({ hasText: /Clear/ }).first().click();
      await page.waitForFunction(() => !location.hash.includes('?'));
    }

    await page.goto(base + '/#/admin/settings');
    await page.locator('.exclusions-list').waitFor();
    assert(await page.locator('.exclusions-list .badge').count() === 7, 'built-in patterns are not labelled');
    const addPattern = page.locator('.settings-rc17-exclusion-add input').first();
    await addPattern.fill('*');
    await page.locator('.settings-rc17-exclusion-add button').click();
    const patternError = page.locator('.settings-rc17-exclusion-add .field-error');
    await patternError.waitFor();
    assert((await patternError.innerText()).trim() === 'This pattern would exclude every name. Use a more specific pattern.',
      'invalid-pattern field feedback lost its warning icon or exact explanation');
    assert(await addPattern.getAttribute('aria-invalid') === 'true' && await page.locator('.exclusions-list tbody tr').count() === 7 &&
      await page.locator('.modal').count() === 0, 'invalid pattern was accepted or its inline error opened a dialog');
    await addPattern.fill('Backup');
    await addPattern.press('Enter');
    const backup = page.locator('.exclusions-list tbody tr').filter({ hasText: 'Backup' });
    await backup.waitFor();
    await backup.getByRole('button', { name: 'Edit Backup', exact: true }).click();
    await page.locator('.exclusion-dialog').waitFor();
    assert(await page.locator('.exclusion-dialog').getByLabel('Pattern', { exact: true }).inputValue() === 'Backup', 'Edit did not preserve the newly added pattern');
    await page.locator('.exclusion-dialog').getByLabel('Test a name', { exact: true }).fill('Backup');
    await page.locator('.exclusion-dialog [role="status"]').filter({ hasText: 'Excluded by: Backup' }).waitFor();
    await page.locator('.modal button').filter({ hasText: /^Save$/ }).click();
    await page.locator('.modal').waitFor({ state: 'hidden' });
    await page.locator('main .form > .actions button').first().click();
    await page.locator('.modal-body').filter({ hasText: 'Added: Backup' }).waitFor();
    const writes = calls.filter((url) => url.pathname === '/api/admin/settings').length;
    await page.locator('.modal button').filter({ hasText: /^Cancel$/ }).click();
    assert(calls.filter((url) => url.pathname === '/api/admin/settings').length === writes, 'cancelled save writes exclusions');
    await page.goto(base + '/#/home');
    await page.locator('main .how-it-works').waitFor();
    assert(!await page.locator('main .flow').isVisible(), 'how-it-works should start collapsed with results');
    await page.locator('main .how-it-works summary').click();
    await page.locator('main .flow').waitFor();
    const banner = page.locator('.toast.warn').filter({ hasText: '127.0.0.1' }).last();
    if (await banner.count()) {
      assert(await banner.locator('.toast-close').evaluate((button) => {
        const rect = button.getBoundingClientRect(), parent = button.parentElement.getBoundingClientRect();
        return rect.top >= parent.top && rect.bottom <= parent.bottom && rect.right <= parent.right;
      }), 'native banner close is outside');
    }
    return { filterPages: 7, immediateAndDeferred: true, urlReloadAndClear: true, exclusionsDialog: true, keyboardFocus: true };
  } finally { page.off('request', record); }
}
