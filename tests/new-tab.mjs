// Test the shipping ZIP unchanged for the native default. The second
// disposable profile models an existing grant, without browser prompt input.
import assert from 'node:assert/strict';
import {desktop} from './desktop.mjs';
import {setTimeout as pause} from 'node:timers/promises';

async function worker(ctx) {
  const match = w => w.url().endsWith('/background.js');
  return ctx.serviceWorkers().find(match) || ctx.waitForEvent('serviceworker',{predicate:match,timeout:12000});
}
async function settings(ctx, sw) {
  const url = new URL('history.html',sw.url()).href;
  for (let i=0; i<120; ++i) {
    const page = ctx.pages().find(p=>p.url()===url);
    if (page) {
      page.setDefaultTimeout(10000);
      await page.click('#settings');
      await page.waitForSelector('#openNewTab:enabled');
      return page;
    }
    await pause(80);
  }
  throw Error('No first-run page');
}

async function create(ctx, sw, expected, url) {
  const count = ctx.pages().length;
  const [page] = await Promise.all([
    ctx.waitForEvent('page',{timeout:12000}),
    sw.evaluate(async url=>{await chrome.tabs.create(url ? {url} : {active:true})},url)
  ]);
  await page.waitForURL(expected,{waitUntil:'commit',timeout:12000});
  if (typeof expected==='string' && expected.endsWith('/history.html')) {
    await page.waitForSelector('#app:visible',{timeout:10000});
    assert.equal(await page.title(),'Edge历史与书签');
    // This checks the DOM focus target; headless Edge cannot test its address bar.
    assert.equal(await page.evaluate(()=>document.activeElement.id),'search');
    await page.keyboard.type('query');
    assert.equal(await page.inputValue('#search'),'query');
    await page.fill('#search','');
    await page.focus('#device');
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await pause(250);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'device');
  } else {
    // Guard against a delayed navigation after the initial commit.
    await pause(350);
    assert.match(page.url(),expected);
  }
  assert.equal(ctx.pages().length,count+1);
  return page;
}
// Playwright can see Edge's rendered MSN document while the tabs API exposes
// the native edge://newtab/ URL. Never intercept an HTTPS URL in production.
const native = /^(?:(?:edge|chrome):\/\/(?:newtab|new-tab-page)\/?$|https:\/\/ntp\.msn\.(?:cn|com)\/edge\/ntp(?:\?|$))/;
const clean = desktop('newtab-default');
let ctx = await clean.launch();
try {
  const sw = await worker(ctx), page = await settings(ctx,sw);
  assert.equal(await page.isChecked('#openNewTab'),false);
  assert.equal(await page.evaluate(()=>chrome.permissions.contains({permissions:['tabs']})),false);
  const tab = await create(ctx,sw,native);
  await tab.close();
  await page.bringToFront();
  // Simulate denial only in the isolated page. No OS permission prompt is clicked.
  await page.evaluate(()=>{chrome.permissions.request=async()=>false});
  await page.click('#openNewTab');
  await page.waitForSelector('#openNewTab:enabled:not(:checked)');
  assert.match(await page.textContent('#newTabStatus'),/未获得/);
  assert.equal(await page.evaluate(async()=>(await chrome.storage.local.get({openNewTab:false})).openNewTab),false);
  console.log('PASS unchanged ZIP, native new tab by default and simulated permission denial');
} finally { await ctx.close(); }

const granted = desktop('newtab-granted',true,{grantTabs:true});
ctx = await granted.launch();
try {
  const sw = await worker(ctx), page = await settings(ctx,sw);
  const target = page.url();
  assert.equal(await page.isChecked('#openNewTab'),false);
  const tab = await create(ctx,sw,native);
  await tab.close();
  await page.bringToFront();
  await page.click('#openNewTab');
  await page.waitForSelector('#openNewTab:enabled:checked');
  assert.equal(await page.evaluate(async()=>(await chrome.storage.local.get('openNewTab')).openNewTab),true);
  await create(ctx,sw,target);
  await create(ctx,sw,/^about:blank$/,'about:blank');
  await create(ctx,sw,/^data:text\/plain,example$/,'data:text/plain,example');
  await ctx.close();
  ctx = await granted.launch();
  const restarted = await worker(ctx);
  const fresh = await create(ctx,restarted,target);
  await fresh.click('#settings');
  await fresh.waitForSelector('#openNewTab:enabled:checked',{timeout:6000});
  // A required fixture grant cannot be removed, so only stub its release.
  // The saved off state must take priority over a remaining grant.
  await fresh.evaluate(()=>{chrome.permissions.remove=async()=>true});
  await fresh.click('#openNewTab');
  await fresh.waitForSelector('#openNewTab:enabled:not(:checked)',{timeout:6000});
  await create(ctx,restarted,native);
  console.log('PASS opt-in, only native new tabs, explicit URLs intact, restart and opt-out');
} finally { await ctx.close(); }
