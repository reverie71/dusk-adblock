// The page fixes, the advanced hiding, the warning about scam sites and the number on the button, on made-up sites.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { withFixCode } from '../tools/build.mjs';
import { convertFixes } from '../tools/convert-fixes.mjs';
import { convertHiding } from '../tools/convert-hiding.mjs';
import { openChrome, sleep, waitFor } from './chrome.mjs';

// Per test site: the filters, the page, and what the page has to end up with in `results`. Pages use add() to write down a result.
const SITES = {
  'set': {
    filters: ['set, adsBlocked, false', 'set, shop.ads.on, true', 'set, checkAds, noopFunc', 'set, Object.prototype.wall, undefined', 'set, wrongKind, false'],
    page: 'window.adsBlocked = true; add(adsBlocked); var shop = {}; shop.ads = { on: false }; add(shop.ads.on); window.checkAds = () => 5; add(checkAds()); add(String({ wall: 1 }.other)); window.wrongKind = "text"; add(typeof wrongKind)',
    results: [false, true, null, 'undefined', 'boolean'],
  },
  'stop-on-read': { filters: ['aopr, popAds', 'aopw, blockCopy', 'aopr, a.b.c'], page: ['add(1); popAds; add(2)', 'add(3); window.blockCopy = 1; add(4)', 'a = { b: {} }; add(5); a.b.c; add(6)', 'add(7)'], results: [1, 3, 5, 7] },
  'stop-script': { filters: ['acs, document.title, evil', 'aost, Math.sin, inlineScript'], page: ['add(1); document.title; "evil"; add(2)', 'document.title; add(3)', 'Math.sin(1); add(4)', 'add(5)'], results: [1, 3, 5] },
  'timers': {
    filters: ['nostif, adCheck, 50', 'nosiif, adLoop', 'nano-stb, countdown, 60000, 0.001', 'aeld, load, adListener', 'aeld, /^scroll$/', 'norafif, adFrame'],
    page: `setTimeout(() => add('adCheck'), 50); setTimeout(() => add('other adCheck'), 51); setInterval(() => add('adLoop'), 50); setTimeout(() => add('countdown'), 60000);
      addEventListener('load', () => add('adListener')); addEventListener('load', () => add('good')); addEventListener('scroll', () => add('scroll')); dispatchEvent(new Event('scroll')); requestAnimationFrame(() => add('adFrame'))`,
    results: ['countdown', 'good', 'other adCheck'], sorted: true,
  },
  'windows': { filters: ['nowoif, pop.example', 'noeval-if, blocker', 'nowebrtc', 'alert-buster'], page: 'add(open("https://pop.example/x")); add(eval("1+1")); add(String(eval("\'blocker\'"))); add(new RTCPeerConnection().createDataChannel("x").send("y") === undefined); alert(1); add("on")', results: [null, 2, 'undefined', true, 'on'] },
  'requests': {
    filters: ['no-fetch-if, /ads method:POST', 'no-fetch-if, /list, emptyArr', 'no-xhr-if, tracker', 'trusted-prevent-xhr, vast, <VAST/>'],
    page: `(async () => {
      add(await (await fetch('/ads', { method: 'POST' })).text()); add(await (await fetch('/ads')).text()); add(await (await fetch('/list')).json());
      const xhr = (url, type = '') => new Promise((done) => { const x = new XMLHttpRequest(); x.open('GET', url); x.responseType = type; x.onload = () => done([x.status, x.response]); x.send(); });
      add(await xhr('/tracker')); add(await xhr('/vast')); add(await xhr('/real.json', 'json'));
    })()`,
    results: ['', 'real', [], [200, ''], [200, '<VAST/>'], [200, { ads: 1, ok: 2, list: [{ ad: { id: 1 } }, { id: 2 }] }]],
  },
  'answers': {
    filters: [
      'json-prune, ads list.[-].ad.id', 'json-prune-fetch-response, ads, , propsToMatch, one.json', 'json-prune-xhr-response, ads, , propsToMatch, one.json',
      'trusted-json-edit-fetch-response, ..list[?.kind=="ad"].on=false, propsToMatch, two.json', 'trusted-json-edit, .settings+={"blocker":false}', 'json-edit, ..items.*[?.type=="ad"]',
      'trusted-rpfr, "wall":true, "wall":false, three.json', 'm3u-prune, /ad-\\d+/, .m3u8', 'xml-prune, Period[id="ad"], , .mpd',
    ],
    page: `(async () => {
      add(JSON.parse('{"ads":1,"ok":2,"list":[{"ad":{"id":1}},{"id":2}]}'));
      add(await (await fetch('/one.json')).text()); add(await new Promise((done) => { const x = new XMLHttpRequest(); x.open('GET', '/one.json'); x.onload = () => done(x.responseText); x.send(); }));
      add(await (await fetch('/two.json')).text()); add(JSON.parse('{"settings":{"a":1}}')); add(JSON.parse('{"x":{"items":[{"type":"ad"},{"type":"post"},{"type":"ad"}]}}'));
      add(await (await fetch('/three.json')).text()); add(await (await fetch('/play.m3u8')).text()); add((await (await fetch('/play.mpd')).text()).includes('id="ad"'));
    })()`,
    results: [{ ok: 2, list: [{ id: 2 }] }, '{"ok":2}', '{"ok":2}', '{"a":{"list":{"kind":"ad","on":false}}}', { settings: { a: 1, blocker: false } }, { x: { items: [{ type: 'post' }] } }, '{"wall":false}', '#EXTM3U\n#EXTINF:5\nvideo-1.ts\n#EXTINF:5\nvideo-2.ts', false],
  },
  'cookies': {
    filters: ["trusted-set-cookie, consent, '{\"ads\":false,\"ok\":true}', 1year", 'set-cookie, banner, dismissed', 'set-local-storage-item, seen, true', "trusted-set-local-storage-item, choice, '{\"a\":1}'", 'set-local-storage-item, /^track/, $remove$', 'set-session-storage-item, x, emptyArr', 'remove-cookie, visits', 'trusted-set-cookie-reload, once, yes'],
    page: `add(document.cookie.split('; ').sort()); add([localStorage.seen, localStorage.choice, sessionStorage.x, localStorage.track1 ?? null]); localStorage.track1 = 5; document.cookie = 'visits=3'`,
    results: [['banner=dismissed', 'consent={"ads":false,"ok":true}', 'once=yes'], ['true', '{"a":1}', '[]', null]],
  },
  'forgets': { filters: ['set-cookie-reload, once, yes'], page: 'document.cookie = "once=; max-age=0"; add(document.cookie)', results: [''] },
  'elements': {
    filters: ['trusted-click-element, #settings\\, #refuse, , 100', 'ra, onclick|data-x, #lock', 'rc, no-scroll, body, stay', 'set-attr, img.lazy, src, [data-src]', 'href-sanitizer, a.out, ?url', 'href-sanitizer, a.code, ?to -base64', "trusted-create-html, #bait-parent, <div id=\"bait\"></div>", 'refresh-defuser, 1', 'disable-newtab-links'],
    html: '<div id="lock" onclick="1" data-x="1"></div><img class="lazy" data-src="/real.png"><a class="out" href="/go?url=https%3A%2F%2Fshop.example%2Fa">x</a><a class="code" href="/go?to=aHR0cHM6Ly9zaG9wLmV4YW1wbGUvYg==">x</a><div id="bait-parent"></div><button id="settings" onclick="add(\'settings\'); setTimeout(() => { document.body.insertAdjacentHTML(\'beforeend\', `<button id=refuse onclick=add(this.id)></button>`) }, 200)"></button>',
    page: 'setTimeout(() => { document.body.className = "no-scroll x"; setTimeout(() => { const q = (s) => document.querySelector(s); add([q("#lock").outerHTML, q("img").getAttribute("src"), q("a.out").href, q("a.code").href, Boolean(q("#bait")), document.body.className]); }, 300); }, 1500)',
    results: ['settings', 'refuse', ['<div id="lock"></div>', '/real.png', 'https://shop.example/a', 'https://shop.example/b', true, 'x']],
  },
  'script-text': { filters: ['rmnt, script, badWord', 'trusted-rpnt, script, /wait = \\d+/, wait = 0, condition, timer', 'rpnt, #text, SOLD, FREE'], page: ['add("badWord")', '/* timer */ wait = 30; add(wait)', '/* other */ wait = 30; add(wait)'], results: [0, 30] },
  'slow-script-text': { filters: ['rmnt, script, badWord', 'trusted-rpnt, script, /wait = \\d+/, wait = 0, condition, timer'], page: '', results: [0, 30] }, // its page comes in pieces, see below
  'calls': {
    filters: ['trusted-replace-argument, document.querySelector, 0, json:"title", condition, adframe', "trusted-suppress-native-method, Element.prototype.setAttribute, '\"data-ad\"', prevent", 'trusted-override-element-method, HTMLAnchorElement.prototype.click, a[target]', 'trusted-replace-outbound-text, String.prototype.trim, ad, no', 'prevent-innerHTML, #box, wall', 'trusted-prevent-dom-bypass, Node.prototype.appendChild, fetch', 'spoof-css, #box, display, block'],
    html: '<div id="box" style="display:none"></div>',
    page: `add(document.querySelector('#adframe').tagName); const box = document.querySelector('#box'); box.setAttribute('data-ad', 1); box.setAttribute('data-b', 1); add([box.hasAttribute('data-ad'), box.hasAttribute('data-b')]);
      const a = document.createElement('a'); a.target = 'x'; a.onclick = () => add('clicked'); a.click(); add(' ad '.trim()); box.innerHTML = 'wall'; box.innerHTML += 'ok'; add(box.innerHTML);
      const f = document.createElement('iframe'); document.body.appendChild(f); add(f.contentWindow.fetch === fetch); add([getComputedStyle(box).display, getComputedStyle(box).getPropertyValue('display')])`,
    results: ['TITLE', [false, true], 'no', 'ok', true, ['block', 'block']],
  },
  'checkers': { filters: ['nofab', 'nobab', 'popads.net'], page: 'new FuckAdBlock().onDetected(() => add("found")).onNotDetected(() => add("clean")); fuckAdBlock.on(true, () => add("found")).on(false, () => add("clean")); add(typeof PopAds)', results: ['object', 'clean', 'clean'] },
};

