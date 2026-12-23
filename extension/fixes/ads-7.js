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
})({"fixes":[["answerFetch","adsbygoogle"],["stopEval"],["stopOnRead","__eiPb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["answerFetch","/^/"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","admrlWpJsonP"],["stopOnWrite","yafaIt"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["set","AdController","noopFunc"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopScript","$","window.open"],["stopWindows"],["stopOnWrite","adcashMacros"],["answerXhr","googlesyndication"],["set","Object.prototype._getSalesHouseConfigurations","noopFunc"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Adcash"],["stopScript","String.fromCharCode","shift"],["stopListener","","_0x"],["stopScript","$","AdBlocker"],["stopOnWrite","Adcash"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["removeAttribute","onclick"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["stopOnRead","prPuShown"],["set","flashvars.adv_pre_src",""],["set","page_params.holiday_promo","true"],["stopOnWrite","ab_detected"],["stopOnRead","document.dispatchEvent"],["stopScript","$","Adblock"],["stopOnRead","adBlockDetected"],["fastTimeout"],["stopListener","","open"],["set","ad_blocker","false"],["stopOnRead","AaDetector"],["stopScript","puShown","/doOpen|popundr/"],["removeText","script","window.open"],["stopInterval","readyState"],["set","blockAdBlock","true"],["stopScript","document.createElement","script"],["stopOnWrite","atOptions"],["set","flashvars.adv_pre_vast",""],["stopListener","getexoloader"],["stopOnRead","popns"],["fastTimeout","dlw","40000"],["fastTimeout","ctt()","1000","0.001"],["set","adsBlockerDetector","noopFunc"],["set","globalThis","null"],["stopOnRead","NREUM"],["set","adblock","false"],["stopScript","pop3","window.open"],["stopOnRead","ads.pop_url"],["cookie","popunder_stop","1","",""],["set","console.clear","undefined"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopOnRead","ExoLoader.addZone"],["stopOnWrite","encodeURIComponent"],["set","isAdBlockActive","false"],["stopOnRead","console.clear"],["stopScript","document.getElementById","undefined"],["fastInterval","clearInterval"],["stopOnRead","exoJsPop101"],["stopScript","addEventListener","-0x"],["stopTimeout","nextFunction","250"],["set","cRAds","false"],["stopListener","load","2000"],["stopScript","document.querySelectorAll","popMagic"],["stopOnRead","__Y"],["set","App.views.adsView.adblock","false"],["set","flashvars.adv_pause_html",""],["stopScript","btoa","BOOTLOADER_LOADED"],["set","console.clear","noopFunc"],["stopTimeout","nextFunction","2000"],["stopListener","load","nextFunction"],["stopScript","awm","location"],["set","adBlockEnabled","false"],["stopWindows","_blank"],["stopOnRead","dataPopUnder"],["set","puShown","true"],["cookie","ADBp","yes","",""],["cookie","ADBpcount","1","",""],["stopOnWrite","EPeventFire"],["stopTimeout","additional_src","300"],["stopListener","load","hblocked"],["stopScript","$","AdBlockUtil"],["set","showAds","true"],["answerFetch","googlesyndication"],["stopTimeout","css_class.show"],["stopOnWrite","adBlockDetected"],["stopWindows","/amazon-adsystem|example\\.com/"],["stopScript","document.getElementById","adblock"],["stopOnRead","paywallWrapper"],["set","isAdBlocked","false"],["answerXhr","/enthusiastgaming|googleoptimize|googletagmanager/"],["stopWindows","","10"],["stopScript","JSON.parse","atob"],["stopScript","btoa"],["answerXhr","/doubleclick|googlesyndication/"],["set","_ctrl_vt.blocked.ad_script","false"],["stopOnRead","mm"],["answerFetch","method:HEAD"],["stopScript","$","userAgent"],["stopScript","$","azar"],["stopOnRead","popunderSetup"],["stopListener","DOMContentLoaded","preventExit"],["stopScript","onload"],["stopOnRead","adSSetup"],["stopOnRead","Aloader.serve"],["stopOnRead","app_vars.force_disable_adblock"],["fastInterval","timeLeft"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","adbackDebug"],["stopOnRead","googletag"],["stopTimeout","show()"],["stopTimeout","_0x"],["stopListener","","Date"],["set","CnnXt.Event.fire","noopFunc"],["stopListener","DOMContentLoaded","&nbsp"],["stopScript","String.fromCharCode","decodeURIComponent"],["stopOnRead","BetterJsPop"],["stopTimeout","adblock"],["removeText","script","delete window"],["stopTimeout","location.href"],["stopOnWrite","KillAdBlock"],["stopScript","eval","replace"],["stopTimeout","adb","0"],["stopScript","Math.floor","iframeTestTimeMS"],["stopScript","jQuery","dismissAdBlock"],["set","VMG.Components.Adblock","false"],["answerFetch","googlesyndication","method:HEAD"],["stopTimeout","Adblock"],["fastInterval","","","0.001"],["stopScript","crakPopInParams"],["stopScript","onload","onclick"],["stopOnRead","console.log"],["set","flashvars.protect_block",""],["set","jQuery.adblock","false"],["set","google_jobrunner","true"],["stopScript","$","#pageWrapper"],["stopTimeout","google_jobrunner"],["answerFetch","ads"],["stopListener","load","isBlanketFound"],["stopScript","addEventListener","nextFunction"],["removeText","script","FingerprintJS"],["set","gadb","false"],["stopScript","$","adblock"],["stopOnWrite","downloadJSAtOnload"],["set","adBlockDetected","noopFunc"],["stopTimeout","window.open"],["stopTimeout","innerHTML"],["set","noAdBlock","true"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["stopOnWrite","spot"],["set","flashvars.popunder_url",""],["stopOnRead","decodeURIComponent"],["answerXhr","ads"],["fastInterval","clearInterval","*"],["set","is_adblocked","false"],["fastTimeout","","","0.02"],["stopOnRead","XMLHttpRequest"],["fastInterval","seconds"],["stopWindows","!?safelink_redirect="],["stopOnRead","String.fromCharCode"],["stopScript","document.documentElement","break;case $."],["stopScript","spr"],["stopScript","document.oncontextmenu"],["stopScript","document.onmousedown"],["stopScript","document.onkeydown"],["stopOnRead","adsanity_ad_block_vars"],["stopTimeout","ai_adb"],["stopScript","jQuery","popunder"],["stopOnStack","atob","inlineScript"],["removeText","script","/adb/i"],["stopTimeout","overlay","2000"],["stopTimeout","/adblock/i"],["set","closeBlockerModal","false"],["stopScript","document.createElement","document.head.appendChild"],["stopScript","RegExp","'0x"],["stopOnWrite","ABD"],["stopScript","document.createElement","__esModule"],["noBlockAdBlock"],["stopOnStack","document.getElementById","onLoadEvent"],["stopOnWrite","mfbDetect"],["stopOnRead","popunder"],["stopOnRead","Pub2a"],["stopOnRead","alert"],["stopOnRead","popunders"],["stopInterval","visibility","1000"],["stopOnRead","aclib"],["stopTimeout","brave_load_popup"],["stopOnRead","jwplayer.utils.Timer"],["stopEvalIf","ads"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["set","pr_okvalida","true"],["stopScript","document.getElementsByTagName","appendChild"],["stopTimeout","offsetWidth"],["answerFetch","zomap.de"],["stopScript","$","AdBlock"],["set","cnbc.canShowAds","true"],["stopScript","Math.random","zonefile"],["stopOnRead","adsBlocked"],["answerFetch","google"],["set","flashvars.adv_start_html",""],["stopListener","popstate"],["stopListener","click","my_inter_listen"],["removeText","script","myreadCookie"],["stopScript","adver"],["set","prerollMain","undefined"],["stopScript","document.getElementById","adsrefresh"],["set","canRunAds","true"],["stopTimeout","","1"],["set","Fingerprint2","true"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopTimeout","nextFunction"],["stopScript","jQuery","ai_adb"],["stopTimeout","blocker"],["stopInterval","adblocker"],["stopOnRead","b2a"],["set","blockAdBlock","trueFunc"],["stopListener","click","popunder"],["removeText","script","adblock"],["stopScript","$","ads"],["stopScript","$","MutationObserver"],["stopOnRead","LIDetector"],["removeText","script","ProbeError"],["stopScript","Math","'0x"],["answerXhr","damoh"],["set","window.__gv_org_tfa","undefined"],["replaceText","script","/if \\([a-z0-9]{10} === [a-z0-9]{10}/","if(true"],["stopTimeout","nextFunction","450"],["stopScript","globalThis","break;case"],["stopScript","$","btoa"],["stopNewTabs"],["stopScript","eval","AdBlock"],["stopEvalIf","debugger"],["answerXhr","adsbygoogle"],["stopOnRead","adblockDetector"],["removeAttribute","href",".link"],["stopOnRead","initAdserver"],["stopListener","","show"],["stopScript","addEventListener","google_ad_client"],["stopTimeout","modal"],["stopInterval","adsbygoogle"],["stopTimeout","afterOpen"],["removeJson","AffiliateAdBlock"],["stopScript","onload","adblock"],["stopScript","jQuery","click"],["set","fake_ad","true"],["stopScript","decodeURIComponent","ai_"],["stopTimeout","bADBlock"],["stopOnRead","document.write"],["set","Adv_ab","false"],["stopTimeout","alert"],["stopScript","$","zendplace"],["stopListener","mouseover","event.triggered"],["stopListener","DOMContentLoaded","adsBlocked"],["stopScript","document.addEventListener","adsBlocked"],["stopTimeout",".call(null)","10"],["removeText","script","/==undefined.*body/"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["removeText","script","popMagic"],["stopListener","click","popMagic"],["stopOnWrite","_pop"],["stopListener","","popMagic"],["stopScript","$","popMagic"],["stopScript","WebAssembly","Promise"],["stopScript","document.createElement","l.parentNode.insertBefore(s","/^data:/"],["stopEvalIf","l.parentNode.insertBefore(s"],["stopScript","document.dispatchEvent","myEl"],["stopWindows","!embedy"],["set","flashvars.mlogo",""],["stopOnWrite","displayCache"],["stopInterval","/^/"],["stopTimeout","appendChild"],["stopOnWrite","SpecialUp"],["replaceText","script","protect_block","no_block"],["stopTimeout","offsetWidth","2000"],["editWhenSet","flashvars","v2:$./^adv_/"],["replaceText","script","adv_","no_adv_","condition","kt_player.swf","sedCount","10"],["removeText","script",";}}};break;case $."],["stopScript","Math","zfgloaded"],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopScript","JSON.parse","Promise"],["stopScript","navigator","break;case $."],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["stopScript","JSON","break;case"],["removeText","script","wpadmngr.com"],["stopScript","Date.prototype.toISOString","wpadmngr.com"],["set","AtcshAltNm","true"],["stopScript","navigator","FingerprintJS"],["stopOnStack","btoa","/https|stackDepth:3/"],["stopScript","addEventListener","HTMLAllCollection"],["stopWindows","!/d/"],["set","PlayerConfig.config.CustomAdSetting","[]"],["set","univresalP","noopFunc"],["stopListener","DOMContentLoaded","history.go"],["fastInterval","timer"],["stopWindows","!/prcf.fiyar|themes|pixsense|.jpg/"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopScript","document.createElement","js_func_decode_base_64"],["removeText","script","/decodeURIComponent\\(escape|fairAdblock/"],["removeText","script","detectAdBlock"],["removeText","script","onerror"],["stopOnWrite","ai_front"],["stopScript","b2a","ai_adb","/^data:/"],["removeText","script","ai_adb"],["stopListener","load","abDetectorPro"],["stopTimeout","ai_"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["stopCall","Document.prototype.querySelector","\"/[0-9a-f]+-modal/\"","abort","/\\/[0-9a-f]+\\.js\\?ver=/"],["removeText","script","deblocker"],["set","tie.ad_blocker_detector","false"],["stopScript","document.createElement","admiral"],["set","admiral","noopFunc"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/\\.cmd\\.unshift|adblockerDisabled/","excludes",",\\\""],["removeText","script","/window\\.admiral|adblockerDisabled/","excludes",",\\\""],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)/","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["removeText","script","/adblockerDisabled|\\.cmd\\.unshift|admiral/","excludes",",\\\""],["removeText","script","adblockerDisabled"],["set","gnt.x.uam","undefined","runAt","interactive"],["set","gnt.u.z","true"],["stopListener","error","blocker"],["stopScript","admiral"],["stopOnStack","decodeURI","CACHE"],["stopListener","error",".indexOf"],["stopListener","load",".indexOf"],["stopTimeout",".indexOf"],["editJson","..props.children.*[?.key==\"admiral-script\"]"],["editJson","..props.config.ad.enabled=false"],["editJson","..Admiral.isEnabled=false"],["editJson","..admiral=false"],["answerFetch","/ad\\.doubleclick\\.net|static\\.dable\\.io/"],["stopTimeout","error-report.com"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeText","script","HTMLIFrameElement"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["editJson",".scriptLoader.*[?.id==\"ad_stack_split_provider\"]"],["set","adLight","true"],["set","window.myAd.runAd","noopFunc"],["replaceArgument","Element.prototype.setAttribute","1","{\"value\": \"(function(){let link=document.createElement('link');link.rel='stylesheet';link.href='https://loawa.com/assets/css/loawa.min.css';document.head.appendChild(link)})()\"}","condition","error-report"],["replaceText","script","var localize =","/*start*/(function(){document.querySelectorAll(\"script[wp-data]\").forEach(element=>{const html=new DOMParser().parseFromString(atob(element.getAttribute(\"wp-data\")),\"text/html\");html.querySelectorAll(\"link:not([as])\").forEach(linkEl=>{element.after(linkEl)});element.parentElement.removeChild(element);})})();document.currentScript.textContent=document.currentScript.textContent.replace(/\\/\\*start\\*\\/(.*)\\/\\*end\\*\\//g,\"\");/*end*/var localize =","sedCount","1"],["stopEvalIf","/content-loader\\.com|css-load\\.com|html-load\\.com/"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["replaceArgument","Element.prototype.setAttribute","1","json:\"setTimeout((()=>{if(!location.pathname.startsWith('/game'))return;const t=document.getElementById('question-label');t&&(window.animation=lottie.loadAnimation({container:t,renderer:'svg',loop:!0,autoplay:!1,path:'/assets/animationsLottielab/gameDots.json'}))}),1e3);\"","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["set","__cfRLUnblockHandlers","true"],["stopTimeout","[native code]","500"],["removeText","script","KCgpPT57bGV0IGU"],["removeText","script","adrecover.com"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","/:\\[?window,/"],["removeText","script",",window]"],["removeText","script",").join(String.fromCharCode"],["removeText","script","nowprocket"],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|siteActivateScripts/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["removeJson","features.ad02 features.adshield"],["stopCall","HTMLScriptElement.prototype.setAttribute","\"data-sdk\"","abort","inlineScript"],["set","AHE.is_member","1"],["answerFetch","-load.com/script/","length:101"],["stopTimeout",")](this,...","3000-6000"],["editJson","..AdShield.isEnabled=false"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["removeText","script","/\"__adblocker\"|\"data-sdk\"/"],["removeText","script","antiAdBlockerHandler"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["stopScript","WebAssembly","atob"],["replaceResult","Array.prototype.shift","/^.+$/s","","condition","https"],["stopOnStack","HTMLElement.prototype.click","_0x"],["replaceText","script","/.+/gms","document.addEventListener(\"load\",()=>{if (typeof jwplayer!=\"undefined\"&&typeof jwplayer().play==\"function\"){jwplayer().play();}})","condition","FuckAdBlock"],["stopWindows","","1"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["set","playID","1"],["stopOnStack","document.createElement","openNewTab"],["removeText","script","/h=decodeURIComponent|popundersPerIP|dtnoppu|adserverDomain/"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["stopScript","document.write","unescape"],["removeText","script","/detect/i"],["stopOnStack","document.createElement","displayLayer"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["stopListener","np.detect"],["removeJsonInFetch","prerolls midrolls postrolls comm_ad house_ad pause_ad block_ad end_ad exit_ad pin_ad content_pool vertical_ad elements","","propsToMatch","/detail"],["removeJsonInFetch","data.item.[-].business_info.ad_desc","","propsToMatch","/feed/rcmd"],["removeJsonInFetch","prerolls midrolls postrolls comm_ad house_ad pause_ad block_ad end_ad exit_ad pin_ad content_pool vertical_ad elements","","propsToMatch","api/v1/detail"],["removeText","script","pingUrl"],["stopListener","/click|mouse/","/scoreUrl|pingUrl/"],["removeJsonInFetch","assets.preroll assets.prerollDebug","","propsToMatch","/stream-link"],["answerFetch","/doubleclick|googlesyndication/"],["replaceInXhr","/#EXT-X-DISCONTINUITY\\n(?:#EXTINF:.*,\\n.+?adType=preroll[\\s\\S]+?)(?=#EXT-X-DISCONTINUITY)/gm","","/.*\\.m3u8/"],["editJsonInXhr",".layers.*[?.metadata.name==\"POI_Ads\"]","propsToMatch","/PCWeb_Real.json"],["replaceText","script","document.write","window.__APOLLO_STATE__=JSON.parse(JSON.stringify(window.__APOLLO_STATE__));document.write"],["editJson",".*[?.adId]"],["stopTimeout","consent"],["stopTimeout","offsetHeight"],["answerXhr","xml"],["stopListener","load","detect"],["stopListener","click","openPopunder"],["stopTimeout","openPopunder"],["stopListener","load",".getComputedStyle"],["answerFetch","doubleclick"],["stopTimeout","closeBanner"],["stopWindows","!embedtv.best"],["stopScript","setTimeout","adblock"],["removeAttribute","style","[style*=\"z-index\"]","stay"],["removeText","script",":visible"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["stopOnStack","setTimeout","onload"],["set","adsPlayer","undefined"],["set","blockAdBlock._options.baitClass","null"],["stopTimeout","charAt"],["stopTimeout","fadeIn","0"],["stopScript","decodeURIComponent","checkAD"],["stopTimeout","jQuery"],["stopScript","$","detectAdBlocker"],["stopTimeout","showModal"],["set","document.blocked_var","1"],["set","____ads_js_blocked","false"],["set","wIsAdBlocked","false"],["stopTimeout","check"],["removeClass","twig-body"],["stopOnStack","document.getElementById","adsBlocked"],["stopOnRead","NoAdBlock"],["set","countClicks","0"],["set","settings.adBlockerDetection","false"],["stopScript","$",".show"],["stopEvalIf","popUnderStage"],["set","bscheck.adblocker","noopFunc"],["fastInterval","counter","*"],["stopTimeout","googlefc"],["stopScript","$",".init"],["removeText","script","/adb|offsetWidth|eval/i"],["stopEvalIf","/adbl/i"],["set","popit","false"],["stopTimeout","exitTimer"],["fastInterval","countDown"],["removeText","script","var Data"],["stopScript","onload","puHref"],["stopTimeout","nitroAds"],["set","openWindow","noopFunc"],["stopTimeout","Check"],["removeCookies","/^/"],["stopOnRead","wpsite_clickable_data"],["set","adsProvider.init","noopFunc"],["set","SDKLoaded","true"],["stopTimeout","/null|Error/","10000"],["stopListener","DOMContentLoaded","/atob|overlay/"],["stopListener","","vads"],["stopOnRead","doSecondPop"],["stopOnRead","adBlockerDetected"],["stopScript","$","#advVid"],["replaceText","script","/\\(window\\.show[^\\)]+\\)/","(true)","condition","classList.add"],["set","showada","true"],["set","showax","true"],["stopOnWrite","app_advert"],["stopOnRead","adp"],["stopOnRead","history.replaceState"],["stopOnRead","ai_run_scripts"],["fastTimeout","download","1100"],["stopOnRead","bizpanda"],["stopOnWrite","__spotSettings"],["removeText","script","/break;case|FingerprintJS/"],["stopListener","message"],["removeJson","movie.advertising.ad_server playlist.movie.advertising.ad_server"],["stopTimeout","fetch"],["stopTimeout","window.location.href=link"],["answerFetch","moonicorn.network"],["removeJson","MediaContainer.Metadata.[].Ad"],["answerFetch","doubleclick.com","","opaque"],["stopTimeout","Adb"],["stopListener","DOMContentLoaded","0x"],["stopTimeout","ai"],["set","Object.prototype.parseXML","noopFunc"],["set","Object.prototype.blackscreenDuration","1"],["set","Object.prototype.adPlayerId",""],["replaceText","script","function defaultTrace","(()=>{let e=!1;window.qyMesh=window.qyMesh||{},window.qyMesh=new Proxy(window.qyMesh,{get:function(a,t,d){return!e&&a?.preload?.Page_recommend_1?.response?.items&&(a.preload.Page_recommend_1.response.items.forEach((e=>{e.extData?.dataExtAd&&(e.extData.dataExtAd={}),e.video&&e.video.forEach((e=>{e.adverts&&(e.adverts=[]),e.data&&(e.data=e.data.filter((e=>!e.ad)))}))})),e=!0),Reflect.get(a,t,d)}})})(); function defaultTrace","sedCount","1"],["replaceText","script","function defaultTrace","!function(){const e={apply:(e,t,o)=>{const i=o[1];if(!i||\"object\"!=typeof i.QiyiPlayerProphetData)return Reflect.apply(e,t,o)}};window.Object.defineProperties=new Proxy(window.Object.defineProperties,e)}(); function defaultTrace","sedCount","1"],["replaceText","script","function defaultTrace","!function(){const s={apply:(c,e,n)=>(n[0]?.adSlots&&(n[0].adSlots=[]),n[1]?.success&&(n[1].success=new Proxy(n[1].success,s)),Reflect.apply(c,e,n))};window.Object.assign=new Proxy(window.Object.assign,s)}(); function defaultTrace","sedCount","1"],["stopScript","document.cookie",":visible"],["stopListener","scroll","undefined"],["stopScript","mMcreateCookie"],["stopOnRead","SmartPopunder.make"],["fastInterval","timeleft"],["removeAttribute","disabled","input[id=\"button1\"][class=\"btn btn-primary\"][disabled]"],["stopScript","$","test"],["stopInterval","daadb"],["set","style","noopFunc"],["stopScript","document.createElement","loadjscssfile"],["stopOnStack","Math","ai_"],["set","google_unique_id","6"],["cookie","downloadbypass","1","",""],["stopListener","click","clickCount"],["fastInterval","count","*"],["stopTimeout","document.location"],["stopTimeout","google"],["stopOnRead","cainPopUp"],["stopOnRead","pURL"],["set","truex","{}"],["set","truex.client","noopFunc"],["stopTimeout","answers"],["stopOnStack","setTimeout","ads"],["stopOnStack","Math.random","inlineScript"],["set","load_ads","trueFunc"],["removeText","script","clicky"],["answerFetch","ad"],["stopScript","document.getElementById","JSON"],["removeText","script","htmls"],["stopOnStack","document.createElement","onerror"],["stopScript","Math","localStorage['\\x"],["replaceText","script","currentTime = 1500 * 2","currentTime = 0"],["removeClass","hidden","button"],["removeAttribute","disabled","button"],["fastInterval","counter","","0.02"],["stopScript","document.querySelector","_0x"],["stopScript","document.write"],["stopOnRead","checkAdsStatus"],["answerXhr","/ad-"],["set","D4zz","noopFunc"],["set","Object.prototype.ads.nopreroll_","true"],["removeText","script","popunder"],["stopScript","RegExp","debugger"],["stopScript","jQuery","No"],["set","SD_IS_BLOCKING","false"],["stopListener","","isBlocking"],["set","td_ad_background_click_link","undefined"],["addHtml","head","<img src='/ad-choices.png' onerror='if (localStorage.length !== 0 || typeof JSON.parse(localStorage._ppp)[\"0_uid\"] !== \"undefined\") {Object.defineProperty(window, \"innerWidth\", {get() { return document.documentElement.offsetWidth + 315 }});}'></img>"],["set","__osw","undefined"],["answerFetch","uniconsent.com"],["stopTimeout","Msg"],["set","noAdBlock","noopFunc"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["stopOnWrite","detector_launch"],["stopOnRead","onAdblockerDetected"],["fastInterval","second"],["removeText","script","googlesyndication"],["stopOnRead","asgPopScript"],["stopScript","Math","/window\\['(?:\\\\x[0-9a-f]{2}){2}/"],["stopEvalIf","adsBlocked"],["stopTimeout","()=>"],["answerFetch","method:/head/i"],["answerFetch","imasdk"],["set","adEnable","true"],["removeJson","adtech-brightline adtech-google-pal adtech-iab-om"],["removeJsonInFetch","ssaiInfo","","propsToMatch","/playbackInfo"],["removeJsonInFetch","fallback.ssaiInfo manifest.url","fallback.ssaiInfo","propsToMatch","/playbackInfo"],["removeXml","xpath(//*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start | //*[name()=\"Period\"][not(.//*[name()=\"SegmentTimeline\"])][not(.//*[name()=\"ContentProtection\"])] | //*[name()=\"Period\"][./*[name()=\"BaseURL\"]][not(.//*[name()=\"ContentProtection\"])][not(.//*[name()=\"AdaptationSet\"][@contentType=\"text\"])])","","/dash.mpd"],["stopListener","load","htmls"],["answerXhr","cls_report?"],["stopScript","document.createElement","appendChild"],["stopScript","Script_Manager"],["set","PreRollAd.timeCounter","0"],["stopOnStack","document.body.appendChild"],["stopListener","","showModal"],["cookie","wallpaper","click"],["removeClass","download-font-button2",".download-font-button"],["set","vastEnabled","false"],["stopScript","document.createElement","adsBlocked"],["stopTimeout","keepChecking"],["stopScript","document.onkeypress"],["removeText","script","/ConsoleBan|alert|AdBlocker/"],["stopOnRead","antiAdBlockerHandler"],["stopScript","$","push-allow-modal"],["stopCall","eval","\"adsBlocked\""],["removeText","style","body:is(:not(.ownlist))"],["stopTimeout","site-access-popup"],["set","waldoSlotIds","true"],["stopScript","atob","Uint8Array"],["set","adblockstatus","false"],["answerFetch","ad-delivery"],["stopEvalIf","adb"],["fastInterval","consoleLoaded?clearInterval"],["editArgument","Object.keys","0","[?.context.bidRequestId].*"],["replaceArgument","RegExp.prototype.test","0","json:\"wirtualnemedia\"","condition","/^dobreprogramy$/"],["stopScript","document.createElement","window.open"],["removeText","script","await fetch"],["stopScript","document.createElement","click"],["stopListener","DOMContentLoaded","adlinkfly_url"],["stopTimeout","/adblocker|alert/"],["stopOnStack","atob","eval"],["answerFetch","doubleclick.net/instream/ad_status.js","war:doubleclick_instream_ad_status.js"],["stopTimeout","redURL"],["stopTimeout","displayMessage"],["stopScript","ips","adb"],["removeText","#text","/スポンサーリンク|Sponsored Link|广告/"],["removeText","#text","PR:"],["stopOnWrite","detectAdblocker"],["set","penci_adlbock.ad_blocker_detector","0"],["stopTimeout","/adsbygoogle|adblock|innerHTML|setTimeout/"],["stopAnimation","/innerHTML|_0x/"],["stopTimeout","/[a-z]\\(!0\\)/","800"],["removeText","script","/userAgent|adb|htmls/"],["stopOnRead","adConfig"],["set","rabLimit","-1"],["set","nudgeAdBlock","noopFunc"],["answerXhr","/googlesyndication|ads/"],["stopScript","document.getElementById","/Content/_AdBlock/AdBlockDetected.html"],["stopOnWrite","adBlckActive"],["stopInterval","AB.html"],["set","feedBack.showAffilaePromo","noopFunc"],["set","ShowAdvertising","{}"],["removeText","script","Brave"],["removeJson","avails"],["stopTimeout","window.location.href","300"],["answerFetch","method:GET"],["stopListener","DOMContentLoaded","location.replace"],["stopListener","mousedown","pop.doEvent"],["set","di.app.WebplayerApp.Ads.Adblocks.app.AdBlockDetectApp.startWithParent","false"],["removeAttribute","onclick","a#downloadbtn[onclick^=\"window.open\"]","stay"],["stopListener","DOMContentLoaded","document.documentElement.lang.toLowerCase"],["removeText","script","wwads"],["set","displayInterstitialAdConfig","false"],["removeText","script","chkADB"],["set","checkAdBlockeraz","noopFunc"],["removeText","script","ai_cookie"],["stopTimeout","/data?|hideLayer/"],["stopTimeout","/adScriptPath|MMDConfig/"],["removeText","script","Exo"],["set","QiyiPlayerProphetData.a.data","{}"],["fastInterval","wait"],["answerFetch","/adsbygoogle|doubleclick/"],["replaceText","script","startTime: '5'","startTime: '0'"],["stopRefresh","12"],["stopOnStack","onload","bodyElement.removeChild"],["answerFetch","url:doubleclick.net","war:googletagservices_gpt.js"],["set","HTMLImageElement.prototype.onerror","undefined"],["stopAnimation","++"],["stopScript","document.createElement","globalThis"],["stopCall","fetch","\"flashtalking\""],["answerXhr","tpc.googlesyndication.com","war:32x32.png"],["stopListener","click","triggered"],["stopTimeout","adblocker"],["set","aoAdBlockDetected","false"],["stopOnWrite","checkAdsStatus"],["click",["#no-thanks-btn"]],["removeText","script","fetch"],["answerFetch","/api/v1/events"],["set","Scribd.Blob.AdBlockerModal","noopFunc"],["answerFetch","adsbygoogle","war:googlesyndication_adsbygoogle.js"],["stopListener","click","ShouldShow"],["stopTimeout","offset"],["removeJsonInFetch","data.device.adsParams data.device.adSponsorshipTemplate","","propsToMatch","url:/appconfig"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["removeText","script","/detectedAdblock|DevTools/"],["fastInterval","downloadTimer"],["removeText","script","adsSrc"],["answerFetch","/ads|google/","length:10","{\"type\": \"cors\"}"],["set","detectedAdblock","noopFunc"],["removeXml","VAST > Ad","","/tserver"],["removeJsonInFetch","response.ads","","propsToMatch","/streams"],["set","adsClasses","undefined"],["set","gsecs","0"],["set","dvsize","52"],["stopOnStack","jQuery","removeDLElements"],["set","testerli","false"],["removeText","script","adBlock"],["removeText","script","/adpreserve|\\/0x/i"],["stopTimeout","readyWait"],["stopListener","load","doTest"],["set","NoAdBlock","noopFunc"],["stopListener","DOMContentLoaded","antiAdBlockerHandler"],["stopTimeout","nads"],["set","nitroAds.abp","true"],["set","onloadUI","noopFunc"],["replaceArgument","document.getElementById","0","null","condition","modal"],["stopScript","document.addEventListener","randomNumber"],["stopOnWrite","probeScript"],["set","one_time","1"],["cookie","popunder","yes","",""],["answerFetch","googlesyndication","","{\"type\":\"cors\"}"],["removeJson","data.searchClassifiedFeed.searchResultView.0.searchResultItemsV2.edges.[-].node.item.content.creative.clickThroughEvent.adsTrackingMetadata.metadata.adRequestId"],["removeJson","data.me.personalizedFeed.feedItems.[-].promo.creative.clickThroughUrl.adsTrackingMetadata.metadata.adRequestId"],["removeJson","data.me.rhrFeed.feedItems.[-].promo.creative.clickThroughUrl.adsTrackingMetadata.metadata.sponsor"],["fastTimeout","count"],["set","GEMG.GPT.Interstitial","noopFunc"],["removeText","script","adblocker"],["replaceText","script","/(function playVideo\\(\\) \\{[\\s\\S]*?\\.remove\\(\\);[\\s\\S]*?\\})/","$1 playVideo();"],["set","amodule.data","emptyArr"],["removeText","script","break;case"],["stopTimeout","inner-ad"],["local","adDisplayed","$remove$"],["set","cabdSettings","undefined"],["removeAttribute","onclick","[onclick=\"goToURL();\"]","complete"],["stopListener","click","overlay"],["set","dtGonza.playeradstime","\"-1\""],["stopOnRead","EV.Dab"],["removeText","script","/adserverDomain|\\);break;case /"],["set","Object.prototype.adUrl"],["replaceText","script","/\\$\\(['\"]\\.play-overlay['\"]\\)\\.click.+/s","document.getElementById(\"mainvideo\").src=srclink;player.currentTrack=0;})})","condition","srclink"],["removeText","script","Anzeige"],["set","jwDefaults.advertising","{}"],["set","elimina_profilazione","1"],["set","elimina_pubblicita","1"],["answerFetch","snigelweb.com"],["setAttribute","ins.adsbygoogle","data-ad-status","unfill-optimize"],["removeText","script","LieDetector"],["removeText","script","document.cookie"],["set","HTMLScriptElement.prototype.onerror","undefined"],["stopOnWrite","showADBOverlay"],["answerXhr","outbrain.com","outbrain"],["answerXhr","s4.cdnpc.net/front/css/style.min.css","slider--features"],["answerXhr","s4.cdnpc.net/vite-bundle/main.css","data-v-d23a26c8"],["answerXhr","cdn.taboola.com/libtrc/san1go-network/loader.js","feOffset"],["removeText","script","detectedAdblock"],["stopListener","click","window.open"],["cookie","BetterJsPop0","1","",""],["stopOnRead","aclib.runPop"],["removeJson","cuepointPlaylist vodPlaybackUrls.result.playbackUrls.cuepoints vodPlaylistedPlaybackUrls.result.playbackUrls.pauseBehavior vodPlaylistedPlaybackUrls.result.playbackUrls.pauseAdsResolution vodPlaylistedPlaybackUrls.result.playbackUrls.intraTitlePlaylist.[-].shouldShowOnScrubBar ads"],["removeXml","xpath(//*[name()=\"Period\"][.//*[@value=\"Ad\"]] | /*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start)","[value=\"Ad\"]",".mpd"],["removeXml","xpath(//*[name()=\"Period\"][.//*[@value=\"Draper\"]] | /*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start)","[value=\"Draper\"]",".mpd"],["removeXml","xpath(//*[name()=\"Period\"][.//*[name()=\"BaseURL\" and contains(text(),\"/interstitial/\")]] | /*[name()=\"MPD\"][.//*[name()=\"BaseURL\" and contains(text(),\"/interstitial/\")]]/@mediaPresentationDuration | /*[name()=\"MPD\"][.//*[name()=\"BaseURL\" and contains(text(),\"/interstitial/\")]]/*[name()=\"Period\"]/@start)","",".mpd"],["stopScript","document.getElementById","adb"],["removeAttribute","onclick","button[onclick^=\"window.open\"]","stay"],["removeAttribute","onclick","a[href][onclick^=\"openit\"]","stay"],["answerXhr","pubfuture","length:10"],["stopListener","mouseup","open"],["set","isAdBlocked","noopFunc"],["stopScript","document.addEventListener","localStorage"],["set","aaw","{}"],["set","aaw.processAdsOnPage","noopFunc"],["local","adblock_warning_pages_count","$remove$"],["set","CAD.pageblockerWarning","noopFunc"],["stopTimeout","length"],["cookieAndReload","godbayadblock","godbayadblock"],["removeText","script","/alert|brave|blocker/i"],["set","advanced_ads_check_adblocker","noopFunc"],["spoofStyle","div[class=\"nav tabTop\"] + div > div:first-child > div:first-child > a:has(> img[src*=\"/\"][src*=\"_\"][alt]), #head + div[id] > div:last-child > div > a:has(> img[src*=\"/\"][src*=\"_\"][alt])","display","block"],["removeText","script","/ai_|eval|Google/"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopWindows","!/^\\/|_self|alexsports|nativesurge/"],["stopScript","atob","self.Math"],["removeText","script","/isAdBlockActive|WebAssembly/"],["removeText","script","/andbox|adBlock|data-zone|histats|contextmenu|ConsoleBan/"],["fastInterval","()=>{var c=Kb","1000","0.2"],["removeText","script","closePlayer"],["stopScript","document.addEventListener","lastPopupTime"],["stopWindows","/^ [-\\d]/"],["stopListener","DOMContentLoaded","Popunder"],["set","importFAB","undefined"],["stopOnRead","redirectOnClick"],["stopTimeout","googlesyndication"],["replaceText","script","window.dataLayer =","(()=>{document.querySelectorAll(`form:has(> input[value$=\".mp3\"])`).forEach(el=>{let url=el.querySelector(\"input\").getAttribute(\"value\");el.setAttribute(\"action\",url)})})();window.dataLayer =","sedCount","1"],["replaceText","script",",availableAds:[",",availableAds:[],noAds:[","sedCount","1"],["removeJson","bannerad sidebar ti_sidebar"],["stopTimeout","sub"],["stopTimeout","/createElement|addEventListener|clientHeight/"],["cookieAndReload","skipAd","1","",""],["straightenLinks","a[href^=\"https://toonhub4u.com/redirect/\"]","?url -base64"],["stopWindows","!notunmovie"],["replaceText","script","popupAdsUrl","nopopup"],["replaceText","script","window.location.href","// window.location.href"],["stopListener","click","location"],["removeText","script","enable_ad_block_detector"],["removeText","script","/const ads/i"],["stopTimeout","TNCMS.DMP"],["stopTimeout","=>"],["editJsonInFetch",".metadata.hideAds=true","propsToMatch","a2d.tv/play/"],["addHtml","head","<img src='x.png' onerror=\"(function(){'use strict';const b=()=>{window.adnumber=0;window.fusetag={loadSlots:()=>{}};if(typeof window.startWebSocket==='function'){window.startWebSocket();window.adblockloaded=()=>{}}};const o=new MutationObserver(()=>{if(window.startWebSocket){b();o.disconnect()}});o.observe(document.documentElement,{childList:true,subtree:true});window.addEventListener('load',b)})();\">"],["removeText","script","AdBlockChecker"],["removeText","style",".modal-content"],["set","clicked","2"],["removeText","script","/popunder|contextmenu/"],["stopTimeout","/Werbeblocker|refresh\\\\/"],["stopNavigation","/werbeblocker/i"],["set","cwAdblockDisabled","true"],["set","flashvars.adv_pre_url",""],["stopOnRead","detector_launch"],["stopScript","$","vglnk"],["local","pdadsLastClosed","$now$"],["stopElementCall","HTMLElement.prototype.click","[href^=\"https://whulsaux.com\"]"],["removeText","script","window.SCHEDULE.home"],["set","AdProvider","noopFunc"],["set","AdProvider.push","noopFunc"],["removeText","script",".onerror"],["replaceText","script","startPreroll();"],["removeText","script","/google_esf|ins\\.adsbygoogle/"],["fastInterval","counter--","*"],["stopScript","Date.now","shouldRun"],["replaceText","script","if (bait)","if (false)"],["session","adblockDismissed","1"],["removeText","script","adScripts"],["removeText","script","/_0x|'innerHTML'/"],["set","ConFig.config.ads","json:{\"pause\":{\"state\":{}}}"],["replaceText","script","let ConFig","var ConFig"],["replaceText","script","if (!prerollPlayed)","if(!prerollPlayed){prerollPlayed=true;prerollActive=true;startMainVideo();}if (false)"],["replaceText","script","video.onclick = null;"],["editJson",".props.pageProps.globalData.publisherFeatureFlags.enableAdBlockDetection=false"],["editJson",".props.pageProps.globalData.publisherFeatureFlags.enableHardAdBlockDetection=false"],["removeText","script","_buildOverlay"],["removeJsonInFetch","sponsor ad_provider","","propsToMatch","api.openlua.cloud"],["stopListener","error","script-error"],["stopOnStack","Element.prototype.remove","probe"],["stopOnStack","HTMLElement.prototype.remove","probe"],["removeText","script","baits.push"],["removeText","script","offsetParent"],["local","aninami-smartlink-last","$now$"],["session","kw_ad_shown","5"],["session","kw_ad_clicks","2"],["session","kw_ad_last","$now$"],["removeText","script","!adsbygoogle.loaded"],["stopListener","click","atob","protect","1"],["removeText","script",".removeClass","includes","data-hash"],["setAttribute","body","data-allok","y"],["removeJsonInFetch","data.promotions","","propsToMatch","/graphql"],["set","foxizParams.adDetectorMethod",""],["replaceText","script","anti_adblock_enabled:true","anti_adblock_enabled:false"],["editJsonInFetch",".stories.*[?.storyType==\"ad\"]","propsToMatch","cykloStories"],["stopTimeout","/adblock|Error|getComputedStyle/"],["stopListener","/click|pointerup/","handleUserAction"],["removeText","script",".offsetHeight"],["stopListener","","triggerPopunder"],["stopListener","error","/^function\\([a-z]\\)\\{[a-z]\\([a-z]\\)\\}$|!1/"],["set","VVADS","undefined"],["set","FVPOA","undefined"],["set","Object.prototype.adService.initialize","noopFunc"],["set","ga","noopFunc"],["fastTimeout","isPeriodic","*"],["stopOnStack","History","/(^(?!.*(Function|HTMLDocument).*))/"],["set","datalayer","[]"],["set","google.ima.dai","{}"],["answerXhr","/froloa.js"],["fastInterval","adv","*"],["set","initializeNewRelic","noopFunc"],["set","stLight","{}"],["set","stLight.options","noopFunc"],["set","sensorsDataAnalytic201505","{}"],["set","sensorsDataAnalytic201505.track","noopFunc"],["fastTimeout","taboola timeout","*","0.001"],["fastTimeout","clearInterval(run)","5000","0.001"],["cookie","am-sub","1","",""],["answerFetch","/piwik-"],["fastTimeout","isPeriodic","2200","0.001"],["fastTimeout","isPeriodic","2300","0.001"],["set","clicky","{}"],["set","clicky.goal","noopFunc"],["set","mParticle.Identity.getCurrentUser","noopFunc"],["set","appInfo.snowplow.trackSelfDescribingEvent","noopFunc"],["replaceText","script","gtag != null","false"],["set","utag","{}"],["set","utag.link","noopFunc"],["set","Object.prototype.disablecommercials","true"],["set","Object.prototype._autoPlayOnlyWithPrerollAd","false"],["set","googletag.setConfig","noopFunc"],["answerXhr","/vast.php?"],["answerXhr","/click\\.com|preroll|native_render\\.js|acscdn/","length:10001"],["stopTimeout","/^\\s*function\\s*\\(\\s*\\)\\s*{\\s*[a-zA-Z]{1,2}\\s*\\(.{1,10}$/"],["stopTimeout","/bjwywsj|bhhsywi|caoampzpue|2147|00z0oq|qrqwrruqwwtz|kA_z3az21|trwqqkzka1c2|oon\\=\\\"cy|zaz,ee/"],["stopTimeout","/function\\(\\)\\s*\\{\\s*var .{70,300}\\s*\\)\\s*\\}\\s*$/","4000-6000"],["stopTimeout","console["],["stopScript","Math.random","parseInt(localStorage['\\x"],["replaceText","script","(popupLoaded)","(true)"],["local","BLOCKED_FLAG_KEY","$remove$"],["stopOnStack","document.querySelectorAll","security.js"],["stopListener","/click|load/","/document\\.location|pop\\.|exo|cookie|\\.php/"],["stopWindows","/ok_|pemsrv\\.com|window\\.location\\.href/"],["replaceArgument","parseInt","0","json:\"1800000000000\"","condition","/^(179\\d{10}|null)$/"],["replaceArgument","parseFloat","0","json:\"1800000000000\"","condition","/^(179\\d{10}|null)$/"],["replaceArgument","Number","0","json:\"1800000000000\"","condition","/^179\\d{10}$/"],["replaceResult","atob","/^https:\\/\\/s\\.pemsrv\\.com.+/","window.location.href"],["set","doAdRedirect","noopFunc"],["replaceArgument","document.getElementById","0","","condition","/^wall-backdrop$/"],["stopTimeout","/unknown|BLOCKED/i"],["stopScript","fetch","_0x","/^data:/"],["removeText","script","(self);"],["stopScript","atob","new"],["replaceArgument","String.prototype.includes","0","undefined","condition","/^checkout$/"],["stopScript","WebSocket","event.data"],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["stopScript","document.getElementsByTagName",".pubads"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["removeText","script","\"v4ac1eiZr0\""],["set","gnt.x.adm",""],["removeJson","data.*.elements.edges.[].node.outboundLink"],["removeJson","data.children.[].data.outbound_link"],["stopScript","document.createElement",".js"],["removeText","script","/join\\(\\'\\'\\)/"],["removeText","script","/join\\(\\\"\\\"\\)/"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["stopEvalIf","/07c225f3\\.online|content-loader\\.com|css-load\\.com|html-load\\.com/"],["set","bmak.js_post","false"],["straightenLinks","a[href^=\"https://click.linksynergy.com/\"][href*=\"link?id=\"][href*=\"&murl=http\"]","?murl"],["straightenLinks","a[href^=\"/vp/player/to/?u=http\"], a[href^=\"/vp/download/goto/?u=http\"]","?u"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","a[href^=\"https://shop-links.co/link/?\"][href*=\"&url=http\"]","?url"],["straightenLinks","a[href^=\"https://redirect.viglink.com/?\"][href*=\"ourl=http\"]","?ourl"],["straightenLinks","a[href^=\"https://online.adservicemedia.dk/\"][href*=\"deeplink=http\"]","?deeplink"],["straightenLinks","a[href*=\".justwatch.com/a?\"][href*=\"&r=http\"]","?r"],["set","Object.prototype.updateModifiedCommerceUrl","noopFunc"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","body a[href*=\"/Proxy.ashx?\"][href*=\"GR_URL=http\"]","?GR_URL"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"ued=http\"]","?ued"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"p=http\"]","?p"],["straightenLinks","body a[href^=\"https://spreaker.onelink.me/\"][href*=\"&af_web_dp=http\"]","?af_web_dp"],["straightenLinks","body a[href^=\"/link.php?url=http\"]","?url"],["removeCookies","realm.cookiesAndJavascript"],["removeCookies","/LithiumVisitor|ValueSurveyVisitorCount|VISITOR_BEACON/"],["removeCookies","kt_ips"],["local","bp-analytics","$remove$"],["removeCookies","kim-tracker-uid"],["removeCookies","/^_pk_id./","when","scroll keydown"],["removeCookies","_shopify_y","when","scroll keydown"],["local","/lc_anon_user_id|_constructorio_search_client_id/","$remove$"],["removeCookies","/articlesRead|previousPage/"],["straightenLinks","a[href*=\"https://nl.pepper.com/visit/\"][title^=\"https://\"]","[title]"],["removeText","script","vglnk"],["replaceInFetch","/#rcmrclid=[a-zA-Z0-9]+/g","","rcm.rambler.ru"],["session","nxt_is_incognito","false"],["straightenLinks","a[href^=\"https://cna.st/\"][data-offer-url^=\"https://\"]","[data-offer-url]"],["removeCookies","/_alooma/"],["removeAttribute","onclick|oncontextmenu|onmouseover","a[href][onclick*=\"this.href\"]","stay"],["removeText","script","/detect|FingerprintJS/"],["removeCookies","_vid_t"],["local","/^_vid_(lr|t)$/","$remove$"],["answerFetch","method:POST body:/content_view|impression|page_view/"],["removeCookies","/_shopify_y|yotpo_pixel/","when","scroll keydown"],["answerFetch","faro.civitai.com"],["answerXhr","method:POST body:/\"track\"|adblock/"],["removeText","script","/RegExp\\(\\'/","condition","RegExp"],["answerFetch","litix.io"],["answerXhr","brightline.tv"]],"sites":{"pandadevelopment.net":[0],"anakteknik.co.id":[0],"javball.com":[0,58,81,426],"sexwebvideo.com":[0],"lnk.lt":[0,867],"enjoyfuck.com":[1,122],"fuckmonstercock.com":[1,122],"hiddencamstube.com":[1,122],"kissmaturestube.com":[1,122],"asianbabestube.com":[1,122],"blowjobpornset.com":[1,122],"gopornindian.com":[1,122],"japanesemomsex.com":[1,122],"japanxxxass.com":[1,122],"maturepussies.pro":[1,122],"new-xxxvideos.com":[1,122],"xxxvideostrue.com":[1,122],"agedvideos.com":[1,122],"blowjobfucks.com":[1,122],"dirtyasiantube.com":[1,122],"setfucktube.com":[1,122],"freehqtube.com":[1,122],"gallant-matures.com":[1,122],"hqhardcoreporno.com":[1,122],"tubevintageporn.com":[1,122],"lightxxxtube.com":[1,122],"nudisteens.com":[1],"onlineteenhub.com":[1,122],"sexhardtubes.com":[1,122],"au-di-tions.com":[2],"casutalaurei.ro":[2],"magicseaweed.com":[2],"therelaxedhomeschool.com":[2],"goodnewsnetwork.org":[2,208,209],"greenarrowtv.com":[2,208,209],"hodgepodgehippie.com":[2,208,209],"indesignskills.com":[2,208,209],"leprogres.fr":[2,208,209],"savespendsplurge.com":[2,208,209],"tastefullyeclectic.com":[2,208,209],"sms-receive-online.com":[3],"latitude.to":[4],"cardscanner.co":[4],"myqqjd.com":[4,320],"apkhex.com":[4,535],"nullscripts.net":[4],"topsporter.net":[4,7,16,139,181,606,607,608],"forum-xiaomi.com":[4],"newyorkupstate.com":[5],"programme-tv.net":[5,361,363,387],"usatoday.com":[5,336,347,348,928],"pcgamer.com":[5,361,363,389],"convertinmp4.com":[6],"1fichier.com":[6,59,60],"blizzboygames.net":[6,276],"bilibili.com":[6,431],"embedtv.best":[8,136,450,906],"modistreams.org":[8],"nbabox.me":[8],"nflbite.com":[8,297],"playoffsstream.com":[8],"sushiscan.net":[8],"tvableon.me":[8,158,303],"yifysubtitles.ch":[8],"embedstream.me":[8,110,158,179,276,296,305,510,511],"moviefone.com":[9],"car.com":[9],"html.net":[9],"marmiton.org":[9],"wunderground.com":[9,350,448,887,888,923,924],"rockpapershotgun.com":[10,12],"cwseed.com":[11],"imgtorrnt.in":[13,30,43],"xxxvideos247.com":[13],"young-pussy.com":[13],"8teenxxx.com":[13],"porn0.tv":[13,81],"sexato.com":[13],"javbobo.com":[13,19,427],"zhlednito.cz":[13,285,289],"needgayporn.com":[13,81],"downsub.com":[14],"pic-upload.de":[14],"tusfiles.com":[14,23,54,296,305],"wiwo.de":[15],"clik.pw":[17,276],"goto.com.np":[17,124],"fapality.com":[17,43],"coinlyhub.com":[17,37,123,176,228],"adshrink.it":[17,88],"oceanof-games.com":[17],"watchmonkonline.com":[17,276],"pornobengala.com":[17],"milffabrik.com":[17,57,290,518],"pornoklinge.com":[17,57,290],"xnxx-sexfilme.com":[17,57,290,291],"bestgamehack.top":[17],"androidsite.net":[17],"musicsite.biz":[17],"softwaresite.net":[17],"moviehaxx.pro":[17],"radiotormentamx.com":[18],"socks24.org":[18],"freeomovie.info":[19,23,944],"netflixporno.net":[19,23,944],"youx.xxx":[19,30,84],"thesukan.net":[20],"bibliopanda.com":[20],"enciclopediaonline.com":[20],"ichberlin.com":[20],"ireez.com":[20],"torascripts.org":[20],"jootc.com":[20],"mettablog.com":[20,298],"pitchfork.com":[21,970],"venge.io":[21,492,493],"nitroflare.com":[22,65],"vortez.net":[23,44],"tubemania.org":[23],"69games.xxx":[23,81,93],"lolhentai.net":[23,34],"asiananimaltube.org":[23],"cartoonporno.xxx":[23,39],"camwhorespy.com":[23,147,148,149],"fileone.tv":[23,81,247,276],"simsdom.com":[23,172,298],"xxxbunker.com":[23],"ncdnx3.xyz":[23],"vladan.fr":[23,140],"ujav.me":[23,82,206,247],"dreamfancy.org":[23,78],"exe.app":[23,37,45,123,218,298],"gfsvideos.com":[23,43],"fitnakedgirls.com":[23],"youramateurtube.com":[23],"bembed.net":[23,260,313],"vidguardto.xyz":[23,260],"d0o0d.com":[23,27,179,407,408,409],"vvide0.com":[23,27,303,407,408,409],"charlessheimprove.com":[23,68,247,410],"derricknationtop.com":[23,68,247,410],"jefferycontrolmodel.com":[23,68,247,410],"jennifereconomicgive.com":[23,68,247,410],"kathyinformationwhether.com":[23,68,247,410],"kellywhatcould.com":[23,68,247,410],"lauradaydo.com":[23,68,247,410],"megankiddifference.com":[23,68,247,410],"richardquestionbuilding.com":[23,68,247,410],"tracylocalschool.com":[23,68,247,410],"mov18plus.cloud":[23,311,412,413],"turbovidhls.com":[23,163,415,416],"turtleviplay.xyz":[23,417,418],"m1xdrop.com":[23,419],"tapepops.com":[23,28,276,301,303,306,420,421,422,744],"tapewithadblock.org":[23,28,179,276,420,421,422,980],"lulustream.com":[23,236,276,282,304,311,423,424],"meuplayeronlinehd.com":[23,444,452],"savethevideo.com":[23],"kaplog.com":[23,276],"thejournal.ie":[23],"movi.pk":[23,139,276,496],"www-y2mate.com":[23,296],"kaotic.com":[23],"javquick.com":[23],"analsexstars.com":[23],"bfclive.com":[23,188],"masstamilans.com":[23],"svetserialu.to":[23],"blu-ray.com":[23,337],"vtube.to":[23,220,566,569],"k1nk.co":[23,86,236],"bc.vc":[23],"nosteam.ro":[23,263],"filmeonline2018.net":[23],"watchcalifornicationonline.com":[23],"watchsuitsonline.net":[23],"sexypornpictures.org":[23],"softwaresolutionshere.com":[23,616],"player.gayfor.us":[23],"up-4ever.net":[23,179,303,865],"tnp98.xyz":[23,651],"yt2conv.com":[23,656],"superembeds.com":[23],"player.bestrapeporn.com":[23],"a-b-c-d-e-f9jeats0w5hf22jbbxcrpnq37qq6nbxjwypsy.fun":[23,557],"xvideos.com":[23,687],"itv.com":[23,704],"0vg9r.com":[23,303,713],"bysebuho.com":[23,303,713],"bysetayico.com":[23,303,713],"pornx.to":[23,306],"movies7.to":[23,298],"stownrusis.com":[23],"autoembed.cc":[23,49,743],"wvv-fmovies.com":[23],"g-streaming.com":[23],"send.cm":[23,179,305,751],"uupbom.com":[23,179],"xxxbfvideo.net":[23,752],"filmy4wap.uno":[23],"flyplayer.xyz":[23],"live-sport.duktek.pro":[23,49],"1movielinkbd.com":[23],"bigconv.com":[23],"uxjvp.pro":[23],"worthcrete.com":[23,69,139,427,442],"4tube.live":[23,801],"instantcloud.site":[23],"notunmovie.link":[23],"animeyubi.com":[23],"fileq.net":[23,816],"indopanas.cyou":[23,830],"doods.to":[23,303,899,900,901,902,903,904],"2cf0xzdu.com":[23,557],"longfiles.com":[24],"dropnudes.com":[25,328],"gendatabase.com":[25,328],"cambb.xxx":[25],"nudecams.xxx":[25],"homeairquality.org":[25,101],"appsmodz.com":[25,559,560],"bingotingo.com":[25,333,561],"freecodezilla.net":[25,272],"rimworldbase.com":[25,506],"h-game18.xyz":[25,625],"jpopsingles.eu":[25,69,179,276,303,308,321,586,657,699,700,701,702,703],"btvsport.bg":[25,101,589],"hunterscomics.com":[25,304,330,770],"condorsoft.co":[25],"merkur.de":[26,274],"nflstream.tv":[27],"peetube.cc":[27,76],"mmopeon.ru":[27],"123mf9.my":[28],"embedstreams.me":[28],"engstreams.shop":[28,303],"joyousplay.xyz":[28,303,742],"adbypass.org":[28],"bypass.city":[28],"javtiful.com":[29,38,69,77,188,273,276,278],"xxvideoss.org":[29,276],"vermangasporno.com":[30,81,92],"pdfindir.net":[30],"zonebourse.com":[31,719,720],"pornhoarder.net":[32,204,762],"gotporn.com":[33,47,81],"jennylist.xyz":[34],"erowall.com":[34,43],"2adultflashgames.com":[34],"payskip.org":[35,37,55,132,276],"dozarte.com":[35,74],"al.ly":[36],"bbf.lt":[36],"iiv.pl":[36],"url.gem-flash.com":[36],"telepisodes.org":[36,303],"foxseotools.com":[37,177],"miklpro.com":[37,123],"rshrt.com":[37,123],"disheye.com":[37,101,541],"weadown.com":[37,464,601],"4br.me":[37,114,670],"sheshaft.com":[38],"camseek.tv":[38],"manytoon.com":[38],"xxgasm.com":[38,276],"sarapbabe.com":[38,562],"viralxxxporn.com":[40,81,287,292],"camwhorez.tv":[40,56,150,821],"hotovs.com":[41],"mp3cut.net":[42],"area51.porn":[43],"multporn.net":[43,81],"gosexpod.com":[43,221,222],"scopateitaliane.it":[43],"privateindianmovies.com":[43],"bdsmslavemovie.com":[43],"freshbbw.com":[43],"iwantmature.com":[43],"hard-tube-porn.com":[43],"klaustube.com":[43],"kaboomtube.com":[43],"nakenprat.com":[43],"pornstarsadvice.com":[43,81],"thehentaiworld.com":[43,81],"queenofmature.com":[43],"rawindianporn.com":[43],"rainytube.com":[43],"stileproject.com":[43],"porntubegf.com":[43],"hentaiarena.com":[43,81],"absolugirl.com":[43],"sosyalbilgiler.net":[45],"hidefninja.com":[45,273],"worldofbin.com":[45],"juegoviejo.com":[46],"dosya.co":[46],"tune.pk":[48],"join2babes.com":[49],"nightdreambabe.com":[49],"pussystate.com":[49],"fuckundies.com":[50,166,167],"e-sushi.fr":[51],"frprn.com":[52,81],"techperiod.com":[53],"afrodity.sk":[54],"couponsuniverse.com":[54],"extreme-board.com":[54],"payt.com":[54],"podkontrola.pl":[54],"imgdawgknuttz.com":[55,69,187,200,298],"rule34video.com":[56],"bigtitslust.com":[56,509],"ebony8.com":[56,509],"tnaflix.com":[57,66,67],"babesexy.com":[57,70],"youlikeboys.com":[57,81],"adultasianporn.com":[57,490],"girlsofdesire.org":[57,289],"freepublicporn.com":[57,81,665],"mangagun.net":[58,311],"gayfor.us":[58,69,81,276],"adictox.com":[58],"feed2all.org":[58,761],"gestyy.com":[61,62,63],"destyy.com":[62,63],"urlaubspartner.net":[64],"aninavi.blog":[69],"apnablogs.in":[69],"ddd-smart.net":[69],"hentaianimezone.com":[69,284,314,486],"isekaitube.com":[69,327,817],"javhdz.today":[69],"kumaraw.com":[69],"mangaraw18.net":[69],"naijauncut.com":[69],"vintagepornfun.com":[69],"watchporn.to":[69,293,295,959],"yesjavplease.fun":[69],"boysfood.com":[71],"guidetnt.com":[72],"sp-today.com":[72],"picbqqa.sbs":[73,316,317],"imgmgf.sbs":[73,316,317],"pixbnab.shop":[73,316,317],"imgyhq.shop":[73,316,317],"imgolemn.sbs":[73,316,317],"pixjnwe.sbs":[73,316,317],"pixrqqz.shop":[73,316,317],"imgnngr.sbs":[73,316,317],"cheatermad.com":[75,247,320,688],"kashtanka2.com":[76],"daizurin.com":[78],"th-world.com":[78],"oneupload.to":[79],"rubyvid.com":[79,303,306,410,754],"rubyvidhub.com":[79,306,410,754],"nuevos-mu.ucoz.com":[80],"visionias.net":[80],"pharmaguideline.com":[80],"1teentubeporn.com":[81],"3gaytube.com":[81],"amazon-love.com":[81],"animetoast.cc":[81],"bbwfest.com":[81],"boystube.link":[81,320],"cdimg.blog.2nt.com":[81],"celebrityleakednudes.com":[81],"cerdas.com":[81],"csrevo.com":[81],"dirtytamil.com":[81],"ebonyassclips.com":[81],"erogarga.com":[81],"faptube.com":[81],"fatxxxtube.com":[81],"findtranny.com":[81],"foxnxx.com":[81],"fuckmilf.net":[81],"hardfacefuck.com":[81],"hdjavonline.com":[81],"hentai20.io":[81],"hentaibros.com":[81],"hmanga.asia":[81],"hornyfanz.com":[81],"hqpornero.com":[81],"hqpornstream.com":[81],"ideal-teens.com":[81],"incontri-in-italia.com":[81],"iusedtobeaboss.com":[81,654],"jasmr.net":[81],"javmelon.com":[81],"javrave.club":[81],"kill-the-hero.com":[81],"likuoo.video":[81],"mangahub.io":[81,298],"manhwaread.com":[81],"manhwaus.net":[81],"manyakan.com":[81,252],"migliori-escort.com":[81],"mommyporntube.com":[81],"muchfap.com":[81],"mypornhere.com":[81,219,536],"myxclip.com":[81],"nudeblackgirlfriend.com":[81],"ok.xxx":[81],"onepiecemangafree.com":[81],"onscreens.me":[81,134,497,584],"plumpxxxtube.com":[81],"pornohd.blue":[81],"pornone.com":[81,160],"pornsai.com":[81],"pornsex-pics.com":[81],"porntrex.video":[81],"pulpo69.com":[81],"rednowtube.com":[81],"repicsx.com":[81],"rushporn.xxx":[81],"tamilsexstory.net":[81],"thaihotmodels.com":[81,276],"theeminenceinshadowmanga.com":[81],"thematurexxx.com":[81],"tioanime.com":[81],"tok-thots.com":[81],"tomatespodres.com":[81],"trannysexmpegs.com":[81],"voyeurblog.net":[81],"wantmature.com":[81],"xemphim1.top":[81,278],"xfantazy.org":[81],"xnxxhamster.net":[81],"xszav.club":[81],"xxxshut.com":[81,320],"yaoiscan.com":[81],"sfastwish.com":[82],"xn--90afacv0cu2a3cr.xn--p1ai":[82],"jav247.top":[82],"onscreensvideo.com":[82],"fc2stream.tv":[82,622],"javhahaha.us":[82],"8tracks.com":[83],"bombshellbling.com":[85,402],"ketoconnect.net":[85,401],"mynaturalfamily.com":[85,402],"porngem.com":[86],"praxis-jugendarbeit.de":[87],"hotpress.info":[87],"gewinde-normen.de":[87],"presentation-ppt.com":[88],"minecraftraffle.com":[89],"stream.nbcsports.com":[90],"daemon-hentai.com":[91,237,283,326,445,446,447],"ytjar.info":[91],"tokuzl.net":[91,738,739],"mirrored.to":[91,760,786],"clickapi.net":[91,805],"flacdownloader.com":[91,814],"streamdesi.com":[91,276],"brainzaps.tv":[91],"aninami.site":[91,851],"kawaii-anime.com":[91,318,852,853,854],"net77.cc":[91,673,857,858],"vikuy.click":[91,276],"dirtyship.com":[92,120],"fullporner.com":[92,640],"eporner.com":[94,95,96,97],"haaretz.co.il":[98,99,100],"minorpatch.com":[101,461],"chimicamo.org":[101,171],"hax.co.id":[101],"paketmu.com":[101],"maths.news":[101],"mathstutor.life":[101],"unitystr.com":[101],"olarila.com":[101,135],"freex2line.onlinex":[101],"hostmath.com":[101,226],"fivemdev.org":[101],"civitai.red":[101],"civitai.com":[101,978],"gurusiana.id":[101],"collider.com":[101,335,350,567,927],"howtogeek.com":[101,335,349,350,567,927],"xda-developers.com":[101,335,350,469,567,945,946,953,954,965],"leakshaven.com":[101],"ytapi.cc":[101,137],"avoiderrors.com":[102],"gatcha.org":[102],"kusonime.com":[102,500,501,502,503],"wapkiz.com":[103],"bsierad.com":[103],"yeutienganh.com":[103],"babyjimaditya.com":[103],"beritasulteng.com":[103],"indofirmware.site":[103],"www.twitch.tv":[104],"anonymousemail.me":[105],"auto-data.net":[105],"gogodl.com":[105],"traductionjeux.com":[105],"cityam.com":[106],"thesimsresource.com":[107,108],"igay69.com":[109,662,663],"video1tube.com":[111,482],"gnomio.com":[112],"freemagazines.top":[112,139,234,464,485,495],"ctrl.blog":[113],"coverapi.store":[114],"mac2sell.net":[115],"iphonechecker.herokuapp.com":[115],"topsport.bg":[115,543,652,653],"webcafe.bg":[115,543,652,653],"thenewsdrill.com":[115],"nulledteam.com":[116],"bestialitysextaboo.com":[117],"xxxtubezoo.com":[118,119],"camgirlbay.net":[120],"rodude.com":[120],"autobild.de":[121,274,361,385],"xn--k9ja7fb0161b5jtgfm.jp":[125],"officecoach24.de":[125],"withukor.com":[125],"mediapemersatubangsa.com":[125,276],"megawypas.com":[125],"icy-veins.com":[126],"fallbrook247.com":[127],"gamesgames.com":[127],"gamerevolution.com":[127,338],"stealthoptional.com":[127,335],"scriptzhub.com":[128],"ad-doge.com":[129],"playrust.io":[130],"dailybreeze.com":[131,969],"thehiddenbay.com":[133],"megatube.xxx":[134],"player.subespanolvip.com":[134],"koreanbj.club":[134],"theclashify.com":[135],"jnovels.com":[138],"actresstoday.com":[139],"needrombd.com":[139,298],"pockettactics.com":[141,361,379],"vinylcollective.com":[142],"houstonpress.com":[143],"westword.com":[143,275],"muyinteresante.es":[144],"zoomtventertainment.com":[145],"gold-24.net":[146,320],"celebmix.com":[151],"karanapk.com":[152],"coatingsworld.com":[153],"labelandnarrowweb.com":[153],"comprovendolibri.it":[154],"calculator-online.net":[155,551],"mtg-print.com":[155],"windowsmatters.com":[156],"arab4media.com":[157],"cloudapps.herokuapp.com":[159],"youfiles.herokuapp.com":[159],"softwarecrackguru.com":[161],"fruitlab.com":[162],"garoetpos.com":[162],"ftlauderdalebeachcam.com":[164],"porttampawebcam.com":[164],"badassdownloader.com":[164,476],"badassoftcore.com":[164],"liveuamap.com":[165],"apetube.asia":[166,167],"beegvideoz.com":[166,167],"hotxxxjapanese.com":[166,167],"japanxxxworld.com":[166,167],"monkeyanimalporn.com":[166,167],"nicematureporn.com":[166,167],"realjapansex.com":[166,167],"retroporn.world":[166,167],"tnaflix.asia":[166,167],"xxxteenyporn.com":[166,167],"thepiratebay10.org":[168],"cluset.com":[169,540],"dvdporngay.com":[170],"gameszap.com":[171],"tonpornodujour.com":[173,202],"dokumen.tips":[174],"activistpost.com":[175,178],"animesultra.net":[179,296],"comedyshow.to":[179],"embedpk.net":[179,296],"game-2u.com":[179],"godzcast.com":[179,296],"harimanga.com":[179],"kunmanga.com":[179,276,296],"netizensbuzz.com":[179],"odiasia.sbs":[179],"rahim-soft.com":[179,320],"reddit-soccerstreams.com":[179],"share.filesh.site":[179,296],"vikistream.com":[179,276,299],"zvision.link":[179,296],"hackstore.me":[180],"mexicogob.com":[181,182,183],"hubzter.com":[184],"gamingdeputy.com":[185],"pornfactors.com":[186],"watchkobestreams.info":[187,276],"konten.co.id":[189],"whatfontis.com":[190],"prescottenews.com":[191],"mz-web.de":[192,274],"macrotrends.net":[193,194,889,890],"lippycorn.com":[195],"penis-bilder.com":[196,199],"lyricsongation.com":[196],"interfans.org":[196,214,272],"gametop.com":[197],"myfreeblack.com":[198],"poki-gdn.com":[201],"localizaagencia.com":[203],"lookimg.com":[203],"necksdesign.com":[203],"alltechnerd.com":[203,487],"omgexploits.com":[203],"gifans.com":[203,527],"courseleader.net":[204,784,785],"dropbang.net":[204,784,785],"fbstream.is":[204,784],"meltol.net":[204,784,785],"sportzonline.site":[204,784,785],"totalsportek1000.com":[204,784],"courseboat.com":[205],"cashbux.work":[207],"afly.pro":[207],"watchfacebook.com":[207],"web1s.asia":[207,667],"bokugents.com":[207,324],"lscomic.com":[207],"freeltc.online":[207],"flixlatam.com":[207],"farodevigo.es":[210,800],"laopiniondemalaga.es":[210,800],"regio7.cat":[210,800],"thecrazytourist.com":[211],"playstore.pw":[212,217,599],"joyn.de":[213],"cnbc.com":[215],"arcadeprehacks.com":[216],"eliobenedetto.it":[217],"iamflorianschulze.com":[217],"magesypro.com":[217],"medeberiyax.com":[217],"freex2line.online":[220,672,674,675,676,677,678],"pornclassic.tube":[223,224],"secretsdujeu.com":[225],"wttw.com":[226],"namasce.pl":[227],"fikfak.net":[229],"realbbc.xyz":[229],"nulledbear.com":[230],"fotografareindigitale.com":[231],"mesquitaonline.com":[232],"techmuzz.com":[233],"elektrikmen.com":[234],"carryflix.icu":[234,320],"peppe8o.com":[234],"savingsomegreen.com":[234],"bigten.org":[235],"floridagators.com":[235],"friscofighters.com":[235],"gocreighton.com":[235],"gousfbulls.com":[235],"govandals.com":[235],"goxavier.com":[235],"icgaels.com":[235],"nevadawolfpack.com":[235],"niuhuskies.com":[235],"nusports.com":[235],"ovcsports.com":[235],"soconsports.com":[235],"ubbulls.com":[235],"umterps.com":[235],"pirateblue.net":[235],"ecac.org":[235],"emueagles.com":[235],"hubison.com":[235],"etownbluejays.com":[235],"gothunderbirds.ca":[235],"lycomingathletics.com":[235],"k-statewomenshoops.net":[235],"kstatefootball.org":[235],"kstatewomenshoops.com":[235],"showdownforrelief.com":[235],"syracusecrunch.com":[235],"wsucougars.com":[235],"embedseek.online":[236,425],"techtobo.com":[238],"ligainsider.de":[239,240,241,916,917],"insidermonkey.com":[242],"tek.no":[243],"tvspielfilm.de":[244,274],"forum.release-apk.com":[245],"cariskuy.com":[246],"letras2.com":[246],"gcloud.live":[247],"qdembed.com":[247],"sharelink-1.site":[247],"lewdcorner.com":[248],"stream.hownetwork.xyz":[249],"orirom.com":[250],"aeonax.com":[251],"convert-case.softbaba.com":[253],"premiumstream.live":[254],"kompasiana.com":[255,376,934,935,936,937,938,939],"dziennikzachodni.pl":[256],"poranny.pl":[256],"texte.work":[257],"breznikar.com":[258],"soninow.com":[259],"listeamed.net":[260,261,312,313],"cryptonetos.ru":[262],"newsmax.com":[264],"freeiphone.fr":[265,537],"latinatoday.it":[266],"lecceprima.it":[266],"padovaoggi.it":[266],"ravennatoday.it":[266],"sondriotoday.it":[266],"veneziatoday.it":[266],"vicenzatoday.it":[266],"gaminginfos.com":[267,639],"arkadiumhosted.com":[268],"thelayoff.com":[269,335,361,377],"hentaipornpics.net":[270,271],"9monate.de":[274],"aachener-nachrichten.de":[274],"abendzeitung-muenchen.de":[274],"about-drinks.com":[274],"baby-vornamen.de":[274],"blick.de":[274],"buzzfeed.at":[274],"deichstube.de":[274],"eatsmarter.de":[274],"elektrobike-online.com":[274],"extratipp.com":[274],"fehmarn24.de":[274],"fid-gesundheitswissen.de":[274],"finya.de":[274],"fremdwort.de":[274],"gelnhaeuser-tageblatt.de":[274],"hna.de":[274,361,381],"hoerzu.de":[274],"jappy.com":[274],"kamelle.de":[274],"klettern.de":[274],"landwirt.com":[274],"lesfoodies.com":[274],"lz.de":[274],"maz-online.de":[274],"mein-kummerkasten.de":[274],"naumburger-tageblatt.de":[274],"netzwelt.de":[274,366,934,935,936,937,938,939],"neuepresse.de":[274],"oeffentlicher-dienst.info":[274,710],"pietsmiet.de":[274],"prignitzer.de":[274],"radio.de":[274],"rechtslupe.de":[274],"rhein-main-presse.de":[274],"smart-wohnen.net":[274],"sn.at":[274],"sport365.fr":[274],"sportal.de":[274],"vip.de":[274],"wintotal.de":[274],"wlz-online.de":[274],"wormser-zeitung.de":[274],"truthlion.com":[275],"freedomfirstnetwork.com":[275],"sonsoflibertymedia.com":[275],"videogamesblogger.com":[275],"affordwonder.net":[276],"aniwixi.xyz":[276,866],"anymoviess.xyz":[276],"asenshu.com":[276],"askim-bg.com":[276,298],"bitsearch.to":[276],"cell47.com":[276],"cordneutral.net":[276],"downvod.com":[276],"dvdfullestrenos.com":[276],"ebookhunter.net":[276],"electro-torrent.pl":[276],"expectdynm.net":[276],"extratorrent.st":[276],"fc2db.com":[276],"freeporncomic.net":[276],"freeusexporn.com":[276],"fsileaks.com":[276,278],"gamepcfull.com":[276],"gamesmountain.com":[276],"hhkungfu.tv":[276],"huren.best":[276],"javboys.tv":[276,330,331],"javporn.best":[276],"kimochi.info":[276],"kinemania.tv":[276],"lat69.me":[276],"novelup.top":[276],"nu6i-bg-net.com":[276,318],"ohjav.com":[276],"ojearnovelas.com":[276],"onionstream.live":[276],"pendidikandasar.net":[276],"poseyoung.com":[276],"shahed-4u.day":[276],"silverblog.tv":[276,306],"songsio.com":[276],"sportbar.live":[276],"streamingclic.com":[276],"streamoupload.xyz":[276],"sxnaar.com":[276],"tempodeconhecer.blogs.sapo.pt":[276],"thepiratebay0.org":[276],"thesexcloud.com":[276],"thothub.today":[276],"tokusatsuindo.com":[276],"trannyteca.com":[276],"tuktukcinma.com":[276,320,330,331],"tvs-widget.com":[276],"valeriabelen.com":[276],"wpdeployit.com":[276],"x18hub.com":[276],"xvip.lat":[276],"xxx18.uno":[276],"xxxdominicana.com":[276],"pornoenspanish.es":[277,320],"fsx.monster":[279],"aznude.com":[280,827,828],"gaygo.tv":[281],"allbbwtube.com":[285],"embedy.me":[286],"tubev.sex":[288],"yesporn.vip":[293,294],"ak.sv":[296],"apkmody.io":[296,299],"hinatasoul.com":[296,303,755,756,757,758],"voiranime.stream":[296,299],"langitmovie.com":[297],"vidshare.tv":[297],"crackevil.com":[298,529],"filmovi.ws":[298],"momomesh.tv":[298],"serijehaha.com":[298,299],"ukmagazinesfree.com":[298],"veryfastdownload.pw":[298,530],"vidbm.com":[298],"wifi4games.com":[298],"123movies.net":[299],"freeromsdownload.com":[299],"gogoplay2.com":[299],"hilaryhahn.com":[299],"moonblinkwifi.com":[299],"motive213.com":[299],"mp3yeni.org":[299],"okamimiost.com":[299],"put-locker.com":[299],"serien.cam":[299],"thevideome.com":[299],"traveldesearch.com":[299],"vipstand.se":[299],"wupfile.com":[299],"ytmp4converter.com":[299],"doctor-groups.com":[300],"filmesonlinehd1.org":[300],"shugraithou.com":[300],"upbam.org":[302],"vadbom.com":[302],"vidbam.org":[302],"1flix.to":[303],"2024tv.ru":[303,734],"9anime.vip":[303],"arc018.to":[303],"cloudnestra.com":[303,311],"cloudy.pk":[303],"demonicscans.org":[303,311],"embedtv.net":[303,449],"foreverquote.xyz":[303],"gomovies.pk":[303],"hoca6.com":[303],"movielair.cc":[303],"nbabite.to":[303],"ogoplayer.xyz":[303],"veplay.top":[303],"ssyou.tube":[303],"crichdplays.ru":[303],"superanimes.in":[303,755,756,757,758],"oii.la":[304],"s3embtaku.pro":[304],"podjav.tv":[306],"mangakuri.online":[307,861],"manhwalist.com":[309,310],"woiden.com":[309],"wonderapk.com":[309],"airflix1.com":[311],"mgeko.cc":[311,809],"motchill29.com":[311],"vidup.to":[311],"zoechip.com":[311],"evojav.pro":[314],"sohot.cyou":[314],"gamerxyt.com":[315,320,609],"cancer-horoscopes.com":[319],"echoes.gr":[319],"krebs-horoskop.com":[319],"sagittarius-horoscopes.com":[319],"virgo-horoscopes.com":[319],"2the.space":[320],"4fingermusic.com":[320],"albania.co.il":[320],"angolopsicologia.com":[320],"anmup.com.np":[320],"aspirapolveremigliori.it":[320],"atleticalive.it":[320],"awpd24.com":[320],"ayatoon.com":[320],"azores.co.il":[320],"bcsnoticias.mx":[320],"bdokan.com":[320],"beatree.cn":[320],"bestofarea.com":[320],"bidersnotu.com":[320],"biftutech.com":[320],"bluecoreinside.com":[320],"cashkar.in":[320],"catatanonline.com":[320],"catmovie.website":[320],"chieflyoffer.com":[320],"cienagamagdalena.com":[320],"cinema-sketch.com":[320],"cloud9obits.com":[320],"cloudhostt.com":[320],"code-source.net":[320],"coderblog.in":[320],"codewebit.top":[320],"comoinstalar.me":[320],"constructionplacement.org":[320],"crunchytech.net":[320],"cta-fansite.com":[320],"cyprus.co.il":[320],"davidsonbuilders.com":[320],"dejongeturken.com":[320],"depressionhurts.us":[320],"desktopsolution.org":[320],"destinationsjourney.com":[320],"detikbangka.com":[320],"diarioeducacion.com":[320],"dobleaccion.xyz":[320],"dominican-republic.co.il":[320],"downloads.wegomovies.com":[320],"drublood.com":[320],"dvdgayonline.com":[320,549],"eczpastpapers.net":[320],"english-dubbed.com":[320],"eramuslim.com":[320],"esportsmonk.com":[320],"esportsnext.com":[320],"et-invest.de":[320],"ethiopia.co.il":[320],"evlenmekisteyenbayanlar.net":[320],"faaduindia.com":[320],"fcportables.com":[320,327,706,707],"ffcv.es":[320],"financeehelp.com":[320],"financeguidz.com":[320],"findnewjobz.com":[320],"fine-wings.com":[320],"firescans.xyz":[320],"freefiremaxofficial.com":[320],"freelancerartistry.com":[320],"gahag.net":[320],"game5s.com":[320],"gkgsca.com":[320],"highdefdiscnews.com":[320],"infokita17.com":[320],"inlovingmemoriesnews.com":[320],"inventionsdaily.com":[320],"itz-fast.com":[320],"jaktsidan.se":[320],"janamathaya.lk":[320],"jk-market.com":[320],"kakiagune.com":[320],"koreanbeauty.club":[320],"legionscans.com":[320],"linkvoom.com":[320],"loanpapa.in":[320],"luciferdonghua.in":[320,327,849],"manhwass.com":[320,332],"monaco.co.il":[320],"mytectutor.com":[320],"newbookmarkingsite.com":[320],"nin10news.com":[320],"nswdownload.com":[320],"nylonstockingsex.net":[320],"ofppt.net":[320],"openstartup.tm":[320],"otakuliah.com":[320],"ottrelease247.com":[320],"portalyaoi.com":[320],"prague-blog.co.il":[320],"praveeneditz.com":[320],"prensaesports.com":[320],"primemovies.pl":[320],"prismmarketingco.com":[320],"promisingapps.com":[320],"psychology-spot.com":[320],"ranourano.xyz":[320],"rlshort.com":[320],"romviet.com":[320],"rubyskitchenrecipes.uk":[320],"sanmiguellive.com":[320],"sawwiz.com":[320],"schadeck.eu":[320],"searchmovie.wp.xdomain.jp":[320],"shittokuadult.net":[320],"slawoslaw.pl":[320],"smartinhome.pl":[320],"softrop.com":[320],"spacestation-online.com":[320],"spiritparting.com":[320],"stock-rom.com":[320],"streamseeds24.com":[320],"suvvehicle.com":[320],"swordalada.org":[320,322],"sztucznainteligencjablog.pl":[320],"tamilanzone.com":[320],"tamilultra.team":[320],"techforu.in":[320],"technorj.com":[320],"techsbucket.com":[320],"techyhigher.com":[320],"thelastgamestandingexp.com":[320],"torrentdofilmeshd.net":[320],"windbreaker.me":[320],"worldwidestandard.net":[320],"worthitorwoke.com":[320],"yamsoti.com":[320],"yoshare.net":[320],"zippyshare.cloud":[320],"tainguyenmienphi.com":[320,721],"hoodtrendspredict.com":[322],"marcialhub.xyz":[322],"windroid777.com":[323],"z80ne.com":[323],"shortix.co":[324],"itpassportgokaku.com":[325],"legiongamesgod.com":[325],"avene-hebergement.com":[325,918],"caesarjaco.co.id":[325,918],"https-xhamster.com":[325,918],"bibliopanda.visblog.online":[327],"blog.tangwudi.com":[327],"freecourse.tech":[329],"readingpage.fun":[330,331],"shemaleraw.com":[333],"ghior.com":[333],"tomarnarede.pt":[333],"rt3dmodels.com":[333],"blisseyhusbands.com":[333],"kayoanime.com":[334],"ijr.com":[335],"inquirer.net":[335],"nofilmschool.com":[335,401],"thedraftnetwork.com":[335],"thefashionspot.com":[335,338,927],"awkward.com":[337,927],"boredpanda.com":[337,402,960],"honeygirlsworld.com":[337,927],"intouchweekly.com":[337],"lifeinleggings.com":[337,927],"nbcsports.com":[337,891,925],"phillyvoice.com":[337,402],"sandrarose.com":[337,927],"techcrunch.com":[337,338,352,353,354,923,924,925,926],"tiermaker.com":[337],"wyborkierowcow.pl":[337],"yourcountdown.to":[337],"dickclark.com":[338,361,362,363,382],"la3c.com":[338,361,362,363,382],"luminatedata.com":[338,361,362,363,382],"robbreport.com":[338,361,362,363,382,925,927],"superherohype.com":[338,396,925,927],"lostcoastoutpost.com":[339,351],"edmontonsun.com":[340,361,386,870,925],"ottawacitizen.com":[340,361,386,870,925],"9news.com":[341,925],"abc27.com":[341],"bigcountryhomepage.com":[341],"ciproud.com":[341],"kagstv.com":[341],"kbvotv.com":[341],"kget.com":[341],"kgw.com":[341,925],"kiiitv.com":[341,925],"krem.com":[341,925],"ksdk.com":[341],"kusi.com":[341],"kvue.com":[341,925],"kxnet.com":[341],"newswest9.com":[341,925],"ozarksfirst.com":[341],"thecwaustin.com":[341],"wavy.com":[341],"westernslopenow.com":[341],"wgno.com":[341],"wjtv.com":[341],"wkrg.com":[341],"wric.com":[341],"wsavcw.com":[341],"wspa.com":[341],"wtnh.com":[341],"wusa9.com":[341,925],"oneplace.com":[342],"praywithme.com":[342],"teachertube.com":[342],"worshiphousemedia.com":[342],"weather-forecast.com":[342,344],"strefaedukacji.pl":[343],"stronapodrozy.pl":[343],"motorsportstats.com":[344,371],"rideapart.com":[344,371],"ebaumsworld.com":[345],"outsports.com":[346],"queerty.com":[346,926],"beaconjournal.com":[347],"buckscountycouriertimes.com":[347],"dailycommercial.com":[347],"dailyrecord.com":[347],"detroitnews.com":[347],"ellwoodcityledger.com":[347],"goupstate.com":[347],"greenbaypressgazette.com":[347],"heraldtribune.com":[347],"hollandsentinel.com":[347],"newarkadvocate.com":[347],"northjersey.com":[347],"ocala.com":[347],"pal-item.com":[347],"poconorecord.com":[347],"pontiacdailyleader.com":[347],"providencejournal.com":[347],"redding.com":[347],"rgj.com":[347],"savannahnow.com":[347],"sooeveningnews.com":[347],"statesman.com":[347],"telegram.com":[347],"tennessean.com":[347],"theledger.com":[347],"thenorthwestern.com":[347],"thestarpress.com":[347],"timesreporter.com":[347],"cnet.com":[350,949,950,951],"vox.com":[350],"zdnet.com":[350,950,951,952],"autoblog.com":[355,356,357,358,400],"pethelpful.com":[355,356,357,358,400],"powder.com":[355,356,357,358,400],"dogdrip.net":[359,398,399,934,935,936,937,938,939,956],"mynet.com":[360,478,934,935,936,937,938,939],"tweaksforgeeks.com":[360,375],"worldhistory.org":[360,393,397,401,934,935,936,937,938,939],"ark-unity.com":[360],"marthastewart.com":[361],"myrecipes.com":[361],"realsimple.com":[361],"verywellfit.com":[361],"verywellhealth.com":[361],"fourchette-et-bikini.fr":[361,363,387],"turbo.fr":[361,363,387],"jeepgladiatorforum.com":[361,363,388],"mustang7g.com":[361,363,388],"bristolworld.com":[361,378],"glasgowworld.com":[361,378],"bz-berlin.de":[361,385],"travelbook-magazine.com":[361,385],"gardeningknowhow.com":[361,363,389],"space.com":[361,363,389,942,950,951,952,953,954],"t3.com":[361,363,389],"tippsundtricks.co":[361,378],"weerslag.nl":[361,390],"radio-australia.org":[361,391,934,935,936,937,938,939],"bikerumor.com":[361,363,382],"czterykaty.pl":[361,363,380],"bab.la":[361,371,378,934,935,936,937,938,939],"calculatorsoup.com":[361,363,371,379,380],"collinsdictionary.com":[361,371,378,934,935,936,937,938,939],"convertcase.net":[361,370,371,934,935,936,937,938,939],"dictionary.cambridge.org":[361,363,371,378,380,934,935,936,937,938,939],"kreuzwortraetsel.de":[361,371,379,934,935,936,937,938,939],"merinfo.se":[361,379],"oraridiapertura24.it":[361,371,379,934,935,936,937,938,939],"perezhilton.com":[361],"skinmc.net":[361,381],"the-crossword-solver.com":[361,371,379,934,935,936,937,938,939],"ukaudiomart.com":[361,379],"ppatour.com":[361,379],"bamahammer.com":[361,374,384],"blogredmachine.com":[361,374,384],"catcrave.com":[361,374,384],"fansided.com":[361,374,384],"flywareagle.com":[361,374,384],"gbmwolverine.com":[361,374,384],"gigemgazette.com":[361,374,384],"kingsofkauffman.com":[361,374,384],"mentalfloss.com":[361,374,384,472,934,935,936,937,938,939],"reviewingthebrew.com":[361,374,384],"stormininnorman.com":[361,374,384],"thesmokingcuban.com":[361,374,384],"valleyofthesuns.com":[361,374,384],"coolmath4kids.com":[364],"coolmath4teachers.com":[364],"ardrossanherald.com":[365],"impartialreporter.com":[365],"largsandmillportnews.com":[365],"loawa.com":[367,934,935,936,937,938,939],"honkailab.com":[368,934,935,936,937,938,939],"cboard.net":[369,375],"dodgerblue.com":[370],"topstarnews.net":[370,940],"dramabeans.com":[370,402,934,935,936,937,938,939],"1geki.jp":[371],"373news.com":[371,934,935,936,937,938,939],"areaconnect.com":[371,934,935,936,937,938,939],"autoby.jp":[371,934,935,936,937,938,939],"cafedelites.com":[371,402],"equipmenttrader.com":[371],"geogridgame.com":[371],"javatpoint.com":[371,934,935,936,937,938,939],"jocjapantravel.com":[371,401],"lacuarta.com":[371,934,935,936,937,938,939],"langenscheidt.com":[371],"lessdebt.com":[371],"luremaga.jp":[371],"mathplayzone.com":[371,934,935,936,937,938,939],"nana-press.com":[371,934,935,936,937,938,939],"nbadraft.net":[371,934,935,936,937,938,939],"newsyou.info":[371],"powerpyx.com":[371,934,935,936,937,938,939],"puzzlegarage.com":[371,934,935,936,937,938,939],"rvtrader.com":[371],"siennachat.com":[371],"slashdot.org":[371,934,935,936,937,938,939],"superhonda.com":[371],"szamoldki.hu":[371,934,935,936,937,938,939],"talkwithstranger.com":[371,934,935,936,937,938,939],"tyda.se":[371,934,935,936,937,938,939],"webdesignledger.com":[371,934,935,936,937,938,939],"wielerflits.nl":[371],"wordhippo.com":[371],"wort-suchen.de":[371,379,934,935,936,937,938,939],"aqua2ch.net":[371,934,935,936,937,938,939],"blog.esuteru.com":[371,934,935,936,937,938,939],"chaos2ch.com":[371,934,935,936,937,938,939],"crx7601.com":[371,934,935,936,937,938,939],"fgochaldeas.com":[371,934,935,936,937,938,939],"fesoku.net":[371,934,935,936,937,938,939],"grasoku.com":[371,934,935,936,937,938,939],"jisaka.com":[371,934,935,936,937,938,939],"kijyomita.com":[371,934,935,936,937,938,939],"matomeblade.com":[371,934,935,936,937,938,939],"matomelotte.com":[371,934,935,936,937,938,939],"matometemitatta.com":[371,934,935,936,937,938,939],"nandemo-uketori.com":[371,934,935,936,937,938,939],"onecall2ch.com":[371],"alfa.lt":[371],"1919a4.com":[371],"3dshoots.com":[371],"502streetscene.net":[371],"700rifle.com":[371],"718forum.com":[371],"790dukeforum.com":[371],"accordxclub.com":[371],"altimaforums.net":[371],"aquariumforum.com":[371],"ariyaforums.com":[371],"atv-forum.com":[371],"audi-forums.com":[371],"basketballforum.com":[371],"beekeepingforums.com":[371],"beesource.com":[371],"buelltalk.com":[371],"c-classforum.com":[371],"cbr250.com":[371],"chihuahua-people.com":[371],"cichlid-forum.com":[371],"clarityforum.com":[371],"clubtitan.org":[371],"clubtread.com":[371],"clubxb.com":[371],"coloradodiesel.org":[371],"coloradofisherman.com":[371],"commandertalk.com":[371],"crossbownation.com":[371],"crxcommunity.com":[371],"custommagnums.com":[371],"cx5forum.com":[371],"cyberquadforum.com":[371],"d-series.org":[371],"dbstalk.com":[371],"dodgeintrepid.net":[371],"dodgetalk.com":[371],"dsmtalk.com":[371],"ducati.ms":[371],"ducati.org":[371],"envisionforum.com":[371],"envistaforum.com":[371],"equinoxevforum.com":[371],"evoxforums.com":[371],"expatforum.com":[371],"explorertalk.com":[371],"ferrarilife.com":[371],"fjrowners.com":[371],"fordescape.org":[371],"fordforumsonline.com":[371],"fordinsidenews.com":[371],"fordstnation.com":[371],"forteforums.com":[371],"fpaceforum.com":[371],"fz09.org":[371],"gardentractortalk.com":[371],"geocaching101.com":[371],"germanshepherds.com":[371],"gm-volt.com":[371],"gmdietforums.com":[371],"go2gbo.com":[371],"gr86.org":[371],"grizzlycentral.com":[371],"gtaaquaria.com":[371],"gtrlife.com":[371],"guitars101.com":[371],"gunnerforum.com":[371],"hellcat.org":[371],"i4talk.com":[371],"ilxforums.com":[371],"impalas.net":[371],"infinitiq30.org":[371],"insightcentral.net":[371],"integratalk.com":[371],"jeepcherokeeclub.com":[371],"jukeforums.com":[371],"k-bikes.com":[371],"k20a.org":[371],"kawasakiversys.com":[371],"ktmduke390forum.com":[371],"ls1lt1.com":[371],"magnumforumz.com":[371],"manitobahuntingforum.com":[371],"marlinforum.com":[371],"marutisuzukiforum.com":[371],"mazda2revolution.com":[371],"mbeqclub.com":[371],"mondeostoc.com":[371],"motorcycleforums.net":[371],"mullenowners.com":[371],"muscularmustangs.com":[371],"mvagusta.net":[371],"myfastgti.com":[371],"mylargescale.com":[371],"mymbonline.com":[371],"mytiguan.com":[371],"mytractorforum.com":[371],"myturbodiesel.com":[371],"ncgunowners.com":[371],"ohiowaterfowlerforum.com":[371],"oklahomahunter.net":[371],"passportforums.com":[371],"pensacolafishingforum.com":[371],"pigforum.com":[371],"piranha-fury.com":[371],"pnwriders.com":[371],"porscheevforum.com":[371],"priusonline.com":[371],"prologuedrivers.com":[371],"qyiforum.com":[371],"rabbitdogs.net":[371],"rangerraptorowners.com":[371],"rhinotalk.net":[371],"rivianownersforum.com":[371],"rottweilersonline.com":[371],"rubiconownersforum.com":[371],"rugerpistolforums.com":[371],"saxontheweb.net":[371],"slingshotforums.com":[371],"slotforum.com":[371],"smartcarofamerica.com":[371],"smithandwessonforums.com":[371],"snackfora.com":[371],"solterraforum.com":[371],"speedzilla.com":[371],"stormtrakforum.com":[371],"stripers247.com":[371],"stromerforum.com":[371],"subarubrzforum.com":[371],"sv-portal.com":[371],"swedespeed.com":[371],"talkcockatiels.com":[371],"talonsxsforum.com":[371],"taurusarmed.net":[371],"techguy.org":[371],"theboxotruth.com":[371],"thevog.net":[371],"theworldofarchitecture.com":[371],"tivocommunity.com":[371],"topolinoforum.com":[371],"tradtalk.com":[371],"trailvoy.com":[371],"tucson-forum.com":[371],"volkswagenownersclub.com":[371],"vtcafe.com":[371],"vtxoa.com":[371],"vulcanforums.com":[371],"vweosclub.com":[371],"wildcatforums.net":[371],"woodworkingtalk.com":[371],"worldseafishing.com":[371],"x7forum.com":[371],"xtratime.org":[371],"yamahaforum.com":[371],"yamahastarstryker.com":[371],"yellowbullet.com":[371],"zeromotorcycleforum.com":[371],"akinator.com":[372,373,378],"meconomynews.com":[375,940],"jamaicajawapos.com":[376],"mediaindonesia.com":[376,934,935,936,937,938,939],"sinemalar.com":[378],"brawlytix.com":[383],"canli-radyo-dinle.com":[391],"radio-en-ligne.fr":[391],"radio-nederland.nl":[391],"radiomalaysia.org":[391],"radios-argentinas.org":[391],"radios-chilenas.com":[391],"auto-swiat.pl":[392,441],"skapiec.pl":[392],"ameblo.jp":[393],"cpu-monkey.com":[393],"texturecan.com":[394],"gumtree.com":[395],"17apart.com":[401],"30seconds.com":[401],"3dprinterly.com":[401],"4wdlife.com":[401],"50isnotold.com":[401],"5boysbaker.com":[401],"730sagestreet.com":[401],"easychickenrecipes.com":[401],"easythingstosew.com":[401],"eatcookbake.com":[401],"eating-made-easy.com":[401],"eatsomethingvegan.com":[401],"eatthegains.com":[401],"eatwellspendsmart.com":[401],"ecoenergygeek.com":[401],"effortlessfoodie.com":[401],"eighteen25.com":[401],"electrikjam.com":[401],"eleganceechoes.com":[401],"eliteprospects.com":[401],"emilyfabulous.com":[401],"endomondo.com":[401],"englishbulldognews.com":[401],"enjoysharepoint.com":[401],"epicdope.com":[401],"epicgardening.com":[401],"essentialketo.com":[401],"etkjokken.com":[401],"everydayfamilycooking.com":[401],"everythingbackyard.net":[401],"everythingtrivia.com":[401],"expedition33.gg":[401],"expeditionforum.com":[401],"jamieotis.com":[401],"japanese-names.info":[401],"jeepkj.com":[401],"jerkyholic.com":[401],"jessicaautumn.com":[401],"jessieathome.com":[401],"jetsxfactor.com":[401],"joannaoverly.com":[401],"jobdescriptionswiki.com":[401],"joinyourlife4u.com":[401],"joshuaweissman.com":[401],"juliasalbum.com":[401],"jungler.gg":[401],"justagirlandherblog.com":[401],"justfreshkicks.com":[401],"justinesnacks.com":[401],"kaaltv.com":[401],"karacarrero.com":[401],"kateandmeri.com":[401],"kawalingpinoy.com":[401],"keepingitsimplecrafts.com":[401],"keepingthepeas.com":[401],"keepingupchangs.com":[401],"kellyscleankitchen.com":[401],"kenarry.com":[401],"ketovale.com":[401],"keviniscooking.com":[401],"killingthyme.net":[401],"kindlyunspoken.com":[401],"kirbiecravings.com":[401],"kissmysmoke.com":[401],"kitchenconfidante.com":[401],"kitchenfunwithmy3sons.com":[401],"kitchentableclassroom.com":[401],"knownothingnomads.com":[401],"knowyourproduce.com":[401],"kowalskimountain.com":[401],"kristineinbetween.com":[401],"kzookids.com":[401],"ladypeartree.com":[401],"lakewizard.com":[401],"laptop-forums.com":[401],"largefamilytable.com":[401],"laughingspatula.com":[401],"legendsofkansas.com":[401],"lemonlimeadventures.com":[401],"lemonsandzest.com":[401],"leoduq.com":[401],"letsrv.com":[401],"letstraveltomexico.com":[401],"letthemeatgfcake.com":[401],"lifeasmama.com":[401],"lifeinruralfrance.com":[401],"lifemadeketo.com":[401],"lifemadesweeter.com":[401],"lifeonvirginiastreet.com":[401],"lilluna.com":[401],"lilvienna.com":[401],"lingalot.com":[401],"linuxize.com":[401],"listcaboodle.com":[401],"littlebinsforlittlehands.com":[401],"littlecoffeefox.com":[401],"littlehealthybites.com":[401],"littlemissmomma.com":[401],"littlespicejar.com":[401],"livelaughrowe.com":[401],"livesimply.me":[401],"livingwellmom.com":[401],"lnn.co":[401],"longbournfarm.com":[401],"lostarkfire.com":[401],"loveyourcat.com":[401],"lowcarbquick.com":[401],"lowcarbspark.com":[401],"luckybelly.com":[401],"luxeluminous.com":[401],"namesnerd.com":[401],"naomicakes.com":[401],"naturalfertilityandwellness.com":[401],"naturallieplantbased.com":[401],"nearthebeatenpath.com":[401],"nerdsandbeyond.com":[401],"nerdtechy.com":[401],"nestingwithgrace.com":[401],"nestofposies-blog.com":[401],"newengland.com":[401],"nickiswift.com":[401],"nikke.gg":[401],"nikkisplate.com":[401],"nishkitchen.com":[401],"nobunplease.com":[401],"nomadasgourmet.com":[401],"nomnompaleo.com":[401],"northsidebaseball.com":[401],"nospoonnecessary.com":[401],"nourishandtempt.com":[401],"nourishingpursuits.com":[401],"nutmegnanny.com":[401],"nytspellingbeeanswers.org":[401],"offbeatwed.com":[401],"ohmeohmyblog.com":[401],"okonomikitchen.com":[401],"oldest.org":[401],"olgainthekitchen.com":[401],"onecrazymom.com":[401],"onepiece.gg":[401],"onepotrecipes.com":[401],"online-field-guide.com":[401],"onmykidsplate.com":[401],"onthegas.org":[401],"opereviews.com":[401],"orchidbliss.com":[401],"organizationjunkie.com":[401],"ourbestbites.com":[401],"ourcraftycocktails.com":[401],"ourcrowsnest.com":[401],"ournourishingtable.com":[401],"oursaltykitchen.com":[401],"ourzestylife.com":[401],"outsons.com":[401],"quaries.com":[401],"quickpreprecipes.com":[401],"quotecatalog.com":[401],"rachaelsgoodeats.com":[401],"radiologyinplainenglish.com":[401],"rallyjournal.com":[401],"ramforum.com":[401],"raptive.com":[401],"ratrelief.com":[401],"ratrodsrule.com":[401],"realcountrysizes.com":[401],"realestateinfoguide.com":[401],"realfoodwholelife.com":[401],"reallittlemeals.com":[401],"recipemagik.com":[401],"recipessimple.com":[401],"religiousforums.com":[401],"reluctantentertainer.com":[401],"rerev.com":[401],"retireby40.org":[401],"rib.net":[401],"richtexturescrochet.com":[401],"riftbound.gg":[401],"riftmana.com":[401],"risasfamilykitchen.com":[401],"runlifteatrepeat.com":[401],"runnerclick.com":[401],"russellstreetreport.com":[401],"rvblogger.com":[401],"rvforum.net":[401],"rvtravel.com":[401],"undefiningmotherhood.com":[401],"unicode-explorer.com":[401],"unpeeledjournal.com":[401],"unscramblerer.com":[401],"urbanfarmandkitchen.com":[401],"urbantastebud.com":[401],"veganfoundry.com":[401],"veggieinspired.com":[401],"veggl.com":[401],"vikalinka.com":[401],"vinodelvida.com":[401],"vloggerpro.com":[401],"voyagemichigan.com":[401],"wakeupandkale.com":[401],"walderwellness.com":[401],"walkingonsunshinerecipes.com":[401],"wanderingchickpea.com":[401],"waternitylab.com":[401],"wearychef.com":[401],"whiskeywatch.com":[401],"whiskingmama.com":[401],"whiteandwoodgrain.com":[401],"whitehouseblackshutters.com":[401],"wholeandheavenlyoven.com":[401],"wholefully.com":[401],"wholesomelymorgan.com":[401],"wildernesstoday.com":[401],"wildlifenomads.com":[401],"winnersandwhiners.com":[401],"wisforwebsite.com":[401],"wmdesignhouse.com":[401],"womangettingmarried.com":[401],"womenlivingwell.org":[401],"wordbrain.info":[401],"wordimpostor.com":[401],"wordtrip.net":[401],"worksheetgenius.com":[401],"worldbirds.com":[401],"worldhistoryedu.com":[401],"worldofcardgames.com":[401],"worldofgardenplants.com":[401],"worthingcourtblog.com":[401],"youngandtheinvested.com":[401],"younghouselove.com":[401],"yourcupofcake.com":[401],"yourfirstvisit.net":[401],"yourguidesabroad.com":[401],"yourtherapysource.com":[401],"zodiacfire.com":[401],"zonecoverage.com":[401],"abcdeelearning.com":[402],"abroadwithash.com":[402],"acooknamedmatt.com":[402],"acouplecooks.com":[402],"acozykitchen.com":[402],"adayinourshoes.com":[402],"adayinthekitchen.com":[402],"addisonswonderland.com":[402],"adebtfreestressfreelife.com":[402],"afewshortcuts.com":[402],"againstallgrain.com":[402],"aglassofbovino.com":[402],"ahaparenting.com":[402],"ahoramismo.com":[402],"airfried.com":[402],"aldireviewer.com":[402],"alexandracooks.com":[402],"alexroblesmd.com":[402],"alicedias.com":[402],"alittleandalot.com":[402],"alittleinsanity.com":[402],"allourway.com":[402],"allsoundlab.net":[402],"allthenourishingthings.com":[402],"allthingswithpurpose.com":[402],"almarsguides.com":[402],"alpineella.com":[402],"ambotv.com":[402],"amiraspantry.com":[402],"andrewzimmern.com":[402],"anikasdiylife.com":[402],"anoregoncottage.com":[402],"aquariumsphere.com":[402],"arayofsunlight.com":[402],"arboristsite.com":[402],"arlnow.com":[402],"arrmaforum.com":[402],"artprojectsforkids.org":[402],"artycraftykids.com":[402],"arzyelbuilds.com":[402],"ashbaber.com":[402],"asimplepantry.com":[402],"askannamoseley.com":[402],"atlasandboots.com":[402],"aviatorinsider.com":[402],"avocadoskillet.com":[402],"awarenessdays.com":[402],"ayunaconlaura.com":[402],"ayurvedawithrebecca.com":[402],"azmind.com":[402],"backdoorsurvival.com":[402],"backpacksandbubbly.com":[402],"bakedcollective.com":[402],"bakemesomesugar.com":[402],"baking4happiness.com":[402],"bakingamoment.com":[402],"balancingmotherhood.com":[402],"baldandhappy.com":[402],"batesfamilyblog.com":[402],"beingpatient.com":[402],"bellyfull.net":[402],"bestplants.com":[402],"bethbryan.com":[402],"beyondfrosting.com":[402],"bibliolifestyle.com":[402],"biggerbolderbaking.com":[402],"bigheartlittlestar.com":[402],"bigoven.com":[402],"biketestreviews.com":[402],"birdwatchingdaily.com":[402],"blackgirlnerds.com":[402],"blackweightlosssuccess.com":[402],"bogglewizard.net":[402],"bojongourmet.com":[402],"boogieforum.com":[402],"bookishgoblin.com":[402],"botanicalinterests.com":[402],"boxentriq.com":[402],"brasshero.com":[402],"breadboozebacon.com":[402],"breadsandsweets.com":[402],"briana-thomas.com":[402],"brianakdesigns.com":[402],"brighteyedbaker.com":[402],"brightrockmedia.com":[402],"brightsprouts.com":[402],"bromabakery.com":[402],"budgettravel.com":[402],"buildgreennh.com":[402],"busytoddler.com":[402],"butterandbaggage.com":[402],"butterflyidentification.com":[402],"by-pink.com":[402],"bykelseysmith.com":[402],"cakesbymk.com":[402],"calculateme.com":[402],"campaddict.com":[402],"camperreport.com":[402],"campgrilleat.com":[402],"caralynmirand.com":[402],"cardsayings.net":[402],"careeralley.com":[402],"carolinescooking.com":[402],"carriecarvalho.com":[402],"casadecrews.com":[402],"catchmyparty.com":[402],"cats.com":[402],"catster.com":[402],"cattletoday.com":[402],"cavsdaily.com":[402],"celebitchy.com":[402],"chefdenise.com":[402],"chelseasmessyapron.com":[402],"chelsweets.com":[402],"chevronlemon.com":[402],"chinasichuanfood.com":[402],"chocolatesandchai.com":[402],"cindyhattersleydesign.com":[402],"classicrockhistory.com":[402],"cleaneatingwithkids.com":[402],"cloudykitchen.com":[402],"clovermeadowsbeef.com":[402],"cmbarndominium.com":[402],"cocinarodriguez.com":[402],"cockroachsavvy.com":[402],"coffeeandcarpool.com":[402],"coleycooks.com":[402],"collegefootballnetwork.com":[402],"collegelifemadeeasy.com":[402],"coloringpageshq.com":[402],"colorpsychology.org":[402],"columbusnavigator.com":[402],"comestayawhile.com":[402],"comfortablefood.com":[402],"concertarchives.org":[402],"confessionsofaserialdiyer.com":[402],"confidencemeetsparenting.com":[402],"coniferousforest.com":[402],"connections.run":[402],"connoisseurusveg.com":[402],"contexturesblog.com":[402],"cookedandloved.com":[402],"cookedbyjulie.com":[402],"cookerofdeliciousness.com":[402],"cookilicious.com":[402],"cookingcarnival.com":[402],"cookingforpeanuts.com":[402],"cookingmadehealthy.com":[402],"cookingmaniac.com":[402],"cookingontheweekends.com":[402],"cookingwithcarlee.com":[402],"cookingwithkarli.com":[402],"cookingwithmammac.com":[402],"cookitwithtim.com":[402],"cooktoria.com":[402],"coolcrafts.com":[402],"cottageandvine.net":[402],"cottageatthecrossroads.com":[402],"countryguess.com":[402],"countrythangdaily.com":[402],"cozypeachkitchen.com":[402],"craftingjeannie.com":[402],"cravingtasty.com":[402],"crazyforcrust.com":[402],"crazylittleprojects.com":[402],"crazytogether.com":[402],"cre8tioncrochet.com":[402],"crinkledcookbook.com":[402],"crosswordbuzz.com":[402],"crosswordjam.net":[402],"cruisegalore.com":[402],"cruiseradio.net":[402],"cupfulofkale.com":[402],"curlsbot.com":[402],"curlygirlkitchen.com":[402],"cushyspa.com":[402],"customcalendarmaker.com":[402],"cwfeats.com":[402],"damneasyrecipes.com":[402],"danielsplate.com":[402],"danishealthyeats.com":[402],"dashboardwarninglights.com":[402],"dearwendy.com":[402],"deepfriedhoney.com":[402],"deesweets.com":[402],"deliciouslysprinkled.com":[402],"deliciousmeetshealthy.com":[402],"deliciousonadime.com":[402],"desotocountynews.com":[402],"dessertsonadime.com":[402],"detoxinista.com":[402],"devotedgrandma.com":[402],"diamondcentric.net":[402],"discoveringmontana.com":[402],"disneyfoodblog.com":[402],"divaliciousrecipes.com":[402],"diydecormom.com":[402],"diyinspired.com":[402],"dollarstorecrafts.com":[402],"dollforums.com":[402],"dollopofdough.com":[402],"dontsweattherecipe.com":[402],"dotafire.com":[402],"drmonicabravo.com":[402],"droidgamers.com":[402],"ducatihyper.com":[402],"ducttapeanddenim.com":[402],"dunkorthree.com":[402],"duoplanet.com":[402],"dwellbymichelle.com":[402],"gamedayeats.com":[402],"gamespew.com":[402],"gardenpondforum.com":[402],"garlicsaltandlime.com":[402],"garminrumors.com":[402],"gatherednutrition.com":[402],"geeksofcolor.co":[402],"generationacresfarm.com":[402],"genevieveogleman.ca":[402],"gentletummy.com":[402],"gettystewart.com":[402],"ginabnutrition.com":[402],"gingerhomemaking.com":[402],"girlversusdough.com":[402],"gladly.io":[402],"globle.fun":[402],"goldengracekitchen.com":[402],"gonnawantseconds.com":[402],"greatwithoutgluten.com":[402],"greenlitebites.com":[402],"groupdiy.com":[402],"growtomato.com":[402],"guide2free.com":[402],"guineapig101.com":[402],"guitarchalk.com":[402],"iambaker.net":[402],"iamhomesteader.com":[402],"icanteachmychild.com":[402],"idontknowwhatiknow.com":[402],"iheartvegetables.com":[402],"infinitcloset.com":[402],"insidethemagic.net":[402],"insteading.com":[402],"instrupix.com":[402],"irelandbeforeyoudie.com":[402],"isavea2z.com":[402],"izzycooking.com":[402],"machow2.com":[402],"madebybarb.com":[402],"madhuseverydayindian.com":[402],"maesmenu.com":[402],"mailboxlocate.com":[402],"majasrecipes.com":[402],"makeit-loveit.com":[402],"mamaknowsglutenfree.com":[402],"mamaofminis.com":[402],"mangiawithmichele.com":[402],"mapleandthyme.com":[402],"mariashriversundaypaper.com":[402],"maricruzavalos.com":[402],"marketingaccesspass.com":[402],"marlameridith.com":[402],"maryse.net":[402],"masalaherb.com":[402],"matchthememory.com":[402],"math-forums.com":[402],"mathcracker.com":[402],"mavsnation.com":[402],"mayihavethatrecipe.com":[402],"mbreviews.com":[402],"mccooltravel.com":[402],"meaningfulmama.com":[402],"meanwhileinireland.com":[402],"meateatingmilitaryman.com":[402],"meaww.com":[402],"mediaite.com":[402,885],"medievalists.net":[402],"meetmeindepartures.com":[402],"meladorascreations.com":[402],"melaniecooks.com":[402],"mellysews.com":[402],"mentalfoodchain.com":[402],"metal-building-homes.com":[402],"mickeyvisit.com":[402],"micocinadominicana.com":[402],"milabubeautyreview.com":[402],"miniaturehorsetalk.com":[402],"missallieskitchen.com":[402],"mochimommy.com":[402],"modernfarmer.com":[402],"modernmrsdarcy.com":[402],"momcrieff.com":[402],"momfessionals.com":[402],"mommyshomecooking.com":[402],"momof6.com":[402],"momsdinner.net":[402],"momsdish.com":[402],"momswhothink.com":[402],"momswithcrockpots.com":[402],"monsterhunterhq.com":[402],"montanaowners.com":[402],"morethanmeatandpotatoes.com":[402],"motorandwheels.com":[402],"motorcyclelegalfoundation.com":[402],"mudrunguide.com":[402],"muminthemadhouse.com":[402],"muscleevo.net":[402],"musicalmum.com":[402],"musicaltheatreresources.com":[402],"myairfryerkitchen.com":[402],"myballard.com":[402],"myblahblahblahg.com":[402],"mychemicalfreehouse.net":[402],"mydominicankitchen.com":[402],"myfearlesskitchen.com":[402],"myfrugaladventures.com":[402],"mygoodfoodworld.com":[402],"mygrandrv.com":[402],"mykidslickthebowl.com":[402],"myplaniq.com":[402],"packinsider.com":[402],"panaceaspantryblog.com":[402],"paperscissorscraft.com":[402],"parentingpod.com":[402],"parentingstronger.com":[402],"parentingteensandtweens.com":[402],"passtheplants.com":[402],"pawsnpups.com":[402],"peanutbutterrunner.com":[402],"pepperporch.com":[402],"personalityclub.com":[402],"personalitymax.com":[402],"physicsforum.com":[402],"pickanytwo.net":[402],"pickledplum.com":[402],"picturethemagic.com":[402],"pincutsewstudio.com":[402],"pipandebby.com":[402],"pizzamaking.com":[402],"planetnatural.com":[402],"plantbasedonabudget.com":[402],"pmppracticeexam.org":[402],"poemofquotes.com":[402],"pokejungle.net":[402],"pokemontcgzone.com":[402],"pokesymbols.com":[402],"postergrind.com":[402],"powellfamilycooking.com":[402],"prayerist.com":[402],"pressurecookrecipes.com":[402],"probaseballhistory.com":[402],"prodigygamers.com":[402],"progametalk.com":[402],"progardentips.com":[402],"projectgolfau.com":[402],"properlyrooted.com":[402],"ptoanswers.com":[402],"pumpkinnspice.com":[402],"puppyleaks.com":[402],"sarahsfitfood.com":[402],"savedbylovecreations.com":[402],"savingslifestyle.com":[402],"savingtoinvest.com":[402],"savvybudgetboss.com":[402],"savvymamalifestyle.com":[402],"scarlatifamilykitchen.com":[402],"scentselective.com":[402],"scubadiverlife.com":[402],"seasonedandsalted.com":[402],"selfproclaimedfoodie.com":[402],"settingforfour.com":[402],"sewingiscool.com":[402],"sewmuchado.com":[402],"sewrella.com":[402],"shadowverse.gg":[402],"sharepointdiary.com":[402],"shoforum.com":[402],"shoppingwithdave.com":[402],"shoutoutcolorado.com":[402],"shoutoutmiami.com":[402],"shuangyskitchensink.com":[402],"silkroadrecipes.com":[402],"simpleasthatblog.com":[402],"simpleediy.com":[402],"simplegreensmoothies.com":[402],"simplycanning.com":[402],"simplyhookedbyjanet.com":[402],"simplymaggie.com":[402],"simplyrebekah.com":[402],"simplystacie.net":[402],"simplytaralynn.com":[402],"simshomekitchen.com":[402],"sixhungryfeet.com":[402],"slenderkitchen.com":[402],"slippertalk.com":[402],"slowcookedeats.com":[402],"smartschoolhouse.com":[402],"socalhiker.net":[402],"somethingnutritiousblog.com":[402],"somewhatsimpleliving.com":[402],"somewhereworthwhile.com":[402],"sonatahomedesign.com":[402],"soulcysters.net":[402],"soulsisterstravel.com":[402],"sourdoughtalk.com":[402],"southcarolinavoyager.com":[402],"southerndiscourse.com":[402],"spellmana.com":[402],"spiceupthecurry.com":[402],"sportsmobileforum.com":[402],"sportsmomsurvivalguide.com":[402],"spottedhorsedesignco.com":[402],"squirrelsatthefeeder.com":[402],"stacylynharris.com":[402],"star-facts.com":[402],"stardewguide.com":[402],"startdesigngroup.com":[402],"starterstory.com":[402],"startup101.com":[402],"statz.gg":[402],"stayfitmom.com":[402],"stepbystepbusiness.com":[402],"stephsunshine.com":[402],"stereogum.com":[402,842,843],"stetted.com":[402],"stocktrades.ca":[402],"storylandamis.blog":[402],"strandsgame.me":[402],"strengthandsunshine.com":[402],"strongsounds.com":[402],"studio73designsnb.com":[402],"studyfinds.com":[402],"sugarandsparrow.com":[402],"sugarapron.com":[402],"sugarfreelondoner.com":[402],"suitsexpert.com":[402],"superage.com":[402],"supercars.net":[402],"superherojacked.com":[402],"sureketo.com":[402],"surfacetip.com":[402],"svgandme.com":[402],"swaddlesnbottles.com":[402],"sweetandsavorymeals.com":[402],"sweetlycakes.com":[402],"sweetphi.com":[402],"sweetsimplevegan.com":[402],"sweetteaandthyme.com":[402],"switzerlanding.com":[402],"swtorista.com":[402],"symbolsage.com":[402],"symbolsandsynchronicity.com":[402],"tamatalk.com":[402],"tanningsalonsnearme.com":[402],"tastefullygrace.com":[402],"tasty-yummies.com":[402],"tastyrecollections.com":[402],"tattooglee.com":[402],"teachpreschool.org":[402],"techwithtech.com":[402],"temptalia.com":[402],"tenrowsaday.com":[402],"terilynadams.com":[402],"tftibbq.com":[402],"theartofsimple.net":[402],"thebakermama.com":[402],"thebarbell.com":[402],"thebudgetsavvybride.com":[402],"thecakeblog.com":[402],"thecarmomofficial.com":[402],"theclevermeal.com":[402],"thecraftingnook.com":[402],"thecrafttrain.com":[402],"thecravetraveler.com":[402],"thecrazycraftlady.com":[402],"thedarlingapron.com":[402],"thediaryofarealhousewife.com":[402],"theeverylastdetail.com":[402],"thefamilyfoodkitchen.com":[402],"thefinancebuff.com":[402],"thefirstmess.com":[402],"thefitchen.com":[402],"thefloridatravelgirl.com":[402],"thefoodieaffair.com":[402],"thefreshcooky.com":[402],"thefullhelping.com":[402],"theglamkitchen.com":[402],"theglampad.com":[402],"theglowingfridge.com":[402],"thegrapepursuit.com":[402],"thegreenpinky.com":[402],"thehealthfulideas.com":[402],"thehealthyconsultant.com":[402],"thehomeedit.com":[402],"thehomeschoolscientist.com":[402],"thehungrybites.com":[402],"thehyundaiforums.com":[402],"theincrediblebulks.com":[402],"thelemonbowl.com":[402],"theliterarylifestyle.com":[402],"thelittlepine.com":[402],"themarblekitchen.com":[402],"themontessoritwinmama.com":[402],"themountainviewcottage.net":[402],"thenewbaguette.com":[402],"thenightowlchef.com":[402],"thenoise.com":[402],"thepeugeotforums.com":[402],"theprettybee.com":[402],"thepuppymag.com":[402],"therebelwalk.com":[402],"thereciperebel.com":[402],"thermomixdivarecipes.com":[402],"theroastedroot.net":[402],"theroyalobserver.com":[402],"thesaltedsweets.com":[402],"theseamanmom.com":[402],"thespiritualindian.com":[402],"thetimelinegeek.com":[402],"thetinylife.com":[402],"theturkeytraveler.com":[402],"thevivalavita.com":[402],"thevolvoforums.com":[402],"thewanderfulme.com":[402],"thewoodenskillet.com":[402],"theworldbucketlist.com":[402],"thirtyhandmadedays.com":[402],"thisbagogirl.com":[402],"thisjess.com":[402],"thisoldbaker.com":[402],"thissillygirlskitchen.com":[402],"threebirdnest.org":[402],"thriftydecorchick.com":[402],"thriftydiydiva.com":[402],"thriftynorthwestmom.com":[402],"tiaclara.com":[402],"ticoandtina.com":[402],"ticotimes.net":[402],"tighttorque.com":[402],"tikvica.com":[402],"titlecaseconverter.com":[402],"tjrwrestling.net":[402],"togetherasfamily.com":[402],"tolstoytherapy.com":[402],"tomtomforums.com":[402],"toolsofmen.com":[402],"topdogtips.com":[402],"toptierlist.net":[402],"traegerforum.com":[402],"travelfashiongirl.com":[402],"travelmelodies.com":[402],"traveltrailerpro.com":[402],"trawlerforum.com":[402],"trekbible.com":[402],"triedandtruerecipe.com":[402],"triumphtalk.com":[402],"truckmodcentral.com":[402],"tsipracticetest.com":[402],"turningforprofit.com":[402],"tvfoodmaps.com":[402],"twobrothersblankets.com":[402],"tycorenetwork.com":[402],"factsinstitute.com":[403],"fakeginger.com":[403],"familyaroundthetable.com":[403],"familystylefood.com":[403],"familytreemagazine.com":[403],"farmingbase.com":[403],"fatgirlhedonist.com":[403],"favoritepaintcolorsblog.com":[403],"feastandwest.com":[403],"feastforafraction.com":[403],"feastgood.com":[403],"feastingathome.com":[403],"ffxnow.com":[403],"fiberglassrv.com":[403],"fictionhorizon.com":[403],"fictionlit.com":[403],"filosofashion.com":[403],"financesuperhero.com":[403],"financialpanther.com":[403],"findtherun.com":[403],"firststepeurope.com":[403],"fishlab.com":[403],"fitibility.com":[403],"fitnessista.com":[403],"fitrays.com":[403],"flippedupsidedown.com":[403],"fluentin3months.com":[403],"fnafinsider.com":[403],"foodiesterminal.com":[403],"foodiewithfamily.com":[403],"foodologygeek.com":[403],"foodsguy.com":[403],"foodtasticmom.com":[403],"foodwineandlove.com":[403],"foolproofliving.com":[403],"fordraptor2.com":[403],"forestriverforums.com":[403],"forthefamily.org":[403],"forthefrills.com":[403],"fptrack.com":[403],"freezermeals101.com":[403],"frenchbulldogowner.com":[403],"frommybowl.com":[403],"frugalmomeh.com":[403],"funthingsinhouston.com":[403],"hacksaholic.com":[403],"halfbakedharvest.com":[403],"hannahmageerd.com":[403],"happilyeverafteretc.com":[403],"happyorganizedlife.com":[403],"happytoddlerplaytime.com":[403],"happyveggiekitchen.com":[403],"hauteandhealthyliving.com":[403],"healingtomato.com":[403],"healthiersteps.com":[403],"healthyhelperkaila.com":[403],"healthylittlevittles.com":[403],"healyeatsreal.com":[403],"heandsheeatclean.com":[403],"heatherchristo.com":[403],"heightcomparison.com":[403],"hellocreativefamily.com":[403],"helpfixthat.com":[403],"hepper.com":[403],"heretocook.com":[403],"hertoolbelt.com":[403],"hesipracticetest.com":[403],"heyitsfree.net":[403],"heymichigan.com":[403],"hezzi-dsbooksandcooks.com":[403],"hiphomeschoolmoms.com":[403],"hisetpracticetest.org":[403],"historic-uk.com":[403],"hockeystats.com":[403],"holistichealthherbalist.com":[403],"hollywoodhomestead.com":[403],"homeairadvisor.com":[403],"homecookingcollective.com":[403],"homefortheharvest.com":[403],"homemadeheather.com":[403],"homemadelovely.com":[403],"homemindset.com":[403],"homenization.com":[403],"homesoftherich.net":[403],"homesteadandchill.com":[403],"homesteadhow-to.com":[403],"homesthetics.net":[403],"honeybearlane.com":[403],"hotcouponworld.com":[403],"housedpet.com":[403],"housefur.com":[403],"houseofnasheats.com":[403],"houserepairtalk.com":[403],"howthingscompare.com":[403],"howtorefinishfurniture.com":[403],"htowndaily.com":[403],"huddlegame.com":[403],"h-donghua.com":[404],"ripexbooster.xyz":[404],"games.kansas.com":[405,406],"games.kansascity.com":[405,406],"games.sltrib.com":[405,406],"games.thenewstribune.com":[405,406],"playermeow.com":[411,412],"vidapi.xyz":[414],"cn-av.com":[426],"cosplay18.pics":[426],"xcamcovid.com":[426],"101kks.com":[427],"erothots1.com":[427],"familypornhd.com":[427],"tube18.sexy":[428],"explorecams.com":[429,617],"ofiii.com":[430,432],"expres.cz":[433,434],"bnnvara.nl":[435],"13tv.co.il":[436,437,883,884],"map.naver.com":[438],"pcmap.place.naver.com":[439,440],"solewe.com":[442],"polsatsport.pl":[443],"scrolller.com":[448],"pkproject.net":[451],"elamigosweb.com":[453],"dizipal1542.com":[454],"dizipal1545.com":[454],"dizipal1557.com":[454],"dizipal1569.com":[454],"dizipal1570.com":[454],"dizipal1582.com":[454],"dizipal1594.com":[454],"dizipal1597.com":[454],"trgoals1526.xyz":[455],"trgoals1529.xyz":[455],"trgoals1530.xyz":[455],"trgoals1542.xyz":[455],"inattv1277.xyz":[455],"inattv1286.xyz":[455],"inattv1289.xyz":[455],"inattv1290.xyz":[455],"inattv1298.xyz":[455],"inattv1301.xyz":[455],"inattv1309.xyz":[455],"inattv1310.xyz":[455],"inattv1313.xyz":[455],"inattv1325.xyz":[455],"inattv1337.xyz":[455],"inattv1349.xyz":[455],"inattv1350.xyz":[455],"fontyukle.net":[456],"watch.rkplayer.xyz":[457],"kochamjp.pl":[458],"pentruea.com":[459],"why-tech.it":[460],"compsmag.com":[462],"wg-gesucht.de":[463],"globes.co.il":[465,466],"jardiner-malin.fr":[467],"brawlhalla.fr":[468],"trancehost.com":[470],"qashbits.com":[471],"uprafa.com":[473],"turkrock.com":[474],"nudeselfiespics.com":[475],"lucidcam.com":[477],"nguyenvanbao.com":[477],"youranshare.com":[479],"hyundaitucson.info":[480,481],"krankheiten-simulieren.de":[483],"mindmotion93y8.shop":[484],"hdporn92.com":[486],"fzmovies.info":[488],"maskinbladet.dk":[489],"batterypoweronline.com":[491],"fat-bike.com":[491],"mr9soft.com":[494],"imag-r.com":[498],"filtercams.com":[499],"radioitaliacanada.com":[504],"radioitalianmusic.com":[504],"radioamericalatina.com":[504],"pornvideoq.com":[505],"trytutorial.com":[506],"ifreemagazines.com":[506],"whatisareverseauction.com":[507],"romaniataramea.com":[508],"tvn.pl":[512],"freebnbcoin.com":[513],"sextvx.com":[514],"platform.adex.network":[515],"app.plex.tv":[516],"watch.plex.tv":[517],"javhub.net":[519,544,545],"charbelnemnom.com":[520],"iqiyi.com":[521,522,524,666],"m.iqiyi.com":[523,526],"www.iqiyi.com":[525,526],"berklee.edu":[528],"allwpworld.com":[531,532],"wgod.co":[533],"arabincest.com":[533],"007stockchat.com":[534],"kduk.com":[538],"kmnt.com":[538],"kpnw.com":[538],"ktee.com":[538],"hdmp4mania2.com":[539],"sexseeimage.com":[540],"blogpascher.com":[542],"schoolcheats.net":[546,547,548],"chicksonright.com":[550],"wouterplanet.com":[552],"weszlo.com":[553],"chicagobearshq.com":[554],"chicagosportshq.com":[554],"bitsmagic.fun":[555],"sanet.st":[556],"freebie-ac.jp":[558],"thisvid.com":[563],"looptorrent.org":[564],"foodsdictionary.co.il":[565],"andhrafriends.com":[568,723,724],"nikkeifutures.org":[570],"ingles.com":[571,572],"italpress.com":[573],"photopea.com":[574,575,576],"code2care.org":[577],"nevcoins.club":[578],"risenegg.com":[579],"zygote.cafe":[579],"agrarwetter.net":[580],"zertalious.xyz":[581],"wowroms.com":[582],"file.org":[583],"javct.net":[584],"vidsrc.click":[585],"idevicecentral.com":[587],"guessthemovie.name":[588],"tiscali.it":[590],"play.hbomax.com":[591,592,593,594,981,982],"earnhub.net":[595,671],"tronxminer.com":[595],"citi.com":[596],"hentaibatch.com":[597],"hentaihaven.vip":[598],"picyield.com":[600],"theporndude.com":[602],"bestfonts.pro":[603],"xcum.com":[604],"claimsatoshi.xyz":[605],"harshfaucet.com":[605],"n.fcd.su":[610],"rasoi.me":[611],"ustrendynews.com":[611],"myanimelist.net":[612,976],"hwzone.co.il":[613],"ustreasuryyieldcurve.com":[614],"xxxtik.com":[615],"sideplusleaks.com":[618],"parenting.pl":[619],"komorkomania.pl":[619],"dobreprogramy.pl":[619,620,621],"genialne.pl":[619],"hacoos.com":[623],"bunkr.la":[624],"techhelpbd.com":[626],"fapdrop.com":[627,628,629],"russland.jetzt":[630],"lgwebos.com":[631],"resizer.myct.jp":[632],"betweenjpandkr.blog":[633],"true-gaming.net":[634],"ccthesims.com":[635],"chromeready.com":[635],"dtbps3games.com":[635],"needrom.com":[636,637],"eromanga-show.com":[638],"hentaipaw.com":[638],"svethardware.cz":[641],"srvy.ninja":[642,643],"chat.tchatche.com":[644,645,646,647,648],"tchatche.com":[649],"play.virginmediatelevision.ie":[650,705],"classicalradio.com":[655],"di.fm":[655],"vxetable.cn":[658],"nutraingredients.com":[659],"letsdopuzzles.com":[660],"ozulscansen.com":[661],"memedroid.com":[664],"fastssh.com":[668],"trainerscity.com":[669],"resortcams.com":[679],"sagewater.com":[680],"redlion.net":[680],"androidecuatoriano.xyz":[681],"turbobeet.net":[682],"turbobits.cc":[682],"thebullspen.com":[683],"everand.com":[684,685],"colnect.com":[686,774,775,776,777],"crackle.com":[689],"xhadult3.com":[690,691,692,693,694,695,696,697,698],"xhreal2.com":[690,691,692,693,694,695,696,697,698],"xhspot.com":[690,691,692,693,694,695,696,697,698],"emurom.net":[708,709],"dexterclearance.com":[711],"im9.eu":[712],"dagensnytt.com":[714],"claimbits.net":[715],"gfx-station.com":[716],"dankmemer.lol":[717],"recherche-ebook.fr":[718],"overtake.gg":[722],"gunauc.net":[725],"nextdoor.com":[726,727,728],"pimpandhost.com":[729],"nextgov.com":[730],"route-fifty.com":[730],"remixsearch.net":[731],"dizikral1.pro":[732],"cosmonova-broadcast.tv":[733],"molbiotools.com":[735],"hdfilmcehennemi2.cx":[736],"ezaudiobookforsoul.com":[737],"cineplus123.org":[740],"paraveronline.org":[740],"manoramaonline.com":[741],"callofwar.com":[745],"ilgazzettino.it":[746],"ilmessaggero.it":[746],"3bmeteo.com":[747,748,877],"textreverse.com":[749],"tempmail.ninja":[750],"truetrophies.com":[753],"fastcompany.com":[753],"openlua.cloud":[753,845,846,847,848],"genelify.com":[759],"www.amazon.de":[763,764,765,766],"futbolsayfasi.net":[767],"loader.fo":[768,769],"purplex.app":[771],"blog-dnz.com":[772],"royale-games.com":[773],"freevipservers.net":[778],"naylo.top":[779],"godlike.com":[780],"concealednation.org":[781],"1001tracklists.com":[782],"bestsportslive.org":[783],"mmastream.me":[784],"xmalay1.net":[787],"live4all.net":[788],"safeframe.googlesyndication.com":[789],"pokemon-project.com":[790],"daftsex.org":[791],"v1kkm.com":[792,905],"xo7c.com":[792,905],"rlxoff.com":[793],"beamng.wesupply.cx":[794],"zoominar.online":[795],"tsz.com.np":[796],"pendujatt.com.se":[797],"ditjesendatjes.nl":[798],"criticker.com":[799],"toono.in":[802],"toonhub4u.me":[803],"flixhub.co":[804],"kkinstagram.com":[806],"myplexi.fr":[807],"edumail.su":[808],"loudountimes.com":[810],"snopes.com":[811],"mtvuutiset.fi":[812],"zkillboard.com":[813],"snapinsta.to":[815],"adhs-zentrum.de":[818,819,820,979],"anime-jl.net":[822],"proboards.com":[823,967],"pdfdrive.to":[824,825],"wericmartin.com":[826],"loverugbyleague.com":[829,837],"microsip.org":[831],"getwallpapers.com":[832],"sulasokvids.net":[833],"mathongo.com":[834],"neoxsoftworks.eu":[835],"allindiabullion.com":[836],"cricket365.com":[837],"tennis365.com":[837],"huaren.live":[838,839],"kingjav.biz":[840,841],"cdn.4animo.xyz":[844],"opatil.com":[850],"phototrans.pl":[855],"peachify.top":[856],"printables.com":[859],"uhdwalls.com":[860],"cyklobazar.cz":[862],"bergwelten.com":[863],"javplayer.com":[864],"virtuavixen.com":[868,869],"splinternews.com":[871],"watcho.com":[872],"cadenadial.com":[873],"scandichotels.com":[874],"virginmediatelevision.ie":[875,876],"socket.pearsoned.com":[878],"bristan.com":[879,880],"forum.dji.com":[881,882],"flygbussarna.se":[886],"id.condenast.com":[892],"dragonnest.com":[893],"brother-usa.com":[894,895],"tekniikanmaailma.fi":[896,897],"trustnet.com":[898],"openchat-review.me":[907,908],"pdftoshokan.com":[909,910,911,912,913,914,915],"pentest.blog":[919,920],"lundracing.com":[921],"szaszmotorshop.hu":[922],"hopwtr.com":[923,924],"mazdausa.com":[923,924],"rivals.com":[923,924],"fox61.com":[925],"www.reddit.com":[929,930],"liberation.fr":[931],"comicleaks.com":[932],"bitdomain.biz":[932],"tip.etip-staging.etip.io":[932],"furucombo.app":[933],"aniroleplay.com":[934,935,936,937,938,939],"bien.hu":[934,935,936,937,938,939],"tbsradio.jp":[934,935,936,937,938,939],"tacobell.com":[941],"pcpartpicker.com":[942,950,951],"fuck55.net":[943],"vid123.net":[943],"bananamovies.org":[944],"pornwish.org":[944],"dk.pcpartpicker.com":[947],"letterboxd.com":[948],"streetinsider.com":[950],"thekitchn.com":[951],"spreaker.com":[955],"lmtonline.com":[957],"thehour.com":[957],"community.fortinet.com":[958],"kimbino.bg":[961],"kimbino.ro":[961],"buildtheearth.net":[962],"mykitsch.com":[963,964],"nl.pepper.com":[966],"rambler.ru":[968],"advocate-news.com":[969],"bocopreps.com":[969],"buffzone.com":[969],"burlington-record.com":[969],"canoncitydailyrecord.com":[969],"dailyfreeman.com":[969],"fortmorgantimes.com":[969],"orlandosentinel.com":[969],"themorningsun.com":[969],"vpnmentor.com":[971],"forum.blu-ray.com":[972],"farmersjournal.ie":[973,974,975],"edikted.com":[977]},"not":{}});
