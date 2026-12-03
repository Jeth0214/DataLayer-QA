import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeUpload } from '../src/measurementProto.js';
import { Session } from '../src/session.js';
import { readSpec } from '../src/specReader.js';
import { evaluate } from '../src/validator.js';
import { makeFrameworkSpec } from './fixtures/makeFrameworkSpec.js';
import { batch, bundle, event, userProp } from './fixtures/makeUpload.js';

const promo = { promotion_id: 'HAVAL_V7_2026', promotion_name: 'The New HAVAL V7', creative_name: 'v7_hero', creative_slot: 'hero_1', location_id: 'home' };

function upload(opts) { return decodeUpload(batch(bundle(opts))); }

test('iPhone upload becomes occurrences with types, user properties and screen', () => {
  const s = new Session({ pkg: 'sa.com.test.app' });
  const r = s.feedUpload(upload({
    seq: 1,
    events: [
      event('_vs', { _o: 'auto', _sn: 'Home' }, 1794925513000),
      event('view_promotion', { _o: 'app', items: [promo] }, 1794925514000),
    ],
    userProps: [userProp('_id', '60525', 10), userProp('city', 'Riyadh', 10)],
  }));
  assert.equal(r.added.length, 2);
  assert.equal(s.platform, 'ios');
  assert.deepEqual(s.deviceInfo, { model: 'iPhone13,2', os: '18.0', platform: 'ios' });
  const [sv, vp] = s.events;
  assert.equal(sv.name, 'screen_view');
  assert.equal(vp.name, 'view_promotion');
  assert.equal(vp.origin, 'app');
  assert.deepEqual(vp.trail, ['Home']);
  assert.deepEqual(vp.params.items, [promo]);
  assert.match(vp.time, /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.equal(vp.userProps.user_id, '60525');
  assert.equal(s.hint('view_promotion', 'item', 'promotion_id'), 'string');
  assert.equal(s.hint('user_property', 'event', 'city'), 'string');
});

test('resent bundles, other apps and older user property values are ignored', () => {
  const s = new Session({ pkg: 'sa.com.test.app' });
  s.feedUpload(upload({ seq: 5, events: [event('login', { method: 'email' }, 1)], userProps: [userProp('city', 'Jeddah', 200)] }));
  const again = s.feedUpload(upload({ seq: 5, events: [event('login', { method: 'email' }, 1)] }));
  assert.equal(again.added.length, 0);
  const other = s.feedUpload(upload({ appId: 'com.other.app', seq: 1, events: [event('login', {}, 2)] }));
  assert.deepEqual(other.ignored, ['com.other.app']);
  s.feedUpload(upload({ seq: 6, events: [event('logout', {}, 3)], userProps: [userProp('city', 'Riyadh', 100)] }));
  assert.equal(s.events.length, 2);
  assert.equal(s.userProps.city, 'Jeddah'); // the newer value (set at 200) is kept
});

test('session saves and loads the iPhone details', () => {
  const s = new Session({ pkg: 'sa.com.test.app' });
  s.feedUpload(upload({ seq: 9, events: [event('login', {}, 1)] }));
  const back = Session.fromJSON(JSON.parse(JSON.stringify(s)));
  assert.equal(back.platform, 'ios');
  assert.equal(back.deviceInfo.model, 'iPhone13,2');
  assert.equal(back.feedUpload(upload({ seq: 9, events: [event('login', {}, 1)] })).added.length, 0);
});

test('sheet checks work the same for iPhone events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ios-'));
  const file = path.join(dir, 'spec.xlsx');
  await makeFrameworkSpec(file);
  const spec = await readSpec(file);
  const s = new Session();
  s.feedUpload(upload({
    events: [
      event('view_promotion', { _o: 'app', _sn: 'Home', items: [promo] }, 1),
      event('add_to_cart', { currency: 'SAR', value: '199' }, 2), // value sent as text, the sheet wants a number
    ],
  }));
  const ev = evaluate(spec.rows, s, { triggers: spec.triggers, eventMode: () => 'require' });
  for (let n = 4; n <= 8; n++) assert.equal(ev.results.get(n).status, 'Passed', `row ${n}`);
  assert.equal(ev.results.get(17).status, 'Passed');
  assert.equal(ev.results.get(18).status, 'Failed');
  assert.match(ev.results.get(18).reason, /Invalid type: expected number, got string/);
});
