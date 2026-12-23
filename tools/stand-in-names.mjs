// Which of our stand-in files (extension/stand-ins) goes with the names that lists use after $redirect=.
const FILES = {
  'empty.js': ['script', 'noopjs noop.js none'],
  'empty.txt': [['xmlhttprequest', 'other'], 'nooptext noop.txt empty'],
  'empty.json': ['xmlhttprequest', 'noopjson noop.json'],
  'empty.css': ['stylesheet', 'noopcss noop.css'],
  'empty.html': ['sub_frame', 'noopframe noop.html click2load.html'],
  'empty-vast.xml': [['xmlhttprequest', 'media'], 'noopvast-2.0 noopvast-3.0 noopvast-4.0 noop-vast2.xml noop-vast3.xml noop-vast4.xml'],
  'empty-vmap.xml': [['xmlhttprequest', 'media'], 'noopvmap-1.0 noop-vmap1.0.xml noop-vmap1.xml'],
  'blank-1x1.gif': ['image', '1x1.gif 1x1-transparent.gif'],
  'blank-2x2.png': ['image', '2x2.png 2x2-transparent.png'],
  'blank-3x2.png': ['image', '3x2.png 3x2-transparent.png'],
  'blank-32x32.png': ['image', '32x32.png 32x32-transparent.png'],
  'silence.mp3': ['media', 'noopmp3-0.1s noop-0.1s.mp3 noop-0.5s.mp3'],
  'blank.mp4': ['media', 'noopmp4-1s noop-1s.mp4'],
  'ad-status.js': ['script', 'doubleclick_instream_ad_status.js doubleclick.net/instream/ad_status.js'],
  'ad-tags.js': ['script', 'googletagservices_gpt.js googletagservices.com/gpt.js googletagservices-gpt googlesyndication_adsbygoogle.js googlesyndication.com/adsbygoogle.js googlesyndication-adsbygoogle amazon_apstag.js amazon-apstag.js amazon-apstag amazon_ads.js amazon-adsystem.com/aax2/amzn_ads.js'],
  'analytics.js': ['script', 'google-analytics_analytics.js google-analytics.com/analytics.js google-analytics googletagmanager_gtm.js googletagmanager.com/gtm.js googletagmanager-gtm'],
  'fingerprint.js': ['script', 'fingerprint2.js fingerprint3.js'],
  'no-blocker.js': ['script', 'nofab.js fuckadblock.js-3.2.0 nobab2.js'],
  'pop-ads.js': ['script', 'popads.js popads.net.js popads-dummy.js'],
  'prebid.js': ['script', 'prebid-ads.js prebid-ads nitropay_ads.js adthrive_abd.js freestar_pubfig.js hd-main.js'],
  'trackers.js': ['script', 'google-analytics_ga.js google-analytics.com/ga.js google-analytics-ga google-analytics_cx_api.js google-analytics.com/cx/api.js google-analytics_inpage_linkid.js google-analytics.com/inpage_linkid.js chartbeat.js scorecardresearch_beacon.js scorecardresearch.com/beacon.js outbrain-widget.js widgets.outbrain.com/outbrain.js piano-analytics.js sensors-analytics.js'],
  'video-ads.js': ['script', 'google-ima.js google-ima3 google-ima'],
};

export const STAND_IN_NAMES = Object.fromEntries(Object.entries(FILES).flatMap(([file, [types, names]]) => names.split(' ').map((name) => [name, { file, types: [types].flat() }])));
