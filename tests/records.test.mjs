import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {normalizeSettings, allowUrl, selectBatch, newScan, splitWindow, record} from '../extension/records.js';
import {searchUrl} from '../extension/web-search.js';
import {deleteItems,pruneBatch} from '../extension/native-delete.js';
import {visitKey} from '../extension/archive-db.js';

test('web search encodes just the submitted text and keeps the HTTPS provider fixed',()=>{
  const term='中文 /a + %s&redirect=elsewhere#fragment?';
  const url=searchUrl('https://find.example.test/?source=web&q=%s',term);
  assert.equal(url.origin,'https://find.example.test');
  assert.deepEqual([...url.searchParams],[['source','web'],['q',term]]);
  assert.equal(url.hash,'');
  for (const template of ['javascript:alert(%s)','http://search.example.test/?q=%s',
    'https://%s.example.test/', 'https://a.example.test:%s/search', 'https://x@site.test/?q=%s',
    'https://site.test/no-slot', 'https://site.test/%s?x=%s', 'data:text/html,%s', 'file:///%s']) {
    assert.throws(()=>searchUrl(template,term));
  }
});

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
test('repeat interval defaults to off and changes only when explicitly configured',()=>{
  assert.equal(prefs.repeatSeconds,0);
  const on = normalizeSettings({enabled:true,repeatSeconds:60}, prefs);
  assert.ok(on.repeatSince>0);
  const paused = normalizeSettings({enabled:false}, on);
  assert.equal(paused.repeatSeconds,60);
  assert.equal(paused.repeatSince,on.repeatSince);
  assert.equal(normalizeSettings({enabled:true,repeatSeconds:0},on).repeatSince,0);
  for(const repeatSeconds of [-1,0.5,'30',Infinity,NaN])
    assert.throws(()=>normalizeSettings({enabled:true,repeatSeconds},prefs));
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
test('native deletion opt-ins are independent, strict booleans, and off on upgrade',()=>{
  const old={deviceName:'',backupDays:0,exclude:''};
  const first=normalizeSettings({enabled:true},old);
  assert.equal(first.syncDeleteBookmarks,false);
  assert.equal(first.syncDeleteHistory,false);
  assert.equal(first.syncMergeHistory,false);
  assert.equal(first.syncRepeatHistory,false);
  assert.equal(first.repeatSyncSince,0);
  const repeat=normalizeSettings({enabled:true,syncRepeatHistory:true},first);
  assert.ok(repeat.repeatSyncSince>0);
  assert.equal(normalizeSettings({enabled:false},repeat).repeatSyncSince,repeat.repeatSyncSince);
  assert.equal(normalizeSettings({enabled:true,syncRepeatHistory:false},repeat).repeatSyncSince,0);
  const on=normalizeSettings({enabled:true,syncDeleteHistory:true},first);
  const paused=normalizeSettings({enabled:false},on);
  assert.equal(paused.syncDeleteHistory,true);
  assert.equal(paused.syncDeleteBookmarks,false);
  for (const field of ['syncDeleteHistory','syncDeleteBookmarks','syncMergeHistory','syncRepeatHistory']) {
    assert.throws(()=>normalizeSettings({enabled:true,[field]:'false'},on));
    assert.throws(()=>normalizeSettings({enabled:true,[field]:1},on));
  }
});
test('merge and interval cleanup require independent opt-ins, a verified ID and a newer visit',async()=>{
  const url='https://sample.example.test/one',time=1700000000000;
  const item={profile:'test',id:await visitKey(time,url),visitId:'25',time,seq:1};
  const calls=[],results=[];
  let visits=[{visitId:'25',visitTime:time+0.2}];
  const api={history:{search:async()=>[{url}],getVisits:async()=>visits,
    deleteRange:async range=>{calls.push(range);visits=visits.slice(1);}}};
  const db={pendingPrune:async()=>[item],finishPrune:async(kind,rows,outcomes)=>results.push([kind,...outcomes])};
  const run=patch=>pruneBatch({profile:'test',enabled:true,syncDeleteHistory:true,...patch},api,db);
  assert.equal(await run({}),false);
  assert.equal(await run({syncRepeatHistory:true,repeatSeconds:0}),false);
  assert.equal(await run({syncRepeatHistory:true,repeatSeconds:60,enabled:false}),false);
  await run({syncMergeHistory:true});
  visits.push({visitId:'26',visitTime:time+2000});
  await run({syncRepeatHistory:true,repeatSeconds:60,repeatSyncSince:time+1});
  item.id=await visitKey(time,url+'/different');
  await run({syncMergeHistory:true});
  assert.deepEqual(calls,[]);
  item.id=await visitKey(time,url);
  await run({syncRepeatHistory:true,repeatSeconds:60,repeatSyncSince:time});
  assert.deepEqual(calls,[{startTime:time,endTime:time+1}]);
  assert.deepEqual(results,[['merge','ambiguous'],['repeat','archiveOnly'],['merge','ambiguous'],['repeat','edgeVisits']]);
});

test('stale opt-ins, URL collisions, visit ID mismatch and foreign records cannot delete native visits',async()=>{
  const id='a'.repeat(64), row={id,time:1700000000000,profile:'local',visitId:'21',url:'https://record.example.test/'};
  const input={ids:[id],bookmarks:[],syncDeleteHistory:true};
  const options={profile:'local',syncDeleteHistory:true};
  const retired=[], calls=[];
  const db={getRows:async()=>[row],deleteVisits:async ids=>{retired.push(...ids);return ids.length;}};
  let visits=[{visitId:'21',visitTime:row.time+0.1}];
  let matches=[{url:row.url},{url:'https://other.example.test/'}];
  const api={history:{getVisits:async()=>visits,search:async()=>matches,
    deleteRange:async range=>{calls.push(range);}}};
  await assert.rejects(deleteItems(input,{},api,db),/设置/);
  await assert.rejects(deleteItems({...input,ids:['bad']},options,api,db),/标识/);
  assert.equal((await deleteItems(input,options,api,db)).ambiguous,1);
  matches=[{url:row.url}];
  visits.push({visitId:'22',visitTime:row.time+0.6});
  assert.equal((await deleteItems(input,options,api,db)).ambiguous,1);
  visits.shift();
  assert.equal((await deleteItems(input,options,api,db)).ambiguous,1);
  assert.deepEqual(calls,[]);
  assert.deepEqual(retired,[]);
  visits=[{visitId:'21',visitTime:row.time+0.1}];
  assert.equal((await deleteItems(input,{...options,profile:'foreign'},api,db)).archiveOnly,1);
  assert.deepEqual(calls,[]);
  assert.deepEqual(retired,[id]);
  // Even a resolved API request must be checked. The mock leaves the visit in place.
  assert.equal((await deleteItems(input,options,api,db)).failed,1);
  assert.deepEqual(calls,[{startTime:row.time,endTime:row.time+1}]);
  assert.deepEqual(retired,[id]);
});

test('bookmark deletion rejects folders and moved, edited or managed entries',async()=>{
  const saved={id:'bookmark:7',url:'https://saved.example.test/',title:'saved',time:123,parentId:'1'};
  const request={ids:[],bookmarks:[saved]};
  const options={syncDeleteBookmarks:true};
  const removed=[];
  let current;
  const api={bookmarks:{get:async()=>[current],remove:async id=>removed.push(id)}};
  await assert.rejects(deleteItems(request,{},api),/设置/);
  for(const change of [{url:undefined},{id:'8'},{parentId:'3'},{title:'edited'},{unmodifiable:'managed'}]){
    current={...saved,id:'7',dateAdded:saved.time,...change};
    assert.equal((await deleteItems(request,options,api)).failed,1);
  }
  assert.deepEqual(removed,[]);
});

test('manifest identity, least privileges and isolated opt-in Edge mutations',()=>{
  const dir=new URL('../extension/',import.meta.url);
  const m=JSON.parse(readFileSync(new URL('manifest.json',dir)));
  const id=createHash('sha256').update(Buffer.from(m.key,'base64')).digest('hex').slice(0,32)
    .replace(/./g,h=>String.fromCharCode(parseInt(h,16)+97));
  assert.equal(id,'fcldlcdnockfdfciplnoiogfpebgemic');
  assert.equal(m.incognito,'not_allowed');
  assert.equal(m.name,'Edge历史与书签');
  assert.deepEqual(m.permissions.sort(),['alarms','bookmarks','favicon','history','offscreen','search','storage','unlimitedStorage']);
  const watcher=readFileSync(new URL('offscreen.js',dir),'utf8');
  assert.doesNotMatch(watcher,/chrome\.(history|storage|tabs|action)|\bfetch\s*\(|XMLHttpRequest/);
  assert.equal(m.host_permissions,undefined);
  assert.deepEqual(m.chrome_url_overrides,{newtab:'newtab.html'});
  assert.equal(m.options_page,'settings.html');
  assert.deepEqual(m.optional_permissions,['tabs']);
  assert.deepEqual(m.optional_host_permissions,['https://duckduckgo.com/*']);
  assert.match(m.content_security_policy.extension_pages,/connect-src https:\/\/duckduckgo\.com\/ac\/;/);
  assert.equal(m.chrome_settings_overrides,undefined);
  assert.equal(m.content_scripts,undefined);
  assert.equal(m.commands._execute_action.suggested_key.default,'Alt+Shift+H');
  assert.deepEqual(m.omnibox,{keyword:'h'});
  const src=readdirSync(dir).filter(f=>/\.js$/.test(f)).map(f=>readFileSync(new URL(f,dir),'utf8')).join('\n');
  assert.doesNotMatch(src,/\btabs\.(?:onCreated|onUpdated|remove)\b/);
  assert.doesNotMatch(src,/\bhistory\.(deleteUrl|deleteAll|addUrl)|\bbookmarks\.(removeTree|create|update|move)\b/);
  for (const file of readdirSync(dir).filter(f=>f.endsWith('.js') && f!=='native-delete.js')) {
    assert.doesNotMatch(readFileSync(new URL(file,dir),'utf8'),/\bhistory\.deleteRange\b|\bbookmarks\.remove\b/);
  }
  // Outside the omnibox only allow activation of an existing tab, never navigation.
  for (const file of readdirSync(dir).filter(f=>f.endsWith('.js') && f!=='omnibox.js')) {
    const code=readFileSync(new URL(file,dir),'utf8');
    const focusOnly = file==='smart-tabs.js' ? 'api.tabs.update(item.tabId,{active:true})' :
      file==='background.js' ? 'chrome.tabs.update(tabId,{active:true})' : '';
    assert.doesNotMatch(code.replace(focusOnly,''),/\btabs\.update\b/);
  }
  const calls=[...src.matchAll(/chrome\.history\.(\w+)/g)].map(m=>m[1]);
  assert.deepEqual([...new Set(calls)].sort(),['getVisits','onVisited','search']);
  const bookmarks=[...src.matchAll(/chrome\.bookmarks\.(\w+)/g)].map(m=>m[1]);
  assert.deepEqual([...new Set(bookmarks)].sort(),['getTree','onChanged','onChildrenReordered','onCreated','onImportEnded','onMoved','onRemoved']);
  assert.equal(src.match(/\bfetch\s*\(/g)?.length,1);
  assert.match(readFileSync(new URL('smart-remote.js',dir),'utf8'),/fetch\(endpoint \+ '\?q='/);
  assert.doesNotMatch(src,/chrome\.(browsingData|runtime\.connectNative|scripting|cookies|management)|XMLHttpRequest|\.innerHTML\s*=/);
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
