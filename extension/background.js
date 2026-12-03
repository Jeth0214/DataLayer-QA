// DataLayer QA Capture: the background worker.
// - The tool's page (through bridge.js) starts and stops capture of one site, and asks for screenshots.
// - On start, the dataLayer hook is registered for that site only (its host and subdomains), and the site opens in
//   a new tab. Every tab on the site is captured from then on, until Stop.
// - Pushes, page addresses and dataLayer checks from the site (through relay.js) go to the tool, in order.
// Nothing goes anywhere but the tool on this computer (localhost).

const SCRIPT_IDS = ['qa-hook', 'qa-relay'];

const getCfg = async () => (await chrome.storage.session.get('cfg')).cfg ?? null;
const setCfg = (cfg) => (cfg ? chrome.storage.session.set({ cfg }) : chrome.storage.session.remove('cfg'));

/** Match patterns for the site: tank.sa → tank.sa and *.tank.sa (www. is dropped first). An IP or localhost: itself. */
function patternsFor(host) {
  if (/^[\d.]+$/.test(host) || host.startsWith('[') || !host.includes('.')) return [`*://${host}/*`];
  const base = host.replace(/^www\./, '');
  return [`*://${base}/*`, `*://*.${base}/*`];
}
const onSite = (cfg, url) => {
  try {
    const h = new URL(url).hostname;
    const base = cfg.host.replace(/^www\./, '');
    return h === cfg.host || h === base || h.endsWith(`.${base}`);
  } catch { return false; }
};

async function unregister() {
  const have = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS }).catch(() => []);
  if (have.length) await chrome.scripting.unregisterContentScripts({ ids: have.map((s) => s.id) });
}

async function start({ url, server }) {
  let site;
  let tool;
  try { site = new URL(url); } catch { throw new Error(`"${url}" is not a website address.`); }
  try { tool = new URL(server); } catch { throw new Error('Unknown tool address.'); }
  if (!/^https?:$/.test(site.protocol)) throw new Error('Only http and https websites can be captured.');
  if (tool.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(tool.hostname)) throw new Error('The DataLayer QA tool must run on this computer (localhost).');
  await unregister();
  const matches = patternsFor(site.hostname);
  await chrome.scripting.registerContentScripts([
    { id: 'qa-hook', js: ['pageHook.js', 'hook-start.js'], matches, runAt: 'document_start', allFrames: true, world: 'MAIN', persistAcrossSessions: false },
    { id: 'qa-relay', js: ['relay.js'], matches, runAt: 'document_start', allFrames: true, persistAcrossSessions: false },
  ]);
  await setCfg({ server: tool.origin, host: site.hostname, url: site.href, lastTab: null, badged: [] });
  await chrome.action.setTitle({ title: `DataLayer QA: capturing ${site.hostname}` });
  const tab = await chrome.tabs.create({ url: site.href, active: true });
  return { ok: true, tabId: tab.id };
}

async function stop() {
  const cfg = await getCfg();
  await unregister();
  await setCfg(null);
  for (const tabId of cfg?.badged ?? []) chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  await chrome.action.setTitle({ title: 'DataLayer QA: not capturing' });
  return { ok: true };
}

/** The site again in a new tab (the tester closed it). */
async function openSite() {
  const cfg = await getCfg();
  if (!cfg) throw new Error('Capture is not running in the extension. Press Open site in the tool.');
  await chrome.tabs.create({ url: cfg.url, active: true });
  return { ok: true };
}

// ---------- sending to the tool, one request at a time so pushes arrive in order ----------
let chain = Promise.resolve();
const queue = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

async function postJson(cfg, route, body) {
  const res = await fetch(`${cfg.server}/api/ext/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The tool answered ${res.status}`);
  return data;
}

/**
 * The visible part of the tab, sent to the tool for fire `id` (or, with `event`, for an event that never fired).
 * The tab must be the one showing in its window.
 */
async function shoot(cfg, tabId, id, kind, event = null, mode = null) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) throw new Error('The site tab is not showing.');
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  const png = await (await fetch(dataUrl)).blob();
  const target = event ? { 'x-event': encodeURIComponent(event) } : { 'x-occ-id': String(id) };
  // mode: how the report shows a manual screenshot ('screen' alone, or 'code' with the event data beside it).
  const layout = mode === 'screen' || mode === 'code' ? { 'x-shot-mode': mode } : {};
  const res = await fetch(`${cfg.server}/api/ext/shot`, { method: 'POST', headers: { 'content-type': 'image/png', ...target, ...layout, 'x-shot-kind': kind }, body: png });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `The tool answered ${res.status}`);
}