const START = '<title>x</title><script>window.results = []; const add = (x) => results.push(JSON.parse(JSON.stringify(x ?? null)));</script><body>';
const FILES = {
  '/ads': 'real', '/list': 'real', '/real.json': '{"ads":1,"ok":2,"list":[{"ad":{"id":1}},{"id":2}]}', '/one.json': '{"ads":1,"ok":2}', '/two.json': '{"a":{"list":{"kind":"ad","on":true}}}', '/three.json': '{"wall":true}',
  '/play.m3u8': '#EXTM3U\n#EXTINF:5\nvideo-1.ts\n#EXTINF:5\nad-1.ts\n#EXTINF:5\nvideo-2.ts', '/play.mpd': '<MPD><Period id="ad"/><Period id="1"/></MPD>',
};
const BOXES = `<div class="post" id="a"><b><i>Sponsored</i></b></div><div class="post" id="b"><b><i>News</i></b></div><div class="wall" id="c" data-w="1">x</div><p class="tall" id="d" style="height:300px">x</p>
  <div id="e" style="position:fixed">Subscribe</div><div id="f">Subscribe</div><section id="g"><h2>Ad</h2></section><section id="h"><h2>Add</h2></section><div id="i">one</div><div id="j">two</div>`;
const HIDING = [
  'boxes.example##.post:has-text(Sponsored)', 'boxes.example##.wall:remove-attr(data-w)', 'boxes.example##.tall:style(height: auto !important)', 'boxes.example##body > div:matches-css(position: fixed):has-text(/subscribe/i)',
  `big.example##:xpath('//*[contains(text(),"blocking software")]/..')`, 'link.example###go, #timer:others()',
  'boxes.example##h2:has-text(/^Ad$/):upward(section)', 'boxes.example##:matches-path(/other/) #i', 'boxes.example##:matches-path(/start/) #j', 'boxes.example###late:has-text(Ad):remove()',
];

