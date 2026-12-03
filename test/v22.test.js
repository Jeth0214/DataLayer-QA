import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { readSpec } from '../src/specReader.js';
import { Session } from '../src/session.js';
import { evaluate, checkOccurrence } from '../src/validator.js';
import { createQaServer } from '../src/server.js';
import { readCellImages } from '../src/cellImages.js';
import { makeFrameworkSpec, frameworkLog, selectPromotionLog } from './fixtures/makeFrameworkSpec.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-v22-'));
const line = (name, bundle) => `11-15 10:00:00.000 V/FA      ( 1): Logging event (FE): ${name}, Bundle[{ga_event_origin(_o)=app, ${bundle}}]`;

test('trailing * marks a parameter optional; leading * is only stripped', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.addRow(['Event Name', 'Parameter Name', 'Parameter Type', 'Parameter Level', 'QA Status', 'Auditors Notes']);
  ws.addRow(['view_item', 'city*', 'string', 'Event-level']);
  ws.addRow(['', '* promotion_destination', 'string', 'Item-level']);
  ws.addRow(['', 'coupon *', 'string', 'Item-level']);
  ws.mergeCells('A2:A4');
  const file = path.join(dir, 'opt.xlsx');
  await wb.xlsx.writeFile(file);
  const { rows } = await readSpec(file);
  assert.deepEqual(rows.map((r) => [r.param, r.optional]), [['city', true], ['promotion_destination', false], ['coupon', true]]);
});

test('optional params pass when not sent, but are still checked when sent', () => {
  const rows = [
    { row: 2, event: 'view_item', param: 'city', type: 'string', level: 'event', optional: true },
    { row: 3, event: 'view_item', param: 'coupon', type: 'string', level: 'item', optional: true },
    { row: 4, event: 'view_item', param: 'price', type: 'number', level: 'event', optional: true },
    { row: 5, event: 'view_item', param: 'item_id', type: 'string', level: 'item' },
  ];
  const s = new Session();
  s.feedLine(line('view_item', 'price=abc, items=[Bundle[{item_id=1, coupon=X}], Bundle[{item_id=2}]]'));
  const ev = evaluate(rows, s, {});
  assert.equal(ev.results.get(2).status, 'Passed');
  assert.equal(ev.results.get(2).reason, 'Optional, not sent');
  assert.equal(ev.results.get(3).status, 'Passed');            // sent in items[0], absent in items[1]: fine
  assert.equal(ev.results.get(3).reason, '');
  assert.equal(ev.results.get(4).status, 'Failed');            // optional but sent with a wrong type
  assert.match(ev.results.get(4).reason, /Invalid type/);
});

test('multiple items: count, which indexes fail, and why', () => {
  const rows = [
    { row: 2, event: 'view_item_list', param: 'item_id', type: 'string', level: 'item' },
    { row: 3, event: 'view_item_list', param: 'price', type: 'number', level: 'item' },
    { row: 4, event: 'view_item_list', param: 'coupon', type: 'string', level: 'item', optional: true },
  ];
  const s = new Session();
  s.feedLine(line('view_item_list', 'items=[Bundle[{item_id=1, item_name=Novalac, price=91}], Bundle[{item_name=Bebelac, price=abc}], Bundle[{item_id=3, price=10, coupon=X}]]'));
  const group = { event: 'view_item_list', eventRows: [], paramRows: rows };
  const res = checkOccurrence(s.events[0], group, { session: s });
  assert.equal(res.items.count, 3);
  assert.deepEqual(res.items.bad, [{
    index: 1, label: 'item_name: Bebelac',
    problems: [{ param: 'item_id', reason: 'Parameter is Missing' }, { param: 'price', reason: 'Invalid type: expected number, got string' }],
  }]);
  assert.deepEqual(res.rows[0].items.map((i) => i.ok), [true, false, true]);
  assert.deepEqual(res.rows[2].items.map((i) => i.optionalMissing), [true, true, false]);
  assert.equal(res.rows[0].reason, 'Parameter is Missing');
});

test('Received Value shows the type: text in quotes, numbers plain', () => {
  const rows = [
    { row: 2, event: 'purchase', param: 'value', type: 'number', level: 'event' },
    { row: 3, event: 'purchase', param: 'tax', type: 'number', level: 'event' },
    { row: 4, event: 'purchase', param: 'currency', type: 'string', level: 'event' },
  ];
  const s = new Session();
  s.feedLine(line('purchase', 'value=7355.00, tax=0, currency=SAR'));
  // Firebase's upload log: value was sent as text, tax as a number.
  s.hints.set('purchase|event|value', 'string');
  s.hints.set('purchase|event|tax', 'number');
  const ev = evaluate(rows, s, {});
  assert.equal(ev.results.get(2).status, 'Failed');
  assert.equal(ev.results.get(2).reason, 'Invalid type: expected number, got string'); // value only in Received Value
  assert.equal(ev.results.get(2).value, '"7355.00"');
  assert.equal(ev.results.get(3).value, '0');
  assert.equal(ev.results.get(4).value, '"SAR"');              // no hint, not numeric: can only be text
});

