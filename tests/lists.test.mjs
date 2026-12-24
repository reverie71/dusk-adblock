// The list converters, the build and the list update. No browser needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { build } from '../tools/build.mjs';
import { convertHiding } from '../tools/convert-hiding.mjs';
import { convertNetwork } from '../tools/convert-network.mjs';
import { updateLists } from '../tools/update-lists.mjs';
import { convertFixes, splitArguments, toFix } from '../tools/convert-fixes.mjs';
import { holds, mayUse, readList as readFilterList, withoutYouTube } from '../tools/read-list.mjs';
import { linkRules } from '../tools/link-rules.mjs';
import { toSteps } from '../tools/steps.mjs';
import { namesOf, hidingFor } from '../extension/lib/hide.js';

const EXTENSION = path.join(import.meta.dirname, '../extension');
const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-lists-'));
// Only the parts about plain hiding.
const selectorsFor = (host, table) => { const { generic, selectors } = hidingFor(host, table); return { generic, selectors }; };
const convertOne = (line) => convertNetwork([line]).rules[0];

test('a whole-host filter becomes a list of hosts', () => {
  const { rules } = convertNetwork(['||track.example.com^', '||ads.example^', '||deep.track.example.com^', '||cdn.example.com^$script']);
  assert.deepEqual(rules, [
    { id: 1, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['ads.example', 'track.example.com'] } },
    { id: 2, priority: 1, action: { type: 'block' }, condition: { resourceTypes: ['script'], requestDomains: ['cdn.example.com'] } },
  ]);
});

test('options become conditions', () => {
  assert.deepEqual(convertOne('/banner/*$script,third-party,domain=a.com|~b.a.com').condition, {
    domainType: 'thirdParty', initiatorDomains: ['a.com'], excludedInitiatorDomains: ['b.a.com'], resourceTypes: ['script'], urlFilter: '/banner/',
  });
});

test('a filter that names whole pages only to leave them out is kept', () => {
  assert.deepEqual(convertOne('/track/*$~document,~subdocument').condition, { excludedResourceTypes: ['main_frame', 'sub_frame'], urlFilter: '/track/' });
});

test('exceptions win over blocks', () => {
  const [block, allow] = [convertOne('/ads.js'), convertOne('@@/ads.js$domain=a.com')];
  assert.equal(allow.action.type, 'allow');
  assert.ok(allow.priority > block.priority);
});

test('filters Chrome cannot express are skipped, not widened', () => {
  const lines = ['||a.com^$popup', '||a.com/x$document', '/ad(?!min)/$script', '||a.com^$domain=b.*', '||a.com^$domain=b.com|~c.*', '$script', '||a.com^$csp=x'];
  const { rules, skipped } = convertNetwork(lines);
  assert.deepEqual(rules, []);
  assert.equal(Object.values(skipped).reduce((a, b) => a + b), lines.length);
});

test('the privacy signal is also sent on requests that a list exception lets through', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(EXTENSION, 'rules/links.json'), 'utf8'));
  const signal = rules.find(({ action }) => action.type === 'modifyHeaders');
  assert.ok(signal.priority > convertOne('@@||a.com^$document').priority);
});

test('comments and hiding filters are not network filters', () => {
  assert.deepEqual(convertNetwork(['! ||a.com^', '[Adblock Plus 2.0]', '##.ad', 'a.com#@#.ad', 'a.com#?#.x:has-text(Ad)', '']).rules, []);
});

test('hiding filters: every site, one site, exceptions', () => {
  const { css, table } = convertHiding(['##.ad', '##.promo', 'shop.com#@#.promo', 'news.com,news.*##.box', 'news.com##p:has-text(Ad)', '@@||bait.com^$generichide']);
  assert.match(css, /^\.ad \{ display: none !important; \}/);
  assert.doesNotMatch(css, /promo/);
  assert.deepEqual(selectorsFor('www.news.com', table), { generic: true, selectors: ['.box', '.box', '.promo'] });
  assert.deepEqual(selectorsFor('news.co.uk', table), { generic: true, selectors: ['.box', '.promo'] });
  assert.deepEqual(selectorsFor('shop.com', table), { generic: true, selectors: [] });
  assert.deepEqual(selectorsFor('bait.com', table), { generic: false, selectors: [] });
});

test('sites where nothing, or no every-site selector, is hidden: all the ways a list can write it', () => {
  const { table, counts } = convertHiding([
    '##.ad', 'part.com##.box', '@@$generichide,domain=one.com|two.com', '@@||www.search.*/find?$generichide', '@@://localhost:$generichide',
    '@@://192.168.$generichide', '@@||part.com^$elemhide', '@@/anywhere/$generichide',
  ]);
  for (const host of ['one.com', 'www.two.com', 'www.search.com', 'www.search.co.uk', 'localhost', '192.168.1.5', 'part.com']) {
    assert.deepEqual(selectorsFor(host, table), { generic: false, selectors: [] }, host);
  }
  for (const host of ['three.com', 'maps.search.com', '192.169.1.5']) assert.equal(selectorsFor(host, table).generic, true, host);
  assert.equal(counts.skipped, 1);
});

