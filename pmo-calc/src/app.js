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
let ctx, template, data, built = null, buildNo = 0, active = 0, ratesOpen = false, notice = '', dragging = false;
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

/** Плашки для поля с коротким списком значений: выбор в один клик. */
function chips(f, value, onInput, id) {
  const n = el('div', { className: 'chips', role: 'radiogroup', ariaLabel: f.label });
  const buttons = f.chips.map((o) => el('button', { type: 'button', textContent: o, role: 'radio', onclick: () => { select(o); onInput(o); changed(); } }));
  const select = (v) => {
    n.value = v;
    buttons.forEach((b, i) => { const on = f.chips[i] === v; b.className = on ? 'on' : ''; b.ariaChecked = String(on); });
  };
  select(String(value ?? ''));
  n.append(...buttons);
  if (id) n.dataset.key = id;
  return n;
}

function input(f, value, onInput, id) {
  if (f.chips) return chips(f, value, onInput, id);
  const n = el('input', { type: 'text', inputMode: f.type === 'num' ? 'decimal' : 'text' });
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
  const boxes = {};
  for (const g of GROUPS) {
    const grid = el('div', { className: 'grid' });
    for (const f of g.fields) {
      const n = input(f, p[f.id], (v) => { p[f.id] = v; if (f.confirm) p.confirmed[f.id] = true; }, `${i}:${f.id}`);
      if (f.confirm) n.addEventListener('focus', () => { if (!p.confirmed[f.id]) { p.confirmed[f.id] = true; changed(); } });
      grid.append(el(f.chips ? 'div' : 'label', { className: `field f-${f.id}` }, el('span', { textContent: f.label + (f.req ? ' *' : '') }), n, el('small', { className: 'hint' })));
    }
    if (g.collapsed) {
      const d = el('details', { className: 'card', open: ratesOpen }, el('summary', { textContent: `${g.title} — по умолчанию из справочника` }), grid);
      d.addEventListener('toggle', () => { ratesOpen = d.open; });
      boxes[g.title] = d;
    } else boxes[g.title] = el('section', { className: 'card' }, el('h3', { textContent: g.title }), grid);
    grid.classList.add(g.title === 'Деталь' ? 'g-part' : 'g-half');
  }
  for (const l of LISTS) {
    const table = el('table', {}, el('tr', {}, ...l.fields.map((f) => el('th', { textContent: f.label })), el('th')));
    p[l.id].forEach((row, j) => table.append(el('tr', {},
      ...l.fields.map((f) => el('td', {}, input(f, row[f.id], (v) => { row[f.id] = v; }))),
      el('td', { className: 'x' }, el('button', { textContent: '×', title: 'Убрать строку', onclick: () => { p[l.id].splice(j, 1); render(); } })))));
    boxes[l.id] = el('section', { className: 'card' }, el('h3', { textContent: l.title }), ...(p[l.id].length ? [table] : []),
      el('small', { className: 'hint', id: `hint-${l.id}` }),
      el('button', { textContent: '+ добавить', disabled: p[l.id].length >= l.rows.length, onclick: () => { p[l.id].push({}); render(); } }));
  }
  return el('div', {}, boxes['Деталь'], el('div', { className: 'cols' },
    el('div', {}, boxes['Обработка'], boxes.ops, boxes['Ставки']),
    el('div', {}, boxes['Материал'], boxes.tools)));
}

function render() {
  const scroll = $('#parts')?.scrollLeft || 0;
  const c = data.common;
  const request = [c.requestCode, c.requestNumber && `№ ${c.requestNumber}`, c.requestDate && `от ${ruDate(c.requestDate)}`].filter(Boolean).join(' ');
  $('#app').replaceChildren(
    el('header', {},
      el('div', {},
        el('h1', { textContent: ctx.taskName }),
        el('p', { textContent: [request && `Запрос ${request}`, `Подготовил: ${c.author}`, `Калькуляция от ${ruDate(c.calcDate)}`].filter(Boolean).join('  ·  ') })),
      el('div', { id: 'totals' })),
    el('nav', { id: 'parts' }),
    partForm(data.parts[active], active),
  );
  $('#foot').hidden = false;
  changed();
  const nav = $('#parts');
  nav.scrollLeft = scroll;
  const card = nav.children[active];
  if (card?.getBoundingClientRect) {
    const r = nav.getBoundingClientRect(), c = card.getBoundingClientRect(), right = r.right - 160;
    if (c.left < r.left) nav.scrollLeft -= r.left - c.left;
    else if (c.right > right) nav.scrollLeft += c.right - right;
  }
}

const ICONS = {
  drag: '<svg width="10" height="18" viewBox="0 0 10 18" fill="currentColor">' + [2, 7, 12, 17].map((y) => `<circle cx="2" cy="${y - 1}" r="1.5"/><circle cx="8" cy="${y - 1}" r="1.5"/>`).join('') + '</svg>',
  copy: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>',
  trash: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>',
};

