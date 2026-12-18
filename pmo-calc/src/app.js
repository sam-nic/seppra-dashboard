import { COMMON, GROUPS, LISTS, toBuildInput, validate } from './fields.js';
import { buildCalc, MAX_PARTS } from './workbook.js';
import { parseCalc } from '../../calc-checker/src/parse.js';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k !== null && k !== undefined));
  return n;
};
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const fmt = (v, d = 0) => (typeof v === 'number' && isFinite(v) ? v.toLocaleString('ru-RU', { maximumFractionDigits: d, minimumFractionDigits: d }) : '—');
const b64 = { enc: (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode(...u8.subarray(i, i + 32768)); return btoa(s); }, dec: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) };

const task = new URLSearchParams(location.search).get('task') || sessionStorage.getItem('pmoTask');
const SESSION = 'pmoSession', draftKey = () => `pmoDraft:${task}`;
let ctx, template, data, built = null, buildNo = 0, showErrors = false;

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
const newData = () => ({
  common: { calcDate: new Date().toISOString().slice(0, 10), author: ctx.user.name, requestCode: ctx.request.code || '', requestNumber: ctx.request.number || '', requestDate: ctx.request.date || '' },
  parts: [newPart()],
});

function input(f, value, onInput, id) {
  const n = f.type === 'select' ? el('select', {}, ...f.options.map((o) => el('option', { value: o, textContent: o }))) : el('input', { type: f.type === 'date' ? 'date' : 'text', inputMode: f.type === 'num' ? 'decimal' : 'text' });
  n.value = value ?? '';
  if (id) n.dataset.key = id;
  n.addEventListener('input', () => { onInput(n.value); changed(); });
  return n;
}

function partBlock(p, i) {
  const s = el('section', {}, el('div', { className: 'row' }, el('h2', { textContent: `Деталь ${i + 1}` }),
    el('span', {},
      el('button', { textContent: 'Копировать', disabled: data.parts.length >= MAX_PARTS, onclick: () => { data.parts.push({ ...structuredClone(p), article: '' }); render(); } }), ' ',
      data.parts.length > 1 ? el('button', { textContent: 'Удалить', onclick: () => { if (confirm(`Удалить деталь ${i + 1}?`)) { data.parts.splice(i, 1); render(); } } }) : null)));
  for (const g of GROUPS) {
    const grid = el('div', { className: 'grid' });
    for (const f of g.fields) {
      const n = input(f, p[f.id], (v) => { p[f.id] = v; if (f.confirm) { p.confirmed[f.id] = true; n.classList.remove('confirm'); } }, `${i}:${f.id}`);
      if (f.confirm && !p.confirmed[f.id]) { n.classList.add('confirm'); n.title = 'Подставлено значение по умолчанию. Проверьте цену именно этого материала.'; n.addEventListener('focus', () => { p.confirmed[f.id] = true; n.classList.remove('confirm'); changed(); }); }
      grid.append(el('label', {}, f.label + (f.req ? ' *' : ''), n));
    }
    if (g.collapsed) s.append(el('details', {}, el('summary', { textContent: `${g.title} (по умолчанию из справочника)` }), grid));
    else s.append(el('h3', { textContent: g.title }), grid);
  }
  for (const l of LISTS) {
    const table = el('table', {}, el('tr', {}, ...l.fields.map((f) => el('th', { textContent: f.label })), el('th')));
    p[l.id].forEach((row, j) => table.append(el('tr', {},
      ...l.fields.map((f) => el('td', {}, input(f, row[f.id], (v) => { row[f.id] = v; }))),
      el('td', {}, el('button', { textContent: '×', onclick: () => { p[l.id].splice(j, 1); render(); } })))));
    s.append(el('h3', { textContent: l.title }), ...(p[l.id].length ? [table] : []),
      el('button', { textContent: '+ добавить', disabled: p[l.id].length >= l.rows.length, onclick: () => { p[l.id].push({}); render(); } }));
  }
  return s;
}

function render() {
  const head = el('div', { className: 'grid' }, ...COMMON.map((f) => el('label', {}, f.label, input(f, data.common[f.id], (v) => { data.common[f.id] = v; }, `c:${f.id}`))));
  $('#app').replaceChildren(
    el('h1', {}, 'Калькуляция ПМО ', el('small', { textContent: ctx.taskName })),
    el('section', {}, el('h2', { textContent: 'Запрос' }), head),
    ...data.parts.map(partBlock),
    el('button', { textContent: '+ деталь', disabled: data.parts.length >= MAX_PARTS, onclick: () => { data.parts.push(newPart()); render(); } }),
  );
  $('#foot').hidden = false;
  changed();
}

