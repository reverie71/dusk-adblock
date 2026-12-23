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
})({"fixes":[["stopInterval","fireEvent","500"],["answerFetch","adsbygoogle"],["stopEval"],["set","nsShowMaxCount","0"],["answerFetch","toiads"],["set","objVc.interstitial_web",""],["stopInterval","adb"],["stopOnRead","__eiPb"],["stopListener","","adb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","SmartAdServerASMI"],["replaceText","script","\"adBlockWallEnabled\":true","\"adBlockWallEnabled\":false"],["removeJson","CLIENT_STORE_INITIAL_STATE.pageAggregation.advertisement.adBlockWallEnabled"],["removeJson","CLIENT_STORE_INITIAL_STATE.pageAggregation.advertisement.adsOn"],["fastTimeout","","10000"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","LieDetector"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["stopScript","setTimeout","admc"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopScript","$","window.open"],["stopWindows"],["answerXhr","googlesyndication"],["set","Object.prototype._getSalesHouseConfigurations","noopFunc"],["answerFetch","player-feedback"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Date.prototype.toUTCString"],["stopOnRead","Adcash"],["removeText","script","/adbl/i"],["stopScript","String.fromCharCode","shift"],["stopListener","","_0x"],["stopScript","addEventListener","displayMessage"],["stopOnRead","showAds"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["removeAttribute","onclick"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["set","adsEnabled","true"],["stopOnRead","document.dispatchEvent"],["stopScript","$","Adblock"],["stopOnRead","adBlockDetected"],["noPopAds"],["fastTimeout"],["stopOnRead","AaDetector"],["stopScript","puShown","/doOpen|popundr/"],["stopOnWrite","pURL"],["removeText","script","window.open"],["stopOnRead","btoa"],["stopOnWrite","AdBlockDetectorWorkaround"],["stopTimeout","/Adb|moneyDetect/"],["stopOnWrite","__htapop"],["stopListener","click","exopop"],["stopListener","/^(?:load|click)$/","popMagic"],["stopScript","document.createElement","script"],["stopOnWrite","atOptions"],["set","flashvars.adv_pre_vast",""],["stopListener","getexoloader"],["stopListener","","pop"],["stopOnRead","popns"],["set","Object.prototype.AdOverlay","noopFunc"],["set","tkn_popunder","null"],["stopOnStack","document.querySelector","detect"],["set","globalThis","null"],["stopOnRead","NREUM"],["set","adblock","false"],["stopOnWrite","popzone"],["set","FlixPop.isPopGloballyEnabled","falseFunc"],["stopListener","","/exo"],["stopTimeout","checkPub","6000"],["set","console.clear","undefined"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopListener","","_blank"],["stopOnRead","ExoLoader.addZone"],["stopOnWrite","encodeURIComponent"],["stopOnRead","console.clear"],["stopOnRead","popTimes"],["stopOnRead","phantomPopunders"],["stopScript","document.getElementById","undefined"],["set","adsenseadBlock","noopFunc"],["stopOnRead","exoJsPop101"],["stopTimeout","nextFunction","250"],["stopOnWrite","tiPopAction"],["stopListener","click","preventDefault"],["stopScript","document.querySelectorAll","popMagic"],["stopOnRead","__Y"],["stopTimeout","clientHeight"],["set","flashvars.adv_pause_html",""],["stopScript","btoa","BOOTLOADER_LOADED"],["stopTimeout","nextFunction","2000"],["stopWindows","_blank"],["stopOnRead","adblock"],["stopScript","getCookie"],["answerFetch","googlesyndication"],["stopOnWrite","adBlockDetected"],["stopTimeout","CANG","3000"],["stopListener","DOMContentLoaded","adlinkfly"],["stopScript","document.getElementById","adblock"],["fastInterval","counter","2000"],["stopTimeout","css_class"],["stopWindows","","10"],["stopScript","JSON.parse","atob"],["stopTimeout","debugger"],["stopOnRead","mm"],["stopOnRead","_sp_"],["answerFetch","method:HEAD"],["stopOnRead","popAdsClickCount"],["fastInterval","","","0"],["stopTimeout","redirectPage"],["answerXhr","ad_"],["stopListener","/^(?:click|mousedown)$/","popunder"],["stopScript","Math.floor","hilltop"],["stopOnRead","Aloader.serve"],["stopOnRead","app_vars.force_disable_adblock"],["set","adsBlocked","false"],["set","CaptchmeState.adb","undefined"],["stopOnRead","glxopen"],["stopScript","$","open"],["stopListener","load","adverts-top-container"],["stopTimeout","Adblock","5000"],["stopTimeout","disable","200"],["stopTimeout","CekAab","0"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","googletag"],["stopTimeout","_0x"],["set","adblockcheck","false"],["set","CnnXt.Event.fire","noopFunc"],["stopOnRead","BetterJsPop"],["stopTimeout","adblock"],["set","ads","true"],["stopScript","eval","replace"],["removeText","script","adsbygoogle"],["stopScript","jQuery","AdBlock"],["stopScript","document.createElement","onerror"],["stopTimeout","adsbygoogle"],["stopListener","click","_0x"],["stopTimeout","adblock_popup","500"],["stopOnRead","_0x311a"],["stopScript","crakPopInParams"],["stopScript","onload","onclick"],["set","flashvars.protect_block",""],["set","jQuery.adblock","false"],["stopTimeout","#rbm_block_active","1000"],["stopScript","$","#pageWrapper"],["stopScript","$","banner"],["stopTimeout","google_jobrunner"],["stopOnWrite","check"],["answerFetch","ads"],["answerFetch","doubleclick","length:10","{\"type\":\"cors\"}"],["stopScript","addEventListener","nextFunction"],["stopListener","click","trigger"],["removeText","script","FingerprintJS"],["stopScript","$","adblock"],["stopListener","mouseout","clientWidth"],["stopTimeout","adrecover"],["set","cmnnrunads","true"],["stopOnWrite","downloadJSAtOnload"],["fastTimeout","run"],["stopOnWrite","phtData"],["stopTimeout","window.open"],["stopTimeout","innerHTML"],["stopListener","load","autoRecov"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["set","flashvars.popunder_url",""],["stopOnRead","decodeURIComponent"],["set","check","true"],["answerXhr","ads"],["set","adblockEnabled","false"],["fastTimeout","","","0.02"],["stopOnRead","XMLHttpRequest"],["set","pogo.intermission.staticAdIntermissionPeriod","0"],["stopOnRead","localStorage"],["fastInterval","seconds"],["fastInterval","","","0.02"],["set","t","0"],["stopListener","click","_blank"],["stopOnRead","nombre_dominio"],["stopOnRead","String.fromCharCode"],["stopScript","document.documentElement","break;case $."],["stopTimeout","ai_adb"],["set","flashvars.logo_text",""],["removeText","script","/adb/i"],["stopTimeout","pum-open"],["stopOnStack","Math","inlineScript"],["set","showPremLite","true"],["stopTimeout","adblock","5"],["noBlockAdBlock"],["stopListener","","/adsbygoogle|initDetection/"],["stopScript","document.getElementById","block"],["stopScript","document.addEventListener","nextFunction"],["stopWindows","/^/","1"],["stopInterval","visibility","1000"],["stopOnRead","aclib"],["stopListener","scroll","_0x"],["set","doads","true"],["stopScript","document.write","iframe"],["set","jsUnda","noopFunc"],["stopOnRead","advads_passive_ads"],["stopOnWrite","showMsgAb"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["removeCookies","ref_cookie"],["stopOnRead","$REACTBASE_STATE.serverModules.push"],["stopTimeout","ipod"],["set","pr_okvalida","true"],["stopScript","btoa","href"],["stopOnWrite","adblockCheck"],["stopOnWrite","ExoSupport"],["stopScript","document.createElement","pop"],["stopTimeout","AdBlock"],["stopOnRead","detectAdBlock"],["stopOnRead","adsBlocked"],["removeAttribute","oncontextmenu"],["stopScript","encodeURIComponent","XMLHttpRequest"],["stopScript","disableItToContinue"],["set","flashvars.adv_start_html",""],["stopListener","popstate"],["set","adv","true"],["stopListener","/^(click|mousedown|mousemove|touchstart|touchend|touchmove)/","system.popunder"],["stopScript","loadTool","popping"],["stopTimeout","undefined"],["stopScript","$","modal"],["stopTimeout","adsBlocked"],["removeText","script","ExoLoader"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopTimeout","nextFunction"],["stopListener","","checkTarget"],["stopTimeout","blocker"],["answerXhr","doubleclick","length:10"],["stopOnRead","b2a"],["set","blockAdBlock","trueFunc"],["stopTimeout","bait"],["removeText","script","adblock"],["stopScript","$","ads"],["set","foundation.adPlayer.bitmovin","{}"],["answerXhr","homad-global-configs"],["replaceInXhr","/\"enabled\":\\s*true/","\"enabled\":false","svonm.com"],["set","window.__gv_org_tfa","undefined"],["stopOnRead","angular"],["stopListener","load","undefined"],["set","go_popup","{}"],["stopScript","$","offsetHeight"],["stopScript","globalThis","break;case"],["stopTimeout","purple_box"],["answerXhr","adsbygoogle"],["set","detectAdblock","noopFunc"],["stopOnRead","adblockDetector"],["stopOnRead","adblockDetect"],["stopListener","","show"],["stopScript","addEventListener","google_ad_client"],["stopTimeout","Detected","500"],["stopTimeout","mdp"],["set","letShowAds","true"],["set","ulp_noadb","true"],["set","adsbygoogle.loaded","true"],["set","xxSetting.adBlockerDetection","false"],["set","Drupal.behaviors.adBlockerPopup","null"],["stopScript","decodeURIComponent","ai_"],["stopTimeout","bADBlock"],["stopListener","DOMContentLoaded","AdBlock"],["removeText","script","window[_0x"],["stopOnRead","ea.add"],["stopListener","mouseleave","NativeDisplayAdID"],["stopTimeout","ads"],["stopListener","DOMContentLoaded","adsBlocked"],["stopOnStack","encodeURIComponent","inlineScript"],["stopOnRead","_cpp"],["set","sgpbCanRunAds","true"],["stopScript","addEventListener","AdBlocker"],["stopScript","document.addEventListener","adsBlocked"],["stopListener","DOMContentLoaded","script[data-domain="],["stopTimeout",".call(null)","10"],["removeText","script","DisplayAcceptableAdIfAdblocked"],["removeText","script","adslotFilledByCriteo"],["stopOnStack","Math.random","/injectedScript.*inlineScript/"],["removeText","script","/==undefined.*body/"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["stopListener","click","popMagic"],["addHtml","head","<div id=\"popads-script\" style=\"display: none;\"></div>"],["stopListener","","popMagic"],["stopScript","WebAssembly","Promise"],["stopScript","setTimeout","l.parentNode.insertBefore(s"],["stopScript","document.createElement","target.appendChild(s"],["stopScript","document.dispatchEvent","myEl"],["set","flashvars.mlogo",""],["stopOnRead","adver.abFucker.serve"],["stopTimeout","appendChild"],["replaceText","script","a.onerror","xxx"],["stopTimeout","offsetWidth","2000"],["replaceText","script","adv_","no_adv_","condition","kt_player.swf","sedCount","10"],["removeText","script",";}}};break;case $."],["stopScript","Math","zfgloaded"],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopScript","navigator","break;case $."],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["stopScript","JSON","break;case"],["stopOnStack","Math.random","/\\st\\.[a-zA-Z]*\\sinlineScript/"],["answerXhr","outbrain"],["stopListener","DOMContentLoaded","window.open"],["removeText","script","wpadmngr.com"],["stopScript","Date.prototype.toISOString","wpadmngr.com"],["stopScript","navigator","FingerprintJS"],["stopScript","addEventListener","HTMLAllCollection"],["set","univresalP","noopFunc"],["stopListener","DOMContentLoaded","history.go"],["stopListener","click","puTSstrpcht"],["fastInterval","timer"],["stopWindows","!/prcf.fiyar|themes|pixsense|.jpg/"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopEvalIf","js_func_decode_base_64"],["stopEvalIf","adsbygoogle"],["stopOnStack","document.querySelectorAll","/(?=^(?!.*(https|injectedScript)))/"],["removeText","script","/decodeURIComponent\\(escape|fairAdblock/"],["stopOnStack","document.getElementById","fairAdblock"],["stopCall","eval","\"/chp_?ad/\"","prevent"],["removeText","script","onerror"],["removeText","script","adsBlocked"],["stopOnWrite","ai_front"],["stopListener","load","abDetectorPro"],["stopTimeout","ai_"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["removeText","script","deblocker"],["set","tie.ad_blocker_detector","false"],["stopScript","document.createElement","admiral"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","admiral","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/window\\.admiral|adblockerDisabled/","excludes",",\\\""],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)/","excludes",",\\\""],["removeText","script","window.admiral","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["removeText","script","/adblockerDisabled|\\.cmd\\.unshift|admiral/","excludes",",\\\""],["set","gnt.x.uam","undefined","runAt","interactive"],["stopListener","error","blocker"],["stopScript","admiral"],["removeJsonInFetch","ads","","propsToMatch","/runtime-config"],["replaceText","script","/admiral-initializer\\\\\",\\\\\"children\\\\\":\\\\\"[^\"]+\\\\\"/","admiral-initializer\\\",\\\"children\\\":\\\"\\\""],["stopTimeout","error-report.com"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeText","script","HTMLIFrameElement"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["set","loadShield","noopFunc"],["set","adLight","true"],["set","objAd.loadAdShield","noopFunc"],["removeJson","RT-1562-AdShield-script-on-Huffpost"],["replaceArgument","Element.prototype.setAttribute","1","{\"value\": \"(function(){let link=document.createElement('link');link.rel='stylesheet';link.href='//image.ygosu.com/style/main.css';document.head.appendChild(link)})()\"}","condition","error-report"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["stopInnerHtml","script","html-load.com"],["set","disableAdShield","true"],["stopTimeout","[native code]","500"],["replaceArgument","document.getElementById","0","json:\"freestar-bootstrap\"","condition","/^[A-Z][a-z]+_$/"],["removeText","script","adrecover.com"],["stopListener","load","error-report.com"],["removeText","script","head.appendChild.bind"],["removeText","script","/^\\(async\\(\\)=>\\{function.{1,200}head.{1,100}\\.bind.{1,900}location\\.href.{1,100}\\}\\)\\(\\);$/"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","/:\\[?window,/"],["removeText","script","&&window,"],["removeText","script","void 0||window,"],["removeText","script","void 0 || window,"],["removeText","script",").join(String.fromCharCode"],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["removeText","script","/admiral|adshield/"],["editJsonInFetch",".featureFlags.*[?.featureName==\"AdShield\"]","propsToMatch","/configs"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["removeText","script","/\"__adblocker\"|\"data-sdk\"/"],["stopScript","String.prototype.match","__adblocker","/^data:/"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock/i"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["stopScript","WebAssembly","atob"],["removeAttribute","style","#over"],["set","document.ontouchend","null"],["set","document.onclick","null"],["replaceResult","Array.prototype.shift","/^.+$/s","","condition","https"],["stopOnStack","HTMLElement.prototype.click","_0x"],["replaceText","script","(isNoAds)","(true)"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["stopEvalIf","setInterval"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["stopScript","document.write","unescape"],["removeText","script","/detect/i"],["removeText","script","popundersPerIP"],["removeJson","ads playerAds"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["answerFetch","mode:no-cors"],["set","NMAFMediaPlayerController.vastManager.vastShown","true"],["stopScript","document.addEventListener","fakeAd"],["answerFetch","/doubleclick|ad-delivery|googlesyndication/"],["removeText","script","dataLayer"],["stopScript","document.addEventListener","window.open"],["stopTimeout","offsetHeight"],["answerFetch","doubleclick"],["set","googletag._loaded_","true"],["stopListener","DOMContentLoaded","bait"],["removeText","script","offsetHeight"],["stopTimeout","backRedirect"],["stopOnWrite","adv_pre_duration"],["stopOnWrite","adv_post_duration"],["stopListener","click","pop_"],["replaceText","script","window.lazyLoadOptions =","if(typeof ilk_part_getir===\"function\"){ilk_part_getir()}window.lazyLoadOptions =","sedCount","1"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["editJson",".*[?.linkurl^=\"http\"]"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["replaceText","script","shouldShowAds() ?","false ?"],["stopScript","document.addEventListener","Popunder"],["stopTimeout","height"],["stopListener","load","/AdBlock/i"],["stopEvalIf","show"],["stopTimeout","showModal"],["stopListener","DOMContentLoaded",".ready"],["replaceText","script","vastTag","v"],["set","WebSite.plsDisableAdBlock","null"],["stopOnRead","NoAdBlock"],["stopScript","url","Math.random"],["stopTimeout","eabdModal"],["stopScript","$",".show"],["stopOnStack","$","/(?=^(?!.*(https)))/"],["stopScript","$","samAdBlockAction"],["stopScript","RegExp","googlebot"],["set","isContentBlocked","falseFunc"],["stopOnRead","GetWindowHeight"],["stopListener","","/pop|wm|forceClick/"],["fastInterval","counter","*"],["stopListener","load","block"],["stopListener","DOMContentLoaded","adblock"],["local","lastRedirect","true"],["removeText","script","contextmenu"],["stopOnWrite","HTMLElement.prototype.insertAdjacentHTML"],["stopTimeout","googletag"],["stopOnRead","canRunAds"],["stopListener","error"],["set","openWindow","noopFunc"],["stopTimeout","Check"],["stopOnRead","checkCookieClick"],["stopWindows","!vidmoly"],["removeJson","data.attributes.ssaiInfo.forecastTimeline data.attributes.ssaiInfo.vendorAttributes.nonLinearAds data.attributes.ssaiInfo.vendorAttributes.videoView data.attributes.ssaiInfo.vendorAttributes.breaks.[].ads.[].adMetadata data.attributes.ssaiInfo.vendorAttributes.breaks.[].ads.[].adParameters data.attributes.ssaiInfo.vendorAttributes.breaks.[].timeOffset"],["removeXml","xpath(//*[name()=\"MPD\"][.//*[name()=\"BaseURL\" and contains(text(),'dash_clear_fmp4') and contains(text(),'/a/')]]/@mediaPresentationDuration | //*[name()=\"Period\"][./*[name()=\"BaseURL\" and contains(text(),'dash_clear_fmp4') and contains(text(),'/a/')]])","",".mpd"],["stopInterval",".offsetHeight"],["stopListener","DOMContentLoaded","offsetHeight"],["stopScript","document.getElementById","body"],["answerFetch","adsbygoogle.js"],["removeAttribute","onclick","a[href][onclick^=\"getFullStory\"]"],["removeText","script","parentNode.removeChild"],["stopScript","atob","parentNode.removeChild"],["set","DHAntiAdBlocker","true"],["stopScript","ishop_codes"],["stopOnWrite","__aaZoneid"],["stopOnWrite","app_advert"],["stopScript","__tnt","compatibility"],["stopOnRead","history.replaceState"],["stopOnStack","setTimeout","adsBlocked"],["stopOnRead","ai_run_scripts"],["replaceText","script","document.head.appendChild","xxx"],["stopScript","jQuery","ads"],["fastTimeout","download","1100"],["stopOnWrite","__spotSettings"],["stopScript","onload","fetch"],["stopOnStack","Math.floor",""],["stopTimeout","Adb"],["answerXhr","googlesyndication","length:10"],["straightenLinks","a[href^=\"https://link.asiaon.top/full?api=\"][href*=\"&url=aHR0c\"]","?url -base64"],["editJsonInFetch",".pageProps.__APOLLO_STATE__.*[?.__typename==\"AotSidebar\"]","propsToMatch","/_next/data"],["removeJsonInFetch","pageProps.__TEMPLATE_QUERY_DATA__.aotFooterWidgets","","propsToMatch","/_next/data"],["removeJson","props.pageProps.data.aotHomepageTopBar props.pageProps.data.aotHomepageTopBar props.pageProps.data.aotHeaderAdScripts props.pageProps.data.aotFooterWidgets"],["fastInterval","counter--"],["stopScript","document.createElement","_htas"],["fastTimeout","load_ads"],["set","google_unique_id","6"],["stopOnStack","document.createElement","make_rand_div"],["cookie","downloadbypass","1","",""],["stopOnStack","_pop"],["stopListener","load","checkAdblock"],["stopScript","$","adsbygoogle"],["stopWindows","!bowfile.com"],["answerFetch","cloudfront.net/?"],["removeAttribute","href|target|data-onclick","a[id=\"dl\"][data-onclick^=\"window.open\"]","stay"],["answerXhr","googlesyndication","a.getAttribute(\"data-ad-client\")||\"\""],["stopOnStack","setTimeout","ads"],["setAttribute","#dooplay_player_content .source-box iframe.metaframe[data-src]:not([src])","src","[data-src]"],["stopOnStack","HTMLSelectElement","Object"],["stopOnStack","String.prototype.charCodeAt","https"],["answerXhr","/^/"],["stopScript","b2a"],["answerXhr","/analytics|livestats/"],["stopScript","onload","iframe"],["stopScript","Math","localStorage['\\x"],["fastTimeout","() => n(t)","*"],["fastTimeout","() => t()","*"],["stopScript","document.getElementById","AdBlock"],["set","Object.prototype.ads.nopreroll_","true"],["removeText","script","popunder"],["stopScript","jQuery","No"],["set","HP_Scout.adBlocked","false"],["stopEvalIf","adblock"],["stopScript","Math","String.fromCharCode"],["removeJson","ads"],["removeFromPlaylist","/,ad\\n.+?(?=#UPLYNK-SEGMENT)/gm","/uplynk\\.com\\/.*?\\.m3u8/"],["fastInterval","counter"],["set","Object.prototype.enableInterstitial","false"],["stopScript","$","adsBlocked"],["stopTimeout","/show|document\\.createElement/"],["set","ads","undefined"],["stopScript","String.fromCharCode","ai_adb"],["answerXhr","/coinzillatag|czilladx/"],["stopOnRead","Script_Manager"],["stopOnRead","Script_Manager_Time"],["stopOnWrite","bullads"],["stopScript","eval","decodeURIComponent"],["stopListener","/click|mousedown/","catch"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["set","google.ima.OmidVerificationVendor","{}"],["stopScript","document.write","lycos_ad"],["stopScript","String.fromCharCode","replace"],["removeText","script","googlesyndication"],["answerFetch","vlitag"],["stopOnRead","Object.prototype.loadCosplay"],["stopOnRead","Object.prototype.loadImages"],["set","pandaAdviewValidate","true"],["set","init_welcome_ad","noopFunc"],["editJsonInFetch",".adShowPreload=false","propsToMatch","/getPreloaderInfo"],["editJsonInFetch",".adShowAfterGame=false","propsToMatch","/getPreloaderInfo"],["fastTimeout","[native code]","5000"],["editJsonInFetch",".freewheel.prerolls=false","propsToMatch","/player"],["editJsonInFetch",".freewheel.midrolls=false","propsToMatch","/player"],["answerFetch","imasdk"],["stopOnRead","afStorage"],["stopScript","document.getElementById","fakeElement"],["set","document.onclick",""],["removeXml","xpath(//*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start | //*[name()=\"Period\"][not(.//*[name()=\"SegmentTimeline\"])][not(.//*[name()=\"ContentProtection\"])] | //*[name()=\"Period\"][./*[name()=\"BaseURL\"]][not(.//*[name()=\"ContentProtection\"])])","","/-vod-.+\\.mpd/"],["set","displayAds","0"],["stopScript","$","wbar"],["stopListener","","document.body"],["set","adt","0"],["set","vastEnabled","false"],["answerXhr","czilladx"],["stopTimeout","ga"],["set","two_worker_data_js.js","[]"],["stopOnRead","antiAdBlockerHandler"],["stopListener","DOMContentLoaded","adsSrc"],["answerFetch","google-analytics"],["stopScript","jQuery","modal"],["stopTimeout","myTestAd"],["stopTimeout","click"],["removeText","script","/AdBlock/i"],["stopCall","eval","\"adsBlocked\""],["removeJson","stream.insertion.adSession stream.insertion.points stream.insertion stream.sources.*.insertion pods.0.ads"],["removeJson","ads.metadata ads.document ads.dxc ads.live ads.vod"],["stopEvalIf","String.fromCharCode"],["fastTimeout","redirectpage","13500","0.001"],["stopTimeout","offsetHeight","100"],["answerFetch","/adoto|googlesyndication/"],["removeJson","props.sponsoredAlternative"],["fastInterval","consoleLoaded?clearInterval"],["removeText","script","insertAdjacentHTML"],["stopOnRead","aoAdBlockDetected"],["stopTimeout","displayMessage"],["removeText","script","adb"],["removeText","#text","【広告】"],["replaceText","script","/devtoolsDetector\\.launch\\(\\)\\;/"],["click",["button[data-testid=\"close-modal\"]"]],["stopTimeout","onDetected"],["removeAttribute","href","a[href*=\"torrentico.top/sim/go.php\"]"],["removeJson","success.page.spaces.player.widget_wrappers.[].widget.data.intervention_data"],["editJson",".props.pageProps.page.blocks.*[?..resource^=\"nc-ad\"]"],["set","navigator.userAgent","{\"value\": \"Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile/15E148 Safari/604.1\"}"],["set","navigator.standalone","true"],["stopCall","Storage.prototype.setItem","searchCount"],["set","google.ima.settings.setDisableFlashAds","noopFunc"],["fastInterval","counter","1000","0.001"],["stopTimeout","akadb"],["removeText","script","liedetector"],["stopTimeout","/[a-z]\\(!0\\)/","800"],["set","FAVE.settings.ads.ssai.prod.clips.enabled","false"],["set","FAVE.settings.ads.ssai.prod.liveAuth.enabled","false"],["set","FAVE.settings.ads.ssai.prod.liveUnauth.enabled","false"],["removeJsonInFetch","ssaiInfo fallback.ssaiInfo","","propsToMatch","/playbackInfo"],["removeJsonInXhr","ssaiInfo fallback.ssaiInfo","","propsToMatch","/playbackInfo"],["removeXml","xpath(//*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start | //*[name()=\"Period\"][.//*[name()=\"BaseURL\" and contains(text(),\".prd.media.\")]])","","/dash.mpd"],["stopOnStack","decodeURIComponent","autoptimize"],["set","loadpagecheck","noopFunc"],["set","art3m1sItemNames.affiliate-wrapper","\"\""],["set","di.app.WebplayerApp.Ads.Adblocks.app.AdBlockDetectApp.startWithParent","false"],["removeText","script","/eval.*RegExp/"],["set","settings.adBlockDetectionEnabled","false"],["set","flashvars.video_click_url",""],["removeText","script","Symbol.iterator"],["removeText","script","Exo"],["stopInterval","banner"],["removeText","script","/window\\[\\'open\\'\\]/"],["set","toggleAdBlockInfo","falseFunc"],["set","HTMLImageElement.prototype.onerror","undefined"],["stopScript","$","googleAdUrl"],["replaceText","script","clickCount === numberOfAdsBeforeCopy","numberOfAdsBeforeCopy >= clickCount"],["fastTimeout","-1","*","0.001"],["answerXhr","/googlesyndication|nitropay/"],["stopOnWrite","uBlockActive"],["stopListener","click","ShouldShow"],["removeAttribute","href","[href*=\"jump\"]","stay"],["stopInterval","a0b"],["answerFetch","/outbrain|criteo|thisiswaldo|media\\.net|ohbayersbur|adligature|quantserve|srvtrck|\\.css|\\.js/"],["stopTimeout","","2000-5000"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["fastTimeout","0x","*"],["stopListener","click","location.href"],["removeJson","adtagparameter","enabled"],["stopTimeout","warn"],["stopOnRead","adc"],["set","majorse","true"],["stopTimeout","readyWait"],["stopOnRead","document.body.style.backgroundPosition"],["stopCall","Node.prototype.removeChild","/^\\[object HTMLImageElement\\]$/","prevent","/emojis8\\.js:/"],["addHtml","html","<img src=\"x:\" style=\"display:none\" onerror=\"(()=>{const u=x=>CryptoJSAesJson.decrypt(x,'yourmumandjerome').split('autoptimize').join('%61utoptimize');if(typeof window.tea==='string'){let l=document.createElement('link');l.rel='stylesheet';l.setAttribute('href',u(window.tea));document.head.prepend(l);return}let v;Object.defineProperty(window,'tea',{configurable:true,get(){return v},set(x){v=x;document.write('<link rel=stylesheet href='+u(x)+'>')}})})();this.remove()\">"],["fastInterval","/attachonce == false/","800","0.001"],["removeText","script","imgSrc"],["removeText","script","document.createElement(\"script\")"],["removeJson","adRequest"],["set","nitroAds.abp","true"],["removeText","script","/fairAdblock|popMagic/"],["session","realm.Oidc.3pc","$remove$"],["set","tmDetectAdBlocker","falseFunc"],["set","consentGiven","true"],["removeText","script","aclib.runPop"],["stopScript","document.readyState","mdpDeblocker"],["removeText","script","catch"],["removeJsonInFetch","adDetails","","propsToMatch","/secure?"],["replaceText","script","var _Hasync","jfun_show_TV();var _Hasync"],["set","Object.prototype.ADBLOCK_DETECTION",""],["editJson",".features.*[?.slug==\"adblock-detection\"].enabled=false"],["fastInterval","/count|verify|isCompleted/","","0.001"],["answerFetch","/outbrain|adligature|quantserve|adligature|srvtrck/"],["stopListener","DOMContentLoaded","leaderboardAd"],["stopScript","document.addEventListener","#leaderboardAd"],["stopOnRead","popurl"],["removeText","script","=\");"],["answerFetch","/ethicalads\\.io|nitropay\\.com/"],["set","HTMLImageElement.prototype.onload","undefined"],["stopListener","load","img"],["set","Image.prototype.complete","false"],["stopCanvas","2d"],["set","Element.prototype.getBoundingClientRect","undefined"],["stopTimeout",".length"],["set","HTMLImageElement.prototype.naturalWidth","240"],["stopInnerHtml","#artifactFileContent"],["removeText","script","m9-ad-modal"],["stopWindows","/aff|jump/"],["stopWindows","!/mlbbox\\.me|_self/"],["replaceText","script","/\\$\\(['\"]\\.play-overlay['\"]\\)\\.click.+/s","document.getElementById(\"mainvideo\").src=srclink;player.currentTrack=0;})})","condition","srclink"],["stopWindows","!nikaplayer.com"],["removeText","script","LieDetector"],["removeJsonInFetch","data.[-].inner.ctaCopy","","propsToMatch","?page="],["replaceText","script","(self.__next_f=","[\"timeupdate\",\"durationchange\",\"ended\",\"enterpictureinpicture\",\"leavepictureinpicture\",\"loadeddata\",\"loadedmetadata\",\"loadstart\",\"pause\",\"play\",\"playing\",\"ratechange\",\"resize\",\"seeked\",\"seeking\",\"suspend\",\"volumechange\",\"waiting\"].forEach((e=>{window.addEventListener(e,(()=>{const e=document.getElementById(\"player\"),t=document.querySelector(\".plyr__time\");e.src.startsWith(\"https://i.imgur.com\")&&\"none\"===window.getComputedStyle(t).display&&(e.src=\"https://cdn.plyr.io/static/blank.mp4\",e.paused&&e.plyr.play())}))}));(self.__next_f=","sedCount","1"],["answerFetch","/gampad/ads?"],["set","Object.prototype.DetectByGoogleAd","noopFunc"],["removeText","script","/adbl/i","stay","1"],["local","ad_free_expiry","9999999999999"],["set","HTMLScriptElement.prototype.onerror","undefined"],["removeText","script","navigator.userAgent"],["stopTimeout","document['\\x"],["replaceText","script","vid.vast","//vid.vast"],["answerXhr","outbrain.com","outbrain"],["answerXhr","s4.cdnpc.net/front/css/style.min.css","slider--features"],["answerXhr","s4.cdnpc.net/vite-bundle/main.css","data-v-d23a26c8"],["answerXhr","cdn.taboola.com/libtrc/san1go-network/loader.js","feOffset"],["stopOnWrite","adbEnableForPage"],["removeText","script","/h=decodeURIComponent|popundersPerIP|wpadmngr|popMagic/"],["stopOnStack","clearTimeout","/\\b[a-z] inlineScript:/"],["answerFetch","googletagmanager","length:10"],["set","adsSlotRenderEndSeen","true"],["removeText","script","==\"]"],["stopCall","DOMTokenList.prototype.add","\"-\""],["stopScript","$","cdgPops"],["set","document.referrer","json:\"1\""],["stopWindows","_blank","1"],["removeText","script","/adsBlocked|\"popundersPerIP\"/"],["removeText","script","ab.php"],["cookieAndReload","godbayadblock","godbayadblock"],["removeClass","froc-blur","","stay"],["cookie","download-counter","1","",""],["set","Object.prototype._adsDisabled","true"],["removeCookies","/__adblocker|ccuid/"],["removeText","script","__adblocker"],["session","_x_popped","{}"],["removeText","script","/alert|brave|blocker/i"],["stopOnStack","document.createElement","onload"],["stopOnStack","XMLHttpRequest","/(?=^(?!.*(_next)))/"],["removeText","script","/delete window|popundersPerIP|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopWindows","!/^\\/|_self|alexsports|nativesurge/"],["stopTimeout","location.replace","100"],["stopScript","EventTarget.prototype.addEventListener","open"],["stopTimeout","bait.remove"],["removeJson","*","rot_url"],["removeJson","*","pop_type"],["stopTimeout","fired"],["stopListener","click","PopURL"],["stopWindows","/^ [-\\d]/"],["removeText","script","destroyContent"],["removeText","script","/dismissAdBlock|533092QTEErr/"],["fastInterval","timeleftlink","1000","0.001"],["stopListener","click","handlePopup"],["removeText","script","debugger"],["stopListener","play","openPopunder"],["removeText","script","decodeURIComponent"],["stopTimeout","sub"],["stopWindows","!notunmovie"],["replaceText","script","playerUnlocked = false","playerUnlocked = true"],["removeText","script","isWindows"],["removeText","script","/adConfig|'ph'/"],["removeText","script","/FingerprintJS|Adcash/"],["editJsonInFetch",".metadata.hideAds=true","propsToMatch","a2d.tv/play/"],["removeText","script","/pirate/i"],["stopListener","load","/await|clientHeight/"],["stopTimeout","Function"],["set","prads","[]"],["replaceArgument","String.prototype.split","this","","condition","null,http"],["set","wgAffiliateEnabled","false"],["set","ads","null"],["set","openUp","noopFunc"],["removeText","script","/h=decodeURIComponent|popundersPerIP|popup|\\.onerror|WebAssembly/i"],["stopScript","EventTarget.prototype.addEventListener","window.open"],["set","KAA.state.revspot","undefined"],["set","KAA.state.popads","undefined"],["stopListener","","/popMagic|shield/"],["stopInterval","enforceVideoShield"],["set","__US_CONFIG__.ads.adblock_measure_enabled","false"],["set","__US_CONFIG__.ads.adblock_wall_enabled","false"],["set","__US_CONFIG__.ads.urls"],["removeJsonInFetch","*.*","","propsToMatch","/api/banners"],["stopListener","DOMContentLoaded","checkBanners"],["addHtml","#juicy-ads-banner > div[data-juicy-ads-slot] > div","<iframe></iframe>"],["addHtml","head","<img src=\"x\" onerror=\"'use strict';const DocumentElement=document.documentElement,Observer=new MutationObserver(()=>{var e,t;const n=document.querySelector('main #juicy-ads-banner');if(!n)return;const o=Object.keys(n).find(e=>e.startsWith('__reactFiber$')),i=o?n[o]:void 0;'function'==typeof(null===(t=null===(e=null==i?void 0:i.child)||void 0===e?void 0:e.memoizedProps)||void 0===t?void 0:t.onAdClick)&&(i.child.memoizedProps.onAdClick(),Observer.disconnect())});Observer.observe(DocumentElement,{childList:!0,subtree:!0,attributes:!0});\">"],["removeText","script","/_0x|'innerHTML'/"],["set","ConFig.config.ads","json:{\"pause\":{\"state\":{}}}"],["replaceText","script","let ConFig","var ConFig"],["replaceText","script","\"markers\":","\"nomarkers\":","condition","premidroll"],["stopListener","click","fireAd"],["stopWindows","!youtu"],["local","_ad_last","$now$"],["editJson",".isAdFree=true"],["replaceArgument","String.prototype.indexOf","0","json:\"none\"","condition","VAST"],["removeText","script","adbWarn"],["stopListener","DOMContentLoaded","popup-dialog-id"],["stopTimeout","utilAds"],["removeText","script","globalThis.innerWidth"],["removeText","script","blur"],["removeText","script",".offsetParent"],["set","__kbAdBait","true"],["answerFetch","tag.min.js"],["stopListener","DOMContentLoaded","isBlocked"],["removeText","script",".offsetHeight"],["answerXhr","just-detect-adblock","thistextshouldbethere"],["set","HTMLScriptElement.prototype.onload","noopFunc"],["stopListener","","enforce"],["answerFetch","highperformanceformat"],["set","adb_failed","false"],["replaceText","script","= '30'","= '0'"],["removeText","script",".open","includes","\\\\x20*"],["removeJsonInXhr","stream.insertion","","propsToMatch","/video/auth/media"],["set","akamaiDisableServerIpLookup","noopFunc"],["set","Object.prototype.adService.initialize","noopFunc"],["set","ga","noopFunc"],["replaceText","script","adsEnabled:true","adsEnabled:false"],["set","_satellite","{}"],["set","newPageViewSpeedtest","noopFunc"],["stopInterval","setInterval"],["stopScript","KeenTracking"],["fastInterval","skipAdSeconds","","0.02"],["answerXhr","/recommendations."],["set","Object.prototype.setDisableFlashAds","noopFunc"],["set","DD_RUM.addTiming","noopFunc"],["set","listingGoogleEETracking","noopFunc"],["set","pa","{}"],["set","optimizely","{}"],["set","optimizely.initialized","true"],["set","iom","{}"],["set","_conv_q","{}"],["set","_conv_q.push","noopFunc"],["set","_satellite.track","noopFunc"],["set","Sentry","{}"],["set","fingerprint","{}"],["set","get_fingerprint","noopFunc"],["set","dataLayer.push","noopFunc"],["set","s","{}"],["set","s.tl","noopFunc"],["replaceText","script","var ISMLIB","!function(){const o={apply:(o,n,r)=>(new Error).stack.includes(\"refreshad\")?0:Reflect.apply(o,n,r)};window.Math.floor=new Proxy(window.Math.floor,o)}();var ISMLIB"],["set","gtm","{}"],["set","gtm.trackEvent","noopFunc"],["set","pa.sendEvent","noopFunc"],["set","RISKX","{}"],["set","RISKX.go","noopFunc"],["set","RISKX.setSid","noopFunc"],["set","_uxa","{}"],["set","_uxa.push","noopFunc"],["set","Sentry.onLoad","noopFunc"],["stopScript","Math.random","parseInt(localStorage['\\x"],["set","OffscreenCanvas.prototype.getContext","undefined"],["stopInterval","=== false"],["stopOnStack","Element.prototype.removeChild","/blocked|tick/"],["removeText","script","String.fromCharCode"],["stopScript","fetch","_0x","/^data:/"],["stopScript","atob","new Function(atob("],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["stopScript","document.getElementsByTagName",".pubads"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["removeText","script","\"v4ac1eiZr0\""],["removeText","script","admiral"],["set","OfflineAudioContext","undefined"],["set","navigator.bluetooth","undefined"],["answerFetch","body:browser"],["set","_hjSettings","undefined"],["set","google_tag_manager","undefined"],["removeText","script","/join\\(\\'\\'\\)/"],["removeText","script","/^Function\\(\\\"/"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["removeCookies","_ALGOLIA","when","scroll keydown"],["removeJson","require.0.3.0.__bbox.define.[].2.is_linkshim_supported"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","a[href^=\"https://click.linksynergy.com/deeplink?id=\"][href*=\"&murl=\"]","?murl"],["straightenLinks","a[href*=\"?\"][href*=\"&url=http\"]","?url"],["straightenLinks","a[href*=\"?\"][href*=\"&u=http\"]","?u"],["straightenLinks","a[href^=\"https://shopping.yahoo.com/rdlw?\"][href*=\"gcReferrer=http\"]","?gcReferrer"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","a.autolinker_link[href*=\".com/t/\"][href*=\"url=http\"]","?url"],["removeCookies","realm.cookiesAndJavascript"],["removeCookies","MicrosoftApplicationsTelemetryDeviceId","when","scroll keydown"],["removeCookies","MicrosoftApplicationsTelemetryFirstLaunchTime"],["cookie","Geo","OK","",""],["removeCookies","kt_ips"],["removeCookies","/_pcid|_pctx|amp_|cX|incap/","when","scroll keydown"],["local","/amplitude|lastUtms|gaAccount|cX|_ls_ttl/","$remove$"],["session","_cX_S","$remove$"],["stopAnimation","cX_atfr"],["removeCookies","ajs_anonymous_id","when","scroll keydown"],["removeCookies","/ppid$/"],["removeCookies","/ph_phc|remark_lead/","when","scroll keydown"],["local","remark_lead","$remove$"],["session","/^ph_phc/","$remove$"],["cookie","fw_se","","0","","domain",".hpplus.jp"],["cookie","fw_uid","","0","","domain",".hpplus.jp"],["local","/^fw_/","$remove$"],["removeCookies","device_id"],["local","/sales-ninja|snj/","$remove$"],["local","/__anon_id|browserId/","$remove$"],["local","/mixpanel/","$remove$"],["cookie","attribution_user_id","","0","","domain",".typeform.com"],["straightenLinks","a[href*=\"https://www.dealabs.com/visit/\"][title^=\"https://\"]","[title]"],["straightenLinks","a[href*=\"https://www.mydealz.de/visit/\"][title^=\"https://\"]","[title]"],["session","nxt_is_incognito","false"],["removeCookies","/^DEVICEFP/"],["cookie","DEVICEFP","00000000000","","","domain",".hoyoverse.com"],["cookie","DEVICEFP_SEED_ID","","0","","domain",".hoyoverse.com"],["cookie","DEVICEFP_SEED_TIME","","0","","domain",".hoyoverse.com"],["local","/adthrive|ccuid|at_sticky_data|geo-location|OPTABLE_/","$remove$"],["session","/previous/","$remove$"],["set","adthrive._components.start","noopFunc"],["answerFetch","tvid.in/log/"],["answerXhr","excess.duolingo.com/batch"],["answerXhr","t.wayfair.com/b.php?"],["set","navigator.sendBeacon","noopFunc"],["answerFetch","mparticle.com"],["answerFetch","pluto.smallpdf.com"],["answerXhr","/eventhub\\.\\w+\\.miro\\.com\\/api\\/stream/"],["answerXhr","s73cloud.com/metrics/"],["removeText","script","sendFakeRequest"],["stopInterval","fetch"],["answerFetch","litix.io"],["answerXhr","brightline.tv"]],"sites":{"tvtoday.de":[0,250,284],"allmusic.com":[1,343],"wowescape.com":[1],"leechpremium.link":[1,48,289],"decrypt.day":[1],"discover-sharm.com":[1],"vintagesexpass.com":[2,124],"xxx-image.com":[2,25,37,182,224,225],"fuskator.com":[2,274],"finexxxvideos.com":[2,124],"grannyfuckxxx.com":[2,124],"teenhubxxx.com":[2,124],"vintagepornnew.com":[2,124],"ifreefuck.com":[2,124],"whitexxxtube.com":[2,124],"sextubedot.com":[2,124],"sexlargetube.com":[2,124],"tubepornstock.com":[2,124],"xfuckonline.com":[2,124],"cnnamador.com":[2,70,231,301,302,438,439,440],"timesofindia.indiatimes.com":[3,4,8,9,913],"economictimes.indiatimes.com":[5,6],"culture-informatique.net":[7,326],"divinelifestyle.com":[7],"myfunkytravel.com":[7],"panlasangpinoymeatrecipes.com":[7],"lizs-early-learning-spot.com":[7,212,213],"ledauphine.com":[7,212,213],"ultimateninjablazingx.com":[7,212,213],"utahsweetsavings.com":[7,212,213],"drrtyr.mx":[8],"paperzonevn.com":[9],"happypenguin.altervista.org":[9],"eska.pl":[9],"areatopik.com":[10],"nullforums.net":[10],"truthnews.de":[10],"crazydl.net":[10],"babiato.tech":[10],"turkishaudiocenter.com":[10],"storefront.com.ng":[10],"bild.de":[11,12,13,14,359,386],"spiele.bild.de":[15],"al.com":[16,342,345,854,855,856],"alphr.com":[16,398],"maxisciences.com":[16,359,379],"mlive.com":[16,342,345,854,855,856],"neonmag.fr":[16],"schoener-wohnen.de":[16,247,284],"wizhdsports.fi":[17],"animeid.tv":[17],"freecardano.com":[17],"onhockey.tv":[17],"buffstreamz.com":[17,234],"claplivehdplay.ru":[18,191],"dlive.sx":[18,289],"ianimes.one":[18],"jointexploit.net":[18,289],"soccerworldcup.me":[18,163,205,737,738],"vik1ngfile.site":[18,102,163],"cesoirtv.com":[19,368,865,866,867,868,869,870],"huffingtonpost.com":[19],"eurogamer.de":[20],"reddflix.com":[21,25,96],"mp4mania1.net":[21],"realgfporn.com":[22,44,54,63,64,65,66],"teenpornvideo.xxx":[22],"imx.to":[22,255,289],"dump.xxx":[22,25,54],"cumshotlist.com":[22],"dfiles.eu":[23],"downloadpirate.com":[23,102,255],"asiaontop.com":[24,96,117,502,503,504,505,506],"voici.fr":[24,359,361,388,820],"mynakedwife.video":[25],"videoszoofiliahd.com":[25,122],"fullxxxmovies.net":[25],"eplsite.uk":[25,56],"orsm.net":[25],"pornj.com":[25],"mybestxtube.com":[25,51],"xecce.com":[25],"pornlift.com":[25],"einfachtitten.com":[25,69,299],"pornozebra.com":[25,69,299,501],"rpmplay.xyz":[25],"cutearn.net":[25,48,125],"vevioz.com":[25,48,125,305],"animesite.net":[25],"computercrack.com":[25],"downloadgames.info":[25],"megamovies.org":[25],"moviefree2.com":[25],"siteflix.org":[25],"superapk.org":[25],"watchmovies2.com":[25],"gload.to":[25,549],"almohtarif-tech.net":[26],"subtitles.cam":[27],"sunporno.com":[28,85,290],"asiansex.life":[28,96],"oosex.net":[28,51,96],"tube-teen-18.com":[28],"xxx-asian-tube.com":[28],"animecast.net":[29,96],"mobility.com.ng":[29],"newstvonline.com":[29],"papagiovannipaoloii.altervista.org":[29],"riverdesdelatribuna.com.ar":[29],"world4.eu":[29,494],"javhoho.com":[29,96],"spaste.com":[30],"architecturaldigest.com":[30],"brides.com":[30,359],"jaysndees.com":[30,204],"filerice.com":[31],"mangoporn.net":[32,51,57,58,873],"picturelol.com":[32,44],"empflix.com":[32,78,79,80],"donkparty.com":[32,89],"clasicotas.org":[32,189],"0xxx.ws":[32,36],"fullhdxxx.com":[32,44,60,229,230],"webtor.io":[32],"gomo.to":[32,128,289,305],"savesubs.com":[32],"slaughtergays.com":[32,49],"all3do.com":[32,36,309,404,405,406],"do0od.com":[32,36,191,404,405,406],"caseyimpactstation.com":[32,82,255,407],"christopheruntilpoint.com":[32,82,255,407],"garylargeavailable.com":[32,82,255,407],"matthewhotelscience.com":[32,82,255,407],"mikaylaarealike.com":[32,82,255,407],"emturbovid.com":[32,171,414,415],"mdbekjwqa.pw":[32,145,416],"gettapeads.com":[32,38,289,417,418,419],"tapelovesads.org":[32,38,191,303,417,418,419],"watchadsontape.com":[32,38,309,417,418,419,697],"luluvid.com":[32,289,293,309,318,420,421,422],"vtplayer.online":[32,137],"novelaplay.com":[32,83,436],"twistedporn.com":[32],"siteunblocked.info":[32,177,463,464],"booru.eu":[32,96],"borwap.xxx":[32,45,96],"longporn.xyz":[32,45,96],"xvideos.name":[32,96],"sbot.cf":[32],"keepvid.pw":[32],"fifaultimateteam.it":[32,196],"hindimovies.to":[32,289,303,537],"videos.remilf.com":[32],"mega4upload.net":[32,309],"watchmalcolminthemiddle.com":[32],"dinnerexa.com":[32],"coverapi.space":[32],"westmanga.org":[32],"tinyzonetv.se":[32],"xvideos2.com":[32,639],"arbitrarydecisions.com":[32,309,659],"bysedikamoum.com":[32,309,659],"bysefujedu.com":[32,309,659],"bysejikuar.com":[32,309,659],"bysewihe.com":[32,309,659],"g9r6.com":[32,309,659],"forexwikitrading.com":[32,493],"roystream.com":[32,113,191,303],"erothots.co":[32],"7mm003.cc":[32],"7mmtv.sx":[32,96,676],"godriveplayer.com":[32],"g-porno.com":[32],"embed.hideiframe.com":[32],"playtube.tv":[32],"vegamovies3.org":[32],"casthill.net":[32,205,737,738],"sterham.net":[32,38,205,737,738],"porn00.org":[32,83,96],"oimsmosy.fun":[32,528],"series9movies.com":[32,631],"linksheild.site":[32,309],"viper.to":[32],"animixstream.com":[32],"primevid.click":[32,423],"animelok.xyz":[32,789],"indoav.com":[32],"balbums.st":[32],"spotsaver.net":[32],"0123movie.space":[32],"a6iqb4m8.xyz":[32,528],"jmzkzesy.xyz":[32,528],"ge-map-overlays.appspot.com":[33,146],"idealfollow.in":[33],"nurulislam.org":[33,336],"sportnews.to":[33,105,580,581,719,720],"webmatrices.com":[33],"animehub.ac":[33],"infidrive.net":[33,636],"crn.com":[33],"svetatnazdraveto.bg":[33,105,567],"mrscript.net":[33],"player.glomex.com":[34,35],"tz.de":[34,284,371,865,866,867,868,869,870],"footballstream.tv":[36],"nbastream.tv":[36],"moviesxxx.cc":[36,92,96],"x24.video":[36,92],"hispasexy.org":[36,71,279,289],"evfancy.link":[38],"tous-sports.ru":[38,309],"pepperlivestream.online":[38],"flostreams.xyz":[38],"sansat.link":[38],"mahajobwala.in":[39],"hesgoal-vip.to":[39],"imagenesderopaparaperros.com":[40,48,125],"letmejerk5.com":[41,44],"aofsoru.com":[42],"ikaza.net":[43],"pornodoido.com":[44],"befap.com":[44,94],"canalporno.com":[44],"teensexvideos.me":[44],"mysexybabes.com":[45,85],"nakedbabes.club":[45,85,232],"imgbaron.com":[45],"sikwap.xyz":[45,426],"super-games.cz":[45],"eroticity.net":[45],"porncoven.com":[45],"bs.to":[46,95],"4download.net":[47,161],"onle.co":[47],"ufreegames.com":[47],"otomi-games.com":[47,71,83,96],"rgl.vn":[48],"exey.io":[48,226,227,306],"cybertechng.com":[48,253],"apksvip.com":[48,125],"bblink.com":[48],"myshrinker.com":[48],"tlin.me":[48,305],"faucetcrypto.net":[48,550,577],"pornoman.pl":[49,96,149],"lebahmovie.com":[49],"line25.com":[49],"classicpornbest.com":[49,184,229],"18girlssex.com":[49,296],"mypussydischarge.com":[49,53,96],"gourmandix.com":[49],"freehardcore.com":[49],"pervclips.com":[49],"freep.com":[50,342,353],"gottanut.com":[51],"18asiantube.com":[51],"classicpornvids.com":[51],"dirtytubemix.com":[51],"amateur-twink.com":[51],"frostytube.com":[51],"gayboyshd.com":[51,96],"justababes.com":[51],"ohueli.net":[51],"onlygoldmovies.com":[51],"ytboob.com":[51],"wife-home-videos.com":[51],"nylondolls.com":[51],"beermoneyforum.com":[52],"freebitcoin.win":[53,127],"faresgame.com":[53],"iptvspor.com":[53],"kollhong.com":[53],"getmega.net":[53,305],"kontrolkalemi.com":[53],"wgzimmer.ch":[53],"share1223.com":[53],"techmyntra.net":[55,306],"siriusfiles.com":[55],"pbabes.com":[56],"noxx.to":[56,273],"supertelevisionhd.com":[56],"gayforfans.com":[59,69,96],"down.dataaps.com":[59],"filespayouts.com":[59],"parents.at":[61],"bestgames.com":[62],"readcomicsonline.ru":[66],"sexuhot.com":[67,492],"amateur8.com":[68,498,551],"sortporn.com":[68,498],"18tube.sex":[69],"punishworld.com":[69,96,629],"blackpornhq.com":[70,96],"deephot.link":[71],"japangaysex.com":[71,83,289],"premiumporn.org":[71,289,425],"rat.xxx":[71,208],"porndig.com":[72,73],"videos.porndig.com":[74],"sh.st":[75],"lavozdigital.es":[76],"news-und-nachrichten.de":[77],"tempr.email":[77],"trust.zone":[77],"serengo.net":[81],"playhydrax.com":[82,203,408,409,410,411,412,413],"rabbitstream.net":[82],"besthdgayporn.com":[83,96,425],"braflix.win":[83,786],"desikamababa.com":[83],"fullxcinema1.com":[83],"hornyfap.tv":[83],"jav-forum.com":[83,96],"kahanighar.com":[83],"mangarawjp.me":[83],"mangatv.net":[83],"manhwa68.com":[83],"pantieshub.net":[83,752],"pastelink.net":[83],"pelimeli.com":[83],"pinayflix.me":[83],"shemale6.com":[83,289,885],"sharinghubs.com":[83],"smarttrend.xyz":[83],"panuvideo.com":[83,142,294,584,585],"pornforrelax.com":[84,298],"sexybabesart.com":[85],"favefreeporn.com":[85],"onlygayvideo.com":[85,96],"badjojo.com":[86],"pixnbrqwg.sbs":[87,322,323],"pixkfjtrkf.shop":[87,322,323],"imgthbm.shop":[87,322,323],"imgjvmbbm.shop":[87,322,323],"imgjbxzjv.shop":[87,322,323],"imgjmgfgm.shop":[87,322,323],"imgxxbdf.sbs":[87,322,323],"imgqbbds.sbs":[87,322,323],"imgbvdf.sbs":[87,322,323],"imgnnnvbrf.sbs":[87,322,323],"repelis.net":[88],"deepbrid.com":[90,91],"xianzhenyuan.cn":[90],"k511.me":[90],"devdrive.cloud":[90],"allporncomic.com":[92,220],"pendekarsubs.us":[93],"3dhentai.club":[96],"allcelebs.club":[96],"animeidhentai.com":[96],"anusling.info":[96],"asianpornfilms.com":[96],"asianteenagefucking.com":[96],"banglachoti-story.com":[96],"bbw6.com":[96],"bestcam.tv":[96],"bestgrannies.com":[96],"bestjavporn.com":[96],"bigwank.com":[96],"birdurls.com":[96,289,305],"bjhub.me":[96],"blackamateursnaked.com":[96],"bondagevalley.cc":[96],"bootyexpo.net":[96,224],"bustmonkey.com":[96],"bustyfats.com":[96],"cervezaporno.com":[96],"chubbyelders.com":[96],"clicporn.com":[96],"criollasx.com":[96,750],"cutiecomics.com":[96],"daftsex.biz":[96,749],"domahatv.com":[96],"eroasmr.com":[96,453],"eroclips.org":[96],"eztvtorrent.co":[96],"famosas-desnudas.org":[96],"famousnipple.com":[96],"fattubevideos.net":[96],"freegayporn.me":[96],"fuxnxx.com":[96],"gayboystube.top":[96],"gelbooru.com":[96],"ggbases.com":[96],"glavmatures.com":[96],"greensmut.com":[96],"hcbdsm.com":[96],"hentai-hot.com":[96],"hentai-ia.com":[96,289],"hentairead.com":[96],"indianxxx.us":[96],"ingyenszexvideok.hu":[96],"japteenx.com":[96],"jav380.com":[96],"javhun.com":[96,289],"javjavhd.com":[96],"javpan.net":[96],"jotea.cl":[96],"juicy3dsex.com":[96],"justsexpictures.com":[96],"lewdweb.net":[96],"lustteens.net":[96],"mamochki.info":[96],"mangaforfree.com":[96,315],"manhwahentai.me":[96],"maxjizztube.com":[96],"meetdownload.com":[96],"mespornogratis.com":[96],"milftoon.xxx":[96],"mobileporn.cam":[96],"mommy-pussy.com":[96],"mydesibaba.com":[96],"mygalls.com":[96],"nsfwalbum.com":[96],"nudemomshots.com":[96],"nyaatorrent.com":[96],"phim85.com":[96],"picspornamateur.com":[96],"porn3dx.com":[96],"porndude.tv":[96],"porngun.net":[96],"pornhex.com":[96],"pornissimo.org":[96,152],"porntin.com":[96],"pornvibe.org":[96],"ramdomlives.com":[96],"rusteensex.com":[96],"thefantazy.com":[96],"thothd.com":[96],"truyenvn.dev":[96],"tubepornnow.com":[96],"uniqueten.net":[96,289],"upicsz.com":[96],"videosputas.xxx":[96],"vipporns.com":[96],"x-videos.name":[96],"xhamsterteen.com":[96],"xxxhub.cc":[96],"xxxxselfie.com":[96],"youngbelle.net":[96],"freeshot.live":[96,289,680],"tyler-brown.com":[96,497],"sbchill.com":[97,115],"javleaked.com":[97],"thewebflash.com":[98],"discordfastfood.com":[98],"camflow.tv":[99,151,176,193,228,297],"dorkly.com":[100],"gentlemansgazette.com":[100,398],"skinnyms.com":[100,398],"thehappierhomemaker.com":[100,398],"yoima2.hatenablog.com":[101],"paste-drop.com":[102,634,635],"usersdrive.com":[102,188,683,684],"manhwaclub.net":[102,315,758],"kaa.lt":[102,255,770,771,772,773,774],"apps2app.com":[102,795],"worldaide.fr":[103],"kino-zeit.de":[104],"ghscanner.com":[105,336],"theusaposts.com":[105],"globlenews.in":[105],"mathsspot.com":[105],"snapwordz.com":[105,403],"custommapposter.com":[105],"zippyshare.day":[105],"carbuzz.com":[105,355,532],"hotcars.com":[105,532,856],"polygon.com":[105,355,532],"thegamer.com":[105,342,354,355,532,856],"thesportster.com":[105,135,532],"play.starsites.fun":[105],"forum.thresholdx.net":[105],"ridvanmau.com":[106],"luxurydreamhomes.net":[106],"minutolivre.com":[106],"svapo.it":[106],"notiziemusica.it":[106],"hdmotori.it":[107],"zpaste.net":[108,129,289],"seeitworks.com":[109],"gawbne.com":[110],"satcesc.com":[111,326],"apfelpatient.de":[111],"hdgay.net":[112],"sportsonline.si":[113,672],"forgepattern.net":[113,205],"embed.nana2play.com":[114,509],"kinoking.cc":[115,289,800],"hblinks.pro":[115],"speedtest.net":[116],"livingstondaily.com":[116,353],"bowfile.com":[117,163,191,311,516,517,518,519],"karaokegratis.com.ar":[117],"rinconpsicologia.com":[117,326],"sempredirebanzai.it":[117],"filmex.to":[117],"tradingref.com":[117,706],"lnk.news":[118,119,120],"easylinkref.com":[119],"frkn64modding.com":[121],"hdbraze.com":[123],"acutetube.net":[124],"curto.win":[125,162],"studybullet.com":[126,326,525],"acienciasgalilei.com":[130],"smsget.net":[131,132],"kjanime.net":[133],"klartext-ne.de":[134],"laurasia.info":[134],"mmo69.com":[134],"ysokuhou.blog.jp":[134],"valuable.hatenablog.com":[134],"gaget.hatenablog.com":[134],"lib.hatenablog.com":[134],"godtube.com":[135,349],"epicstream.com":[135],"selfhacked.com":[135,398],"coolsoft.altervista.org":[136],"ocregister.com":[138,905],"redlandsdailyfacts.com":[138,905],"saratogian.com":[138,905],"tampabay.com":[138],"trentonian.com":[138,905],"dailydemocrat.com":[138,905],"orovillemr.com":[138,905],"redbluffdailynews.com":[138,905],"richhioon.eu":[139],"player.hdgay.net":[139],"tvnet.lv":[140],"benzinpreis.de":[140,671],"sssam.com":[141],"downloadcursos.top":[142],"cardiagn.com":[142,264],"electomania.es":[142],"moddedguru.com":[142],"apkmagic.com.ar":[142,179],"7xm.xyz":[142,586],"omeuemprego.online":[143],"andiim3.com":[144],"freeshib.biz":[145,557],"googleapis.com.de":[147],"freegamescasual.com":[148],"camvideos.org":[150,151],"sexcams-24.com":[152,176],"tuotromedico.com":[153],"phoneswiki.com":[153],"25yearslatersite.com":[153],"bisceglielive.it":[154],"contractpharma.com":[155],"happi.com":[155],"mpo-mag.com":[155],"printedelectronicsnow.com":[155],"savevideo.me":[156],"wcoanimedub.tv":[157],"ohorse.com":[158],"dotabuff.com":[159],"clamor.pl":[159],"govtportal.org":[159],"s0ft4pc.com":[160,241],"globalssh.net":[161],"cheatglobal.com":[161],"larvelfaucet.com":[161,204,466],"addonbiz.com":[161],"hiphopa.net":[163,289,311,326],"sms-receive.net":[164],"smallseotools.com":[165,166],"comnuan.com":[167],"gsm1x.xyz":[168,169],"donk69.com":[170],"viralharami.com":[171,747],"juneauharborwebcam.com":[172],"portmiamiwebcam.com":[172],"macwelt.de":[173,284,343,348,855],"geo.de":[173,247],"animesexclip.com":[174,175],"candyteenporn.com":[174,175],"daddyfuckmovies.com":[174,175],"hentaiporn.me":[174,175],"hotanimevideos.com":[174,175],"hotasianpussysex.com":[174,175],"originalteentube.com":[174,175],"pornjapanesesex.com":[174,175],"retrosexfilms.com":[174,175],"xhamster-art.com":[174,175],"xnxxjapon.com":[174,175],"xxxanimevideos.com":[174,175],"xxxvideo.asia":[174,175],"xxxyoungtv.com":[174,175],"love4porn.com":[176,495],"shush.se":[178],"taming.io":[179],"globfone.com":[179],"thuglink.com":[180],"voipreview.org":[180],"file.magiclen.org":[181],"pogo.com":[183],"ladepeche.fr":[184],"claimbits.io":[185],"legionpeliculas.org":[186,187],"saveshared.com":[190,304],"5moviess.com":[191],"7starmv.com":[191],"9anime.pe":[191],"blogesque.net":[191],"gocast.pro":[191,303],"imagelovers.com":[191,203,411,412],"mp3fusion.net":[191,306],"myflixertv.to":[191,303],"naijachoice.com.ng":[191],"radamel.icu":[191],"tvpclive.com":[191,289],"uptomega.net":[191,309],"vadbam.net":[191],"vidspeed.cc":[191],"xoxocomic.com":[191],"xsportbox.com":[191],"zoechip.cc":[191],"mlbbox.me":[191,309,696,759],"mashtips.com":[192,398],"nxbrew.net":[194,332],"streamhentaimovies.com":[195],"barchart.com":[197,398],"tagblatt.ch":[198],"gamershit.altervista.org":[199],"senpa.io":[199],"duden.de":[200],"ratemyteachers.com":[201],"uyduportal.net":[202],"rosefile.net":[202],"vidlii.com":[204,243,267],"checkfiletype.com":[204],"afasiaarchzine.com":[204],"pcso-lottoresults.com":[204],"hornpot.net":[205,737,738],"ninguno.cc":[205,736,738],"beautypageants.indiatimes.com":[206],"0rechner.de":[207],"uptostream.com":[209],"citynow.it":[210],"filesharing.io":[211],"closermag.fr":[213],"subdivx.com":[214],"mitele.es":[215],"telecinco.es":[215],"lne.es":[216,754],"diaridegirona.cat":[217,754],"diariodemallorca.es":[217,754],"seireshd.com":[218],"puhutv.com":[219],"iporntv.net":[221],"voyageforum.com":[222],"juba-get.com":[223],"alternativa104.net":[224],"bitzite.com":[224,326],"examscisco.com":[224],"mscdroidlabs.es":[224,326],"ultimate-catch.eu":[233,326],"yepi.com":[234],"creditcardgenerator.com":[235],"sexo5k.com":[236],"coolporno.net":[237],"handypornos.net":[237],"hardcorelesbian.xyz":[237],"lesbianvideotube.com":[237],"ear-phone-review.com":[238],"listatv.pl":[238],"coin-profits.xyz":[238,326],"imagenpic.com":[239],"yellowbridge.com":[240,462],"allusione.org":[242],"cyberstumble.com":[242],"12thman.com":[243],"bceagles.com":[243],"bgsufalcons.com":[243],"dbupatriots.com":[243],"friars.com":[243],"goarmywestpoint.com":[243],"gobobcats.com":[243],"gocards.com":[243],"gotigersgo.com":[243],"gowyo.com":[243],"gwusports.com":[243],"lsusports.net":[243],"nkunorse.com":[243],"tulsahurricane.com":[243],"uncwsports.com":[243],"unlvrebels.com":[243],"utepathletics.com":[243],"wkusports.com":[243],"bubraves.com":[243],"pirateblue.org":[243],"tribeathletics.com":[243],"godrakebulldogs.net":[243],"goislanders.com":[243],"rollrivers.com":[243],"uncpbraves.com":[243],"columbiacougars.com":[243],"roadrunnersathletics.com":[243],"gobearcats.com":[243],"rolltide.com":[243],"uclabruins.com":[243],"cuse.com":[243],"k-statesports.com":[243],"theacc.com":[243],"moneyhouse.ch":[244],"bgmiesports.in":[244],"relampagomovies.com":[244,289,432,437],"bchtechnologies.com":[245],"flatai.org":[245],"dropshipin.id":[246],"wetter.de":[248],"toggo.de":[249,666],"spinbot.com":[251],"thelanb.com":[252],"photovoltaikforum.com":[254],"robot-forum.com":[254],"animeflv.net":[255],"embed.casa":[255],"mtlurb.com":[256],"bedavahesap.org":[257],"dailyrevs.com":[257],"missavtv.com":[257,292,434],"pngs.gg":[257],"meteolive.it":[257],"origami.me":[257],"call4cloud.nl":[258],"thepoorcoder.com":[259],"truyenaudiocv.net":[260],"gazetalubuska.pl":[261],"strefaagro.pl":[261,350],"ministryofsolutions.com":[262],"garaveli.de":[262],"allindiaroundup.com":[263],"1shortlink.com":[265],"u-s-news.com":[266],"iammagnus.com":[267],"cdn77.org":[268],"ujszo.com":[269],"safemodapk.com":[270],"palermotoday.it":[271],"arezzonotizie.it":[271],"bresciatoday.it":[271],"genovatoday.it":[271],"milanotoday.it":[271],"novaratoday.it":[271],"perugiatoday.it":[271],"reggiotoday.it":[271],"recipahi.com":[272,591,592,611],"marketbeat.com":[275],"worldtravelling.com":[276],"tutcourse.com":[277],"replica-watch.info":[277],"programmiedovetrovarli.it":[278],"biopills.net":[278],"newsinlevels.com":[280,368,865,866,867,868,869,870],"gudangfirmwere.com":[281],"torresette.news":[282],"hdhub4u.fail":[283],"4players.de":[284],"abseits-ka.de":[284],"antenne.de":[284],"aussenwirtschaftslupe.de":[284],"babyclub.de":[284],"bikerszene.de":[284],"blackd.de":[284],"da-imnetz.de":[284],"einfachschoen.me":[284],"finanztreff.de":[284],"formel1.de":[284,285,351],"freenet.de":[284],"futurezone.de":[284],"gamepro.de":[284],"gipfelbuch.ch":[284],"gruenderlexikon.de":[284],"gutfuerdich.co":[284],"hardwareluxx.de":[284],"hartziv.org":[284],"haus-garten-test.de":[284],"kochbar.de":[284],"kurierverlag.de":[284],"lampertheimer-zeitung.de":[284],"lifeline.de":[284],"linux-magazin.de":[284],"mail.de":[284],"medisite.fr":[284],"messen.de":[284,285],"metalflirt.de":[284],"motorsport-total.com":[284,351],"news.at":[284],"nn.de":[284],"playfront.de":[284],"psychic.de":[284,433],"rimondo.com":[284],"rp-online.de":[284],"rtv.de":[284],"schwarzwaelder-bote.de":[284],"sixx.de":[284],"stuttgarter-nachrichten.de":[284],"techstage.de":[284],"teltarif.de":[284,285,286],"virtualnights.com":[284],"webfail.com":[284],"weihnachten.me":[284],"wetterauer-zeitung.de":[284],"wiesbadener-tagblatt.de":[284],"winfuture.de":[284,358,359,368,374,655,865,866,867,868,869,870],"wolfenbuetteler-zeitung.de":[284],"woman.at":[284],"wp.de":[284],"zeit.de":[284],"telexplorer.com.ar":[287],"dailylol.com":[288],"letocard.fr":[288],"meilleurpronostic.fr":[288],"populist.press":[288],"republicbrief.com":[288],"protrumpnews.com":[288],"4chanarchives.com":[289],"9xmovies.koeln":[289],"aiblog.tv":[289,315],"asianclipdedhd.net":[289],"bestporncomix.com":[289],"blackcockchurch.org":[289],"blizzpaste.com":[289],"coolcast2.com":[289],"cuevana3.fan":[289],"datawav.club":[289],"dofusports.xyz":[289],"dragontranslation.com":[289,523],"elrefugiodelpirata.com":[289],"fapptime.com":[289],"filmesonlinex.org":[289],"get-to.link":[289],"girlscanner.org":[289],"gosbagotui.com":[289,769],"hdsaprevodom.com":[289],"hentais.tube":[289,476],"hoodsite.com":[289],"hornylips.com":[289],"imgtraffic.com":[289],"iwatchfriendsonline.net":[289,613],"javleak.com":[289],"javsex.to":[289],"justfullporn.net":[289],"meusanimes.net":[289],"multicanaistv.com":[289],"myeasymusic.ir":[289],"mzansifun.com":[289],"notformembersonly.com":[289,513],"onepiece-mangaonline.com":[289],"pagalworld.cc":[289],"pinkueiga.net":[289],"pirateiro.com":[289],"pmvzone.com":[289],"pornredit.com":[289],"pubfilmz.com":[289],"rockdilla.com":[289],"sgpics.net":[289,315],"slut.mom":[289],"superfastrelease.xyz":[289,762,763],"teamos.xyz":[289],"thebussybandit.com":[289],"thelastdisaster.vip":[289],"topdrama.net":[289],"torrage.info":[289],"tpb-proxy.xyz":[289],"turbovid.me":[289],"watchbrooklynnine-nine.com":[289],"watchf1full.com":[289,309],"watchmmafull.com":[289],"yumeost.net":[289,326],"pornblade.com":[290,300],"x-fetish.tube":[290],"aether.mom":[291,765],"frauporno.com":[292],"javsunday.com":[292,424],"pornborne.com":[292],"bunkr-albums.io":[293],"tunemovie.fun":[295],"18teen-tube.com":[296],"youfreepornotube.com":[296],"vidspeeds.com":[303],"ajkalerbarta.com":[305,306],"appvn.com":[305],"hdzone.org":[305],"isaimini.ca":[305],"johnwardflighttraining.com":[305,306],"la123movies.org":[305],"megashare-website.com":[305],"allosoccer.com":[306],"katmoviehd4.com":[306],"kingdomfiles.com":[306],"linksly.co":[306],"moviedekho.in":[306],"mp3juices.su":[306],"pelispoptv.com":[306],"shorterall.com":[306],"stopstreamtv.net":[306],"totallyfuzzy.net":[306],"goalup.live":[307],"gplinks.co":[307],"seriezloaded.com.ng":[308],"10hitmovies.com":[309],"caq21harderv991gpluralplay.xyz":[309],"cataz.stream":[309],"drakorkita73.kita.rest":[309],"ebook-hunter.org":[309],"footballstreams.lol":[309],"gidplayer.online":[309],"giize.com":[309],"lato.sx":[309],"likemanga.ink":[309,425],"nmac.to":[309],"snowmtl.ru":[309],"sportshub.stream":[309,310],"storynavigation.com":[309],"theflixertv.to":[309,318],"vidora.stream":[309,318],"vidzy.org":[309],"watch.ug":[309],"watch32.sx":[309],"watchug.to":[309],"wearehunger.site":[309],"zorroplay.xyz":[309,921],"animesonlinecc.us":[309,710,711,712,713],"animesup.info":[309,710,711,712,713],"flyanimes.cloud":[309,710,711,712,713],"ev01.to":[310],"minoplres.xyz":[310],"topcinema.cam":[310],"vidnest.live":[310,739,740,741,742,743],"bitfly.io":[312],"file4go.net":[313],"kungfutv.net":[314],"fuckflix.click":[315],"rawdex.top":[315],"niyaniya.moe":[316],"s2dfree.to":[317],"123animes.ru":[318],"boosterx.stream":[318],"rcostation.xyz":[318,791],"zoechip.gg":[318],"kaamuu.cfd":[319],"carnewz.site":[320],"aagmaal.com":[321],"giff.cloud":[324],"freegames44.com":[325],"skat-karten.de":[325],"the1security.com":[325],"yoima.hatenadiary.com":[325],"3dyasan.com":[326],"aboedman.com":[326],"adminreboot.com":[326],"adnan-tech.com":[326],"alliptvs.com":[326],"anime7.download":[326,490],"animetwixtor.com":[326],"anodee.com":[326],"askcerebrum.com":[326],"autocadcommand.com":[326],"ayuka.link":[326],"bandstand.ph":[326],"beisbolinvernal.com":[326],"bif24.pl":[326],"bitview.cloud":[326],"brevi.eu":[326],"bright-b.com":[326],"brightpets.org":[326],"bsmaurya.com":[326],"businesstrend.jp":[326],"claydscap.com":[326],"codeastro.com":[326],"codeitworld.com":[326],"codemystery.com":[326],"cola16.app":[326],"constructionmethodology.com":[326],"crackthemes.com":[326],"cricket12.com":[326],"cwc.utah.gov":[326],"davewigstone.com":[326],"delvein.tech":[326],"demonyslowianskie.pl":[326],"deutschpersischtv.com":[326],"diencobacninh.com":[326],"donlego.com":[326],"downloadtanku.org":[326],"dredyson.com":[326],"dvd-flix.com":[326,520],"editions-actu.org":[326],"egram.com.ng":[326],"einewelteinezukunft.de":[326],"english-topics.com":[326],"ferdroid.net":[326],"fibwatch.store":[326],"flexamens.com":[326],"forex-yours.com":[326],"foxaholic.com":[326],"freemockups.org":[326],"freeoseocheck.com":[326],"freewoodworking.ca":[326],"friedrichshainblog.de":[326],"fx-22.com":[326],"gamingsearchjournal.com":[326],"giuseppegravante.com":[326],"gokushiteki.com":[326],"golf.rapidmice.com":[326],"grafikos.cz":[326],"gurbetseli.net":[326],"hbnews24.com":[326],"hipsteralcolico.altervista.org":[326],"howtoblogformoney.net":[326],"india.mplandrecord.info":[326],"infrafandub.com":[326],"inprogrammer.com":[326],"interculturalita.it":[326],"isabihowto.com.ng":[326],"italiadascoprire.net":[326],"khabardinbhar.net":[326],"kits4beats.com":[326],"knowstuff.in":[326],"lacrima.jp":[326],"law101.org.za":[326],"lawyercontact.us":[326],"lebois-racing.com":[326],"letrasgratis.com.ar":[326],"linkskibe.com":[326],"marimo-info.net":[326],"mastakongo.info":[326],"matomeiru.com":[326],"mdn.lol":[326],"memorialnotice.com":[326],"midis.com.ar":[326],"minecraftwild.com":[326],"mmfenix.com":[326],"motofan-r.com":[326],"mundovideoshd.com":[326],"murtonroofing.com":[326],"my-ford-focus.de":[326],"myicloud.info":[326],"negative.tboys.ro":[326],"news-geinou100.com":[326],"nghetruyenma.net":[326],"ngomek.com":[326],"nichetechy.com":[326],"notesformsc.org":[326],"noteshacker.com":[326],"novelsparadise.site":[326],"ntucgm.com":[326],"nyangames.altervista.org":[326],"ofwork.net":[326],"onestringlab.com":[326],"orenoraresne.com":[326],"oteknologi.com":[326],"passionatecarbloggers.com":[326],"pepar.net":[326],"piratemods.com":[326],"plc4free.com":[326],"pliroforiki-edu.gr":[326],"pressemedie.dk":[326],"pricemint.in":[326],"promiblogs.de":[326],"pupuweb.com":[326],"redbubbletools.com":[326],"ritacandida.com":[326],"rottenlime.pw":[326],"roznamasiasat.com":[326],"seogroup.bookmarking.info":[326],"sukuyou.com":[326],"swietaslowianskie.pl":[326],"techlog.ta-yan.ai":[326],"tecnomd.com":[326],"tedenglish.site":[326],"telephone-soudan.com":[326,329],"tespedia.com":[326],"thewambugu.com":[326],"trilog3.net":[326],"turkishseriestv.net":[326],"udebut.jp":[326],"uiuxsource.com":[326],"underground.tboys.ro":[326],"welcometojapan.jp":[326],"wikipooster.com":[326],"workxvacation.jp":[326],"worldgyan18.com":[326],"xn--kckzb2722b.com":[326],"ycongnghe.com":[326,338,339],"youlife24.com":[326],"yumekomik.com":[326],"zien.pl":[326],"zpserver.com":[326],"zyromod.com":[326],"link1s.com":[326],"vipotv.com":[327],"manhuaga.com":[328],"ragnarokscanlation.opchapters.com":[330,714],"hispajav.com":[331,425],"client.pylexnodes.net":[333],"listar-mc.net":[333],"fcsnew.net":[334],"skybap.shop":[335,850],"vip-box.app":[336],"mobilanyheter.net":[337],"ariversegl.com":[338,339],"cehennemstream.xyz":[338,339],"fitnessplanss.com":[338,339],"basketballbuzz.ca":[340],"dribbblegraphics.com":[340],"jnews5.com":[341],"forums.hfboards.com":[342,343],"nationalreview.com":[342,343,856],"pwinsider.com":[342,343,857],"thenerdstash.com":[342,343,398,400],"webmail.wiki":[342],"agrodigital.com":[343],"briefeguru.de":[343,856],"commercialcompetentedigitale.ro":[343],"dailyvoice.com":[343,856],"eldiariony.com":[343],"miamiherald.com":[343],"nsjonline.com":[343,856],"patheos.com":[343],"pep.ph":[343,373],"reelmama.com":[343],"sidereel.com":[343,854,856],"stacysrandomthoughts.com":[343,856],"theflowspace.com":[343],"timesofisrael.com":[343],"torontosun.com":[343,346,359,378,387,810,854],"usmagazine.com":[343],"wcnc.com":[343,347,854],"woojr.com":[343],"wsj.com":[344],"lifeisbeautiful.com":[345,359,360,361,384],"lehighvalleylive.com":[345,854,855,856],"beautyriot.com":[345],"channel3000.com":[345],"kxly.com":[345],"calgaryherald.com":[346,359,387,810,854],"calgarysun.com":[346,359,387,810,854],"canada.com":[346,359,387,810],"financialpost.com":[346,359,387,810,854],"leaderpost.com":[346,359,387,810],"ontariofarmer.com":[346,359,387,810],"thewhig.com":[346,359,387],"cnyhomepage.com":[347],"cw23.com":[347],"everythinglubbock.com":[347],"fox23albany.com":[347],"keloland.com":[347],"kfor.com":[347],"khon2.com":[347],"khou.com":[347,854],"king5.com":[347,854],"klfy.com":[347],"mychamplainvalley.com":[347],"myfox8.com":[347],"mywabashvalley.com":[347],"phl17.com":[347],"pix11.com":[347],"siouxlandproud.com":[347],"thv11.com":[347,854],"tristatehomepage.com":[347],"valleycentral.com":[347],"virginiafirst.com":[347],"wcia.com":[347],"wfmynews2.com":[347,854],"whnt.com":[347],"wnep.com":[347,854],"yourcentralvalley.com":[347],"pcworld.com":[348],"lifeaudio.com":[349],"thehealthy.com":[349,854],"regiodom.pl":[350],"shownews.pl":[350],"cracked.com":[352],"aberdeennews.com":[353],"blueridgenow.com":[353],"cantonrep.com":[353],"chieftain.com":[353],"cincinnati.com":[353],"cjonline.com":[353],"commercialappeal.com":[353],"courier-journal.com":[353],"courierpress.com":[353],"dailycomet.com":[353],"delawareonline.com":[353],"desertsun.com":[353],"hattiesburgamerican.com":[353],"jconline.com":[353],"lubbockonline.com":[353],"montgomeryadvertiser.com":[353],"palmbeachdailynews.com":[353],"pekintimes.com":[353],"pnj.com":[353],"poughkeepsiejournal.com":[353],"progress-index.com":[353],"recordnet.com":[353],"salina.com":[353],"shelbystar.com":[353],"tcpalm.com":[353],"visaliatimesdelta.com":[353],"zanesvilletimesrecorder.com":[353],"mtv.com":[355],"prydwen.gg":[355,356],"13wham.com":[357],"wpgh53.com":[357],"picrew.me":[358,359,865,866,867,868,869,870],"sportsrec.com":[358,865,866,867,868,869,870],"wfmz.com":[358,368,865,866,867,868,869,870],"gazetaprawna.pl":[358,368,865,866,867,868,869,870],"indiatimes.com":[358,364,368],"dailypaws.com":[359],"eatingwell.com":[359],"ew.com":[359],"investopedia.com":[359],"cuisineaz.com":[359,361,388],"deco.fr":[359,361,388],"tacoma4g.com":[359,361,389],"taycanforum.com":[359,361,389],"birminghamworld.uk":[359,378],"donegallive.ie":[359,378],"newcastleworld.com":[359,378],"shieldsgazette.com":[359,378],"totallysnookered.com":[359,378],"wigantoday.net":[359,378],"fitbook.de":[359,386],"petbook-magazine.com":[359,386],"decanter.com":[359,361,390],"fitandwell.com":[359,361,390],"marieclaire.com":[359,361,390],"techlearning.com":[359,361,390],"tvtechnology.com":[359,361,390],"hechosfizzle.com":[359,378],"tipsandtricksarab.com":[359,378],"tipsandtricksjapan.com":[359,378],"astrozop.com":[359],"bike-news.jp":[359,384],"gearjunkie.com":[359,361,384],"packhacker.com":[359,361,384],"theinertia.com":[359,361,384],"wyborcza.pl":[359,361,380],"astro-seek.com":[359,378],"canuckaudiomart.com":[359,379],"chloeting.com":[359,369],"euronews.com":[359,361,380],"fandom.com":[359,361,380,384,766,823,824,884],"football-ukraine.com":[359],"gezondnu.nl":[359,378],"happyinshape.com":[359,378],"higherorlowergame.com":[359,383],"hollywoodlife.com":[359,377,541],"lettersolver.com":[359,368,379],"liveandletsfly.com":[359,378,856],"lootlemon.com":[359,379],"natalie.mu":[359,368],"onemileatatime.com":[359,380],"pinterpoin.com":[359,378,379],"timeful.app":[359,381],"watchdocumentaries.com":[359,368,379,865,866,867,868,869,870],"worldjournal.com":[359,361,368,382,865,866,867,868,869,870],"pickleballteamleagues.com":[359,372],"bosoxinjection.com":[359,371,385],"dawnofthedawg.com":[359,371,385],"dodgersway.com":[359,371,385],"motorcitybengals.com":[359,371,385],"musketfire.com":[359,371,385],"phinphanatic.com":[359,371,385],"ripcityproject.com":[359,371,385],"southsideshowdown.com":[359,371,385],"whodatdish.com":[359,371,385],"hometalk.com":[362],"hometalkpaid.com":[362],"upstyledaily.com":[362],"cumnockchronicle.com":[363],"dunfermlinepress.com":[363],"peeblesshirenews.com":[363],"scotlandrugbynews.com":[363],"theterrace.scot":[363],"huffpost.com":[365,370,535],"ygosu.com":[366,865,866,867,868,869,870],"forum.mobilism.me":[367],"kezdo5.hu":[367],"dropgame.jp":[367,368,865,866,867,868,869,870],"manta.com":[367,865,866,867,868,869,870],"tportal.hr":[367,865,866,867,868,869,870],"as-web.jp":[368,865,866,867,868,869,870],"curbsideclassic.com":[368,398],"driveteslacanada.ca":[368,398],"ev-times.com":[368,865,866,867,868,869,870],"hvac-talk.com":[368],"indianhealthyrecipes.com":[368,398],"jablickar.cz":[368,865,866,867,868,869,870],"kinmaweb.jp":[368,865,866,867,868,869,870],"kstp.com":[368,397],"kurashinista.jp":[368,865,866,867,868,869,870],"kyoteibiyori.com":[368,865,866,867,868,869,870],"lawyersgunsmoneyblog.com":[368],"mafab.hu":[368],"malaymail.com":[368,865,866,867,868,869,870],"minkou.jp":[368,865,866,867,868,869,870],"operawire.com":[368],"pptvhd36.com":[368,865,866,867,868,869,870],"raetsel-hilfe.de":[368,865,866,867,868,869,870],"sankei.com":[368],"sotolover.com":[368],"transparentnevada.com":[368,865,866,867,868,869,870],"ufret.jp":[368,865,866,867,868,869,870],"wanderworthy.com":[368,397],"wdwnt.jp":[368,397],"wetteronline.de":[368],"2chblog.jp":[368,865,866,867,868,869,870],"2monkeys.jp":[368,865,866,867,868,869,870],"blog.jp":[368,865,866,867,868,869,870],"blogo.jp":[368,865,866,867,868,869,870],"doorblog.jp":[368,865,866,867,868,869,870],"golog.jp":[368,865,866,867,868,869,870],"gamejksokuhou.com":[368,865,866,867,868,869,870],"ikarishintou.com":[368,865,866,867,868,869,870],"jyoseisama.com":[368,865,866,867,868,869,870],"kirarafan.com":[368,865,866,867,868,869,870],"nmb48-mtm.com":[368,865,866,867,868,869,870],"npb-news.com":[368,865,866,867,868,869,870],"ocsoku.com":[368,865,866,867,868,869,870],"ske48matome.net":[368,865,866,867,868,869,870],"sukattojapan.com":[368,865,866,867,868,869,870],"uwakich.com":[368,865,866,867,868,869,870],"vault76.info":[368,865,866,867,868,869,870],"gardeninthekitchen.com":[368,398],"thecookierookie.com":[368,398],"tutti-dolci.com":[368,398],"123easy4me.com":[368],"125ccsportsbikes.com":[368],"1911talk.com":[368],"2-seriesforum.com":[368],"460ford.com":[368],"959panigale.net":[368],"992forum.com":[368],"airsoftsociety.com":[368],"alfaowner.com":[368],"allfordmustangs.com":[368],"ar15forums.com":[368],"arizonagunowners.com":[368],"atvdragracers.com":[368],"avengerforumz.com":[368],"b15u.com":[368],"babybmw.net":[368],"bcaquaria.com":[368],"beaglesunlimited.com":[368],"bimmerfest.com":[368],"bimmerwerkz.com":[368],"brightdropforum.com":[368],"burgmanusa.com":[368],"c10trucks.com":[368],"californiaevforum.com":[368],"canadianmoneyforum.com":[368],"canamspyderforums.com":[368],"carnivalforums.com":[368],"catfish1.com":[368],"cayenneforums.com":[368],"celicasupra.com":[368],"cfmotoforums.com":[368],"challengerforumz.com":[368],"chargerforumz.com":[368],"chevymalibuforum.com":[368],"civic11forum.com":[368],"cl500forum.com":[368],"clubroadster.net":[368],"clubrsx.com":[368],"clubwrx.net":[368],"coloradofans.com":[368],"corral.net":[368],"crosstourownersclub.com":[368],"crownforums.com":[368],"crvownersclub.com":[368],"cx30talk.com":[368],"cx70forum.com":[368],"diabetesforum.com":[368],"diecastcrazy.com":[368],"ducatimonster.org":[368],"duckhuntingchat.com":[368],"ebikerforums.com":[368],"elantrasport.com":[368],"electriciantalk.com":[368],"evotuners.net":[368],"ex-500.com":[368],"f150ecoboost.net":[368],"f800riders.org":[368],"ferrari296forum.com":[368],"ffcars.com":[368],"fiskerbuzz.com":[368],"focaljet.com":[368],"focusfanatics.com":[368],"focusst.org":[368],"focusstoc.com":[368],"fordforums.com":[368],"forteturbo.org":[368],"fullsizebronco.com":[368],"gen3insight.com":[368],"ghibliforum.com":[368],"goldenretrieverforum.com":[368],"goldwingfacts.com":[368],"goldwingowners.com":[368],"gromforum.com":[368],"gunboards.com":[368],"gunhub.com":[368],"hardcoresledder.com":[368],"harley-davidsonforums.com":[368],"hedgehogcentral.com":[368],"hemitruckclub.com":[368],"hobbytalk.com":[368],"hockeyforum.com":[368],"hometheatershack.com":[368],"hondacb1000r.com":[368],"hondagrom.net":[368],"hondanxriders.com":[368],"hondarebelforum.com":[368],"hrvforum.com":[368],"ilovemycockapoo.com":[368],"infinitijxforum.com":[368],"infinitiqx60.org":[368],"insterevforum.com":[368],"ioniqforum.com":[368],"jaguarforum.com":[368],"jdfanatics.com":[368],"jeepevforum.com":[368],"kandiforums.com":[368],"kawiforums.com":[368],"kiatellurideforums.com":[368],"krxforum.com":[368],"lamborghini-talk.com":[368],"landroverevforum.com":[368],"lumberjocks.com":[368],"lynkcoforum.com":[368],"m1000xrforum.com":[368],"macanforum.com":[368],"majestyusa.com":[368],"maverickforums.net":[368],"mazda3forums.com":[368],"mr2oc.com":[368],"mybikeforums.com":[368],"mylawnmowerforum.com":[368],"mytreg.com":[368],"nagca.com":[368],"niocarclub.com":[368],"nissanforums.com":[368],"nissankicksforum.com":[368],"nitroforumz.com":[368],"nv200forum.com":[368],"ohiosportsman.com":[368],"paintballforum.com":[368],"panameraforum.com":[368],"panamericaforums.com":[368],"passatworld.com":[368],"pelotonforum.com":[368],"performanceboats.com":[368],"pickleballertalk.com":[368],"planet4x4.net":[368],"plumbingzone.com":[368],"promasterforum.com":[368],"prophecyowners.com":[368],"r1200gs.info":[368],"r125forum.com":[368],"ram1500diesel.com":[368],"ramchargercentral.com":[368],"raptorforum.com":[368],"rinconriders.com":[368],"roguesportforum.com":[368],"routerforums.com":[368],"runeriders.com":[368],"s10forum.com":[368],"saabcentral.com":[368,393],"sailnet.com":[368],"shercoforums.com":[368],"shotgunworld.com":[368],"smartevforum.com":[368],"snowmobileforum.com":[368],"snowmobileworld.com":[368],"sonataforums.com":[368],"speakev.com":[368],"specialstage.com":[368],"spyderchat.com":[368],"spydertalk.com":[368],"stromtrooper.com":[368],"survivalistboards.com":[368],"suzukicentral.com":[368],"tennspeed.net":[368],"terrainforum.com":[368],"teslabottalk.com":[368],"thedieselstop.com":[368],"thegoatspot.net":[368],"theprofilebrotherhood.com":[368],"tidalfish.com":[368],"tiguanevforum.com":[368],"titanxdforum.com":[368],"tlzone.net":[368],"toyotachrforum.com":[368],"triumphrat.net":[368],"ttora.com":[368],"volvoevforum.com":[368],"walkingstickforum.com":[368],"watchfreeks.com":[368],"workingfromhomeforum.com":[368],"xc40forum.com":[368],"xclassforums.com":[368],"xr150lforum.com":[368],"yariscrossclub.com":[368],"yoursciontc.com":[368],"zx-10r.net":[368],"zx4rforum.com":[368],"neowin.net":[371,375,376],"slobodnadalmacija.hr":[373,865,866,867,868,869,870],"emisorascolombianas.co":[391],"radio-espana.es":[391],"radio-korea.com":[391],"radio-maroc.org":[391],"radioindia.in":[391],"jakdojade.pl":[392],"newsweek.pl":[392],"blogmura.com":[393,865,866,867,868,869,870],"deckshop.pro":[393],"dic.pixiv.net":[393],"myforecast.com":[393],"smithsonianmag.com":[393,681,682],"thefreebieguy.com":[393,865,866,867,868,869,870],"weatherwx.com":[394],"gamebanana.com":[395],"rome2rio.com":[396],"101planners.com":[397],"10fragrances.com":[397],"123homeschool4me.com":[397],"2sistersrecipes.com":[397],"365daysofbakingandmore.com":[397],"3boysandadog.com":[397],"3dinosaurs.com":[397],"40plusstyle.com":[397],"4filming.com":[397],"4pics1-word.com":[397],"eandpcrochet.com":[397],"easydinnerrecipes.com":[397],"easyhomemaderecipes.ca":[397],"easylowsodiumrecipes.com":[397],"eatingwithzion.com":[397],"eatliverun.com":[397],"eatplayshae.com":[397],"ecoconsumerguide.com":[397],"ecstatichappiness.com":[397],"edelwyn.com":[397],"elmundoeats.es":[397],"emilyaclark.com":[397],"emojikeyboard.io":[397],"engineeryourfinances.com":[397],"enginepatrol.com":[397],"entertainingdiva.com":[397],"entirelyelizabeth.com":[397],"entoin.com":[397],"epawaweather.com":[397],"equippinggodlywomen.com":[397],"erinliveswhole.com":[397],"erynwhalenonline.com":[397],"eurasiareview.com":[397],"eurocheapo.com":[397],"everydayannie.com":[397],"everywherewithclaire.com":[397],"extraordinarychaos.com":[397],"jaylynnlittle.com":[397],"jeanelleats.com":[397],"jeep392.com":[397],"jenhdao.com":[397],"jenniferallwoodhome.com":[397],"jenontherun.com":[397],"jenwoodhouse.com":[397],"jetdrift.com":[397],"jetsetchristina.com":[397],"jigcraft.com":[397],"jillbjarvis.com":[397],"journalbuddies.com":[397],"joybauer.com":[397],"joyfulmesses.com":[397],"joyfulmommaskitchen.com":[397],"juliapacheco.com":[397],"juliemarieeats.com":[397],"jumbleanswer.com":[397],"junkyardmob.com":[397],"justsotasty.com":[397],"jz-eats.com":[397],"katerinafaith.com":[397],"kathleenscravings.com":[397],"kellyelko.com":[397],"kellyleighcreates.com":[397],"kelseysfoodreviews.com":[397],"keynotesupport.com":[397],"keystoneforums.com":[397],"kindergartenworksheetsandgames.com":[397],"kitchenathoskins.com":[397],"kitchendivas.com":[397],"kneadsomesweets.com":[397],"ladysavings.com":[397],"lakelandmom.com":[397],"laneandgreyfare.com":[397],"lastwar.wiki":[397],"laurelberninteriors.com":[397,729,730,731,910,911,912],"laurenfromscratch.com":[397],"lavieongrand.com":[397],"laylita.com":[397],"leaguefeed.net":[397],"leaguetips.gg":[397],"learnaboutnature.com":[397],"letterboxedanswers.com":[397],"lifecurrentsblog.com":[397],"lifeinourcorner.com":[397],"lifemeasure.com":[397],"lifeovercs.com":[397],"lifepathdoc.com":[397],"liftbigeatbig.com":[397],"lilaloa.com":[397],"lilyloutay.com":[397],"lindsaypleskot.com":[397],"linuxsimply.com":[397],"littleferrarokitchen.com":[397],"littlehousebigalaska.com":[397],"livecrafteat.com":[397],"livelovefruit.com":[397],"livinghealthywithchocolate.com":[397],"livingonadime.com":[397],"lollyjane.com":[397],"lorcana.gg":[397],"loveourreallife.com":[397],"low-offset.com":[397],"lowcarbinspirations.com":[397],"luciddreamsociety.com":[397],"lydioutloud.com":[397],"nailsalonsnearme.com":[397],"nanascraftyhome.com":[397],"natashaskitchen.com":[397],"nationalparksmom.com":[397],"naturallysavvy.com":[397],"ncraoa.com":[397],"neighborfoodblog.com":[397],"nerdsandscoundrels.com":[397],"newlywoodwards.com":[397],"nextlevelgents.com":[397],"ninersdaily.com":[397],"noracooks.com":[397],"noshingwiththenolands.com":[397],"nourishingjoy.com":[397],"novelgames.com":[397,562,563,817],"nursefern.com":[397],"ofbatteranddough.com":[397],"officerassignments.com":[397],"officialgamerules.org":[397],"ohmy-creative.com":[397],"ohsimply.com":[397],"ohsospotless.com":[397],"ohthatsgood.com":[397],"oldhousecalling.com":[397],"oldhousesunder50k.com":[397],"oldhousetonewhome.net":[397],"olgasflavorfactory.com":[397],"oliveandmango.com":[397],"oliveyouwhole.com":[397],"on3.com":[397],"onehappydish.com":[397],"onelovelylife.com":[397],"onionringsandthings.com":[397],"onlygators.com":[397],"onsuttonplace.com":[397],"organisemyhouse.com":[397],"organizedisland.com":[397],"orgjunkie.com":[397],"outsidergaming.com":[397],"quickweeknightmeals.com":[397],"radiantlydressed.com":[397],"randomcity.net":[397],"rav4resource.com":[397],"rdr2.org":[397],"realfoodrealdeals.com":[397],"reallifedinner.com":[397],"reallifenutritionist.com":[397],"recessedlighting.com":[397],"recipe-diaries.com":[397],"recipeswithessentialoils.com":[397],"redcurrantbakery.com":[397],"remingtonavenue.com":[397],"reptilecraze.com":[397],"resetera.com":[397],"resolutioneats.com":[397],"restonnow.com":[397],"retail-insider.com":[397],"retiredom.net":[397],"retropotluck.com":[397],"retrorenovation.com":[397],"review42.com":[397],"rexgarden.com":[397],"roadfood.com":[397],"rockyourhomeschool.net":[397],"roomfortuesday.com":[397],"runbundle.com":[397],"runeterrafire.com":[397],"runnerslab.com":[397],"runningshoesguru.com":[397],"runsforcookies.com":[397],"rvlife.com":[397],"u-createcrafts.com":[397],"unclutteredsimplicity.com":[397],"unexpectedelegance.com":[397],"unoriginalmom.com":[397],"unrulygardening.com":[397],"upstateramblings.com":[397],"urbancowgirllife.com":[397],"usadventurer.com":[397],"veganderlust.com":[397],"veganricha.com":[397],"vegasfoodandfun.com":[397],"vettemod.com":[397],"viewalongtheway.com":[397],"visatraveler.com":[397],"visualfractions.com":[397],"vlhhealth.com":[397],"voronoiapp.com":[397],"voyagela.com":[397],"voyageraleigh.com":[397],"vtcoa.com":[397],"wallflowerkitchen.com":[397],"wandercooks.com":[397],"watertemp.org":[397],"wdio.com":[397],"webbikeworld.com":[397],"weddingpioneer.com":[397],"weldingmastermind.com":[397],"welovecatsandkittens.com":[397],"whatdresscodeblog.com":[397],"whatmollymade.com":[397],"whatsgabycooking.com":[397],"whatsinthepan.com":[397],"whippeditup.com":[397],"whistleandivy.com":[397],"whiteonricecouple.com":[397],"whiteoutdata.com":[397],"wholekitchensink.com":[397],"wholenewmom.com":[397],"wholesomeyum.com":[397],"whycalculator.com":[397],"wichitabyeb.com":[397],"win10faq.com":[397],"winemakingtalk.com":[397],"winnieowners.com":[397],"womanscribbles.net":[397],"wondercrochet.blog":[397],"word-crossy.com":[397],"word-stacks.com":[397],"wordcookies.info":[397],"worddb.com":[397],"wordmaker.info":[397],"wordonlinetips.com":[397],"wordsaladanswers.com":[397],"worldofprintables.com":[397],"worldsalaries.com":[397],"wrestling-world.com":[397],"wutheringwaves.gg":[397],"yarnandchai.com":[397],"yarnutopia.com":[397],"yayforyarn.com":[397],"youbrewmytea.com":[397],"yourfreecareertest.com":[397],"youshouldgrow.com":[397],"yuzubakes.com":[397],"ac3filter.net":[398],"acedarspoon.com":[398],"acrochetedsimplicity.com":[398],"adamtheautomator.com":[398],"addictedtodates.com":[398],"addictedtovacation.com":[398],"adventuresofmel.com":[398],"aestheticsmilereconstruction.com":[398],"afarmgirlsdabbles.com":[398],"afrugalchick.com":[398],"agoudalife.com":[398],"airfryingfoodie.com":[398],"airoomplanner.com":[398],"aline-made.com":[398],"alisononfoot.com":[398],"allfortheboys.com":[398],"allthedifferences.com":[398],"allwritealright.com":[398],"alphamom.com":[398],"altdriver.com":[398],"amomsimpression.com":[398],"amybakesbread.com":[398],"andersonandgrant.com":[398],"angrybbq.com":[398],"anorcadianabroad.com":[398],"antique-bottles.net":[398],"apaigeofpositivity.com":[398],"apieceofrainbow.com":[398],"apieceoftravel.com":[398],"aquariustraveller.com":[398],"aquiltinglife.com":[398],"archtoolbox.com":[398],"areinventedmom.com":[398],"artbarblog.com":[398],"ashcroftfamilytable.com":[398],"ashevilletrails.com":[398],"asianacircus.com":[398],"asouthernsoul.com":[398],"aspdotnethelp.com":[398],"asprinklingofcayenne.com":[398],"astrostyle.com":[398],"astyleset.com":[398],"at4forum.com":[398],"atastykitchen.com":[398],"atthepicketfence.com":[398],"audreyslittlefarm.com":[398],"axleandchassis.com":[398],"babaganosh.org":[398],"backyarddigs.com":[398],"bahaiforums.com":[398],"bakedbyrachel.com":[398],"bakerbynature.com":[398],"baptistboard.com":[398],"barbarabakes.com":[398],"bargpt.app":[398],"barleyandbirch.com":[398],"barleyandsage.com":[398],"barrescueupdates.com":[398],"baseballrumors.me":[398],"basketballhistory.org":[398],"bballrumors.com":[398],"beautifulwithbrains.com":[398],"beautyofbirds.com":[398],"becoming.is":[398],"becomingunbusy.com":[398],"beerintheevening.com":[398],"beeyondcereal.com":[398],"bellacococrochet.com":[398],"beneathmyheart.net":[398],"berlyskitchen.com":[398],"bestofmachinery.com":[398],"bestrecipebox.com":[398],"betterhealthwhileaging.net":[398],"betterwander.com":[398],"betweennapsontheporch.net":[398],"biddytarot.com":[398],"bigsmallscreen.com":[398],"biscuitsandburlap.com":[398],"blessthismeal.com":[398],"bogoten.com":[398],"bonappeteach.com":[398],"bonvoyagewithkids.com":[398],"brandeating.com":[398],"braziliankitchenabroad.com":[398],"breakingbourbon.com":[398],"breastfeedingplace.com":[398],"brendid.com":[398],"brilliantmaps.com":[398],"britannica.com":[398],"brokenovenbaking.com":[398],"brownsnationforum.com":[398],"brownthumbmama.com":[398],"bunsinmyoven.com":[398],"busbysbakery.com":[398],"business-opportunities.biz":[398],"busylittlekiddies.com":[398],"butterbeready.com":[398],"butterloveandsalt.com":[398],"buttermilkbysam.com":[398],"bydeannyd.com":[398],"bytheforkful.com":[398],"cakenknife.com":[398],"cambreabakes.com":[398],"castandspear.com":[398],"cavaliersnation.com":[398],"charactercounter.com":[398],"chefdehome.com":[398],"chickensandmore.com":[398],"chumplady.com":[398],"cillacrochets.com":[398],"cinderstravels.com":[398],"clashguideswithdusk.net":[398],"classbforum.com":[398],"classyyettrendy.com":[398],"cleanandscentsible.com":[398],"closetcooking.com":[398],"cocinadominicana.com":[398],"cockroachzone.com":[398],"cocoandash.com":[398],"coffeelevels.com":[398],"comicsands.com":[398],"computeruser.com":[398],"cookdinnertonight.com":[398],"cookingandme.com":[398],"cookingwithcoit.com":[398],"cookingwithparita.com":[398],"cookinwithmima.com":[398],"cookrepublic.com":[398],"copykatchat.com":[398],"couponingtodisney.com":[398],"cowboyszone.com":[398],"craftinghappiness.com":[398],"craftyourhappyplace.com":[398],"cravingsomecreativity.com":[398],"createandfind.com":[398],"crockpotladies.com":[398],"crockpotsandflipflops.com":[398],"crossplaygames.com":[398],"crossword-explorer.net":[398],"crowdworknews.com":[398],"crowsurvival.com":[398],"cryptoprofitcalculator.com":[398],"cryptoquoteanswer.com":[398],"crystalandcomp.com":[398],"cubesnjuliennes.com":[398],"culinaryhill.com":[398],"culturedvoyages.com":[398],"cutnmakecrafts.com":[398],"cycletraveloverload.com":[398],"dailycaring.com":[398],"dailydiylife.com":[398],"dailyveganmeal.com":[398],"darlingcelebrations.com":[398],"dateyourspouse.com":[398],"deliciouslyrushed.com":[398],"deliciouslyseasoned.com":[398],"delishknowledge.com":[398],"deltadigital.co":[398],"denversportsradio.com":[398],"designertrapped.com":[398],"designmom.com":[398],"desireerd.com":[398],"dessertnowdinnerlater.com":[398],"destguides.com":[398],"devx.com":[398],"dietmenus.com":[398],"dinnerthendessert.com":[398],"dirtydiaperlaundry.com":[398],"discoverzermatt.com":[398],"discussfastpitch.com":[398],"disfordisney.com":[398],"dishbydish.net":[398],"dishesdelish.com":[398],"disneydining.com":[398],"distiller.com":[398],"divascancook.com":[398],"divorceandfinance.org":[398],"diyshowoff.com":[398],"doggysaurus.com":[398],"dolphinnation.com":[398],"dolphinstalk.com":[398],"domesticdreamboat.com":[398],"downsizingdinner.com":[398],"draftlegame.com":[398],"dreamystays.com":[398],"dressedformyday.com":[398],"drivenbydecor.com":[398],"drizzlemeskinny.com":[398],"dronexl.co":[398],"drumhelper.com":[398],"drumspy.com":[398],"drveganblog.com":[398],"dutchmenowners.org":[398],"gadgetreview.com":[398],"gamerhour.net":[398],"gameslikefinder.com":[398],"gamesolver.net":[398],"garnishandglaze.com":[398],"gatorenvy.com":[398],"gearpatrol.com":[398],"gearthhacks.com":[398],"geekspin.co":[398],"generatorgrid.com":[398],"gfactorliving.com":[398],"gina-michele.com":[398],"glow-diaries.com":[398],"goingconcern.com":[398],"goodfoodpittsburgh.com":[398],"goodlivingguide.com":[398],"gotechtor.com":[398],"graceelkus.com":[398],"grainfreetable.com":[398],"grannysinthekitchen.com":[398],"grayingwithgrace.com":[398],"greedygirlgourmet.com":[398],"gritdaily.com":[398],"growfully.com":[398],"growingslower.com":[398],"gta-xtreme.com":[398],"guidetodetailing.com":[398],"guidingtech.com":[398],"guitarlobby.com":[398],"gymnaverse.com":[398],"iclarified.com":[398],"ifoodreal.com":[398],"iheartcraftythings.com":[398],"iheartorganizing.com":[398],"iheartumami.com":[398],"imightbefunny.com":[398],"indianveggiedelight.com":[398],"injennieskitchen.com":[398],"inmamamaggieskitchen.com":[398],"inspirationmadesimple.com":[398],"interviewpenguin.com":[398],"intoindiegames.com":[398],"irishamericanmom.com":[398],"isabeleats.com":[398],"isitpacked.com":[398],"itdoesnttastelikechicken.com":[398],"iteachtoo.com":[398],"macreports.com":[398],"maddysavenue.com":[398],"madebygootie.com":[398],"madetobeamomma.com":[398],"magicalclan.com":[398],"magicalguides.com":[398],"makeitdough.com":[398],"mamakatslosinit.com":[398],"mamanatural.com":[398],"mangoful.com":[398],"manhattan-nest.com":[398],"maple.kitchen":[398],"maplejubilee.com":[398],"mapmaster.io":[398],"marlybird.com":[398],"martysmusings.net":[398],"mashed.com":[398],"matchsimulator.com":[398],"math-salamanders.com":[398],"mathwarehouse.com":[398],"maytheray.com":[398],"meatrabbits.org":[398],"mediatakeout.com":[398],"melissaknorris.com":[398],"melissassouthernstylekitchen.com":[398],"menhairstylist.com":[398],"mexicanfoodjournal.com":[398],"mexicanmademeatless.com":[398],"mezzoguild.com":[398],"miakouppa.com":[398],"micechat.com":[398],"michaelsaves.com":[398],"michellemorfett.com":[398],"midgetmomma.com":[398],"midwesternhomelife.com":[398],"midwestlifeandstyle.com":[398],"millennial-grind.com":[398],"mindfulzen.co":[398],"ministryofcurry.com":[398],"minoomakesstuff.com":[398],"modandmood.com":[398],"mommyneedschocolate.com":[398],"mommythrives.com":[398],"moneyning.com":[398],"moneysavingmom.com":[398],"moneywise.com":[398],"monpetitfour.com":[398],"morethankyounotes.com":[398],"mostcraft.com":[398],"mrandmrshowe.com":[398],"muybuenoblog.com":[398],"mycaliforniatravels.com":[398],"myexcelonline.com":[398],"myfooddata.com":[398],"mygolfspy.com":[398],"mygorgeousrecipes.com":[398],"myheavenlyrecipes.com":[398],"myketoplate.com":[398],"mymocktailforest.com":[398],"mymorningespresso.com":[398],"myorganizedchaos.net":[398],"mywordgames.com":[398],"padresmission.com":[398],"pastrybysaloni.com":[398],"pattyplates.com":[398],"pennantchase.com":[398],"pennymediallc.com":[398],"pennypinchinmom.com":[398],"pepperscale.com":[398],"percolately.com":[398],"perfectbrew.com":[398],"persnicketyplates.com":[398],"personalityhunt.com":[398],"pestpush.com":[398],"petalstopicots.com":[398],"petsoid.com":[398],"phlebotomyexaminer.com":[398],"phlebotomypracticetest.net":[398],"picky-palate.com":[398],"pinstripesnation.com":[398],"pizzablab.com":[398],"plantbaes.com":[398],"planthebestvacation.com":[398],"playingmtg.com":[398],"pletaura.com":[398],"poemanalysis.com":[398],"poemsandoccasions.com":[398],"pokemoncoders.com":[398],"pontoonopedia.com":[398],"pregnantchicken.com":[398],"prettyhandygirl.com":[398],"prettyprovidence.com":[398],"prettysimplesweet.com":[398],"pricescope.com":[398],"primallyinspired.com":[398],"printablesforlife.com":[398],"profusioncurry.com":[398],"prouddogmom.com":[398],"proudtobeprimary.com":[398],"prudentpennypincher.com":[398],"pupswithchopsticks.com":[398],"putacupinit.com":[398],"sammibrondo.com":[398],"sarahtitus.com":[398],"sarcasticmommy.com":[398],"savorysweetspoon.com":[398],"savorytooth.com":[398],"savvyhomebody.com":[398],"savvyhoney.com":[398],"sawdust2stitches.com":[398],"scantechy.com":[398],"scratchmommy.com":[398],"scrumptiously.com":[398],"seahawks.net":[398],"seevanessacraft.com":[398],"selfdecode.com":[398],"selftattoo.com":[398],"sensibledigs.com":[398],"septle.com":[398],"sewnikki.com":[398],"shapinguptobeamom.com":[398],"sharksinfo.com":[398],"shetriedwhat.com":[398],"shortstackkitchen.com":[398],"shoutoutdfw.com":[398],"shuttermuse.com":[398],"silodrome.com":[398],"simplebakingwithjolene.com":[398],"simpleeverydaymom.com":[398],"simplegreenmoms.com":[398],"simplyscratchmade.com":[398],"simscommunity.info":[398],"sinfullyspicy.com":[398],"slateauto.forum":[398],"smartgardenguide.com":[398],"smilingcolors.com":[398],"smokingmeatforums.com":[398],"snappygourmet.com":[398],"snowest.com":[398],"soapdelinews.com":[398],"soccerballworld.com":[398],"sokoskitchen.com":[398],"sourceofthespring.com":[398],"sourdoughjesha.com":[398],"southernhomemagazine.com":[398],"southernplate.com":[398],"spacechatter.com":[398],"spicebangla.com":[398],"sporked.com":[398],"sportsmansparadiseonline.com":[398],"sporttrac.org":[398],"spreadsheetpoint.com":[398],"sqlserverguides.com":[398],"static.com":[398],"stemandspoon.com":[398],"stockcharts.com":[398],"storyberries.com":[398],"stuckonsweet.com":[398],"sublimereflection.com":[398],"sugarandcharm.com":[398],"sugarhero.com":[398],"sugarologie.com":[398],"summle.net":[398],"superhealthykids.com":[398],"supermanhomepage.com":[398],"supplyme.com":[398],"swgoh.gg":[398],"syzygist.com":[398],"tablefortwoblog.com":[398],"tarotgoddess.com":[398],"tarynwhiteaker.com":[398],"tastycocktailrecipes.com":[398],"tatyanaseverydayfood.com":[398],"tbirdforum.com":[398],"teakandthyme.com":[398],"techguided.com":[398],"tenacrebaker.com":[398],"tenniscompanion.org":[398],"tequilaoclock.com":[398],"thatsmycrystal.com":[398],"thebakerupstairs.com":[398],"thebensonstreet.com":[398],"thebestkidscraftsandactivities.com":[398],"thebudgetbabe.com":[398],"thebutteryfairytale.com":[398],"thecaglediaries.com":[398],"thecandidcooks.com":[398],"thecandidly.com":[398],"thecarefreekitchen.com":[398],"thecentsofmoney.com":[398],"theclevercarrot.com":[398],"thecomicboard.com":[398],"thecookful.com":[398],"thecookinchicks.com":[398],"thecookingmom.com":[398],"thecottagemarket.com":[398],"thecreativemuggle.com":[398],"thediaryofadisneydad.com":[398],"thediyplaybook.com":[398],"thediyvillage.com":[398],"thefashionablehousewife.com":[398],"thefastrecipe.com":[398],"thefedoralounge.com":[398],"thefieryvegetarian.com":[398],"thefirstyearblog.com":[398],"thefitnessphantom.com":[398],"thefitnesstribe.com":[398],"theflavorbender.com":[398],"thefoodhussy.com":[398],"thegameslayer.com":[398],"thehomesihavemade.com":[398],"thehoya.com":[398],"thekeeperofthememories.com":[398],"thekimsixfix.com":[398],"thekitchengirl.com":[398],"thelittleepicurean.com":[398],"themamahandbook.com":[398],"themomfriend.com":[398],"thenaturalnurturer.com":[398],"thenavagepatch.com":[398],"thenewknew.com":[398],"thenourishinghome.com":[398],"thenwewalked.com":[398],"theoi.com":[398],"theoldhouselife.com":[398],"theproductanalyst.com":[398],"therealfarmhouse.com":[398],"therealfooddietitians.com":[398],"therecipecritic.com":[398],"theresearchedtraveler.com":[398],"therugbyforum.com":[398],"theshadowleague.com":[398],"thesimplycraftedlife.com":[398],"thesimplyluxuriouslife.com":[398],"theskeletalsystem.net":[398],"thesoapscoop.com":[398],"thesoccermomblog.com":[398],"thesqueakymixer.com":[398],"thestressfreechristmas.com":[398],"thesundaymorningedit.com":[398],"thetakeout.com":[398,811],"thetoastedpinenut.com":[398],"theveganlarder.com":[398],"theyummylife.com":[398],"thinbluefoods.com":[398],"thisdishisvegetarian.com":[398],"thisevergreenhome.com":[398],"thisitaliankitchen.com":[398],"thispilgrimlife.com":[398],"thisreadingmama.com":[398],"thorforums.com":[398],"thriftyfrugalmom.com":[398],"thriftynomads.com":[398],"tideschart.com":[398],"tidymom.net":[398],"timefordelish.com":[398],"tinboats.net":[398],"tipbuzz.com":[398],"todaysthebestday.com":[398],"tokaiforum.com":[398],"tonsofthanks.com":[398],"tophotsprings.com":[398],"totallygoldens.com":[398],"town-n-country-living.com":[398],"toysnbricks.com":[398],"trashschedules.com":[398],"travellerselixir.com":[398],"traversewithtaylor.com":[398],"trippy.com":[398],"tryhardguides.com":[398],"trythisanswer.com":[398],"tun.com":[398],"tvovermind.com":[398],"twistmepretty.com":[398],"twocloveskitchen.com":[398],"familyvacationdesign.com":[399],"fantabulosity.com":[399],"fatimacooks.net":[399],"fearlessdining.com":[399],"feedmephoebe.com":[399],"feelgoodfoodie.net":[399],"feelinfabulouswithkayla.com":[399],"femalefoodie.com":[399],"fiatforum.com":[399],"findcatnames.com":[399],"findingouradventure.com":[399],"finmasters.com":[399],"firstdown.studio":[399],"fishtankreport.com":[399],"flamingotoes.com":[399],"fluxingwell.com":[399],"foodbloggersofcanada.com":[399],"foodforlifegarden.com":[399],"foodpleasureandhealth.com":[399],"foodwithfeeling.com":[399],"fordtruckfanatics.com":[399],"forensicfilesnow.com":[399],"forscubadivers.com":[399],"fridaywereinlove.com":[399],"fromthiskitchentable.com":[399],"front-porch-ideas-and-more.com":[399],"frugalcouponliving.com":[399],"frugalfarmwife.com":[399],"frugalforless.com":[399],"frugalginger.com":[399],"funktionalhome.com":[399],"haleiwatown.com":[399],"happihomemade.com":[399],"happilyevermom.com":[399],"happilyevertravels.com":[399],"happymoneysaver.com":[399],"headfonia.com":[399],"healthecooks.com":[399],"healthyambitions.co":[399],"healthyfloflo.com":[399],"healthygreenkitchen.com":[399],"healthylifetrainer.com":[399],"heartfullofmom.com":[399],"heroesfire.com":[399],"heyorlando.com":[399],"hisugarplum.com":[399],"hobbyhelp.com":[399],"hockeyanswered.com":[399],"holidayexpert.com":[399],"homegrail.com":[399],"homegrounds.co":[399],"homemodelenginemachinist.com":[399],"homestoriesatoz.com":[399],"hometheateracademy.com":[399],"homeyohmy.com":[399],"honestlyadhd.com":[399],"honeyandlime.co":[399],"honeybuilthome.com":[399],"honeyname.com":[399],"hot-thai-kitchen.com":[399],"houndgames.com":[399],"housewifehowtos.com":[399],"howchoo.com":[399],"howtofeedaloon.com":[399],"howtomakedinner.com":[399],"hummusapien.com":[399],"hungryforinspiration.com":[399],"hungrypaprikas.com":[399],"arcade.lemonde.fr":[401,402],"games.abqjournal.com":[401,402],"games.bradenton.com":[401,402],"games.crosswordgiant.com":[401,402],"games.heraldsun.com":[401,402],"games.islandpacket.com":[401,402],"games.miamiherald.com":[401,402],"games.modbee.com":[401,402],"games.pressdemocrat.com":[401,402],"games.sacbee.com":[401,402],"games.springfieldnewssun.com":[401,402],"games.thestate.com":[401,402],"games.triviatoday.com":[401,402],"puzzles.crosswordsolver.org":[401,402],"puzzles.pressherald.com":[401,402],"puzzles.sunjournal.com":[401,402],"filedot.to":[422],"hentai4f.com":[424],"javring.com":[424],"kin8-jav.com":[424],"pig69.com":[424],"hentaitv.fun":[425],"x-x-x.video":[425,753],"work.ink":[427,640,641,642,643],"sport.es":[427],"news.now.com":[428],"alleveilingen.nl":[429],"telegraaf.nl":[430],"ariase.com":[431],"lared.cl":[434,435,898,920],"atresplayer.com":[434,564,565,566],"vtmgo.be":[434],"estudyme.com":[434],"repositoratacadao.cyou":[441],"sinezy.org":[442],"dizipal1538.com":[443],"dizipal1551.com":[443],"dizipal1554.com":[443],"dizipal1563.com":[443],"dizipal1566.com":[443],"dizipal1575.com":[443],"dizipal1578.com":[443],"dizipal1591.com":[443],"x.ag2m2.cfd":[444],"trgoals1535.xyz":[445],"trgoals1538.xyz":[445],"inattv1283.xyz":[445],"inattv1295.xyz":[445],"inattv1306.xyz":[445],"inattv1318.xyz":[445],"inattv1322.xyz":[445],"inattv1331.xyz":[445],"inattv1334.xyz":[445],"inattv1346.xyz":[445],"optraco.top":[446],"vozer.vn":[447],"osuskins.net":[448,637,638],"flight-report.com":[449],"pokemundo.com":[450],"lewebde.com":[450],"nurparatodos.com.ar":[451],"megaplayer.bokracdn.run":[452],"tw-calc.net":[454],"comparteunclic.com":[455],"punisoku.blogo.jp":[456],"breatheheavy.com":[457],"taigoforum.de":[458],"myuploadedpremium.de":[459],"cracking.org":[460,461],"dreamcheeky.com":[465],"fidlarmusic.com":[465],"kingsleynyc.com":[465],"nousdecor.com":[465],"claimtrx.com":[466],"parispi.net":[467],"exambd.net":[468,469],"th-cam.com":[470],"purposegames.com":[471],"standardmedia.co.ke":[472],"ludwig-van.com":[472],"tu.no":[473],"decompiler.com":[473,633,685,686,687,688,689,690,691,692,693,846,847,848],"9jarock.org":[474],"fritidsmarkedet.dk":[475],"kaembed.net":[477],"watch.foodnetwork.com":[478,479],"beverfood.com":[480,481],"cryptowin.io":[482],"hindustantimes.com":[483,484],"thesun.ie":[485,486,794],"rackusreads.com":[487],"sexflashgame.org":[488],"nudostar.com":[489,573],"elvocero.com":[491],"zdravenportal.eu":[496],"bittools.net":[499],"naijaray.com.ng":[500],"nursexfilme.com":[501],"hdpornos.net":[501],"trzpro.com":[507],"justcastingporn.com":[508],"klykradio.com":[510],"kmed.com":[510],"kwro.com":[510],"pcbeta.com":[511],"tvshows4mobile.org":[512],"warddogs.com":[514],"ceylonssh.com":[515],"onionplay.io":[521],"xozilla.xxx":[522],"freewp.io":[524],"goduke.com":[526],"helpdice.com":[527],"media.cms.nova.cz":[529],"mediatn.cms.nova.cz":[530],"btcadspace.com":[531],"freeroms.com":[533],"sgxnifty.org":[534],"gsmware.com":[536],"foxsports.com":[538,539],"srcimdb.com":[540],"droidmirror.com":[540],"infokik.com":[540,578,579],"gamingbeasts.com":[540],"babia.to":[542,543],"mat6tube.com":[544],"apkmodhub.in":[545],"freesolana.top":[546],"nhentai.io":[547,548],"egg.dance":[552],"egghead.institute":[552],"eggtown.org":[552],"humanorganising.org":[552],"manoramamax.com":[553],"angelfire.com":[554],"erotom.com":[555],"fetchpik.com":[556],"linkbin.me":[558,559],"eaglesnovel.com":[560],"fedscoop.com":[561],"deutschekanale.com":[567],"seriesmetro.net":[568],"emsnow.com":[569],"likecs.com":[570],"peacocktv.com":[571],"linkspy.cc":[572],"commands.gg":[574],"mydaddy.cc":[575],"crocotube.com":[576],"tubewolf.com":[576],"freepik-downloader.com":[582],"freepic-downloader.com":[582],"financialjuice.com":[583],"azoranov.com":[587],"filmestorrent.tv":[587],"justpaste.top":[587],"medibok.se":[587],"multivideodownloader.com":[587],"radio-deejay.com":[587],"rsrlink.in":[587],"ymknow.xyz":[587],"disneyplus.com":[588,589],"cdn.gledaitv.live":[590],"mixrootmod.com":[593],"alternativeto.net":[594],"benchmark.pl":[595],"pysznosci.pl":[595],"tempinbox.xyz":[596],"hygiena.com":[597],"youwatch-serie.com":[598],"pcgeeks-games.com":[599],"fm.sekkaku.net":[600],"idoitmyself.xyz":[601],"truthsocial.com":[602],"merlininkazani.com":[603],"domaha.tv":[604],"hotstar.com":[605],"androidauthority.com":[606,871,879],"app.blubank.com":[607,608],"shomareh-yab.ir":[609],"sporteurope.tv":[610],"criptologico.com":[612],"hentai-one.com":[614],"cnn.com":[615,616,617,618,619,620,923,924],"teknisitv.com":[621],"freshremix.net":[622],"trakt.tv":[623],"radiotunes.com":[624],"rockradio.com":[624],"jenismac.com":[625],"iwanttfc.com":[626],"multi.xxx":[627],"rediff.com":[628],"hortidaily.com":[630],"biletomat.pl":[632],"xhlease.world":[644,645,646,647,648,649,650,651,652],"xhtotal.com":[644,645,646,647,648,649,650,651,652],"thehouseofportable.com":[653],"a2zapk.io":[654],"thefreedictionary.com":[656,657,658],"ajt.xooit.org":[660],"dragontea.ink":[661,662,663],"thehackernews.com":[664],"mielec.pl":[665],"purediablo.com":[667],"mrbenne.com":[668],"sfchronicle.com":[669,881],"tmailor.com":[670],"asia.5ivttv.vip":[673],"auto-crypto.click":[674],"zee5.com":[675,819],"hartvannederland.nl":[677,678],"unblockedgames.world":[679],"m9.news":[694],"jokerscores.com":[695],"jokersportshd.org":[695],"nikaplayer.com":[698],"send.now":[699],"fomo.id":[700],"filiser.eu":[701],"shahid.mbc.net":[702,917],"pes6.es":[703],"multishows.top":[704,705],"av1encodes.com":[706],"surf-magazin.de":[706],"kickbd.org":[706,797],"sat-sharing.com":[707],"iqksisgw.xyz":[708],"cdn.tiesraides.lv":[709],"xbaaz.com":[715,716],"tab-maker.com":[717],"rateyourmusic.com":[718],"comdotgame.com":[721,722],"indoav.app":[723],"rebajagratis.com":[724],"fetcheveryone.com":[725],"game4you.top":[726],"kwejk.pl":[727],"opensubtitles.org":[728],"njavtv.com":[732],"godlikeproductions.com":[733],"vidfast.pro":[734,735],"bgsi.gg":[744],"rarbg.how":[745],"6jlvu.com":[746,845],"djx10.org":[746,845],"l8e8.com":[746,845],"mmsbee42.com":[748],"fnjplay.xyz":[751],"informacion.es":[754],"elperiodicomediterraneo.com":[754],"epe.es":[754],"movied.link":[755],"streamflash.sx":[756],"techbloat.com":[757],"mtv.fi":[760],"seoschmiede.at":[761],"fastpeoplesearch.com":[764],"kenshi.fandom.com":[767],"play.doramasplus.net":[768],"uniquestream.net":[775,776,777],"dstat.space":[778,779],"litomi.in":[780,781],"planetf1.com":[782],"huavod.com":[783,784],"antenna.gr":[785],"damitv.live":[787,788],"player.kinoton.cc":[790],"pilotsglobal.com":[792],"ondebola.com":[793],"pemersatu.top":[796],"nuviatoon.com":[798],"modelviewer.lol":[799],"naijavault.com":[800],"ss.randomkzn.com":[801],"hogtiehub.com":[802,803,804],"guiafinanceiro.top":[805,806],"mxdrop.click":[807],"espn.com":[808,852,853],"br.de":[809],"theinventory.com":[811],"metacritic.com":[812],"lumens.com":[813,828],"verizon.com":[814],"businessinsider.com":[815],"unito.life":[816],"azby.fmworld.net":[818],"nettiauto.com":[821],"campusfrance.org":[822,838],"szbz.de":[825],"platform.autods.com":[826,827],"roaringapps.com":[829,844],"geiriadur.ac.uk":[830,831],"welsh-dictionary.ac.uk":[830,831],"myfitnesspal.com":[832],"optimum.net":[833,834],"jprime.jp":[835],"eservice.directauto.com":[836,837],"book.trivago.com":[839,840,841],"northeast.aaa.com":[842,843],"aspireatlas.com":[849],"crimsonav.com":[851],"engadget.com":[852,853,877],"jdsports.com":[852,853],"pandora.com":[852,853],"beavertonvalleytimes.com":[855],"faithhub.net":[856],"pinkonthecheek.com":[856],"qtoptens.com":[856],"thecurvyfashionista.com":[856],"timesnews.net":[856],"aliexpress.ru":[858,859],"search.brave.com":[860],"dataunlocker.com":[861,862,864],"creatordrop.com":[863],"dailynewshungary.com":[865,866,867,868,869,870],"gloria.hr":[865,866,867,868,869,870],"tasty.co":[865,866,867,868,869,870],"threads.net":[872],"nowinstock.net":[874,875,876],"purewow.com":[878,879],"forums.redflagdeals.com":[880],"newstimes.com":[881],"web.skype.com":[882,883],"elconfidencial.com":[886,887,888,889],"miro.com":[890,919],"businessinsider.jp":[891],"darntough.com":[892,893,894],"hpplus.jp":[895,896,897],"sky.pro":[899],"humbot.ai":[900],"mobalytics.gg":[901],"form.typeform.com":[902],"dealabs.com":[903],"mydealz.de":[904],"paradisepost.com":[905],"pressandguide.com":[905],"sun-sentinel.com":[905],"www.hoyoverse.com":[906],"hoyoverse.com":[907,908,909],"duolingo.com":[914],"wayfair.com":[915,916],"smallpdf.com":[918],"archive.is":[922]},"not":{"www.hoyoverse.com":[907,908,909]}});
