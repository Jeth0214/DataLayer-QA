import ExcelJS from 'exceljs';

const HEADER_MATCHERS = {
  event: /^event\s*name/,
  param: /^param(eter)?\s*name/,
  value: /^param(eter)?\s*value/, // the team's sample values: read-only for the tool
  received: /^received\s*value/,  // the value the app actually sent: written by the tool
  type: /^param(eter)?\s*type/,
  level: /^param(eter)?\s*level/,
  description: /^description/,
  trigger: /^event\s*trigger/,
  status: /^(qa\s*)?status/,
  steps: /^(screenshot|steps\s*to\s*reproduce)/,
  notes: /notes?$/,
};

/** Splits an Event Trigger cell into steps, dropping bullets / numbering. */
export function parseTriggerSteps(text) {
  return (text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[•\-*·▪◦●○■□➤>]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

function cellText(cell) {
  const v = cell?.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
    if ('text' in v) return String(v.text ?? '');
    if ('result' in v) return String(v.result ?? '');
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v);
}

const firstLine = (s) => s.split(/\r?\n/)[0].trim().toLowerCase();
const clean = (s) => s.replace(/^\s*\*\s*/, '').trim();

function findHeader(ws) {
  const maxScan = Math.min(ws.rowCount, 15);
  for (let r = 1; r <= maxScan; r++) {
    const cols = {};
    ws.getRow(r).eachCell({ includeEmpty: false }, (cell, c) => {
      const t = firstLine(cellText(cell));
      for (const [key, re] of Object.entries(HEADER_MATCHERS)) if (!(key in cols) && re.test(t)) { cols[key] = c; break; }
    });
    if (cols.event && cols.param) return { headerRow: r, cols };
  }
  return null;
}

function normalizeType(t) {
  const s = (t || '').trim().toLowerCase();
  if (!s) return null;
  if (/^(string|text|str)$/.test(s)) return 'string';
  if (/^(number|numeric|int|integer|long|float|double|decimal|currency)$/.test(s)) return 'number';
  if (/^(date|datetime|timestamp)$/.test(s)) return 'date';
  if (/^(array|list|items|array of objects)$/.test(s)) return 'array';
  if (/^(bool|boolean)$/.test(s)) return 'boolean';
  return null;
}

export const isNotApplicable = (s) => /^(not\s*applicable|n\/?a)$/i.test((s || '').trim());
/**
 * The uploaded sheet's "Not Applicable" (e.g. from an earlier QA round) only stands while the event has not fired.
 * Once a fire counts, the row is checked the normal way: finding out is the purpose of the QA.
 */
export const sheetSaysNA = (row, fired) => !fired && isNotApplicable(row?.existingStatus);
export const isGlobalGroup = (event) => /global/i.test(event || '');
/**
 * Optional "User Properties" event in the sheet: one row per Firebase user property. Not a real event: the
 * properties travel with every event, so each captured event is a fire of this group (see Session.occurrencesFor).
 */
export const isUserPropsGroup = (event) => /^user\s*propert(y|ies)$/i.test((event || '').trim());
/** Key the session's type hints for user properties are stored under (hint('user_property', 'event', name)). */
export const USER_PROP_HINT = 'user_property';

/**
 * Reads the QA spreadsheet.
 * Returns { workbook, worksheet, headerRow, cols, rows } where rows are
 * { row, event, param|null, type, level, existingStatus, existingNote, isCustom }.
 * param === null marks an event-level status row (no parameter on that row).
 */
export async function readSpec(path, { sheet } = {}) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  let worksheet = null, header = null;
  const sheets = sheet ? [workbook.getWorksheet(sheet)].filter(Boolean) : workbook.worksheets;
  if (sheet && !sheets.length) throw new Error(`Sheet "${sheet}" not found. Sheets: ${workbook.worksheets.map((w) => w.name).join(', ')}`);
  for (const ws of sheets) {
    header = findHeader(ws);
    if (header) { worksheet = ws; break; }
  }
  if (!worksheet) throw new Error('Could not find a header row with "Event Name" and "Parameter Name" columns.');
  const { headerRow, cols } = header;
  for (const k of ['status', 'notes']) if (!cols[k]) throw new Error(`Missing "${k === 'status' ? 'QA Status' : 'Auditors Notes'}" column.`);

  const raw = [];
  for (let r = headerRow + 1; r <= worksheet.rowCount; r++) {
    const row = worksheet.getRow(r);
    const get = (k) => (cols[k] ? cellText(row.getCell(cols[k])).trim() : '');
    const eventText = get('event');
    const paramText = get('param');
    const status = get('status');
    if (!eventText && !paramText && !status) continue;
    raw.push({
      row: r,
      eventText: clean(eventText),
      eventCustom: eventText.trim().startsWith('*'),
      // Leading * = non-GA4 (just stripped). Trailing * = optional: passes when not sent.
      param: paramText ? clean(paramText).replace(/\s*\*\s*$/, '') : null,
      isCustom: paramText.trim().startsWith('*'),
      optional: /\*\s*$/.test(paramText),
      type: normalizeType(get('type')),
      rawType: get('type'),
      level: /item/i.test(get('level')) ? 'item' : 'event',
      description: get('description'),
      trigger: cols.trigger ? cellText(row.getCell(cols.trigger)) : '',
      existingStatus: status,
      existingNote: get('notes'),
    });
  }

  // Resolve event names: merged cells already return the master value; otherwise forward-fill.
  // A row with no event name and no parameter (separator/status row) belongs to the next event below it.
  const rows = [];
  const triggers = new Map(); // event -> steps[] (first non-empty Event Trigger cell of the event)
  let current = null;
  for (let i = 0; i < raw.length; i++) {
    const x = raw[i];
    let event = x.eventText || null;
    if (!event && !x.param) {
      const next = raw.slice(i + 1).find((y) => y.eventText);
      event = next?.eventText ?? null;
      current = null;
    } else if (!event) {
      event = current;
    }
    if (x.eventText) current = x.eventText;
    if (!event) continue;
    if (!triggers.get(event)?.length) {
      const steps = parseTriggerSteps(x.trigger);
      if (steps.length) triggers.set(event, steps);
    }
    rows.push({
      row: x.row, event, param: x.param, type: x.type, rawType: x.rawType, level: x.level,
      description: x.description, existingStatus: x.existingStatus, existingNote: x.existingNote, isCustom: x.isCustom, optional: x.optional,
    });
  }
  return { workbook, worksheet, headerRow, cols, rows, triggers, file: path };
}

/** Groups spec rows by event name, preserving sheet order. */
export function groupByEvent(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.event)) map.set(r.event, { event: r.event, eventRows: [], paramRows: [] });
    (r.param ? map.get(r.event).paramRows : map.get(r.event).eventRows).push(r);
  }
  return map;
}
