// Сверка вычислителя с Excel: считаем все формулы заново из введённых значений и сравниваем с тем,
// что сохранил сам Excel.  node test/recalc.mjs <файл.xlsx, сохранённый в Excel>...
import fs from 'node:fs';
import { openWorkbook, calculate } from '../src/workbook.js';
import { XlError } from '../src/formula.js';

for (const file of process.argv.slice(2)) {
  const wb = await openWorkbook(fs.readFileSync(file));
  const get = calculate(wb.sheets, wb.names);
  let n = 0; const diff = [];
  for (const s of wb.sheets) for (const [ref, c] of s.cells) {
    if (!c.formula || /\[\d+\]|#REF!/.test(c.formula.src)) continue;
    const was = c.value ?? '', now = get(s.name, ref);
    n++;
    const same = was instanceof XlError ? now instanceof XlError
      : typeof was === 'number' && typeof now === 'number' ? Math.abs(was - now) <= 1e-7 * Math.max(1, Math.abs(was)) : String(was) === String(now);
    if (!same) diff.push(`${s.name}!${ref}: Excel ${JSON.stringify(String(was))}, мы ${JSON.stringify(String(now))}  =${c.formula.src}`);
  }
  console.log(file.split('/').pop(), `— формул ${n}, расхождений ${diff.length}`);
  diff.slice(0, 40).forEach((d) => console.log('  ' + d));
}
