// Makes the rules that clean links and send privacy signals.
import { PRIORITY } from './convert-network.mjs';

const PAGES = ['main_frame', 'sub_frame'];

// params: [{ param, hosts }], where no hosts means every site. keep: names that are never removed everywhere, and 'site:example.com'
// for sites whose links are left alone. noCookies: addresses of trackers that cannot be blocked.
export function linkRules({ params, keep, noCookies }) {
  const leftAlone = keep.filter((line) => line.startsWith('site:')).map((line) => line.slice(5));
  const tooCommon = new Set(keep);
  const everywhere = new Set();
  const bySite = new Map();
  for (const { param, hosts } of params) {
    if (!hosts.length && !tooCommon.has(param)) everywhere.add(param);
    for (const host of hosts) {
      if (!bySite.has(host)) bySite.set(host, new Set());
      bySite.get(host).add(param);
    }
  }

  // Chrome uses one of these rules per address, so the rule for a site has the names for every site in it too. Sites with the same
  // names share a rule.
  const groups = new Map();
  for (const [host, names] of bySite) {
    for (const [parent, more] of bySite) if (host.endsWith(`.${parent}`)) for (const name of more) names.add(name);
    const key = [...names].filter((name) => !everywhere.has(name)).sort().join(' ');
    if (key) groups.set(key, [...(groups.get(key) ?? []), host]);
  }
  const clean = (names, priority, condition) => ({
    priority, // Chrome leaves the address alone when none of the names is in it
    action: { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: names } } } },
    condition: { ...condition, ...(leftAlone.length && { excludedRequestDomains: leftAlone }), resourceTypes: PAGES },
  });
  const all = [...everywhere].sort();
  const depth = (hosts) => Math.max(...hosts.map((host) => host.split('.').length)); // the rule for a part of a site goes first
  const rules = [
    clean(all, 1, {}),
    ...[...groups].map(([names, hosts]) => clean([...all, ...names.split(' ')], depth(hosts), { requestDomains: hosts.sort() })),
    {
      priority: PRIORITY.allowSite + 1, // Chrome skips this one when an exception with the same number or a higher one matches
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Sec-GPC', operation: 'set', value: '1' }, { header: 'DNT', operation: 'set', value: '1' }] },
      condition: { resourceTypes: [...PAGES, 'xmlhttprequest', 'ping', 'other'] },
    },
    { priority: PRIORITY.block, action: { type: 'block' }, condition: { resourceTypes: ['ping', 'csp_report'], domainType: 'thirdParty' } },
    // Trackers that sites break without. They are let through, but do not get to know who you are.
    ...noCookies.map((urlFilter) => ({
      priority: PRIORITY.allowSite + 2,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'cookie', operation: 'remove' }, { header: 'referer', operation: 'remove' },
          { header: 'Sec-GPC', operation: 'set', value: '1' }, { header: 'DNT', operation: 'set', value: '1' }, // only the strongest rule changes headers
        ],
        responseHeaders: [{ header: 'set-cookie', operation: 'remove' }],
      },
      condition: { urlFilter, domainType: 'thirdParty' },
    })),
  ];
  return { rules: rules.map((rule, i) => ({ id: i + 1, ...rule })), everywhere: all.length, sites: bySite.size };
}
