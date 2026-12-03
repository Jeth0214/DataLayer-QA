import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

/**
 * Website source: a Chrome the tool drives (the installed Google Chrome through playwright-core).
 * Every window.dataLayer push is sent to onPush; Chrome runs without a window and its screen is streamed (onFrame)
 * and the tester's mouse and keyboard come back through mouse() / key() / text().
 */

/** The panel's page size: a desktop screen. */
const DESKTOP = { viewport: { width: 1366, height: 820 }, deviceScaleFactor: 1 };

/**
 * The dataLayer hook (extension/pageHook.js, shared with the Chrome extension): every window.dataLayer push is
 * cloned and sent to window.__qaPush, the binding below.
 */
const PAGE_HOOK = fs.readFileSync(new URL('../extension/pageHook.js', import.meta.url), 'utf8');
const pageHookScript = (names) => `${PAGE_HOOK}\n__qaPageHook(${JSON.stringify(names)}, 'binding');`;

/**
 * Panel only: Chrome without a window never draws a <select>'s option list (it is a separate popup, not part of the
 * streamed screen), so a click on a dropdown would show nothing. This runs in every page and frame: a left click
 * on a single-choice <select> is kept from opening Chrome's popup, and its options go to the tool (__qaSelect),
 * which shows them in the panel. The pick comes back through __qaPickSelect(index): set on the element, then the
 * input and change events the site's form code listens for.
 */
function selectHook() {
  if (window.__qaSelectHook) return;
  Object.defineProperty(window, '__qaSelectHook', { value: true });
  let open = null;
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    // composedPath: also a <select> inside a web component's shadow DOM.
    const el = e.composedPath().find((n) => n instanceof HTMLSelectElement);
    if (!el || el.multiple || el.size > 1 || el.disabled) return;
    e.preventDefault();
    el.focus();
    open = el;
    const options = Array.from(el.options, (o) => ({
      label: o.label || o.text,
      disabled: o.disabled || !!(o.parentElement instanceof HTMLOptGroupElement && o.parentElement.disabled),
      group: o.parentElement instanceof HTMLOptGroupElement ? o.parentElement.label : null,
    }));
    if (typeof window.__qaSelect === 'function') Promise.resolve(window.__qaSelect({ options, selectedIndex: el.selectedIndex })).catch(() => {});
  }, true);
  Object.defineProperty(window, '__qaPickSelect', {
    value: (index) => {
      const el = open;
      open = null;
      if (!el || !el.isConnected || index == null) return false;
      const opt = el.options[index];
      if (!opt || opt.disabled) return false;
      if (el.selectedIndex !== index) {
        el.selectedIndex = index;
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    },
  });
}

/**
 * The panel runs Chrome without a window, which names itself "HeadlessChrome" in its user agent. Many sites
 * leave out their analytics (GTM, dataLayer) for that name, so there would be nothing to check. The panel uses
 * the name the same Chrome gives with a window instead (found on the first start, then remembered).
 */
let windowedUserAgent = null;

/**
 * Where Google Chrome is installed: the --chrome path if given, else the usual install places. null when none
 * is found (Playwright may still find it, so this is for the setup checklist, not a hard stop).
 */
export function findChrome(chromePath, { exists = fs.existsSync, env = process.env, platform = process.platform } = {}) {
  if (chromePath) return exists(chromePath) ? chromePath : null;
  const win = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.ProgramW6432, env.LOCALAPPDATA]
    .filter(Boolean).map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  const candidates = platform === 'win32' ? win
    : platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
  return candidates.find((c) => exists(c)) ?? null;
}

/** Where Chrome is, for the error message. */
const CHROME_HELP = 'Google Chrome was not found. Install Chrome, or start the tool with --chrome "<path to chrome.exe>".';

const SAME_SITE = { no_restriction: 'None', lax: 'Lax', strict: 'Strict' };

/**
 * A cookie as the extension reads it from the tester's Chrome (chrome.cookies.Cookie) → Playwright's addCookies form,
 * or null when it can't be used. A host-only cookie is set through a url, so it stays host-only.
 */
