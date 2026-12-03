/**
 * Website source: turns one window.dataLayer push (as cloned by the page hook in webBrowser.js) into what the
 * rest of the tool works with, an event { name, params } like the app sources give, plus the real JS types.
 */

/** Keys GTM / gtag add to a push that are not the site's own parameters. */
const DROP_KEYS = new Set(['event', 'ecommerce', 'gtm.uniqueEventId', 'gtm.start', 'gtm.priorityId', 'eventCallback', 'eventTimeout', 'eventModel']);
const isGtmKey = (k) => k.startsWith('gtm.');
/** GTM's own events (gtm.js, gtm.dom, gtm.load, gtm.click, gtm.historyChange…). */
const isGtmEvent = (name) => /^gtm\./.test(name);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A key the site pushed with the value undefined. JSON (every step from the page to the screen) drops undefined
 * keys, so the page hook (extension/pageHook.js) sends this text in its place. Same text in web/app.js.
 */
export const UNDEFINED_VALUE = '__qa_undefined__';
/** A value the site pushed as null or undefined: sent, but with no value. */
export const isNullish = (v) => v === null || v === UNDEFINED_VALUE;

/** 'string' | 'number' | 'boolean' | 'array' | 'bundle' | null: the type a value was pushed with. */
export function typeOfValue(v) {
  if (v === null || v === undefined || v === UNDEFINED_VALUE) return null;
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'object') return 'bundle';
  if (typeof v === 'number' || typeof v === 'bigint') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  return 'string';
}

/**
 * Types of an event's parameters, as [{ name, level: 'event'|'item', type }]. For items, a parameter sent as text
 * in any item counts as text, so a number row fails if one item sends it wrong.
 */
export function typesOf(params) {
  const out = [];
  for (const [k, v] of Object.entries(params)) {
    const t = typeOfValue(v);
    if (t) out.push({ name: k, level: 'event', type: t });
  }
  if (Array.isArray(params.items)) {
    const item = new Map();
    for (const it of params.items) {
      if (!isPlainObject(it)) continue;
      for (const [k, v] of Object.entries(it)) {
        const t = typeOfValue(v);
        if (!t) continue;
        if (!item.has(k) || t === 'string') item.set(k, t);
      }
    }
    for (const [k, t] of item) out.push({ name: k, level: 'item', type: t });
  }
  return out;
}

function withoutGtmKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (!DROP_KEYS.has(k) && !isGtmKey(k)) out[k] = v;
  return out;
}

/**
 * One dataLayer push, normalised. entry = the pushed object, or { __gtag: [...] } for a gtag() call (its arguments).
 * opts.keep = event names to keep even though they are GTM's own (the sheet lists them).
 * Returns:
 *   { kind: 'event', name, params, types }  an event; `ecommerce` is flattened into params (params.items, params.value)
 *   { kind: 'state', data }                 a push without an event (GTM keeps its keys for later events)
 *   { kind: 'skip', reason }                nothing to record (GTM's own events, ecommerce clears, gtag config…)
 */
export function normalizePush(entry, { keep = new Set() } = {}) {
  if (isPlainObject(entry) && Array.isArray(entry.__gtag)) return normalizeGtag(entry.__gtag, keep);
  if (!isPlainObject(entry)) return { kind: 'skip', reason: 'not an object' };

  const name = typeof entry.event === 'string' ? entry.event.trim() : '';
  if (!name) {
    const data = withoutGtmKeys(entry);
    // { ecommerce: null } clears the previous ecommerce object before the next push: nothing to record.
    return Object.keys(data).length ? { kind: 'state', data } : { kind: 'skip', reason: 'ecommerce clear' };
  }
  if (isGtmEvent(name) && !keep.has(name)) return { kind: 'skip', reason: 'GTM event' };

  const params = withoutGtmKeys(entry);
  if (isPlainObject(entry.ecommerce)) Object.assign(params, entry.ecommerce);
  return { kind: 'event', name, params, types: typesOf(params) };
}

/** gtag('event', name, params) is an event; gtag('set', {...}) sets state; config / js / consent are skipped. */
function normalizeGtag(args, keep) {
  const [cmd, a, b] = args;
  if (cmd === 'event' && typeof a === 'string' && a) {
    if (isGtmEvent(a) && !keep.has(a)) return { kind: 'skip', reason: 'GTM event' };
    const params = isPlainObject(b) ? withoutGtmKeys(b) : {};
    if (isPlainObject(b?.ecommerce)) Object.assign(params, b.ecommerce);
    return { kind: 'event', name: a, params, types: typesOf(params) };
  }
  if (cmd === 'set' && isPlainObject(a)) {
    const data = withoutGtmKeys(a);
    return Object.keys(data).length ? { kind: 'state', data } : { kind: 'skip', reason: 'empty set' };
  }
  return { kind: 'skip', reason: `gtag ${String(cmd)}` };
}

/**
 * Values pushed without an event, merged the way GTM's data model merges them (objects deep-merged, everything
 * else replaced). Used as the website's "User Properties": the values that were set when each event fired.
 */
export function mergeState(state, data) {
  for (const [k, v] of Object.entries(data)) {
    if (isPlainObject(v) && isPlainObject(state[k])) mergeState(state[k], v);
    else if (v === undefined) delete state[k];
    else state[k] = isPlainObject(v) ? mergeState({}, v) : v;
  }
  return state;
}

/** Looks a sheet parameter up in params: the name itself, else a dotted path (user.id, ecommerce.value). */
export function paramValue(params, name) {
  if (!params || name == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(params, name)) return params[name];
  if (!String(name).includes('.')) return undefined;
  const parts = String(name).split('.');
  // ecommerce.* is flattened into params, so "ecommerce.value" is params.value.
  if (parts[0] === 'ecommerce' && parts.length > 1 && !Object.prototype.hasOwnProperty.call(params, 'ecommerce')) parts.shift();
  let v = params;
  for (const p of parts) {
    if (v === null || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, p)) return undefined;
    v = v[p];
  }
  return v;
}
