import fs from 'node:fs';
import { parseLogLine, parseEventMessage, parseUserProperty, UploadDumpParser } from './logcatParser.js';
import { isUserPropsGroup, USER_PROP_HINT } from './specReader.js';
import { mergeState, typeOfValue } from './dataLayer.js';

/** Locale-independent folder/file stamp from the current UTC time: 2026-11-16-12-58-42. */
export const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);

const SCREEN_KEYS = ['firebase_screen', 'ga_screen', 'screen_name', 'firebase_screen_class', 'ga_screen_class', 'screen_class'];
const TRAIL_MAX = 5;

/** The first of keys whose value is a real string (not empty, not "null"). */
const pick = (params, keys) => {
  for (const k of keys) {
    const v = params?.[k];
    if (typeof v === 'string' && v && v !== 'null') return v;
  }
  return null;
};
const screenOf = (params) => pick(params, SCREEN_KEYS);

/** Website: the page an event was pushed on, as its path ("/en-sa/cart?step=2"); the site is shown elsewhere. */
function pageLabel(page) {
  if (!page?.url) return null;
  try { const u = new URL(page.url); return `${u.pathname}${u.search}` || '/'; } catch { return page.url; }
}

/**
 * Screen an event fired on: screen_name / screen_class from its own params, else the last screen seen.
 * Website events (page = { url, title } where it was pushed): the page's title and path.
 */
export function screenInfo(params, trail = [], page = null) {
  if (page?.url) {
    let path = page.url;
    try { path = new URL(page.url).pathname; } catch { /* keep the raw value */ }
    return { name: String(page.title ?? '').trim() || null, class: path, label: pageLabel(page), url: page.url };
  }
  const name = pick(params, ['screen_name', 'firebase_screen', 'ga_screen']);
  const cls = pick(params, ['screen_class', 'firebase_screen_class', 'ga_screen_class']);
  let label;
  if (name && cls && name !== cls) label = `${name} (${cls})`;
  else label = name || cls || trail.at(-1) || 'Unknown screen';
  return { name, class: cls, label };
}

