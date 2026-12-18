// node build.mjs → dist/web (страница для GitHub Pages) и dist/function (архив для Яндекс-облака).
// Шаблон калькуляции кладётся только в функцию: репозиторий и Pages публичные.
import fs from 'node:fs';
import { build } from '../calc-checker/yandex/node_modules/esbuild/lib/main.js';

const here = new URL('.', import.meta.url).pathname;
const common = { bundle: true, absWorkingDir: here, nodePaths: [here + '../calc-checker/node_modules'], logLevel: 'warning', charset: 'utf8' };
fs.rmSync(here + 'dist', { recursive: true, force: true });
await build({ ...common, entryPoints: ['src/app.js'], outfile: 'dist/web/app.js', format: 'esm', platform: 'browser', minify: true });
// GitHub Pages отдаёт файлы из репозитория как есть, поэтому собранный скрипт лежит рядом со страницей
fs.copyFileSync(here + 'dist/web/app.js', here + 'app.js');
for (const f of ['index.html', 'env.js', 'favicon.svg']) fs.copyFileSync(here + f, `${here}dist/web/${f}`);
await build({ ...common, entryPoints: ['server/yandex.js'], outfile: 'dist/function/index.js', format: 'cjs', platform: 'node', target: 'node22' });
fs.copyFileSync(here + 'private/template.xlsx', here + 'dist/function/template.xlsx');
fs.writeFileSync(here + 'dist/function/package.json', '{"type":"commonjs"}\n');
// тот же серверный код для локального запуска и тестов
await build({ ...common, entryPoints: ['server/handler.js'], outfile: 'dist/dev-handler.cjs', format: 'cjs', platform: 'node' });
console.log('собрано: dist/web, dist/function');
