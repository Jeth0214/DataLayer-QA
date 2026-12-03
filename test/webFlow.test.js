// Website flow: platform → open the site (capture without a sheet) → sheet (attached to the open site) → testing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { createQaServer } from '../src/server.js';
import { findChrome } from '../src/webBrowser.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-webflow-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A stand-in Chrome: no window, a page with a dataLayer and one GTM container. */
function fakeChrome() {
  const calls = { starts: [], push: null, nav: null };
  const start = async (opts) => {
    calls.starts.push(opts);
    calls.push = opts.onPush;
    calls.nav = opts.onNav;
    const b = {
      version: 'Chrome 131.0', closed: false, url: opts.url, lastFrame: null,
      inspect: async () => ({ found: true, length: 3, containers: ['GTM-TEST1'] }),
      close: async () => { b.closed = true; },
    };
    return b;
  };
  return { start, calls };
}

async function makeSheet(file) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Web');
  ws.addRow(['Event Name', 'Parameter Name', 'Parameter Type', 'QA Status', 'Auditors Notes']);
  ws.addRow(['view_promotion', 'promotion_id', 'string', '', '']);
  ws.addRow(['add_to_cart', 'currency', 'string', '', '']);
  await wb.xlsx.writeFile(file);
}

async function snapshot(base) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
}

const push = (calls, entry) => calls.push({ entry, url: 'https://shop.example.com/', title: 'Shop', ts: Date.now(), top: true });

test('findChrome: the given path, else the usual install places', () => {
  const has = (p) => (f) => f === p;
  assert.equal(findChrome('C:/x/chrome.exe', { exists: has('C:/x/chrome.exe') }), 'C:/x/chrome.exe');
  assert.equal(findChrome('C:/missing.exe', { exists: () => false }), null);
  const local = path.join('C:/Users/me/AppData/Local', 'Google', 'Chrome', 'Application', 'chrome.exe');
  assert.equal(findChrome(null, { platform: 'win32', env: { LOCALAPPDATA: 'C:/Users/me/AppData/Local' }, exists: has(local) }), local);
  assert.equal(findChrome(null, { platform: 'linux', env: {}, exists: has('/usr/bin/google-chrome') }), '/usr/bin/google-chrome');
});

test('website flow: open the site without a sheet, attach the sheet to the open site, then testing', async () => {
  const chrome = fakeChrome();
  let chromeFound = true;
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions'), startBrowser: chrome.start, locateChrome: () => (chromeFound ? 'C:/Chrome/chrome.exe' : null) });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = async (p, body) => { const r = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) }); return { status: r.status, data: await r.json() }; };
  try {
    // Checklist data: Chrome, and the address checked with Start capture's own rule.
    let checks = await (await fetch(`${base}/api/web/checks?url=shop.example.com`)).json();
    assert.deepEqual(checks.chrome, { ok: true, path: 'C:/Chrome/chrome.exe', error: null });
    assert.deepEqual(checks.url, { ok: true, value: 'https://shop.example.com/' });
    checks = await (await fetch(`${base}/api/web/checks?url=${encodeURIComponent('ftp://x')}`)).json();
    assert.equal(checks.url.ok, false);
    chromeFound = false;
    checks = await (await fetch(`${base}/api/web/checks`)).json();
    assert.equal(checks.chrome.ok, false);
    assert.match(checks.chrome.error, /not found/);
    assert.equal(checks.url, undefined);
    chromeFound = true;

    // Website → setup step, then open the site with no sheet.
    assert.equal((await post('/api/platform', { platform: 'web' })).status, 200);
    let s = await snapshot(base);
    assert.equal(s.stage, 'setup');
    assert.equal(s.platform, 'web');
    const sessionDir = s.dir;
    assert.equal((await post('/api/start', { platform: 'web', url: 'shop.example.com', mode: 'embedded' })).status, 200);
    assert.equal(chrome.calls.starts[0].profileDir, path.join(sessionDir, 'browser-profile'), 'Chrome profile in the session folder');
    assert.equal(qa.state.capturing, true);

    // After the page loads, the dataLayer and containers are read.
    chrome.calls.nav({ url: 'https://shop.example.com/', title: 'Shop', canGoBack: false, canGoForward: false });
    await new Promise((r) => setTimeout(r, 1800));
    s = await snapshot(base);
    assert.equal(s.web.layer.found, true);
    assert.deepEqual(s.web.layer.containers, ['GTM-TEST1']);

    // Pushes before the sheet are kept.
    push(chrome.calls, { event: 'gtm.js' });
    push(chrome.calls, { event: 'view_promotion', ecommerce: { items: [{ promotion_id: 'p1' }] } });
    push(chrome.calls, { event: 'add_to_kart', ecommerce: { currency: 'SAR' } });
    await new Promise((r) => setTimeout(r, 250));
    s = await snapshot(base);
    assert.equal(s.web.pushes, 3);
    assert.equal(s.web.events, 2, 'gtm.js is not an event');
    assert.equal(s.web.lastEvent, 'add_to_kart');

    // Sheet attached while the site stays open.
    assert.equal((await post('/api/stage', { stage: 'sheet' })).status, 200);
    const sheet = path.join(dir, 'web.xlsx');
    await makeSheet(sheet);
    const up = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Web QA.xlsx', 'x-attach': '1' }, body: fs.readFileSync(sheet) });
    const { check } = await up.json();
    assert.equal(up.status, 200);
    assert.equal(qa.state.browser.closed, false, 'the site stays open');
    assert.equal(chrome.calls.starts.length, 1, 'Chrome was not restarted');
    assert.deepEqual(check.captured.seen, ['view_promotion']);
    assert.deepEqual(check.captured.notInSheet, [{ name: 'add_to_kart', suggest: 'add_to_cart' }]);
    assert.equal((await post('/api/stage', { stage: 'testing' })).status, 200);
    s = await snapshot(base);
    assert.equal(s.events.find((e) => e.name === 'view_promotion').fired, 1);

    // Opening the session again starts on the setup step.
    await post('/api/restart');
    assert.equal((await post('/api/sessions/open', { id: path.basename(sessionDir) })).status, 200);
    s = await snapshot(base);
    assert.equal(s.platform, 'web');
    assert.equal(s.stage, 'setup');

    // An unknown platform is refused.
    assert.equal((await post('/api/platform', { platform: 'tv' })).status, 400);
  } finally {
    await qa.shutdown();
    await new Promise((r) => qa.server.close(r));
  }
});

test('website flow: a site opened and left without a sheet or events leaves no session folder', async () => {
  const chrome = fakeChrome();
  const root = path.join(dir, 'sessions-empty');
  const qa = createQaServer({ sessionsRoot: root, startBrowser: chrome.start, locateChrome: () => 'chrome' });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
  try {
    await post('/api/platform', { platform: 'web' });
    fs.mkdirSync(path.join(qa.state.dir, 'browser-profile', 'Default'), { recursive: true }); // what Chrome leaves
    await post('/api/start', { platform: 'web', url: 'shop.example.com' });
    push(chrome.calls, { event: 'gtm.js' }); // not an event
    await post('/api/restart');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(fs.readdirSync(root).filter((f) => f !== 'report-settings.json'), []);
  } finally {
    await qa.shutdown();
    await new Promise((r) => qa.server.close(r));
  }
});
