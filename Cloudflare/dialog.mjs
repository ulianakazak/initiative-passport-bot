import {composeReport, composeReportFields} from './report.mjs';
import {analyze} from './analyst.mjs';
import {FIELD_LABELS, renderPassport} from './passport.mjs';

const FIELD_KEYS = Object.keys(FIELD_LABELS);
const DRAFT = 'Показать черновик';
const EDIT = 'Изменить поле';
const MANUAL = 'Продолжить вручную';
const RETRY = 'Повторить разбор';
const CONFIRM = 'Подтвердить и скачать';
const REPORT_FORMAT = 'sections-v2';
const CONTINUE = 'Продолжить уточнения';
const MAX_MESSAGE = 4096;
const MAX_PENDING = 4;
const READY = 'Паспорт готов к проверке. Откройте черновик перед передачей в ИТ.';
const questions = {
  title: 'Как бы вы коротко назвали эту инициативу?',
  context: 'Как сейчас устроена эта работа?',
  problem: 'Какую проблему вы хотите решить?',
  users: 'Кто будет этим пользоваться и в какой ситуации?',
  scope: 'Что должно измениться на первом этапе?',
  timing: 'К какому сроку нужен результат?',
  metrics: 'По какому показателю вы поймёте, что стало лучше?',
  budget: 'Что известно о расходах или доступных ресурсах?',
  roles: 'Кто поможет внедрить изменение?',
  evidence: 'На какой пример, документ или согласование можно опереться?',
  risks: 'Что может помешать получить ожидаемый результат?'
};

function isUnknown(value) {
  return !value?.trim() || /^(?:(?:пока )?(?:не знаю|не знаем|неизвестно|нет данных|не определено)|требует уточнения|нужно уточнить)[.!]?$/iu.test(value.trim());
}

function missingFields(fields) {
  return FIELD_KEYS.filter(key => key === 'risks'
    ? !riskDescription(fields)
    : isUnknown(fields[key]));
}

function riskDescription(fields) {
  const prefix = 'Возможный риск — ';
  for (const line of (fields.risks || '').split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const issue = line.slice(prefix.length).split(' Проверка — ')[0].trim();
    if (!isUnknown(issue) && !issue.includes('?')) return prefix + issue;
  }
  return '';
}
const format = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 2});

export function newState() {
  return {
    version: 2, fields: {}, branch: null, estimate: null, history: [], pending: [], firstInput: '',
    lastQuestion: '', reviewing: false, revision: 0, preview: null, mode: 'chat',
    selectedField: null, closed: false,
  };
}

function reset(state) {
  const revision = (state.revision || 0) + 1;
  for (const key of Object.keys(state)) delete state[key];
  Object.assign(state, newState(), {revision});
}

function labeled(rows) {
  return rows.filter(([, value]) => value != null && value !== '')
    .map(([label, value]) => label + ' — ' + value).join('\n');
}

function legacyNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function migrate(state) {
  if (state.version === 2) {
    // A button from the prose-only report must never confirm a regenerated draft.
    if (state.report && state.report.format !== REPORT_FORMAT) {
      state.report = null;
      state.preview = null;
      state.revision++;
    }
    return;
  }
  const old = state.data || {};
  const closed = state.closed === true;
  reset(state);
  state.closed = closed;
  const fields = {
    title: old.idea, context: old.problem,
    problem: labeled([['Текущая проблема', old.problem], ['Цель', old.goal]]),
    users: old.users, scope: old.result,
    roles: labeled([['Принимает решение', old.owner], ['Внедрение и обучение', old.lead]]),
    evidence: labeled([['Основание оценки', old.evidence], ['Следующий шаг', old.next], ['Принимает решение', old.owner]]),
    risks: old.limits,
    metrics: labeled([['Показатель', old.metric], ['Период', old.period], ['Исходное значение', old.base],
      ['Цель', old.target], ['Тип эффекта', old.kind], ['Цена единицы, ₽', old.rate]]),
    budget: labeled([['ФОТ команды, от (₽)', old.staffMin], ['ФОТ команды, до (₽)', old.staffMax],
      ['Лицензии, от (₽)', old.licMin], ['Лицензии, до (₽)', old.licMax],
      ['Подрядчики, от (₽)', old.extMin], ['Подрядчики, до (₽)', old.extMax],
      ['Основание оценки', old.costNote]]),
  };
  if (old.kind === 'Снижение расходов' && old.period && old.metric) {
    const base = legacyNumber(old.base), target = legacyNumber(old.target), rate = legacyNumber(old.rate);
    if (base !== null && target !== null && rate !== null) {
      state.estimate = {base, excluded: null, target, rate, period: old.period};
      fields.metrics += '\nРасчёт изменения расходов: (' + format.format(base) + ' − ' +
        format.format(target) + ') × ' + format.format(rate) + ' = ' + format.format((base - target) * rate) +
        ' ₽ за период «' + old.period + '», до затрат на внедрение.';
    }
  }
  state.fields = Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
}

