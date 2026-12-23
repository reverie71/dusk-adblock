// The menu behind the toolbar button.
import { readSettings } from '../lib/settings.js';
import { hostOf, isPaused } from '../lib/sites.js';

const siteSwitch = document.getElementById('site');
const switches = [...document.querySelectorAll('input[data-key]')];
const message = document.getElementById('message');

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const site = /^https?:/.test(tab?.url) ? hostOf(tab.url).replace(/^www\./, '') : '';
document.getElementById('site-name').textContent = site || 'Nothing to block on this page';

function show(settings) {
  siteSwitch.checked = Boolean(site) && !isPaused(site, settings.paused);
  siteSwitch.disabled = !site;
  for (const box of switches) {
    box.checked = settings[box.dataset.key];
    box.disabled = false;
  }
}

// Sends one change to background.js, then reloads the page so the change shows.
async function change(what) {
  for (const box of [siteSwitch, ...switches]) box.disabled = true;
  const { settings } = (await chrome.runtime.sendMessage(what).catch(() => null)) ?? {};
  message.textContent = settings ? '' : 'That did not work. Try again.';
  show(settings ?? await readSettings());
  if (settings && site) await chrome.tabs.reload(tab.id);
}

siteSwitch.addEventListener('change', () => change({ site, pause: !siteSwitch.checked }));
for (const box of switches) box.addEventListener('change', () => change({ key: box.dataset.key, on: box.checked }));
show(await readSettings());
