// Обратное чтение: файл калькуляции в шаблоне 3.3 → детали формы. Файл в задаче и есть наше хранилище данных.
import { openWorkbook, SERVICE_SHEETS, MAX_PARTS } from './workbook.js';
import { GROUPS, LISTS } from './fields.js';
import { XlError } from './formula.js';

/** Кто и когда менял расчёт в последний раз (лист детали: M8 и M6). */
export async function readStamp(bytes) {
  const wb = await openWorkbook(bytes);
  const s = wb.sheets.find((x) => !SERVICE_SHEETS.includes(x.name));
  const date = s?.cells.get('M6')?.value, author = s?.cells.get('M8')?.value;
  return {
    calcDate: typeof date === 'number' ? new Date((date - 25569) * 86400000).toISOString().slice(0, 10) : '',
    author: typeof author === 'string' ? author.trim() : '',
  };
}

export async function readParts(bytes) {
  const wb = await openWorkbook(bytes);
  const sheets = new Map(wb.sheets.map((s) => [s.name, s]));
  const cell = (s, ref) => { const v = s?.cells.get(ref)?.value; return v === null || v === undefined || v instanceof XlError ? '' : v; };
  const text = (field, v) => (typeof v === 'number' && !field.chips ? String(+v.toPrecision(12)).replace('.', ',') : String(v).trim());

  // порядок деталей берём из сводного листа Overview
  const overview = sheets.get('Overview');
  let names = Array.from({ length: MAX_PARTS }, (_, i) => String(cell(overview, `D${9 + i}`))).filter((n) => sheets.has(n));
  if (!names.length) names = wb.sheets.map((s) => s.name).filter((n) => !SERVICE_SHEETS.includes(n));

  return [...new Set(names)].slice(0, MAX_PARTS).map((name) => {
    const s = sheets.get(name);
    const part = { ops: [], tools: [], confirmed: { materialPrice: true } };
    for (const g of GROUPS) for (const f of g.fields) part[f.id] = f.manual && s?.cells.get(f.cell)?.formula ? '' : text(f, cell(s, f.cell)); // формула — не ручной ввод
    if (!part.article || part.article === 'CLC') part.article = name === 'CLC' ? '' : name;
    for (const l of LISTS) {
      part[l.id] = l.rows.map((row) => Object.fromEntries(l.fields.map((f) => [f.id, text(f, cell(s, f.cell + row) || (f.was ? cell(s, f.was + row) : ''))])))
        .filter((r) => Object.values(r).some((v) => v !== ''));
    }
    return part;
  }).filter((p) => p.descr || p.qtyYear || p.weight || p.material); // пустые копии шаблона не в счёт
}
