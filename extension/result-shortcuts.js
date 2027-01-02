// Page-local bindings, separate from the browser's toolbar shortcut.
const key = 'archive-result-shortcuts';
const defaults = {previous:'Alt+P', next:'Alt+N'};
function valid(value) {
  return typeof value === 'string' && value !== 'Alt+Shift+H' &&
    /^(?=Ctrl\+|Alt\+|Meta\+)(Ctrl\+)?(Alt\+)?(Meta\+)?(Shift\+)?([A-Z0-9]|Arrow(Up|Down|Left|Right))$/.test(value);
}

function combo(event) {
  if (event.isComposing || event.keyCode === 229 || event.getModifierState?.('AltGraph')) return '';
  const modifiers = (event.ctrlKey ? 'Ctrl+' : '') + (event.altKey ? 'Alt+' : '') +
    (event.metaKey ? 'Meta+' : '') + (event.shiftKey ? 'Shift+' : '');
  // Option on macOS can change event.key to a symbol or a dead key.
  const letter = /^[a-z0-9]$/i.test(event.key) ? event.key.toUpperCase() :
    /^(Key[A-Z]|Digit\d)$/.test(event.code) ? event.code.at(-1) : event.key;
  return modifiers + letter;
}

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (valid(saved?.previous) && valid(saved?.next) && saved.previous !== saved.next) return saved;
  } catch { /* Use the built-in bindings. */ }
  return defaults;
}

export function bindResultShortcuts(onChange = ()=>{}) {
  const $ = id => document.getElementById(id);
  let keys = read();
  const fields = {previous:$('prevShortcut'), next:$('nextShortcut')};
  const status = $('shortcutStatus');
  function render() {
    if (!status) {
      $('search').setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown ' + keys.previous + ' ' + keys.next);
      $('shortcutHelp').textContent = '按 Tab 跳到首条匹配，按 ' + keys.previous + ' 或 ' + keys.next +
        ' 选择上一条或下一条。也可以使用 ↑ 和 ↓。';
      return;
    }
    for (const [direction, field] of Object.entries(fields)) field.value = keys[direction];
    status.textContent = '';
    status.classList.remove('danger');
  }
  function save(next) {
    keys = next;
    render();
    onChange();
    try {
      localStorage.setItem(key,JSON.stringify(keys));
      status.textContent = '快捷键已保存。';
    } catch {
      status.textContent = '无法保存快捷键，本次更改仅在当前页生效。';
      status.classList.add('danger');
    }
  }
  for (const [direction,field] of Object.entries(fields)) {
    if (!field) continue;
    field.onfocus = () => { status.textContent = ''; };
    field.onkeydown = event => {
      if (event.key === 'Tab' || event.key === 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (event.repeat || ['Control','Meta','Alt','Shift'].includes(event.key)) return;
      const value = combo(event);
      const other = direction === 'next' ? 'previous' : 'next';
      if (valid(value) && value !== keys[other]) return save({...keys,[direction]:value});
      status.classList.add('danger');
      status.textContent = value === keys[other] ? '上一条和下一条不能使用相同的快捷键。' :
        value === 'Alt+Shift+H' ? '这个快捷键用于打开智能搜索框，请换一个。' :
        '请按住 Ctrl、Alt 或 ⌘，再按字母、数字或方向键。';
    };
  }
  if (status) $('resetShortcuts').onclick = () => save(defaults);
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    keys = read();
    render();
    onChange();
  });
  render();
  return {
    get hint() { return keys.previous + ' / ' + keys.next; },
    direction(event) {
      const value = combo(event);
      if (value === keys.previous || value === 'ArrowUp') return -1;
      if (value === keys.next || value === 'ArrowDown') return 1;
      return 0;
    }
  };
}
