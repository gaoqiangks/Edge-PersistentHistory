// Use only the verified shipping ZIP and a disposable Edge profile. Playwright
// can check the loaded document, but not what the browser's address bar shows.
import assert from 'node:assert/strict';
import {desktop} from './desktop.mjs';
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

async function create(ctx, sw, url) {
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
    await page.waitForSelector('#app:visible');
    assert.equal(page.url(),new URL('history.html',sw.url()).href);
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

async function checkDefault(ctx, sw, expected, defaultMode) {
  const count = ctx.pages().length;
  const page = await create(ctx,sw);
  await idle(page);
  assert.equal(await page.locator('#openNewTab').count(),0);
  assert.ok(!await page.evaluate(async()=> (await chrome.permissions.getAll()).permissions.includes('tabs')));
  assert.equal(await mode(page),defaultMode);
  assert.equal(await page.inputValue('#defaultSearchMode'),defaultMode);
  assert.equal(await page.inputValue('#search'),'');
  await page.fill('#search',sample.title);
  await page.press('#search','Enter');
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
  assert.equal(await next.inputValue('#defaultSearchMode'),'exact');
  await next.fill('#search','标签');
  await next.press('#search','Enter');
  await next.click('#refine');
  await next.fill('#search','^原生');
  await next.press('#search','Enter');
  await next.waitForSelector('#empty:visible');
  await next.click('#settings');
  await next.selectOption('#defaultSearchMode','regex');
  await next.click('#preferences footer [data-close]');
  await next.waitForSelector('.entry .matched');
  assert.equal(await mode(next),'regex');
  assert.equal(await next.inputValue('#search'),'^原生');
  assert.match(await next.innerText('#clauses .clause'),/标签/);
  assert.equal(await next.evaluate(()=>localStorage.getItem('archive-default-search-mode')),'regex');

  // Other open pages synchronize the setting, not their current query or mode.
  await first.waitForFunction(()=>document.querySelector('#defaultSearchMode').value==='regex',null,{polling:80});
  assert.equal(await mode(first),'fuzzy');
  assert.equal(await first.inputValue('#search'),sample.title);
  await next.click('#modes [data-mode=exact]');
  assert.equal(await mode(next),'exact');
  assert.equal(await next.inputValue('#defaultSearchMode'),'regex');
  const fresh = await create(ctx,sw);
  assert.equal(await mode(fresh),'regex');
  assert.equal(await fresh.inputValue('#search'),'');
  console.log('PASS legacy mode fallback, immediate default change, preserved refinement and per-tab mode');

  await ctx.close();
  ctx = await launch();
  const restarted = await worker(ctx);
  await checkDefault(ctx,restarted,expected,'regex');
  await create(ctx,restarted,'about:blank');
  await create(ctx,restarted,'data:text/plain,example');
  console.log('PASS native new tab survives restart and leaves explicitly requested URLs intact');
} finally { await ctx.close(); }
