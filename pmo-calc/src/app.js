import { GROUPS, LISTS, toBuildInput, validate } from './fields.js';
import { buildCalc, MAX_PARTS } from './workbook.js';
import { parseCalc } from '../../calc-checker/src/parse.js';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k !== null && k !== undefined));
  return n;
};
const fmt = (v, d = 0) => (typeof v === 'number' && isFinite(v) ? v.toLocaleString('ru-RU', { maximumFractionDigits: d, minimumFractionDigits: d }) : '—');
const b64 = { enc: (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode(...u8.subarray(i, i + 32768)); return btoa(s); }, dec: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) };

const task = new URLSearchParams(location.search).get('task') || sessionStorage.getItem('pmoTask');
const SESSION = 'pmoSession', draftKey = () => `pmoDraft:${task}`;
let ctx, template, data, built = null, buildNo = 0, active = 0, ratesOpen = false, notice = '';
const summaries = new Map(); // деталь → цифры расчёта (пока значения детали не менялись)

async function api(action, body = {}) {
  // text/plain — чтобы браузер не делал предварительный OPTIONS-запрос
  const r = await fetch(window.PMO_API, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ action, session: localStorage.getItem(SESSION), ...body }) });
  const j = await r.json();
  if (j.error === 'auth') { localStorage.removeItem(SESSION); await login(); }
  if (j.error) throw new Error(j.message || j.error);
  return j;
}

// Вход через Planfix (OAuth + PKCE): код возвращается на эту же страницу, секрет есть только на сервере.
const b64url = (u8) => b64.enc(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function login() {
  const { authorizeUrl, clientId } = await api('config');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('pmoPkce', JSON.stringify({ verifier, state }));
  sessionStorage.setItem('pmoTask', task || '');
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: location.origin + location.pathname, scope: 'userinfo', state, code_challenge: challenge, code_challenge_method: 'S256' });
  location.href = `${authorizeUrl}?${q}`;
  await new Promise(() => {});
}
async function finishLogin() {
  const q = new URLSearchParams(location.search);
  if (!q.get('code')) return;
  const saved = JSON.parse(sessionStorage.getItem('pmoPkce') || 'null');
  if (!saved || saved.state !== q.get('state')) throw new Error('вход не завершён: откройте приложение из задачи ещё раз');
  const { session } = await api('auth', { code: q.get('code'), verifier: saved.verifier, redirectUri: location.origin + location.pathname });
  localStorage.setItem(SESSION, session);
  history.replaceState(null, '', `${location.pathname}?task=${encodeURIComponent(task)}`);
}

const fieldsAll = GROUPS.flatMap((g) => g.fields);
const newPart = () => {
  const p = { ops: [], tools: [], confirmed: {} };
  for (const f of fieldsAll) p[f.id] = f.def ? String(ctx.defaults[f.def] ?? '') : '';
  return p;
};
// Шапка запроса берётся из задачи и не редактируется.
const requestInfo = () => ({ calcDate: new Date().toISOString().slice(0, 10), author: ctx.user.name, requestCode: ctx.request.code || '', requestNumber: ctx.request.number || '', requestDate: ctx.request.date || '' });
const newData = () => ({ common: requestInfo(), parts: [newPart()] });
const ruDate = (iso) => (iso ? iso.split('-').reverse().join('.') : '');

function input(f, value, onInput, id) {
  const n = f.type === 'select' ? el('select', {}, ...f.options.map((o) => el('option', { value: o, textContent: o }))) : el('input', { type: 'text', inputMode: f.type === 'num' ? 'decimal' : 'text' });
  n.value = value ?? '';
  if (id) n.dataset.key = id;
  n.addEventListener('input', () => { onInput(n.value); changed(); });
  return n;
}

function addPart(part) {
  data.parts.push(part);
  active = data.parts.length - 1;
  render();
}
function removePart(i) {
  if (!confirm(`Удалить деталь ${i + 1}?`)) return;
  data.parts.splice(i, 1);
  if (active > i || active >= data.parts.length) active -= 1;
  render();
}

