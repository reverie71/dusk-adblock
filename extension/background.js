// The part that runs in the background. It applies the settings when the browser starts or a setting changes, hides leftover boxes
// when a page loads, warns about scam sites and keeps the number on the toolbar button. Chrome itself does the blocking, with the
// rule files.
import { changeSettings, readSettings } from './lib/settings.js';
import { applyRules } from './lib/rules.js';
import { applyScripts } from './lib/scripts.js';
import { countBlocked } from './lib/counter.js';
import { hideBoxes } from './lib/hide.js';
import { allowScamSite, warnAboutScam } from './lib/scam.js';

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

const start = async () => applyAll(await readSettings());
chrome.runtime.onInstalled.addListener(() => enqueue(start));
chrome.runtime.onStartup.addListener(() => enqueue(start));

// The menu sends one change at a time and waits for the answer.
async function change(what) {
  const before = await readSettings();
  const settings = changeSettings(before, what);
  try {
    await applyAll(settings);
    await chrome.storage.local.set(settings);
  } catch (error) {
    await applyAll(before).catch(() => {}); // a change that half worked is undone, so the menu shows what is really on
    throw error;
  }
  return { settings };
}

// Which of our own pages may ask for what. Everything else is ignored.
const JOBS = {
  'popup/popup.html': change,
  'scam/warning.html': allowScamSite,
};
chrome.runtime.onMessage.addListener((message, sender, answer) => {
  const page = Object.keys(JOBS).find((name) => sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL(name));
  if (!page) return;
  enqueue(() => JOBS[page](message)).then(answer, () => answer({ failed: true }));
  return true; // the answer comes later
});

chrome.webNavigation.onCommitted.addListener(async (page) => {
  // The page may be gone before the stylesheet is there. That is fine.
  await hideBoxes(page, await readSettings()).catch(() => {});
});
chrome.webNavigation.onErrorOccurred.addListener(async (page) => {
  await warnAboutScam(page, await readSettings()).catch(() => {});
});
countBlocked();
