// Tool pages: home, scan, duplicates, metadata, organise, plans, report & undo, jobs, logs, personal settings.
import { h, mount, button, field, table, modal, toast, badge, instant, dataView, actionAvailability, bindFieldValidation, validateFields, fieldError, clearFieldError, sourcePathText } from '../dom.js';
import { t, fmt, has } from '../i18n.js';
import { get, post } from '../api.js';
import { jobList, jobCard, jobLabel, verificationBreakdown, verificationScope, observeJobs, sourceSelect, kv, pager, poll, jobBadge, stepGuide, waitForJob, databaseNotice, comboBox, tablePaging, analysisSummary, refreshBlocked, pageFilters, filterControls, libraryScope, inlineNote, pageHeader, passwordChecklist, helpDetails, diskNotes, moveExample } from '../components.js';
import { list as reviewQueue, listReturnLink, detailNavigation, restoreListScroll, trackListScroll } from './review.js';
import { renderDashboard, analysisNotice as missingAnalysisNotice } from '../dashboard.js';
import { pickPath } from '../picker.js';

function page(main, titleKey, introKey, ...body) {
  const guide = body[0]?.classList?.contains('step-guide') ? body.shift() : null;
  const notes = body.filter((node) => node?.matches?.('.inline-note, .page-notes'));
  const scope = body.flatMap((node) => node?.matches?.('.scope-field') ? [node] :
    [...(node?.querySelectorAll?.('.scope-field') || [])])[0];
  scope?.remove();
  mount(main, pageHeader({ titleKey, helpKey: introKey, scope, notes }), guide,
    ...body.filter((node) => node !== scope && !notes.includes(node)));
}

async function startJob(url, body, then, control = null) {
  if (control) {
    control.disabled = true;
    control.dataset.pending = '1';
    control.title = t('job.waiting_for_job');
    control.setAttribute('aria-description', control.title);
  }
  let jobId = null;
  try {
    const r = await post(url, body);
    jobId = r.job_id;
    toast(t(r.existing ? 'job.already_running' : 'job.started', { id: r.job_id }), r.existing ? 'info' : 'ok');
    if (then) then(r.job_id);
    return r.job_id;
  } catch (e) { toast(e.message, 'error'); return null; }
  finally {
    if (control && jobId) waitForJob(jobId).catch(() => {}).finally(() => {
      delete control.dataset.pending;
      if (control.isConnected) control.disabled = control.getAttribute('aria-disabled') === 'true';
    });
    else if (control?.isConnected) {
      delete control.dataset.pending;
      control.disabled = false;
    }
  }
}

async function analysisState(sourceId = '') {
  const status = await get('/api/library/status' + (sourceId ? '?source_id=' + encodeURIComponent(sourceId) : ''));
  return status;
}

function analysisNotice(status, current = false) {
  if (status.empty) return missingAnalysisNotice(status);
  if (status.stale) {
    const note = inlineNote(
    status.reason === 'files_changed' ? t('analysis.changed_since', { date: fmt.date(status.analyzed_at) }) + ' ' : '',
    status.changes && Object.values(status.changes).some(Boolean) ? t('analysis.changes', status.changes) : t('analysis.stale'),
    status.incomplete ? ' ' + t('analysis.incomplete') : '', ' ',
      current ? null : h('a', { class: 'btn secondary small', href: '#/analyze' }, t('analysis.update')));
    note.classList.add('warn');
    return note;
  }
  if (status.analyzed_at) return inlineNote(
    t('analysis.results_from', { date: fmt.date(status.analyzed_at) }), ' ',
    current ? null : h('a', { class: 'btn secondary small', href: '#/analyze' }, t('analysis.update')));
  return null;
}

function openPlanWhenReady(id) {
  waitForJob(id).then((j) => { if (j.status === 'completed') location.hash = '#/plans/' + id; });
}

// --- home -------------------------------------------------------------------------------------
export async function home(main, state) {
  if (state.boot.db?.connected === false) {
    page(main, 'home.title', 'home.intro', databaseNotice(state));
    return;
  }
  return renderDashboard(main, state, noSources);
}

function card(k, v) { return h('div', { class: 'card' }, h('div', { class: 'card-label' }, t(k)), h('div', { class: 'card-value' }, v)); }

// --- scan -------------------------------------------------------------------------------------
function noSources(state, tool = 'home') {
  return state.perms.manage_users
    ? inlineNote(t('admin.no_sources'), ' ',
      tool && tool !== 'home' ? h('a', { class: 'btn secondary small', href: '#/' + tool + '?scope=all' }, t('library.show_all')) : null,
      h('a', { class: 'btn secondary small', href: '#/admin/users?edit=' + encodeURIComponent(state.user.id) }, t('library.assign_sources')))
    : inlineNote(t('scan.no_sources'));
}

export async function scan(main, state) {
  const { select, sources, canBrowse, scanSelection } = await sourceSelect();
  if (state.scanPath === null && scanSelection) state.scanPath = scanSelection.path;
  const selectedSource = () => sources.find((s) => s.path_rel === state.scanPath) ||
    sources.find((s) => state.scanPath !== null && (s.path_rel === '' || state.scanPath?.startsWith(s.path_rel + '/')));
  if (!selectedSource()) state.scanPath = null;
  select.value = selectedSource()?.id || '';
  const adhocLabel = h('code', {});
  const noSelection = h('p', { class: 'hint selection-help' }, t('scan.choose_folder'));
  let analyzeButton = null, activeJob = false;
  const allScope = state.perms.see_all_sources && new URLSearchParams(location.hash.split('?')[1] || '').get('scope') === 'all';
  const updateAvailability = () => {
    if (analyzeButton && !analyzeButton.dataset.pending)
      actionAvailability(analyzeButton, sources.length && state.scanPath !== null && !allScope && !activeJob,
        t(allScope ? 'error.library_owner_only' : !sources.length ? state.perms.manage_users ? 'admin.no_sources' : 'scan.no_sources' :
          activeJob ? 'job.waiting_for_job' : 'scan.choose_folder'));
  };
  const updateSelection = () => {
    const source = selectedSource();
    const path = state.scanPath === null ? '' : source?.path_container
      ? source.path_container + state.scanPath.slice(source.path_rel.length)
      : '/data/' + state.scanPath.replace(/^\/data\/?/, '');
    mount(adhocLabel, path ? sourcePathText(path) : null);
    noSelection.hidden = state.scanPath !== null;
    select.value = selectedSource()?.id || '';
    updateAvailability();
  };
  select.addEventListener('change', () => {
    state.scanPath = sources.find((s) => s.id === select.value)?.path_rel ?? null;
    updateSelection();
  });
  updateSelection();
  const flowStatus = await analysisState(selectedSource()?.id || '');
  const allLibraries = allScope ? await get('/api/dashboard?scope=all') : null;
  const firstAnalysis = inlineNote(t('progress.analyze_needed'));
  firstAnalysis.classList.add('analysis-needed');
  page(main, 'scan.title', 'scan.intro',
    stepGuide(1, flowStatus), flowStatus.exists ? analysisNotice(flowStatus, true) :
      sources.length ? firstAnalysis : null,
    allLibraries ? h('section', { class: 'card' }, h('strong', {}, t('dashboard.all_libraries')), h('p', {},
      t('dashboard.files'), ': ', fmt.number(allLibraries.files.total), ' · ', t('dashboard.media', allLibraries.files)),
      table(['dashboard.library', 'admin.col_user', 'dashboard.indexed_size'], allLibraries.libraries.map((library) =>
        h('tr', {}, h('td', {}, library.label), h('td', {}, library.owner), h('td', {}, fmt.bytes(library.indexed_bytes)))))) : null,
    sources.length ? h('div', { class: 'source-selection-row' }, field('scan.source', select),
    sources.length && canBrowse ? button('scan.change_folder', async () => {
      const path = await pickPath('folder');
      if (path) {
        state.scanPath = path.path;
        if (!selectedSource()) state.scanPath = null;
        updateSelection();
      }
    }) : null) : noSources(state, 'analyze'),
    sources.length ? h('p', {}, t('scan.adhoc_selected'), ' ', adhocLabel) : null, sources.length ? noSelection : null,
    h('div', { class: 'actions' },
      analyzeButton = button('scan.analyze_library', (event) => {
        if (state.scanPath === null) { noSelection.hidden = false; return; }
        const source = selectedSource();
        startJob('/api/library/analyze', source
          ? { source_id: source.id, ...(state.scanPath !== source.path_rel ? { path: state.scanPath } : {}) }
          : { path: state.scanPath },
          null, event.currentTarget);
      }, 'primary')),
    h('h2', {}, t('scan.jobs')));
  const jl = jobList(main, 'kind=analyze_library' + (allScope ? '' : '&owner=' + encodeURIComponent(state.user.id)), { onData: (items) => {
    activeJob = items.some((j) => ['queued', 'running'].includes(j.status));
    updateAvailability();
  }});
  updateAvailability();
  return { destroy: jl.stop };
}

