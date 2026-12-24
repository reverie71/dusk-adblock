// Says no to cookie banners.
//
// 1. When the banner has a "no" button, that one is clicked.
// 2. When it only has "accept" and "settings", the settings are opened, everything optional is switched off, and that is saved.
// 3. When there is nothing to choose, only "accept" or "continue", the banner is put away without an answer.
//
// This script never clicks "accept". What does not fit any of these is left for you.
(async () => {
  // ---- What the buttons say ----

  // Builds one expression for a whole button text out of the phrases in each language.
  const phrases = (...list) => new RegExp(`^(${list.join('|')})$`, 'i');

  const NO = phrases(
    // English
    '(no,? thanks,? )?(i )?(reject|decline|deny|refuse|disagree|opt.?out|do not (consent|agree|accept)|don.t (consent|agree|accept|allow))( to)?( all| everything)?( (of )?(optional|additional|other|unnecessary|non.?(essential|necessary|required)|tracking|marketing|analytics))*( cookies| tracking)?( (and|&) (close|continue))?',
    '((use|accept|allow|keep|select|continue with|proceed with) )?(the )?(only|just) (strictly |the )?(necessary|essential|required|needed)( cookies)?',
    '(use|accept|allow|keep|select|continue with|proceed with) (strictly )?(necessary|essential|required|needed)( cookies)?( only)?',
    '(strictly )?(necessary|essential|required)( cookies)? only', 'continue without (accepting|agreeing|consent)',
    // German
    '(alle |alles |optionale |nicht notwendige )?(cookies )?ablehnen( (und|&) (schließen|weiter))?', 'nicht (akzeptieren|zustimmen|einverstanden)', 'weiter ohne (einwilligung|zustimmung)',
    'nur (die )?(technisch )?(notwendige|erforderliche|essenzielle|essentielle)n?( cookies)?( akzeptieren| zulassen| erlauben| verwenden)?', '(notwendige|erforderliche|essenzielle|essentielle)( cookies)? (akzeptieren|zulassen|erlauben|verwenden)',
    // French
    '(tout |je )?refuser?( tout| tous)?( les cookies)?( et (fermer|continuer))?', 'continuer sans accepter', '(uniquement|seulement) (les )?cookies (strictement )?(nécessaires|essentiels)', '(les )?cookies (strictement )?(nécessaires|essentiels) (uniquement|seulement)', "je n.accepte pas",
    // Spanish and Portuguese
    '(rechazar|denegar|rejeitar|recusar)( (todo|todas|todos|tudo|las|os|cookies|opcionales|opcionais|no esenciales|y cerrar|e fechar))*',
    '(aceptar |aceitar |permitir )?(solo|sólo|somente|apenas|só)( las| os| cookies)*( estrictamente| estritamente)? (necesarias|necesarios|esenciales|necessários|essenciais)', 'continuar (sin aceptar|sem aceitar)',
    // Italian
    '(rifiuta|nega)(re)?( (tutto|tutti|i cookie|cookie))*', 'continua senza accettare', '(accetta )?(solo|soltanto)( i)?( cookie)?( strettamente)? necessari', 'non accett(o|are)',
    // Dutch, Danish, Norwegian, Swedish, Finnish
    '((alles|alle|optionele|cookies) )*(weigeren|afwijzen)', '(alleen|enkel) (noodzakelijke|functionele|essentiële)( cookies)?( accepteren| toestaan)?', 'doorgaan zonder (te )?accepteren',
    '(afvis|avvis|avvisa|neka|avslå)( alle| alla)?( cookies| kakor)?', '(kun|bare|endast|bara|tillåt endast|godta kun|tillad kun) nødvendige?a?( cookies| kakor)?', '(endast|bara|tillåt endast) nödvändiga( cookies| kakor)?', '(hylkää|kiellä)( kaikki)?( evästeet)?', 'vain välttämättömät( evästeet)?',
    // Polish, Czech
    '(odrzuć|odrzucam|nie zgadzam się)( wszystkie| wszystko)?', '(tylko|zaakceptuj tylko|akceptuj tylko) (niezbędne|konieczne)( cookies| pliki cookies?)?', '(odmítnout|zamítnout)( vše| všechny?)?', '(pouze|jen) (nezbytné|nutné)( cookies)?',
  );

  const YES = phrases(
    "(yes,? )?(i |i.m )?(accept|agree|allow|consent|ok|okay|got it|understand|fine|happy)( .{0,30})?", '(alle[ns]? |cookies )*(akzeptieren|zustimmen|zulassen|erlauben|annehmen)( .{0,20})?', 'einverstanden', "(tout |j.)?(accepter?|autoriser)( .{0,20})?", "d.accord",
    '(aceptar|acepto|aceitar|aceito|permitir|accetta|accetto|accettare|consenti)( .{0,20})?', '(alle[s]? |cookies )*(accepteren|toestaan)', 'akkoord', '(accept[eé]r|godta|godkend|godkänn|tillad|tillåt|hyväksy)( .{0,20})?', '(zaakceptuj|akceptuj|akceptuję|zgadzam się|přijmout|souhlasím|povolit)( .{0,20})?',
  );

  const SETTINGS = phrases(
    '((manage|customi[sz]e|configure|change|choose|adjust|set|view|show|see|edit|open|review|more|learn more and) )?((my|your|the|all|cookies?|privacy|consent|tracking|advanced|individual) )*(settings|preferences|options|choices|purposes|customi[sz]e|configure)', '(manage|customi[sz]e|configure|choose)( (my|your|the|all))?( cookies?)?', 'let me choose', 'no,? (customi[sz]e|manage|adjust)( .{0,15})?',
    '((cookie|datenschutz|individuelle|erweiterte|privatsphäre|weitere|mehr)[- ]?)*(einstellungen|optionen|auswahl)( (anpassen|verwalten|ändern|öffnen|anzeigen))?', '(cookies )?(anpassen|konfigurieren|verwalten|individuell anpassen)',
    '(je )?(param[èé]trer?|personnaliser?|g[ée]rer|configurer|choisir)( (mes|les|vos|mon|ma|cookies|choix|préférences|options|paramètres))*', "plus d.options", 'paramètres( (des|de|les|cookies))*', 'préférences',
    '(configurar|gestionar|personalizar|administrar|gerir|gerenciar|gestisci|gestire|personalizza|configura|definir)( (las|mis|as|os|le|i|cookies?|opciones|preferencias|opções|preferências|preferenze|opzioni|impostazioni))*', '(más|mais|più) (opciones|opções|opzioni)', '(configuración|definições|configurações|impostazioni|preferenze|preferencias)( (de|dei|cookies?))*',
    '(cookie[- ]?)?(instellingen|voorkeuren)( (aanpassen|beheren|wijzigen))?', '(beheer|pas)( (cookies?|voorkeuren|instellingen|aan))+', '(cookies|voorkeuren) (beheren|aanpassen|instellen)', '(cookie)?(inställningar|indstillinger|innstillinger)', '(anpassa|tilpas|tilpass|hantera|administrer)( .{0,20})?', '(evästeasetukset|asetukset|muokkaa .{0,15})',
    '(ustawienia|zarządzaj|dostosuj|zmień)( .{0,30})?', '(nastavení|upravit|spravovat|nastavit)( .{0,20})?',
  );

  const SAVE = phrases(
    '(save|confirm|apply|submit|update)( (and|&) (close|exit|continue|finish))?( (my|your|these|current|selected|cookies?|privacy|consent))*( (selections?|choices?|preferences|settings|options|cookies))?( (and|&) (close|exit|continue))?', '(allow|accept|use) (my |the )?(selection|selected|current selection)( cookies)?', 'done',
    '((auswahl|einstellungen|präferenzen|meine auswahl) )?(speichern|bestätigen|erlauben|übernehmen)( (und|&) (schließen|beenden|weiter))?', '(auswahl|ausgewählte) (akzeptieren|zulassen)',
    '(enregistrer|valider|confirmer|sauvegarder)( (et (fermer|quitter|continuer)|mes|les|vos|mon|ma|la|choix|préférences|sélection|paramètres))*',
    '(guardar|confirmar|salvar|salva|conferma|gravar)( (y (cerrar|salir)|e (fechar|sair|chiudi|esci)|mis|mi|las|a|as|la|le|minhas|mie|cookies?|preferencias|selección|elección|configuración|ajustes|preferências|seleção|escolhas|definições|preferenze|scelte|selezione|impostazioni))*',
    '((selectie|voorkeuren|instellingen|keuzes?|mijn) )*(opslaan|bevestigen)( en sluiten)?', '(bewaar|bevestig)( .{0,20})?', '(spara|gem|lagre|bekräfta|bekræft|bekreft|tallenna|vahvista)( .{0,25})?', '(zapisz|potwierdź|uložit|potvrdit)( .{0,25})?',
  );

  // In step 3 these are a "yes" too.
  const GO_ON = phrases('continue', 'close', 'dismiss', 'weiter', 'schließen', 'continuer', 'fermer', 'continuar', 'cerrar', 'continua', 'chiudi', 'fechar', 'sluiten', 'doorgaan', 'luk', 'stäng', 'lukk', 'zamknij', '[x×✕✖]');
  // "Pay or accept": saying no costs money, and the settings do not help either.
  const WANTS_MONEY = /subscri|abonn|abbona|suscri|assina|\babo\b|\bpay\b|ad-free|werbefrei|[€$£] ?\d|\d ?€/i;
  // Other boxes that want more from you than a yes: a login, your age, or cookies in your browser that are off.
  const WANTS_MORE = /log ?in|sign ?(in|up)|register|anmelden|connexion|iniciar sesión|accedi|\b(18|21)\b|(enable|turn on|activate|allow) (your )?(browser.s )?cookies|cookies (are|is|must|need|have been|seem)/i;

  // Switches that cannot be off. The texts are parts of a longer line, so these have no beginning or end.
  const NEEDED = /necessary|essential|required|always (on|active)|notwendig|erforderlich|essenziell|nécessaire|indispensable|necesari|esencial|necessári|essencia|necessari|noodzakelijk|nødvendig|nödvändig|välttämät|niezbędne|konieczne|nezbytn|nutn/i;

  // ---- Where to look ----

  // Buttons that say no, or open the settings, in widely used products, by the names those products gave them.
  const KNOWN_NO = [
    '#onetrust-reject-all-handler', '.ot-pc-refuse-all-handler', // OneTrust
    '#CybotCookiebotDialogBodyButtonDecline', '#CybotCookiebotDialogBodyLevelButtonLevelOptinDeclineAll', // Cookiebot
    '#didomi-notice-disagree-button', '.didomi-continue-without-agreeing', // Didomi
    '.osano-cm-denyAll', // Osano
    '.cmplz-deny', // Complianz
    '.cky-btn-reject', '#cookie_action_close_header_reject', // CookieYes, new and old
    '.iubenda-cs-reject-btn', // iubenda
    '.cn-decline', // Klaro
    '#hs-eu-decline-button', // HubSpot
    '#cn-refuse-cookie', // Cookie Notice for WordPress
    '#truste-consent-required', // TrustArc
    '#shopify-pc__banner__btn-decline', // Shopify
    '#tarteaucitronAllDenied2', // tarteaucitron
    '#axeptio_btn_dismiss', // Axeptio
    '.cc-deny', // Cookie Consent by Osano
    '#cookiescript_reject', // Cookie-Script
    '#ccc-reject-settings', // Civic
    '#cmpbntnotxt', '.cmpboxbtnno', // consentmanager
    'button[data-testid="uc-deny-all-button"]', '#uc-btn-deny-banner', // Usercentrics
    '.moove-gdpr-infobar-reject-btn', // Moove
    '.fc-cta-do-not-consent', // Google
  ].join(',');
  const KNOWN_SETTINGS = [
    '#onetrust-pc-btn-handler', '#didomi-notice-learn-more-button', '#truste-show-consent', '.iubenda-cs-customize-btn', '#CybotCookiebotDialogBodyLevelButtonCustomize',
    '.cky-btn-customize', '#shopify-pc__banner__btn-manage-prefs', '.fc-cta-manage-options', '#cookiescript_manage',
  ].join(',');

  const ABOUT_COOKIES = /cookie|kakor|evästee|ciasteczk/i;
  const ABOUT_CONSENT = /cookie|consent|gdpr|privacy|datenschutz|einwilligung|confidentialité|privacidad|privacidade|partner/i;
  const BANNER = ['cookie', 'consent', 'gdpr', 'cmp', 'privacy'].flatMap((word) => [`[id*="${word}" i]`, `[class*="${word}" i]`]).concat('[role="dialog"]', '[aria-modal="true"]', 'dialog[open]').join(',');
  const BUTTON = 'button, [role="button"], input[type="button"], input[type="submit"], a';
  const SWITCH = 'input[type="checkbox"], [role="switch"], [role="checkbox"], button[aria-pressed]';

  // A longer text is not a banner but a whole page or app, where "decline" can be about anything. A settings window may be longer.
  const MAX_BANNER_TEXT = 4000;
  const MAX_SETTINGS_TEXT = 30000;
  const MAX_BUTTON_TEXT = 60;

  const LOOK_FOR_MS = 15000;
  const LOOK_EVERY_MS = 400;
  const WAIT_AFTER_CLICK_MS = 2000; // then, if the banner is still there, it is clicked again
  const WAIT_FOR_NO_MS = 1200; // a banner may add its "no" button a little later
  const WAIT_FOR_CHOICE_MS = 2500;
  const SETTINGS_TIME_MS = 8000;

  const inFrame = window !== window.top;

  const isVisible = (element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && element.getClientRects().length > 0;
  const words = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').replace(/[\s\u00a0]+/g, ' ').replace(/[\s.!›»→>]+$/, '').trim();
  const says = (button, expression) => { const text = words(button); return text.length > 0 && text.length <= MAX_BUTTON_TEXT && expression.test(text); };
  // A link to another page is not a button.
  const staysHere = (button) => button.localName !== 'a' || /^(#.*|javascript:.*|)$/.test(button.getAttribute('href') ?? '');

  // Without drawings (SVG). They have no text and cannot be clicked, and Chrome gives an error when asked for a closed-off part of one.
  const find = (place, selector) => [...place.querySelectorAll(selector)].filter((element) => element instanceof HTMLElement);
  // The page, and the closed-off parts (shadow roots) that some banners live in.
  function places() {
    const found = [document];
    for (const element of find(document, 'body > *, body > * > *')) {
      const inside = element.localName.includes('-') || element.id || element.className ? chrome.dom.openOrClosedShadowRoot(element) : null;
      if (inside) found.push(inside);
    }
    return found;
  }
  // One look asks for the same things a few times. The answer is kept until that look is over.
  const answers = new Map();
  function all(selector) {
    if (!answers.size) queueMicrotask(() => answers.clear());
    if (!answers.has(selector)) answers.set(selector, places().flatMap((place) => find(place, selector)));
    return answers.get(selector);
  }

  function floats(element) {
    for (let e = element; e && e !== document.body; e = e.parentElement ?? e.getRootNode().host) {
      if (['fixed', 'sticky'].includes(getComputedStyle(e).position) || e.matches('[role="dialog"], [aria-modal="true"], dialog')) return true;
    }
    return false;
  }

  const buttonsIn = (box) => find(box, BUTTON).filter((button) => staysHere(button) && isVisible(button));

  // Visible boxes that ask about cookies.
  function* banners(alsoYes = null) {
    for (const box of all(BANNER)) {
      if (!isVisible(box) || !floats(box)) continue;
      const text = box.innerText;
      if (text.length <= MAX_BANNER_TEXT && ABOUT_COOKIES.test(text)) yield box;
    }
    // Some banners are a frame of their own. Then the whole frame is the box, and it has to have a "yes" button.
    if (inFrame && document.body) {
      const text = document.body.innerText;
      if (text.length <= MAX_BANNER_TEXT && ABOUT_CONSENT.test(text) && buttonsIn(document.body).some((button) => says(button, YES) || (alsoYes && says(button, alsoYes)))) yield document.body;
    }
  }

  function findNo() {
    const known = all(KNOWN_NO).find(isVisible);
    if (known) return known;
    for (const box of banners()) {
      const button = buttonsIn(box).find((b) => says(b, NO));
      if (button) return button;
    }
    return null;
  }

  function findSettings() {
    const known = all(KNOWN_SETTINGS).find((button) => isVisible(button) && staysHere(button));
    if (known) return known;
    for (const box of banners()) {
      const buttons = buttonsIn(box);
      if (!buttons.some((b) => says(b, YES)) || WANTS_MONEY.test(box.innerText)) continue; // not a question about consent, or no real one
      const button = buttons.find((b) => says(b, SETTINGS));
      if (button) return button;
    }
    return null;
  }

  // ---- Nothing to choose ----

  function findNoChoice() {
    for (const box of banners(GO_ON)) {
      const buttons = buttonsIn(box);
      if (WANTS_MONEY.test(box.innerText) || WANTS_MORE.test(box.innerText) || buttons.some((b) => says(b, NO) || says(b, SETTINGS)) || box.querySelector('input:not([type="hidden"], [type="button"], [type="submit"]), select, textarea')) continue;
      if (buttons.some((b) => says(b, YES) || says(b, GO_ON))) return box;
    }
    return null;
  }

  // Hides a box, with the dark layer around it, and lets the page scroll again.
  function putAway(box) {
    const length = box.innerText?.length ?? 0;
    let outer = box;
    for (let e = box.parentElement ?? box.getRootNode().host; e && e !== document.body; e = e.parentElement ?? e.getRootNode().host) {
      if (e.innerText.length > length + 100) break; // there is more in it than the banner
      if (['fixed', 'sticky'].includes(getComputedStyle(e).position)) outer = e;
    }
    outer.style.setProperty('display', 'none', 'important');
    for (const element of [document.documentElement, document.body]) {
      const { overflowY, position } = getComputedStyle(element);
      if (['hidden', 'clip'].includes(overflowY)) element.style.setProperty('overflow', 'auto', 'important');
      if (position === 'fixed') for (const [name, value] of [['position', 'static'], ['width', 'auto'], ['height', 'auto'], ['max-width', 'none'], ['max-height', 'none']]) element.style.setProperty(name, value, 'important');
    }
  }

  // A banner in a frame of its own cannot hide that frame, so it asks this script in the page around it. A frame can only ask this
  // about itself.
  const PUT_ME_AWAY = 'cookie-banner-without-choice';
  addEventListener('message', ({ data, source }) => {
    if (data !== PUT_ME_AWAY) return;
    const frame = all('iframe').find((element) => element.contentWindow === source);
    if (frame && floats(frame)) putAway(frame);
  });

  // ---- The settings window ----

  const isOn = (element) => (element.matches('input') ? element.checked : (element.getAttribute('aria-checked') ?? element.getAttribute('aria-pressed')) === 'true');
  const isLocked = (element) => element.matches(':disabled, [aria-disabled="true"], [readonly]');
  // The text of the line that a switch is on.
  function lineOf(element) {
    let text = [element.getAttribute('aria-label'), element.id, element.getAttribute('name'), ...[...(element.labels ?? [])].map((label) => label.innerText)].join(' ');
    for (let e = element.parentElement; e && text.length < 200; e = e.parentElement) {
      if (e.querySelectorAll(SWITCH).length > 1) break;
      text = `${text} ${e.innerText}`;
    }
    return text.slice(0, 600);
  }

  // The window with the "save" button in it: the biggest box around it that is still about cookies.
  function findSettingsWindow() {
    for (const save of all(BUTTON)) {
      if (!says(save, SAVE) || !isVisible(save) || !staysHere(save)) continue;
      let box = null;
      for (let e = save.parentElement; e && e !== document.body; e = e.parentElement) {
        if (floats(e) || inFrame) box = e;
      }
      if (inFrame) box = document.body;
      if (box && box.innerText.length <= MAX_SETTINGS_TEXT && ABOUT_CONSENT.test(box.innerText)) return { save, box };
    }
    return null;
  }

  // Switches off what can be switched off. Returns whether it is safe to save: only then nothing optional is left on.
  async function switchOff(box) {
    const switches = () => find(box, SWITCH);
    const on = () => switches().filter((element) => isOn(element) && !isLocked(element));
    if (!switches().length || box.querySelector('input[type="radio"], select')) return false; // a window that works in some other way
    for (const element of on()) if (isOn(element)) element.click(); // one may switch others along with it
    await sleep(300);
    return on().every((element) => NEEDED.test(lineOf(element))); // some look like a switch, but stay on whatever you do
  }

  // ---- The clicks ----

  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

  // Some sites reload after the click and then show the banner again. A few clicks in half a minute is enough.
  function mayClick() {
    try {
      const recent = JSON.parse(sessionStorage.getItem('cookie-banner-clicks') ?? '[]').filter((time) => Date.now() - time < 30000);
      if (recent.length >= 3) return false;
      sessionStorage.setItem('cookie-banner-clicks', JSON.stringify([...recent, Date.now()]));
    } catch { /* the page may not use storage */ }
    return true;
  }

  // After the settings were opened: say no there, or switch everything off and save. Returns whether that worked.
  async function answerInSettings() {
    for (const stopAt = Date.now() + SETTINGS_TIME_MS; Date.now() < stopAt; await sleep(LOOK_EVERY_MS)) {
      const settings = findSettingsWindow();
      const lines = settings ? buttonsIn(settings.box).filter((button) => says(button, NO)) : [];
      if (lines.length > 1) { // a "no" on every line
        for (const no of lines) no.click();
        await sleep(300);
        settings.save.click();
        return true;
      }
      const no = findNo();
      if (no) { no.click(); return true; }
      if (!settings) continue;
      await sleep(LOOK_EVERY_MS); // the switches may still be moving in
      if (!await switchOff(settings.box)) return false; // something stays on, so saving would be a yes
      settings.save.click();
      return true;
    }
    return false;
  }

  // Not inside a paused site, also when this is a frame from somewhere else.
  const { paused = [] } = await chrome.storage.local.get('paused');
  const above = [...location.ancestorOrigins].filter((origin) => URL.canParse(origin)).map((origin) => new URL(origin).hostname); // some are just "null"
  if (above.some((host) => paused.some((site) => host === site || host.endsWith(`.${site}`)))) return;

  let settingsSeen = null;
  let noChoiceSeen = null;
  for (const stopAt = Date.now() + LOOK_FOR_MS; Date.now() < stopAt; await sleep(LOOK_EVERY_MS)) {
    const no = findNo();
    if (no) {
      if (!mayClick()) return;
      no.click();
      await sleep(WAIT_AFTER_CLICK_MS);
      continue;
    }
    const settings = findSettings();
    if (!settings) {
      const box = findNoChoice();
      noChoiceSeen = box ? noChoiceSeen ?? Date.now() : null;
      if (!box || Date.now() - noChoiceSeen < WAIT_FOR_CHOICE_MS) continue;
      if (box === document.body) window.parent.postMessage(PUT_ME_AWAY, '*');
      else putAway(box);
      noChoiceSeen = null;
      continue;
    }
    settingsSeen ??= Date.now();
    if (Date.now() - settingsSeen < WAIT_FOR_NO_MS) continue;
    if (!mayClick()) return;
    settings.click();
    if (!await answerInSettings()) return; // the settings are open now, and the rest is up to you
    await sleep(WAIT_AFTER_CLICK_MS);
    settingsSeen = null;
  }
})();
