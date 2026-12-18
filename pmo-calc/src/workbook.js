// Шаблон калькуляции: чтение, копирование листа детали, запись значений, пересчёт формул, сборка xlsx.
// Правим XML шаблона напрямую, чтобы сохранить оформление, формулы, комментарии и защиту.
import { unzip, zip } from './zip.js';
import { parse, evaluate, XlError, colNum, colName } from './formula.js';

const td = new TextDecoder();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e) =>
  ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e] ?? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)));
const attr = (s, n) => { const m = s.match(new RegExp(`(?:^|\\s)${n}="([^"]*)"`)); return m ? unesc(m[1]) : null; };
const CELL = /<c r="([A-Z]+)(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

export const SERVICE_SHEETS = ['Manual', 'CBD', 'Overview', 'История изменений'];
export const TEMPLATE_SHEET = 'CLC';
export const MAX_PARTS = 10; // строк в Overview

export async function openWorkbook(buf) {
  const files = await unzip(buf);
  const text = (n) => (files.has(n) ? (typeof files.get(n) === 'string' ? files.get(n) : td.decode(files.get(n))) : null);
  const strings = [...(text('xl/sharedStrings.xml') || '').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => [...m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, '').matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unesc(t[1])).join(''));
  const wbXml = text('xl/workbook.xml');
  const rels = Object.fromEntries([...text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\s[^>]*>/g)].map((m) => [attr(m[0], 'Id'), attr(m[0], 'Target')]));
  const sheets = [...wbXml.matchAll(/<sheet\s[^>]*>/g)].map((m) => {
    const path = 'xl/' + rels[attr(m[0], 'r:id')].replace(/^\/?(xl\/)?/, '');
    return { name: attr(m[0], 'name'), tag: m[0], path, cells: readCells(text(path), strings) };
  });
  const names = [...wbXml.matchAll(/<definedName\s([^>]*)>([\s\S]*?)<\/definedName>/g)].map((m) => ({
    name: attr(m[1], 'name'), local: attr(m[1], 'localSheetId') === null ? null : sheets[+attr(m[1], 'localSheetId')].name, ref: unesc(m[2]),
  }));
  return { files, text, sheets, names, wbXml };
}

function readCells(xml, strings) {
  const cells = new Map();
  const shared = {};
  for (const m of xml.matchAll(CELL)) {
    const [, col, row, attrs, body = ''] = m;
    const type = attr(attrs, 't');
    const fm = body.match(/<f([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/);
    const vm = body.match(/<v>([\s\S]*?)<\/v>/);
    let value = null;
    if (type === 'inlineStr') value = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unesc(t[1])).join('');
    else if (vm) value = type === 's' ? strings[+vm[1]] : type === 'str' ? unesc(vm[1]) : type === 'e' ? new XlError(unesc(vm[1])) : type === 'b' ? vm[1] === '1' : +vm[1];
    const cell = { col: colNum(col), row: +row, value };
    if (fm) {
      const si = attr(fm[1], 'si');
      if (fm[2]) cell.formula = { src: unesc(fm[2]), dr: 0, dc: 0 };
      if (attr(fm[1], 't') === 'shared') {
        if (fm[2]) shared[si] = { src: cell.formula.src, row: cell.row, col: cell.col };
        else if (shared[si]) cell.formula = { src: shared[si].src, dr: cell.row - shared[si].row, dc: cell.col - shared[si].col };
      }
    }
    cells.set(col + row, cell);
  }
  return cells;
}

/** Пересчёт всех формул книги из введённых значений. Возвращает (sheet, 'A1') => значение. */
export function calculate(sheets, names) {
  const bySheet = new Map(sheets.map((s) => [s.name.toLowerCase(), s]));
  const done = new Map(), busy = new Set(), asts = new Map();
  const book = {
    hasSheet: (n) => bySheet.has(String(n).toLowerCase()),
    name(sheet, name) {
      const same = (x) => x.name.toLowerCase() === name.toLowerCase();
      const d = names.find((x) => same(x) && x.local && x.local.toLowerCase() === sheet.toLowerCase()) || names.find((x) => same(x) && !x.local);
      const m = d && d.ref.match(/^(?:'((?:[^']|'')+)'|([^'!#]+))!\$?([A-Z]+)\$?(\d+)$/);
      const to = m && (m[1] ? m[1].replace(/''/g, "'") : m[2]);
      return to && bySheet.has(to.toLowerCase()) ? { sheet: to, col: colNum(m[3]), row: +m[4] } : null;
    },
    value(sheet, col, row) {
      const s = bySheet.get(sheet.toLowerCase()), key = colName(col) + row, id = s.name + '!' + key;
      const c = s.cells.get(key);
      let v = c ? c.value : null;
      if (c && c.formula) {
        if (done.has(id)) v = done.get(id);
        else {
          if (busy.has(id)) throw new Error(`циклическая ссылка: ${id}`);
          busy.add(id);
          const src = c.formula.src;
          if (!asts.has(src)) asts.set(src, parse(src));
          try {
            v = evaluate(asts.get(src), { sheet: s.name, row: c.row, dr: c.formula.dr, dc: c.formula.dc }, book);
            if (v === null) v = 0;
          } catch (e) { if (!(e instanceof XlError)) throw e; v = e; }
          busy.delete(id);
          done.set(id, v);
        }
      }
      if (v instanceof XlError) throw v;
      return v;
    },
  };
  return (sheet, ref) => {
    const m = ref.match(/^([A-Z]+)(\d+)$/);
    try { return book.value(sheet, colNum(m[1]), +m[2]); } catch (e) { if (e instanceof XlError) return e; throw e; }
  };
}

