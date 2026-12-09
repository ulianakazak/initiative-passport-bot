// Store text and document sources, never binary attachments, in bounded KV values.
// A single transaction commits the dialog, all outgoing replies, and their cursor.
const PART_BYTES = 48 * 1024;
const partKey = index => 'packet:' + index;
function keys(start, end) {
  return Array.from({length: end - start}, (_, i) => partKey(i + start));
}
function header({lastId, expires, parts, next, retryAt}) {
  return {version: 2, lastId, expires, parts, next, retryAt};
}
export class TelegramStore {
  constructor(db) { this.db = db; }
  clear() { return this.db.deleteAll(); }
  async read() {
    const meta = await this.db.get('session');
    if (!meta || meta.expires <= Date.now()) return meta;
    if (meta.version !== 2) {
      const record = {...meta, replies: (await this.db.get('pending')) || [], next: 0, retryAt: 0};
      await this.save(record);
      return record;
    }
    const decoder = new TextDecoder();
    let json = '';
    for (let start = 0; start < meta.parts; start += 64) {
      const group = keys(start, Math.min(start + 64, meta.parts));
      const values = await this.db.get(group);
      for (const key of group) {
        if (!values.has(key)) throw new Error('Не удалось прочитать черновик.');
        json += decoder.decode(values.get(key), {stream: true});
      }
    }
    return {...meta, ...JSON.parse(json + decoder.decode())};
  }
  async save(record) {
    const body = new TextEncoder().encode(JSON.stringify({dialog: record.dialog, replies: record.replies}));
    record.parts = Math.ceil(body.length / PART_BYTES);
    await this.db.transaction(async txn => {
      const previous = await txn.get('session');
      for (let i = 0; i < record.parts; i++) {
        await txn.put(partKey(i), body.slice(i * PART_BYTES, (i + 1) * PART_BYTES));
      }
      for (let i = record.parts; i < (previous?.parts || 0); i += 64) {
        await txn.delete(keys(i, Math.min(i + 64, previous.parts)));
      }
      if (previous && previous.version !== 2) await txn.delete('pending');
      await txn.put('session', header(record));
      await txn.setAlarm(record.expires);
    });
  }
  checkpoint(record) { return this.db.put('session', header(record)); }
}
