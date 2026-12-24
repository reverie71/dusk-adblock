// The script that says no to cookie banners, on made-up banners. Every page sends /saved with what it would have remembered.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { EXTENSION, openChrome, sleep, waitFor } from './chrome.mjs';

// A page with a banner that only has "accept" and "settings". The settings window has the switches and buttons given here.
// `name` is the id of both boxes. It is not one that the filter lists hide.
function twoStep({ first = '<button data-do="yes">Accept all</button><button data-do="open">Manage options</button>', switches, buttons = '<button data-do="yes">Accept all</button><button data-do="save">Save my choices</button>', wrap = (html) => html, about = 'We use cookies.' }) {
  return wrap(`<div id="our-consent-one" style="position:fixed;bottom:0">${about} ${first}</div>
    <div id="our-consent-two" style="position:fixed;top:0;display:none"><h2>Your cookie choices</h2>${switches}${buttons}</div>
    <script>
      const root = document.currentScript.getRootNode();
      const one = root.querySelector('#our-consent-one'), two = root.querySelector('#our-consent-two');
      const isOn = (e) => e.matches('input') ? e.checked : (e.getAttribute('aria-checked') ?? e.getAttribute('aria-pressed')) === 'true';
      const report = (how) => { fetch('/saved?' + how + '=' + [...two.querySelectorAll('[data-name]')].filter(isOn).map((e) => e.dataset.name)); one.remove(); two.remove(); };
      root.querySelectorAll('[role=switch], [aria-pressed]').forEach((e) => e.onclick = () => { if (e.dataset.stuck) return; const name = e.hasAttribute('aria-checked') ? 'aria-checked' : 'aria-pressed'; e.setAttribute(name, !isOn(e)); });
      root.querySelectorAll('[data-do]').forEach((b) => b.onclick = () => {
        if (b.dataset.do === 'open') { one.style.display = 'none'; setTimeout(() => { two.style.display = ''; }, 200); } else report(b.dataset.do);
      });
    </script>`);
}
const box = (name, more = '') => `<p><label><input type="checkbox" data-name="${name}" ${more}> ${name}</label></p>`;
const inShadow = (html) => `<our-banner></our-banner><template>${html.replace(/<script>[^]*<\/script>/, '')}</template>
  <script>
    const root = document.querySelector('our-banner').attachShadow({ mode: 'closed' });
    root.append(document.querySelector('template').content.cloneNode(true));
    ${/<script>([^]*)<\/script>/.exec(html)[1].replace('const root = document.currentScript.getRootNode();', '')}
  </script>`;

const pages = {
  'boxes.example/': twoStep({ switches: box('Necessary', 'checked disabled') + box('Marketing', 'checked') + box('Statistics', 'checked') + box('Other') }),
  'switches.example/': twoStep({ switches: `<div><b>Strictly necessary</b><button role="switch" aria-checked="true" data-stuck="1" data-name="needed"></button></div>
    <div><b>Ads</b><button role="switch" aria-checked="true" data-name="ads"></button></div><div><b>Partners</b><button aria-pressed="true" data-name="partners"></button></div>` }),
  'german.example/': twoStep({ first: '<button data-do="yes">Alle akzeptieren</button><button data-do="open">Einstellungen</button>', switches: box('Marketing', 'checked'), buttons: '<button data-do="yes">Alle akzeptieren</button><button data-do="save">Auswahl speichern</button>' }),
  'inside-no.example/': twoStep({ switches: box('Marketing', 'checked'), buttons: '<button data-do="yes">Accept all</button><button data-do="no">Reject all</button><button data-do="save">Save</button>' }),
  'lines.example/': twoStep({ switches: [1, 2, 3].map((n) => `<p>Purpose ${n} <button onclick="this.nextElementSibling.setAttribute('aria-pressed', 'false')">Reject</button><button aria-pressed="true" data-name="${n}">Accept</button></p>`).join('') }),
  'shadow.example/': inShadow(twoStep({ switches: box('Marketing', 'checked') })),
  // Drawings: many pages start with their icons, and some have one in the banner that is named after cookies.
  'drawing.example/': twoStep({ switches: box('Marketing', 'checked'), wrap: (html) => `<svg id="icons" width="0" height="0"><symbol id="arrow"></symbol></svg>${html}` }),
  'icon.example/': twoStep({ first: '<svg class="cookie-icon" width="20" height="20"><circle r="9"/></svg><button data-do="yes">Accept all</button><button data-do="open">Manage options</button>', switches: box('Marketing', 'checked') }),
  'frame.example/': '<iframe src="https://messages.example/" style="position:fixed;bottom:0;width:600px;height:300px"></iframe>',
  'messages.example/': `<body>We and our partners value your privacy. <button onclick="fetch('/saved?yes')">Accept</button><button onclick="fetch('/saved?no'); document.body.innerHTML = ''">Reject all</button></body>`,
  // From here on: nothing may be saved.
  'stuck.example/': twoStep({ switches: '<div><b>Ads</b><button role="switch" aria-checked="true" data-stuck="1" data-name="ads"></button></div>' }),
  'unknown.example/': twoStep({ switches: '<div class="slider slider-on" data-name="ads">Ads</div>' }),
  'radio.example/': twoStep({ switches: `<label><input type="radio" name="a" checked>Yes to ads</label><label><input type="radio" name="a">No</label>${box('Other')}` }),
  'accept-only.example/': twoStep({ first: '<button data-do="yes">Got it</button><a href="/policy">Cookie settings</a>', switches: box('Marketing', 'checked') }),
  'pay.example/': twoStep({ first: '<button data-do="yes">Accept all</button><button data-do="no">Subscribe for 2 €</button>', switches: '' }),
  'pay-settings.example/': twoStep({ first: '<button data-do="yes">Accept all</button><button data-do="open">Settings</button><button data-do="no">Read ad-free for 2 €</button>', switches: box('Marketing', 'checked') }),
  'login.example/': '<div role="dialog" style="position:fixed">By going on you agree to our cookie policy. <input type="email"><button onclick="fetch(`/saved?yes`)">Continue</button></div>',
  'terms.example/': `<style>html, body { overflow: hidden } body { position: fixed; height: 300px }</style><p>${'A long story. '.repeat(3000)}</p>
    <div id="dark" style="position:fixed;inset:0"><div role="dialog" style="position:fixed;top:50px">By clicking you agree to our terms and to cookies. <a onclick="fetch('/saved?yes')">Agree</a></div></div>`,
  'terms-frame.example/': '<body style="overflow:hidden"><div id="dark" style="position:fixed;inset:0"><iframe src="https://terms-inside.example/" style="width:600px;height:300px"></iframe></div>',
  'terms-inside.example/': '<body>By continuing you agree to our terms and that partners use your information. <button onclick="fetch(`/saved?yes`)">Continue</button></body>',
  'other.example/': '<div role="dialog" style="position:fixed">Choose how to share this photo. <button onclick="fetch(`/saved?yes`)">OK</button><button onclick="fetch(`/saved?settings`)">Settings</button></div>',
  'policy.example/': '<main class="cookie-policy">About our cookies. <button onclick="fetch(`/saved?yes`)">Accept</button><button onclick="fetch(`/saved?settings`)">Cookie settings</button></main>',
  'article.example/': '<iframe src="https://comments.example/"></iframe>',
  'comments.example/': '<body>Comments. Our privacy partners. <button onclick="fetch(`/saved?no`)">Decline</button></body>', // a frame, but not a question about consent
};

