#!/usr/bin/env python3
"""
Воронка потока ПМО: собирает data/funnel.json из полей Planfix (seppra).
Файлы калькуляций не читает: детали берёт из аналитики «Детали калькуляции» задачи «Клк»
(пока не перенесены, из таблицы в поле «Результат проверки документов», 33636), «ВМ в год» запроса служит только для сверки.
Решения по расчёту: созвон 18.11 (alfa 98031).
"""
import html, json, os, re, time, urllib.request, urllib.error
from datetime import datetime, timedelta, timezone

TOKEN = os.environ.get('PLANFIX_TOKEN')
if not TOKEN:
    raise RuntimeError('PLANFIX_TOKEN environment variable is required')
BASE = 'https://seppra.planfix.ru/rest'
OUT = os.path.join(os.path.dirname(__file__), '..', 'data', 'funnel.json')

FLOW = 'ПМО'
REQUEST_TEMPLATES = (127492, 364199)
CALC_TEMPLATE = 135979
PARTS_DATATAG = 2742           # «Детали калькуляции»
NORMS_DIRECTORY = 2182
NORMS = {                      # название строки справочника «Нормативы» начинается с ...
    'fundHours': 'Фонд часов',
    'goalVmPerHour': 'Целевая ВМ на час',
    'unitVm': 'Условная деталь: ВМ',
    'unitHours': 'Условная деталь: часы',
    'stockNormVm': 'Норма запаса',
    'convWindowMonths': 'Окно расчёта конверсии',
}
F_RESULT, F_VM, F_KP, F_NOMINATION, F_PPP = 33636, 33638, 33420, 33534, 33640

# Статусы запроса
ST_DRAFT, ST_DONE, ST_CANCELLED, ST_NOMINATION, ST_PROJECT, ST_KP = 0, 3, 7, 192, 193, 198
ST_BEFORE_KP = {1, 2, 173, 189, 190, 191, 196, 197, 200, 205}


def api(path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f'{BASE}/{path}', data=data, headers={
        'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json'
    }, method='POST' if body is not None else 'GET')
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if attempt == 3 or (e.code != 429 and e.code < 500):
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == 3:
                raise
        time.sleep(1.5 * (attempt + 1))


def task_list(template, fields):
    out, offset = [], 0
    while True:
        page = api('task/list', {'offset': offset, 'pageSize': 100, 'fields': fields,
                                 'filters': [{'type': 51, 'operator': 'equal', 'value': template}]})
        if page.get('result') == 'fail' or 'tasks' not in page:
            raise RuntimeError(f'task/list {template}: {str(page)[:300]}')
        out += page['tasks']
        if len(page['tasks']) < 100:
            return out
        offset += 100


def field(task, fid):
    for c in task.get('customFieldData') or []:
        if c['field']['id'] == fid:
            return c.get('value')
    return None


def day(value):
    """Дата из значения поля или dateTime задачи: {'date': 'дд-мм-гггг'}."""
    if not value or not value.get('date'):
        return None
    return datetime.strptime(value['date'], '%d-%m-%Y').date()


def number(text):
    try:
        return float(re.sub(r'[^\d,.\-]', '', text).replace(',', '.'))
    except ValueError:
        return None


def parse_parts(result_html):
    """Строки таблицы из поля «Результат проверки»: деталь, ВМ в год, часы в год, цена."""
    if not result_html or not result_html.lstrip().startswith('✅'):
        return []
    parts = []
    for row in re.findall(r'<tr[^>]*>(.*?)</tr>', result_html, re.S)[1:]:
        cells = [html.unescape(re.sub(r'<[^>]+>', '', c)).strip()
                 for c in re.findall(r'<td[^>]*>(.*?)</td>', row, re.S)]
        if len(cells) < 5 or cells[0] == 'Итого':
            continue
        vm, hours = number(cells[1]), number(cells[2])
        if vm is None or hours is None:
            continue
        parts.append({'name': cells[0], 'vm': vm, 'hours': hours, 'price': cells[4]})
    return parts


def load_parts():
    """Детали из аналитики, сгруппированные по задаче «Клк»."""
    by_task, offset = {}, 0
    while True:
        page = api(f'datatag/{PARTS_DATATAG}/entry/list',
                   {'offset': offset, 'pageSize': 100, 'fields': 'key,task,11520,11522,11524,11528,11544,11546,11548,11550'})
        if page.get('result') == 'fail':
            raise RuntimeError(f'аналитика деталей: {str(page)[:300]}')
        entries = page.get('dataTagEntries') or []
        for e in sorted(entries, key=lambda x: x['key']):
            v = {c['field']['id']: c.get('value') for c in e.get('customFieldData') or []}
            by_task.setdefault((e.get('task') or {}).get('id'), []).append(
                {'name': v.get(11520) or '', 'vm': v.get(11522) or 0, 'hours': v.get(11524) or 0,
                 'price': v.get(11528) or '', 'machine': (v.get(11550) or {}).get('value') or '',
                 'machineHours': v.get(11544) or 0, 'turnover': v.get(11546) or 0})
        if len(entries) < 100:
            return by_task
        offset += 100


