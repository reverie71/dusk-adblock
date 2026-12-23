// Stand-in for FingerprintJS, which recognizes a browser by its looks. Every visit gets a new random number.
(() => {
  const random = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  // Version 2: a function that calls back.
  const Old = function () { return { get: (options, done) => setTimeout(() => (done ?? options)(random(), []), 1) }; };
  Object.assign(Old, {
    get: (options, done) => setTimeout(() => (typeof options === 'function' ? options : done)([]), 1),
    getPromise: () => Promise.resolve([]), getV18: (options, done) => setTimeout(() => (typeof options === 'function' ? options : done)(random(), []), 1),
    x64hash128: random,
  });
  window.Fingerprint2 = Old;
  // Version 3: load() and then get().
  const agent = { get: () => Promise.resolve({ visitorId: random(), components: {}, confidence: { score: 0 }, version: '3' }) };
  window.FingerprintJS = { load: () => Promise.resolve(agent), hashComponents: random, componentsToDebugString: () => '' };
})();
