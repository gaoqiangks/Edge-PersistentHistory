// All native mutations run only in the ZIP fixture's disposable, sync-disabled profile.
import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {desktop} from './desktop.mjs';

const {launch}=desktop('native-delete');
const ctx=await launch();
try {
  const host='native-delete.example.test', origin='https://'+host;
  const shared=origin+'/shared', other=origin+'/other', local=origin+'/local';
  await ctx.setOffline(true);
  await ctx.route(/^https?:\/\//,route=>new URL(route.request().url()).origin===origin
    ? route.fulfill({contentType:'text/html',body:'<title>Deletion fixture</title>'})
    : route.abort());
  const worker=w=>w.url().endsWith('/background.js');
  const sw=ctx.serviceWorkers().find(worker)||await ctx.waitForEvent('serviceworker',{predicate:worker});
  const target=new URL('history.html',sw.url()).href;
  const page=ctx.pages().find(p=>p.url()===target)||await ctx.newPage();
  if (page.url()!==target) await page.goto(target);
  page.setDefaultTimeout(15000);
  await page.waitForSelector('#app:visible');
  const visits=url=>page.evaluate(async url=>(await chrome.history.getVisits({url}))
    .map(v=>Math.trunc(v.visitTime)).sort((a,b)=>b-a),url);
  const bookmarks=()=>page.evaluate(async url=>(await chrome.bookmarks.search({url})).map(b=>b.id),shared);
  const [one,two]=await page.evaluate(async url=>{
    const a=await chrome.bookmarks.create({url,title:'同址书签甲'});
    const b=await chrome.bookmarks.create({url,title:'同址书签乙'});
    return [a.id,b.id];
  },shared);
  for (const url of [shared,other,shared,local]) {
    const tab=await ctx.newPage();
    await tab.goto(url);
    await tab.close();
  }
  const original=await visits(shared), keep=await visits(other), untouched=await visits(local);
  assert.equal(original.length,2);
  assert.ok(original[0]>original[1] && keep.length===1 && untouched.length===1);
  for (let i=0;i<150;i++) {
    const count=await page.evaluate(async host=>
      (await (await import('./archive-db.js')).readChunk()).filter(r=>r.domain===host).length,host);
    if (count===4) break;
    if (i===149) assert.fail('Fixture visit capture timed out');
    await pause(100);
  }

  const favorite=id=>page.locator('.entry[data-id="bookmark:'+id+'"]');
  const history=url=>page.locator('.entry[data-kind=history]').filter({has:page.locator('a.record[href="'+url+'"]')});
  async function configure(before,after) {
    await page.click('#settings');
    const controls=['#syncDeleteBookmarks','#syncDeleteHistory'];
    assert.deepEqual(await Promise.all(controls.map(id=>page.isChecked(id))),before);
    for (let i=0;i<controls.length;i++) await page.setChecked(controls[i],after[i]);
    await page.click('#save');
    await page.waitForSelector('#preferences',{state:'hidden'});
    await page.reload();
    await page.fill('#search',host);
    await page.press('#search','Shift+Enter');
    await history(shared).first().waitFor();
  }
  async function removeOne(row) {
    const id=await row.getAttribute('data-id');
    await row.locator('button[aria-expanded]').click();
    await page.click('#menu [data-action=delete]');
    assert.equal(await page.isVisible('#deleteDialog'),false);
    await page.locator('.entry[data-id="'+id+'"]').waitFor({state:'detached'});
  }
  await configure([false,false],[true,false]);
  await page.click('#scopes [data-scope="bookmarks"]');
  await favorite(one).waitFor();
  assert.ok(await page.isVisible('#deleteSelected'));
  await removeOne(favorite(one));
  assert.deepEqual(await bookmarks(),[two]);
  assert.deepEqual(await visits(shared),original);
  await page.click('#scopes [data-scope="all"]');
  await history(local).waitFor();
  await removeOne(history(local));
  assert.deepEqual(await visits(local),untouched);

  await configure([true,false],[false,true]);
  await favorite(two).locator('input').check();
  assert.ok(await page.isDisabled('#deleteSelected'));
  await page.click('#cancelSelection');
  const latest=history(shared).filter({has:page.locator('time[datetime="'+new Date(original[0]).toISOString()+'"]')});
  await removeOne(latest);
  assert.deepEqual(await visits(shared),[original[1]]);
  assert.deepEqual(await visits(other),keep);
  assert.deepEqual(await bookmarks(),[two]);
  console.log('PASS independent deletion settings, same-URL bookmarks and individual native visits');

  await configure([false,true],[true,true]);
  async function mixed(confirm) {
    await favorite(two).locator('input').check();
    await history(other).locator('input').check();
    await page.click('#deleteSelected');
    await page.waitForSelector('#deleteDialog[open]');
    assert.match(await page.innerText('#deleteDialog'),/Edge/);
    await page.click(confirm?'#confirmDelete':'#cancelDelete');
    await page.waitForSelector('#deleteDialog',{state:'hidden'});
  }
  await mixed(false);
  assert.deepEqual(await bookmarks(),[two]);
  assert.deepEqual(await visits(other),keep);
  await mixed(true);
  await favorite(two).waitFor({state:'detached'});
  await history(other).waitFor({state:'detached'});
  assert.deepEqual(await bookmarks(),[]);
  assert.deepEqual(await visits(other),[]);
  assert.deepEqual(await visits(shared),[original[1]]);
  assert.deepEqual(await visits(local),untouched);
  assert.equal(await history(shared).count(),1);
  await configure([true,true],[false,false]);
  await page.click('#settings');
  assert.equal(await page.isChecked('#syncDeleteBookmarks'),false);
  assert.equal(await page.isChecked('#syncDeleteHistory'),false);
  console.log('PASS mixed deletion cancellation and confirmation leave unrelated Edge entries untouched');
} finally { await ctx.close(); }
