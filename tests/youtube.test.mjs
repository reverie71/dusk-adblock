// The YouTube script, on a made-up page at www.youtube.com that is served from this computer. This checks that ad data is taken
// out, that requests are only changed when they should be, and that a playing ad is skipped. It does not check the real YouTube.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { openChrome, sleep, waitFor } from './chrome.mjs';

// Made-up field numbers, to test how requests are edited. As protobuf bytes: 28 01 (field 5) and c0 3e 01 (field 1000).
const TEST_FIELDS = [5, 1000];
const TEST_BYTES = Buffer.from([0x28, 1, 0xc0, 0x3e, 1]);

const video = () => ({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'abc' }, adPlacements: [1], adSlots: [1], playerAds: [1], adBreakHeartbeatParams: 'x' });
const cleaned = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'abc' } };
const short = (id, isAd) => ({ command: { reelWatchEndpoint: { videoId: id, ...(isAd && { adClientParams: { isAd: true } }) } } });

const adItem = { adSlotRenderer: { ad: 1 } };
const feed = () => ({ responseContext: {}, contents: { list: [{ videoRenderer: 1 }, adItem, { richItemRenderer: { content: adItem } }, { richItemRenderer: { content: { videoRenderer: 2 } } }] } });
const cleanedFeed = { responseContext: {}, contents: { list: [{ videoRenderer: 1 }, { richItemRenderer: { content: { videoRenderer: 2 } } }] } };

const PAGE = `<script>var ytInitialPlayerResponse = ${JSON.stringify(video())}; var ytInitialData = ${JSON.stringify(feed())};</script>
  <div id="movie_player"><video muted></video><button class="ytp-skip-ad-button" onclick="window.skipped = true">Skip</button></div>`;
const pages = {
  'www.youtube.com/watch': PAGE,
  'www.youtube.com/embed/abc': PAGE,
  'www.youtube.com/youtubei/v1/player': JSON.stringify(video()),
  'www.youtube.com/youtubei/v1/get_watch': JSON.stringify([{ playerResponse: video() }, { watchNextResponse: { title: 'next' } }]),
  'www.youtube.com/youtubei/v1/browse': JSON.stringify(feed()),
  'www.youtube.com/youtubei/v1/reel/reel_watch_sequence': JSON.stringify({ entries: [short('one'), short('ad', true), short('two')] }),
};

let chrome; // the extension as it is
let untouched; // a copy with nothing in AD_FREE_FIELDS
let editing; // a copy with test fields in AD_FREE_FIELDS
before(async () => {
  const withFields = (fields) => openChrome({
    pages,
    edit(folder) {
      const file = path.join(folder, 'youtube/main.js');
      const code = fs.readFileSync(file, 'utf8');
      const changed = code.replace(/const AD_FREE_FIELDS = \[.*\];/, `const AD_FREE_FIELDS = ${JSON.stringify(fields)};`);
      assert.notEqual(changed, code);
      fs.writeFileSync(file, changed);
    },
  });
  [chrome, untouched, editing] = await Promise.all([openChrome({ pages }), withFields([]), withFields(TEST_FIELDS)]);
});
after(() => Promise.all([chrome, untouched, editing].map((browser) => browser?.close())));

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

test('ads are taken out of lists of videos, however the page reads them', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  assert.deepEqual(await tab.run('() => ytInitialData'), cleanedFeed);
  assert.deepEqual(await tab.run(`async () => (await fetch('/youtubei/v1/browse')).json()`), cleanedFeed);
  const viaXhr = (type) => tab.run(`(type) => new Promise((done) => {
    const request = new XMLHttpRequest();
    request.open('GET', '/youtubei/v1/browse');
    request.responseType = type;
    request.onload = () => done(type ? request.response : JSON.parse(request.responseText));
    request.send();
  })`, type);
  assert.deepEqual(await viaXhr(''), cleanedFeed);
  assert.deepEqual(await viaXhr('json'), cleanedFeed);
  await tab.close();
});

test('the check for missing ads never gets to hold the video up, and other promises work', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  assert.deepEqual(await tab.run(`async () => {
    const seen = [];
    const player = { onAbnormalityDetected: () => seen.push('held up') };
    await Promise.resolve().then(() => { player.onAbnormalityDetected(); });
    await Promise.resolve('fine').then((value) => seen.push(value));
    await Promise.reject(new Error('no')).then(null, (error) => seen.push(error.message));
    return seen;
  }`), ['fine', 'no']);
  await tab.close();
});

