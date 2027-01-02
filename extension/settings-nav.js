// Keep every control mounted so an unsaved form survives section changes.
const links = [...document.querySelectorAll('[data-section]')];
const panels = [...document.querySelectorAll('[data-panel]')];

export function goSection(key, push = false) {
  const link = links.find(button => button.dataset.section === key) || links[0];
  const section = link.dataset.section;
  for (const button of links) {
    if (button === link) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
  for (const panel of panels) panel.hidden = panel.dataset.panel !== section;
  // The legacy controls named "appearance" and "shortcuts" must not become
  // fragment scroll targets when entering their respective sections.
  const hash = '#' + section;
  if (location.hash !== hash) {
    if (push) history.pushState(null,'',hash);
    else history.replaceState(null,'',hash);
  }
  document.title = link.textContent + ' · 设置 · Edge历史与书签';
  window.scrollTo(0,0);
  // The suggestions dropdown can also ask an existing tab to open this section.
  if (!push && section === 'smart') {
    requestAnimationFrame(() => {
      const target = document.getElementById('smartSourcesTitle');
      if (target.getClientRects().length) target.focus({preventScroll:true});
    });
  }
  return section;
}

export function initNavigation() {
  document.getElementById('aboutVersion').textContent = '版本 ' + chrome.runtime.getManifest().version;
  history.scrollRestoration = 'manual';
  for (const button of links) {
    button.addEventListener('click',() => goSection(button.dataset.section,true));
  }
  const followLocation = () => goSection(location.hash.slice(1));
  window.addEventListener('hashchange',followLocation);
  return followLocation();
}