async function fromPage(msg, sender) {
  const cfg = await getCfg();
  const tab = sender.tab;
  if (!cfg || !tab || !onSite(cfg, sender.url || tab.url || '')) return; // stopped, or another site
  if (!cfg.badged.includes(tab.id)) {
    cfg.badged.push(tab.id);
    chrome.action.setBadgeText({ tabId: tab.id, text: 'REC' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#c0392b' }).catch(() => {});
  }
  if (cfg.lastTab?.tabId !== tab.id) cfg.lastTab = { tabId: tab.id, windowId: tab.windowId };
  await setCfg(cfg);
  if (msg.kind === 'push') {
    const r = await postJson(cfg, 'push', msg.payload);
    // A sheet event: its screenshot, like the tool's own Chrome takes one.
    if (r?.shot != null) await shoot(cfg, tab.id, r.shot, 'auto').catch(() => {});
  } else if (msg.kind === 'nav') {
    await postJson(cfg, 'nav', { url: msg.url, title: msg.title });
  } else if (msg.kind === 'inspect') {
    await postJson(cfg, 'nav', { url: msg.url, layer: { found: !!msg.found, length: msg.length ?? 0, containers: msg.containers ?? [] } });
  }
}

/** "Take screenshot" in the tool: the site tab is shown for a moment, captured, then the tool's tab comes back. */
async function manualShot({ id, event, mode }, sender) {
  const cfg = await getCfg();
  if (!cfg) throw new Error('Capture is not running in the extension. Press Open site in the tool.');
  const target = cfg.lastTab;
  if (!target) throw new Error('No tab of the site has sent anything yet. Open the site first.');
  let site;
  try { site = await chrome.tabs.get(target.tabId); } catch { throw new Error('The site tab was closed. Open the site again.'); }
  const back = sender.tab;
  if (!site.active) {
    await chrome.tabs.update(site.id, { active: true });
    await chrome.windows.update(site.windowId, { focused: true });
    await new Promise((r) => setTimeout(r, 400)); // let the tab paint
  }
  try {
    await shoot(cfg, site.id, Number(id), 'manual', event ? String(event) : null, mode ?? null);
  } finally {
    if (back && back.id !== site.id && back.windowId === site.windowId) chrome.tabs.update(back.id, { active: true }).catch(() => {});
  }
  return { ok: true };
}

/**
 * "Switch to Inside the tool": the site's sign-in in this Chrome goes to the tool, so the tool's own Chrome is signed
 * in too. Only the site being captured: cookies its pages receive (and its subdomains' cookies), and the
 * localStorage of the site tab. Sent to the tool on this computer only.
 */
async function login() {
  const cfg = await getCfg();
  if (!cfg) throw new Error('Capture is not running in the extension.');
  let tab = null;
  if (cfg.lastTab) tab = await chrome.tabs.get(cfg.lastTab.tabId).catch(() => null);
  if (tab && !onSite(cfg, tab.url || '')) tab = null;
  const base = cfg.host.replace(/^www\./, '');
  const cookies = new Map();
  const add = (list) => { for (const c of list) cookies.set(`${c.name}\n${c.domain}\n${c.path}`, c); };
  add(await chrome.cookies.getAll({ url: tab?.url || cfg.url }));
  add(await chrome.cookies.getAll({ domain: base }));
  let storage = null;
  if (tab) {
    try {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const items = {};
          for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); items[k] = localStorage.getItem(k); }
          return { origin: location.origin, items };
        },
      });
      storage = r?.result ?? null;
    } catch { /* the tab is loading or shows an error page: cookies only */ }
  }
  const r = await postJson(cfg, 'login', { cookies: [...cookies.values()], storage });
  return { ok: true, cookies: r.cookies ?? 0, storage: r.storage ?? 0 };
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  // One page message at a time, in the order they came, so the tool gets the pushes in order.
  if (m?.type === 'page') { queue(() => fromPage(m.msg, sender)); return false; }
  const run = {
    'tool:start': () => start(m.data),
    'tool:stop': () => stop(),
    'tool:open': () => openSite(),
    'tool:shot': () => manualShot(m.data, sender),
    'tool:login': () => login(),
  }[m?.type];
  if (!run) return false;
  // Only the tool's page (bridge.js on localhost) may start, stop or screenshot.
  if (!sender.tab || !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(sender.url || '')) { reply({ ok: false, error: 'Not allowed.' }); return false; }
  run().then(reply, (e) => reply({ ok: false, error: e?.message || String(e) }));
  return true; // answers later
});

// Chrome restarted: the session storage is empty, so no site is captured until the tool starts it again.
chrome.runtime.onStartup.addListener(() => { unregister().catch(() => {}); });

// Installed, updated or reloaded: the tool's page may already be open, and Chrome only adds bridge.js to pages
// loaded from now on. Add it to the open ones, so the tool sees the extension at once, with no reload.
// This doesn't always reach the tool's app window on a first install. The tool's page then finds the extension
// through its probe frame (web/ext-probe.html), which gets bridge.js as it loads. Failures show in this console.
chrome.runtime.onInstalled.addListener(async () => {
  const tabs = await chrome.tabs.query({ url: ['http://localhost/*', 'http://127.0.0.1/*'] })
    .catch((e) => { console.warn('DataLayer QA: could not list the open tool pages:', e); return []; });
  if (!tabs.length) console.warn('DataLayer QA: no open tool page found to add the bridge to.');
  for (const tab of tabs) {
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['bridge.js'] }) // a page that isn't the tool ignores it
      .catch((e) => console.warn(`DataLayer QA: could not add the bridge to ${tab.url}:`, e));
  }
});
