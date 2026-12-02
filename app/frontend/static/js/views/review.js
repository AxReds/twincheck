// Review queue and review screen (media on one side, all target fields on the other).
import { h, mount, button, field, table, toast, badge, actionAvailability, modal,
  bindFieldValidation, validateFields, fieldError } from '../dom.js';
import { t, fmt } from '../i18n.js';
import { get, post } from '../api.js';
import { tablePaging, waitForJob, poll, stepGuide, analysisSummary, pageFilters } from '../components.js';

const KINDS = ['', 'meta_conflict', 'no_date', 'date_utc', 'move_conflict', 'verify_mismatch', 'reconcile_missing', 'reconcile_modified', 'reconcile_new', 'reconcile_moved'];
const previewRequests = new Map();

export function listReturnLink(link, target) {
  const update = (event) => {
    if (event) pageFilters().save({ scroll: String(Math.max(0, Math.round(window.scrollY || 0))) });
    link.href = target + (target.includes('?') ? '&' : '?') + 'return=' + encodeURIComponent(location.hash);
  };
  update();
  link.addEventListener('click', update);
  return link;
}

export function detailNavigation(label, fallback, item) {
  const value = new URLSearchParams(location.hash.split('?')[1] || '').get('return');
  const href = /^#\/(?:metadata(?:\/review)?|duplicates|jobs|report)(?:\?[^#]*)?$/.test(value || '') ? value : fallback;
  const back = () => { location.hash = href; };
  const escape = (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open], .modal-overlay')) {
      event.preventDefault();
      const menu = document.querySelector('.review-more[open]');
      if (menu) { menu.open = false; menu.querySelector('summary').focus(); return; }
      back();
    }
  };
  document.addEventListener('keydown', escape);
  return { el: h('div', { class: 'detail-header' },
    h('button', { type: 'button', class: 'btn secondary', title: t('review.back_to_list'), onclick: back }, '← ', t('review.list')),
    h('span', {}, '› ', item)), destroy: () => document.removeEventListener('keydown', escape), href };
}

export function restoreListScroll() {
  const value = Number(pageFilters().get('scroll'));
  if (Number.isFinite(value) && value >= 0) window.scrollTo(0, Math.min(value, 10000000));
}

export function trackListScroll() {
  const route = location.hash.split('?')[0];
  const save = () => {
    if (location.hash.split('?')[0] === route)
      pageFilters().save({ scroll: String(Math.max(0, Math.round(window.scrollY || 0))) });
  };
  window.addEventListener('scroll', save, { passive: true });
  return () => window.removeEventListener('scroll', save);
}

function noDate(value) {
  return value ? fmt.localDate(value) : h('span', { title: t('review.no_reliable_date'), 'aria-label': t('review.no_reliable_date') }, '—');
}

function releasePreview(promise) {
  promise.then((value) => { if (value?.url) URL.revokeObjectURL(value.url); }, (error) => {
    if (error.name !== 'AbortError') console.warn('PREVIEW_CACHE_RELEASE_FAILED', error.name);
  });
}

export function clearPreviewCache() {
  for (const promise of previewRequests.values()) releasePreview(promise);
  previewRequests.clear();
}

function requestPreview(id) {
  if (!previewRequests.has(id)) {
    previewRequests.set(id, get(`/api/review/${id}/preview`, { raw: true }).then(async (response) => {
      if (response.status === 202) return { pending: true };
      if (!response.ok) throw new Error(t('review.preview_error', { status: response.status }));
      const blob = await response.blob();
      return { url: URL.createObjectURL(blob), type: blob.type };
    }));
  }
  return previewRequests.get(id);
}

