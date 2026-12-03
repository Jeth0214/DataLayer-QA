import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { createQaServer, cleanHosts, looksLikeAnalytics } from '../src/server.js';
import { makeFrameworkSpec } from './fixtures/makeFrameworkSpec.js';
import { batch, bundle, event, userProp } from './fixtures/makeUpload.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ios-srv-'));

async function readSnapshot(base) {
  await new Promise((r) => setTimeout(r, 200));
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
}

test('server-side GTM hosts are cleaned', () => {
  assert.deepEqual(cleanHosts('https://sgtm.client.com/app-measurement, SGTM.client.com ; app-measurement.com'), ['sgtm.client.com']);
  assert.throws(() => cleanHosts('not a host'), /not a host name/);
  // Firebase's own iOS hosts are read without being listed.
  assert.deepEqual(cleanHosts('app-analytics-services-att.com, app-analytics-services.com'), []);
});

test('analytics-looking site names are flagged', () => {
  for (const h of ['sgtm.innovapharmacy.com', 'ss.client.sa', 'app-measurement.com', 'region1.google-analytics.com', 'firebaselogging-pa.googleapis.com', 'tags.client.com']) assert.ok(looksLikeAnalytics(h), h);
  for (const h of ['api.tamracapital.sa', 'gateway.icloud.com', 'cdn.client.com']) assert.ok(!looksLikeAnalytics(h), h);
});

test('server: a new computer address is pushed to the page while the iPhone proxy runs', async (t) => {
  const real = os.networkInterfaces;
  let addr = '192.168.1.107';
  os.networkInterfaces = () => ({ 'Wi-Fi': [{ family: 'IPv4', internal: false, address: addr }] });
  t.after(() => { os.networkInterfaces = real; });
  const specFile = path.join(dir, 'spec-addr.xlsx');
  await makeFrameworkSpec(specFile);
  let category = 'Public';
  const getNetworkProfiles = async () => [{ alias: 'Wi-Fi', name: 'Office 2.4', category }];
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions-addr'), proxyPort: 0, addrCheckMs: 50, netCheckMs: 50, getNetworkProfiles, certDir: path.join(dir, 'certs') });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  t.after(() => { qa.shutdown(); qa.server.close(); });
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'spec.xlsx' }, body: fs.readFileSync(specFile) });
  const r = await fetch(`${base}/api/start`, { method: 'POST', body: JSON.stringify({ platform: 'ios', pkg: 'sa.com.test.app' }) });
  assert.ok(r.ok);
  qa.state.ios.phoneSeenAt = Date.now();
  qa.state.ios.phoneIp = '192.168.1.212';

  const first = await readSnapshot(base);
  assert.equal(first.ios.addresses[0], '192.168.1.107');
  // The network type is sent so the page can warn about Public networks, and follows a fix to Private.
  assert.deepEqual(first.ios.network, { name: 'Office 2.4', category: 'Public' });
  category = 'Private';
  await new Promise((res) => setTimeout(res, 150));
  assert.equal((await readSnapshot(base)).ios.network.category, 'Private');

  addr = '172.20.10.3'; // e.g. the computer moved to a phone hotspot
  await new Promise((res) => setTimeout(res, 150));
  const snap = await readSnapshot(base);
  assert.equal(snap.ios.addresses[0], '172.20.10.3');
  assert.equal(snap.ios.phoneSeenAt, null); // the iPhone still points at the old address
  assert.match(snap.message.text, /changed to 172\.20\.10\.3:/);

  // Stopping the proxy stops the checks.
  qa.shutdown();
  assert.equal(qa.state.addrWatch, null);
  assert.equal(qa.state.netWatch, null);
});

