import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePush, typesOf, mergeState, paramValue, typeOfValue } from '../src/dataLayer.js';
import { Session, screenInfo } from '../src/session.js';
import { checkValue, evaluate } from '../src/validator.js';

test('dataLayer: an ecommerce push is flattened, GTM keys dropped, real types kept', () => {
  const n = normalizePush({
    event: 'add_to_cart', 'gtm.uniqueEventId': 12, eventCallback: undefined, page_type: 'pdp',
    ecommerce: { currency: 'SAR', value: 125000, items: [{ item_id: 'H6', price: '125000' }, { item_id: 'H9', price: 99, in_stock: true }] },
  });
  assert.equal(n.kind, 'event');
  assert.equal(n.name, 'add_to_cart');
  assert.deepEqual(Object.keys(n.params).sort(), ['currency', 'items', 'page_type', 'value']);
  const t = Object.fromEntries(n.types.map((x) => [`${x.level}|${x.name}`, x.type]));
  assert.equal(t['event|value'], 'number');
  assert.equal(t['event|currency'], 'string');
  assert.equal(t['event|items'], 'array');
  assert.equal(t['item|price'], 'string', 'text in any item wins, so a number row fails');
  assert.equal(t['item|in_stock'], 'boolean');
});

test('dataLayer: GTM events, ecommerce clears and gtag config are skipped; state pushes kept', () => {
  assert.equal(normalizePush({ event: 'gtm.js', 'gtm.start': 1 }).kind, 'skip');
  assert.equal(normalizePush({ event: 'gtm.click' }, { keep: new Set(['gtm.click']) }).kind, 'event', 'kept when the sheet lists it');
  assert.equal(normalizePush({ ecommerce: null }).kind, 'skip');
  assert.equal(normalizePush('not an object').kind, 'skip');
  assert.deepEqual(normalizePush({ user_id: 'u1', login_status: 'logged_in' }), { kind: 'state', data: { user_id: 'u1', login_status: 'logged_in' } });
  assert.equal(normalizePush({ __gtag: ['config', 'G-XXXX', {}] }).kind, 'skip');
  assert.equal(normalizePush({ __gtag: ['js', '2026-11-23T10:00:00.000Z'] }).kind, 'skip');
  const g = normalizePush({ __gtag: ['event', 'purchase', { transaction_id: 'T1', value: 10 }] });
  assert.equal(g.kind, 'event');
  assert.equal(g.params.transaction_id, 'T1');
  assert.deepEqual(normalizePush({ __gtag: ['set', { user_id: 'u2' }] }), { kind: 'state', data: { user_id: 'u2' } });
});

test('dataLayer: state merges like GTM (objects deep-merged), dotted parameter names', () => {
  const s = mergeState({}, { user: { id: 'u1', tier: 'gold' }, lang: 'ar' });
  mergeState(s, { user: { tier: 'silver' }, lang: 'en' });
  assert.deepEqual(s, { user: { id: 'u1', tier: 'silver' }, lang: 'en' });
  assert.equal(paramValue({ user: { id: 'u1' } }, 'user.id'), 'u1');
  assert.equal(paramValue({ value: 5 }, 'ecommerce.value'), 5, 'ecommerce is unwrapped');
  assert.equal(paramValue({ a: 1 }, 'b.c'), undefined);
  assert.equal(typeOfValue(null), null);
  assert.deepEqual(typesOf({}), []);
});