/** Ряд карточек деталей: номер, выбор, итоги по каждой, перетаскивание, копия, удаление. */
function renderParts(errors) {
  renderTotals();
  if (dragging) return;
  const full = data.parts.length >= MAX_PARTS;
  const cards = data.parts.map((p, i) => {
    const left = errors.filter((e) => e.part === i).length;
    const sum = summaries.get(p)?.values;
    const open = () => { if (active !== i) { active = i; render(); } };
    const icon = (name, title, onclick, disabled = false) => el('button', { className: 'icon', innerHTML: ICONS[name], title, ariaLabel: title, disabled, onclick: (e) => { e.stopPropagation(); onclick?.(); } });
    const handle = icon('drag', 'Перетащить');
    handle.classList.add('handle');
    const card = el('div', { className: `part${i === active ? ' active' : ''}`, tabIndex: 0, onclick: open, onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); } },
      el('div', { className: 'top' }, el('span', { className: 'no', textContent: i + 1 }), el('b', { textContent: p.article.trim() || 'без артикула' }), handle),
      el('div', { className: 'mut cut', textContent: [p.descr, p.material].filter((v) => v.trim()).join(' · ') || 'без описания' }),
      el('div', { className: 'mut cut', textContent: p.qtyYear ? `${p.qtyYear} шт./год · ${p.machine}` : p.machine }),
      left ? el('div', { className: 'err', textContent: `Не заполнено: ${left}` })
        : sum ? el('div', { className: 'sum' }, el('span', { textContent: `${fmt(sum.price, 2)} ₽/шт.` }), el('span', { textContent: `ВМ ${fmt(sum.vm)} ₽/год` }))
          : el('div', { className: 'mut', textContent: 'считаем…' }),
      el('div', { className: 'actions' },
        icon('copy', 'Копировать деталь', () => addPart({ ...structuredClone(p), article: '' }), full),
        data.parts.length > 1 ? icon('trash', 'Удалить деталь', () => removePart(i)) : null));
    card.part = p;
    handle.onpointerdown = (e) => startDrag(e, card);
    return card;
  });
  $('#parts').replaceChildren(...cards, el('button', { className: 'part add', textContent: '+ Добавить деталь', disabled: full, onclick: () => addPart(newPart()) }));
}

/** Перетаскивание карточки: номера меняются на ходу, у краёв ряд прокручивается сам. */
function startDrag(e, card) {
  if (e.button) return;
  e.preventDefault();
  const nav = $('#parts'), add = nav.querySelector('.add');
  const cards = () => [...nav.querySelectorAll('.part:not(.add)')];
  let x = e.clientX, frame;
  dragging = true;
  card.classList.add('drag');
  const place = () => {
    const next = cards().filter((c) => c !== card).find((c) => { const r = c.getBoundingClientRect(); return x < r.left + r.width / 2; }) || add;
    if (card.nextElementSibling !== next) nav.insertBefore(card, next);
    cards().forEach((c, k) => { c.querySelector('.no').textContent = k + 1; });
  };
  const scroll = () => {
    const r = nav.getBoundingClientRect(), edge = 90;
    const speed = Math.min(0, x - (r.left + edge)) + Math.max(0, x - (r.right - add.offsetWidth - edge)); // кнопка «Добавить» закрывает правый край
    if (speed) { nav.scrollLeft += Math.max(-18, Math.min(18, speed / 4)); place(); }
    frame = requestAnimationFrame(scroll);
  };
  const move = (ev) => { x = ev.clientX; place(); };
  const stop = () => {
    cancelAnimationFrame(frame);
    removeEventListener('pointermove', move); removeEventListener('pointerup', stop); removeEventListener('pointercancel', stop);
    const current = data.parts[active];
    data.parts = cards().map((c) => c.part);
    active = data.parts.indexOf(current);
    dragging = false;
    render();
  };
  addEventListener('pointermove', move); addEventListener('pointerup', stop); addEventListener('pointercancel', stop);
  scroll();
}

/** Сводка справа в шапке по посчитанным деталям. */
function renderTotals() {
  const done = data.parts.map((p) => summaries.get(p)?.values).filter(Boolean);
  const sum = (k) => done.reduce((s, v) => s + v[k], 0);
  const vm = done.length ? sum('vm') : null, hours = done.length ? sum('hours') : null;
  const tile = (label, value) => el('div', {}, el('small', { textContent: label }), el('b', { textContent: value }));
  $('#totals').replaceChildren(
    tile(done.length < data.parts.length ? `Деталей (посчитано ${done.length})` : 'Деталей', String(data.parts.length)),
    tile('ВМ, ₽/год', fmt(vm)), tile('Часы/год', fmt(hours, 1)), tile('ВМ/час, ₽', fmt(hours ? vm / hours : null)));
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
    if (check.status === 'ok') status('ok', '✓ Проверка калькуляции пройдена');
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
