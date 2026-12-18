// calc-check-seppra: проверка калькуляций ПМО/ПЛД. Принимает файл(ы), возвращает результат;
// при наличии секрета PLANFIX_TOKEN сам пишет детали в аналитику «Детали калькуляции» задачи.
//
// POST /check, заголовок X-Check-Key (секрет CHECK_KEY).
//  Вариант 1: multipart/form-data: поле task, поля file (один или несколько .xlsx).
//  Вариант 2: JSON {"task": 98031, "files": [{"url": "https://…планфикс-ссылка-с-токеном…", "name": "…xlsx (необязательно)"}]}
//             Ссылка со встроенным токеном качается без заголовков; при необходимости можно передать X-Download-Authorization.
// Ответ всегда JSON: { task, status: ok|error|manual, passed, html, vmYear, hoursYear, parts, file, format, flow, checkedAt }.

import { parseCalc } from '../../src/parse.js';
import { formatResult, formatErrors, formatManualAccepted } from '../../src/format.js';
import { writeParts } from '../../src/planfix.js';

// --- Проверка адреса вызывающего в режиме НАБЛЮДЕНИЯ: ничего не отклоняем, только помечаем запись в журнале.
// ipListed: адрес есть в списке PLANFIX_IPS (wrangler vars). ipInDemonDns: адрес входит в A-записи demon.planfix.com
// (обратное имя адресов Planfix, подтверждённое прямым запросом; Planfix сам обновляет этот набор).
let demonCache = { t: 0, ips: null };
async function demonIps() {
  if (demonCache.ips && Date.now() - demonCache.t < 300000) return demonCache.ips;
  try {
    const r = await fetch('https://cloudflare-dns.com/dns-query?name=demon.planfix.com&type=A', { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(2000) });
    if (!r.ok) return demonCache.ips;
    const d = await r.json();
    const ips = new Set((d.Answer || []).filter((a) => a.type === 1).map((a) => a.data));
    if (ips.size) demonCache = { t: Date.now(), ips };
    return demonCache.ips;
  } catch { return demonCache.ips; }
}
async function ipFlags(ip, env) {
  const listed = ip ? (env.PLANFIX_IPS || '').split(',').map((x) => x.trim()).filter(Boolean).includes(ip) : false;
  const dns = await demonIps();
  return { ipListed: listed, ipInDemonDns: dns ? dns.has(ip) : null };
}

// Запись о вызове для журнала Cloudflare (Workers Logs / wrangler tail). Секретов и содержимого файлов не пишем.
function logCall(req, env, ctx, extra) {
  const cf = req.cf || {};
  const ip = req.headers.get('CF-Connecting-IP');
  const work = ipFlags(ip, env).then((flags) => {
    console.log(JSON.stringify({
      event: 'check', ip, country: cf.country || null, asn: cf.asn || null, org: cf.asOrganization || null,
      host: new URL(req.url).host, ua: (req.headers.get('User-Agent') || '').slice(0, 80), ...flags, ...extra,
    }));
  }).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(work);
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const toNum = (v) => { if (typeof v === 'number') return v; const n = parseFloat(String(v ?? '').replace(/[\s\u00a0\u202f]/g, '').replace(',', '.')); return isFinite(n) ? n : null; };
const isXlsx = (name) => /\.(xlsx|xlsm)$/i.test(name || '');
// Файл калькуляции по имени (правило нейминга пока не утверждено, поэтому ещё и по содержимому).
const looksLikeCalc = (name) => /^(fs_)?clc|калькуляц/i.test(name || '');

function hostAllowed(url, env) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  return env.ALLOWED_DOWNLOAD_HOSTS.split(',').map((s) => s.trim()).some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
}

