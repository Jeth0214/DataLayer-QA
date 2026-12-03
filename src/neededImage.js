import { isGlobalGroup, isUserPropsGroup, USER_PROP_HINT } from './specReader.js';
import { paramValue, UNDEFINED_VALUE } from './dataLayer.js';

/**
 * "Needed by the sheet" for one fire of an event, drawn as a PNG for the report's Screenshot column.
 * Same content as the panel on the tester screen (web/app.js neededPayload): only the sheet's parameters,
 * in sheet order, GA4 ecommerce layout for ecommerce events, parameters that were not sent left out. Parameters
 * sent as undefined, null or "" are kept as sent: showing the developer those values is what the QA is for.
 * Drawn on the server so the report never depends on the browser.
 */

const ECOMMERCE_EVENTS = new Set(['add_payment_info', 'add_shipping_info', 'add_to_cart', 'add_to_wishlist', 'begin_checkout',
  'purchase', 'refund', 'remove_from_cart', 'select_item', 'select_promotion', 'view_cart', 'view_item', 'view_item_list', 'view_promotion']);

/**
 * group: { event, paramRows } from groupByEvent. occ: a captured event. userProps: session.userProps.
 * extras: { event, item } from extraParamsOf (validator.js): parameters sent but not in the sheet, added after the
 * sheet's own so the developer sees them (drawn with a "Recommend removal" chip).
 */
export function neededPayload(group, occ, userProps = {}, extras = null) {
  const global = isGlobalGroup(group.event);
  // occ is a real fire, so the sheet's own "Not Applicable" doesn't apply here (see sheetSaysNA).
  const params = group.paramRows;
  // "User Properties" is not an event: only the properties, no event key.
  if (isUserPropsGroup(group.event)) {
    return Object.fromEntries(params.filter((r) => paramValue(occ.params, r.param) !== undefined).map((r) => [r.param, paramValue(occ.params, r.param)]));
  }
  const out = { event: occ.name ?? group.event };
  // Parameters that weren't sent are left out: the parameter table already shows them as missing. Ones sent as
  // undefined / null / "" are kept as is (undefined arrives as UNDEFINED_VALUE, so it is not left out).
  for (const r of params.filter((x) => x.level !== 'item')) {
    const sent = paramValue(occ.params, r.param);
    const v = sent !== undefined ? sent : global ? userProps[r.param] : undefined;
    if (v !== undefined) out[r.param] = v;
  }
  for (const k of extras?.event ?? []) if (!(k in out)) out[k] = occ.params[k];
  const itemRows = params.filter((x) => x.level === 'item');
  const items = Array.isArray(occ.params.items) ? occ.params.items : [];
  if (itemRows.length && items.length) {
    out.items = items.map((it) => {
      const o = Object.fromEntries(itemRows
        .filter((r) => paramValue(it, r.param) !== undefined)
        .map((r) => [r.param, paramValue(it, r.param)]));
      for (const k of extras?.item ?? []) if (it && Object.prototype.hasOwnProperty.call(it, k) && !(k in o)) o[k] = it[k];
      return o;
    });
  }
  const ecommerce = !global && (ECOMMERCE_EVENTS.has(group.event) || group.paramRows.some((r) => r.level === 'item'));
  if (!ecommerce) return out;
  const { event, ...rest } = out;
  return { event, ecommerce: rest };
}

// Light theme of the tester screen (web/style.css).
/** Chip on parameters sent but not in the sheet. Same text on screen (web/app.js). */
export const REMOVAL_CHIP = 'Recommend removal';
const C = { warn: '#8a5300', warnSoft: '#fdecc8', bg: '#ffffff', key: '#142029', str: '#0c7f78', num: '#006fa2', muted: '#5a6b77', fail: '#c0392b', failSoft: '#fbe3e0', soft: '#edf2f5', line: '#d9e2e8' };
const FONT = "Consolas, 'Courier New', monospace";
const SIZE = 13;
const LINE_H = 22;
const INDENT = 22;
const PAD = 16;
const CHAR_W = SIZE * 0.55; // Consolas advance width
const BASE = SIZE * 0.36; // baseline below the line's middle
const SCALE = 3; // drawn at 3x so the text stays sharp when the picture is enlarged
const MAX_CHARS = 90;
const NUM = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isBranch = (v) => v && typeof v === 'object';

const sheetKind = (t) => {
  const s = String(t ?? '').trim().toLowerCase();
  if (/^(number|numeric|int|integer|long|float|double|decimal|currency)$/.test(s)) return 'number';
  if (/^(string|text|str)$/.test(s)) return 'string';
  return null;
};

