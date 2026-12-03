// Builds a sample spec workbook shaped like the client QA sheet (merged event cells, status/notes columns).
import ExcelJS from 'exceljs';

export async function makeSpec(file) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Android');
  ws.addRow(['Event Name\nCustom events denoted by *', 'Parameter Name\nCustom params denoted by *', 'Parameter Value\nSample parameter values',
    'Parameter Type\nString, number, or date', 'Parameter Level\nItem-level or event-level', 'QA Status', 'Screenshot', 'Auditors Notes']);
  const rows = [
    ['global_variables', '* page_referrer', 'https://haval.com.sa/', 'string', 'Event-level', '', '', ''],
    ['', '* site_domain', 'haval.com.sa', 'string', 'Event-level', '', '', ''],
    ['', 'user_id', 'user_98765', 'string', 'Event-level', '', '', ''],
    ['', 'email', 'ahmed@example.com', 'string', 'Event-level', 'Not Applicable', '', 'No login and sign_up features available'],
    ['', 'city', 'Jeddah', 'string', 'Event-level', '', '', ''],
    ['', '', '', '', '', 'Passed', '', ''], // separator / event-level row for the next event
    ['view_promotion', 'promotion_id', 'haval_v7_launch_2026', 'string', 'Item-level', '', '', ''],
    ['', 'promotion_name', 'The New HAVAL V7', 'string', 'Item-level', '', '', ''],
    ['', 'value', '100', 'number', 'Event-level', '', '', ''],
    ['add_to_cart', '', '', '', '', '', '', ''],
    ['', 'currency', 'SAR', 'string', 'Event-level', '', '', ''],
    ['', 'value', '125000', 'number', 'Event-level', '', '', ''],
    ['', 'item_id', 'H6', 'string', 'Item-level', '', '', ''],
    ['', 'price', '125000', 'number', 'Item-level', '', '', ''],
    ['', 'booking_date', '2026-11-12', 'date', 'Event-level', '', '', ''],
    ['* generate_lead', 'lead_source', 'form', 'string', 'Event-level', '', '', ''],
  ];
  rows.forEach((r) => ws.addRow(r));
  ws.mergeCells('A2:A6');   // global_variables
  ws.mergeCells('A8:A10');  // view_promotion
  ws.mergeCells('A11:A16'); // add_to_cart
  await wb.xlsx.writeFile(file);
}
