import { toLatinDigits } from '@pa/core';

/** exceljs is large: it is loaded only when someone actually imports or exports. */
const load = () => import('exceljs').then((m) => (m.default ?? m) as typeof import('exceljs'));

export const BUDGET_COLUMNS = ['खर्च शीर्षक नं. (Code)', 'क्रियाकलाप नं. (Activity)', 'नाम नेपाली (Name)', 'Name (English)', 'विनियोजित रकम (Budget)', 'खर्च (Spent)', 'बाँकी (Remaining)'];

export interface BudgetRow { line: number; code: string; activityNo: string; nameNe: string; nameEn: string; amount: string }

/** Downloads rows as an .xlsx file (first row = header). Numbers stay numbers so Excel can add them up. */
export async function downloadXlsx(fileName: string, sheetName: string, header: string[], rows: (string | number)[][]) {
  const ExcelJS = await load();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName.slice(0, 31));
  ws.addRow(header).font = { bold: true };
  for (const r of rows) ws.addRow(r);
  ws.columns.forEach((c, i) => {
    c.width = [14, 12, 45, 40, 18, 16, 16][i] ?? 16;
    if (i >= 4) c.numFmt = '#,##0.00';
  });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const buf = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
  a.click();
  URL.revokeObjectURL(url);
}

/** Plain text of a cell whatever Excel stored: number, text, rich text or a formula's result. */
function text(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'object') {
    const o = v as { result?: unknown; richText?: { text: string }[]; text?: string };
    if (o.richText) return o.richText.map((x) => x.text).join('');
    if ('result' in o) return text(o.result);
    if (o.text != null) return String(o.text);
  }
  return String(v).trim();
}

/** Reads a budget sheet: columns A–E = code, activity no., Nepali name, English name, budget amount. Row 1 is the header. */
export async function readBudgetXlsx(file: File): Promise<BudgetRow[]> {
  const ExcelJS = await load();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const ws = wb.worksheets[0];
  const rows: BudgetRow[] = [];
  ws?.eachRow((row, n) => {
    if (n === 1) return;
    const cell = (i: number) => text(row.getCell(i).value);
    const code = toLatinDigits(cell(1));
    const nameNe = cell(3);
    if (!code && !nameNe) return; // blank row
    const amount = toLatinDigits(cell(5)).replace(/[,\s]/g, '') || '0';
    rows.push({ line: n, code, activityNo: toLatinDigits(cell(2)), nameNe, nameEn: cell(4), amount });
  });
  return rows;
}
