import { h, svg, instant } from './dom.js';
import { t, fmt } from './i18n.js';
import { kv } from './components.js';

function gauge(value, maximum, label) {
  const fraction = value == null || !maximum ? 0 : Math.max(0, Math.min(1, value / maximum));
  const arc = 'M15 60 A45 45 0 0 1 105 60';
  return h('div', { class: 'system-gauge' },
    svg('svg', { viewBox: '0 0 120 80', role: 'img', 'aria-label': label + ': ' + fmt.number(value) }, [
      svg('path', { d: arc, fill: 'none', stroke: 'var(--line)', 'stroke-width': 8 }),
      svg('path', { d: arc, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 8,
        'stroke-dasharray': `${fraction * Math.PI * 45} ${Math.PI * 45}` }),
      svg('text', { x: 60, y: 58, fill: 'var(--fg)', 'text-anchor': 'middle', 'font-size': 16 }, [fmt.number(value)]),
    ]), h('p', {}, label));
}

function bar(label, data = {}) {
  const level = data.used_pct >= 95 ? 'crit' : data.used_pct >= 85 ? 'warn' : '';
  const usage = data.used == null ? t('common.na') : data.total == null
    ? fmt.bytes(data.used) + ' · ' + t(data.limit_status === 'unlimited' ? 'system.no_limit' : 'system.limit_unavailable')
    : fmt.bytes(data.used) + ' / ' + fmt.bytes(data.total);
  return h('div', { class: 'system-bar' }, h('strong', {}, label),
    data.total && data.used != null ? h('progress', { max: data.total, value: data.used, class: level, 'aria-label': label }) : null,
    h('p', {}, data.free == null
      ? usage
      : t('disk.usage', { used: fmt.bytes(data.used), free: fmt.bytes(data.free), total: fmt.bytes(data.total) })),
    data.reserved > 0 ? h('p', { class: 'hint' }, t('disk.reserved', { size: fmt.bytes(data.reserved) })) : null);
}

export function renderSystem(data, scope = null) {
  const card = (title, body) => h('section', { class: 'card system-card' }, h('h3', {}, t(title)),
    scope ? h('p', { class: 'dashboard-scope' }, scope) : null, body);
  const database = data.database || {};
  const memory = data.memory || {};
  const volumes = data.volumes || {};
  const uptime = data.uptime || {};
  const sameDisk = volumes.data?.device != null && volumes.data.device === volumes.state?.device;
  const container = memory.container || {};
  return h('section', { class: 'system-section' }, h('h2', {}, t('dashboard.system')),
    h('div', { class: 'system-cards' },
      card('header.cpu', [
        h('div', { class: 'system-gauges' }, [1, 5, 15].map((minutes, index) =>
          gauge(data.cpu?.load?.[index], data.cpu?.cores, t('system.load', { minutes })))),
        h('p', {}, t('system.process_cpu'), ': ', data.cpu?.process == null ? t('system.measuring') : fmt.percent(data.cpu.process)),
      ]),
      card('header.memory', [bar(t('header.host'), memory.host || {}),
        bar(t(container.source === 'process' ? 'system.process_memory' : 'system.container'), container),
        container.source === 'process' ? h('p', { class: 'hint' }, t('system.container_unavailable')) : null]),
      card('system.storage', sameDisk
        ? [bar('/data · /state', volumes.data), h('p', { class: 'hint' }, t('system.same_disk'))]
        : [bar('/data', volumes.data), bar('/state', volumes.state)]),
      card('header.uptime', kv([
        ['system.server_time', instant(data.server_time)],
        ['system.host_uptime', fmt.duration(uptime.system)], ['system.app_uptime', fmt.duration(uptime.app)],
      ])),
      card('header.database', kv([
        ['db.type', database.type ? t('db.type.' + database.type) : t('common.na')],
        ['db.schema_version', database.schema_version || t('common.na')], ['report.col_size', fmt.bytes(database.size)],
        ['system.status', t(database.connected ? 'db.connected_status' : 'db.unreachable_status')],
      ])),
      card('header.version', [
        kv([['header.version', data.version], ['system.build_date', data.build_date || t('common.na')],
          ['dashboard.system', [data.os, data.arch, data.kernel].filter(Boolean).join(' · ')],
          ['header.host', data.host]]),
        h('p', {}, '/health: ', data.health?.status || t('common.na')),
      ])));
}
