import {suggestionOrigin} from './smart-remote.js';

const defaults = {
  smartMode:true, suggestionLimit:10,
  historySuggestions:true, bookmarkSuggestions:true, addressSuggestions:true, webSuggestions:true,
  tabSearch:false, remoteSuggestions:false, inlineEnabled:true, preferTab:true
};
const grants = {
  tabSearch:{permissions:['tabs']},
  remoteSuggestions:{origins:[suggestionOrigin]}
};

export function bindSmartSettings(changed = ()=>{}) {
  const $ = id => document.getElementById(id);
  const prefs = {...defaults};
  const status = $('smartStatus');
  const limit = $('suggestionLimit');
  const keys = Object.keys(defaults);
  const valid = n => Number.isInteger(n) && n >= 1 && n <= 20;
  const paint = () => {
    if (!limit) return changed();
    for (const key of keys) if (key !== 'suggestionLimit') $(key).checked = prefs[key];
    limit.value = prefs.suggestionLimit;
    $('smartOptions').hidden = !prefs.smartMode;
    $('inlineEnabled').disabled = !prefs.addressSuggestions;
    $('preferTab').disabled = !prefs.tabSearch;
    $('smartSettings').hidden = false;
    changed();
  };
  const message = (text,error=false) => {
    status.textContent = text;
    status.classList.toggle('danger',error);
  };
  let revision = 0;
  async function load() {
    const version = ++revision;
    const values = await chrome.storage.local.get(defaults).catch(()=>defaults);
    for (const key of Object.keys(grants)) {
      if (values[key] === true && !await chrome.permissions.contains(grants[key]).catch(()=>false)) {
        values[key] = false;
      }
    }
    if (version !== revision) return;
    for (const key of keys) {
      const ok = key === 'suggestionLimit' ? valid(values[key]) : typeof values[key] === 'boolean';
      prefs[key] = ok ? values[key] : defaults[key];
    }
    paint();
  }
  chrome.storage.onChanged.addListener((changes,area)=>{
    if (area === 'local' && keys.some(k=>k in changes)) load();
  });
  chrome.permissions.onRemoved.addListener(removed=>{
    const revoke = {};
    if (removed.permissions?.includes('tabs')) revoke.tabSearch = false;
    if (removed.origins?.includes(suggestionOrigin)) revoke.remoteSuggestions = false;
    if (Object.keys(revoke).length) {
      Object.assign(prefs,revoke);
      paint();
      chrome.storage.local.set(revoke).catch(()=>{});
    }
  });
  for (const key of keys) {
    const control = $(key);
    if (!control) continue;
    control.onchange = async () => {
      const value = control === limit ? limit.valueAsNumber : control.checked;
      const grant = grants[key];
      if (control === limit && !valid(value)) {
        limit.value = prefs.suggestionLimit;
        return message('建议数量应为 1 到 20 的整数。',true);
      }
      control.disabled = true;
      try {
        // Optional capabilities are requested only from the user's checkbox action.
        if (grant && value && !await chrome.permissions.request(grant)) {
          return message('未获授权，已保持关闭。本机搜索仍然可用。',true);
        }
        if (grant && !value) {
          prefs[key] = false;
          paint();
          await chrome.permissions.remove(grant);
        }
        await chrome.storage.local.set({[key]:value});
        message('智能地址栏设置已保存。');
      } catch {
        message('未能更改设置，请检查扩展权限后再试。',true);
      } finally {
        control.disabled = false;
        await load();
      }
    };
  }
  if (limit) limit.onkeydown = event=>{
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      limit.blur();
    }
  };
  return {prefs,ready:load()};
}
