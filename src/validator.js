import { groupByEvent, isGlobalGroup, sheetSaysNA, isUserPropsGroup, USER_PROP_HINT } from './specReader.js';
import { firebaseErrorsOf, rejectionOf, isErrorEvent as isFirebaseErrorEvent, errorText } from './firebaseErrors.js';
import { paramValue, isNullish, UNDEFINED_VALUE } from './dataLayer.js';

// A website event named "error" is the site's own event, not Firebase rejecting one.
const isErrorEvent = (e) => e.origin !== 'web' && isFirebaseErrorEvent(e);
/** A sheet parameter's value in params (website sheets may name nested values with a dotted path). */
const valueOf = (params, name) => paramValue(params, name);
/**
 * The type one website fire sent a parameter with (occ.types, "event|value" -> 'number'), or null.
 * App fires have no per-fire types: their types come from the event-wide hints. A "User Properties" fire
 * holds the state values, whose types are only in the hints.
 */
const occTypeOf = (occ, level, param) => (occ && !occ.userPropsOf ? occ.types?.[`${level}|${param}`] ?? null : null);

/** Firebase errors that name a sheet parameter go on that row; the rest belong to the event as a whole. */
function mapErrorsToRows(errors, paramRows) {
  const byRow = new Map();
  const unmapped = [];
  for (const e of errors) {
    const row = e.target === 'param' && e.value
      ? paramRows.find((r) => r.param === e.value && (e.where === 'event' ? r.level !== 'item' : r.level === 'item')) ?? paramRows.find((r) => r.param === e.value)
      : null;
    if (row) byRow.set(row.row, [...(byRow.get(row.row) ?? []), e]);
    else unmapped.push(e);
  }
  return { byRow, unmapped };
}

/** Separate `error` events saying Firebase rejected this event name (inside the event's capture window). */
/** The session's `error` events with what each one rejects: worked out once per evaluate(), then filtered per event. */
const errorEventsOf = (session) => session.events.filter(isErrorEvent).map((e) => ({ e, r: rejectionOf(e) }));

function rejectionsFor(session, eventName, errs = errorEventsOf(session)) {
  const start = session.windows?.[eventName];
  const name = eventName.toLowerCase();
  return errs
    .filter(({ e, r }) => (start === undefined || e.id > start) && r.target === 'event' && r.value && r.value.toLowerCase() === name)
    .map(({ e, r }) => ({ ...r, time: e.time, warnings: e.warnings ?? [] }));
}

/** User property errors (`error` events) for a given property name. */
function userPropErrors(session, name, errs = errorEventsOf(session)) {
  return errs.filter(({ r }) => r.target === 'userprop' && r.value === name).map(({ r }) => r);
}

export const STATUS = {
  PASSED: 'Passed', PARTIAL_PASSED: 'Partial Passed', PARTIAL_FAILED: 'Partial Failed', FAILED: 'Failed',
  NOT_TESTED: 'Not Tested', NA: 'Not Applicable',
};
/** The tester's call on an event as a whole (the Event status dropdown), in the QA sheet's order. */
export const EVENT_STATUSES = Object.freeze([STATUS.PASSED, STATUS.PARTIAL_PASSED, STATUS.PARTIAL_FAILED, STATUS.FAILED, STATUS.NOT_TESTED, STATUS.NA]);

const NUMERIC_RE = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;
const EMPTYISH_RE = /^(nan|none|\(not set\)|\[\]|\{\})$/i; // null / undefined / "" have their own notes
const DEFAULT_DATE_RE = /^(\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?|\d{8})$/;
export const AUTO_EVENTS = new Set([
  'first_open', 'first_visit', 'session_start', 'user_engagement', 'app_remove', 'app_update', 'os_update',
  'app_clear_data', 'app_exception', 'firebase_campaign', 'notification_receive', 'notification_open',
  'notification_dismiss', 'notification_foreground', 'dynamic_link_first_open', 'dynamic_link_app_open', 'screen_view',
]);
const isInternalParam = (k) => /^(ga_|firebase_|_|gtm\.)/.test(k) || k === 'engagement_time_msec';
const isAutoEvent = (e) => e.origin === 'auto' || AUTO_EVENTS.has(e.name) || e.name.startsWith('_');

const trunc = (s, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);
const ok = () => ({ ok: true });
const OPTIONAL_NOT_SENT = 'Optional, not sent';
const optionalNotSent = () => ({ ok: true, optionalMissing: true });
/** Note on rows where the tester's mark differs from what the tool found (and on Not Applicable marks). */
export const TESTER_CONSIDERATION = "Tester's consideration";
const MISSING = 'Parameter is Missing';
/** The parameter was sent, but with no value: not missing, and not a value either. */
export const UNDEFINED_FOUND = 'Found undefined value.';
export const NULL_FOUND = 'Found null value.';
export const EMPTY_FOUND = 'Found empty string value.';

/**
 * Tester override: { status, note }. On a row: Passed, Failed (with a note) or Not Applicable (the team agreed the
 * developer can't provide this parameter). On an event: any of EVENT_STATUSES, the note optional (auditor's notes).
 * Older sessions stored just the failure note.
 */