function cellXml(ref, style, value, formula = '') {
  const s = style ? ` s="${style}"` : '';
  if (value === null || value === undefined || value === '') return formula ? `<c r="${ref}"${s} t="str">${formula}<v></v></c>` : `<c r="${ref}"${s}/>`;
  if (value instanceof XlError) return `<c r="${ref}"${s} t="e">${formula}<v>${esc(value.code)}</v></c>`;
  if (typeof value === 'boolean') return `<c r="${ref}"${s} t="b">${formula}<v>${+value}</v></c>`;
  if (typeof value === 'number') return `<c r="${ref}"${s}>${formula}<v>${value}</v></c>`;
  return formula ? `<c r="${ref}"${s} t="str">${formula}<v>${esc(value)}</v></c>` : `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
}

/** Переписывает XML листа: введённые значения + посчитанные значения формул. */
function writeSheet(xml, sheetName, inputs, get) {
  const left = new Map(Object.entries(inputs));
  xml = xml.replace(CELL, (whole, col, row, attrs, body = '') => {
    const ref = col + row, style = attr(attrs, 's');
    const f = body.match(/<f[^>]*?(?:\/>|>[\s\S]*?<\/f>)/);
    if (left.has(ref)) { const v = left.get(ref); left.delete(ref); return cellXml(ref, style, v); }
    return f ? cellXml(ref, style, get(sheetName, ref), f[0]) : whole;
  });
  for (const [ref, v] of left) {
    if (v === null || v === '') continue;
    const [, col, row] = ref.match(/^([A-Z]+)(\d+)$/);
    const rowRe = new RegExp(`(<row r="${row}"[^>]*?)(?:/>|>([\\s\\S]*?)</row>)`);
    if (!rowRe.test(xml)) throw new Error(`в шаблоне нет строки ${row} (ячейка ${ref})`);
    xml = xml.replace(rowRe, (_, open, inner = '') => {
      const after = [...inner.matchAll(/<c r="([A-Z]+)\d+"/g)].find((m) => colNum(m[1]) > colNum(col));
      const at = after ? after.index : inner.length;
      return `${open}>${inner.slice(0, at)}${cellXml(ref, null, v)}${inner.slice(at)}</row>`;
    });
  }
  return xml;
}

export function checkSheetName(name) {
  if (!name) return 'не указан артикул';
  if (name.length > 31) return 'артикул длиннее 31 знака, Excel не даст так назвать лист';
  if (/[\[\]:*?\/\\']/.test(name)) return 'в артикуле нельзя использовать знаки [ ] : * ? / \\ и апостроф';
  if (SERVICE_SHEETS.some((s) => s.toLowerCase() === name.toLowerCase())) return `артикул совпадает с названием служебного листа «${name}»`;
  return null;
}

/**
 * parts: [{ article, cells: {A1: значение} }], common: ячейки, одинаковые на всех листах деталей.
 * overrides: { 'CBD': {A1: v} } — ячейки служебных листов. Возвращает { bytes, get }.
 */
export async function buildCalc(template, { parts, common = {}, overrides = {} }) {
  if (!parts.length || parts.length > MAX_PARTS) throw new Error(`деталей должно быть от 1 до ${MAX_PARTS}`);
  const seen = new Set();
  for (const p of parts) {
    const bad = checkSheetName(p.article) || (seen.has(p.article.toLowerCase()) ? `артикул «${p.article}» повторяется` : null);
    if (bad) throw new Error(bad);
    seen.add(p.article.toLowerCase());
  }
  const wb = await openWorkbook(template);
  const { files, text } = wb;
  const src = wb.sheets.find((s) => s.name === TEMPLATE_SHEET);
  if (!src) throw new Error(`в шаблоне нет листа «${TEMPLATE_SHEET}»`);
  const quoted = (n) => `'${n}'`;
  const localNames = wb.names.filter((n) => n.local === TEMPLATE_SHEET);
  let ct = text('[Content_Types].xml'), wbRels = text('xl/_rels/workbook.xml.rels');

  // Мёртвая внешняя ссылка на старый CLC_NEW.xlsx: убираем (согласовано с В. Чвиховским 20.11.2026).
  const dropExternal = (xml) => xml.replace(/\*\(1\+'\[\d+\][^']*'![A-Z]+\d+\)/g, '');
  let srcXml = dropExternal(text(src.path));
  for (const c of src.cells.values()) if (c.formula) c.formula.src = c.formula.src.replace(/\*\(1\+'\[\d+\][^']*'![A-Z]+\d+\)/g, '');
  for (const n of [...files.keys()]) if (n.startsWith('xl/externalLinks/') || n === 'xl/calcChain.xml') files.delete(n);
  ct = ct.replace(/<Override [^>]*(externalLink|calcChain)[^>]*\/>/g, '');
  wbRels = wbRels.replace(/<Relationship [^>]*(externalLink|calcChain)[^>]*\/>/g, '');

  // Листы деталей: первый — сам CLC под новым именем, остальные — копии.
  const partSheets = parts.map((p, i) => {
    if (i === 0) return { ...src, name: p.article, xml: srcXml, tag: src.tag.replace(/name="[^"]*"/, `name="${esc(p.article)}"`) };
    const n = 100 + i, path = `xl/worksheets/sheet${n}.xml`;
    const xml = srcXml.replace(/ xr:uid="[^"]*"/g, '').replace(/ codeName="[^"]*"/g, '').replace(/ tabSelected="1"/g, '');
    copyParts(files, text, src.path, path, i, (override) => { ct = ct.replace('</Types>', override + '</Types>'); });
    ct = ct.replace('</Types>', `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
    wbRels = wbRels.replace('</Relationships>', `<Relationship Id="rIdPart${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/></Relationships>`);
    return { name: p.article, path, xml, cells: new Map([...src.cells].map(([k, c]) => [k, { ...c }])), tag: `<sheet name="${esc(p.article)}" sheetId="${n}" r:id="rIdPart${i}"/>` };
  });
  const at = wb.sheets.indexOf(src);
  const sheets = [...wb.sheets.slice(0, at), ...partSheets, ...wb.sheets.slice(at + 1)];
  // Имена листа CLC получает каждый лист детали. Так же и общие имена книги, что смотрят на CLC
  // («Производит.», «ВесДет»…): Excel при копировании листа делает для копии такие же локальные.
  const onClc = /^'?CLC'?!/;
  const global = wb.names.filter((n) => !n.local && onClc.test(n.ref));
  const retarget = (n, sheet) => ({ ...n, ref: n.ref.replace(onClc, () => quoted(sheet) + '!') });
  const names = [
    ...wb.names.filter((n) => n.local !== TEMPLATE_SHEET && !global.includes(n)),
    ...global.map((n) => retarget(n, partSheets[0].name)),
    ...partSheets.flatMap((s) => [
      ...localNames.map((n) => ({ ...retarget(n, s.name), local: s.name })),
      ...(s === partSheets[0] ? [] : global.filter((g) => !localNames.some((l) => l.name === g.name)).map((g) => ({ ...retarget(g, s.name), local: s.name }))),
    ]),
  ];

  // Введённые значения
  const inputs = new Map();
  partSheets.forEach((s, i) => inputs.set(s.name, { ...common, ...parts[i].cells }));
  const overview = {};
  for (let i = 0; i < MAX_PARTS; i++) overview[`D${9 + i}`] = parts[i] ? parts[i].article : null;
  inputs.set('Overview', { ...overview, ...overrides.Overview });
  inputs.set('CBD', { L12: parts[0].article, ...overrides.CBD });
  for (const s of sheets) for (const [ref, v] of Object.entries(inputs.get(s.name) || {})) {
    const m = ref.match(/^([A-Z]+)(\d+)$/);
    s.cells.set(ref, { col: colNum(m[1]), row: +m[2], value: v === '' ? null : v });
  }
  const get = calculate(sheets, names);

  for (const s of sheets) files.set(s.path, writeSheet(s.xml ?? text(s.path), s.name, inputs.get(s.name) || {}, get));

  // workbook.xml: порядок листов, имена (localSheetId по новому порядку), полный пересчёт при открытии
  const definedNames = names.map((n) => `<definedName name="${esc(n.name)}"${n.local ? ` localSheetId="${sheets.findIndex((s) => s.name === n.local)}"` : ''}>${esc(n.ref)}</definedName>`).join('');
  files.set('xl/workbook.xml', wb.wbXml
    .replace(/<sheets>[\s\S]*<\/sheets>/, () => `<sheets>${sheets.map((s) => s.tag).join('')}</sheets>`)
    .replace(/<externalReferences>[\s\S]*<\/externalReferences>/, '')
    .replace(/<definedNames>[\s\S]*<\/definedNames>/, () => `<definedNames>${definedNames}</definedNames>`)
    .replace(/<calcPr([^>]*?)\/>/, '<calcPr$1 fullCalcOnLoad="1"/>')
    .replace(/activeTab="\d+"/, 'activeTab="1"'));
  files.set('xl/_rels/workbook.xml.rels', wbRels);
  files.set('[Content_Types].xml', ct);
  const app = text('docProps/app.xml');
  if (app) files.set('docProps/app.xml', app.replace(/<HeadingPairs>[\s\S]*<\/HeadingPairs>/, '').replace(/<TitlesOfParts>[\s\S]*<\/TitlesOfParts>/, ''));
  return { bytes: await zip(files), get, sheets: sheets.map((s) => s.name) };
}

