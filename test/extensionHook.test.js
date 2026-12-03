// Real Google Chrome: extension/pageHook.js with the extension's transport ('event'), as hook-start.js runs it.
// Each push, the page address and the dataLayer check come out as '__qa_push' events on document, which the
// extension's relay.js passes on. Skipped when Chrome isn't installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { findChrome } from '../src/webBrowser.js';

const HOOK = fs.readFileSync(new URL('../extension/pageHook.js', import.meta.url), 'utf8');
const START = fs.readFileSync(new URL('../extension/hook-start.js', import.meta.url), 'utf8');

const PAGE = `<!doctype html><title>Contact</title><script>
window.dataLayer = window.dataLayer || [];
dataLayer.push({ event: 'early' });
window.google_tag_manager = { 'GTM-ABC123': {}, dataLayer: {} };
// Google's Ads tag re-installing its push (looped forever with the old hook; see webBrowser.test.js).
(function () {
  var orig;
  var mine = function () { return orig.apply(dataLayer, arguments); };
  function install() { if (dataLayer.push !== mine) { orig = dataLayer.push; dataLayer.push = mine; } }
  install(); install();
})();
dataLayer.push({ event: 'after_reinstall' });
</script><body><button onclick="dataLayer.push({ event: 'form_submit', form: 'contact' })">Send</button>
<button id="spa" onclick="history.pushState({}, '', '/thanks'); document.title = 'Thanks'">Next</button>`;

test('extension hook: pushes, page address and dataLayer check reach the extension as events', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) { t.skip('Google Chrome is not installed'); return; }
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // What relay.js would see: every '__qa_push' event's detail, kept on the page for the test to read.
    await page.addInitScript(() => {
      window.__got = [];
      document.addEventListener('__qa_push', (e) => window.__got.push(JSON.parse(e.detail)));
    });
    await page.addInitScript({ content: `${HOOK}\n${START}` });
    await page.goto(`http://127.0.0.1:${server.address().port}/contact`);
    await page.click('text=Send');
    await page.waitForFunction(() => window.__got.some((m) => m.kind === 'inspect'), null, { timeout: 5000 });
    let got = await page.evaluate(() => window.__got);

    const pushes = got.filter((m) => m.kind === 'push').map((m) => m.payload);
    assert.deepEqual(errors, [], 'the hook breaks nothing on the page');
    assert.deepEqual(pushes.map((p) => p.entry.event), ['early', 'after_reinstall', 'form_submit']);
    assert.deepEqual(await page.evaluate(() => window.dataLayer.map((e) => e.event)), ['early', 'after_reinstall', 'form_submit']);
    const fs2 = pushes[2];
    assert.equal(fs2.entry.form, 'contact');
    assert.equal(fs2.url.endsWith('/contact'), true);
    assert.equal(fs2.top, true);
    assert.equal(fs2.layer, 'dataLayer');
    const nav = got.find((m) => m.kind === 'nav');
    assert.equal(nav.title, 'Contact');
    const inspect = got.find((m) => m.kind === 'inspect');
    assert.equal(inspect.found, true);
    assert.deepEqual(inspect.containers, ['GTM-ABC123']);
    assert.equal(await page.evaluate(() => typeof window.__qaPush), 'undefined', 'no Playwright binding is needed');

    // A single-page site changing address: the new address is reported too.
    await page.click('#spa');
    await page.waitForFunction(() => window.__got.some((m) => m.kind === 'nav' && m.url.endsWith('/thanks')), null, { timeout: 5000 });
    got = await page.evaluate(() => window.__got);
    assert.equal(got.filter((m) => m.kind === 'nav').at(-1).title, 'Thanks');
  } finally {
    await browser.close();
    server.close();
  }
});
