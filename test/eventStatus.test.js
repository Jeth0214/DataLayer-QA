// Event status dropdown: six statuses, an optional auditor's note, Not Applicable / Not Tested closing the event.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { Session } from '../src/session.js';
import { evaluate, normalizeOverride } from '../src/validator.js';
import { createQaServer } from '../src/server.js';
import { makeFrameworkSpec, frameworkLog, selectPromotionLog } from './fixtures/makeFrameworkSpec.js';
import { makeSpec } from './fixtures/makeSpec.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-evstatus-'));
const line = (name, bundle) => `11-15 10:00:00.000 V/FA      ( 1): Logging event (FE): ${name}, Bundle[{ga_event_origin(_o)=app, ${bundle}}]`;

test('event marks keep every Event status and its note', () => {
  for (const status of ['Passed', 'Partial Passed', 'Partial Failed', 'Failed', 'Not Tested', 'Not Applicable']) {
    assert.deepEqual(normalizeOverride({ status, note: ' n ' }), { status, note: 'n' });
  }
  assert.deepEqual(normalizeOverride('old note'), { status: 'Failed', note: 'old note' });
});

test('Event status with a note: on the event row, else on the first parameter row', () => {
  const s = new Session();
  s.feedLine(line('view_item', 'currency=SAR, value=10'));
  s.feedLine(line('purchase', 'currency=SAR'));
  const rows = [
    { row: 2, event: 'view_item', param: '', level: '' },
    { row: 3, event: 'view_item', param: 'currency', type: 'string', level: 'event' },
    { row: 4, event: 'purchase', param: 'currency', type: 'string', level: 'event' },
    { row: 5, event: 'purchase', param: 'value', type: 'number', level: 'event' },
  ];
  const viewMark = { status: 'Partial Failed', note: 'fires twice' };
  const buyMark = { status: 'Partial Passed', note: 'value sent late' };
  const ev = evaluate(rows, s, {
    overrides: new Map([[2, viewMark]]), // the server passes the mark as the event row's override
    eventMarks: new Map([['view_item', viewMark], ['purchase', buyMark]]),
  });
  // Event row: the tester's status and note.
  assert.equal(ev.results.get(2).status, 'Partial Failed');
  assert.equal(ev.results.get(2).reason, "Tester's consideration: fires twice");
  assert.equal(ev.eventStatus.get('view_item'), 'Partial Failed');
  // No event row: the note goes on the first parameter row, after what the tool found there.
  assert.equal(ev.results.get(4).status, 'Passed');
  assert.equal(ev.results.get(4).reason, 'Event: value sent late');
  assert.equal(ev.results.get(4).tester, true);
  assert.equal(ev.results.get(5).status, 'Failed');
  assert.equal(ev.eventStatus.get('purchase'), 'Partial Passed');
});

async function startServer(root) {
  const qa = createQaServer({ sessionsRoot: root });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
  const upload = (file, name) => fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': name }, body: fs.readFileSync(file) });
  const sheet = async (name) => {
    const res = await fetch(`${base}/api/report`);
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
    return wb.getWorksheet(name);
  };
  const snapshot = async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
    ctrl.abort();
    return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
  };
  return { qa, post, upload, sheet, snapshot };
}

test('server: Event status dropdown, notes, Not Tested, and colours from Report settings', async () => {
  const specFile = path.join(dir, 'fw.xlsx');
  await makeFrameworkSpec(specFile);
  const { qa, post, upload, sheet, snapshot } = await startServer(path.join(dir, 'sessions-fw'));
  try {
    assert.equal((await upload(specFile, 'fw.xlsx')).status, 200);
    [...frameworkLog, ...selectPromotionLog].forEach((l) => qa.feedLine(l));
    const vp = qa.state.session.events.find((e) => e.name === 'view_promotion');

    // Partial Passed with a note; Done; the note lands on the first parameter row (no event row in this sheet).
    await post('/api/choose', { name: 'view_promotion', id: vp.id });
    assert.equal((await post('/api/override', { event: 'view_promotion', status: 'Partial Passed', note: 'banner late' })).status, 200);
    assert.equal((await post('/api/event', { name: 'view_promotion', action: 'done' })).status, 200);
    let snap = await snapshot();
    const vpSnap = snap.events.find((e) => e.name === 'view_promotion');
    assert.deepEqual(vpSnap.eventMark, { status: 'Partial Passed', note: 'banner late' });
    assert.equal(vpSnap.status, 'Partial Passed');
    let ws = await sheet('Android');
    assert.equal(ws.getCell('H4').value, 'Passed');
    assert.equal(ws.getCell('I4').value, 'Event: banner late');

    // Failed at event level: the note is optional now.
    assert.equal((await post('/api/override', { event: 'select_promotion', status: 'Failed' })).status, 200);
    assert.deepEqual(qa.state.eventMarks.select_promotion, { status: 'Failed', note: '' });

    // Not Tested: closes the event at once (no table needed), every row written as Not Tested.
    assert.equal((await post('/api/override', { event: 'add_to_cart', status: 'Not Tested', note: 'no cart in build' })).status, 200);
    assert.equal(qa.state.eventState.add_to_cart, 'nt');
    const locked = await post('/api/choose', { name: 'add_to_cart', id: null });
    assert.equal(locked.status, 400);
    assert.match((await locked.json()).error, /Not Tested/);
    ws = await sheet('Android');
    assert.equal(ws.getCell('H17').value, 'Not Tested');
    assert.equal(ws.getCell('H18').value, 'Not Tested');
    assert.match(ws.getCell('I17').value, /Event: no cart in build/);
    snap = await snapshot();
    assert.equal(snap.events.find((e) => e.name === 'add_to_cart').status, 'Not Tested');

    // Reopen clears the Not Tested call, so the dropdown starts empty.
    await post('/api/event', { name: 'add_to_cart', action: 'reopen' });
    assert.equal(qa.state.eventState.add_to_cart, undefined);
    assert.equal(qa.state.eventMarks.add_to_cart, undefined);

    // The dropdown takes its colours from Report settings.
    const colors = { ...snap.statusColors, 'Partial Passed': { fill: '#123456', font: '#ffffff' } };
    assert.equal((await post('/api/report-settings', { colors })).status, 200);
    snap = await snapshot();
    assert.deepEqual(snap.statusColors['Partial Passed'], { fill: 'FF123456', font: 'FFFFFFFF' });
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('server: Not Applicable note goes on the event row when the sheet has one', async () => {
  const specFile = path.join(dir, 'spec.xlsx');
  await makeSpec(specFile);
  const { qa, post, upload, sheet } = await startServer(path.join(dir, 'sessions-spec'));
  try {
    assert.equal((await upload(specFile, 'spec.xlsx')).status, 200);
    assert.equal((await post('/api/override', { event: 'add_to_cart', status: 'Not Applicable', note: 'no cart' })).status, 200);
    assert.equal(qa.state.eventState.add_to_cart, 'na');
    const ws = await sheet('Android');
    assert.equal(ws.getCell('F11').value, 'Not Applicable');   // event row
    assert.equal(ws.getCell('H11').value, "Tester's consideration: no cart");
    assert.equal(ws.getCell('F12').value, 'Not Applicable');   // its parameters
    assert.equal(ws.getCell('H12').value, "Tester's consideration");
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});
