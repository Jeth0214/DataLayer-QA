// On the DataLayer QA tool's own page (http://localhost:<port>): lets the page talk to this extension.
// The page posts { source: 'qa-tool', id, type, data }; the answer comes back as { source: 'qa-ext', id, ...answer }.
// Unprompted, the extension says hello (with its version) so the page knows it is installed.
// Chrome adds this file to tool pages as they load; after an install or reload the extension also adds it to tool
// pages that are already open (background.js), so the page sees the extension without being reloaded. It also runs
// in the tool's hidden probe frame (web/ext-probe.html), which relays for the page when that injection didn't reach it.
(() => {
  if (!document.querySelector('meta[name="datalayer-qa"]')) return; // some other local page
  if (globalThis.__qaBridgeLive?.()) return; // a working copy is already on this page: every action must go once
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  globalThis.__qaBridgeLive = alive;

  const version = chrome.runtime.getManifest().version;
  const say = (msg) => window.postMessage({ source: 'qa-ext', ...msg }, location.origin);
  say({ type: 'hello', version });

  function onMessage(e) {
    if (e.source !== window || e.origin !== location.origin) return;
    const m = e.data;
    if (!m || m.source !== 'qa-tool' || typeof m.type !== 'string') return;
    // The extension was reloaded or removed since this copy was added: step aside quietly, so the copy added by the
    // new extension answers (none: the page says the extension did not answer).
    if (!alive()) { window.removeEventListener('message', onMessage); return; }
    if (m.type === 'ping') { say({ type: 'hello', version }); return; }
    const reply = (answer) => say({ type: 'reply', id: m.id, ...answer });
    try {
      chrome.runtime.sendMessage({ type: `tool:${m.type}`, data: m.data ?? {} })
        .then((answer) => reply(answer ?? { ok: false, error: 'No answer from the extension.' }))
        .catch((err) => reply({ ok: false, error: err?.message || String(err) }));
    } catch {
      window.removeEventListener('message', onMessage);
    }
  }
  window.addEventListener('message', onMessage);
})();
