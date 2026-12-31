import {bindWebSearch} from './web-search.js';
import {bindSmartBar} from './smart-bar.js';
import {bindResultShortcuts} from './result-shortcuts.js';

// All text from the host, including synced titles and URLs, is untrusted.
const $ = id => document.getElementById(id);
const number = n => Number(n || 0).toLocaleString('zh-CN');
const pad = n => String(n).padStart(2, '0');
const dayKey = d => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
// Keep archive keys, diagnostics and CSV timestamps independent of display preferences.
const timestamp = ms => {
  if (!ms) return '暂无';
  const d = new Date(ms);
  return dayKey(d) + ' ' + visitClock(d, 'HH:mm:ss');
};
const midnight = (d = new Date(), delta = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);
const countText = n => number(n) + ' 条';
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
const localClient = location.protocol === 'chrome-extension:' ? import('./browser-client.js') : null;
const scopeNames = {all:'全部', bookmarks:'书签', history:'历史'};
let scope = localClient ? 'all' : 'history';
let bookmarkInfo;
async function send(op, args = {}) {
  if (localClient && (op === 'search' || op === 'top')) return (await localClient).query({...args, op});
  const reply = await chrome.runtime.sendMessage({...args, op});
  if (!reply?.ok) throw new Error(reply?.error || '扩展没有响应，请刷新页面重试。');
  return reply;
}
let toastTimer;
function notify(message, error = false) {
  const toast = $('toast');
  // A native modal dialog is in the browser's top layer.
  (document.querySelector('dialog:modal') || document.body).append(toast);
  toast.classList.toggle('error', error);
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 7000 : 3200);
}
async function act(button, job) {
  if (button.disabled) return;
  button.disabled = true;
  try { await job(); }
  catch (e) { notify(e.message, true); }
  finally { button.disabled = false; }
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); notify('已复制到剪贴板'); }
  catch { notify('复制失败，请确认页面已获得焦点并允许写入剪贴板。', true); }
}
document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => button.closest('dialog').close();
});

// No folder or onboarding step is required to start local collection.
let status = null, statusVersion = 0, poll;
const offlineMessage = '暂时无法打开本机归档，请检查可用磁盘空间并重试。';
const introKey = 'archive-local-info-dismissed';
let introClosed = false;
try { introClosed = localStorage.getItem(introKey) === '1'; } catch { /* storage disabled */ }
$('dismissIntro').onclick = () => {
  introClosed = true;
  $('intro').hidden = true;
  try { localStorage.setItem(introKey, '1'); } catch { /* dismiss for this page only */ }
};
function showSetup(s) {
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  closeMenu();
  closeNav();
  $('app').hidden = true;
  $('setup').hidden = false;
  if (!$('setupForm').contains($('appearance'))) $('setupForm').append($('appearance'));
  $('introTitle').textContent = '本机归档暂不可用';
  $('setupMessage').textContent = offlineMessage;
  $('setupWarning').textContent = s.warning || '';
  $('setupWarning').hidden = !s.warning;
  $('chooseFolder').hidden = $('folderHelp').hidden = $('chooseLater').hidden = true;
  $('retry').hidden = false;
}
function stateTitle(s) {
  if (!s.connected) return '本机归档不可用';
  if (!s.enabled) return '归档已暂停';
  if (s.waiting) return '归档目录待授权';
  if (s.warning) return '归档需要检查';
  if (s.scanning) return '正在检查补录';
  return '自动归档已开启';
}
function paintStatus(s) {
  paintCounts();
  $('stateName').textContent = stateTitle(s);
  $('stateDot').dataset.state = s.warning || !s.connected || (s.waiting && s.enabled) ? 'warn' : !s.enabled ? 'pause' : s.scanning ? 'busy' : 'ok';
  $('stateTotal').textContent = s.connected ? '已归档历史 ' + countText(s.count) : '点此查看归档设置';
  $('stateInfo').textContent = !s.connected ? '暂时无法读取归档' : s.waiting && s.enabled ? '本机归档继续，目录副本待更新' : s.scanning
    ? '已检查 ' + number(s.progress) + ' 个网址' : s.pending
    ? countText(s.pending) + '待写入' : s.lastWrite ? '最近写入 ' + timestamp(s.lastWrite).slice(5) : '暂无本机写入';
  // Don't re-announce an unchanged live alert on every status poll.
  const warning = s.connected ? s.warning : offlineMessage;
  const action = s.showGrant ? '重新授权' : '重试';
  if ($('warningText').textContent !== warning) $('warningText').textContent = warning;
  if ($('reconnect').textContent !== action) $('reconnect').textContent = action;
  $('snoozeFolder').hidden = !s.showGrant;
  $('warning').hidden = !warning;
  $('rescan').disabled = !s.enabled || !s.connected || (s.scanning && !s.warning);
  $('rescan').classList.toggle('busy', s.scanning && !s.warning);
  $('rescan').title = !s.enabled ? '恢复归档后可补录' : '检查 Edge 历史并合并已同步的归档文件';
  $('popular').disabled = !s.connected;
  $('export').disabled = !s.connected || !$('searchError').hidden;
  const device = $('device');
  const names = [...new Set([...s.devices, device.value].filter(Boolean))];
  if (JSON.stringify(names) !== device.dataset.options) {
    const current = device.value;
    device.replaceChildren(new Option('全部设备', ''), ...names.map(name => new Option(name, name)));
    device.value = current;
    device.dataset.options = JSON.stringify(names);
  }
  $('root').textContent = s.root ? (s.waiting ? '待授权 · ' : '已连接 · ') + s.root : '仅保存在此浏览器配置中';
  $('intro').hidden = introClosed || !s.enabled || scope === 'bookmarks';
  $('introFolder').hidden = !!s.root;
  $('syncIntro').textContent = s.waiting ? '归档目录待授权，副本暂未更新。' : s.root ? '已连接归档目录“' + s.root + '”。' :
    '可选择归档目录保存副本，已有记录会自动合并去重。';
  $('folder').textContent = s.root ? '更换归档目录' : '选择归档目录';
  $('folderActions').hidden = !s.root;
  $('allowFolder').hidden = !s.waiting;
  $('syncFolder').disabled = !s.enabled || s.mirroring || !!s.waiting;
  $('syncNote').textContent = s.waiting ?
    '目录副本待更新。重新授权时，若 Edge 提供“每次访问都允许”，可选择此项以减少重复授权。' :
    s.root ? s.syncFault || (!s.enabled ? '已暂停自动更新。' :
    s.mirroring ? '正在合并记录并写入归档目录…' :
    (s.lastMirror ? '最近合并完成于 ' + timestamp(s.lastMirror) + '。' : '') + '跨设备使用时，请在同步工具中查看传输进度。') :
    '请选择仅自己可访问的专用目录。扩展只写入历史记录，并与已有归档合并去重。书签不会写入目录。跨设备使用时，可选择由同步工具（如 OneDrive）管理的目录。明文记录可能会上传到云端。';
  const issue = s.lastFolderIssue;
  $('folderIssue').hidden = !s.root || !issue;
  if (issue) {
    const grant = {prompt:'需确认', denied:'已拒绝', granted:'已授权'}[issue.permission] || '未知';
    $('folderIssueText').textContent = [timestamp(issue.at), issue.stage, issue.name,
      '当时的目录读写权限为' + grant + '（' + issue.permission + '）'].join(' · ');
  }
  $('prefsState').textContent = stateTitle(s);
  $('prefsStats').textContent = (s.connected ? '本机索引 ' + countText(s.count) + '，' : '') + '待写入 ' + countText(s.pending);
  const progress = [];
  for (const [kind,label] of [['merge','合并历史'],['repeat','间隔去重']]) {
    const batch = s.prune?.[kind];
    if (!batch) continue;
    let message = label + ' · 已从 Edge 删除 ' + countText(batch.removed);
    if (batch.pending) message += '，待核对 ' + countText(batch.pending);
    if (batch.skipped) message += '，跳过 ' + countText(batch.skipped);
    if (batch.failed) message += '，失败 ' + countText(batch.failed);
    progress.push(message);
  }
  $('pruneProgress').hidden = !progress.length;
  $('pruneProgress').textContent = progress.join('\n');
  $('prefsLast').textContent = '最近写入　' + (s.connected ? timestamp(s.lastWrite) : '未知');
  $('prefsScan').textContent = s.scanning ? '已检查 ' + number(s.progress) + ' 个网址' : '上次补录　' + timestamp(s.lastScan);
  $('toggle').replaceChildren(icon(s.enabled ? 'pause' : 'play'), s.enabled ? '暂停归档' : '恢复归档');
  $('folder').disabled = !s.connected;
  $('backup').disabled = $('backupDays').disabled = !s.root || !!s.waiting;
}
function schedulePoll() {
  clearTimeout(poll);
  if (status && !document.hidden) {
    const pruning = status.prune?.merge?.pending || status.prune?.repeat?.pending;
    poll = setTimeout(() => refresh(), !status.configured || status.scanning || status.pending || status.mirroring || pruning ? 1500 : 15000);
  }
}
async function refresh(force = false) {
  const version = ++statusVersion;
  clearTimeout(poll);
  let s;
  try { s = await send('status'); }
  catch (e) {
    s = {devices: [], pending: 0, ...status, connected: false,
      warning: '无法连接扩展。请重新加载页面。' + e.message};
  }
  if (version !== statusVersion) return;
  const previous = status;
  status = s;
  $('boot').hidden = true;
  if (!s.connected || s.needsFolder) return showSetup(s);
  const wasHidden = $('app').hidden;
  if ($('setupForm').contains($('appearance'))) $('delaySetting').before($('appearance'));
  $('setup').hidden = true;
  $('app').hidden = false;
  paintStatus(s);
  if (previous && (previous.syncDeleteBookmarks !== s.syncDeleteBookmarks ||
                   previous.syncDeleteHistory !== s.syncDeleteHistory)) {
    closeStaleActions();
    paintScope();
    selectionState();
  }
  const changed = previous?.count !== s.count || previous?.scanning !== s.scanning ||
    previous?.connected !== s.connected || previous?.enabled !== s.enabled || viewDay !== dayKey(new Date());
  const deleted = deletionPending || (previous?.connected && previous.deletionVersion !== s.deletionVersion);
  deletionPending = false;
  if (deleted) {
    closeStaleActions();
    if ($('sites').open) loadSites();
    reload(true);
  } else if (force || wasHidden || !previous?.configured ||
      (changed && !selected.size && !activeLink && !menuRow && scrollY < 60 && !busy && !searchTimer && !composing)) {
    reload();
  }
  if (!previous && localClient) focusSearchOnOpen();
  schedulePoll();
}
$('retry').onclick = () => act($('retry'), () => refresh(true));
$('snoozeFolder').onclick = () => act($('snoozeFolder'), async () => {
  await send('snoozeFolder');
  await refresh();
  if (status.waiting) notify('已推迟目录授权提醒，可随时在归档设置中重新授权。');
});
$('reconnect').onclick = () => act($('reconnect'), async () => {
  if (status.showGrant) return connectFolder(true);
  if (status.syncFault && !status.waiting) await send('sync');
  await refresh(true);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(poll);
  else refresh();
});
const deletionOptions = ['syncDeleteBookmarks','syncDeleteHistory','syncMergeHistory','syncRepeatHistory'];
if (localClient) chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.preferBookmarks) {
    applyBookmarkPriority(changes.preferBookmarks.newValue);
  }
  if (area === 'local' && !document.hidden && (changes.waiting || changes.folderSnoozeUntil ||
      deletionOptions.some(key => changes[key]))) refresh();
});

