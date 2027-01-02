import './toolbar.js';
import {registerOmnibox} from './omnibox.js';
import {deleteItems, pruneBatch} from './native-delete.js';
import {allowUrl, normalizeSettings, newScan, record, splitWindow, selectBatch} from './records.js';
import * as queue from './queue.js';
import {append, deleteVisits, previewHistoryMerge, mergeHistory, finishPrune, stats, getMeta, setMeta} from './archive-db.js';
import {syncFolder} from './folder-sync.js';

const page = chrome.runtime.getURL('history.html');
const libraryPages = [page, chrome.runtime.getURL('newtab.html')];
const settingsPage = chrome.runtime.getURL('settings.html');
const ownOrigin = chrome.runtime.getURL('');
const include = (url, settings) => allowUrl(url, settings.exclude) && !url.startsWith(ownOrigin);
const defaults = {
  syncDeleteHistory:false, syncDeleteBookmarks:false,
  syncMergeHistory:false, syncRepeatHistory:false, repeatSyncSince:0,
  repeatSeconds: 0, repeatSince: 0,
  configured: false, enabled: false, profile: '', deviceName: '', exclude: '', backupDays: 0,
  lastScan: 0, lastSync: 0, lastBackup: 0, backupFrom: 0, backupAttempt: 0, scan: null, syncDue: false,
  fault: '', syncFault: '', backupFault: '', skipped: 0, activeRoot: '', waiting: false,
  localArchive: false, mirrorDue: false, mirrorAttempt: 0, lastMirror: 0, mirrorNote: '',
  folderSnoozeUntil: 0, lastFolderIssue: null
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

const folderAccess = {mode:'readwrite'};
const permissionMessage = '归档目录暂时无法更新，本机仍在归档。重新授权后会自动补写。';
const accessError = error => ['SecurityError','NotAllowedError'].includes(error.name);
let activeDirectory;

// Called under exclusive(). Keep the selected handle for this worker's lifetime.
// A grant belongs to the browser and must still be checked before each use.
async function folderOptions(s) {
  const handle = activeDirectory ??= await getMeta('directory');
  if (!handle) throw new Error('请先选择归档目录。');
  if (await handle.queryPermission(folderAccess) !== 'granted') {
    throw new DOMException('请在归档设置中重新授权访问归档目录。', 'NotAllowedError');
  }
  return {handle, profile:s.profile, deviceName:s.deviceName};
}

async function checkFolderAccess() {
  // A failure on a child or a particular file is not evidence of a revoked
  // directory grant. Re-read the stored handle, including after a worker restart.
  try {
    const handle = await getMeta('directory');
    const permission = await handle?.queryPermission(folderAccess);
    if (permission === 'granted') activeDirectory = handle;
    return permission;
  } catch { return undefined; }
}

// Keep one diagnostic for the current folder. Never store an exception message,
// a path, a filename or a visit in the diagnostic.
async function folderIssue(error, stage) {
  const permission = await checkFolderAccess();
  return {at:Date.now(), stage, permission:permission || 'unknown',
    name:/^[A-Za-z]+Error$/.test(error.name) ? error.name : 'Error'};
}
const needsGrant = issue => issue.permission === 'prompt' || issue.permission === 'denied';

const grantRestored = {waiting:false, syncFault:'', mirrorAttempt:0, folderSnoozeUntil:0};
async function recheckWaitingFolder() {
  const s = await state();
  if (s.enabled && s.activeRoot && s.waiting && await checkFolderAccess() === 'granted') {
    const patch = {...grantRestored, syncDue:true, mirrorDue:true};
    await update(patch);
    Object.assign(s, patch);
    schedule();
  }
  return s;
}

async function syncFiles(s) {
  // A disconnected drive or expired grant must never block browser-local capture.
  let stage = '检查目录权限';
  try {
    const options = await folderOptions(s);
    stage = s.syncDue ? '合并归档文件' : '写入目录副本';
    const result = await syncFolder({...options, full:s.syncDue});
    const patch = {...grantRestored, syncDue:false, mirrorDue:!!result.more,
      mirrorNote: [result.migrationConflict ? '旧目录中有文件未通过迁移校验，已保留原文件。' : '',
        result.skipped ? '已跳过 ' + result.skipped + ' 条无效文件记录。' : ''].filter(Boolean).join(' ')};
    if (s.syncDue) patch.lastSync = Date.now();
    if (!result.more) patch.lastMirror = Date.now();
    await update(patch);
    return result.more ? 50 : 500;
  } catch (error) {
    // Retry one transient access failure before surfacing a warning. Don't
    // block capture or the event queue while waiting to retry.
    if (accessError(error) && !s.mirrorAttempt && !s.syncFault && !s.waiting) {
      activeDirectory = null;
      await update({mirrorAttempt:Date.now(), syncDue:true, mirrorDue:true});
      return 1500;
    }
    const lastFolderIssue = await folderIssue(error, stage);
    const waiting = needsGrant(lastFolderIssue);
    await update({mirrorAttempt:lastFolderIssue.at, lastFolderIssue, waiting, syncDue:true, mirrorDue:true,
      syncFault:waiting ? permissionMessage : accessError(error) ?
        '归档文件暂时无法读写，稍后会自动重试。请检查目录是否可用、文件是否被占用。本机归档不受影响。' :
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
    const lastFolderIssue = await folderIssue(e, '备份归档文件');
    if (needsGrant(lastFolderIssue)) {
      await update({lastFolderIssue, waiting:true, syncDue:true, mirrorDue:true, mirrorAttempt:lastFolderIssue.at,
        syncFault:permissionMessage, backupFault:'备份未完成，请在恢复目录访问后重试备份。'});
      throw new Error('备份未完成，请在恢复目录访问后重试备份。');
    }
    await update({lastFolderIssue, backupFault: '备份未完成。' + e.message});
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
  if (!s.enabled) return await pruneBatch(s) ? 10 : null;
  badge(s);
  const hasLive = await resolveLive(s);
  const pending = selectBatch(await queue.list('rows', 175));
  if (pending.length) {
    // Settings may have changed while a device was offline.
    const rows = pending.filter(r => include(r.url, s));
    if (rows.length) {
      const repeatSync = s.syncRepeatHistory === true ? {profile:s.profile,since:s.repeatSyncSince} : null;
      await append(rows, {repeatSeconds:s.repeatSeconds, repeatSince:s.repeatSince,repeatSync});
      if (s.activeRoot && !s.mirrorDue) await update({mirrorDue:true});
    }
    await queue.done('rows', pending.map(r => r.id));
    if (s.fault) await update({fault: ''});
    return 5;
  }
  if (await pruneBatch(s)) return 10;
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
  if (!s.enabled) {
    if (s.syncMergeHistory) schedule();
    badge(s);
    return;
  }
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
  if (s.deviceName !== old.deviceName && s.activeRoot) s.syncDue = true;
  // Disabling a switch also cancels any outstanding work of that kind.
  if (s.syncMergeHistory !== old.syncMergeHistory) await finishPrune('merge');
  if (s.syncRepeatHistory !== old.syncRepeatHistory || (s.repeatSeconds !== old.repeatSeconds && old.syncRepeatHistory)) {
    await finishPrune('repeat');
  }
  if (!s.enabled) s.scan = null;
  await update(s);
  await checkAlarm(s.enabled);
  badge(s);
  if (s.enabled) schedule();
  return {ok: true};
}

async function status() {
  const [saved, live, rows, result] = await Promise.all([state(), queue.count('live'), queue.count('rows'), stats()]);
  // Never replay a saved permission warning without checking the current grant.
  const s = saved.waiting && saved.enabled ? await exclusive(recheckWaitingFolder) : saved;
  const showGrant = s.waiting && s.enabled && Date.now() >= s.folderSnoozeUntil;
  const warnings = [s.mirrorNote, s.fault, !s.waiting || showGrant ? s.syncFault : '', s.backupFault,
    s.skipped ? '检测到超过 65536 个字符的网址，已跳过，请勿将本次归档视为完整。' : ''];
  return {
    ...result, ok:true, connected:true, device:'本机', root:s.activeRoot, profile:s.profile,
    lastMirror:s.lastMirror, lastFolderIssue:s.lastFolderIssue, waiting:s.waiting, showGrant, syncFault:s.syncFault,
    mirroring:!!s.activeRoot && s.enabled && !s.syncFault && (s.mirrorDue || s.syncDue),
    warning: [...new Set(warnings.filter(Boolean))].join(' '),
    configured: s.configured, enabled: s.enabled, deviceName: s.deviceName,
    syncDeleteHistory:s.syncDeleteHistory === true, syncDeleteBookmarks:s.syncDeleteBookmarks === true,
    syncMergeHistory:s.syncMergeHistory === true, syncRepeatHistory:s.syncRepeatHistory === true,
    exclude: s.exclude, backupDays: s.backupDays, lastBackup: s.lastBackup, repeatSeconds:s.repeatSeconds,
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
      if (handle?.kind !== 'directory' || await handle.queryPermission(folderAccess) !== 'granted') {
        throw new Error('请允许读写所选归档目录。');
      }
    }
    const previous = await getMeta('directory');
    const same = handle && previous && await handle.isSameEntry(previous);
    await setMeta('directory',handle);
    activeDirectory = handle;
    if (!same) await setMeta('folder-sync-v1',null);
    await update({activeRoot:handle?.name || '', syncDue:!!handle, mirrorDue:!!handle,
      ...grantRestored, backupFault:'', mirrorNote:'',
      ...(!same ? {lastMirror:0,lastFolderIssue:null,lastBackup:0,backupDays:0,backupFrom:Date.now()} : {})});
    if (handle) schedule();
    badge(await state());
    return {ok:true};
  });
  if (!(await state()).configured) throw new Error('归档正在初始化，请稍后重试。');
  switch (input.op) {
    case 'deleteItems': return exclusive(async () => ({ok:true, ...await deleteItems(input,await state())}));
    case 'deleteVisits': return exclusive(async () => ({ok:true, deleted:await deleteVisits(input.ids)}));
    case 'previewHistoryMerge': {
      const s = await state();
      return {ok:true, preview:await previewHistoryMerge(s.syncMergeHistory === true ? s.profile : null)};
    }
    case 'mergeHistory': return exclusive(async () => {
      const s = await state();
      const removed = await mergeHistory(input.preview,s.syncMergeHistory === true ? s.profile : null);
      if (s.syncMergeHistory) schedule();
      return {ok:true, removed};
    });
    case 'snoozeFolder': return exclusive(async () => {
      const s = await state();
      if (s.activeRoot && s.waiting) await update({folderSnoozeUntil:Date.now()+day});
      return {ok:true};
    });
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
      await update({syncDue:true, syncFault:s.waiting ? s.syncFault : '', mirrorAttempt:0});
      schedule();
      return {ok:true};
    });
    case 'backup': return exclusive(backup);
    default: throw new Error('不支持的操作。');
  }
}

