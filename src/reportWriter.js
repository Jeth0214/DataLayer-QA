import fs from 'node:fs';
import { STATUS } from './validator.js';
import { readCellImages } from './cellImages.js';

const NOT_APPLICABLE_TEXT = 'Not Applicable';
const NOT_TESTED_TEXT = 'Not Tested';

/**
 * Report look the tester can change in Report settings. Empty font name/size: match the uploaded sheet.
 * Colours are ARGB. A status set to null gets no colour rule (keeps the sheet's default, e.g. white).
 */
export const DEFAULT_STYLE = Object.freeze({
  fontName: '',
  fontSize: null,
  colors: Object.freeze({
    [STATUS.PASSED]: Object.freeze({ fill: 'FF188038', font: 'FFFFFFFF' }),
    // Partial statuses: set by hand in the sheet's dropdown, coloured here since the report replaces the sheet's rules.
    'Partial Passed': Object.freeze({ fill: 'FFD4EDBC', font: 'FF11734B' }),
    'Partial Failed': Object.freeze({ fill: 'FFFFCFC9', font: 'FFB10202' }),
    [STATUS.FAILED]: Object.freeze({ fill: 'FFC00000', font: 'FFFFFFFF' }),
    [NOT_APPLICABLE_TEXT]: Object.freeze({ fill: 'FFFFE599', font: 'FF000000' }),
    [NOT_TESTED_TEXT]: null,
  }),
});

