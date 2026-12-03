// Real Google Chrome: the page hook reads dataLayer pushes the way sites and GTM make them.
// Skipped when Chrome isn't installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startBrowser, toPlaywrightCookie } from '../src/webBrowser.js';

const PAGE = `<!doctype html><title>Product page</title><script>
window.dataLayer = window.dataLayer || [];
dataLayer.push({ event: 'early', n: 1 });
function gtag(){ dataLayer.push(arguments); }
gtag('event', 'gtag_event', { value: 5, currency: 'SAR' });
// GTM keeps the push it finds and calls it from its own (this looped forever with the first hook), and its tags
// may push while it handles an event.
(function () {
  var saved = dataLayer.push;
  dataLayer.push = function (o) {
    var r = saved.apply(dataLayer, arguments);
    if (o && o.event === 'view_item') dataLayer.push({ event: 'tag_push' });
    return r;
  };
})();
dataLayer.push({ event: 'view_item', el: document.documentElement, ecommerce: { value: 12.5, items: [{ item_id: 'A1', price: '12.5' }] } });
// Google's Ads tag puts its push back when dataLayer.push is not its own (this looped forever when the hook
// returned a wrapper instead of the push the tag set: "Maximum call stack size exceeded" on greatwall.com.sa).
(function () {
  var orig;
  var mine = function () { return orig.apply(dataLayer, arguments); };
  function install() { if (dataLayer.push !== mine) { orig = dataLayer.push; dataLayer.push = mine; } }
  install(); install();
})();
dataLayer.push({ event: 'after_reinstall' });
window.dataLayer = [{ event: 'replaced' }];                                             // and some sites replace the array
dataLayer.push({ event: 'after_replace', ok: true });
</script><body style="margin:0"><button style="width:300px;height:200px" onclick="dataLayer.push({ event: 'clicked' })">Add</button>
<input id="q" style="display:block;width:300px" oninput="if (this.value === 'hi') dataLayer.push({ event: 'typed', q: this.value })">`;

test('webBrowser: real Chrome reads every dataLayer push and takes the panel\'s clicks and keys', async (t) => {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/p`;
  const pushes = [];
  let frames = 0;
  let b;
  try {
    b = await startBrowser({ url, profileDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qa-chrome-')), onPush: (p) => pushes.push(p), onFrame: () => frames++ });
  } catch (e) {
    server.close();
    if (/Google Chrome was not found/.test(e.message)) { t.skip('Google Chrome is not installed'); return; }
    throw e;
  }
  const waitFor = async (pred, ms = 5000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error(`timed out; pushes: ${JSON.stringify(pushes.map((p) => p.entry))}`); await new Promise((r) => setTimeout(r, 50)); }
  };
  try {
    await waitFor(() => pushes.length >= 7);
    const names = pushes.map((p) => p.entry.event ?? p.entry.__gtag?.[1]);
    assert.deepEqual(names, ['early', 'gtag_event', 'view_item', 'tag_push', 'after_reinstall', 'replaced', 'after_replace'], 'each push once, in order');
    const vi = pushes[2];
    assert.equal(vi.entry.ecommerce.value, 12.5, 'numbers stay numbers');
    assert.equal(vi.entry.ecommerce.items[0].price, '12.5', 'text stays text');
    assert.equal(vi.entry.el, '<html>', 'DOM elements are described, not cloned');
    assert.equal(vi.title, 'Product page');
    assert.equal(vi.top, true);

    // A click and typing in the panel reach the page (coordinates are 0–1 of the page).
    const vp = { width: 1366, height: 820 };
    await b.mouse({ type: 'down', x: 100 / vp.width, y: 100 / vp.height });
    await b.mouse({ type: 'up', x: 100 / vp.width, y: 100 / vp.height });
    await waitFor(() => pushes.some((p) => p.entry.event === 'clicked'));
    await b.mouse({ type: 'down', x: 50 / vp.width, y: 210 / vp.height });
    await b.mouse({ type: 'up', x: 50 / vp.width, y: 210 / vp.height });
    await b.key({ type: 'down', key: 'h' });
    await b.key({ type: 'down', key: 'i' });
    await waitFor(() => pushes.some((p) => p.entry.event === 'typed'));

    await waitFor(() => frames > 0); // the page is streamed (a frame is taken directly if the screencast sends none)
    const png = await b.screenshot({ fullPage: true });
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.match(b.version ?? '', /^Chrome \d+/);
  } finally {
    await b.close();
    server.close();
  }
});

test('webBrowser: a cookie from the tester\'s Chrome → Playwright', () => {
  const now = 1_000_000;
  assert.deepEqual(toPlaywrightCookie({ name: 'sid', value: 'a', domain: 'shop.example.com', path: '/app', hostOnly: true, secure: true, httpOnly: true, session: true, sameSite: 'strict' }, now),
    { name: 'sid', value: 'a', httpOnly: true, secure: true, sameSite: 'Strict', url: 'https://shop.example.com/app/' }, 'host-only: set through a url, path kept');
  assert.deepEqual(toPlaywrightCookie({ name: 'cf', value: 'b', domain: '.example.com', path: '/', secure: true, expirationDate: now + 60, sameSite: 'no_restriction' }, now),
    { name: 'cf', value: 'b', httpOnly: false, secure: true, sameSite: 'None', expires: now + 60, domain: '.example.com', path: '/' });
  assert.equal(toPlaywrightCookie({ name: 'old', value: 'c', domain: '.example.com', path: '/', expirationDate: now - 1 }, now), null, 'expired');
  assert.equal(toPlaywrightCookie({ name: 'x', value: 'y', domain: 'bad host/' }, now), null);
  assert.equal(toPlaywrightCookie({ name: 'n', value: 'v', domain: '.e.com', sameSite: 'no_restriction', secure: false }, now).sameSite, undefined, 'None needs Secure');
});

test('webBrowser: the sign-in from the tester\'s Chrome is in place before the site opens', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') seen.push({ path: req.url, cookie: req.headers.cookie ?? '' });
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Account</title><script>window.dataLayer=[{ event: "page", token: localStorage.getItem("token") }];</script>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pushes = [];
  let b;
  try {
    b = await startBrowser({
      url: `${origin}/account`,
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qa-chrome-')),
      login: {
        cookies: [{ name: 'sid', value: 'abc', domain: '127.0.0.1', path: '/', hostOnly: true, httpOnly: true, session: true }],
        storage: { origin, items: { token: 'jwt-1' } },
      },
      onPush: (p) => pushes.push(p),
    });
  } catch (e) {
    server.close();
    if (/Google Chrome was not found/.test(e.message)) { t.skip('Google Chrome is not installed'); return; }
    throw e;
  }
  try {
    const end = Date.now() + 5000;
    while (!pushes.length && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(b.login, { cookies: 1, storage: 1 });
    assert.deepEqual(seen.map((s) => s.path), ['/account'], 'the empty sign-in page never reaches the site');
    assert.match(seen[0].cookie, /sid=abc/, 'the cookie is sent with the first request');
    assert.equal(pushes[0]?.entry.token, 'jwt-1', 'localStorage is set before the page runs');
  } finally {
    await b.close();
    server.close();
  }
});
