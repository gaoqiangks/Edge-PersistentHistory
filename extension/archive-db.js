import {hex} from './records.js';

// The extension origin owns this database. It is separate from Edge's own history
// and from the short-lived write queue. Only a committed batch can be acknowledged.
let opening;
function openDatabase() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const req = indexedDB.open('history-archive', 2);
    req.onupgradeneeded = event => {
      if (event.oldVersion < 1) {
        const visits = req.result.createObjectStore('visits', {keyPath:'seq'});
        visits.createIndex('id','id',{unique:true});
        visits.createIndex('date',['reverseTime','id'],{unique:true});
        req.result.createObjectStore('meta');
      }
      // Sparse: old visits, folder imports, and retired keys have no repeatSince.
      req.transaction.objectStore('visits').createIndex('repeat',['repeatSince','url','time']);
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

export async function visitKey(time, url) {
  const bytes = new TextEncoder().encode(time + '\n' + url);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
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
  const id = await visitKey(time,url);
  return {id, time, reverseTime:-time, url, domain, title:text('title',16384),
    device:text('device',128).trim() || '本机', profile:text('profile',128),
    visitId:text('visitId',128), isLocal:row.isLocal !== false, transition:text('transition',128)};
}

export async function append(rows, {sequences, repeatSeconds = 0, repeatSince = 0, repeatSync} = {}) {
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
      const pending = new Map(), devices = new Set(state.devices), timed = [];
      for (let i = 0; i < batch.length; i++) {
        const row = batch[i];
        let seq = lookups[i].result ?? pending.get(row.id);
        if (!seq) {
          seq = ++state.revision;
          pending.set(row.id, seq);
          if (repeatSeconds > 0 && row.time >= repeatSince) {
            timed.push({...row, seq, repeatSince, repeatStart:row.time});
          } else visits.add({...row, seq});
          devices.add(row.device);
          if (state.deviceCounts) state.deviceCounts.set(row.device, (state.deviceCounts.get(row.device) || 0) + 1);
          n++;
        }
        numbers.push(seq);
      }
      if (!n) return;
      state.count += n;
      state.devices = [...devices];
      state.lastWrite = Date.now();
      if (!timed.length) {
        meta.put(state, 'stats');
        return;
      }
      const previousRevision = state.revision - n;
      const retire = row => {
        retireVisit(visits,row,state.deviceCounts);
        if (repeatSync && row.time >= repeatSync.since && eligible(row,repeatSync.profile)) {
          queuePrune(meta,state,'repeat',row);
        }
      };
      appendTimed(visits, timed, repeatSeconds * 1000, retire, previousRevision, (removed, discarded) => {
        n -= discarded;
        if (removed) finishDeletion(visits, meta, state, removed);
        else meta.put(state, 'stats');
      });
    };
    return () => n;
  });
  if (sequences) for (const seq of numbers) sequences.push(seq);
  return added;
}

// The spool is keyed by visit ID, not time. A late visit can join two groups.
// Group endpoints are more than one interval apart, so at most the nearest
// earlier and later groups can touch this visit. Update the index before the
// next lookup so that rows in the same transaction also see one another.
function appendTimed(visits, rows, interval, retire, previousRevision, done) {
  const index = visits.index('repeat');
  let removed = 0, discarded = 0;
  function insert(i) {
    if (i === rows.length) return done(removed, discarded);
    const row = rows[i], prefix = [row.repeatSince,row.url];
    const range = IDBKeyRange.bound([...prefix,row.time-interval],[...prefix,[]]);
    const request = index.getAll(range, 2);
    request.onsuccess = () => {
      let latest = row, start = row.time;
      for (const other of request.result) {
        if (other.repeatStart - row.time > interval) break;
        start = Math.min(start, other.repeatStart);
        const older = other.time > latest.time ? latest : other;
        if (other.time > latest.time) latest = other;
        retire(older);
        if (older.seq > previousRevision) discarded++;
        removed++;
      }
      visits.put({...latest,repeatStart:start});
      insert(i+1);
    };
  }
  insert(0);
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

// Preserve the stable file cursor and deduplication key for future imports.
// Omitting reverseTime removes the visit from the date index immediately.
function retireVisit(visits, row, counts) {
  visits.put({seq:row.seq, id:row.id});
  if (counts) {
    const n = counts.get(row.device) - 1;
    if (n) counts.set(row.device,n);
    else counts.delete(row.device);
  }
}

function saveDeletion(meta, state, deleted) {
  state.devices = state.devices.filter(name => state.deviceCounts.has(name));
  state.count -= deleted;
  state.deletionVersion++;
  state.lastWrite = Date.now();
  meta.put(state,'stats');
}

function finishDeletion(visits, meta, state, deleted) {
  if (state.deviceCounts) return saveDeletion(meta, state, deleted);
  state.deviceCounts = new Map();
  recountDevices(visits, state.deviceCounts, () => saveDeletion(meta, state, deleted));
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
      function removeBatch(offset) {
        const batch = keys.slice(offset,offset+200).map(id => byId.get(id));
        batch.at(-1).onsuccess = () => {
          for (const req of batch) {
            const row = req.result;
            if (!row?.time) continue;
            retireVisit(visits, row, state.deviceCounts);
            deleted++;
          }
          if (offset+batch.length < keys.length) return removeBatch(offset+batch.length);
          if (deleted) finishDeletion(visits, meta, state, deleted);
        };
      }
      removeBatch(0);
    };
    return () => deleted;
  });
}

