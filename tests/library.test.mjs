import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLibraryQuery} from '../extension/library.js';
import {bookmarkRows} from '../extension/browser-client.js';

test('read-only tree snapshot keeps every URL and nested folder, including undated bookmarks',()=>{
  const url='https://edition.test/article';
  const tree=[{title:'',children:[
    {id:'1',title:'收藏夹栏',children:[{id:'9',title:'期刊',children:[
      {id:'10',title:'<Test>',url,dateAdded:123.45}]}]},
    {id:'2',title:'其他收藏',children:[{id:'11',title:'',url},{id:'12',title:'空目录',children:[]}]}
  ]}];
  const original=structuredClone(tree);
  const rows=bookmarkRows(tree).sort((a,b)=>a.id.localeCompare(b.id));
  assert.deepEqual(tree,original);
  assert.deepEqual(rows.map(r=>[r.id,r.folder,r.time,r.domain,r.title]),[
    ['bookmark:10','收藏夹栏 / 期刊',123,'edition.test','<Test>'],
    ['bookmark:11','其他收藏',0,'edition.test','']
  ]);
});

const url = 'https://papers.test/notes.pdf';
const folder = '收藏夹栏 / 资料 [21].*';
function visit(seq, prefix, title, time) {
  return Object.freeze({id:prefix.padEnd(64,'0'),seq,time,url,title,domain:'papers.test',device:'台式机'});
}
function bookmark(id, title, time, path=folder) {
  return Object.freeze({id:'bookmark:'+id,kind:'bookmark',time,url,title,domain:'papers.test',
    device:'',isLocal:true,folder:path});
}
const bookmarks = Object.freeze([
  bookmark(2,'Google Scholar',100,folder+' / 子目录'),
  bookmark(3,'gsch',0),
  bookmark(10,'gsch',100)
]);
const [b2,b3,b10] = bookmarks;
const a = visit(1,'a','Google Scholar',100), c = visit(2,'c','gsch',100);

function fixture(saved=bookmarks) {
  const rows = [a,c], reads = [], lookups = [];
  let deletions = 0, stats = 0;
  const archive = {
    async stats() {
      stats++;
      return {revision:rows.length,count:rows.length-deletions,deletionVersion:deletions};
    },
    async readChunk(after,limit,start,end) {
      reads.push({after,limit});
      return rows.filter(row => row && row.time >= start && row.time < end &&
        (!after || row.time < after.time || (row.time === after.time && row.id > after.id)))
        .sort((x,y) => y.time-x.time || (x.id<y.id ? -1 : 1)).slice(0,limit);
    },
    async getRows(ids) {
      lookups.push(ids);
      return ids.map(id => rows[id-1]);
    }
  };
  const run = createLibraryQuery(archive,saved);
  const search = (options={},cursor='') => run({op:'search',...options,cursor});
  async function collect(options={},cursor='') {
    const found = [], seen = new Set();
    do {
      assert.ok(!seen.has(cursor),'cursor did not advance');
      seen.add(cursor);
      const page = await search(options,cursor);
      assert.ok(page.ok);
      found.push(...page.rows);
      cursor = page.cursor;
    } while (cursor);
    return found;
  }
  return {archive,run,search,collect,reads,lookups,rows,stats:()=>stats,
    remove(i){ rows[i-1]=undefined; deletions++; }};
}

test('merge is paged in index order, preserving same-URL copies, IDs and missing dates',async()=>{
  const {collect,reads,search,rows} = fixture();
  const options = {limit:1,end:101};
  const first = await search(options);
  assert.deepEqual(first.rows,[a]);
  assert.equal(reads.length,1);
  assert.equal(reads[0].limit,2);
  assert.deepEqual(await collect(options,first.cursor),[b10,b2,c,b3]);
  assert.ok(reads.some(r=>r.after?.id===b2.id));
  assert.deepEqual(await collect({scope:'all',url}),[a,b10,b2,c,b3]);
  assert.deepEqual(await collect({scope:'history'}),[a,c]);
  assert.deepEqual(await collect({start:100,end:101}),[a,b10,b2,c]);
  assert.deepEqual(await collect({start:0,end:100}),[b3]);
  assert.deepEqual(await collect({device:'台式机'}),[a,c]);
  assert.deepEqual(await collect({scope:'bookmarks',device:'台式机'}),[]);
  assert.deepEqual(rows,[a,c]);
  assert.deepEqual(await fixture([]).collect(),[a,c]);
  assert.deepEqual(await fixture([]).collect({scope:'bookmarks'}),[]);
});