// --- duplicates ------------------------------------------------------------------------------
export async function duplicates(main, state) {
  const filters = pageFilters();
  let offset = Math.max(0, Number(filters.get('offset')) || 0);
  const list = h('div', {});
  const summary = h('p', { class: 'summary' });
  const scopeSel = libraryScope(state, 'duplicates');
  const scope = () => (scopeSel ? scopeSel.value : 'user');
  const search = h('input', { type: 'search', value: filters.get('search'), 'aria-label': t('library.file_search') });
  let appliedSearch = search.value;
  const storedStatus = await get('/api/analysis/status?scope=' + scope());
  let flowStatus = scope() === 'user' ? { ...await analysisState(), no_sources: storedStatus.no_sources } : storedStatus;
  let flowScope = scope();
  let loadGeneration = 0;
  const notice = h('div', { class: 'page-notes' });
  const scopeHint = h('p', { class: 'hint scope-hint' });
  const emptyHint = h('p', { class: 'hint' }, t('dashboard.no_duplicates'));
  const previewButton = button('dup.plan', (event) => startJob('/api/duplicates/plan', { scope: scope() },
    openPlanWhenReady, event.currentTarget), 'primary');
  const csvLink = h('a', { class: 'btn', download: '' }, t('dup.export_csv'));
  previewButton.disabled = true;
  previewButton.title = t('common.loading');
  previewButton.setAttribute('aria-description', previewButton.title);
  csvLink.setAttribute('aria-disabled', 'true');
  csvLink.setAttribute('aria-description', previewButton.title);
  csvLink.addEventListener('click', (event) => {
    if (csvLink.getAttribute('aria-disabled') === 'true') event.preventDefault();
  });
  const actions = h('div', { class: 'actions' }, previewButton, csvLink);
  const paths = h('div', { class: 'tool-path-chips' });
  let pathScope = null;
  const pagination = tablePaging(state.user.id, 'duplicates', (o) => { offset = o; filters.save({ offset }); refresh(); });
  const load = async () => {
    actionAvailability(previewButton, false, t('common.loading'));
    csvLink.setAttribute('aria-disabled', 'true');
    csvLink.title = t('common.loading');
    csvLink.setAttribute('aria-description', csvLink.title);
    const generation = ++loadGeneration;
    const requestedScope = scope();
    if (pathScope !== requestedScope) {
      const sourceData = await get('/api/sources?scope=' + requestedScope);
      if (generation !== loadGeneration) return;
      mount(paths, sourceData.sources.map((source) => {
        const path = (source.path_container || '/data/' + source.path_rel) + '/_Duplicates_/<' + t('dup.original_subfolders') + '>';
        return h('span', { class: 'tool-path-chip', title: path }, t('dup.extra_path', { path: '' }), ' ', sourcePathText(path));
      }), h('span', { class: 'tool-path-chip' }, t('dup.keepers_stay')));
      pathScope = requestedScope;
    }
    const d = await get('/api/duplicates?' + new URLSearchParams({ scope: requestedScope, offset, limit: pagination.query(), search: appliedSearch }));
    if (generation !== loadGeneration) return;
    const status = d.analysis_status || flowStatus;
    if (flowScope !== requestedScope) {
      flowStatus = requestedScope === 'user' ? { ...await analysisState(), no_sources: status.no_sources } : status;
      flowScope = requestedScope;
      if (generation !== loadGeneration) return;
    }
    const needsScopedAnalysis = scope() !== 'user' && status.empty && !status.no_sources;
    mount(notice, needsScopedAnalysis ? analysisNotice(status) :
      scope() === 'user' && (status.no_sources || status.own_no_sources) ? noSources(state, 'duplicates') : analysisNotice(scope() === 'user' ? { ...status, ...flowStatus } : status));
    scopeHint.textContent = t('dashboard.scope_' + scope());
    csvLink.href = '/api/duplicates.csv?scope=' + scope();
    const empty = !d.total || status.empty || status.no_sources;
    const reason = t(scope() === 'user' && status.no_sources ? (state.perms.manage_users ? 'admin.no_sources' : 'scan.no_sources') :
      status.empty ? 'analysis.no_results' : 'dashboard.no_duplicates');
    const writable = scope() === 'user' && d.can_write !== false;
    actionAvailability(previewButton, !empty && writable, !writable ? t('error.library_owner_only') : reason);
    csvLink.setAttribute('aria-disabled', String(empty));
    csvLink.title = empty ? reason : '';
    csvLink.setAttribute('aria-description', empty ? reason : '');
    if (empty) csvLink.removeAttribute('href');
    emptyHint.hidden = Boolean(d.total) || status.empty || status.no_sources;
    summary.hidden = status.empty || status.no_sources;
    if (status.empty || status.no_sources) { mount(list); return; }
    if (!await pagination.check(d.total, d.groups.length) || generation !== loadGeneration) return;
    summary.textContent = t('dup.summary', { count: d.total, size: fmt.bytes(d.recoverable) });
    mount(list, d.groups.length && !flowStatus.empty ? d.groups.map((g) => group(g)) : h('p', { class: 'muted' }, t('dup.none')),
      pagination.render(d.total, offset));
    restoreListScroll();
  };
  const group = (g) => h('fieldset', { class: 'dup-group' },
    h('legend', {}, t('dup.group_title', { size: fmt.bytes(g.size), count: g.members.length, recoverable: fmt.bytes(g.recoverable) })),
    h('code', { class: 'hash' }, g.sha256),
    h('p', { class: 'keeper-decision', title: !g.keeper_date ? t('review.no_reliable_date') : !g.capture_date ? fmt.dateTooltip(g.keeper_date) : undefined },
      g.capture_date ? t('dup.capture_date', { date: fmt.localDate(g.capture_date) }) : t('dup.date_unknown'),
      g.date_flags === 'utc_ambiguous' ? ' · ' + t('review.utc') : '',
      ' · ', t('dup.keeper_date', { date: !g.keeper_date ? '—' : g.capture_date ? fmt.localDate(g.keeper_date) : fmt.date(g.keeper_date) }),
      ' · ', t('dup.keeper_rule.' + g.keeper_rule)),
    h('ul', {}, g.members.map((m) => {
      const r = h('input', { type: 'radio', name: 'keep' + g.id, checked: m.id === g.keeper_file_id, 'aria-label': t('dup.keep') });
      if (scope() === 'all' || g.can_write === false) {
        r.disabled = true;
        r.title = t('error.library_owner_only');
        r.setAttribute('aria-description', r.title);
      }
      r.addEventListener('change', async () => { try { await post(`/api/duplicates/${g.id}/keeper`, { file_id: m.id }); refresh(); } catch (e) { toast(e.message, 'error'); } });
      const exif = h(g.keeper_rule.startsWith('capture_date_') ? 'strong' : 'span', { class: 'dup-date-exif',
        title: m.exif_date ? undefined : t('review.no_reliable_date') },
        t('dup.exif_date', { date: m.exif_date ? fmt.exifDate(m.exif_date, m.exif_offset) : '—' }));
      const filesystem = h(g.keeper_rule.startsWith('mtime') ? 'strong' : 'span', { class: 'dup-date-filesystem',
        title: m.filesystem_date ? fmt.dateTooltip(m.filesystem_date) : t('review.no_reliable_date') },
        t('dup.filesystem_date', { date: m.filesystem_date ? fmt.date(m.filesystem_date) : '—' }));
      return h('li', { class: m.id === g.keeper_file_id ? 'keeper' : '' }, h('label', {}, r, ' ', m.id === g.keeper_file_id ? badge(t('dup.kept'), 'ok') : badge(t('dup.duplicate'), 'warn'), ' ',
        h('code', {}, m.path || t('dup.other_user')), m.owner ? h('span', { class: 'muted' }, ' · ' + m.owner) : null,
        ' · ', exif, ' · ', filesystem));
    })));
  const refresh = () => load().catch((error) => { if (error.name !== 'AbortError') toast(error.message, 'error'); });
  const clear = button('logs.clear', () => { search.value = ''; appliedSearch = ''; offset = 0; filters.save({ search: '', offset: '', scroll: '' }); clear.hidden = true; refresh(); });
  clear.hidden = !search.value;
  search.addEventListener('input', () => { clear.hidden = !search.value && !appliedSearch; });
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); appliedSearch = search.value.trim(); offset = 0; filters.save({ search: appliedSearch, offset: '', scroll: '' }); refresh(); }
  });
  if (scopeSel) scopeSel.addEventListener('change', () => { filters.save({ scope: scope(), offset: '', scroll: '' }); offset = 0; refresh(); });
  page(main, 'dup.title', 'dup.intro',
    stepGuide(2, flowStatus), notice,
    h('div', { class: 'filters' }, scopeSel ? field('library.scope', scopeSel) : null, field('library.file_search', search), clear),
    scopeHint, paths, actions, emptyHint,
    h('details', { class: 'panel duplicate-help' }, h('summary', {}, t('dup.how')), moveExample('duplicates'),
      h('h3', {}, t('dup.keeper_help')), h('p', { class: 'hint' }, t('dup.rule'))), summary, list);
  await load();
  return { destroy: trackListScroll() };
}

