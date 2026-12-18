// node build.mjs → dist/web (страница для GitHub Pages) и dist/function (архив для Яндекс-облака).
// Шаблон калькуляции кладётся только в функцию: репозиторий и Pages публичные.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build } from '../calc-checker/yandex/node_modules/esbuild/lib/main.js';

const here = new URL('.', import.meta.url).pathname;
const common = { bundle: true, absWorkingDir: here, nodePaths: [here + '../calc-checker/node_modules'], logLevel: 'warning', charset: 'utf8' };
fs.rmSync(here + 'dist', { recursive: true, force: true });

// Версия страницы v.ДДММГГ.N: N — номер публикации за дату. Растёт сама, если исходники отличаются от закоммиченных.
function version() {
  const hash = createHash('sha256');
  for (const f of ['index.html', 'env.js', 'favicon.svg', ...fs.readdirSync(here + 'src').sort().map((n) => 'src/' + n)]) hash.update(f).update(fs.readFileSync(here + f, 'utf8').replace(/app\.js\?v=[\d.]+/, 'app.js'));
  const sha = hash.digest('hex').slice(0, 12);
  let last = {};
  try { last = JSON.parse(execFileSync('git', ['show', 'HEAD:./version.json'], { cwd: here, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { /* ещё не коммитили */ }
  const date = new Date().toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' }).replaceAll('.', '');
  const [, lastDate, n] = /^v\.(\d{6})\.(\d+)$/.exec(last.version || '') || [];
  const next = last.sha === sha ? last.version : `v.${date}.${lastDate === date ? +n + 1 : 1}`;
  fs.writeFileSync(here + 'version.json', JSON.stringify({ version: next, sha }) + '\n');
  return next;
}
const VERSION = version();
// номер в адресе скрипта: иначе браузер ещё 10 минут показывает прежний app.js из кэша
fs.writeFileSync(here + 'index.html', fs.readFileSync(here + 'index.html', 'utf8').replace(/src="app\.js[^"]*"/, `src="app.js?v=${VERSION.slice(2)}"`));
await build({ ...common, entryPoints: ['src/app.js'], outfile: 'dist/web/app.js', format: 'esm', platform: 'browser', minify: true, define: { APP_VERSION: JSON.stringify(VERSION) } });
// GitHub Pages отдаёт файлы из репозитория как есть, поэтому собранный скрипт лежит рядом со страницей
fs.copyFileSync(here + 'dist/web/app.js', here + 'app.js');
for (const f of ['index.html', 'env.js', 'favicon.svg']) fs.copyFileSync(here + f, `${here}dist/web/${f}`);
await build({ ...common, entryPoints: ['server/yandex.js'], outfile: 'dist/function/index.js', format: 'cjs', platform: 'node', target: 'node22' });
fs.copyFileSync(here + 'private/template.xlsx', here + 'dist/function/template.xlsx');
fs.writeFileSync(here + 'dist/function/package.json', '{"type":"commonjs"}\n');
// тот же серверный код для локального запуска и тестов
await build({ ...common, entryPoints: ['server/handler.js'], outfile: 'dist/dev-handler.cjs', format: 'cjs', platform: 'node' });
console.log(`собрано ${VERSION}: dist/web, dist/function`);