test('bookmark-only searches use an exact folder path, never the archive or subfolders',async()=>{
  const {collect,search,reads,lookups,stats} = fixture();
  const only = {scope:'bookmarks',limit:1};
  assert.deepEqual(await collect(only),[b10,b2,b3]);
  assert.deepEqual(await collect({...only,folder:''}),[b10,b2,b3]);
  assert.deepEqual(await collect({...only,folder}),[b10,b3]);
  assert.deepEqual(await collect({...only,folder:b2.folder}),[b2]);
  assert.deepEqual(await collect({...only,folder:'收藏夹栏'}),[]);
  const ranked = {...only,folder,mode:'fuzzy',q:'gsch'};
  const first = await search(ranked);
  assert.deepEqual(first.rows,[b10]);
  assert.deepEqual(await collect(ranked,first.cursor),[b3]);
  await assert.rejects(search({...ranked,folder:b2.folder},first.cursor),/过期/);
  await assert.rejects(search(ranked,first.cursor),/过期/);
  assert.equal(stats(),0);
  assert.deepEqual(reads,[]);
  assert.deepEqual(lookups,[]);
  assert.deepEqual(await collect({scope:'all',folder}),[a,b10,b2,c,b3]);
  assert.deepEqual(await collect({scope:'history',folder}),[a,c]);
});

test('ranked pages, whole-word and regex refinement, highlights and CSV agree across sources',async()=>{
  const {collect,lookups} = fixture();
  const mixed = {clauses:[{mode:'exact',q:'papers.test'},{mode:'fuzzy',q:'gsch'}],
    mode:'regex',q:'\\.pdf$',limit:2};
  const csv = await collect({...mixed,limit:200});
  assert.deepEqual(csv,[b10,c,b3,a,b2]);
  assert.deepEqual(lookups,[[2,1]]);
  const hits = await collect({...mixed,highlight:true});
  assert.deepEqual(hits.map(r=>r.id),csv.map(r=>r.id));
  for (const hit of hits) {
    assert.ok(hit.highlights.title.length);
    assert.deepEqual(hit.highlights.url,[[url.indexOf('papers.test'),'papers.test'.length],[url.length-4,4]]);
  }
  assert.deepEqual(await collect({mode:'exact',q:'gsch'}),[b10,c,b3]);
  assert.deepEqual(await collect({mode:'exact',q:'sch go pap',limit:1}),[a,b2]);
  assert.deepEqual(await collect({mode:'exact',q:'gsch go'}),[]);
  assert.deepEqual(await collect({mode:'regex',q:'Scholar$'}),[a,b2]);
});

test('bookmark priority applies before pagination, preserving each group’s search order',async()=>{
  const {collect,search} = fixture();
  const ranked={mode:'fuzzy',q:'gsch'};
  for (const [query,expected] of [
    [ranked,[b10,b3,b2,c,a]],
    [{mode:'exact',q:'papers.test'},[b10,b2,b3,a,c]],
    [{mode:'regex',q:'Scholar$'},[b2,a]],
    [{clauses:[ranked,{mode:'exact',q:'papers.test'}]},[b10,b3,b2,c,a]]
  ]) {
    const options={scope:'all',preferBookmarks:true,...query};
    assert.deepEqual(await collect({...options,limit:1}),expected);
    assert.deepEqual(await collect({...options,limit:200}),expected);
    const {cursor}=await search({...options,limit:1});
    assert.ok(cursor);
    await assert.rejects(search({...options,preferBookmarks:false},cursor),/过期/);
  }
  assert.deepEqual(await collect({...ranked,preferBookmarks:false}),[b10,c,b3,a,b2]);
});

