import {test} from 'node:test';
import assert from 'node:assert/strict';
import {newState, respond} from './dialog.mjs';
import {FIELD_LABELS, renderPassport} from './passport.mjs';
import {composeReport} from './report.mjs';

const hasDoc = replies => replies.some(reply => reply.document);
const allText = replies => replies.map(reply => reply.text || '').join('\n');
const confirmKey = replies => replies.at(-1).keys.flat().find(key => key.startsWith('Подтвердить и скачать'));
const offline = {ai: {run: async () => { throw new Error('inference unavailable'); }}};

function response(field, quote, question, branch = 'idea') {
  return {response: {branch, updates: [{field, quotes: [quote]}],
    risk: {action: 'keep', issue: '', check: '', ask: ''},
    calculation: {action: 'keep', operands: [], period: ''},
    question, ready: false}};
}

test('first input, an early draft, a natural-language correction and versioned confirmation', async () => {
  const idea = 'Хочу упростить регистрацию';
  const date = 'К декабрю';
  const results = [response('title', idea, 'Кто сегодня регистрирует документы?'),
    response('timing', date, 'Кто согласует дату?')];
  let calls = 0;
  const opts = {compose: async (_, s) => renderPassport(s.fields), ai: {run: async () => results[calls++]}};
  const state = newState();
  await respond(state, '/start', opts);
  assert.match(allText(await respond(state, idea, opts)), /Кто сегодня регистрирует документы/);
  const draft = await respond(state, 'А можешь уже собрать черновик?', opts);
  assert.equal(draft[0].text, renderPassport(state.fields));
  assert.equal(calls, 1);
  const first = confirmKey(draft);
  const edit = await respond(state, 'Поправь срок. К декабрю', opts);
  assert.equal(state.fields.timing, date);
  assert.ok(!allText(edit).includes(renderPassport(state.fields)));
  const second = confirmKey(await respond(state, '/draft', opts));
  assert.notEqual(first, second);
  assert.equal(hasDoc(await respond(state, first, opts)), false);
  assert.equal((await respond(state, second, opts))[0].document.text, renderPassport(state.fields));
  assert.equal(hasDoc(await respond(state, second, opts)), false);
  assert.equal(calls, 2);
});

test('outage preserves raw input for retry and never confirms an unprocessed correction', async () => {
  const state = newState();
  const idea = 'Хочу учитывать расход бумаги';
  assert.match(allText(await respond(state, idea, offline)), /не смог разобрать/);
  const before = await respond(state, '/draft');
  assert.match(allText(before), /Исходное сообщение инициатора \(без разбора\)/);
  assert.ok(allText(before).includes(idea));
  assert.equal(hasDoc(await respond(state, '/confirm')), false);
  const opts = {compose: async (_, s) => renderPassport(s.fields), ai: {run: async () => response('title', idea, 'Кто расходует бумагу?')}};
  const seen = await respond(state, '/retry', opts);
  assert.deepEqual(state.pending, []);
  assert.ok(!hasDoc(seen));
  const key = confirmKey(await respond(state,'/draft',opts));
  assert.ok(key);
  await respond(state, 'Измените формулировку цели', offline);
  assert.equal(hasDoc(await respond(state, key)), false);
  assert.match(allText(await respond(state, '/draft')), /ещё не обработал/);
});

test('manual-only path keeps source, allows edits and exports a checked snapshot', async () => {
  const state = newState();
  await respond(state, 'Нужна новая форма заявки', offline);
  const menu = await respond(state, 'Продолжить вручную');
  assert.equal(menu.at(-1).keys.length, 12);
  await respond(state, '6');
  await respond(state, 'До конца квартала');
  const draft = await respond(state, '/draft');
  assert.equal(state.fields.timing, 'До конца квартала');
  assert.match(state.fields.context, /Нужна новая форма заявки/);
  assert.equal(state.pending.length, 0);
  const obsolete = confirmKey(draft);
  await respond(state, '/edit');
  assert.equal(hasDoc(await respond(state, obsolete)), false);
  await respond(state, 'Сроки');
  await respond(state, 'Пока не знаем');
  const final = await respond(state, '/draft');
  assert.equal(hasDoc(await respond(state, obsolete)), false);
  const doc = (await respond(state, confirmKey(final)))[0].document;
  assert.equal(doc.text, final[0].text);
  assert.ok(doc.filename.endsWith('.docx'));
  assert.doesNotMatch(doc.text, /До конца квартала/);
  await respond(state, 'Сроки: 12 декабря');
  const corrected = await respond(state, '/draft');
  assert.match(allText(corrected), /12 декабря/);
  assert.equal(hasDoc(corrected), false);
  assert.equal((await respond(state, confirmKey(corrected)))[0].document.text, renderPassport(state.fields));
});

