import { h, mount, table, instant, dataView, svg, field, toast, warningIcon } from './dom.js';
import { t, fmt } from './i18n.js';
import { get } from './api.js';
import { poll, kv, libraryScope, jobLabel, inlineNote, pageHeader } from './components.js';
import { icon } from './icons.js';
import { renderSystem } from './system.js';

let snapshotRead = Promise.resolve();
function readSnapshot(scope, current) {
  const start = () => {
    if (!current()) throw new DOMException('dashboard_view_changed', 'AbortError');
    return get('/api/dashboard?scope=' + scope, { retainRead: true });
  };
  // Finish a bounded DB-only read before the next view starts another snapshot.
  const next = snapshotRead.then(start, start);
  snapshotRead = next;
  return next;
}

export function analysisNotice(status) {
  const note = inlineNote(
    h('span', {}, warningIcon(), ' ', t('dashboard.analysis_needed'),
      ' · ', t('analysis.reason.' + (status.reason || 'never_analyzed'))),
    h('a', { class: 'btn secondary small', href: '#/analyze' }, t('scan.analyze_library')));
  note.classList.add('analysis-needed');
  return note;
}

export function emptyState(key = 'dashboard.empty') {
  return h('div', { class: 'dashboard-empty' }, icon('folder-search'), h('p', {}, t(key)));
}

export function cameraName(make, model) {
  make = (make || '').trim();
  model = (model || '').trim();
  return make && model.toLocaleLowerCase().startsWith(make.toLocaleLowerCase()) ? model : [make, model].filter(Boolean).join(' ');
}

function diskUsage(volume, label = '/data') {
  return [
    h('p', { class: 'library-disk-usage' }, label, ' · ', t('disk.usage', {
      used: fmt.bytes(volume.used), free: fmt.bytes(volume.free), total: fmt.bytes(volume.total),
    })),
    volume.reserved > 0 ? h('p', { class: 'hint' }, t('disk.reserved', { size: fmt.bytes(volume.reserved) })) : null,
  ];
}

