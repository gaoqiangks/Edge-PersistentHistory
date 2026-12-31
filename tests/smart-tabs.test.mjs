import {test} from 'node:test';
import assert from 'node:assert/strict';
import {listOpenTabs,switchToTab,faviconUrl} from '../extension/smart-tabs.js';

const url = 'https://docs.example.test/notes?query=private#section';
const tab = {id:17,windowId:9,url,title:'文档',lastAccessed:1655000500.9,incognito:false};
const item = {kind:'tab',tabId:17,windowId:9,url};
function fixture() {
  const calls = [];
  const api = {
    permissions:{contains:async request=>{calls.push(['check',request]);return true;}},
    tabs:{
      query:async filter=>{calls.push(['query',filter]);return [tab];},
      get:async id=>{calls.push(['get',id]);return tab;},
      update:async (id,options)=>{calls.push(['activate',id,options]);return {...tab,...options};}
    },
    windows:{update:async (id,options)=>{calls.push(['focus',id,options]);}},
    runtime:{getURL:path=>new URL(path,'chrome-extension://fixture/').href}
  };
  return {api,calls};
}

test('disabled or revoked tabs permission never reads or activates a tab',async()=>{
  const {api,calls}=fixture();
  api.permissions.contains=async()=>false;
  assert.deepEqual(await listOpenTabs(api),[]);
  assert.equal(await switchToTab(item,api),false);
  api.permissions.contains=async()=>{throw Error('unavailable')};
  assert.deepEqual(await listOpenTabs(api),[]);
  assert.equal(await switchToTab(item,api),false);
  assert.deepEqual(calls,[]);
});

test('only normal, non-private, committed web tabs reach the suggestion list',async()=>{
  const {api,calls}=fixture();
  const query=api.tabs.query;
  api.tabs.query=async filter=>[
    ...await query(filter), {...tab,id:18,windowId:10,url:'http://EXAMPLE.test',title:'',lastAccessed:undefined},
    {...tab,incognito:true}, {...tab,pendingUrl:'https://other.test/'}, {...tab,id:-1}, {...tab,windowId:-1},
    ...['chrome-extension://fixture/history.html','edge://newtab','file:///private','about:blank',
        'data:text/plain,hello','javascript:alert(1)','https://name:password@example.test/',undefined]
      .map(url=>({...tab,url}))
  ];
  assert.deepEqual(await listOpenTabs(api),[
    {...item,title:'文档',domain:'docs.example.test',time:1655000500},
    {kind:'tab',tabId:18,windowId:10,title:'example.test',url:'http://example.test/',domain:'example.test',time:0}
  ]);
  assert.deepEqual(calls,[['check',{permissions:['tabs']}],['query',{windowType:'normal'}]]);
});

test('switching rechecks the exact URL and IDs, activates only, and focuses the owning window',async()=>{
  const {api,calls}=fixture();
  assert.equal(await switchToTab({...item,kind:'bookmark'},api),true);
  assert.deepEqual(calls,[
    ['check',{permissions:['tabs']}],['get',17],['activate',17,{active:true}],['focus',9,{focused:true}]
  ]);
  calls.length=0;
  for (const change of [{id:18},{windowId:10},{incognito:true},{url:url+'2'},
        {url:url.split('?')[0]},{pendingUrl:'https://example.test/'}]) {
    api.tabs.get=async()=>({...tab,...change});
    assert.equal(await switchToTab(item,api),false);
  }
  api.tabs.get=async()=>{throw Error('closed')};
  assert.equal(await switchToTab(item,api),false);
  assert.ok(calls.every(([action])=>action==='check'));
});

test('favicon source stays local, strips path and tokens, and rejects invalid inputs',()=>{
  const {api}=fixture();
  const icon=new URL(faviconUrl('https://EXAMPLE.test:8443/notes?query=private#section',api));
  assert.equal(icon.protocol,'chrome-extension:');
  assert.equal(icon.host,'fixture');
  assert.equal(icon.pathname,'/_favicon/');
  assert.equal(icon.searchParams.get('pageUrl'),'https://example.test:8443/');
  assert.equal(icon.searchParams.get('size'),'32');
  assert.doesNotMatch(icon.href,/notes|private|section/);
  for (const invalid of [null,'','not a url','https:///bad','https://u:p@site.test/',
      'https://@site.test','edge://history','javascript:alert(1)','https://site.test:99999/']) {
    assert.equal(faviconUrl(invalid,api),'');
  }
  api.runtime.getURL=()=> 'https://remote.example.test/';
  assert.equal(faviconUrl(url,api),'');
  assert.equal(faviconUrl(url,{}),'');
});
