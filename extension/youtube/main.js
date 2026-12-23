// YouTube. Runs inside YouTube's own page, before its scripts.
//
// 1. Answers: YouTube's server tells the page which ads to show. Those parts are taken out before the page sees them.
// 2. Requests: the player's request can carry yes/no fields that ask for a video without ads.
// 3. Restart: an ad can be built into the first video of a page. Asking for the same video again gets it without.
// 4. Player: an ad that still starts is muted and skipped.
//
// The ad boxes on the page are hidden by the lists (lists/own.txt and EasyList), not here.
(() => {
  'use strict';

  // ---- 1. Answers ----

  const isAdField = (name) => name === 'playerAds' || /^ad[A-Z]/.test(name); // adPlacements, adSlots, adBreak...
  const isVideoAnswer = (data) => Boolean(data?.playabilityStatus || data?.streamingData || data?.videoDetails);

  // Ads in a list of videos: search results, the home page, next to a video, and Shorts, where YouTube marks the ads itself.
  const AD_ITEMS = ['adSlotRenderer', 'inFeedAdLayoutRenderer', 'displayAdRenderer', 'promotedVideoRenderer', 'promotedSparklesWebRenderer', 'bannerPromoRenderer'];
  const isAdItem = (item) => Boolean(item && typeof item === 'object' && (
    AD_ITEMS.some((name) => name in item || name in (item.richItemRenderer?.content ?? {}))
    || item.command?.reelWatchEndpoint?.adClientParams?.isAd));
  const isPageAnswer = (data) => Boolean(data?.responseContext || data?.entries);
  const DEEPEST = 40;

  function removeAdItems(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > DEEPEST) return;
    if (Array.isArray(node)) for (let i = node.length - 1; i >= 0; i--) if (isAdItem(node[i])) node.splice(i, 1);
    for (const value of Object.values(node)) removeAdItems(value, depth + 1);
  }

  const videoLengths = new Map(); // video id -> seconds, needed in part 4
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
      for (const data of [part, part?.watchNextResponse, part?.reelWatchSequenceResponse]) if (isPageAnswer(data)) removeAdItems(data);
    }
    return answer;
  }
  const removeAdsSafely = (answer) => { try { return removeAds(answer); } catch { return answer; } };

  // The data of the first page is written in the page itself, as global variables.
  const startsWithAd = (data) => Boolean(data?.playerAds
    || data?.adPlacements?.some?.((ad) => ad?.adPlacementRenderer?.config?.adPlacementConfig?.kind === 'AD_PLACEMENT_KIND_START'));
  for (const name of ['ytInitialPlayerResponse', 'ytInitialData']) {
    let answer;
    Object.defineProperty(window, name, {
      configurable: true,
      get: () => answer,
      set(value) {
        if (name === 'ytInitialPlayerResponse' && startsWithAd(value)) restartFirstVideo();
        answer = removeAdsSafely(value);
      },
    });
  }

  // Everything after that is fetched as JSON, and read in one of three ways.
  const { parse, stringify } = JSON;
  JSON.parse = new Proxy(parse, { apply: (original, self, args) => removeAdsSafely(Reflect.apply(original, self, args)) });
  Response.prototype.json = new Proxy(Response.prototype.json, {
    apply: (json, self, args) => Reflect.apply(json, self, args).then(removeAdsSafely),
  });
  const { get: readAnswer, ...rest } = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
  Object.defineProperty(XMLHttpRequest.prototype, 'response', {
    ...rest,
    get() { // always the same object, so cleaning it once more does no harm
      const answer = readAnswer.call(this);
      return this.responseType === 'json' ? removeAdsSafely(answer) : answer;
    },
  });

  // YouTube has a check that notices the missing ads and then holds the video up. It waits for a promise, with a function that
  // calls onAbnormalityDetected. That function gets replaced by one that does nothing.
  const textOf = Function.prototype.toString;
  Promise.prototype.then = new Proxy(Promise.prototype.then, {
    apply(then, self, args) {
      if (typeof args[0] === 'function' && textOf.call(args[0]).includes('onAbnormalityDetected')) args[0] = () => {};
      return Reflect.apply(then, self, args);
    },
  });

  // ---- 2. Requests ----

  // The request has a small message called "params", in protobuf format: numbered fields, here all yes/no. Fields in this list are
  // set to yes. We asked YouTube for a video once with each of the fields 1 to 32 (December 2026). With 15 the answer has no ads, and
  // is otherwise the same: every quality, every subtitle. The others still have ads, or no video.
  const AD_FREE_FIELDS = [15];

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
    const body = parse(text);
    if (body?.context?.client?.clientName !== 'WEB') return null; // only the normal website, not Music, TV or embedded players
    const request = body.playerRequest ?? body; // get_watch wraps the player's request
    const page = request.playbackContext?.contentPlaybackContext?.currentUrl ?? location.pathname; // a restart does not name its page
    if (page.startsWith('/shorts')) return null; // Shorts do not start when their params change
    const params = addFields(request.params, AD_FREE_FIELDS);
    if (params === request.params) return null;
    request.params = params;
    return stringify(body);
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

    const addresses = new WeakMap();
    XMLHttpRequest.prototype.open = new Proxy(XMLHttpRequest.prototype.open, {
      apply(open, self, args) { addresses.set(self, String(args[1])); return Reflect.apply(open, self, args); },
    });
    XMLHttpRequest.prototype.send = new Proxy(XMLHttpRequest.prototype.send, {
      apply(send, self, args) {
        if (typeof args[0] === 'string' && PLAYER_REQUEST.test(addresses.get(self))) {
          try { args[0] = editRequest(args[0]) ?? args[0]; } catch { /* not JSON: send it as it is */ }
        }
        return Reflect.apply(send, self, args);
      },
    });
  }

  // ---- 3. Restart ----

  // "90", "90s" or "1h2m3s" in the address.
  function startTime() {
    const [, text = '0'] = /[?&#](?:t|start)=([\dhms]+)/.exec(location.href) ?? [];
    const [, hours = 0, minutes = 0, seconds = 0] = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(text) ?? [];
    return hours * 3600 + minutes * 60 + Number(seconds);
  }

  // Loading a video through the player makes it forget its playlist.
  function putPlaylistBack(player) {
    const manager = document.querySelector('yt-playlist-manager');
    const list = manager?.getPlaylistData?.();
    if (!list || player.getPlaylistId?.()) return;
    manager.setPlaylistData?.(list);
    manager.setPlayerPlaybackControlData?.({ playlistPanelRenderer: list });
  }

  function restartFirstVideo() {
    const timer = setInterval(() => {
      const player = document.getElementById('movie_player');
      const id = player?.getVideoData?.()?.video_id;
      if (!id || !player.loadVideoById || document.hidden) return; // not there yet, or in a tab that you have not opened yet
      clearInterval(timer);
      const query = new URLSearchParams(location.search);
      if (location.pathname !== '/watch' || query.get('v') !== id) return;
      player.loadVideoById(id, startTime());
      if (query.has('list')) setTimeout(putPlaylistBack, 1500, player);
    }, 100);
  }

  // ---- 4. Player ----

  const SKIP_BUTTON = '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern';
  const AD_SPEED = 16; // the fastest Chrome can play
  let before = null; // sound and speed of the video before the ad

  // An ad is normally a video of its own. When YouTube has put it inside the video stream, jumping to the end would skip the video
  // that you came for. That shows in the length: what is playing is then at least as long as the video of this page.
  function isInsideVideo(video) {
    const id = new URLSearchParams(location.search).get('v') ?? /^\/(?:embed|live|shorts)\/([\w-]+)/.exec(location.pathname)?.[1];
    return video.duration >= (videoLengths.get(id) ?? Infinity) - 1;
  }

  function watchPlayer() {
    const video = document.querySelector('#movie_player video');
    if (!video) return;
    if (document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting')) {
      before ??= { muted: video.muted, playbackRate: video.playbackRate };
      video.muted = true;
      video.playbackRate = AD_SPEED;
      if (Number.isFinite(video.duration) && !isInsideVideo(video)) video.currentTime = video.duration;
      document.querySelector(SKIP_BUTTON)?.click();
    } else if (before) {
      Object.assign(video, before);
      before = null;
    }
    document.querySelector('.ytp-ad-overlay-close-button')?.click(); // a banner over the video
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
