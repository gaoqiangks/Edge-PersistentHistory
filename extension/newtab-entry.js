// Only newtab.html includes this synchronous script. Staying on the native
// page leaves focus in Edge's address bar. A regular local extension page
// can focus its own search field, just like a click on the toolbar icon.
(() => {
  try {
    if (localStorage.getItem('new-tab-priority') === 'address') return;
  } catch { /* Use the default when preferences are unavailable. */ }
  location.replace(chrome.runtime.getURL('history.html'));
})();
