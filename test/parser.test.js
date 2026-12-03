import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBundle, parseEventMessage, parseLogLine, UploadDumpParser } from '../src/logcatParser.js';

test('parses nested bundle with items and commas in values', () => {
  const { value } = parseBundle('Bundle[{a=1, name=Foo, Bar, items=[Bundle[{id=1}], Bundle[{id=2, x=}]], z=end}]');
  assert.deepEqual(value, { a: '1', name: 'Foo, Bar', items: [{ id: '1' }, { id: '2', x: '' }], z: 'end' });
});

test('parses FE and legacy event formats', () => {
  const fe = parseEventMessage('Logging event (FE): add_to_cart(_add), Bundle[{ga_event_origin(_o)=app, value=10}]');
  assert.equal(fe.name, 'add_to_cart');
  assert.equal(fe.alias, '_add');
  assert.equal(fe.origin, 'app');
  const old = parseEventMessage('Logging event: origin=app,name=purchase,params=Bundle[{currency=SAR}]');
  assert.equal(old.name, 'purchase');
  assert.equal(old.params.currency, 'SAR');
});

test('truncated line falls back to lenient parsing', () => {
  const ev = parseEventMessage('Logging event (FE): view_item, Bundle[{currency=SAR, value=5, items=[Bundle[{item_id=1, item_na');
  assert.ok(ev.parseError);
  assert.equal(ev.params.currency, 'SAR');
});

test('parses log line formats', () => {
  assert.equal(parseLogLine('11-12 10:00:00.100 V/FA      ( 4321): hello').tag, 'FA');
  assert.equal(parseLogLine('11-12 10:00:00.100  4321  4400 V FA-SVC  : hi').tag, 'FA-SVC');
});

test('upload dump yields type hints, params before event name, item level', () => {
  const p = new UploadDumpParser(new Map([['_add', 'add_to_cart']]));
  ['batch {', 'event {', 'param {', 'name: value', 'double_value: 1.5', '}', 'param {', 'name: items', 'param {',
    'name: price', 'int_value: 3', '}', '}', 'name: _add', '}', '}'].forEach((l) => p.feed(l));
  assert.equal(p.hints.get('add_to_cart|event|value'), 'number');
  assert.equal(p.hints.get('add_to_cart|item|price'), 'number');
});