test('server: with two iPhones on the proxy, only the selected one is captured', async (t) => {
  const specFile = path.join(dir, 'spec-devices.xlsx');
  await makeFrameworkSpec(specFile);
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions-devices'), proxyPort: 0, certDir: path.join(dir, 'certs'), getNetworkProfiles: async () => [] });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  t.after(() => { qa.shutdown(); qa.server.close(); });
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = async (p, b) => { const r = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
  await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'spec.xlsx' }, body: fs.readFileSync(specFile) });
  await post('/api/start', { platform: 'ios', pkg: 'sa.com.test.app' });
  const A = '192.168.1.212';
  const B = '192.168.1.217';
  const upload = (client, model, seq, name) => qa.feedUpload({ host: 'app-measurement.com', client, body: batch(bundle({ model, instance: model, seq, events: [event(name, { _o: 'app' }, 1794925513000 + seq)] })) });

  // The first iPhone on the proxy is captured; the second is listed, and its events are ignored.
  qa.feedClient(A);
  qa.feedClient(B);
  upload(A, 'iPhone15,2', 1, 'login');
  upload(B, 'iPhone13,2', 1, 'sign_up');
  let snap = await readSnapshot(base);
  assert.equal(snap.ios.deviceIp, A);
  assert.equal(snap.ios.phoneIp, A);
  assert.deepEqual(snap.ios.devices.map((d) => [d.ip, d.model, d.ignored]), [[A, 'iPhone15,2 · iOS 18.0', 0], [B, 'iPhone13,2 · iOS 18.0', 1]]);
  assert.equal(snap.ios.uploads, 1);
  assert.match(snap.device.model, /^iPhone15,2/);
  assert.deepEqual(qa.state.session.events.map((e) => e.name), ['login']);

  // Pick the second one: its uploads are captured from now on, the first one's are ignored.
  await post('/api/ios/device', { ip: B });
  upload(B, 'iPhone13,2', 2, 'purchase');
  upload(A, 'iPhone15,2', 2, 'logout');
  snap = await readSnapshot(base);
  assert.equal(snap.ios.deviceIp, B);
  assert.equal(snap.ios.phoneIp, B);
  assert.match(snap.device.model, /^iPhone13,2/);
  assert.equal(snap.ios.tlsOkAt, null); // the certificate checklist starts over: it's per iPhone
  assert.deepEqual(qa.state.session.events.map((e) => e.name), ['login', 'purchase']);
  assert.equal(snap.ios.devices.find((d) => d.ip === A).ignored, 1);

  await assert.rejects(post('/api/ios/device', { ip: '10.0.0.9' }), /not on the list/);
});

test('server: the app to test is chosen after the iPhone connects, and only its events are kept', async (t) => {
  const specFile = path.join(dir, 'spec-app.xlsx');
  await makeFrameworkSpec(specFile);
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions-app'), proxyPort: 0, certDir: path.join(dir, 'certs'), getNetworkProfiles: async () => [] });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  t.after(() => { qa.shutdown(); qa.server.close(); });
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = async (p, b) => { const r = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
  await post('/api/platform', { platform: 'ios' });
  await post('/api/start', { platform: 'ios' }); // no app yet
  const upload = (appId, seq, name) => qa.feedUpload({ host: 'app-measurement.com', body: batch(bundle({ appId, seq, events: [event(name, { _o: 'app' }, 1794925513000 + seq)] })) });

  // Before a choice: both apps are listed, nothing goes into the session.
  upload('com.panda.app', 1, 'login');
  upload('com.other.app', 1, 'sign_up');
  let snap = await readSnapshot(base);
  assert.deepEqual(snap.ios.apps.map((a) => a.id), ['com.panda.app', 'com.other.app']);
  assert.equal(snap.totalCaptured, 0);
  assert.equal(snap.ios.uploads, 0);

  // Choose one: its earlier events come in; the other app's don't, now or later.
  await post('/api/ios/app', { pkg: 'com.panda.app' });
  upload('com.other.app', 2, 'purchase');
  upload('com.panda.app', 2, 'view_item');
  snap = await readSnapshot(base);
  assert.equal(snap.pkg, 'com.panda.app');
  assert.deepEqual(qa.state.session.events.map((e) => e.name), ['login', 'view_item']);
  assert.equal(snap.ios.uploads, 2);

  // Switching before the QA sheet: the session starts over with the other app's events.
  await post('/api/ios/app', { pkg: 'com.other.app' });
  assert.deepEqual(qa.state.session.events.map((e) => e.name), ['sign_up', 'purchase']);
  await assert.rejects(post('/api/ios/app', { pkg: 'not a bundle id' }), /bundle ID/);

  // With the QA sheet in use, the app is locked.
  await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'spec.xlsx', 'x-attach': '1' }, body: fs.readFileSync(specFile) });
  assert.ok(qa.state.spec);
  await assert.rejects(post('/api/ios/app', { pkg: 'com.panda.app' }), /start a new session/);

  // Hosts change without restarting the proxy.
  const proxy = qa.state.proxy;
  await post('/api/ios/hosts', { hosts: 'https://sgtm.panda.sa/x' });
  assert.equal(qa.state.proxy, proxy);
  assert.deepEqual((await readSnapshot(base)).ios.hosts, ['sgtm.panda.sa']);
});