const pages = { 'boxes.example/start': BOXES,
  'big.example/': `<script>const start = performance.now(); addEventListener('load', () => setTimeout(() => { window.waited = performance.now() - start; }, 300));</script><div id=wall><b>blocking software</b></div>${'<p>news</p>'.repeat(9000)}`,
  'link.example/': '<div id=ad>ad</div><main><i id=go>go</i><i id=timer>5</i><u id=other>ad</u></main>', 'clean.example/': '<p>hi</p><script>fetch("/data"); fetch("/data2")</script>', 'news.example/': '<p>news</p>',
  'busy.example/': '<script src="https://ad.doubleclick.net/ad.js"></script><script src="https://www.googletagmanager.com/gtag/js?id=1"></script><script>fetch("/data")</script>' };
for (const [name, { page, html = '' }] of Object.entries(SITES)) {
  pages[`${name}.example/`] = `${START}${html}${[page].flat().map((code) => `<script>${code}</script>`).join('')}`;
  for (const [file, text] of Object.entries(FILES)) pages[`${name}.example${file}`] = text;
}

pages['slow-script-text.example/'] = [`${START}<script>`, 'add("bad', 'Word")</script><script>/* timer */ wait =', ' 30; add(wait)</script><script>', '/* other */ wait = 30; add(wait)</script>'];

