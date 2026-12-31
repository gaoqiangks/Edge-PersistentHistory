import {addressForInput} from './address.js';

// The query worker has already checked the search mode and all active filters.
// Treat even imported URLs as untrusted. Never rely on a supplied domain.
function destination(value) {
  if (typeof value !== 'string' || value.length > 65536 ||
      !/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  const href = addressForInput(value);
  return href ? new URL(href) : null;
}

function relevance(url, title, term) {
  if (!term) return 0;
  const host = url.host, simple = host.replace(/^www\./,'');
  const path = url.pathname.toLowerCase();
  const root = path === '/' && !url.search && !url.hash;
  if (host === term || simple === term) return root ? 170 : 145;
  if (host.startsWith(term) || simple.startsWith(term)) return root ? 135 : 115;
  if ((host + path).startsWith(term) || (simple + path).startsWith(term)) return 110;
  const name = title.toLowerCase();
  if (name === term) return 100;
  if (name.startsWith(term)) return 86;
  if (path.slice(1).startsWith(term) || path.startsWith(term)) return 70;
  if (host.includes(term) || name.includes(term) || path.includes(term)) return 45;
  return 0; // Preserve fuzzy matches and regular expressions.
}

// Collect all sources before limiting. A tab and a bookmark for the same URL
// remain one suggestion, retaining the tab target and the bookmark's label.
export function rankSuggestions(rows, text, {scope='all',preferBookmarks=false,limit=10,now=Date.now()}={}) {
  const term = text.trim().toLowerCase().replace(/^https?:\/\//,'');
  const groups = new Map();
  for (const row of rows) {
    const url = destination(row?.url);
    if (!url) continue;
    const kind = row.kind || 'history';
    if (!['history','bookmark','tab'].includes(kind)) continue;
    if (kind === 'tab' && (!Number.isInteger(row.tabId) || row.tabId < 0)) continue;
    const group = groups.get(url.href) || {url,frequency:0};
    const time = Number.isFinite(row.time) && row.time > 0 ? row.time : 0;
    if (kind === 'history') group.frequency++;
    if (!group[kind] || time > group[kind].time) {
      group[kind] = {row,time};
    }
    groups.set(url.href,group);
  }
  const results = [];
  for (const {url,frequency,history,bookmark,tab} of groups.values()) {
    let kind = scope === 'tabs' ? 'tab' : scope === 'bookmarks' ? 'bookmark' : scope;
    if (scope === 'all') {
      if (preferBookmarks && bookmark) kind = 'bookmark';
      else if (tab) kind = 'tab';
      else kind = bookmark && (!history || bookmark.time >= history.time) ? 'bookmark' : 'history';
    }
    const selected = {history,bookmark,tab}[kind];
    if (!selected?.row) continue;
    const time = scope === 'all' ? Math.max(history?.time || 0, bookmark?.time || 0, tab?.time || 0) : selected.time;
    const title = typeof selected.row.title === 'string' && selected.row.title.trim() ? selected.row.title : url.hostname;
    const item = {url:url.href,title,kind,time,frequency};
    if (bookmark) item.folder = bookmark.row.folder || '';
    if (tab) {
      item.tabId = tab.row.tabId;
      item.windowId = tab.row.windowId;
    }
    // Diminishing returns keep an often-visited weak match from displacing
    // a literal host prefix. Recency decays by half over the first week.
    const recent = 14 / (1 + Math.max(0,now-time) / 604800000);
    const frequent = Math.min(32,10 * Math.log2(Math.max(1,frequency)));
    const score = relevance(url,title,term) + recent + frequent + (tab ? 15 : 0);
    results.push({item,score,priority:scope === 'all' && preferBookmarks && !!bookmark});
  }
  results.sort((a,b)=>Number(b.priority)-Number(a.priority) || b.score-a.score || b.item.time-a.item.time);
  return results.slice(0,Math.max(0,Math.trunc(limit))).map(result=>result.item);
}

// Complete only a real hostname prefix. Never invent an apex by stripping
// www, copy a path or query, or extend a complete domain to another site.
export function inlineCompletion(text, rankedRows) {
  const scheme = /^https?:\/\//i.exec(text)?.[0] || '';
  const prefix = text.slice(scheme.length).toLowerCase();
  if (!/^[a-z\d][a-z\d.-]*$/.test(prefix) || prefix.includes('..')) return '';
  if (/\.[a-z]{2,}$/.test(prefix.replace(/^www\./,''))) return '';
  let completion = '';
  for (const row of rankedRows) {
    const url = destination(row?.url);
    if (!url || url.port || (scheme && !scheme.toLowerCase().startsWith(url.protocol))) continue;
    const host = url.hostname;
    if (!host.startsWith(prefix)) continue;
    if (host === prefix) return '';
    if (!completion && host.includes('.') && !/(^|\.)xn--|^\d+\./.test(host)) {
      completion = text + host.slice(prefix.length);
    }
  }
  return completion;
}
