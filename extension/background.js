import './toolbar.js';
import {allowUrl, normalizeSettings, newScan, record, splitWindow, selectBatch} from './records.js';
import * as queue from './queue.js';
import {append, stats, getMeta, setMeta} from './archive-db.js';
import {syncFolder} from './folder-sync.js';

const page = chrome.runtime.getURL('history.html');
const ownOrigin = chrome.runtime.getURL('');
const include = (url, settings) => allowUrl(url, settings.exclude) && !url.startsWith(ownOrigin);
const defaults = {
  configured: false, enabled: false, profile: '', deviceName: '', exclude: '', backupDays: 0,
  lastScan: 0, lastSync: 0, lastBackup: 0, backupFrom: 0, backupAttempt: 0, scan: null, syncDue: false,
  fault: '', syncFault: '', backupFault: '', skipped: 0, activeRoot: '', waiting: false,
  localArchive: false, mirrorDue: false, mirrorAttempt: 0, lastMirror: 0, mirrorNote: ''
};
const state = () => chrome.storage.local.get(defaults);
const update = patch => chrome.storage.local.set(patch);
const day = 86400000;
const heartbeat = 'archive-check';
let lock = Promise.resolve();
function exclusive(job) {
  const result = lock.then(job);
  lock = result.catch(() => {});
  return result;
}

function badge(s) {
  const broken = s.waiting || s.fault || s.syncFault || s.backupFault || s.skipped;
  const text = !s.configured ? '' : !s.enabled ? 'Ⅱ' : broken ? '!' : s.scan ? '…' : '';
  chrome.action.setBadgeBackgroundColor({color: broken && s.enabled ? '#af430c' : '#116c72'});
  chrome.action.setBadgeText({text});
}

async function checkAlarm(enabled) {
  const existing = await chrome.alarms.get(heartbeat);
  if (enabled && !existing) await chrome.alarms.create(heartbeat, {periodInMinutes: 1});
  if (!enabled && existing) await chrome.alarms.clear(heartbeat);
}

async function report(e) {
  const fault = e.message || '归档遇到错误，保留待写入记录并将在稍后重试。';
  console.warn('归档任务中断', fault);
  await update({fault});
  badge(await state());
}

// Store the notification immediately. Wait briefly before resolving visit IDs
// because onVisited fires before page load (and frequently before title update).
async function capture(item) {
  const s = await state();
  if (!s.enabled || !include(item.url, s)) return;
  await queue.enqueue({
    url: item.url, title: item.title || '', time: Math.trunc(item.lastVisitTime || Date.now()),
    due: Date.now() + 2600
  });
  schedule(2700);
}

async function latestTitle(item) {
  try {
    const matches = await chrome.history.search({
      text: item.url, startTime: Math.max(0, item.time - 10000), maxResults: 20
    });
    return matches.find(m => m.url === item.url)?.title || item.title;
  } catch {
    return item.title;
  }
}

async function resolveLive(s) {
  const live = await queue.list('live', 25);
  const due = live.filter(x => x.due <= Date.now());
  if (due.length) {
    const rows = await Promise.all(due.map(async item => {
      if (!include(item.url, s)) return null;
      if (item.url.length > 65536) return 'oversize';
      const [visits, title] = await Promise.all([
        chrome.history.getVisits({url: item.url}), latestTitle(item)
      ]);
      const exact = visits.filter(v => Math.trunc(v.visitTime) === item.time);
      // Keep the captured event even if the user just cleared the native history.
      const actual = exact.length ? exact : [{visitTime: item.time}];
      return Promise.all(actual.map(v => record({...item, title}, v, s)));
    }));
    await queue.stage(rows.filter(Array.isArray).flat());
    const omitted = rows.filter(x => x === 'oversize').length;
    if (omitted) await update({skipped: s.skipped + omitted});
    await queue.done('live', due.map(item => item.key));
  }
  return live.length > 0;
}

// Split saturated time ranges, including the case of many results in one
// millisecond. Save a checkpoint after staging, never before it.
async function scanStep(s) {
  const scan = s.scan;
  const window = scan.stack.pop();
  const [lo, hi, limit] = window;
  const items = await chrome.history.search({text: '', startTime: lo, endTime: hi, maxResults: limit});
  if (items.length >= limit) {
    scan.stack.push(...splitWindow(window));
  } else {
    for (let i = 0; i < items.length; i += 16) {
      const groups = await Promise.all(items.slice(i, i + 16).map(async item => {
        if (!include(item.url, s)) return [];
        if (item.url.length > 65536) { scan.skipped++; return []; }
        const visits = await chrome.history.getVisits({url: item.url});
        const selected = visits.filter(v => v.visitTime >= lo && v.visitTime < hi);
        return Promise.all(selected.map(v => record(item, v, s)));
      }));
      await queue.stage(groups.flat());
    }
    scan.progress += items.length;
  }
  if (scan.stack.length) await update({scan});
  else await update({
    lastScan: scan.until, scan: null,
    skipped: scan.from === 0 ? scan.skipped : s.skipped + scan.skipped
  });
}

