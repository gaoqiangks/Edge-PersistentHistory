import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {handleNewTab, setNewTabEnabled, watchNewTabs} from '../extension/new-tab.js';
import {normalizeSettings, allowUrl, selectBatch, newScan, splitWindow, record} from '../extension/records.js';

const prefs = normalizeSettings({enabled:true}, {deviceName:'',backupDays:0,exclude:''});
const item = {url:'https://example.test/论文?a=b#2', title:'研究\0笔记'};
const visit = {visitId:'1234',visitTime:1789540542123.15,transition:'typed',isLocal:false};

test('stable identity per visit, profile and URL, independent of mutable metadata',async()=>{
  const a = await record(item,visit,prefs);
  const b = await record({...item,title:'changed'},visit,{...prefs,deviceName:'办公室'});
  const c = await record(item,{...visit,visitId:'54321'},prefs);
  const d = await record(item,visit,{...prefs,profile:'new'});
  assert.equal(a.id,b.id);
  assert.notEqual(a.id,c.id);
  assert.notEqual(a.id,d.id);
  assert.equal(a.time,Math.trunc(visit.visitTime));
  assert.equal(a.title,'研究笔记');
  assert.equal(a.isLocal,false);
  assert.equal(a.url,item.url);
  assert.match(a.profile,/^[0-9a-f]{32}$/);
  assert.match(a.id,/^[0-9a-f]{64}$/);
});
test('the browser new-tab aliases are not visits, including during rescans',()=>{
  for (const url of ['edge://newtab/', 'chrome://newtab', 'edge://new-tab-page/#tab', 'chrome://newtab/?x',
    'chrome-search://local-ntp/local-ntp.html']) {
    assert.equal(allowUrl(url,''),false);
  }
  for (const url of ['https://newtab.example/', 'https://example.org/?to=edge://newtab/', 'edge://settings/']) {
    assert.equal(allowUrl(url,''),true);
  }
});
function tabFixture() {
  const prefs={}, seen=[], changes=[];
  let granted=false, removed;
  const api={
    storage:{local:{get:async defaults=>({...defaults,...prefs}),set:async patch=>Object.assign(prefs,patch)}},
    permissions:{
      request:async scope=>{assert.deepEqual(scope,{permissions:['tabs']});return granted=true},
      contains:async()=>granted,
      remove:async scope=>{granted=false;removed(scope);return true},
      onRemoved:{addListener:fn=>{removed=fn}}
    },
    tabs:{
      onCreated:{addListener(){}},
      get:async id=>{seen.push(id);return {id,url:'edge://newtab/'}},
      update:async (id,patch)=>changes.push({id,...patch})
    }
  };
  const page='extension-page', open=tab=>handleNewTab(api,page,{id:2,...tab});
  watchNewTabs(api,page);
  return {prefs,api,seen,changes,open};
}
test('new tab needs an explicit choice and permission, released on disable or revocation',async()=>{
  const {prefs,api,open,seen,changes}=tabFixture();
  const tab={pendingUrl:'edge://newtab/'};
  await open(tab);
  assert.deepEqual(seen,[]);
  assert.equal(await setNewTabEnabled(api,true),true);
  await open(tab);
  assert.deepEqual(changes,[{id:2,url:'extension-page'}]);
  await setNewTabEnabled(api,false);
  assert.equal(await api.permissions.contains(),false);
  assert.equal(prefs.openNewTab,false);
  await setNewTabEnabled(api,true);
  await api.permissions.remove({permissions:['tabs']});
  assert.equal(prefs.openNewTab,false);
  prefs.openNewTab=true;
  await open(tab);
  assert.equal(changes.length,1);
});
test('only a native new tab may continue to the built-in offline new tab page',async()=>{
  const {api,open,changes}=tabFixture();
  await setNewTabEnabled(api,true);
  const offline='chrome-search://local-ntp/local-ntp.html';
  api.tabs.get=async()=>({pendingUrl:offline});
  await open({pendingUrl:offline});
  await open({});
  assert.deepEqual(changes,[]);
  await open({pendingUrl:'edge://newtab/'});
  assert.deepEqual(changes,[{id:2,url:'extension-page'}]);
});
test('new tab leaves links, internal pages, private tabs and already navigated tabs alone',async()=>{
  const {api,open,seen,changes}=tabFixture();
  await setNewTabEnabled(api,true);
  for (const pendingUrl of ['about:blank','edge://settings/','https://example.test/',
    'chrome-extension://other/tab.html','edge://newtab/other','https://newtab/']) {
    await open({url:'edge://newtab/',pendingUrl});
  }
  await open({incognito:true});
  await open({discarded:true});
  assert.deepEqual(seen,[]);
  api.tabs.get=async()=>({url:'edge://newtab/',pendingUrl:'https://example.test/typed'});
  await open({url:'edge://newtab/'});
  assert.deepEqual(changes,[]);
  let reads=0;
  api.tabs.get=async()=>({url:++reads===1 ? '' : 'chrome://newtab/'});
  await open({url:''});
  assert.equal(changes.length,1);
});
test('domain exclusions include subdomains but not suffix collisions',()=>{
  const x=normalizeSettings({enabled:true,exclude:'Example.org.\nexample.org\n示例.测试'},prefs);
  assert.equal(x.exclude.split('\n').length,2);
  assert.equal(allowUrl('https://sub.example.org.:8443/x',x.exclude),false);
  assert.equal(allowUrl('https://示例.测试/x',x.exclude),false);
  assert.equal(allowUrl('https://notexample.org/',x.exclude),true);
  assert.equal(allowUrl('https://example.org.example.com/',x.exclude),true);
  for(const exclude of ['*.org','https://bad','bad/path','wrong domain','../','-prefix.test']){
    assert.throws(()=>normalizeSettings({enabled:true,exclude},prefs));
  }
  for(const deviceName of ['..','/.','a\\b','bad:device','a\0b','b'.repeat(49)])
    assert.throws(()=>normalizeSettings({enabled:true,deviceName},prefs));
});
test('saturated time windows never drop boundary candidates',()=>{
  const scan = newScan(0, 64);
  const visits = Array.from({length:6553},(_,i)=>i%65 + (i%3 ? 0.5 : 0));
  visits.push(...new Array(1000).fill(11));
  let total=0;
  while (scan.stack.length){
    const w=scan.stack.pop();
    const hits=visits.filter(v=>v>=w[0] && v<w[1]).length;
    if(hits>=w[2]) scan.stack.push(...splitWindow(w));
    else total+=hits;
  }
  assert.equal(total, visits.length);
});
test('bounded request even on hostile long strings',()=>{
  const batch=selectBatch(Array.from({length:175},()=>({url:'"'.repeat(65000),title:'文'.repeat(16000)})));
  assert.ok(batch.length>0 && batch.length<175);
  assert.ok(Buffer.byteLength(JSON.stringify({op:'append',rows:batch}))<8*1024*1024);
});
test('manifest identity, least privileges, no native Edge mutations or external resources',()=>{
  const dir=new URL('../extension/',import.meta.url);
  const m=JSON.parse(readFileSync(new URL('manifest.json',dir)));
  const id=createHash('sha256').update(Buffer.from(m.key,'base64')).digest('hex').slice(0,32)
    .replace(/./g,h=>String.fromCharCode(parseInt(h,16)+97));
  assert.equal(id,'fcldlcdnockfdfciplnoiogfpebgemic');
  assert.equal(m.incognito,'not_allowed');
  assert.equal(m.name,'Edge历史与书签');
  assert.deepEqual(m.permissions.sort(),['alarms','bookmarks','history','offscreen','storage','unlimitedStorage']);
  const watcher=readFileSync(new URL('offscreen.js',dir),'utf8');
  assert.doesNotMatch(watcher,/chrome\.(history|storage|tabs|action)|\bfetch\s*\(|XMLHttpRequest/);
  assert.equal(m.host_permissions,undefined);
  assert.equal(m.chrome_url_overrides,undefined);
  assert.deepEqual(m.optional_permissions,['tabs']);
  assert.equal(m.chrome_settings_overrides,undefined);
  assert.equal(m.content_scripts,undefined);
  assert.equal(m.commands._execute_action.suggested_key,undefined);
  const src=readdirSync(dir).filter(f=>/\.js$/.test(f)).map(f=>readFileSync(new URL(f,dir),'utf8')).join('\n');
  const calls=[...src.matchAll(/chrome\.history\.(\w+)/g)].map(m=>m[1]);
  assert.deepEqual([...new Set(calls)].sort(),['getVisits','onVisited','search']);
  const bookmarks=[...src.matchAll(/chrome\.bookmarks\.(\w+)/g)].map(m=>m[1]);
  assert.deepEqual([...new Set(bookmarks)].sort(),['getTree','onChanged','onChildrenReordered','onCreated','onImportEnded','onMoved','onRemoved']);
  assert.doesNotMatch(src,/chrome\.(browsingData|runtime\.connectNative|scripting|cookies|management)|\bfetch\s*\(|XMLHttpRequest|\.innerHTML\s*=/);
});
const styles=['archive','book','hourglass','classic'];
test('theme follows the browser, independently of manual color and style choices',async()=>{
  const {appearance, themeDefaults}=await import('../extension/theme.js');
  assert.equal(themeDefaults.toolbarStyle,'archive');
  assert.equal(appearance({},false).style,'archive');
  assert.equal(appearance({toolbarStyle:'../other'},true).style,'archive');
  for(const dark of [true,false]) for(const theme of ['auto','light','dark','unknown']) {
    for(const tone of ['auto','black','white','unknown']) {
      const effective=['light','dark'].includes(theme)?theme:(dark?'dark':'light');
      const color=['black','white'].includes(tone)?tone:(effective==='light'?'black':'white');
      for(const style of styles){
        const actual=appearance({archiveTheme:theme,toolbarTone:tone,toolbarStyle:style},dark);
        assert.equal(actual.style,style);
        assert.equal(actual.effective,effective);
        assert.equal(actual.icon,color);
        assert.equal(actual.watch,!['light','dark'].includes(theme)&&!['white','black'].includes(tone));
      }
    }
  }
});
test('each toolbar style has distinct black and white PNGs at every supported size',async()=>{
  const {iconPath}=await import('../extension/theme.js');
  for(const n of [16,20,24,32,40,48,64,128]){
    const shapes=new Set();
    for(const tone of ['white','black']) for(const style of styles){
      const path=iconPath(tone,n,style);
      if(style==='archive') assert.equal(iconPath(tone,n),path);
      assert.equal(path,'icons/toolbar/'+(style==='archive'?'':style+'-')+tone+'-'+n+'.png');
      const png=readFileSync(new URL('../extension/'+path,import.meta.url));
      assert.equal(png.readUInt32BE(16),n);
      assert.equal(png.readUInt32BE(20),n);
      shapes.add(createHash('sha256').update(png).digest('hex'));
    }
    assert.equal(shapes.size,styles.length*2,n+'px');
  }
});
