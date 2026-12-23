// Says no to cookie banners. It only ever clicks a "no" button. A banner without one is left for you to answer.
(async () => {
  // The "reject" buttons of widely used cookie banner products.
  const KNOWN_BUTTONS = [
    '#onetrust-reject-all-handler', // OneTrust
    '.ot-pc-refuse-all-handler', // OneTrust, settings window
    '#CybotCookiebotDialogBodyButtonDecline', // Cookiebot
    '#didomi-notice-disagree-button', // Didomi
    '.didomi-continue-without-agreeing', // Didomi, France
    '.osano-cm-denyAll', // Osano
    '.cmplz-deny', // Complianz
    '.cky-btn-reject', // CookieYes
    '.iubenda-cs-reject-btn', // iubenda
    '.cn-decline', // Klaro
    '#hs-eu-decline-button', // HubSpot
    '#cn-refuse-cookie', // Cookie Notice for WordPress
    '#truste-consent-required', // TrustArc
    '#shopify-pc__banner__btn-decline', // Shopify
  ].join(',');
  const USERCENTRICS_BUTTON = 'button[data-testid="uc-deny-all-button"]';

  // For all other banners: a box about cookies that floats over the page, with a button that says one of these.
  const BANNER = '[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [id*="gdpr" i], [class*="gdpr" i], [role="dialog"]';
  const NO = new RegExp(`^(${[
    'reject( all)?( cookies| optional cookies| non-essential cookies)?', 'decline( all)?( cookies| optional cookies)?', 'deny( all)?', 'refuse( all)?',
    '((use|accept|allow) )?only (strictly )?(necessary|essential|required)( cookies)?', '(use|accept|allow) (necessary|essential|required)( cookies)?( only)?',
    '(strictly )?(necessary|essential|required)( cookies)? only', 'continue without accepting', 'disagree( to all)?', '(i )?do not (consent|agree|accept)',
    '(alle )?ablehnen', 'alles ablehnen', 'nur (notwendige|erforderliche)( cookies)?',
    'tout refuser', 'refuser( tout)?', 'continuer sans accepter',
    'rechazar( todo| todas)?', 'rifiuta( tutto| tutti)?', 'rejeitar( tudo| todos)?', '(alles )?weigeren', 'alles afwijzen', 'odrzuć( wszystkie)?',
  ].join('|')})$`, 'i');

  // A longer text is not a banner but a whole page or app, where "decline" can be about anything.
  const MAX_BANNER_TEXT = 4000;

  const LOOK_FOR_MS = 15000;
  const LOOK_EVERY_MS = 400;
  const WAIT_AFTER_CLICK_MS = 2000; // then, if the banner is still there, it is clicked again

  const isVisible = (element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && element.getClientRects().length > 0;
  const words = (element) => (element.innerText || element.value || '').replace(/\s+/g, ' ').trim();

  function floats(element) {
    for (let e = element; e && e !== document.body; e = e.parentElement) {
      if (['fixed', 'sticky'].includes(getComputedStyle(e).position)) return true;
    }
    return element.getAttribute('role') === 'dialog';
  }

  function findButton() {
    const known = [
      ...document.querySelectorAll(KNOWN_BUTTONS),
      ...(document.querySelector('#usercentrics-root')?.shadowRoot?.querySelectorAll(USERCENTRICS_BUTTON) ?? []),
    ].find(isVisible);
    if (known) return known;
    for (const banner of document.querySelectorAll(BANNER)) {
      if (!isVisible(banner) || !floats(banner)) continue;
      const text = banner.innerText;
      if (text.length > MAX_BANNER_TEXT || !/cookie/i.test(text)) continue;
      const buttons = banner.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a');
      const button = [...buttons].find((b) => NO.test(words(b)) && isVisible(b));
      if (button) return button;
    }
    return null;
  }

  // Not inside a paused site, also when this is a frame from somewhere else.
  const { paused = [] } = await chrome.storage.local.get('paused');
  const above = [...location.ancestorOrigins].filter((origin) => URL.canParse(origin)).map((origin) => new URL(origin).hostname); // some are just "null"
  if (above.some((host) => paused.some((site) => host === site || host.endsWith(`.${site}`)))) return;

  // Some sites reload after the click and then show the banner again. Three clicks in half a minute is enough.
  function mayClick() {
    try {
      const recent = JSON.parse(sessionStorage.getItem('cookie-banner-clicks') ?? '[]').filter((time) => Date.now() - time < 30000);
      if (recent.length >= 3) return false;
      sessionStorage.setItem('cookie-banner-clicks', JSON.stringify([...recent, Date.now()]));
    } catch { /* the page may not use storage */ }
    return true;
  }

  const stopAt = Date.now() + LOOK_FOR_MS;
  let nextLook = 0;
  const timer = setInterval(() => {
    if (Date.now() > stopAt) { clearInterval(timer); return; }
    if (Date.now() < nextLook) return;
    const button = findButton();
    if (!button) return;
    if (!mayClick()) { clearInterval(timer); return; }
    button.click();
    nextLook = Date.now() + WAIT_AFTER_CLICK_MS;
  }, LOOK_EVERY_MS);
})();
