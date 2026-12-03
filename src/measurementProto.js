// Decodes a Firebase Analytics upload (the body an app POSTs to app-measurement.com/a): a protobuf
// "batch" of "bundles", each with events, their params and the user properties. It is the same data the
// Android SDK prints as its "Uploading data … batch { bundle { … } }" dump, which logcatParser reads.
import { resolveName } from './firebaseAliases.js';

// ---------- protobuf wire format ----------
function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= buf.length) throw new Error('Truncated varint');
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return { value: result, pos };
    shift += 7n;
    if (shift > 70n) throw new Error('Varint too long');
  }
}

/** Fields of one message: Map(fieldNo → [{ wt, v }]). v: BigInt (varint), Buffer (bytes), number (fixed). */
export function readFields(buf) {
  const fields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const key = readVarint(buf, pos);
    pos = key.pos;
    const no = Number(key.value >> 3n);
    const wt = Number(key.value & 7n);
    let v;
    if (wt === 0) { const r = readVarint(buf, pos); v = r.value; pos = r.pos; }
    else if (wt === 1) { if (pos + 8 > buf.length) throw new Error('Truncated fixed64'); v = buf.readDoubleLE(pos); pos += 8; }
    else if (wt === 2) {
      const len = readVarint(buf, pos);
      pos = len.pos;
      const end = pos + Number(len.value);
      if (end > buf.length) throw new Error('Truncated bytes field');
      v = buf.subarray(pos, end);
      pos = end;
    } else if (wt === 5) { if (pos + 4 > buf.length) throw new Error('Truncated fixed32'); v = buf.readFloatLE(pos); pos += 4; }
    else throw new Error(`Unsupported wire type ${wt}`);
    if (no < 1) throw new Error('Bad field number');
    if (!fields.has(no)) fields.set(no, []);
    fields.get(no).push({ wt, v });
  }
  return fields;
}

const first = (f, no) => f.get(no)?.[0];
const all = (f, no) => f.get(no) ?? [];
const str = (f, no) => { const x = first(f, no); return x && x.wt === 2 ? x.v.toString('utf8') : undefined; };
/** int64 as a JS number (two's complement for negatives); text when too big to be exact. */
function int(f, no) {
  const x = first(f, no);
  if (!x || x.wt !== 0) return undefined;
  let v = x.v;
  if (v >= 1n << 63n) v -= 1n << 64n;
  return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
}
const num = (f, no) => { const x = first(f, no); return x && (x.wt === 1 || x.wt === 5) ? x.v : undefined; };

/** A double as the app sent it, without float noise: 12.5, 7355 (a float32 is rounded to 7 digits). */
const fmtFloat = (v, single) => String(single ? Number(v.toPrecision(7)) : v);

// ---------- Firebase measurement messages ----------
// Field numbers of Firebase's measurement protocol (the names match the Android SDK's upload dump).
// Bundle numbers checked against a real iPhone upload (Tamra staging, SDK 12.12) and Analytics Debugger.
const BATCH = { bundle: 1 };
const BUNDLE = {
  protocol_version: 1, event: 2, user_property: 3, upload_timestamp_millis: 4, start_timestamp_millis: 5,
  end_timestamp_millis: 6, previous_bundle_end_timestamp_millis: 7, platform: 8, os_version: 9, device_model: 10,
  user_default_language: 11, time_zone_offset_minutes: 12, app_store: 13, app_id: 14, app_version: 16,
  gmp_version: 17, uploading_gmp_version: 18, resettable_device_id: 19, limited_ad_tracking: 20,
  app_instance_id: 21, bundle_sequential_index: 23, gmp_app_id: 25, previous_bundle_start_timestamp_millis: 26,
  firebase_instance_id: 30, app_version_major: 31, config_version: 35,
};
const EVENT = { param: 1, name: 2, timestamp_millis: 3, previous_timestamp_millis: 4, count: 5 };
const PARAM = { name: 1, string_value: 2, int_value: 3, float_value: 4, double_value: 5, param: 6 };
const USER_PROP = { set_timestamp_millis: 1, name: 2, string_value: 3, int_value: 4, float_value: 5, double_value: 6 };

