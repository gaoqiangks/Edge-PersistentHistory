// Exercise the packaged options page in an isolated profile without the tabs grant.
import assert from 'node:assert/strict';
import {desktop, openLibraryTab, openSettings, selectSection, closeSettings} from './desktop.mjs';

const {launch}=desktop('websearch');
const ctx=await launch();
try {
  await ctx.setOffline(true);
  const sw=ctx.serviceWorkers().find(w=>w.url().endsWith('/background.js')) ||
    await ctx.waitForEvent('serviceworker',{predicate:w=>w.url().endsWith('/background.js')});
  const errors=[];
  ctx.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  const page=await openLibraryTab(ctx,sw);
  const other=await openLibraryTab(ctx,sw);
  await page.bringToFront();
  await page.setViewportSize({width:1280,height:780});
  await page.evaluate(async()=>{
    const db=await import('./archive-db.js');
    await db.append(Array.from({length:45},(_,i)=>({
      url:'https://papers.example.test/'+i,title:'Geometry notes '+i,time:Date.now()-60000*i
    })));
  });
  await page.reload();
  await page.waitForSelector('#app:visible');
  if (await page.isVisible('#dismissIntro')) await page.click('#dismissIntro');
  assert.equal(await page.locator('#preferences').count(),0);
  assert.ok(await page.isVisible('#sidebar'));
  await page.click('#scopes [data-scope=history]');
  await page.fill('#search','geometry');
  await page.press('#search','Shift+Enter');
  await page.waitForSelector('#results .matched');
  await page.locator('.entry input[type=checkbox]').first().check();
  const position=await page.evaluate(()=>{window.scrollTo(0,560);return scrollY;});
  assert.ok(position>200);
  const settings=await openSettings(page,'appearance','#topSettings');
  assert.ok(await settings.isChecked('#showSidebar'));
  assert.equal(await settings.locator('#results').count(),0);
  assert.equal(await settings.locator('[data-section]').count(),8);
  await settings.uncheck('#showSidebar');
  for (const p of [page,other]) await p.waitForSelector('#app.drawer-mode');
  await selectSection(settings,'archive');
  await settings.fill('#deviceName','unsaved-name');
  await other.bringToFront();
  await other.click('#topSettings');
  await settings.waitForSelector('[data-panel="general"]:visible');
  assert.equal(ctx.pages().filter(p=>p.url().includes('/settings.html')).length,1);
  await selectSection(settings,'archive');
  assert.equal(await settings.inputValue('#deviceName'),'unsaved-name');
  await closeSettings(settings);
  await other.waitForFunction(()=>!document.hidden);
  await page.bringToFront();
  assert.equal(await page.inputValue('#search'),'geometry');
  assert.equal(await page.getAttribute('#app','data-scope'),'history');
  assert.equal(await page.locator('.entry input:checked').count(),1);
  assert.equal(await page.evaluate(()=>scrollY),position);
  assert.equal(await page.isVisible('#sidebar'),false);
  assert.equal(await page.locator('#mobileScopes button:visible').count(),3);
  assert.ok(await page.evaluate(()=>{
    const box=document.querySelector('#bulk').getBoundingClientRect();
    const content=document.getElementById('content').getBoundingClientRect();
    return content.x===0 && Math.abs(box.x+box.width/2-content.width/2)<2;
  }));
  console.log('PASS settings reuse, drafts, return tab, filters, selection, scroll and floating bar');

  await page.click('#navOpen');
  await page.waitForSelector('#sidebar.show');
  await page.keyboard.press('Escape');
  assert.ok(await page.isHidden('#sidebar'));
  assert.equal(await page.locator('.entry input:checked').count(),1);
  await page.click('#navOpen');
  await page.locator('#scrim').click({position:{x:570,y:240}});
  assert.ok(await page.isHidden('#sidebar'));
  await page.reload();
  await page.waitForSelector('#app.drawer-mode:visible');
  assert.ok(await page.isHidden('#sidebar'));
  const prefs=await openSettings(page,'appearance','#topSettings');
  assert.equal(await prefs.isChecked('#showSidebar'),false);
  await prefs.check('#showSidebar');
  await closeSettings(prefs);
  await page.waitForSelector('#sidebar:visible');
  await page.setViewportSize({width:375,height:730});
  await page.waitForSelector('#navOpen:visible');
  assert.ok(await page.isVisible('#topSettings'));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.setViewportSize({width:1280,height:780});
  await page.waitForSelector('#sidebar:visible');
  assert.equal(await page.evaluate(()=>localStorage.getItem('archive-sidebar-visible')),'true');
  const archive=await openSettings(page,'archive','#statusButton');
  assert.equal(await archive.evaluate(()=>location.hash),'#archive');
  assert.equal(await archive.inputValue('#deviceName'),'');
  await selectSection(archive,'data');
  await archive.fill('#repeatSeconds','-1');
  await selectSection(archive,'about');
  assert.equal(await archive.innerText('#aboutVersion'),'版本 '+await sw.evaluate(()=>chrome.runtime.getManifest().version));
  await archive.click('#save');
  await archive.waitForSelector('#repeatSeconds:visible');
  assert.ok(await archive.locator('#repeatSeconds').evaluate(e=>!e.validity.valid));
  await closeSettings(archive);
  assert.deepEqual(errors,[]);
  console.log('PASS Escape and overlay, persistence, narrow-screen fallback, navigation and validation');
} finally { await ctx.close(); }
