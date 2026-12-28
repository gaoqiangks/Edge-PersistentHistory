// These adapters use only memory. Never open the test user's real folders.
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

class Dir {
  kind='directory';
  files=new Map();
  constructor(name='Edge历史记录') { this.name=name; }
  async isSameEntry(other) {return this===other}
  async *entries() {yield* this.files}
  async getDirectoryHandle(name,{create=false}={}) {
    if (!this.files.has(name) && create) this.files.set(name,new Dir(name));
    if (!this.files.has(name)) throw new DOMException('missing','NotFoundError');
    const dir=this.files.get(name);
    if (dir.kind!=='directory') throw new DOMException('not a directory','TypeMismatchError');
    return dir;
  }
  async getFileHandle(name,{create=false}={}) {
    if (!this.files.has(name) && create) this.put(name,'');
    if (!this.files.has(name)) throw new DOMException('missing','NotFoundError');
    if (this.files.get(name).kind!=='file') throw new DOMException('not a file','TypeMismatchError');
    return this.files.get(name);
  }
  async removeEntry(name,{recursive=false}={}) {
    assert.equal(recursive,false,'archive cleanup must not remove directories recursively');
    const child=this.files.get(name);
    if (!child) throw new DOMException('missing','NotFoundError');
    if (child.kind==='directory' && child.files.size) throw new DOMException('not empty','InvalidModificationError');
    this.files.delete(name);
  }
  put(name,content) {
    const self=this;
    this.files.set(name,{
      name,kind:'file', file:new File([content],name),
      async isSameEntry(other){return this===other},
      async getFile(){return this.file},
      async createWritable(){
        assert.equal(this.file.size,0,'unexpected overwrite');
        const chunks=[];
        return {
          async write(data){chunks.push(data)},
          async abort(){},
          async close(){self.files.get(name).file=new File(chunks,name)}
        };
      }
    });
  }
  list(prefix='') {
    const files=new Map();
    for(const [key,value] of this.files){
      if(value.kind==='directory') for(const [inner,file] of value.list(prefix+key+'/')) files.set(inner,file);
      else files.set(prefix+key,value.file);
    }
    return files;
  }
}

let db,meta;
// Inject an in-memory API with the same stable sequence contract as archive-db.
const source=readFileSync(new URL('../extension/folder-sync.js',import.meta.url),'utf8');
const mock=source.replace("import {append, readSince, getMeta, setMeta, stats} from './archive-db.js';",
  'const {append,readSince,getMeta,setMeta,stats}=globalThis.folderTest;');
const append=async(rows,{sequences}={})=>{
  let count=0;
  for(const row of rows){
    let stored=db.find(r=>r.time===row.time&&r.url===row.url);
    if(!stored){db.push(stored={...row,seq:db.length+1});count++}
    sequences?.push(stored.seq);
  }
  return count;
};
globalThis.folderTest={
  append, readSince:async(seq,n)=>db.slice(seq,seq+n),
  stats:async()=>({revision:db.length,count:db.filter(row=>row.time).length}),
  getMeta:async key=>meta.get(key),
  setMeta:async(key,value)=>meta.set(key,{...structuredClone({...value,handle:null}),handle:value.handle})
};
const {syncFolder}=await import('data:text/javascript;base64,'+Buffer.from(mock).toString('base64'));
delete globalThis.folderTest;
const profile='a'.repeat(32), id='b'.repeat(64);
const sample=(n=0)=>({profile,id,time:1752000000000+n,url:'https://example.test/'+n+'?字=123',
  title:'访问网页',device:'设备A',visitId:String(n),transition:'typed',isLocal:true});
const line=n=>JSON.stringify(sample(n));
function setup() {
  db=[];meta=new Map();
  const dir=new Dir();
  return [dir,(options={})=>syncFolder({handle:dir,profile,...options})];
}

