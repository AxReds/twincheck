import { h, mount, table, instant, dataView } from './dom.js';
import { t, fmt } from './i18n.js';
import { get } from './api.js';
import { poll, kv, refreshBlocked } from './components.js';
import { icon } from './icons.js';

export function analysisNotice(status) {
  return h('div', { class: 'notice analysis-needed', role: 'status' },
    h('strong', {}, h('span', { class: 'warning-icon', 'aria-hidden': 'true' }, '⚠'), ' ', t('dashboard.analysis_needed')),
    h('p', {}, t('analysis.reason.' + (status.reason || 'never_analyzed'))),
    h('a', { class: 'btn', href: '#/analyze' }, t('scan.analyze_library')));
}

export function emptyState(key = 'dashboard.empty') {
  return h('div', { class: 'dashboard-empty' }, icon('folder-search'), h('p', {}, t(key)));
}

function svg(tag, attrs, children = []) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  for (const child of children) el.append(child instanceof Node ? child : document.createTextNode(child));
  return el;
}

function yearChart(rows, undated) {
  if (!rows.length) return h('div', {}, emptyState('dashboard.no_years'),
    h('p', { class: 'hint' }, t('dashboard.undated', { count: undated })));
  const years = [...new Set(rows.map((row) => row.year))];
  const maximum = Math.max(...rows.map((row) => row.n), 1);
  const width = Math.max(260, 65 + years.length * 52);
  const axisWidth = Math.max(55, fmt.number(maximum).length * 8 + 12);
  const plotWidth = width - axisWidth - 15;
  const bars = [];
  for (let tick = 0; tick <= 4; tick++) {
    const value = Math.round(maximum * tick / 4);
    if (tick && value === Math.round(maximum * (tick - 1) / 4)) continue;
    const y = 180 - value / maximum * 160;
    bars.push(svg('line', { x1: axisWidth, x2: width - 15, y1: y, y2: y, class: 'chart-grid' }));
    bars.push(svg('text', { x: axisWidth - 8, y: y + 4, 'text-anchor': 'end', class: 'chart-axis-label' }, [fmt.number(value)]));
  }
  years.forEach((year, index) => {
    const step = plotWidth / years.length;
    const x = axisWidth + index * step;
    for (const [kind, shift] of [['image', 0], ['video', 1]]) {
      const n = rows.find((row) => row.year === year && row.media_kind === kind)?.n || 0;
      const height = n / maximum * 160;
      bars.push(svg('rect', { x: x + step * (0.15 + shift * 0.35), y: 180 - height,
        width: step * 0.3, height, class: 'chart-' + kind },
      [svg('title', {}, [`${year} · ${t('file.kind.' + kind)}: ${fmt.number(n)}`])]));
    }
    bars.push(svg('text', { x: x + step / 2, y: 210, 'text-anchor': 'middle', class: 'chart-label' }, [year]));
  });
  const chart = svg('svg', { viewBox: `0 0 ${width} 240`, role: 'img', 'aria-label': t('dashboard.years'), class: 'dashboard-chart' }, bars);
  chart.style.minInlineSize = width + 'px';
  return h('div', {}, h('div', { class: 'chart-scroll', tabindex: '0', role: 'region', 'aria-label': t('dashboard.years') }, chart),
    h('p', { class: 'chart-legend' }, h('span', { class: 'legend-image' }, t('file.kind.image')), ' · ',
      h('span', { class: 'legend-video' }, t('file.kind.video'))),
    h('details', {}, h('summary', {}, t('dashboard.chart_data')),
      table(['dashboard.year', 'report.col_kind', 'report.col_count'], rows.map((row) => h('tr', {},
        h('td', {}, row.year), h('td', {}, t('file.kind.' + row.media_kind)), h('td', {}, fmt.number(row.n)))))),
    h('p', { class: 'hint' }, t('dashboard.undated', { count: undated })));
}