// --- metadata --------------------------------------------------------------------------------
function metadataResult(data) {
  if (!data.analyzed_at || !data.summary) {
    return null;
  }
  return h('div', {},
    analysisSummary(data.population));
}

export async function metadata(main, state, [view] = []) {
  const scopeSelect = libraryScope(state, 'metadata');
  const scope = scopeSelect.value;
  scopeSelect.addEventListener('change', () => {
    const query = new URLSearchParams(location.hash.split('?')[1] || '');
    query.set('scope', scopeSelect.value);
    location.hash = '#/metadata?' + query;
  });
  const storedStatus = await get('/api/analysis/status?scope=' + scope);
  const flowStatus = scope === 'user' ? { ...await analysisState(), no_sources: storedStatus.no_sources } : storedStatus;
  const data = await get('/api/metadata/results?scope=' + scope);
  const writable = scope !== 'all' && data.can_write !== false;
  const fills = Number(data.writable_fields ?? data.summary?.writable_fields ?? 0);
  const reviewFills = Number(data.review_writable_fields ?? 0);
  const noWrites = t('meta.nothing_to_write');
  const queue = h('section', { class: 'review-queue' });
  const automatic = h('a', { class: 'btn secondary' }, t('job.open_plan'));
  if (data.plan_job_id) listReturnLink(automatic, '#/plans/' + data.plan_job_id);
  actionAvailability(automatic, writable && flowStatus.exists && fills > 0 && Boolean(data.plan_job_id),
    !writable ? t('error.library_owner_only') : !data.plan_job_id ? t('meta.no_writing_preview') : noWrites);
  const write = button('review.write_plan', (event) => startJob('/api/review/plan', { scope }, openPlanWhenReady, event.currentTarget), 'primary');
  actionAvailability(write, writable && flowStatus.exists && reviewFills > 0, writable ? noWrites : t('error.library_owner_only'));
  page(main, 'meta.title', 'meta.intro',
    stepGuide(2, flowStatus), scope === 'all' && flowStatus.empty && !flowStatus.no_sources ? analysisNotice(flowStatus) :
      scope === 'user' && (flowStatus.no_sources || flowStatus.own_no_sources) ? noSources(state, 'metadata') : analysisNotice(flowStatus),
    field('library.scope', scopeSelect), h('p', { class: 'hint scope-hint' }, t('library.scope_' + scope)),
    flowStatus.exists ? metadataResult(data) : null,
    data.population?.not_analysed > 0 ? inlineNote(t('meta.not_analysed', { count: data.population.not_analysed }), ' ',
      h('a', { class: 'btn secondary small', href: '#/analyze' }, t('nav.scan'))) : null,
    queue,
    h('div', { class: 'automatic-fills' },
      h('h2', {}, fills + reviewFills > 0 ? t('meta.fields_to_write', { count: fills + reviewFills }) : noWrites),
      h('div', { class: 'actions' }, automatic, write)),
    h('details', { class: 'panel metadata-help' }, h('summary', {}, t('meta.how_completion_works')),
      h('p', { class: 'hint' }, t('review.short_date_help')), h('p', { class: 'hint' }, t('review.write_help')),
      h('ul', { class: 'rules' }, ['meta.rule_copy', 'meta.rule_never_invent', 'meta.rule_never_overwrite', 'meta.rule_conflicts', 'meta.rule_video_utc', 'meta.rule_backup']
        .map((k) => h('li', {}, t(k))))));
  return reviewQueue(queue, state, { embedded: true, scope, flowStatus, canWrite: writable });
}