test('empty archive creates nothing, and full backup needs data',async()=>{
  const [root,sync]=setup();
  assert.deepEqual(await sync(),{written:0,imported:0,skipped:0,more:false});
  await assert.rejects(sync({backup:true}),/还没有/);
  assert.equal(root.files.size,0);
});

test('local deletion markers advance folder cursors but never enter files or backups',async()=>{
  const [root,sync]=setup();
  // Entire first and last batches contain only markers, with one visit between them.
  db=Array.from({length:4100},(_,i)=>({seq:i+1,id:(i+1).toString(16).padStart(64,'0')}));
  const marker=db[2030];
  db[2030]={...sample(7),seq:marker.seq};
  assert.deepEqual(await sync(),{written:1,imported:0,skipped:0,more:false});
  assert.equal(meta.get('folder-sync-v1').seq,db.length);
  assert.equal((await sync({backup:true})).written,1);
  const original=root.list();
  assert.equal(original.size,3);
  for (const [path,file] of original) {
    const text=await file.text();
    if (path.endsWith('.jsonl')) assert.equal(JSON.parse(text).url,sample(7).url);
    else assert.match(text,/\n1 条\n/);
  }
  db[2030]=marker;
  await assert.rejects(sync({backup:true}),/还没有/);
  assert.equal((await sync({full:true})).written,0);
  for (const [path,file] of original) assert.equal(root.list().get(path),file);
  const other=new Dir();
  assert.deepEqual(await sync({handle:other}),{written:0,imported:0,skipped:0,more:false});
  assert.equal(other.files.size,0);
  await append([sample(8)]);
  assert.equal((await sync({handle:other})).written,1);
  assert.equal((await sync({handle:other})).written,0);
});

test('legacy JSONL and ISO import, strict row schema, no rewriting, immutable day shards',async()=>{
  const [root,sync]=setup();
  let nested=root;
  for (const name of ['笔记本','f'.repeat(32),'2025','07']) nested=await nested.getDirectoryHandle(name,{create:true});
  nested.put('2025-07-01.jsonl',line(1)+'\n'+line(2));
  const legacy={...sample(3),profile:'Default',id:'a8f72c91-36bd-4df8-93bd-93f81540d621',
    time:new Date(sample(3).time).toISOString()};
  delete legacy.isLocal;
  root.put('old.jsonl','\uFEFF'+[JSON.stringify(legacy),line(2),'{"n":1}','<bad>','z'.repeat(820000),line(5)].join('\r\n'));
  root.put('ignore.txt',line(6));
  const backups=await root.getDirectoryHandle('backups',{create:true});
  backups.put('b.jsonl',line(7));
  const orig=root.list();
  await append([sample(1),sample(4)]);
  assert.deepEqual(await sync({full:true}),{written:1,imported:3,skipped:3,more:false});
  assert.equal(db.length,5);
  const list=root.list();
  for (const [key,file] of orig) assert.equal(list.get(key),file);
  const newFile=[...list.keys()].find(path=>path.startsWith('EdgeArchive/'));
  assert.match(newFile,/^EdgeArchive\/[a-f0-9]{32}\/2025\/07\/2025-07-\d\d-[a-f0-9]{32}\.jsonl$/);
  const row=JSON.parse(await list.get(newFile).text());
  assert.equal(row.url,sample(4).url);
  assert.equal(row.seq,undefined);
  assert.equal(Date.parse(row.isoTime),row.time);
  await append([sample(10)]);
  assert.equal((await sync()).written,1);
  assert.equal((await sync({full:true})).written,0);
  assert.equal((await sync()).written,0);
  root.put('old.jsonl',line(5));
  const repaired=await sync({full:true});
  assert.equal(repaired.written,1,'restore missing legacy row');
  assert.equal(repaired.skipped,0);
  assert.equal((await sync({full:true})).written,0);
});