// Use only the extension's own pages, without requesting tabs access.
async function focusPage({tabId,windowId}) {
  await chrome.tabs.update(tabId,{active:true});
  await chrome.windows.update(windowId,{focused:true});
}
const tabContexts = () => chrome.runtime.getContexts({contextTypes:['TAB']});
const pageOf = context => context.documentUrl?.split('#')[0];
async function openSettings(section, from) {
  const settings = (await tabContexts()).find(c=>pageOf(c) === settingsPage);
  if (settings) {
    await chrome.runtime.sendMessage({op:'showSection', section, source:from.id, target:settings.tabId});
    await focusPage(settings);
  } else {
    await chrome.tabs.create({url:settingsPage + '#' + encodeURIComponent(section),
      active:true, openerTabId:from.id, windowId:from.windowId});
  }
  return {ok:true};
}
async function returnToLibrary(source) {
  const tab = (await tabContexts()).find(c=>c.tabId === source && libraryPages.includes(pageOf(c)));
  if (tab) await focusPage(tab);
  return {ok:true};
}
let openingSettings = Promise.resolve();
registerOmnibox();
chrome.action.onClicked.addListener(() => chrome.tabs.create({url: page}));
chrome.runtime.onMessage.addListener((data, sender, reply) => {
  const url = sender.url?.split('#',1)[0];
  if (sender.id !== chrome.runtime.id || !(libraryPages.includes(url) || url === settingsPage)) return false;
  let task;
  if (data.op === 'openSettings' && libraryPages.includes(url) && sender.tab) {
    task = openingSettings.then(()=>openSettings(data.section,sender.tab));
    openingSettings = task.catch(()=>{});
  } else if (data.op === 'returnToLibrary' && url === settingsPage) {
    task = returnToLibrary(data.source);
  } else if (data.op === 'applyDefault') {
    return false; // Delivered only to the originating library tab.
  } else task = command(data);
  task.then(reply, e => reply({ok: false, error: e.message}));
  return true;
});
chrome.history.onVisited.addListener(item => capture(item).catch(report));
// Read this before resume() initializes a new archive. Unpacked extensions
// can receive another "install" event on launch with their data still intact.
const initialState = state();
chrome.runtime.onStartup.addListener(() => exclusive(() => resume(true)).catch(report));
chrome.runtime.onInstalled.addListener(detail => exclusive(async () => {
  await resume(true);
  const firstInstall = detail.reason === 'install' && !(await initialState).configured;
  const migration = detail.reason === 'update' && /^1\.[012]\./.test(detail.previousVersion);
  if (!firstInstall && !migration) return;
  // Give a concurrently opening new tab time to register its page context.
  await new Promise(resolve => setTimeout(resolve, 350));
  const tabs = await chrome.runtime.getContexts?.({contextTypes:['TAB'], documentUrls:libraryPages});
  if (!tabs?.length) await chrome.tabs.create({url:page});
}).catch(report));
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === heartbeat) exclusive(() => resume(false)).catch(report);
});
// Re-establish alarms after a worker restart, respecting an explicit pause.
initialState.then(async s => {
  if (!s.configured || !s.localArchive) {
    await exclusive(() => resume(true));
  } else if (s.enabled) {
    await checkAlarm(true);
    if (s.scan || s.syncDue || s.mirrorDue || s.syncMergeHistory || s.syncRepeatHistory ||
        await queue.count('live') || await queue.count('rows')) schedule();
  } else if (s.syncMergeHistory) schedule();
}).catch(report);
