import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/session.js';
import { evaluate, checkOccurrence } from '../src/validator.js';
import { groupByEvent, isUserPropsGroup } from '../src/specReader.js';
import { neededPayload, kindResolver } from '../src/neededImage.js';

const L = (t, msg) => `11-17 10:18:${t} V/FA-SVC  (22470): ${msg}`;

// Two "Setting user property" lines, an upload dump with first_open_time (only ever sent in the dump), two events.
const LOG = [
  L('15.700', 'Setting user property: city, Riyadh'),
  L('15.701', 'Logging event: origin=app,name=screen_view(_vs),params=Bundle[{ga_event_origin(_o)=auto, ga_screen(_sn)=Home}]'),
  L('15.787', 'Uploading data. app, uncompressed size, data: sa.example.app, 2327, '),
  L('15.787', 'batch {'),
  L('15.787', '  bundle {'),
  L('15.787', '    user_property {'),
  L('15.787', '      set_timestamp_millis: 1793803991371'),
  L('15.787', '      name: first_open_time(_fot)'),
  L('15.787', '      string_value: '),
  L('15.787', '      int_value: 1793804400000'),
  L('15.787', '    }'),
  L('15.787', '    user_property {'),
  L('15.787', '      set_timestamp_millis: 1793803991372'),
  L('15.787', '      name: city'),
  L('15.787', '      string_value: Riyadh'),
  L('15.787', '    }'),
  L('15.787', '  }'),
  L('15.787', '}'),
  L('16.000', 'Setting user property: login_status, Logged In'),
  L('16.100', 'Logging event: origin=app,name=login,params=Bundle[{method=email, ga_screen(_sn)=Login}]'),
];

const row = (n, param, type = 'string', extra = {}) => ({
  row: n, event: 'User Properties', param, type, rawType: type, level: 'event', description: '', existingStatus: '', existingNote: '', isCustom: false, optional: false, ...extra,
});
const ROWS = [
  row(10, 'city'),
  row(11, 'login_status'),
  row(12, 'first_open_time', 'number'),
  row(13, 'gender', 'string', { optional: true }),
];

function session() {
  const s = new Session({ pkg: 'sa.example.app' });
  for (const l of LOG) s.feedLine(l);
  return s;
}

test('"User Properties" sheet event is recognised', () => {
  assert.ok(isUserPropsGroup('User Properties'));
  assert.ok(isUserPropsGroup(' user property '));
  assert.ok(!isUserPropsGroup('global_variables'));
});

test('every captured event is a fire, named after the event the properties came with', () => {
  const s = session();
  const fires = s.occurrencesFor('User Properties');
  assert.deepEqual(fires.map((f) => f.name), ['screen_view', 'login']);
  assert.ok(fires.every((f) => f.userPropsOf));
  // Snapshot at fire time: login_status was set after screen_view.
  assert.equal(fires[0].params.login_status, undefined);
  assert.equal(fires[1].params.login_status, 'Logged In');
  // first_open_time only exists in the upload dump; its type comes from int_value.
  assert.equal(fires[1].params.first_open_time, '1793804400000');
  assert.equal(s.hint('user_property', 'event', 'first_open_time'), 'number');
  // The real events are untouched.
  assert.equal(s.occurrencesFor('login')[0].params.method, 'email');
});

test('evaluate: user properties checked like parameters, optional ones may be absent', () => {
  const s = session();
  const fires = s.occurrencesFor('User Properties');
  const login = fires.find((f) => f.name === 'login');
  const ev = evaluate(ROWS, s, { chosen: new Map([['User Properties', login.id]]) });
  assert.equal(ev.results.get(10).status, 'Passed');
  assert.equal(ev.results.get(11).status, 'Passed');
  assert.equal(ev.results.get(11).value, '"Logged In"');
  assert.equal(ev.results.get(12).status, 'Passed');
  assert.equal(ev.results.get(13).status, 'Passed'); // optional, not sent
  assert.equal(ev.eventStatus.get('User Properties'), 'Passed');

  // On the screen_view fire login_status was not set yet.
  const g = groupByEvent(ROWS).get('User Properties');
  const res = checkOccurrence(fires[0], g, { session: s });
  assert.equal(res.rows.find((r) => r.param === 'login_status').status, 'Failed');
});

test('no events captured: rows fail with a user-property reason', () => {
  const s = new Session();
  const ev = evaluate(ROWS, s, {});
  assert.equal(ev.results.get(10).reason, 'No user properties captured');
});

test('Needed by the sheet has no event key', () => {
  const s = session();
  const login = s.occurrencesFor('User Properties').find((f) => f.name === 'login');
  const g = groupByEvent(ROWS).get('User Properties');
  const needed = neededPayload(g, login);
  assert.equal(needed.event, undefined);
  assert.deepEqual(Object.keys(needed), ['city', 'login_status', 'first_open_time']);
  assert.equal(kindResolver(g, login, (e, l, p) => s.hint(e, l, p))('root.first_open_time'), 'number');
});

test('session save / load keeps per-event snapshots', () => {
  const s = Session.fromJSON(JSON.parse(JSON.stringify(session())));
  assert.equal(s.occurrencesFor('User Properties').find((f) => f.name === 'login').params.city, 'Riyadh');
});