let timer;
function changed() {
  localStorage.setItem(draftKey(), JSON.stringify(data));
  built = null; $('#save').disabled = $('#download').disabled = true;
  clearTimeout(timer); timer = setTimeout(recalc, 250);
}

async function recalc() {
  const no = ++buildNo, errors = validate(data);
  document.querySelectorAll('.bad').forEach((n) => n.classList.remove('bad'));
  const unconfirmed = data.parts.flatMap((p, i) => (p.confirmed.materialPrice ? [] : [{ part: i, field: 'materialPrice', text: 'Проверьте цену материала: подставлено значение по умолчанию' }]));
  const all = [...errors, ...unconfirmed];
  if (showErrors) for (const e of all) document.querySelector(`[data-key="${e.part === null ? 'c' : e.part}:${e.field}"]`)?.classList.add('bad');
  const list = (items) => `<ul>${items.slice(0, 12).map((e) => `<li>${esc(e)}</li>`).join('')}${items.length > 12 ? `<li>…ещё ${items.length - 12}</li>` : ''}</ul>`;
  if (all.length) {
    $('#result').innerHTML = `<div class="err">Осталось заполнить или исправить: ${all.length}</div>` + list(all.map((e) => (e.part === null ? '' : `Деталь ${e.part + 1}. `) + e.text));
    return;
  }
  try {
    const input = toBuildInput(data, ctx.defaults);
    const r = await buildCalc(template, input);
    const check = parseCalc(r.bytes);
    if (no !== buildNo) return;
    const rows = input.parts.map((p, i) => {
      const o = (c) => r.get('Overview', `${c}${9 + i}`), v = (c) => r.get(p.article, c);
      return `<tr><td>${esc(p.article)}</td><td>${fmt(o('U'), 2)}</td><td>${fmt(v('AT7'), 2)}</td><td>${fmt(v('S37'))}</td><td>${fmt(o('AN'))}</td><td>${fmt(o('BV'), 1)}</td><td>${fmt(o('AN') / o('BV'))}</td></tr>`;
    }).join('');
    const t = check.totals;
    $('#result').innerHTML = `<table><tr><th>Артикул</th><th>Цена, ₽</th><th>Мин. цена</th><th>MOQ</th><th>ВМ, ₽/год</th><th>Часы/год</th><th>ВМ/час</th></tr>${rows}</table>`
      + (check.status === 'ok' ? `<div class="ok">Проверка пройдена. Итого ВМ ${fmt(t.vmYear)} ₽/год, ${fmt(t.hoursYear, 1)} ч/год, ${fmt(t.vmPerHour)} ₽/ч.</div>`
        : `<div class="err">Проверка калькуляции не пройдена:</div>${list(check.errors.map((e) => e.msg))}`);
    built = { bytes: r.bytes, name: `FS_CLC_${(data.common.requestCode || task || 'ПМО').replace(/[^\wА-Яа-яЁё.-]+/g, '_')}_v3.3.xlsx` };
    $('#download').disabled = false;
    $('#save').disabled = check.status !== 'ok';
  } catch (e) {
    $('#result').innerHTML = `<div class="err">${esc(e.message)}</div>`;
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
    $('#result').innerHTML = `<div class="ok">Файл «${esc(file.name)}» добавлен в поле «Документы».</div>${r.warnings?.length ? `<div class="err">${r.warnings.map(esc).join('<br>')}</div>` : ''}`;
  } catch (e) {
    $('#result').insertAdjacentHTML('afterbegin', `<div class="err">Не сохранено: ${esc(e.message)}</div>`);
    $('#save').disabled = false;
  }
};
document.addEventListener('focusout', () => { if (!showErrors) { showErrors = true; } });

try {
  if (!task) throw new Error('откройте приложение кнопкой из задачи «Клк»');
  await finishLogin();
  if (!localStorage.getItem(SESSION)) await login();
  ctx = await api('context', { task });
  template = b64.dec(ctx.template);
  data = JSON.parse(localStorage.getItem(draftKey()) || 'null') || newData();
  render();
} catch (e) {
  $('#app').textContent = `Не удалось открыть: ${e.message}`;
}