test('same host names keep distinct profile directories and reuse the matching one without a name',async()=>{
  const [root,sync]=setup();
  const deviceName='office-pc', other='c'.repeat(32);
  await append([sample(1)]);
  assert.equal((await sync({deviceName})).written,1);
  const first=[...root.list().keys()][0];
  assert.ok(first.startsWith('EdgeArchive/office-pc-'+profile+'/2025/07/'));
  assert.match(first,/\/2025-07-\d{2}-[a-f0-9]{32}\.jsonl$/);

  // The other profile starts with its own empty database and sync cursor.
  db=[];meta=new Map();
  await append([{...sample(2),profile:other}]);
  assert.deepEqual(await sync({deviceName,profile:other}),{written:1,imported:1,skipped:0,more:false});
  const files=root.list();
  assert.equal(files.size,2);
  const second=[...files.keys()].find(path=>path!==first);
  assert.ok(second.startsWith('EdgeArchive/office-pc-'+other+'/2025/07/'));
  assert.equal(JSON.parse(await files.get(second).text()).url,sample(2).url);

  db=[];meta=new Map();
  await append([sample(3)]);
  assert.deepEqual(await sync(),{written:1,imported:2,skipped:0,more:false});
  const paths=[...root.list().keys()].filter(path=>!files.has(path));
  assert.equal(paths.length,1);
  assert.ok(paths[0].startsWith('EdgeArchive/office-pc-'+profile+'/2025/07/'));
});

test('legacy and host-prefixed profile directories import together without rewriting or reading unrelated data',async()=>{
  const [root,sync]=setup();
  const archive=await root.getDirectoryHandle('EdgeArchive',{create:true});
  for (const [name,rows] of [[profile,[1,2]],['office-pc-'+profile,[2,3]],
    ['unrelated',[4]],['office-pc-'+profile+'-copy',[5]]]) {
    let dir=archive;
    for (const part of [name,'2025','07']) dir=await dir.getDirectoryHandle(part,{create:true});
    dir.put('2025-07-08.jsonl',rows.map(line).join('\n'));
  }
  const original=root.list();
  assert.deepEqual(await sync({full:true}),{written:0,imported:3,skipped:0,more:false});
  assert.deepEqual(db.map(row=>row.url).sort(),[1,2,3].map(n=>sample(n).url));
  assert.deepEqual(await sync({full:true}),{written:0,imported:0,skipped:0,more:false});
  const files=root.list();
  assert.equal(files.size,original.size);
  for (const [path,file] of original) assert.equal(files.get(path),file);
});

const namedProfile='office-pc-'+profile;
const shardName='2025-07-08-'+'d'.repeat(32)+'.jsonl';
async function monthFolder(archive,name) {
  let dir=archive;
  for (const part of [name,'2025','07']) dir=await dir.getDirectoryHandle(part,{create:true});
  return dir;
}

test('full sync migrates this profile’s shards byte-for-byte and prunes only empty directories',async()=>{
  const [root,sync]=setup();
  const archive=await root.getDirectoryHandle('EdgeArchive',{create:true});
  const old=await monthFolder(archive,profile);
  const data=new File([line(1)+'\r\n'+line(2)+'\n'],shardName);
  old.put(shardName,data);
  const other=await monthFolder(archive,'c'.repeat(32));
  other.put(shardName,line(3));
  const foreign=await other.getFileHandle(shardName);
  const options={full:true,deviceName:'office-pc'};
  await sync(options);
  assert.equal(archive.files.has(profile),false);
  const path='EdgeArchive/'+namedProfile+'/2025/07/'+shardName;
  const moved=root.list().get(path);
  assert.deepEqual(await moved.arrayBuffer(),await data.arrayBuffer());
  assert.equal(root.list().size,2);
  assert.equal((await sync(options)).written,0);
  assert.equal(root.list().get(path),moved);
  assert.equal(await other.getFileHandle(shardName),foreign);
  assert.equal(root.list().size,2);
});

