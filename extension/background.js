// The part that runs in the background. It applies the settings when the browser starts or a setting changes, and hides leftover
// ad boxes when a page loads. Chrome itself does the blocking, with the rule files.
import { changeSettings, readSettings } from './lib/settings.js';
import { applyRules } from './lib/rules.js';
import { applyScripts } from './lib/scripts.js';
import { hideBoxes } from './lib/hide.js';

// One job at a time, so two quick changes cannot get in each other's way.
let queue = Promise.resolve();
function enqueue(job) {
  const result = queue.then(job);
  queue = result.catch((error) => console.warn('Dusk Adblock:', error));
  return result;
}

async function applyAll(settings) {
  await applyRules(settings);
  await applyScripts(settings);
}

async function start() {
  await applyAll(await readSettings());
  await chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true });
  await chrome.action.setBadgeBackgroundColor({ color: '#4b5563' });
}

chrome.runtime.onInstalled.addListener(() => enqueue(start));
chrome.runtime.onStartup.addListener(() => enqueue(start));

// The menu (popup/popup.js) sends one change at a time and waits for the answer.
chrome.runtime.onMessage.addListener((change, sender, answer) => {
  if (sender.url !== chrome.runtime.getURL('popup/popup.html')) return;
  enqueue(async () => {
    const before = await readSettings();
    const settings = changeSettings(before, change);
    try {
      await applyAll(settings);
      await chrome.storage.local.set(settings);
    } catch (error) {
      await applyAll(before).catch(() => {}); // a change that half worked is undone, so the menu shows what is really on
      throw error;
    }
    return settings;
  }).then((settings) => answer({ settings }), () => answer({ failed: true }));
  return true; // the answer comes later
});

chrome.webNavigation.onCommitted.addListener(async (page) => {
  // The page may be gone before the stylesheet is there. That is fine.
  await hideBoxes(page, await readSettings()).catch(() => {});
});
