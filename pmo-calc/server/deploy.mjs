// Выкладка функции pmo-calc-seppra в Яндекс-облако через API.  node build.mjs && node server/deploy.mjs
// Секреты берутся из локальных файлов, в git не попадают:
//   ~/.config/yandex-cloud/seppra-deployer-key.json   ключ сервисного аккаунта
//   ~/.config/pmo-calc/env                            строки ИМЯ=значение (PLANFIX_TOKEN, OAUTH_*, SESSION_SECRET)
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { makeJwt } from '../../calc-checker/yandex/deploy.mjs';

const NAME = 'pmo-calc-seppra';
const SIBLING = 'd4ek25jplj4krvbvvs6s'; // calc-check-seppra: из неё берём каталог
const API = 'https://serverless-functions.api.cloud.yandex.net/functions/v1';
const here = new URL('..', import.meta.url).pathname;
const home = os.homedir();

async function call(url, opts = {}) {
  const r = await fetch(url, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${url.replace(/\?.*/, '')} → HTTP ${r.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}
const key = JSON.parse(fs.readFileSync(`${home}/.config/yandex-cloud/seppra-deployer-key.json`, 'utf8'));
const { iamToken } = await call('https://iam.api.cloud.yandex.net/iam/v1/tokens', { method: 'POST', body: JSON.stringify({ jwt: makeJwt(key) }) });
const headers = { Authorization: `Bearer ${iamToken}`, 'Content-Type': 'application/json' };
const post = (url, body) => call(url, { method: 'POST', headers, body: JSON.stringify(body) });
async function wait(op) {
  for (let i = 0; i < 60 && !op.done; i++) { await new Promise((r) => setTimeout(r, 2000)); op = await call(`https://operation.api.cloud.yandex.net/operations/${op.id}`, { headers }); }
  if (!op.done || op.error) throw new Error(`операция не выполнена: ${JSON.stringify(op.error || op.id)}`);
  return op.response;
}

const { folderId } = await call(`${API}/functions/${SIBLING}`, { headers });
const list = await call(`${API}/functions?folderId=${folderId}&pageSize=100`, { headers });
let fn = (list.functions || []).find((f) => f.name === NAME);
if (!fn) fn = await wait(await post(`${API}/functions`, { folderId, name: NAME, description: 'Форма калькуляции ПМО (seppra)' }));
console.log('функция', fn.id, fn.httpInvokeUrl);

const env = Object.fromEntries(fs.readFileSync(`${home}/.config/pmo-calc/env`, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
console.log('переменные:', Object.keys(env).join(', '));
fs.rmSync(`${here}dist/function.zip`, { force: true });
execFileSync('zip', ['-q', '-j', `${here}dist/function.zip`, ...['index.js', 'package.json', 'template.xlsx'].map((f) => `${here}dist/function/${f}`)]);
await wait(await post(`${API}/versions`, { functionId: fn.id, runtime: 'nodejs22', entrypoint: 'index.handler', resources: { memory: String(256 * 1024 * 1024) },
  executionTimeout: '30s', environment: env, content: fs.readFileSync(`${here}dist/function.zip`).toString('base64') }));
console.log('версия выложена');

// Публичный вызов: без него браузер сотрудника не достучится. Доступ к данным закрыт входом через Planfix.
const access = await call(`${API}/functions/${fn.id}:listAccessBindings`, { headers });
if (!(access.accessBindings || []).some((b) => b.subject.id === 'allUsers')) {
  await wait(await post(`${API}/functions/${fn.id}:updateAccessBindings`, { accessBindingDeltas: [{ action: 'ADD', accessBinding: { roleId: 'functions.functionInvoker', subject: { id: 'allUsers', type: 'system' } } }] }));
  console.log('функция сделана публичной');
}
