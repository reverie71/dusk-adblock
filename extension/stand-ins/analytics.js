// Stand-in for Google Analytics and Google Tag Manager. Records nothing and sends nothing.
// Pages often wait for "your event was sent" before they follow a link, so those callbacks are still called.
(() => {
  const later = (callback) => { if (typeof callback === 'function') setTimeout(callback, 0); };

  // gtag.js and gtm.js: pages push commands onto window.dataLayer.
  const answer = (command) => {
    try {
      const fields = command?.length ? command[command.length - 1] : command;
      later(fields?.event_callback ?? fields?.eventCallback);
      if (command?.[0] === 'get') later(command[3]);
    } catch { /* an odd command is not worth breaking the page for */ }
  };
  const layer = (window.dataLayer ??= []);
  if (Array.isArray(layer) && !layer.push.isStandIn) { // a page can load this file more than once
    layer.forEach(answer);
    layer.push = (...commands) => {
      commands.forEach(answer);
      return Array.prototype.push.apply(layer, commands);
    };
    layer.push.isStandIn = true;
    // Some pages stay blank until Tag Manager says it is there, or four seconds have passed.
    try { layer.hide?.end?.(); } catch { /* same */ }
  }

  // analytics.js: pages call ga('send', ...), or ga(function) to run something once it is ready.
  const name = typeof window.GoogleAnalyticsObject === 'string' ? window.GoogleAnalyticsObject : 'ga';
  if (window[name]?.isStandIn) return;
  const waiting = window[name]?.q ?? [];
  const tracker = { get: () => undefined, set() {}, send: (...fields) => later(fields.at(-1)?.hitCallback) };
  const ga = (...command) => {
    if (typeof command[0] === 'function') later(() => command[0](tracker));
    else later(command.at(-1)?.hitCallback);
  };
  Object.assign(ga, { isStandIn: true, loaded: true, create: () => tracker, getByName: () => tracker, getAll: () => [tracker], remove() {} });
  window[name] = ga;
  for (const command of waiting) ga(...command);
})();
