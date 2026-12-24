// What a page looks like with the extension on: blocked files, hidden boxes, switches, links, cookie banners.
// Every site here is played by the local server from chrome.mjs, so "arrived" means the request really left the browser.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChrome, sleep, waitFor } from './chrome.mjs';

const AD = 'https://ad.doubleclick.net/ad.js';
const PAGE = `<title>news</title>
  <div class="ad-slot" id="ad">ad</div><div id="story">story</div>
  <script src="${AD}"></script><script src="/js/app.js"></script><img src="https://images.example.net/photo.png">`;
const banner = (buttons) => `<div id="cookie-bar" style="position:fixed;bottom:0">We use cookies. ${buttons}</div>
  <script>document.querySelectorAll('button').forEach((b) => b.onclick = () => { document.title = b.innerText; b.parentElement.remove(); });</script>`;

let chrome;
before(async () => {
  chrome = await openChrome({
    pages: {
      'news.example/': PAGE,
      'www.paused.example/': `${PAGE}<iframe src="https://news.example/"></iframe>`,
      'app.roku.com/': PAGE, // no every-site hiding here, see lists/own.txt
      'www.cnn.com/': '<div class="ad-slot-header">ad</div><p id="story">story</p>',
      'www.facebook.com/': '<a href="https://l.facebook.com/l.php?u=https%3A%2F%2Fnews.example%2F%3Fa%3D1%26fbclid%3Dx&h=abc">link</a>',
      'known.example/': banner('<button>Accept all</button><button id="onetrust-reject-all-handler">Nope</button>'),
      'words.example/': banner('<button>Accept all</button><button>Only necessary cookies</button>'),
      'german.example/': banner('<button>Alle akzeptieren</button><button>Alle ablehnen</button>'),
      'klaro.example/': banner('<button>Accept all</button><button class="cm-btn cm-btn-danger cn-decline">Nope</button>'),
      'disagree.example/': banner('<button>AGREE</button><button>DISAGREE</button>'),
      'sandbox.example/': '<iframe sandbox="allow-scripts" srcdoc="&lt;iframe src=&quot;https://inner.example/&quot;&gt;&lt;/iframe&gt;"></iframe>',
      'inner.example/': '<div class="our-cookie-words" style="position:fixed">We use cookies. <button onclick="fetch(`/said-no`)">Reject all</button></div>',
      'app.example/': `<div class="cookie-choice-made" style="position:fixed">Our cookie rules. ${'Long text of an app. '.repeat(300)}
        <button onclick="document.title = 'clicked'">Decline</button></div>`,
      'accept-only.example/': banner('<button>Accept all</button><button>Read more</button>'),
      'other-box.example/': '<div role="dialog" style="position:fixed">Do you consent to deleting this photo? <button onclick="document.title=\'clicked\'">Decline</button></div>',
      'tags.example/': `<script async src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>
        <script async src="https://www.google-analytics.com/analytics.js"></script>
        <script async src="https://securepubads.g.doubleclick.net/tag/js/gpt.js"></script>
        <script async src="https://c.amazon-adsystem.com/aax2/apstag.js"></script>
        <script>
          window.results = [];
          window.apstag = { _Q: [], init() { this._Q.push(['i', arguments]); }, fetchBids() { this._Q.push(['f', arguments]); } };
          apstag.init({ pubID: '1' });
          apstag.fetchBids({ slots: [] }, (bids) => results.push('apstag early ' + bids.length));
          window.dataLayer = []; dataLayer.hide = { end: () => results.push('page shown') }; function gtag() { dataLayer.push(arguments); }
          gtag('event', 'click', { event_callback: () => results.push('gtag early') });
          window.ga = function () { (ga.q = ga.q || []).push(arguments); };
          ga('send', 'event', { hitCallback: () => results.push('ga early') });
          window.googletag = { cmd: [] };
          googletag.cmd.push(() => {
            googletag.pubads().enableSingleRequest().setTargeting('a', 'b').collapseEmptyDivs();
            googletag.defineSlot('/1/x', [300, 250], 'x').addService(googletag.pubads()).setTargeting('p', 1);
            googletag.enableServices(); googletag.display('x');
            results.push('googletag ' + googletag.pubads().getSlots().length);
          });
          addEventListener('load', () => {
            gtag('event', 'click', { event_callback: () => results.push('gtag late') });
            ga('send', 'event', { hitCallback: () => results.push('ga late') });
            apstag.fetchBids({ slots: [] }, (bids) => results.push('apstag late ' + bids.length));
          });
        </script>`,
    },
  });
});
after(() => chrome.close());

