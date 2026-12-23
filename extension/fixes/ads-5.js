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
})({"fixes":[["answerFetch","adsbygoogle"],["stopEval"],["stopOnRead","__eiPb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","LieDetector"],["stopOnRead","newcontent"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["stopScript","setTimeout","admc"],["removeText","script","fundingChoicesCalled"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopScript","$","window.open"],["stopWindows"],["stopOnRead","SBMGlobal.run.gramCallback"],["stopListener","load","(!i)"],["answerXhr","googlesyndication"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Adcash"],["removeText","script","/adbl/i"],["stopListener","","_0x"],["stopListener","","Adblock"],["stopOnWrite","Adcash"],["stopScript","jQuery","TestAdBlock"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["stopOnWrite","cticodes"],["stopOnWrite","imgadbpops"],["stopScript","document.getElementById","document.write"],["fastTimeout","redirect","4000"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["set","flashvars.adv_pre_src",""],["set","page_params.holiday_promo","true"],["stopOnWrite","ads_priv"],["stopOnRead","document.dispatchEvent"],["stopOnRead","adBlockDetected"],["stopOnWrite","t4PP"],["stopOnRead","document.createElement"],["removeAttribute","href|target","a[href=\"https://imgprime.com/view.php\"][target=\"_blank\"]","complete"],["noPopAds"],["fastTimeout"],["stopOnRead","AaDetector"],["stopScript","ExoLoader"],["stopScript","puShown","/doOpen|popundr/"],["removeText","script","window.open"],["stopOnRead","btoa"],["set","blockAdBlock","true"],["stopOnWrite","__htapop"],["stopScript","document.createElement","script"],["set","flashvars.adv_pre_vast",""],["stopListener","getexoloader"],["stopOnRead","oms.ads_detect"],["stopOnRead","hasAdBlock"],["stopListener","","pop"],["stopOnRead","popns"],["stopOnStack","navigator.userAgent","pushiserve"],["stopListener","load","creativeLoaded-"],["stopAnimation","exoframe"],["stopListener","/^load[A-Za-z]{12,}/"],["stopOnStack","document.createElement","rollexzone"],["stopTimeout","tick","1000"],["set","registerLazyExo","noopFunc"],["set","can_run_ads","true"],["stopTimeout","test","0"],["set","adblock","false"],["stopTimeout","checkPub","6000"],["set","console.clear","undefined"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopListener","","_blank"],["stopOnRead","ExoLoader.addZone"],["set","isAdBlockActive","false"],["stopOnRead","console.clear"],["stopEvalIf","replace"],["set","$.magnificPopup.open","noopFunc"],["stopScript","document.getElementById","undefined"],["stopOnWrite","stagedPopUnder"],["fastInterval","clearInterval"],["stopTimeout","document.querySelector","5000"],["stopOnRead","exoJsPop101"],["set","adblockSuspected","false"],["set","cRAds","false"],["stopScript","document.querySelectorAll","popMagic"],["stopOnWrite","hidekeep"],["stopListener","load","adb"],["stopOnRead","__Y"],["stopOnRead","document.createEvent"],["stopOnWrite","ShowAdbblock"],["stopTimeout","style"],["stopEvalIf","ExoLoader"],["set","flashvars.adv_pause_html",""],["stopScript","btoa","BOOTLOADER_LOADED"],["stopTimeout","nextFunction","2000"],["stopListener","load","nextFunction"],["stopOnWrite","smrtSB"],["stopWindows","_blank"],["stopOnRead","dataPopUnder"],["stopScript","is_noadblock","window.location"],["stopListener","load","hblocked"],["stopScript","$","AdBlockUtil"],["set","showAds","true"],["answerFetch","googlesyndication"],["stopTimeout","css_class.show"],["stopOnWrite","adBlockDetected"],["stopListener","DOMContentLoaded","adlinkfly"],["stopTimeout","updato-overlay","500"],["stopTimeout","innerText","2000"],["stopOnRead","SmartWallSDK"],["removeJson","*","*.adserverDomain"],["stopScript","JSON.parse","atob"],["answerXhr","/doubleclick|googlesyndication/"],["set","blockAdBlock","noopFunc"],["stopOnRead","registerSlideshowAd"],["stopTimeout","()","50"],["stopOnRead","mm"],["answerFetch","method:HEAD"],["stopListener","","0x"],["stopOnRead","_0xbeb9"],["fastInterval","","1800"],["stopScript","$","azar"],["stopOnRead","jsPopunder"],["stopListener","/^(?:click|mousedown)$/","_0x"],["stopOnRead","Aloader.serve"],["set","sp_ad","true"],["stopOnRead","app_vars.force_disable_adblock"],["stopListener","click","pop_under"],["stopTimeout","location.href","500"],["set","CaptchmeState.adb","undefined"],["stopScript","$","open"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","googletag"],["stopOnRead","performance"],["stopOnWrite","getIfc"],["stopTimeout","_0x"],["set","adblockcheck","false"],["stopWindows","!bergblock","10"],["set","_pop","noopFunc"],["stopTimeout","n.trigger","1"],["set","CnnXt.Event.fire","noopFunc"],["stopScript","document.getElementById","ads"],["answerXhr","method:HEAD"],["stopOnRead","encodeURIComponent"],["set","frg","1"],["stopTimeout","adblock"],["set","ads","true"],["stopOnWrite","KillAdBlock"],["stopListener","click","read_cookie"],["stopScript","eval","replace"],["stopOnWrite","checkAdBlocker"],["stopListener","","midRoll"],["stopOnRead","Debugger"],["stopTimeout","warning","100"],["set","VMG.Components.Adblock","false"],["stopOnRead","isAdEnabled"],["stopTimeout","Adblock"],["stopScript","crakPopInParams"],["stopScript","onload","onclick"],["stopOnRead","console.log"],["set","hasPoped","true"],["stopOnStack","Math.round","inlineScript"],["set","jQuery.adblock","false"],["stopScript","document.getElementById","blocker_div"],["stopOnRead","checkAdblock"],["stopTimeout","google_jobrunner"],["answerFetch","ads"],["answerFetch","doubleclick","length:10","{\"type\":\"cors\"}"],["stopTimeout","null","4000"],["stopListener","load","showModal"],["stopScript","addEventListener","nextFunction"],["stopTimeout","()","2500"],["removeText","script","FingerprintJS"],["set","gadb","false"],["stopTimeout","showPopup"],["set","checkadBlock","noopFunc"],["stopScript","document.getElementsByTagName","script"],["stopTimeout","window.open"],["stopTimeout","innerHTML"],["stopListener","load","autoRecov"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["stopOnWrite","Ha"],["stopOnWrite","spot"],["set","flashvars.popunder_url",""],["stopOnRead","decodeURIComponent"],["answerXhr","ads"],["set","is_adblocked","false"],["stopOnRead","XMLHttpRequest"],["stopOnRead","localStorage"],["fastInterval","","","0.02"],["set","t","0"],["stopScript","document.documentElement","break;case $."],["stopWindows","adblock","1","obj"],["answerFetch","ujsmediatags method:HEAD"],["set","adsAreBlocked","false"],["stopScript","document.oncontextmenu"],["stopScript","document.onmousedown"],["stopScript","document.onkeydown"],["stopTimeout","ai_adb"],["stopOnRead","pa"],["stopOnRead","onload"],["set","flashvars.logo_text",""],["stopOnRead","checkAds"],["stopTimeout","displayCookieWallBanner"],["stopScript","atob","encodeURIComponent"],["answerXhr","svonm"],["answerXhr","/\\/VisitorAPI\\.js|\\/AppMeasurement\\.js/"],["stopTimeout","Math.round","1000"],["set","count","0"],["set","LoadThisScript","true"],["stopOnRead","Popunder"],["stopOnRead","initPu"],["noBlockAdBlock"],["set","pop_target","null"],["set","$easyadvtblock","false"],["stopOnRead","popunder"],["stopScript","document.getElementById","send"],["stopScript","document.addEventListener","nextFunction"],["stopWindows","/^/","1"],["stopInterval","visibility","1000"],["stopOnRead","aclib"],["stopEvalIf","tmohentai"],["stopOnWrite","ai_adb_overlay"],["set","Advertisement","1"],["stopEvalIf","ads"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["stopOnWrite","popup_ads"],["stopOnRead","scriptwz_url"],["stopScript","Math.random","Exoloader"],["stopTimeout","offsetWidth"],["stopScript","jQuery","undefined"],["stopScript","document.getElementById","for-variations"],["stopOnRead","pwparams"],["stopTimeout","AdBlock"],["stopOnRead","adsBlocked"],["stopOnRead","Base64"],["answerFetch","google"],["stopOnRead","parcelRequire"],["stopOnRead","EviPopunder"],["stopScript","adver"],["set","canRunAds","true"],["stopOnWrite","mdp_deblocker"],["stopTimeout","","1"],["stopScript","$","modal"],["removeText","script","ExoLoader"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopListener","","checkTarget"],["stopTimeout","blocker"],["stopOnRead","b2a"],["set","blockAdBlock","trueFunc"],["stopTimeout","bait"],["removeText","script","adblock"],["stopScript","jQuery","adblocker"],["stopScript","$","Math.random"],["set","ezstandalone.enabled","true"],["replaceText","script","/'globalConfig':.*?\",\\s};var exportz/s","};var exportz"],["set","foundation.adPlayer.bitmovin","{}"],["removeJson","adReinsertion"],["set","Object.prototype.adReinsertion.homad.enabled","false"],["stopScript","$","detected"],["stopListener","DOMContentLoaded","scriptwz_url"],["set","go_popup","{}"],["stopScript","$","offsetHeight"],["set","noBlocker","true"],["set","adsbygoogle","null"],["stopScript","document.createElement","adblock"],["stopScript","globalThis","break;case"],["stopOnRead","penci_adlbock"],["removeText","script","popUnderUrl"],["removeAttribute","data-popunder-url"],["cookie","juicyads0","1","",""],["cookie","juicyads1","1","",""],["cookie","juicyads2","1","",""],["answerXhr","adsbygoogle"],["stopOnRead","adblockDetector"],["set","adsLoadable","true"],["stopRefresh"],["stopListener","","show"],["stopTimeout","0x"],["stopScript","addEventListener","google_ad_client"],["stopOnRead","mdpDeBlocker"],["stopTimeout","modal"],["stopListener","load","antiblock"],["stopScript","decodeURIComponent","ai_"],["stopTimeout","native"],["fastInterval","countdown","*","0.001"],["stopWindows","!t.me"],["stopTimeout","bADBlock"],["fastInterval","secondsLeft"],["set","adBlockDetected","null"],["stopOnRead","document.write"],["stopTimeout","alert"],["stopTimeout","ads"],["fastTimeout","","10000","0"],["set","sgpbCanRunAds","true"],["stopOnRead","pareAdblock"],["stopListener","DOMContentLoaded","script[data-domain="],["stopTimeout",".call(null)","10"],["stopTimeout",".call(null)"],["removeText","script","DisplayAcceptableAdIfAdblocked"],["stopTimeout","(null)","10"],["stopOnStack","Math","onerror"],["removeText","script","/==undefined.*body/"],["stopOnStack","Math.random","/injectedScript|blob/"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["removeText","script","popMagic"],["stopListener","click","popMagic"],["stopListener","","popMagic"],["replaceText","script","/.*adConfig.*frequency_period.*/","(async () => {const a=location.href;if(!a.includes(\"/download?link=\"))return;const b=new URL(a),c=b.searchParams.get(\"link\");try{location.assign(`${location.protocol}//${c}`)}catch(a){}} )();"],["stopTimeout","no-referrer-when-downgrade"],["removeText","script","/popns|\\)\\.substr/"],["stopScript","document.dispatchEvent","myEl"],["stopOnRead","ExoDetector"],["stopTimeout","/loadMomoVip|loadExo|includeSpecial/"],["stopOnStack","document.createElement","loadNeverBlock"],["set","flashvars.mlogo",""],["stopScript","CustomEvent","ExoLoader"],["stopTimeout","appendChild"],["stopTimeout","offsetWidth","2000"],["replaceText","script","adv_","no_adv_","condition","kt_player.swf","sedCount","10"],["removeText","script",";}}};break;case $."],["stopScript","Math","zfgloaded"],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopOnStack","Math.random","/\\st\\.[a-zA-Z]*\\s/"],["stopScript","navigator","break;case $."],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["stopScript","JSON","break;case"],["stopScript","Math","zfgcodeloaded"],["removeText","script","wpadmngr.com"],["stopScript","globalThis","adserverDomain","/^data:/"],["stopScript","navigator","FingerprintJS"],["stopScript","addEventListener","HTMLAllCollection"],["stopOnStack","document.getElementsByTagName","_createCatchAllDiv"],["stopListener","/click|mouse/","[native code]","elements","document"],["set","PlayerConfig.trusted","true"],["set","PlayerConfig.config.AffiliateAdViewLevel","3"],["stopListener","DOMContentLoaded","history.go"],["stopListener","load","puTSstrpcht"],["fastInterval","timer"],["stopWindows","!/prcf.fiyar|themes|pixsense|.jpg/"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopEvalIf","js_func_decode_base_64"],["stopScript","document.createElement","js_func_decode_base_64"],["stopEvalIf","adsbygoogle"],["stopListener","load","innerHTML"],["removeText","script","onerror"],["stopOnStack","document.getElementsByTagName","adsBlocked"],["stopOnWrite","ai_front"],["stopScript","b2a","ai_adb","/^data:/"],["removeText","script","ai_adb"],["stopListener","load","abDetectorPro"],["stopTimeout","ai_"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["removeText","script","deblocker"],["stopScript","document.createElement","admiral"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/admiral|-engaged/","excludes",",\\\""],["removeText","script","/window\\.admiral|adblockerDisabled/","excludes",",\\\""],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)/","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["removeText","script","/adblockerDisabled|\\.cmd\\.unshift|admiral/","excludes",",\\\""],["editJson",".EnableAdmiral=false"],["editJson",".ShowAds=false"],["set","gnt.x.uam","undefined","runAt","interactive"],["editJson","..admiralScriptCode"],["stopScript","admiral"],["editJson","..props.children.*[?.key==\"admiral-script\"]"],["editJson","..props.config.ad.enabled=false"],["editJson","..Admiral.isEnabled=false"],["editJson","..admiral=false"],["stopTimeout","error-report.com"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeText","script","HTMLIFrameElement"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["set","loadShield","noopFunc"],["replaceArgument","Range.prototype.createContextualFragment","0","json:\"<script></script>\"","condition","html-load.com"],["set","adLight","true"],["replaceText","script","/^.+/gms","!function(){var e=Object.getOwnPropertyDescriptor(Element.prototype,\"innerHTML\").set;Object.defineProperty(Element.prototype,\"innerHTML\",{set:function(t){return t.includes(\"html-load.com\")?e.call(this,\"\"):e.call(this,t)}})}();","condition","html-load.com"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["stopTimeout","[native code]","500"],["removeText","script","adrecover.com"],["removeText","script","head.appendChild.bind"],["removeText","script","/^\\(async\\(\\)=>\\{function.{1,200}head.{1,100}\\.bind.{1,900}location\\.href.{1,100}\\}\\)\\(\\);$/"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","() => eval"],["removeText","script","/:\\[?window,/"],["removeText","script",": window,"],["removeText","script","await new Promise"],["removeText","script","&&window,"],["removeText","script","void 0||window,"],["removeText","script","void 0 || window,"],["removeText","script",").join(String.fromCharCode"],["removeText","script","\"nowprocket\""],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["editJson","..AdShield.isEnabled=false"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["removeText","script","/\"__adblocker\"|\"data-sdk\"/"],["removeText","script","antiAdBlockerHandler"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock/i"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["stopScript","WebAssembly","atob"],["replaceResult","Array.prototype.shift","/^.+$/s","","condition","https"],["stopOnStack","HTMLElement.prototype.click","_0x"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["removeText","script","/h=decodeURIComponent|popundersPerIP|dtnoppu|adserverDomain/"],["stopScript","addEventListener","adserverDomain"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["removeText","script","/detect/i"],["removeText","script","popundersPerIP"],["removeJson","ads playerAds"],["editJson","..allowAdblock=true"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["stopListener","np.detect"],["answerFetch","googlesyndication","length:40000-60000"],["answerFetch","mode:no-cors"],["stopListener","DOMContentLoaded","adb"],["stopListener","DOMContentLoaded","adClosedTimestamp"],["removeText","script","ads"],["editJson","..adBlockerDetectorEnabled=false"],["removeText","script","location.href"],["stopScript","document.addEventListener","window.open"],["set","__ninjaAdMaxAbdLoaded","true"],["stopTimeout","offsetHeight"],["stopTimeout","adbl"],["answerFetch","doubleclick"],["set","googletag._loaded_","true"],["removeText","script","/bait/i"],["local","locker_timestamp","$now$"],["stopTimeout","checkAdblockUser"],["stopScript","RegExp","navigator.userAgent"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["set","appContext.adManager.context.current.adFriendly","false"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","dsanity_ad_block_vars"],["fastTimeout","downloadbtn"],["set","blockAdBlock._options.baitClass","null"],["stopEvalIf","show"],["stopListener","/^(?:click|mousedown)$/","latest!=="],["stopTimeout","showModal"],["stopScript","$","css"],["stopOnRead","detectAdBlocker"],["stopOnStack","document.getElementById","adsBlocked"],["set","fuckAdBlock._options.baitClass","null"],["set","qpcheck.ads","noopFunc"],["fastInterval","counter","*"],["set","googletag._vars_","{}"],["set","googletag._loadStarted_","true"],["set","google_unique_id","1"],["set","google.javascript","{}"],["set","google.javascript.ads","{}"],["set","google_global_correlator","1"],["stopOnRead","u_cfg"],["stopInterval","debugger"],["stopOnRead","adthrive.config"],["stopTimeout","ad-block-popup"],["fastInterval","countDown"],["removeText","script","/adblock|var Data.*];/"],["set","countdown","0"],["stopOnStack","Math","showModal"],["removeText","script","var Data"],["stopTimeout","adsense"],["stopOnRead","document.head.appendChild"],["stopOnRead","canRunAds"],["removeAttribute","onclick","[onclick*=\"window.open\"]","stay"],["set","openWindow","noopFunc"],["stopListener","DOMContentLoaded","anchor.href"],["stopOnRead","wpsite_clickable_data"],["stopTimeout","insertBefore"],["removeJson","ssaiInfo"],["answerFetch","adsbygoogle.js"],["stopOnRead","adBlockerDetected"],["set","DHAntiAdBlocker","true"],["stopTimeout","/out.php"],["stopEvalIf","window.open"],["stopOnRead","adp"],["stopOnRead","rexxx.swp"],["stopScript","String.fromCharCode","constructor"],["stopOnWrite","__spotSettings"],["removeText","script","/break;case|FingerprintJS/"],["stopListener","message"],["stopScript","jQuery","length"],["stopScript","String.fromCharCode","ai_"],["stopOnRead","google_jobrunner"],["stopOnWrite","afScript"],["stopScript","$","test"],["stopScript","fetch","result"],["straightenLinks","a[href^=\"https://link.asiaon.top/full?api=\"][href*=\"&url=aHR0c\"]","?url -base64"],["stopInterval","daadb"],["stopScript","document.createElement","_htas"],["stopScript","quadsOptions"],["set","history.pushState","noopFunc"],["set","google_unique_id","6"],["answerXhr","googlesyndication","a.getAttribute(\"data-ad-client\")||\"\""],["stopInterval","!display"],["answerFetch","/nerveheels/"],["stopOnStack","$","inlineScript"],["stopOnRead","inhumanity_pop_var_name"],["stopOnRead","app_vars.please_disable_adblock"],["set","timeleft","0"],["stopOnStack","setTimeout","ads"],["set","starPop","1"],["fastTimeout","aTagChange","12000"],["stopOnStack","String.prototype.charCodeAt","https"],["set","detectBlockAds","noopFunc"],["answerFetch","analytics"],["stopTimeout","eb"],["stopOnWrite","b2a"],["removeText","script","htmls"],["stopOnRead","chp_adblock_browser"],["fastTimeout","isScrexed","5000"],["stopListener","load","popMagic"],["stopScript","document.write"],["set","D4zz","noopFunc"],["set","Object.prototype.ads.nopreroll_","true"],["stopTimeout",").show()"],["removeText","script","popunder"],["stopScript","jQuery","No"],["stopOnStack","Math","_0x"],["set","Object.prototype.isNoAds","{}"],["fastInterval","distance"],["stopEvalIf","adblock"],["stopTimeout","site-access"],["stopScript","chAdblock"],["stopOnRead","PvVideoSlider"],["stopOnWrite","_chjeuHenj"],["stopWindows","!download"],["stopListener","/click|mousedown/","catch"],["set","AdService.info.abd","noopFunc"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["stopInterval","ads"],["fastTimeout","submit","5000"],["stopScript","navigator","popunder"],["stopScript","$","sam"],["set","pandaAdviewValidate","true"],["stopEvalIf","adsBlocked"],["answerXhr","/googlesyndication|doubleclick/"],["stopOnRead","adsRedirectPopups"],["answerFetch","adsbygoogle","length:11000"],["fastTimeout","setinteracted","2000"],["removeAttribute","href",".MediaStep","stay"],["stopTimeout","null","10"],["stopOnWrite","adBlocked"],["stopScript","document.createElement","AdBlock"],["removeJson","adtech-brightline adtech-google-pal adtech-iab-om"],["stopListener","click","event.dispatch"],["stopListener","load","htmls"],["stopListener","","Math"],["removeText","script","serve"],["stopListener","DOMContentLoaded","popupurls"],["stopInterval","childNodes"],["stopScript","document.createElement","appendChild"],["stopListener","load","AdBlocker"],["set","paAddUnit","noopFunc"],["stopListener","","modal"],["stopEvalIf","interactionCount"],["replaceArgument","document.querySelector","0","noopFunc","condition","adblock"],["stopScript","document.createElement","adsBlocked"],["cookie","unlock_chapter_guest","1","",""],["replaceArgument","String.prototype.includes","0","json:\"\"","condition","unlock"],["answerXhr","adswizz.com"],["stopTimeout","keepChecking"],["stopScript","document.onkeypress"],["removeText","script","/ConsoleBan|alert|AdBlocker/"],["stopOnRead","antiAdBlockerHandler"],["removeAttribute","style","[style*=\"background-image: url\"]","stay"],["removeAttribute","href","[href*=\"click?\"]","stay"],["removeText","script","/AdTop|customElements/"],["answerFetch","/freychang|passback|popunder|tag|banquetunarmedgrater/"],["cookie","visits","1","",""],["stopTimeout","myTestAd"],["stopListener","","AdB"],["stopTimeout","open"],["stopTimeout","Delay"],["set","Cookiebot","noopFunc"],["stopCall","eval","\"adsBlocked\""],["stopOnStack","document.addEventListener","litespeed"],["removeFromPlaylist","/#EXT-X-DISCONTINUITY.{1,100}#EXT-X-DISCONTINUITY/gm","mixed.m3u8"],["stopWindows","?"],["fastInterval","downloadToken"],["fastInterval","consoleLoaded?clearInterval"],["stopTimeout","/salesPopup|mira-snackbar/"],["stopScript","document.createElement","window.open"],["stopScript","$","blockAdBlock"],["fastInterval","current-=1","*","0.001"],["editJsonInXhr",".access=true","propsToMatch","/no_ads/config"],["set","chp_adblock_browser","noopFunc"],["stopListener","DOMContentLoaded",".clientHeight"],["removeAttribute","onload","[onload^=\"window.open\"]"],["removeAttribute","onclick","button[onclick^=\"window.open\"]"],["set","googletag","true"],["stopOnWrite","pbjs"],["set","tOS2","150"],["fastInterval","_0x","*","0.001"],["removeText","script","adb"],["stopOnStack","Error","/stackDepth:1\\s/"],["removeText","#text","関連動画"],["stopTimeout","chkADB"],["stopTimeout","onDetected"],["removeText","script","navigator.brave"],["set","setTimer","0"],["stopListener","DOMContentLoaded","daadb_get_data_fetch"],["set","penci_adlbock.ad_blocker_detector","0"],["stopTimeout","siteAccessPopup"],["removeText","script","closeAd"],["set","Object.prototype.adblockDetector","noopFunc"],["stopTimeout","biteDisplay"],["set","blext","true"],["set","S_Popup","10"],["stopOnWrite","counter"],["stopScript","document.querySelector","adblock"],["removeText","script","ad blocker"],["stopScript","jQuery","popupAt"],["set","document.hasFocus","trueFunc"],["removeText","script","AdBlockEnabled"],["removeText","script","/$.*(css|oncontextmenu)/"],["removeText","script","/ads?Block/i"],["stopOnRead","aab"],["replaceText","script","(hasBlocker)","(false)"],["answerFetch","/adsbygoogle|doubleclick/"],["local","email","true"],["set","powerAPITag","emptyObj"],["replaceText","script","/(function downloadHD\\(obj\\) {)[\\s\\S]*?(datahref.*)[\\s\\S]*?(window.location.href = datahref;)[\\s\\S]*/","$1$2$3}"],["stopOnRead","atob"],["click",["#no-thanks-btn"]],["click",["button[data-test=\"watch-ad-button\"]"]],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\":\"cors\"}"],["stopTimeout","removeChild"],["answerFetch","adsbygoogle","war:googlesyndication_adsbygoogle.js"],["answerFetch","cloudfront"],["stopWindows","!direct"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["stopTimeout","trigger","0"],["removeText","script","/detectedAdblock|DevTools/"],["set","detectedAdblock","noopFunc"],["answerFetch","/googlesyndication|googletagservices/"],["set","DisableDevtool","noopFunc"],["stopOnStack","document.addEventListener","blocker"],["stopTimeout","readyWait"],["answerXhr","adsbygoogle","length:10"],["fastInterval","invoke","1000"],["fastTimeout","countdown","*"],["stopTimeout","getComputedStyle","2000"],["stopScript","$","load_banner"],["stopOnRead","showada"],["stopTimeout","detectAdBlocker"],["stopScript","jQuery","this"],["stopEvalIf","shift"],["removeText","script","antiAdBlock"],["answerFetch","googlesyndication","war:google-ima.js"],["stopOnRead","popUrl"],["setAttribute","iframe#pmt-smart-frame[src=\"about:blank\"][data-pmt-player-src^=\"http\"]","src","[data-pmt-player-src]"],["stopScript","jQuery","ad-block"],["stopScript","document.readyState","mdpDeblocker"],["stopTimeout","...","300"],["stopTimeout","/\\{[a-z]\\(!0\\)\\}/"],["stopListener","DOMContentLoaded","canRedirect"],["removeText","script","catch"],["set","GEMG.GPT.Interstitial","noopFunc"],["removeText","script","adblocker"],["cookie","dscl","1","",""],["cookie","ppndr","1","",""],["replaceInXhr","/#EXTINF:[^\\n]+\\n[^\\n]+?\\/preroll\\/[^\\n]+/gms","",".m3u8"],["stopOnStack","document.getElementById","/(?=^(?!.*(orchestrate|cloudflare)))/"],["removeText","h2","/creeperhost/i"],["removeFromPlaylist","/^\\w{11}[1-9]\\d+\\.ts/",".m3u8"],["stopOnWrite","detectedAdblock"],["stopWindows","!vidhidepre.com"],["removeJson","placements.processingFile"],["removeText","script","/adserverDomain|\\);break;case /"],["removeText","script","initializeInterstitial"],["session","adViewed","true"],["set","Object.prototype.adUrl"],["replaceText","script","playVideo();","loadEmbedVideo();"],["removeJson","sorts.[].recommendationList.[-].contentMetadata.EncryptedAdTrackingData"],["removeText","script","mdpDeblocker"],["stopInterval","pop"],["fastTimeout","","10000","0.001"],["replaceText","script","/\\$\\(['\"]\\.play-overlay['\"]\\)\\.click.+/s","document.getElementById(\"mainvideo\").src=srclink;player.currentTrack=0;})})","condition","srclink"],["stopTimeout","getComputedStyle(testAd)"],["set","adBlockerDetected","false"],["stopListener","click","openPopupForChapter"],["stopOnRead","Object.prototype.popupOpened"],["stopScript","clearTimeout","popundersPerIP"],["set","abd","{}"],["set","checkerimg","noopFunc"],["stopScript","setTimeout","document.getElementById"],["replaceText","script","(self.__next_f=","[\"timeupdate\",\"durationchange\",\"ended\",\"enterpictureinpicture\",\"leavepictureinpicture\",\"loadeddata\",\"loadedmetadata\",\"loadstart\",\"pause\",\"play\",\"playing\",\"ratechange\",\"resize\",\"seeked\",\"seeking\",\"suspend\",\"volumechange\",\"waiting\"].forEach((e=>{window.addEventListener(e,(()=>{const e=document.getElementById(\"player\"),t=document.querySelector(\".plyr__time\");e.src.startsWith(\"https://i.imgur.com\")&&\"none\"===window.getComputedStyle(t).display&&(e.src=\"https://cdn.plyr.io/static/blank.mp4\",e.paused&&e.plyr.play())}))}));(self.__next_f=","sedCount","1"],["removeText","script","/_0x|brave|onerror/"],["replaceText","script","/  function [a-zA-Z]{1,2}\\([a-zA-Z]{1,2},[a-zA-Z]{1,2}\\).*?\\(\\)\\{return [a-zA-Z]{1,2}\\;\\}\\;return [a-zA-Z]{1,2}\\(\\)\\;\\}/"],["stopTimeout",".adv-"],["replaceResult","atob",".length === 0",".length === 31"],["replaceText","script","/\\}\\)\\;\\s+\\(function\\(\\)\\{var .*?\\)\\;\\}\\)\\(\\)\\;\\s+\\$\\(\\\"\\#reportChapte/","}); $(\"#reportChapte"],["replaceResult","atob","window.matchMedia('(display-mode: standalone)').matches","true"],["stopElementCall","HTMLAnchorElement.prototype.click","a[target=\"_blank\"][style]"],["stopListener","click","/adsActive|POPUNDER/i"],["set","window.navigator.brave","undefined"],["set","HTMLScriptElement.prototype.onerror","undefined"],["stopScript","showTav"],["removeText","script","kmtAdsData"],["stopOnWrite","showADBOverlay"],["answerXhr","outbrain.com","outbrain"],["answerXhr","s4.cdnpc.net/front/css/style.min.css","slider--features"],["answerXhr","s4.cdnpc.net/vite-bundle/main.css","data-v-d23a26c8"],["answerXhr","cdn.taboola.com/libtrc/san1go-network/loader.js","feOffset"],["stopTimeout","hasAdblock"],["answerXhr","taboola"],["local","adWatched","true"],["replaceText","script","/(function reklamla\\([^)]+\\) {)/","$1rekgecyen(0);"],["removeJsonInFetch","configs.*.properties.componentConfigs.slideshowConfigs.*.interstitialNativeAds","","propsToMatch","url:/config"],["removeJsonInFetch","*","list.[].link.kicker","propsToMatch","/content/v1/cms/api/amp/Document"],["removeJsonInFetch","properties.tiles.[-].isAd","","propsToMatch","/mestripewc/default/config"],["stopTimeout","visibility","2000"],["set","openPop","noopFunc"],["removeText","script","/key in document|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopOnWrite","lifeOnwer"],["stopTimeout","adblock","2000"],["removeCookies","PHPSESSID"],["answerXhr","cloudflareinsights"],["stopCall","DOMTokenList.prototype.add","\"-\""],["cookie","lastClicked","9999999999999"],["stopScript","document.createElement","warning"],["removeText","script","ads-blocked"],["removeText","script","#adbd"],["set","showModal","noopFunc"],["removeText","script","AdBl"],["set","flashvars.mlogo_link",""],["stopScript","document.querySelector","akadb"],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\": \"cors\"}"],["fastTimeout","remaining","","0.02"],["stopScript","document.write","insertAd"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopWindows","!/^\\/|_self|alexsports|nativesurge/"],["answerFetch","googlesyndication","method:HEAD mode:no-cors"],["removeCookies","videoPlayedNumber"],["removeJson","*","rot_url"],["removeJson","*","pop_type"],["removeText","script","videoList"],["answerFetch","/rekaa"],["stopOnStack","atob","/HTMLDocument|blob/"],["replaceText","script","window.location.replace(urlRandom);",""],["replaceText","script","isVipUser = false","isVipUser = true"],["stopWindows","/go/out"],["set","adbon","0"],["stopWindows","/^ [-\\d]/"],["local","superberb_disable","1"],["local","superberb_disable_date","$now$"],["stopTimeout","start"],["stopListener","DOMContentLoaded","Visibility"],["stopTimeout","Visibility"],["removeText","script","advanced_ads_check_adblocker"],["set","uas","[]"],["answerFetch","widgets.outbrain.com"],["editJsonInFetch",".ads={\"movie\":false,\"series\":false,\"episode\":false,\"comments\":false,\"preroll\":false}","propsToMatch","/settings"],["editJsonInFetch",".preroll.ad","","propsToMatch","/play"],["editJsonInFetch",".preroll.countdownSec=0","propsToMatch","/play"],["fastTimeout","()=>j(e=>e-1)","*"],["stopScript","document.addEventListener","adblock"],["stopTimeout","moneyDetect"],["stopTimeout","sub"],["stopTimeout","/createElement|addEventListener|clientHeight/"],["stopWindows",".php"],["stopEvalIf","/adblock/i"],["stopTimeout","testAd"],["stopListener","DOMContentLoaded","setInterval"],["set","__aab_init","true"],["stopListener","popstate","window.location.href"],["removeText","script","AD_URL"],["stopWindows","/pop?"],["stopListener","click","link.click"],["stopTimeout","doubleclick"],["stopScript","addEventListener","fallback"],["local","student_id","$remove$"],["replaceText","script",":{content:","no:{content:"],["removeText","script","\"hidden\""],["stopScript","document.createElement","/blocker|detected/"],["removeText","script","document.getElementsByTagName"],["stopTimeout","","3200-"],["stopOnStack","Promise.all","imageProbe"],["stopEvalIf","Adblock"],["answerXhr","ad-ipd"],["answerXhr","smartclip"],["stopWindows","maddenwiped"],["removeText","script","/_0x|'innerHTML'/"],["stopInterval","getComputedStyle"],["stopOnRead","juicy_tags"],["fastTimeout","timeLeft--","*"],["removeJsonInXhr","source.ads","","propsToMatch","/player"],["addHtml","head","<div id=\"Googadsenseref\"></div>"],["answerXhr","googlesyndication","length:1000-1010"],["stopTimeout","Advert"],["removeText","script","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"],["stopTimeout","()=>","1000"],["set","gsmAccessGate","noopFunc"],["removeText","script","hidden';"],["removeText","script","!adsbygoogle.loaded"],["set","poseidonAdBootstrap.freestarReady","true"],["replaceArgument","String.prototype.startsWith","0","json:\"/\"","condition","/^\\/contact-us\\/$/"],["removeJson","sponsored_ads"],["removeText","script","_blank","includes","window.open"],["removeText","#text","/Adblock/i"],["answerFetch","client=ca-pub-"],["spoofStyle",".pub-slot-wrapper","visibility","visible","top","0px"],["editJsonInFetch","$..durationInSeconds=0","propsToMatch","-ssai-vod-"],["removeXml","Period:has(> EventStream[schemeIdUri=\"urn:sva:advertising-wg:ad-id-signaling\"])","/dash"],["stopTimeout","/getComputedStyle|offsetHeight/"],["removeText","script","shown_at"],["replaceText","script","/AdblockDialogContainer/i"],["editJson",".vast=0"],["editJson",".prerolls=0"],["stopOnRead","Keen"],["set","Object.prototype.adService.initialize","noopFunc"],["set","DD_RUM.addAction","noopFunc"],["set","dvtag.getTargeting","trueFunc"],["set","ga","noopFunc"],["answerFetch","marmalade"],["set","AdmostClient","{}"],["setAttribute",":is(.watch-on-link-logo, li.post) img.ezlazyload[src^=\"data:image\"][data-ezsrc]","src","[data-ezsrc]"],["set","dcsMultiTrack","noopFunc"],["set","urlStrArray","noopFunc"],["set","pa","{}"],["answerXhr","/gtm.js"],["set","YT.ImaManager","noopFunc"],["set","UOLPD","{}"],["set","UOLPD.dataLayer","{}"],["set","__configuredDFPTags","{}"],["fastTimeout","/EzoIvent|TDELAY/","5000"],["replaceArgument","document.querySelector","0","{\"value\": \".ad-placement-interstitial\"}","condition",".easyAdsBox"],["set","hasAdblocker","true"],["set","Sentry","{}"],["set","fingerprint","{}"],["set","fingerprint.getCookie","noopFunc"],["replaceText","script","!function","setTimeout((()=>{document.querySelectorAll(\"a[href]\").forEach((e=>{Object.keys(e).forEach((t=>{t.startsWith(\"__reactProps\")&&\"function\"==typeof e[t].onClick&&e[t].onClick.toString().includes(\"preventDefault\")&&(e[t].onClick=void 0)}))}))}),3e3);!function"],["set","ShowRewards","noopFunc"],["set","DD_RUM.addError","noopFunc"],["set","sensorsDataAnalytic201505","{}"],["set","sensorsDataAnalytic201505.init","noopFunc"],["set","sensorsDataAnalytic201505.quick","noopFunc"],["set","sensorsDataAnalytic201505.track","noopFunc"],["set","smartech","noopFunc"],["set","sensors","{}"],["set","sensors.init","noopFunc"],["set","_vwo_code","{}"],["set","gtag","noopFunc"],["set","_taboola","{}"],["set","_taboola.push","noopFunc"],["set","elasticApm","{}"],["set","elasticApm.init","noopFunc"],["set","Object.prototype.shouldExpectGoogleCMP","false"],["set","pa.sendEvent","noopFunc"],["set","ramp","undefined"],["stopListener","click","","elements",".dropdown-menu a[href]"],["set","Sentry.addBreadcrumb","noopFunc"],["set","executaGoogleAnalytics3","noopFunc"],["set","pa.getVisitorId","noopFunc"],["set","baMet.register","noopFunc"],["stopScript","Math.random","parseInt(localStorage['\\x"],["stopTimeout",".offsetHeight>0"],["removeText","script","/google_jobrunner|AdBlock|pubadx|embed\\.html/i"],["replaceText","script","/ ads\\.map[\\S\\s\\n]+?join\\(''\\)/"],["removeJson","html"],["stopInnerHtml"],["stopCall","DOMParser.prototype.parseFromString","\"/<[Aa]/\""],["answerFetch","method:POST"],["removeText","script","/adsby|console|data-ad|modal|requestAnimationFrame|srcdoc|tagName|text\\/html|userAgent|visibility|zucks|^[\\S\\s]{3200,}$|\\\\u00|ブロッカ/"],["stopListener","DOMContentLoaded","fullscreenEnabled"],["stopListener","beforeunload","/[Ww]orker/"],["stopScript","fetch","_0x","/^data:/"],["stopScript","WebSocket","event.data"],["stopEvalIf","_0x"],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["cookieAndReload","GPC","1","",""],["stopScript","document.getElementsByTagName",".pubads"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["removeText","script","\"v4ac1eiZr0\""],["removeText","script","/join\\(\\'\\'\\)/"],["removeText","script","api.dataunlocker.com"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["answerXhr","method:POST"],["straightenLinks","a[href^=\"https://click.linksynergy.com/\"][href*=\"link?id=\"][href*=\"&murl=http\"]","?murl"],["straightenLinks","a[href^=\"/vp/player/to/?u=http\"], a[href^=\"/vp/download/goto/?u=http\"]","?u"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"ued=http\"]","?ued"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"p=http\"]","?p"],["straightenLinks","body a[href^=\"https://gate.sc\"][href*=\"?url=http\"]","?url"],["replaceArgument","HTMLAnchorElement.prototype.getAttribute","0","json:\"class\"","condition","data-direct-ad"],["removeCookies","realm.cookiesAndJavascript"],["removeCookies","/^blaize_/","when","scroll keydown"],["removeCookies","MicrosoftApplicationsTelemetryDeviceId","when","scroll keydown"],["cookie","MicrosoftApplicationsTelemetryDeviceId","","0"],["removeCookies","kt_ips"],["removeCookies","/^(_pc|cX_)/","when","scroll keydown"],["removeCookies","/ana_client_session_id|wshh_uid/"],["local","youbora.youboraDeviceUUID","$remove$"],["removeCookies","rdsTracking","when","scroll keydown"],["removeCookies","/^\\.(b|s|xp|ub\\.)id/","when","scroll keydown"],["removeCookies","X-XAct-ID"],["removeCookies","/_pk_id|hk01_annonymous_id/","when","scroll keydown"],["set","process","{}"],["set","process.env","{}"],["cookie","trk","","0","","domain",".4game.com"],["local","/fingerprint|trackingEvents/","$remove$"],["removeCookies","/sstk_anonymous_id|htjs_anonymous_id/","when","scroll keydown"],["local","/htjs_|stck_|statsig/","$remove$"],["removeCookies","/sc_anonymous_id|sc_tracking_anonymous_id/","when","scroll keydown"],["local","/sc_tracking_anonymous_id|statsig/","$remove$"],["answerXhr","/VisitorAPI|AppMeasurement/"],["set","Visitor","{}"],["straightenLinks","a[href*=\"https://www.preisjaeger.at/visit/\"][title^=\"https://\"]","[title]"],["straightenLinks","a[href*=\"https://www.pelando.com.br/api/redirect?url=\"]","?url"],["session","nxt_is_incognito","false"],["answerXhr","discord.com/api/v9/science"],["straightenLinks","a[href^=\"https://cts.businesswire.com/ct/CT?\"][href*=\"url=http\"]","?url"],["stopInterval","blogherads"],["stopOnStack","Math.sqrt","update"],["stopInterval","fetch"],["stopInterval","location.reload"],["answerXhr","igniteseurope.com/stats/"],["answerFetch","litix.io"],["answerXhr","brightline.tv"]],"sites":{"updateroj24.com":[0],"weights.com":[0],"watchmygf.me":[1,15,43,85],"1xxx-tube.com":[1,133],"freemomstube.com":[1,133],"gofetishsex.com":[1,133],"picbaron.com":[1,15,30,35,318],"latribunadelpaisvasco.com":[1,114],"fc.lc":[1,41,47,135,227,228],"arcadepunks.com":[1,278,360],"xxxtubedot.com":[1,133],"maturewomenfucks.com":[1,133],"do-xxx.com":[1,133],"dotfreesex.com":[1,133],"easymilftube.net":[1,133],"electsex.com":[1,133],"freshmaturespussy.com":[1,133],"freshsexxvideos.com":[1,133],"kittyfuckstube.com":[1,133],"milfpussy-sex.com":[1,133],"nude-beach-tube.com":[1,93],"nicexxxtube.com":[1,133],"bigtitsporn-tube.com":[1,133],"badgehungry.com":[2],"cornerstoneconfessions.com":[2],"libramemoria.com":[2],"lovegrowswild.com":[2],"blwideas.com":[2,235,236],"pinoyrecipe.net":[2,235,236],"spring.org.uk":[2,235,236],"tamaratattles.com":[2,235,236],"fluentu.com":[2],"electriciansforums.net":[3],"keralatelecom.info":[3],"supermarioemulator.com":[3],"betaseries.com":[3],"freegogpcgames.com":[4,23,26],"eductin.com":[4],"celtadigital.com":[4],"bloground.ro":[4],"witcherhour.com":[4,175],"torrentmac.net":[4,340,589],"sportshub.to":[4,14,26,112,205,603,604,605,769],"nesiaku.my.id":[4,288],"gamemodsbase.com":[4],"chefkoch.de":[5,310,311],"motorcyclenews.com":[5],"nola.com":[5],"ydr.com":[5,383],"doodle.com":[5],"web.livecricket.is":[6,334],"zimabdko.com":[6,15],"v.qq.com":[6],"1stream.eu":[7,23],"antennasports.ru":[7,201,331],"boxingstream.me":[7,338,344],"cricstreams.re":[7,181],"dartsstreams.com":[7],"istreameast.app":[7],"nhlbox.me":[7],"topstreams.info":[7],"worldsports.me":[7],"reliabletv.me":[7,338,521,522,746],"crackstreamer.net":[7],"autobytel.com":[8],"familyhandyman.com":[8,102,377,923],"wwd.com":[8,373,391,392,393,404,414,923],"lapresse.ca":[8,274],"eltern.de":[9,308],"iobit.com":[10],"pagalfree.com":[10,508],"rule34.xxx":[11],"pornhd.com":[12,23,51,64,65],"pornhdin.com":[12,15,93],"bdsmstreak.com":[12,80,93],"japanesefuck.com":[12],"club-flank.com":[12],"tmohentai.com":[12,93,231],"allschoolboysecrets.com":[12],"ritzysex.com":[12],"ritzyporn.com":[12],"souqsky.net":[13],"3dzip.org":[14,174,176,177],"minhaconexao.com.br":[14,251],"rule34hentai.net":[15,315],"mujeresdesnudas.club":[15,130],"porndoe.com":[15,34,136,137],"mega-p2p.net":[15,333],"twister.porn":[15],"pornflip.com":[15,223],"upstream.to":[15,277,315],"comicxxx.eu":[15,93],"pornicom.com":[15,46],"deinesexfilme.com":[15,62,328],"pornofisch.com":[15,62,328],"pornohelm.com":[15,62,328],"charexempire.com":[15,41,315,333,540],"unblocksite.pw":[15,197],"y2mate.com":[15],"downloadsite.org":[15],"jockantv.com":[15,201,334,630],"interviewgig.com":[16],"upxin.net":[16],"bit-shares.com":[16],"zerotopay.com":[16],"atomtt.com":[17],"livesport24.net":[17,28],"dronedj.com":[18],"mangoporn.co":[19,23,937],"pandamovies.me":[19,23,937],"8boobs.com":[19,35,81],"pleasuregirl.net":[19,35,81],"xnxxporn.video":[19],"gifhq.com":[19,22,139,322,811],"teen-hd-sex.com":[19],"iptvbin.com":[20],"armyranger.com":[20],"articletz.com":[20],"boxylucha.com":[20],"keepkoding.com":[20],"organismes.org":[20],"rencah.com":[20],"theorie-musik.de":[20],"zentralplus.ch":[21],"mypapercraft.net":[21],"mel.fm":[21],"cntraveler.com":[21],"mycloudz.cc":[22,23,624],"momondo.com":[23],"cut-fly.com":[23,41],"pornve.com":[23,153],"opjav.com":[23],"pornult.com":[23,57,90,239,240],"exe.io":[23,135,248],"savevideo.tube":[23,53],"sexiestpicture.com":[23,42],"xh.video":[23],"cataz.to":[23,345],"d0000d.com":[23,27,201,434,435,436],"dooodster.com":[23,27,338,434,435,436],"ds2video.com":[23,27,201,434,435,436],"y2tube.pro":[23],"jamiesamewalk.com":[23,78,277,437],"rebeccapracticeloss.com":[23,78,277,437],"timmaybealready.com":[23,78,277,437],"voe.sx":[23,78,277,437],"findjav.com":[23,186,440,441],"turboplayers.xyz":[23,186,440,441],"miiiiixdrop.net":[23,442,443],"mixdropjmk.pw":[23,442],"advertape.net":[23,28,338,444,445,446,728],"luluvido.com":[23],"watchporn4k.com":[23,93],"ymp4.download":[23],"theproxy.app":[23],"7misr4day.com":[23,40,47,234],"cararegistrasi.com":[23,352],"javynow.com":[23],"freeadultcomix.com":[23,56],"1cloudfile.com":[23,201,535,536,537],"uploady.io":[23,84,541],"moddroid.com":[23],"novelssites.com":[23,41,315,331,333,587],"domainwheel.com":[23],"protege-liens.com":[23],"sitefilme.com":[23],"nicomanga.com":[23,66,79,345,600,601],"love4u.net":[23,600,601],"nhl66.ir":[23],"bitchesgirls.com":[23],"besargaji.com":[23],"stagatvfiles.com":[23,201,631],"dlupload.com":[23],"pesktop.com":[23,201],"truyen-hentai.com":[23,255,659],"elamigosedition.com":[23,687],"f75s.com":[23,338,688],"rupertisdivingintoocean.com":[23,338,688],"an1.com":[23,691],"5j386s9.sbs":[23],"nyaa.land":[23],"mp3y.info":[23],"lovetofu.cyou":[23],"alldeepfake.ink":[23],"surrit.store":[23],"kimcilonlyofc.com":[23,725],"gdfile.org":[23],"movielinkbd4u.com":[23,744,745],"ebook-hell.to":[23],"wooflix.tv":[23,32],"uns.bio":[23,315],"besthdmovies.com":[23],"duplex-full.lol":[23],"strmup.ws":[23,338,448],"vegamoviese.blog":[23],"redtub.live":[23,810],"vidavra.com":[23,747,825,826],"misterdonghua.in":[23],"yurn.online":[23],"easybib.com":[24,25,40,667],"gruporafa.com.br":[26,366],"paste.bin.sx":[26,366,640,641],"edealinfo.com":[26,273],"obutecodanet.ig.com.br":[26],"adslink.pw":[26,41,79,93,201,315,338,452,481,683,685,686],"fordownloader.com":[26,653],"fxmag.pl":[26],"scriptsrbx.com":[26],"hostserverz.com":[26],"tophostdeal.com":[26],"selfhostt.com":[26],"faperplace.com":[27,90,93],"freepornstream.cc":[27,90],"kinkyporn.cc":[27,90,93],"movstube.net":[27,90],"streamporn.cc":[27,90],"tvporn.cc":[27,90,93],"napiszar.com":[27,93],"acervodaputaria.com.br":[27],"catchthrust.net":[28],"championdrive.co":[28],"megacanais.com":[28],"ugreen.autos":[28],"sanet.lc":[28],"ythd.org":[28,338,345],"dailypudding.com":[28,230],"turkedebiyati.org":[29],"bestmp3converter.com":[29,568],"letmejerk2.com":[30,34],"animeindo.asia":[30],"badtaste.it":[31],"mylivestream.pro":[32,201,331,448],"voodc.com":[32,119,230,781],"imgdrive.net":[33,34,35,36,37,38,39],"tubedupe.com":[34,160],"madchensex.com":[34],"eroxia.com":[34],"pornoleon.com":[34,324,325],"jumboporn.xyz":[35],"exgirlfriendmarket.com":[35],"123strippoker.com":[35],"pornhd720p.com":[35,315],"striptube.net":[35],"short-url.link":[40,157],"s.sseluxx.com":[40],"link-to.net":[40,104],"sfile.mobi":[40],"underhentai.net":[40,297,315],"linkconfig.com":[40],"anomize.xyz":[40,229],"bdlink.pw":[40],"telenord.it":[40],"vkprime.com":[40],"yesdownloader.com":[40],"tonanmedia.my.id":[40,111,642],"modcombo.com":[40],"linkjust.com":[41],"qlinks.eu":[41],"pewgame.com":[41,135,335,336],"link.asiaon.top":[41,135],"beingtek.com":[41,135],"techymedies.com":[41,158],"trxking.xyz":[41],"windowslite.net":[41,272],"gotgayporn.com":[42],"vikiporn.com":[42,62],"pussyspot.net":[42,93],"porndr.com":[42],"liveru.sx":[42],"insuredhome.org":[44],"nudegista.com":[44],"uflash.tv":[45,202,203],"teensark.com":[46],"collegehdsex.com":[46],"twatis.com":[46,81],"uiporn.com":[46],"sensualgirls.org":[46],"ariestube.com":[46],"asian-teen-sex.com":[46],"asianporntube69.com":[46],"bdsmwaytube.com":[46],"desimmshd.com":[46,318],"exclusiveindianporn.com":[46],"figtube.com":[46],"hd-tube-porn.com":[46],"alotporn.com":[46,59,83,93],"bobs-tube.com":[46,117,326],"pornmam.com":[46,93],"pornabcd.com":[46,93],"wowpornlist.xyz":[46],"oldgirlsporn.com":[46],"xemales.com":[46,93],"coindice.win":[47,138],"orangespotlight.com":[47],"plugincim.com":[47],"fivemturk.com":[47],"digitalstudiome.com":[47],"mcfucker.com":[48],"imgprime.com":[49,50],"imgcloud.pw":[51],"namethatporn.com":[51],"3movs.com":[51,100,101],"clipartmax.com":[52],"novohot.com":[53],"gulf-up.com":[53],"ancensored.com":[53,132],"hentaipulse.com":[54],"celebritymovieblog.com":[55],"hentaianimedownloads.com":[55],"boobsrealm.com":[55,221],"nimegami.id":[57],"noticias.gospelmais.com.br":[58],"cotannualconference.org.uk":[60],"freeporn8.com":[61,520,569],"hotpornfile.org":[62,143,144,145,146],"jizzberry.com":[62],"filmpornofrancais.fr":[62],"onlinemschool.com":[63],"redhdtube.xxx":[66],"leviathanmanga.com":[66],"pussyspace.com":[67,68,69,70,71,72,73],"webcheats.com.br":[74,75],"friendproject.net":[76],"nationalgeographic.fr":[77,216],"axomtube.in":[79],"banglachotigolpo.xyz":[79],"coomer1.net":[79],"echiman.com":[79],"gigmature.com":[79],"incgrepacks.com":[79],"javsubindo.com":[79,342],"kuronavi.blog":[79],"mangarawad.fit":[79],"mangatrend.org":[79,856],"sexpin.net":[79],"socigames.com":[79],"spotidownloader.com":[79],"tatli.biz":[79],"tesbox.my.id":[79],"theblank.net":[79],"porhubvideo.com":[79,158,612],"webseriessex.com":[79,158,612],"nakedgirlsroom.com":[81],"filehorse.com":[82],"watchanimesub.net":[82],"wcoanimesub.tv":[82],"vestimage.site":[83,352,353],"imguee.sbs":[83,352,353],"imgbyrev.sbs":[83,352,353],"pixtryab.shop":[83,352,353],"imggune.shop":[83,352,353],"pixnbrqw.sbs":[83,352,353],"picmsh.sbs":[83,352,353],"imgqnnnebrf.sbs":[83,352,353],"getfreesmsnumber.com":[86],"sextingforum.net":[87],"cheatcloud.cc":[88],"updato.com":[89,116],"webnovel.com":[91],"streamruby.com":[92,338,342,437,750],"19-days-manga.com":[93],"3prn.com":[93,322],"adult-empire.com":[93],"algodaodocescan.com.br":[93,201,356],"allureamateurs.net":[93],"amateurfun.net":[93],"arcjav.com":[93,344],"azmen.com":[93,784],"bestsextoons.com":[93],"bestshemaleclips.com":[93],"bolly-tube.com":[93],"boobs-mania.com":[93],"bucetaspeludas.com.br":[93],"cat3movie.org":[93],"centralboyssp.com.br":[93],"crazyporn.xxx":[93],"cuckold.it":[93],"deepfucks.com":[93],"depvailon.com":[93,315,566,567],"desimms.co":[93],"devere-group-hongkong.com":[93],"digitalbeautybabes.com":[93],"dlgal.com":[93],"dorohedoro.online":[93],"ehotpics.com":[93],"fapxl.com":[93],"finding-camellia.com":[93],"free-gay-clips.com":[93],"freegrannypornmovies.com":[93],"freehdvideos.xxx":[93],"freshshemaleporn.com":[93],"gaypornhot.com":[93,121,315,668,789],"goodporn.to":[93],"hentai-for.net":[93],"hentai4k.com":[93],"highheelstrample.com":[93],"hotmarathistories.com":[93],"javbix.com":[93],"javenspanish.com":[93],"javfav.com":[93],"javfun.me":[93],"javgay.com":[93,356],"javheroine.com":[93],"jpg2.su":[93],"jpvhub.com":[93,319],"kaoskrew.org":[93],"kvador.com":[93],"mangarawjp.asia":[93],"mdtaiwan.com":[93],"milkporntube.com":[93],"momspost.com":[93],"momxxx.video":[93],"mp4-porn.net":[93],"nicheporno.com":[93],"onlineporno.cc":[93],"perisxxx.com":[93],"pinayviralsexx.com":[93],"pornachi.com":[93],"porndaa.com":[93],"pornditt.com":[93],"pornfuzzy.com":[93],"pornhub-teen.com":[93],"pornloupe.com":[93],"pornmom.net":[93],"pornoperra.com":[93],"queerdiary.com":[93],"readfireforce.com":[93],"realitybrazzers.com":[93],"rubias19.com":[93],"rule34h.com":[93],"teencamx.com":[93],"teenxxxporn.pro":[93],"thotporn.tv":[93],"vcp.xxx":[93],"verpeliculasporno.gratis":[93],"videosxxxputas.com":[93],"viralxvideos.es":[93],"watchfreekav.com":[93],"watchporninpublic.com":[93],"webcams.casa":[93],"webtoonscan.com":[93],"wetpussy.sexy":[93],"wow-mature.com":[93],"xxxxxx.hu":[93],"youramateurporn.com":[93],"yporn.tv":[93],"idntheme.com":[94],"ki24.info":[95],"xn--90afacv0clj6ac0dxa.xn--p1ai":[96],"javplaya.com":[96],"javsubbed.xyz":[96],"embedwish.com":[96,657],"pronpic.org":[97,98,99],"gayck.com":[101],"printablecrush.com":[102,428],"psychologyjunkie.com":[102,428],"skintagsgone.com":[102],"dictionnaire-medical.net":[103],"anime-i.com":[103],"mp3fiber.com":[104,132,147],"mangacanblog.com":[104],"itudong.com":[104],"eurotruck2.com.br":[104],"megawarez.org":[105],"donghuaworld.com":[106,356,362,658],"vikingf1le.us.to":[106,350],"otomoto.pl":[106],"apl373.me":[106],"abyssplay.pages.dev":[106],"5masterzzz.site":[106],"cinefreak.net":[106,828],"nuovo.vidplayer.live":[106,449,450],"vidbox.dev":[106,126,354],"cdn.vifey.de":[106,461],"cloudorchestranova.com":[106],"celebjihad.com":[107],"siamfishing.com":[108],"haaretz.com":[109,110,111,112],"quizack.com":[112,552],"getintoway.com":[112,577,578],"now.gg":[112],"selfstudybrain.com":[112],"universityequality.com":[112],"virtualstudybrain.com":[112],"websitesball.com":[112],"watchx.top":[112,650],"animefire.plus":[112],"freewsad.com":[112,662],"yt-downloaderz.com":[112],"imagetranslator.io":[112],"tekken8combo.kagewebsite.com":[112],"vectorx.top":[112],"101soundboards.com":[112,727],"backyardboss.net":[112,556],"moms.com":[112,556],"thethings.com":[112,556,925],"vitalitygames.com":[112],"metin2alerts.com":[112],"topnewsshow.com":[113,356],"bollywoodshaadis.com":[114,161],"practicequiz.com":[114],"aplus.my.id":[114],"bbyhaber.com":[114],"bracontece.com.br":[114],"fairforexbrokers.com":[114],"line-stickers.com":[114],"m5g.it":[114],"oportaln10.com.br":[114],"safehomefarm.com":[114],"pipocamoderna.com.br":[114],"megalinks.info":[115],"megapastes.com":[115],"camhub.cc":[117,193,763,948],"fyxxr.to":[117,329,330],"gamekult.com":[118,213],"antenasports.ru":[120,201],"dogsexporn.net":[121,778],"sportlife.es":[122],"inhabitat.com":[123],"lusthero.com":[124],"kissasia.cc":[125,127],"asiaon.top":[126,529],"juegosdetiempolibre.org":[126],"riazor.org":[126],"link.tl":[128,129],"sab.bz":[131],"yourhomemadetube.com":[133],"ojogos.com.br":[134],"e-monsite.com":[138],"udvl.com":[139,590,591],"umagame.info":[140],"gametter.com":[140],"blog.livedoor.jp":[140,399,928,929,930,931,932,933],"nbcnews.com":[141,371,935,938,939,940,941],"upi.com":[141],"alcasthq.com":[142],"newscon.org":[144,572,632,633,634,635,636],"bostonherald.com":[148,149,968],"pasadenastarnews.com":[149,968],"dailylocal.com":[149,968],"tennisactu.net":[150],"opentunnel.net":[151,768],"quizz.biz":[151],"gocurrycracker.com":[152,428],"naturalbd.com":[152],"police.community":[154],"onlinesudoku.games":[155],"mpg.football":[155],"svipvids.com":[156],"vfxdownload.net":[158],"rtilinks.com":[158],"bullfrag.com":[158],"chiangraitimes.com":[158],"nullpk.com":[158,334,481],"smgplaza.com":[158,292,596,618],"simulatormods.com":[158],"ravenscans.com":[158],"cryptofaucet.xyz":[158],"butterpolish.com":[158],"chd4.com":[159],"eslfast.com":[162],"dallasobserver.com":[163],"huim.com":[164],"timesnownews.com":[165],"camporn.tube":[166,167],"camwhorescloud.com":[166,167,170],"camgoddess.tv":[168,169],"neoteo.com":[171],"oyungibi.com":[171],"newhome.de":[172],"wpgdadatong.com":[173],"heavy.com":[175,429],"2ndrun.tv":[178,514],"jumpmanclubbrasil.com.br":[179],"sshconect.com.br":[179],"gagaltotal666.my.id":[179],"pandajogosgratis.com.br":[180],"uploadhaven.com":[181],"texteditor.nsspot.net":[182],"searchenginereports.net":[183],"temp-mail.org":[184],"imagetwist.com":[185,257],"miamiairportcam.com":[187],"njwildlifecam.com":[187],"portnywebcam.com":[187],"sxmislandcam.com":[187],"capital.de":[188],"animepornfilm.com":[189,190],"animexxxsex.com":[189,190],"bravotube.asia":[189,190],"brutalanimalsfuck.com":[189,190],"freeindiansextube.com":[189,190],"fuck-beeg.com":[189,190],"hotorientalporn.com":[189,190],"milfxxxpussy.com":[189,190],"newanimeporn.com":[189,190],"nudeplayboygirls.com":[189,190],"plainasianporn.com":[189,190],"pornanimetube.com":[189,190],"pornasians.pro":[189,190],"sex-free-movies.com":[189,190],"sexxxanimal.com":[189,190],"spicyvintageporn.com":[189,190],"teenfucksex.com":[189,190],"xxxpussyclips.com":[189,190],"youngpussyfuck.com":[189,190],"narcity.com":[191],"xxxdan.com":[192,504],"kpopjjang.com":[194,246],"play-games.com":[195,399],"lavoixdux.com":[196],"jacquieetmichel.net":[196,279,280],"jemontremonminou.com":[198],"legionjuegos.org":[199,200],"1qwebplay.xyz":[201],"cinemabaz.com":[201],"cool-etv.net":[201],"darkibox.com":[201],"f123movies.com":[201],"focus4ca.com":[201,331],"freemoviesfull.com":[201],"fsl-stream.lu":[201],"gdrivelatino.net":[201],"kaido.to":[201,331],"megadb.net":[201],"megafilmeshd50.com":[201],"movielinkhub.xyz":[201],"moviestowatch.tv":[201],"mreader.co":[201],"onepiecepower.com":[201,230],"shortenlinks.top":[201],"temp.modpro.co":[201],"remodelista.com":[204],"drivelinks.me":[205,206],"hackshort.me":[205,206],"tanfacil.net":[205,206,207],"robloxscripts.com":[208],"freewebcart.com":[208,501,502],"phonenumber-lookup.info":[209],"gigaho.com":[210],"haoweichi.com":[210],"boobsradar.com":[211,326,776],"tcheats.com":[212],"ciudadgamer.com":[214],"vox.de":[215,308],"optifine.net":[217],"mcafee-com.com":[218,599,655],"pianetamountainbike.it":[219],"bdsmporntub.com":[220],"printedwaste.com":[222],"vw-page.com":[224],"phimmoiaz.cc":[225],"notebookcheck-ru.com":[226,308,391,411],"devotag.com":[227],"portable4pc.com":[229,484],"swift4claim.com":[229],"androidtunado.com.br":[229],"dota2freaks.com":[229],"getpczone.com":[229],"khsm.io":[229,354,526],"desicinema.se":[230],"adffdafdsafds.sbs":[230,764],"capo6play.com":[230,781,782],"capoplay.net":[230,781,782],"ziggogratis.site":[230,781,782],"medihelp.life":[232],"mega-debrid.eu":[233],"crotpedia.net":[234],"myhindigk.com":[234],"acefile.co":[237,315],"softwaredescargas.com":[238,271],"izzylaif.com":[241],"samash.com":[242],"bilasport.net":[243],"ilforumdeibrutti.is":[244,844],"asumesi.com":[245],"ayo24.id":[245],"berich8.com":[245],"bloooog.it":[245,356],"chataigpt.org":[245],"nakiny.com":[245,259],"ufacw.com":[247],"lonely-mature.com":[249],"txxxporn.tube":[250],"camvideoshub.com":[251],"godmods.com":[252],"lowellsun.com":[253,968],"playmyopinion.com":[254],"artificialnudes.com":[256],"pornahegao.xyz":[256],"nilopolisonline.com.br":[258],"thebharatexpressnews.com":[259],"gojo2.com":[259],"boredbat.com":[259],"atlantic10.com":[260],"big12sports.com":[260],"daytonflyers.com":[260],"gamecocksonline.com":[260],"golobos.com":[260],"mutigers.com":[260],"navysports.com":[260],"smcgaels.com":[260],"ucirvinesports.com":[260],"1pack1goal.com":[260],"mercerbears.com":[260],"towsontigers.com":[260],"godrakebulldog.com":[260],"lonestarconference.org":[260],"alaskananooks.com":[260],"golancers.ca":[260],"kentstatesports.com":[260],"pittband.com":[260],"sidearmsocial.com":[260],"snhupenmen.com":[260],"collegefootballplayoff.com":[260],"cubuffs.com":[260],"osubeavers.com":[260],"pittsburghpanthers.com":[260],"thesundevils.com":[260],"goducks.com":[260],"k-statewomenshoops.org":[260],"ksusports.com":[260],"scarletknights.com":[260],"texastech.com":[260],"ukathletics.com":[260],"utsports.com":[260],"animenew.com.br":[261],"idealight.it":[261],"zataz.com":[261],"theshedend.com":[262],"miniwebtool.com":[262],"jotapov.com":[263],"fangraphs.com":[264,265],"player.gamezone.de":[266],"brigitte.de":[267,308],"plus.rtl.de":[268,831],"rtl.de":[269,308,583],"xiaomi-miui.gr":[270],"ilovephd.com":[275],"almezoryae.com":[276],"dafontvn.com":[276],"fapeza.com":[277,795,796],"9hentai.so":[281,282,283],"boainformacao.com.br":[284],"soundboards.gg":[284],"nbareplayhd.com":[285],"fake-it.ws":[286],"telesintese.com.br":[287],"dzienniklodzki.pl":[288],"gloswielkopolski.pl":[288],"gol24.pl":[288,378],"kurierlubelski.pl":[288],"seznamzpravy.cz":[289,607,608],"xiaomitools.com":[290],"link.cgtips.org":[290,500],"ourcoincash.xyz":[290,550,588,829],"nysainfo.pl":[291],"brandstofprijzen.info":[293],"gamingvital.com":[294],"acdriftingpro.com":[295,296],"avellinotoday.it":[298],"casertanews.it":[298],"cataniatoday.it":[298],"riminitoday.it":[298],"salernotoday.it":[298],"gdl.freegogpcgames.xyz":[299],"onworks.net":[300],"yabiladi.com":[300],"androidadult.com":[301,303,315,356,628,629,772],"tvepg.eu":[302],"subsvip.com":[304],"testlanguages.com":[305],"paginadanoticia.com.br":[306],"telegratuita.com":[307],"allgemeine-zeitung.de":[308],"ariva.de":[308],"auto-motor-und-sport.de":[308],"autoextrem.de":[308],"autorevue.at":[308],"berliner-zeitung.de":[308],"buzzfeed.de":[308],"cavallo.de":[308],"computerbild.de":[308,391,417,949],"derwesten.de":[308],"donnerwetter.de":[308,310],"e-hausaufgaben.de":[308],"fanfiktion.de":[308,310],"fettspielen.de":[308],"finanznachrichten.de":[308],"fnp.de":[308],"funandnews.de":[308],"fussballdaten.de":[308],"gamezone.de":[308],"giessener-allgemeine.de":[308],"haz.de":[308],"hifi-forum.de":[308],"klettern-magazin.de":[308],"laut.de":[308],"lustaufsleben.at":[308],"lustich.de":[308],"meine-anzeigenzeitung.de":[308],"mittelbayerische.de":[308],"modhoster.de":[308],"morgenpost.de":[308],"musikexpress.de":[308],"newsbreak24.de":[308],"notebookchat.com":[308],"noz-cdn.de":[308],"och.to":[308],"promipool.de":[308],"promobil.de":[308],"radio.dk":[308],"radio.net":[308],"rheinische-anzeigenblaetter.de":[308],"salzgitter-zeitung.de":[308],"schwaebische-post.de":[308],"taschenhirn.de":[308],"tv-media.at":[308],"unicum.de":[308],"unnuetzes.com":[308],"unsere-helden.com":[308,310],"weather.us":[308],"werra-rundschau.de":[308],"ze.tt":[308],"meineorte.com":[309],"ipatriot.com":[312],"concomber.com":[313],"funnyand.com":[313],"dailytruthreport.com":[313],"livinggospeldaily.com":[313],"thepolitistick.com":[313],"kresy.pl":[313],"wltreport.com":[313],"politicalsignal.com":[313],"appteka.store":[314],"1bit.space":[315,494],"3dporndude.com":[315],"4horlover.com":[315,356],"aeblender.com":[315],"ak47sports.com":[315],"allplayer.tk":[315],"anidl.org":[315,334],"animespire.net":[315],"animestotais.xyz":[315],"anitube.pro":[315],"bikinitryon.net":[315],"boyfuck.me":[315,356,368,369],"camgirls.casa":[315],"cashurl.in":[315],"countylocalnews.com":[315],"cumception.com":[315],"detikkebumen.com":[315],"deutschepornos.me":[315],"downloadrips.com":[315],"dyngutter.net":[315],"eplayer.click":[315],"estrenosdoramas.net":[315],"femdom-joi.com":[315,342],"gamesrepacks.com":[315,479],"hdpornflix.com":[315],"hopepaste.download":[315],"infosgj.free.fr":[315],"jav-zozo.live":[315],"javsek.net":[315,726],"jrants.com":[315,365],"krussdomi.com":[315],"luluvdoo.com":[315,338,345],"movieswbb.com":[315],"novelpdf.xyz":[315],"nudebabesin3d.com":[315],"oubghas.xyz":[315],"paste4free.site":[315],"pornfits.com":[315],"pornofaps.com":[315],"pornotorrent.com.br":[315],"pxxbay.com":[315],"retro-fucking.com":[315],"robaldowns.com":[315],"romancetv.site":[315],"sexdicted.com":[315],"shemalegape.net":[315,316,368,369],"stream25.xyz":[315],"streambucket.net":[315],"streamkiste.tv":[315],"telegramgroups.xyz":[315],"tightsexteens.com":[315],"tlnovelas.net":[315],"torrents.vip":[315],"torrsexvid.com":[315],"tubexplayer.com":[315],"turkishseriestv.org":[315],"turksub24.net":[315],"vfxmed.com":[315],"vidorg.net":[315],"vstorrent.org":[315],"yeshd.net":[315,333],"yourdailypornvideos.ws":[315],"zerion.cc":[315],"zerocoin.top":[315],"tabootube.to":[316],"icyporno.com":[317],"amigosporn.top":[318],"javideo.net":[318],"kr18plus.com":[318],"subtaboo.com":[318],"fireflix.pages.dev":[320],"letsporn.com":[321],"sexmoza.com":[322],"blowjobgif.net":[323],"hentaiocean.com":[327],"web.epalovo.com":[329,330],"api.webs.moe":[331],"hdtoday.to":[331],"infinityscans.net":[331,739,740,741,742,743],"playertv.net":[331,617],"skidrowcodex.net":[331,706],"stream4free.live":[331],"watchdoctorwhoonline.com":[331,334],"movieloversworld.com":[332],"airportseirosafar.com":[333],"givemenbastreams.com":[333],"gyonlineng.com":[333],"hdmovies23.com":[333],"janjua.tv":[333],"lespassionsdechinouk.com":[333,334],"mangasco.com":[333],"uppit.com":[333,337],"yt1s.com":[333],"fileguru.net":[334],"gentlewasher.com":[334],"hds-streaming-hd.com":[334],"moviescounnter.com":[334],"nkiri.com":[334],"tcpermaculture.com":[334],"uctnew.com":[334],"watchtheofficetv.com":[334],"wintub.com":[334],"y-2mate.com":[334],"ytconverter.app":[334],"afilmywapi.biz":[338],"anime3rb.com":[338],"aparttent.com":[338],"embasic.pro":[338],"filmyzilla5.com":[338],"freshwaterdell.com":[338],"fsportshd.net":[338],"fztvseries.ng":[338,507],"mgread.io":[338],"movieku.ink":[338],"olympustaff.com":[338,812,813],"pressplay.cam":[338],"sportsloverz.xyz":[338,448],"streamta.site":[338,728],"ups2up.fun":[338,341,342,350,558],"vcloud.lol":[338],"crichd-player.top":[338],"anitube.vip":[338,751,752,753,754,756],"caroloportunidades.com.br":[338,751,752,753,754,755],"fstream365.com":[339],"streamtpmedia.com":[339],"webxzplay.cfd":[339],"mym-db.com":[342],"pawastreams.pro":[343,350,364],"mc-hacks.net":[344,363],"123animehub.cc":[345],"animeunity.so":[345],"duboku.info":[345],"jkanime.net":[345],"movies4us.co":[345],"rawkuma.net":[345],"toonily.com":[345],"updown.icu":[345],"kagane.to":[345],"nekolink.site":[346,347,348,349],"pahe.ink":[350],"book18.fans":[351],"weknowconquer.com":[354],"idlixku.com":[354,797,803,804,805,806],"splay.id":[354,832],"livetv.moviebite.cc":[354,834],"engel-horoskop.de":[355],"3gpterbaru.com":[356],"3rabsports.com":[356],"4spaces.org":[356],"9-gld.net":[356],"alanyapower.com":[356],"allcelebritywiki.com":[356],"analysis-chess.io.vn":[356],"androidfacil.org":[356],"anime-torrent.com":[356],"aozoraapps.net":[356],"atgstudy.com":[356],"audiotrip.org":[356],"baithak.news":[356],"beaddiagrams.com":[356],"bibliotecadecorte.com":[356],"bibliotecahermetica.com.br":[356],"bigdata-social.com":[356],"byswiizen.fr":[356],"calvyn.com":[356],"celestialtributesonline.com":[356],"chakrirkhabar247.in":[356],"championpeoples.com":[356],"check-imei.info":[356],"chihouban.com":[356],"chikonori.com":[356],"cinecalidad5.site":[356],"crackcodes.in":[356],"dailytips247.com":[356],"derusblog.com":[356],"dinheirocursosdownload.com":[356],"djqunjab.in":[356],"doumura.com":[356],"downloads.sayrodigital.net":[356],"drakecomic.com":[356],"dubaitime.net":[356],"earninginwork.com":[356],"ecommercewebsite.store":[356],"editorsadda.com":[356],"edivaldobrito.com.br":[356],"edukamer.info":[356],"elearning-cpge.com":[356],"epsilonakdemy.com":[356],"erotikclub35.pw":[356],"erreguete.gal":[356],"ezmanga.net":[356],"faqwiki.us":[356,606,907],"felicetommasino.com":[356],"filmypoints.in":[356],"footymercato.com":[356],"forexrw7.com":[356],"francaisfacile.net":[356],"freegetcoins.com":[356],"funeral-memorial.com":[356],"gadgetxplore.com":[356],"gaminglariat.com":[356],"gogetapast.com.br":[356],"gogueducation.com":[356],"goodriviu.com":[356],"greasygaming.com":[356],"gsdn.live":[356],"gtavi.pl":[356],"harbigol.com":[356],"healthcheckup.com":[356],"heartrainbowblog.com":[356],"hobbykafe.com":[356],"hojii.net":[356],"hoofoot.net":[356],"hyogo.ie-t.net":[356],"iggtech.com":[356,703],"individualogist.com":[356],"infocycles.com":[356],"informatudo.com.br":[356],"insider-gaming.com":[356,371,399,428,925],"insurancepost.xyz":[356],"jcutrer.com":[356],"jobsbd.xyz":[356],"jobsibe.com":[356],"jungyun.net":[356],"juninhoscripts.com.br":[356],"kali.wiki":[356],"kana-mari-shokudo.com":[356],"kenkou-maintenance.com":[356],"khabarbyte.com":[356],"kinisuru.com":[356],"kodaika.com":[356],"korogashi-san.org":[356],"lecanalauditif.ca":[356],"lectormh.com":[356],"lglbmm.com":[356],"librasol.com.br":[356],"linuxexplain.com":[356],"lucrebem.com.br":[356],"lycee-maroc.com":[356],"manhastro.net":[356],"maps4study.com.br":[356],"marketedgeofficial.com":[356],"marketing-business-revenus-internet.fr":[356],"masterpctutoriales.com":[356],"medytour.com":[356],"mixmods.com.br":[356],"mmorpgplay.com.br":[356],"mockupcity.com":[356],"mockupgratis.com":[356],"morinaga-office.net":[356],"msonglyrics.com":[356,361],"musictip.net":[356],"mypace.sasapurin.com":[356],"myviptuto.com":[356],"neservicee.com":[356],"nocsummer.com.br":[356],"nodenspace.com":[356],"novel-gate.com":[356],"novelbob.com":[356],"oatuu.org":[356],"obituaryupdates.com":[356],"onneddy.com":[356],"otokukensaku.jp":[356],"pandanote.info":[356],"paolo9785.com":[356],"parisporn.org":[356],"parking-map.info":[356],"pc-hobby.com":[356],"pdfstandards.net":[356],"porlalibreportal.com":[356],"pressurewasherpumpdiagram.com":[356],"publicdomainq.net":[356],"railwebcams.net":[356],"ranjeet.best":[356],"recipenp.com":[356],"revistaapolice.com.br":[356],"rightdark-scan.com":[356],"ryansharich.com":[356],"saekita.com":[356],"samurai.rzword.xyz":[356],"satoshifaucet.io":[356],"seriu.jp":[356],"shipseducation.com":[356],"sivackidrum.net":[356],"socebd.com":[356],"softcobra.com":[356],"spinoff.link":[356],"starsgtech.in":[356],"start-to-run.be":[356],"stimotion.pl":[356],"sullacollina.it":[356],"suneelkevat.com":[356],"superpackpormega.com":[356],"symboleslowianskie.pl":[356],"technewslive.org":[356],"technorozen.com":[356],"thedigitaltheater.com":[356],"thegnomishgazette.com":[356],"thiagorossi.com.br":[356],"todays-obits.com":[356],"tokoasrimotedanpayet.my.id":[356],"toorco.com":[356],"topsworldnews.com":[356],"trgtkls.org":[356],"trovapromozioni.it":[356],"tukangsapu.net":[356],"tutorialesdecalidad.com":[356],"tw.xn--h9jepie9n6a5394exeq51z.com":[356],"udemyking.com":[356],"uozzart.com":[356],"ustvgo.live":[356],"wikisharing.com":[356],"wolfgame-ar.site":[356],"www2.tmyinsight.net":[356],"yakisurume.com":[356],"yestech.xyz":[356],"yuramanga.my.id":[356],"mathcrave.com":[356,366],"richtoscan.com":[356],"thesaltysoldier.com":[357],"hardwaretimes.com":[358],"naruldonghua.com":[359],"karanpc.com":[362,370],"drivers.plus":[362],"wristreview.com":[363],"abogadosrosarinos.com":[363,917],"volksliederarchiv.de":[365],"ibooks.to":[365,524],"prajwaldesai.com":[367,564],"cgtips.org":[368,369,499],"cloudhostingz.com":[368,369],"freereadnovel.online":[368,369],"kemiox.com":[370],"teksnologi.com":[370],"franceprefecture.fr":[370,617],"jazbaat.in":[370],"blackenterprise.com":[371],"knowyourmeme.com":[371,380,971],"motorbiscuit.com":[371,428],"playstationlifestyle.net":[371,373],"15min.lt":[372,510],"allaboutthetea.com":[372],"audiomack.com":[372],"brobible.com":[372,428],"didyouknowfacts.com":[372,925],"fark.com":[372],"flickr.com":[372,474],"free-power-point-templates.com":[372],"freeconvert.com":[372,399,925],"grunge.com":[372,428],"homeglowdesign.com":[372,925],"last.fm":[372],"mardomreport.net":[372,925],"melangery.com":[372,925],"nothingbutnewcastle.com":[372,925],"sbnation.com":[372],"sportsgamblingpodcast.com":[372,925],"worldstar.com":[372,385,898,950],"billboard.com":[373,391,392,393,414,923],"deadline.com":[373,391,392,393,404,414,923],"sourcingjournal.com":[373,391,392,393,414],"liveoutdoors.com":[373],"applevalleynewsnow.com":[373],"crossroadstoday.com":[373],"myupnow.com":[373],"gameslantern.com":[374],"driving.ca":[375,391,418,861,923],"ottawasun.com":[375,391,418,861,923],"thestarphoenix.com":[375,391,418,861],"winnipegsun.com":[375,391,418,861],"5newsonline.com":[376,923],"cbs19.tv":[376,923],"cenlanow.com":[376],"fox51.com":[376],"informnny.com":[376],"kdvr.com":[376],"kron4.com":[376],"ksn.com":[376],"ksnt.com":[376],"nwahomepage.com":[376],"rochesterfirst.com":[376],"wbtw.com":[376],"weareiowa.com":[376,923],"wearewvproud.com":[376],"wnct.com":[376],"wsav.com":[376],"wtol.com":[376,923],"wvnstv.com":[376],"wwltv.com":[376,923],"wzzm13.com":[376,923],"biblestudytools.com":[377,656],"worshiphousekids.com":[377],"mountain-forecast.com":[377,379],"snow-forecast.com":[377,379],"motorsport.com":[379,399,597,598],"cheezburger.com":[381,382],"burlingtoncountytimes.com":[383],"citizen-times.com":[383],"coloradoan.com":[383],"columbiatribune.com":[383],"daily-jeff.com":[383],"floridatoday.com":[383],"greenvilleonline.com":[383],"hillsdale.net":[383],"htrnews.com":[383],"independentmail.com":[383],"indystar.com":[383],"lansingstatejournal.com":[383],"lcsun-news.com":[383],"monroenews.com":[383],"mpnnow.com":[383],"news-press.com":[383],"nwfdailynews.com":[383],"petoskeynews.com":[383],"phillyburbs.com":[383],"pjstar.com":[383],"reporter-times.com":[383],"seacoastonline.com":[383],"southbendtribune.com":[383],"stargazette.com":[383],"statesmanjournal.com":[383],"staugustine.com":[383],"the-review.com":[383],"timesrecordnews.com":[383],"timestelegram.com":[383],"tmnews.com":[383],"tricountyindependent.com":[383],"tuscaloosanews.com":[383],"vvdailypress.com":[383],"wausaudailyherald.com":[383],"dexerto.com":[384,399],"eater.com":[385],"dengarden.com":[386,387,388,389,426],"mensfitness.com":[386,387,388,389,426],"paradehomeandgarden.com":[386,387,388,389,426],"sportsseoul.com":[390,928,929,930,931,932,933],"mykhel.com":[390,425,928,929,930,931,932,933],"bhg.com":[391],"lifewire.com":[391],"mydomaine.com":[391],"simplyrecipes.com":[391],"woodmagazine.com":[391],"femmeactuelle.fr":[391,393,419],"harpersbazaar.fr":[391,393,419],"broncosportforum.com":[391,393,420],"cayenneevforum.com":[391,393,420],"cybertruckownersclub.com":[391,393,420],"mustang6g.com":[391,393,420],"rivianforums.com":[391,393,420],"xterraforum.com":[391,393,420],"nationalworld.com":[391,405],"nottinghamworld.com":[391,405],"myhomebook.de":[391,417],"petbook.de":[391,417],"androidcentral.com":[391,393,421],"discover.futureplc.com":[391,393,421],"golfmonthly.com":[391,393,421],"guitarplayer.com":[391,393,421],"guitarworld.com":[391,393,421],"imore.com":[391,393,421],"laptopmag.com":[391,393,421],"loudersound.com":[391,393,421],"musicradar.com":[391,393,421],"toptenreviews.com":[391,393,421],"conselhosetruques.com":[391,405],"trucs-et-astuces.co":[391,405],"gamezop.com":[391,495],"gamezop.io":[391],"umogames.com":[391],"irunfar.com":[391,393,414,428],"chillizet.pl":[391,393,408],"haps.pl":[391,393,408],"adrenaline.com.br":[391,408],"animalia.bio":[391,412],"buchstaben.com":[391,399,407],"computerfrage.net":[391,399,405,928,929,930,931,932,933],"exceljet.net":[391,405],"hk01.com":[391,955],"km77.com":[391,399,410,411,928,929,930,931,932,933],"mamastar.jp":[391,393,399,405,409,413,928,929,930,931,932,933],"newatlas.com":[391,399,400,402,403,405],"oxfordlearnersdictionaries.com":[391,393,399,405,408,928,929,930,931,932,933],"sms24.me":[391,393,414],"thetruthaboutcars.com":[391,394],"tvtv.ca":[391,399,406,595,928,929,930,931,932,933],"tvtv.us":[391,399,406,595,928,929,930,931,932,933],"wordfinderx.com":[391,399],"arrowheadaddict.com":[391,400,416],"beargoggleson.com":[391,400,416],"climbingtalshill.com":[391,400,416],"ebonybird.com":[391,400,416],"huskercorner.com":[391,400,416],"ninernoise.com":[391,400,416],"thatballsouttahere.com":[391,400,416],"thepewterplank.com":[391,400,416],"redesigndaily.com":[394],"petguide.com":[394],"weeronline.nl":[395],"centralfifetimes.com":[396],"eastlothiancourier.com":[396],"irvinetimes.com":[396],"lifehacker.jp":[397,928,929,930,931,932,933],"gentosha-go.com":[398],"mp1st.com":[399,428],"aucfree.com":[399,928,929,930,931,932,933],"canarystreetcrafts.com":[399,428],"cinetrafic.fr":[399,928,929,930,931,932,933],"dallashoopsjournal.com":[399],"fixthecfaa.com":[399],"freeride.com":[399,429],"horairesdouverture24.fr":[399,928,929,930,931,932,933],"idokep.hu":[399,928,929,930,931,932,933],"invoice-generator.com":[399],"jigsawexplorer.com":[399,427],"nationaltoday.com":[399,928,929,930,931,932,933],"petitfute.com":[399,928,929,930,931,932,933],"soccerdigestweb.com":[399,928,929,930,931,932,933],"spaghetti-interactive.it":[399],"videocelts.com":[399],"vimm.net":[399],"wamgame.jp":[399],"akb48glabo.com":[399,928,929,930,931,932,933],"dareda.net":[399,928,929,930,931,932,933],"exawarosu.net":[399,928,929,930,931,932,933],"fiveslot777.com":[399,928,929,930,931,932,933],"girlsvip-matome.com":[399,928,929,930,931,932,933],"jumpsokuhou.com":[399,928,929,930,931,932,933],"kijyomatome-ch.com":[399,928,929,930,931,932,933],"konoyubitomare.jp":[399,928,929,930,931,932,933],"livedoor.blog":[399,928,929,930,931,932,933],"news-buzz1.com":[399,928,929,930,931,932,933],"squallchannel.com":[399,928,929,930,931,932,933],"stellanspice.com":[399,428],"automesseweb.jp":[399],"webcartop.jp":[399],"300cforumz.com":[399],"350z-tech.com":[399],"360tuna.com":[399],"3800pro.com":[399],"4activetalk.com":[399],"4xeforums.com":[399],"6thgenram.com":[399],"adxtalk.com":[399],"antaraownersclub.com":[399],"archerytalk.com":[399],"arkansashunting.net":[399],"arteonforums.com":[399],"basset.net":[399],"bc4x4.com":[399],"bowfishingcountry.com":[399],"broncosporttalk.com":[399],"bullnettlenews.com":[399],"byd-forums.com":[399],"cadillacforums.com":[399],"caliberforumz.com":[399],"can-amelectric.com":[399],"cheyennechat.com":[399],"chicagolandfishing.com":[399],"chiefmotorcycleforum.com":[399],"civinfo.com":[399],"classic-jdm.com":[399],"climbingforums.com":[399],"club4g.org":[399],"clubxterra.org":[399],"coltforum.com":[399],"commanderforums.org":[399],"cx3forum.com":[399],"cx500forum.com":[399],"cx50forums.com":[399],"cycleforums.com":[399],"danieldefenseforums.com":[399],"daytonaowners.com":[399],"dealsforum.com":[399],"defendersource.com":[399],"defensivecarry.com":[399],"dendroboard.com":[399],"dfwstangs.net":[399],"dodge-nitro.com":[399],"dootalk.com":[399],"drywalltalk.com":[399],"e46fanatics.com":[399],"electricmotorcyclesforum.com":[399],"etransitforum.com":[399],"ex90forum.com":[399],"f150forumz.com":[399],"ferrari-talk.com":[399],"fordfusionclub.com":[399],"fordtough.ca":[399],"fordtransitusaforum.com":[399],"g5club.net":[399],"genesisevforum.com":[399],"genesisforums.org":[399],"genesisg70forum.com":[399],"georgianbaymessageboard.com":[399],"gl1800riders.com":[399],"glaowners.com":[399],"gsxr.com":[399],"gtoforum.com":[399],"havocxforum.com":[399],"hkpro.com":[399],"iawaterfowlers.com":[399],"ifish.net":[399],"imboc.com":[399],"infinitiq60.org":[399],"jeepgarage.org":[399],"jeeppatriot.com":[399],"jettajunkie.com":[399],"jpaceforum.com":[399],"k1600forum.com":[399],"kawasakiz650.com":[399],"kiastonicforum.org":[399],"lakestclair.net":[399],"landcruiser-forum.com":[399],"layitlow.com":[399],"legacygt.org":[399],"lincolnevforum.com":[399],"lotustalk.com":[399],"ls1gto.com":[399],"ltr450hq.com":[399],"lxforums.com":[399],"magnetoforum.com":[399],"michigan-sportsman.com":[399],"midwest-horse.com":[399],"millwrighttalk.com":[399],"mitsubishi-forums.com":[399],"modeltrainforum.com":[399],"motorcycletherapy.net":[399],"motorsportsracingtalk.com":[399],"nationalgunforum.com":[399],"newbeetle.org":[399],"newbrunswickhunting.com":[399],"newcougar.org":[399],"newscionxb.com":[399],"nordenforums.com":[399],"novas.net":[399],"ourbeagleworld.com":[399],"outbackers.com":[399],"pacificaforums.com":[399],"powerequipmentforum.com":[399],"powerstroke.org":[399],"predatortalk.com":[399],"preludeonline.com":[399],"preparedsociety.com":[399],"r1-forum.com":[399],"r6messagenet.com":[399],"rangerforums.net":[399],"rangerovers.net":[399],"rimfirecentral.com":[399],"roofingtalk.com":[399],"rzrforums.net":[399],"s1000rrforum.com":[399],"santafeforums.com":[399],"seadoospark.org":[399],"seltosforum.com":[399],"solanforum.com":[399],"spoiledmaltese.com":[399],"srt4mation.com":[399],"srtforums.com":[399],"ssrfanatic.com":[399],"stevesnovasite.com":[399],"suzukiatvforums.com":[399],"t-goforum.com":[399],"texas4x4.org":[399],"thebassbarn.com":[399],"thektog.org":[399],"thelureforum.com":[399],"thenewx.org":[399],"tjcruiserforums.com":[399],"transalpowners.com":[399],"triumph675.net":[399],"trx250r.net":[399],"v8bikeriders.com":[399],"vikingforum.net":[399],"vn750.com":[399],"volkszone.com":[399],"vwscout.org":[399],"wranglerboard.com":[399],"xdforum.com":[399],"xdtalk.com":[399],"xmowners.com":[399],"xpowerforums.com":[399],"xrv.org.uk":[399],"yorkshire-divers.com":[399],"zrvforum.com":[399],"zxforums.com":[399],"niice-woker.com":[401,928,929,930,931,932,933],"gamingbible.com":[415],"sportbible.com":[415],"thecontentbible.com":[415],"radio-ao-vivo.com":[422],"radio-canada-online.com":[422],"radio-ecuador.org":[422],"radios-bolivia.com":[422],"fakt.pl":[423,464],"lendi.pl":[423],"kr-weathernews.com":[424],"winshell.de":[425],"tikmate.app":[425,663,664],"quotesshine.com":[425],"101cookingfortwo.com":[427],"12minuteathlete.com":[427],"1500days.com":[427],"180sx.club":[427],"320sycamoreblog.com":[427],"411mania.com":[427],"604now.com":[427],"8020automotive.com":[427],"easydessertrecipes.com":[427],"easynotecards.com":[427],"easyrecipedepot.com":[427],"eatfigsnotpigs.com":[427],"eatingwitherica.com":[427],"eatlittlebird.com":[427],"ebicycles.com":[427],"economicshelp.org":[427],"ellaclaireinspired.com":[427],"emilylaurae.com":[427],"employmentlawhandbook.com":[427],"enchartedcook.com":[427],"encyclopedia.com":[427],"engineerboards.com":[427],"english-grammar-lessons.com":[427],"entertainmentnow.com":[427],"episodehive.com":[427],"eregulations.com":[427],"erinobrien.life":[427],"errenskitchen.com":[427],"errorfixer.co":[427],"ethanchlebowski.com":[427],"eutawstreetreport.com":[427],"everydaycheapskate.com":[427],"everydaynourishingfoods.com":[427],"jamiecooksitup.net":[427],"jaroflemons.com":[427],"jawnsicooked.com":[427],"jazznearyou.com":[427],"jesshuff.com":[427],"jessicadimas.com":[427],"jessicanturner.com":[427],"jonathanzaragoza.com":[427],"jordanjetsets.com":[427],"joujoutravels.com":[427],"joyousapron.com":[427],"justbrightideas.com":[427],"justplaincooking.ca":[427],"justweather.org":[427],"k9ofmine.com":[427],"kanji.tools":[427],"katheats.com":[427],"kdnuggets.com":[427],"kiddingaroundcharlotte.com":[427],"kidsactivitiesblog.com":[427],"kindergartenworks.com":[427],"kingshotcalculator.com":[427],"kingshotoptimizer.com":[427],"kitchen335co.com":[427],"kitchensanity.com":[427],"kitchenseer.com":[427],"kitchentreaty.com":[427],"kitchinsider.com":[427],"knitfarious.com":[427],"knitting-news.com":[427],"lakemchenryscanner.com":[427],"lanebakery.com":[427],"largescaleforums.com":[427,557],"laughingplace.com":[427],"laurenslatest.com":[427],"lavenderandmacarons.com":[427],"lavidanomad.com":[427],"lazyadmin.nl":[427],"leafyjournal.com":[427],"learnenglish.com":[427],"lemonsandlattes.com":[427],"lexiscleankitchen.com":[427],"lifeismessyandbrilliant.com":[427],"lifeissweeterbydesign.com":[427],"linuxgenie.net":[427],"listverse.com":[427],"littlebitsof.com":[427],"littlehouseoffour.com":[427],"littlesunnykitchen.com":[427],"littleworldofwhimsy.com":[427],"liveboldandbloom.com":[427],"liveeatlearn.com":[427],"livinglifeandlearning.com":[427],"lmld.org":[427],"louisianacookin.com":[427],"loveandlemons.com":[427],"loveandrenovations.com":[427],"lovefilipinofood.com":[427],"lovefromtheoven.com":[427],"lowcarblove.com":[427],"lucykatecrochet.com":[427],"luv2garden.com":[427],"lyricle.app":[427],"nerdburglars.net":[427],"nextofwindows.com":[427],"nexuspointnews.com":[427],"ninahendrick.com":[427],"nobiggie.net":[427],"norinesnest.com":[427],"notjustahousewife.net":[427],"nourish-and-fete.com":[427],"nourishingminimalism.com":[427],"nremtpracticetest.com":[427],"numstheword.com":[427],"nutritionistreviews.com":[427],"nycforfree.co":[427],"oilburners.net":[427],"oldhousesusa.com":[427],"omaddiet.com":[427],"omgchocolatedesserts.com":[427],"onebalancedlife.com":[427],"onebeautifulhomeblog.com":[427],"onepotdishrecipe.com":[427],"oneshetwoshe.com":[427],"onlineguitarbooks.com":[427],"optimizedportfolio.com":[427],"orangebloods.com":[427],"organizingmoms.com":[427],"orlando-parenting.com":[427],"ourhappymess.com":[427],"ourlifetastesgood.com":[427],"ourwovenjourney.com":[427],"outdoors.com":[427],"outdoortroop.com":[427],"overthebigmoon.com":[427],"rainbowplantlife.com":[427],"raisinghealthyfamilies.com":[427],"randomgenerators.com":[427],"raptivesite.com":[427],"ratracerebellion.com":[427],"rctalk.com":[427],"readingmiddlegrade.com":[427],"recipesandplaces.com":[427],"recipesfromleftovers.com":[427],"recipeteacher.com":[427],"recipezazz.com":[427],"recteqforum.com":[427],"redandhoney.com":[427],"redbus2us.com":[427],"redcottagechronicles.com":[427],"redherringanswers.com":[427],"redtedart.com":[427],"reinventeddelaware.com":[427],"reneerenovates.com":[427],"reneeroaming.com":[427],"resin-expert.com":[427],"retrohousewifegoesgreen.com":[427],"returnpolicyguide.com":[427],"rhythmsofplay.com":[427],"ride.guru":[427],"rogerebert.com":[427],"rootsandradishes.com":[427],"rtwin30days.com":[427],"ruffledblog.com":[427],"runningonrealfood.com":[427],"runningtothekitchen.com":[427],"runtothefinish.com":[427],"uglyducklingbakery.com":[427],"uncovercolorado.com":[427],"uncovervietnam.com":[427],"unscramblex.com":[427],"upliftingmayhem.com":[427],"vanlifers.com":[427],"veganfamilyrecipes.com":[427],"veganfoodlover.com":[427],"vegehomecooking.com":[427],"veggiekinsblog.com":[427],"veryanxiousmommy.com":[427],"videochums.com":[427],"vincenzosplate.com":[427],"vintageleatherjackets.org":[427],"voyagebaltimore.com":[427],"webdesignerdepot.com":[427],"wendaful.com":[427],"weraveyou.com":[427],"wereintherockies.com":[427],"wereparents.com":[427],"whatihavelearnedteaching.com":[427],"whattogetmy.com":[427],"whereverwriter.com":[427],"wholesomemadeeasy.com":[427],"wideopenspaces.com":[427],"wildernessredefined.com":[427],"wildexplained.com":[427],"winning-homebrew.com":[427],"witchyspiritualstuff.com":[427],"withthewoodruffs.com":[427],"woodimprove.com":[427],"wordsaladgame.com":[427],"worldboxingnews.com":[427],"worldwarwings.com":[427],"wrappedinrust.com":[427],"wrestlecrap.com":[427],"yellowbrickhome.com":[427],"yogabasics.com":[427],"youhadmeatgardening.com":[427],"yourastrologyreading.com":[427],"yourfriendthenomad.com":[427],"yourguardianchef.com":[427],"yummiestfood.com":[427],"zardyplants.com":[427],"zenaskitchen.com":[427],"zenless.gg":[427],"zestforbaking.com":[427],"abudhabitravelplanner.com":[428],"accidentalhappybaker.com":[428],"accountantforums.com":[428],"acrylicpouring.com":[428],"addicted2decorating.com":[428],"addsaltandserve.com":[428],"adimesaved.com":[428],"afk.global":[428],"allthesvgs.com":[428],"allthingstarget.com":[428],"alphafoodie.com":[428],"alternativedish.com":[428],"alxnow.com":[428],"amandascookin.com":[428],"amazingclassiccars.com":[428],"amtraktrains.com":[428],"amytreasure.com":[428],"animalspot.net":[428],"antennaland.com":[428],"aplinsinthealps.com":[428],"appliancerepairforums.com":[428],"aquariumadvice.com":[428],"aquariumgenius.com":[428],"aquariumsource.com":[428],"areweranked.com":[428],"areyouscreening.com":[428],"aroundthenook.com":[428],"arrestyourdebt.com":[428],"artsandclassy.com":[428],"aseasyasapplepie.com":[428],"aspicyperspective.com":[428],"astrologyking.com":[428],"asvabpracticetests.com":[428],"attractiondiary.com":[428],"attractionsmagazine.com":[428],"aubreyskitchen.com":[428],"audiolgy.com":[428],"authority.pub":[428],"autismforums.com":[428],"averagesocialite.com":[428],"avforums.com":[428],"aviationa2z.com":[428],"awickedwhisk.com":[428],"awortheyread.com":[428],"azurelessons.com":[428],"b-inspiredmama.com":[428],"bakedambrosia.com":[428],"bakefromscratch.com":[428],"bakeorbreak.com":[428],"baketobefit.com":[428],"bakewithjamie.com":[428],"bakingbeauty.net":[428],"bakingforfriends.com":[428],"bakinghermann.com":[428],"bakingupmemories.com":[428],"balancingeverything.com":[428],"ball-pythons.net":[428],"barefeetinthekitchen.com":[428],"bargainbabe.com":[428],"baseballtrainingworld.com":[428],"basicswithbails.com":[428],"bassmagazine.com":[428],"beatofhawaii.com":[428],"beatthebudget.com":[428],"bevcooks.com":[428],"beyerbeware.net":[428],"beyondkimchee.com":[428],"bhookedcrochet.com":[428],"bikersrights.com":[428],"binkysculinarycarnival.com":[428],"biplaneforum.com":[428],"birdforum.net":[428],"birdnature.com":[428],"blendtw.com":[428],"blissfullylowcarb.com":[428],"blogofdoom.com":[428],"boatsafe.com":[428],"bostonterriersociety.com":[428],"brewerfanatic.com":[428],"brightgreendoor.com":[428],"bubbapie.com":[428],"budgetsavvydiva.com":[428],"build-basic.com":[428],"bunnymuffins.lol":[428],"busyfamilyrecipes.com":[428],"butternutbakeryblog.com":[428],"buythiscookthat.com":[428],"carlaaston.com":[428],"carrowaycrochet.com":[428],"caseihforum.com":[428],"castironketo.net":[428],"casualepicure.com":[428],"casualfoodist.com":[428],"casualgeographical.com":[428],"cathydiep.com":[428],"celebratednest.com":[428],"celebschitchat.com":[428],"centsationalstyle.com":[428],"cgdirector.com":[428],"chachingonashoestring.com":[428],"chachingqueen.com":[428],"chalkbucket.com":[428],"chascrazycreations.com":[428],"chefani.com":[428],"chemicalaid.com":[428],"chopstickchronicles.com":[428],"christinamariablog.com":[428],"christinascucina.com":[428],"ciaochowbambina.com":[428],"ciaoflorentina.com":[428],"cinenerdle2.app":[428],"circuitsforum.com":[428],"civicsquestions.com":[428],"classic-armory.org":[428],"cleverlysimple.com":[428],"closetfulofclothes.com":[428],"cocktailsandappetizers.com":[428],"codeshack.io":[428],"colorkit.co":[428],"comfyliving.net":[428],"comicyears.com":[428],"commonsensehome.com":[428],"competitionplus.com":[428],"constellation-guide.com":[428],"cookingwithayeh.com":[428],"copykat.com":[428],"cornercoffeestore.com":[428],"cottageonbunkerhill.com":[428],"countrydiaries.com":[428],"countryroadssourdough.com":[428],"courtneyssweets.com":[428],"cozinhalegal.com.br":[428],"cozydiyhome.com":[428],"craftberrybush.com":[428],"craftknights.com":[428],"cravethegood.com":[428],"creamofthecropcrochet.com":[428],"creepycatalog.com":[428],"crisslecrossle.com":[428],"crosswordanswers911.net":[428],"crunchtimekitchen.com":[428],"dadcooksdinner.com":[428],"dailysoapdish.com":[428],"dailywritingtips.com":[428],"danaberez.com":[428],"dancearoundthekitchen.com":[428],"dcurbanmom.com":[428],"deliacreates.com":[428],"delicioustable.com":[428],"delscookingtwist.com":[428],"desertblossomcrafts.com":[428],"designorate.com":[428],"destinationsanddesserts.com":[428],"destinyislands.com":[428],"dicecitysports.com":[428],"diffen.com":[428],"dimplesandtangles.com":[428],"dinneratthezoo.com":[428],"dinnerin321.com":[428],"dinnersdonequick.com":[428],"disabledveterans.org":[428],"dishingdelish.com":[428],"disneydreamer.com":[428],"displacedhousewife.com":[428],"diyswank.com":[428],"doesitreallywork.org":[428],"dogfoodsmart.com":[428],"dogsbestlife.com":[428],"dogsnet.com":[428],"dogster.com":[428],"dontwastethecrumbs.com":[428],"downhomeinspiration.com":[428],"downredbuddrive.com":[428],"dralpana.com":[428],"drinkswithdanica.com":[428],"driverbase.com":[428],"drkarenslee.com":[428],"droidviews.com":[428],"ducatiforum.com":[428],"gameclubz.com":[428],"gamedayculture.com":[428],"gamezebo.com":[428],"gardenmyths.com":[428],"gardenzeus.com":[428],"gentlenursery.com":[428],"genxfinance.com":[428],"getmorevocab.com":[428],"getonmyplate.com":[428],"gigashock.com":[428],"gimmesomeoven.com":[428],"gingerdivine.com":[428],"gingersnapsbakingaffairs.com":[428],"gislounge.com":[428],"godairyfree.org":[428],"godandman.com":[428],"golfworkoutprogram.com":[428],"goodcarbadcar.net":[428],"goodhomeautomation.com":[428],"gopests.com":[428],"grantourismotravels.com":[428],"grassfedgirl.com":[428],"greatgrubdelicioustreats.com":[428],"grilledcheesesocial.com":[428],"grillinwithdad.com":[428],"gritsandgouda.com":[428],"gritsandpinecones.com":[428],"groovypost.com":[428],"growingajeweledrose.com":[428],"grownandflown.com":[428],"gsowners.com":[428],"gwens-nest.com":[428],"iankewks.com":[428],"ibreatheimhungry.com":[428],"idrlabs.com":[428],"igamemom.com":[428],"iloveclassicrock.com":[428],"indiepanda.net":[428],"indoorplaygroundforkids.com":[428],"inflatableblast.com":[428],"inflightfeed.com":[428],"inkatrinaskitchen.com":[428],"inkdecks.com":[428],"inkristaskitchen.com":[428],"insidetheupgrade.com":[428],"instafreshmeals.com":[428],"instantramen.com":[428],"internet-access-guide.com":[428],"intjsecrets.com":[428],"intmath.com":[428],"intoxicatedonlife.com":[428],"itrwrestling.com":[428],"itslivb.com":[428],"itsnotcomplicatedrecipes.com":[428],"mainelysubarus.com":[428],"maisondecinq.com":[428],"maisondepax.com":[428],"makefunprintables.com":[428],"makehealthyrecipes.com":[428],"makingsenseofcents.com":[428],"mallorynikolaus.com":[428],"mamacheaps.com":[428],"mamainstincts.com":[428],"manusmenu.com":[428],"mapofus.org":[428],"marcellinaincucina.com":[428],"marvelrivals.gg":[428],"masonjarcraftslove.com":[428],"mathmonks.com":[428],"maureenabood.com":[428],"mealplanpros.com":[428],"meatloafandmelodrama.com":[428],"meetways.com":[428],"meta-chart.com":[428],"mexicoinmykitchen.com":[428],"miketabor.com":[428],"milkglasshome.com":[428],"minecraftstation.com":[428],"mixop.net":[428],"mjsoffthehookdesigns.com":[428],"momdoesreviews.com":[428],"momlifemadeeasy.com":[428],"momlovesbaking.com":[428],"mommalew.com":[428],"mommylabornurse.com":[428],"mommymusings.com":[428],"mommyonpurpose.com":[428],"momooze.com":[428],"moneyzine.com":[428],"monkeyandmekitchenadventures.com":[428],"motherearthtravel.com":[428],"mountainmamacooks.com":[428],"mrishtanna.com":[428],"msshiandmrhe.com":[428],"munchygoddess.com":[428],"musclecarclub.com":[428],"musicpiechart.com":[428],"myadventuresacrosstheworld.com":[428],"mybakingaddiction.com":[428],"mychicobsession.com":[428],"myfrugalhome.com":[428],"myjoyfilledlife.com":[428],"mykitchenescapades.com":[428],"mylifeelsewhere.com":[428],"mysavings.com":[428],"myspicetrunk.com":[428],"mytrailco.com":[428],"mywinston-salem.com":[428],"paddlingmag.com":[428],"pagingsupermom.com":[428],"pancakerecipes.com":[428],"pantrymama.com":[428],"parapropracticetest.com":[428],"parkrangerjohn.com":[428],"pastatwins.com":[428],"pastrieslikeapro.com":[428],"pcosnutritionistalyssa.com":[428],"peaktoplate.com":[428],"peanutblossom.com":[428],"peasandcrayons.com":[428],"peelwithzeal.com":[428],"penaltyfile.com":[428],"penniesintopearls.com":[428],"pestleanalysis.com":[428,478],"petdogowner.com":[428],"pickerwheel.com":[428],"pickledbarrel.com":[428],"picksandparlays.net":[428,928,929,930,931,932,933],"pimylifeup.com":[428,496,865],"pinkpopdesign.com":[428],"pipeburn.com":[428],"pitcherlist.com":[428],"pivot-table.com":[428],"pkmncards.com":[428],"playtivities.com":[428],"playtolearnpreschool.us":[428],"plowingthroughlife.com":[428],"pocketchangegourmet.com":[428],"pokemap.net":[428],"prettymyparty.com":[428],"prettyprudent.com":[428],"pricematchguarantee.net":[428],"ptcbpracticetest.com":[428],"ptcgpocket.gg":[428],"pttrns.com":[428],"puppyweightcalculator.com":[428],"purelykaylie.com":[428],"purseblog.com":[428],"puttingmetogether.com":[428],"salesforcefaqs.com":[428],"saltbuttersmoke.com":[428],"saltypearlcrochet.com":[428],"sasstrology.com":[428],"savorandsavvy.com":[428],"savoringitaly.com":[428],"savoryexperiments.com":[428],"sayyes.com":[428],"sciencefacts.net":[428],"scienceofpeople.com":[428],"scientificallysweet.com":[428],"scratchandstitch.com":[428],"screenidle.app":[428],"seasonalcravings.com":[428],"seededatthetable.com":[428],"seniortailwaggers.com":[428],"setup.gg":[428],"sheaffertoldmeto.com":[428],"sheetaki.com":[428],"shelikesmilk.com":[428],"shinesheets.com":[428],"shoutoutsouthcarolina.com":[428],"simplemadepretty.com":[428],"simplesimonandco.com":[428],"simplyhappenings.com":[428],"simplykinder.com":[428],"simplyquinoa.com":[428],"skilledgolf.com":[428],"skillscouter.com":[428],"skincarehero.com":[428],"smallfootprintfamily.com":[428],"smartdoglover.com":[428],"smartfundiy.com":[428],"smartringnews.com":[428],"smoking-meat.com":[428],"smoothdraw.com":[428],"snippetsofparis.com":[428],"snootysims.com":[428],"socialadventures.net":[428],"southerncastiron.com":[428],"southgeorgiastyle.com":[428],"spanishmama.com":[428],"spanishsabores.com":[428],"spguides.com":[428],"spiceography.com":[428],"spidersworlds.com":[428],"spiritanimaltest.org":[428],"spiritualmeanings.org":[428],"spoonfulofsi.com":[428],"sportsfoundation.org":[428],"sportstalkatl.com":[428],"spreadsheetpage.com":[428],"sprinkleofthis.com":[428],"statisticsglobe.com":[428],"statscrew.com":[428],"steamandbake.com":[428],"steerplanet.com":[428],"stephiecooks.com":[428],"stephreallife.com":[428],"stocktitan.net":[428],"streamscheme.com":[428],"stressfreemommies.com":[428],"studentdevos.com":[428],"stylebyemilyhenderson.com":[428],"succulentcity.com":[428],"sufficientself.com":[428],"sustainmycrafthabit.com":[428],"sweetlysplendid.com":[428],"sweetpealifestyle.com":[428],"sweetpeasandsaffron.com":[428],"sweetpeaskitchen.com":[428],"sweetsugarbelle.com":[428],"swoonhub.com":[428],"tampabaydatenightguide.com":[428],"tarantulaforum.com":[428],"tarathueson.com":[428],"tasteofreality.com":[428],"tasteslovely.com":[428],"tcdb.com":[428],"teaandinksociety.com":[428],"technologydots.com":[428],"techrt.com":[428],"techsiting.com":[428],"temeculablogs.com":[428],"thai-foodie.com":[428],"thatfoodiegirl.in":[428],"thatoregonlife.com":[428],"the5krunner.com":[428],"theadventuresatlas.com":[428],"thebeachhousekitchen.com":[428],"thebigmansworld.com":[428],"thecafesucrefarine.com":[428],"thecalculatorsite.com":[428],"thecambridgeconsultant.com":[428],"thecellguide.com":[428],"thecentsableshoppin.com":[428],"thechaosandtheclutter.com":[428],"thecheekychickpea.com":[428],"thecoconutmama.com":[428],"thecollector.com":[428],"thecottagejournal.com":[428],"thecountrycook.net":[428],"thecraftsmanblog.com":[428],"thecraftyblogstalker.com":[428],"thecreativefolk.com":[428],"theculinarycompass.com":[428],"thedeliciouscrescent.com":[428],"thedetroitbureau.com":[428],"theendlessappetite.com":[428],"thefriendlyredfox.com":[428],"thegamecrater.com":[428],"thegayglobetrotter.com":[428],"thegoldhive.com":[428],"thegraciouswife.com":[428],"thegradcafe.com":[428],"thehappypuppysite.com":[428],"theheirloompantry.co":[428],"thehiddenveggies.com":[428],"thehoneyhome.com":[428],"thehousethatlarsbuilt.com":[428],"theimpulsivebuy.com":[428],"theinspirationboard.com":[428],"thekindergartenconnection.com":[428],"theleftrough.com":[428],"themagicalslowcooker.com":[428],"themiracleofessentialoils.com":[428],"themomcreative.com":[428],"themorrismansionblog.com":[428],"themountainkitchen.com":[428],"thenicolechase.com":[428],"thenourishinggourmet.com":[428],"theottoolbox.com":[428],"thepastaqueen.cooking":[428],"thepeasantsdaughter.net":[428],"theperfectloaf.com":[428],"thephotoforum.com":[428],"thepointsinsider.com":[428],"thepopupprincess.com":[428],"theramblingredhead.com":[428],"thereviewgeek.com":[428],"thermo.kitchen":[428],"thesaltycooker.com":[428],"thesaltymarshmallow.com":[428],"thesaltysarge.com":[428],"theshabbycreekcottage.com":[428],"thesportsrush.com":[428],"thestitchinmommy.com":[428],"thestrive.co":[428],"thesugarhit.com":[428],"thethingswellmake.com":[428],"thethriftycouple.com":[428],"theunsealed.com":[428],"thevgnway.com":[428],"theviewfromgreatisland.com":[428],"thewave.ca":[428],"thewaystowealth.com":[428],"thezag.com":[428],"thisorganicgirl.com":[428],"tidbits-cami.com":[428],"tipsaholic.com":[428],"todaysdelight.com":[428],"topsecretrecipes.com":[428],"topshelfdiy.com":[428],"tortoiseknowledge.com":[428],"townandtourist.com":[428],"toyhabits.com":[428],"trailboss.org":[428],"treasuredtips.com":[428],"treasurenet.com":[428],"triedandtrueblog.com":[428],"true-north-kitchen.com":[428],"truemoneysaver.com":[428],"truity.com":[428],"trx-forum.com":[428],"turntablekitchen.com":[428],"twelveonmain.com":[428],"twistandtoast.com":[428],"twokooksinthekitchen.com":[428],"fabeveryday.com":[429],"facilycasero.com":[429],"famivita.com.br":[429],"fantasydata.com":[429],"fantasyfootballranker.com":[429],"farmgirlgourmet.com":[429],"farmlifediy.com":[429],"fatherandus.com":[429],"feedingourflamingos.com":[429],"feelingfoodish.com":[429],"financestrategists.com":[429],"finearttutorials.com":[429],"fishforums.net":[429],"fivebarks.com":[429],"floorcritics.com":[429],"floridapanhandle.com":[429],"focusdailynews.com":[429],"fodmapeveryday.com":[429],"foodal.com":[429],"foodbymars.com":[429],"fooddoodles.com":[429],"foodiecrush.com":[429],"footprinthero.com":[429],"forgetsugarfriday.com":[429],"forkinthekitchen.com":[429],"forzafire.com":[429],"fouraroundtheworld.com":[429],"fpl.team":[429],"frameratetest.com":[429],"free-n8n-templates.com":[429],"freedomcardboard.com":[429],"freshaprilflours.com":[429],"freshoffthegrid.com":[429],"fridasofiaeats.com":[429],"fuelly.com":[429],"funattic.com":[429],"funhandprintartblog.com":[429],"funkyjunkinteriors.net":[429],"fynesdesigns.com":[429],"halicopteraway.com":[429],"happyhealthyeaters.com":[429],"happyhealthymama.com":[429],"happyheartyhome.com":[429],"hashtaginvesting.com":[429],"hawaii.com":[429],"hazyandhoppy.com":[429],"hdontap.com":[429],"hellohoneycomb.blog":[429],"herepup.com":[429],"hilltoprecipes.com":[429],"homeautomation.forum":[429],"homebrewtalk.com":[429],"homecookingadventure.com":[429],"homecookingmemories.com":[429],"homemadeandyummy.com":[429],"homemadebycarmona.com":[429],"homemadehooplah.com":[429],"homeoomph.com":[429],"homeschoolhappiness.com":[429],"honeywerehome.com":[429],"honkai.gg":[429],"hotelgyms.com":[429],"hotvehs.com":[429],"houseofdebt.org":[429],"howtomurderpests.com":[429],"hubbardbroadcasting.com":[429],"huddle.today":[429],"hugsandcookiesxoxo.com":[429],"humorliving.com":[429],"hundredpushups.com":[429],"hungryhealthyhappy.com":[429],"serial4.com":[430],"arena.gamesforthebrain.com":[431,432],"bestpuzzlesandgames.com":[431,432],"cointiply.arkadiumarena.com":[431,432],"games.amny.com":[431,432],"games.boston.com":[431,432],"games.centredaily.com":[431,432],"games.charlottegames.cnhinews.com":[431,432],"games.ledger-enquirer.com":[431,432],"games.macon.com":[431,432],"games.sanluisobispo.com":[431,432],"games.tri-cityherald.com":[431,432],"philly.arkadiumarena.com":[431,432],"puzzles.nola.com":[431,432],"xboxdynasty.de":[433],"fembedx.top":[438,439],"hihihaha2.xyz":[439],"temp-mail.africa":[447],"powerover.online":[448],"livesports4u.pw":[448],"webmaal.cfd":[448],"moviebaztv.com":[448],"p2pplay.pro":[449],"3minx.com":[451],"555fap.com":[451],"cnxx.me":[451],"kin8-av.com":[451],"madouqu.com":[452],"erotic-beauties.com":[453],"minecraft.buzz":[454],"rarepike.com":[454],"zone.msn.com":[455],"online-smss.com":[456,802],"carryflix.com":[456],"scan-hentai.net":[457],"iplark.com":[458],"sbazar.cz":[459],"tvasports.ca":[460],"kuyhaa.me":[462,814],"lyrics-jpop.net":[463],"monte-carlo-lab.pages.dev":[463],"mail.com":[464,570],"bgmateriali.com":[465],"zerioncc.pl":[466],"atozmath.com":[467,488,489,490,491,492,493],"twitchnosub.com":[468,827],"disneyembed.wtf":[469],"elamigosgamez.net":[470],"joymaxtr.net":[471],"dizipal1547.com":[472],"dizipal1559.com":[472],"dizipal1560.com":[472],"dizipal1572.com":[472],"dizipal1584.com":[472],"dizipal1587.com":[472],"dizipal1596.com":[472],"dizipal1599.com":[472],"trgoals1532.xyz":[473],"inattv1276.xyz":[473],"inattv1279.xyz":[473],"inattv1280.xyz":[473],"inattv1292.xyz":[473],"inattv1303.xyz":[473],"inattv1315.xyz":[473],"inattv1327.xyz":[473],"inattv1339.xyz":[473],"inattv1340.xyz":[473],"inattv1343.xyz":[473],"pleated-jeans.com":[475],"gal-dem.com":[476,615],"uploadking.net":[477],"vulture.com":[480],"straatosphere.com":[481],"freepornsex.net":[481,542],"supermarches.ca":[482],"infocorp.io":[483],"arenascan.com":[484],"freelistenonline.com":[485],"quickporn.net":[486],"publicananker.com":[487],"restorbio.com":[487],"hypebeast.com":[497],"studyinghuman6js.shop":[498],"siamblockchain.com":[502],"ibeconomist.com":[503],"files.fm":[505],"fztvseries.live":[506],"tvseries.in":[506],"aegeanews.gr":[509],"thetoneking.com":[509],"play.discoveryplus.com":[511,976,977],"puzzleship.com":[512,851],"panel.skynode.pro":[513],"mysexgamer.com":[515],"sexgamescc.com":[515],"xnxx-sex-videos.com":[515],"xdld.pages.dev":[516],"radiocountrylive.com":[517],"rexxx.org":[518],"freepornxxxhd.com":[519],"shemalesin.com":[520],"insidertracking.com":[523],"baikin.net":[525],"tamilbrahmins.com":[527],"archpaper.com":[528,584],"rollstroll.com":[530],"justfamilyporn.com":[531],"pclicious.net":[532],"indiansexstories2.net":[533],"kejoam.com":[534],"kelaam.com":[534],"krktcountry.com":[534],"kxbxfm.com":[534],"pornpapa.com":[538],"videojav.com":[538],"inhumanity.com":[539],"porngames.club":[543],"ytsubme.com":[544],"yt5s.com":[545],"mobile-tracker-free.com":[546],"wyze.com":[547],"joomlabeginner.com":[548],"ubuntudde.com":[549],"mymusicreviews.com":[551],"cocomanga.com":[553],"lover937.net":[554,735,736],"desitelugusex.com":[555],"banned.video":[556],"madmaxworld.tv":[556],"dollarindex.org":[559],"stream.bunkr.ru":[560],"tv3play.skaties.lv":[561],"redirect.dafontvn.com":[562],"arldeemix.com":[563],"drawize.com":[565],"math.international":[571],"overeasy.club":[571],"urbanegger.com":[571],"animedb.in":[572],"romsgames.net":[573],"vrporn.com":[574],"odum.cl":[575],"lightsnovel.com":[576],"vebo1.com":[579],"theappstore.org":[580],"mboost.me":[581,582],"rlxtech24h.com":[585],"play.max.com":[586],"cempakajaya.com":[588],"expresskaszubski.pl":[592],"shesfreaky.com":[593],"einrichtungsbeispiele.de":[594],"motorsport.uol.com.br":[598],"hotfm.audio":[602],"zeeplayer.pages.dev":[606],"super.cz":[609],"smartkhabrinews.com":[610,611],"diyphotography.net":[613],"sempreupdate.com.br":[614],"mixed.de":[615],"plaion.com":[616],"allcelebspics.com":[617],"hamzag.com":[617],"mirrorpoi.my.id":[617],"nekopoi.my.id":[617],"shmapp.ca":[617],"tv3monde.com":[617],"mephimtv.cc":[619],"fikper.com":[620,621],"abczdrowie.pl":[622],"kafeteria.pl":[622],"vpntester.org":[623],"photooxy.com":[625],"busuu.com":[626,627],"yunjiema.top":[636],"narviks.nl":[636],"cgaa.org":[637],"dvdrev.com":[638],"printablecreative.com":[639],"leak.sx":[640,641],"historyofroyalwomen.com":[643],"illustratemagazine.com":[644],"rgb.vn":[645],"jovemnerd.com.br":[646],"vod.pl":[647],"megadrive-emulator.com":[648,649],"yify-subtitles.org":[651],"tudongnghia.com":[652],"hentaibooty.com":[654],"tvbanywherena.com":[660],"howdy.id":[661],"leechpremium.net":[665],"tourbobit.net":[666],"turbobif.com":[666],"turbobita.net":[666],"mjakmama24.pl":[669],"rajssoid.online":[670],"workink.click":[671,672],"xhadult2.com":[673,674,675,676,677,678,679,680,681],"xhvictory.com":[673,674,675,676,677,678,679,680,681],"xhwide5.com":[673,674,675,676,677,678,679,680,681],"eodev.com":[682],"10gb.vn":[684],"pomofocus.io":[689],"restegourmet.de":[690],"fm-arena.com":[692],"bailiwickexpress.com":[693,925],"drivemoe.com":[694],"dsharer.com":[694],"spontacts.com":[695],"deano.me":[696],"kickassanime.ch":[697],"treasl.com":[698],"botrix.live":[699],"fansubseries.com.br":[700],"video.pemersatu.org":[701],"ripleyfieldworktracker.com":[702],"cryptorank.io":[704,705],"indexsubtitle.cc":[707],"govexec.com":[708],"onlineweb.tools":[709],"porno-baguette.com":[710,711],"mais.sbt.com.br":[712,951],"limiteddollqjc.shop":[713],"modrinth.com":[714],"phim1080.in":[715],"popcdn.day":[716],"vidhidepre.com":[717],"upscaler.stockphotos.com":[718],"daddylivestream.com":[719],"moneycontrol.com":[720,721],"player.vidplus.pro":[722],"vidplus.pro":[723],"roblox.com":[724,970],"en-thunderscans.com":[729],"onlinesoccermanager.com":[730],"realmoasis.com":[731,732],"111movies.com":[733],"mconverter.eu":[734],"zalukaj.io":[737],"regenzi.site":[738],"trueachievements.com":[747],"truesteamachievements.com":[747],"myhentaicomics.com":[747,821],"moenime.com":[747],"tour-magazin.de":[747],"fileplanet.com":[748],"handirect.fr":[749],"coempregos.com.br":[755],"foodiesgallery.com":[755],"gputrends.net":[757],"filmizleplus.cc":[758],"www.msn.com":[759,760,761,783],"camhub.world":[762],"op.gg":[765,766],"embed.wcostream.com":[767,908],"sumax43.autos":[770],"moviediskhd.cloud":[771],"ghbrisk.com":[773],"reporterpb.com.br":[774],"bacasitus.com":[775],"katoikos.world":[775],"onlyssh.my.id":[777],"whyvpn.my.id":[777],"transfaze.com":[779],"jav.sb":[780],"vidnest.fun":[785,786],"goplay.ml":[785],"letemsvetemapplem.eu":[787,788],"1337x.fyi":[790],"download.yasir252.com":[791,792],"goodstream.one":[793],"2glho.org":[794,906],"hmt6u.com":[794,906],"l455o.com":[794,906],"xcoic.com":[794,906],"friv.com":[798,799],"bmamag.com":[800],"gradehgplus.com":[801],"kamehaus.net":[801],"crimsonscrolls.net":[807],"freegames.com":[808],"lacronicabadajoz.com":[809],"mahfda.com":[815],"dameungrrr.videoid.baby":[816],"talksport.com":[817,841,842],"xmorex.com":[818],"pics-view.com":[819],"atalantini.online":[820],"doubtnut.com":[822],"streamed.pk":[823],"youboxtv.com":[824],"softdevelopp.com":[829],"beta.plus.rtl.de":[830],"football365.com":[833],"javsub.my":[835],"9mod.com":[836],"play.1188.lv":[837],"jlaforums.com":[838,839],"maps.blitzortung.org":[840],"greeksubsmovies.me":[843],"phototrans.net":[845],"uploadvr.com":[846],"jeechallenger.com":[847],"xprivo.com":[848],"anihq.cc":[849,850],"wykop.pl":[852],"play.mercadolivre.com.br":[853,854],"playmate.to":[855],"tnlive.sk":[857],"kinob.net":[858,859],"pythonjobshq.com":[860],"indeed.com":[862],"zillow.com":[862,884],"bbc.com":[863],"gizmodo.com":[864],"arsiv.mackolik.com":[866],"wnynewsnow.com":[867],"thaiairways.com":[868,869],"hikvision.com":[870,899,904],"securegames.iwin.com":[871],"uol.com.br":[872,873,874,875],"neurotray.com":[876],"purepeople.com":[877],"vidaextra.com":[878],"prod.hydra.sophos.com":[879,902],"ioe.vn":[880,881],"reclameaqui.com.br":[882],"clickjogos.com.br":[883],"share.hntv.tv":[885,886,887,888],"hdfcfund.com":[889],"user.guancha.cn":[890,891],"tatacommunications.com":[892],"suamusica.com.br":[893,894,895],"pruefernavi.de":[896,897],"iogames.space":[900],"dukeofed.org":[901],"ebc.com.br":[903],"ridge.com":[905],"fo76db.com":[909],"yamiisoku.com":[910,911,912,913,914],"z13.web.core.windows.net":[915],"web.core.windows.net":[916],"casteloforte.com.br":[918],"centerfabril.com.br":[918],"forqueen.cz":[918],"jollibee.com.vn":[918],"up-shop.org":[918],"yairalon.com.br":[918],"msm-wroclaw.pl":[919],"aiskillsnavigator.microsoft.com":[920,921],"boston.com":[920,921],"dollargeneral.com":[920,921],"soundcloud.com":[920,921,942,962,963],"usaa.com":[920,921,922],"gamerjournalist.com":[924],"gameskinny.com":[924],"commercialobserver.com":[925],"competentedigitale.ro":[925],"muddybootsanddiamonds.com":[925],"oakvillenews.org":[925],"nookgaming.com":[926],"stresshelden-coaching.de":[926],"intercity.technology":[927],"adria.gg":[927],"badmouth1.com":[928,929,930,931,932,933],"jamaicaobserver.com":[928,929,930,931,932,933],"thatgossip.com":[928,929,930,931,932,933],"endbasic.dev":[934],"fingerprint.com":[934],"gofucker.com":[936],"beeg.porn":[936],"mangoparody.com":[937],"pandamovie.in":[937],"notebookcheck.net":[938],"otherweb.com":[939],"slant.co":[943],"middletownpress.com":[944],"nhregister.com":[944],"columbian.com":[945],"microsoft.com":[946,947],"msn.com":[946],"redis.io":[952],"galaxus.de":[953],"terra.com.br":[954],"trendyol.com":[956,957],"trendyol-milla.com":[956,957],"4game.com":[958,959],"shutterstock.com":[960,961],"natgeotv.com":[964,965],"preisjaeger.at":[966],"pelando.com.br":[967],"broomfieldenterprise.com":[968],"coloradodaily.com":[968],"excelsiorcalifornia.com":[968],"journal-advocate.com":[968],"marinij.com":[968],"mcall.com":[968],"mendocinobeacon.com":[968],"discord.com":[969],"deviantart.com":[972],"archive.fo":[973],"climaaovivo.com.br":[974],"igniteseurope.com":[975]},"not":{"dev.fingerprint.com":[934],"docs.fingerprint.com":[934]}});
