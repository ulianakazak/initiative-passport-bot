import {test} from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync, strFromU8} from 'fflate';
import {receiveMessage, sendReply, privateText} from './telegram-transport.mjs';
import {TelegramStore} from './telegram-store.mjs';
import {localAi} from '../Capital_Group_telegram.mjs';

// Model, Telegram, account data, and storage are all local fixtures.
function memory() {
  let saved;
  return {read: () => structuredClone(saved), save: value => { saved = structuredClone(value); },
    checkpoint: value => { saved = structuredClone(value); }, clear: () => { saved = null; }};
}

test('an awaited turn persists once and a retry resumes after the last acknowledged reply', async () => {
  const store = memory(), ai = {}, delivered = [];
  let runs = 0, fail = true;
  const run = messageId => receiveMessage({messageId, text: '/start', location: 'cloud', ai, store,
    async answer(state, text, options) {
      await Promise.resolve();
      assert.deepEqual(options, {location: 'cloud', ai});
      runs++;
      state.fields = {title: 'Тест'};
      return [{text: 'один'}, {document: {text: 'паспорт', filename: 'Паспорт.docx'}}];
    }, async send(reply) {
      if (reply.document && fail) { fail = false; throw new Error('Временный сбой'); }
      delivered.push(reply.text || reply.document.filename);
    }});
  await assert.rejects(run(4));
  assert.equal(store.read().next, 1);
  await run(4);
  await run(4);
  await run(3);
  assert.equal(runs, 1);
  assert.deepEqual(delivered, ['один', 'Паспорт.docx']);
});

test('a newer correction supersedes a pending upload; an older retry cannot send it later', async () => {
  const store = memory(), sent = [];
  const first = {messageId: 1, text: '/start', location: 'local', store,
    answer: () => [{document: {text: 'Устаревшая версия', filename: 'A.docx'}}], send: () => { throw new Error(); }};
  await assert.rejects(receiveMessage(first));
  await receiveMessage({...first, messageId: 2, text: 'Исправьте бюджет', answer: () => [{text: 'Исправлено'}], send: reply => sent.push(reply)});
  await receiveMessage(first);
  assert.deepEqual(sent, [{text: 'Исправлено'}]);
});

test('a rate limit waits across retries, and a blocked chat clears the stored draft', async () => {
  const store = memory();
  let time = Date.now(), attempts = 0;
  const job = {messageId: 1, text: '/start', location: 'local', store, now: () => time,
    answer: () => [{text: 'a'}], send: () => {
      attempts++;
      throw Object.assign(new Error(), attempts === 1 ? {code: 429, retry: 3} : {code: 403});
    }};
  await assert.rejects(receiveMessage(job));
  time += 2000;
  await assert.rejects(receiveMessage(job), error => error.retry === 1);
  assert.equal(attempts, 1);
  time += 1000;
  await receiveMessage(job);
  assert.equal(store.read(), null);
});

test('Telegram gets a real multipart DOCX with its name and a JSON reply keyboard', async () => {
  const seen = [];
  const fetcher = async (url, options) => {
    seen.push([new URL(url).pathname.split('/').pop(), options]);
    return Response.json({ok: true, result: {}});
  };
  await sendReply('fixture', 25, {document: {text: 'Паспорт\nЧто проверить', filename: 'Инициатива.docx'}}, fetcher);
  await sendReply('fixture', 25, {text: 'Посмотреть?', keys: [['Да']]}, fetcher);
  assert.equal(seen[0][0], 'sendDocument');
  const form = seen[0][1].body;
  assert.equal(form.get('chat_id'), '25');
  const file = form.get('document');
  assert.equal(file.name, 'Инициатива.docx');
  assert.equal(file.type, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const zip = unzipSync(new Uint8Array(await file.arrayBuffer()));
  assert.match(strFromU8(zip['word/document.xml']), /Что проверить/u);
  assert.equal(seen[1][0], 'sendMessage');
  assert.deepEqual(JSON.parse(seen[1][1].body).reply_markup.keyboard, [['Да']]);
});

test('Telegram sends use manual redirects and reject HTTP 302 without following Location', async () => {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push(new Request(url, options));
    return Response.json({ok: true, result: {}}, {
      status: 302, headers: {Location: 'https://redirect.invalid/destination'}
    });
  };
  await assert.rejects(sendReply('fixture', 25, {text: 'Привет'}, fetcher), {code: 302});
  assert.equal(requests.length, 1);
  assert.equal(requests[0].redirect, 'manual');
  assert.equal(new URL(requests[0].url).hostname, 'api.telegram.org');
});

test('local mode uses the analyst-selected Workers AI model and the binding response shape', async () => {
  assert.equal(localAi({}), undefined);
  const inputs = {messages: [{role: 'user', content: 'Учебный пример'}]};
  const fetcher = async (url, options) => {
    assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/sample/ai/run/@cf/sample/model');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    assert.deepEqual(JSON.parse(options.body), inputs);
    return Response.json({success: true, result: {response: {advice: 'Текст'}}});
  };
  const ai = localAi({CLOUDFLARE_ACCOUNT_ID: 'sample', CLOUDFLARE_AI_TOKEN: 'fixture'}, fetcher);
  assert.deepEqual(await ai.run('@cf/sample/model', inputs), {response: {advice: 'Текст'}});
  assert.equal(privateText({message: {chat: {type: 'group', id: 1}, text: 'Учебный запрос', message_id: 1}}), undefined);
});

test('large UTF-8 session and outbox survive chunking and shrinking; previous format is resumed', async () => {
  const expires = Date.now() + 60000;
  const entries = new Map([['session', {lastId: 4, expires, dialog: {data: {idea: 'Идея'}}}], ['pending', [{text: 'Готово'}]]]);
  const db = {get: key => Array.isArray(key) ? new Map(key.map(k => [k, entries.get(k)])) : entries.get(key),
    put: (key, value) => entries.set(key, structuredClone(value)), delete: keys => [keys].flat().forEach(k => entries.delete(k)),
    setAlarm: time => assert.equal(time, expires), transaction: action => action(db)};
  const store = new TelegramStore(db);
  const before = await store.read();
  assert.equal(before.dialog.data.idea, 'Идея');
  assert.deepEqual(before.replies, [{text: 'Готово'}]);
  assert.equal(entries.has('pending'), false);
  const large = 'К🚀'.repeat(105000);
  const record = {...before, dialog: {notes: large}, replies: [{document: {text: large, filename: 'abc.docx'}}]};
  await store.save(record);
  const restored = await store.read();
  assert.equal(restored.dialog.notes, large);
  assert.equal(restored.replies[0].document.text, large);
  const parts = [...entries].filter(([key]) => key.startsWith('packet:'));
  assert.ok(parts.length > 10);
  assert.ok(parts.every(([, value]) => value.byteLength <= 48 * 1024));
  await store.save({...record, replies: [], dialog: null});
  assert.equal(entries.size, 2);
});
