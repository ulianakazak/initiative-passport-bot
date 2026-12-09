import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { analyze, MODEL } from './analyst.mjs';

const answer = (parts = {}) => ({
  branch: 'idea', updates: [], risk: { action: 'keep', issue: '', check: '', ask: '' },
  calculation: { action: 'keep', operands: [], period: '' }, question: 'Кто выполняет эту работу?', ready: false,
  ...parts,
});
const stub = response => ({ run: async () => ({ response }) });
const operand = (role, token, quote) => ({ role, token, quote });
const update = (operands, period = '') => ({ action: 'update', operands, period });

test('an accumulated list of hypotheses never blocks a factual follow-up', async () => {
  const fact = 'Работают с фильтрами из задания.';
  const old = 'Возможный риск — ' + 'Старая гипотеза. '.repeat(22);
  const state = {branch:'solution', fields:{risks:[fact, old+'А', old+'Б', old+'В'].join('\n')}};
  const input = 'После отбора данных часто недостаточно.';
  const risk = {action:'add', issue:'Результата выборки может не хватить.', check:'Разобрать пример.', ask:'аналитик'};
  const result = await analyze({ai:stub(answer({updates:[{field:'problem',quotes:[input]}],risk})),state,input});
  assert.equal(result.fields.problem,input);
  assert.ok(result.fields.risks.startsWith(fact));
  assert.ok(result.fields.risks.includes(risk.issue));
  assert.ok(result.fields.risks.length <= 1200);
});

// Exercising both the real binding's result envelopes and a strictly grounded multi-turn correction.
test('asks for structured output and distinguishes text from interview instructions', async () => {
  const input = 'Хочу сократить ручной ввод';
  const ai = { async run(model, payload) {
    assert.equal(model, MODEL);
    assert.equal(payload.response_format.type, 'json_object');
    assert.equal(payload.messages[0].role, 'system');
    assert.equal(JSON.parse(payload.messages[1].content).input, input);
    return { choices: [{ message: { content: JSON.stringify(answer({ updates: [{ field: 'title', quotes: ['сократить ручной ввод'] }] })) } }] };
  } };
  const result = await analyze({ ai, input });
  assert.equal(result.fields.title, 'сократить ручной ввод');
  assert.match(result.fields.risks, /будущим пользователем/);
  assert.equal(result.branch, 'idea');
});

test('corrects project scope and preserves remaining facts in the same field', async () => {
  const state = { fields: { scope: 'Пилот в офисе и на площадке. Проверяет дежурный.' }, branch: 'solution' };
  const response = answer({ branch: 'passport', updates: [{ field: 'scope', quotes: ['Только офис.', 'Проверяет дежурный.'] }] });
  const result = await analyze({ ai: stub(response), state, input: 'Исправь. Только офис.' });
  assert.equal(result.fields.scope, 'Только офис.\nПроверяет дежурный.');
  assert.equal(result.branch, 'solution');
});

test('keeps hypothetical checks separate from user facts', async () => {
  const state = { fields: { risks: 'Скан иногда плохо читается.' } };
  const response = answer({ risk: { action: 'add', issue: 'Нечитаемый реквизит может исказить карточку.', check: 'Сверить спорные поля с оригиналом.', ask: 'оператор' } });
  let result = await analyze({ ai: stub(response), state, input: 'Скан иногда плохо читается.' });
  assert.equal(result.note, response.risk.issue);
  assert.match(result.fields.risks, /^Скан иногда плохо читается\.\nВозможный риск/);
  result = await analyze({ ai: stub(answer({ risk: { action: 'resolve', issue: '', check: '', ask: '' } })), state: { fields: result.fields }, input: 'Проверку с оператором провели.' });
  assert.equal(result.fields.risks, 'Скан иногда плохо читается.');
});

test('refuses fabricated access, cost, computed data supplied by the model, and invalid types', async () => {
  for (const response of [answer({ updates: [{ field: 'evidence', quotes: ['Доступ подтверждён'] }] }),
    answer({ question: 'Сэкономим 20 процентов?' }), answer({ ready: 'true' }), answer({ updates: [{ field: '__proto__', quotes: [] }] }),
    answer({ calculation: update([operand('base', '50', 'всего 500')]) })]) {
    await assert.rejects(() => analyze({ ai: stub(response), input: 'Доступ ещё уточним, всего 500.' }));
  }
  await assert.rejects(() => analyze({ ai: { run: async () => { throw new Error('inference failed'); } }, input: 'да' }), /inference failed/);
});

