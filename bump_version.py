#!/usr/bin/env python3
"""Счётчик версий страниц дашборда. Запускать перед коммитом: если страница изменилась,
номер +1, дата = сегодня (ДДММГГ); версия вписывается в <span id="appver"> в шапке страницы.
Состояние — version.json."""
import hashlib, json, os, re, datetime
ROOT = os.path.dirname(os.path.abspath(__file__))
VF = os.path.join(ROOT, "version.json")
PAGES = ["call-center-kpi/index.html"]
SPAN = re.compile(r'(<span[^>]*id="appver"[^>]*>)[^<]*(</span>)')

data = json.load(open(VF)) if os.path.exists(VF) else {}
today = datetime.date.today().strftime("%d%m%y")
for page in PAGES:
    path = os.path.join(ROOT, page)
    html = open(path, encoding="utf-8").read()
    cur = hashlib.sha256(SPAN.sub(r"\1\2", html).encode()).hexdigest()[:16]
    v = data.get(page, {"n": 0, "date": today, "sha": ""})
    if v.get("sha") != cur:
        v = {"n": int(v.get("n", 0)) + 1, "date": today, "sha": cur}
        print(f"{page}: v.{v['n']}-{v['date']}")
    else:
        print(f"{page}: без изменений, v.{v['n']}-{v['date']}")
    data[page] = v
    html = SPAN.sub(rf"\g<1>v.{v['n']}-{v['date']}\g<2>", html)
    open(path, "w", encoding="utf-8").write(html)
json.dump(data, open(VF, "w"), ensure_ascii=False, indent=1)
