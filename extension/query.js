// All matching runs in the archive tab's dedicated worker. No search terms,
// ranked lists or regex state are persisted. A worker can be stopped even if
// JavaScript is inside one exceptionally expensive RegExp operation.
import * as archive from './archive-db.js';

const fields = ['title','domain','url'];
const bonuses = [9,5,0];
const scanSize = 4096;
const timeout = 160;

// Keep UTF-16 offsets stable even when a case conversion expands a character.
function fold(value) {
  const upper = value.toUpperCase();
  if (upper.length === value.length) return upper;
  let result = '';
  for (const char of value) {
    const part = char.toUpperCase();
    result += part.length === char.length ? part : char;
  }
  return result;
}
function boundary(value, i) {
  if (!i) return 22;
  const a = value[i-1], b = value[i];
  if (!/[\p{L}\p{Nd}]/u.test(a)) return 15;
  if (/\p{Ll}/u.test(a) && /\p{Lu}/u.test(b)) return 13;
  return /\p{Nd}/u.test(a) !== /\p{Nd}/u.test(b) ? 9 : 0;
}

// Default fzf-style terms are subsequences. Negation defaults to substring
// exclusion and an apostrophe toggles substring vs. subsequence matching.
function term(token) {
  const take = char => {
    if (token.length < 2 || token[0] !== char) return false;
    token = token.slice(1);
    return true;
  };
  const negative = take('!'), quoted = take("'");
  const prefix = !quoted && take('^');
  const suffix = !quoted && token.length > 1 && token.endsWith('$');
  const literal = prefix || suffix || negative !== quoted;
  const text = fold(suffix ? token.slice(0,-1) : token), m = text.length;
  // Only allocate dynamic-programming scratch space after a successful
  // subsequence check. Long URL/term pairs use the linear path exclusively.
  let scores, prior;
  function match(value, upper, mask) {
    const n = value.length;
    if (n < m) return -1;
    if (n === m) {
      if (upper !== text) return -1;
      mask?.fill(1);
      return m * 40 + 100;
    }
    if (prefix && suffix) return -1;
    if (prefix && !upper.startsWith(text) || suffix && !upper.endsWith(text)) return -1;
    const first = prefix ? 0 : suffix ? n-m : upper.indexOf(text);
    if (first >= 0) {
      let bonus = boundary(value,first);
      mask?.fill(1,first,first+m);
      if (!prefix && !suffix) {
        for (let i = first; bonus < 15 && (i = upper.indexOf(text,i+1)) >= 0;)
          bonus = Math.max(bonus,boundary(value,i));
        if (mask) for (let i = first; (i = upper.indexOf(text,i+m)) >= 0;) mask.fill(1,i,i+m);
      }
      return m * 40 + 35 + bonus;
    }
    if (literal || m === 1) return -1;
    let previous = -1, greedy = 0;
    for (let j = 0; j < m; ++j) {
      const i = upper.indexOf(text[j],previous+1);
      if (i < 0) return -1;
      greedy += 20 + boundary(value,i);
      if (j) greedy += i === previous+1 ? 18 : -Math.min(18,4+i-previous);
      previous = i;
    }
    function paintGreedy() {
      for (let j = 0, i = -1; j < m; ++j) {
        i = upper.indexOf(text[j],i+1);
        mask[i] = 1;
      }
    }
    const ceiling = m * 40 + 30;
    if (m * n > 32768) {
      if (mask) paintGreedy();
      return Math.min(ceiling,greedy);
    }
    // Trace only highlighted rows. Bit 0 chooses the adjacent predecessor,
    // bit 1 chooses a match over a decaying best score across a gap.
    const path = mask ? new Uint8Array(m*n) : null;
    const miss = -1e8;
    (scores ??= new Int32Array(m)).fill(miss);
    (prior ??= new Int32Array(m)).fill(miss);
    let best = 0, last = 0;
    for (let i = 0; i < n; ++i) {
      const bonus = boundary(value,i);
      for (let j = Math.min(i,m-1); j >= 0; --j) {
        let score = miss;
        if (text[j] === upper[i])
          score = 20 + bonus + (j ? Math.max(prior[j-1]+18,scores[j-1]-4) : 0);
        if (path) {
          if (j && prior[j-1]+18 >= scores[j-1]-4) path[i*m+j] |= 1;
          if (score >= scores[j]-1) path[i*m+j] |= 2;
        }
        prior[j] = score;
        scores[j] = Math.max(score,scores[j]-1);
        if (j === m-1 && score > best) { best = score; last = i; }
      }
    }
    if (path) {
      if (greedy > best) paintGreedy();
      else {
        let adjacent = true;
        for (let i = last, j = m-1; i >= 0 && j >= 0; --i) {
          const step = path[i*m+j];
          if (!adjacent && !(step & 2)) continue;
          mask[i] = 1;
          adjacent = (step & 1) !== 0;
          --j;
        }
      }
    }
    return Math.min(ceiling,Math.max(greedy,best));
  }
  return {negative,match};
}