test('tester can mark a row passed (no reason) or failed (with reason); old saved notes still load', () => {
  const rows = [
    { row: 2, event: 'view_item', param: 'item_id', type: 'string', level: 'event' },
    { row: 3, event: 'view_item', param: 'currency', type: 'string', level: 'event' },
    { row: 4, event: 'view_item', param: 'value', type: 'number', level: 'event' },
    { row: 5, event: 'view_item', param: 'price', type: 'number', level: 'event' },
    { row: 6, event: 'view_item', param: 'brand', type: 'string', level: 'event' },
  ];
  const s = new Session();
  s.feedLine(line('view_item', 'currency=SAR, value=10'));
  const ev = evaluate(rows, s, { overrides: new Map([
    [2, { status: 'Passed' }], [3, 'wrong currency'], [4, { status: 'Failed', note: 'should be 12' }],
    [5, { status: 'Failed', note: 'not sent' }], [6, { status: 'Not Applicable' }],
  ]) });
  // Tool Failed (missing), tester Passed: the tester's consideration.
  assert.equal(ev.results.get(2).status, 'Passed');
  assert.equal(ev.results.get(2).reason, "Tester's consideration");
  assert.equal(ev.results.get(2).tester, true);
  // Tool Passed, tester Failed.
  assert.equal(ev.results.get(3).reason, "Tester's consideration: wrong currency");
  assert.equal(ev.results.get(4).reason, "Tester's consideration: should be 12");
  // Tool Failed too: just the tester's note.
  assert.equal(ev.results.get(5).reason, 'not sent');
  assert.equal(ev.results.get(5).tester, false);
  // Not Applicable.
  assert.equal(ev.results.get(6).status, 'Not Applicable');
  assert.equal(ev.results.get(6).reason, "Tester's consideration");
});