test('unfinished old session retains base, corrected target, rates, zero, roles and limitations', async () => {
  const state = {data: {idea: 'Возврат инструмента', problem: 'Задержки', goal: 'Сократить просрочки',
    result: 'Один объект', owner: 'Начальник участка', lead: 'Мастер', users: 'Снабжение',
    metric: 'инструменто-дни', period: 'месяц', kind: 'Снижение расходов', base: '24',
    target: '10', rate: '500', licMin: '0', licMax: '0', extMin: '4000', extMax: '6000',
    limits: 'Часть аренды продлевают', next: 'Проверить реестр', evidence: 'Журнал'},
    idx: 7, editing: true};
  const replies = await respond(state, '/draft');
  const text = renderPassport(state.fields);
  assert.equal(text, replies[0].text);
  for (const value of ['24', '10', '500', '4000', '6000', 'до (₽) — 0', 'Начальник участка',
    'Снабжение', 'Часть аренды продлевают', 'Журнал', 'Проверить реестр', '7 000']) assert.ok(text.includes(value), value);
  assert.equal(state.estimate.target, 10);
  assert.equal(state.data, undefined);
  await respond(state, 'Метрика и эффект: считаем количество отказов');
  assert.equal(state.estimate, null);
  assert.doesNotMatch(renderPassport(state.fields), /7 000/);
});

test('long text previews respect Telegram bounds, preserve emoji and match the exported snapshot', async () => {
  const state = newState();
  await respond(state, '/edit');
  await respond(state, 'Контекст');
  const value = 'Я' + '🪚'.repeat(2047);
  await respond(state, value);
  const draft = await respond(state, '/draft');
  const previewParts = draft.slice(0, -1);
  assert.ok(previewParts.length > 1);
  for (const {text} of draft) {
    assert.ok(text.length <= 4096);
    assert.ok(!/[\uD800-\uDBFF]$/u.test(text));
    assert.ok(!/^[\uDC00-\uDFFF]/u.test(text));
  }
  const doc = (await respond(state, '/confirm'))[0].document;
  assert.equal(doc.text, previewParts.map(reply => reply.text).join(''));
  assert.ok(doc.text.includes(value));
});

test('stop clears persisted material, start opens one fresh initiative, empty passports cannot be exported', async () => {
  const state = newState();
  await respond(state, 'Черновое описание инициативы', offline);
  await respond(state, '/stop');
  assert.equal(state.closed, true);
  assert.ok(!JSON.stringify(state).includes('Черновое описание'));
  assert.match(allText(await respond(state, '/draft')), /новую сессию/);
  assert.match(allText(await respond(state, '/start', {location: 'local'})), /памяти приложения/);
  assert.equal(state.closed, false);
  await respond(state, '/draft');
  assert.equal(hasDoc(await respond(state, '/confirm')), false);
  assert.match(allText(await respond(state, '/help')), /\/draft/);
});

test('a submitted draft is analyzed as content and queue capacity is explicit', async () => {
  const state = newState();
  const input = 'Контекст: отчёт по закупкам. Цель: собрать замечания по форме.';
  await respond(state, input, offline);
  assert.equal(state.pending[0], input);
  for (const entry of ['Дополнение 1', 'Дополнение 2', 'Дополнение 3']) await respond(state, entry, offline);
  assert.equal(state.pending.length, 4);
  assert.match(allText(await respond(state, 'Дополнение 4', offline)), /не принято/);
  assert.equal(state.pending.length, 4);
});

