// Only the disposable profile from the verified ZIP is used. Stub the Edge
// provider and new-tab creation before navigation. Browser-created tabs can
// start a request before a Playwright context route sees the new page.
import assert from 'node:assert/strict';
import {desktop} from './desktop.mjs';

const {launch}=desktop('websearch');
const ctx=await launch();
try {
  const requests=[];
  await ctx.setOffline(true);
  await ctx.route(/^https?:\/\//i,route=>{
    if(route.request().isNavigationRequest()) requests.push(route.request().url());
    return route.fulfill({contentType:'text/html',body:'<title>Local search fixture</title>'});
  });
  const worker=w=>w.url().endsWith('/background.js');
  const sw=ctx.serviceWorkers().find(worker)||await ctx.waitForEvent('serviceworker',{predicate:worker});
  const target=new URL('history.html',sw.url()).href;
  const page=ctx.pages().find(p=>p.url()===target)||await ctx.newPage();
  if(page.url()!==target) await page.goto(target);
  page.setDefaultTimeout(10000);
  await page.waitForSelector('#app:visible');
  await page.evaluate(async()=>{
    const db=await import('./archive-db.js');
    await db.append([
      {title:'本机财务资料',url:'https://private.example.test/only',time:946684800000},
      {title:'联动检索历史',url:'https://history.example.test/visit',time:946684800001}
    ]);
    await chrome.bookmarks.create({title:'联动检索书签',url:'https://saved.example.test/bookmark'});
  });
  const input=page.locator('#search');
  const calls=()=>page.evaluate(()=>window.providerCalls);
  const takeTabs=()=>page.evaluate(()=>window.newTabs.splice(0).map(tab=>tab.url));
  async function reopen(){
    await page.reload();
    await page.waitForSelector('#app:visible');
    assert.ok(await page.evaluate(()=>{
      window.providerCalls=[];
      const fake=(options,callback)=>{
        window.providerCalls.push({...options});
        callback?.();
        return Promise.resolve();
      };
      chrome.search.query=fake;
      window.newTabs=[];
      const create=async options=>{window.newTabs.push(options);return {id:1};};
      chrome.tabs.create=create;
      return chrome.search.query===fake && chrome.tabs.create===create;
    }));
  }
  async function save(){
    await page.click('#save');
    await page.waitForSelector('#preferences',{state:'hidden'});
  }
  await reopen();
  assert.equal(await page.inputValue('#quickEngine'),'default');
  await page.click('#settings');
  assert.ok(await page.isChecked('#webEnabled'));
  assert.equal(await page.inputValue('#webEngine'),'default');
  assert.equal(await page.inputValue('#webTarget'),'current');
  await page.click('#preferences footer [data-close]');

  for(const [text,url] of [
    ['github.com/owner/repo','https://github.com/owner/repo'],
    ['localhost:8080/local','http://localhost:8080/local'],
    ['192.168.1.1','http://192.168.1.1/'],
    ['https://docs.example.test/page?a=1#topic','https://docs.example.test/page?a=1#topic']
  ]){
    await input.fill(text);
    await input.press('Control+Enter');
    assert.deepEqual(await takeTabs(),[url]);
    assert.equal(page.url(),target);
  }
  assert.deepEqual(await calls(),[]);
  await input.fill('github.com');
  await page.click('#webSubmit');
  assert.deepEqual((await calls()).map(c=>c.text),['github.com'],'Explicit provider button searches a literal URL');
  await page.evaluate(()=>window.providerCalls.length=0);
  await input.fill('javascript:alert(1)');
  await input.press('Control+Enter');
  assert.deepEqual(await takeTabs(),[]);
  assert.deepEqual(await calls(),[]);
  console.log('PASS direct URL navigation, local endpoints and explicit provider override');

  const active=page.locator('#results .entry.keyboard-active a.record');
  const searchFocused=()=>input.evaluate(el=>el===document.activeElement);
  async function highlight(key,index){
    await input.press(key);
    assert.equal(await active.getAttribute('href'),matches[index]);
    assert.equal(await page.locator('#results input:checked').count(),0);
    assert.ok(await searchFocused());
  }
  // Tab before the debounce expires must pick from the new query, never a stale row.
  await input.fill('财务');
  await input.press('Shift+Enter');
  await page.waitForSelector('a.record[href="https://private.example.test/only"] .record-title mark');
  await input.fill('联动检索');
  await input.press('Tab');
  await page.waitForSelector('#results .entry[data-kind=history] .record-title mark');
  await page.waitForSelector('#results .entry[data-kind=bookmark] .record-title mark');
  const matches=await page.locator('#results .entry a.record').evaluateAll(links=>links.map(a=>a.href));
  assert.deepEqual([...matches].sort(),['https://history.example.test/visit','https://saved.example.test/bookmark']);
  assert.equal(await active.getAttribute('href'),matches[0]);
  assert.ok(await searchFocused());
  await highlight('Alt+n',1);
  await highlight('Alt+p',0);
  await highlight('ArrowDown',1);
  await highlight('ArrowUp',0);
  await input.press('Escape');
  assert.equal(await active.count(),0);
  assert.equal(await input.inputValue(),'联动检索');
  await input.press('Escape');
  assert.equal(await input.inputValue(),'');
  await input.press('Tab');
  assert.ok(!await searchFocused(),'Tab must leave an empty search field');
  await input.fill('联动检索');
  await input.press('Shift+Tab');
  assert.ok(!await searchFocused(),'Reverse tab order remains available');
  await input.fill('完全没有匹配的检索词');
  await input.press('Shift+Enter');
  await page.waitForSelector('#empty:visible');
  await input.press('Tab');
  assert.ok(!await searchFocused(),'Tab must leave a search with no matches');
  assert.equal(await active.count(),0);
  assert.deepEqual(await calls(),[]);
  assert.deepEqual(await takeTabs(),[]);

  await page.click('#settings');
  const bindings=()=>Promise.all(['#prevShortcut','#nextShortcut'].map(id=>page.inputValue(id)));
  const defaults=await bindings();
  async function recordKey(id,key){
    await page.click(id);
    await page.keyboard.press(key);
  }
  await recordKey('#nextShortcut','Alt+j');
  await recordKey('#prevShortcut','Alt+k');
  const customKeys=await bindings();
  await recordKey('#prevShortcut','Alt+j');
  assert.deepEqual(await bindings(),customKeys,'Conflicting keys must leave both bindings intact');
  await page.click('#preferences footer [data-close]');
  await reopen();
  await input.fill('联动检索');
  await highlight('Tab',0);
  await highlight('Alt+n',0); // the old next binding is no longer assigned
  await highlight('Alt+j',1);
  await highlight('Alt+k',0);
  await page.click('#settings');
  assert.deepEqual(await bindings(),customKeys);
  await page.click('#resetShortcuts');
  assert.deepEqual(await bindings(),defaults);
  await page.click('#preferences footer [data-close]');
  await highlight('Tab',0);
  await highlight('Alt+n',1);
  await highlight('Alt+p',0);
  assert.deepEqual(await calls(),[]);
  assert.deepEqual(await takeTabs(),[]);
  console.log('PASS Tab navigation, normal focus traversal, defaults, conflicts, saved bindings and reset');
  await input.press('Escape');
  await input.fill('联动检索');
  await input.press('Shift+Enter');
  await page.waitForSelector('#results .entry[data-kind=history] .record-title mark');
  await input.press('ArrowDown');
  await input.press('Control+Enter');
  assert.deepEqual(await takeTabs(),[matches[0]]);
  assert.deepEqual(await calls(),[]);

  await input.fill('联动检索书签');
  await input.press('Shift+Enter');
  await page.waitForSelector('#results .entry[data-kind=history]',{state:'hidden'});
  await page.waitForSelector('#results .entry[data-kind=bookmark] .record-title mark');
  await input.press('ArrowDown');
  assert.equal(await active.getAttribute('href'),'https://saved.example.test/bookmark');
  await input.fill('新的检索词');
  assert.equal(await active.count(),0);
  await input.press('Control+Enter');
  assert.deepEqual(await takeTabs(),[],'Typing must invalidate the previous keyboard selection immediately');
  assert.deepEqual((await calls()).map(c=>[c.text,c.disposition]),[['新的检索词','NEW_TAB']]);
  await page.evaluate(()=>window.providerCalls.length=0);
  await input.press('Escape');
  assert.equal(await input.inputValue(),'');
  console.log('PASS keyboard navigation, independent checkboxes, Escape and stale-result protection');

  // Edge can navigate from an already-open results page with only a hash
  // change. The local query must be consumed once, without leaking into a URL.
  const key=await page.evaluate(async()=>{
    const token=crypto.randomUUID(), key='omnibox:'+token;
    await chrome.storage.session.set({[key]:'联动检索'});
    location.hash='omnibox='+token;
    return key;
  });
  await page.waitForFunction(()=>document.querySelector('#search').value==='联动检索' && !location.hash);
  await page.waitForSelector('#results .entry[data-kind=bookmark] .record-title mark');
  await page.waitForSelector('#results .entry[data-kind=history] .record-title mark');
  assert.deepEqual(await page.evaluate(k=>chrome.storage.session.get(k),key),{});
  assert.equal(page.url(),target);
  assert.deepEqual(await calls(),[]);
  console.log('PASS omnibox query handoff, URL cleanup and session cleanup');

  await input.fill('    ');
  await input.press('Enter');
  await input.press('Control+Enter');
  await input.evaluate(el=>{
    el.dispatchEvent(new CompositionEvent('compositionstart'));
    el.value='caiwu';
    el.dispatchEvent(new InputEvent('input',{isComposing:true}));
    el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));
    el.value='财务';
    el.dispatchEvent(new CompositionEvent('compositionend',{data:'财务'}));
    el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,bubbles:true}));
  });
  await page.waitForSelector('#results .record-title mark');
  assert.deepEqual(await calls(),[]);
  assert.deepEqual(requests,[]);
  await page.waitForSelector('#smartPanel:visible');
  await input.press('Escape');
  assert.equal(await input.inputValue(),'财务','Esc dismisses the popup before clearing the query');
  await input.press('Escape');
  assert.equal(await input.inputValue(),'');
  await input.fill('本机');
  await input.press('Shift+Enter');
  await page.click('#refine');
  await page.waitForSelector('#clauses .clause');
  assert.deepEqual(await calls(),[]);

  const term='财务 A+B & k=%s#片段?';
  for(const mode of ['fuzzy','exact','regex']){
    await page.click('[data-mode="'+mode+'"]');
    await input.fill('   '+term);
    await input.press(mode==='exact'?'Control+Enter':'Enter');
  }
  await page.waitForFunction(()=>window.providerCalls.length>=3);
  assert.deepEqual((await calls()).map(c=>[c.text,c.disposition||'CURRENT_TAB']),[
    [term,'CURRENT_TAB'],[term,'NEW_TAB'],[term,'CURRENT_TAB']
  ]);
  assert.deepEqual(requests,[]);
  console.log('PASS local typing, IME, whitespace, Escape, Shift+Enter and Edge search without private filters');

  async function inNewTab(key){
    await input.press(key);
    const tabs=await page.evaluate(()=>window.newTabs.splice(0));
    assert.equal(tabs.length,1);
    assert.equal(tabs[0].active,true);
    const url=new URL(tabs[0].url);
    assert.equal(url.hash,'');
    assert.equal(page.url(),target);
    assert.equal(await input.inputValue(),term);
    return url;
  }
  for(const [engine,param] of [['google','q'],['bing','q'],['baidu','wd'],['duckduckgo','q']]){
    await page.selectOption('#quickEngine',engine);
    const url=await inNewTab('Control+Enter');
    assert.ok(url.hostname===engine+'.com'||url.hostname.endsWith('.'+engine+'.com'));
    assert.equal(url.searchParams.get(param),term);
    assert.ok(!decodeURIComponent(url.href).includes('本机'));
  }
  assert.equal(requests.length,0);
  await page.click('#settings');
  await page.selectOption('#webEngine','custom');
  for(const invalid of ['javascript:alert(%s)','https://search.example.test/no-placeholder']){
    await page.fill('#webTemplate',invalid);
    if(await page.isEnabled('#save')) await page.click('#save');
    assert.ok(await page.isVisible('#preferences'),'Cannot save '+invalid);
  }
  await page.fill('#webTemplate','https://search.example.test/find?src=local&q=%s');
  await page.selectOption('#webTarget','new');
  await save();
  await reopen();
  assert.equal(await page.inputValue('#quickEngine'),'custom');
  await input.fill(term);
  const custom=await inNewTab('Enter');
  assert.equal(custom.origin+custom.pathname,'https://search.example.test/find');
  assert.deepEqual([...custom.searchParams],[['src','local'],['q',term]]);
  console.log('PASS four providers, custom URL encoding, saved new-tab target and Ctrl+Enter override');

  await page.click('#settings');
  await page.uncheck('#webEnabled');
  await save();
  await reopen();
  assert.ok(await page.isHidden('#quickEngine') && await page.isHidden('#webSubmit'));
  await input.fill('github.com');
  await input.press('Enter');
  assert.deepEqual(await takeTabs(),[]);
  assert.equal(page.url(),target);
  await input.fill('财务');
  await input.press('Enter');
  await page.waitForSelector('#results .record-title mark');
  assert.deepEqual(await calls(),[]);
  assert.equal(requests.length,0);
  await page.click('#settings');
  await page.check('#webEnabled');
  await page.selectOption('#webTarget','current');
  await save();
  await input.fill(term);
  await page.click('#webSubmit');
  await page.waitForURL(/^https:\/\/search\.example\.test\/find\?/);
  assert.equal(new URL(page.url()).searchParams.get('q'),term);
  assert.equal(requests.length,1);
  console.log('PASS disabled local-only mode and explicit current-tab search button');
} finally { await ctx.close(); }
