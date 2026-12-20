import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
export async function verifySearch(page,shot,base){
  const search=page.locator('#search');
  const alpha=['/alpha','/alpha'], both=[...alpha,'/beta'];
  const all=[...both,'/paused','/live','/live?query=second','/live'];
  const pressed=()=>page.locator('button[data-mode][aria-pressed=true]').evaluateAll(buttons=>buttons.map(b=>b.dataset.mode));
  async function mode(name){
    await page.click('button[data-mode="'+name+'"]');
    assert.deepEqual(await pressed(),[name]);
    assert.ok((await page.textContent('#searchHint')).trim());
  }
  async function results(paths){
    try {
      await page.waitForFunction(count=>{
        const visible=id=>document.getElementById(id).getClientRects().length>0;
        return !visible('loading') && !visible('searchError') && !visible('more') &&
          visible('empty')===(count===0) && document.querySelectorAll('.entry').length===count;
      },paths.length,{timeout:8000});
    } catch(e) {
      console.error('Unexpected search state',await pressed(),await search.inputValue(),
        'expected',paths,'received',await page.locator('.entry .record-url').allTextContents(),
        await page.textContent('#searchError'),await page.textContent('#emptyMessage'));
      throw e;
    }
    const urls=await page.locator('.entry a.record').evaluateAll(links=>links.map(a=>a.href));
    assert.deepEqual([...urls].sort(),paths.map(p=>base+p).sort(),'Results for '+await search.inputValue());
    return urls;
  }
  async function query(text,paths){
    await search.fill(text);
    // Enter submits immediately instead of leaving the previous result visible during debounce.
    await search.press('Enter');
    return results(paths);
  }
  assert.deepEqual(await pressed(),['fuzzy']);
  const fuzzyHint=await page.textContent('#searchHint');
  // /paused is newer, but the contiguous /a in /alpha is a stronger fzf match.
  const ranked=await query('/a',[...both,'/paused']);
  assert.equal(ranked[0],base+'/alpha');
  assert.ok(await page.locator('#results .by-score').count());
  const marked=field=>page.locator('.entry').first().locator('.record-'+field+' mark').allTextContents().then(parts=>parts.join(''));
  await query('   /ApA',alpha);
  assert.equal(await search.inputValue(),'/ApA');
  assert.equal((await marked('url')).toLowerCase(),'/apa');
  await query('/aplh',[]); // wrong order
  await query('127.0.0.1   /APA  资料',alpha); // URL-only and title-only terms
  await query('/alxha',[]); // no substituted character
  await query('alpha beta',[]); // all terms must match the same visit

  await mode('exact');
  assert.equal(await page.innerText('[data-mode=exact]'),'全词匹配');
  assert.notEqual(await page.textContent('#searchHint'),fuzzyHint);
  await query('/ApA',[]); // matched /alpha as a subsequence above
  await query('   127.0.0.1',all);
  const times=await page.locator('.entry time').evaluateAll(nodes=>nodes.map(n=>Date.parse(n.dateTime)));
  assert.deepEqual(times,[...times].sort((a,b)=>b-a));
  assert.equal(await page.locator('#results .by-score').count(),0);
  assert.equal(await search.inputValue(),'127.0.0.1');
  assert.equal(await marked('url'),'127.0.0.1');
  await query('资料检索 /ALPHA',alpha);
  await query('/alpha',alpha);
  await query('ALp    127.0　资料  ',alpha); // unordered, mixed fields and whitespace
  assert.equal(await marked('title'),'资料alp');
  assert.equal(await marked('url'),'127.0alp');
  await query('alpha beta',[]);
  await query(base+'/ALPHA',alpha);
  await mode('regex');
  await search.fill('[');
  await search.press('Enter');
  await page.waitForSelector('#searchError:visible');
  assert.ok((await page.textContent('#searchError')).trim());
  assert.equal(await search.getAttribute('aria-invalid'),'true');
  assert.ok(await page.locator('#export').isDisabled());
  await query('\\A资料检索 /(?:ALPHA|BETA)\\z',both); // .NET anchors, no delimiter slashes
  assert.ok(await page.locator('#export').isEnabled());
  const preferences=await page.evaluate(()=>JSON.stringify(localStorage));
  assert.notEqual(await page.evaluate(()=>localStorage.getItem('archive-default-search-mode')),'regex');
  assert.ok(!preferences.includes('ALPHA|BETA'));
  await page.reload();
  await page.waitForSelector('#app:visible');
  assert.deepEqual(await pressed(),['fuzzy']);
  assert.equal(await search.inputValue(),'');
  await results(all);
  console.log('PASS fzf subsequences, contiguous terms across fields, highlights, regex recovery and temporary mode reset');

  // The second clause on its own would also match beta. Check both the UI and CSV
  // use the intersection, and that removing the first clause broadens the results.
  await mode('fuzzy');
  await query('资料 /apa',alpha);
  await page.click('#refine');
  const clause=page.locator('#clauses button.clause');
  await clause.waitFor({state:'visible'});
  assert.match(await clause.innerText(),/\/apa/);
  assert.equal(await search.inputValue(),'');
  await mode('regex');
  await query('   /(alpha|beta)$',alpha);
  assert.equal(await search.inputValue(),'/(alpha|beta)$');
  assert.equal(await marked('url'),'/alpha');
  assert.equal((await marked('title')).toLowerCase(),'资料/alpha');
  await search.blur();
  await page.mouse.move(0,0);
  await shot('search');
  await page.setViewportSize({width:390,height:740});
  await results(alpha);
  for(const control of ['#search','#refine','#clauses button.clause','button[data-mode=fuzzy]',
    'button[data-mode=exact]','button[data-mode=regex]']){
    await page.waitForSelector(control+':visible');
    assert.ok(await page.locator(control).evaluate(node=>{
      const r=node.getBoundingClientRect();
      return r.left>=-1 && r.right<=innerWidth+1;
    }),'Narrow layout clips '+control);
  }
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shot('search-mobile');
  await page.setViewportSize({width:1280,height:820});
  const ids=await page.locator('.entry').evaluateAll(rows=>rows.map(row=>row.dataset.id));
  await page.click('#export');
  const event=page.waitForEvent('download',{timeout:10000});
  await page.click('#confirmExport');
  const download=await event;
  const lines=readFileSync(await download.path(),'utf8').trimEnd().split(/\r?\n/).slice(1);
  assert.deepEqual(lines.map(line=>line.match(/,"([a-f0-9]{64})"$/)?.[1]).sort(),ids.sort());
  assert.ok(lines.every(line=>line.includes('"'+base+'/alpha"')));
  await clause.click();
  await results(both);
  assert.equal(await clause.count(),0);
  await query('/alpha$',alpha);
  console.log('PASS refine across modes, matching CSV row IDs, removing a clause, mobile search');
}
