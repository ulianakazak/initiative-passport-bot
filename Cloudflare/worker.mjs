import {DurableObject} from 'cloudflare:workers';
import {privateText, receiveMessage, sendReply} from './telegram-transport.mjs';
import {TelegramStore} from './telegram-store.mjs';
import {webhookKey} from './webhook-key.mjs';

const empty = (status = 204) => new Response(null, {status});
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path !== '/telegram' || request.method !== 'POST') return empty(404);
    if (!env.CAPITAL_GROUP_BOT_TOKEN) return empty(503);
    const received = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (received !== await webhookKey(env.CAPITAL_GROUP_BOT_TOKEN)) return empty(403);
    let update;
    try { update = await request.json(); }
    catch { return empty(400); }
    const msg = privateText(update);
    if (!msg) return empty();
    const chat = env.CHATS.get(env.CHATS.idFromName(String(msg.chat.id)));
    try {
      return empty(await chat.receive(msg.chat.id, msg.message_id, msg.text));
    } catch { return empty(503); }
  }
};

export class PilotChat extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = ctx.storage;
    this.store = new TelegramStore(ctx.storage);
    this.tail = Promise.resolve();
  }
  serial(action) {
    const result = this.tail.then(action);
    this.tail = result.catch(() => {});
    return result;
  }
  receive(chatId, messageId, text) {
    return this.serial(async () => {
      await receiveMessage({messageId, text, location: 'cloud', ai: this.env.AI, store: this.store,
        send: reply => sendReply(this.env.CAPITAL_GROUP_BOT_TOKEN, chatId, reply)});
      return 204;
    });
  }
  alarm() {
    return this.serial(async () => {
      const record = await this.db.get('session');
      if (record && record.expires > Date.now()) await this.db.setAlarm(record.expires);
      else await this.store.clear();
    });
  }
}

export {TelegramSetup} from './setup.mjs';
