"""Build the store and unpacked variants from the same explicit file allowlist."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import json, hashlib, re
base=Path(__file__).resolve().parent.parent
src=base/'extension'
out=base/'商店发布'/'01-扩展包'
out.mkdir(parents=True,exist_ok=True)
cfg=json.loads((base/'store-tools'/'listing.json').read_text(encoding='utf-8'))
version=cfg['version']
package=out/f'EdgeHistoryArchive-{version}.zip'
def data(obj):
    return (json.dumps(obj,ensure_ascii=False,indent=2)+'\n').encode()
parts={}
for file in ['history.css','background.js','queue.js','records.js','history.html','history.js',
             'settings.html','settings.css','settings.js','settings-nav.js','ui.js',
             'theme.js','toolbar.js','appearance.js','appearance.css','offscreen.html','offscreen.js',
             'archive-db.js','browser-client.js','folder-sync.js','library.js','query.js','search-worker.js',
             'newtab-entry.js','web-search.js','address.js','omnibox.js','result-shortcuts.js','native-delete.js',
             'smart-bar.js','smart-bar.css','smart-settings.js','smart-rank.js','smart-tabs.js','smart-remote.js']:
    parts[file]=(src/file).read_text(encoding='utf-8').encode()
# Both entry points share one UI. Generate the native new tab for the source
# directory as well as both packages without copying any user profile data.
marker=b'<meta charset="utf-8">'
assert parts['history.html'].count(marker)==1
parts['newtab.html']=parts['history.html'].replace(marker,marker+b'\n  <script src="newtab-entry.js"></script>')
native=src/'newtab.html'
if not native.exists() or native.read_bytes()!=parts['newtab.html']:
    native.write_bytes(parts['newtab.html'])
for size in [16,24,32,48,128]:
    name=f'icons/icon{size}.png'
    parts[name]=(src/name).read_bytes()
manifest=json.loads((src/'manifest.json').read_text(encoding='utf-8'))
for size in (16,20,24,32,40,48,64,128):
    assert manifest['action']['default_icon'][str(size)]==f'icons/toolbar/black-{size}.png'
    for color in ('black','white'):
        for prefix in ('','book-','hourglass-','classic-'):
            name=f'icons/toolbar/{prefix}{color}-{size}.png'
            parts[name]=(src/name).read_bytes()
assert manifest['version']==version and manifest['name']==cfg['name']
assert manifest['chrome_url_overrides']=={'newtab':'newtab.html'}
assert manifest['options_page']=='settings.html'
assert manifest['omnibox']=={'keyword':'h'}
assert 'chrome_settings_overrides' not in manifest
assert manifest['optional_permissions']==list(cfg['optional_permissions'])==['tabs']
assert manifest['optional_host_permissions']==list(cfg['optional_host_permissions'])==['https://duckduckgo.com/*']
assert re.findall(r'connect-src ([^;]+)',manifest['content_security_policy']['extension_pages'])==['https://duckduckgo.com/ac/']
assert 'tabs' not in manifest['permissions']
assert manifest['description']==cfg['short']
assert manifest['manifest_version']==3 and set(manifest['permissions'])==set(cfg['permissions'])
assert not any(k in manifest for k in ('content_scripts','host_permissions','update_url'))
manifest.pop('key',None)
manifest.update(default_locale="zh_CN",name="__MSG_extensionName__",description="__MSG_extensionDescription__")
parts['manifest.json']=data(manifest)
parts['_locales/zh_CN/messages.json']=data({'extensionName':{'message':cfg['name']},'extensionDescription':{'message':cfg['short']}})
assert len(cfg['short'])<=132 and len(cfg['terms'])<=7 and max(map(len,cfg['terms']))<=30
assert sum(len(w.split()) for w in cfg['terms'])<=21
for file,b in parts.items():
    if file.endswith('.png'): continue
    if file=='settings.html':
        # The two About links are opened explicitly, never loaded by the UI.
        for link in (b'https://gaoqiangks.github.io/edge-history-archive/privacy.html',
                     b'https://github.com/gaoqiangks/Edge-PersistentHistory'):
            anchor=b'<a href="'+link+b'" target="_blank" rel="noopener noreferrer">'
            assert b.count(anchor)==1
            b=b.replace(anchor,b'<a>')
    if file in ('manifest.json','smart-remote.js'):
        for url in (b'https://duckduckgo.com/*',b'https://duckduckgo.com/ac/'):
            assert b.count(url)==1
            b=b.replace(url,b'')
    if file=='smart-remote.js':
        request=b"fetch(endpoint + '?q=' + encodeURIComponent(query) + '&type=list', {"
        assert b.count(request)==1
        assert b.index(b'permissions.contains({origins:[suggestionOrigin]})') < b.index(request)
        assert all(opt in b for opt in (b"credentials:'omit'",b"referrerPolicy:'no-referrer'",b"redirect:'error'"))
        b=b.replace(request,b'')
    if file=='address.js':
        # The parser recognizes local hostnames typed by the user. Do not
        # exempt bundled URLs, clients, or the other runtime modules.
        b=b.replace(b'/^localhost',b'/^localname')
    if file=='web-search.js':
        # Allow only these four packaged navigation templates. No executable
        # code, autocomplete, icons, or other resources come from the web.
        for template in (b'https://www.bing.com/search?q=%s', b'https://www.google.com/search?q=%s',
                         b'https://www.baidu.com/s?wd=%s', b'https://duckduckgo.com/?q=%s'):
            literal=b"'"+template+b"'"
            assert b.count(literal)==1
            b=b.replace(literal,b"''")
    if file=='native-delete.js':
        for call in (b'api.history.deleteRange(range)', b'api.bookmarks.remove(id)'):
            assert b.count(call)==1
            b=b.replace(call,b'')
    assert not re.search(rb'bookmarks\.(remove|create|move|update)|\bWebSocket\s*\(|\bsendBeacon\s*\(',b)
    assert not re.search(rb'(?i)users[\\/]|(?:^|[\s"\x27])[a-z]:[\\/]|localhost|127\.0\.0\.1|\.jsonl["\x27]\s*:|fcldlcdnockfdfciplnoiogfpebgemic|https?://(?!www\.w3\.org/|\x27 \+ domain)|\bfetch\s*\(|XMLHttpRequest|history\.(delete|addUrl)|nativeMessaging|connectNative|\.exe\b',b),file
    if b'chrome.bookmarks' in b:
        assert file=='browser-client.js'
        assert not re.search(rb'chrome\.bookmarks(?!\)|\.(?:getTree\(|on\w+\??\.addListener\())',b)
with ZipFile(package,'w') as z:
    for file in sorted(parts):
        info=ZipInfo(file,(2026,12,16,0,0,0))
        info.compress_type=ZIP_DEFLATED
        info.external_attr=0o100644<<16
        z.writestr(info,parts[file])
with ZipFile(package) as z:
    assert z.testzip() is None and set(z.namelist())==set(parts)
    assert all(z.read(k)==v for k,v in parts.items())
digest=hashlib.sha256(package.read_bytes()).hexdigest()
(package.with_suffix('.zip.sha256')).write_text(digest+'  '+package.name+'\n',encoding='utf-8')
print(package.name,len(parts),'files',package.stat().st_size,'bytes SHA256',digest)

# Only the unpacked build carries our stable developer public key. The store
# assigns its own ID and the two variants have separate databases.
offline=base/'release'/f'Edge历史与书签-{version}.zip'
offline.parent.mkdir(exist_ok=True)
local_parts={k:v for k,v in parts.items() if not k.startswith('_locales/')}
local_parts['manifest.json']=(src/'manifest.json').read_bytes()
with ZipFile(offline,'w') as z:
    for file in sorted(local_parts):
        info=ZipInfo(file,(2026,12,16,0,0,0))
        info.compress_type=ZIP_DEFLATED
        info.external_attr=0o100644<<16
        z.writestr(info,local_parts[file])
with ZipFile(offline) as z:
    assert z.testzip() is None and set(z.namelist())==set(local_parts)
    assert all(z.read(k)==v for k,v in local_parts.items())
    assert 'key' in json.loads(z.read('manifest.json'))
local_hash=hashlib.sha256(offline.read_bytes()).hexdigest()
offline.with_suffix('.zip.sha256').write_text(local_hash+'  '+offline.name+'\n',encoding='utf-8')
print(offline.name,len(local_parts),'files',offline.stat().st_size,'bytes SHA256',local_hash)