function fuzzy(q) {
  const groups = [];
  let either = false, count = 0;
  const tokens = q.match(/(?:\\\s|\S)+/gu) ?? [];
  for (const [i,token] of tokens.entries()) {
    if (token === '|' && groups.length && !either && i < tokens.length-1) {
      either = true;
      continue;
    }
    if (++count > 32) throw Error('模糊搜索最多支持 32 个词，请减少关键词。');
    if (!either) groups.push([]);
    groups.at(-1).push(term(token.replace(/\\(\s)/gu,'$1')));
    either = false;
  }
  return groups;
}

function regex(source) {
  if (source.length > 1024) throw Error('正则表达式最多支持 1024 个字符。');
  const flags = new Set('igu');
  // Accept the common flags and absolute anchors from earlier .NET archives.
  source = source.replace(/^(?:\(\?([ims]+)(?:-([ims]+))?\)|\(\?-([ims]+)\))/,(_,plus,minus,only)=>{
    for (const f of plus || '') flags.add(f);
    for (const f of minus || only || '') flags.delete(f);
    return '';
  });
  let inSet = false;
  source = source.replace(/\\[\s\S]|[\[\]]/g,seq=>{
    if (seq === '[') inSet = true;
    if (seq === ']') inSet = false;
    if (!inSet && seq === '\\A') return '(?<![\\s\\S])';
    if (!inSet && seq === '\\z') return '(?![\\s\\S])';
    return seq;
  });
  try { return new RegExp(source,[...flags].join('')); }
  catch { throw Error('正则表达式有误，请检查括号、转义和量词。'); }
}

function criteria(input) {
  const previous = input.clauses ?? [];
  if (!Array.isArray(previous) || previous.length > 8) throw Error('最多同时使用 8 个搜索条件。');
  const parts = [];
  for (const clause of [...previous,input]) {
    const mode = clause.mode ?? '';
    let q = String(clause.q ?? '').trimStart();
    if (mode === 'fuzzy' || mode === 'exact' || !mode) q = q.trimEnd();
    if (!q) continue;
    if (parts.length === 8) throw Error('最多同时使用 8 个搜索条件。');
    if (q.length > 65536) throw Error('搜索条件过长。');
    if (!['','exact','regex','fuzzy'].includes(mode)) throw Error('不支持的搜索模式。');
    parts.push({mode,q});
  }
  return parts;
}

function ranges(value, mask) {
  const ranges = [];
  // Fuzzy alignment operates on code units too, so keep a matched surrogate pair whole.
  for (let i = 1; i < mask.length; ++i) {
    if ((mask[i] || mask[i-1]) && /[\ud800-\udbff]/.test(value[i-1]) && /[\udc00-\udfff]/.test(value[i]))
      mask[i-1] = mask[i] = 1;
  }
  for (let i = 0; i < mask.length && ranges.length < 256;) {
    if (!mask[i]) { ++i; continue; }
    const start = i++;
    while (mask[i]) ++i;
    ranges.push([start,i-start]);
  }
  return ranges;
}

