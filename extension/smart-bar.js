import {addressForInput} from './address.js';
import {inlineCompletion, rankSuggestions} from './smart-rank.js';
import {listOpenTabs, switchToTab, faviconUrl} from './smart-tabs.js';
import {fetchSuggestions} from './smart-remote.js';
import {bindSmartSettings} from './smart-settings.js';

const $ = id => document.getElementById(id);
const kinds = {history:'历史', bookmark:'书签', tab:'标签页', address:'网址'};
const symbols = {history:'history', bookmark:'bookmark', tab:'tabs', address:'globe'};

function span(cls,text) {
  const node = document.createElement('span');
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function marked(cls,text,marks,offset = 0) {
  const node = span(cls);
  let start = 0;
  for (const [pos,size] of marks || []) {
    const end = Math.min(text.length,pos+size-offset);
    const i = Math.max(start,pos-offset);
    if (end <= i) continue;
    const bold = document.createElement('b');
    bold.textContent = text.slice(i,end);
    node.append(text.slice(start,i),bold);
    start = end;
  }
  node.append(text.slice(start));
  return node;
}
function action(cls,title,icon) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = cls;
  button.title = title;
  button.tabIndex = -1;
  button.setAttribute('aria-label',title);
  button.append(icon);
  return button;
}

export function bindSmartBar({client,web,shortcuts,filters,showPreferences,notify,icon,applyText}) {
  const input = $('search'), panel = $('smartPanel'), list = $('suggestionList');
  const note = $('suggestionNote'), tools = panel.parentElement;
  let generation = 0, localTimer, remoteTimer, controller, suffix;
  let rows = [], remote = [], items = [], manualIndex = -1, scope = 'all';
  let original = '', address = '', auto = '', truncated = false;
  const dismissed = new Set();
  const {prefs,ready} = bindSmartSettings(close);
  input.setAttribute('role','combobox');
  input.setAttribute('aria-expanded','false');
  input.setAttribute('aria-autocomplete','both');
  input.setAttribute('aria-haspopup','listbox');

  // Never use the selected suffix for local search, export or suggestions.
  function value() {
    return suffix && input.value === suffix ? original : input.value;
  }
  function revert() {
    if (suffix && input.value === suffix) input.value = original;
    suffix = '';
  }
  function close() {
    generation++;
    clearTimeout(localTimer);
    clearTimeout(remoteTimer);
    controller?.abort();
    controller = null;
    revert();
    manualIndex = -1;
    items = []; rows = []; remote = [];
    original = auto = address = '';
    truncated = false;
    dismissed.clear();
    const wasOpen = !panel.hidden;
    panel.hidden = true;
    list.replaceChildren();
    input.setAttribute('aria-expanded','false');
    input.setAttribute('aria-controls','results');
    input.removeAttribute('aria-activedescendant');
    if (wasOpen) web.paint();
  }
  function sizePanel() {
    if (panel.hidden) return;
    const bottom = tools.querySelector('.search-box').getBoundingClientRect().bottom;
    panel.style.top = (bottom-tools.getBoundingClientRect().top+5)+'px';
    panel.style.setProperty('--available',Math.max(110,innerHeight-bottom-18)+'px');
  }
  // The automatic first choice follows new results. Only explicit navigation
  // freezes the list against late local matches or network suggestions.
  function activeIndex() {
    if (manualIndex >= 0) return manualIndex;
    return items.length && web.enabled && address !== null ? 0 : -1;
  }
  function highlight() {
    const index = activeIndex();
    for (const [i,node] of Array.from(list.children).entries()) {
      node.setAttribute('aria-selected',String(i === index));
    }
    const active = list.children[index];
    if (active) {
      input.setAttribute('aria-activedescendant',active.id);
      if (active.offsetTop < list.scrollTop) list.scrollTop = active.offsetTop;
      else if (active.offsetTop+active.offsetHeight > list.scrollTop+list.clientHeight) {
        list.scrollTop = active.offsetTop+active.offsetHeight-list.clientHeight;
      }
    } else input.removeAttribute('aria-activedescendant');
    web.paint();
  }
  function renderItem(item,index) {
    const node = document.createElement('div');
    node.id = 'suggestion-'+index;
    node.className = 'smart-item';
    node.dataset.kind = item.kind;
    node.dataset.index = index;
    node.setAttribute('role','option');
    const site = span('smart-site'), main = span('smart-main');
    site.append(icon(symbols[item.kind] || 'search'));
    node.append(site,main);
    if (item.url) {
      node.dataset.url = item.url;
      const url = new URL(item.url);
      const src = faviconUrl(item.url);
      if (src) {
        const image = new Image(18,18);
        image.alt = '';
        image.onload = () => site.replaceChildren(image);
        image.src = src;
      }
      const title = marked('smart-title',item.title,item.highlights?.title);
      title.dir = 'auto';
      const addressText = url.host + (url.pathname === '/' ? '' : url.pathname);
      const urlLine = marked('smart-url',addressText,item.highlights?.url,url.protocol.length+2);
      if (item.kind === 'address') main.append(span('smart-title',item.title));
      else main.append(title,urlLine);
      node.title = item.title + '\n' + item.url;
      const tag = span('smart-kind');
      tag.append(icon(symbols[item.kind]),kinds[item.kind]);
      if (item.folder) tag.title = item.folder;
      if (item.frequency > 1) tag.title = '访问 ' + item.frequency + ' 次';
      if (item.tabId == null || item.kind === 'bookmark') node.append(tag);
      if (item.tabId != null) {
        const button = action('switch-tab','切换到此标签页',icon('switch'));
        button.append('切换到此标签页');
        node.append(button);
      }
    } else {
      main.append(span('smart-title',item.text),span('smart-url',
        item.kind === 'remote' ? '网络联想' : web.label+' 搜索'));
    }
    if (item.kind !== 'web') node.append(action('square dismiss-item','从本次建议中隐藏',icon('close')));
    return node;
  }
  function sourceEnabled(source) {
    if (source === 'history') return prefs.historySuggestions;
    if (source === 'bookmarks') return prefs.bookmarkSuggestions;
    if (source === 'tabs') return prefs.tabSearch;
    return true;
  }
  function render() {
    const limit = prefs.suggestionLimit;
    const entries = rows.filter(r=>!dismissed.has(r.url));
    const direct = (scope === 'all' && web.enabled && prefs.addressSuggestions) ? address || auto : '';
    if (direct && !dismissed.has(direct)) {
      const found = entries.findIndex(r=>r.url===direct);
      if (found >= 0) entries.unshift(...entries.splice(found,1));
      else entries.unshift({kind:'address',url:direct,title:address ? original : new URL(direct).host});
    }
    if (scope === 'all' && web.enabled && address !== null) {
      // Hiding direct URLs must not turn a typed URL into an automatic web search.
      const searches = prefs.webSuggestions && (!address || direct) ? [{kind:'web',text:original}] : [];
      for (const text of remote) if (!dismissed.has(text)) searches.push({kind:'remote',text});
      const slot = Math.min(entries.length,2,limit);
      entries.splice(slot,0,...searches.slice(0,Math.min(3,limit-slot)));
    }
    const pinned = items[manualIndex];
    items = entries.slice(0,limit);
    if (!items.length && !truncated && panel.hidden && scope === 'all') return;
    if (pinned) {
      manualIndex = items.findIndex(item => item.kind === pinned.kind &&
        (item.url || item.text) === (pinned.url || pinned.text));
    }
    list.replaceChildren(...items.map(renderItem));
    for (const button of $('smartFooter').querySelectorAll('[data-source]')) {
      button.hidden = !sourceEnabled(button.dataset.source);
      button.setAttribute('aria-pressed',String(scope === button.dataset.source));
    }
    note.hidden = !!items.length;
    note.textContent = '没有匹配建议。';
    panel.hidden = false;
    input.setAttribute('aria-expanded','true');
    input.setAttribute('aria-controls',list.id);
    sizePanel();
    list.scrollTop = 0;
    highlight();
  }
  function complete() {
    if (input.selectionStart !== original.length || input.selectionEnd !== original.length) return;
    const full = inlineCompletion(original,rows);
    if (!full) return;
    suffix = full;
    auto = addressForInput(full);
    input.value = full;
    input.setSelectionRange(original.length,full.length);
  }
  function start(source, allowCompletion) {
    const query = filters();
    const text = value();
    close();
    if (!prefs.smartMode || document.activeElement !== input || !text.trim() || text.length > 2048) return;
    scope = source || query.scope || 'all';
    if (!sourceEnabled(scope)) return;
    const {historySuggestions,bookmarkSuggestions,tabSearch} = prefs;
    const local = historySuggestions || bookmarkSuggestions || tabSearch;
    if (!local && !(web.enabled && (prefs.addressSuggestions || prefs.webSuggestions || prefs.remoteSuggestions))) return;
    original = text;
    address = addressForInput(text);
    const request = generation;
    const valid = () => request === generation && document.activeElement === input && value() === text;
    const max = prefs.suggestionLimit;
    let localReady = false;
    localTimer = setTimeout(async()=>{
      try {
        const tabs = tabSearch ? await listOpenTabs() : [];
        if (!valid()) return;
        const result = local ? await (await client).suggest({
          ...query,op:'suggest',scope,tabs,historySuggestions,bookmarkSuggestions,limit:max+6
        }) : {rows:[]};
        if (!valid()) return;
        rows = result.rows;
        truncated = !!result.truncated;
        localReady = true;
        if (allowCompletion && prefs.addressSuggestions && prefs.inlineEnabled && web.enabled && scope === 'all' &&
            query.mode !== 'regex' && !query.clauses && address === '') complete();
        render();
      } catch {
        if (valid()) close();
      }
    },source ? 0 : 95);
    if (prefs.remoteSuggestions && web.enabled && scope === 'all' && query.mode !== 'regex' &&
        !query.clauses && !query.url && !query.domain && address === '') {
      controller = new AbortController();
      const {signal} = controller;
      remoteTimer = setTimeout(async()=>{
        if (!valid() || suffix || manualIndex >= 0) return;
        const terms = await fetchSuggestions(text,signal);
        if (!valid() || suffix || manualIndex >= 0 || !terms.length) return;
        remote = terms;
        if (localReady) render();
      },420);
    }
  }
  async function open(url,newTab) {
    if (prefs.smartMode && prefs.tabSearch && prefs.preferTab && !newTab) {
      const item = (await listOpenTabs()).find(tab=>tab.url===url);
      if (item && await switchToTab(item)) return;
    }
    return web.openUrl(url,newTab);
  }
  async function activate(item,newTab,explicitSwitch=false) {
    if (!item) return;
    close();
    try {
      if (item.url) {
        if (item.tabId != null && (explicitSwitch || (!newTab && prefs.preferTab))) {
          if (await switchToTab(item)) return;
          if (explicitSwitch) return notify('这个标签页已关闭或网址已变化，请重新搜索。',true);
        }
        await open(item.url,newTab);
      } else await web.run(newTab,true,item.text);
    } catch { notify('无法打开所选建议。',true); }
  }
  function keydown(event) {
    if (event.key === 'Escape' && !panel.hidden) {
      close();
      return true;
    }
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (suffix && plain && (event.key === 'ArrowRight' || event.key === 'End')) {
      const full = suffix;
      close();
      input.value = full;
      input.setSelectionRange(full.length,full.length);
      applyText();
      return true;
    }
    const first = plain && event.key === 'Tab';
    const direction = shortcuts.direction(event);
    if (!panel.hidden && items.length && (first || direction)) {
      if (first && (manualIndex === 0 || !items.some(item=>item.url))) {
        close();
        return 'traverse';
      }
      revert();
      controller?.abort();
      const current = activeIndex();
      manualIndex = first ? items.findIndex(item=>item.url) :
        current < 0 ? (direction>0 ? 0 : items.length-1) : (current+direction+items.length)%items.length;
      highlight();
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !panel.hidden) {
      const item = items[activeIndex()];
      if (item) {
        if (!event.repeat) activate(item,event.ctrlKey || event.metaKey);
        return true;
      }
    }
    if (event.key === 'Enter' || event.key === 'Tab' || direction || event.key === 'Escape' ||
        ['ArrowLeft','Home','End'].includes(event.key)) close();
    return false;
  }
  panel.addEventListener('mousedown',e=>e.preventDefault());
  panel.addEventListener('click',event=>{
    const source = event.target.closest('[data-source]');
    if (source) return start(source.dataset.source,false);
    if (event.target.closest('#smartSettingsLink')) {
      close();
      showPreferences();
      $('smartSettings').scrollIntoView({block:'start'});
      $('smartMode').focus({preventScroll:true});
      return;
    }
    const option = event.target.closest('.smart-item');
    if (!option) return;
    const item = items[Number(option.dataset.index)];
    if (event.target.closest('.dismiss-item')) {
      dismissed.add(item.url || item.text);
      revert();
      auto = '';
      render();
      return;
    }
    activate(item,(event.ctrlKey || event.metaKey),!!event.target.closest('.switch-tab'));
  });
  input.addEventListener('click',()=>{
    if (suffix) {
      suffix = '';
      applyText();
    } else if (input.value && panel.hidden) start(null,false);
  });
  input.addEventListener('blur',close);
  $('results').addEventListener('click',event=>{
    const link = event.target.closest('a.record[href]');
    if (!link || !prefs.smartMode || !prefs.tabSearch || !prefs.preferTab ||
        event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const url = link.href;
    listOpenTabs().then(async tabs=>{
      const match = tabs.find(t=>t.url===url);
      if (!match || !await switchToTab(match)) await web.openUrl(url,true);
    }).catch(()=>notify('无法打开网页。',true));
  });
  window.addEventListener('resize',sizePanel);
  window.addEventListener('scroll',()=>{
    if (panel.hidden) return;
    if (!window.scrollY) sizePanel();
    else close();
  },{passive:true});
  document.addEventListener('visibilitychange',()=>{if (document.hidden) close();});
  return {
    ready,value,close,keydown,open,
    changed(event,composing) {
      suffix = '';
      if (composing) return close();
      start(null,!!event?.inputType?.startsWith('insert') && event.inputType !== 'insertFromPaste');
    },
    addResults(query,more) {
      if (!truncated || panel.hidden || manualIndex >= 0 || scope !== query.scope ||
          query.q !== original.trimEnd() || rows.length >= prefs.suggestionLimit) return;
      const missing = more.filter(row=>(row.kind === 'bookmark' ? prefs.bookmarkSuggestions : prefs.historySuggestions)
        && !rows.some(hit=>hit.url===row.url));
      if (!missing.length) return;
      rows.push(...rankSuggestions(missing,query.q,{...query,limit:prefs.suggestionLimit-rows.length}));
      render();
    }
  };
}
