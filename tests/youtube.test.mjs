// The YouTube script, on a made-up page at www.youtube.com that is served from this computer. This checks that ad data is taken
// out, that requests are only changed when they should be, and that a playing ad is skipped. It does not check the real YouTube.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { openChrome, waitFor } from './chrome.mjs';

// Made-up field numbers, to test how requests are edited. As protobuf bytes: 28 01 (field 5) and c0 3e 01 (field 1000).
const TEST_FIELDS = [5, 1000];
const TEST_BYTES = Buffer.from([0x28, 1, 0xc0, 0x3e, 1]);

const video = () => ({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'abc' }, adPlacements: [1], adSlots: [1], playerAds: [1], adBreakHeartbeatParams: 'x' });
const cleaned = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'abc' } };
const short = (id, isAd) => ({ command: { reelWatchEndpoint: { videoId: id, ...(isAd && { adClientParams: { isAd: true } }) } } });

const PAGE = `<script>var ytInitialPlayerResponse = ${JSON.stringify(video())};</script>
  <div id="movie_player"><video muted></video><button class="ytp-skip-ad-button" onclick="window.skipped = true">Skip</button></div>`;
const pages = {
  'www.youtube.com/watch': PAGE,
  'www.youtube.com/youtubei/v1/player': JSON.stringify(video()),
  'www.youtube.com/youtubei/v1/get_watch': JSON.stringify([{ playerResponse: video() }, { watchNextResponse: { title: 'next' } }]),
  'www.youtube.com/youtubei/v1/reel/reel_watch_sequence': JSON.stringify({ entries: [short('one'), short('ad', true), short('two')] }),
};

let chrome; // the extension as it is
let editing; // a copy with test fields in AD_FREE_FIELDS
before(async () => {
  chrome = await openChrome({ pages });
  editing = await openChrome({
    pages,
    edit(folder) {
      const file = path.join(folder, 'youtube/main.js');
      const code = fs.readFileSync(file, 'utf8');
      const changed = code.replace(/const AD_FREE_FIELDS = \[.*\];/, `const AD_FREE_FIELDS = ${JSON.stringify(TEST_FIELDS)};`);
      assert.notEqual(changed, code);
      fs.writeFileSync(file, changed);
    },
  });
});
after(async () => { await chrome?.close(); await editing?.close(); });

test('ad data is taken out of video answers, and nothing else', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  assert.deepEqual(await tab.run('() => ytInitialPlayerResponse'), cleaned);
  const get = (name, how) => tab.run(`async (name, how) => {
    const response = await fetch('/youtubei/v1/' + name, { method: 'POST', body: '{}' });
    return how === 'json' ? response.json() : JSON.parse(await response.text());
  }`, name, how);
  assert.deepEqual(await get('player', 'json'), cleaned);
  assert.deepEqual(await get('player', 'text'), cleaned);
  assert.deepEqual(await get('get_watch', 'json'), [{ playerResponse: cleaned }, { watchNextResponse: { title: 'next' } }]);
  const other = { adPlacements: 'a setting with the same name', entries: ['a', { b: 1 }], list: [1, null, 'x'] };
  assert.deepEqual(await tab.run('(text) => JSON.parse(text)', JSON.stringify(other)), other);
  await tab.close();
});

test('Shorts: ads are taken out of the list, the other videos stay', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  const { entries } = await tab.run(`async () => (await fetch('/youtubei/v1/reel/reel_watch_sequence')).json()`);
  assert.deepEqual(entries, [short('one'), short('two')]);
  await tab.close();
});

// Sends one request from the page and returns the text that arrived at the server.
async function arrivedText(browser, { address = '/youtubei/v1/player?prettyPrint=false', body, zipped = false }) {
  browser.requests.length = 0;
  const tab = await browser.openTab('https://www.youtube.com/watch?v=abc');
  await tab.run(`async (address, body, zipped) => {
    if (zipped) body = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    await fetch(new Request(address, { method: 'POST', body, headers: { 'x-test': 'kept' } }));
  }`, address, body, zipped);
  await tab.close();
  const request = browser.requests.find(({ url }) => new URL(url).pathname === address.split('?')[0]);
  assert.equal(request.headers['x-test'], 'kept');
  return (zipped ? gunzipSync(request.body) : request.body).toString();
}
const playerRequest = ({ page = '/watch?v=abc', client = 'WEB', params } = {}) => ({
  context: { client: { clientName: client } }, videoId: 'abc', playbackContext: { contentPlaybackContext: { currentUrl: page } }, ...(params && { params }),
});
const bytesOf = (params) => Buffer.from(params, 'base64url');

