// Run with node tests/bookmarks-ui.mjs. Only this disposable, sync-disabled
// profile creates fixture bookmarks. Bookmark access must be read-only by default.
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {setTimeout as pause} from 'node:timers/promises';
import {desktop,openLibraryTab,openSettings,closeSettings} from './desktop.mjs';

const {launch}=desktop('bookmarks');
const ctx=await launch();
const host='127.0.0.1';
const server=createServer((_req,res)=>{
  res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
  res.end('<h1>Fixture only</h1>');
});
await new Promise(done=>server.listen(0,host,done));
const origin='http://'+host+':'+server.address().port;
const shared=origin+'/stars', separate=origin+'/sky';
const first='财务处', second='this is a test', third='夜空摄影图鉴', visit='财务报销平台';
const bookmarks=[first,second,third], all=[...bookmarks,visit];
const errors=[];
try {
  ctx.on('weberror',e=>errors.push(e.error().message));
  const isWorker=w=>w.url().endsWith('/background.js');
  const sw=ctx.serviceWorkers().find(isWorker) || await ctx.waitForEvent('serviceworker',{predicate:isWorker});
  const url=new URL('history.html',sw.url()).href;
  const page=ctx.pages().find(p=>p.url()===url) || await ctx.newPage();
  if(page.url()!==url) await page.goto(url);
  page.setDefaultTimeout(10000);
  await page.waitForSelector('#app:visible');
  await page.waitForFunction(async()=>{
    const s=await chrome.runtime.sendMessage({op:'status'});
    return s.configured && !s.scanning && !s.pending;
  });
  const fixture=await page.evaluate(async({shared,separate,first,second,third,visit})=>{
    const api=chrome.bookmarks;
    const root=await api.create({title:'隔离测试收藏夹'});
    const left=await api.create({parentId:root.id,title:'观测笔记'});
    const right=await api.create({parentId:root.id,title:'摄影课程'});
    const a=await api.create({parentId:left.id,title:first,url:shared});
    const b=await api.create({parentId:right.id,title:second,url:shared});
    const c=await api.create({parentId:right.id,title:third,url:separate});
    const db=await import('./archive-db.js');
    const added=await db.append([{url:shared,title:visit,time:new Date(2001,0,3,12).getTime(),device:'隔离测试'}]);
    return {root:root.id,left:left.id,a:a.id,b:b.id,c:c.id,added};
  },{shared,separate,first,second,third,visit});
  assert.equal(fixture.added,1);
  const native=()=>page.evaluate(async id=>{
    const flatten=node=>[node.id,node.parentId,node.index,node.title,node.url,node.children?.map(flatten)];
    return flatten((await chrome.bookmarks.getSubTree(id))[0]);
  },fixture.root);
  const before=await native();
  await page.reload();
  await page.waitForSelector('#scopes:visible');
  if(await page.isVisible('#dismissIntro')) await page.click('#dismissIntro');
  const scope=name=>page.locator('#scopes button[data-scope="'+name+'"]');
  const pressed=async name=>{
    assert.equal(await page.locator('#scopes button[aria-pressed=true]').count(),1);
    assert.equal(await scope(name).getAttribute('aria-pressed'),'true');
  };
  const results=async titles=>{
    await page.waitForFunction(({origin,titles})=>{
      const shown=[...document.querySelectorAll('#results .entry')]
        .filter(r=>r.querySelector('a.record')?.href.startsWith(origin+'/'))
        .map(r=>r.querySelector('.record-title').textContent);
      return document.querySelector('#loading').hidden && document.querySelector('#searchError').hidden &&
        shown.length===titles.length && titles.every(t=>shown.includes(t));
    },{origin,titles});
  };
  async function choose(name,titles){
    await scope(name).click();
    await pressed(name);
    await results(titles);
  }
  async function search(text,titles){
    await page.fill('#search',text);
    await page.press('#search','Shift+Enter');
    await results(titles);
  }
  const rows=page.locator('#results .entry').filter({has:page.locator('a.record[href^="'+origin+'/"]')});
  const row=title=>rows.filter({has:page.locator('.record-title',{hasText:title})});
  const exportRows=async(button,titles)=>{
    await page.click(button);
    const event=page.waitForEvent('download');
    await page.click('#confirmExport');
    const download=await event;
    const [header,...lines]=readFileSync(await download.path(),'utf8').trimEnd().split(/\r?\n/);
    assert.match(header,/类型/);
    assert.match(header,/书签文件夹/);
    assert.equal(lines.length,titles.length);
    for(const title of titles){
      const line=lines.find(s=>s.includes('"'+title+'"'));
      assert.ok(line?.includes(origin+'/'),title);
      const id=await row(title).getAttribute('data-id');
      assert.ok(line.endsWith(',"'+id+'"'));
      if(title!==visit) assert.match(line,/观测笔记|摄影课程/);
    }
  };
  await pressed('all');
  // Let Chromium produce the IME event sequence. fill() alone never exercises
  // the final composing input followed by compositionend without another input.
  await results(all);
  await page.bringToFront();
  await page.focus('#search');
  const ime = await ctx.newCDPSession(page);
  await ime.send('Input.imeSetComposition',{text:'caiwu',selectionStart:5,selectionEnd:5});
  await pause(620); // longer than the 500 ms debounce
  assert.equal(await page.inputValue('#search'),'caiwu');
  assert.equal(await rows.count(),all.length);
  assert.ok(await page.isDisabled('#refine'));
  await ime.send('Input.insertText',{text:'财务'});
  await ime.detach();
  await results([first,visit]); // no Enter after committing the candidates
  assert.equal(await page.inputValue('#search'),'财务');
  assert.ok(await page.isEnabled('#refine'));
  assert.deepEqual(await rows.locator('.record-title mark').allTextContents(),['财务','财务']);
  await search('财务报销',[visit]);
  await search('',all);

  // A cancelled composition can lose its end event. Both a plain input
  // and losing focus must recover without requiring a page reload.
  for (const action of ['input','blur']) {
    await page.focus('#search');
    await page.evaluate(action=>{
      const input=document.getElementById('search');
      input.dispatchEvent(new CompositionEvent('compositionstart'));
      input.value='财务';
      input.dispatchEvent(new InputEvent('input',{isComposing:true}));
      if (action==='blur') input.blur();
      else input.dispatchEvent(new InputEvent('input',{isComposing:false}));
    },action);
    await results([first,visit]);
    await search('',all);
  }
  console.log('PASS Chinese IME preedit, committed search without Enter, highlights, input and blur recovery');
  await search('tit',[second]); // fuzzy subsequence
  await page.click('[data-mode=exact]');
  await results([]); // the same input cannot skip letters in this mode
  await search('th i te',[second]);
  const marks=await row(second).locator('.record-title mark').allTextContents();
  assert.equal(marks.join(''),'thiite');
  await page.click('#refine');
  const clause=page.locator('#clauses .clause');
  assert.match(await clause.innerText(),/th i te/);
  await page.click('[data-mode=regex]');
  await search('/stars$',[second]);
  await exportRows('#export',[second]);
  await clause.click();
  await results([first,second,visit]);
  console.log('PASS fuzzy tit vs contiguous th i te, filtered CSV and clause removal');
  await page.click('[data-mode=exact]');
  await search(host,all);
  assert.equal(new Set(await rows.evaluateAll(nodes=>nodes.map(n=>n.dataset.id))).size,4);
  assert.equal(await row(visit).getAttribute('data-kind'),'history');
  for(const title of bookmarks){
    assert.equal(await row(title).getAttribute('data-kind'),'bookmark');
    assert.match(await row(title).locator('.bookmark-tag').innerText(),/书签/);
    assert.ok(await row(title).locator('.bookmark-tag svg').isVisible());
  }
  assert.equal(await rows.locator('a.record[href="'+shared+'"]').count(),3);
  await choose('history',[visit]);
  await choose('bookmarks',bookmarks);
  const folder=page.locator('#bookmarkFolder');
  assert.equal(await folder.inputValue(),'');
  const path=(await folder.locator('option').evaluateAll(opts=>opts.map(o=>o.value)))
    .find(p=>p.endsWith('隔离测试收藏夹 / 观测笔记'));
  assert.ok(path);
  assert.ok((await row(first).locator('.bookmark-path').textContent()).includes(path));
  await folder.selectOption(path);
  await results([first]);
  await folder.selectOption('');
  await results(bookmarks);
  await search(first,[first]);
  assert.equal(await row(first).locator('.record-title mark').textContent(),first);
  await search(host,bookmarks);
  await choose('all',all);
  await page.click('[data-period=custom]');
  for(const id of ['#from','#to']) await page.fill(id,'2001-01-03');
  await page.click('#rangeForm [type=submit]');
  await results([visit]);
  await page.click('[data-period=all]');
  await results(all);
  await exportRows('#export',all);
  console.log('PASS default mixed scope, distinct same-URL sources, folder, title, date and CSV');

  for(const title of [visit,first]){
    await row(title).locator('button[aria-expanded]').click();
    await page.waitForSelector('#menu:visible');
    assert.equal(await page.isVisible('#menu [data-action=delete]'),title===visit);
    await page.keyboard.press('Escape');
  }
  await row(first).locator('input').check();
  assert.ok(await page.isDisabled('#deleteSelected'));
  await row(visit).locator('input').check();
  assert.ok(await page.isDisabled('#deleteSelected'));
  await exportRows('#saveSelected',[visit,first]);
  await row(first).locator('input').uncheck();
  assert.ok(await page.isEnabled('#deleteSelected'));
  await page.click('#cancelSelection');
  assert.deepEqual(await native(),before);
  console.log('PASS read-only bookmark actions, mixed selection, native tree unchanged');

  // Act as a user changing only the synthetic subtree outside the archive UI.
  const renamed='更新后的观测手册';
  await page.evaluate(({id,title})=>chrome.bookmarks.update(id,{title}),{id:fixture.a,title:renamed});
  await results([renamed,second,third,visit]);
  await page.evaluate(({c,left})=>chrome.bookmarks.move(c,{parentId:left}),fixture);
  await row(third).locator('.bookmark-path').filter({hasText:'观测笔记'}).waitFor();
  await page.evaluate(id=>chrome.bookmarks.remove(id),fixture.b);
  await results([renamed,third,visit]);
  const after=await native();
  await choose('bookmarks',[renamed,third]);
  await row(third).locator('input').check();
  const opened=ctx.waitForEvent('page',{timeout:10000});
  await page.click('#openSelected');
  const tab=await opened;
  await tab.waitForURL(separate,{timeout:10000});
  assert.equal(await tab.innerText('h1'),'Fixture only');
  await tab.close();
  assert.deepEqual(await native(),after);
  const fresh=await openLibraryTab(ctx,sw);
  await fresh.waitForSelector('.entry[data-kind=bookmark]');
  assert.equal(await fresh.getAttribute('#scopes [aria-pressed=true]','data-scope'),'bookmarks');
  assert.equal(await fresh.inputValue('#search'),'');
  assert.equal(await fresh.locator('.entry input:checked').count(),0);
  assert.ok(await row(third).locator('input').isChecked());
  assert.equal(await fresh.locator('.entry[data-kind=history]').count(),0);
  assert.ok((await fresh.innerText('#results')).includes(renamed));
  assert.deepEqual(await native(),after);
  await fresh.close();
  console.log('PASS explicit library tab restores bookmark scope without copying search or selection');
  // A newer visit sorts ahead of the older bookmark until the user opts in.
  const latest='观测手册 · 最近访问';
  await page.evaluate(async ({url,title})=>{
    const db=await import('./archive-db.js');
    await db.append([{url,title,time:Date.now()+1000,device:'隔离测试'}]);
  },{url:shared,title:latest});
  await scope('all').click();
  await page.click('[data-mode=exact]');
  await search('观测手册',[latest,renamed]);
  assert.deepEqual(await rows.locator('.record-title').allTextContents(),[latest,renamed]);
  let prefs=await openSettings(page,'search');
  assert.equal(await prefs.isChecked('#preferBookmarks'),false);
  await prefs.check('#preferBookmarks');
  await page.waitForSelector('#results section[data-day=bookmark]',{state:'attached'});
  await closeSettings(prefs);
  assert.deepEqual(await rows.locator('.record-title').allTextContents(),[renamed,latest]);
  await page.press('#search','Tab');
  assert.equal(await page.getAttribute('.entry.keyboard-active','data-kind'),'bookmark');
  await page.press('#search','Escape');
  const otherTab=await openLibraryTab(ctx,sw);
  prefs=await openSettings(otherTab,'search');
  assert.ok(await prefs.isChecked('#preferBookmarks'));
  assert.equal(await otherTab.locator('section[data-day=bookmark]').count(),0);
  await prefs.uncheck('#preferBookmarks');
  await closeSettings(prefs);
  await otherTab.close();
  await page.waitForSelector('#results .day-title time');
  prefs=await openSettings(page,'search');
  assert.equal(await prefs.isChecked('#preferBookmarks'),false);
  await closeSettings(prefs);
  assert.deepEqual(await rows.locator('.record-title').allTextContents(),[latest,renamed]);
  assert.equal(await page.inputValue('#search'),'观测手册');
  assert.deepEqual(await native(),after);
  console.log('PASS default order, bookmark priority, Tab selection, cross-tab updates and restoration');
  assert.deepEqual(errors,[]);
  console.log('PASS live native rename, move and removal, offline bookmark open without modifying favorites');
} finally {
  await ctx.close();
  server.close();
  server.closeAllConnections();
}