export function toPlaywrightCookie(c, now = Date.now() / 1000) {
  if (!c || typeof c.name !== 'string' || typeof c.value !== 'string' || typeof c.domain !== 'string') return null;
  const host = c.domain.replace(/^\./, '').toLowerCase();
  if (!host || !(/^[a-z0-9.-]+$/.test(host) || /^\[[0-9a-f:.]+\]$/.test(host))) return null;
  const expires = !c.session && Number.isFinite(c.expirationDate) ? c.expirationDate : null;
  if (expires != null && expires <= now) return null; // already expired
  const p = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
  const out = { name: c.name, value: c.value, httpOnly: !!c.httpOnly, secure: !!c.secure };
  const sameSite = SAME_SITE[c.sameSite];
  if (sameSite && !(sameSite === 'None' && !c.secure)) out.sameSite = sameSite;
  if (expires != null) out.expires = expires;
  // Chrome takes the cookie's path from the url's folder: /app/ → /app, / → /.
  if (c.hostOnly) out.url = `${c.secure ? 'https' : 'http'}://${host}${p.endsWith('/') ? p : `${p}/`}`;
  else Object.assign(out, { domain: `.${host}`, path: p });
  return out;
}

/** Address of the empty page used to write the site's saved storage before the site itself opens (never fetched). */
const LOGIN_PAGE = '/__datalayer-qa-login__';

/**
 * The tester's sign-in from their own Chrome (Use My Chrome → back to the panel): its cookies, and the site's
 * localStorage (where many web apps keep their sign-in). Returns how many of each were taken.
 */
