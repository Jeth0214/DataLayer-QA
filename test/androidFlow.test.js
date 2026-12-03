// Android flow: platform → setup (capture without a sheet) → sheet (attached to the running capture) → testing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { createQaServer, sheetCheck, closestEvent } from '../src/server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-android-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A phone that is connected, has the app installed and streams the logcat lines the test writes. */
function fakeAdb() {
  const phone = { props: {}, log: null, devices: [{ serial: 'R58M123', state: 'device', model: 'SM_S918B' }], installed: ['com.shop.app', 'com.other.app'] };
  class FakeAdb {
    constructor({ serial = null } = {}) { this.serial = serial; }
    async version() { return '1.0.41 · platform-tools 36.0.0'; }
    async devices() { return phone.devices; }
    async resolveDevice() {
      const d = phone.devices.find((x) => (this.serial ? x.serial === this.serial : true) && x.state === 'device');
      if (!d) throw new Error('No device connected.');
      this.serial = d.serial;
      return d;
    }
    async packages() { return phone.installed; }
    async isInstalled(pkg) { return phone.installed.includes(pkg); }
    async appVersion() { return '3.2.1 (321)'; }
    async enableFirebaseDebug(pkg) { phone.props['debug.firebase.analytics.app'] = pkg; }
    async getprop(k) { return phone.props[k] ?? ''; }
    async clearLog() {}
    async relaunch() {}
    async screencap() { throw new Error('no screen in tests'); }
    logcat() {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.kill = () => proc.stdout.end();
      phone.log = proc.stdout;
      return proc;
    }
  }
  return { phone, createAdb: (opts) => new FakeAdb(opts) };
}

async function makeSheet(file, { extra = [] } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Android');
  ws.addRow(['Event Name', 'Parameter Name', 'Parameter Type', 'Parameter Level', 'Event Trigger', 'QA Status', 'Auditors Notes']);
  for (const r of [
    ['view_promotion', 'promotion_id', 'string', 'Item-level', '• Open the home page', '', ''],
    ['', 'value', 'number', 'Event-level', '', '', ''],
    ['add_to_cart', 'currency', 'string', 'Event-level', '', '', ''],
    ['', 'value', 'money', 'Event-level', '', '', ''], // unknown type
    ['', 'currency', 'string', 'Event-level', '', '', ''], // listed twice
    ...extra,
  ]) ws.addRow(r);
  ws.mergeCells('A2:A3');
  ws.mergeCells('E2:E3');
  ws.mergeCells('A4:A6');
  await wb.xlsx.writeFile(file);
}

const logLine = (sec, name, bundle) => `11-23 10:00:${String(sec).padStart(2, '0')}.000 V/FA      ( 4321): Logging event (FE): ${name}, Bundle[{ga_event_origin(_o)=app, ga_screen(_sn)=Home, ${bundle}}]`;

async function startServer(opts) {
  const qa = createQaServer({ sessionsRoot: path.join(dir, `sessions-${Math.random().toString(36).slice(2)}`), ...opts });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = async (p, body) => {
    const res = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
    return { status: res.status, data: await res.json() };
  };
  const snapshot = async () => {
    // One SSE message: the current state.
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
    ctrl.abort();
    return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
  };
  return { qa, base, post, snapshot };
}

test('closestEvent: case, separators and small typos point at the sheet event', () => {
  const events = ['view_promotion', 'add_to_cart', 'purchase'];
  assert.equal(closestEvent('View_Promotion', events), 'view_promotion');
  assert.equal(closestEvent('addToCart', events), 'add_to_cart');
  assert.equal(closestEvent('view_promotio', events), 'view_promotion');
  assert.equal(closestEvent('screen_view', events), null);
});

