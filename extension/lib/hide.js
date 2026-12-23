// Hides the empty boxes that blocked ads leave behind, with stylesheets that are added while a page loads.
import { hostOf, isPaused } from './sites.js';

let table; // hide/sites.json, read once

async function readTable() {
  table ??= await (await fetch(chrome.runtime.getURL('hide/sites.json'))).json();
  return table;
}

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

// Returns { generic, selectors }: whether the every-site stylesheet applies on this host, and the other selectors to hide.
export function selectorsFor(host, { sites, except, careful, noGeneric, noHiding }) {
  const names = namesOf(host);
  if (names.some((name) => noHiding.includes(name))) return { generic: false, selectors: [] };
  const generic = !names.some((name) => noGeneric.includes(name));
  const excepted = new Set(names.flatMap((name) => except[name] ?? []));
  const selectors = names.flatMap((name) => sites[name] ?? []).filter((selector) => !excepted.has(selector));
  if (generic) selectors.push(...careful.filter(([, hosts]) => !names.some((name) => hosts.includes(name))).map(([selector]) => selector));
  return { generic, selectors };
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
  if (!settings.ads || !/^https?:/.test(url)) return;
  const host = hostOf(url);
  if (isPaused(host, settings.paused)) return;
  if (settings.paused.length && isPaused(await pageHost(frame), settings.paused)) return;
  const { generic, selectors } = selectorsFor(host, await readTable());
  const target = { tabId, documentIds: [documentId] };
  const add = (css) => chrome.scripting.insertCSS({ target, origin: 'USER', ...css });
  await Promise.all([
    generic && add({ files: ['hide/generic.css'] }),
    selectors.length && add({ css: `${selectors.join(',\n')} { display: none !important; }` }),
  ]);
}