test('a single message can supply a new fact and request an immediate draft', async () => {
  const state = newState();
  const fact = 'Попробую спросить старшего диспетчера.';
  const ai = {run: async () => response('roles', fact, 'Кто участвует в согласовании?')};
  const replies = await respond(state, fact + ' А можешь уже собрать черновик, чтобы я показал ему?', {ai, compose: async (_, s) => renderPassport(s.fields)});
  assert.equal(state.fields.roles, fact);
  assert.equal(state.history.find(entry => entry.role === 'user').content, fact);
  assert.ok(allText(replies).includes(renderPassport(state.fields)));
  assert.ok(confirmKey(replies));
});

test('compound draft request during an outage still shows the supplied text immediately', async () => {
  const state = newState();
  const replies = await respond(state, 'Покажи черновик. Идею проверит старший диспетчер.', offline);
  assert.deepEqual(state.pending, ['Идею проверит старший диспетчер.']);
  assert.match(allText(replies), /Контекст\nИсходное сообщение инициатора \(без разбора\)\nИдею проверит/);
  assert.equal(hasDoc(await respond(state, '/confirm')), false);
});

test('a same-sentence change following the draft request reaches the analyst', async () => {
  const state = newState();
  const ai = {run: async () => response('timing', 'до пятницы', 'Кто подтвердит дату?')};
  const replies = await respond(state, 'Покажи черновик, но сначала исправь срок на «до пятницы».', {ai, compose: async (_, s) => renderPassport(s.fields)});
  assert.equal(state.fields.timing, 'до пятницы');
  assert.ok(allText(replies).includes(renderPassport(state.fields)));
});

test('report writer receives the whole ordered interview and Word uses its reviewed text', async () => {
  const state=newState();
  const first='Хочу распознавать договоры.';
  const last='Отзываю распознавание: даты уже есть. Нужны напоминания юристу.';
  const fields=Object.fromEntries(Object.keys(FIELD_LABELS).map(key=>[key,'']));
  Object.assign(fields,{title:'Напоминания о продлении договоров',context:'Даты уже есть в реестре.',scope:'Юристу нужно напоминание.'});
  const report=renderPassport(fields);
  const ai={run:async (_,req)=>{
    const data=JSON.parse(req.messages[1].content);
    if(data.transcript){
      assert.equal(data.transcript[0].content,first);
      assert.equal(data.transcript.filter(t=>t.role==='user').length,8);
      assert.equal(data.transcript.filter(t=>t.role==='user').at(-1).content,last);
      assert.deepEqual(req.response_format.json_schema.required,Object.keys(FIELD_LABELS));
      return {response:JSON.stringify(fields)};
    }
    return response('context',data.input,'Как устроен процесс?');
  }};
  for(const msg of [first,...Array(6).fill('Обсуждаем текущий процесс.'),last]) await respond(state,msg,{ai});
  const draft=await respond(state,'/draft',{ai});
  assert.equal(draft[0].text,report);
  assert.equal((await respond(state,confirmKey(draft),{ai}))[0].document.text,report);
});

test('a cached prose draft and its old confirmation button are replaced for an existing chat', async () => {
  const idea = 'Хочу перенести реестр заявок в одну систему.';
  const state = Object.assign(newState(), {
    revision: 3, fields: {title: idea}, history: [{role: 'user', content: idea}],
    report: {revision: 3, text: idea}, preview: {revision: 3, text: idea}
  });
  let calls = 0;
  const options = {ai: {}, compose: async () => {
    calls++;
    return renderPassport({title: 'Единый реестр заявок'});
  }};
  const oldButton = 'Подтвердить и скачать · 3';
  assert.equal(hasDoc(await respond(state, oldButton, options)), false);
  const draft = await respond(state, 'Покажи структурированный отчёт', options);
  assert.equal(draft[0].text, renderPassport({title: 'Единый реестр заявок'}));
  assert.equal(hasDoc(await respond(state, oldButton, options)), false);
  assert.equal((await respond(state, '/draft', options))[0].text, draft[0].text);
  assert.equal(calls, 1);
  assert.equal((await respond(state, confirmKey(draft), options))[0].document.text, draft[0].text);
});

test('incomplete model output cannot replace the structured preview', async () => {
  const state = Object.assign(newState(), {fields: {title: 'Реестр'}, history: [{role:'user',content:'Нужен реестр'}]});
  const ai = {run: async () => ({response: {title:'Реестр'}})};
  await respond(state, '/draft', {ai});
  assert.equal(state.preview, null);
  assert.equal(hasDoc(await respond(state, '/confirm', {ai})), false);
});

