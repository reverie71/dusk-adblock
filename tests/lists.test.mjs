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
import { namesOf, selectorsFor } from '../extension/lib/hide.js';

const EXTENSION = path.join(import.meta.dirname, '../extension');
const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-lists-'));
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
  const lines = ['||a.com^$popup', '||a.com^$document', '/ad[0-9]+/$script', '||a.com^$domain=b.*', '||a.com^$domain=b.com|~c.*', '$script', '||a.com^$csp=x'];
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
  for (const file of ['rules/ads.json', 'rules/trackers.json', 'rules/stand-ins.json', 'rules/links.json', 'links/wrappers.json', 'hide/generic.css', 'hide/sites.json']) {
    assert.ok(fs.readFileSync(path.join(out, file)).equals(fs.readFileSync(path.join(EXTENSION, file))), `${file} is old: run npm run build`);
  }
});

test('updating the lists replaces them only when every download is good', async () => {
  const folder = temporary();
  const sources = [{ name: 'EasyList', file: 'a.txt', url: 'a' }, { name: 'EasyPrivacy', file: 'b.txt', url: 'b' }];
  const old = '! an old copy\n';
  const reset = () => {
    fs.writeFileSync(path.join(folder, 'sources.json'), JSON.stringify(sources));
    for (const { file } of sources) fs.writeFileSync(path.join(folder, file), old);
  };
  const list = (title) => `[Adblock Plus 2.0]\n! Version: 7\n! Title: ${title}\n! Last modified: today\n||x.com^\n`;
  const server = (answers) => async (url) => ({ ok: answers[url] !== undefined, status: 404, text: async () => answers[url] });
  const run = (answers) => updateLists({ folder, download: server(answers), log() {} });
  const readList = (file) => fs.readFileSync(path.join(folder, file), 'utf8');

  reset();
  await assert.rejects(run({ a: list('EasyList') }), /404/);
  await assert.rejects(run({ a: list('EasyList'), b: '<html>not found</html>' }), /not the list/);
  assert.equal(readList('a.txt'), old);

  await run({ a: list('EasyList'), b: list('EasyPrivacy') });
  assert.equal(readList('b.txt'), list('EasyPrivacy'));
  assert.equal(JSON.parse(readList('sources.json'))[0].version, '7');
});

test('the extension uses only its own files', () => {
  const files = fs.readdirSync(EXTENSION, { recursive: true }).filter((file) => /\.(js|html|css)$/.test(file) && !file.startsWith('hide'));
  assert.ok(files.length > 10);
  for (const file of files) {
    const text = fs.readFileSync(path.join(EXTENSION, file), 'utf8');
    assert.doesNotMatch(text, /(src|href)="https?:|import .*https?:|fetch\(['"`]http|\beval\(|new Function/, file);
  }
});
