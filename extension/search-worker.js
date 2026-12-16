import {query} from './query.js';

self.addEventListener('message', async ({data:{id,input}}) => {
  try {
    self.postMessage({id,result:await query(input)});
  } catch (error) {
    self.postMessage({id,error:error.message || '无法搜索本机归档。'});
  }
});