test('requests are left alone while no fields are set', async () => {
  const body = JSON.stringify(playerRequest());
  assert.equal(await arrivedText(chrome, { body }), body);
});

test('with fields set: they are added to a video request, zipped or not', async () => {
  for (const zipped of [false, true]) {
    const { params, ...rest } = JSON.parse(await arrivedText(editing, { body: JSON.stringify(playerRequest()), zipped }));
    assert.deepEqual(bytesOf(params), TEST_BYTES);
    assert.deepEqual(rest, playerRequest());
  }
});

test('with fields set: params that are already there are kept, and the fields are not added twice', async () => {
  const old = Buffer.from([0x0a, 0x03, 0xfb, 0xff, 0xbf]);
  const first = JSON.parse(await arrivedText(editing, { body: JSON.stringify(playerRequest({ params: encodeURIComponent(old.toString('base64')) })) }));
  assert.deepEqual(bytesOf(first.params), Buffer.concat([old, TEST_BYTES]));
  const again = JSON.stringify(first);
  assert.equal(await arrivedText(editing, { body: again }), again);
});

test('with fields set: a click inside the page (get_watch) works too', async () => {
  const { context, ...inner } = playerRequest();
  const text = await arrivedText(editing, { address: '/youtubei/v1/get_watch', body: JSON.stringify({ context, playerRequest: inner }) });
  assert.deepEqual(bytesOf(JSON.parse(text).playerRequest.params), TEST_BYTES);
});

test('with fields set: Shorts, other players, other addresses and odd data are left alone', async () => {
  const cases = [
    { body: JSON.stringify(playerRequest({ page: '/shorts/abc' })) },
    { body: JSON.stringify(playerRequest({ client: 'WEB_REMIX' })) },
    { body: JSON.stringify(playerRequest({ client: 'TVHTML5' })) },
    { body: JSON.stringify(playerRequest()), address: '/youtubei/v1/next?prettyPrint=false' },
    { body: JSON.stringify(playerRequest()), address: '/youtubei/v1/reel/reel_item_watch' },
    { body: JSON.stringify(playerRequest()), address: '/youtubei/v1/browse' },
    { body: 'not json' },
    { body: '{"context":{}}' },
  ];
  for (const request of cases) assert.equal(await arrivedText(editing, request), request.body);
});

test('an ad that plays is muted and skipped, and the sound comes back', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  await tab.run('() => { document.querySelector("video").muted = false; movie_player.classList.add("ad-showing"); }');
  await waitFor(() => tab.run('() => window.skipped && document.querySelector("video").muted'), 'the skip');
  await tab.run('() => movie_player.classList.remove("ad-showing")');
  await waitFor(() => tab.run('() => !document.querySelector("video").muted'), 'the sound');
  await tab.close();
});

test('an ad inside the video stream does not make the video jump to its end', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  // The page's video is 600 seconds long. An ad of its own is shorter, a stream with an ad in it is longer.
  const jumped = (duration) => tab.run(`async (duration) => {
    JSON.parse('{"videoDetails":{"videoId":"abc","lengthSeconds":"600"}}');
    const video = document.querySelector('video');
    let time = 0;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => duration });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => time, set: (value) => { time = value; } });
    movie_player.classList.add('ad-showing');
    await new Promise((done) => setTimeout(done, 700));
    movie_player.classList.remove('ad-showing');
    return time;
  }`, duration);
  assert.equal(await jumped(30), 30);
  assert.equal(await jumped(630), 0);
  await tab.close();
});

test('the "ad blockers are not allowed" window is removed', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  await tab.run(`() => {
    const box = document.createElement('tp-yt-paper-dialog');
    box.append(document.createElement('ytd-enforcement-message-view-model'));
    document.body.append(box);
  }`);
  await waitFor(() => tab.run('() => !document.querySelector("ytd-enforcement-message-view-model, tp-yt-paper-dialog")'), 'the window and its box to go');
  await tab.close();
});

test('the script does not run on other sites', async () => {
  const tab = await chrome.openTab('https://video.example/');
  assert.equal(await tab.run('() => "ytInitialPlayerResponse" in window'), false);
  await tab.close();
});