function yearChart(rows, undated, availableWidth) {
  if (!rows.length) return h('div', {}, emptyState('dashboard.no_years'),
    h('p', { class: 'hint' }, t('dashboard.undated', { count: undated })));
  const years = [...new Set(rows.map((row) => row.year))];
  const largest = Math.max(...rows.map((row) => row.n), 1);
  const unit = 10 ** Math.floor(Math.log10(largest / 4));
  const step = Math.max(1, [1, 2, 5, 10].find((factor) => factor * unit >= largest / 4) * unit);
  const maximum = Math.ceil(largest / step) * step;
  const width = Math.max(260, availableWidth, 65 + years.length * 52);
  const axisWidth = Math.max(55, fmt.number(maximum).length * 8 + 12);
  const plotWidth = width - axisWidth - 15;
  const bars = [];
  for (let value = 0; value <= maximum; value += step) {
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
  const chart = svg('svg', { viewBox: `0 0 ${width} 240`, preserveAspectRatio: 'none', role: 'img', 'aria-label': t('dashboard.years'), class: 'dashboard-chart' }, bars);
  chart.style.minInlineSize = width + 'px';
  return h('div', {}, h('div', { class: 'chart-scroll', tabindex: '0', role: 'region', 'aria-label': t('dashboard.years') }, chart),
    h('p', { class: 'chart-legend' }, h('span', { class: 'legend-image' }, t('dashboard.photos')), ' · ',
      h('span', { class: 'legend-video' }, t('dashboard.videos'))),
    h('details', { class: 'year-chart-data' }, h('summary', {}, t('dashboard.chart_data')),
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
  const scopeSelect = state.perms.see_all_sources ? libraryScope(state, 'home') : null;
  const selectedScope = () => scopeSelect?.value === 'all' ? 'all' : 'user';
  const isAdmin = Boolean(state.perms.manage_users);
  const content = h('div', { class: 'dashboard' });
  const update = dataView(content);
  let refreshedAt = -Infinity;
  let previousReady = null;
  let latestData = null;
  let requestId = 0;
  const disclosures = new Map();
  const snapshots = new Map();
  const disclosureSelectors = ['.year-chart-data', '.library-details', '.how-it-works'];
  const notes = h('div', { class: 'page-notes' });
  mount(main, pageHeader({ scope: scopeSelect ? field('library.scope', scopeSelect) : null, notes }), content);
  const draw = (data) => {
    if (!content.isConnected) return;
    for (const selector of disclosureSelectors) {
      const details = content.querySelector(selector);
      if (details) disclosures.set(selector, details.open);
    }
    const columns = innerWidth > 1100 ? 4 : innerWidth > 600 ? 2 : 1;
    const chartWidth = Math.floor((content.clientWidth - (columns - 1) * 16) / columns - 25);
    const render = (data, measuring = false) => {
      const status = data.analysis_status;
      if (!measuring) mount(notes, status.no_sources ? noSources(state, 'home') : !status.exists ? analysisNotice(status) : null);
      const ready = status.exists;
      const guideOpen = previousReady === ready ? content.querySelector('.how-it-works')?.open : !ready;
      if (!measuring) previousReady = ready;
      const scope = h('p', { class: 'dashboard-scope' }, t(data.scope === 'all' ? 'dashboard.all_libraries' : 'dup.scope_user'));
      const scopeQuery = '?scope=' + data.scope;
      const panel = (key, body, href = null, linkKey = 'dashboard.details') => h('section', { class: 'card dashboard-card' },
        h('h2', {}, t(key)), key === 'admin.users' ? null : scope.cloneNode(true), body, href ? h('a', { href }, t(linkKey)) : null);
      const tile = (key, value, detail, color, name, href, linkKey) => h('section', { class: 'dashboard-kpi ' + color },
        icon(name), h('div', { class: 'kpi-number' }, ready ? value : '—'), h('h2', {}, t(key)),
        scope?.cloneNode(true), h('p', {}, ready ? detail : t('dashboard.no_data')),
        h('a', { href }, t(linkKey), ' →'));
      const libraries = data.libraries;
      const volume = data.data_volume;
      const libraryBody = libraries.length ? [
        h('p', {}, t('dashboard.libraries_disks', { libraries: libraries.length,
          disks: new Set(libraries.map((library) => library.source.device ?? library.source.mount_point)).size })),
        diskUsage(volume),
        volume.total ? h('progress', { max: volume.total, value: volume.used, 'aria-label': t('header.data'),
          class: volume.level === 'critical' ? 'crit' : volume.level === 'warning' ? 'warn' : '' }) : null,
        !libraries.some((library) => library.network) || libraries.some((library) => library.same_volume === false)
          ? h('p', {}, t(libraries.every((library) => library.same_volume === true) ? 'dashboard.same_disk' :
            libraries.some((library) => library.same_volume === false) ? 'dashboard.different_disks' : 'common.na')) : null,
        libraries.some((library) => library.network) ? h('p', { class: 'muted network-disk' }, t('disk.network_note')) : null,
        h('details', { class: 'library-details' }, h('summary', {}, t('dashboard.details')),
          libraries.map((library) => h('section', { class: 'library-block' },
            h('h3', {}, library.library_label || (library.label.startsWith(library.owner + ': ') ?
              library.label.slice(library.owner.length + 2) : library.label)),
            library.network ? h('p', { class: 'muted network-disk' }, t('disk.network_note')) : null,
            kv([['admin.col_user', library.owner], ['header.source', h('code', {}, library.source_path_container || library.source_path)],
              ['header.destination', library.same_as_source || (library.same_as_source == null && library.source_path === library.dest_path)
                ? t('admin.src_dest_same') : h('code', {}, library.dest_path_container || library.dest_path)],
              ['dashboard.free', fmt.bytes(library.dest.free)],
              ['dashboard.same_disk_label', t(library.same_volume === null ? 'common.na' : library.same_volume ? 'common.yes' : 'common.no')],
              ['dashboard.indexed_size', library.indexed_bytes == null ? '—' : fmt.bytes(library.indexed_bytes)]]),
            (library.dest.device != null && volume.device != null
              ? library.dest.device !== volume.device : library.same_volume === false)
              ? diskUsage(library.dest, library.dest.mount_point || library.dest_path) : null))),
      ] : emptyState('dashboard.no_libraries');
      const jobBody = [
        h('dl', { class: 'dashboard-counters' }, ['running', 'queued', 'paused', 'failed'].map((key) => [
          h('dt', {}, t('job.status.' + key)), h('dd', {}, fmt.number(data.jobs[key] || 0))])),
        h('p', {}, t('dashboard.completed_24h', { count: data.jobs.completed_24h || 0 })),
      ];
      const system = isAdmin ? data.system : null;
      const userBody = isAdmin && data.users ? kv([['dashboard.users_total', fmt.number(data.users.total)],
        ['dashboard.users_active', fmt.number(data.users.active)], ['dashboard.users_disabled', fmt.number(data.users.disabled)],
        ['dashboard.failed_24h', fmt.number(data.users.failed_24h)]]) : null;
      return [
        h('div', { class: 'dashboard-four' },
          tile('dashboard.files', fmt.number(data.files.total), t('dashboard.media', data.files), 'blue', 'folder-search', '#/analyze' + scopeQuery, 'nav.scan'),
          tile('dashboard.duplicates', fmt.number(data.duplicates.groups), t('dashboard.freed', { size: fmt.bytes(data.duplicates.recoverable) }),
            'red', 'copy', '#/duplicates' + scopeQuery, 'dashboard.review_duplicates'),
          tile('dashboard.metadata', fmt.number(data.metadata?.pending), t('dashboard.decisions', { decided: data.metadata?.decided || 0, flagged: data.metadata?.needs_recheck || 0 }),
            'amber', 'file-text', '#/metadata' + scopeQuery, 'dashboard.review_metadata'),
          tile('dashboard.ready', data.preview ? fmt.number(data.preview.count) : '—', data.preview ? t('dashboard.preview_ready') : t('dashboard.no_preview'),
            'green', 'folder-tree', data.preview ? '#/plans/' + data.preview.id + '?status=planned&scope=' + data.scope
              : '#/organize' + scopeQuery, 'dashboard.open_preview')),
        h('div', { class: 'dashboard-four dashboard-statistics' },
          panel('dashboard.years', ready ? yearChart(data.years, data.undated, chartWidth) : emptyState()),
          panel('dashboard.types', ready ? typeChart(data.types) : emptyState()),
          panel('dashboard.operations', data.operations.length ? h('ul', { class: 'recent-operations' },
            data.operations.map((operation) => h('li', {},
              h('strong', {}, jobLabel({ id: operation.job_id,
                kind: { move: 'organize_apply', dup_move: 'dedupe_apply', metadata: 'metadata_apply' }[operation.action] })),
              h('span', { class: 'muted' }, t('progress.operation_units.files', { count: operation.n }), ' · ', operation.user, ' · ', instant(operation.date)))))
            : emptyState('dashboard.no_operations'), '#/report' + scopeQuery, 'nav.report'),
          panel('dashboard.cameras', ready && data.cameras.length ? h('ul', { class: 'camera-list' }, data.cameras.map((camera) =>
            h('li', {}, h('span', {}, cameraName(camera.make, camera.model)), ' · ', fmt.number(camera.n),
              h('progress', { max: Math.max(...data.cameras.map((row) => row.n)), value: camera.n, 'aria-label': cameraName(camera.make, camera.model) })))) : emptyState(ready ? 'dashboard.no_cameras' : 'dashboard.empty'))),
        h('div', { class: 'dashboard-resources ' + (isAdmin ? 'dashboard-three' : 'dashboard-two') },
          panel('dashboard.libraries', libraryBody),
          panel('nav.jobs', jobBody, '#/jobs' + scopeQuery + '&status=all', 'dashboard.all_jobs'),
          isAdmin ? panel('admin.users', userBody, '#/admin/users', 'dashboard.details') : null),
        system ? renderSystem(system) : null,
        h('details', { class: 'panel how-it-works', open: guideOpen }, h('summary', {}, t('dashboard.how')),
          h('p', { class: 'intro' }, t('home.intro')),
          h('ul', { class: 'flow' }, ['scan', 'duplicates', 'metadata', 'organize'].map((tool) =>
            h('li', {}, h('a', { href: '#/' + (tool === 'scan' ? 'analyze' : tool) + scopeQuery }, t('nav.' + tool)),
              ' ', h('span', { class: 'badge' }, t(tool === 'scan' ? 'tools.required_first' : 'tools.independent')),
              h('p', {}, t('home.step_' + tool))))),
          h('p', { class: 'tool-tip' }, t('tools.duplicates_first')),
          h('ul', { class: 'safety-facts' }, ['moved', 'overwrite', 'preview', 'undo'].map((fact) =>
            h('li', {}, h('strong', {}, t('tools.safety_' + fact)), ' · ', t('tools.safety_' + fact + '_help'))))),
      ];
    };
    update([data, content.clientWidth], () => render(data));
    for (const selector of disclosureSelectors) {
      const details = content.querySelector(selector);
      if (details && disclosures.has(selector)) details.open = disclosures.get(selector);
    }
    // Measure both scopes with disclosures closed; open cards must not stretch peers.
    const measurement = h('div', { class: 'dashboard-measure', 'aria-hidden': 'true', inert: true },
      [...snapshots.values()].map((snapshot) => h('div', { class: 'dashboard' }, render(snapshot, true))));
    measurement.style.inlineSize = content.clientWidth + 'px';
    content.after(measurement);
    const heights = new Map();
    for (const dashboard of measurement.children) {
      [...dashboard.querySelectorAll('.dashboard-four, .dashboard-resources, .system-cards')].forEach((row, index) => {
        const columns = getComputedStyle(row).gridTemplateColumns.split(' ').length;
        [...row.children].forEach((card, cardIndex) => {
          const key = index + ':' + Math.floor(cardIndex / columns);
          heights.set(key, Math.max(heights.get(key) || 0, card.getBoundingClientRect().height));
        });
      });
    }
    [...content.querySelectorAll('.dashboard-four, .dashboard-resources, .system-cards')].forEach((row, index) => {
      const columns = getComputedStyle(row).gridTemplateColumns.split(' ').length;
      [...row.children].forEach((card, cardIndex) => {
        const expanded = [...card.querySelectorAll('details[open]')].reduce((sum, details) =>
          sum + details.getBoundingClientRect().height - details.querySelector('summary').getBoundingClientRect().height, 0);
        card.style.minBlockSize = ((heights.get(index + ':' + Math.floor(cardIndex / columns)) || 0) + expanded) + 'px';
      });
    });
    measurement.remove();
  };
  const load = async () => {
    if (Date.now() - refreshedAt < 30000) return;
    refreshedAt = Date.now();
    const currentRequest = ++requestId;
    const scope = selectedScope();
    const otherScope = scope === 'all' ? 'user' : 'all';
    const current = () => currentRequest === requestId && content.isConnected;
    if (scopeSelect && !snapshots.has(otherScope)) {
      const reference = await readSnapshot(otherScope, current);
      if (currentRequest !== requestId || !content.isConnected) return;
      snapshots.set(otherScope, reference);
    }
    const data = await readSnapshot(scope, current);
    if (currentRequest !== requestId || !content.isConnected) return;
    snapshots.set(scope, data);
    latestData = data;
    draw(latestData);
  };
  const reload = () => {
    refreshedAt = -Infinity;
    if (!document.hidden) load().catch((error) => {
      if (content.isConnected && error.name !== 'AbortError' && error.status !== 401) toast(error.message || t('error.network'), 'error');
    });
  };
  scopeSelect?.addEventListener('change', () => {
    history.replaceState(null, '', '#/home?scope=' + selectedScope());
    latestData = null;
    reload();
  });
  const resize = new ResizeObserver(() => { if (latestData && !document.hidden) draw(latestData); });
  content.addEventListener('toggle', (event) => {
    if (event.target.matches('.library-details, .year-chart-data') && latestData) draw(latestData);
  }, true);
  resize.observe(content);
  await load();
  window.addEventListener('po:job-completed', reload);
  window.addEventListener('po:data-changed', reload);
  const stop = poll(load, 30000);
  return { destroy: () => {
    requestId++;
    stop(); resize.disconnect();
    window.removeEventListener('po:job-completed', reload);
    window.removeEventListener('po:data-changed', reload);
  } };
}
