// Сквозной прогон серверной части без Planfix: вход → контекст → сборка → сохранение.  node test/server.mjs <эталон.xlsx>
import fs from 'node:fs';
import assert from 'node:assert/strict';
const { run } = (await import('../dist/dev-handler.cjs')).default;
const env = { SESSION_SECRET: 's', OAUTH_CLIENT_ID: 'id', OAUTH_CLIENT_SECRET: 'x' };
const writes = [];
const planfix = {
  task: async () => ({ id: 5, name: 'Клк ПМО_26065 Втулка', templateId: 135979, parentId: 4, docs: [11, 12] }),
  parent: async () => ({ id: 4, dateTime: { date: '01-12-2026' } }),
  defaults: async () => ({ vmTarget: '12000' }),
  upload: async () => 99,
  comment: async (id, text, files) => writes.push(['comment', id, text, files]),
  file: async (id) => ({ name: `FS_CLC_${id}.xlsx`, bytes: id === 12 ? Buffer.from('не excel') : fs.readFileSync(process.argv[2]) }),
  setFields: async (id, f) => writes.push([id, f]),
};
const answers = [{ access_token: 't' }, { id: 'user:36', name: 'Тест' }];
const fetchImpl = async () => ({ json: async () => answers.shift() });
const deps = { env, planfix, template: fs.readFileSync(new URL('../private/template.xlsx', import.meta.url)), fetchImpl };
assert.equal((await run({ action: 'context', task: 5 }, deps)).error, 'auth');
const { session } = await run({ action: 'auth', code: 'c', verifier: 'v', redirectUri: 'r' }, deps);
assert.equal((await run({ action: 'context', task: 5, session: session + 'x' }, deps)).error, 'auth');
const ctx = await run({ action: 'context', task: 5, session }, deps);
assert.deepEqual(ctx.request, { code: 'ПМО_26065', number: '4', date: '2026-12-01' });
const file = fs.readFileSync(process.argv[2]).toString('base64');
assert.equal(ctx.file.name, 'FS_CLC_11.xlsx'); // свежий битый файл пропущен
assert.equal((await run({ action: 'save', task: 5, session, file, name: 'x.xlsx' }, deps)).error, 'file');
assert.equal((await run({ action: 'save', task: 5, session, file: deps.template.toString('base64'), name: 'FS_CLC_a.xlsx' }, deps)).error, 'check');
assert.equal(writes.length, 0);
const saved = await run({ action: 'save', task: 5, session, file, name: 'FS_CLC_ПМО_26065_v3.3.xlsx' }, deps);
assert.deepEqual(saved, { ok: true, fileId: 99, warnings: [] });
assert.deepEqual(writes[0], [5, { 32756: [11, 12, 99] }]);
assert.equal(writes[2][0], 4);
assert.deepEqual(writes[2][1], { 33638: 3801651, 33644: 325.6 });
// новый инструмент в список
let tools = 'Отрезной; Накатка', limit = 100;
planfix.list = async (key) => (key === 'opList' ? 'Покрытие' : tools);
planfix.setList = async (key, text) => { if (key === 'toolList') tools = text.slice(0, limit); };
assert.equal((await run({ action: 'addTool', session, name: ' отрезной ' }, deps)).toolList, 'Отрезной; Накатка');
assert.equal((await run({ action: 'addTool', session, name: 'Фреза; 8' }, deps)).toolList, 'Отрезной; Накатка; Фреза 8');
assert.equal((await run({ action: 'addTool', session, name: '  ' }, deps)).error, 'name');
assert.equal((await run({ action: 'addTool', name: 'Сверло' }, deps)).error, 'auth');
assert.deepEqual(await run({ action: 'addTool', session, list: 'opList', name: 'покрытие' }, deps), { opList: 'Покрытие' });
limit = tools.length;
assert.equal((await run({ action: 'addTool', session, name: 'Сверло' }, deps)).error, 'full');
assert.equal(tools, 'Отрезной; Накатка; Фреза 8'); // обрезанный список не остаётся
// замена прежнего расчёта (в задаче 11 и 12, расчёт — 11)
const again = { action: 'save', task: 5, session, file, name: 'FS_CLC_b.xlsx' };
writes.length = 0;
assert.equal((await run({ ...again, replaces: 7 }, deps)).error, 'changed');
assert.equal((await run({ ...again, replaces: null }, deps)).error, 'changed');
assert.equal(writes.length, 0);
assert.equal((await run({ ...again, replaces: 11, keepPrevious: false }, deps)).ok, true);
assert.deepEqual(writes[0], [5, { 32756: [12, 99] }]);
writes.length = 0;
assert.equal((await run({ ...again, replaces: 11, keepPrevious: true }, deps)).ok, true);
assert.equal(writes[0][0], 'comment'); assert.deepEqual(writes[0][3], [11]);
assert.deepEqual(writes[1], [5, { 32756: [12, 99] }]);
writes.length = 0;
planfix.comment = async () => { throw Object.assign(new Error('нет прав'), { code: 'planfix' }); };
assert.equal((await run({ ...again, replaces: 11, keepPrevious: true }, deps)).error, 'planfix');
assert.equal(writes.length, 0); // комментарий не создан — поле не тронуто
planfix.task = async () => ({ id: 6, name: 'другая', templateId: 1, docs: [] });
assert.equal((await run({ action: 'context', task: 6, session }, deps)).error, 'task');
console.log('сервер: все проверки прошли');
