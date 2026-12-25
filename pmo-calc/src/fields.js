// Карта «поле формы → ячейка листа детали». При смене шаблона меняется только этот файл.
// def: ключ значения по умолчанию из справочника «Нормативы» (см. DEFAULT_KEYS).

/** Записи справочника seppra 2182 «Нормативы»: имя параметра → ключ записи. */
export const DEFAULT_KEYS = {
  vmTarget: 4, vmMin: 10, complexity: 11, machine: 12, materialPrice: 13,
  setupShare: 14, chipPrice: 15, scrapPrice: 16, operatorLoad: 17,
  toolList: 18, opList: 19, // названия инструмента и операций через «;», подсказки в форме
};

const f = (id, cell, label, type = 'num', more = {}) => ({ id, cell, label, type, ...more });
const req = true;

export const COMMON = [
  f('calcDate', 'M6', 'Дата калькуляции', 'date', { req }),
  f('author', 'M8', 'Подготовил', 'text', { req }),
  f('requestCode', 'K13', 'Код запроса', 'text'),
  f('requestNumber', 'K14', 'Номер запроса', 'text'),
  f('requestDate', 'K15', 'Дата запроса', 'date'),
];

export const GROUPS = [
  { title: 'Деталь', fields: [
    f('article', 'AN13', 'Артикул', 'text', { req }),
    f('descr', 'AN14', 'Описание', 'text', { req }),
    f('complexity', 'BC15', 'Сложность (1–3)', 'num', { req, min: 1, max: 3, def: 'complexity', chips: ['1', '2', '3'] }),
    f('machine', 'P21', 'Тип станка', 'select', { req, chips: ['ЧПУ', 'Автомат'], def: 'machine' }),
    f('qtyYear', 'CM22', 'Потребность, шт./год', 'num', { req, min: 1 }),
    f('qtyMonth', 'CM23', 'Потребность, шт./мес.', 'num', { req, min: 1 }),
    f('priceKp', 'AT8', 'Цена КП (факт), руб./шт.', 'num'),
  ] },
  { title: 'Обработка', fields: [
    f('setupTime', 'T29', 'Наладка, час', 'num', { req, min: 0.01 }),
    f('cycle', 'T31', 'Цикл обработки, сек.', 'num', { req, min: 0.01 }),
    f('box', 'T39', 'Кол-во в коробке, шт.', 'num', { req, min: 1 }),
    // пусто — MOQ считает формула шаблона; число заменяет формулу, как при ручном вводе в Excel
    f('moq', 'S37', 'MOQ, шт.', 'num', { min: 1, whole: true, manual: true }),
  ] },
  { title: 'Материал', fields: [
    f('material', 'CD31', 'Описание материала', 'text', { req }),
    f('materialPrice', 'CD33', 'Цена, руб./кг', 'num', { req, min: 0, def: 'materialPrice', confirm: true }),
    f('weight', 'CD35', 'Вес одной детали, г', 'num', { req, min: 0.001 }),
    f('length', 'CD36', 'Длина детали, мм', 'num', { req, min: 0.01 }),
    f('barWeight', 'CD37', 'Вес одного прутка, кг', 'num', { req, min: 0.001 }),
    f('barLength', 'CD38', 'Длина прутка, мм', 'num', { req, min: 1 }),
    f('barRest', 'CD39', 'Технологический остаток, мм', 'num', { min: 0 }),
    f('cut', 'CD40', 'Ширина отрезки, мм', 'num', { min: 0 }),
    f('facing', 'CD41', 'Припуск на торцовку, мм', 'num', { min: 0 }),
    f('scrapShare', 'CD42', 'Наладка и брак, %', 'num', { min: 0, max: 99 }),
    f('batchKg', 'CD34', 'Мин. партия материала, кг', 'num', { min: 0 }),
    f('setupKg', 'DE47', 'Материал на наладку, кг', 'num', { min: 0 }),
    f('chipPrice', 'DE36', 'Цена стружки, руб./кг', 'num', { min: 0, def: 'chipPrice' }),
    f('scrapPrice', 'DE37', 'Цена обрезков, руб./кг', 'num', { min: 0, def: 'scrapPrice' }),
  ] },
  { title: 'Ставки', collapsed: true, fields: [
    f('vmTarget', 'AS22', 'ВМ/час наладчика, целевая', 'num', { req, min: 1, def: 'vmTarget' }),
    f('vmMin', 'AX22', 'ВМ/час наладчика, минимальная', 'num', { req, min: 1, def: 'vmMin' }),
    f('setupShare', 'T35', 'Целевой % наладки в цене', 'num', { req, min: 0.01, def: 'setupShare' }),
  ] },
];

