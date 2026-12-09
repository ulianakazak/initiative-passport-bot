import {newState, respond} from './dialog.mjs';
import {buildDocx} from './passport.mjs';

export const SESSION_TTL = 60 * 60 * 1000;
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export function privateText(update) {
  const msg = update?.message;
  if (msg?.chat?.type === 'private' && Number.isSafeInteger(msg.chat.id) &&
      Number.isSafeInteger(msg.message_id) && typeof msg.text === 'string') return msg;
}

export async function telegramCall(token, method, payload, {timeout = 15000, fetcher = fetch} = {}) {
  const multipart = payload instanceof FormData;
  let response, data;
  try {
    response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeout),
      headers: multipart ? undefined : {'Content-Type': 'application/json'},
      body: multipart ? payload : JSON.stringify(payload)
    });
    data = await response.json();
  } catch {
    throw new Error('Telegram недоступен.');
  }
  if (!response.ok || data?.ok !== true) {
    const error = new Error('Telegram отклонил запрос.');
    error.code = Number(data?.error_code) || response.status;
    if (error.code === 429) error.retry = Number(data?.parameters?.retry_after) || 1;
    throw error;
  }
  return data.result;
}

export async function sendReply(token, chatId, reply, fetcher = fetch) {
  if (reply.document) {
    const {text, filename} = reply.document;
    const form = new FormData();
    form.set('chat_id', String(chatId));
    form.set('document', new Blob([await buildDocx(text)], {type: DOCX_TYPE}), filename);
    return telegramCall(token, 'sendDocument', form, {fetcher});
  }
  return telegramCall(token, 'sendMessage', {
    chat_id: chatId, text: reply.text,
    reply_markup: reply.keys?.length ? {keyboard: reply.keys, resize_keyboard: true, one_time_keyboard: true} : {remove_keyboard: true}
  }, {fetcher});
}

// Each chunk has its own delivery checkpoint. Keep the keyboard on the final chunk.
function telegramReplies(replies) {
  return replies.flatMap(reply => {
    if (reply.document || reply.text.length <= 4096) return [reply];
    const parts = [];
    let text = reply.text;
    while (text.length > 4096) {
      let end = text.lastIndexOf('\n', 4095) + 1;
      if (end < 1500) end = text.lastIndexOf(' ', 4095) + 1;
      if (end < 1500) end = /[\uD800-\uDBFF]/.test(text[4095]) ? 4095 : 4096;
      parts.push({text: text.slice(0, end)});
      text = text.slice(end);
    }
    parts.push({...reply, text});
    return parts;
  });
}

async function deliver(record, store, send, now) {
  if (record.retryAt > now()) {
    const error = new Error('Telegram запросил паузу.');
    error.retry = Math.ceil((record.retryAt - now()) / 1000);
    throw error;
  }
  while (record.next < record.replies.length) {
    try {
      await send(record.replies[record.next]);
    } catch (error) {
      if (error.code === 403) {
        await store.clear();
        return false;
      }
      if (error.code === 429 && error.retry > 0) {
        record.retryAt = now() + 1000 * error.retry;
        await store.checkpoint(record);
      }
      throw error;
    }
    record.next++;
    record.retryAt = 0;
    await store.checkpoint(record);
  }
  return true;
}

export async function receiveMessage({messageId, text, store, send, ai, location, now = Date.now, answer = respond}) {
  let record = await store.read();
  if (record && record.expires <= now()) {
    await store.clear();
    record = null;
  }
  if (record && messageId < record.lastId) return;
  if (record && messageId === record.lastId) {
    await deliver(record, store, send, now);
    return;
  }
  const command = text.trim().toLowerCase();
  const starts = command === '/start';
  // Reset/close cancels any outstanding replies from the previous initiative.
  const resets = starts || command === '/stop' || command === 'завершить';
  // A new turn may correct the passport while Telegram is retrying its upload.
  // A retry of the original update still delivers that exact approved snapshot.
  const supersededDocument = record?.replies.slice(record.next).some(reply => reply.document);
  if (record && !resets && !supersededDocument && !(await deliver(record, store, send, now))) return;
  const dialog = record?.dialog || newState();
  const active = Boolean(record?.dialog) || starts;
  const replies = active ? await answer(dialog, text, {ai, location}) : [{text: 'Чтобы открыть новую сессию, отправьте /start.'}];
  const next = {lastId: messageId, dialog: active && !dialog.closed ? dialog : null,
    expires: now() + SESSION_TTL, replies: telegramReplies(replies), next: 0, retryAt: record?.retryAt || 0};
  await store.save(next);
  await deliver(next, store, send, now);
}