function partForm(p, i) {
  const form = el('div');
  for (const g of GROUPS) {
    const grid = el('div', { className: 'grid' });
    for (const f of g.fields) {
      const n = input(f, p[f.id], (v) => { p[f.id] = v; if (f.confirm) p.confirmed[f.id] = true; }, `${i}:${f.id}`);
      if (f.confirm) n.addEventListener('focus', () => { if (!p.confirmed[f.id]) { p.confirmed[f.id] = true; changed(); } });
      grid.append(el('label', {}, el('span', { textContent: f.label + (f.req ? ' *' : '') }), n, el('small', { className: 'hint' })));
    }
    if (g.collapsed) {
      const d = el('details', { className: 'card', open: ratesOpen }, el('summary', { textContent: `${g.title} — по умолчанию из справочника` }), grid);
      d.addEventListener('toggle', () => { ratesOpen = d.open; });
      form.append(d);
    } else form.append(el('section', { className: 'card' }, el('h3', { textContent: g.title }), grid));
  }
  for (const l of LISTS) {
    const table = el('table', {}, el('tr', {}, ...l.fields.map((f) => el('th', { textContent: f.label })), el('th')));
    p[l.id].forEach((row, j) => table.append(el('tr', {},
      ...l.fields.map((f) => el('td', {}, input(f, row[f.id], (v) => { row[f.id] = v; }))),
      el('td', { className: 'x' }, el('button', { textContent: '×', title: 'Убрать строку', onclick: () => { p[l.id].splice(j, 1); render(); } })))));
    form.append(el('section', { className: 'card' }, el('h3', { textContent: l.title }), ...(p[l.id].length ? [table] : []),
      el('small', { className: 'hint', id: `hint-${l.id}` }),
      el('button', { textContent: '+ добавить', disabled: p[l.id].length >= l.rows.length, onclick: () => { p[l.id].push({}); render(); } })));
  }
  return form;
}

function render() {
  const c = data.common;
  const request = [c.requestCode, c.requestNumber && `№ ${c.requestNumber}`, c.requestDate && `от ${ruDate(c.requestDate)}`].filter(Boolean).join(' ');
  $('#app').replaceChildren(
    el('header', {},
      el('h1', { textContent: ctx.taskName }),
      el('p', { textContent: [request && `Запрос ${request}`, `Подготовил: ${c.author}`, `Калькуляция от ${ruDate(c.calcDate)}`].filter(Boolean).join('  ·  ') })),
    el('nav', { id: 'parts' }),
    partForm(data.parts[active], active),
  );
  $('#foot').hidden = false;
  changed();
}

/** Карточки деталей сверху: выбор, итоги по каждой, добавление, копия, удаление. */
function renderParts(errors) {
  const full = data.parts.length >= MAX_PARTS;
  const cards = data.parts.map((p, i) => {
    const left = errors.filter((e) => e.part === i).length;
    const sum = summaries.get(p)?.values;
    const open = () => { if (active !== i) { active = i; render(); } };
    const button = (text, onclick, disabled = false) => el('button', { textContent: text, disabled, onclick: (e) => { e.stopPropagation(); onclick(); } });
    return el('div', { className: `part${i === active ? ' active' : ''}`, tabIndex: 0, onclick: open, onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); } },
      el('b', { textContent: p.article.trim() || `Деталь ${i + 1}` }),
      el('div', { className: 'mut cut', textContent: [p.descr, p.material].filter((v) => v.trim()).join(' · ') || 'без описания' }),
      el('div', { className: 'mut cut', textContent: p.qtyYear ? `${p.qtyYear} шт./год · ${p.machine}` : p.machine }),
      left ? el('div', { className: 'err', textContent: `Не заполнено: ${left}` })
        : sum ? el('div', { className: 'sum' }, el('span', { textContent: `${fmt(sum.price, 2)} ₽/шт.` }), el('span', { textContent: `ВМ ${fmt(sum.vm)} ₽/год` }))
          : el('div', { className: 'mut', textContent: 'считаем…' }),
      el('div', { className: 'actions' },
        button('Копировать', () => addPart({ ...structuredClone(p), article: '' }), full),
        data.parts.length > 1 ? button('Удалить', () => removePart(i)) : null));
  });
  $('#parts').replaceChildren(...cards, el('button', { className: 'part add', textContent: '+ Добавить деталь', disabled: full, onclick: () => addPart(newPart()) }));
}

/** Подсветка только открытой детали: пустые поля мягко, ошибки — с пояснением под полем. */
function mark(errors) {
  const p = data.parts[active];
  for (const n of document.querySelectorAll('[data-key]')) {
    const field = n.dataset.key.split(':')[1];
    const own = errors.filter((e) => e.part === active && e.field === field);
    const check = field === 'materialPrice' && !p.confirmed.materialPrice;
    const empty = own.length > 0 && !n.value;
    n.classList.toggle('empty', empty);
    n.classList.toggle('bad', own.length > 0 && !empty);
    n.classList.toggle('confirm', check);
    n.nextElementSibling.textContent = empty ? '' : own.map((e) => e.text.replace(/^.*?: /, '')).join('; ') || (check ? 'Значение по умолчанию — проверьте' : '');
  }
  for (const l of LISTS) { const h = $(`#hint-${l.id}`); if (h) h.textContent = errors.filter((e) => e.part === active && e.field === l.id).map((e) => e.text).join('; '); }
}

