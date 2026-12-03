// Builds Firebase upload bodies (protobuf measurement batches) for tests, using the same field numbers as
// src/measurementProto.js.

function varint(n) {
  let v = BigInt(n);
  if (v < 0n) v += 1n << 64n;
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}
const key = (no, wt) => varint((no << 3) | wt);
const vField = (no, n) => Buffer.concat([key(no, 0), varint(n)]);
const bField = (no, buf) => { const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8'); return Buffer.concat([key(no, 2), varint(b.length), b]); };
const dField = (no, d) => { const b = Buffer.alloc(8); b.writeDoubleLE(d); return Buffer.concat([key(no, 1), b]); };

/**
 * One param. value: string → string_value, integer → int_value, other number → double_value,
 * array of objects → items (nested unnamed params holding named params).
 */
export function param(name, value) {
  const parts = [];
  if (name != null) parts.push(bField(1, name));
  if (Array.isArray(value)) {
    for (const item of value) parts.push(bField(6, Buffer.concat(Object.entries(item).map(([k, v]) => bField(6, param(k, v))))));
  } else if (typeof value === 'string') parts.push(bField(2, value));
  else if (Number.isInteger(value)) parts.push(vField(3, value));
  else parts.push(dField(5, value));
  return Buffer.concat(parts);
}

export function event(name, params = {}, ts = Date.now()) {
  return Buffer.concat([
    ...Object.entries(params).map(([k, v]) => bField(1, param(k, v))),
    bField(2, name),
    vField(3, ts),
  ]);
}

/** user property: number → empty string_value then int_value (as Firebase sends it); string → string_value. */
export function userProp(name, value, ts = Date.now()) {
  const parts = [vField(1, ts), bField(2, name)];
  if (typeof value === 'number') parts.push(bField(3, ''), vField(4, value));
  else parts.push(bField(3, value));
  return Buffer.concat(parts);
}

export function bundle({ appId = 'sa.com.test.app', appVersion = '2.8.31', model = 'iPhone13,2', os = '18.0', instance = 'ABC', seq = 1, events = [], userProps = [] } = {}) {
  return Buffer.concat([
    vField(1, 1),
    ...events.map((e) => bField(2, e)),
    ...userProps.map((u) => bField(3, u)),
    bField(8, 'ios'),
    bField(9, os),
    bField(10, model),
    bField(11, 'en-sa'),
    bField(14, appId),
    bField(16, appVersion),
    bField(17, '121201'),
    bField(21, instance),
    vField(23, seq),
  ]);
}

export const batch = (...bundles) => Buffer.concat(bundles.map((b) => bField(1, b)));
