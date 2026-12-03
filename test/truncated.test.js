import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/session.js';
import { checkOccurrence } from '../src/validator.js';

// Shape seen on a real app: the "Logging event" line is cut at ~4 KB by Android, and the full event
// follows ~1.5 s later as an upload dump printed by FA (not FA-SVC), one field per line.
const P = (msg) => `11-15 16:01:35.397 V/FA      (28423): ${msg}`;
const cut = '11-15 16:01:33.815 V/FA-SVC  ( 6012): Logging event: origin=app,name=view_item_list,params=Bundle[{item_list_name=Best Offers, item_list_id=hp_list_3, ga_event_origin(_o)=app, items=[Bundle[{item_link=https://shop/x, item_name=Novalac, price=91.0}], Bundle[{item_link=https://shop/y, item_na';

function dump(items) {
  const lines = ['[sgtm] Uploading data from app. row_id: 2, ', 'batch {', '  bundle {', '    user_property {', '      name: ga_session_id(_sid)', '      string_value: ', '      int_value: 17', '    }', '    event {', '      name: view_item_list',
    '      param {', '        name: item_list_name', '        string_value: Best Offers', '      }',
    '      param {', '        name: item_list_id', '        string_value: hp_list_3', '      }',
    '      param {', '        name: ga_event_origin(_o)', '        string_value: app', '      }',
    '      param {', '        name: items'];
  for (const it of items) {
    lines.push('        param {');
    for (const [k, [kind, v]] of Object.entries(it)) lines.push('          param {', `            name: ${k}`, `            ${kind}_value: ${v}`, '          }');
    lines.push('        }');
  }
  lines.push('      }', '    }', '  }', '}');
  return lines.map(P);
}

test('a cut-off event is completed from the upload dump (all items, real types)', () => {
  const s = new Session();
  s.feedLine(cut);
  const occ = s.events[0];
  assert.ok(occ.parseError, 'line is detected as cut off');
  assert.equal(s.takeChanged(), false);

  const items = [
    { item_id: ['string', '1015766'], item_name: ['string', 'Novalac'], price: ['double', '91.0'], index: ['int', '0'] },
    { item_id: ['string', '1016323'], item_name: ['string', 'Bebelac'], price: ['double', '63.99'], index: ['int', '1'] },
    { item_id: ['string', '1016465'], item_name: ['string', 'Aptamil'], price: ['double', '120.0'], index: ['int', '2'] },
  ];
  for (const l of dump(items)) s.feedLine(l);

  assert.equal(s.takeChanged(), true, 'screen is told to refresh');
  assert.equal(s.events.length, 1, 'no extra event created');
  assert.equal(occ.completedFromUpload, true);
  assert.equal(occ.parseError, null);
  assert.equal(occ.params.items.length, 3);
  assert.deepEqual(occ.params.items[1], { item_id: '1016323', item_name: 'Bebelac', price: '63.99', index: '1' });
  assert.equal(s.hint('view_item_list', 'item', 'price'), 'number');
  assert.equal(s.hint('view_item_list', 'item', 'item_id'), 'string');

  const rows = [
    { row: 2, event: 'view_item_list', param: 'item_id', type: 'string', level: 'item' },
    { row: 3, event: 'view_item_list', param: 'price', type: 'number', level: 'item' },
  ];
  const res = checkOccurrence(occ, { event: 'view_item_list', eventRows: [], paramRows: rows }, { session: s });
  assert.equal(res.status, 'Passed');
  assert.equal(res.items.count, 3);
});

test('an upload dump for a different fire does not overwrite the cut-off one', () => {
  const s = new Session();
  s.feedLine(cut);
  const other = dump([{ item_id: ['string', '9'] }]).map((l) => l.replace('Best Offers', 'Another List'));
  for (const l of other) s.feedLine(l);
  assert.ok(s.events[0].parseError);
  assert.equal(s.events[0].completedFromUpload, undefined);
});

test('without an upload dump the reason explains the cut-off', () => {
  const s = new Session();
  s.feedLine(cut);
  const res = checkOccurrence(s.events[0], { event: 'view_item_list', eventRows: [], paramRows: [{ row: 2, event: 'view_item_list', param: 'item_id', type: 'string', level: 'item' }] }, { session: s });
  assert.match(res.rows[0].reason, /cut off by Android \(4 KB limit\)/);
});
