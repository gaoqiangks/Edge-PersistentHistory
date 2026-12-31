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
  await favorite(one).locator('input').check();
  assert.ok(await page.isVisible('#deleteSelected'));
  await page.click('#cancelSelection');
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

  const archived=url=>page.evaluate(async url=>
    (await (await import('./archive-db.js')).readChunk()).filter(r=>r.url===url).map(r=>r.time),url);
  async function waitTimes(read,url,expected) {
    const until=Date.now()+20000;
    let actual;
    do {
      actual=await read(url);
      if (actual.length===expected.length && actual.every((time,i)=>time===expected[i])) return;
      await pause(100);
    } while (Date.now()<until);
    assert.deepEqual(actual,expected,'Unexpected visits for '+url);
  }
  async function twice(url) {
    for (let i=0;i<2;i++) {
      const tab=await ctx.newPage();
      await tab.goto(url);
      await tab.close();
      if (!i) await pause(100);
    }
    const times=await visits(url);
    assert.equal(times.length,2);
    assert.ok(times[0]>times[1] && times[0]-times[1]<60000);
    return times;
  }
  async function saveAndReopen() {
    await page.click('#save');
    await page.waitForSelector('#preferences',{state:'hidden'});
    await page.reload();
    await page.click('#settings');
    assert.equal(await page.isChecked('#syncDeleteBookmarks'),false);
    assert.equal(await page.isChecked('#syncDeleteHistory'),false);
  }
  const manual=origin+'/merge', timed=origin+'/repeat';
  assert.equal(await page.isChecked('#syncMergeHistory'),false);
  assert.equal(await page.isChecked('#syncRepeatHistory'),false);
  await page.check('#syncMergeHistory');
  await saveAndReopen();
  assert.ok(await page.isChecked('#syncMergeHistory'));
  assert.equal(await page.isChecked('#syncRepeatHistory'),false);
  const manualTimes=await twice(manual);
  await waitTimes(archived,manual,manualTimes);
  await page.click('#mergeHistory');
  await page.waitForSelector('#confirmMergeHistory:visible');
  assert.match(await page.innerText('#mergeEdgeNote'),/已开启同步删除.*Edge/);
  await page.click('#cancelMergeHistory');
  assert.deepEqual(await archived(manual),manualTimes);
  assert.deepEqual(await visits(manual),manualTimes);
  await page.click('#mergeHistory');
  await page.waitForSelector('#confirmMergeHistory:visible');
  await page.click('#confirmMergeHistory');
  await page.waitForSelector('#mergeHistoryDialog',{state:'hidden'});
  await waitTimes(visits,manual,[manualTimes[0]]);
  assert.deepEqual(await archived(manual),[manualTimes[0]]);

  if (!await page.isVisible('#preferences')) await page.click('#settings');
  await page.uncheck('#syncMergeHistory');
  await page.fill('#repeatSeconds','60');
  await page.check('#syncRepeatHistory');
  await saveAndReopen();
  assert.equal(await page.isChecked('#syncMergeHistory'),false);
  assert.ok(await page.isChecked('#syncRepeatHistory'));
  assert.equal(await page.inputValue('#repeatSeconds'),'60');
  await page.click('#preferences footer [data-close]');
  const timedTimes=await twice(timed);
  await waitTimes(visits,timed,[timedTimes[0]]);
  assert.deepEqual(await archived(timed),[timedTimes[0]]);
  assert.deepEqual(await visits(manual),[manualTimes[0]]);
  assert.deepEqual(await visits(shared),[original[1]]);
  assert.deepEqual(await visits(local),untouched);
  console.log('PASS independent full merge and repeat-interval sync keep only the newest native visits');

  // A queued operation must not contain a URL or title. Turning off a switch
  // discards its outstanding entries before they can be processed later.
  const pending=await page.evaluate(async origin=>{
    const db=await import('./archive-db.js');
    const cmd=data=>chrome.runtime.sendMessage(data);
    await cmd({op:'configure',enabled:false});
    const {profile}=await cmd({op:'status'});
    const time=Date.now()-10, url=origin+'/paused';
    await db.append([0,1].map(i=>({url,time:time+i,profile,visitId:String(i+1)})),
      {repeatSeconds:60,repeatSince:time,repeatSync:{profile,since:time}});
    const jobs=await db.pendingPrune('repeat');
    const before=(await db.stats()).prune.repeat.pending;
    await cmd({op:'configure',enabled:false,syncRepeatHistory:false});
    const after=await db.pendingPrune('repeat');
    return {before,queued:jobs.length,keptURL:jobs.some(j=>'url' in j || 'title' in j),after:after.length};
  },origin);
  assert.deepEqual(pending,{before:1,queued:1,keptURL:false,after:0});
  console.log('PASS turning off cleanup cancels queued work without retaining page text');
} finally { await ctx.close(); }