/**
 * How a value is shown: 'string' (quoted) or 'number'. The Android log line has no types, so: the type
 * Firebase's upload log recorded (hint), else the sheet's Parameter Type, else a guess from the value.
 */
export function kindResolver(group, occ, hint = () => null) {
  const sheet = new Map(group.paramRows.map((r) => [`${r.level === 'item' ? 'item' : 'event'}|${r.param}`, sheetKind(r.rawType ?? r.type)]));
  return (path) => {
    const key = path.slice(path.lastIndexOf('.') + 1);
    const level = /\.items\.\d+\.[^.]+$/.test(path) ? 'item' : 'event';
    const props = isUserPropsGroup(group.event);
    const source = props ? USER_PROP_HINT : occ.name ?? group.event;
    const own = props ? null : occ.types?.[`${level}|${key}`]; // website fires carry their own types
    return own ?? hint(source, level, key) ?? sheet.get(`${level}|${key}`) ?? null;
  };
}

/** One run of text: { text, color, badge? } */
function leaf(v, kind) {
  const s = String(v);
  if (s === '') return { text: '""', color: C.str };
  if (v === UNDEFINED_VALUE) return { text: 'undefined', color: C.fail };
  if (/^(null|undefined)$/.test(s)) return { text: s, color: C.fail };
  if (typeof v === 'boolean' || kind === 'boolean') return { text: s, color: C.num }; // website pushes: real booleans
  if ((kind ?? (NUM.test(s) ? 'number' : 'string')) === 'number' && NUM.test(s)) return { text: s, color: C.num };
  return { text: `"${s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS)}…` : s}"`, color: C.str };
}

/**
 * Lines of the object tree, like the screen. Items not in `openItems` (default: all but the first) are collapsed to
 * "{ N props }". `issues` (item index -> [{ param, reason }]) marks those items with a red "N issues" badge and
 * highlights their failing values; `failed` (event-level parameter names) highlights those values too.
 * `extras` ({ event, item } names sent but not in the sheet) get a muted name and a "Recommend removal" chip.
 */
function treeLines(value, kindAt, { openItems = [0], issues = new Map(), failed = new Set(), extras = null } = {}) {
  const lines = [];
  const open = new Set(openItems);
  const extraEv = new Set(extras?.event ?? []);
  const extraItem = new Set(extras?.item ?? []);
  const isExtra = (key, path) => key !== null && (/\.items\.\d+\.[^.]+$/.test(path)
    ? extraItem.has(key)
    : /^root(\.ecommerce)?\.[^.]+$/.test(path) && extraEv.has(key));
  const chip = [{ text: ' ', color: C.muted }, { text: REMOVAL_CHIP, color: C.warn, badge: C.warnSoft }];
  const walk = (key, v, depth, path) => {
    const extra = isExtra(key, path);
    const label = key === null ? [] : [{ text: key, color: extra ? C.muted : C.key }, { text: ': ', color: C.muted }];
    const tail = extra ? chip : [];
    if (!isBranch(v)) {
      const inItem = /\.items\.(\d+)\.[^.]+$/.exec(path);
      const bad = inItem
        ? (issues.get(Number(inItem[1])) ?? []).some((p) => p.param === key)
        : key !== null && failed.has(key);
      const run = leaf(v, kindAt(path));
      lines.push({ depth, runs: [...(bad ? [{ text: key, color: C.fail }, { text: ': ', color: C.muted }] : label), bad ? { ...run, badge: C.failSoft } : run, ...tail] });
      return;
    }
    const arr = Array.isArray(v);
    const entries = arr ? v.map((x, i) => [i, x]) : Object.entries(v);
    const item = /\.items\.(\d+)$/.exec(path);
    const problems = item ? issues.get(Number(item[1])) : null;
    const flag = problems?.length ? [{ text: ' ', color: C.muted }, { text: `${problems.length} issue${problems.length === 1 ? '' : 's'}`, color: '#ffffff', badge: C.fail }] : [];
    if (item && !open.has(Number(item[1]))) {
      lines.push({ depth, runs: [...label, { text: arr ? `[ ${entries.length} items ]` : `{ ${entries.length} props }`, color: C.muted, badge: C.soft }, ...flag, ...tail] });
      return;
    }
    lines.push({ depth, runs: [...label, { text: arr ? '[' : '{', color: C.muted }, ...flag, ...tail] });
    for (const [k, x] of entries) walk(arr ? null : k, x, depth + 1, `${path}.${k}`);
    lines.push({ depth, runs: [{ text: arr ? ']' : '}', color: C.muted }] });
  };
  walk(null, value, 0, 'root');
  return lines;
}