def load_params():
    page = api(f'directory/{NORMS_DIRECTORY}/entry/list',
               {'offset': 0, 'pageSize': 100, 'fields': 'key,name,5630,5632,5634,5636'})
    today, found = datetime.now(timezone.utc).date(), {}
    for e in page['directoryEntries']:
        v = {c['field']['id']: c for c in e.get('customFieldData') or []}
        title = str(v.get(5630, {}).get('value') or '')
        flows = str(v.get(5636, {}).get('stringValue') or '')
        since = day(v.get(5634, {}).get('value'))
        if not title or (flows and FLOW not in flows) or (since and since > today):
            continue
        for key, prefix in NORMS.items():
            if title.startswith(prefix):
                value = number(str(v.get(5632, {}).get('value') or ''))
                if value is not None and (key not in found or (since and since >= found[key][0])):
                    found[key] = (since or today, value)
    missing = [NORMS[k] for k in NORMS if k not in found]
    if missing:
        raise RuntimeError('В справочнике «Нормативы» нет строк: ' + ', '.join(missing))
    return {k: v for k, (_, v) in found.items()}


def total(items):
    return {'parts': len(items), 'vm': round(sum(i['vm'] for i in items)),
            'hours': round(sum(i['hours'] for i in items), 1)}


def by_machine(items):
    """Срез по типу станка: детали, ВМ, часы станка, оборот. Детали без станка собраны в «не указан»."""
    out = {}
    for p in items:
        m = out.setdefault(p.get('machine') or 'не указан', {'parts': 0, 'vm': 0, 'machineHours': 0, 'turnover': 0})
        m['parts'] += 1
        m['vm'] += p['vm']
        m['machineHours'] += p.get('machineHours') or 0
        m['turnover'] += p.get('turnover') or 0
    return [{'machine': k, 'parts': v['parts'], 'vm': round(v['vm']), 'machineHours': round(v['machineHours'], 1),
             'turnover': round(v['turnover'])} for k, v in sorted(out.items(), key=lambda kv: (kv[0] == 'не указан', kv[0]))]


