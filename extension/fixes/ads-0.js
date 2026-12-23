// Page fixes: small changes to one site's own scripts, such as "pretend the ads loaded" or "remember that cookies were refused".
//
// The lists say which site needs which fix:   example.com##+js(set, adsBlocked, false)
// tools/convert-fixes.mjs puts those lines in tables, and tools/build.mjs writes each table together with this code to a file in
// extension/fixes. Chrome runs the file inside the page, before the page's own scripts. A page that no list mentions gets none.
// Every file has its own copy of this code, because Chrome runs a shared file only once per page, also when two tables need it.
((table) => { // { fixes: [[name, ...arguments]], sites: { host: [numbers of fixes] }, not: { host: [...] } }
  'use strict';

  // ---- Helpers ----

  const { apply, defineProperty, getOwnPropertyDescriptor } = Reflect;
  const { parse, stringify } = JSON; // the real ones, also when a fix changes what the page gets
  const later = window.setTimeout.bind(window);
  const functionText = Function.prototype.toString;
  const isObject = (value) => (typeof value === 'object' && value !== null) || typeof value === 'function';
  const textOf = (value) => { try { return typeof value === 'function' ? apply(functionText, value, []) : String(value); } catch { return ''; } };
  const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // '/ads?/i' is a regular expression, anything else is a piece of text.
  const isRegex = (text) => /^\/.+\/[dgimsuvy]*$/s.test(text);
  function toRegex(text, flags = '') {
    const [, source, own] = /^\/(.+)\/([dgimsuvy]*)$/s.exec(text) ?? [];
    return source === undefined ? new RegExp(escaped(text), flags) : new RegExp(source, [...new Set(own + flags)].join(''));
  }

  // Returns a test for a text. An empty one is always true. With '!' in front the answer is turned around.
  function matcher(text = '') {
    if (text === '' || text === '*') return () => true;
    if (text.startsWith('!')) { const test = matcher(text.slice(1)); return (value) => !test(value); }
    const regex = toRegex(text);
    return (value) => { regex.lastIndex = 0; return regex.test(value); };
  }

  // Fixes can end with pairs, such as: condition, some text, stack, some file
  function pairs(list) {
    const found = {};
    for (let i = 0; i + 1 < list.length; i += 2) found[list[i]] = list[i + 1];
    return found;
  }

  // Stops the script that is running now. The error that this causes is not reported to the page.
  const STOPPED = Math.random().toString(36).slice(2);
  function stop() { throw new ReferenceError(STOPPED); }
  const hideStop = (event) => {
    if (String(event.message ?? event.reason?.message).includes(STOPPED)) { event.preventDefault(); event.stopImmediatePropagation(); }
  };
  addEventListener('error', hideStop, true);
  addEventListener('unhandledrejection', hideStop, true);

  // The addresses in the call stack, one per line, without our own. 'inlineScript' stands for the page itself.
  const stackText = () => (new Error().stack ?? '').split('\n').slice(1).filter((line) => !line.includes('chrome-extension://')).join('\n')
    .replaceAll(location.href, 'inlineScript');

  // Follows a path such as 'site.ads.enabled' and calls use(owner, 'enabled'). Parts that do not exist yet are waited for.
  function onPath(path, use, owner = window) {
    const dot = path.indexOf('.');
    if (dot < 0) { use(owner, path); return; }
    const name = path.slice(0, dot);
    const rest = path.slice(dot + 1);
    const now = owner[name];
    if (isObject(now)) { onPath(rest, use, now); return; }
    replaceProperty(owner, name, (value) => value, (value) => { if (isObject(value)) onPath(rest, use, value); return value; });
  }

  // Puts functions in front of a property. read(value) gives what the page sees, write(value) what is stored. More than one fix can
  // do this to the same property.
  function replaceProperty(owner, name, read, write) {
    const before = getOwnPropertyDescriptor(owner, name);
    if (before && !before.configurable) return false;
    let value = before?.value ?? owner[name];
    return defineProperty(owner, name, {
      configurable: true,
      enumerable: before?.enumerable ?? true,
      get() { return read(before?.get ? apply(before.get, this, []) : value); },
      set(next) {
        const stored = write(next);
        if (before?.set) apply(before.set, this, [stored]); else value = stored;
      },
    });
  }

  // Puts a function in front of another one: handler(original, self, args). To the page it still looks like the original.
  function wrap(path, handler) {
    onPath(path, (owner, name) => {
      const original = owner[name];
      if (typeof original !== 'function') return;
      const descriptor = getOwnPropertyDescriptor(owner, name);
      if (descriptor && !descriptor.configurable && !descriptor.writable) return;
      const proxy = new Proxy(original, {
        apply: (target, self, args) => handler(target, self, args),
        get: (target, key) => (key === 'toString' ? target.toString.bind(target) : Reflect.get(target, key)),
      });
      try { owner[name] = proxy; } catch { /* read-only */ }
      if (owner[name] !== proxy) defineProperty(owner, name, { ...descriptor, value: proxy });
    });
  }

  // Calls look() now, whenever the page changes, and when it is ready. Stops when look() returns true, or some time after loading
  // when `stay` is not set.
  function whilePageChanges(look, { stay = false } = {}) {
    let done = false;
    let planned = false;
    const observer = new MutationObserver(() => {
      if (planned) return;
      planned = true;
      later(() => { planned = false; run(); }, 20);
    });
    const finish = () => { done = true; observer.disconnect(); };
    function run() {
      if (done) return;
      try { if (look() === true) finish(); } catch { finish(); }
    }
    observer.observe(document, { childList: true, subtree: true, attributes: stay });
    run();
    document.addEventListener('DOMContentLoaded', run, { once: true });
    addEventListener('load', () => { run(); if (!stay) later(finish, 10000); }, { once: true });
  }

  // ---- Values that a list can write down ----

  const nothing = () => {};
  const WORDS = {
    undefined: () => undefined, null: () => null, true: () => true, false: () => false, '': () => '', "''": () => '',
    noopFunc: () => function () {}, trueFunc: () => function () { return true; }, falseFunc: () => function () { return false; },
    throwFunc: () => function () { throw new Error(); }, noopCallbackFunc: () => function () { return function () {}; },
    noopPromiseResolve: () => function () { return Promise.resolve(new Response()); }, noopPromiseReject: () => function () { return Promise.reject(new Error()); },
    emptyObj: () => ({}), '{}': () => ({}), emptyArr: () => [], '[]': () => [], emptyStr: () => '',
  };
  function toValue(text) {
    if (Object.hasOwn(WORDS, text)) return WORDS[text]();
    if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
    if (text.startsWith('json:')) return parse(text.slice(5));
    if (/^\{\s*"value"\s*:/.test(text)) return parse(text).value;
    return text.replace(/^(["'])(.*)\1$/s, '$2');
  }

  const withDates = (text) => text.replaceAll('$now$', () => Date.now()).replaceAll('$currentDate$', () => Date()).replaceAll('$currentISODate$', () => new Date().toISOString());

  // ---- Requests ----

  // 'method:POST /ads/' means: the method is POST and the address matches /ads/.
  function requestTest(text = '') {
    const tests = text.split(/\s+/).filter(Boolean).map((part) => {
      const [, key, value] = /^([a-z]+):(?!\/\/)(.+)$/i.exec(part) ?? [null, 'url', part];
      return [key, matcher(value)];
    });
    return (request) => tests.every(([key, test]) => test(String(request[key] ?? '')));
  }

  const madeUpBody = (text = '') => {
    if (text === 'true') return Math.random().toString(36).slice(2);
    if (text === 'emptyObj') return '{}';
    if (text === 'emptyArr') return '[]';
    if (text === 'emptyStr' || text.startsWith('war:')) return '';
    if (!text.startsWith('length:')) return text;
    const [least, most = least] = text.slice(7).split('-').map(Number); // "length:20-30" is any text of 20 to 30 letters
    return 'x'.repeat(Math.min(500000, least + Math.floor(Math.random() * (most - least + 1))) || 0);
  };

  // Answers matching fetch() calls without sending them.
  function answerFetch(filter, body, type) {
    if (!filter) return;
    const test = requestTest(filter);
    wrap('fetch', (fetch, self, args) => {
      const [input, options = {}] = args;
      const request = input instanceof Request ? input : { url: String(input), method: 'GET', mode: 'cors' };
      const known = { url: request.url, method: options.method ?? request.method, mode: options.mode ?? request.mode, body: options.body ?? '' };
      if (!test(known)) return apply(fetch, self, args);
      const response = new Response(madeUpBody(body), { status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } });
      defineProperty(response, 'url', { value: request.url });
      const wanted = type?.startsWith('{') ? JSON.parse(type).type : type;
      if (wanted) defineProperty(response, 'type', { value: wanted });
      return Promise.resolve(response);
    });
  }

  // Everything that is known about an XMLHttpRequest that was opened.
  const opened = new WeakMap();
  let xhrIsWatched = false;
  function watchXhr() {
    if (xhrIsWatched) return;
    xhrIsWatched = true;
    wrap('XMLHttpRequest.prototype.open', (open, self, args) => {
      opened.set(self, { method: String(args[0]), url: new URL(String(args[1]), document.baseURI).href });
      return apply(open, self, args);
    });
  }

  // Answers matching XMLHttpRequests without sending them.
  function answerXhr(filter, body) {
    if (!filter) return;
    const test = requestTest(filter);
    watchXhr();
    wrap('XMLHttpRequest.prototype.send', (send, self, args) => {
      const known = opened.get(self);
      if (!known || !test({ ...known, body: args[0] ?? '' })) return apply(send, self, args);
      const text = madeUpBody(body);
      let response = text;
      if (self.responseType === 'json') { try { response = JSON.parse(text); } catch { response = {}; } }
      if (self.responseType === 'arraybuffer') response = new TextEncoder().encode(text).buffer;
      if (self.responseType === 'blob') response = new Blob([text]);
      if (self.responseType === 'document') response = new DOMParser().parseFromString(text, 'text/html');
      const answer = { readyState: 4, status: 200, statusText: 'OK', responseURL: known.url, response, responseText: text };
      for (const [name, value] of Object.entries(answer)) defineProperty(self, name, { configurable: true, value });
      later(() => { for (const type of ['readystatechange', 'load', 'loadend']) self.dispatchEvent(type === 'readystatechange' ? new Event(type) : new ProgressEvent(type)); });
      return undefined;
    });
  }

  // Changes the text of answers to matching requests: change(text) returns the new text.
  function changeFetchAnswer(filter, change) {
    const test = requestTest(filter);
    wrap('fetch', async (fetch, self, args) => {
      const response = await apply(fetch, self, args);
      const url = args[0] instanceof Request ? args[0].url : String(args[0]);
      if (!test({ url, method: args[1]?.method ?? args[0]?.method ?? 'GET' }) || !response.body || response.bodyUsed) return response;
      try {
        const before = await response.clone().text();
        const after = change(before);
        if (after === before) return response;
        const changed = new Response(after, { status: response.status, statusText: response.statusText, headers: response.headers });
        for (const name of ['url', 'type', 'ok', 'redirected']) defineProperty(changed, name, { value: response[name] });
        return changed;
      } catch { return response; }
    });
  }
  function changeXhrAnswer(filter, change) {
    const test = requestTest(filter);
    watchXhr();
    const done = new WeakMap(); // request -> [text before, text after]
    const changed = (xhr, before) => {
      if (done.get(xhr)?.[0] !== before) done.set(xhr, [before, change(before)]);
      return done.get(xhr)[1];
    };
    for (const name of ['responseText', 'response']) {
      const original = getOwnPropertyDescriptor(XMLHttpRequest.prototype, name);
      if (!original?.get) continue;
      defineProperty(XMLHttpRequest.prototype, name, {
        ...original,
        get() {
          const value = apply(original.get, this, []);
          if (this.readyState !== 4 || !opened.has(this) || !test(opened.get(this))) return value;
          try {
            if (typeof value === 'string') return changed(this, value);
            if (this.responseType === 'json' && value) return parse(changed(this, stringify(value)));
          } catch { /* the page gets what the server sent */ }
          return value;
        },
      });
    }
  }

  // ---- Data: removing fields, and small edits ----

  // Calls use(owner, key) for every place that a path leads to, and returns whether there is one. In 'data.[].ad', '[]' is every item
  // of a list and '*' every field. '[-]' and '{-}' mean: use the whole item or field, when the rest of the path exists in it.
  function places(data, path, use) {
    const wholeItem = /(^|\.)(\[-\]|\{-\})(\.|$)/.test(path);
    const walk = (owner, [name, ...rest]) => {
      if (!isObject(owner)) return false;
      const step = (key) => {
        if (rest.length) return walk(owner[key], rest);
        if (!wholeItem) use(owner, key);
        return true;
      };
      const keys = Object.keys(owner).reverse(); // from the end, because taking an item out moves the ones after it
      if (name === '[-]' || name === '{-}') return keys.filter((key) => walk(owner[key], rest)).map((key) => use(owner, key)).length > 0;
      if (name === '[]' || name === '{}' || name === '*') return keys.map(step).some(Boolean);
      return Object.hasOwn(owner, name) && step(name);
    };
    return walk(data, path.split('.'));
  }
  const removePlace = (owner, key) => { if (Array.isArray(owner)) owner.splice(Number(key), 1); else delete owner[key]; };

  function pruner(remove, needed, stack) {
    const paths = remove.split(/ +/).filter(Boolean);
    const needs = (needed ?? '').split(/ +/).filter(Boolean);
    const fromStack = matcher(stack);
    return (data) => {
      if (!isObject(data) || (stack && !fromStack(stackText()))) return data;
      if (!needs.every((path) => places(data, path, () => {}))) return data;
      for (const path of paths) places(data, path, removePlace);
      return data;
    };
  }

  // Edits written as '..ads[?.type=="video"].enabled=false': '.name' is a field, '..name' the same at any depth, '*' every field,
  // '[?...]' only where that is true. Without '=' at the end the place is removed, '+=' adds fields.
  function editor(text) {
    const end = endOfPath(text);
    const steps = readSteps(text.slice(0, end).replace(/^\$/, ''));
    const sign = text.startsWith('+=', end) ? '+=' : text.slice(end, end + 1); // '+=', '=' or nothing
    const value = sign && parseLoosely(text.slice(end + sign.length));
    return (data) => {
      if (!isObject(data)) return data;
      for (const [owner, key] of follow([[{ data }, 'data']], steps).reverse()) {
        if (!sign) removePlace(owner, key);
        else if (sign === '+=' && isObject(owner[key])) Object.assign(owner[key], value);
        else owner[key] = value;
      }
      return data;
    };
  }
  const parseLoosely = (text) => { try { return parse(text); } catch { return toValue(text); } };

  // Where the '=' or '+=' is that ends the path. The ones inside [...] are part of the path.
  function endOfPath(text) {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '[') i = closing(text, i);
      else if (text[i] === '=' || text.startsWith('+=', i)) return i;
    }
    return text.length;
  }

  function readSteps(path) {
    const steps = [];
    let i = 0;
    while (i < path.length) {
      let deep = false;
      if (path[i] === '.') { i++; if (path[i] === '.') { deep = true; i++; } }
      if (path[i] === '[') {
        const end = closing(path, i);
        const inside = path.slice(i + 1, end);
        steps.push(inside.startsWith('?') ? { deep, filter: readFilter(inside.slice(1)) } : { deep, name: inside.replace(/^["'](.*)["']$/, '$1') });
        i = end + 1;
      } else if (path[i] === '/') {
        const end = path.indexOf('/', i + 1);
        steps.push({ deep, regex: new RegExp(path.slice(i + 1, end)) });
        i = end + 1;
      } else {
        const [name] = /^[^.[]+/.exec(path.slice(i)) ?? [''];
        if (!name) break;
        steps.push({ deep, name });
        i += name.length;
      }
    }
    return steps;
  }
  function closing(text, start) {
    let depth = 0;
    let quote = '';
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quote) { if (c === quote) quote = ''; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === '[') depth++;
      else if (c === ']' && --depth === 0) return i;
    }
    return text.length;
  }
  // '.type=="ad"', '.score>3', '.name=/regex/' or just '.adId' for "has this field".
  function readFilter(text) {
    const [, not, path, sign, right] = /^(!?)(.*?)(?:(===?|!==?|\^=|\$=|\*=|>=|<=|=|>|<)(.*))?$/s.exec(text);
    const steps = readSteps(path);
    const wanted = right === undefined ? undefined : right.startsWith('/') ? toRegex(right) : parseLoosely(right);
    const compare = {
      '==': (a) => a === wanted, '===': (a) => a === wanted, '!=': (a) => a !== wanted, '!==': (a) => a !== wanted,
      '=': (a) => (wanted instanceof RegExp ? wanted.test(String(a)) : a === wanted),
      '^=': (a) => String(a).startsWith(wanted), '$=': (a) => String(a).endsWith(wanted), '*=': (a) => String(a).includes(wanted),
      '>': (a) => a > wanted, '<': (a) => a < wanted, '>=': (a) => a >= wanted, '<=': (a) => a <= wanted,
    }[sign] ?? (() => true);
    return (data) => follow([[{ data }, 'data']], steps).some(([owner, key]) => compare(owner[key])) !== Boolean(not);
  }
  function follow(found, steps) {
    for (const { deep, name, regex, filter } of steps) {
      const next = [];
      const visit = ([owner, key], depth) => {
        const here = owner[key];
        if (filter) { if (isObject(here) && filter(here)) next.push([owner, key]); }
        else if (isObject(here)) for (const k of Object.keys(here)) if (name === '*' || name === k || regex?.test(k)) next.push([here, k]);
        if (deep && isObject(here) && depth < 60) for (const k of Object.keys(here)) visit([here, k], depth + 1);
      };
      for (const place of found) visit(place, 0);
      found = next;
    }
    return found;
  }

  // For fixes that work on JSON text, whole or line by line.
  const onJson = (change) => (text) => {
    const data = parse(text);
    const before = stringify(data);
    const after = stringify(change(data));
    return after === before ? text : after;
  };
  const onJsonLines = (change) => (text) => text.split('\n').map((line) => { try { return onJson(change)(line); } catch { return line; } }).join('\n');

  // Runs change() on everything that the page reads as JSON.
  function changeParsedJson(change) {
    const safely = (data) => { try { return change(data); } catch { return data; } };
    wrap('JSON.parse', (original, self, args) => safely(apply(original, self, args)));
    wrap('Response.prototype.json', (json, self, args) => apply(json, self, args).then(safely));
  }

  function replacer(pattern, replacement = '') {
    if (pattern === '*') return () => replacement;
    return (text) => text.replace(toRegex(pattern), isRegex(pattern) ? replacement : () => replacement);
  }

  // A test for a whole name, or for a regular expression.
  function nameTest(name, flags = '') {
    return isRegex(name) ? toRegex(name, flags) : new RegExp(`^${escaped(name)}$`, flags);
  }

  // Changes the text of elements, mostly scripts, before they run.
  function changeText(nodeName, change) {
    const wanted = nameTest(nodeName, 'i');
    const visit = (node) => {
      if (!wanted.test(node.nodeName)) return;
      const before = node.textContent;
      const after = change(before);
      if (after === before) return;
      try { node.textContent = after; } catch { /* the page only allows its own script texts */ }
    };
    const observer = new MutationObserver((changes) => { for (const { addedNodes } of changes) for (const node of addedNodes) { visit(node); if (node.childElementCount) node.querySelectorAll('*').forEach(visit); } });
    observer.observe(document, { childList: true, subtree: true });
    document.querySelectorAll('*').forEach(visit);
    addEventListener('load', () => later(() => observer.disconnect(), 10000), { once: true });
  }
  function textConditions(rest) {
    const { includes, excludes, condition } = pairs(rest);
    const tests = [[includes, true], [condition, true], [excludes, false]].filter(([text]) => text).map(([text, wanted]) => [matcher(text), wanted]);
    return (text) => tests.every(([test, wanted]) => test(text) === wanted);
  }

  // ---- Cookies and storage ----

  const cookieNow = (name) => document.cookie.split(/;\s*/).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
  function setCookie(name, value, { expires = '', path = '/', domain = '' } = {}) {
    const key = /[=;\s]/.test(name) ? encodeURIComponent(name) : name;
    const text = withDates(value).replaceAll(';', '%3B');
    const now = cookieNow(key);
    if (now !== undefined && (now === text || value.includes('$'))) return false;
    const days = { '1day': 1, '1year': 365 }[expires] ?? (/^\d+$/.test(expires) ? Number(expires) / 86400 : 0);
    const parts = [`${key}=${text}`, `path=${path || '/'}`];
    if (days) parts.push(`expires=${new Date(Date.now() + days * 86400000).toUTCString()}`);
    if (domain) parts.push(`domain=${domain}`);
    if (location.protocol === 'https:' && /^__(Secure|Host)-/.test(name)) parts.push('Secure');
    try { document.cookie = parts.join('; '); } catch { return false; } // a page without an origin has no cookies
    return cookieNow(key) === text;
  }
  function reloadOnce(changed) {
    if (!changed) return;
    addEventListener('load', () => location.reload(), { once: true });
  }
  const STORED_WORDS = { emptyObj: '{}', emptyArr: '[]', emptyStr: '', "''": '', '""': '' };
  function setItem(storageName, key, value) {
    try {
      const storage = window[storageName];
      if (value === '$remove$') {
        const test = nameTest(key);
        for (const name of Object.keys(storage)) if (test.test(name)) storage.removeItem(name);
      } else if (!value.includes('$') || storage.getItem(key) === null) { // a date is only written once
        storage.setItem(key, STORED_WORDS[value] ?? withDates(value));
      }
    } catch { /* the page may not use storage */ }
  }
  function removeCookies(name = '/^/', ...rest) {
    const test = nameTest(name);
    const labels = location.hostname.split('.');
    const domains = ['', ...labels.slice(0, -1).flatMap((_, i) => [labels.slice(i).join('.'), `.${labels.slice(i).join('.')}`])];
    const remove = () => {
      for (const part of document.cookie.split(/;\s*/)) {
        const cookie = part.split('=')[0].trim();
        if (!cookie || !test.test(cookie)) continue;
        for (const domain of domains) for (const path of ['', location.pathname, '/']) {
          document.cookie = `${cookie}=; expires=Thu, 01 Jan 1970 00:00:00 GMT${path && `; path=${path}`}${domain && `; domain=${domain}`}`;
        }
      }
    };
    remove();
    addEventListener('beforeunload', remove);
    for (const type of (pairs(rest).when ?? '').split(/\s+/).filter(Boolean)) document.addEventListener(type, remove, { passive: true });
  }

  // ---- Elements ----

  const parts = (selector) => selector.split(' >>> ');
  function findAll(selector) {
    const [first, ...inner] = parts(selector);
    let found = [...document.querySelectorAll(first)];
    for (const next of inner) found = found.flatMap((element) => [...(element.shadowRoot?.querySelectorAll(next) ?? [])]);
    return found;
  }

  function clickInOrder(selectors, conditions = '', delay = '') {
    const queue = [...selectors];
    const met = conditions.split(/\s*,\s*/).filter(Boolean).every((condition) => {
      const [, not, kind, name, , value] = /^(!?)(cookie|localStorage):([^:=]+)([:=](.*))?$/.exec(condition) ?? [];
      if (!kind) return true;
      const test = matcher(name);
      const entries = kind === 'cookie' ? document.cookie.split(/;\s*/).map((part) => part.split(/=(.*)/s)) : Object.entries({ ...localStorage });
      return entries.some(([key, text]) => key && test(key) && (value === undefined || matcher(value)(text))) !== Boolean(not);
    });
    if (!met) return;
    const click = () => {
      const button = queue.length ? findAll(queue[0])[0] : null;
      if (button) { queue.shift(); button.click(); }
      if (queue.length) later(click, button ? 500 : 200);
    };
    const startAt = Date.now();
    const waitFor = () => {
      if (findAll(queue[0]).length) later(click, Number(delay) || 1);
      else if (Date.now() - startAt < 30000) later(waitFor, 200);
    };
    waitFor();
  }

  function changeElements(selector, change, when = '') {
    whilePageChanges(() => { document.querySelectorAll(selector).forEach(change); }, { stay: /\bstay\b/.test(when) });
  }

  // Makes links go straight to their real address: 'text' reads it from the link's words, '?url' from a parameter, '[data-url]' from
  // an attribute. '-base64' and '-uri' say how it was written.
  function straightenLinks(selector, source = 'text') {
    const read = (link) => {
      let value = source.startsWith('[') ? link.getAttribute(source.slice(1, -1)) : link.textContent.trim().replace(/…$/, '');
      if (source.startsWith('?')) value = link.href;
      for (const step of source.split(/\s+/)) {
        if (step.startsWith('?')) value = new URL(value, location.href).searchParams.get(step.slice(1));
        else if (step === '-base64') value = atob(value);
        else if (step === '-uri') value = decodeURIComponent(value);
      }
      return /^https?:\/\//.test(value) ? new URL(value).href : null;
    };
    whilePageChanges(() => {
      for (const link of document.querySelectorAll(selector)) {
        try { const real = read(link); if (real && real !== link.href) link.href = real; } catch { /* not a link we can read */ }
      }
    }, { stay: true });
  }

  // ---- Timers ----

  function stopTimers(name, text = '', delay = '') {
    if (!text && !delay) return;
    const wanted = matcher(text);
    const rightDelay = !delay ? () => true : delay.startsWith('!') ? (ms) => ms !== Number(delay.slice(1)) : (ms) => ms === Number(delay);
    wrap(name, (timer, self, args) => apply(timer, self, wanted(textOf(args[0])) && rightDelay(Number(args[1]) || 0) ? [nothing, ...args.slice(1)] : args));
  }
  function speedUpTimers(name, text = '', delay = '1000', factor = '0.05') {
    const wanted = matcher(text);
    const times = Math.min(50, Math.max(0.001, Number(factor) || 0.05));
    wrap(name, (timer, self, [run, ms, ...rest]) => apply(timer, self, [run, wanted(textOf(run)) && (delay === '*' || Number(ms) === (Number(delay) || 1000)) ? ms * times : ms, ...rest]));
  }

  // ---- The fixes ----

  const FIXES = {
    // Properties
    set(path, text, ...rest) {
      const value = toValue(text);
      const fromStack = matcher(pairs(rest).stack);
      onPath(path, (owner, name) => {
        const now = owner[name];
        if (now !== undefined && now !== null && value !== undefined && value !== null && typeof now !== typeof value) return;
        replaceProperty(owner, name, (real) => (pairs(rest).stack && !fromStack(stackText()) ? real : value), (next) => next);
      });
    },
    stopOnRead: (path) => onPath(path, (owner, name) => replaceProperty(owner, name, stop, (value) => value)),
    stopOnWrite: (path) => onPath(path, (owner, name) => replaceProperty(owner, name, (value) => value, stop)),
    stopScript(path, text = '', source = '') {
      const hasText = matcher(text);
      const hasSource = matcher(source);
      const self = document.currentScript;
      const check = (value) => {
        const script = document.currentScript;
        if (!script || script === self || (source && !hasSource(script.src))) return value;
        const code = script.src.startsWith('data:') ? decodeURIComponent(script.src) : script.textContent;
        return hasText(code) ? stop() : value;
      };
      onPath(path, (owner, name) => replaceProperty(owner, name, check, check));
    },
    stopOnStack(path, stack = '') {
      const fromStack = matcher(stack);
      const check = (value) => (fromStack(stackText()) ? stop() : value);
      onPath(path, (owner, name) => replaceProperty(owner, name, check, check));
    },
    editWhenSet(path, edit) {
      const change = editor(edit.replace(/^v2:/, ''));
      onPath(path, (owner, name) => replaceProperty(owner, name, (value) => value, (value) => { try { return change(value); } catch { return value; } }));
    },

    // Events, timers and windows
    stopListener(type = '', text = '', ...rest) {
      if (!type && !text) return;
      const rightType = matcher(type);
      const rightText = matcher(text);
      const { elements } = pairs(rest);
      wrap('EventTarget.prototype.addEventListener', (add, self, args) => {
        const code = textOf(args[1]?.handleEvent ?? args[1]);
        if (rightType(String(args[0])) && rightText(code) && (!elements || (self instanceof Element && self.matches(elements)))) return undefined;
        return apply(add, self, args);
      });
    },
    stopTimeout: (...args) => stopTimers('setTimeout', ...args),
    stopInterval: (...args) => stopTimers('setInterval', ...args),
    stopAnimation(text = '') {
      const wanted = matcher(text);
      if (text) wrap('requestAnimationFrame', (frame, self, args) => apply(frame, self, wanted(textOf(args[0])) ? [nothing] : args));
    },
    fastTimeout: (...args) => speedUpTimers('setTimeout', ...args),
    fastInterval: (...args) => speedUpTimers('setInterval', ...args),
    stopWindows(filter = '', seconds = '') {
      // An old way to write it: '1' or '0' first, then the filter.
      const test = matcher(filter === '1' || filter === '0' ? (filter === '0' ? `!${seconds}` : seconds) : filter);
      const stayOpen = /^\d+$/.test(seconds) ? Number(seconds) : -1;
      wrap('open', (open, self, args) => {
        if (!test(args.join(' '))) return apply(open, self, args);
        if (stayOpen < 0) return null;
        // Some pages check that the window opened. They get an empty frame that nobody sees.
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position: fixed; top: -10px; width: 1px; height: 1px; visibility: hidden';
        document.documentElement.append(frame);
        later(() => frame.remove(), stayOpen * 1000);
        return frame.contentWindow;
      });
    },
    stopRefresh(seconds = '') {
      document.addEventListener('DOMContentLoaded', () => {
        const wait = Number(/^\s*(\d+)/.exec(document.querySelector('meta[http-equiv="refresh" i][content]')?.content ?? '')?.[1] ?? 0);
        if (document.querySelector('meta[http-equiv="refresh" i]')) later(() => window.stop(), Math.max(0, (Number(seconds) || wait) * 1000 - 500));
      }, { once: true });
    },
    stopNewTabs: () => document.addEventListener('click', (event) => event.target.closest?.('a[target="_blank"]')?.removeAttribute('target'), true),
    stopAlerts: () => { window.alert = (text) => console.info(text); },
    closeWindow(filter = '') {
      if (matcher(filter)(location.pathname + location.search)) window.close();
    },
    stopNavigation(filter) {
      const test = matcher(filter);
      window.navigation?.addEventListener('navigate', (event) => { if (event.cancelable && test(event.destination.url)) event.preventDefault(); });
    },

    // Functions
    stopEval: () => { window.eval = new Proxy(window.eval, { apply: nothing }); },
    stopEvalIf(text) {
      const wanted = matcher(text);
      wrap('eval', (run, self, args) => (wanted(String(args[0])) ? undefined : apply(run, self, args)));
    },
    replaceArgument(path, position, text, ...rest) {
      const wanted = matcher(pairs(rest).condition);
      const value = text.startsWith('repl:') ? null : toValue(text);
      const swap = text.startsWith('repl:') ? JSON.parse(text.slice(5)) : null;
      wrap(path, (run, self, args) => {
        const index = Number(position) < 0 ? args.length + Number(position) : Number(position);
        const now = args[index];
        if (wanted(textOf(now))) args[index] = swap ? String(now).replace(toRegex(swap.pattern), swap.replacement) : value;
        return apply(run, self, args);
      });
    },
    stopCall(path, signature = '', how = 'abort', stack = '') {
      const tests = signature.split(/\s*\|\s*/).map((part) => {
        const text = part.replace(/^(["'])(.*)\1$/s, '$2');
        return text === '' ? () => true : matcher(text);
      });
      const fromStack = matcher(stack);
      wrap(path, (run, self, args) => {
        if (!tests.every((test, i) => test(textOf(args[i]))) || (stack && !fromStack(stackText()))) return apply(run, self, args);
        return how === 'abort' ? stop() : undefined;
      });
    },
    // Pages can take a fresh, unchanged function from an empty frame. This gives such a frame our functions.
    sameInFrames(path, property) {
      wrap(path, (add, self, args) => {
        const result = apply(add, self, args);
        for (const element of args) {
          const frame = element instanceof HTMLIFrameElement ? element.contentWindow : null;
          try {
            if (!frame) continue;
            const names = property.replace(/\.prototype$/, '').split('.');
            const last = names.pop();
            const at = (start) => names.reduce((owner, name) => owner[name], start);
            at(frame)[last] = at(window)[last];
          } catch { /* a frame from another site */ }
        }
        return result;
      });
    },
    stopElementCall(path, selector = '*', how = '') {
      wrap(path, (run, self, args) => (self instanceof Element && self.matches(selector) ? (how === 'throw' ? stop() : undefined) : apply(run, self, args)));
    },
    replaceResult(path, pattern, replacement = '', ...rest) {
      const change = replacer(pattern, replacement);
      const wanted = matcher(pairs(rest).condition);
      wrap(path, (run, self, args) => { const text = apply(run, self, args); return typeof text === 'string' && wanted(text) ? change(text) : text; });
    },
    editArgument(path, position, edit) {
      const change = editor(edit);
      wrap(path, (run, self, args) => { try { change(args[Number(position)]); } catch { /* not what the list expects */ } return apply(run, self, args); });
    },
    stopInnerHtml(selector = '', text = '') {
      const wanted = matcher(text);
      const original = getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
      defineProperty(Element.prototype, 'innerHTML', {
        ...original,
        set(html) { if (!((!selector || this.matches(selector)) && wanted(String(html)))) apply(original.set, this, [html]); },
      });
    },
    stopClipboard(text = '') {
      const wanted = matcher(text);
      wrap('Clipboard.prototype.writeText', (write, self, args) => (wanted(String(args[0])) ? Promise.resolve() : apply(write, self, args)));
      wrap('Document.prototype.execCommand', (run, self, args) => (/^copy$/i.test(args[0]) && wanted(String(getSelection())) ? false : apply(run, self, args)));
    },
    stopCanvas(type = '') {
      const wanted = matcher(type);
      wrap('HTMLCanvasElement.prototype.getContext', (get, self, args) => (wanted(String(args[0])) ? null : apply(get, self, args)));
    },
    stopWebRtc() {
      const Fake = class RTCPeerConnection extends EventTarget {
        createDataChannel() { return { close() {}, send() {} }; }
        createOffer() { return Promise.resolve({}); }
        createAnswer() { return Promise.resolve({}); }
        setLocalDescription() { return Promise.resolve(); }
        setRemoteDescription() { return Promise.resolve(); }
        close() {}
      };
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) if (name in window) window[name] = Fake;
    },
    spoofStyle(selector, ...rest) {
      const styles = pairs(rest);
      wrap('getComputedStyle', (get, self, args) => {
        const style = apply(get, self, args);
        if (!(args[0] instanceof Element) || !args[0].matches(selector)) return style;
        return new Proxy(style, {
          get(target, name) {
            if (name === 'getPropertyValue') return (key) => styles[key] ?? target.getPropertyValue(key);
            const value = styles[name] ?? target[name];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
    },

    // Requests and answers
    answerFetch,
    answerXhr: (filter, body) => answerXhr(filter, body),
    removeJson: (remove, needed, stack) => changeParsedJson(pruner(remove, needed, stack)),
    removeJsonInFetch: (remove, needed, ...rest) => changeFetchAnswer(pairs(rest).propsToMatch, onJson(pruner(remove, needed))),
    removeJsonInXhr: (remove, needed, ...rest) => changeXhrAnswer(pairs(rest).propsToMatch, onJson(pruner(remove, needed))),
    editJson: (edit) => changeParsedJson(editor(edit)),
    editJsonInFetch: (edit, ...rest) => changeFetchAnswer(pairs(rest).propsToMatch, onJson(editor(edit))),
    editJsonInXhr: (edit, ...rest) => changeXhrAnswer(pairs(rest).propsToMatch, onJson(editor(edit))),
    editJsonLinesInFetch: (edit, ...rest) => changeFetchAnswer(pairs(rest).propsToMatch, onJsonLines(editor(edit))),
    editJsonLinesInXhr: (edit, ...rest) => changeXhrAnswer(pairs(rest).propsToMatch, onJsonLines(editor(edit))),
    editFetchRequest(edit, ...rest) {
      const change = onJson(editor(edit));
      const test = requestTest(pairs(rest).propsToMatch);
      wrap('fetch', (fetch, self, args) => {
        if (typeof args[1]?.body === 'string' && test({ url: String(args[0]?.url ?? args[0]) })) {
          try { args[1] = { ...args[1], body: change(args[1].body) }; } catch { /* not JSON */ }
        }
        return apply(fetch, self, args);
      });
    },
    replaceInFetch: (pattern, replacement, filter) => changeFetchAnswer(filter, replacer(pattern, replacement)),
    replaceInXhr: (pattern, replacement, filter) => changeXhrAnswer(filter, replacer(pattern, replacement)),
    removeXml(selector, needed = '', filter = '') {
      const change = (text) => {
        if (!/^\s*</.test(text)) return text;
        const xml = new DOMParser().parseFromString(text, 'text/xml');
        if (xml.querySelector('parsererror') || (needed && !xml.querySelector(needed))) return text;
        const found = selector.startsWith('xpath(') ? byXpath(xml, selector.slice(6, -1)) : [...xml.querySelectorAll(selector)];
        if (!found.length) return text;
        for (const node of found) if (node.nodeType === 2) node.ownerElement?.removeAttributeNode(node); else node.remove();
        return new XMLSerializer().serializeToString(xml);
      };
      changeFetchAnswer(filter, change);
      changeXhrAnswer(filter, change);
    },
    removeFromPlaylist(pattern, filter = '') {
      const regex = toRegex(pattern);
      const change = (text) => {
        if (!/^\s*#EXTM3U/.test(text)) return text;
        if (regex.multiline || regex.dotAll) return text.replace(regex, '');
        // Takes out a piece of video and the lines about it.
        const lines = text.split('\n');
        for (let i = lines.length - 1; i > 0; i--) {
          if (lines[i].startsWith('#') || !regex.test(lines[i])) continue;
          let from = i;
          while (from > 1 && /^#EXT(INF|-X-(DISCONTINUITY|BYTERANGE|CUE|KEY))/.test(lines[from - 1])) from--;
          lines.splice(from, i - from + 1);
        }
        return lines.join('\n');
      };
      changeFetchAnswer(filter, change);
      changeXhrAnswer(filter, change);
    },

    // Cookies and storage
    cookie: (name, value = '', expires, path, domain) => { setCookie(name, value, { expires, path: path === 'reload' ? '' : path, domain }); },
    cookieAndReload: (name, value = '', expires, path, domain) => reloadOnce(setCookie(name, value, { expires, path, domain })),
    removeCookies,
    local: (key, value = '') => setItem('localStorage', key, value),
    session: (key, value = '') => setItem('sessionStorage', key, value),

    // Elements
    click: clickInOrder,
    removeAttribute(names, selector, when) {
      const list = names.split(/\s*\|\s*/);
      changeElements(selector || list.map((name) => `[${CSS.escape(name)}]`).join(), (element) => { for (const name of list) element.removeAttribute(name); }, when);
    },
    removeClass(names, selector, when) {
      const list = names.split(/\s*\|\s*/);
      changeElements(selector || list.map((name) => `.${CSS.escape(name)}`).join(), (element) => element.classList.remove(...list), when);
    },
    setAttribute(selector, name, text = '') {
      const from = /^\[(.+)\]$/.exec(text)?.[1];
      changeElements(selector, (element) => {
        const value = from ? element.getAttribute(from) : toValue(text);
        if (value !== null && element.getAttribute(name) !== String(value)) element.setAttribute(name, value);
      }, 'stay');
    },
    removeText(nodeName, text, ...rest) {
      const wanted = matcher(text);
      const allowed = textConditions(rest);
      changeText(nodeName, (now) => (now && wanted(now) && allowed(now) ? '' : now));
    },
    replaceText(nodeName, pattern, replacement, ...rest) {
      const change = replacer(pattern, replacement);
      const allowed = textConditions(rest);
      changeText(nodeName, (now) => (allowed(now) ? change(now) : now));
    },
    straightenLinks,
    addHtml(selector, html, seconds = '') {
      whilePageChanges(() => {
        const parent = document.querySelector(selector);
        if (!parent) return false;
        const added = [...new DOMParser().parseFromString(html, 'text/html').body.childNodes];
        parent.append(...added);
        if (Number(seconds)) later(() => added.forEach((node) => node.remove()), Number(seconds));
        return true;
      });
    },

    // Checks for ad blockers that many sites share. Their answer is always "no blocker found".
    noBlockerFound() {
      const run = (task) => { if (typeof task === 'function') later(task); return checker; };
      const same = () => checker;
      const checker = {
        check: same, clearEvent: same, emitEvent: same, setOption: same, onDetected: same,
        onNotDetected: run,
        on: (detected, task) => (detected ? checker : run(task)),
      };
      const Checker = function () { return checker; };
      const fixed = (name, value) => defineProperty(window, name, { get: () => value, set() {} });
      for (const name of ['FuckAdBlock', 'BlockAdBlock', 'SniffAdBlock']) fixed(name, Checker);
      for (const name of ['fuckAdBlock', 'blockAdBlock', 'sniffAdBlock']) fixed(name, checker);
    },
    // BlockAdBlock starts itself with eval or a timer, and has its own name in its code.
    noBlockAdBlock() {
      const isIt = (code) => /blockadblock|\bbab_|'babn'/i.test(code);
      wrap('eval', (run, self, args) => (isIt(String(args[0])) ? undefined : apply(run, self, args)));
      wrap('setTimeout', (timer, self, args) => apply(timer, self, isIt(textOf(args[0])) ? [nothing] : args));
    },
    noPopAds() {
      for (const name of ['PopAds', 'popns']) defineProperty(window, name, { get: () => ({}), set() {} });
    },
  };

  function byXpath(root, path) {
    const result = document.evaluate(path, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i));
  }

  // ---- Start ----

  const labels = location.hostname.toLowerCase().split('.');
  const names = labels.map((_, i) => labels.slice(i).join('.'));
  const wanted = new Set(names.flatMap((name) => table.sites[name] ?? []));
  for (const name of names) for (const number of table.not[name] ?? []) wanted.delete(number);
  for (const number of wanted) {
    const [name, ...args] = table.fixes[number];
    try { FIXES[name](...args); } catch (error) { console.debug('Dusk Adblock:', name, error); } // one that fails must not stop the others
  }
})({"fixes":[["stopListener","load","hard_block"],["stopInterval","header_menu_abvs","10000"],["answerFetch","adsbygoogle"],["stopEval"],["stopOnRead","navigator.userAgent"],["stopOnRead","__eiPb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["stopOnRead","AntiAd.check"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","LieDetector"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["answerXhr","request=adb"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["removeText","script","fundingChoicesCalled"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopScript","$","window.open"],["stopWindows"],["stopOnWrite","open"],["stopOnWrite","adcashMacros"],["answerXhr","googlesyndication"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Date.prototype.toUTCString"],["stopOnRead","Adcash"],["removeText","script","/adbl/i"],["stopScript","String.fromCharCode","shift"],["stopListener","","_0x"],["stopOnWrite","Adcash"],["stopScript","jQuery","TestAdBlock"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["stopOnWrite","cticodes"],["stopOnWrite","imgadbpops"],["stopScript","document.getElementById","document.write"],["fastTimeout","redirect","4000"],["stopOnRead","RunAds"],["stopOnRead","blockAdBlock"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["stopOnRead","doOpen"],["set","flashvars.adv_pre_src",""],["stopOnRead","document.dispatchEvent"],["stopOnRead","adBlockDetected"],["noPopAds"],["fastTimeout"],["stopListener","","open"],["stopOnRead","mz"],["stopOnRead","AaDetector"],["stopScript","document.createElement","script"],["stopOnWrite","atOptions"],["set","flashvars.adv_pre_vast",""],["set","flashvars.adv_pre_vast_alt",""],["stopListener","getexoloader"],["stopOnRead","popns"],["stopOnRead","ALoader"],["set","adsBlockerDetector","noopFunc"],["set","globalThis","null"],["stopOnRead","NREUM"],["set","adblock","false"],["stopScript","setTimeout","1000"],["set","console.clear","undefined"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopOnWrite","encodeURIComponent"],["set","isAdBlockActive","false"],["stopOnRead","raConf"],["stopScript","atob","tabunder"],["stopScript","RegExp","POSTBACK_PIXEL"],["stopOnRead","console.clear"],["stopListener","mousedown","preventDefault"],["stopTimeout","'0x"],["stopEvalIf","replace"],["stopOnRead","exoJsPop101"],["stopScript","addEventListener","-0x"],["set","cRAds","false"],["stopScript","document.querySelectorAll","popMagic"],["stopListener","load","adb"],["stopOnRead","__Y"],["set","flashvars.adv_pause_html",""],["stopScript","btoa","BOOTLOADER_LOADED"],["set","console.clear","noopFunc"],["stopTimeout","nextFunction","2000"],["stopListener","load","nextFunction"],["stopOnWrite","smrtSB"],["set","adBlockEnabled","false"],["stopWindows","_blank"],["stopOnRead","adblock"],["answerFetch","googlesyndication"],["stopTimeout","css_class.show"],["stopScript","$","show"],["stopOnWrite","adBlockDetected"],["fastTimeout","ez","*","0.02"],["answerXhr","/doubleclick|googlesyndication/"],["stopOnRead","mm"],["answerFetch","method:HEAD"],["set","openPopunder","noopFunc"],["stopScript","azar","redirect"],["stopScript","$","azar"],["stopOnRead","popunderSetup"],["removeCookies","da325"],["stopOnStack","document.cookie","https"],["stopOnRead","Notification"],["stopScript","readCookieDelit"],["stopScript","onload"],["stopOnRead","document.cookie"],["stopScript","$","html"],["stopOnRead","Aloader.serve"],["stopOnRead","__htapop"],["stopScript","$","open"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","googletag"],["stopTimeout","rbm_block_active","1000"],["stopScript","document.getElementById","overlayBtn"],["stopOnWrite","adBlockRunning"],["set","CnnXt.Event.fire","noopFunc"],["stopScript","String.fromCharCode","decodeURIComponent"],["stopTimeout","adblock"],["set","ads","true"],["stopScript","eval","replace"],["removeText","script","adsbygoogle"],["set","Date.now","noopFunc"],["stopScript","setTimeout","runInIframe"],["stopOnWrite","deployads"],["stopScript","document.createElement","onerror"],["stopTimeout","adsbygoogle"],["stopListener","click","_0x"],["stopTimeout","Adblock"],["stopTimeout","location.href","10000"],["stopScript","document.getElementById","blocker_div"],["stopOnWrite","checkAds"],["stopScript","$","initDetection"],["answerFetch","ads"],["stopListener","load","showModal"],["stopScript","addEventListener","nextFunction"],["removeText","script","FingerprintJS"],["stopOnRead","NativeAd"],["set","adBlocker","false"],["set","StileApp.somecontrols.adBlockDetected","noopFunc"],["stopTimeout","window.open"],["stopTimeout","innerHTML"],["stopOnWrite","adBlocker"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["stopOnWrite","spot"],["set","flashvars.popunder_url",""],["answerXhr","ads"],["stopTimeout","checkStopBlock"],["stopScript","document.addEventListener","click"],["stopScript","document.getElementById","overlay"],["stopScript","setInterval","location"],["stopOnRead","popad"],["stopWindows","!za.gl","0"],["set","document.hidden","true"],["stopOnRead","XMLHttpRequest"],["set","SubmitDownload1","noopFunc"],["stopOnRead","localStorage"],["stopOnRead","my_pop"],["stopScript","document.documentElement","break;case $."],["straightenLinks","a[href^=\"https://cdns.6hiidude.gold/file.php?link=http\"]","?link"],["set","tieneAdblock","0"],["replaceText","script","/\\$.*embed.*.appendTo.*;/","","condition","appendTo"],["stopListener","click"],["stopScript","document.oncontextmenu"],["stopScript","document.onmousedown"],["stopScript","document.onkeydown"],["set","Math.pow","noopFunc"],["stopTimeout","ai_adb"],["stopInterval",".append","1000"],["stopScript","document.addEventListener","initBCPopunder"],["stopOnRead","onload"],["set","flashvars.logo_url",""],["set","flashvars.logo_text",""],["stopOnRead","checkAds"],["answerXhr","svonm"],["stopScript","$","adblocker"],["set","closeBlockerModal","false"],["stopScript","setTimeout","bait.css"],["stopOnRead","adtoniq"],["set","areAdsDisplayed","true"],["noBlockAdBlock"],["stopTimeout","adb","6000"],["stopOnRead","alert"],["stopWindows","/^/","1"],["stopInterval","visibility","1000"],["stopOnRead","aclib"],["set","show_dfp_preroll","false"],["stopOnRead","sc_adv_out"],["stopListener","load","PrivateMode"],["stopOnRead","document.bridCanRunAds"],["set","jsUnda","noopFunc"],["stopEvalIf","ads"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["set","pr_okvalida","true"],["stopTimeout","offsetWidth"],["stopScript","$","AdBlock"],["stopTimeout","()"],["set","firefaucet","true"],["set","flashvars.popunder_url","undefined"],["stopOnRead","adsBlocked"],["set","flashvars.adv_start_html",""],["stopListener","load","appendChild"],["set","canRunAds","true"],["stopTimeout","","1"],["stopTimeout","adsBlocked"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopScript","jQuery","adblock"],["stopOnRead","Connext"],["stopListener","","checkTarget"],["stopScript","jQuery","ai_adb"],["stopOnRead","b2a"],["fastInterval","","*","0"],["set","blockAdBlock","trueFunc"],["stopTimeout","bait"],["stopListener","click","popunder"],["removeText","script","adblock"],["stopScript","$","setTimeout"],["stopScript","jQuery","adblocker"],["set","weltConfig.switches.videoAdBlockBlocker","false"],["set","getHomadConfig","noopFunc"],["answerFetch","aud.springserve.com","war:noop-vast3.xml"],["stopTimeout","getComputedStyle","250"],["stopListener","load","0x"],["fastInterval","js-btn-skip","1000"],["stopListener","adblockActivated"],["stopScript","globalThis","break;case"],["stopScript","$","btoa"],["set","fabActive","false"],["stopTimeout","test","100"],["set","gWkbAdVert","true"],["set","noblock","true"],["stopScript","document.onclick","popunder"],["stopOnWrite","daCheckManager"],["stopScript","$","prompt"],["answerXhr","adsbygoogle"],["removeText","script","Adblock"],["stopRefresh"],["stopScript","Math","'\\x"],["removeText","script","WebAssembly"],["stopListener","","show"],["stopListener","/.?/","popMagic"],["stopTimeout","checkSiteNormalLoad"],["stopScript","addEventListener","google_ad_client"],["stopTimeout","mdp"],["stopScript","$",".test"],["stopTimeout","modal"],["stopScript","$","blocker"],["stopTimeout","afterOpen"],["removeJson","AffiliateAdBlock"],["stopTimeout",".show"],["stopOnRead","checkABlockP"],["stopScript","decodeURIComponent","ai_"],["stopTimeout","blur"],["stopTimeout","bADBlock"],["stopListener","DOMContentLoaded","AdBlock"],["stopTimeout","ads"],["stopListener","DOMContentLoaded","adsBlocked"],["stopScript","document.addEventListener","adsBlocked"],["stopListener","DOMContentLoaded","script[data-domain="],["stopScript","document.createElement","script[data-domain="],["stopTimeout",".call(null)","10"],["stopTimeout",".call(null)"],["removeText","script","DisplayAcceptableAdIfAdblocked"],["removeText","script","/==undefined.*body/"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["removeText","script","popMagic"],["stopListener","click","popMagic"],["stopListener","","popMagic"],["stopScript","WebAssembly","Promise"],["stopScript","document.createElement","l.parentNode.insertBefore(s","/^data:/"],["stopScript","document.dispatchEvent","myEl"],["stopTimeout","/loadMomoVip|loadExo|includeSpecial/"],["stopOnStack","document.createElement","loadNeverBlock"],["stopTimeout","appendChild"],["stopTimeout","offsetWidth","2000"],["replaceText","script","adv_","no_adv_","condition","kt_player.swf","sedCount","10"],["removeText","script",";}}};break;case $."],["stopScript","Math","zfgloaded"],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopOnStack","Math.random","/\\st\\.[a-zA-Z]*\\s/"],["stopScript","navigator","break;case $."],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["removeText","script","InstallTrigger"],["stopScript","JSON","break;case"],["stopScript","Math","zfgcodeloaded"],["stopListener","DOMContentLoaded","window.open"],["removeText","script","wpadmngr.com"],["stopScript","Date.prototype.toISOString","wpadmngr.com"],["stopScript","addEventListener","aclib"],["stopScript","navigator","FingerprintJS"],["stopScript","fetch","break;case"],["stopScript","addEventListener","HTMLAllCollection"],["set","univresalP","noopFunc"],["stopListener","DOMContentLoaded","history.go"],["removeText","script","puShown"],["stopListener","load","puTSstrpcht"],["fastInterval","timer"],["stopWindows","!/prcf.fiyar|themes|pixsense|.jpg/"],["set","hold_click","false"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopEvalIf","js_func_decode_base_64"],["stopOnRead","jQuery.popunder"],["removeText","script","/decodeURIComponent\\(escape|fairAdblock/"],["stopOnStack","document.getElementById","fairAdblock"],["stopCall","eval","\"/chp_?ad/\"","prevent"],["removeText","script","onerror"],["stopTimeout","AdDetect"],["stopOnWrite","ai_front"],["removeText","script","ai_adb"],["stopListener","load","abDetectorPro"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["removeText","script","deblocker"],["stopScript","document.createElement","admiral"],["set","admiral","noopFunc"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/admiral|-engaged/","excludes",",\\\""],["removeText","script","/window\\.admiral|adblockerDisabled/","excludes",",\\\""],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)/","excludes",",\\\""],["removeText","script","window.admiral","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["removeText","script","/adblockerDisabled|\\.cmd\\.unshift|admiral/","excludes",",\\\""],["removeText","script","adblockerDisabled"],["set","gnt.x.uam","undefined","runAt","interactive"],["editJson",".props[?.id==\"admiral-bootstrap\"].dangerouslySetInnerHTML"],["set","dc.adfree","true"],["stopListener","error","blocker"],["stopScript","admiral"],["replaceText","script","/^/","(()=>{window.admiral=function(d,a,b){if(\"function\"==typeof b)try{b({})}catch(a){}}})();","sedCount","1"],["set","__INITIAL_DATA__.siteData.admiralScript"],["editJson","..props.children.*[?.key==\"admiral-script\"]"],["editJson","..props.config.ad.enabled=false"],["editJson","..Admiral.isEnabled=false"],["editJson","..admiral=false"],["stopTimeout","error-report.com"],["stopTimeout","loader.min.js"],["stopTimeout","content-loader.com"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeText","script","HTMLIFrameElement"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["set","loadShield","noopFunc"],["set","adLight","true"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["stopEvalIf","page-kit.io"],["stopTimeout","[native code]","500"],["replaceArgument","document.getElementById","0","json:\"freestar-bootstrap\"","condition","/^[A-Z][a-z]+_$/"],["removeText","script","KCgpPT57bGV0IGU"],["removeText","script","adrecover.com"],["removeText","script","head.appendChild.bind"],["removeText","script","/^\\(async\\(\\)=>\\{function.{1,200}head.{1,100}\\.bind.{1,900}location\\.href.{1,100}\\}\\)\\(\\);$/"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","/:\\[?window,/"],["removeText","script",",window]"],["removeText","script","void 0 || window,"],["removeText","script",").join(String.fromCharCode"],["removeText","script",";confirm("],["removeText","script","/:\\\"length\\\"\\}\\);$/"],["removeText","script","html-load.cc"],["removeText","script","window.__as_"],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|siteActivateScripts/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["answerFetch","-load.com/script/","length:101"],["stopTimeout",")](this,...","3000-6000"],["editJson","..AdShield.isEnabled=false"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["removeText","script","/\"__adblocker\"|\"data-sdk\"/"],["removeText","script","antiAdBlockerHandler"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock/i"],["set","__INITIAL_STATE__.gameLists.gamesNoPrerollIds.indexOf","trueFunc"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["stopScript","WebAssembly","atob"],["removeAttribute","style","#over"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["removeText","script","/h=decodeURIComponent|popundersPerIP|dtnoppu|adserverDomain/"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["stopScript","document.write","unescape"],["removeText","script","/detect/i"],["removeText","script","popundersPerIP"],["stopOnStack","document.createElement","displayLayer"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["answerFetch","mode:no-cors"],["stopListener","DOMContentLoaded","adb"],["stopInterval","show"],["stopListener","click","tampilkanUrl"],["removeText","script","location.href"],["stopScript","document.addEventListener","window.open"],["set","__ninjaAdMaxAbdLoaded","true"],["stopTimeout","await _0x"],["replaceArgument","document.getElementById","0","json:\"Blog1\"","condition","ad-top"],["answerFetch","doubleclick"],["removeText","script","/bait/i"],["removeText","script","offsetHeight"],["stopTimeout","checkAdblockUser"],["stopScript","document.createElement",".offsetHeight"],["removeText","script","/adbl|RegExp/i"],["replaceText","script","window.lazyLoadOptions =","if(typeof ilk_part_getir===\"function\"){ilk_part_getir()}window.lazyLoadOptions =","sedCount","1"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["set","Object.prototype.showInterstitialAd","false"],["set","skipAdblockCheck","true"],["stopScript","document.addEventListener","Object[_0x"],["stopTimeout",".getComputedStyle"],["removeText","script","\\x"],["stopTimeout","/^/"],["stopScript","String.fromCharCode","/'shift'|break;/"],["stopScript","document.createElement","shift"],["stopOnRead","videootv"],["set","samDetected","false"],["stopOnRead","Drupal.behaviors.agBlockAdBlock"],["stopOnStack","document.getElementById","adsBlocked"],["stopListener","load","script"],["stopEvalIf","popUnderStage"],["stopScript","document.getElementById","show_ads"],["stopScript","eval","ignielAdBlock"],["fastInterval","counter","*"],["stopScript","XMLHttpRequest","ActiveXObject"],["set","paywallGateway.truncateContent","noopFunc"],["set","blockedElement","noopFunc"],["stopTimeout","innerHTML.replace"],["stopScript","onload","ajax"],["set","abu","falseFunc"],["fastInterval","countDown"],["stopOnWrite","HTMLElement.prototype.insertAdjacentHTML"],["set","clientSide.adbDetect","noopFunc"],["stopTimeout","/Adblock|_ad_/"],["stopTimeout","swal","500"],["stopListener","error"],["stopTimeout","nitroAds"],["stopTimeout","disableDeveloperTools"],["stopOnRead","wpsite_clickable_data"],["stopListener","click","shouldShow"],["fastInterval","next","1000","0.001"],["removeText","script","parentNode.removeChild"],["stopScript","atob","parentNode.removeChild"],["set","DHAntiAdBlocker","true"],["stopOnWrite","__aaZoneid"],["stopOnRead","popundrCheck"],["stopScript","onbeforeunload"],["stopInterval","clearInterval(i)","1000"],["set","createCanvas","noopFunc"],["stopOnStack","jQuery","ai_adb"],["stopTimeout","fetch"],["stopScript","document.getElementById","adsBlocked"],["stopListener","load","crakPopInParams"],["stopScript","XMLHttpRequest","onreadystatechange"],["set","isAdsLoaded","true"],["stopScript","jQuery","banner"],["removeXml","Period[id*=\"-roll-\"][id*=\"-ad-\"]","","pubads.g.doubleclick.net/ondemand"],["stopTimeout","Adb"],["answerXhr","/ads"],["answerFetch","/ads"],["stopTimeout","","3000"],["removeText","script","push"],["removeText","script","AdBlocker"],["stopInterval","daadb"],["replaceText","style","visibility: visible !important;","display: none !important;"],["answerFetch","method:HEAD url:doubleclick.net"],["removeXml","xpath(//*[name()=\"Period\"][.//*[name()=\"BaseURL\" and contains(text(),\"https:\")]])","",".mpd"],["answerFetch","tvid.in/log"],["set","history.pushState","noopFunc"],["stopTimeout","/debugger|offsetParent/"],["answerFetch","/ads|imasdk/"],["removeClass","has-sidebar-adz|DashboardPage-inner","div[class^=\"DashboardPage-inner\"]","stay"],["removeClass","hasStickyAd","div.hasStickyAd[class^=\"SetPage\"]","stay"],["set","__NEXT_DATA__.props.pageProps.adsConfig","undefined"],["stopTimeout","google"],["stopScript","document.addEventListener","container.innerHTML"],["stopTimeout","top-right","2000"],["set","hiddenProxyDetected","false"],["fastTimeout","_0x","15000"],["stopOnStack","setTimeout","ads"],["stopOnRead","afScript"],["stopTimeout","display","5000"],["stopOnStack","fetch","inlineScript"],["stopListener","load","player"],["stopOnStack","console","onload"],["stopScript","Math","localStorage['\\x"],["set","startfrom","0"],["stopOnStack","fetch","https"],["stopOnRead","checkAdsStatus"],["removeText","script","/mdp|adb/i"],["fastTimeout","/__ez|window.location.href/","*"],["set","D4zz","noopFunc"],["set","Object.prototype.ads.nopreroll_","true"],["removeText","script","popunder"],["removeText","script","adbl"],["stopOnRead","advanced_ads_ready"],["stopScript","jQuery","No"],["cookie","popunder","1","",""],["stopScript","addEventListener","popunder"],["fastTimeout","countdown"],["removeAttribute","onmousedown",".ob-dynamic-rec-link","stay"],["fastTimeout","show","4000"],["stopScript","$","adsBlocked"],["fastInterval","display"],["set","td_ad_background_click_link","undefined"],["stopScript","document.createElement","register"],["set","divWidth","1"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["set","google.ima.OmidVerificationVendor","{}"],["set","Object.prototype.omidAccessModeRules","{}"],["fastTimeout","submit","5000"],["stopOnRead","adsbygoogle.loaded"],["removeCookies"],["stopTimeout","href"],["stopListener","blur"],["stopOnStack","document.createElement","/(?=^(?!.*(https)))/"],["stopScript","showAdBlock"],["stopTimeout","aaaaa-modal"],["set","canGetAds","true"],["answerFetch","method:/head/i"],["local","ewrc_ad_signal","$remove$"],["replaceArgument","Storage.prototype.setItem","1","","condition","bannerDismissed"],["set","document.body.contains","trueFunc"],["stopTimeout","","500"],["replaceArgument","TextEncoder.prototype.encode","0","noopFunc","condition","pop"],["stopScript","document.getElementById","fakeElement"],["stopScript","atob","-0x1"],["stopTimeout","-0x"],["stopInterval","childNodes"],["stopTimeout","display"],["stopTimeout","gclid"],["set","PreRollAd.timeCounter","0"],["stopListener","load","XMLHttpRequest"],["answerFetch","gloacmug.net"],["fastInterval","countdown"],["removeText","script","textContent"],["set","vastEnabled","false"],["removeAttribute","disabled","#gotolink"],["set","questpassGuard","noopFunc"],["set","isAdBlockerEnabled","false"],["answerFetch","google-analytics"],["replaceInFetch","/<VAST version.+VAST>/","<VAST version=\\\"4.0\\\"></VAST>","deezer.getAudiobreak"],["stopTimeout","Ads"],["set","smartLoaded","true"],["editJson","..ads_audio=false"],["stopScript","jQuery","ga"],["answerFetch","ima"],["set","timeLeft","0"],["stopCall","eval","\"adsBlocked\""],["stopOnStack","parseInt","adsBlocked"],["stopScript","document.dispatchEvent"],["stopEvalIf","deblocker"],["stopScript","document.createElement","script.src"],["fastTimeout","redirectpage","13500","0.001"],["stopTimeout","offsetHeight","100"],["stopOnWrite","BetterJsPop"],["stopListener","DOMContentLoaded","googlesyndication"],["fastInterval","consoleLoaded?clearInterval"],["set","Object.prototype.adBlocked","false"],["stopListener","load","popunder"],["stopOnWrite","DOMAssistant"],["stopOnWrite","rotator"],["removeText","script","AdBlock"],["stopTimeout","detectImgLoad"],["stopTimeout","offsetHeight","200"],["stopTimeout","detector"],["removeText","script","popUnder"],["set","Brid.A9.prototype.backfillAdUnits","[]"],["stopTimeout","/children\\('ins'\\)|Adblock|adsbygoogle/"],["set","dct","0"],["stopTimeout","chkADB"],["set","empire.pop","undefined"],["set","empire.direct","undefined"],["set","empire.directHideAds","undefined"],["replaceArgument","document.addEventListener","0","json:\"click\"","condition","visibilitychange"],["fastTimeout","(!1)","*"],["answerXhr","pagead2.googlesyndication.com"],["stopWindows","!abyss.to","1"],["stopListener","DOMContentLoaded","daadb_get_data_fetch"],["answerFetch","dai_iframe"],["set","S_Popup","10"],["removeText","script","Brave"],["spoofStyle","a img:not([src=\"images/main_logo_inverted.png\"])","visibility","visible"],["spoofStyle","a[href][target=\"_blank\"],[src^=\"//ad.a-ads.com/\"]","visibility","visible"],["replaceText","script","/for\\s*\\(\\s*(const|let|var).*?\\)\\;return\\;\\}_/g","_","condition","attribute"],["removeJsonInFetch","imasdk","","propsToMatch","topaz."],["local","adf_plays","2"],["replaceText","script","adv_","","condition","flashvars"],["answerFetch","method:GET"],["stopListener","DOMContentLoaded","location.replace"],["stopAnimation","/^/"],["set","HTMLScriptElement.prototype.onerror","null"],["set","document.hasFocus","trueFunc"],["set","isAdBlockerActive","noopFunc"],["set","di.app.WebplayerApp.Ads.Adblocks.app.AdBlockDetectApp.startWithParent","false"],["removeText","script","/charAt|XMLHttpRequest/"],["cookieAndReload","inter","1","",""],["stopOnWrite","infoey"],["stopListener","/adblock/i"],["fastTimeout","setC"],["removeText","script","Exo"],["replaceText","P","/\\.[^.]+(1Password password manager|download 1Password)[^.]+/"],["removeText","script","AaDetector"],["stopScript","addEventListener","fetch"],["stopScript","$","popunder"],["removeText","script","detect"],["set","AddAdsV2I.addBlock","false"],["stopOnWrite","HTMLScriptElement.prototype.onerror"],["answerFetch","adsbygoogle","war:googlesyndication_adsbygoogle.js"],["set","hasAdBlocker","false"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["cookie","__pf","1","",""],["stopTimeout","readyWait"],["stopOnRead","document.body.style.backgroundPosition"],["stopScript","document.write","onerror"],["stopScript","document.readyState","initializeChecks"],["cookie","adTakeOver","seen"],["removeText","script","showAd"],["stopListener","load","detect-modal"],["stopOnStack","Object.defineProperty","https"],["stopTimeout","adStatus"],["answerFetch","doubleclick.net"],["stopListener","error","/\\{[a-z]\\(e\\)\\}/"],["stopScript","document.createElement","break;case"],["removeText","script","fromCharCode"],["removeText","script","adblocker"],["set","amiblock","0"],["set","karte3","18"],["stopTimeout","_ET"],["set","Object.prototype.ADBLOCK_DETECTION",""],["editJson",".features.*[?.slug==\"adblock-detection\"].enabled=false"],["answerFetch","/adinplay|googlesyndication/"],["stopTimeout","console.clear"],["set","isAdBlockDetected","false"],["set","pData.adblockOverlayEnabled","0"],["removeAttribute","onclick","a[href][onclick^=\"window.open\"]","complete"],["stopListener","click","overlay"],["stopCanvas","2d"],["stopWindows","shutterstock.com"],["stopScript","document.getElementsByClassName","wp-ad"],["answerFetch","/clarity|googlesyndication/"],["stopWindows","!vidsrc."],["stopScript","clearTimeout","popundersPerIP"],["stopListener","click","openDirectLinkAd"],["replaceText","script","(self.__next_f=","[\"timeupdate\",\"durationchange\",\"ended\",\"enterpictureinpicture\",\"leavepictureinpicture\",\"loadeddata\",\"loadedmetadata\",\"loadstart\",\"pause\",\"play\",\"playing\",\"ratechange\",\"resize\",\"seeked\",\"seeking\",\"suspend\",\"volumechange\",\"waiting\"].forEach((e=>{window.addEventListener(e,(()=>{const e=document.getElementById(\"player\"),t=document.querySelector(\".plyr__time\");e.src.startsWith(\"https://i.imgur.com\")&&\"none\"===window.getComputedStyle(t).display&&(e.src=\"https://cdn.plyr.io/static/blank.mp4\",e.paused&&e.plyr.play())}))}));(self.__next_f=","sedCount","1"],["replaceText","script","/  function [a-zA-Z]{1,2}\\([a-zA-Z]{1,2},[a-zA-Z]{1,2}\\).*?\\(\\)\\{return [a-zA-Z]{1,2}\\;\\}\\;return [a-zA-Z]{1,2}\\(\\)\\;\\}/"],["stopTimeout",".adv-"],["replaceResult","atob",".length === 0",".length === 31"],["replaceText","script","/\\}\\)\\;\\s+\\(function\\(\\)\\{var .*?\\)\\;\\}\\)\\(\\)\\;\\s+\\$\\(\\\"\\#reportChapte/","}); $(\"#reportChapte"],["replaceResult","atob","window.matchMedia('(display-mode: standalone)').matches","true"],["removeXml","[breakId*=\"Roll\"]","","/content.vmap"],["replaceInFetch","/#EXT-X-KEY:METHOD=NONE\\n#EXT(?:INF:[^\\n]+|-X-DISCONTINUITY)\\n.+?(?=#EXT-X-KEY)/gms","","/media.m3u8"],["set","HTMLScriptElement.prototype.onerror","undefined"],["removeText","script","navigator.userAgent"],["stopOnWrite","showADBOverlay"],["cookie","pop","1","",""],["stopListener","click","window.open"],["stopOnRead","app_advert"],["removeText","script","/account_ad_blocker|tmaAB/"],["answerFetch","fundingchoicesmessages"],["setAttribute","frameset[rows=\"95,30,*\"]","rows","0,30,*"],["set","cns.library","true"],["replaceArgument","document.querySelectorAll","0","json:\"#app-root\"","condition","google_ads_iframe"],["removeText","script","==\"]"],["removeText","script","#adbd"],["replaceText","script","preroll_timer_current == 0 && preroll_player_called == false","true"],["replaceText","script","/^var \\w+=\\[.+/","(()=>{let e=[];document.addEventListener(\"DOMContentLoaded\",(()=>{const t=document.querySelector(\"body script\").textContent.match(/\"] = '(.*?)'/g);if(!t)return;t.forEach((t=>{const r=t.replace(/.*'(.*?)'/,\"$1\");e.push(r)}));const r=document.querySelector('.dl_button[href*=\"preview\"]').href.split(\"?\")[1];e.includes(r)&&(e=e.filter((e=>e!==r)));document.querySelectorAll(\".dl_button[href]\").forEach((t=>{t.target=\"_blank\";let r=t.cloneNode(!0);r.href=t.href.replace(/\\?.*/,`?${e[0]}`),t.after(r);let o=t.cloneNode(!0);o.href=t.href.replace(/\\?.*/,`?${e[1]}`),t.after(o)}))}))})();","sedCount","1"],["setAttribute","#firstpop","style","top: -3000px;"],["answerFetch","/ip-acl-all.php"],["set","doOpen","undefined"],["replaceText","script","/window.location.href[^?]+this[^?]+;/"],["stopScript","$","underpop"],["cookieAndReload","godbayadblock","godbayadblock"],["set","openAdBlockPopup","noopFunc"],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\": \"cors\"}"],["set","Object.prototype._adsDisabled","true"],["stopTimeout","#ad_blocker_detector"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopScript","$","blockThisUrl"],["removeText","script","/setADBFlag|cRAds|\\;break\\;case|adManager|const popup/"],["stopTimeout","location.replace","100"],["stopScript","EventTarget.prototype.addEventListener","open"],["stopTimeout","bait.remove"],["removeJson","*","rot_url"],["removeJson","*","pop_type"],["removeText","script","freestar"],["set","ga","trueFunc"],["removeText","script","onload"],["answerFetch","googlesyndication","google-ca-pub-4459622307906677"],["stopListener","click","popupInterval"],["stopWindows","/^ [-\\d]/"],["set","stoCazzo","true"],["stopScript","eval","fetchAdsScript"],["removeText","script","destroyContent"],["removeText","script","advanced_ads_check_adblocker"],["removeText","script","'hidden'"],["removeText","script","/dismissAdBlock|533092QTEErr/"],["answerXhr","url:ad/banner.gif"],["answerFetch","widgets.outbrain.com"],["stopTimeout","googlesyndication"],["stopListener","load","&&"],["stopScript","document.addEventListener","adblock"],["stopTimeout","sub"],["removeText","script","MutationObserver"],["set","uberad_mode"],["stopWindows",".php"],["stopWindows","!notunmovie"],["answerFetch","imasdk.googleapis.com"],["answerXhr","imasdk.googleapis.com"],["removeJsonInFetch","imasdk","","propsToMatch","/topaz/api"],["removeJsonInXhr","imasdk","","propsToMatch","/topaz/api"],["removeJson","results.[-].advertisement"],["answerFetch","/partners/home"],["set","Object.prototype.adOnAdBlockPreventPlayback","false"],["set","player.preroll","noopFunc"],["stopScript","setTimeout","getComputedStyle"],["stopWindows","!addons.mozilla.org"],["stopEvalIf","innerHTML"],["removeCookies","/abd/"],["stopTimeout",".adsbygoogle"],["stopInterval",".submit"],["replaceText","script","setInterval"],["removeJson","data.getFinalClickoutUrl data.sendSraBid"],["removeJsonInFetch","data.getAd","","propsToMatch","/graphql"],["removeText","script","function(error)"],["removeText","script",".onerror"],["stopTimeout","/initPops|popLite|popunder/"],["removeText","script","window.location"],["removeText","script","REDIRECT_URL"],["cookieAndReload","s","180,,4,,a"],["removeText","script","/_0x|'innerHTML'/"],["stopTimeout","._$","2000"],["stopInterval","._$","3000"],["answerFetch","pub.network"],["replaceArgument","document.getElementById","0","json:\"header\"","condition","/^[a-zA-Z]{12}$/"],["stopTimeout","/\\{[a-z]+\\(\\)\\}/"],["stopInterval",".value||"],["stopListener","visibilitychange",".value&&"],["removeText","script","!adsbygoogle.loaded"],["stopTimeout","/offsetHeight|getComputedStyle/"],["addHtml","html","<img hidden src=\"data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==\" onload=\"this.onload=null;this.remove();(()=&gt;{const W=window,toSource=Function.prototype.toString,comicKey=()=&gt;location.pathname.startsWith('/comic/')?location.pathname.slice(7).replace(/\\/+$/,''):null;let currentKey=comicKey(),active=false,value=W.TURBOPACK,propertyHooked=false,stopTimer=0,originalDescriptor,hooks=[];const restoreProperty=()=&gt;{if(!propertyHooked)return;try{if(originalDescriptor){if(Object.prototype.hasOwnProperty.call(originalDescriptor,'value'))Object.defineProperty(W,'TURBOPACK',{...originalDescriptor,value});else Object.defineProperty(W,'TURBOPACK',originalDescriptor)}else Object.defineProperty(W,'TURBOPACK',{value,writable:true,configurable:true,enumerable:true})}catch{}propertyHooked=false};const cleanup=()=&gt;{clearTimeout(stopTimer);stopTimer=0;for(const [target,originalPush,wrappedPush] of hooks){if(target.push===wrappedPush)try{target.push=originalPush}catch{}}hooks=[];restoreProperty();active=false};const scan=chunk=&gt;{if(!active||!Array.isArray(chunk))return false;for(let i=1;i&lt;chunk.length;i++){const factory=chunk[i];if(typeof factory!=='function')continue;let source='';try{source=toSource.call(factory)}catch{continue}if(!source.includes('rco-reader-opens')||!source.includes('Keeping Comics Free'))continue;const hookMatch=source.match(/\\(0,([\\w$]+)\\.useAdFree\\)\\(\\)/);if(!hookMatch)continue;const importName=hookMatch[1].replace(/[$]/g,'\\\\$&amp;');const importMatch=source.match(new RegExp(importName+'\\\\s*=\\\\s*[\\\\w$]+\\\\.i\\\\((\\\\d+)\\\\)'));if(!importMatch)continue;const adFreeModuleId=Number(importMatch[1]);chunk[i]=function(runtime,...args){if(!runtime||typeof runtime.i!=='function')return factory.call(this,runtime,...args);const originalImport=runtime.i;const patchedImport=function(moduleId){const moduleExports=originalImport.call(this,moduleId);if(moduleId!==adFreeModuleId||moduleExports==null||(typeof moduleExports!=='object'&amp;&amp;typeof moduleExports!=='function')||typeof moduleExports.useAdFree!=='function')return moduleExports;return{...moduleExports,useAdFree:()=&gt;({adFree:true,adFreeUntil:null,loading:false})}};runtime.i=patchedImport;try{return factory.call(this,runtime,...args)}finally{if(runtime.i===patchedImport)runtime.i=originalImport}};cleanup();return true}return false};const hookTarget=target=&gt;{if(!active||!target)return;if(Array.isArray(target)){for(const chunk of target){if(scan(chunk))return}}if(!active)return;const originalPush=target.push;if(typeof originalPush!=='function'||hooks.some(([seenTarget])=&gt;seenTarget===target))return;const wrappedPush=function(...chunks){for(const chunk of chunks){if(scan(chunk))break}return originalPush.apply(this,chunks)};try{target.push=wrappedPush;if(target.push===wrappedPush)hooks.push([target,originalPush,wrappedPush])}catch{}};const arm=()=&gt;{cleanup();active=true;value=W.TURBOPACK;originalDescriptor=Object.getOwnPropertyDescriptor(W,'TURBOPACK');stopTimer=setTimeout(cleanup,10000);const canHookProperty=!originalDescriptor||(originalDescriptor.configurable===true&amp;&amp;Object.prototype.hasOwnProperty.call(originalDescriptor,'value'));if(canHookProperty){try{Object.defineProperty(W,'TURBOPACK',{configurable:true,enumerable:originalDescriptor?originalDescriptor.enumerable:true,get(){return value},set(next){value=next;hookTarget(next)}});propertyHooked=true}catch{}}hookTarget(value)};const checkRoute=()=&gt;{const nextKey=comicKey();if(nextKey===currentKey)return;currentKey=nextKey;if(nextKey===null){cleanup();return}arm()};for(const methodName of ['pushState','replaceState']){const originalMethod=history[methodName];if(typeof originalMethod!=='function')continue;const wrappedMethod=function(...args){const result=originalMethod.apply(this,args);queueMicrotask(checkRoute);return result};try{history[methodName]=wrappedMethod}catch{}}addEventListener('popstate',()=&gt;queueMicrotask(checkRoute));if(currentKey!==null)arm()})();\">"],["stopAnimation","()=>e()"],["replaceText","script","const _ad","const _ad = undefined; const ad"],["editJson","..playGateQueue"],["removeJsonInFetch","playerHeadScriptSnippets","","propsToMatch","/api/config"],["removeText","script","/adBottomWrap|doubleclick/"],["stopOnRead","shaman"],["replaceText","script","/const (adsShowModeTime|hilltopDirectLinkConsentRequired) = true;/g","const $1 = false;"],["replaceText","script","/(setTimeout\\([\\s\\S]*?createElement\\('a'\\)[\\s\\S]*?\\},)\\s*\\d{4}(\\);)/","$1 0$2"],["removeText","script","protectedDomains"],["cookieAndReload","popupAdSeen","3","",""],["stopOnRead","MONETIZER101.init"],["fastTimeout","/outboundLink/"],["set","ga","noopFunc"],["set","_satellite","{}"],["replaceText","script","(function($)","(function(){const a=document.createElement(\"div\");document.documentElement.appendChild(a),setTimeout(()=>{a&&a.remove()},100)})(); (function($)"],["answerXhr","lr-ingest.io"],["set","Object.prototype.bk_addPageCtx","noopFunc"],["set","Object.prototype.bk_doJSTag","noopFunc"],["set","_gsq","{}"],["set","_gsq.push","noopFunc"],["set","_gsDevice",""],["set","Adman","{}"],["set","_satellite.track","noopFunc"],["set","gfkS2sExtension","{}"],["set","gfkS2sExtension.HTML5VODExtension","noopFunc"],["set","Origami","{}"],["set","Origami.fastclick","noopFunc"],["set","Sentry","{}"],["set","Sentry.init","noopFunc"],["set","gform.utils","noopFunc"],["set","gform.utils.trigger","noopFunc"],["set","sensorsDataAnalytic201505","{}"],["set","sensorsDataAnalytic201505.quick","noopFunc"],["set","WURFL","{}"],["replaceArgument","Object.defineProperty","1","json:\"_adsEnabled\"","condition","_adsDisabled"],["replaceText","script","document.querySelectorAll","window.addEventListener(\"load\",()=>{if(!document.querySelector(\"section[class^='ShowComicViewer-module-scss-module']\")){return;}const script=document.createElement(\"script\");script.src=\"https://cdn.viafoura.net/entry/index.js\";document.head.appendChild(script)});document.querySelectorAll"],["set","Osano","{}"],["set","Osano.cm","{}"],["set","Osano.cm.addEventListener","noopFunc"],["set","Osano.cm.removeEventListener","noopFunc"],["set","Sentry.configureScope","noopFunc"],["set","Object.prototype.componentInScreen","noopFunc"],["replaceText","script","/U1gLsd=rc8nRpC\\[0x21\\]/g","U1gLsd=!0x1","sedCount","1"],["stopScript","Math.random","parseInt(localStorage['\\x"],["answerXhr","/fd/ls/lsp.aspx"],["replaceText","script","function processEmbImg","location.pathname.startsWith(\"/search\")&&(document.querySelector(\"ol#b_results > li.b_algo > .b_title > h2 > a[id][ads]\")||window.addEventListener(\"scroll\",(()=>{for(const t of Object.keys(window).sort())\"function\"==typeof window[t]&&/^[a-z]+$/.test(t)&&document.querySelector(\"ol#b_results > li.b_algo > .b_title > h2 > a#\"+t)?.setAttribute?.(\"ads\",\"\")})));function processEmbImg","sedCount","1"],["replaceText","script","//tele();","telek3();"],["replaceText","script","/!\\(Object\\.values.*?return false;/g"],["replaceText","script","/[a-z]+\\(\\) &&/","!0&&"],["removeText","script","location.reload"],["answerFetch","%22vt%22"],["removeJson","html"],["stopInnerHtml"],["stopCall","DOMParser.prototype.parseFromString","\"/<[Aa]/\""],["answerFetch","method:POST"],["removeText","script","/adsby|console|data-ad|modal|requestAnimationFrame|srcdoc|tagName|text\\/html|userAgent|visibility|zucks|^[\\S\\s]{3200,}$|\\\\u00|ブロッカ/"],["stopScript","String.prototype.toLowerCase","Contract"],["removeText","script","randomUUID"],["stopEvalIf","tigervip2"],["replaceArgument","String.prototype.includes","0","undefined","condition","/^checkout$/"],["stopScript","WebSocket","event.data"],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["stopScript","document.createElement","__apNoHold"],["stopScript","document.getElementsByTagName",".pubads"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["removeText","script","\"data-adm-url\""],["removeText","script","\"v4ac1eiZr0\""],["removeText","script","admiral"],["stopScript","document.createElement","keen-tracking"],["answerFetch","stella"],["answerXhr","stella"],["stopOnRead","_oEa"],["stopOnWrite","ADMITAD"],["removeText","script","/join\\(\\'\\'\\)/"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["stopEvalIf","/07c225f3\\.online|content-loader\\.com|css-load\\.com|html-load\\.com/"],["straightenLinks","a[href^=\"https://www.linkedin.com/redir/redirect?url=http\"]","?url"],["answerXhr","log-sdk.ksapisrv.com/rest/wd/common/log/collect method:POST"],["local","segmentDeviceId","$remove$"],["straightenLinks","body a[href^=\"/rebates/welcome?url=http\"]","?url"],["straightenLinks","a[href*=\"bing.com/ck/a\"]","?u /^a1(.*)$/ -base64"],["straightenLinks","a[href^=\"https://click.linksynergy.com/\"][href*=\"link?id=\"][href*=\"&murl=http\"]","?murl"],["straightenLinks","a[href^=\"/vp/player/to/?u=http\"], a[href^=\"/vp/download/goto/?u=http\"]","?u"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","a[href^=\"https://click.linksynergy.com/deeplink?id=\"][href*=\"&murl=http\"]","?murl"],["straightenLinks","a[href^=\"http://www.jdoqocy.com/click-\"][href*=\"?URL=http\"]","?URL"],["straightenLinks","a[href^=\"https://track.adtraction.com/t/t?\"][href*=\"&url=http\"]","?url"],["straightenLinks","a[href*=\".justwatch.com/a?\"][href*=\"&r=http\"]","?r"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","body a[href*=\"/Proxy.ashx?\"][href*=\"GR_URL=http\"]","?GR_URL"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"ued=http\"]","?ued"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"p=http\"]","?p"],["straightenLinks","body a[rel=\"sponsored nofollow\"][href^=\"https://fsx.i-run.fr/?\"][href*=\"redir=http\"]","?redir"],["straightenLinks","body a[rel=\"sponsored nofollow\"][href*=\".tradeinn.com/ts/\"][href*=\"trg=http\"]","?trg"],["straightenLinks","body a[href^=\"/ExternalLinkRedirect?\"][href*=\"url=http\"]","?url"],["stopListener","","redirect"],["straightenLinks","body a[href^=\"https://ref.gamer.com.tw/redir.php?url=http\"]","?url"],["straightenLinks","body a[href^=\"https://www.landian.news/go?url=http\"]","?url"],["straightenLinks","body a[href^=\"https://link.zhihu.com/?target=http\"]","?target"],["removeCookies","realm.cookiesAndJavascript"],["removeJson","dataLayer.trackingId user.trackingId"],["removeCookies","MicrosoftApplicationsTelemetryDeviceId","when","scroll keydown"],["removeCookies","_boundless_tracking_id"],["removeCookies","/_shopify_(y|sa_)/","when","scroll keydown"],["removeCookies","/^_pubcid/","when","scroll keydown"],["local","etx-settings","$remove$"],["removeCookies","_pkc","when","scroll keydown"],["local","RC_PLAYER_USER_ID","$remove$"],["removeCookies","/articlesRead|previousPage/"],["answerXhr","analytics/bulk-pixel"],["removeText","script","vglnk"],["replaceInFetch","/#rcmrclid=[a-zA-Z0-9]+/g","","rcm.rambler.ru"],["removeCookies","ahoy_visitor"],["removeCookies","ahoy_visit"],["session","nxt_is_incognito","false"],["answerFetch","method:POST body:zaraz"],["removeCookies","/^_pk_/"],["removeAttribute","onclick","a[onclick=\"fire_download_click_tracking();\"]","complete"],["local","/^avoinspector/","$remove$"],["stopOnWrite","ftr__startScriptLoad"],["answerFetch","url:/undefined method:POST"],["answerXhr","body:pageview method:POST"],["answerXhr","svc.webex.com/metrics"],["stopOnRead","miner"],["answerXhr","/(trace|beacon)\\.qq\\.com/"],["removeText","script","sendFakeRequest"],["stopTimeout","_startBeaconSending"],["answerFetch","litix.io"]],"sites":{"sport1.de":[0,269,271],"vaughn.live":[1,901],"zeenews.india.com":[2],"gadgetbond.com":[2],"cosmicapp.co":[2],"newstopics.in":[2],"edumailfree.com":[2],"hyperosthemes.org":[2],"bigtitsxxxsex.com":[3,26,64],"bigcockfreetube.com":[3,115],"bigdickwishes.com":[3,115],"hd-analporn.com":[3,115],"modporntube.com":[3,115],"pussytubeebony.com":[3,115],"444.coffee":[3],"tubexxxone.com":[3,115],"entertubeporn.com":[3,115],"onlinegrannyporn.com":[3,115],"callfuck.com":[3,115],"tourporno.com":[3,115],"girlssexxxx.com":[3,115],"goxxxvideos.com":[3,115],"hqamateurtubes.com":[3,115],"momstube-porn.com":[3,115],"neatpornodot.com":[3,115],"tubehqxxx.com":[3,115],"nakedbbw-sex.com":[3,115],"pornclipshub.com":[3,115],"sweetadult-tube.com":[3,115],"aranzulla.it":[4],"irresistiblepets.net":[5],"julieseatsandtreats.com":[5],"mommybunch.com":[5],"onetimethrough.com":[5],"barefeetonthedashboard.com":[5,200,201],"foreverconscious.com":[5,200,201],"getdatgadget.com":[5,200,201],"tinyqualityhomes.org":[5,200,201],"damndelicious.net":[5,394,713,813],"universegunz.net":[6],"voxfm.pl":[6],"hdbox.ws":[7],"todopolicia.com":[7],"downloadr.in":[7,529],"cryptomonitor.in":[7],"tamarindoyam.com":[7],"jeep-cj.com":[7,552],"ssdtop.com":[7],"iptvapps.net":[7],"null-scripts.net":[7],"darkwanderer.net":[7],"freepatternsarea.com":[7],"jipinsoft.com":[7],"bizdustry.com":[7],"cyclingnews.com":[8,354,356,384,789,790],"democratandchronicle.com":[8,340],"esgentside.com":[8],"ft.com":[8],"gala.de":[8,269],"metabomb.net":[8],"pennlive.com":[8,196,327,330,844,845,846],"programme.tv":[8,354,356,382],"etonline.com":[8,211],"bilan.ch":[8],"srt.am":[9,44,54,273],"planetfools.com":[9],"short.pe":[9,26,57,75,76,77,78,79,286],"gtaall.com":[9,110],"modsbase.com":[9,360],"gamer.com.tw":[10,882],"anime4i.vip":[11,273],"eurekaddl.baby":[11],"euro2024direct.ru":[11,166,661],"eztvx.to":[11],"kenitv.me":[11,143],"mlbbite.net":[11],"mlbstreams.ai":[11],"pooembed.eu":[11,26,907],"ppv.to":[11],"restlessouter.net":[11],"socceronline.me":[11],"nypost.com":[12,327,329,471,472,845,886],"tvline.com":[12,330,354,355,356,374,394,846],"essen-und-trinken.de":[13,269],"eurogamer.it":[13],"opisanie-kartin.com":[14],"pornproxy.app":[14,26],"yourlust.com":[15,62],"losporn.org":[15,26,868],"vintageporntubes.com":[15,62,84],"breedingmoms.com":[15],"youngleak.com":[15,62,84,279],"j.gs":[16],"handelsblatt.com":[17],"la7.it":[18],"mitly.us":[19,28,47,52,59,273],"topvideosgay.com":[19,273],"semawur.com":[19,220],"pornhubdeutsch.net":[19,62,282],"pornoente.tv":[19,62,282,487],"pornotommy.com":[19,62,282],"pornovideos-hd.com":[19,62,282],"xhamsterdeutsch.xyz":[19,62,282],"deepfakeporn.net":[19],"fseries.org":[19],"gamefast.org":[19],"hindisite.net":[19],"macsite.info":[19],"moviesite.app":[19],"pdfsite.net":[19],"siteapk.net":[19],"sitekeys.net":[19],"sitepdf.com":[19],"kingofdown.com":[20],"quelleestladifference.fr":[20],"zwergenstadt.com":[20],"itdmusics.com":[20,127,273],"hesgoal-live.io":[20],"9to5google.com":[21,793],"9to5mac.com":[21,793],"pornkino.cc":[22,26,868],"pornwatch.ws":[22,26,868],"watchfreexxx.pw":[22,26],"watchxxxfree.pw":[22,26,868],"xtapes.me":[22,26,868],"manga18fx.com":[22,84,480],"gaypornmasters.com":[23,273],"doujinnote.com":[23],"entano.jp":[23],"miaandme.org":[23],"sakpot.com":[23],"gadgetguideonline.com":[23],"lazytranslations.com":[23],"burakgoc.com":[23],"firefaucet.win":[24,206],"odkrywamyzakryte.com":[24],"battleboats.io":[24,145],"golfdigest.com":[24,327,329,843],"newyorker.com":[24,455,840,841],"vogue.com":[24,904],"dailyuploads.net":[25,26,273],"hardgif.com":[25,743],"nsfwmonster.com":[25,62,743],"cloudvideo.tv":[26,102,143,163,285,295],"nonktube.com":[26,48],"xanimeporn.com":[26,273,275],"141jav.com":[26,268,294,304],"mdy48tn97.com":[26,273],"smplace.com":[26,51,273],"ds2play.com":[26,30,166,401,402,403],"vide0.net":[26,30,292,401,402,403],"bryantenunder.com":[26,70,234,404],"claireguessthousand.com":[26,70,234,404],"heatherwholeinvolve.com":[26,70,234,404],"jamesbornmain.com":[26,70,234,404],"johnbeyondnation.com":[26,70,234,404],"johnfullwonder.com":[26,70,234,404],"juliewomanwish.com":[26,70,234,404],"katherineschoolphone.com":[26,70,234,404],"lindalastattack.com":[26,70,234,404],"maryspecialwatch.com":[26,70,234,404],"teresapoliticallearn.com":[26,70,234,404],"javggvideo.xyz":[26,147,406,407],"turbocloud.xyz":[26,147,406,407],"mdfx9dc8n.net":[26,273,408],"tapeadvertisement.com":[26,32,166,285,409,410,411],"embedrise.com":[26],"pandamovies.org":[26,71,868],"komikdewasa.art":[26,422,423],"ohentai.org":[26],"foxtube.com":[26],"xxx-videos.org":[26,39,84],"maxtubeporn.net":[26,84],"hd44.com":[26],"desitab69.sextgem.com":[26],"pussy.org":[26],"convert2mp3.cx":[26],"clk.asia":[26,47,192],"mrgay.com":[26,56],"f16px.com":[26,292,554,650],"infinitehentai.com":[26],"woffxxx.com":[26],"uberhumor.com":[26],"watchonlyfoolsandhorses.com":[26],"watchlostonline.net":[26,273],"hentaikai.com":[26,582],"reshare.pm":[26,273],"vidello.net":[26,596],"embedgram.com":[26],"steamcrackedgames.com":[26],"moviesapi.club":[26,96,165,610],"solution-hub.com":[26],"hlsplayer.top":[26],"tainio-mania.online":[26,102,632],"javguard.xyz":[26],"metrolagu.cam":[26,96],"kokostream.net":[26],"byseraguci.com":[26,292,650],"mdplay.top":[26,292,650],"ystream.id":[26,292,650],"mmsmaza.com":[26],"webxmaza.com":[26],"videocdnal24.xyz":[26],"nunflix.org":[26],"a-b-f-dd-aa-bb-ccyh5my.fun":[26,515],"mangakakalove.com":[26],"djmaza.my":[26,273],"viralpedia.pro":[26],"wikwiki.cv":[26],"manhuarmtl.com":[26,71],"anigo.to":[26],"walftech.com":[26,777],"rmdown.com":[27],"advantien.com":[29,323],"grsprotection.com":[29,323],"inmatesearchidaho.com":[29,323],"onehack.us":[29,254,313,323],"privatenudes.com":[29,323],"rangerboard.com":[29,235],"stringreveals.com":[29],"gsmhamza.com":[29],"9animes.ru":[29],"animefever.cc":[29],"animedao.com.ru":[29],"cupra.forum":[29,230],"smartworld.it":[29,329],"mlbstream.tv":[30],"dirtyporn.cc":[30,81,84],"pornonline.cc":[30,81,84],"videoxxx.cc":[30,81,84],"xxxonlinefree.com":[30,81],"lovefap.com":[30],"mommysucks.com":[30],"sexavgo.com":[30],"uporn.icu":[30,84],"sexgayplus.com":[30],"cooksinfo.com":[31],"embedsports.top":[32,301],"visualnewshub.com":[32,193,414],"total-sportek.to":[33],"yourporngod.com":[34,60,61],"letmejerk3.com":[35,38],"brstej.com":[35],"topwwnews.com":[35],"icelz.to":[36],"streamtp1.com":[36],"tennisonline.me":[36,166,301],"imgwallet.com":[37,38,39,40,41,42,43],"imgadult.com":[38,39,40,41,42,43],"alphaporno.com":[38,89,566],"pornojenny.net":[38,280,281],"consoletarget.com":[39],"moozpussy.com":[39],"gamesofdesire.com":[39],"hentaipins.com":[39,84,418,475],"mysexgames.com":[39,478],"xcity.org":[39,527],"asianlbfm.net":[39],"photos-public-domain.com":[45],"deltabit.co":[46,273],"suanoticia.online":[46],"arkadium.com":[46,400],"thingiverse.com":[46,354,376],"link.turkdown.com":[47],"za.gl":[47,156,157,158,159,160,161],"myad.biz":[47],"shortx.net":[47,91],"c2g.at":[47,431],"exego.app":[47,622],"xxmovz.com":[48],"thatav.net":[48,84],"xsober.com":[48],"dirtyfox.net":[48,84],"mult34.com":[48],"freehdinterracialporn.in":[48],"older-mature.net":[49],"sexemix.com":[50,545],"toyoheadquarters.com":[51],"worldsex.com":[51,84,110],"daftporn.com":[51],"18-teen-porn.com":[51],"uporno.xxx":[51],"ultrateenporn.com":[51],"al4a.com":[51,84],"porntb.com":[51],"sexbox.online":[51],"freexmovs.com":[51],"erofus.com":[51],"slutdump.com":[51,214],"absolutube.com":[51],"szexkepek.net":[51],"erogen.su":[51],"majalahpendidikan.com":[52],"arabianbusiness.com":[52],"blasianluvforever.com":[52],"iade.com":[52],"smallpocketlibrary.com":[52],"smutr.com":[53,60,207],"memoriadatv.com":[54],"quizlet.com":[54,501,502,503],"footybite.to":[55,166,285],"turkdown.com":[57],"novostrong.com":[57],"cloudgallery.net":[57,77],"vidload.net":[57],"rawmanga.top":[57],"cycraracing.com":[58],"dahh.net":[58],"dlhe-videa.sk":[58],"shtab.su":[58],"camfox.com":[60],"theporngod.com":[60,61,274],"darknessporn.com":[62,84,630],"tubator.com":[62],"justthegays.tv":[63],"mangayy.org":[63],"ceesty.com":[65,66,67],"clix4btc.com":[68],"laradiobbs.net":[68],"cinemaxxl.de":[68],"business-standard.com":[68,428,716],"onlinetv.planetfools.com":[69],"freeplayervideo.com":[70,191,405],"nazarickol.com":[70,191,405],"3d-porn.org":[71],"areabokep.com":[71],"bookfrom.net":[71],"gdrivelatinohd.net":[71,166,285,292],"javup.org":[71,417],"jojolandsmanga.com":[71,84,292],"mmsbee27.com":[71,298,762],"raw1001.net":[71],"rawkuro.net":[71],"rentry.co":[71],"shemaleup.net":[71,417],"taboodude.com":[71],"xhamster.fm":[71,418],"xmegadrive.com":[71,84,87,298],"pornhost.com":[72,74],"gadgets.es":[73,473],"pixbryexa.sbs":[77,308,309],"pixbkghxa.sbs":[77,308,309],"picbcxvxa.sbs":[77,308,309],"imgbncvnv.sbs":[77,308,309],"pictryhab.shop":[77,308,309],"pixdfdjkkr.shop":[77,308,309],"picxnkjkhdf.sbs":[77,308,309],"taodung.com":[80],"videosection.com":[81],"pornky.com":[81],"desixxxtube.org":[81],"pmvhaven.com":[81],"javfor.tv":[82],"mgnet.xyz":[82,505,506,507,508],"rubystm.com":[83,298,404,692],"hardcoreluv.com":[84],"8muses.xxx":[84],"allpussynow.com":[84],"annoncesescorts.com":[84],"assesphoto.com":[84],"belloporno.com":[84],"blackmaturevideos.com":[84],"blowjobamateur.net":[84],"comicspornos.com":[84],"czechsex.net":[84],"dirtygangbangs.com":[84],"eroxxx.us":[84,273],"everysextube.com":[84],"fatblackmatures.com":[84],"finderporn.com":[84,476],"freefatpornmovies.com":[84],"gayxxxtube.net":[84],"girlnude.link":[84],"hanime24.com":[84],"hdtubesex.net":[84],"hentai.tv":[84,626],"hentaiblue.net":[84],"hentaibrasil.info":[84],"herexxx.com":[84],"hit-erotic.com":[84],"hotgirl.biz":[84],"hotgirlhub.com":[84],"ibbs.pro":[84],"javbull.tv":[84],"javdoge.com":[84],"javhdporn.net":[84,462],"javpro.cc":[84],"javraveclub.com":[84],"javroi.com":[84],"javsex.guru":[84],"javsexfree.com":[84],"javxxxporn.com":[84],"justtoysnoboys.com":[84],"krx18.com":[84,298,313,424,429,652],"leaktube.net":[84],"mangadna.com":[84,287],"mangaonline.fun":[84],"mangas-origines.fr":[84],"maturepornphoto.com":[84],"meetimgz.com":[84],"myyouporn.com":[84,273],"nocfsb.com":[84,313],"onepiece-manga-online.net":[84],"onlinepornushka.com":[84],"onlinesextube.com":[84],"onlygangbang.com":[84],"orgasmatrix.com":[84],"otakuporn.com":[84],"petitegirlsnude.com":[84],"pornchimp.com":[84],"porngirlstube.com":[84],"pornken.com":[84],"pornmoms.org":[84],"pornmonde.com":[84],"porno-porno.net":[84],"pornrusskoe.com":[84],"porntry.com":[84],"povaddict.com":[84],"qcock.com":[84],"randomarchive.com":[84],"redgay.net":[84],"rphangx.net":[84],"rule34.jp.net":[84],"russkoevideoonline.com":[84],"teenpornjpg.com":[84],"thotsbay.tv":[84],"tokyomotion.com":[84,474],"tomb-raider-king.com":[84],"topjav.tv":[84],"torrent-pirat.com":[84],"trannylibrary.com":[84],"trannyxxxtube.net":[84],"truyenhentai18.net":[84],"tubegaytube.com":[84],"tuberzporn.com":[84],"ultraten.net":[84,273],"verhentai.top":[84],"xforum.live":[84],"xnxx-downloader.net":[84],"xpornzo.com":[84],"xsportshd.com":[84],"xvideis.cc":[84],"xxxlesvianas.com":[84],"xxxtor.com":[84],"ma-x.org":[85],"ddwloclawek.pl":[85,568,569],"films5k.com":[86,234],"mavavid.com":[86],"vidhidevip.com":[86],"bravoerotica.net":[87,209],"analdin.com":[87,209],"birdsandblooms.com":[88,335,843],"mp3fy.com":[90],"lebensmittelpraxis.de":[90],"turkleech.com":[90],"pastepvp.org":[92],"programasvirtualespc.net":[92],"mathdf.com":[93],"fantasiku.com":[94],"sieutamphim.me":[94,439],"mangafire.to":[94,649,769,770],"tv.bdix.app":[94,653],"tukoz.com":[94,673,674],"netplayz.ru":[94,693],"bokepsin.in.net":[94,298],"multiup.io":[94,441,758,759],"greekfun.net":[94],"asmwall.com":[95],"programmingeeksclub.com":[96,586],"educationbluesky.com":[96],"hotkitchenbag.com":[96],"mathsstudio.com":[96],"thewebsitesbridge.com":[96],"xn--31byd1i.net":[96],"moto.it":[96],"toolxox.com":[96,399],"winlator.com":[96],"sabornutritivo.com":[96],"dichvureviewmap.com":[96],"androidpolice.com":[96,343,344,522,894],"gamerant.com":[96,327,343,344,522,846],"thetravel.com":[96,522],"topspeed.com":[96,327,522,846],"dailyboulder.com":[96],"codingshiksha.com":[97],"farmeramania.de":[98],"theralphretort.com":[99],"pianokafe.com":[99],"aalah.me":[99],"ambonkita.com":[99],"bintangplus.com":[99],"bitco.world":[99],"techacrobat.com":[99,313],"mongri.net":[99],"playretrogames.com":[100],"yomucomics.com":[101,712],"gamebrew.org":[103],"mammaebambini.it":[103],"lifestyle.bg":[103,504,618,619],"news.bg":[103,428,465,504,618,619,620,621],"denverbroncos.com":[103],"cinehd.app":[103,311],"paktech2.com":[104,662],"vixenless.com":[105],"bestialitytaboo.tv":[106],"zootube1.com":[107,108,109],"jizzbunker.com":[110,152,162,169],"camwhoresbay.com":[111],"ievaphone.com":[112],"alimaniac.com":[113],"dailyfreebits.com":[114],"sheamateur.com":[116],"gochyu.com":[117],"intest.tv":[118],"pidlio.com":[118],"aimasummd.blog.fc2.com":[118],"dokuo666.blog98.fc2.com":[118],"metamani.blog15.fc2.com":[118],"newssokuhou666.blog.fc2.com":[118],"touhoudougamatome.blog.fc2.com":[118],"youkaiwatch2345.blog.fc2.com":[118],"akw.cam":[118],"insidenova.com":[119],"leitesculinaria.com":[119,129,393],"siliconera.com":[119,327,844],"gioialive.it":[120],"moviejones.de":[121,269],"donnaglamour.it":[122],"dailybulletin.com":[123,900],"eastbaytimes.com":[123,900],"mercurynews.com":[123,900],"mangalek.com":[124],"gisarea.com":[125],"marie-claire.es":[126],"gamezhero.com":[126],"anhdep24.com":[127],"akumanimes.com":[127],"hentaiseason.com":[127,316,317],"allpremium.net":[127],"hayatarehber.com":[127],"dktechnicalmate.com":[127,263,583,584],"trigonevo.com":[127,326],"innateblogger.com":[128],"negyzetmeterarak.hu":[128],"namemc.com":[130,131,354,360,371],"camgirlfap.com":[132,283],"emailnator.com":[133],"googleapis.com.do":[134],"timesnowmarathi.com":[135,497],"tsubasa.im":[136],"homebooster.de":[137],"creativebusybee.com":[138],"syracusefan.com":[139],"wrzesnia.info.pl":[140],"noor-book.com":[140],"haloursynow.pl":[140],"fplstatistics.com":[140,658],"vide-greniers.org":[140],"canaltdt.es":[141,313],"blograffo.net":[142],"megaup.net":[143],"neodrive.xyz":[143],"wikifeet.com":[144],"stiletv.it":[146],"morganhillwebcam.com":[148],"nyharborwebcam.com":[148],"paradiseislandcam.com":[148],"portnassauwebcam.com":[148],"badasshardcore.com":[148],"otakukan.com":[148,210],"theglobeandmail.com":[149],"allmomsex.com":[150,151],"allnewindianporn.com":[150,151],"animefuckmovies.com":[150,151],"exteenporn.com":[150,151],"fineasiansex.com":[150,151],"fuck-xnxx.com":[150,151],"golderotica.com":[150,151],"hdvintagetube.com":[150,151],"hentaisexuality.com":[150,151],"hotjapaneseshows.com":[150,151],"hotmilfs.pro":[150,151],"japanesetube.video":[150,151],"japanesexxxporn.com":[150,151],"lingeriefuckvideo.com":[150,151],"megajapanesesex.com":[150,151],"newjapanesexxx.com":[150,151],"realmomsex.com":[150,151],"teensexass.com":[150,151],"xmovie.pro":[150,151],"xxxanimemovies.com":[150,151],"xxxretrofuck.com":[150,151],"xxxsexyjapanese.com":[150,151],"hentai-moon.com":[153,283,284],"cekip.site":[154],"generate.plus":[155],"empire-anime.com":[161,601,602,603,604,605,606],"empire-streamz.fr":[161,601,602,603,604,605,606],"jemontremasextape.com":[164],"6hiidude.gold":[166,167],"anihdplay.com":[166],"explorosity.net":[166],"flashsports.org":[166],"flybid.net":[166],"globalstreams.xyz":[166,285],"hexload.com":[166,292],"itopmusic.com":[166,313],"japscan.lol":[166,593],"ligaset.com":[166,313],"likemanga.io":[166],"linkedmoviehub.top":[166],"lrepacks.net":[166,292],"mcrypto.club":[166],"medeberiyas.com":[166],"netfilmes.org":[166],"oii.io":[166,285],"repack-games.com":[166,322,694],"shinden.pl":[166,273,444],"shoot-yalla.live":[166],"tnhitsda.net":[166],"topcartoons.tv":[166],"trendytalker.com":[166,273],"tvfutbol.info":[166],"elespanol.com":[168],"porndex.com":[170],"me-encantas.com":[171,172,173],"todoandroid.live":[171,172,173],"audiofanzine.com":[174],"plugincrack.com":[175],"4shared.com":[176,286],"cambro.tv":[177,178,179,180],"tobys.dk":[181],"cinema.de":[182,269],"go.bucketforms.com":[183],"modelisme.com":[184],"m.kuku.lu":[185],"your-daily-girl.com":[186],"hackingwithreact.com":[187],"itechfever.com":[188],"cryptojunkie.net":[188],"sharing.wtf":[188,663,664],"shrib.com":[189],"sctoon.net":[190],"dayoftheweek.org":[192],"quicasting.it":[192],"vviruslove.com":[192],"csgo-ranks.com":[192],"adeth.cc":[192],"hugo3c.tw":[192],"streamshunters.eu":[193,715],"viz.com":[194],"bezpolitickekorektnosti.cz":[195],"topito.com":[197],"configspc.com":[198],"dotadostube.com":[199],"newzjunky.com":[199],"l2crypt.com":[199],"superdeporte.es":[202,740],"webcamsdolls.com":[203],"adsy.pw":[203,208,313,561],"nirjonmela.com":[204],"textograto.com":[205],"fattelodasolo.it":[208,313],"medeberiya1.com":[208,313],"sevenst.us":[208,219],"kendam.com":[211],"synonyms.com":[211],"motohigh.pl":[212],"creditcardrush.com":[213],"platinporno.com":[214],"technews.tw":[215],"news-herald.com":[216,900],"imageshimage.com":[217],"theouterhaven.net":[218],"guncelkaynak.com":[218],"inwepo.co":[219],"7daystodiemods.com":[219],"questloops.com":[219,313],"auburntigers.com":[221],"dartmouthsports.com":[221],"goblueraiders.com":[221],"goetbutigers.com":[221],"gogriffs.com":[221],"gomarquette.com":[221],"gopsusports.com":[221],"goterriers.com":[221],"huskers.com":[221],"lrtrojans.com":[221],"owlsports.com":[221],"siusalukis.com":[221],"soonersports.com":[221],"unipanthers.com":[221],"woffordterriers.com":[221],"goblackbears.com":[221],"golightsgo.com":[221],"quinnipiacbobcats.com":[221],"utepminermaniacs.com":[221],"atlantichockeyonline.com":[221],"drakerelays.org":[221],"emugameday.com":[221],"ksuowls.com":[221],"mascac.org":[221],"niu-pack.com":[221],"rmacsports.org":[221],"gobadgers.ca":[221],"lopers.com":[221],"principiaathletics.com":[221],"uwlathletics.com":[221],"csurams.com":[221],"georgiadogs.com":[221],"goheels.com":[221],"insidekstatesports.com":[221],"insidekstatesports.info":[221],"k-stateathletics.com":[221],"k-statefootball.org":[221],"kstatefootball.net":[221],"kstatesports.com":[221],"tricksplit.io":[221],"minutemirror.com.pk":[222],"techybuff.com":[222],"player4me.online":[223,415],"zeroupload.com":[224],"eracast.cc":[224],"tapetus.pl":[225,442],"techilife.com":[226],"welt.de":[227,229,269,271,354,356,360,369,371,390,391,530,854,855,856,857,858,859],"player.rtl2.de":[228],"turbo1.co":[230],"cracking-dz.com":[231],"doofree88.com":[232],"gazzetta.it":[233],"sieutamphim.org":[234],"bmw-scooters.com":[235],"admiregirls.su":[235],"negumo.com":[236],"eletronicabr.com":[237],"games.wkb.jp":[238,239],"senimovie.co":[240],"shop123.com.tw":[241],"t-rocforum.de":[242],"persianhive.com":[243],"stickers.gg":[243],"kalileaks.com":[243],"kiemlua.com":[244,313,453],"deckbandit.com":[245],"blackmod.net":[245],"grid.id":[246],"51bonusrummy.in":[247,298],"nowiny24.pl":[248],"stronakobiet.pl":[248,336],"onemanhua.com":[249,250],"onlinetutorium.com":[251],"gomaainfo.com":[251],"uplod.net":[252],"forexforum.co":[253],"thapcam.net":[254],"tiz-cycling-live.io":[255],"5flix.top":[256,257],"pistona.xyz":[256,257],"trade2win.com":[258],"sportstream.live":[259],"semuanyabola.com":[260],"dev2qa.com":[260],"hokej.net":[261],"chietitoday.it":[262],"ilpiacenza.it":[262],"modenatoday.it":[262],"qpython.club":[263],"ludigames.com":[264],"sqlserveregitimleri.com":[265],"jugomobile.com":[265],"tryvaga.com":[266],"moviesubtitles.click":[267],"4-liga.com":[269],"astronews.com":[269],"autopixx.de":[269],"az-online.de":[269],"berliner-kurier.de":[269],"boerse-online.de":[269],"boersennews.de":[269,271],"dieblaue24.com":[269],"e-mountainbike.com":[269],"echo-online.de":[269],"football365.fr":[269],"frankfurter-wochenblatt.de":[269],"gebrauchtwagen.at":[269],"giessener-anzeiger.de":[269],"gut-erklaert.de":[269,271],"harzkurier.de":[269],"hausgarten.net":[269],"haustec.de":[269],"hofheimer-zeitung.de":[269],"immobilienscout24.de":[269],"ingame.de":[269],"kreiszeitung.de":[269],"lauterbacher-anzeiger.de":[269],"levif.be":[269],"likemag.com":[269],"linux-community.de":[269],"live.vodafone.de":[269],"ln-online.de":[269],"main-spitze.de":[269],"moin.de":[269,354,360,854,855,856,857,858,859],"nicknight.de":[269],"nl.hardware.info":[269],"nnn.de":[269],"pons.com":[269,354,360,369],"radio.se":[269],"rennrad-news.de":[269],"safelist.eu":[269],"shz.de":[269],"svz.de":[269],"trend.at":[269],"weihnachts-filme.com":[269],"weltfussball.at":[269,271],"windows-7-forum.net":[269],"wn.de":[269],"wolfsburger-nachrichten.de":[269],"techadvisor.com":[270,334],"watson.de":[271],"writerscafe.org":[272],"thelibertydaily.com":[272],"rightwingnews.com":[272],"amateurblog.tv":[273,298],"anhsexjav.xyz":[273],"animelek.me":[273],"avcrempie.com":[273],"b9good.co":[273],"blackcockadventure.com":[273],"bobsvagene.club":[273],"brilian-news.id":[273],"coins100s.fun":[273],"crespomods.com":[273],"daughtertraining.com":[273],"doodskin.lat":[273],"dphunters.mom":[273],"egygost.com":[273],"erovoice.us":[273],"everia.club":[273,276,278],"filmnudes.com":[273],"gravureblog.tv":[273,298],"hotgranny.live":[273],"hotmama.live":[273],"hqcelebcorner.net":[273],"koora-online.live":[273],"latinomegahd.net":[273],"masahub.net":[273],"moviewatch.com.pk":[273],"nicesss.com":[273],"novamovie.net":[273,287],"okanime.xyz":[273],"on9.stream":[273],"pornd.pro":[273,306],"porndish.com":[273],"pornobr.ninja":[273],"pornxday.com":[273],"portaldasnovinhas.shop":[273],"qiqitvx84.shop":[273],"roporno.info":[273],"rumahbokep-id.com":[273],"shahhid4u.cam":[273],"skidrowcpy.com":[273],"smallencode.me":[273],"socialblog.tv":[273,298],"speedporn.net":[273,298,868],"starblog.tv":[273,298],"thepiratebay10.info":[273],"ufcfight.online":[273],"videostreaming.rocks":[273],"visifilmai.org":[273],"viveseries.com":[273],"watchelementaryonline.com":[273],"wqstreams.tk":[273],"xblog.tv":[273,298],"xxxwebdlxxx.top":[273,287],"lulust.com":[273,277,412,413],"m-hentai.net":[275],"redwap2.com":[275],"ver-comics-porno.com":[275],"saint2.cr":[277],"yogranny.com":[279],"nowmetv.net":[285],"rssing.com":[285],"viralitytoday.com":[285,288],"vpcxz19p.xyz":[285],"woxikon.in":[285],"bdcraft.net":[286],"biqle.com":[286],"ur-files.com":[286],"watchtrailerparkboys.com":[286],"animeworld.tv":[287],"baramjak.com":[287],"bclikeqt.com":[287],"comofuncionaque.com":[287],"filme-bune.biz":[287],"kstorymedia.com":[287,288],"lookmoviess.com":[287],"pelismart.com":[287],"talaba.su":[287,288],"thripy.com":[287,288],"anavidz.com":[288],"anime-sanka.com":[288],"asianwatch.net":[288],"bhplay.me":[288],"bx-zone.com":[288],"cima100fm.com":[288],"hentaizm.fun":[288],"ilinks.in":[288],"insurancebillpayment.net":[288],"mobdropro.com":[288],"moviewr.com":[288],"mp3fromyou.tube":[288],"networklovers.com":[288],"paidnaija.com":[288],"putingfilm.com":[288],"quiltfusion.com":[288],"roms-hub.com":[288],"serienstream.to":[288],"showbizbites.com":[288],"thelosmovies.com":[288],"uptoimage.com":[288],"vf-film.net":[288],"vibehubs.com":[288,479],"anonymous-links.com":[289],"modapkfile.com":[289],"nbaup.live":[289],"q1-tdsge.com":[289],"kmo.to":[290,607],"sexphimhd.net":[290],"direct-cloud.me":[291],"goved.org":[291],"ate60vs7zcjhsjo5qgv8.com":[292,679],"cuevana.pro":[292],"eternalmangas.org":[292],"fastdownload.top":[292],"jxoplay.xyz":[292,911],"reviewrate.net":[292],"streamlivetv.site":[292],"streamlord.com":[292],"swfr.tv":[292],"tutvlive.ru":[292],"watchseries8.to":[292],"dokoembed.pw":[293],"vidnest.io":[293,718,719,720,721,722],"zonatmo.com":[293],"up4stream.com":[296,298,305,523],"playporngames.com":[297],"strcloud.club":[298],"stream18.net":[298,303],"videq.stream":[298],"chaturflix.cam":[299],"brobokep.org":[300],"glodls.to":[301,302],"playfa.com":[302],"dopebox.to":[303],"himovies.sx":[303],"seriesonline.sx":[303],"ttks.tw":[303],"vsrc.su":[303],"watch-movies.com.pk":[303],"torrentkitty.one":[304],"hpjav.in":[307],"openload.mov":[307],"pixsera.net":[308,309,310],"readcomicsonline.lol":[311,778],"gemini-horoscopes.com":[312],"radio-en-direct.fr":[312],"scorpio-horoscopes.com":[312],"10-train.com":[313],"247footballnow.com":[313],"2ix2.com":[313],"519.best":[313],"51sec.org":[313],"aghasolution.com":[313],"almofed.com":[313],"altyazitube22.lat":[313],"anime4mega.net":[313],"arabstd.com":[313],"arti-flora.nl":[313],"articlebase.pk":[313],"astroages.com":[313],"automothink.com":[313],"bdix.app":[313],"bettingexchange.it":[313],"bitlikutu.com":[313],"bluebuddies.com":[313],"boxingvideo.org":[313],"bugswave.com":[313],"celebritablog.com":[313],"charlottepilgrimagetour.com":[313],"chelsea24news.pl":[313],"chevalmag.com":[313],"christiantrendy.com":[313],"cinepiroca.com":[313,509],"clockskin.us":[313],"coinadpro.club":[313],"crazyashwin.com":[313],"crn.pl":[313],"daij1n.info":[313],"daybuy.tw":[313],"desirenovel.com":[313],"dhankasamaj.com":[313],"dobletecno.com":[313],"downloadbatch.me":[313],"downloader.is":[313],"dramafren.com":[313],"easyjapanesee.com":[313],"edjerba.com":[313],"embraceinnerchaos.com":[313],"emperorscan.mundoalterno.org":[313],"everydayhomeandgarden.com":[313],"eymockup.com":[313],"financid.com":[313],"finclub.in":[313],"fitnesshealtharticles.com":[313],"fleamerica.com":[313],"freescorespiano.com":[313],"fumettologica.it":[313],"gadgetspidy.com":[313],"games-manuals.com":[313],"gkbooks.in":[313],"gomov.bio":[313],"greattopten.com":[313],"hadakanonude.com":[313],"happy-otalife.com":[313],"hilaw.vn":[313],"hookupnovel.com":[313],"hotspringsofbc.ca":[313],"hypelifemagazine.com":[313],"hypesol.com":[313],"inertz.org":[313],"inra.bg":[313],"itmaniatv.com":[313],"itopmusicx.com":[313],"jrlinks.in":[313],"kaystls.site":[313,320],"kenta2222.com":[313],"kodewebsite.com":[313,315],"kompiko.pl":[313],"kukni.to":[313],"lampungkerja.com":[313],"lapaginadealberto.com":[313],"lawweekcolorado.com":[313],"linux-talks.com":[313],"locurainformaticadigital.com":[313],"logofootball.net":[313],"lookism.me":[313],"lotus-tours.com.hk":[313],"meteoregioneabruzzo.it":[313],"mhscans.com":[313],"michiganrugcleaning.cleaning":[313],"mod18.com":[313],"movieping.com":[313],"multimovies.tech":[313],"mummumtime.com":[313],"myunity.dev":[313],"niganpro.com":[313],"nicetube.one":[313],"nknews.jp":[313],"nkreport.jp":[313],"nsbtmemoir.site":[313],"oromedicine.com":[313],"orunk.com":[313],"pcgameszone.com":[313],"poco.rcccn.in":[313],"postazap.com":[313],"promimedien.com":[313],"psicotestuned.info":[313],"publicdomainr.net":[313],"raulmalea.ro":[313],"retire49.com":[313],"rocdacier.com":[313],"sabishiidesu.com":[313],"samurai.wordoco.com":[313],"santhoshrcf.com":[313],"scrap-blog.com":[313],"seasons-dlove.net":[313],"seoworld.in":[313],"shanurdu.com":[313],"shorttrick.in":[313,517,518,519],"shrinklinker.com":[313],"siirtolayhaber.com":[313],"skardu.pk":[313],"south-park-tv.biz":[313],"sp500-up.com":[313],"stadelahly.net":[313],"talentstareducation.com":[313],"tatsublog.com":[313],"tech4auto.in":[313],"techiepirates.com":[313],"techkeshri.com":[313],"techyrick.com":[313],"tecnoscann.com":[313],"temporeale.info":[313],"theconomy.me":[313],"thedilyblog.com":[313],"theinternettaughtme.com":[313],"thejoblives.com":[313],"tiny-sparklies.com":[313],"titfuckvideos.com":[313],"tsubasatr.org":[313],"tuxnews.it":[313,579],"uur-tech.net":[313],"weebee.me":[313],"windowsaplicaciones.com":[313],"wirtualnynowydwor.pl":[313],"wpteq.org":[313],"xn--n8jwbyc5ezgnfpeyd3i0a3ow693bw65a.com":[313],"xpressarticles.com":[313],"xvipp.com":[313],"ynk-blog.com":[313],"your-local-pest-control.com":[313],"ralli.ee":[314],"tvappapk.com":[314,316],"varnascan.xyz":[316],"tresdaos.com":[318],"androjungle.com":[319,578],"singletrackworld.com":[319],"gekkonen.net":[321],"hallofseries.com":[322],"arabshentai.com":[324,325],"magicgameworld.com":[324,325,448],"audiotools.blog":[326],"247sports.com":[327,329,345,346,845],"cheatsheet.com":[327,329,394,847],"fresnobee.com":[327],"gbatemp.net":[327,328,359],"hancinema.net":[327,678],"neopets.com":[327,361,378],"titantv.com":[327,513],"worldpopulationreview.com":[327,393],"wral.com":[327],"pc-builds.com":[328,723],"today.com":[328],"addictinggames.com":[329,447],"allthingsthrifty.com":[329],"barnsleychronicle.com":[329,846],"dailydot.com":[329,906],"danslescoulisses.com":[329,890],"futbin.com":[329,843],"fwmadebycarli.com":[329,846],"iphoneincanada.ca":[329,330,360,394,842],"motherwellmag.com":[329,846],"soldionline.it":[329],"ssnewstelegram.com":[329,846],"stylecaster.com":[329],"tastingtable.com":[329,394],"thedailymeal.com":[329],"themarysue.com":[329,844],"wallup.net":[329],"wannacomewith.com":[329],"wimp.com":[329],"worldoftravelswithkids.com":[329],"huskermax.com":[330,395],"artforum.com":[330,354,355,356,374,843,846],"sportico.com":[330,354,355,356,374],"koamnewsnow.com":[330],"wbkb11.com":[330],"apnews.com":[331,843],"minecraft-schematics.com":[331],"rust-servers.net":[331],"recorder.ca":[332,354,381],"timminspress.com":[332,354,381],"cw33.com":[333],"daytonscw.com":[333],"fox2now.com":[333],"fox40.com":[333],"kare11.com":[333,843],"kcentv.com":[333,843],"kens5.com":[333,843],"krqe.com":[333],"ktalnews.com":[333],"kxan.com":[333],"myarklamiss.com":[333],"texomashomepage.com":[333],"wbir.com":[333,843],"wboy.com":[333],"wearegreenbay.com":[333],"wgrz.com":[333,843],"whas11.com":[333,843],"woodtv.com":[333],"wthr.com":[333,843],"wtsp.com":[333,843],"stronazdrowia.pl":[336],"motorsportjobs.com":[337,360],"melmagazine.com":[338],"intomore.com":[339],"lgbtqnation.com":[339,844],"amestrib.com":[340],"app.com":[340],"capecodtimes.com":[340],"clarionledger.com":[340],"dispatch.com":[340],"fayobserver.com":[340],"goerie.com":[340],"greatfallstribune.com":[340],"knoxnews.com":[340],"lancastereaglegazette.com":[340],"lincolncourier.com":[340],"mansfieldnewsjournal.com":[340],"newportri.com":[340],"newschief.com":[340],"newsleader.com":[340],"njherald.com":[340],"palmbeachpost.com":[340],"patriotledger.com":[340],"record-courier.com":[340],"registerguard.com":[340],"sheboyganpress.com":[340],"shreveporttimes.com":[340],"swtimes.com":[340],"the-daily-record.com":[340],"therecordherald.com":[340],"thetimesherald.com":[340],"bloxinformer.com":[341],"dailycaller.com":[342],"mensjournal.com":[347,348,349,350,392],"paradepets.com":[347,348,349,350,392],"shophq.com":[347,348,349,350,392],"pressian.com":[351,854,855,856,857,858,859],"missyusa.com":[351,854,855,856,857,858,859],"cool-style.com.tw":[351,854,855,856,857,858,859],"maketecheasier.com":[352,360,364,394,854,855,856,857,858,859],"mlbpark.donga.com":[353,364,854,855,856,857,858,859],"foodandwine.com":[354],"liquor.com":[354],"seriouseats.com":[354],"tripsavvy.com":[354],"verywellmind.com":[354],"capital.fr":[354,356,382],"meteocity.com":[354,356,382],"uppercutmma.com":[354,356,382],"f150gen14.com":[354,356,383],"f150lightningforum.com":[354,356,383],"ranger5g.com":[354,356,383],"slateforums.com":[354,356,383],"3addedminutes.com":[354,369],"stylebook.de":[354,380],"fourfourtwo.com":[354,356,384],"tomshardware.com":[354,356,384,866,869,873,874,875],"wallpaper.com":[354,356,384],"whathifi.com":[354,356,384],"whowhatwear.com":[354,356,384],"consiglietrucchi.com":[354,369],"tipsenweetjes.nl":[354,369],"sat24.com":[354,385],"radio-hrvatska.com":[354,386],"kuruma-news.jp":[354,374],"trafficnews.jp":[354,374],"planeta.pl":[354,356,371],"sciagnij.pl":[354,356,371],"wyborcza.biz":[354,356,371],"businessua.com":[354],"fossbytes.com":[354],"greenwichmeantime.com":[354,373],"helpdeskgeek.com":[354,375,395],"hochi.news":[354,360],"houseandgarden.co":[354,369],"index.hr":[354,356,372],"oeffnungszeitenbuch.de":[354,360,370,854,855,856,857,858,859],"popdaily.com.tw":[354,360],"songfacts.com":[354,368],"sportlerfrage.net":[354,360,369],"thefirearmblog.com":[354,360],"toyokeizai.net":[354,369],"winteriscoming.net":[354,362,379],"majorleaguepickleball.co":[354,360,363],"pickleballclubs.com":[354,363],"badgerofhonor.com":[354,362,379],"detroitjockcity.com":[354,362,379],"gmenhq.com":[354,362,379],"insidetheiggles.com":[354,362,379],"onechicagocenter.com":[354,362,379],"riggosrag.com":[354,362,379],"sidelionreport.com":[354,362,379],"thejetpress.com":[354,362,379],"thegoldendaily.com":[357],"rvguide.com":[357],"bicesteradvertiser.net":[358],"pinkun.com":[358],"krepsinis.net":[359,360],"divinedaolibrary.com":[360,368],"aerotrader.com":[360],"altarofgaming.com":[360,394],"anagram-solver.io":[360],"chanto.jp.net":[360,854,855,856,857,858,859],"donbalon.com":[360,854,855,856,857,858,859],"ecranlarge.com":[360],"futabasha-change.com":[360],"games.arkadium.com":[360,397,398],"hotcopper.co.nz":[360],"iza.ne.jp":[360],"kobe-journal.com":[360,854,855,856,857,858,859],"laleggepertutti.it":[360,854,855,856,857,858,859],"laughingsquid.com":[360,393],"mahjongchest.com":[360,854,855,856,857,858,859],"meteo60.fr":[360,854,855,856,857,858,859],"muragon.com":[360,854,855,856,857,858,859],"newsweekjapan.jp":[360,854,855,856,857,858,859],"noorderland.nl":[360],"optionsprofitcalculator.com":[360,854,855,856,857,858,859],"overclock.net":[360],"pashplus.jp":[360,854,855,856,857,858,859],"pwctrader.com":[360],"quefaire.be":[360,854,855,856,857,858,859],"references.be":[360,854,855,856,857,858,859],"russianmachineneverbreaks.com":[360,393],"samsungmagazine.eu":[360,854,855,856,857,858,859],"scribens.com":[360,854,855,856,857,858,859],"statecollege.com":[360],"techdico.com":[360],"traicy.com":[360,854,855,856,857,858,859],"wallpapers.com":[360],"wattedoen.be":[360],"worldle.teuteuf.fr":[360],"alfalfalfa.com":[360,854,855,856,857,858,859],"danseisama.com":[360,854,855,856,857,858,859],"gekiyaku.com":[360,854,855,856,857,858,859],"keyakizaka46matomemory.net":[360,854,855,856,857,858,859],"kidan-m.com":[360,854,855,856,857,858,859],"kijolariat.net":[360,854,855,856,857,858,859],"kijolifehack.com":[360,854,855,856,857,858,859],"kijyomatome.com":[360,854,855,856,857,858,859],"kitimama-matome.net":[360,854,855,856,857,858,859],"majikichi.com":[360,854,855,856,857,858,859],"news30over.com":[360,854,855,856,857,858,859],"norisoku.com":[360,854,855,856,857,858,859],"oumaga-times.com":[360,854,855,856,857,858,859],"paranormal-ch.com":[360,854,855,856,857,858,859],"saikyo-jump.com":[360,854,855,856,857,858,859],"sutekinakijo.com":[360,854,855,856,857,858,859],"downshiftology.com":[360,394],"aina.lt":[360],"befa.lt":[360],"sekunde.lt":[360],"1130cc.com":[360],"124spider.org":[360],"68forums.com":[360],"6mt.net":[360],"7thmustang.com":[360],"acrforum.com":[360],"acura-legend.com":[360],"amrapideforum.com":[360],"arcticchat.com":[360],"ats-v.org":[360],"atvtorture.com":[360],"audiq3forum.com":[360],"azbasszone.com":[360],"bettafish.com":[360],"blueovalfanatics.com":[360],"buceesfans.com":[360],"bulldogbreeds.com":[360],"bzforums.com":[360],"caferacer.net":[360],"campercommunity.com":[360],"can-amtalk.com":[360],"casecoltingersoll.com":[360],"cattleforum.com":[360],"cherokeetalk.com":[360],"chevelles.com":[360],"chickenforum.com":[360],"chinacarforums.com":[360],"chromebookforum.com":[360],"club3g.com":[360],"club700xx.com":[360],"clubfrontier.org":[360],"cmaxownersclub.com":[360],"ctsvowners.com":[360],"cumminsforum.com":[360],"dairygoatinfo.com":[360],"dakota-durango.com":[360],"dakotaforumz.com":[360],"digitalcorvettes.com":[360],"dippy.org":[360],"dodgedartforumz.com":[360],"dogforum.com":[360],"dogforums.com":[360],"duramaxforum.com":[360],"durangoforumz.com":[360],"edsupportforum.com":[360],"enclaveforum.net":[360],"erayforums.com":[360],"esportbike.com":[360],"fiestastoc.com":[360],"flyfishingforum.com":[360],"fordmuscleforums.com":[360],"fusionsportforums.com":[360],"g6ownersclub.com":[360],"glockforum.net":[360],"goosehuntingchat.com":[360],"goproforums.com":[360],"grandhighlanderforum.com":[360],"gvforums.com":[360],"handgunsandammunition.com":[360],"hipointfirearmsforums.com":[360],"hondaatvforums.net":[360],"hondapioneerforum.com":[360],"hondashadow.net":[360],"hyundaiperformance.com":[360],"i-paceforum.com":[360],"i5talk.com":[360],"infinitiqx30.org":[360],"ixforums.com":[360],"jaginfo.org":[360],"jeeptrackhawk.org":[360],"jkowners.com":[360],"jockeyjournal.com":[360],"k900forum.com":[360],"kanyetothe.com":[360],"kawasakimotorcycle.org":[360],"kfx450central.com":[360],"knittingparadise.com":[360],"ktmatvhq.com":[360],"labradoodle-dogs.net":[360],"longislandfirearms.com":[360],"lucid-forum.com":[360],"m109riders.com":[360],"m14forum.com":[360],"manitobafishingforum.com":[360],"maseratilevanteforum.com":[360],"masscops.com":[360],"maverickchat.com":[360],"mazda3revolution.com":[360],"mazdaworld.org":[360],"michiganreefers.com":[360],"microskiff.com":[360],"mkzforum.com":[360],"moddedmustangs.com":[360],"mp-pistol.com":[360],"mudinmyblood.net":[360],"mx5life.com":[360],"newcelica.org":[360],"newf150forum.com":[360],"newtahoeyukon.com":[360],"ngemu.com":[360],"ninjah2.org":[360],"nissan-navara.net":[360],"nissanversaforums.com":[360],"palisadeforum.com":[360],"patrol4x4.com":[360],"paw-talk.net":[360],"peugeotforums.com":[360],"piloteers.org":[360],"planet-9.com":[360],"planetminis.com":[360],"plantedtank.net":[360],"plowsite.com":[360],"polarisatvforums.com":[360],"prepperforums.net":[360],"preservationtalk.com":[360],"r3-forums.com":[360],"redlineforums.com":[360],"roadbikereview.com":[360],"robloxforum.com":[360],"rollsroyceforums.com":[360],"rootzwiki.com":[360],"saablink.net":[360],"scionimforum.com":[360],"scoutmotorsforum.com":[360],"scr950forum.com":[360],"seatroutforum.com":[360],"shootersforum.com":[360],"slatedroid.com":[360],"speedwake.com":[360],"sportbikes.net":[360],"starbikeforums.com":[360],"stingerforums.com":[360],"subaruforester.org":[360],"suzuki-forums.net":[360],"svrider.com":[360],"talkclassical.com":[360],"taosforums.com":[360],"techsupportforum.com":[360],"telo-forum.com":[360],"teryxhq.com":[360],"thecombineforum.com":[360],"thelawnforum.com":[360],"thereeftank.com":[360],"trapshooters.com":[360],"triumph400forum.com":[360],"truestreetcars.com":[360],"trx450r.org":[360],"tundraevforum.com":[360],"twowheelforum.com":[360],"uk-mkivs.net":[360],"ukcorsa-d.com":[360],"volvoforum.com":[360],"vwvortex.com":[360],"wfmachines.com":[360],"wolverineforums.com":[360],"wranglerjlforum.com":[360],"xcrforum.com":[360],"xlrforum.com":[360],"xr1200ownersgroup.com":[360],"xsr700forums.com":[360],"yourpatientvoice.com":[360],"zcar.com":[360],"razzball.com":[362,366,367],"motorgraph.com":[364,860],"jutarnji.hr":[365,854,855,856,857,858,859],"sparkchess.com":[377],"internetradio-schweiz.ch":[386],"radio-belgie.be":[386],"radio-italiane.it":[386],"radio-new-zealand.co.nz":[386],"radio-polska.pl":[386],"radio-thai.com":[386],"radios-uruguay.com":[386],"forbes.pl":[387],"moneteasy.pl":[387],"ofeminin.pl":[387],"auone.jp":[388],"biblegateway.com":[388],"nicovideo.jp":[388,849,850],"filmibeat.com":[389,854,855,856,857,858,859],"rosasidan.ws":[389],"upiapi.in":[389],"101dogbreeds.com":[393],"1lumen.com":[393],"21dayhero.com":[393],"5letterwords.org":[393],"7yearolds.com":[393],"99boulders.com":[393],"easycheesyvegetarian.com":[393],"easygayoven.com":[393],"easyhomemadelife.com":[393],"eatingonadime.com":[393],"eatlikebourdain.com":[393],"eatpicks.com":[393],"eatyourselfskinny.com":[393],"edeneats.com":[393],"elavegan.com":[393],"electricteeth.com":[393,874,876,877],"eliserosecrochet.com":[393],"elkstudiohandcraftedcrochetdesigns.com":[393],"embracingsimpleblog.com":[393],"emfcaution.com":[393],"emilieeats.com":[393],"emilybites.com":[393],"emilykylenutrition.com":[393],"emptyeasel.com":[393],"encyclopedia-titanica.org":[393],"endurancely.com":[393],"englishlinx.com":[393],"entertainingwithbeth.com":[393],"erinstraveltips.com":[393],"eva-darling.com":[393],"everydayelizabeth.com":[393],"everydayessentialist.com":[393],"everylastbite.com":[393],"everythingairfryer.com":[393],"everythingfishkeeping.com":[393],"everythinglabradors.com":[393],"exclusivepumping.com":[393],"jamhands.net":[393],"jcookingodyssey.com":[393],"jenhayescreations.com":[393],"jennaburger.com":[393],"jenneatsgoood.com":[393],"jillianharris.com":[393],"jocooks.com":[393,461],"jomygosh.com":[393],"josieandnina.com":[393],"joybileefarm.com":[393],"joyfoodsunshine.com":[393],"jugglingactmama.com":[393],"justamumnz.com":[393],"justisafourletterword.com":[393],"katieleekitchen.com":[393],"kayakhelp.com":[393],"kelleynan.com":[393],"kellythekitchenkop.com":[393],"kelseyinlondon.com":[393],"ketocookingchristian.com":[393],"kevinandamanda.com":[393],"kiddingaroundcolumbia.com":[393],"kidfriendlythingstodo.com":[393],"kimberdawnco.com":[393],"kinsta.cloud":[393],"kitchencents.com":[393],"kitchenhabit.com":[393],"kitchenlaughter.com":[393],"kitchennightmaresupdates.com":[393],"kitchenswagger.com":[393],"kiwifamilies.co.nz":[393],"knowyourmobile.com":[393],"kosheronabudget.com":[393],"kristendukephotography.com":[393],"krollskorner.com":[393],"kwokspots.com":[393],"lakersdaily.com":[393],"lalymom.com":[393],"lastweekilearned.com":[393],"laurafuentes.com":[393],"leaderconnectingleaders.com":[393],"leafyplace.com":[393],"leasehackr.com":[393],"leatherskill.com":[393],"leavingtherut.com":[393],"lechefswife.com":[393],"legiongolife.com":[393],"lesswithlaur.com":[393],"letsdiyitall.com":[393],"levelsanswers.com":[393],"lexusgxforum.com":[393],"life-in-the-lofthouse.com":[393],"lifehealthhq.com":[393],"lifeinmini.com":[393],"lifestyleofafoodie.com":[393],"lifewithgremlins.com":[393],"lifewiththecrustcutoff.com":[393],"lifexperimentblog.com":[393],"lifeyourway.net":[393],"lilblueboo.com":[393],"littlehaloj.com":[393],"littlehouseliving.com":[393],"littlelearningclub.com":[393],"liveforlivemusic.com":[393],"livingchirpy.com":[393],"livingcost.org":[393],"logicalharmony.net":[393],"loremipsum.io":[393],"lostatsay.com":[393],"louisianawomanblog.com":[393],"loveablelemons.com":[393],"loveandgoodstuff.com":[393],"lovelifeyarn.com":[393],"lowcarb-ology.com":[393],"lowcarbingamongfriends.com":[393],"lowcarbsimplified.com":[393],"lowkickmma.com":[393],"luxaterra.com":[393],"luxe.digital":[393],"narcissisms.com":[393],"navaraforum.com":[393],"newtoncustominteriors.com":[393],"nintendosmash.com":[393],"notateslaapp.com":[393],"nourishedbynic.com":[393],"nutritionfor.us":[393],"nutritionforrunning.com":[393],"nutritiontwins.com":[393],"nytcrossword.org":[393],"nytcrosswordanswers.org":[393],"nywoodsandwater.com":[393],"oceanusadventure.com":[393],"offbeathome.com":[393],"oldwest.org":[393],"olivetomato.com":[393],"omnivorescookbook.com":[393],"onecreativemommy.com":[393],"onegoodthingbyjillee.com":[393],"onehotoven.com":[393],"onlyfoods.net":[393],"oombawkadesigncrochet.com":[393],"ootrandomizer.com":[393],"osrsguide.com":[393],"ourglobetrotters.com":[393],"ourkindofcrazy.com":[393],"outagescope.com":[393],"overclockers.com":[393],"queenbeetoday.com":[393],"queersapphic.com":[393],"queue-times.com":[393],"rabbitliving.com":[393],"raepublic.com":[393],"randaderkson.com":[393],"rangeofsounds.com":[393],"rangerxd.com":[393],"realbalanced.com":[393],"realmomnutrition.com":[393],"realsimplegood.com":[393],"recetatipica.com":[393],"recipesthatcrock.com":[393],"recipevibes.com":[393],"redhousespice.com":[393],"reisefroh.de":[393],"repairwin.com":[393],"reptilejam.com":[393],"richardalois.com":[393],"roamingwithkids.com":[393],"rockguitaruniverse.com":[393],"rotinrice.com":[393],"rugbynoise.com":[393],"runstreet.com":[393],"rvandplaya.com":[393],"ryannordheimer.com":[393],"uglyducklinghouse.com":[393],"umamigirl.com":[393],"uncovered.com":[393],"unixmen.com":[393],"updweller.com":[393],"urbo.com":[393],"usethinkscript.com":[393],"utahsadventurefamily.com":[393],"vanillabeancuisine.com":[393],"veenaazmanov.com":[393],"veganblueberry.com":[393],"vegrecipesofindia.com":[393],"vftt.org":[393],"vickypham.com":[393],"violacentral.com":[393],"voyageaustin.com":[393],"voyagedallas.com":[393],"voyagehouston.com":[393],"voyagemia.com":[393],"wanderingindisney.com":[393],"wanderingourworld.com":[393],"weairdown.com":[393],"wearablyweird.com":[393],"webservertalk.com":[393],"weddleunlimited.com":[393],"weretherussos.com":[393],"werockyourweb.com":[393],"whatamomneeds.com":[393],"whatjewwannaeat.com":[393],"whattocooktoday.com":[393],"wheatbythewayside.com":[393],"wheelndealmama.com":[393],"wheretianatravels.com":[393],"whipitlikebutter.com":[393],"whiskeyriff.com":[393],"wholelifestylenutrition.com":[393],"wholesomepatisserie.com":[393],"wilkerdos.com":[393],"wilmade.com":[393],"windowsdigitals.com":[393],"windowsdispatch.com":[393],"windowsreport.com":[393],"wineturtle.com":[393],"witanddelight.com":[393],"withinthegrove.com":[393],"wondermomwannabe.com":[393],"woodshopdiaries.com":[393],"woodworkingtrade.com":[393],"woonheng.com":[393],"wordconnect.info":[393],"workkeyspracticetest.com":[393],"worksheetplace.com":[393],"worldofblenders.com":[393],"writermag.com":[393],"yourhomebasedmom.com":[393],"zipgameonline.com":[393],"a-love-of-rottweilers.com":[394],"abnormalreturns.com":[394],"abrotherabroad.com":[394],"acraftyconcept.com":[394],"activeweekender.com":[394],"activewild.com":[394],"acultivatednest.com":[394],"adventourbegins.com":[394],"aeclectic.net":[394],"aflavorfulbite.com":[394],"ainttooproudtomeg.com":[394],"aircondlounge.com":[394],"airfryerworld.com":[394],"alecooks.com":[394],"alexwongcopywriting.com":[394],"allaboutami.com":[394],"allabouttattoo.com":[394],"allnutritious.com":[394],"allthehealthythings.com":[394],"allyskitchen.com":[394],"alsothecrumbsplease.com":[394],"alwaysfromscratch.com":[394],"amazingfoodmadeeasy.com":[394],"ambereverywhere.com":[394],"americanwx.com":[394],"amodernhomestead.com":[394],"amyinthekitchen.com":[394],"amynewnostalgia.com":[394],"ana-white.com":[394],"ancestral-nutrition.com":[394],"andhereweare.net":[394],"andiemitchell.com":[394],"anestwithayard.com":[394],"appunwrapper.com":[394],"apumpkinandaprincess.com":[394],"artfulhomemaking.com":[394],"artofmemory.com":[394],"askmormongirl.com":[394],"athomewiththebarkers.com":[394],"attainable-sustainable.net":[394],"audioassemble.com":[394],"automaticwasher.org":[394],"averiecooks.com":[394],"avpcentral.com":[394],"awealthofcommonsense.com":[394],"awellstyledlife.com":[394],"az900practicetest.com":[394],"badbatchbaking.com":[394],"bakeatmidnite.com":[394],"bakedbree.com":[394],"bakedlean.com":[394],"bakemeacookie.com":[394],"bakerita.com":[394],"baking-forums.com":[394],"baking-sense.com":[394],"basketballnoise.com":[394],"batteryequivalents.com":[394],"bbqingwiththenolands.com":[394],"beanrecipes.com":[394],"beardeddragonforum.com":[394],"behindthevoiceactors.com":[394],"believeintherun.com":[394],"bellflowerlifestyle.com":[394],"benidormandbeyond.com":[394],"bestfriendsforfrosting.com":[394],"bestjobdescriptions.com":[394],"bestofvegan.com":[394],"bethebudget.com":[394],"beupp.com":[394],"bigislanditineraries.com":[394],"bikesmarts.com":[394],"biteontheside.com":[394],"bitesbybianca.com":[394],"bizapedia.com":[394],"bjpenn.com":[394],"blackcitadelrpg.com":[394],"blifaloo.com":[394],"blogilates.com":[394],"blogmickey.com":[394],"bluestarcrochet.com":[394],"boatdriving.org":[394],"booknotification.com":[394],"brianlagerstrom.com":[394],"britneybreaksbread.com":[394],"buckinghamshirelandscapegardeners.com":[394],"buellxb.com":[394],"buildyourbite.com":[394],"businesschronicler.com":[394],"businesstechplanet.com":[394],"businesswritingblog.com":[394],"bylisafonde.com":[394],"cakewhiz.com":[394],"calfkicker.com":[394],"californiathroughmylens.com":[394],"capitalizemytitle.com":[394],"carlmurawski.com":[394],"carlocao.com":[394],"carolinevencil.com":[394],"carseatsmom.com":[394],"carshtuff.com":[394],"cassiescroggins.com":[394],"ccmapracticetests.com":[394],"cellocentral.com":[394],"challengerforum.com":[394],"chambanamoms.com":[394],"chartmasters.org":[394],"cheerfulchoices.com":[394],"chefspencil.com":[394],"chevytrucks.org":[394],"chevyzr2.com":[394],"chordsworld.com":[394],"chrislovesjulia.com":[394],"chrono.quest":[394],"cindermint.com":[394],"classiccasualhome.com":[394],"classicparker.com":[394],"classpop.com":[394],"cleaneatingveggiegirl.com":[394],"cleanplatemama.com":[394],"cleantheair.org":[394],"clearlycoffee.com":[394],"clevergirlfinance.com":[394],"cleverlyinspired.com":[394],"clubthrifty.com":[394],"clutchpoints.com":[394],"clutterkeeper.com":[394],"cnevpost.com":[394],"coastalwandering.com":[394],"cockroachfacts.com":[394],"code9media.com":[394],"collegetransitions.com":[394],"computerzilla.com":[394],"condolencemessages.com":[394],"cookeatlivelove.com":[394],"cookiedoughandovenmitt.com":[394],"cookiesandcups.com":[394],"cookingwithclaudy.com":[394],"cookingwithria.com":[394],"cookitrealgood.com":[394],"cookwithdana.com":[394],"coopcancook.com":[394],"cosmetologyguru.com":[394],"country94.ca":[394],"couponcravings.com":[394],"couponsandfreebiesmom.com":[394],"cowboysnews.com":[394],"cozylittlehouse.com":[394],"craftymorning.com":[394],"createcraftprint.com":[394],"creative-culinary.com":[394],"crinacle.com":[394],"crochettoplay.com":[394],"crosswordmasterhelp.com":[394],"crunchycreamysweet.com":[394],"cubscoutideas.com":[394],"culinaryshades.com":[394],"cupofjo.com":[394],"cwbchicago.com":[394],"cyclingabout.com":[394],"dabblesandbabbles.com":[394],"dadsguidetowdw.com":[394],"dagmarbleasdale.com":[394],"dailycrypticle.com":[394],"daniellewalker.com":[394],"daringgourmet.com":[394],"delightfulplate.com":[394],"designeatrepeat.com":[394],"diablo4.gg":[394],"diablofans.com":[394],"dinner-mom.com":[394],"dirtbikeplanet.com":[394],"discusscooking.com":[394],"disneyfanatic.com":[394],"diyhandymom.com":[394],"dk894953543.com":[394],"dogtrainingadvicetips.com":[394],"doityourselfrv.com":[394],"domestically-designed.com":[394],"dotgg.gg":[394],"draftmag.com":[394],"draftsim.com":[394],"dreamhomebasedwork.com":[394],"dreamspiritual.org":[394],"drivenwheels.com":[394],"dronezon.com":[394],"drpsychmom.com":[394],"drummagazine.com":[394],"dubaitravelplanner.com":[394],"gameanswer.net":[394],"gamerempire.net":[394],"gamestouse.com":[394],"gamingsmart.com":[394],"gardenbetty.com":[394],"gardentherapy.ca":[394],"gatechecked.com":[394],"germanyfootsteps.com":[394],"getarazor.com":[394],"getmeonacruise.com":[394],"gforgadget.com":[394],"girlscangrill.com":[394],"giveagirlaspoon.com":[394],"givemehistory.com":[394],"glamournglow.com":[394],"glutenfreepalate.com":[394],"gmt800.com":[394],"gocomics.com":[394,814],"godownsize.com":[394],"golfspan.com":[394],"gooddinnermom.com":[394],"gossitup.com":[394],"grabcraft.com":[394],"gradecalculator.com":[394],"grandbaby-cakes.com":[394],"grannysquare.me":[394],"grazedandenthused.com":[394],"greatholidayrecipes.com":[394],"greatschools.org":[394],"greenchildmagazine.com":[394],"greenhealthycooking.com":[394],"grkids.com":[394],"grosgrainfab.com":[394],"growingplay.com":[394],"guitarcommand.com":[394],"gundamcard.gg":[394],"idealme.com":[394],"ifanzine.com":[394],"ih8mud.com":[394],"imaging-resource.com":[394],"immotherofthebride.com":[394],"imperfectlyhappy.com":[394],"in2013dollars.com":[394],"inchcalculator.com":[394],"incomera-doo.com":[394],"indulgenteats.com":[394],"inspiringmomlife.com":[394],"instantpoteats.com":[394],"interstaterestareas.com":[394],"iphoneforums.net":[394],"madden-school.com":[394],"madewithlau.com":[394],"makethebestofeverything.com":[394],"makingthymeforhealth.com":[394],"mamainastitch.com":[394],"mamavation.com":[394],"manhaircuts.com":[394],"marvelsnap.pro":[394],"maryswholelife.com":[394],"masalaandchai.com":[394],"matermea.com":[394],"mathlearnit.com":[394],"mattsfitchef.com":[394],"mealprepify.com":[394],"mealprepmanual.com":[394],"menshairstylestoday.com":[394],"merakilane.com":[394],"mercedesmedic.com":[394],"merricksart.com":[394],"midwexican.com":[394],"minecraftbuildinginc.com":[394],"minecraftforum.net":[394],"mississippivegan.com":[394],"momables.com":[394],"momfoodie.com":[394],"mommyshorts.com":[394],"momsneedtoknow.com":[394],"momsrecipecollection.com":[394],"momswithmouseears.com":[394],"monarchbutterflygarden.net":[394],"monologueblogger.com":[394],"mooglyblog.com":[394],"moritzfinedesigns.com":[394],"motorhomefaqs.com":[394],"mpgbuddy.com":[394],"mrsjoneskitchen.com":[394],"mturbogamer.com":[394],"muaythai.com":[394],"murphybedhq.com":[394],"musiccritic.com":[394],"mycolombianrecipes.com":[394],"myfoodstory.com":[394],"myheartbeets.com":[394],"myminichefs.com":[394],"myoutlanderphev.com":[394],"myquietkitchen.com":[394],"myteenguide.com":[394],"mythinkbiglife.com":[394],"mytopspotify.io":[394],"pamelasalzman.com":[394],"parametric-architecture.com":[394,711],"parentpreviews.com":[394],"passportandplates.com":[394],"pastrychefonline.com":[394],"pastryliving.com":[394],"pauladeenmagazine.com":[394],"pawdiet.com":[394],"pc-builder.io":[394],"peanutblossombookclub.com":[394],"peartreekitchen.com":[394],"periodicadventures.com":[394],"periodnirvana.com":[394],"personafans.com":[394],"personalitygrowth.com":[394],"perudelights.com":[394],"petkeen.com":[394],"petsgal.com":[394],"philrosenthalworld.com":[394],"phototraces.com":[394],"pieladybakes.com":[394],"pipsunlimited.app":[394],"pistolsfiringblog.com":[394],"planetguide.net":[394],"plantcaretoday.com":[394],"plantedinthekitchen.com":[394],"plantpowercouple.com":[394],"platedcravings.com":[394],"playswellwithbutter.com":[394],"posthouselegacy.net":[394],"postpartumtrainer.com":[394],"powerhungry.com":[394],"practical-golf.com":[394],"practicallyfunctional.com":[394],"practicecnatest.com":[394],"premeditatedleftovers.com":[394],"preppykitchen.com":[394],"priceoftravel.com":[394],"productivityspot.com":[394],"profootballhistory.com":[394],"prohockeyhistory.com":[394],"prowrestlingstories.com":[394],"puzzlepagecheats.com":[394],"python-graph-gallery.com":[394],"sabrinacurrie.com":[394],"sallysbakingaddiction.com":[394],"samdoesherbest.com":[394],"sarahremmer.com":[394],"saunahelper.com":[394],"savage.ventures":[394],"savoredeats.com":[394],"savvyhomemade.com":[394],"sawdustgirl.com":[394],"scentchasers.com":[394],"screendynamite.com":[394],"scrollsguided.com":[394],"seasonedskilletblog.com":[394],"selfsufficientkids.com":[394],"semihomemadekitchen.com":[394],"seonkyounglongest.com":[394],"sewcanshe.com":[394],"sewingmachinetalk.com":[394],"sewwhatalicia.com":[394],"sfat4582testa.com":[394],"shadesofblueinteriors.com":[394],"shadesofsummr.com":[394],"shakedrinkrepeat.com":[394],"sharksider.com":[394],"shotkit.com":[394],"shoutoutarizona.com":[394],"shoutoutla.com":[394],"shoutoutsocal.com":[394],"siftandsimmer.com":[394],"siftwithkima.com":[394],"sightwordsgame.com":[394],"simmerandsage.com":[394],"simplecopycatrecipes.com":[394],"simplehealthykitchen.com":[394],"simplejoy.com":[394],"simpleveganbites.com":[394],"simplisticallyliving.com":[394],"simplyhealthyfamily.org":[394],"simplyhomecooked.com":[394],"simplyscratch.com":[394],"singaporeanmalaysianrecipes.com":[394],"singingcarrots.com":[394],"skinnysouthernrecipes.com":[394],"slopitchcentral.com":[394],"slowcookerliving.com":[394],"sn95forums.com":[394],"snap.fan":[394],"sneakerfiles.com":[394],"snowbreak.gg":[394],"soapcentral.com":[394],"soapsindepth.com":[394],"somebodyfeedseb.com":[394],"somewhatsimple.com":[394],"soulfoodcooking101.com":[394],"soundgearnerd.com":[394],"southerncrushathome.com":[394],"southernladymagazine.com":[394],"southhousedesigns.com":[394],"spacequotations.com":[394],"spideridentifications.com":[394],"spinachandbacon.com":[394],"spoonfulofflavor.com":[394],"sprinklebakes.com":[394],"sprinklesomesugar.com":[394],"sproutedkitchen.com":[394],"squeaksandnibbles.com":[394],"stadiumrant.com":[394],"starbucks-calorie-calculator.com":[394],"starbuckssecretmenu.net":[394],"streetsweepingschedule.com":[394],"stylegirlfriend.com":[394],"stylinbysarita.com":[394],"stylishcelebrations.com":[394],"suebeehomemaker.com":[394],"sugarandsnappeas.com":[394],"sugarandsoul.co":[394],"sulaandspice.com":[394],"summeryule.com":[394],"sundaysuppermovement.com":[394],"surveychris.com":[394],"sustainablecooks.com":[394],"svadore.com":[394],"svgnation.com":[394],"swankyrecipes.com":[394],"sweetestmenu.com":[394],"sweetkitchencravings.com":[394],"sweetsandthankyou.com":[394],"sweettoothsweetlife.com":[394],"syllablecounter.io":[394],"talksox.com":[394],"tammileetips.com":[394],"tasteofartisan.com":[394],"tasteofthesouthmagazine.com":[394],"tastingwithtina.com":[394],"teachingmama.org":[394],"teaforturmeric.com":[394],"teamfight.lol":[394],"teaspoonofgoodness.com":[394],"techwiser.com":[394],"thatonepointofview.com":[394],"the-digital-picture.com":[394],"the-take.com":[394],"theadultman.com":[394],"theairfryingdiva.com":[394],"theartofdoingstuff.com":[394],"theatrenerds.com":[394],"thebetteredblondie.com":[394],"thebossykitchen.com":[394],"thecarnivalcruiseblog.com":[394],"theclassicvaluer.com":[394],"thecookingjar.com":[394],"thecoppertable.com":[394],"thecraftedsparrow.com":[394],"thecraftingchicks.com":[394],"thedailypour.com":[394],"theeasygarden.com":[394],"theepicureanmouse.com":[394],"thefilmbandit.com":[394],"thefinalfrontier.us":[394],"thefitpeach.com":[394],"thefoodcafe.com":[394],"thegardenglove.com":[394],"theglobalgaming.com":[394],"thegraciouspantry.com":[394],"thegunnysack.com":[394],"thehappycatsite.com":[394],"thehappychickencoop.com":[394],"theholymess.com":[394],"thehonoursystem.com":[394],"theidearoom.net":[394],"theinformr.com":[394],"theintentionalmom.com":[394],"thejoysofboys.com":[394],"thekeeperofthecheerios.com":[394],"thelabradorforum.com":[394],"thelastfoodblog.com":[394],"thelavenderchair.com":[394],"thelilypadcottage.com":[394],"thelittleblogofvegan.com":[394],"theliveinkitchen.com":[394],"themediterraneandish.com":[394],"themeparkinsider.com":[394],"themodernproper.com":[394],"themodestman.com":[394],"themomnutritionist.com":[394],"themuse.com":[394],"thenetline.com":[394],"theoutbound.com":[394],"thepalatablelife.com":[394],"theparentsflewthenest.com":[394],"thepeachiespoon.com":[394],"thepetiteplanner.com":[394],"theplanetd.com":[394],"thepondsfarmhouse.com":[394],"thepopularlist.com":[394],"thepragmaticparent.com":[394],"theprofitupdates.com":[394],"thepurpleponcho.com":[394],"thepurposefulpantry.com":[394],"thereptileroom.net":[394],"theruntesters.com":[394],"thesawguy.com":[394],"theseoldcookbooks.com":[394],"thesouthernladycooks.com":[394],"thesurfatlas.com":[394],"thetastytravelers.com":[394],"theteacherscorner.net":[394],"thevspotblog.com":[394],"thewanderlustwithin.com":[394],"theweatheredfox.com":[394],"thewimpyvegetarian.com":[394],"thewordcounter.com":[394],"thisdelicioushouse.com":[394],"thisisraleigh.com":[394],"thistlewoodfarms.com":[394],"thiswortheylife.com":[394],"thriftytraveler.com":[394],"thrivinginparenting.com":[394],"tiffycooks.com":[394],"timelylists.com":[394],"todaysgardener.com":[394],"top-ten-travel-list.com":[394],"tortoiseforum.org":[394],"touchdowntexas.com":[394],"trackmustangsonline.com":[394],"travelingfamilyblog.com":[394],"travelingigloo.com":[394],"travelingossip.com":[394],"travelmexicosolo.com":[394],"travelwithmeena.com":[394],"trlnfam.com":[394],"trvlcollective.com":[394],"twopeasandtheirpod.com":[394],"fabulesslyfrugal.com":[395],"fatcalc.com":[395],"fauxsho.org":[395],"feastingnotfasting.com":[395],"feastingonfruit.com":[395],"feedgrump.com":[395],"feedingtinybellies.com":[395],"firefighterinsider.com":[395],"firsthomelovelife.com":[395],"fitandfabliving.com":[395],"fixthisbuildthat.com":[395],"flabfix.com":[395],"flaggle.net":[395],"flavormosaic.com":[395],"flipsimu.com":[395],"floralapron.com":[395],"fluentincoffee.com":[395],"fnfmods.net":[395],"foodfolksandfun.net":[395],"foodieholly.com":[395],"foodstruct.com":[395],"footballrumors.me":[395],"fortunly.com":[395],"foxfarmhome.com":[395],"fragrancereview.com":[395],"framedcooks.com":[395],"freeslp.com":[395],"freezerfit.com":[395],"friendshipbreadkitchen.com":[395],"fromvalerieskitchen.com":[395],"frugalfun4boys.com":[395],"frugallivingmom.com":[395],"frugallyblonde.com":[395],"frugalrules.com":[395],"fufuskitchen.com":[395],"fun-squared.com":[395],"funcheaporfree.com":[395],"hairstylesfeed.com":[395],"hamstersinfo.com":[395],"happyhomefairy.com":[395],"happyhomeschoolnest.com":[395],"happyhooligans.ca":[395],"happyyouhappyfamily.com":[395],"hardwaresecrets.com":[395],"hative.com":[395],"haylskitchen.com":[395],"healthyelizabeth.com":[395],"healthyrecipesblogs.com":[395],"hearthpwn.com":[395],"heartscontentfarmhouse.com":[395],"heavenlyspiced.com":[395],"heroichollywood.com":[395],"heynutritionlady.com":[395],"highheelsandgrills.com":[395],"histordle.com":[395],"hobbyinsider.net":[395],"homecrux.com":[395],"homemade-gifts-made-easy.com":[395],"homeschool.com":[395],"honeywhatscooking.com":[395],"hotelswithhottubinroom.club":[395],"housemixblog.com":[395],"houseofroseblog.com":[395],"howtodisney.com":[395],"howtoisolve.com":[395],"howtonestforless.com":[395],"hungryhappens.net":[395],"hunker.com":[395,873,874],"hvac.forum":[395],"hvacptcharts.com":[395],"diendancauduong.com":[396,589,590,591],"stitichsports.com":[396],"games.bellinghamherald.com":[397,398],"games.bostonglobe.com":[397,398],"games.denverpost.com":[397,398],"games.fresnobee.com":[397,398],"games.get.tv":[397,398],"games.kentucky.com":[397,398],"games.metv.com":[397,398],"games.puzzler.com":[397,398],"games.puzzles.ca":[397,398],"games.qns.com":[397,398],"games.readersdigest.ca":[397,398],"games.theadvocate.com":[397,398],"games.theportugalnews.com":[397,398],"games.word.tips":[397,398],"games.wtop.com":[397,398],"jeux.meteocity.com":[397,398],"juegos.elpais.com":[397,398],"ustream.pro":[414],"animeshqip.site":[414],"livesnow.me":[414],"ultrastreamlinks.xyz":[414],"kr-av.com":[416],"ovabee.com":[416],"bighentai.org":[417],"bigbuttshubvideos.com":[419,736],"takimag.com":[420,451],"davescomputertips.com":[421,608],"tukumo99photo.com":[425],"download.kingtecnologia.com":[426,427],"vods.tv":[428,666],"osmhelper.com":[430],"isgfrm.com":[432,433],"sine5.dev":[434],"dizipal1536.com":[435],"dizipal1548.com":[435],"dizipal1561.com":[435],"dizipal1573.com":[435],"dizipal1576.com":[435],"dizipal1585.com":[435],"dizipal1588.com":[435],"dizipal1600.com":[435],"trgoals1533.xyz":[436],"inattv1281.xyz":[436],"inattv1293.xyz":[436],"inattv1304.xyz":[436],"inattv1316.xyz":[436],"inattv1328.xyz":[436],"inattv1332.xyz":[436],"inattv1341.xyz":[436],"inattv1344.xyz":[436],"animecix.tv":[437],"lxmanga.my":[438],"tinhte.vn":[440],"mirrorace.com":[443],"lagacetadesalamanca.es":[445],"talkceltic.net":[446],"hentaistream.com":[449,450],"gsmfirmware.net":[452],"rumahit.id":[452],"freewatchserialonline.com":[454],"more.tv":[456],"catholic.com":[457],"fshost.me":[458,459],"strangernervousql.shop":[460],"bookriot.com":[463],"claimrbx.gg":[464],"fortnitetracker.com":[466],"infofuge.com":[467],"localemagazine.com":[468],"metaforespress.gr":[468],"niestatystyczny.pl":[468],"toplickevesti.com":[468],"lewd.ninja":[469],"new.lewd.ninja":[470],"nozomi.la":[474,521],"laptrinhx.com":[477],"freevstplugins.net":[481],"foxhq.com":[482],"forobasketcatala.com":[483],"gdr-online.com":[484],"samfw.com":[485],"paramountplus.com":[486,639],"simplebits.io":[488,489,490],"unblocked.id":[491],"fastupload.io":[492],"stockhideout.com":[493],"radio.zone":[493],"demonoid.is":[494],"tvnz.co.nz":[495,496],"issstories.xyz":[498],"elahmad.com":[499,500],"testserver.pro":[504],"iputitas.net":[510],"techsolveprac.com":[511],"downloadfreecourse.com":[512],"publicflashing.me":[514],"samfirms.com":[516],"yhocdata.com":[520],"98zero.com":[524],"hwbusters.com":[524],"basic-tutorials.de":[525],"mcxlive.org":[526],"south-park-tv.fr":[527],"gamingforecast.com":[528],"uploadcloud.pro":[531],"racedepartment.com":[532],"edufileshare.com":[533],"hotabis.com":[534],"currencyconverterx.com":[535],"aruble.net":[536],"eggisthenewblack.com":[537],"hardshell.life":[537],"mathgames.world":[537],"shellsocks.com":[537],"video.gazzetta.it":[538,539],"romsget.io":[540],"nokiahacking.pl":[541],"xxxxsx.com":[542,543],"file.gocmod.com":[544],"ksl.com":[546],"ngontinh24.com":[547],"ewrc-results.com":[548,549,550,551],"mangacrab.com":[553],"msmorristown.com":[555],"cloud-computing-central.com":[556,557],"gniewkowo.eu":[558],"afk.guide":[559],"businessnamegenerator.com":[560],"dlpanda.com":[562],"ipalibrary.me":[563,564,565],"planetminecraft.com":[564],"hellmoms.com":[566],"sex3.com":[566],"zedporn.com":[566,585],"proappapk.com":[567],"envato-downloader.com":[570],"deezer.com":[571,572,573,574,840,841],"archiwumalle.pl":[575],"ortograf.pl":[576],"my-subs.co":[577],"arkadmin.fr":[578],"gewinnspiele-markt.com":[578],"mctechsolutions.in":[578],"nauci-engleski.com":[578],"riprendiamocicatania.com":[578],"totalsportek.app":[578],"tromcap.com":[578],"tv0800.com":[578],"watchnow.fun":[578],"gloryshole.com":[580],"ipamod.com":[581],"indiakablog.com":[583],"autokult.pl":[587],"fotoblogia.pl":[587],"polygamia.pl":[587],"autocentrum.pl":[587],"jastrzabpost.pl":[587],"staige.tv":[588],"hes-goals.io":[592],"digitask.ru":[594],"tempumail.com":[595],"watchtv24.com":[597],"cellmapper.net":[598,599],"peachprintable.com":[600],"southpark.cc.com":[609,615],"cryptoearns.com":[611,627],"download.megaup.net":[612,613,614],"adultdeepfakes.com":[616,617],"shroomers.app":[623],"jazzradio.com":[624],"keran.co":[625],"repretel.com":[628],"present.rssing.com":[629],"haveibeenpwned.com":[631],"udemy-downloader.com":[633],"ggjav.com":[634],"unite-guide.com":[635],"stirr.com":[635],"myradioonline.pl":[636],"tekkenmods.com":[637],"india.marathinewz.in":[638],"xhdate.world":[640,641,642,643,644,645,646,647,648],"xhplanet1.com":[640,641,642,643,644,645,646,647,648],"counterstrike-hack.leforum.eu":[651],"governing.com":[654],"fdownloader.net":[655],"hivelr.com":[656],"lulacloud.com":[657],"lemino.docomo.ne.jp":[659],"digi.no":[660],"wetter3.de":[665],"kijk.nl":[667,668,735],"shownieuws.nl":[667,668],"crazygames.com":[669],"videzz.net":[670,671,672],"aram.zone":[675],"seeklogo.com":[676],"crackshash.com":[677],"456movie.com":[680],"hiddenleaf.to":[681],"wishflix.cc":[682],"infinityscans.xyz":[683,684,685,686,687],"canela.tv":[688,689],"genpick.app":[690,772],"kamababa.desi":[691],"desifakes.com":[691],"zinkmovies.in":[695],"lineupexperts.com":[696],"faceittracker.net":[697],"mt-soft.sakura.ne.jp":[698],"wired.com":[699,700],"thesciencetoday.com":[701],"iplayerhls.com":[702],"indianporngirl10.com":[703],"exploader.net":[704,705],"stream.offidocs.com":[706],"adultgamesworld.com":[707],"flixhouse.com":[708],"videezy.com":[709,903],"innal.top":[710],"rustorka.net":[710],"rustorka.top":[710],"qrcodemonkey.net":[714],"streamhls.to":[717],"goplay.su":[721,754,755,756],"pfps.gg":[724,725],"seelen.io":[726],"pornharlot.net":[727],"guum5.com":[728,822],"my4w.com":[728,822],"qa2h.com":[728,822],"tpz6t.com":[728,822],"tz7z9z0h.com":[728,822],"cerberusapp.com":[729,730],"fileszero.com":[731],"bmacanberra.wpcomstaging.com":[732],"cinemastervip.com":[733],"steamclouds.online":[733],"mmsmasala.com":[734],"nepalieducate.com":[737],"hydrogen.lat":[738],"ad4msan.com":[739],"elperiodicodearagon.com":[740],"kaliscan.io":[741],"musicbusinessworldwide.com":[742],"notunmovie.org":[744],"www.cc.com":[745,746,747,748],"forge.plebmasters.de":[749,750],"live.arynews.tv":[751],"91porn.com":[752],"artru.net":[753],"thertstv.com":[757],"justwatch.com":[760,761,872],"planetrugby.com":[763,768],"fullvideosporn.com":[764],"flixindia.xyz":[765],"hianime.se":[766],"forum.ixbt.com":[767],"golf365.com":[768],"guessthe.game":[771],"lineup11.net":[773,774,775],"phototrans.hu":[776],"octavestreaming.com":[779],"cokcok.stream":[780],"vidneo.cc":[781,782],"firmy.cz":[783,784],"narto-drama.com":[785],"link.softoroom.org":[786],"todaytvseries1.com":[787],"sledujfilmy.io":[788],"jalopnik.com":[791],"poweredbycovermore.com":[792,801],"dark-gaming.com":[794],"tiendaenlinea.claro.com.ni":[795,796],"epson.com.cn":[797,798,799],"gazzetta.gr":[800],"larazon.es":[802,803],"help.cashctrl.com":[804,805],"ds.163.com":[806,807,819],"bikeportland.org":[808,809],"unionpayintl.com":[810,811],"code.world":[812],"smartcharts.net":[812],"account.bhvr.com":[815,816,817,818],"hktvmall.com":[820],"aternos.org":[821],"bing.com":[823,824,864,865,887],"nontonx.com":[825,826,827,828],"igorslab.de":[829],"genshin-soku.com":[830,831,832,833,834],"xn--gckdevd5myivf.site":[830,831,832,833,834],"igualdad.iaa.csic.es":[835],"cizitensports.com":[836],"www.cambe.pr.gov.br":[837],"energiasolare100.it":[838],"joinusonline.net":[839],"capezio.com":[840,841],"chime.com":[840,841],"kkrt.com":[840,841],"monsterenergy.com":[840,841],"tidal.com":[840,841],"vimeo.com":[840,841],"destructoid.com":[844],"awkwardmom.com":[846],"fsm-media.com":[846],"helloflo.com":[846],"mwed.jp":[848],"sfr.fr":[851],"frogogo.ru":[852],"fort-shop.kiev.ua":[853],"ryaktive.com":[853],"cocokara-next.com":[854,855,856,857,858,859],"economictimes.com":[854,855,856,857,858,859],"fntimes.com":[854,855,856,857,858,859],"jawapos.com":[854,855,856,857,858,859],"linkedin.com":[861],"zhihu.com":[862,884],"mindbodygreen.com":[863],"fap18.net":[867],"xxxmom.net":[867],"speedporn.pw":[868],"youwatchporn.com":[868],"watchpornfree.info":[868],"isthereanydeal.com":[870,871],"mobygames.com":[874],"sport-passion.fr":[874,878,879],"shutupandtakemyyen.com":[876,877],"donanimhaber.com":[880],"f6s.com":[881],"landian.news":[883],"beaumontenterprise.com":[885],"houstonchronicle.com":[885],"boundless.com":[888],"ozlosleep.com":[889],"lexpress.fr":[891],"4gamers.com.tw":[892],"ici.radio-canada.ca":[893],"airtel.in":[895],"winclassic.net":[896],"gazeta.press":[897],"dev.to":[898,899],"dailytribune.com":[900],"denverpost.com":[900],"eptrail.com":[900],"julesburgadvocate.com":[900],"mainlinemedianews.com":[900],"pressenterprise.com":[900],"liquipedia.net":[902],"mediamarkt.de":[905],"webex.com":[908],"djs.sk":[909],"meeting.tencent.com":[910],"kick.com":[912,913]},"not":{}});