const shown = (tab, selector) => tab.run('(s) => getComputedStyle(document.querySelector(s)).display !== "none"', selector);
// Right after it is installed the extension is slow for a few seconds, because Chrome is still reading the rule files.
const isHidden = (tab, selector) => waitFor(async () => !(await shown(tab, selector)), `${selector} to be hidden`).then(() => true, () => false);

// Opens the menu for a page and clicks a switch, like a person would.
async function flip(page, selector) {
  const site = await chrome.openTab(page);
  const menu = await chrome.openTab(`chrome-extension://${chrome.id}/popup/popup.html`, {
    // In a test the menu is a tab of its own, so tell it which tab is the page.
    beforeLoad: (tab) => tab.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `const query = chrome.tabs.query; chrome.tabs.query = async () => (await query.call(chrome.tabs, {})).filter((tab) => tab.url === ${JSON.stringify(page)});`,
    }),
  });
  await waitFor(() => menu.run('(s) => !document.querySelector(s).disabled', selector), 'the menu');
  const before = await menu.run('(s) => document.querySelector(s).checked', selector);
  await menu.run('(s) => document.querySelector(s).click()', selector);
  await waitFor(() => menu.run('(s) => !document.querySelector(s).disabled', selector), 'the change');
  assert.equal(await menu.run('(s) => document.querySelector(s).checked', selector), !before);
  assert.equal(await menu.run('() => document.getElementById("message").textContent'), '');
  await menu.close();
  await site.close();
}

// Websites can find out the ID. Without the key in the manifest, Chrome makes it from the path of the folder, which here is a new one
// each time. Then it would be a different one for everybody, and a way to recognize people.
test('every copy of the extension has the same ID', () => assert.equal(chrome.id, 'kmpcneinfmclfjboafefbjepgelapjcj'));

test('an ad file is blocked, its box is hidden, and the page itself is untouched', async () => {
  chrome.requests.length = 0;
  const tab = await chrome.openTab('https://news.example/');
  assert.ok(await isHidden(tab, '#ad'));
  assert.ok(await shown(tab, '#story'));
  assert.ok(!chrome.arrived(AD));
  assert.ok(chrome.arrived('https://news.example/js/app.js'));
  assert.ok(chrome.arrived('https://images.example.net/photo.png'));
  await tab.close();
});

test('no every-site hiding on a site with an exception', async () => {
  const tab = await chrome.openTab('https://app.roku.com/');
  await sleep(1000);
  assert.ok(await shown(tab, '#ad'));
  await tab.close();
});

test('the "ads and trackers" switch', async () => {
  await flip('https://news.example/', '[data-key=ads]');
  chrome.requests.length = 0;
  let tab = await chrome.openTab('https://news.example/');
  await sleep(1000);
  assert.ok(await shown(tab, '#ad'));
  assert.ok(chrome.arrived(AD));
  await tab.close();

  await flip('https://news.example/', '[data-key=ads]');
  chrome.requests.length = 0;
  tab = await chrome.openTab('https://news.example/');
  assert.ok(await isHidden(tab, '#ad'));
  assert.ok(!chrome.arrived(AD));
  await tab.close();
});

test('the "block on this site" switch: off for one site only, also inside its frames', async () => {
  await flip('https://www.paused.example/', '#site');
  chrome.requests.length = 0;
  let tab = await chrome.openTab('https://www.paused.example/?utm_source=x');
  await sleep(1000);
  assert.ok(await shown(tab, '#ad'));
  assert.equal(chrome.requests.filter(({ url }) => url === AD).length, 2, 'the page and its frame both get the file');
  assert.equal(await tab.run('() => location.search'), '?utm_source=x');
  await tab.close();

  chrome.requests.length = 0;
  tab = await chrome.openTab('https://news.example/');
  assert.ok(await isHidden(tab, '#ad'));
  assert.ok(!chrome.arrived(AD));
  await tab.close();

  await flip('https://www.paused.example/', '#site');
  chrome.requests.length = 0;
  tab = await chrome.openTab('https://www.paused.example/');
  assert.ok(await isHidden(tab, '#ad'));
  assert.ok(!chrome.arrived(AD));
  await tab.close();
});

test('the "YouTube ads" switch, and that settings are saved', async () => {
  await flip('https://news.example/', '[data-key=youtube]');
  assert.equal((await chrome.worker.run('() => chrome.storage.local.get()')).youtube, false);
  assert.deepEqual(await chrome.worker.run('async () => (await chrome.scripting.getRegisteredContentScripts()).map(({ id }) => id).filter((id) => !id.startsWith("fixes/"))'), ['cookies']);
  await flip('https://news.example/', '[data-key=youtube]');
});