// Preferences and backup actions
let preferBookmarks = false;
function applyBookmarkPriority(value) {
  const enabled = value === true;
  $('preferBookmarks').checked = enabled;
  if (enabled === preferBookmarks) return;
  preferBookmarks = enabled;
  if (status?.connected && scope === 'all' && hasQuery()) reload(true);
}
async function loadBookmarkPriority() {
  if (!localClient) return;
  try {
    const saved = await chrome.storage.local.get({preferBookmarks:false});
    applyBookmarkPriority(saved.preferBookmarks);
  } catch { /* Fall back to the regular ordering. */ }
  $('bookmarkPriority').hidden = false;
}
$('preferBookmarks').onchange = () => act($('preferBookmarks'), async () => {
  const enabled = $('preferBookmarks').checked;
  try {
    await chrome.storage.local.set({preferBookmarks:enabled});
    applyBookmarkPriority(enabled);
  } catch {
    $('preferBookmarks').checked = preferBookmarks;
    notify('未能保存书签优先设置，请重试。',true);
  }
});
const shortcuts = bindResultShortcuts(() => webSearch?.paint());
const webSearch = localClient ? bindWebSearch({notify,showPreferences,shortcuts}) : null;
const smart = localClient ? bindSmartBar({
  client:localClient, web:webSearch, shortcuts, filters, showPreferences, notify, icon,
  applyText:()=>handleInput()
}) : null;
function previewProfileDirectory() {
  const hint = $('profilePath');
  hint.hidden = !status?.profile || !localClient;
  if (hint.hidden) return;
  const name = $('deviceName').value.trim().replace(/^\.+/, '').trim();
  hint.textContent = name ? '目录名预览　EdgeArchive/' + name + '-' + status.profile
    : '本机配置 ID 为 ' + status.profile + '。留空时沿用此 ID 对应的唯一命名目录，否则使用纯 ID。';
}
$('deviceName').oninput = previewProfileDirectory;
function showPreferences() {
  smart?.close();
  closeNav();
  $('deleteSettings').hidden = !localClient;
  for (const key of deletionOptions) {
    $(key).defaultChecked = $(key).checked = status[key] === true;
  }
  $('shortcutStatus').textContent = '';
  webSearch?.openSettings();
  $('repeatSettings').hidden = !localClient;
  $('repeatSeconds').value = String(status.repeatSeconds ?? 0);
  $('delayInput').value = searchDelay;
  $('deviceName').placeholder = '例如 office-pc';
  $('deviceName').value = status.deviceName || '';
  previewProfileDirectory();
  $('exclude').value = status.exclude || '';
  $('backupDays').value = String(status.backupDays || 0);
  $('backupPath').hidden = !status.lastBackup;
  $('backupPath').textContent = '最近备份　' + timestamp(status.lastBackup);
  $('preferences').showModal();
  $('preferences').querySelector('.dialog-body').scrollTop = 0;
}
$('settings').onclick = $('statusButton').onclick = $('introPreferences').onclick = showPreferences;
$('preferencesForm').onsubmit = event => {
  event.preventDefault();
  const webDraft = webSearch?.draft();
  if (webSearch && !webDraft) return;
  const delay = $('delayInput').valueAsNumber;
  act($('save'), async () => {
    // Do not overwrite another tab's choices while saving unrelated settings.
    const deletion = {};
    for (const key of deletionOptions) {
      if ($(key).checked !== $(key).defaultChecked) deletion[key] = $(key).checked;
    }
    await send('configure', {
      ...deletion,
      deviceName: $('deviceName').value, exclude: $('exclude').value,
      repeatSeconds: $('repeatSeconds').valueAsNumber,
      enabled: status.enabled, backupDays: Number($('backupDays').value)
    });
    webSearch?.persist(webDraft);
    const persisted = setDelay(delay);
    $('preferences').close();
    notify(persisted ? '已保存归档设置' : '归档设置已保存，搜索延迟仅在本页生效。');
    await refresh();
  });
};
async function setEnabled(enabled) {
  await send('configure', {enabled});
  await refresh();
  notify(enabled ? '已恢复归档，将补录仍可读取的历史。' : '已暂停归档，现有记录仍可查询。');
}
$('toggle').onclick = () => act($('toggle'), () => setEnabled(!status.enabled));
$('introPause').onclick = () => act($('introPause'), () => setEnabled(false));
$('shortcuts').onclick = () => copy('edge://extensions/shortcuts');
async function connectFolder(reconnect) {
  if (!await (await localClient).selectDirectory(reconnect)) return;
  await refresh(true);
  $('backupDays').value = String(status.backupDays || 0);
  notify(status.enabled ? '已连接归档目录，将自动合并已有归档。' : '已连接归档目录，恢复归档后开始合并。');
}
for (const button of [$('folder'), $('introFolder'), $('allowFolder')]) {
  button.onclick = () => act(button, () => connectFolder(button.id === 'allowFolder'));
}
$('disconnect').onclick = () => act($('disconnect'), async () => {
  await send('unbind');
  await refresh();
  $('backupDays').value = '0';
  $('backupPath').hidden = true;
  notify('已断开归档目录。原文件和浏览器内的归档都已保留。');
});
$('syncFolder').onclick = () => act($('syncFolder'), async () => {
  await send('sync');
  await refresh();
});
$('backup').onclick = () => act($('backup'), async () => {
  $('backupPath').hidden = false;
  $('backupPath').textContent = '正在备份本机归档…';
  try {
    const {path} = await send('backup');
    $('backupPath').textContent = '备份已保存到 ' + path;
    await refresh();
  } catch (e) {
    $('backupPath').textContent = '备份失败。' + e.message;
  }
});
$('rescan').onclick = async () => {
  await act($('rescan'), async () => {
    await send('rescan');
    notify('正在合并归档文件并检查可补录的历史。');
    await refresh(true);
  });
  paintStatus(status);
};

// Date windows are half-open in local time, including across DST changes.
let period = 'all', from = '', to = '', exact = {}, viewDay = '';
let searchTimer, revision = 0, query = {}, cursor = '', busy = false;
let composing = false, lastInputAt = 0;
const delayKey = 'archive-search-delay', defaultDelay = 500;
let searchDelay = defaultDelay;
function validDelay(value) {
  return Number.isInteger(value) && value >= 0 && value <= 3000;
}
function queueSearch() {
  clearTimeout(searchTimer);
  const remaining = searchDelay - (performance.now() - lastInputAt);
  searchTimer = setTimeout(reload, Math.max(0, Math.ceil(remaining)));
}
function setDelay(value, persist = true) {
  searchDelay = validDelay(value) ? value : defaultDelay;
  $('delayInput').value = searchDelay;
  if (searchTimer && !composing) queueSearch();
  let saved = true;
  if (persist) {
    try { localStorage.setItem(delayKey, String(searchDelay)); } catch { saved = false; }
  }
  document.dispatchEvent(new CustomEvent('archive-delay', {detail: searchDelay}));
  return saved;
}
try {
  const saved = localStorage.getItem(delayKey);
  if (saved?.trim() && validDelay(Number(saved))) searchDelay = Number(saved);
} catch { /* keep the default if storage is unavailable */ }
setDelay(searchDelay, false);