test('a dropped report call retries once with the same transcript and eleven required fields', async () => {
  const formats = [];
  const input = 'Нужна выборка по заданным фильтрам.';
  const fields = Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, key === 'problem' ? input : '']));
  const ai = {run:async (_, req) => {
    formats.push(req.response_format.type);
    assert.equal(JSON.parse(req.messages[1].content).transcript[0].content, input);
    if (formats.length === 1) throw Error('connection lost');
    return {response:JSON.stringify(fields)};
  }};
  const text = await composeReport(ai, {fields:{},history:[{role:'user',content:input}]});
  assert.deepEqual(formats, ['json_schema','json_object']);
  assert.equal(text, renderPassport(fields));
});

test('an existing blocked chat can request a full-history draft directly or recover on retry', async () => {
  const first = 'Аналитики вручную собирают выборку.';
  const question = 'Что задают маркетологи?';
  const more = ['Объём и фильтры.', 'Часто выборка по этим фильтрам оказывается недостаточной.'];
  const saved = {title: 'Выборки', problem: 'Выборки часто недостаточно.'};
  for (const command of ['/draft', 'Повторить разбор']) {
    const state = Object.assign(newState(), {fields:{title:'Выборки'},revision:7,firstInput:first,
      history:[{role:'user',content:first},{role:'assistant',content:question}],pending:[...more]});
    let reports = 0;
    const options = {ai:{run:async (_, request) => {
      const data = JSON.parse(request.messages[1].content);
      if (!data.transcript) {
        assert.equal(command, 'Повторить разбор');
        throw Error('interview unavailable');
      }
      reports++;
      assert.deepEqual(data.transcript.map(turn => turn.content), [first, question, ...more]);
      return {response:Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key,saved[key] ?? '']))};
    }}};
    const draft = await respond(state, command, options);
    assert.equal(draft[0].text, renderPassport(saved));
    assert.deepEqual(state.fields, saved);
    assert.deepEqual(state.pending, []);
    assert.deepEqual(state.history.slice(-2), more.map(content => ({role:'user',content})));
    assert.equal(hasDoc(await respond(state, 'Подтвердить и скачать · 7', options)), false);
    assert.equal((await respond(state,'/draft',options))[0].text, draft[0].text);
    assert.equal((await respond(state,confirmKey(draft),options))[0].document.text, draft[0].text);
    assert.equal(reports,1);
  }
});

test('when both model calls fail, queued corrections remain visible and editable without inference', async () => {
  const first = 'Отчёт отдела';
  const last = 'Исправьте срок на пятницу.';
  const state = Object.assign(newState(), {fields:{title:first, timing:'Вторник'},firstInput:first,
    history:[{role:'user',content:first}],pending:[last]});
  const replies = await respond(state, '/retry', offline);
  assert.ok(allText(replies).includes(last));
  assert.deepEqual(state.pending,[last]);
  assert.equal(state.history.length,1);
  assert.equal(hasDoc(await respond(state,'/confirm',offline)),false);
  await respond(state,'Продолжить вручную',offline);
  await respond(state,'Сроки',offline);
  await respond(state,'Пятница',offline);
  const reviewed = await respond(state,'/draft',offline);
  assert.match(allText(reviewed), /Сроки\nПятница/);
  assert.ok(state.fields.context.includes(last));
  assert.equal((await respond(state,confirmKey(reviewed),offline))[0].document.text,renderPassport(state.fields));
});

test('a long interview is condensed in order and the final response uses the section schema', async () => {
  const history = Array.from({length: 10}, (_, i) => ({role:'user',content:i + 'А'.repeat(3400)}));
  const summaries = [];
  const fields = Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, '']));
  fields.title = 'Напоминания';
  const ai = {run: async (_, req) => {
    const {transcript} = JSON.parse(req.messages[1].content);
    if (!req.response_format) {
      const summary = transcript.map(t => t.content[0]).join('');
      summaries.push(summary);
      return {response: summary};
    }
    assert.deepEqual(transcript.map(t => t.content), summaries);
    return {response: fields};
  }};
  assert.equal(await composeReport(ai, {history,fields:{}}), renderPassport(fields));
  assert.equal(summaries.join(''), '0123456789');
});

