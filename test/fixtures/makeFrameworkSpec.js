// Builds a sheet in the "Data Layer Framework" template: title row, header row, merged Event Name / Event Trigger,
// Description column, and a QA Status dropdown.
import ExcelJS from 'exceljs';

/**
 * preset: cells already filled in, e.g. { H17: 'Passed' } for a result from an earlier QA round.
 * received: adds a "Received Value" column (J) for the values the app sent.
 */
export async function makeFrameworkSpec(file, preset = {}, { received = false } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Android');
  ws.addRow(['DATA LAYER FRAMEWORK', '', '', 'Your client name 2026', '', '', 'DD.MM.202X (v1.0)']);
  ws.mergeCells('A1:C1');
  ws.mergeCells('D1:F1');
  ws.mergeCells('G1:I1');
  ws.addRow(['Event Name\nNon-GA4 events are denoted by *', 'Parameter Name\nNon-GA4 params are denoted by *', 'Parameter Value\nSample values for reference',
    'Parameter Type\nString, number, or date', 'Description\nMeasurement goal', 'Parameter Level\nItem-level or event-level',
    'Event Trigger\nDOM action to trigger event', 'QA Status', 'Auditors Notes', ...(received ? ['Received Value'] : [])]);
  ws.addRow([]); // row 3: blank spacer

  const vpTrigger = '• Open the app on the Home screen\n• Scroll to the hero banner';
  const spTrigger = '• Open the app on the Home screen\n• Scroll down to the "Offers" carousel\n• Tap the first banner';
  const rows = [
    // row 4-8: view_promotion
    ['view_promotion', 'promotion_id', 'sample', 'string', 'Unique internal ID', 'Item-level', vpTrigger],
    ['', 'promotion_name', '', 'string', 'Visible banner name', 'Item-level', ''],
    ['', 'creative_name', '', 'string', 'Banner design/campaign name', 'Item-level', ''],
    ['', 'creative_slot', '', 'string', 'Position on page', 'Item-level', ''],
    ['', 'location_id', '', 'string', 'Page/section where promotion appears', 'Item-level', ''],
    [], // row 9 spacer
    // row 10-15: select_promotion
    ['select_promotion', 'promotion_id', '', 'string', 'Unique internal ID', 'Item-level', spTrigger],
    ['', 'promotion_name', '', 'string', 'Visible banner name', 'Item-level', ''],
    ['', 'creative_name', '', 'string', 'Banner design/campaign name', 'Item-level', ''],
    ['', 'creative_slot', '', 'string', 'Position on page', 'Item-level', ''],
    ['', 'location_id', '', 'string', 'Page/section where promotion appears', 'Item-level', ''],
    ['', '* promotion_destination', '', 'string', 'Landing page URL after the click', 'Item-level', ''],
    [], // row 16 spacer
    // row 17-18: add_to_cart (never fired in the fixture log)
    ['add_to_cart', 'currency', 'SAR', 'string', 'ISO currency', 'Event-level', '• Open a car page\n• Tap Add to Cart'],
    ['', 'value', '', 'number', 'Price', 'Event-level', ''],
  ];
  rows.forEach((r) => ws.addRow(r));
  ws.mergeCells('A4:A8'); ws.mergeCells('G4:G8');
  ws.mergeCells('A10:A15'); ws.mergeCells('G10:G15');
  ws.mergeCells('A17:A18'); ws.mergeCells('G17:G18');

  for (let r = 4; r <= 18; r++) {
    ws.getCell(`H${r}`).dataValidation = {
      type: 'list', allowBlank: true, formulae: ['"Passed,Partial Passed,Partial Failed,Failed,Not Tested"'],
    };
  }
  ws.addConditionalFormatting({
    ref: 'H4:H18',
    rules: [{ type: 'containsText', operator: 'containsText', text: 'Passed', style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FF1E7145' } } } }],
  });
  for (const [addr, v] of Object.entries(preset)) ws.getCell(addr).value = v;
  await wb.xlsx.writeFile(file);
}

export const frameworkLog = [
  '11-15 09:00:01.000 V/FA      ( 4321): Logging event (FE): screen_view(_vs), Bundle[{ga_event_origin(_o)=auto, ga_screen(_sn)=Home}]',
  '11-15 09:00:02.000 V/FA      ( 4321): Logging event (FE): view_promotion, Bundle[{ga_event_origin(_o)=app, ga_screen(_sn)=Home, items=[Bundle[{promotion_id=HAVAL_V7_2026, promotion_name=The New HAVAL V7, creative_name=v7_hero, creative_slot=hero_1, location_id=home}]]}]',
];
export const selectPromotionLog = [
  '11-15 09:00:10.000 V/FA      ( 4321): Logging event (FE): select_promotion, Bundle[{ga_event_origin(_o)=app, ga_screen(_sn)=Home, items=[Bundle[{promotion_id=HAVAL_V7_2026, promotion_name=The New HAVAL V7, creative_name=v7_hero, location_id=home, promotion_destination=Home}]]}]',
];