// --- organise ---------------------------------------------------------------------------------
export async function organize(main, state) {
  const scopeSelect = libraryScope(state, 'organize');
  const scope = scopeSelect.value;
  const { select, sources } = await sourceSelect(false, scope);
  scopeSelect.addEventListener('change', () => { location.hash = '#/organize?scope=' + scopeSelect.value; });
  const selection = () => sources.find((source) => source.id === select.value);
  const params = () => ({ source_id: select.value, ...(scope === 'all' ? { owner: selection()?.owner_id } : {}) });
  const flowStatus = scope === 'all' ? await get('/api/analysis/status?scope=all') : await analysisState();
  const canWrite = () => scope !== 'all' && selection()?.can_write !== false &&
    (!selection()?.owner_id || selection().owner_id === state.user.id);
  const previewButton = button('org.plan', (event) => startJob('/api/organize/plan', params(), openPlanWhenReady, event.currentTarget), 'primary');
  const updateAvailability = () => actionAvailability(previewButton,
    canWrite() && sources.length && flowStatus.exists && !flowStatus.empty,
    !canWrite() ? t('error.library_owner_only') : t(!sources.length && scope === 'user' ? (state.perms.manage_users ? 'admin.no_sources' : 'scan.no_sources') : 'analysis.no_results'));
  updateAvailability();
  const previewBox = h('div', { class: 'organize-preview-card' });
  const explanation = h('div', { class: 'organize-explanation' });
  const showDestination = () => {
    const source = selection();
    const destination = source?.dest_container || (source ? '/data/' + source.dest : '');
    mount(explanation, source ? h('div', { class: 'tool-path-chips' },
      h('span', { class: 'tool-path-chip', title: destination }, t('admin.src_dest'), ' ', sourcePathText(destination),
        source.same_as_source ? ' (' + t('admin.src_dest_same') + ')' : ''),
      h('span', { class: 'tool-path-chip' }, t('org.example_path'))) : null,
    source ? diskNotes(source.disk) : null);
  };
  showDestination();
  const updatePreview = dataView(previewBox);
  const loadPreview = async () => {
    if (!flowStatus.exists || flowStatus.empty || !select.value) {
      mount(previewBox);
      return;
    }
    const data = await get('/api/organize/preview?' + new URLSearchParams({ ...params(), scope }));
    updatePreview(data.preview, (preview) => preview ? h('div', { class: 'card' + (preview.stale ? ' warn' : '') },
      h('p', {}, t('org.last_preview', { id: preview.id, date: fmt.date(preview.date), count: preview.count })),
      preview.stale ? h('p', {}, t('org.stale.' + preview.reason)) : null,
      h('div', { class: 'actions' }, h('a', { class: 'btn', href: '#/plans/' + preview.id }, t('job.open_plan')),
        actionAvailability(button('org.recompute', (event) => startJob('/api/organize/plan', params(), openPlanWhenReady, event.currentTarget)), canWrite(), t('error.library_owner_only')),
        actionAvailability(button('org.discard', async () => {
          try { await post(`/api/organize/preview/${preview.id}/discard`); await loadPreview(); }
          catch (e) { toast(e.message, 'error'); }
        }), canWrite(), t('error.library_owner_only')))) : null);
  };
  select.addEventListener('change', () => { updateAvailability(); showDestination(); loadPreview(); });
  page(main, 'org.title', 'org.intro',
    stepGuide(3, flowStatus), sources.length ? analysisNotice(flowStatus) : null,
    field('library.scope', scopeSelect), h('p', { class: 'hint scope-hint' }, t('library.scope_' + scope)),
    explanation, previewBox,
    helpDetails('org.how', moveExample('organize'), h('ul', { class: 'rules' }, ['org.rule_structure', 'org.rule_no_date', 'org.rule_no_rename', 'org.rule_companions', 'org.rule_mtime', 'org.rule_volumes']
      .map((k) => h('li', {}, t(k))))),
    sources.length ? field('scan.source', select) : scope === 'user' ? noSources(state, 'organize') : null,
    h('div', { class: 'actions' }, previewButton),
    h('h2', {}, t('org.jobs')));
  const jl = jobList(main, 'kind=organize_plan&limit=5' + (scope === 'user' ? '&owner=' + encodeURIComponent(state.user.id) : ''));
  await loadPreview();
  return { destroy: jl.stop };
}

