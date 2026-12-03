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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-'));
const specFile = path.join(dir, 'spec.xlsx');
const outFile = path.join(dir, 'out.xlsx');
const logFile = fileURLToPath(new URL('./fixtures/logcat.txt', import.meta.url));

test('end-to-end: spec + logcat -> results.xlsx', async () => {
  await makeSpec(specFile);
  const spec = await readSpec(specFile);
  const session = Session.fromLogFile(logFile);
  const ev = evaluate(spec.rows, session, {});
  const row = (r) => ev.results.get(r);

  // global_variables (rows 2-6): checked on the app's own global_variables event only. Other events
  // (add_to_cart, search…) that don't carry page_referrer / site_domain no longer fail these rows.
  assert.equal(ev.fired.get('global_variables'), 1);
  assert.equal(row(2).status, 'Passed');                        // page_referrer
  assert.equal(row(2).value, '"https://haval.com.sa/"');
  assert.equal(row(3).status, 'Passed');                        // site_domain
  assert.equal(row(4).status, 'Passed');                        // user_id: not on the event, set via setUserId (_id)
  assert.equal(row(4).value, '98765');
  assert.equal(row(5).status, 'Failed');                        // email: the sheet says Not Applicable, but the event fired, so it is checked
  assert.equal(row(5).reason, 'Parameter is Missing');
  assert.equal(row(6).status, 'Failed');                        // city: not sent
  assert.equal(row(6).reason, 'Parameter is Missing');
  // Its extra parameter is reported like any event's; global parameters on other events are not.
  assert.ok(ev.unexpected.some((u) => u.event === 'global_variables' && u.param === 'full_name'));
  assert.ok(!ev.unexpected.some((u) => u.event === 'add_to_cart' && u.param === 'page_referrer'));
  // separator row 7 is the event-level row of view_promotion
  assert.equal(row(7).status, 'Passed');
  assert.equal(row(8).status, 'Passed');
  assert.equal(row(9).status, 'Passed');                        // promotion_name containing a comma
  assert.equal(row(9).value, '"The New HAVAL V7, Series Launch"');
  assert.equal(row(10).status, 'Passed');
  // add_to_cart (row 11 = event row)
  assert.match(row(11).reason, /4 parameter\(s\) failed: value, item_id, price, booking_date/);
  assert.equal(row(12).status, 'Passed');                         // currency
  assert.match(row(13).reason, /Invalid type: expected number/);  // value=abc
  assert.equal(row(14).reason, 'Parameter is Missing');          // item_id (in items[1]: see the per-item results)
  assert.match(row(15).reason, /expected number, got string/);    // price is string per FA-SVC upload dump
  assert.match(row(16).reason, /not a valid date/);
  assert.match(row(16).steps, /Navigate to: Home → Product Detail/);
  // generate_lead was fired as Generate_Lead
  assert.equal(row(17).status, 'Failed');
  assert.match(row(17).reason, /case mismatch/);
  assert.ok(ev.unexpected.some((u) => u.kind === 'event' && u.event === 'search'));

  // When the app never sends global_variables, it fails like any event that doesn't fire.
  const without = Session.fromLogFile(logFile);
  without.events = without.events.filter((e) => e.name !== 'global_variables');
  const missing = evaluate(spec.rows, without, {});
  assert.equal(missing.results.get(2).reason, 'Event not triggered');
  assert.equal(missing.results.get(5), undefined);              // not fired: the sheet's Not Applicable is kept

  await writeReport({ spec, evaluation: ev, session, out: outFile, runInfo: { Package: 'test' } });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(outFile);
  const ws = wb.getWorksheet('Android');
  assert.equal(ws.getCell('G1').value, 'Screenshot');
  // Auditors Notes hold only the reason (no steps to replicate); the Screenshot column holds no text.
  assert.equal(ws.getCell('H16').value, 'Incorrect value: not a valid date ("12/11/2026")');
  assert.equal(ws.getCell('G16').value, null);
  assert.equal(ws.getCell('F13').value, 'Failed');
  assert.equal(ws.getCell('F5').value, 'Failed');               // the sheet's old Not Applicable is overwritten
  // Status cells are not painted; colours come from conditional formatting on the column.
  assert.equal(ws.getCell('F12').fill?.fgColor?.argb, undefined); // Passed row keeps the sheet's own fill
  assert.equal(ws.getCell('F13').fill?.fgColor?.argb, undefined); // Failed row too
  const cf = (ws.conditionalFormattings ?? []).find((c) => String(c.ref).startsWith('F'));
  assert.ok(cf, 'QA Status column has conditional-formatting colour rules');
  assert.equal(cf.ref, 'F2:F17');
  assert.deepEqual(cf.rules.map((r) => r.formulae[0]), ['"Passed"', '"Partial Passed"', '"Partial Failed"', '"Failed"', '"Not Applicable"']);
  assert.ok(wb.getWorksheet('QA Raw Events'));
  assert.ok(wb.getWorksheet('QA Unexpected'));
});

test('server: the global group is signed off like any event', async () => {
  const { createQaServer } = await import('../src/server.js');
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions') });
  await new Promise((res) => qa.server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const api = (p, b) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) });
  const cell = async (ref) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await (await fetch(`${base}/api/report`)).arrayBuffer())); return wb.getWorksheet('Android').getCell(ref).value; };
  try {
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'spec.xlsx' }, body: fs.readFileSync(specFile) });
    for (const l of fs.readFileSync(logFile, 'utf8').split(/\r?\n/)) qa.feedLine(l);
    assert.ok(!(await cell('F2')));                                            // not Done: blank
    let res = await api('/api/event', { name: 'global_variables', action: 'done' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Missing: a table chosen/);
    // Only global_variables' own fire can be used for the report, not another event.
    const vp = qa.state.session.events.find((e) => e.name === 'view_promotion');
    const gv = qa.state.session.events.find((e) => e.name === 'global_variables');
    await api('/api/choose', { name: 'global_variables', id: vp.id });
    await api('/api/override', { event: 'global_variables', status: 'Passed' });
    res = await api('/api/event', { name: 'global_variables', action: 'done' });
    assert.equal(res.status, 400, 'view_promotion is not a fire of global_variables');
    await api('/api/choose', { name: 'global_variables', id: gv.id });
    res = await api('/api/event', { name: 'global_variables', action: 'done' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await cell('F2'), 'Passed');                                  // page_referrer, from its own event
    assert.equal(await cell('C2'), 'https://haval.com.sa/');
    res = await api('/api/override', { row: 2, status: 'Passed' });
    assert.equal(res.status, 400);                                             // locked while Done
    await api('/api/event', { name: 'global_variables', action: 'reopen' });
    await api('/api/event', { name: 'global_variables', action: 'refresh' });
    assert.equal(qa.state.chosen.global_variables, undefined);
    assert.equal(qa.state.eventMarks.global_variables, undefined);
    const snap = await (async () => { const c = new AbortController(); const r = await fetch(`${base}/api/stream`, { signal: c.signal }); const rd = r.body.getReader(); let t = ''; while (!t.includes('\n\n')) t += new TextDecoder().decode((await rd.read()).value); c.abort(); return JSON.parse(t.slice(t.indexOf('data: ') + 6, t.indexOf('\n\n'))); })();
    assert.equal(snap.events.find((e) => e.name === 'global_variables').occurrences.length, 0); // only events after Refresh count
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});