let chrome;
before(async () => { chrome = await openChrome({ pages }); });
after(() => chrome.close());

const saved = (host) => chrome.requests.map(({ url }) => new URL(url)).filter((url) => url.host === host && url.pathname === '/saved').map((url) => decodeURIComponent(url.search));

test('settings are opened, everything optional is switched off, and that is saved', async () => {
  const answer = async (site, from = site) => {
    const tab = await chrome.openTab(`https://${site}/`);
    await waitFor(() => saved(from).length, `an answer on ${site}`);
    await tab.close();
    return saved(from);
  };
  assert.deepEqual(await answer('boxes.example'), ['?save=Necessary']);
  assert.deepEqual(await answer('switches.example'), ['?save=needed']);
  assert.deepEqual(await answer('german.example'), ['?save=']);
  assert.deepEqual(await answer('lines.example'), ['?save='], 'a "no" on every line');
  assert.deepEqual(await answer('shadow.example'), ['?save=']);
  assert.deepEqual((await answer('inside-no.example')).map((text) => text.split('=')[0]), ['?no'], 'a "no" button in the settings is even better');
  assert.deepEqual(await answer('frame.example', 'messages.example'), ['?no']);
});

test('drawings on the page or in the banner do not get in the way', async () => {
  for (const site of ['drawing.example', 'icon.example']) {
    const tab = await chrome.openTab(`https://${site}/`);
    await waitFor(() => saved(site).length, `an answer on ${site}`);
    await tab.close();
    assert.deepEqual(saved(site), ['?save=']);
  }
});

test('a banner with nothing to choose is put away without an answer, and the page scrolls again', async () => {
  for (const site of ['terms.example', 'terms-frame.example']) {
    const tab = await chrome.openTab(`https://${site}/`);
    await waitFor(() => tab.run('() => getComputedStyle(document.querySelector("#dark")).display === "none"'), `the banner on ${site} to go`);
    assert.deepEqual(await tab.run('() => [getComputedStyle(document.body).overflowY, getComputedStyle(document.body).position]'), ['auto', 'static']);
    await tab.close();
  }
  assert.deepEqual([...saved('terms.example'), ...saved('terms-inside.example')], []);
});

test('boxes that want more than a yes stay where they are', async () => {
  for (const site of ['pay.example', 'pay-settings.example', 'login.example', 'other.example']) {
    const tab = await chrome.openTab(`https://${site}/`);
    await sleep(4000);
    assert.ok(await tab.run('() => document.querySelector("#our-consent-one, [role=dialog]").checkVisibility()'), site);
    await tab.close();
    assert.deepEqual(saved(site), []);
  }
});

