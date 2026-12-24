# Dusk Adblock

An ad and tracker blocker for Chrome. It has no account, no server and no dependencies. The code is about 3,000 lines, written for this project. What to block comes from public filter lists, see [Credits](#credits-and-license).

This is an early version (0.1.0). It is not in the Chrome Web Store.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="pictures/menu-dark.png">
  <img src="pictures/menu-light.png" width="282" alt="The menu of the extension. One switch for the site you are on, and four for every site: ads and trackers, cookie banners and pop-ups, tracking links, YouTube ads.">
</picture>

## What it does

- **Ads and trackers.** Requests on the lists are stopped before they leave the browser, and the empty boxes that are left behind are hidden. Some sites stop working when an ad script is missing or notice that it is. They get a harmless stand-in for the script, or a small fix to the page.
- **YouTube ads.** It asks YouTube for the video without ads, takes ad data out of the answers, and mutes and skips an ad that still starts. Ads between search results and suggested videos are taken out too.
- **Cookie banners.** It clicks "reject" when there is such a button. When there is only "accept" and "settings", it opens the settings, switches off everything optional and saves that. A notice without any choice is put away without an answer. Other pop-ups inside pages, such as "get our app", are hidden.
- **Tracking links.** Parameters such as `utm_source` and `fbclid` are removed from page addresses. Links that go through a tracking page first, such as `l.facebook.com`, go straight to the real address. Sites are told not to sell or share your data, with the Global Privacy Control and Do Not Track headers. Pings and error reports that a page sends to another site are stopped.
- **Scam sites.** Before a site on the list of scam sites opens, you get a warning. You can still go on.

The number on the toolbar button is how many requests were blocked on the page. Click the button to switch blocking off for one site, or to switch one of the parts off everywhere.

## What you should know

- **Sometimes a cookie banner is accepted.** Our own script never clicks "accept", but the filter lists do on some sites, mostly where the only other choice is to pay. The trackers behind it are blocked either way.
- **YouTube changes often**, so this part can stop working from one day to the next. In December 2026 it was tested on the real site, signed in and signed out. Normal videos, a link with a start time, jumping ahead and back, a playlist, a live video and Shorts played without an ad.
- Some filters are left out, mostly because Chrome's rules cannot express them. `npm run build` prints how many and why. Filters for pop-up windows, and for single scam pages on a site that is fine otherwise, are among them.
- Some of the pages that links go through first, such as Facebook's, can warn you about a harmful site. Going straight to the real address skips that warning.
- On a site where you switched blocking off, ads in a YouTube video inside that page are still skipped. The "YouTube ads" switch turns that off.
- The lists only change when you update them, see below.
- When a site does not work, switch blocking off for that site first. Two blockers at once get in each other's way, so switch off others.

## Install

You need Chrome 123 or newer, on Mac, Windows or Linux.

1. Click the green **Code** button at the top of this page, then **Download ZIP**, and unpack the file.
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.

## Permissions

| Permission | Why |
| --- | --- |
| Read and change data on all websites | Hide boxes, fix pages, answer cookie banners and clean links on any site |
| `declarativeNetRequest` | Give Chrome the blocking rules. Chrome applies them itself |
| `scripting` | Add the styles and scripts that do the work inside pages |
| `webNavigation` | Know when a page starts to load and on which site, to pick what it needs. This is not stored |
| `webRequest` | Count what was blocked, for the number on the button, and notice that a scam site was stopped. It only looks, and stores nothing |
| `storage` | Remember your settings |

## Privacy

Nothing leaves your browser. The extension makes no requests of its own, collects nothing and has no server. Your settings are kept on your computer.

## Change it

You need Node 22 or newer. There is nothing to install.

| Command | What it does |
| --- | --- |
| `npm run build` | Turns the files in `lists` into the files in `extension/rules`, `hide`, `fixes`, `links` and `scam` |
| `npm run update-lists` | Downloads fresh copies of the lists |
| `npm run check-regexes` | Asks Chrome which regular expressions are too big for it, leaves those out, and builds. Run it after an update |
| `npm test` | Tests everything in the installed Chrome, without a window and with an empty profile. Websites are played by a small server on your computer. Needs `openssl`. If Chrome is somewhere unusual, put its path in `CHROME` |

After a change, click the reload button on the extension's card in `chrome://extensions`.

Where to find things:

- `lists/own.txt`, `stand-ins.txt`, `link-params.txt`, `link-params-keep.txt`, `link-wrappers.txt` and `no-cookies.txt` are our own short lists. Start here to add something.
- `tools` holds the build. `tools/page-fixes.js` has the fixes that run inside pages. The build puts it in `extension/fixes`, together with the sites that need them.
- `extension/background.js` and `extension/lib` apply the settings.
- `extension/youtube`, `extension/cookies` and `extension/hide/advanced.js` run inside pages.
- `extension/stand-ins` has the harmless stand-ins for ad and tracker scripts, also our own code.
- `key` in `extension/manifest.json` gives every copy the same ID. Without it, Chrome makes the ID from the path of your folder, and websites could recognize you by it.

## Credits and license

The blocking is only as good as its lists, and other people make those:

| Lists | Made by | License |
| --- | --- | --- |
| EasyList, EasyPrivacy | [The EasyList authors](https://easylist.to/) | [GPL 3 or later, or CC BY-SA 3.0 or later](https://easylist.to/pages/licence.html) |
| EasyList Cookie List | [The EasyList authors](https://easylist.to/) | [CC BY 3.0](http://creativecommons.org/licenses/by/3.0/) |
| uBlock filters: main list, Unbreak, Quick fixes, Badware risks, Privacy, Cookie Notices, Other Annoyances | [The uBlock Origin contributors](https://github.com/uBlockOrigin/uAssets) | [GPL 3](https://github.com/uBlockOrigin/uAssets/blob/master/LICENSE) |
| URL Tracking filter | [AdGuard](https://github.com/AdguardTeam/AdGuardFilters) | [GPL 3](https://github.com/AdguardTeam/AdguardFilters/blob/master/LICENSE) |

Addresses and dates are in `lists/sources.json`. This project is not connected to any of them. It understands the filter syntax that they use, but has none of their code.

Our own code is under the GNU General Public License, version 3 or later, see [LICENSE](LICENSE). The lists, and the files that are built from them, keep the licenses in the table.