// --- plan (dry-run) and confirmation ------------------------------------------------------------
export async function plan(main, state, [id]) {
  let offset = Math.max(0, Number(pageFilters().get('offset')) || 0);
  let section = '#/jobs';
  let status = pageFilters().get('status');
  const box = h('div', { class: 'library-list' });
  const update = dataView(box);
  const applyBox = h('div', {});
  const header = h('div', {});
  let navigation = null;
  let stopApply = null;
  const filter = h('select', {}, ['', 'planned', 'blocked', 'done', 'skipped', 'failed'].map((s) => h('option', { value: s }, s ? t('plan.status.' + s) : t('plan.all'))));
  filter.value = status;
  filter.addEventListener('change', () => { status = filter.value; pageFilters().save({ status }); offset = 0; load(); });
  const filterField = field('plan.filter', filter);
  const clear = button('logs.clear', () => { filter.value = ''; filter.dispatchEvent(new Event('change')); });
  clear.hidden = !status;
  filter.addEventListener('change', () => { clear.hidden = !filter.value; });
  const filtersBox = h('div', { class: 'filters' }, filterField, clear);
  const executionHeading = h('h2', {}, t('plan.execution'));
  const load = async () => {
    const d = await get(`/api/plans/${id}?offset=${offset}&limit=100${status ? '&status=' + status : ''}`);
    section = { review_plan: '#/metadata', metadata_analyze: '#/metadata', analyze_library: '#/metadata', dedupe_plan: '#/duplicates',
      organize_plan: '#/organize', undo_moves_plan: '#/report', undo_meta_plan: '#/report' }[d.job.kind] || '#/jobs';
    if (!navigation) { navigation = detailNavigation('nav.' + section.slice(2), section, jobLabel(d.job)); mount(header, navigation.el); }
    const counts = {};
    for (const s of d.summary) counts[s.status] = (counts[s.status] || 0) + s.n;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const emptyDuplicates = d.job.kind === 'dedupe_plan' && (d.unfiltered_total ?? total) === 0;
    main.querySelector('h1').hidden = emptyDuplicates;
    main.querySelector('.intro').hidden = emptyDuplicates;
    filtersBox.hidden = emptyDuplicates;
    executionHeading.hidden = emptyDuplicates;
    applyBox.hidden = emptyDuplicates;
    if (emptyDuplicates) { update(d, () => h('p', { class: 'context-message empty-state' }, t('dashboard.no_duplicates'))); return; }
    if (!box.isConnected || refreshBlocked(box)) return;
    filterField.hidden = total === 0;
    update(d, () => {
    const duplicatePlan = d.job.kind === 'dedupe_plan', organizePlan = d.job.kind === 'organize_plan';
    const rows = d.items.map((it) => {
      const state = h('div', {}, badge(t('plan.status.' + it.status), it.status === 'done' ? 'ok' : it.status === 'planned' ? 'info' : 'warn'),
        it.note ? h('div', { class: 'small muted' }, t('plan.note.' + it.note)) : null);
      const from = h('td', {}, h('code', {}, it.src), it.companions.map((c) => h('div', { class: 'muted small' }, '+ ', h('code', {}, c.src))));
      const to = h('td', {}, it.dst ? h('code', {}, it.dst) : null, it.renamed ? h('div', {}, badge(t('plan.renamed'), 'warn')) : null,
        Object.entries(it.fills).map(([f, v]) => h('div', { class: 'small' }, t('field.' + f), ': ', h('code', {}, String(v.value)), ' ', h('span', { class: 'muted' }, t('plan.from', { tag: v.from, source: v.source })))),
        it.restore.length ? h('div', { class: 'small' }, t('plan.restore_tags'), ' ', h('code', {}, it.restore.join(', '))) : null);
      if (duplicatePlan) return h('tr', {}, h('td', {}, '#' + it.group_id),
        h('td', {}, h('code', {}, it.keeper || t('common.na'))),
        h('td', {}, h('code', {}, it.src), ' → ', [...to.childNodes], state));
      if (organizePlan) return h('tr', {}, h('td', {}, it.src?.split('/').at(-1)), from, h('td', {}, [...to.childNodes], state));
      return h('tr', {}, h('td', {}, t('plan.kind.' + it.kind)), from, to, h('td', {}, state));
    });
    return [
      h('div', { class: 'job-head' }, h('strong', {}, jobLabel(d.job)), ' ', jobBadge(d.job.status)),
      d.job.result && ['metadata_analyze', 'analyze_library'].includes(d.job.kind)
        ? h('p', { class: 'summary' }, t('meta.summary', d.job.result.metadata || d.job.result))
        : null,
      total ? h('p', { class: 'summary' }, t('plan.summary', { count: total, planned: counts.planned || 0, done: counts.done || 0, blocked: (counts.blocked || 0) + (counts.skipped || 0) }))
        : h('div', { class: 'empty-state' }, h('p', {}, t(['metadata_analyze', 'analyze_library', 'review_plan'].includes(d.job.kind)
          ? 'meta.empty_fills' : 'plan.empty', { count: d.review_counts?.pending || 0 })),
          ['metadata_analyze', 'analyze_library', 'review_plan'].includes(d.job.kind)
            ? h('a', { href: '#/metadata/review' }, t('meta.review_items', { count: d.review_counts?.pending || 0 })) : null),
      d.preview?.stale ? h('p', { class: 'context-message warn preview-stale' }, t('org.stale.' + d.preview.reason),
        ' ', h('a', { href: '#/organize' }, t('org.recompute'))) : null,
      diskNotes(d.disk, { estimate: true }),
      rows.length ? table(duplicatePlan ? ['dup.col_group', 'dup.col_kept', 'dup.col_extra'] :
        organizePlan ? ['review.col_file', 'org.col_now', 'org.col_after'] :
          ['plan.col_action', 'plan.col_from', 'plan.col_to', 'plan.col_status'], rows) : null,
      pager(total, offset, 100, (o) => { offset = o; load(); }),
      (d.can_confirm || d.can_write === false || d.job.can_write === false) && (counts.planned || 0) > 0
        ? h('div', { class: 'actions sticky' }, actionAvailability(button('plan.confirm', () => confirmPlan(d, counts.planned), 'primary'),
          d.can_confirm && d.can_write !== false && d.job.can_write !== false, t('error.library_owner_only'))) : null,
      d.apply_jobs.length ? h('p', {}, t('plan.apply_jobs'), ' ', d.apply_jobs.map((a) => h('span', {}, jobLabel({ ...a, kind: d.job.apply_kind }), ' ', jobBadge(a.status), ' '))) : null];
    });
  };
  const confirmPlan = async (d, n) => {
    const ok = await modal({ titleKey: 'plan.confirm_title', body: h('div', {}, h('p', {}, t('plan.confirm_text', { count: n })), h('p', { class: 'hint' }, t('plan.confirm_safety'))),
      confirmKey: 'plan.confirm_button', requireCheckKey: 'plan.confirm_check' });
    if (!ok) return;
    try {
      const r = await post(`/api/plans/${id}/confirm`, { confirm: true });
      toast(t('job.started', { id: r.job_id }), 'ok');
      if (stopApply) stopApply();
      mount(applyBox);
      stopApply = jobList(applyBox, 'kind=' + d.job.apply_kind + '&limit=3').stop;
    } catch (e) { toast(e.message, 'error'); }
  };
  page(main, 'plan.title', 'plan.intro', header, filtersBox, box, executionHeading, applyBox);
  await load();
  const stop = poll(load, 4000, box);
  return { section, destroy: () => { navigation?.destroy(); stop(); if (stopApply) stopApply(); } };
}