export function normalizeOverride(o) {
  if (!o) return null;
  if (typeof o === 'string') return { status: STATUS.FAILED, note: o };
  const status = EVENT_STATUSES.includes(o.status) ? o.status : STATUS.FAILED;
  return { status, note: String(o.note ?? '').trim() };
}
const fail = (reason) => ({ ok: false, reason });

function findCaseMismatch(obj, key) {
  if (!obj || typeof obj !== 'object') return null;
  const lower = key.toLowerCase();
  return Object.keys(obj).find((k) => k !== key && k.toLowerCase() === lower) ?? null;
}

/**
 * Amount parameters (value, discount, price, shelf_price, lead_item_price…) must be numbers greater than 0.
 * Discount parameters may also be 0 (no discount applied), but not negative.
 */
const AMOUNT_PARAM_RE = /value|discount|price/i;
const DISCOUNT_PARAM_RE = /discount/i;
const leafName = (name) => String(name ?? '').split('.').pop();
const isAmountParam = (name) => AMOUNT_PARAM_RE.test(leafName(name));

/**
 * Checks one value against the spec type. hint = 'string' | 'number' | null (from FA-SVC upload dumps).
 * name = the parameter's name: amount parameters (see isAmountParam) also have to be numbers > 0, unless the
 * spec types them as something other than a number (e.g. discount_code as string).
 */
export function checkValue(v, type, hint, ctx = {}, name) {
  const r = checkType(v, type, hint, ctx);
  if (!r.ok || !isAmountParam(name) || (type && type !== 'number')) return r;
  return checkAmount(v, hint, DISCOUNT_PARAM_RE.test(leafName(name)));
}

function checkAmount(v, hint, zeroAllowed = false) {
  if (Array.isArray(v)) return fail('Invalid type: expected number, got array');
  if (v !== null && typeof v === 'object') return fail('Invalid type: expected number, got bundle');
  if (typeof v === 'boolean' || hint === 'boolean') return fail('Invalid type: expected number, got boolean');
  const s = String(v).trim();
  if (hint === 'string' || (typeof v !== 'number' && !NUMERIC_RE.test(s))) return fail('Invalid type: expected number, got string');
  if (zeroAllowed) return Number(s) >= 0 ? ok() : fail('Incorrect value: must not be negative');
  return Number(s) > 0 ? ok() : fail('Incorrect value: must be greater than 0');
}

