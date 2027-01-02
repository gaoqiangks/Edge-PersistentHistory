// Run with node tests/browser-store.mjs. Only the new temporary Edge profile
// is instrumented. The unpacked files come directly from the verified store ZIP.
import {strict as assert} from 'node:assert';
import {desktop,openLibraryTab,openSettings,closeSettings,selectSection} from './desktop.mjs';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';

const {work,launch}=desktop('browser');
async function until(probe, label) {
  for (let i=0; i<150; i++) {
    const result = await probe();
    if (result) return result;
    await pause(80);
  }
  throw Error('Timeout: '+label);
}
const worker = ctx => until(()=>ctx.serviceWorkers().find(w=>w.url().endsWith('/background.js')),'worker');
import {createServer} from 'node:http';
import {verifySearch} from './search-ui.mjs';
const server=createServer((req,res)=>{
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
  res.end('<title>资料检索 '+req.url+'</title>local test only');
});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const base='http://127.0.0.1:'+server.address().port;
const errors=[];
// Compare visible row text with each visit's ISO value in the browser's own timezone.
async function checkVisitTimes(page,custom=false){
  // The settings tab applies date preferences via a storage event. Wait for
  // it before measuring geometry on the independent library page.
  await page.waitForFunction(inline=>{
    const times=document.querySelectorAll('.entry time');
    return times.length && Array.from(times).every(t=>t.classList.contains('inline-time')===inline);
  },custom,{polling:60});
  const visits=await page.locator('.entry').evaluateAll((rows,custom)=>rows.map(row=>{
    const time=row.querySelector('time'), d=new Date(time.dateTime);
    const pad=n=>String(n).padStart(2,'0');
    const y=d.getFullYear(), m=pad(d.getMonth()+1), day=pad(d.getDate());
    const h=d.getHours(), min=pad(d.getMinutes());
    const expected=custom
      ? [day,m,y].join('/')+' '+(h<12?'上午':'下午')+' '+pad(h%12||12)+':'+min
      : [y,m,day].join('-')+' '+[pad(h),min,pad(d.getSeconds())].join(':');
    const date=time.querySelector('.visit-date').getBoundingClientRect();
    const clock=time.querySelector('.visit-clock').getBoundingClientRect();
    const inline=clock.left>=date.right && clock.top<date.bottom;
    return {iso:d.toISOString(),actual:time.innerText.replace(/\s+/g,' ').trim(),expected,inline};
  }),custom);
  assert.ok(visits.length);
  for(const visit of visits){
    assert.equal(visit.actual,visit.expected,visit.iso);
    assert.equal(visit.inline,custom);
  }
  return visits.map(visit=>visit.iso);
}
async function verifyDelete(page) {
  const entries=page.locator('.entry');
  const waitForCount=n=>page.waitForFunction(n=>document.querySelectorAll('.entry').length===n &&
    document.querySelector('#loading').hidden,n,{timeout:9000});
  const firstY=()=>entries.first().evaluate(e=>e.getBoundingClientRect().top+scrollY);
  const ids=()=>entries.evaluateAll(nodes=>nodes.map(e=>e.dataset.id));
  const send=(op,fields={})=>page.evaluate(input=>chrome.runtime.sendMessage(input),{op,...fields});
  const native=()=>page.evaluate(url=>chrome.history.getVisits({url}),base+'/alpha');
  const before=await native();
  await waitForCount(8);
  for(const width of [360,1280]){
    await page.setViewportSize({width,height:850});
    // Resizing delivers a matchMedia change asynchronously. Measure the
    // selection only once the expected sidebar state is actually visible.
    const narrow=width<=840;
    await page.waitForSelector(narrow?'#navOpen:visible':'#sidebar:visible');
    assert.equal(await page.isVisible('#mobileScopes'),narrow);
    assert.equal(await page.isVisible('#sidebar'),!narrow);
    assert.ok(await page.isHidden('#bulk'));
    const y=await firstY();
    assert.ok(await page.isDisabled('#deleteSelected'));
    await entries.first().locator('input').check();
    assert.ok(await page.isVisible('#bulk'));
    assert.ok(await page.locator('#bulk').evaluate(el=>el.getBoundingClientRect().top>innerHeight/2));
    assert.equal(await firstY(),y);
    assert.ok(await page.isEnabled('#deleteSelected'));
    assert.ok(await page.locator('#bulk').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.click('#cancelSelection');
    assert.ok(await page.isHidden('#bulk'));
    assert.equal(await firstY(),y);
  }
  console.log('PASS selection and cancellation at mobile and desktop widths do not shift the first row');

  // Two visits to one URL have different IDs. The row menu must act on its
  // own visit, even when other rows are selected.
  const alpha=entries.filter({has:page.locator('a.record[href="'+base+'/alpha"]')});
  assert.equal(await alpha.count(),2);
  const remove=await alpha.first().getAttribute('data-id');
  const original=await ids();
  const other=entries.filter({has:page.locator('a.record[href="'+base+'/beta"]')});
  await other.locator('input').check();
  const second=await page.context().newPage();
  await second.goto(page.url());
  await second.locator('.entry[data-id="'+remove+'"] input').check();
  await second.click('#saveSelected');
  await second.waitForSelector('#download[open]');
  await page.bringToFront();
  await alpha.first().locator('button').click();
  await page.click('#menu [data-action=delete]');
  assert.equal(await page.isVisible('#deleteDialog'),false);
  await waitForCount(7);
  assert.deepEqual(await ids(),original.filter(id=>id!==remove));
  assert.ok(await other.locator('input').isChecked());
  await second.waitForSelector('#download[open]',{state:'hidden',timeout:7000});
  await second.waitForSelector('.entry[data-id="'+remove+'"]',{state:'detached',timeout:7000});
  await second.close();
  assert.equal(await alpha.count(),1);
  assert.equal((await send('deleteVisits',{ids:[remove]})).deleted,0);
  assert.equal((await send('deleteVisits',{ids:['bad-id']})).ok,false);
  assert.deepEqual(await native(),before);

  await page.click('[data-mode=regex]');
  await page.fill('#search','/live$');
  await page.press('#search','Shift+Enter');
  await waitForCount(2);
  const selected=await ids();
  await entries.first().locator('input').check();
  await page.check('#selectLoaded');
  await page.click('#deleteSelected');
  await page.waitForSelector('#deleteDialog:visible');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'cancelDelete');
  assert.match(await page.innerText('#deleteDialog'),/2 条.*[\s\S]*Edge/);
  assert.equal((await send('status')).count,7);
  await page.keyboard.press('Escape');
  assert.deepEqual(await ids(),selected);
  await page.click('#deleteSelected');
  await page.click('#cancelDelete');
  assert.deepEqual(await ids(),selected);
  assert.equal(await page.locator('.entry input:checked').count(),2);
  await page.click('#deleteSelected');
  await page.click('#confirmDelete');
  await waitForCount(0);
  await page.waitForSelector('#empty:visible');
  assert.equal(await page.inputValue('#search'),'/live$');
  assert.equal((await send('status')).count,5);
  await send('rescan');
  const s=await until(async()=>{
    const s=await send('status');
    return !s.pending&&!s.scanning&&s;
  },'rescan after delete');
  assert.equal(s.count,5);
  assert.equal(s.deletionVersion,2);
  assert.deepEqual(await native(),before);
  await page.reload();
  await waitForCount(5);
  assert.deepEqual(await ids(),original.filter(id=>id!==remove&&!selected.includes(id)));
  const revisit=await page.context().newPage();
  await revisit.goto(base+'/alpha');
  await until(async()=> (await send('status')).count===6,'new visit to the same URL');
  await revisit.close();
  console.log('PASS menu and bulk deletion, cancel, re-scan suppression, same URL revisit, original history intact');
  // Exercise multiple IDB request batches and the first delete after upgrading
  // a multi-device archive whose stored summary has no per-device counts.
  const migration=await page.evaluate(async()=>{
    const db=await import('./archive-db.js');
    const before=await db.stats();
    const items=Array.from({length:211},(_,i)=>({time:i+1,url:'https://sample.test/'+i,
      title:'Temporary sample',device:'测试设备'}));
    await db.append(items);
    const summary=await db.stats();
    await db.setMeta('stats',summary);
    const rows=await db.readChunk(null,300,0,300);
    const ids=rows.map(row=>row.id);
    const response=await chrome.runtime.sendMessage({op:'deleteVisits',ids:[...ids,ids[0]]});
    const replayed=await db.append(items);
    const after=await db.stats();
    const invisible=(await db.getRows(ids)).every(r=>r===undefined);
    return {response,replayed,invisible,restored:before.count===after.count &&
      before.devices.join()===after.devices.join() && summary.devices.includes('测试设备')};
  });
  assert.deepEqual(migration,{response:{ok:true,deleted:211},replayed:0,invisible:true,restored:true});
  console.log('PASS legacy multi-device summary, deletion across batches and deduplication');
}
let ctx;
try{
  // Seed the new browser profile through ordinary navigation. Never use a normal profile.
  ctx=await launch(true);
  const seed=await ctx.newPage();
  for (const suffix of ['/alpha','/beta','/alpha']) await seed.goto(base+suffix);
  await pause(350);
  await ctx.close();
  ctx=await launch();
  ctx.on('weberror',e=>errors.push(e.error().message));
  const sw=await worker(ctx);
  const pageURL=new URL('history.html',sw.url()).href;
  const page=await until(()=>ctx.pages().find(p=>p.url()===pageURL),'fresh install');
  page.setDefaultTimeout(9000);
  const status=()=>page.evaluate(()=>chrome.runtime.sendMessage({op:'status'}));
  const command=(op,fields={})=>page.evaluate(input=>chrome.runtime.sendMessage(input),{op,...fields});
  const shot=async name=>page.screenshot({path:join(work,name+'.png'),animations:'disabled'});
  const settled=async expected=>until(async()=>{
    const s=await status();
    return s.enabled&&!s.scanning&&!s.pending&&s.count===expected&&s;
  },'archived '+expected+' records');
  const boot=await settled(3);
  assert.ok(!boot.warning && !boot.root && !boot.waiting && boot.configured);
  assert.equal(await page.locator('#setup').isVisible(),false);
  await page.waitForSelector('.entry');
  await checkVisitTimes(page);
  await shot('first-run');
  await page.click('#dismissIntro');
  console.log('PASS store ZIP opens on usable search UI; preexisting visits imported with no helper or folder');
  const fresh=await openLibraryTab(ctx,sw);
  await fresh.keyboard.type('alpha');
  assert.equal(await fresh.inputValue('#search'),'alpha');
  await fresh.press('#search','Shift+Enter');
  await fresh.waitForSelector('.entry .matched');
  assert.equal(await fresh.locator('.entry').count(),2);
  await fresh.locator('.entry input').first().check();
  assert.equal(await fresh.locator('.entry input:checked').count(),1);
  assert.equal(await page.locator('.entry input:checked').count(),0);
  assert.equal(await page.inputValue('#search'),'');
  const current=await status();
  assert.equal(current.pending,0);
  assert.equal(current.count,boot.count);
  await fresh.close();
  await page.bringToFront();
  console.log('PASS explicit library tab has independent search and selection with no self-capture');
  const readEdge=()=>page.evaluate(url=>chrome.history.getVisits({url}),base+'/alpha');
  const before=await readEdge();
  assert.equal(before.length,2);
  await page.emulateMedia({colorScheme:'light'});
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='light');
  await page.mouse.move(0,0);
  const entryColors=()=>page.locator('.entry').first().evaluate(row=>[
    getComputedStyle(row.querySelector('.record-title')).color,
    getComputedStyle(row.querySelector('.record-url')).color,
    getComputedStyle(row.closest('.day-list')).borderTopColor
  ]);
  const lightEntry=await entryColors();
  let prefs=await openSettings(page,'appearance');
  await prefs.click('#archiveTheme label:has(input[value=dark])');
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
  const darkEntry=await entryColors();
  assert.ok(darkEntry.every((color,i)=>color!==lightEntry[i]),'History titles, URLs and list borders switch themes');
  await prefs.selectOption('#dateFormat','DD/MM/YYYY');
  await prefs.selectOption('#timeFormat','hh:mm A');
  await prefs.check('#dateTimeInline');
  assert.match(await prefs.innerText('#dateTimePreview'),/\d{2}\/\d{2}\/\d{4}\s+(上午|下午) \d{2}:\d{2}(?!:)/);
  await checkVisitTimes(page,true);
  await prefs.click('[data-color="#9fddff"]');
  await selectSection(prefs,'search');
  await prefs.fill('#delayInput','140');
  await prefs.click('#delayApply');
  await selectSection(prefs,'archive');
  await prefs.click('#toggle');
  await until(async()=>!(await status()).enabled,'paused');
  await closeSettings(prefs);
  const test=await ctx.newPage();
  await test.goto(base+'/paused');
  await pause(400);
  assert.equal((await status()).count,3);
  await command('configure',{enabled:true});
  await settled(4);
  await command('configure',{enabled:true,exclude:'127.0.0.1'});
  await test.goto(base+'/excluded');
  await pause(350);
  assert.equal((await status()).pending,0);
  await command('configure',{enabled:true,exclude:''});
  for (const suffix of ['/live','/live?query=second','/live']) await test.goto(base+suffix);
  await settled(7);
  assert.deepEqual(await readEdge(),before);
  await page.bringToFront();
  await page.reload();
  await page.waitForSelector('.entry');
  prefs=await openSettings(page,'appearance');
  assert.equal(await prefs.inputValue('#highlightColor'),'#9fddff');
  await selectSection(prefs,'search');
  assert.equal(await prefs.inputValue('#delayInput'),'140');
  await closeSettings(prefs);
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  assert.deepEqual(await entryColors(),darkEntry);
  await checkVisitTimes(page,true);
  await page.fill('#search','/apa');
  await page.press('#search','Shift+Enter');
  await page.waitForSelector('.by-score .entry');
  const rankedTimes=await checkVisitTimes(page,true);
  await page.locator('.entry input').first().check();
  prefs=await openSettings(page,'appearance');
  await prefs.click('#dateTimeReset');
  await closeSettings(prefs);
  assert.equal(await page.inputValue('#search'),'/apa');
  assert.ok(await page.locator('.entry input').first().isChecked());
  assert.deepEqual(await checkVisitTimes(page),rankedTimes);
  console.log('PASS visit dates and times, preview, reload, fuzzy results and reset without losing selection');
  await verifySearch(page,shot,base);
  await page.fill('#search',''); await page.press('#search','Shift+Enter'); await page.waitForFunction(()=>document.querySelectorAll('.entry').length===7);
  await page.click('#popular');
  await page.waitForSelector('#sitesList button.site');
  assert.match(await page.textContent('#sitesList'),/127\.0\.0\.1/);
  await page.keyboard.press('Escape');
  await command('rescan');
  await settled(8); // Earlier excluded URL is available again after clearing exclusion.
  await command('rescan');
  await settled(8);
  assert.deepEqual(await readEdge(),before);
  assert.deepEqual(errors,[]);
  console.log('PASS live capture, pause, exclusions, rescan, native history unchanged, device settings and top sites');
  await ctx.close();
  ctx=await launch();
  const restarted=await worker(ctx);
  ctx.on('weberror',e=>errors.push(e.error().message));
  const after=await openLibraryTab(ctx,restarted);
  await after.waitForSelector('.entry');
  assert.equal(await after.locator('.entry').count(),8);
  assert.equal(await after.locator('html').getAttribute('data-theme'),'dark');
  assert.ok(!existsSync(join(work,'archive')));
  console.log('PASS explicit library tab restores history and theme after Edge restart without a helper or folder');
  await verifyDelete(after);
  assert.deepEqual(errors,[]);
  // Seed the legacy storage shape without starting a native helper. The next
  // startup must respect a deliberate pause and must not reuse the old path
  // as permission to write to an arbitrary local folder.
  await after.evaluate(async()=>{
    await chrome.runtime.sendMessage({op:'configure',enabled:false});
    await chrome.storage.local.set({
      configured:true,enabled:false,deviceName:'旧版测试设备',exclude:'skipped.example',
      activeRoot:'original-folder',backupDays:7,waiting:true,
      lastSync:1234,lastScan:1234,fault:'Legacy helper unavailable'
    });
    await chrome.storage.local.remove('localArchive');
  });
  await ctx.close();
  ctx=await launch();
  const updated=await worker(ctx);
  await until(()=>updated.evaluate(async()=>(await chrome.storage.local.get('localArchive')).localArchive),'migrated');
  const config=await updated.evaluate(()=>chrome.storage.local.get(null));
  assert.equal(config.enabled,false);
  assert.equal(config.activeRoot,'');
  assert.equal(config.deviceName,'旧版测试设备');
  assert.equal(config.exclude,'skipped.example');
  assert.equal(config.waiting,false);
  assert.equal(config.backupDays,0);
  assert.equal(config.fault,'');
  assert.ok(!existsSync(join(work,'archive')));
  console.log('PASS legacy settings simulation: pause, exclusions and device preserved, folder permission not inferred');
}finally{
  await ctx?.close();
  server.close();
  server.closeAllConnections();
}