function compile(parts) {
  const tests = parts.map(({mode,q}) => {
    if (mode === 'fuzzy') return {groups:fuzzy(q)};
    if (mode === 'regex') return {re:regex(q)};
    // Keep the saved "exact" mode key. Each word is a literal substring,
    // not a whole-field comparison or a language-specific word boundary.
    if (mode === 'exact') return {words:[...new Set(fold(q).split(/\s+/u))], includeDomain:true};
    return {words:[fold(q)], includeDomain:false}; // Legacy plain substring query.
  });
  function score(row) {
    let total = 0, upper;
    for (const {groups,re,words,includeDomain} of tests) {
      if (re) {
        if (!fields.some(k=>{ re.lastIndex = 0; return re.test(row[k]); })) return -1;
        continue;
      }
      upper ??= fields.map(k=>fold(row[k]));
      if (words) {
        for (const word of words) {
          if (!upper[0].includes(word) && !upper[2].includes(word) &&
              !(includeDomain && upper[1].includes(word))) return -1;
        }
        continue;
      }
      for (const alternatives of groups) {
        let best = -1;
        for (const t of alternatives) {
          let hit = -1;
          for (let i = 0; i < fields.length; ++i) {
            const points = t.match(row[fields[i]],upper[i]);
            if (points >= 0) hit = Math.max(hit,points + bonuses[i]);
          }
          best = Math.max(best,t.negative ? (hit >= 0 ? -1 : 0) : hit);
        }
        if (best < 0) return -1;
        total += best;
      }
    }
    return total;
  }
  function highlighted(row) {
    const highlights = {};
    for (const name of fields) {
      const value = row[name];
      if (!value.length) continue;
      const mask = new Uint8Array(value.length), upper = fold(value);
      for (const {groups,re,words,includeDomain} of tests) {
        if (groups) {
          for (const group of groups) for (const t of group)
            if (!t.negative) t.match(value,upper,mask);
        } else if (re) {
          re.lastIndex = 0;
          for (let i = 0; i < 4096; ++i) {
            const hit = re.exec(value);
            if (!hit) break;
            if (hit[0].length) mask.fill(1,hit.index,hit.index+hit[0].length);
            else re.lastIndex += value.codePointAt(re.lastIndex) > 0xffff ? 2 : 1;
          }
        } else if (includeDomain || name !== 'domain') {
          for (const word of words) {
            for (let i = 0; (i = upper.indexOf(word,i)) >= 0; i += word.length) {
              mask.fill(1,i,i+word.length);
            }
          }
        }
      }
      const marks = ranges(value,mask);
      if (marks.length) highlights[name] = marks;
    }
    return {...row,highlights};
  }
  return {score,highlighted};
}

function filters(input) {
  return {
    from: input.start ?? 0, to: input.end ?? Number.MAX_SAFE_INTEGER,
    device: input.device ?? '', domain: (input.domain ?? '').trim().toLowerCase(),
    url: input.url ?? ''
  };
}
function inScope(row, f, revision) {
  // seq is append-only. Pages keep the revision captured before the first
  // scan, including when another device backfills older history during export.
  return row.seq <= revision && matchesFilters(row, f);
}
function matchesFilters(row, f) {
  return row.time >= f.from && row.time < f.to &&
    (!f.device || row.device === f.device) && (!f.domain || row.domain === f.domain) &&
    (!f.url || row.url === f.url);
}
function point({time,id}) { return {time,id}; }
async function read(db, after, limit, f) {
  const rows = await db.readChunk(after,limit,f.from,f.to);
  const first = rows[0];
  if (first && after && (first.time > after.time || (first.time === after.time && first.id <= after.id)))
    throw Error('归档扫描位置没有前进，请重新搜索。');
  return rows;
}
// Repeated keystrokes should not deserialize the entire visit store each time.
// Keep just one contiguous prefix of the current revision in this tab, with
// a conservative byte budget. A date restriction uses its own indexed range.
function cachedReader(db) {
  let revision = -1, rows = [], bytes = 0, complete = false;
  const budget = 32 * 1024 * 1024;
  return async (view, size) => {
    const {f,after,scanned} = view;
    if (revision < view.revision) {
      revision = view.revision;
      rows = []; bytes = 0; complete = false;
    }
    if (revision !== view.revision || f.from !== 0 || f.to !== Number.MAX_SAFE_INTEGER ||
        scanned > rows.length) return read(db,after,size,f);
    if (complete || scanned + size <= rows.length) return rows.slice(scanned,scanned + size);
    const chunk = await read(db,after,size,f);
    if (bytes < budget) {
      for (let i = rows.length - scanned; i < chunk.length; ++i) {
        const r = chunk[i];
        bytes += 480 + 2*(r.title.length + r.url.length + r.domain.length + r.device.length +
          (r.profile?.length || 0) + (r.visitId?.length || 0) + (r.transition?.length || 0));
        if (bytes > budget) break;
        rows.push(r);
      }
      complete = bytes <= budget && chunk.length < size;
    }
    return chunk;
  };
}

async function top(revision, f, readPage) {
  const counts = new Map();
  const view = {f,revision,after:null,scanned:0};
  for (;;) {
    const rows = await readPage(view,2048);
    for (const row of rows) {
      if (!row.domain || row.domain.length > 253 || !inScope(row,f,revision)) continue;
      const site = counts.get(row.domain);
      if (site) site.count++;
      else counts.set(row.domain,{domain:row.domain,count:1,lastVisit:row.time});
    }
    if (rows.length < 2048) break;
    view.after = point(rows.at(-1));
    view.scanned += rows.length;
  }
  const compare = (a,b) => b.count - a.count || b.lastVisit - a.lastVisit ||
    (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0);
  const sites = [];
  for (const site of counts.values()) {
    if (sites.length === 30 && compare(site,sites[29]) >= 0) continue;
    sites.push(site);
    sites.sort(compare);
    if (sites.length > 30) sites.pop();
  }
  return {ok:true,sites};
}