export async function list(main, state, options = {}) {
  let offset = Math.max(0, Number(pageFilters().get('offset')) || 0);
  const filters = pageFilters({ status: 'pending' });
  const status = h('select', {}, ['all', 'pending', 'decided'].map((s) => h('option', { value: s }, t('review.status.' + s))));
  const kind = h('select', {}, KINDS.map((k) => h('option', { value: k }, k ? t('review.kind.' + k) : t('review.all_kinds'))));
  status.value = filters.get('status');
  kind.value = filters.get('kind');
  const search = h('input', { type: 'search', value: filters.get('search'), 'aria-label': t('library.file_search') });
  let appliedSearch = search.value;
  const box = h('div', { class: 'library-list' });
  const scopeQuery = options.scope === 'all' ? '&scope=all' : '';
  const flowStatus = options.flowStatus || await get('/api/library/status');
  const noSources = flowStatus.no_sources || (options.scope !== 'all' && flowStatus.own_no_sources);
  const writable = options.scope !== 'all' && options.canWrite !== false;
  const ownerReason = t('error.library_owner_only');
  const notice = noSources ? null : flowStatus.exists
    ? (flowStatus.stale ? h('p', { class: 'notice warn' }, t('analysis.stale'), ' ',
      h('a', { href: '#/analyze' }, t('analysis.update'))) : null)
    : h('p', { class: 'notice warn' }, t('analysis.empty'), ' ',
      h('a', { class: 'btn primary', href: '#/analyze' }, t('scan.analyze_library')));
  const counts = h('p', { class: 'summary' });
  const population = h('div', {});
  const start = h('a', { class: 'btn primary start-review' }, t('meta.start_review'));
  actionAvailability(start, false, t('analysis.no_results'));
  const pagination = tablePaging(state.user.id, 'review', (o) => { offset = o; filters.save({ offset }); refresh(); });
  const open = (id) => listReturnLink(h('a', { class: 'btn secondary' }, t('review.open')), '#/metadata/review/' + id);
  const load = async () => {
    if (noSources || !flowStatus.exists || flowStatus.empty) {
      counts.hidden = true;
      mount(box, noSources ? null : h('p', { class: 'notice' }, t('analysis.no_results')));
      return;
    }
    const q = new URLSearchParams({ status: status.value, offset, limit: pagination.query() });
    if (kind.value) q.set('kind', kind.value);
    if (appliedSearch) q.set('search', appliedSearch);
    if (options.scope === 'all') q.set('scope', 'all');
    const d = await get('/api/review?' + q);
    if (!await pagination.check(d.total, d.items.length)) return;
    counts.textContent = reviewCounts(d.review_counts);
    const first = await get('/api/review?status=pending&limit=10' + scopeQuery + (kind.value ? '&kind=' + encodeURIComponent(kind.value) : '') +
      (appliedSearch ? '&search=' + encodeURIComponent(appliedSearch) : ''));
    const firstWritable = first.items.find((row) => row.can_write !== false);
    if (firstWritable) listReturnLink(start, '#/metadata/review/' + firstWritable.id);
    actionAvailability(start, writable && Boolean(firstWritable), !writable || first.items.length && !firstWritable ? ownerReason : t('review.empty'));
    if (!options.embedded) mount(population, analysisSummary(d.population));
    mount(box, d.items.length ? table([...(options.scope === 'all' ? ['admin.col_user'] : []), 'review.col_kind', 'review.col_file', 'review.col_folder', 'review.chosen_date',
      'review.col_decision', ''],
      d.items.map((r) => h('tr', {}, options.scope === 'all' ? h('td', {}, r.user) : null,
        h('td', {}, badge(t('review.kind.' + r.kind), 'warn')),
        h('td', {}, r.file ? h('code', {}, r.file.name) : h('code', {}, r.details.path || '')),
        h('td', {}, r.file ? h('code', {}, r.file.folder) : ''),
        h('td', {}, noDate(r.file?.chosen_date)),
        h('td', { class: 'review-decision' }, r.status === 'decided' || r.status === 'needs_recheck'
          ? [badge(t('review.status.' + r.status), r.status === 'decided' ? 'ok' : 'warn'), ' '] : null,
        r.status === 'skipped' && r.skipped_at ?
          h('span', { class: 'muted' }, t('review.postponed_on', { date: fmt.date(r.skipped_at) })) : r.decision_kind ? [
          t('review.decision.' + r.decision_kind), r.decision?.date ? ' · ' + fmt.localDate(r.decision.date) : '',
        ] : '\u2014'),
        h('td', {}, open(r.id))))) : h('p', { class: 'muted' }, t('review.empty')),
    pagination.render(d.total, offset));
    restoreListScroll();
  };
  const refresh = () => load().catch((error) => { if (error.name !== 'AbortError') toast(error.message, 'error'); });
  const clear = button('logs.clear', () => { status.value = 'pending'; kind.value = ''; search.value = ''; appliedSearch = ''; changeFilters(); });
  const updateClear = () => { clear.hidden = status.value === 'pending' && !kind.value && !search.value && !appliedSearch; };
  const changeFilters = () => { offset = 0; filters.save({ status: status.value, kind: kind.value, search: appliedSearch, offset: '', scroll: '' }); updateClear(); refresh(); };
  status.addEventListener('change', changeFilters);
  kind.addEventListener('change', changeFilters);
  search.addEventListener('input', updateClear);
  search.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); appliedSearch = search.value.trim(); changeFilters(); } });
  updateClear();
  mount(main, options.embedded ? null : [
    h('h1', { class: 'sr-only' }, t('review.title')), stepGuide(2, flowStatus), h('p', { class: 'intro' }, t('review.intro')), notice, counts],
    population, h('div', { class: 'filters' }, field('review.filter_status', status), field('review.filter_kind', kind),
      field('library.file_search', search), start, clear), box,
    options.embedded ? null : [h('h2', {}, t('review.write_title')), h('p', { class: 'hint' }, t('review.write_help'))],
    !options.embedded && flowStatus.exists && h('div', { class: 'actions' }, actionAvailability(button('review.write_plan', async (event) => {
      event.currentTarget.disabled = true;
      try { const r = await post('/api/review/plan'); toast(t('job.started', { id: r.job_id }), 'ok'); const j = await waitForJob(r.job_id); if (j.status === 'completed') location.hash = '#/plans/' + r.job_id; } catch (e) { toast(e.message, 'error'); }
      finally { if (event.currentTarget?.isConnected) event.currentTarget.disabled = false; }
    }, 'primary'), writable && options.writableFields > 0, writable ? t('meta.nothing_to_write') : ownerReason)));
  await load();
  return { destroy: trackListScroll() };
}

