// Builds the files in extension/rules, extension/hide and extension/links from the lists folder.
// Run it with: npm run build
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertNetwork, PRIORITY } from './convert-network.mjs';
import { convertHiding } from './convert-hiding.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_RULES = 30000; // Chrome promises every extension at least this many list rules

export function build({ lists = path.join(ROOT, 'lists'), out = path.join(ROOT, 'extension'), log = console.log } = {}) {
  const read = (name) => fs.readFileSync(path.join(lists, name), 'utf8').split(/\r?\n/).map((line) => line.trim());
  const entries = (name) => read(name).filter((line) => line && !line.startsWith('!'));
  const write = (name, content) => {
    const file = path.join(out, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };

  const easylist = read('easylist.txt');
  const easyprivacy = read('easyprivacy.txt');
  const own = read('own.txt');

  // Requests to block.
  let total = 0;
  for (const [name, lines] of [['ads', [...easylist, ...own]], ['trackers', easyprivacy]]) {
    const { rules, skipped } = convertNetwork(lines);
    write(`rules/${name}.json`, rules);
    total += rules.length;
    const hosts = rules.reduce((sum, rule) => sum + (rule.condition.requestDomains?.length ?? 0), 0);
    log(`rules/${name}.json: ${rules.length} rules that cover ${hosts} whole hosts`);
    for (const [reason, count] of Object.entries(skipped).sort((a, b) => b[1] - a[1])) log(`  skipped ${count}: ${reason}`);
  }

  // Scripts that get a harmless stand-in instead of a plain block.
  const standIns = entries('stand-ins.txt').map((line, i) => {
    const [urlFilter, file] = line.split(/\s+/);
    if (!fs.existsSync(path.join(ROOT, 'extension/stand-ins', file))) throw new Error(`stand-ins.txt: there is no ${file}`);
    return {
      id: i + 1,
      priority: PRIORITY.standIn,
      action: { type: 'redirect', redirect: { extensionPath: `/stand-ins/${file}` } },
      condition: { urlFilter, resourceTypes: ['script'] },
    };
  });
  write('rules/stand-ins.json', standIns);
  log(`rules/stand-ins.json: ${standIns.length} rules`);

  // Link cleaning and privacy signals.
  const names = entries('link-params.txt');
  const links = linkRules(names);
  write('rules/links.json', links);
  log(`rules/links.json: ${links.length} rules, ${names.length} tracking parameters`);

  // Links that go through a tracking page first. lib/rules.js turns these into rules when the extension starts.
  const wrappers = entries('link-wrappers.txt').map((line) => {
    const [urlFilter, param] = line.split(/\s+/);
    return { urlFilter, param };
  });
  write('links/wrappers.json', wrappers);
  log(`links/wrappers.json: ${wrappers.length} entries`);

  // Boxes to hide.
  const hiding = convertHiding([...easylist, ...easyprivacy, ...own]);
  write('hide/generic.css', hiding.css);
  write('hide/sites.json', hiding.table);
  log(`hide: ${hiding.counts.everywhere + hiding.counts.careful} selectors for every site, more for ${hiding.counts.sites} sites, ${hiding.counts.skipped} skipped, ${hiding.table.noGeneric.length + hiding.table.noHiding.length} sites with an exception`);

  total += standIns.length + links.length;
  log(`total: ${total} rules (limit ${MAX_RULES})`);
  if (total > MAX_RULES) throw new Error('Too many rules for Chrome');
}

function linkRules(names) {
  const pages = ['main_frame', 'sub_frame'];
  return [
    {
      id: 1, priority: 1, // Chrome leaves the address alone when none of the names is in it
      action: { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: names } } } },
      condition: { resourceTypes: pages },
    },
    {
      id: 2, priority: PRIORITY.allowSite + 1, // Chrome skips this one when an exception with the same number or a higher one matches
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Sec-GPC', operation: 'set', value: '1' }, { header: 'DNT', operation: 'set', value: '1' }],
      },
      condition: { resourceTypes: [...pages, 'xmlhttprequest', 'ping', 'other'] },
    },
    { id: 3, priority: 1, action: { type: 'block' }, condition: { resourceTypes: ['ping', 'csp_report'], domainType: 'thirdParty' } },
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
