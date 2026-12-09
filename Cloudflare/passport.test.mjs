import test from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync, strFromU8} from 'fflate';
import {buildDocx, FIELD_LABELS, renderPassport} from './passport.mjs';

test('editable Word contains the same eleven sections and text that the initiator reviewed', () => {
  const fields = {title: 'Офис & подрядчик <пилот>', metrics: 'Цель — 32\nЭкономия — 4 000 ₽'};
  const shown = renderPassport(fields);
  fields.metrics = 'Позднейшая правка';
  const zip = unzipSync(buildDocx(shown));
  assert.ok(zip['[Content_Types].xml']);
  assert.ok(zip['_rels/.rels']);
  const xml = strFromU8(zip['word/document.xml']);
  const lines = [...xml.matchAll(/<w:t xml:space="preserve">(.*?)<\/w:t>/gs)]
    .map(match => match[1].replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&'));
  assert.equal(lines.join('\n'), shown);
  assert.equal(Object.keys(FIELD_LABELS).length, 11);
  for (const label of Object.values(FIELD_LABELS)) assert.ok(lines.includes(label));
  assert.equal(lines.filter(line => line === 'Требует уточнения').length, 9);
});