let chrome;
before(async () => {
  chrome = await openChrome({
    pages,
    edit(folder) { // the made-up sites take the place of the real tables
      const { tables } = convertFixes(Object.entries(SITES).flatMap(([name, { filters }]) => filters.map((filter) => `${name}.example##+js(${filter})`)));
      const index = [];
      tables.forEach((table, i) => {
        if (!Object.keys(table.sites).length) return;
        fs.writeFileSync(path.join(folder, `fixes/ads-${i}.js`), withFixCode(table));
        index.push({ group: 'ads', file: `fixes/ads-${i}.js`, hosts: Object.keys(table.sites) });
      });
      const [more] = convertFixes(['set.example##+js(set, fromTheOtherTable, 1)']).tables.filter((table) => table.sites['set.example']);
      fs.writeFileSync(path.join(folder, 'fixes/cookies-0.js'), withFixCode(more));
      index.push({ group: 'cookies', file: 'fixes/cookies-0.js', hosts: ['set.example'] });
      fs.writeFileSync(path.join(folder, 'fixes/index.json'), JSON.stringify(index));
      fs.writeFileSync(path.join(folder, 'hide/ads.json'), JSON.stringify(convertHiding(HIDING).table));
      fs.writeFileSync(path.join(folder, 'scam/sites.json'), '["scam.example"]');
      fs.writeFileSync(path.join(folder, 'rules/scam.json'), JSON.stringify([{ id: 1, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['scam.example'], resourceTypes: ['main_frame'] } }]));
    },
  });
});
after(() => chrome.close());

for (const [name, { results, sorted }] of Object.entries(SITES)) {
  test(`page fixes: ${name}`, async () => {
    const tab = await chrome.openTab(`https://${name}.example/`);
    const read = async () => { const list = await tab.run('() => window.results ?? []'); return sorted ? list.sort() : list; };
    await waitFor(async () => (await read()).length >= results.length, 'the results', 4000).catch(() => {});
    await sleep(150); // nothing more may come
    assert.deepEqual(await read(), results);
    await tab.close();
  });
}