test('a list cannot make a page load something with a style', () => {
  const { table, counts } = convertHiding(['a.com##.x:style(color: red)', 'a.com##.x:style(background: URL(https://b.example/?seen))', 'a.com##.x:has-text(Ad):style(background: image-set("//b.example" 1x))', 'a.com##.x:style(background: u\\72l(b))']);
  assert.deepEqual([table.styles, table.advanced, counts.skipped], [{ 'a.com': ['.x:style(color: red)'] }, {}, 3]);
});

test('only the lists of uBlock Origin may put code into a page', () => {
  const strong = ['a.com##+js(trusted-rpnt, script, a, b)', 'a.com##+js(rpnt, script, a, b)', "a.com##+js('trusted-create-html', body, x)"];
  assert.ok(strong.every((line) => mayUse('ublock-filters.txt', line) && !mayUse('easylist-cookie.txt', line)));
  assert.ok(mayUse('easylist-cookie.txt', 'a.com##+js(set-cookie, consent, no)'));
});

test('an exception for a part of a site', () => {
  const { table } = convertHiding(['site.com##.box', 'mail.site.com#@#.box']);
  assert.deepEqual(selectorsFor('www.site.com', table).selectors, ['.box']);
  assert.deepEqual(selectorsFor('mail.site.com', table).selectors, []);
  assert.deepEqual(selectorsFor('new.mail.site.com', table).selectors, []);
});

test('host names a page is looked up under', () => {
  for (const name of ['www.example.co.uk', 'example.co.uk', 'www.example.*', 'example.*']) assert.ok(namesOf('www.example.co.uk').includes(name), name);
  for (const name of ['www.google.*', 'google.*']) assert.ok(namesOf('www.google.com').includes(name), name);
  assert.ok(!namesOf('news.example.com').includes('news.*'), 'example.com is not an ending');
  assert.deepEqual(namesOf('localhost'), ['localhost']);
  assert.ok(namesOf('192.168.1.5').includes('192.168.*'));
});

test('the files in the extension folder match the lists', () => {
  const out = temporary();
  build({ out, log() {} });
  const files = fs.readdirSync(out, { recursive: true }).filter((file) => fs.statSync(path.join(out, file)).isFile());
  assert.ok(files.length > 25);
  for (const file of files) {
    assert.ok(fs.readFileSync(path.join(out, file)).equals(fs.readFileSync(path.join(EXTENSION, file))), `${file} is old: run npm run build`);
  }
});

test('parts of a list that are for other blockers are left out', () => {
  assert.ok(holds('env_mv3 && !(env_firefox || adguard)'));
  assert.ok(!holds('!env_chromium || env_firefox'));
  assert.ok(holds('env_firefox || env_chromium && !env_mobile'));
  const folder = temporary();
  fs.writeFileSync(path.join(folder, 'more.txt'), 'inside\n');
  fs.writeFileSync(path.join(folder, 'list.txt'), 'a\n!#if env_firefox\nb\n!#if env_chromium\nc\n!#endif\n!#else\nd\n!#endif\n!#include more.txt\n!#include list.txt\ne\n');
  assert.deepEqual(readFilterList(path.join(folder, 'list.txt')).filter(Boolean), ['a', 'd', 'inside', 'e']);
});

test('other lists do not work on YouTube, but keep what they have for other sites', () => {
  const onlyYouTube = ['youtube.com,m.youtube.com##.x', 'www.youtube.com,~music.youtube.com##+js(set, a, 1)', '||youtube.com/youtubei/v1/log_event', '||r1.googlevideo.com^$media', '/ads/$domain=youtube.com|youtu.be'];
  assert.deepEqual(onlyYouTube.map(withoutYouTube), onlyYouTube.map(() => null));
  assert.equal(withoutYouTube('a.com,www.youtube.com,b.*##.x'), 'a.com,b.*##.x');
  assert.equal(withoutYouTube('||googlevideo.com^$media,domain=youtube.com|a.com,3p'), '||googlevideo.com^$media,domain=a.com,3p');
  const others = [
    'nfl.com##+js(trusted-prevent-fetch, imasdk, googlesyndication.com youtube.com ytimg.com)', 'youtubelike.com,youtube.videodeck.net##.x', 'a.com##a[href*="youtube.com"]', '##.x',
    'a.com>>,~youtube.com##+js(nowoif)', '~youtube.com##.x', '||youtube.com/embed/$domain=a.com', '||youtubevanced.$all', '*$frame,denyallow=youtube.com,domain=a.com', '||a.com^$script,domain=~youtube.com',
  ];
  assert.deepEqual(others.map(withoutYouTube), others);
});

