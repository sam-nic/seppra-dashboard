// Простой кейс «как из формы»: строки из полей ввода → проверки → файл → парсер.  node test/form.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { validate, toBuildInput } from '../src/fields.js';
import { buildCalc, openWorkbook } from '../src/workbook.js';
import { readParts, readStamp } from '../src/read.js';
import { parseCalc } from '../../calc-checker/src/parse.js';

const part = { article: 'TEST-001', descr: 'Втулка', complexity: '3', machine: 'ЧПУ', qtyYear: '24000', qtyMonth: '2000', priceKp: '',
  setupTime: '4', cycle: '45', box: '500', material: 'Круг Ø24 Ст20', materialPrice: '100', weight: '25', length: '18', barWeight: '10,65', barLength: '3000',
  barRest: '80', cut: '2', facing: '0,5', scrapShare: '4', batchKg: '', setupKg: '1,5', chipPrice: '5', scrapPrice: '9', vmTarget: '12000', vmMin: '9000', setupShare: '5',
  ops: [], tools: [{ name: 'Резец', price: '1800', norm: '3000' }] };
const data = { common: { calcDate: '2026-12-18', author: 'Тест', requestCode: 'ПМО_TEST', requestNumber: '1', requestDate: '2026-12-18' }, parts: [part] };
assert.deepEqual(validate(data), []);
assert.ok(validate({ ...data, parts: [{ ...part, box: '' }] }).some((e) => e.field === 'box'));

const template = fs.readFileSync(new URL('../private/template.xlsx', import.meta.url));
for (const n of [1, 10]) {
  const d = { ...data, parts: Array.from({ length: n }, (_, i) => ({ ...part, article: n === 1 ? part.article : `TEST-${i + 1}` })) };
  const r = await buildCalc(template, toBuildInput(d, { operatorLoad: '50' }));
  const p = parseCalc(r.bytes);
  assert.equal(p.status, 'ok', p.errors.map((e) => e.msg).join('; '));
  assert.equal(p.totals.parts, n);
  const errors = [];
  for (const sheet of r.sheets) for (const [ref, c] of (await openWorkbook(r.bytes)).sheets.find((s) => s.name === sheet).cells)
    if (String(c.value).startsWith('#') && !/^D[FGHIJKL]34$|^C[E-K]4[68]$/.test(ref)) errors.push(`${sheet}!${ref} ${c.value}`);
  console.log(`деталей ${n}: парсер ok, ВМ ${Math.round(p.totals.vmYear)} ₽/год, ${p.totals.hoursYear.toFixed(1)} ч, ошибок в ячейках: ${errors.length}`, errors.slice(0, 12).join(', '));
  if (n === 1) { fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/FS_CLC_TEST_простой_кейс_v3.3.xlsx', r.bytes); }
}

// файл → форма: всё введённое возвращается без потерь, порядок деталей тот же
const full = { ...part, moq: '15000', priceKp: '70,5', batchKg: '100', ops: [{ name: 'Цинк', price: '2,5', overhead: '10' }] };
const two = { ...data, parts: [{ ...full, article: 'B-2' }, { ...full, article: 'A-1', moq: '', ops: [], tools: [] }] };
const file = (await buildCalc(template, toBuildInput(two, { operatorLoad: '50' }))).bytes;
const back = await readParts(file);
assert.deepEqual(back, two.parts.map((p) => ({ ...p, confirmed: { materialPrice: true } })));
assert.deepEqual(await readParts(template), []);
assert.deepEqual(await readStamp(file), { calcDate: '2026-12-18', author: 'Тест' });
console.log('файл → форма: данные совпали');

// ручной MOQ: заменяет формулу, пересчитывает наладки; пустой — формула остаётся
const calc = async (moq) => buildCalc(template, toBuildInput({ ...data, parts: [{ ...part, qtyYear: '90000', moq }] }, { operatorLoad: '50' }));
const auto = await calc(''), manual = await calc('15000');
assert.equal(manual.get(part.article, 'S37'), 15000);
assert.equal(manual.get(part.article, 'AR38'), 6);
assert.ok(auto.get(part.article, 'S37') !== 15000 && auto.get(part.article, 'AT6') > manual.get(part.article, 'AT6'));
assert.equal((await readParts(auto.bytes))[0].moq, '');
assert.equal((await readParts(manual.bytes))[0].moq, '15000');
assert.equal(parseCalc(manual.bytes).status, 'ok');
assert.ok(validate({ ...data, parts: [{ ...part, moq: '10,5' }] }).some((e) => e.field === 'moq'));
console.log('ручной MOQ: пересчёт и чтение из файла верны');
