// node tests/edge-folder.mjs [--zip]
// Real Edge MV3, IndexedDB and FileSystemDirectoryHandle. The directory comes
// from the fresh profile's origin-private file system, never from a user picker.
import {strict as assert} from 'node:assert';
import {chromium} from 'playwright';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';

const base=dirname(dirname(fileURLToPath(import.meta.url)));
const {version} = JSON.parse(readFileSync(join(base,'store-tools','listing.json'),'utf8'));
const work=mkdtempSync(join(base,'build','isolated-folder-'));
process.env.TMP=process.env.TEMP=work;
const ext=join(work,'extension'),profile=join(work,'profile');
const zipMode=process.argv.includes('--zip');
if (zipMode) {
  const zip=join(base,'商店发布','01-扩展包','EdgeHistoryArchive-'+version+'.zip');
  const hash=createHash('sha256').update(readFileSync(zip)).digest('hex');
  assert.equal(hash,readFileSync(zip+'.sha256','utf8').trim().split(/\s+/)[0]);
  mkdirSync(ext);
  execFileSync('tar.exe',['-xf',zip,'-C',ext]);
  console.log('Unmodified store ZIP',hash);
} else {
  cpSync(join(base,'extension'),ext,{recursive:true});
}
const m=JSON.parse(readFileSync(join(ext,'manifest.json'),'utf8'));
assert.equal(m.version,version);
assert.ok(!m.permissions.includes('nativeMessaging'));
assert.ok(!readFileSync(join(ext,'background.js'),'utf8').includes('connectNative'));
assert.ok(!existsSync(profile));
mkdirSync(join(profile,'Default'),{recursive:true});
writeFileSync(join(profile,'First Run'),'');
writeFileSync(join(profile,'Default','Preferences'),JSON.stringify({
  first_run_tabs:[],sync:{suppress_start:true},distribution:{skip_first_run_ui:true,
    import_history:false,import_bookmarks:false},import:{history:false,bookmarks:false},
  browser:{has_seen_welcome_page:true}
}));
const launch=()=>chromium.launchPersistentContext(profile,{
  channel:'msedge',headless:true,locale:'zh-CN',ignoreDefaultArgs:['--disable-extensions'],
  args:['--disable-extensions-except='+ext,'--load-extension='+ext,'--no-first-run','--disable-sync',
    '--disable-default-apps','--disable-background-networking','--no-default-browser-check',
    '--disable-gpu','--disable-component-update'],
  env:{...process.env,OneDrive:'',OneDriveConsumer:'',OneDriveCommercial:'',
    EHA_DATA:join(work,'unused-cache'),EHA_ROOT:join(work,'unused-host')}
});
const wait=async(probe,label)=>{
  for(let i=0;i<180;i++){
    const value=await probe();
    if(value)return value;
    await delay(120);
  }
  throw Error('Timed out: '+label);
};
let ctx, page, address;
const cmd=async(op,extra={})=>page.evaluate(args=>chrome.runtime.sendMessage(args),{op,...extra});
const ready=async (root='')=>wait(async()=>{
  const s=await cmd('status');
  if (s.syncFault) throw Error(s.syncFault);
  return s.enabled&&s.configured&&!s.scanning&&!s.pending&&!s.mirroring&&s.root===root&&s;
},'idle and root match: '+root);
async function open(initial){
  ctx=await launch();
  const sw=await wait(()=>ctx.serviceWorkers().find(w=>w.url().endsWith('/background.js')),'worker');
  address=new URL('history.html',sw.url()).href;
  if(initial) page=await wait(()=>ctx.pages().find(p=>p.url()===address),'installation page');
  else {
    page=await ctx.newPage();
    await page.goto(address);
  }
  await page.waitForLoadState('domcontentloaded');
  page.setDefaultTimeout(7000);
}
const folder='OPFS-fixture';
async function listing(){
  return page.evaluate(async name=>{
    const root=await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
    const files=[];
    async function visit(dir,prefix) {
      for await(const [child,entry] of dir.entries()) {
        if(entry.kind==='directory') await visit(entry,prefix+child+'/');
        else {
          const file=await entry.getFile(), text=await file.text();
          const lines=text.trim().split(/\r?\n/).filter(Boolean);
          const visits=child.endsWith('.jsonl')?lines.map(s=>JSON.parse(s)).filter(row=>row.url.startsWith('https://folder-test.example.test/')):[];
          files.push({name:prefix+child,size:file.size,stamp:file.lastModified,urls:visits.map(row=>row.url)});
        }
      }
    }
    await visit(root,'');
    return files.sort((a,b)=>a.name.localeCompare(b.name));
  },folder);
}
const target='https://folder-test.example.test/';
try {
  await open(true);
  const empty=await ready();
  assert.equal(empty.count,0,'Fresh Edge profile should be empty. Do not use imported history.');
  assert.equal(empty.lastMirror,0);
  const permission=await page.evaluate(async ({folder,target})=>{
    const {append}=await import('./archive-db.js');
    const make=n=>({time:1752000000000+n,device:'合成测试',visitId:String(n),url:target+n,
      profile:'a'.repeat(32),title:'记录 '+n,isLocal:true,transition:'typed',id:String(n).padStart(64,'0')});
    await append([make(1),make(2)]);
    const root=await (await navigator.storage.getDirectory()).getDirectoryHandle(folder,{create:true});
    const file=await root.getFileHandle('old.jsonl',{create:true});
    const writer=await file.createWritable();
    await writer.write([make(2),{...make(3),profile:'Legacy',time:new Date(make(3).time).toISOString(),
      id:'a8f72c91-36bd-4df8-93bd-93f81540d621'}].map(row=>JSON.stringify(row)).join('\n'));
    await writer.close();
    window.showDirectoryPicker=async options=>{
      if (options.mode!=='readwrite') throw Error('Wrong grant type');
      window.pickerCount=(window.pickerCount || 0)+1;
      return root;
    };
    return root.queryPermission({mode:'readwrite'});
  },{folder,target});
  assert.equal(permission,'granted');
  const before=await listing();
  assert.equal(before.length,1);
  await page.click('#settings');
  await page.click('#folder');
  await page.waitForFunction(()=>window.pickerCount===1);
  console.log('Clicked settings and folder picker with the OPFS sandbox handle.');
  const bound=await ready(folder);
  assert.equal(bound.count,3);
  assert.ok(bound.lastMirror>0);
  const after=await listing();
  assert.equal(after.length,2);
  assert.deepEqual(after.find(f=>f.name==='old.jsonl'),before[0]);
  assert.deepEqual(after.find(f=>f.name.startsWith('EdgeArchive/')).urls,[target+'1']);
  assert.deepEqual(after.flatMap(f=>f.urls).sort(),[1,2,3].map(n=>target+n));
  console.log('PASS IDB handle transfer to MV3 worker, UUID/ISO import, cross-source merge, old JSONL unchanged.');
  assert.equal((await cmd('sync')).ok,true);
  await ready(folder);
  assert.deepEqual(await listing(),after);
  await ctx.close();
  await open(false);
  assert.equal((await ready(folder)).count,3);
  assert.equal((await cmd('sync')).ok,true);
  await ready(folder);
  assert.deepEqual(await listing(),after);
  console.log('PASS full Edge restart, same handles and files, no repeat write.');
  await page.click('#settings');
  await page.click('#backup');
  await wait(async()=> (await cmd('status')).lastBackup>0,'backup completed');
  const files=await listing();
  assert.equal(files.filter(f=>f.name.endsWith('/COMPLETE.txt')).length,1);
  assert.equal(files.filter(f=>f.name.startsWith('backups/')).flatMap(f=>f.urls).length,3);
  assert.equal((await cmd('sync')).ok,true);
  assert.equal((await ready(folder)).count,3);
  assert.deepEqual(await listing(),files);
  // Emulate an expired grant in this temporary worker only. The existing
  // archive must remain available and the next staged visit must commit.
  const sw=ctx.serviceWorkers().find(w=>w.url().endsWith('/background.js'));
  await sw.evaluate(()=>{
    self.originalGrant=FileSystemHandle.prototype.queryPermission;
    FileSystemHandle.prototype.queryPermission=async()=>'prompt';
  });
  assert.equal((await cmd('sync')).ok,true);
  await wait(async()=> (await cmd('status')).waiting,'expired grant');
  await page.evaluate(async target=>{
    const {stage}=await import('./queue.js');
    await stage([{id:'c'.repeat(64),time:1752000000004,url:target+'4',title:'本机测试',
      profile:'d'.repeat(32),visitId:'4',device:'本机',transition:'typed',isLocal:true}]);
  },target);
  assert.equal((await cmd('rescan')).ok,true);
  await wait(async()=>{
    const s=await cmd('status');
    return s.enabled && s.waiting && s.count===4 && s.pending===0;
  },'local capture while permission denied');
  assert.deepEqual(await listing(),files);
  await sw.evaluate(()=>{
    FileSystemHandle.prototype.queryPermission=self.originalGrant;
    delete self.originalGrant;
  });
  assert.equal((await cmd('sync')).ok,true);
  assert.equal((await ready(folder)).count,4);
  const recovered=await listing();
  assert.equal(recovered.length,files.length+1);
  assert.deepEqual(recovered.filter(f=>!f.name.startsWith('backups/')).flatMap(f=>f.urls).sort(),
    [1,2,3,4].map(n=>target+n));
  console.log('PASS simulated folder permission loss, local write retained and mirrored once on restored access.');
  await page.click('#disconnect');
  assert.equal((await ready()).count,4);
  assert.equal(await page.evaluate(async()=>{
    const {getMeta}=await import('./archive-db.js');
    return !(await getMeta('directory'))&&!(await getMeta('folder-sync-v1'));
  }),true);
  assert.equal((await cmd('backup')).ok,false);
  assert.deepEqual(await listing(),recovered);
  console.log('PASS independent backup and completion marker, disconnect clears handles, archive and files retained.');
} finally {
  await ctx?.close();
}
