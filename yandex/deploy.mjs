// Выкладка новой версии функции в Yandex Cloud Functions через API (без консоли и без yc).
//   node deploy.mjs            собрать (npm run build должен быть выполнен) и выложить function.zip
//   node deploy.mjs --dry      показать, что будет отправлено, ничего не отправляя
//   node deploy.mjs --selftest проверить подпись JWT на временном ключе (без сети)
//
// Нужны два локальных файла (в чат и в git не попадают):
//   ~/.config/yandex-cloud/seppra-deployer-key.json  авторизованный ключ сервисного аккаунта (JSON из консоли)
//   ~/.config/calc-check/key                         значение CHECK_KEY (то же, что X-Check-Key в сценарии Planfix)
// Сервисному аккаунту достаточно роли functions.editor на каталог с функцией.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FUNCTION_ID = process.env.YC_FUNCTION_ID || 'd4ek25jplj4krvbvvs6s';
const KEY_FILE = process.env.YC_KEY_FILE || path.join(os.homedir(), '.config/yandex-cloud/seppra-deployer-key.json');
const CHECK_KEY_FILE = process.env.CHECK_KEY_FILE || path.join(os.homedir(), '.config/calc-check/key');
const RUNTIME = process.env.YC_RUNTIME || 'nodejs22';
const IAM = 'https://iam.api.cloud.yandex.net/iam/v1/tokens';
const FUNCTIONS = 'https://serverless-functions.api.cloud.yandex.net/functions/v1';
const OPERATIONS = 'https://operation.api.cloud.yandex.net/operations';

const b64u = (b) => Buffer.from(b).toString('base64url');

/** JWT для обмена на IAM-токен: PS256, kid = id ключа, iss = id сервисного аккаунта. */
export function makeJwt(key, now = Math.floor(Date.now() / 1000)) {
  const header = { typ: 'JWT', alg: 'PS256', kid: key.id };
  const payload = { iss: key.service_account_id, aud: IAM, iat: now, exp: now + 3600 };
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  // В файле ключа Яндекса первая строка служебная («PLEASE DO NOT REMOVE THIS LINE!»), её отбрасываем.
  const pem = key.private_key.replace(/^.*PLEASE DO NOT REMOVE THIS LINE!.*\r?\n/, '');
  const sig = crypto.sign('sha256', Buffer.from(data), { key: pem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
  return `${data}.${b64u(sig)}`;
}

async function call(url, opts = {}) {
  const r = await fetch(url, opts);
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${url.replace(/\?.*/, '')} → HTTP ${r.status}: ${typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)}`);
  return body;
}

async function iamToken(key) {
  const r = await call(IAM, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jwt: makeJwt(key) }) });
  return r.iamToken;
}

function versionRequest() {
  const zip = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'function.zip'));
  const checkKey = fs.readFileSync(CHECK_KEY_FILE, 'utf8').trim();
  if (!checkKey) throw new Error(`Пустой файл ${CHECK_KEY_FILE}`);
  return {
    zipBytes: zip.length,
    body: {
      functionId: FUNCTION_ID, runtime: RUNTIME, entrypoint: 'index.handler',
      resources: { memory: String(256 * 1024 * 1024) }, executionTimeout: '30s',
      environment: { CHECK_KEY: checkKey, PLANFIX_TOKEN: fs.readFileSync(path.join(os.homedir(), '.config/calc-check/planfix_token'), 'utf8').trim() },
      description: `deploy ${new Date().toISOString()}`,
      content: zip.toString('base64'),
    },
  };
}

async function main() {
  const arg = process.argv[2];
  if (arg === '--selftest') {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = '-----BEGIN PRIVATE KEY-----' + privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '\n').trimEnd() + '\n-----END PRIVATE KEY-----\n';
    const key = { id: 'ajetest', service_account_id: 'ajesatest', private_key: `PLEASE DO NOT REMOVE THIS LINE! Yandex.Cloud SA Key ID <ajetest>\n${pem}` };
    const jwt = makeJwt(key, 1700000000);
    const [h, p, s] = jwt.split('.');
    const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(s, 'base64url'));
    console.log('заголовок:', Buffer.from(h, 'base64url').toString(), '\nданные:   ', Buffer.from(p, 'base64url').toString(), '\nподпись PS256 проверена:', ok);
    process.exit(ok ? 0 : 1);
  }
  const { body, zipBytes } = versionRequest();
  if (arg === '--dry') {
    console.log(`функция ${FUNCTION_ID}, среда ${RUNTIME}, архив ${(zipBytes / 1024).toFixed(0)} КБ, CHECK_KEY: задан (${body.environment.CHECK_KEY.length} симв.), ключ сервисного аккаунта: ${fs.existsSync(KEY_FILE) ? 'найден' : 'НЕ найден (' + KEY_FILE + ')'}`);
    return;
  }
  const key = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  const token = await iamToken(key);
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  console.log('IAM-токен получен, создаю версию…');
  let op = await call(`${FUNCTIONS}/versions`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  for (let i = 0; i < 60 && !op.done; i++) { await new Promise((r) => setTimeout(r, 2000)); op = await call(`${OPERATIONS}/${op.id}`, { headers: auth }); }
  if (!op.done) throw new Error('Операция не завершилась за 2 минуты');
  if (op.error) throw new Error(`Не удалось создать версию: ${JSON.stringify(op.error)}`);
  console.log('Версия создана:', op.response && op.response.id, '(новая версия получает тег $latest, функция по ссылке вызывает её)');
  const url = `https://functions.yandexcloud.net/${FUNCTION_ID}?integration=raw`;
  const g = await fetch(url).then((r) => r.text()).catch((e) => `ошибка: ${e.message}`);
  console.log('Проверка GET:', g.slice(0, 120));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main().catch((e) => { console.error('ОШИБКА:', e.message); process.exit(1); });
