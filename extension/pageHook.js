/**
 * The dataLayer hook, shared by both ways the tool captures a website:
 *   - the Chrome the tool runs (src/webBrowser.js adds this file as an init script, transport 'binding':
 *     each push goes to window.__qaPush, a Playwright binding);
 *   - the tester's own Chrome (this extension injects it with hook-start.js, transport 'event': each push is a
 *     '__qa_push' event on document, which relay.js passes on to the tool).
 *
 * Runs in every page and frame before the site's own scripts: wraps the push of window.dataLayer (and of any
 * array the site assigns to it later) so each push is cloned and sent to the tool. GTM later puts its own push
 * on top; it calls the wrapped one underneath, so its pushes are seen too.
 */
function __qaPageHook(names, transport) {
  if (window.__qaDataLayerHook) return;
  window.__qaDataLayerHook = true;
  const top = window === window.top;
  const queue = [];

  const describe = (el) => {
    let s = `<${String(el.nodeName || 'node').toLowerCase()}`;
    if (el.id) s += `#${el.id}`;
    if (typeof el.className === 'string' && el.className.trim()) s += `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}`;
    return `${s}>`;
  };
  const clone = (v, seen, depth) => {
    if (v === null) return null;
    const t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'bigint') return Number(v);
    // A key the site pushed as undefined is kept (JSON would drop it): the tool reports it as "undefined", not missing.
    if (t === 'undefined') return '__qa_undefined__';
    if (t === 'function' || t === 'symbol') return undefined;
    if (typeof Node !== 'undefined' && v instanceof Node) return describe(v);
    if (v === window) return '[Window]';
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
    if (seen.has(v)) return '[Circular]';
    if (depth > 12) return '[Too deep]';
    seen.add(v);
    let out;
    if (Array.isArray(v) || Object.prototype.toString.call(v) === '[object Arguments]') {
      out = Array.from(v, (x) => { const c = clone(x, seen, depth + 1); return c === undefined ? null : c; });
    } else {
      out = {};
      for (const k of Object.keys(v)) {
        let x;
        try { x = v[k]; } catch { continue; }
        const c = clone(x, seen, depth + 1);
        if (c !== undefined) out[k] = c;
      }
    }
    seen.delete(v);
    return out;
  };

  // Extension: a string on a document event (crosses from the page's world to the extension's as is).
  const emit = (msg) => { try { document.dispatchEvent(new CustomEvent('__qa_push', { detail: JSON.stringify(msg) })); } catch { /* page closing */ } };
  const flush = () => {
    if (transport === 'event') { while (queue.length) emit({ kind: 'push', payload: queue.shift() }); return; }
    if (typeof window.__qaPush !== 'function') { setTimeout(flush, 50); return; }
    while (queue.length) { try { window.__qaPush(queue.shift()); } catch { /* the tool went away */ } }
  };
  const send = (entry, layer) => {
    let data;
    try {
      // gtag() pushes its `arguments` object: sent as { __gtag: [...] }.
      data = Object.prototype.toString.call(entry) === '[object Arguments]' ? { __gtag: clone(entry, new WeakSet(), 0) } : clone(entry, new WeakSet(), 0);
    } catch (e) {
      data = { __error: String(e && e.message || e) };
    }
    queue.push({ entry: data, layer, url: location.href, title: document.title, ts: Date.now(), top });
    flush();
  };
  // Only the bottom of the push chain is wrapped: the array's own push, before any tag sees it. GTM and gtag keep
  // the push they find and call it from their own, so every push still passes through this wrapper once, in the
  // order it lands in the array. `push` stays a plain property holding exactly what the site set: Google's tags
  // check `dataLayer.push === theirs` and re-install when it differs, and a push that read back as anything else
  // made them wrap themselves and call themselves forever ("Maximum call stack size exceeded"), killing the tag.
  const wrapPush = (fn, layer) => {
    if (typeof fn !== 'function') return fn;
    return function push(...args) {
      for (const a of args) send(a, layer);
      return fn.apply(this, args);
    };
  };
  const wrap = (arr, layer) => {
    if (!Array.isArray(arr) || arr.__qaWrapped) return arr;
    Object.defineProperty(arr, '__qaWrapped', { value: true });
    for (const e of arr) send(e, layer); // pushed before the hook saw the array
    Object.defineProperty(arr, 'push', { value: wrapPush(arr.push, layer), writable: true, configurable: true, enumerable: false });
    return arr;
  };
  for (const name of names) {
    let current = wrap(window[name], name);
    try {
      Object.defineProperty(window, name, { configurable: true, enumerable: true, get: () => current, set: (v) => { current = wrap(v, name); } });
    } catch { /* the page already locked it */ }
  }

  // Extension only (the tool's own Chrome reports these itself): the page's address and title for the setup
  // checklist, and shortly after load whether there is a dataLayer and which Google tag containers run.
  if (transport === 'event' && top) {
    const nav = () => emit({ kind: 'nav', url: location.href, title: document.title });
    const inspect = () => {
      const layer = window[names[0] ?? 'dataLayer'];
      const gtm = window.google_tag_manager;
      const containers = gtm && typeof gtm === 'object' ? Object.keys(gtm).filter((k) => /^(GTM|G|AW|DC)-[A-Z0-9]+$/i.test(k)) : [];
      emit({ kind: 'inspect', url: location.href, found: Array.isArray(layer), length: Array.isArray(layer) ? layer.length : 0, containers });
    };
    document.addEventListener('DOMContentLoaded', nav);
    window.addEventListener('load', () => { nav(); setTimeout(inspect, 1500); });
    // Single-page sites: a new address without a page load.
    const onHistory = () => setTimeout(() => { nav(); setTimeout(inspect, 1500); }, 0);
    for (const m of ['pushState', 'replaceState']) {
      const orig = history[m];
      if (typeof orig === 'function') history[m] = function (...a) { const r = orig.apply(this, a); onHistory(); return r; };
    }
    window.addEventListener('popstate', onHistory);
  }
}
