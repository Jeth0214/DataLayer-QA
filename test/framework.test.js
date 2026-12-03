import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { makeFrameworkSpec, frameworkLog, selectPromotionLog } from './fixtures/makeFrameworkSpec.js';
import { readSpec, parseTriggerSteps, groupByEvent } from '../src/specReader.js';
import { Session, screenInfo } from '../src/session.js';
import { evaluate, checkOccurrence } from '../src/validator.js';
import { writeReport } from '../src/reportWriter.js';
import { createQaServer } from '../src/server.js';

/** Reads the first Server-Sent Events message (the full screen state) and closes the stream. */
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-fw-'));
const specFile = path.join(dir, 'framework.xlsx');

test('trigger bullets are split into steps', () => {
  assert.deepEqual(parseTriggerSteps('• Open app\n- Tap banner\n3) Check\n\n'), ['Open app', 'Tap banner', 'Check']);
});

test('framework template: windows, captured values, overrides, dropdown kept', async () => {
  await makeFrameworkSpec(specFile, {}, { received: true });
  const spec = await readSpec(specFile);
  assert.equal(spec.headerRow, 2);
  assert.deepEqual(spec.triggers.get('select_promotion'), ['Open the app on the Home screen', 'Scroll down to the "Offers" carousel', 'Tap the first banner']);
  assert.equal(spec.rows.find((r) => r.row === 15).param, 'promotion_destination');
  assert.equal(spec.rows.find((r) => r.row === 15).description, 'Landing page URL after the click');

  const session = new Session();
  frameworkLog.forEach((l) => session.feedLine(l));
  session.beginEvent('select_promotion');
  selectPromotionLog.forEach((l) => session.feedLine(l));

  const opts = {
    triggers: spec.triggers,
    overrides: new Map([[15, 'should be the landing page URL']]),
    eventMode: (e) => (e === 'view_promotion' ? 'optional' : 'require'),
  };
  const ev = evaluate(spec.rows, session, opts);
  const r = (n) => ev.results.get(n);

  for (let n = 4; n <= 8; n++) assert.equal(r(n).status, 'Passed', `row ${n}`);
  assert.equal(r(4).value, '"HAVAL_V7_2026"');
  assert.equal(r(10).status, 'Passed');
  assert.equal(r(13).status, 'Failed');
  assert.equal(r(13).reason, 'Parameter is Missing');
  assert.match(r(13).steps, /^1\. Open the app on the Home screen\n2\. .*\n3\. Tap the first banner\n4\. "select_promotion" fires with creative_slot/);
  assert.equal(r(15).status, 'Failed');
  assert.equal(r(15).reason, "Tester's consideration: should be the landing page URL");
  assert.equal(r(15).value, '"Home"');
  assert.equal(r(17).reason, 'Event not triggered');
  assert.equal(ev.eventStatus.get('select_promotion'), 'Failed');
  assert.equal(ev.eventStatus.get('view_promotion'), 'Passed');

  // Re-starting view_promotion opens a new window, so the earlier fire no longer counts.
  session.beginEvent('view_promotion');
  assert.equal(session.occurrencesFor('view_promotion').length, 0);

  const out = path.join(dir, 'out.xlsx');
  await writeReport({ spec, evaluation: ev, session, out });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(out);
  const ws = wb.getWorksheet('Android');
  assert.equal(ws.getCell('H4').value, 'Passed');
  assert.equal(ws.getCell('C4').value, 'sample');               // Parameter Value (team's sample) untouched
  assert.equal(ws.getCell('J4').value, '"HAVAL_V7_2026"');        // Received Value filled
  assert.equal(ws.getCell('H13').value, 'Failed');
  assert.equal(ws.getCell('I13').value, 'Parameter is Missing'); // reason only, no replicate steps
  assert.equal(ws.getCell('I4').value, null);                   // Passed rows have no note
  assert.equal(ws.getCell('H13').dataValidation?.type, 'list'); // dropdown kept
  assert.equal(ws.getCell('H4').fill?.fgColor?.argb, undefined); // sheet's own colours kept
});

const secondFire = '11-15 09:00:20.000 V/FA      ( 4321): Logging event (FE): select_promotion, Bundle[{ga_event_origin(_o)=app, screen_name=Category, screen_class=CategoryActivity, items=[Bundle[{promotion_id=CAT_3, promotion_name=Kabrita, creative_name=b3, creative_slot=category_banner_3, location_id=category, promotion_destination=https://x.com/b/kabrita}]]}]';

