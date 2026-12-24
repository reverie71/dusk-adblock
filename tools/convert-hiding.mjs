// Turns the hiding filters of a list ("hide this box") into a stylesheet and a table of sites.
//
//   ##.ad-banner              hide on every site
//   example.com##.promo       hide on example.com
//   example.*##.promo         hide on example.com, example.de and so on
//   example.com#@#.ad-banner  do not hide on example.com
//   @@||example.com^$generichide          none of the every-site selectors on example.com
//   @@$generichide,domain=a.com|b.com     the same for a list of sites
//   example.com##.wall:style(height: auto)        change how it looks instead of hiding it
//   example.com##.post:has-text(Sponsored)        needs more than a stylesheet, see steps.mjs and extension/hide/advanced.js
// $elemhide instead of $generichide means: hide nothing at all there.

import { namesOf } from '../extension/lib/hide.js';
import { needsSteps, toSteps } from './steps.mjs';

const FILTER = /^([^#\s]*)(##|#@#|#\?#|#@\?#)(.+)$/;
const HOST = /^[a-z0-9.-]+(\.\*)?$/; // example.com, or example.* for every ending

// Not for us: page fixes (see convert-fixes.mjs), and a :has() inside a :has(), which Chrome rejects.
const NOT_HIDING = /^\+js\(|^\^|:has\([^)]*:has\(|:-abp-properties\(/;
const STYLE = /^(.+):style\(([^{}]+)\)$/;
const LOADS = /:style\(.*(url\(|image-set\(|\\|\/\s*\/)/i; // a style that makes the page load something. uBlock Origin refuses these too

const SELECTORS_PER_BLOCK = 50; // one selector that Chrome rejects takes its whole block down, so blocks are small

export const OFF_WORDS = { elemhide: ['elemhide', 'ehide'], generichide: ['generichide', 'ghide'] }; // the long name and the short one

// Reads a line that switches hiding off. Returns { kind, hosts } or null. An exception for some pages of a site counts for the
// whole site: showing an empty box is better than breaking a page.
function siteException(line) {
  if (!line.startsWith('@@')) return null;
  const dollar = line.lastIndexOf('$');
  const options = line.slice(dollar + 1).split(',');
  const kind = Object.keys(OFF_WORDS).find((name) => OFF_WORDS[name].some((word) => options.includes(word)));
  if (!kind) return null;
  const list = options.find((option) => /^(domain|from)=/.test(option))?.replace(/^\w+=/, '').split('|');
  const host = /^@@(?:\|\||:\/\/)([a-z0-9.*-]+)/.exec(line.slice(0, dollar))?.[1].replace(/\.$/, '.*'); // '://192.168.' is a start
  return { kind, hosts: list ?? (host ? [host] : []) };
}

export function convertHiding(lines) {
  const everywhere = new Set();
  const sites = {}; // host -> selectors
  const styles = {}; // host -> pieces of stylesheet
  const advanced = {}; // host -> filters in steps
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
    const [, hostText, kind] = match;
    const selector = match[3].replace(/:others$/, ':others()'); // both ways are used
    const hosts = hostText.toLowerCase().split(',');
    if (kind === '#@#' || kind === '#@?#') {
      if (!exceptions.has(selector)) exceptions.set(selector, new Set());
      for (const host of hosts) exceptions.get(selector).add(host);
      continue;
    }
    if (selector.startsWith('+js(')) continue;
    if (NOT_HIDING.test(selector) || LOADS.test(selector) || hosts.some((host) => host && !HOST.test(host))) { skipped++; continue; }
    const style = STYLE.exec(selector);
    if (style && !needsSteps(style[1])) {
      if (hostText) for (const host of hosts) (styles[host] ??= new Set()).add(selector); else skipped++;
    } else if (needsSteps(selector)) {
      if (hostText && toSteps(selector)) for (const host of hosts) (advanced[host] ??= new Set()).add(selector); else skipped++;
    } else if (/[{}]/.test(selector)) skipped++;
    else if (!hostText) everywhere.add(selector);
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
  for (const table of [sites, styles, advanced]) {
    for (const [host, selectors] of Object.entries(table)) {
      table[host] = [...selectors].filter((s) => !exceptions.get(s)?.has(host) && !exceptions.get(s)?.has(''));
      if (!table[host].length) delete table[host];
    }
  }

  // An exception on a part of a site: 'example.com##.ad' with 'news.example.com#@#.ad'.
  const except = {};
  for (const [selector, hosts] of exceptions) {
    const isUsed = (name) => [sites, styles, advanced].some((table) => table[name]?.includes(selector));
    for (const host of hosts) if (host && namesOf(host).some(isUsed)) (except[host] ??= []).push(selector);
  }

  const blocks = [];
  for (let i = 0; i < plain.length; i += SELECTORS_PER_BLOCK) {
    blocks.push(plain.slice(i, i + SELECTORS_PER_BLOCK).join(',\n') + ' { display: none !important; }\n');
  }
  return {
    css: blocks.join(''),
    table: { sites, styles, advanced: withSteps(advanced), except, careful, noGeneric: [...skipHosts.generichide].sort(), noHiding: [...skipHosts.elemhide].sort() },
    counts: { everywhere: plain.length, careful: careful.length, sites: Object.keys(sites).length, styles: Object.keys(styles).length, advanced: Object.keys(advanced).length, skipped },
  };
}

// The selector stays in the table next to its steps, because exceptions name it.
function withSteps(table) {
  return Object.fromEntries(Object.entries(table).map(([host, selectors]) => [host, selectors.map((selector) => ({ selector, ...toSteps(selector) }))]));
}
