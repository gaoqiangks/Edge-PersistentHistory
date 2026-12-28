// The caller owns the directory grant. Never ask for access from a worker.
import {append, readSince, getMeta, setMeta, stats} from './archive-db.js';

const META = 'folder-sync-v1';
const MAX_LINE = 800 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal:true});
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const profileId = /^[a-f0-9]{32}$/;
// Keep the ID in both the directory suffix and the JSONL records. A label
// is only for people reading the folder, never a cross-device identity.
const namedProfile = /^[^.<>:"/\\|?*\u0000-\u001f\u007f][^<>:"/\\|?*\u0000-\u001f\u007f]{0,47}-[a-f0-9]{32}$/;
const token = () => crypto.randomUUID().replaceAll('-', '');

async function digest(text) {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

function field(value, max) {
  return typeof value === 'string' && value.length <= max && !value.includes('\0');
}

// Strict allowlist for both the original host format and older UUID/ISO rows.
async function decodeRow(bytes) {
  const line = decoder.decode(bytes).trim();
  if (!line) return null;
  const raw = JSON.parse(line);
  if (!raw || typeof raw !== 'object') throw new Error();
  let {id, time, profile, isLocal} = raw;
  const {url, title='', transition='', visitId='', device=''} = raw;
  if (!field(url,65536) || !url || !field(title,16384) || !field(device,128) ||
      !field(visitId,128) || !field(transition,128) || !field(profile,128) || !profile || !field(id,64)) throw new Error();
  if (typeof time === 'string') {
    if (!uuid.test(id) || !device || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})?$/.test(time)) throw new Error();
    time = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(time) ? time : time + 'Z');
    id = await digest('legacy:' + id.toLowerCase());
    profile = (await digest('profile:' + device + '\0' + profile)).slice(0,32);
    if (isLocal === undefined) isLocal = true;
  }
  if (!/^[a-f0-9]{64}$/.test(id) || !profileId.test(profile) || typeof isLocal !== 'boolean' ||
      !Number.isSafeInteger(time) || time <= 0 || time >= 253402214400000) throw new Error();
  return {id, time, url, title, transition, visitId, device:device.trim() || '本机', profile, isLocal};
}

async function directory(root, path, create=false) {
  let dir = root;
  for (const name of path) dir = await dir.getDirectoryHandle(name, {create});
  return dir;
}

function identity(file) {
  return file.size + ':' + file.lastModified;
}

// Remember which *local* sequence numbers are backed by each physical file.
// On a new device a row with the same URL/time can have a different visit ID.
async function importFile(file, part, result, deadline) {
  const batch = [];
  async function flush() {
    if (!batch.length) return;
    const sequences = [];
    result.imported += await append(batch, {sequences});
    if (sequences.length !== batch.length || !sequences.every(n=>Number.isSafeInteger(n) && n>0))
      throw new Error('无法确认合并结果，请重试。');
    part.entries.push(...sequences);
    batch.length = 0;
  }
  // Checkpoint only at complete newline boundaries. A torn final row is
  // retried automatically when the file size or modification time changes.
  const reader = file.slice(part.offset).stream().getReader();
  let bytes = new Uint8Array(0), over = false, position = part.offset;
  async function consume(chunk, final) {
    if (bytes.length + chunk.length > MAX_LINE) over = true;
    if (!over && bytes.length) {
      const joined = new Uint8Array(bytes.length + chunk.length);
      joined.set(bytes);
      joined.set(chunk, bytes.length);
      chunk = joined;
    }
    if (!final) { if (!over) bytes=chunk.slice(); return; }
    if (over) part.bad++;
    else if (chunk.length) {
      try {
        const row = await decodeRow(chunk);
        if (row) batch.push(row);
      } catch { part.bad++; }
    }
    bytes = new Uint8Array(0);
    over = false;
    if (batch.length >= 500) await flush();
  }
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) {
        await consume(new Uint8Array(0), true);
        await flush();
        return true;
      }
      let start=0;
      for (let end=value.indexOf(10); end>=0; end=value.indexOf(10,start)) {
        await consume(value.subarray(start,end),true);
        start=end+1;
        if (performance.now() > deadline) {
          await flush();
          part.offset = position + start;
          return false;
        }
      }
      await consume(value.subarray(start),false);
      position += value.length;
    }
  } finally {
    await reader.cancel().catch(()=>{});
  }
}

