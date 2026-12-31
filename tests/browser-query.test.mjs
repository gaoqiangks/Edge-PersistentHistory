import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createQuery,createSuggestionReader} from '../extension/query.js';

function row(seq, title, url, time=seq, device='台式机') {
  const id = seq.toString(16).padStart(64,'0');
  return {seq,id,time,title,url,domain:new URL(url).hostname,device};
}

function store(items) {
  const db = {
    reads:0,
    async stats(){ return {revision:items.length,count:items.length}; },
    async readChunk(after, limit, start, end) {
      db.reads++;
      return items.filter(r=>r.time>=start && r.time<end &&
        (!after || r.time<after.time || (r.time===after.time && r.id>after.id)))
        .sort((a,b)=>b.time-a.time || a.id.localeCompare(b.id)).slice(0,limit);
    },
    async getRows(keys) { return keys.map(n=>items[n-1]); }
  };
  const run=createQuery(db);
  async function search(f, cursor='') {
    const result=await run({op:'search',...f,cursor});
    assert.ok(result.ok);
    return result;
  }
  async function all(f, cursor='') {
    const found=[], seen=new Set();
    do {
      assert.ok(!seen.has(cursor),'cursor did not advance');
      seen.add(cursor);
      const page=await search(f,cursor);
      if (page.partial) assert.ok(page.cursor);
      found.push(...page.rows);
      cursor=page.cursor;
    } while(cursor);
    return found;
  }
  return {db,run,search,all,ids:async (f,cursor='')=>(await all(f,cursor)).map(r=>r.seq)};
}

function fixture() {
  return store([
    row(1,'Geometry Notes','https://papers.test/manifold?part=I'),
    row(2,'geometry notes','https://papers.test/part2'),
    row(3,'More Geometry Notes','https://library.test/notes'),
    row(4,'Curvature Primer','https://catalog.test/lecture'),
    row(5,'微分流形 QZXK','https://library.test/q'),
    row(6,'🌙 Google Scholar 习题','https://research.test/trace/1'),
    row(7,'有重复的资料资料','https://books.test/another')
  ]);
}
const marked=(row,field)=>(row.highlights[field]??[]).map(([at,n])=>row[field].slice(at,at+n)).join('');

test('suggestion source switches skip disabled data even in explicit scopes and leave full search intact',async()=>{
  const url='https://papers.test/notes';
  const visit=row(1,'Geometry notes',url);
  const bookmark={...visit,kind:'bookmark',title:'Geometry bookmark'};
  const tab={...visit,kind:'tab',tabId:3};
  const {db,ids}=store([visit]);
  const read=createSuggestionReader(db);
  const query={scope:'all',mode:'exact',q:'Geometry',tabs:[tab]};
  const candidates=async (options,bookmarks=[bookmark])=>
    (await read({...query,...options},bookmarks,()=>false)).rows;
  const off={historySuggestions:false,bookmarkSuggestions:false};
  const unavailable={ [Symbol.iterator](){assert.fail('disabled bookmarks were read');} };
  const stats=db.stats;
  db.stats=()=>assert.fail('disabled history was read');
  assert.deepEqual(await candidates(off,unavailable),[tab]);
  for (const scope of ['history','bookmarks']) {
    assert.deepEqual(await candidates({...off,scope},unavailable),[]);
  }
  assert.deepEqual(await candidates({historySuggestions:false}),[bookmark,tab]);
  db.stats=stats;
  assert.deepEqual(await candidates({bookmarkSuggestions:false},unavailable),[tab,visit]);
  assert.deepEqual(await candidates({}),[bookmark,tab,visit]);
  assert.deepEqual(await candidates(off),[tab]);
  assert.deepEqual(await ids({...query,...off}),[1]);
});

