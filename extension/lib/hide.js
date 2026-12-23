// Hides the empty boxes that blocked ads leave behind, and cookie banners, with stylesheets that are added while a page loads.
import { hideAdvanced } from '../hide/advanced.js';
import { hostOf, isPaused } from './sites.js';

const GROUPS = ['ads', 'cookies']; // each has its own switch, and its own files: hide/ads.css and hide/ads.json
const tables = {}; // hide/*.json, read once

const readTable = (group) => (tables[group] ??= fetch(chrome.runtime.getURL(`hide/${group}.json`)).then((file) => file.json()));

// The names under which 'www.example.co.uk' can be in the table: itself, its parent domains, and the same with '*' in place of
// the ending: 'www.example.*' and 'example.*'. Also works for addresses in a home network: '192.168.1.5' is found as '192.168.*'.
export function namesOf(host) {
  const labels = host.split('.');
  if (labels.length === 1) return [host]; // localhost
  const endings = /(^|\.)(\w{2,3}\.[a-z]{2}|\d+\.\d+)$/.test(host) ? [1, 2] : [1]; // how many labels: 'com' is one, 'co.uk' is two
  const names = [];
  for (let i = 0; i < labels.length - 1; i++) {
    names.push(labels.slice(i).join('.'));
    for (const ending of endings) if (labels.length - i > ending) names.push(`${labels.slice(i, -ending).join('.')}.*`);
  }
  return names;
}

// Returns { generic, selectors, styles, advanced }: whether the every-site stylesheet applies on this host, the other selectors to
// hide, pieces of stylesheet, and the filters for hide/advanced.js.
export function hidingFor(host, { sites, styles, advanced, except, careful, noGeneric, noHiding }) {
  const names = namesOf(host);
  if (names.some((name) => noHiding.includes(name))) return { generic: false, selectors: [], styles: [], advanced: [] };
  const generic = !names.some((name) => noGeneric.includes(name));
  const excepted = new Set(names.flatMap((name) => except[name] ?? []));
  const from = (table, selectorOf = (selector) => selector) => names.flatMap((name) => table[name] ?? []).filter((entry) => !excepted.has(selectorOf(entry)));
  const selectors = from(sites);
  if (generic) selectors.push(...careful.filter(([, hosts]) => !names.some((name) => hosts.includes(name))).map(([selector]) => selector));
  return {
    generic, selectors,
    styles: from(styles).map((filter) => filter.replace(/:style\((.+)\)$/, ' { $1 }')),
    advanced: from(advanced, ({ selector }) => selector),
  };
}

// The host of the page that a frame is in. A page that Chrome loads ahead of time is not in the tab yet, so this goes from frame
// to parent instead of asking what the tab shows.
async function pageHost(frame) {
  while (frame?.parentDocumentId) frame = await chrome.webNavigation.getFrame({ documentId: frame.parentDocumentId });
  return hostOf(frame?.url);
}

// Called for every page and frame that starts loading.
export async function hideBoxes(frame, settings) {
  const { tabId, documentId, url } = frame;
  if (!/^https?:/.test(url)) return;
  const host = hostOf(url);
  if (isPaused(host, settings.paused)) return;
  if (settings.paused.length && isPaused(await pageHost(frame), settings.paused)) return;
  const target = { tabId, documentIds: [documentId] };
  const add = (css) => chrome.scripting.insertCSS({ target, origin: 'USER', ...css });
  await Promise.all(GROUPS.filter((group) => settings[group]).map(async (group) => {
    const { generic, selectors, styles, advanced } = hidingFor(host, await readTable(group));
    await Promise.all([
      generic && add({ files: [`hide/${group}.css`] }),
      // A rule each, because Chrome drops the whole rule when it does not know one of the selectors in it.
      selectors.length && add({ css: selectors.map((selector) => `${selector} { display: none !important; }`).join('\n') }),
      styles.length && add({ css: styles.join('\n') }),
      advanced.length && chrome.scripting.executeScript({ target, func: hideAdvanced, args: [advanced], injectImmediately: true }),
    ]);
  }));
}
