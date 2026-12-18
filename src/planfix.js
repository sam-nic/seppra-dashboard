// Запись деталей калькуляции в аналитику «Детали калькуляции» задачи «Клк» (seppra).
// Повторная проверка не дублирует строки: прежние записи обновляются, лишние удаляются.
const BASE = 'https://seppra.planfix.ru/rest/';
const DATATAG = 2742;
const F = { name: 11520, vm: 11522, hours: 11524, perHour: 11526, price: 11528 };

const round = (v, d) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

export function partFields(p) {
  const perHour = Number.isFinite(p.vmPerHour) ? p.vmPerHour : p.hoursYear > 0 ? p.vmYear / p.hoursYear : null;
  return [
    [F.name, `${p.label || p.sheet}${p.oneOff ? ' (разовый заказ)' : ''}`],
    [F.vm, round(p.vmYear, 0)],
    [F.hours, round(p.hoursYear, 1)],
    [F.perHour, round(perHour, 0)],
    [F.price, round(p.price, 2)],
  ].map(([id, value]) => ({ field: { id }, value }));
}

export async function writeParts(taskId, parts, token, fetchFn = fetch) {
  const call = async (path, { method = 'GET', body, headers } = {}) => {
    const r = await fetchFn(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const text = await r.text();
    let d = {};
    try { d = JSON.parse(text); } catch { /* пустой ответ */ }
    if (!r.ok || d.result === 'fail') throw new Error(`Planfix ${method} ${path}: HTTP ${r.status} ${text.slice(0, 200)}`);
    return d;
  };

  const old = [];
  for (let offset = 0; ; offset += 100) {
    const d = await call(`datatag/${DATATAG}/entry/list`, { method: 'POST', body: { offset, pageSize: 100, taskId, fields: 'key,task' } });
    const page = d.dataTagEntries || [];
    old.push(...page.filter((e) => e.task?.id === taskId));
    if (page.length < 100) break;
  }
  old.sort((a, b) => a.key - b.key);

  const items = parts.map((p) => ({ customFieldData: partFields(p) }));
  for (let i = 0; i < Math.min(old.length, items.length); i++) {
    await call(`datatag/entry/${old[i].key}?silent=true`, { method: 'POST', body: items[i] });
  }
  if (items.length > old.length) {
    await call(`task/${taskId}/datatags/?silent=true`, {
      method: 'POST',
      body: { dataTag: { id: DATATAG }, items: items.slice(old.length) },
      headers: { 'Idempotency-Key': crypto.randomUUID() },
    });
  }
  for (const e of old.slice(items.length)) await call(`datatag/entry/${e.key}?silent=true`, { method: 'DELETE' });
  return { updated: Math.min(old.length, items.length), added: Math.max(0, items.length - old.length), removed: Math.max(0, old.length - items.length) };
}