export function reviewCounts(counts = {}) {
  return t('review.live_counts', { flagged: counts.needs_recheck || 0, decided: counts.decided || 0, pending: counts.pending || 0 });
}

function mediaView(reviewId, f) {
  const box = h('div', { class: 'media' }, h('p', { class: 'muted' }, t('review.loading_preview')));
  const show = async () => {
    let preview;
    try { preview = await requestPreview(reviewId); }
    catch (e) { stop(); mount(box, h('p', { class: 'notice error' }, e.message)); return; }
    if (preview.pending) {
      previewRequests.delete(reviewId);
      mount(box, h('p', { class: 'muted' }, t('review.generating_preview')));
      return;
    }
    stop();
    if (f.media_kind === 'video') {
      const v = h('video', { src: preview.url, controls: true, preload: 'metadata', playsinline: true });
      v.addEventListener('error', () => box.appendChild(h('p', { class: 'notice warn' }, t('review.cannot_play'))));
      mount(box, v);
    } else {
      mount(box, h('img', { src: preview.url, alt: f.name, loading: 'lazy' }));
    }
    const enlarge = button('review.enlarge', () => {
      const previous = document.activeElement;
      const previewMedia = f.media_kind === 'video'
        ? h('video', { src: preview.url, controls: true, playsinline: true })
        : h('img', { src: preview.url, alt: f.name });
      const dialog = h('dialog', { class: 'preview-dialog', 'aria-label': t('review.enlarge') }, previewMedia,
        button('common.close', () => dialog.close()));
      dialog.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dialog.close(); }
      });
      document.body.appendChild(dialog);
      dialog.addEventListener('close', () => { dialog.remove(); if (previous?.isConnected) previous.focus(); });
      dialog.showModal();
    }, 'small');
    box.appendChild(enlarge);
    box.querySelector('img')?.addEventListener('click', () => enlarge.click());
  };
  const stop = poll(show, 2500);
  return { el: box, stop, destroy: () => {
    const current = previewRequests.get(reviewId);
    if (current) releasePreview(current);
    previewRequests.delete(reviewId);
  } };
}

function candidateList(cands, fieldName) {
  if (!cands || !cands.length) return h('span', { class: 'missing' }, t('review.missing'));
  return h('ul', { class: 'cands' }, cands.map((c) => h('li', {}, h('code', {}, (fieldName === 'dimensions' ? fmt.dimensions(c.value) : wallDate(c.value)) + (c.offset ? ' ' + c.offset : '')), ' ',
    h('span', { class: 'muted small' }, c.tag + ' · ' + (c.source === 'file' ? t('review.source_file') : c.source) + (c.semantic === 'utc' ? ' · ' + t('review.utc') : '')))));
}

function wallDate(value) {
  if (!value) return t('common.na');
  return /^\d{4}-\d{2}-\d{2}[T ]/.test(String(value)) ? String(value).replace('T', ' ').slice(0, 19) : String(value);
}