test('whole-word mode needs each token intact but does not require word boundaries',async()=>{
  const {ids,all}=store([row(1,'this is a test','https://demo.org/x')]);
  const words=q=>ids({mode:'exact',q});
  assert.deepEqual(await words('th i te'),[1]);
  assert.deepEqual(await words('tit'),[]);
  assert.deepEqual(await ids({mode:'fuzzy',q:'tit'}),[1]);
  assert.deepEqual(await words('  TE\t  i　th  '),[1]);
  assert.deepEqual(await words('th i te missing'),[]);
  assert.deepEqual(await words('this test'),[1]);
  assert.deepEqual(await words('^this'),[]);
  assert.deepEqual(await words(' 　'),[1]);
  const [hit]=await all({mode:'exact',q:'th i te',highlight:true});
  assert.deepEqual(hit.highlights.title,[[0,3],[5,1],[10,2]]);
});

test('whole-word mode matches literal punctuation, Chinese fragments and multiple fields',async()=>{
  const {ids,all}=store([
    row(1,'财务报销 2026','https://www.example.org/data?q=A+B'),
    row(2,'财政事务 2026','https://example.org/data?q=AAB'),
    row(3,'财务财务 2025','https://www.example.org/notes')
  ]);
  const words=q=>ids({mode:'exact',q});
  assert.deepEqual(await words('财务'),[3,1]);
  assert.deepEqual(await words('报销 EXAMPLE.ORG ?q=a+b'),[1]);
  assert.deepEqual(await words('财务 20 2026'),[1]);
  assert.deepEqual(await words('财务 2024'),[]);
  assert.deepEqual(await words('2026https'),[]);
  assert.deepEqual(await words('example.org'),[3,2,1]);
  assert.deepEqual(await ids({domain:'example.org'}),[2]);
  const [hit]=await all({q:'财务 财务 2025',mode:'exact',highlight:true});
  assert.equal(marked(hit,'title'),'财务财务2025');
});

test('whole-word, leading whitespace, URL and legacy plain substring',async()=>{
  const {ids}=fixture();
  for(const [q,expected] of [
    ['　 Geometry Notes',[3,2,1]],['geometry',[3,2,1]],['geometry notes ',[3,2,1]],
    ['PAPERS.test',[2,1]],['HTTPS://PAPERS.TEST/manifold?part=i',[1]]
  ]) assert.deepEqual(await ids({mode:'exact',q}),expected,q);
  assert.deepEqual(await ids({q:'manifold'}),[1]);
  assert.deepEqual(await ids({q:'geometry manifold'}),[]);
  assert.deepEqual(await ids({url:'https://papers.test/part2'}),[2]);
});

test('fzf order, escaped space, AND across fields, OR, negation, quotes, anchors',async()=>{
  const {ids}=fixture();
  for(const [q,expected] of [
    ['catalog  PRIMER  cvtr',[4]], ['curvzature',[]], ['crvtr',[4]], ['curvtaure',[]],
    ['QK 微流形',[5]], ['微分形流',[]], [' gSch ',[6]], ["'gSch",[]], ["'Google\\ Scholar",[6]],
    ['^Geometry notes$',[2,1]], ['^Geometry | ^More !part2',[1,3]],
    ['^papers.test$ !ifold',[2]], ["^papers.test$ !'mfold",[2]], ['^paper$',[]]
  ]) assert.deepEqual(await ids({mode:'fuzzy',q}),expected,q);
});

test('regex syntax and common .NET anchors, no state leakage between searches',async()=>{
  const {ids}=fixture();
  for(const [q,expected] of [
    ['  ^geometry notes$',[2,1]],['(?-i)^Geometry Notes$',[1]],['(?<=Geometry )Notes$',[3,2,1]],
    ['(?i)\\A微分.{2} (?<code>[a-z]{4})\\z',[5]],['\\x20Geometry Notes$',[3]],
    ['^https://papers\\.test/manifold\\?part=i$',[1]],['\\A(?:Geometry|geometry) Notes\\z',[2,1]]
  ]) assert.deepEqual(await ids({mode:'regex',q}),expected,q);
  for (const q of ['[','(?x)bad','a'.repeat(1025)]) await assert.rejects(ids({mode:'regex',q}),/正则表达式/);
  await assert.rejects(ids({mode:'fuzzy',q:'x '.repeat(33)}),/32/);
  await assert.rejects(ids({mode:'bad',q:'foo'}),/模式/);
  await assert.rejects(ids({clauses:Array(8).fill({mode:'exact',q:'x'}),q:'x'}),/8/);
  assert.deepEqual(await ids({mode:'regex',q:'^(?:Geometry Notes)$'}),[2,1]);
});

