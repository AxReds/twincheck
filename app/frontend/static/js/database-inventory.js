import { h, table } from './dom.js';
import { t, fmt } from './i18n.js';

export function databaseInventory(inventory, username = null) {
  if (!inventory?.files || !inventory?.duplicate_groups) return null;
  return h('div', { class: 'rc17-db-inventory' },
    table(['db.inventory_scope', 'reset.count.files', 'reset.count.dup_groups'],
      [['total', 'db.inventory_total'], ['inside_sources', 'db.inventory_current'], ['outside_sources', 'db.inventory_outside']].map(([key, label]) =>
        h('tr', {}, h('td', {}, username ? t('reset.inventory.' + key, { user: username }) : t(label)), h('td', {}, fmt.number(inventory.files[key])),
          h('td', {}, fmt.number(inventory.duplicate_groups[key]))))),
    h('p', { class: 'hint' }, t('db.inventory_help')));
}
