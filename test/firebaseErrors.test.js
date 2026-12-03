import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/session.js';
import { evaluate, checkOccurrence } from '../src/validator.js';
import { firebaseErrorsOf, describeError } from '../src/firebaseErrors.js';

const L = (lvl, msg) => `11-15 10:00:00.000 ${lvl}/FA      ( 1): ${msg}`;
const ev = (name, bundle) => L('V', `Logging event (FE): ${name}, Bundle[{${bundle}}]`);

const rows = [
  { row: 2, event: 'view_item', param: null, level: 'event' },                       // event status row
  { row: 3, event: 'view_item', param: 'currency', type: 'string', level: 'event' },
  { row: 4, event: 'view_item', param: 'value', type: 'number', level: 'event' },
  { row: 5, event: 'view_item', param: 'item_name', type: 'string', level: 'item' },
  { row: 6, event: 'select_promotion', param: 'promotion_id', type: 'string', level: 'item' },
  { row: 7, event: 'global_variables', param: 'city', type: 'string', level: 'event' },
];
const group = (name) => ({ event: name, eventRows: rows.filter((r) => r.event === name && !r.param), paramRows: rows.filter((r) => r.event === name && r.param) });

test('firebase_error on the event and inside items is decoded with its location', () => {
  const s = new Session();
  s.feedLine(L('W', 'Value parameter is not a number; dropped. value'));
  s.feedLine(ev('view_item', 'ga_event_origin(_o)=app, currency=SAR, firebase_error(_err)=18, firebase_error_value(_ev)=value, items=[Bundle[{item_name=A}], Bundle[{item_name=B, firebase_error=28}]]'));
  const occ = s.events[0];
  assert.equal(occ.warnings.length, 1);                       // SDK warning kept with the event
  assert.deepEqual(firebaseErrorsOf(occ).map((e) => [e.code, e.value, e.where]), [[18, 'value', 'event'], [28, null, 'items[1]']]);

  const res = checkOccurrence(occ, group('view_item'), { session: s });
  const valueRow = res.rows.find((r) => r.param === 'value');
  assert.equal(valueRow.status, 'Failed');                    // value was dropped by Firebase → pinned to the "value" row
  assert.equal(valueRow.firebaseError, true);
  assert.match(valueRow.reason, /Firebase error 18: "value" is missing or has the wrong type \(value\), "value" was dropped/);
  assert.equal(res.status, 'Failed');
  assert.deepEqual(res.items.bad.map((b) => b.index), [1]);  // item-level firebase_error points at items[1]
  assert.equal(res.firebaseErrors.find((e) => e.code === 18).param, 'value');

  const out = evaluate(rows, s, { eventMode: () => 'optional' });
  assert.match(out.results.get(4).reason, /Firebase error 18/);
  assert.match(out.results.get(2).reason, /Firebase error 28: Item has more than 27 custom parameters.*\[items\[1\]\]/); // not tied to a row → event status row
  assert.equal(out.eventStatus.get('view_item'), 'Failed');
});

test('a separate "error" event means Firebase rejected the event name', () => {
  const s = new Session();
  s.beginEvent('select_promotion');
  s.feedLine(L('W', 'Name is reserved. Type, name: event, select_promotion'));
  s.feedLine(ev('error(_err)', 'ga_event_origin(_o)=auto, firebase_error(_err)=13, firebase_error_value(_ev)=select_promotion'));
  const out = evaluate(rows, s, { eventMode: () => 'optional' });   // even while still testing, this is a failure
  assert.equal(out.results.get(6).status, 'Failed');
  assert.match(out.results.get(6).reason, /^Event rejected by Firebase\. Firebase error 13: Reserved event name \(select_promotion\), event was not logged/);
  assert.equal(out.eventErrors.get('select_promotion')[0].warnings.length, 1);
});

test('user property errors land on the global row with that name', () => {
  const s = new Session();
  s.feedLine(ev('error(_err)', 'ga_event_origin(_o)=auto, firebase_error(_err)=7, firebase_error_value(_ev)=city'));
  s.feedLine(ev('view_item', 'ga_event_origin(_o)=app, currency=SAR, value=1, items=[Bundle[{item_name=A}]]'));
  const out = evaluate(rows, s, { eventMode: () => 'optional' });
  assert.equal(out.results.get(7).status, 'Failed');
  assert.match(out.results.get(7).reason, /Firebase error 7: User property value too long \(city\)/);
});

test('unknown codes are still shown', () => {
  assert.equal(describeError(99, 'x', 'event').meaning, 'Unknown Firebase error');
});
