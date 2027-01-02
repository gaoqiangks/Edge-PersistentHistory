// Use only the verified shipping ZIP and a disposable Edge profile. Playwright
// can check the loaded document, but not what the browser's address bar shows.
import assert from 'node:assert/strict';
import {desktop,openLibraryTab,openSettings,closeSettings} from './desktop.mjs';
import {setTimeout as pause} from 'node:timers/promises';

const {launch} = desktop('newtab');
const sample = {title:'原生标签查询样本',url:'https://archive.example.test/ntp',time:946684800000};

async function worker(ctx) {
  const match = w => w.url().endsWith('/background.js');
  return ctx.serviceWorkers().find(match) || ctx.waitForEvent('serviceworker',{predicate:match,timeout:12000});
}

async function idle(page) {
  await page.waitForFunction(async()=>{
    const s = await chrome.runtime.sendMessage({op:'status'});
    return s?.ok && s.connected && s.configured && s.enabled && !s.scanning && !s.pending;
  },null,{timeout:12000});
}

async function create(ctx, sw, {url,focus='search'}={}) {
  const count = ctx.pages().length;
  const [page,id] = await Promise.all([
    ctx.waitForEvent('page',{timeout:12000}),
    sw.evaluate(async url=>{
      // Omitting the URL exercises Edge's native new-tab page. An explicit
      // navigation to the extension would mask a broken manifest override.
      const tab = url === undefined
        ? await chrome.tabs.create({active:true})
        : await chrome.tabs.create({active:true,url});
      return tab.id;
    },url)
  ]);
  page.setDefaultTimeout(10000);
  if (url === undefined) {
    const target = new URL(focus==='address'?'newtab.html':'history.html',sw.url()).href;
    await page.waitForURL(target,{waitUntil:'commit'});
    await page.waitForSelector('#app:visible');
    assert.equal(page.url(),target);
    assert.equal(await page.evaluate(()=>localStorage.getItem('new-tab-priority') || 'search'),focus);
    if (focus==='search') await page.waitForSelector('#search:focus');
    assert.equal(await page.title(),'Edge历史与书签');
    assert.equal(await page.evaluate(async()=> (await chrome.tabs.getCurrent()).id),id);
  } else {
    await page.waitForURL(url,{waitUntil:'commit'});
    await pause(350); // A delayed redirect must not replace the requested URL.
    assert.equal(page.url(),url);
  }
  assert.equal(ctx.pages().length,count+1);
  return page;
}

const mode = page => page.getAttribute('#modes [aria-pressed=true]','data-mode');

async function checkDefault(ctx, sw, expected, defaultMode, focus='search') {
  const count = ctx.pages().length;
  const page = await create(ctx,sw,{focus});
  await idle(page);
  assert.equal(await page.locator('#openNewTab').count(),0);
  assert.ok(!await page.evaluate(async()=> (await chrome.permissions.getAll()).permissions.includes('tabs')));
  assert.equal(await mode(page),defaultMode);
  const prefs=await openSettings(page);
  assert.equal(await prefs.inputValue('#defaultSearchMode'),defaultMode);
  assert.equal(await prefs.inputValue('#newTabFocus'),focus);
  await closeSettings(prefs);
  assert.equal(await page.inputValue('#search'),'');
  await page.fill('#search',sample.title);
  await page.press('#search','Shift+Enter');
  await page.waitForSelector('.entry .matched');
  assert.deepEqual(await page.locator('.entry .record-url').allTextContents(),[sample.url]);

  await page.focus('#device');
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await pause(250);
  assert.equal(await page.locator('#device:focus').count(),1);
  const rescan = await page.evaluate(()=>chrome.runtime.sendMessage({op:'rescan'}));
  assert.ok(rescan.ok);
  await idle(page);
  const status = await page.evaluate(()=>chrome.runtime.sendMessage({op:'status'}));
  assert.equal(status.count,expected,'New tabs must not be archived as visits');
  assert.equal(status.pending,0);
  assert.equal(ctx.pages().length,count+1,'Opening a new tab created an extra page');
  return page;
}

async function changeFocus(page, focus) {
  const before = page.url();
  const prefs=await openSettings(page);
  await prefs.selectOption('#newTabFocus',focus);
  await closeSettings(prefs);
  assert.equal(await page.evaluate(()=>localStorage.getItem('new-tab-priority')),focus);
  assert.equal(page.url(),before,'Changing the preference must not navigate the current page');
}