def build():
    today = (datetime.now(timezone.utc) + timedelta(hours=3)).date()
    params = load_params()

    fields = f'id,name,status,dateTime,counterparty,{F_VM},{F_KP},{F_NOMINATION},{F_PPP}'
    raw = [t for tpl in REQUEST_TEMPLATES for t in task_list(tpl, fields)]

    calcs = {}
    for c in task_list(CALC_TEMPLATE, f'id,parent,status,dateTime,{F_RESULT}'):
        parent = (c.get('parent') or {}).get('id')
        if not parent or c['status']['id'] == ST_CANCELLED:
            continue
        # несколько задач «Клк» у запроса: берём последнюю по дате создания
        if parent not in calcs or c['id'] > calcs[parent]['id']:
            calcs[parent] = c

    tagged = load_parts()
    requests, other_flows, mismatch, no_parts = [], 0, [], []
    for t in raw:
        status = t['status']['id']
        if status == ST_DRAFT:
            continue
        m = re.search(r'(ПМО|ПЛД|ПТФ)[_ ]?\d', t['name'])
        if not m or m.group(1) != FLOW:
            other_flows += 1
            continue
        calc = calcs.get(t['id'])
        # аналитика, а для ещё не перенесённых калькуляций таблица в результате проверки
        parts = (tagged.get(calc['id']) or parse_parts(field(calc, F_RESULT))) if calc else []
        vm = field(t, F_VM)
        title = re.sub(r'^Запрос\s+', '', html.unescape(t['name']))
        if parts and vm and abs(sum(p['vm'] for p in parts) - vm) > max(1000, vm * 0.01):
            mismatch.append(t['id'])                   # считаем по деталям, расхождение показываем
        if vm and not parts:                           # сумму без деталей не берём (решение: единица = деталь)
            no_parts.append(t['id'])
        requests.append({
            'id': t['id'], 'title': title, 'status': status,
            'client': html.unescape((t.get('counterparty') or {}).get('name') or ''),
            'created': day(t.get('dateTime')), 'kp': day(field(t, F_KP)),
            'nomination': day(field(t, F_NOMINATION)), 'ppp': day(field(t, F_PPP)),
            'parts': parts,
        })

    def parts_of(rs):
        return [p for r in rs for p in r['parts']]

    def in_month(d, month=today):
        return bool(d) and (d.year, d.month) == (month.year, month.month)

    def ref(r):
        return {'id': r['id'], 'title': r['title']}

    before_kp = [r for r in requests if r['status'] in ST_BEFORE_KP]
    waiting = [r for r in requests if r['status'] == ST_KP]
    kp_open = [{'requestId': r['id'], 'request': r['title'], 'client': r['client'], 'part': p['name'],
                'daysInKp': (today - r['kp']).days if r['kp'] else 0,
                'vm': round(p['vm']), 'hours': round(p['hours'], 1), 'price': p['price']}
               for r in waiting for p in r['parts']]

    # Конверсия: по деньгам, только по завершённым, КП за окно.
    start = today - timedelta(days=round(params['convWindowMonths'] * 30.44))
    window = [r for r in requests if r['kp'] and r['kp'] >= start]
    won = [r for r in window if r['nomination'] or r['status'] in (ST_NOMINATION, ST_PROJECT)]
    lost = [r for r in window if r not in won and r['status'] in (ST_DONE, ST_CANCELLED)]

    months = []
    for n in range(1, today.month + 1):
        first = today.replace(month=n, day=1)
        months.append({
            'month': f'{n:02d}.{today.year}',
            'requests': sum(in_month(r['created'], first) for r in requests),
            'kp': total(parts_of([r for r in requests if in_month(r['kp'], first)])),
        })

    project = [r for r in requests if r['status'] == ST_PROJECT]
    gaps = [
        {'title': 'КП выдано, а ВМ и часов нет: в суммы не попали',
         'items': [ref(r) for r in requests if r['kp'] and not r['parts'] and r['id'] not in no_parts
                   and r['kp'].year == today.year]},
        {'title': 'Сумма в запросе есть, а разбивки по деталям нет: в суммы не попали',
         'items': [ref(r) for r in requests if r['id'] in no_parts]},
        {'title': 'Сумма по деталям расходится с суммой в запросе: посчитано по деталям',
         'items': [ref(r) for r in requests if r['id'] in mismatch]},
        {'title': 'Срез по станкам неполный: у деталей этих запросов нет типа станка (калькуляция в старом шаблоне). Появится после пересчёта в актуальном шаблоне',
         'items': [ref(r) for r in requests if any(not p.get('machine') for p in r['parts'])]},
        {'title': 'В статусе «в Проекте», но без даты перевода в ППП',
         'items': [ref(r) for r in project if not r['ppp']]},
        {'title': 'Номинация или проект без даты номинации',
         'items': [ref(r) for r in requests if r['status'] in (ST_NOMINATION, ST_PROJECT) and not r['nomination']]},
    ]

    return {
        'meta': {'title': f'Воронка потока {FLOW}', 'asOf': today.strftime('%d.%m.%Y'), 'isStub': False,
                 'updatedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
                 'requests': len(requests), 'otherFlows': other_flows, 'mismatch': mismatch},
        'params': params,
        'requests': dict(total(parts_of(before_kp)), count=len(before_kp),
                         noVm=sum(not r['parts'] for r in before_kp),
                         inflow=sum(in_month(r['created']) for r in requests)),
        'machines': {'requests': by_machine(parts_of(before_kp)), 'kpOpen': by_machine(parts_of(waiting)),
                     'kpIssuedMonth': by_machine(parts_of([r for r in requests if in_month(r['kp'])])),
                     'nominationsMonth': by_machine(parts_of([r for r in requests if in_month(r['nomination'])]))},
        'kpOpen': kp_open,
        'kpOpenNoVm': sum(not r['parts'] for r in waiting),
        'kpIssuedMonth': total(parts_of([r for r in requests if in_month(r['kp'])])),
        'nominationsMonth': total(parts_of([r for r in requests if in_month(r['nomination'])])),
        # дата ППП сейчас ставится и вне статуса «в Проекте», поэтому учитываем только его
        'pppMonth': total(parts_of([r for r in project if in_month(r['ppp'])])),
        'conversion': {'wonVm': total(parts_of(won))['vm'], 'lostVm': total(parts_of(lost))['vm'],
                       'won': len(won), 'lost': len(lost),
                       'doneNoNomination': sum(r['status'] == ST_DONE for r in lost)},
        'months': months,
        'gaps': [g for g in gaps if g['items']],
    }


if __name__ == '__main__':
    data = build()
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False)
    print('funnel.json:', data['meta']['requests'], 'запросов', FLOW)