test('without a device name migration uses the unique matching folder and leaves non-shards untouched',async()=>{
  const [root,sync]=setup();
  const archive=await root.getDirectoryHandle('EdgeArchive',{create:true});
  const old=await monthFolder(archive,profile);
  const target=await monthFolder(archive,namedProfile);
  old.put(shardName,line(1));
  old.put('notes.txt','private');
  old.put('2025-07-08.jsonl',line(2));
  const original=old.list();
  await sync({full:true});
  assert.equal(await target.list().get(shardName).text(),line(1));
  assert.equal(old.files.has(shardName),false);
  assert.ok(archive.files.has(profile));
  for (const name of ['notes.txt','2025-07-08.jsonl']) assert.equal(old.list().get(name),original.get(name));
  assert.equal(root.list().size,3);
});

test('migration retries finish identical copies and preserve both versions of a collision',async()=>{
  for (const same of [true,false]) {
    const [root,sync]=setup();
    const archive=await root.getDirectoryHandle('EdgeArchive',{create:true});
    const old=await monthFolder(archive,profile);
    const target=await monthFolder(archive,namedProfile);
    old.put(shardName,line(1));
    target.put(shardName,same?line(1):line(2));
    const existing=target.list().get(shardName);
    const options={full:true,deviceName:'office-pc'};
    await sync(options);
    if (same) assert.equal(archive.files.has(profile),false);
    const after=root.list();
    const contents=await Promise.all([...after.values()].map(file=>file.text()));
    assert.deepEqual(contents.sort(),same?[line(1)]:[line(1),line(2)].sort());
    assert.equal(target.list().get(shardName),existing);
    assert.equal((await sync(options)).written,0);
    const repeated=root.list();
    assert.equal(repeated.size,after.size);
    for (const [name,file] of after) assert.equal(repeated.get(name),file);
  }
});

test('same-named folders do not share cursors, restore physical loss and interruptions',async()=>{
  const [first,sync]=setup(),second=new Dir(first.name);
  await append([sample(1),sample(2)]);
  assert.equal((await sync()).written,2);
  assert.equal((await sync({handle:second})).written,2);
  assert.equal((await sync()).written,0);
  first.files.clear();
  assert.equal((await sync({full:true})).written,2);
  const state=meta.get('folder-sync-v1');
  state.files.clear();state.seq=0;state.dirty=true;
  assert.equal((await sync()).written,0,'close before cursor commit should trigger physical scan');
  await append([sample(3)]);
  const results=await Promise.all([sync(),sync(),sync()]);
  assert.equal(results.reduce((n,r)=>n+r.written,0),1);
  const b=await sync({backup:true});
  assert.equal(b.written,3);
  assert.match(b.path,/\/backups\//);
  const saved=[...first.list().keys()].filter(path=>path.startsWith('backups/'));
  assert.ok(saved.some(name=>name.endsWith('/COMPLETE.txt')));
  assert.equal((await sync({full:true})).written,0);
  db=[];meta=new Map();
  const snapshot=first.files.get('backups').files.get(b.path.split('/').at(-1));
  assert.deepEqual(await sync({handle:snapshot}),{written:0,imported:3,skipped:0,more:false});
});

test('corrupt lines counted even for an otherwise empty database',async()=>{
  const [root,sync]=setup();
  root.put('broken.jsonl',new Uint8Array([0xff,0xfe,0x0a,0x7b,0x0a]));
  assert.equal((await sync()).skipped,2);
  assert.equal((await sync()).skipped,2);
  assert.equal(root.files.size,1);
});

test('full reimport over multiple batches preserves distinct visits across dates',async()=>{
  const [dir,sync]=setup();
  db=Array.from({length:2100},(_,n)=>({...sample(n),seq:n+1}));
  await append([{...sample(0),time:sample(0).time+86400000}]);
  dir.put('from-another-device.jsonl',[7,8,55,2026,2099].map(line).join('\n'));
  const merged=await sync({full:true});
  assert.equal(merged.written,2096);
  assert.equal(merged.imported,0);
  assert.equal(dir.list().size,4);
  db=[];meta=new Map();
  const rebuilt=await sync({full:true});
  assert.equal(rebuilt.imported,2101);
  assert.equal(rebuilt.written,0);
});
