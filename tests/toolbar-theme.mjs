// Run with node tests/toolbar-theme.mjs. Only the new temporary Edge profile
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
const work = mkdtempSync(join(root,'build','isolated-theme-'));
process.env.TMP = process.env.TEMP = work;
const profile = join(work,'profile'), ext = join(work,'extension');
execFileSync('tar.exe',['-xf',zip,'-C',mkdirSync(ext,{recursive:true})]);
mkdirSync(join(profile,'Default'),{recursive:true});
writeFileSync(join(profile,'First Run'),'');
writeFileSync(join(profile,'Default','Preferences'),JSON.stringify({
  first_run_tabs:[], sync:{suppress_start:true},distribution:{skip_first_run_ui:true,import_history:false,
    import_bookmarks:false},import:{history:false,bookmarks:false},browser:{has_seen_welcome_page:true}
}));
const launch = () => chromium.launchPersistentContext(profile,{
  channel:'msedge',headless:true,locale:'zh-CN',ignoreDefaultArgs:['--disable-extensions'],
  args:['--disable-extensions-except='+ext,'--load-extension='+ext,'--no-first-run','--disable-sync',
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
const status = async page=>{
  await page.waitForSelector('#app:visible',{timeout:10000});
  await page.click('#settings');
  await page.waitForSelector('#archiveTheme:visible');
  const s=await page.evaluate(()=>chrome.runtime.sendMessage({op:'status'}));
  assert.ok(s.configured && s.enabled && s.connected && !s.root);
};
// Use a child CDP session scoped to our extension's offscreen document. No
// changes are made to Windows, the active Edge configuration, or its theme.
async function emulatedMedia(ctx, offscreenURL) {
  const probe = await ctx.newPage();
  const cdp = await ctx.newCDPSession(probe);
  const target = await until(async()=>(await cdp.send('Target.getTargets')).targetInfos
    .find(t=>t.url===offscreenURL),'offscreen page');
  const {sessionId} = await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false});
  let seq=0;
  function send(method,params) {
    const id=++seq;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('CDP timeout '+method)),5000);
      const listener=event=>{
        if(event.sessionId!==sessionId) return;
        const msg=JSON.parse(event.message);
        if(msg.id!==id) return;
        clearTimeout(timer);
        cdp.off('Target.receivedMessageFromTarget',listener);
        if(msg.error) reject(Error(msg.error.message)); else resolve(msg.result);
      };
      cdp.on('Target.receivedMessageFromTarget',listener);
      cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id,method,params})}).catch(reject);
    });
  }
  return async value=>{
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value}]});
    const {result}=await send('Runtime.evaluate',{expression:"matchMedia('(prefers-color-scheme: dark)').matches"});
    assert.equal(result.value,value==='dark');
  };
}
console.log('Isolated Edge test',work,digest);
let target;
let ctx=await launch();
try {
  const sw=await worker(ctx);
  target=new URL('history.html',sw.url()).href;
  const page=await until(()=>ctx.pages().find(p=>p.url()===target),'install UI');
  await status(page);
  assert.equal(await page.inputValue('#archiveTheme'),'auto');
  assert.equal(await page.inputValue('#toolbarTone'),'auto');
  const media=await emulatedMedia(ctx,new URL('offscreen.html',sw.url()).href);
  await page.close();
  assert.equal(ctx.pages().some(p=>p.url()===target),false);
  await sw.evaluate(()=>{
    const apply=chrome.action.setIcon.bind(chrome.action);
    self.themeLog=[];
    chrome.action.setIcon=async details=>{await apply(details); self.themeLog.push(details.path)};
  });
  const initial=await sw.evaluate(async()=>(await chrome.runtime.sendMessage({type:'read-appearance'})).dark);
  assert.equal(typeof initial,'boolean');
  for (const dark of [!initial,initial,!initial]) {
    const start=Date.now(), count=await sw.evaluate(()=>self.themeLog.length);
    await media(dark?'dark':'light');
    const paths=await until(()=>sw.evaluate(n=>self.themeLog[n],count),'setIcon');
    const ink=dark?'white':'black';
    assert.deepEqual(paths,Object.fromEntries([16,20,24,32,40,48,64,128].map(s=>[s,'icons/toolbar/'+ink+'-'+s+'.png'])));
    console.log('PASS offscreen, archive tab closed:',dark?'dark':'light','=>',ink,'8 sizes',Date.now()-start,'ms');
  }
  const settings=await ctx.newPage();
  await settings.goto(target);
  await status(settings);
  await settings.selectOption('#archiveTheme','dark');
  await settings.selectOption('#toolbarTone','black');
  await until(()=>sw.evaluate(async()=>{
    const prefs=await chrome.storage.local.get(['archiveTheme','toolbarTone']);
    return prefs.archiveTheme==='dark' && prefs.toolbarTone==='black' &&
      (await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length===0;
  }),'stored choices');
} finally { await ctx.close() }
ctx=await launch();
try {
  const page=await ctx.newPage();
  await page.goto(target);
  await status(page);
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark' &&
    document.getElementById('iconSample').dataset.color==='black');
  assert.equal(await page.inputValue('#archiveTheme'),'dark');
  assert.equal(await page.inputValue('#toolbarTone'),'black');
  const sw=await worker(ctx);
  assert.equal(await sw.evaluate(async()=>(await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length),0);
  assert.ok(!existsSync(join(work,'archive')));
  console.log('PASS full Edge restart, dark archive + black toolbar retained, no watcher, no archive, no helper.');
} finally { await ctx.close() }