// Visit display only. The ISO attribute lets us restyle loaded rows in place
// without rerunning a search, resetting the scroll position or losing checks.
const dateTimeKey = 'archive-visit-format';
const dateFormats = ['YYYY-MM-DD', 'YYYY/MM/DD', 'YYYY.MM.DD', 'YYYY年MM月DD日', 'DD/MM/YYYY', 'MM/DD/YYYY'];
const timeFormats = ['HH:mm:ss', 'HH:mm', 'hh:mm:ss A', 'hh:mm A'];
const sampleVisit = new Date(2026, 11, 17, 14, 35, 7);
let visitFormat;
function visitDay(key, format = visitFormat.date) {
  if (format === 'YYYY-MM-DD') return key;
  const [YYYY, MM, DD] = key.split('-');
  const parts = {YYYY, MM, DD};
  return format.replace(/YYYY|MM|DD/g, part => parts[part]);
}
function visitClock(date, format = visitFormat.time) {
  const hour = date.getHours(), twelve = format.startsWith('hh');
  const period = twelve ? (hour < 12 ? '上午 ' : '下午 ') : '';
  const seconds = format.includes('ss') ? ':' + pad(date.getSeconds()) : '';
  return period + pad(twelve ? hour % 12 || 12 : hour) + ':' + pad(date.getMinutes()) + seconds;
}
for (const format of dateFormats) {
  $('dateFormat').add(new Option(visitDay(dayKey(sampleVisit), format), format));
}
for (const format of timeFormats) {
  const label = format.startsWith('hh') ? '12 小时制' : '24 小时制';
  $('timeFormat').add(new Option(visitClock(sampleVisit, format) + ' · ' + label, format));
}
function paintVisitTime(node, date) {
  node.classList.toggle('inline-time', visitFormat.inline);
  node.replaceChildren(el('span', 'visit-date', visitDay(dayKey(date))), ' ', el('span', 'visit-clock', visitClock(date)));
}
function applyVisitFormat(value) {
  visitFormat = {
    date: dateFormats.includes(value?.date) ? value.date : dateFormats[0],
    time: timeFormats.includes(value?.time) ? value.time : timeFormats[0],
    inline: value?.inline === true
  };
  $('dateFormat').value = visitFormat.date;
  $('timeFormat').value = visitFormat.time;
  $('dateTimeInline').checked = visitFormat.inline;
  paintVisitTime($('dateTimePreview'), sampleVisit);
  if (period === 'custom') {
    chip('timeChip', dateRangeLabel());
    if ($('sites').open) showSitesSummary();
  }
  for (const node of $('results').querySelectorAll('.entry time[datetime]')) {
    paintVisitTime(node, new Date(node.dateTime));
  }
  for (const node of $('results').querySelectorAll('.day-title time')) {
    node.textContent = visitDay(node.dateTime);
  }
  for (const node of $('sitesList').querySelectorAll('time')) {
    node.textContent = visitLabel(new Date(node.dateTime));
  }
}
function visitLabel(date) {
  return visitDay(dayKey(date)) + ' ' + visitClock(date);
}
function loadVisitFormat() {
  let value;
  try { value = JSON.parse(localStorage.getItem(dateTimeKey)); } catch { /* restore defaults */ }
  applyVisitFormat(value);
}
function saveVisitFormat(value) {
  applyVisitFormat(value);
  try { localStorage.setItem(dateTimeKey, JSON.stringify(visitFormat)); }
  catch { notify('未能保存日期和时间格式，本次更改仅在当前页面生效。'); }
}
loadVisitFormat();
for (const id of ['dateFormat', 'timeFormat', 'dateTimeInline']) {
  $(id).onchange = () => saveVisitFormat({
    date: $('dateFormat').value, time: $('timeFormat').value, inline: $('dateTimeInline').checked
  });
}
$('dateTimeReset').onclick = () => saveVisitFormat(null);

