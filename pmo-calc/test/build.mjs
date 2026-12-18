// Берём вводные из эталона, сохранённого в Excel, собираем новый файл из пустого шаблона и сверяем:
// каждую посчитанную ячейку с эталоном и результат парсера.  node test/build.mjs <эталон.xlsx> [куда.xlsx]
import fs from 'node:fs';
import { openWorkbook, buildCalc, SERVICE_SHEETS, calculate } from '../src/workbook.js';
import { COMMON, GROUPS, LISTS } from '../src/fields.js';
import { parseCalc } from '../../calc-checker/src/parse.js';

const [ref, out = 'out/test.xlsx'] = process.argv.slice(2);
const sample = await openWorkbook(fs.readFileSync(ref));
const partSheets = sample.sheets.filter((s) => !SERVICE_SHEETS.includes(s.name));
const cellsOf = (s) => {
  const cells = {};
  const take = (a) => { cells[a] = s.cells.get(a)?.value ?? null; };
  for (const g of GROUPS) g.fields.forEach((x) => take(x.cell));
  for (const l of LISTS) l.rows.forEach((r) => l.fields.forEach((x) => take(x.cell + r)));
  COMMON.forEach((x) => take(x.cell)); take('CM21');
  return cells;
};
const parts = partSheets.map((s) => ({ article: s.name, cells: cellsOf(s) }));
const r = await buildCalc(fs.readFileSync('private/template.xlsx'), { parts, overrides: { CBD: { R47: 50 } } });
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(out, r.bytes);

const expected = calculate(sample.sheets, sample.names);
let n = 0, diff = 0;
for (const s of sample.sheets.filter((x) => partSheets.includes(x) || x.name === 'Overview'))
  for (const [a, c] of s.cells) {
    if (!c.formula || /\[\d+\]|#REF!/.test(c.formula.src)) continue;
    const x = String(expected(s.name, a) ?? ''), y = String(r.get(s.name, a) ?? '');
    n++;
    if (x !== y && !(Math.abs(x - y) <= 1e-7 * Math.abs(x))) { diff++; console.log(`  ${s.name}!${a}: эталон ${x}, у нас ${y}`); }
  }
console.log(`листы: ${r.sheets.join(' | ')}`);
console.log(`сверено ячеек: ${n}, расхождений: ${diff}`);
const show = (label, file) => { const p = parseCalc(fs.readFileSync(file)); console.log(label, p.status, JSON.stringify(p.totals), p.errors.map((e) => e.msg).join('; ')); };
show('парсер, эталон:', ref);
show('парсер, наш файл:', out);
