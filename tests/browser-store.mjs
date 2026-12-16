// Run with node tests/browser-store.mjs. Only the new temporary Edge profile
// is instrumented. The unpacked files come directly from the verified store ZIP.
import {chromium} from 'playwright';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {strict as assert} from 'node:assert';
import {setTimeout as pause} from 'node:timers/promises';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const {version} = JSON.parse(readFileSync(join(root,'store-tools','listing.json'),'utf8'));
const zip = join(root,'商店发布','01-扩展包','EdgeHistoryArchive-'+version+'.zip');
const digest = createHash('sha256').update(readFileSync(zip)).digest('hex');
assert.equal(digest,readFileSync(zip+'.sha256','utf8').trim().split(/\s/)[0]);
const work = mkdtempSync(join(root,'build','isolated-browser-'));
process.env.TMP = process.env.TEMP = work;
const profile = join(work,'profile'), ext = join(work,'extension');
execFileSync('tar.exe',['-xf',zip,'-C',mkdirSync(ext,{recursive:true})]);
mkdirSync(join(profile,'Default'),{recursive:true});
writeFileSync(join(profile,'First Run'),'');
writeFileSync(join(profile,'Default','Preferences'),JSON.stringify({
  first_run_tabs:[], sync:{suppress_start:true},distribution:{skip_first_run_ui:true,import_history:false,
    import_bookmarks:false},import:{history:false,bookmarks:false},browser:{has_seen_welcome_page:true}
}));
const launch = (seed=false) => chromium.launchPersistentContext(profile,{
  channel:'msedge',headless:true,locale:'zh-CN',ignoreDefaultArgs:['--disable-extensions'],
  args:[...(seed?['--disable-extensions']:['--disable-extensions-except='+ext,'--load-extension='+ext]),'--no-first-run','--disable-sync',
    '--disable-default-apps','--disable-background-networking','--no-default-browser-check',
    '--disable-gpu','--disable-component-update'],
  env:{...process.env,OneDrive:'',OneDriveConsumer:'',OneDriveCommercial:'',
    EHA_DATA:join(work,'data'),EHA_ROOT:join(work,'archive')}
});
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
  await shot('first-run');
  await page.click('#dismissIntro');
  console.log('PASS store ZIP opens on usable search UI; preexisting visits imported with no helper or folder');
  const readEdge=()=>page.evaluate(url=>chrome.history.getVisits({url}),base+'/alpha');
  const before=await readEdge();
  assert.equal(before.length,2);
  await page.click('#settings');
  await page.selectOption('#archiveTheme','dark');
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