test('recalculates after scope and goal change, including excluded units', async () => {
  const input = 'Сейчас 40 поездок за месяц. Цель 30 поездок. Одна поездка стоит 500 рублей.';
  const first = await analyze({ ai: stub(answer({ calculation: update([
    operand('base', '40', 'Сейчас 40 поездок'), operand('target', '30', 'Цель 30 поездок'), operand('rate', '500', 'стоит 500 рублей'),
  ], 'за месяц') })), input });
  assert.match(first.fields.metrics.replace(/\s/gu, ''), /\(40−30\)×500₽=5000₽/);
  const corrected = await analyze({ ai: stub(answer({ calculation: update([
    operand('base', '50', 'Всего 50'), operand('excluded', '10', '10 чужие'), operand('target', '32', 'цель офиса — 32'),
  ]) })), state: { estimate: first.estimate, fields: first.fields }, input: 'Всего 50, из них 10 чужие. Новая цель офиса — 32.' });
  const summary = corrected.fields.metrics.replace(/\s/gu, '');
  assert.match(summary, /50−10=40/);
  assert.match(summary, /\(40−32\)×500₽=4000₽/);
  assert.doesNotMatch(summary, /5000₽|30\)/);
  assert.equal(corrected.estimate.period, 'за месяц');
});

test('removes withdrawn calculation and never equates missing amounts with zero', async () => {
  const initial = { base: 20, excluded: null, target: 10, rate: 100, period: 'за неделю' };
  const state = { estimate: initial, fields: { metrics: 'Замер оператора.\nРасчёт изменения расходов: (20 − 10) × 100 ₽ = 1000 ₽.' } };
  const cleared = await analyze({ ai: stub(answer({ calculation: { action: 'clear', operands: [], period: '' } })), state, input: 'Ставка и сопоставимость под вопросом.' });
  assert.equal(cleared.estimate, null);
  assert.equal(cleared.fields.metrics, 'Замер оператора.');
  const partial = await analyze({ ai: stub(answer({ calculation: update([operand('target', '0', 'цель 0')]) })), input: 'Хотим убрать расходы, цель 0.' });
  assert.equal(partial.estimate.target, 0);
  assert.equal(partial.estimate.rate, null);
  assert.doesNotMatch(partial.fields.metrics, /=/);
});

test('changing pilot scope retains the OCR and the operator while adding a different reviewer', async () => {
  const state = { branch: 'solution', fields: { context: 'В делопроизводстве уже распознают часть входящих сканов.', users: 'Оператор сверяет номер договора с оригиналом и исправляет ошибки.' } };
  const input = 'Исправь границы пилота: на первом этапе берём только счета. Юридически значимые реквизиты до регистрации проверяет бухгалтер.';
  const response = answer({ branch: 'solution', updates: [
    { field: 'scope', quotes: ['на первом этапе берём только счета'] },
    { field: 'context', quotes: ['на первом этапе берём только счета'] },
    { field: 'users', quotes: ['Юридически значимые реквизиты до регистрации проверяет бухгалтер.'] },
  ] });
  const result = await analyze({ ai: stub(response), state, input });
  assert.match(result.fields.context, /уже распознают часть/);
  assert.match(result.fields.users, /Оператор сверяет/);
  assert.match(result.fields.users, /проверяет бухгалтер/);
  assert.match(result.fields.scope, /только счета/);
});

test('accepts an unknown error frequency without requesting another percentage', async () => {
  const idea = 'Часть сканов наша система уже распознаёт, но бухгалтер всё равно вручную переносит реквизиты в карточку.';
  const input = 'На плохих сканах иногда неверно читается номер договора. Как часто это бывает, пока не знаю.';
  const state = {branch:'solution', fields:{context:idea}, lastQuestion:'Какой процент сканов сейчас распознаётся правильно?'};
  const result = await analyze({state, input, ai:stub(answer({question:'Какой процент сканов требует проверки?'}))});
  assert.match(result.fields.metrics, /пока не знаю/);
  assert.doesNotMatch(result.question, /процент/);
  assert.doesNotMatch(result.note, /Возможный риск/);
});

test('opens a solution interview with a process question and keeps the risk in the passport', async () => {
  const input = 'Часть сканов наша система уже распознаёт, но бухгалтер всё равно вручную переносит реквизиты в карточку.';
  const risk = {action:'add', issue:'Ошибка распознавания может попасть в карточку.', check:'Сверить со сканом.', ask:'бухгалтер'};
  const result = await analyze({input, ai:stub(answer({branch:'solution', risk, question:'Какой процент сканов правильно распознан?'}))});
  assert.equal(result.note, '');
  assert.match(result.question, /бухгалтеру.*вручную/);
  assert.match(result.fields.risks, /Сверить со сканом/);
});
