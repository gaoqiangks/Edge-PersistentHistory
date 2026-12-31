import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {fetchSuggestions,suggestionOrigin} from '../extension/smart-remote.js';

const allow = {permissions:{contains:async()=>true}};
const json = data => new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});

test('permission must be present at request time, even after an asynchronous check',async t=>{
  const fetch = t.mock.method(globalThis,'fetch',async()=>json([]));
  const cancelled = new AbortController();
  for (const contains of [
    async()=>false,
    async()=>{throw new Error('denied');},
    async()=>{cancelled.abort();return true;}
  ]) {
    assert.deepEqual(await fetchSuggestions('out',cancelled.signal,{permissions:{contains}}),[]);
  }
  assert.deepEqual(await fetchSuggestions('out',cancelled.signal,allow),[]);
  assert.equal(fetch.mock.callCount(),0);
});

test('sensitive or unusable input never reaches the suggestion endpoint',async t=>{
  const fetch = t.mock.method(globalThis,'fetch',async()=>json([]));
  for(const text of [null,{},'', '  ', 'a','a'.repeat(129),'example.test','look up 例子。测试',
    'https://a.test/?password=abc','localhost','http://localhost:8080','find 127.0.0.1',
    'me@example.test','me＠example','C:\\files','~/file','test user:pass','用户密码 x',
    'Bearer user-secret','otp 123456','abcdef1234567890abcdef1234567890','account 123 456 789',
    '025-123-456','a\u200eb','a\nb']) {
    assert.deepEqual(await fetchSuggestions(text,undefined,allow),[]);
  }
  assert.equal(fetch.mock.callCount(),0);
});

test('a single fixed HTTPS service receives only the encoded query, with no credentials',async t=>{
  const contains = t.mock.fn(async()=>true);
  const fetch = t.mock.method(globalThis,'fetch',async()=>json(['论文 & C++',
    ['论文 & c++','  论文　检索  ','论文 检索','<svg>','ab\u202ecd',null,{},'test','TEST','四','五','六']]));
  const got = await fetchSuggestions('  论文 & C++  ',undefined,{permissions:{contains}});
  assert.deepEqual(got,['论文 检索','ab cd','test','四','五']);
  assert.equal(suggestionOrigin,'https://duckduckgo.com/*');
  assert.deepEqual(contains.mock.calls[0].arguments,[{origins:[suggestionOrigin]}]);
  assert.equal(fetch.mock.callCount(),1);
  const [url,options] = fetch.mock.calls[0].arguments;
  assert.equal(url,'https://duckduckgo.com/ac/?q='+encodeURIComponent('论文 & C++')+'&type=list');
  assert.equal(options.credentials,'omit');
  assert.equal(options.referrerPolicy,'no-referrer');
  assert.equal(options.redirect,'error');
  assert.equal(options.cache,'no-store');
  assert.ok(options.signal instanceof AbortSignal);
});

test('phrase objects are normalized, truncated at code-point boundaries and deduplicated',async t=>{
  const long = '📚'.repeat(96);
  t.mock.method(globalThis,'fetch',async()=>json([{phrase:'  OUT '},{phrase:'outlook'},
    {phrase:'Outlook'},{phrase:long+'一'},{phrase:long+'二'},{phrase:2},{url:'bad'}]));
  assert.deepEqual(await fetchSuggestions('out',undefined,allow),['outlook',long]);
});

test('invalid, oversized and failed responses never replace local matches',async t=>{
  const fetch = t.mock.method(globalThis,'fetch');
  for (const response of [
    ()=>new Response('invalid JSON'),
    ()=>json({phrase:'wrong shape'}),
    ()=>json(['out',['outlook','x'.repeat(40000)]]),
    ()=>new Response('["out",["outlook"]]',{status:503}),
    ()=>{throw new TypeError('offline');}
  ]) {
    fetch.mock.mockImplementation(response);
    assert.deepEqual(await fetchSuggestions('out',undefined,allow),[]);
  }
});

test('an aborted request cannot publish late suggestions',async t=>{
  const cancellation = new AbortController();
  t.mock.method(globalThis,'fetch',async()=>{
    cancellation.abort();
    return json(['out',['outlook']]);
  });
  assert.deepEqual(await fetchSuggestions('out',cancellation.signal,allow),[]);
});
