// Run with node tests/browser-store.mjs. Only the new temporary Edge profile
// is instrumented. The unpacked files come directly from the verified store ZIP.
import {strict as assert} from 'node:assert';
import {desktop} from './desktop.mjs';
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
  const readEdge=()=>page.evaluate(url=>chrome.history.getVisits({url}),base+'/alpha');
  const before=await readEdge();
  assert.equal(before.length,2);
  await page.click('#settings');
  await page.selectOption('#archiveTheme','dark');
  await page.selectOption('#dateFormat','DD/MM/YYYY');
  await page.selectOption('#timeFormat','hh:mm A');
  await page.check('#dateTimeInline');
  assert.match(await page.innerText('#dateTimePreview'),/\d{2}\/\d{2}\/\d{4}\s+(上午|下午) \d{2}:\d{2}(?!:)/);
  await checkVisitTimes(page,true);
  await page.click('[data-color="#9fddff"]');
  await page.fill('#delayInput','140');
  await page.click('#delayApply');
  await page.click('#toggle');
  await until(async()=>!(await status()).enabled,'paused');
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
  assert.equal(await page.inputValue('#highlightColor'),'#9fddff');
  assert.equal(await page.inputValue('#delayInput'),'140');
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  await checkVisitTimes(page,true);
  await page.fill('#search','/apa');
  await page.press('#search','Enter');
  await page.waitForSelector('.by-score .entry');
  const rankedTimes=await checkVisitTimes(page,true);
  await page.locator('.entry input').first().check();
  await page.click('#settings');
  await page.click('#dateTimeReset');
  await page.click('#preferences footer [data-close]');
  assert.equal(await page.inputValue('#search'),'/apa');
  assert.ok(await page.locator('.entry input').first().isChecked());
  assert.deepEqual(await checkVisitTimes(page),rankedTimes);
  console.log('PASS visit dates and times, preview, reload, fuzzy results and reset without losing selection');
  await verifySearch(page,shot,base);
  await page.fill('#search',''); await page.press('#search','Enter'); await page.waitForFunction(()=>document.querySelectorAll('.entry').length===7);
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
  await worker(ctx);
  const after=await ctx.newPage();
  await after.goto(pageURL);
  await after.waitForSelector('.entry');
  assert.equal(await after.locator('.entry').count(),8);
  assert.equal(await after.locator('html').getAttribute('data-theme'),'dark');
  assert.ok(!existsSync(join(work,'archive')));
  console.log('PASS persisted on disk across a full fresh Edge restart; no external installer or directory needed');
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
