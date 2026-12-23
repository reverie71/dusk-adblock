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
})({"fixes":[["answerFetch","adsbygoogle"],["stopEval"],["stopOnRead","__eiPb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","LieDetector"],["stopOnRead","newcontent"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["stopScript","setTimeout","admc"],["removeText","script","fundingChoicesCalled"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopScript","$","window.open"],["stopWindows"],["stopOnRead","SBMGlobal.run.gramCallback"],["stopListener","load","(!i)"],["answerXhr","googlesyndication"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Adcash"],["removeText","script","/adbl/i"],["stopListener","","_0x"],["stopListener","","Adblock"],["stopOnWrite","Adcash"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["set","flashvars.adv_pre_src",""],["set","page_params.holiday_promo","true"],["stopOnWrite","ads_priv"],["stopOnRead","document.dispatchEvent"],["stopOnRead","adBlockDetected"],["stopOnWrite","t4PP"],["stopOnRead","document.createElement"],["removeAttribute","href|target","a[href=\"https://imgprime.com/view.php\"][target=\"_blank\"]","complete"],["noPopAds"],["fastTimeout"],["stopOnRead","AaDetector"],["stopScript","ExoLoader"],["stopScript","puShown","/doOpen|popundr/"],["removeText","script","window.open"],["stopOnRead","btoa"],["set","blockAdBlock","true"],["stopOnWrite","__htapop"],["stopScript","document.createElement","script"],["set","flashvars.adv_pre_vast",""],["stopListener","getexoloader"],["stopOnRead","oms.ads_detect"],["stopOnRead","hasAdBlock"],["stopListener","","pop"],["stopOnRead","popns"],["stopOnStack","navigator.userAgent","pushiserve"],["stopListener","load","creativeLoaded-"],["stopAnimation","exoframe"],["stopListener","/^load[A-Za-z]{12,}/"],["stopOnStack","document.createElement","rollexzone"],["stopTimeout","tick","1000"],["set","registerLazyExo","noopFunc"],["set","can_run_ads","true"],["stopTimeout","test","0"],["set","adblock","false"],["stopTimeout","checkPub","6000"],["set","console.clear","undefined"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopListener","","_blank"],["stopOnRead","ExoLoader.addZone"],["set","isAdBlockActive","false"],["stopEvalIf","replace"],["set","$.magnificPopup.open","noopFunc"],["stopOnRead","console.clear"],["stopScript","document.getElementById","undefined"],["stopOnWrite","stagedPopUnder"],["fastInterval","clearInterval"],["stopTimeout","document.querySelector","5000"],["stopOnRead","exoJsPop101"],["set","adblockSuspected","false"],["set","cRAds","false"],["stopScript","document.querySelectorAll","popMagic"],["stopListener","load","adb"],["stopOnRead","__Y"],["stopOnRead","document.createEvent"],["stopOnWrite","ShowAdbblock"],["stopTimeout","style"],["stopEvalIf","ExoLoader"],["set","flashvars.adv_pause_html",""],["stopScript","btoa","BOOTLOADER_LOADED"],["stopTimeout","nextFunction","2000"],["stopListener","load","nextFunction"],["stopOnWrite","smrtSB"],["stopWindows","_blank"],["stopListener","","history.go"],["stopOnRead","dataPopUnder"],["stopScript","is_noadblock","window.location"],["stopListener","load","hblocked"],["stopScript","$","AdBlockUtil"],["set","showAds","true"],["answerFetch","googlesyndication"],["stopTimeout","css_class.show"],["stopOnWrite","adBlockDetected"],["stopListener","DOMContentLoaded","adlinkfly"],["stopTimeout","updato-overlay","500"],["stopTimeout","innerText","2000"],["stopOnRead","SmartWallSDK"],["removeJson","*","*.adserverDomain"],["stopScript","JSON.parse","atob"],["answerXhr","/doubleclick|googlesyndication/"],["set","blockAdBlock","noopFunc"],["stopOnRead","registerSlideshowAd"],["stopTimeout","()","50"],["stopOnRead","mm"],["answerFetch","method:HEAD"],["stopListener","","0x"],["stopOnRead","_0xbeb9"],["fastInterval","","1800"],["stopScript","$","azar"],["stopOnRead","jsPopunder"],["stopListener","/^(?:click|mousedown)$/","_0x"],["stopOnRead","Aloader.serve"],["set","sp_ad","true"],["stopOnRead","app_vars.force_disable_adblock"],["stopListener","click","pop_under"],["stopTimeout","location.href","500"],["set","CaptchmeState.adb","undefined"],["stopScript","$","open"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","googletag"],["stopOnRead","performance"],["stopOnWrite","getIfc"],["stopTimeout","_0x"],["set","adblockcheck","false"],["stopWindows","!bergblock","10"],["set","_pop","noopFunc"],["stopTimeout","n.trigger","1"],["set","CnnXt.Event.fire","noopFunc"],["stopScript","document.getElementById","ads"],["answerXhr","method:HEAD"],["stopOnRead","encodeURIComponent"],["set","frg","1"],["stopTimeout","adblock"],["set","ads","true"],["stopOnWrite","KillAdBlock"],["stopListener","click","read_cookie"],["stopScript","eval","replace"],["stopOnWrite","checkAdBlocker"],["stopListener","","midRoll"],["stopOnRead","Debugger"],["stopTimeout","warning","100"],["set","VMG.Components.Adblock","false"],["stopOnRead","isAdEnabled"],["stopTimeout","Adblock"],["stopScript","crakPopInParams"],["stopScript","onload","onclick"],["stopOnRead","console.log"],["set","hasPoped","true"],["stopOnStack","Math.round","inlineScript"],["set","jQuery.adblock","false"],["stopScript","document.getElementById","blocker_div"],["stopOnRead","checkAdblock"],["stopTimeout","google_jobrunner"],["answerFetch","ads"],["answerFetch","doubleclick","length:10","{\"type\":\"cors\"}"],["stopTimeout","null","4000"],["stopListener","load","showModal"],["stopScript","addEventListener","nextFunction"],["stopTimeout","()","2500"],["removeText","script","FingerprintJS"],["set","gadb","false"],["stopTimeout","showPopup"],["set","checkadBlock","noopFunc"],["stopScript","document.getElementsByTagName","script"],["stopTimeout","window.open"],["stopTimeout","innerHTML"],["stopListener","load","autoRecov"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["stopOnWrite","Ha"],["stopOnWrite","spot"],["set","flashvars.popunder_url",""],["stopOnRead","decodeURIComponent"],["answerXhr","ads"],["fastInterval","clearInterval","*"],["set","is_adblocked","false"],["stopOnRead","XMLHttpRequest"],["stopOnRead","localStorage"],["stopScript","document.documentElement","break;case $."],["stopWindows","adblock","1","obj"],["answerFetch","ujsmediatags method:HEAD"],["set","adsAreBlocked","false"],["stopScript","document.oncontextmenu"],["stopScript","document.onmousedown"],["stopScript","document.onkeydown"],["stopTimeout","ai_adb"],["stopOnRead","pa"],["stopOnRead","checkAds"],["stopTimeout","displayCookieWallBanner"],["stopScript","atob","encodeURIComponent"],["answerXhr","svonm"],["answerXhr","/\\/VisitorAPI\\.js|\\/AppMeasurement\\.js/"],["stopTimeout","Math.round","1000"],["set","count","0"],["set","LoadThisScript","true"],["stopOnRead","Popunder"],["stopOnRead","initPu"],["noBlockAdBlock"],["set","pop_target","null"],["set","$easyadvtblock","false"],["stopOnRead","popunder"],["stopScript","document.getElementById","send"],["stopScript","document.addEventListener","nextFunction"],["stopWindows","/^/","1"],["stopInterval","visibility","1000"],["stopOnRead","aclib"],["stopEvalIf","tmohentai"],["stopOnWrite","ai_adb_overlay"],["set","Advertisement","1"],["stopEvalIf","ads"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["stopOnWrite","popup_ads"],["stopOnRead","scriptwz_url"],["stopScript","Math.random","Exoloader"],["stopTimeout","offsetWidth"],["stopScript","jQuery","undefined"],["stopScript","document.getElementById","for-variations"],["stopOnRead","pwparams"],["stopOnRead","detectAdBlock"],["stopOnRead","adsBlocked"],["stopOnRead","Base64"],["answerFetch","google"],["stopOnRead","parcelRequire"],["stopListener","popstate"],["stopScript","adver"],["set","canRunAds","true"],["stopOnWrite","mdp_deblocker"],["stopTimeout","","1"],["stopScript","$","modal"],["removeText","script","ExoLoader"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopListener","","checkTarget"],["stopTimeout","blocker"],["stopOnRead","b2a"],["set","blockAdBlock","trueFunc"],["stopTimeout","bait"],["removeText","script","adblock"],["stopScript","jQuery","adblocker"],["stopScript","$","Math.random"],["set","ezstandalone.enabled","true"],["replaceText","script","/'globalConfig':.*?\",\\s};var exportz/s","};var exportz"],["set","foundation.adPlayer.bitmovin","{}"],["removeJson","adReinsertion"],["set","Object.prototype.adReinsertion.homad.enabled","false"],["stopScript","$","detected"],["stopListener","DOMContentLoaded","scriptwz_url"],["set","go_popup","{}"],["stopScript","$","offsetHeight"],["set","noBlocker","true"],["set","adsbygoogle","null"],["stopScript","document.createElement","adblock"],["stopScript","globalThis","break;case"],["stopOnRead","penci_adlbock"],["stopOnRead","onload"],["removeText","script","popUnderUrl"],["removeAttribute","data-popunder-url"],["cookie","juicyads0","1","",""],["cookie","juicyads1","1","",""],["cookie","juicyads2","1","",""],["answerXhr","adsbygoogle"],["set","adsLoadable","true"],["stopRefresh"],["stopListener","","show"],["stopTimeout","0x"],["stopScript","addEventListener","google_ad_client"],["stopOnRead","mdpDeBlocker"],["stopTimeout","modal"],["stopListener","load","antiblock"],["stopScript","decodeURIComponent","ai_"],["stopTimeout","native"],["fastInterval","countdown","*","0.001"],["stopWindows","!t.me"],["stopTimeout","bADBlock"],["fastInterval","secondsLeft"],["set","adBlockDetected","null"],["stopOnRead","document.write"],["stopTimeout","alert"],["stopTimeout","ads"],["fastTimeout","","10000","0"],["set","sgpbCanRunAds","true"],["stopOnRead","pareAdblock"],["stopListener","DOMContentLoaded","script[data-domain="],["stopTimeout",".call(null)","10"],["stopTimeout",".call(null)"],["removeText","script","DisplayAcceptableAdIfAdblocked"],["stopTimeout","(null)","10"],["stopOnStack","Math","onerror"],["removeText","script","/==undefined.*body/"],["stopOnStack","Math.random","/injectedScript|blob/"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["removeText","script","popMagic"],["stopListener","click","popMagic"],["stopListener","","popMagic"],["replaceText","script","/.*adConfig.*frequency_period.*/","(async () => {const a=location.href;if(!a.includes(\"/download?link=\"))return;const b=new URL(a),c=b.searchParams.get(\"link\");try{location.assign(`${location.protocol}//${c}`)}catch(a){}} )();"],["stopScript","WebAssembly","Promise"],["stopTimeout","no-referrer-when-downgrade"],["removeText","script","/popns|\\)\\.substr/"],["stopScript","document.dispatchEvent","myEl"],["stopOnRead","ExoDetector"],["stopTimeout","/loadMomoVip|loadExo|includeSpecial/"],["stopOnStack","document.createElement","loadNeverBlock"],["stopScript","CustomEvent","ExoLoader"],["stopTimeout","appendChild"],["stopTimeout","offsetWidth","2000"],["replaceText","script","adv_","no_adv_","condition","kt_player.swf","sedCount","10"],["removeText","script",";}}};break;case $."],["stopScript","Math","zfgloaded"],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopOnStack","Math.random","/\\st\\.[a-zA-Z]*\\s/"],["stopScript","navigator","break;case $."],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["stopScript","JSON","break;case"],["stopScript","Math","zfgcodeloaded"],["removeText","script","wpadmngr.com"],["stopScript","globalThis","adserverDomain","/^data:/"],["stopScript","navigator","FingerprintJS"],["stopScript","addEventListener","HTMLAllCollection"],["stopOnStack","document.getElementsByTagName","_createCatchAllDiv"],["stopListener","/click|mouse/","[native code]","elements","document"],["set","PlayerConfig.trusted","true"],["set","PlayerConfig.config.AffiliateAdViewLevel","3"],["removeText","script","univresalP"],["stopListener","DOMContentLoaded","history.go"],["stopListener","load","puTSstrpcht"],["fastInterval","timer"],["stopWindows","!/prcf.fiyar|themes|pixsense|.jpg/"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopEvalIf","js_func_decode_base_64"],["stopScript","document.createElement","js_func_decode_base_64"],["stopEvalIf","adsbygoogle"],["stopListener","load","innerHTML"],["removeText","script","detectAdBlock"],["removeText","script","onerror"],["stopOnStack","document.getElementsByTagName","adsBlocked"],["stopOnWrite","ai_front"],["stopScript","b2a","ai_adb","/^data:/"],["removeText","script","ai_adb"],["stopListener","load","abDetectorPro"],["stopTimeout","ai_"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["removeText","script","deblocker"],["stopScript","document.createElement","admiral"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","adblockerDisabled","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","/admiral|-engaged/","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/admiral|adblockerDisabled/i","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)|adblockerDisabled/","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["removeText","script","/adblockerDisabled|\\.cmd\\.unshift|admiral/","excludes",",\\\""],["editJson",".EnableAdmiral=false"],["editJson",".ShowAds=false"],["set","gnt.x.uam","undefined","runAt","interactive"],["editJson","..admiralScriptCode"],["stopScript","admiral"],["editJson","..props.children.*[?.key==\"admiral-script\"]"],["editJson","..props.config.ad.enabled=false"],["editJson","..Admiral.isEnabled=false"],["editJson","..admiral=false"],["stopTimeout","error-report.com"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["removeText","script","/HTMLIFrameElement|JSON\\[|_contentWindow/","excludes","self.__next"],["set","loadShield","noopFunc"],["replaceArgument","Range.prototype.createContextualFragment","0","json:\"<script></script>\"","condition","html-load.com"],["set","adLight","true"],["removeText","script","adshield"],["replaceText","script","/^.+/gms","!function(){var e=Object.getOwnPropertyDescriptor(Element.prototype,\"innerHTML\").set;Object.defineProperty(Element.prototype,\"innerHTML\",{set:function(t){return t.includes(\"html-load.com\")?e.call(this,\"\"):e.call(this,t)}})}();","condition","html-load.com"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["stopTimeout","[native code]","500"],["removeText","script","adrecover.com"],["removeText","script","head.appendChild.bind"],["removeText","script","/^\\(async\\(\\)=>\\{function.{1,200}head.{1,100}\\.bind.{1,900}location\\.href.{1,100}\\}\\)\\(\\);$/"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","() => eval"],["removeText","script","/:\\[?window,/"],["removeText","script",": window,"],["removeText","script","await new Promise"],["removeText","script","&&window,"],["removeText","script","void 0||window,"],["removeText","script","void 0 || window,"],["removeText","script",").join(String.fromCharCode"],["removeText","script","\"nowprocket\""],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["editJson","..AdShield.isEnabled=false"],["editJson",".runtimeConfig.enableShieldScript=false"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["stopScript","btoa","_contentWindow"],["removeText","script","antiAdBlockerHandler"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock/i"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["stopScript","WebAssembly","atob"],["replaceResult","Array.prototype.shift","/^.+$/s","","condition","https"],["stopOnStack","HTMLElement.prototype.click","_0x"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["removeText","script","/h=decodeURIComponent|popundersPerIP|dtnoppu|adserverDomain/"],["stopScript","addEventListener","adserverDomain"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["removeText","script","/HTMLAllCollection|popundersPerIP|referrerPolicy|WebAssembly/"],["stopScript","document.write","unescape"],["removeText","script","/detect/i"],["removeText","script","popundersPerIP"],["stopScript","document.createElement","/blocker|detected/"],["removeText","script","document.getElementsByTagName"],["set","HTMLScriptElement.prototype.onerror","undefined"],["removeText","script","popup"],["removeJson","ads playerAds"],["editJson","..allowAdblock=true"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["stopListener","np.detect"],["answerFetch","googlesyndication","length:40000-60000"],["answerFetch","mode:no-cors"],["stopListener","DOMContentLoaded","adb"],["stopListener","DOMContentLoaded","adClosedTimestamp"],["removeText","script","ads"],["editJson","..adBlockerDetectorEnabled=false"],["removeText","script","/popunder/i"],["removeText","script","location.href"],["stopScript","document.addEventListener","window.open"],["stopTimeout","offsetHeight"],["stopTimeout","adbl"],["answerFetch","doubleclick"],["set","googletag._loaded_","true"],["removeText","script","/bait/i"],["local","locker_timestamp","$now$"],["stopTimeout","checkAdblockUser"],["stopListener","click","pop_"],["stopScript","RegExp","navigator.userAgent"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["stopListener","click","localStorage"],["set","appContext.adManager.context.current.adFriendly","false"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","dsanity_ad_block_vars"],["fastTimeout","downloadbtn"],["set","blockAdBlock._options.baitClass","null"],["stopListener","/^(?:click|mousedown)$/","latest!=="],["stopTimeout","showModal"],["stopScript","$","css"],["stopOnRead","detectAdBlocker"],["removeText","script","afbcea-js"],["stopOnStack","document.getElementById","adsBlocked"],["set","fuckAdBlock._options.baitClass","null"],["set","qpcheck.ads","noopFunc"],["fastInterval","counter","*"],["set","googletag._vars_","{}"],["set","googletag._loadStarted_","true"],["set","google_unique_id","1"],["set","google.javascript","{}"],["set","google.javascript.ads","{}"],["set","google_global_correlator","1"],["stopOnRead","u_cfg"],["stopInterval","debugger"],["removeText","script","visibility === 'hidden'"],["stopOnRead","adthrive.config"],["stopTimeout","ad-block-popup"],["fastInterval","countDown"],["removeText","script","/adblock|var Data.*];/"],["set","countdown","0"],["stopOnStack","Math","showModal"],["removeText","script","var Data"],["stopListener","click","open"],["stopTimeout","adsense"],["stopOnRead","document.head.appendChild"],["stopOnRead","canRunAds"],["removeAttribute","onclick","[onclick*=\"window.open\"]","stay"],["set","openWindow","noopFunc"],["stopEvalIf","show"],["stopListener","DOMContentLoaded","anchor.href"],["stopOnRead","wpsite_clickable_data"],["stopTimeout","insertBefore"],["removeJson","ssaiInfo"],["answerFetch","adsbygoogle.js"],["removeText","script","__unfair"],["stopOnRead","adBlockerDetected"],["set","DHAntiAdBlocker","true"],["stopTimeout","/out.php"],["stopEvalIf","window.open"],["stopOnRead","adp"],["stopOnRead","rexxx.swp"],["stopScript","String.fromCharCode","constructor"],["stopOnWrite","__spotSettings"],["stopScript","jQuery","length"],["stopScript","String.fromCharCode","ai_"],["stopOnRead","google_jobrunner"],["stopOnWrite","afScript"],["fastInterval","timer","1000","0.001"],["stopScript","$","test"],["stopScript","fetch","result"],["straightenLinks","a[href^=\"https://link.asiaon.top/full?api=\"][href*=\"&url=aHR0c\"]","?url -base64"],["stopInterval","daadb"],["stopScript","document.createElement","_htas"],["set","history.pushState","noopFunc"],["set","google_unique_id","6"],["answerXhr","googlesyndication","a.getAttribute(\"data-ad-client\")||\"\""],["stopInterval","!display"],["answerFetch","/nerveheels/"],["stopOnStack","$","inlineScript"],["stopOnRead","inhumanity_pop_var_name"],["stopOnRead","app_vars.please_disable_adblock"],["set","timeleft","0"],["stopOnStack","setTimeout","ads"],["set","starPop","1"],["fastTimeout","aTagChange","12000"],["stopOnStack","String.prototype.charCodeAt","https"],["set","detectBlockAds","noopFunc"],["answerFetch","analytics"],["stopTimeout","eb"],["stopOnWrite","b2a"],["removeText","script","htmls"],["fastTimeout","isScrexed","5000"],["stopListener","load","popMagic"],["stopScript","document.write"],["set","D4zz","noopFunc"],["set","Object.prototype.ads.nopreroll_","true"],["stopTimeout",").show()"],["removeText","script","popunder"],["stopScript","jQuery","No"],["stopOnStack","Math","_0x"],["set","Object.prototype.isNoAds","{}"],["fastInterval","distance"],["stopEvalIf","adblock"],["stopTimeout","site-access"],["stopScript","chAdblock"],["stopOnRead","PvVideoSlider"],["stopOnWrite","_chjeuHenj"],["stopWindows","!download"],["stopListener","/click|mousedown/","catch"],["set","AdService.info.abd","noopFunc"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["stopInterval","ads"],["fastTimeout","submit","5000"],["stopScript","navigator","popunder"],["stopScript","$","sam"],["set","pandaAdviewValidate","true"],["set","timeSec","0"],["stopEvalIf","adsBlocked"],["answerXhr","/googlesyndication|doubleclick/"],["stopOnRead","adsRedirectPopups"],["answerFetch","adsbygoogle","length:11000"],["fastTimeout","setinteracted","2000"],["removeAttribute","href",".MediaStep","stay"],["stopTimeout","null","10"],["stopOnWrite","adBlocked"],["stopScript","document.createElement","AdBlock"],["removeJson","adtech-brightline adtech-google-pal adtech-iab-om"],["stopListener","click","event.dispatch"],["stopListener","load","htmls"],["stopListener","","Math"],["removeText","script","serve"],["stopListener","DOMContentLoaded","popupurls"],["stopInterval","childNodes"],["stopScript","document.createElement","appendChild"],["stopListener","load","AdBlocker"],["set","paAddUnit","noopFunc"],["stopListener","","modal"],["stopEvalIf","interactionCount"],["replaceArgument","document.querySelector","0","noopFunc","condition","adblock"],["stopScript","document.createElement","adsBlocked"],["cookie","unlock_chapter_guest","1","",""],["replaceArgument","String.prototype.includes","0","json:\"\"","condition","unlock"],["answerXhr","adswizz.com"],["stopTimeout","keepChecking"],["stopScript","document.onkeypress"],["removeText","script","/ConsoleBan|alert|AdBlocker/"],["stopOnRead","antiAdBlockerHandler"],["removeAttribute","style","[style*=\"background-image: url\"]","stay"],["removeAttribute","href","[href*=\"click?\"]","stay"],["removeText","script","/AdTop|customElements/"],["answerFetch","/freychang|passback|popunder|tag|banquetunarmedgrater/"],["cookie","visits","1","",""],["stopTimeout","myTestAd"],["stopListener","","AdB"],["stopTimeout","open"],["stopTimeout","Delay"],["set","Cookiebot","noopFunc"],["stopCall","eval","\"adsBlocked\""],["stopOnStack","document.addEventListener","litespeed"],["removeFromPlaylist","/#EXT-X-DISCONTINUITY.{1,100}#EXT-X-DISCONTINUITY/gm","mixed.m3u8"],["stopWindows","?"],["fastInterval","downloadToken"],["fastInterval","consoleLoaded?clearInterval"],["stopTimeout","/salesPopup|mira-snackbar/"],["stopScript","document.createElement","window.open"],["stopScript","$","blockAdBlock"],["fastInterval","current-=1","*","0.001"],["editJsonInXhr",".access=true","propsToMatch","/no_ads/config"],["set","chp_adblock_browser","noopFunc"],["stopListener","DOMContentLoaded",".clientHeight"],["removeAttribute","onload","[onload^=\"window.open\"]"],["removeAttribute","onclick","button[onclick^=\"window.open\"]"],["set","googletag","true"],["stopOnWrite","pbjs"],["set","tOS2","150"],["fastInterval","_0x","*","0.001"],["removeText","script","adb"],["stopOnStack","Error","/stackDepth:1\\s/"],["removeText","#text","関連動画"],["stopTimeout","chkADB"],["stopTimeout","onDetected"],["removeText","script","navigator.brave"],["set","setTimer","0"],["stopListener","DOMContentLoaded","daadb_get_data_fetch"],["set","penci_adlbock.ad_blocker_detector","0"],["stopTimeout","siteAccessPopup"],["removeText","script","closeAd"],["set","Object.prototype.adblockDetector","noopFunc"],["stopTimeout","biteDisplay"],["set","blext","true"],["set","S_Popup","10"],["stopOnWrite","counter"],["stopScript","document.querySelector","adblock"],["removeText","script","ad blocker"],["stopScript","jQuery","popupAt"],["set","document.hasFocus","trueFunc"],["removeText","script","AdBlockEnabled"],["removeText","script","/$.*(css|oncontextmenu)/"],["removeText","script","/ads?Block/i"],["stopOnRead","aab"],["replaceText","script","(hasBlocker)","(false)"],["answerFetch","/adsbygoogle|doubleclick/"],["local","email","true"],["set","powerAPITag","emptyObj"],["replaceText","script","/(function downloadHD\\(obj\\) {)[\\s\\S]*?(datahref.*)[\\s\\S]*?(window.location.href = datahref;)[\\s\\S]*/","$1$2$3}"],["stopOnRead","atob"],["click",["#no-thanks-btn"]],["click",["button[data-test=\"watch-ad-button\"]"]],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\":\"cors\"}"],["stopTimeout","removeChild"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["stopTimeout","trigger","0"],["removeText","script","/detectedAdblock|DevTools/"],["set","detectedAdblock","noopFunc"],["answerFetch","/googlesyndication|googletagservices/"],["set","DisableDevtool","noopFunc"],["stopOnStack","document.addEventListener","blocker"],["stopTimeout","readyWait"],["answerXhr","adsbygoogle","length:10"],["fastInterval","invoke","1000"],["fastTimeout","countdown","*"],["stopTimeout","getComputedStyle","2000"],["stopScript","$","load_banner"],["stopListener","load","doTest"],["stopOnRead","showada"],["stopTimeout","detectAdBlocker"],["stopScript","jQuery","this"],["stopEvalIf","shift"],["removeText","script","antiAdBlock"],["stopOnRead","popUrl"],["setAttribute","iframe#pmt-smart-frame[src=\"about:blank\"][data-pmt-player-src^=\"http\"]","src","[data-pmt-player-src]"],["stopScript","jQuery","ad-block"],["stopScript","document.readyState","mdpDeblocker"],["stopTimeout","...","300"],["stopTimeout","/\\{[a-z]\\(!0\\)\\}/"],["stopListener","DOMContentLoaded","canRedirect"],["removeText","script","catch"],["set","GEMG.GPT.Interstitial","noopFunc"],["removeText","script","adblocker"],["cookie","dscl","1","",""],["cookie","ppndr","1","",""],["replaceInXhr","/#EXTINF:[^\\n]+\\n[^\\n]+?\\/preroll\\/[^\\n]+/gms","",".m3u8"],["stopOnStack","document.getElementById","/(?=^(?!.*(orchestrate|cloudflare)))/"],["removeText","h2","/creeperhost/i"],["removeFromPlaylist","/^\\w{11}[1-9]\\d+\\.ts/",".m3u8"],["stopOnWrite","detectedAdblock"],["stopWindows","!vidhidepre.com"],["removeJson","placements.processingFile"],["removeText","script","/adserverDomain|\\);break;case /"],["removeText","script","initializeInterstitial"],["session","adViewed","true"],["removeText","script","adetect"],["set","Object.prototype.adUrl"],["replaceText","script","playVideo();","loadEmbedVideo();"],["removeJson","sorts.[].recommendationList.[-].contentMetadata.EncryptedAdTrackingData"],["removeText","script","mdpDeblocker"],["stopInterval","pop"],["fastTimeout","","10000","0.001"],["replaceText","script","/\\$\\(['\"]\\.play-overlay['\"]\\)\\.click.+/s","document.getElementById(\"mainvideo\").src=srclink;player.currentTrack=0;})})","condition","srclink"],["set","Element.prototype.closest","falseFunc"],["stopTimeout","getComputedStyle(testAd)"],["set","adBlockerDetected","false"],["stopListener","click","openPopupForChapter"],["stopOnRead","Object.prototype.popupOpened"],["stopScript","clearTimeout","popundersPerIP"],["set","abd","{}"],["set","checkerimg","noopFunc"],["stopScript","setTimeout","document.getElementById"],["replaceText","script","(self.__next_f=","[\"timeupdate\",\"durationchange\",\"ended\",\"enterpictureinpicture\",\"leavepictureinpicture\",\"loadeddata\",\"loadedmetadata\",\"loadstart\",\"pause\",\"play\",\"playing\",\"ratechange\",\"resize\",\"seeked\",\"seeking\",\"suspend\",\"volumechange\",\"waiting\"].forEach((e=>{window.addEventListener(e,(()=>{const e=document.getElementById(\"player\"),t=document.querySelector(\".plyr__time\");e.src.startsWith(\"https://i.imgur.com\")&&\"none\"===window.getComputedStyle(t).display&&(e.src=\"https://cdn.plyr.io/static/blank.mp4\",e.paused&&e.plyr.play())}))}));(self.__next_f=","sedCount","1"],["removeText","script","/_0x|brave|onerror/"],["replaceText","script","/  function [a-zA-Z]{1,2}\\([a-zA-Z]{1,2},[a-zA-Z]{1,2}\\).*?\\(\\)\\{return [a-zA-Z]{1,2}\\;\\}\\;return [a-zA-Z]{1,2}\\(\\)\\;\\}/"],["stopTimeout",".adv-"],["replaceResult","atob",".length === 0",".length === 31"],["replaceText","script","/\\}\\)\\;\\s+\\(function\\(\\)\\{var .*?\\)\\;\\}\\)\\(\\)\\;\\s+\\$\\(\\\"\\#reportChapte/","}); $(\"#reportChapte"],["replaceResult","atob","window.matchMedia('(display-mode: standalone)').matches","true"],["stopElementCall","HTMLAnchorElement.prototype.click","a[target=\"_blank\"][style]"],["stopListener","click","/adsActive|POPUNDER/i"],["set","window.navigator.brave","undefined"],["set","flashvars.mlogo",""],["stopScript","showTav"],["removeText","script","kmtAdsData"],["stopOnWrite","showADBOverlay"],["answerXhr","outbrain.com","outbrain"],["answerXhr","s4.cdnpc.net/front/css/style.min.css","slider--features"],["answerXhr","s4.cdnpc.net/vite-bundle/main.css","data-v-d23a26c8"],["answerXhr","cdn.taboola.com/libtrc/san1go-network/loader.js","feOffset"],["stopTimeout","hasAdblock"],["answerXhr","taboola"],["local","adWatched","true"],["replaceText","script","/(function reklamla\\([^)]+\\) {)/","$1rekgecyen(0);"],["stopOnWrite","window.onload"],["removeJsonInFetch","configs.*.properties.componentConfigs.slideshowConfigs.*.interstitialNativeAds","","propsToMatch","url:/config"],["removeJsonInFetch","*","list.[].link.kicker","propsToMatch","/content/v1/cms/api/amp/Document"],["removeJsonInFetch","properties.tiles.[-].isAd","","propsToMatch","/mestripewc/default/config"],["stopTimeout","visibility","2000"],["set","openPop","noopFunc"],["removeText","script","/key in document|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopOnWrite","lifeOnwer"],["stopTimeout","adblock","2000"],["removeCookies","PHPSESSID"],["answerXhr","cloudflareinsights"],["stopCall","DOMTokenList.prototype.add","\"-\""],["cookie","lastClicked","9999999999999"],["stopScript","document.createElement","warning"],["removeText","script","ads-blocked"],["removeText","script","#adbd"],["set","showModal","noopFunc"],["removeText","script","AdBl"],["set","flashvars.mlogo_link",""],["set","flashvars.logo_text",""],["stopScript","document.querySelector","akadb"],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\": \"cors\"}"],["fastTimeout","remaining","","0.02"],["stopScript","document.write","insertAd"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopWindows","!/^\\/|_self|alexsports|nativesurge/"],["answerFetch","googlesyndication","method:HEAD mode:no-cors"],["removeCookies","videoPlayedNumber"],["removeJson","*","rot_url"],["removeJson","*","pop_type"],["removeText","script","videoList"],["answerFetch","/rekaa"],["stopOnStack","atob","/HTMLDocument|blob/"],["replaceText","script","window.location.replace(urlRandom);",""],["replaceText","script","isVipUser = false","isVipUser = true"],["stopWindows","/go/out"],["set","adbon","0"],["stopWindows","/^ [-\\d]/"],["local","superberb_disable","1"],["local","superberb_disable_date","$now$"],["stopListener","DOMContentLoaded","Visibility"],["stopTimeout","Visibility"],["removeText","script","advanced_ads_check_adblocker"],["set","uas","[]"],["answerFetch","widgets.outbrain.com"],["editJsonInFetch",".ads={\"movie\":false,\"series\":false,\"episode\":false,\"comments\":false,\"preroll\":false}","propsToMatch","/settings"],["editJsonInFetch",".preroll.ad","","propsToMatch","/play"],["editJsonInFetch",".preroll.countdownSec=0","propsToMatch","/play"],["fastTimeout","()=>j(e=>e-1)","*"],["stopTimeout","start"],["stopScript","document.addEventListener","adblock"],["stopTimeout","moneyDetect"],["stopTimeout","sub"],["stopTimeout","/createElement|addEventListener|clientHeight/"],["stopWindows",".php"],["stopEvalIf","/adblock/i"],["stopTimeout","testAd"],["stopListener","DOMContentLoaded","setInterval"],["set","__aab_init","true"],["stopListener","popstate","window.location.href"],["set","appState.features.enableAdBlockerDetection","false"],["removeText","script","AD_URL"],["stopWindows","/pop?"],["stopListener","click","link.click"],["stopTimeout","doubleclick"],["stopScript","addEventListener","fallback"],["local","student_id","$remove$"],["replaceText","script",":{content:","no:{content:"],["removeText","script",".offsetHeight"],["set","clicked","2"],["removeText","script","\"hidden\""],["stopTimeout","","3200-"],["stopTimeout","location.href","5000"],["stopOnStack","Promise.all","imageProbe"],["stopEvalIf","Adblock"],["answerXhr","ad-ipd"],["answerXhr","smartclip"],["stopWindows","maddenwiped"],["removeText","script","/_0x|'innerHTML'/"],["stopInterval","getComputedStyle"],["stopOnRead","juicy_tags"],["fastTimeout","timeLeft--","*"],["removeJsonInXhr","source.ads","","propsToMatch","/player"],["addHtml","head","<div id=\"Googadsenseref\"></div>"],["answerXhr","googlesyndication","length:1000-1010"],["stopTimeout","Advert"],["removeText","script","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"],["stopTimeout","()=>","1000"],["set","gsmAccessGate","noopFunc"],["removeText","script","/adblock|simgad|publishertag|ad-banner|getcomputedstyle|offsetheight/i"],["removeText","script","!adsbygoogle.loaded"],["set","poseidonAdBootstrap.freestarReady","true"],["replaceArgument","String.prototype.startsWith","0","json:\"/\"","condition","/^\\/contact-us\\/$/"],["removeJson","sponsored_ads"],["removeText","script","_blank","includes","window.open"],["removeText","#text","/Adblock/i"],["answerFetch","client=ca-pub-"],["spoofStyle",".pub-slot-wrapper","visibility","visible","top","0px"],["editJsonInFetch","$..durationInSeconds=0","propsToMatch","-ssai-vod-"],["removeXml","Period:has(> EventStream[schemeIdUri=\"urn:sva:advertising-wg:ad-id-signaling\"])","/dash"],["stopTimeout","/getComputedStyle|offsetHeight/"],["removeText","script","shown_at"],["replaceText","script","/AdblockDialogContainer/i"],["editJson",".vast=0"],["editJson",".prerolls=0"],["replaceArgument","Promise","0","noopFunc","condition","onerror"],["removeText","script","guard"],["set","checkJuicyPopBlocked","noopFunc"],["stopWindows","!comix."],["removeText","script","puURL"],["set","Object.prototype.allow_adblock","true"],["set","Object.prototype.settings","emptyObj"],["removeJsonInFetch","data.settings"],["removeJson","stream.ads"],["set","document.hidden","false"],["fastInterval","/.?/","*","0.02"],["replaceText","script","/false;/gm","true;","condition","isSubscribed"],["replaceText","script","('t_modal')","('go_d2')"],["replaceText","script","/android/gi","false","stay","1"],["fastInterval","counter","*","0.02"],["fastTimeout","getlink","*","0.001"],["fastInterval","/.?/","*","0.001"],["removeText","script","/DName|#iframe_id|AdscoreSignatureLoaded/"],["removeJson","web_share_ads_adsterra_config wap_short_link_middle_page_ad wap_short_link_middle_page_show_time data.ads_cpm_info"],["fastTimeout","value","*"],["replaceText","script","/func.*justDetect.*warnarea.*?;/gm"],["removeText","script","getComputedStyle(el"],["replaceText","script","/\\d{4}/gms","10"],["replaceText","script","2000);","10);"],["stopTimeout","documentElement.innerHTML"],["answerFetch","doubleclick","","{\"type\": \"opaque\"}"],["replaceText","script","/^([^{])/","document.addEventListener('DOMContentLoaded',()=>{const i=document.createElement('iframe');i.style='height:0;width:0;border:0';i.id='aswift_0';document.body.appendChild(i);i.focus();const f=document.createElement('div');f.id='9JJFp';document.body.appendChild(f);});$1","sedCount","2"],["answerFetch","/adoto|\\/ads\\/js/"],["stopListener","load","bypass"],["replaceResult","decodeURIComponent","Math.random() <= 0.15","false"],["cookie","__gads","1","",""],["stopOnStack","navigator.userAgent","checkBrowser"],["stopOnRead","bypass_url"],["stopCall","Element.prototype.getAttribute","\"data-adblock\"","prevent"],["replaceText","script","timeLeft = duration","timeLeft = 1"],["stopEvalIf","ppu"],["removeText","script","/aclib|break;|zoneNativeSett/"],["stopWindows","","5"],["fastTimeout","/.?/","*","0.001"],["click",["1000","#next-timer-btn > .btn-success","600","#mid-progress-wrapper > .btn-success","1300","#final-nextbutton"],"3500"],["click",["#next-link-wrapper > .btn-success"],"","1600"],["stopOnStack","fetch","http"],["stopListener","click","rel"],["replaceText","script","/element\\.contains\\(document\\.activeElement\\)|document\\.hidden && !timeCounted/g","true"],["set","sensorsDataAnalytic201505","{}"],["replaceText","script","window.location.href","temp","includes","linkToOpen"],["set","detectedAdblock","undefined"],["stopListener","click","adForm"],["removeText","script","dummy"],["stopScript","atob","charCodeAt"],["replaceText","script","900","100"],["removeText","script","ctrlKey"],["stopScript","JSON.parse","document.head.appendChild"],["stopWindows","zigi_tag_id"],["replaceText","script","/kiwi|firefox/","false","stay","1"],["replaceText","script","isFirefox || isKiwi || !isChrome","false","stay","1"],["answerXhr","google","length:10"],["replaceText","script","/2000|1000/","10"],["replaceText","script","/10;|6;/","1;","condition","progress"],["removeText","script","/delete win/"],["replaceText","script","isProcessing = true;","redirectUser();"],["replaceArgument","document.getElementById","0","json:\"header\"","condition","/ad-chk|aads-frame/"],["removeText","script","\"+\"","excludes","/self\\.__next|recaptcha|document|window|const|var|let/"],["stopInnerHtml","script","!/document|window|const|var|let/"],["stopScript","RegExp.prototype.exec.constructor","\"+\""],["stopScript","Function.prototype.constructor","\"+\""],["stopOnStack","document.addEventListener","anonymous@https"],["stopOnStack","Document.prototype.addEventListener.call","anonymous@https"],["set","HTMLElement.prototype.click.call","noopFunc"],["set","HTMLElement.prototype.click.apply","noopFunc"],["stopListener","click","/document.createElement|window.open/"],["stopWindows",".cfd"],["removeText","script","/\"\\+\"g|\"\\+\"'a|self\\.__next.*?,typeof document|self\\.__next&&|\\|\\|self\\.__next,\\(|\\(\"\\+\"t|'\\+'F|0\\|\\|window|\\}\\)\\(\\),typeof|'\\+'s|this\\['F.*\\('\\+'\"|\\)\\)\"'\\)\\(\\);\\(\\(\\)\\=>|\\('\\+'\"|\\}\\)\\(\\);window\\|\\||\",\"[^\"]+\":(?:\"[^\"]*\"|-?\\d+)(?:,\"[^\"]+\":(?:\"[^\"]*\"|-?\\d+)){2","}\\};/g","excludes","/^self\\.__next_f\\.push/"],["stopListener","click","/isTrusted|defaultPrevented|ctrlKey|metaKey|shiftKey|altKey|:getAttribute|tagName/","elements","document"],["removeText","script","/charCodeAt\\(i\\)\\s*-\\s*1\\s*-\\s*i\\s*%\\s*3/"],["stopListener","","(ev)"],["stopListener","click","run(e)"],["stopOnWrite","onclick"],["stopOnWrite","onmousedown"],["stopElementCall","HTMLAnchorElement.prototype.dispatchEvent","a[target], a[target][style*=\"display: none;\"]"],["stopCall","EventTarget.prototype.dispatchEvent","click|mousedown|pointerdown|touchstart","prevent"],["sameInFrames","Element.prototype.appendChild"],["stopCall","Node.prototype.appendChild","/^https:\\/\\/admediacore\\.com\\//","abort"],["stopCall","Node.prototype.insertBefore","/^https:\\/\\/admediacore\\.com\\//","abort"],["set","Event.prototype.ctrlKey","true"],["set","Event.prototype.isTrusted","false"],["removeText","script","/pushState[\\s\\S]+popstate/"],["stopOnRead","Keen"],["set","Object.prototype.adService.initialize","noopFunc"],["set","DD_RUM.addAction","noopFunc"],["set","dvtag.getTargeting","trueFunc"],["set","ga","noopFunc"],["answerFetch","marmalade"],["set","AdmostClient","{}"],["setAttribute",":is(.watch-on-link-logo, li.post) img.ezlazyload[src^=\"data:image\"][data-ezsrc]","src","[data-ezsrc]"],["set","dcsMultiTrack","noopFunc"],["set","urlStrArray","noopFunc"],["set","pa","{}"],["answerXhr","/gtm.js"],["set","YT.ImaManager","noopFunc"],["set","UOLPD","{}"],["set","UOLPD.dataLayer","{}"],["set","__configuredDFPTags","{}"],["fastTimeout","/EzoIvent|TDELAY/","5000"],["replaceArgument","document.querySelector","0","{\"value\": \".ad-placement-interstitial\"}","condition",".easyAdsBox"],["set","hasAdblocker","true"],["set","Sentry","{}"],["set","fingerprint","{}"],["set","fingerprint.getCookie","noopFunc"],["replaceText","script","!function","setTimeout((()=>{document.querySelectorAll(\"a[href]\").forEach((e=>{Object.keys(e).forEach((t=>{t.startsWith(\"__reactProps\")&&\"function\"==typeof e[t].onClick&&e[t].onClick.toString().includes(\"preventDefault\")&&(e[t].onClick=void 0)}))}))}),3e3);!function"],["set","ShowRewards","noopFunc"],["set","DD_RUM.addError","noopFunc"],["set","sensorsDataAnalytic201505.init","noopFunc"],["set","sensorsDataAnalytic201505.quick","noopFunc"],["set","sensorsDataAnalytic201505.track","noopFunc"],["set","smartech","noopFunc"],["set","sensors","{}"],["set","sensors.init","noopFunc"],["set","_vwo_code","{}"],["set","gtag","noopFunc"],["set","_taboola","{}"],["set","_taboola.push","noopFunc"],["set","elasticApm","{}"],["set","elasticApm.init","noopFunc"],["set","Object.prototype.shouldExpectGoogleCMP","false"],["set","pa.sendEvent","noopFunc"],["set","ramp","undefined"],["stopListener","click","","elements",".dropdown-menu a[href]"],["set","Sentry.addBreadcrumb","noopFunc"],["set","executaGoogleAnalytics3","noopFunc"],["set","pa.getVisitorId","noopFunc"],["set","baMet.register","noopFunc"],["set","googleAnalytics","noopFunc"],["stopScript","Math.random","parseInt(localStorage['\\x"],["stopTimeout",".offsetHeight>0"],["removeText","script","/google_jobrunner|AdBlock|pubadx|embed\\.html/i"],["replaceText","script","/ ads\\.map[\\S\\s\\n]+?join\\(''\\)/"],["stopListener","DOMContentLoaded","fullscreenEnabled"],["stopListener","beforeunload","/[Ww]orker/"],["stopScript","fetch","_0x","/^data:/"],["stopScript","WebSocket","event.data"],["stopEvalIf","_0x"],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["cookieAndReload","GPC","1","",""],["stopScript","setTimeout","succeedscene.com"],["stopScript","document.getElementsByTagName",".pubads"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["removeText","script","\"v4ac1eiZr0\""],["stopOnWrite","tmx_profiling_started"],["removeText","script","/join\\(\\'\\'\\)/"],["removeText","script","api.dataunlocker.com"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["answerXhr","method:POST"],["straightenLinks","a[href^=\"https://click.linksynergy.com/\"][href*=\"link?id=\"][href*=\"&murl=http\"]","?murl"],["straightenLinks","a[href^=\"/vp/player/to/?u=http\"], a[href^=\"/vp/download/goto/?u=http\"]","?u"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"ued=http\"]","?ued"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"p=http\"]","?p"],["straightenLinks","body a[href^=\"https://gate.sc\"][href*=\"?url=http\"]","?url"],["replaceArgument","HTMLAnchorElement.prototype.getAttribute","0","json:\"class\"","condition","data-direct-ad"],["removeCookies","realm.cookiesAndJavascript"],["removeCookies","/^blaize_/","when","scroll keydown"],["removeCookies","MicrosoftApplicationsTelemetryDeviceId","when","scroll keydown"],["cookie","MicrosoftApplicationsTelemetryDeviceId","","0"],["removeCookies","kt_ips"],["removeCookies","/^(_pc|cX_)/","when","scroll keydown"],["removeCookies","/ana_client_session_id|wshh_uid/"],["local","youbora.youboraDeviceUUID","$remove$"],["removeCookies","rdsTracking","when","scroll keydown"],["removeCookies","/^\\.(b|s|xp|ub\\.)id/","when","scroll keydown"],["removeCookies","X-XAct-ID"],["removeCookies","/_pk_id|hk01_annonymous_id/","when","scroll keydown"],["set","process","{}"],["set","process.env","{}"],["cookie","trk","","0","","domain",".4game.com"],["local","/fingerprint|trackingEvents/","$remove$"],["removeCookies","/sstk_anonymous_id|htjs_anonymous_id/","when","scroll keydown"],["local","/htjs_|stck_|statsig/","$remove$"],["removeCookies","/sc_anonymous_id|sc_tracking_anonymous_id/","when","scroll keydown"],["local","/sc_tracking_anonymous_id|statsig/","$remove$"],["answerXhr","/VisitorAPI|AppMeasurement/"],["set","Visitor","{}"],["straightenLinks","a[href*=\"https://www.preisjaeger.at/visit/\"][title^=\"https://\"]","[title]"],["straightenLinks","a[href*=\"https://www.pelando.com.br/api/redirect?url=\"]","?url"],["session","nxt_is_incognito","false"],["answerXhr","discord.com/api/v9/science"],["straightenLinks","a[href^=\"https://cts.businesswire.com/ct/CT?\"][href*=\"url=http\"]","?url"],["stopInterval","blogherads"],["stopOnStack","Math.sqrt","update"],["stopInterval","fetch"],["stopInterval","location.reload"],["answerXhr","igniteseurope.com/stats/"],["answerFetch","litix.io"],["answerXhr","brightline.tv"]],"sites":{"updateroj24.com":[0],"weights.com":[0],"technicalline.store":[0],"watchmygf.me":[1,15,38,79],"1xxx-tube.com":[1,128],"freemomstube.com":[1,128],"gofetishsex.com":[1,128],"picbaron.com":[1,15,30,34,310],"latribunadelpaisvasco.com":[1,109],"fc.lc":[1,36,42,130,219,220,888],"arcadepunks.com":[1,270,353],"xxxtubedot.com":[1,128],"maturewomenfucks.com":[1,128],"do-xxx.com":[1,128],"dotfreesex.com":[1,128],"easymilftube.net":[1,128],"electsex.com":[1,128],"milfpussy-sex.com":[1,128],"nicexxxtube.com":[1,128],"bigtitsporn-tube.com":[1,128],"badgehungry.com":[2],"cornerstoneconfessions.com":[2],"libramemoria.com":[2],"lovegrowswild.com":[2],"blwideas.com":[2,227,228],"pinoyrecipe.net":[2,227,228],"spring.org.uk":[2,227,228],"tamaratattles.com":[2,227,228],"fluentu.com":[2],"electriciansforums.net":[3],"keralatelecom.info":[3],"supermarioemulator.com":[3],"betaseries.com":[3],"freegogpcgames.com":[4,23,26],"celtadigital.com":[4],"bloground.ro":[4],"witcherhour.com":[4,170],"torrentmac.net":[4,332,597],"sportshub.to":[4,14,26,107,199,611,612,613,777],"nesiaku.my.id":[4,280],"gamemodsbase.com":[4],"chefkoch.de":[5,302,303],"motorcyclenews.com":[5],"nola.com":[5],"ydr.com":[5,379],"doodle.com":[5],"web.livecricket.is":[6,326],"zimabdko.com":[6,15],"v.qq.com":[6],"1stream.eu":[7,23],"antennasports.ru":[7,195,323],"boxingstream.me":[7,330,336],"cricstreams.re":[7,176],"dartsstreams.com":[7],"istreameast.app":[7],"nhlbox.me":[7],"topstreams.info":[7],"worldsports.me":[7],"crackstreamer.net":[7],"autobytel.com":[8],"familyhandyman.com":[8,96,367,373,1016,1017],"wwd.com":[8,370,387,388,389,401,411,1017,1018],"lapresse.ca":[8,266],"eltern.de":[9,300],"iobit.com":[10],"pagalfree.com":[10,517],"rule34.xxx":[11],"pornhd.com":[12,23,46,59,60],"pornhdin.com":[12,15,88],"bdsmstreak.com":[12,75,88],"japanesefuck.com":[12],"tmohentai.com":[12,88,223],"ritzysex.com":[12],"souqsky.net":[13],"3dzip.org":[14,169,171,172],"minhaconexao.com.br":[14,243],"7vibelife.com":[14,884,925,926,927,928],"rule34hentai.net":[15,307],"mujeresdesnudas.club":[15,125],"porndoe.com":[15,33,131,132],"mega-p2p.net":[15,325],"twister.porn":[15],"pornflip.com":[15,215],"upstream.to":[15,269,307],"pornicom.com":[15,41],"deinesexfilme.com":[15,57,320],"pornofisch.com":[15,57,320],"pornohelm.com":[15,57,320],"charexempire.com":[15,36,307,325,548],"unblocksite.pw":[15,193],"y2mate.com":[15],"downloadsite.org":[15],"jockantv.com":[15,195,326,638],"earnbee.xyz":[15],"interviewgig.com":[16],"upxin.net":[16],"bit-shares.com":[16],"zerotopay.com":[16],"atomtt.com":[17],"livesport24.net":[17,28],"dronedj.com":[18],"mangoporn.co":[19,23,1032],"pandamovies.me":[19,23,1032],"8boobs.com":[19,34,76],"pleasuregirl.net":[19,34,76],"xnxxporn.video":[19],"gifhq.com":[19,22,134,315,820],"teen-hd-sex.com":[19],"iptvbin.com":[20],"armyranger.com":[20],"boxylucha.com":[20],"keepkoding.com":[20],"organismes.org":[20],"rencah.com":[20],"theorie-musik.de":[20],"zentralplus.ch":[21],"mypapercraft.net":[21],"mel.fm":[21],"cntraveler.com":[21],"mycloudz.cc":[22,23,632],"momondo.com":[23],"cut-fly.com":[23,36],"pornve.com":[23,148],"opjav.com":[23],"pornult.com":[23,52,85,231,232],"exe.io":[23,130,240],"savevideo.tube":[23,48],"sexiestpicture.com":[23,37],"xh.video":[23],"cataz.to":[23,337],"d0000d.com":[23,27,195,432,433,434],"dooodster.com":[23,27,330,432,433,434],"ds2video.com":[23,27,195,432,433,434],"y2tube.pro":[23],"juliaeachsomeone.com":[23,73,269,435],"rebeccapracticeloss.com":[23,73,269,435],"timmaybealready.com":[23,73,269,435],"voe.sx":[23,73,269,435],"turboplayers.xyz":[23,181,438,439],"miiiiixdrop.net":[23,440,441],"mixdropjmk.pw":[23,440],"advertape.net":[23,28,330,442,443,444,734],"luluvido.com":[23,312,445,446,447],"vidavra.com":[23,449,450,451],"watchporn4k.com":[23,88],"ymp4.download":[23],"theproxy.app":[23],"7misr4day.com":[23,35,42,226],"cararegistrasi.com":[23,345],"javynow.com":[23],"freeadultcomix.com":[23,51],"1cloudfile.com":[23,195,543,544,545,735,933,934,935,936,937,938,939,940,941,942,943],"uploady.io":[23,78,549],"moddroid.com":[23],"novelssites.com":[23,36,595],"domainwheel.com":[23],"protege-liens.com":[23],"sitefilme.com":[23],"nicomanga.com":[23,61,74,337,608,609],"love4u.net":[23,608,609],"nhl66.ir":[23],"bitchesgirls.com":[23],"besargaji.com":[23],"stagatvfiles.com":[23,195,639],"dlupload.com":[23],"pesktop.com":[23,195],"truyen-hentai.com":[23,247,667],"elamigosedition.com":[23,692],"f75s.com":[23,330,693],"rupertisdivingintoocean.com":[23,330,693],"an1.com":[23,696],"5j386s9.sbs":[23],"nyaa.land":[23],"mp3y.info":[23],"lovetofu.cyou":[23],"alldeepfake.ink":[23],"surrit.store":[23],"kimcilonlyofc.com":[23,731],"gdfile.org":[23],"movielinkbd4u.com":[23,751,752],"ebook-hell.to":[23],"wooflix.tv":[23,32],"uns.bio":[23,307],"besthdmovies.com":[23],"duplex-full.lol":[23],"strmup.ws":[23,330,448],"vegamoviese.blog":[23],"redtub.live":[23,819],"javhd.today":[23],"misterdonghua.in":[23],"yurn.online":[23],"cracked-games.org":[23,834],"javideo.net":[23,74,88,310],"sfile.mobi":[23,35],"uiil.ink":[23,36,130,510,930],"easybib.com":[24,25,35,675],"paste.bin.sx":[26,360,648,649],"edealinfo.com":[26,265],"obutecodanet.ig.com.br":[26],"adslink.pw":[26,36,74,88,195,307,330,456,486,688,690,691],"fordownloader.com":[26,661],"fxmag.pl":[26],"scriptsrbx.com":[26],"hostserverz.com":[26],"tophostdeal.com":[26],"selfhostt.com":[26],"godstoryinfo.com":[26,663,766,900,901,902,903],"artoffocas.com":[26,663,766,900,901,902,903],"faperplace.com":[27,85,88],"freepornstream.cc":[27,85],"kinkyporn.cc":[27,85,88],"movstube.net":[27,85],"tvporn.cc":[27,85,88],"napiszar.com":[27,88],"acervodaputaria.com.br":[27],"championdrive.co":[28],"megacanais.com":[28],"sanet.lc":[28],"ythd.org":[28,330,337],"dailypudding.com":[28,222],"turkedebiyati.org":[29],"bestmp3converter.com":[29,575],"animeindo.asia":[30],"badtaste.it":[31],"mylivestream.pro":[32,448],"voodc.com":[32,114,222,790],"tubedupe.com":[33,155],"madchensex.com":[33],"eroxia.com":[33],"pornoleon.com":[33,317,318],"jumboporn.xyz":[34],"exgirlfriendmarket.com":[34],"123strippoker.com":[34],"striptube.net":[34],"short-url.link":[35,152],"s.sseluxx.com":[35],"link-to.net":[35,98],"underhentai.net":[35,289,307],"linkconfig.com":[35],"anomize.xyz":[35,221],"bdlink.pw":[35],"telenord.it":[35],"vkprime.com":[35],"yesdownloader.com":[35],"tonanmedia.my.id":[35,106,650],"modcombo.com":[35],"linkjust.com":[36],"qlinks.eu":[36],"pewgame.com":[36,130,327,328],"link.asiaon.top":[36,130],"beingtek.com":[36,130],"techymedies.com":[36,153],"trxking.xyz":[36],"windowslite.net":[36,264],"droplink.co":[36,130],"themezon.net":[36,100,130,699,904],"atglinks.com":[36,236,907],"gotgayporn.com":[37],"vikiporn.com":[37,57],"pussyspot.net":[37,88],"porndr.com":[37],"liveru.sx":[37],"insuredhome.org":[39],"nudegista.com":[39],"uflash.tv":[40,196,197],"teensark.com":[41],"collegehdsex.com":[41],"twatis.com":[41,76],"uiporn.com":[41],"sensualgirls.org":[41],"ariestube.com":[41],"asian-teen-sex.com":[41],"asianporntube69.com":[41],"bdsmwaytube.com":[41],"desimmshd.com":[41,310],"exclusiveindianporn.com":[41],"figtube.com":[41],"hd-tube-porn.com":[41],"alotporn.com":[41,54,80,88],"pornmam.com":[41,88],"pornabcd.com":[41,88],"wowpornlist.xyz":[41],"xemales.com":[41,88],"coindice.win":[42,133],"orangespotlight.com":[42],"plugincim.com":[42],"fivemturk.com":[42],"digitalstudiome.com":[42],"mcfucker.com":[43],"imgprime.com":[44,45],"imgcloud.pw":[46],"namethatporn.com":[46],"3movs.com":[46,94,95],"clipartmax.com":[47],"novohot.com":[48],"gulf-up.com":[48],"ancensored.com":[48,127],"hentaipulse.com":[49],"celebritymovieblog.com":[50],"hentaianimedownloads.com":[50],"boobsrealm.com":[50,213],"nimegami.id":[52],"noticias.gospelmais.com.br":[53],"cotannualconference.org.uk":[55],"freeporn8.com":[56,530,576],"hotpornfile.org":[57,138,139,140,141],"jizzberry.com":[57],"filmpornofrancais.fr":[57],"onlinemschool.com":[58],"redhdtube.xxx":[61],"leviathanmanga.com":[61],"pussyspace.com":[62,63,64,65,66,67,68],"webcheats.com.br":[69,70],"friendproject.net":[71],"nationalgeographic.fr":[72,208],"asyaanimeleri.top":[74],"axomtube.in":[74],"banglachotigolpo.xyz":[74],"coomer1.net":[74],"echiman.com":[74],"incgrepacks.com":[74],"javsubindo.com":[74,334],"kuronavi.blog":[74],"mangarawad.fit":[74],"mangatrend.org":[74,867],"sexpin.net":[74],"socigames.com":[74],"spotidownloader.com":[74],"tatli.biz":[74],"theblank.net":[74],"porhubvideo.com":[74,153,620],"webseriessex.com":[74,153,620],"nakedgirlsroom.com":[76],"filehorse.com":[77],"watchanimesub.net":[77],"wcoanimesub.tv":[77],"healthfirstweb.com":[78,584,886],"vestimage.site":[80,345,346],"getfreesmsnumber.com":[81],"sextingforum.net":[82],"cheatcloud.cc":[83],"updato.com":[84,111],"webnovel.com":[86],"streamruby.com":[87,330,334,435,757],"19-days-manga.com":[88],"3prn.com":[88,315],"adult-empire.com":[88],"allureamateurs.net":[88],"amateurfun.net":[88],"arcjav.com":[88,336],"azmen.com":[88,793],"bestsextoons.com":[88],"bestshemaleclips.com":[88],"bolly-tube.com":[88],"boobs-mania.com":[88],"bucetaspeludas.com.br":[88],"cat3movie.org":[88],"centralboyssp.com.br":[88],"crazyporn.xxx":[88],"cuckold.it":[88],"depvailon.com":[88,307,573,574],"desimms.co":[88],"devere-group-hongkong.com":[88],"digitalbeautybabes.com":[88],"dlgal.com":[88],"dorohedoro.online":[88],"ehotpics.com":[88],"fapxl.com":[88],"finding-camellia.com":[88],"free-gay-clips.com":[88],"freegrannypornmovies.com":[88],"freehdvideos.xxx":[88],"freshshemaleporn.com":[88],"gaypornhot.com":[88,116,307,676,798],"hentai-for.net":[88],"hentai4k.com":[88],"highheelstrample.com":[88],"hotmarathistories.com":[88],"javbix.com":[88],"javenspanish.com":[88],"javfun.me":[88],"javheroine.com":[88],"jpg2.su":[88],"jpvhub.com":[88,311],"kaoskrew.org":[88],"kvador.com":[88],"lustfocus.net":[88],"mangarawjp.asia":[88],"mdtaiwan.com":[88],"milkporntube.com":[88],"momspost.com":[88],"momxxx.video":[88],"mp4-porn.net":[88],"nicheporno.com":[88],"onlineporno.cc":[88],"perisxxx.com":[88],"pinayviralsexx.com":[88],"pornachi.com":[88],"porndaa.com":[88],"pornditt.com":[88],"pornfuzzy.com":[88],"pornloupe.com":[88],"pornmom.net":[88],"pornoperra.com":[88],"queerdiary.com":[88],"readfireforce.com":[88],"rubias19.com":[88],"rule34h.com":[88],"teenxxxporn.pro":[88],"thotporn.tv":[88],"vcp.xxx":[88],"verpeliculasporno.gratis":[88],"videosxxxputas.com":[88],"viralxvideos.es":[88],"watchfreekav.com":[88],"watchporninpublic.com":[88],"webcams.casa":[88],"wetpussy.sexy":[88],"wow-mature.com":[88],"xxxxxx.hu":[88],"youramateurporn.com":[88],"yporn.tv":[88],"yufap.com":[88],"ki24.info":[89],"javplaya.com":[90],"javsubbed.xyz":[90],"embedwish.com":[90,665],"pronpic.org":[91,92,93],"gayck.com":[95],"printablecrush.com":[96,426],"psychologyjunkie.com":[96,426],"skintagsgone.com":[96],"dictionnaire-medical.net":[97],"anime-i.com":[97],"mp3fiber.com":[98,127,142],"mangacanblog.com":[98],"itudong.com":[98],"eurotruck2.com.br":[98],"megawarez.org":[99],"donghuaworld.com":[100,349,356,666],"vikingf1le.us.to":[100,343,673,924],"otomoto.pl":[100],"apl373.me":[100],"abyssplay.pages.dev":[100],"5masterzzz.site":[100],"cinefreak.net":[100,839],"nuovo.vidplayer.live":[100,453,454],"vidbox.dev":[100,121,347],"cdn.vifey.de":[100,466],"cloudorchestranova.com":[100],"zokaj.net":[100],"katdrive.link":[101],"hypershort.com":[101,918],"celebjihad.com":[102],"siamfishing.com":[103],"haaretz.com":[104,105,106,107],"quizack.com":[107,559],"getintoway.com":[107,585,586],"now.gg":[107],"selfstudybrain.com":[107],"universityequality.com":[107],"virtualstudybrain.com":[107],"websitesball.com":[107],"watchx.top":[107,658],"animefire.plus":[107],"freewsad.com":[107,670],"yt-downloaderz.com":[107],"imagetranslator.io":[107],"tekken8combo.kagewebsite.com":[107],"vectorx.top":[107],"101soundboards.com":[107,733],"backyardboss.net":[107,563],"moms.com":[107,563],"thethings.com":[107,563,1019],"vitalitygames.com":[107],"metin2alerts.com":[107],"topnewsshow.com":[108,349],"bollywoodshaadis.com":[109,156],"practicequiz.com":[109],"aplus.my.id":[109],"bbyhaber.com":[109],"bracontece.com.br":[109],"fairforexbrokers.com":[109],"line-stickers.com":[109],"m5g.it":[109],"oportaln10.com.br":[109],"safehomefarm.com":[109],"pipocamoderna.com.br":[109],"megalinks.info":[110],"megapastes.com":[110],"camhub.cc":[112,188,771,1043],"fyxxr.to":[112,321,322],"gamekult.com":[113,205],"antenasports.ru":[115],"dogsexporn.net":[116,787],"sportlife.es":[117],"inhabitat.com":[118],"lusthero.com":[119],"kissasia.cc":[120,122],"asiaon.top":[121,538],"juegosdetiempolibre.org":[121],"riazor.org":[121],"link.tl":[123,124],"sab.bz":[126],"yourhomemadetube.com":[128],"ojogos.com.br":[129],"blog.linksfire.co":[130],"e-monsite.com":[133],"udvl.com":[134,598,599],"umagame.info":[135],"gametter.com":[135],"blog.livedoor.jp":[135,396,1023,1024,1025,1026,1027,1028],"nbcnews.com":[136,365,1030,1033,1034,1035,1036],"upi.com":[136],"alcasthq.com":[137],"newscon.org":[139,579,640,641,642,643,644],"dailytech-news.eu":[139,226,914],"bostonherald.com":[143,144,1063],"pasadenastarnews.com":[144,1063],"dailylocal.com":[144,1063],"tennisactu.net":[145],"opentunnel.net":[146,776],"quizz.biz":[146],"biovetro.net":[146,735,880,912,913],"jobnoid.net":[146,735,880,912,913],"gocurrycracker.com":[147,426],"naturalbd.com":[147],"police.community":[149],"onlinesudoku.games":[150],"mpg.football":[150],"svipvids.com":[151],"vfxdownload.net":[153],"rtilinks.com":[153],"bullfrag.com":[153],"chiangraitimes.com":[153],"nullpk.com":[153,326,486],"smgplaza.com":[153,284,604,626],"simulatormods.com":[153],"ravenscans.com":[153],"cryptofaucet.xyz":[153],"butterpolish.com":[153],"chd4.com":[154],"eslfast.com":[157],"dallasobserver.com":[158],"huim.com":[159],"timesnownews.com":[160],"camporn.tube":[161,162],"camwhorescloud.com":[161,162,165],"camgoddess.tv":[163,164],"neoteo.com":[166],"oyungibi.com":[166],"newhome.de":[167],"wpgdadatong.com":[168],"heavy.com":[170,426],"admediaflex.com":[170,899],"cdrab.com":[170,899],"2ndrun.tv":[173,524],"jumpmanclubbrasil.com.br":[174],"sshconect.com.br":[174],"gagaltotal666.my.id":[174],"pandajogosgratis.com.br":[175],"uploadhaven.com":[176],"texteditor.nsspot.net":[177],"searchenginereports.net":[178],"temp-mail.org":[179],"imagetwist.com":[180,249],"miamiairportcam.com":[182],"njwildlifecam.com":[182],"portnywebcam.com":[182],"sxmislandcam.com":[182],"capital.de":[183],"animexxxsex.com":[184,185],"bravotube.asia":[184,185],"brutalanimalsfuck.com":[184,185],"fuck-beeg.com":[184,185],"milfxxxpussy.com":[184,185],"plainasianporn.com":[184,185],"sex-free-movies.com":[184,185],"sexxxanimal.com":[184,185],"narcity.com":[186],"xxxdan.com":[187,512],"kpopjjang.com":[189,238],"play-games.com":[190,396],"terashare.me":[191,889,890],"lavoixdux.com":[192],"jacquieetmichel.net":[192,272,273],"jemontremonminou.com":[194],"cinemabaz.com":[195],"cool-etv.net":[195],"darkibox.com":[195],"f123movies.com":[195],"freemoviesfull.com":[195],"fsl-stream.lu":[195],"gdrivelatino.net":[195],"kaido.to":[195,323],"megadb.net":[195],"megafilmeshd50.com":[195],"movielinkhub.xyz":[195],"moviestowatch.tv":[195],"mreader.co":[195],"onepiecepower.com":[195,222],"temp.modpro.co":[195],"remodelista.com":[198],"drivelinks.me":[199,200],"tanfacil.net":[199,200,201],"robloxscripts.com":[202],"freewebcart.com":[202,508,509],"phonenumber-lookup.info":[203],"tcheats.com":[204],"ciudadgamer.com":[206],"vox.de":[207,300],"optifine.net":[209],"mcafee-com.com":[210,607,663],"filmypoints.in":[210,349,535],"pianetamountainbike.it":[211],"bdsmporntub.com":[212],"printedwaste.com":[214],"vw-page.com":[216],"phimmoiaz.cc":[217],"notebookcheck-ru.com":[218,300,387,408],"devotag.com":[219],"swift4claim.com":[221],"androidtunado.com.br":[221],"dota2freaks.com":[221],"getpczone.com":[221],"khsm.io":[221,347,534],"desicinema.se":[222],"adffdafdsafds.sbs":[222,772],"capo6play.com":[222,790,791],"capoplay.net":[222,790,791],"ziggogratis.site":[222,790,791],"medihelp.life":[224],"mega-debrid.eu":[225],"crotpedia.net":[226],"myhindigk.com":[226],"acefile.co":[229,307],"softwaredescargas.com":[230,263],"izzylaif.com":[233],"samash.com":[234],"bilasport.net":[235],"ayo24.id":[237],"berich8.com":[237],"bloooog.it":[237,349],"chataigpt.org":[237],"nakiny.com":[237,251],"ufacw.com":[239],"pahe.ink":[241,343,541,735,944,945,946,947,948,949,950,951,952,953,954,955,956,957],"txxxporn.tube":[242],"camvideoshub.com":[243],"godmods.com":[244],"lowellsun.com":[245,1063],"playmyopinion.com":[246],"artificialnudes.com":[248],"pornahegao.xyz":[248],"nilopolisonline.com.br":[250],"thebharatexpressnews.com":[251],"gojo2.com":[251],"boredbat.com":[251],"atlantic10.com":[252],"big12sports.com":[252],"daytonflyers.com":[252],"gamecocksonline.com":[252],"golobos.com":[252],"mutigers.com":[252],"navysports.com":[252],"smcgaels.com":[252],"ucirvinesports.com":[252],"1pack1goal.com":[252],"mercerbears.com":[252],"towsontigers.com":[252],"godrakebulldog.com":[252],"lonestarconference.org":[252],"alaskananooks.com":[252],"golancers.ca":[252],"kentstatesports.com":[252],"pittband.com":[252],"sidearmsocial.com":[252],"snhupenmen.com":[252],"collegefootballplayoff.com":[252],"cubuffs.com":[252],"osubeavers.com":[252],"pittsburghpanthers.com":[252],"thesundevils.com":[252],"goducks.com":[252],"k-statewomenshoops.org":[252],"ksusports.com":[252],"scarletknights.com":[252],"texastech.com":[252],"ukathletics.com":[252],"utsports.com":[252],"animenew.com.br":[253],"idealight.it":[253],"zataz.com":[253],"theshedend.com":[254],"miniwebtool.com":[254],"jotapov.com":[255],"fangraphs.com":[256,257],"player.gamezone.de":[258],"brigitte.de":[259,300],"plus.rtl.de":[260,842],"rtl.de":[261,300,591],"xiaomi-miui.gr":[262],"ilovephd.com":[267],"almezoryae.com":[268],"dafontvn.com":[268],"fapeza.com":[269,804,805],"gigaho.com":[271],"haoweichi.com":[271],"9hentai.so":[274,275,276],"boainformacao.com.br":[277],"soundboards.gg":[277],"fake-it.ws":[278],"telesintese.com.br":[279],"dzienniklodzki.pl":[280],"gloswielkopolski.pl":[280],"gol24.pl":[280,374],"kurierlubelski.pl":[280],"seznamzpravy.cz":[281,615,616],"xiaomitools.com":[282],"link.cgtips.org":[282,507],"ourcoincash.xyz":[282,558,596,840],"nysainfo.pl":[283],"brandstofprijzen.info":[285],"gamingvital.com":[286],"acdriftingpro.com":[287,288],"avellinotoday.it":[290,522],"casertanews.it":[290,522],"cataniatoday.it":[290,522],"riminitoday.it":[290,522],"salernotoday.it":[290,522],"gdl.freegogpcgames.xyz":[291],"paste4free.site":[291,307,347],"onworks.net":[292],"yabiladi.com":[292],"androidadult.com":[293,295,307,349,636,637,780],"tvepg.eu":[294],"subsvip.com":[296],"testlanguages.com":[297],"paginadanoticia.com.br":[298],"telegratuita.com":[299],"allgemeine-zeitung.de":[300],"ariva.de":[300],"auto-motor-und-sport.de":[300],"autoextrem.de":[300],"autorevue.at":[300],"berliner-zeitung.de":[300],"buzzfeed.de":[300,396],"cavallo.de":[300],"computerbild.de":[300,387,414,1044],"derwesten.de":[300],"donnerwetter.de":[300,302],"e-hausaufgaben.de":[300],"fanfiktion.de":[300,302],"fettspielen.de":[300],"finanznachrichten.de":[300],"fnp.de":[300,396],"funandnews.de":[300],"fussballdaten.de":[300],"gamezone.de":[300],"giessener-allgemeine.de":[300,396],"haz.de":[300],"hifi-forum.de":[300],"klettern-magazin.de":[300],"laut.de":[300],"lustaufsleben.at":[300],"lustich.de":[300],"meine-anzeigenzeitung.de":[300,396],"mittelbayerische.de":[300],"modhoster.de":[300],"morgenpost.de":[300],"musikexpress.de":[300],"newsbreak24.de":[300],"notebookchat.com":[300],"noz-cdn.de":[300],"och.to":[300],"promipool.de":[300],"promobil.de":[300],"radio.dk":[300],"radio.net":[300],"rheinische-anzeigenblaetter.de":[300],"salzgitter-zeitung.de":[300],"schwaebische-post.de":[300,396],"taschenhirn.de":[300],"tv-media.at":[300],"unicum.de":[300],"unnuetzes.com":[300],"unsere-helden.com":[300,302],"weather.us":[300],"werra-rundschau.de":[300,396],"ze.tt":[300],"meineorte.com":[301],"ipatriot.com":[304],"concomber.com":[305],"funnyand.com":[305],"dailytruthreport.com":[305],"livinggospeldaily.com":[305],"thepolitistick.com":[305],"kresy.pl":[305],"wltreport.com":[305],"appteka.store":[306],"1bit.space":[307,500],"3dporndude.com":[307],"4horlover.com":[307,349],"aeblender.com":[307],"ak47sports.com":[307],"allplayer.tk":[307],"anidl.org":[307,326],"animespire.net":[307],"animestotais.xyz":[307],"anitube.pro":[307],"bikinitryon.net":[307],"boyfuck.me":[307,349,362,363],"cashurl.in":[307],"countylocalnews.com":[307],"cumception.com":[307],"deutschepornos.me":[307],"downloadrips.com":[307],"dyngutter.net":[307],"estrenosdoramas.net":[307],"femdom-joi.com":[307,334],"hdpornflix.com":[307],"hopepaste.download":[307],"infosgj.free.fr":[307],"jav-zozo.live":[307],"javsek.net":[307,732],"jrants.com":[307,359],"krussdomi.com":[307],"lplaygo.com":[307],"luluvdoo.com":[307,330,337],"novelpdf.xyz":[307],"oubghas.xyz":[307],"pornfits.com":[307],"pornofaps.com":[307],"pornotorrent.com.br":[307],"pxxbay.com":[307],"robaldowns.com":[307],"romancetv.site":[307],"sexdicted.com":[307],"shemalegape.net":[307,308,362,363],"stream25.xyz":[307],"streambucket.net":[307],"telegramgroups.xyz":[307],"tightsexteens.com":[307],"torrsexvid.com":[307],"tubexplayer.com":[307],"turkishseriestv.org":[307],"turksub24.net":[307],"vfxmed.com":[307],"vstorrent.org":[307],"yeshd.net":[307,325],"yourdailypornvideos.ws":[307],"zerion.cc":[307],"zerocoin.top":[307],"tabootube.to":[308],"icyporno.com":[309],"kr18plus.com":[310],"subtaboo.com":[310],"fireflix.pages.dev":[313],"letsporn.com":[314],"sexmoza.com":[315],"blowjobgif.net":[316],"hentaiocean.com":[319],"web.epalovo.com":[321,322],"pimpbunny.com":[322],"api.webs.moe":[323],"infinityscans.net":[323,746,747,748,749,750],"playertv.net":[323,625],"skidrowcodex.net":[323,711],"stream4free.live":[323],"watchdoctorwhoonline.com":[323,326],"movieloversworld.com":[324],"airportseirosafar.com":[325],"givemenbastreams.com":[325],"gyonlineng.com":[325],"hdmovies23.com":[325],"janjua.tv":[325],"lespassionsdechinouk.com":[325,326],"mangasco.com":[325],"uppit.com":[325,329],"yt1s.com":[325],"fileguru.net":[326],"gentlewasher.com":[326],"hds-streaming-hd.com":[326],"moviescounnter.com":[326],"nkiri.com":[326],"tcpermaculture.com":[326],"uctnew.com":[326],"watchtheofficetv.com":[326],"wintub.com":[326],"y-2mate.com":[326],"ytconverter.app":[326],"anime3rb.com":[330],"embasic.pro":[330],"filmyzilla5.com":[330],"fsportshd.net":[330],"fztvseries.ng":[330,515],"mgread.io":[330],"movieku.ink":[330],"olympustaff.com":[330,821,822],"pressplay.cam":[330],"sportsloverz.xyz":[330,448],"streamta.site":[330,734],"ups2up.fun":[330,333,334,343,565],"vcloud.lol":[330],"crichd-player.top":[330],"anitube.vip":[330,758,759,760,761,763],"caroloportunidades.com.br":[330,758,759,760,761,762],"fstream365.com":[331],"streamtpmedia.com":[331],"webxzplay.cfd":[331],"mym-db.com":[334],"pawastreams.pro":[335,343,358],"mc-hacks.net":[336,357],"123animehub.cc":[337],"duboku.info":[337],"jkanime.net":[337],"movies4us.co":[337],"rawkuma.net":[337],"toonily.com":[337],"updown.icu":[337],"nekolink.site":[338,339,340,341],"javeve.tv":[342,875],"book18.fans":[344],"driving.ca":[347,371,387,389,415,959,1017],"ottawasun.com":[347,371,387,389,415,959,1017],"thestarphoenix.com":[347,371,387,389,415,959],"winnipegsun.com":[347,371,387,389,415,959],"weknowconquer.com":[347],"idlixku.com":[347,811,812,813,814,815],"splay.id":[347,843],"livetv.moviebite.cc":[347,845],"engel-horoskop.de":[348],"3gpterbaru.com":[349],"3rabsports.com":[349],"4spaces.org":[349],"9-gld.net":[349],"alanyapower.com":[349],"allcelebritywiki.com":[349],"analysis-chess.io.vn":[349],"androidfacil.org":[349],"anime-torrent.com":[349],"aozoraapps.net":[349],"atgstudy.com":[349],"audiotrip.org":[349],"baithak.news":[349],"beaddiagrams.com":[349],"bibliotecadecorte.com":[349],"bibliotecahermetica.com.br":[349],"bigdata-social.com":[349],"byswiizen.fr":[349],"calvyn.com":[349],"championpeoples.com":[349],"check-imei.info":[349],"chihouban.com":[349],"chikonori.com":[349],"crackcodes.in":[349],"dailytips247.com":[349],"derusblog.com":[349],"dinheirocursosdownload.com":[349],"djqunjab.in":[349],"doumura.com":[349],"downloads.sayrodigital.net":[349],"drakecomic.com":[349],"dubaitime.net":[349],"ecommercewebsite.store":[349],"editorsadda.com":[349],"edivaldobrito.com.br":[349],"edukamer.info":[349],"elearning-cpge.com":[349],"ent.f-frontier.com":[349],"epsilonakdemy.com":[349],"erreguete.gal":[349],"faqwiki.us":[349,614,1005],"felicetommasino.com":[349],"forexrw7.com":[349,887,909,910,911],"francaisfacile.net":[349],"freegetcoins.com":[349],"funeral-memorial.com":[349],"gadgetxplore.com":[349],"gaminglariat.com":[349],"gogueducation.com":[349],"gsdn.live":[349],"gtavi.pl":[349],"harbigol.com":[349],"healthcheckup.com":[349],"heartrainbowblog.com":[349],"hobbykafe.com":[349],"hojii.net":[349],"hoofoot.net":[349],"hyogo.ie-t.net":[349],"iggtech.com":[349,708],"individualogist.com":[349],"infocycles.com":[349],"informatudo.com.br":[349],"insider-gaming.com":[349,365,396,426,1019],"insurancepost.xyz":[349],"jcutrer.com":[349],"juninhoscripts.com.br":[349],"kali.wiki":[349],"kana-mari-shokudo.com":[349],"kinisuru.com":[349],"kodaika.com":[349],"korogashi-san.org":[349],"lecanalauditif.ca":[349],"lectormh.com":[349],"lglbmm.com":[349],"librasol.com.br":[349],"linuxexplain.com":[349],"lucrebem.com.br":[349],"lycee-maroc.com":[349],"manhastro.net":[349],"maps4study.com.br":[349],"masterpctutoriales.com":[349],"medytour.com":[349],"mixmods.com.br":[349],"mockupcity.com":[349],"mockupgratis.com":[349],"morinaga-office.net":[349],"msonglyrics.com":[349,355],"musictip.net":[349],"mypace.sasapurin.com":[349],"neservicee.com":[349],"nodenspace.com":[349],"novel-gate.com":[349],"novelbob.com":[349],"oatuu.org":[349],"onneddy.com":[349],"otokukensaku.jp":[349],"pandanote.info":[349],"paolo9785.com":[349],"parisporn.org":[349],"parking-map.info":[349],"pc-hobby.com":[349],"pdfstandards.net":[349],"porlalibreportal.com":[349],"pressurewasherpumpdiagram.com":[349],"publicdomainq.net":[349],"railwebcams.net":[349],"recipenp.com":[349],"revistaapolice.com.br":[349],"rightdark-scan.com":[349],"ryansharich.com":[349],"saekita.com":[349],"samurai.rzword.xyz":[349],"satoshifaucet.io":[349],"shipseducation.com":[349],"socebd.com":[349],"softcobra.com":[349],"spinoff.link":[349],"start-to-run.be":[349],"stimotion.pl":[349],"sullacollina.it":[349],"superpackpormega.com":[349],"symboleslowianskie.pl":[349],"technewslive.org":[349],"technorozen.com":[349],"thedigitaltheater.com":[349],"thegnomishgazette.com":[349],"thiagorossi.com.br":[349],"tokoasrimotedanpayet.my.id":[349],"toorco.com":[349],"trgtkls.org":[349],"trovapromozioni.it":[349],"tukangsapu.net":[349],"tutorialesdecalidad.com":[349],"tw.xn--h9jepie9n6a5394exeq51z.com":[349],"udemyking.com":[349],"uozzart.com":[349],"ustvgo.live":[349],"venus-and-mars.com":[349],"viciante.com.br":[349],"voidtruth.com":[349],"wolfgame-ar.site":[349],"www2.tmyinsight.net":[349],"yakisurume.com":[349],"yestech.xyz":[349],"mathcrave.com":[349,360],"richtoscan.com":[349],"headlinerpost.com":[349,905],"thesaltysoldier.com":[350],"hardwaretimes.com":[351],"naruldonghua.com":[352],"old-young.vip":[354],"karanpc.com":[356,364],"drivers.plus":[356],"wristreview.com":[357],"abogadosrosarinos.com":[357,1010],"volksliederarchiv.de":[359],"ibooks.to":[359,532],"prajwaldesai.com":[361,571],"cgtips.org":[362,363,506],"freereadnovel.online":[362,363],"portable4pc.com":[362,363,489,490],"kemiox.com":[364],"teksnologi.com":[364],"franceprefecture.fr":[364,625],"jazbaat.in":[364],"appkamods.com":[364],"blackenterprise.com":[365],"knowyourmeme.com":[365,376,1066],"motorbiscuit.com":[365,426],"playstationlifestyle.net":[365,370],"15min.lt":[366,519],"allaboutthetea.com":[366],"audiomack.com":[366],"brobible.com":[366,426],"didyouknowfacts.com":[366,1019],"fark.com":[366],"flickr.com":[366,480],"free-power-point-templates.com":[366],"freeconvert.com":[366,396,1019],"grunge.com":[366,426],"homeglowdesign.com":[366,1019],"last.fm":[366],"mardomreport.net":[366,1019],"melangery.com":[366,1019],"nothingbutnewcastle.com":[366,1019],"sbnation.com":[366],"sportsgamblingpodcast.com":[366,1019],"worldstar.com":[366,381,995,1045],"gameslantern.com":[368],"centredaily.com":[369],"ledger-enquirer.com":[369],"sanluisobispo.com":[369],"tri-cityherald.com":[369],"billboard.com":[370,387,388,389,411,1016,1017],"deadline.com":[370,387,388,389,401,411,1016],"sourcingjournal.com":[370,387,388,389,411],"liveoutdoors.com":[370],"applevalleynewsnow.com":[370],"crossroadstoday.com":[370],"myupnow.com":[370],"5newsonline.com":[372,1017,1018],"cbs19.tv":[372,1017],"cenlanow.com":[372],"fox51.com":[372],"informnny.com":[372],"kdvr.com":[372],"kron4.com":[372],"ksn.com":[372],"ksnt.com":[372],"nwahomepage.com":[372],"rochesterfirst.com":[372],"wbtw.com":[372],"weareiowa.com":[372,1017],"wearewvproud.com":[372],"wnct.com":[372],"wsav.com":[372],"wtol.com":[372,1017,1018],"wvnstv.com":[372],"wwltv.com":[372,1017,1018],"wzzm13.com":[372,1017,1018],"biblestudytools.com":[373,664],"worshiphousekids.com":[373],"mountain-forecast.com":[373,375],"snow-forecast.com":[373,375],"motorsport.com":[375,396,605,606],"cheezburger.com":[377,378],"burlingtoncountytimes.com":[379],"citizen-times.com":[379],"coloradoan.com":[379],"columbiatribune.com":[379],"daily-jeff.com":[379],"floridatoday.com":[379],"greenvilleonline.com":[379],"hillsdale.net":[379],"htrnews.com":[379],"independentmail.com":[379],"indystar.com":[379],"lansingstatejournal.com":[379],"lcsun-news.com":[379],"monroenews.com":[379],"mpnnow.com":[379],"news-press.com":[379],"nwfdailynews.com":[379],"petoskeynews.com":[379],"phillyburbs.com":[379],"pjstar.com":[379],"reporter-times.com":[379],"seacoastonline.com":[379],"southbendtribune.com":[379],"stargazette.com":[379],"statesmanjournal.com":[379],"staugustine.com":[379],"the-review.com":[379],"timesrecordnews.com":[379],"timestelegram.com":[379],"tmnews.com":[379],"tricountyindependent.com":[379],"tuscaloosanews.com":[379],"vvdailypress.com":[379],"wausaudailyherald.com":[379],"dexerto.com":[380,396],"eater.com":[381],"dengarden.com":[382,383,384,385,423],"mensfitness.com":[382,383,384,385,423],"paradehomeandgarden.com":[382,383,384,385,423],"sportsseoul.com":[386,1023,1024,1025,1026,1027,1028],"mykhel.com":[386,422,1023,1024,1025,1026,1027,1028],"bhg.com":[387],"lifewire.com":[387],"mydomaine.com":[387],"simplyrecipes.com":[387],"woodmagazine.com":[387],"femmeactuelle.fr":[387,388,416],"harpersbazaar.fr":[387,388,416],"broncosportforum.com":[387,388,389,417],"cayenneevforum.com":[387,388,389,417],"cybertruckownersclub.com":[387,388,389,417],"mustang6g.com":[387,388,389,417],"rivianforums.com":[387,388,389,417],"xterraforum.com":[387,388,389,417],"nationalworld.com":[387,402],"nottinghamworld.com":[387,402],"myhomebook.de":[387,414],"petbook.de":[387,414],"androidcentral.com":[387,388,418],"discover.futureplc.com":[387,388,418],"golfmonthly.com":[387,388,418],"guitarplayer.com":[387,388,418],"guitarworld.com":[387,388,418],"imore.com":[387,388,418],"laptopmag.com":[387,388,418],"loudersound.com":[387,388,418],"musicradar.com":[387,388,418],"toptenreviews.com":[387,388,418],"conselhosetruques.com":[387,402],"trucs-et-astuces.co":[387,402],"gamezop.com":[387,501],"gamezop.io":[387],"umogames.com":[387],"irunfar.com":[387,388,411,426],"chillizet.pl":[387,388,405],"haps.pl":[387,388,405],"adrenaline.com.br":[387,405],"animalia.bio":[387,409],"buchstaben.com":[387,396,404],"computerfrage.net":[387,396,402,1023,1024,1025,1026,1027,1028],"exceljet.net":[387,402],"hk01.com":[387,424,1050],"km77.com":[387,396,407,408,1023,1024,1025,1026,1027,1028],"mamastar.jp":[387,388,396,402,406,410,1023,1024,1025,1026,1027,1028],"newatlas.com":[387,396,397,399,400,402],"oxfordlearnersdictionaries.com":[387,388,389,396,402,405,1023,1024,1025,1026,1027,1028],"sms24.me":[387,388,411],"thetruthaboutcars.com":[387,390],"tvtv.ca":[387,396,403,603,1023,1024,1025,1026,1027,1028],"tvtv.us":[387,396,403,603,1023,1024,1025,1026,1027,1028],"wordfinderx.com":[387,396],"wykop.pl":[387,388,405,863],"arrowheadaddict.com":[387,397,413],"beargoggleson.com":[387,397,413],"climbingtalshill.com":[387,397,413],"ebonybird.com":[387,397,413],"huskercorner.com":[387,397,413],"ninernoise.com":[387,397,413],"thatballsouttahere.com":[387,397,413],"thepewterplank.com":[387,397,413],"s1000rrforum.com":[388,396],"santafeforums.com":[388,396],"seadoospark.org":[388,396],"seltosforum.com":[388,396],"solanforum.com":[388,396],"spoiledmaltese.com":[388,396],"srt4mation.com":[388,396],"srtforums.com":[388,396],"ssrfanatic.com":[388,396],"stevesnovasite.com":[388,396],"suzukiatvforums.com":[388,396],"radio-ao-vivo.com":[389,419],"radio-canada-online.com":[389,419],"radio-ecuador.org":[389,419],"radios-bolivia.com":[389,419],"probuildstats.com":[389],"kprofiles.com":[389],"relogioonline.com.br":[389,427],"spanjevandaag.com":[389],"vclock.com":[389],"redesigndaily.com":[390],"petguide.com":[390],"weeronline.nl":[391],"centralfifetimes.com":[392],"eastlothiancourier.com":[392],"irvinetimes.com":[392],"beautycon.com":[393],"lifehacker.jp":[394,1023,1024,1025,1026,1027,1028],"gentosha-go.com":[395],"mp1st.com":[396,426],"aucfree.com":[396,1023,1024,1025,1026,1027,1028],"canarystreetcrafts.com":[396,426],"cinetrafic.fr":[396,1023,1024,1025,1026,1027,1028],"dallashoopsjournal.com":[396],"fixthecfaa.com":[396],"freeride.com":[396,426],"horairesdouverture24.fr":[396,1023,1024,1025,1026,1027,1028],"idokep.hu":[396,1023,1024,1025,1026,1027,1028],"invoice-generator.com":[396],"jigsawexplorer.com":[396,425],"nationaltoday.com":[396,1023,1024,1025,1026,1027,1028],"petitfute.com":[396,1023,1024,1025,1026,1027,1028],"soccerdigestweb.com":[396,1023,1024,1025,1026,1027,1028],"spaghetti-interactive.it":[396],"videocelts.com":[396],"vimm.net":[396],"wamgame.jp":[396],"akb48glabo.com":[396,1023,1024,1025,1026,1027,1028],"dareda.net":[396,1023,1024,1025,1026,1027,1028],"exawarosu.net":[396,1023,1024,1025,1026,1027,1028],"fiveslot777.com":[396,1023,1024,1025,1026,1027,1028],"girlsvip-matome.com":[396,1023,1024,1025,1026,1027,1028],"jumpsokuhou.com":[396,1023,1024,1025,1026,1027,1028],"kijyomatome-ch.com":[396,1023,1024,1025,1026,1027,1028],"konoyubitomare.jp":[396,1023,1024,1025,1026,1027,1028],"livedoor.blog":[396,1023,1024,1025,1026,1027,1028],"news-buzz1.com":[396,1023,1024,1025,1026,1027,1028],"squallchannel.com":[396,1023,1024,1025,1026,1027,1028],"stellanspice.com":[396,426],"automesseweb.jp":[396],"webcartop.jp":[396],"24hamburg.de":[396],"chiemgau24.de":[396],"echo24.de":[396],"herbstfest-rosenheim.de":[396],"homeofsports.de":[396],"nextg.tv":[396],"rosenheim24.de":[396],"300cforumz.com":[396],"350z-tech.com":[396],"360tuna.com":[396],"3800pro.com":[396],"4activetalk.com":[396],"4xeforums.com":[396],"6thgenram.com":[396],"adxtalk.com":[396],"antaraownersclub.com":[396],"archerytalk.com":[396],"arkansashunting.net":[396],"arteonforums.com":[396],"basset.net":[396],"bc4x4.com":[396],"bowfishingcountry.com":[396],"broncosporttalk.com":[396],"bullnettlenews.com":[396],"byd-forums.com":[396],"cadillacforums.com":[396],"caliberforumz.com":[396],"can-amelectric.com":[396],"cheyennechat.com":[396],"chicagolandfishing.com":[396],"chiefmotorcycleforum.com":[396],"civinfo.com":[396],"classic-jdm.com":[396],"climbingforums.com":[396],"club4g.org":[396],"clubxterra.org":[396],"coltforum.com":[396],"commanderforums.org":[396],"cx3forum.com":[396],"cx500forum.com":[396],"cx50forums.com":[396],"cycleforums.com":[396],"danieldefenseforums.com":[396],"daytonaowners.com":[396],"dealsforum.com":[396],"defendersource.com":[396],"defensivecarry.com":[396],"dendroboard.com":[396],"dfwstangs.net":[396],"dodge-nitro.com":[396],"dootalk.com":[396],"drywalltalk.com":[396],"e46fanatics.com":[396],"electricmotorcyclesforum.com":[396],"etransitforum.com":[396],"ex90forum.com":[396],"f150forumz.com":[396],"ferrari-talk.com":[396],"fordfusionclub.com":[396],"fordtough.ca":[396],"fordtransitusaforum.com":[396],"g5club.net":[396],"genesisevforum.com":[396],"genesisforums.org":[396],"genesisg70forum.com":[396],"georgianbaymessageboard.com":[396],"gl1800riders.com":[396],"glaowners.com":[396],"gsxr.com":[396],"gtoforum.com":[396],"havocxforum.com":[396],"hkpro.com":[396],"iawaterfowlers.com":[396],"ifish.net":[396],"imboc.com":[396],"infinitiq60.org":[396],"jeepgarage.org":[396],"jeeppatriot.com":[396],"jettajunkie.com":[396],"jpaceforum.com":[396],"k1600forum.com":[396],"kawasakiz650.com":[396],"kiastonicforum.org":[396],"lakestclair.net":[396],"landcruiser-forum.com":[396],"layitlow.com":[396],"legacygt.org":[396],"lincolnevforum.com":[396],"lotustalk.com":[396],"ls1gto.com":[396],"ltr450hq.com":[396],"lxforums.com":[396],"magnetoforum.com":[396],"michigan-sportsman.com":[396],"midwest-horse.com":[396],"millwrighttalk.com":[396],"mitsubishi-forums.com":[396],"modeltrainforum.com":[396],"motorcycletherapy.net":[396],"motorsportsracingtalk.com":[396],"nationalgunforum.com":[396],"newbeetle.org":[396],"newbrunswickhunting.com":[396],"newcougar.org":[396],"newscionxb.com":[396],"nordenforums.com":[396],"novas.net":[396],"ourbeagleworld.com":[396],"outbackers.com":[396],"pacificaforums.com":[396],"powerequipmentforum.com":[396],"powerstroke.org":[396],"predatortalk.com":[396],"preludeonline.com":[396],"preparedsociety.com":[396],"r1-forum.com":[396],"r6messagenet.com":[396],"rangerforums.net":[396],"rangerovers.net":[396],"rimfirecentral.com":[396],"roofingtalk.com":[396],"rzrforums.net":[396],"t-goforum.com":[396],"texas4x4.org":[396],"thebassbarn.com":[396],"thektog.org":[396],"thelureforum.com":[396],"thenewx.org":[396],"tjcruiserforums.com":[396],"transalpowners.com":[396],"triumph675.net":[396],"trx250r.net":[396],"v8bikeriders.com":[396],"vikingforum.net":[396],"vn750.com":[396],"volkszone.com":[396],"vwscout.org":[396],"wranglerboard.com":[396],"xdforum.com":[396],"xdtalk.com":[396],"xmowners.com":[396],"xpowerforums.com":[396],"xrv.org.uk":[396],"yorkshire-divers.com":[396],"zrvforum.com":[396],"zxforums.com":[396],"niice-woker.com":[398,1023,1024,1025,1026,1027,1028],"gamingbible.com":[412],"sportbible.com":[412],"thecontentbible.com":[412],"fakt.pl":[420,468],"lendi.pl":[420],"kr-weathernews.com":[421],"winshell.de":[422],"tikmate.app":[422,671,672],"quotesshine.com":[422],"101cookingfortwo.com":[425],"12minuteathlete.com":[425],"1500days.com":[425],"180sx.club":[425],"320sycamoreblog.com":[425],"411mania.com":[425],"604now.com":[425],"8020automotive.com":[425],"easydessertrecipes.com":[425],"easynotecards.com":[425],"easyrecipedepot.com":[425],"eatfigsnotpigs.com":[425],"eatingwitherica.com":[425],"eatlittlebird.com":[425],"ebicycles.com":[425],"economicshelp.org":[425],"ellaclaireinspired.com":[425],"emilylaurae.com":[425],"employmentlawhandbook.com":[425],"enchartedcook.com":[425],"encyclopedia.com":[425],"engineerboards.com":[425],"english-grammar-lessons.com":[425],"entertainmentnow.com":[425],"episodehive.com":[425],"eregulations.com":[425],"erinobrien.life":[425],"errenskitchen.com":[425],"errorfixer.co":[425],"ethanchlebowski.com":[425],"eutawstreetreport.com":[425],"everydaycheapskate.com":[425],"everydaynourishingfoods.com":[425],"jamiecooksitup.net":[425],"jaroflemons.com":[425],"jawnsicooked.com":[425],"jazznearyou.com":[425],"jesshuff.com":[425],"jessicadimas.com":[425],"jessicanturner.com":[425],"jonathanzaragoza.com":[425],"jordanjetsets.com":[425],"joujoutravels.com":[425],"joyousapron.com":[425],"justbrightideas.com":[425],"justplaincooking.ca":[425],"justweather.org":[425],"k9ofmine.com":[425],"kanji.tools":[425],"katheats.com":[425],"kdnuggets.com":[425],"kiddingaroundcharlotte.com":[425],"kidsactivitiesblog.com":[425],"kindergartenworks.com":[425],"kingshotcalculator.com":[425],"kingshotoptimizer.com":[425],"kitchen335co.com":[425],"kitchensanity.com":[425],"kitchenseer.com":[425],"kitchentreaty.com":[425],"kitchinsider.com":[425],"knitfarious.com":[425],"knitting-news.com":[425],"lakemchenryscanner.com":[425],"lanebakery.com":[425],"largescaleforums.com":[425,564],"laughingplace.com":[425],"laurenslatest.com":[425],"lavenderandmacarons.com":[425],"lavidanomad.com":[425],"lazyadmin.nl":[425],"leafyjournal.com":[425],"learnenglish.com":[425],"lemonsandlattes.com":[425],"lexiscleankitchen.com":[425],"lifeismessyandbrilliant.com":[425],"lifeissweeterbydesign.com":[425],"linuxgenie.net":[425],"listverse.com":[425],"littlebitsof.com":[425],"littlehouseoffour.com":[425],"littlesunnykitchen.com":[425],"littleworldofwhimsy.com":[425],"liveboldandbloom.com":[425],"liveeatlearn.com":[425],"livinglifeandlearning.com":[425],"lmld.org":[425],"louisianacookin.com":[425],"loveandlemons.com":[425],"loveandrenovations.com":[425],"lovefilipinofood.com":[425],"lovefromtheoven.com":[425],"lowcarblove.com":[425],"lucykatecrochet.com":[425],"luv2garden.com":[425],"lyricle.app":[425],"nerdburglars.net":[425],"nextofwindows.com":[425],"nexuspointnews.com":[425],"ninahendrick.com":[425],"nobiggie.net":[425],"norinesnest.com":[425],"notjustahousewife.net":[425],"nourish-and-fete.com":[425],"nourishingminimalism.com":[425],"nremtpracticetest.com":[425],"numstheword.com":[425],"nutritionistreviews.com":[425],"nycforfree.co":[425],"oilburners.net":[425],"oldhousesusa.com":[425],"omaddiet.com":[425],"omgchocolatedesserts.com":[425],"onebalancedlife.com":[425],"onebeautifulhomeblog.com":[425],"onepotdishrecipe.com":[425],"oneshetwoshe.com":[425],"onlineguitarbooks.com":[425],"optimizedportfolio.com":[425],"orangebloods.com":[425],"organizingmoms.com":[425],"orlando-parenting.com":[425],"ourhappymess.com":[425],"ourlifetastesgood.com":[425],"ourwovenjourney.com":[425],"outdoors.com":[425],"outdoortroop.com":[425],"overthebigmoon.com":[425],"uglyducklingbakery.com":[425],"uncovercolorado.com":[425],"uncovervietnam.com":[425],"unscramblex.com":[425],"upliftingmayhem.com":[425],"vanlifers.com":[425],"veganfamilyrecipes.com":[425],"veganfoodlover.com":[425],"vegehomecooking.com":[425],"veggiekinsblog.com":[425],"videochums.com":[425],"vincenzosplate.com":[425],"vintageleatherjackets.org":[425],"voyagebaltimore.com":[425],"webdesignerdepot.com":[425],"wendaful.com":[425],"weraveyou.com":[425],"wereintherockies.com":[425],"wereparents.com":[425],"whatihavelearnedteaching.com":[425],"whattogetmy.com":[425],"whereverwriter.com":[425],"wholesomemadeeasy.com":[425],"wideopenspaces.com":[425],"wildernessredefined.com":[425],"wildexplained.com":[425],"winning-homebrew.com":[425],"witchyspiritualstuff.com":[425],"withthewoodruffs.com":[425],"woodimprove.com":[425],"wordsaladgame.com":[425],"worldboxingnews.com":[425],"worldwarwings.com":[425],"wrappedinrust.com":[425],"wrestlecrap.com":[425],"yellowbrickhome.com":[425],"yogabasics.com":[425],"youhadmeatgardening.com":[425],"yourastrologyreading.com":[425],"yourfriendthenomad.com":[425],"yourguardianchef.com":[425],"yummiestfood.com":[425],"zardyplants.com":[425],"zenaskitchen.com":[425],"zenless.gg":[425],"zestforbaking.com":[425],"abudhabitravelplanner.com":[426],"accidentalhappybaker.com":[426],"accountantforums.com":[426],"acrylicpouring.com":[426],"addicted2decorating.com":[426],"addsaltandserve.com":[426],"adimesaved.com":[426],"afk.global":[426],"allthesvgs.com":[426],"allthingstarget.com":[426],"alphafoodie.com":[426],"alternativedish.com":[426],"alxnow.com":[426],"amandascookin.com":[426],"amazingclassiccars.com":[426],"amtraktrains.com":[426],"amytreasure.com":[426],"animalspot.net":[426],"antennaland.com":[426],"aplinsinthealps.com":[426],"appliancerepairforums.com":[426],"aquariumadvice.com":[426],"aquariumgenius.com":[426],"aquariumsource.com":[426],"areweranked.com":[426],"areyouscreening.com":[426],"aroundthenook.com":[426],"arrestyourdebt.com":[426],"artsandclassy.com":[426],"aseasyasapplepie.com":[426],"aspicyperspective.com":[426],"astrologyking.com":[426],"asvabpracticetests.com":[426],"attractiondiary.com":[426],"attractionsmagazine.com":[426],"aubreyskitchen.com":[426],"audiolgy.com":[426],"authority.pub":[426],"autismforums.com":[426],"averagesocialite.com":[426],"avforums.com":[426],"aviationa2z.com":[426],"awickedwhisk.com":[426],"awortheyread.com":[426],"azurelessons.com":[426],"b-inspiredmama.com":[426],"bakedambrosia.com":[426],"bakefromscratch.com":[426],"bakeorbreak.com":[426],"baketobefit.com":[426],"bakewithjamie.com":[426],"bakingbeauty.net":[426],"bakingforfriends.com":[426],"bakinghermann.com":[426],"bakingupmemories.com":[426],"balancingeverything.com":[426],"ball-pythons.net":[426],"barefeetinthekitchen.com":[426],"bargainbabe.com":[426],"baseballtrainingworld.com":[426],"basicswithbails.com":[426],"bassmagazine.com":[426],"beatofhawaii.com":[426],"beatthebudget.com":[426],"bevcooks.com":[426],"beyerbeware.net":[426],"beyondkimchee.com":[426],"bhookedcrochet.com":[426],"bikersrights.com":[426],"binkysculinarycarnival.com":[426],"biplaneforum.com":[426],"birdforum.net":[426],"birdnature.com":[426],"blendtw.com":[426],"blissfullylowcarb.com":[426],"blogofdoom.com":[426],"boatsafe.com":[426],"bostonterriersociety.com":[426],"brewerfanatic.com":[426],"brightgreendoor.com":[426],"bubbapie.com":[426],"budgetsavvydiva.com":[426],"build-basic.com":[426],"bunnymuffins.lol":[426],"busyfamilyrecipes.com":[426],"butternutbakeryblog.com":[426],"buythiscookthat.com":[426],"carlaaston.com":[426],"carrowaycrochet.com":[426],"caseihforum.com":[426],"castironketo.net":[426],"casualepicure.com":[426],"casualfoodist.com":[426],"casualgeographical.com":[426],"cathydiep.com":[426],"celebratednest.com":[426],"celebschitchat.com":[426],"centsationalstyle.com":[426],"cgdirector.com":[426],"chachingonashoestring.com":[426],"chachingqueen.com":[426],"chalkbucket.com":[426],"chascrazycreations.com":[426],"chefani.com":[426],"chemicalaid.com":[426],"chopstickchronicles.com":[426],"christinamariablog.com":[426],"christinascucina.com":[426],"ciaochowbambina.com":[426],"ciaoflorentina.com":[426],"cinenerdle2.app":[426],"circuitsforum.com":[426],"civicsquestions.com":[426],"classic-armory.org":[426],"cleverlysimple.com":[426],"closetfulofclothes.com":[426],"cocktailsandappetizers.com":[426],"codeshack.io":[426],"colorkit.co":[426],"comfyliving.net":[426],"comicyears.com":[426],"commonsensehome.com":[426],"competitionplus.com":[426],"constellation-guide.com":[426],"cookingwithayeh.com":[426],"copykat.com":[426],"cornercoffeestore.com":[426],"cottageonbunkerhill.com":[426],"countrydiaries.com":[426],"countryroadssourdough.com":[426],"courtneyssweets.com":[426],"cozinhalegal.com.br":[426],"cozydiyhome.com":[426],"craftberrybush.com":[426],"craftknights.com":[426],"cravethegood.com":[426],"creamofthecropcrochet.com":[426],"creepycatalog.com":[426],"crisslecrossle.com":[426],"crosswordanswers911.net":[426],"crunchtimekitchen.com":[426],"dadcooksdinner.com":[426],"dailysoapdish.com":[426],"dailywritingtips.com":[426],"danaberez.com":[426],"dancearoundthekitchen.com":[426],"dcurbanmom.com":[426],"deliacreates.com":[426],"delicioustable.com":[426],"delscookingtwist.com":[426],"desertblossomcrafts.com":[426],"designorate.com":[426],"destinationsanddesserts.com":[426],"destinyislands.com":[426],"dicecitysports.com":[426],"diffen.com":[426],"dimplesandtangles.com":[426],"dinneratthezoo.com":[426],"dinnerin321.com":[426],"dinnersdonequick.com":[426],"disabledveterans.org":[426],"dishingdelish.com":[426],"disneydreamer.com":[426],"displacedhousewife.com":[426],"diyswank.com":[426],"doesitreallywork.org":[426],"dogfoodsmart.com":[426],"dogsbestlife.com":[426],"dogsnet.com":[426],"dogster.com":[426],"dontwastethecrumbs.com":[426],"downhomeinspiration.com":[426],"downredbuddrive.com":[426],"dralpana.com":[426],"drinkswithdanica.com":[426],"driverbase.com":[426],"drkarenslee.com":[426],"droidviews.com":[426],"ducatiforum.com":[426],"fabeveryday.com":[426],"facilycasero.com":[426],"famivita.com.br":[426],"fantasydata.com":[426],"fantasyfootballranker.com":[426],"farmgirlgourmet.com":[426],"farmlifediy.com":[426],"fatherandus.com":[426],"feedingourflamingos.com":[426],"feelingfoodish.com":[426],"financestrategists.com":[426],"finearttutorials.com":[426],"fishforums.net":[426],"fivebarks.com":[426],"floorcritics.com":[426],"floridapanhandle.com":[426],"focusdailynews.com":[426],"fodmapeveryday.com":[426],"foodal.com":[426],"foodbymars.com":[426],"fooddoodles.com":[426],"foodiecrush.com":[426],"footprinthero.com":[426],"forgetsugarfriday.com":[426],"forkinthekitchen.com":[426],"forzafire.com":[426],"fouraroundtheworld.com":[426],"fpl.team":[426],"frameratetest.com":[426],"free-n8n-templates.com":[426],"freedomcardboard.com":[426],"freshaprilflours.com":[426],"freshoffthegrid.com":[426],"fridasofiaeats.com":[426],"fuelly.com":[426],"funattic.com":[426],"funhandprintartblog.com":[426],"funkyjunkinteriors.net":[426],"fynesdesigns.com":[426],"gameclubz.com":[426],"gamedayculture.com":[426],"gamezebo.com":[426],"gardenmyths.com":[426],"gardenzeus.com":[426],"gentlenursery.com":[426],"genxfinance.com":[426],"getmorevocab.com":[426],"getonmyplate.com":[426],"gigashock.com":[426],"gimmesomeoven.com":[426],"gingerdivine.com":[426],"gingersnapsbakingaffairs.com":[426],"gislounge.com":[426],"godairyfree.org":[426],"godandman.com":[426],"golfworkoutprogram.com":[426],"goodcarbadcar.net":[426],"goodhomeautomation.com":[426],"gopests.com":[426],"grantourismotravels.com":[426],"grassfedgirl.com":[426],"greatgrubdelicioustreats.com":[426],"grilledcheesesocial.com":[426],"grillinwithdad.com":[426],"gritsandgouda.com":[426],"gritsandpinecones.com":[426],"groovypost.com":[426],"growingajeweledrose.com":[426],"grownandflown.com":[426],"gsowners.com":[426],"gwens-nest.com":[426],"halicopteraway.com":[426],"happyhealthyeaters.com":[426],"happyhealthymama.com":[426],"happyheartyhome.com":[426],"hashtaginvesting.com":[426],"hawaii.com":[426],"hazyandhoppy.com":[426],"hdontap.com":[426],"hellohoneycomb.blog":[426],"herepup.com":[426],"hilltoprecipes.com":[426],"homeautomation.forum":[426],"homebrewtalk.com":[426],"homecookingadventure.com":[426],"homecookingmemories.com":[426],"homemadeandyummy.com":[426],"homemadebycarmona.com":[426],"homemadehooplah.com":[426],"homeoomph.com":[426],"homeschoolhappiness.com":[426],"honeywerehome.com":[426],"honkai.gg":[426],"hotelgyms.com":[426],"hotvehs.com":[426],"houseofdebt.org":[426],"howtomurderpests.com":[426],"hubbardbroadcasting.com":[426],"huddle.today":[426],"hugsandcookiesxoxo.com":[426],"humorliving.com":[426],"hundredpushups.com":[426],"hungryhealthyhappy.com":[426],"iankewks.com":[426],"ibreatheimhungry.com":[426],"idrlabs.com":[426],"igamemom.com":[426],"iloveclassicrock.com":[426],"indiepanda.net":[426],"indoorplaygroundforkids.com":[426],"inflatableblast.com":[426],"inflightfeed.com":[426],"inkatrinaskitchen.com":[426],"inkdecks.com":[426],"inkristaskitchen.com":[426],"insidetheupgrade.com":[426],"instafreshmeals.com":[426],"instantramen.com":[426],"internet-access-guide.com":[426],"intjsecrets.com":[426],"intmath.com":[426],"intoxicatedonlife.com":[426],"itrwrestling.com":[426],"itslivb.com":[426],"itsnotcomplicatedrecipes.com":[426],"mainelysubarus.com":[426],"maisondecinq.com":[426],"maisondepax.com":[426],"makefunprintables.com":[426],"makehealthyrecipes.com":[426],"makingsenseofcents.com":[426],"mallorynikolaus.com":[426],"mamacheaps.com":[426],"mamainstincts.com":[426],"manusmenu.com":[426],"mapofus.org":[426],"marcellinaincucina.com":[426],"marvelrivals.gg":[426],"masonjarcraftslove.com":[426],"mathmonks.com":[426],"maureenabood.com":[426],"mealplanpros.com":[426],"meatloafandmelodrama.com":[426],"meetways.com":[426],"meta-chart.com":[426],"mexicoinmykitchen.com":[426],"miketabor.com":[426],"milkglasshome.com":[426],"minecraftstation.com":[426],"mixop.net":[426],"mjsoffthehookdesigns.com":[426],"momdoesreviews.com":[426],"momlifemadeeasy.com":[426],"momlovesbaking.com":[426],"mommalew.com":[426],"mommylabornurse.com":[426],"mommymusings.com":[426],"mommyonpurpose.com":[426],"momooze.com":[426],"moneyzine.com":[426],"monkeyandmekitchenadventures.com":[426],"motherearthtravel.com":[426],"mountainmamacooks.com":[426],"mrishtanna.com":[426],"msshiandmrhe.com":[426],"munchygoddess.com":[426],"musclecarclub.com":[426],"musicpiechart.com":[426],"myadventuresacrosstheworld.com":[426],"mybakingaddiction.com":[426],"mychicobsession.com":[426],"myfrugalhome.com":[426],"myjoyfilledlife.com":[426],"mykitchenescapades.com":[426],"mylifeelsewhere.com":[426],"mysavings.com":[426],"myspicetrunk.com":[426],"mytrailco.com":[426],"mywinston-salem.com":[426],"paddlingmag.com":[426],"pagingsupermom.com":[426],"pancakerecipes.com":[426],"pantrymama.com":[426],"parapropracticetest.com":[426],"parkrangerjohn.com":[426],"pastatwins.com":[426],"pastrieslikeapro.com":[426],"pcosnutritionistalyssa.com":[426],"peaktoplate.com":[426],"peanutblossom.com":[426],"peasandcrayons.com":[426],"peelwithzeal.com":[426],"penaltyfile.com":[426],"penniesintopearls.com":[426],"pestleanalysis.com":[426,484],"petdogowner.com":[426],"pickerwheel.com":[426],"pickledbarrel.com":[426],"picksandparlays.net":[426,1023,1024,1025,1026,1027,1028],"pimylifeup.com":[426,503,963],"pinkpopdesign.com":[426],"pipeburn.com":[426],"pitcherlist.com":[426],"pivot-table.com":[426],"pkmncards.com":[426],"playtivities.com":[426],"playtolearnpreschool.us":[426],"plowingthroughlife.com":[426],"pocketchangegourmet.com":[426],"pokemap.net":[426],"prettymyparty.com":[426],"prettyprudent.com":[426],"pricematchguarantee.net":[426],"ptcbpracticetest.com":[426],"ptcgpocket.gg":[426],"pttrns.com":[426],"puppyweightcalculator.com":[426],"purelykaylie.com":[426],"purseblog.com":[426],"puttingmetogether.com":[426],"rainbowplantlife.com":[426],"raisinghealthyfamilies.com":[426],"randomgenerators.com":[426],"ratracerebellion.com":[426],"rctalk.com":[426],"readingmiddlegrade.com":[426],"recipesandplaces.com":[426],"recipesfromleftovers.com":[426],"recipeteacher.com":[426],"recipezazz.com":[426],"recteqforum.com":[426],"redandhoney.com":[426],"redbus2us.com":[426],"redcottagechronicles.com":[426],"redherringanswers.com":[426],"redtedart.com":[426],"reinventeddelaware.com":[426],"reneerenovates.com":[426],"reneeroaming.com":[426],"resin-expert.com":[426],"retrohousewifegoesgreen.com":[426],"returnpolicyguide.com":[426],"rhythmsofplay.com":[426],"ride.guru":[426],"rogerebert.com":[426],"rootsandradishes.com":[426],"rtwin30days.com":[426],"ruffledblog.com":[426],"runningonrealfood.com":[426],"runningtothekitchen.com":[426],"runtothefinish.com":[426],"salesforcefaqs.com":[426],"saltbuttersmoke.com":[426],"saltypearlcrochet.com":[426],"sasstrology.com":[426],"savorandsavvy.com":[426],"savoringitaly.com":[426],"savoryexperiments.com":[426],"sayyes.com":[426],"sciencefacts.net":[426],"scienceofpeople.com":[426],"scientificallysweet.com":[426],"scratchandstitch.com":[426],"screenidle.app":[426],"seasonalcravings.com":[426],"seededatthetable.com":[426],"seniortailwaggers.com":[426],"setup.gg":[426],"sheaffertoldmeto.com":[426],"sheetaki.com":[426],"shelikesmilk.com":[426],"shinesheets.com":[426],"shoutoutsouthcarolina.com":[426],"simplemadepretty.com":[426],"simplesimonandco.com":[426],"simplyhappenings.com":[426],"simplykinder.com":[426],"simplyquinoa.com":[426],"skilledgolf.com":[426],"skillscouter.com":[426],"skincarehero.com":[426],"smallfootprintfamily.com":[426],"smartdoglover.com":[426],"smartfundiy.com":[426],"smartringnews.com":[426],"smoking-meat.com":[426],"smoothdraw.com":[426],"snippetsofparis.com":[426],"snootysims.com":[426],"socialadventures.net":[426],"southerncastiron.com":[426],"southgeorgiastyle.com":[426],"spanishmama.com":[426],"spanishsabores.com":[426],"spguides.com":[426],"spiceography.com":[426],"spidersworlds.com":[426],"spiritanimaltest.org":[426],"spiritualmeanings.org":[426],"spoonfulofsi.com":[426],"sportsfoundation.org":[426],"sportstalkatl.com":[426],"spreadsheetpage.com":[426],"sprinkleofthis.com":[426],"statisticsglobe.com":[426],"statscrew.com":[426],"steamandbake.com":[426],"steerplanet.com":[426],"stephiecooks.com":[426],"stephreallife.com":[426],"stocktitan.net":[426],"streamscheme.com":[426],"stressfreemommies.com":[426],"studentdevos.com":[426],"stylebyemilyhenderson.com":[426],"succulentcity.com":[426],"sufficientself.com":[426],"sustainmycrafthabit.com":[426],"sweetlysplendid.com":[426],"sweetpealifestyle.com":[426],"sweetpeasandsaffron.com":[426],"sweetpeaskitchen.com":[426],"sweetsugarbelle.com":[426],"swoonhub.com":[426],"tampabaydatenightguide.com":[426],"tarantulaforum.com":[426],"tarathueson.com":[426],"tasteofreality.com":[426],"tasteslovely.com":[426],"tcdb.com":[426],"teaandinksociety.com":[426],"technologydots.com":[426],"techrt.com":[426],"techsiting.com":[426],"temeculablogs.com":[426],"thai-foodie.com":[426],"thatfoodiegirl.in":[426],"thatoregonlife.com":[426],"the5krunner.com":[426],"theadventuresatlas.com":[426],"thebeachhousekitchen.com":[426],"thebigmansworld.com":[426],"thecafesucrefarine.com":[426],"thecalculatorsite.com":[426],"thecambridgeconsultant.com":[426],"thecellguide.com":[426],"thecentsableshoppin.com":[426],"thechaosandtheclutter.com":[426],"thecheekychickpea.com":[426],"thecoconutmama.com":[426],"thecollector.com":[426],"thecottagejournal.com":[426],"thecountrycook.net":[426],"thecraftsmanblog.com":[426],"thecraftyblogstalker.com":[426],"thecreativefolk.com":[426],"theculinarycompass.com":[426],"thedeliciouscrescent.com":[426],"thedetroitbureau.com":[426],"theendlessappetite.com":[426],"thefriendlyredfox.com":[426],"thegamecrater.com":[426],"thegayglobetrotter.com":[426],"thegoldhive.com":[426],"thegraciouswife.com":[426],"thegradcafe.com":[426],"thehappypuppysite.com":[426],"theheirloompantry.co":[426],"thehiddenveggies.com":[426],"thehoneyhome.com":[426],"thehousethatlarsbuilt.com":[426],"theimpulsivebuy.com":[426],"theinspirationboard.com":[426],"thekindergartenconnection.com":[426],"theleftrough.com":[426],"themagicalslowcooker.com":[426],"themiracleofessentialoils.com":[426],"themomcreative.com":[426],"themorrismansionblog.com":[426],"themountainkitchen.com":[426],"thenicolechase.com":[426],"thenourishinggourmet.com":[426],"theottoolbox.com":[426],"thepastaqueen.cooking":[426],"thepeasantsdaughter.net":[426],"theperfectloaf.com":[426],"thephotoforum.com":[426],"thepointsinsider.com":[426],"thepopupprincess.com":[426],"theramblingredhead.com":[426],"thereviewgeek.com":[426],"thermo.kitchen":[426],"thesaltycooker.com":[426],"thesaltymarshmallow.com":[426],"thesaltysarge.com":[426],"theshabbycreekcottage.com":[426],"thesportsrush.com":[426],"thestitchinmommy.com":[426],"thestrive.co":[426],"thesugarhit.com":[426],"thethingswellmake.com":[426],"thethriftycouple.com":[426],"theunsealed.com":[426],"thevgnway.com":[426],"theviewfromgreatisland.com":[426],"thewave.ca":[426],"thewaystowealth.com":[426],"thezag.com":[426],"thisorganicgirl.com":[426],"tidbits-cami.com":[426],"tipsaholic.com":[426],"todaysdelight.com":[426],"topsecretrecipes.com":[426],"topshelfdiy.com":[426],"tortoiseknowledge.com":[426],"townandtourist.com":[426],"toyhabits.com":[426],"trailboss.org":[426],"treasuredtips.com":[426],"treasurenet.com":[426],"triedandtrueblog.com":[426],"true-north-kitchen.com":[426],"truemoneysaver.com":[426],"truity.com":[426],"trx-forum.com":[426],"turntablekitchen.com":[426],"twelveonmain.com":[426],"twistandtoast.com":[426],"twokooksinthekitchen.com":[426],"serial4.com":[428],"arena.gamesforthebrain.com":[429,430],"bestpuzzlesandgames.com":[429,430],"cointiply.arkadiumarena.com":[429,430],"games.amny.com":[429,430],"games.boston.com":[429,430],"games.centredaily.com":[429,430],"games.charlottegames.cnhinews.com":[429,430],"games.ledger-enquirer.com":[429,430],"games.macon.com":[429,430],"games.sanluisobispo.com":[429,430],"games.tri-cityherald.com":[429,430],"philly.arkadiumarena.com":[429,430],"puzzles.nola.com":[429,430],"xboxdynasty.de":[431],"fembedx.top":[436,437],"gogatv.net":[437],"temp-mail.africa":[447],"powerover.online":[448],"livesports4u.pw":[448],"webmaal.cfd":[448],"moviebaztv.com":[448],"filespace.com":[451,727],"trueachievements.com":[451],"truesteamachievements.com":[451],"myhentaicomics.com":[451,831],"moenime.com":[451],"tour-magazin.de":[451],"soft.cr3zyblog.com":[452,891,892,893],"p2pplay.pro":[453],"3minx.com":[455],"555fap.com":[455],"cnxx.me":[455],"kin8-av.com":[455],"madouqu.com":[456],"erotic-beauties.com":[457],"minecraft.buzz":[458],"rarepike.com":[458],"zone.msn.com":[459],"online-smss.com":[460,810],"carryflix.com":[460],"scan-hentai.net":[461],"iplark.com":[462],"sbazar.cz":[463],"tvasports.ca":[464],"abezara.com":[465],"kuyhaa.me":[467,823],"mail.com":[468,577],"hormuz.data-tracking.net":[468],"bgmateriali.com":[469],"zerioncc.pl":[470],"atozmath.com":[471,494,495,496,497,498,499],"twitchnosub.com":[472,837],"disneyembed.wtf":[473],"elamigosgamez.net":[474],"penterosa.lat":[475],"joymaxtr.net":[476],"dizipal1547.com":[477],"dizipal1559.com":[477],"dizipal1560.com":[477],"dizipal1572.com":[477],"dizipal1584.com":[477],"dizipal1587.com":[477],"dizipal1596.com":[477],"dizipal1599.com":[477],"trgoals1532.xyz":[478],"inattv1276.xyz":[478],"inattv1279.xyz":[478],"inattv1280.xyz":[478],"inattv1292.xyz":[478],"inattv1303.xyz":[478],"inattv1315.xyz":[478],"inattv1327.xyz":[478],"inattv1339.xyz":[478],"inattv1340.xyz":[478],"inattv1343.xyz":[478],"truyenqq.com.vn":[479],"pleated-jeans.com":[481],"gal-dem.com":[482,623],"uploadking.net":[483],"vulture.com":[485],"straatosphere.com":[486],"freepornsex.net":[486,550],"supermarches.ca":[487],"infocorp.io":[488],"arenascan.com":[490],"freelistenonline.com":[491],"quickporn.net":[492],"publicananker.com":[493],"restorbio.com":[493],"outerspace.com.br":[502],"hypebeast.com":[504],"studyinghuman6js.shop":[505],"siamblockchain.com":[509],"rule34video.co":[510],"ibeconomist.com":[511],"files.fm":[513],"fztvseries.live":[514],"tvseries.in":[514],"gamesrepacks.com":[516],"aegeanews.gr":[518],"thetoneking.com":[518],"play.discoveryplus.com":[520,1071,1072],"puzzleship.com":[521,862],"panel.skynode.pro":[523],"mysexgamer.com":[525],"sexgamescc.com":[525],"xnxx-sex-videos.com":[525],"xdld.pages.dev":[526],"radiocountrylive.com":[527],"rexxx.org":[528],"freepornxxxhd.com":[529],"shemalesin.com":[530],"insidertracking.com":[531],"baikin.net":[533],"tamilbrahmins.com":[536],"archpaper.com":[537,592],"rollstroll.com":[539],"justfamilyporn.com":[540],"indiansexstories2.net":[541],"kejoam.com":[542],"kelaam.com":[542],"krktcountry.com":[542],"kxbxfm.com":[542],"pornpapa.com":[546],"videojav.com":[546],"inhumanity.com":[547],"porngames.club":[551],"ytsubme.com":[552],"yt5s.com":[553],"mobile-tracker-free.com":[554],"wyze.com":[555],"joomlabeginner.com":[556],"ubuntudde.com":[557],"cempakajaya.com":[558,596,663,898],"cocomanga.com":[560],"lover937.net":[561,742,743],"desitelugusex.com":[562],"banned.video":[563],"madmaxworld.tv":[563],"dollarindex.org":[566],"stream.bunkr.ru":[567],"tv3play.skaties.lv":[568],"redirect.dafontvn.com":[569],"arldeemix.com":[570],"drawize.com":[572],"math.international":[578],"overeasy.club":[578],"urbanegger.com":[578],"animedb.in":[579],"romsgames.net":[580],"vrporn.com":[581],"odum.cl":[582],"lightsnovel.com":[583],"vebo1.com":[587],"theappstore.org":[588],"mboost.me":[589,590],"rlxtech24h.com":[593],"play.max.com":[594],"expresskaszubski.pl":[600],"shesfreaky.com":[601],"einrichtungsbeispiele.de":[602],"motorsport.uol.com.br":[606],"hotfm.audio":[610],"zeeplayer.pages.dev":[614],"super.cz":[617],"smartkhabrinews.com":[618,619],"diyphotography.net":[621],"sempreupdate.com.br":[622],"mixed.de":[623],"plaion.com":[624],"allcelebspics.com":[625],"hamzag.com":[625],"mirrorpoi.my.id":[625],"nekopoi.my.id":[625],"shmapp.ca":[625],"tv3monde.com":[625],"mephimtv.cc":[627],"fikper.com":[628,629],"abczdrowie.pl":[630],"kafeteria.pl":[630],"vpntester.org":[631],"photooxy.com":[633],"busuu.com":[634,635],"yunjiema.top":[644],"narviks.nl":[644],"cgaa.org":[645],"dvdrev.com":[646],"printablecreative.com":[647],"leak.sx":[648,649],"historyofroyalwomen.com":[651],"illustratemagazine.com":[652],"rgb.vn":[653],"jovemnerd.com.br":[654],"vod.pl":[655],"megadrive-emulator.com":[656,657],"yify-subtitles.org":[659],"tudongnghia.com":[660],"hentaibooty.com":[662],"tiktokrealtime.com":[663,895,896,897],"tvbanywherena.com":[668],"howdy.id":[669],"leechpremium.net":[673],"tourbobit.net":[674],"turbobif.com":[674],"turbobita.net":[674],"mjakmama24.pl":[677],"xhadult2.com":[678,679,680,681,682,683,684,685,686],"xhvictory.com":[678,679,680,681,682,683,684,685,686],"xhwide5.com":[678,679,680,681,682,683,684,685,686],"eodev.com":[687],"10gb.vn":[689],"pomofocus.io":[694],"restegourmet.de":[695],"fm-arena.com":[697],"bailiwickexpress.com":[698,1019],"drivemoe.com":[700],"dsharer.com":[700],"spontacts.com":[701],"deano.me":[702],"kickassanime.ch":[703],"treasl.com":[704],"fansubseries.com.br":[705],"video.pemersatu.org":[706],"ripleyfieldworktracker.com":[707],"cryptorank.io":[709,710],"indexsubtitle.cc":[712],"govexec.com":[713],"onlineweb.tools":[714],"porno-baguette.com":[715,716],"mais.sbt.com.br":[717,1046],"limiteddollqjc.shop":[718],"modrinth.com":[719],"phim1080.in":[720],"popcdn.day":[721],"vidhidepre.com":[722],"upscaler.stockphotos.com":[723],"daddylivestream.com":[724],"moneycontrol.com":[725,726],"player.vidplus.pro":[728],"vidplus.pro":[729],"roblox.com":[730,1065],"datavaults.co":[735,835,838,919,920,933,934,935,936,937,938,939,940,941,942,943],"file-upload.org":[735,923,933,934,935,936,937,938,939,940,941,942,943],"en-thunderscans.com":[736],"onlinesoccermanager.com":[737],"realmoasis.com":[738,739],"111movies.com":[740],"mconverter.eu":[741],"zalukaj.io":[744],"regenzi.site":[745],"reliabletv.me":[753],"boobsradar.com":[754,784,785],"fileplanet.com":[755],"handirect.fr":[756],"coempregos.com.br":[762],"foodiesgallery.com":[762],"gputrends.net":[764],"filmizleplus.cc":[765],"www.msn.com":[767,768,769,792],"camhub.world":[770],"op.gg":[773,774],"embed.wcostream.com":[775,1006],"sumax43.autos":[778],"moviediskhd.cloud":[779],"ghbrisk.com":[781],"reporterpb.com.br":[782],"bacasitus.com":[783],"katoikos.world":[783],"onlyssh.my.id":[786],"whyvpn.my.id":[786],"transfaze.com":[788],"jav.sb":[789],"vidnest.fun":[794,795],"goplay.ml":[794],"letemsvetemapplem.eu":[796,797],"1337x.fyi":[799],"download.yasir252.com":[800,801],"goodstream.one":[802],"2glho.org":[803,1004],"hmt6u.com":[803,1004],"l455o.com":[803,1004],"xcoic.com":[803,1004],"friv.com":[806,807],"bmamag.com":[808],"gradehgplus.com":[809],"kamehaus.net":[809],"crimsonscrolls.net":[816],"freegames.com":[817],"lacronicabadajoz.com":[818],"mahfda.com":[824],"dameungrrr.videoid.baby":[825],"talksport.com":[826,827,852,853],"xmorex.com":[828],"pics-view.com":[829],"atalantini.online":[830],"doubtnut.com":[832],"streamed.pk":[833],"youboxtv.com":[836],"softdevelopp.com":[840],"beta.plus.rtl.de":[841],"football365.com":[844],"javsub.my":[846],"9mod.com":[847],"play.1188.lv":[848],"jlaforums.com":[849,850],"maps.blitzortung.org":[851],"greeksubsmovies.me":[854],"ilforumdeibrutti.is":[855],"phototrans.net":[856],"uploadvr.com":[857],"jeechallenger.com":[858],"xprivo.com":[859],"anihq.cc":[860,861],"play.mercadolivre.com.br":[864,865],"playmate.to":[866],"tnlive.sk":[868],"kinob.net":[869,870],"kickasssubtitles.com":[871],"magazinelib.com":[872],"erogames.to":[873],"comix.ws":[874],"vidhigh-player.com":[876,877,878,879],"drop.carbikenation.com":[881,882,883],"tech5s.co":[881,882,883],"xtglinks.com":[884,925,926],"freethemesy.com":[885],"mtc4.igimsopd.com":[894],"gamezizo.com":[906],"lootdest.com":[908],"share.hntv.tv":[915,983,984,985],"xdl.my.id":[916],"tickhosting.com":[917],"3dsfree.org":[921,922],"bgmiconfig.ink":[929],"qr1.me-qr.com":[931],"coinclix.co":[932],"pythonjobshq.com":[958],"indeed.com":[960],"zillow.com":[960,982],"bbc.com":[961],"gizmodo.com":[962,1013,1014],"arsiv.mackolik.com":[964],"wnynewsnow.com":[965],"thaiairways.com":[966,967],"hikvision.com":[968,996,1001],"securegames.iwin.com":[969],"uol.com.br":[970,971,972,973],"neurotray.com":[974],"purepeople.com":[975],"vidaextra.com":[976],"prod.hydra.sophos.com":[977,999],"ioe.vn":[978,979],"reclameaqui.com.br":[980],"clickjogos.com.br":[981],"hdfcfund.com":[986],"user.guancha.cn":[987,988],"tatacommunications.com":[989],"suamusica.com.br":[990,991,992],"pruefernavi.de":[993,994],"iogames.space":[997],"dukeofed.org":[998],"ebc.com.br":[1000],"ridge.com":[1002],"firstinspires.org":[1003],"fo76db.com":[1007],"z13.web.core.windows.net":[1008],"web.core.windows.net":[1009],"casteloforte.com.br":[1011],"centerfabril.com.br":[1011],"forqueen.cz":[1011],"jollibee.com.vn":[1011],"up-shop.org":[1011],"yairalon.com.br":[1011],"msm-wroclaw.pl":[1012],"aiskillsnavigator.microsoft.com":[1013,1014],"boston.com":[1013,1014],"dollargeneral.com":[1013,1014],"soundcloud.com":[1013,1014,1037,1057,1058],"usaa.com":[1013,1014,1015],"gamerjournalist.com":[1018],"gameskinny.com":[1018],"commercialobserver.com":[1019],"competentedigitale.ro":[1019],"muddybootsanddiamonds.com":[1019],"oakvillenews.org":[1019],"fisglobal.com":[1020],"ingbank.pl":[1020],"life360.com":[1020],"optumbank.com":[1020],"paddypower.com":[1020],"tescobank.com":[1020],"tiaa.org":[1020],"nookgaming.com":[1021],"intercity.technology":[1022],"adria.gg":[1022],"badmouth1.com":[1023,1024,1025,1026,1027,1028],"jamaicaobserver.com":[1023,1024,1025,1026,1027,1028],"thatgossip.com":[1023,1024,1025,1026,1027,1028],"endbasic.dev":[1029],"fingerprint.com":[1029],"gofucker.com":[1031],"beeg.porn":[1031],"mangoparody.com":[1032],"pandamovie.in":[1032],"notebookcheck.net":[1033],"otherweb.com":[1034],"slant.co":[1038],"middletownpress.com":[1039],"nhregister.com":[1039],"columbian.com":[1040],"microsoft.com":[1041,1042],"msn.com":[1041],"redis.io":[1047],"galaxus.de":[1048],"terra.com.br":[1049],"trendyol.com":[1051,1052],"trendyol-milla.com":[1051,1052],"4game.com":[1053,1054],"shutterstock.com":[1055,1056],"natgeotv.com":[1059,1060],"preisjaeger.at":[1061],"pelando.com.br":[1062],"broomfieldenterprise.com":[1063],"coloradodaily.com":[1063],"excelsiorcalifornia.com":[1063],"journal-advocate.com":[1063],"marinij.com":[1063],"mcall.com":[1063],"mendocinobeacon.com":[1063],"discord.com":[1064],"deviantart.com":[1067],"archive.fo":[1068],"climaaovivo.com.br":[1069],"igniteseurope.com":[1070]},"not":{"dev.fingerprint.com":[1029],"docs.fingerprint.com":[1029]}});
