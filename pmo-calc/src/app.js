import { GROUPS, LISTS, toBuildInput, validate } from './fields.js';
import { buildCalc, MAX_PARTS } from './workbook.js';
import { readParts, readStamp } from './read.js';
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
let ctx, template, data = null, built = null, buildNo = 0, active = 0, ratesOpen = false, notice = '', dragging = false;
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
// Шапка запроса берётся из задачи и не редактируется. Автор и дата — кто и когда менял расчёт последним.
const today = () => new Date().toLocaleDateString('sv'); // ГГГГ-ММ-ДД по местному времени
const requestInfo = (stamp = {}) => ({ calcDate: stamp.calcDate || today(), author: stamp.author || ctx.user.name, requestCode: ctx.request.code || '', requestNumber: ctx.request.number || '', requestDate: ctx.request.date || '' });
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
  return f.suggest ? combo(n, f.suggest, onInput) : n;
}

/** Поле с быстрым поиском по списку из «Нормативов»; новое название можно дописать в список. */
function combo(n, key, onInput) {
  const menu = el('div', { className: 'menu', hidden: true });
  const all = () => String(ctx.defaults[key] || '').split(';').map((v) => v.trim()).filter(Boolean);
  let items = [], at = -1;
  const close = () => { menu.hidden = true; at = -1; };
  const pick = (value) => { n.value = value; onInput(value); changed(); close(); };
  const add = async (name) => {
    close();
    try {
      ctx.defaults[key] = (await api('addTool', { name, list: key }))[key];
      pick(name);
      notice = `Добавлено в список: «${name}».`; // после pick: правка поля сбрасывает прежнее сообщение
    } catch (e) { status('err', `Не добавлено в список: ${e.message}`); }
  };
  const mark = () => items.forEach((item, i) => item.node.classList.toggle('on', i === at));
  const open = (query) => {
    const q = query.trim().toLowerCase(), list = all();
    const known = list.some((v) => v.toLowerCase() === q);
    items = list.filter((v) => known || v.toLowerCase().includes(q)).map((v) => ({ text: v, run: () => pick(v) }));
    if (q && !known) items.push({ text: `+ Добавить «${query.trim()}» в список`, run: () => add(query.trim()), cls: 'new' });
    // mousedown, а не click: иначе поле потеряет фокус и список закроется раньше выбора
    for (const item of items) item.node = el('button', { type: 'button', tabIndex: -1, textContent: item.text, className: item.cls || '', onmousedown: (e) => { e.preventDefault(); item.run(); } });
    menu.replaceChildren(...items.map((i) => i.node));
    menu.hidden = !items.length;
    at = -1;
  };
  n.autocomplete = 'off';
  n.addEventListener('focus', () => open(''));
  n.addEventListener('click', () => { if (menu.hidden) open(''); });
  n.addEventListener('input', () => open(n.value));
  n.addEventListener('blur', close);
  n.addEventListener('keydown', (e) => {
    if (menu.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = (at + (e.key === 'ArrowDown' ? 1 : items.length) + (at < 0 && e.key === 'ArrowUp' ? 1 : 0)) % items.length; mark(); items[at].node.scrollIntoView?.({ block: 'nearest' }); }
    else if (e.key === 'Enter' && at >= 0) { e.preventDefault(); items[at].run(); }
    else if (e.key === 'Escape') close();
  });
  return el('div', { className: 'combo' }, n, menu);
}


