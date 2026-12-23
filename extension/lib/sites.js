// Small helpers for host names.

export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

// 'news.example.com' belongs to 'example.com', 'badexample.com' does not.
export const belongsTo = (host, site) => host === site || host.endsWith(`.${site}`);

export const isPaused = (host, paused) => paused.some((site) => belongsTo(host, site));

// Match patterns for a site and its subdomains. An IP address (127.0.0.1 or [::1]) has no subdomains.
export const patternsFor = (site) => [`*://${site}/*`, ...(/^[\d.]+$|^\[/.test(site) ? [] : [`*://*.${site}/*`])];
