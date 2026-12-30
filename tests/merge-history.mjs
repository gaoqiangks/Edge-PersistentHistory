// Verified shipping ZIP, disposable profile, synthetic visits and a local bookmark.
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {desktop} from './desktop.mjs';

const {launch} = desktop('merge');
const ctx = await launch();
try {
  const worker = w => w.url().endsWith('/background.js');
  const sw = ctx.serviceWorkers().find(worker) || await ctx.waitForEvent('serviceworker',{predicate:worker});
  const target = new URL('history.html',sw.url()).href;
  const page = ctx.pages().find(p=>p.url()===target) || await ctx.newPage();
  if (page.url()!==target) await page.goto(target);
  page.setDefaultTimeout(15000);
  const cmd = (op,data={}) => page.evaluate(input=>chrome.runtime.sendMessage(input),{op,...data});
  async function waitForStatus(predicate) {
    for (let i = 0; i < 200; i++) {
      const s = await cmd('status');
      if (predicate(s)) return s;
      await delay(100);
    }
    throw new Error('Timed out waiting for archive status');
  }
  const idle = () => waitForStatus(s=>s.configured && s.connected && !s.scanning && !s.pending);
  const append = rows => page.evaluate(async batch=>(await import('./archive-db.js')).append(batch),rows);
  await idle();
  const initial = await cmd('status');
  // A merge and a repeat-visit policy are not manual deletions. Even with
  // both opt-ins enabled, neither may mutate native Edge records.
  assert.equal((await cmd('configure',{enabled:true,syncDeleteBookmarks:true,syncDeleteHistory:true})).ok,true);

  // A real Edge visit in this profile must stay in Edge, but not reappear on rescan.
  const origin = 'https://merge.example.test/';
  const nativeUrl = origin+'rescan', url = origin+'Page';
  const tab = await ctx.newPage();
  await tab.route(nativeUrl,route=>route.fulfill({contentType:'text/html',body:'<title>test</title>'}));
  await tab.goto(nativeUrl);
  await tab.close();
  const native = () => page.evaluate(url=>chrome.history.getVisits({url}),nativeUrl);
  const visits = await native();
  assert.equal(visits.length,1);
  await waitForStatus(s=>s.count>initial.count);
  await idle();
  const bookmark = await page.evaluate(url=>chrome.bookmarks.create({url,title:'同址书签'}),url);
  const readBookmark = () => page.evaluate(id=>chrome.bookmarks.get(id),bookmark.id);
  const saved = await readBookmark();

  // Scatter repeated visits across 1,000-row batches in both date and insertion order.
  const time = 946684800000;
  const newest = {url,time:time+2000,title:'合并样本新',device:'平板',isLocal:false};
  const older = {url,time,title:'合并样本旧',device:'旧设备'};
  const variants = [url+'?q=A',url+'?q=a',url+'#A',origin+'page'];
  const seed = [older,newest,...Array.from({length:1001},(_,i)=>({url:origin+i,time:time+i+2})),
    {...older,time:time+1},...variants.map(url=>({url,time})),
    {url:nativeUrl,time:Math.trunc(visits[0].visitTime)+1,device:'平板'}];
  assert.equal(await append(seed),seed.length);
  const {preview} = await cmd('previewHistoryMerge');
  assert.equal(preview.removed,3);
  assert.equal(preview.remaining,preview.total-3);
  await append([{url:origin+'late',time}]);
  const before = await cmd('status');
  assert.equal((await cmd('mergeHistory',{preview})).ok,false,'Reject a stale confirmation');
  assert.equal((await cmd('status')).count,before.count);

  // The current search excludes the second duplicate group. Merge must still cover it.
  await page.reload();
  await page.fill('#search','合并样本');
  await page.press('#search','Shift+Enter');
  const shown = n=>page.waitForFunction(n=>document.querySelectorAll('#results .entry').length===n,n);
  await shown(3);
  await page.click('#settings');
  const previewDialog = async()=>{
    await page.click('#mergeHistory');
    await page.waitForSelector('#mergeHistoryDialog[open] #confirmMergeHistory:enabled');
    assert.match(await page.innerText('#mergeHistorySummary'),/\b3\b/);
  };
  await previewDialog();
  await page.click('#cancelMergeHistory');
  assert.equal((await cmd('status')).count,before.count);
  assert.equal((await cmd('status')).deletionVersion,before.deletionVersion);
  await previewDialog();
  await page.click('#confirmMergeHistory');
  await page.waitForSelector('#mergeHistoryDialog',{state:'hidden'});
  await shown(1);
  await page.click('#mergeHistory');
  await page.waitForFunction(()=>document.querySelector('#mergeHistorySummary').textContent.includes('无需合并'));
  assert.ok(await page.isHidden('#confirmMergeHistory'));
  await page.click('#cancelMergeHistory');
  assert.equal(await page.inputValue('#search'),'合并样本');
  assert.equal(await page.textContent('#results .record-title'),newest.title);
  const after = await cmd('status');
  assert.equal(after.count,before.count-3);
  assert.ok(after.deletionVersion>before.deletionVersion);
  assert.ok(!after.devices.includes(older.device) && after.devices.includes(newest.device));
  const rows = await page.evaluate(async()=>(await import('./archive-db.js')).readChunk());
  const kept = rows.filter(r=>r.url===url);
  assert.equal(kept.length,1);
  for (const [key,value] of Object.entries(newest)) assert.equal(kept[0][key],value);
  for (const variant of variants) assert.ok(rows.some(r=>r.url===variant));
  assert.deepEqual(await native(),visits);
  assert.deepEqual(await readBookmark(),saved);
  assert.equal((await cmd('rescan')).ok,true);
  await idle();
  // A rescan may discover unrelated browser-generated entries. Verify the
  // complete set of fixture visits, including the retired native visit.
  const fixture = async()=>page.evaluate(async prefix=>
    (await (await import('./archive-db.js')).readChunk()).filter(r=>r.url.startsWith(prefix)).map(r=>r.id),origin);
  assert.deepEqual(await fixture(),rows.filter(r=>r.url.startsWith(origin)).map(r=>r.id));
  assert.equal(await append(seed),0,'Reimport must not resurrect discarded visits');
  assert.deepEqual(await fixture(),rows.filter(r=>r.url.startsWith(origin)).map(r=>r.id));
  assert.equal(await append([{url,time:time+3000}]),1,'New visits must still be recorded');
  console.log('PASS archive-wide URL merge, preview, cancellation, stale confirmation, rescan and native data');

  // Use live Edge visits so this also exercises the capture queue and the settings form.
  const repeatUrl = origin+'repeat';
  const setIntervalSeconds = async seconds=>{
    if (!await page.isVisible('#preferences')) await page.click('#settings');
    await page.fill('#repeatSeconds',String(seconds));
    await page.click('#save');
    await page.waitForSelector('#preferences',{state:'hidden'});
    assert.equal((await cmd('status')).repeatSeconds,seconds);
  };
  const visit = async()=>{
    const t = await ctx.newPage();
    await t.route(repeatUrl,route=>route.fulfill({contentType:'text/html',body:'<title>重复访问</title>'}));
    await t.goto(repeatUrl);
    await t.close();
    // Wait for capture before testing for an idle queue.
    await waitForStatus(s=>s.pending>0);
  };
  const nativeTimes = () => page.evaluate(async url=>(await chrome.history.getVisits({url}))
    .map(v=>Math.trunc(v.visitTime)).sort((a,b)=>b-a),repeatUrl);
  const archiveTimes = () => page.evaluate(async url=>{
    const db = await import('./archive-db.js');
    return (await db.readChunk()).filter(r=>r.url===url).map(r=>r.time);
  },repeatUrl);
  await setIntervalSeconds(60);
  await visit();
  await page.waitForTimeout(1000);
  await visit();
  await idle();
  const times = await nativeTimes();
  assert.equal(times.length,2);
  assert.ok(times[0]>times[1] && times[0]-times[1]<60000);
  assert.deepEqual(await archiveTimes(),[times[0]]);
  assert.equal((await cmd('rescan')).ok,true);
  await idle();
  assert.deepEqual(await archiveTimes(),[times[0]]);
  assert.deepEqual(await nativeTimes(),times);

  await setIntervalSeconds(0);
  await visit();
  await idle();
  const allTimes = await nativeTimes();
  assert.equal(allTimes.length,3);
  assert.deepEqual(await archiveTimes(),[allTimes[0],times[0]]);
  console.log('PASS repeat interval keeps the latest visit, survives rescan and switches off at zero');

  // Late arrivals can bridge two groups. Exact boundaries count, one ms
  // beyond the limit starts a new group. Older history stays independent.
  const grouped = await page.evaluate(async ({url,time})=>{
    const db=await import('./archive-db.js');
    const options={repeatSince:time,repeatSeconds:60};
    const row=offset=>({time:time+offset,url,device:'D'+offset});
    const add=(...offsets)=>db.append(offsets.map(row),options);
    const read=async()=> (await db.readChunk(null,100, time-1,time+300000))
      .filter(v=>v.url===url).map(v=>v.time-time);
    await add(-1,120000,0);
    const delta=await add(60000);
    const bridged=await read();
    await add(240001,180001,30000,90000);
    const final=await read();
    const devices=(await db.stats()).devices.filter(d=>/^D-?\d+$/.test(d)).sort();
    return {bridged,final,delta,devices};
  },{url:origin+'interval',time:time+10000000});
  assert.deepEqual(grouped,{bridged:[120000,-1],final:[240001,120000,-1],
    delta:0,devices:['D-1','D120000','D240001']});
  console.log('PASS out-of-order groups, inclusive boundary, pre-setting history and device counts');
} finally { await ctx.close(); }