async function folderOptions(s) {
  const handle = await getMeta('directory');
  if (!handle) throw new Error('请先选择归档目录。');
  if ((await handle.queryPermission({mode:'readwrite'})) !== 'granted') {
    throw new DOMException('请在归档设置中重新授权访问归档目录。', 'NotAllowedError');
  }
  return {handle, profile:s.profile, deviceName:s.deviceName || '本机'};
}

async function syncFiles(s) {
  // A disconnected drive or expired grant must never block browser-local capture.
  try {
    const options = await folderOptions(s);
    const result = await syncFolder({...options, full:s.syncDue});
    const patch = {syncDue:false, mirrorDue:!!result.more, syncFault:'', waiting:false,
      mirrorNote: result.skipped ? '已跳过 ' + result.skipped + ' 条无效文件记录。' : ''};
    if (s.syncDue) patch.lastSync = Date.now();
    if (!result.more) patch.lastMirror = Date.now();
    await update(patch);
    return result.more ? 50 : 500;
  } catch (error) {
    const denied = ['SecurityError','NotAllowedError'].includes(error.name);
    await update({mirrorAttempt:Date.now(), waiting:denied, syncDue:true, mirrorDue:true,
      syncFault:denied ? '请重新授权访问归档目录。本机归档仍在运行。' :
        '外部副本暂未更新，请检查归档目录是否可用。本机归档不受影响。' + error.message});
    return 500;
  }
}

async function backup() {
  try {
    await update({backupAttempt: Date.now()});
    const result = await syncFolder({...await folderOptions(await state()), backup:true});
    await update({lastBackup: Date.now(), backupFault: ''});
    return {...result,ok:true};
  } catch (e) {
    await update({backupFault: '备份未完成。' + e.message});
    throw e;
  }
}

let timer, nextAt = Infinity, running = false;
function schedule(ms = 0) {
  const due = Date.now() + ms;
  if (nextAt <= due) return;
  clearTimeout(timer);
  nextAt = due;
  timer = setTimeout(() => {
    nextAt = Infinity;
    if (running) return schedule(500);
    running = true;
    exclusive(step).then(delay => {
      if (delay !== null) schedule(delay);
    }).catch(report).finally(() => { running = false; });
  }, ms);
}

async function step() {
  const s = await state();
  if (!s.enabled) return null;
  badge(s);
  const hasLive = await resolveLive(s);
  const pending = selectBatch(await queue.list('rows', 175));
  if (pending.length) {
    // Settings may have changed while a device was offline.
    const rows = pending.filter(r => include(r.url, s));
    if (rows.length) {
      await append(rows);
      if (s.activeRoot && !s.mirrorDue) await update({mirrorDue:true});
    }
    await queue.done('rows', pending.map(r => r.id));
    if (s.fault) await update({fault: ''});
    return 5;
  }
  if (s.scan) { await scanStep(s); return 5; }
  if (s.activeRoot && (s.syncDue || (s.mirrorDue && Date.now()-s.lastMirror >= 30000)) &&
      (!s.syncFault || Date.now()-s.mirrorAttempt >= 60000)) return syncFiles(s);
  if (s.activeRoot && !s.syncFault && s.backupDays && Date.now() - s.backupAttempt >= 3600000 &&
      Date.now() - Math.max(s.lastBackup, s.backupFrom) >= day * s.backupDays) {
    if (!(await queue.count('live'))) await backup();
  }
  if (s.fault) await update({fault: ''});
  badge(await state());
  return hasLive ? 800 : null;
}

async function resume(startup) {
  let s = await state();
  if (!s.configured || !s.localArchive) {
    // Previous native editions used a different index. Never interpret an old
    // file path as permission to access a folder, or undo an explicit pause.
    s = normalizeSettings({enabled:s.configured ? s.enabled : true}, s);
    Object.assign(s,{localArchive:true, activeRoot:'', syncDue:false, mirrorDue:false,
      waiting:false, lastSync:0, lastBackup:0, lastScan:0, backupDays:0, backupFault:'',
      syncFault:'', fault:'', scan:s.enabled ? newScan(0) : null});
    await update(s);
  }
  await checkAlarm(s.enabled);
  if (!s.enabled) { badge(s); return; }
  const due = startup || Date.now() - s.lastScan >= 30 * 60000;
  if (due && !s.scan) await update({scan: newScan(Math.max(0, s.lastScan - 5 * 60000))});
  if (s.activeRoot && (startup || Date.now() - s.lastSync >= 30 * 60000)) await update({syncDue:true});
  schedule();
}