// Store a minimal, local-only intent in the same transaction as the tombstone.
// A worker restart may repeat an identity check but cannot target a newer visit.
function eligible(row,profile) {
  return !!profile && row.profile === profile && !!row.visitId;
}
function queuePrune(meta,state,kind,row) {
  const {seq,id,time,visitId,profile} = row;
  meta.put({seq,id,time,visitId,profile},['prune',kind,seq]);
  state.prune ??= {};
  if (!state.prune[kind]?.pending) state.prune[kind] = {pending:0,removed:0,skipped:0,failed:0};
  state.prune[kind].pending++;
}
const pruneRange = kind => IDBKeyRange.bound(['prune',kind,0],['prune',kind,[]]);
export const pendingPrune = kind => transaction('meta','readonly',tx => {
  const request = tx.objectStore('meta').getAll(pruneRange(kind),16);
  return () => request.result;
});
export const finishPrune = (kind,batch,outcomes) => transaction('meta','readwrite',tx => {
  const meta = tx.objectStore('meta'), summary = meta.get('stats');
  summary.onsuccess = () => {
    const state = summary.result, progress = state?.prune?.[kind];
    if (!batch) {
      meta.delete(pruneRange(kind));
      if (!progress) return;
      delete state.prune[kind];
    } else {
      if (!progress) return;
      for (const [i,row] of batch.entries()) {
        meta.delete(['prune',kind,row.seq]);
        progress.pending--;
        if (outcomes[i] === 'edgeVisits') progress.removed++;
        else if (outcomes[i] === 'failed') progress.failed++;
        else progress.skipped++;
      }
    }
    meta.put(state,'stats');
  };
});

// Never hold a transaction open while the user decides, or send a large
// list of private URLs to the preferences page.
export const previewHistoryMerge = profile => scanHistoryMerge(null,profile);

export async function mergeHistory(preview,profile) {
  if (!preview || !Number.isSafeInteger(preview.removed) || preview.removed <= 0 ||
      preview.total - preview.removed !== preview.remaining) {
    throw new Error('请先预览需要合并的历史记录。');
  }
  if (preview.syncMergeHistory !== !!profile) throw new Error('同步删除设置已变化，请重新预览。');
  const result = await scanHistoryMerge(preview,profile);
  if (!result) throw new Error('预览后历史记录已变化，请重新预览再合并。');
  return result.removed;
}

function scanHistoryMerge(preview,profile) {
  return transaction(['meta','visits'], preview ? 'readwrite' : 'readonly', tx => {
    const meta = tx.objectStore('meta'), visits = tx.objectStore('visits');
    const summary = meta.get('stats'), date = visits.index('date');
    let result;
    summary.onsuccess = () => {
      const state = summaryState(summary.result);
      const {revision, deletionVersion, count:total} = state;
      if (preview && (preview.revision !== revision || preview.deletionVersion !== deletionVersion ||
          preview.total !== total)) return;

      // Ascending [-time, id] is newest first, even for out-of-order imports.
      const seen = new Set(), counts = new Map();
      let removed = 0, candidates = 0;
      function next(range) {
        const req = date.getAll(range, 1000);
        req.onsuccess = () => {
          const rows = req.result;
          for (const row of rows) {
            if (seen.has(row.url)) {
              removed++;
              if (eligible(row,profile)) {
                candidates++;
                if (preview) queuePrune(meta,state,'merge',row);
              }
              if (preview) retireVisit(visits, row);
            } else {
              seen.add(row.url);
              if (preview) counts.set(row.device, (counts.get(row.device) || 0) + 1);
            }
          }
          if (rows.length === 1000) {
            const last = rows.at(-1);
            return next(IDBKeyRange.lowerBound([last.reverseTime,last.id],true));
          }
          if (seen.size + removed !== total ||
              (preview && (removed !== preview.removed || candidates !== preview.candidates))) {
            tx.abort();
            return;
          }
          result = {total, remaining:seen.size, removed, revision, deletionVersion,
            syncMergeHistory:!!profile, candidates};
          if (preview && removed) {
            state.deviceCounts = counts;
            saveDeletion(meta, state, removed);
          }
        };
      }
      next();
    };
    return () => result;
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
