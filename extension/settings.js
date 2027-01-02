import {initNavigation, goSection} from './settings-nav.js';
import {bindResultShortcuts} from './result-shortcuts.js';
import {bindSmartSettings} from './smart-settings.js';
import {bindWebSettings} from './web-search.js';
import { $, number, dayKey, timestamp, countText, el, icon, localClient, send, notify, act, copy,
  stateTitle, deletionOptions, delayKey, defaultDelay, readDelay, dateTimeKey, dateFormats, timeFormats,
  sampleVisit, visitDay, visitClock, paintVisitTime, applyVisitFormat, loadVisitFormat, colorKey,
  defaultColor, setHighlight, defaultModeKey, readDefaultMode } from './ui.js';

let status, poll, statusVersion = 0;
let source, tabId;
const web = bindWebSettings(goSection);
const smart = bindSmartSettings();
bindResultShortcuts();
const deletionChannel = new BroadcastChannel('archive-deletions');

function showSection(section) {
  goSection(section === 'custom' ? 'search' : section);
  if (section === 'custom') web.custom();
  if (section === 'smart') $('smartSourcesTitle').focus({preventScroll:true});
}
async function finish() {
  if (source != null) await send('returnToLibrary',{source}).catch(()=>{});
  window.close();
}
$('preferences').querySelector('footer [data-close]').onclick = finish;
$('cancelMergeHistory').onclick = () => $('mergeHistoryDialog').close();

const sidebarKey = 'archive-sidebar-visible';
function showSidebarPreference() {
  try { $('showSidebar').checked = localStorage.getItem(sidebarKey) !== 'false'; } catch {}
}
$('showSidebar').onchange = () => {
  try { localStorage.setItem(sidebarKey,String($('showSidebar').checked)); }
  catch {
    $('showSidebar').checked = !$('showSidebar').checked;
    notify('无法保存侧栏设置，请检查浏览器的本地存储。',true);
  }
};
showSidebarPreference();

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
const defaultModeSelect = $('defaultSearchMode');
defaultModeSelect.value = readDefaultMode();
defaultModeSelect.onchange = () => {
  try { localStorage.setItem(defaultModeKey,defaultModeSelect.value); }
  catch {
    defaultModeSelect.value = readDefaultMode();
    return notify('未能保存默认搜索方式。',true);
  }
  if (source != null) chrome.runtime.sendMessage({op:'applyDefault',target:source}).catch(()=>{});
};

$('bookmarkPriority').hidden = false;
$('preferBookmarks').onchange = () => act($('preferBookmarks'), async () => {
  const enabled = $('preferBookmarks').checked;
  try { await chrome.storage.local.set({preferBookmarks:enabled}); }
  catch {
    $('preferBookmarks').checked = !enabled;
    notify('未能保存书签优先设置，请重试。',true);
  }
});

for (const format of dateFormats) {
  $('dateFormat').add(new Option(visitDay(dayKey(sampleVisit), format), format));
}
for (const format of timeFormats) {
  const label = format.startsWith('hh') ? '12 小时制' : '24 小时制';
  $('timeFormat').add(new Option(visitClock(sampleVisit, format) + ' · ' + label, format));
}
function previewDate(visitFormat) {
  $('dateFormat').value = visitFormat.date;
  $('timeFormat').value = visitFormat.time;
  $('dateTimeInline').checked = visitFormat.inline;
  paintVisitTime($('dateTimePreview'), sampleVisit);
}
function saveVisitFormat(value) {
  const visitFormat = applyVisitFormat(value);
  previewDate(visitFormat);
  try { localStorage.setItem(dateTimeKey,JSON.stringify(visitFormat)); }
  catch { notify('未能保存日期和时间格式。',true); }
}
previewDate(loadVisitFormat());
for (const id of ['dateFormat', 'timeFormat', 'dateTimeInline']) {
  $(id).onchange = () => saveVisitFormat({
    date: $('dateFormat').value, time: $('timeFormat').value, inline: $('dateTimeInline').checked
  });
}
$('dateTimeReset').onclick = () => saveVisitFormat(null);

