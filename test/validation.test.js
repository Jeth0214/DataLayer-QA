// Requests the tool must refuse: other websites, oversized or malformed bodies, unsafe names and keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createQaServer, isPackageName, cleanAdbHost, cleanFileName } from '../src/server.js';
import { makeSpec } from './fixtures/makeSpec.js';
import { Adb } from '../src/adb.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-validation-'));

test('isPackageName / cleanAdbHost / cleanFileName', () => {
  assert.ok(isPackageName('com.company.app'));
  assert.ok(isPackageName('sa.com.test_app.v2'));
  for (const bad of ['', 'app', 'com.a;reboot', 'com.a && rm', '1com.a', 'com..a', null]) assert.equal(isPackageName(bad), false, String(bad));
  assert.equal(cleanAdbHost(' 192.168.1.20:37000 '), '192.168.1.20:37000');
  for (const bad of ['192.168.1.20', '192.168.1.300:5555', '10.0.0.1:0', '10.0.0.1:70000', 'a b:1', '1.2.3.4:5;x']) assert.throws(() => cleanAdbHost(bad), undefined, bad);
  assert.equal(cleanFileName('..%5C..%5Cx.xlsx'), 'x.xlsx');
  assert.equal(cleanFileName('../../etc/x.xlsx'), 'x.xlsx');
  assert.equal(cleanFileName('Shop%20QA.xlsx'), 'Shop QA.xlsx');
  assert.equal(cleanFileName('..'), 'spec.xlsx');
  assert.equal(cleanFileName(undefined), 'spec.xlsx');
});

test('adb never puts a non-package into a phone shell command', async () => {
  const adb = new Adb({ adbPath: 'adb-that-does-not-exist' });
  for (const bad of ['com;reboot', 'com.a;reboot', 'com.a && x', 'com.a|x']) {
    await assert.rejects(adb.isInstalled(bad), /not a package name/, bad);
    await assert.rejects(adb.pidof(bad), /not a package name/, bad);
  }
});

test('pair / connect: a valid address and 6-digit code reach adb', async () => {
  const calls = [];
  const fake = { pair: async (host, code) => { calls.push(['pair', host, code]); return 'Successfully paired'; }, connect: async (host) => { calls.push(['connect', host]); return 'connected'; } };
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions-pair'), createAdb: () => fake });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body) });
  try {
    assert.equal((await post('/api/pair', { host: '192.168.1.5:37123', code: '123456' })).status, 200);
    assert.equal((await post('/api/connect', { host: '192.168.1.5:41234' })).status, 200);
    assert.deepEqual(calls, [['pair', '192.168.1.5:37123', '123456'], ['connect', '192.168.1.5:41234']]);
  } finally {
    qa.shutdown();
    await new Promise((r) => qa.server.close(r));
  }
});

test('server refuses other websites, oversized and malformed requests, and unsafe keys', async () => {
  const root = path.join(dir, 'sessions');
  const qa = createQaServer({ sessionsRoot: root });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const port = qa.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body, headers = {}) => fetch(`${base}${p}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) });
  try {
    // Another website open in the browser (CSRF) and a foreign Host (DNS rebinding).
    let res = await post('/api/restart', {}, { origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    res = await post('/api/restart', {}, { 'sec-fetch-site': 'cross-site' });
    assert.equal(res.status, 403);
    res = await post('/api/restart', {}, { origin: base });
    assert.equal(res.status, 200);

    // Malformed and oversized bodies.
    res = await post('/api/platform', '{not json');
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /invalid JSON/);
    res = await post('/api/platform', '[1,2]');
    assert.equal(res.status, 400);
    res = await post('/api/platform', JSON.stringify({ platform: 'android', pad: 'x'.repeat(1.5 * 1024 * 1024) }));
    assert.equal(res.status, 413);

    // Android: a package that would run commands on the phone never reaches adb.
    assert.equal((await post('/api/platform', { platform: 'android' })).status, 200);
    res = await post('/api/start', { pkg: 'com.a;reboot' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /not a package name/);
    res = await post('/api/pair', { host: '192.168.1.5:4000', code: '12' });
    assert.equal(res.status, 400);
    res = await post('/api/connect', { host: 'x;y' });
    assert.equal(res.status, 400);

    // The sheet's name can't take the report outside the session folder.
    const spec = path.join(dir, 'spec.xlsx');
    await makeSpec(spec);
    res = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': encodeURIComponent('..\\..\\Evil.xlsx'), 'x-attach': '1' }, body: fs.readFileSync(spec) });
    assert.equal(res.status, 200);
    assert.equal(qa.state.specName, 'Evil.xlsx');
    res = await fetch(`${base}/api/report`);
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    assert.ok(fs.existsSync(path.join(qa.state.dir, 'Evil - QA results.xlsx')));
    assert.ok(!fs.existsSync(path.join(root, '..', 'Evil - QA results.xlsx')));

    // Keys that would reach Object.prototype, rows not in the sheet, fires not in the session.
    res = await post('/api/override', { occ: '__proto__', row: 3, status: 'Passed' });
    assert.equal(res.status, 400);
    assert.equal({}.status, undefined);
    res = await post('/api/override', { row: '__proto__', status: 'Passed' });
    assert.equal(res.status, 400);
    res = await post('/api/override', { row: 3, status: 'Failed', note: 'x'.repeat(2001) });
    assert.equal(res.status, 400);
    res = await post('/api/choose', { name: 'add_to_cart', id: 999 });
    assert.equal(res.status, 400);
    res = await fetch(`${base}/api/event-shot?name=__proto__`);
    assert.equal(res.status, 404);

    // Only PNG / JPEG screenshots.
    res = await fetch(`${base}/api/shot-upload`, { method: 'POST', headers: { 'x-event': encodeURIComponent('add_to_cart') }, body: Buffer.from('GIF89a....') });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /PNG or JPEG/);
  } finally {
    qa.shutdown();
    await new Promise((r) => qa.server.close(r));
  }
});