function typeChart(rows) {
  rows = rows.filter((row) => row.n > 0);
  if (!rows.length) return emptyState();
  const total = rows.reduce((sum, row) => sum + row.n, 0);
  let start = -Math.PI / 2;
  const slices = rows.map((row, index) => {
    const label = row.type === 'Other' ? t('dashboard.other') : row.type;
    const title = svg('title', {}, [label + ': ' + fmt.percent(row.n / total * 100)]);
    if (rows.length === 1) return svg('circle', { cx: 100, cy: 100, r: 57.5, class: 'chart-type-' + index }, [title]);
    const angle = row.n / total * 2 * Math.PI;
    const end = start + Math.min(angle, 2 * Math.PI - 0.0001);
    const point = (a) => `${100 + 75 * Math.cos(a)},${100 + 75 * Math.sin(a)}`;
    const path = `M ${point(start)} A 75 75 0 ${angle > Math.PI ? 1 : 0} 1 ${point(end)} L ${100 + 40 * Math.cos(end)},${100 + 40 * Math.sin(end)} A 40 40 0 ${angle > Math.PI ? 1 : 0} 0 ${100 + 40 * Math.cos(start)},${100 + 40 * Math.sin(start)} Z`;
    start = end;
    return svg('path', { d: path, class: 'chart-type-' + index }, [title]);
  });
  return h('div', {}, svg('svg', { viewBox: '0 0 200 200', role: 'img', 'aria-label': t('dashboard.types'), class: 'dashboard-donut' }, slices),
    h('ul', { class: 'chart-legend' }, rows.map((row, index) => h('li', {},
      h('span', { class: 'type-swatch chart-type-' + index, 'aria-hidden': 'true' }), ' ',
      row.type === 'Other' ? t('dashboard.other') : row.type, ': ', fmt.number(row.n), ' · ', fmt.percent(row.n / total * 100)))));
}