function makeView(key, revision, f, parts) {
  return {
    key, revision, f, token:crypto.randomUUID(), after:null, scanned:0,
    matcher:compile(parts), filtered:!!(parts.length || f.device || f.url || f.domain),
    buckets:parts.some(c=>c.mode === 'fuzzy') ? new Map() : null
  };
}

// Ordered searches can stream directly. Ranked searches must see every
// matching record before the first page. Store only numeric primary keys,
// grouped by score, retaining (time DESC, id ASC) order for ties.
async function scan(readPage, view, limit) {
  const {f,revision,buckets,matcher} = view;
  const rows = [];
  const started = performance.now();
  let scanned = 0;
  while (scanned < scanSize && (!scanned || performance.now() - started < timeout)) {
    const size = !view.filtered ? limit+1 : buckets ? 1024 : Math.min(1024,Math.max(256,limit*2));
    const chunk = await readPage(view,size);
    for (const row of chunk) {
      if (inScope(row,f,revision)) {
        const score = matcher.score(row);
        if (score >= 0) {
          if (buckets) {
            let keys = buckets.get(score);
            if (!keys) buckets.set(score,keys=[]);
            keys.push(row.seq);
          } else {
            if (rows.length === limit) return {rows,more:true};
            rows.push(row);
          }
        }
      }
      view.scanned++;
      scanned++;
      view.after = point(row);
    }
    if (chunk.length < size) return {rows,more:false};
    if (rows.length === limit) return {rows,more:true};
  }
  return {rows,more:true};
}

function finalize(view) {
  const scores = [...view.buckets.keys()].sort((a,b)=>b-a);
  const size = scores.reduce((total,s)=>total+view.buckets.get(s).length,0);
  view.order = view.revision <= 0xffffffff ? new Uint32Array(size) : new Float64Array(size);
  let i = 0;
  for (const s of scores) {
    const keys = view.buckets.get(s);
    view.order.set(keys,i);
    i += keys.length;
  }
  view.buckets = null;
}

// The bookmark snapshot is already in descending date order. Keep matches
// ahead of the history stream without loading or sorting all visits first.
function matchingBookmarks(bookmarks, view) {
  const hits = [];
  for (const row of bookmarks) {
    if (!matchesFilters(row,view.f)) continue;
    const score = view.matcher.score(row);
    if (score >= 0) hits.push({row,score});
  }
  if (view.buckets) hits.sort((a,b)=>b.score-a.score);
  return hits.map(hit=>hit.row);
}

