// Разбор калькуляции ПМО (xlsx) для воронки Seppra.
//
// Принципы (решено 17.11.2026):
//  - читаем только именованные ячейки на листах деталей (область видимости: лист);
//  - если имя потеряно или поломано, не угадываем, а возвращаем ошибку с описанием;
//  - файл разбирается один раз, когда его добавили или заменили в Planfix.
//
// Результат: { status: 'ok' | 'error' | 'manual', format, parts[], errors[], warnings[], totals }
//   ok     — все листы деталей прочитаны;
//   error  — что-то не прочиталось или не прошло проверку, ВМ не считаем;
//   manual — формат 2.0, ВМ вносится вручную.

import * as XLSX from 'xlsx';

// Листы, которые не являются листами деталей.
const SERVICE_SHEETS = new Set(['manual', 'cbd', 'cbd (eng)', 'overview', 'история изменений', 'capacity', 'roi']);

// Обязательные имена нового шаблона (после того как их добавят в шаблон).
// Шаблон ПМО v3.2: Gmargin = ВМ по целевой цене (AP63), price = «Цена КП (факт)» (AT8).
// Новые имена, которые нужно добавить в шаблон: GmarginFact (AP67), SetupLoadYear (AU35), SetupLoadMonth (BC35).
export const REQUIRED_NAMES = [
  'Descrip', 'QtyYear', 'QtyMonth', 'price', 'EXWprice',
  'Gmargin', 'GmarginFact', 'SetupLoadYear', 'SetupLoadMonth',
];
// Имена текущего шаблона 3.0 (одна цена, часы наладчика без имени).
const LEGACY_NAMES = ['Descrip', 'QtyYear', 'QtyMonth', 'price', 'EXWprice', 'Gmargin'];

const HOURS_LABEL = /^загрузка наладчика,?\s*час/i;

const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

