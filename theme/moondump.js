// Moondump additions to FileBrowser's page (the gateway adds this script to every FileBrowser page).
// 1) FILES | SWIPE tabs in the header. 2) File actions (New folder / New file / Upload) move from the sidebar to a button at the top right of the
// header: it just presses FileBrowser's own sidebar button, which stays in the page but hidden.
(() => {
  // A browser tab that opens Files from outside the site (typed or autocompleted address, bookmark, tab
  // restored from history) starts on Swipe instead, once per tab. Moving around inside the site, and
  // reloading, are left alone. (A plain "/" is already sent to Swipe by the gateway.)
  try {
    const nav = performance.getEntriesByType('navigation')[0]?.type;
    let inside = false; try { inside = !!document.referrer && new URL(document.referrer).origin === location.origin; } catch {}
    if (!sessionStorage.getItem('md-tab') && !inside && nav !== 'reload' && location.pathname.startsWith('/files')) {
      sessionStorage.setItem('md-tab', '1');
      location.replace('/_md/swipe');
      return;
    }
    sessionStorage.setItem('md-tab', '1');
  } catch {}
  const ID = 'md-file-actions';
  function place() {
    const header = document.querySelector('header');
    const src = document.querySelector('#sidebar button.file-actions');
    let btn = document.getElementById(ID);
    if (!header || !src) { if (btn) btn.hidden = true; return; }
    if (!btn) {
      btn = document.createElement('button');
      btn.id = ID; btn.type = 'button'; btn.className = 'action';
      btn.title = 'File actions: new folder, new file, upload';
      btn.setAttribute('aria-label', 'File actions');
      btn.innerHTML = '<i class="material-symbols">add</i><b>File actions</b>';
      btn.addEventListener('click', (e) => { e.stopPropagation(); document.querySelector('#sidebar button.file-actions')?.click(); });
    }
    btn.hidden = false;
    const anchor = header.querySelector('.menu-button');
    if (btn.parentElement !== header || (anchor && btn.nextElementSibling !== anchor)) {
      if (anchor) header.insertBefore(btn, anchor); else header.appendChild(btn);
    }
  }
  // FILES | SWIPE switch at the top left of the header (signed-in pages only: they have the sidebar)
  function tabs() {
    const header = document.querySelector('header');
    let t = document.getElementById('md-tabs');
    if (!header || !document.querySelector('#sidebar')) { if (t) t.hidden = true; return; }
    if (!t) {
      t = document.createElement('nav');
      t.id = 'md-tabs';
      t.innerHTML = '<a class="on" href="/files/" aria-current="page">Files</a><a href="/_md/swipe">Swipe</a>';
      // Files is already open: tapping it goes to the top folder instead of reloading
      t.firstChild.addEventListener('click', (e) => { e.preventDefault(); if (!/^\/files\/?$/.test(location.pathname)) location.href = '/files/'; });
    }
    t.hidden = false;
    const toggle = header.querySelector('.nav-toggle-button');
    const after = toggle ? toggle.nextElementSibling : header.firstElementChild;
    if (t.parentElement !== header || (after && t !== after && t.nextElementSibling !== after)) header.insertBefore(t, after);
  }
  let queued = false;
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; place(); tabs(); }); } })
    .observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', () => { place(); tabs(); });
  place(); tabs();
})();
