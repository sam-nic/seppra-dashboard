// Обёртка Worker'а calc-check-seppra для Yandex Cloud Functions (вызов по HTTP: ?integration=raw, ключ в теле).
// Логика проверки целиком в ../worker/src/index.js (стандартные Request/Response), здесь только перевод
// события Яндекса в Request и ответа Response обратно.
//
// Переменные окружения функции: CHECK_KEY (обязательно), остальные необязательны (значения по умолчанию ниже).
import worker from '../worker/src/index.js';

const DEFAULTS = {
  ALLOWED_DOWNLOAD_HOSTS: 'planfix.ru,planfix.com',
  MAX_FILE_BYTES: '10485760',
  MAX_FILES: '20',
  PLANFIX_IPS: '82.202.213.218,82.202.213.219,82.202.213.220,82.202.213.221,82.202.213.222,5.8.30.214',
};

const reply = (statusCode, obj) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(obj),
  isBase64Encoded: false,
});

export async function handler(event) {
  const env = { ...DEFAULTS, CHECK_KEY: process.env.CHECK_KEY || '', PLANFIX_TOKEN: process.env.PLANFIX_TOKEN || '' };
  for (const k of Object.keys(DEFAULTS)) if (process.env[k]) env[k] = process.env[k];

  // Режим «тело»: вызов с ?integration=raw отдаёт функции только тело запроса (без заголовков),
  // а ответ возвращается как есть. Поэтому ключ приходит полем "key" в JSON, ответ — чистый JSON.
  if (!event || !event.httpMethod) {
    const body = event && typeof event === 'object' ? { ...event } : {};
    const key = body.key; delete body.key;
    if (!body.task && !body.files) return { service: 'calc-check-seppra', transport: 'yandex-body' };
    const req = new Request('https://function.local/check', {
      method: 'POST', headers: new Headers({ 'X-Check-Key': String(key || ''), 'Content-Type': 'application/json' }), body: JSON.stringify(body),
    });
    const pending = [];
    const res = await worker.fetch(req, env, { waitUntil: (p) => pending.push(p) });
    await Promise.allSettled(pending);
    const text = await res.text();
    try { return JSON.parse(text); } catch { return { error: 'bad-response', http: res.status, text: text.slice(0, 500) }; }
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(event.headers || {})) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
  const ip = event.requestContext && event.requestContext.identity && event.requestContext.identity.sourceIp;
  if (ip) headers.set('CF-Connecting-IP', ip); // Worker берёт адрес вызывающего отсюда

  const method = event.httpMethod.toUpperCase();
  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD' && event.body != null) {
    init.body = event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;
  }
  // Путь не передаётся: любой POST считаем вызовом /check, GET — проверкой «живой ли сервис».
  const req = new Request(method === 'POST' ? 'https://function.local/check' : 'https://function.local/', init);

  const pending = [];
  const res = await worker.fetch(req, env, { waitUntil: (p) => pending.push(p) });
  await Promise.allSettled(pending); // дописать запись в журнал до завершения функции
  return {
    statusCode: res.status,
    headers: { 'Content-Type': res.headers.get('content-type') || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    body: await res.text(),
    isBase64Encoded: false,
  };
}
