import {appearance, iconPath, themeDefaults} from './theme.js';

const watcherUrl = chrome.runtime.getURL('offscreen.html');
const sizes = [16, 20, 24, 32, 40, 48, 64, 128];
let latest = Promise.resolve();
let lastIcon;

async function updateIcon() {
  const settings = await chrome.storage.local.get(themeDefaults);
  const automatic = appearance(settings, false).watch;
  let dark = false;
  if (chrome.offscreen?.createDocument) {
    const active = chrome.runtime.getContexts
      ? (await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT'], documentUrls:[watcherUrl]})).length > 0
      : await chrome.offscreen.hasDocument();
    if (automatic) {
      if (!active) {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html', reasons: ['MATCH_MEDIA'],
          justification: '监听浅色与深色偏好，在归档页关闭时也能自动切换工具栏图标。'
        });
      }
      const reply = await chrome.runtime.sendMessage({type:'read-appearance'});
      dark = reply?.dark === true;
    } else if (active) {
      await chrome.offscreen.closeDocument();
    }
  }
  const {icon, style} = appearance(settings, dark);
  const current = iconPath(icon, sizes[0], style);
  if (lastIcon === current) return;
  const path = Object.fromEntries(sizes.map(size => [size, iconPath(icon, size, style)]));
  await chrome.action.setIcon({path});
  lastIcon = current;
}

// A single queue also prevents multiple createDocument calls during installation.
function refresh() {
  latest = latest.then(updateIcon).catch(error => console.warn('更新工具栏图标失败', error));
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(themeDefaults).some(key => key in changes)) refresh();
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== watcherUrl ||
      message?.type !== 'appearance-changed') return false;
  reply({ok:true});
  refresh();
  return false;
});
chrome.runtime.onStartup.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);
refresh();
