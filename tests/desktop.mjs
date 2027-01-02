// Each suite reuses its own temporary profile when it tests a browser restart.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const root = fileURLToPath(new URL('../',import.meta.url));
const {version} = JSON.parse(readFileSync(join(root,'store-tools','listing.json'),'utf8'));

export function desktop(suite, useZip = true) {
  const base = resolve(process.env.EDGE_TEST_WORKDIR || join(root,'build'));
  mkdirSync(base,{recursive:true});
  const work = mkdtempSync(join(base,'isolated-'+suite+'-'));
  // Chromium puts its Unix socket in TMPDIR. A nested checkout can exceed
  // the socket path limit, so use the OS temporary directory on Unix.
  if (process.platform === 'win32') process.env.TEMP = process.env.TMP = work;
  const profile = join(work,'profile'), ext = join(work,'extension');
  if (useZip) {
    const zip = join(root,'商店发布','01-扩展包','EdgeHistoryArchive-'+version+'.zip');
    const digest = createHash('sha256').update(readFileSync(zip)).digest('hex');
    assert.equal(digest,readFileSync(zip+'.sha256','utf8').trim().split(/\s/)[0]);
    const python = process.platform === 'win32' ? 'python' : 'python3';
    execFileSync(python,['-X','utf8','-m','zipfile','-e',zip,ext]);
    console.log('Verified Edge ZIP',version,digest);
  } else {
    cpSync(join(root,'extension'),ext,{recursive:true});
  }
  const manifest = JSON.parse(readFileSync(join(ext,'manifest.json'),'utf8'));
  assert.equal(manifest.version,version);
  assert.deepEqual(manifest.chrome_url_overrides,{newtab:'newtab.html'});
  assert.equal(manifest.chrome_settings_overrides,undefined);
  assert.deepEqual(manifest.optional_permissions,['tabs']);
  assert.deepEqual(manifest.optional_host_permissions,['https://duckduckgo.com/*']);
  assert.ok(manifest.permissions.includes('favicon'));
  assert.equal(manifest.host_permissions,undefined);
  assert.ok(manifest.permissions.includes('search'));
  assert.ok(!manifest.permissions.includes('tabs'));
  assert.ok(!manifest.permissions.includes('nativeMessaging'));
  assert.ok(!readFileSync(join(ext,'background.js'),'utf8').includes('connectNative'));
  mkdirSync(join(profile,'Default'),{recursive:true});
  writeFileSync(join(profile,'First Run'),'');
  writeFileSync(join(profile,'Default','Preferences'),JSON.stringify({
    first_run_tabs:[],sync:{suppress_start:true},
    distribution:{skip_first_run_ui:true,import_history:false,import_bookmarks:false},
    import:{history:false,bookmarks:false},browser:{has_seen_welcome_page:true}
  }));
  const launch = async (seed=false) => {
    const context = await chromium.launchPersistentContext(profile,{
      channel:'msedge',executablePath:process.env.EDGE_EXECUTABLE || undefined,
      headless:true,locale:'zh-CN',ignoreDefaultArgs:['--disable-extensions'],
      args:[...(seed ? ['--disable-extensions'] : ['--disable-extensions-except='+ext,'--load-extension='+ext]),
        ...(['websearch','native-delete'].includes(suite) ? ['--host-resolver-rules=MAP * ~NOTFOUND'] : []),
        '--no-first-run','--disable-sync','--disable-default-apps','--disable-background-networking',
        '--no-default-browser-check','--disable-gpu','--disable-component-update'],
      env:{...process.env,OneDrive:'',OneDriveConsumer:'',OneDriveCommercial:'',
        EHA_DATA:join(work,'data'),EHA_ROOT:join(work,'archive')}
    });
    console.log('Edge',context.browser()?.version(),process.platform,process.arch);
    return context;
  };
  return {work,launch};
}

// Open the library explicitly, independently of Edge's new-tab destination.
export async function openLibraryTab(ctx, sw) {
  const before=ctx.pages().length;
  const [page]=await Promise.all([
    ctx.waitForEvent('page',{timeout:12000}),
    sw.evaluate(async()=>{
      await chrome.tabs.create({url:chrome.runtime.getURL('history.html'),active:true});
    })
  ]);
  await page.waitForSelector('#app:visible',{timeout:12000});
  assert.equal(page.url(),new URL('history.html',sw.url()).href);
  assert.equal(await page.title(),'Edge历史与书签');
  assert.equal(ctx.pages().length,before+1);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'search');
  const state=await page.evaluate(()=>chrome.runtime.sendMessage({op:'status'}));
  assert.ok(state.ok && state.connected);
  return page;
}

// Open the real extension settings from the library. Reusing an existing tab
// must not disturb the original library page.
export async function openSettings(page,section='general',trigger='#settings') {
  const ctx=page.context(), source=page.url(), target=new URL('settings.html',source).href;
  const matches=p=>p.url().split('#')[0]===target;
  const existing=ctx.pages().find(matches);
  const [settings]=await Promise.all([
    existing || ctx.waitForEvent('page',{timeout:12000}),
    page.click(trigger)
  ]);
  settings.setDefaultTimeout(12000);
  await settings.waitForURL(url=>url.href.split('#')[0]===target,{waitUntil:'commit'});
  await settings.waitForSelector('body[data-ready=true]');
  assert.equal(ctx.pages().filter(matches).length,1);
  assert.equal(page.url(),source);
  if (trigger==='#smartSettingsLink') {
    await settings.waitForSelector('[data-panel="smart"]:visible');
  } else {
    await selectSection(settings,section);
  }
  return settings;
}

export async function selectSection(settings,section) {
  const panel=settings.locator('[data-panel="'+section+'"]');
  if (!await panel.isVisible()) await settings.click('[data-section="'+section+'"]');
  await panel.waitFor({state:'visible'});
}

export async function closeSettings(settings,save=false) {
  await Promise.all([
    settings.waitForEvent('close',{timeout:12000}),
    settings.click(save ? '#save' : '#preferences footer [data-close]')
  ]);
}
