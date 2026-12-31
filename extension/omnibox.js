import * as archive from './archive-db.js';
import {bookmarkRows} from './browser-client.js';
import {createLibraryQuery} from './library.js';

const entities = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;'};
function label(value) {
  return value.replace(/[\p{Cc}\p{Cf}\uFFFE\uFFFF]/gu,' ').replace(/\s+/gu,' ').trim()
    .slice(0,96).toWellFormed().replace(/[&<>"']/g, c => entities[c]);
}

// Do not put the query string, fragment or credentials into the dropdown.
// Chrome returns the chosen content string to onInputEntered. Keep the
// actual destinations private and valid only for the current suggestions.
function choices(rows) {
  const results = [], urls = new Map(), seen = new Set();
  for (const row of rows) {
    let url;
    try { url = new URL(row.url); } catch { continue; }
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || seen.has(url.href)) continue;
    seen.add(url.href);
    const kind = row.kind === 'bookmark' ? '书签' : '历史';
    const content = (results.length + 1) + ' · ' + url.host;
    const title = label(row.title) || label(url.pathname);
    results.push({content,description:'<dim>' + kind + ' · </dim>' + title + ' <url>' + label(url.host) + '</url>'});
    urls.set(content,url.href);
    if (results.length === 5) break;
  }
  return {results,urls};
}

// Stop between query pages when another keystroke arrives. A time budget
// keeps suggestions responsive for large archives; the main page searches
// the entire library. Never run user-supplied regular expressions here.
async function suggestions(api, db, q, obsolete) {
  const [tree, {preferBookmarks}] = await Promise.all([
    api.bookmarks.getTree().catch(()=>[]),
    api.storage.local.get({preferBookmarks:false}).catch(()=>({preferBookmarks:false}))
  ]);
  if (obsolete()) return;
  const until = performance.now() + 500;
  const library = createLibraryQuery({
    stats: () => db.stats(),
    getRows: ids => db.getRows(ids),
    readChunk: (...args) => obsolete() || performance.now() > until ? [] : db.readChunk(...args)
  },bookmarkRows(tree));
  const rows = [];
  let cursor = '', found;
  do {
    const page = await library({op:'search',q,mode:'fuzzy',cursor,limit:50,preferBookmarks});
    if (obsolete()) return;
    rows.push(...page.rows);
    cursor = page.cursor;
    if (page.rows.length) found = choices(rows);
    if (!cursor || rows.length >= 500 || found?.results.length === 5) break;
    await new Promise(resolve=>setTimeout(resolve,0));
  } while (!obsolete());
  return found;
}

async function navigate(api, url, disposition) {
  if (disposition === 'currentTab') await api.tabs.update({url});
  else await api.tabs.create({url, active:disposition !== 'newBackgroundTab'});
}

export function registerOmnibox(api = chrome, db = archive) {
  const box = api.omnibox;
  if (!box) return;
  let generation = 0, debounce, offered = new Map();
  function clear() {
    generation++;
    clearTimeout(debounce);
    offered.clear();
  }
  box.onInputStarted.addListener(() => {
    clear();
    box.setDefaultSuggestion({description:'按 Enter 在本机历史与书签中搜索'});
  });
  box.onInputCancelled.addListener(clear);
  box.onInputChanged.addListener((text, suggest) => {
    clear();
    const q = text.trim();
    if (!q || q.length > 256) return suggest([]);
    const current = generation, obsolete = () => current !== generation;
    debounce = setTimeout(async () => {
      const found = await suggestions(api,db,q,obsolete).catch(()=>null);
      if (obsolete()) return;
      if (found) offered = found.urls;
      suggest(found?.results || []);
    },100);
  });

  // The other end consumes the one-time key immediately. Bound orphaned
  // requests if a tab is closed or a navigation fails before the page loads.
  const pending = new Set();
  function forget(key) {
    if (pending.delete(key)) api.storage.session.remove(key).catch(()=>{});
  }
  async function enter(text, disposition) {
    const destination = offered.get(text);
    clear();
    if (destination) return navigate(api,destination,disposition);
    const q = text.trimStart().slice(0,65536).toWellFormed();
    const page = api.runtime.getURL('history.html');
    if (!q) return navigate(api,page,disposition);
    const token = crypto.randomUUID(), key = 'omnibox:' + token;
    await api.storage.session.set({[key]:q});
    if (pending.size >= 8) forget(pending.values().next().value);
    pending.add(key);
    setTimeout(()=>forget(key),20000);
    try { await navigate(api,page+'#omnibox='+token,disposition); }
    catch (error) { forget(key); throw error; }
  }
  box.onInputEntered.addListener((text,disposition)=>enter(text,disposition).catch(()=>{
    // Opening a local page must never fall back to a network search.
    console.warn('未能从地址栏打开本机搜索结果。');
  }));
}