test('page fixes: a page is asked for again when a cookie needs that, but only once', async () => {
  for (const site of ['https://cookies.example/', 'https://forgets.example/']) { // "forgets" takes the cookie away each time
    const from = chrome.requests.length;
    const tab = await chrome.openTab(`${site}?again`);
    const loads = () => chrome.requests.slice(from).filter(({ url }) => url === `${site}?again`);
    if (site.includes('forgets')) await waitFor(() => loads().length > 1, 'the second load');
    await sleep(500); // nothing more may come
    assert.equal(loads().length, site.includes('forgets') ? 2 : 1, 'the test above left the cookie on cookies.example');
    await tab.close();
  }
  const first = chrome.requests.filter(({ url }) => url === 'https://cookies.example/').map(({ headers }) => headers.cookie ?? '');
  assert.deepEqual(first.map((cookies) => cookies.includes('once=yes')), [false, true]);
});

test('a site in two tables gets the fixes of both', async () => {
  const tab = await chrome.openTab('https://set.example/');
  assert.equal(await tab.run('() => window.fromTheOtherTable'), 1);
  await tab.close();
});

test('advanced hiding: finds, hides, changes and removes', async () => {
  const tab = await chrome.openTab('https://boxes.example/start');
  const hidden = () => tab.run('() => [...document.querySelectorAll("[id]")].filter((e) => getComputedStyle(e).display === "none").map((e) => e.id).join("")');
  await waitFor(async () => (await hidden()) === 'aegj', 'the boxes').catch(() => {});
  assert.equal(await hidden(), 'aegj');
  assert.deepEqual(await tab.run('() => [document.querySelector("#c").hasAttribute("data-w"), document.querySelector("#d").offsetHeight < 100]'), [false, true]);
  await tab.run('() => { document.querySelector("#a i").textContent = "News"; document.querySelector("#b i").textContent = "Sponsored"; document.body.insertAdjacentHTML("beforeend", "<div id=late>Ad</div>"); }');
  await waitFor(async () => (await hidden()) === 'begj', 'the change').catch(() => {});
  assert.equal(await hidden(), 'begj', 'a box that is used for something else comes back');
  assert.equal(await tab.run('() => document.querySelector("#late")'), null);
  await tab.close();
});

test('advanced hiding: a search of a whole big page does not hold it up', async () => {
  const tab = await chrome.openTab('https://big.example/');
  await waitFor(() => tab.run('() => window.waited'), 'the page');
  assert.ok(await tab.run('() => window.waited') < 2500);
  assert.equal(await tab.run('() => getComputedStyle(document.querySelector("#wall")).display'), 'none');
  await tab.close();
});

test('advanced hiding: everything but the boxes that are named', async () => {
  const tab = await chrome.openTab('https://link.example/');
  const shown = () => tab.run('() => [...document.querySelectorAll("[id]")].filter((e) => getComputedStyle(e).display !== "none").map((e) => e.id).join()');
  await waitFor(async () => (await shown()) === 'go,timer', 'the boxes').catch(() => {});
  assert.equal(await shown(), 'go,timer');
  await tab.close();
});

test('scam sites: a warning, back, and "continue anyway"', async () => {
  const tab = await chrome.openTab('https://news.example/');
  const at = (text) => waitFor(async () => (await tab.run('() => location.href + document.body?.innerText').catch(() => '')).includes(text), text);
  const open = () => tab.run('() => { location.href = "https://scam.example/win?x=1"; }');
  await open();
  await at('scam.example is on a list');
  assert.ok(!chrome.arrived('https://scam.example/'));
  await tab.run('() => document.getElementById("back").click()');
  await at('https://news.example/');
  await sleep(500);
  await at('https://news.example/');
  await open();
  await at('scam.example is on a list');
  await tab.run('() => document.getElementById("continue").click()');
  await at('https://scam.example/win?x=1');
  assert.ok(chrome.arrived('https://scam.example/win?x=1'));
  await tab.close();
});

test('the number on the button counts what was blocked, and nothing else', async () => {
  const number = async (url) => {
    const tab = await chrome.openTab(url);
    await sleep(800);
    const text = await chrome.worker.run('async (url) => { for (const tab of await chrome.tabs.query({})) { const at = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }); if (at?.url === url) return chrome.action.getBadgeText({ tabId: tab.id }); } }', url);
    await tab.close();
    return text;
  };
  assert.equal(await number('https://clean.example/'), '');
  assert.equal(await number('https://busy.example/'), '2');
});
