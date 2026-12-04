// Native-DOM coverage for the shared progress channel and scoped live snapshots.
export async function runRc18ProgressRegressions(page, theme) {
  return page.evaluate(async (theme) => {
    const assert = (value, message) => { if (!value) throw new Error(message); };
    const wait = async (test, message) => {
      for (let n = 0; n < 300; n++) {
        if (test()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(message);
    };
    const sleep = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
    const originalFetch = window.fetch;
    const originalTimeout = window.setTimeout;
    let counterTimer = null;
    window.setTimeout = (fn, delay, ...args) => {
      const id = originalTimeout(fn, delay, ...args);
      if (delay === 60000) counterTimer = { id, fn };
      return id;
    };
    const requests = [];
    const errors = [];
    document.addEventListener('securitypolicyviolation', (event) => errors.push(event.violatedDirective));
    const user = { id: 'rc18-progress', username: 'admin', role: 'admin', theme, sources: [{ id: 'source', path: 'library' }], preferences: {} };
    let analysed = false, analyzing = false, hidden = false, verification = null, deferAll = null, wrongCurrent = false;
    let duplicateCount = 1201, metadataCount = 3, progressJobs = [], jobs = [], organizeReady = true, runningJobs = 1;
    const status = () => ({ exists: analysed, empty: !analysed, no_sources: false, own_no_sources: false,
      analyzed_at: analysed ? '2026-12-01T10:00:00Z' : null });
    const operation = (id, count) => ({ id, type: 'move', date: '2026-12-01T10:00:00Z',
      owner_id: user.id, user: 'admin', count, undone: 0, status: 'done', can_undo: true });
    const counters = (scope) => ({ scope, analysed, analyzing, duplicates: scope === 'all' ? 77 : duplicateCount,
      metadata: metadataCount, organize: organizeReady, jobs: runningJobs });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    window.fetch = async (input, options = {}) => {
      const url = new URL(String(input), location.origin);
      if (url.pathname.startsWith('/api/locales/')) return originalFetch(input, options);
      requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method: options.method,
        body: options.body ? JSON.parse(options.body) : null });
      let data;
      if (options.method === 'POST') {
        if (url.pathname === '/api/me/password' && wrongCurrent)
          return new Response(JSON.stringify({ error: 'bad_current_password' }), { status: 400 });
        if (url.pathname === '/api/me/preferences') {
          const { key, value } = JSON.parse(options.body);
          user.preferences[key] = value;
          data = { preferences: user.preferences };
        } else data = { job_id: 78 };
      } else if (url.pathname === '/api/locales') data = [{ code: 'en', name: 'English' }];
      else if (url.pathname === '/api/bootstrap') data = { authenticated: true, csrf: 'synthetic', user,
        permissions: { see_all_sources: true, manage_users: true }, db: { connected: true }, version: 'test',
        database_namespace: 'synthetic-progress', default_lang: 'en' };
      else if (url.pathname === '/api/sysinfo') data = { database: { connected: true }, jobs_active: 0 };
      else if (url.pathname === '/api/counters') {
        const scope = url.searchParams.get('scope');
        if (scope === 'all' && deferAll) return new Promise((resolve) => { deferAll.resolve = resolve; });
        data = counters(scope);
      } else if (url.pathname === '/api/progress') data = { jobs: progressJobs, cursor: '2026-12-01T11:00:00Z' };
      else if (url.pathname === '/api/library/status' || url.pathname === '/api/analysis/status') data = status();
      else if (url.pathname === '/api/sources') data = { can_browse: false, scan_selection: { path: 'library' },
        sources: [{ id: 'source', label: 'Library', path_rel: 'library', dest: 'library', owner_id: user.id }] };
      else if (url.pathname === '/api/jobs') {
        const kind = url.searchParams.get('kind');
        let items = jobs.filter((job) => !kind || job.kind === kind);
        const total = items.length;
        if (url.searchParams.get('card')) items = [items.find((job) => job.status === 'running') || items[0]].filter(Boolean);
        data = { items, total };
      } else if (/^\/api\/jobs\/\d+$/.test(url.pathname)) data = jobs.find((job) => String(job.id) === url.pathname.split('/').at(-1));
      else if (url.pathname === '/api/report') data = { manifest_count: 39, no_sources: false, operations: [operation(33, 35), operation(14, 4)],
        outside_sources: { count: 0, operations: [] }, operation_counts: { done: 2 }, last_verification: verification };
      else if (url.pathname === '/api/logs') data = { items: [{ ts: '2026-12-01T10:00:00Z', level: 'WARNING',
        event: 'FILE_UNREADABLE', message: 'File cannot be read: Permission denied', job_id: 76,
        job_kind: 'analyze_library', user: 'admin' }], total: 1, all_total: 1, users: [], event_counts: { FILE_UNREADABLE: 1 } };
      else throw new Error('Unexpected request: ' + url.pathname);
      return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
    };
    history.replaceState(null, '', '#/analyze?scope=user');
    const app = await import('/static/js/app.js');
    const components = await import('/static/js/components.js');
    const { t } = await import('/static/js/i18n.js');
    const { post } = await import('/static/js/api.js');
    let scenarios = 0;
    try {
      await wait(() => document.querySelector('.analysis-needed'), 'First-analysis notice missing on Analyze');
      assert(document.querySelector('.analysis-needed').textContent === t('progress.analyze_needed'), 'Analyze notice is not plain-language');
      assert(document.querySelector('.intro').textContent === t('scan.intro'), 'Analyze introduction is not plain-language');
      assert(!document.querySelector('.step-guide'), 'Removed step bar returned');
      assert(!document.querySelector('.nav-counter'), 'Counters shown before first analysis');
      scenarios += 4;
      const metadataSummary = components.analysisSummary({ current: 59, review_files: 52, decided: 1,
        analysed: 59, unreadable: 1, reliable: 6, needs_recheck: 0, pending: 52 });
      assert(metadataSummary.querySelector('.summary').textContent.startsWith('59 files · 52 to review · 1 decided'),
        'Metadata counters are missing their units or decision labels');
      assert(metadataSummary.querySelector('.summary [title]').title.includes('Unreadable: 1 file'),
        'Detailed metadata population is no longer available accessibly');
      scenarios++;

      analysed = true;
      await app.refreshCounters();
      const duplicateLink = () => document.querySelector('a[href="#/duplicates"]');
      assert(duplicateLink().querySelector('.nav-counter').textContent === '999+', 'Large counter not capped');
      assert(duplicateLink().getAttribute('aria-label').includes('1,201'), 'Counter accessibility label lost full count');
      assert(document.querySelector('a[href="#/metadata"] .nav-counter.warn'), 'Metadata amber counter missing');
      assert(document.querySelector('a[href="#/organize"] .nav-counter.ok').textContent === '●', 'Organize preview dot missing');
      scenarios += 4;

      await wait(() => counterTimer, 'Visible counter timer missing');
      const beforeTimer = requests.filter((request) => request.path === '/api/counters').length;
      clearTimeout(counterTimer.id); await counterTimer.fn();
      assert(requests.filter((request) => request.path === '/api/counters').length > beforeTimer, '60-second timer did not refetch counters');
      duplicateCount = 0; metadataCount = 0; organizeReady = false; runningJobs = 0;
      await app.refreshCounters();
      assert(!document.querySelector('.nav-counter'), 'Zero counters are not hidden');
      duplicateCount = 1201; metadataCount = 3; organizeReady = true; runningJobs = 1;
      await app.refreshCounters();
      scenarios += 2;

      analyzing = true; duplicateCount = 0;
      await app.refreshCounters();
      assert(duplicateLink().querySelector('.nav-counter').textContent === '999+', 'Analysis replaced the last snapshot');
      analyzing = false; duplicateCount = 7;
      await app.refreshCounters();
      deferAll = {};
      history.replaceState(null, '', '#/analyze?scope=all');
      const stale = app.refreshCounters();
      await wait(() => deferAll.resolve, 'Stale all-source request did not start');
      history.replaceState(null, '', '#/analyze?scope=user');
      await app.refreshCounters();
      deferAll.resolve(new Response(JSON.stringify({ ...counters('all'), duplicates: 77 })));
      await stale;
      deferAll = null;
      assert(duplicateLink().querySelector('.nav-counter').textContent === '7', 'Stale scope response won');
      scenarios += 2;

      const holder = document.createElement('div'); document.body.appendChild(holder);
      history.replaceState(null, '', '#/jobs');
      const scopeState = { user: { id: 'new-admin', role: 'admin', preferences: {} }, perms: { see_all_sources: true } };
      const scope = components.libraryScope(scopeState, 'jobs');
      assert(scope.value === 'all', 'New admin does not default to All Sources');
      holder.appendChild(scope);
      scope.value = 'user'; scope.dispatchEvent(new Event('change'));
      await sleep();
      assert(requests.some((request) => request.path === '/api/me/preferences' && request.body?.key === 'scope' && request.body.value === 'user'),
        'Scope not saved immediately');
      components.setPreferenceUser(user);
      const paging = components.tablePaging(user.id, 'jobs', () => {});
      holder.appendChild(paging.render(70, 0));
      holder.querySelector('.rows-per-page').value = '10';
      holder.querySelector('.rows-per-page').dispatchEvent(new Event('change'));
      await sleep();
      assert(requests.some((request) => request.body?.key === 'rows:jobs' && request.body.value === '10'), 'Row count not saved immediately');
      components.pageFilters().save({ status: 'completed', search: 'photo' });
      await sleep();
      assert(requests.some((request) => request.body?.key === 'filters:jobs' && request.body.value.search === 'photo'), 'Filters not saved immediately');
      await components.savePreference('hint:verify', true);
      assert(requests.some((request) => request.body?.key === 'hint:verify' && request.body.value === true), 'Hint dismissal not saved immediately');
      holder.remove();
      scenarios += 5;

      jobs = [{ id: 76, kind: 'analyze_library', status: 'completed', result: { scan: { unreadable: 1 } },
        unreadable_paths: ['library/locked.jpg'], progress_done: 3 },
        { id: 75, kind: 'analyze_library', status: 'running', progress_done: 1, progress_total: 3 },
        { id: 74, kind: 'analyze_library', status: 'completed', progress_done: 3 }];
      history.replaceState(null, '', '#/analyze?scope=user');
      await app.route();
      await wait(() => document.querySelector('main .job-card'), 'Analyze job card missing');
      assert(document.querySelectorAll('main .job-card').length === 1, 'Context page renders full job history');
      assert(document.querySelector('.job-head').textContent.includes('Job #75'), 'Context card is not the running job');
      assert(document.querySelector('.job-history-link').textContent.includes('+2 more in Jobs'), 'Additional job count missing');
      const allJobs = document.querySelector('.job-history-link a');
      assert(new URLSearchParams(allJobs.hash.split('?')[1]).get('kind') === 'analyze_library', 'All Jobs link is not filtered');
      location.hash = allJobs.hash;
      await wait(() => document.querySelectorAll('main .job-card').length === 3, 'Jobs page lost full history');
      assert(document.querySelector('.job-numbering').textContent === t('progress.global_numbers'), 'Global numbering help missing');
      const unreadable = document.querySelector('.job-card > .unreadable-help');
      assert(unreadable?.textContent.includes(t('progress.unreadable_help')) &&
        unreadable.textContent.includes('library/locked.jpg') && unreadable.textContent.includes('1 unreadable file'),
        'Unreadable job result lacks its own contextual file line');
      assert(parseFloat(getComputedStyle(unreadable).fontSize) === parseFloat(getComputedStyle(document.documentElement).fontSize),
        'Unreadable explanation is still tiny text');
      assert(!document.querySelector('.job-meta').textContent.includes(t('progress.unreadable_help')), 'Unreadable help remains in counters');
      const reset = components.jobCard({ id: 78, kind: 'reset_analysis', status: 'completed', params: { target_username: 'pippo' } });
      assert(reset.textContent.includes('Job #78') && reset.textContent.includes('pippo'), 'Reset label omits global ID or target username');
      const maintenance = components.jobCard({ id: 79, kind: 'remove_orphan_analysis', status: 'running' });
      assert(!maintenance.querySelector('button'), 'Maintenance card offers unsupported pause/cancel controls');
      const pager = components.pager(120, 0, 50, () => {});
      const previous = pager.querySelector('button');
      assert(previous.disabled && previous.title === t('progress.first_page') &&
        previous.getAttribute('aria-description') === previous.title, 'Disabled paging lacks an accessible reason');
      scenarios += 10;

      history.replaceState(null, '', '#/report?scope=user');
      await app.route();
      assert(document.querySelector('.operation-units').textContent === '2 operations · 39 files', 'History mixes operations and files');
      assert(document.querySelector('main').textContent.includes(t('report.verify_help')), 'Verification scope is unexplained');
      assert(!document.querySelector('.verification-summary'), 'No-verification history claims a result');
      progressJobs = [{ id: 77, kind: 'verify', status: 'running' }];
      components.observeJobs(progressJobs);
      verification = { id: 77, date: '2026-12-01T11:00:00Z', checked: 5, mismatches: 2, ok: 2, moved: 1, missing: 1, changed: 1 };
      progressJobs = [{ id: 77, kind: 'verify', status: 'completed', finished_at: '2026-12-01T11:00:00Z' }];
      await wait(() => document.querySelector('.verification-summary'), 'Last verification did not refresh through progress channel');
      const line = document.querySelector('.verification-summary').textContent;
      assert(line.includes('OK: 2') && line.includes('Moved (manifest): 1') && line.includes('Missing: 1') && line.includes('Changed: 1'),
        'Last verification lacks the four-way breakdown');
      const resultCard = components.jobCard({ id: 77, kind: 'verify', status: 'completed', result: verification });
      assert(resultCard.textContent.includes('Moved (manifest): 1'), 'Verification card hides moved files as OK');
      scenarios += 5;

      history.replaceState(null, '', '#/logs?event=FILE_UNREADABLE');
      await app.route();
      assert(document.querySelector('tbody .unreadable-help').textContent === t('progress.unreadable_help'),
        'Unreadable diagnostics row lacks a plain-language explanation');
      assert(document.querySelector('tbody').textContent.includes('Job #76'), 'Diagnostics job lacks global numbering');
      scenarios += 2;

      history.replaceState(null, '', '#/me');
      await app.route();
      const current = document.querySelector('input[autocomplete="current-password"]');
      const [password, confirmation] = document.querySelectorAll('input[autocomplete="new-password"]');
      password.dispatchEvent(new Event('blur'));
      assert(!password.hasAttribute('aria-invalid'), 'Empty password is invalid before submit');
      current.value = 'wrong'; password.value = 'Synthetic-Password-123'; confirmation.value = 'not-equal';
      confirmation.dispatchEvent(new Event('input'));
      assert(!confirmation.hasAttribute('aria-invalid'), 'Password mismatch displayed while typing');
      confirmation.dispatchEvent(new Event('blur'));
      assert(confirmation.getAttribute('aria-invalid') === 'true', 'Password mismatch missing on blur');
      confirmation.value = password.value; confirmation.dispatchEvent(new Event('input'));
      assert(!confirmation.hasAttribute('aria-invalid'), 'Correcting password does not clear error');
      wrongCurrent = true;
      document.querySelector('main form').requestSubmit(document.querySelector('main button[type="submit"]'));
      await wait(() => current.getAttribute('aria-invalid') === 'true', 'Wrong current password is not a field error');
      assert(current.value === '' && document.activeElement === current && current.getAttribute('aria-describedby'),
        'Wrong current password is not cleared, labelled and focused');
      wrongCurrent = false;
      current.blur();
      scenarios += 4;

      hidden = true; document.dispatchEvent(new Event('visibilitychange'));
      await sleep(100);
      const hiddenCount = requests.length;
      await app.refreshCounters();
      window.dispatchEvent(new Event('focus'));
      await sleep(1650);
      assert(requests.length === hiddenCount, 'Polling makes requests while hidden');
      hidden = false; document.dispatchEvent(new Event('visibilitychange'));
      await wait(() => requests.length > hiddenCount, 'Visible tab did not refresh');
      const beforeAction = requests.filter((request) => request.path === '/api/counters').length;
      await post('/api/duplicates/1/keeper', { file_id: 1 });
      await wait(() => requests.filter((request) => request.path === '/api/counters').length > beforeAction, 'User action did not refresh counters');
      assert(!errors.length, 'Progress UI violates CSP: ' + errors.join(', '));
      scenarios += 4;
      return { scenarios };
    } finally {
      components.stopPolling();
      app.state.view?.destroy?.();
      window.fetch = originalFetch;
      window.setTimeout = originalTimeout;
      delete document.hidden;
    }
  }, theme);
}