async function summarize(part, common, overrides) {
  const r = await buildCalc(template, { parts: [part], common, overrides });
  const o = (c) => r.get('Overview', `${c}9`), v = (c) => r.get(part.article, c);
  return { price: o('U'), minPrice: v('AT7'), moq: v('S37'), vm: o('AN'), hours: o('BV') };
}

let timer;
function changed() {
  localStorage.setItem(draftKey(), JSON.stringify(data));
  built = null; notice = ''; $('#save').disabled = $('#download').disabled = true;
  const errors = validate(data);
  data.parts.forEach((p) => { const s = summaries.get(p); if (s && s.key !== JSON.stringify(p)) summaries.delete(p); });
  renderParts(errors); mark(errors);
  clearTimeout(timer); timer = setTimeout(recalc, 250);
}

const status = (cls, text) => { $('#result').replaceChildren(el('div', { className: cls, textContent: text })); };

async function recalc() {
  const no = ++buildNo, errors = validate(data);
  try {
    const all = toBuildInput(data, ctx.defaults);
    for (const [i, p] of data.parts.entries()) {
      if (errors.some((e) => e.part === i) || summaries.has(p)) continue;
      const key = JSON.stringify(p), values = await summarize(all.parts[i], all.common, all.overrides);
      if (no !== buildNo) return;
      summaries.set(p, { key, values });
    }
    renderParts(errors);
    const incomplete = data.parts.findIndex((p, i) => errors.some((e) => e.part === i));
    const unchecked = data.parts.findIndex((p) => !p.confirmed.materialPrice);
    if (errors.length) return status('mut', incomplete < 0 ? errors[0].text : `Деталь ${incomplete + 1}: заполните выделенные поля`);
    if (unchecked >= 0) return status('mut', `Деталь ${unchecked + 1}: проверьте цену материала`);
    const r = await buildCalc(template, all);
    const check = parseCalc(r.bytes);
    if (no !== buildNo) return;
    const t = check.totals;
    if (check.status === 'ok') status('ok', `✓ Итого: ВМ ${fmt(t.vmYear)} ₽/год  ·  ${fmt(t.hoursYear, 1)} ч/год  ·  ${fmt(t.vmPerHour)} ₽/ч`);
    else status('err', `Проверка не пройдена: ${check.errors.map((e) => e.msg).join('; ')}`);
    const s = summaries.get(data.parts[active])?.values;
    if (s) $('#result').prepend(el('div', { className: 'mut', textContent: `Деталь ${active + 1}: ${fmt(s.price, 2)} ₽/шт.  ·  мин. ${fmt(s.minPrice, 2)}  ·  MOQ ${fmt(s.moq)}  ·  ${fmt(s.hours, 1)} ч/год` }));
    if (notice) $('#result').prepend(el('div', { className: 'ok', textContent: notice }));
    built = { bytes: r.bytes, name: `FS_CLC_${(data.common.requestCode || task || 'ПМО').replace(/[^\wА-Яа-яЁё.-]+/g, '_')}_v3.3.xlsx` };
    $('#download').disabled = false;
    $('#save').disabled = check.status !== 'ok';
  } catch (e) {
    if (no === buildNo) status('err', e.message);
  }
}

$('#download').onclick = () => {
  const a = el('a', { href: URL.createObjectURL(new Blob([built.bytes])), download: built.name });
  a.click(); URL.revokeObjectURL(a.href);
};
$('#save').onclick = async () => {
  const file = built;
  $('#save').disabled = true;
  try {
    const r = await api('save', { task, name: file.name, file: b64.enc(file.bytes) });
    notice = `Файл «${file.name}» добавлен в поле «Документы».${r.warnings?.length ? ` ${r.warnings.join('; ')}` : ''}`;
    $('#result').prepend(el('div', { className: 'ok', textContent: notice }));
  } catch (e) {
    $('#result').prepend(el('div', { className: 'err', textContent: `Не сохранено: ${e.message}` }));
    $('#save').disabled = false;
  }
};

try {
  if (!task) throw new Error('откройте приложение кнопкой из задачи «Клк»');
  await finishLogin();
  if (!localStorage.getItem(SESSION)) await login();
  ctx = await api('context', { task });
  template = b64.dec(ctx.template);
  data = JSON.parse(localStorage.getItem(draftKey()) || 'null') || newData();
  data.common = requestInfo();
  render();
} catch (e) {
  $('#app').textContent = `Не удалось открыть: ${e.message}`;
}
