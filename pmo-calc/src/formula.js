// Вычислитель тех формул Excel, что есть в шаблоне калькуляции. Благодаря этому расчёт берётся из самого
// шаблона, а не переписывается в коде. Незнакомая функция — громкая ошибка, а не тихий ноль.

export class XlError { constructor(code) { this.code = code; } toString() { return this.code; } }
const fail = (c) => { throw new XlError(c); };

export const colNum = (s) => [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
export const colName = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

const TOKEN = /\s*(?:("(?:[^"]|"")*")|((?:'(?:[^']|'')+'|\[\d+\][^!]*)!)?(\$?[A-Z]{1,3}\$?\d+)(?![\w(])|(#REF!|#VALUE!|#DIV\/0!|#N\/A|#NAME\?)|(\d+(?:\.\d+)?(?:E[+-]?\d+)?)|([A-Za-zА-Яа-яЁё_][\wА-Яа-яЁё.]*)|(<>|<=|>=|[-+*/^&=<>%(),:]))/y;

export function parse(src) {
  const t = [];
  TOKEN.lastIndex = 0;
  const s = src.trim();
  while (TOKEN.lastIndex < s.length) {
    const at = TOKEN.lastIndex, m = TOKEN.exec(s);
    if (!m) throw new Error(`формула не разобрана: ${src} @${at}`);
    if (m[1]) t.push({ k: 'str', v: m[1].slice(1, -1).replace(/""/g, '"') });
    else if (m[3]) {
      const r = m[3].match(/(\$?)([A-Z]+)(\$?)(\d+)/);
      t.push({ k: 'ref', sheet: m[2] ? unquote(m[2].slice(0, -1)) : null, col: colNum(r[2]), row: +r[4], absCol: !!r[1], absRow: !!r[3] });
    } else if (m[4]) t.push({ k: 'err', v: m[4] });
    else if (m[5]) t.push({ k: 'num', v: +m[5] });
    else if (m[6]) t.push({ k: 'name', v: m[6] });
    else t.push({ k: 'op', v: m[7] });
  }
  let i = 0;
  const is = (v) => t[i] && t[i].k === 'op' && t[i].v === v;
  const eat = (v) => (is(v) ? (i++, true) : false);
  const need = (v) => { if (!eat(v)) throw new Error(`формула: ожидалось «${v}»: ${src}`); };
  const level = (ops, next) => () => {
    let a = next();
    while (t[i] && t[i].k === 'op' && ops.includes(t[i].v)) { const op = t[i++].v; a = { k: 'bin', op, a, b: next() }; }
    return a;
  };
  const primary = () => {
    const x = t[i++];
    if (!x) throw new Error(`формула оборвана: ${src}`);
    if (x.k === 'op' && x.v === '(') { const e = expr(); need(')'); return e; }
    if (x.k === 'ref') { if (eat(':')) return { k: 'range', from: x, to: t[i++] }; return x; }
    if (x.k === 'name') {
      if (!is('(')) return x;
      i++;
      const args = [];
      if (!eat(')')) { do args.push(is(',') || is(')') ? { k: 'num', v: 0 } : expr()); while (eat(',')); need(')'); }
      return { k: 'call', fn: x.v.replace(/^_xlfn\./i, '').toUpperCase(), args };
    }
    if (x.k === 'op') throw new Error(`формула: лишнее «${x.v}»: ${src}`);
    return x;
  };
  const unary = () => (eat('-') ? { k: 'neg', a: unary() } : eat('+') ? unary() : primary());
  const percent = () => { let a = unary(); while (eat('%')) a = { k: 'bin', op: '/', a, b: { k: 'num', v: 100 } }; return a; };
  const pow = level(['^'], percent), mul = level(['*', '/'], pow), add = level(['+', '-'], mul), cat = level(['&'], add);
  const expr = level(['=', '<>', '<', '>', '<=', '>='], cat);
  const ast = expr();
  if (i !== t.length) throw new Error(`формула разобрана не полностью: ${src}`);
  return ast;
}
const unquote = (s) => (s.startsWith("'") ? s.slice(1, -1).replace(/''/g, "'") : s);

export const toNum = (v) => {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return +v;
  const n = v.trim() === '' ? NaN : Number(v.replace(',', '.'));
  return Number.isFinite(n) ? n : fail('#VALUE!');
};
const toStr = (v) => (v === null || v === undefined ? '' : typeof v === 'boolean' ? String(v).toUpperCase() : String(v));
const compare = (a, b) => {
  if (a === null) a = typeof b === 'string' ? '' : 0;
  if (b === null) b = typeof a === 'string' ? '' : 0;
  if (typeof a !== typeof b) return typeof a === 'string' ? 1 : -1;
  if (typeof a === 'string') { a = a.toLowerCase(); b = b.toLowerCase(); }
  return a < b ? -1 : a > b ? 1 : 0;
};
// Округление как в Excel: сначала 15 значащих цифр, чтобы 2.0000000000000004 не стало 3.
const clean = (x) => Number(x.toPrecision(15));
const roundTo = (x, d, f) => { const m = 10 ** d; return (Math.sign(x) * f(clean(Math.abs(x) * m))) / m; };

/** book: { value(sheet, col, row), name(sheet, name) → {sheet,col,row}|null, hasSheet(sheet) } */
export function evaluate(ast, ctx, book) {
  const ev = (n) => evaluate(n, ctx, book);
  const target = (r) => {
    const sheet = r.sheet ?? ctx.sheet;
    if (!book.hasSheet(sheet)) fail('#REF!');
    return { sheet, col: r.col + (r.absCol ? 0 : ctx.dc), row: r.row + (r.absRow ? 0 : ctx.dr) };
  };
  switch (ast.k) {
    case 'num': case 'str': return ast.v;
    case 'err': return fail(ast.v);
    case 'ref': { const r = target(ast); return book.value(r.sheet, r.col, r.row); }
    case 'name': {
      const r = book.name(ctx.sheet, ast.v);
      return r ? book.value(r.sheet, r.col, r.row) : fail('#REF!');
    }
    case 'neg': return -toNum(ev(ast.a));
    case 'bin': {
      const a = ev(ast.a), b = ev(ast.b);
      switch (ast.op) {
        case '+': return toNum(a) + toNum(b);
        case '-': return toNum(a) - toNum(b);
        case '*': return toNum(a) * toNum(b);
        case '/': { const x = toNum(a), y = toNum(b); return y === 0 ? fail('#DIV/0!') : x / y; }
        case '^': return toNum(a) ** toNum(b);
        case '&': return toStr(a) + toStr(b);
        case '=': return compare(a, b) === 0;
        case '<>': return compare(a, b) !== 0;
        case '<': return compare(a, b) < 0;
        case '>': return compare(a, b) > 0;
        case '<=': return compare(a, b) <= 0;
        case '>=': return compare(a, b) >= 0;
      }
      break;
    }
    case 'call': {
      const A = ast.args;
      switch (ast.fn) {
        case 'IF': { const c = ev(A[0]); return (typeof c === 'string' ? fail('#VALUE!') : toNum(c)) ? ev(A[1]) : A[2] ? ev(A[2]) : false; }
        case 'IFERROR':
          try { return ev(A[0]); } catch (e) { if (!(e instanceof XlError)) throw e; return A[1] ? ev(A[1]) : ''; }
        case 'SUM': return A.reduce((s, a) => {
          if (a.k !== 'range') return s + toNum(ev(a));
          const f = target(a.from), to = target({ ...a.to, sheet: a.from.sheet });
          for (let r = f.row; r <= to.row; r++) for (let c = f.col; c <= to.col; c++) { const v = book.value(f.sheet, c, r); if (typeof v === 'number') s += v; }
          return s;
        }, 0);
        case 'ROUNDUP': return roundTo(toNum(ev(A[0])), toNum(ev(A[1])), Math.ceil);
        case 'ROUNDDOWN': return roundTo(toNum(ev(A[0])), toNum(ev(A[1])), Math.floor);
        case 'CEILING.MATH': { const x = toNum(ev(A[0])), sig = Math.abs(A[1] ? toNum(ev(A[1])) : 1); return sig === 0 ? 0 : Math.ceil(clean(x / sig)) * sig; }
        case 'ROW': return ctx.row;
        case 'SUBSTITUTE': return toStr(ev(A[0])).split(toStr(ev(A[1]))).join(toStr(ev(A[2])));
        case 'OR': return A.map((a) => toNum(ev(a))).some(Boolean);
        case 'AND': return A.map((a) => toNum(ev(a))).every(Boolean);
        case 'INDIRECT': {
          const s = toStr(ev(A[0])), m = s.match(/^(?:'((?:[^']|'')+)'|([^'!]+))!(.+)$/);
          const sheet = m ? (m[1] ? m[1].replace(/''/g, "'") : m[2]) : ctx.sheet, what = m ? m[3] : s;
          if (!book.hasSheet(sheet)) fail('#REF!');
          const a = what.match(/^\$?([A-Z]{1,3})\$?(\d+)$/);
          const r = a ? { sheet, col: colNum(a[1]), row: +a[2] } : book.name(sheet, what);
          return r ? book.value(r.sheet, r.col, r.row) : fail('#REF!');
        }
        default: throw new Error(`функция ${ast.fn} не поддерживается`);
      }
    }
  }
  throw new Error(`не вычисляется: ${ast.k}`);
}
