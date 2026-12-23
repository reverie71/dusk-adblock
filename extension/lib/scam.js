// Scam sites. Chrome stops the page (rules/scam.json) and shows an error. This puts a page in its place that says why, with a
// button to go on.
import { hostOf, isPaused } from './sites.js';

const ALLOW_PRIORITY = 900; // above everything in the rule files, below a paused site

let sites; // scam/sites.json, read once
const readSites = () => (sites ??= fetch(chrome.runtime.getURL('scam/sites.json')).then((file) => file.json()).then((list) => new Set(list)));

export async function warnAboutScam({ tabId, frameId, url, error }, settings) {
  const host = hostOf(url);
  if (frameId !== 0 || error !== 'net::ERR_BLOCKED_BY_CLIENT' || !settings.ads || !host || isPaused(host, settings.paused)) return;
  const listed = await readSites();
  const labels = host.split('.');
  if (!labels.some((_, i) => listed.has(labels.slice(i).join('.')))) return; // something else blocked it
  await chrome.tabs.update(tabId, { url: `${chrome.runtime.getURL('scam/warning.html')}?${new URLSearchParams({ url })}` });
}

// "Continue anyway" on the warning page. Lasts until the browser is closed.
export async function allowScamSite({ allow }) {
  if (typeof allow !== 'string' || !allow || hostOf(`http://${allow}`) !== allow) throw new Error('not a site name');
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    addRules: [{
      id: Math.max(0, ...rules.map(({ id }) => id)) + 1,
      priority: ALLOW_PRIORITY,
      action: { type: 'allow' },
      condition: { requestDomains: [allow], resourceTypes: ['main_frame'] },
    }],
  });
  return { allowed: true };
}
