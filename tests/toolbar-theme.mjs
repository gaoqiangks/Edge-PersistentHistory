// Run with node tests/toolbar-theme.mjs. Only the new temporary Edge profile
// is instrumented. The unpacked files come directly from the verified store ZIP.
import {strict as assert} from 'node:assert';
import {desktop,openSettings,closeSettings} from './desktop.mjs';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';

const {work,launch}=desktop('theme');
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
  const s=await page.evaluate(()=>chrome.runtime.sendMessage({op:'status'}));
  assert.ok(s.configured && s.enabled && s.connected && !s.root);
};
const styleRadio='input[type=radio][name=toolbarStyle]';
const themeRadio='#archiveTheme input[type=radio][name=archiveTheme]';
const chooseTheme=(page,mode)=>page.click('#archiveTheme label:has(input[value="'+mode+'"])');
async function checkPageTheme(page,mode,scheme){
  const settings=new URL(page.url()).pathname==='/settings.html';
  const control=settings ? themeRadio+':checked' : '#pageThemeQuick';
  await page.waitForFunction(({mode,scheme,control})=>
    document.querySelector(control)?.value===mode && document.documentElement.dataset.theme===scheme,
    {mode,scheme,control},{timeout:8000,polling:80});
  const selectors=settings ? ['html','.settings-rail','#appearance'] : ['html','#sidebar','#search','#menu'];
  const colors=await page.evaluate(selectors=>Object.fromEntries(
    selectors.map(selector=>{
      const style=getComputedStyle(document.querySelector(selector));
      return [selector,[style.colorScheme,style.backgroundColor]];
    })
  ),selectors);
  for(const [selector,[actual,background]] of Object.entries(colors)){
    assert.equal(actual,scheme,selector+' color scheme');
    const rgb=background.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    assert.ok(rgb && rgb.slice(1).every(x=>scheme==='light'?Number(x)>190:Number(x)<100),
      selector+' expected a '+scheme+' background, got '+background);
  }
}
const icon=(style,ink,size)=>'icons/toolbar/'+(style==='archive'?'':style+'-')+ink+'-'+size+'.png';
async function checkToolbar(sw,count,style,ink){
  const paths=await until(()=>sw.evaluate(({n,first})=>self.themeLog.slice(n).find(p=>p[16]===first),
    {n:count,first:icon(style,ink,16)}),'setIcon '+style+' '+ink);
  assert.deepEqual(paths,Object.fromEntries([16,20,24,32,40,48,64,128].map(s=>[s,icon(style,ink,s)])));
}
async function chooseStyle(page,sw,style,ink){
  const count=await sw.evaluate(()=>self.themeLog.length);
  const radio=page.locator(styleRadio+'[value="'+style+'"]');
  const label=page.locator('label').filter({has:radio});
  if(await label.count()) await label.click();
  else await radio.check();
  await checkToolbar(sw,count,style,ink);
  assert.ok(await radio.isChecked());
}
async function checkDarkPage(page,settings,style){
  assert.equal(await settings.inputValue(styleRadio+':checked'),style);
  assert.equal(await settings.getAttribute('#iconSample img','src'),icon(style,'black',48));
  await page.waitForFunction(href=>document.querySelector('link[rel=icon]').getAttribute('href')===href,
    icon(style,'white',32),{polling:80});
  assert.equal(await page.getAttribute('link[rel=icon]','href'),icon(style,'white',32));
  const brands=await page.locator('.brand img').evaluateAll(imgs=>imgs.map(i=>i.getAttribute('src')));
  assert.ok(brands.length && brands.every(src=>src===icon(style,'white',64)));
}
// Use a child CDP session scoped to our extension's offscreen document. No
// changes are made to the OS, the active Edge configuration, or its theme.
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
let target;
let ctx=await launch();
try {
  const sw=await worker(ctx);
  target=new URL('history.html',sw.url()).href;
  const page=await until(()=>ctx.pages().find(p=>p.url()===target),'install UI');
  await status(page);
  const initialSettings=await openSettings(page,'appearance');
  assert.equal(await initialSettings.inputValue(themeRadio+':checked'),'auto');
  assert.deepEqual(await initialSettings.locator(themeRadio).evaluateAll(inputs=>inputs.map(i=>i.value).sort()),['auto','dark','light']);
  assert.equal(await initialSettings.inputValue('#toolbarTone'),'auto');
  assert.equal(await initialSettings.inputValue(styleRadio+':checked'),'archive');
  const media=await emulatedMedia(ctx,new URL('offscreen.html',sw.url()).href);
  await sw.evaluate(()=>{
    const apply=chrome.action.setIcon.bind(chrome.action);
    self.themeLog=[];
    chrome.action.setIcon=async details=>{await apply(details); self.themeLog.push(details.path)};
  });
  const initial=await sw.evaluate(async()=>(await chrome.runtime.sendMessage({type:'read-appearance'})).dark);
  assert.equal(typeof initial,'boolean');
  await chooseStyle(initialSettings,sw,'book',initial?'white':'black');
  await closeSettings(initialSettings);
  await page.close();
  assert.equal(ctx.pages().some(p=>p.url()===target),false);
  for (const dark of [!initial,initial,!initial]) {
    const start=Date.now(), count=await sw.evaluate(()=>self.themeLog.length);
    await media(dark?'dark':'light');
    const ink=dark?'white':'black';
    await checkToolbar(sw,count,'book',ink);
    console.log('PASS offscreen, archive tab closed:',dark?'dark':'light','=>',ink,'8 sizes',Date.now()-start,'ms');
  }
  const library=await ctx.newPage();
  await library.emulateMedia({colorScheme:'dark'});
  await library.goto(target);
  await status(library);
  let settings=await openSettings(library,'appearance');
  await settings.selectOption('#toolbarTone','white');
  await settings.emulateMedia({colorScheme:'dark'});
  await checkPageTheme(settings,'auto','dark');
  const other=await ctx.newPage();
  await other.emulateMedia({colorScheme:'dark'});
  await other.goto(target);
  await status(other);
  await settings.bringToFront();
  await chooseTheme(settings,'light');
  await checkPageTheme(settings,'light','light');
  await checkPageTheme(library,'light','light');
  await checkPageTheme(other,'light','light');
  await other.close();
  await settings.reload();
  await settings.waitForSelector('body[data-ready=true] #archiveTheme:visible');
  await checkPageTheme(settings,'light','light');
  assert.equal(await settings.getAttribute('#iconSample','data-color'),'white');
  await closeSettings(settings);
  await library.selectOption('#pageThemeQuick','auto');
  await checkPageTheme(library,'auto','dark');
  settings=await openSettings(library,'appearance');
  await settings.emulateMedia({colorScheme:'dark'});
  await checkPageTheme(settings,'auto','dark');
  await settings.emulateMedia({colorScheme:'light'});
  await checkPageTheme(settings,'auto','light');
  await chooseTheme(settings,'dark');
  await settings.selectOption('#toolbarTone','black');
  await checkPageTheme(settings,'dark','dark');
  await checkPageTheme(library,'dark','dark');
  console.log('PASS manual page themes override system, synchronize across tabs and persist independently of toolbar ink');
  await until(()=>sw.evaluate(async()=>{
    const prefs=await chrome.storage.local.get(['archiveTheme','toolbarTone']);
    return prefs.archiveTheme==='dark' && prefs.toolbarTone==='black' &&
      (await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length===0;
  }),'stored choices');
  for(const style of ['hourglass','classic']){
    await chooseStyle(settings,sw,style,'black');
    await checkDarkPage(library,settings,style);
  }
  console.log('PASS shape-only changes refresh all toolbar sizes and preserve dark page branding.');
} finally { await ctx.close() }
ctx=await launch();
try {
  const page=await ctx.newPage();
  await page.goto(target);
  await status(page);
  const settings=await openSettings(page,'appearance');
  await settings.waitForFunction(()=>document.documentElement.dataset.theme==='dark' &&
    document.getElementById('iconSample').dataset.color==='black');
  await checkPageTheme(page,'dark','dark');
  await checkPageTheme(settings,'dark','dark');
  assert.equal(await settings.inputValue('#toolbarTone'),'black');
  await checkDarkPage(page,settings,'classic');
  const sw=await worker(ctx);
  assert.equal(await sw.evaluate(async()=>(await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length),0);
  assert.ok(!existsSync(join(work,'archive')));
  console.log('PASS full Edge restart, dark archive + black classic icon retained, no watcher, no archive, no helper.');
} finally { await ctx.close() }
