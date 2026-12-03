// Parses Firebase Analytics (FA / FA-SVC) logcat output.

// "-v time":       11-12 10:00:00.123 V/FA      ( 1234): message
const LINE_TIME = /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+([VDIWEF])\/([^(\s]+)\s*\(\s*\d+\):\s?(.*)$/;
// "-v threadtime": 11-12 10:00:00.123  1234  5678 V FA      : message
const LINE_THREADTIME = /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+\d+\s+\d+\s+([VDIWEF])\s+(\S+)\s*:\s?(.*)$/;
// "-v brief":      V/FA      ( 1234): message
const LINE_BRIEF = /^([VDIWEF])\/([^(\s]+)\s*\(\s*\d+\):\s?(.*)$/;

/** Process id and tag of a logcat line ("time", "threadtime" or "brief" format), or nulls when it has none. */
export function lineProcess(raw) {
  const line = raw.replace(/\r+$/, '');
  let m = /^\d{2}-\d{2}\s+[\d:.]+\s+[VDIWEF]\/([^(\s]+)\s*\(\s*(\d+)\):/.exec(line) || /^[VDIWEF]\/([^(\s]+)\s*\(\s*(\d+)\):/.exec(line);
  if (m) return { tag: m[1], pid: Number(m[2]) };
  m = /^\d{2}-\d{2}\s+[\d:.]+\s+(\d+)\s+\d+\s+[VDIWEF]\s+(\S+)\s*:/.exec(line);
  if (m) return { tag: m[2], pid: Number(m[1]) };
  return { tag: null, pid: null };
}

export function parseLogLine(raw) {
  const line = raw.replace(/\r+$/, '');
  let m = LINE_TIME.exec(line) || LINE_THREADTIME.exec(line);
  if (m) return { time: m[1].replace(/\s+/, ' '), level: m[2], tag: m[3], msg: m[4] };
  m = LINE_BRIEF.exec(line);
  if (m) return { time: null, level: m[1], tag: m[2], msg: m[3] };
  return { time: null, level: null, tag: null, msg: line };
}

/** "add_to_cart(_add)" -> { name: "add_to_cart", alias: "_add" } */
function splitAlias(s) {
  const m = /^(.+?)\((_[^)]*)\)$/.exec(s.trim());
  return m ? { name: m[1], alias: m[2] } : { name: s.trim(), alias: null };
}

const KEY_RE = /([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?=/y;
const NEXT_KEY_RE = /, (?=[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?=)/g;

/**
 * Parses an Android Bundle.toString(): Bundle[{k=v, items=[Bundle[{...}], ...]}]
 * Returns { value, end }. Plain values are kept as strings (Bundle.toString does not quote strings).
 */
export function parseBundle(str, pos = 0) {
  if (!str.startsWith('Bundle[{', pos)) throw new Error(`Expected Bundle[{ at ${pos}`);
  pos += 8;
  const obj = {};
  if (str.startsWith('}]', pos)) return { value: obj, end: pos + 2 };
  while (pos < str.length) {
    KEY_RE.lastIndex = pos;
    const m = KEY_RE.exec(str);
    if (!m) throw new Error(`Bad bundle key at ${pos}`);
    const key = m[1];
    pos = KEY_RE.lastIndex;
    let value;
    if (str.startsWith('Bundle[{', pos)) {
      const r = parseBundle(str, pos);
      value = r.value;
      pos = r.end;
    } else if (str.startsWith('[Bundle[{', pos) || str.startsWith('[]', pos)) {
      const r = parseBundleArray(str, pos);
      value = r.value;
      pos = r.end;
    } else {
      NEXT_KEY_RE.lastIndex = pos;
      const next = NEXT_KEY_RE.exec(str);
      const close = str.indexOf('}]', pos);
      const candidates = [next ? next.index : -1, close].filter((i) => i >= 0);
      if (!candidates.length) throw new Error('Unterminated bundle (log line truncated?)');
      const end = Math.min(...candidates);
      value = str.slice(pos, end);
      pos = end;
    }
    obj[key] = value;
    if (str.startsWith(', ', pos)) { pos += 2; continue; }
    if (str.startsWith('}]', pos)) return { value: obj, end: pos + 2 };
    throw new Error(`Unexpected token at ${pos}`);
  }
  throw new Error('Unterminated bundle (log line truncated?)');
}

function parseBundleArray(str, pos) {
  pos += 1; // '['
  const arr = [];
  if (str[pos] === ']') return { value: arr, end: pos + 1 };
  while (pos < str.length) {
    const r = parseBundle(str, pos);
    arr.push(r.value);
    pos = r.end;
    if (str.startsWith(', ', pos)) { pos += 2; continue; }
    if (str[pos] === ']') return { value: arr, end: pos + 1 };
    throw new Error(`Unexpected token in array at ${pos}`);
  }
  throw new Error('Unterminated array (log line truncated?)');
}

/** Best-effort flat key=value extraction for truncated/garbled bundles. */
function lenientParams(str) {
  const out = {};
  const re = /(?:\{|, )([A-Za-z_][A-Za-z0-9_]*)(?:\([^)]*\))?=([^,}\]]*)/g;
  let m;
  while ((m = re.exec(str))) if (!(m[1] in out)) out[m[1]] = m[2];
  return out;
}

/**
 * Parses an FA "Logging event" message. Supports:
 *   Logging event (FE): add_to_cart(_add), Bundle[{...}]
 *   Logging event: origin=app,name=add_to_cart(_add),params=Bundle[{...}]
 */
export function parseEventMessage(msg) {
  const lm = /Logging event(?: \((FE)\))?:\s*(.*)$/.exec(msg);
  if (!lm) return null;
  const rest = lm[2];
  let origin = null, rawName, bundleStr;
  let m = /^origin=([^,]*),name=([^,]+),params=(Bundle\[\{.*)$/.exec(rest);
  if (m) { origin = m[1]; rawName = m[2]; bundleStr = m[3]; }
  else {
    m = /^([^,]+?),\s*(Bundle\[\{.*)$/.exec(rest);
    if (!m) return null;
    rawName = m[1]; bundleStr = m[2];
  }
  const { name, alias } = splitAlias(rawName);
  let params, parseError = null;
  try {
    params = parseBundle(bundleStr).value;
  } catch (e) {
    params = lenientParams(bundleStr);
    parseError = e.message;
  }
  if (!origin && params.ga_event_origin) origin = params.ga_event_origin;
  return { name, alias, origin, params, parseError, frontEnd: lm[1] === 'FE' };
}

/** "Setting user property (FE): user_type, premium" */
export function parseUserProperty(msg) {
  const m = /Setting user property(?: \(FE\))?:\s*([^,]+),\s*(.*)$/.exec(msg);
  if (!m) return null;
  const { name, alias } = splitAlias(m[1]);
  return { name, alias, value: m[2] };
}

/**
 * Upload dumps ("Uploading data … batch { … event { param { name: x string_value: y } … } }"), printed by
 * FA or FA-SVC in verbose mode, one field per line. Unlike the "Logging event" line they are not cut off by
 * Android's ~4 KB log limit, and they carry real types (string_value / int_value / double_value).
 *
 * This parser:
 *  - rebuilds each uploaded event: { name, params } with items as an array of objects (values kept as text,
 *    like the "Logging event" line), passed to onEvent
 *  - collects param-type hints keyed by event|level|param
 *
 * Items look like: param { name: items  param { param { name: item_id string_value: 1 } … } param { … } }
 */
export class UploadDumpParser {
  constructor(aliases = new Map(), onEvent = null, onUserProp = null) {
    this.aliases = aliases;
    this.onEvent = onEvent;
    this.onUserProp = onUserProp;
    this.stack = [];
    this.hints = new Map();
  }

  feed(msg) {
    const t = msg.trim();
    if (/Uploading data/.test(t)) {
      this.stack = [];
      // Some SDK versions start the dump on the same line: "Uploading data. app, …, data: batch {"
      if (t.endsWith('batch {')) this.stack.push({ kind: 'batch', name: null, value: undefined, type: null, named: {}, unnamed: [], typed: [] });
      return;
    }
    if (t === 'batch {') this.stack = [];
    // Only "word {" lines open a block, so a cut-off "Logging event … Bundle[{" line can't confuse the parser.
    const open = /^([a-z_]+(?: [a-z_]+)*) \{$/.exec(t);
    if (open || t === 'batch {') {
      if (this.stack.length > 30) this.stack = [];
      this.stack.push({ kind: (open?.[1] ?? 'batch').split(' ').pop(), name: null, value: undefined, type: null, named: {}, unnamed: [], typed: [] });
      return;
    }
    if (t === '}') {
      const f = this.stack.pop();
      if (f) this.#close(f);
      return;
    }
    const top = this.stack[this.stack.length - 1];
    const m = /^(\w+):\s?(.*)$/.exec(t);
    if (!m || !top) return;
    if (m[1] === 'name') top.name = this.#resolve(splitAlias(m[2]).name);
    else if (m[1] === 'set_timestamp_millis') top.ts = Number(m[2]);
    else if (/^(string|int|double|float)_value$/.test(m[1])) {
      // user_property blocks print an empty string_value before the real int_value: keep the real one.
      if (m[1] === 'string_value' && m[2] === '' && top.kind === 'user_property' && top.value !== undefined) return;
      top.type = m[1] === 'string_value' ? 'string' : 'number';
      top.value = m[2];
    }
  }

  #resolve(n) { return this.aliases.get(n) ?? n; }

  #close(f) {
    const parent = this.stack[this.stack.length - 1];
    // user_property { set_timestamp_millis: … name: city string_value: Riyadh } (the batch's current user properties)
    if (f.kind === 'user_property') {
      if (f.name && f.value !== undefined) this.onUserProp?.({ name: f.name, value: f.value, type: f.type, ts: f.ts ?? null });
      return;
    }
    if (f.kind === 'event') {
      if (!f.name) return;
      for (const p of f.typed) this.hints.set(`${f.name}|${p.level}|${p.name}`, p.type);
      this.onEvent?.({ name: f.name, params: f.named });
      return;
    }
    if (f.kind !== 'param' || !parent) return;
    // A param is either a value, a list of unnamed params (items), or a group of named params (one item).
    const v = f.value !== undefined ? f.value : f.unnamed.length ? f.unnamed : f.named;
    if (f.name) parent.named[f.name] = v;
    else parent.unnamed.push(v);
    if (f.name && f.type) {
      const evIdx = this.stack.map((s) => s.kind).lastIndexOf('event');
      if (evIdx >= 0) {
        const nested = this.stack.slice(evIdx + 1).some((s) => s.kind === 'param');
        this.stack[evIdx].typed.push({ name: f.name, type: f.type, level: nested ? 'item' : 'event' });
      }
    }
  }
}
