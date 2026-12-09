import {WorkflowEntrypoint} from 'cloudflare:workers';
import {webhookKey} from './webhook-key.mjs';

async function telegram(token, method, payload = {}) {
  const response = await fetch('https://api.telegram.org/bot'+token+'/'+method, {
    method:'POST', redirect:'manual', signal:AbortSignal.timeout(12000),
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)
  });
  const data = await response.json().catch(() => null);
  if (!data || typeof data.ok !== 'boolean') throw new Error('telegram_network');
  if (!response.ok || !data.ok) {
    if ([401,404].includes(data.error_code)) throw new Error('invalid_token');
    throw new Error('telegram_'+(data.error_code || response.status));
  }
  return data.result;
}

export class TelegramSetup extends WorkflowEntrypoint {
  async run(event, step) {
    return step.do('connect-telegram', async () => {
      try {
        if (event.payload?.probe === true) {
          try { await telegram('0:network-probe','getMe'); }
          catch (e) { return {code:e.message==='invalid_token'?'telegram_reachable':'telegram_network'}; }
          return {code:'telegram_network'};
        }
        const token = this.env.CAPITAL_GROUP_BOT_TOKEN;
        if (!token) return {code:'missing_token'};
        // This binding is set by the account owner, using the deployment receipt.
        // Invocation parameters cannot select or replace a webhook destination.
        const url = this.env.PILOT_WEBHOOK_URL;
        if (!/^https:\/\/initiative-passport-bot\.[a-z0-9-]+\.workers\.dev\/telegram$/.test(url || '')) return {code:'missing_url'};
        if (event.payload?.status === true) {
          const info = await telegram(token,'getWebhookInfo');
          const message = String(info.last_error_message || '');
          const http = message.match(/\b([45]\d{2})\b/);
          return {
            code:'webhook_status', matches:info.url === url,
            pending:info.pending_update_count, lastErrorAt:info.last_error_date || null,
            lastError: http ? 'http_' + http[1] : message ? 'delivery_error' : null,
          };
        }
        const me = await telegram(token,'getMe');
        if (!me?.is_bot || !/^[a-z0-9_]+$/i.test(me.username || '')) return {code:'invalid_token'};
        const old = await telegram(token,'getWebhookInfo');
        if (old.url && old.url !== url) return {code:'other_webhook'};
        await telegram(token,'setWebhook',{url,secret_token:await webhookKey(token),allowed_updates:['message'],max_connections:1,drop_pending_updates:false});
        if ((await telegram(token,'getWebhookInfo')).url !== url) return {code:'unconfirmed'};
        return {code:'connected',username:me.username};
      } catch (e) {
        // Exceptions from fetch can contain the authenticated URL. Persist only a status code.
        return {code:/^(invalid_token|telegram_\d{3})$/.test(e.message) ? e.message : 'telegram_network'};
      }
    });
  }
}