test('server: iPhone capture from upload to report', async (t) => {
  const specFile = path.join(dir, 'spec.xlsx');
  await makeFrameworkSpec(specFile);
  const sessionsRoot = path.join(dir, 'sessions');
  const qa = createQaServer({ sessionsRoot, proxyPort: 0, certDir: path.join(dir, 'certs') });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  t.after(() => { qa.shutdown(); qa.server.close(); });
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = async (p, b) => { const r = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };

  await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'spec.xlsx' }, body: fs.readFileSync(specFile) });
  await post('/api/start', { platform: 'ios', pkg: 'sa.com.test.app', hosts: 'sgtm.client.com' });
  assert.equal(qa.state.platform, 'ios');
  assert.ok(qa.state.proxy.port > 0);

  const promo = { promotion_id: 'P1', promotion_name: 'Promo', creative_name: 'hero', creative_slot: 'hero_1', location_id: 'home' };
  qa.feedUpload({ host: 'app-measurement.com', body: batch(bundle({
    seq: 1,
    events: [event('_vs', { _o: 'auto', _sn: 'Home' }, 1794925513000), event('view_promotion', { _o: 'app', items: [promo] }, 1794925514000)],
    userProps: [userProp('_id', '60525')],
  })) });
  qa.feedUpload({ host: 'app-measurement.com', body: batch(bundle({ appId: 'com.other.app', seq: 1, events: [event('login', {}, 1)] })) });
  qa.feedUpload({ host: 'sgtm.client.com', body: Buffer.from('not an upload') }); // ignored quietly, kept for diagnosis
  // Firebase's diagnostics POST (not /a) is not an upload, even though it is protobuf.
  qa.feedUpload({ host: 'app-analytics-services.com', path: '/sdk-exp', body: batch(bundle({ seq: 99, events: [event('login', {}, 5)] })) });

  const snap = await readSnapshot(base);
  assert.equal(snap.platform, 'ios');
  assert.equal(snap.ios.running, true);
  assert.equal(snap.ios.uploads, 1); // the app being tested
  assert.deepEqual(snap.ios.apps.map((a) => [a.id, a.uploads]), [['sa.com.test.app', 1], ['com.other.app', 1]]);
  assert.deepEqual(snap.ios.hosts, ['sgtm.client.com']);
  assert.equal(snap.appVersion, '2.8.31');
  assert.match(snap.device.model, /iPhone13,2 · iOS 18\.0/);
  const vp = snap.events.find((e) => e.name === 'view_promotion');
  assert.equal(vp.fired, 1);
  assert.equal(vp.occurrences[0].status, 'Passed');
  assert.equal(vp.occurrences[0].types['item|promotion_id'], 'string');
  assert.equal(snap.totalCaptured, 2); // the other app's event was not recorded

  const sessionDir = qa.state.dir;
  const kept = fs.readdirSync(path.join(sessionDir, 'uploads'));
  assert.equal(kept.filter((f) => !f.startsWith('unread-')).length, 2);
  assert.equal(kept.filter((f) => f.startsWith('unread-')).length, 1);

  // "Take screenshot" is Android only; on iPhone the tester adds the picture.
  await assert.rejects(post('/api/shot', { id: vp.occurrences[0].id }), /Add screenshot/);
  const jpeg = await sharp({ create: { width: 40, height: 80, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  const up = await fetch(`${base}/api/shot-upload`, { method: 'POST', headers: { 'x-occ-id': String(vp.occurrences[0].id), 'content-type': 'image/jpeg' }, body: jpeg });
  assert.equal(up.status, 200);
  const bad = await fetch(`${base}/api/shot-upload`, { method: 'POST', headers: { 'x-occ-id': String(vp.occurrences[0].id) }, body: Buffer.from('nope') });
  assert.equal(bad.status, 400);

  await post('/api/choose', { name: 'view_promotion', id: vp.occurrences[0].id });
  await post('/api/override', { event: 'view_promotion', status: 'Passed' });
  await post('/api/event', { name: 'view_promotion', action: 'done' });

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await (await fetch(`${base}/api/report`)).arrayBuffer()));
  assert.equal(wb.getWorksheet('Android').getCell('H4').value, 'Passed');
  // Download gives only the main sheet.
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Android']);

  // Saved and listed as an iPhone session; resuming keeps the platform.
  await post('/api/stop');
  assert.equal(qa.state.proxy, null);
  const ui = JSON.parse(fs.readFileSync(path.join(sessionDir, 'ui-state.json'), 'utf8'));
  assert.equal(ui.platform, 'ios');
  const list = await (await fetch(`${base}/api/sessions`)).json();
  assert.equal(list.sessions.find((s) => s.current).platform, 'ios');
  await post('/api/restart');
  assert.deepEqual(qa.state.iosHosts, [], 'Change platform: the next session starts without the extra hosts');
  assert.equal(qa.state.webMode, 'embedded', 'Change platform: Website Open in back to its default');
  await post('/api/sessions/open', { id: path.basename(sessionDir) });
  assert.equal(qa.state.platform, 'ios');
  assert.equal(qa.state.session.events.length, 2);
  assert.deepEqual(qa.state.iosHosts, ['sgtm.client.com'], 'a reopened session keeps its own hosts');
});