test('server: auto + manual phone screenshots, served and placed in the report', async () => {
  const specFile = path.join(dir, 'fw.xlsx');
  await makeFrameworkSpec(specFile);
  const png = await sharp({ create: { width: 108, height: 234, channels: 3, background: '#006fa2' } }).png().toBuffer();
  let calls = 0;

  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions') });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body) });
  try {
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'fw.xlsx' }, body: fs.readFileSync(specFile) });
    qa.state.capturing = true;                                  // pretend a phone is connected
    qa.state.adb.screencap = async () => { calls++; return png; };

    frameworkLog.forEach((l) => qa.feedLine(l));               // screen_view (auto) + view_promotion (sheet event)
    await qa.whenShotsDone();
    assert.equal(calls, 1, 'only the sheet event triggers a screenshot');
    const vp = qa.state.session.events.find((e) => e.name === 'view_promotion');
    assert.equal(vp.shot.kind, 'auto');

    let res = await fetch(`${base}/api/shot/${vp.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');

    selectPromotionLog.forEach((l) => qa.feedLine(l));
    await qa.whenShotsDone();
    const sp = qa.state.session.events.find((e) => e.name === 'select_promotion');
    res = await post('/api/shot', { id: sp.id });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(sp.shot.kind, 'manual');

    // Enlarged in the tool, the manual screenshot shows as in the report: with "Needed by the sheet" beside it.
    const snap = await (async () => { const c = new AbortController(); const r = await fetch(`${base}/api/stream`, { signal: c.signal }); const rd = r.body.getReader(); let t = ''; while (!t.includes('\n\n')) t += new TextDecoder().decode((await rd.read()).value); c.abort(); return JSON.parse(t.slice(t.indexOf('data: ') + 6, t.indexOf('\n\n'))); })();
    const occOf = (name, id) => snap.events.find((e) => e.name === name).occurrences.find((o) => o.id === id);
    assert.equal(occOf('view_promotion', vp.id).shot.reportUrl, null, 'auto screenshot: no combined picture');
    const reportUrl = occOf('select_promotion', sp.id).shot.reportUrl;
    assert.ok(reportUrl, 'manual screenshot: combined picture offered');
    res = await fetch(`${base}${reportUrl}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.ok((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).width > 108, 'wider than the screenshot alone');
    assert.equal((await fetch(`${base}/api/shot/${vp.id}/report`)).status, 404, 'none for an auto screenshot');

    // Layout: "Screen only" = the screenshot alone; back to "Screen + code". Not for an auto screenshot.
    assert.deepEqual(occOf('select_promotion', sp.id).shot.layout, { mode: 'code', items: [0] }, 'default: as before');
    res = await post('/api/shot-layout', { id: sp.id, mode: 'screen' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(sp.shot.layout.mode, 'screen');
    res = await fetch(`${base}/api/shot/${sp.id}/report`);
    assert.equal((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).width, 108, 'screen only: the screenshot alone');
    assert.notEqual((await post('/api/shot-layout', { id: vp.id, mode: 'screen' })).status, 200, 'auto screenshot: no layout');
    assert.notEqual((await post('/api/shot-layout', { id: sp.id, mode: 'nope' })).status, 200, 'unknown mode refused');
    // A new capture with a mode keeps the items chosen earlier; without a mode, keeps the whole layout.
    res = await post('/api/shot-layout', { id: sp.id, mode: 'code', items: [0, 99, -1] });
    assert.deepEqual(sp.shot.layout.items, [0], 'indices outside the items dropped');
    res = await post('/api/shot', { id: sp.id, layout: { mode: 'screen' } });
    assert.deepEqual(sp.shot.layout, { mode: 'screen', items: [0] });
    res = await post('/api/shot', { id: sp.id });
    assert.equal(sp.shot.layout.mode, 'screen', 'plain Take screenshot keeps the layout');
    await post('/api/shot-layout', { id: sp.id, mode: 'code', items: [0] });

    res = await post('/api/override', { row: 13, status: 'Passed' });
    assert.equal(res.status, 200);

    // Only Done events go into the report: sign both off.
    const signOff = async (name, id) => {
      await post('/api/choose', { name, id });
      await post('/api/override', { event: name, status: 'Passed' });
      const r = await post('/api/event', { name, action: 'done' });
      assert.equal(r.status, 200, await r.clone().text());
    };
    const report = async () => {
      const r = await fetch(`${base}/api/report`);
      const buf = Buffer.from(await r.arrayBuffer());
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      const ws = wb.getWorksheet('Android');
      assert.equal((await readCellImages(buf, 'Android')).size, 0, 'no Excel-only in-cell pictures (#VALUE! in Google Sheets)');
      const file = path.join(dir, 'report-check.xlsx');
      fs.writeFileSync(file, buf);
      const rows = (await readSpec(file)).rows;
      // Event -> its embedded picture (phone shots are JPEG, "Needed" pictures PNG).
      const pics = new Map();
      for (const i of ws.getImages()) {
        const top = Math.round(i.range.tl.nativeRow) + 1;
        const at = rows.find((r) => r.row === top);
        assert.ok(at?.param, `picture sits in a parameter row, not the event header row (row ${top})`);
        assert.equal(i.range.tl.nativeCol, 9, 'in the Screenshot column (J)');
        assert.ok(i.range.ext.width <= ws.getColumn(10).width * 7 + 5, 'fits the column width');
        pics.set(at.event, await sharp(wb.getImage(i.imageId).buffer).metadata());
      }
      return { ws, pics };
    };
    await signOff('view_promotion', vp.id);
    await signOff('select_promotion', sp.id);
    assert.notEqual((await post('/api/shot-layout', { id: sp.id, mode: 'screen' })).status, 200, 'locked once Done');

    // A: manual phone screenshot (select_promotion), with its "Needed by the sheet" data beside it in one
    // picture. B: view_promotion has only an auto one, so the report draws its "Needed by the sheet" data alone.
    const { ws, pics } = await report();
    assert.equal(ws.getCell('J2').value, 'Screenshot');
    assert.deepEqual([...pics.keys()].sort(), ['select_promotion', 'view_promotion']);
    assert.equal(pics.get('select_promotion').format, 'png', 'screenshot + Needed picture (lossless)');
    assert.ok(pics.get('select_promotion').width > 108, 'wider than the phone screenshot alone');
    assert.ok(fs.existsSync(path.join(qa.state.dir, 'shots', `${sp.id}-both.png`)), 'combined picture kept in the session folder');
    assert.equal(pics.get('view_promotion').format, 'png', '"Needed by the sheet" picture (lossless), not the auto phone screenshot');
    assert.ok(pics.get('view_promotion').width >= 900, 'drawn at high resolution');
    assert.ok(fs.existsSync(path.join(qa.state.dir, 'shots', `${vp.id}-needed.png`)), 'kept in the session folder');
    assert.ok(!(ws.getRow(10).height > 100), 'the event header row is not stretched');
    assert.equal(ws.getCell('H13').value, 'Passed');
    // Row 13 failed the check (creative_slot missing) and the tester passed it: the note says so.
    assert.equal(ws.getCell('I13').value, "Tester's consideration");
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('report keeps the uploaded sheet\'s results and pictures for events not signed off again', async () => {
  const { writeReport } = await import('../src/reportWriter.js');
  const shot = (bg, h) => sharp({ create: { width: 100, height: h, channels: 3, background: bg } }).png().toBuffer();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.addRow(['Event Name', 'Parameter Name', 'Parameter Type', 'Parameter Level', 'QA Status', 'Screenshot', 'Auditors Notes']);
  ws.addRow(['view_promotion', '', '', '', 'Passed', '', 'checked last week']); // row 2: earlier QA round
  ws.addRow(['', 'promotion_id', 'string', 'Event-level', 'Passed']);
  ws.addRow(['add_to_cart', '', '', '', 'Failed', '', 'old note']);              // row 4: tested again now
  ws.addRow(['', 'currency', 'string', 'Event-level', 'Failed', 'old steps text']);
  ws.addImage(wb.addImage({ buffer: await shot('#ff0000', 50), extension: 'png' }), { tl: { col: 5, row: 1 }, ext: { width: 50, height: 25 } });
  ws.addImage(wb.addImage({ buffer: await shot('#00ff00', 50), extension: 'png' }), { tl: { col: 5, row: 3 }, ext: { width: 50, height: 25 } });
  const file = path.join(dir, 'prefilled.xlsx');
  await wb.xlsx.writeFile(file);

  const spec = await readSpec(file);
  const s = new Session();
  s.feedLine(line('add_to_cart', 'currency=USD'));
  const ev = evaluate(spec.rows, s, { eventMode: (e) => (e === 'add_to_cart' ? 'require' : 'skip') });
  const newShot = path.join(dir, 'new-shot.png');
  fs.writeFileSync(newShot, await shot('#0000ff', 400));
  const out = path.join(dir, 'prefilled-out.xlsx');
  await writeReport({ spec, evaluation: ev, session: s, out, shots: new Map([['add_to_cart', newShot]]), rewritten: new Set(['add_to_cart']) });

  const res = new ExcelJS.Workbook();
  await res.xlsx.readFile(out);
  const r = res.getWorksheet('S');
  assert.equal(r.getCell('F1').value, 'Screenshot');
  // view_promotion: untouched, as uploaded.
  assert.equal(r.getCell('E2').value, 'Passed');
  assert.equal(r.getCell('E3').value, 'Passed');
  assert.equal(r.getCell('G2').value, 'checked last week');
  // add_to_cart: replaced by this round's result, old text and picture gone, new screenshot in its
  // parameter row (row 5), not the event header row.
  assert.equal(r.getCell('E4').value, 'Passed');
  assert.equal(r.getCell('E5').value, 'Passed');
  assert.equal(r.getCell('G4').value, null);
  assert.equal(r.getCell('F5').value, null);
  const anchors = (w) => w.getImages().map((i) => Math.round(i.range.tl.nativeRow) + 1).sort((a, b) => a - b);
  assert.deepEqual(anchors(r), [2, 5]); // view_promotion's earlier picture kept; add_to_cart's new one
  assert.equal((await readCellImages(fs.readFileSync(out), 'S')).size, 0);

  // Next round: upload that report again and sign off view_promotion only. add_to_cart's picture and
  // result carry over; view_promotion's old picture is replaced by a new one in its parameter row (3).
  const spec2 = await readSpec(out);
  const ev2 = evaluate(spec2.rows, s, { eventMode: () => 'skip' });
  const out2 = path.join(dir, 'prefilled-out2.xlsx');
  await writeReport({ spec: spec2, evaluation: ev2, session: s, out: out2, shots: new Map([['view_promotion', newShot]]), rewritten: new Set(['view_promotion']) });
  const r2 = new ExcelJS.Workbook();
  await r2.xlsx.readFile(out2);
  assert.equal(r2.getWorksheet('S').getCell('E4').value, 'Passed');
  assert.deepEqual(anchors(r2.getWorksheet('S')), [3, 5]);
});

test('screenshot fits inside the Screenshot cell merged over the event\'s parameter rows', async () => {
  const { writeReport } = await import('../src/reportWriter.js');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.addRow(['Event Name', 'Parameter Name', 'Parameter Type', 'Parameter Level', 'QA Status', 'Screenshot', 'Auditors Notes']);
  ws.addRow(['select_promotion', '', '', '', 'Not Tested']);                  // row 2: grey header row
  for (const p of ['promotion_id', 'promotion_name', 'creative_name', 'creative_slot', 'location_id', 'promotion_destination']) {
    ws.addRow(['', p, 'string', 'Item-level', 'Not Tested']);                   // rows 3-8
  }
  ws.mergeCells('F3:F8');
  ws.getColumn(6).width = 27.88;
  for (let n = 2; n <= 8; n++) ws.getRow(n).height = 26.25;
  ws.addRow(['view_item', '', '', '', 'Not Tested']);                         // row 9
  ws.addRow(['', 'currency', 'string', 'Event-level', 'Not Tested']);          // row 10: one short row, no merge
  const file = path.join(dir, 'merged.xlsx');
  await wb.xlsx.writeFile(file);

  const spec = await readSpec(file);
  const shotFile = path.join(dir, 'phone.png');
  fs.writeFileSync(shotFile, await sharp({ create: { width: 1080, height: 2340, channels: 3, background: '#336699' } }).png().toBuffer());
  const out = path.join(dir, 'merged-out.xlsx');
  const ev = evaluate(spec.rows, new Session(), { eventMode: () => 'skip' });
  await writeReport({ spec, evaluation: ev, session: new Session(), out, shots: new Map([['select_promotion', shotFile], ['view_item', shotFile]]), rewritten: new Set(['select_promotion', 'view_item']) });

  const res = new ExcelJS.Workbook();
  await res.xlsx.readFile(out);
  const r = res.getWorksheet('S');
  assert.equal(r.getRow(2).height, 26.25, 'event header row keeps its height');
  const pics = r.getImages().map((i) => ({ row: Math.round(i.range.tl.nativeRow) + 1, col: i.range.tl.nativeCol, ...i.range.ext }));
  pics.sort((a, b) => a.row - b.row);
  const blockPx = 6 * 26.25 * 96 / 72;
  // select_promotion: inside F3:F8, scaled to the block's height, centred horizontally.
  assert.equal(pics[0].col, 5);
  assert.ok(pics[0].row >= 3 && pics[0].row <= 8);
  assert.ok(pics[0].height <= blockPx && pics[0].height > blockPx - 12, `height ${pics[0].height} fills the merged block`);
  assert.ok(pics[0].width < 27.88 * 7 + 5);
  // view_item: a single short row is made a bit taller so the picture is still readable.
  assert.equal(pics[1].row, 10);
  assert.ok(r.getRow(10).height * 96 / 72 >= 139);
});

test('"Needed by the sheet" payload: sheet params only, ecommerce layout, missing left out', async () => {
  const { neededPayload, neededSvg } = await import('../src/neededImage.js');
  const group = { event: 'view_cart', paramRows: [
    { param: 'currency', level: 'event' }, { param: 'value', level: 'event' }, { param: 'coupon', level: 'event', optional: true },
    { param: 'item_id', level: 'item' }, { param: 'item_name', level: 'item' }, { param: 'old', level: 'event', existingStatus: 'Not Applicable' },
  ] };
  const occ = { name: 'view_cart', params: { currency: 'SAR', extra: 'x', items: [{ item_id: '1', item_name: 'Milk', price: '9' }, { item_id: '2' }] } };
  const p = neededPayload(group, occ);
  assert.equal(p.event, 'view_cart');
  assert.deepEqual(Object.keys(p.ecommerce), ['currency', 'items']); // value and coupon not sent: left out
  assert.equal(p.ecommerce.currency, 'SAR');
  assert.deepEqual(Object.keys(p.ecommerce.items[0]), ['item_id', 'item_name']); // price not in the sheet
  assert.deepEqual(Object.keys(p.ecommerce.items[1]), ['item_id']);                // item_name not sent: left out
  const svg = neededSvg(p, 'view_cart #1 · Needed by the sheet');
  assert.match(svg, /&quot;SAR&quot;/);
  assert.doesNotMatch(svg, />missing</);
  assert.match(svg, /\{ 1 props \}/); // second item collapsed, like on screen
  // A row the sheet marked Not Applicable is still drawn when the fire sends it: this is a real fire.
  assert.equal(neededPayload(group, { ...occ, params: { ...occ.params, old: 'yes' } }).ecommerce.old, 'yes');
});

test('"Screen + code" picture: the chosen items are open, items and values with issues marked', async () => {
  const { neededSvg } = await import('../src/neededImage.js');
  const p = { event: 'view_item_list', ecommerce: { currency: 'SAR', items: [
    { item_id: '1018357', discount: 67.85 }, { item_id: '1018415', discount: 0 }, { item_id: '1018500', discount: 5 },
  ] } };
  const issues = new Map([[1, [{ param: 'discount', reason: 'must be greater than 0' }]]]);
  // Default: first item open, the rest collapsed (as before); the bad item is flagged even when collapsed.
  let svg = neededSvg(p, '', () => null, { issues });
  assert.match(svg, /1018357/);
  assert.doesNotMatch(svg, /1018415/);
  assert.match(svg, />1 issue</);
  // Item 1 chosen: it is open, item 0 collapsed, its failing value highlighted.
  svg = neededSvg(p, '', () => null, { openItems: [1], issues });
  assert.doesNotMatch(svg, /1018357/);
  assert.match(svg, /1018415/);
  assert.equal((svg.match(/\{ 2 props \}/g) ?? []).length, 2, 'items 0 and 2 collapsed');
  assert.match(svg, /fill="#fbe3e0"/, 'failing value highlighted');
  // No items open.
  svg = neededSvg(p, '', () => null, { openItems: [] });
  assert.equal((svg.match(/\{ 2 props \}/g) ?? []).length, 3);
  // An event-level parameter that failed is highlighted too.
  assert.match(neededSvg(p, '', () => null, { failed: new Set(['currency']) }), /fill="#fbe3e0"/);
  assert.doesNotMatch(neededSvg(p), /fill="#fbe3e0"/);
});

test('server: Restart debugging stops and clears the session, keeping the old folder resumable', async () => {
  const specFile = path.join(dir, 'fw-restart.xlsx');
  await makeFrameworkSpec(specFile);
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions-restart') });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
  const snapshot = async () => {
    const res = await fetch(`${base}/api/stream`);
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
    reader.cancel();
    return JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
  };
  try {
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'fw.xlsx' }, body: fs.readFileSync(specFile) });
    frameworkLog.forEach((l) => qa.feedLine(l));
    await post('/api/override', { event: 'view_promotion', status: 'Passed' });
    const oldDir = qa.state.dir;
    assert.equal((await snapshot()).specName, 'fw.xlsx');

    const res = await post('/api/restart');
    assert.equal(res.status, 200);
    const snap = await snapshot();
    assert.equal(snap.specName, null);
    assert.deepEqual(snap.events, []);
    assert.equal(snap.pkg, '');
    assert.equal(snap.capturing, false);
    // The old session can still be resumed, with the tester's marks.
    const ui = JSON.parse(fs.readFileSync(path.join(oldDir, 'ui-state.json'), 'utf8'));
    assert.equal(ui.eventMarks.view_promotion.status, 'Passed');
    assert.ok(fs.existsSync(path.join(oldDir, 'session.json')));
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('server: Sessions list, open and delete', async () => {
  const specFile = path.join(dir, 'fw-sessions.xlsx');
  await makeFrameworkSpec(specFile);
  const root = path.join(dir, 'sessions-list');
  const qa = createQaServer({ sessionsRoot: root });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
  const upload = (name) => fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': name }, body: fs.readFileSync(specFile) });
  const list = async () => (await (await fetch(`${base}/api/sessions`)).json()).sessions;
  try {
    assert.deepEqual(await list(), []);

    await upload('first.xlsx');                                   // session A
    frameworkLog.forEach((l) => qa.feedLine(l));
    const vp = qa.state.session.events.find((e) => e.name === 'view_promotion');
    await post('/api/choose', { name: 'view_promotion', id: vp.id });
    await post('/api/override', { event: 'view_promotion', status: 'Passed' });
    assert.equal((await post('/api/event', { name: 'view_promotion', action: 'done' })).status, 200);
    const a = path.basename(qa.state.dir);
    await post('/api/restart');
    await upload('second.xlsx');                                  // session B (may start in the same second)
    const b = path.basename(qa.state.dir);
    assert.notEqual(a, b);

    let sessions = await list();
    assert.deepEqual(sessions.map((s) => s.id), [b, a], 'newest first');
    assert.equal(sessions[0].current, true);
    assert.equal(sessions[1].current, false);
    assert.equal(sessions[1].specName, 'first.xlsx');
    assert.equal(sessions[1].done, 1);
    assert.equal(sessions[1].total, qa.state.groups.size);
    assert.ok(sessions[1].events > 0 && sessions[1].sizeBytes > 0);

    // Open A: its sheet and Done event come back.
    let res = await post('/api/sessions/open', { id: a });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(qa.state.specName, 'first.xlsx');
    assert.equal(qa.state.eventState.view_promotion, 'done');
    assert.equal(path.basename(qa.state.dir), a);

    // The open session can't be deleted; another one can.
    res = await post('/api/sessions/delete', { id: a });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /This session is open/);
    res = await post('/api/sessions/delete', { id: b });
    assert.equal(res.status, 200);
    assert.ok(!fs.existsSync(path.join(root, b)));
    sessions = await list();
    assert.deepEqual(sessions.map((s) => s.id), [a]);

    // Anything that isn't a session folder name is refused.
    for (const id of ['../x', '..', 'node_modules', '2020-01-01-00-00-00', '']) {
      res = await post('/api/sessions/delete', { id });
      assert.equal(res.status, 400, `delete ${JSON.stringify(id)}`);
      res = await post('/api/sessions/open', { id });
      assert.equal(res.status, 400, `open ${JSON.stringify(id)}`);
    }
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('server: sheet results load as Done, Not Applicable, and a saved session\'s report', async () => {
  const specFile = path.join(dir, 'fw-na.xlsx');
  await makeFrameworkSpec(specFile, { H17: 'Passed', H18: 'Passed' }); // add_to_cart already Passed in the sheet
  const root = path.join(dir, 'sessions-na');
  const qa = createQaServer({ sessionsRoot: root });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
  const upload = (name) => fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': name }, body: fs.readFileSync(specFile) });
  const sheetOf = async (res) => { assert.equal(res.status, 200); const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await res.arrayBuffer())); return wb.getWorksheet('Android'); };
  try {
    await upload('na.xlsx');
    // The sheet's own result: Done "from sheet", locked, and kept as it was in the report.
    assert.equal(qa.state.eventState.add_to_cart, 'sheet');
    assert.equal(qa.state.eventState.view_promotion, undefined);
    let res = await post('/api/override', { event: 'add_to_cart', status: 'Failed', note: 'x' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Reopen/);

    // Not Applicable: locked, and every row of the event is written as Not Applicable in light yellow.
    frameworkLog.forEach((l) => qa.feedLine(l));
    assert.equal((await post('/api/override', { event: 'view_promotion', status: 'Not Applicable' })).status, 200);
    assert.equal(qa.state.eventState.view_promotion, 'na');
    res = await post('/api/choose', { name: 'view_promotion', id: 2 });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Not Applicable/);
    let ws = await sheetOf(await fetch(`${base}/api/report`));
    for (let r = 4; r <= 8; r++) {
      assert.equal(ws.getCell(`H${r}`).value, 'Not Applicable');
      assert.equal(ws.getCell(`H${r}`).fill?.fgColor?.argb, 'FFFFE599');
    }
    assert.equal(ws.getCell('H17').value, 'Passed'); // from the sheet, untouched
    assert.equal(ws.getCell('H10').value, null);     // select_promotion: open, left blank

    assert.equal(qa.state.eventMarks.view_promotion.status, 'Not Applicable');
    // Reopen brings the event back to open (its Not Applicable call cleared); the sheet event too.
    assert.equal((await post('/api/event', { name: 'view_promotion', action: 'reopen' })).status, 200);
    assert.equal((await post('/api/event', { name: 'add_to_cart', action: 'reopen' })).status, 200);
    assert.equal(qa.state.eventState.view_promotion, undefined);
    assert.equal(qa.state.eventMarks.view_promotion, undefined);
    assert.equal(qa.state.eventState.add_to_cart, undefined);

    // N/A on one parameter (the developer can't provide it): that row only is Not Applicable in the report.
    const vp = qa.state.session.events.find((e) => e.name === 'view_promotion');
    await post('/api/choose', { name: 'view_promotion', id: vp.id });
    assert.equal((await post('/api/override', { row: 5, occ: vp.id, status: 'Not Applicable' })).status, 200);
    await post('/api/override', { event: 'view_promotion', status: 'Passed' });
    assert.equal((await post('/api/event', { name: 'view_promotion', action: 'done' })).status, 200);
    ws = await sheetOf(await fetch(`${base}/api/report`));
    assert.equal(ws.getCell('H5').value, 'Not Applicable');
    assert.equal(ws.getCell('H5').fill?.fgColor?.argb, 'FFFFE599');
    assert.equal(ws.getCell('I5').value, "Tester's consideration");
    assert.equal(ws.getCell('I4').value, null); // Passed by the tool: no note
    assert.equal(ws.getCell('H4').value, 'Passed');
    await post('/api/event', { name: 'view_promotion', action: 'reopen' });

    await post('/api/event', { name: 'view_promotion', action: 'na' });

    // Report of a session that isn't open: built from its folder, the open session stays as it is.
    const a = path.basename(qa.state.dir);
    await post('/api/restart');
    await upload('other.xlsx');
    const b = path.basename(qa.state.dir);
    ws = await sheetOf(await fetch(`${base}/api/sessions/report?id=${a}`));
    assert.equal(ws.getCell('H4').value, 'Not Applicable');
    assert.equal(path.basename(qa.state.dir), b);
    assert.equal(qa.state.specName, 'other.xlsx');
    assert.ok(fs.readdirSync(path.join(root, a)).some((f) => /QA results\.xlsx$/.test(f)));
    // Reopened sheet events stay open when the session is opened again.
    await post('/api/sessions/open', { id: a });
    assert.equal(qa.state.eventState.add_to_cart, undefined);
    assert.equal(qa.state.eventState.view_promotion, 'na');

    for (const id of ['../x', '2020-01-01-00-00-00', '']) {
      res = await fetch(`${base}/api/sessions/report?id=${encodeURIComponent(id)}`);
      assert.equal(res.status, 400, `report ${JSON.stringify(id)}`);
    }
  } finally {
    qa.shutdown();
    qa.server.close();
  }
});

test('values are shown with their real type: upload log first, then the sheet\'s Parameter Type', async () => {
  const { neededPayload, neededSvg, kindResolver } = await import('../src/neededImage.js');
  const group = { event: 'global_variables', paramRows: [
    { param: 'user_id', level: 'event', rawType: 'string' }, { param: 'phone', level: 'event', rawType: 'string' },
    { param: 'value', level: 'event', rawType: 'number' }, { param: 'count', level: 'event', rawType: 'string' },
  ] };
  const occ = { name: 'global_variables', params: { user_id: '60525', phone: '966530095815', value: '379.3', count: '7' } };
  // The upload log says count was sent as a number, although the sheet wants a string: show what was sent.
  const hint = (ev, level, param) => (param === 'count' ? 'number' : null);
  const svg = neededSvg(neededPayload(group, occ), '', kindResolver(group, occ, hint));
  assert.match(svg, /&quot;60525&quot;/, 'user_id is a string: quoted, even though it is all digits');
  assert.match(svg, /&quot;966530095815&quot;/, 'phone is a string');
  assert.match(svg, />379\.3</, 'value is a number: not quoted');
  assert.doesNotMatch(svg, /&quot;379\.3&quot;/);
  assert.match(svg, />7</, 'count: the type actually sent wins');
  assert.doesNotMatch(svg, /&quot;7&quot;/);
});

test('server: enlarged Screen + code uses the table\'s own event, not a User Properties table listed first', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Android');
  ws.addRow(['Event Name', 'Parameter Name', 'Parameter Type', 'Parameter Level', 'QA Status', 'Auditors Notes']);
  ws.addRow(['User Properties', 'user_type', 'string', 'Event-level']);
  ws.addRow(['add_to_cart', 'currency', 'string', 'Event-level']);
  ws.addRow(['', 'item_id', 'string', 'Item-level']);
  ws.addRow(['', 'item_name', 'string', 'Item-level']);
  ws.addRow(['', 'price', 'number', 'Item-level']);
  ws.mergeCells('A3:A6');
  const specFile = path.join(dir, 'up-first.xlsx');
  await wb.xlsx.writeFile(specFile);
  const png = await sharp({ create: { width: 108, height: 234, channels: 3, background: '#006fa2' } }).png().toBuffer();

  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions-up') });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${qa.server.address().port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body) });
  try {
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'up-first.xlsx' }, body: fs.readFileSync(specFile) });
    qa.state.capturing = true;
    qa.state.adb.screencap = async () => png;
    qa.feedLine(line('add_to_cart', 'currency=SAR, items=[Bundle[{item_id=1031706, item_name=Biosar Whitepurity Cream 60ml, price=156.4}]]'));
    await qa.whenShotsDone();
    const atc = qa.state.session.events.find((e) => e.name === 'add_to_cart');
    atc.userProps = { other_prop: 'x' }; // sent with the event, but not a property the sheet asks for
    assert.equal((await post('/api/shot', { id: atc.id })).status, 200);

    const snap = await (async () => { const c = new AbortController(); const r = await fetch(`${base}/api/stream`, { signal: c.signal }); const rd = r.body.getReader(); let t = ''; while (!t.includes('\n\n')) t += new TextDecoder().decode((await rd.read()).value); c.abort(); return JSON.parse(t.slice(t.indexOf('data: ') + 6, t.indexOf('\n\n'))); })();
    const urlOf = (name) => snap.events.find((e) => e.name === name).occurrences.find((o) => o.id === atc.id)?.shot.reportUrl;
    assert.match(urlOf('add_to_cart'), /event=add_to_cart/);
    assert.match(urlOf('User Properties'), /event=User%20Properties/, 'the User Properties table shows the same fire');
    const heightOf = async (u) => (await sharp(Buffer.from(await (await fetch(`${base}${u}`)).arrayBuffer())).metadata()).height;
    // add_to_cart's data (currency + an item) is taller than the phone screenshot; the empty User Properties panel is not.
    assert.ok(await heightOf(urlOf('add_to_cart')) > 234, 'add_to_cart drawn with its own parameters');
    assert.ok(await heightOf(`/api/shot/${atc.id}/report`) > 234, 'an old link without ?event= uses the fire\'s own event');
    assert.equal(await heightOf(urlOf('User Properties')), 234, 'the User Properties table still shows its own picture');
  } finally {
    await qa.shutdown();
    qa.server.close();
  }
});

test('Screen + code picture: the screenshot keeps its size; code shrinks to fit, but never below half', async () => {
  const { sideBySidePng } = await import('../src/neededImage.js');
  const screen = path.join(dir, 'phone-full.png');
  fs.writeFileSync(screen, await sharp({ create: { width: 1080, height: 2340, channels: 3, background: '#336699' } }).png().toBuffer());
  const code = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: '#ffffff' } }).png().toBuffer();
  // Short code: next to the full-size screen, top-aligned.
  let m = await sharp(await sideBySidePng(screen, await code(900, 300))).metadata();
  assert.equal(m.height, 2340);
  assert.equal(m.width, 1080 + 24 + 900);
  // Code a bit taller than the screen: shrunk to its height.
  m = await sharp(await sideBySidePng(screen, await code(900, 3000))).metadata();
  assert.equal(m.height, 2340);
  assert.equal(m.width, 1080 + 24 + Math.round(900 * 2340 / 3000));
  // Very long code: shrunk to half only; the picture gets taller instead.
  m = await sharp(await sideBySidePng(screen, await code(900, 8000))).metadata();
  assert.equal(m.height, 4000);
  assert.equal(m.width, 1080 + 24 + 450);
});
