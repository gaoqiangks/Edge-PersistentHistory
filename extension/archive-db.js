import {hex} from './records.js';

// The extension origin owns this database. It is separate from Edge's own history
// and from the short-lived write queue. Only a committed batch can be acknowledged.
let opening;
function openDatabase() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const req = indexedDB.open('history-archive', 1);
    req.onupgradeneeded = () => {
      const visits = req.result.createObjectStore('visits', {keyPath:'seq'});
      visits.createIndex('id','id',{unique:true});
      visits.createIndex('date',['reverseTime','id'],{unique:true});
      req.result.createObjectStore('meta');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      db.onclose = () => { opening = undefined; };
      resolve(db);
    };
    req.onerror = () => { opening = undefined; reject(req.error); };
  });
  return opening;
}
async function transaction(names, mode, work) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    const result = work(tx);
    tx.oncomplete = () => resolve(result?.());
    tx.onabort = () => reject(tx.error || new Error('写入本机归档失败，请检查磁盘空间。'));
  });
}

export const getMeta = key => transaction('meta','readonly', tx => {
  const req = tx.objectStore('meta').get(key);
  return () => req.result;
});
export const setMeta = (key, value) => transaction('meta','readwrite', tx => {
  const meta = tx.objectStore('meta');
  if (value == null) meta.delete(key);
  else meta.put(value, key);
});
const empty = () => ({count:0, revision:0, devices:[], lastWrite:0});
export const stats = async () => (await getMeta('stats')) || empty();

async function normalize(row) {
  const time = Math.trunc(row.time);
  if (!Number.isSafeInteger(time) || time <= 0 || time > 8640000000000000 ||
      typeof row.url !== 'string' || !row.url || row.url.length > 65536) {
    throw new Error('归档中有无效的访问时间或网址。');
  }
  const url = row.url.toWellFormed();
  let domain = '';
  try { domain = new URL(url).hostname.toLowerCase(); } catch {}
  const text = (key, n) => String(row[key] ?? '').replaceAll('\0','').slice(0,n).toWellFormed();
  // Different devices, exports and older versions can use different visit IDs.
  // Use the complete URL and the exact millisecond as the cross-source key.
  const bytes = new TextEncoder().encode(time + '\n' + url);
  const id = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  return {id, time, reverseTime:-time, url, domain, title:text('title',16384),
    device:text('device',128).trim() || '本机', profile:text('profile',128),
    visitId:text('visitId',128), isLocal:row.isLocal !== false, transition:text('transition',128)};
}

export async function append(rows, {sequences} = {}) {
  if (!rows.length) return 0;
  const batch = await Promise.all(rows.map(normalize));
  const numbers = [];
  const added = await transaction(['meta','visits'],'readwrite',tx => {
    const visits = tx.objectStore('visits'), meta = tx.objectStore('meta');
    const byId = visits.index('id'), summary = meta.get('stats');
    let n = 0;
    // Schedule all lookups together, then commit the summary and new rows atomically.
    const lookups = batch.map(row => byId.getKey(row.id));
    lookups.at(-1).onsuccess = () => {
      const state = summary.result || empty();
      const pending = new Map(), devices = new Set(state.devices);
      for (let i = 0; i < batch.length; i++) {
        const row = batch[i];
        let seq = lookups[i].result ?? pending.get(row.id);
        if (!seq) {
          seq = ++state.revision;
          pending.set(row.id, seq);
          visits.add({...row, seq});
          devices.add(row.device);
          n++;
        }
        numbers.push(seq);
      }
      if (n) meta.put({...state, count:state.count+n, devices:[...devices], lastWrite:Date.now()}, 'stats');
    };
    return () => n;
  });
  if (sequences) for (const seq of numbers) sequences.push(seq);
  return added;
}

export function readChunk(after = null, limit = 2000, from = 0, to = Number.MAX_SAFE_INTEGER) {
  if (to <= from || (after && after.time < from)) return Promise.resolve([]);
  const lower = after && after.time < to ? [-after.time, after.id] : [-to, []];
  const range = IDBKeyRange.bound(lower, [-from, []], true, false);
  return transaction('visits','readonly',tx => {
    const req = tx.objectStore('visits').index('date').getAll(range,limit);
    return () => req.result;
  });
}
export const readSince = (seq=0, limit=2000) => transaction('visits','readonly',tx => {
  const req = tx.objectStore('visits').getAll(IDBKeyRange.lowerBound(seq,true),limit);
  return () => req.result;
});
export const getRows = ids => transaction('visits','readonly',tx => {
  const visits = tx.objectStore('visits');
  const index = typeof ids[0] === 'number' ? visits : visits.index('id');
  const requests = ids.map(id => index.get(id));
  return () => requests.map(req => req.result);
});
