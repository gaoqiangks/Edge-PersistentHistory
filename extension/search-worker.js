import * as archive from './archive-db.js';
import {query as historyQuery, createSuggestionReader} from './query.js';
import {createLibraryQuery} from './library.js';
import {rankSuggestions} from './smart-rank.js';

let library;
const candidates = createSuggestionReader();
let recentBookmarks = [], latest;
self.addEventListener('message', async ({data:{id,input,bookmarks}}) => {
  try {
    if (input.op === 'suggest') {
      latest = id;
      if (bookmarks) recentBookmarks = bookmarks;
      const data = await candidates(input,recentBookmarks,()=>id !== latest);
      if (!data || id !== latest) return self.postMessage({id,result:{rows:[]}});
      const matches = rankSuggestions(data.rows,input.q,input);
      const tabs = new Map((input.tabs || []).map(tab=>[tab.url,tab]));
      const rows = matches.map(row=>{
        const tab = tabs.get(row.url);
        if (tab && row.tabId == null) Object.assign(row,{tabId:tab.tabId,windowId:tab.windowId});
        return data.highlight({...row,domain:new URL(row.url).hostname});
      });
      return self.postMessage({id,result:{rows,truncated:data.truncated}});
    }
    if (bookmarks) library = createLibraryQuery(archive, bookmarks);
    const query = input.scope === 'history' || input.op === 'top' ? historyQuery : library;
    self.postMessage({id,result:await query(input)});
  } catch (error) {
    self.postMessage({id,error:error.message || '无法搜索本机归档。'});
  }
});