// Telegram counts up to 4096 UTF-16 code units. Keep paragraphs intact where possible.
// No trimming at a split: the concatenated preview still matches the document.
function textParts(value) {
  let remaining = value;
  const replies = [];
  while (remaining.length > 3600) {
    let end = remaining.lastIndexOf('\n', 3599) + 1;
    if (end < 1200) {
      end = 3600;
      const previous = remaining.charCodeAt(end - 1);
      if (previous >= 0xd800 && previous <= 0xdbff) end--;
    }
    replies.push({text: remaining.slice(0, end)});
    remaining = remaining.slice(end);
  }
  if (remaining) replies.push({text: remaining});
  return replies;
}

function textWithKeys(value, keys) {
  const replies = textParts(value);
  replies[replies.length - 1].keys = keys;
  return replies;
}

function remember(state, role, content) {
  if (!content) return;
  state.history.push({role, content});

}

const helpText = 'Опишите идею, пришлите черновик или текст паспорта. Можно ответить «пока не знаю». ' +
  'Команда /draft показывает паспорт на любом этапе. Для правки напишите, что поменять, ' +
  'или выберите поле через /edit. /retry повторяет разбор после сбоя, /stop завершает сессию.';

function welcome(location) {
  const storage = location === 'local'
    ? 'Во время локального запуска черновик хранится в памяти приложения до часа бездействия.'
    : 'В облачной версии черновик хранится в Cloudflare до часа бездействия.';
  return {text: 'Соберём паспорт одной инициативы для разговора с ИТ. Опишите идею своими словами. Я помогу описать инициативу и отмечу, что может помешать её реализации. Открыть черновик раньше можно командой /draft. ' +
    'Используйте вымышленные или обезличенные данные. При доступном ИИ сообщения разбирает модель в Cloudflare. ' +
    storage + ' История переписки остаётся в Telegram. /help — команды.'};
}

const fieldRows = FIELD_KEYS.map((key, index) => [String(index + 1) + '. ' + FIELD_LABELS[key]]);

function chooseField(state) {
  state.mode = 'select';
  state.selectedField = null;
  // An old preview's button must not silently finish an in-progress edit.
  state.preview = null;
  return {text: 'Какое поле заполнить или исправить? Нажмите название или пришлите номер. ' +
    'Можно также написать «Сроки: …» одним сообщением.',
    keys: [...fieldRows, [DRAFT]]};
}

function normalize(text) {
  return text.toLocaleLowerCase('ru').replace(/ё/g, 'е').trim();
}

function findField(name) {
  const clean = normalize(name).replace(/^поле\s+/u, '').replace(/[.)]$/u, '').trim();
  if (/^\d{1,2}$/u.test(clean)) return FIELD_KEYS[Number(clean) - 1];
  const label = clean.replace(/^\d{1,2}[.)]\s*/u, '');
  return FIELD_KEYS.find(key => normalize(FIELD_LABELS[key]) === label);
}