export const LISTS = [
  { id: 'ops', title: 'Внешние операции', rows: [49, 50, 51], fields: [f('name', 'F', 'Операция', 'text', { was: 'E', suggest: 'opList' }), f('price', 'U', 'Цена, руб./шт.'), f('overhead', 'Z', 'Накладные, %')] },
  { id: 'tools', title: 'Инструмент', rows: [57, 58, 59, 60, 61, 62, 63, 64, 65], fields: [f('name', 'BR', 'Наименование', 'text', { was: 'BQ', suggest: 'toolList' }), f('price', 'CG', 'Цена, руб.'), f('norm', 'CL', 'Стойкость, деталей на единицу')] },
];

export const excelDate = (iso) => (iso ? Date.parse(iso + 'T00:00:00Z') / 86400000 + 25569 : null);
const toNumber = (v) => (v === '' || v === undefined || v === null ? null : Number(String(v).replace(/\s/g, '').replace(',', '.')));
const convert = (field, v) => (field.type === 'num' || field.def === 'complexity' ? toNumber(v) : field.type === 'date' ? excelDate(v) : String(v ?? '').trim() || null);

/** Значения формы → вход для buildCalc(). */
export function toBuildInput(data, defaults) {
  const common = { CM21: Number(String(data.common.calcDate || '').slice(0, 4)) || null };
  for (const x of COMMON) common[x.cell] = convert(x, data.common[x.id]);
  const parts = data.parts.map((p) => {
    const cells = {};
    for (const g of GROUPS) for (const x of g.fields) {
      const v = convert(x, p[x.id]);
      if (!x.manual || v !== null) cells[x.cell] = v; // пустое ручное поле не должно стирать формулу
    }
    for (const l of LISTS) l.rows.forEach((row, i) => { for (const x of l.fields) cells[x.cell + row] = convert(x, p[l.id]?.[i]?.[x.id]); });
    return { article: String(p.article || '').trim(), cells };
  });
  return { parts, common, overrides: { CBD: { R47: toNumber(defaults.operatorLoad) } } };
}

/** Проверки до сборки файла. Возвращает [{part, field, text}]. */
export function validate(data) {
  const errors = [];
  const check = (x, v, part) => {
    const empty = v === '' || v === undefined || v === null;
    const bad = (text) => errors.push({ part, field: x.id, text: `${x.label}: ${text}` });
    if (empty) { if (x.req) bad('не заполнено'); return; }
    if (x.type !== 'num') return;
    const n = toNumber(v);
    if (!Number.isFinite(n)) bad('не число');
    else if (x.whole && !Number.isInteger(n)) bad('целое число');
    else if (x.min !== undefined && n < x.min) bad(`не меньше ${x.min}`);
    else if (x.max !== undefined && n > x.max) bad(`не больше ${x.max}`);
  };
  for (const x of COMMON) check(x, data.common[x.id], null);
  data.parts.forEach((p, i) => {
    for (const g of GROUPS) for (const x of g.fields) check(x, p[x.id], i);
    const add = (field, text) => errors.push({ part: i, field, text });
    if (toNumber(p.qtyMonth) > toNumber(p.qtyYear)) add('qtyMonth', 'Потребность в месяц больше, чем в год');
    const piece = toNumber(p.length) + (toNumber(p.cut) || 0) + (toNumber(p.facing) || 0);
    if (toNumber(p.barLength) > 0 && toNumber(p.barLength) - (toNumber(p.barRest) || 0) < piece) add('barLength', 'Из прутка не выходит ни одной детали: проверьте длины');
    for (const [j, t] of (p.tools || []).entries()) if (toNumber(t.price) > 0 && !(toNumber(t.norm) > 0)) add('tools', `Инструмент ${j + 1}: не указана стойкость`);
  });
  return errors;
}
