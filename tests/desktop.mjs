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

export function desktop(suite, useZip = true, {grantTabs = false} = {}) {
  assert.equal(typeof grantTabs,'boolean');
  if (grantTabs) assert.equal(useZip,true,'The tabs fixture requires a verified store ZIP');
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
  assert.equal(manifest.chrome_url_overrides,undefined);
  assert.equal(manifest.chrome_settings_overrides,undefined);
  assert.deepEqual(manifest.optional_permissions,['tabs']);
  assert.ok(!manifest.permissions.includes('tabs'));
  assert.ok(!manifest.permissions.includes('nativeMessaging'));
  assert.ok(!readFileSync(join(ext,'background.js'),'utf8').includes('connectNative'));
  if (grantTabs) {
    // Model an already granted optional permission in the isolated copy only.
    // Keep the verified package and the default installation tests unchanged.
    manifest.permissions.push('tabs');
    delete manifest.optional_permissions;
    writeFileSync(join(ext,'manifest.json'),JSON.stringify(manifest));
  }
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
