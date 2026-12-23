// YouTube. Runs inside YouTube's own page, before its scripts.
//
// 1. Answers: YouTube's server tells the player which ads to show. Those fields are taken out before the player sees them.
// 2. Requests: the player's request can carry yes/no fields that ask for a video without ads. Off for now, see AD_FREE_FIELDS.
// 3. Player: an ad that still starts is muted and skipped.
//
// The ad boxes on the page are hidden by the lists (hide/sites.json), not here.
(() => {
  'use strict';

  // ---- 1. Answers ----

  const isAdField = (name) => name === 'playerAds' || /^ad[A-Z]/.test(name); // adPlacements, adSlots, adBreak...
  const isVideoAnswer = (data) => Boolean(data?.playabilityStatus || data?.streamingData || data?.videoDetails);
  const isShortAd = (entry) => Boolean(entry?.command?.reelWatchEndpoint?.adClientParams?.isAd);

  const videoLengths = new Map(); // video id -> seconds, needed in part 3
  function noteLength(details) {
    if (details?.videoId && Number(details.lengthSeconds) > 0) videoLengths.set(details.videoId, Number(details.lengthSeconds));
  }

  // The video data is the answer itself, its playerResponse, or an item in a list of answers.
  function removeAds(answer) {
    if (!answer || typeof answer !== 'object') return answer;
    for (const part of Array.isArray(answer) ? answer : [answer]) {
      for (const data of [part, part?.playerResponse]) {
        if (!isVideoAnswer(data)) continue;
        noteLength(data.videoDetails);
        for (const name of Object.keys(data)) if (isAdField(name)) delete data[name];
      }
      // Shorts: a list of videos in which YouTube marks the ads itself.
      for (const list of [part, part?.reelWatchSequenceResponse]) {
        if (Array.isArray(list?.entries) && list.entries.some(isShortAd)) list.entries = list.entries.filter((entry) => !isShortAd(entry));
      }
    }
    return answer;
  }
  const removeAdsSafely = (answer) => { try { return removeAds(answer); } catch { return answer; } };

  // The first video's data is written in the page itself, as a global variable.
  let firstAnswer;
  Object.defineProperty(window, 'ytInitialPlayerResponse', {
    configurable: true,
    get: () => firstAnswer,
    set: (value) => { firstAnswer = removeAdsSafely(value); },
  });

  // Everything after that is fetched as JSON text.
  JSON.parse = new Proxy(JSON.parse, { apply: (parse, self, args) => removeAdsSafely(Reflect.apply(parse, self, args)) });
  Response.prototype.json = new Proxy(Response.prototype.json, {
    apply: (json, self, args) => Reflect.apply(json, self, args).then(removeAdsSafely),
  });

  // ---- 2. Requests ----

  // The request has a small message called "params", in protobuf format: numbered fields, here all yes/no. Fields in this list are
  // set to yes. The list is empty, so requests are left alone, until we have found by our own testing which fields work.
  const AD_FREE_FIELDS = [];

  const PLAYER_REQUEST = /\/youtubei\/v1\/(player|get_watch)(\?|$)/;

  function yesFields(numbers) {
    const bytes = [];
    for (const number of numbers) {
      for (let tag = number * 8; ; tag = Math.floor(tag / 128)) { // seven bits per byte, the eighth says "more follows"
        if (tag < 128) { bytes.push(tag); break; }
        bytes.push((tag % 128) + 128);
      }
      bytes.push(1);
    }
    return String.fromCharCode(...bytes);
  }

  // Adds the fields to params that may already be there. A field that comes later in a protobuf message wins.
  function addFields(params, numbers) {
    const text = decodeURIComponent(params ?? '');
    const bytes = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const extra = yesFields(numbers);
    if (bytes.endsWith(extra)) return params;
    return btoa(bytes + extra).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // Returns the new request text, or null when the request has to stay as it is.
  function editRequest(text) {
    const body = JSON.parse(text);
    if (body?.context?.client?.clientName !== 'WEB') return null; // only the normal website, not Music, TV or embedded players
    const request = body.playerRequest ?? body; // get_watch wraps the player's request
    const page = request.playbackContext?.contentPlaybackContext?.currentUrl;
    if (typeof page !== 'string' || page.startsWith('/shorts')) return null; // Shorts do not start when their params change
    const params = addFields(request.params, AD_FREE_FIELDS);
    if (params === request.params) return null;
    request.params = params;
    return JSON.stringify(body);
  }

  // The request body is usually compressed with gzip.
  const through = (bytes, stream) => new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();
  async function editBody(request) {
    const bytes = new Uint8Array(await request.clone().arrayBuffer());
    const zipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const text = new TextDecoder().decode(zipped ? await through(bytes, new DecompressionStream('gzip')) : bytes);
    const edited = editRequest(text);
    if (edited === null) return request;
    return new Request(request, { body: zipped ? await through(edited, new CompressionStream('gzip')) : edited });
  }

  if (AD_FREE_FIELDS.length) {
    window.fetch = new Proxy(window.fetch, {
      apply(fetch, self, args) {
        const url = args[0] instanceof Request ? args[0].url : String(args[0]);
        if (!PLAYER_REQUEST.test(url)) return Reflect.apply(fetch, self, args);
        const original = new Request(...args);
        return editBody(original).catch(() => original).then((request) => Reflect.apply(fetch, self, [request]));
      },
    });
  }

  // ---- 3. Player ----

  const SKIP_BUTTON = '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern';
  let soundBefore = null; // whether the video was muted before the ad

  // An ad is normally a video of its own. When YouTube has put it inside the video stream, jumping to the end would skip the video
  // that you came for. That shows in the length: what is playing is then at least as long as the video of this page.
  function isInsideVideo(video) {
    const id = new URLSearchParams(location.search).get('v') ?? /^\/(?:embed|live|shorts)\/([\w-]+)/.exec(location.pathname)?.[1];
    return video.duration >= (videoLengths.get(id) ?? Infinity) - 1;
  }

  function watchPlayer() {
    const video = document.querySelector('#movie_player video');
    if (!video) return;
    if (document.querySelector('#movie_player.ad-showing')) {
      soundBefore ??= video.muted;
      video.muted = true;
      if (Number.isFinite(video.duration) && !isInsideVideo(video)) video.currentTime = video.duration;
      document.querySelector(SKIP_BUTTON)?.click();
    } else if (soundBefore !== null) {
      video.muted = soundBefore;
      soundBefore = null;
    }
    // The "ad blockers are not allowed" window pauses the video. lists/own.txt hides the window until it is taken away here, box
    // and all: only its content would leave an empty box.
    const warning = document.querySelector('ytd-enforcement-message-view-model');
    if (warning) {
      (warning.closest('tp-yt-paper-dialog') ?? warning).remove();
      if (video.paused) video.play().catch(() => {});
    }
  }
  setInterval(watchPlayer, 250);
})();