export async function renderDashboard(main, state, noSources) {
  const content = h('div', { class: 'dashboard' });
  const update = dataView(content);
  let refreshedAt = -Infinity;
  let previousReady = null;
  mount(main, h('h1', {}, t('home.title')), h('p', { class: 'intro' }, t('home.intro')), content);
  const load = async () => {
    if (Date.now() - refreshedAt < 30000) return;
    refreshedAt = Date.now();
    const data = await get('/api/dashboard');
    if (!content.isConnected || [...content.querySelectorAll('.dashboard-card')].some((card) => refreshBlocked(card))) return;
    update(data, () => {
      const status = data.analysis_status;
      const ready = status.exists;
      const guideOpen = previousReady === ready ? content.querySelector('.how-it-works')?.open : !ready;
      previousReady = ready;
      const scope = data.scope === 'all' ? h('p', { class: 'dashboard-scope' }, t('dashboard.all_libraries')) : null;
      const scopeQuery = data.scope === 'all' ? '?scope=all' : '';
      const panel = (key, body, href = null, linkKey = 'dashboard.details', libraryScope = true) => h('section', { class: 'card dashboard-card' },
        h('h2', {}, t(key)), libraryScope ? scope?.cloneNode(true) : null, body, href ? h('a', { href }, t(linkKey)) : null);
      const tile = (key, value, detail, color, name, href, linkKey) => h('section', { class: 'dashboard-kpi ' + color },
        icon(name), h('div', { class: 'kpi-number' }, ready ? value : '—'), h('h2', {}, t(key)),
        scope?.cloneNode(true), h('p', {}, ready ? detail : t('dashboard.no_data')),
        h('a', { href }, t(linkKey), ' →'));
      const libraries = data.libraries;
      const volume = data.data_volume;
      const libraryBody = libraries.length ? [
        h('p', {}, t('dashboard.libraries_disks', { libraries: libraries.length,
          disks: new Set(libraries.map((library) => library.source.device ?? library.source.mount_point)).size })),
        h('p', {}, '/data · ', fmt.bytes(volume.used), ' / ', fmt.bytes(volume.total)),
        volume.total ? h('progress', { max: volume.total, value: volume.used, 'aria-label': t('header.data'),
          class: volume.level === 'critical' ? 'crit' : volume.level === 'warning' ? 'warn' : '' }) : null,
        h('p', {}, t(libraries.every((library) => library.same_volume === true) ? 'dashboard.same_disk' :
          libraries.some((library) => library.same_volume === false) ? 'dashboard.different_disks' : 'common.na')),
        h('details', { class: 'library-details' }, h('summary', {}, t('dashboard.details')),
          table(['dashboard.library', 'admin.col_user', 'header.source', 'header.destination', 'dashboard.free', 'dashboard.same_disk_label', 'dashboard.indexed_size'],
            libraries.map((library) => h('tr', {}, h('td', {}, library.label), h('td', {}, library.owner),
              h('td', {}, h('code', {}, library.source_path)), h('td', {}, h('code', {}, library.dest_path)),
              h('td', { class: library.dest.level === 'critical' ? 'crit' : library.dest.level === 'warning' ? 'warn' : '' }, fmt.bytes(library.dest.free)),
              h('td', {}, t(library.same_volume === null ? 'common.na' : library.same_volume ? 'common.yes' : 'common.no')),
              h('td', {}, library.indexed_bytes == null ? '—' : fmt.bytes(library.indexed_bytes)))))),
      ] : emptyState('dashboard.no_libraries');
      const jobBody = [
        h('dl', { class: 'dashboard-counters' }, ['running', 'queued', 'paused', 'failed'].map((key) => [
          h('dt', {}, t('job.status.' + key)), h('dd', {}, fmt.number(data.jobs[key] || 0))])),
        h('p', {}, t('dashboard.completed_24h', { count: data.jobs.completed_24h || 0 })),
      ];
      const system = data.system;
      const userBody = data.users ? kv([['dashboard.users_total', fmt.number(data.users.total)],
        ['dashboard.users_active', fmt.number(data.users.active)], ['dashboard.users_disabled', fmt.number(data.users.disabled)],
        ['dashboard.failed_24h', fmt.number(data.users.failed_24h)]]) : null;
      return [
        status.no_sources ? noSources(state) : !ready ? analysisNotice(status) : null,
        h('div', { class: 'dashboard-four' },
          tile('dashboard.files', fmt.number(data.files.total), t('dashboard.media', data.files), 'blue', 'folder-search', '#/analyze' + scopeQuery, 'nav.scan'),
          tile('dashboard.duplicates', fmt.number(data.duplicates.groups), t('dashboard.freed', { size: fmt.bytes(data.duplicates.recoverable) }),
            'red', 'copy', '#/duplicates' + scopeQuery, 'dashboard.review_duplicates'),
          tile('dashboard.metadata', fmt.number(data.metadata?.pending), t('dashboard.decisions', { decided: data.metadata?.decided || 0, flagged: data.metadata?.needs_recheck || 0 }),
            'amber', 'file-text', '#/metadata' + scopeQuery, 'dashboard.review_metadata'),
          tile('dashboard.ready', data.preview ? fmt.number(data.preview.count) : '—', data.preview ? t('dashboard.preview_ready') : t('dashboard.no_preview'),
            'green', 'folder-tree', data.preview ? '#/plans/' + data.preview.id + '?status=planned' : '#/organize', 'dashboard.open_preview')),
        h('div', { class: 'dashboard-four' }, panel('dashboard.libraries', libraryBody),
          panel('nav.jobs', jobBody, '#/jobs?status=all', 'dashboard.all_jobs'),
          data.users && state.perms.manage_users ? panel('admin.users', userBody, '#/admin/users', 'dashboard.details', false) : null,
          system && state.perms.manage_users ? panel('dashboard.system', kv([['header.host', system.host],
            ['header.cpu', t('header.cpu_value', { cores: system.cpu.cores, pct: fmt.percent(system.cpu.percent) })],
            ['header.memory', fmt.bytes(system.memory.used) + ' / ' + fmt.bytes(system.memory.total)],
            ['header.database', t('db.type.' + system.database.type)], ['header.uptime', fmt.duration(system.uptime.container)],
            ['dashboard.version', system.version]]), null, 'dashboard.details', false) : null),
        h('div', { class: 'dashboard-two' }, panel('dashboard.years', ready ? yearChart(data.years, data.undated) : emptyState()),
          panel('dashboard.types', ready ? typeChart(data.types) : emptyState())),
        h('div', { class: 'dashboard-two' },
          panel('dashboard.operations', data.operations.length ? table(['dashboard.operation_id', 'report.col_kind', 'report.col_count', 'admin.col_user', 'logs.col_time'],
            data.operations.map((operation) => h('tr', {}, h('td', {}, operation.job_id), h('td', {}, t('report.operation.' + operation.action)),
              h('td', {}, fmt.number(operation.n)), h('td', {}, operation.user), h('td', {}, instant(operation.date))))) : emptyState('dashboard.no_operations'), '#/report', 'nav.report'),
          panel('dashboard.cameras', ready && data.cameras.length ? h('ul', { class: 'camera-list' }, data.cameras.map((camera) =>
            h('li', {}, h('span', {}, [camera.make, camera.model].filter(Boolean).join(' ')), ' · ', fmt.number(camera.n),
              h('progress', { max: Math.max(...data.cameras.map((row) => row.n)), value: camera.n, 'aria-label': [camera.make, camera.model].join(' ') })))) : emptyState(ready ? 'dashboard.no_cameras' : 'dashboard.empty'))),
        h('details', { class: 'panel how-it-works', open: guideOpen }, h('summary', {}, t('dashboard.how')),
          h('ol', { class: 'flow' }, ['scan', 'duplicates', 'metadata', 'organize', 'report'].map((step) =>
            h('li', {}, h('a', { href: '#/' + (step === 'scan' ? 'analyze' : step) }, t('nav.' + step)), h('p', {}, t('home.step_' + step)))))),
      ];
    });
  };
  await load();
  return { destroy: poll(load, 30000) };
}
