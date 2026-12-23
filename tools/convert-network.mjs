// Turns the network filters of a list ("block this address") into rules for Chrome's declarativeNetRequest API.
//
// A filter looks like   ||ads.example.com^$script,third-party   or, with @@ in front, it is an exception.
// Filters that Chrome's rules cannot express are skipped and counted by reason, so the build can report them.

// Higher numbers win. At the same number Chrome prefers allow over block, and block over redirect.
export const PRIORITY = { block: 1, standIn: 2, allow: 2, important: 3, allowSite: 4 };

const HOSTS_PER_RULE = 2000;

const TYPES = {
  script: 'script', image: 'image', stylesheet: 'stylesheet', font: 'font', media: 'media', object: 'object',
  xmlhttprequest: 'xmlhttprequest', subdocument: 'sub_frame', ping: 'ping', websocket: 'websocket', other: 'other',
};

const HIDING_FILTER = /#[@?$%]*#/;
const OPTIONS = /^~?[a-z0-9-]+(=[^,]*)?(,~?[a-z0-9-]+(=[^,]*)?)*$/i;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const WHOLE_HOST = /^\|\|([a-z0-9.-]+)\^$/;

// Splits one line into its parts. Returns null for comments, headers and hiding filters.
export function parseFilter(line) {
  if (!line || line.startsWith('!') || line.startsWith('[') || HIDING_FILTER.test(line)) return null;
  const allow = line.startsWith('@@');
  let pattern = allow ? line.slice(2) : line;
  let options = [];
  const dollar = pattern.lastIndexOf('$');
  if (dollar >= 0 && OPTIONS.test(pattern.slice(dollar + 1))) {
    options = pattern.slice(dollar + 1).split(',').map((text) => {
      const [, not, name, value] = /^(~?)([^=]+)=?(.*)$/.exec(text);
      return { name: name.toLowerCase(), not: not === '~', value };
    });
    pattern = pattern.slice(0, dollar);
  }
  return { allow, pattern, options };
}

// "a.com|~b.a.com" becomes { include: ['a.com'], exclude: ['b.a.com'] }. Names with a wildcard cannot be used in a rule.
function parseSites(value) {
  const include = [];
  const exclude = [];
  let unusable = 0;
  for (const item of value.toLowerCase().split('|')) {
    const not = item.startsWith('~');
    const host = not ? item.slice(1) : item;
    if (HOST.test(host)) (not ? exclude : include).push(host);
    else if (not) return null; // dropping an "except here" would make the rule too broad
    else unusable++;
  }
  if (unusable && !include.length) return null;
  return { include, exclude };
}

// Returns { rule } or { skip: 'reason' }.
export function toRule({ allow, pattern, options }) {
  if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2 && /[\\^$()[\]{}+?]/.test(pattern)) return { skip: 'regular expression' };
  if (/[^\x21-\x7e]/.test(pattern)) return { skip: 'special characters' };

  const condition = {};
  const types = [];
  const notTypes = [];
  let action = allow ? 'allow' : 'block';
  let priority = PRIORITY[action];
  let standInWanted = false;

  for (const { name, not, value } of options) {
    if (TYPES[name]) (not ? notTypes : types).push(TYPES[name]);
    else if (name === 'third-party') condition.domainType = not ? 'firstParty' : 'thirdParty';
    else if (name === 'match-case') condition.isUrlFilterCaseSensitive = true;
    else if (name === 'domain') {
      const sites = parseSites(value);
      if (!sites) return { skip: 'site name with a wildcard' };
      if (sites.include.length) condition.initiatorDomains = sites.include;
      if (sites.exclude.length) condition.excludedInitiatorDomains = sites.exclude;
    } else if (name === 'important') priority = PRIORITY.important;
    else if (name === 'redirect' && !allow) standInWanted = true;
    else if (name === 'document' && not) continue; // a rule leaves whole pages alone unless it names them
    else if (name === 'document' && allow) { action = 'allowAllRequests'; priority = PRIORITY.allowSite; }
    else if (name === 'popup' && options.some((o) => TYPES[o.name])) continue; // the other types still apply
    else return { skip: `option "${name}"` };
  }

  // The filter names a stand-in file of another blocker. A plain block that our own stand-ins may override does the job.
  if (standInWanted) priority = PRIORITY.block;

  if (action === 'allowAllRequests') {
    if (types.length || notTypes.length) return { skip: 'site exception with types' };
    condition.resourceTypes = ['main_frame', 'sub_frame'];
  } else if (types.length) condition.resourceTypes = [...new Set(types)];
  else if (notTypes.length) condition.excludedResourceTypes = ['main_frame', ...new Set(notTypes)];

  const text = pattern.replace(/^\*+/, '').replace(/\*+$/, '');
  if (text.startsWith('||*')) return { skip: 'pattern starts with ||*' };
  if (text) condition.urlFilter = text;
  else if (!condition.initiatorDomains) return { skip: 'pattern matches everything' };

  return { rule: { priority, action: { type: action }, condition } };
}

// Thousands of filters are just ||host^. Chrome limits the number of rules, not of hosts, so hosts whose rules are otherwise the
// same share one rule. A host is left out when its parent domain is already in the group.
function mergeHosts(rules) {
  const groups = new Map();
  const rest = [];
  for (const rule of rules) {
    const host = WHOLE_HOST.exec(rule.condition.urlFilter ?? '')?.[1];
    if (!host || !HOST.test(host)) { rest.push(rule); continue; }
    const { urlFilter, ...condition } = rule.condition;
    const key = JSON.stringify([rule.priority, rule.action, condition]);
    if (!groups.has(key)) groups.set(key, { ...rule, condition, hosts: new Set() });
    groups.get(key).hosts.add(host);
  }
  const merged = [];
  for (const { priority, action, condition, hosts } of groups.values()) {
    const kept = [...hosts].filter((host) => !parentDomains(host).some((parent) => hosts.has(parent))).sort();
    for (let i = 0; i < kept.length; i += HOSTS_PER_RULE) {
      merged.push({ priority, action, condition: { ...condition, requestDomains: kept.slice(i, i + HOSTS_PER_RULE) } });
    }
  }
  return [...merged, ...rest];
}

function parentDomains(host) {
  const labels = host.split('.');
  return labels.slice(1, -1).map((_, i) => labels.slice(i + 1).join('.'));
}

// Converts the lines of a list. Returns the numbered rules and a count of what was skipped.
export function convertNetwork(lines) {
  const skipped = {};
  const seen = new Set();
  const rules = [];
  for (const line of lines) {
    const filter = parseFilter(line);
    if (!filter) continue;
    if (filter.options.some(({ name }) => name === 'generichide' || name === 'elemhide')) continue; // see convert-hiding.mjs
    const { rule, skip } = toRule(filter);
    if (skip) { skipped[skip] = (skipped[skip] ?? 0) + 1; continue; }
    const key = JSON.stringify(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(rule);
  }
  return { rules: mergeHosts(rules).map((rule, i) => ({ id: i + 1, ...rule })), skipped };
}
