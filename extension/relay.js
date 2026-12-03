// In the extension's world on the site being tested: passes what pageHook.js reports (pushes, the page's address,
// whether it has a dataLayer) to the background worker, which sends it to the DataLayer QA tool.
document.addEventListener('__qa_push', (e) => {
  let msg;
  try { msg = JSON.parse(e.detail); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  try {
    chrome.runtime.sendMessage({ type: 'page', msg }).catch(() => {});
  } catch { /* the extension was reloaded: this page captures again after a reload */ }
});
