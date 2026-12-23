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
})({"fixes":[["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","is-active-cookiebar","","stay"],["removeClass","no-scroll","body","stay"],["removeClass","unreadable-display","","stay"],["cookieAndReload",".YourApp.ConsentCookie","yes","",""],["cookie","AIREUROPA_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","ARE_FUNCTIONAL_COOKIES_ACCEPTED","true","",""],["cookie","ARE_MARKETING_COOKIES_ACCEPTED","true","",""],["cookie","ARE_REQUIRED_COOKIES_ACCEPTED","true","",""],["cookie","AcceptAnalyticsCookies","false","",""],["cookie","AcceptCookie","yes","",""],["cookie","AcceptFunctionalCookies","true","",""],["cookie","AcceptNonFunctionalCookies","false","",""],["cookie","AcceptUseCookie","Accept","",""],["cookie","AcceptedCookies","1","",""],["cookie","AnalyticsAcceptancePopOver","false","",""],["cookieAndReload","AnalyticsScripts","false","",""],["cookie","BRITISHAIRWAYS_ENSIGHTEN_PRIVACY_Analytics","0","",""],["cookie","BRITISHAIRWAYS_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","BRITISHAIRWAYS_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","BRITISHAIRWAYS_ENSIGHTEN_PRIVACY_Functional","1","",""],["cookie","BRITISHAIRWAYS_ENSIGHTEN_PRIVACY_MODAL_LOADED","1","",""],["cookie","BRITISHAIRWAYS_ENSIGHTEN_PRIVACY_MODAL_VIEWED","1","",""],["cookie","BRITISHAIRWAYS_ENSIGHTEN_PRIVACY_Marketing","0","",""],["cookie","BestellalarmCookiesAccepted","true","",""],["cookie","CN_ALLOW_FUNCTIONAL_COOKIE","false","",""],["cookie","COOKIEBAR_1","0","",""],["cookie","COOKIE_ADVERTISEMENTS","false","",""],["cookie","COOKIE_ANALYTICS","false","",""],["cookieAndReload","COOKIE_CONSENT","1","",""],["cookie","COOKIE_FUNCTIONAL","false","",""],["cookie","COOKIE_LVL","1","",""],["cookie","COOKIE_MARKETING","false","",""],["cookie","COOKIE_STATIC","false","",""],["cookie","COOKIE_WARNING_ACCEPTED","false","",""],["cookie","COOKIE_WARNING_REJECTED","true","",""],["cookie","COOKIE_WARNING_VIEWED","true","",""],["cookie","CakeCookie[cookie_consent]","1","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","mandatory","",""],["cookie","CookieConsent","necessary","",""],["cookie","CookieConsent","true","",""],["cookie","CookienatorConsent","false","",""],["cookieAndReload","Cookies","100","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","HAS_COOKIES_FORM_SHOWED","true","",""],["cookie","HideCookieConsentComponentV2","1","",""],["cookie","MarketingScripts","false","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","PostAnalytics","0","",""],["cookie","RC_NOTIFICATION_VIE_PRIVEE","false","",""],["cookie","SportsMetrics_Privacy_Police_Cookie","true","",""],["cookie","VyosCookies","Accepted","",""],["cookie","WB_CookieNotification","1","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","_cookies-consent","yes","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_sucs","true","",""],["cookie","aca_terms_accepted","1","",""],["cookie","acceptCookie","true","",""],["cookie","acceptCookies","Functional","",""],["cookie","acceptCookies","true","",""],["cookie","accept_cookie_policy","true","",""],["cookie","accept_political","1","",""],["cookieAndReload","acris_cookie_acc","1","",""],["cookie","ad_storage","false","",""],["cookieAndReload","advertisingCookies","Accepted","",""],["cookie","airTRFX_cookies","accepted","",""],["cookie","allow-all-cookies","0","",""],["cookie","allow-cookie","1","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowTracking","false","",""],["cookie","allowsCookies","true","",""],["cookie","amcookie_allowed","1","",""],["cookie","analysis-cookies","0","",""],["cookie","analytics","N","",""],["cookie","analytics","false","",""],["cookie","analyticsCookie","N","",""],["cookie","analyticsCookies","Accepted","",""],["cookie","analyticsCookiesAccepted","false","",""],["cookie","analytics_storage","false","",""],["cookieAndReload","auth.userConsent","1","",""],["cookie","bandeaucookies","1","",""],["cookieAndReload","banner","2","",""],["cookie","bay_required","true","",""],["cookie","btcs-cookie-category-essentials","1","",""],["cookie","btcs-disclaimer","1","",""],["cookie","btcs-initial-redirect-done","1","",""],["cookie","cb-enabled","accepted","",""],["cookie","cc","1","",""],["cookie","ccpaApplies","true","",""],["cookie","ccpaConsentAll","true","",""],["cookie","ccpaReject","false","",""],["cookie","ccpaaccept","true","",""],["cookie","ccpaconsent","1","",""],["cookie","cf4212_cn","1","",""],["cookie","checkCookie","Y","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_google_maps","allow","",""],["cookie","ckies_paypal","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","complianceCookie","on","",""],["cookie","complianceCookie","true","",""],["cookie","consent","1","",""],["cookie","consent","true","",""],["cookie","consent-cookie-popup","1","",""],["cookie","consent-cookie-vimeo","1","",""],["cookie","consent-cookies","1","",""],["cookieAndReload","consent-granted","1","",""],["cookie","consent-granted-version","23","",""],["cookie","consentAll","0","",""],["cookie","consentAll","1","",""],["cookie","consentAsked","1","",""],["cookie","consent_cookie","declined","",""],["cookie","consent_status","approved","",""],["cookie","consented_cookie_types","required","",""],["cookieAndReload","cookie","1","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-analytics","0","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-censent-musthave","true","",""],["cookieAndReload","cookie-consent","accepted","",""],["cookie","cookie-consent","true","","/"],["cookie","cookie-consent-level","functional","",""],["cookie","cookie-disclaimer","1","",""],["cookie","cookie-functional","1","",""],["cookie","cookie-m-analytics","0","",""],["cookie","cookie-m-marketing","0","",""],["cookie","cookie-m-personalization","0","",""],["cookieAndReload","cookie-manager","1","",""],["cookieAndReload","cookie-notification","ACCEPTED","",""],["cookieAndReload","cookie-ok","1","",""],["cookie","cookie-preference","1","",""],["cookie","cookie-preferences-mythical","1","",""],["cookie","cookieAcknowledged","true","",""],["cookieAndReload","cookieBanner_092519","1","",""],["cookie","cookieCheckTechnicalVal","true","",""],["cookie","cookieConfirmation","true","",""],["cookie","cookieConsent","1","",""],["cookie","cookieConsent","true","",""],["cookieAndReload","cookieConsent","true","",""],["cookieAndReload","cookieConsentAgree","01","",""],["cookie","cookieConsentGranted","1","",""],["cookie","cookieConsentMarketingGranted","0","",""],["cookie","cookieConsentPreferencesGranted","1","",""],["cookie","cookieConsentSet","1","",""],["cookie","cookieConsent_given","","","reload"],["cookie","cookieFunction","false","",""],["cookie","cookieMarketing","false","",""],["cookie","cookiePerformance","false","",""],["cookie","cookiePolicies","true","",""],["cookie","cookiePolicy","4","",""],["cookie","cookiePolicyApproved","true","",""],["cookie","cookiePrefAnalytics","0","",""],["cookie","cookiePrefMarketing","0","",""],["cookie","cookiePrefThirdPartyApplications","0","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookieWall","1","",""],["cookie","cookieWallOptIn","0","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_accept","true","",""],["cookieAndReload","cookie_accept","yes","",""],["cookie","cookie_acceptance","1","",""],["cookie","cookie_agreement_v3","2","",""],["cookie","cookie_alert","true","",""],["cookieAndReload","cookie_analytcs","false","",""],["cookie","cookie_consent","false","",""],["cookie","cookie_consent_all","1","",""],["cookieAndReload","cookie_consent_status","rejected","",""],["cookie","cookie_consent_user_accepted","true","",""],["cookie","cookie_jog","1","",""],["cookie","cookie_level","2","",""],["cookie","cookie_locales","true","",""],["cookie","cookie_marketing","0","",""],["cookie","cookie_notice_accepted","true","",""],["cookie","cookie_oldal","1","",""],["cookie","cookie_policy_agreement","true","",""],["cookie","cookie_policy_notice_closed","1","",""],["cookie","cookie_preferences","1","",""],["cookie","cookie_usage","yes","",""],["cookieAndReload","cookieconsent","true","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","deny","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookieconsent_status_ESSENTIAL","ALLOW","",""],["cookieAndReload","cookies-accepted","true","",""],["cookie","cookies-eu-comfort","false","",""],["cookie","cookies-eu-necessary","true","",""],["cookie","cookies-eu-statistics","false","",""],["cookie","cookies-general","true","",""],["cookie","cookies-marketing","N","",""],["cookieAndReload","cookiesAccepted","essential","",""],["cookie","cookiesAccepted","true","",""],["cookie","cookies_accepted","0","",""],["cookieAndReload","cookies_aceptadas","true","",""],["cookie","cookies_allowed","required","",""],["cookie","cookies_and_content_security_policy","false","",""],["cookie","cookies_mandatory","true","",""],["cookieAndReload","cookies_surestao","accepted","",""],["cookie","cookiescheck","true","",""],["cookie","cookiewarning","1","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cp_cc_ads","1","",""],["cookieAndReload","cp_cc_stats","1","",""],["cookie","data-privacy-statement","true","",""],["cookie","declineOwnCookiesCookie","1","",""],["cookie","ecs-cookies-consent","0","",""],["cookieAndReload","ee-ca","y","",""],["cookie","ee-hj","n","",""],["cookie","ee-yt","y","",""],["cookieAndReload","epCookieConsent","0","",""],["cookieAndReload","eppcookie","1","",""],["cookie","essential","Y","",""],["cookie","essentialCookie","Y","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","firstPartyDataPrefSet","true","",""],["cookie","forbesConsentCookie","true","",""],["cookie","functional","N","",""],["cookie","functionalCookies","Accepted","",""],["cookie","functionality","false","",""],["cookie","functionality_storage","false","",""],["cookie","gtag","true","",""],["cookie","hide-cookie-banner","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hulkCookieBarClick","1","",""],["cookie","infoPopupClosed","1","",""],["cookieAndReload","initial-cookie-setting-done","1","",""],["cookie","isAgreeCookie_UK","true","",""],["cookie","isReadCookiePolicyDNT","No","",""],["cookie","isReadCookiePolicyDNT","Yes","",""],["cookie","isReadCookiePolicyDNT","true","",""],["cookie","isReadCookiePolicyDNTAa","False","",""],["cookie","isReadCookiePolicyDNTAa","false","",""],["cookie","isReadCookiePolicyDNTAa","true","",""],["cookie","itk_cookieconsent","dismissed","",""],["cookieAndReload","jt-jobseeker-gdpr-banner","true","",""],["cookieAndReload","ks_cookie_consent","1","",""],["cookieAndReload","lgpd","true","",""],["cookie","lr_cookies_tecnicas","accepted","",""],["cookie","lvFunctionalCookies","true","",""],["cookie","mandatoryCookiesAccepted","true","",""],["cookie","marketing","false","",""],["cookie","marketingCookie","N","",""],["cookie","marketingCookies","false","",""],["cookie","mc_allow_tracking","0","",""],["cookie","mediaCookiesAccepted","false","",""],["cookie","mubi-cookie-consent","allow","",""],["cookie","ng-cc-accepted","accepted","",""],["cookie","notice_preferences","2","",""],["cookie","ooe_cookie_policy_accepted","no","",""],["cookie","ox-accept-tracking","false","",""],["cookie","performance","false","",""],["cookie","performancecookie","0","",""],["cookie","personalization_storage","false","",""],["cookieAndReload","pfi_consent_necessary","granted","",""],["cookie","pmStorage","1","",""],["cookie","popup-hide-cookie-consent","true","",""],["cookie","privacy","true","",""],["cookieAndReload","privacyPolicyAccept","0","",""],["cookie","privacyPolicyAccepted","true","",""],["cookie","privacy_policy_validated","true","",""],["cookie","privacy_settings","1","",""],["cookie","promptCookies","1","",""],["cookieAndReload","pumacookies","1","",""],["cookieAndReload","rgpd","false","",""],["cookie","ris_cookie_setting","-1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rodo-modal-displayed","1","",""],["cookie","rodo-reminder-displayed","1","",""],["cookie","rt-cb-approve","true","",""],["cookie","security_storage","false","",""],["cookie","seen_cookie_dialog","1","",""],["cookie","shb-consent-cookies","false","",""],["cookie","site_cookie_info","0","",""],["cookie","sq","0","",""],["cookie","sscm_consent_widget","1","",""],["cookie","strkng_cookieconsent","1","",""],["cookie","surbma-gpga","no","",""],["cookie","suzuki-accept-cookie","true","",""],["cookie","swgCookie","false","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","targeting","false","",""],["cookie","tarteaucitron","false","",""],["cookie","taunton_user_consent_advertising","false","",""],["cookie","taunton_user_consent_analytics","false","",""],["cookie","taunton_user_consent_submitted","true","",""],["cookie","thirdCookie","N","",""],["cookieAndReload","tiki_cookies_accepted","y","",""],["cookieAndReload","tncookieinfo","1","",""],["cookie","trackingCookies","off","",""],["cookie","userConsent","all","",""],["cookie","user_allowed_save_cookie","1","",""],["cookie","user_cookie_consent","1","",""],["cookie","vimeo","1","",""],["cookie","ws-cookie-Marketing","false","",""],["cookie","ws-cookie-Techniques","true","",""],["cookie","xmck_analytical","0","",""],["cookie","xmck_functional","1","",""],["cookie","xmck_popupShown","1","",""],["cookie","xmck_preferences","0","",""],["cookie","xmck_promotional","0","",""],["cookie","ytprefs_gdpr_consent","1","",""],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-functional","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["cookie","cookielawinfo-checkbox-analytics","no","",""],["cookie","cookielawinfo-checkbox-performance","no","",""],["local","201805-policy|accepted","1"],["local","HAS_AGREE_POLICY","true"],["local","SET_COOKIES_APPROVED","true"],["local","SITE_2609202-COOKIE-BANNER","1"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","accept-cookies","done"],["local","acceptedCookies","false"],["local","accepted_cookies","true"],["local","analytics-consent","denied"],["local","cks","0"],["local","closed","true"],["local","consentCookie","true"],["local","cookie-consent","accepted"],["local","cookie-consent","rejected"],["local","cookie-neta","false"],["local","cookie-snoop","false"],["local","cookieConsent","0"],["local","cookieConsent","false"],["local","cookieConsent","granted"],["local","cookiePolicy","true"],["local","cookieRead","1"],["local","cookie_accepted","true"],["local","cookie_consent","denied"],["local","cookie_consent","false"],["local","cookie_consent","no"],["local","cookie_consent","true"],["local","cookie_usage_accepted","1"],["local","cookieconsent_status","false"],["local","cookies-consent-accepted","true"],["local","cookies-selected","true"],["local","cookiesConsent","rejected"],["local","cookies_accepted","true"],["local","cookies_marketing_consent","false"],["local","cookies_necessary_consent","true"],["local","cookies_statistics_consent","false"],["local","hadAccept","1"],["local","hasAcceptedCookieNotice","true"],["local","hasConsent","false"],["local","hasConsentedPH","no"],["local","hub-cp","true"],["local","iag-performance-consent","\"no\""],["local","iag-targeting-consent","\"no\""],["local","isCookiesAcceptedDVX","1"],["local","isCookiesAcceptedNRTN","DENIED"],["local","isNotificationDisplayed","true"],["local","makerz_allow_consentmgr","0"],["local","mmkv.default\\ANONYMOUS_ACCEPT_COOKIE","true"],["local","modal_cookies","1"],["local","pxdn_cookie_consent","true"],["local","terms","accepted"],["local","trainingDataConsent","true"],["local","vdk-iframe-enabled","true"],["local","vdk-required-enabled","true"],["local","vdk-status","accept"],["local","viewedCookieBanner","true"],["local","wb-us-ltp-consent-v1","1"],["stopScript","document.createElement","admiral"],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","ckies_google_ads_ct","deny","",""],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","ckies_tiktok_post","deny","",""],["cookie","good-day-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-ch_cookies_consent_allowlist","0","",""],["cookie","gdpr_opt_in","1","",""],["removeClass","show--consent","body","stay"],["stopOnWrite","FrodoPV"],["set","settings.consent","true"],["set","HB.CookieSettings.init","noopFunc"],["cookie","gpc_ad","0","",""],["cookie","gpc_analytic","0","",""],["cookie","gpc_audience","0","",""],["cookie","gpc_func","0","",""],["cookie","gpc_v","1","",""],["cookie","OptanonAlertBoxClosed","1","",""],["cookie","vkicookieconsent","0","",""],["cookie","cookie-consent-status","0","",""],["cookieAndReload","JOHNLEWIS_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","JOHNLEWIS_ENSIGHTEN_PRIVACY_Essentials","1","",""],["cookie","Consent","0","",""],["cookie","gaconsent","true","",""],["cookieAndReload","CA_DT_V2","0","",""],["cookie","CA_DT_V3","0","",""],["stopAnimation","catch"],["removeText","script","realCookieBanner"],["set","realCookieBanner","undefined"],["cookie","isAnalyticsCookiesAccepted","false","",""],["cookieAndReload","isCookieConsentAccepted","true","",""],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["set","yleConsentSdk._consentSdk._embedded_social_media","true"],["set","yleConsentSdk.show","noopFunc"],["local","cookieConsent","necessary"],["cookie","ho_cookie_consent","essential","",""],["cookie","BCP","AD=0&AL=0&SM=0"],["cookie","trackingPermissionConsentsValue","%7B%22cookies_analytics%22%3Afalse%2C%22cookies_personalization%22%3Afalse%2C%22cookies_advertisement%22%3Afalse%7D"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","SK.Website.ConsentManager","W1siYmFzZSIsdHJ1ZV0sWyJnb29nbGVhbmFseXRpY3MiLGZhbHNlXSxbIm1ldGFwaXhlbCIsZmFsc2VdXQ=="],["cookie","cr_consent","2|tracking=false+analytics=false+marketing=false","","","reload","1"],["click",["button[onclick=\"IMOK()\"]"],"","500"],["click",["button[class=\"w_eEg0 w_OoNT w_w8Y1\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"]],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["cookie","cookie_consent","necessary%3A1%2Cstatistics%3A0%2Cmarketing%3A0"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["click",[".sp_choice_type_12[title=\"Manage Cookies\"]"]],["click",[".sp_choice_type_REJECT_ALL"],"","500"],["cookie","FTConsent","marketingBypost%3Aoff%2CmarketingByemail%3Aoff%2CmarketingByphonecall%3Aoff%2CmarketingByfax%3Aoff%2CmarketingBysms%3Aoff%2CenhancementBypost%3Aoff%2CenhancementByemail%3Aoff%2CenhancementByphonecall%3Aoff%2CenhancementByfax%3Aoff%2CenhancementBysms%3Aoff%2CbehaviouraladsOnsite%3Aoff%2CdemographicadsOnsite%3Aoff%2CrecommendedcontentOnsite%3Aon%2CprogrammaticadsOnsite%3Aoff%2CcookiesUseraccept%3Aoff%2CcookiesOnsite%3Aoff%2CmembergetmemberByemail%3Aoff%2CpermutiveadsOnsite%3Aoff%2CpersonalisedmarketingOnsite%3Aoff","","","domain","ft.com"],["click",["button[title=\"Accept Cookies\"]"],"","1000"],["cookie","cookie_preferences","{%22marketing%22:false%2C%22analytics%22:false}"],["cookie","gsbbanner","closed"],["local","cookie_consent","{\"consent\":true,\"necessary\":true,\"preference\":false,\"statistics\":false,\"marketing\":false}"],["cookie","consentCookie","{\"arena-functional\":true,\"sentry\":false,\"cloudflare\":true,\"google-tag-manager\":false,\"google-analytics\":false,\"facebook-ads\":false,\"google-ads\":false,\"bing-ads\":false,\"arena-advertising\":false}","","","domain","arena.pl"],["cookie","gdprConsent","%7B%22adv%22%3Afalse%2C%22func%22%3Afalse%2C%22tech%22%3Afalse%7D","","","domain","deal.by"],["cookie","cookie_preference","functional","","","domain","zwenkwielen.net"],["cookie","sncc","P%3D49%3AV%3D60.0.0%26C%3DC01%26D%3Dtrue","","","domain","springernature.com"],["cookie","ng-cc-accepted","accepted","","","domain","iskon.hr"],["cookie","ng-cc-analytics","0","","","domain","iskon.hr"],["cookie","ng-cc-marketing","0","","","domain","iskon.hr"],["click",["button[data-test=\"pwa-consent-layer-save-settings\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","ac","{\"essential\":true,\"functional\":false}"],["click",["button.cassie-reject-all"],"","1000"],["cookie","cookie_preferences_set_v1","%7B%22state%22%3A%7B%22preferences%22%3A%7B%22necessary%22%3Atrue%2C%22functional%22%3Afalse%2C%22performance%22%3Afalse%2C%22targeting%22%3Afalse%2C%22userHasMadeChoice%22%3Atrue%7D%2C%22functionalEnabled%22%3Afalse%2C%22performanceEnabled%22%3Afalse%2C%22targetingEnabled%22%3Afalse%7D%2C%22version%22%3A0%7D","","","domain",".kick.com"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.de"],["cookie","_gdprConsents","essentials:true|analytics:false|preferences:false|marketing:false","1year"],["click",["#gdpr-banner-cmp-button"],"","1000"],["click",["button[aria-label=\"Datenschutzbestimmungen und Einstellungen ablehnen\"]"],"","1200"],["click",["#reject-cookies"],"","500"],["click",["button#CookieBoxSaveButton"],"","1000"],["cookie","tracking-consent","%7B%22version%22%3A1%2C%22consent%22%3A%7B%22essential%22%3Atrue%2C%22tracking%22%3Afalse%2C%22marketing%22%3Afalse%7D%2C%22timestamp%22%3A$now$%7D","","","reload","1","dontOverwrite","1"],["click",["xpath://div[@id=\"__PWS_ROOT__\"]/following-sibling::div[@style=\"z-index: 1000;\"]//div[@name=\"trap-focus\"]/div[@role=\"dialog\"]//button[.//div[text()=\"Reject all\"]]"]],["click",["button.AvacyOverlay__CloseWithoutConsent"]],["click",["button#tarteaucitronAllDenied2"],"","1600"],["local","cookieConsent","{\"value\":{\"analytical\":false,\"functional\":false,\"lastConsentTime\":\"$currentISODate$\"},\"createdTime\":\"$currentISODate$\",\"updateTime\":\"$currentISODate$\",\"version\":1}"],["local","trackingConsent","not-granted"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0009%3A0%2CC0002%3A0%2CC0003%3A1%2CC0004%3A1","1year"],["cookie","__cmpcpc","__1_2__"],["cookie","__cmpcvc","__c24599_s94_c24102_s40_s1052_s65_c24103_s23_c9953_c24290_c24098_s26_s2612_s135_s1104_s1409_s905_s24_c24202_c22143_c21373_s77_s30_U__"],["cookie","__cmpconsentx40263","BPuKNGaPuKNGaAfEHBFIABAAAAA_mABAfyA"],["cookie","consent-levels","1-1_2-1_3-0_4-0","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["cookie","solt_cookie_preferences","functional%2Cperformance","1year"],["cookie","euconsent-v2","CPywmUAPywmUAAHABBENDYCsAP_AAH_AAAAAJrNf_X__b2_r-_7_f_t0eY1P9_7__-0zjhfdF-8N3f_X_L8X52M5vF36tqoKuR4ku3bBIUdlHPHcTVmw6okVryPsbk2cr7NKJ7PkmlMbM2dYGH9_n9_z-ZKY7___f__z_v-v___9____7-3f3__5__--__e_V_-9zfn9_____9vP___9v-_9_3________3_r9_7_D_-f_87_XW-8E1ACTDQuIAuwJGQm2jCKBACMKwkKoFABRAJC0QGELq4KdlcBPrARACBFAAcEAIYAUZAAgAAAgCQiACQI4EAgEAgEAAIAFQgEABGwACgAsBAIABQHQsU4oAlAsIMiMiIUwIQpEgoJ7KhBKD9QVwhDLLACg0f8VCAgUAMVgRCQsXocASAlwkkC3VG-AAhACgFFKFYgk9MAA4JGy1B4IAA.f_gAD_gAAAAA"],["cookie","didomi_token","eyJ1c2VyX2lkIjoiMThhZDY1NzMtZGY4YS02YzJhLWJkZmUtOGI5ZjkwMDU5MmQwIiwiY3JlYXRlZCI6IjIwMjMtMDktMjdUMTE6MTI6MzcuNzk3WiIsInVwZGF0ZWQiOiIyMDIzLTA5LTI3VDExOjEyOjM3Ljc5N1oiLCJ2ZW5kb3JzIjp7ImVuYWJsZWQiOlsiZ29vZ2xlIiwiYzpkbXB3ZWJlZGktblRCSEFrNDQiLCJjOmFtYXpvbnRhbS1lWTRpTjROViIsImM6YmF0Y2gtYkp0R3R0eEwiLCJjOndhcm5lcmJyby1BUEpXeUFHUCIsImM6ZmFjZWJvb2std0RpR25KV1YiLCJjOnNuYXBjaGF0LWhXMnJNSmZZIiwiYzp0aWt0b2stV2J5cEEzWmQiLCJjOnR3aXR0ZXIteGJERXhKUGsiLCJjOmdvb2dsZWFuYS1YTXFhZ2F3YSJdfSwicHVycG9zZXMiOnsiZW5hYmxlZCI6WyJkZXZpY2VfY2hhcmFjdGVyaXN0aWNzIiwiZ2VvbG9jYXRpb25fZGF0YSJdfSwidmVuZG9yc19saSI6eyJlbmFibGVkIjpbImdvb2dsZSJdfSwidmVyc2lvbiI6Mn0="],["click",[".privacy-cp-wall #privacy-cp-wall-accept"]],["click",["label[class=\"input-choice__label\"][for=\"CookiePurposes_1_\"]","label[class=\"input-choice__label\"][for=\"CookiePurposes_2_\"]","button.js-save[type=\"submit\"]"]],["cookie","cookiepreferences","necessary#true|marketing#false"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["click",["#cl-consent button[data-role=\"b_decline\"]"]],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"5\":false,\"6\":true}"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","MBCC","%7B%22version%22%3A1%2C%22functional%22%3Atrue%2C%22analytics%22%3Afalse%7D"],["cookie","cookiesSettings","%7B%22necessary%22%3Atrue%2C%22preferential%22%3Atrue%7D","","","reload","1"],["cookie","userConsent","%7B%22essential%22%3Atrue%2C%22analytical%22%3Afalse%2C%22preferential%22%3Atrue%7D"],["cookie","wmm-visitor_token","4cb8860d-4194-4ab5-be04-10f9a26afaa8"],["click",[".didomi-continue-without-agreeing"],"","1000"],["local","cookieNotification","{\"value\":\"1\"}"],["cookie","wpsaurus_cookie_banner_plugin","functional"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["click",["button[title=\"Accepter\"]"]],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["click",[".btns-container > button[title=\"Tilpass cookies\"]"],"","1000"],["click",["2000",".pm-main > .type-box:nth-of-type(1) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(2) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(3) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(4) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100","button.sp_choice_type_SAVE_AND_EXIT"]],["cookieAndReload","DDCookiePolicyDialog","hide","",""],["cookie","DDCookiePolicy-consent-functional","false","",""],["cookie","DDCookiePolicy-consent-tracking","false","",""],["cookie","DDCookiePolicy-consent-statistics","false","",""],["click",["span.as-oil__close-banner"]],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["local","lms_cookies","nk9jfSLYwDn7O5xP0UhgFw=="],["cookie","cookie-consent-settings","{\"necessary\":true,\"statistics\":false,\"marketing\":false,\"personalization\":true}"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","cookie-consent","{\"required\":true,\"optional\":false,\"analytics\":false}"],["cookie","OptanonConsent","groups=C1%3A1%2CC2%3A0%2CC3%3A0%2CC4%3A0%2CC5%3A0%2CC8%3A0%2CC9%3A0&hosts=H184%3A1%2CH108%3A1%2CH109%3A1%2CH36%3A1%2CH58%3A1%2CH159%3A1%2CH37%3A1%2CH112%3A1%2CH331%3A1%2CH39%3A1%2CH348%3A1%2CH67%3A1%2CH115%3A1%2CH306%3A1%2CH63%3A1%2CH117%3A1%2CH118%3A1%2CH119%3A1%2CH120%3A1%2CH121%3A1%2CH122%3A1%2CH66%3A1%2CH304%3A0%2CH338%3A0%2CH40%3A0%2CH43%3A0%2CH183%3A0%2CH60%3A0%2CH274%3A0%2CH97%3A0%2CH142%3A0%2CH48%3A0%2CH49%3A0%2CH149%3A0%2CH83%3A0%2CH38%3A0%2CH176%3A0%2CH150%3A0%2CH330%3A0%2CH85%3A0%2CH151%3A0%2CH324%3A0%2CH402%3A0%2CH272%3A0%2CH14%3A0%2CH275%3A0%2CH23%3A0%2CH41%3A0%2CH101%3A0%2CH153%3A0%2CH6%3A0%2CH283%3A0%2CH42%3A0%2CH32%3A0%2CH145%3A0%2CH15%3A0%2CH322%3A0%2CH148%3A0%2CH333%3A0%2CH104%3A0%2CH55%3A0%2CH143%3A0%2CH17%3A0%2CH18%3A0%2CH57%3A0%2CH359%3A0%2CH129%3A0","1year","","reload","1"],["click",["button.cookie-consent__accept-button"],"","2000"],["local","ccm_consent","{\"/\":{\"gen\":2,\"ucid\":\"1\",\"consent\":true,\"embeddings\":[\"1e76acf\",\"8ed8d9a\",\"b429e86\",\"f22e6ed\",\"0b25af3\",\"6079a42\"],\"created\":\"$currentDate$\",\"updated\":\"$currentDate$\",\"clickedButton\":\"acceptAll\",\"iframeConsentDomains\":[],\"tcf\":{\"p\":[],\"lip\":[],\"sf\":[],\"v\":[],\"liv\":[],\"gad\":[]},\"lang\":\"de_DE\"}}"],["cookie","euconsent-v2","CP_K6QAP_K6QAAHABBENA1EsAP_gAEPgAAAAKKtV_H__bW1r8X73aft0eY1P9_j77sQxBhfJE-4FzLvW_JwXx2ExNA36tqIKmRIEu3bBIQNlHJDUTVCgaogVryDMakWcoTNKJ6BkiFMRO2dYCF5vmwtj-QKY5vr993dx2D-t_dv83dzyz4VHn3a5_2e0WJCdA58tDfv9bROb-9IPd_58v4v0_F_rE2_eT1l_tevp7D9-ct87_XW-9_fff79Ll9-goqAWYaFRAHWBISEGgYRQIAVBWEBFAgAAABIGiAgBMGBTsDAJdYSIAQAoABggBAACjIAEAAAEACEQAQAFAgAAgECgABAAgEAgAIGAAEAFgIBAACA6BCmBBAoFgAkZkRCmBCFAkEBLZUIJAECCuEIRZ4AEAiJgoAAAAACsAAQFgsDiSQEqEggS4g2gAAIAEAghAqEEnJgACBI2WoPBE2jK0gDQ04SAAAAA.f_wACHwAAAAA"],["cookie","consentUUID","6c38740a-9fcf-4ac4-8841-f3cee0293e84_34_38"],["cookie","consentUUID","3c87ef3b-9471-4ad7-a677-1514eac62d74_34"],["cookie","consentUUID","24d18127-b8f9-4629-8d59-c8f2e5221820_34_38"],["cookie","consentUUID","1_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["click",["when-visible:button.iubenda-cs-accept-btn"],"","2000"],["set","_iub.cs.options.callback.onConsentRejected","noopFunc"],["set","_iub.cs.options.callback.onConsentFirstRejected","noopFunc"],["click",["button.iubenda-cs-close-btn"]],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["click",["#pmConsentWall .pmConsentWall-button:not([href])"],"","1000","reloadAfterClick:200"],["click",["button#cookie-onetrust-show-info"],"","900"],["click",[".save-preference-btn-handler"],"","1100"],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["cookie","pr-cookie-consent","[]"],["local","speedtestUI.Consent","{\"analytics\":false,\"bugReports\":false,\"timestamp\":\"$currentISODate$\"}"],["click",["button[title=\"AKZEPTIEREN UND WEITER\"]"],"","1000"],["click",["#cookie-preferences[style=\"display: block;\"] > .cookie-manage-buttons > a.save-cookie-settings"],"","3000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["div.decline"],"","1000"],["click",["button[data-action=\"cookie-consent#onToggleShowManager\"]"],"","900"],["click",["button[data-action=\"cookie-consent#onSaveSetting\"]"],"","1200"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["a.cmptxt_btn_no"],"","1000"],["click",["button[data-test=\"pwa-consent-layer-save-settings\"]"],"","1000]"],["click",["[target=\"_self\"][type=\"button\"][class=\"_3kalix4\"]"],"","1000"],["click",["button[type=\"button\"][class=\"_button_15feu_3\"]"],"","1000"],["click",["[target=\"_self\"][type=\"button\"][class=\"_10qqh8uq\"]"],"","1000"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","wbdLTP","68e3a742"],["click",["button.refuseAll"],"","1000"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[title=\"ACCEPT\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["replaceText","script","function lazyLoadThumb","(()=>{const click=()=>{if(typeof window.cmpmngr===\"object\"&&typeof window.cmpmngr.setConsentViaBtn===\"function\"){window.cmpmngr.setConsentViaBtn(1)}};const handler={construct:(target,thisArg,argList)=>{click();setTimeout((()=>{click()}),1e3);return Reflect.construct(target,thisArg,argList)}};window.Event=new Proxy(window.Event,handler)})();function lazyLoadThumb","sedCount","1"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["local","analytics-consent","false"],["local","analytics-consent-timestamp","$currentISODate$"],["cookie","omCookieConsent","group-1.1,group-2.0,group-3.0,dismiss"],["click",["button.textbutton--contained___YZbU6"],"","1000"],["click",["button[title=\"Agree\"]"],"","1500"],["cookie","cookiepolicy","1-1861875183477"],["click",["button[title=\"Alle ablehnen\"]"],"","1800"],["click",["a[fs-consent-element=\"deny\"]"],"","1000"],["cookie","daveConsentChoices","{\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"functionality_storage\":\"granted\",\"security_storage\":\"granted\"}"],["cookie","consent_cookie","functional%2Cnecessary","1year","","reload","1"],["click",["button[data-e2e=\"pure-accept-ads\"]"],"","1000"],["cookie","pons-pure","consent-given","","","domain",".pons.com"],["cookie","CookieConsentResult","$currentDate$"],["cookie","CMSCookieLevel","0","",""],["cookie","CookieConsentPerformance","0","",""],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["a[href=\"javascript:Didomi.setUserDisagreeToAll()\"]"],"","1000"],["click",["button.cookie-notice__button--dismiss"],"","1000"],["cookie","BRENGER_CM","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\"}"],["cookie","iwbCP","{\"Fb\":false,\"In\":false,\"Ga\":false,\"AcceptAll\":false,\"Uid\":\"1\"}"],["cookie","esch-cookie-consent","{\"necessary\":true,\"statistics\":false,\"marketing\":false}","","reload","1"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","cookie_consent","{\"cookies-necessary\":true,\"cookies-preferences\":true,\"cookies-analytical\":false,\"cookies-marketing\":false,\"cookies-other\":false}"],["click",["button.js-alert-cookie-reject"],"","1000"],["click",[".modal-actions-decline-btn"],"","2000"],["click",["a#CybotCookiebotDialogBodyButtonAcceptAll"],"","1000"],["click",["button#btn-reject-all"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","rsdperms","%7B%22ringside%22%3Afalse%2C%22googleads%22%3Afalse%2C%22facebook%22%3Afalse%2C%22read%22%3Atrue%7D"],["click",["a.cookie-consent--reject-button"],"","1000"],["cookie","cookie_preferences","{\"allow_all\":0,\"google_analytics\":0,\"accepted\":1}","","","reload","1"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["click",["button#truste-consent-required"],"","1000"],["click",["button[data-testid=\"button-core-component-Avslå\"]"],"","1000"],["cookie","cookie-agreed-version","1.0.0"],["click",["button.ot-bnr-save-handler"],"","1000"],["cookie","cookie_preferences","{\"allow\":[]}"],["click",["button.cookiesgdpr__rejectbtn"],"","1000"],["cookie","maandag-cookie-consent","{\"functional\":true,\"analytics\":false,\"advertising\":false,\"personalisation\":false,\"maccepted\":1}","","","reload","1"],["cookie","ndConsentedCookies","[%22Functional%22]"],["cookie","cookiesDisclaimerVegvisits","VegvisitsDisclaimer"],["cookie","allowNonNecessaryCookies","false","",""],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["click",["button#cb-RejectAll"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",[".dmc-accept-all"],"","1000"],["cookie","CookieConsent","mandatory"],["cookie","cookie_consent","agree_none","","","reload","1"],["cookie","cookie_preferences","[{\"type\":\"essential\",\"status\":\"on\"},{\"type\":\"statistics\",\"status\":\"off\"},{\"type\":\"performance\",\"status\":\"off\"},{\"type\":\"marketing\",\"status\":\"off\"}]","","","reload","1"],["click",["button.si-cookie-notice__button--reject"],"","1000"],["click",["button.ch2-deny-all-btn"],"","1500"],["local","cookie-consent","{\"hasConsent\":true,\"preferences\":{\"necessary\":true,\"analytics\":false,\"marketing\":false},\"timestamp\":\"$currentISODate$\"}"],["click",["span###cookies-deny-button"],"","1000"],["click",["span.cookies_rechazo"],"","1000"],["click",["button.ui-button-secondary.ui-button-secondary-wide"],"","500"],["click",["button.ui-button-primary-wide.ui-button-text-only"],"","750"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button#show-settings-button"],"","500"],["click",["button#save-settings-button"],"","750"],["click",["button#gdpr-btn-refuse-all"],"","1000"],["cookie","isUseCookie","vietnamairlines_usingCookie"],["cookie","cookie-consent","{\"functional\":false,\"marketing\":false}"],["cookie","cookie-policy-acceptance","{\"system\":true,\"default\":false,\"publicity\":false,\"analyse\":false}"],["cookie","cookie-cart-summary-v4","{\"q\":0}"],["cookie","allowCookies","{\"_ga\":false,\"_gat\":false,\"_gid\":false,\"_ga_MNGQPQ0S9L\":false,\"uvc\":false,\"__cfduid\":false}"],["click",["button#c-s-bn"],"","1000"],["click",["button#ManageCookiesButton"],"","500"],["click",["button#SaveCookiePreferencesButton"],"","750"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button.cc-deny"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a#obcookies_box_close"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["local","procookie-dismissed","$now$"],["local","procookie-services","[\"cookie_notice\"]"],["cookie","privacySettings","%7B%22cookieTypes%22%3A%7B%22performance%22%3Afalse%2C%22komfort%22%3Afalse%2C%22marketing%22%3Afalse%7D%2C%22showBanner%22%3Afalse%7D"],["click",["button#c-s-bn"],"","800"],["click",["button#s-sv-bn"],"","1000"],["cookie","gibgas","ga1%3D0"],["click",["button.js-cookies-panel-reject-all"],"","1000"],["cookie","cookie-agreed-version","2.0"],["cookie","cookie-agreed-categories","[\"necessary\",\"functional\"]"],["click",["button#btnAcceptPDPA"],"","1000"],["cookie","CMSCookieLevel","1000","",""],["cookie","CookieConsentResult","$now$"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["span[aria-label=\"dismiss cookie message\"]"],"","1000"],["click",["button.CookieBar__Button-decline"],"","600"],["click",["button.btn.btn-success"],"","750"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["click",["button.ios-modal-cookie"],"","1000"],["cookie","cookie-agreed-categories","[\"mandatory\"]"],["click",["a#CookieBoxSaveButton"],"","1000"],["click",["span[data-content=\"WEIGEREN\"]"],"","1000"],["cookie","cookieControlPrefs","[\"essential\",\"medien\"]"],["click",["div#cookiescript_reject"],"","1000"],["cookie","COOKIE_CONSENT","NECESSARY|NECESSARY.DSGVO_CONSENT|TECHNICAL|TECHNICAL.PHP_SESSION|TECHNICAL.SHOP_WARENKORB|TECHNICAL.SHOP_PAYMENT|TECHNICAL.NEWSLETTER"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["click",["button[title=\"Deny all cookies\"]"],"","1000"],["click",["button.p-button.p-privacy-settings__accept-selected-button"],"","2500"],["click",["button.ot-btn-deny"],"","1000"],["click",["button#declineButton"],"","1000"],["click",["button.cookies-overlay-dialog__save-btn"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["click",["span.macaronbtn.refuse"],"","1000"],["click",["button#ccc-notify-accept"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","consent-policy","{\"ess\":1,\"func\":0,\"anl\":0,\"adv\":0,\"dt3\":0}"],["cookie","gox_cookie_consent","websiteTranslator"],["cookie","complianceCookie","{\"necessary\":true,\"statistics\":false,\"marketing\":false}"],["cookie","vzs_consent_necessary","granted"],["click",["button#consent_wall_optout"],"","1000"],["cookie","apcAcceptedTrackingCookie3","10000001"],["click",[".layout-modal[style] .cookiemanagement .middle-center .intro .text-center .cookie-refuse"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["click",["button#myModalCookieConsentBtnContinueWithoutAccepting"],"","1000"],["cookie","GoogleAnalyticsUserConsentCookie","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","SitecoreUserConsentCookie","NoTracking"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["button.button-tertiary"],"","600"],["click",["button[class=\"focus:text-gray-500\"]"],"","1000"],["click",["button#show-settings-button"],"","650"],["click",["button#save-settings-button"],"","800"],["cookie","CookieConsent","{\"timestamp\":1,\"marketing\":false,\"personalization\":false,\"statistics\":false}"],["click",["li#sdgdpr_modal_buttons-decline"],"","1000"],["click",["button#cookieAccepted"],"","1000"],["local","consentMode","{\"functionality_storage\":\"granted\",\"security_storage\":\"granted\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"granted\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","user_allowed_save_cookie_v2","%7B%224%22%3A1%7D","1year"],["cookie","user_allowed_save_cookie","%7B%224%22%3A1%7D","1year"],["local","cookies.consent","{\"chosen\":true,\"internal\":true,\"external\":false}"],["cookie","zowie_agree_cookie_eu","basic"],["cookie","privacySettings","{\"cookieTypes\":{\"performance\":false,\"komfort\":false,\"marketing\":false},\"showBanner\":false}"],["cookie","_deCookiesConsent","[%22needed%22]"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#gr-btn-agree"],"","1000"],["click",["a#setCookieLinkIn"],"","400"],["cookie","userconsent","v2|"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","tarteaucitron","!affilae=false!googleadwordsconversion=false!googleadwordsremarketing=false!plausible=false!googletagmanager=false!recaptcha=true"],["click",["a.weigeren.active"],"","1000"],["click",["button[aria-label=\"Nur notwendige\"]"],"","1000"],["click",["button[aria-label=\"Solo necessario\"]"],"","1000"],["cookie","cookie-agreed-categories","[%22required_cookies%22]"],["click",["button.tiko-btn-primary.tiko-btn-is-small"],"","1000"],["cookie","cookieConsentGroups","{\"adConsentGranted\":false,\"adPersonalizationConsentGranted\":false,\"adUserDataConsentGranted\":false,\"analyticsConsentGranted\":false,\"functionalityConsentGranted\":true,\"personalizationConsentGranted\":false,\"securityConsentGranted\":true}"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["a.avg-btn-allow"],"","1000"],["cookie","Cetin Cookies Consent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","cookieChoices","{\"search\":\"disable\",\"weight\":\"disable\",\"geoloc\":\"enable\"}"],["click",["button#acceptCookiesTerms"],"","1000"],["click",[".in.modal .modal-dialog .modal-content .modal-footer #cc-mainpanel-btnsmain button[onclick=\"document._cookie_consentrjctll.submit()\"]"],"","1000"],["cookie","cookieConsent","{\"submitBasicData\":true,\"submitUsageStats\":false,\"submitAudienceData\":false}","","","reload","1"],["click",["button[data-testid=\"privacy-banner-decline-all-btn-desktop\"]"],"","1000"],["click",[".show.gdpr-modal .gdpr-modal-dialog .js-gdpr-modal-1 .modal-body .row .justify-content-center .js-gdpr-accept-all"],"","1000"],["cookie","GTM-PRIVACY","{\"adConsentGranted\":false,\"analyticsConsentGranted\":false,\"functionalityConsentGranted\":false,\"personalizationConsentGranted\":false,\"securityConsentGranted\":false,\"mediaConsentGranted\":false,\"expiry\":1859450273208}"],["click",["button.cookie-notification-secondary-btn"],"","1000"],["click",["div[class=\"hylo-button\"][role=\"button\"]"],"","1000"],["click",["a#emCookieBtnAccept"],"","1000"],["cookie","cc_pref","{\"approved\":[]}"],["click",["button.btn-secondary"],"","1800"],["local","cookie_policy","{\"data\":\"agreed\"}"],["click",["button[data-test=\"terms-accept-button\"]"],"","1000"],["click",["button[title=\"Ausgewählten Cookies zustimmen\"]"],"","1000"],["cookie","cookieConsentPrefs","{\"cg_essential\":1,\"cg_analytical\":0,\"cg_marketing\":0,\"expire\":182,\"secure\":1}"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["local","cookieOptions","{\"essential\":true,\"analytics\":false,\"socialMedia\":true}"],["local","cookieConsentGiven","1"],["click",["button[mode=\"primary\"]"]],["cookie","cookie-consent-v2","{\"necessary\":true,\"analytical\":false,\"marketing\":false,\"functional\":true}","1year"],["click",["#cookie-consent-button"],"","1500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","sparda.privacySettings","[\"necessary\",\"\",\"\",\"\"]"],["stopListener","click","/isTrusted.*stopImmediatePropagation/"],["click",["body > div[id] >>> #pg-modal #pg-accept-btn"]],["cookie","cookie_consent_preferences","{\"essential\":true,\"analytics\":false,\"marketing\":false}"],["cookie","user_consent","audience%3Doff%2Ctechnical%3Doff"],["click",["#cookiescript_accept"]],["cookie","userCookieConsent-15","{\"1\":true,\"2\":false,\"3\":false}"],["cookie","gds-consent-hash","0d7555b001c8bc3a6837585c5cebc0f6","1year"],["cookie","gds-consent","{\"consents\":{\"necessary\":true,\"preferences\":true,\"statistics\":false,\"marketing\":false}}","1year"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["button.button.accept"],"","2000"],["cookie","spmaiscultura-prefs","%7B%22functional%22%3Atrue%2C%22analytics%22%3Afalse%7D"],["cookie","starter-cookie-data","hasAckowledged"],["click",["a[data-cmp-purpose][aria-label=\"Svrha: Društvene mreže\"]","200","a[data-cmp-purpose][aria-label=\"Svrha: Ostalo\"]","200","a.cmpboxbtnsave"]],["click",["#usercentrics-cmp-ui >>> button.uc-deny-button"]],["click",["#BorlabsCookieBox input#checkbox-external-media","100","#BorlabsCookieBox a#CookieBoxSaveButton"]],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A1%2CC0003%3A0%2CC0004%3A0%2CC0005%3A0","","","domain","gamescom.global"],["click",["div[aria-label=\"Article content\"] > div button:has(+ div > a[href=\"/privacy-choices\"])"]],["click",[";xpath:/html/body/section[@aria-label=\"Cookie choices\"]/div[@class=\"consent-banner\"]/div[@class=\"consent-banner-actions\"]/div/button[contains(text(),\"Accept all\")]"]],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopListener","","keyCode"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","contextmenu"],["stopListener","/keydown|keyup/","keyCode"],["stopScript","console.clear"],["stopListener","keydown","disabledEvent"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopScript","nocontextmenu"],["set","document.oncontextmenu",""],["set","document.onselectstart",""],["set","document.onkeydown",""],["set","document.onmousedown",""],["set","document.onclick",""],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopOnWrite","document.onselectstart"],["stopScript","document.onselectstart"],["stopScript","document.oncopy"],["stopOnRead","alert"],["stopScript","jQuery","contextmenu"],["stopOnWrite","disableSelection"],["stopOnWrite","nocontext"],["set","nocontext","noopFunc"],["set","disableSelection","noopFunc"],["stopOnWrite","killCopy"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onkeydown"],["stopScript","jQuery","document"],["stopScript","document.oncontextmenu","document.onselectstart"],["stopListener","copy","preventDefault"],["set","console.clear","undefined"],["stopListener","/contextmenu|keydown/"],["removeText","script","preventDefault"],["stopListener","/contextmenu|copy/"],["stopOnRead","devtoolsDetector"],["cookie","intro_popup_last_hidden_at","$currentDate$"],["removeText","script","debugger"],["stopTimeout","popupScreen"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","document.oncontextmenu"],["removeText","script","contextmenu"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["answerFetch","googlesyndication"],["set","jh_disabled_options_data","null"],["session","status_of_app_redirect_half_modal_on_coordinate_list","{\"displayed\":true}"],["removeText","script","/contextmenu|oncopy/"],["removeAttribute","onselectstart","","stay"],["stopListener","/^(contextmenu|copy)$/"],["stopOnRead","getSelection"],["set","devtoolsDetector","{}"],["removeCookies","_ngViCo-SupporterPromo"],["removeAttribute","oncontextmenu|onselectstart",".lyricBody[oncontextmenu]","complete"],["removeAttribute","oncontextmenu|onselectstart","body[oncontextmenu]","complete"],["removeAttribute","oncopy|onSelectStart|oncontextmenu|style","[oncopy],[oncontextmenu]"],["set","document.onselectstart","null"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopOnRead","HTMLElement.prototype.oncontextmenu"],["stopTimeout","adsbygoogle"],["stopTimeout","AdBlocker"],["stopListener","load","adblock"],["local","vs_notice_last_shown_10","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopTimeout","ThriveGlobal"],["stopOnRead","addLink"],["stopOnRead","onbeforeunload"],["click",[".chakra-portal .chakra-modal__content-container > section.chakra-modal__content > .chakra-modal__header:has(> .chakra-stack > a[href^=\"https://www.deezer.com/payment/go.php?origin=paywall_pressure\"]) + button.chakra-modal__close-btn"]],["stopScript","document.getElementById",".ab_detected"],["stopScript","document.getElementById","block"],["stopTimeout","#advert-tracker","500"],["stopTimeout","()","3000"],["stopOnWrite","clickIE"],["stopScript","document.getElementById","undefined"],["stopOnWrite","document.oncopy"],["stopTimeout","adsBlocked"],["set","adsbygoogle","null"],["local","contextual-sign-in-modal-cool-off-hidden","$now$"],["stopTimeout","warning"],["stopScript","jQuery","ai_adb"],["stopScript","document.addEventListener"],["stopScript","document.oncontextmenu","key"],["stopScript","window.addEventListener","ctrlKey"],["stopOnWrite","initimg"],["removeAttribute","oncontextmenu|onCopy"],["stopOnRead","adBlockDetected"],["answerXhr","googlesyndication"],["stopListener","contextmenu","a"],["stopTimeout","test.remove"],["stopScript","$","offsetHeight"],["stopScript","jQuery","ai_check"],["stopTimeout","bait"],["stopListener","dragstart|keydown/"],["removeAttribute","oncontextmenu|onselectstart"],["stopTimeout","checkFeed","1000"],["set","adBlockDetected","false"],["stopTimeout","samOverlay"],["stopScript","document.addEventListener","contribute"],["removeAttribute","ondragstart|oncontextmenu"],["stopOnRead","clickNS"],["removeAttribute","onContextMenu","body"],["noBlockerFound"],["set","abp","false"],["stopScript","$",".height"],["set","document.oncontextmenu","noopFunc"],["stopListener","mouseout"],["set","ansFrontendGlobals.settings.signupWallType","undefined"],["stopOnWrite","journeyCompilerGateway"],["stopOnWrite","admrlWpJsonP"],["stopOnRead","_0x1a4c"],["removeAttribute","oncontextmenu|oncopy|onselectstart"],["stopInterval","offsetHeight"],["stopScript","document.getElementById","cookie"],["stopScript","document.oncontextmenu","nocontextmenu"],["answerXhr","gif"],["stopOnRead","contentprotector"],["stopScript","eval","replace"],["stopTimeout","devtoolIsOpening","100"],["stopTimeout","abp"],["removeAttribute","onContextmenu|onMouseDown|onSelectStart"],["stopTimeout","gnt_mol_oy"],["stopOnStack","document.createElement","admiral"],["stopScript","jQuery","userAgent"],["stopTimeout","||null"],["stopOnStack","console.clear"],["stopOnRead","googletag"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["stopInterval","/DevTools|_0x/"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopOnRead","googletag.cmd"],["stopListener","mouseout","innerHeight"],["removeText","script","fetch"],["set","pqdxwidthqt","false"],["stopListener","error","browser-plugin"],["set","topMessage","noopFunc"],["removeText","script","ab927c49cf1b"],["stopOnStack","Promise","/isEnable|isOpen/"],["stopListener","copy","clipboardData"],["stopListener","copy","linkPrefixMessage"],["stopTimeout","(!0)","8000"],["answerFetch","adsbygoogle"],["answerFetch","method:HEAD"],["stopListener","mousedown","function(t)"],["cookie","FTR_Article_PageView","2","",""],["removeText","script","/oncontextmenu|onselectstart/"],["addHtml","html","<details open style='display:none' ontoggle='(function(){     window.addEventListener(\"contextmenu\", (e) => { e.stopImmediatePropagation(); return true; }, true);     const allow = (e) => { e.stopImmediatePropagation(); return true; };     document.addEventListener(\"selectstart\", allow, true);     document.addEventListener(\"copy\", allow, true);     window.addEventListener(\"keydown\", (e) => {         if ((e.ctrlKey || e.metaKey) && (e.key === \"c\" || e.key === \"a\")) {             e.stopImmediatePropagation();         }     }, true);     document.querySelectorAll(\"*\").forEach(el => {         el.oncontextmenu = null;         el.onselectstart = null;         el.oncopy = null;         el.onkeydown = null;         el.style.userSelect = \"auto\";     }); })();'></details>"],["fastTimeout","e=>e-1"],["local","ad-warning-close-icon","pressed"]],"sites":{"donneurdecellulessouches.be":[0],"bike-onlineshop.de":[1],"dww-suchtberatung.de":[2],"gutscheine.eurothermen.at":[2],"werkenbijtrekpleister.nl":[3],"tui.no":[4],"campingdusoleil.com":[5],"hotel-la-chaumiere.com":[5],"joyella.com":[5],"restaurant-la-badiane.fr":[5],"chemocare.com":[6],"aireuropa.com":[7],"tv-trwam.pl":[8,9,10,49],"telepizza.es":[11,13,14],"oocl.com":[12],"ibuypower.com":[15],"nwslsoccer.com":[16],"gourmetfoodstore.com":[17],"bnet-internet.cz":[18,51],"britishairways.com":[19,20,21,22,23,24,25],"toni-maccaroni.de":[26],"chargenowforbusiness.com":[27],"went.at":[28],"turkishairlines.com":[29,30,32,36,37,38],"refurbished.nl":[31,34,35],"gesundheitsamt-2025.de":[33],"benvenuti.com":[39],"empathy.com":[40],"huebschundgut.de":[41],"srf.nu":[42],"app.zasta.de":[43],"latoken.com":[43],"pricewise.nl":[43],"eapvic.org":[44],"xploo.com":[45],"lesgarconsfaciles.com":[46,47,48],"medikament.sk":[46,47,48],"neviditelnepradlo.cz":[46,47,48],"silvini.de":[46,47,48],"expert.cz":[50],"giochi.it":[52],"gry.pl":[52],"spela.se":[52],"eboo.lu":[53],"radio-canada.ca":[54],"sportsmetrics.football":[55],"vyos.io":[56,911],"weatherbug.com":[57],"docs.chartbeat.com":[58],"trixonline.be":[59],"gavelo.com":[60],"hodalump-ratschkatl.de":[60],"hodalump.com":[60],"fromsmash.com":[61],"paintcare.org":[62],"ielts.co.nz":[63],"bygge-anlaegsavisen.dk":[64],"trouwenbijfletcher.nl":[65],"dotwatcher.cc":[66],"greenpandagames.com":[66],"archiwumalle.pl":[67],"united-camera.at":[68],"earlystage.pl":[69,84,227,260,277],"oxfamnovib.nl":[70,82,225],"airnewzealand.co.nz":[71],"verdis.se":[72,78,233],"kupbilecik.com":[73,131],"1028loveu.com.tw":[74],"asf.com.tw":[74],"asics.com.hk":[74],"asics.com.tw":[74],"beast-kingdom.com.tw":[74],"beldora.com.tw":[74],"benefitcosmetics.com.tw":[74],"bns.com.tw":[74],"candybox.com.tw":[74],"columbiasportswear.com.tw":[74],"concerto.com.tw":[74],"daima.asia":[74],"dettol-store.com.tw":[74],"dickies.com.tw":[74],"doga.com.tw":[74],"dr-douxi.tw":[74],"durex-store.com.tw":[74],"echome.com.hk":[74],"eding.com.tw":[74],"fairlady.com.tw":[74],"fbshop.com.tw":[74],"hh-taiwan.com.tw":[74],"iqueen.com.tw":[74],"jjfish.com.tw":[74],"jsstore.com.tw":[74],"kipling.com.tw":[74],"kuaiche.com.tw":[74],"lanew.com.tw":[74],"leejeans.com.tw":[74],"levis.com.tw":[74],"makeupforever.com.tw":[74],"mart.family.com.tw":[74],"meinlcoffee.com.tw":[74],"metroasis.com.tw":[74],"minervababy.com.tw":[74],"miss21.estore.asgroup.com.tw":[74],"miu-star.com.tw":[74],"mlb-korea.com.hk":[74],"naruko.com.tw":[74],"newweb.renoirpuzzle.com.tw":[74],"nikokids.com.tw":[74],"pandababy.com.tw":[74],"peachy.com.tw":[74],"poyabuy.com.tw":[74],"premierfood.com.hk":[74],"rachelwine.com.tw":[74],"risal.com.tw":[74],"sasa.com.hk":[74],"schiff-store.com.tw":[74],"sexylook.com.tw":[74],"sfn.com.tw":[74],"shop.3m.com.tw":[74],"shop.atunas.com.tw":[74],"shop.bosscat.com.tw":[74],"shop.conas.com.tw":[74],"shop.cosmed.com.tw":[74],"shop.coville.com.tw":[74],"shop.euyansang.com.hk":[74],"shop.kbc.com.tw":[74],"shop.kemei.com.tw":[74],"shop.kky.com.tw":[74],"shop.norns.com.tw":[74],"shop.okogreen.com.tw":[74],"shop.s3.com.tw":[74],"shop.skechers-twn.com":[74],"shop.wacoal.com.tw":[74],"shop.wumajia.com.tw":[74],"shop0315.com.tw":[74],"sky-blue.com.tw":[74],"snowpeak.com.tw":[74],"so-nice.com.tw":[74],"songbeam.com.tw":[74],"tcsb.com.tw":[74],"thenorthface.com.tw":[74],"timberland.com.tw":[74],"tokuyo.com.tw":[74],"triumphshop.com.tw":[74],"tupiens-foodie.com":[74],"tw.puma.com":[74],"vans.com.tw":[74],"vemar.com.tw":[74],"vigill.com.tw":[74],"vincentsworld.com.tw":[74],"yamazaki.com.tw":[74],"tiefenthaler-landtechnik.at":[75],"drugdiscoverynews.com":[76],"curantus.de":[77],"pubgesports.com":[79,218,224],"alter-meierhof.de":[80,186,248],"planetepluscanada.com":[80,271],"lottehotel.com":[81,100,219,249,293],"bammusic.com":[83,247,252],"ggsport.live":[85],"leguidedufromage.com":[86,297],"karriere-hamburg.de":[87],"lokalplus.nrw":[87],"diebayerische.de":[88,146],"bitcoinsuisse.com":[89,90,91],"my-rise.com":[92],"przegladpiaseczynski.pl":[93,761],"todays-golfer.com":[94,95,96],"paychex.com":[97],"cleantechnica.com":[98],"green-24.de":[99],"intermedicom-gmbh.jimdosite.com":[101,103],"jumpropeberlin.com":[101,102,104,105,374,375,376,377],"ibomair.com":[106],"openfoam.org":[106],"raypa.com":[106],"praxisplan.at":[107,296],"icould.com":[108,396],"computerbase.de":[109,390,723],"wifiwien.at":[110],"netgem.com":[111,112],"2da.nl":[113],"hkvastgoed.nl":[113],"doz.pl":[114,115],"kastner-oehler.ch":[116],"gigasport.ch":[117],"mydashboard.getlivesmart.com":[118],"krav-maga-online.de":[119],"adidas.co.ma":[120],"sicherheitstraining24.de":[121],"hotelborgia.com":[122,124],"international.kk.dk":[123,628,629],"1und1.net":[123,579,640],"universalgeneve.com":[123,579,693],"candy-store.cz":[125],"graffitiburger.nemtakeaway.dk":[126],"isarradweg.de":[127,635,636],"moviepass.com":[128,657],"flyingblue.com":[129],"uizard.io":[130],"campusbrno.cz":[132,133,134],"johannische-kirche.org":[135,300],"graybar.com":[136],"hainaut-caravaning.be":[137],"brandners-homestyle.de":[138],"cklenk.de":[138],"deep-shine.de":[138],"delker-optik.de":[138],"gladiator-fightwear.com":[138],"heidegrill.com":[138],"imping-confiserie.de":[138],"massivart.de":[138],"seemueller.com":[138],"shelly-shop.at":[138],"weicon.com":[138],"zaero-design.de":[138],"mythicalgames.com":[139],"ford.nl":[140],"paizo.com":[141],"samag-mt.com":[142,145],"saleor.io":[143],"br-dge.to":[144,695],"purspot.com":[145],"poum-tchak-drum.ch":[147],"giuseppezanotti.com":[148,149,150],"marbles.com":[151],"vandemoortel.de":[152],"banco.bradesco":[153,154,155,244],"cinemarkca.com":[156],"medtube.es":[157],"assura.ch":[158],"fish.shimano.com":[159,160,161],"alifragis.com.gr":[162],"tobroco-giant.com":[163,164],"xhamsterlive.com":[165],"xhdate.world":[165,889],"larian.com":[166,171],"linmot.com":[166],"vcl.li":[167],"sp32bb.pl":[168],"gambling-affiliation.com":[169],"hiermitherz.de":[170],"finimize.com":[172],"colourbox.com":[173],"entail.ai":[174],"ol-webshop.com":[175],"bialettikave.hu":[176,179,181],"pumatools.hu":[177],"bonduelle.ru":[178],"cursoemvideo.com":[180],"kaluga.hh.ru":[182],"novgorod.hh.ru":[182],"rating.hh.ru":[182],"school.hh.ru":[182],"spb.hh.ru":[182],"meteovesti.ru":[183],"onlyoffice.com":[184],"karofilm.ru":[185],"resonate.coop":[187],"oneal.eu":[188],"tryhackme.com":[189,728],"asko.com":[190],"apyhub.com":[191],"ksaexpo2025.sa":[191],"swissboardforum.ch":[192,193,194],"bitburger.com":[195],"huisartsenpraktijkdoorn.nl":[196],"sliplane.io":[197],"buidlbox.io":[198],"waves.is":[199],"varaderey.es":[200],"barefootsport.co.nz":[201],"parking.praha.eu":[202],"shop.kurhessen-therme.de":[203],"la31devalladolid.com":[204,245],"colegiolamagdalena.clickedu.eu":[205],"gramatica-alemana.es":[206],"twenga.de":[207],"canalpluskuchnia.pl":[208,209],"data-media.gr":[210],"foliamalacologica.com":[211],"camping-car-plus.com":[212],"einfach-einreichen.de":[213,214,215],"messer-lagerverkauf.de":[216],"octavio-shop.com":[216],"epp.eu":[217,259],"rshare.library.torontomu.ca":[220,221],"freemans.com":[222],"forbesafrica.com":[223],"booking.weisse-flotte.de":[226,258,288],"phish-test.de":[228],"solidaris-wallonie.be":[229],"ford-hartmann-rastatt.de":[230],"ford-ludewig-delligsen.de":[230],"ford-maiwald-linsengericht.de":[230],"ford-nuding-remshalden.de":[230],"ford-rennig.de":[230],"ford-wieland-hasbergen.de":[230],"shopilya.com":[231],"korona.by":[232],"cmlink.com":[234],"rog-forum.asus.com":[235,238],"asus.com.cn":[236,240],"zentalk.asus.com":[236,240],"asus.com":[237,239],"iticket.co.nz":[241],"jobtoday.com":[242],"mcdonaldsneighbourhood.co.nz":[243],"kafijasdraugs.lv":[246],"kyoceradocumentsolutions.eu":[250,404,405],"mycall.no":[251],"mubi.com":[253],"fina.hr":[254],"jgl.hr":[254],"adidas.ch":[255],"adidas.co.nz":[255],"adidas.co.th":[255],"adidas.com":[255],"adidas.pe":[255],"oxfordonlineenglish.com":[256],"oxide.computer":[257],"petenkoiratarvike.com":[261,660],"verfwebwinkel.be":[262],"dajanarodriguez.cz":[263],"ytcomment.kmcat.uk":[264],"harry-gerlach.de":[265],"wwnorton.com":[266],"y8.com":[267],"pricespy.co.nz":[268],"anafaustinoatelier.com":[269],"puma.com":[270],"soell.gv.at":[272],"arzl-pitztal.gv.at":[273],"breitenwang.gv.at":[273],"deutsch-wagram.gv.at":[273],"frick-geraetebau.de":[273],"fritzens.gv.at":[273],"inzing.gv.at":[273],"klosterneuburg.at":[273],"lenzing.ooe.gv.at":[273],"marchtrenk.gv.at":[273],"mariaenzersdorf.gv.at":[273],"matrei-osttirol.gv.at":[273],"mattighofen.at":[273],"neustift-stubaital.gv.at":[273],"reutte.at":[273],"schwechat.gv.at":[273],"st-ulrich-steyr.ooe.gv.at":[273],"wipptal.org":[273],"wolkenstein.eu":[273],"zirl.gv.at":[273],"polsatboxgo.pl":[274,275],"rt.com":[276],"crazy-factory.com":[278],"handelsbanken.no":[279],"sportvision.rs":[280],"nike.com":[281,568],"wattoo.no":[282],"strkng.com":[283],"thinkingaustralia.com":[284],"autos.suzuki.com.mx":[285],"freizeitbad-greifswald.de":[286],"posterstore.ae":[287],"posterstore.fr":[287],"posterstore.ie":[287],"posterstore.nz":[287],"posterstore.pl":[287],"sysdream.com":[289],"finewoodworking.com":[290,291,292],"cosel-portal.com":[294],"top-yp.de":[295],"max.co.nz":[298],"goindex.lt":[299],"shopbuddies.de":[301,302],"xm.com":[303,304,305,306,307],"embedplus.com":[308],"altraeta.it":[309],"atalmedial.nl":[309],"chiashake.eu":[309],"cosasdesalud.es":[309],"deh.mt":[309],"eci.ie":[309],"flickr.org":[309,310,311,312,313,314],"frag-machiavelli.de":[309],"javea.com":[309],"lbms.cz":[309],"magnet4blogging.net":[309],"mesterslagteren.dk":[309],"timhortons.co.th":[309,310,311,312,313,314],"diylifetech.com":[315],"fanfare.pub":[315],"medium.com":[315],"popmart.com":[316],"changelly.com":[317],"mobilelegends.com":[318],"35.ru":[319],"59.ru":[319],"60.ru":[319],"72.ru":[319],"chita.ru":[319],"mgorsk.ru":[319],"msk1.ru":[319],"ngs22.ru":[319],"nn.ru":[319],"tolyatty.ru":[319],"v1.ru":[319],"vladivostok1.ru":[319],"ytj.fi":[320,329,330],"saamexe.com":[321,369],"garageproject.co.nz":[322],"helloatmos.app":[323],"canela.tv":[324],"baselime.io":[325],"tass.ru":[326],"cua.ai":[327],"intunedhq.com":[328],"ajanvaraus.idealinspect.fi":[331],"foodvessel.com":[332],"notthebee.com":[333,742,743],"i-fundusze.pl":[334],"maximumtest.ru":[335],"esto.eu":[336],"vibeslist.ai":[337],"happiful.com":[338],"tailed.ca":[338],"polar.sh":[339],"ketogo.app":[340],"iqoption.com":[341],"librinova.com":[342],"duty.travel.cl":[343],"jimdosite.com":[344],"zimaspace.com":[345],"kick.com":[346,439],"autoride.sk":[347,348,349],"realme.com":[350],"codedead.com":[351],"bennettrogers.mysight.uk":[352],"jito.network":[353],"thehub21.com":[354],"shop.ba.com":[355,356],"dvx.pe":[357,358],"planner.kaboodle.co.nz":[359],"makerz.me":[360],"zeta-ai.io":[361],"springmerchant.com":[362],"pixeden.com":[363],"venom.foundation":[364],"veed.io":[365],"bw.vdk.de":[366,367,368],"warnerbros.com":[370],"download.mokeedev.com":[371],"titantv.com":[371],"worldpopulationreview.com":[371],"scholpp.it":[372],"alsina.com":[373],"bettenconcept.com":[373],"blackpoolairport.com":[373],"mitarbeiter-app.de":[373],"weetabix.fr":[373],"weetabix.pt":[373],"emmi-good-day.com":[378],"puzzleyou.ch":[379],"howstuffworks.com":[380],"eninternetgratis.com":[381],"farmer.pl":[382],"vadhander.hogakusten.com":[383,427],"stewes.de":[384],"pracuj.pl":[385,386,387,388,389],"konsument.at":[391],"verbraucherrecht.at":[391],"floraluxbree.be":[392],"johnlewis.com":[393,394],"buehler-segelfreunde.de":[395],"haus-bergbluemle.de":[395],"hoermann-kleinwalsertal.de":[395],"oberstdorf.de":[395],"hobbyhall.fi":[397,398],"stadtreporter.de":[399],"agilox.net":[400],"rittmeisterdestille.de":[400],"aachen50plus.de":[401],"accace.hu":[401],"accace.ro":[401],"aeotec.com":[401],"alquilerordenadores.com":[401],"asfour.ch":[401],"base-chat.de":[401],"basta.berlin":[401],"bilderberg-bellevue-dresden.de":[401],"bitreporter.de":[401],"blog.ipc-computer.de":[401],"blu-ray-rezensionen.net":[401],"boeser-chinese.de":[401],"brancaia.com":[401],"compari.net":[401],"createchange.me":[401],"die-werbeschmiede.de":[401],"do.de":[401],"drhorvath.de":[401],"edr-software.com":[401],"ejwleo.de":[401],"euranetplus.de":[401],"foto-shooting.ch":[401],"frickeldave.de":[401],"gaming-pc.net":[401],"grafische-visualisierung.de":[401],"igvm.de":[401],"ilonpolku.fi":[401],"industriemedien.at":[401],"istaf-indoor.de":[401],"juwelier-dringo.de":[401],"kieruneknorwegia.pl":[401],"kjr-pi.de":[401],"klangmassage-moser.de":[401],"lichtempfindlich.org":[401],"locafrique-sf.com":[401],"louisreynier.com":[401],"medit.com":[401],"mikanews.de":[401],"move-ment.at":[401],"naku.at":[401],"picockpit.com":[401],"prodopa.de":[401],"roemermann.com":[401],"saunahuus.de":[401],"smorfianapoletanaweb.it":[401],"splendid-internet.de":[401],"stw-langenfeld.de":[401],"swg-chemnitz.de":[401],"teilzeitreisender.de":[401],"therapiewerk-io.de":[401],"tiermasseur-mannsberger.at":[401],"tiesse.com":[401],"tsg6209weinheim.de":[401],"verstehepferde.de":[401],"vitalplus.com":[401],"webfactory-i4.de":[401],"windowspower.de":[401],"wp-ninjas.de":[401],"wrestling-point.de":[401],"zur-glocke.com":[401],"amway-latvia.com":[402,403],"yle.fi":[406,407,687],"autodude.fi":[408],"hyperoptic.com":[409],"bing.com":[410],"x-kom.pl":[411],"berlingske.dk":[412],"hoyavision.com":[412],"vn.at":[412],"schauspiel.koeln":[413],"chatreplay.stream":[414],"fplstatistics.com":[415],"sams.com.mx":[416],"oeamtc.at":[417],"cc.com":[418],"paixnidiaxl.gr":[418,465,466],"resursbank.fi":[419],"m2o.it":[420],"consent-manager.ft.com":[421,422,424],"ft.com":[423,901],"what3words.com":[425],"bundespolizei.de":[426],"arena.pl":[428],"deal.by":[429],"zwenkwielen.net":[430],"springernature.com":[431],"iskon.hr":[432,433,434],"mediaworld.it":[435],"milwaukeetool.eu":[436,497],"gamescom.global":[436,741],"valumart.ca":[436,482],"webnode.com":[437],"lilly.com":[438],"filehippo.de":[440],"trafino.fi":[441],"kleinanzeigen.de":[442,443],"vaasaevl.fi":[444],"vaasansuomalainenseurakunta.fi":[444],"diamantrad.com":[445],"redact.dev":[446],"pinterest.com":[447],"rainews.it":[448,489],"lingvanex.com":[449],"aistudio.xiaomimimo.com":[450],"platoapp.com":[451],"avladies.de":[452],"badeladies.de":[452],"escorts24.de":[452],"kollegin.de":[452],"wired.com":[453,870],"lippu.fi":[454,455,456,471],"starcart.com":[457],"digitalfoundry.net":[458],"egx.net":[458],"eurogamer.it":[458],"wetter.at":[458],"officiallondontheatre.com":[459],"jeuxvideo.com":[460,461,493],"gazzetta.it":[462],"tennisassa.fi":[463],"saniweb.nl":[464],"highlights.legaseriea.it":[467],"s4home.pl":[468],"bednarek.sklep.pl":[469],"audioforum-berlin.de":[470],"bnn.de":[471],"burda.com":[472],"microbit.org":[473],"lekarnaave.cz":[474],"lekarnalemon.cz":[474],"trezor.io":[475],"mafu.de":[476],"auto.it":[477],"foodvisor.io":[477],"linfo.re":[477],"largus.fr":[477],"mondialtissus.fr":[477],"oscaro.com":[477],"login.flex.paychex.com":[478],"advalvas.vu.nl":[479],"houstonchronicle.com":[480],"consent.capital.fr":[481],"consent.programme.tv":[481],"cmp.vg.no":[483,484],"butterflyshop.dk":[485,486,487,488],"gld.nl":[490],"luminousindia.com":[491],"omniaracing.net":[492],"cmp.stylebook.de":[494],"consent.finanzen.at":[494],"consent.up.welt.de":[494],"3addedminutes.com":[495],"white.market":[496],"linkedin.com":[498,840],"eurobaustoff.com":[499],"index.hr":[500],"welt.de":[501],"sport1.de":[502],"likehifi.de":[503],"omniekonomi.se":[504],"vg.no":[504],"cdt.ch":[505],"moto.it":[506],"ilsecoloxix.it":[507,508,509],"consent.watson.de":[510],"20minutes.fr":[511],"abc.es":[511],"antena3.com":[511,761],"atresmediapublicidad.com":[511],"autopista.es":[511],"bonduelle.it":[511],"elespanol.com":[511],"elpais.com":[511,513],"elperiodicodearagon.com":[511],"flooxernow.com":[511],"lanouvellerepublique.fr":[511],"larazon.es":[511],"localeyes.dk":[511],"lotoquebec.com":[511],"m6.fr":[511],"metronieuws.nl":[511],"numerama.com":[511,544],"portail.lotoquebec.com":[511],"sfgame.net":[511],"funradio.fr":[512],"lexpress.fr":[512],"dhnet.be":[512],"jeanmarcmorandini.com":[512,560],"futurezone.at":[512],"ryobitools.eu":[514,515],"allarts.org":[516],"badgeland.dk":[517],"speedtest.vodafone.de":[518],"consentv2.sport1.de":[519],"my.avnet.com":[520],"mineralstech.com":[521],"tui.com":[522],"morele.net":[523,524],"cmp.bunte.de":[525],"ilmeteo.net":[526],"stagatha-fachklinik.de":[527],"tarife.mediamarkt.de":[527],"tickets.milanocortina2026.org":[527],"saturn.de":[528],"eltiempo.es":[529,530],"otempo.pt":[531],"cmp-sp.ln-online.de":[532],"gnz.de":[532],"landeszeitung.de":[532],"tah.de":[532],"golfdigest.com":[533,884],"agglo-valais-central.ch":[534],"hsbcinnovationbanking.com":[535],"cmpv2.likehifi.de":[536],"vol.at":[537],"aedt.de":[537],"play3.de":[538],"drafthouse.com":[539],"eurosport.fr":[539],"flashscore.fr":[539],"foodandwine.com":[539],"hellenicbank.com":[539],"menshealth.com":[539],"panasonic.com":[539],"pringles.com":[539],"telenet.be":[539],"otter.ai":[540],"bestblurays.com":[541,542],"marktforschung.de":[543],"cmp.todays-golfer.com":[545],"ivass.it":[546,588],"central-bb.de":[547],"getroots.app":[548],"dave.com":[549],"nordnet.fi":[550],"pons.com":[551,552],"krungsriasset.com":[553,554,555],"cyprus-mail.com":[556,557],"kontinenzzentrum.ch":[558],"francebleu.fr":[559],"giphy.com":[559],"inpost.pl":[559],"information.tv5monde.com":[559],"taxfix.de":[559],"bruendl.at":[561],"brenger.nl":[562],"pronutrition.it":[563],"escherinhetpaleis.nl":[564],"baseendpoint.gala.de":[565],"cmp-sp.handelsblatt.com":[565],"mikolow.geoportal-krajowy.pl":[566],"wallester.com":[567],"dskdirect.bg":[569],"northcoast.com":[570],"makro.es":[571],"makro.nl":[571],"metro.bg":[571],"metro.ro":[571],"metro.hu":[572],"ringside.ai":[573],"akkushop-b2b.de":[574],"ir.ung.edu":[575],"escarpe.it":[576],"zapatos.es":[576],"one4all.ie":[577],"wideroe.no":[578,674],"kijk.nl":[580],"bandcamp.com":[581],"bbvauk.com":[582],"maandag.com":[583],"netze-bw.de":[584],"vegvisits.com":[585,586],"slankmetlinda.nl":[587],"choircompany.nl":[587],"enluse.com":[587],"eurogrow.es":[589],"topnatur.eu":[589],"whufc.com":[589],"daruk-emelok.hu":[590],"dsj.de":[591],"warta.pl":[591],"ter-as.com":[591],"terchemicals.com":[591],"naturesfinest.pt":[592],"audioboom.com":[593],"makelaarsland.nl":[594],"sapien.io":[595],"tradedoubler.com":[595],"parkingbase.com":[596],"caixabank.com":[597],"multioferta.es":[598],"testwise.com":[599,600],"marin-milou.com":[601],"dare2tri.com":[601],"uonetplus.vulcan.net.pl":[602,603],"deezer.com":[604,829,830,854],"vietnamairlines.com":[605],"elekta.com":[606],"leroymerlin.ro":[607,608],"neplp.lv":[609],"forbo.com":[610],"tempcover.com":[611,612],"piecesauto.fr":[613,906],"grabo-balloons.com":[614],"trapiantofegato.it":[614],"maharishistore.com":[615],"serica-watches.com":[616],"proteinbolaget.se":[617],"mfr-chessy.fr":[618],"ib-hansmeier.de":[619],"berghof-systems.cz":[620],"sirenipismasvateho.cz":[620],"ebz-business-school.de":[621,622],"mazda-autohaus-grasdanner-holzkirchen.de":[623],"purequeen.pl":[624,625],"gibgas.de":[626],"psgaz.pl":[627],"centralthe1card.com":[630,631,632],"edeka.de":[633],"group.vig":[633],"bstrongoutlet.pt":[634],"oleus.com":[637],"hq-germany.com":[638],"smythstoys.com":[639],"cigarjournal.com":[641],"wefashion.com":[642],"online.munzinger.de":[643],"carefully.be":[644],"kosta.at":[645],"monservicechauffage.fr":[646],"mesto.de":[647],"blackforest-still.de":[648],"rajarani.de":[649],"whiteaway.se":[650],"medimax.de":[651],"readspeaker.com":[652],"ibistallinncenter.ee":[653],"insights.com":[654],"coastfashion.com":[655,656],"hitchcoq.de":[658],"hitchcoq.order.app.hd.digital":[659],"blacksim.de":[661],"unlimited24.de":[661],"winsim.de":[661],"yourfone.de":[661],"allround-pc.com":[662],"bbg.gv.at":[663],"atvidabergsspb.se":[664],"tjustbanken.se":[664],"orustsparbank.se":[664],"norrbarke-sparbank.se":[664],"markarydssparbank.se":[664],"sparbankentanum.se":[664],"sparbanken.se":[664],"halsinglandssparbank.se":[664],"plan-interactif.com":[665],"moismoliere.com":[666],"parliament.scot":[667,668],"nettikaluste.fi":[669],"koempf24.ch":[670,671],"wolff-finnhaus-shop.de":[670,671],"vulcan.net.pl":[672,673],"partenamut.be":[675],"unicredit.it":[676],"tavaratalohurrikaani.fi":[677,678,679],"versteigerungspool.de":[680],"zowie.benq.eu":[681],"schusterautomobile.de":[682],"maximehotellisbon.com":[683],"movimentoofficinedelsud.it":[684],"micropigmentacioncapilarbcn.com":[684],"administradorfincasblog.com":[684],"virgendefatima.es":[684],"abantos.es":[684],"eiglaw.com":[684],"fisiolistic.com":[684],"rmf24.pl":[685],"triblive.com":[686],"oth-regensburg.de":[688],"captainverify.com":[689],"winparts.be":[690],"chronext.at":[691],"chronext.it":[692],"tiko.pt":[694],"account.bhvr.com":[696],"playseatstore.com":[697],"cetin.cz":[698],"cocote.com":[699],"iberiaexpress.com":[700],"pharmastar.it":[701],"honeygain.com":[702],"kobo.com":[703],"zoxs.de":[704],"waven-game.com":[705],"earpros.com":[706],"berlin-buehnen.de":[707],"educa2.madrid.org":[708],"konstnarsnamnden.se":[709],"volkswagen-newsroom.com":[710],"zipair.net":[711],"tidal.com":[712],"knax.de":[713],"antwerpdiamonds.direct":[714],"17bankow.com":[715,716,717,718],"kazimierzdolny.pl":[715,716,717,718],"vpolshchi.pl":[715,716,717,718],"autokult.pl":[715,716,717,718],"polygamia.pl":[715,716,717,718],"autocentrum.pl":[715,716,717,718],"homebook.pl":[715,716,717,718],"jastrzabpost.pl":[715,716,717,718],"fotoblogia.pl":[715,716,717,718],"finansowysupermarket.pl":[715,716,717,718],"so-magazyn.pl":[715,716,717,718],"wpartner.pl":[716,717,718],"5mindlazdrowia.pl":[716,717,718],"lahella.fi":[719,720],"vide-greniers.org":[721],"kkjmk.net":[722],"aachener-bank.de":[724],"bergische-volksbank.de":[724],"bruehlerbank.de":[724],"deine-volksbank.de":[724],"heidelberger-volksbank.de":[724],"hermsdorfer-kreuz.de":[724],"kieler-volksbank.de":[724],"raiba-buett-gauk.de":[724],"raiba-bw.de":[724],"raiba-floss.de":[724],"raiba-gilching.de":[724],"raiba-mittenwald.de":[724],"raiba-welling.de":[724],"raibawiesedermeer.de":[724],"raiffeisenbank-kaiserstuhl.de":[724],"raiffeisenbank-sinzing.dee":[724],"rb-burgstaedt.de":[724],"rb-deggendorf.de":[724],"rb-knobi.de":[724],"rb-nr.de":[724],"rb-wila.de":[724],"rbbs.de":[724],"rbbutjadingenabbehausen.de":[724],"rbmehring-leiwen.de":[724],"rbpn.de":[724],"rvboderspree.de":[724],"vb-abi.de":[724],"vb-bo.de":[724],"vb-delitzsch.de":[724],"vb-emstal.de":[724],"vb-flein-talheim.de":[724],"vb-hohenlimburg.de":[724],"vb-marl-recklinghausen.de":[724],"vb-niers.de":[724],"vb-oberberg.de":[724],"vb-ruhrmitte.de":[724],"vb-selm-bork.de":[724],"vb-ueberherrn.de":[724],"vbeutin.de":[724],"vbfoa.de":[724],"vbimharz.de":[724],"vbkrefeld.de":[724],"voba-breisgau-nord.de":[724],"voba-msw.de":[724],"voba-ober-moerlen.de":[724],"voba-rheinboellen.de":[724],"voba-seligenstadt.de":[724],"volksbank-baumberge.de":[724],"volksbank-boenen.de":[724],"volksbank-breisgau-markgraeflerland.de":[724],"volksbank-chemnitz.de":[724],"volksbank-demmin.de":[724],"volksbank-emstek-essen-cappeln.de":[724],"volksbank-erft.de":[724],"volksbank-hochrhein.de":[724],"volksbank-immenstadt.de":[724],"volksbank-koeln-bonn.de":[724],"volksbank-kurpfalz.de":[724],"volksbank-ueberlingen.de":[724],"vr-bank-mr.de":[724],"vr-internet.de":[724],"vr-mio.de":[724],"vr-plus.de":[724],"vr-werdenfels.de":[724],"vr.de":[724],"vrb-uckermark-randow.de":[724],"vrbank-alsheim.de":[724],"vrbank-augsburg-ostallgaeu.de":[724],"vrbank-eg.de":[724],"vrbank-hg.de":[724],"vrbank-lahndill.de":[724],"vrbank-mw.de":[724],"vrbank-westkueste.de":[724],"vrbankfulda.de":[724],"vrbanklm.de":[724],"vrbankmecklenburg.de":[724],"vrbfw.de":[724],"vrbsaale-unstrut.de":[724],"vrkt.de":[724],"hausbank.de":[724],"psd-braunschweig.de":[724],"psd-nuernberg.de":[724],"psdbank-ht.de":[724],"sparda.de":[725],"myprivacy.dpgmedia.be":[726,727],"arte.tv":[729],"hellozdrowie.pl":[730],"bwelcome.hr.bnpparibas":[731],"gorans.fi":[732,733],"oponylider.pl":[734],"rehviliider.ee":[734],"camaramar.com":[735],"spmaiscultura.prefeitura.sp.gov.br":[736],"boostmusic.com":[737],"hrt.hr":[738],"hornbach.ro":[739],"nv-allesbestens.de":[740],"reflectim.fr":[744,776],"sdelatotoplenie.ru":[744,777],"blasianluvforever.com":[744,745],"ktm2day.com":[744],"limametti.com":[744],"otakukan.com":[744],"uptimeside.webnode.gr":[744],"theaircurrent.com":[744,747,760,797,798,799,800,801],"piklodz.pl":[744,797,798,799],"counciloflove.com":[744,797,798,799],"tinyhouse-baluchon.fr":[744],"fmhikayeleri.com":[744],"otakudesu.org":[744,845],"androidmakale.com":[744],"mongri.net":[744,813],"dassen-azara4.com":[744],"audioreview.m1001.coreserver.jp":[744,747],"eduardo-monica.com":[744],"bpcj.or.jp":[744],"urbanbrush.net":[744],"iovivoatenerife.it":[745,749],"chessimprover.com":[745,766,775],"naijagists.com":[745],"experciencia.com":[745],"renditepassive.net":[746,758,768,769,770,771,772],"selfstudyhistory.com":[746,753,775,779,855],"celebzcircle.com":[747,760],"javsubtitle.co":[747,760],"clockks.com":[747,760],"programasvirtualespc.net":[747,760],"kaystls.site":[747,760],"sinhasannews.com":[747,760],"nusantararom.org":[748,761,877],"payeer-gift.ru":[749],"viafarmaciaonline.it":[749],"gaypornmasters.com":[749],"quicksleeper.pl":[749],"virpe.com":[749,774],"ahzaa.net":[749],"wjx.top":[749,751,872],"djelfa.info":[750,766,774],"dailynewsview.com":[751,776],"accgroup.vn":[752,761],"lazytranslations.com":[753,754],"ultraten.net":[755,761],"up4stream.com":[755,795,814],"sabishiidesu.com":[755,766],"utamap.com":[756],"lifestory.hu":[756],"evz.ro":[757],"urochsunloath.com":[759,764],"monorhinouscassaba.com":[759,764],"fittingcentermondaysunday.com":[759,764],"voeun-block.net":[759,764],"webcamromania.ro":[759],"voe-unblock.com":[761,762,763],"mio.to":[761],"bysezejataos.com":[761,821],"antena1.live":[761],"rdslive.net":[761],"ontvtime.ru":[761],"taxo-acc.pl":[761],"dddance.party":[761],"ds2play.com":[761,789],"vide0.net":[761,789],"thenekodark.com":[761],"polyvsp.ru":[761],"ananweb.jp":[761],"pashplus.jp":[761],"turbo1.co":[761],"mangaschan.net":[761],"tastingtable.com":[765],"thedailymeal.com":[765],"esaral.com":[766],"englishlands.net":[766],"samurai.wordoco.com":[767],"lunas.pro":[773],"kangmartho.com":[776],"live.b-c-e.us":[778],"repack-games.com":[779],"sqlserveregitimleri.com":[779],"booksmedicos.org":[780,786],"republicadecuritiba.net":[781],"ideapod.com":[782,783],"apornstories.com":[784,785],"npnews24.com":[787],"sweetslyrics.com":[788],"kmo.to":[789],"thotsbay.tv":[790,805],"googleapis.com.do":[790,908],"warungkomik.com":[791],"zhihu.com":[792],"rubystm.com":[793],"microsoftsecurityinsights.com":[794],"ilovetoplay.xyz":[795],"thizissam.in":[796],"aventurainromania.ro":[802],"japanesewithtomo.com":[803],"ate60vs7zcjhsjo5qgv8.com":[804],"moviesapi.club":[805],"voedingswaardetabel.nl":[806,819],"textcleaner.net":[807],"tv.bdix.app":[808],"wear.jp":[809],"ofertecatalog.ro":[810,811],"livetennis.it":[811],"s0urce.io":[812],"9tsu.vip":[814],"newgrounds.com":[815],"utaten.com":[816],"okuhanako.net":[817],"kashinavi.com":[818],"adult-tv-channels.com":[820],"blacktv.top":[820],"boomboxradio.ru":[820],"eurotvsport1.ru":[820],"live.domatv.net":[820],"guljaj.com":[820],"nsk-tv.narod.ru":[820],"ontvtime-tv.top":[820],"telek.online":[820],"viks.tv":[820],"yootv.online":[820],"iplayerhls.com":[820],"tides.net":[822],"watson.de":[823],"magesyrevolution.com":[824],"vaughn.live":[825],"addictinggames.com":[826],"plan.livefpl.net":[826],"pocketgamer.com":[826],"poe-vault.com":[826],"99bitcoins.com":[827],"emol.com":[828],"cathouseonthekings.com":[831],"worldscientific.com":[832],"bucketpages.com":[833],"steptalk.org":[834],"calorielijst.nl":[835],"space-engineers.de":[836],"aicesu.cn":[837],"curbed.com":[838],"bdcraft.net":[839],"turbolab.it":[841],"lesmoutonsenrages.fr":[842],"canondrivers.org":[843,844],"ryuryuko.blog90.fc2.com":[846,847],"poedb.tw":[848],"nsmb.com":[849],"x-news.pl":[850],"underconsideration.com":[851],"auto-treff.com":[852],"hearthstone-decks.net":[853],"tohkaishimpo.com":[856],"affiliate.fc2.com":[857],"4x4earth.com":[858,859],"wikihow.com":[860],"kanjukulive.com":[861],"2219.net":[862],"radichubu.jp":[863],"nightpoint.io":[864],"longecity.org":[865],"moneyguru.co":[866],"szkolawohyn.pl":[867],"1mg.com":[868],"quora.com":[869],"theblaze.com":[871],"30edu.com.cn":[873],"menrec.com":[874],"developpez.com":[875],"brooklyneagle.com":[876],"yhocdata.com":[878],"grandoldteam.com":[879],"moviepl.xyz":[880],"leekduck.com":[881],"tunegate.me":[882],"amestrib.com":[883],"app.com":[883],"capecodtimes.com":[883],"clarionledger.com":[883],"demingheadlight.com":[883],"democratandchronicle.com":[883],"dispatch.com":[883],"fayobserver.com":[883],"goerie.com":[883],"greatfallstribune.com":[883],"jdnews.com":[883],"knoxnews.com":[883],"lancastereaglegazette.com":[883],"lincolncourier.com":[883],"mansfieldnewsjournal.com":[883],"newportri.com":[883],"newschief.com":[883],"newsleader.com":[883],"njherald.com":[883],"palmbeachpost.com":[883],"patriotledger.com":[883],"record-courier.com":[883],"registerguard.com":[883],"sheboyganpress.com":[883],"shreveporttimes.com":[883],"swtimes.com":[883],"the-daily-record.com":[883],"therecordherald.com":[883],"thetimesherald.com":[883],"hidemywp.co":[885],"vidplay.site":[886,887],"edn.com":[888],"lgbtqnation.com":[888],"mangainn.net":[888],"colourxh.site":[889],"xhplanet1.com":[889],"movie4kto.net":[890],"androidpolice.com":[891,892],"gamerant.com":[891,892],"nypost.com":[893],"wtsp.com":[894],"cheersandgears.com":[895],"how-to-pc.info":[896],"programming-link.info":[896],"lowcygier.pl":[897],"hitokageproduction.com":[898],"puzzle-loop.com":[899],"puzzle-chess.com":[899],"puzzle-norinori.com":[899],"puzzle-minesweeper.com":[899],"puzzle-kakuro.com":[899],"puzzle-light-up.com":[899],"puzzle-shikaku.com":[899],"puzzle-dominosa.com":[899],"embtaku.pro":[900],"kentucky.com":[902],"wishflix.cc":[903],"omnisets.com":[904],"globalairportconcierge.com":[905],"cyclingnews.com":[907],"fourfourtwo.com":[907],"tomshardware.com":[907],"wallpaper.com":[907],"whathifi.com":[907],"whowhatwear.com":[907],"dozaanimata.net":[909],"readcomicsonline.lol":[910]},"not":{}});
