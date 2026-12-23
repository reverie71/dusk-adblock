// Hides the empty boxes that blocked ads leave behind, with stylesheets that are added while a page loads.
import { hostOf, isPaused } from './sites.js';

let table; // hide/sites.json, read once

async function readTable() {
  table ??= await (await fetch(chrome.runtime.getURL('hide/sites.json'))).json();
  return table;
}

// The names under which 'www.example.co.uk' can be in the table: itself, its parent domains, and 'example.*'.
export function namesOf(host) {
  const labels = host.split('.');
  const names = [];
  for (let i = 0; i < labels.length - 1; i++) {
    names.push(labels.slice(i).join('.'));
    if (labels.length - i <= 3) names.push(`${labels[i]}.*`);
  }
  return names;
}

// Returns { generic, selectors }: whether the every-site stylesheet applies on this host, and the other selectors to hide.
export function selectorsFor(host, { sites, careful, noGeneric, noHiding }) {
  const names = namesOf(host);
  if (names.some((name) => noHiding.includes(name))) return { generic: false, selectors: [] };
  const generic = !names.some((name) => noGeneric.includes(name));
  const selectors = names.flatMap((name) => sites[name] ?? []);
  if (generic) selectors.push(...careful.filter(([, except]) => !names.some((name) => except.includes(name))).map(([selector]) => selector));
  return { generic, selectors };
}

// Called for every page and frame that starts loading.
export async function hideBoxes({ tabId, frameId, documentId, url }, settings) {
  if (!settings.ads || !/^https?:/.test(url)) return;
  const host = hostOf(url);
  if (isPaused(host, settings.paused)) return;
  if (frameId !== 0 && settings.paused.length) {
    const top = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (isPaused(hostOf(top?.url), settings.paused)) return;
  }
  const { generic, selectors } = selectorsFor(host, await readTable());
  const target = { tabId, documentIds: [documentId] };
  const add = (css) => chrome.scripting.insertCSS({ target, origin: 'USER', ...css });
  await Promise.all([
    generic && add({ files: ['hide/generic.css'] }),
    selectors.length && add({ css: `${selectors.join(',\n')} { display: none !important; }` }),
  ]);
}
