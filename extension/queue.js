// Commit before acknowledging a capture. Remove entries only after a host acknowledgement.
let opening;
function database() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open('archive-spool', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('rows', {keyPath: 'id'});
        req.result.createObjectStore('live', {keyPath: 'key', autoIncrement: true});
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); opening = undefined; };
        db.onclose = () => { opening = undefined; };
        resolve(db);
      };
      req.onerror = () => { opening = undefined; reject(req.error); };
    });
  }
  return opening;
}

async function use(name, writable, fn) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, writable ? 'readwrite' : 'readonly');
    const req = fn(tx.objectStore(name));
    tx.oncomplete = () => resolve(req?.result);
    tx.onabort = () => reject(tx.error || new Error('本地队列写入中断。'));
  });
}

export const enqueue = item => use('live', true, s => s.add(item));
export const list = (name, limit) => use(name, false, s => s.getAll(undefined, limit));
export const count = name => use(name, false, s => s.count());
export const stage = rows => rows.length && use('rows', true, s => { for (const row of rows) s.put(row); });
export const done = (name, keys) => use(name, true, s => { for (const key of keys) s.delete(key); });