function metadataError(name, value) {
  const text = value.trim();
  if (!text) return '';
  if (['date', 'datetime_original', 'create_date'].includes(name)) {
    const date = name !== 'date' && text.length <= 10 ? text + ' 00:00:00' : text;
    const parts = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(date);
    if (!parts) return t('error.invalid_date');
    const [year, month, day, hour, minute, second = 0] = parts.slice(1, 7).map((part) => part === undefined ? 0 : Number(part));
    const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return year && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] && hour < 24 && minute < 60 && second < 60
      ? '' : t('error.invalid_date');
  }
  if (name === 'gps') {
    const parts = text.split(',').map((part) => part.trim());
    const [latitude, longitude] = parts.map(Number);
    return parts.length >= 2 && parts[0] && parts[1] && Number.isFinite(latitude) && Number.isFinite(longitude) &&
      Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? '' : t('error.invalid_coordinates');
  }
  if (name === 'offset') return /^[+-](0\d|1[0-4]):[0-5]\d$/.test(text) ? '' : t('error.invalid_offset');
  if (name === 'orientation') return /^[1-8]$/.test(text) ? '' : t('error.invalid_orientation');
  return text.length > 2000 ? t('error.too_long') : '';
}

export async function item(main, state, [id]) {
  requestPreview(id).catch(() => {});
  const r = await get('/api/review/' + id);
  if (r.next_id) requestPreview(r.next_id).catch(() => {});
  const f = r.file;
  const writable = r.can_write !== false;
  const ownerReason = t('error.library_owner_only');
  const navigation = detailNavigation('nav.metadata', '#/metadata/review', f?.name || '#' + id);
  const nextLink = (nextId) => nextId ? '#/metadata/review/' + nextId + '?return=' + encodeURIComponent(navigation.href) : navigation.href;
  const inputs = {};
  const dateChoice = h('select', {}, h('option', { value: '' }, t('review.date_keep')));
  const organizingDate = h('input', { type: 'text', class: 'organizing-date', inputmode: 'text',
    placeholder: t('review.example_date'), 'aria-label': t('review.date_choice') });
  bindFieldValidation(organizingDate, (value) => metadataError('date', value));
  organizingDate.value = r.decision?.date ? wallDate(r.decision.date) : '';
  let committedDate = organizingDate.value;
  let committedChoice = '';
  let committedProposal = null;
  organizingDate.addEventListener('input', () => {
    dateChoice.value = '';
    selectedProposal = null;
  });
  let selectedProposal = null;
  const clearDateEdits = async () => {
    const edits = ['datetime_original', 'create_date'].map((key) => inputs[key]).filter((input) => input?.value.trim());
    if (!edits.length) return true;
    if (!await modal({ titleKey: 'review.clear_unsaved_title', body: h('p', {}, t('review.clear_unsaved')),
      confirmKey: 'common.continue' })) return false;
    edits.forEach((input) => { input.value = ''; input.dispatchEvent(new Event('input')); });
    return true;
  };
  const applyProposal = (proposal) => {
    if (!proposal) return;
    const apply = () => {
      organizingDate.value = wallDate(proposal.value);
      dateChoice.value = proposal.value;
      selectedProposal = { source: proposal.source || proposal.origin, tag: proposal.tag };
      committedDate = organizingDate.value;
      committedChoice = dateChoice.value;
      committedProposal = selectedProposal;
    };
    if (!['datetime_original', 'create_date'].some((key) => inputs[key]?.value.trim())) { apply(); return; }
    return clearDateEdits().then((confirmed) => { if (confirmed) apply(); });
  };
  organizingDate.addEventListener('change', async () => {
    if (organizingDate.value && !await clearDateEdits()) {
      organizingDate.value = committedDate;
      dateChoice.value = committedChoice;
      selectedProposal = committedProposal;
      return;
    }
    committedDate = organizingDate.value;
    committedChoice = dateChoice.value;
    committedProposal = selectedProposal;
  });
  const allDates = [];
  if (r.date_candidates) {
    for (const c of r.date_candidates) allDates.push({ ...c, label: c.tag });
  } else for (const row of r.fields || []) {
    if (row.field === 'datetime_original' || row.field === 'create_date') for (const c of row.candidates) allDates.push({ ...c, source: 'exif', label: c.tag });
  }
  for (const p of r.proposals) allDates.push({ ...p, source: p.source || p.origin, label: t('review.origin.' + p.origin) });
  for (const d of allDates) dateChoice.appendChild(h('option', { value: d.value }, wallDate(d.value) + ' — ' + d.label +
    (d.timezone ? ' · ' + d.timezone : '')));
  const rows = (r.fields || []).map((row) => {
    let editor = null;
    if (row.writable && !row.present) {
      const isDate = row.field === 'datetime_original' || row.field === 'create_date';
      const inp = h('input', { type: 'text', class: 'metadata-new-value' + (isDate ? ' date-input' : ''), 'aria-label': t('field.' + row.field),
        placeholder: t('review.example_' + (isDate ? 'date' : row.field)) });
      bindFieldValidation(inp, (value) => metadataError(row.field, value));
      const prop = r.proposals.find((p) => p.field === row.field);
      if (prop) inp.dataset.proposal = prop.value;
      inputs[row.field] = inp;
      editor = inp;
    }
    const proposals = r.proposals.filter((p) => p.field === row.field).map((p) => h('div', { class: 'proposal small' },
      badge(t('review.proposal'), 'info'), ' ', h('code', {}, wallDate(p.value)), ' ', t('review.origin.' + p.origin),
      p.timezone ? ' · ' + p.timezone : '', ' ',
      inputs[row.field] ? h('button', { type: 'button', class: 'btn secondary', title: writable ? t('review.effect.proposal') : ownerReason,
        disabled: !writable, 'aria-description': writable ? t('review.effect.proposal') : ownerReason,
        onclick: () => applyProposal(p) }, t('review.use_proposal')) : null));
    return h('tr', { class: row.present ? '' : 'is-missing' }, h('th', { scope: 'row' }, t('field.' + row.field)),
      h('td', {}, candidateList(row.candidates, row.field), row.fill ? h('div', { class: 'small' }, badge(t('review.auto_fill'), 'ok'), ' ', h('code', {}, String(row.fill.value)), ' ← ', row.fill.from) : null, proposals),
      h('td', {}, editor || (row.present ? h('span', { class: 'muted small' }, t('review.present_readonly')) : h('span', { class: 'muted small' }, t('review.not_writable')))));
  });
  dateChoice.addEventListener('change', async () => {
    const choice = allDates[dateChoice.selectedIndex - 1];
    if (choice) {
      await applyProposal(choice);
      dateChoice.value = committedChoice;
    } else {
      selectedProposal = null;
      committedProposal = null;
      organizingDate.value = committedDate = '';
      committedChoice = '';
    }
  });
  const scope = h('select', {}, ['item', 'folder', 'group'].map((s) => h('option', { value: s }, t('review.scope.' + s))));
  let saving = false;
  const decide = async (action, next = false, dateOverride = null, proposalOverride = null) => {
    if (saving || !writable) return;
    if (action === 'save' && !validateFields(organizingDate, ...Object.values(inputs))) return;
    saving = true;
    const fields = {};
    if (!dateOverride) for (const [k, el] of Object.entries(inputs)) if (el.value) fields[k] = el.value;
    try {
      const date = dateOverride || organizingDate.value || dateChoice.value;
      const res = await post('/api/review/' + id, { action, fields, date: date ? date.replace(' ', 'T') : undefined,
        proposal: dateOverride ? proposalOverride : selectedProposal, scope: scope.value });
      window.dispatchEvent(new CustomEvent('po:data-changed'));
      toast(t(action === 'skip' ? 'review.postponed' : 'review.saved', { count: res.updated }), 'ok');
      if (next) location.hash = nextLink(res.next_id);
      else {
        navigation.destroy();
        if (media) { media.stop(); media.destroy(); }
        state.view = await item(main, state, [id]);
      }
    } catch (e) {
      const input = e.params?.field === 'date' ? organizingDate : inputs[e.params?.field];
      if (input) fieldError(input, e.message, { focus: true });
      else toast(e.message, 'error');
    }
    finally { saving = false; }
  };
  const action = (label, effect, callback, cls = '') => {
    const control = button(label, callback, cls);
    actionAvailability(control, writable, ownerReason);
    if (writable) { control.title = t(effect); control.setAttribute('aria-description', control.title); }
    return control;
  };
  const topProposal = r.recheck_proposal || r.proposals.find((proposal) =>
    ['datetime_original', 'create_date'].includes(proposal.field)) || allDates[0];
  const useProposal = action('review.use_proposal', 'review.effect.proposal', () => {
    const proposal = allDates[dateChoice.selectedIndex - 1] || topProposal;
    if (!proposal) return;
    return applyProposal(proposal);
  });
  if (writable && !topProposal) actionAvailability(useProposal, false, t('review.no_proposal'));
  const more = h('details', { class: 'review-more' },
    h('summary', { class: 'btn secondary', title: t('review.more_actions'), 'aria-label': t('review.more_actions') }, '⋯'),
    h('div', { class: 'review-more-menu' },
      action('common.save', 'review.effect.save', () => decide('save')),
      action('review.leave_next', 'review.effect.leave', () => decide('keep', true)),
      r.status === 'decided' && !r.applied ? action('review.reopen', 'review.effect.reopen', async () => {
        try { await post(`/api/review/${id}/reopen`); window.dispatchEvent(new CustomEvent('po:data-changed')); navigation.destroy(); media?.stop(); media?.destroy(); state.view = await item(main, state, [id]); }
        catch (e) { toast(e.message, 'error'); }
      }) : null));
  const media = f ? mediaView(Number(id), f) : null;
  mount(main,
    navigation.el,
    h('div', { class: 'review-head' }, badge(t('review.kind.' + r.kind), 'warn'), ' ',
      r.status === 'skipped' ? null : badge(t('review.status.' + r.status), ''),
      r.status === 'skipped' && r.skipped_at ? h('span', { class: 'muted' }, t('review.postponed_on', { date: fmt.date(r.skipped_at) })) : null),
    h('div', { class: 'review' },
      h('div', { class: 'review-side' },
        r.recheck_reason ? h('div', { class: 'notice warn recheck-notice' },
          t('review.recheck_notice', { stored: wallDate(r.decision?.date), timezone: r.library_timezone,
            suggested: wallDate(r.recheck_proposal?.value) })) : null,
        !writable ? h('p', { class: 'notice' }, ownerReason) : null,
        h('div', { class: 'review-controls' },
          field('review.date_choice', organizingDate, 'review.date_format'),
          h('div', { class: 'review-proposal' }, field('review.decision_label', dateChoice),
            topProposal ? h('p', { class: 'proposal-summary' }, badge(t('review.proposal'), 'info'), ' ',
              h('code', {}, wallDate(topProposal.value)), topProposal.timezone ? ' · ' + topProposal.timezone : '') : null, useProposal),
          field('review.apply_scope', scope),
          h('div', { class: 'actions review-actions' },
            action('review.save_next', 'review.effect.save_next', () => decide('save', true), 'primary'),
            action('review.skip', 'review.effect.postpone', () => decide('skip', true)), more),
          h('p', { class: 'hint' }, t('review.organizing_help')),
          h('p', { class: 'hint' }, t('review.writing_help'))),
        f ? h('dl', { class: 'kv' }, h('dt', {}, t('review.file_name')), h('dd', {}, h('code', {}, f.name)),
          h('dt', {}, t('review.file_path')), h('dd', {}, h('code', {}, f.path)),
          f.origin && f.origin !== f.path ? [h('dt', {}, t('review.file_origin')), h('dd', {}, h('code', {}, f.origin))] : null,
          h('dt', {}, t('review.chosen_date')), h('dd', {}, noDate(f.chosen_date), f.chosen_date_source ? h('span', { class: 'muted small' }, ' · ' + f.chosen_date_source) : null,
            f.date_flags === 'utc_ambiguous' ? h('div', { class: 'notice warn small' }, t('review.utc_ambiguous')) : null),
          f.duration ? [h('dt', {}, t('field.duration')), h('dd', {}, fmt.number(f.duration, { maximumFractionDigits: 1 }))] : null) : null,
        Object.keys(r.details).length ? h('dl', { class: 'details' },
          Object.entries(r.details).map(([key, value]) => [
            h('dt', {}, t('review.detail_label', { name: key })),
            h('dd', {}, typeof value === 'object' ? t('review.detail_values', { count: Object.keys(value || {}).length }) : String(value)),
          ])) : null,
        rows.length ? table(['review.col_field', 'review.col_values', 'review.col_edit'], rows) : null),
      h('aside', { class: 'review-preview' },
        media ? media.el : h('div', { class: 'media' }, h('p', { class: 'muted' }, t('review.no_file'))))));
  if (!writable) for (const control of main.querySelectorAll('input, select')) {
    control.disabled = true;
    control.title = ownerReason;
    control.setAttribute('aria-description', ownerReason);
  }
  return { destroy: () => { navigation.destroy(); document.querySelector('.preview-dialog')?.close(); if (media) { media.stop(); media.destroy(); } } };
}