test('session + validator: website pushes are checked with their real types', () => {
  const s = new Session();
  s.feedPush(normalizePush({ login_status: 'guest' }), { url: 'https://shop.example.com/', title: 'Home', ts: 1 });
  const occ = s.feedPush(normalizePush({ event: 'add_to_cart', ecommerce: { value: '12.5', currency: 'SAR', items: [{ item_id: 'A', price: 12.5 }] } }),
    { url: 'https://shop.example.com/cart?x=1', title: 'Cart', ts: 2, top: true });
  assert.equal(s.platform, 'web');
  assert.equal(occ.origin, 'web');
  assert.equal(occ.userProps.login_status, 'guest');
  assert.equal(screenInfo(occ.params, occ.trail, occ.page).label, '/cart?x=1');
  assert.equal(s.hint('add_to_cart', 'event', 'value'), 'string');

  // Pushed inside an ad / widget frame: listed, never a fire of the sheet event.
  s.feedPush(normalizePush({ event: 'add_to_cart', ecommerce: { value: 1 } }), { url: 'https://ads.example.net/', title: '', ts: 3, top: false });
  assert.equal(s.occurrencesFor('add_to_cart').length, 1);

  const rows = [
    { row: 2, event: 'add_to_cart', param: 'value', type: 'number', level: 'event' },
    { row: 3, event: 'add_to_cart', param: 'currency', type: 'string', level: 'event' },
    { row: 4, event: 'add_to_cart', param: 'price', type: 'number', level: 'item' },
    { row: 5, event: 'add_to_cart', param: 'ecommerce.currency', type: 'string', level: 'event' },
  ];
  const ev = evaluate(rows, s);
  assert.equal(ev.results.get(2).status, 'Failed');
  assert.match(ev.results.get(2).reason, /expected number, got string/);
  assert.equal(ev.results.get(2).value, '"12.5"');
  assert.equal(ev.results.get(3).status, 'Passed');
  assert.equal(ev.results.get(4).status, 'Passed');
  assert.equal(ev.results.get(4).value, '12.5');
  assert.equal(ev.results.get(5).status, 'Passed', 'dotted ecommerce.* names read the unwrapped value');

  // A site event called "error" is the site's own, not Firebase rejecting an event.
  s.feedPush(normalizePush({ event: 'error', error_message: 'x' }), { url: 'https://shop.example.com/', ts: 4 });
  assert.equal(evaluate(rows, s).eventErrors.size, 0);
});

test('validator: booleans are their own type', () => {
  assert.equal(checkValue(true, 'boolean', 'boolean').ok, true);
  assert.equal(checkValue(true, 'string', 'boolean').reason, 'Invalid type: expected string, got boolean');
  assert.equal(checkValue(false, 'number', null).reason, 'Invalid type: expected number, got boolean');
  assert.equal(checkValue('true', 'string', 'string').ok, true, 'text "true" stays text');
});

test('validator: value / price parameters must be numbers greater than 0; discount may be 0', () => {
  const MSG = 'Incorrect value: must be greater than 0';
  assert.equal(checkValue(0, 'number', 'number', {}, 'value').reason, MSG);
  assert.equal(checkValue(-5, 'number', null, {}, 'shelf_price').reason, MSG);
  assert.equal(checkValue('0.00', 'number', null, {}, 'discount').ok, true, 'discount may be 0');
  assert.equal(checkValue(0, 'number', 'number', {}, 'items.discount').ok, true);
  assert.equal(checkValue(-3, 'number', null, {}, 'discount').reason, 'Incorrect value: must not be negative');
  assert.equal(checkValue('free', '', null, {}, 'discount').reason, 'Invalid type: expected number, got string');
  assert.equal(checkValue(0, '', null, {}, 'ecommerce.value').reason, MSG, 'dotted names and untyped rows too');
  assert.equal(checkValue(12.5, 'number', 'number', {}, 'lead_item_price').ok, true);
  assert.equal(checkValue('12.5', 'number', 'string', {}, 'price').reason, 'Invalid type: expected number, got string');
  assert.equal(checkValue('abc', '', null, {}, 'item_price').reason, 'Invalid type: expected number, got string');
  assert.equal(checkValue(true, '', 'boolean', {}, 'value').reason, 'Invalid type: expected number, got boolean');
  assert.equal(checkValue('SAVE10', 'string', 'string', {}, 'discount_code').ok, true, 'text-typed rows are skipped');
  assert.equal(checkValue(0, 'number', 'number', {}, 'tax').ok, true, 'other parameters may be 0');

  const s = new Session();
  s.feedPush(normalizePush({ event: 'view_cart', ecommerce: { value: 20, items: [{ item_id: 'A', price: 20 }, { item_id: 'B', price: 0 }] } }),
    { url: 'https://shop.example.com/cart', title: 'Cart', ts: 1, top: true });
  const ev = evaluate([
    { row: 2, event: 'view_cart', param: 'value', type: 'number', level: 'event' },
    { row: 3, event: 'view_cart', param: 'price', type: 'number', level: 'item' },
  ], s);
  assert.equal(ev.results.get(2).status, 'Passed');
  assert.equal(ev.results.get(3).status, 'Failed');
  assert.equal(ev.results.get(3).reason, MSG);
});