async function download(f, env, auth) {
  if (!hostAllowed(f.url, env)) throw new Error(`Адрес файла «${f.name || f.url}» не разрешён (только ${env.ALLOWED_DOWNLOAD_HOSTS}).`);
  const r = await fetch(f.url, { headers: auth ? { Authorization: auth } : {}, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  const ct = r.headers.get('content-type') || '';
  if (!r.ok) throw new Error(`Файл «${f.name}» не скачался (HTTP ${r.status}).`);
  if (/text\/html/i.test(ct)) throw new Error(`Файл «${f.name}»: вместо файла пришла страница входа Planfix (нужна авторизация).`);
  const buf = await r.arrayBuffer();
  if (buf.byteLength > Number(env.MAX_FILE_BYTES)) throw new Error(`Файл «${f.name || f.url}» больше ${Math.round(Number(env.MAX_FILE_BYTES) / 1048576)} МБ.`);
  return { buf, name: f.name || nameFromResponse(r, f.url) };
}

// Имя файла: из заголовка Content-Disposition, иначе из последнего сегмента адреса.
function nameFromResponse(r, url) {
  const cd = r.headers.get('content-disposition') || '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1]); } catch { /* ignore */ } }
  const plain = cd.match(/filename="?([^";]+)"?/i);
  if (plain) return plain[1];
  try { const last = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); return /\.(xlsx|xlsm)$/i.test(last) ? last : ''; } catch { return ''; }
}

// xlsx это zip: первые байты «PK».
const isZip = (buf) => { const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength)); return b[0] === 0x50 && b[1] === 0x4b; };

