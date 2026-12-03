import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createQaServer } from '../src/server.js';
import { makeSpec } from './fixtures/makeSpec.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ext-'));
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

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

test('server: website capture through the Chrome extension (My Chrome)', async () => {
  const specFile = path.join(dir, 'spec.xlsx');
  await makeSpec(specFile);
  const starts = [];
  const fakeStart = async (opts) => {
    starts.push(opts);
    const b = { version: 'Chrome 131.0', closed: false, url: opts.url, lastFrame: null, close: async () => { b.closed = true; } };
    return b;
  };
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions'), startBrowser: fakeStart });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body) });
  const ext = (p, body, headers = {}) => fetch(`${base}/api/ext/${p}`, {
    method: 'POST', headers: { origin: EXT_ORIGIN, 'content-type': 'application/json', ...headers }, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  try {
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'spec.xlsx' }, body: fs.readFileSync(specFile) });

    // Before capture: the extension is refused.
    let res = await ext('push', { entry: { event: 'add_to_cart' } });
    assert.equal(res.status, 409);

    // Embedded first, then switch to the extension: the tool's Chrome closes, none is started for the extension.
    res = await post('/api/start', { platform: 'web', url: 'shop.example.com', mode: 'embedded' });
    assert.equal(res.status, 200, await res.clone().text());
    const embedded = qa.state.browser;
    res = await post('/api/web/mode', { mode: 'extension' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(starts.length, 1, 'no Chrome started for the extension');
    assert.equal(embedded.closed, true, 'the tool\'s own Chrome is closed');
    assert.equal(qa.state.webMode, 'extension');
    assert.equal(qa.state.capturing, true);
    let snap = await snapshot(base);
    assert.equal(snap.web.running, true);
    assert.equal(snap.web.mode, 'extension');

    // Checks say where the extension is, for the install steps.
    const checks = await (await fetch(`${base}/api/web/checks`)).json();
    assert.ok(fs.existsSync(path.join(checks.extension.dir, 'manifest.json')));

    // Only the extension may send: a web page has another Origin (or none).
    res = await fetch(`${base}/api/ext/push`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' });
    assert.equal(res.status, 403);
    res = await fetch(`${base}/api/ext/push`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 403);

    // The page's address, then the dataLayer check: the setup checklist.
    await ext('nav', { url: 'https://shop.example.com/cart', title: 'Cart' });
    await ext('nav', { url: 'https://shop.example.com/cart', layer: { found: true, length: 3, containers: ['GTM-ABC123'] } });
    snap = await snapshot(base);
    assert.equal(snap.web.url, 'https://shop.example.com/cart');
    assert.equal(snap.web.title, 'Cart');
    assert.deepEqual(snap.web.layer, { found: true, length: 3, containers: ['GTM-ABC123'], checked: true, url: 'https://shop.example.com/cart' });

    // Pushes: a state push is not an event; a sheet event asks the extension for its screenshot.
    const page = { url: 'https://shop.example.com/cart', title: 'Cart', top: true, ts: Date.now() };
    res = await ext('push', { ...page, entry: { user_id: 'u-1' } });
    assert.deepEqual(await res.json(), { ok: true, shot: null });
    res = await ext('push', { ...page, entry: { event: 'add_to_cart', ecommerce: { currency: 'SAR', value: 10, items: [{ item_id: 'H6', price: 10 }] } } });
    const { shot } = await res.json();
    const atc = qa.state.session.events.find((e) => e.name === 'add_to_cart');
    assert.equal(shot, atc.id);
    assert.equal(atc.shot, undefined, 'the tool takes no screenshot itself');
    res = await ext('push', { url: 'https://ads.example.net/', top: false, entry: { event: 'add_to_cart' } });
    assert.equal((await res.json()).shot, null, 'iframe fires get no screenshot');

    // The screenshot from the extension.
    const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#ffffff' } }).png().toBuffer();
    res = await ext('shot', png, { 'content-type': 'image/png', 'x-occ-id': String(atc.id), 'x-shot-kind': 'auto' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(atc.shot.kind, 'auto');
    assert.ok(fs.existsSync(path.join(qa.state.dir, atc.shot.file)));
    res = await ext('shot', png, { 'content-type': 'image/png', 'x-occ-id': String(atc.id), 'x-shot-kind': 'manual' });
    assert.equal(atc.shot.kind, 'manual');
    res = await ext('shot', Buffer.from('not an image'), { 'content-type': 'image/png', 'x-occ-id': String(atc.id) });
    assert.equal(res.status, 400);

    // The tool's own screenshot route points to the extension instead.
    res = await post('/api/shot', { id: atc.id });
    assert.equal(res.status >= 400, true);
    assert.match((await res.json()).error, /extension takes this screenshot/);

    // Every push is logged, as with the tool's own Chrome.
    assert.equal(fs.readFileSync(path.join(qa.state.dir, 'datalayer.jsonl'), 'utf8').split('\n').filter(Boolean).length, 3);

    // Stop: no longer running, and the extension is refused again.
    await post('/api/stop');
    snap = await snapshot(base);
    assert.equal(snap.web.running, false);
    res = await ext('push', { ...page, entry: { event: 'add_to_cart' } });
    assert.equal(res.status, 409);

    // Back to the panel: the tool's Chrome starts on the page the extension was on.
    res = await post('/api/start', { platform: 'web', mode: 'extension' });
    assert.equal(res.status, 200, await res.clone().text());
    await ext('nav', { url: 'https://shop.example.com/checkout', title: 'Checkout' });
    res = await post('/api/web/mode', { mode: 'embedded' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(starts.length, 2, 'the panel\'s Chrome starts again');
    assert.equal(starts.at(-1).url, 'https://shop.example.com/checkout');
    assert.equal(starts.at(-1).login, null, 'no sign-in sent: none comes along');

    // Signed in in the tester's Chrome: the extension sends the site's sign-in, which goes to the panel's Chrome.
    res = await post('/api/web/mode', { mode: 'extension' });
    assert.equal(res.status, 200, await res.clone().text());
    res = await ext('login', {
      cookies: [
        { name: 'sid', value: 's1', domain: 'shop.example.com', path: '/', hostOnly: true, secure: true, httpOnly: true, session: true, sameSite: 'lax' },
        { name: 'cf_clearance', value: 'c1', domain: '.example.com', path: '/', secure: true, expirationDate: Date.now() / 1000 + 3600 },
        { name: 'other', value: 'x', domain: '.evil.example', path: '/' },
      ],
      storage: { origin: 'https://shop.example.com', items: { token: 'jwt', n: 5 } },
    });
    assert.deepEqual(await res.json(), { ok: true, cookies: 2, storage: 1 }, 'other sites\' cookies and non-text items are dropped');
    res = await post('/api/web/mode', { mode: 'embedded' });
    assert.equal(res.status, 200, await res.clone().text());
    const { login } = starts.at(-1);
    assert.deepEqual(login.cookies.map((c) => c.name), ['sid', 'cf_clearance']);
    assert.deepEqual(login.storage, { origin: 'https://shop.example.com', items: { token: 'jwt' } });
    assert.equal(qa.state.pendingLogin, null, 'used once');

    // Storage of another site is refused.
    await post('/api/web/mode', { mode: 'extension' });
    res = await ext('login', { cookies: [], storage: { origin: 'https://evil.example', items: { a: 'b' } } });
    assert.equal((await res.json()).storage, 0);
    res = await post('/api/web/mode', { mode: 'embedded' });
    assert.equal(starts.at(-1).login.storage, null);
  } finally {
    await qa.shutdown();
    qa.server.close();
  }
});

test('server: Download extension gives the extension folder as a zip', async () => {
  const { default: JSZip } = await import('jszip');
  const qa = createQaServer({ sessionsRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'qa-extzip-')) });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${qa.server.address().port}/api/extension.zip`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    assert.match(res.headers.get('content-disposition'), /datalayer-qa-extension\.zip/);
    const zip = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
    const own = fs.readdirSync(new URL('../extension/', import.meta.url)).filter((n) => !n.startsWith('.')).map((n) => `datalayer-qa-extension/${n}`).sort();
    assert.deepEqual(names, own, 'every file of the extension folder, inside one folder');
    const manifest = JSON.parse(await zip.file('datalayer-qa-extension/manifest.json').async('string'));
    assert.equal(manifest.manifest_version, 3);
  } finally {
    await qa.shutdown();
    qa.server.close();
  }
});
