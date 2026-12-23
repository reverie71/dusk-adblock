// Builds the files in extension/rules, hide, fixes, links and scam from the lists folder.
// Run it with: npm run build
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertFixes } from './convert-fixes.mjs';
import { convertHiding } from './convert-hiding.mjs';
import { convertNetwork, PRIORITY } from './convert-network.mjs';
import { linkRules } from './link-rules.mjs';
import { readList } from './read-list.mjs';
import { STAND_IN_NAMES } from './stand-in-names.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_RULES = 30000; // Chrome promises every extension at least this many list rules
const HOSTS_PER_RULE = 2000;

// YouTube changes too fast for lists. Its own script (extension/youtube) and lists/own.txt take care of it, and two that work on the
// same page get in each other's way. EasyList and EasyPrivacy only block and hide there, which is fine.
const YOUTUBE = /youtube|youtu\.be|googlevideo|ytimg/i;
const MAY_NAME_YOUTUBE = ['easylist.txt', 'easyprivacy.txt', 'own.txt', 'link-params.txt', 'link-wrappers.txt'];

// A table of page fixes together with the code that does them.
export function withFixCode(table) {
  return fs.readFileSync(path.join(ROOT, 'tools/page-fixes.js'), 'utf8').replace(/TABLE\);\s*$/, () => `${JSON.stringify(table)});\n`);
}

export function build({ lists = path.join(ROOT, 'lists'), out = path.join(ROOT, 'extension'), log = console.log } = {}) {
  const read = (name) => {
    const lines = readList(path.join(lists, name));
    return MAY_NAME_YOUTUBE.includes(name) ? lines : lines.filter((line) => !YOUTUBE.test(line));
  };
  const entries = (name) => read(name).filter((line) => line && !line.startsWith('!'));
  const write = (name, content) => {
    const file = path.join(out, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const logSkipped = (skipped) => { for (const [reason, count] of Object.entries(skipped).sort((a, b) => b[1] - a[1])) log(`  skipped ${count}: ${reason}`); };

  const groups = { ads: read('own.txt'), trackers: [], cookies: [], links: [] };
  for (const { file, group } of JSON.parse(fs.readFileSync(path.join(lists, 'sources.json'), 'utf8'))) groups[group].push(...read(file));

  // Requests to block, and what the lists say about whole sites and links.
  const tooBig = new Set(entries('regexes-too-big.txt'));
  let total = 0;
  const sites = [];
  const params = entries('link-params.txt').map((line) => { const [param, hosts] = line.split(/\s+/); return { param, hosts: hosts?.split(',') ?? [] }; });
  const wrappers = entries('link-wrappers.txt').map((line) => {
    const [pattern, param] = line.split(/\s+/);
    return param ? { urlFilter: pattern, param } : { regexFilter: pattern.slice(1, -1) };
  });
  for (const [name, lines] of Object.entries(groups)) {
    const found = convertNetwork(lines, STAND_IN_NAMES, tooBig);
    sites.push(...found.sites);
    params.push(...found.params);
    wrappers.push(...found.wrappers);
    if (name === 'links') { log(`links: ${found.params.length} parameters from the lists`); logSkipped(found.skipped); continue; }
    write(`rules/${name}.json`, found.rules);
    total += found.rules.length;
    const hosts = found.rules.reduce((sum, rule) => sum + (rule.condition.requestDomains?.length ?? 0), 0);
    log(`rules/${name}.json: ${found.rules.length} rules that cover ${hosts} whole hosts`);
    logSkipped(found.skipped);
  }

  // Scripts that always get a harmless stand-in instead of a plain block.
  const standIns = entries('stand-ins.txt').map((line, i) => {
    const [urlFilter, file] = line.split(/\s+/);
    return {
      id: i + 1,
      priority: PRIORITY.standIn,
      action: { type: 'redirect', redirect: { extensionPath: `/stand-ins/${file}` } },
      condition: { urlFilter, resourceTypes: ['script'] },
    };
  });
  for (const file of [...entries('stand-ins.txt').map((line) => line.split(/\s+/)[1]), ...Object.values(STAND_IN_NAMES).map((entry) => entry.file)]) {
    if (!fs.existsSync(path.join(ROOT, 'extension/stand-ins', file))) throw new Error(`there is no stand-in ${file}`);
  }
  write('rules/stand-ins.json', standIns);
  log(`rules/stand-ins.json: ${standIns.length} rules`);

  // Scam sites. Only whole pages are stopped, and background.js shows a warning in their place.
  const scam = [...new Set(sites)].sort();
  const scamRules = [];
  for (let i = 0; i < scam.length; i += HOSTS_PER_RULE) {
    scamRules.push({ id: scamRules.length + 1, priority: PRIORITY.block, action: { type: 'block' }, condition: { requestDomains: scam.slice(i, i + HOSTS_PER_RULE), resourceTypes: ['main_frame'] } });
  }
  write('rules/scam.json', scamRules);
  write('scam/sites.json', scam);
  log(`rules/scam.json: ${scam.length} sites`);

  // Link cleaning and privacy signals.
  const links = linkRules({ params, keep: entries('link-params-keep.txt'), noCookies: entries('no-cookies.txt') });
  write('rules/links.json', links.rules);
  log(`rules/links.json: ${links.rules.length} rules, ${links.everywhere} tracking parameters on every site, more on ${links.sites} sites`);

  // Links that go through a tracking page first. lib/rules.js turns these into rules when the extension starts.
  const unique = [...new Map(wrappers.map((wrapper) => [JSON.stringify(wrapper), wrapper])).values()];
  write('links/wrappers.json', unique);
  log(`links/wrappers.json: ${unique.length} entries`);

  // Boxes to hide, and page fixes. Trackers have no switch of their own, so they go with the ads.
  fs.rmSync(path.join(out, 'fixes'), { recursive: true, force: true });
  const index = [];
  for (const [name, lines] of [['ads', [...groups.ads, ...groups.trackers]], ['cookies', groups.cookies]]) {
    const hiding = convertHiding(lines);
    write(`hide/${name}.css`, hiding.css);
    write(`hide/${name}.json`, hiding.table);
    const { counts, table } = hiding;
    log(`hide/${name}: ${counts.everywhere + counts.careful} selectors for every site, more for ${counts.sites} sites, styles for ${counts.styles}, advanced ones for ${counts.advanced}, ${counts.skipped} skipped, ${table.noGeneric.length + table.noHiding.length} sites with an exception`);

    const fixes = convertFixes(lines);
    fixes.tables.forEach((fixTable, i) => {
      const hosts = Object.keys(fixTable.sites).sort();
      if (!hosts.length) return;
      write(`fixes/${name}-${i}.js`, withFixCode(fixTable));
      index.push({ group: name, file: `fixes/${name}-${i}.js`, hosts });
    });
    log(`fixes for ${name}: ${fixes.counts.fixes} on ${fixes.counts.sites} sites`);
    logSkipped(fixes.counts.skipped);
  }
  write('fixes/index.json', index);

  total += standIns.length + links.rules.length + scamRules.length;
  log(`total: ${total} rules (limit ${MAX_RULES})`);
  if (total > MAX_RULES) throw new Error('Too many rules for Chrome');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