async function applyLogin(context, page, login) {
  const cookies = (Array.isArray(login?.cookies) ? login.cookies : []).map((c) => toPlaywrightCookie(c)).filter(Boolean);
  let added = 0;
  try {
    await context.addCookies(cookies);
    added = cookies.length;
  } catch {
    for (const c of cookies) { try { await context.addCookies([c]); added++; } catch { /* Chrome refused this one */ } }
  }
  let stored = 0;
  const s = login?.storage;
  const items = s?.items && typeof s.items === 'object' ? Object.entries(s.items).filter(([, v]) => typeof v === 'string') : [];
  if (typeof s?.origin === 'string' && /^https?:\/\/[^/]+$/.test(s.origin) && items.length) {
    // localStorage can only be written from a page of the site: an empty one, answered here, not by the site.
    const blank = `${s.origin}${LOGIN_PAGE}`;
    await page.route(blank, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title></title>' }));
    try {
      await page.goto(blank, { waitUntil: 'domcontentloaded', timeout: 15000 });
      stored = await page.evaluate((list) => {
        let n = 0;
        for (const [k, v] of list) { try { localStorage.setItem(k, v); n++; } catch { /* storage full */ } }
        return n;
      }, items);
    } catch { /* the site's own page came instead and failed: the cookies still apply */ } finally {
      await page.unroute(blank).catch(() => {});
    }
  }
  return { cookies: added, storage: stored };
}

/**
 * Starts Chrome on `url`. opts:
 *   profileDir: Chrome profile folder (cookies and logins survive restarts and resuming the session)
 *   login: { cookies: [chrome.cookies.Cookie], storage: { origin, items } } from the tester's Chrome, set before the
 *     site opens (the result is on the returned object's `login`: how many cookies and storage items were taken)
 *   names: dataLayer variable names to hook (default ['dataLayer'])
 *   onPush({ entry, layer, url, title, ts, top }), onFrame(jpegBuffer, { width, height }), onNav({ url, title, canGoBack, canGoForward }), onClose()
 *   onSelect({ options: [{ label, disabled, group }], selectedIndex }): a dropdown on the page was clicked
 */
export async function startBrowser({ url, profileDir, chromePath, names = ['dataLayer'], login = null, onPush, onFrame, onNav, onClose, onSelect, launcher = chromium } = {}) {
  let context;
  try {
    context = await launcher.launchPersistentContext(profileDir, {
      ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
      headless: true, // the screen is streamed to the tool's panel
      // Keep Chrome's security sandbox on (Playwright turns it off by default, which also shows an
      // "unsupported command-line flag: --no-sandbox" warning): these are real sites.
      chromiumSandbox: true,
      ...DESKTOP,
      // The user agent of the same Chrome with a window (see windowedUserAgent).
      ...(windowedUserAgent ? { userAgent: windowedUserAgent } : {}),
      // The page cache goes to the temp folder, so the session folder keeps only cookies and logins.
      // AutomationControlled off: navigator.webdriver is false (some captchas score on it).
      args: [`--disk-cache-dir=${path.join(os.tmpdir(), 'datalayer-qa-chrome-cache')}`, '--disable-blink-features=AutomationControlled'],
      ignoreDefaultArgs: ['--enable-automation'],
    });
  } catch (e) {
    if (/executable doesn't exist|not found|ENOENT|chrome.*(is not|isn't) installed|Chromium distribution 'chrome'/i.test(e.message)) throw new Error(CHROME_HELP);
    if (/user data directory is already in use|ProcessSingleton|SingletonLock/i.test(e.message)) throw new Error('The browser for this session is still closing. Try again in a moment.');
    // Playwright appends its whole launch log; the first line says what went wrong.
    throw new Error(`Could not start Chrome: ${String(e.message).split(/\r?\n/)[0].replace(/^browserType\.\w+:\s*/, '')}`);
  }

  // First start in the panel: learn Chrome's own user agent; if it says HeadlessChrome, start again with the
  // windowed name (before any page of the site loads, so every request and script sees the same name).
  if (!windowedUserAgent) {
    let ua = '';
    try {
      const probe = context.pages()[0] ?? await context.newPage();
      const s = await context.newCDPSession(probe);
      ua = (await s.send('Browser.getVersion')).userAgent ?? '';
      await s.detach().catch(() => {});
    } catch { /* keep Chrome as it is */ }
    if (/HeadlessChrome/.test(ua)) {
      windowedUserAgent = ua.replace(/HeadlessChrome/g, 'Chrome');
      await context.close().catch(() => {});
      return startBrowser({ url, profileDir, chromePath, names, login, onPush, onFrame, onNav, onClose, onSelect, launcher });
    }
    windowedUserAgent = ua || null;
  }

  let page = null;
  let cdp = null;
  let closed = false;
  let lastFrame = null;
  const size = () => page?.viewportSize() ?? { width: 1366, height: 820 };

  await context.exposeBinding('__qaPush', (_source, payload) => { try { onPush?.(payload); } catch { /* reported by the server */ } });
  await context.addInitScript({ content: pageHookScript(names) });
  let selectFrame = null; // the frame whose dropdown is open in the panel
  await context.exposeBinding('__qaSelect', (source, info) => { selectFrame = source.frame; try { onSelect?.(info); } catch { /* reported by the server */ } });
  await context.addInitScript(selectHook);

  // Chrome's screencast sends a frame only when the page repaints, and sometimes none after a (re)start.
  // Shortly after each navigation, if no frame came, one is taken directly, so the panel never stays empty.
  let lastFrameAt = 0;
  let ensureTimer = null;
  const ensureFrame = (delay = 800) => {
    clearTimeout(ensureTimer);
    const since = Date.now();
    ensureTimer = setTimeout(async () => {
      if (closed || !page || lastFrameAt >= since) return;
      try {
        const jpeg = await page.screenshot({ type: 'jpeg', quality: 70, scale: 'css', timeout: 5000 });
        if (lastFrameAt >= since) return;
        const s = size();
        lastFrameAt = Date.now();
        lastFrame = { jpeg, width: s.width, height: s.height };
        onFrame?.(jpeg, lastFrame);
      } catch { /* navigating again or closing */ }
    }, delay);
  };

  const nav = async () => {
    if (!page || closed) return;
    ensureFrame();
    let canGoBack = false;
    let canGoForward = false;
    try {
      const h = await cdp?.send('Page.getNavigationHistory');
      // The blank tab Chrome starts on (or the empty page the sign-in was written from) is not somewhere to go back to.
      const prev = h?.entries[h.currentIndex - 1]?.url ?? '';
      if (h) { canGoBack = h.currentIndex > 0 && prev !== 'about:blank' && !prev.includes(LOGIN_PAGE); canGoForward = h.currentIndex < h.entries.length - 1; }
    } catch { /* page closing */ }
    let title = '';
    try { title = await page.title(); } catch { /* navigating */ }
    onNav?.({ url: page.url(), title, canGoBack, canGoForward });
  };

  async function use(p) {
    if (page === p) return;
    if (cdp) { try { await cdp.send('Page.stopScreencast'); await cdp.detach(); } catch { /* old page gone */ } }
    page = p;
    cdp = await context.newCDPSession(p);
    p.on('framenavigated', (f) => { if (f === p.mainFrame()) nav(); });
    p.on('load', nav);
    p.on('domcontentloaded', nav);
    p.on('close', () => {
      if (page !== p) return;
      const rest = context.pages().filter((x) => !x.isClosed());
      if (rest.length) use(rest.at(-1)).then(nav, () => {});
    });
    cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      lastFrameAt = Date.now();
      lastFrame = { jpeg: Buffer.from(data, 'base64'), width: metadata.deviceWidth, height: metadata.deviceHeight };
      onFrame?.(lastFrame.jpeg, lastFrame);
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1600, maxHeight: 2000, everyNthFrame: 1 });
    await nav();
  }

  // A link that opens a new tab or popup: follow it, like the tester would.
  context.on('page', (p) => { use(p).catch(() => {}); });
  let closing = false; // close() called: not the tester closing the window
  context.on('close', () => { closed = true; if (!closing) onClose?.(); });

  await use(context.pages()[0] ?? await context.newPage());
  // A persistent context has no Browser object: ask Chrome itself ("Chrome/131.0.6778.86" or "HeadlessChrome/…").
  let version = null;
  try { version = (await cdp.send('Browser.getVersion')).product.replace(/^Headless/, '').replace('/', ' '); } catch { /* older Chrome */ }
  const loginResult = login ? await applyLogin(context, page, login) : null;
  if (url) await page.goto(url, { waitUntil: 'commit', timeout: 60000 }).catch((e) => { throw new Error(`Could not open ${url}: ${e.message.split('\n')[0]}`); });

  const run = async (fn) => { if (closed || !page) throw new Error('The browser is closed. Press Start capture again.'); return fn(page); };
  const point = (x, y) => { const s = size(); return [Math.max(0, Math.min(1, Number(x) || 0)) * s.width, Math.max(0, Math.min(1, Number(y) || 0)) * s.height]; };

  return {
    version,
    login: loginResult,
    get lastFrame() { return lastFrame; },
    get url() { return page?.url() ?? null; },
    get closed() { return closed; },
    nav,
    goto: (to) => run((p) => p.goto(to, { waitUntil: 'commit', timeout: 60000 })),
    back: () => run((p) => p.goBack({ waitUntil: 'commit' })),
    forward: () => run((p) => p.goForward({ waitUntil: 'commit' })),
    reload: () => run((p) => p.reload({ waitUntil: 'commit' })),
    /** A first-time visitor: cookies and the site's storage cleared, then the page reloaded. */
    newVisitor: () => run(async (p) => {
      await context.clearCookies();
      try {
        const origin = new URL(p.url()).origin;
        if (origin && origin !== 'null') await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
      } catch { /* about:blank */ }
      await p.reload({ waitUntil: 'commit' });
    }),
    screenshot: ({ fullPage = false } = {}) => run((p) => p.screenshot({ type: 'png', fullPage, timeout: 20000 })),
    /** Mouse from the tool's panel: x / y are 0–1 of the page's width / height. */
    mouse: ({ type, x, y, button = 'left', clickCount = 1 }) => run(async (p) => {
      const [px, py] = point(x, y);
      const b = ['left', 'middle', 'right'].includes(button) ? button : 'left';
      if (type === 'move') return p.mouse.move(px, py);
      await p.mouse.move(px, py);
      if (type === 'down') return p.mouse.down({ button: b, clickCount });
      if (type === 'up') return p.mouse.up({ button: b, clickCount });
      return undefined;
    }),
    wheel: ({ x, y, dx = 0, dy = 0 }) => run(async (p) => {
      const [px, py] = point(x, y);
      await p.mouse.move(px, py);
      await p.mouse.wheel(Number(dx) || 0, Number(dy) || 0);
    }),
    /** A key from the panel: key = KeyboardEvent.key. Plain characters are typed, others pressed down / up. */
    key: ({ type, key, ctrl = false, meta = false, alt = false }) => run(async (p) => {
      if (!key || key === 'Unidentified' || key === 'Dead' || key === 'Process') return;
      const printable = key.length === 1 && !ctrl && !meta && !alt;
      if (printable) { if (type === 'down') await p.keyboard.type(key); return; }
      if (type === 'down') await p.keyboard.down(key);
      else await p.keyboard.up(key);
    }),
    text: (s) => run((p) => p.keyboard.insertText(String(s ?? ''))),
    /** The tester's choice in the panel's dropdown list (index of the option, or null when closed without one). */
    pickSelect: (index) => run(async () => {
      const frame = selectFrame;
      selectFrame = null;
      if (!frame || frame.isDetached()) return false;
      return frame.evaluate((i) => (typeof window.__qaPickSelect === 'function' ? window.__qaPickSelect(i) : false), Number.isInteger(index) ? index : null);
    }),
    /** The page's analytics set-up: is there a dataLayer, and which GTM / Google tag containers run on it. */
    inspect: () => run((p) => p.evaluate((name) => {
      const layer = window[name];
      const gtm = window.google_tag_manager;
      const containers = gtm && typeof gtm === 'object' ? Object.keys(gtm).filter((k) => /^(GTM|G|AW|DC)-[A-Z0-9]+$/i.test(k)) : [];
      return { found: Array.isArray(layer), length: Array.isArray(layer) ? layer.length : 0, containers };
    }, names[0] ?? 'dataLayer')),
    async close() {
      if (closed) return;
      closing = true;
      closed = true;
      clearTimeout(ensureTimer);
      await context.close().catch(() => {});
    },
  };
}
