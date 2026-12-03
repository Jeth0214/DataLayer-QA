import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { createQaServer, cleanUrl } from '../src/server.js';
import { readSpec } from '../src/specReader.js';
import { makeSpec } from './fixtures/makeSpec.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-web-'));

/** A stand-in for webBrowser.startBrowser: records what the server asks of Chrome. */
function fakeChrome(png) {
  const calls = { starts: [], inputs: [], nav: [], shots: [] };
  const start = async (opts) => {
    calls.starts.push(opts);
    const b = {
      version: 'Chrome 131.0', closed: false, url: opts.url, lastFrame: null,
      screenshot: async (o) => { calls.shots.push(o); return png; },
      mouse: async (x) => { calls.inputs.push(['mouse', x]); },
      wheel: async (x) => { calls.inputs.push(['wheel', x]); },
      key: async (x) => { calls.inputs.push(['key', x]); },
      text: async (x) => { calls.inputs.push(['text', x]); },
      goto: async (u) => { calls.nav.push(['goto', u]); b.url = u; },
      back: async () => calls.nav.push(['back']),
      forward: async () => calls.nav.push(['forward']),
      reload: async () => calls.nav.push(['reload']),
      newVisitor: async () => calls.nav.push(['newVisitor']),
      close: async () => { b.closed = true; },
    };
    calls.push = opts.onPush; // the server's dataLayer handler, as the page hook would call it
    return b;
  };
  return { start, calls };
}

/** First snapshot from the live stream. */
async function snapshot(base) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
}

test('cleanUrl: adds https, refuses anything that is not a website', () => {
  assert.equal(cleanUrl('shop.example.com'), 'https://shop.example.com/');
  assert.equal(cleanUrl('http://localhost:3000/p?q=1'), 'http://localhost:3000/p?q=1');
  assert.throws(() => cleanUrl(''), /Enter the website address/);
  assert.throws(() => cleanUrl('file:///c:/x.html'), /not a website address/);
});