// --- report, manifest, undo, verify --------------------------------------------------------------
export async function report(main, state) {
  const scopeSelect = libraryScope(state, 'history');
  const r = await get('/api/report?scope=' + scopeSelect.value);
  scopeSelect.addEventListener('change', () => { location.hash = '#/report?scope=' + scopeSelect.value; });
  const flowStatus = await analysisState();
  const filters = pageFilters({ status: 'all' });
  let offset = Math.max(0, Number(filters.get('offset')) || 0);
  const status = h('select', {}, ['all', 'done', 'undone', 'failed', 'in_progress'].map((value) =>
    h('option', { value }, t('report.status.' + value))));
  status.value = filters.get('status');
  if (!status.value) status.value = 'all';
  const search = h('input', { type: 'search', value: filters.get('search'), 'aria-label': t('filters.search') });
  let appliedSearch = search.value.trim();
  const operations = h('div', { class: 'library-list' });
  const selected = filters.get('operation');
  const manifestCount = Number(r.manifest_count ?? (r.manifest || []).reduce((n, row) => n + row.n, 0));
  const hasManifest = manifestCount > 0;
  const writable = scopeSelect.value !== 'all' && r.can_write !== false && !r.no_sources;
  const emptyReason = t('report.manifest_empty');
  const ownerReason = t('error.library_owner_only');
  const outsideUndo = state.user.role === 'admin' && r.outside_sources?.count > 0;
  const movesOutside = !writable && outsideUndo;
  const available = (control, write = false) => actionAvailability(control, hasManifest && (!write || writable),
    !hasManifest ? emptyReason : write && !writable ? ownerReason : emptyReason);
  const csv = available(h('a', { class: 'btn', href: '/api/manifest.csv?scope=' + scopeSelect.value, download: '' }, t('report.manifest_csv')));
  const operationUndo = (op, outside = false) => {
    const canWrite = outside ? state.user.role === 'admin' :
      op.can_write !== false && (op.owner_id ? op.owner_id === state.user.id : writable);
    const enabled = canWrite && op.can_undo === true;
    const reason = !canWrite ? ownerReason : op.undo_reason && has('error.' + op.undo_reason)
      ? t('error.' + op.undo_reason) : t('report.undo_unavailable');
    return actionAvailability(button('report.undo_operation', (event) => startJob(
      '/api/undo/' + (op.type === 'metadata' ? 'metadata' : 'moves') + '/plan',
      { job_id: op.id, ...(outside ? { outside_sources: true } : {}) }, openPlanWhenReady, event.currentTarget)), enabled, reason);
  };
  const operationRows = (items, outside = false) => items.map((op) => h('tr', { id: 'operation-' + op.id,
    class: String(op.id) === selected ? 'operation-selected' : '' },
    h('td', {}, instant(op.date)), h('td', {}, jobLabel({ id: op.id,
      kind: { move: 'organize_apply', dup_move: 'dedupe_apply', metadata: 'metadata_apply' }[op.type] }),
      op.path ? h('div', {}, h('code', {}, op.path)) : null),
    h('td', {}, fmt.number(op.count)), h('td', {}, op.user),
    h('td', {}, fmt.number(op.undone)), h('td', {}, h('div', { class: 'actions' },
      listReturnLink(h('a', { class: 'btn secondary' }, t('review.open')), '#/jobs?status=all&job_id=' + op.id),
      operationUndo(op, outside)))));
  const columns = ['logs.col_time', 'report.col_kind', 'report.col_count', 'admin.col_user', 'report.col_undone', ''];
  const refreshOperations = () => renderOperations().catch((error) => { if (error.name !== 'AbortError') toast(error.message, 'error'); });
  const pagination = tablePaging(state.user.id, 'history', (next) => { offset = next; filters.save({ offset }); refreshOperations(); });
  const renderOperations = async () => {
    const items = (r.operations || []).filter((op) => {
      const currentStatus = op.status || (op.undone >= op.count ? 'undone' : 'done');
      return !op.outside_sources && (status.value === 'all' || currentStatus === status.value) && (!appliedSearch ||
        [op.id, op.user, t('report.operation.' + op.type), op.path].join(' ').toLocaleLowerCase().includes(appliedSearch.toLocaleLowerCase()));
    });
    if (!await pagination.check(items.length, items.length)) return;
    const limit = pagination.query() === 'all' ? items.length : Number(pagination.query());
    mount(operations, items.length ? table(columns, operationRows(items.slice(offset, offset + limit))) :
      r.outside_sources?.count > 0 && status.value === 'all' && !appliedSearch ? null :
        h('p', { class: 'context-message empty-state' }, t('report.no_operations')), pagination.render(items.length, offset));
  };
  const clear = button('logs.clear', () => { status.value = 'all'; search.value = ''; appliedSearch = ''; changeFilters(); });
  const updateClear = () => { clear.hidden = status.value === 'all' && !search.value && !appliedSearch; };
  const changeFilters = () => { offset = 0; filters.save({ status: status.value, search: appliedSearch, offset: '', scroll: '' }); updateClear(); refreshOperations(); };
  status.addEventListener('change', changeFilters);
  search.addEventListener('input', updateClear);
  search.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); appliedSearch = search.value.trim(); changeFilters(); } });
  updateClear();
  const counts = r.operation_counts || {};
  const verification = r.last_verification;
  const inside = (r.operations || []).filter((operation) => !operation.outside_sources);
  const outside = r.outside_sources?.operations || [];
  const multipleSections = inside.length > 0 && outside.length > 0;
  const metadataUndo = button('report.undo_metadata', (event) => startJob('/api/undo/metadata/plan', {}, openPlanWhenReady, event.currentTarget));
  const hasMetadata = (r.manifest || []).some((row) => row.action === 'metadata' && row.n > (row.undone || 0));
  actionAvailability(metadataUndo, writable && hasMetadata, !hasMetadata ? t('report.no_metadata_undo') : ownerReason);
  const verify = button('report.verify_start', (event) => startJob('/api/verify', { scope: scopeSelect.value }, null, event.currentTarget), 'primary');
  actionAvailability(verify, scopeSelect.value === 'all' ? !r.no_sources : Boolean(state.user.sources?.length),
    t(scopeSelect.value === 'all' ? 'scan.no_sources' : 'report.verify_no_sources'));
  page(main, 'report.title', 'report.intro',
    stepGuide(4, { ...flowStatus, completed_steps: r.completed_steps }),
    field('library.scope', scopeSelect), h('p', { class: 'hint scope-hint' }, t('report.scope_' + scopeSelect.value)),
    scopeSelect.value === 'user' && r.no_sources ? noSources(state, 'report') : null,
    h('h2', {}, t('report.operations')),
    h('div', { class: 'actions' },
      csv,
      actionAvailability(button('report.undo_moves', (event) => startJob('/api/undo/moves/plan',
        movesOutside ? { outside_sources: true } : {}, openPlanWhenReady, event.currentTarget)),
        hasManifest && (writable || outsideUndo), !hasManifest ? emptyReason : !writable && !outsideUndo ? ownerReason : emptyReason),
      metadataUndo),
    (r.operations || []).length ? h('p', { class: 'summary' }, t('report.operation_counts', {
      done: counts.done || 0, undone: counts.undone || 0, failed: counts.failed || 0, in_progress: counts.in_progress || 0 }),
      ' · ', h('span', { class: 'operation-units' }, t('progress.operation_units', {
        operations: r.operations.length, files: r.operations.reduce((count, operation) => count + operation.count, 0) }))) : null,
    (r.operations || []).length ? h('div', { class: 'filters' }, field('review.filter_status', status), field('filters.search', search), clear) : null,
    multipleSections ? h('h3', {}, t('db.inventory_current'), ' · ', t('progress.operation_units', {
      operations: inside.length, files: inside.reduce((count, operation) => count + operation.count, 0) })) : null, operations,
    state.user.role === 'admin' && r.outside_sources?.count > 0 ? h('section', { class: 'outside-sources library-list' },
      h('h3', {}, t('report.outside_sources'), multipleSections ? [' · ', t('progress.operation_units', {
        operations: outside.length, files: outside.reduce((count, operation) => count + operation.count, 0) })] : null),
      table(columns, operationRows(r.outside_sources.operations || [], true))) : null,
    r.missing > 0 ? h('p', { class: 'context-message warn' }, t('report.missing', { count: r.missing })) : null,
    helpDetails('report.how_undo', h('p', { class: 'hint' }, t('report.undo_db_note'))),
    h('h2', {}, t('report.verify')), helpDetails('report.how_verify', h('p', { class: 'hint' }, t('report.verify_help'))),
    verification ? h('p', { class: 'verification-summary' }, t('progress.last_verification', { date: fmt.date(verification.date) }),
      ' · ', verificationBreakdown(verification), ' · ', h('span', { class: 'verification-scope' }, verificationScope(verification)), ' · ',
      h('a', { href: '#/jobs?status=all&job_id=' + encodeURIComponent(verification.id) }, jobLabel({ ...verification, kind: 'verify' }))) : null,
    h('div', { class: 'actions' }, verify));
  await renderOperations();
  restoreListScroll();
  const jl = jobList(main, 'kind=verify&scope=' + scopeSelect.value +
    (scopeSelect.value === 'user' ? '&owner=' + encodeURIComponent(state.user.id) : ''));
  const stopScroll = trackListScroll();
  return { destroy: () => { jl.stop(); stopScroll(); } };
}