test('refinement matches CSV, UTF-16 ranges, domain and URL highlights and overlap',async()=>{
  const {all}=fixture();
  const f={mode:'regex',q:'Scholar|/trace/|$',clauses:[{mode:'fuzzy',q:'gSch'}]};
  const plain=await all(f);
  assert.equal('highlights' in plain[0],false);
  const [hit]=await all({...f,highlight:true});
  assert.equal(hit.id,plain[0].id);
  assert.equal(marked(hit,'title'),'GScholar');
  assert.equal(marked(hit,'url'),'/trace/');
  const mark=async (q,mode='regex')=>(await all({q,mode,highlight:true}))[0];
  const words=await mark('RESEARCH.test ola ace','exact');
  assert.equal(marked(words,'domain'),'research.test');
  assert.equal(marked(words,'url'),'research.testace');
  assert.equal(marked(words,'title'),'ola');
  assert.equal(marked(await mark('gSch','fuzzy'),'title'),'GSch');
  assert.equal(marked(await mark('!papers','fuzzy'),'title'),'');
  const [unicode]=await all({mode:'regex',q:'(?<=🌙 )Google|(?<notes>习题)|$',domain:'research.test',highlight:true});
  assert.equal(marked(unicode,'title'),'Google习题');
  assert.equal(marked(await mark('(?=🌙)'),'title'),'');
  assert.equal(marked(await mark('资料','fuzzy'),'title'),'资料资料');
  const nested = {clauses:[{mode:'exact',q:'geo papers'},{mode:'fuzzy',q:'mfold'}],mode:'regex',q:'^geometry notes$'};
  assert.deepEqual((await all(nested)).map(r=>r.seq),[1]);
});

test('date, device, domain, tied timestamps, stable cursor during concurrent imports',async()=>{
  for (const mode of ['exact','regex','fuzzy']){
    const items=Array.from({length:6},(_,i)=>row(i+1,'Notes','https://example.test/'+i,100+Math.floor(i/3)));
    items.push(row(7,'Notes','https://example.test/other',100,'笔记本'));
    const {search,ids}=store(items);
    const f={mode,q:'Notes',device:'台式机',domain:'EXAMPLE.test',start:100,end:101,limit:1};
    const first=await search(f);
    assert.deepEqual(first.rows.map(r=>r.seq),[1]);
    items.push(row(8,'Notes','https://example.test/new',100));
    await assert.rejects(search({...f,q:'other'},first.cursor),/过期/);
    assert.deepEqual(await ids(f,first.cursor),[2,3]);
    assert.deepEqual(await ids(f),[1,2,3,8]);
    await assert.rejects(search(f,'bad'),/过期/);
  }
});

test('empty partial pages, ranked match beyond first block, independent CSV cursor',async()=>{
  const rows=[row(1,'gsch','https://rank.test/1')];
  for(let i=2;i<=4320;i++) rows.push(row(i,'filler','https://test.invalid/'+i));
  rows.push(row(4321,'Google Scholar','https://rank.test/2'),
    row(4322,'giant some car hello','https://rank.test/3'),
    row(4323,'prefix gsch','https://boundary.test/1'),
    row(4324,'prefixXgsch','https://boundary.test/2'));
  const {db,search,ids}=store(rows);
  const exact={mode:'regex',q:'^gsch$',limit:2};
  const partial=await search(exact);
  assert.equal(partial.partial,true);
  assert.deepEqual(partial.rows,[]);
  assert.deepEqual(await ids(exact,partial.cursor),[1]);
  const f={mode:'fuzzy',domain:'rank.test',q:'gsch',limit:1};
  let first=await search(f);
  while(first.partial) first=await search(f,first.cursor);
  assert.equal(first.rows[0].seq,1);
  const prior=db.reads;
  const [csv,more]=await Promise.all([ids({...f,limit:200}),ids(f,first.cursor)]);
  assert.deepEqual(csv,[1,4321,4322]);
  assert.deepEqual(more,[4321,4322]);
  assert.equal(db.reads,prior);
  assert.deepEqual(await ids({...f,domain:'boundary.test'}),[4323,4324]);
});