/** Своё окно подтверждения. Возвращает null при отказе, иначе { checked }. */
/** Неразрывный пробел после коротких предлогов и союзов: они не остаются в конце строки. */
const nbsp = (t) => String(t).replace(/(?<=^|[\s\u00a0«(])(в|к|с|о|у|и|а|я|на|по|за|из|от|до|не|но|во|со|ко|об)\s+/gi, '$1\u00a0');

function dialog({ title, text, ok, toggle }) {
  [title, text, toggle] = [title, text, toggle].map((t) => (t ? nbsp(t) : t));
  return new Promise((done) => {
    const box = toggle ? el('input', { type: 'checkbox', role: 'switch' }) : null;
    const close = (answer) => { overlay.remove(); removeEventListener('keydown', esc); done(answer); };
    const esc = (e) => { if (e.key === 'Escape') close(null); };
    const cancel = el('button', { textContent: 'Отмена', onclick: () => close(null) });
    const overlay = el('div', { className: 'overlay', onclick: (e) => { if (e.target === overlay) close(null); } },
      el('div', { className: 'modal', role: 'dialog', ariaModal: 'true' },
        el('button', { className: 'x', textContent: '×', title: 'Закрыть окно', onclick: () => close(null) }),
        el('h2', { textContent: title }),
        el('p', { textContent: text }),
        box ? el('label', { className: 'switch' }, box, el('span', { textContent: toggle })) : null,
        el('div', { className: 'buttons' }, cancel, el('button', { className: 'primary', textContent: ok, onclick: () => close({ checked: !!box?.checked }) }))));
    addEventListener('keydown', esc);
    document.body.append(overlay);
    cancel.focus();
  });
}

/** Закрыть вкладку; если браузер не даёт (открыта не скриптом), вернуться в задачу. */
function closeApp() {
  window.close();
  setTimeout(() => { location.href = `https://seppra.planfix.ru/task/${encodeURIComponent(task)}`; }, 200);
}

function addPart(part) {
  data.parts.push(part);
  active = data.parts.length - 1;
  render();
}
async function removePart(i) {
  const part = data.parts[i];
  if (!await dialog({ title: `Удалить деталь ${i + 1}?`, text: [part.article, part.descr].filter((v) => v.trim()).join(' · ') || 'без артикула', ok: 'Удалить' })) return;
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
    boxes[g.title].dataset.tone = { Деталь: 'blue', Обработка: 'orange', Материал: 'green' }[g.title] || 'sand';
  }
  for (const l of LISTS) {
    const table = el('table', {}, el('tr', {}, ...l.fields.map((f) => el('th', { textContent: f.label })), el('th')));
    p[l.id].forEach((row, j) => table.append(el('tr', {},
      ...l.fields.map((f) => el('td', {}, input(f, row[f.id], (v) => { row[f.id] = v; }))),
      el('td', { className: 'x' }, el('button', { textContent: '×', title: 'Убрать строку', onclick: () => { p[l.id].splice(j, 1); render(); } })))));
    boxes[l.id] = el('section', { className: 'card' }, el('h3', { textContent: l.title }), ...(p[l.id].length ? [table] : []),
      el('small', { className: 'hint', id: `hint-${l.id}` }),
      el('button', { textContent: '+ добавить', disabled: p[l.id].length >= l.rows.length, onclick: () => { p[l.id].push({}); render(); } }));
    boxes[l.id].dataset.tone = l.id === 'ops' ? 'violet' : 'teal';
  }
  return el('div', {}, boxes['Деталь'], el('div', { className: 'cols' },
    el('div', {}, boxes['Обработка'], boxes.ops, boxes['Ставки']),
    el('div', {}, boxes['Материал'], boxes.tools)));
}

function meta() {
  const c = data.common;
  const request = [c.requestCode, c.requestNumber && `№ ${c.requestNumber}`, c.requestDate && `от ${ruDate(c.requestDate)}`].filter(Boolean).join(' ');
  return [request && `Запрос ${request}`, `Автор: ${c.author}`, `Дата последнего изменения: ${ruDate(c.calcDate)}`].filter(Boolean).join('  ·  ');
}

/** Любая правка деталей (не просто открытие формы) обновляет автора, дату и время черновика. */
let lastParts = null;
function stamp() {
  const now = JSON.stringify(data.parts.map(({ confirmed, ...p }) => p));
  if (lastParts !== null && now !== lastParts) {
    Object.assign(data.common, { calcDate: today(), author: ctx.user.name });
    data.savedAt = Date.now();
    $('#meta').textContent = meta();
  }
  data.savedAt ??= Date.now();
  lastParts = now;
}

