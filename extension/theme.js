// Appearance preferences are independent of archive state.
export const themeDefaults = {archiveTheme: 'auto', toolbarTone: 'auto', toolbarStyle: 'archive'};
const iconStyles = ['archive', 'book', 'hourglass', 'classic'];
export const darkQuery = '(prefers-color-scheme: dark)';

export function appearance(settings, dark) {
  const theme = ['dark', 'light'].includes(settings.archiveTheme) ? settings.archiveTheme : 'auto';
  const tone = ['white', 'black'].includes(settings.toolbarTone) ? settings.toolbarTone : 'auto';
  const style = iconStyles.includes(settings.toolbarStyle) ? settings.toolbarStyle : themeDefaults.toolbarStyle;
  const effective = theme === 'auto' ? (dark ? 'dark' : 'light') : theme;
  const icon = tone === 'auto' ? (effective === 'dark' ? 'white' : 'black') : tone;
  return {theme, tone, style, effective, icon, watch: theme === 'auto' && tone === 'auto'};
}

export function iconPath(color, size, style = themeDefaults.toolbarStyle) {
  const prefix = style === 'archive' ? '' : style + '-';
  return 'icons/toolbar/' + prefix + color + '-' + size + '.png';
}