test('one result per fire, and the chosen fire drives the report', async () => {
  const spec = await readSpec(specFile);
  const session = new Session();
  session.beginEvent('select_promotion');
  selectPromotionLog.forEach((l) => session.feedLine(l));
  session.feedLine(secondFire);
  const [first, second] = session.occurrencesFor('select_promotion');

  const group = groupByEvent(spec.rows).get('select_promotion');
  const a = checkOccurrence(first, group, { session });
  const b = checkOccurrence(second, group, { session });
  assert.equal(a.status, 'Failed');                 // first fire has no creative_slot
  assert.equal(b.status, 'Passed');
  assert.equal(b.rows.find((r) => r.row === 10).value, 'CAT_3');
  assert.equal(screenInfo(second.params, second.trail).label, 'Category (CategoryActivity)');
  assert.equal(screenInfo(first.params, first.trail).label, 'Home');

  const all = evaluate(spec.rows, session, { triggers: spec.triggers });
  assert.equal(all.results.get(10).value, '"HAVAL_V7_2026" | "CAT_3"');
  assert.equal(all.results.get(13).status, 'Failed');
  assert.match(all.results.get(13).reason, /Failed in 1 of 2 occurrences/);

  const picked = evaluate(spec.rows, session, { triggers: spec.triggers, chosen: new Map([['select_promotion', second.id]]) });
  assert.equal(picked.results.get(10).value, '"CAT_3"');
  assert.equal(picked.results.get(13).status, 'Passed');
  assert.equal(picked.fired.get('select_promotion'), 2);
});

test('Not Applicable fill stays on its status cell (no spreading to cells that share its format)', async () => {
  const file = path.join(dir, 'na-fill.xlsx');
  await makeFrameworkSpec(file, {}, { received: true });
  // Same format on status, notes and Received cells, as Google Sheets exports often have: one shared style on read.
  const wb0 = new ExcelJS.Workbook();
  await wb0.xlsx.readFile(file);
  const ws0 = wb0.getWorksheet('Android');
  for (let r = 4; r <= 18; r++) for (const c of ['H', 'I', 'J']) ws0.getCell(`${c}${r}`).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
  await wb0.xlsx.writeFile(file);

  const spec = await readSpec(file);
  const session = new Session();
  frameworkLog.forEach((l) => session.feedLine(l));
  const ev = evaluate(spec.rows, session, { triggers: spec.triggers, overrides: new Map([[17, { status: 'Not Applicable' }], [18, { status: 'Not Applicable' }]]) });
  const out = path.join(dir, 'na-fill-out.xlsx');
  await writeReport({ spec, evaluation: ev, session, out });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(out);
  const ws = wb.getWorksheet('Android');
  assert.equal(ws.getCell('H17').fill?.fgColor?.argb, 'FFFFE599');   // the Not Applicable cell itself
  for (const a of ['H4', 'I4', 'J4', 'I17', 'J17', 'H10']) assert.equal(ws.getCell(a).fill?.fgColor?.argb, 'FFFFFFFF', a);
});

test('multi-item events: Received values come from the item with the most issues', async () => {
  const spec = await readSpec(specFile);
  const session = new Session();
  session.beginEvent('view_promotion');
  // items[1] misses three params, items[2] one: items[1] is shown for every item-level row.
  session.feedLine('11-15 09:00:30.000 V/FA      ( 4321): Logging event (FE): view_promotion, Bundle[{ga_event_origin(_o)=app, items=['
    + 'Bundle[{promotion_id=P0, promotion_name=Zero, creative_name=c0, creative_slot=s0, location_id=home}], '
    + 'Bundle[{promotion_id=P1, promotion_name=One}], '
    + 'Bundle[{promotion_id=P2, promotion_name=Two, creative_name=c2, creative_slot=s2}]]}]');
  const [occ] = session.occurrencesFor('view_promotion');
  const ev = evaluate(spec.rows, session, { triggers: spec.triggers });
  assert.equal(ev.results.get(4).value, '"P1"');
  assert.equal(ev.results.get(5).value, '"One"');
  assert.equal(ev.results.get(6).value, '');                     // missing on the shown item
  const one = checkOccurrence(occ, groupByEvent(spec.rows).get('view_promotion'), { session });
  assert.equal(one.rows.find((r) => r.row === 4).value, 'P1');

  // No item has problems: the first item is shown.
  const clean = new Session();
  clean.beginEvent('view_promotion');
  frameworkLog.forEach((l) => clean.feedLine(l));
  assert.equal(evaluate(spec.rows, clean, { triggers: spec.triggers }).results.get(4).value, '"HAVAL_V7_2026"');
});

