# Dusk Adblock

A small ad and tracker blocker for Chrome. It has no account, no server and no dependencies. The extension is about 600 lines of code, plus the block lists.

This is an early version (0.1.0). It is not in the Chrome Web Store.

## What it blocks

- **Ads and trackers.** Requests on the EasyList and EasyPrivacy lists are stopped before they leave the browser. The empty boxes that are left behind are hidden.
- **Cookie banners.** It clicks the "reject" button, or the one for only the necessary cookies. It never clicks "accept all". A banner without a reject button stays, and you answer it yourself.
- **Tracking links.** Parameters such as `utm_source` and `fbclid` are removed from page addresses. Links that go through a tracking page first, such as `l.facebook.com`, go straight to the real address. Sites are told not to sell or share your data, with the Global Privacy Control and Do Not Track headers. Pings and error reports that a page sends to another site are stopped.
- **YouTube ads.** Ad data is removed from what the player receives, and an ad that still starts is muted and skipped.

Some pages stop working when an ad or analytics script is missing. For eight common scripts the page gets a stand-in that does nothing.

## What it does not do

- **YouTube is not finished.** YouTube can put an ad inside the video stream. Those ads are not removed, and you may have to wait until they are over. The YouTube part is tested on a made-up page only, not on the real site.
- It does not get past pages that refuse to open for people with an ad blocker. Switch it off for that site.
- It does not close pop-up windows, and it does not warn about scam sites.
- It leaves out filters that Chrome's rules cannot express, and filters that are only for pop-up windows or whole pages. `npm run build` prints how many and why.
- Some of the pages that links go through first, such as Facebook's, can warn you about a harmful site. Going straight to the real address skips that warning.
- On a site where you switched blocking off, ads in a YouTube video inside that page are still skipped. The "YouTube ads" switch turns that off.
- The lists only change when you update them, see below.

## Install

You need Chrome 123 or newer.

1. Download this repository and unpack it.
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.

Switch off other ad blockers, because two at once can get in each other's way.

Click the toolbar button to switch blocking off for one site, or to switch one of the four parts off everywhere.

## Permissions

| Permission | Why |
| --- | --- |
| Read and change data on all websites | Hide ad boxes, answer cookie banners and clean links on any site |
| `declarativeNetRequest` | Give Chrome the blocking rules. Chrome applies them itself |
| `scripting` | Add the stylesheet that hides ad boxes, and the YouTube and cookie banner scripts |
| `webNavigation` | Know when a page starts to load and on which site, to pick the boxes to hide. This is not stored |
| `storage` | Remember your settings |

## Privacy

Nothing leaves your browser. The extension makes no requests of its own, collects nothing and has no server. Your settings are kept on your computer.

## Change it

You need Node 22 or newer. There is nothing to install.

| Command | What it does |
| --- | --- |
| `npm run build` | Turns the files in `lists` into the files in `extension/rules`, `extension/hide` and `extension/links` |
| `npm run update-lists` | Downloads fresh copies of EasyList and EasyPrivacy. Run the build after it |
| `npm test` | Tests everything in the installed Chrome, without a window and with an empty profile. Websites are played by a small server on your computer. Needs `openssl`. If Chrome is somewhere unusual, put its path in `CHROME` |

After a change, click the reload button on the extension's card in `chrome://extensions`.

Where to find things:

- `lists/own.txt`, `stand-ins.txt`, `link-params.txt` and `link-wrappers.txt` are our own short lists. Start here to add something.
- `tools` holds the build and the list update.
- `extension/background.js` and `extension/lib` apply the settings.
- `extension/youtube` and `extension/cookies` are the two scripts that run inside pages.

## Credits and license

The blocking is only as good as its lists. Both are made by [the EasyList authors](https://easylist.to/):

- EasyList, version 202610201610
- EasyPrivacy, version 202610201610

They are licensed under the GPL, version 3 or later, or Creative Commons BY-SA 3.0 or later, [as you choose](https://easylist.to/pages/licence.html). Addresses and dates are in `lists/sources.json`.

All other code was written for this project. The whole project is under the GNU General Public License, version 3 or later, see [LICENSE](LICENSE).
