// node tests/edge-folder.mjs [--zip]
// Real Edge MV3, IndexedDB and FileSystemDirectoryHandle. The directory comes
// from the fresh profile's origin-private file system, never from a user picker.
import {strict as assert} from 'node:assert';
import {desktop,openSettings,closeSettings} from './desktop.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const {launch}=desktop('folder',process.argv.includes('--zip'));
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
          files.push({name:prefix+child,size:file.size,stamp:file.lastModified,text,urls:visits.map(row=>row.url)});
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
  assert.equal(await page.evaluate(()=>typeof window.showDirectoryPicker),'function','Native folder API in Edge');
  const empty=await ready();
  assert.equal(empty.count,0,'Fresh Edge profile should be empty. Do not use imported history.');
  assert.equal(empty.lastMirror,0);
  await page.waitForSelector('#introFolder:visible');
  assert.equal(await page.innerText('#introFolder'),'选择归档目录');
  assert.doesNotMatch(await page.innerText('#intro'),/OneDrive/i);
  assert.doesNotMatch(await page.evaluate(()=>chrome.runtime.getManifest().description),/OneDrive/i);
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
    return root.queryPermission({mode:'readwrite'});
  },{folder,target});
  assert.equal(permission,'granted');
  const before=await listing();
  assert.equal(before.length,1);
  let prefs=await openSettings(page,'archive');
  assert.equal(await prefs.innerText('#folder'),'选择归档目录');
  assert.match(await prefs.innerText('#syncNote'),/同步工具（如 OneDrive）/);
  await prefs.fill('#deviceName','office-pc');
  assert.ok((await prefs.innerText('#profilePath')).includes('EdgeArchive/office-pc-'+empty.profile));
  await closeSettings(prefs,true);
  assert.equal((await ready()).deviceName,'office-pc');
  prefs=await openSettings(page,'archive');
  await prefs.evaluate(async folder=>{
    const root=await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
    window.showDirectoryPicker=async options=>{
      if (options.mode!=='readwrite') throw Error('Wrong grant type');
      window.pickerCount=(window.pickerCount || 0)+1;
      return root;
    };
  },folder);
  await prefs.click('#folder');
  await prefs.waitForFunction(()=>window.pickerCount===1);
  console.log('Clicked settings and folder picker with the OPFS sandbox handle.');
  const bound=await ready(folder);
  assert.equal(bound.count,3);
  assert.equal(await prefs.innerText('#folder'),'更换归档目录');
  assert.equal(await prefs.innerText('#disconnect'),'断开连接');
  assert.doesNotMatch(await prefs.innerText('#syncNote'),/OneDrive/i);
  console.log('PASS archive directory actions and connected status do not assume a sync provider.');
  assert.ok(bound.lastMirror>0);
  const after=await listing();
  assert.equal(after.length,2);
  assert.deepEqual(after.find(f=>f.name==='old.jsonl'),before[0]);
  assert.deepEqual(after.find(f=>f.name.startsWith('EdgeArchive/')).urls,[target+'1']);
  assert.ok(after.some(f=>f.name.startsWith('EdgeArchive/office-pc-'+empty.profile+'/')));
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
  prefs=await openSettings(page,'archive');
  await prefs.click('#backup');
  await wait(async()=> (await cmd('status')).lastBackup>0,'backup completed');
  const files=await listing();
  assert.equal(files.filter(f=>f.name.endsWith('/COMPLETE.txt')).length,1);
  assert.equal(files.filter(f=>f.name.startsWith('backups/')).flatMap(f=>f.urls).length,3);
  assert.equal((await cmd('sync')).ok,true);
  assert.equal((await ready(folder)).count,3);
  assert.deepEqual(await listing(),files);
  const sw=ctx.serviceWorkers().find(w=>w.url().endsWith('/background.js'));
  // Fail only a child listing. The root is still writable in both cases.
  await sw.evaluate(()=>{
    const proto=FileSystemDirectoryHandle.prototype;
    self.originalEntries=proto.entries;
    self.childReads=0;
    proto.entries=function(){
      if(this.name==='EdgeArchive'){
        self.childReads++;
        if(self.failChild) throw new DOMException('Child unavailable','SecurityError');
        if(self.childReads===1) throw new DOMException('Transient child error','NotAllowedError');
      }
      return self.originalEntries.call(this);
    };
  });
  assert.equal((await cmd('sync')).ok,true);
  await wait(async()=>{
    const s=await cmd('status');
    assert.equal(s.waiting,false);
    assert.doesNotMatch(s.warning,/重新授权/);
    return !s.syncFault && !s.mirroring && await sw.evaluate(()=>self.childReads>=2);
  },'automatic retry of a single child failure');
  assert.deepEqual(await listing(),files);
  await sw.evaluate(()=>{self.failChild=true;});
  assert.equal((await cmd('sync')).ok,true);
  const failed=await wait(async()=>{
    const s=await cmd('status');
    return s.syncFault && s;
  },'persistent child error');
  assert.equal(failed.waiting,false);
  assert.doesNotMatch(failed.syncFault+failed.warning,/重新授权/);
  assert.equal(failed.lastFolderIssue.name,'SecurityError');
  assert.equal(failed.lastFolderIssue.permission,'granted');
  assert.equal(failed.lastFolderIssue.stage,'合并归档文件');
  await sw.evaluate(()=>{
    FileSystemDirectoryHandle.prototype.entries=self.originalEntries;
    delete self.originalEntries;
    delete self.childReads;
    delete self.failChild;
  });
  assert.equal((await cmd('sync')).ok,true);
  await ready(folder);
  assert.deepEqual(await listing(),files);
  console.log('PASS transient and persistent child errors do not trigger root reauthorization.');
  // Emulate an expired grant in this temporary worker only. The existing
  // archive must remain available and the next staged visit must commit.
  await sw.evaluate(()=>{
    self.originalGrant=FileSystemHandle.prototype.queryPermission;
    FileSystemHandle.prototype.queryPermission=async()=>'prompt';
  });
  assert.equal((await cmd('sync')).ok,true);
  await wait(async()=> (await cmd('status')).waiting,'expired grant');
  const expired=await cmd('status');
  assert.match(expired.warning,/重新授权/);
  assert.equal(expired.lastFolderIssue.permission,'prompt');
  assert.equal(expired.lastFolderIssue.stage,'检查目录权限');
  assert.equal(expired.lastFolderIssue.name,'NotAllowedError');
  await prefs.waitForSelector('#allowFolder:visible');
  assert.match(await prefs.textContent('#folderIssueText'),/NotAllowedError.*prompt/);
  await closeSettings(prefs);
  await page.click('#snoozeFolder');
  await page.waitForSelector('#warning',{state:'hidden'});
  await page.reload();
  await page.waitForSelector('#app:visible');
  assert.equal(await page.isVisible('#warning'),false);
  assert.match(await page.innerText('#stateName'),/待授权/);
  prefs=await openSettings(page,'archive');
  await prefs.waitForSelector('#allowFolder:visible');
  const snoozed=await cmd('status');
  assert.equal(snoozed.waiting,true);
  assert.ok(snoozed.syncFault);
  assert.equal(snoozed.warning,'');
  await page.evaluate(async target=>{
    const {stage}=await import('./queue.js');
    await stage([{id:'c'.repeat(64),time:1752000000004,url:target+'4',title:'本机测试',
      profile:'d'.repeat(32),visitId:'4',device:'本机',transition:'typed',isLocal:true}]);
  },target);
  assert.equal((await cmd('rescan')).ok,true);
  await wait(async()=>{
    const s=await cmd('status');
    assert.equal(s.warning,'');
    return s.enabled && s.waiting && s.syncFault && !s.scanning && s.count===4 && s.pending===0;
  },'local capture while permission denied');
  assert.deepEqual(await listing(),files);
  await sw.evaluate(()=>{
    FileSystemHandle.prototype.queryPermission=self.originalGrant;
    delete self.originalGrant;
  });
  // A fresh status request should detect recovery without manual reauthorization or sync.
  await wait(async()=>{
    const s=await cmd('status');
    return !s.waiting && !s.syncFault && !s.mirroring && !s.warning;
  },'automatic recovery of a snoozed grant');
  await prefs.waitForSelector('#allowFolder',{state:'hidden'});
  assert.equal((await ready(folder)).count,4);
  const recovered=await listing();
  assert.equal(recovered.length,files.length+1);
  assert.deepEqual(recovered.filter(f=>!f.name.startsWith('backups/')).flatMap(f=>f.urls).sort(),
    [1,2,3,4].map(n=>target+n));
  console.log('PASS simulated folder permission loss, local write retained and mirrored once on restored access.');
  await prefs.click('#disconnect');
  assert.equal((await ready()).count,4);
  await closeSettings(prefs);
  assert.equal((await cmd('status')).lastFolderIssue,null);
  assert.equal(await page.evaluate(async()=>{
    const {getMeta}=await import('./archive-db.js');
    return !(await getMeta('directory'))&&!(await getMeta('folder-sync-v1'));
  }),true);
  assert.equal((await cmd('backup')).ok,false);
  assert.deepEqual(await listing(),recovered);
  console.log('PASS independent backup and completion marker, disconnect clears handles, archive and files retained.');

  // Rebind after disconnect so the imported legacy visit is deleted while mirroring is enabled.
  const bind=async name=>{
    assert.ok(await page.evaluate(async name=>{
      const root=await navigator.storage.getDirectory();
      window.showDirectoryPicker=()=>root.getDirectoryHandle(name);
      return (await import('./browser-client.js')).selectDirectory();
    },name));
    return ready(name);
  };
  const visits=()=>page.evaluate(async()=> (await import('./archive-db.js')).readChunk());
  const original=await bind(folder);
  const row=(await visits()).find(r=>r.url===target+'3');
  assert.ok(row);
  const kept=[1,2,4].map(n=>target+n);
  const checkDeleted=async status=>{
    assert.equal(status.count,kept.length);
    assert.ok(status.deletionVersion>(original.deletionVersion??0));
    assert.deepEqual((await visits()).map(r=>r.url).sort(),kept);
  };
  assert.deepEqual(await cmd('deleteVisits',{ids:[row.id]}),{ok:true,deleted:1});
  await checkDeleted(await ready(folder));
  // Replay the same URL and millisecond with a different Edge visit ID in this worker only.
  await sw.evaluate(({url,time})=>{
    chrome.history.search=async ({startTime})=>startTime===0?[{url,title:'补录测试'}]:[];
    chrome.history.getVisits=async item=>{
      self.replayed=item.url===url;
      return [{visitId:'replayed',visitTime:time,isLocal:true,transition:'typed'}];
    };
  },row);
  assert.equal((await cmd('rescan')).ok,true);
  await checkDeleted(await ready(folder));
  assert.equal(await sw.evaluate(()=>self.replayed),true);
  assert.deepEqual(await listing(),recovered);
  await ctx.close();
  await open(false);
  await checkDeleted(await ready(folder));
  assert.equal((await cmd('backup')).ok,true);
  const snapshots=await listing();
  const fresh=snapshots.filter(f=>!recovered.some(old=>old.name===f.name));
  assert.ok(fresh.every(f=>f.name.startsWith('backups/')));
  assert.equal(fresh.filter(f=>f.name.endsWith('/COMPLETE.txt')).length,1);
  assert.deepEqual(fresh.flatMap(f=>f.urls).sort(),kept);
  assert.deepEqual(snapshots.filter(f=>!fresh.includes(f)),recovered);

  // Restore a copy, since binding a snapshot can also mirror newer visits into that directory.
  const saved=files.find(f=>f.name.startsWith('backups/')&&f.urls.includes(row.url));
  assert.ok(saved);
  const restore='OPFS-restore';
  await page.evaluate(async ({restore,text})=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(restore,{create:true});
    const file=await dir.getFileHandle('visits.jsonl',{create:true});
    const writer=await file.createWritable();
    await writer.write(text);
    await writer.close();
  },{restore,text:saved.text});
  await checkDeleted(await bind(restore));
  await checkDeleted(await bind(folder)); // Forces a fresh scan of old.jsonl without cached file stamps.
  assert.deepEqual(await listing(),snapshots);
  console.log('PASS deleted visit stays absent after full rescan, restart, backup restore and fresh folder merge.');

  // Simulate a 1.4.8 shard left in the ID-only folder next to the new
  // labeled folder. Exercise real File/Blob writes and non-recursive removal.
  const legacyName='2025-07-08-'+'b'.repeat(32)+'.jsonl';
  const oldPath='EdgeArchive/'+empty.profile+'/2025/07/'+legacyName;
  const newPath='EdgeArchive/office-pc-'+empty.profile+'/2025/07/'+legacyName;
  const legacyText=after.find(f=>f.name.startsWith('EdgeArchive/')).text;
  await page.evaluate(async ({folder,oldPath,legacyText})=>{
    let root=await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
    const parts=oldPath.split('/'), file=parts.pop();
    for (const name of parts) root=await root.getDirectoryHandle(name,{create:true});
    const handle=await root.getFileHandle(file,{create:true});
    const writer=await handle.createWritable();
    await writer.write(legacyText);
    await writer.close();
  },{folder,oldPath,legacyText});
  assert.equal((await cmd('sync')).ok,true);
  await checkDeleted(await ready(folder));
  const migrated=await listing();
  assert.equal(migrated.find(f=>f.name===newPath)?.text,legacyText);
  assert.deepEqual(migrated.filter(f=>f.name!==newPath),snapshots);
  assert.equal(await page.evaluate(async ({folder,profile})=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
    const archive=await dir.getDirectoryHandle('EdgeArchive');
    for await (const name of archive.keys()) if (name===profile) return true;
    return false;
  },{folder,profile:empty.profile}),false);
  assert.equal((await cmd('sync')).ok,true);
  await checkDeleted(await ready(folder));
  assert.deepEqual(await listing(),migrated);
  console.log('PASS automatic legacy directory migration, byte verification and reuse on next sync');
} finally {
  await ctx?.close();
}