// --- jobs -----------------------------------------------------------------------------------------
export async function jobs(main, state) {
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  const jobId = /^\d+$/.test(query.get('job_id') || '') ? query.get('job_id') : '';
  const navigation = jobId ? detailNavigation(query.get('return')?.startsWith('#/report') ? 'nav.report' : 'nav.jobs', '#/jobs', '#' + jobId) : null;
  const kind = query.get('kind') || '';
  const sel = h('select', {}, ['all', 'open', 'failed', 'completed', 'running', 'queued', 'paused', 'cancelled'].map((s) =>
    h('option', { value: s }, t(['running', 'queued', 'paused'].includes(s) ? 'job.status.' + s : 'job.filter.' + s))));
  const box = h('div', {});
  const pagingBox = h('div', {});
  const update = dataView(box);
  const filters = filterControls({ status: sel }, () => { offset = 0; pageFilters().save({ offset: '', scroll: '' }); return load(); }, { status: 'all' });
  page(main, 'jobs.title', 'jobs.intro', stepGuide(0, await analysisState()), navigation?.el,
    helpDetails('jobs.how', h('p', { class: 'hint job-numbering' }, t('progress.global_numbers'))),
    jobId ? null : h('div', { class: 'filters log-filters' }, field('jobs.filter', sel), filters.clear), box, pagingBox);
  let offset = Math.max(0, Number(pageFilters().get('offset')) || 0);
  const pagination = tablePaging(state.user.id, 'jobs', (o) => { offset = o; pageFilters().save({ offset }); load(); });
  const load = async (automatic = false) => {
    const q = new URLSearchParams({ offset, limit: pagination.query() });
    if (kind) q.set('kind', kind);
    if (query.get('owner')) q.set('owner', query.get('owner'));
    if (filters.get('status') !== 'all') q.set('status', filters.get('status'));
    const d = jobId ? { items: [await get('/api/jobs/' + jobId)], total: 1 } : await get('/api/jobs?' + q);
    if (!jobId) {
      for (const option of sel.options) {
        const key = ['running', 'queued', 'paused'].includes(option.value) ? 'job.status.' : 'job.filter.';
        option.textContent = t(key + option.value) + ' (' + fmt.number(d.status_counts?.[option.value] ?? 0) + ')';
      }
      filters.clear.hidden = false;
      actionAvailability(filters.clear, filters.get('status') !== 'all', t('filters.none_active'), { focusable: true });
    }
    observeJobs(d.items);
    if (navigation && d.items[0]) navigation.el.querySelector('span').textContent = '› ' + jobLabel(d.items[0]);
    if (!box.isConnected || !await pagination.check(d.total, d.items.length)) return;
    if (automatic && refreshBlocked(main)) return;
    update(d.items, () => d.items.length ? d.items.map((j) => {
      const card = jobCard(j, load);
      for (const link of card.querySelectorAll('a[href^="#/plans/"]')) listReturnLink(link, link.getAttribute('href'));
      return card;
    }) : h('p', { class: 'muted' }, t('job.none')));
    if (!jobId) {
      const controls = pagination.render(d.total, offset);
      if (!controls.isConnected) pagingBox.appendChild(controls);
    }
  };
  await load();
  restoreListScroll();
  const stopScroll = trackListScroll();
  const stop = poll(() => load(true), 1500, main);
  return { destroy: () => { navigation?.destroy(); stopScroll(); stop(); } };
}

// --- logs (entries stay in English; only the surrounding UI is translated) -------------------------
export async function logs(main, state) {
  let offset = 0;
  const lv = h('select', {}, ['', 'INFO', 'WARNING', 'ERROR'].map((l) => h('option', { value: l }, l || t('logs.all_levels'))));
  const job = h('input', { type: 'number', min: '1', class: 'log-job-filter' });
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  let selectedEvent = params.get('event') || '';
  let selectedOwner = params.get('owner') || '';
  const ev = comboBox({ options: [{ value: '', label: t('logs.all_events') },
    ...(selectedEvent ? [{ value: selectedEvent, label: selectedEvent }] : [])], value: selectedEvent });
  ev.input.classList.add('log-event-filter');
  const onlyPresent = h('input', { type: 'checkbox', checked: params.get('only_present') !== '0', class: 'log-only-present' });
  const owner = ['admin', 'administrator'].includes(state.user.role) ? h('select', { class: 'log-user-filter' }) : null;
  lv.value = params.get('level') || '';
  job.value = params.get('job_id') || '';
  const box = h('div', {});
  const exportFiltered = h('a', { class: 'btn log-export', download: '' });
  const exportAll = h('a', { class: 'btn log-export-all', href: '/api/logs.csv?scope=all', download: '' });
  const exportNote = h('p', { class: 'hint log-export-note' });
  const visibilityNote = inlineNote();
  visibilityNote.classList.add('log-visibility-note');
  visibilityNote.hidden = true;
  const filters = filterControls({ event: ev, level: lv, job_id: job, ...(owner ? { owner, only_present: onlyPresent } : {}) },
    () => { selectedEvent = filters.get('event'); selectedOwner = filters.get('owner') || ''; offset = 0; return load(); },
    { only_present: '1' });
  let appliedFilters = new URLSearchParams();
  let eventCounts = {};
  const updateEvents = () => {
    ev.setOptions([{ value: '', label: t('logs.all_events') },
      ...Object.entries(eventCounts).filter(([code, count]) => owner ? !onlyPresent.checked || count > 0 || code === selectedEvent : count > 0)
        .sort(([a, x], [b, y]) => Number(y > 0) - Number(x > 0) || a.localeCompare(b))
        .map(([code, count]) => ({ value: code, label: `${code} (${fmt.number(count)})`, muted: count === 0,
          section: count > 0 ? 'logs.present' : 'logs.not_present' }))]);
    ev.setValue(selectedEvent);
  };
  onlyPresent.addEventListener('change', updateEvents);
  const updateExport = (d) => {
    const q = new URLSearchParams(appliedFilters);
    q.delete('offset'); q.delete('limit'); q.set('scope', 'filtered');
    exportFiltered.href = '/api/logs.csv?' + q;
    exportFiltered.setAttribute('aria-disabled', String(d.total === 0));
    if (d.total === 0) exportFiltered.removeAttribute('href');
    exportFiltered.textContent = t('logs.export_filtered', { count: d.total });
    exportAll.textContent = t('logs.export_all', { count: d.all_total });
    const username = selectedOwner === '__system__' ? t('logs.system') : d.users?.find((u) => u.id === selectedOwner)?.username;
    exportNote.textContent = owner
      ? (selectedOwner ? t('logs.export_user_note', { user: username || selectedOwner }) + ' ' + t('logs.export_all_note') : t('logs.export_all_note'))
      : t('logs.export_own_note');
  };
  exportFiltered.addEventListener('click', (event) => { if (exportFiltered.getAttribute('aria-disabled') === 'true') event.preventDefault(); });
  const clearFilters = () => filters.clear.click();
  const pagination = tablePaging(state.user.id, 'logs', (o) => { offset = o; load(); });
  const load = async () => {
    const q = new URLSearchParams({ offset, limit: pagination.query() });
    if (selectedEvent) q.set('event', selectedEvent);
    if (lv.value) q.set('level', lv.value);
    if (filters.get('job_id')) q.set('job_id', filters.get('job_id'));
    if (owner && selectedOwner) q.set('owner', selectedOwner);
    const d = await get('/api/logs?' + q);
    if (!await pagination.check(d.total, d.items.length)) return;
    appliedFilters = q; updateExport(d);
    visibilityNote.hidden = !owner || !selectedOwner || !d.not_visible;
    visibilityNote.textContent = t('logs.not_visible', { count: d.not_visible || 0,
      user: d.users?.find((u) => u.id === selectedOwner)?.username || selectedOwner });
    eventCounts = d.event_counts; updateEvents();
    if (owner) mount(owner, h('option', { value: '' }, t('logs.all_users')),
      h('option', { value: '__system__', selected: selectedOwner === '__system__' }, t('logs.system')),
      d.users.map((user) => h('option', { value: user.id, selected: selectedOwner === user.id }, user.username)));
    mount(box, d.items.length ? table(['logs.col_time', 'logs.col_level', 'logs.col_event', 'logs.col_message', 'logs.col_job', ...(owner ? ['admin.col_user'] : [])],
      d.items.map((r) => h('tr', {}, h('td', {}, instant(r.ts)), h('td', {}, r.level), h('td', { class: 'event-code' }, h('code', {}, r.event)),
        h('td', { lang: 'en', dir: 'ltr' }, r.message,
          r.event === 'FILE_UNREADABLE' ? h('p', { class: 'hint unreadable-help', lang: document.documentElement.lang }, t('progress.unreadable_help')) : null),
        h('td', {}, r.job_id ? r.job_kind ? jobLabel({ id: r.job_id, kind: r.job_kind }) : t('progress.job_number', { id: r.job_id }) : ''),
        owner ? h('td', {}, r.user || t('logs.system')) : null))) :
      h('div', { class: 'empty-state context-message' }, h('p', {}, t(filters.get('job_id') ? 'logs.no_job_events' : selectedEvent ? 'logs.no_code_events' : 'logs.empty', { code: selectedEvent, id: filters.get('job_id') })),
        button('logs.clear', clearFilters)),
    pagination.render(d.total, offset));
  };
  const eventField = field('logs.event', ev.el);
  eventField.classList.add('log-event-field');
  page(main, 'logs.title', 'logs.intro', stepGuide(0, await analysisState()), h('div', { class: 'filters log-filters' }, eventField,
    owner ? field('logs.only_present', onlyPresent) : null, field('logs.level', lv),
    owner ? field('admin.col_user', owner) : null,
    field('logs.job', job),
    filters.apply, filters.clear),
    h('div', { class: 'filters log-export-actions' }, exportFiltered, exportAll), exportNote,
    h('p', { class: 'hint security-log-note' }, h('a', { href: '#/security-activity' }, t('security.see_log'))),
    visibilityNote, box);
  await load();
}

