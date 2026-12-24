// Turns the network filters of a list ("block this address") into rules for Chrome's declarativeNetRequest API.
//
// A filter looks like   ||ads.example.com^$script,third-party   or, with @@ in front, it is an exception.
// Filters that Chrome's rules cannot express are skipped and counted by reason, so the build can report them.
//
// Some filters are not about blocking a request. They are collected apart:
//   ||bad.example^$document          a whole site to warn about. $all is that, and everything that other sites load from it
//   $removeparam=utm_source          a tracking parameter to take out of addresses
//   ||t.example/go?$urlskip=?url     a link that hides its real address in a parameter
import { OFF_WORDS } from './convert-hiding.mjs';

// Higher numbers win. At the same number Chrome prefers allow over block, and block over redirect.
export const PRIORITY = { block: 1, standIn: 2, allow: 2, important: 3, allowSite: 4 };

const HOSTS_PER_RULE = 2000;

const MAX_REGEX_RULES = 900; // Chrome takes 1000 per extension

const TYPES = {
  script: 'script', image: 'image', stylesheet: 'stylesheet', font: 'font', media: 'media', object: 'object',
  xmlhttprequest: 'xmlhttprequest', subdocument: 'sub_frame', ping: 'ping', websocket: 'websocket', other: 'other',
};
const EVERY_TYPE = Object.values(TYPES);
const METHODS = ['connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put'];

// Short names for the same options.
const LONG_NAMES = {
  '3p': 'third-party', '1p': 'first-party', xhr: 'xmlhttprequest', css: 'stylesheet', frame: 'subdocument', beacon: 'ping', doc: 'document', from: 'domain',
};