test('tracking parameters are removed and the rest of the link stays', async () => {
  chrome.requests.length = 0;
  const tab = await chrome.openTab('https://news.example/?utm_source=x&page=2&q=a%20b+c&fbclid=1#top');
  assert.equal(await tab.run('() => location.href'), 'https://news.example/?page=2&q=a%20b+c#top');
  const request = chrome.requests.find(({ url }) => url.startsWith('https://news.example/?'));
  assert.equal(request.url, 'https://news.example/?page=2&q=a%20b+c');
  assert.equal(request.headers['sec-gpc'], '1');
  await tab.close();

  const same = await chrome.openTab('https://news.example/?b=1&&a=%2F&x');
  assert.equal(await same.run('() => location.search'), '?b=1&&a=%2F&x');
  await same.close();
});

test('a wrapped link goes straight to the real address', async () => {
  chrome.requests.length = 0;
  const tab = await chrome.openTab('https://www.facebook.com/');
  await tab.run('() => document.querySelector("a").click()');
  await waitFor(async () => (await tab.run('() => location.href').catch(() => '')) === 'https://news.example/?a=1', 'the real page');
  assert.ok(!chrome.arrived('https://l.facebook.com/'));
  await tab.close();
});

test('a link with the real address in its path goes there too', async () => {
  const links = {
    'https://www.google.com/amp/s/news.example/%3Fa=1': 'https://news.example/%3Fa=1',
    'https://www.google.co.uk/amp/s/news.example/': 'https://news.example/',
    'https://href.li/?https://news.example/?a=1&b=2': 'https://news.example/?a=1&b=2',
    'https://anonym.to/?https://news.example/#part': 'https://news.example/#part',
    'https://abc.r.us-east-1.awstrack.me/L0/https:%2F%2Fnews.example%2F%3Fa=1/1/0100-xyz/sig=1': 'https://news.example/?a=1',
    'https://aax-us-east.amazon-adsystem.com/x/c/JAbc/123/https://news.example/?a=1': 'https://news.example/?a=1',
    'https://www.youtube.com/redirect?event=x&q=https%3A%2F%2Fnews.example%2F': 'https://news.example/',
  };
  const arrived = await Promise.all(Object.entries(links).map(async ([link, address]) => {
    const tab = await chrome.openTab(link);
    const at = () => tab.run('() => location.href').catch(() => '');
    await waitFor(async () => (await at()) === address, link, 4000).catch(() => {});
    const result = await at();
    await tab.close();
    return [link, result];
  }));
  assert.deepEqual(Object.fromEntries(arrived), links);
});

test('the "tracking links" switch', async () => {
  await flip('https://news.example/', '[data-key=links]');
  const tab = await chrome.openTab('https://news.example/?utm_source=x');
  assert.equal(await tab.run('() => location.search'), '?utm_source=x');
  await tab.close();
  await flip('https://news.example/', '[data-key=links]');
});

test('cookie banners: the "no" button is clicked, and only that one', async () => {
  const titleAfter = async (site) => {
    const tab = await chrome.openTab(`https://${site}/`);
    const title = await waitFor(() => tab.run('() => document.title'), 'a click', 1500).catch(() => ''); // no click: no title
    await tab.close();
    return title;
  };
  assert.equal(await titleAfter('known.example'), 'Nope');
  assert.equal(await titleAfter('words.example'), 'Only necessary cookies');
  assert.equal(await titleAfter('german.example'), 'Alle ablehnen');
  assert.equal(await titleAfter('klaro.example'), 'Nope');
  assert.equal(await titleAfter('disagree.example'), 'DISAGREE');
  assert.equal(await titleAfter('app.example'), '');
  assert.equal(await titleAfter('accept-only.example'), '');
  assert.equal(await titleAfter('other-box.example'), '');
  await titleAfter('sandbox.example');
  assert.ok(chrome.arrived('https://inner.example/said-no'), 'also in a frame whose parent has no address of its own');
  await flip('https://news.example/', '[data-key=cookies]');
  assert.equal(await titleAfter('known.example'), '');
  await flip('https://news.example/', '[data-key=cookies]');
});

test('pages that wait for ad and analytics scripts keep working', async () => {
  chrome.requests.length = 0;
  const tab = await chrome.openTab('https://tags.example/');
  await sleep(500);
  assert.deepEqual((await tab.run('() => results')).sort(), ['apstag early 0', 'apstag late 0', 'ga early', 'ga late', 'googletag 0', 'gtag early', 'gtag late', 'page shown']);
  assert.deepEqual(chrome.requests.map(({ url }) => url).filter((url) => /googletagmanager|google-analytics|doubleclick|amazon/.test(url)), []);
  await tab.close();
});
