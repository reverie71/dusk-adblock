// Reads a filter list: takes in the files that it includes, and leaves out the parts that are meant for other blockers.
//
//   !#if env_firefox     what follows is only for some blockers, up to !#else or !#endif
//   !#include more.txt   the lines of another file belong here
import fs from 'node:fs';
import path from 'node:path';

// What a list may assume about us: Chrome, with rules that Chrome applies itself, and the filter syntax that uBlock Origin uses.
const TRUE = new Set(['env_chromium', 'env_mv3', 'ext_ublock', 'cap_user_stylesheet']);

// Works out 'env_mv3 && !(env_firefox || adguard)'.
export function holds(condition) {
  let text = condition.replace(/\w+/g, (word) => (TRUE.has(word) ? '1' : '0')).replace(/\s+/g, '');
  for (let before; before !== text;) {
    before = text;
    text = text.replace(/\(([01])\)/g, '$1').replace(/!([01])/g, (_, bit) => (bit === '1' ? '0' : '1'));
    if (/[01]&&[01]/.test(text)) text = text.replace(/([01])&&([01])/, (_, a, b) => (a === '1' && b === '1' ? '1' : '0'));
    else text = text.replace(/([01])\|\|([01])(?!&&)/, (_, a, b) => (a === '1' || b === '1' ? '1' : '0'));
  }
  return text === '1';
}

// YouTube changes too fast for lists. Its own script (extension/youtube) and lists/own.txt take care of it, and two that work on the
// same page get in each other's way. This takes YouTube out of a line, and returns null when the line was for YouTube only.
// A line for other sites may name YouTube, for example to block a video there that is an ad.
const YOUTUBE = '(?:[\\w-]+\\.)*(?:(?:youtube|youtube-nocookie|youtubekids|googlevideo|ytimg)\\.com|youtu\\.be)';
const YOUTUBE_NAME = new RegExp(`^${YOUTUBE}$`, 'i');
const YOUTUBE_ADDRESS = new RegExp(`^(?:@@)?(?:\\|\\|?|://|\\.)?(?:https?://)?${YOUTUBE}(?![\\w.-])`, 'i');

export function withoutYouTube(line) {
  // Hiding filters and page fixes start with the sites that they are for. Other filters can have them in an option.
  const [, before, sites, after] = /^()([^#\s]+)(#@?[?$^%]*#.*)$/.exec(line) ?? /^(.*[$,](?:domain|from)=)([^,]+)(.*)$/.exec(line) ?? [];
  const mark = after?.startsWith('#') ? ',' : '|';
  const all = sites?.split(mark) ?? [];
  const others = all.filter((name) => !YOUTUBE_NAME.test(name));
  const isFor = (names) => names.some((name) => !name.startsWith('~')); // "~a.com" is everywhere but there
  if (isFor(others)) return `${before}${others.join(mark)}${after}`;
  return isFor(all) || YOUTUBE_ADDRESS.test(line) ? null : line;
}

// Some page fixes can put new text or code into a page. As in uBlock Origin, only its own lists may use those.
export const mayUse = (file, line) => file.startsWith('ublock-') || !/\+js\(\s*["'`]?(trusted-|rpnt|replace-node-text)/.test(line);

export function readList(file, seen = new Set()) {
  seen.add(path.resolve(file));
  const lines = [];
  const inside = []; // one true or false per !#if that we are in
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    const [, word, rest] = /^!#(if|else|endif|include)\b\s*(.*)$/.exec(line) ?? [];
    if (word === 'if') inside.push(holds(rest));
    else if (word === 'else') inside.push(!inside.pop());
    else if (word === 'endif') inside.pop();
    else if (inside.includes(false)) continue;
    else if (word === 'include') {
      const included = path.resolve(path.dirname(file), rest);
      if (!seen.has(included) && fs.existsSync(included)) lines.push(...readList(included, seen));
    } else lines.push(line);
  }
  return lines;
}
