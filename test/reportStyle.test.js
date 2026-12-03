import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { makeSpec } from './fixtures/makeSpec.js';
import { readSpec } from '../src/specReader.js';
import { Session } from '../src/session.js';
import { evaluate } from '../src/validator.js';
import { writeReport } from '../src/reportWriter.js';
import { cleanReportSettings } from '../src/server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-style-'));
const logFile = fileURLToPath(new URL('./fixtures/logcat.txt', import.meta.url));

/** The sample spec, styled like a Google Sheets export: Roboto Mono text, its own colour rules on QA Status and Notes. */
async function styledSpec(file) {
  await makeSpec(file);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet('Android');
  for (let r = 2; r <= 17; r++) {
    for (const c of ['B', 'C', 'D', 'E']) ws.getCell(`${c}${r}`).font = { name: 'Roboto Mono', size: 9 };
  }
  // Only some notes cells carry the sheet's font; the rest were never styled.
  ws.getCell('H5').font = { name: 'Roboto Mono', size: 9 };
  ws.getCell('H6').font = { name: 'Roboto Mono', size: 9 };
  ws.addConditionalFormatting({
    ref: 'F2:H17',
    rules: [{ type: 'cellIs', operator: 'equal', formulae: ['"Passed"'], priority: 1, style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FF00FF00' } } } }],
  });
  await wb.xlsx.writeFile(file);
}

async function report(name, style, tweak = () => {}) {
  const specFile = path.join(dir, `${name}-spec.xlsx`);
  const out = path.join(dir, `${name}-out.xlsx`);
  await styledSpec(specFile);
  const spec = await readSpec(specFile);
  const session = Session.fromLogFile(logFile);
  const evaluation = evaluate(spec.rows, session, {});
  tweak(evaluation);
  await writeReport({ spec, evaluation, session, out, style });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(out);
  return wb.getWorksheet('Android');
}

test('report text matches the uploaded sheet font when no font is chosen', async () => {
  const ws = await report('match', null);
  // H13 had no font of its own: it gets the column's (Roboto Mono 9), not the viewer's default.
  assert.equal(ws.getCell('H13').font?.name, 'Roboto Mono');
  assert.equal(ws.getCell('H13').font?.size, 9);
  // Status column has no font in the sheet: falls back to the rows' font.
  assert.equal(ws.getCell('F13').font?.name, 'Roboto Mono');
});

test('a chosen font and colours win over the sheet', async () => {
  const style = cleanReportSettings({
    fontName: 'Arial', fontSize: 10,
    colors: { Failed: { fill: '#112233', font: '#ffffff' }, 'Not Applicable': { fill: '#abcdef', font: '#000000' }, 'Not Tested': { fill: '#eeeeee', font: '#333333' } },
  });
  const ws = await report('chosen', style, (ev) => ev.results.set(12, { status: 'Not Applicable', reason: '' }));
  assert.equal(ws.getCell('H13').font?.name, 'Arial');
  assert.equal(ws.getCell('H13').font?.size, 10);
  assert.equal(ws.getCell('F13').font?.name, 'Arial');

  const cfs = ws.conditionalFormattings ?? [];
  // The sheet's own rule no longer covers F, but still covers G:H.
  const sheetRule = cfs.find((c) => c.rules.some((r) => r.style?.fill?.bgColor?.argb === 'FF00FF00'));
  assert.ok(sheetRule, 'rule on other columns survives');
  assert.equal(sheetRule.ref, 'G2:H17');
  const ours = cfs.find((c) => c.ref === 'F2:F17');
  assert.ok(ours, 'QA Status colour rules added');
  assert.deepEqual(ours.rules.map((r) => r.formulae[0]), ['"Passed"', '"Partial Passed"', '"Partial Failed"', '"Failed"', '"Not Applicable"', '"Not Tested"']);
  assert.equal(ours.rules[3].style.fill.bgColor.argb, 'FF112233');
  // Not Applicable cell fill uses the chosen colour.
  assert.equal(ws.getCell('F12').fill?.fgColor?.argb, 'FFABCDEF');
});

test('report settings are checked', () => {
  assert.throws(() => cleanReportSettings({ fontSize: 99 }), /between 6 and 36/);
  assert.throws(() => cleanReportSettings({ colors: { Passed: { fill: 'red', font: '#fff' } } }), /Passed/);
  const d = cleanReportSettings();
  assert.equal(d.fontName, '');
  assert.equal(d.colors['Not Tested'], null);
  assert.equal(d.colors.Passed.fill, 'FF188038');
});