function showPreview(state) {
  state.mode = 'chat';
  state.selectedField = null;
  const fields = {...state.fields};
  // Keep the initiator's exact first message visible when the model did not process it.
  if (!Object.keys(fields).length && state.firstInput) {
    const status = state.pending.length ? ' (без разбора)' : '';
    fields.context = 'Исходное сообщение инициатора' + status + '\n' + state.firstInput;
  }
  const text = renderPassport(fields);
  if (state.pending.length) {
    state.preview = null;
    const unprocessed = state.pending.slice(!Object.keys(state.fields).length && state.pending[0] === state.firstInput ? 1 : 0);
    const notes = unprocessed.length ? textParts('Дополнения, ожидающие разбора\n' + unprocessed.join('\n\n')) : [];
    return [...textParts(text), ...notes, {text: 'Выше сохранённые сведения. Есть сообщения, которые ИИ ещё не обработал. Чтобы учесть их, можно снова собрать черновик по переписке или внести правку вручную.',
      keys: [[DRAFT], [MANUAL], [RETRY]]}];
  }
  if (!Object.keys(fields).length) {
    state.preview = null;
    return [...textParts(text), {text: 'Это пока пустой шаблон. Пришлите описание инициативы или заполните поле вручную.', keys: [[EDIT]]}];
  }
  state.reviewing = true;
  state.preview = {revision: state.revision, text};
  return [...textParts(text), {text: 'Проверьте черновик. Можно написать правку своими словами, выбрать поле или подтвердить эту версию для выгрузки в Word.',
    keys: [[CONFIRM + ' · ' + state.revision], [EDIT], ...(missingFields(fields).length ? [[CONTINUE]] : [])]}];
}

async function draftFromConversation(state, ai) {
  if (!state.pending.length || !ai) return showPreview(state);
  // Older sessions can have a populated passport but no transcript.
  const history = state.history.slice();
  if (!history.length && Object.keys(state.fields).length) {
    history.push({role: 'previous_draft', content: renderPassport(state.fields)});
  }
  for (const content of state.pending) history.push({role: 'user', content});
  let fields;
  try {
    // Pending corrections can invalidate even a previously verified calculation.
    fields = await composeReportFields(ai, {history, fields: {}});
  } catch {
    return showPreview(state);
  }
  state.history = history;
  state.revision += state.pending.length;
  state.pending = [];
  state.fields = fields;
  state.estimate = null;
  state.manualOnly = false;
  state.lastQuestion = '';
  state.report = {revision: state.revision, format: REPORT_FORMAT, text: renderPassport(fields)};
  return showPreview(state);
}

function saveManual(state, key, value) {
  const explicitRisk = key === 'risks' && /может|могут|если|пропуст|задерж|ошиб|потер|сорв/iu.test(value) && !value.includes('?') &&
    !/^(?:возможный риск|нет|рисков нет|нет рисков|отсутствуют|ограничение)/iu.test(value);
  state.fields[key] = explicitRisk ? 'Возможный риск — ' + value : value;
  if (key === 'metrics') state.estimate = null;
  remember(state, 'user', FIELD_LABELS[key] + ': ' + value);
  state.revision++;
  state.preview = null;
  state.mode = 'chat';
  state.selectedField = null;
  state.reviewing = true;
  const complete = !missingFields(state.fields).length;
  if (complete && !state.readinessAnnounced) {
    state.readinessAnnounced = true;
    return textWithKeys(riskDescription(state.fields) + '\n\n' + READY, [[DRAFT], [EDIT]]);
  }
  if (!complete) state.readinessAnnounced = false;
  return textWithKeys('Обновила раздел «' + FIELD_LABELS[key] + '». Можно открыть черновик.', [[DRAFT], [EDIT]]);
}

function useManualMode(state) {
  state.manualOnly = true;
  const pending = state.pending.splice(0);
  for (const message of pending) remember(state, 'user', message);
  if (pending.length) {
    const notes = 'Исходные сообщения инициатора (без разбора)\n' + pending.join('\n\n');
    state.fields.context = [state.fields.context, notes].filter(Boolean).join('\n\n');
  }
  state.revision++;
  return [{text: 'Перехожу к ручному заполнению. ' +
    (pending.length ? 'Исходные сообщения сохранены в сессии. Если в них была правка, выберите поле и введите его новое содержание.' : 'Выберите поле и введите его содержание.')},
    chooseField(state)];
}

