// Splits a selector that Chrome does not know into steps for extension/hide/advanced.js:
//   'div.post:has-text(Sponsored):upward(2) > a'  becomes  find div.post, text Sponsored, up 2, child a

// What lists write -> what advanced.js calls it, and how to read the part between the brackets.
const plain = (text) => [unquote(text)];
const OPERATORS = {
  'has-text': ['text', plain], contains: ['text', plain], '-abp-contains': ['text', plain],
  'min-text-length': ['longer', (text) => [Number(text)]],
  upward: ['up', (text) => [/^\d+$/.test(text) ? Number(text) : unquote(text)]],
  xpath: ['xpath', plain],
  others: ['others', () => []],
  shadow: ['shadow', plain],
  'matches-path': ['path', plain],
  'matches-media': ['screen', plain],
  'matches-attr': ['attribute', (text) => text.match(/^(\/.+?\/\w*|"[^"]*"|[^="]+)(?:=(.+))?$/s).slice(1).filter((part) => part !== undefined).map(unquote)],
  'matches-css': ['looks', styleTest], 'matches-css-before': ['looks', (text) => [...styleTest(text), '::before']], 'matches-css-after': ['looks', (text) => [...styleTest(text), '::after']],
  has: ['has', nested], '-abp-has': ['has', nested], if: ['has', nested], not: ['not', nested], 'if-not': ['not', nested],
  'watch-attr': [null], // advanced.js always watches
};
const ACTIONS = { remove: 'remove', 'remove-attr': 'removeAttribute', 'remove-class': 'removeClass', style: 'style' };
const NATIVE = new Set(['has', 'not']); // these need steps only when there is one of the others inside

const NAME = /:([a-z-]+)\(/g;

export function needsSteps(selector) {
  return [...selector.matchAll(NAME)].some(([, name]) => (OPERATORS[name] && !NATIVE.has(name)) || (ACTIONS[name] && name !== 'style')) || /:style\(.*\)./.test(selector);
}

function unquote(text) {
  return text.trim().replace(/^(["'])(.*)\1$/s, '$2');
}
function styleTest(text) {
  const colon = text.indexOf(':');
  return [text.slice(0, colon).trim(), text.slice(colon + 1).trim()];
}
function nested(text) {
  const found = toSteps(text.trim(), true);
  if (!found || found.action) throw new Error('not a filter');
  return [found.steps];
}

// Where the bracket at `open` closes. Skips what is in quotes, in [...] or in a regular expression.
function closing(text, open, mayBeRegex = true) {
  let depth = 0;
  let quote = '';
  const path = /^\/[\w/-]*\)/.exec(text.slice(open + 1)); // '/marketplace' is a plain path, not the start of a regular expression
  if (path) return open + path[0].length;
  const isRegex = mayBeRegex && text[open + 1] === '/';
  if (isRegex) {
    const end = /\/[a-z]*\)/g;
    for (end.lastIndex = open + 2; ;) {
      const match = end.exec(text);
      if (!match) return -1;
      if (text[match.index - 1] !== '\\') return match.index + match[0].length - 1;
    }
  }
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

// Cuts 'a.b > c ~ d' at the signs between elements: [['', 'a.b'], ['>', 'c'], ['~', 'd']]. A comma only works at the start of a
// filter: in '#link, #timer:others()' the steps go on from both.
function cut(css, atStart = false) {
  const pieces = [];
  let sign = '';
  let piece = '';
  let depth = 0;
  let quote = '';
  const add = () => { if (piece.trim()) pieces.push([sign.trim(), piece.trim()]); piece = ''; sign = ''; };
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c;
    else if ('(['.includes(c)) depth++; else if (')]'.includes(c)) depth--;
    if (!depth && !quote && c === ',' && !atStart) throw new Error('two selectors');
    if (!depth && !quote && /[\s>+~]/.test(c)) {
      if (piece) add();
      sign += c;
    } else piece += c;
  }
  add();
  return pieces;
}
const SIGNS = { '>': 'child', '+': 'next', '~': 'after' };

// Plain CSS that comes after a step, such as ' > a.link' or ':not(.x)'.
function following(css) {
  const glued = !/^[\s>+~]/.test(css);
  return cut(css).map(([sign, selector], i) => [i === 0 && glued ? 'is' : SIGNS[sign] ?? 'find', selector]);
}

// Returns { steps, action, value }, or null when there is something in it that we do not have. `inside` is for the part between the
// brackets of :has() and :not(), which starts at an element and not at the page.
export function toSteps(selector, inside = false) {
  try { return readSteps(selector, inside); } catch { return null; }
}
function readSteps(selector, inside) {
  const steps = [];
  const addCss = (css) => {
    if (!css.trim()) return;
    if (steps.length || inside) steps.push(...following(inside && !steps.length && !/^[>+~]/.test(css) ? ` ${css}` : css));
    else if (cut(css, true)) steps.push(['find', css.trim()]);
  };
  let css = '';
  let i = 0;
  while (i < selector.length) {
    const [all, name] = /^:([a-z-]+)\(/.exec(selector.slice(i)) ?? [];
    if (!name) { css += selector[i++]; continue; }
    const open = i + all.length - 1;
    const end = closing(selector, open, name !== 'xpath'); // an XPath may start with a slash too
    if (end < 0) return null;
    const text = selector.slice(open + 1, end);
    if (ACTIONS[name]) {
      if (end !== selector.length - 1) return null;
      addCss(css);
      return steps.length ? { steps, action: ACTIONS[name], ...(text && { value: unquote(text) }) } : null;
    }
    if (!OPERATORS[name] || (NATIVE.has(name) && !needsSteps(text))) { css += selector.slice(i, end + 1); i = end + 1; continue; }
    // ':has-text(x)' on its own means any element, a path or screen test on its own only needs the page. An XPath on its own searches
    // the page by itself: doing that again for every element takes many seconds.
    addCss(css || (steps.length || inside || name === 'xpath' ? '' : /^matches-(path|media)$/.test(name) ? 'html' : '*'));
    css = '';
    const [step, read] = OPERATORS[name];
    if (step) steps.push([step, ...read(text)]);
    i = end + 1;
  }
  addCss(css);
  return { steps };
}