const HIDING_FILTER = /#[@?$%]*#/;
const REGEX = /^\/(.+)\/$/;
// Chrome's regular expressions are simpler than JavaScript's: no looking ahead or back, no \1, no {1000} and more, and not too big.
const NOT_FOR_CHROME = /\(\?[=!<]|\\[1-9]|\{(\d*,)?\d{4,}/;
// Options that parseFilter could not split, because one of them has a comma or a regular expression in it.
const UNREAD_OPTIONS = new RegExp(`\\$~?(${[...Object.keys(TYPES), ...Object.keys(LONG_NAMES), 'third-party', 'domain', 'removeparam', 'replace', 'header', 'ipaddress'].join('|')})\\b`);
const OPTIONS = /^~?[a-z0-9_-]+(=[^,]*)?(,~?[a-z0-9_-]+(=[^,]*)?)*$/i;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const WHOLE_HOST = /^\|\|([a-z0-9.-]+)\^$/;

// Splits one line into its parts. Returns null for comments, headers and hiding filters.
export function parseFilter(line) {
  if (!line || line.startsWith('!') || line.startsWith('[') || HIDING_FILTER.test(line)) return null;
  const allow = line.startsWith('@@');
  let pattern = allow ? line.slice(2) : line;
  let options = [];
  const dollar = /^\/.+[^\\]\/\$/.test(pattern) ? pattern.lastIndexOf('/$') + 1 : pattern.lastIndexOf('$'); // a regular expression may have a $ in it
  if (dollar >= 0 && OPTIONS.test(pattern.slice(dollar + 1))) {
    options = pattern.slice(dollar + 1).split(',').map((text) => {
      const [, not, name, value] = /^(~?)([^=]+)=?(.*)$/.exec(text);
      const lower = name.toLowerCase();
      if (lower === 'first-party' || lower === '1p') return { name: 'third-party', not: not !== '~', value };
      return { name: LONG_NAMES[lower] ?? lower, not: not === '~', value };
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

// Returns { rule }, { site }, { rule, site }, { param, hosts }, { wrapper } or { skip: 'reason' }.
// `tooBig` has the regular expressions Chrome refuses, and `standIns` says which stand-in file goes with a name in a list: { 'noopjs': { file: 'empty.js', types: ['script'] } }.
export function toRule({ allow, pattern, options }, standIns = {}, tooBig = new Set()) {
  const has = (name) => options.some((option) => option.name === name);
  const isRegex = REGEX.test(pattern) && /[\\^$()[\]{}+?|*]/.test(pattern);
  if (!/^[\x21-\x7e]*$/.test(pattern)) return { skip: 'special characters' };
  if (UNREAD_OPTIONS.test(pattern)) return { skip: 'options with a regular expression' };
  if (isRegex && (NOT_FOR_CHROME.test(pattern) || tooBig.has(pattern.slice(1, -1)))) return { skip: 'regular expression that Chrome does not take' };
  if (has('removeparam')) return toParam(allow, pattern, options);
  if (has('urlskip')) return toWrapper(allow, pattern, options);

  const isPage = !allow && options.some(({ name, not }) => ['document', 'all'].includes(name) && !not);
  const site = isPage && options.every(({ name }) => ['document', 'all', 'popup', 'reason'].includes(name)) ? WHOLE_HOST.exec(pattern)?.[1] : undefined;
  if (site && !has('all')) return { site };

  const condition = {};
  const types = [];
  const notTypes = [];
  let action = { type: allow ? 'allow' : 'block' };
  let priority = PRIORITY[action.type];
  let standIn;
  let everything = false;

  for (const { name, not, value } of options) {
    if (TYPES[name]) (not ? notTypes : types).push(TYPES[name]);
    else if (name === 'third-party') condition.domainType = not ? 'firstParty' : 'thirdParty';
    else if (name === 'match-case') condition.isUrlFilterCaseSensitive = true;
    else if (name === 'domain' || name === 'to') {
      const sites = parseSites(value);
      if (!sites) return { skip: 'site name with a wildcard' };
      if (sites.include.length) condition[name === 'to' ? 'requestDomains' : 'initiatorDomains'] = sites.include;
      if (sites.exclude.length) condition[name === 'to' ? 'excludedRequestDomains' : 'excludedInitiatorDomains'] = sites.exclude;
    } else if (name === 'denyallow') { // everything but these
      const sites = parseSites(value);
      if (!sites?.include.length) return { skip: 'site name with a wildcard' };
      condition.excludedRequestDomains = [...(condition.excludedRequestDomains ?? []), ...sites.include];
    } else if (name === 'method') {
      const methods = value.toLowerCase().split('|');
      const plain = methods.filter((method) => METHODS.includes(method));
      const left = methods.filter((method) => METHODS.includes(method.slice(1)) && method.startsWith('~')).map((method) => method.slice(1));
      if (plain.length + left.length !== methods.length) return { skip: 'option "method"' };
      if (plain.length) condition.requestMethods = plain;
      if (left.length) condition.excludedRequestMethods = left;
    } else if (name === 'all') everything = true;
    else if (name === 'important') priority = PRIORITY.important;
    else if (name === 'redirect' && !allow) standIn = value.replace(/:-?\d+$/, ''); // a number after it is only an order
    else if (name === 'document' && not) continue; // a rule leaves whole pages alone unless it names them
    else if (name === 'document' && allow) { action = { type: 'allowAllRequests' }; priority = PRIORITY.allowSite; }
    else if (name === 'document') continue; // see below
    else if (name === 'popup' && options.some((o) => TYPES[o.name])) continue; // the other types still apply
    else if (name === 'reason') continue; // only a word to show
    else return { skip: `option "${name}"` };
  }

  if (isPage && !everything) return { skip: 'whole pages, but not a whole site' };

  // The filter asks for a stand-in. When we do not have that one, a plain block does the job.
  if (standIn !== undefined && standIns[standIn]) {
    const { file, types: ownTypes } = standIns[standIn];
    action = { type: 'redirect', redirect: { extensionPath: `/stand-ins/${file}` } };
    if (priority < PRIORITY.important) priority = PRIORITY.standIn;
    if (!types.length && !notTypes.length) types.push(...ownTypes);
  } else if (standIn !== undefined) priority = Math.max(PRIORITY.block, priority === PRIORITY.important ? priority : 0);

  if (action.type === 'allowAllRequests') {
    if (types.length || notTypes.length) return { skip: 'site exception with types' };
    condition.resourceTypes = ['main_frame', 'sub_frame'];
  } else if (types.length) condition.resourceTypes = [...new Set(types)];
  else if (everything) condition.resourceTypes = EVERY_TYPE;
  else if (notTypes.length) condition.excludedResourceTypes = ['main_frame', ...new Set(notTypes)];

  if (isRegex) condition.regexFilter = pattern.slice(1, -1);
  else {
    const text = pattern.replace(/^\*+/, '').replace(/\*+$/, '');
    if (text.startsWith('||*')) return { skip: 'pattern starts with ||*' };
    if (text && text !== '|' && text !== '||') condition.urlFilter = text;
    else if (!condition.initiatorDomains && !condition.requestDomains) return { skip: 'pattern matches everything' };
  }
  return { rule: { priority, action, condition }, site };
}

// $removeparam=name, on every site or on some.
function toParam(allow, pattern, options) {
  const name = options.find((option) => option.name === 'removeparam').value;
  const others = options.filter((option) => !['removeparam', 'document', 'domain', 'subdocument', 'xmlhttprequest'].includes(option.name));
  if (allow || others.length || !/^[\w.-]+$/.test(name)) return { skip: 'removeparam with more to it' };
  const host = WHOLE_HOST.exec(pattern.replace(/\^?$/, '^'))?.[1];
  const sites = options.some((option) => option.name === 'domain') ? parseSites(options.find((option) => option.name === 'domain').value) : null;
  if (host && HOST.test(host) && !sites) return { param: name, hosts: [host] };
  if (!/^\**$/.test(pattern) || sites?.exclude.length || (sites && !sites.include.length)) return { skip: 'removeparam with more to it' };
  return { param: name, hosts: sites?.include ?? [] };
}

// $urlskip=?name. Other blockers can do more steps, but one parameter is by far the most common.
function toWrapper(allow, pattern, options) {
  const [, param] = /^\?([\w.-]+)$/.exec(options.find((option) => option.name === 'urlskip').value) ?? [];
  const others = options.filter((option) => !['urlskip', 'document', 'domain'].includes(option.name));
  if (allow || !param || others.length || REGEX.test(pattern) || !pattern) return { skip: 'urlskip with more to it' };
  return { wrapper: { urlFilter: pattern, param } };
}

// Thousands of filters are just ||host^. Chrome limits the number of rules, not of hosts, so hosts whose rules are otherwise the
// same share one rule. A host is left out when its parent domain is already in the group.
function mergeHosts(rules) {
  const groups = new Map();
  const rest = [];
  for (const rule of rules) {
    const host = WHOLE_HOST.exec(rule.condition.urlFilter ?? '')?.[1];
    if (!host || !HOST.test(host) || rule.condition.requestDomains) { rest.push(rule); continue; }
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

// The same filter always gives the same text, whatever the order of its options.
const textOf = ({ allow, pattern, options }) => `${allow}${pattern}$${options.filter(({ name }) => name !== 'badfilter').map(({ name, not, value }) => `${not}${name}=${value}`).sort()}`;

// Converts the lines of a list. Returns the numbered rules, what was collected apart, and a count of what was skipped.
export function convertNetwork(lines, standIns = {}, tooBig = new Set()) {
  const skipped = {};
  const seen = new Set();
  const rules = [];
  const sites = new Set();
  const params = []; // { param, hosts }
  const wrappers = [];
  const skip = (reason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  let regexRules = 0;

  const filters = lines.map(parseFilter).filter(Boolean);
  const has = (filter, names) => filter.options.some(({ name }) => names.includes(name));
  const cancelled = new Set(filters.filter((filter) => has(filter, ['badfilter'])).map(textOf)); // a filter that cancels another
  for (const filter of filters) {
    if (has(filter, ['badfilter', ...Object.values(OFF_WORDS).flat()]) || cancelled.has(textOf(filter))) continue;
    const { rule, site, param, hosts, wrapper, skip: reason } = toRule(filter, standIns, tooBig);
    if (reason) { skip(reason); continue; }
    if (site) sites.add(site);
    if (param) params.push({ param, hosts });
    if (wrapper) wrappers.push(wrapper);
    if (!rule) continue;
    const key = JSON.stringify(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    if (rule.condition.regexFilter && ++regexRules > MAX_REGEX_RULES) { skip('regular expression over the limit'); continue; }
    rules.push(rule);
  }
  return { rules: mergeHosts(rules).map((rule, i) => ({ id: i + 1, ...rule })), sites: [...sites], params, wrappers, skipped };
}