// Persist relative names only, never handles for child directories. Exclude
// backups and unrelated nested data. Legacy layout is machine/profile/year/month.
async function inspect(handle, state, result, deadline) {
  const scan = state.scan;
  while (scan.todo.length) {
    const item = scan.todo[scan.todo.length-1];
    const dir = await directory(handle, item.path);
    if (!item.file) {
      const children=[];
      for await (const [name,child] of dir.entries()) {
        if (/^(?:\.|backups$)/i.test(name)) continue;
        if (child.kind === 'file' && /\.jsonl$/i.test(name)) {
          children.push({path:item.path, file:name});
        } else if (child.kind === 'directory' && item.path.length<4) {
          const depth=item.path.length;
          if (depth===1 && !profileId.test(name) &&
              !(item.path[0]==='EdgeArchive' && namedProfile.test(name))) continue;
          if (depth===2 && !/^\d{4}$/.test(name)) continue;
          if (depth===3 && !/^(?:0[1-9]|1[012])$/.test(name)) continue;
          children.push({path:[...item.path,name]});
        }
      }
      scan.todo.pop();
      for (const child of children) scan.todo.push(child);
    } else {
      const key = [...item.path,item.file].join('/');
      const file = await (await dir.getFileHandle(item.file)).getFile();
      const stamp = identity(file);
      let info = state.files.get(key);
      if (!info || info.stamp !== stamp) {
        if (info) state.seq = 0;
        if (item.part?.stamp !== stamp) item.part={stamp, offset:0, entries:[], bad:0};
        if (!(await importFile(file,item.part,result,deadline))) return;
        info = {stamp,bad:item.part.bad,entries:Float64Array.from(item.part.entries)};
        state.files.set(key,info);
      }
      scan.seen.add(key);
      scan.todo.pop();
    }
    if (performance.now()>deadline && scan.todo.length) return;
  }
  for (const key of state.files.keys()) {
    if (!scan.seen.has(key)) {
      state.files.delete(key);
      state.seq = 0;
    }
  }
  state.bad = 0;
  for (const info of state.files.values()) state.bad += info.bad;
  state.scan = null;
}

function dayOf(ms) {
  const date = new Date(ms);
  const two = n=>String(n).padStart(2,'0');
  return [date.getFullYear(), two(date.getMonth()+1), two(date.getDate())].join('-');
}

function serialize(row, deviceName) {
  const {id,time,url,title,transition,visitId,profile,isLocal} = row;
  return JSON.stringify({id,time,isoTime:new Date(time).toISOString(),url,title,transition,visitId,
    profile,isLocal,device:row.device || deviceName || '本机'}) + '\n';
}

