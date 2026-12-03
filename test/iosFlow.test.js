// iOS flow: platform → connect the iPhone (proxy without a sheet) → sheet (attached to the running proxy) → testing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import ExcelJS from 'exceljs';
import { createQaServer } from '../src/server.js';
import { loadCa } from '../src/proxyCa.js';
import { batch, bundle, event } from './fixtures/makeUpload.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-iosflow-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function snapshot(base) {
  await new Promise((r) => setTimeout(r, 250));
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
}

/** A plain HTTP request through the proxy, as Safari on the iPhone makes it. */
const viaProxy = (port, target) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: target, headers: { host: new URL(target).host } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve(text));
  }).on('error', reject);
});

function tunnel(port, target) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => (res.statusCode === 200 ? resolve(socket) : reject(new Error(`CONNECT ${res.statusCode}`))));
    req.on('error', reject);
    req.end();
  });
}

async function makeSheet(file) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('iOS');
  ws.addRow(['Event Name', 'Parameter Name', 'Parameter Type', 'QA Status', 'Auditors Notes']);
  ws.addRow(['view_promotion', 'promotion_id', 'string', '', '']);
  ws.addRow(['purchase', 'value', 'number', '', '']);
  await wb.xlsx.writeFile(file);
}

test('ios flow: proxy without a sheet, checklist signals, sheet attached to the running proxy, then testing', async () => {
  const certDir = path.join(dir, 'certs');
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions'), proxyPort: 0, certDir });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = async (p, body) => { const r = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) }); return { status: r.status, data: await r.json() }; };
  try {
    assert.equal((await post('/api/platform', { platform: 'ios' })).status, 200);
    let s = await snapshot(base);
    assert.equal(s.stage, 'setup');
    assert.equal(s.platform, 'ios');
    const sessionDir = s.dir;

    // Proxy with no sheet yet.
    assert.equal((await post('/api/start', { platform: 'ios', pkg: 'sa.com.test.app' })).status, 200);
    const port = qa.state.proxy.port;
    s = await snapshot(base);
    assert.equal(s.ios.running, true);
    assert.equal(s.ios.phoneIp, null);

    // The certificate page and file, then the trust test, through the proxy.
    await viaProxy(port, 'http://qa.cert/');
    await viaProxy(port, 'http://qa.cert/ca.pem');
    const ca = loadCa(certDir);
    const sock = await tunnel(port, 'qa.cert:443');
    const page = await new Promise((resolve, reject) => {
      const req = https.request({ createConnection: () => tls.connect({ socket: sock, servername: 'qa.cert', ca: ca.certPem }), host: 'qa.cert', path: '/check' },
        (res) => { let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve(text)); });
      req.on('error', reject);
      req.end();
    });
    assert.match(page, /Certificate trusted/);
    s = await snapshot(base);
    assert.ok(s.ios.certPageAt && s.ios.certDownloadAt, 'certificate page and file served');
    assert.ok(s.ios.tlsOkAt);
    assert.equal(s.ios.tlsOkHost, 'qa.cert');
    // This computer is not an iPhone.
    assert.ok(s.ios.localSeenAt);
    assert.equal(s.ios.phoneIp, null);

    // An upload before the sheet is kept.
    qa.feedUpload({ host: 'app-measurement.com', body: batch(bundle({ seq: 1, events: [event('view_promotion', { _o: 'app', items: [{ promotion_id: 'P1' }] }, 1794925514000)] })) });
    s = await snapshot(base);
    assert.equal(s.ios.uploads, 1);

    // Sheet attached while the proxy keeps running.
    assert.equal((await post('/api/stage', { stage: 'sheet' })).status, 200);
    const sheet = path.join(dir, 'ios.xlsx');
    await makeSheet(sheet);
    const up = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'iOS QA.xlsx', 'x-attach': '1' }, body: fs.readFileSync(sheet) });
    const { check } = await up.json();
    assert.equal(up.status, 200);
    assert.equal(qa.state.proxy.port, port, 'the proxy was not restarted (the iPhone keeps its settings)');
    assert.deepEqual(check.captured.seen, ['view_promotion']);
    assert.equal((await post('/api/stage', { stage: 'testing' })).status, 200);
    s = await snapshot(base);
    assert.equal(s.events.find((e) => e.name === 'view_promotion').fired, 1);

    // Opening the session again starts on the setup step.
    await post('/api/restart');
    assert.equal((await post('/api/sessions/open', { id: path.basename(sessionDir) })).status, 200);
    s = await snapshot(base);
    assert.equal(s.platform, 'ios');
    assert.equal(s.stage, 'setup');
  } finally {
    await qa.shutdown();
    await new Promise((r) => qa.server.close(r));
  }
});