test('one in-memory cache serves different queries and invalidates when the archive advances',async()=>{
  const items=[row(1,'Needle','https://example.test/1')];
  const {db,ids}=store(items);
  assert.deepEqual(await ids({mode:'fuzzy',q:'ndl'}),[1]);
  const reads=db.reads;
  assert.ok(reads>0);
  assert.deepEqual(await ids({mode:'regex',q:'needle'}),[1]);
  assert.equal(db.reads,reads);
  items.push(row(2,'Needle','https://example.test/2'));
  assert.deepEqual(await ids({mode:'exact',q:'needle'}),[2,1]);
  assert.ok(db.reads>reads);
  assert.deepEqual(await ids({mode:'fuzzy',q:'ndl'}),[2,1]);
});

test('deletions expire cached visits, rankings, site counts and existing cursors without new inserts',async()=>{
  const rows=[row(1,'Notes','https://old.test/x'),row(2,'Notes','https://keep.test/y')];
  const {db,run,search,ids}=store(rows);
  let deletionVersion=0;
  db.stats=async()=>({revision:2,deletionVersion});
  const fuzzy={mode:'fuzzy',q:'Notes',limit:1}, list={limit:1};
  const first=await search(list), ranked=await search(fuzzy);
  assert.ok(first.cursor && ranked.cursor);
  assert.equal((await run({op:'top'})).sites.length,2);
  rows[0]={seq:1,id:rows[0].id};
  deletionVersion++;
  await assert.rejects(search(fuzzy,ranked.cursor),/过期/);
  await assert.rejects(search(list,first.cursor),/过期/);
  assert.deepEqual(await ids(fuzzy),[2]);
  assert.deepEqual(await ids({limit:200}),[2]);
  assert.deepEqual((await run({op:'top'})).sites.map(s=>s.domain),['keep.test']);
});

test('a deletion committed during a scan never returns a stale page',async()=>{
  const {db,ids}=fixture();
  let deletionVersion=0;
  db.stats=async()=>({revision:7,deletionVersion});
  const read=db.readChunk;
  db.readChunk=async(...args)=>{deletionVersion++;return read(...args)};
  await assert.rejects(ids({}),/过期/);
  db.readChunk=read;
  assert.deepEqual(await ids({mode:'exact',q:'Curvature Primer'}),[4]);
});

test('site counts, date range and top 30 omitting hostless visits',async()=>{
  const rows=Array.from({length:37},(_,i)=>row(i+1,'Notes','https://website'+i+'.test/book'));
  rows.push(row(38,'readme','file:///D:/test'),row(39,'Intro','https://website1.test/intro',1,'笔记本'));
  const {run}=store(rows);
  const top=await run({op:'top'});
  assert.equal(top.sites.length,30);
  assert.deepEqual(top.sites[0],{domain:'website1.test',count:2,lastVisit:2});
  assert.equal(top.sites[1].domain,'website36.test');
  assert.deepEqual((await run({op:'top',device:'笔记本',start:1,end:2})).sites,
    [{domain:'website1.test',count:1,lastVisit:1}]);
});

test('long matches use greedy fallback, capped masks and zero-length regex',async()=>{
  const {all}=store([row(1,'🌙 '+'ab'.repeat(400),'https://example.test/'+('az').repeat(12000))]);
  const [fuzzy]=await all({mode:'fuzzy',q:'aa'.repeat(100),highlight:true});
  assert.equal(marked(fuzzy,'title').length,200);
  const [regex]=await all({mode:'regex',q:'(?:a|(?=b))',highlight:true});
  assert.equal(regex.highlights.title.length,256);
  const [empty]=await all({mode:'regex',q:'(?=.)',highlight:true});
  assert.deepEqual(empty.highlights,{});
});