/** "11-17 16:55:36.713" (local time), the same format as logcat's, from epoch milliseconds. */
function fmtTime(ms) {
  const d = Number.isFinite(Number(ms)) && ms != null ? new Date(Number(ms)) : new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** The cut-off event and the uploaded one agree on every top-level text value they both have. */
function sameEvent(partial, full) {
  let matches = 0;
  for (const [k, v] of Object.entries(partial)) {
    if (k === 'items' || typeof v !== 'string' || typeof full[k] !== 'string') continue;
    if (full[k] !== v) return false;
    matches++;
  }
  return matches > 0;
}

/** Holds everything captured in one QA run: events, user properties, type hints, screen trail, tester labels. */
export class Session {
  constructor({ pkg = null } = {}) {
    this.pkg = pkg;
    this.startedAt = new Date().toISOString();
    this.endedAt = null;
    this.events = [];
    this.userProps = {};
    this.aliases = new Map();
    this.userPropTs = {}; // name -> set_timestamp_millis of the value held in userProps (newest wins)
    this.dump = new UploadDumpParser(this.aliases, (up) => this.#onUploadEvent(up), (p) => this.#onUploadUserProp(p));
    this.changed = false; // an earlier event was updated (e.g. completed from the upload dump)
    this.trail = [];
    this.label = null;
    this.labels = [];
    this.lineCount = 0;
    this.windows = {}; // event -> id of the last event captured before testing of that event began
    this.pendingWarnings = []; // FA warnings since the last event, attached to the next one
    this.platform = null; // 'ios' once an iPhone upload was read, 'web' once a website push was (Android leaves it unset)
    this.deviceInfo = null; // iPhone: { model, os, platform } from the upload
    this.seenBundles = []; // iPhone: uploads already read (app instance + sequence number), to skip resends
  }

  /** Starts (or restarts) the capture window for one spec event: only events captured after this count for it. */
  beginEvent(name) { this.windows[name] = this.events.length ? this.events[this.events.length - 1].id : 0; }

  /** Occurrences of an event inside its capture window (all occurrences if it was never started explicitly). */
  occurrencesFor(name) {
    const start = this.windows[name];
    if (isUserPropsGroup(name)) return this.userPropOccurrences(start);
    const all = this.#fires(name);
    return start === undefined ? all.slice() : all.filter((e) => e.id > start);
  }

  // Fires per event name, extended as events arrive (events are only ever appended), so the screen's many
  // look-ups per update don't scan every captured event each time. Not saved (private field).
  #byName = null;
  #seenSet = null; // { source: the seenBundles array it mirrors, keys: Set }
  #indexed = 0;
  #indexOf = null;
  #fires(name) {
    if (this.#indexOf !== this.events || this.#indexed > this.events.length) { this.#byName = new Map(); this.#indexed = 0; this.#indexOf = this.events; }
    for (; this.#indexed < this.events.length; this.#indexed++) {
      const e = this.events[this.#indexed];
      // Website: pushes from embedded frames (ads, chat widgets) are listed in the feed but never count for the sheet.
      if (e.frame === 'iframe') continue;
      if (!this.#byName.has(e.name)) this.#byName.set(e.name, []);
      this.#byName.get(e.name).push(e);
    }
    return this.#byName.get(name) ?? [];
  }

  /**
   * Fires of the sheet's "User Properties" event: every captured event, carrying the user properties that were
   * set when it fired (like DebugView's "User properties" tab). name = the event they came with.
   */
  userPropOccurrences(start) {
    return this.events
      .filter((e) => (start === undefined || e.id > start) && e.userProps && Object.keys(e.userProps).length)
      .map((e) => ({
        id: e.id, time: e.time, name: e.name, origin: e.origin, params: e.userProps, trail: e.trail, label: e.label,
        shot: e.shot, page: e.page, warnings: [], parseError: null, userPropsOf: true, sourceParams: e.params,
      }));
  }

  get hints() { return this.dump.hints; }

  hint(event, level, param) { return this.hints.get(`${event}|${level}|${param}`) ?? null; }

  setLabel(text) {
    this.label = text.trim() || null;
    if (this.label) this.labels.push({ at: new Date().toISOString(), text: this.label });
  }

  #pushTrail(screen) {
    if (!screen || this.trail[this.trail.length - 1] === screen) return;
    this.trail.push(screen);
    if (this.trail.length > TRAIL_MAX) this.trail.shift();
  }

  /** Feeds one raw logcat line. Returns the captured event, if the line was one. */
  feedLine(raw) {
    this.lineCount++;
    const { time, level, tag, msg } = parseLogLine(raw);
    if (tag && tag !== 'FA' && tag !== 'FA-SVC') return null;

    // Firebase prints why it rejected or changed data as warnings/errors just before it logs the event.
    if (level === 'W' || level === 'E') {
      this.pendingWarnings.push({ time, level, text: msg.trim() });
      if (this.pendingWarnings.length > 10) this.pendingWarnings.shift();
    }

    this.dump.feed(msg); // upload dumps come from FA or FA-SVC depending on the app / SDK version

    const up = parseUserProperty(msg);
    if (up) {
      if (up.alias) this.aliases.set(up.alias, up.name);
      this.userProps[up.name] = up.value;
      this.userPropTs[up.name] = Date.now();
      if (up.name === '_id') this.userProps.user_id = up.value;
      return null;
    }

    const ev = parseEventMessage(msg);
    if (!ev) return null;
    if (ev.alias) this.aliases.set(ev.alias, ev.name);
    if (this.#isDuplicate(ev)) return null;

    // screen_view carries the new screen; other events carry the current screen (ga_screen / _sn).
    this.#pushTrail(screenOf(ev.params));

    const occ = {
      id: this.events.length + 1,
      time: time ?? new Date().toISOString().slice(11, 23),
      name: ev.name,
      origin: ev.origin,
      params: ev.params,
      parseError: ev.parseError,
      frontEnd: ev.frontEnd,
      trail: [...this.trail],
      label: this.label,
      warnings: this.pendingWarnings.splice(0),
      userProps: { ...this.userProps }, // user properties at the time it fired (sheet event "User Properties")
    };
    this.events.push(occ);
    return occ;
  }

  /**
   * Feeds one decoded iPhone upload (measurementProto.decodeUpload). Unlike logcat, an upload is the only
   * source: each event becomes an occurrence, its value types become hints, its user properties are applied.
   * Bundles from another app (when this.pkg is set) are skipped and their app ids returned in `ignored`.
   * Returns { added: occurrences, ignored: [app ids], meta: the last bundle's metadata }.
   */
  feedUpload(decoded) {
    const added = [];
    const ignored = new Set();
    let meta = null;
    for (const b of decoded.bundles) {
      const appId = b.meta.app_id ?? null;
      if (this.pkg && appId && appId !== this.pkg) { ignored.add(appId); continue; }
      // Firebase sends a bundle again when an upload failed: the same app instance and sequence number.
      const key = b.meta.app_instance_id && b.meta.bundle_sequential_index != null ? `${b.meta.app_instance_id}#${b.meta.bundle_sequential_index}` : null;
      if (key) {
        // seenBundles (oldest first, saved with the session) plus a Set of the same keys for the lookup.
        if (this.#seenSet?.source !== this.seenBundles) this.#seenSet = { source: this.seenBundles, keys: new Set(this.seenBundles) };
        const seen = this.#seenSet.keys;
        if (seen.has(key)) continue;
        this.seenBundles.push(key);
        seen.add(key);
        if (this.seenBundles.length > 500) seen.delete(this.seenBundles.shift());
      }
      meta = b.meta;
      this.platform = 'ios';

      for (const p of b.userProps) {
        if (!p.name) continue;
        this.#onUploadUserProp(p);
      }
      const events = [...b.events].sort((x, y) => (x.ts ?? 0) - (y.ts ?? 0));
      for (const e of events) {
        for (const t of e.typed) this.hints.set(`${e.name}|${t.level}|${t.name}`, t.type);
        const sig = `${e.name}|${e.ts}|${JSON.stringify(e.params)}`;
        if (!key && this.events.slice(-200).some((o) => o.sig === sig)) continue;
        this.#pushTrail(screenOf(e.params));
        const occ = {
          id: this.events.length + 1,
          time: fmtTime(e.ts),
          name: e.name,
          origin: typeof e.params.ga_event_origin === 'string' ? e.params.ga_event_origin : null,
          params: e.params,
          parseError: null,
          trail: [...this.trail],
          label: this.label,
          warnings: [],
          userProps: { ...this.userProps },
          sig,
          uploaded: true,
        };
        this.events.push(occ);
        added.push(occ);
      }
      if (b.meta.device_model) this.deviceInfo = { model: b.meta.device_model, os: b.meta.os_version ?? null, platform: b.meta.platform ?? null };
    }
    return { added, ignored: [...ignored], meta };
  }

  /**
   * Feeds one website dataLayer push, already normalised (dataLayer.normalizePush). page = { url, title, ts, top }
   * where it was pushed. Events become occurrences with their JS types as hints; state pushes (no event) are kept
   * like user properties (the values set when later events fire). Returns the occurrence, or null.
   */
  feedPush(norm, page = {}) {
    this.platform = 'web';
    const ts = Number.isFinite(Number(page.ts)) ? Number(page.ts) : Date.now();
    if (norm?.kind === 'state') {
      mergeState(this.userProps, norm.data); // GTM's data model: objects deep-merged, the rest replaced
      for (const k of Object.keys(norm.data)) {
        this.userPropTs[k] = ts;
        const t = typeOfValue(this.userProps[k]);
        if (t) this.hints.set(`${USER_PROP_HINT}|event|${k}`, t);
      }
      return null;
    }
    if (norm?.kind !== 'event') return null;
    // Each push knows its own types exactly: kept on the fire (occ.types wins over the event-wide hints,
    // so one push sending a number can't hide another sending text). Frames don't touch the shared hints.
    const types = {};
    for (const t of norm.types ?? []) {
      types[`${t.level}|${t.name}`] = t.type;
      if (page.top !== false) this.hints.set(`${norm.name}|${t.level}|${t.name}`, t.type);
    }
    const where = page.url ? { url: String(page.url), title: String(page.title ?? '') } : null;
    this.#pushTrail(pageLabel(where));
    const occ = {
      id: this.events.length + 1,
      time: fmtTime(ts),
      name: norm.name,
      origin: 'web',
      params: norm.params,
      parseError: null,
      trail: [...this.trail],
      label: this.label,
      warnings: [],
      userProps: { ...this.userProps },
      page: where,
      types,
      frame: page.top === false ? 'iframe' : null,
    };
    this.events.push(occ);
    return occ;
  }

  /** True once if an earlier event changed since the last call (so the screen should refresh). */
  takeChanged() { const c = this.changed; this.changed = false; return c; }

  /**
   * Android cuts log lines at ~4 KB, so big events (many items) arrive incomplete in the "Logging event" line.
   * The upload dump that follows has the whole event: use it to complete the cut-off one.
   */
  #onUploadEvent(up) {
    const recent = this.events.slice(-50);
    const occ = recent.find((e) => e.name === up.name && e.parseError && !e.completedFromUpload && sameEvent(e.params, up.params));
    if (!occ) return;
    occ.params = up.params;
    occ.completedFromUpload = true;
    occ.cutOff = occ.parseError;
    occ.parseError = null;
    this.changed = true;
  }

  /** A user property from an upload dump (also those never logged as "Setting user property", e.g. first_open_time). */
  #onUploadUserProp({ name, value, type, ts }) {
    if (type) this.hints.set(`${USER_PROP_HINT}|event|${name}`, type);
    const held = this.userPropTs[name];
    if (held != null && ts != null && ts < held) return; // an older queued batch: keep the newer value
    this.userProps[name] = value;
    this.userPropTs[name] = ts ?? Date.now();
  }

  // Some SDK versions log the same event from the app (FE) and again from the service.
  #isDuplicate(ev) {
    const json = JSON.stringify(ev.params);
    for (let i = this.events.length - 1; i >= 0 && i >= this.events.length - 10; i--) {
      const e = this.events[i];
      if (e.name === ev.name && e.frontEnd !== ev.frontEnd && JSON.stringify(e.params) === json) return true;
    }
    return false;
  }

  toJSON() {
    return {
      pkg: this.pkg,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      events: this.events,
      userProps: this.userProps,
      userPropTs: this.userPropTs,
      aliases: Object.fromEntries(this.aliases),
      hints: Object.fromEntries(this.hints),
      labels: this.labels,
      lineCount: this.lineCount,
      windows: this.windows,
      platform: this.platform,
      deviceInfo: this.deviceInfo,
      seenBundles: this.seenBundles,
    };
  }

  /** Writes the session to disk; skipped when nothing changed since the last write to the same file. */
  save(path) {
    const text = JSON.stringify(this);
    if (this.#saved?.path === path && this.#saved.text === text && fs.existsSync(path)) return;
    fs.writeFileSync(path, text);
    this.#saved = { path, text };
  }
  #saved = null;

  static fromJSON(obj) {
    const s = new Session({ pkg: obj.pkg });
    Object.assign(s, {
      startedAt: obj.startedAt, endedAt: obj.endedAt, events: obj.events ?? [],
      userProps: obj.userProps ?? {}, userPropTs: obj.userPropTs ?? {}, labels: obj.labels ?? [], lineCount: obj.lineCount ?? 0, windows: obj.windows ?? {},
      platform: obj.platform ?? null, deviceInfo: obj.deviceInfo ?? null, seenBundles: obj.seenBundles ?? [],
    });
    for (const [k, v] of Object.entries(obj.aliases ?? {})) s.aliases.set(k, v);
    for (const [k, v] of Object.entries(obj.hints ?? {})) s.hints.set(k, v);
    return s;
  }

  static load(path) { return Session.fromJSON(JSON.parse(fs.readFileSync(path, 'utf8'))); }

  static fromLogFile(path, opts) {
    const s = new Session(opts);
    for (const line of fs.readFileSync(path, 'utf8').split(/\n/)) s.feedLine(line);
    s.endedAt = new Date().toISOString();
    return s;
  }
}