test('more options: short names, methods, everything but, regular expressions, one filter that cancels another', () => {
  assert.deepEqual(convertOne('/x.js$3p,xhr,from=a.com,to=b.com|~c.b.com,method=post').condition, {
    domainType: 'thirdParty', initiatorDomains: ['a.com'], requestDomains: ['b.com'], excludedRequestDomains: ['c.b.com'], requestMethods: ['post'], resourceTypes: ['xmlhttprequest'], urlFilter: '/x.js',
  });
  assert.equal(convertOne('/x.js$1p').condition.domainType, 'firstParty');
  assert.deepEqual(convertOne('*$script,domain=a.com,denyallow=b.com').condition, { initiatorDomains: ['a.com'], excludedRequestDomains: ['b.com'], resourceTypes: ['script'] });
  assert.equal(convertOne('/ad[0-9]+\\.js$/$script').condition.regexFilter, 'ad[0-9]+\\.js$');
  assert.deepEqual(convertNetwork(['||a.com^$script,3p', '||a.com^$3p,script,badfilter']).rules, []);
});

test('scam sites, stand-ins, parameters and hidden links are collected', () => {
  const standIns = { noopjs: { file: 'empty.js', types: ['script'] } };
  const { rules, sites, params, wrappers } = convertNetwork([
    '||bad.example^$document', '||pop.example^$doc,popup', '||a.com/page$document', '||a.com/x.js$redirect=noopjs:10', '||a.com/y.js$redirect=unknown', '$removeparam=utm_x', '||b.com^$removeparam=ref',
    '$removeparam=pf,domain=c.com|d.com', '$removeparam=/^x/', '||go.example/?$urlskip=?url',
  ], standIns);
  assert.deepEqual(sites, ['bad.example', 'pop.example']);
  assert.deepEqual(rules.map(({ action, condition }) => [action.redirect?.extensionPath ?? action.type, condition.resourceTypes]), [['/stand-ins/empty.js', ['script']], ['block', undefined]]);
  assert.deepEqual(params, [{ param: 'utm_x', hosts: [] }, { param: 'ref', hosts: ['b.com'] }, { param: 'pf', hosts: ['c.com', 'd.com'] }]);
  assert.deepEqual(wrappers, [{ urlFilter: '||go.example/?', param: 'url' }]);
});

test('$all is about the site itself and about everything that is loaded from it', () => {
  const { rules, sites } = convertNetwork(['||worse.example^$all', '||worst.example^$all,reason=malicious', '||a.com/page/$all', '||b.example^$all,domain=~c.com']);
  assert.deepEqual(sites, ['worse.example', 'worst.example']);
  assert.deepEqual(rules.map(({ condition }) => condition.requestDomains ?? condition.urlFilter), [['worse.example', 'worst.example'], ['b.example'], '||a.com/page/']);
  assert.ok(rules.every(({ condition }) => condition.resourceTypes.includes('script') && !condition.resourceTypes.includes('main_frame')));
});

test('link rules: a site also gets the names for every site, and names that are too common stay', () => {
  const { rules } = linkRules({ params: [{ param: 'utm_x', hosts: [] }, { param: 'id', hosts: [] }, { param: 'ref', hosts: ['b.com'] }, { param: 'tag', hosts: ['m.b.com'] }], keep: ['id', 'site:pay.example'], noCookies: [] });
  const removed = rules.filter(({ action }) => action.type === 'redirect').map(({ priority, condition, action }) => [priority, condition.requestDomains, action.redirect.transform.queryTransform.removeParams]);
  assert.deepEqual(removed, [[1, undefined, ['utm_x']], [2, ['b.com'], ['utm_x', 'ref']], [3, ['m.b.com'], ['utm_x', 'ref', 'tag']]]);
  assert.deepEqual(rules[0].condition.excludedRequestDomains, ['pay.example']);
});

test('page fixes: arguments, names and exceptions', () => {
  assert.deepEqual(splitArguments(`set, a.b, '{"x":1,"y":2}', , one\\, two`), ['set', 'a.b', '{"x":1,"y":2}', '', 'one, two']);
  assert.deepEqual(toFix('aopr, adblock'), ['stopOnRead', 'adblock']);
  assert.deepEqual(toFix('trusted-click-element, a\\, b:is(c\\, d), , 500'), ['click', ['a', 'b:is(c, d)'], '', '500']);
  assert.equal(toFix('no-such-fix, x'), null);
  const { tables } = convertFixes(['a.com,b.com##+js(aopr, x)', 'b.com#@#+js(aopr, x)', 'm.a.com#@#+js(aopr, x)', 'c.com##+js(aopr, x)', 'c.com#@#+js()', 'd.*##+js(aopr, x)']);
  assert.deepEqual(Object.assign({}, ...tables.map(({ sites }) => sites)), { 'a.com': [0] });
  assert.deepEqual(Object.assign({}, ...tables.map(({ not }) => not)), { 'm.a.com': [0] });
});