test('a first video that starts with an ad is loaded once more, at the same time and in the same playlist', async () => {
  // One at a time: a tab in the background waits until you open it.
  const load = async (address, wait = 500) => {
    const tab = await chrome.openTab(`https://www.youtube.com${address}`);
    await tab.run(`() => {
      window.calls = [];
      document.body.append(Object.assign(document.createElement('yt-playlist-manager'), {
        getPlaylistData: () => 'the list', setPlaylistData: (list) => calls.push(['playlist', list]), setPlayerPlaybackControlData: (data) => calls.push(['controls', data]),
      }));
      Object.assign(movie_player, { getVideoData: () => ({ video_id: 'abc' }), getPlaylistId: () => null, loadVideoById: (...args) => calls.push(['load', ...args]) });
    }`);
    await sleep(wait);
    const calls = await tab.run('() => calls');
    await tab.close();
    return calls;
  };
  assert.deepEqual(await load('/watch?v=abc'), [['load', 'abc', 0]]);
  assert.deepEqual(await load('/watch?v=abc&t=1h2m3s'), [['load', 'abc', 3723]]);
  assert.deepEqual(await load('/watch?v=abc&t=90&list=L', 2200), [['load', 'abc', 90], ['playlist', 'the list'], ['controls', { playlistPanelRenderer: 'the list' }]]);
  assert.deepEqual(await load('/watch?v=other'), []);
  assert.deepEqual(await load('/embed/abc'), []);
});

test('Shorts: ads are taken out of the list, the other videos stay', async () => {
  const tab = await chrome.openTab('https://www.youtube.com/watch?v=abc');
  const { entries } = await tab.run(`async () => (await fetch('/youtubei/v1/reel/reel_watch_sequence')).json()`);
  assert.deepEqual(entries, [short('one'), short('two')]);
  await tab.close();
});

// Sends one request from the page and returns the text that arrived at the server.
async function arrivedText(browser, { address = '/youtubei/v1/player?prettyPrint=false', body, zipped = false, xhr = false }) {
  browser.requests.length = 0;
  const tab = await browser.openTab('https://www.youtube.com/watch?v=abc');
  await tab.run(`async (address, body, zipped, xhr) => {
    if (xhr) {
      const request = new XMLHttpRequest();
      request.open('POST', address);
      request.setRequestHeader('x-test', 'kept');
      const sent = new Promise((done) => { request.onloadend = done; });
      request.send(body);
      await sent;
      return;
    }
    if (zipped) body = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    await fetch(new Request(address, { method: 'POST', body, headers: { 'x-test': 'kept' } }));
  }`, address, body, zipped, xhr);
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
  assert.equal(await arrivedText(untouched, { body }), body);
});

test('a video request asks for a video without ads', async () => {
  const { params, ...rest } = JSON.parse(await arrivedText(chrome, { body: JSON.stringify(playerRequest()) }));
  assert.deepEqual(bytesOf(params), Buffer.from([0x78, 1])); // field 15: yes
  assert.deepEqual(rest, playerRequest());
});

test('with fields set: they are added to a video request, zipped or not', async () => {
  for (const how of [{}, { zipped: true }, { xhr: true }]) {
    const { params, ...rest } = JSON.parse(await arrivedText(editing, { body: JSON.stringify(playerRequest()), ...how }));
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

test('with fields set: a request that does not name its page counts for the page it comes from', async () => {
  const { playbackContext, ...body } = playerRequest(); // the player asks like this when a video is restarted
  assert.deepEqual(bytesOf(JSON.parse(await arrivedText(editing, { body: JSON.stringify(body) })).params), TEST_BYTES);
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
  await tab.run('() => { Object.assign(document.querySelector("video"), { muted: false, playbackRate: 1.5 }); movie_player.classList.add("ad-showing"); }');
  await waitFor(() => tab.run('() => window.skipped && document.querySelector("video").muted && document.querySelector("video").playbackRate === 16'), 'the skip');
  await tab.run('() => movie_player.classList.remove("ad-showing")');
  await waitFor(() => tab.run('() => !document.querySelector("video").muted && document.querySelector("video").playbackRate === 1.5'), 'the sound and speed');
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
