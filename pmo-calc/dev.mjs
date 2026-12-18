// Локальный запуск без Planfix: node build.mjs && node dev.mjs → http://localhost:8765/?task=1
// Тот же серверный код, но задача и значения по умолчанию выдуманные, а «сохранение» пишет файл в out/.
import http from 'node:http';
import fs from 'node:fs';
import { createHmac } from 'node:crypto';
const here = new URL('.', import.meta.url).pathname;
const { run } = (await import('./dist/dev-handler.cjs')).default;
const env = { SESSION_SECRET: 'dev', OAUTH_CLIENT_ID: 'dev' };
const body = Buffer.from(JSON.stringify({ id: 'user:0', name: 'Тестовый Технолог', exp: Date.now() + 864e5 })).toString('base64url');
const session = `${body}.${createHmac('sha256', 'dev').update(body).digest('base64url')}`;
const planfix = {
  task: async () => ({ id: 1, name: 'Клк ПМО_TEST_AI Втулка', templateId: 135979, parentId: 2, docs: fs.existsSync(here + 'out') && fs.readdirSync(here + 'out').some((n) => /^FS_CLC.*xlsx$/.test(n)) ? [1] : [] }),
  parent: async () => ({ id: 2, dateTime: { date: '18-12-2026' } }),
  defaults: async () => ({ vmTarget: '12000', vmMin: '9000', complexity: '3', machine: 'ЧПУ', materialPrice: '250', setupShare: '5', chipPrice: '0', scrapPrice: '0', operatorLoad: '50' }),
  file: async (id) => { const name = fs.readdirSync(here + 'out').filter((n) => /^FS_CLC.*xlsx$/.test(n))[0]; return { name, bytes: fs.readFileSync(here + 'out/' + name) }; },
  upload: async (name, bytes) => { fs.mkdirSync(here + 'out', { recursive: true }); fs.writeFileSync(`${here}out/${name}`, bytes); return 1; },
  setFields: async (id, f) => console.log('запись в задачу', id, Object.keys(f)),
};
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml' };
http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const send = (type, data) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(data); };
  if (req.method === 'POST' && path === '/api') {
    let raw = ''; for await (const c of req) raw += c;
    return send('application/json', JSON.stringify(await run(JSON.parse(raw), { env, planfix, template: fs.readFileSync(here + 'private/template.xlsx') })));
  }
  if (path === '/env.js') return send(types.js, `window.PMO_API='/api';localStorage.setItem('pmoSession','${session}');`);
  const file = path === '/' ? 'index.html' : path.slice(1);
  if (!['index.html', 'app.js', 'favicon.svg'].includes(file)) { res.writeHead(404); return res.end(); }
  send(types[file.split('.').pop()], fs.readFileSync(`${here}dist/web/${file}`));
}).listen(8765, '127.0.0.1', () => console.log('http://localhost:8765/?task=1'));