test('advanced hiding becomes steps', () => {
  assert.deepEqual(toSteps('div.post:has-text(Sponsored):upward(2) > a'), { steps: [['find', 'div.post'], ['text', 'Sponsored'], ['up', 2], ['child', 'a']] });
  assert.deepEqual(toSteps('.x:not(:has-text(/a\\)b/)):remove()'), { steps: [['find', '.x'], ['not', [['text', '/a\\)b/']]]], action: 'remove' });
  assert.deepEqual(toSteps('p:has(+ div:has-text(x)):style(color: red)'), { steps: [['find', 'p'], ['has', [['next', 'div'], ['text', 'x']]]], action: 'style', value: 'color: red' });
  assert.deepEqual(toSteps('#a, .b:others()'), { steps: [['find', '#a, .b'], ['others']] });
  assert.equal(toSteps('.a:has-text(x), .b'), null);
  assert.deepEqual(toSteps(':xpath(//b[contains(text(),"VPN")]/../..)'), { steps: [['xpath', '//b[contains(text(),"VPN")]/../..']] });
  assert.deepEqual(toSteps(':matches-path(/market) a[href^="/x/?y="]'), { steps: [['find', 'html'], ['path', '/market'], ['find', 'a[href^="/x/?y="]']] });
});

test('updating the lists replaces them only when every download is good', async () => {
  const folder = temporary();
  const sources = [{ name: 'EasyList', file: 'a.txt', url: 'https://a.example/lists/a' }, { name: 'EasyPrivacy', file: 'b.txt', url: 'https://a.example/lists/b' }];
  const old = '! an old copy\n';
  const reset = () => {
    fs.writeFileSync(path.join(folder, 'sources.json'), JSON.stringify(sources));
    for (const { file } of sources) fs.writeFileSync(path.join(folder, file), old);
  };
  const list = (title) => `[Adblock Plus 2.0]\n! Version: 7\n! Title: ${title}\n! Last modified: today\n||x.com^\n`;
  const server = (answers) => async (url) => { const text = answers[url.replace('https://a.example/lists/', '')]; return { ok: text !== undefined, status: 404, text: async () => text }; };
  const run = (answers) => updateLists({ folder, download: server(answers), log() {} });
  const readList = (file) => fs.readFileSync(path.join(folder, file), 'utf8');

  reset();
  await assert.rejects(run({ a: list('EasyList') }), /404/);
  await assert.rejects(run({ a: list('EasyList'), b: '<html>not found</html>' }), /not the list/);
  assert.equal(readList('a.txt'), old);

  await run({ a: list('EasyList'), b: list('EasyPrivacy') });
  assert.equal(readList('b.txt'), list('EasyPrivacy'));
  assert.equal(JSON.parse(readList('sources.json'))[0].version, '7');

  // A list in parts. A part from somewhere else is not taken.
  await run({ a: `${list('EasyList')}!#include more.txt\n||z.com^`, b: list('EasyPrivacy'), 'more.txt': '||y.com^' });
  assert.equal(readList('a.txt'), `${list('EasyList')}||y.com^\n||z.com^`);
  await assert.rejects(run({ a: `${list('EasyList')}!#include https://b.example/x.txt`, b: list('EasyPrivacy') }), /strange part/);
  await assert.rejects(run({ a: `${list('EasyList')}!#include a`, b: list('EasyPrivacy') }), /strange part/);
});

test('every list says where it is from and what its license is', () => {
  const lists = path.join(import.meta.dirname, '../lists');
  for (const source of JSON.parse(fs.readFileSync(path.join(lists, 'sources.json'), 'utf8'))) {
    for (const key of ['name', 'homepage', 'credit', 'license', 'licensePage', 'lastModified']) assert.ok(source[key], `${source.file}: ${key}`);
    assert.match(source.url, /^https:\/\//);
    assert.ok(fs.existsSync(path.join(lists, source.file)));
  }
});

test('the extension uses only its own files', () => {
  const files = fs.readdirSync(EXTENSION, { recursive: true }).filter((file) => /\.(js|html|css)$/.test(file) && !/^hide.*\.css/.test(file));
  assert.ok(files.length > 10);
  for (const file of files) {
    const text = fs.readFileSync(path.join(EXTENSION, file), 'utf8').replace(/^\}\)\(\{.*\}\);$/m, ''); // the table in a file of page fixes is only data
    assert.doesNotMatch(text, /(src|href)="https?:|import .*https?:|fetch\(['"`]http|\beval\(|new Function/, file);
  }
});
