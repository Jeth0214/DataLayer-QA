// The uploaded sheet's "Not Applicable" (from an earlier QA round) only stands while the event has not fired.
// Once it fires, its rows are checked, drawn and reported the normal way.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeFrameworkSpec, frameworkLog, selectPromotionLog } from './fixtures/makeFrameworkSpec.js';
import { readSpec, groupByEvent, sheetSaysNA } from '../src/specReader.js';
import { Session } from '../src/session.js';
import { evaluate, checkOccurrence } from '../src/validator.js';
import { neededPayload } from '../src/neededImage.js';
import { createQaServer } from '../src/server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sheet-na-'));
const specFile = path.join(dir, 'framework.xlsx');
// select_promotion is rows 10-15 in the fixture: all marked Not Applicable by an earlier round.
const SP_ROWS = [10, 11, 12, 13, 14, 15];
const preset = Object.fromEntries(SP_ROWS.map((n) => [`H${n}`, 'Not Applicable']));

async function readSnapshot(base) {
  await new Promise((r) => setTimeout(r, 50));
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
}

test('sheetSaysNA: only while the event has not fired', () => {
  assert.equal(sheetSaysNA({ existingStatus: 'Not Applicable' }, false), true);
  assert.equal(sheetSaysNA({ existingStatus: 'N/A' }, false), true);
  assert.equal(sheetSaysNA({ existingStatus: 'Not Applicable' }, true), false);
  assert.equal(sheetSaysNA({ existingStatus: 'Passed' }, false), false);
});

test('evaluate / checkOccurrence / neededPayload: sheet N/A rows are checked once the event fires', async () => {
  await makeFrameworkSpec(specFile, preset);
  const spec = await readSpec(specFile);
  for (const n of SP_ROWS) assert.equal(spec.rows.find((r) => r.row === n).existingStatus, 'Not Applicable');

  // Not fired: the sheet's N/A stands, no result is written over it.
  const quiet = new Session();
  frameworkLog.forEach((l) => quiet.feedLine(l));
  const before = evaluate(spec.rows, quiet, { triggers: spec.triggers });
  for (const n of SP_ROWS) assert.equal(before.results.has(n), false, `row ${n} kept as the sheet's N/A`);
  assert.equal(before.counted.get('select_promotion'), 0);

  // Fired: checked the normal way (the fixture's fire has no creative_slot).
  const session = new Session();
  frameworkLog.forEach((l) => session.feedLine(l));
  selectPromotionLog.forEach((l) => session.feedLine(l));
  const ev = evaluate(spec.rows, session, { triggers: spec.triggers });
  assert.equal(ev.counted.get('select_promotion'), 1);
  assert.equal(ev.results.get(10).status, 'Passed');
  assert.equal(ev.results.get(13).status, 'Failed');
  assert.equal(ev.results.get(13).reason, 'Parameter is Missing');
  assert.equal(ev.eventStatus.get('select_promotion'), 'Failed');

  const group = groupByEvent(spec.rows).get('select_promotion');
  const occ = session.occurrencesFor('select_promotion')[0];
  const one = checkOccurrence(occ, group, { session });
  assert.ok(one.rows.every((r) => r.status !== null), 'every row of the fire is checked');
  assert.equal(one.status, 'Failed');

  const p = neededPayload(group, occ);
  assert.deepEqual(Object.keys(p), ['event', 'ecommerce']);
  assert.equal(p.ecommerce.items[0].promotion_id, 'HAVAL_V7_2026');
  assert.equal(p.ecommerce.items[0].promotion_destination, 'Home');
});

test('server: sheet N/A rows show as N/A until the event fires; a tester N/A still wins', async () => {
  await makeFrameworkSpec(specFile, preset);
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions') });
  await new Promise((res) => qa.server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const rowsOf = async () => (await readSnapshot(base)).events.find((e) => e.name === 'select_promotion').rows.filter((r) => r.param);
  try {
    const res = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Haval.xlsx' }, body: fs.readFileSync(specFile) });
    assert.equal(res.status, 200, await res.clone().text());

    frameworkLog.forEach((l) => qa.feedLine(l));
    assert.ok((await rowsOf()).every((r) => r.na), 'not fired yet: the sheet N/A shows');

    selectPromotionLog.forEach((l) => qa.feedLine(l));
    let rows = await rowsOf();
    assert.ok(rows.every((r) => !r.na), 'fired: checked the normal way');
    assert.equal(rows.find((r) => r.param === 'creative_slot').result.status, 'Failed');

    await fetch(`${base}/api/event`, { method: 'POST', body: JSON.stringify({ name: 'select_promotion', action: 'na' }) });
    rows = await rowsOf();
    assert.ok(rows.every((r) => r.na), "the tester's own Not Applicable still wins");
  } finally {
    await qa.close?.();
    qa.server.close();
  }
});
