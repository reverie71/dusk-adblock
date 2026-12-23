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
})({"fixes":[["cookie","BCP","AD=0&AL=0&SM=0"],["cookie","trackingPermissionConsentsValue","%7B%22cookies_analytics%22%3Afalse%2C%22cookies_personalization%22%3Afalse%2C%22cookies_advertisement%22%3Afalse%7D"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","SK.Website.ConsentManager","W1siYmFzZSIsdHJ1ZV0sWyJnb29nbGVhbmFseXRpY3MiLGZhbHNlXSxbIm1ldGFwaXhlbCIsZmFsc2VdXQ=="],["cookie","cr_consent","2|tracking=false+analytics=false+marketing=false","","","reload","1"],["click",["button[onclick=\"IMOK()\"]"],"","500"],["click",["button[class=\"w_eEg0 w_OoNT w_w8Y1\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"]],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["cookie","cookie_consent","necessary%3A1%2Cstatistics%3A0%2Cmarketing%3A0"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["click",[".sp_choice_type_12[title=\"Manage Cookies\"]"]],["click",[".sp_choice_type_REJECT_ALL"],"","500"],["cookie","FTConsent","marketingBypost%3Aoff%2CmarketingByemail%3Aoff%2CmarketingByphonecall%3Aoff%2CmarketingByfax%3Aoff%2CmarketingBysms%3Aoff%2CenhancementBypost%3Aoff%2CenhancementByemail%3Aoff%2CenhancementByphonecall%3Aoff%2CenhancementByfax%3Aoff%2CenhancementBysms%3Aoff%2CbehaviouraladsOnsite%3Aoff%2CdemographicadsOnsite%3Aoff%2CrecommendedcontentOnsite%3Aon%2CprogrammaticadsOnsite%3Aoff%2CcookiesUseraccept%3Aoff%2CcookiesOnsite%3Aoff%2CmembergetmemberByemail%3Aoff%2CpermutiveadsOnsite%3Aoff%2CpersonalisedmarketingOnsite%3Aoff","","","domain","ft.com"],["click",["button[title=\"Accept Cookies\"]"],"","1000"],["cookie","cookie_preferences","{%22marketing%22:false%2C%22analytics%22:false}"],["cookie","gsbbanner","closed"],["local","cookie_consent","{\"consent\":true,\"necessary\":true,\"preference\":false,\"statistics\":false,\"marketing\":false}"],["cookie","consentCookie","{\"arena-functional\":true,\"sentry\":false,\"cloudflare\":true,\"google-tag-manager\":false,\"google-analytics\":false,\"facebook-ads\":false,\"google-ads\":false,\"bing-ads\":false,\"arena-advertising\":false}","","","domain","arena.pl"],["cookie","gdprConsent","%7B%22adv%22%3Afalse%2C%22func%22%3Afalse%2C%22tech%22%3Afalse%7D","","","domain","deal.by"],["cookie","cookie_preference","functional","","","domain","zwenkwielen.net"],["cookie","sncc","P%3D49%3AV%3D60.0.0%26C%3DC01%26D%3Dtrue","","","domain","springernature.com"],["cookie","ng-cc-accepted","accepted","","","domain","iskon.hr"],["cookie","ng-cc-analytics","0","","","domain","iskon.hr"],["cookie","ng-cc-marketing","0","","","domain","iskon.hr"],["click",["button[data-test=\"pwa-consent-layer-save-settings\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","ac","{\"essential\":true,\"functional\":false}"],["click",["button.cassie-reject-all"],"","1000"],["cookie","cookie_preferences_set_v1","%7B%22state%22%3A%7B%22preferences%22%3A%7B%22necessary%22%3Atrue%2C%22functional%22%3Afalse%2C%22performance%22%3Afalse%2C%22targeting%22%3Afalse%2C%22userHasMadeChoice%22%3Atrue%7D%2C%22functionalEnabled%22%3Afalse%2C%22performanceEnabled%22%3Afalse%2C%22targetingEnabled%22%3Afalse%7D%2C%22version%22%3A0%7D","","","domain",".kick.com"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.de"],["cookie","_gdprConsents","essentials:true|analytics:false|preferences:false|marketing:false","1year"],["click",["#gdpr-banner-cmp-button"],"","1000"],["click",["button[aria-label=\"Datenschutzbestimmungen und Einstellungen ablehnen\"]"],"","1200"],["click",["#reject-cookies"],"","500"],["click",["button#CookieBoxSaveButton"],"","1000"],["cookie","tracking-consent","%7B%22version%22%3A1%2C%22consent%22%3A%7B%22essential%22%3Atrue%2C%22tracking%22%3Afalse%2C%22marketing%22%3Afalse%7D%2C%22timestamp%22%3A$now$%7D","","","reload","1","dontOverwrite","1"],["click",["xpath://div[@id=\"__PWS_ROOT__\"]/following-sibling::div[@style=\"z-index: 1000;\"]//div[@name=\"trap-focus\"]/div[@role=\"dialog\"]//button[.//div[text()=\"Reject all\"]]"]],["click",["button.AvacyOverlay__CloseWithoutConsent"]],["click",["button#tarteaucitronAllDenied2"],"","1600"],["local","cookieConsent","{\"value\":{\"analytical\":false,\"functional\":false,\"lastConsentTime\":\"$currentISODate$\"},\"createdTime\":\"$currentISODate$\",\"updateTime\":\"$currentISODate$\",\"version\":1}"],["local","trackingConsent","not-granted"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0009%3A0%2CC0002%3A0%2CC0003%3A1%2CC0004%3A1","1year"],["cookie","__cmpcpc","__1_2__"],["cookie","__cmpcvc","__c24599_s94_c24102_s40_s1052_s65_c24103_s23_c9953_c24290_c24098_s26_s2612_s135_s1104_s1409_s905_s24_c24202_c22143_c21373_s77_s30_U__"],["cookie","__cmpconsentx40263","BPuKNGaPuKNGaAfEHBFIABAAAAA_mABAfyA"],["cookie","consent-levels","1-1_2-1_3-0_4-0","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["cookie","solt_cookie_preferences","functional%2Cperformance","1year"],["cookie","euconsent-v2","CPywmUAPywmUAAHABBENDYCsAP_AAH_AAAAAJrNf_X__b2_r-_7_f_t0eY1P9_7__-0zjhfdF-8N3f_X_L8X52M5vF36tqoKuR4ku3bBIUdlHPHcTVmw6okVryPsbk2cr7NKJ7PkmlMbM2dYGH9_n9_z-ZKY7___f__z_v-v___9____7-3f3__5__--__e_V_-9zfn9_____9vP___9v-_9_3________3_r9_7_D_-f_87_XW-8E1ACTDQuIAuwJGQm2jCKBACMKwkKoFABRAJC0QGELq4KdlcBPrARACBFAAcEAIYAUZAAgAAAgCQiACQI4EAgEAgEAAIAFQgEABGwACgAsBAIABQHQsU4oAlAsIMiMiIUwIQpEgoJ7KhBKD9QVwhDLLACg0f8VCAgUAMVgRCQsXocASAlwkkC3VG-AAhACgFFKFYgk9MAA4JGy1B4IAA.f_gAD_gAAAAA"],["cookie","didomi_token","eyJ1c2VyX2lkIjoiMThhZDY1NzMtZGY4YS02YzJhLWJkZmUtOGI5ZjkwMDU5MmQwIiwiY3JlYXRlZCI6IjIwMjMtMDktMjdUMTE6MTI6MzcuNzk3WiIsInVwZGF0ZWQiOiIyMDIzLTA5LTI3VDExOjEyOjM3Ljc5N1oiLCJ2ZW5kb3JzIjp7ImVuYWJsZWQiOlsiZ29vZ2xlIiwiYzpkbXB3ZWJlZGktblRCSEFrNDQiLCJjOmFtYXpvbnRhbS1lWTRpTjROViIsImM6YmF0Y2gtYkp0R3R0eEwiLCJjOndhcm5lcmJyby1BUEpXeUFHUCIsImM6ZmFjZWJvb2std0RpR25KV1YiLCJjOnNuYXBjaGF0LWhXMnJNSmZZIiwiYzp0aWt0b2stV2J5cEEzWmQiLCJjOnR3aXR0ZXIteGJERXhKUGsiLCJjOmdvb2dsZWFuYS1YTXFhZ2F3YSJdfSwicHVycG9zZXMiOnsiZW5hYmxlZCI6WyJkZXZpY2VfY2hhcmFjdGVyaXN0aWNzIiwiZ2VvbG9jYXRpb25fZGF0YSJdfSwidmVuZG9yc19saSI6eyJlbmFibGVkIjpbImdvb2dsZSJdfSwidmVyc2lvbiI6Mn0="],["click",[".privacy-cp-wall #privacy-cp-wall-accept"]],["click",["label[class=\"input-choice__label\"][for=\"CookiePurposes_1_\"]","label[class=\"input-choice__label\"][for=\"CookiePurposes_2_\"]","button.js-save[type=\"submit\"]"]],["cookie","cookiepreferences","necessary#true|marketing#false"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["click",["#cl-consent button[data-role=\"b_decline\"]"]],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"5\":false,\"6\":true}"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","MBCC","%7B%22version%22%3A1%2C%22functional%22%3Atrue%2C%22analytics%22%3Afalse%7D"],["cookie","cookiesSettings","%7B%22necessary%22%3Atrue%2C%22preferential%22%3Atrue%7D","","","reload","1"],["cookie","userConsent","%7B%22essential%22%3Atrue%2C%22analytical%22%3Afalse%2C%22preferential%22%3Atrue%7D"],["cookie","wmm-visitor_token","4cb8860d-4194-4ab5-be04-10f9a26afaa8"],["click",[".didomi-continue-without-agreeing"],"","1000"],["local","cookieNotification","{\"value\":\"1\"}"],["cookie","wpsaurus_cookie_banner_plugin","functional"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["click",["button[title=\"Accepter\"]"]],["click",[".btns-container > button[title=\"Tilpass cookies\"]"],"","1000"],["click",["2000",".pm-main > .type-box:nth-of-type(1) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(2) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(3) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(4) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100","button.sp_choice_type_SAVE_AND_EXIT"]],["cookieAndReload","DDCookiePolicyDialog","hide","",""],["cookie","DDCookiePolicy-consent-functional","false","",""],["cookie","DDCookiePolicy-consent-tracking","false","",""],["cookie","DDCookiePolicy-consent-statistics","false","",""],["click",["span.as-oil__close-banner"]],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["local","lms_cookies","nk9jfSLYwDn7O5xP0UhgFw=="],["cookie","cookie-consent-settings","{\"necessary\":true,\"statistics\":false,\"marketing\":false,\"personalization\":true}"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","cookie-consent","{\"required\":true,\"optional\":false,\"analytics\":false}"],["cookie","OptanonConsent","groups=C1%3A1%2CC2%3A0%2CC3%3A0%2CC4%3A0%2CC5%3A0%2CC8%3A0%2CC9%3A0&hosts=H184%3A1%2CH108%3A1%2CH109%3A1%2CH36%3A1%2CH58%3A1%2CH159%3A1%2CH37%3A1%2CH112%3A1%2CH331%3A1%2CH39%3A1%2CH348%3A1%2CH67%3A1%2CH115%3A1%2CH306%3A1%2CH63%3A1%2CH117%3A1%2CH118%3A1%2CH119%3A1%2CH120%3A1%2CH121%3A1%2CH122%3A1%2CH66%3A1%2CH304%3A0%2CH338%3A0%2CH40%3A0%2CH43%3A0%2CH183%3A0%2CH60%3A0%2CH274%3A0%2CH97%3A0%2CH142%3A0%2CH48%3A0%2CH49%3A0%2CH149%3A0%2CH83%3A0%2CH38%3A0%2CH176%3A0%2CH150%3A0%2CH330%3A0%2CH85%3A0%2CH151%3A0%2CH324%3A0%2CH402%3A0%2CH272%3A0%2CH14%3A0%2CH275%3A0%2CH23%3A0%2CH41%3A0%2CH101%3A0%2CH153%3A0%2CH6%3A0%2CH283%3A0%2CH42%3A0%2CH32%3A0%2CH145%3A0%2CH15%3A0%2CH322%3A0%2CH148%3A0%2CH333%3A0%2CH104%3A0%2CH55%3A0%2CH143%3A0%2CH17%3A0%2CH18%3A0%2CH57%3A0%2CH359%3A0%2CH129%3A0","1year","","reload","1"],["click",["button.cookie-consent__accept-button"],"","2000"],["local","ccm_consent","{\"/\":{\"gen\":2,\"ucid\":\"1\",\"consent\":true,\"embeddings\":[\"1e76acf\",\"8ed8d9a\",\"b429e86\",\"f22e6ed\",\"0b25af3\",\"6079a42\"],\"created\":\"$currentDate$\",\"updated\":\"$currentDate$\",\"clickedButton\":\"acceptAll\",\"iframeConsentDomains\":[],\"tcf\":{\"p\":[],\"lip\":[],\"sf\":[],\"v\":[],\"liv\":[],\"gad\":[]},\"lang\":\"de_DE\"}}"],["cookie","euconsent-v2","CP_K6QAP_K6QAAHABBENA1EsAP_gAEPgAAAAKKtV_H__bW1r8X73aft0eY1P9_j77sQxBhfJE-4FzLvW_JwXx2ExNA36tqIKmRIEu3bBIQNlHJDUTVCgaogVryDMakWcoTNKJ6BkiFMRO2dYCF5vmwtj-QKY5vr993dx2D-t_dv83dzyz4VHn3a5_2e0WJCdA58tDfv9bROb-9IPd_58v4v0_F_rE2_eT1l_tevp7D9-ct87_XW-9_fff79Ll9-goqAWYaFRAHWBISEGgYRQIAVBWEBFAgAAABIGiAgBMGBTsDAJdYSIAQAoABggBAACjIAEAAAEACEQAQAFAgAAgECgABAAgEAgAIGAAEAFgIBAACA6BCmBBAoFgAkZkRCmBCFAkEBLZUIJAECCuEIRZ4AEAiJgoAAAAACsAAQFgsDiSQEqEggS4g2gAAIAEAghAqEEnJgACBI2WoPBE2jK0gDQ04SAAAAA.f_wACHwAAAAA"],["cookie","consentUUID","6c38740a-9fcf-4ac4-8841-f3cee0293e84_34_38"],["cookie","consentUUID","3c87ef3b-9471-4ad7-a677-1514eac62d74_34"],["cookie","consentUUID","24d18127-b8f9-4629-8d59-c8f2e5221820_34_38"],["cookie","consentUUID","1_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["set","_iub.cs.options.callback.onConsentRejected","noopFunc"],["set","_iub.cs.options.callback.onConsentFirstRejected","noopFunc"],["click",["button.iubenda-cs-close-btn"]],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["click",["#pmConsentWall .pmConsentWall-button:not([href])"],"","1000","reloadAfterClick:200"],["click",["button#cookie-onetrust-show-info"],"","900"],["click",[".save-preference-btn-handler"],"","1100"],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["cookie","pr-cookie-consent","[]"],["local","speedtestUI.Consent","{\"analytics\":false,\"bugReports\":false,\"timestamp\":\"$currentISODate$\"}"],["click",["button[title=\"AKZEPTIEREN UND WEITER\"]"],"","1000"],["click",["#cookie-preferences[style=\"display: block;\"] > .cookie-manage-buttons > a.save-cookie-settings"],"","3000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["div.decline"],"","1000"],["click",["button[data-action=\"cookie-consent#onToggleShowManager\"]"],"","900"],["click",["button[data-action=\"cookie-consent#onSaveSetting\"]"],"","1200"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["a.cmptxt_btn_no"],"","1000"],["click",["button[data-test=\"pwa-consent-layer-save-settings\"]"],"","1000]"],["click",["[target=\"_self\"][type=\"button\"][class=\"_3kalix4\"]"],"","1000"],["click",["button[type=\"button\"][class=\"_button_15feu_3\"]"],"","1000"],["click",["[target=\"_self\"][type=\"button\"][class=\"_10qqh8uq\"]"],"","1000"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","wbdLTP","68e3a742"],["click",["button.refuseAll"],"","1000"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[title=\"ACCEPT\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["replaceText","script","function lazyLoadThumb","(()=>{const click=()=>{if(typeof window.cmpmngr===\"object\"&&typeof window.cmpmngr.setConsentViaBtn===\"function\"){window.cmpmngr.setConsentViaBtn(1)}};const handler={construct:(target,thisArg,argList)=>{click();setTimeout((()=>{click()}),1e3);return Reflect.construct(target,thisArg,argList)}};window.Event=new Proxy(window.Event,handler)})();function lazyLoadThumb","sedCount","1"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["local","analytics-consent","false"],["local","analytics-consent-timestamp","$currentISODate$"],["cookie","omCookieConsent","group-1.1,group-2.0,group-3.0,dismiss"],["click",["button.textbutton--contained___YZbU6"],"","1000"],["click",["button[title=\"Agree\"]"],"","1500"],["cookie","cookiepolicy","1-1861875183477"],["click",["button[title=\"Alle ablehnen\"]"],"","1800"],["click",["a[fs-consent-element=\"deny\"]"],"","1000"],["cookie","daveConsentChoices","{\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"functionality_storage\":\"granted\",\"security_storage\":\"granted\"}"],["cookie","consent_cookie","functional%2Cnecessary","1year","","reload","1"],["click",["button[data-e2e=\"pure-accept-ads\"]"],"","1000"],["cookie","pons-pure","consent-given","","","domain",".pons.com"],["cookie","CookieConsentResult","$currentDate$"],["cookie","CMSCookieLevel","0","",""],["cookie","CookieConsentPerformance","0","",""],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["a[href=\"javascript:Didomi.setUserDisagreeToAll()\"]"],"","1000"],["click",["button.cookie-notice__button--dismiss"],"","1000"],["cookie","BRENGER_CM","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\"}"],["cookie","iwbCP","{\"Fb\":false,\"In\":false,\"Ga\":false,\"AcceptAll\":false,\"Uid\":\"1\"}"],["cookie","esch-cookie-consent","{\"necessary\":true,\"statistics\":false,\"marketing\":false}","","reload","1"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","cookie_consent","{\"cookies-necessary\":true,\"cookies-preferences\":true,\"cookies-analytical\":false,\"cookies-marketing\":false,\"cookies-other\":false}"],["click",["button.js-alert-cookie-reject"],"","1000"],["click",[".modal-actions-decline-btn"],"","2000"],["click",["a#CybotCookiebotDialogBodyButtonAcceptAll"],"","1000"],["click",["button#btn-reject-all"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","rsdperms","%7B%22ringside%22%3Afalse%2C%22googleads%22%3Afalse%2C%22facebook%22%3Afalse%2C%22read%22%3Atrue%7D"],["click",["a.cookie-consent--reject-button"],"","1000"],["cookie","cookie_preferences","{\"allow_all\":0,\"google_analytics\":0,\"accepted\":1}","","","reload","1"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["click",["button#truste-consent-required"],"","1000"],["click",["button[data-testid=\"button-core-component-Avslå\"]"],"","1000"],["cookie","cookie-agreed","2","",""],["cookie","cookie-agreed-version","1.0.0"],["click",["button.ot-bnr-save-handler"],"","1000"],["cookie","cookie_preferences","{\"allow\":[]}"],["click",["button.cookiesgdpr__rejectbtn"],"","1000"],["cookie","maandag-cookie-consent","{\"functional\":true,\"analytics\":false,\"advertising\":false,\"personalisation\":false,\"maccepted\":1}","","","reload","1"],["cookie","ndConsentedCookies","[%22Functional%22]"],["cookie","cookiesDisclaimerVegvisits","VegvisitsDisclaimer"],["cookie","allowNonNecessaryCookies","false","",""],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["click",["button#cb-RejectAll"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",[".dmc-accept-all"],"","1000"],["cookie","CookieConsent","mandatory"],["cookie","cookie_consent","agree_none","","","reload","1"],["cookie","cookie_preferences","[{\"type\":\"essential\",\"status\":\"on\"},{\"type\":\"statistics\",\"status\":\"off\"},{\"type\":\"performance\",\"status\":\"off\"},{\"type\":\"marketing\",\"status\":\"off\"}]","","","reload","1"],["click",["button.si-cookie-notice__button--reject"],"","1000"],["click",["button.ch2-deny-all-btn"],"","1500"],["local","cookie-consent","{\"hasConsent\":true,\"preferences\":{\"necessary\":true,\"analytics\":false,\"marketing\":false},\"timestamp\":\"$currentISODate$\"}"],["click",["span###cookies-deny-button"],"","1000"],["click",["span.cookies_rechazo"],"","1000"],["click",["button.ui-button-secondary.ui-button-secondary-wide"],"","500"],["click",["button.ui-button-primary-wide.ui-button-text-only"],"","750"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button#show-settings-button"],"","500"],["click",["button#save-settings-button"],"","750"],["click",["button#gdpr-btn-refuse-all"],"","1000"],["cookie","isUseCookie","vietnamairlines_usingCookie"],["cookie","cookie-consent","{\"functional\":false,\"marketing\":false}"],["cookie","cookie-policy-acceptance","{\"system\":true,\"default\":false,\"publicity\":false,\"analyse\":false}"],["cookie","cookie-cart-summary-v4","{\"q\":0}"],["cookie","allowCookies","{\"_ga\":false,\"_gat\":false,\"_gid\":false,\"_ga_MNGQPQ0S9L\":false,\"uvc\":false,\"__cfduid\":false}"],["click",["button#c-s-bn"],"","1000"],["click",["button#ManageCookiesButton"],"","500"],["click",["button#SaveCookiePreferencesButton"],"","750"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button.cc-deny"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a#obcookies_box_close"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["local","procookie-dismissed","$now$"],["local","procookie-services","[\"cookie_notice\"]"],["cookie","privacySettings","%7B%22cookieTypes%22%3A%7B%22performance%22%3Afalse%2C%22komfort%22%3Afalse%2C%22marketing%22%3Afalse%7D%2C%22showBanner%22%3Afalse%7D"],["click",["button#c-s-bn"],"","800"],["click",["button#s-sv-bn"],"","1000"],["cookie","gibgas","ga1%3D0"],["click",["button.js-cookies-panel-reject-all"],"","1000"],["cookie","cookie-agreed-version","2.0"],["cookie","cookie-agreed-categories","[\"necessary\",\"functional\"]"],["click",["button#btnAcceptPDPA"],"","1000"],["cookie","CMSCookieLevel","1000","",""],["cookie","CookieConsentResult","$now$"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["span[aria-label=\"dismiss cookie message\"]"],"","1000"],["click",["button.CookieBar__Button-decline"],"","600"],["click",["button.btn.btn-success"],"","750"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["click",["button.ios-modal-cookie"],"","1000"],["cookie","cookie-agreed-categories","[\"mandatory\"]"],["click",["a#CookieBoxSaveButton"],"","1000"],["click",["span[data-content=\"WEIGEREN\"]"],"","1000"],["cookie","cookieControlPrefs","[\"essential\",\"medien\"]"],["click",["div#cookiescript_reject"],"","1000"],["cookie","COOKIE_CONSENT","NECESSARY|NECESSARY.DSGVO_CONSENT|TECHNICAL|TECHNICAL.PHP_SESSION|TECHNICAL.SHOP_WARENKORB|TECHNICAL.SHOP_PAYMENT|TECHNICAL.NEWSLETTER"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["click",["button[title=\"Deny all cookies\"]"],"","1000"],["click",["button.p-button.p-privacy-settings__accept-selected-button"],"","2500"],["click",["button.ot-btn-deny"],"","1000"],["click",["button#declineButton"],"","1000"],["click",["button.cookies-overlay-dialog__save-btn"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["click",["span.macaronbtn.refuse"],"","1000"],["click",["button#ccc-notify-accept"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","consent-policy","{\"ess\":1,\"func\":0,\"anl\":0,\"adv\":0,\"dt3\":0}"],["cookie","gox_cookie_consent","websiteTranslator"],["cookie","complianceCookie","{\"necessary\":true,\"statistics\":false,\"marketing\":false}"],["cookie","vzs_consent_necessary","granted"],["click",["button#consent_wall_optout"],"","1000"],["cookie","apcAcceptedTrackingCookie3","10000001"],["click",[".layout-modal[style] .cookiemanagement .middle-center .intro .text-center .cookie-refuse"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["click",["button#myModalCookieConsentBtnContinueWithoutAccepting"],"","1000"],["cookie","GoogleAnalyticsUserConsentCookie","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","SitecoreUserConsentCookie","NoTracking"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["button.button-tertiary"],"","600"],["click",["button[class=\"focus:text-gray-500\"]"],"","1000"],["click",["button#show-settings-button"],"","650"],["click",["button#save-settings-button"],"","800"],["cookie","CookieConsent","{\"timestamp\":1,\"marketing\":false,\"personalization\":false,\"statistics\":false}"],["click",["li#sdgdpr_modal_buttons-decline"],"","1000"],["click",["button#cookieAccepted"],"","1000"],["local","consentMode","{\"functionality_storage\":\"granted\",\"security_storage\":\"granted\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"granted\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","user_allowed_save_cookie_v2","%7B%224%22%3A1%7D","1year"],["cookie","user_allowed_save_cookie","%7B%224%22%3A1%7D","1year"],["local","cookies.consent","{\"chosen\":true,\"internal\":true,\"external\":false}"],["cookie","zowie_agree_cookie_eu","basic"],["cookie","privacySettings","{\"cookieTypes\":{\"performance\":false,\"komfort\":false,\"marketing\":false},\"showBanner\":false}"],["cookie","_deCookiesConsent","[%22needed%22]"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#gr-btn-agree"],"","1000"],["click",["a#setCookieLinkIn"],"","400"],["cookie","userconsent","v2|"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","tarteaucitron","!affilae=false!googleadwordsconversion=false!googleadwordsremarketing=false!plausible=false!googletagmanager=false!recaptcha=true"],["click",["a.weigeren.active"],"","1000"],["click",["button[aria-label=\"Nur notwendige\"]"],"","1000"],["click",["button[aria-label=\"Solo necessario\"]"],"","1000"],["cookie","cookie-agreed-categories","[%22required_cookies%22]"],["click",["button.tiko-btn-primary.tiko-btn-is-small"],"","1000"],["cookie","cookieConsent","1","",""],["cookie","cookieConsentGroups","{\"adConsentGranted\":false,\"adPersonalizationConsentGranted\":false,\"adUserDataConsentGranted\":false,\"analyticsConsentGranted\":false,\"functionalityConsentGranted\":true,\"personalizationConsentGranted\":false,\"securityConsentGranted\":true}"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["a.avg-btn-allow"],"","1000"],["cookie","Cetin Cookies Consent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","cookieChoices","{\"search\":\"disable\",\"weight\":\"disable\",\"geoloc\":\"enable\"}"],["click",["button#acceptCookiesTerms"],"","1000"],["click",[".in.modal .modal-dialog .modal-content .modal-footer #cc-mainpanel-btnsmain button[onclick=\"document._cookie_consentrjctll.submit()\"]"],"","1000"],["cookie","cookieConsent","{\"submitBasicData\":true,\"submitUsageStats\":false,\"submitAudienceData\":false}","","","reload","1"],["click",["button[data-testid=\"privacy-banner-decline-all-btn-desktop\"]"],"","1000"],["click",[".show.gdpr-modal .gdpr-modal-dialog .js-gdpr-modal-1 .modal-body .row .justify-content-center .js-gdpr-accept-all"],"","1000"],["cookie","GTM-PRIVACY","{\"adConsentGranted\":false,\"analyticsConsentGranted\":false,\"functionalityConsentGranted\":false,\"personalizationConsentGranted\":false,\"securityConsentGranted\":false,\"mediaConsentGranted\":false,\"expiry\":1859450273208}"],["click",["button.cookie-notification-secondary-btn"],"","1000"],["click",["div[class=\"hylo-button\"][role=\"button\"]"],"","1000"],["click",["a#emCookieBtnAccept"],"","1000"],["cookie","cc_pref","{\"approved\":[]}"],["click",["button.btn-secondary"],"","1800"],["local","cookie_policy","{\"data\":\"agreed\"}"],["click",["button[data-test=\"terms-accept-button\"]"],"","1000"],["click",["button[title=\"Ausgewählten Cookies zustimmen\"]"],"","1000"],["cookie","cookieConsentPrefs","{\"cg_essential\":1,\"cg_analytical\":0,\"cg_marketing\":0,\"expire\":182,\"secure\":1}"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["local","cookieOptions","{\"essential\":true,\"analytics\":false,\"socialMedia\":true}"],["local","cookieConsentGiven","1"],["click",["button[mode=\"primary\"]"]],["cookie","cookie-consent-v2","{\"necessary\":true,\"analytical\":false,\"marketing\":false,\"functional\":true}","1year"],["click",["#cookie-consent-button"],"","1500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","sparda.privacySettings","[\"necessary\",\"\",\"\",\"\"]"],["click",["[id^=\"pg-\"][id*=\"shadow\"] >>> button#pg-accept-btn"]],["cookie","cookie_consent_preferences","{\"essential\":true,\"analytics\":false,\"marketing\":false}"],["cookie","user_consent","audience%3Doff%2Ctechnical%3Doff"],["click",["#cookiescript_accept"]],["cookie","userCookieConsent-15","{\"1\":true,\"2\":false,\"3\":false}"],["cookie","gds-consent-hash","0d7555b001c8bc3a6837585c5cebc0f6","1year"],["cookie","gds-consent","{\"consents\":{\"necessary\":true,\"preferences\":true,\"statistics\":false,\"marketing\":false}}","1year"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["button.button.accept"],"","2000"],["cookie","spmaiscultura-prefs","%7B%22functional%22%3Atrue%2C%22analytics%22%3Afalse%7D"],["cookie","starter-cookie-data","hasAckowledged"],["click",["a[data-cmp-purpose][aria-label=\"Svrha: Društvene mreže\"]","200","a[data-cmp-purpose][aria-label=\"Svrha: Ostalo\"]","200","a.cmpboxbtnsave"]],["click",["#usercentrics-cmp-ui >>> button.uc-deny-button"]],["click",["#BorlabsCookieBox input#checkbox-external-media","100","#BorlabsCookieBox a#CookieBoxSaveButton"]],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A1%2CC0003%3A0%2CC0004%3A0%2CC0005%3A0","","","domain","gamescom.global"],["click",["div[aria-label=\"Article content\"] > div button:has(+ div > a[href=\"/privacy-choices\"])"]],["click",[";xpath:/html/body/section[@aria-label=\"Cookie choices\"]/div[@class=\"consent-banner\"]/div[@class=\"consent-banner-actions\"]/div/button[contains(text(),\"Accept all\")]"]],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopListener","","keyCode"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","contextmenu"],["stopListener","/keydown|keyup/","keyCode"],["stopScript","console.clear"],["stopListener","keydown","disabledEvent"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopScript","nocontextmenu"],["stopScript","document.onselectstart"],["set","document.oncontextmenu",""],["set","document.onselectstart",""],["set","document.onkeydown",""],["set","document.onmousedown",""],["set","document.onclick",""],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopOnWrite","document.onselectstart"],["stopScript","document.oncopy"],["stopOnRead","alert"],["stopListener","/contextmenu|copy|selectstart/"],["stopScript","jQuery","contextmenu"],["removeAttribute","oncontextmenu","body"],["stopOnWrite","disableSelection"],["stopOnWrite","nocontext"],["set","nocontext","noopFunc"],["set","disableSelection","noopFunc"],["stopOnWrite","killCopy"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onkeydown"],["stopScript","jQuery","document"],["stopScript","document.oncontextmenu","document.onselectstart"],["set","console.clear","undefined"],["stopListener","copy","preventDefault"],["stopListener","/contextmenu|keydown/"],["removeText","script","preventDefault"],["stopListener","/contextmenu|copy/"],["stopOnRead","devtoolsDetector"],["cookie","intro_popup_last_hidden_at","$currentDate$"],["removeText","script","debugger"],["stopTimeout","popupScreen"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","document.oncontextmenu"],["removeText","script","contextmenu"],["stopOnStack","navigator.userAgent","phimv"],["removeText","script","devtoolsDetector"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["answerFetch","googlesyndication"],["set","jh_disabled_options_data","null"],["session","status_of_app_redirect_half_modal_on_coordinate_list","{\"displayed\":true}"],["removeText","script","/contextmenu|oncopy/"],["removeAttribute","onselectstart","","stay"],["stopListener","/^(contextmenu|copy)$/"],["stopOnRead","getSelection"],["set","devtoolsDetector","{}"],["removeCookies","_ngViCo-SupporterPromo"],["removeAttribute","oncontextmenu|onselectstart",".lyricBody[oncontextmenu]","complete"],["removeAttribute","oncontextmenu|onselectstart","body[oncontextmenu]","complete"],["removeAttribute","oncopy|onSelectStart|oncontextmenu|style","[oncopy],[oncontextmenu]"],["set","document.onselectstart","null"],["stopTimeout","adsbygoogle"],["stopTimeout","AdBlocker"],["stopListener","load","adblock"],["local","vs_notice_last_shown_8","$now$"],["stopTimeout","ThriveGlobal"],["stopOnRead","addLink"],["stopOnRead","onbeforeunload"],["click",[".chakra-portal .chakra-modal__content-container > section.chakra-modal__content > .chakra-modal__header:has(> .chakra-stack > a[href^=\"https://www.deezer.com/payment/go.php?origin=paywall_pressure\"]) + button.chakra-modal__close-btn"]],["stopScript","document.getElementById",".ab_detected"],["stopScript","document.getElementById","block"],["stopTimeout","#advert-tracker","500"],["stopTimeout","()","3000"],["stopOnWrite","clickIE"],["stopScript","document.getElementById","undefined"],["stopOnWrite","document.oncopy"],["stopTimeout","adsBlocked"],["set","adsbygoogle","null"],["local","contextual-sign-in-modal-cool-off-hidden","$now$"],["stopTimeout","warning"],["stopScript","jQuery","ai_adb"],["stopScript","document.addEventListener"],["stopScript","document.oncontextmenu","key"],["stopScript","window.addEventListener","ctrlKey"],["stopOnWrite","initimg"],["removeAttribute","oncontextmenu|onCopy"],["stopOnRead","adBlockDetected"],["answerXhr","googlesyndication"],["stopListener","contextmenu","a"],["stopTimeout","test.remove"],["stopScript","$","offsetHeight"],["stopScript","jQuery","ai_check"],["stopTimeout","bait"],["stopListener","dragstart|keydown/"],["removeAttribute","oncontextmenu|onselectstart"],["stopTimeout","checkFeed","1000"],["set","adBlockDetected","false"],["stopTimeout","samOverlay"],["stopScript","document.addEventListener","contribute"],["removeAttribute","ondragstart|oncontextmenu"],["stopOnRead","clickNS"],["removeAttribute","onContextMenu","body"],["noBlockerFound"],["set","abp","false"],["stopScript","$",".height"],["set","document.oncontextmenu","noopFunc"],["stopListener","mouseout"],["set","ansFrontendGlobals.settings.signupWallType","undefined"],["stopOnWrite","journeyCompilerGateway"],["stopOnWrite","admrlWpJsonP"],["stopOnRead","_0x1a4c"],["removeAttribute","oncontextmenu|oncopy|onselectstart"],["stopInterval","offsetHeight"],["stopScript","document.getElementById","cookie"],["stopScript","document.oncontextmenu","nocontextmenu"],["answerXhr","gif"],["stopOnRead","contentprotector"],["stopScript","eval","replace"],["stopTimeout","devtoolIsOpening","100"],["stopTimeout","abp"],["removeAttribute","onContextmenu|onMouseDown|onSelectStart"],["set","stopPrntScr","noopFunc"],["stopTimeout","gnt_mol_oy"],["stopOnStack","document.createElement","admiral"],["stopScript","jQuery","userAgent"],["stopInterval","/_0x|devtools/"],["stopTimeout","||null"],["stopOnStack","console.clear"],["stopOnRead","googletag"],["stopScript","document.createElement","admiral"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["stopInterval","/DevTools|_0x/"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopOnRead","googletag.cmd"],["stopListener","mouseout","innerHeight"],["removeText","script","fetch"],["set","pqdxwidthqt","false"],["stopListener","error","browser-plugin"],["set","topMessage","noopFunc"],["removeText","script","ab927c49cf1b"],["stopOnStack","Promise","/isEnable|isOpen/"],["stopListener","copy","clipboardData"],["stopListener","copy","linkPrefixMessage"],["stopTimeout","adb-enabled"],["stopTimeout","(!0)","8000"],["answerFetch","adsbygoogle"],["answerFetch","method:HEAD"],["stopListener","mousedown","function(t)"],["cookie","FTR_Article_PageView","2","",""],["removeText","script","/oncontextmenu|onselectstart/"],["addHtml","html","<details open style='display:none' ontoggle='(function(){     window.addEventListener(\"contextmenu\", (e) => { e.stopImmediatePropagation(); return true; }, true);     const allow = (e) => { e.stopImmediatePropagation(); return true; };     document.addEventListener(\"selectstart\", allow, true);     document.addEventListener(\"copy\", allow, true);     window.addEventListener(\"keydown\", (e) => {         if ((e.ctrlKey || e.metaKey) && (e.key === \"c\" || e.key === \"a\")) {             e.stopImmediatePropagation();         }     }, true);     document.querySelectorAll(\"*\").forEach(el => {         el.oncontextmenu = null;         el.onselectstart = null;         el.oncopy = null;         el.onkeydown = null;         el.style.userSelect = \"auto\";     }); })();'></details>"],["fastTimeout","e=>e-1"]],"sites":{"bing.com":[0],"x-kom.pl":[1],"berlingske.dk":[2],"hoyavision.com":[2],"vn.at":[2],"schauspiel.koeln":[3],"chatreplay.stream":[4],"fplstatistics.com":[5],"sams.com.mx":[6],"oeamtc.at":[7],"cc.com":[8],"paixnidiaxl.gr":[8,55,56],"resursbank.fi":[9],"m2o.it":[10],"consent-manager.ft.com":[11,12,14],"ft.com":[13,495],"what3words.com":[15],"bundespolizei.de":[16],"vadhander.hogakusten.com":[17],"arena.pl":[18],"deal.by":[19],"zwenkwielen.net":[20],"springernature.com":[21],"iskon.hr":[22,23,24],"mediaworld.it":[25],"milwaukeetool.eu":[26,86],"gamescom.global":[26,330],"webnode.com":[27],"lilly.com":[28],"kick.com":[29],"filehippo.de":[30],"trafino.fi":[31],"kleinanzeigen.de":[32,33],"vaasaevl.fi":[34],"vaasansuomalainenseurakunta.fi":[34],"diamantrad.com":[35],"redact.dev":[36],"pinterest.com":[37],"rainews.it":[38,78],"lingvanex.com":[39],"aistudio.xiaomimimo.com":[40],"platoapp.com":[41],"avladies.de":[42],"badeladies.de":[42],"escorts24.de":[42],"kollegin.de":[42],"wired.com":[43,461],"lippu.fi":[44,45,46,61],"starcart.com":[47],"digitalfoundry.net":[48],"egx.net":[48],"eurogamer.it":[48],"wetter.at":[48],"officiallondontheatre.com":[49],"jeuxvideo.com":[50,51,82],"gazzetta.it":[52],"tennisassa.fi":[53],"saniweb.nl":[54],"highlights.legaseriea.it":[57],"s4home.pl":[58],"bednarek.sklep.pl":[59],"audioforum-berlin.de":[60],"bnn.de":[61],"burda.com":[62],"microbit.org":[63],"lekarnaave.cz":[64],"lekarnalemon.cz":[64],"trezor.io":[65],"mafu.de":[66],"auto.it":[67],"foodvisor.io":[67],"linfo.re":[67],"largus.fr":[67],"mondialtissus.fr":[67],"oscaro.com":[67],"login.flex.paychex.com":[68],"advalvas.vu.nl":[69],"houstonchronicle.com":[70],"consent.capital.fr":[71],"consent.programme.tv":[71],"cmp.vg.no":[72,73],"butterflyshop.dk":[74,75,76,77],"gld.nl":[79],"luminousindia.com":[80],"omniaracing.net":[81],"cmp.stylebook.de":[83],"consent.finanzen.at":[83],"consent.up.welt.de":[83],"3addedminutes.com":[84],"white.market":[85],"linkedin.com":[87,431],"eurobaustoff.com":[88],"index.hr":[89],"welt.de":[90],"sport1.de":[91],"likehifi.de":[92],"omniekonomi.se":[93],"vg.no":[93],"cdt.ch":[94],"moto.it":[94],"ilsecoloxix.it":[95,96,97],"consent.watson.de":[98],"20minutes.fr":[99],"abc.es":[99],"antena3.com":[99,350],"atresmediapublicidad.com":[99],"autopista.es":[99],"bonduelle.it":[99],"elespanol.com":[99],"elpais.com":[99,101],"elperiodicodearagon.com":[99],"flooxernow.com":[99],"lanouvellerepublique.fr":[99],"larazon.es":[99],"localeyes.dk":[99],"lotoquebec.com":[99],"m6.fr":[99],"metronieuws.nl":[99],"numerama.com":[99,132],"portail.lotoquebec.com":[99],"sfgame.net":[99],"funradio.fr":[100],"lexpress.fr":[100],"dhnet.be":[100],"jeanmarcmorandini.com":[100,148],"futurezone.at":[100],"ryobitools.eu":[102,103],"allarts.org":[104],"badgeland.dk":[105],"speedtest.vodafone.de":[106],"consentv2.sport1.de":[107],"my.avnet.com":[108],"mineralstech.com":[109],"tui.com":[110],"morele.net":[111,112],"cmp.bunte.de":[113],"ilmeteo.net":[114],"stagatha-fachklinik.de":[115],"tarife.mediamarkt.de":[115],"tickets.milanocortina2026.org":[115],"saturn.de":[116],"eltiempo.es":[117,118],"otempo.pt":[119],"cmp-sp.ln-online.de":[120],"gnz.de":[120],"landeszeitung.de":[120],"tah.de":[120],"golfdigest.com":[121,476],"agglo-valais-central.ch":[122],"hsbcinnovationbanking.com":[123],"cmpv2.likehifi.de":[124],"vol.at":[125],"aedt.de":[125],"play3.de":[126],"drafthouse.com":[127],"eurosport.fr":[127],"flashscore.fr":[127],"foodandwine.com":[127],"hellenicbank.com":[127],"menshealth.com":[127],"panasonic.com":[127],"pringles.com":[127],"telenet.be":[127],"otter.ai":[128],"bestblurays.com":[129,130],"marktforschung.de":[131],"cmp.todays-golfer.com":[133],"ivass.it":[134,177],"central-bb.de":[135],"getroots.app":[136],"dave.com":[137],"nordnet.fi":[138],"pons.com":[139,140],"krungsriasset.com":[141,142,143],"cyprus-mail.com":[144,145],"kontinenzzentrum.ch":[146],"francebleu.fr":[147],"giphy.com":[147],"inpost.pl":[147],"information.tv5monde.com":[147],"taxfix.de":[147],"bruendl.at":[149],"brenger.nl":[150],"pronutrition.it":[151],"escherinhetpaleis.nl":[152],"baseendpoint.gala.de":[153],"cmp-sp.handelsblatt.com":[153],"mikolow.geoportal-krajowy.pl":[154],"wallester.com":[155],"nike.com":[156],"dskdirect.bg":[157],"northcoast.com":[158],"makro.es":[159],"makro.nl":[159],"metro.bg":[159],"metro.ro":[159],"metro.hu":[160],"ringside.ai":[161],"akkushop-b2b.de":[162],"ir.ung.edu":[163],"escarpe.it":[164],"zapatos.es":[164],"one4all.ie":[165],"wideroe.no":[166,263],"international.kk.dk":[167,217,218],"1und1.net":[167,168,229],"universalgeneve.com":[167,168,282],"kijk.nl":[169],"bandcamp.com":[170],"bbvauk.com":[171],"maandag.com":[172],"netze-bw.de":[173],"vegvisits.com":[174,175],"slankmetlinda.nl":[176],"choircompany.nl":[176],"enluse.com":[176],"eurogrow.es":[178],"topnatur.eu":[178],"whufc.com":[178],"daruk-emelok.hu":[179],"dsj.de":[180],"warta.pl":[180],"ter-as.com":[180],"terchemicals.com":[180],"naturesfinest.pt":[181],"audioboom.com":[182],"makelaarsland.nl":[183],"sapien.io":[184],"tradedoubler.com":[184],"parkingbase.com":[185],"caixabank.com":[186],"multioferta.es":[187],"testwise.com":[188,189],"marin-milou.com":[190],"dare2tri.com":[190],"uonetplus.vulcan.net.pl":[191,192],"deezer.com":[193,420,421,445],"vietnamairlines.com":[194],"elekta.com":[195],"leroymerlin.ro":[196,197],"neplp.lv":[198],"forbo.com":[199],"tempcover.com":[200,201],"piecesauto.fr":[202,501],"grabo-balloons.com":[203],"trapiantofegato.it":[203],"maharishistore.com":[204],"serica-watches.com":[205],"proteinbolaget.se":[206],"mfr-chessy.fr":[207],"ib-hansmeier.de":[208],"berghof-systems.cz":[209],"sirenipismasvateho.cz":[209],"ebz-business-school.de":[210,211],"mazda-autohaus-grasdanner-holzkirchen.de":[212],"purequeen.pl":[213,214],"gibgas.de":[215],"psgaz.pl":[216],"centralthe1card.com":[219,220,221],"edeka.de":[222],"group.vig":[222],"bstrongoutlet.pt":[223],"isarradweg.de":[224,225],"oleus.com":[226],"hq-germany.com":[227],"smythstoys.com":[228],"cigarjournal.com":[230],"wefashion.com":[231],"online.munzinger.de":[232],"carefully.be":[233],"kosta.at":[234],"monservicechauffage.fr":[235],"mesto.de":[236],"blackforest-still.de":[237],"rajarani.de":[238],"whiteaway.se":[239],"medimax.de":[240],"readspeaker.com":[241],"ibistallinncenter.ee":[242],"insights.com":[243],"coastfashion.com":[244,245],"moviepass.com":[246],"hitchcoq.de":[247],"hitchcoq.order.app.hd.digital":[248],"petenkoiratarvike.com":[249],"blacksim.de":[250],"unlimited24.de":[250],"winsim.de":[250],"yourfone.de":[250],"allround-pc.com":[251],"bbg.gv.at":[252],"atvidabergsspb.se":[253],"tjustbanken.se":[253],"orustsparbank.se":[253],"norrbarke-sparbank.se":[253],"markarydssparbank.se":[253],"sparbankentanum.se":[253],"sparbanken.se":[253],"halsinglandssparbank.se":[253],"plan-interactif.com":[254],"moismoliere.com":[255],"parliament.scot":[256,257],"nettikaluste.fi":[258],"koempf24.ch":[259,260],"wolff-finnhaus-shop.de":[259,260],"vulcan.net.pl":[261,262],"partenamut.be":[264],"unicredit.it":[265],"tavaratalohurrikaani.fi":[266,267,268],"versteigerungspool.de":[269],"zowie.benq.eu":[270],"schusterautomobile.de":[271],"maximehotellisbon.com":[272],"movimentoofficinedelsud.it":[273],"micropigmentacioncapilarbcn.com":[273],"administradorfincasblog.com":[273],"virgendefatima.es":[273],"abantos.es":[273],"eiglaw.com":[273],"fisiolistic.com":[273],"rmf24.pl":[274],"triblive.com":[275],"yle.fi":[276],"oth-regensburg.de":[277],"captainverify.com":[278],"winparts.be":[279],"chronext.at":[280],"chronext.it":[281],"tiko.pt":[283],"br-dge.to":[284,285],"account.bhvr.com":[286],"playseatstore.com":[287],"cetin.cz":[288],"cocote.com":[289],"iberiaexpress.com":[290],"pharmastar.it":[291],"honeygain.com":[292],"kobo.com":[293],"zoxs.de":[294],"waven-game.com":[295],"earpros.com":[296],"berlin-buehnen.de":[297],"educa2.madrid.org":[298],"konstnarsnamnden.se":[299],"volkswagen-newsroom.com":[300],"zipair.net":[301],"tidal.com":[302],"knax.de":[303],"antwerpdiamonds.direct":[304],"17bankow.com":[305,306,307,308],"kazimierzdolny.pl":[305,306,307,308],"vpolshchi.pl":[305,306,307,308],"autokult.pl":[305,306,307,308],"polygamia.pl":[305,306,307,308],"autocentrum.pl":[305,306,307,308],"homebook.pl":[305,306,307,308],"jastrzabpost.pl":[305,306,307,308],"fotoblogia.pl":[305,306,307,308],"finansowysupermarket.pl":[305,306,307,308],"so-magazyn.pl":[305,306,307,308],"wpartner.pl":[306,307,308],"5mindlazdrowia.pl":[306,307,308],"lahella.fi":[309,310],"vide-greniers.org":[311],"kkjmk.net":[312],"computerbase.de":[313],"aachener-bank.de":[314],"bergische-volksbank.de":[314],"bruehlerbank.de":[314],"deine-volksbank.de":[314],"heidelberger-volksbank.de":[314],"hermsdorfer-kreuz.de":[314],"kieler-volksbank.de":[314],"raiba-buett-gauk.de":[314],"raiba-bw.de":[314],"raiba-floss.de":[314],"raiba-gilching.de":[314],"raiba-mittenwald.de":[314],"raiba-welling.de":[314],"raibawiesedermeer.de":[314],"raiffeisenbank-kaiserstuhl.de":[314],"raiffeisenbank-sinzing.dee":[314],"rb-burgstaedt.de":[314],"rb-deggendorf.de":[314],"rb-knobi.de":[314],"rb-nr.de":[314],"rb-wila.de":[314],"rbbs.de":[314],"rbbutjadingenabbehausen.de":[314],"rbmehring-leiwen.de":[314],"rbpn.de":[314],"rvboderspree.de":[314],"vb-abi.de":[314],"vb-bo.de":[314],"vb-delitzsch.de":[314],"vb-emstal.de":[314],"vb-flein-talheim.de":[314],"vb-hohenlimburg.de":[314],"vb-marl-recklinghausen.de":[314],"vb-niers.de":[314],"vb-oberberg.de":[314],"vb-ruhrmitte.de":[314],"vb-selm-bork.de":[314],"vb-ueberherrn.de":[314],"vbeutin.de":[314],"vbfoa.de":[314],"vbimharz.de":[314],"vbkrefeld.de":[314],"voba-breisgau-nord.de":[314],"voba-msw.de":[314],"voba-ober-moerlen.de":[314],"voba-rheinboellen.de":[314],"voba-seligenstadt.de":[314],"volksbank-baumberge.de":[314],"volksbank-boenen.de":[314],"volksbank-breisgau-markgraeflerland.de":[314],"volksbank-chemnitz.de":[314],"volksbank-demmin.de":[314],"volksbank-emstek-essen-cappeln.de":[314],"volksbank-erft.de":[314],"volksbank-hochrhein.de":[314],"volksbank-immenstadt.de":[314],"volksbank-koeln-bonn.de":[314],"volksbank-kurpfalz.de":[314],"volksbank-ueberlingen.de":[314],"vr-bank-mr.de":[314],"vr-internet.de":[314],"vr-mio.de":[314],"vr-plus.de":[314],"vr-werdenfels.de":[314],"vr.de":[314],"vrb-uckermark-randow.de":[314],"vrbank-alsheim.de":[314],"vrbank-augsburg-ostallgaeu.de":[314],"vrbank-eg.de":[314],"vrbank-hg.de":[314],"vrbank-lahndill.de":[314],"vrbank-mw.de":[314],"vrbank-westkueste.de":[314],"vrbankfulda.de":[314],"vrbanklm.de":[314],"vrbankmecklenburg.de":[314],"vrbfw.de":[314],"vrbsaale-unstrut.de":[314],"vrkt.de":[314],"hausbank.de":[314],"psd-braunschweig.de":[314],"psd-nuernberg.de":[314],"psdbank-ht.de":[314],"sparda.de":[315],"myprivacy.dpgmedia.be":[316],"tryhackme.com":[317],"arte.tv":[318],"hellozdrowie.pl":[319],"bwelcome.hr.bnpparibas":[320],"gorans.fi":[321,322],"oponylider.pl":[323],"rehviliider.ee":[323],"camaramar.com":[324],"spmaiscultura.prefeitura.sp.gov.br":[325],"boostmusic.com":[326],"hrt.hr":[327],"hornbach.ro":[328],"nv-allesbestens.de":[329],"notthebee.com":[331,332],"reflectim.fr":[333,358],"sdelatotoplenie.ru":[333,367],"blasianluvforever.com":[333,334],"ktm2day.com":[333],"limametti.com":[333],"otakukan.com":[333],"uptimeside.webnode.gr":[333],"theaircurrent.com":[333,336,349,389,390,391,392,393],"piklodz.pl":[333,389,390,391],"counciloflove.com":[333,389,390,391],"tinyhouse-baluchon.fr":[333],"fmhikayeleri.com":[333],"otakudesu.org":[333,436],"androidmakale.com":[333],"mongri.net":[333,407],"dassen-azara4.com":[333],"audioreview.m1001.coreserver.jp":[333,336],"eduardo-monica.com":[333],"bpcj.or.jp":[333],"awebstories.com":[333,375,474],"urbanbrush.net":[333],"iovivoatenerife.it":[334,338],"chessimprover.com":[334,356,366],"naijagists.com":[334],"experciencia.com":[334],"renditepassive.net":[335,347,359,360,361,362,363],"selfstudyhistory.com":[335,342,366,370,446],"celebzcircle.com":[336,349],"javsubtitle.co":[336,349],"clockks.com":[336,349],"programasvirtualespc.net":[336,349],"kaystls.site":[336,349],"sinhasannews.com":[336,349],"nusantararom.org":[337,350,468],"payeer-gift.ru":[338],"viafarmaciaonline.it":[338],"gaypornmasters.com":[338],"quicksleeper.pl":[338],"virpe.com":[338,365],"ahzaa.net":[338],"wjx.top":[338,340,463],"djelfa.info":[339,356,365],"dailynewsview.com":[340,358],"accgroup.vn":[341,350],"lazytranslations.com":[342,343],"ultraten.net":[344,350],"up4stream.com":[344,387,408],"sabishiidesu.com":[344,356],"utamap.com":[345],"lifestory.hu":[345],"evz.ro":[346],"kathleenmemberhistory.com":[348,353],"urochsunloath.com":[348,353],"monorhinouscassaba.com":[348,353],"fittingcentermondaysunday.com":[348,353],"voeun-block.net":[348,353],"voe-unblock.com":[350,351,352],"mio.to":[350],"taxo-acc.pl":[350],"dddance.party":[350],"ds2play.com":[350,380],"vide0.net":[350,380],"thenekodark.com":[350],"polyvsp.ru":[350],"ananweb.jp":[350],"pashplus.jp":[350],"turbo1.co":[350],"przegladpiaseczynski.pl":[350],"mangaschan.net":[350],"elahmad.com":[354],"tastingtable.com":[355],"thedailymeal.com":[355],"esaral.com":[356],"englishlands.net":[356],"samurai.wordoco.com":[357],"kangmartho.com":[358],"lunas.pro":[364],"uplod.net":[364],"live.b-c-e.us":[368],"kutub3lpdf.com":[369],"repack-games.com":[370],"sqlserveregitimleri.com":[370],"katosatoshi.jp":[371],"booksmedicos.org":[372,378],"republicadecuritiba.net":[373],"ideapod.com":[374,375],"apornstories.com":[376,377],"npnews24.com":[379],"kmo.to":[380],"sweetslyrics.com":[381],"thotsbay.tv":[382,399],"googleapis.com.do":[382,503],"warungkomik.com":[383],"zhihu.com":[384],"rubystm.com":[385],"microsoftsecurityinsights.com":[386],"ilovetoplay.xyz":[387],"thizissam.in":[388],"aventurainromania.ro":[394],"japanesewithtomo.com":[395],"ophim.vip":[396],"moviesapi.club":[397,399,408],"ate60vs7zcjhsjo5qgv8.com":[398],"voedingswaardetabel.nl":[400,413],"textcleaner.net":[401],"tv.bdix.app":[402],"wear.jp":[403],"ofertecatalog.ro":[404,405],"livetennis.it":[405],"s0urce.io":[406],"9tsu.vip":[408],"newgrounds.com":[409],"utaten.com":[410],"okuhanako.net":[411],"kashinavi.com":[412],"tides.net":[414],"watson.de":[415],"magesyrevolution.com":[416],"vaughn.live":[417],"99bitcoins.com":[418],"emol.com":[419],"cathouseonthekings.com":[422],"worldscientific.com":[423],"bucketpages.com":[424],"steptalk.org":[425],"calorielijst.nl":[426],"space-engineers.de":[427],"aicesu.cn":[428],"curbed.com":[429],"bdcraft.net":[430],"turbolab.it":[432],"lesmoutonsenrages.fr":[433],"canondrivers.org":[434,435],"ryuryuko.blog90.fc2.com":[437,438],"poedb.tw":[439],"good-football.org":[439],"nsmb.com":[440],"x-news.pl":[441],"underconsideration.com":[442],"auto-treff.com":[443],"hearthstone-decks.net":[444],"tohkaishimpo.com":[447],"affiliate.fc2.com":[448],"4x4earth.com":[449,450],"wikihow.com":[451],"kanjukulive.com":[452],"2219.net":[453],"radichubu.jp":[454],"nightpoint.io":[455],"longecity.org":[456],"moneyguru.co":[457],"szkolawohyn.pl":[458],"1mg.com":[459],"quora.com":[460],"theblaze.com":[462],"30edu.com.cn":[464],"menrec.com":[465],"developpez.com":[466],"brooklyneagle.com":[467],"yhocdata.com":[469],"grandoldteam.com":[470],"moviepl.xyz":[471],"leekduck.com":[472],"tunegate.me":[473],"amestrib.com":[475],"app.com":[475],"capecodtimes.com":[475],"clarionledger.com":[475],"demingheadlight.com":[475],"democratandchronicle.com":[475],"dispatch.com":[475],"fayobserver.com":[475],"goerie.com":[475],"greatfallstribune.com":[475],"jdnews.com":[475],"knoxnews.com":[475],"lancastereaglegazette.com":[475],"lincolncourier.com":[475],"mansfieldnewsjournal.com":[475],"newportri.com":[475],"newschief.com":[475],"newsleader.com":[475],"njherald.com":[475],"palmbeachpost.com":[475],"patriotledger.com":[475],"record-courier.com":[475],"registerguard.com":[475],"sheboyganpress.com":[475],"shreveporttimes.com":[475],"swtimes.com":[475],"the-daily-record.com":[475],"therecordherald.com":[475],"thetimesherald.com":[475],"hidemywp.co":[477],"sflix.is":[478],"vidplay.site":[479,480],"edn.com":[481],"lgbtqnation.com":[481],"mangainn.net":[481],"download.mokeedev.com":[482],"colourxh.site":[483],"movingxh.world":[483],"xhdate.world":[483],"xhplanet1.com":[483],"movie4kto.net":[484],"androidpolice.com":[485,486],"gamerant.com":[485,486],"nypost.com":[487],"wtsp.com":[488],"cheersandgears.com":[489],"how-to-pc.info":[490],"programming-link.info":[490],"lowcygier.pl":[491],"hitokageproduction.com":[492],"puzzle-loop.com":[493],"puzzle-chess.com":[493],"puzzle-norinori.com":[493],"puzzle-minesweeper.com":[493],"puzzle-kakuro.com":[493],"puzzle-light-up.com":[493],"puzzle-shikaku.com":[493],"puzzle-dominosa.com":[493],"embtaku.pro":[494],"kentucky.com":[496],"zonatmo.com":[497],"wishflix.cc":[498],"omnisets.com":[499],"globalairportconcierge.com":[500],"cyclingnews.com":[502],"fourfourtwo.com":[502],"tomshardware.com":[502],"wallpaper.com":[502],"whathifi.com":[502],"whowhatwear.com":[502],"dozaanimata.net":[504],"readcomicsonline.lol":[505]},"not":{}});