function render() {
  const scroll = $('#parts')?.scrollLeft || 0;
  $('#app').replaceChildren(
    el('div', { className: 'pinned' }, el('header', {},
      el('div', {},
        el('h1', {}, ctx.taskName, el('small', { textContent: APP_VERSION })),
        el('p', { id: 'meta', textContent: meta() })),
      el('div', { className: 'side' }, el('div', { id: 'totals' }))),
    el('div', { id: 'strip' },
      el('button', { id: 'prev', className: 'arrow', title: 'Предыдущие детали', innerHTML: ICONS.left, onclick: () => step(-1) }),
      el('nav', { id: 'parts', onscroll: arrows }),
      el('button', { id: 'next', className: 'arrow', title: 'Следующие детали', innerHTML: ICONS.right, onclick: () => step(1) }),
      el('button', { id: 'add', textContent: '+ Добавить деталь', onclick: () => addPart(newPart()) }))),
    partForm(data.parts[active], active),
  );
  $('#foot').hidden = false;
  if (!$('#close')) $('#foot .buttons').prepend(el('button', { id: 'close', className: 'link', textContent: 'Закрыть', title: 'Закрыть окно. Черновик сохранён.', onclick: closeApp }));
  changed();
  layout(scroll);
}

/** Ширина карточки подбирается так, чтобы в ряду помещалось целое число деталей. */
const GAP = 10, MIN_CARD = 230;
let perView = 1, cardStep = MIN_CARD + GAP;
function layout(scroll) {
  const nav = $('#parts'), strip = $('#strip');
  if (!nav || !strip) return;
  const free = strip.clientWidth - $('#add').offsetWidth - GAP; // место под карточки без стрелок
  const over = data.parts.length > Math.max(1, Math.floor((free + GAP) / (MIN_CARD + GAP)));
  strip.classList.toggle('over', over);
  const width = over ? free - 2 * ($('#prev').offsetWidth + GAP) : free;
  perView = Math.max(1, Math.floor((width + GAP) / (MIN_CARD + GAP)));
  const card = Math.floor((width - GAP * (perView - 1)) / perView);
  cardStep = card + GAP;
  nav.style.setProperty('--card', `${card}px`);
  nav.style.width = `${Math.min(data.parts.length, perView) * cardStep - GAP}px`; // «Добавить» стоит сразу за деталями
  // открытая деталь всегда на виду
  let first = Math.round((scroll ?? nav.scrollLeft) / cardStep);
  first = Math.min(Math.max(first, active - perView + 1), active);
  nav.scrollLeft = first * cardStep;
  arrows();
}
const step = (dir) => $('#parts').scrollBy({ left: dir * cardStep, behavior: 'smooth' });
function arrows() {
  const nav = $('#parts');
  $('#prev').disabled = nav.scrollLeft < 2;
  $('#next').disabled = nav.scrollLeft > nav.scrollWidth - nav.clientWidth - 2;
}
addEventListener('resize', () => { if (data) layout(); });

const ICONS = {
  left: '<svg width="22" height="40" viewBox="0 0 22 40" fill="currentColor"><path d="M19 3 3 20l16 17z" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/></svg>',
  right: '<svg width="22" height="40" viewBox="0 0 22 40" fill="currentColor"><path d="M3 3l16 17L3 37z" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/></svg>',
  drag: '<svg width="22" height="10" viewBox="0 0 22 10" fill="currentColor">' + [3, 8, 13, 18].map((x) => `<circle cx="${x + 0.5}" cy="2" r="1.6"/><circle cx="${x + 0.5}" cy="8" r="1.6"/>`).join('') + '</svg>',
  copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>',
  trash: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>',
};

/** Куски строки сводки: метка тонким серым, значение с мелкой чёрной единицей измерения. */
const tag = (text) => el('small', { className: 'lbl', textContent: text });
const val = (value, unit) => el('span', {}, el('b', { textContent: value }), unit ? el('small', { className: 'unit', textContent: unit }) : null);