function isDraftRequest(text) {
  if (text === '/draft' || text === normalize(DRAFT) || /^(?:мой )?(?:черновик|отчет)[.!?]?$/u.test(text)) return true;
  // Avoid swallowing descriptions such as “Вот черновик: …” and substantive corrections.
  if (text.length > 170 || /[:\n]/u.test(text)) return false;
  return /^(?:(?:а |уже |пожалуйста[, ]*|(?:а )?мож(?:но|ешь|ете) (?:мне )?)\s*)*(?:покаж(?:и|ите|ешь|ете)|показать|посмотреть|выведи|вывести|пришли|пришлите|прислать|собери|соберешь|собрать|сформируй|сформируйте|подготовь|подготовьте|давай посмотрим|хочу (?:посмотреть|увидеть)|могу (?:получить|посмотреть))[^.!?]{0,65}(?:черновик|паспорт|отчет(?=\s*(?:$|[.!?,;—–])|\s+и\s+))/u.test(text) ||
    /^(?:можно|давай|хочу) (?:уже )?(?:черновик|паспорт|отчет)\s*[?!.]*$/u.test(text) ||
    /^(?:а )?(?:черновик|паспорт|отчет) (?:можно|готов)\s*[?!.]*$/u.test(text) ||
    /^покаж(?:и|ите),? что получилось[.!?]?$/u.test(text);
}

// A draft request can accompany an answer (“Уточню у мастера. И покажи черновик”).
// Preserve the factual part verbatim for extraction before opening its preview.
function draftIntent(input) {
  const clauses = input.split(/(?<=[.!?;])\s+|\n+|(?:,\s+|\s+и\s+)(?=(?:и\s+|а\s+)?(?:покаж|можешь|можно|собери|пришли|давай))/iu);
  const kept = [];
  let requested = false;
  for (const clause of clauses) {
    const text = normalize(clause).replace(/^и\s+/u, '');
    if (!isDraftRequest(text)) {
      kept.push(clause);
      continue;
    }
    requested = true;
    // “Покажи черновик, но сначала исправь срок …” contains an actual edit.
    // Keep trailing data, except explicit politeness or the reason for viewing.
    const tail = clause.match(/(?:черновик|паспорт|отч[её]т)\s*(?:[,;—–]\s*|\s+и\s+)(.+)$/iu)?.[1];
    if (tail && !/^(?:пожалуйста[.!?]?|чтобы (?:я |мы )?(?:показ|обсуд|переда|прочита|посмотр)|если можно[.!?]?$)/iu.test(tail)) {
      kept.push(tail);
    }
  }
  return requested ? kept.join('\n').trim() : null;
}

function priorQuestions(state) {
  return state.history.slice(state.initiativeStart ?? 0).filter(turn => turn.role === 'assistant' && (turn.interviewQuestion || turn.content.includes('?')));
}

function similarQuestion(a, b) {
  const tokens = value => new Set(normalize(value).match(/[а-яa-z0-9]+/gu) || []);
  const first = tokens(a), second = tokens(b);
  const overlap = [...first].filter(word => second.has(word)).length;
  return overlap / Math.max(first.size, second.size, 1) >= 0.75;
}

