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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["set","cicc.cookie_cat_statistic","true"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","no-scroll","body","stay"],["removeClass","unreadable-display","","stay"],["set","cookie_alert_overlay","noopFunc"],["cookie","ACCEPTED_COOKIES","true","",""],["cookie","ATA.gdpr.popup","true","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_MODAL_LOADED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_MODAL_VIEWED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_Performance","0","",""],["cookieAndReload","AcceptKeksit","0","",""],["cookie","AllowCookies","true","",""],["cookie","BABY_MARKETING_COOKIES_CONSENTED","false","",""],["cookie","BABY_NECESSARY_COOKIES_CONSENTED","true","",""],["cookie","BABY_PERFORMANCE_COOKIES_CONSENTED","false","",""],["cookie","COOKIE-POLICY-ACCEPT","true","",""],["cookie","COOKIEBAR_1945","0","",""],["cookie","COOKIES_ACCEPT","true","",""],["cookie","COOKIES_CONSENT","0","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","true","",""],["cookie","CookieConsentV2","YES","",""],["cookie","CookieConsentV4","false","",""],["cookie","Cookieinfoauswahl","false","",""],["cookie","Cookies-Accepted","true","",""],["cookieAndReload","CookiesConfigurationRia","false","",""],["cookie","DlwPro-DlwProWeb#essential","true","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","EMR-CookieConsent-Advertising","0","",""],["cookieAndReload","EMR-CookieConsent-Analytical","0","",""],["cookie","G-SYB3DEBSY1","1","",""],["cookie","GDPRp","no","",""],["cookie","I6COMPARECOUNT","0","",""],["cookieAndReload","I6IISCOOKIECONSENT0","n","",""],["cookie","K2Go[consent]","required","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","RBCookie-Alert","1","",""],["cookie","Rodo","1","",""],["cookie","SeenCookieBar","true","",""],["cookie","UBI_PRIVACY_ADS_OPTOUT","true","",""],["cookie","UBI_PRIVACY_POLICY_ACCEPTED","false","",""],["cookie","UBI_PRIVACY_POLICY_ACCEPTED","true","",""],["cookie","UBI_PRIVACY_POLICY_VIEWED","true","",""],["cookie","UBI_PRIVACY_VIDEO_OPTOUT","false","",""],["cookie","UBI_PRIVACY_VID_OPTOUT","false","",""],["cookie","USER_AGREEMENT","1","",""],["cookie","__consent","1","",""],["cookie","__cookie_consent","false","",""],["cookie","__ddna__cookie_consent_analytics","false","",""],["cookie","__ddna__cookie_consent_marketing","false","",""],["cookieAndReload","_acceptCookies","1","",""],["cookie","_cmsCookieaccept","Y","",""],["cookie","_consent_analytics","denied","",""],["cookie","_consent_marketing","denied","",""],["cookie","_consent_personalization","denied","",""],["cookie","_cookies_v2","1","",""],["cookie","_msp_cc","yes","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_u123_cc","yes","",""],["cookie","acceptConverseCookiePolicy","0","",""],["cookie","acceptCookie","true","",""],["cookie","acceptCookieCookie","true","",""],["cookie","acceptCookies","true","",""],["cookie","accept_cookie","1","",""],["cookie","accept_cookie_flag","1","",""],["cookie","accept_cookies","0","",""],["cookie","accept_cookies","accepted","",""],["cookieAndReload","accepted","true","",""],["cookie","acceptedCookies","true","",""],["cookieAndReload","accepted_cookies","functional","",""],["cookie","acepta_cookies_funcionales","1","",""],["cookie","acepta_cookies_obligatorias","1","",""],["cookie","acepta_cookies_personalizacion","1","",""],["cookieAndReload","acris_cookie_acc","1","",""],["cookie","advertisement-age-show-alcohol","false","",""],["cookie","advertisement-age-show-gamble","false","",""],["cookie","agreedToCookiesanon","1","",""],["cookie","agreed_cookie_policy","1","",""],["cookie","allowAnalyticalCookies","false","",""],["cookie","allowCookies","yes","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowMarketingCookies","false","",""],["cookie","allowStats","0","",""],["cookie","allyccb","OK","",""],["cookieAndReload","amc-cookies-accepted","true","",""],["cookie","amcookie_allowed","1","",""],["cookie","amcookie_policy_restriction","allowed","",""],["cookie","analitics_cookies","0","",""],["cookie","analytics_cookies","0","",""],["cookie","animated_drawings","true","",""],["cookie","baypol_banner","true","",""],["cookie","baypol_functional","true","",""],["cookie","c_aceitaAnaliticos","false","",""],["cookie","c_aceitaFuncionais","false","",""],["cookie","c_aceitaNecessarios","true","",""],["cookie","c_aceitaPublicitarios","false","",""],["cookie","cb-enabled","accepted","",""],["cookie","cbChecked","true","",""],["cookie","cc-answered","true","",""],["cookie","cc-item-google","false","",""],["cookie","cc-marketing","false","",""],["cookie","cc-needed","true","",""],["cookie","cc-statistics","false","",""],["cookie","ccValues","1","",""],["cookie","ccpa-notice-viewed-02","true","",""],["cookie","ce-cookie","N","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_google_analytics","deny","",""],["cookie","cm-accepted","true","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","cmplz_marketing","allow","",""],["cookie","cmplz_preferences","allow","",""],["cookie","consent","1","",""],["cookie","consent","true","",""],["cookie","consent-cookies","1","",""],["cookie","consent-data-v2","0","",""],["cookieAndReload","consent-granted","1","",""],["cookie","consent-granted-version","23","",""],["cookie","consent_3rdparties_cookies","false","",""],["cookie","consent_additional_cookies","false","",""],["cookieAndReload","consent_cookie_ue","1","",""],["cookie","consent_experience_cookies","false","",""],["cookie","consent_glassbox","false","",""],["cookie","consent_measurement_cookies","false","",""],["cookie","consent_mktg","false","",""],["cookie","consent_targeting_cookies","false","",""],["cookie","cookie","accepted","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookieAndReload","cookie-consent","declined","",""],["cookie","cookie-hint-default","1","",""],["cookie","cookie-hint-statistik","0","",""],["cookie","cookie-law-concent","true","",""],["cookie","cookie-policy-agree","true","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-set-popup","0","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieConfirm","true","",""],["cookie","cookieConsent","essential","",""],["cookie","cookieConsent","rejected","",""],["cookie","cookieConsent","true","",""],["cookie","cookieConsent3","true","",""],["cookie","cookieConsentGranted","1","",""],["cookie","cookieControl","true","",""],["cookie","cookieIsAgree","true","",""],["cookie","cookieNotice","true","",""],["cookie","cookieNotification","true","",""],["cookie","cookiePolicyAccepted","true","",""],["cookie","cookiePrivacyPreferenceBannerProduction","accepted","",""],["cookieAndReload","cookieSettings","11","",""],["cookieAndReload","cookieType","255","",""],["cookie","cookie__newsletter_popup","1","",""],["cookie","cookie__privacy_policy","1","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_accepted","1","",""],["cookieAndReload","cookie_accepted","false","",""],["cookie","cookie_choice_made","decline","",""],["cookie","cookie_consent","0","",""],["cookieAndReload","cookie_consent","1","",""],["cookie","cookie_consent","yes","",""],["cookie","cookie_consent_","1","",""],["cookie","cookie_consent_accept","true","",""],["cookie","cookie_consent_external-media","true","",""],["cookie","cookie_consent_shown","true","",""],["cookie","cookie_consent_statistics","false","",""],["cookieAndReload","cookie_gdpr","true","",""],["cookie","cookie_notice","1","",""],["cookie","cookie_notice_accepted","true","",""],["cookie","cookie_preference","functional","",""],["cookie","cookie_privacy_on","1","",""],["cookie","cookiebanner","0","",""],["cookie","cookiebanner","essential","",""],["cookie","cookiebar","1","",""],["cookie","cookieconsent","false","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookies-info","true","",""],["cookie","cookiesAccepted","1","","reload"],["cookie","cookiesAccepted","true","",""],["cookie","cookiesClosed","1","",""],["cookieAndReload","cookies_accepted","1","",""],["cookie","cookies_accepted","yes","",""],["cookie","cookies_allowed","false","",""],["cookie","cookies_analitycs_allowed","true","",""],["cookie","cookies_informed","true","",""],["cookie","cookies_marketing_ok","false","",""],["cookie","cookies_modal","true","",""],["cookie","cookies_ok","true","",""],["cookie","cookies_popup","true","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cp_cc_ads","0","",""],["cookie","cp_cc_required","1","",""],["cookie","cp_cc_stats","0","",""],["cookie","cs","0","",""],["cookie","dhl-webapp-track","allowed","",""],["cookie","disclaimer_show","1","",""],["cookie","dismissCookieBanner","true","",""],["cookie","dw_cookies_accepted","1","",""],["cookie","efile-cookiename-","1","",""],["cookie","eg_asked","1","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookie","el_consent","necessary","",""],["cookie","enableNonEssentialCookies","false","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","es_cookie_settings_closed","1","",""],["cookieAndReload","euCookiePref","0","",""],["cookie","eurac_cookie_consent","true","",""],["cookie","fedconsent","1","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fm-consent","1","",""],["cookie","functionalCookie","true","",""],["cookie","ga-disable","true","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookie","gdpr","1","",""],["cookie","gdpr","deny","",""],["cookieAndReload","gdpr-agree-cookie","1","",""],["cookie","gdpr-consent-cookie-level2","1","",""],["cookie","gdpr-consent-cookie-level3","1","",""],["cookie","gdpr-cookie-notification","closed","",""],["cookie","gdpr-cookies","1","",""],["cookie","gdprPolicyAccepted","true","",""],["cookie","gdpr_consent","true","",""],["cookie","gdpr_cookie_consent","declined","",""],["cookie","gdpr_cookie_token","1","",""],["cookieAndReload","genovaPrivacyOptions","1","",""],["cookie","google-tagmanager","false","",""],["cookie","gsbbanner","0","",""],["cookie","hasSeenCookieDisclosure","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hideBanner","1","",""],["cookie","hideCookiesNotification_AU_en","1","",""],["cookie","informedConsent","1","",""],["cookie","isCookieLegalBannerSelected","true","",""],["cookie","isPolicyCookieForAllPage","1","",""],["cookie","localConsent","true","",""],["cookie","macfarlanes-necessary-cookies","accepted","",""],["cookie","marketingCookies","false","",""],["cookie","marketing_cookies","false","",""],["cookie","mktck","false","",""],["cookie","moon-v1-permissions","false","",""],["cookie","msg_cookie_CEX","true","",""],["cookie","nCookieVisible","2","",""],["cookie","notice_preferences","2","",""],["cookie","oa","0","",""],["cookie","oph-mandatory-cookies-accepted","true","",""],["cookieAndReload","ponal_cookie_consent","1","",""],["cookie","privacy-policy-accepted","1","",""],["cookie","privacySettings","1","",""],["cookie","privacy_settings","1","",""],["cookie","promptCookies","1","",""],["cookie","protecteur","1","",""],["cookie","r_hasConsent","true","",""],["cookie","ra-cookie-disclaimer-11-05-2022","true","",""],["cookie","required","1","",""],["cookie","required-cookies-acknowledged","2","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rodo-acceptace","1","",""],["cookie","sc-privacy-settings","true","",""],["cookie","shb-consent-cookies","false","",""],["cookie","shb-consent-cookies","true","",""],["cookie","squla-analytical-agreement","0","",""],["cookie","squla-cookie-agreement","1","",""],["cookie","squla-marketing-agreement","0","",""],["cookie","statistics_cookies","false","",""],["cookie","statistik","0","",""],["cookie","surbma-gpga","no","",""],["cookie","swapcard-cookie-consent","accepted","",""],["cookie","switchCookies","1","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","szuf_consent","0","",""],["cookie","tek-cookie-agreed","2","",""],["cookieAndReload","tiki_cookies_accepted","y","",""],["cookie","tracking","0","",""],["cookie","trackingConfirm","false","",""],["cookie","tracking_cookies","0","",""],["cookie","tw_cc","false","",""],["cookie","uce-cookie","N","",""],["cookie","user_allowed_save_cookie","true","",""],["cookieAndReload","user_cookie_consent","false","",""],["cookie","website_cookies_bar","true","",""],["cookie","wtr_cookie_consent","1","",""],["cookie","wtr_cookies_advertising","0","",""],["cookie","wtr_cookies_analytics","0","",""],["cookie","wtr_cookies_functional","0","",""],["cookie","xf_notice_dismiss","1","",""],["cookieAndReload","gdpr","1"],["cookieAndReload","viewed_cookie_policy","yes","",""],["local","Express.cookie_agreement_shown","true"],["local","FP_cookiesAccepted","true"],["local","GDPR:RBI:accepted","false"],["local","HAS_ACCEPTED_PRIVACY_POLICY","true"],["local","OPTIONAL_COOKIES_ACCEPTED_0","true"],["local","PrivacyPolicy[][core]","forbidden"],["local","PrivacyPolicy[][maps]","forbidden"],["local","PrivacyPolicy[][readSpeaker]","forbidden"],["local","PrivacyPolicy[][tracking]","forbidden"],["local","PrivacyPolicy[][videos]","forever"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","VISITED_0","true"],["local","acceptedAllCookies","false"],["local","acceptedCookies","true"],["local","agreed-cookies","true"],["local","bunq:CookieConsentStore:isBannerVisible","false"],["local","consent","[]"],["local","consent","true"],["local","contao-privacy-center.hidden","1"],["local","cookie-approvment","1"],["local","cookie-consent","false"],["local","cookie-consent","rejected"],["local","cookie-consent-declined-version","1"],["local","cookieAccepted","true"],["local","cookieBanner","false"],["local","cookieConsent","1"],["local","cookieConsent","denied"],["local","cookieConsent","false"],["local","cookieConsent","true"],["local","cookieIsAccepted","true"],["local","cookiePreference","essential"],["local","cookiePreference","required"],["local","cookie_banner:hidden","true"],["local","cookie_consent","accepted"],["local","cookie_consent","rejected"],["local","cookie_consent","true"],["local","cookie_consent-2","NO"],["local","cookies-accept","true"],["local","cookies-pref","[]"],["local","cookies-toast-shown","true"],["local","cookiesModule","true"],["local","cookies_enabled","true"],["local","ctu-cm-a","0"],["local","ctu-cm-m","0"],["local","ctu-cm-n","1"],["local","dataProtectionInfoAccepted","true"],["local","df-cookies-allowed","true"],["local","duckaiHasAgreedToTerms","true"],["local","framerCookiesDismissed","true"],["local","hasConsentedPH","no"],["local","isUserAcceptCookiesPolicy","true"],["local","itbl_consent_timestamp","1"],["local","keeper_cookie_consent","true"],["local","ns_cookies","1"],["local","safe-storage/v1/tracking-consent/trackingConsentAdvertisingKey","false"],["local","safe-storage/v1/tracking-consent/trackingConsentAnalyticsKey","false"],["local","safe-storage/v1/tracking-consent/trackingConsentMarketingKey","false"],["local","set_cookie_stat","false"],["local","set_cookie_tracking","false"],["local","show_consent_modal","1"],["local","superset-analytics-consent","denied"],["session","CookieTerm18","true"],["session","aesirx-analytics-rejected","true"],["session","cookieDeclined","true"],["session","cookieModal2","1"],["session","cookiePref","1"],["session","griffinConsentIgnored","1"],["stopScript","document.createElement","admiral"],["cookieAndReload","hide_cookieoverlay_v2","1","",""],["cookie","performance-cookies_allowed_v2","0","",""],["cookie","socialmedia-cookies_allowed_v2","0","",""],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","emmi-nld-cookie-categories","essential","",""],["cookie","le-petit-chevrier-che-cookie-categories","essential","",""],["cookie","tonis-che-cookie-categories","essential","",""],["cookie","mnd-cookie-accepted-businesshemdencom1","1","",""],["cookie","mnd-mkt_cookie","false","",""],["cookie","mnd-statistics_cookie","false","",""],["cookieAndReload","puzzleyou-ca_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-es_cookies_consent_allowlist","0","",""],["cookie","csnGDPR","true","",""],["cookie","cookie_consent_v2_0_functional_third_party","1","",""],["cookie","cookie_consent_v2_0_marketing_third_party","0","",""],["cookie","cookie_consent_v2_0_required","1","",""],["set","BrockmanAllowedCookies.functional","true"],["set","BrockmanAllowedCookies.targeting","true"],["local","userConsented","false"],["removeClass","body","cmplz-banner-active"],["cookie","vkicookieconsent","0","",""],["cookie","cookie-consent-status","0","",""],["set","Didomi","noopFunc"],["cookie","Consent","0","",""],["cookieAndReload","CA_DT_V2","0","",""],["cookie","CA_DT_V3","0","",""],["set","realCookieBanner","undefined"],["cookie","isAnalyticsCookiesAccepted","false","",""],["cookieAndReload","isCookieConsentAccepted","true","",""],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["cookie","cm_ads","0","",""],["cookie","cm_analytics","0","",""],["cookie","cm_default","1","",""],["set","cicc.cookie_cat_functional","true"],["set","cicc.cookie_cat_marketing","true"],["cookie","COOKIES_CONSENT","essential","",""],["set","window.scrollTo","noopFunc"],["cookie","fig_save_consent","iTTPgpSWqAGGcd3vV88zNDbHsABxE1hB","1year"],["cookie","euconsent-v2","CPubvkAPubvkAAHABBENDMCgAAAAAAAAAB5YAAAAAAAA.YAAAAAAAAAAA","1year"],["cookie","PUR_SUBSCRIPTION","PREMIUM"],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false}","1year"],["cookie","viucom-cookie-accept","[\"technical_necessary\"]"],["cookie","BN.User.CookieConsent","CAE%3D"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:6}","1year"],["click",[".cmp__dialog-footer-buttons > .is-secondary"]],["cookie","euconsent-v2","CP2KIMAP2KIMAAHABBENAcEgAAAAAAAAAAiQAAAAAAEEoAMAARBqDQAYAAiDUKgAwABEGopABgACINQ6ADAAEQaiEAGAAIg1BIAMAARBqGQAYAAiDUAA.YAAAAAAAAAAA","1year","","domain","softonic.com"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"]],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["local","isTrackingAllowed","false"],["local","trackingAllowedOrDeniedAt","$currentISODate$"],["cookie","gsbbanner","closed"],["local","cookies","{\"essential\":true,\"performance\":false,\"marketing\":false}"],["local","cookieManagement","{\"googleAnalytics\":false,\"facebook\":false}"],["local","legalsAccepted","true"],["cookie","cookieBasicConsent","accepted","",""],["cookie","cookiePolicyAcceptedDate","$currentISODate$"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0004%3A0%2CC0003%3A0","","","domain","ted.com"],["cookie","cookie_4_cookie","%7B%22onswingers%22%3Atrue%2C%22google-analytics%22%3Afalse%7D","","","domain","onswingers.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","COOKIE_CONSENT","%7B%22ANALYTICS%22%3Afalse%7D","","","domain","zus.pl"],["cookie","COOKIE_CONSENT_EZUS","{\"FUNCTIONAL\":true,\"ANALYTICS\":false}","","","domain","zus.pl"],["local","reduxStore","{\"tracking\":{\"consents\":{\"All\":false,\"functional\":false,\"Segment.io\":true},\"dialog\":{\"open\":false,\"dirty\":false},\"isConfigured\":true},\"loyalty\":{\"hasSeenLoyaltyPage\":false}}"],["cookie","cookify","eyJuZWNlc3NhcnkiOnRydWUsIm1hcmtldGluZyI6ZmFsc2UsInZpZXdlZCI6dHJ1ZX0=","1year"],["cookie","eduskunta_cookie_consent","cookie-consent_rejected","5259487"],["local","consent","{\"statistics\":false}"],["cookie","elli_cookie_consent","[\"ESSENTIAL\"]","1year"],["cookie","p_cc","min","1year"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["cookie","cookie_consent","eyJpdiI6ImwwWXVzYitiUmpWSDJmMWtkdHMvanc9PSIsInZhbHVlIjoicERPYnN6akRVbCttQVBaSHhMTzd3TW4xZGJTVWxqK2JwTlNYWjhlZ29JanVXOWdQU2x5RVhaRVpuR0l3QjBYOSIsIm1hYyI6ImM4YmU4OTYzZjYwODEyMmRlMmFmZjU1ZmE0YjcyZDA0ZmQ2MmEyOWZhNjA5NzA4ZGQwOWY2NzgyNjEwOTBhMDAiLCJ0YWciOiIifQ%3D%3D","1year","","reload","1"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",[".cookie-layer-dialog button.confirm-selection"]],["cookie","urlando_consent","{\"analytics\":false,\"marketing\":false,\"timestamp\":\"$currentISODate$\"}"],["click",["#meru-cm button.meru-cc__bn[aria-label=\"Reject All\"]"],"","2000"],["cookie","consent:cookie","{\"essentialCookies\":true,\"marketingCookies\":false,\"analyticCookies\":false,\"consentStatus\":\"Rejected\",\"id\":\"\"}","","","domain",".garuda-indonesia.com"],["local","cookies","agree"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","cookieconsent_status","deny","",""],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["button[aria-label=\"Essential only cookies\"]"]],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","allowCookies","{\"uvc\":true,\"__cfduid\":true}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A1","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","ConsentChecked","{\"userHasSetCookies\":true,\"functionalityCookies\":true,\"statisticCookies\":false,\"marketingCookies\":false}","","","reload","1"],["local","appconsent","{\"consents\":{},\"i18n\":{},\"ui\":{},\"vendorlist\":{},\"CMP_VERSION\":10,\"xchange\":{},\"events\":[],\"client\":{\"externalIds\":{},\"floatingPurposes\":[{\"id\":\"\",\"version\":0}],\"floatingPurposesConsent\":[{\"extra_id\":\"\",\"type\":0,\"given_at\":null,\"version\":0}]},\"consentstring\":\"CPzBFAAPzBFAAACAKAFRDUCoAAAAAH_AAAqIIzNF_H_dSSNj8X5_Yft0eY1P5dAz7uQxBhaJg6QFyBLEsJwXwmAIIEnqAKgKGBIEskJAIQBlCAHABUEAYIEBISGMAEAQIQAAJiAEEEERAmJICBBJG4AgEAIQglgCABQAgAsESFsoQMhAAIAABUJAAAgggIABAgAIBDAAQAAAAAAAAgAAEAAAAAAAAAAEABBHYAkw1LiABsiAkJpAwigRAjCIICKBQAAACQMEAACQIAlBGASgwAQAgRQAEBAAAAFEAAAAAAIAEIAAgACBAABAIBAAAABAAAAAQAAAgAIAQAAAABADAEAABAAAAAAACAECEIAAIACAgAAgAEAIAAAAAAIBAIBAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAgAAAA.YAAAAAAAAAAA\",\"consentstringUpdatedAt\":{}}"],["cookie","cookiepreferences","necessary#true|marketing#false"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["click",[".cmp-scroll-padding .cmp-info[style] #cmp-paywall #cmp-consent #cmp-btn-accept"],"","2000"],["click",["button#pt-accept-all"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["cookie","amcookie_allowed","0","",""],["local","am-last-cookie-acceptance","$now$"],["click",[".privacy-popup > div > button"],"","2000"],["local","cookie_setting","{\"analytical_cookies\":false,\"functional_cookies\":true}"],["cookie","rwc","%7B%22data%22%3A%5B%7B%22code%22%3A%22analytics%22%2C%22permissions%22%3A%5B%5D%7D%2C%7B%22code%22%3A%22marketing%22%2C%22permissions%22%3A%5B%5D%7D%5D%2C%22common%22%3A%7B%22accepted%22%3A1703366235541%7D%7D"],["click",[".didomi-continue-without-agreeing"],"","1000"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["cookie","SEBConsents","%7B%22version%22%3A%222%22%2C%22consents%22%3A%7B%22mandatory%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%2C%22simplified_login%22%3Atrue%7D%7D"],["cookie","CookieConsentLevel","functional_analytics"],["cookieAndReload","CookieNotificationSeen","1","",""],["cookie","bkpolicy","aceptacion=selectiva//tecnicas=si//personalizacion=si//analiticas=no//publicitarias=no//version=0","","","domain","bankinter.com"],["cookie","cookie-policy-agreement","%7B%22REVISION%22%3A20%2C%22consentLevel%22%3A1%7D"],["local","persist:privacy","{\"allowExternalContent\":\"false\",\"allowTracking\":\"false\",\"allowFunctionalCookies\":\"true\",\"allowRequiredCookies\":\"true\",\"showConsentBanner\":\"false\",\"_persist\":\"{\\\"version\\\":-1,\\\"rehydrated\\\":true}\"}"],["local","cookieSettings","{\"fullOptIn\":false,\"googleAnalytics\":false,\"facebookTrackingPixel\":false,\"googleAds\":false}"],["cookie","CookieConsentV2","YES%2CTOI","","","domain","matkahuolto.fi"],["cookie","CookieConsent","mandatory|external"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","cc_cookie","{\"categories\":[\"necessary\"],\"level\":[\"necessary\"],\"revision\":1,\"data\":null,\"rfc_cookie\":true,\"consent_date\":\"1\",\"consent_uuid\":\"1\",\"last_consent_update\":\"1\"}"],["cookie","dp_cookieconsent_status","{\"status\":\"approved\",\"checkboxes\":[{\"name\":\"statistics\",\"checked\":false},{\"name\":\"marketing\",\"checked\":false},{\"name\":\"functional\",\"checked\":true},{\"name\":\"read-speaker\",\"checked\":true}]}"],["click",["button.decline-all"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",["button[id=\"ue-accept-notice-button\"]"],"","2000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-accept-all-button\"]"],"","1000"],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:true}"],["cookie","pleaseFix.privacy","{%22analyticsCookie%22:false%2C%22personalisationCookie%22:false%2C%22targetedAdvertisingCookie%22:false%2C%22multimediaPlayerCookie%22:true}"],["click",["button[action-name=\"agreeAll\"]"],"","1000"],["cookie","consentUUID","798788d9-0aa9-4d39-b8f0-edb272b7ca39_32_38"],["cookie","consentUUID","9a37eb15-cd55-4e72-9073-e7c42c5998fd_32_38"],["cookie","consentUUID","a33808b0-2dce-4060-80a8-0e9d829383ef_34_38"],["cookie","consentUUID","8717f4cd-f101-4527-9818-21e1be78a1ef_32_38"],["cookie","consentUUID","8ec72931-7f30-41ee-8e7a-3eeed042376e_32_33_38"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["when-visible:button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Reject all\"]"],"","1000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["cookie","CONSENTMGR","c1:0|c6:0|c9:0|ts:1718751098255|consent:false|id:01902d7e715a00551abb1b4878180206f003606700fb9","","","domain",".tedbaker.com"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["set","__tcfapi_user_acctepted","true"],["local","df-cookies-allowed","{\"functional\":true,\"analytical\":true}"],["click",["button[title=\"Godkänn alla cookies\"]"],"","1000"],["click",["button[title=\"I Agree\"]"],"","1000"],["click",["button[title=\"Hyväksy kaikki\"]"],"","1000"],["click",["button[aria-label=\"Allow essential cookies only\"]"],"","1000"],["click",["button[title=\"Accepter\"]"],"","1000"],["click",["button[title=\"Accept All & Close\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year","","domain","posti.fi"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0003%3A1%2CC0002%3A0%2CC0004%3A0%2CC0005%3A0","1year","","domain","posti.fi"],["click",["button#btn-gdpr-accept"],"","1500"],["cookie","boards-eu-gdpr","eu","","","domain","ignboards.com","reload","1"],["click",["button.button__acceptAll"],"","1000"],["click",["custom-button[id=\"consentAccept\"]"],"","1000"],["cookie","ck","bbc3afa1f99650a097dc655e829ea82db262c98c%7Ee452fcf3a43bf2d79554343150020333","","","reload","1"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","_pm_datenschutz_cookie","80ce7170aa:false;4b086eb24b:true;3a0521a8ad:false","","","reload","1"],["cookie","cookieAccepted","required,functional","","","reload","1"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["cookie","UBI_PRIVACY_AA_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_ADS_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_CUSTOMIZATION_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_POLICY_ACCEPTED","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_POLICY_VIEWED","true","","","domain","ubi.com"],["click",["a.cmptxt_btn_yes"]],["click",[".cmp-accept"],"","2500"],["click",[".cmp-accept"],"","3500"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","ClickMed_cookie_consent","1-e18b7d57b26905f5036b3beb3df83214","","","reload","1"],["cookie","consent-policy","{\"ess\":1,\"func\":0,\"anl\":0,\"adv\":0,\"dt3\":1,\"ts\":99535825}"],["click",["a.cookie-permission--accept-button"],"","1600"],["click",["button.pixelmate-general-deny"],"","1000"],["click",["a#cookies-consent-essential"],"","1000"],["cookie","cookie_consent_v1","reject_all"],["click",["button[aria-label=\"Close\"]"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["a[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","consentCookieV2","{\"consentAnalytics\":false,\"consentAds\":false,\"functionality_storage\":true,\"security_storage\":true,\"personalization_storage\":true,\"ad_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false,\"analytics_storage\":false}","15778476"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["click",["button[id=\"userSelectAll\"]"],"","1000"],["cookie","cookies_consent_disclaimer","closed","","","reload","1"],["cookie","cookieConsent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","sgp-cp-acceptance","true","",""],["local","cookies-consent-674994311cb8576b78bbaad6","{\"functional\":true,\"performance\":false,\"marketing\":false}"],["click",["button.CybotCookiebotDialogBodyButton"],"","1000"],["cookie","orejime","{\"functional\":true,\"analytical\":false,\"marketing\":false,\"targeting\":false,\"analytical_and_marketing_and_targeting\":false}"],["click",["button#btn-reject-all"],"","1000"],["click",["button[data-consent-trigger=\"1\"]"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","klaro","{\"awin\":false,\"bing\":false,\"google-ads-conversion\":false,\"adobe-typekit\":true,\"amplitude\":false,\"google-analytics\":true,\"gtm\":true,\"vwo\":true,\"hotjar\":false}"],["click",["button.cm-btn-accept"],"","1000"],["local","lw-cookie-policy-preferences","{\"mandatory\":true,\"functional\":false,\"analytical\":false,\"lastModified\":$now$}"],["cookie","cookiesPolicy","{\"analytics\":false,\"marketing\":false,\"functional\":false,\"essential\":true}"],["cookie","cookie-agreed-version","1.0.0"],["click",["button#button-accept-necessary"],"","1500"],["click",[".open > ng-transclude > footer > button.accept-selected-btn"],"","1000"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:0%7Cc7:0%7Cc8:0%7Cc9:0%7Cc10:0%7Cc11:0%7Cc12:0%7Cc13:0%7Cc14:0%7Cc15:0%7Cc16:0%7Cts:1771500110005%7Cconsent:true"],["click",["button[title=\"Jag godkänner\"]"],"","1000"],["cookie","nlportal.cookieConsent","basis"],["click",["button#DenyAll"],"","1000"],["click",["button.gdpr-btn.gdpr-btn-white"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","gdpr_preferences","{\"consent\":false,\"pref\":{\"analytics\":0,\"targeting\":0,\"thirdparty\":0},\"ts\":1}"],["cookie","LeetchiRGPDCookie","{\"security\":true,\"analytics\":false,\"marketing\":false}"],["click",["button#cm-btnRejectAll"],"","1000"],["cookie","siwa-cb","media=true,essentials=true"],["click",["button.cky-btn-reject"],"","1000"],["cookieAndReload","cookie_prod","1","",""],["cookie","cookie_time_prod","$now$"],["click",["button[title=\"Accettare e continuare\"]"],"","1000"],["click",["button[name=\"rejectAll\"]"],"","1000"],["click",["button.env-button--primary"],"","1000"],["cookie","_cfy_cc","%7B%22Consents%22%3A%7B%22essential%22%3Atrue%2C%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%7D%7D","","","reload","1"],["cookie","cookieConsent","functional=1&analytics=0&marketing=0&updated=1","","","reload","1"],["click",["button[data-testid=\"cookie-modal-actions-decline\"]"],"","1000"],["click",["button[aria-label=\"Godkänn alla\"]"],"","1000"],["cookie","COOKIE_CONSENT","ALLOW_REQUIRED","","","reload","1"],["click",["button[data-testid=\"reject-all-cookies-button\"]"],"","1000"],["cookie","cookie_flag","{\"necessary\":1,\"analytics\":0}"],["click",["div.rejectLink___zHIdj"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button#pgwl_pur-option-accept-button"],"","1800"],["click",["a.disable-cookies"],"","1000"],["click",["button.btn_cookie_savesettings"],"","500"],["click",["button.btn_cookie_savesettings"],"","750"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["cookie","waconcookiemanagement","setwcmmints1"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a[data-button-action=\"essential\"]"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["session","_pv_CookieOptInt","closed"],["click",["div[onclick=\"javascript:ns_gdpr();\"]"],"","1000"],["click",["button.cookies-banner__button"],"","1000"],["click",["button#btn-accept-required-banner"],"","1000"],["click",["button.acbut.continue"],"","1000"],["cookie","EtherFiGDPR","{\"functionalEnabled\":true,\"analyticsEnabled\":false}"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["local","user_cookies_acceptance","{\"necessary\":true,\"analytics\":false,\"functional\":false,\"marketing\":false}"],["local","policyAccepted","true"],["local","policyAcceptedDate","$currentDate$"],["click",["a#CookieBoxSaveButton"],"","1000"],["cookie","cb_permissions","[\"Notwendige\"]"],["click",["a[onclick=\"consentLayer.buttonAcceptMandatory();\"]"],"","1000"],["cookie","cookieControlPrefs","[]"],["cookie","cookieConsent","{\"necessary\":true,\"analytics\":false,\"personalize\":false,\"marketing\":false}"],["click",["button.js-deny"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["button#consentRefuseAllCookies"],"","1000"],["click",["button[data-cookie-consent-accept-necessary-btn]"],"","1000"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",["button.accept-all"]],["click",["div.tvp-covl__ab"],"","1000"],["click",["a.-confirm-selection"],"","1000"],["cookie","privacy","{\"cga\":0,\"cgc\":0,\"cfb\":0,\"cfb_share\":0,\"cvwo\":0}"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["cookie","cookieconsent_mode","[]"],["click",["button#accept-all-gdpr"],"","2800"],["cookie","fs-cc","%7B%22id%22%3A%22CtPFSrvSu0U7lxOz8lYFN%22%2C%22consents%22%3A%7B%22analytics%22%3Afalse%2C%22essential%22%3Atrue%2C%22marketing%22%3Afalse%2C%22personalization%22%3Afalse%2C%22uncategorized%22%3Afalse%7D%7D"],["cookie","_pCookiesP","1","",""],["cookie","_pCookies","[\"2\",\"3\",\"1\"]"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["click",["button#consent_wall_optout"],"","1000"],["click",["button.cc-button--rejectAll"],"","","1000"],["click",["a.eu-cookie-compliance-rocketship--accept-minimal.button"],"","1000"],["click",["button[aria-label=\"dismiss cookie message\"]"],"","1000"],["click",["mon-cb-main >>> mon-cb-home >>> mon-cb-button >>> button[aria-label=\"Tillad kun nødvendige cookies\"]"],"","1000"],["click",["div#cookiescript_button_continue_text"],"","1000"],["click",["button[data-testid=\"cmp-revoke-all\"]"],"","1000"],["cookie","cookieInfo","ja"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["cookie","__w_cc","{\"preferences\":false,\"analysis\":false,\"marketing\":false}"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["cookie","toc_cookie_consent","strictly_necessary"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","gnb-cookie-agree","agree"],["click",["button.tarteaucitronDeny"],"","1800"],["click",["div.new-cookies__btn"],"","1000"],["cookie","neoCookieConsent","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","cookies-preferences","{\"functionalCookies\":true,\"analyticalCookies\":false,\"marketingCookies\":false}"],["click",["a[data-ref-origin=\"POLITICA-COOKIES-DENEGAR-NAVEGANDO-FALDON\"]"],"","1000"],["local","consentInteraction","true"],["local","consentSettings","{\"essential\":true,\"embeds\":true}"],["click",["button#consent-reject-all"],"","1000"],["click",["button[aria-label=\"Reject\"]"],"","1000"],["click",["mon-cb-main >>> mon-cb-home >>> mon-cb-button[e2e-tag=\"acceptAllCookiesButton\"]"],"","1000"],["cookie","pow-cookie-cats-34421","[]","","","reload","1"],["cookie","OptanonConsent","groups=0:1","1:0","2:0","3:0","1year"],["cookie","_deCookiesConsent","[%22needed%22]"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["click",["button[aria-label=\"Rechazar\"]"],"","1000"],["click",["button#axeptio_btn_dismiss"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["click",["button#no_consent_btn"],"","1000"],["click",["a.aanvaarden.green.active"],"","1000"],["click",["button[aria-label=\"Seulement nécessaire\"]"],"","1000"],["cookie","consent","false_false_true"],["cookie","ignore_consent","true","",""],["cookie","__cc_prefs","{\"saved\":true,\"events\":{\"cc_necessary_given\":0,\"cc_tracking_given\":0},\"date_accepted\":\"1\"}"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6dHJ1ZSwiaW1wbGljdCI6ZmFsc2UsInJlZ2lvbiI6IiIsInRva2VuIjoiRGxJaWVvNzVCWmNubFQ1eHlPRmNlaUV4cjZnWVROajhjQVd6OWdVQW9IT1pGSzhyNGlyMDZiYjhTNkNuOWc0bCIsInRpbWVzdGFtcCI6IjIwMjUtMDItMjNUMjA6NTc6MzkuMzYyWiIsImFsbEFsbG93ZWQiOmZhbHNlLCJjYXRlZ29yaWVzIjpbMSwyXSwidmVuZG9ycyI6W10sInNlcnZpY2VzIjpbXX0=","1year"],["click",["a#r-cookies-wall--btn--accept"],"","1000"],["cookie","Coway_Cookie_Acceptance","Coway_Cookie_Acceptance"],["click",["button.tm-button.secondary-invert"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["cookie","_cc_20240307","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_storage\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","acceptCookiePolicyDate","-1317055050"],["cookie","acceptCookiePolicy","0","",""],["cookie","sg_cookie_settings","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["body > div[class=\"x1n2onr6 x1vjfegm\"] div[aria-hidden=\"false\"] > .x1o1ewxj div[class]:last-child > div[aria-hidden=\"true\"] + div div[role=\"button\"] > div[role=\"none\"][class^=\"x1ja2u2z\"][class*=\"x1oktzhs\"]"]],["click",["button.sp-dsgvo-privacy-btn-accept-nothing"],"","1000"],["cookie","zoner-cookies-consent-v1","{\"necessary\":true,\"functional\":false,\"analytical\":false,\"marketing\":false}"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["[id=\"CybotCookiebotDialogBodyButtonDecline\"]"],"","2000"],["click",["button#acceptCookies"],"","1000"],["cookie","entrio_cookie","[{\"title\":\"Necessary\",\"id\":\"REQ\",\"checked\":true},{\"title\":\"Statistics\",\"id\":\"STATS\",\"checked\":false},{\"title\":\"Marketing\",\"id\":\"MARK\",\"checked\":false}]"],["local","privacySettings","{\"consent\":true,\"additionalSettings\":{\"preferences\":true,\"statistics\":false,\"marketing\":false},\"version\":2}"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["local","cookie-banner-accepted","true"],["local","cookie-banner-preferences","{\"necessary\":true,\"performance\":false,\"functional\":true,\"targeting\":false}"],["cookie","consent-policy","%7B%22ess%22%3A1%2C%22func%22%3A1%2C%22anl%22%3A0%2C%22adv%22%3A0%2C%22dt3%22%3A1%2C%22ts%22%3A29230412%7D","1year"],["click",["div#continueWithoutAccepting"],"","1000"],["click",[".cookie-banner--open button[data-variant=\"primary\"] + [data-variant=\"primary\"]"],"","1000"],["cookie","cookie_consent","[\"EssentialCookies\"]","","","reload","1"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["#CybotCookiebotDialogBodyButtonDecline"]],["click",["#onetrust-reject-all-handler"],"","1000"],["local","cookieconsent","{\"consents\":[\"ESSENTIAL\"]}"],["cookie","ixo_cookie_consent","{\"essential\":true,\"analytics\":false,\"functional\":false}"],["click",["#notice button[title=\"Godkänn alla\"]"]],["click",["button.cky-btn-accept"]],["click",["#cmpwrapper >>> .cmpboxbtnyes"]],["click",[".js-accept-all"],"","1000"],["local","duckaiRetentionBrowserPromo","{\"dismissed\":true,\"firstShown\":true,\"newChatsSinceShown\":0,\"learnMoreChatId\":null}"],["click",["#cookieConsentModal.show .js-cookie-configuration-button .btn-primary"],"","2000"],["click",["input[id=\"cookie_ønskeliste-og-andre-funksjoner\"]:not(:checked)"],"","2500"],["click",["xpath://button[@class=\"btn btn-primary js-offcanvas-cookie-submit\"][normalize-space(.)=\"Lagre\"]"],"","3000"],["local","VERSION_CU","{\"version\":13,\"date\":\"$currentISODate$\"}"],["click",["#onetrust-accept-btn-handler"]],["click",["when-visible:.gdpr-modal__button--accept"]],["cookie","cookieyes-consent","consent:yes,action:yes,necessary:yes,functional:yes,analytics:no,performance:no,advertisement:no,other:no","1year"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["set","mb.advertisingShouldBeEnabled","false"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopEvalIf","disable_copy"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopOnRead","nocontextmenu"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopOnWrite","document.onmousedown"],["stopOnWrite","document.onselectstart"],["set","disableselect","trueFunc"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopScript","document.onselectstart"],["stopOnRead","document.ondragstart"],["set","x5engine.utils.imCodeProtection","null"],["stopInterval","_0x"],["stopScript","jQuery","contextmenu"],["stopOnRead","document.onkeypress"],["stopInterval","debugger"],["stopScript","addEventListener","ctrlKey"],["stopOnWrite","nocontext"],["stopScript","disableselect","reEnable"],["set","disableSelection","noopFunc"],["stopScript","reEnable","killcopy"],["stopListener","/contextmenu|keydown|keyup|copy/"],["stopListener","copy","Source"],["stopListener","copy","pagelink"],["set","securityTool.disableRightClick","noopFunc"],["set","securityTool.disableF12","noopFunc"],["set","securityTool.disableCtrlP","noopFunc"],["set","securityTool.disableCtrlS","noopFunc"],["set","securityTool.disablePrintScreen","noopFunc"],["set","securityTool.disablePrintThisPage","noopFunc"],["set","securityTool.disableElementForPrintThisPage","noopFunc"],["set","navigator.userAgent",""],["set","console.clear","undefined"],["removeAttribute","oncontextmenu","a#download_link","stay"],["stopListener","/keydown|mousedown/"],["set","document.oncontextmenu","trueFunc"],["stopOnWrite","disable_keystrokes"],["stopScript","check","debugger"],["removeText","script","preventDefault"],["stopScript","AudiosL10n"],["stopListener","/contextmenu|copy/"],["stopScript","jQuery","keyCode"],["removeText","script","debugger"],["removeText","script","contextmenu"],["stopListener","mouseleave"],["stopEvalIf","String.fromCharCode"],["set","devtoolsDetector.launch","noopFunc"],["set","document.onmousedown","null"],["set","document.oncontextmenu","null"],["answerFetch","googlesyndication"],["stopListener","/cut|copy|paste|contextmenu/"],["stopScript","document.onmousedown","disableclick"],["removeText","script","oncontextmenu"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopListener","keydown","123===i"],["removeText","script","/devtoolsDetector|keyCode|preventDefault/"],["stopListener","keydown","key"],["stopListener","/copy|selectstart/","return"],["stopListener","contextmenu","/preventDefault|pointerType/"],["removeAttribute","oncontextmenu","#lyrics[oncontextmenu]","complete"],["stopListener","contextmenu","[native code]","elements","#__next"],["stopListener","contextmenu","","elements","img[no-copy=\"true\"]"],["stopListener","contextmenu","preventDefault","elements",".viewer-container"],["removeText","script",".preventDefault()","includes","contextmenu"],["removeAttribute","onmousedown|onselectstart|oncontextmenu",".article","complete"],["set","document.oncopy","undefined"],["removeAttribute","oncopy",".articles-content[oncopy]","complete"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopAlerts"],["set","ads_enabled","true"],["stopTimeout","adsbygoogle"],["stopTimeout","googlesyndication"],["local","adBlockedModal:lastDismiss","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopTimeout","whetherdo"],["removeText","script","raptiveAdblockDetected"],["stopListener","blur"],["stopOnWrite","addLink"],["stopTimeout","check","100"],["stopOnRead","addLink"],["set","Drupal.behaviors.detectAdblockers","noopFunc"],["stopOnWrite","adBlockDetected"],["stopTimeout","Adblocker","10000"],["set","adBlockFunction","trueFunc"],["stopOnWrite","ABDSettings"],["stopScript","document.addEventListener","alert"],["set","isAdblockDisabled","true"],["stopTimeout","()","1000"],["stopScript","document.getElementById","undefined"],["stopOnRead","Date.prototype.toUTCString"],["removeAttribute","oncontextmenu|onkeydown|onmousedown"],["stopScript","$","load"],["stopScript","eval","abd"],["stopScript","jQuery","ai_adb"],["stopOnRead","alerte_declanchee"],["set","adBlock","false"],["stopListener","contextmenu","a"],["stopListener","/contextmenu|selectstart/"],["stopTimeout","google_jobrunner"],["stopInterval","visibility","1000"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","canRunAds"],["stopScript","eval","isNaN"],["removeAttribute","oncontextmenu|onselectstart|onselect|ondragstart|ondrag","body"],["removeAttribute","oncontextmenu|ondragstart|onselectstart","body"],["removeAttribute","oncopy|oncontextmenu|onselectstart|onselect|ondragstart|ondrag|onbeforeprint|onafterprint","body"],["stopInterval","modal"],["removeText","script","/contextmenu|wpcp/"],["stopScript","disable_hot_keys"],["stopOnRead","append_link"],["stopTimeout","pgblck"],["stopOnWrite","admrlWpJsonP"],["stopScript","$","/getScript|error:/"],["stopListener","error"],["stopOnRead","addCopyright"],["stopListener","selectstart"],["stopOnRead","copy_div_id"],["stopOnRead","LBF.define"],["set","SD_BLOCKTHROUGH","true"],["stopInterval","offsetHeight"],["stopInterval","adsbygoogle"],["stopOnRead","b2a"],["removeAttribute","oncontextmenu|onkeydown|onselectstart"],["stopScript","$","\"input\""],["stopScript","$","test"],["stopScript","stopPrntScr"],["set","document.ondragstart","trueFunc"],["set","document.onselectstart","trueFunc"],["replaceText","style",".np{",".dummy{","condition","@media print"],["removeText","script","/disableclick|devtool/"],["removeAttribute","oncontextmenu|ondragstart|ondrop|onselectstart","[oncontextmenu]","complete"],["stopScript","console.log","document.referer"],["stopOnRead","kan_vars.adblock"],["stopTimeout","gnt_mol_oy"],["stopScript","ab_tests"],["stopListener","mouseleave","scribd_ad"],["removeText","script","reEnable"],["stopScript","document.addEventListener","copy"],["stopScript","checkAdblockBait"],["fastInterval","Clipboard","1000","0.001"],["stopScript","wccp_pro_iscontenteditable"],["set","document.oncontextmenu","true"],["removeText","script","initPopup"],["stopTimeout","Premium"],["stopOnStack","console.clear"],["stopOnRead","googletag"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["removeText","script","ab927c49cf1b"],["stopOnRead","nitroAds"],["click",[".z_share_popover div.gap_2 > button.mt_24px.rounded_100vh + button.text_tint.disabled\\:opacity_0\\.4.h_50px"]],["local","halfSheetAppBannerDismissed","{\"halfSheetAppBannerDismissed\":{\"expiration\":2000000000000,\"data\":true}}"],["removeText","script","checkAdsBlocked"],["click",["#com-onboarding-OnboardingWelcomeModal__title + div .com-a-Button--dark"]],["stopTimeout","detect_modal"],["removeText","script","window.location.href"],["removeAttribute","onselectstart|oncopy","body","complete"],["local","/^freeVideoFriendly/","$remove$"],["replaceArgument","Storage.prototype.setItem","0","json:\"freeVideoFriendly\"","condition","freeVideoFriendlySlug"],["click",[".dig-Modal:has(div[data-testid=\"digTruncateTooltipTrigger\"]) > .dig-Modal-close-btn"],"","2000"],["stopListener","mousedown","function(t)"],["set","Object.prototype.dbskrat","true"],["local","xvmDialogLastShown","$now$"],["click",[".com-onboarding-OnboardingWelcomeModal__button-wrapper > .com-a-Button--dark"]],["replaceText","script","CopyrightLayer","abc"],["removeClass","modal-open","body","stay"],["removeClass","body","no_scroll","complete"],["cookie","FTR_Article_PageView","2","",""],["local","aichatPromoDismissal","{\"promoReleaseDate\":\"2026-01-05\",\"dismissedPromos\":[\"subscription\",\"browserUpsell\"],\"allPromosDismissed\":true}"],["click",["main div[data-theater-mode] button[type=\"submit\"]"],"","1000"],["stopTimeout","typeof loadElement"],["replaceText","script","countdown <= 0","countdown => 0"],["local","adBlockPromptDismissedAt","$now$"],["click",["button#b"],"","1750"],["removeText","script","location.pathname","includes","hv="],["replaceText","script","> 0","< 0","includes","clearInterval"],["removeText","script","/wpcp|contextmenu|unselectable/"]],"sites":{"cleveland.com":[0],"mandatory.com":[0],"musicfeeds.com.au":[0,363],"pgatour.com":[0],"totalbeauty.com":[0],"tieku.fi":[1,400,401],"jongcdenv.be":[2],"compravo.de":[3],"perpedale.de":[3],"tillit-bikes.shop":[3],"wolff-mueller.de":[4,485],"tui.se":[5],"az-renovation.fr":[6],"desrayaud-paysagistes.com":[6],"hotel-aigoual.com":[6],"hotel-restaurant-pau.com":[6],"institut-bio-naturel-nice.fr":[6],"saintjoursexpertmaritime.com":[6],"laptophardware.hu":[7],"paplanvilag.hu":[7],"kaggle.com":[8],"aruba.com":[9],"audi-mediacenter.com":[10,11,12],"proficient.fi":[13],"fups.com":[14,43],"babyshop.com":[15,16,17],"ivyexec.com":[18],"toshiba-aircondition.com":[19],"systemfala.pl":[20],"volonclick.it":[21],"herzum.com":[22],"tester.userbrain.com":[22],"free.navalny.com":[23],"softlist.com.ua":[23],"matkahuolto.fi":[24,484],"confused.com":[25],"bhw.de":[26],"pc-canada.com":[27],"riacurrencyexchange.es":[28],"delawareconsulting.com":[29],"purefiji.cz":[30,31,32],"vitalvibe.eu":[30,31,32],"emr.ch":[33,34],"gasolinapromociones.bridgestone.es":[35],"bremerhaven.de":[36],"penta.cz":[37,38],"sendasmile.de":[39],"smart.com":[40],"mora.hu":[41],"fabrykacukiernika.pl":[42,175],"ubisoft.com":[44,45,47,48],"store.ubisoft.com":[46,49],"authedu.mosreg.ru":[50],"tekniikkaosat.fi":[51],"neokyo.com":[52],"imazing.com":[53,54],"jeger.pl":[55],"taiwantrade.com":[56],"petcity.lt":[57,58,59,232],"blablacar.com.ua":[60],"blablacar.ru":[60],"meinspielplan.de":[61,220],"okimono.nl":[62],"uhrzeit123.de":[63,220],"converse.com":[64,204],"ielts.com.au":[65],"makeronline.com":[65],"enescofrance.com":[66,210],"intermatic.com":[67],"argenta.be":[67,698,699],"pccomponentes.it":[68],"d5render.com":[69],"nhghealth.com.sg":[70],"reforge.com":[71,344],"ogladajanime.pl":[72],"vivaldi.com":[73],"wobit.com.pl":[74],"electronicacerler.com":[75,76,77],"vinusta.com":[78],"grandprixradio.nl":[79,80,93,187,283],"inspections.vcha.ca":[81],"producthunt.com":[82],"drewag.de":[83,86,185],"buf.build":[84],"amai.tw":[85],"mkup.tw":[85],"shingfangpastry.com":[85],"dillingen.bayernlab.bayern.de":[87,238],"ally.com":[88],"amcoustics.com":[89],"animaze.us":[90],"merrell.pl":[90,91],"moemax.bg":[90],"patricia.bg":[90,91],"weekend.ee":[90],"projectenglish.com.pl":[92,257],"sketch.metademolab.com":[94],"polizei.bayern.de":[95,96],"lanidor.com":[97,98,99,100],"westhost.com":[101],"justanswer.com":[102],"sigma-foto.de":[103,105,106,107],"1a-sehen.de":[104],"kjell.com":[108],"ratemyprofessors.com":[109],"carsupermarket.com":[110],"knitted-anatomy.at":[111,112],"leoschilbach.de":[111,369],"aubi-plus.de":[113],"aiconsultores.com":[114],"akaanseutu.fi":[114],"opendoors.fi":[114,115,116],"orivedensanomat.fi":[114],"ttisi.nl":[114],"autohero.com":[117],"bgld.wifi.at":[118],"heatstore.eu":[118],"bigcheese.software":[119],"retailmarketingpartner.nl":[119],"rijkenis.nl":[119],"huutokaupat.com":[120],"dozapteka.pl":[121,122],"sshoc.eu":[123,124,126,128,130],"restore.bg":[125],"bancobpm.it":[127,129],"sexeo.de":[131],"natlawreview.com":[132],"openfiler.com":[132],"polymtl.ca":[133],"omnipedia.app":[133,572],"bagosport.cz":[134],"dilynakotle.cz":[134],"deutsche-alpenstrasse.de":[135],"insiderwire.com":[135],"tierklinik-hofheim.de":[136,137],"mein.vav.at":[138],"coolermaster.com":[139],"akustik-projekt.at":[140],"catolet.de":[140],"dagvandewebshop.be":[140],"der-puten-shop.de":[140],"eheizung24.de":[140],"fidlock.com":[140],"fluidmaster.it":[140],"j-koenig.de":[140],"lenox-trading.at":[140],"mellerud.de":[140],"novagenics.com":[140],"ojskate.com":[140],"pruegeltorten.tirol":[140],"sammlershop24.de":[140],"travelite.com":[140],"trendpet.de":[140],"hifitest.de":[141],"ford.dk":[142],"case-score.com":[143,282],"roadworksscotland.org":[144],"toll.no":[145],"context.news":[146],"flamecomics.xyz":[146,831],"senda.pl":[147],"xcen.se":[148],"zsgarwolin.pl":[149,631],"limehd.tv":[150],"takealot.com":[151],"starofservice.com":[152],"lifemiles.com":[153,246,272],"tradingview.com":[154],"derma-line.gr":[155],"vlachakis-systems.com":[155],"works-hellas.com":[155],"sneltoner.nl":[156],"dacapopress.com":[157,158],"xham.live":[159],"xhamster19.com":[159],"xhamster3.com":[159],"59northwheels.se":[160],"kamera-express.be":[161],"bookings.hermesairports.com":[162],"vacanceo.com":[163],"scitec.it":[164],"afoto.cz":[165],"kektura.hu":[166],"viu.com":[167],"gasometer.de":[168,169,170],"skb-leasing.si":[171],"cotopaxi.com":[172],"rappjmed.ch":[173],"boogschietshop.nl":[174],"bafin.de":[176],"materna.de":[176],"jugend-praesentiert.de":[177],"pvcbuis.com":[178],"movetex.com":[179],"oeko-tex.com":[180],"touristik.at":[180],"united-internet.de":[180],"autoform.pl":[181],"innovationsstiftung-bildung.at":[182],"eltiempo.com":[183],"platforma.eb2b.com.pl":[184],"rovia.es":[184],"citaalen.com":[185],"zurueckzumursprung.at":[186],"ambassadorcruiseline.com":[187],"byggern.no":[188],"superalink.com":[189],"gobiernodecanarias.org":[190],"tesa.com":[191],"bolist.se":[192,194],"angelifybeauty.com":[193],"thebeerstore.ca":[195],"twenga.se":[196],"canalplus.com":[197,198,199,475],"de-de.eundl.de":[200],"webtrack.dhlecs.com":[201],"tutu.ru":[202],"octopusenergy.es":[203,276],"e-file.pl":[205],"gallmeister.fr":[206],"jbf.no":[207,208],"earnlab.com":[209],"kaffeediscount.com":[211],"kreativverliebt.de":[211],"shopforyou47.de":[211],"eurosender.com":[212],"homebrewwest.ie":[213],"eurac.edu":[214],"minfin.fgov.be":[215],"data.dtu.dk":[216,217],"drs.britishmuseum.org":[216,217],"researchrepository.ul.ie":[216,217],"myaccount.puffininsurance.com":[218],"cellcolabsclinical.com":[219],"50five.com":[221],"boosty.to":[222],"e-chladiva.cz":[222],"nhif.bg":[222],"mobiliteit.nl":[223],"newpharma.nl":[224,225,226],"airasia.com":[227],"hajduk.hr":[228],"cottonon.com":[229],"patientimages.yarraradiology.com.au":[230],"openweathermap.org":[231],"gdx.net":[233],"x-team.com":[234],"bafa.de":[235,419],"epidemicsound.com":[236],"ford-bathauer-bad-harzburg.de":[237],"ford-behrend-waren.de":[237],"ford-bunk-voelklingen.de":[237],"ford-jochem-stingbert.de":[237],"ford-ohm-rendsburg.de":[237],"ford-sg-pforzheim.de":[237],"anacondastores.com":[239],"antpool.com":[240],"falabella.com.co":[241],"sodimac.cl":[241],"ntvspor.net":[242,856],"ditchthelabel.org":[243],"macfarlanes.com":[244],"kyoceradocumentsolutions.cl":[245,395,396],"kyoceradocumentsolutions.de":[245,395,396],"f1store4.formula1.com":[247],"moonvalleynurseries.com":[248],"correosexpress.pt":[249],"esim.redteago.com":[250],"adidas.ca":[251],"adidas.co.in":[251],"adidas.com.au":[251],"adidas.com.my":[251],"adidas.es":[251],"adidas.nl":[251],"overleaf.com":[252],"opintopolku.fi":[253],"ponal.de":[254],"pacstall.dev":[255],"img.ly":[256],"dbnetbcn.com":[258],"lamparasherrero.com":[258],"ptittraindunord.com":[259],"reise.ruter.no":[260],"researchaffiliates.com":[261],"bayern.de":[262],"kb.uconn.edu":[263],"brunnenthal.at":[264],"bzgvin.it":[264],"ccvalleisarco.it":[264],"compact-shop.de":[264],"groedig.at":[264],"gvcc.net":[264],"santacristina.eu":[264],"vahrn.eu":[264],"memo-book.pl":[265],"americanexpress.ch":[266],"handelsbanken.se":[267,268],"studygo.com":[269,270,271],"stmas.bayern.de":[273],"cetaf.org":[274],"attend.techevents.informaconnect.com":[275],"posterstore.ch":[277],"posterstore.com":[277],"posterstore.hu":[277],"magyarorszag.hu":[278],"tek.fi":[279],"coseleurope.eu":[280],"vrsdigital.de":[281],"truewealth.ch":[284],"rtu.lv":[285],"vandalism-sounds.com":[286],"makeresearchpay.com":[287],"nucom.odoo.dev":[288],"waitrosecellar.com":[289,290,291,292],"forum.digitalfernsehen.de":[293],"dom.ria.com":[294],"ahepaseniorliving.org":[295],"benejamrefrigeracion.com":[295],"contaspoupanca.pt":[295],"francetvpub.fr":[295],"hagagruppen.se":[295],"hanse-haus-greifswald.de":[295],"kallidus.com":[295],"kinderleicht.berlin":[295],"kuopas.fi":[295],"vert.eco":[295],"bcs-express.ru":[296],"flyingpapers.com":[297],"region-bayreuth.de":[298],"bhaskar.com":[299,920],"beta.character.ai":[300,307],"rhein-pfalz-kreis.de":[301,302,303,304,305],"53.ru":[306],"71.ru":[306],"89.ru":[306],"voronezh1.ru":[306],"grass.io":[308,326],"fijiairways.com":[309],"renebieder.com":[310],"web.bunq.com":[311],"engeldirekt.de":[312],"random-group.olafneumann.org":[313],"eezy.nrw":[314],"rbinternational.com.pl":[315],"quantumcanary.org":[316],"openhardware.directory":[317],"optionsgroup.com":[318],"passport-photo.online":[319],"rodrigue-app.ct.ws":[319],"wales.nhs.attendanywhere.com":[320],"cultistcircle.com":[321],"musehub.com":[322],"kyutai.org":[323],"cricketgully.com":[324],"parrotsec.org":[324],"sberdisk.ru":[325],"gesundheitsmanufaktur.de":[327,342],"jibjab.com":[328],"goodpods.com":[329],"openwebui.com":[330],"energylevel.net":[331],"howtotestfrontend.com":[332],"gostanford.com":[333],"sportbooking.info":[334],"mangalib.org":[335],"titan.co.in":[336],"myoffers.smartbuy.hdfcbank.com":[337],"cvut.cz":[338,339,340],"adventurespiele.net":[341],"open24.ee":[342],"duck.ai":[343,729,927],"bunq.com":[344],"inceptionlabs.ai":[344],"mollie.com":[344],"jito.wtf":[345],"n.exchange":[346],"mamamia.com.au":[347],"keepersecurity.com":[348],"cwallet.com":[349],"app.klarna.com":[350,351,352],"aida64.com.ua":[353,354],"morowo.com.pl":[355,511],"superset.sh":[356],"fatalmodel.com":[357],"iscc-system.org":[358],"teknokutu.com":[359],"workwide.de":[360],"getyournec.scot":[361],"griffin.com":[362],"savvytime.com":[363],"techlicious.com":[363],"technicpack.net":[363],"dogtime.com":[363],"doka.com":[364,365,366],"scholpp.pl":[367],"deniswilliams.ie":[368],"globalfocusmagazine.com":[368],"ramotavla.se":[368],"upitrek.com":[368],"emminutritionals.com":[370],"lepetitchevrier.ch":[371],"tonis.ch":[372],"businesshemden.com":[373,374,375],"puzzleyou.com":[376],"puzzleyou.es":[377],"carsales.com.au":[378],"hifi-punkten.se":[379,380,381],"eurogamer.pl":[382,383,454,455,456,457],"eurogamer.pt":[382,383,454,455,456,457],"vg247.com":[382,383,454,455],"pjspub.com":[384],"vanlifecampers.com":[385],"vki.at":[386],"b-immobree.be":[387],"euromaster.de":[388],"ahrtal-klinik.de":[389],"alte-sennerei.com":[389],"pigu.lt":[390,391],"accace.com":[392],"akzent-magazin.com":[392],"antik-shop.de":[392],"betec.de":[392],"bierspot.de":[392],"blueoceangaming.com":[392],"bricksforge.io":[392],"brodbeck-dd.de":[392],"brunozimmer.de":[392],"crazeuk.com":[392],"crossculture-academy.com":[392],"domaintools.com":[392],"elisazunder.de":[392],"erlebnispark-ziegenhagen.de":[392],"financeads.com":[392],"flugschule-hochries.de":[392],"gasthaus-schmidmayer.de":[392],"gefahrgutjaeger.de":[392],"guiademayores.com":[392],"herrlichergarten.de":[392],"host.pl":[392],"ilyabiz.com":[392],"immobilien-skiba.de":[392],"imprimare3d.com":[392],"istdasvegan.eu":[392],"it-koehler.com":[392],"kbmv-matting.de":[392],"krefindo.de":[392],"lenovocampus.de":[392],"linzerbier.at":[392],"ltmemory.de":[392],"maniac.de":[392],"meinstream.net":[392],"missinfogeek.net":[392],"mummelito.de":[392],"ontuscia.it":[392],"philosophenlexikon.de":[392],"philosophia-perennis.com":[392],"piazzadeimestieri.it":[392],"playcentral.de":[392],"presto-personaldienste.de":[392],"randombrick.de":[392],"schwechater.at":[392],"senckenberg.de":[392],"sl-landschaftsgestaltung.de":[392],"spherity.com":[392],"spieltraum-berlin.de":[392],"spytunes.com":[392],"stadt-schoeneck.de":[392],"stefan-froescher.eu":[392],"stefaniegoldmarie.com":[392],"suedafrika-wein.de":[392],"suitapp.de":[392],"tanzschulebogner.de":[392],"volksfest-nuernberg.de":[392],"weber-senf.at":[392],"wind-craft.eu":[392],"yenivatan.at":[392],"zahnarzt-kuboth.de":[392],"zumkutscher.de":[392],"amway-lithuania.com":[393,394],"alueviesti.fi":[397,398,399],"kiuruvesilehti.fi":[397,398,399],"trading212.com":[402],"podimo.com":[403],"lefigaro.fr":[404,524],"filmweb.pl":[405],"all3dp.com":[406],"ellisphere.com":[407],"windhager.eu":[408],"banknorwegian.no":[409],"banknorwegian.de":[409],"egmont.com":[410],"nordiskfilm.com":[410],"refinery29.com":[411,832],"dr.dk":[412],"tumblr.com":[413,902],"softonic.com":[414],"tracker.fressnapf.de":[415],"1001jocuri.ro":[416,461,462],"1001jogos.pt":[416,461,462],"grajteraz.pl":[416,461,462],"spilxl.dk":[416,461,462],"scarlet.be":[416,676],"auf1.tv":[417,418],"schleswig-holstein.de":[419],"bfarm.de":[419],"ganztagsschulen.org":[419],"steuerbot.com":[420],"wesendit.com":[421,422],"vm.co.mz":[423,424],"ted.com":[425,426],"onswingers.com":[427],"obi.at":[428],"zus.pl":[429,430],"linasmatkasse.se":[431],"opendoors.org":[432],"eduskunta.fi":[433],"parliament.fi":[433],"feedbutler.app":[434],"elli.eco":[435],"pirha.fi":[436],"wero-wallet.eu":[437],"16100.fi":[438],"antallaktikaonline.gr":[439,440],"automobilovedily24.cz":[439,440],"pkwteile.at":[439,440],"united-domains.de":[441],"urlando.de":[442],"tirerack.com":[443],"garuda-indonesia.com":[444,445],"geneanet.org":[446],"inwerk.de":[447,644],"ifun.de":[448],"iphone-ticker.de":[448],"oloid.de":[448],"wasserkunst-hamburg.de":[448],"consent.formula1.com":[449],"behaarteladies.de":[450],"bizarrladies.de":[450],"devoteladies.de":[450],"hobbyladies.de":[450],"rasierteladies.de":[450],"schokoladies.de":[450],"jekabpils.lv":[451],"sydan.fi":[452],"flytap.com":[453],"kizi.com":[453],"nintendolife.com":[453],"oe24.at":[453],"player.pl":[453,855],"starwarscelebration.com":[453],"sweatybetty.com":[453],"tvn24.pl":[453,510,855],"vicko.gr":[458],"lachainemeteo.com":[459],"sanidirect.nl":[460],"vipera.com.pl":[463],"foto-tip.pl":[464],"plantica.pl":[464],"wetter.com":[465],"youmath.it":[466,744,762,763,764],"beursgorilla.nl":[467],"deichmann.com":[468,490,630],"protherm.ua":[468],"curacao.nu":[469],"primor.eu":[470,471],"fortune.com":[472],"manta.net":[473],"rb.cz":[474],"boursorama.com":[475,509],"midilibre.fr":[475,691],"orpi.com":[475],"web-agri.fr":[475],"safety.google":[476],"seb.lt":[477],"seb.ee":[477],"brico.be":[478,479],"bankinter.com":[480],"anwb.nl":[481],"vreden.de":[482],"cnmaarthouse.de":[483],"rtvutrecht.nl":[486],"consent.oe24.at":[487],"sourcepoint.sport.de":[487],"consent.finanzen.net":[487],"cmp-sp.siegener-zeitung.de":[487],"klarmobil.de":[487],"extrudr.com":[488],"versorgungslandkarte.de":[489],"sunderlandecho.com":[491],"northernirelandworld.com":[491],"lincolnshireworld.com":[491],"expansion.com":[492],"hornbach.nl":[493],"immowelt.de":[494],"fastnedcharging.com":[495],"issue-council.robertsspaceindustries.com":[496],"marca.com":[497],"faz.net":[498],"t3n.de":[499],"focus.de":[500],"kino.de":[501],"faszination-fankurve.de":[502],"consent.faz.net":[503],"automoto.it":[504],"studentagency.cz":[505],"consent.kino.de":[506],"tedbaker.com":[507],"antena3internacional.com":[508],"atresmediastudios.com":[508],"caracol.com.co":[508],"charentelibre.fr":[508],"cope.es":[508],"correryfitness.com":[508],"decathlon.nl":[508],"diariodenavarra.es":[508],"diariovasco.com":[508],"diepresse.com":[508],"edreams.de":[508],"filmstarts.de":[508],"hbvl.be":[508],"lavozdegalicia.es":[508],"libremercado.com":[508],"limburger.nl":[508],"los40.com":[508],"mediaset.es":[508],"multilife.com.pl":[508],"silicon.es":[508],"telequebec.tv":[508],"tf1.fr":[508],"ivoox.com":[509],"sudinfo.be":[509],"maxjeune-tgvinoui.sncf":[509],"cmp.svd.se":[512],"cmpv2.arnnet.com.au":[513],"cmpv2.tori.fi":[514],"app.one.telushealth.com":[515],"consent.geo.fr":[516],"consent.spielaffe.de":[517],"universumglobal.com":[518],"cmp.focus.de":[519,638],"posti.fi":[520,521],"tiempo.com":[522],"ignboards.com":[523],"volksfreund.de":[525],"pekro.cz":[526],"siegener-zeitung.de":[527],"wavecon.de":[528],"falatozz.hu":[529],"hsbcnet.com":[530],"living24.uk":[531],"ubi.com":[532,533,534,535,536],"gutefrage.net":[537],"gamestar.de":[538,539,555],"unity.com":[540],"bepanthen.com.au":[540],"berocca.com.au":[540],"claratyne.com.au":[540],"gemini.pl":[540],"groceries.asda.com":[540],"nokia.com":[540],"oneweb.net":[540],"popularmechanics.com":[540],"spirit.com":[540],"swisscom.ch":[540],"vattenfall.de":[540],"winparts.fr":[540],"nectar.com":[540],"telsy.com":[541],"tim.it":[541],"clickmed.ro":[542],"dedoorbraak.be":[543],"schaette.de":[544],"fitnessfoodcorner.de":[545],"cart-in.re":[546,679],"character.ai":[547],"lepermislibre.fr":[548],"informazione.it":[549,550],"video.lacnews24.it":[549,550],"online.no":[551],"ticket-plus.app":[552],"estrategiasdeinversion.com":[553],"multitronic.fi":[554],"regjeringen.no":[556],"mywot.com":[557],"sailgp.com":[558,559],"vivenu-tickets-usa.sailgp.com":[560],"wells.pt":[561],"hfm.com":[562],"effectiefgeven.be":[563],"bandenconcurrent.nl":[564],"makro.cz":[565],"akkushop.dk":[566],"batterie-boutique.fr":[566],"evzuttya.com.ua":[567],"eobuwie.com.pl":[567],"obuvki.bg":[567],"m-app.volders.de":[568],"gesipausa.com":[569],"metlifeeap.one.telushealth.com":[570],"elavon.ie":[571,582],"danskeci.com":[573],"gewerbegebiete.de":[574],"capaciteitentestoefenen.com":[575],"gasterijkruisberg.nl":[575],"skinnyminds.nl":[575],"back2front.be":[575],"huispromotie.nl":[575],"automathoogeveen.nl":[575],"jenrmarketing.nl":[575],"mainova.de":[576],"consent.helagotland.se":[577],"toto.nl":[578],"gekko-computer.de":[579],"jysk.al":[580],"jimms.fi":[581],"fortuluz.es":[581],"leetchi.com":[583],"interhyp.de":[584],"stiwa.com":[585],"sr-ramenendeuren.be":[586],"otpportalok.hu":[587,588,925],"spp.nextpit.it":[589],"benu.cz":[590],"ludvika.se":[591],"tkb.ch":[592],"oem.ee":[593],"app.lepermislibre.fr":[594],"cmp.klart.se":[595],"boerse-stuttgart.de":[596],"inovelli.com":[597],"seasungames.com":[598],"coolbe.com":[599],"citizenwatch.eu":[600],"clickskeks.de":[600],"profesia.cz":[601],"augsburger-allgemeine.de":[602],"taxinstitute.ie":[603],"easyparts-rollerteile.de":[604,605],"vevovo.be":[606,607],"wirkaufendeinauto.at":[606,607],"wijkopenautos.nl":[606,607],"topautoosat.fi":[608,919],"antallaktikaexartimata.gr":[608,919],"nuovifarmaciepatite.it":[609],"verdelab.it":[609],"amitek.it":[609],"frigoplanet.it":[609],"borgomontecedrone.it":[610],"eam.de":[611],"mfr-charentay.fr":[612],"rsag.de":[613],"isstbn.cz":[614],"aljaoptik.cz":[614],"chorvatsko.org":[614],"penzionudvojice.cz":[614],"icmjh.cz":[614],"dja.cz":[614],"start-nrw.de":[615],"newsello.pl":[616],"porp.pl":[617],"wassererleben.ch":[618],"play-asia.com":[619],"ether.fi":[620],"maif.fr":[621],"meteo.tf1.fr":[621],"cosmosdirekt.de":[622],"cowaymega.com":[623,692],"formswim.com":[623],"hairtalk.se":[623],"peopleofshibuya.com":[623],"tbco.com":[623],"tepedirect.com":[624],"vitabiotics.com":[624],"neonet.pl":[625],"incomeshares.com":[626,627],"invidis.com":[628],"malaikaraiss.com":[628],"apk-vk.at":[629],"pensjonistforbundet.no":[632],"home-connect.com":[633],"slimbee.cz":[634],"ticsante.com":[635],"athlon.com":[636],"myguide.de":[637],"tvp.info":[639],"mediathek.lfv-bayern.de":[640],"bluelightcard.com.au":[641],"autonet-group.ro":[642,643],"monolithdesign.it":[645],"casper.network":[646],"garante.es":[647,648],"misspap.com":[649,650],"bigsim.de":[651],"handyvertrag.de":[651],"tnt.com":[652],"uzafoundation.be":[653],"uzajobs.be":[653],"roborock.com":[654],"vejdirektoratet.dk":[655,674],"strumentimusicali.net":[656],"zdfheute.de":[657],"rehadat-hilfsmittel.de":[658],"sparbankenbergslagen.se":[659],"sodradalarnassparbank.se":[659],"salasparbank.se":[659],"mjobackssparbank.se":[659],"sparbankentranemo.se":[659],"sparbankenskaraborg.se":[659],"sparbankenrekarne.se":[659],"sparbankenenkoping.se":[659],"awwwards.com":[660],"artifica.fr":[661],"theoceancleanup.com":[662],"villihinta.fi":[663],"nttgame.com":[664],"lassuranceretraite.fr":[665],"mojanorwegia.pl":[666],"aghotelspa.com":[667],"heckenpflanzen-heijnen.de":[668],"caixabank.es":[669],"ioplus.nl":[670,671],"cyberport.at":[672],"druni.es":[673,680],"thewutangclan.com":[675],"realhotelsgroup.com":[677],"profpneumologia.it":[678],"muevo.es":[678],"uco.cat":[678],"biotropica.fr":[678],"desfiladeroediciones.com":[678],"dunamys.inf.br":[678],"eb2b.com.pl":[678],"emalec.com":[678],"farmarsketrhyfuturum.cz":[678],"handelskammaren.com":[678],"hummer.cz":[678],"icld.se":[678],"filmfund.lu":[681],"puresurfcamps.com":[682],"uni-tuebingen.de":[682],"kwizard.hr":[683],"caisse-epargne.fr":[684],"winparts.ie":[685],"chronext.fr":[686],"check24-partnerprogramm.de":[687,688],"electrope.com":[689],"martelaoutlet.fi":[690],"technomarket.bg":[693],"maestroelectronics.com":[694],"housebrand.com":[695,696],"rajsvitidel.cz":[697],"archon-studio.com":[700],"llama.com":[701],"energiedirect-bayern.de":[702],"zonercloud.com":[703],"easygo.pl":[704,705,706,707],"wp.pl":[704,705,706,707],"money2money.com.pl":[705,706,707],"allani.pl":[705,706,707],"altibox.no":[708],"gota.io":[709],"entrio.hr":[710],"pizzahut.fi":[711],"bensbergerbank.de":[712],"eu-banking.de":[712],"genobamuc.de":[712],"genobank-unterallgaeu.de":[712],"hdh-voba.de":[712],"huettenberger-bank.de":[712],"meinebank.de":[712],"raiba-aindling.de":[712],"raiba-aitrang-rud.de":[712],"raiba-alsbach.de":[712],"raiba-buehlertal.de":[712],"raiba-neustadt.de":[712],"raibalauenburg.de":[712],"raibamol.de":[712],"raiffeisenbank-plankstetten.de":[712],"raiffeisenbank-westallgaeu.de":[712],"rb-ah.de":[712],"rb-allgaeuerland.de":[712],"rb-as.de":[712],"rb-beuerberg.de":[712],"rb-chiemgau-nord.de":[712],"rb-denzlingen-sexau.de":[712],"rb-elln.de":[712],"rb-gsd.de":[712],"rb-hardt-bruhrain.de":[712],"rb-hfw.de":[712],"rb-lechrain.de":[712],"rb-lorup.de":[712],"rb-nahe.de":[712],"rb-niedere-alb.de":[712],"rb-os.de":[712],"rb-sued-oal.de":[712],"rb-uz.de":[712],"rb-wegscheid.de":[712],"rbok.de":[712],"rbtodenbuettel.de":[712],"v-mn.de":[712],"vb-ascheberg-herbern.de":[712],"vb-bocholt.de":[712],"vb-halle.de":[712],"vb-iw.de":[712],"vbdonw.de":[712],"vbhaseluenne.de":[712],"vbnh.de":[712],"vbohz.de":[712],"vbplus.de":[712],"vbsuedemsland.de":[712],"vbu-volksbank.de":[712],"vereinte-volksbank.de":[712],"voba-mg.de":[712],"voba-sh.de":[712],"volksbank-backnang.de":[712],"volksbank-dresden-bautzen.de":[712],"volksbank-ettlingen.de":[712],"volksbank-freiburg.de":[712],"volksbank-jever.de":[712],"volksbank-langendernbach.de":[712],"volksbank-luebeck.de":[712],"volksbank-sulmtal.de":[712],"volksbank-thueringen-mitte.de":[712],"volksbank-wittgenstein.de":[712],"vr-bank-erding.de":[712],"vr-bank-nordrhoen.de":[712],"vr-bank-wuerzburg.de":[712],"vr-nopf.cz":[712],"vr-partnerbank.de":[712],"vrb-meinebank.de":[712],"vrbank-ffb.de":[712],"vrbank-hw.de":[712],"vrbank-ke-oa.de":[712],"vrbank-suedoldenburg.de":[712],"vreg.de":[712],"sparda-sw.de":[712],"bib-fairbanking.de":[712],"skbwitten.de":[712],"healf.com":[713,714],"teippimestarit.fi":[715],"imaios.com":[716],"avinor.no":[717],"resume.io":[718],"whatsmyname.app":[719],"anvelopelider.ro":[720],"bandenleader.nl":[720],"padangulyderis.lt":[720],"tyreleader.ie":[720],"bt.dk":[721],"frenchbee.com":[722],"scandinavianoutdoor.fi":[723],"ixolabs.ai":[724],"aftonbladet.se":[725],"svd.se":[725],"gowinston.ai":[726],"eventim.ro":[727],"finna.fi":[728],"vpg.no":[730,731,732],"infopannes.solutions.hydroquebec.com":[733],"profit.ro":[734],"duunitori.fi":[735],"hintaseuranta.fi":[736],"diaforetiko.gr":[737,738],"elizabeth-mitchell.org":[737,738,773],"badayak.com":[737],"privivkainfo.ru":[737,776,780,793],"certificationexamanswers.890m.com":[737],"cookhero.gr":[737],"letsdownloads.com":[737],"luyenthithukhoa.vn":[737],"ribbelmonster.de":[737],"usmleexperiences.review":[737],"yeane.org":[737],"answersafrica.com":[737],"practicetestgeeks.com":[737,766],"serwis-zamkow.com":[737],"daum.net":[737,749],"followmikewynn.com":[737,746],"aileen-novel.online":[737,867],"stockpokeronline.com":[737],"stiridinromania.ro":[737],"paidiatreio.gr":[737,896],"dollarvr.com":[737,739,759],"scarysymptoms.com":[737,899],"battle-one.com":[738,742],"raccontivietati.com":[738],"dialectsarchive.com":[738,774],"flinsetyadi.com":[739,740,741],"eurooptyk.com.pl":[740,752],"iptv4best.com":[740,752],"tiempo.hn":[740,752],"tipssehatcantik.com":[740,752],"riwyat.com":[740,752],"ncert-solutions.com":[740,752],"flashdumpfiles.com":[740,752],"alphagirlreviews.com":[740,752],"kitchennovel.com":[740,752],"codedosa.com":[740,752],"liveyourmaths.com":[740,752],"tempatwisataseru.com":[740,752],"kritichno.bg":[740,752],"psihologiadeazi.ro":[741,752,753],"wikibious.com":[741,758],"filmpornoitaliano.org":[742,743,744],"verselemzes.hu":[742,744,746,767,770,771,798],"coag.pl":[742],"masuit.com":[742,772],"meteoblue.com":[745],"deccanherald.com":[747],"banglainsider.com":[748,749,777],"desijugar.net":[748],"abstream.to":[748],"radio5.com.pl":[749],"trentino.pl":[749],"elektro-plast.com.pl":[749],"courseware.cemc.uwaterloo.ca":[749],"mocah.org":[749,879],"warning.or.kr":[749],"magesy.blog":[750,751],"v-o-e-unblock.com":[751,755],"voe-un-block.com":[751,755],"voeunblck.com":[751,755],"seriesperu.com":[751,800,802],"newslive.com":[751],"livenewschat.eu":[751],"kwik.cx":[751],"fjordd.com":[751,901],"viveretenerife.com":[754],"freewaysintl.com":[754],"streamvid.net":[754,799],"freewatchtv.top":[754,803],"movy.sx":[754],"canale-tv.net":[754,795,822,826],"rd-s.live":[754],"tvonline24.net":[754],"script-stack.com":[754,760],"digitalfernsehen.de":[754],"playmogo.com":[754,789],"vidply.com":[754,789],"wpchen.net":[754],"readnovel.com":[754,876],"bianity.net":[754],"mkv-pastes.com":[754,763],"all4pets.com.pl":[754],"nettv4u.com":[754,757],"bigulnews.tv":[756,778],"erinsakura.com":[757],"globo.com":[757],"foodie.com":[757],"healthdigest.com":[757],"looper.com":[757],"slashgear.com":[757],"thelist.com":[757],"women.com":[757],"wrestlinginc.com":[757],"bloomberglinea.com":[757],"hdrez.com":[758],"eoreuni.com":[758],"mbs.jp":[758],"romprovider.com":[758],"shumilou.com":[761],"dba-oracle.com":[765],"naukridisha.in":[766],"ouasafat.com":[766],"talpo.it":[768],"paesifantasma.it":[768],"sbbrisk.com":[769,794],"streamsb.net":[769,794],"yeuphimmoik.com":[770],"delicateseliterare.ro":[770],"mcocguideblog.com":[775],"vercalendario.info":[779],"readawrite.com":[781,782,783,784,785,786,787],"watch.lonelil.com":[788],"vidembed.me":[789],"thememypc.net":[790],"descargatepelis.com":[791,792],"film4e.com":[796],"edailybuzz.com":[797],"cespun.eu":[800],"ilsole24ore.com":[801],"thestar.com.my":[801],"netuplayer.top":[803],"abysscdn.com":[803],"ing-sat.hu":[804,805],"noweconomy.live":[805],"cda-hd.cc":[805],"viewing.nyc":[806],"autopareri.com":[806],"studyrankers.com":[807],"radartest.com":[808],"infotrucker.ro":[809],"world-novel.fr":[810,811,812,815,816,817],"1shows.ru":[810,811,812,813],"firestream.to":[810,811,812],"mostream.us":[814],"keytube.net":[818],"s.awa.fm":[819],"hoyolab.com":[820,821],"bandwagon.asia":[823],"radnuk.com.ua":[824,825],"cdniptvpotok.com":[826],"hotelki.tv":[826],"incvideo1.online":[826],"magtv.top":[826],"mediamaniya.site":[826],"tennis-live.su":[826],"tvtut.top":[826],"minochinos.com":[826],"historicaerials.com":[827],"airnavradar.com":[828],"yuuki.me":[829],"flagle.io":[830],"azlyrics.com":[832],"forums.sherdog.com":[832],"fbref.com":[832],"essencestudios.com":[832],"neoseeker.com":[833,834],"filefox.cc":[835],"tekstowo.pl":[836],"hqq.tv":[837],"portalportuario.cl":[838],"justtrucks.com.au":[839],"halotracker.com":[840],"102bank.com":[840],"pc3mag.com":[841],"spookshow.net":[842],"juancarlosmolinos.net":[843],"upsrtconline.co.in":[844],"carsguide.com.au":[845],"boerse-express.com":[846],"anime2you.de":[847],"fin24.com":[848],"cepuluh.com":[849],"playonlinux.com":[850],"bold.dk":[851],"venusarchives.com":[852],"impotsurlerevenu.org":[853],"fontsfree.pro":[854],"photoshop-online.biz":[857],"themeparktourist.com":[858],"nwherald.com":[859],"motortrader.com.my":[860],"unixhow.com":[861],"anauk.net":[862],"bonobono.com":[863],"bdb.com.pl":[864],"bendigoadvertiser.com.au":[865],"android1pro.com":[866],"comprerural.com":[868],"xtv.cz":[869],"nbcsportsedge.com":[870],"allmovie.com":[871],"fauxid.com":[872],"imooc.com":[873],"peekme.cc":[874],"commandlinux.com":[875],"spanishdict.com":[877],"thinkamericana.com":[878],"c4ddownload.com":[880],"leeyiding.com":[881],"titulky.com":[882],"gamingsinners.com":[883],"acupoffrench.com":[884],"novelpia.com":[885,886,887,888,889],"unlimitedfiles.xyz":[890],"iskandinavya.com":[891],"amarillo.com":[892],"augustachronicle.com":[892],"cheboygannews.com":[892],"columbiadailyherald.com":[892],"coshoctontribune.com":[892],"enterprisenews.com":[892],"eveningsun.com":[892],"fosters.com":[892],"heraldmailmedia.com":[892],"lohud.com":[892],"mcdonoughvoice.com":[892],"metrowestdailynews.com":[892],"mycentraljersey.com":[892],"onlineathens.com":[892],"publicopiniononline.com":[892],"reporternews.com":[892],"rrstar.com":[892],"sctimes.com":[892],"southcoasttoday.com":[892],"thegardnernews.com":[892],"thegleaner.com":[892],"thepublicopinion.com":[892],"slideshare.net":[893,894],"bolugundem.com":[895],"mgsm.pl":[897],"onlinegiftools.com":[898],"brutal.io":[900],"f2movies.ru":[903],"putlockernew.vc":[903],"vidstream.pro":[903],"sherdog.com":[904],"cbr.com":[905,906],"screenrant.com":[905,906],"simpleflying.com":[905,906],"puzzle-galaxies.com":[907],"puzzle-tapa.com":[907],"d4armory.io":[908],"teller.jp":[909],"patreon.com":[910],"readcomiconline.li":[911],"abema.tv":[912,922],"manhwa18.cc":[913],"vyvymanga.net":[914],"smalley.com":[915],"nebula.tv":[916,917,928],"dropbox.com":[918],"modxvm.com":[921],"foodnavigator.com":[923],"mandiner.hu":[924],"homesandgardens.com":[926],"itpro.com":[926],"shortlist.com":[926],"techradar.com":[926],"elektroda.pl":[929],"alphacoders.com":[930],"dokkandb.com":[931],"flixdrop.cyou":[932,933],"fsicomics.com":[934],"liddread.com":[935]},"not":{}});
