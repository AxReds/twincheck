// Focused native-DOM Home, System, formatting and login-spacing regressions.
// Run with PLAYWRIGHT_ENTRY pointing to the installed Playwright index.mjs.
export async function runRc17HomeRegressions(page) {
  return page.evaluate(async () => {
    const assert = (value, message) => { if (!value) throw new Error(message); };
    const { renderDashboard } = await import('/static/js/dashboard.js');
    const { renderSystem } = await import('/static/js/system.js');
    const { renderLogin } = await import('/static/js/views/login.js');
    const { setLanguage, t, fmt } = await import('/static/js/i18n.js');
    const { setThemeUser } = await import('/static/js/theme.js');
    await setLanguage('en');
    const main = document.querySelector('main');
    const originalFetch = window.fetch;
    const requests = [];
    const disk = { device: 1, total: 1024 ** 3, used: 512 * 1024 ** 2, free: 512 * 1024 ** 2, reserved: 0 };
    const system = {
      cpu: { cores: 4, load: [0.1, 0.2, 0.3], process: 1 },
      memory: {
        host: { used: 2 * 1024 ** 3, total: 8 * 1024 ** 3 },
        container: { used: 95 * 1024 ** 2, total: null, limit_status: 'unlimited', source: 'cgroup_v2' },
      },
      volumes: { data: disk, state: disk }, uptime: { system: 90000, app: 80000 },
      database: { connected: true, type: 'sqlite', schema_version: 6, size: 1024 },
      host: 'fixture-container', version: 'fixture', health: { status: 'ok' },
    };
    const library = {
      owner: 'fixture-owner', label: 'Fixture Library', library_label: 'Fixture Library',
      source_path: 'fixture', dest_path: 'fixture', same_volume: true,
      source_path_container: '/data/fixture', dest_path_container: '/data/fixture', same_as_source: true,
      source: disk, dest: disk, indexed_bytes: 1024,
      network: true,
    };
    const state = {
      user: { id: 'rc17-home-fixture', role: 'admin' },
      perms: { manage_users: true, see_all_sources: true }, locales: [],
    };
    const response = (scope) => ({
      scope, analysis_status: { exists: true }, files: { total: scope === 'all' ? 44 : 22, image: 22, video: 0 },
      duplicates: { groups: 1, recoverable: 1024 }, metadata: { pending: 2 }, preview: null,
      years: [{ year: '2026', media_kind: 'image', n: 22 }], undated: 0,
      types: [{ type: 'JPG', n: 22 }], operations: [], cameras: [], jobs: {},
      libraries: [library], data_volume: disk,
      users: { total: 2, active: 2, disabled: 0, failed_24h: 0 }, system,
    });
    window.fetch = async (input, options) => {
      const url = new URL(String(input), location.origin);
      if (url.pathname === '/api/me/preferences') {
        const { key, value } = JSON.parse(options.body);
        state.user.preferences ||= {};
        state.user.preferences[key] = value;
        return new Response(JSON.stringify({ ok: true, key, value }));
      }
      if (url.pathname !== '/api/dashboard') return originalFetch(input, options);
      requests.push(url);
      return new Response(JSON.stringify(response(url.searchParams.get('scope'))), {
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const waitFor = async (condition) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('Dashboard did not finish its scoped refresh');
    };
    const scopedLinks = (scope) => [...main.querySelectorAll('.dashboard-kpi a, .dashboard-card > a')]
      .filter((link) => !link.hash.startsWith('#/admin/'))
      .every((link) => new URLSearchParams(link.hash.split('?')[1]).get('scope') === scope);
    let handle;
    let scenarios = 0;
    try {
      localStorage.removeItem('tc-scope:' + state.user.id);
      location.hash = '#/home';
      handle = await renderDashboard(main, state, () => null);
      const root = main.querySelector('.dashboard');
      const rows = [...root.children].filter((node) =>
        node.matches('.dashboard-four,.dashboard-resources,.system-section'));
      assert(rows.length === 4 && rows[0].querySelectorAll('.dashboard-kpi').length === 4, 'KPI row must be first');
      assert([...rows[1].querySelectorAll('h2')].map((node) => node.textContent).join('|') ===
        ['dashboard.years', 'dashboard.types', 'dashboard.operations', 'dashboard.cameras'].map(t).join('|'),
      'Statistics must be one row in the approved order');
      assert([...rows[2].querySelectorAll('h2')].map((node) => node.textContent).join('|') ===
        ['dashboard.libraries', 'nav.jobs', 'admin.users'].map(t).join('|'), 'Resource row order is wrong');
      assert(!rows[2].querySelector(':scope > h2') && rows[2].children.length === 3, 'Resource row must be untitled');
      assert(rows[3].matches('.system-section') && rows[3].firstElementChild.textContent === t('dashboard.system'),
        'Admin System section must follow resources');
      assert(![...main.querySelectorAll('.dashboard-card > h2')].some((node) => node.textContent === t('dashboard.system')),
        'Small System card must not return');
      assert(main.querySelector('.library-scope')?.value === 'all' && requests.at(-1).searchParams.get('scope') === 'all',
        'Administrator Home must default to All Sources');
      assert(scopedLinks('all'), 'Every Home tool link must keep All Sources, including Organize');
      assert(!main.querySelector('.library-block .library-disk-usage'), 'Same-disk library details repeat storage');
      assert(main.querySelector('.dashboard-resources .network-disk')?.textContent === t('disk.network_note'),
        'Libraries hides the network-disk note while Details is closed');
      assert(!main.querySelector('.dashboard-resources > .dashboard-card').textContent.includes(t('dashboard.same_disk')),
        'Network moves are incorrectly advertised as instant');
      const details = main.querySelector('.library-block .kv');
      assert([...details.querySelectorAll('dt')].find((node) => node.textContent === t('header.source'))
        .nextElementSibling.textContent === '/data/fixture', 'Library Details must show the full container source path');
      assert([...details.querySelectorAll('dt')].find((node) => node.textContent === t('header.destination'))
        .nextElementSibling.textContent === t('admin.src_dest_same'), 'Unchanged destination must say Same as source');
      scenarios += 4;

      const scope = main.querySelector('.library-scope');
      scope.value = 'user';
      scope.dispatchEvent(new Event('change'));
      await waitFor(() => main.querySelector('.dashboard-kpi .kpi-number')?.textContent === '22');
      assert(scopedLinks('user'), 'Choosing My Sources did not refetch private data and links');
      scope.value = 'all';
      scope.dispatchEvent(new Event('change'));
      await waitFor(() => main.querySelector('.dashboard-kpi .kpi-number')?.textContent === '44');
      assert(requests.at(-1).searchParams.get('scope') === 'all' && scopedLinks('all'), 'Scope change did not refetch scoped data/links');
      assert(new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'all', 'Home Scope is not in its URL');
      assert(localStorage.getItem('tc-scope:' + state.user.id) === 'all', 'Home must use the shared persisted Scope');
      handle.destroy();
      handle = await renderDashboard(main, state, () => null);
      assert(main.querySelector('.library-scope').value === 'all', 'Reopening Home lost Scope');
      scenarios += 3;

      const storageCard = [...main.querySelectorAll('.system-card')].find((node) =>
        node.querySelector('h3').textContent === t('system.storage'));
      assert(storageCard.querySelectorAll('progress').length === 1 &&
        storageCard.textContent.includes('/data · /state'), 'Same disk must have one storage bar');
      const containerBar = [...main.querySelectorAll('.system-bar')].find((node) =>
        node.querySelector('strong').textContent === t('system.container'));
      assert(containerBar.querySelector('p').textContent === fmt.bytes(95 * 1024 ** 2) + ' · no limit' &&
        !containerBar.querySelector('progress'), 'Unlimited container must show actual usage and no host limit');
      const database = [...main.querySelectorAll('.system-card')].find((node) =>
        node.querySelector('h3').textContent === t('header.database'));
      assert([...database.querySelectorAll('dt')].some((node) => node.textContent === 'Status') &&
        !database.textContent.includes('ConnectedConnected'), 'Database needs Status: Connected');
      assert(getComputedStyle(main.querySelector('.system-cards')).alignItems === 'start' &&
        getComputedStyle(storageCard.querySelector('h3')).marginBlockStart === '0px',
      'System cards retain artificial empty space');
      scenarios += 4;

      const separate = renderSystem({ ...system, volumes: { data: disk, state: { ...disk, device: 2 } } });
      assert([...separate.querySelectorAll('.system-card')].find((node) =>
        node.querySelector('h3').textContent === t('system.storage')).querySelectorAll('progress').length === 2,
      'Different disks need separate bars');
      const fallback = renderSystem({
        ...system, memory: { ...system.memory, container: { used: 1024, total: null, source: 'process', limit_status: 'unavailable' } },
      });
      assert(fallback.textContent.includes(t('system.process_memory')) &&
        fallback.textContent.includes(t('system.container_unavailable')) &&
        !fallback.textContent.includes(t('system.no_limit')), 'Process fallback must not masquerade as container/host usage');
      const unavailable = renderSystem({ ...system, memory: { host: system.memory.host, container: { source: 'unavailable' } } });
      assert(!unavailable.textContent.includes('no limit'), 'Unavailable is not unlimited');
      scenarios += 2;

      handle.destroy();
      library.dest = { ...disk, device: 2 };
      library.same_volume = false;
      library.same_as_source = false;
      library.dest_path = 'organized';
      library.dest_path_container = '/data/organized';
      handle = await renderDashboard(main, state, () => null);
      assert(main.querySelectorAll('.library-block .library-disk-usage').length === 1, 'Different-disk details need storage line');
      assert([...main.querySelectorAll('.library-block .kv dt')].find((node) => node.textContent === t('header.destination'))
        .nextElementSibling.textContent === '/data/organized', 'Separate destination needs its full container path');
      handle.destroy();
      location.hash = '#/home';
      const base = { ...state, user: { id: 'rc17-base-fixture', role: 'user' }, perms: {} };
      handle = await renderDashboard(main, base, () => null);
      assert(!main.querySelector('.library-scope,.scope-controls,.system-section') &&
        ![...main.querySelectorAll('.dashboard-card > h2')].some((node) => node.textContent === t('admin.users')),
      'Base Home must not show Scope, Users, or System even with an overbroad response');
      const resources = main.querySelector('.dashboard-resources');
      assert(resources.classList.contains('dashboard-two') && resources.children.length === 2, 'Base resource row must have two equal cards');
      assert(main.textContent.includes('No operations yet.') && !main.textContent.includes('in this scope'), 'Base empty operations wording regressed');
      assert(requests.at(-1).searchParams.get('scope') === 'user', 'Base Home must request own data');
      assert(main.scrollWidth <= main.clientWidth, 'Home leaves viewport');
      scenarios += 3;
      handle.destroy();
      handle = null;

      for (const language of ['en', 'it', 'es', 'fr', 'de', 'pt-BR', 'zh-Hans', 'ja', 'ru', 'ar']) {
        await setLanguage(language);
        for (const value of [
          fmt.bytes(1), fmt.bytes(512), fmt.bytes(1024), fmt.bytes(95 * 1024 ** 2),
          fmt.unit(3.2, 'millisecond'), fmt.percent(43),
          fmt.number(2, { style: 'unit', unit: 'gigabyte' }),
        ]) assert(!/\p{N}[ \t]+(?=[\p{L}%])/u.test(value), language + ' breaks a number from its unit: ' + value);
        assert(!/\p{N}[ \t]+(?=\p{L})/u.test(fmt.duration(90060)), language + ' breaks a duration unit');
        assert(t('system.no_limit') !== '…' && t('system.status') !== '…', 'Missing System translation: ' + language);
      }
      scenarios += 10;

      await setLanguage('en');
      setThemeUser(null);
      renderLogin(main, { locales: [], boot: { login_version: 'fixture' } }, () => {});
      const brand = main.querySelector('.login-brand');
      const heading = brand.querySelector('h1').getBoundingClientRect();
      const tagline = brand.querySelector('.login-tagline').getBoundingClientRect();
      const title = main.querySelector('.login-title').getBoundingClientRect();
      const authHead = main.querySelector('.auth-head').getBoundingClientRect();
      const submit = main.querySelector('[type="submit"]').getBoundingClientRect();
      const note = main.querySelector('.login-http-note').getBoundingClientRect();
      const version = main.querySelector('.login-version').getBoundingClientRect();
      assert(tagline.top - heading.bottom <= 4 && tagline.top >= heading.bottom, 'Tagline is not directly below the name');
      assert(title.top - authHead.bottom <= 20, 'Tagline to Sign In has excessive spacing');
      assert(note.top - submit.bottom <= 16 && version.top - note.bottom <= 12, 'Login footer spacing is too large');
      assert(document.activeElement.matches('[autocomplete="username"]'), 'Spacing change lost immediate username focus');
      scenarios += 2;
      return { scenarios };
    } finally {
      handle?.destroy();
      window.fetch = originalFetch;
      localStorage.removeItem('tc-scope:' + state.user.id);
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
      response.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' }[extname(file)] || 'application/octet-stream');
      response.end(await readFile(file));
    } catch (error) { response.writeHead(404).end(); }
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
        const result = await runRc17HomeRegressions(page);
        scenarios += result.scenarios;
        console.log(JSON.stringify({ theme, width, ...result }));
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({ home_system_dom_scenarios: scenarios }));
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
