// "Needed by the sheet" issue badges and red values follow the tester's marks: Passed / Not Applicable take a row's
// issue away, Failed on a row the tool passed adds one (item rows: on the items open in the picture).
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkOccurrence, markedIssues } from '../src/validator.js';
import { UNDEFINED_VALUE } from '../src/dataLayer.js';

const group = { event: 'view_promotion', paramRows: [
  { row: 2, param: 'currency', level: 'event', type: 'string' },
  { row: 3, param: 'promotion_id', level: 'item', type: 'string' },
  { row: 4, param: 'promotion_name', level: 'item', type: 'string' },
  { row: 5, param: 'creative_slot', level: 'item', type: 'string' },
  { row: 6, param: 'promotion_destination', level: 'item', type: 'string' },
] };
const item = (i) => ({ promotion_id: String(i), promotion_name: UNDEFINED_VALUE, creative_slot: 'home_2', promotion_destination: UNDEFINED_VALUE });
const occ = { name: 'view_promotion', origin: 'web', params: { currency: 'SAR', items: [item(0), item(1), item(2)] } };
const res = checkOccurrence(occ, group, {});
const marks = (m) => (row) => m[row] ?? null;
const problemsOf = (r, i) => r.items.bad.find((b) => b.index === i)?.problems.map((p) => p.param) ?? [];

test('marks: no marks = the tool\'s own issues', () => {
  const r = markedIssues(occ, res);
  assert.deepEqual(problemsOf(r, 0), ['promotion_name', 'promotion_destination']);
  assert.equal(r.items.bad.length, 3);
  assert.equal(r.items.count, 3);
});

test('marks: Passed / Not Applicable take the row out of every item; both marked = no issues', () => {
  const one = markedIssues(occ, res, marks({ 6: { status: 'Passed' } }));
  assert.deepEqual(problemsOf(one, 0), ['promotion_name']);
  assert.deepEqual(problemsOf(one, 2), ['promotion_name']);
  const na = markedIssues(occ, res, marks({ 6: { status: 'Not Applicable' } }));
  assert.deepEqual(problemsOf(na, 1), ['promotion_name']);
  const both = markedIssues(occ, res, marks({ 4: { status: 'Passed' }, 6: { status: 'Not Applicable' } }));
  assert.deepEqual(both.items.bad, []);
  assert.equal(both.items.count, 3);
});

test('marks: Failed on a row the tool passed adds the issue to the open items only', () => {
  const r = markedIssues(occ, res, marks({ 5: { status: 'Failed', note: 'should be homepage_banner_2' } }), [0, 2]);
  assert.deepEqual(problemsOf(r, 0), ['promotion_name', 'promotion_destination', 'creative_slot']);
  assert.deepEqual(problemsOf(r, 1), ['promotion_name', 'promotion_destination']);
  assert.deepEqual(problemsOf(r, 2), ['promotion_name', 'promotion_destination', 'creative_slot']);
  assert.match(r.items.bad[0].problems.at(-1).reason, /should be homepage_banner_2/);
  // Failed on a row the tool already failed: nothing changes.
  const same = markedIssues(occ, res, marks({ 4: { status: 'Failed', note: 'x' } }));
  assert.deepEqual(problemsOf(same, 0), ['promotion_name', 'promotion_destination']);
});

test('marks: event-level rows go in and out of the red values', () => {
  const bad = { ...occ, params: { ...occ.params, currency: '' } };
  const r = checkOccurrence(bad, group, {});
  assert.ok(markedIssues(bad, r).failed.has('currency'));
  assert.equal(markedIssues(bad, r, marks({ 2: { status: 'Passed' } })).failed.has('currency'), false);
  assert.ok(markedIssues(occ, res, marks({ 2: { status: 'Failed', note: 'wrong currency' } })).failed.has('currency'));
});

test('marks: Firebase errors on an item survive a mark on another row', () => {
  const withFb = { ...res, items: { count: 3, bad: [{ index: 0, problems: [{ param: 'firebase_error', reason: 'x' }, { param: 'promotion_name', reason: 'y' }] }] } };
  const r = markedIssues(occ, withFb, marks({ 4: { status: 'Passed' } }));
  assert.deepEqual(problemsOf(r, 0), ['firebase_error']);
});
