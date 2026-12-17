import {getMeta, setMeta} from './archive-db.js';

// A dedicated worker isolates regular expressions from both the UI and collection.
// Termination also releases the in-memory ranking buffers for the affected view.
function channel() {
  let worker, id = 0;
  const jobs = new Map();
  function stop(reason) {
    worker?.terminate();
    worker = undefined;
    for (const {timer,reject} of jobs.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    jobs.clear();
  }
  return input => new Promise((resolve,reject) => {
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
    worker.postMessage({id, input});
  });
}
const search = channel(), exportRows = channel(), sites = channel();
export function query(input) {
  return (input.op === 'top' ? sites : input.limit === 200 ? exportRows : search)(input);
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
