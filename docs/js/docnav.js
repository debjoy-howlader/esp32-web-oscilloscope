// Shared header for the home page and the documents: the menu button on narrow screens, and the
// "Contents" drawer that opens a document's sidebar when there is no room to show it beside the text.
(function () {
  const head = document.querySelector('.docnav');
  if (!head) return;
  const menuBtn = head.querySelector('.navtoggle');
  const toc = document.querySelector('nav[aria-label="Contents"]');
  const tocBtn = head.querySelector('.toctoggle');
  const back = document.createElement('div');
  back.className = 'navback';
  document.body.appendChild(back);

  function setMenu(open) {
    head.classList.toggle('open', open);
    if (menuBtn) menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function setToc(open) {
    document.body.classList.toggle('toc-open', open);
    if (tocBtn) tocBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && toc) toc.focus({ preventScroll: true });
  }
  if (menuBtn) menuBtn.addEventListener('click', () => { setToc(false); setMenu(!head.classList.contains('open')); });
  if (tocBtn) {
    if (!toc) tocBtn.hidden = true;
    else {
      toc.id = toc.id || 'doc-contents';
      toc.tabIndex = -1;
      tocBtn.setAttribute('aria-controls', toc.id);
      tocBtn.addEventListener('click', () => { setMenu(false); setToc(!document.body.classList.contains('toc-open')); });
      toc.addEventListener('click', e => { if (e.target.closest('a')) setToc(false); });
    }
  }
  head.addEventListener('click', e => { if (e.target.closest('.links a')) setMenu(false); });
  back.addEventListener('click', () => { setToc(false); setMenu(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { setToc(false); setMenu(false); } });
  // leaving the narrow layout closes everything, so nothing stays hidden behind an open drawer
  // (the menu button is used up to 1100 px, the Contents drawer up to 900 px)
  const wideMenu = window.matchMedia('(min-width: 1101px)');
  const wideToc = window.matchMedia('(min-width: 901px)');
  if (wideMenu.addEventListener) wideMenu.addEventListener('change', () => { if (wideMenu.matches) setMenu(false); });
  if (wideToc.addEventListener) wideToc.addEventListener('change', () => { if (wideToc.matches) setToc(false); });
})();