/** SVG of the panel; caption = a muted first line naming the event and fire. marks: see treeLines. */
export function neededSvg(payload, caption = '', kindAt = () => null, marks = {}) {
  const lines = treeLines(payload, kindAt, marks);
  const top = caption ? PAD + LINE_H + 6 : PAD;
  const widthOf = (l) => l.depth * INDENT + l.runs.reduce((w, r) => w + r.text.length * CHAR_W + (r.badge ? 10 : 0), 0);
  const width = Math.ceil(Math.max(320, caption.length * CHAR_W, ...lines.map(widthOf)) + PAD * 2);
  const height = top + lines.length * LINE_H + PAD;
  const parts = [`<rect width="100%" height="100%" fill="${C.bg}"/>`];
  if (caption) {
    parts.push(`<text x="${PAD}" y="${PAD + LINE_H / 2 + BASE}" font-family="${xml(FONT)}" font-size="${SIZE - 1}" fill="${C.muted}" xml:space="preserve">${xml(caption)}</text>`);
    parts.push(`<line x1="${PAD}" x2="${width - PAD}" y1="${PAD + LINE_H + 2}" y2="${PAD + LINE_H + 2}" stroke="${C.line}"/>`);
  }
  lines.forEach((l, i) => {
    const y = top + i * LINE_H + LINE_H / 2;
    for (let d = 1; d <= l.depth; d++) {
      const gx = PAD + (d - 1) * INDENT + 5;
      parts.push(`<line x1="${gx}" x2="${gx}" y1="${y - LINE_H / 2}" y2="${y + LINE_H / 2}" stroke="${C.line}" stroke-dasharray="1 2"/>`);
    }
    let x = PAD + l.depth * INDENT;
    for (const r of l.runs) {
      const w = r.text.length * CHAR_W;
      if (r.badge) {
        parts.push(`<rect x="${x}" y="${y - LINE_H / 2 + 3}" width="${w + 10}" height="${LINE_H - 6}" rx="3" fill="${r.badge}"/>`);
        x += 5;
      }
      parts.push(`<text x="${x}" y="${y + BASE}" font-family="${xml(FONT)}" font-size="${SIZE}" fill="${r.color}" xml:space="preserve">${xml(r.text)}</text>`);
      x += w + (r.badge ? 5 : 0);
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width * SCALE}" height="${height * SCALE}" viewBox="0 0 ${width} ${height}">${parts.join('')}</svg>`;
}

/** PNG buffer of the "Needed by the sheet" panel. */
/** hint(event, level, param) -> 'string' | 'number' | null: the session's types from Firebase's upload log. */
/** openItems / issues / failed: which items are open and what is marked (see treeLines). */
export async function neededPng(group, occ, { userProps = {}, caption = '', hint, openItems, issues, failed, extras = null } = {}) {
  const { default: sharp } = await import('sharp');
  const svg = neededSvg(neededPayload(group, occ, userProps, extras), caption, kindResolver(group, occ, hint), { openItems, issues, failed, extras });
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const SIDE_GAP = 24;

/** The "Needed by the sheet" picture is drawn at 3x: shrunk to half at most, its text stays sharp. */
const MIN_CODE_SCALE = 0.5;

/**
 * The tester's screenshot (left) and the "Needed by the sheet" picture (right) as one PNG, for the report's
 * Screenshot cell. The screenshot keeps its size. The code is shrunk only to fit the screenshot's height, and never
 * below half: very long code makes the picture taller instead of unreadable. Both are top-aligned on white.
 */
export async function sideBySidePng(shotFile, neededBuffer) {
  const { default: sharp } = await import('sharp');
  const shot = await sharp(shotFile).png().toBuffer({ resolveWithObject: true });
  const needMeta = await sharp(neededBuffer).metadata();
  const scale = Math.min(1, Math.max(shot.info.height / needMeta.height, MIN_CODE_SCALE));
  const need = scale === 1
    ? await sharp(neededBuffer).png().toBuffer({ resolveWithObject: true })
    : await sharp(neededBuffer).resize({ height: Math.round(needMeta.height * scale) }).png().toBuffer({ resolveWithObject: true });
  const height = Math.max(shot.info.height, need.info.height);
  return sharp({ create: { width: shot.info.width + SIDE_GAP + need.info.width, height, channels: 3, background: C.bg } })
    .composite([{ input: shot.data, left: 0, top: 0 }, { input: need.data, left: shot.info.width + SIDE_GAP, top: 0 }])
    .png()
    .toBuffer();
}