for (const [color, name] of [[defaultColor, '黄色'], ['#99efbb', '绿色'], ['#9fddff', '蓝色'],
                             ['#ffc2d7', '粉色'], ['#e0c0ff', '紫色']]) {
  const button = el('button');
  button.type = 'button';
  button.dataset.color = color;
  button.setAttribute('aria-label', name);
  button.title = name;
  button.style.setProperty('--swatch', color);
  button.onclick = () => showHighlight(color,true);
  $('highlightPresets').append(button);
}
function showHighlight(value,persist=false) {
  const color = setHighlight(value);
  if ($('highlightColor').value !== color) $('highlightColor').value = color;
  for (const button of $('highlightPresets').children) {
    button.setAttribute('aria-pressed', String(button.dataset.color === color));
  }
  if (persist) {
    try { localStorage.setItem(colorKey, color); }
    catch { notify('浏览器未允许保存，高亮颜色仅在本页生效。'); }
  }
}
showHighlight(document.documentElement.style.getPropertyValue('--hit-bg'));
$('highlightReset').onclick = () => showHighlight(defaultColor,true);
$('highlightColor').oninput = event => showHighlight(event.target.value,true);

window.addEventListener('storage', ({key,newValue}) => {
  if (key === sidebarKey || key === null) showSidebarPreference();
  if (key === focusKey || key === null) showFocusPreference();
  if (key === defaultModeKey || key === null) defaultModeSelect.value = readDefaultMode();
  if (key === dateTimeKey || key === null) previewDate(loadVisitFormat());
  if (key === colorKey || key === null) showHighlight(newValue);
  if (key === delayKey || key === null) $('delayInput').value = readDelay();
});
function saveDelay(delay) {
  try { localStorage.setItem(delayKey,String(delay)); }
  catch { throw new Error('无法保存搜索延迟，请检查浏览器的本地存储。'); }
  $('delayInput').value = delay;
}
function applyDelay(reset) {
  if (!reset && !$('delayInput').reportValidity()) return;
  const delay = reset ? defaultDelay : $('delayInput').valueAsNumber;
  try { saveDelay(delay); notify('搜索延迟已设为 ' + delay + ' 毫秒'); }
  catch (e) { notify(e.message,true); }
}
$('delayApply').onclick = () => applyDelay(false);
$('delayReset').onclick = () => applyDelay(true);
$('delayInput').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    applyDelay(false);
  }
};

// Update statistics without overwriting unsaved form fields.
function paintStatus(s) {
  $('root').textContent = s.root ? (s.waiting ? '待授权 · ' : '已连接 · ') + s.root : '仅保存在此浏览器配置中';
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
    poll = setTimeout(refreshStatus, !status.configured || status.scanning || status.pending || status.mirroring || pruning ? 1500 : 15000);
  }
}
async function refresh() {
  const version = ++statusVersion;
  clearTimeout(poll);
  const next = await send('status');
  if (version !== statusVersion) return;
  status = next;
  paintStatus(status);
  schedulePoll();
}
function refreshStatus() {
  refresh().catch(e=>{ notify(e.message,true); schedulePoll(); });
}
document.addEventListener('visibilitychange',()=>{
  if (document.hidden) clearTimeout(poll);
  else if (status) refreshStatus();
});
chrome.storage.onChanged.addListener((changes,area)=>{
  if (area !== 'local') return;
  if (changes.preferBookmarks) $('preferBookmarks').checked = changes.preferBookmarks.newValue === true;
  if (status && !document.hidden && (changes.waiting || changes.activeRoot || changes.folderSnoozeUntil)) refreshStatus();
});
function previewProfileDirectory() {
  const hint = $('profilePath');
  hint.hidden = !status?.profile || !localClient;
  if (hint.hidden) return;
  const name = $('deviceName').value.trim().replace(/^\.+/, '').trim();
  hint.textContent = name ? '目录名预览　EdgeArchive/' + name + '-' + status.profile
    : '本机配置 ID 为 ' + status.profile + '。留空时沿用此 ID 对应的唯一命名目录，否则使用纯 ID。';
}
$('deviceName').oninput = previewProfileDirectory;
function fillForm() {
  $('deleteSettings').hidden = !localClient;
  for (const key of deletionOptions) {
    $(key).defaultChecked = $(key).checked = status[key] === true;
  }
  $('shortcutStatus').textContent = '';
  $('repeatSettings').hidden = !localClient;
  $('repeatSeconds').value = String(status.repeatSeconds ?? 0);
  $('delayInput').value = readDelay();
  $('deviceName').placeholder = '例如 office-pc';
  $('deviceName').value = status.deviceName || '';
  previewProfileDirectory();
  $('exclude').value = status.exclude || '';
  $('backupDays').value = String(status.backupDays || 0);
  $('backupPath').hidden = !status.lastBackup;
  $('backupPath').textContent = '最近备份　' + timestamp(status.lastBackup);
}

