// Network rules: switches the built rule files on and off, and adds the rules that depend on the settings.

const RULE_FILES = { ads: ['ads', 'trackers', 'stand-ins', 'scam'], cookies: ['cookies'], links: ['links'] };
const PAUSE_PRIORITY = 1000; // above everything in the rule files
const WRAPPER_PRIORITY = 5;
const WRAPPER_IDS_FROM = 100000;

export async function applyRules(settings) {
  const enableRulesetIds = [];
  const disableRulesetIds = [];
  for (const [key, files] of Object.entries(RULE_FILES)) (settings[key] ? enableRulesetIds : disableRulesetIds).push(...files);
  await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds, disableRulesetIds });

  const old = await chrome.declarativeNetRequest.getDynamicRules();
  const addRules = [...settings.paused.map(pauseRule), ...(settings.links ? await wrapperRules() : [])];
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.map(({ id }) => id), addRules });
}

// Lets a paused site, and everything it loads, through.
function pauseRule(site, i) {
  return {
    id: i + 1,
    priority: PAUSE_PRIORITY,
    action: { type: 'allowAllRequests' },
    condition: { requestDomains: [site], resourceTypes: ['main_frame', 'sub_frame'] },
  };
}

// Sends links that hide their real address to links/skip.html, which opens the real one. These rules need the extension's own
// address, which differs per install, so they cannot be in a rule file.
async function wrapperRules() {
  const wrappers = await (await fetch(chrome.runtime.getURL('links/wrappers.json'))).json();
  return wrappers.map(({ urlFilter, param, regexFilter }, i) => ({
    id: WRAPPER_IDS_FROM + i,
    priority: WRAPPER_PRIORITY,
    action: {
      type: 'redirect',
      redirect: regexFilter ? { regexSubstitution: `${chrome.runtime.getURL('links/skip.html')}?real-address=\\1` } : {
        transform: {
          scheme: 'chrome-extension', host: chrome.runtime.id, port: '', path: '/links/skip.html',
          queryTransform: { addOrReplaceParams: [{ key: 'real-address-in', value: param }] },
        },
      },
    },
    condition: { ...(regexFilter ? { regexFilter } : { urlFilter }), resourceTypes: ['main_frame'] },
  }));
}