async function configure(input) {
  const old = await state();
  const s = normalizeSettings(input, old);
  if (s.enabled && !old.enabled) {
    // Do not skip an unfinished full import when resuming.
    s.scan = newScan(0);
    s.syncDue = !!s.activeRoot;
  }
  if (s.backupDays !== old.backupDays) s.backupFrom = Date.now();
  if (!s.enabled) s.scan = null;
  await update(s);
  await checkAlarm(s.enabled);
  badge(s);
  if (s.enabled) schedule();
  return {ok: true};
}

async function status() {
  const [s, live, rows, result] = await Promise.all([state(), queue.count('live'), queue.count('rows'), stats()]);
  const warnings = [s.mirrorNote, s.fault, s.syncFault, s.backupFault,
    s.skipped ? '检测到超过 65536 个字符的网址，已跳过，请勿将本次归档视为完整。' : ''];
  return {
    ...result, ok:true, connected:true, device:'本机', root:s.activeRoot,
    lastMirror:s.lastMirror, waiting:s.waiting, syncFault:s.syncFault,
    mirroring:!!s.activeRoot && s.enabled && !s.syncFault && (s.mirrorDue || s.syncDue),
    warning: [...new Set(warnings.filter(Boolean))].join(' '),
    configured: s.configured, enabled: s.enabled, deviceName: s.deviceName,
    exclude: s.exclude, backupDays: s.backupDays, lastBackup: s.lastBackup,
    scanning: s.enabled && Boolean(s.scan), progress: s.scan?.progress || 0,
    lastScan: s.lastScan, pending: live + rows
  };
}

async function command(input) {
  if (input.op === 'status') return status();
  if (input.op === 'configure') return exclusive(() => configure(input));
  if (input.op === 'bind' || input.op === 'unbind') return exclusive(async () => {
    let handle = null;
    if (input.op === 'bind') {
      if (!/^[a-f0-9-]{36}$/.test(input.key)) throw new Error('归档目录请求无效。');
      handle = await getMeta('selection:'+input.key);
      if (handle?.kind !== 'directory' || await handle.queryPermission({mode:'readwrite'}) !== 'granted') {
        throw new Error('请允许读写所选归档目录。');
      }
    }
    const previous = await getMeta('directory');
    const same = handle && previous && await handle.isSameEntry(previous);
    await setMeta('directory',handle);
    if (!same) await setMeta('folder-sync-v1',null);
    await update({activeRoot:handle?.name || '', syncDue:!!handle, mirrorDue:!!handle,
      waiting:false, syncFault:'', backupFault:'', mirrorNote:'', mirrorAttempt:0,
      ...(!same ? {lastMirror:0,lastBackup:0,backupDays:0,backupFrom:Date.now()} : {})});
    if (handle) schedule();
    badge(await state());
    return {ok:true};
  });
  if (!(await state()).configured) throw new Error('归档正在初始化，请稍后重试。');
  switch (input.op) {
    case 'rescan':
      return exclusive(async () => {
        const s = await state();
        if (!s.enabled) throw new Error('请先恢复归档。');
        await update({scan:newScan(0), syncDue:!!s.activeRoot, mirrorAttempt:0});
        schedule();
        return {ok: true};
      });
    case 'sync': return exclusive(async()=>{
      const s = await state();
      if (!s.activeRoot) throw new Error('请先选择归档目录。');
      if (!s.enabled) throw new Error('请先恢复归档。');
      await update({syncDue:true, syncFault:'', mirrorAttempt:0});
      schedule();
      return {ok:true};
    });
    case 'backup': return exclusive(backup);
    default: throw new Error('不支持的操作。');
  }
}

chrome.action.onClicked.addListener(() => chrome.tabs.create({url: page}));
chrome.runtime.onMessage.addListener((data, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== page) return false;
  command(data).then(reply, e => reply({ok: false, error: e.message}));
  return true;
});
chrome.history.onVisited.addListener(item => capture(item).catch(report));
chrome.runtime.onStartup.addListener(() => exclusive(() => resume(true)).catch(report));
chrome.runtime.onInstalled.addListener(detail => exclusive(async () => {
  await resume(true);
  if (detail.reason === 'install' || (detail.reason === 'update' && /^1\.[012]\./.test(detail.previousVersion))) {
    await chrome.tabs.create({url:page});
  }
}).catch(report));
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === heartbeat) exclusive(() => resume(false)).catch(report);
});
// Re-establish alarms after a worker restart, respecting an explicit pause.
state().then(async s => {
  if (!s.configured || !s.localArchive) {
    await exclusive(() => resume(true));
  } else if (s.enabled) {
    await checkAlarm(true);
    if (s.scan || s.syncDue || s.mirrorDue || await queue.count('live') || await queue.count('rows')) schedule();
  }
}).catch(report);
