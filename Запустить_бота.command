#!/bin/zsh -f
# Локальный запуск на время модерируемых проверок.
set -eu
set +x
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
project_bot="${0:A:h}/Capital_Group_telegram.mjs"
for project_file in "$project_bot" "${0:A:h}"/Cloudflare/{telegram-transport,dialog,passport,analyst}.mjs; do
  if [[ ! -r "$project_file" ]]; then
    print -u2 'Для запуска сохраните Capital_Group_telegram.mjs и папку Cloudflare рядом с этим файлом.'
    exit 1
  fi
done
if [[ -x "$HOME/.local/bin/node" ]]; then
  node_bin="$HOME/.local/bin/node"
else
  node_bin="$(command -v node)" || { print -u2 'Для запуска нужен Node.js 22 или новее.'; exit 1; }
fi
if [[ ! -d "${0:A:h}/Cloudflare/node_modules/fflate" ]]; then
  command -v npm >/dev/null || { print -u2 'Для установки библиотеки экспорта Word нужен npm.'; exit 1; }
  (cd "${0:A:h}/Cloudflare" && npm ci --no-audit --no-fund)
fi
print 'Запуск Telegram-бота для проверки мини-паспорта инициативы'
if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" || -z "${CLOUDFLARE_AI_TOKEN:-}" ]]; then
  print 'Локальный запуск без подключения к ИИ. Для анализа через Workers AI нужны CLOUDFLARE_ACCOUNT_ID и CLOUDFLARE_AI_TOKEN в окружении.'
fi
if [[ -z "${CAPITAL_GROUP_BOT_TOKEN:-}" ]]; then
  print 'Скопируйте токен своего бота из BotFather. Вставьте его здесь и нажмите Enter. Ввод скрыт.'
  IFS= read -rs CAPITAL_GROUP_BOT_TOKEN
  print
fi
if [[ -z "$CAPITAL_GROUP_BOT_TOKEN" ]]; then
  print -u2 'Токен не введён. Чтобы попробовать снова, откройте этот файл ещё раз.'
  exit 1
fi
export CAPITAL_GROUP_BOT_TOKEN
"$node_bin" --input-type=module <<'NODE'
const token = process.env.CAPITAL_GROUP_BOT_TOKEN.trim();
if (!/^\d+:[\w-]+$/.test(token) || token !== process.env.CAPITAL_GROUP_BOT_TOKEN) {
  console.error('Формат токена не распознан. Скопируйте только токен без пробелов и запустите файл ещё раз.');
  process.exit(1);
}
async function request(method) {
  const res = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000)
  });
  if (!res.ok) {
    if ([401, 404].includes(res.status)) throw new Error('Telegram отклонил токен. Возьмите актуальный токен в BotFather.');
    throw new Error('Telegram ответил кодом ' + res.status + '. Повторите запуск позже.');
  }
  const data = await res.json();
  if (!data.ok) throw new Error('Telegram не подтвердил запрос.');
  return data.result;
}
try {
  const me = await request('getMe');
  if (!me.is_bot || !/^[a-z\d_]+$/i.test(me.username || '')) throw new Error('Не удалось подтвердить имя бота.');
  const webhook = await request('getWebhookInfo');
  if (webhook.url) throw new Error('У этого бота уже настроено другое подключение. Для проверки используйте отдельного бота.');
  console.log('\nСсылка на вашего бота: https://t.me/' + me.username);
  console.log('Откройте ссылку, нажмите «Старт» и проверьте, что пришёл первый вопрос.\n');
} catch (error) {
  const offline = error instanceof TypeError || ['TimeoutError', 'AbortError', 'SyntaxError'].includes(error.name);
  console.error(offline ? 'Не удалось связаться с Telegram. Проверьте интернет и повторите запуск.' : error.message);
  process.exit(1);
}
NODE
print 'Оставьте окно открытым и Mac подключённым к интернету. Остановка — Control+C.'
exec /usr/bin/caffeinate -i "$node_bin" "$project_bot"
