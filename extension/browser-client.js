import {getMeta, setMeta} from './archive-db.js';

// A per-page snapshot, never sent to the history database or directory writer.
// Preserve separate bookmarks even when their URLs are identical.
export function bookmarkRows(tree) {
  const rows = [];
  const pending = tree.map(node => ({node, folder:''}));
  while (pending.length) {
    const {node, folder} = pending.pop();
    if (typeof node.url === 'string' && node.url) {
      let domain = '';
      try { domain = new URL(node.url).hostname.toLowerCase(); } catch {}
      const time = Number.isFinite(node.dateAdded) && node.dateAdded > 0 && node.dateAdded <= 8640000000000000
        ? Math.trunc(node.dateAdded) : 0;
      rows.push({kind:'bookmark', id:'bookmark:' + node.id, parentId:node.parentId, time, url:node.url,
        domain, title:node.title || '', folder:folder || '根目录', device:'', isLocal:true});
    } else if (node.children) {
      const path = [folder, node.title].filter(Boolean).join(' / ');
      for (const child of node.children) pending.push({node:child, folder:path});
    }
  }
  return rows;
}

let snapshot, onBookmarks, refreshTimer;
export async function refreshBookmarks() {
  clearTimeout(refreshTimer);
  const request = (async () => {
    try {
      return {rows:bookmarkRows(await chrome.bookmarks.getTree()), error:''};
    } catch {
      return {rows:[], error:'未能读取 Edge 书签，请检查扩展权限后重试。'};
    }
  })();
  snapshot = request;
  const {rows, error} = await request;
  if (request !== snapshot) return;
  const folders = [...new Set(rows.map(r => r.folder))].sort(new Intl.Collator('zh-CN',{numeric:true}).compare);
  onBookmarks?.({count:rows.length, folders, error});
}

export function watchBookmarks(listener) {
  onBookmarks = listener;
  // Many new tabs can be open at once. Read a changed tree only once when
  // a background tab is used again, instead of rebuilding every open view.
  let dirty = false;
  const update = () => {
    if (document.hidden || !dirty) return;
    dirty = false;
    refreshBookmarks();
  };
  const changed = () => {
    dirty = true;
    clearTimeout(refreshTimer);
    if (!document.hidden) refreshTimer = setTimeout(update, 120);
  };
  document.addEventListener('visibilitychange', update);
  if (chrome.bookmarks) {
    chrome.bookmarks.onCreated.addListener(changed);
    chrome.bookmarks.onChanged.addListener(changed);
    chrome.bookmarks.onRemoved.addListener(changed);
    chrome.bookmarks.onMoved.addListener(changed);
    chrome.bookmarks.onChildrenReordered?.addListener(changed);
    chrome.bookmarks.onImportEnded?.addListener(changed);
  }
  refreshBookmarks();
}

// A dedicated worker isolates regular expressions from both the UI and collection.
// Termination also releases the in-memory ranking buffers for the affected view.
function channel() {
  let worker, sentBookmarks, id = 0;
  const jobs = new Map();
  function stop(reason) {
    worker?.terminate();
    worker = undefined;
    sentBookmarks = undefined;
    for (const {timer,reject} of jobs.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    jobs.clear();
  }
  return (input, bookmarks) => new Promise((resolve,reject) => {
    if (!worker) {
      worker = new Worker(chrome.runtime.getURL('search-worker.js'), {type:'module'});
      worker.onmessage = ({data}) => {
        const job = jobs.get(data.id);
        if (!job) return;
        clearTimeout(job.timer);
        jobs.delete(data.id);
        if (data.error) job.reject(new Error(data.error));
        else job.resolve(data.result);
      };
      worker.onerror = () => stop('无法读取本机索引，请重新搜索。');
    }
    const regex = input.mode === 'regex' || input.clauses?.some(c => c.mode === 'regex');
    const timer = setTimeout(() => stop(regex ? '正则表达式匹配超时，请简化表达式。' :
      '搜索超时，请缩小日期范围后重试。'), regex ? 8000 : input.op==='top' ? 180000 : 60000);
    jobs.set(++id, {timer, resolve, reject});
    // Transfer the tree only once per worker per change, not on each keystroke.
    const message = {id, input};
    if (bookmarks && bookmarks !== sentBookmarks) message.bookmarks = bookmarks;
    worker.postMessage(message);
    if (bookmarks) sentBookmarks = bookmarks;
  });
}
const search = channel(), exportRows = channel(), sites = channel(), suggestions = channel();
export async function suggest(input) {
  if (input.bookmarkSuggestions === false || input.scope === 'tabs' || input.scope === 'history') {
    return suggestions(input);
  }
  if (!snapshot) await refreshBookmarks();
  return suggestions(input,(await snapshot).rows);
}
export async function query(input) {
  if (input.op === 'top') return sites(input);
  const channel = input.limit === 200 ? exportRows : search;
  if (input.scope === 'history') return channel(input);
  if (!snapshot) await refreshBookmarks();
  const {rows} = await snapshot;
  return channel(input, rows);
}

export async function selectDirectory(reconnect = false) {
  const mode = 'readwrite';
  let handle;
  try {
    if (reconnect) {
      handle = await getMeta('directory');
      if (!handle) throw new Error('请重新选择归档目录。');
      if (await handle.queryPermission({mode}) !== 'granted' &&
          await handle.requestPermission({mode}) !== 'granted') {
        throw new Error('未获得读写权限。本机归档继续运行，可在归档设置中重新选择目录。');
      }
    } else {
      if (!window.showDirectoryPicker) throw new Error('此浏览器暂不支持选择归档目录。可以继续使用本机归档。');
      handle = await window.showDirectoryPicker({id:'edge-history-archive',mode});
    }
  } catch (e) {
    if (e.name === 'AbortError') return false;
    if (e.name === 'NotAllowedError') throw new Error('未获得归档目录的读写权限，本机归档不受影响。');
    throw e;
  }
  // Extension runtime messages use JSON. Transfer a directory handle via IDB.
  const key = crypto.randomUUID();
  await setMeta('selection:'+key,handle);
  try {
    const result = await chrome.runtime.sendMessage({op:'bind',key});
    if (!result?.ok) throw new Error(result?.error || '未能连接归档目录。');
    return true;
  } finally {
    await setMeta('selection:'+key,null);
  }
}
