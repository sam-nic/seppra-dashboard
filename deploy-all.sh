#!/usr/bin/env bash
# Выкладка проверки калькуляций сразу в оба места: Яндекс (основной) и Cloudflare Worker (запасной).
#   ./deploy-all.sh           тесты → Яндекс → Cloudflare → проверка обоих адресов
#   SAMPLES_DIR=/путь/к/образцам ./deploy-all.sh   (тесты запускаются только при заданном SAMPLES_DIR)
#   ./deploy-all.sh --skip-tests
# Нужно:
#   ~/.config/yandex-cloud/seppra-deployer-key.json  ключ сервисного аккаунта Яндекса
#   ~/.config/calc-check/key                         CHECK_KEY (общий для обоих)
#   Cloudflare: CLOUDFLARE_API_TOKEN и CLOUDFLARE_ACCOUNT_ID в окружении или в файле ~/.config/calc-check/cloudflare.env
set -euo pipefail
cd "$(dirname "$0")"
KEY=$(tr -d '\n' < ~/.config/calc-check/key)

[ -f ~/.config/calc-check/cloudflare.env ] && set -a && . ~/.config/calc-check/cloudflare.env && set +a
: "${CLOUDFLARE_API_TOKEN:?Не задан CLOUDFLARE_API_TOKEN (окружение или ~/.config/calc-check/cloudflare.env)}"
: "${CLOUDFLARE_ACCOUNT_ID:?Не задан CLOUDFLARE_ACCOUNT_ID}"
export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

if [ "${1:-}" != "--skip-tests" ]; then
  if [ -n "${SAMPLES_DIR:-}" ]; then
    echo "== Тесты (образцы: $SAMPLES_DIR) =="; node test/samples.mjs "$SAMPLES_DIR" 2>&1 | grep -c '^OK' | sed 's/^/прошло: /'; node test/samples.mjs "$SAMPLES_DIR" 2>&1 | grep '^FAIL' || true
  else
    echo "== Тесты пропущены (задайте SAMPLES_DIR=папка с образцами xlsx, чтобы запускать) =="
  fi
fi

echo "== Яндекс =="
( cd yandex && npm run build --silent && node deploy.mjs )

echo "== Cloudflare =="
( cd worker && npx --yes wrangler@4 deploy 2>&1 | tail -5 )

sleep 6
echo "== Проверка =="
Y='https://functions.yandexcloud.net/d4ek25jplj4krvbvvs6s?integration=raw'
C='https://calc-check-seppra.api.misterfix.net/check'
echo -n "Яндекс, без ключа:      "; curl -s -m 30 -X POST -H 'Content-Type: application/json' -d '{"task":1,"files":[]}' "$Y"; echo
echo -n "Яндекс, с ключом:       "; curl -s -m 30 -X POST -H 'Content-Type: application/json' -d "{\"key\":\"$KEY\",\"task\":1,\"files\":[]}" "$Y" | cut -c1-110; echo
echo -n "Cloudflare, без ключа:  "; curl -s -m 30 -X POST -H 'Content-Type: application/json' -d '{"task":1,"files":[]}' "$C"; echo
echo -n "Cloudflare, с ключом:   "; curl -s -m 30 -X POST -H "X-Check-Key: $KEY" -H 'Content-Type: application/json' -d '{"task":1,"files":[]}' "$C" | cut -c1-110; echo
echo "Готово: оба места обновлены."