function colNum(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}
function colLetters(n) {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/**
 * Takes one column out of the sheet's own conditional-format rules, so the report's QA Status colours are
 * the only ones on it. A rule over several columns keeps working on the others (its range is split around it).
 */
function dropConditionalFormat(ws, col) {
  const kept = [];
  for (const cf of ws.conditionalFormattings ?? []) {
    const parts = [];
    for (const range of String(cf.ref ?? '').split(/\s+/).filter(Boolean)) {
      const m = /^\$?([A-Z]+)(\$?\d*)(?::\$?([A-Z]+)(\$?\d*))?$/i.exec(range);
      if (!m) { parts.push(range); continue; }
      const a = colNum(m[1]);
      const b = m[3] ? colNum(m[3]) : a;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      if (col < lo || col > hi) { parts.push(range); continue; }
      const r1 = (m[2] ?? '').replace('$', '');
      const r2 = (m[4] || m[2] || '').replace('$', '');
      const span = (x, y) => (x === y && r1 === r2 ? `${colLetters(x)}${r1}` : `${colLetters(x)}${r1}:${colLetters(y)}${r2}`);
      if (lo < col) parts.push(span(lo, col - 1));
      if (col < hi) parts.push(span(col + 1, hi));
    }
    if (parts.length) kept.push({ ...cf, ref: parts.join(' ') });
  }
  ws.conditionalFormattings = kept;
}

/** Most common value among a list (ignores empty ones), or undefined. */
function mostCommon(values) {
  const counts = new Map();
  for (const v of values) if (v !== undefined && v !== null && v !== '') counts.set(v, (counts.get(v) ?? 0) + 1);
  let best;
  let n = 0;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best;
}

/**
 * Font the uploaded sheet uses in a column's data rows: the most common font name/size there, else the most
 * common one in the other cells of those rows. Cells the sheet never styled otherwise show in the viewer's
 * default font (Arial in Google Sheets), which stands out next to the sheet's own text.
 */
function sheetFont(ws, col, first, last) {
  const inCol = [];
  const inRows = [];
  for (let r = first; r <= last; r++) {
    const row = ws.getRow(r);
    row.eachCell({ includeEmpty: false }, (cell, c) => (c === col ? inCol : inRows).push(cell.font));
    const own = row.getCell(col);
    if (own.value === null || own.value === undefined) inCol.push(own.font); // styled but empty cells count too
  }
  const pick = (fonts) => ({ name: mostCommon(fonts.map((f) => f?.name)), size: mostCommon(fonts.map((f) => f?.size)) });
  const a = pick(inCol);
  const b = pick(inRows);
  return { name: a.name ?? b.name, size: a.size ?? b.size };
}

/** Report style with every missing field filled from DEFAULT_STYLE. */
function resolveStyle(style) {
  const colors = { ...DEFAULT_STYLE.colors };
  for (const [k, v] of Object.entries(style?.colors ?? {})) if (k in colors) colors[k] = v ?? null;
  return {
    fontName: String(style?.fontName ?? '').trim(),
    fontSize: Number(style?.fontSize) > 0 ? Number(style.fontSize) : null,
    colors,
  };
}

/**
 * Sets one style property on one cell only. Cells read from a sheet share style objects with every cell of
 * the same format, so `cell.fill = …` would also colour all of those (e.g. a Not Applicable fill spreading
 * over the notes columns). Giving the cell its own copy of the style first keeps the change on that cell.
 */
const setStyle = (cell, key, value) => { cell.style = { ...cell.style, [key]: value }; };
const wrap = (cell) => setStyle(cell, 'alignment', { ...(cell.alignment ?? {}), wrapText: true, vertical: 'top' });

function replaceSheet(wb, name) {
  const old = wb.getWorksheet(name);
  if (old) wb.removeWorksheet(old.id);
  return wb.addWorksheet(name);
}

function addTable(ws, columns, rows) {
  ws.columns = columns.map(([header, key, width]) => ({ header, key, width }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const r of rows) ws.addRow(r).eachCell((c) => wrap(c));
}

const PT_TO_PX = 96 / 72;
const PHONE_MAX_WIDTH = 1080; // full phone resolution: stays sharp when enlarged in Google Sheets
const BOTH_MAX_WIDTH = 2400; // screenshot + "Needed by the sheet" picture side by side

/**
 * Picture as embedded in the report. It is shown small in the cell but kept at full resolution, so it
 * stays sharp when enlarged. "Needed by the sheet" pictures (text) stay lossless PNG; phone screenshots
 * become a high-quality JPEG to keep the file size reasonable. The original PNG if sharp isn't available.
 */
async function thumbnail(file) {
  try {
    const { default: sharp } = await import('sharp');
    if (/-needed\.png$/i.test(file)) {
      const buffer = fs.readFileSync(file);
      const { width, height } = await sharp(buffer).metadata();
      return { buffer, extension: 'png', ratio: height / width };
    }
    // Screenshot + "Needed by the sheet" side by side: lossless so the text stays sharp, width capped for size.
    if (/-both\.png$/i.test(file)) {
      const { data, info } = await sharp(file).resize({ width: BOTH_MAX_WIDTH, withoutEnlargement: true })
        .png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
      return { buffer: data, extension: 'png', ratio: info.height / info.width };
    }
    // Website full-page screenshots can be very tall: capped so the JPEG stays within its size limits.
    const img = sharp(file).resize({ width: PHONE_MAX_WIDTH, height: 12000, fit: 'inside', withoutEnlargement: true });
    const { data, info } = await img.jpeg({ quality: 90, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    return { buffer: data, extension: 'jpeg', ratio: info.height / info.width };
  } catch {
    const buffer = fs.readFileSync(file);
    const ratio = buffer.readUInt32BE(20) / buffer.readUInt32BE(16); // PNG IHDR height / width
    return { buffer, extension: 'png', ratio: ratio || 2.17 };
  }
}

/** Top-left row/column (0-based) of a picture placed on the sheet, or -1 if exceljs internals differ. */
const anchor = (m, k) => Math.floor(m.range?.tl?.[`native${k}`] ?? m.range?.tl?.[k.toLowerCase()] ?? -1);

const EMU_PER_PX = 9525;
const PAD_PX = 4;
const MIN_BLOCK_PX = 140; // smallest picture area worth showing; short blocks are made taller

const colPx = (ws, c) => Math.round((ws.getColumn(c).width ?? 8.43) * 7 + 5);
const rowPx = (ws, r) => (ws.getRow(r).height ?? ws.properties?.defaultRowHeight ?? 15) * PT_TO_PX;

/** Merged range (1-based, inclusive) that contains a cell, or null. */
function mergeAt(ws, row, col) {
  for (const m of Object.values(ws._merges ?? {})) {
    const { top, left, bottom, right } = m.model ?? m;
    if (row >= top && row <= bottom && col >= left && col <= right) return { top, left, bottom, right };
  }
  return null;
}

/**
 * The cell area an event's screenshot goes in: the Screenshot cell merged over the event's parameter rows
 * (the usual sheet layout), else those rows of the column. The grey event-header row is left alone unless
 * the event has no parameter rows.
 */
function shotBlock(ws, col, rows) {
  const params = rows.filter((r) => r.param).map((r) => r.row);
  const use = params.length ? params : rows.map((r) => r.row);
  const top = Math.min(...use);
  return mergeAt(ws, top, col) ?? { top, left: col, bottom: Math.max(...use), right: col };
}

/**
 * Places a picture so it sits inside a cell block: scaled to fit with a small margin, centred, and anchored
 * to the cells so it moves and sizes with them. (Pictures placed *in* a cell the Excel way show as #VALUE!
 * once imported into Google Sheets, so the report fits them over the cell instead.)
 */
function placeInBlock(workbook, ws, block, { buffer, extension, ratio }) {
  let width = 0;
  for (let c = block.left; c <= block.right; c++) width += colPx(ws, c);
  let height = 0;
  for (let r = block.top; r <= block.bottom; r++) height += rowPx(ws, r);
  if (height < MIN_BLOCK_PX) {
    const last = ws.getRow(block.bottom);
    last.height = (rowPx(ws, block.bottom) + MIN_BLOCK_PX - height) / PT_TO_PX;
    height = MIN_BLOCK_PX;
  }
  const scale = Math.min((width - 2 * PAD_PX), (height - 2 * PAD_PX) / ratio);
  const w = Math.max(1, Math.floor(scale));
  const h = Math.max(1, Math.floor(scale * ratio));
  // Exact top-left offset (EMU) from the block's first cell, walking columns/rows the offset crosses.
  let x = (width - w) / 2;
  let c = block.left;
  while (c < block.right && x >= colPx(ws, c)) x -= colPx(ws, c++);
  let y = (height - h) / 2;
  let r = block.top;
  while (r < block.bottom && y >= rowPx(ws, r)) y -= rowPx(ws, r++);
  const id = workbook.addImage({ buffer, extension });
  ws.addImage(id, {
    tl: { nativeCol: c - 1, nativeColOff: Math.round(x * EMU_PER_PX), nativeRow: r - 1, nativeRowOff: Math.round(y * EMU_PER_PX) },
    ext: { width: w, height: h },
    editAs: 'oneCell',
  });
}

const ratioOf = async (buffer) => {
  try {
    const { default: sharp } = await import('sharp');
    const { width, height } = await sharp(buffer).metadata();
    return height / width;
  } catch { return 2.17; }
};

/** Supporting tabs added after the main sheet when `extraSheets` is on. */
const EXTRA_SHEETS = ['QA Run Info', 'QA Raw Events', 'QA Unexpected'];

/**
 * Writes results into the spec workbook and saves it to `out`.
 * - QA Status: Passed / Failed (keeps the sheet's dropdown and cell fills; adds conditional-formatting
 *   colour rules only if the sheet has none of its own on that column)
 * - Received Value: the value actually captured (Parameter Value is the team's own column and left as is)
 * - Auditors Notes: the reason (Failed rows)
 * - Screenshot: one picture per event (`shots`: event -> image file), in the sheet's Screenshot column
 *   (older reports call it "Steps to Reproduce") or a new one at the end.
 * Only the rows of `rewritten` events are touched (default: events with results). Everything else keeps
 * what the uploaded sheet already had, including its pictures, so earlier QA work carries over.
 */
export async function writeReport({ spec, evaluation, session, runInfo = {}, out, keepImages = false, shots = null, rewritten = null, style = null, extraSheets = true }) {
  const { workbook, worksheet: ws, headerRow, cols } = spec;
  const { results, unexpected, summary } = evaluation;
  const look = resolveStyle(style);
  const naColor = look.colors[NOT_APPLICABLE_TEXT];
  const firstData = headerRow + 1;
  const lastData = spec.rows.length ? Math.max(...spec.rows.map((r) => r.row)) : headerRow;
  // Font for the cells the report writes: the one chosen in Report settings, else the sheet's own in that column.
  const fontCache = new Map();
  const fontFor = (col) => {
    if (!fontCache.has(col)) {
      const sheet = look.fontName && look.fontSize ? {} : sheetFont(ws, col, firstData, lastData);
      fontCache.set(col, { name: look.fontName || sheet.name, size: look.fontSize ?? sheet.size });
    }
    return fontCache.get(col);
  };
  const applyFont = (cell, col) => {
    const { name, size } = fontFor(col);
    if (!name && !size) return;
    setStyle(cell, 'font', { ...(cell.font ?? {}), ...(name ? { name } : {}), ...(size ? { size } : {}) });
  };
  const eventOf = new Map(spec.rows.map((r) => [r.row, r.event]));
  const events = rewritten ?? new Set([...results.keys()].map((n) => eventOf.get(n)));
  const rewrittenRows = new Set(spec.rows.filter((r) => events.has(r.event)).map((r) => r.row));

  // Screenshot column: the sheet's own (renamed back from "Steps to Reproduce"), else a new one at the end.
  const shotCol = cols.steps ?? Math.max(...Object.values(cols)) + 1;
  const hdr = ws.getRow(headerRow).getCell(shotCol);
  if (cols.steps || shots?.size) {
    hdr.value = 'Screenshot';
    if (!cols.steps) {
      setStyle(hdr, 'font', { bold: true });
      setStyle(hdr, 'alignment', { horizontal: 'center', vertical: 'middle' });
    }
    if (shots?.size && (ws.getColumn(shotCol).width ?? 0) < 26) ws.getColumn(shotCol).width = 26;
  }
  // Pictures placed *in* Screenshot cells by Excel (exceljs sees those cells only as #VALUE!): kept ones are
  // re-placed over their cell below, and every #VALUE! left from them is cleared.
  const keptInCell = [];
  if (cols.steps) {
    const inCell = spec.file ? await readCellImages(fs.readFileSync(spec.file), ws.name) : new Map();
    for (let n = headerRow + 1; n <= ws.rowCount; n++) {
      const cell = ws.getRow(n).getCell(shotCol);
      const old = inCell.get(cell.address);
      if (old && !rewrittenRows.has(n)) keptInCell.push({ row: n, ...old });
      if (old || cell.value?.error === '#VALUE!') cell.value = null;
    }
    // Old floating pictures / steps text on rewritten events make way for the new screenshot; others stay.
    if (!keepImages) {
      try {
        ws._media = (ws._media ?? []).filter((m) => !(anchor(m, 'Col') === shotCol - 1 && rewrittenRows.has(anchor(m, 'Row') + 1)));
      } catch { /* leave images if exceljs internals differ */ }
    }
    for (const n of rewrittenRows) ws.getRow(n).getCell(shotCol).value = null;
  }

  for (const [rowNum, r] of results) {
    const row = ws.getRow(rowNum);
    const statusCell = row.getCell(cols.status);
    statusCell.value = r.status;
    applyFont(statusCell, cols.status);
    // Not Applicable: its own cell fill too, so it shows even where conditional formatting isn't applied.
    if (r.status === NOT_APPLICABLE_TEXT && naColor) setStyle(statusCell, 'fill', { type: 'pattern', pattern: 'solid', fgColor: { argb: naColor.fill } });

    // Parameter Value holds the team's sample values and is never touched.
    if (cols.received && r.value !== undefined) {
      const received = row.getCell(cols.received);
      received.value = r.value || null;
      applyFont(received, cols.received);
    }

    const notes = row.getCell(cols.notes);
    // Failed rows: the reason. Passed / Not Applicable rows stay blank unless the tester overrode the tool's result.
    notes.value = r.status === STATUS.FAILED || r.tester
      ? r.reason || null
      : null;
    applyFont(notes, cols.notes);
    wrap(notes);
  }

  // QA Status colours from Report settings replace the sheet's own colour rules on that column.
  const palette = Object.entries(look.colors).filter(([, c]) => c?.fill || c?.font).map(([text, c]) => ({ text, ...c }));
  if (spec.rows.length) {
    dropConditionalFormat(ws, cols.status);
    const letter = ws.getColumn(cols.status).letter;
    if (palette.length) ws.addConditionalFormatting({
      ref: `${letter}${firstData}:${letter}${lastData}`,
      rules: palette.map(({ text, fill, font }, i) => ({
        type: 'cellIs',
        operator: 'equal',
        formulae: [`"${text}"`],
        priority: i + 1,
        style: {
          // In conditional-format (dxf) styles the visible solid colour is bgColor.
          ...(fill ? { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: fill } } } : {}),
          ...(font ? { font: { color: { argb: font } } } : {}),
        },
      })),
    });
  }

  for (const [event, file] of shots ?? []) {
    const rows = spec.rows.filter((r) => r.event === event);
    if (!file || !fs.existsSync(file) || !rows.length) continue;
    placeInBlock(workbook, ws, shotBlock(ws, shotCol, rows), await thumbnail(file));
  }
  for (const { row, buffer, extension } of keptInCell) {
    placeInBlock(workbook, ws, mergeAt(ws, row, shotCol) ?? { top: row, left: shotCol, bottom: row, right: shotCol }, { buffer, extension, ratio: await ratioOf(buffer) });
  }

  // The supporting tabs are optional. Without them, any copies left from an earlier report are removed too,
  // so the file holds only the main sheet.
  if (!extraSheets) {
    for (const name of EXTRA_SHEETS) {
      const old = workbook.getWorksheet(name);
      if (old) workbook.removeWorksheet(old.id);
    }
    await workbook.xlsx.writeFile(out);
    return;
  }

  const info = replaceSheet(workbook, 'QA Run Info');
  addTable(info, [['Field', 'k', 28], ['Value', 'v', 70]], [
    ...Object.entries(runInfo).map(([k, v]) => ({ k, v: String(v ?? '') })),
    { k: 'Session started', v: session.startedAt },
    { k: 'Session ended', v: session.endedAt ?? new Date().toISOString() },
    { k: 'Events captured', v: String(session.events.length) },
    ...Object.entries(summary).map(([k, v]) => ({ k: `Rows ${k}`, v: String(v) })),
    ...session.labels.map((l) => ({ k: `Tester label @ ${l.at}`, v: l.text })),
  ]);

  const raw = replaceSheet(workbook, 'QA Raw Events');
  addTable(raw, [
    ['#', 'id', 6], ['Time', 'time', 20], ['Event', 'name', 26], ['Origin', 'origin', 8],
    ['Screen trail', 'trail', 40], ['Params (JSON)', 'params', 100], ['Parse issue', 'err', 30],
  ], session.events.map((e) => ({
    id: e.id, time: e.time, name: e.name, origin: e.origin ?? '', trail: (e.trail ?? []).join(' → '),
    params: JSON.stringify(e.params), err: e.parseError ?? '',
  })));

  const unx = replaceSheet(workbook, 'QA Unexpected');
  addTable(unx, [['Type', 'kind', 18], ['Event', 'event', 28], ['Parameter', 'param', 28], ['Level', 'level', 10], ['Count', 'count', 8]],
    unexpected.map((u) => ({ ...u, kind: u.kind === 'event' ? 'Event not in spec' : 'Param not in spec', count: u.count ?? '' })));

  await workbook.xlsx.writeFile(out);
}