/** Ряд карточек деталей: номер, выбор, итоги по каждой, перетаскивание, копия, удаление. */
function renderParts(errors) {
  renderTotals();
  if (dragging) return;
  const full = data.parts.length >= MAX_PARTS;
  const cards = data.parts.map((p, i) => {
    const left = errors.filter((e) => e.part === i).length;
    const sum = summaries.get(p)?.values;
    const open = () => { if (!justDragged && active !== i) { active = i; render(); } };
    const icon = (name, title, onclick, disabled = false) => el('button', { className: 'icon', innerHTML: ICONS[name], title, ariaLabel: title, disabled, onclick: (e) => { e.stopPropagation(); onclick?.(); } });
    const handle = icon('drag', 'Перетащить');
    handle.classList.add('handle');
    const card = el('div', { className: `part${i === active ? ' active' : ''}`, tabIndex: 0, onclick: open, onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); } },
      handle,
      el('div', { className: 'top' }, el('span', { className: 'no', textContent: i + 1 }), el('b', { textContent: p.article.trim() || 'без артикула' })),
      el('div', { className: 'mut about', textContent: [p.descr, p.material].filter((v) => v.trim()).join(' · ') || 'без описания' }),
      el('div', { className: 'mut cut', textContent: p.qtyYear ? `${p.qtyYear} шт./год · ${p.machine}` : p.machine }),
      el('div', { className: 'bottom' },
        left ? el('div', { className: 'err', textContent: `Не заполнено: ${left}` })
          : sum ? el('div', {},
            el('div', { className: 'row strong' }, tag('Цена'), val(fmt(sum.price, 2), '₽/шт.'), tag('мин.'), el('span', { textContent: fmt(sum.minPrice, 2) })),
            el('div', { className: 'row strong' }, tag('ВМ'), val(fmt(sum.vm), '₽/год')),
            el('div', { className: 'row' }, tag('MOQ'), val(fmt(sum.moq), sum.manualMoq ? 'руч.' : null), el('span', { className: 'sep', textContent: '·' }), val(fmt(sum.hours, 1), 'ч/год')))
            : el('div', { className: 'mut', textContent: 'считаем…' }),
        el('div', { className: 'actions' },
          icon('copy', 'Копировать деталь', () => addPart({ ...structuredClone(p), article: '' }), full),
          data.parts.length > 1 ? icon('trash', 'Удалить деталь', () => removePart(i)) : null)));
    card.item = p;
    // тащить можно за значок и за саму карточку (кроме кнопок)
    card.onpointerdown = (e) => { const b = e.target.closest?.('button'); if (!b || b === handle) startDrag(e, card); };
    return card;
  });
  const nav = $('#parts'), left = nav.scrollLeft;
  nav.replaceChildren(...cards);
  nav.scrollLeft = left;
  $('#add').disabled = full;
}