if (typeof process !== 'undefined' && process.argv[1] &&
    import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const { createServer } = await import('node:http');
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { resolve, extname } = await import('node:path');
  const frontend = resolve(fileURLToPath(new URL('../frontend/', import.meta.url)));
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (path === '/') {
      response.setHeader('Content-Type', 'text/html');
      response.end('<!doctype html><html><head><link rel="stylesheet" href="/static/css/app.css"></head><body><div id="app"></div></body></html>');
      return;
    }
    const file = resolve(frontend, '.' + path.replace(/^\/api\/locales\/([^/]+)$/, '/locales/$1.json'));
    if (!file.startsWith(frontend + '/')) { response.writeHead(403).end(); return; }
    try {
      response.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[extname(file)] || 'application/octet-stream');
      response.end(await readFile(file));
    } catch { response.writeHead(404).end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    if (!process.env.PLAYWRIGHT_ENTRY) throw new Error('Set PLAYWRIGHT_ENTRY to the installed Playwright index.mjs');
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY));
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true });
    let scenarios = 0;
    for (const theme of ['light', 'dark']) for (const width of [1600, 1280, 900, 375]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: theme });
      try {
        const page = await context.newPage();
        await page.goto('http://127.0.0.1:' + server.address().port);
        const result = await runRc18ProgressRegressions(page, theme);
        scenarios += result.scenarios;
        console.log(JSON.stringify({ theme, width, ...result }));
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({ progress_dom_scenarios: scenarios }));
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