async function readInput(req, env) {
  const ct = req.headers.get('content-type') || '';
  const out = { task: '', files: [], current: {} };
  if (/multipart\/form-data/i.test(ct)) {
    const fd = await req.formData();
    out.task = String(fd.get('task') || '');
    out.current = { vmYear: toNum(fd.get('currentVmYear')), hoursYear: toNum(fd.get('currentHoursYear')) };
    for (const v of fd.getAll('file')) {
      if (typeof v === 'string') continue;
      out.files.push({ name: v.name, buf: await v.arrayBuffer() });
    }
  } else {
    let b;
    try { b = await req.json(); } catch {
      throw new Error('Тело запроса не JSON. Частая причина в сценарии Planfix: адрес файла без кавычек (должно быть "url": "…") или кавычка в названии файла.');
    }
    out.task = String(b.task || '');
    out.current = { vmYear: toNum(b.currentVmYear), hoursYear: toNum(b.currentHoursYear) };
    const auth = req.headers.get('X-Download-Authorization') || '';
    const all = Array.isArray(b.files) ? b.files : [];
    // файл отбираем по расширению в имени (без скачивания); если имени нет, придётся скачать и проверить содержимое
    const list = all.filter((f) => f && f.url && (!f.name || isXlsx(f.name)));
    if (list.length > Number(env.MAX_FILES)) throw new Error(`Слишком много файлов для проверки (${list.length}, максимум ${env.MAX_FILES}). Передавайте в запросе название файла (name), тогда посторонние файлы пропускаются без скачивания.`);
    for (const f of list) {
      const d = await download(f, env, auth);
      if (!isZip(d.buf)) { if (f.name) throw new Error(`Файл «${f.name}» не похож на xlsx.`); continue; }
      out.files.push({ name: d.name || 'без имени.xlsx', buf: d.buf });
    }
  }
  return out;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/' && req.method === 'GET') return json({ service: 'calc-check-seppra' });
    if (url.pathname !== '/check' || req.method !== 'POST') return json({ error: 'not found' }, 404);
    if (!env.CHECK_KEY || !safeEq(req.headers.get('X-Check-Key') || '', env.CHECK_KEY)) { logCall(req, env, ctx, { result: 'forbidden', http: 403 }); return json({ error: 'forbidden' }, 403); }
    const t0 = Date.now();

    const checkedAt = new Date();
    let input;
    try { input = await readInput(req, env); } catch (e) {
      logCall(req, env, ctx, { result: 'input-error', http: 200, ms: Date.now() - t0 });
      return json(fail(null, checkedAt, [String(e.message || e)]), 200);
    }
    const files = input.files.filter((f) => isXlsx(f.name) || isZip(f.buf));
    if (!files.length) { logCall(req, env, ctx, { result: 'no-files', task: input.task, http: 200, ms: Date.now() - t0 }); return json(fail(input.task, checkedAt, ['В задаче нет xlsx-файлов для проверки.'])); }

    // Разбираем все xlsx; калькуляцией считаем файл, подходящий по имени или распознанный по содержимому.
    const candidates = [];
    for (const f of files) {
      const res = parseCalc(f.buf);
      const unrecognized = res.errors.length > 0 && res.errors.every((e) => e.code === 'no-names' || e.code === 'no-parts' || e.code === 'open');
      if (looksLikeCalc(f.name) || !unrecognized) candidates.push({ f, res });
    }
    if (!candidates.length) {
      logCall(req, env, ctx, { result: 'no-calc-file', task: input.task, files: files.length, http: 200, ms: Date.now() - t0 });
      return json(fail(input.task, checkedAt, [`Не найден файл калькуляции среди: ${files.map((f) => `«${f.name}»`).join(', ')}. Название файла калькуляции должно начинаться с FS_CLC.`]));
    }
    // Если файлов несколько, берётся последний в списке (порядок как в задаче).
    const { f, res } = candidates[candidates.length - 1];
    // Формат 2.0: если ВМ и часы уже внесены вручную (сценарий передаёт текущие значения полей), проверка пройдена.
    const cur = input.current || {};
    const manualOk = res.status === 'manual' && cur.vmYear > 0 && cur.hoursYear > 0;
    if (manualOk) { res.status = 'ok'; res.totals = { parts: 0, vmYear: cur.vmYear, hoursYear: cur.hoursYear }; }
    // Детали пишем в аналитику задачи. Непрошедшая проверка убирает прежние строки, чтобы не показывать старые цифры.
    // Если записать не удалось, таблица остаётся в тексте результата, как раньше.
    let analytics = null;
    const taskId = Number(input.task);
    if (env.PLANFIX_TOKEN && Number.isInteger(taskId) && taskId > 0 && !manualOk) {
      try { analytics = await writeParts(taskId, res.status === 'ok' ? res.parts : [], env.PLANFIX_TOKEN); }
      catch (e) { console.log(JSON.stringify({ event: 'analytics-error', task: taskId, error: String(e.message || e) })); }
    }
    const html = manualOk
      ? formatManualAccepted(cur, { fileName: f.name, version: res.templateVersion, date: checkedAt })
      : formatResult(res, { fileName: f.name, date: checkedAt, noTable: !!analytics });
    logCall(req, env, ctx, { result: res.status, passed: res.status === 'ok', task: input.task, file: f.name, parts: res.parts.length, files: files.length, http: 200, ms: Date.now() - t0 });
    return json({
      task: input.task, status: res.status, passed: res.status === 'ok', manualAccepted: manualOk, checkedAt: checkedAt.toISOString(),
      html, analytics, file: { name: f.name }, format: res.format, flow: res.flow || 'ПМО', templateVersion: res.templateVersion || null,
      vmYear: res.totals ? Math.round(res.totals.vmYear) : null,
      hoursYear: res.totals ? Math.round(res.totals.hoursYear * 10) / 10 : null,
      parts: res.parts.map((p) => ({ sheet: p.sheet, descrip: p.descrip, vmYear: Math.round(p.vmYear), hoursYear: Math.round(p.hoursYear * 10) / 10 })),
      errors: res.errors.map((e) => e.msg), warnings: res.warnings.map((w) => w.msg),
      skippedFiles: candidates.length < files.length ? files.filter((x) => !candidates.some((c) => c.f === x)).map((x) => x.name) : [],
      candidates: candidates.length,
    });
  },
};

function fail(task, checkedAt, messages) {
  const html = formatErrors(messages, { date: checkedAt });
  return { task: task ?? '', status: 'error', passed: false, checkedAt: checkedAt.toISOString(), html, file: null, format: 'unknown', flow: null, vmYear: null, hoursYear: null, parts: [], errors: messages, warnings: [], skippedFiles: [], candidates: 0 };
}
