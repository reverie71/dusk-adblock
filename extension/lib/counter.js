// The number on the toolbar button: how many requests of the page were blocked. Chrome can show a number by itself, but that one
// also counts every request that only got the privacy signal.

const WAIT_MS = 250; // a page blocks many requests at once, so they are added in one go

export function countBlocked() {
  chrome.action.setBadgeBackgroundColor({ color: '#4b5563' });
  const waiting = new Map(); // tab id -> requests that are not on the button yet

  async function show(tabId) {
    const more = waiting.get(tabId);
    waiting.delete(tabId);
    // The number itself is the only copy. Chrome clears it when the tab goes to another page.
    const now = Number(await chrome.action.getBadgeText({ tabId })) || 0;
    await chrome.action.setBadgeText({ tabId, text: String(now + more) });
  }

  function add({ tabId }) {
    if (tabId < 0) return;
    if (!waiting.has(tabId)) setTimeout(() => show(tabId).catch(() => {}), WAIT_MS); // the tab may be closed by then
    waiting.set(tabId, (waiting.get(tabId) ?? 0) + 1);
  }

  const every = { urls: ['<all_urls>'] };
  chrome.webRequest.onErrorOccurred.addListener((request) => { if (request.error === 'net::ERR_BLOCKED_BY_CLIENT') add(request); }, every);
  const standIns = chrome.runtime.getURL('stand-ins/');
  chrome.webRequest.onBeforeRedirect.addListener((request) => { if (request.redirectUrl.startsWith(standIns)) add(request); }, every);
}
