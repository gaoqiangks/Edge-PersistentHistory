import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {registerOmnibox} from '../extension/omnibox.js';

// Only in-memory APIs. Test the real matching and bookmark conversion code.
function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  const writes = [], tabs = [], session = new Map(), results = [], events = {};
  const url = 'https://example.test/path?q=private#token';
  const history = [url,url,'https://second.test/a','javascript:alert(1)',
    'https://user:password@unsafe.test/path'].map((url,i)=>({
      seq:i+1,id:String(i+1),time:100-i,url,domain:new URL(url).hostname,title:'财务资料',device:'本机'
    }));
  const tree = [{id:'1',url,title:'财务资料 <a>&"\'\u0002\u202e',dateAdded:210}];
  const db = {
    stats:async()=>({revision:history.length}),
    readChunk:async()=>history,
    getRows:async ids=>ids.map(i=>history[i-1])
  };
  const omnibox = {setDefaultSuggestion:option=>writes.push(option)};
  for (const key of ['Started','Changed','Cancelled','Entered']) {
    omnibox['onInput'+key]={addListener(fn){events[key]=fn;}};
  }
  const api = {
    omnibox,
    runtime:{getURL:file=>'chrome-extension://mock/'+file},
    bookmarks:{getTree:async()=>tree},
    tabs:{
      update:async options=>tabs.push({method:'update',...options}),
      create:async options=>tabs.push({method:'create',...options})
    },
    storage:{local:{get:async defaults=>defaults},session:{
      set:async data=>Object.entries(data).forEach(([key,value])=>session.set(key,value)),
      remove:async key=>session.delete(key)
    }}
  };
  registerOmnibox(api,db);
  const input=async text=>{
    events.Changed(text,list=>results.push(list));
    t.mock.timers.tick(110);
    await flush();
    return results.at(-1);
  };
  return {events,api,db,input,results,tabs,session,url,writes};
}

test('unscoped input supports local bookmark and history suggestions without onInputStarted',async t=>{
  const {input,events,url,tabs,session}=fixture(t);
  const list=await input('   财务');
  assert.equal(list.length,2);
  assert.match(list[0].description,/书签.*&lt;a&gt;&amp;&quot;&apos;/);
  assert.match(list[1].description,/历史.*second\.test/);
  assert.doesNotMatch(JSON.stringify(list),/private|token|password|javascript|\\u0002|\u202e/);
  assert.equal(tabs.length+session.size,0);
  await events.Entered(list[0].content,'newBackgroundTab');
  assert.deepEqual(tabs,[{method:'create',active:false,url}]);
  assert.equal(session.size,0);
});

test('omnibox chooses the older bookmark before deduplicating a shared URL when enabled',async t=>{
  const {input,api,url}=fixture(t);
  api.bookmarks.getTree=async()=>[{id:'1',url,title:'财务资料',dateAdded:1}];
  assert.match((await input('财务'))[0].description,/历史.*example\.test/);
  api.storage.local.get=async defaults=>({...defaults,preferBookmarks:true});
  const list=await input('财务');
  assert.equal(list.length,2);
  assert.match(list[0].description,/书签.*example\.test/);
  assert.match(list[1].description,/历史.*second\.test/);
});

test('plain Enter opens a local search with a short-lived session token, never the query in the URL',async t=>{
  const {events,input,session,tabs,writes}=fixture(t);
  events.Started();
  assert.match(writes[0].description,/历史与书签/);
  const text='财务 A&B #local';
  await input(text);
  await events.Entered(text,'currentTab');
  const match=tabs[0].url.match(/^chrome-extension:\/\/mock\/history\.html#omnibox=([a-f0-9-]{36})$/);
  assert.ok(match);
  assert.equal(tabs[0].method,'update');
  assert.equal(session.get('omnibox:'+match[1]),text);
  t.mock.timers.tick(21000);
  assert.equal(session.size,0);
  await events.Entered('','newForegroundTab');
  assert.deepEqual(tabs[1],{method:'create',active:true,url:'chrome-extension://mock/history.html'});
});

test('cancelled and superseded input cannot post stale suggestions or open stale destinations',async t=>{
  const {api,events,input,results,tabs}=fixture(t);
  const delayed=Promise.withResolvers();
  api.bookmarks.getTree=()=>delayed.promise;
  await input('财');
  api.bookmarks.getTree=async()=>[];
  const current=await input('second');
  delayed.resolve([]);
  await flush();
  assert.equal(results.length,1);
  events.Cancelled();
  await events.Entered(current[0].content,'currentTab');
  assert.match(tabs[0].url,/history\.html#omnibox=/);
  assert.deepEqual(await input('   '),[]);
  assert.deepEqual(await input('x'.repeat(257)),[]);
  events.Changed('财',()=>assert.fail('cancelled request was delivered'));
  events.Cancelled();
  t.mock.timers.tick(110);
  await flush();
});

test('only a selected suggestion navigates to a URL and orphaned session entries are bounded',async t=>{
  const {events,input,session,tabs,url}=fixture(t);
  const list=await input('example');
  await events.Entered(list[0].content,'currentTab');
  assert.deepEqual(tabs.shift(),{method:'update',url});
  await events.Entered(url,'currentTab');
  assert.match(tabs[0].url,/history\.html#omnibox=/);
  assert.equal([...session.values()][0],url);
  for(let i=0;i<12;i++) await events.Entered('搜索 '+i,'newForegroundTab');
  assert.equal(session.size,8);
  assert.equal([...session.values()].at(-1),'搜索 11');
  t.mock.timers.tick(21000);
  assert.equal(session.size,0);
});
