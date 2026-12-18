// Серверная часть (Yandex Cloud Functions, ?integration=raw: приходит только тело запроса).
// Переменные функции: PLANFIX_TOKEN, SESSION_SECRET, OAUTH_CLIENT_ID (приложение публичное, только PKCE, секрета нет).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseCalc } from '../../calc-checker/src/parse.js';
import { formatResult } from '../../calc-checker/src/format.js';
import { DEFAULT_KEYS } from '../src/fields.js';

const ACCOUNT = 'https://seppra.planfix.ru';
const CALC_TEMPLATE_ID = 135979; // задача «Клк»
const F = { docs: 32756, checkResult: 33636, vmYear: 33638, hoursYear: 33644 };
const DIR = { id: 2182, value: 5632 };
const fail = (error, message) => { throw Object.assign(new Error(message || error), { code: error }); };

const sign = (s, secret) => createHmac('sha256', secret).update(s).digest('base64url');
const makeSession = (user, secret) => { const body = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + 12 * 3600e3 })).toString('base64url'); return `${body}.${sign(body, secret)}`; };
function readSession(token, secret) {
  const [body, mac] = String(token || '').split('.');
  const good = body && secret && sign(body, secret);
  if (!good || !mac || mac.length !== good.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(good))) fail('auth');
  const u = JSON.parse(Buffer.from(body, 'base64url'));
  return u.exp > Date.now() ? u : fail('auth');
}

