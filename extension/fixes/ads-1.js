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
})({"fixes":[["removeJson","enabled","force_disabled"],["answerFetch","adsbygoogle"],["stopEval"],["stopOnRead","__eiPb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopScript","$","_sp_._networkListenerData"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","retrievalService"],["stopOnWrite","yafaIt"],["stopOnRead","LieDetector"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["stopOnRead","adblock_added"],["stopScript","setTimeout","admc"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopWindows"],["stopOnWrite","adcashMacros"],["stopOnRead","SBMGlobal.run.gramCallback"],["answerXhr","googlesyndication"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Date.prototype.toUTCString"],["stopOnRead","Adcash"],["removeText","script","/adbl/i"],["stopScript","$","lobster"],["stopOnWrite","openLity"],["stopScript","String.fromCharCode","shift"],["stopListener","","_0x"],["stopOnWrite","Adcash"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["stopScript","onload","open"],["stopOnRead","exoOpts"],["stopOnRead","doOpen"],["set","page_params.holiday_promo","true"],["stopOnWrite","ads_priv"],["set","adsEnabled","true"],["stopOnRead","document.dispatchEvent"],["stopOnRead","adBlockDetected"],["noPopAds"],["fastTimeout"],["stopOnRead","AaDetector"],["stopScript","ExoLoader"],["stopOnRead","_abb"],["removeText","script","window.open"],["stopOnRead","btoa"],["stopOnRead","Math.floor"],["stopOnWrite","AdBlockDetectorWorkaround"],["stopOnWrite","__htapop"],["stopScript","document.createElement","script"],["stopScript","Math","XMLHttpRequest"],["set","flashvars.adv_pre_vast",""],["set","flashvars.adv_pre_vast_alt",""],["set","x_width","1"],["stopListener","getexoloader"],["stopOnRead","popns"],["stopOnStack","navigator.userAgent","pushiserve"],["stopListener","load","creativeLoaded-"],["stopAnimation","exoframe"],["stopListener","/^load[A-Za-z]{12,}/"],["stopOnStack","document.createElement","rollexzone"],["stopTimeout","tick","1000"],["set","registerLazyExo","noopFunc"],["set","globalThis","null"],["stopOnRead","NREUM"],["set","adblock","false"],["set","__ads","true"],["stopScript","jQuery","ready"],["stopTimeout","checkAdblockUser","1000"],["stopTimeout","checkPub","6000"],["stopScript","atob","decodeURIComponent"],["set","console.clear","undefined"],["set","check_adblock","true"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopInterval","_0x"],["stopListener","","_blank"],["stopOnRead","ExoLoader.addZone"],["stopOnRead","console.clear"],["fastInterval","clearInterval"],["stopOnRead","exoJsPop101"],["set","cRAds","false"],["stopOnRead","r3H4"],["stopListener","load","2000"],["stopScript","document.querySelectorAll","popMagic"],["stopOnRead","AdservingModule"],["stopScript","ab1","ab2"],["stopListener","load","adb"],["stopOnRead","__Y"],["stopOnRead","__ads"],["stopTimeout","document.querySelectorAll","1000"],["stopTimeout","addEventListener","0"],["stopScript","btoa","BOOTLOADER_LOADED"],["set","console.clear","noopFunc"],["stopTimeout","nextFunction","2000"],["stopListener","load","nextFunction"],["stopListener","/DOMContentLoaded|load/","y.readyState"],["stopOnWrite","smrtSB"],["stopTimeout","byepopup","5000"],["stopWindows","_blank"],["set","puShown","true"],["answerFetch","openx"],["answerFetch","googlesyndication"],["stopTimeout","/adbl/i"],["stopOnWrite","adBlockDetected"],["stopListener","DOMContentLoaded","adlinkfly"],["stopTimeout","innerText","2000"],["stopScript","jQuery","document.cookie"],["stopOnRead","SmartWallSDK"],["stopScript","document.getElementById","adblock"],["set","cxStartDetectionProcess","noopFunc"],["stopOnRead","Abd_Detector"],["fastInterval","counter","2000"],["stopWindows","","10"],["stopOnWrite","$getWin"],["stopScript","$","blockAds"],["stopTimeout","debugger"],["stopOnRead","mm"],["stopListener","DOMContentLoaded","shortener"],["stopOnRead","require"],["set","caca","noopFunc"],["answerFetch","method:HEAD"],["stopOnRead","goafricaSplashScreenAd"],["stopScript","document.getElementById","try"],["answerXhr","/adnxs.com|onetag-sys.com|teads.tv|google-analytics.com|rubiconproject.com|casalemedia.com/"],["stopOnRead","popAdsClickCount"],["fastInterval","","","0"],["stopTimeout","redirectPage"],["stopListener","/^(?:click|mousedown)$/","_0x"],["stopTimeout","_0x","2000"],["stopScript","addEventListener","document.createElement"],["stopOnWrite","btoa"],["removeAttribute","srcdoc","iframe"],["stopScript","atob","decodeURI"],["stopScript","onload"],["stopOnRead","Aloader.serve"],["stopOnRead","app_vars.force_disable_adblock"],["set","adsBlocked","false"],["stopOnRead","_0x32d5"],["stopOnRead","glxopen"],["answerXhr","/googlesyndication|outbrain/"],["stopOnWrite","adsBlocked"],["fastInterval","timeLeft"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","googletag"],["set","adblockcheck","false"],["stopOnRead","htaUrl"],["stopTimeout","n.trigger","1"],["set","CnnXt.Event.fire","noopFunc"],["answerXhr","method:HEAD"],["stopOnRead","BetterJsPop"],["stopOnRead","setExoCookie"],["stopTimeout","adblock"],["removeText","script","delete window"],["stopTimeout","location.href"],["set","time","0"],["stopScript","eval","replace"],["removeText","script","adsbygoogle"],["stopTimeout","adBlocked"],["set","jQuery.adblock","1"],["stopInterval","_checkBait"],["stopOnWrite","close_screen"],["stopScript","document.createElement","onerror"],["stopTimeout","adsbygoogle"],["set","VMG.Components.Adblock","false"],["stopOnWrite","mockingbird"],["stopScript","onload","onclick"],["set","flashvars.protect_block",""],["set","flashvars.video_click_url","undefined"],["set","jQuery.adblock","false"],["stopScript","document.getElementById","banner"],["stopScript","$","#pageWrapper"],["stopTimeout","google_jobrunner"],["answerFetch","ads"],["stopScript","addEventListener","nextFunction"],["stopTimeout","myaabpfun","3000"],["stopOnRead","_wm"],["removeText","script","FingerprintJS"],["stopTimeout","showPopup"],["stopTimeout","()","1000"],["set","adBlocker","false"],["set","adBlockDetected","noopFunc"],["stopTimeout","window.open"],["stopOnWrite","killAdBlock"],["stopTimeout","innerHTML"],["set","google_tag_data","noopFunc"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["set","flashvars.popunder_url",""],["stopScript","$","urlForPopup"],["stopTimeout","checkStopBlock"],["stopListener","/^(?:click|mousedown)$/","ppu"],["set","is_adblocked","false"],["fastTimeout","","","0.02"],["stopListener","click","native code"],["stopScript","document.documentElement","break;case $."],["stopScript","document.oncontextmenu"],["stopScript","document.onmousedown"],["stopScript","document.onkeydown"],["stopListener","DOMContentLoaded","compupaste"],["stopOnRead","redirectURL"],["stopTimeout","ai_adb"],["stopOnRead","td_ad_background_click_link"],["stopOnRead","onload"],["stopOnRead","popjs"],["stopListener","DOMContentLoaded","/adblock/i"],["stopTimeout","/adblock/i"],["set","count","0"],["stopTimeout","adblock","5"],["stopOnRead","Popunder"],["stopTimeout","ag_adBlockerDetected"],["stopOnRead","initPu"],["stopOnRead","jsUnda"],["noBlockAdBlock"],["set","is_banner","true"],["fastTimeout","tick","1000","0.001"],["stopWindows","/^/","1"],["stopInterval","visibility","1000"],["stopTimeout","sadbl"],["stopOnRead","aclib"],["stopTimeout","brave_load_popup"],["stopOnRead","MessageChannel"],["set","jsUnda","noopFunc"],["stopEvalIf","ads"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["set","pr_okvalida","true"],["stopOnRead","scriptwz_url"],["stopScript","enlace"],["answerFetch","zomap.de"],["stopScript","$","AdBlock"],["stopOnWrite","adblock"],["stopOnRead","loadRunative"],["stopTimeout","AdBlock"],["stopOnRead","detectAdBlock"],["answerFetch","adsafeprotected"],["stopScript","String.prototype.charAt"],["stopOnRead","adsBlocked"],["stopTimeout","mdpDeBlocker"],["set","flashvars.adv_start_html",""],["stopTimeout","/_0x|debug/"],["stopInterval","/_0x|debug/"],["stopScript","adver"],["stopListener","/^(click|mousedown|mousemove|touchstart|touchend|touchmove)/","system.popunder"],["stopScript","loadTool","popping"],["set","canRunAds","true"],["stopListener","","bi()"],["stopOnWrite","showModal"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopScript","jQuery","adblock"],["stopOnRead","Connext"],["stopListener","","checkTarget"],["stopOnRead","adUnits"],["stopInterval","0x"],["stopOnRead","b2a"],["set","blockAdBlock","trueFunc"],["stopTimeout","bait"],["stopListener","click","popunder"],["removeText","script","adblock"],["stopScript","jQuery","adblocker"],["replaceText","script","/\\\"homad\\\",/"],["replaceText","script","useAdBlockDefend: true","useAdBlockDefend: false"],["set","window.__gv_org_tfa","undefined"],["stopListener","scroll","getElementById"],["stopTimeout","{r()","0"],["set","adsbygoogle","null"],["stopInterval","iframe"],["stopScript","globalThis","break;case"],["stopScript","$","btoa"],["stopOnRead","Number.isNaN"],["stopScript","document.onclick","popunder"],["answerXhr","adsbygoogle"],["stopRefresh"],["stopListener","","show"],["stopListener","/.?/","popMagic"],["stopTimeout","0x"],["stopScript","document.querySelectorAll","adConfig"],["stopOnRead","___tp"],["local","ADB_ACTIVE_STATUS","$remove$"],["stopOnRead","STREAM_CONFIGS"],["removeAttribute","target",".clickbutton"],["stopScript","addEventListener","google_ad_client"],["stopScript","$",".test"],["answerFetch","url:!luscious.net"],["set","Object.prototype.adblock_detected","false"],["stopTimeout","afterOpen"],["stopListener","load",".appendChild"],["set","adsbygoogle.loaded","true"],["set","ads_unblocked","true"],["stopScript","decodeURIComponent","ai_"],["stopTimeout","samOverlay"],["stopTimeout","bADBlock"],["stopScript","atob","_0x"],["stopTimeout","alert"],["set","adBlock","false"],["removeJson","ad_pods.0.ads.0.segments.0.media ad_pods.1.ads.1.segments.1.media ad_pods.2.ads.2.segments.2.media ad_pods.3.ads.3.segments.3.media ad_pods.4.ads.4.segments.4.media ad_pods.5.ads.5.segments.5.media ad_pods.6.ads.6.segments.6.media ad_pods.7.ads.7.segments.7.media ad_pods.8.ads.8.segments.8.media"],["stopTimeout","ads"],["stopListener","DOMContentLoaded","adsBlocked"],["stopWindows","ppcnt"],["removeAttribute","data-ppcnt_ads","main[onclick]"],["stopScript","addEventListener","blocker"],["stopScript","document.addEventListener","adsBlocked"],["stopInterval","innerHTML"],["removeText","script","random"],["stopTimeout",".call(null)","10"],["stopTimeout",".call(null)"],["removeText","script","DisplayAcceptableAdIfAdblocked"],["removeText","script","/==undefined.*body/"],["removeText","script","/popunder|isAdBlock|admvn.src/i"],["stopScript","ACtMan"],["removeJson","video.channel"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["replaceResult","atob","/.+/","","condition","/(www\\.[a-z]{8,16}\\.com|cloudfront\\.net)\\/.+\\.(css|js)$/"],["removeText","script","popMagic"],["stopListener","click","popMagic"],["stopScript","atob","/popundersPerIP[\\s\\S]*?Date[\\s\\S]*?getElementsByTagName[\\s\\S]*?insertBefore/"],["stopScript","clearTimeout","/popundersPerIP[\\s\\S]*?Date[\\s\\S]*?getElementsByTagName[\\s\\S]*?insertBefore/"],["stopOnWrite","_pop"],["stopListener","","popMagic"],["stopScript","WebAssembly","Promise"],["stopScript","matchMedia","l.parentNode.insertBefore(s"],["stopScript","document.createElement","l.appendChild(s)"],["stopScript","document.createElement","l.parentNode.insertBefore(s","/^data:/"],["stopCall","Document.prototype.createElement","\"script\"","prevent","litespeed/js"],["stopScript","document.dispatchEvent","myEl"],["removeText","script","/exoloader/i"],["stopTimeout","/loadMomoVip|loadExo|includeSpecial/"],["stopOnStack","document.createElement","loadNeverBlock"],["stopTimeout","appendChild"],["replaceText","script","a.onerror","xxx"],["removeText","script",";}}};break;case $."],["stopScript","Math","zfgloaded"],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopOnStack","Math.random","/\\st\\.[a-zA-Z]*\\s/"],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["stopOnRead","zfgstorage"],["stopListener","DOMContentLoaded","window.open"],["removeText","script","wpadmngr.com"],["removeText","script","\"adserverDomain\""],["stopScript","navigator","FingerprintJS"],["stopScript","addEventListener","HTMLAllCollection"],["set","PlayerConfig.config.CustomAdSetting","[]"],["set","univresalP","noopFunc"],["fastInterval","timer"],["stopWindows","!/prcf.fiyar|themes|pixsense|.jpg/"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopEvalIf","adsbygoogle"],["stopOnStack","document.querySelectorAll","/(?=^(?!.*(https|injectedScript)))/"],["removeText","script","/decodeURIComponent\\(escape|fairAdblock/"],["removeText","script","onerror"],["removeText","style","min-height:300px"],["stopOnWrite","ai_front"],["stopScript","b2a","ai_adb"],["stopListener","load","abDetectorPro"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["stopListener","DOMContentLoaded","src=atob"],["removeText","script","deblocker"],["stopScript","document.createElement","admiral"],["set","admiral","noopFunc"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/admiral|-engaged/","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","/window\\.admiral|adblockerDisabled/","excludes",",\\\""],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)/","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["set","gnt.x.uam","undefined","runAt","interactive"],["stopScript","document.createElement","decodeURI(decodeURI","/^data:/"],["stopListener","error","blocker"],["stopScript","admiral"],["removeText","script","loadAdmiralJs"],["editJson","..props.children.*[?.key==\"admiral-script\"]"],["editJson","..props.config.ad.enabled=false"],["editJson","..Admiral.isEnabled=false"],["editJson","..admiral=false"],["stopTimeout","error-report.com"],["stopTimeout","loader.min.js"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeText","script","HTMLIFrameElement"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["set","loadShield","noopFunc"],["set","adLight","true"],["replaceText","script","window.dataLayer =","/*start*/(function(){let link=document.createElement(\"link\");link.rel=\"stylesheet\";link.href=\"/css_renew/pc/common.css\";document.head.appendChild(link)})();document.currentScript.textContent=document.currentScript.textContent.replace(/\\/\\*start\\*\\/(.*)\\/\\*end\\*\\//g,\"\");/*end*/window.dataLayer ="],["replaceText","script","window.dataLayer =","/*start*/(function(){let link=document.createElement(\"link\");link.rel=\"stylesheet\";link.href=\"/_css/css.css\";document.head.appendChild(link)})();document.currentScript.textContent=document.currentScript.textContent.replace(/\\/\\*start\\*\\/(.*)\\/\\*end\\*\\//g,\"\");/*end*/window.dataLayer ="],["stopEvalIf","/content-loader\\.com|css-load\\.com|html-load\\.com/"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["stopTimeout","[native code]","500"],["replaceArgument","document.getElementById","0","json:\"freestar-bootstrap\"","condition","/^[A-Z][a-z]+_$/"],["removeText","script","KCgpPT57bGV0IGU"],["removeText","script","Ad-Shield"],["removeText","script","adrecover.com"],["stopCall","Element.prototype.setAttribute","\"data-sdk\"","abort"],["removeText","script","/wcomAdBlock|error-report\\.com/"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","/:\\[?window,/"],["removeText","script","&&window,"],["removeText","script",",window]"],["removeText","script","void 0||window,"],["removeText","script",").join(String.fromCharCode"],["removeText","script","\"nowprocket\""],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|siteActivateScripts/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["set","Object.prototype.htmlLoadScriptService.loadScript","noopFunc"],["editJson","..AdShield.isEnabled=false"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["removeText","script","/\"__adblocker\"|\"data-sdk\"/"],["removeText","script","antiAdBlockerHandler"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock/i"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["stopScript","WebAssembly","atob"],["set","document.ontouchend","null"],["set","document.onclick","null"],["replaceResult","Array.prototype.shift","/^.+$/s","","condition","https"],["stopOnStack","HTMLElement.prototype.click","_0x"],["set","urls","[]"],["stopWindows","","1"],["removeText","script","popupShown"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["stopOnStack","document.createElement","openNewTab"],["removeText","script","/h=decodeURIComponent|popundersPerIP|dtnoppu|adserverDomain/"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["removeText","script","popundersPerIP"],["click",["#player-option-1"],"","500"],["removeJson","ads playerAds"],["stopOnStack","document.createElement","displayLayer"],["stopListener","click","adId"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["stopScript","document.createElement","dataset.zone"],["removeJsonInFetch","adUrl","","propsToMatch",".azurewebsites.net"],["set","__NEXT_DATA__.runtimeConfig._qub_sdk.qubConfig.video.adBlockerDetectorEnabled","false"],["set","__NEXT_DATA__.runtimeConfig._qub_sdk.qubConfig.ad.adBlockerDetectorEnabled","false"],["removeText","script","sessionStorage.getItem"],["set","__ninjaAdMaxAbdLoaded","true"],["answerFetch","/gaid=","war:noop-vast2.xml"],["set","prebidConfig.steering.disableVideoAutoBid","true"],["stopTimeout","offsetHeight"],["stopTimeout","","100"],["stopTimeout","adbl"],["stopListener","","STORAGE2"],["stopListener","DOMContentLoaded","app_advert"],["answerFetch","doubleclick"],["removeText","script","/bait/i"],["removeText","script","offsetHeight"],["stopScript","document.addEventListener","POP_URL"],["replaceArgument","eval","0","repl:/\"popactive\":true/\"popactive\":false/"],["stopTimeout","checkAdblockUser"],["replaceText","script","window.lazyLoadOptions =","if(typeof ilk_part_getir===\"function\"){ilk_part_getir()}window.lazyLoadOptions =","sedCount","1"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["stopScript","document.addEventListener","initPop"],["set","app._data.ads","[]"],["stopListener","message","adsense"],["set","reklamlar","json:[{\"sure\":\"0\"}]"],["replaceText","script","skipButton.innerText !==","\"\" ==="],["replaceText","script","var controlBar =","skipButton.click();var controlBar =","sedCount","1"],["removeJsonInFetch","ads","","propsToMatch","/api/video"],["stopOnStack","document.createElement","createAgeModal"],["stopWindows","_blank","1","obj"],["removeText","script","/popup|arrDirectLink/"],["removeJson","pauseAd"],["removeText","script","\\x"],["stopListener","DOMContentLoaded","_0x"],["stopOnRead","HTMLIFrameElement"],["stopScript","document.getElementById",".style"],["stopTimeout","height"],["stopInterval","height"],["set","blockAdBlock._options.baitClass","null"],["stopScript","document.getElementById","adsbygoogle"],["stopEvalIf","show"],["stopTimeout","showModal"],["set","xpv","{}"],["set","xpv.v","true"],["stopScript","EventTarget.prototype.addEventListener",".clientHeight===0"],["set","ads_blocked","false"],["stopTimeout","check"],["stopOnStack","document.getElementById","adsBlocked"],["stopTimeout","gaData"],["answerFetch","popunder"],["stopTimeout","prompt","1000"],["fastInterval","countDown"],["stopTimeout","eabpDialog"],["stopListener","click","open"],["stopScript","onload","puHref"],["stopListener","error"],["removeAttribute","href","a[href*=\"/ads.php\"][target=\"_blank\"]"],["stopListener","load","/showModal|isBlanketFound/"],["stopTimeout","disableDeveloperTools"],["stopOnRead","checkCookieClick"],["stopOnRead","wpsite_clickable_data"],["stopScript","document.getElementsByClassName","offsetParent"],["removeJson","data.attributes.ssaiInfo.forecastTimeline data.attributes.ssaiInfo.vendorAttributes.nonLinearAds data.attributes.ssaiInfo.vendorAttributes.videoView data.attributes.ssaiInfo.vendorAttributes.breaks.[].ads.[].adMetadata data.attributes.ssaiInfo.vendorAttributes.breaks.[].ads.[].adParameters data.attributes.ssaiInfo.vendorAttributes.breaks.[].timeOffset"],["removeXml","xpath(//*[name()=\"MPD\"][.//*[name()=\"BaseURL\" and contains(text(),'dash_clear_fmp4') and contains(text(),'/a/')]]/@mediaPresentationDuration | //*[name()=\"Period\"][./*[name()=\"BaseURL\" and contains(text(),'dash_clear_fmp4') and contains(text(),'/a/')]])","",".mpd"],["stopOnRead","mnpwclone"],["removeAttribute","href","[href*=\"nihonjav\"]","stay"],["stopOnRead","doSecondPop"],["removeText","script","parentNode.removeChild"],["stopScript","atob","parentNode.removeChild"],["stopOnRead","rccbase_styles"],["stopOnWrite","__aaZoneid"],["stopListener","mouseup","decodeURIComponent"],["stopOnRead","adp"],["stopTimeout","window.location.href"],["stopOnStack","setTimeout","adsBlocked"],["set","Object.prototype.adblockFound","false"],["stopScript","document.getElementsByTagName","adn"],["stopOnWrite","__spotSettings"],["stopInterval","document.getElementById","10000"],["replaceText","script","var TIMER_MS = 40000;","var TIMER_MS = 0;"],["replaceText","script","get_offers();","get_offers(); setTimeout(function(){ $('.offer-link:first').trigger('click'); }, 100);"],["stopOnRead","isAdBlockActive"],["stopOnStack","_pop","_init"],["removeJson","cuepoints","cuepoints.[].start cuepoints.[].end cuepoints.[].start_float cuepoints.[].end_float"],["removeXml","Period[id*=\"-roll-\"][id*=\"-ad-\"]","","pubads.g.doubleclick.net/ondemand"],["answerFetch","/ads/banner"],["stopTimeout","Adb"],["stopOnRead","SPHMoverlay"],["fastInterval","_0x"],["stopOnStack","Math.round","onload"],["fastInterval","timer.remove"],["stopOnRead","google_jobrunner"],["stopOnRead","popupBlocker"],["stopScript","fetch","status"],["stopScript","document.getElementById","adsblock"],["fastInterval","timer","1000","0.001"],["answerXhr","pub.network"],["stopScript","document.addEventListener","adsbygoogle"],["stopInterval","daadb"],["fastInterval","skipOptions"],["removeJson","testadtags ad"],["set","history.pushState","noopFunc"],["set","google_unique_id","6"],["removeJsonInFetch","response.timeline.elements.[-].advertiserId","","propsToMatch","url:/api/v2/tabs/for_you"],["removeClass","cnx-ad-container|cnx-ad-bid-slot"],["stopListener","scroll","innerHeight"],["answerXhr","googlesyndication","a.getAttribute(\"data-ad-client\")||\"\""],["stopOnStack","setTimeout","ads"],["stopOnStack","Math.random","inlineScript"],["stopListener","load","/nextFunction|2000/"],["answerXhr","mahimeta"],["stopScript","Math","localStorage['\\x"],["stopOnRead","fallbackAds"],["stopListener","click","popurl"],["stopScript","Math.imul"],["stopScript","setTimeout","void 0"],["set","Object.prototype.ads.nopreroll_","true"],["removeText","script","popunder"],["removeText","script","adbl"],["stopScript","jQuery","No"],["set","SD_IS_BLOCKING","false"],["stopListener","","isBlocking"],["set","Object.prototype.isNoAds","{}"],["fastTimeout","countdown"],["fastInterval","counter"],["stopOnStack","onload","/app.js"],["answerFetch","dqst.pl"],["fastInterval","contador"],["stopListener","DOMContentLoaded","atob"],["stopScript","document.addEventListener","adjsData"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["stopTimeout","()","150"],["set","passthetest","true"],["removeText","script","googlesyndication"],["stopOnRead","checkBlock"],["stopScript","Math.floor","urls.length"],["stopScript","document.getElementById","innerHTML"],["stopOnRead","console.warn"],["stopScript","confirm","location"],["cookie","modal_cookie","yes","",""],["stopScript","goToURL"],["set","ad_blocker_active","false"],["stopScript","dataLayer","detectAdBlock"],["fastInterval","count"],["stopWindows","!/^\\//"],["stopScript","document.getElementById","fakeElement"],["answerXhr","adx"],["removeAttribute","disabled","button#getlink"],["removeAttribute","disabled","button#gotolink"],["removeJson","result.ads"],["set","navigator.brave","undefined"],["removeJson","items.[-].potentialActions.0.object.impressionToken items.[-].hasPart.0.potentialActions.0.object.impressionToken"],["removeJson","context.adsIncluded"],["stopTimeout","refresh"],["stopTimeout","location.href","3000"],["answerFetch","/cloudfront|thaudray\\.com/"],["set","vastEnabled","false"],["straightenLinks","a[href^=\"https://azrom.net/\"][href*=\"?url=\"]","?url"],["fastInterval","time","","0.02"],["stopCall","eval","\"adsBlocked\""],["removeJson","*.tanya_video_ads"],["set","feature_flags.interstitial_ads_flag","false"],["set","feature_flags.interstitials_every_four_slides","false"],["stopScript","atob","Uint8Array"],["fastInterval","consoleLoaded?clearInterval"],["local","WPadbd","$remove$"],["stopScript","document.createElement","window.open"],["removeText","script","AdBlock"],["set","googleAd","true"],["stopScript","String.fromCharCode","fetch"],["stopWindows","cpmecs"],["cookie","ads","off","",""],["stopTimeout","/adlink/i"],["stopTimeout","ab"],["set","slideShow.displayInterstitial","true"],["stopTimeout","displayMessage"],["stopScript","document.addEventListener","openPopup"],["removeText","#text","スポンサードリンク"],["removeText","#text","/\\[vkExUnit_ad area=(after|before)\\]/"],["stopScript","addEventListener","MutationObserver"],["stopTimeout","onDetected"],["removeText","script","navigator.brave"],["stopOnRead","VAST"],["replaceText","script","/reymit_ads_for_categories\\.length>0|reymit_ads_for_streams\\.length>0/g","false"],["click",["div[class^=\"css-\"][style=\"transition-duration: 0s;\"] > div[dir=\"auto\"][data-testid=\"needDownloadPS\"]"]],["stopOnWrite","auto_safelink"],["stopTimeout","siteAccessPopup"],["removeText","script","end_click"],["answerFetch","dai_iframe"],["stopTimeout","adBlockDetected"],["removeText","script","app_checkext"],["stopTimeout","popUnder"],["stopScript","document.querySelector","adblock"],["removeJson","avails"],["removeJsonInFetch","avails","","propsToMatch","amazonaws.com"],["removeText","script","await"],["stopInterval","analytics.initialized"],["stopListener","click","isOpened"],["removeText","script","axios"],["removeText","script","/charAt|XMLHttpRequest/"],["removeText","script","AdBlockEnabled"],["removeText","script","window.location.replace"],["stopOnWrite","popName"],["removeJson","response.ads"],["removeJsonInFetch","response.ads","","propsToMatch","/api"],["removeXml","xpath(//*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start | //*[name()=\"Period\"][.//*[name()=\"BaseURL\" and contains(text(),'adease')]])","[media^=\"A_D/\"]",".mpd"],["removeJson","adease adeaseBlob vmap","adease"],["removeText","script","Exo"],["answerFetch","/adsbygoogle|doubleclick/"],["removeJson","session.showAds"],["answerFetch","googletagmanager"],["replaceInXhr","\"ads_disabled\":false","\"ads_disabled\":true","payments"],["removeText","script","Number"],["set","HTMLImageElement.prototype.onerror","undefined"],["removeText","script","pop.doEvent"],["stopTimeout","adblocker"],["click",["#no-thanks-btn"]],["removeClass","rodo","body.rodo"],["set","rodo.checkIsDidomiConsent","noopFunc"],["removeText","script","Ads"],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\":\"cors\"}"],["replaceText","script","buton.setAttribute","location.href=urldes;buton.setAttribute"],["stopTimeout","EzoIvent"],["answerFetch","/doubleclick|googlesyndication|vlitag/","length:10","{\"type\": \"cors\"}"],["stopListener","DOMContentLoaded","overlays"],["stopScript","checkAdsBlocked"],["removeText","script","/hasAdblock|detect/"],["answerXhr","/googlesyndication|nitropay/"],["stopOnWrite","uBlockActive"],["stopScript","document.addEventListener","/google_ad_client/"],["answerFetch","adsbygoogle","war:googlesyndication_adsbygoogle.js"],["fastInterval","","1000","0.001"],["fastTimeout","countdown","*","0.001"],["stopScript","$","popCookie"],["cookie","show_only_once_per_day","1","",""],["cookie","show_only_once_per_day2","1","",""],["removeText","script","document.createTextNode"],["fastTimeout","startDownload","8000"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["stopScript","$","popup"],["answerFetch","havenclick"],["set","showPopunder","noopFunc"],["set","Object.prototype.prerollAds","[]"],["stopTimeout","readyWait"],["set","Object.prototype.setNeedShowAdblockWarning","noopFunc"],["cookie","npabp","1","",""],["stopTimeout","detectAdblock"],["set","PageLoader.DetectAb","0"],["replaceText","script","window._taboola =","(()=>{const e={apply:(e,o,l)=>o.closest(\"body > video[src^=\\\"blob:\\\"]\")===o?Promise.resolve(!0):Reflect.apply(e,o,l)};HTMLVideoElement.prototype.play=new Proxy(HTMLVideoElement.prototype.play,e)})();window._taboola ="],["cookieAndReload","dummy","1","",""],["set","Object.prototype.ADBLOCK_DETECTION",""],["editJson",".features.*[?.slug==\"adblock-detection\"].enabled=false"],["answerXhr","/ad/"],["stopWindows","!hidan.sh"],["replaceText","script","!seen","false"],["removeText","script","/interceptClickEvent|onbeforeunload|popMagic|location\\.replace/"],["stopScript","onbeforeunload","ask"],["stopScript","addEventListener","location.replace"],["stopScript","navigator","interceptClickEvent"],["stopTimeout","location.replace"],["cookieAndReload","clicked","1","",""],["stopScript","gtag","adblock"],["stopListener","click","attached","elements","div[class=\"share-embed-container\"]"],["stopScript","document.getElementById","ablk"],["replaceText","script","this.ads.length > this.ads_start","1==2"],["stopEvalIf","/ads|chp_?ad/"],["local","forcefeaturetoggle.enable_ad_block_detect","false"],["stopScript","setTimeout","aclib.runPop"],["removeAttribute","onclick","button[onclick*=\"open\"]"],["stopListener","click","clicksCount"],["stopListener","DOMContentLoaded","length"],["set","Element.prototype.closest","falseFunc"],["stopScript","Math.floor","src_pop"],["stopWindows","zigi_tag_id","10","obj"],["set","adsbygoogle_ama_fc_has_run","true"],["stopScript","clearTimeout","popundersPerIP"],["stopInterval","aclib"],["stopOnStack","document.createElement","createInvisibleTrigger"],["removeJson","playlist.movie.advertising.ad_server"],["stopListener","click","PopUnder"],["stopScript","document.addEventListener","location.href"],["replaceText","script","window.dataLayer =","(()=>{const time=parseInt(document.querySelector(\"meta[http-equiv=\\\"refresh\\\"]\").content.split(\";\")[0])*1000+1000;setTimeout(()=>{document.body.innerHTML=document.body.innerHTML},time)})();window.dataLayer =","sedCount","1"],["removeText","script","/h=decodeURIComponent|popundersPerIP|window\\.open|\\.createElement/"],["removeText","script","/_0x|brave|onerror/"],["stopTimeout","/Executed|modal/"],["set","HTMLScriptElement.prototype.onerror","undefined"],["stopOnRead","document.documentElement.clientWidth"],["answerXhr","outbrain.com","outbrain"],["answerXhr","s4.cdnpc.net/front/css/style.min.css","slider--features"],["answerXhr","s4.cdnpc.net/vite-bundle/main.css","data-v-d23a26c8"],["answerXhr","cdn.taboola.com/libtrc/san1go-network/loader.js","feOffset"],["answerXhr","taboola"],["stopTimeout","/adblock|isblock/i"],["removeText","script","setADBFlag"],["stopListener","click","window.open"],["stopScript","document.getElementById","window.open"],["removeText","script","ads_block"],["removeFromPlaylist","dclk_video_ads",".m3u8"],["removeJson","ads breaks cuepoints times"],["removeClass","ad-controls",".bitmovinplayer-container.ad-controls"],["removeJsonInFetch","streamProviders.[].adPlaylist streamProviders.[].ads","","propsToMatch","playback."],["stopOnRead","odabd"],["answerXhr","pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?ord=","b.google_reactive_tag_first"],["answerXhr","sbs.demdex.net/dest5.html?d_nsid=0&ord=","Demdex.canSetThirdPartyCookies"],["answerXhr","securepubads.g.doubleclick.net/pagead/ima_ppub_config?ippd=https%3A%2F%2Fwww.sbs.com.au%2Fondemand%2F&ord=","[\"4117\"]"],["fastInterval","circle_animation"],["fastTimeout","CountBack","990"],["fastTimeout","","","0"],["stopScript","JSON.stringify"],["set","__videoPlayerData.popunder","undefined"],["removeJsonInXhr","movie.advertising","","propsToMatch","/playlist?"],["editJsonInXhr",".mandatoryAdvertising=false","/player/configuration"],["stopScript","MutationObserver","removedNodes.forEach"],["answerFetch","/doubleclick|google-analytics/"],["removeText","script","/adblock|Cuba|noadb|popundersPerIP/i"],["stopScript","fetch","adb"],["stopWindows","_blank","1"],["stopListener","DOMContentLoaded","adBlockNotice"],["stopTimeout","adBlockerModal"],["stopTimeout","","10000-15000"],["stopTimeout","/adex|loadAds|adCollapsedCount|ad-?block/i"],["stopInterval","/adex|loadAds|adCollapsedCount|ad-?block/i"],["stopAnimation","location.reload"],["stopListener","error","/function\\([a-z]\\){[a-z]\\([a-z]\\)}/"],["set","OneTrust","{}"],["stopEvalIf","/adb/i"],["cookieAndReload","godbayadblock","godbayadblock"],["stopListener","DOMContentLoaded","detect"],["replaceText","script","/function _.*JSON.*}}/gms","function checkName(){const a = document.querySelector(\".monsters .button_wrapper .button\");const b = document.querySelector(\"#nick\");const c = \"/?from_land=1&nick=\";a.addEventListener(\"click\", function () {document.location.href = c + b.value;}); } checkName();"],["replaceText","script","/document.body.appendChild.*;/"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopWindows","!/^\\/|_self|alexsports|nativesurge/"],["replaceText","script","if (_detectWebView())","return false;if (_detectWebView())"],["stopListener","error","/adblock/i"],["removeText","script","/admiral/i"],["cookie","pum-32600","true","",""],["cookie","pum-44957","true","",""],["stopWindows","/^ [-\\d]/"],["stopListener","DOMContentLoaded","checkAdBlocker"],["set","uas","[]"],["removeText","script","justDetectAdblock"],["stopTimeout","sub"],["replaceText","script","/self.+ads.+;/"],["set","pre_roll_url"],["set","post_roll_url"],["editJsonInFetch",".result.PlayAds=false","propsToMatch","/api/get-urls"],["stopTimeout","/adsbygoogle|dispatchEvent/"],["stopListener","DOMContentLoaded","OfferwallSessionTracker"],["replaceText","script","jQuery.fn.center","window.addEventListener(\"load\",()=>{if (typeof load_3rdparties===\"function\"){load_3rdparties()}});jQuery.fn.center"],["stopTimeout",".redirected"],["stopTimeout","TNCMS.DMP"],["stopScript","document.addEventListener","fallback"],["stopScript","document.querySelectorAll",".ad-slot"],["stopInterval",".submit"],["stopOnRead","puOverlay"],["click",["button[aria-label^=\"Voir une\"]"]],["click",["button[aria-label=\"Lancer la lecture\"]"]],["removeText","script","function(error)"],["editJsonInFetch","..data.expectingAds=false","propsToMatch","/profile"],["local","gtv_adfree_status_v1","{\"active\":true,\"checkedAt\":$now$,\"expiresAt\":0,\"emailMasked\":null}"],["fastTimeout","adRendered","*","0.001"],["removeText","script","/^/gms","excludes","__INITIAL_STATE__"],["replaceText","script","/$/gms","(()=>{const url=__INITIAL_STATE__.page.clickthroughPageData.url;if(url){window.location.href=url}})();","condition","__INITIAL_STATE__"],["removeText","script","/offsetHeight|\\.test/"],["removeText","script",".onerror"],["answerFetch","mode:no-cors","length:10","{\"type\": \"opaque\"}"],["replaceArgument","Object.getOwnPropertyDescriptor","1","json:\"none\"","condition","onerror"],["stopTimeout","window.getComputedStyle"],["removeText","script","/request|_0x/"],["removeText","script","/_0x|'innerHTML'/"],["local","pbs_action_taken","true"],["local","pbs_action_time","$now$"],["removeText","script","const popup"],["stopScript","btoa","replace"],["replaceText","script","/.*/gms","window.__adbLevel = 0; window.__adbScore = 0;","condition","bait"],["removeText","script","monetag"],["answerXhr","/admaven|adspyglass/"],["removeText","script","\"reverse\""],["stopListener","/ADBLOCK|ADSENSE/"],["removeText","script","offsetParent"],["removeText","script","data:image/png"],["stopTimeout","=void 0"],["removeJsonInXhr","cue_points","","propsToMatch","/playback"],["editJsonInXhr","..ads_enabled=\"0\"","propsToMatch","/playback"],["stopTimeout","OzB.adb"],["removeText","script","/adBottomWrap|doubleclick/"],["stopOnRead","shaman"],["editJson",".bannerConfig..advertise.*"],["removeText","script","'shift']());"],["editJsonInXhr",".data.*[?.hasAd==true]","propsToMatch","/card/fill"],["local","/^app:/","$remove$"],["stopTimeout","/bait|AdBlock/i"],["set","Object.prototype.adService.initialize","noopFunc"],["removeAttribute","class|style","div[id^=\"los40_gpt\"]"],["set","huecosPBS.nstdX","null"],["removeJson","config.globalInteractions.[].bsData"],["set","DTM.trackAsyncPV","noopFunc"],["answerXhr","mobileanalytics"],["answerXhr","/api/analytics"],["set","DD_RUM.addTiming","noopFunc"],["set","iom","{}"],["set","iom.c","noopFunc"],["set","populateClientData4RBA","noopFunc"],["set","UOLPD","{}"],["set","UOLPD.dataLayer","{}"],["set","__configuredDFPTags","{}"],["set","AnalyticsEventTrackingJS","{}"],["set","AnalyticsEventTrackingJS.addToBasket","noopFunc"],["set","AnalyticsEventTrackingJS.trackErrorMessage","noopFunc"],["set","jad","undefined"],["set","TRC","{}"],["set","TRC._taboolaClone","[]"],["set","turnerAnalyticsObj","{}"],["set","turnerAnalyticsObj.setVideoObject4AnalyticsProperty","noopFunc"],["set","turnerAnalyticsObj.getVideoObject4AnalyticsProperty","noopFunc"],["set","moatPrebidApi","{}"],["set","moatPrebidApi.getMoatTargetingForPage","noopFunc"],["fastTimeout","adConfig","*","0.001"],["set","adex","{}"],["set","adex.getAdexUser","noopFunc"],["set","Adkit","noopFunc"],["set","dapTracker","{}"],["set","dapTracker.track","noopFunc"],["set","newrelic","{}"],["set","newrelic.setCustomAttribute","noopFunc"],["set","adobeDataLayer","{}"],["set","adobeDataLayer.push","noopFunc"],["set","_satellite.kpCustomEvent","noopFunc"],["answerXhr","/vast.php?"],["answerXhr","/click\\.com|preroll|native_render\\.js|acscdn/","length:10001"],["stopTimeout","]();}","500"],["stopTimeout","/^\\s*function\\s*\\(\\s*\\)\\s*{\\s*[a-zA-Z]{1,2}\\s*\\(.{1,10}$/"],["stopTimeout","/bjwywsj|bhhsywi|caoampzpue|2147|00z0oq|qrqwrruqwwtz|kA_z3az21|trwqqkzka1c2|oon\\=\\\"cy|zaz,ee/"],["stopTimeout","/function\\(\\)\\s*\\{\\s*var .{70,300}\\s*\\)\\s*\\}\\s*$/","4000-6000"],["stopTimeout","console["],["stopScript","Math.random","parseInt(localStorage['\\x"],["answerFetch","g.doubleclick.net","length:100000"],["replaceArgument","String.prototype.includes","0","","condition","/Copyright|doubleclick$/"],["answerFetch","favicon","length:252"],["stopListener","load","showFallbackModal"],["addHtml","#historicaerials_g_728x90_ATF","<div id=\"google_ads_iframe_/22597447651/historicaerials_g_728x90_ATF_0__container__\"><iframe id=\"google_ads_iframe_/22597447651/historicaerials_g_728x90_ATF_0\" width=\"2\" height=\"2\" data-load-complete=\"true\"></iframe></div>"],["set","Object.prototype.hasRightPartnership","falseFunc"],["set","Object.prototype.hasLeftPartnership","falseFunc"],["set","Object.prototype.hasTopPartnership","falseFunc"],["set","Object.prototype.hasBottomPartnership","falseFunc"],["removeText","script","TextDecoder"],["removeText","script","/document\\.currentScript\\.remove|0x0/"],["stopScript","document.createElement",".onerror"],["stopScript","WebSocket","event.data"],["stopOnStack","XMLHttpRequest","/wp-content"],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["stopScript","document.getElementsByTagName",".pubads"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["removeText","script","\"data-adm-url\""],["removeText","script","\"v4ac1eiZr0\""],["removeText","script","NREUM"],["local","plausible_ignore","true"],["set","OfflineAudioContext","undefined"],["set","navigator.bluetooth","undefined"],["stopScript","document.createElement",".js"],["removeText","script","api.dataunlocker.com"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["answerXhr","method:POST"],["stopOnRead","dataLayer"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","a[href^=\"https://go.redirectingat.com?url=http\"]","?url"],["straightenLinks","a[href^=\"https://steamcommunity.com/linkfilter/?url=http\"]","?url"],["straightenLinks","a[href^=\"https://steamcommunity.com/linkfilter/?u=http\"]","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","body a[href*=\"/Proxy.ashx?\"][href*=\"GR_URL=http\"]","?GR_URL"],["removeCookies","realm.cookiesAndJavascript"],["cookie","bitmovin_analytics_uuid","OK","",""],["removeCookies","kt_ips"],["removeCookies","/^(_pc|cX_)/","when","scroll keydown"],["removeCookies","/^(ev|vocuser)_/","when","scroll keydown"],["local","uuid","$remove$"],["removeCookies","/_HFID|mosb/"],["removeCookies","anonymous_user_id"],["removeCookies","/^ig-|ph_phc_/","when","scroll keydown"],["local","/^ph_phc_/","$remove$"],["session","/^ph_phc_/","$remove$"],["cookie","trk","","0","","domain",".4game.ru"],["local","/fingerprint|trackingEvents/","$remove$"],["local","uw-uid","$remove$"],["local","_gal1","$remove$"],["straightenLinks","a[href*=\"https://www.pepper.ru/visit/\"][title^=\"https://\"]","[title]"],["straightenLinks","a[href*=\"https://www.promodescuentos.com/visit/\"][title^=\"https://\"]","[title]"],["answerFetch","eventing"],["replaceInFetch","/#rcmrclid=[a-zA-Z0-9]+/g","","rcm.rambler.ru"],["session","nxt_is_incognito","false"],["answerFetch","method:POST body:zaraz"],["straightenLinks","a.btn[href^=\"https://zxro.com/u/?url=http\"]","?url"],["removeCookies","/^DEVICEFP/"],["cookie","DEVICEFP","00000000000","","","domain",".hoyolab.com"],["cookie","DEVICEFP_SEED_ID","","0","","domain",".hoyolab.com"],["cookie","DEVICEFP_SEED_TIME","","0","","domain",".hoyolab.com"],["local","APMPLUS1000165","$remove$"],["answerFetch","method:POST body:tracker"],["stopOnRead","WebAssembly"],["answerFetch","hostingcloud.racing"],["answerXhr","ceros.com/a?data"],["stopInterval","fetch"]],"sites":{"focus.de":[0,11,273,316,317],"camcam.cc":[1,356],"f4scdn.com":[1,110],"animeshqip.org":[1,359,793],"thetemp.email":[1],"nudecelebforum.com":[2,100,101],"hard-tubesex.com":[2,146],"lesbianfantasyxxx.com":[2,146],"pornokeep.com":[2,146],"up-load.io":[2,95,105,344],"hindiporno.pro":[2,146],"indianbestporn.com":[2,146],"freebigboobsporn.com":[2,146],"blowxxxtube.com":[2,146],"tubepornasian.com":[2,146],"pornmaturetube.com":[2,146],"fineretroporn.com":[2,146],"hotpussyhubs.com":[2,146],"modelsxxxtube.com":[2,146],"nudismteens.com":[2,22,95],"pornonote.pro":[2,146],"pornoaid.com":[2,146],"hqmaxporn.com":[2,146],"stvid.com":[2],"newslive.com":[2],"hitomi.la":[2,18,322,329],"anallievent.com":[3],"measuringflower.com":[3],"mjsbigblog.com":[3,235,236],"the-military-guide.com":[3],"the2seasons.com":[3],"zeroto60times.com":[3],"bargainbriana.com":[3,235,236],"betterbuttchallenge.com":[3,235,236],"bike-urious.com":[3,235,236],"eartheclipse.com":[3,235,236],"homestratosphere.com":[3,235,236],"katiescucina.com":[3,235,236,435],"letsworkremotely.com":[3,235,236],"redcarpet-fashionawards.com":[3,235,236],"savingadvice.com":[3,235,236,436],"stevivor.com":[3,235,236],"theavtimes.com":[3,235,236],"youmath.it":[4,134,135],"redensarten-index.de":[4,225],"eskarock.pl":[4],"freecoursesite.com":[5,167],"kitchennovel.com":[5],"audiobooks4soul.com":[5],"choiceofmods.com":[5],"gezegenforum.com":[5],"laptechinfo.com":[5],"seriesperu.com":[5,628],"azrom.net":[5,284,361,626],"pkbiosfix.com":[5,636],"heatworld.com":[6],"muthead.com":[6],"techradar.com":[6,396,398,427,953],"nintendolife.com":[6],"ddlvalley.me":[7],"skidrowcrack.com":[7],"uptobox.com":[7,16,233],"cpmlink.net":[7,29,40,87,322],"xrivonet.info":[7,16,25,139],"f1livegp.net":[7],"dl-protect.link":[8],"embed.st":[8],"golfstreams.me":[8],"qatarstreams.me":[8,188,230,807,808],"seir-sanduk.com":[8,322],"vecloud.eu":[8,347],"topembed.pw":[8],"codeproject.com":[9,12],"goldderby.com":[9,377,396,397,398,420,929],"headlinepolitics.com":[9],"heraldscotland.com":[9,400],"faz.net":[10],"eurogamer.pt":[11],"vg247.com":[11,13],"asd.homes":[14],"fuqer.com":[15,18,51],"sokobj.com":[15],"2japaneseporn.com":[15],"minecraft-forum.net":[16],"iir.ai":[16,18,41,62,147,297],"geo.fr":[17,81,125,396,398,425,876],"1337x.unblock2.xyz":[18,57,58],"linkrex.net":[18,41,60,322],"turbobit.net":[18,29,51,685],"femdomtb.com":[18,117],"pornvideotop.com":[18,165],"tryboobs.com":[18,22],"bitlk.com":[18,41],"shrink-service.it":[18,982],"teensporn.tv":[18,49],"porndrake.com":[18,66,339],"pornoaffe.com":[18,66,339],"pornotom.com":[18,66,339,555],"loader.to":[18],"theblissempire.com":[18,41,147],"freesoccer.net":[18],"gamesite.info":[18],"mangasite.org":[18],"productkeysite.com":[18],"seriesite.net":[18],"sitetorrent.com":[18],"watchsite.net":[18],"youapk.net":[18],"mobdi3ips.com":[19],"javaguides.net":[19],"tudo-para-android.com":[19],"informer.com":[20],"nflstreams.me":[21,206,322,353],"xxxparodyhd.net":[22,25,947],"bustybloom.com":[22,39],"pornxp.com":[22,53,85,95],"xxxdessert.com":[22],"manhwa18.cc":[22,95],"ebooksyard.com":[23],"gaydelicious.com":[23,322],"freebulksmsonline.com":[23],"buydekhke.com":[23],"udoyoshi.com":[23],"ilifehacks.com":[23],"googledrivelinks.com":[23,50],"kangkimin.com":[24,40],"arstechnica.com":[24,374,376],"epicurious.com":[24],"vanityfair.com":[24],"shooshtime.com":[25,545],"webdesigndev.com":[25],"imageweb.ws":[25],"porcore.com":[25,95,111],"cwtvembeds.com":[25,178,179],"ucptt.com":[25,322],"adsafelink.com":[25,41,147],"imagehaha.com":[25,262],"luscious.net":[25,89,95,294,295,329],"funzen.net":[25,249],"fatwhitebutt.com":[25,87,95],"javguard.club":[25,296,355],"playmogo.com":[25,29,322,442,443,444],"vidply.com":[25,29,347,442,443,444],"dsvplay.com":[25,95,322,445],"alejandrocenturyoil.com":[25,83,278,445],"ericeastweight.com":[25,83,278,445],"jeremyparticipantanything.com":[25,83,278,445],"jessicayeahcatch.com":[25,83,278,445],"jilliandescribecompany.com":[25,83,278,445],"rebeccacostthousand.com":[25,83,278,445],"walterprettytheir.com":[25,83,278,445],"stbturbo.xyz":[25,193,453,454],"trailerhg.xyz":[25,193,453,454],"mdzsmutpcvykb.net":[25,456],"streamnoads.com":[25,31,188,206,322,341,457,458,459],"tapenoads.com":[25,31,206,322,457,458,459],"easyvidplayer.com":[25,85,268,463,464],"rpmplay.online":[25],"beeg.party":[25],"downloadtwittervideo.com":[25],"netu.ac":[25,156,535],"hianime.to":[25,341],"vrporngalaxy.com":[25],"shemalestube.com":[25],"hxfile.co":[25,322,341],"fapcat.com":[25],"okmusi.com":[25],"moonmov.pro":[25],"nosteamgames.ro":[25,187],"uploadgig.com":[25],"streamvid.net":[25,204,206,269,278,322,637],"filemirage.com":[25],"furher.in":[25],"anichin.top":[25],"y2down.cc":[25],"javturbo.xyz":[25],"398fitus.com":[25,347,720],"byseqekaho.com":[25,347,720],"bysesayeveum.com":[25,347,720],"pastetot.com":[25],"fansmega.com":[25],"iedprivatedqu.com":[25],"sex-empire.org":[25],"flvto.com.co":[25],"sexmazahd.com":[25],"oaaxpgp3.xyz":[25,580],"swiftuploads.com":[25,638,745,746,747,748],"scoreland.name":[25],"filmy4wap.co.in":[25,283,758,759],"sssinstagram.com":[25],"wvt.free.nf":[25,361,772],"unlimitedfiles.xyz":[25],"thotchicks.com":[25,85],"animez.org":[25,85,347],"abstream.to":[25,791,792],"afreesms.com":[25],"netmovies.to":[25,354],"ripplehub.site":[25,806],"s1p1cd.com":[25],"strmup.cc":[25],"mangabats.com":[25],"manganato.gg":[25],"cuevana.is":[25],"cdn1.site":[25,322,347,817],"notunmovie.net":[25],"xflixbd.com":[25],"v2movies.click":[25],"straemplay.org":[25,831],"movix.blog":[25,832,833],"myvidplay.com":[25,322,347],"game-repack.site":[25],"poophq.com":[25,206,347,856,905,906,907,908,909,910,911],"ebook3000.com":[26],"citethisforme.com":[27],"bi-girl.net":[28,265,361,364],"samuraiscan.org":[28],"ctrmarketingsolutions.com":[28,369],"myproplugins.com":[28,369],"richieashbeck.com":[28,369],"techtrim.tech":[28,113],"pigeonburger.xyz":[28],"comentariodetexto.com":[28,308],"intro-hd.net":[28,32,361,689],"supforums.com":[28,148,157],"btv.bg":[28,113],"simpmusic.org":[28,682,842,843],"porntube18.cc":[29,91,95],"xxxonline.cc":[29,91,95],"onlinexxx.cc":[29,91,95],"1plus1plus1equals1.net":[30,435],"exposestrat.com":[31],"m2list.com":[31,127],"rojadirectaenvivo.pl":[31],"smartermuver.com":[31,341],"sportsnest.co":[31],"kaas.ro":[31,230],"fromwatch.com":[31,230,460],"nodo313.net":[32],"wetter.com":[33,412],"at.wetter.com":[34],"freeomovie.to":[35,95,228,322],"letmejerk6.com":[36,38],"dlapk4all.com":[36,150],"xsanime.com":[36,86,89],"vidlo.us":[36,343],"gogoanime.co.in":[37],"flstv.online":[37],"onloop.pro":[37],"vidlink.pro":[37,110,230,752,753,754],"pornerbros.com":[38,47,48,49],"anysex.com":[38,42,49,89,162,278],"pornhub-sexfilme.net":[38,337,338],"hentaigo.com":[39,93],"pussytorrents.org":[39],"boobgirlz.com":[39],"guruofporn.com":[39],"jesseporn.xyz":[39],"wantedbabes.com":[39,49],"babepedia.com":[39],"myporntape.com":[39],"ur.ly":[40],"1ink.cc":[40],"soft112.com":[40],"onifile.com":[40,322,346],"iklandb.com":[40,322],"fairyanime.com":[40],"juegos.eleconomista.es":[40,52],"exeo.app":[41,188],"cutdl.xyz":[41,147],"sleazyneasy.com":[42,63,64,65],"javqis.com":[42],"faps.club":[43],"hdporn.net":[44,45],"pornluck.com":[46],"vidd.se":[46],"flashingjungle.com":[49,254],"xcafe.com":[49,51,257],"pornpaw.com":[49,95],"dawntube.com":[49],"fuckslutsonline.com":[49],"javteentube.com":[49],"lustyspot.com":[49],"oldgrannylovers.com":[49],"pornuploaded.net":[49],"realbbwsex.com":[49],"allafricangirls.net":[49,95],"nude-teen-18.com":[49,95],"live-tv-channels.org":[50,169],"verteleseriesonline.com":[50,228],"eoreuni.com":[50],"androidgreek.com":[50],"tpaste.io":[50],"pornoxo.com":[51,786],"jptorrent.org":[52],"senmanga.com":[53],"cda-hd.cc":[53],"movie4u.live":[53],"rossoporn.com":[53],"sexynakeds.com":[53],"familyporn.tv":[53,104],"whisperingauroras.com":[53],"pornxs.com":[54,55],"newsextv.com":[54],"filmweb.pl":[56,686,687,688],"borntobefuck.com":[56],"xiaopan.co":[59],"istanbulescortnetworks.com":[61],"spiritword.net":[61],"indianporn365.net":[61],"hd-easyporn.com":[66],"gaytail.com":[66,177],"reifporn.de":[66,95],"xxxextreme.org":[66],"dads-banging-teens.com":[66,95],"familyporner.com":[66,95,676],"nlcosplay.com":[67,85,361],"nudeslegion.com":[67,85,361],"veo-hentai.com":[67,85,154,466],"pussyspace.net":[68,69,70,71,72,73,74],"corneey.com":[75,76],"4tests.com":[77],"produktion.de":[77],"planetsuzy.org":[78,79],"elamigosgamez.com":[80],"vsd.fr":[81],"fullywatchonline.com":[82],"skpb.live":[82],"masteranime.tv":[84],"2girls1cup.ca":[85],"bellezashot.com":[85,322,361,362,466],"favoyeurtube.net":[85,322],"gomuraw.blog":[85],"huurshe.com":[85],"javhat.tv":[85],"kisshentaiz.com":[85],"manhwatop.com":[85],"mikohub.blog":[85],"mmsmasala27.com":[85,834],"nontonvidoy.online":[85],"odiafresh.com":[85],"pitube.net":[85,466,845],"poapan.xyz":[85,361],"redretti.com":[85],"veronica.uk":[85,351],"yabaisub.cloud":[85,461],"ipacrack.com":[86,623,624],"sexybabes.club":[88,255],"stepsisterfuck.me":[88],"imgoebn.sbs":[89,357,358],"pixkfkf.shop":[89,357,358],"picngt.shop":[89,357,358],"pornfd.com":[89,117,257],"premid.app":[90,313],"cheatsquad.gg":[90,228,476],"tubxporn.com":[91],"imgcredit.xyz":[91],"wishfast.top":[92],"generacionretro.net":[94],"blackavelic.com":[94],"akutsu-san.com":[95],"aoashimanga.com":[95],"axporn.com":[95],"bbwfuckpic.com":[95],"bcmanga.com":[95],"best18teens.com":[95],"blasensex.com":[95],"boxporn.net":[95],"buondua.com":[95,582],"cartoonvideos247.com":[95],"celebritynakeds.com":[95],"celebsnudeworld.com":[95],"chicasdesnudas.xxx":[95],"clothing-mania.com":[95],"comicsarmy.com":[95],"comicsvalley.com":[95],"deluxtube.com":[95],"desijugar.net":[95],"dirtybadger.com":[95],"dlouha-videa.cz":[95],"donna-cerca-uomo.com":[95],"ffjav.com":[95],"filmpornoitaliano.org":[95],"finevids.xxx":[95],"folgenporno.com":[95],"freepornjpg.com":[95],"gay4porn.com":[95,250],"greatestshemales.com":[95],"greatnass.com":[95],"grigtube.com":[95],"hentaiyes.com":[95],"hitprn.com":[95,322],"holaporno.xxx":[95],"hoporno.net":[95],"indiansexbazar.com":[95],"influencersgonewild.com":[95,558],"jav101.online":[95],"javbake.com":[95],"javbee.vip":[95],"javdock.com":[95],"javfullmovie.com":[95],"javmoviexxx.com":[95],"javneon.tv":[95,356],"javnew.net":[95,287],"javpool.com":[95],"javstream.com":[95],"jizz.us":[95],"jujmanga.com":[95],"komikstation.com":[95],"komisanwamanga.com":[95],"lesboluvin.com":[95],"lewdzone.com":[95,330,782,783],"manga18.club":[95],"mangarussia.com":[95],"mobifuq.com":[95],"netfuck.net":[95,322,370,371],"nightlifeporn.com":[95],"nsfw247.to":[95,249],"nudebeachpussy.com":[95],"perfektdamen.co":[95],"pinsexygirls.com":[95],"porn77.info":[95],"porngq.com":[95],"pornlore.com":[95,820,821],"pornocolombiano.net":[95],"pornrewind.com":[95],"pornxxxvideos.net":[95],"pornzone.com":[95],"prothots.com":[95],"pussymaturephoto.com":[95],"raccontivietati.com":[95],"recordbate.com":[95],"roshy.tv":[95,326,327,361],"rule34.art":[95],"tenseishitaraslimedattaken-manga.com":[95],"thecartoonporntube.com":[95],"thotslife.com":[95],"tojav.net":[95,322,523],"tubexo.tv":[95],"uncensoredleak.com":[95],"viewmature.com":[95],"voyeurxxxsex.com":[95],"watchfreejavonline.co":[95],"watchhentai.net":[95,636],"xexle.com":[95],"xpicse.com":[95],"xx.knit.bid":[95],"xxxcomics.org":[95],"yongfucknaked.com":[95],"yy1024.net":[95],"zonavideosx.com":[95],"zthots.com":[95],"xnxxcom.xyz":[95,732,733,734,735,736,737],"mangahere.onl":[96,243],"haxmaps.com":[97],"lavozdegalicia.es":[98],"xn-----0b4asja7ccgu2b4b0gd0edbjm2jpa1b1e9zva7a0347s4da2797e8qri.xn--1ck2e1b":[99,341],"0gogle.com":[99],"sbbrisk.com":[99,128],"suzihaza.com":[99],"popularmechanics.com":[102,951,952,960],"eclypsia.com":[103],"pageflutter.com":[103,436],"tasteandtellblog.com":[103,436],"thecelticblog.com":[103,376,405,932],"linuxsecurity.com":[106],"itsguider.com":[106],"nar.k-ba.net":[106],"globaldjmix.com":[107],"awdescargas.com":[108],"jellynote.com":[109],"daemonanime.net":[110,154,167,333,432,478,479,480],"lokhung888.com":[110,499],"terashare.co":[110,739],"film-adult.com":[110],"edgedeliverynetwork.com":[110,347],"fileq.games":[110],"watchluna.com":[110,323],"animahd.com":[110],"embed4me.com":[110,464],"upbolt.to":[110,455,851,852,853],"slidesaver.app":[110],"gowatchseries.net":[110,868],"javmix.app":[111],"htmlgames.com":[112],"apkandroidhub.in":[113],"dulichkhanhhoa.net":[113],"noithatmyphu.vn":[113],"inbbotlist.com":[113],"beelink.pro":[113],"rendimentibtp.it":[113],"forplayx.ink":[113],"automoto.it":[113,659],"megane.com.pl":[113],"livexscores.com":[113],"cbr.com":[113,374,387,388,585,932],"pocketnow.com":[113,585],"screenrant.com":[113,374,388,585,932],"simpleflying.com":[113,374,585,932],"therichest.com":[113,585],"fsicomics.com":[113,322,325],"djamix.net":[113],"caracol.com.co":[113,873],"los40.com":[113,870,871,873],"viefaucet.com":[114],"magesy.blog":[114],"diminimalis.com":[115],"eksporimpor.com":[115],"palapanews.com":[115],"aiailah.com":[115],"almursi.com":[115],"arrisalah-jakarta.com":[115],"br.nacaodamusica.com":[115],"formasyonhaber.net":[115],"hagalil.com":[115],"pedroinnecco.com":[115],"elizabeth-mitchell.org":[115],"lampungway.com":[115],"mega-mkv.com":[116,129,322,343],"mkv-pastes.com":[116,322],"zlpaste.net":[116],"camwhores.tv":[117],"crazyshit.com":[118],"bharian.com.my":[119],"itopmusics.com":[120,206,326,361],"foxsports.com.au":[121],"canberratimes.com.au":[121],"thememypc.net":[122,123,344],"gaydam.net":[124],"hotcopper.com.au":[126,405,939,940,941,942,943,944],"123moviesd.com":[128],"afdah2.com":[128],"rexdlfile.com":[130],"finofilipino.org":[131],"elaoffcial.com":[132,212],"coloringpage.eu":[132],"vectogravic.com":[132,167],"servustv.com":[132,481,796,797,798,799,800,801],"streamfree.to":[132,160,347],"barstoolsports.com":[132,725,726],"goafricaonline.com":[133],"lnk.parts":[136,137,138],"wendycode.com":[140],"igg-games.com":[141,142,143,341],"anon-v.com":[144,145],"gsm-solution.com":[149,438],"zigforums.com":[151,152],"vrcmods.com":[153,505,506],"consoleroms.com":[153],"romspedia.com":[153],"cintateknologi.com":[154],"este-walks.net":[154],"mini.surveyenquete.net":[154],"tienganhedu.com":[154],"samaysawara.in":[154],"mizugigurabia.com":[154],"oneotv.com":[154],"sanangelolive.com":[155],"sanfoundry.com":[155],"primagames.com":[155,930],"dailycamera.com":[158,159,973],"pe.com":[159],"reviewjournal.com":[159],"sbsun.com":[159,973],"timescall.com":[159,973],"player.xxxbestsites.com":[161],"hot-cartoon.com":[161],"monstream.org":[161],"maxcheaters.com":[163],"schaken-mods.com":[163],"leagueofgraphs.com":[163,435],"fit4art.com":[163],"sports-arena.space":[163,267],"apex2nova.com":[164],"coolrom.com.au":[166,607,608],"infinityblogger.in":[167],"fap-nation.org":[167],"mastaklomods.com":[167],"freemagazinespdf.com":[167],"faucetcaptcha.co.in":[167],"needbux.com":[167],"germancarforum.com":[168],"fupa.net":[170],"giveawayoftheday.com":[171],"hawtcelebs.com":[172],"hoca4u.com":[173,322],"mad4wheels.com":[174,242],"phoenixnewtimes.com":[175,318],"canadianunderwriter.ca":[176],"mediapason.it":[180],"linkspaid.com":[180,190],"myneobuxportal.com":[180],"guitarnick.com":[181,436],"odtmag.com":[182],"healthelia.com":[183],"softfully.com":[184],"key-hub.eu":[184,517],"anonymousceviri.com":[185],"5278.cc":[186],"coloredmanga.com":[188,577],"tv247.us":[188,322,353],"duplichecker.com":[189],"plagiarismchecker.co":[189],"veedi.com":[191],"haddoz.net":[192],"puzzlefry.com":[194],"portstmaartenwebcam.com":[195],"nulljungle.com":[195,308],"hqtv.biz":[196],"animesexbar.com":[197,198],"asiansexcilps.com":[197,198],"exclusiveasianporn.com":[197,198],"fuckfuq.com":[197,198],"gojapaneseporn.com":[197,198],"goyoungporn.com":[197,198],"hotanimepornvideos.com":[197,198],"hotmaturetube.com":[197,198],"liveanimalporn.zooo.club":[197,198],"madhentaitube.com":[197,198],"momxxxass.com":[197,198],"moviexxx.mobi":[197,198],"pornvintage.tv":[197,198],"sexanimesex.com":[197,198],"sexanimetube.com":[197,198],"sunporno.club":[197,198],"teenhost.net":[197,198],"voyeurpornsex.com":[197,198],"xxxsex.pro":[197,198],"xhomealone.com":[199],"alimaniacky.cz":[200],"calculate.plus":[201],"bayimg.com":[202],"jacquieetmicheltv.net":[203,718,719],"celeb.gate.cc":[205],"9goals.live":[206],"amsmotoresllc.com":[206],"animeonline.ninja":[206],"crvsport.ru":[206],"defienietlynotme.com":[206,341],"divxfilmeonline.net":[206],"dwlinks.buzz":[206],"film4e.com":[206],"footballandress.club":[206],"gamovideo.com":[206,322],"hamburgerinsult.com":[206],"hitsports.pro":[206],"hurawatchz.to":[206,354],"mkvmoviespoint.autos":[206],"moviekids.tv":[206,341],"niadd.com":[206],"nowmaxtv.com":[206],"nowsports.me":[206],"pahe.plus":[206],"pkspeed.net":[206,341],"s.to":[206,341,344],"tii.la":[206],"vidstreams.net":[206],"viidshar.com":[206],"yu2be.com":[206],"eurostreaming.casino":[206],"noticiascripto.site":[207,208,209],"tecnoaldia.net":[207,208,209],"compucalitv.com":[210,211],"maniac.de":[213],"forum.lolesporte.com":[214],"sembunyi.in":[215],"diariodenavarra.es":[216,217],"scripai.com":[217],"adfoc.us":[218],"luzernerzeitung.ch":[219],"fuckdy.com":[220],"ableitungsrechner.net":[221],"dfilmizle.com":[222],"nackte.com":[223],"kolyoom.com":[224,276],"sharemods.com":[226,404],"hydraxcdn.biz":[227,448,449],"rufiiguta.com":[227,448,449],"super-ethanol.com":[228,361],"samapkstore.com":[228,520],"8tm.net":[228,292],"donghuanosekai.com":[228],"techclips.net":[229],"7fractals.icu":[230,807,808],"brainknock.net":[230,807,808],"kakarotfoot.ru":[230,807],"powerover.site":[230,807],"sportstohfa.online":[230,807],"streamcenter.xyz":[230,807,808],"freecourseweb.com":[231],"livesport.ws":[232],"descargaspcpro.net":[234,373],"pornleaks.in":[234,649,650],"kumapoi.info":[234],"blogcreativos.com":[234],"laopiniondemurcia.es":[237,818],"levante-emv.com":[237,818],"mallorcazeitung.es":[237,818],"serieslandia.com":[238],"pivigames.blog":[239],"joyn.at":[240],"turkmmo.com":[241,301],"myabandonware.com":[244,256],"percentagecalculator.guru":[245],"tf1.fr":[246],"yuvutu.com":[247],"blogenginee.com":[248],"branditechture.agency":[248],"helicomicro.com":[248,362],"kyoto-kanko.net":[248],"extremereportbot.com":[251,252],"hclips.com":[253],"tuberel.com":[253],"hegreartnudes.com":[255],"definitions.net":[256],"venusarchives.com":[257,265],"winit.heatworld.com":[258],"cosplaynsfw.xyz":[259],"flexxporn.com":[259],"towheaddeepthroat.com":[259],"traumporno.com":[259],"autopareri.com":[260],"spokesman.com":[261],"expansion.com":[263],"marca.com":[263],"gutefrage.net":[264,396,405,414,416],"itsecuritynews.info":[265],"huitranslation.com":[265],"phodoi.vn":[265],"conferenceusa.com":[266],"cyclones.com":[266],"gogriz.com":[266],"hawaiiathletics.com":[266],"hokiesports.com":[266],"longbeachstate.com":[266],"msuspartans.com":[266],"okstate.com":[266],"omavs.com":[266],"purduesports.com":[266],"richmondspiders.com":[266],"txst.com":[266],"utepminers.com":[266],"dbupatriots.org":[266],"ecacsports.com":[266],"goislander.com":[266],"gomacsports.com":[266],"cameronaggies.com":[266],"oceanbreezenyc.org":[266],"patriotathleticfund.com":[266],"stablerarena.com":[266],"texassports.com":[266],"wvusports.com":[266],"gostanford.com":[266],"k-statefootball.net":[266],"k-statesports.org":[266],"kobieta.wp.pl":[267],"jacksorrell.tv":[270],"kino.de":[271,317,895,896],"sport.de":[272,315,317],"news18.com":[274],"agefi.fr":[275],"lecourrier-du-soir.com":[277],"dx-tv.com":[278,322,370,371,373],"osxinfo.net":[279],"wohnungsboerse.net":[280],"kshowsubindo.org":[281],"ainonline.com":[282],"uptime4.com":[282],"icegame.ro":[282],"cookni.net":[282,361],"legendas.dev":[283,322],"gk24.pl":[284],"gs24.pl":[284,383],"nowosci.com.pl":[284],"pomorska.pl":[284],"sportowy24.pl":[284,383],"to.com.pl":[284],"freeindianporn.mobi":[285],"tvlogy.to":[286],"sfmcompile.club":[287],"thenation.com":[288],"t3n.de":[289],"newsonthegotoday.com":[290,291],"dafideff.com":[292],"multics.eu":[293],"dailyvideoreports.net":[298,526],"sexodi.com":[299],"veganinja.hu":[300],"cesenatoday.it":[302],"forlitoday.it":[302],"parmatoday.it":[302],"azmovies.to":[303],"manwan.xyz":[304],"sunbtc.space":[305],"art19.com":[306],"technichero.com":[307],"423down.com":[308],"kayifamilytv.com":[308],"tr.link":[309,310],"2kspecialist.net":[311],"myshopify.com":[312],"braflix.uk":[314],"ajaxshowtime.com":[315],"bafoeg-aktuell.de":[315],"bigfm.de":[315],"buerstaedter-zeitung.de":[315],"businessinsider.de":[315,957],"dbna.de":[315],"deine-tierwelt.de":[315],"digitalfernsehen.de":[315],"fr.de":[315],"frustfrei-lernen.de":[315,317],"gamestar.de":[315],"gartendialog.de":[315],"gevestor.de":[315],"helmstedter-nachrichten.de":[315],"hersfelder-zeitung.de":[315],"inside-digital.de":[315],"lachainemeteo.com":[315],"leckerschmecker.me":[315,396,939,940,941,942,943,944],"lokalo24.de":[315],"mathepower.com":[315],"mercato365.com":[315],"meteologix.com":[315],"motor-talk.de":[315,431,939,940,941,942,943,944],"motorbasar.de":[315],"notebookcheck-tr.com":[315,396,417],"nw.de":[315],"onvista.de":[315],"op-online.de":[315],"outdoorchannel.de":[315],"paradisi.de":[315],"peiner-nachrichten.de":[315],"radio.at":[315],"radio.it":[315],"roadbike.de":[315],"rollingstone.de":[315],"ruhr24.de":[315],"runnersworld.de":[315],"tvdigital.de":[315],"vienna.at":[315],"weihnachts-bilder.org":[315],"werkzeug-news.de":[315],"wunderweib.de":[315],"100percentfedup.com":[318],"greatamericanrepublic.com":[318],"madworldnews.com":[318],"thepatriotjournal.com":[318],"comicallyincorrect.com":[318],"upornia.com":[319],"pornhits.com":[320],"transtxxx.com":[321],"10xflix.you":[322],"adclickersbot.com":[322],"akuma.moe":[322],"animeyt.es":[322],"avseesee.com":[322],"bajarjuegospcgratis.com":[322],"balkanteka.net":[322,361],"beastvid.tv":[322],"beruang.club":[322],"bestgirlsexy.com":[322],"bikinbayi.com":[322],"blkom.com":[322,507],"cuevana3hd.com":[322],"diasoft.xyz":[322],"dixva.com":[322],"gamingguru.fr":[322],"garota.cf":[322],"gaysex69.net":[322],"gemstreams.com":[322],"haho.moe":[322,540],"hentaitube.online":[322,528],"highlanderhelp.com":[322],"illink.net":[322,325,343],"javhay.net":[322],"jiofiles.org":[322],"jp-films.com":[322],"kasiporn.com":[322],"kwithsub.com":[322],"lek-manga.net":[322],"milfmoza.com":[322],"new-fs.eu":[322],"pastemytxt.com":[322],"pornobr.club":[322],"pornstarsyfamosas.es":[322],"projeihale.com":[322],"proxyninja.org":[322],"safego.cc":[322],"sexiezpix.com":[322],"short.es":[322],"socceron.name":[322],"supexfeeds.com":[322],"tumanga.net":[322],"tvseries.video":[322],"ultrahorny.com":[322],"vidsonic.net":[322,354,809,810],"watchmodernfamilyonline.com":[322],"wwwsct.com":[322],"xpornium.net":[322,635],"xxxfree.watch":[322],"youjax.com":[322],"yourupload.com":[322],"x-video.tube":[324,325,749],"camarchive.tv":[325,518],"pornfelix.com":[325,340],"flexy.stream":[328],"cinemabg.net":[329],"pilibook.com":[329],"submilf.com":[329],"mangaplus.shueisha.tv":[331],"shueisharaw.tv":[331],"brocoflix.xyz":[332],"yaoimangaonline.com":[334],"18-teen-sex.com":[335],"malluporno.com":[336],"foreverwallpapers.com":[341],"goku.sx":[341,347],"sharkfish.xyz":[341,343],"sportshub.fan":[341],"thewatchseries.live":[341,344],"travelplanspro.com":[341],"twstalker.com":[341,347],"ylink.bid":[341],"onlystream.tv":[342],"streaming-one.com":[342],"e123movies.com":[343],"iegybest.co":[343],"jewelry.com.my":[343,344],"kabarportal.com":[343,344],"leet365.cc":[343,344],"livestreamtv.pk":[343,344],"mp3spy.cc":[343],"myfernweh.com":[343,344],"projectfreetv2.com":[343],"tatabrada.tv":[343,344],"thingstomen.com":[343],"vidbeem.com":[343],"wat32.tv":[343],"watchseriesstream.com":[343],"apkshrt.com":[344],"bakotv.com":[344],"cat-a-cat.net":[344],"distanta.net":[344],"elevationmap.net":[344],"fightforthealliance.com":[344],"kimoitv.com":[344],"liflix.site":[344],"lustholic.com":[344],"moshahda.net":[344],"mp3-now.com":[344],"pelismarthd.com":[344],"pelismartv.com":[344],"pirate4all.com":[344],"watchimpracticaljokers.com":[344],"whatshowto.com":[344],"ytmp4.live":[344],"vexfile.com":[345,548,549],"severeporn.com":[346,956],"avjosa.com":[347],"dramanice.video":[347],"embedhd.org":[347],"flixhd.cc":[347],"futemais.net":[347],"hoca4u.xyz":[347],"kaa.mx":[347],"kingstreamz.site":[347,460],"mlbb.space":[347],"movies123.pk":[347],"moviesapi.to":[347,354],"popcornmovies.org":[347,354],"reddit-streams.online":[347],"riedberg.tv":[347],"rojadirectaenhd.net":[347],"sportsgames.today":[347],"subtitlecat.com":[347],"tvsportslive.fr":[347],"updown.cam":[347],"vodkapr3mium.com":[347],"animesonliner4.com":[347,764,765,766,767],"meuanime.info":[347,764,765,766,767],"strikeout.im":[347],"forgee.xyz":[347,771],"beinmatch.fit":[348],"mostream.us":[348],"readcomiconline.li":[348],"sflix2.to":[348],"vidstream.pro":[349],"descargatepelis.com":[350,596],"loadx.ws":[351],"kaa.to":[352],"buffsports.io":[353],"lectormangaa.com":[354],"limetorrents.lol":[354],"tukipasti.com":[354],"kiaclub.cz":[359],"aquarius-horoscopes.com":[360],"fuerzasarmadas.eu":[360],"nklinks.click":[360],"30kaiteki.com":[361],"3fnews.com":[361],"4drumkits.com":[361],"4gousya.net":[361],"9ketsuki.info":[361],"adsurfle.com":[361],"africue.com":[361],"aitoolsfree.org":[361],"altselection.com":[361],"ameede.com":[361],"amtil.com.au":[361],"apkdink.com":[361],"apostoliclive.com":[361],"astrumscans.xyz":[361],"atemporal.cloud":[361],"atlantisscan.com":[361],"autoshieldd.com":[361],"ballexclusives.com":[361,436],"bengalxpress.in":[361],"bitfaucet.net":[361],"blog.motionisland.com":[361],"blog24.me":[361],"blogk.com":[361],"blurayufr.cam":[361],"bookpraiser.com":[361],"braziliannr.com":[361],"brian70.tw":[361],"brulosophy.com":[361],"brushednickel.biz":[361],"bshifast.live":[361],"buzzpit.net":[361],"cafenau.com":[361],"chachocool.com":[361],"cheese-cake.net":[361],"cimbusinessevents.com.au":[361],"coleccionmovie.com":[361],"crystalcomics.com":[361],"demooh.com":[361],"destakenewsgospel.com":[361],"dev-dark-blog.pantheonsite.io":[361],"diversanews.com":[361],"dragontranslation.org":[361],"elcultura.pl":[361],"electricalstudent.com":[361],"empleo.com.uy":[361],"ensenchat.com":[361],"exam-results.in":[361],"fchopin.net":[361],"fhedits.in":[361],"finalnews24.com":[361],"fitpractise.com":[361],"flordeloto.site":[361],"footeuses.com":[361],"free-3dtextureshd.com":[361,854],"free-wargamer.com":[361],"freedom3d.art":[361],"freepasses.org":[361,373,666],"freetubetv.net":[361],"funeralmemorialnews.com":[361],"gamenv.net":[361],"gatagata.net":[361],"getintopcm.com":[361],"ghostsfreaks.com":[361],"girlydrop.com":[361],"gnusocial.jp":[361],"gsmmessages.com":[361],"haveyaseenjapan.com":[361],"healthbeautybee.com":[361],"hellenism.net":[361],"heutewelt.com":[361],"hindi.trade":[361],"hivetoon.com":[361],"howtocivil.com":[361],"hub2tv.com":[361],"hungarianhardstyle.hu":[361],"hyderone.com":[361],"idesign.wiki":[361],"infodani.net":[361],"infojabarloker.com":[361],"infulo.com":[361],"itdmusicy.com":[361],"iumkit.net":[361],"josemo.com":[361],"juventusfc.hu":[361],"kattannonser.se":[361],"kobitacocktail.com":[361],"kokosovoulje.com":[361],"learnodo-newtonic.com":[361],"learnospot.com":[361],"j5z.xyz":[361],"liddread.com":[361,366],"littlepandatranslations.com":[361],"lmtos.com":[361],"lustesthd.lat":[361],"manhastro.com":[361],"marketrevolution.eu":[361],"mediascelebres.com":[361],"mosttechs.com":[361],"mxcity.mx":[361],"naughtyblogs.xyz":[361],"netsentertainment.net":[361],"newfreelancespot.com":[361],"nhvnovels.com":[361],"niteshyadav.in":[361],"nulledmug.com":[361],"officialpanda.com":[361],"oracleerpappsguide.com":[361],"ovnihoje.com":[361],"pc-spiele-wiese.de":[361],"pitiurl.com":[361],"piximfix.com":[361],"proapkdown.com":[361],"r1.richtoon.top":[361],"rail-log.net":[361],"readfast.in":[361],"realfreelancer.com":[361],"realtormontreal.ca":[361],"redfaucet.site":[361],"reprezentacija.rs":[361],"ribbelmonster.de":[361],"rocketrevise.com":[361],"ruyamanga.com":[361],"rv-ecommerce.com":[361],"ryanmoore.marketing":[361],"sanblo.com":[361],"scansatlanticos.com":[361],"sezia.com":[361],"scontianastro.com":[361],"setsuyakutoushi.com":[361],"serieshdpormega.com":[361],"shimauma-log.com":[361],"shogaisha-shuro.com":[361],"showrovblog.com":[361],"shrivardhantech.in":[361],"siimanga.cyou":[361],"sosuroda.pl":[361],"soziologie-politik.de":[361],"spardhanews.com":[361],"ssdownloader.online":[361],"stireazilei.eu":[361],"sundberg.ws":[361],"sysguides.com":[361],"system32.ink":[361],"tamilhit.tech":[361],"tamilnaadi.com":[361],"tamilultratv.co.in":[361],"techprakash.com":[361],"tehnotone.com":[361],"thaript.com":[361],"thenewsglobe.net":[361],"thesextube.net":[361],"thesleak.com":[361],"throwsmallstone.com":[361],"tirumalatirupatiyatra.in":[361],"topbiography.co.in":[361],"towerofgod.top":[361],"trucosonline.com":[361],"worldtop2.com":[361],"wvt24.top":[361],"yazilidayim.net":[361],"zdrz.xyz":[361],"ziontutorial.com":[361],"kontenterabox.com":[362],"makotoichikawa.net":[363],"odiadance.com":[364],"bookszone.in":[365],"app-sorteos.com":[365],"isbn.co.in":[367],"cgcosplay.org":[368,742],"cybermania.ws":[370,371],"daozoid.com":[370,371,516],"medicalstudyzone.com":[370,371],"gamer18.net":[372],"apkdelisi.net":[373],"bharathwick.com":[373],"audizine.com":[374],"cwtv.com":[374,378,379,859,860],"dogtime.com":[374,377,932],"esportstales.com":[374,435,804],"savvytime.com":[374,421],"techlicious.com":[374],"technicpack.net":[374],"theprovince.com":[374,380,396,424,869],"videogamer.com":[374,375],"wrestlinginc.com":[374,375,435],"cbssports.com":[375,376,811,931],"allmovie.com":[376],"bluegraygal.com":[376,932],"gulflive.com":[376,929,932],"ibtimes.co.in":[376],"kion546.com":[376,932],"mostlymorgan.com":[376,932],"musicfeeds.com.au":[376,932],"news.com.au":[376,929],"ontvtonight.com":[376],"thenerdyme.com":[376,932],"worldsurfleague.com":[376],"ampav.com":[377,396,397,398,420],"hollywoodreporter.com":[377,396,397,398,420,929],"cleveland.com":[377,929],"mandatory.com":[377],"sherdog.com":[377,929,932],"totalbeauty.com":[377],"news8000.com":[377,930],"hytale-servers.net":[378],"tj.news":[380,396,424,869],"vancouversun.com":[380,396,424,869,929],"12news.com":[381,929],"8newsnow.com":[381],"abc10.com":[381,929],"abc4.com":[381],"binghamtonhomepage.com":[381],"cbs8.com":[381,929],"firstcoastnews.com":[381,929],"fourstateshomepage.com":[381],"fox43.com":[381,929],"fox56news.com":[381],"ktvb.com":[381,929],"localdvm.com":[381],"localsyr.com":[381],"louisianafirstnews.com":[381],"mypanhandle.com":[381],"mystateline.com":[381],"ourquadcities.com":[381],"rocketcitynow.com":[381],"wate.com":[381],"wdhn.com":[381],"wgntv.com":[381],"wivb.com":[381],"wjhl.com":[381],"wlns.com":[381],"wtrf.com":[381],"wwlp.com":[381],"yourerie.com":[381],"bibliavida.com":[382],"childrens-ministry-deals.com":[382],"godupdates.com":[382],"ibelieve.com":[382,669],"sermonsearch.com":[382],"theaustralian.com.au":[382,383],"i.pl":[383],"naszahistoria.pl":[383],"strefaobrony.pl":[383],"motor1.com":[384,405],"amarillo.com":[385],"augustachronicle.com":[385],"cheboygannews.com":[385],"columbiadailyherald.com":[385],"enterprisenews.com":[385],"eveningsun.com":[385],"fosters.com":[385],"heraldmailmedia.com":[385],"heraldtimesonline.com":[385],"lohud.com":[385],"mcdonoughvoice.com":[385],"metrowestdailynews.com":[385],"mycentraljersey.com":[385],"onlineathens.com":[385],"publicopiniononline.com":[385],"reporternews.com":[385],"rrstar.com":[385],"sctimes.com":[385],"southcoasttoday.com":[385],"thegardnernews.com":[385],"thegleaner.com":[385],"thepublicopinion.com":[385],"viralviralvideos.com":[386],"tmz.com":[389],"bikemag.com":[390,391,392,393,434],"surfer.com":[390,391,392,393,434],"eurointegration.com.ua":[394,939,940,941,942,943,944],"flatpanelshd.com":[394,939,940,941,942,943,944],"footballtransfer.com.ua":[394,939,940,941,942,943,944],"itainews.com":[394,405,939,940,941,942,943,944],"pravda.com.ua":[394,409,939,940,941,942,943,944],"motscroises.fr":[394,396,405,415,939,940,941,942,943,944],"w.grapps.me":[394,939,940,941,942,943,944],"automobile-catalog.com":[395,396,398,404,405,416,418,939,940,941,942,943,944],"thesprucepets.com":[396],"4runner6g.com":[396,398,426],"camaro7g.com":[396,398,426],"macanevowners.com":[396,398,426],"nissanzclub.com":[396,398,426],"dirtbikerider.com":[396,414],"lincolnshireworld.com":[396,414],"northernirelandworld.com":[396,414],"sunderlandecho.com":[396,414],"fitbook-magazine.com":[396,423],"techbook-magazine.com":[396,423],"pcgamebenchmark.com":[396,415],"homesandgardens.com":[396,398,427],"itpro.com":[396,398,427],"shortlist.com":[396,398,427],"poradyiwskazowki.pl":[396,414],"tips-and-tricks.co":[396,413,414],"tipsandtrickskorea.com":[396,414],"buienalarm.be":[396,428],"meteox.com":[396,428],"notebookcheck-hu.com":[396,417],"lasisa.net":[396,420],"magmix.jp":[396,420],"merkmal-biz.jp":[396,420],"edziecko.pl":[396,398,416],"meloradio.pl":[396,398,416],"moto.pl":[396,398,416],"publio.pl":[396,398,416],"daveockop.com":[396,419],"hb-nippon.com":[396,398,405,939,940,941,942,943,944],"inverse.com":[396],"motorradfrage.net":[396,405,414],"neoseeker.com":[396,414],"netflixlife.com":[396],"nikkansports.com":[396,416],"reisefrage.net":[396,405,414],"rotowire.com":[396,415],"slideshare.net":[396,413,630,631],"weatherzone.com.au":[396],"pickleballtournaments.com":[396,407],"aroundthefoghorn.com":[396,406,422],"blackandteal.com":[396,406,422],"chopchat.com":[396,406,422],"dailyknicks.com":[396,406,422],"justblogbaby.com":[396,406,422],"kckingdom.com":[396,406,422],"ramblinfan.com":[396,406,422],"risingapple.com":[396,406,422],"stripehype.com":[396,406,422],"reneweconomy.com.au":[397,431],"thesimplifydaily.com":[399],"barrheadnews.com":[400],"isplus.com":[401,939,940,941,942,943,944],"sportalkorea.com":[402,405,939,940,941,942,943,944],"a-ha.io":[403,408],"freeairpump.com":[404,437],"secure-signup.net":[404],"actugaming.net":[405],"cadryskitchen.com":[405,436],"cycletrader.com":[405],"flagle.io":[405],"futabanet.jp":[405],"hang.hu":[405],"happymoments.lol":[405],"heureka.cz":[405,939,940,941,942,943,944],"ib-game.jp":[405],"laposte.net":[405,431],"listentotaxman.com":[405,939,940,941,942,943,944],"livenewschat.eu":[405,939,940,941,942,943,944],"niketalk.com":[405,939,940,941,942,943,944],"percentagecalculator.net":[405],"petitrobert.fr":[405],"profitline.hu":[405,939,940,941,942,943,944],"raider.io":[405],"skyandtelescope.org":[405],"solitairehut.com":[405,939,940,941,942,943,944],"universalis.fr":[405],"uscreditcardguide.com":[405],"v8sleuth.com.au":[405],"verkaufsoffener-sonntag.com":[405,939,940,941,942,943,944],"weldingweb.com":[405],"winbuzzer.com":[405,435],"yugioh-starlight.com":[405],"akb48matomemory.com":[405,939,940,941,942,943,944],"all-nationz.com":[405,939,940,941,942,943,944],"choco0202.work":[405,939,940,941,942,943,944],"digital-thread.com":[405,939,940,941,942,943,944],"kijoden.com":[405,939,940,941,942,943,944],"kijyokatu.com":[405,939,940,941,942,943,944],"orusoku.com":[405,939,940,941,942,943,944],"s2-log.com":[405,939,940,941,942,943,944],"shuraba-matome.com":[405,939,940,941,942,943,944],"vipnews.jp":[405,939,940,941,942,943,944],"vipsister23.com":[405,939,940,941,942,943,944],"zakuzaku911.com":[405,939,940,941,942,943,944],"choosingchia.com":[405,436],"creativecanning.com":[405,436],"plainchicken.com":[405,436],"anyksta.lt":[405],"respublika.lt":[405],"tv3.lt":[405],"1911addicts.com":[405],"300cforums.com":[405],"3dprinterful.com":[405],"4-seriesforums.com":[405],"4btswaps.com":[405],"5thramforum.com":[405],"5thrangerforum.com":[405],"600rr.net":[405],"9thgencivic.com":[405],"applefitnessforum.com":[405],"astonmartinlife.com":[405],"astrosafari.com":[405],"at4xowners.com":[405],"audif1forum.com":[405],"authenticforum.com":[405],"bigblockdart.com":[405],"blowgunforum.com":[405],"bmwlt.com":[405],"bowfishingforum.com":[405],"buickevforum.com":[405],"caliberforums.com":[405],"capriforum.com":[405],"catforum.com":[405],"cbrxx.com":[405],"cherokeesrt8.com":[405],"clubarmada.com":[405],"customdakotas.com":[405],"customtacos.com":[405],"desertxforum.com":[405],"dieselforums.com":[405],"dieselplace.com":[405],"dpselfhelp.com":[405],"e-tronforum.com":[405],"echelonforum.com":[405],"eclipsecrossforums.com":[405],"ecosportforum.com":[405],"elementownersclub.com":[405],"escaladeevforum.com":[405],"everything2stroke.com":[405],"ex30owners.com":[405],"fancymicebreeders.com":[405],"fiestafaction.com":[405],"fiestast.org":[405],"fishforums.com":[405],"fjcforums.com":[405],"floridaconcealedcarry.com":[405],"focusrs.org":[405],"focusrsoc.com":[405],"fordranger.net":[405],"furyforums.com":[405],"g20.net":[405],"gamingfora.com":[405],"gixxer.com":[405],"glcforums.com":[405],"glocktalk.com":[405],"gourbanhiking.com":[405],"greatlakes4x4.com":[405],"grizzlyriders.com":[405],"guitarscanada.com":[405],"gunforums.net":[405],"havaneseforum.com":[405],"homesteadingtoday.com":[405],"hondaevforum.com":[405],"hondatwins.net":[405],"hotrodders.com":[405],"hvacsite.com":[405],"impalassforum.com":[405],"impreza5.com":[405],"jeepcommander.com":[405],"jeepforum.com":[405],"k5owners.com":[405],"ketolifetalk.com":[405],"kianiroforum.com":[405],"klrforum.com":[405],"kodiakowners.com":[405],"leapmotorforum.com":[405],"lexusrcowners.com":[405],"lightningowners.com":[405],"lightningrodder.com":[405],"m5board.com":[405],"macheclub.com":[405],"mdxers.org":[405],"mercedesclaforum.com":[405],"minitorque.com":[405],"moddedraptor.com":[405],"moderncamaro.com":[405],"modularfords.com":[405],"motorgeek.com":[405],"mountainbuzz.com":[405],"mx5nutz.com":[405],"ninja400riders.com":[405],"nissancubelife.com":[405],"nissanmurano.org":[405],"novascotiafishing.com":[405],"novascotiahunting.com":[405],"odyclub.com":[405],"panigalev4club.com":[405],"pathfindertalk.com":[405],"paviseforum.com":[405],"pioneerforums.com":[405],"pirate4x4.com":[405],"planetisuzoo.com":[405],"polarisgeneralforum.com":[405],"prius5.com":[405],"prowlerforums.net":[405],"r7forums.com":[405],"rallyforums.com":[405],"ramrebel.org":[405],"rc350forum.com":[405],"recon-forum.com":[405],"redlineutvforums.net":[405],"regalforums.com":[405],"retrievertraining.net":[405],"royalenfieldforum.com":[405],"savanaforum.com":[405],"scramblerforum.com":[405],"segwayforums.com":[405],"shootingworld.com":[405],"sidexsideworld.com":[405],"sierraevforum.com":[405],"silveradosierra.com":[405],"skyscrapercity.com":[405],"slateownersforum.com":[405],"snowblowerforum.com":[405],"snowplowforums.com":[405],"speypages.com":[405],"sr20forum.com":[405],"stelvioforum.com":[405],"stratolinerdeluxe.com":[405],"t-shirtforums.com":[405],"talkaboutmarriage.com":[405],"talkford.com":[405],"tarokforum.com":[405],"taurusclub.com":[405],"tennisforum.com":[405],"thebassholes.com":[405],"thefirearmsforum.com":[405],"theslingshotforum.com":[405],"thespeedtriple.com":[405],"titantalk.com":[405],"tlxforums.com":[405],"tractorforum.com":[405],"trailsportforum.com":[405],"tundrasolutions.com":[405],"tw200forum.com":[405],"twospoke.com":[405],"utahconcealedcarry.com":[405],"utahwildlife.net":[405],"veggieboards.com":[405],"victoryforums.com":[405],"viperalley.com":[405],"vwatlasforum.com":[405],"wagoneerfans.com":[405],"waltherforums.com":[405],"xpengevforum.com":[405],"yamaha-forum.net":[405],"yamahastarbolt.com":[405],"z1000forum.com":[405],"zx6r.com":[405],"cinema.com.my":[410,411,939,940,941,942,943,944],"dolldivine.com":[410,939,940,941,942,943,944],"iplocation.net":[410,939,940,941,942,943,944],"radio-ua.com":[429],"radios-venezuela.com":[429],"radiosdelperu.pe":[429],"businessinsider.com.pl":[430],"morizon-gratka.pl":[430],"jmty.jp":[431,939,940,941,942,943,944],"inyatrust.co.in":[432],"mandiner.hu":[433],"100daysofrealfood.com":[435],"11magnolialane.com":[435],"247tempo.com":[435],"6theory.com":[435],"easyrecipesfromhome.com":[435],"easysalads.com":[435],"eatdrinkpure.com":[435],"eatingbirdfood.com":[435],"eatortoss.com":[435],"eazypeazymealz.com":[435],"egpu.io":[435],"electricbluefood.com":[435],"electricmommy.com":[435],"electronicdrumadvisor.com":[435],"emissions.org":[435],"emmacruises.com":[435],"enoki.nz":[435],"enzasquailhollowkitchen.com":[435],"erinspain.com":[435],"evergreenkitchen.ca":[435],"everydaythrifty.com":[435],"everythingmarina.com":[435],"excelchamps.com":[435],"exceldemy.com":[435],"expertworldtravel.com":[435],"exrx.net":[435],"extrapetite.com":[435],"extremehowto.com":[435],"jazztimes.com":[435],"jeepwagoneer.forum":[435],"jennasuedesign.com":[435],"jenniferrizzo.com":[435],"jessicalynnwrites.com":[435],"jillcataldo.com":[435],"jototheworld.com":[435],"joyfilledeats.com":[435],"junky-traveler.com":[435],"jupiter.recipes":[435],"justbcrafty.com":[435],"kateable.com":[435],"kathrynskitchenblog.com":[435],"katiebirdbakes.com":[435],"keepthescore.com":[435],"ketokarma.com":[435],"keytomylime.com":[435],"kiddingaroundgreenville.com":[435],"kidgredients.com.au":[435],"kidzcraftcorner.com":[435],"kimspireddiy.com":[435],"kingshotdata.com":[435],"kitchenwhisperers.com":[435],"knicksxfactor.com":[435],"knifeinformer.com":[435],"knotions.com":[435],"korrashay.com":[435],"krogerkrazy.com":[435],"lakersnews.com":[435],"lanascooking.com":[435],"lazycatkitchen.com":[435],"lcarecipes.com":[435],"leahingram.com":[435],"leanproteinqueen.com":[435],"learningjquery.com":[435],"leathercraftforum.com":[435],"ledgernote.com":[435],"leftbraincraftbrain.com":[435],"lenaskitchenblog.com":[435],"lifebyleanna.com":[435],"lifeofsailing.com":[435],"lifewithdogs.tv":[435],"liftvault.com":[435],"littlebinsbricks.com":[435],"littlechefwithin.com":[435],"littleloucooks.com":[435],"liverate.com":[435],"livingandstilllearning.com":[435],"livingmyveglife.com":[435],"livingthegourmet.com":[435],"lizmarieblog.com":[435],"lolababykusina.com":[435],"lookslikecandy.com":[435],"lorcanaplayer.com":[435],"loveandotherspices.com":[435],"loveincmag.com":[435],"lovelyplanner.com":[435],"lsd.law":[435],"luxurylaunches.com":[435],"lynnswayoflife.com":[435],"nashvillegab.com":[435],"naturalbabylife.com":[435],"naturalhomeapothecary.com":[435],"natureinspiredlearning.com":[435],"nbadraftroom.com":[435],"nhltraderumor.com":[435],"nikolopaa.com":[435],"ninaoutandabout.ca":[435],"ninjaguide.com":[435],"nippyfish.net":[435],"nirvanacakery.com":[435],"norwegiancruiselineblog.com":[435],"nosweatshakespeare.com":[435],"nowhabersham.com":[435],"nurtureandthriveblog.com":[435],"nurturemygut.com":[435],"nutrient-matters.com":[435],"oaxacatraveltips.com":[435],"offtheeatenpathblog.com":[435],"ohhappyday.com":[435],"oldhousesforsale.com":[435],"oliviaadriance.com":[435],"onecomputerguy.com":[435],"oneprojectcloser.com":[435],"online-solitaire.com":[435],"onlinemictest.com":[435],"onthefeeder.com":[435],"orlandodatenightguide.com":[435],"orlandoparkstop.com":[435],"ourfamilyofseven.com":[435],"ourlovelanguageisfood.com":[435],"overdraftapps.com":[435],"rabbitcaretips.com":[435],"raffamusadesigns.com":[435],"ragerampage.com":[435],"rakskitchen.net":[435],"ram-trx.com":[435],"ramonascuisine.com":[435],"randompowergenerator.com":[435],"randomstreetview.com":[435],"realestatelicensewizard.com":[435],"realfoodwithsarah.com":[435],"realmomkitchen.com":[435],"recipeboy.com":[435],"recipefairy.com":[435],"recipesforholidays.com":[435],"recipesfromeurope.com":[435],"recipesworthrepeating.com":[435],"recipethis.com":[435],"recipetineats.com":[435],"redheadcandecorate.com":[435],"reformationacres.com":[435],"relationshipculture.com":[435],"renovatedrvsforsale.com":[435],"repurposingjunkie.com":[435],"respiratorytherapyzone.com":[435],"restlessbackpacker.com":[435],"retrorecipebox.com":[435],"reviewlution.ca":[435],"rivertenkitchen.com":[435],"rmkshoes.com":[435],"roadtripalberta.com":[435],"roadtripmanitoba.com":[435],"rockcelebrities.net":[435],"rookieroad.com":[435],"unboundwellness.com":[435],"uncomplicatedchef.com":[435],"unefemme.net":[435],"unicornsinthekitchen.com":[435],"unscramble.org":[435],"upanddownwordsanswers.com":[435],"upcyclemystuff.com":[435],"upworthy.com":[435],"valentinascorner.com":[435],"vancouverwithlove.com":[435],"veganyumminess.com":[435],"veggiesociety.com":[435],"victoriaelizabethbarnes.com":[435],"vietworldkitchen.com":[435],"vintagekitchennotes.com":[435],"virtualdrumming.com":[435],"visagrader.com":[435],"voyageminnesota.com":[435],"warbirdfanatics.com":[435],"wealthbytes.co":[435],"wearemoba.com":[435],"webnewsobserver.com":[435],"weddlegame.com":[435],"weekendatthecottage.com":[435],"wellnessbykay.com":[435],"wellnourished.com.au":[435],"wellplated.com":[435],"wepc.com":[435,503],"west-games.com":[435],"wethedryers.com":[435],"whatagirleats.com":[435],"whitneybond.com":[435],"wholefoodsoulfoodkitchen.com":[435],"wholesomelicious.com":[435],"wildfireinteriors.com":[435],"wildriftfire.com":[435],"windingcreekranch.org":[435],"wishesndishes.com":[435],"withinhours.com":[435],"women.com":[435],"wonkywonderful.com":[435],"wordhikehelp.com":[435],"wordnerd.co":[435],"wordscookiesanswers.com":[435],"wordsofdeliciousness.com":[435],"worldclock.com":[435],"wowclassicdb.com":[435],"wowdb.com":[435],"wrestleview.com":[435],"yetgamer.com":[435],"yolopooch.com":[435],"yomotherboard.com":[435],"youcouldtravel.com":[435],"yoursoundmatters.com":[435],"yourteenmag.com":[435],"zeroglutenguide.com":[435],"zhangcatherine.com":[435],"abcsofliteracy.com":[436],"accordingtoelle.com":[436],"aconsciousrethink.com":[436],"acousticbridge.com":[436],"actuallygoodteamnames.com":[436],"acurazdxforum.com":[436],"adamantkitchen.com":[436],"adventuresbylana.com":[436],"airfryerlove.com":[436],"aisleofshame.com":[436],"allaboutplanners.com.au":[436],"allears.net":[436],"alleydog.com":[436],"allhomerobotics.com":[436],"alliannaskitchen.com":[436],"allthingsdogs.com":[436],"alltopeverything.com":[436],"alwayseatdessert.com":[436],"amarcoplumbing.com":[436],"amateurprochef.com":[436],"americanoceans.org":[436],"amish365.com":[436],"animalcrossingworld.com":[436],"anitalianinmykitchen.com":[436],"anothercocktailblog.com":[436],"antiqueradios.com":[436],"anytimecocktails.com":[436],"apexbikes.com":[436],"aroundtheworldpluskids.com.au":[436],"artsymomma.com":[436],"aseaofred.com":[436],"ash-eats.com":[436],"ashadeofteal.com":[436],"ashandpri.com":[436],"aswbpracticeexam.com":[436],"at-my-table.com":[436],"authoritytattoo.com":[436],"automatedhome.com":[436],"automatelife.net":[436],"avirtuouswoman.org":[436],"bakersroyale.com":[436],"bakinghow.com":[436],"ballershoesdb.com":[436],"barkingroyalty.com":[436],"basic-mathematics.com":[436],"bassisthq.com":[436],"bearfoottheory.com":[436],"beastlyenergy.com":[436],"beatriceryandesigns.com":[436],"beautyandthebenchpress.com":[436],"beautymunsta.com":[436],"beehivehero.com":[436],"begindot.com":[436],"bellybelly.com.au":[436],"benzinga.com":[436],"bestappetizers.com":[436],"bestchristmasdesserts.com":[436],"bettacarefishguide.com":[436],"bettasource.com":[436],"bettermindbodysoul.com":[436],"betweencarpools.com":[436],"beyondcruise.com":[436],"biblemoneymatters.com":[436],"bigdeliciouslife.com":[436],"bigtimer.net":[436],"birdsphere.com":[436],"bitesofberi.com":[436],"bjjdoc.com":[436],"blackberrybabe.com":[436],"blackcrossword.com":[436],"blessherheartyall.com":[436],"blogghetti.com":[436],"blondelish.com":[436],"bluebowlrecipes.com":[436],"bluetracker.gg":[436],"boardoftheworld.com":[436],"bodyketosis.com":[436],"boldappetite.com":[436],"boldjourney.com":[436],"bookroo.com":[436],"boozyburbs.com":[436],"bottleraiders.com":[436],"boundlessroads.com":[436],"bowerpowerblog.com":[436],"bowl-me-over.com":[436],"boxing247.com":[436],"boxofpuns.com":[436],"brainmass.com":[436],"brisbanekids.com.au":[436],"brooklynlimestone.com":[436],"buildingwithkinfolk.com":[436],"burntpelletbbq.com":[436],"butterhand.com":[436],"bwillcreative.com":[436],"campersmarts.com":[436],"canonrumors.com":[436],"caroha.com":[436],"carolbeecooks.com":[436],"carolinaroad.com":[436],"carwindshields.info":[436],"casamiacooking.com":[436],"castironrecipes.com":[436],"celebratingsimply.com":[436],"champsorchumps.us":[436],"chefsavvy.com":[436],"chunkbase.com":[436],"cjeatsrecipes.com":[436],"cjponyparts.com":[436],"cleananddelicious.com":[436],"clock.zone":[436],"cloudynights.com":[436],"cncsourced.com":[436],"cocinarepublic.com":[436],"coffeeforums.com":[436],"coldsorescured.com":[436],"colorxs.com":[436],"combotarot.com":[436],"confessionsofafitfoodie.com":[436],"confessionsofagroceryaddict.com":[436],"confettiandbliss.com":[436],"confettidaydreams.com":[436],"conscioushacker.io":[436],"construct101.com":[436],"convertbinary.com":[436],"cookeatgo.com":[436],"cookeryspace.com":[436],"cookieandkate.com":[436],"cookierun.gg":[436],"cookincanuck.com":[436],"cookingclassy.com":[436],"cookingmydreams.com":[436],"cookingwithkatiecross.com":[436],"cookingwithlei.com":[436],"cookwithkushi.com":[436],"corvsport.com":[436],"countrylivinginacariboovalley.com":[436],"countryrebel.com":[436],"cozycornercharm.com":[436],"craftsbyamanda.com":[436],"craftylittlegnome.com":[436],"cravetheplanet.com":[436],"cravinghomecooked.com":[436],"cravingsomethinghealthy.com":[436],"creativehomekeeper.com":[436],"creeklinehouse.com":[436],"crochet-patterns-free.com":[436],"crochething.com":[436],"crystaldigest.com":[436],"crystalmathlabs.com":[436],"cucinabyelena.com":[436],"cuckoo4design.com":[436],"culturedvultures.com":[436],"cupofflour.org":[436],"dailyyum.com":[436],"dashofsanity.com":[436],"dashofting.com":[436],"dayhikesneardenver.com":[436],"dealmama.com":[436],"decoholic.org":[436],"deeplysouthernhome.com":[436],"dehydratorliving.com":[436],"designerappliances.com":[436],"dessertfortwo.com":[436],"detroitsportsforum.com":[436],"developgoodhabits.com":[436],"dgcoursereview.com":[436],"diabetesselfmanagement.com":[436],"digitalcitizen.life":[436],"dimitrasdishes.com":[436],"discordtemplates.me":[436],"dishingupthedirt.com":[436],"diypete.com":[436],"dogsonplanes.com":[436],"dollartimes.com":[436],"domcooks.com":[436],"domestically-speaking.com":[436],"domesticheights.com":[436],"dominicancooking.com":[436],"dormroomcook.com":[436],"dreamalittlebigger.com":[436],"drivemehungry.com":[436],"gadgetsandwearables.com":[436],"gaming-fans.com":[436],"gardenandbloom.com":[436],"gardeningelsa.com":[436],"gatherforbread.com":[436],"glutenfreeguidehq.com":[436],"glutenfreeonashoestring.com":[436],"gmt400.com":[436],"goldrefiningforum.com":[436],"golfcartreport.com":[436],"goodenessgracious.com":[436],"goodgourds.com":[436],"govalleykids.com":[436],"govfacts.org":[436],"gps-forums.com":[436],"greedygourmet.com":[436],"greensnchocolate.com":[436],"greenvalleykitchen.com":[436],"grumpyrecipes.com":[436],"gtaboom.com":[436],"gymnastics-now.com":[436],"iamneverfull.com":[436],"ideasfornames.com":[436],"idonthavetimeforthat.com":[436],"ihcubcadet.com":[436],"ihearteating.com":[436],"imafoodie.com.au":[436],"imaginationsoup.net":[436],"imamother.com":[436],"immigrantstable.com":[436],"imodeler.com":[436],"improvesailing.com":[436],"inbloombakery.com":[436],"infoinspired.com":[436],"inquiringchef.com":[436],"insearchofyummyness.com":[436],"insidetherustickitchen.com":[436],"interestingengineering.com":[436,857,858],"ireadlabelsforyou.com":[436],"italianchef.com":[436],"itechguides.com":[436],"itinyhouses.com":[436],"itisakeeper.com":[436],"macexpertguide.com":[436],"machiningdoctor.com":[436],"madincrafts.com":[436],"maebells.com":[436],"magnet-fishing.com":[436],"maisieandruth.com":[436],"makeanddocrew.com":[436],"makenstitch.com":[436],"makinghomebase.com":[436],"mamagourmand.com":[436],"mamalovesfood.com":[436],"mamaneedscake.com":[436],"mamaslaundrytalk.com":[436],"mamaslearningcorner.com":[436],"manteligencia.com":[436],"mantelligence.com":[436],"mapleleafshotstove.com":[436],"marialuceydietitian.com":[436],"marinmamacooks.com":[436],"marvel.church":[436],"mathler.com":[436],"mathsathome.com":[436],"mattadlard.com":[436],"mealplanningmommies.com":[436],"meghanmakesdo.com":[436],"megmadewithlove.com":[436],"melskitchencafe.com":[436],"menhairstylesworld.com":[436],"messylittlemonster.com":[436],"mexicotravelsecrets.com":[436],"miamitake.com":[436],"milehighhappyhour.com":[436],"militarydisneytips.com":[436],"millennialboss.com":[436],"millennialships.com":[436],"minaelleskitchen.ca":[436],"mirlandraskitchen.com":[436],"misshomemade.com":[436],"mjandhungryman.com":[436],"mocoshow.com":[436],"momendeavors.com":[436],"mommyhatescooking.com":[436],"mommyoverwork.com":[436],"mommypotamus.com":[436],"monopolyland.com":[436],"moolasavingmom.com":[436],"mortadellahead.com":[436],"mossdigitalpublishing.com":[436],"motorious.com":[436],"mrshappyhomemaker.com":[436],"mtgarena.pro":[436],"mtgdecks.net":[436],"musthavemom.com":[436],"mut.gg":[436],"mybartender.com":[436],"mybmwi3.com":[436],"mychoiceschools.com.au":[436],"mycookingjourney.com":[436],"myeverydaytable.com":[436],"myglobalviewpoint.com":[436],"myhomemyglobe.com":[436],"mykitchenserenity.com":[436],"mynissanleaf.com":[436],"myplantifulcooking.com":[436],"myriadrecipes.com":[436],"mysuburbankitchen.com":[436],"mysweetketo.com":[436],"myswissalps.com":[436],"mytastycurry.com":[436],"paleomg.com":[436],"parentingchaos.com":[436],"parsleyandicing.com":[436],"pawsomerecipes.com":[436],"pbfingers.com":[436],"peaceloveandlowcarb.com":[436],"peakbagger.com":[436],"peanutbutterandjulie.com":[436],"pelobuddy.com":[436],"perchancetocook.com":[436],"persialou.com":[436],"personalityunleashed.com":[436],"pertpracticetest.com":[436],"pestseek.com":[436],"petalrepublic.com":[436],"petrinadarrah.com":[436],"pewterreport.com":[436],"photographypursuits.com":[436],"pickyeaterblog.com":[436],"piloncilloyvainilla.com":[436],"pinchofyum.com":[436],"plankandpillow.com":[436],"plantbasedjuniors.com":[436],"plantinformer.com":[436],"playbarkrun.com":[436],"playerstv.com":[436],"playpartypin.com":[436],"playthetunes.com":[436],"pluggedingolf.com":[436],"pokemoncard.io":[436],"populationpyramid.net":[436],"porofessor.gg":[436],"posturedirect.com":[436],"practicalpie.com":[436],"preparednessadvice.com":[436],"prepear.com":[436],"preschoolplayandlearn.com":[436],"pressurecookingtoday.com":[436],"princesshairstyles.com":[436],"printerknowledge.com":[436],"prodigalpieces.com":[436],"prologuetalk.com":[436],"prouditaliancook.com":[436],"pumpkinsandpetals.com":[436],"puptraveller.com":[436],"puzzles-to-print.com":[436],"pythoncentral.io":[436],"saintlad.com":[436],"salongeek.com":[436],"saltnpepperhere.com":[436],"sarahsvegankitchen.com":[436],"savingdessert.com":[436],"savorybitesrecipes.com":[436],"savoryspin.com":[436],"science-sparks.com":[436],"scotchandscones.com":[436],"scrapfabriclove.com":[436],"semidelicatebalance.com":[436],"semihomemaderecipes.com":[436],"seniorskillet.com":[436],"sewguide.com":[436],"shabbyfufu.com":[436],"shapeandjoy.com":[436],"sharktankrecap.com":[436],"shiplapandshells.com":[436],"shortgirltallorder.com":[436],"siepracticeexam.com":[436],"silverhomestead.com":[436],"simple-nourished-living.com":[436],"simpleshowing.com":[436],"simplesidedishes.com":[436],"simplicityandastarter.com":[436],"simplyhomeandhealth.com":[436],"simplymacros.com":[436],"sincerelysarad.com":[436],"sinfulkitchen.com":[436],"sixdollarfamily.com":[436],"sizzlingeats.com":[436],"skinnyfitalicious.com":[436],"skinnytaste.com":[436],"skiptomylou.org":[436],"skytough.com":[436],"slashgear.com":[436],"slowcookerclub.com":[436],"slowthecookdown.com":[436],"smartdrivinggames.com":[436],"smartmoneysimplelife.com":[436],"smokedbbqsource.com":[436],"smokinandgrillinwitab.com":[436],"snailpacetransformations.com":[436],"snowmobilehow.com":[436],"soapoperamagazine.com":[436],"soapoperanetwork.com":[436],"soapoperaspy.com":[436],"societyofrock.com":[436],"soho.com.au":[436],"solveyourtech.com":[436],"somethingaboutsandwiches.com":[436],"somuchbetterwithage.com":[436],"songbirdblog.com":[436],"songmeaningsandfacts.com":[436],"soreyfitness.com":[436],"soupaddict.com":[436],"southernmadesimple.com":[436],"spatuladesserts.com":[436],"spotifystats.com":[436],"status.net":[436],"steampoweredfamily.com":[436],"stephsocial.com":[436],"stillbeingmolly.com":[436],"stillrealtous.com":[436],"stitch11.com":[436],"stockpilingmoms.com":[436],"streamersplaybook.com":[436],"strictlyweddings.com":[436],"survivalsullivan.com":[436],"survivingthestores.com":[436],"sweetandsavorybyshinee.com":[436],"sweetandsimpleliving.com":[436],"sweetlittlebluebird.com":[436],"sweetopia.net":[436],"sweetpotato3.com":[436],"sweetpotatosoul.com":[436],"sweetsofties.com":[436],"talesofthemiddleages.com":[436],"tastingtothrive.com":[436],"tastyairfryerrecipes.com":[436],"tastytreatsandeats.com":[436],"tdalabamamag.com":[436],"tdeecalculator.me":[436],"techcrawlr.com":[436],"technipages.com":[436],"techpenny.com":[436],"tegutalk.com":[436],"tellmemoregolf.com":[436],"territorysupply.com":[436],"tessiestable.com":[436],"thatlowcarblife.com":[436],"thatspicychick.com":[436],"thatswhatchesaid.net":[436],"thatveganbabe.com":[436],"the-travel-life.com":[436],"theallergychef.com":[436],"theatretrip.com":[436],"theawesomegreen.com":[436],"thebatavian.com":[436],"thebestcakerecipes.com":[436],"theboondocksblog.com":[436],"theburntbuttertable.com":[436],"thecaffeinatedsnail.com":[436],"theconsciousplantkitchen.com":[436],"thecontentauthority.com":[436],"thecookingcollective.com.au":[436],"thecookingfoodie.com":[436],"thecozyplum.com":[436],"thecraftathomefamily.com":[436],"thedigitalcrowns.com":[436],"thedinkpickleball.com":[436],"thedomesticrebel.com":[436],"theeducatorsroom.com":[436],"thefeatherednester.com":[436],"theflattopking.com":[436],"thefrugalgirls.com":[436],"thegardeningdad.com":[436],"thegardeningfoodie.com":[436],"thegeneticchef.com":[436],"theglucosegourmet.com":[436],"theglutenfreeaustrian.com":[436],"thegoodride.com":[436],"thegritandpolish.com":[436],"thehappyhousewife.com":[436],"theharvestkitchen.com":[436],"thehealthyhomeeconomist.com":[436],"thehouseoffancy.com":[436],"thehumbledhomemaker.com":[436],"thehungrysoles.com":[436],"thekoreanvegan.com":[436],"thelifestylecure.com":[436],"thelist.com":[436],"thematbakh.com":[436],"themerrythought.com":[436],"themilitarywifeandmom.com":[436],"themilliondollarmama.com":[436],"themoderngram.com":[436],"themom100.com":[436],"theorganisedhousewife.com.au":[436],"thepinterestedparent.com":[436],"theplantbasedschool.com":[436],"therapybypro.com":[436],"therookiejurist.com":[436],"thesaltypot.com":[436],"thesaturnforums.com":[436],"thesavorychopstick.com":[436],"thescattymum.com":[436],"theshabbytree.com":[436],"theshaderoom.com":[436],"theskinnyishdish.com":[436],"thesologlobetrotter.com":[436],"thestayathomechef.com":[436],"thesuburbanmom.com":[436],"thesugarfreediva.com":[436],"thesurvivalmom.com":[436],"thetabletopfamily.com":[436],"thetechwire.com":[436],"theturquoisehome.com":[436],"theurbenlife.com":[436],"thevetdesk.com":[436],"thewanderlustkitchen.com":[436],"thewoodgraincottage.com":[436],"theyarncrew.com":[436],"thisishowwebingham.com":[436],"thislittlehome.com":[436],"thoroughlytravel.com":[436],"thought.is":[436],"thunderboltlaptop.com":[436],"tiffinandteaofficial.com":[436],"timelessmyths.com":[436],"tipjunkie.com":[436],"tipranks.com":[436,887,888],"tmcadaptations.net":[436],"tomakeamommy.com":[436],"tornadopath.com":[436],"toshistable.com":[436],"totallythebomb.com":[436],"trailmanorowners.com":[436],"trainfanatics.com":[436],"travelawaits.com":[436],"travelingjules.com":[436],"treadmill.run":[436],"treasurie.com":[436],"triadmomsonmain.com":[436],"trumpexcel.com":[436],"turkishliving.com":[436],"twoplaidaprons.com":[436],"twopurplefigs.com":[436],"tysonsreporter.com":[436],"f4wonline.com":[437],"familyfelicity.com":[437],"familyroadtrip.co":[437],"fantasyfootballreports.com":[437],"farmersalmanac.com":[437],"farmingshelter.com":[437],"fatforweightloss.com.au":[437],"fathermag.com":[437],"feelslikehomeblog.com":[437],"fillmyrecipebook.com":[437],"financialsamurai.com":[437],"findingseaturtles.com":[437],"findingtimetofly.com":[437],"fishedthat.com":[437],"fitasamamabear.com":[437],"fitmamarealfood.com":[437],"fitmittenkitchen.com":[437],"fitnessfooddiva.com":[437],"fittoservegroup.com":[437],"flavorfulife.com":[437],"flighthacks.com.au":[437],"floandgrace.com":[437],"foldnfly.com":[437],"foodandjourneys.net":[437],"foodcrumbles.com":[437],"foodie.com":[437],"foodiefiasco.com":[437],"foodnutters.com":[437],"foodrenegade.com":[437],"fordfullsize.com":[437],"fortniteinsider.com":[437],"fourwheeltrends.com":[437],"foxandpinestitches.com":[437],"fpsindex.com":[437],"freehomeschooldeals.com":[437],"freemonogrammaker.com":[437],"freestyletravelers.com":[437],"freshbeanbakery.com":[437],"fromabcstoacts.com":[437],"fromicecreamtosteak.com":[437],"fromscratchdaily.com":[437],"fromtheangels.com":[437],"frondtech.com":[437],"frontporchlifemagazine.com":[437],"frontrangefed.com":[437],"fun-a-day.com":[437],"funfoodfrolic.com":[437],"funinfirst.com":[437],"hairbuddha.net":[437],"halfmarathons.net":[437],"handsonaswegrow.com":[437],"handsthatbless.com":[437],"handylittleme.com":[437],"happyfoodhealthylife.com":[437],"harryknowsball.com":[437],"hausandhand.com":[437],"healthdigest.com":[437],"healthyheartyrecipes.com":[437],"healthylittlefoodies.com":[437],"healthynibblesandbits.com":[437],"heartifb.com":[437],"heatherlikesfood.com":[437],"hecktictravels.com":[437],"hellolovelystudio.com":[437],"herviewfromhome.com":[437],"hifiplus.com":[437],"highchairchronicles.com":[437],"hiphipgourmet.com":[437],"hiride.com":[437],"hockeywilderness.com":[437],"hogwarts.cafe":[437],"holajalapeno.com":[437],"holidayscalendar.com":[437],"holisticsquid.com":[437],"homanathome.com":[437],"homecookedroots.com":[437],"homemaking.com":[437],"homeworthy.com":[437],"honestgolfers.com":[437],"hookedonhouses.net":[437],"hothardware.com":[437],"housekeen.com":[437],"houseofhepworths.com":[437],"houseofturquoise.com":[437],"houstonherald.com":[437],"howmuchisin.com":[437],"husaberg.org":[437],"cccam4sat.com":[438],"hindisubbedacademy.com":[438],"hm4tech.info":[438],"tutorgaming.com":[438],"arcade.buzzrtv.com":[439,440],"gameplayneo.com":[439,440,441,894],"games.bnd.com":[439,440],"games.everythingzoomer.com":[439,440],"games.mercedsunstar.com":[439,440],"games.metro.us":[439,440],"puzzles.centralmaine.com":[439,440],"vnjpclub.com":[441],"abysscdn.com":[446,447,448,449],"playembedapi.site":[448,449],"abyssplayer.com":[450,451],"zokaj.com":[451,452],"instream.pro":[460],"hdstream.one":[460],"papahd.info":[460],"streamcasthub.store":[462],"fc2ppv.stream":[465],"hentaicovid.com":[465],"sweetie-fox.com":[465],"tophentaicomics.com":[467],"liveonlinesports.net":[468],"nos.nl":[469],"qub.ca":[470,471],"kazefuri.id":[472],"erotaredogaonly.xyz":[473],"player.pl":[474,787,788],"pilot.wp.pl":[475],"zilinak.sk":[476],"updown.link":[476,706],"wiadomosci.wp.pl":[477],"tradingview.com":[481,743],"infogenyus.top":[482],"storage.googleapiscdn.com":[482,500,501,502],"stream.googleapiscdn.com":[482,500,501,502],"carensureplan.com":[483],"llanfairpwllgwyngy.com":[484,485],"elamigosgames.net":[486],"gofilmizle.com":[487],"dizipal1539.com":[488],"dizipal1540.com":[488],"dizipal1552.com":[488],"dizipal1555.com":[488],"dizipal1564.com":[488],"dizipal1567.com":[488],"dizipal1579.com":[488],"dizipal1580.com":[488],"dizipal1592.com":[488],"trgoals1527.xyz":[489],"trgoals1536.xyz":[489],"trgoals1539.xyz":[489],"trgoals1540.xyz":[489],"macizletaraftarium.online":[489],"inattv1284.xyz":[489],"inattv1296.xyz":[489],"inattv1299.xyz":[489],"inattv1307.xyz":[489],"inattv1311.xyz":[489],"inattv1319.xyz":[489],"inattv1320.xyz":[489],"inattv1323.xyz":[489],"inattv1335.xyz":[489],"inattv1347.xyz":[489],"hdfilmizlesen.com":[490,491],"canlikolik.my":[492,493,494,495],"vipifsa.com":[496],"streamobs.net":[497,498],"getitfree.cn":[504],"osuskinner.com":[505,696,697],"techably.com":[508],"maccanismi.it":[509],"downloadudemy.com":[510,592],"okteve.com":[511,512,513,981],"ohmybrush.com":[514],"tecnobillo.com":[515],"tattle.life":[519],"techinferno.com":[521],"cybar.xyz":[522,639,640,641],"tio.ch":[524,525],"erinsakura.com":[527],"delo.bg":[529],"stagemilk.com":[529],"tautasdziesmas.lv":[529],"br0wsers.com":[530],"go.discovery.com":[531,532],"miohentai.com":[533],"javtrailers.com":[534],"the-sun.com":[536,537],"k12reader.com":[538],"slutmesh.net":[539],"radioitalylive.com":[541],"radiolovelive.com":[541],"radiosantaclaus.com":[541],"radionorthpole.com":[541],"tubsxxx.com":[542],"mockupplanet.com":[543],"subtitleone.cc":[544],"dafreeporn.com":[546],"sunhope.it":[547],"textovisia.com":[550],"anonymz.com":[551],"10.com.au":[552,553,554,892,893],"10play.com.au":[552,553,892,893],"pornoschlange.com":[555],"zona-leros.com":[555],"hardwarezone.com.sg":[556],"rethmic.com":[557],"romhustler.org":[559],"b2bhint.com":[560,561],"flightsim.to":[562,563,564,565],"nudes7.com":[566],"openculture.com":[567],"kawarthanow.com":[567],"send-anywhere.com":[568],"player.stv.tv":[569],"imagefap.com":[570,702,703,704],"khsn1230.com":[571],"thevalley.fm":[571],"tumblr.com":[572],"funker530.com":[573],"alueviesti.fi":[574],"kiuruvesilehti.fi":[574],"koramaup.com":[575],"cctvwiki.com":[576],"sonixgvn.net":[576,612,690,691,692,693,694],"tainhanhvn.com":[578],"1apple.xyz":[579],"integral-calculator.com":[581],"derivative-calculator.net":[581],"lbprate.com":[583],"pherotruth.com":[584],"723qrh1p.fun":[586],"mediaset.es":[587],"ncdexlive.org":[588],"spfutures.org":[588],"spanishdict.com":[589,590],"play.tv3.ee":[591],"play.tv3.lt":[591],"arealgamer.org":[593],"jav.re":[594],"forsal.pl":[595,939,940,941,942,943,944],"freepreset.net":[597],"givee.club":[598],"biologyclass.club":[599],"combateggs.com":[599],"deadlyegg.com":[599],"egggames.best":[599],"shockers.one":[599],"yts-subs.net":[600],"avpgalaxy.net":[601],"beatsnoop.com":[602],"tweakcentral.net":[603],"filemoon-59t9ep5j.xyz":[604],"ps2-bios.com":[605],"maisonbrico.com":[606],"tokuvn.com":[609],"kizi.com":[610],"kpopjams.com":[611],"video-to-mp3-converter.com":[613],"durhamopenhouses.com":[614],"careersatcouncil.com.au":[614],"earncrypto.co.in":[615],"adzz.in":[616,617],"sportstiger.com":[618],"uploadmall.com":[619,750],"swisscows.com":[620,621],"ilsole24ore.com":[622],"bravoporn.com":[625],"hellporno.com":[625],"blogmado.com":[627],"barranquillaestereo.com":[628],"cartoonstvonline.com":[628],"diaobe.net":[628],"freecricket.net":[628],"hannibalfm.net":[628],"megafire.net":[628],"pa1n.xyz":[628],"programsolve.com":[628],"teczpert.com":[628],"yelitzonpc.com":[628],"colearn.id":[629],"webrick.com":[632],"wp.pl":[633],"prod-tv.wp.pl":[634],"tv.wp.pl":[634],"cryptstream.de":[642],"medscape.com":[643],"hdrez.com":[644,645],"rank1-media.com":[646],"lifematome.blog":[647],"sociologicamente.it":[648],"xgroovy.com":[651],"reymit.ir":[652],"my.irancell.ir":[653],"batchkun.com":[654],"indianyug.com":[655],"khoaiphim.com":[656],"nick.com":[657],"bangpremier.com":[658],"nyaa.iss.ink":[660],"aliendictionary.com":[661],"nbc.com":[662,663],"lordchannel.com":[664],"dvm360.com":[665],"novelhall.com":[667],"bagi.co.in":[668],"kuponigo.com":[670],"pureleaks.net":[671],"pop-player.com":[672,673],"foxtel.com.au":[674,675],"sshkit.com":[677],"speedrun.com":[678],"senda.pl":[679],"app.studysmarter.de":[680],"app.vaia.com":[680],"9animetv.to":[681],"eee1.lat":[682],"sousou-no-frieren.com":[683],"cheatography.com":[684],"tourbobit.com":[685],"receitasdaora.online":[695],"db-creation.net":[698],"loot-link.com":[699],"moutogami.com":[699],"apkprime.org":[700],"dfast.app":[701],"apkmirror.com":[705],"xhamsterporno.mx":[707,708,709,710,711,712,713,714,715],"xhreal3.com":[707,708,709,710,711,712,713,714,715],"timesnewsgroup.com.au":[716],"hentaimama.tv":[717],"ultimate-guitar.com":[721],"twitchmetrics.net":[722],"tandess.com":[723],"pink-sluts.net":[724],"vandaaginside.nl":[727,728,729],"hidan.co":[730,731],"sport890.com.uy":[738],"pianetalecce.it":[740],"filmizlehdizle.com":[741],"fullfilmizlesene.net":[741],"zone-telechargement.ing":[744],"smailpro.com":[751],"tvn24.pl":[755],"videovak.com":[756,757],"gameshop4u.com":[760],"historicaerials.com":[761,916,917],"firestream.to":[762,865],"rjno1.com":[763],"anitube22.vip":[768],"vikatan.com":[769],"dhtpre.com":[770],"national-park.com":[771],"fearmp4.ru":[773],"sbs.com.au":[774,775,776,777,778,779,780,781],"youku.com":[784],"ignboards.com":[785],"publicrecords.netronline.com":[789],"nikke.win":[790],"maggotdrowning.com":[794],"teracourses.com":[795],"linovelib.com":[802],"rustorkacom.lib":[803],"eatcells.com":[805],"thelinuxcode.com":[812,813],"fu-4u3omzw0.nl":[814,912],"imdpu9eq.com":[814,912],"mee-cccdoz45.com":[814,912],"4live.online":[815],"javindosub.site":[816],"vstream.id":[816],"moviekhhd.biz":[819],"litv.tv":[822],"claudelog.com":[823,824],"sporx.com":[825],"imleagues.com":[826],"santafenewmexican.com":[827],"tdtnews.com":[827],"myhentaigallery.com":[828],"csst.at":[829],"multiup.org":[830],"magma.com":[835,918,919,920,921],"globetv.app":[836,837],"c.newsnow.com":[838,839],"legendsofmodding.org":[840],"crunchyscan.st":[841],"browser.lol":[844],"teamtalk.com":[846],"techsynchron.com":[847,848,849],"arakpop.net":[850],"game.digitap.eu":[855],"ozbargain.com.au":[861],"sreality.cz":[862,863],"bdjobs.com":[864],"hao123.com":[866],"rule34.world":[867],"stories.los40.com":[872],"viu.com":[874],"unrealengine.com":[875],"oe24.at":[877,878],"citibank.com.sg":[879],"biologianet.com":[880,881,882],"waitrosecellar.com":[883,884,885],"gry-online.pl":[886],"tntdrama.com":[889,890,891],"9now.nine.com.au":[897],"livemint.com":[898,899],"login.asda.com":[900,901],"mandai.com":[902,903],"choose.kaiserpermanente.org":[904],"global.novelpia.com":[913,914,915],"gemfellowship.org":[922],"longhall.consulting":[923],"strand-co.com":[924],"adrissa.com.co":[925],"qualityrental.com":[925],"rapidkil.com.au":[926],"eventbrite.com":[927,928],"formula1.com":[927,928],"qobuz.com":[927,928],"tirerack.com":[927,928],"insurancejournal.com":[932],"modernmom.com":[932],"predic.ro":[932],"abema.tv":[933],"official.coomer.com.co":[934],"aliexpress.us":[935,936],"oui.sncf":[937],"abhijith.page":[938],"helpmonks.com":[938],"bg-mania.jp":[939,940,941,942,943,944],"buzzfeed.com":[939,940,941,942,943,944],"joemonster.org":[939,940,941,942,943,944],"jmmv.dev":[945],"ericdraken.com":[946],"elotrolado.net":[948],"steamcommunity.com":[949,950],"pcgamingwiki.com":[951,952],"stamfordadvocate.com":[954],"clickorlando.com":[955],"diariovasco.com":[958],"680thefan.com":[959],"pixabay.com":[961],"healf.com":[962,963,964],"4game.ru":[965,966],"goodcar.com":[967],"gala.com":[968],"pepper.ru":[969],"promodescuentos.com":[970],"coursera.org":[971],"gazeta.ru":[972],"akronnewsreporter.com":[973],"brushnewstribune.com":[973],"chicagotribune.com":[973],"courant.com":[973],"lamarledger.com":[973],"oneidadispatch.com":[973],"pottsmerc.com":[973],"southplattesentinel.com":[973],"blog.cloudflare.com":[974],"www.cloudflare.com":[974],"onual.com":[975],"www.hoyolab.com":[976],"hoyolab.com":[977,978,979,980],"ceramic.or.kr":[983],"view.ceros.com":[984],"archive.li":[985],"archive.today":[985]},"not":{"job.nw.de":[315],"www.hoyolab.com":[977,978,979]}});
