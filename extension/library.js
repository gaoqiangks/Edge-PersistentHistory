import {createQuery} from './query.js';

// Match the archive's IndexedDB index exactly, including a bookmark cursor
// between two hexadecimal visit IDs at the same millisecond.
function compare(a, b) {
  return b.time - a.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function bookmarkStart(rows, after, end) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2), row = rows[mid];
    if (row.time >= end || (after && compare(row, after) <= 0)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Ranking uses numeric sequence numbers. Reserve 1..offset for a fixed
// bookmark snapshot, leaving the archive's high-water mark append-only.
function source(archive, bookmarks) {
  const offset = bookmarks.length;
  const shift = row => row && {...row, seq:row.seq + offset};
  return {
    async stats() {
      if (!archive) return {revision:offset};
      const {revision, deletionVersion} = await archive.stats();
      return {revision:revision + offset, deletionVersion};
    },
    async readChunk(after, limit, start, end) {
      if (end <= start) return [];
      const visits = archive ? await archive.readChunk(after,limit,start,end) : [];
      let i = bookmarkStart(bookmarks,after,end), j = 0;
      const rows = [];
      while (rows.length < limit) {
        const bookmark = bookmarks[i], visit = visits[j];
        if (bookmark && bookmark.time >= start && (!visit || compare(bookmark,visit) < 0)) {
          rows.push(bookmark);
          ++i;
        } else if (visit) {
          rows.push(shift(visit));
          ++j;
        } else break;
      }
      return rows;
    },
    async getRows(keys) {
      const ids = keys.filter(key => key > offset).map(key => key - offset);
      const visits = ids.length ? await archive.getRows(ids) : [];
      let j = 0;
      return keys.map(key => key <= offset ? bookmarks[key-1] : shift(visits[j++]));
    }
  };
}

// Build a new query when the bookmark tree changes. Each scope owns its
// cursors and cache, so a continuation can never cross into another scope.
export function createLibraryQuery(archive, bookmarks = []) {
  const numbered = (row,i) => ({...row,seq:i+1});
  const ordered = bookmarks.slice().sort(compare);
  const saved = ordered.map(numbered);
  const history = createQuery(archive);
  const all = createQuery(saved.length ? source(archive,saved) : archive);
  // This query reads visits directly. Its bookmark prefix needs no virtual
  // sequence numbers, and its cursors cannot be reused for the mixed order.
  const prioritized = createQuery(archive,ordered);
  // Keep only the current folder's query. Its sequence numbers are local
  // to the selected path, which is compared literally, never as a pattern.
  let path, only;
  function folderQuery(folder) {
    if (!only || path !== folder) {
      path = folder;
      const rows = folder == null ? saved : saved.filter(row => row.folder === folder).map(numbered);
      only = createQuery(source(null,rows));
    }
    return only;
  }
  return async input => {
    const scope = input.scope ?? 'all';
    if (input.op === 'top' || scope === 'history') return history(input);
    if (scope !== 'all' && scope !== 'bookmarks') throw Error('不支持的搜索范围。');
    if (scope === 'all' && input.preferBookmarks === true && saved.length &&
        (input.q?.trim() || input.clauses?.some(c=>c.q?.trim()))) {
      return prioritized(input);
    }
    const run = scope === 'all' ? all : folderQuery(input.folder || null);
    const page = await run(input);
    if (!saved.length) return page;
    // Keep virtual keys private. Neither the original records nor their
    // public IDs are changed, even when several items share a URL.
    const rows = page.rows.map(({seq,...row}) =>
      seq <= saved.length ? row : {...row,seq:seq-saved.length});
    return {...page,rows};
  };
}
