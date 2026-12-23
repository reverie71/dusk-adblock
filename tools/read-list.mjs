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