function checkType(v, type, hint, ctx) {
  if (v === undefined) return fail(MISSING);
  // Sent, but with no value. App logs give values as text, so the text "null" / "undefined" counts too.
  const bare = typeof v === 'string' ? v.trim().toLowerCase() : null;
  if (v === UNDEFINED_VALUE || bare === 'undefined') return fail(UNDEFINED_FOUND);
  if (v === null || bare === 'null') return fail(NULL_FOUND);
  if (bare === '') return fail(EMPTY_FOUND);
  if (Array.isArray(v)) {
    if (type === 'array' || !type) return v.length ? ok() : fail('Incorrect value: empty array');
    return fail(`Invalid type: expected ${type}, got array`);
  }
  if (v !== null && typeof v === 'object') {
    return type && type !== 'array' ? fail(`Invalid type: expected ${type}, got bundle`) : ok();
  }
  const s = String(v);
  // Website pushes keep real JS types: true / false are booleans, not text or numbers.
  if (typeof v === 'boolean' || hint === 'boolean') {
    if (type === 'boolean' || !type) return ok();
    return fail(`Invalid type: expected ${type}, got boolean`);
  }
  if (EMPTYISH_RE.test(s.trim())) return fail(`Incorrect value: "${s}"`);
  if (/\{\{.*\}\}|\$\{/.test(s)) return fail(`Incorrect value: unresolved placeholder "${trunc(s)}"`);
  const numeric = NUMERIC_RE.test(s);
  switch (type) {
    case 'number':
      // The value itself is in the Received Value column, so the note leaves it out.
      if (hint === 'string') return fail('Invalid type: expected number, got string');
      if (hint === 'number' || numeric) return ok();
      return fail('Invalid type: expected number, got string');
    case 'string':
      return hint === 'number' ? fail('Invalid type: expected string, got number') : ok();
    case 'date':
      return (ctx.dateRe ?? DEFAULT_DATE_RE).test(s) ? ok() : fail(`Incorrect value: not a valid date ("${trunc(s)}")`);
    case 'boolean': {
      // Only a real boolean passes; "true" as text does not. Real booleans returned ok above.
      // Website: values keep their JS type, so anything left here is text or a number.
      // Apps: Firebase has no boolean type, a boolean set in code is logged as the number 1 / 0.
      const web = ctx.web ?? ctx.session?.platform === 'web';
      const isNumber = typeof v === 'number' || (hint !== 'string' && numeric);
      if (!isNumber) return fail('Invalid type: expected boolean, got string');
      return !web && /^[01]$/.test(s.trim()) ? ok() : fail('Invalid type: expected boolean, got number');
    }
    case 'array':
      return fail(`Invalid type: expected array, got ${numeric ? 'number' : 'string'}`);
    default:
      return ok();
  }
}

/** Checks one spec param row against one captured event occurrence. */
export function checkParam(occ, row, ctxIn = {}) {
  // Website fires keep real JS types (strict boolean check); app fires are text from the logs.
  const ctx = { ...ctxIn, web: occ.origin === 'web' || (ctxIn.web ?? ctxIn.session?.platform === 'web') };
  // A "User Properties" fire holds user properties, whose types are recorded under their own key.
  const hint = (level) => occTypeOf(occ, level, row.param) ?? ctx.session?.hint(occ.userPropsOf ? USER_PROP_HINT : occ.name, level, row.param) ?? null;
  if (row.level === 'item') {
    const items = occ.params.items;
    if (items === undefined) return fail(`${MISSING} (event has no items array)`);
    if (!Array.isArray(items)) {
      return String(items).startsWith('[Bundle[')
        ? fail('Could not read items: the log line was cut off by Android (4 KB limit) and no upload log was captured for this fire')
        : fail(`Incorrect value: items is not an array ("${trunc(String(items))}")`);
    }
    if (!items.length) return row.optional ? optionalNotSent() : fail(`${MISSING} (items array is empty)`);
    const byReason = new Map();
    let sent = 0;
    // Per-item outcome, so the screen can show which item index has the problem.
    const perItem = items.map((it, i) => {
      const v = valueOf(it, row.param);
      if (row.optional && v === undefined) return { index: i, ok: true, optionalMissing: true };
      sent++;
      let r = checkValue(v, row.type, hint('item'), ctx, row.param);
      if (!r.ok && r.reason === MISSING) {
        const alt = findCaseMismatch(it, row.param);
        if (alt) r = fail(`${MISSING} (found "${alt}", name case mismatch)`);
      }
      if (!r.ok) {
        const at = byReason.get(r.reason);
        if (at) at.push(i); else byReason.set(r.reason, [i]);
      }
      return { index: i, ok: r.ok, reason: r.ok ? '' : r.reason };
    });
    if (!byReason.size) return { ...(sent ? ok() : optionalNotSent()), items: perItem };
    // Which items: the per-item results (the numbered boxes on screen, the badges in the picture), not the note.
    return { ...fail([...byReason.keys()].join('; ')), items: perItem };
  }
  const v = valueOf(occ.params, row.param);
  if (row.optional && v === undefined) return optionalNotSent();
  const r = checkValue(v, row.type, hint('event'), ctx, row.param);
  if (!r.ok && r.reason === MISSING) {
    const alt = findCaseMismatch(occ.params, row.param);
    if (alt) return fail(`${MISSING} (found "${alt}", name case mismatch)`);
  }
  return r;
}

/** JSON of a nested value, with values the site pushed as undefined written as undefined (not as the marker text). */
const UNDEF_JSON_RE = new RegExp(`"${UNDEFINED_VALUE}"`, 'g');
const show = (v) => (v === undefined ? undefined
  : v === UNDEFINED_VALUE ? 'undefined'
    : typeof v === 'object' && v !== null ? JSON.stringify(v).replace(UNDEF_JSON_RE, 'undefined') : String(v));

/**
 * A value as the report shows it, with its type: text in quotes ("7355.00"), numbers plain (7355).
 * hint = the type from Firebase's upload log; with no hint yet, a non-numeric value can only be text.
 */
function showTyped(v, hint) {
  const s = show(v);
  if (s === undefined || isNullish(v) || (v !== null && typeof v === 'object')) return s; // null / undefined: no quotes
  if (typeof v === 'number') return s;
  const text = hint === 'string' || (hint == null && !NUMERIC_RE.test(s));
  return text ? `"${s}"` : s;
}

/**
 * The one item of a fire whose values the report shows: the item with the most problems across the sheet's
 * item-level rows (failed checks plus Firebase errors on that item). items[0] when none has problems or on a tie.
 * Every item-level row of the fire uses the same item, so the Received values read as one consistent item.
 */
function worstItemIndex(occ, itemRows, ctx = {}) {
  const items = occ.params.items;
  if (!Array.isArray(items) || items.length < 2) return 0;
  const issues = new Array(items.length).fill(0);
  for (const row of itemRows) {
    for (const it of checkParam(occ, row, ctx).items ?? []) if (!it.ok) issues[it.index]++;
  }
  for (const e of firebaseErrorsOf(occ)) {
    const m = /^items\[(\d+)\]$/.exec(e.where ?? '');
    if (m && Number(m[1]) < items.length) issues[Number(m[1])]++;
  }
  return issues.reduce((best, n, i) => (n > issues[best] ? i : best), 0);
}

/**
 * Actual value(s) captured for a param row; distinct values across fires joined with " | ".
 * Item-level rows read one item per fire: itemIndex(occ), by default items[0].
 * typeOf(occ | null) -> 'string' | 'number' | null: when given, values are shown with their type (see showTyped);
 * null asks for the type of the user property fallback.
 */
function capturedValue(occs, row, userProps = {}, itemIndex = () => 0, typeOf = null) {
  const vals = [];
  const fmt = (v, o) => (typeOf ? showTyped(v, typeOf(o)) : show(v));
  for (const o of occs) {
    const v = row.level === 'item' ? valueOf(o.params.items?.[itemIndex(o)], row.param) : valueOf(o.params, row.param);
    const s = fmt(v, o);
    if (s !== undefined && !vals.includes(s)) vals.push(s);
  }
  if (!vals.length && userProps[row.param] !== undefined) vals.push(fmt(userProps[row.param], null));
  if (!vals.length) return '';
  return vals.length > 3 ? `${vals.slice(0, 3).join(' | ')} | …` : vals.join(' | ');
}

/**
 * Numbered steps to replicate. Uses the sheet's Event Trigger bullets when present,
 * otherwise the screen trail and tester label captured with the occurrence.
 */
function buildSteps({ event, occ, trigger, finding }) {
  const lines = [];
  if (trigger?.length) lines.push(...trigger);
  else {
    lines.push(occ?.origin === 'web' ? 'Open the website' : 'Launch the app');
    if (occ?.trail?.length) lines.push(`Navigate to: ${occ.trail.join(' → ')}`);
    if (occ?.label) lines.push(`Action: ${occ.label}`);
    if (!occ?.trail?.length && !occ?.label) lines.push(`Perform the action that fires "${event}"`);
  }
  if (finding) lines.push(finding);
  return lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
}

/**
 * Validates the spec against a captured session.
 * opts:
 *   eventMode(event) -> 'require' | 'optional' | 'skip'
 *       require: not fired = Failed; optional: not fired = left blank; skip: not evaluated
 *     (default from opts.notTriggered: 'failed' -> require, 'blank' -> optional)
 *   overrides: Map(rowNumber -> {status, note})  -> tester's call on a row (older sessions: just the failure note)
 *   fireOverrides: { occId: { rowNumber: {status, note} } } -> tester marks made on one fire's table; only the
 *       fires that drive the report count (the chosen one if picked, else all: a Failed mark on any fire wins)
 *   eventMarks: Map(event -> {status, note})  -> tester's call on the event as a whole. When the sheet has an
 *       event-level row the caller also passes it as that row's override (so it is written); here it only
 *       drives the event's overall status for sheets without such a row.
 *   triggers:  Map(event -> steps[])          -> used for replicate steps
 *   dateRe
 *   groups: groupByEvent(specRows), when the caller already holds it (saves regrouping on every screen update)
 * Returns { results: Map(row -> {status, reason, steps, value?}), eventStatus, fired, unexpected, summary }
 */
export function evaluate(specRows, session, opts = {}) {
  const ctx = { session, dateRe: opts.dateRe };
  const overrides = opts.overrides ?? new Map();
  const fireOverrides = opts.fireOverrides ?? {};
  const triggers = opts.triggers ?? new Map();
  const eventMarks = opts.eventMarks ?? new Map();
  const mode = opts.eventMode ?? (() => (opts.notTriggered === 'blank' ? 'optional' : 'require'));
  const groups = opts.groups ?? groupByEvent(specRows);
  const errs = errorEventsOf(session);
  let firedNames = null; // captured event names, built only if an event never fired
  const results = new Map();
  const eventStatus = new Map();
  const fired = new Map();
  const eventErrors = new Map(); // event -> Firebase errors not tied to one sheet row (incl. rejected-event "error" events)
  const counted = new Map(); // event -> fires that count (after the "never fired" / "Use for report" filters)
  // The sheet's own "Not Applicable" is kept only while the current event has no fire that counts.
  let live = false;
  const set = (row, res) => { if (!sheetSaysNA(row, live)) results.set(row.row, res); };

  for (const g of groups.values()) {
    const m = mode(g.event);
    if (m === 'skip') continue;
    const trigger = triggers.get(g.event);
    const mark = normalizeOverride(eventMarks.get(g.event));
    // global_variables is an event of its own like any other. The only difference: its parameters may also
    // be set as user properties (e.g. user_id via setUserId), which count when the event doesn't carry them.
    const global = isGlobalGroup(g.event);
    // "User Properties": every captured event is a fire, its params = the user properties set at that time.
    const userProps = isUserPropsGroup(g.event);
    const upCheck = global || userProps; // rows that Firebase may reject as user properties
    let occs = session.occurrencesFor(g.event);
    fired.set(g.event, occs.length);
    // Signed off as never fired (Done with Event status Failed and no fires): later fires don't count.
    if (opts.notFired?.has(g.event)) occs = [];
    // The tester picked one fire ("Use for report"): only that one counts; otherwise all of them do.
    const pick = opts.chosen?.get(g.event);
    if (pick != null) {
      const one = occs.filter((o) => o.id === pick);
      if (one.length) occs = one;
    }
    counted.set(g.event, occs.length);
    live = occs.length > 0;
    // Tester marks on the fires that count here (after the "Use for report" filter), on top of row-level overrides.
    const merged = mergeOverrides(g, overrides, fireOverrides, occs);
    // Multi-item events: each fire's Received values come from its item with the most problems.
    const itemRows = g.paramRows.filter((r) => r.level === 'item');
    const shownItem = new WeakMap();
    const itemIndex = (o) => {
      if (!shownItem.has(o)) shownItem.set(o, worstItemIndex(o, itemRows, ctx));
      return shownItem.get(o);
    };
    // Received values carry their type: the one Firebase's upload log gives for the fire (or the user property).
    const typeOfFor = (row) => (o) => (o
      ? occTypeOf(o, row.level === 'item' ? 'item' : 'event', row.param) ?? session.hint?.(o.userPropsOf ? USER_PROP_HINT : o.name, row.level === 'item' ? 'item' : 'event', row.param)
      : session.hint?.(USER_PROP_HINT, 'event', row.param)) ?? null;

    const rejected = rejectionsFor(session, g.event, errs);
    if (rejected.length) eventErrors.set(g.event, rejected);

    if (!occs.length) {
      if (m === 'require' || rejected.length) {
        firedNames ??= [...new Set(session.events.map((e) => e.name))];
        const alt = firedNames.find((n) => n.toLowerCase() === g.event.toLowerCase());
        const reason = userProps ? 'No user properties captured'
          : rejected.length ? `Event rejected by Firebase. ${errorText(rejected[0])}`
          : alt ? `Event not triggered (found "${alt}", name case mismatch)` : 'Event not triggered';
        const steps = buildSteps({ event: g.event, trigger, finding: userProps ? 'No event carrying user properties was captured'
          : rejected.length ? `Firebase logs an "error" event instead of "${g.event}" (error ${rejected[0].code})` : `"${g.event}" does not fire` });
        for (const row of g.eventRows) set(row, { status: STATUS.FAILED, reason, steps });
        for (const row of g.paramRows) set(row, { status: STATUS.FAILED, reason, steps, value: '' });
      }
      // Firebase rejecting a global user property is a finding even before the event itself fires.
      if (upCheck) {
        for (const row of g.paramRows) {
          const upErr = userPropErrors(session, row.param, errs);
          if (upErr.length) set(row, { status: STATUS.FAILED, reason: errorText(upErr[0]), value: '', steps: buildSteps({ event: g.event, finding: `Firebase rejects user property "${row.param}" (error ${upErr[0].code})` }) });
        }
      }
      applyOverrides(g, merged, set, results, trigger);
      const rowsDone = [...g.eventRows, ...g.paramRows].map((r) => results.get(r.row)).filter(Boolean);
      if (rowsDone.length) eventStatus.set(g.event, rowsDone.some((r) => r.status === STATUS.FAILED) ? STATUS.FAILED : STATUS.PASSED);
      if (mark) eventStatus.set(g.event, mark.status);
      eventNoteOnFirstParam(g, mark, results, live);
      continue;
    }

    for (const row of g.paramRows) {
      const upErr = upCheck ? userPropErrors(session, row.param, errs) : [];
      if (upErr.length) {
        set(row, { status: STATUS.FAILED, reason: errorText(upErr[0]), value: '', steps: buildSteps({ event: g.event, finding: `Firebase rejects user property "${row.param}" (error ${upErr[0].code})` }) });
        continue;
      }
      const sentOnEvent = occs.some((o) => (row.level === 'item' ? o.params.items !== undefined : valueOf(o.params, row.param) !== undefined));
      if (global && !sentOnEvent && session.userProps[row.param] !== undefined) {
        const r = checkValue(session.userProps[row.param], row.type, null, ctx, row.param);
        const upValue = showTyped(session.userProps[row.param], typeOfFor(row)(null));
        set(row, r.ok
          ? { status: STATUS.PASSED, reason: '', steps: '', value: upValue }
          : { status: STATUS.FAILED, reason: `${r.reason} (user property)`, steps: buildSteps({ event: g.event, finding: `User property "${row.param}": ${r.reason}` }), value: upValue });
        continue;
      }
      const res = occs.map((occ) => ({ occ, r: checkParam(occ, row, ctx) }));
      const fails = res.filter((x) => !x.r.ok);
      const value = capturedValue(occs, row, global ? session.userProps : {}, itemIndex, typeOfFor(row));
      if (!fails.length) {
        const notSent = res.every((x) => x.r.optionalMissing);
        set(row, { status: STATUS.PASSED, reason: notSent ? OPTIONAL_NOT_SENT : '', steps: '', value });
        continue;
      }
      const reasons = [...new Set(fails.map((x) => x.r.reason))].join('; ');
      const reason = fails.length === res.length ? reasons : `Failed in ${fails.length} of ${res.length} occurrences: ${reasons}`;
      const first = fails[0].occ;
      set(row, {
        status: STATUS.FAILED, reason, value,
        steps: buildSteps({
          event: first.name, occ: first,
          trigger,
          finding: userProps
            ? `User property ${row.param} (sent with "${first.name}"): ${fails[0].r.reason}`
            : `"${first.name}" fires with ${row.param}: ${fails[0].r.reason}`,
        }),
      });
    }

    // Firebase's own errors (firebase_error on the fired events): put each on the row it names.
    const fbErrors = occs.flatMap((o) => firebaseErrorsOf(o).map((e) => ({ ...e, occ: o })));
    const { byRow, unmapped } = mapErrorsToRows(fbErrors, g.paramRows);
    for (const [rowNum, errs] of byRow) {
      const row = g.paramRows.find((r) => r.row === rowNum);
      const prev = results.get(rowNum);
      const text = [...new Set(errs.map(errorText))].join('; ');
      set(row, {
        status: STATUS.FAILED,
        reason: prev?.status === STATUS.FAILED && prev.reason ? `${prev.reason}. ${text}` : text,
        value: prev?.value ?? '',
        steps: buildSteps({ event: g.event, occ: errs[0].occ, trigger, finding: `Firebase flags ${row.param} on "${g.event}" (error ${errs[0].code})` }),
      });
    }
    if (unmapped.length || rejected.length) eventErrors.set(g.event, [...rejected, ...unmapped.map(({ occ, ...e }) => e)]);

    applyOverrides(g, merged, set, results, trigger, occs[0]);

    // Event-level rows (and the event's overall status) roll up the parameter rows and event-wide Firebase errors.
    const failedParams = g.paramRows.filter((r) => results.get(r.row)?.status === STATUS.FAILED).map((r) => r.param);
    const evErrs = eventErrors.get(g.event) ?? [];
    const evaluated = g.paramRows.some((r) => results.has(r.row));
    const status = failedParams.length || evErrs.length ? STATUS.FAILED : evaluated || occs.length ? STATUS.PASSED : null;
    if (status) eventStatus.set(g.event, status);
    // The tester's call on the event as a whole is its status (also for sheets without an event row to carry it).
    if (mark) eventStatus.set(g.event, mark.status);
    const evReason = [
      ...[...new Set(evErrs.map(errorText))],
      failedParams.length ? `${failedParams.length} parameter(s) failed: ${trunc(failedParams.join(', '), 120)}` : '',
    ].filter(Boolean).join('. ');
    for (const row of g.eventRows) {
      if (merged.has(row.row)) continue;
      set(row, status === STATUS.FAILED
        ? { status, reason: evReason, steps: buildSteps({ event: g.event, occ: occs[0], trigger, finding: evErrs.length ? `Firebase reports error ${evErrs[0].code} on "${g.event}"` : undefined }) }
        : { status: STATUS.PASSED, reason: '', steps: '' });
    }
    // No event status row in the sheet: event-wide Firebase errors go on the first parameter row instead.
    if (!g.eventRows.length && evErrs.length && g.paramRows.length) {
      const row = g.paramRows[0];
      if (!merged.has(row.row)) {
        const prev = results.get(row.row);
        const text = `Event: ${[...new Set(evErrs.map(errorText))].join('; ')}`;
        set(row, { ...prev, status: STATUS.FAILED, reason: prev?.status === STATUS.FAILED && prev.reason ? `${prev.reason}. ${text}` : text,
          steps: buildSteps({ event: g.event, occ: occs[0], trigger, finding: `Firebase reports error ${evErrs[0].code} on "${g.event}"` }) });
      }
    }
    eventNoteOnFirstParam(g, mark, results, live);
  }

  // unexpected: worked out on first read only (the CLI and the report use it; the live screen doesn't).
  let unexpected;
  return {
    results, eventStatus, fired, counted, eventErrors, summary: summarize(results),
    get unexpected() { return (unexpected ??= findUnexpected(groups, session)); },
  };
}

/** Results for one fire of an event: one entry per parameter row, plus that fire's overall status. */
export function checkOccurrence(occ, group, ctx = {}) {
  const shown = worstItemIndex(occ, group.paramRows.filter((r) => r.level === 'item'), ctx);
  const itemIndex = () => shown;
  // This is a real fire, so the sheet's own "Not Applicable" doesn't apply (sheetSaysNA): every row is checked.
  const rows = group.paramRows.map((row) => {
    // Global parameters may be set once as a user property (e.g. user_id via setUserId) instead of on each event.
    const up = ctx.global && valueOf(occ.params, row.param) === undefined ? ctx.session?.userProps?.[row.param] : undefined;
    if (up !== undefined) {
      const u = checkValue(up, row.type, null, ctx, row.param);
      return { row: row.row, param: row.param, status: u.ok ? STATUS.PASSED : STATUS.FAILED, reason: u.ok ? 'Set as user property' : `${u.reason} (user property)`, value: String(up) };
    }
    const r = checkParam(occ, row, ctx);
    const reason = r.ok ? (r.optionalMissing ? OPTIONAL_NOT_SENT : '') : r.reason;
    return {
      row: row.row, param: row.param, status: r.ok ? STATUS.PASSED : STATUS.FAILED, reason, value: capturedValue([occ], row, {}, itemIndex),
      items: r.items?.map(({ index, ok: good, reason: why, optionalMissing }) => ({ index, ok: good, reason: why, optionalMissing: !!optionalMissing })),
    };
  });

  // Firebase's own errors on this fire: mark the row they name, keep the rest for the event.
  const fbErrors = firebaseErrorsOf(occ);
  const { byRow } = mapErrorsToRows(fbErrors, group.paramRows);
  for (const r of rows) {
    const errs = byRow.get(r.row);
    if (!errs || r.status === null) continue;
    const text = errs.map(errorText).join('; ');
    r.status = STATUS.FAILED;
    r.reason = r.reason && r.reason !== OPTIONAL_NOT_SENT ? `${r.reason}. ${text}` : text;
    r.firebaseError = true;
  }
  const paramOf = new Map(); // error -> the parameter of the row it was put on
  for (const [rowNum, errs] of byRow) {
    const param = group.paramRows.find((p) => p.row === rowNum).param;
    for (const e of errs) if (!paramOf.has(e)) paramOf.set(e, param);
  }
  const firebaseErrors = fbErrors.map((e) => ({ ...e, param: paramOf.get(e) ?? null }));

  // Item summary for the table header: how many items, and which ones have problems.
  const list = Array.isArray(occ.params.items) ? occ.params.items : null;
  let items = null;
  if (list && (group.paramRows.some((r) => r.level === 'item') || fbErrors.some((e) => e.where.startsWith('items[')))) {
    const issues = new Map();
    const add = (index, problem) => { const at = issues.get(index); if (at) at.push(problem); else issues.set(index, [problem]); };
    for (const r of rows) for (const it of r.items ?? []) {
      if (!it.ok) add(it.index, { param: r.param, reason: it.reason });
    }
    for (const e of fbErrors) {
      const m = /^items\[(\d+)\]$/.exec(e.where);
      if (m) add(Number(m[1]), { param: 'firebase_error', reason: errorText({ ...e, where: 'event' }) });
    }
    items = {
      count: list.length,
      bad: [...issues].sort((a, b) => a[0] - b[0]).map(([index, problems]) => ({ index, label: itemLabel(list[index]), problems })),
    };
  }
  const failed = rows.some((r) => r.status === STATUS.FAILED) || fbErrors.length > 0;
  // Sent but not in the sheet: shown in "Needed by the sheet" with a removal recommendation; the status ignores them.
  // Not for the global group (any event carries it, with that event's own parameters) nor User Properties.
  const extras = occ.userPropsOf || ctx.global || isGlobalGroup(group.event) ? { event: [], item: [] } : extraParamsOf(occ, group, ctx.globalParams);
  return { status: failed ? STATUS.FAILED : STATUS.PASSED, rows, items, firebaseErrors, warnings: occ.warnings ?? [], extras };
}

/**
 * The issues "Needed by the sheet" shows for one fire (item badges, red values), after the tester's marks:
 * Passed / Not Applicable on a row takes it out of every item's problems and of `failed`; Failed on a row the tool
 * passed adds it (item rows: on the items open in the picture, as a mark is per row, not per item).
 * res = checkOccurrence(...); markOf(row number) -> normalized mark or null.
 * Returns { items: { count, bad } | null, failed: Set(event-level parameter names) }.
 */
export function markedIssues(occ, res, markOf = () => null, openItems = [0]) {
  const list = Array.isArray(occ.params?.items) ? occ.params.items : null;
  const issues = new Map((res.items?.bad ?? []).map((b) => [b.index, [...b.problems]]));
  const failed = new Set(res.rows.filter((r) => r.status === STATUS.FAILED && !r.items?.length).map((r) => r.param));
  for (const r of res.rows) {
    const mark = markOf(r.row);
    if (!mark) continue;
    const itemRow = !!r.items?.length;
    if (mark.status === STATUS.PASSED || mark.status === STATUS.NA) {
      for (const [i, problems] of issues) issues.set(i, problems.filter((p) => p.param !== r.param));
      failed.delete(r.param);
    } else if (mark.status === STATUS.FAILED && r.status !== STATUS.FAILED) {
      if (!itemRow) { failed.add(r.param); continue; }
      const reason = mark.note ? `${TESTER_CONSIDERATION}: ${mark.note}` : TESTER_CONSIDERATION;
      for (const i of openItems) {
        if (!list || i >= list.length) continue;
        const problems = issues.get(i) ?? [];
        if (!problems.some((p) => p.param === r.param)) issues.set(i, [...problems, { param: r.param, reason }]);
      }
    }
  }
  const items = res.items || (list && issues.size) ? {
    count: res.items?.count ?? list.length,
    bad: [...issues].filter(([, p]) => p.length).sort((a, b) => a[0] - b[0])
      .map(([index, problems]) => ({ index, label: itemLabel(list?.[index]), problems })),
  } : null;
  return { items, failed };
}

/** A human name for an item, to find it on the phone: item_name, item_id, promotion_name… */
function itemLabel(it) {
  for (const k of ['item_name', 'item_id', 'promotion_name', 'promotion_id', 'creative_name']) {
    if (it?.[k] !== undefined && it[k] !== '') return `${k}: ${it[k]}`;
  }
  return '';
}

/** Row-level overrides plus the tester's marks on the given fires; a Failed mark on any fire wins over a Passed one. */
function mergeOverrides(g, overrides, fireOverrides, occs) {
  const merged = new Map();
  for (const row of [...g.eventRows, ...g.paramRows]) {
    const marks = occs.map((o) => normalizeOverride(fireOverrides[o.id]?.[row.row])).filter(Boolean);
    const o = marks.find((m) => m.status === STATUS.FAILED) ?? marks[0] ?? normalizeOverride(overrides.get(row.row));
    if (o) merged.set(row.row, o);
  }
  return merged;
}

function applyOverrides(g, overrides, set, results, trigger, occ) {
  for (const row of [...g.eventRows, ...g.paramRows]) {
    const o = normalizeOverride(overrides.get(row.row));
    if (!o) continue;
    const prev = results.get(row.row);
    const value = prev?.value ?? (row.param ? '' : undefined);
    const note = o.note;
    // The tester's mark differs from what the tool found: the note says so (tester: true = write it in the report).
    // Passed with nothing found and no note stays blank; the tool never gives Partial / Not Tested / N/A itself.
    const changed = o.status === STATUS.PASSED ? prev?.status === STATUS.FAILED : prev?.status !== o.status || o.status === STATUS.NA;
    const reason = changed ? (note ? `${TESTER_CONSIDERATION}: ${note}` : TESTER_CONSIDERATION) : note;
    const failed = o.status === STATUS.FAILED || o.status === STATUS.PARTIAL_FAILED;
    set(row, {
      // A note on a status the report wouldn't otherwise annotate (e.g. Passed by both) is still written.
      status: o.status, reason, value, tester: changed || (!!note && o.status !== STATUS.FAILED),
      steps: failed ? buildSteps({ event: g.event, occ, trigger, finding: row.param ? `Check ${row.param}: ${note}` : note || undefined }) : '',
    });
  }
}

/**
 * The tester's call on an event (the Event status) for a sheet without an event row: its note goes on the
 * first parameter row, as "Event: <note>", so it still reaches the report's notes column.
 */
export function eventNoteOnFirstParam(g, mark, results, fired = false) {
  const o = normalizeOverride(mark);
  if (g.eventRows.length || !o?.note || !g.paramRows.length) return;
  const row = g.paramRows[0];
  const prev = results.get(row.row);
  if (!prev || sheetSaysNA(row, fired)) return;
  const text = `Event: ${o.note}`;
  const keep = prev.status === STATUS.FAILED || prev.tester ? prev.reason : '';
  results.set(row.row, { ...prev, reason: keep ? `${keep}. ${text}` : text, tester: true });
}

/** Parameter names of the sheet's global groups (they may come on any event, so they are never "extra"). */
export function globalParamsOf(groups) {
  return new Set([...groups.values()].filter((g) => isGlobalGroup(g.event)).flatMap((g) => g.paramRows.map((r) => r.param)));
}

/**
 * Parameters a fire sent that the sheet doesn't list for its event: { event: [names], item: [names] }, in the order
 * sent (item names: across all items). Internal keys (ga_*, gtm.*…), the items array itself (when the sheet has item
 * rows) and global parameters don't count. "Needed by the sheet" shows these with a removal recommendation.
 */
export function extraParamsOf(occ, group, globalParams = new Set()) {
  const specEv = new Set(group.paramRows.filter((r) => r.level !== 'item').map((r) => r.param));
  const specItem = new Set(group.paramRows.filter((r) => r.level === 'item').map((r) => r.param));
  const event = Object.keys(occ.params ?? {}).filter((k) =>
    !isInternalParam(k) && !specEv.has(k) && !globalParams.has(k) && !(k === 'items' && specItem.size));
  const item = new Set();
  // A sheet without item rows: the whole items array is the extra (in `event`), not each key in it.
  if (specItem.size && Array.isArray(occ.params?.items)) {
    for (const it of occ.params.items) {
      if (it && typeof it === 'object') for (const k of Object.keys(it)) if (!specItem.has(k) && !isInternalParam(k)) item.add(k);
    }
  }
  return { event, item: [...item] };
}

function findUnexpected(groups, session) {
  const globalParams = globalParamsOf(groups);
  const out = [];
  const counts = new Map();
  for (const e of session.events) {
    if (e.frame === 'iframe') continue; // pushes from embedded frames are shown, not checked
    const g = groups.get(e.name);
    if (!g) {
      if (isAutoEvent(e)) continue;
      counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
      continue;
    }
    const extra = extraParamsOf(e, g, globalParams);
    for (const k of extra.event) out.push({ kind: 'param', event: e.name, param: k, level: 'event' });
    for (const k of extra.item) out.push({ kind: 'param', event: e.name, param: k, level: 'item' });
  }
  const dedup = new Map();
  for (const u of out) dedup.set(`${u.event}|${u.level}|${u.param}`, u);
  return [
    ...[...counts].map(([event, count]) => ({ kind: 'event', event, param: '', level: '', count })),
    ...dedup.values(),
  ];
}

function summarize(results) {
  const s = { [STATUS.PASSED]: 0, [STATUS.FAILED]: 0 };
  for (const r of results.values()) s[r.status] = (s[r.status] ?? 0) + 1;
  return s;
}
