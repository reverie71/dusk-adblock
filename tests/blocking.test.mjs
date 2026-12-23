// Which requests are blocked. Asks Chrome's own rule checker about every address in urls.txt, with the extension loaded.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome } from './chrome.mjs';
import { REFUSED } from '../tools/check-regexes.mjs';
import { readUrls } from './urls.mjs';

let chrome;
before(async () => { chrome = await openChrome(); });
after(() => chrome.close());

// Returns 'blocked', 'stand-in' or 'allowed' for each request.
const judge = (requests) => chrome.worker.run(`async (requests) => {
  const actions = {};
  for (const { id, path } of chrome.runtime.getManifest().declarative_net_request.rule_resources) {
    const rules = await (await fetch(chrome.runtime.getURL(path))).json();
    for (const rule of rules) actions[id + rule.id] = rule.action.type;
  }
  const results = [];
  for (const request of requests) {
    const { matchedRules } = await chrome.declarativeNetRequest.testMatchOutcome(request);
    const found = matchedRules.map(({ rulesetId, ruleId }) => [rulesetId, actions[rulesetId + ruleId]]);
    results.push(found.some(([, action]) => action === 'block') ? 'blocked'
      : found.some(([rules, action]) => rules !== 'links' && action === 'redirect') ? 'stand-in' : 'allowed');
  }
  return results;
}`, requests);

test('ad and tracker requests are blocked', async () => {
  const { block } = readUrls();
  const results = await judge(block);
  assert.deepEqual(block.filter((_, i) => results[i] === 'allowed').map(({ url }) => url), []);
});

test('ordinary requests are not blocked', async () => {
  const { allow } = readUrls();
  const results = await judge(allow);
  assert.deepEqual(allow.filter((_, i) => results[i] !== 'allowed').map(({ url }) => url), []);
});

test('all rule files are on, and fit in what Chrome promises every extension', async () => {
  const { on, all, count } = await chrome.worker.run(`async () => {
    const files = chrome.runtime.getManifest().declarative_net_request.rule_resources;
    let count = 0;
    for (const { path } of files) count += (await (await fetch(chrome.runtime.getURL(path))).json()).length;
    return { on: await chrome.declarativeNetRequest.getEnabledRulesets(), all: files.map(({ id }) => id), count };
  }`);
  assert.deepEqual(on.sort(), all.sort());
  assert.ok(count <= 30000, `${count} rules`);
});

test('every hiding selector is one Chrome understands', async () => {
  const tab = await chrome.openTab('https://plain.example/');
  for (const group of ['ads', 'cookies']) {
    const { css, selectors, styles } = await chrome.worker.run(`async (group) => {
      const css = await (await fetch(chrome.runtime.getURL('hide/' + group + '.css'))).text();
      const table = await (await fetch(chrome.runtime.getURL('hide/' + group + '.json'))).json();
      return { css, selectors: [...Object.values(table.sites).flat(), ...table.careful.map(([selector]) => selector)], styles: Object.values(table.styles).flat() };
    }`, group);
    const bad = await tab.run(`(css, selectors, styles) => {
      const sheet = new CSSStyleSheet();
      const wrong = (selector) => { sheet.replaceSync(selector + ' {}'); return !sheet.cssRules.length; };
      const blocks = css.split('{ display: none !important; }').map((block) => block.trim()).filter(Boolean);
      return {
        everywhere: blocks.filter(wrong).flatMap((block) => block.split(',\\n').filter(wrong)),
        sites: selectors.filter(wrong), styles: styles.filter((style) => wrong(style.replace(/:style\\(.*$/, ''))),
      };
    }`, css, selectors, styles);
    assert.deepEqual(bad, { everywhere: [], sites: [], styles: [] }, group);
  }
  await tab.close();
});

test('every regular expression is one Chrome takes', async () => {
  assert.deepEqual(await chrome.worker.run(REFUSED), []);
});