/** Перетаскивание: копия карточки едет за курсором, на месте остаётся рамка, номера меняются на ходу. */
let justDragged = false;
function startDrag(e, card) {
  if (e.button || data.parts.length < 2) return;
  e.preventDefault();
  const nav = $('#parts');
  const cards = () => [...nav.querySelectorAll('.part')];
  const from = card.getBoundingClientRect(), dx = e.clientX - from.left, dy = e.clientY - from.top;
  let x = e.clientX, y = e.clientY, ghost = null, frame, last = 0;
  const place = () => {
    const r = nav.getBoundingClientRect();
    // место по левому краю копии: соседи меняются, когда заехали на них наполовину
    const index = Math.max(0, Math.min(cards().length - 1, Math.round((x - dx - r.left + nav.scrollLeft) / cardStep)));
    const next = cards().filter((c) => c !== card)[index] || null;
    if (card.nextElementSibling !== next) nav.insertBefore(card, next);
    cards().forEach((c, k) => { c.querySelector('.no').textContent = k + 1; });
  };
  const scroll = (now) => {
    const r = nav.getBoundingClientRect(), edge = 40;
    const dir = x < r.left + edge ? -1 : x > r.right - edge ? 1 : 0;
    if (dir && now - last > 400) { last = now; nav.scrollLeft += dir * cardStep; place(); }
    frame = requestAnimationFrame(scroll);
  };
  const begin = () => {
    dragging = true;
    ghost = card.cloneNode(true);
    ghost.classList.add('ghost');
    ghost.style.width = `${from.width}px`;
    ghost.style.height = `${from.height}px`;
    document.body.append(ghost);
    card.classList.add('drag');
    nav.classList.add('dragging');
    frame = requestAnimationFrame(scroll);
  };
  const move = (ev) => {
    x = ev.clientX; y = ev.clientY;
    if (!ghost && Math.hypot(x - e.clientX, y - e.clientY) < 5) return; // это ещё щелчок
    if (!ghost) begin();
    ghost.style.left = `${x - dx}px`;
    ghost.style.top = `${y - dy}px`;
    place();
  };
  const stop = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', stop); removeEventListener('pointercancel', stop);
    if (!ghost) return;
    cancelAnimationFrame(frame);
    ghost.remove();
    justDragged = true;
    setTimeout(() => { justDragged = false; }, 50);
    const current = data.parts[active];
    data.parts = cards().map((c) => c.item);
    active = data.parts.indexOf(current);
    dragging = false;
    render();
  };
  addEventListener('pointermove', move); addEventListener('pointerup', stop); addEventListener('pointercancel', stop);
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
  moqHint();
}

/** Расчётный MOQ под полем: подсказкой в пустом, строкой под ручным. */
function moqHint() {
  const n = document.querySelector(`[data-key="${active}:moq"]`);
  if (!n) return;
  const sum = summaries.get(data.parts[active])?.values;
  n.placeholder = sum ? `авто: ${fmt(sum.autoMoq)}` : 'авто';
  if (n.classList.contains('bad')) return n.nextElementSibling.classList.remove('note');
  const odd = sum?.manualMoq && sum.box > 0 && sum.moq % sum.box !== 0;
  n.nextElementSibling.classList.add('note');
  n.nextElementSibling.classList.toggle('warn', !!odd);
  n.nextElementSibling.textContent = !sum?.manualMoq ? '' : odd ? `Не кратно коробке (${fmt(sum.box)} шт.), расчётный ${fmt(sum.autoMoq)}` : `Расчётный: ${fmt(sum.autoMoq)}`;
}

async function summarize(part, common, overrides) {
  const r = await buildCalc(template, { parts: [part], common, overrides });
  const o = (c) => r.get('Overview', `${c}9`), v = (c) => r.get(part.article, c);
  // при ручном MOQ расчётный считаем отдельно, чтобы показать его под полем
  let autoMoq = v('S37');
  if ('S37' in part.cells) {
    const { S37, ...cells } = part.cells;
    autoMoq = (await buildCalc(template, { parts: [{ ...part, cells }], common, overrides })).get(part.article, 'S37');
  }
  return { price: o('U'), minPrice: v('AT7'), moq: v('S37'), autoMoq, manualMoq: 'S37' in part.cells, box: part.cells.T39, vm: o('AN'), hours: o('BV') };
}

let timer;
function changed() {
  stamp();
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
    renderParts(errors); moqHint();
    const incomplete = data.parts.findIndex((p, i) => errors.some((e) => e.part === i));
    const unchecked = data.parts.findIndex((p) => !p.confirmed.materialPrice);
    if (errors.length) return status('mut', incomplete < 0 ? errors[0].text : `Деталь ${incomplete + 1}: заполните выделенные поля`);
    if (unchecked >= 0) return status('mut', `Деталь ${unchecked + 1}: проверьте цену материала`);
    const r = await buildCalc(template, all);
    const check = parseCalc(r.bytes);
    if (no !== buildNo) return;
    if (check.status === 'ok') status('ok', '✓ Проверка калькуляции пройдена');
    else status('err', `Проверка не пройдена: ${check.errors.map((e) => e.msg).join('; ')}`);
    if (notice) $('#result').prepend(el('div', { className: 'ok', textContent: notice }));
    built = { bytes: r.bytes, name: `FS_CLC_${(data.common.requestCode || task || 'ПМО').replace(/[^\wА-Яа-яЁё.-]+/g, '_')}_v3.3.xlsx` };
    $('#download').disabled = false;
    $('#save').disabled = check.status !== 'ok';
  } catch (e) {
    if (no === buildNo) status('err', e.message);
  }
}