// Change already rendered matches without a new request or touching history.
const colorKey = 'archive-highlight-color', defaultColor = '#ffeb3b';
for (const [color, name] of [[defaultColor, '黄色'], ['#99efbb', '绿色'], ['#9fddff', '蓝色'],
                             ['#ffc2d7', '粉色'], ['#e0c0ff', '紫色']]) {
  const button = el('button');
  button.type = 'button';
  button.dataset.color = color;
  button.setAttribute('aria-label', name);
  button.title = name;
  button.style.setProperty('--swatch', color);
  button.onclick = () => setHighlight(color);
  $('highlightPresets').append(button);
}
function setHighlight(color, persist = true) {
  color = /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : defaultColor;
  // Choose the higher-contrast foreground for custom dark and light colors.
  const [r, g, b] = color.slice(1).match(/../g).map(pair => {
    const v = parseInt(pair, 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  document.documentElement.style.setProperty('--hit-bg', color);
  document.documentElement.style.setProperty('--hit-text', light > 0.179 ? '#000' : '#fff');
  if ($('highlightColor').value !== color) $('highlightColor').value = color;
  for (const button of $('highlightPresets').children) {
    button.setAttribute('aria-pressed', String(button.dataset.color === color));
  }
  if (persist) {
    try { localStorage.setItem(colorKey, color); }
    catch { notify('浏览器未允许保存，高亮颜色仅在本页生效。'); }
  }
}
let initialColor;
try { initialColor = localStorage.getItem(colorKey); } catch { /* use yellow */ }
setHighlight(initialColor, false);
$('highlightReset').onclick = () => setHighlight(defaultColor);
$('highlightColor').oninput = event => setHighlight(event.target.value);
window.addEventListener('storage', e => {
  if (e.key === dateTimeKey || e.key === null) loadVisitFormat();
  if (e.key === colorKey) setHighlight(e.newValue, false);
  if (e.key === delayKey) setDelay(e.newValue === null ? defaultDelay : Number(e.newValue), false);
});
function applyDelay(reset) {
  if (!reset && !$('delayInput').reportValidity()) return;
  const saved = setDelay(reset ? defaultDelay : $('delayInput').valueAsNumber);
  notify('搜索延迟已设为 ' + searchDelay + ' 毫秒' + (saved ? '' : '，仅在本页生效。'));
}
$('delayApply').onclick = () => applyDelay(false);
$('delayReset').onclick = () => applyDelay(true);
$('delayInput').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    applyDelay(false);
  }
};
// Timing observers receive only a phase name, never a query or result.
function searchPhase(phase) {
  document.dispatchEvent(new CustomEvent('archive-search-state', {detail: phase}));
}
let clauses = [];
const rows = new Map(), selected = new Set();
const focusKey = 'new-tab-priority';
const focusSelect = $('newTabFocus');
function showFocusPreference() {
  let preference = 'search';
  try {
    if (localStorage.getItem(focusKey) === 'address') preference = 'address';
  } catch { /* Same default as the new-tab entry script. */ }
  focusSelect.value = preference;
  $('newTabFocusHint').textContent = preference === 'address'
    ? '从下一个新标签页起，地址栏留空，直接输入网址或搜索词。在 Windows 上按 Ctrl+F6 可进入插件搜索框。'
    : '从下一个新标签页起，可直接搜索历史与书签，地址栏会显示扩展网址。';
}
showFocusPreference();
focusSelect.onchange = () => {
  try { localStorage.setItem(focusKey, focusSelect.value); }
  catch { notify('未能保存新标签页焦点设置，请检查浏览器的本地存储。', true); }
  showFocusPreference();
};
const defaultModeKey = 'archive-default-search-mode';
const defaultModeSelect = $('defaultSearchMode');
const searchModes = {
  fuzzy: {
    label: '模糊',
    placeholder: '输入网址，搜索历史与书签或搜索网络',
    hint: '按序匹配，可不连续，如 gsch 匹配 Google Scholar。空格分词，每个词都要命中。'
  },
  exact: {
    label: '全词',
    placeholder: '输入关键词，多个词用空格分隔',
    hint: '每个词都要连续出现，词序不限。比如 th i te 能匹配 this is a test，tit 不能。'
  },
  regex: {
    label: '正则',
    placeholder: '例如 ^https?://(www\\.)?example\\.org/',
    hint: '使用 JavaScript 正则语法，无需首尾斜杠。默认忽略大小写，开头加 (?-i) 可区分大小写。'
  }
};
function readDefaultMode() {
  try {
    // Older versions remembered the last mode selected next to the search box.
    const saved = localStorage.getItem(defaultModeKey) ?? localStorage.getItem('archive-search-mode');
    if (Object.hasOwn(searchModes, saved)) return saved;
  } catch { /* storage disabled */ }
  return 'fuzzy';
}
let mode = readDefaultMode();
defaultModeSelect.value = mode;
window.addEventListener('storage', event => {
  // Reflect preferences from other tabs without reinterpreting a live query.
  if (event.key === focusKey || event.key === null) showFocusPreference();
  if (event.key === defaultModeKey || event.key === null) defaultModeSelect.value = readDefaultMode();
});
function paintMode() {
  for (const button of $('modes').querySelectorAll('[data-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    button.title = searchModes[button.dataset.mode].hint;
  }
  $('search').placeholder = (clauses.length ? '继续搜索 · ' : '') + searchModes[mode].placeholder;
  $('search').classList.toggle('pattern', mode === 'regex');
  $('searchHint').textContent = searchModes[mode].hint;
}
paintMode();
$('searchHelp').onclick = () => $('syntax').showModal();
function switchMode(next) {
  if (!Object.hasOwn(searchModes, next) || next === mode) return;
  mode = next;
  paintMode();
  if ($('search').value || query.q) reload();
}
defaultModeSelect.onchange = () => {
  const next = defaultModeSelect.value;
  try { localStorage.setItem(defaultModeKey, next); }
  catch { notify('默认搜索方式未能保存，本次更改仅在当前页生效。', true); }
  switchMode(next);
};
$('modes').onclick = event => {
  const next = event.target.closest('[data-mode]')?.dataset.mode;
  if (!next || next === mode) return;
  switchMode(next);
  if (event.detail) $('search').focus({preventScroll: true});
};
function searchError(message = '') {
  $('searchError').textContent = message;
  $('searchError').hidden = !message;
  $('search').setAttribute('aria-invalid', String(!!message));
  $('export').disabled = !status?.connected || !!message;
  setRefine(false);
}
function setRefine(valid) {
  $('refine').disabled = !valid || !query.q || clauses.length >= 7;
  $('refine').title = clauses.length >= 7 ? '最多使用 8 个搜索条件，请先移除一个已固定条件。'
    : $('refine').disabled ? '先输入有效的搜索条件。' : '固定当前条件，继续在匹配的记录中搜索。';
}
function rankedQuery() {
  return query.mode === 'fuzzy' || query.clauses?.some(c => c.mode === 'fuzzy');
}
function hasQuery() {
  return !!query.q || !!query.clauses?.length;
}
function isQueryError(message) {
  return ['正则表达式', '模糊搜索', '全词匹配'].some(text => message.includes(text));
}
function paintCounts() {
  if (!localClient) return;
  const available = bookmarkInfo && !bookmarkInfo.error;
  $('bookmarkCount').textContent = available ? number(bookmarkInfo.count) : '—';
  $('historyCount').textContent = number(status?.count);
  $('allCount').textContent = available ? number((status?.count || 0) + bookmarkInfo.count) : '—';
}
function paintScope() {
  const bookmarks = scope === 'bookmarks';
  for (const b of document.querySelectorAll('button[data-scope]')) {
    b.setAttribute('aria-pressed', String(scope === b.dataset.scope));
  }
  $('app').dataset.scope = scope;
  $('bookmarkGroup').hidden = $('refreshBookmarks').hidden = !bookmarks;
  $('rescan').hidden = $('deviceGroup').hidden = bookmarks;
  $('bookmarkWarning').hidden = !bookmarkInfo?.error || scope === 'history';
  $('intro').hidden = bookmarks || introClosed || !status?.enabled;
  $('deleteSelected').hidden = !localClient || (bookmarks && !status?.syncDeleteBookmarks);
  $('bookmarkAccess').textContent = status?.syncDeleteBookmarks
    ? '删除书签会同步到 Edge 收藏夹。日期为书签添加时间。'
    : '只读显示 Edge 收藏夹。日期为书签添加时间。';
  $('results').setAttribute('aria-label',scope === 'all' ? '历史和书签' : scopeNames[scope]);
}
function chooseScope(next) {
  if (!localClient || !Object.hasOwn(scopeNames,next)) return;
  closeNav();
  if (scope === next) return;
  scope = next;
  $('device').value = $('bookmarkFolder').value = '';
  try { localStorage.setItem('library-scope',scope); } catch {}
  reload();
}
function updateBookmarks(info) {
  const first = !bookmarkInfo;
  bookmarkInfo = info;
  const folder = $('bookmarkFolder'), current = folder.value;
  folder.replaceChildren(new Option('全部文件夹',''), ...info.folders.map(path => new Option(path,path)));
  if (info.folders.includes(current)) folder.value = current;
  $('bookmarkWarning').querySelector('span').textContent = info.error;
  paintCounts();
  paintScope();
  if (first || scope === 'history' || !status?.connected) return;
  if ($('download').open) {
    exportJob = null;
    $('download').close();
    notify('书签已更新，请重新选择要导出的记录。');
  }
  reload(true);
}
if (localClient) {
  try {
    const saved = localStorage.getItem('library-scope');
    if (Object.hasOwn(scopeNames,saved)) scope = saved;
  } catch {}
  $('scopes').hidden = $('mobileScopes').hidden = false;
  for (const button of $('scopes').querySelectorAll('button')) {
    const mobile = button.cloneNode(true);
    mobile.querySelector('small').remove();
    $('mobileScopes').append(mobile);
  }
  $('scopes').onclick = $('mobileScopes').onclick = e => chooseScope(e.target.closest('button')?.dataset.scope);
  $('refreshBookmarks').onclick = $('retryBookmarks').onclick = e =>
    act(e.currentTarget, async () => (await localClient).refreshBookmarks());
  localClient.then(client => client.watchBookmarks(updateBookmarks));
}
$('bookmarkFolder').onchange = () => { closeNav(); reload(); };
function isFiltered(f) {
  return Object.keys(f).some(k => k !== 'scope');
}
function filters() {
  const f = {...exact};
  if (localClient) f.scope = scope;
  if (scope === 'bookmarks' && $('bookmarkFolder').value) f.folder = $('bookmarkFolder').value;
  if (clauses.length) f.clauses = clauses.slice();
  const value = (smart?.value() ?? $('search').value).trimStart();
  const q = mode === 'regex' ? value : value.trimEnd();
  if (q) Object.assign(f, {q, mode});
  if (preferBookmarks && f.scope === 'all' && (q || f.clauses)) f.preferBookmarks = true;
  if ($('device').value) f.device = $('device').value;
  const today = midnight();
  if (period === 'custom') {
    f.start = new Date(from + 'T00:00:00').getTime();
    f.end = midnight(new Date(to + 'T00:00:00'), 1).getTime();
  } else if (period !== 'all') {
    f.start = midnight(today, {today: 0, yesterday: -1, week: -6, month: -29}[period]).getTime();
    f.end = midnight(today, period === 'yesterday' ? 0 : 1).getTime();
  }
  return f;
}
function chip(id, title) {
  $(id).hidden = !title;
  $(id).firstElementChild.textContent = title || '';
  $(id).title = title ? '取消筛选 ' + title : '';
}
function dateRangeLabel() {
  return from === to ? visitDay(from) : visitDay(from) + ' 至 ' + visitDay(to);
}
function showFilters() {
  paintScope();
  for (const b of $('periods').querySelectorAll('button')) {
    if (b.dataset.period === period) {
      b.setAttribute('aria-current', 'true');
      $('pageTitle').textContent = (localClient ? scopeNames[scope] : '全部历史') +
        (period === 'all' ? '' : ' · ' + b.textContent);
    } else b.removeAttribute('aria-current');
  }
  chip('timeChip', period === 'custom' && dateRangeLabel());
  chip('deviceChip', query.device);
  chip('folderChip', query.folder);
  chip('siteChip', query.domain || query.url);
  $('clauses').replaceChildren(...clauses.map((clause, index) => {
    const button = el('button', 'chip clause');
    button.dataset.clause = index;
    const label = searchModes[clause.mode].label;
    button.title = '移除' + label + '条件 “' + clause.q + '”';
    button.setAttribute('aria-label', button.title);
    button.append(el('b', '', label), el('span', '', clause.q), icon('close'));
    return button;
  }));
  $('filters').hidden = !clauses.length && $('timeChip').hidden && $('deviceChip').hidden &&
    $('folderChip').hidden && $('siteChip').hidden;
  $('search').placeholder = (clauses.length ? '继续搜索 · ' : '') + searchModes[mode].placeholder;
  $('keyHint').hidden = !!$('search').value;
}
function clearKeywords() {
  smart?.close();
  clauses = [];
  $('search').value = '';
}
function clearFilters() {
  period = 'all';
  clearKeywords();
  $('device').value = '';
  $('bookmarkFolder').value = '';
  exact = {};
  reload();
}
$('refine').onclick = () => {
  if ($('refine').disabled || clauses.length >= 7 || !query.q) return;
  clauses.push({mode: query.mode, q: query.q});
  $('search').value = '';
  reload();
  $('filters').scrollTop = $('filters').scrollHeight;
  $('search').focus({preventScroll: true});
};
$('clauses').onclick = event => {
  const button = event.target.closest('[data-clause]');
  if (!button) return;
  clauses.splice(Number(button.dataset.clause), 1);
  reload();
  $('search').focus({preventScroll: true});
};
$('periods').onclick = event => {
  const btn = event.target.closest('[data-period]');
  if (!btn) return;
  closeNav();
  if (btn.dataset.period === 'custom') {
    $('from').value = from || dayKey(midnight(new Date(), -6));
    $('to').value = to || dayKey(new Date());
    $('to').setCustomValidity('');
    $('range').showModal();
  } else {
    period = btn.dataset.period;
    reload();
  }
};
$('from').oninput = $('to').oninput = () => $('to').setCustomValidity('');
$('rangeForm').onsubmit = event => {
  event.preventDefault();
  if ($('from').valueAsNumber > $('to').valueAsNumber) {
    $('to').setCustomValidity('结束日期不能早于开始日期。');
    $('to').reportValidity();
    return;
  }
  from = $('from').value;
  to = $('to').value;
  period = 'custom';
  $('range').close();
  reload();
};
$('device').onchange = () => { closeNav(); reload(); };
$('deviceChip').onclick = () => { $('device').value = ''; reload(); };
$('folderChip').onclick = () => { $('bookmarkFolder').value = ''; reload(); };
$('timeChip').onclick = () => { period = 'all'; reload(); };
$('siteChip').onclick = () => { exact = {}; reload(); };
$('resetFilters').onclick = clearFilters;
function showSitesSummary() {
  const range = period === 'custom' ? dateRangeLabel() : $('periods').querySelector('[aria-current=true]').textContent;
  $('sitesSummary').textContent = range + ' · ' + ($('device').value || '全部设备') + '。仅统计历史访问，点击网站查看记录。';
}
let sitesVersion = 0;
$('popular').onclick = () => act($('popular'), loadSites);
async function loadSites() {
  const version = ++sitesVersion;
  closeNav();
  const {start, end, device} = filters();
  showSitesSummary();
  const list = $('sitesList');
  list.replaceChildren(el('p', '', '正在统计访问次数…'));
  if (!$('sites').open) $('sites').showModal();
  try {
    const args = {};
    if (start !== undefined) Object.assign(args, {start, end});
    if (device) args.device = device;
    const {sites} = await send('top', args);
    if (version !== sitesVersion) return;
    if (!sites.length) return list.replaceChildren(el('p', '', '当前日期和设备下没有可统计的网站。'));
    list.replaceChildren(...sites.map((site, i) => {
      const item = el('button', 'site');
      item.title = site.domain;
      const name = el('b', '', site.domain);
      const last = new Date(site.lastVisit);
      const when = el('time', '', visitLabel(last));
      when.dateTime = last.toISOString();
      const recent = el('small', '', '最近访问 ');
      recent.append(when);
      name.append(recent);
      item.append(el('small', '', i + 1), name, el('strong', '', number(site.count) + ' 次'), icon('right'));
      item.onclick = () => {
        $('sites').close();
        exact = {domain: site.domain};
        clearKeywords();
        if (localClient) scope = 'history';
        reload();
      };
      return item;
    }));
  } catch (e) {
    if (version === sitesVersion) list.replaceChildren(el('p', '', e.message));
  }
}
function handleInput(event) {
  // Preserve the caret and leave IME composition undisturbed.
  if (!composing) {
    const input = $('search');
    const count = input.value.length - input.value.trimStart().length;
    if (count) input.setRangeText('', 0, count, 'preserve');
  }
  // Invalidate any in-flight page immediately, before the debounce interval.
  clearKeyboardResult();
  revision++;
  clearTimeout(searchTimer);
  searchTimer = null;
  busy = false;
  lastInputAt = performance.now();
  searchPhase('waiting');
  searchError();
  $('loading').hidden = $('more').hidden = true;
  $('keyHint').hidden = !!$('search').value;
  smart?.changed(event,composing);
  if (!composing) queueSearch();
}
// Edge can deliver the final input with isComposing=true, then only
// compositionend. Assigning .oncompositionend doesn't register a listener.
const searchBox = $('search');
// Keyboard navigation moves a single highlight, never the bulk checkboxes.
let activeLink = null, pendingMove = null;
function clearKeyboardResult() {
  activeLink?.closest('.entry').classList.remove('keyboard-active');
  activeLink?.removeAttribute('aria-current');
  activeLink = null;
  pendingMove = null;
  $('keyboardStatus').textContent = '';
  webSearch?.paint();
}
function moveKeyboardResult(move, from = activeLink) {
  // Resolve against the current text, even when Tab precedes the debounce.
  if (searchTimer) reload();
  const links = Array.from($('results').querySelectorAll('a.record[href]'));
  if (!links.length || $('results').inert) {
    if (busy) pendingMove = move;
    return busy;
  }
  const current = links.indexOf(from);
  // A second Tab on the first item leaves the input in normal tab order.
  if (move === 'first' && current === 0) return false;
  const index = move === 'first' ? 0 : current < 0 ? (move > 0 ? 0 : links.length-1) : current + move;
  if (index === links.length && cursor) {
    pendingMove = move;
    if (!busy) loadPage();
    return true;
  }
  // Staying on the boundary keeps Enter from unexpectedly submitting a query.
  if (!links[index]) return true;
  clearKeyboardResult();
  activeLink = links[index];
  activeLink.setAttribute('aria-current','true');
  const entry = activeLink.closest('.entry');
  entry.classList.add('keyboard-active');
  webSearch?.paint();
  $('keyboardStatus').textContent = '第 ' + (index+1) + ' 项，' + activeLink.querySelector('.record-title').textContent;
  const rect = entry.getBoundingClientRect();
  const top = Math.max(0,document.querySelector('.sticky').getBoundingClientRect().bottom);
  if (rect.top < top) window.scrollBy(0,rect.top-top-5);
  else if (rect.bottom > innerHeight) window.scrollBy(0,rect.bottom-innerHeight+5);
  return true;
}

// The search input lives in #app, which stays hidden until the first status
// reply. Focus it once on first display, never during later archive refreshes.
function focusSearchOnOpen() {
  if (document.hidden) {
    document.addEventListener('visibilitychange', focusSearchOnOpen, {once:true});
    return;
  }
  if (document.activeElement !== document.body || searchBox.value || composing ||
      $('app').hidden || $('content').inert || document.querySelector('dialog[open]')) return;
  searchBox.focus({preventScroll:true});

  // Edge can keep keyboard focus in the address bar even though the input
  // is the active element in the document. Let the user transfer focus.
  if (document.hasFocus() || document.activeElement !== searchBox ||
      !(navigator.userAgentData?.platform === 'Windows' || navigator.platform === 'Win32')) return;
  const hint = $('keyHint');
  hint.textContent = 'Ctrl+F6';
  hint.title = '地址栏选中时，按 Ctrl+F6 进入搜索框';
  hint.classList.add('focus-hint');
  function dismiss() {
    window.removeEventListener('focus', dismiss);
    searchBox.removeEventListener('blur', dismiss);
    hint.textContent = '/';
    hint.removeAttribute('title');
    hint.classList.remove('focus-hint');
  }
  window.addEventListener('focus', dismiss);
  searchBox.addEventListener('blur', dismiss);
}

function finishComposition() {
  if (!composing) return;
  composing = false;
  handleInput();
}
searchBox.addEventListener('compositionstart', () => {
  composing = true;
  handleInput();
});
searchBox.addEventListener('compositionend', finishComposition);
searchBox.addEventListener('blur', () => {
  finishComposition();
  clearKeyboardResult();
});
searchBox.addEventListener('input', event => {
  // Also recover if composition ended without a final composition event.
  composing = event.isComposing === true;
  handleInput(event);
});
searchBox.onkeydown = event => {
  if (composing || event.isComposing || event.keyCode === 229) return;
  const decision = smart?.keydown(event);
  if (decision === 'traverse') return;
  if (decision) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    if ((searchBox.value.trim() || clauses.length) && moveKeyboardResult('first')) event.preventDefault();
    return;
  }
  const direction = shortcuts.direction(event);
  if (direction) {
    event.preventDefault();
    moveKeyboardResult(direction);
    return;
  }
  if (event.key === 'Escape' && (activeLink || pendingMove || searchBox.value)) {
    event.preventDefault();
    event.stopPropagation();
    if (activeLink || pendingMove) return clearKeyboardResult();
    searchBox.value = '';
    reload();
    return;
  }
  if (event.key !== 'Enter' || event.altKey) return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.shiftKey) return reload();
  const newTab = event.ctrlKey || event.metaKey;
  if (pendingMove) return;
  if (activeLink && activeLink.isConnected && webSearch) {
    return smart.open(activeLink.href,newTab).catch(()=>notify('无法打开选中的网页。',true));
  }
  if (!webSearch?.enabled || !searchBox.value.trim()) return reload();
  webSearch.run(newTab,false,searchBox.value,smart.open);
};


