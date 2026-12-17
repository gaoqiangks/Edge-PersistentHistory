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
function summaryState(saved) {
  const state = saved || {count:0, revision:0, devices:[], lastWrite:0};
  state.deletionVersion ??= 0;
  // Existing archives have device names but no per-device counts. A single
  // device needs no migration. Defer any larger recount until the first delete.
  if (!state.deviceCounts && state.devices.length <= 1) {
    state.deviceCounts = new Map(state.devices.map(name => [name, state.count]));
  }
  return state;
}
export async function stats() {
  const {deviceCounts, ...summary} = summaryState(await getMeta('stats'));
  return summary;
}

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
      const state = summaryState(summary.result);
      const pending = new Map(), devices = new Set(state.devices);
      for (let i = 0; i < batch.length; i++) {
        const row = batch[i];
        let seq = lookups[i].result ?? pending.get(row.id);
        if (!seq) {
          seq = ++state.revision;
          pending.set(row.id, seq);
          visits.add({...row, seq});
          devices.add(row.device);
          if (state.deviceCounts) state.deviceCounts.set(row.device, (state.deviceCounts.get(row.device) || 0) + 1);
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

// Only older multi-device archives need this one-time pass. Continue in the
// same transaction, after all replacements, without loading the entire index.
function recountDevices(visits, counts, done, after = 0) {
  const req = visits.getAll(IDBKeyRange.lowerBound(after,true), 1000);
  req.onsuccess = () => {
    for (const row of req.result) {
      if (row.time) counts.set(row.device, (counts.get(row.device) || 0) + 1);
    }
    if (req.result.length < 1000) done();
    else recountDevices(visits, counts, done, req.result.at(-1).seq);
  };
}

export async function deleteVisits(ids) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) {
    throw new Error('所选记录的标识无效，请刷新后重试。');
  }
  const keys = [...new Set(ids)];
  if (!keys.length) return 0;
  return transaction(['meta','visits'],'readwrite',tx => {
    const visits = tx.objectStore('visits'), meta = tx.objectStore('meta');
    const byId = visits.index('id'), summary = meta.get('stats');
    let deleted = 0;
    summary.onsuccess = () => {
      const state = summaryState(summary.result);
      const save = () => {
        state.devices = state.devices.filter(name => state.deviceCounts.has(name));
        state.count -= deleted;
        state.deletionVersion++;
        state.lastWrite = Date.now();
        meta.put(state,'stats');
      };
      function removeBatch(offset) {
        const batch = keys.slice(offset,offset+200).map(id => byId.get(id));
        batch.at(-1).onsuccess = () => {
          for (const req of batch) {
            const row = req.result;
            if (!row?.time) continue;
            // Keep the deduplication key and stable file cursor only. Omitting
            // reverseTime removes the visit from the date index immediately.
            visits.put({seq:row.seq, id:row.id});
            deleted++;
            const counts = state.deviceCounts;
            if (counts) {
              const n = counts.get(row.device) - 1;
              if (n) counts.set(row.device,n);
              else counts.delete(row.device);
            }
          }
          if (offset+batch.length < keys.length) return removeBatch(offset+batch.length);
          if (!deleted) return;
          if (state.deviceCounts) return save();
          state.deviceCounts = new Map();
          recountDevices(visits, state.deviceCounts, save);
        };
      }
      removeBatch(0);
    };
    return () => deleted;
  });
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
// Physical pages for folder-sync only. The cursor must advance over deleted
// visits even when an entire page (or the tail of the archive) was removed.
export const readSince = (seq=0, limit=2000) => transaction('visits','readonly',tx => {
  const req = tx.objectStore('visits').getAll(IDBKeyRange.lowerBound(seq,true),limit);
  return () => req.result;
});
export const getRows = ids => transaction('visits','readonly',tx => {
  const visits = tx.objectStore('visits');
  const index = typeof ids[0] === 'number' ? visits : visits.index('id');
  const requests = ids.map(id => index.get(id));
  return () => requests.map(req => req.result?.time ? req.result : undefined);
});
