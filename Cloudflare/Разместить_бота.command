#!/bin/zsh -f
set -eu
set +x
cd "${0:A:h}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export WRANGLER_SEND_METRICS=false
print 'Подключение Telegram к опубликованному боту на Cloudflare Workers Free'
print 'Если на Mac сейчас запущен бот, остановите его в старом окне сочетанием Control+C.'
command -v npm >/dev/null || { print -u2 'Нужны Node.js 22+ и npm.'; exit 1; }
if [[ ! -x node_modules/.bin/wrangler || ! -d node_modules/fflate ]]; then
  npm ci --no-audit --no-fund
fi
if ! node --input-type=module -e 'import {spawnSync} from "node:child_process";const c=spawnSync(process.execPath,["node_modules/wrangler/bin/wrangler.js","whoami","--json"],{encoding:"utf8"});try{process.exit(JSON.parse(c.stdout).loggedIn===true?0:1)}catch{process.exit(1)}'; then
  print 'Войдите в свой аккаунт Cloudflare Workers Free в браузере и подтвердите доступ Wrangler.'
  node node_modules/wrangler/bin/wrangler.js login
fi
if [[ -z "${CAPITAL_GROUP_BOT_TOKEN:-}" ]]; then
  print 'Вставьте токен бота из BotFather и нажмите Enter. Ввод скрыт. Если токен уже сохранён в Cloudflare, просто нажмите Enter.'
  IFS= read -rs CAPITAL_GROUP_BOT_TOKEN
  print
fi
export CAPITAL_GROUP_BOT_TOKEN
exec node publish.mjs
