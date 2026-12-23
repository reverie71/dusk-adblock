// Stand-in for Google's ad tags (googletag, adsbygoogle) and Amazon's (apstag). Asks for no ads.
// Pages call long chains of functions on these. Every function here exists, does nothing and returns the same object.
(() => {
  const emptyLists = new Set(['getSlots', 'getTargeting', 'getTargetingKeys', 'getAttributeKeys', 'getSizes']);
  const chain = (known = {}) => {
    const object = new Proxy(known, {
      get(target, name) {
        if (name in target) return target[name];
        if (typeof name === 'symbol' || name === 'then') return undefined; // it is not a list and not a promise
        return emptyLists.has(name) ? () => [] : () => object;
      },
    });
    return object;
  };
  const run = (task) => { try { if (typeof task === 'function') task(); } catch (error) { console.warn(error); } };

  // googletag: pages put functions in googletag.cmd, to be run once the real script is there.
  const slot = chain();
  const services = { pubads: chain(), companionAds: chain(), content: chain() };
  const waiting = window.googletag?.cmd ?? [];
  window.googletag = chain({
    apiReady: true,
    pubadsReady: true,
    cmd: { push: (...tasks) => { tasks.forEach(run); return tasks.length; } },
    pubads: () => services.pubads,
    companionAds: () => services.companionAds,
    content: () => services.content,
    defineSlot: () => slot,
    defineOutOfPageSlot: () => slot,
    sizeMapping: () => chain({ build: () => [] }),
    display() {},
    enableServices() {},
    destroySlots: () => true,
    getVersion: () => '',
  });
  if (Array.isArray(waiting)) waiting.forEach(run);

  // adsbygoogle: pages push ad boxes onto a list.
  window.adsbygoogle = { loaded: true, length: 0, push() {} };

  // amznads: Amazon's older script.
  window.amznads ??= chain({ getAdsCallback: (id, done) => run(done), getAdsAsync: (id, sizes, done) => run(done), getTokens: () => [] });

  // apstag: pages ask for bids and wait for the answer. The answer is "none". Until the real script is there, pages keep their
  // questions in apstag._Q, as pairs of a letter and the arguments.
  const questions = window.apstag?._Q;
  window.apstag = {
    init: (settings, done) => run(done),
    fetchBids: (settings, done) => setTimeout(() => done?.([], false), 0),
    setDisplayBids() {},
    targetingKeys: () => [],
  };
  if (Array.isArray(questions)) {
    for (const [letter, fields] of questions) run(() => ({ i: window.apstag.init, f: window.apstag.fetchBids })[letter]?.(...fields));
  }
})();