// --- personal settings ------------------------------------------------------------------------------
export async function securityActivity(main, state, admin = ['admin', 'administrator'].includes(state.user.role)) {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  let selectedEvent = params.get('event') || '';
  const event = comboBox({ options: [{ value: '', label: t('logs.all_events') }], value: selectedEvent });
  const owner = admin ? h('select', {}) : null;
  const since = h('input', { type: 'date' });
  const until = h('input', { type: 'date' });
  let selectedUser = params.get('user') || '';
  let offset = 0;
  const box = h('div', {});
  const filtered = h('a', { class: 'btn', download: '' });
  const all = h('a', { class: 'btn', download: '' });
  const endpoint = admin ? '/api/admin/audit' : '/api/me/security-activity';
  const pagination = tablePaging(state.user.id, admin ? 'audit' : 'security', (next) => { offset = next; load(); });
  const load = async () => {
    const q = new URLSearchParams();
    for (const key of ['since', 'until']) {
      const value = filters.get(key);
      if (value) q.set(key, value.length === 10
        ? new Date(value + (key === 'until' ? 'T23:59:59.999' : 'T00:00:00')).toISOString() : value);
    }
    q.set('offset', offset); q.set('limit', pagination.query());
    if (selectedEvent) q.set('event', selectedEvent); else q.delete('event');
    if (selectedUser) q.set('user', selectedUser); else q.delete('user');
    const data = await get(endpoint + '?' + q);
    if (!await pagination.check(data.total, data.items.length)) return;
    event.setOptions([{ value: '', label: t('logs.all_events') }, ...Object.entries(data.event_counts)
      .map(([code, count]) => ({ value: code, label: `${code} (${fmt.number(count)})` }))]);
    event.setValue(selectedEvent);
    if (owner) {
      const value = selectedUser;
      mount(owner, h('option', { value: '' }, t('logs.all_users')),
        data.users.map((user) => h('option', { value: user, selected: value === user }, user)));
    }
    q.delete('offset'); q.delete('limit'); q.set('scope', 'filtered');
    filtered.href = endpoint + '.csv?' + q;
    filtered.textContent = t('logs.export_filtered', { count: data.total });
    filtered.setAttribute('aria-disabled', String(!data.total));
    if (!data.total) filtered.removeAttribute('href');
    all.href = endpoint + '.csv?scope=all';
    all.textContent = t('logs.export_all', { count: data.all_total });
    mount(box, data.items.length ? table(['logs.col_time', 'admin.col_user', 'security.source_ip', 'logs.col_event', 'logs.col_message'],
      data.items.map((row) => h('tr', {}, h('td', {}, instant(row.ts)), h('td', {}, row.user),
        h('td', {}, row.ip || t('common.na')), h('td', {}, h('code', {}, row.event)),
        h('td', { lang: 'en', dir: 'ltr' }, row.message)))) :
      h('p', { class: 'empty-state context-message' }, t(selectedEvent ? 'logs.no_code_events' : 'logs.empty', { code: selectedEvent })),
    pagination.render(data.total, offset));
  };
  const filters = filterControls({ event, ...(owner ? { user: owner } : {}), since, until }, () => {
    selectedEvent = filters.get('event'); selectedUser = filters.get('user') || ''; offset = 0; return load();
  });
  page(main, 'security.activity', null,
    h('p', { class: 'hint' }, t('security.trial')),
    h('p', { class: 'hint security-timezone' }, t('security.local_times', { zone:
      new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date()).find((part) => part.type === 'timeZoneName').value })),
    h('div', { class: 'filters log-filters' }, field('logs.event', event.el), owner ? field('admin.col_user', owner) : null,
      field('security.since', since), field('security.until', until), filters.clear),
    h('p', { class: 'hint' }, t('security.csv_utc')),
    h('div', { class: 'actions' }, filtered, all), box);
  await load();
  return { destroy: () => event.close() };
}

export async function me(main, state) {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const p1 = h('input', { type: 'password', autocomplete: 'new-password' });
  const p2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const checklist = passwordChecklist(p1, { username: () => state.user.username });
  bindFieldValidation(cur, (value) => !value ? t('validation.required') : '');
  bindFieldValidation(p1, checklist.validate);
  bindFieldValidation(p2, (value) => !value ? t('validation.required') : value !== p1.value ? t('error.password_mismatch') : '');
  page(main, 'me.title', null,
    state.user.must_change_password ? inlineNote(t('me.must_change')) : null,
    kv([['me.username', state.user.username], ['me.role', t('role.' + state.user.role)]]),
    h('form', { class: 'form', onsubmit: async (e) => {
      e.preventDefault();
      if (!validateFields(cur, p1, p2)) return;
      const submit = e.submitter;
      if (submit) actionAvailability(submit, false, t('validation.pending'));
      try {
        await post('/api/me/password', { current: cur.value, password: p1.value, password_confirm: p2.value });
        [cur, p1, p2].forEach(clearFieldError);
        toast(t('me.password_changed'), 'ok');
        cur.value = p1.value = p2.value = '';
        window.dispatchEvent(new CustomEvent('po:password-changed'));
      } catch (err) {
        const input = { bad_current_password: cur, password_mismatch: p2, weak_password: p1 }[err.code];
        if (input) fieldError(input, err.message, { clear: input === cur, focus: true });
        else toast(err.message, 'error');
      } finally {
        if (submit?.isConnected) actionAvailability(submit, true, '');
      }
    } }, h('h2', {}, t('user.change_password')), field('me.current', cur), field('me.new', p1), checklist.el, field('me.confirm', p2),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'btn primary' }, t('common.save')))));
}