$('preferencesForm').onsubmit = event => {
  event.preventDefault();
  const webDraft = web.draft();
  if (!webDraft) return;
  const invalid = event.currentTarget.querySelector('input:invalid, textarea:invalid, select:invalid');
  if (invalid) {
    goSection(invalid.closest('[data-panel]').dataset.panel);
    invalid.reportValidity();
    return;
  }
  act($('save'), async () => {
    const changes = {};
    for (const key of deletionOptions) {
      if ($(key).checked !== $(key).defaultChecked) changes[key] = $(key).checked;
    }
    for (const key of ['deviceName','exclude','repeatSeconds','backupDays']) {
      const value = ['backupDays','repeatSeconds'].includes(key) ? Number($(key).value) : $(key).value;
      if (value !== status[key]) changes[key] = value;
    }
    if (Object.keys(changes).length) {
      try { await send('configure',{...changes,enabled:status.enabled}); }
      catch (error) {
        goSection(/间隔|同步删除/.test(error.message) ? 'data' : 'archive');
        throw error;
      }
    }
    web.persist(webDraft);
    if ($('delayInput').valueAsNumber !== readDelay()) saveDelay($('delayInput').valueAsNumber);
    await finish();
  });
};
async function setEnabled(enabled) {
  await send('configure', {enabled});
  await refresh();
  notify(enabled ? '已恢复归档，将补录仍可读取的历史。' : '已暂停归档，现有记录仍可查询。');
}
$('toggle').onclick = () => act($('toggle'), () => setEnabled(!status.enabled));
$('shortcuts').onclick = () => copy('edge://extensions/shortcuts');
async function connectFolder(reconnect) {
  if (!await (await localClient).selectDirectory(reconnect)) return;
  await refresh();
  $('backupDays').value = String(status.backupDays || 0);
  notify(status.enabled ? '已连接归档目录，将自动合并已有归档。' : '已连接归档目录，恢复归档后开始合并。');
}
for (const button of [$('folder'), $('allowFolder')]) {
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
async function refreshAfterDeletion(removed) {
  if (removed) deletionChannel.postMessage('refresh');
  await refresh();
}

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

async function start() {
  const section = location.hash.slice(1);
  const [tab, options] = await Promise.all([chrome.tabs.getCurrent(),
    chrome.storage.local.get({preferBookmarks:false}),smart.ready,refresh()]);
  tabId = tab?.id;
  source = tab?.openerTabId;
  $('preferBookmarks').checked = options.preferBookmarks === true;
  fillForm();
  initNavigation();
  $('preferences').hidden = false;
  if (section === 'custom') showSection(section);
  document.body.dataset.ready = 'true';
}
const ready = start();
ready.catch(error => { $('boot').textContent = '无法打开设置。' + error.message; });
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if (sender.id !== chrome.runtime.id || sender.tab || message.op !== 'showSection') return false;
  ready.then(()=>{
    if (message.target !== tabId) return;
    source = message.source;
    showSection(message.section);
    reply({ok:true});
  }).catch(()=>reply({ok:false}));
  return true;
});
