import * as archive from './archive-db.js';
import {query as historyQuery} from './query.js';
import {createLibraryQuery} from './library.js';

let library;
self.addEventListener('message', async ({data:{id,input,bookmarks}}) => {
  try {
    if (bookmarks) library = createLibraryQuery(archive, bookmarks);
    const query = input.scope === 'history' || input.op === 'top' ? historyQuery : library;
    self.postMessage({id,result:await query(input)});
  } catch (error) {
    self.postMessage({id,error:error.message || '无法搜索本机归档。'});
  }
});
