// Turns the page fixes of a list into tables for extension/fixes/library.js.
//
//   example.com##+js(set, adsBlocked, false)    run "set" with these arguments on example.com
//   example.com#@#+js(set, adsBlocked, false)   not this one on example.com
//   example.com#@#+js()                         none at all on example.com

const LINE = /^([^#\s]*)#(@?)#\+js\((.*)\)$/;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/;

const TABLES = 8; // a page loads one or two of them, so more tables means less to read per page

// The names that lists use, and what they are called in library.js. A list may use the short or the long name.
const NAMES = {
  set: 'set-constant set trusted-set-constant trusted-set',
  stopOnRead: 'abort-on-property-read aopr',
  stopOnWrite: 'abort-on-property-write aopw',
  stopScript: 'abort-current-script acs abort-current-inline-script acis',
  stopOnStack: 'abort-on-stack-trace aost',
  editWhenSet: 'edit-object-on-setter trusted-edit-object-on-setter',
  stopListener: 'prevent-addEventListener aeld addEventListener-defuser',
  stopTimeout: 'prevent-setTimeout nostif no-setTimeout-if setTimeout-defuser',
  stopInterval: 'prevent-setInterval nosiif no-setInterval-if setInterval-defuser',
  stopAnimation: 'prevent-requestAnimationFrame norafif no-requestAnimationFrame-if',
  fastTimeout: 'adjust-setTimeout nano-stb nano-setTimeout-booster',
  fastInterval: 'adjust-setInterval nano-sib nano-setInterval-booster',
  stopWindows: 'prevent-window-open nowoif window.open-defuser no-window-open-if',
  stopRefresh: 'prevent-refresh refresh-defuser',
  stopNewTabs: 'disable-newtab-links',
  stopAlerts: 'alert-buster',
  closeWindow: 'close-window window-close-if',
  stopNavigation: 'prevent-navigation',
  stopEval: 'noeval noeval-silent',
  stopEvalIf: 'prevent-eval-if noeval-if',
  replaceArgument: 'trusted-replace-argument',
  stopCall: 'trusted-suppress-native-method',
  sameInFrames: 'trusted-prevent-dom-bypass',
  stopElementCall: 'trusted-override-element-method',
  replaceResult: 'trusted-replace-outbound-text',
  editArgument: 'trusted-edit-inbound-object edit-inbound-object',
  stopInnerHtml: 'prevent-innerHTML',
  stopClipboard: 'prevent-clipboard-write',
  stopCanvas: 'prevent-canvas',
  stopWebRtc: 'nowebrtc',
  spoofStyle: 'spoof-css',
  answerFetch: 'prevent-fetch no-fetch-if trusted-prevent-fetch',
  answerXhr: 'prevent-xhr no-xhr-if trusted-prevent-xhr',
  removeJson: 'json-prune',
  removeJsonInFetch: 'json-prune-fetch-response',
  removeJsonInXhr: 'json-prune-xhr-response',
  editJson: 'json-edit trusted-json-edit',
  editJsonInFetch: 'json-edit-fetch-response trusted-json-edit-fetch-response',
  editJsonInXhr: 'json-edit-xhr-response trusted-json-edit-xhr-response',
  editJsonLinesInFetch: 'jsonl-edit-fetch-response trusted-jsonl-edit-fetch-response',
  editJsonLinesInXhr: 'jsonl-edit-xhr-response trusted-jsonl-edit-xhr-response',
  editFetchRequest: 'json-edit-fetch-request trusted-json-edit-fetch-request',
  replaceInFetch: 'trusted-replace-fetch-response trusted-rpfr',
  replaceInXhr: 'trusted-replace-xhr-response',
  removeXml: 'xml-prune mpegdash-prune',
  removeFromPlaylist: 'm3u-prune',
  cookie: 'set-cookie trusted-set-cookie',
  cookieAndReload: 'set-cookie-reload trusted-set-cookie-reload',
  removeCookies: 'remove-cookie cookie-remover',
  local: 'set-local-storage-item trusted-set-local-storage-item',
  session: 'set-session-storage-item trusted-set-session-storage-item',
  click: 'trusted-click-element',
  removeAttribute: 'remove-attr ra',
  removeClass: 'remove-class rc',
  setAttribute: 'set-attr trusted-set-attr',
  removeText: 'remove-node-text rmnt',
  replaceText: 'replace-node-text rpnt trusted-replace-node-text trusted-rpnt',
  straightenLinks: 'href-sanitizer',
  addHtml: 'trusted-create-html',
  noBlockerFound: 'nofab fuckadblock.js-3.2.0',
  noBlockAdBlock: 'nobab nobab2 bab-defuser',
  noPopAds: 'popads.net popads-dummy',
};
const NAME_OF = new Map(Object.entries(NAMES).flatMap(([ours, theirs]) => theirs.split(' ').map((name) => [name, ours])));

// Splits 'set, a.b, "x, y"' at the commas. A comma that belongs to an argument is written as \, or the argument is in quotes.
export function splitArguments(text) {
  const list = [];
  let rest = text.trim();
  while (rest !== '') {
    const [quoted, , inside] = /^(["'`])((?:\\.|(?!\1)[^\\])*)\1\s*(?:,|$)/s.exec(rest) ?? [];
    if (quoted !== undefined) {
      list.push(inside);
      rest = rest.slice(quoted.length).trim();
      if (quoted.endsWith(',') && rest === '') list.push('');
      continue;
    }
    const [piece] = /^(?:\\.|[^\\,])*/s.exec(rest);
    list.push(piece.trim().replaceAll('\\,', ','));
    rest = rest.slice(piece.length);
    if (rest === ',') list.push('');
    rest = rest.slice(1).trim();
  }
  return list;
}

// Some fixes write the same thing in more than one way. This returns [our name, ...arguments], or null for one we do not have.
export function toFix(text) {
  const [listName, ...args] = splitArguments(text);
  const name = NAME_OF.get(listName?.replace(/\.js$/, ''));
  if (!name) return null;
  if (name === 'click') return [name, splitSelectors(args[0] ?? ''), ...args.slice(1)];
  if (name === 'cookie' && listName === 'set-cookie') { // name, value, path, then words such as "reload"
    const [key, value, path, ...rest] = args;
    return [rest.includes('reload') ? 'cookieAndReload' : 'cookie', key, value ?? '', '', path ?? ''];
  }
  return [name, ...args];
}

// 'a, b:is(c, d)' is two selectors, to be clicked one after the other.
function splitSelectors(text) {
  const list = [''];
  let depth = 0;
  let quote = '';
  for (const c of text) {
    if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--;
    if (c === ',' && !quote && depth === 0) list.push(''); else list[list.length - 1] += c;
  }
  return list.map((selector) => selector.trim()).filter(Boolean);
}

const isInside = (host, site) => host === site || host.endsWith(`.${site}`);

// A site, its parts and its exceptions have to be in the same table, so this goes by the last two parts of the name.
export function tableOf(host) {
  let sum = 0;
  for (const c of host.split('.').slice(-2).join('.')) sum = (sum * 31 + c.charCodeAt(0)) % 65521;
  return sum % TABLES;
}

// Returns { tables: [{ hosts, fixes, sites, not }], counts }.
export function convertFixes(lines) {
  const wanted = new Map(); // fix as text -> set of hosts
  const except = new Map(); // the same, for exceptions
  const never = new Set(); // hosts without any fixes
  const skipped = {};
  const skip = (reason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };

  for (const line of lines) {
    if (line.startsWith('!')) continue;
    const [, hostText, exception, call] = LINE.exec(line) ?? [];
    if (call === undefined) continue;
    const all = hostText.toLowerCase().split(',').filter(Boolean);
    const hosts = all.filter((host) => HOST.test(host));
    if (exception && !call.trim()) { for (const host of hosts) never.add(host); continue; }
    const fix = toFix(call);
    if (!fix) { skip(`no fix called "${splitArguments(call)[0]}"`); continue; }
    const into = exception ? except : wanted;
    const key = JSON.stringify(fix);
    if (!into.has(key)) into.set(key, new Set());
    for (const host of hosts) into.get(key).add(host);
    if (exception) continue;
    if (!hosts.length) skip('site name with a wildcard');
    for (const host of all) if (host.startsWith('~') && HOST.test(host.slice(1))) { // everywhere on the site but here
      if (!except.has(key)) except.set(key, new Set());
      except.get(key).add(host.slice(1));
    }
  }

  const tables = Array.from({ length: TABLES }, () => ({ fixes: [], sites: {}, not: {} }));
  let count = 0;
  for (const [key, hosts] of wanted) {
    const numbers = new Map(); // table -> number of this fix in it
    const exceptions = [...(except.get(key) ?? [])];
    for (const host of hosts) {
      if ([...exceptions, ...never].some((other) => isInside(host, other))) continue;
      const table = tables[tableOf(host)];
      if (!numbers.has(table)) numbers.set(table, table.fixes.push(JSON.parse(key)) - 1);
      const number = numbers.get(table);
      (table.sites[host] ??= []).push(number);
      count++;
      for (const other of exceptions) if (isInside(other, host)) (table.not[other] ??= []).push(number);
    }
  }
  for (const host of never) {
    const table = tables[tableOf(host)];
    const above = Object.keys(table.sites).filter((site) => isInside(host, site)).flatMap((site) => table.sites[site]);
    if (above.length) table.not[host] = [...new Set([...(table.not[host] ?? []), ...above])];
  }
  return { tables, counts: { fixes: count, sites: tables.reduce((sum, table) => sum + Object.keys(table.sites).length, 0), skipped } };
}