// Keep URLs with other schemes searchable and copyable, never execute them.
function webLink(value) {
  try {
    const u = new URL(value);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) return u.href;
  } catch { /* malformed URL from another machine */ }
  return '';
}
// Domain matches refer to the hostname, not a repeated string elsewhere
// in the path, credentials or query parameters.
function urlMatches(r) {
  const ranges = [...(r.highlights?.url || [])];
  if (r.highlights?.domain?.length && r.domain) {
    const authority = /^(?:[a-z][a-z0-9+.-]*:)?\/\/(?:[^/?#]*@)?/i.exec(r.url);
    if (authority) {
      const start = authority[0].length;
      const host = r.url.slice(start, start + r.domain.length);
      if (host.toLowerCase() === r.domain.toLowerCase()) {
        for (const [at, length] of r.highlights.domain) ranges.push([start + at, length]);
      }
    }
  }
  return ranges.sort((a,b) => a[0] - b[0]);
}
function recordText(cls, value, ranges, offset = 0) {
  const span = el('span', cls);
  let cursor = 0;
  for (const [at, size] of ranges || []) {
    const start = Math.max(cursor, at - offset);
    const end = Math.min(value.length, at - offset + size);
    if (end <= start) continue;
    if (start > cursor) span.append(value.slice(cursor, start));
    span.append(el('mark', 'matched', value.slice(start, end)));
    cursor = end;
  }
  if (cursor < value.length) span.append(value.slice(cursor));
  return span;
}
function makeRow(r, date) {
  const row = el('div', 'entry');
  row.dataset.id = r.id;
  const bookmark = r.kind === 'bookmark';
  row.dataset.kind = bookmark ? 'bookmark' : 'history';
  const check = el('input');
  check.type = 'checkbox';
  check.checked = selected.has(r.id);
  check.setAttribute('aria-label', '选择 ' + (r.title || r.url).slice(0, 120));
  const time = el('time');
  if (r.time) {
    paintVisitTime(time, date);
    time.dateTime = date.toISOString();
    time.title = (bookmark ? '收藏于 ' : '访问于 ') + timestamp(r.time);
  } else {
    time.textContent = '日期未知';
  }
  const domain = (r.domain || '').replace(/^www\./i, '');
  const letter = domain[0]?.toUpperCase();
  const mark = el('span', 'monogram tone' + ((domain.charCodeAt(0) || 0) % 6));
  mark.setAttribute('aria-hidden', 'true');
  if (letter && /[a-z0-9]/i.test(letter)) mark.textContent = letter;
  else mark.append(icon('globe'));
  const href = webLink(r.url);
  const link = el(href ? 'a' : 'div', 'record');
  if (href) {
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  link.title = (href ? '' : '此类网址请复制后自行打开。\n') + (r.title || '') + '\n' + r.url;
  const urlRanges = urlMatches(r);
  const label = r.title.trim();
  const title = label ? recordText('record-title', label, r.highlights?.title, r.title.length - r.title.trimStart().length)
    : recordText('record-title', r.domain || r.url, r.domain ? r.highlights?.domain : urlRanges);
  title.dir = 'auto';
  const headline = el('div','record-headline');
  headline.append(title);
  const device = el('span', bookmark ? 'bookmark-path' : 'device-label');
  if (bookmark) {
    const tag = el('span','bookmark-tag');
    tag.append(icon('bookmark'),'书签');
    headline.append(tag);
    device.append(icon('folder'), el('span','',r.folder));
    device.title = r.folder;
    link.title = '书签 · ' + r.folder + '\n' + link.title;
  } else {
    device.textContent = r.device + (r.isLocal === false ? ' · 同步' : '');
    device.title = r.isLocal === false ? '由 ' + r.device + ' 归档的 Edge 同步记录' : r.device;
  }
  link.append(headline, recordText('record-url', r.url, urlRanges));
  const actions = el('button', 'square');
  actions.setAttribute('aria-label', '更多操作');
  actions.setAttribute('aria-expanded', 'false');
  actions.title = '更多操作';
  actions.append(icon('more'));
  row.append(check, time, mark, link, device, actions);
  return row;
}
function appendRows(batch) {
  smart?.addResults(query,batch);
  const fragment = document.createDocumentFragment();
  const ranked = rankedQuery();
  const now = new Date(), today = dayKey(now), yesterday = dayKey(midnight(now, -1));
  let group = $('results').lastElementChild;
  for (const r of batch) {
    if (rows.has(r.id)) continue;
    const date = new Date(r.time);
    const key = query.preferBookmarks ? (r.kind === 'bookmark' ? 'bookmark' : 'history')
      : ranked ? 'relevance' : r.time ? dayKey(date) : 'unknown';
    if (group?.dataset.day !== key) {
      const heading = el('h2', 'day-title');
      if (query.preferBookmarks) {
        const bookmark = r.kind === 'bookmark';
        const order = ranked ? '按相关度排序' : bookmark ? '按收藏时间排序' : '按访问时间排序';
        heading.append(bookmark ? '书签' : '历史', el('small', '', order));
      } else if (ranked) {
        heading.append('搜索结果', el('small', '', '按相关度排序'));
      } else if (!r.time) {
        heading.textContent = '未记录收藏日期';
      } else {
        const formatted = el('time', '', visitDay(key));
        formatted.dateTime = key;
        const relative = key === today ? '今天' : key === yesterday ? '昨天' : '';
        const weekday = '星期' + '日一二三四五六'[date.getDay()];
        const detail = el('small', '', weekday);
        if (relative) detail.prepend(formatted, '　');
        heading.append(relative || formatted, detail);
      }
      group = el('section', ranked ? 'by-score' : '');
      group.dataset.day = key;
      group.append(heading, el('div', 'day-list'));
      fragment.append(group);
    }
    rows.set(r.id, r);
    group.lastElementChild.append(makeRow(r, date));
  }
  $('results').append(fragment);
  selectionState();
}
function emptyState(title, text, action, label) {
  $('emptyTitle').textContent = title;
  $('emptyMessage').textContent = text;
  $('emptyAction').hidden = !action;
  $('emptyAction').textContent = label || '';
  $('emptyAction').onclick = action;
  $('empty').hidden = false;
}
function reload(keepView = false) {
  clearKeyboardResult();
  if (composing) {
    if (keepView) clearRows();
    return;
  }
  const replace = keepView && !searchTimer && rows.size > 0;
  clearTimeout(searchTimer);
  searchTimer = null;
  closeMenu();
  if (!replace) window.scrollTo(0, 0);
  viewDay = dayKey(new Date());
  query = filters();
  searchError();
  showFilters();
  revision++;
  // A deletion invalidates the cursor. Keep the old page in place but inert
  // until the same depth of the filtered results can be swapped in at once.
  if (localClient) $('bulk').inert = $('results').inert = replace;
  if (!replace) clearRows();
  $('end').hidden = $('empty').hidden = $('more').hidden = $('loading').hidden = true;
  busy = false;
  cursor = '';
  if (status.connected) loadPage({replace});
  else emptyState('无法读取归档', offlineMessage, () => refresh(true), '重试');
}
function clearRows() {
  rows.clear();
  selected.clear();
  $('results').replaceChildren();
  selectionState();
}
async function loadPage({replace = false} = {}) {
  if (busy || composing || searchTimer) return;
  const version = revision;
  const firstPage = replace || (!cursor && !rows.size);
  let phase = 'done';
  busy = true;
  $('more').hidden = $('empty').hidden = true;
  $('loadingText').textContent = rankedQuery() ? '正在匹配并按相关度排序…' : hasQuery() ? '正在搜索…' : '正在读取记录…';
  $('loading').hidden = false;
  if (firstPage) searchPhase('loading');
  try {
    // A time-limited scan can yield an empty chunk with a continuation.
    // Only show an empty state after the native search has actually finished.
    let remaining = replace ? Math.max(rows.size, 80) : 80;
    const replacement = [];
    do {
      const result = await send('search', {...query, highlight: hasQuery(), limit: Math.min(80, remaining), cursor});
      if (version !== revision) return;
      if (result.cursor && result.cursor === cursor) throw new Error('搜索进度没有更新，请重试。');
      setRefine(true);
      if (replace) replacement.push(...result.rows);
      else if (result.rows.length) appendRows(result.rows);
      remaining -= result.rows.length;
      cursor = result.cursor || '';
      if (!replace && !result.partial && result.rows.length) break;
    } while (cursor && remaining > 0);
    if (replace) {
      const top = scrollY;
      const visible = new Set(replacement.map(r => r.id));
      for (const id of selected) if (!visible.has(id)) selected.delete(id);
      rows.clear();
      $('results').replaceChildren();
      appendRows(replacement);
      window.scrollTo(0, top);
    }
    if (!rows.size) {
      if (isFiltered(query)) {
        emptyState('未找到匹配的记录', '请尝试其他关键词，或调整日期和' +
          (scope === 'bookmarks' ? '文件夹' : '设备') + '筛选。', clearFilters, '清除筛选');
      } else if (scope === 'bookmarks') {
        emptyState(bookmarkInfo?.error ? '书签暂不可用' : '暂无书签',
          bookmarkInfo?.error ? '请检查书签权限后重试。' : '在 Edge 中添加书签后，它们会自动出现在这里。');
      } else if (status.scanning || status.pending) {
        emptyState('正在整理历史记录', '本机写入完成后，记录会自动显示在这里。');
      } else {
        emptyState('暂无归档记录', status.enabled ? '访问网页后，新的记录会显示在这里。' : '归档已暂停，可在设置中恢复。',
          status.enabled ? () => $('rescan').click() : showPreferences, status.enabled ? '检查补录' : '归档设置');
      }
    } else if (cursor) {
      $('more').hidden = false;
    } else {
      $('end').textContent = '共 ' + countText(rows.size) + '记录';
      $('end').hidden = false;
    }
  } catch (e) {
    if (version !== revision) return;
    if (replace) { cursor = ''; clearRows(); }
    phase = 'error';
    if (hasQuery() && isQueryError(e.message)) {
      searchError(e.message + (rows.size ? ' 下方仅显示部分结果。' : ''));
    } else {
      emptyState('读取失败', e.message, loadPage, '重试');
    }
  } finally {
    if (version === revision) {
      busy = false;
      if (localClient) $('bulk').inert = $('results').inert = false;
      $('loading').hidden = true;
      if (pendingMove) {
        const move = pendingMove;
        pendingMove = null;
        if (document.activeElement === searchBox && phase !== 'error') moveKeyboardResult(move);
      }
      if (firstPage) searchPhase(phase);
    }
  }
}
$('more').onclick = loadPage;
new IntersectionObserver(entries => {
  if (entries[0].isIntersecting && !$('more').hidden && rows.size < 800 && cursor) loadPage();
}, {rootMargin: '360px'}).observe($('more'));

// Selection and context actions
function selectionState() {
  const any = selected.size > 0;
  const includesBookmark = any && [...selected].some(id => rows.get(id)?.kind === 'bookmark');
  $('bulk').hidden = !any;
  $('selectedCount').textContent = any ? '已选 ' + countText(selected.size) : '';
  $('selectLoaded').disabled = !rows.size;
  $('selectLoaded').checked = !!rows.size && selected.size === rows.size;
  $('selectLoaded').indeterminate = !!selected.size && selected.size < rows.size;
  $('openSelected').disabled = $('saveSelected').disabled = $('cancelSelection').disabled = !any;
  const readOnly = includesBookmark && !status?.syncDeleteBookmarks;
  $('deleteSelected').disabled = !any || readOnly;
  $('deleteSelected').title = readOnly ? '书签只读。取消勾选书签或在归档设置中开启同步删除书签。' : '删除选中';
}
function selectAll(checked) {
  selected.clear();
  for (const check of $('results').querySelectorAll('input')) {
    check.checked = checked;
    if (checked) selected.add(check.closest('.entry').dataset.id);
  }
  selectionState();
}
$('results').onchange = event => {
  const id = event.target.closest('.entry').dataset.id;
  if (event.target.checked) selected.add(id);
  else selected.delete(id);
  selectionState();
};
$('selectLoaded').onchange = event => selectAll(event.target.checked);
$('cancelSelection').onclick = () => selectAll(false);
$('openSelected').onclick = () => act($('openSelected'), async () => {
  const urls = [...selected].map(id => webLink(rows.get(id).url)).filter(Boolean);
  if (!urls.length) return notify('仅支持直接打开 HTTP 和 HTTPS 网页。', true);
  if (urls.length > 8 && !confirm('将在后台打开 ' + urls.length + ' 个标签页，继续吗？')) return;
  let skipped = selected.size - urls.length;
  for (const url of urls) {
    try { await chrome.tabs.create({url, active: false}); } catch { skipped++; }
  }
  notify(skipped ? '有 ' + countText(skipped) + '链接无法直接打开。' : '已在新标签页打开所选网页。');
}).finally(selectionState);
let menuRow, menuAnchor, menuScrollY;
function closeMenu(returnFocus = false) {
  $('menu').hidden = true;
  menuAnchor?.setAttribute('aria-expanded', 'false');
  if (returnFocus) menuAnchor?.focus({preventScroll: true});
  menuRow = menuAnchor = null;
}
function openMenu(entry, x, y) {
  closeMenu();
  menuScrollY = scrollY;
  menuRow = rows.get(entry.dataset.id);
  menuAnchor = entry.querySelector('button');
  menuAnchor.setAttribute('aria-expanded', 'true');
  const menu = $('menu');
  const remove = menu.querySelector('[data-action=delete]');
  const bookmark = menuRow.kind === 'bookmark';
  remove.hidden = !localClient || (bookmark && !status.syncDeleteBookmarks);
  $('deleteLabel').textContent = bookmark ? '删除 Edge 书签'
    : status.syncDeleteHistory ? '删除归档及 Edge 历史' : '删除此条记录';
  remove.title = bookmark ? '立即从 Edge 收藏夹删除此书签' : status.syncDeleteHistory
    ? '立即删除这条归档，并同步删除 Edge 中对应的单次访问' : '立即从本机归档删除此条记录，不影响 Edge 历史';
  menu.querySelector('[data-action=domain]').disabled = !menuRow.domain;
  menu.hidden = false;
  const rect = menuAnchor.getBoundingClientRect();
  const left = x ?? rect.right - menu.offsetWidth;
  let top = y ?? rect.bottom + 4;
  if (top + menu.offsetHeight > innerHeight - 8) top = (y ?? rect.top) - menu.offsetHeight - 4;
  menu.style.left = Math.max(6, Math.min(innerWidth - menu.offsetWidth - 10, left)) + 'px';
  menu.style.top = Math.max(6, top) + 'px';
  menu.querySelector('button:enabled').focus({preventScroll: true});
}
$('results').onclick = event => {
  const button = event.target.closest('button');
  if (button) {
    if (menuAnchor === button) closeMenu();
    else openMenu(button.closest('.entry'));
  }
};
$('results').oncontextmenu = event => {
  const entry = event.target.closest('.entry');
  if (entry && !event.shiftKey) { event.preventDefault(); openMenu(entry, event.clientX, event.clientY); }
};
$('menu').onclick = event => {
  const button = event.target.closest('button');
  const action = button?.dataset.action;
  if (!action || !menuRow) return;
  const r = menuRow;
  closeMenu(true);
  if (action === 'copy') return copy(r.url);
  // A menu command always targets just this visit, regardless of other checks.
  if (action === 'delete') {
    return act(button, () => deleteSelection(deletionRequest([r.id])));
  }
  exact = {[action]: r[action]};
  period = 'all';
  if (localClient && action === 'url') scope = 'history';
  $('device').value = $('bookmarkFolder').value = '';
  clearKeywords();
  reload();
};
document.addEventListener('pointerdown', event => {
  if (menuRow && !$('menu').contains(event.target) && !menuAnchor.contains(event.target)) closeMenu();
});
// A queued scroll event from bringing the row into view can arrive after the click.
window.addEventListener('scroll', () => { if (menuRow && scrollY !== menuScrollY) closeMenu(); }, {passive: true});

// Only the extension has a writable archive. Never send visit IDs or titles
// to another page. Each page reconciles its own selection against fresh rows.
let deletionPending = false, pendingDelete = null;
const deletionChannel = localClient ? new BroadcastChannel('archive-deletions') : null;
if (localClient) {
  deletionChannel.onmessage = () => {
    closeStaleActions();
    refresh();
  };
}
function closeStaleActions() {
  closeMenu();
  if ($('download').open) {
    exportJob = null;
    $('download').close();
    notify('归档已更新，请重新选择要导出的记录。');
  }
  if ($('deleteDialog').open && !$('confirmDelete').disabled) {
    $('deleteDialog').close();
    notify('归档已更新，请重新确认要删除的记录。');
  }
}
async function refreshAfterDeletion(deleted) {
  deletionPending = true;
  if (deleted) deletionChannel.postMessage('refresh');
  await refresh();
}
function deletionRequest(selection) {
  if (!localClient || !selection.length) return null;
  const ids = [], bookmarks = [];
  for (const id of selection) {
    const row = rows.get(id);
    if (!row) return null;
    if (row.kind === 'bookmark') {
      if (!status.syncDeleteBookmarks) return null;
      const {url,title,time,parentId} = row;
      bookmarks.push({id,url,title,time,parentId});
    } else ids.push(id);
  }
  return {ids, bookmarks, syncDeleteHistory:status.syncDeleteHistory === true};
}
async function deleteSelection(request, dialog) {
  if (!request) return;
  const result = await send('deleteItems', request);
  dialog?.close();
  if (request.bookmarks.length) await (await localClient).refreshBookmarks();
  await refreshAfterDeletion(result.deleted);
  const messages = [];
  if (result.deleted) messages.push('已删除本机归档 ' + countText(result.deleted));
  if (result.edgeVisits) messages.push('已删除 Edge 历史 ' + countText(result.edgeVisits));
  if (result.bookmarks) messages.push('已删除 Edge 书签 ' + countText(result.bookmarks));
  if (result.archiveOnly) messages.push(countText(result.archiveOnly) + '未匹配本机 Edge 访问，仅删除归档');
  if (result.ambiguous) messages.push(countText(result.ambiguous) + '无法唯一匹配，已跳过');
  if (result.failed) messages.push(countText(result.failed) + '未能删除，请刷新后重试');
  notify(messages.length ? messages.join('。') + '。' : '所选记录已不在本机归档中。',
    !!(result.ambiguous || result.failed));
}
$('deleteSelected').onclick = () => {
  const ids = [...selected];
  pendingDelete = deletionRequest(ids);
  if (!pendingDelete) return;
  const visits = pendingDelete.ids.length, bookmarks = pendingDelete.bookmarks.length;
  const syncHistory = visits && pendingDelete.syncDeleteHistory;
  $('deleteTitle').textContent = '确认删除选中的 ' + countText(ids.length) + '记录？';
  const details = [];
  if (bookmarks) details.push('从 Edge 收藏夹删除 ' + countText(bookmarks) + '书签。');
  if (visits) details.push('从本机归档删除 ' + countText(visits) + '历史。' +
    (syncHistory ? '同时删除 Edge 中对应的单次访问，无法唯一匹配时会跳过。' : '保留 Edge 原始历史。'));
  if (bookmarks || syncHistory) details.push('如果 Edge 已开启同步，更改可能传到其他设备。');
  if (visits) details.push('保留归档目录中的文件和已有备份。删除后，同一次访问不会自动补录。');
  $('deleteNote').textContent = details.join('\n');
  const record = $('deleteRecord');
  const single = ids.length === 1 ? rows.get(ids[0]) : null;
  record.hidden = !single;
  record.textContent = single ? visitLabel(new Date(single.time)) + ' · ' + (single.title || single.url) : '';
  $('deleteDialog').showModal();
};
$('deleteDialog').onclose = () => {
  if ($('deleteDialog').open) return;
  pendingDelete = null;
  $('deleteRecord').textContent = '';
};
$('deleteDialog').oncancel = event => {
  if ($('confirmDelete').disabled) event.preventDefault();
};
$('confirmDelete').onclick = () => act($('confirmDelete'), async () => {
  if (!pendingDelete || !$('deleteDialog').open) return;
  $('cancelDelete').disabled = true;
  try {
    await deleteSelection(pendingDelete, $('deleteDialog'));
  } finally {
    $('cancelDelete').disabled = false;
  }
});


// Preview the entire archive, independent of selection, scope and filters.
const mergeDialog = $('mergeHistoryDialog'), mergeConfirm = $('confirmMergeHistory');
const mergeCancel = $('cancelMergeHistory'), mergeSummary = $('mergeHistorySummary');
let mergePreview = null, previewRequest = 0;
function mergeError(error) {
  mergePreview = null;
  mergeSummary.textContent = error.message || '无法合并历史，请重试。';
  mergeConfirm.hidden = $('mergeHistoryWarning').hidden = true;
  $('retryMergeHistory').hidden = false;
  mergeCancel.textContent = '关闭';
}
async function previewMerge() {
  if (!localClient) return;
  if ($('syncMergeHistory').checked !== $('syncMergeHistory').defaultChecked) {
    return notify('请先保存合并历史的同步设置，再重新打开归档设置预览。',true);
  }
  const request = ++previewRequest;
  mergePreview = null;
  mergeSummary.textContent = '正在统计本机归档中的重复访问…';
  $('mergeEdgeNote').textContent = '';
  mergeConfirm.hidden = $('retryMergeHistory').hidden = $('mergeHistoryWarning').hidden = true;
  mergeCancel.textContent = '取消';
  if (!mergeDialog.open) mergeDialog.showModal();
  try {
    const {preview} = await send('previewHistoryMerge');
    if (!mergeDialog.open || request !== previewRequest) return;
    if (!preview.removed) {
      mergeSummary.textContent = preview.total ? '未发现重复网址，无需合并。' : '本机还没有归档历史。';
      mergeCancel.textContent = '关闭';
      return;
    }
    mergePreview = preview;
    const note = $('mergeEdgeNote');
    note.classList.toggle('danger',preview.syncMergeHistory);
    note.textContent = preview.syncMergeHistory
      ? '已开启同步删除。确认后还会核对 ' + countText(preview.candidates) +
        '本机旧访问，匹配成功才从 Edge 删除。保留每个网址在 Edge 中的最新访问。Edge 同步可能影响其他设备。'
      : '不会修改 Edge 原始历史、书签、归档目录或已有备份。';
    mergeSummary.textContent = '共 ' + countText(preview.total) + '，合并后保留 ' +
      countText(preview.remaining) + '，将移除 ' + countText(preview.removed) + '较早的访问记录。';
    mergeConfirm.hidden = $('mergeHistoryWarning').hidden = false;
  } catch (error) {
    if (request === previewRequest && mergeDialog.open) mergeError(error);
  }
}
$('mergeHistory').onclick = $('retryMergeHistory').onclick = previewMerge;
mergeDialog.oncancel = event => {
  if (mergeConfirm.disabled) event.preventDefault();
};
mergeConfirm.onclick = () => act(mergeConfirm, async () => {
  if (!mergeDialog.open || !mergePreview) return;
  mergeCancel.disabled = true;
  mergeSummary.textContent = '正在合并历史…';
  try {
    const {removed} = await send('mergeHistory', {preview:mergePreview});
    mergeDialog.close();
    await refreshAfterDeletion(removed);
    notify('已合并历史，移除 ' + countText(removed) + '较早的访问记录。' +
      (mergePreview.syncMergeHistory && mergePreview.candidates ? '可在归档设置中查看 Edge 同步进度。' : ''));
  } catch (error) {
    mergeError(error);
  } finally {
    mergeCancel.disabled = false;
    mergePreview = null;
  }
});

// CSV uses UTF-8 with BOM. Escape quotes and neutralize spreadsheet formulas.
function cell(text) {
  let s = String(text ?? '');
  if (/^[\s\u0000-\u001f]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(s)) s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
}
const csvRow = fields => fields.map(cell).join(',') + '\r\n';
function csvBatch(batch) {
  return batch.map(r => csvRow([
    r.time ? timestamp(r.time) : '', r.time ? new Date(r.time).toISOString() : '', r.title, r.url, r.domain,
    r.device, r.kind === 'bookmark' ? 'Edge 收藏夹' : r.isLocal === false ? 'Edge 同步' : '本机',
    r.transition, r.kind === 'bookmark' ? '书签' : '历史', r.folder, r.id
  ])).join('');
}
let exportJob;
function requestExport(selection) {
  if (!selection && searchTimer) reload();
  const picked = selection ? [...rows.values()].filter(r => selected.has(r.id)) : null;
  exportJob = {picked, filters: {...query}, deletionVersion: status.deletionVersion};
  const types = scope === 'all' ? '历史和书签' : scopeNames[scope];
  $('exportSummary').textContent = picked ? '导出选中的 ' + countText(picked.length) + '记录。' :
    '导出' + (isFiltered(query) ? '符合当前筛选条件的' : '全部') + types + '，包括尚未加载的结果。';
  $('confirmExport').disabled = false;
  $('exportProgress').hidden = true;
  $('download').showModal();
}
$('export').onclick = () => requestExport(false);
$('saveSelected').onclick = () => requestExport(true);
$('download').onclose = () => { if (!$('download').open) exportJob = null; };
$('confirmExport').onclick = async () => {
  const job = exportJob;
  const button = $('confirmExport');
  button.disabled = true;
  $('exportProgress').hidden = false;
  $('exportProgress').textContent = '正在读取记录…';
  try {
    const parts = ['\ufeff', csvRow(['访问或收藏时间（本机时区）', 'UTC 时间', '标题', '网址', '域名', '归档设备', '来源', '访问方式', '类型', '书签文件夹', '记录标识'])];
    let next = '', total = 0;
    do {
      const result = job.picked ? {rows: job.picked} :
        await send('search', {...job.filters, limit: 200, cursor: next});
      if (!$('download').open || exportJob !== job) return;
      if (result.cursor && result.cursor === next) throw new Error('导出进度没有更新，请重试。');
      if (result.rows.length) parts.push(new Blob([csvBatch(result.rows)]));
      total += result.rows.length;
      $('exportProgress').textContent = '已整理 ' + countText(total) + '记录';
      next = result.cursor;
    } while (next);
    if (!total) throw new Error('当前没有可导出的记录。');
    // A background tab may not yet have received the deletion notification.
    if (localClient) {
      const current = await send('status');
      if (!$('download').open || exportJob !== job) return;
      if (job.deletionVersion !== current.deletionVersion) {
        closeStaleActions();
        return refresh();
      }
    }
    const url = URL.createObjectURL(new Blob(parts, {type: 'text/csv;charset=utf-8'}));
    const link = el('a');
    link.download = 'Edge历史与书签-' + dayKey(new Date()) + '.csv';
    link.href = url;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    $('download').close();
    notify('已生成含 ' + countText(total) + '记录的 CSV 文件。');
  } catch (e) {
    if (job !== exportJob) return;
    if (isQueryError(e.message)) searchError(e.message);
    button.disabled = false;
    $('exportProgress').textContent = e.message;
  }
};

// Small screens use a dismissible navigation panel.
function closeNav() {
  $('sidebar').classList.remove('show');
  $('scrim').hidden = true;
  $('content').inert = false;
  $('navOpen').setAttribute('aria-expanded', 'false');
}
$('navOpen').onclick = () => {
  $('sidebar').classList.add('show');
  $('scrim').hidden = false;
  $('content').inert = true;
  $('navOpen').setAttribute('aria-expanded', 'true');
  $('navClose').focus();
};
$('scrim').onclick = $('navClose').onclick = closeNav;
window.addEventListener('resize', () => {
  if (innerWidth > 840) closeNav();
  closeMenu();
});
document.addEventListener('keydown', event => {
  if ($('app').hidden || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
  if ((event.altKey || event.ctrlKey || event.metaKey) &&
      (event.target === document.body || $('results').contains(event.target))) {
    const direction = shortcuts.direction(event);
    if (direction) {
      const from = event.target.closest('.entry')?.querySelector('a.record[href]');
      event.preventDefault();
      searchBox.focus({preventScroll:true});
      moveKeyboardResult(direction,from);
      return;
    }
  }
  if (event.key === 'Escape') {
    if (menuRow) closeMenu(true);
    else if (!$('scrim').hidden) { closeNav(); $('navOpen').focus(); }
    else if (selected.size) { event.preventDefault(); selectAll(false); }
  }
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.matches('input,select,textarea')) {
    event.preventDefault();
    closeMenu();
    closeNav();
    $('search').focus();
  }
});

// Address-bar searches are local. Use the same mode and scope as the
// suggestions, without changing the user's saved view or search preference.
async function takeOmniboxQuery() {
  const token = /^#omnibox=([a-f0-9-]{36})$/.exec(location.hash)?.[1];
  if (!localClient || !token) return;
  history.replaceState(null,'',location.pathname);
  const key = 'omnibox:' + token;
  const data = await chrome.storage.session.get(key);
  await chrome.storage.session.remove(key);
  if (typeof data[key] !== 'string') return;
  smart.close();
  scope = 'all';
  mode = 'fuzzy';
  clauses = [];
  exact = {};
  period = 'all';
  $('device').value = $('bookmarkFolder').value = '';
  searchBox.value = data[key];
  paintMode();
  if (status?.connected) reload();
}
function handoffFailed() {
  notify('未能读取地址栏中的搜索词，请在此页重新输入。',true);
}
window.addEventListener('hashchange',()=>takeOmniboxQuery().catch(handoffFailed));
Promise.all([smart?.ready,loadBookmarkPriority(),takeOmniboxQuery().catch(handoffFailed)]).then(()=>refresh());
