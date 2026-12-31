import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rankSuggestions,inlineCompletion} from '../extension/smart-rank.js';

const now = 1800000000000;
const day = 86400000;
const visit = (url, title = '页面', age = 0) => ({url,title,time:now-age*day});
const bookmark = (url,title) => ({...visit(url,title,55),kind:'bookmark',folder:'资料'});
const tab = (url,id=3,age=0) => ({...visit(url,'已打开',age),kind:'tab',tabId:id,windowId:4});
const rank = (rows,text='',options={}) => rankSuggestions(rows,text,{now,...options});

test('ranking combines URL, title, path, recency and frequency before the limit',()=>{
  const root = visit('https://outlook.com/','主页',30);
  const title = visit('https://second.example.test/','Outlook 邮箱');
  const path = visit('https://third.example.test/outlook/');
  const fallback = visit('https://fourth.example.test/','Only Under Test');
  assert.deepEqual(rank([fallback,path,title,root],'OUT').map(r=>r.url),
    [root,title,path,fallback].map(r=>r.url));
  const old = visit('https://a.example.test/','同一标题',12);
  const recent = visit('https://b.example.test/','同一标题',1);
  assert.equal(rank([old,recent],'标题')[0].url,recent.url);
  const many = [recent,old,visit(old.url,old.title,7),visit(old.url,old.title,6)];
  const [result] = rank(many,'标题',{limit:1});
  assert.equal(result.url,old.url);
  assert.equal(result.frequency,3);
  assert.equal(result.time,now-6*day);
  assert.deepEqual(rank(many,'标题',{limit:0}),[]);
  assert.equal(rank(Array.from({length:21},(_,i)=>visit('https://domain.test/'+i))).length,10);
});

test('full canonical URLs merge across sources while query, fragment and path remain distinct',()=>{
  const base='https://example.test/report?view=full#top';
  const rows = [
    visit('https://EXAMPLE.test:443/folder/../report?view=full#top'),
    visit(base,'旧记录',1),
    visit(base.replace('full','short')),
    visit(base.replace('#top','#bottom')),
    visit(base.replace('report','Report')),
    bookmark(base,'收藏标题'),
    tab(base,7,3),tab(base,9,1)
  ].map(Object.freeze);
  const all = rank(rows,'example');
  assert.equal(all.length,4);
  assert.equal(all[0].kind,'tab');
  assert.equal(all[0].frequency,2);
  assert.equal(all[0].tabId,9);
  const [first] = rank(rows,'example',{preferBookmarks:true});
  assert.equal(first.kind,'bookmark');
  assert.equal(first.url,base);
  assert.equal(first.title,'收藏标题');
  assert.equal(first.folder,'资料');
  assert.equal(first.tabId,9);
  assert.equal(first.windowId,4);
  assert.equal(rank(rows,'example',{scope:'history'}).length,4);
  for(const [scope,kind] of [['bookmarks','bookmark'],['tabs','tab']]){
    const filtered=rank(rows,'example',{scope,preferBookmarks:true});
    assert.equal(filtered.length,1);
    assert.equal(filtered[0].kind,kind);
    assert.equal(filtered[0].url,base);
  }
});

test('bookmark priority outranks even an exact history match, without discarding tab targets',()=>{
  const primary=visit('https://out.test/','Out');
  const open=tab('https://outbound.test/out.test');
  const saved=bookmark('https://elsewhere.test/','Out.test 邮箱');
  const rows=[primary,open,saved];
  assert.equal(rank(rows,'out.test')[0].url,primary.url);
  assert.equal(rank(rows,'out.test',{preferBookmarks:true,limit:1})[0].url,saved.url);
  assert.equal(rank(rows,'out',{scope:'tabs'})[0].url,open.url);
  assert.equal(rank(rows,'out',{scope:'history'})[0].url,primary.url);
  assert.equal(rank([visit(open.url),primary,open],'outb')[0].kind,'tab');
});

test('unsafe, credential-bearing or malformed destinations are never candidates',()=>{
  const invalid=[undefined,'', 'example.org', 'file:///etc/a','javascript:alert(1)','edge://settings',
    'data:text/plain,a','https://name:secret@outlook.com','https://@outlook.com','https://bad..test',
    'http://127.1','https://outlook.com\\hidden','https://outlook.com\n'];
  assert.deepEqual(rank(invalid.map(url=>visit(url)).concat(tab('https://example.org',-1)),'out'),[]);
  assert.equal(inlineCompletion('out',invalid.map(url=>({url}))), '');
});

test('inline completion keeps the typed prefix and never includes a path, port, query or fragment',()=>{
  const candidates=rank([visit('https://outlook.com/mail/0?secret=abc#private')],'out');
  assert.equal(inlineCompletion('out',candidates),'outlook.com');
  assert.equal(inlineCompletion('OuT',candidates),'OuTlook.com');
  assert.equal(inlineCompletion('HTTPS://Out',candidates),'HTTPS://Outlook.com');
  const withWww=[{url:'https://www.outlook.com/mail/'}];
  assert.equal(inlineCompletion('www.Out',withWww),'www.Outlook.com');
  assert.equal(inlineCompletion('out',withWww),'');
  assert.equal(inlineCompletion('http://out',candidates),'');
  assert.equal(inlineCompletion('out',[{url:'https://outlook.com:8443/mail/'}]),'');
  assert.equal(inlineCompletion('outlook.com',[{url:'https://outlook.com.bad.test'}]),'');
  for(const s of ['','oull','look','outlook.com','outlook.com/','outlook.com?','out. test','https://','^out','out*','out mail']){
    assert.equal(inlineCompletion(s,candidates),'',s);
  }
});