export function planfixClient(token, fetchImpl = fetch) {
  const call = async (path, init = {}) => {
    const r = await fetchImpl(`${ACCOUNT}/rest/${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...init.headers } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.result === 'fail') fail('planfix', `Planfix: ${j.error || r.status} (${path.split('?')[0]})`);
    return j;
  };
  const post = (path, body) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const value = (obj, id) => (obj.customFieldData || []).find((c) => c.field.id === id)?.value;
  return {
    async task(id) {
      const { task } = await call(`task/${id}?fields=id,name,template,parent,dateTime,${F.docs}`);
      return { id: task.id, name: task.name, templateId: task.template?.id, parentId: task.parent?.id, docs: (value(task, F.docs) || []).map((x) => x.id ?? x) };
    },
    async file(id) {
      const r = await fetchImpl(`${ACCOUNT}/rest/file/${id}/download`, { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) fail('planfix', `Planfix: ${r.status} (file)`);
      const bytes = Buffer.from(await r.arrayBuffer());
      const { file } = await call(`file/${id}?fields=id,name`);
      return { name: file.name, bytes };
    },
    comment: (taskId, description, fileIds) => post(`task/${taskId}/comments/?silent=true`, { description, files: fileIds.map((id) => ({ id })) }),
    async parent(id) { const { task } = await call(`task/${id}?fields=id,name,dateTime`); return task; },
    async defaults() {
      const j = await post(`directory/${DIR.id}/entry/list`, { offset: 0, pageSize: 100, fields: `key,${DIR.value}` });
      const byKey = new Map(j.directoryEntries.map((e) => [e.key, value(e, DIR.value)]));
      return Object.fromEntries(Object.entries(DEFAULT_KEYS).map(([k, key]) => [k, byKey.get(key) ?? '']));
    },
    // списки инструмента и операций — по записи «Нормативов», названия через «; »
    async list(key) {
      const j = await post(`directory/${DIR.id}/entry/list`, { offset: 0, pageSize: 100, fields: `key,${DIR.value}` });
      return String(value(j.directoryEntries.find((e) => e.key === DEFAULT_KEYS[key]) || {}, DIR.value) || '');
    },
    setList: (key, text) => post(`directory/${DIR.id}/entry/${DEFAULT_KEYS[key]}?silent=true`, { customFieldData: [{ field: { id: DIR.value }, value: text }] }),
    async upload(name, bytes) {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
      return (await call('file/', { method: 'POST', body: form })).id;
    },
    setFields: (id, fields) => post(`task/${id}?silent=true`, { customFieldData: Object.entries(fields).map(([k, v]) => ({ field: { id: +k }, value: v })) }),
  };
}

const isoDate = (d) => { const m = String(d?.date || '').match(/^(\d\d)-(\d\d)-(\d{4})$/); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };

/** Самый свежий из документов задачи в шаблоне 3.3: из него форма может восстановить данные. */
async function savedCalc(pf, docs) {
  for (const id of [...docs].sort((a, b) => b - a).slice(0, 5)) {
    try {
      const { name, bytes } = await pf.file(id);
      if (!/\.xlsx$/i.test(name) || bytes.length > 1.5e6) continue;
      if (parseCalc(bytes).templateVersion === '3.3') return { id, name, content: bytes.toString('base64') };
    } catch (e) { console.error(`файл ${id}: ${e.message}`); } // без файла форма всё равно открывается
  }
  return null;
}

async function calcTask(pf, id) {
  if (!/^\d+$/.test(String(id))) fail('task', 'не указан номер задачи');
  const t = await pf.task(id);
  return t.templateId === CALC_TEMPLATE_ID ? t : fail('task', 'эта задача не является задачей калькуляции «Клк»');
}

export async function route(req, { env, planfix, template, fetchImpl = fetch }) {
  if (req.action === 'config') return { authorizeUrl: `${ACCOUNT}/api/v2/oauth/authorize`, clientId: env.OAUTH_CLIENT_ID };
  if (req.action === 'auth') {
    const r = await fetchImpl(`${ACCOUNT}/api/v2/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: req.code, code_verifier: req.verifier, redirect_uri: req.redirectUri, client_id: env.OAUTH_CLIENT_ID }) });
    const t = await r.json();
    if (!t.access_token) fail('login', 'Planfix не подтвердил вход');
    const u = await (await fetchImpl(`${ACCOUNT}/api/v2/oauth/userinfo`, { headers: { Authorization: `Bearer ${t.access_token}` } })).json();
    // только сотрудники: под тем же входом могут оказаться и контакты (клиенты)
    if (!/^user:\d+$/.test(u.id || '')) fail('login', 'вход разрешён только сотрудникам');
    return { session: makeSession({ id: u.id, name: u.name }, env.SESSION_SECRET) };
  }
  const user = readSession(req.session, env.SESSION_SECRET);
  if (req.action === 'context') {
    const t = await calcTask(planfix, req.task);
    const parent = t.parentId ? await planfix.parent(t.parentId) : null;
    return {
      user: { name: user.name }, taskName: t.name, file: await savedCalc(planfix, t.docs), defaults: await planfix.defaults(), template: Buffer.from(template).toString('base64'),
      request: { code: t.name.match(/(ПМО_\d+)/)?.[1] || '', number: parent ? String(parent.id) : '', date: isoDate(parent?.dateTime) },
    };
  }
  if (req.action === 'addTool') { // дописать название в список: инструмента (по умолчанию) или операций
    const key = req.list === 'opList' ? 'opList' : 'toolList';
    const name = String(req.name || '').replace(/[;\s]+/g, ' ').trim();
    if (!name || name.length > 60) fail('name', 'название: от 1 до 60 символов');
    const old = await planfix.list(key);
    const list = old.split(';').map((v) => v.trim()).filter(Boolean);
    if (list.some((v) => v.toLowerCase() === name.toLowerCase())) return { [key]: old };
    const next = [...list, name].join('; ');
    await planfix.setList(key, next);
    // поле короткое текстовое: если Planfix обрезал список, возвращаем прежний
    if (await planfix.list(key) !== next) {
      await planfix.setList(key, old);
      fail('full', 'список не помещается в поле «Значение» в «Нормативах»');
    }
    return { [key]: next };
  }
  if (req.action === 'save') {
    const t = await calcTask(planfix, req.task);
    const bytes = Buffer.from(String(req.file || ''), 'base64');
    if (!bytes.length || bytes.length > 3e6) fail('file', 'пустой или слишком большой файл');
    const name = String(req.name || '').replace(/[\/\\]/g, '_');
    if (!/^FS_CLC.*\.xlsx$/.test(name)) fail('file', 'неверное имя файла');
    const result = parseCalc(bytes);
    if (result.status !== 'ok') fail('check', 'файл не прошёл проверку калькуляции');
    // replaces — id расчёта, который форма собирается заменить; если в задаче уже другой, не затираем чужое
    const current = req.replaces === undefined ? null : await savedCalc(planfix, t.docs);
    if (req.replaces !== undefined && (current?.id ?? null) !== req.replaces) fail('changed', 'расчёт в задаче изменился: откройте форму заново');
    const fileId = await planfix.upload(name, bytes);
    // сначала прежнюю версию в комментарий: если он не создался, поле не трогаем
    if (current && req.keepPrevious) {
      const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      await planfix.comment(t.id, `<p>Предыдущая версия расчёта ПМО «${esc(current.name)}». Заменил: ${esc(user.name)}.</p>`, [current.id]);
    }
    // остальные документы остаются, заменяется только прежний расчёт
    await planfix.setFields(t.id, { [F.docs]: [...t.docs.filter((d) => d !== current?.id), fileId] });
    // замена файла через REST сценарий проверки не запускает, поэтому результат записываем сами
    const warnings = [];
    const attempt = async (what, fn) => { try { await fn(); } catch (e) { warnings.push(`${what} не записаны: ${e.message}`); } };
    await attempt('Результаты проверки', () => planfix.setFields(t.id, { [F.checkResult]: formatResult(result, { fileName: name, fileId }) }));
    if (t.parentId) await attempt('ВМ и часы в запрос', () => planfix.setFields(t.parentId, { [F.vmYear]: Math.round(result.totals.vmYear), [F.hoursYear]: Math.round(result.totals.hoursYear * 10) / 10 }));
    return { ok: true, fileId, warnings };
  }
  return fail('action', 'неизвестное действие');
}

export async function run(body, deps) {
  try { return await route(body || {}, deps); } catch (e) {
    if (!e.code) console.error(e);
    return { error: e.code || 'internal', message: e.code ? e.message : 'внутренняя ошибка' };
  }
}
