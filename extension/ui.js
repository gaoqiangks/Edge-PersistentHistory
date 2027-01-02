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
function stateTitle(s) {
  if (!s.connected) return '本机归档不可用';
  if (!s.enabled) return '归档已暂停';
  if (s.waiting) return '归档目录待授权';
  if (s.warning) return '归档需要检查';
  if (s.scanning) return '正在检查补录';
  return '自动归档已开启';
}
const deletionOptions = ['syncDeleteBookmarks','syncDeleteHistory','syncMergeHistory','syncRepeatHistory'];

const delayKey = 'archive-search-delay', defaultDelay = 500;
function validDelay(value) {
  return Number.isInteger(value) && value >= 0 && value <= 3000;
}
function readDelay() {
  try {
    const saved = localStorage.getItem(delayKey);
    if (saved?.trim() && validDelay(Number(saved))) return Number(saved);
  } catch {}
  return defaultDelay;
}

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
  return visitFormat;
}
function visitLabel(date) {
  return visitDay(dayKey(date)) + ' ' + visitClock(date);
}
function loadVisitFormat() {
  let value;
  try { value = JSON.parse(localStorage.getItem(dateTimeKey)); } catch { /* restore defaults */ }
  return applyVisitFormat(value);
}
loadVisitFormat();

// Change already rendered matches without a new request or touching history.
const colorKey = 'archive-highlight-color', defaultColor = '#ffeb3b';
function setHighlight(color) {
  color = /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : defaultColor;
  // Choose the higher-contrast foreground for custom dark and light colors.
  const [r, g, b] = color.slice(1).match(/../g).map(pair => {
    const v = parseInt(pair, 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  document.documentElement.style.setProperty('--hit-bg', color);
  document.documentElement.style.setProperty('--hit-text', light > 0.179 ? '#000' : '#fff');
  return color;
}
let initialColor;
try { initialColor = localStorage.getItem(colorKey); } catch { /* use yellow */ }
setHighlight(initialColor);

const defaultModeKey = 'archive-default-search-mode';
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

export { $, number, dayKey, timestamp, midnight, countText, el, icon, localClient, send, notify, act,
  copy, stateTitle, deletionOptions, delayKey, defaultDelay, validDelay, readDelay, dateTimeKey,
  dateFormats, timeFormats, sampleVisit, visitDay, visitClock, paintVisitTime, applyVisitFormat,
  loadVisitFormat, visitLabel, colorKey, defaultColor, setHighlight, defaultModeKey, searchModes,
  readDefaultMode };
