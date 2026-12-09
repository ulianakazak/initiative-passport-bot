import {pathToFileURL} from 'node:url';
import {privateText, receiveMessage, sendReply, telegramCall} from './Cloudflare/telegram-transport.mjs';

// Match the Workers AI binding used by the cloud entry point. The analyst selects
// the same model and sends the same structured-output request in both modes.
export function localAi(env, fetcher = fetch) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_AI_TOKEN;
  if (!account || !token) return undefined;
  return {
    async run(model, inputs, options = {}) {
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`;
      try {
        const timeout = AbortSignal.timeout(35000);
        const response = await fetcher(url, {method: 'POST', redirect: 'error',
          headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
          body: JSON.stringify(inputs), signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout});
        if (response.ok) {
          const data = await response.json();
          if (data?.success === true && data.result) return data.result;
        }
      } catch { /* Do not forward request details to chat or logs. */ }
      throw new Error('ИИ временно недоступен.');
    }
  };
}

function memoryStore(sessions, chatId) {
  return {
    read: () => structuredClone(sessions.get(chatId)),
    save: record => sessions.set(chatId, record),
    checkpoint: record => sessions.set(chatId, record),
    clear: () => sessions.delete(chatId)
  };
}

export async function run() {
  const token = process.env.CAPITAL_GROUP_BOT_TOKEN;
  if (!token) {
    console.error('Задайте CAPITAL_GROUP_BOT_TOKEN в окружении процесса.');
    process.exitCode = 1;
    return;
  }
  const ai = localAi(process.env);
  const sessions = new Map();
  let offset = 0;
  for (;;) {
    try {
      for (const [id, record] of sessions) if (record.expires <= Date.now()) sessions.delete(id);
      const batch = await telegramCall(token, 'getUpdates', {offset, timeout: 25, allowed_updates: ['message']}, {timeout: 50000});
      for (const update of batch) {
        const msg = privateText(update);
        if (msg) {
          const id = msg.chat.id;
          await receiveMessage({messageId: msg.message_id, text: msg.text, location: 'local', ai,
            store: memoryStore(sessions, id), send: reply => sendReply(token, id, reply)});
        }
        offset = update.update_id + 1;
      }
    } catch (error) {
      if ([401, 404, 409].includes(error.code)) {
        console.error('Остановка. Проверьте токен и отсутствие второго экземпляра бота или webhook.');
        process.exitCode = 1;
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1000 * (error.retry || 4)));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