// Never open an existing archive for writing, including a zero-byte orphan.
async function writeNew(dir, name, text) {
  try {
    await dir.getFileHandle(name);
    throw new Error('归档文件名冲突，未修改已有文件。');
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
  const entry = await dir.getFileHandle(name,{create:true});
  if ((await entry.getFile()).size) throw new Error('归档文件已存在，未覆盖。');
  const stream = await entry.createWritable({mode:'exclusive'});
  try {
    await stream.write(text);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(()=>{});
    throw error;
  }
  const file = await entry.getFile();
  if (file.size !== encoder.encode(text).length) throw new Error('文件大小校验失败，请重新同步。');
  return identity(file);
}

// For a backup, freeze the high-water mark and publish a completion marker last.
async function snapshot(handle, revision, deviceName, result) {
  let seq=0;
  const path=['backups',new Date().toISOString().replace(/[:.]/g,'-') + '-' + token()];
  let dir;
  while (seq < revision) {
    const batch=(await readSince(seq,1000)).filter(r=>r.seq<=revision);
    if (!batch.length) throw new Error('读取本机归档时中断，备份未完成。');
    const start=seq;
    seq=batch.at(-1).seq;
    const rows=batch.filter(row=>row.time);
    if (!rows.length) continue;
    dir ??= await directory(handle,path,true);
    const data=rows.map(row=>serialize(row,deviceName)).join('');
    await writeNew(dir,'visits-'+String(start).padStart(10,'0')+'.jsonl',data);
    result.written += rows.length;
  }
  if (!dir) throw new Error('还没有可备份的归档。');
  await writeNew(dir,'COMPLETE.txt','Edge历史与书签 · 历史备份\n'+result.written+' 条\n');
  return {...result,path:[handle.name,...path].join('/')};
}

async function profileDirectoryName(archive, profile, deviceName) {
  const label = deviceName?.trim().replace(/^\.+/, '').trim();
  let name = profile;
  if (label) {
    name = label + '-' + profile;
    if (!namedProfile.test(name)) throw new Error('本机设备名称不能用于归档目录，请在归档设置中修改。');
  } else {
    // A previously named directory can be reused even when the device
    // label is blank. Never pick a different profile based on name alone.
    for await (const [candidate,entry] of archive.entries()) {
      if (entry.kind !== 'directory' || !namedProfile.test(candidate) || !candidate.endsWith('-'+profile)) continue;
      if (name !== profile) { name = profile; break; }
      name = candidate;
    }
  }
  return name;
}

async function writeDirectory(handle, profile, deviceName) {
  const archive = await handle.getDirectoryHandle('EdgeArchive',{create:true});
  const name = await profileDirectoryName(archive,profile,deviceName);
  return {dir:await archive.getDirectoryHandle(name,{create:true}), name};
}

async function existing(getHandle) {
  try { return await getHandle(); }
  catch (e) { if (e.name !== 'NotFoundError') throw e; }
}

async function sameBytes(a,b) {
  if (!a.size || a.size !== b.size) return false;
  const block = 256 * 1024;
  for (let i=0; i<a.size; i+=block) {
    const [left,right] = await Promise.all([a,b].map(f=>f.slice(i,i+block).arrayBuffer()));
    const x = new Uint8Array(left), y = new Uint8Array(right);
    for (let j=0; j<x.length; j++) if (x[j] !== y[j]) return false;
  }
  return true;
}

// User-selected directories cannot generally be renamed via the browser.
// Migrate only our immutable day files. A crash between writing and removing
// leaves two copies; the next pass verifies them before finishing the move.
async function migrateFile(source, target, name, entry) {
  const original = await entry.getFile();
  if (!original.size) return false;
  let output = await existing(()=>target.getFileHandle(name));
  if (!output) {
    output = await target.getFileHandle(name,{create:true});
    const writer = await output.createWritable({mode:'exclusive'});
    try {
      if ((await output.getFile()).size) { await writer.abort(); return false; }
      await writer.write(original);
      await writer.close();
    } catch (e) {
      await writer.abort().catch(()=>{});
      throw e;
    }
  }
  const copy = await output.getFile();
  if (!await sameBytes(original,copy)) return false;
  const current = await source.getFileHandle(name);
  const saved = await target.getFileHandle(name);
  if (!await current.isSameEntry(entry) || !await saved.isSameEntry(output) ||
      identity(await current.getFile()) !== identity(original) ||
      identity(await saved.getFile()) !== identity(copy)) return false;
  await source.removeEntry(name);
  return true;
}

async function pruneEmpty(parent, dir) {
  for await (const _ of dir.entries()) return;
  // Never recurse: a new file arriving from a sync client must prevent removal.
  await parent.removeEntry(dir.name);
}

async function migrateProfile(handle, profile, deviceName, state, deadline) {
  const archive = await existing(()=>handle.getDirectoryHandle('EdgeArchive'));
  if (!archive) return true;
  const old = await existing(()=>archive.getDirectoryHandle(profile));
  if (!old) return true;
  const name = await profileDirectoryName(archive,profile,deviceName);
  if (name === profile) return true;
  state.dirty = true;
  await setMeta(META,state);
  for await (const [year,y] of old.entries()) {
    if (y.kind !== 'directory' || !/^\d{4}$/.test(year)) continue;
    for await (const [month,m] of y.entries()) {
      if (m.kind !== 'directory' || !/^(0[1-9]|1[012])$/.test(month)) continue;
      let destination;
      for await (const [file,entry] of m.entries()) {
        if (entry.kind !== 'file' || !file.startsWith(year+'-'+month+'-') ||
            !/^\d{4}-\d\d-\d\d-[a-f0-9]{32}\.jsonl$/.test(file)) continue;
        destination ??= await directory(archive,[name,year,month],true);
        if (!await migrateFile(m,destination,file,entry)) {
          state.migrationConflict = true;
          continue;
        }
        if (performance.now() >= deadline) return false;
      }
      await pruneEmpty(y,m);
    }
    await pruneEmpty(old,y);
  }
  await pruneEmpty(archive,old);
  state.dirty = false;
  return true;
}

async function synchronize({handle,profile,deviceName,full=false,backup=false}) {
  if (!handle || handle.kind!=='directory') throw new Error('请先选择归档目录。');
  const result={written:0,imported:0,skipped:0,more:false};
  if (backup) return snapshot(handle,(await stats()).revision,deviceName,result);
  if (!profileId.test(profile)) throw new Error('无效的归档配置。');
  const deadline=performance.now()+5000;
  let state=await getMeta(META);
  if (!state || !(await handle.isSameEntry(state.handle))) {
    state={handle,seq:0,files:new Map()};
    full=true;
  }
  if (state.dirty) { state.scan=null; full=true; state.dirty=false; }
  if (full && !state.scan) {
    state.migrationConflict = false;
    if (!await migrateProfile(handle,profile,deviceName,state,deadline)) return {...result,more:true};
    state.scan={todo:[{path:[]}],seen:new Set()};
  }
  if (state.migrationConflict) result.migrationConflict = true;
  if (state.scan) {
    try {
      await inspect(handle,state,result,deadline);
    } catch (error) {
      // An interrupted directory rename must not strand a stale traversal path.
      state.dirty=true;
      await setMeta(META,state);
      throw error;
    }
    await setMeta(META,state);
    if (state.scan) return {...result,more:true};
  }
  const {revision}=await stats();
  if (state.seq>=revision) return {...result,skipped:state.bad || 0};
  // One bit per pending sequence, including existing visits from other profiles.
  // A million-row import needs about 125 KB here instead of a million Set keys.
  const start=state.seq+1;
  const present=new Uint8Array(Math.ceil((revision-state.seq)/8));
  for (const file of state.files.values()) {
    for (const seq of file.entries) {
      const offset=seq-start;
      if (offset>=0) present[Math.floor(offset/8)] |= 1 << (offset%8);
    }
  }
  result.skipped=state.bad;
  // Persist intent before touching disk. A crash after close() but before
  // committing the new cursor forces a physical re-scan, avoiding duplicates.
  state.dirty=true;
  await setMeta(META,state);
  let destination;
  do {
    const batch=await readSince(state.seq,2000);
    if (!batch.length) break;
    const groups=new Map();
    for (const row of batch) {
      if (!row.time) continue; // Local deletion markers never leave this profile.
      const offset=row.seq-start;
      if (present[Math.floor(offset/8)] & (1 << (offset%8))) continue;
      const day=dayOf(row.time);
      if (!groups.has(day)) groups.set(day,[]);
      groups.get(day).push(row);
    }
    for (const [day,rows] of groups) {
      destination ??= await writeDirectory(handle,profile,deviceName);
      const calendar=[day.slice(0,4),day.slice(5,7)];
      const path=['EdgeArchive',destination.name,...calendar];
      const dir=await directory(destination.dir,calendar,true);
      const name=day+'-'+token()+'.jsonl';
      const stamp=await writeNew(dir,name,rows.map(r=>serialize(r,deviceName)).join(''));
      const entries=Float64Array.from(rows,r=>r.seq);
      state.files.set([...path,name].join('/'),{stamp,bad:0,entries});
      result.written+=rows.length;
      if (performance.now()>deadline && groups.size>1) {
        state.dirty=false;
        await setMeta(META,state);
        return {...result,more:true};
      }
    }
    state.seq=batch.at(-1).seq;
  } while (state.seq<revision && performance.now()<deadline);
  state.dirty=false;
  await setMeta(META,state);
  return {...result,more:state.seq<revision};
}

let pending=Promise.resolve();
export function syncFolder(options) {
  const job=pending.then(()=>synchronize(options));
  pending=job.catch(()=>{});
  return job;
}
