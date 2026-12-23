// Chrome refuses regular expressions that need too much memory, and only Chrome knows which. This asks the installed Chrome about
// every one in the rules, and writes the refused ones to lists/regexes-too-big.txt, which the build leaves out.
// Run it after the lists change, with: npm run check-regexes
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openChrome } from '../tests/chrome.mjs';
import { build } from './build.mjs';

const FILE = fileURLToPath(new URL('../lists/regexes-too-big.txt', import.meta.url));
const HEADER = '! Regular expressions that are too big for Chrome. Written by tools/check-regexes.mjs.\n';

// Runs in the extension. A rule ignores upper and lower case unless it says otherwise, and that takes Chrome more memory.
export const REFUSED = `async () => {
  const refused = [];
  for (const { path } of chrome.runtime.getManifest().declarative_net_request.rule_resources) {
    for (const { condition } of await (await fetch(chrome.runtime.getURL(path))).json()) {
      if (!condition.regexFilter) continue;
      const { isSupported } = await chrome.declarativeNetRequest.isRegexSupported({ regex: condition.regexFilter, isCaseSensitive: condition.isUrlFilterCaseSensitive ?? false });
      if (!isSupported) refused.push(condition.regexFilter);
    }
  }
  return refused;
}`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(FILE, HEADER);
  build({ log: () => {} });
  const chrome = await openChrome();
  try {
    const refused = [...new Set(await chrome.worker.run(REFUSED))].sort();
    fs.writeFileSync(FILE, `${HEADER}${refused.join('\n')}\n`);
    console.log(`${refused.length} regular expressions are too big for Chrome`);
  } finally { await chrome.close(); }
  build();
}
