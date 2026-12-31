// Only work with committed, credential-free web pages. A tab may change or
// close between displaying a suggestion and the user choosing it.
function webPage(value) {
  if (typeof value !== 'string' || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  try {
    const page = new URL(value);
    return page.hostname && !page.username && !page.password ? page : null;
  } catch { return null; }
}

function validId(id) {
  return Number.isSafeInteger(id) && id >= 0;
}

function tabPage(tab) {
  if (tab?.incognito || !validId(tab?.id) || !validId(tab.windowId)) return null;
  const page = webPage(tab.url);
  if (tab.pendingUrl && webPage(tab.pendingUrl)?.href !== page?.href) return null;
  return page;
}

export async function listOpenTabs(api = globalThis.chrome) {
  try {
    if (!await api.permissions.contains({permissions:['tabs']})) return [];
    const tabs = await api.tabs.query({windowType:'normal'});
    const rows = [];
    for (const tab of tabs) {
      const page = tabPage(tab);
      if (!page) continue;
      rows.push({
        kind:'tab', title:tab.title || page.hostname, url:page.href, domain:page.hostname,
        tabId:tab.id, windowId:tab.windowId,
        time:Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 ? Math.trunc(tab.lastAccessed) : 0
      });
    }
    return rows;
  } catch { return []; }
}

export async function switchToTab(item, api = globalThis.chrome) {
  const page = webPage(item?.url);
  if (!page || !validId(item.tabId) || !validId(item.windowId)) return false;
  const matches = tab => tab?.id === item.tabId && tab.windowId === item.windowId &&
    tabPage(tab)?.href === page.href;
  try {
    if (!await api.permissions.contains({permissions:['tabs']})) return false;
    if (!matches(await api.tabs.get(item.tabId))) return false;
    const activated = await api.tabs.update(item.tabId,{active:true});
    if (activated && !matches(activated)) return false;
    await api.windows.update(item.windowId,{focused:true});
    return true;
  } catch { return false; }
}

export function faviconUrl(url, api = globalThis.chrome) {
  const page = webPage(url);
  if (!page) return '';
  try {
    // Only ask Edge's local cache for the site icon. Paths, queries, and
    // fragments (which can include private tokens) never enter the icon URL.
    const icon = new URL(api.runtime.getURL('_favicon/'));
    if (icon.protocol !== 'chrome-extension:') return '';
    icon.searchParams.set('pageUrl',page.origin+'/');
    icon.searchParams.set('size','32');
    return icon.href;
  } catch { return ''; }
}