test('server: upload, test an event, download report', async () => {
  const sessionsRoot = path.join(dir, 'sessions');
  const qa = createQaServer({ sessionsRoot });
  await new Promise((res) => qa.server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  try {
    let res = await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Haval.xlsx' }, body: fs.readFileSync(specFile) });
    assert.equal(res.status, 200, await res.clone().text());

    const api = (p, b) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) });
    const errorOf = async (r) => (await r.json()).error;
    const report = async () => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await (await fetch(`${base}/api/report`)).arrayBuffer())); return wb.getWorksheet('Android'); };

    // No "Start testing": every fire counts as soon as it is captured.
    frameworkLog.forEach((l) => qa.feedLine(l));
    selectPromotionLog.forEach((l) => qa.feedLine(l));
    let snap = await readSnapshot(base);
    let sp = snap.events.find((e) => e.name === 'select_promotion');
    assert.equal(sp.state, 'open');
    assert.equal(sp.occurrences.length, 1);
    const firstFire = sp.occurrences[0];

    // Done is a sign-off: it needs a chosen table and the tester's call on the event, and says what is missing.
    res = await api('/api/event', { name: 'select_promotion', action: 'done' });
    assert.equal(res.status, 400);
    assert.match(await errorOf(res), /Missing: a table chosen with "Use for report" and the Event status/);
    await api('/api/choose', { name: 'select_promotion', id: firstFire.id });
    res = await api('/api/event', { name: 'select_promotion', action: 'done' });
    assert.equal(res.status, 400);
    assert.match(await errorOf(res), /Missing: the Event status/);
    await api('/api/override', { row: 15, status: 'Failed', note: 'not a URL' });
    await api('/api/override', { event: 'select_promotion', status: 'Failed', note: 'banner wrong' });
    res = await api('/api/event', { name: 'select_promotion', action: 'done' });
    assert.equal(res.status, 200, await res.clone().text());
    snap = await readSnapshot(base);
    sp = snap.events.find((e) => e.name === 'select_promotion');
    assert.equal(sp.state, 'done');
    assert.deepEqual(sp.eventMark, { status: 'Failed', note: 'banner wrong' });

    // Only Done events are written; the rest stays blank even if it fired.
    let ws = await report();
    assert.equal(ws.getCell('H13').value, 'Failed');
    assert.match(ws.getCell('I15').value, /^Tester's consideration: not a URL/);
    assert.equal(ws.getCell('H4').value, null);              // view_promotion fired but is not Done
    assert.equal(ws.getCell('H17').value, null);             // add_to_cart never fired

    // An event that never fired can be signed off as Failed without a table; Passed still needs a fire.
    res = await api('/api/event', { name: 'add_to_cart', action: 'done' });
    assert.equal(res.status, 400);
    assert.match(await errorOf(res), /the Event status/);
    await api('/api/override', { event: 'add_to_cart', status: 'Passed' });
    res = await api('/api/event', { name: 'add_to_cart', action: 'done' });
    assert.equal(res.status, 400);
    assert.match(await errorOf(res), /Missing: a table chosen with "Use for report"\./);
    await api('/api/override', { event: 'add_to_cart', status: 'Failed', note: 'does not fire' });
    // A screenshot of the screen where it should have fired: the event's own, used in its report row.
    const png = await sharp({ create: { width: 40, height: 80, channels: 3, background: '#3366aa' } }).png().toBuffer();
    const upload = (event) => fetch(`${base}/api/shot-upload`, { method: 'POST', headers: { 'x-event': encodeURIComponent(event), 'content-type': 'image/png' }, body: png });
    res = await upload('no_such_event');
    assert.equal(res.status, 400);
    res = await upload('add_to_cart');
    assert.equal(res.status, 200, await res.clone().text());
    snap = await readSnapshot(base);
    const shotUrl = snap.events.find((e) => e.name === 'add_to_cart').eventShot?.url;
    assert.ok(shotUrl);
    assert.equal((await fetch(`${base}${shotUrl}`)).status, 200);
    const imagesBefore = ws.getImages().length;
    res = await api('/api/event', { name: 'add_to_cart', action: 'done' });
    assert.equal(res.status, 200, await res.clone().text());
    snap = await readSnapshot(base);
    assert.equal(snap.events.find((e) => e.name === 'add_to_cart').state, 'done');
    ws = await report();
    assert.equal(ws.getCell('H17').value, 'Failed');
    assert.equal(ws.getCell('H18').value, 'Failed');
    assert.match(String(ws.getCell('I18').value), /Event not triggered/);
    assert.equal(ws.getImages().length, imagesBefore + 1); // the event's screenshot
    // Done locks it, like the rest of the sign-off.
    res = await upload('add_to_cart');
    assert.equal(res.status, 400);
    assert.match(await errorOf(res), /Reopen/);
    await api('/api/event', { name: 'add_to_cart', action: 'reopen' });
    await api('/api/override', { event: 'add_to_cart' });

    // Done locks the event until it is reopened.
    res = await api('/api/choose', { name: 'select_promotion', id: null });
    assert.equal(res.status, 400);
    assert.match(await errorOf(res), /Reopen/);
    res = await api('/api/override', { row: 13, occ: firstFire.id, status: 'Passed' });
    assert.equal(res.status, 400);
    res = await api('/api/event', { name: 'select_promotion', action: 'reopen' });
    assert.equal(res.status, 200);
    snap = await readSnapshot(base);
    sp = snap.events.find((e) => e.name === 'select_promotion');
    assert.equal(sp.state, 'open');
    assert.equal(sp.chosen, firstFire.id);                   // Reopen keeps the table, the choice and the marks
    assert.deepEqual(sp.eventMark, { status: 'Failed', note: 'banner wrong' });
    await api('/api/override', { event: 'select_promotion' }); // undo the event mark
    await api('/api/override', { row: 15 });                    // and the row mark

    // A second fire on another screen: two tables; choosing it changes the report.
    qa.feedLine(secondFire);
    snap = await readSnapshot(base);
    sp = snap.events.find((e) => e.name === 'select_promotion');
    assert.equal(sp.occurrences.length, 2);
    assert.equal(sp.occurrences[0].screen.label, 'Category (CategoryActivity)'); // newest first
    res = await api('/api/choose', { name: 'select_promotion', id: sp.occurrences[0].id });
    assert.equal(res.status, 200);
    // This sheet has no event-level row, so the tester's call on the event only drives its overall status.
    await api('/api/override', { event: 'select_promotion', status: 'Failed', note: 'banner wrong' });
    snap = await readSnapshot(base);
    assert.equal(snap.events.find((e) => e.name === 'select_promotion').status, 'Failed');
    await api('/api/override', { event: 'select_promotion', status: 'Passed' });
    snap = await readSnapshot(base);
    assert.equal(snap.events.find((e) => e.name === 'select_promotion').status, 'Passed');
    await api('/api/event', { name: 'select_promotion', action: 'done' });
    ws = await report();
    assert.equal(ws.getCell('J10').value, '"CAT_3"');
    assert.equal(ws.getCell('H13').value, 'Passed');
    await api('/api/event', { name: 'select_promotion', action: 'reopen' });

    // Marks made on one fire's table stay on that fire; the report follows the fire it uses.
    const mark = (b) => api('/api/override', b);
    const [chosenFire, otherFire] = sp.occurrences; // newest (chosen above) and the first fire
    await mark({ row: 10, occ: chosenFire.id, status: 'Failed', note: 'wrong id' });
    const snap2 = await readSnapshot(base);
    const sp2 = snap2.events.find((e) => e.name === 'select_promotion');
    const rowOf = (s, id) => s.occurrences.find((o) => o.id === id).rows.find((r) => r.row === 10);
    assert.equal(rowOf(sp2, chosenFire.id).override.note, 'wrong id');
    assert.equal(rowOf(sp2, otherFire.id).override, null);
    await api('/api/event', { name: 'select_promotion', action: 'done' });
    ws = await report();
    assert.equal(ws.getCell('H10').value, 'Failed');
    assert.match(ws.getCell('I10').value, /^Tester's consideration: wrong id/);
    await api('/api/event', { name: 'select_promotion', action: 'reopen' });

    // A mark on a fire the report does not use leaves the report alone.
    await mark({ row: 10, occ: chosenFire.id }); // undo
    await mark({ row: 10, occ: otherFire.id, status: 'Failed', note: 'other fire' });
    await api('/api/event', { name: 'select_promotion', action: 'done' });
    ws = await report();
    assert.equal(ws.getCell('H10').value, 'Passed');
    assert.equal(ws.getCell('I10').value, null);

    // Refresh starts the event over: fires, choice and marks are gone and it is open again.
    await api('/api/event', { name: 'select_promotion', action: 'reopen' });
    res = await api('/api/event', { name: 'select_promotion', action: 'refresh' });
    assert.equal(res.status, 200);
    snap = await readSnapshot(base);
    sp = snap.events.find((e) => e.name === 'select_promotion');
    assert.equal(sp.state, 'open');
    assert.equal(sp.occurrences.length, 0);
    assert.equal(sp.chosen, null);
    assert.equal(sp.eventMark, null);
    assert.equal(sp.rows.find((r) => r.row === 15).override, null);
    assert.equal(qa.state.fireOverrides[otherFire.id], undefined);
    ws = await report();
    assert.equal(ws.getCell('H13').value, null);

    const page = await fetch(`${base}/`);
    const html = await page.text();
    assert.match(html, /DataLayer QA/);
    assert.match(html, /href="\/api\/sample"/);

    // The sample sheet downloads as an .xlsx attachment.
    const sample = await fetch(`${base}/api/sample`);
    assert.equal(sample.status, 200);
    assert.match(sample.headers.get('content-disposition'), /attachment; filename\*=UTF-8''Datalayer%20QA%20Sample\.xlsx/);
    assert.ok((await sample.arrayBuffer()).byteLength > 0);
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});