/** Есть ли в деталях что-то кроме значений по умолчанию. */
const filled = (parts) => parts.length > 1 || parts.some((p) => p.ops.length || p.tools.length || fieldsAll.some((f) => !f.def && p[f.id]));
const listed = (parts) => `деталей: ${parts.length} — ${parts.map((p) => p.article || 'без артикула').join(', ')}`;

/** Черновик на этом компьютере. Испорченный не восстанавливаем. */
function readDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(draftKey()));
    return d?.parts?.length && d.parts.every((p) => Array.isArray(p?.ops) && Array.isArray(p.tools) && typeof p.article === 'string') && filled(d.parts) ? d : null;
  } catch { return null; }
}

/** С чего начать, если есть черновик или файл в задаче. */
async function choose() {
  const draft = readDraft();
  let fromFile = null;
  if (ctx.file) {
    try {
      const bytes = b64.dec(ctx.file.content), parts = await readParts(bytes);
      if (parts.length) fromFile = { name: ctx.file.name, parts, stamp: await readStamp(bytes) };
    } catch (e) { console.error(e); }
  }
  if (!draft && !fromFile) return newData();
  return new Promise((done) => {
    const option = (title, note, start) => el('button', { className: 'choice', onclick: () => done(start()) },
      el('b', { textContent: title }), el('span', { textContent: note }));
    const when = draft?.savedAt ? `, сохранён ${new Date(draft.savedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}` : '';
    $('#app').replaceChildren(el('section', { className: 'card start' },
      el('h1', {}, ctx.taskName, el('small', { textContent: APP_VERSION })),
      el('p', { textContent: 'С чего начать?' }),
      draft ? option('Восстановить черновик', `На этом компьютере${when}; ${listed(draft.parts)}`, () => ({ common: requestInfo(draft.common), parts: draft.parts, savedAt: draft.savedAt })) : null,
      fromFile ? option('Взять данные из файла в задаче', `${fromFile.name}; ${listed(fromFile.parts)}`, () => ({ common: requestInfo(fromFile.stamp), parts: fromFile.parts })) : null,
      option('Новый расчёт', draft ? 'Пустая форма; черновик заменится' : 'Пустая форма', newData)));
  });
}

$('#download').onclick = () => {
  const a = el('a', { href: URL.createObjectURL(new Blob([built.bytes])), download: built.name });
  a.click(); URL.revokeObjectURL(a.href);
};
$('#save').onclick = async () => {
  const file = built;
  let keepPrevious = false;
  if (ctx.file) {
    const answer = await dialog({ title: 'Заменить расчёт в задаче?', text: `В поле «Документы» уже лежит «${ctx.file.name}». Новый файл заменит его.`, toggle: 'Сохранить предыдущую версию комментарием в задаче', ok: 'Заменить' });
    if (!answer) return;
    keepPrevious = answer.checked;
  }
  $('#save').disabled = true;
  try {
    const r = await api('save', { task, name: file.name, file: b64.enc(file.bytes), replaces: ctx.file?.id ?? null, keepPrevious });
    ctx.file = { id: r.fileId, name: file.name, content: b64.enc(file.bytes) };
    notice = `Файл «${file.name}» сохранён в поле «Документы».${keepPrevious ? ' Прежняя версия — в комментарии задачи.' : ''}${r.warnings?.length ? ` ${r.warnings.join('; ')}` : ''}`;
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
  data = await choose();
  render();
} catch (e) {
  $('#app').textContent = `Не удалось открыть: ${e.message}`;
}