// Копия рисунка и примечаний листа. Ветки комментариев и настройки принтера в копии не переносим.
function copyParts(files, text, from, to, i, addOverride) {
  const relsPath = (p) => p.replace(/([^/]+)$/, '_rels/$1.rels');
  let rels = text(relsPath(from));
  if (!rels) return;
  rels = rels.replace(/<Relationship [^>]*(threadedComment|printerSettings)[^>]*\/>/g, '');
  rels = rels.replace(/Target="\.\.\/(drawings\/drawing|drawings\/vmlDrawing|comments)(\d+)\.(xml|vml)"/g, (_, kind, n, ext) => {
    const oldPath = `xl/${kind}${n}.${ext}`, newName = `${kind}${100 + i}.${ext}`;
    let body = text(oldPath);
    if (kind === 'drawings/vmlDrawing') body = body.replace(/(<o:idmap [^>]*data=")\d+"/, `$1${100 + i}"`).replace(/_x0000_s(\d+)/g, (m, id) => `_x0000_s${(100 + i) * 1024 + (+id % 1024)}`);
    files.set(`xl/${newName}`, body);
    if (kind === 'drawings/drawing') {
      const r = text(relsPath(oldPath));
      if (r) files.set(relsPath(`xl/${newName}`), r);
      addOverride(`<Override PartName="/xl/${newName}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
    }
    if (kind === 'comments') addOverride(`<Override PartName="/xl/${newName}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>`);
    return `Target="../${newName}"`;
  });
  files.set(relsPath(to), rels);
}