async function processPending(state, ai, draftOnFailure = false, requestedDraft = false) {
  let latest;
  try {
    // Apply each message exactly once and keep the unprocessed tail for /retry.
    while (state.pending.length) {
      const input = state.pending[0];
      latest = await analyze({state, input, ai});
      if (latest.replacesInitiative) {
        state.fields = {};
        state.readinessAnnounced = false;
        state.initiativeStart = state.history.length;
        state.reviewing = false;
      }
      Object.assign(state.fields, latest.fields);
      state.manualOnly = false;
      state.branch = latest.branch;
      state.estimate = latest.estimate ?? null;
      remember(state, 'user', input);
      state.pending.shift();
      state.revision++;
    }
  } catch {
    if (draftOnFailure) return draftFromConversation(state, ai);
    return [{text: 'ИИ сейчас не смог разобрать сообщение. Текст сохранён в этой сессии. ' +
      'Нажмите «Показать черновик», чтобы собрать паспорт по всей переписке, включая последнее сообщение.',
      keys: [[DRAFT], [RETRY], [MANUAL]]}];
  }
  if (requestedDraft) return showPreview(state);
  const missing = missingFields(state.fields);
  if (!missing.length && !state.readinessAnnounced) {
    state.readinessAnnounced = true;
    state.reviewing = true;
    state.lastQuestion = '';
    return textWithKeys(riskDescription(state.fields) + '\n\n' + READY, [[DRAFT], [EDIT]]);
  }
  if (missing.length) state.readinessAnnounced = false;
  if (state.reviewing) {
    return textWithKeys('Записала уточнение. Можно открыть обновлённый черновик.', [[DRAFT], [EDIT]]);
  }
  const asked = priorQuestions(state);
  const repeated = (topic, question) => asked.some(turn =>
    (topic && topic === turn.questionTopic) || similarQuestion(turn.content.split('\n').at(-1), question));
  let {question, questionTopic} = latest;
  if (!question || repeated(questionTopic, question) || (questionTopic && !missing.includes(questionTopic))) {
    questionTopic = missing.find(key => !repeated(key, questions[key]));
    question = questions[questionTopic];
  }
  if (!question) {
    return textWithKeys('Пока остаётся уточнить: ' + missing.map(key => FIELD_LABELS[key]).join(', ') +
      '. Можно добавить детали позже или посмотреть черновик сейчас.', [[DRAFT], [EDIT]]);
  }
  state.lastQuestion = question;
  state.history.push({role: 'assistant', content: question, interviewQuestion: true, questionTopic});
  return textWithKeys([latest.note, question].filter(Boolean).join('\n\n'), [[DRAFT], [EDIT]]);
}

