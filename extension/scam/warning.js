// The page that takes the place of a scam site, see lib/scam.js.
import { hostOf } from '../lib/sites.js';

const address = new URLSearchParams(location.search).get('url') ?? '';
const site = /^https?:/.test(address) ? hostOf(address) : '';
document.getElementById('site').textContent = site || 'This site';
document.getElementById('continue').disabled = !site;

document.getElementById('back').addEventListener('click', () => {
  // One step back is Chrome's error about the scam site, and two is the page before it.
  if (history.length > 2) history.go(-2); else chrome.tabs.getCurrent().then((tab) => chrome.tabs.remove(tab.id));
});
document.getElementById('continue').addEventListener('click', async () => {
  const { allowed } = (await chrome.runtime.sendMessage({ allow: site }).catch(() => null)) ?? {};
  if (allowed) location.replace(address);
  else document.getElementById('message').textContent = 'That did not work. Try again.';
});
