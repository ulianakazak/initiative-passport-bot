import {strToU8, zipSync} from 'fflate';

export const FIELD_LABELS = Object.freeze({
  title: 'Название инициативы',
  context: 'Контекст',
  problem: 'Проблема и цель',
  users: 'Пользователи и сценарий',
  scope: 'Результат и границы',
  timing: 'Сроки',
  metrics: 'Метрика и эффект',
  budget: 'Бюджет и ресурсы',
  roles: 'Роли и зависимости',
  evidence: 'Согласование и доказательства',
  risks: 'Риски и открытые вопросы'
});

const heading = 'Мини-паспорт инициативы';
const labels = new Set(Object.values(FIELD_LABELS));
const clean = text => String(text ?? '').replace(/\r\n?/g, '\n')
  .replace(/[^\u0009\u000A\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');

export function renderPassport(fields = {}) {
  const sections = Object.entries(FIELD_LABELS).map(([key, label]) => {
    const text = clean(fields[key]).trim();
    return label + '\n' + (text || 'Требует уточнения');
  });
  return [heading, ...sections].join('\n\n');
}

function xmlText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function paragraph(line, index) {
  const title = index === 0;
  const label = labels.has(line);
  const size = title ? 36 : 22;
  const space = line ? 15 : 0;
  const props = '<w:spacing w:after="'+space+'" w:line="'+(line ? 276 : 100)+'" w:lineRule="auto"/>';
  const font = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>';
  const emphasis = title || label ? '<w:b/>' : '';
  return '<w:p><w:pPr>'+(title || label ? '<w:keepNext/>' : '')+props+'</w:pPr><w:r><w:rPr>'+
    font+emphasis+'<w:sz w:val="'+size+'"/><w:lang w:val="ru-RU"/></w:rPr>'+
    '<w:t xml:space="preserve">'+xmlText(line)+'</w:t></w:r></w:p>';
}

// Generate from the reviewed snapshot. Inference and mutable session fields do not enter the file path.
export function buildDocx(snapshot) {
  const body = clean(snapshot).split('\n').map(paragraph).join('');
  const document = xml+'<w:document xmlns:w="'+word+'"><w:body>'+body+
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1080" w:right="1134" w:bottom="1080" w:left="1134"/></w:sectPr>'+
    '</w:body></w:document>';
  const types = xml+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
    '<Default Extension="xml" ContentType="application/xml"/>'+
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
  const relationships = xml+'<Relationships xmlns="'+rel+'"><Relationship Id="rId1" Type="'+office+
    '/officeDocument" Target="word/document.xml"/></Relationships>';
  return zipSync({'[Content_Types].xml': strToU8(types), '_rels/.rels': strToU8(relationships),
    'word/document.xml': strToU8(document)}, {level: 1});
}
