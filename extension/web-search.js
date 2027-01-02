// Web navigation is independent of optional network suggestions. Never submit
// local results, pinned filters, or the contents of other open tabs.
import {addressForInput} from './address.js';

const engines = {
  default: {label:'跟随 Edge'},
  bing: {label:'Bing', template:'https://www.bing.com/search?q=%s'},
  google: {label:'Google', template:'https://www.google.com/search?q=%s'},
  baidu: {label:'百度', template:'https://www.baidu.com/s?wd=%s'},
  duckduckgo: {label:'DuckDuckGo', template:'https://duckduckgo.com/?q=%s'},
  custom: {label:'自定义'}
};
const key = 'archive-web-search';
const defaults = {enabled:true, engine:'default', target:'current', template:''};

// The replacement must never control the scheme, credentials, host or port.
export function searchUrl(template, text) {
  const invalid = new Error('请输入有效的 HTTPS 搜索网址，在域名后的路径或参数中放置一个 %s。');
  if (typeof template !== 'string' || template.length > 4096 ||
      template.split('%s').length !== 2 || /[\s\\]/.test(template)) throw invalid;
  const authority = /^https:\/\/[^/?#]+(?=[/?#])/i.exec(template);
  if (!authority || authority[0].includes('%s') || authority[0].includes('@')) throw invalid;
  let url;
  try {
    url = new URL(template.replace('%s', () => encodeURIComponent(text.toWellFormed())));
  } catch { throw invalid; }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw invalid;
  return url;
}

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (!saved) return defaults;
    if (Object.hasOwn(engines,saved.engine) && ['current','new'].includes(saved.target) &&
        typeof saved.enabled === 'boolean' && typeof saved.template === 'string') return saved;
  } catch { /* Never switch a broken configuration to an unintended provider. */ }
  return {...defaults,enabled:false};
}

function persist(next) {
  try { localStorage.setItem(key,JSON.stringify(next)); }
  catch { throw new Error('无法保存网络搜索设置，请检查本地存储。'); }
}

export function bindWebSettings(showSection) {
  const $ = id => document.getElementById(id);
  const enabled = $('webEnabled'), engine = $('webEngine'), target = $('webTarget'), template = $('webTemplate');
  for (const [id,provider] of Object.entries(engines)) engine.add(new Option(provider.label,id));
  template.placeholder = engines.google.template;
  $('webSettings').hidden = false;
  let settings = readSettings(), editing = false;
  function showFields() {
    $('webOptions').hidden = !enabled.checked;
    const custom = enabled.checked && engine.value === 'custom';
    $('customEngine').hidden = !custom;
    template.disabled = !custom;
    template.setCustomValidity('');
  }
  function openSettings() {
    editing = false;
    enabled.checked = settings.enabled;
    engine.value = settings.engine;
    target.value = settings.target;
    template.value = settings.template;
    showFields();
  }
  function draft() {
    if (!editing) return settings;
    if (!enabled.checked) return {...settings,enabled:false};
    const next = {enabled:true,engine:engine.value,target:target.value,template:template.value.trim()};
    if (next.engine === 'custom') {
      try { searchUrl(next.template,'test'); }
      catch (error) {
        template.setCustomValidity(error.message);
        showSection('search');
        template.reportValidity();
        return null;
      }
    } else next.template = settings.template;
    return next;
  }
  $('webSettings').addEventListener('input', () => { editing = true; });
  enabled.onchange = engine.onchange = showFields;
  template.oninput = () => template.setCustomValidity('');
  window.addEventListener('storage',event => {
    if (event.key !== key && event.key !== null) return;
    settings = readSettings();
    if (!editing) openSettings();
  });
  openSettings();
  return {draft, persist(next) {
    if (editing) persist(next);
  }, custom() {
    editing = true;
    engine.value = 'custom';
    showFields();
    template.focus();
  }};
}