export function createQuery(db, bookmarksFirst = null) {
  let readPage = cachedReader(db), deletionVersion = 0;
  // A tab can have its own scroll cursor and a concurrent CSV cursor. Each
  // points to an immutable ordering after ranking, never a shared read head.
  const recent = new Map();
  const expired = () => Error('搜索结果已过期，请重新搜索。');
  function keep(view) {
    recent.delete(view.token);
    recent.set(view.token,view);
    if (recent.size > 4) recent.delete(recent.keys().next().value);
  }
  async function snapshot() {
    const state = await db.stats();
    // Appends keep old cursors valid. A deletion invalidates cached visit
    // bodies, ranking keys, site counts and any unfinished CSV pagination.
    if ((state.deletionVersion ?? 0) !== deletionVersion) {
      deletionVersion = state.deletionVersion ?? 0;
      recent.clear();
      readPage = cachedReader(db);
    }
    return state;
  }
  async function search(input, revision) {
    const f = filters(input);
    if (input.op === 'top') return top(revision,f,readPage);
    if (input.op !== 'search') throw Error('不支持的查询。');
    const parts = criteria(input), key = JSON.stringify([f,parts]);
    let limit = Math.max(1,Math.min(200,Math.trunc(input.limit ?? 50) || 1));
    let view, offset = 0, bookmarkOffset = 0;
    if (input.cursor) {
      const match = /^(s|p|b):([a-f0-9-]{36}):([0-9]+)$/.exec(input.cursor);
      if (!match) throw expired();
      const [,kind,token,position] = match;
      view = recent.get(token);
      if (!view || view.key !== key) throw expired();
      bookmarkOffset = kind === 'b' ? Number(position) : null;
      if (kind === 'b') {
        if (!view.bookmarks || !bookmarkOffset || bookmarkOffset > view.bookmarks.length) throw expired();
      } else if (kind === 'p') {
        offset = Number(position);
        if (!view.order || offset >= view.order.length || !offset) throw expired();
      } else if (view.order || Number(position) !== view.scanned) throw expired();
    } else {
      view = [...recent.values()].find(v=>v.order && v.key === key && v.revision === revision);
      if (!view) {
        view = makeView(key,revision,f,parts);
        if (bookmarksFirst) view.bookmarks = matchingBookmarks(bookmarksFirst,view);
      }
    }
    // Only the first request and b: continuations include bookmark matches.
    // s: and p: always refer to the original archive cursor and score order.
    const prefix = view.bookmarks && bookmarkOffset !== null
      ? view.bookmarks.slice(bookmarkOffset,bookmarkOffset+limit) : [];
    limit -= prefix.length;
    let rows, cursor = '', partial = false;
    if (!limit) {
      rows = [];
      if (bookmarkOffset+prefix.length < view.bookmarks.length || view.revision) {
        cursor = 'b:' + view.token + ':' + (bookmarkOffset+prefix.length);
      }
    } else if (!view.order) {
      const page = await scan(readPage,view,limit);
      rows = page.rows;
      if (page.more) {
        cursor = 's:' + view.token + ':' + view.scanned;
        partial = rows.length < limit;
      } else if (view.buckets) finalize(view);
    }
    if (limit && view.order) {
      const ids = Array.from(view.order.subarray(offset,offset+limit));
      rows = ids.length ? await db.getRows(ids) : [];
      if (rows.length !== ids.length || rows.some((r,i)=>!r || r.seq !== ids[i])) throw expired();
      offset += ids.length;
      if (offset < view.order.length) cursor = 'p:' + view.token + ':' + offset;
    }
    if (cursor || view.order) keep(view);
    else recent.delete(view.token);
    if (prefix.length) rows = prefix.concat(rows);
    if (input.highlight && parts.length) rows = rows.map(view.matcher.highlighted);
    return {ok:true,rows,cursor,partial};
  }
  // The queue also protects mutable regex indices and DP scratch space.
  let pending = Promise.resolve();
  return input => {
    const result = pending.then(async () => {
      const start = await snapshot();
      const page = await search(input, start.revision);
      // A different tab can delete a visit while this worker is scanning.
      if ((await snapshot()).deletionVersion !== start.deletionVersion) throw expired();
      return page;
    });
    pending = result.then(()=>{},()=>{});
    return result;
  };
}

// Suggestions use the same filters and matcher, in their own worker. Limit
// how much history is scanned per keystroke; the full list stays exhaustive.
export function createSuggestionReader(db = archive) {
  let read = cachedReader(db), deleted = 0;
  return async (input, bookmarks, cancelled) => {
    const f = filters(input), matcher = compile(criteria(input));
    const {scope, tabs = []} = input;
    const rows = [];
    const matches = row => matchesFilters(row,f) && matcher.score(row) >= 0;
    if (input.bookmarkSuggestions !== false && (scope === 'bookmarks' || scope === 'all')) {
      for (const row of bookmarks) {
        if ((!input.folder || row.folder === input.folder) && matches(row)) rows.push(row);
      }
    }
    if (scope === 'tabs' || scope === 'all') {
      for (const row of tabs) if (matches(row)) rows.push(row);
    }
    let truncated = false;
    if (input.historySuggestions !== false && (scope === 'all' || scope === 'history')) {
      const state = await db.stats();
      if (deleted !== state.deletionVersion) {
        read = cachedReader(db);
        deleted = state.deletionVersion;
      }
      const view = {f,revision:state.revision,after:null,scanned:0};
      const deadline = performance.now()+180;
      while (!cancelled()) {
        const chunk = await read(view,1024);
        if (cancelled()) return null;
        for (const row of chunk) if (row.seq <= view.revision && matches(row)) rows.push(row);
        if (chunk.length < 1024) break;
        view.scanned += chunk.length;
        view.after = point(chunk.at(-1));
        if (view.scanned >= 32768 || rows.length >= 6000 || performance.now() > deadline) {
          truncated = true;
          break;
        }
      }
      if ((await db.stats()).deletionVersion !== state.deletionVersion) return null;
    }
    return {rows,truncated,highlight:matcher.highlighted};
  };
}

export const query = createQuery(archive);