test('nothing is saved when it could be a yes, or when it is not a cookie banner', async () => {
  const sites = ['stuck.example', 'unknown.example', 'radio.example', 'accept-only.example', 'other.example', 'policy.example', 'article.example'];
  const tabs = await Promise.all(sites.map((site) => chrome.openTab(`https://${site}/`)));
  await sleep(7000); // Chrome is slower with tabs in the background
  await Promise.all(tabs.map((tab) => tab.close()));
  assert.deepEqual([...sites, 'comments.example'].flatMap(saved), []);
});

test('what buttons say', () => {
  const code = fs.readFileSync(`${EXTENSION}/cookies/reject.js`, 'utf8');
  const { NO, YES, SETTINGS, SAVE } = new Function(`${code.slice(code.indexOf('  const phrases ='), code.indexOf('  // Switches that cannot be off'))}; return { NO, YES, SETTINGS, SAVE };`)();
  const texts = {
    no: ['Reject all', 'Reject All Cookies', 'Reject optional cookies', 'Reject non-essential cookies', 'Reject and close', 'Decline', 'Decline all', 'Deny', "Don't allow", 'I do not accept', 'Disagree to all', 'No, thanks, reject all',
      'Only necessary', 'Use necessary cookies only', 'Accept only essential cookies', 'Strictly necessary only', 'Accept necessary cookies', 'Continue without accepting', 'Opt out',
      'Ablehnen', 'Alle ablehnen', 'Alles ablehnen', 'Nur notwendige Cookies', 'Nur erforderliche Cookies akzeptieren', 'Tout refuser', 'Refuser tous les cookies', 'Continuer sans accepter', 'Rechazar todo', 'Rechazar todas las cookies', 'Solo necesarias',
      'Rifiuta tutto', 'Continua senza accettare', 'Rejeitar tudo', 'Alles weigeren', 'Alleen noodzakelijke cookies', 'Afvis alle', 'Kun nødvendige', 'Neka alla', 'Endast nödvändiga cookies', 'Hylkää kaikki', 'Odrzuć wszystkie', 'Odmítnout vše'],
    settings: ['Settings', 'Cookie settings', 'Manage options', 'Manage cookies', 'More options', 'Customize', 'Customise cookies', 'Cookie Preferences', 'Privacy settings', 'Manage my choices', 'Let me choose', 'Show purposes', 'Configure', 'No, customize',
      'Einstellungen', 'Cookie-Einstellungen', 'Einstellungen verwalten', 'Anpassen', 'Mehr Optionen', 'Paramétrer les cookies', 'Personnaliser', "Plus d'options", 'Configurar cookies', 'Gestionar opciones', 'Más opciones', 'Personalizza', 'Gestisci opzioni', 'Instellingen', 'Cookies beheren', 'Voorkeuren aanpassen', 'Ustawienia zaawansowane', 'Nastavení'],
    save: ['Save', 'Save and close', 'Save settings', 'Save my choices', 'Confirm my choices', 'Confirm choices', 'Save & Exit', 'Allow selection', 'Accept selected', 'Submit preferences', 'Save preferences',
      'Speichern', 'Auswahl speichern', 'Einstellungen speichern', 'Auswahl erlauben', 'Speichern und schließen', 'Enregistrer', 'Enregistrer mes choix', 'Valider', 'Guardar preferencias', 'Confirmar mis preferencias', 'Salva preferenze', 'Opslaan', 'Selectie bevestigen', 'Zapisz ustawienia'],
    yes: ['Accept', 'Accept all', 'Accept all cookies', 'I agree', 'Agree and close', 'Allow all', 'OK', 'Got it', 'Alle akzeptieren', 'Alle Cookies akzeptieren', 'Zustimmen', 'Tout accepter', 'Accepter et fermer', "J'accepte", 'Aceptar todo', 'Accetta tutti', 'Alles accepteren', 'Akkoord', 'Godkänn alla', 'Zaakceptuj wszystkie'],
    none: ['Save and accept all', 'Accept all and save', 'Speichern und alle akzeptieren', 'Privacy policy', 'Learn more', 'Cookie policy', 'Subscribe', 'Reject and subscribe', 'Reject and pay', 'Log in', 'Necessary cookies', 'Notwendige Cookies', 'Cookies nécessaires', 'Marketing cookies', 'Close', 'Search', 'No', ''],
  };
  const wrong = [];
  const check = (list, expression, name, should) => { for (const text of list) if (expression.test(text) !== should) wrong.push(`${name} ${should ? 'misses' : 'takes'} "${text}"`); };
  check(texts.no, NO, 'NO', true);
  check(texts.settings, SETTINGS, 'SETTINGS', true);
  check(texts.save, SAVE, 'SAVE', true);
  check(texts.yes, YES, 'YES', true);
  for (const [name, expression] of Object.entries({ NO, SAVE })) check([...texts.yes, ...texts.settings, ...texts.none], expression, name, false);
  check([...texts.yes, ...texts.none], SETTINGS, 'SETTINGS', false);
  assert.deepEqual(wrong, []);
});