test('server: website capture, from dataLayer pushes to the report', async () => {
  const specFile = path.join(dir, 'spec.xlsx');
  await makeSpec(specFile);
  const spec = await readSpec(specFile);
  const rowOf = (event, param) => spec.rows.find((r) => r.event === event && r.param === param).row;
  const png = await sharp({ create: { width: 1366, height: 820, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const chrome = fakeChrome(png);

  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions'), startBrowser: chrome.start });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body) });
  try {
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'spec.xlsx' }, body: fs.readFileSync(specFile) });
    let res = await post('/api/start', { platform: 'web', url: 'shop.example.com' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(chrome.calls.starts[0].url, 'https://shop.example.com/');
    assert.ok(chrome.calls.starts[0].profileDir.startsWith(qa.state.dir), 'Chrome profile kept in the session folder');
    assert.equal(qa.state.platform, 'web');
    assert.equal(qa.state.pkg, 'shop.example.com');

    const page = { url: 'https://shop.example.com/cart', title: 'Cart', top: true };
    chrome.calls.push({ ...page, entry: { event: 'gtm.js', 'gtm.start': 1 } });
    chrome.calls.push({ ...page, entry: { user_id: 'u-1', city: 'Jeddah' } });
    chrome.calls.push({ ...page, entry: { ecommerce: null } });
    chrome.calls.push({ ...page, ts: Date.now(), entry: { event: 'add_to_cart', booking_date: '2026-11-12', ecommerce: { currency: 'SAR', value: '125000', items: [{ item_id: 'H6', price: 125000 }] } } });
    chrome.calls.push({ url: 'https://ads.example.net/', title: '', top: false, entry: { event: 'add_to_cart', ecommerce: { value: 1 } } });
    await qa.whenShotsDone();

    const atc = qa.state.session.events.find((e) => e.name === 'add_to_cart' && !e.frame);
    assert.equal(qa.state.session.events.length, 2, 'GTM events, state pushes and clears are not events');
    assert.equal(atc.shot?.kind, 'auto', 'sheet events get an automatic page screenshot');
    assert.ok(fs.readFileSync(path.join(qa.state.dir, 'datalayer.jsonl'), 'utf8').split('\n').filter(Boolean).length === 5, 'every push is logged');

    const snap = await snapshot(base);
    assert.equal(snap.platform, 'web');
    assert.equal(snap.web.running, true);
    assert.equal(snap.web.pushes, 5);
    const ev = snap.events.find((e) => e.name === 'add_to_cart');
    assert.equal(ev.occurrences.length, 1, 'the iframe push is not a fire');
    const occ = ev.occurrences[0];
    assert.equal(occ.screen.label, '/cart');
    assert.equal(occ.screen.url, 'https://shop.example.com/cart', 'full URL for the tooltip');
    assert.equal(occ.types['event|value'], 'string');
    const value = occ.rows.find((r) => r.row === rowOf('add_to_cart', 'value'));
    assert.equal(value.status, 'Failed');
    assert.match(value.reason, /expected number, got string/);
    assert.equal(occ.rows.find((r) => r.row === rowOf('add_to_cart', 'price')).status, 'Passed');
    assert.equal(snap.feed.find((f) => f.frame === 'iframe')?.inSpec, false);
    assert.equal(snap.userProps.user_id, 'u-1', 'state pushes are the values later events carry');

    // The panel's mouse, keys and toolbar reach Chrome.
    res = await post('/api/web/input', { type: 'mouse', action: 'down', x: 0.5, y: 0.25, button: 'left' });
    assert.equal(res.status, 200, await res.clone().text());
    await post('/api/web/input', { type: 'key', action: 'down', key: 'Enter' });
    assert.deepEqual(chrome.calls.inputs.map(([k, x]) => [k, x.type]), [['mouse', 'down'], ['key', 'down']]);
    await post('/api/web/nav', { action: 'goto', url: 'shop.example.com/checkout' });
    assert.deepEqual(chrome.calls.nav.at(-1), ['goto', 'https://shop.example.com/checkout']);

    // Full-page screenshot on the table.
    res = await post('/api/shot', { id: atc.id, fullPage: true });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(chrome.calls.shots.at(-1).fullPage, true);
    assert.equal(atc.shot.kind, 'manual');

    // Restart in the panel: Chrome starts again on the current page; the start address is kept.
    res = await post('/api/web/mode', { mode: 'embedded' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(chrome.calls.starts.length, 2);
    assert.equal(chrome.calls.starts.at(-1).url, 'https://shop.example.com/checkout');
    assert.equal(qa.state.webUrl, 'https://shop.example.com/');

    // Sign off and download the report.
    await post('/api/choose', { name: 'add_to_cart', id: atc.id });
    await post('/api/override', { event: 'add_to_cart', status: 'Partial Failed' });
    res = await post('/api/event', { name: 'add_to_cart', action: 'done' });
    assert.equal(res.status, 200, await res.clone().text());
    const buf = Buffer.from(await (await fetch(`${base}/api/report`)).arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    // Download gives only the main sheet.
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Android']);
    const out = path.join(dir, 'report.xlsx');
    fs.writeFileSync(out, buf);
    const rows = (await readSpec(out)).rows;
    assert.equal(rows.find((r) => r.row === rowOf('add_to_cart', 'value')).existingStatus, 'Failed');
    assert.equal(rows.find((r) => r.row === rowOf('add_to_cart', 'currency')).existingStatus, 'Passed');
    assert.equal(wb.getWorksheet('Android').getImages().length, 1, 'the page screenshot is in the report');

    // Saved and listed as a website session.
    const { sessions } = await (await fetch(`${base}/api/sessions`)).json();
    assert.equal(sessions[0].platform, 'web');
    assert.equal(sessions[0].pkg, 'shop.example.com');

    await post('/api/stop', {});
    assert.equal(qa.state.browser, null);
    res = await post('/api/web/input', { type: 'mouse', action: 'move', x: 0, y: 0 });
    assert.equal(res.status, 400, 'no input once the browser is closed');
  } finally {
    await qa.shutdown();
    qa.server.close();
  }
});
