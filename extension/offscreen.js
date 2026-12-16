import {darkQuery} from './theme.js';

const scheme = matchMedia(darkQuery);
let lastDark = scheme.matches;
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'read-appearance') return false;
  lastDark = scheme.matches;
  reply({dark:lastDark});
  return false;
});
function changed() {
  if (lastDark === scheme.matches) return;
  lastDark = scheme.matches;
  chrome.runtime.sendMessage({type:'appearance-changed'}).catch(() => {
    // The worker may be restarting when the preference changes.
    lastDark = undefined;
  });
}
scheme.addEventListener('change', changed);
// Some hidden Edge documents defer change events until the next paint.
// This only reads a local boolean. It does not wake the worker unless it changes.
setInterval(changed, 4000);
