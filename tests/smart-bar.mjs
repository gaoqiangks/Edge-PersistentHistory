// Only the checked ZIP and its disposable, sync-disabled Edge profile are used.
// Block network access and replace browser-level navigation before typing.
import assert from 'node:assert/strict';
import {desktop} from './desktop.mjs';

const {launch}=desktop('websearch');
const ctx=await launch();
try {
  const external=[];
  await ctx.setOffline(true);
  await ctx.route(/^https?:\/\//i, route=>{
    external.push(route.request().url());
    return route.abort();
  });
  const worker=w=>w.url().endsWith('/background.js');
  const sw=ctx.serviceWorkers().find(worker)||await ctx.waitForEvent('serviceworker',{predicate:worker});
  const target=new URL('history.html',sw.url()).href;
  const page=ctx.pages().find(p=>p.url()===target)||await ctx.newPage();
  if(page.url()!==target) await page.goto(target);
  page.setDefaultTimeout(10000);
  await page.waitForSelector('#app:visible');
  const home='https://outlook.com/', mail='https://outlook.live.com/mail/';
  const saved='https://saved.example.test/inbox';
  await page.evaluate(async ({home,mail,saved})=>{
    const db=await import('./archive-db.js');
    const now=Date.now();
    await db.append([
      {url:home,title:'Outlook · 邮箱首页',time:now-1000},
      {url:home,title:'Outlook · 旧标题',time:now-2000},
      {url:mail,title:'Outlook · 邮件资料',time:now-3000},
      {url:'https://papers.test/1',title:'Mean curvature',time:now-5000},
      {url:'https://papers.test/2',title:'Geometry and mean curvature',time:now-6000},
      {url:'javascript:alert(1)',title:'Out 不可打开',time:now-4000}
    ]);
    await chrome.bookmarks.create({title:'Out 收藏资料',url:saved});
  },{home,mail,saved});
  const input=page.locator('#search'), panel=page.locator('#smartPanel');
  const items=page.locator('#suggestionList .smart-item');
  const byUrl=url=>items.and(page.locator('[data-url="'+url+'"]'));
  const active=page.locator('#suggestionList .smart-item[aria-selected=true]');
  async function firstSelected(kind){
    await active.waitFor();
    assert.equal(await active.getAttribute('data-index'),'0');
    assert.equal(await active.getAttribute('data-kind'),kind);
    assert.equal(await input.getAttribute('aria-activedescendant'),await active.getAttribute('id'));
    assert.ok(await input.evaluate(el=>el===document.activeElement));
  }
  async function reopen(){
    await page.reload();
    await page.waitForSelector('#app:visible');
    assert.ok(await page.evaluate(()=>{
      window.testActions={searches:[],tabs:[],fetches:0};
      const query=async options=>{window.testActions.searches.push(options.text);};
      const create=async options=>{window.testActions.tabs.push(options.url);return {id:1};};
      chrome.search.query=query;
      chrome.tabs.create=create;
      window.fetch=async()=>{window.testActions.fetches++;throw Error('Network disabled in this test');};
      return chrome.search.query===query && chrome.tabs.create===create;
    }));
  }
  async function noWebActions(tabs=[]){
    assert.deepEqual(await page.evaluate(()=>window.testActions),{searches:[],tabs,fetches:0});
    assert.equal(page.url(),target);
    assert.deepEqual(external,[]);
  }
  const selection=()=>input.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd]);
  const typeOut=async()=>{
    await input.fill('');
    await input.pressSequentially('out');
    await panel.waitFor();
    await byUrl(mail).waitFor();
    await byUrl(saved).waitFor();
  };
  // Send plain Enter to a stubbed new tab, never a real webpage.
  await page.evaluate(()=>localStorage.setItem('archive-web-search',JSON.stringify({
    enabled:true,engine:'default',target:'new',template:''
  })));
  await reopen();
  await page.click('[data-mode="exact"]');
  await input.fill('mean');
  await firstSelected('history');
  const top=await active.getAttribute('data-url');
  assert.equal(top,'https://papers.test/1');
  await input.press('ArrowDown');
  assert.equal(await active.getAttribute('data-index'),'1');
  await page.waitForSelector('#results a.record[href="'+top+'"] .matched');
  assert.equal(await active.getAttribute('data-index'),'1');
  await input.fill('mean cur');
  await firstSelected('history');
  await input.press('Enter');
  await page.waitForFunction(()=>window.testActions.tabs.length===1);
  await noWebActions([top]);
  assert.equal(await input.getAttribute('aria-activedescendant'),null);
  await page.evaluate(()=>localStorage.removeItem('archive-web-search'));
  console.log('PASS default first title match, arrow navigation through delayed refresh, new query reset and plain Enter');
  await reopen();
  await input.focus();
  await input.evaluate(el=>{
    el.dispatchEvent(new CompositionEvent('compositionstart'));
    el.value='youjian';
    el.dispatchEvent(new InputEvent('input',{isComposing:true}));
    el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));
  });
  await page.waitForTimeout(650);
  assert.ok(await panel.isHidden());
  await noWebActions();
  await input.evaluate(el=>{
    el.value='邮件';
    el.dispatchEvent(new CompositionEvent('compositionend',{data:'邮件'}));
  });
  await byUrl(mail).waitFor();
  await firstSelected('history');
  await input.press('Shift+Enter');
  await panel.waitFor({state:'hidden'});
  await page.waitForSelector('#results a.record[href="'+mail+'"] .matched');
  await noWebActions();
  console.log('PASS IME preedit stays private, commit suggests locally and Shift+Enter keeps the full list');

  await typeOut();
  await page.waitForFunction(()=>document.querySelector('#search').value==='outlook.com');
  assert.deepEqual(await selection(),['outlook.com',3,11]);
  assert.equal(await byUrl(home).count(),1);
  assert.equal(await items.and(page.locator('[data-url^="javascript:"]')).count(),0);
  assert.ok(await items.and(page.locator('[data-kind=web]')).count()>=1);
  await input.press('Escape');
  await panel.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),'out');
  await page.waitForSelector('#results a.record[href="'+saved+'"] .matched');
  assert.equal(await page.locator('#results a.record[href="'+home+'"]').count(),2);
  await typeOut();
  await page.waitForFunction(()=>document.querySelector('#search').value==='outlook.com');
  await input.press('ArrowRight');
  assert.deepEqual(await selection(),['outlook.com',11,11]);
  await noWebActions();
  await typeOut();
  await page.locator('#suggestionList [data-url="'+mail+'"] .dismiss-item').click();
  assert.equal(await byUrl(mail).count(),0);
  await input.press('Escape');
  await page.waitForSelector('#results a.record[href="'+mail+'"] .matched');
  assert.equal(await input.inputValue(),'out');
  console.log('PASS inline hostname completion, selected suffix, Right, Escape, URL deduplication and safe links');

  await typeOut();
  const filter=name=>page.locator('#smartFooter [data-source="'+name+'"]');
  await filter('bookmarks').click();
  await byUrl(home).waitFor({state:'hidden'});
  await byUrl(saved).waitFor();
  assert.equal(await byUrl(saved).getAttribute('data-kind'),'bookmark');
  await firstSelected('bookmark');
  await filter('history').click();
  await byUrl(home).waitFor();
  await byUrl(saved).waitFor({state:'hidden'});
  assert.equal(await page.getAttribute('#scopes [aria-pressed=true]','data-scope'),'all');
  await filter('all').click();
  await byUrl(saved).waitFor();
  await input.press('Tab');
  await active.waitFor();
  const first=await active.getAttribute('data-url');
  assert.ok([home,mail,saved].includes(first));
  for(const [next,previous] of [['Alt+n','Alt+p'],['ArrowDown','ArrowUp']]){
    await input.press(next);
    assert.notEqual(await active.getAttribute('data-url'),first);
    await input.press(previous);
    assert.equal(await active.getAttribute('data-url'),first);
  }
  await input.press('Control+Enter');
  await page.waitForFunction(()=>window.testActions.tabs.length===1);
  await noWebActions([first]);
  console.log('PASS temporary source filters, Tab, configurable navigation keys and explicit new-tab activation');

  const toggle=async(id,on)=>{
    await page.locator('#'+id).setChecked(on);
    await page.waitForFunction(([id,on])=>{
      const box=document.getElementById(id);
      return box.checked===on && !box.disabled;
    },[id,on]);
  };
  const setSources=async changes=>{
    await page.click('#settings');
    for(const [id,on] of Object.entries(changes)) await toggle(id,on);
    await page.click('#preferences footer [data-close]');
  };
  await setSources({historySuggestions:false,webSuggestions:false});
  await reopen();
  await input.pressSequentially('out');
  await firstSelected('bookmark');
  assert.equal(await input.inputValue(),'out');
  assert.equal(await items.count(),1);
  assert.ok(await filter('history').isHidden());
  await page.waitForSelector('#results a.record[href="'+home+'"] .matched');
  await input.fill('docs.test');
  await firstSelected('address');
  await setSources({bookmarkSuggestions:false,historySuggestions:true,addressSuggestions:false});
  assert.ok(await page.isDisabled('#inlineEnabled') && await page.isChecked('#inlineEnabled'));
  await input.fill('');
  await input.pressSequentially('out');
  await firstSelected('history');
  assert.equal(await input.inputValue(),'out');
  assert.ok(await filter('bookmarks').isHidden());
  assert.equal(await byUrl(saved).count(),0);
  await page.waitForSelector('#results a.record[href="'+saved+'"] .matched');
  await setSources({historySuggestions:false,webSuggestions:true});
  await input.fill('mean');
  await firstSelected('web');
  assert.equal(await items.count(),1);
  await setSources({webSuggestions:false});
  await input.fill('out');
  await page.waitForSelector('#results a.record[href="'+home+'"] .matched');
  assert.ok(await panel.isHidden());
  await noWebActions();
  await setSources({historySuggestions:true,bookmarkSuggestions:true,addressSuggestions:true,webSuggestions:true});
  assert.ok(await page.isEnabled('#inlineEnabled') && await page.isChecked('#inlineEnabled'));
  console.log('PASS source switches persist, control completions and filters independently, never hide full results');

  await typeOut();
  await page.click('#smartSettingsLink');
  await page.waitForSelector('#smartSettings:visible');
  for(const [id,checked] of Object.entries({smartMode:true,inlineEnabled:true,preferTab:true,
    historySuggestions:true,bookmarkSuggestions:true,webSuggestions:true,addressSuggestions:true,
    tabSearch:false,remoteSuggestions:false})){
    assert.equal(await page.isChecked('#'+id),checked,id);
  }
  assert.equal(await page.inputValue('#suggestionLimit'),'10');
  await page.uncheck('#inlineEnabled');
  await page.waitForSelector('#inlineEnabled:enabled:not(:checked)');
  await page.fill('#suggestionLimit','2');
  await page.press('#suggestionLimit','Tab');
  await page.waitForSelector('#suggestionLimit:enabled');
  await page.click('#preferences footer [data-close]');
  await reopen();
  await input.pressSequentially('out');
  await panel.waitFor();
  await byUrl(home).waitFor();
  assert.equal(await input.inputValue(),'out');
  assert.ok(await items.count()<=2);
  await page.click('#smartSettingsLink');
  await page.uncheck('#smartMode');
  await page.waitForSelector('#smartMode:enabled:not(:checked)');
  await page.click('#preferences footer [data-close]');
  await reopen();
  await input.pressSequentially('out');
  await page.waitForSelector('#results a.record[href="'+saved+'"] .matched');
  assert.ok(await panel.isHidden());
  assert.equal(await input.inputValue(),'out');
  await noWebActions();
  console.log('PASS persisted smart bar settings, suggestion cap, inline opt-out and ordinary list mode');

  // Keep both optional permissions ungranted. Simulate allowed APIs only in
  // this offline page, with no requests to the provider or real browser tabs.
  await page.evaluate(async()=>{
    chrome.permissions.contains=async()=>true;
    chrome.tabs.query=async()=>[{id:8,windowId:4,url:'https://open.test/',title:'Mean value'}];
    window.fetch=async url=>{
      const text=new URL(url).searchParams.get('q');
      return new Response(JSON.stringify([text,[text+' example']]));
    };
    await chrome.storage.local.set({smartMode:true,suggestionLimit:10,tabSearch:true,
      remoteSuggestions:true,webSuggestions:false,historySuggestions:false,bookmarkSuggestions:false});
  });
  await page.waitForSelector('#remoteSuggestions:checked',{state:'attached'});
  await input.fill('mean');
  await firstSelected('tab');
  await items.and(page.locator('[data-kind=remote]')).waitFor();
  await firstSelected('tab');
  assert.equal(await items.count(),2);
  assert.ok(await filter('history').isHidden() && await filter('bookmarks').isHidden());
  await page.evaluate(()=>chrome.storage.local.set({tabSearch:false}));
  await panel.waitFor({state:'hidden'});
  await input.fill('mean value');
  await firstSelected('remote');
  assert.equal(await items.count(),1);
  assert.ok(await filter('tabs').isHidden());
  assert.deepEqual(external,[]);
  console.log('PASS optional tabs and asynchronous suggestions work independently of local sources and the search row');
} finally { await ctx.close(); }
