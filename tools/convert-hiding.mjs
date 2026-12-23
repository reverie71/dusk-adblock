// Turns the hiding filters of a list ("hide this box") into a stylesheet and a table of sites.
//
//   ##.ad-banner              hide on every site
//   example.com##.promo       hide on example.com
//   example.*##.promo         hide on example.com, example.de and so on
//   example.com#@#.ad-banner  do not hide on example.com
//   @@||example.com^$generichide          none of the every-site selectors on example.com
//   @@$generichide,domain=a.com|b.com     the same for a list of sites
// $elemhide instead of $generichide means: hide nothing at all there.

import { namesOf } from '../extension/lib/hide.js';

const FILTER = /^([^#]*)(##|#@#|#\?#)(.+)$/;
const HOST = /^[a-z0-9.-]+(\.\*)?$/; // example.com, or example.* for every ending

// Selectors that only blockers with their own selector engine understand, or a :has() inside a :has(). Chrome would reject them.
const NOT_CSS = /:(has-text|contains|-abp-|matches-|min-text-length|upward|xpath|style|remove|watch-attr|others|properties)|:has\([^)]*:has\(|^\+js|[{}]/;

const SELECTORS_PER_BLOCK = 50; // one selector that Chrome rejects takes its whole block down, so blocks are small

// Reads a line that switches hiding off. Returns { kind, hosts } or null. An exception for some pages of a site counts for the
// whole site: showing an empty box is better than breaking a page.
function siteException(line) {
  if (!line.startsWith('@@')) return null;
  const dollar = line.lastIndexOf('$');
  const options = line.slice(dollar + 1).split(',');
  const kind = ['elemhide', 'generichide'].find((name) => options.includes(name));
  if (!kind) return null;
  const list = options.find((option) => option.startsWith('domain='))?.slice(7).split('|');
  const host = /^@@(?:\|\||:\/\/)([a-z0-9.*-]+)/.exec(line.slice(0, dollar))?.[1].replace(/\.$/, '.*'); // '://192.168.' is a start
  return { kind, hosts: list ?? (host ? [host] : []) };
}

export function convertHiding(lines) {
  const everywhere = new Set();
  const sites = {}; // host -> selectors
  const exceptions = new Map(); // selector -> hosts ('' means every site)
  const skipHosts = { generichide: new Set(), elemhide: new Set() };
  let skipped = 0;

  for (const line of lines) {
    const off = siteException(line);
    if (off) {
      if (!off.hosts.length || !off.hosts.every((host) => HOST.test(host))) skipped++;
      else for (const host of off.hosts) skipHosts[off.kind].add(host);
      continue;
    }
    if (line.startsWith('!')) continue;
    const match = FILTER.exec(line);
    if (!match) continue;
    const [, hostText, kind, selector] = match;
    const hosts = hostText.toLowerCase().split(',');
    if (kind === '#@#') {
      if (!exceptions.has(selector)) exceptions.set(selector, new Set());
      for (const host of hosts) exceptions.get(selector).add(host);
      continue;
    }
    if (NOT_CSS.test(selector) || hosts.some((host) => host && !HOST.test(host))) { skipped++; continue; }
    if (!hostText) everywhere.add(selector);
    else for (const host of hosts) (sites[host] ??= new Set()).add(selector);
  }

  // Most every-site selectors go in the stylesheet. The few with an exception somewhere are kept apart, with the hosts to skip.
  const plain = [];
  const careful = [];
  for (const selector of everywhere) {
    const except = exceptions.get(selector);
    if (!except) plain.push(selector);
    else if (!except.has('')) careful.push([selector, [...except].sort()]);
  }
  for (const [host, selectors] of Object.entries(sites)) {
    sites[host] = [...selectors].filter((s) => !exceptions.get(s)?.has(host) && !exceptions.get(s)?.has(''));
    if (!sites[host].length) delete sites[host];
  }

  // An exception on a part of a site: 'example.com##.ad' with 'news.example.com#@#.ad'.
  const except = {};
  for (const [selector, hosts] of exceptions) {
    for (const host of hosts) if (host && namesOf(host).some((name) => sites[name]?.includes(selector))) (except[host] ??= []).push(selector);
  }

  const blocks = [];
  for (let i = 0; i < plain.length; i += SELECTORS_PER_BLOCK) {
    blocks.push(plain.slice(i, i + SELECTORS_PER_BLOCK).join(',\n') + ' { display: none !important; }\n');
  }
  return {
    css: blocks.join(''),
    table: { sites, except, careful, noGeneric: [...skipHosts.generichide].sort(), noHiding: [...skipHosts.elemhide].sort() },
    counts: { everywhere: plain.length, careful: careful.length, sites: Object.keys(sites).length, skipped },
  };
}
