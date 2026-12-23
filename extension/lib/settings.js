// The settings and where they are kept: chrome.storage.local, on this computer only.
import { belongsTo, hostOf } from './sites.js';

export const DEFAULTS = {
  ads: true, // ads and trackers
  cookies: true, // cookie banners and other pop-ups inside pages
  links: true, // tracking links and privacy signals
  youtube: true, // YouTube ads
  paused: [], // sites where nothing is blocked
};

export async function readSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
}

// Works out what one change from the menu does to the settings:
//   { key: 'ads', on: false }                or   { pause: true, site: 'example.com' }
export function changeSettings(settings, { key, on, pause, site }) {
  if (site !== undefined) {
    if (typeof site !== 'string' || !site || hostOf(`http://${site}`) !== site) throw new Error('not a site name');
    const others = settings.paused.filter((other) => !belongsTo(site, other));
    return { ...settings, paused: pause ? [...others, site] : others };
  }
  if (typeof DEFAULTS[key] !== 'boolean' || typeof on !== 'boolean') throw new Error('not a setting');
  return { ...settings, [key]: on };
}
