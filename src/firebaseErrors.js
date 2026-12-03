// Firebase Analytics logging errors (https://firebase.google.com/docs/analytics/errors).
// The SDK reports a problem either as `firebase_error` / `firebase_error_value` params on the offending event
// (or inside an item), or as a separate `error` event when the event / user property was rejected.

/** target: what firebase_error_value names. param = a parameter, event = an event name, userprop = a user property. */
const FIREBASE_ERRORS = {
  2: { meaning: 'Invalid event name', result: 'event was not logged', target: 'event' },
  3: { meaning: 'Invalid parameter name', result: 'parameter was replaced by firebase_error', target: 'param' },
  4: { meaning: 'Parameter value too long', result: 'parameter was dropped', target: 'param' },
  5: { meaning: 'More than 25 parameters on the event', result: 'extra parameters were dropped', target: null },
  6: { meaning: 'Invalid user property name', result: 'user property was not set', target: 'userprop' },
  7: { meaning: 'User property value too long', result: 'user property was not set', target: 'userprop' },
  8: { meaning: 'More than 500 different event names', result: 'event was not logged', target: 'event' },
  9: { meaning: 'More than 25 user properties', result: 'user property was not set', target: 'userprop' },
  10: { meaning: 'Daily conversion event limit reached', result: 'logged as a normal (non-conversion) event', target: null },
  11: { meaning: 'Event is blocked', result: 'event was not logged', target: 'event' },
  12: { meaning: 'User property is blocked', result: 'user property was not set', target: 'userprop' },
  13: { meaning: 'Reserved event name', result: 'event was not logged', target: 'event' },
  14: { meaning: 'Reserved parameter name', result: 'parameter was replaced by firebase_error', target: 'param' },
  15: { meaning: 'Reserved user property name', result: 'user property was not set', target: 'userprop' },
  17: { meaning: 'Array has more than 200 items', result: 'array was cut to 200 items', target: 'param' },
  18: { meaning: '"value" is missing or has the wrong type', result: '"value" was dropped', target: 'param' },
  19: { meaning: '"currency" is missing on a conversion event', result: '"value" was dropped', target: 'param' },
  20: { meaning: 'Invalid array parameter name', result: 'parameter was replaced by firebase_error', target: 'param' },
  21: { meaning: 'This event does not support array parameters', result: 'array parameter was replaced by firebase_error', target: 'event' },
  22: { meaning: 'Item contains a nested array', result: 'parameter was replaced by firebase_error', target: 'param' },
  23: { meaning: 'Item contains custom parameters that are not allowed', result: 'custom item parameters were dropped', target: null },
  25: { meaning: 'Google Play services on the phone is too old for item arrays', result: 'array parameters were dropped', target: null },
  28: { meaning: 'Item has more than 27 custom parameters', result: 'extra item parameters were dropped', target: null },
};

const pick = (obj, ...keys) => { for (const k of keys) if (obj?.[k] !== undefined) return obj[k]; return undefined; };
const codeOf = (obj) => pick(obj, 'firebase_error', '_err');
const valueOf = (obj) => pick(obj, 'firebase_error_value', '_ev');

export function describeError(code, value, where) {
  const c = Number(code);
  const info = FIREBASE_ERRORS[c] ?? { meaning: 'Unknown Firebase error', result: 'see Firebase docs', target: null };
  const v = value === undefined || value === '' ? null : String(value);
  return { code: c, meaning: info.meaning, result: info.result, target: info.target, value: v, where };
}

/** One-line text for notes: "Firebase error 4: Parameter value too long (item_name), parameter was dropped" */
export function errorText(e) {
  return `Firebase error ${e.code}: ${e.meaning}${e.value ? ` (${e.value})` : ''}, ${e.result}${e.where && e.where !== 'event' ? ` [${e.where}]` : ''}`;
}

export const isErrorEvent = (e) => e.name === 'error' || e.name === '_err';

/** Errors Firebase attached to a fired event, on the event itself or inside its items. */
export function firebaseErrorsOf(occ) {
  const out = [];
  const p = occ.params ?? {};
  if (codeOf(p) !== undefined && !isErrorEvent(occ)) out.push(describeError(codeOf(p), valueOf(p), 'event'));
  if (Array.isArray(p.items)) {
    p.items.forEach((it, i) => { if (codeOf(it) !== undefined) out.push(describeError(codeOf(it), valueOf(it), `items[${i}]`)); });
  }
  return out;
}

/** A separate `error` event: what was rejected. */
export function rejectionOf(errorEvent) {
  return describeError(codeOf(errorEvent.params), valueOf(errorEvent.params), 'error event');
}
