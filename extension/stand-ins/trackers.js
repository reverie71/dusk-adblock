// Stand-in for smaller trackers and widgets: old Google Analytics, Chartbeat, Comscore, Outbrain, Piano, Sensors Analytics.
// Every function exists and does nothing. What a page has already made itself is left alone.
(() => {
  const quiet = (known = {}) => {
    const same = () => object;
    const object = new Proxy(Object.assign(() => object, known), {
      get: (target, name) => (Object.hasOwn(target, name) || typeof name === 'symbol' || name === 'then' ? target[name] : same),
    });
    return object;
  };
  const add = (name, make) => { if (window[name] === undefined) window[name] = make(); };

  // ga.js: pages put commands in _gaq, as lists or as functions that wait for it.
  const waiting = Array.isArray(window._gaq) ? window._gaq : [];
  const run = (command) => {
    if (typeof command === 'function') { try { command(); } catch (error) { console.warn(error); } }
    if (Array.isArray(command) && String(command[0]).split('.').pop() === '_link' && typeof command[1] === 'string') location.assign(command[1]);
  };
  window._gaq = quiet({ push: (...commands) => { commands.forEach(run); return 0; } });
  waiting.forEach(run);
  add('_gat', () => quiet());

  add('pSUPERFLY', () => ({ activity() {}, virtualPage() {} })); // Chartbeat
  add('COMSCORE', () => ({ beacon() {}, purge() { window._comscore = []; } }));
  add('OBR', () => quiet({ extern: quiet() })); // Outbrain
  add('pa', () => quiet({ sendEvent() {} })); // Piano
  if (window.sensorsDataAnalytic201505 === undefined) window.sensorsDataAnalytic201505 = quiet();
})();
