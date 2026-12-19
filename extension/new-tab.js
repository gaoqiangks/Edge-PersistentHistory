// The manifest deliberately leaves the browser's new-tab page untouched.
// Opt-in requires both the user's saved choice and the optional tabs grant.
const access = {permissions:['tabs']};
const nativePage = /^(?:edge|chrome):\/\/(?:newtab|new-tab-page)\/?$/i;

async function enabled(api) {
  const prefs = await api.storage.local.get({openNewTab:false});
  return prefs.openNewTab === true && api.permissions.contains(access);
}

export async function handleNewTab(api, page, tab) {
  if (!Number.isInteger(tab.id) || tab.id < 0 || tab.incognito || tab.discarded) return;
  const initial = tab.pendingUrl || tab.url;
  if (initial && !nativePage.test(initial)) return;
  if (!await enabled(api)) return;

  // Creation can precede navigation. Check again before replacing anything,
  // especially if a link or a typed address has started loading in the meantime.
  let current = await api.tabs.get(tab.id);
  if (!current.pendingUrl && !current.url) {
    await new Promise(resolve => setTimeout(resolve, 120));
    if (!await enabled(api)) return;
    current = await api.tabs.get(tab.id);
  }
  if (current.incognito || current.discarded) return;
  const target = current.pendingUrl || current.url;
  // A native Edge tab may switch to its built-in offline document while
  // the optional permission check runs. Never match web URLs here.
  const offline = nativePage.test(initial) && target === 'chrome-search://local-ntp/local-ntp.html';
  if (!nativePage.test(target) && !offline) return;
  await api.tabs.update(tab.id, {url:page});
}

export function watchNewTabs(api, page) {
  api.tabs.onCreated.addListener(tab => {
    // A tab may disappear, or access may be revoked, during the checks.
    // Leave the browser's own page in place and never retry a navigation.
    handleNewTab(api, page, tab).catch(() => {});
  });
  api.permissions.onRemoved.addListener(({permissions}) => {
    if (permissions?.includes('tabs')) api.storage.local.set({openNewTab:false});
  });
}

export async function setNewTabEnabled(api, value) {
  if (value) {
    // This call must run synchronously from a user gesture, before any awaits.
    if (!await api.permissions.request(access)) return false;
    try {
      await api.storage.local.set({openNewTab:true});
    } catch (error) {
      await api.permissions.remove(access);
      throw error;
    }
  } else {
    await api.storage.local.set({openNewTab:false});
    await api.permissions.remove(access);
  }
  return true;
}

export function bindNewTabSwitch(api, control, status) {
  let saving = false, revision = 0;
  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('error',error);
  }
  async function render() {
    const token = ++revision;
    try {
      const active = await enabled(api);
      if (token !== revision || saving) return;
      control.checked = active;
      control.disabled = false;
    } catch {
      message('无法读取新标签页设置，请刷新后重试。', true);
    }
  }
  control.onchange = async () => {
    const value = control.checked;
    saving = control.disabled = true;
    message('');
    try {
      const saved = await setNewTabEnabled(api, value);
      if (!saved) message('未获得标签页权限，已保留原来的新标签页。', true);
      else message(value ? '已开启，下次新建标签页时生效。' : '已关闭，新标签页由浏览器处理。');
    } catch {
      message('未能完成设置，请检查扩展权限后重试。', true);
    } finally {
      saving = false;
      await render();
    }
  };
  api.storage.onChanged.addListener((changes,area) => {
    if (area === 'local' && changes.openNewTab && !saving) {
      message('');
      render();
    }
  });
  render();
}