/** A value field of a param / user property: { value (text), type: 'string' | 'number' } or null. */
function valueOf(f, n) {
  const s = str(f, n.string_value);
  const i = int(f, n.int_value);
  const d = num(f, n.double_value);
  const fl = num(f, n.float_value);
  // User properties carry an empty string_value next to the real number (see the Android dump): keep the number.
  if (s !== undefined && !(s === '' && (i !== undefined || d !== undefined || fl !== undefined))) return { value: s, type: 'string' };
  if (i !== undefined) return { value: String(i), type: 'number' };
  if (d !== undefined) return { value: fmtFloat(d, false), type: 'number' };
  if (fl !== undefined) return { value: fmtFloat(fl, true), type: 'number' };
  if (s !== undefined) return { value: s, type: 'string' };
  return null;
}

/**
 * One param: a value, a list of unnamed params (items) or a group of named params (one item), the same
 * shapes UploadDumpParser builds. typed collects { name, type, level } for the type tags.
 */
function decodeParam(buf, typed, depth, learned) {
  const f = readFields(buf);
  const rawName = str(f, PARAM.name);
  const name = rawName === undefined ? undefined : depth ? rawName : resolveName('param', rawName, learned);
  const val = valueOf(f, PARAM);
  if (val) {
    if (name && typed) typed.push({ name, type: val.type, level: depth ? 'item' : 'event' });
    return { name, value: val.value };
  }
  const named = {};
  const unnamed = [];
  for (const c of all(f, PARAM.param)) {
    if (c.wt !== 2) continue;
    const child = decodeParam(c.v, typed, depth + 1, learned);
    if (child.name) named[child.name] = child.value;
    else unnamed.push(child.value);
  }
  return { name, value: unnamed.length ? unnamed : named };
}

function decodeEvent(buf, learned) {
  const f = readFields(buf);
  const typed = [];
  const params = {};
  for (const p of all(f, EVENT.param)) {
    if (p.wt !== 2) continue;
    const d = decodeParam(p.v, typed, 0, learned);
    if (d.name) params[d.name] = d.value;
  }
  const raw = str(f, EVENT.name) ?? '';
  return { name: resolveName('event', raw, learned), rawName: raw, ts: int(f, EVENT.timestamp_millis) ?? null, params, typed };
}

function decodeUserProp(buf, learned) {
  const f = readFields(buf);
  const raw = str(f, USER_PROP.name) ?? '';
  const val = valueOf(f, USER_PROP);
  return { name: resolveName('userprop', raw, learned), rawName: raw, value: val?.value ?? '', type: val?.type ?? null, ts: int(f, USER_PROP.set_timestamp_millis) ?? null };
}

function decodeBundle(buf, learned) {
  const f = readFields(buf);
  const meta = {};
  for (const [key, no] of Object.entries(BUNDLE)) {
    if (key === 'event' || key === 'user_property') continue;
    const x = first(f, no);
    if (!x) continue;
    meta[key] = x.wt === 2 ? x.v.toString('utf8') : x.wt === 0 ? int(f, no) : x.v;
  }
  if (meta.limited_ad_tracking !== undefined) meta.limited_ad_tracking = !!meta.limited_ad_tracking;
  return {
    meta,
    userProps: all(f, BUNDLE.user_property).filter((x) => x.wt === 2).map((x) => decodeUserProp(x.v, learned)),
    events: all(f, BUNDLE.event).filter((x) => x.wt === 2).map((x) => decodeEvent(x.v, learned)),
  };
}

/**
 * Decodes an upload body (already unzipped). learned: optional Map of short name → name (from Android logs).
 * Throws if the body is not a measurement batch.
 */
export function decodeUpload(body, { learned } = {}) {
  const f = readFields(body);
  const bundles = all(f, BATCH.bundle).filter((x) => x.wt === 2).map((x) => decodeBundle(x.v, learned));
  if (!bundles.length) throw new Error('Not a Firebase upload (no bundle found)');
  // A real bundle names its app and carries events or user properties; anything else only looked like one.
  if (!bundles.some((b) => b.meta.app_id && (b.events.length || b.userProps.length))) throw new Error('Not a Firebase upload (no app id or events)');
  const nameless = bundles.flatMap((b) => b.events).filter((e) => !e.name);
  if (nameless.length) throw new Error(`Upload decoded with ${nameless.length} unnamed event(s): the format may have changed`);
  return { bundles };
}
