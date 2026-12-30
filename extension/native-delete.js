import * as archive from './archive-db.js';

// The history API has no delete-by-visit-ID operation. A URL-wide deletion
// would also erase unselected visits. Use the smallest archived time bucket
// only after confirming its URL, visit identity and lack of other candidates.
async function removeVisit(api, row, profile, prune = false) {
  if (!profile || row.profile !== profile) return 'archiveOnly';
  const {time} = row;
  if (!Number.isSafeInteger(time) || time <= 0 || time >= Date.now()) return 'ambiguous';
  const range = {startTime:time, endTime:time + 1};
  const urls = await api.history.search({text:'', ...range, maxResults:2});
  if (urls.length > 1) return 'ambiguous';
  const url = prune ? urls[0]?.url : row.url;
  if (!url || (prune && await archive.visitKey(time,url) !== row.id)) return 'ambiguous';
  const matching = visits => visits.filter(v => Math.trunc(v.visitTime) === time);
  const all = await api.history.getVisits({url});
  const visits = matching(all);
  if (!visits.length) return 'archiveOnly';
  if (visits.length !== 1 || !row.visitId || visits[0].visitId !== row.visitId) return 'ambiguous';
  if (urls.length !== 1 || urls[0].url !== url) return 'ambiguous';
  if (prune && !all.some(v => Math.trunc(v.visitTime) > time)) return 'ambiguous';
  await api.history.deleteRange(range);
  if (matching(await api.history.getVisits({url})).length) return 'failed';
  return 'edgeVisits';
}

async function removeBookmark(api, expected) {
  const id = expected.id.slice('bookmark:'.length);
  const [node] = await api.bookmarks.get(id);
  // Never target a folder, an item changed since display, or a policy entry.
  if (!node?.url || node.unmodifiable || node.id !== id || node.url !== expected.url ||
      node.title !== expected.title || node.parentId !== expected.parentId ||
      Math.trunc(node.dateAdded || 0) !== expected.time) return false;
  await api.bookmarks.remove(id);
  return true;
}

// Background cleanup is independent of manual deletion. Only consume committed
// work for the corresponding opt-in, rechecking every visit before removal.
export async function pruneBatch(settings, api = chrome, db = archive) {
  for (const [kind,enabled] of [['merge',settings.syncMergeHistory],
      ['repeat',settings.enabled && settings.syncRepeatHistory && settings.repeatSeconds > 0]]) {
    if (enabled !== true) continue;
    const rows = await db.pendingPrune(kind);
    if (!rows.length) continue;
    const outcomes = await Promise.all(rows.map(row => {
      if (kind === 'repeat' && row.time < settings.repeatSyncSince) return 'archiveOnly';
      return removeVisit(api,row,settings.profile,true).catch(()=>'failed');
    }));
    await db.finishPrune(kind,rows,outcomes);
    return true;
  }
  return false;
}

// Only explicit menu/bulk actions reach this command. Check the persisted
// opt-ins again so stale UI cannot turn a local-only action into a native deletion.
export async function deleteItems(input, settings, api = chrome, db = archive) {
  const {ids, bookmarks} = input;
  if (!Array.isArray(ids) || !Array.isArray(bookmarks) ||
      ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) ||
      bookmarks.some(b => typeof b?.id !== 'string' || !/^bookmark:\d+$/.test(b.id) || !b.url)) {
    throw new Error('记录标识无效，请刷新后重试。');
  }
  if ((bookmarks.length && settings.syncDeleteBookmarks !== true) ||
      (ids.length && input.syncDeleteHistory !== (settings.syncDeleteHistory === true))) {
    throw new Error('同步删除设置已变化，请刷新后重新选择。');
  }
  const result = {deleted:0, edgeVisits:0, archiveOnly:0, bookmarks:0, ambiguous:0, failed:0};
  const unique = [...new Set(ids)];
  if (unique.length && input.syncDeleteHistory) {
    const rows = await db.getRows(unique);
    const remove = [];
    for (const row of rows) {
      if (!row) continue;
      let outcome;
      try { outcome = await removeVisit(api,row,settings.profile); }
      catch { outcome = 'failed'; }
      result[outcome]++;
      if (outcome === 'edgeVisits' || outcome === 'archiveOnly') remove.push(row.id);
    }
    result.deleted = await db.deleteVisits(remove);
  } else if (unique.length) {
    result.deleted = await db.deleteVisits(unique);
  }
  for (const item of new Map(bookmarks.map(b => [b.id,b])).values()) {
    try {
      if (await removeBookmark(api,item)) result.bookmarks++;
      else result.failed++;
    } catch { result.failed++; }
  }
  return result;
}
