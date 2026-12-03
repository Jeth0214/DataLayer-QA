import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeUpload } from '../src/measurementProto.js';
import { batch, bundle, event, userProp } from './fixtures/makeUpload.js';

test('decodes events, params, types, items, user properties and bundle info', () => {
  const body = batch(bundle({
    events: [
      event('_vs', { _o: 'auto', _sn: 'Investments', _sc: 'WalletsVC', _si: -4611686018427387904 }, 1794925513000),
      event('view_item_list', { item_list_name: 'Wallets', value: 12.5, quantity: 3, items: [{ item_id: 'W1', price: 100 }, { item_id: 'W2', price: 7355.25 }] }, 1794925514000),
    ],
    userProps: [userProp('_id', '60525'), userProp('_fot', 1793271600000), userProp('city', 'Riyadh')],
  }));
  const { bundles } = decodeUpload(body);
  assert.equal(bundles.length, 1);
  const b = bundles[0];
  assert.equal(b.meta.app_id, 'sa.com.test.app');
  assert.equal(b.meta.app_version, '2.8.31');
  assert.equal(b.meta.device_model, 'iPhone13,2');
  assert.equal(b.meta.platform, 'ios');

  const [sv, vil] = b.events;
  assert.equal(sv.name, 'screen_view');
  assert.deepEqual(sv.params, { ga_event_origin: 'auto', ga_screen: 'Investments', ga_screen_class: 'WalletsVC', ga_screen_id: '-4611686018427387904' });
  assert.equal(sv.ts, 1794925513000);

  assert.equal(vil.name, 'view_item_list');
  assert.equal(vil.params.value, '12.5');
  assert.equal(vil.params.quantity, '3');
  assert.deepEqual(vil.params.items, [{ item_id: 'W1', price: '100' }, { item_id: 'W2', price: '7355.25' }]);
  const types = Object.fromEntries(vil.typed.map((t) => [`${t.level}|${t.name}`, t.type]));
  assert.equal(types['event|item_list_name'], 'string');
  assert.equal(types['event|value'], 'number');
  assert.equal(types['item|item_id'], 'string');
  assert.equal(types['item|price'], 'number');

  const ups = Object.fromEntries(b.userProps.map((u) => [u.name, u]));
  assert.equal(ups.user_id.value, '60525');
  assert.equal(ups.user_id.type, 'string');
  assert.equal(ups.first_open_time.value, '1793271600000'); // empty string_value next to the number is ignored
  assert.equal(ups.first_open_time.type, 'number');
  assert.equal(ups.city.value, 'Riyadh');
});

test('rejects bodies that are not uploads', () => {
  assert.throws(() => decodeUpload(Buffer.from('hello world, not protobuf')));
  assert.throws(() => decodeUpload(Buffer.alloc(0)), /no bundle/);
  // Protobuf that parses but carries no app or events (e.g. Firebase's /sdk-exp diagnostics).
  assert.throws(() => decodeUpload(Buffer.from([0x0a, 0x02, 0x08, 0x01])), /no app id or events/);
});
