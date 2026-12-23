// Stand-in for Google's video ad script (IMA). Video players ask it for ads and wait. This one answers "the ad is over" right away,
// so the player goes on with the video.
(() => {
  if (window.google?.ima?.VERSION) return; // a page can load this file more than once

  const nothing = () => {};
  // An object where every function that we did not write down does nothing.
  const quiet = (object) => new Proxy(object, {
    get(target, name) {
      if (name in target || typeof name === 'symbol' || name === 'then') return target[name];
      return /^(is|has|get|should)[A-Z]/.test(name) ? () => null : nothing;
    },
  });
  const names = (list) => Object.fromEntries(list.split(' ').map((name) => [name, name.toLowerCase().replace(/_(\w)/g, (_, letter) => letter.toUpperCase())]));

  class Speaker {
    #listeners = new Map();

    addEventListener(types, listener, options, self) {
      for (const type of [types].flat()) {
        if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
        this.#listeners.get(type).add((event) => listener.call(self ?? this, event));
      }
    }

    removeEventListener(type) { this.#listeners.delete(type); }

    say(type, more = {}) {
      const event = quiet({ type, getAd: () => ad, getAdData: () => ({}), ...more });
      for (const listener of this.#listeners.get(type) ?? []) { try { listener(event); } catch (error) { console.warn(error); } }
    }
  }

  const ad = quiet({
    getAdId: () => '', getTitle: () => '', getDescription: () => '', getAdSystem: () => '', getContentType: () => '', getCreativeId: () => '', getMediaUrl: () => '',
    getDuration: () => 0, getMinSuggestedDuration: () => 0, getSkipTimeOffset: () => 0, getVastMediaBitrate: () => 0, getHeight: () => 0, getWidth: () => 0,
    getCompanionAds: () => [], getWrapperAdIds: () => [], getWrapperAdSystems: () => [], getWrapperCreativeIds: () => [], getUniversalAdIds: () => [], getTraffickingParameters: () => ({}),
    getAdPodInfo: () => ({ getAdPosition: () => 1, getTotalAds: () => 1, getPodIndex: () => 0, getTimeOffset: () => 0, getMaxDuration: () => 0, getIsBumper: () => false }),
    isLinear: () => true, isSkippable: () => true, isUiDisabled: () => false,
  });

  const AdEvent = names('AD_BREAK_READY AD_BUFFERING AD_CAN_PLAY AD_METADATA AD_PROGRESS ALL_ADS_COMPLETED CLICK COMPLETE CONTENT_PAUSE_REQUESTED CONTENT_RESUME_REQUESTED DURATION_CHANGE EXPANDED_CHANGED FIRST_QUARTILE IMPRESSION INTERACTION LINEAR_CHANGED LOADED LOG MIDPOINT PAUSED RESUMED SKIPPABLE_STATE_CHANGED SKIPPED STARTED THIRD_QUARTILE USER_CLOSE VIDEO_CLICKED VIDEO_ICON_CLICKED VIEWABLE_IMPRESSION VOLUME_CHANGED VOLUME_MUTED');

  class AdsManager extends Speaker {
    #volume = 1;
    #started = false;
    init() { this.say(AdEvent.LOADED); }
    start() {
      if (this.#started) return;
      this.#started = true;
      const order = ['CONTENT_PAUSE_REQUESTED', 'IMPRESSION', 'STARTED', 'FIRST_QUARTILE', 'MIDPOINT', 'THIRD_QUARTILE', 'COMPLETE', 'CONTENT_RESUME_REQUESTED', 'ALL_ADS_COMPLETED'];
      setTimeout(() => { for (const name of order) this.say(AdEvent[name]); }, 1);
    }
    getVolume() { return this.#volume; }
    setVolume(volume) { this.#volume = volume; }
    getRemainingTime() { return 0; }
    getCuePoints() { return []; }
    getAdSkippableState() { return false; }
    isCustomPlaybackUsed() { return false; }
    isCustomClickTrackingUsed() { return false; }
  }
  for (const name of ['collapse', 'configureAdsManager', 'destroy', 'discardAdBreak', 'expand', 'focus', 'pause', 'resize', 'resume', 'skip', 'stop', 'updateAdsRenderingSettings', 'clicked']) AdsManager.prototype[name] = nothing;

  class AdsLoader extends Speaker {
    #settings = new ImaSdkSettings();
    requestAds(request, context) {
      setTimeout(() => {
        const manager = new AdsManager();
        this.say('adsManagerLoaded', { getAdsManager: () => manager, getUserRequestContext: () => context ?? {} });
      }, 1);
    }
    getSettings() { return this.#settings; }
    getVersion() { return ima.VERSION; }
    contentComplete() {}
    destroy() {}
  }
  class ImaSdkSettings {
    constructor() { return quiet(this); }
    getLocale() { return ''; }
    getNumRedirects() { return 0; }
    getPlayerType() { return ''; }
    getPlayerVersion() { return ''; }
    getPpid() { return ''; }
    getVpaidMode() { return 0; }
    getCompanionBackfill() { return 'always'; }
    isCookiesEnabled() { return true; }
  }
  class AdDisplayContainer { initialize() {} destroy() {} }
  class AdsRequest { setAdWillAutoPlay() {} setAdWillPlayMuted() {} setContinuousPlayback() {} }
  class AdsRenderingSettings {}
  class CompanionAdSelectionSettings {}
  class AdError extends Error { getErrorCode() { return 0; } getInnerError() { return null; } getMessage() { return ''; } getType() { return ''; } getVastErrorCode() { return 0; } }
  class AdCuePoints { getCuePoints() { return []; } }

  const event = (types) => Object.assign(class {}, { Type: types });
  const ima = {
    VERSION: '3.0.0',
    AdDisplayContainer, AdError, AdsLoader, AdsManager, AdsRenderingSettings, AdsRequest, AdCuePoints, CompanionAdSelectionSettings, ImaSdkSettings,
    AdEvent: event(AdEvent),
    AdErrorEvent: event({ AD_ERROR: 'adError' }),
    AdsManagerLoadedEvent: event({ ADS_MANAGER_LOADED: 'adsManagerLoaded' }),
    CustomContentLoadedEvent: event({ CUSTOM_CONTENT_LOADED: 'deprecated-event' }),
    CompanionBackfillMode: { ALWAYS: 'always', ON_MASTER_AD: 'on_master_ad' },
    OmidAccessMode: { DOMAIN: 'domain', FULL: 'full', LIMITED: 'limited' },
    OmidVerificationVendor: { GOOGLE: 9, OTHER: 1 },
    UiElements: { AD_ATTRIBUTION: 'adAttribution', COUNTDOWN: 'countdown' },
    ViewMode: { FULLSCREEN: 'fullscreen', NORMAL: 'normal' },
    settings: new ImaSdkSettings(),
  };
  ImaSdkSettings.CompanionBackfillMode = ima.CompanionBackfillMode;
  ImaSdkSettings.VpaidMode = { DISABLED: 0, ENABLED: 1, INSECURE: 2 };
  Object.assign(AdError, {
    ErrorCode: { ADS_REQUEST_NETWORK_ERROR: 1012, FAILED_TO_REQUEST_ADS: 1005, UNKNOWN_ERROR: 900, VAST_EMPTY_RESPONSE: 1009, VIDEO_PLAY_ERROR: 400 },
    Type: { AD_LOAD: 'adLoadError', AD_PLAY: 'adPlayError' },
  });
  window.google = Object.assign(window.google ?? {}, { ima });
})();
