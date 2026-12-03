// Parameters sent but not in the QA sheet: listed per fire (extraParamsOf / checkOccurrence) and added to
// "Needed by the sheet" after the sheet's own, with a "Recommend removal" chip. The result is not affected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extraParamsOf, checkOccurrence, globalParamsOf } from '../src/validator.js';
import { neededPayload, neededSvg, REMOVAL_CHIP } from '../src/neededImage.js';
import { UNDEFINED_VALUE } from '../src/dataLayer.js';

const group = { event: 'view_item_list', paramRows: [
  { row: 2, param: 'currency', level: 'event', type: 'string' },
  { row: 3, param: 'item_list_id', level: 'event', type: 'string' },
  { row: 4, param: 'item_id', level: 'item', type: 'string' },
  { row: 5, param: 'item_brand', level: 'item', type: 'string' },
] };
const globals = { event: 'Global Parameters', paramRows: [{ row: 9, param: 'page_type', level: 'event' }] };
const occ = { name: 'view_item_list', origin: 'web', params: {
  user_segment: 'Aramco', currency: 'SAR', 'gtm.uniqueEventId': 7, ga_session_id: '1', page_type: 'Search', item_list_id: 'search_results',
  sales_channel: 'Punchout',
  items: [
    { item_id: '1', parent_id: 'A1', item_brand: UNDEFINED_VALUE, shelf_price: 2250 },
    { item_id: '2', item_brand: 'X', item_url: 'https://x/p/2' },
  ],
} };

test('extraParamsOf: sent but not in the sheet, in the order sent; internal, global and items skipped', () => {
  const gp = globalParamsOf(new Map([[group.event, group], [globals.event, globals]]));
  assert.deepEqual(extraParamsOf(occ, group, gp), { event: ['user_segment', 'sales_channel'], item: ['parent_id', 'shelf_price', 'item_url'] });
  // A sheet without item rows: the items array as a whole is the extra.
  const noItems = { event: 'x', paramRows: [{ param: 'currency', level: 'event' }] };
  assert.deepEqual(extraParamsOf(occ, noItems, gp).item, []);
  assert.ok(extraParamsOf(occ, noItems, gp).event.includes('items'));
});

test('checkOccurrence: extras listed, the result unchanged; none on the global group', () => {
  const gp = new Set(['page_type']);
  const res = checkOccurrence(occ, group, { globalParams: gp });
  assert.deepEqual(res.extras.event, ['user_segment', 'sales_channel']);
  const without = checkOccurrence({ ...occ, params: { currency: 'SAR', item_list_id: 'a', items: occ.params.items.map(({ item_id, item_brand }) => ({ item_id, item_brand })) } }, group, {});
  assert.equal(res.status, without.status, 'extras do not change the status');
  assert.deepEqual(checkOccurrence(occ, globals, { global: true }).extras, { event: [], item: [] });
});

test('"Needed by the sheet": extras after the sheet params, per item only where sent, with the chip', () => {
  const extras = extraParamsOf(occ, group, new Set(['page_type']));
  const p = neededPayload(group, occ, {}, extras);
  assert.deepEqual(Object.keys(p.ecommerce), ['currency', 'item_list_id', 'user_segment', 'sales_channel', 'items']);
  assert.deepEqual(Object.keys(p.ecommerce.items[0]), ['item_id', 'item_brand', 'parent_id', 'shelf_price']);
  assert.deepEqual(Object.keys(p.ecommerce.items[1]), ['item_id', 'item_brand', 'item_url']);
  // Without extras: as before.
  assert.deepEqual(Object.keys(neededPayload(group, occ).ecommerce), ['currency', 'item_list_id', 'items']);
  const svg = neededSvg(p, '', () => null, { extras, openItems: [0, 1] });
  assert.equal(svg.split(REMOVAL_CHIP).length - 1, 5, 'one chip per extra shown: 2 event + 2 in item 0 + 1 in item 1');
  assert.doesNotMatch(neededSvg(neededPayload(group, occ), '', () => null, {}), new RegExp(REMOVAL_CHIP));
});
