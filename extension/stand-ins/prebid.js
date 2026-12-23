// Stand-in for Prebid and similar scripts that sell ad space. There are never any bids.
(() => {
  const run = (task) => { try { if (typeof task === 'function') task(); } catch (error) { console.warn(error); } };
  const noBids = (request) => { setTimeout(() => run(request?.bidsBackHandler), 0); return Promise.resolve({}); };
  const known = {
    adUnits: [], bidderSettings: {}, version: '',
    requestBids: noBids,
    getConfig: () => ({}), getAdserverTargeting: () => ({}), getBidResponses: () => ({}), getHighestCpmBids: () => [], getAllWinningBids: () => [], getEvents: () => [],
  };
  const waiting = [...(window.pbjs?.que ?? []), ...(window.pbjs?.cmd ?? [])];
  const queue = { push: (...tasks) => { tasks.forEach(run); return tasks.length; } };
  window.pbjs = new Proxy({ ...known, que: queue, cmd: queue }, { get: (target, name) => (name in target || typeof name === 'symbol' || name === 'then' ? target[name] : () => {}) });
  waiting.forEach(run);

  // Nitropay: pages ask for an ad and get an object about it.
  if (!window.nitroAds?.loaded) window.nitroAds = { loaded: true, createAd: () => Promise.resolve({ onNavigate() {}, renderContainers() {} }), addUserToken() {}, queue: [] };
})();
