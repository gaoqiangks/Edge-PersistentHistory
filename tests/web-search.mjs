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
    await db.append([{title:'本机财务资料',url:'https://private.example.test/only',time:946684800000}]);
  });
  const input=page.locator('#search');
  const calls=()=>page.evaluate(()=>window.providerCalls);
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
