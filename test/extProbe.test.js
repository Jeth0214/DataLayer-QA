// "My Chrome (extension)" right after a first install: the extension's bridge.js reaches only pages (and frames) loaded
// from then on, so the open tool page finds it through a hidden probe frame (web/ext-probe.html), which then carries
// the messages. Real Google Chrome; a stand-in bridge is "installed" after the page is open. Skipped without Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createQaServer } from '../src/server.js';
import { findChrome } from '../src/webBrowser.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const appJs = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');

test('extension: bridge runs in frames too, and the tool asks for this version', () => {
  const bridge = manifest.content_scripts.find((c) => c.js.includes('bridge.js'));
  assert.equal(bridge.all_frames, true, 'the probe frame needs the bridge');
  assert.equal(appJs.match(/const EXT_VERSION = '([^']+)'/)?.[1], manifest.version);
});

// What bridge.js does, without chrome.runtime: hello on load and on ping, a reply to anything else.
const FAKE_BRIDGE = `document.addEventListener("DOMContentLoaded", () => { // document_end, like the manifest says
  if (!document.querySelector('meta[name="datalayer-qa"]')) return;
  const say = (m) => window.postMessage({ source: 'qa-ext', ...m }, location.origin);
  say({ type: 'hello', version: '9.9.9' });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (e.source !== window || m?.source !== 'qa-tool') return;
    if (m.type === 'ping') say({ type: 'hello', version: '9.9.9' });
    else say({ type: 'reply', id: m.id, ok: true, echo: m.data });
  });
});`;

test('server: the probe frame carries messages between the tool page and a bridge added after it opened', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) { t.skip('Google Chrome is not installed'); return; }
  const qa = createQaServer({ sessionsRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'qa-probe-')) });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${qa.server.address().port}`;
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    const res = await fetch(`${base}/ext-probe.html`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<meta name="datalayer-qa"/);

    const page = await browser.newPage();
    // A tool-like page on the tool's origin (no bridge: the extension isn't installed yet).
    await page.route(`${base}/__host`, (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="datalayer-qa"><body><script>
      window.got = [];
      window.addEventListener('message', (e) => { if (e.data?.source === 'qa-ext') got.push({ fromFrame: e.source !== window, ...e.data }); });
      const f = document.createElement('iframe'); f.hidden = true; f.src = '/ext-probe.html'; document.body.append(f);
      window.probe = f;
    </script>` }));
    await page.goto(`${base}/__host`);
    await page.waitForFunction(() => window.probe.contentDocument?.readyState === 'complete');
    assert.deepEqual(await page.evaluate(() => window.got), [], 'nothing answers before the install');

    // "Installed": new documents get the bridge, the open page doesn't. Reloading the probe frame finds it.
    await page.context().addInitScript(FAKE_BRIDGE);
    await page.evaluate(() => window.probe.contentWindow.location.reload());
    await page.waitForFunction(() => window.got.some((m) => m.type === 'hello'));
    const hello = (await page.evaluate(() => window.got)).find((m) => m.type === 'hello');
    assert.equal(hello.fromFrame, true);
    assert.equal(hello.version, '9.9.9');

    // A request through the frame comes back with its answer.
    await page.evaluate(() => window.probe.contentWindow.postMessage({ source: 'qa-tool', type: 'start', id: 7, data: { url: 'https://example.com/' } }, location.origin));
    await page.waitForFunction(() => window.got.some((m) => m.type === 'reply'));
    const reply = (await page.evaluate(() => window.got)).find((m) => m.type === 'reply');
    assert.deepEqual({ id: reply.id, ok: reply.ok, echo: reply.echo, fromFrame: reply.fromFrame }, { id: 7, ok: true, echo: { url: 'https://example.com/' }, fromFrame: true });
  } finally {
    await browser.close();
    await qa.shutdown();
    qa.server.close();
  }
});
