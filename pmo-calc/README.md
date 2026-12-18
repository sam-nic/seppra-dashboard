# pmo-calc: калькуляция ПМО из формы (тикет alfa 99349)

Форма в браузере собирает xlsx по шаблону ПМО 3.3, считает его формулы, проверяет тем же `calc-checker/src/parse.js`
и добавляет в поле «Документы» задачи «Клк» (seppra, шаблон задачи 135979).

- `src/formula.js` — вычислитель формул шаблона. Расчёт берётся из самого шаблона, в коде не повторён.
- `src/workbook.js` — копии листа детали, запись значений, сборка xlsx (до 10 деталей).
- `src/fields.js` — карта «поле формы → ячейка» и ключи значений по умолчанию в справочнике 2182 «Нормативы».
- `src/app.js`, `index.html` — форма. `server/` — функция Яндекс-облака (вход через Planfix, задача, сохранение).
- `private/template.xlsx` — шаблон (alfa 98952, file 5856382). Не в git: репозиторий публичный.

## Команды
    node build.mjs                 # dist/web и dist/function
    node dev.mjs                   # локально без Planfix: http://localhost:8765/?task=1
    node test/form.mjs             # простой кейс и 10 деталей
    node test/recalc.mjs f.xlsx    # вычислитель против значений, сохранённых Excel
    node test/build.mjs f.xlsx     # собрать файл из вводных эталона и сверить
    node test/server.mjs out/test.xlsx   # серверная часть (после build.mjs и test/build.mjs)

Зависит от `calc-checker/` (xlsx из его node_modules, esbuild из `calc-checker/yandex/node_modules`).

## Где развёрнуто
- Страница: https://sam-nic.github.io/seppra-dashboard/pmo-calc/?task=НОМЕР (после `build.mjs` закоммитить `app.js`).
- Функция: Яндекс-облако `pmo-calc-seppra`, `node server/deploy.mjs`; переменные в `~/.config/pmo-calc/env`.
- OAuth-приложение в seppra «Калькуляция ПМО»: публичный клиент (PKCE), без секрета.

## Не сделано
Публичный доступ к функции (переключатель в консоли), автодеплой из GitHub, кнопка в задаче «Клк».
Не проверено: открытие файла в Excel, вызов функции из браузера (CORS), права токена на загрузку файла.