test('early ready or a fifth answer does not finish an incomplete passport', async () => {
  const state = newState();
  const opts = {ai:{run:async () => {
    const result = response('context', 'Доставка', '', 'solution');
    result.response.ready = true;
    return result;
  }}};
  for (let n = 0; n < 6; n++) {
    const replies = await respond(state,'Доставка',opts);
    assert.doesNotMatch(allText(replies), /Паспорт готов|из 4/);
    assert.equal(state.reviewing,false);
  }
  assert.match(allText(await respond(state,'/progress',opts)), /уточнить/);
});

test('readiness requires all sections and an actual risk, which is shown at handoff', async () => {
  const state = newState();
  state.fields = Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, 'Описание']));
  state.fields.risks = 'Как организовать пилот?';
  const opts = {ai:{run:async () => response('context','Описание','Где проверить?', 'solution')}};
  assert.doesNotMatch(allText(await respond(state,'Описание',opts)), /Паспорт готов/);
  state.fields.risks = 'Возможный риск — Уведомление придёт после срока. Проверка — сверить даты.';
  const done = allText(await respond(state,'Описание',opts));
  assert.match(done,/Паспорт готов/);
  assert.match(done,/Уведомление придёт после срока/);
  assert.doesNotMatch(done,/Мини-паспорт инициативы/);
});

test('a reworded question switches to a missing field', async () => {
  const state = newState();
  const ask = question => ({ai:{run:async () => {
    const result = response('context','Доставка',question,'solution');
    result.response.questionTopic = 'users';
    return result;
  }}});
  await respond(state,'Доставка',ask('Кто вызывает курьера?'));
  const replies = await respond(state,'Разные сотрудники.',ask('Какие подразделения оформляют заказ на доставку?'));
  assert.doesNotMatch(allText(replies),/Паспорт готов/);
  assert.doesNotMatch(allText(replies),/Какие подразделения/);
});

test('verified monthly savings survive omission by the editor', async () => {
  const state=newState();
  const line='Расчёт изменения расходов: (40 − 32) × 500 ₽ = 4 000 ₽. Прогноз. Период: в месяц.';
  state.fields.metrics=line;
  state.estimate={base:40,target:32,rate:500,excluded:null,period:'в месяц'};
  const fields=Object.fromEntries(Object.keys(FIELD_LABELS).map(key=>[key,key==='metrics'?'40 поездок, цель 32.':'']));
  const text=await composeReport({run:async()=>({response:fields})},state);
  assert.ok(text.includes(line));
});

test('changing the initiative drops previous risks, savings and interview topics', async () => {
  const state = Object.assign(newState(), {
    fields:{title:'Распознавание договоров', budget:'200000 ₽', risks:'Возможный риск — Ошибка распознавания'},
    history:[{role:'assistant',content:'Кто проверяет скан?', questionTopic:'users'}],
    estimate:{base:40}, reviewing:true, readinessAnnounced:true
  });
  const title = 'Напоминания по датам реестра';
  const ai = {run:async () => {
    const result = response('title', title, 'Кто получает напоминание?', 'solution');
    Object.assign(result.response, {replacesInitiative:true, questionTopic:'users'});
    return result;
  }};
  const result = await respond(state, title, {ai});
  assert.equal(state.fields.title,title);
  assert.equal(state.fields.budget,undefined);
  assert.equal(state.fields.risks,undefined);
  assert.equal(state.estimate,null);
  assert.match(allText(result), /Кто получает напоминание/);
  assert.equal(state.readinessAnnounced,false);
});

test('manual completion shows the risk and hands off to review', async () => {
  const state = newState();
  state.fields = Object.fromEntries(Object.keys(FIELD_LABELS).filter(k=>k !== 'risks').map(k=>[k,'Описание']));
  await respond(state, '/edit');
  await respond(state, FIELD_LABELS.risks);
  assert.match(allText(await respond(state, 'Если дата устарела, юрист пропустит срок.')), /юрист пропустит срок.[\s\S]+Паспорт готов/);
});