export function bindWebSearch({notify, showPreferences, shortcuts}) {
  const $ = id => document.getElementById(id);
  const search = $('search'), quick = $('quickEngine'), submit = $('webSubmit');
  const hint = $('webHint');
  for (const [id,provider] of Object.entries(engines)) {
    quick.add(new Option(provider.label,id));
  }
  $('webHelp').hidden = false;
  let settings = readSettings();
  function paint() {
    quick.value = settings.engine;
    $('webActions').hidden = !settings.enabled;
    hint.hidden = false;
    const suggestion = $('suggestionList').querySelector('[aria-selected=true]');
    if (suggestion) {
      hint.textContent = (suggestion.dataset.url ? 'Enter 打开所选网页' : 'Enter 搜索所选文字') +
        ' · ↑↓ 切换 · Esc 收起建议';
      return;
    }
    if ($('results').querySelector('.keyboard-active a.record')) {
      hint.textContent = shortcuts.hint + ' 切换 · Enter 打开 · Ctrl+Enter 新标签页 · Esc 取消';
      return;
    }
    const navigation = search.value.trim() ? ' · Tab 首条 · ↑↓ 切换' : ' · ↑↓ 选择结果';
    if (!settings.enabled) {
      hint.textContent = '仅搜索本机 · Enter 立即搜索' + navigation;
      return;
    }
    const label = settings.engine === 'default' ? 'Edge 默认引擎' :
      settings.engine === 'custom' ? customLabel(settings.template) : engines[settings.engine].label;
    const address = addressForInput(search.value);
    const action = address ? 'Enter 打开 ' + new URL(address).host :
      address === null ? '请检查网址 · Enter 只搜索本机' : 'Enter 使用 ' + label + ' 搜索';
    hint.textContent = action + (address !== null && settings.target === 'new' ? '（新标签页）' : '') +
      navigation;
    quick.title = '切换网络搜索引擎，选择后自动保存';
    submit.title = '使用 ' + label + ' 搜索输入的文字';
    submit.setAttribute('aria-label',submit.title);
  }
  function customLabel(value) {
    try { return searchUrl(value,'test').hostname; }
    catch { return '自定义引擎'; }
  }
  quick.onchange = () => {
    const id = quick.value;
    quick.value = settings.engine;
    if (id === 'custom' && !settings.template) return showPreferences('custom');
    try {
      const next = {...settings,engine:id};
      persist(next);
      settings = next;
      paint();
    } catch (error) { notify(error.message,true); }
    search.focus({preventScroll:true});
  };
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    settings = readSettings();
    paint();
  });

  async function openUrl(url, newTab) {
    if (newTab || settings.target === 'new') await chrome.tabs.create({url,active:true});
    else location.assign(url);
  }
  async function run(newTab, forceSearch = false, value = search.value, openAddress = openUrl) {
    const text = value.trimStart();
    if (!settings.enabled || !text) { search.focus(); return; }
    try {
      if (!forceSearch) {
        const destination = addressForInput(text);
        if (destination === null) {
          notify('网址无效或协议不受支持，已保留本机搜索结果。',true);
          return;
        }
        if (destination) return await openAddress(destination,newTab);
      }
      if (settings.engine === 'default') {
        if (!chrome.search?.query) throw new Error('当前浏览器不支持默认引擎，请在搜索框右侧选择其他引擎。');
        const separate = newTab || settings.target === 'new';
        await chrome.search.query({text, disposition:separate ? 'NEW_TAB' : 'CURRENT_TAB'});
        return;
      }
      const url = searchUrl(engines[settings.engine].template || settings.template,text).href;
      await openUrl(url,newTab);
    } catch (error) {
      notify('无法启动网络搜索。' + error.message,true);
    }
  }
  submit.onclick = event => run(event.ctrlKey || event.metaKey,true);
  paint();
  return {
    get enabled() { return settings.enabled; },
    get label() {
      return settings.engine === 'default' ? 'Edge 默认引擎' :
        settings.engine === 'custom' ? customLabel(settings.template) : engines[settings.engine].label;
    },
    run,openUrl,paint
  };
}