test('android flow: setup without a sheet, sheet attached to the running capture, then testing', async () => {
  const { phone, createAdb } = fakeAdb();
  const { qa, base, post, snapshot } = await startServer({ createAdb });
  try {
    // Before a platform is chosen, the old rule holds: no capture without a sheet.
    assert.equal((await post('/api/start', { serial: 'R58M123', pkg: 'com.shop.app' })).status, 400);

    // Platform → setup step with its own session folder.
    assert.equal((await post('/api/platform', { platform: 'android' })).status, 200);
    let s = await snapshot();
    assert.equal(s.stage, 'setup');
    assert.equal(s.platform, 'android');
    assert.ok(s.dir && fs.existsSync(s.dir), 'session folder created');
    assert.equal((await post('/api/stage', { stage: 'sheet' })).status, 400, 'no sheet step before capture');
    assert.equal((await post('/api/stage', { stage: 'testing' })).status, 400, 'no testing without a sheet');

    // Setup checklist data.
    const checks = await (await fetch(`${base}/api/android/checks?serial=R58M123&pkg=com.shop.app&list=1`)).json();
    assert.equal(checks.adb.ok, true);
    assert.equal(checks.devices[0].state, 'device');
    assert.deepEqual(checks.packages, ['com.shop.app', 'com.other.app']);
    assert.deepEqual(checks.package, { name: 'com.shop.app', installed: true, version: '3.2.1 (321)' });
    const missing = await (await fetch(`${base}/api/android/checks?serial=R58M123&pkg=com.nope`)).json();
    assert.equal(missing.package.installed, false);
    assert.equal(missing.packages, undefined, 'a check without list=1 does not look like an empty app list');
    assert.match((await post('/api/start', { serial: 'R58M123', pkg: 'com.nope' })).data.error, /not installed/);

    // Capture with no sheet yet.
    assert.equal((await post('/api/start', { serial: 'R58M123', pkg: 'com.shop.app', launch: true })).status, 200);
    s = await snapshot();
    assert.equal(s.capturing, true);
    assert.equal(s.android.debugMode, true, 'debug mode read back from the phone');
    assert.equal(s.android.eventsSeen, 0);
    phone.log.write(`${logLine(1, 'view_promotion', 'value=100, items=[Bundle[{promotion_id=p1}]]')}\n`);
    phone.log.write(`${logLine(2, 'add_to_kart', 'currency=SAR')}\n`);
    await new Promise((r) => setTimeout(r, 300));
    s = await snapshot();
    assert.equal(s.android.eventsSeen, 2);
    assert.equal(s.android.lastEvent.name, 'add_to_kart');
    assert.equal(s.specName, null);

    // Sheet step: attach the sheet to the running capture.
    assert.equal((await post('/api/stage', { stage: 'sheet' })).status, 200);
    const sheet = path.join(dir, 'sheet.xlsx');
    await makeSheet(sheet);
    const up = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Shop QA.xlsx', 'x-attach': '1' }, body: fs.readFileSync(sheet) });
    const { check } = await up.json();
    assert.equal(up.status, 200);
    assert.equal(qa.state.capturing, true, 'capture keeps running');
    assert.equal(fs.existsSync(path.join(s.dir, 'spec.xlsx')), true, 'sheet saved in the same session folder');
    assert.deepEqual(check.counts, { events: 2, params: 5, itemParams: 1, optional: 0 });
    assert.ok(check.columns.find((c) => c.key === 'trigger').found);
    assert.equal(check.columns.find((c) => c.key === 'received').found, false);
    const kinds = check.warnings.map((w) => w.kind);
    assert.ok(kinds.includes('type'), 'unknown type reported');
    assert.ok(kinds.includes('dup'), 'duplicate row reported');
    assert.ok(kinds.includes('trigger'), 'event without trigger steps reported');
    assert.match(check.warnings.find((w) => w.kind === 'trigger').items.join(), /add_to_cart/);
    assert.deepEqual(check.captured.seen, ['view_promotion']);
    assert.deepEqual(check.captured.notInSheet, [{ name: 'add_to_kart', suggest: 'add_to_cart' }]);

    // Events captured during setup are already checked against the sheet.
    s = await snapshot();
    assert.equal(s.stage, 'sheet');
    assert.equal(s.events.find((e) => e.name === 'view_promotion').fired, 1);
    assert.ok(s.sheetCheck, 'sheet check in the snapshot on the sheet step');

    // A bad file is refused and the loaded sheet stays.
    const bad = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'notes.xlsx', 'x-attach': '1' }, body: Buffer.from('not a workbook') });
    assert.equal(bad.status, 400);
    assert.equal(qa.state.specName, 'Shop QA.xlsx');
    // ...but it is the latest upload: the screen shows it as rejected and testing waits.
    s = await snapshot();
    assert.equal(s.sheetRejected?.name, 'notes.xlsx');
    assert.match(s.sheetRejected.error, /Could not read "notes\.xlsx"/);
    assert.equal((await post('/api/stage', { stage: 'testing' })).status, 400, 'Start testing blocked after a rejected upload');
    // Not an .xlsx: rejected the same way.
    const csv = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'sheet.csv', 'x-attach': '1' }, body: Buffer.from('a,b') });
    assert.equal(csv.status, 400);
    assert.equal((await snapshot()).sheetRejected?.name, 'sheet.csv');
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'ui-state.json'), 'utf8')).sheetRejected?.name, 'sheet.csv', 'kept across a reload');
    // "Keep using" the loaded sheet clears it.
    assert.equal((await post('/api/spec/keep')).status, 200);
    assert.equal((await snapshot()).sheetRejected, null);

    // Testing, then back to the sheet step (Change sheet) without stopping capture.
    assert.equal((await post('/api/stage', { stage: 'testing' })).status, 200);
    assert.equal((await post('/api/stage', { stage: 'sheet' })).status, 200);
    assert.equal(qa.state.capturing, true);

    // The stage is saved; opening the session again starts at setup (reconnect the phone).
    const id = path.basename(s.dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'ui-state.json'), 'utf8')).stage, 'sheet');
    await post('/api/restart');
    assert.equal(qa.state.stage, null);
    assert.equal(fs.existsSync(s.dir), true, 'a session with a sheet is kept on restart');
    assert.equal((await post('/api/sessions/open', { id })).status, 200);
    s = await snapshot();
    assert.equal(s.stage, 'setup');
    assert.equal(s.specName, 'Shop QA.xlsx');
    assert.equal(s.events.find((e) => e.name === 'view_promotion').fired, 1);
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('android flow: Change app starts a new session with the same sheet and empty results', async () => {
  const { phone, createAdb } = fakeAdb();
  const { qa, base, post, snapshot } = await startServer({ createAdb });
  try {
    assert.match((await post('/api/change-app')).data.error, /Android and iPhone sessions/, 'needs an Android session');
    await post('/api/platform', { platform: 'android' });
    await post('/api/start', { serial: 'R58M123', pkg: 'com.shop.app' });
    phone.log.write(`${logLine(1, 'view_promotion', 'value=100, items=[Bundle[{promotion_id=p1}]]')}\n`);
    await new Promise((r) => setTimeout(r, 300));
    const sheet = path.join(dir, 'sheet-change.xlsx');
    await makeSheet(sheet);
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Shop QA.xlsx', 'x-attach': '1' }, body: fs.readFileSync(sheet) });
    await post('/api/stage', { stage: 'testing' });
    const oldDir = qa.state.dir;

    assert.equal((await post('/api/change-app')).status, 200);
    const s = await snapshot();
    assert.notEqual(s.dir, oldDir, 'a new session');
    assert.equal(s.stage, 'setup');
    assert.equal(s.sheetReview, true, 'Continue goes to the sheet step first');
    assert.equal(s.capturing, false);
    assert.equal(s.pkg, '');
    assert.equal(s.device, null);
    assert.equal(s.specName, 'Shop QA.xlsx', 'same sheet');
    assert.ok(fs.existsSync(path.join(s.dir, 'spec.xlsx')), 'sheet copied to the new session');
    assert.equal(s.events.find((e) => e.name === 'view_promotion').fired, 0, 'results start empty');
    assert.ok(fs.existsSync(path.join(oldDir, 'ui-state.json')), 'old session kept');

    // Another app, then the sheet step, then testing.
    assert.equal((await post('/api/start', { serial: 'R58M123', pkg: 'com.other.app' })).status, 200);
    assert.equal((await post('/api/stage', { stage: 'sheet' })).status, 200);
    assert.equal((await post('/api/stage', { stage: 'testing' })).status, 200);
    assert.equal((await snapshot()).sheetReview, false);
    assert.equal(qa.state.pkg, 'com.other.app');
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('android flow: only the chosen app\'s process is read; switching app clears the feed', async () => {
  const { phone, createAdb } = fakeAdb();
  phone.pids = { 'com.shop.app': [4321], 'com.other.app': [] };
  const make = createAdb;
  const withPidof = (opts) => Object.assign(make(opts), { pidof: async (pkg) => phone.pids[pkg] ?? [] });
  const { qa, base, post, snapshot } = await startServer({ createAdb: withPidof });
  const line = (sec, name, pid) => logLine(sec, name, 'value=1').replace('( 4321)', `( ${pid})`);
  const settle = () => new Promise((r) => setTimeout(r, 300));
  try {
    await post('/api/platform', { platform: 'android' });
    assert.equal((await post('/api/start', { serial: 'R58M123', pkg: 'com.shop.app' })).status, 200);
    phone.log.write(`${line(1, 'view_promotion', 4321)}\n`);
    phone.log.write(`${line(2, 'other_app_event', 9999)}\n`); // another app with Firebase, in the background
    phone.log.write(`${line(3, 'add_to_cart', 4321)}\n`);
    await settle();
    assert.deepEqual(qa.state.session.events.map((e) => e.name), ['view_promotion', 'add_to_cart']);

    // The app restarts with a new process id: its first event after the restart is still read.
    phone.pids['com.shop.app'] = [5555];
    phone.log.write(`${line(4, 'screen_view', 5555)}\n`);
    await settle();
    assert.deepEqual(qa.state.session.events.map((e) => e.name), ['view_promotion', 'add_to_cart', 'screen_view']);

    // Sheet in, then Restart capture with another app: a new session, Live events empty, the old one kept.
    const sheet = path.join(dir, 'sheet-switch.xlsx');
    await makeSheet(sheet);
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Shop QA.xlsx', 'x-attach': '1' }, body: fs.readFileSync(sheet) });
    const oldDir = qa.state.dir;
    phone.pids['com.other.app'] = [7777];
    assert.equal((await post('/api/start', { serial: 'R58M123', pkg: 'com.other.app' })).status, 200);
    let s = await snapshot();
    assert.notEqual(s.dir, oldDir);
    assert.equal(s.totalCaptured, 0);
    assert.deepEqual(s.feed, []);
    assert.equal(s.specName, 'Shop QA.xlsx');
    assert.ok(fs.existsSync(path.join(oldDir, 'ui-state.json')), 'old session kept');
    phone.log.write(`${line(5, 'view_promotion', 4321)}\n`); // the first app, still open: not read
    phone.log.write(`${line(6, 'view_promotion', 7777)}\n`);
    await settle();
    s = await snapshot();
    assert.equal(s.totalCaptured, 1);
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('android flow: an abandoned setup leaves no empty session folder', async () => {
  const { createAdb } = fakeAdb();
  const { qa, post } = await startServer({ createAdb });
  try {
    const root = () => path.dirname(qa.state.dir);
    await post('/api/platform', { platform: 'android' });
    const sessions = root();
    await post('/api/platform', { platform: 'android' }); // picked Android again: the first, empty folder goes
    assert.equal(fs.readdirSync(sessions).length, 1);
    await post('/api/restart');
    assert.deepEqual(fs.readdirSync(sessions), []);
    assert.equal((await post('/api/platform', { platform: 'tv' })).status, 400, 'unknown platform');
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('sheetCheck: a sheet without trigger or type columns gives no warnings about them', () => {
  const spec = { cols: { event: 1, param: 2, status: 3, notes: 4 }, rows: [{ row: 2, event: 'a', param: 'x', rawType: '', type: null, level: 'event' }], triggers: new Map() };
  const groups = new Map([['a', { event: 'a', eventRows: [], paramRows: spec.rows }]]);
  const out = sheetCheck(spec, groups, { events: [] });
  assert.deepEqual(out.warnings, []);
  assert.equal(out.columns.find((c) => c.key === 'type').found, false);
});

test('android checks: a failed app-list read is retried once, then reported instead of an empty list', async () => {
  const { phone, createAdb } = fakeAdb();
  let calls = 0;
  const flaky = (opts) => Object.assign(createAdb(opts), { packages: async () => { calls++; if (calls === 1) throw new Error('cmd: Can\'t find service: package'); return phone.installed; } });
  const { qa, base } = await startServer({ createAdb: flaky });
  try {
    const ok = await (await fetch(`${base}/api/android/checks?serial=R58M123&list=1`)).json();
    assert.deepEqual(ok.packages, ['com.shop.app', 'com.other.app'], 'second try succeeds');
    assert.equal(calls, 2);

    const broken = (opts) => Object.assign(createAdb(opts), { packages: async () => { throw new Error('device busy'); } });
    const s2 = await startServer({ createAdb: broken });
    try {
      const bad = await (await fetch(`${s2.base}/api/android/checks?serial=R58M123&list=1`)).json();
      assert.equal(bad.packages, undefined);
      assert.match(bad.packagesError, /device busy/);
    } finally {
      s2.qa.server.close();
    }
  } finally {
    qa.server.close();
  }
});
