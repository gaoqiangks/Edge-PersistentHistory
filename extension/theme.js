// No archive state or network access is needed to resolve a color.
export const themeDefaults = {archiveTheme: 'auto', toolbarTone: 'auto'};
export const darkQuery = '(prefers-color-scheme: dark)';

export function appearance(settings, dark) {
  const theme = ['dark', 'light'].includes(settings.archiveTheme) ? settings.archiveTheme : 'auto';
  const tone = ['white', 'black'].includes(settings.toolbarTone) ? settings.toolbarTone : 'auto';
  const effective = theme === 'auto' ? (dark ? 'dark' : 'light') : theme;
  const icon = tone === 'auto' ? (effective === 'dark' ? 'white' : 'black') : tone;
  return {theme, tone, effective, icon, watch: theme === 'auto' && tone === 'auto'};
}

export function iconPath(color, size) {
  return 'icons/toolbar/' + color + '-' + size + '.png';
}
