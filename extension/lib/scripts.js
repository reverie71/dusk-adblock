// Scripts that run inside pages: the YouTube one, the one that says no to cookie banners, and the page fixes.
import { belongsTo, patternsFor } from './sites.js';

const YOUTUBE = ['youtube.com', 'youtube-nocookie.com'];

export async function applyScripts(settings) {
  const scripts = [];
  if (settings.youtube) {
    scripts.push({
      id: 'youtube',
      js: ['youtube/main.js'],
      matches: YOUTUBE.flatMap(patternsFor),
      excludeMatches: settings.paused.filter((site) => YOUTUBE.some((host) => belongsTo(site, host))).flatMap(patternsFor),
      world: 'MAIN', // it has to see YouTube's own data
      runAt: 'document_start',
      allFrames: true,
    });
  }
  if (settings.cookies) {
    scripts.push({
      id: 'cookies',
      js: ['cookies/reject.js'],
      matches: ['http://*/*', 'https://*/*'],
      excludeMatches: settings.paused.flatMap(patternsFor),
      runAt: 'document_end',
      allFrames: true, // some banners are a frame of their own
    });
  }
  scripts.push(...await fixScripts(settings));

  // Registering all of them takes Chrome most of a second, so only what changed is done again.
  const old = new Map((await chrome.scripting.getRegisteredContentScripts()).map((script) => [script.id, describe(script)]));
  const wanted = new Map(scripts.map((script) => [script.id, describe(script)]));
  const gone = [...old.keys()].filter((id) => old.get(id) !== wanted.get(id));
  const added = scripts.filter(({ id }) => old.get(id) !== wanted.get(id));
  if (gone.length) await chrome.scripting.unregisterContentScripts({ ids: gone });
  if (added.length) await chrome.scripting.registerContentScripts(added);
}

const describe = ({ js, matches, excludeMatches = [], world = 'ISOLATED', runAt, allFrames }) => JSON.stringify([js, [...matches].sort(), [...excludeMatches].sort(), world, runAt, allFrames]);

// The page fixes, one script per table. Each runs only on the sites in its table.
async function fixScripts(settings) {
  const index = await (await fetch(chrome.runtime.getURL('fixes/index.json'))).json();
  return index.filter(({ group }) => settings[group]).map(({ file, hosts }) => ({
    id: file,
    js: [file],
    matches: hosts.map((host) => `*://*.${host}/*`), // the site itself and everything in it
    excludeMatches: settings.paused.flatMap(patternsFor),
    world: 'MAIN', // the fixes change what the page's own scripts see
    runAt: 'document_start',
    allFrames: true,
    matchOriginAsFallback: false,
  }));
}
