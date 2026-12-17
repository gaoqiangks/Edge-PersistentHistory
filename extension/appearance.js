import {appearance, darkQuery, iconPath, themeDefaults} from './theme.js';

const ui = id => document.getElementById(id);
const scheme = matchMedia(darkQuery);
const storage = globalThis.chrome?.storage?.local;
const prefs = {...themeDefaults};
const keys = Object.keys(prefs);
const favicon = document.querySelector('link[rel="icon"]');
const choices = document.querySelectorAll('input[name="toolbarStyle"]');

function paint() {
  const {theme, tone, style, effective, icon} = appearance(prefs, scheme.matches);
  document.documentElement.dataset.theme = effective;
  ui('archiveTheme').value = theme;
  ui('toolbarTone').value = tone;
  const color = icon === 'white' ? '白色' : '黑色';
  const themeName = effective === 'dark' ? '深色' : '浅色';
  const sample = ui('iconSample');
  sample.dataset.color = icon;
  sample.querySelector('img').src = iconPath(icon, 48, style);
  // An independent toolbar override should not change the archive page's own branding.
  const brandColor = effective === 'dark' ? 'white' : 'black';
  favicon.href = iconPath(brandColor, 32, style);
  for (const image of document.querySelectorAll('.brand img')) image.src = iconPath(brandColor, 64, style);
  for (const choice of choices) {
    choice.checked = choice.value === style;
    const label = choice.labels[0];
    label.querySelector('img').src = iconPath(brandColor, 64, choice.value);
    if (choice.checked) sample.title = label.textContent + ' · ' + color;
  }
  ui('appearanceHint').textContent = storage
    ? '当前为' + themeName + '主题，工具栏图标为' + color + '。更改后自动保存。'
    : '当前为' + themeName + '主题。体验页的设置仅在本机生效。';
}

scheme.addEventListener('change', () => {
  if (prefs.archiveTheme === 'auto') paint();
});
paint();
if (storage) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !keys.some(key => key in changes)) return;
    for (const key of keys) {
      if (key in changes) prefs[key] = changes[key].newValue ?? themeDefaults[key];
    }
    paint();
  });
  Object.assign(prefs, await storage.get(themeDefaults));
} else {
  // Only the standalone search preview uses ordinary local storage.
  ui('iconChoice').hidden = true;
  try {
    for (const key of ['archiveTheme','toolbarStyle']) prefs[key] = localStorage.getItem(key) || themeDefaults[key];
  } catch {}
}
paint();
for (const key of keys) {
  ui(key).addEventListener('change', async event => {
    const value = event.target.value;
    prefs[key] = value;
    paint();
    try {
      if (storage) await storage.set({[key]:value});
      else localStorage.setItem(key, value);
    } catch {
      ui('appearanceHint').textContent = '无法保存外观设置，请刷新页面后重试。';
    }
  });
}
