// Scripts that run inside pages: the YouTube one, and the one that says no to cookie banners.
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
  await chrome.scripting.unregisterContentScripts();
  if (scripts.length) await chrome.scripting.registerContentScripts(scripts);
}