async function respondInterview(state, raw, {ai, location = 'cloud'} = {}) {
  migrate(state);
  let input = typeof raw === 'string' ? raw.trim() : '';
  const token = normalize(input);
  if (token === '/start') {
    reset(state);
    return [welcome(location)];
  }
  if (token === '/stop' || token === 'завершить') {
    reset(state);
    state.closed = true;
    return [{text: 'Сессия завершена. Отправьте /start для новой инициативы. Сообщения и скачанные файлы остаются у вас в Telegram.'}];
  }
  if (state.closed) return [{text: 'Откройте новую сессию командой /start.'}];
  if (token === '/help' || token === 'помощь') return [{text: helpText}];
  if (!input || input.length > MAX_MESSAGE) return [{text: 'Пришлите текст длиной от 1 до 4096 знаков.'}];
  if (/^(?:\/progress|сколько (?:еще |осталось )?вопросов(?: осталось)?|долго еще(?: обсуждать)?)[?.! ]*$/u.test(token)) {
    const missing = missingFields(state.fields);
    const message = missing.length ? 'Пока остаётся уточнить: ' + missing.map(key => FIELD_LABELS[key]).join(', ') + '. Черновик уже можно открыть.' : READY;
    return textWithKeys(message, [[DRAFT]]);
  }
  if (token === normalize(CONTINUE)) {
    if (state.pending.length) return processPending(state, ai, true);
    const missing = missingFields(state.fields);
    if (!missing.length) return textWithKeys(READY, [[DRAFT], [EDIT]]);
    state.reviewing = false;
    state.mode = 'chat';
    state.selectedField = null;
    const asked = priorQuestions(state);
    const topic = missing.find(key => !asked.some(turn => turn.questionTopic === key));
    if (!topic) return textWithKeys('Можно дополнить любой открытый раздел через «Изменить поле».', [[EDIT], [DRAFT]]);
    state.lastQuestion = questions[topic];
    state.history.push({role:'assistant', content:state.lastQuestion, questionTopic:topic, interviewQuestion:true});
    return textWithKeys(state.lastQuestion, [[DRAFT], [EDIT]]);
  }
  const remaining = draftIntent(input);
  if (remaining === '') return draftFromConversation(state, ai);
  if (remaining !== null) {
    input = remaining;
  }

  const confirmation = /^(?:подтвердить и скачать|\/confirm)(?:\s*·\s*(\d+))?$/u.exec(token);
  if (confirmation) {
    if (!state.preview || state.pending.length || state.preview.revision !== state.revision ||
        (confirmation[1] && Number(confirmation[1]) !== state.revision)) {
      return [{text: 'Сначала откройте текущую версию черновика и подтвердите её после проверки.', keys: [[DRAFT]]}];
    }
    const text = state.preview.text;
    state.preview = null;
    return [{document: {text, filename: 'Мини-паспорт инициативы.docx'}},
      {text: 'Перечитайте паспорт перед передачей в ИТ. Всё ли понятно и соответствует вашей идее? Если хотите что-то изменить, напишите правку здесь, и я подготовлю обновлённый файл.',
        keys: [[DRAFT], [EDIT]]}];
  }
  if (token === '/retry' || token === normalize(RETRY)) {
    if (!state.pending.length) return [{text: 'Все сообщения уже обработаны. Можно открыть текущий черновик.', keys: [[DRAFT]]}];
    return processPending(state, ai, true);
  }
  if (token === normalize(MANUAL)) return useManualMode(state);
  if (token === '/edit' || token === normalize(EDIT) || token === 'исправить раздел') {
    return state.pending.length ? useManualMode(state) : [chooseField(state)];
  }
  if (token.startsWith('/')) return [{text: helpText}];

  // During a selected-field edit treat the complete message as that field's value.
  if (state.mode === 'value' && state.selectedField) return saveManual(state, state.selectedField, input);
  const colon = input.indexOf(':');
  const fieldKey = colon > 0 ? findField(input.slice(0, colon)) : undefined;
  if ((state.mode === 'select' || state.reviewing) && fieldKey && input.slice(colon + 1).trim() && !input.includes('\n')) {
    if (state.pending.length) useManualMode(state);
    return saveManual(state, fieldKey, input.slice(colon + 1).trim());
  }
  if (state.mode === 'select') {
    const key = findField(input);
    if (!key) return [chooseField(state)];
    state.mode = 'value';
    state.selectedField = key;
    return textWithKeys('Поле «' + FIELD_LABELS[key] + '». ' +
      (state.fields[key] ? 'Сейчас указано:\n' + state.fields[key] + '\n\n' : '') +
      'Пришлите новое содержание. Если сведений пока нет, напишите «требует уточнения».', [[DRAFT]]);
  }
  if (state.pending.length >= MAX_PENDING) {
    return [{text: 'В очереди уже четыре сообщения. Это сообщение не принято. Повторите разбор или перенесите сведения в паспорт вручную, затем пришлите его ещё раз.',
      keys: [[RETRY], [MANUAL]]}];
  }
  state.preview = null;
  if (!state.firstInput && !Object.keys(state.fields).length) state.firstInput = input;
  state.pending.push(input);
  return processPending(state, ai, remaining !== null, remaining !== null);
}

export async function respond(state, raw, options = {}) {
  const replies = await respondInterview(state, raw, options);
  // Only a preview has both a snapshot and the confirmation keyboard.
  if (!state.preview || !replies.at(-1)?.keys?.flat().some(key => key.startsWith(CONFIRM))) return replies;
  if (!options.ai || state.manualOnly || !state.history.length) return replies;
  const version = state.preview.revision;
  const template = state.preview.text;
  const start = replies.length - 1 - textParts(template).length;
  try {
    if (state.report?.revision !== version) {
      const text = await (options.compose || composeReport)(options.ai,state);
      state.report = {revision:version, format:REPORT_FORMAT, text};
    }
    state.preview.text = state.report.text;
    return [...replies.slice(0,start), ...textParts(state.report.text), replies.at(-1)];
  } catch {
    state.preview = null;
    return [{text:'Не удалось собрать связный паспорт. Диалог сохранён. Можно повторить сборку или перейти к ручному заполнению.', keys:[[DRAFT], [MANUAL]]}];
  }
}