test('ios flow: Change app keeps the proxy, starts a new session with the same sheet and an empty feed', async () => {
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions-change'), proxyPort: 0, certDir: path.join(dir, 'certs') });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = async (p, body) => { const r = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) }); return { status: r.status, data: await r.json() }; };
  const upload = (appId, seq, name) => qa.feedUpload({ host: 'app-measurement.com', body: batch(bundle({ appId, seq, events: [event(name, { _o: 'app' }, 1794925513000 + seq)] })) });
  try {
    await post('/api/platform', { platform: 'ios' });
    await post('/api/start', { platform: 'ios' });
    const port = qa.state.proxy.port;
    await post('/api/ios/app', { pkg: 'com.panda.app' });
    upload('com.panda.app', 1, 'view_promotion');
    const sheet = path.join(dir, 'ios-change.xlsx');
    await makeSheet(sheet);
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'iOS QA.xlsx', 'x-attach': '1' }, body: fs.readFileSync(sheet) });
    assert.equal((await post('/api/stage', { stage: 'testing' })).status, 200);
    const oldDir = qa.state.dir;

    assert.equal((await post('/api/change-app')).status, 200);
    let s = await snapshot(base);
    assert.equal(qa.state.proxy?.port, port, 'the proxy keeps running');
    assert.notEqual(s.dir, oldDir);
    assert.equal(s.stage, 'setup');
    assert.equal(s.sheetReview, true);
    assert.equal(s.pkg, '');
    assert.equal(s.totalCaptured, 0);
    assert.equal(s.specName, 'iOS QA.xlsx');
    assert.ok(fs.existsSync(path.join(oldDir, 'ui-state.json')), 'old session kept');

    // Choosing the same app again doesn't bring the old events back; only new uploads from it count.
    assert.equal((await post('/api/ios/app', { pkg: 'com.panda.app' })).status, 200);
    upload('com.other.app', 1, 'sign_up');
    upload('com.panda.app', 2, 'purchase');
    s = await snapshot(base);
    assert.deepEqual(s.feed.map((f) => f.name), ['purchase']);
  } finally {
    await qa.shutdown();
    await new Promise((r) => qa.server.close(r));
  }
});

test('ios flow: a proxy started and left without a sheet or events leaves no session folder', async () => {
  const root = path.join(dir, 'sessions-empty');
  const qa = createQaServer({ sessionsRoot: root, proxyPort: 0, certDir: path.join(dir, 'certs') });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
  try {
    await post('/api/platform', { platform: 'ios' });
    await post('/api/start', { platform: 'ios' });
    await viaProxy(qa.state.proxy.port, 'http://qa.cert/'); // writes nothing worth keeping
    qa.feedUpload({ host: 'app-measurement.com', body: Buffer.from('not an upload') }); // an unread upload: diagnostics only
    await post('/api/restart');
    assert.deepEqual(fs.readdirSync(root).filter((f) => f !== 'report-settings.json'), []);
  } finally {
    await qa.shutdown();
    await new Promise((r) => qa.server.close(r));
  }
});
