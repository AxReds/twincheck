// Focused native-DOM library, review, ownership and history regressions.
// Run with PLAYWRIGHT_ENTRY pointing to the installed Playwright index.mjs.
export async function runRc17LibraryRegressions(page) {
  return page.evaluate(async () => {
    const tool = await import('/static/js/views/tool.js');
    const review = await import('/static/js/views/review.js');
    const { setLanguage, t } = await import('/static/js/i18n.js');
    const { stopPolling, resetPageFilters } = await import('/static/js/components.js');
    await setLanguage('en');
    const assert = (value, message) => { if (!value) throw new Error(message); };
    const sleep = () => new Promise((resolve) => setTimeout(resolve, 30));
    const main = document.querySelector('main');
    const originalFetch = window.fetch;
    const requests = [];
    const state = {
      user: { id: 'rc17-library-owner', role: 'admin' },
      perms: { manage_users: true, see_all_sources: true }, boot: {}, scanPath: 'library',
    };
    let noSources = false, ownNoSources = false, writable = true, writableFields = 0, reviewFields = 0;
    let manifest = 0, differentOrigin = false, rows = 60, orphan = false, verification = false;
    let handle, scenarios = 0;
    const fixtureStatus = () => ({ exists: !noSources, empty: noSources, no_sources: noSources, own_no_sources: ownNoSources,
      analyzed_at: noSources ? null : '2026-11-24T20:00:00Z' });
    const file = (id) => ({ name: `fixture-${id}.jpg`, folder: 'library', path: `library/fixture-${id}.jpg`,
      origin: differentOrigin ? `old/fixture-${id}.jpg` : `library/fixture-${id}.jpg`, media_kind: 'image' });
    const reviewItem = (id) => ({
      id, kind: 'no_date', status: 'decided', can_write: writable,
      file: file(id), details: {}, proposals: [{ field: 'datetime_original', value: '2020-01-02T03:04:05',
        origin: 'mtime_utc', source: 'filesystem_mtime' }], next_id: id + 1,
      fields: [{ field: 'datetime_original', writable: true, present: false, candidates: [] }],
      decision_kind: 'date', decision: { date: '2020-01-02T03:04:05' },
    });
    const population = { analysed: rows, unreadable: 0, reliable: 0, flagged: 0, pending: rows, decided: rows };
    const operation = (id, outside = false) => ({ id, type: 'dup_move', date: '2026-11-24T20:00:00Z',
      user: 'fixture-owner', owner_id: state.user.id, count: outside ? 39 : 2, undone: 0,
      status: 'done', outside_sources: outside, can_undo: true });
    window.fetch = async (input, options = {}) => {
      const url = new URL(String(input), location.origin);
      if (url.pathname.startsWith('/api/locales/')) return originalFetch(input, options);
      requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams),
        method: options.method, body: options.body ? JSON.parse(options.body) : null });
      if (/\/api\/review\/\d+\/preview$/.test(url.pathname))
        return new Response(new Blob(['fixture-image'], { type: 'image/jpeg' }));
      let data;
      if (options.method === 'POST') data = /^\/api\/review\/\d+$/.test(url.pathname)
        ? { updated: 1, next_id: 2 } : { job_id: 99 };
      else if (['/api/library/status', '/api/analysis/status'].includes(url.pathname)) data = fixtureStatus();
      else if (url.pathname === '/api/library/workflow') data = { completed_steps: [] };
      else if (url.pathname === '/api/sources') data = { can_browse: true, sources: noSources ? [] :
        [{ id: 'fixture-source', path_rel: 'library', label: 'Fixture Library', dest: 'library', owner_id: state.user.id }] };
      else if (url.pathname === '/api/metadata/results') data = {
        can_write: writable, analyzed_at: fixtureStatus().analyzed_at, summary: { fills: 1 },
        writable_fields: writableFields, review_writable_fields: reviewFields, population, plan_job_id: 1,
      };
      else if (url.pathname === '/api/review') {
        const offset = Number(url.searchParams.get('offset')) || 0;
        const limit = url.searchParams.get('limit') === 'all' ? rows : Number(url.searchParams.get('limit')) || 50;
        data = { items: Array.from({ length: Math.max(0, Math.min(limit, rows - offset)) }, (_, n) => reviewItem(n + offset + 1)),
          total: rows, review_counts: { pending: rows, decided: rows }, population };
      } else if (/^\/api\/review\/\d+$/.test(url.pathname)) data = reviewItem(Number(url.pathname.split('/').at(-1)));
      else if (url.pathname === '/api/duplicates') data = {
        total: noSources ? 0 : 1, recoverable: 4, can_write: writable, analysis_status: fixtureStatus(),
        groups: noSources ? [] : [{ id: 1, sha256: 'fixture', size: 4, recoverable: 4, keeper_file_id: 1,
          keeper_rule: 'mtime', can_write: writable, members: [1, 2].map((id) => ({ id, path: file(id).path })) }],
      };
      else if (url.pathname === '/api/organize/preview') data = { preview: {
        id: 1, date: '2026-11-24T20:00:00Z', count: 1,
      } };
      else if (url.pathname === '/api/plans/1') data = {
        can_write: writable, can_confirm: writable, job: { id: 1, kind: 'review_plan', status: 'completed', can_write: writable },
        summary: [{ status: 'planned', n: 1 }], apply_jobs: [], items: [
          { kind: 'meta_review', status: 'planned', src: file(1).path, companions: [], fills: {}, restore: [] },
        ],
      };
      else if (url.pathname === '/api/jobs') data = { items: [], total: 0 };
      else if (/^\/api\/jobs\/\d+$/.test(url.pathname)) data = {
        id: Number(url.pathname.split('/').at(-1)), kind: 'verify', status: 'completed',
      };
      else if (url.pathname === '/api/report') data = {
        manifest_count: manifest, manifest: [], files: [{ status: 'unique', n: 99 }], missing: 0,
        operations: manifest ? [operation(33), ...(orphan ? [operation(14, true)] : [])] : [],
        outside_sources: { count: orphan ? 39 : 0, operations: orphan ? [operation(14, true)] : [] },
        operation_counts: { done: manifest ? 2 : 0, undone: 0, failed: 0, in_progress: 0 },
        last_verification: verification ? { id: 72, date: '2026-11-24T20:00:00Z', checked: 39, mismatches: 0 } : null,
      };
      else throw new Error('Unexpected fixture request: ' + url.pathname);
      return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
    };
    const render = async (view, hash, args = []) => {
      handle?.destroy();
      handle = null;
      history.replaceState(null, '', hash);
      handle = await view(main, state, args);
      await sleep();
    };
    const buttonNamed = (key, root = main) => [...root.querySelectorAll('button')].find((node) => node.textContent === t(key));
    const assertDisabled = (control, reason) => assert(control &&
      (control.disabled || control.getAttribute('aria-disabled') === 'true') &&
      control.title === reason && control.getAttribute('aria-description') === reason, 'Disabled action lacks its exact accessible reason');
    try {
      localStorage.removeItem('tc-scope:' + state.user.id);
      noSources = true;
      for (const [view, route] of [[tool.duplicates, 'duplicates'], [tool.metadata, 'metadata']]) {
        await render(view, '#/' + route + '?scope=user');
        assert(main.textContent.split(t('admin.no_sources')).length === 2, 'No-source notice must appear exactly once');
        assert(!main.textContent.includes(t('analysis.no_results')), 'No-source library asks to analyze nonexistent sources');
        assert(main.querySelector('a[href="#/admin/users?edit=' + state.user.id + '"]')?.textContent === t('library.assign_sources'),
          'Assign Source Folders must open the current user editor');
        assert(main.querySelector('a[href="#/' + route + '?scope=all"]')?.textContent === t('library.show_all'),
          'Show All Libraries notice action is missing');
        assert(!main.querySelector('a.history-link'), 'Isolated Jobs history link returned');
        scenarios += 3;
      }
      await render(tool.scan, '#/analyze');
      assertDisabled(buttonNamed('scan.analyze_library'), t('admin.no_sources'));
      assert(!buttonNamed('scan.change_folder'), 'Admin without sources can browse arbitrary folders');
      noSources = false;
      await render(tool.scan, '#/analyze');
      assert(main.querySelectorAll('.browser').length === 0 && [...main.querySelectorAll('button')]
        .filter((node) => node.textContent === t('scan.change_folder')).length === 1, 'Analyze must have exactly one folder picker');
      scenarios += 2;

      await render(tool.duplicates, '#/duplicates?scope=user');
      assert(main.querySelector('.intro').textContent === t('dup.intro') && !main.querySelector('.duplicate-help').open,
        'Duplicate introduction or collapsed keeper explanation is missing');
      const search = main.querySelector('input[type="search"]');
      const before = requests.length;
      search.value = 'fixture'; search.dispatchEvent(new Event('input'));
      await sleep();
      assert(requests.length === before, 'Duplicate search applies before Enter');
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await sleep();
      assert(requests.filter((r) => r.path === '/api/duplicates').at(-1).query.search === 'fixture', 'Duplicate search is not sent to the API');
      assert(!buttonNamed('logs.clear').hidden, 'Changed duplicate filters cannot be cleared');
      buttonNamed('logs.clear').click(); await sleep();
      assert(buttonNamed('logs.clear').hidden, 'Default duplicate filters still show Clear Filters');
      assert(main.querySelector('.dup-date-exif').title === t('review.no_reliable_date') &&
        main.querySelector('.dup-date-exif').textContent.includes('—'), 'Missing duplicate date lacks dash/tooltip');
      scenarios += 5;

      writable = false;
      await render(tool.duplicates, '#/duplicates?scope=all');
      assertDisabled(buttonNamed('dup.plan'), t('error.library_owner_only'));
      assert([...main.querySelectorAll('input[type="radio"]')].every((node) => node.disabled && node.title === t('error.library_owner_only')),
        'Foreign keeper choices are writable');
      const exportCsv = [...main.querySelectorAll('a')].find((node) => node.textContent === t('dup.export_csv'));
      assert(exportCsv.getAttribute('aria-disabled') === 'false' && exportCsv.href.includes('scope=all'), 'Admin read-only duplicate CSV is disabled');
      scenarios += 3;

      await render(tool.metadata, '#/metadata?scope=all');
      for (const key of ['meta.start_review', 'review.write_plan']) {
        const control = key === 'meta.start_review' ? main.querySelector('.start-review') : buttonNamed(key);
        assertDisabled(control, t('error.library_owner_only'));
      }
      const open = main.querySelector('.review-queue tbody a');
      assert(open?.hasAttribute('href'), 'Foreign metadata cannot be opened read-only');
      ownNoSources = true;
      await render(tool.metadata, '#/metadata?scope=all');
      assert(main.querySelector('.review-queue tbody a')?.hasAttribute('href'), 'Admin without private sources cannot read all-library metadata');
      ownNoSources = false;
      await render(review.item, open.getAttribute('href'), ['1']);
      assert([...main.querySelectorAll('.review-side input, .review-side select')].every((node) => node.disabled),
        'Foreign review editors are writable');
      assertDisabled(buttonNamed('review.save_next'), t('error.library_owner_only'));
      assertDisabled(buttonNamed('review.skip'), t('error.library_owner_only'));
      assert(![...main.querySelectorAll('dt')].some((node) => node.textContent === t('review.file_origin')),
        'Original location repeats the current path');
      scenarios += 4;

      writable = true;
      writableFields = 2; reviewFields = 1;
      await render(tool.metadata, '#/metadata?scope=user&status=decided&kind=no_date&search=fixture&offset=10&limit=10');
      assert(main.querySelector('.automatic-fills h2').textContent === t('meta.fields_to_write', { count: 3 }),
        'Metadata heading uses files instead of writable field count');
      assert(main.querySelector('.automatic-fills a').hasAttribute('href'), 'Writable automatic metadata preview is disabled');
      const reason = main.querySelector('tbody tr td');
      assert(reason.textContent === t('review.kind.no_date') && !reason.textContent.includes(t('review.status.decided')),
        'Decision status replaced the original reason');
      assert(main.querySelector('.review-decision').textContent.includes(t('review.status.decided')), 'Decided status is absent from Decision');
      assert(main.querySelector('.rows-per-page').value === '10' && main.querySelectorAll('tbody tr').length === 10 &&
        main.querySelector('tbody').textContent.includes('fixture-11.jpg'), 'URL page offset or row limit was not reconstructed');
      assert(main.querySelector('tbody td [title="' + t('review.no_reliable_date') + '"]')?.textContent === '—',
        'Missing organizing date lacks dash/tooltip');
      const tableStyle = getComputedStyle(main.querySelector('.review-queue .table-wrap'));
      assert(tableStyle.maxBlockSize === 'none' && tableStyle.overflowY === 'visible' &&
        getComputedStyle(main.querySelector('thead th')).position === (innerWidth <= 640 ? 'static' : 'sticky'),
        'Library table scroll or responsive heading behavior changed');
      assert([...main.querySelectorAll('thead th')].every(node => node.textContent.trim()), 'Metadata header is empty');
      const metadataSearch = main.querySelector('.review-queue input[type="search"]');
      const searchRequests = requests.filter((r) => r.path === '/api/review').length;
      metadataSearch.value = 'changed'; metadataSearch.dispatchEvent(new Event('input')); await sleep();
      assert(requests.filter((r) => r.path === '/api/review').length === searchRequests, 'Metadata search applies before Enter');
      metadataSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await sleep();
      assert(requests.filter((r) => r.path === '/api/review').at(-1).query.search === 'changed', 'Metadata search is not sent to the API');
      scenarios += 6;

      const itemLink = main.querySelector('tbody a');
      window.scrollTo(0, 200); await sleep();
      const savedScroll = window.scrollY;
      assert(savedScroll > 0, 'Metadata scroll fixture must be taller than the viewport');
      itemLink.click(); await sleep();
      const detailHash = location.hash;
      const returnHash = new URLSearchParams(detailHash.split('?')[1]).get('return');
      assert(returnHash.includes('status=decided') && returnHash.includes('kind=no_date') && returnHash.includes('search=changed') &&
        returnHash.includes('scope=user') && returnHash.includes('limit=10') &&
        new URLSearchParams(returnHash.split('?')[1]).get('scroll') === String(savedScroll), 'Detail return URL loses list filters, rows or scroll');
      await render(review.item, detailHash, ['1']);
      assert(main.querySelector('.detail-header button')?.textContent === t('review.list') &&
        main.querySelector('.detail-header').textContent.includes(file(1).name), 'Detail header lacks the list button or item name');
      assert(main.querySelectorAll('.review-actions > button').length === 2 &&
        main.querySelectorAll('.review-actions > details').length === 1 && !main.querySelector('.review-more').open,
        'Review has more than three main actions');
      assert([...main.querySelectorAll('.review-actions button')].every((node) => node.title), 'Review action effect tooltips are missing');
      assert(main.querySelector('.proposal-summary').textContent.includes('2020-01-02 03:04:05'), 'Date proposal is not visible at the top');
      main.querySelector('.review-proposal button').click();
      assert(main.querySelector('.organizing-date').value === '2020-01-02 03:04:05', 'Top Use Proposal does not set the organizing date');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert(location.hash === returnHash, 'Escape loses list filter URL');
      await render(tool.metadata, location.hash);
      assert(main.querySelector('.review-queue select').value === 'decided' &&
        main.querySelector('.review-queue input[type="search"]').value === 'changed' &&
        main.querySelector('.rows-per-page').value === '10' && window.scrollY === savedScroll, 'Open/Back loses committed filters, rows or scroll');
      resetPageFilters('metadata');
      await render(tool.metadata, '#/metadata?scope=user');
      assert(main.querySelector('.review-queue select').value === 'pending' &&
        main.querySelector('.review-queue input[type="search"]').value === '', 'Top menu entry does not reset filters');
      scenarios += 6;

      writableFields = 0; reviewFields = 0;
      await render(tool.metadata, '#/metadata?scope=user');
      assert(main.querySelector('.automatic-fills > p').textContent === t('meta.nothing_to_write'), 'Zero writable fields implies metadata will be completed');
      assertDisabled(main.querySelector('.automatic-fills a'), t('meta.nothing_to_write'));
      assertDisabled(buttonNamed('review.write_plan'), t('meta.nothing_to_write'));
      differentOrigin = true;
      await render(review.item, '#/metadata/review/1', ['1']);
      assert([...main.querySelectorAll('dt')].some((node) => node.textContent === t('review.file_origin')), 'Different original location was hidden');
      buttonNamed('review.skip').click(); await sleep();
      assert(requests.findLast((r) => r.path === '/api/review/1' && r.method === 'POST').body.action === 'skip', 'Postpone no longer preserves skip API semantics');
      scenarios += 3;

      writable = false;
      await render(tool.plan, '#/plans/1', ['1']);
      assertDisabled(buttonNamed('plan.confirm'), t('error.library_owner_only'));
      assert(main.querySelector('.detail-header button') && !main.querySelector('.back-link'), 'Plan still uses a standalone back link');
      await render(tool.organize, '#/organize?scope=all');
      for (const key of ['org.plan', 'org.recompute', 'org.discard']) assertDisabled(buttonNamed(key), t('error.library_owner_only'));
      scenarios += 3;

      await render(tool.report, '#/report?scope=user');
      assertDisabled(buttonNamed('report.undo_moves'), t('report.manifest_empty'));
      assertDisabled(buttonNamed('report.undo_metadata'), t('report.no_metadata_undo'));
      assertDisabled(buttonNamed('report.verify_start'), t('report.verify_no_sources'));
      assertDisabled(main.querySelector('a[download]'), t('report.manifest_empty'));
      assert(main.textContent.includes(t('report.no_operations')) && !main.textContent.includes(t('review.live_counts', {})),
        'Empty history shows metadata counters');
      assert(!main.textContent.includes(t('report.global_undo_note')) &&
        !main.textContent.includes(t('report.missing', { count: 0 })), 'History contains obsolete deferral or zero-missing warning');
      scenarios += 3;

      manifest = 39;
      await render(tool.report, '#/report?scope=all');
      assertDisabled(buttonNamed('report.undo_moves'), t('error.library_owner_only'));
      orphan = true; verification = true;
      await render(tool.report, '#/report?scope=all');
      assert(main.querySelector('a[download]').getAttribute('aria-disabled') === 'false' &&
        !buttonNamed('report.verify_start').disabled, 'Nonempty orphan manifest is incorrectly gated');
      assert(!buttonNamed('report.undo_moves').disabled, 'Admin cannot preview orphan manifest moves');
      assert(main.querySelectorAll('#operation-14').length === 1 && main.querySelector('.outside-sources #operation-14'),
        'Orphan operation is missing or duplicated in main history');
      assert([...main.querySelectorAll('h2')].filter((node) => node.textContent === t('report.operations')).length === 1,
        'History has more than one Operations section');
      const summary = main.querySelector('.verification-summary');
      assert(summary.textContent.includes('39') && summary.querySelector('a')?.getAttribute('href').includes('job_id=72'),
        'Last verification lacks its checked count or job link');
      const undo = main.querySelector('.outside-sources button');
      assert(!undo.disabled, 'Admin cannot preview orphan operation undo');
      undo.click(); await sleep();
      const undoRequest = requests.findLast((r) => r.path === '/api/undo/moves/plan');
      assert(undoRequest.body.job_id === 14 && undoRequest.body.outside_sources === true,
        'Per-operation undo does not send its guarded operation identity');
      await render(tool.report, '#/report?scope=all');
      buttonNamed('report.undo_moves').click(); await sleep();
      const generalUndo = requests.findLast((r) => r.path === '/api/undo/moves/plan');
      assert(generalUndo.body.outside_sources === true && !generalUndo.body.job_id,
        'General orphan-only undo includes current foreign libraries');
      await render(tool.report, '#/report?scope=user&status=done&search=fixture');
      const operationOpen = main.querySelector('#operation-33 a');
      operationOpen.click(); await sleep();
      const jobHash = location.hash;
      const historyReturn = new URLSearchParams(jobHash.split('?')[1]).get('return');
      await render(tool.jobs, jobHash);
      assert(main.querySelector('.detail-header button').textContent === t('review.list') &&
        main.querySelector('.detail-header button').title === t('review.back_to_list'), 'History operation Open lacks its contextual list button');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert(location.hash === historyReturn && location.hash.includes('status=done') && location.hash.includes('search=fixture'),
        'History operation Open/Back loses committed filters');
      scenarios += 9;

      for (const code of ['en', 'it', 'es', 'fr', 'de', 'pt-BR', 'zh-Hans', 'ja', 'ru', 'ar']) {
        await setLanguage(code);
        for (const key of ['library.file_search', 'library.show_all', 'library.assign_sources', 'review.no_reliable_date',
          'review.effect.save_next', 'review.effect.postpone', 'meta.nothing_to_write', 'report.manifest_empty', 'report.outside_sources']) {
          assert(t(key) && t(key) !== key, 'Missing library translation: ' + code + '/' + key);
        }
        assert(!/\{\w+\}/.test(t('meta.fields_to_write', { count: 3 })), 'Unresolved field-count plural: ' + code);
        scenarios++;
      }
      return { scenarios };
    } finally {
      handle?.destroy();
      stopPolling();
      review.clearPreviewCache();
      window.fetch = originalFetch;
      localStorage.removeItem('tc-scope:' + state.user.id);
      await setLanguage('en');
    }
  });
}

if (typeof process !== 'undefined' && process.argv[1] &&
    import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const { createServer } = await import('node:http');
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { resolve, extname } = await import('node:path');
  const frontend = fileURLToPath(new URL('../frontend/', import.meta.url));
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (path === '/') {
      response.setHeader('Content-Type', 'text/html');
      response.end('<!doctype html><html><head><link rel="stylesheet" href="/static/css/app.css"></head><body><main></main></body></html>');
      return;
    }
    const file = resolve(frontend, '.' + path.replace(/^\/api\/locales\/([^/]+)$/, '/locales/$1.json'));
    if (!file.startsWith(frontend)) { response.writeHead(403).end(); return; }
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
        await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        const result = await runRc17LibraryRegressions(page);
        scenarios += result.scenarios;
        console.log(JSON.stringify({ theme, width, ...result }));
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({ library_dom_scenarios: scenarios }));
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