test('bookmark priority leaves browsing, single-source views and top sites unchanged',async()=>{
  const {collect,run} = fixture();
  const prefs={preferBookmarks:true,limit:2};
  assert.deepEqual(await collect(prefs),[a,b10,b2,c,b3]);
  assert.deepEqual(await collect({...prefs,url}),[a,b10,b2,c,b3]);
  const ranked={...prefs,mode:'fuzzy',q:'gsch'};
  assert.deepEqual(await collect({...ranked,scope:'history'}),[c,a]);
  assert.deepEqual(await collect({...ranked,scope:'bookmarks',folder}),[b10,b3]);
  assert.deepEqual(await collect({...ranked,device:'台式机'}),[c,a]);
  assert.deepEqual(await collect({...ranked,start:100}),[b10,b2,c,a]);
  assert.deepEqual(await run({...prefs,op:'top'}),await run({op:'top'}));
});

test('scope and bookmark snapshot isolate cursors, top sites always count visits only',async()=>{
  const {archive,search,run} = fixture();
  const {cursor} = await search({limit:1});
  assert.ok(cursor);
  for (const scope of ['history','bookmarks']) await assert.rejects(search({scope},cursor),/过期/);
  const next = createLibraryQuery(archive,[b2]);
  await assert.rejects(next({op:'search',cursor}),/过期/);
  for (const scope of ['all','history','bookmarks']) {
    const {sites} = await run({op:'top',scope});
    assert.deepEqual(sites,[{domain:'papers.test',count:2,lastVisit:100}]);
  }
  await assert.rejects(search({scope:'bad'}),/范围/);
});

test('mixed pages preserve the append cutoff and expire on deletion',async()=>{
  const {search,collect,rows,remove} = fixture();
  const options = {limit:1};
  const first = await search(options);
  const imported = visit(3,'e','gsch',50);
  rows.push(imported);
  assert.deepEqual(await collect(options,first.cursor),[b10,b2,c,b3]);
  assert.deepEqual(await collect(),[a,b10,b2,c,imported,b3]);
  const plain = await search(options);
  const fuzzy = {...options,mode:'fuzzy',q:'gsch'};
  const ranked = await search(fuzzy);
  remove(2);
  await assert.rejects(search(options,plain.cursor),/过期/);
  await assert.rejects(search(fuzzy,ranked.cursor),/过期/);
  assert.deepEqual(await collect(fuzzy),[b10,imported,b3,a,b2]);
});

test('an empty partial page can continue into undated bookmarks with bounded history reads',async()=>{
  const undated = bookmark(99,'Late result',0);
  const {search,collect,rows,reads} = fixture([undated]);
  for (let i=3; i<=4300; ++i) rows.push(visit(i,i.toString(16).padStart(8,'0'),'Other',100+i));
  const options = {mode:'exact',q:'Late result',limit:80};
  const first = await search(options);
  assert.ok(first.partial && first.cursor);
  assert.deepEqual(first.rows,[]);
  assert.deepEqual(await collect(options,first.cursor),[undated]);
  assert.ok(reads.every(({limit})=>limit<=1024));
});

test('bookmark-first pages precede a multi-chunk history scan and keep its cutoff',async()=>{
  const {search,collect,rows,reads,remove}=fixture([b3,b2,b10]);
  for(let i=3;i<=4500;i++)rows.push(visit(i,i.toString(16).padStart(8,'0'),'Other',100+i));
  for (const mode of ['fuzzy','exact','regex']) {
    const options={scope:'all',preferBookmarks:true,mode,q:'papers.test',limit:2};
    const first=await search(options);
    assert.deepEqual(first.rows,[b10,b2]);
    assert.equal(reads.length,0);
    const rest=await collect({...options,limit:200},first.cursor);
    assert.equal(rest.length,4501);
    assert.deepEqual(rest[0],b3);
    assert.equal(new Set(rest.map(row=>row.id)).size,4501);
    reads.length=0;
  }
  const opts={preferBookmarks:true,mode:'exact',q:'gsch',limit:1};
  const start=await search(opts);
  rows.push(visit(4501,'d','gsch',101));
  assert.deepEqual(await collect(opts,start.cursor),[b3,c]);
  const stale=await search(opts);
  remove(2);
  await assert.rejects(search(opts,stale.cursor),/过期/);
});