/** Ячейка по ссылке вида 'Лист'!$B$3 (лист берётся из самого имени). */
function cellByRef(wb, ref) {
  if (!ref || /#REF!/i.test(ref)) return { broken: true };
  const i = ref.lastIndexOf('!');
  if (i < 0) return { broken: true };
  let sheet = ref.slice(0, i);
  if (sheet.startsWith("'") && sheet.endsWith("'")) sheet = sheet.slice(1, -1).replace(/''/g, "'");
  const addr = ref.slice(i + 1).replace(/\$/g, '');
  if (!/^[A-Z]+\d+$/.test(addr)) return { broken: true };
  const ws = wb.Sheets[sheet];
  if (!ws) return { broken: true };
  const c = ws[addr];
  return { addr, sheet, value: c ? c.v : undefined };
}

// ---------- Человеческие сообщения ----------
// Актуальные шаблоны: называем их прямо, когда файл сделан по старому.
export const LATEST_TEMPLATES = {
  'ПМО': 'шаблон калькуляции ПМО версии 3.3',
  'ПЛД': 'шаблон калькуляции ПЛД от 08.12.2026 (файл «FS_CLC_Injection_ver. 08122026»)',
};

/** Что лежит в ячейке, по-человечески: «пустая», «равна 0», «содержит текст …». */
export function describeCell(c) {
  if (!c) return 'пустая';
  const v = c.v;
  if (c.f && (v === undefined || v === null)) return 'не пересчитана (формула есть, значения нет)';
  if (v === undefined || v === null || v === '') return 'пустая';
  if (c.t === 'e' || /^#/.test(String(v))) return `содержит ошибку Excel ${c.w || v}`;
  if (typeof v === 'number') return v === 0 ? 'равна 0' : `равна ${String(Math.round(v * 100) / 100).replace('.', ',')}`;
  return `содержит текст «${String(v).slice(0, 40)}»`;
}
/** «лист «Calc_2», ячейка J22» */
export const where = (sheet, addr) => `лист «${sheet}», ${/^столбец/.test(addr) ? addr : `ячейка ${addr}`}`;

/** Откуда на самом деле берётся значение ячейки: имя (Price_1) или VLOOKUP в другой лист.
 *  Возвращает { sheet, addr, cell } исходной ячейки или саму ячейку, если источник не распознан. */
function sourceOf(wb, sheet, addr, globalNames) {
  const ws = wb.Sheets[sheet];
  const c = ws && ws[addr];
  const self = { sheet, addr, cell: c };
  const f = c && c.f;
  if (!f) return self;
  const vl = f.match(/VLOOKUP\(\$?([A-Z]+)\$?(\d+)\s*,\s*'?([^'!,]+)'?!\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)\s*,\s*(\d+)/i);
  if (vl) {
    const key = ws[`${vl[1]}${vl[2]}`] && ws[`${vl[1]}${vl[2]}`].v;
    const tws = wb.Sheets[vl[3]];
    if (tws) {
      const c0 = XLSX.utils.decode_col(vl[4]);
      const col = XLSX.utils.encode_col(c0 + Number(vl[8]) - 1);
      for (let r = Number(vl[5]); r <= Number(vl[7]); r++) {
        const k = tws[`${vl[4]}${r}`];
        if (k && k.v == key) return { sheet: vl[3], addr: `${col}${r}`, cell: tws[`${col}${r}`] };
      }
      // строку не нашли (например, номера не пересчитаны) — хотя бы лист и столбец
      if (key !== undefined && key !== '') return { sheet: vl[3], addr: `столбец ${col}, строка № ${key}`, cell: c };
    }
    return self;
  }
  for (const [name, ref] of Object.entries(globalNames || {})) {
    if (!new RegExp(`(^|[^A-Za-z0-9_])${name}($|[^A-Za-z0-9_])`).test(f)) continue;
    const t = cellByRef(wb, ref);
    if (!t.broken) return { sheet: t.sheet, addr: t.addr, cell: wb.Sheets[t.sheet][t.addr] };
  }
  return self;
}

/** Имена, привязанные к листу: { имя: Ref }. */
function sheetNames(wb) {
  const out = {};
  for (const n of (wb.Workbook && wb.Workbook.Names) || []) {
    if (n.Sheet === undefined || n.Sheet === null) continue;
    const sheet = wb.SheetNames[n.Sheet];
    (out[sheet] ||= {})[n.Name] = n.Ref;
  }
  return out;
}

/** Часы наладчика по подписи (запасной разбор для текущего шаблона 3.0). */
function hoursByLabel(ws) {
  for (const addr of Object.keys(ws)) {
    if (addr[0] === '!') continue;
    const c = ws[addr];
    if (typeof c.v !== 'string' || !HOURS_LABEL.test(c.v.trim())) continue;
    const m = addr.match(/^([A-Z]+)(\d+)$/);
    if (!m) continue;
    const row = Number(m[2]);
    const cols = [];
    for (const a of Object.keys(ws)) {
      const mm = a.match(/^([A-Z]+)(\d+)$/);
      if (mm && Number(mm[2]) === row) cols.push({ a, col: XLSX.utils.decode_col(mm[1]), v: ws[a].v });
    }
    cols.sort((x, y) => x.col - y.col);
    const valueAfter = (rx) => {
      const k = cols.findIndex((x) => typeof x.v === 'string' && rx.test(x.v.trim()));
      if (k < 0) return null;
      for (let j = k + 1; j < cols.length; j++) if (num(cols[j].v) !== null) return cols[j].v;
      return null;
    };
    const year = valueAfter(/^год$/i);
    const month = valueAfter(/^мес/i);
    if (year !== null && month !== null) return { year, month, addr };
  }
  return null;
}

// Версия шаблона: верхняя строка столбца «Версия» на листе «История изменений» (новые записи сверху).
// Метка «Версия …» в ячейке AW4 на листах деталей не обновляется, поэтому ей не доверяем.
function templateVersionOf(wb) {
  const ws = wb.Sheets['История изменений'];
  if (!ws) return null;
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  for (const r of rows) {
    const m = String(r[1] ?? '').trim().match(/^Версия\s*([\d.]+)/i);
    if (m) return m[1];
  }
  return null;
}

/** Собирает из group + text полный текст ошибки msg (для журнала и ответа Worker). */
function finishMsgs(result) {
  for (const e of [...result.errors, ...result.warnings]) if (!e.msg && e.text) e.msg = e.group ? `${e.group}: ${e.text}` : e.text;
  return result;
}

export function parseCalc(input) {
  return finishMsgs(parseCalcRaw(input));
}

function parseCalcRaw(input) {
  const result = { status: 'ok', format: 'unknown', parts: [], errors: [], warnings: [], totals: null, templateVersion: null };
  let wb;
  try {
    const isNodeBuffer = typeof Buffer !== 'undefined' && Buffer.isBuffer(input);
    wb = XLSX.read(isNodeBuffer ? input : new Uint8Array(input), { type: isNodeBuffer ? 'buffer' : 'array' });
  } catch (e) {
    result.status = 'error';
    result.errors.push({ code: 'open', group: 'Файл целиком', text: 'файл не открывается как Excel (xlsx). Сохраните его в Excel в формате «Книга Excel (.xlsx)» и прикрепите заново.' });
    return result;
  }
  if (wb.SheetNames.includes('Overview') && wb.SheetNames.includes('Rates') && wb.SheetNames.some((n) => /^Calc_\d+/.test(n))) {
    return parseInjection(wb, result);
  }
  result.templateVersion = templateVersionOf(wb);
  const names = sheetNames(wb);
  const partSheets = wb.SheetNames.filter((s) => !SERVICE_SHEETS.has(s.trim().toLowerCase()));
  if (!partSheets.length) {
    result.status = 'error';
    result.errors.push({ code: 'no-parts', group: 'Файл целиком', text: `в файле нет листов с расчётом деталей. Сделайте расчёт в актуальном шаблоне: ${LATEST_TEMPLATES['ПМО']}.` });
    return result;
  }

  const readName = (sheet, name) => {
    const ref = (names[sheet] || {})[name];
    if (!ref) return { missing: true };
    const c = cellByRef(wb, ref);
    if (c.broken) return { broken: true };
    return { value: c.value, addr: c.addr };
  };

  const formats = new Set();
  const L = LATEST_TEMPLATES['ПМО'];
  for (const sheet of partSheets) {
    const dc = (names[sheet] || {}).Descrip && cellByRef(wb, names[sheet].Descrip);
    const dname = dc && !dc.broken && dc.value ? String(dc.value).trim() : '';
    const group = `Лист «${sheet}»${dname ? ` — ${dname}` : ''}`;
    const push = (code, text, extra = {}) => result.errors.push({ code, sheet, group, text, ...extra });
    const ver = wb.Sheets[sheet]['AW4'] && String(wb.Sheets[sheet]['AW4'].v || '').trim();
    const have = (n) => !!(names[sheet] || {})[n];
    const newMode = REQUIRED_NAMES.every(have);
    const legacy3 = !newMode && LEGACY_NAMES.every(have);
    const isV2 = /версия\s*2/i.test(ver || '');

    if (isV2) {
      formats.add('2.0');
      push('format-2', `расчёт сделан по старому шаблону версии ${result.templateVersion && /^2/.test(result.templateVersion) ? result.templateVersion : '2.0'}, из него ВМ и часы автоматически не считываются. Внесите ВМ и часы в год вручную или пересчитайте деталь в актуальном шаблоне: ${L}.`, { manual: true });
      continue;
    }
    if (!newMode && !legacy3) {
      // файл похож на текущий шаблон 3.0 (есть Gmargin)? тогда обязательны только его имена
      const expected = have('Gmargin') ? LEGACY_NAMES : REQUIRED_NAMES;
      const missing = expected.filter((n) => !have(n));
      if (!Object.keys(names[sheet] || {}).length) {
        push('no-names', `лист не похож на калькуляцию из шаблона: на нём нет служебных ячеек, по которым считывается расчёт. Так бывает, если лист собран вручную или скопирован в другой файл. Сделайте расчёт в актуальном шаблоне: ${L}.`);
      } else {
        push('missing-names', `шаблон старый или изменён вручную: не хватает служебных ячеек (${missing.join(', ')}). Возьмите актуальный ${L}.`);
      }
      continue;
    }
    if (!newMode && have('PriceFact')) {
      const pf = readName(sheet, 'price');
      if (num(pf.value) > 0) {
        push('missing-names', `заполнена «Цена КП (факт)», но в этой версии шаблона нет ячейки с маржой по цене КП (GmarginFact), поэтому маржу прочитать нельзя. Перенесите расчёт в актуальный ${L}.`);
        continue;
      }
    }
    formats.add(newMode ? 'names' : '3.0-legacy');

    const part = { sheet };
    let bad = false;
    const need = newMode ? REQUIRED_NAMES : LEGACY_NAMES;
    for (const n of need) {
      const r = readName(sheet, n);
      if (r.broken) { push('broken-name', `служебная ячейка ${n} сломана (#REF!): похоже, на листе удаляли строки или столбцы. Возьмите чистый ${L} и перенесите расчёт.`, { name: n }); bad = true; continue; }
      part[n] = r.value;
      part[`${n}_addr`] = r.addr;
    }
    if (bad) continue;

    const qy = num(part.QtyYear), qm = num(part.QtyMonth);
    const priceKp = num(part.price);
    let gm, hoursYear, hoursMonth, source;
    if (newMode) {
      const kp = priceKp !== null && priceKp > 0;
      gm = num(kp ? part.GmarginFact : part.Gmargin);
      source = kp ? 'цена КП' : 'целевая цена';
      hoursYear = num(part.SetupLoadYear);
      hoursMonth = num(part.SetupLoadMonth);
    } else {
      gm = num(part.Gmargin);
      source = 'расчётная цена';
      const h = hoursByLabel(wb.Sheets[sheet]);
      if (!h) {
        push('no-hours', `не найдена строка «Загрузка наладчика, час». Проверьте, не удалена ли она, или перенесите расчёт в актуальный ${L}.`);
        continue;
      }
      hoursYear = num(h.year);
      hoursMonth = num(h.month);
      result.warnings.push({ code: 'legacy', sheet, msg: `Лист «${sheet}»: старый шаблон, часы наладчика прочитаны по подписи (ячейка ${h.addr}).` });
      part.hoursAddr = h.addr;
    }

    const err = (m) => { push('invalid', m); bad = true; };
    const at = (n, fallback) => { const a = part[`${n}_addr`] || fallback; return a ? `ячейка ${a}` : 'ячейка не найдена'; };
    const cellOf = (n, fallback) => { const a = part[`${n}_addr`] || fallback; return a && wb.Sheets[sheet][a]; };
    const gmName = newMode && priceKp !== null && priceKp > 0 ? 'GmarginFact' : 'Gmargin';
    if (qy === null || qy <= 0) err(`не указана потребность в год: ${at('QtyYear')} ${describeCell(cellOf('QtyYear'))}.`);
    if (qm === null || qm <= 0) err(`не указана потребность в месяц: ${at('QtyMonth')} ${describeCell(cellOf('QtyMonth'))}.`);
    if (qy !== null && qm !== null && qm > qy) err(`потребность в месяц (${at('QtyMonth')}: ${qm}) больше, чем в год (${at('QtyYear')}: ${qy}). Проверьте, не перепутаны ли они.`);
    if (gm === null || gm <= 0) err(`не посчитана валовая маржа (${source}): ${at(gmName)} ${describeCell(cellOf(gmName))}. Проверьте, что заполнены цены и время цикла, затем сохраните файл в Excel, чтобы формулы пересчитались.`);
    if (hoursYear === null || hoursYear <= 0) err(`не посчитана загрузка наладчика в год: ${at('SetupLoadYear', part.hoursAddr)} — значение пустое или 0. Проверьте время наладки и объёмы.`);
    if (hoursMonth === null || hoursMonth <= 0) err(`не посчитана загрузка наладчика в месяц: ${at('SetupLoadMonth', part.hoursAddr)} — значение пустое или 0. Проверьте время наладки и объёмы.`);
    if (bad) continue;

    part.descrip = part.Descrip ? String(part.Descrip).trim() : '';
    part.qtyYear = qy; part.qtyMonth = qm;
    part.priceSource = source;
    // Все показатели годовые (решено 18.11.2026): ВМ в год, часы наладчика в год.
    // Для разового заказа (QtyYear = QtyMonth) это ВМ и часы всего заказа.
    part.vmYear = gm;
    part.hoursYear = hoursYear;
    part.vmPerHour = gm / hoursYear;
    part.oneOff = qy === qm;
    result.parts.push(part);
  }

  // Варианты объёма: одинаковое описание на нескольких листах при разных объёмах.
  const byDescr = new Map();
  for (const p of result.parts) {
    if (!p.descrip) continue;
    const k = p.descrip.toLowerCase();
    (byDescr.get(k) || byDescr.set(k, []).get(k)).push(p);
  }
  for (const group of byDescr.values()) {
    if (group.length > 1 && new Set(group.map((g) => g.qtyYear)).size > 1) {
      result.errors.push({
        code: 'variants', group: `Деталь «${group[0].descrip}»`,
        text: `посчитана на нескольких листах с разным объёмом (${group.map((g) => `«${g.sheet}»: ${g.qtyYear} шт в год`).join(', ')}). Одна деталь — один расчёт: оставьте в файле один лист, другой вариант прикрепите отдельным файлом.`,
      });
    }
  }

  result.format = [...formats].join('+') || 'unknown';
  if (formats.has('3.0-legacy')) result.warnings.unshift({ code: 'old-template',
    msg: `Файл сделан по старому шаблону ПМО${result.templateVersion ? ` (версия ${result.templateVersion})` : ''}. Нужен ${L}. Старый шаблон пока принимается, но новые расчёты делайте в актуальном.` });
  const manualOnly = result.errors.length > 0 && result.errors.every((e) => e.manual);
  if (result.errors.length) result.status = manualOnly ? 'manual' : 'error';
  if (result.status === 'ok') {
    result.totals = {
      parts: result.parts.length,
      vmYear: result.parts.reduce((s, p) => s + p.vmYear, 0),
      hoursYear: result.parts.reduce((s, p) => s + p.hoursYear, 0),
    };
  }
  return result;
}


// ---------- ПЛД (литьё под давлением), «упрощённый» шаблон ----------
// Источник: лист Overview, таблица позиций (одна строка = одна позиция = один лист Calc_N).
// Строку заголовков и столбцы ищем по подписям, а не по адресам: раскладка менялась.
//   Шаблон от 17.11.2026: заголовки в строке 4, позиции 5..14, есть «Валовая маржа, ₽/год» (L).
//   Ранняя редакция: заголовки в строке 3, позиции 4..13, столбца ВМ в год нет →
//     ВМ в год = «Маржа, ₽/шт» × «Год. объём».
// Имена: Margin_N (₽/шт, Calc_N!J22) используем для контроля: Margin_N × объём ≈ ВМ в год.
// Часы: машино-часы (столбец «Маш-ч/год»), подтверждено Владимиром 20.11.2026.
/** Лист BOM шаблона ПЛД 08.12.2026: есть ли столбец «Make / Buy» и строки, не прошедшие «Проверку BOM». */
function bomInfo(wb) {
  const ws = wb.Sheets.BOM;
  const out = { makeBuy: false, bad: [] };
  if (!ws || !ws['!ref']) return out;
  const range = XLSX.utils.decode_range(ws['!ref']);
  const norm = (v) => String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  let hr = -1; const c = {};
  for (let r = 0; r <= Math.min(range.e.r, 10) && hr < 0; r++) {
    for (let k = 0; k <= Math.min(range.e.c, 60); k++) {
      const t = norm(ws[XLSX.utils.encode_cell({ r, c: k })]?.v);
      if (t === 'make / buy' || t === 'make/buy') { c.mb = k; hr = r; }
      else if (t === 'проверка bom') c.check = k;
      else if (t === 'название (рус)') c.name = k;
      else if (t === 'номер детали') c.id = k;
    }
  }
  if (hr < 0) return out;
  out.makeBuy = true;
  if (c.check === undefined) return out;
  for (let r = hr + 1; r <= range.e.r; r++) {
    const st = ws[XLSX.utils.encode_cell({ r, c: c.check })];
    const v = st && st.v;
    if (v === undefined || v === null || v === '' || norm(v) === 'готово') continue;
    const name = c.name !== undefined ? ws[XLSX.utils.encode_cell({ r, c: c.name })]?.v : '';
    const id = c.id !== undefined ? ws[XLSX.utils.encode_cell({ r, c: c.id })]?.v : '';
    const mb = norm(ws[XLSX.utils.encode_cell({ r, c: c.mb })]?.v);
    out.bad.push({ row: r + 1, addr: XLSX.utils.encode_cell({ r, c: c.check }), status: String(v).trim(),
      title: [name, id].filter((x) => x !== undefined && x !== null && x !== '' && x !== 0).join(' '), make: mb !== 'buy' });
  }
  return out;
}

function findInjectionTable(ov) {
  const norm = (v) => String(v ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  const range = XLSX.utils.decode_range(ov['!ref'] || 'A1:A1');
  for (let r = range.s.r; r <= Math.min(range.e.r, 30); r++) {
    const cols = {};
    for (let c = range.s.c; c <= Math.min(range.e.c, 40); c++) {
      const cell = ov[XLSX.utils.encode_cell({ r, c })];
      const t = norm(cell && cell.v);
      if (!t) continue;
      const L = XLSX.utils.encode_col(c);
      if (t === '№' || t === 'no' || t === '#') cols.no ??= L;
      else if (/номер детали/.test(t)) cols.id ??= L;
      else if (/^описание/.test(t)) cols.descr ??= L;
      else if (/объ[её]м/.test(t)) cols.vol ??= L;
      else if (/^маш.*ч.*год/.test(t)) cols.mh ??= L;
      else if (/^вм литья/.test(t)) cols.throughput ??= L;
      else if (/валовая маржа/.test(t)) cols.vm ??= L;
      else if (/^маржа,.*шт/.test(t)) cols.marginPc ??= L;
    }
    if (cols.id && cols.vol && cols.mh && (cols.vm || cols.marginPc)) return { headerRow: r + 1, cols };
  }
  return null;
}

function parseInjection(wb, result) {
  result.format = 'injection';
  result.flow = 'ПЛД';
  const ov = wb.Sheets.Overview;
  const val = (a) => (ov[a] ? ov[a].v : undefined);
  const nm = {};
  for (const n of (wb.Workbook && wb.Workbook.Names) || []) if (n.Sheet == null) nm[n.Name] = n.Ref;
  const table = findInjectionTable(ov);
  if (!table) {
    result.status = 'error';
    result.errors.push({ code: 'layout', group: 'Файл целиком',
      text: `на листе «Overview» не нашлась таблица деталей (столбцы «Номер детали», «Год. объём, шт», «Маш-ч/год», «Маржа»). Похоже, шаблон изменён вручную. Сделайте расчёт в актуальном шаблоне: ${LATEST_TEMPLATES['ПЛД']}.` });
    return finishMsgs(result);
  }
  const { headerRow, cols } = table;
  const bom = bomInfo(wb);
  // Редакции шаблона ПЛД: 08.12.2026 — в BOM есть «Make / Buy», в Overview только Make-изделия;
  // 17.11.2026 — в Overview есть «Валовая маржа, ₽/год»; ранняя — ни того, ни другого.
  result.layout = bom.makeBuy ? 'injection-08122026' : cols.vm ? 'injection-17112026' : 'injection-early';
  result.templateLabel = { 'injection-08122026': 'шаблон ПЛД от 08.12.2026', 'injection-17112026': 'шаблон ПЛД от 17.11.2026', 'injection-early': 'старый шаблон ПЛД' }[result.layout];
  if (result.layout !== 'injection-08122026') result.warnings.push({ code: 'old-template',
    msg: `Файл сделан по старому шаблону ПЛД (${result.layout === 'injection-17112026' ? 'от 17.11.2026' : 'ранняя редакция'}). Нужен ${LATEST_TEMPLATES['ПЛД']}. Старый шаблон пока принимается, но новые расчёты делайте в актуальном.` });
  // В шаблоне 08.12.2026 изделие Make попадает в Overview, только когда его строка в BOM прошла проверку.
  // Строки с ошибкой молча выпадают из сводки, поэтому называем их явно.
  for (const b of bom.bad) {
    result.errors.push({ code: 'bom-check', sheet: 'BOM', group: `Лист «BOM», строка ${b.row}${b.title ? ` — ${b.title}` : ''}`,
      text: `проверка строки не пройдена: ${where('BOM', b.addr)} — «${b.status}». Пока это не исправлено, ${b.make ? 'деталь не попадает в Overview и не считается' : 'цена и ВМ заказа не считаются'}.` });
  }
  const zeroish = (v) => v === undefined || v === '' || v === 0 || v === '0';
  const seen = new Map();
  for (let i = 1; i <= 10; i++) {
    const r = headerRow + i;
    if (/итого/i.test([val(`B${r}`), val(`C${r}`)].map((v) => String(v ?? '')).join(' '))) break; // кончилась таблица
    const no = cols.no ? val(`${cols.no}${r}`) : i;
    if (cols.no && (no === undefined || no === '')) continue; // в шаблоне 08.12 номер пуст у незаполненных/непроверенных строк
    if (cols.no && Number(no) !== i) break;
    const rawId = val(`${cols.id}${r}`), descr = cols.descr ? val(`${cols.descr}${r}`) : undefined, vol = val(`${cols.vol}${r}`);
    const rawVm = cols.vm ? val(`${cols.vm}${r}`) : undefined, rawMpc = cols.marginPc ? val(`${cols.marginPc}${r}`) : undefined;
    const empty = [rawId, descr, vol, cols.vm ? rawVm : rawMpc].every(zeroish);
    if (empty) continue;
    const id = zeroish(rawId) ? '' : String(rawId).trim();
    const title = [zeroish(descr) ? '' : String(descr).trim(), id].filter(Boolean).join(' ');
    const sheet = wb.SheetNames.find((n) => new RegExp(`^Calc_${i}(\\D|$)`).test(n)) || `Calc_${i}`;
    const group = `Деталь ${i}${title ? ` — ${title}` : ''} (строка ${r} на листе «Overview»)`;
    const err = (text, code = 'invalid') => { result.errors.push({ code, sheet, group, text }); bad = true; };
    const src = (col) => sourceOf(wb, 'Overview', `${col}${r}`, nm);
    const qy = num(vol), mh = num(val(`${cols.mh}${r}`));
    const mpc = num(rawMpc);
    const vm = cols.vm ? num(rawVm) : (mpc !== null && qy !== null ? mpc * qy : null);
    let bad = false;
    if (!id) { const s = src(cols.id); err(`не указан номер детали. Впишите его: ${where(s.sheet, s.addr)} (сейчас ${describeCell(s.cell)}).`); }
    if (qy === null || qy <= 0) { const s = src(cols.vol); err(`не указан годовой объём. Впишите его: ${where(s.sheet, s.addr)} (сейчас ${describeCell(s.cell)}).`); }
    if (vm === null || vm <= 0) {
      const mref = nm[`Margin_${i}`] && cellByRef(wb, nm[`Margin_${i}`]);
      const s = mref && !mref.broken ? { sheet: mref.sheet, addr: mref.addr, cell: wb.Sheets[mref.sheet][mref.addr] } : src(cols.vm || cols.marginPc);
      err(`не посчитана маржа: ${where(s.sheet, s.addr)} ${describeCell(s.cell)}. Заполните лист «${s.sheet}» (цена, материал, цикл), затем сохраните файл в Excel, чтобы формулы пересчитались.`);
    }
    if (mh === null || mh <= 0) { const s = src(cols.mh); err(`не посчитаны машино-часы в год: ${where(s.sheet, s.addr)} ${describeCell(s.cell)}. Заполните для этой детали строку на листе «${s.sheet}» (машина, цикл, гнёзда).`); }
    if (id) {
      if (seen.has(id.toLowerCase())) err(`номер детали «${id}» уже встречается выше. Одна деталь — один расчёт: оставьте одну строку.`, 'duplicate');
      seen.set(id.toLowerCase(), true);
    }
    // контроль по листу детали: Margin_N × объём ≈ ВМ в Overview
    const ref = nm[`Margin_${i}`];
    if (!bad && ref) {
      const c = cellByRef(wb, ref);
      const perPiece = c.broken ? null : num(c.value);
      if (perPiece === null) err(`служебная ячейка маржи (имя Margin_${i}) сломана или не число. Возьмите чистый ${LATEST_TEMPLATES['ПЛД']}.`, 'broken-name');
      else if (Math.abs(perPiece * qy - vm) > Math.max(1, vm * 0.01)) err(`маржа на листе «${sheet}» (${Math.round(perPiece * qy).toLocaleString('ru-RU')} ₽ в год) не совпадает с «Overview» (${Math.round(vm).toLocaleString('ru-RU')} ₽ в год). Сохраните файл в Excel, чтобы формулы пересчитались.`, 'mismatch');
    } else if (!bad && !ref) {
      err(`нет служебной ячейки маржи (имя Margin_${i}). Возьмите чистый ${LATEST_TEMPLATES['ПЛД']}.`, 'missing-names');
    }
    if (bad) continue;
    // Шаблон 08.12: для воронки ВМ считаем только по литью (решение Владимира 10.12): «ВМ литья, ₽/маш.-ч» × машино-часы.
    // Маржа Overview (с покупными компонентами) остаётся только для контроля выше.
    let vmFunnel = vm, vmKind = 'вся маржа';
    if (result.layout === 'injection-08122026' && cols.throughput) {
      const th = num(val(`${cols.throughput}${r}`));
      if (th === null || th <= 0) { const s = src(cols.throughput); err(`не посчитан «ВМ литья, ₽/маш.-ч»: ${where(s.sheet, s.addr)} ${describeCell(s.cell)}. Заполните лист «${s.sheet}» и сохраните файл в Excel.`); continue; }
      vmFunnel = th * mh; vmKind = 'только литьё';
    }
    result.parts.push({
      sheet, label: title || id, descrip: String(descr ?? '').trim() || id, partNumber: id,
      qtyYear: qy, priceSource: 'цена из калькуляции', vmYear: vmFunnel, hoursYear: mh, hoursKind: 'машино-часы',
      vmPerHour: vmFunnel / mh, vmKind, vmTotalYear: vm, oneOff: false,
    });
  }
  if (!result.parts.length && !result.errors.length) {
    result.errors.push({ code: 'no-parts', group: 'Файл целиком', text: 'на листе «Overview» нет ни одной заполненной детали (номер, годовой объём, маржа).' });
  }
  if (result.errors.length) result.status = 'error';
  else result.totals = {
    parts: result.parts.length,
    vmYear: result.parts.reduce((s, p) => s + p.vmYear, 0),
    hoursYear: result.parts.reduce((s, p) => s + p.hoursYear, 0),
  };
  return result;
}
