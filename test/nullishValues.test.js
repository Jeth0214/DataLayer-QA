// Keys sent as undefined / null / "" are sent, not missing: the hook keeps them, the validator reports
// "Found undefined value." / "Found null value." / "Found empty string value." and "Needed by the sheet" shows them
// as sent, for the developer to see.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { normalizePush, typesOf, UNDEFINED_VALUE } from '../src/dataLayer.js';
import { checkParam, UNDEFINED_FOUND, NULL_FOUND, EMPTY_FOUND } from '../src/validator.js';
import { neededPayload, neededSvg } from '../src/neededImage.js';

const HOOK = fs.readFileSync(new URL('../extension/pageHook.js', import.meta.url), 'utf8');

/** Runs extension/pageHook.js in a bare page-like context and returns what one push sends to the tool. */
function pageHook() {
  const sent = [];
  const window = { __qaPush: (p) => sent.push(JSON.parse(JSON.stringify(p))) }; // the binding serialises as JSON
  window.window = window;
  window.top = window;
  const ctx = vm.createContext({ window, location: { href: 'https://shop.example.com/' }, document: { title: 'Shop' }, history: {}, setTimeout });
  vm.runInContext(`${HOOK}\n__qaPageHook(['dataLayer'], 'binding'); window.dataLayer = [];`, ctx);
  return (entry) => { window.__entry = entry; vm.runInContext('window.dataLayer.push(window.__entry)', ctx); return sent.at(-1).entry; };
}

test('page hook: undefined keys survive as UNDEFINED_VALUE, null stays null, functions still dropped', () => {
  const push = pageHook();
  const e = push({ event: 'global_variables', branch_id: undefined, region: null, city: 'DAMMAM', cb: () => 1,
    ecommerce: { items: [{ item_brand: undefined, coupon: '' }], list: [undefined, 1] } });
  assert.equal(e.branch_id, UNDEFINED_VALUE);
  assert.equal(e.region, null);
  assert.equal(e.city, 'DAMMAM');
  assert.equal('cb' in e, false);
  assert.equal(e.ecommerce.items[0].item_brand, UNDEFINED_VALUE);
  assert.equal(e.ecommerce.items[0].coupon, '');
  assert.deepEqual(e.ecommerce.list, [UNDEFINED_VALUE, 1]);
});

test('validator: undefined / null / "" each get their own note, absent keys still missing, no item suffix', () => {
  const n = normalizePush({ event: 'view_item_list', branch_id: UNDEFINED_VALUE, region: null, email: '', phone2: '  ',
    ecommerce: { items: [{ item_id: '1', item_brand: UNDEFINED_VALUE, discount: null, coupon: '' }, { item_id: '2', item_brand: 'X', discount: 0, coupon: null }] } });
  const occ = { name: n.name, params: n.params, origin: 'web' };
  const ctx = {};
  const ev = (param, extra = {}) => checkParam(occ, { param, level: 'event', type: 'string', ...extra }, ctx);
  const item = (param, type = 'string') => checkParam(occ, { param, level: 'item', type }, ctx);
  assert.deepEqual(ev('branch_id'), { ok: false, reason: UNDEFINED_FOUND });
  assert.deepEqual(ev('region'), { ok: false, reason: NULL_FOUND });
  assert.deepEqual(ev('email'), { ok: false, reason: EMPTY_FOUND });
  assert.deepEqual(ev('phone2'), { ok: false, reason: EMPTY_FOUND });
  assert.equal(ev('branch_id', { optional: true }).reason, UNDEFINED_FOUND, 'optional but sent as undefined');
  assert.equal(ev('phone').reason, 'Parameter is Missing');
  assert.equal(ev('phone', { optional: true }).optionalMissing, true);
  // Item rows: the note only; which items is in the per-item results.
  const brand = item('item_brand');
  assert.equal(brand.reason, UNDEFINED_FOUND);
  assert.deepEqual(brand.items.map((i) => i.ok), [false, true]);
  assert.equal(item('discount', 'number').reason, NULL_FOUND);
  assert.equal(item('coupon').reason, `${EMPTY_FOUND}; ${NULL_FOUND}`, 'different notes across items');
  // App logs give text: "null" / "undefined" / "" count the same.
  const app = { name: 'e', params: { a: 'null', b: 'undefined', c: '', d: 'none' } };
  const appRow = (param) => checkParam(app, { param, level: 'event', type: 'string' }, ctx).reason;
  assert.equal(appRow('a'), NULL_FOUND);
  assert.equal(appRow('b'), UNDEFINED_FOUND);
  assert.equal(appRow('c'), EMPTY_FOUND);
  assert.equal(appRow('d'), 'Incorrect value: "none"');
});

test('validator: a boolean row passes only a real boolean ("true" as text fails), on every platform', () => {
  const row = { param: 'optin', level: 'event', type: 'boolean' };
  const web = (v) => checkParam({ name: 'e', origin: 'web', params: { optin: v } }, row, {});
  assert.equal(web(true).ok, true);
  assert.equal(web(false).ok, true);
  assert.equal(web('true').reason, 'Invalid type: expected boolean, got string');
  assert.equal(web('false').reason, 'Invalid type: expected boolean, got string');
  assert.equal(web(1).reason, 'Invalid type: expected boolean, got number');
  // Android / iOS: no boolean type in Firebase; a boolean set in code is logged as 1 / 0.
  const app = (v, hint = null) => checkParam({ name: 'e', params: { optin: v }, types: hint ? { 'event|optin': hint } : undefined }, row, {});
  assert.equal(app('1').ok, true);
  assert.equal(app('0').ok, true);
  assert.equal(app('true').reason, 'Invalid type: expected boolean, got string');
  assert.equal(app('1', 'string').reason, 'Invalid type: expected boolean, got string');
  assert.equal(app('5').reason, 'Invalid type: expected boolean, got number');
});

test('types: values pushed as undefined have no type', () => {
  const t = typesOf({ a: UNDEFINED_VALUE, items: [{ b: UNDEFINED_VALUE }] });
  assert.deepEqual(t, [{ name: 'items', level: 'event', type: 'array' }]);
});

test('"Needed by the sheet": undefined / null / "" kept as sent, absent keys left out', () => {
  const group = { event: 'view_item_list', paramRows: [
    { param: 'currency', level: 'event' }, { param: 'item_list_id', level: 'event' }, { param: 'item_list_name', level: 'event' },
    { param: 'absent', level: 'event' }, { param: 'item_brand', level: 'item' }, { param: 'discount', level: 'item' }, { param: 'coupon', level: 'item' },
  ] };
  const occ = { name: 'view_item_list', params: { currency: UNDEFINED_VALUE, item_list_id: null, item_list_name: '',
    items: [{ item_brand: UNDEFINED_VALUE, discount: null, coupon: '' }] } };
  const p = neededPayload(group, occ);
  assert.deepEqual(p.ecommerce, { currency: UNDEFINED_VALUE, item_list_id: null, item_list_name: '', items: [{ item_brand: UNDEFINED_VALUE, discount: null, coupon: '' }] });
  const svg = neededSvg(p);
  assert.match(svg, />undefined</);
  assert.match(svg, />null</);
  assert.doesNotMatch(svg, /__qa_undefined__/);

  // Global parameters: a value sent on the event as undefined wins over the user-property fallback.
  const g = { event: 'Global Parameters', paramRows: [{ param: 'user_id', level: 'event' }] };
  assert.equal(neededPayload(g, { name: 'page_view', params: { user_id: UNDEFINED_VALUE } }, { user_id: 'u1' }).user_id, UNDEFINED_VALUE);
});