let ctx = await launch();
try {
  const sw = await worker(ctx);
  const target = new URL('history.html',sw.url()).href;
  // Wait for the existing first-run page before counting newly created tabs.
  let welcome;
  for (let i=0; i<120 && !welcome; ++i) {
    welcome = ctx.pages().find(p=>p.url()===target);
    if (!welcome) await pause(80);
  }
  assert.ok(welcome,'Missing installation page');
  await idle(welcome);
  const expected = await welcome.evaluate(async row=>{
    const db = await import('./archive-db.js');
    await db.append([row]);
    return (await db.stats()).count;
  },sample);
  assert.equal(ctx.pages().filter(p=>p.url()===target).length,1);
  const first = await checkDefault(ctx,sw,expected,'fuzzy');
  assert.equal(await welcome.inputValue('#search'),'');
  console.log('PASS native new tab opens a searchable library in place, without tabs access or self-capture');

  // Simulate an earlier release whose last-used mode was whole-word matching.
  await first.evaluate(()=>{
    localStorage.removeItem('archive-default-search-mode');
    localStorage.setItem('archive-search-mode','exact');
  });
  const next = await create(ctx,sw);
  assert.equal(await mode(next),'exact');
  let prefs=await openSettings(next);
  assert.equal(await prefs.inputValue('#defaultSearchMode'),'exact');
  await closeSettings(prefs);
  await next.fill('#search','标签');
  await next.press('#search','Shift+Enter');
  await next.click('#refine');
  await next.fill('#search','^原生');
  await next.press('#search','Shift+Enter');
  await next.waitForSelector('#empty:visible');
  prefs=await openSettings(next);
  await prefs.selectOption('#defaultSearchMode','regex');
  await closeSettings(prefs);
  await next.waitForSelector('.entry .matched');
  assert.equal(await mode(next),'regex');
  assert.equal(await next.inputValue('#search'),'^原生');
  assert.match(await next.innerText('#clauses .clause'),/标签/);
  assert.equal(await next.evaluate(()=>localStorage.getItem('archive-default-search-mode')),'regex');

  // Other open pages synchronize the setting, not their current query or mode.
  await first.waitForFunction(()=>localStorage.getItem('archive-default-search-mode')==='regex',null,{polling:80});
  assert.equal(await mode(first),'fuzzy');
  assert.equal(await first.inputValue('#search'),sample.title);
  await next.click('#modes [data-mode=exact]');
  assert.equal(await mode(next),'exact');
  prefs=await openSettings(next);
  assert.equal(await prefs.inputValue('#defaultSearchMode'),'regex');
  await closeSettings(prefs);
  const fresh = await create(ctx,sw);
  assert.equal(await mode(fresh),'regex');
  assert.equal(await fresh.inputValue('#search'),'');
  console.log('PASS legacy mode fallback, immediate default change, preserved refinement and per-tab mode');

  await changeFocus(fresh,'address');
  await next.waitForFunction(()=>localStorage.getItem('new-tab-priority')==='address',null,{polling:80});
  assert.equal(next.url(),target);
  assert.equal(await next.inputValue('#search'),'^原生');
  assert.equal(await mode(next),'exact');
  const address = await create(ctx,sw,{focus:'address'});
  await idle(address);
  assert.equal(await mode(address),'regex');
  const explicit = await openLibraryTab(ctx,sw);
  prefs=await openSettings(explicit);
  assert.equal(await prefs.inputValue('#newTabFocus'),'address');
  await closeSettings(prefs);
  console.log('PASS focus preference syncs without changing open tabs or the toolbar destination');

  await ctx.close();
  ctx = await launch();
  const restarted = await worker(ctx);
  const restored = await checkDefault(ctx,restarted,expected,'regex','address');
  await changeFocus(restored,'search');
  assert.equal(await restored.inputValue('#search'),sample.title);
  await checkDefault(ctx,restarted,expected,'regex');
  await create(ctx,restarted,{url:'about:blank'});
  await create(ctx,restarted,{url:'data:text/plain,example'});
  console.log('PASS address preference survives restart, switching back opens search and leaves explicit URLs intact');
} finally { await ctx.close(); }
