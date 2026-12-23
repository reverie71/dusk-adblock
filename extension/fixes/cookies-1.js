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
})({"fixes":[["cookie","fig_save_consent","iTTPgpSWqAGGcd3vV88zNDbHsABxE1hB","1year"],["cookie","euconsent-v2","CPubvkAPubvkAAHABBENDMCgAAAAAAAAAB5YAAAAAAAA.YAAAAAAAAAAA","1year"],["cookie","PUR_SUBSCRIPTION","PREMIUM"],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false}","1year"],["cookie","viucom-cookie-accept","[\"technical_necessary\"]"],["cookie","BN.User.CookieConsent","CAE%3D"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:6}","1year"],["click",[".cmp__dialog-footer-buttons > .is-secondary"]],["cookie","euconsent-v2","CP2KIMAP2KIMAAHABBENAcEgAAAAAAAAAAiQAAAAAAEEoAMAARBqDQAYAAiDUKgAwABEGopABgACINQ6ADAAEQaiEAGAAIg1BIAMAARBqGQAYAAiDUAA.YAAAAAAAAAAA","1year","","domain","softonic.com"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"]],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["local","isTrackingAllowed","false"],["local","trackingAllowedOrDeniedAt","$currentISODate$"],["cookie","gsbbanner","closed"],["local","cookies","{\"essential\":true,\"performance\":false,\"marketing\":false}"],["local","cookieManagement","{\"googleAnalytics\":false,\"facebook\":false}"],["local","legalsAccepted","true"],["cookie","cookieBasicConsent","accepted","",""],["cookie","cookiePolicyAcceptedDate","$currentISODate$"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0004%3A0%2CC0003%3A0","","","domain","ted.com"],["cookie","cookie_4_cookie","%7B%22onswingers%22%3Atrue%2C%22google-analytics%22%3Afalse%7D","","","domain","onswingers.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","COOKIE_CONSENT","%7B%22ANALYTICS%22%3Afalse%7D","","","domain","zus.pl"],["cookie","COOKIE_CONSENT_EZUS","{\"FUNCTIONAL\":true,\"ANALYTICS\":false}","","","domain","zus.pl"],["local","reduxStore","{\"tracking\":{\"consents\":{\"All\":false,\"functional\":false,\"Segment.io\":true},\"dialog\":{\"open\":false,\"dirty\":false},\"isConfigured\":true},\"loyalty\":{\"hasSeenLoyaltyPage\":false}}"],["cookie","cookify","eyJuZWNlc3NhcnkiOnRydWUsIm1hcmtldGluZyI6ZmFsc2UsInZpZXdlZCI6dHJ1ZX0=","1year"],["cookie","eduskunta_cookie_consent","cookie-consent_rejected","5259487"],["local","consent","{\"statistics\":false}"],["cookie","elli_cookie_consent","[\"ESSENTIAL\"]","1year"],["cookie","p_cc","min","1year"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["cookie","cookie_consent","eyJpdiI6ImwwWXVzYitiUmpWSDJmMWtkdHMvanc9PSIsInZhbHVlIjoicERPYnN6akRVbCttQVBaSHhMTzd3TW4xZGJTVWxqK2JwTlNYWjhlZ29JanVXOWdQU2x5RVhaRVpuR0l3QjBYOSIsIm1hYyI6ImM4YmU4OTYzZjYwODEyMmRlMmFmZjU1ZmE0YjcyZDA0ZmQ2MmEyOWZhNjA5NzA4ZGQwOWY2NzgyNjEwOTBhMDAiLCJ0YWciOiIifQ%3D%3D","1year","","reload","1"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",[".cookie-layer-dialog button.confirm-selection"]],["cookie","urlando_consent","{\"analytics\":false,\"marketing\":false,\"timestamp\":\"$currentISODate$\"}"],["click",["#meru-cm button.meru-cc__bn[aria-label=\"Reject All\"]"],"","2000"],["cookie","consent:cookie","{\"essentialCookies\":true,\"marketingCookies\":false,\"analyticCookies\":false,\"consentStatus\":\"Rejected\",\"id\":\"\"}","","","domain",".garuda-indonesia.com"],["local","cookies","agree"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","cookieconsent_status","deny","",""],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["button[aria-label=\"Essential only cookies\"]"]],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","allowCookies","{\"uvc\":true,\"__cfduid\":true}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A1","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","ConsentChecked","{\"userHasSetCookies\":true,\"functionalityCookies\":true,\"statisticCookies\":false,\"marketingCookies\":false}","","","reload","1"],["local","appconsent","{\"consents\":{},\"i18n\":{},\"ui\":{},\"vendorlist\":{},\"CMP_VERSION\":10,\"xchange\":{},\"events\":[],\"client\":{\"externalIds\":{},\"floatingPurposes\":[{\"id\":\"\",\"version\":0}],\"floatingPurposesConsent\":[{\"extra_id\":\"\",\"type\":0,\"given_at\":null,\"version\":0}]},\"consentstring\":\"CPzBFAAPzBFAAACAKAFRDUCoAAAAAH_AAAqIIzNF_H_dSSNj8X5_Yft0eY1P5dAz7uQxBhaJg6QFyBLEsJwXwmAIIEnqAKgKGBIEskJAIQBlCAHABUEAYIEBISGMAEAQIQAAJiAEEEERAmJICBBJG4AgEAIQglgCABQAgAsESFsoQMhAAIAABUJAAAgggIABAgAIBDAAQAAAAAAAAgAAEAAAAAAAAAAEABBHYAkw1LiABsiAkJpAwigRAjCIICKBQAAACQMEAACQIAlBGASgwAQAgRQAEBAAAAFEAAAAAAIAEIAAgACBAABAIBAAAABAAAAAQAAAgAIAQAAAABADAEAABAAAAAAACAECEIAAIACAgAAgAEAIAAAAAAIBAIBAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAgAAAA.YAAAAAAAAAAA\",\"consentstringUpdatedAt\":{}}"],["cookie","cookiepreferences","necessary#true|marketing#false"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["click",[".cmp-scroll-padding .cmp-info[style] #cmp-paywall #cmp-consent #cmp-btn-accept"],"","2000"],["click",["button#pt-accept-all"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["cookie","amcookie_allowed","0","",""],["local","am-last-cookie-acceptance","$now$"],["click",[".privacy-popup > div > button"],"","2000"],["local","cookie_setting","{\"analytical_cookies\":false,\"functional_cookies\":true}"],["cookie","rwc","%7B%22data%22%3A%5B%7B%22code%22%3A%22analytics%22%2C%22permissions%22%3A%5B%5D%7D%2C%7B%22code%22%3A%22marketing%22%2C%22permissions%22%3A%5B%5D%7D%5D%2C%22common%22%3A%7B%22accepted%22%3A1703366235541%7D%7D"],["click",[".didomi-continue-without-agreeing"],"","1000"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["cookie","SEBConsents","%7B%22version%22%3A%222%22%2C%22consents%22%3A%7B%22mandatory%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%2C%22simplified_login%22%3Atrue%7D%7D"],["cookie","CookieConsentLevel","functional_analytics"],["cookieAndReload","CookieNotificationSeen","1","",""],["cookie","bkpolicy","aceptacion=selectiva//tecnicas=si//personalizacion=si//analiticas=no//publicitarias=no//version=0","","","domain","bankinter.com"],["cookie","cookie-policy-agreement","%7B%22REVISION%22%3A20%2C%22consentLevel%22%3A1%7D"],["local","persist:privacy","{\"allowExternalContent\":\"false\",\"allowTracking\":\"false\",\"allowFunctionalCookies\":\"true\",\"allowRequiredCookies\":\"true\",\"showConsentBanner\":\"false\",\"_persist\":\"{\\\"version\\\":-1,\\\"rehydrated\\\":true}\"}"],["local","cookieSettings","{\"fullOptIn\":false,\"googleAnalytics\":false,\"facebookTrackingPixel\":false,\"googleAds\":false}"],["cookie","CookieConsentV2","YES%2CTOI","","","domain","matkahuolto.fi"],["cookie","CookieConsent","mandatory|external"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","cc_cookie","{\"categories\":[\"necessary\"],\"level\":[\"necessary\"],\"revision\":1,\"data\":null,\"rfc_cookie\":true,\"consent_date\":\"1\",\"consent_uuid\":\"1\",\"last_consent_update\":\"1\"}"],["cookie","dp_cookieconsent_status","{\"status\":\"approved\",\"checkboxes\":[{\"name\":\"statistics\",\"checked\":false},{\"name\":\"marketing\",\"checked\":false},{\"name\":\"functional\",\"checked\":true},{\"name\":\"read-speaker\",\"checked\":true}]}"],["click",["button.decline-all"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",["button[id=\"ue-accept-notice-button\"]"],"","2000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-accept-all-button\"]"],"","1000"],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:true}"],["cookie","pleaseFix.privacy","{%22analyticsCookie%22:false%2C%22personalisationCookie%22:false%2C%22targetedAdvertisingCookie%22:false%2C%22multimediaPlayerCookie%22:true}"],["click",["button[action-name=\"agreeAll\"]"],"","1000"],["cookie","consentUUID","798788d9-0aa9-4d39-b8f0-edb272b7ca39_32_38"],["cookie","consentUUID","9a37eb15-cd55-4e72-9073-e7c42c5998fd_32_38"],["cookie","consentUUID","a33808b0-2dce-4060-80a8-0e9d829383ef_34_38"],["cookie","consentUUID","8717f4cd-f101-4527-9818-21e1be78a1ef_32_38"],["cookie","consentUUID","8ec72931-7f30-41ee-8e7a-3eeed042376e_32_33_38"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Reject all\"]"],"","1000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["cookie","CONSENTMGR","c1:0|c6:0|c9:0|ts:1718751098255|consent:false|id:01902d7e715a00551abb1b4878180206f003606700fb9","","","domain",".tedbaker.com"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["set","__tcfapi_user_acctepted","true"],["local","df-cookies-allowed","{\"functional\":true,\"analytical\":true}"],["local","show_consent_modal","1"],["click",["button[title=\"Godkänn alla cookies\"]"],"","1000"],["click",["button[title=\"I Agree\"]"],"","1000"],["click",["button[title=\"Hyväksy kaikki\"]"],"","1000"],["click",["button[aria-label=\"Allow essential cookies only\"]"],"","1000"],["click",["button[title=\"Accepter\"]"],"","1000"],["click",["button[title=\"Accept All & Close\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year","","domain","posti.fi"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0003%3A1%2CC0002%3A0%2CC0004%3A0%2CC0005%3A0","1year","","domain","posti.fi"],["click",["button#btn-gdpr-accept"],"","1500"],["cookie","boards-eu-gdpr","eu","","","domain","ignboards.com","reload","1"],["click",["button.button__acceptAll"],"","1000"],["click",["custom-button[id=\"consentAccept\"]"],"","1000"],["cookie","ck","bbc3afa1f99650a097dc655e829ea82db262c98c%7Ee452fcf3a43bf2d79554343150020333","","","reload","1"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","_pm_datenschutz_cookie","80ce7170aa:false;4b086eb24b:true;3a0521a8ad:false","","","reload","1"],["cookie","cookieAccepted","required,functional","","","reload","1"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["cookie","UBI_PRIVACY_AA_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_ADS_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_CUSTOMIZATION_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_POLICY_ACCEPTED","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_POLICY_VIEWED","true","","","domain","ubi.com"],["click",["a.cmptxt_btn_yes"]],["click",[".cmp-accept"],"","2500"],["click",[".cmp-accept"],"","3500"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","ClickMed_cookie_consent","1-e18b7d57b26905f5036b3beb3df83214","","","reload","1"],["cookie","consent-policy","{\"ess\":1,\"func\":0,\"anl\":0,\"adv\":0,\"dt3\":1,\"ts\":99535825}"],["click",["a.cookie-permission--accept-button"],"","1600"],["click",["button.pixelmate-general-deny"],"","1000"],["click",["a#cookies-consent-essential"],"","1000"],["cookie","cookie_consent_v1","reject_all"],["click",["button[aria-label=\"Close\"]"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["a[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","consentCookieV2","{\"consentAnalytics\":false,\"consentAds\":false,\"functionality_storage\":true,\"security_storage\":true,\"personalization_storage\":true,\"ad_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false,\"analytics_storage\":false}","15778476"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["click",["button[id=\"userSelectAll\"]"],"","1000"],["cookie","cookies_consent_disclaimer","closed","","","reload","1"],["cookie","cookieConsent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","sgp-cp-acceptance","true","",""],["local","cookies-consent-674994311cb8576b78bbaad6","{\"functional\":true,\"performance\":false,\"marketing\":false}"],["click",["button.CybotCookiebotDialogBodyButton"],"","1000"],["cookie","orejime","{\"functional\":true,\"analytical\":false,\"marketing\":false,\"targeting\":false,\"analytical_and_marketing_and_targeting\":false}"],["click",["button#btn-reject-all"],"","1000"],["click",["button[data-consent-trigger=\"1\"]"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","klaro","{\"awin\":false,\"bing\":false,\"google-ads-conversion\":false,\"adobe-typekit\":true,\"amplitude\":false,\"google-analytics\":true,\"gtm\":true,\"vwo\":true,\"hotjar\":false}"],["click",["button.cm-btn-accept"],"","1000"],["local","lw-cookie-policy-preferences","{\"mandatory\":true,\"functional\":false,\"analytical\":false,\"lastModified\":$now$}"],["cookie","cookiesPolicy","{\"analytics\":false,\"marketing\":false,\"functional\":false,\"essential\":true}"],["cookie","cookie-agreed","2","",""],["cookie","cookie-agreed-version","1.0.0"],["click",["button#button-accept-necessary"],"","1500"],["click",[".open > ng-transclude > footer > button.accept-selected-btn"],"","1000"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:0%7Cc7:0%7Cc8:0%7Cc9:0%7Cc10:0%7Cc11:0%7Cc12:0%7Cc13:0%7Cc14:0%7Cc15:0%7Cc16:0%7Cts:1771500110005%7Cconsent:true"],["click",["button[title=\"Jag godkänner\"]"],"","1000"],["cookie","nlportal.cookieConsent","basis"],["click",["button#DenyAll"],"","1000"],["click",["button.gdpr-btn.gdpr-btn-white"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","gdpr_preferences","{\"consent\":false,\"pref\":{\"analytics\":0,\"targeting\":0,\"thirdparty\":0},\"ts\":1}"],["cookie","LeetchiRGPDCookie","{\"security\":true,\"analytics\":false,\"marketing\":false}"],["click",["button#cm-btnRejectAll"],"","1000"],["cookie","siwa-cb","media=true,essentials=true"],["click",["button.cky-btn-reject"],"","1000"],["cookieAndReload","cookie_prod","1","",""],["cookie","cookie_time_prod","$now$"],["click",["button[title=\"Accettare e continuare\"]"],"","1000"],["click",["button[name=\"rejectAll\"]"],"","1000"],["click",["button.env-button--primary"],"","1000"],["cookie","_cfy_cc","%7B%22Consents%22%3A%7B%22essential%22%3Atrue%2C%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%7D%7D","","","reload","1"],["cookie","cookieConsent","functional=1&analytics=0&marketing=0&updated=1","","","reload","1"],["click",["button[data-testid=\"cookie-modal-actions-decline\"]"],"","1000"],["click",["button[aria-label=\"Godkänn alla\"]"],"","1000"],["cookie","COOKIE_CONSENT","ALLOW_REQUIRED","","","reload","1"],["click",["button[data-testid=\"reject-all-cookies-button\"]"],"","1000"],["cookie","cookie_flag","{\"necessary\":1,\"analytics\":0}"],["click",["div.rejectLink___zHIdj"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button#pgwl_pur-option-accept-button"],"","1800"],["click",["a.disable-cookies"],"","1000"],["click",["button.btn_cookie_savesettings"],"","500"],["click",["button.btn_cookie_savesettings"],"","750"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["cookie","waconcookiemanagement","setwcmmints1"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a[data-button-action=\"essential\"]"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["session","_pv_CookieOptInt","closed"],["click",["div[onclick=\"javascript:ns_gdpr();\"]"],"","1000"],["click",["button.cookies-banner__button"],"","1000"],["click",["button#btn-accept-required-banner"],"","1000"],["click",["button.acbut.continue"],"","1000"],["cookie","EtherFiGDPR","{\"functionalEnabled\":true,\"analyticsEnabled\":false}"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["local","user_cookies_acceptance","{\"necessary\":true,\"analytics\":false,\"functional\":false,\"marketing\":false}"],["local","policyAccepted","true"],["local","policyAcceptedDate","$currentDate$"],["click",["a#CookieBoxSaveButton"],"","1000"],["cookie","cb_permissions","[\"Notwendige\"]"],["click",["a[onclick=\"consentLayer.buttonAcceptMandatory();\"]"],"","1000"],["cookie","cookieControlPrefs","[]"],["cookie","cookieControl","true","",""],["cookie","cookieConsent","{\"necessary\":true,\"analytics\":false,\"personalize\":false,\"marketing\":false}"],["click",["button.js-deny"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["button#consentRefuseAllCookies"],"","1000"],["click",["button[data-cookie-consent-accept-necessary-btn]"],"","1000"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",["button.accept-all"]],["click",["div.tvp-covl__ab"],"","1000"],["click",["a.-confirm-selection"],"","1000"],["cookie","privacy","{\"cga\":0,\"cgc\":0,\"cfb\":0,\"cfb_share\":0,\"cvwo\":0}"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["cookie","cookieconsent_mode","[]"],["click",["button#accept-all-gdpr"],"","2800"],["cookie","fs-cc","%7B%22id%22%3A%22CtPFSrvSu0U7lxOz8lYFN%22%2C%22consents%22%3A%7B%22analytics%22%3Afalse%2C%22essential%22%3Atrue%2C%22marketing%22%3Afalse%2C%22personalization%22%3Afalse%2C%22uncategorized%22%3Afalse%7D%7D"],["cookie","_pCookiesP","1","",""],["cookie","_pCookies","[\"2\",\"3\",\"1\"]"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["click",["button#consent_wall_optout"],"","1000"],["click",["button.cc-button--rejectAll"],"","","1000"],["click",["a.eu-cookie-compliance-rocketship--accept-minimal.button"],"","1000"],["click",["button[aria-label=\"dismiss cookie message\"]"],"","1000"],["click",["mon-cb-main >>> mon-cb-home >>> mon-cb-button >>> button[aria-label=\"Tillad kun nødvendige cookies\"]"],"","1000"],["click",["div#cookiescript_button_continue_text"],"","1000"],["click",["button[data-testid=\"cmp-revoke-all\"]"],"","1000"],["cookie","cookieInfo","ja"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["cookie","__w_cc","{\"preferences\":false,\"analysis\":false,\"marketing\":false}"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["cookie","toc_cookie_consent","strictly_necessary"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","gnb-cookie-agree","agree"],["click",["button.tarteaucitronDeny"],"","1800"],["click",["div.new-cookies__btn"],"","1000"],["cookie","neoCookieConsent","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","cookies-preferences","{\"functionalCookies\":true,\"analyticalCookies\":false,\"marketingCookies\":false}"],["click",["a[data-ref-origin=\"POLITICA-COOKIES-DENEGAR-NAVEGANDO-FALDON\"]"],"","1000"],["local","consentInteraction","true"],["local","consentSettings","{\"essential\":true,\"embeds\":true}"],["click",["button#consent-reject-all"],"","1000"],["click",["button[aria-label=\"Reject\"]"],"","1000"],["click",["mon-cb-main >>> mon-cb-home >>> mon-cb-button[e2e-tag=\"acceptAllCookiesButton\"]"],"","1000"],["cookie","pow-cookie-cats-34421","[]","","","reload","1"],["cookie","OptanonConsent","groups=0:1","1:0","2:0","3:0","1year"],["cookie","_deCookiesConsent","[%22needed%22]"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["click",["button[aria-label=\"Rechazar\"]"],"","1000"],["click",["button#axeptio_btn_dismiss"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["click",["button#no_consent_btn"],"","1000"],["click",["a.aanvaarden.green.active"],"","1000"],["click",["button[aria-label=\"Seulement nécessaire\"]"],"","1000"],["cookie","consent","false_false_true"],["cookie","ignore_consent","true","",""],["cookie","__cc_prefs","{\"saved\":true,\"events\":{\"cc_necessary_given\":0,\"cc_tracking_given\":0},\"date_accepted\":\"1\"}"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6dHJ1ZSwiaW1wbGljdCI6ZmFsc2UsInJlZ2lvbiI6IiIsInRva2VuIjoiRGxJaWVvNzVCWmNubFQ1eHlPRmNlaUV4cjZnWVROajhjQVd6OWdVQW9IT1pGSzhyNGlyMDZiYjhTNkNuOWc0bCIsInRpbWVzdGFtcCI6IjIwMjUtMDItMjNUMjA6NTc6MzkuMzYyWiIsImFsbEFsbG93ZWQiOmZhbHNlLCJjYXRlZ29yaWVzIjpbMSwyXSwidmVuZG9ycyI6W10sInNlcnZpY2VzIjpbXX0=","1year"],["click",["a#r-cookies-wall--btn--accept"],"","1000"],["cookie","Coway_Cookie_Acceptance","Coway_Cookie_Acceptance"],["click",["button.tm-button.secondary-invert"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["cookie","_cc_20240307","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_storage\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","acceptCookiePolicyDate","-1317055050"],["cookie","acceptCookiePolicy","0","",""],["cookie","acceptCookies","true","",""],["cookie","sg_cookie_settings","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["body > div[class=\"x1n2onr6 x1vjfegm\"] div[aria-hidden=\"false\"] > .x1o1ewxj div[class]:last-child > div[aria-hidden=\"true\"] + div div[role=\"button\"] > div[role=\"none\"][class^=\"x1ja2u2z\"][class*=\"x1oktzhs\"]"]],["click",["button.sp-dsgvo-privacy-btn-accept-nothing"],"","1000"],["cookie","zoner-cookies-consent-v1","{\"necessary\":true,\"functional\":false,\"analytical\":false,\"marketing\":false}"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["[id=\"CybotCookiebotDialogBodyButtonDecline\"]"],"","2000"],["click",["button#acceptCookies"],"","1000"],["cookie","entrio_cookie","[{\"title\":\"Necessary\",\"id\":\"REQ\",\"checked\":true},{\"title\":\"Statistics\",\"id\":\"STATS\",\"checked\":false},{\"title\":\"Marketing\",\"id\":\"MARK\",\"checked\":false}]"],["local","privacySettings","{\"consent\":true,\"additionalSettings\":{\"preferences\":true,\"statistics\":false,\"marketing\":false},\"version\":2}"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["local","cookie-banner-accepted","true"],["local","cookie-banner-preferences","{\"necessary\":true,\"performance\":false,\"functional\":true,\"targeting\":false}"],["cookie","consent-policy","%7B%22ess%22%3A1%2C%22func%22%3A1%2C%22anl%22%3A0%2C%22adv%22%3A0%2C%22dt3%22%3A1%2C%22ts%22%3A29230412%7D","1year"],["click",["div#continueWithoutAccepting"],"","1000"],["click",["[id^=\"pg-\"][id*=\"shadow\"] >>> button#pg-accept-btn"]],["click",[".cookie-banner--open button[data-variant=\"primary\"] + [data-variant=\"primary\"]"],"","1000"],["cookie","cookie_consent","[\"EssentialCookies\"]","","","reload","1"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["#CybotCookiebotDialogBodyButtonDecline"]],["click",["#onetrust-reject-all-handler"],"","1000"],["local","cookieconsent","{\"consents\":[\"ESSENTIAL\"]}"],["cookie","ixo_cookie_consent","{\"essential\":true,\"analytics\":false,\"functional\":false}"],["click",["#notice button[title=\"Godkänn alla\"]"]],["click",["button.cky-btn-accept"]],["click",["#cmpwrapper >>> .cmpboxbtnyes"]],["click",[".js-accept-all"],"","1000"],["local","duckaiRetentionBrowserPromo","{\"dismissed\":true,\"firstShown\":true,\"newChatsSinceShown\":0,\"learnMoreChatId\":null}"],["click",["#cookieConsentModal.show .js-cookie-configuration-button .btn-primary"],"","2000"],["click",["input[id=\"cookie_ønskeliste-og-andre-funksjoner\"]:not(:checked)"],"","2500"],["click",["xpath://button[@class=\"btn btn-primary js-offcanvas-cookie-submit\"][normalize-space(.)=\"Lagre\"]"],"","3000"],["local","VERSION_CU","{\"version\":13,\"date\":\"$currentISODate$\"}"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["set","mb.advertisingShouldBeEnabled","false"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopEvalIf","disable_copy"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopOnRead","nocontextmenu"],["stopScript","document.onselectstart"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopOnWrite","document.onmousedown"],["stopOnWrite","document.onselectstart"],["set","disableselect","trueFunc"],["stopOnRead","document.ondragstart"],["set","x5engine.utils.imCodeProtection","null"],["stopInterval","_0x"],["stopScript","jQuery","contextmenu"],["stopOnRead","document.onkeypress"],["stopInterval","debugger"],["removeAttribute","oncontextmenu","body"],["stopScript","addEventListener","ctrlKey"],["stopOnWrite","nocontext"],["stopScript","disableselect","reEnable"],["set","disableSelection","noopFunc"],["stopScript","reEnable","killcopy"],["stopListener","/contextmenu|keydown|keyup|copy/"],["set","console.clear","undefined"],["stopListener","copy","Source"],["stopListener","copy","pagelink"],["stopScript","document.onkeypress"],["set","securityTool.disableRightClick","noopFunc"],["set","securityTool.disableF12","noopFunc"],["set","securityTool.disableCtrlP","noopFunc"],["set","securityTool.disableCtrlS","noopFunc"],["set","securityTool.disablePrintScreen","noopFunc"],["set","securityTool.disablePrintThisPage","noopFunc"],["set","securityTool.disableElementForPrintThisPage","noopFunc"],["set","navigator.userAgent",""],["set","devtoolIsOpening","noopFunc"],["removeAttribute","oncontextmenu","a#download_link","stay"],["stopListener","/keydown|mousedown/"],["set","document.oncontextmenu","trueFunc"],["stopOnWrite","disable_keystrokes"],["stopScript","check","debugger"],["removeText","script","preventDefault"],["stopScript","AudiosL10n"],["stopListener","/contextmenu|copy/"],["stopScript","jQuery","keyCode"],["removeText","script","debugger"],["removeText","script","contextmenu"],["stopListener","mouseleave"],["stopEvalIf","String.fromCharCode"],["set","document.onselectstart","trueFunc"],["stopTimeout","devtool"],["set","devtoolsDetector.launch","noopFunc"],["set","document.onmousedown","null"],["set","document.oncontextmenu","null"],["answerFetch","googlesyndication"],["set","document.onmousedown","noopFunc"],["stopListener","/cut|copy|paste|contextmenu/"],["stopScript","document.onmousedown","disableclick"],["removeText","script","oncontextmenu"],["removeText","script","/wpcp|contextmenu|unselectable/"],["replaceText","script","keydown","ooo"],["replaceText","script","onkeydown","ooo"],["replaceText","script","contextmenu","ccc"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopListener","keydown","123===i"],["removeText","script","/devtoolsDetector|keyCode|preventDefault/"],["stopListener","keydown","key"],["stopListener","/copy|selectstart/","return"],["stopListener","contextmenu","/preventDefault|pointerType/"],["removeAttribute","oncontextmenu","#lyrics[oncontextmenu]","complete"],["stopListener","contextmenu","[native code]","elements","#__next"],["stopListener","contextmenu","","elements","img[no-copy=\"true\"]"],["stopListener","contextmenu","preventDefault","elements",".viewer-container"],["removeText","script",".preventDefault()","includes","contextmenu"],["removeAttribute","onmousedown|onselectstart|oncontextmenu",".article","complete"],["set","document.oncopy","undefined"],["removeAttribute","oncopy",".articles-content[oncopy]","complete"],["set","ads_enabled","true"],["stopTimeout","adsbygoogle"],["stopTimeout","googlesyndication"],["local","adBlockedModal:lastDismiss","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopListener","blur"],["stopOnWrite","addLink"],["stopTimeout","check","100"],["stopOnRead","addLink"],["set","Drupal.behaviors.detectAdblockers","noopFunc"],["stopOnWrite","adBlockDetected"],["stopTimeout","Adblocker","10000"],["set","adBlockFunction","trueFunc"],["stopOnWrite","ABDSettings"],["stopScript","document.addEventListener","alert"],["set","isAdblockDisabled","true"],["stopTimeout","()","1000"],["stopScript","document.getElementById","undefined"],["stopOnRead","Date.prototype.toUTCString"],["stopTimeout","adsBlocked"],["removeAttribute","oncontextmenu|onkeydown|onmousedown"],["stopScript","$","load"],["stopScript","eval","abd"],["stopScript","jQuery","ai_adb"],["stopOnRead","alerte_declanchee"],["set","adBlock","false"],["stopListener","contextmenu","a"],["stopListener","/contextmenu|selectstart/"],["stopTimeout","google_jobrunner"],["stopInterval","visibility","1000"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","canRunAds"],["stopScript","eval","isNaN"],["removeAttribute","oncontextmenu|onselectstart|onselect|ondragstart|ondrag","body"],["removeAttribute","oncontextmenu|ondragstart|onselectstart","body"],["removeAttribute","oncopy|oncontextmenu|onselectstart|onselect|ondragstart|ondrag|onbeforeprint|onafterprint","body"],["stopInterval","modal"],["removeText","script","/contextmenu|wpcp/"],["stopScript","disable_hot_keys"],["stopOnRead","append_link"],["stopTimeout","pgblck"],["stopOnWrite","admrlWpJsonP"],["stopScript","$","/getScript|error:/"],["stopListener","error"],["stopOnRead","addCopyright"],["stopListener","selectstart"],["stopOnRead","copy_div_id"],["stopOnRead","LBF.define"],["set","SD_BLOCKTHROUGH","true"],["stopInterval","offsetHeight"],["stopInterval","adsbygoogle"],["stopOnRead","b2a"],["removeAttribute","oncontextmenu|onkeydown|onselectstart"],["stopScript","$","\"input\""],["stopScript","$","test"],["stopScript","stopPrntScr"],["set","document.ondragstart","trueFunc"],["replaceText","style",".np{",".dummy{","condition","@media print"],["removeText","script","/disableclick|devtool/"],["removeAttribute","oncontextmenu|ondragstart|ondrop|onselectstart","[oncontextmenu]","complete"],["stopScript","console.log","document.referer"],["stopOnRead","kan_vars.adblock"],["stopTimeout","gnt_mol_oy"],["stopScript","ab_tests"],["stopListener","mouseleave","scribd_ad"],["removeText","script","reEnable"],["stopScript","document.addEventListener","copy"],["stopTimeout","devtools"],["stopInterval","/_0x|devtools/"],["stopScript","checkAdblockBait"],["fastInterval","Clipboard","1000","0.001"],["stopScript","wccp_pro_iscontenteditable"],["stopTimeout","whetherdo"],["stopOnRead","devtoolsDetector.addListener"],["set","document.oncontextmenu","true"],["removeText","script","initPopup"],["stopTimeout","Premium"],["stopOnStack","console.clear"],["stopOnRead","googletag"],["stopScript","document.createElement","admiral"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopEvalIf","debugger"],["removeText","script","/ctrlKey|clickNS|disableselect/","quitAfter","2000"],["removeText","script","ab927c49cf1b"],["stopOnRead","nitroAds"],["click",[".z_share_popover div.gap_2 > button.mt_24px.rounded_100vh + button.text_tint.disabled\\:opacity_0\\.4.h_50px"]],["local","halfSheetAppBannerDismissed","{\"halfSheetAppBannerDismissed\":{\"expiration\":2000000000000,\"data\":true}}"],["removeText","script","checkAdsBlocked"],["click",["#com-onboarding-OnboardingWelcomeModal__title + div .com-a-Button--dark"]],["stopTimeout","detect_modal"],["removeText","script","window.location.href"],["removeAttribute","onselectstart|oncopy","body","complete"],["local","/^freeVideoFriendly/","$remove$"],["replaceArgument","Storage.prototype.setItem","0","json:\"freeVideoFriendly\"","condition","freeVideoFriendlySlug"],["click",[".dig-Modal:has(div[data-testid=\"digTruncateTooltipTrigger\"]) > .dig-Modal-close-btn"],"","2000"],["stopListener","mousedown","function(t)"],["set","Object.prototype.dbskrat","true"],["local","xvmDialogLastShown","$now$"],["click",[".com-onboarding-OnboardingWelcomeModal__button-wrapper > .com-a-Button--dark"]],["replaceText","script","CopyrightLayer","abc"],["removeClass","modal-open","body","stay"],["removeClass","body","no_scroll","complete"],["cookie","FTR_Article_PageView","2","",""],["local","aichatPromoDismissal","{\"promoReleaseDate\":\"2026-01-05\",\"dismissedPromos\":[\"subscription\",\"browserUpsell\"],\"allPromosDismissed\":true}"],["click",["main div[data-theater-mode] button[type=\"submit\"]"],"","1000"],["stopTimeout","typeof loadElement"],["replaceText","script","countdown <= 0","countdown => 0"],["local","adBlockPromptDismissedAt","$now$"],["click",["button#b"],"","750"]],"sites":{"lefigaro.fr":[0,121],"filmweb.pl":[1],"all3dp.com":[2],"ellisphere.com":[3],"windhager.eu":[4],"banknorwegian.no":[5],"banknorwegian.de":[5],"egmont.com":[6],"nordiskfilm.com":[6],"refinery29.com":[7],"dr.dk":[8],"tumblr.com":[9,510],"softonic.com":[10],"tracker.fressnapf.de":[11],"1001jocuri.ro":[12,57,58],"1001jogos.pt":[12,57,58],"grajteraz.pl":[12,57,58],"spilxl.dk":[12,57,58],"scarlet.be":[12,275],"auf1.tv":[13,14],"bafa.de":[15],"schleswig-holstein.de":[15],"bfarm.de":[15],"ganztagsschulen.org":[15],"steuerbot.com":[16],"wesendit.com":[17,18],"vm.co.mz":[19,20],"ted.com":[21,22],"onswingers.com":[23],"obi.at":[24],"zus.pl":[25,26],"linasmatkasse.se":[27],"opendoors.org":[28],"eduskunta.fi":[29],"parliament.fi":[29],"feedbutler.app":[30],"elli.eco":[31],"pirha.fi":[32],"wero-wallet.eu":[33],"16100.fi":[34],"antallaktikaonline.gr":[35,36],"automobilovedily24.cz":[35,36],"pkwteile.at":[35,36],"united-domains.de":[37],"urlando.de":[38],"tirerack.com":[39],"garuda-indonesia.com":[40,41],"geneanet.org":[42],"inwerk.de":[43,243],"ifun.de":[44],"iphone-ticker.de":[44],"oloid.de":[44],"wasserkunst-hamburg.de":[44],"consent.formula1.com":[45],"behaarteladies.de":[46],"bizarrladies.de":[46],"devoteladies.de":[46],"hobbyladies.de":[46],"rasierteladies.de":[46],"schokoladies.de":[46],"jekabpils.lv":[47],"sydan.fi":[48],"flytap.com":[49],"kizi.com":[49],"nintendolife.com":[49],"oe24.at":[49],"player.pl":[49,460],"starwarscelebration.com":[49],"sweatybetty.com":[49],"tvn24.pl":[49,106,460],"eurogamer.pl":[50,51,52,53],"eurogamer.pt":[50,51,52,53],"vg247.com":[50,51],"vicko.gr":[54],"lachainemeteo.com":[55],"sanidirect.nl":[56],"denonmarkabolt.hu":[59],"vipera.com.pl":[59],"foto-tip.pl":[60],"plantica.pl":[60],"wetter.com":[61],"youmath.it":[62,342,362,363,364],"beursgorilla.nl":[63],"deichmann.com":[64,86,228],"protherm.ua":[64],"curacao.nu":[65],"primor.eu":[66,67],"fortune.com":[68],"manta.net":[69],"rb.cz":[70],"boursorama.com":[71,105],"canalplus.com":[71],"midilibre.fr":[71,290],"orpi.com":[71],"web-agri.fr":[71],"safety.google":[72],"seb.lt":[73],"seb.ee":[73],"brico.be":[74,75],"bankinter.com":[76],"anwb.nl":[77],"vreden.de":[78],"cnmaarthouse.de":[79],"matkahuolto.fi":[80],"wolff-mueller.de":[81],"rtvutrecht.nl":[82],"consent.oe24.at":[83],"sourcepoint.sport.de":[83],"consent.finanzen.net":[83],"cmp-sp.siegener-zeitung.de":[83],"klarmobil.de":[83],"extrudr.com":[84],"versorgungslandkarte.de":[85],"sunderlandecho.com":[87],"northernirelandworld.com":[87],"lincolnshireworld.com":[87],"expansion.com":[88],"hornbach.nl":[89],"immowelt.de":[90],"fastnedcharging.com":[91],"issue-council.robertsspaceindustries.com":[92],"marca.com":[93],"faz.net":[94],"t3n.de":[95],"focus.de":[96],"kino.de":[97],"faszination-fankurve.de":[98],"consent.faz.net":[99],"automoto.it":[100],"studentagency.cz":[101],"consent.kino.de":[102],"tedbaker.com":[103],"antena3internacional.com":[104],"atresmediastudios.com":[104],"caracol.com.co":[104],"charentelibre.fr":[104],"cope.es":[104],"correryfitness.com":[104],"decathlon.nl":[104],"diariodenavarra.es":[104],"diariovasco.com":[104],"diepresse.com":[104],"edreams.de":[104],"filmstarts.de":[104],"hbvl.be":[104],"lavozdegalicia.es":[104],"libremercado.com":[104],"limburger.nl":[104],"los40.com":[104],"mediaset.es":[104],"multilife.com.pl":[104],"silicon.es":[104],"telequebec.tv":[104],"tf1.fr":[104],"ivoox.com":[105],"sudinfo.be":[105],"maxjeune-tgvinoui.sncf":[105],"morowo.com.pl":[107,108],"cmp.svd.se":[109],"cmpv2.arnnet.com.au":[110],"cmpv2.tori.fi":[111],"app.one.telushealth.com":[112],"consent.geo.fr":[113],"consent.spielaffe.de":[114],"universumglobal.com":[115],"cmp.focus.de":[116,237],"posti.fi":[117,118],"tiempo.com":[119],"ignboards.com":[120],"volksfreund.de":[122],"pekro.cz":[123],"siegener-zeitung.de":[124],"wavecon.de":[125],"falatozz.hu":[126],"hsbcnet.com":[127],"living24.uk":[128],"ubi.com":[129,130,131,132,133],"gutefrage.net":[134],"gamestar.de":[135,136,152],"unity.com":[137],"bepanthen.com.au":[137],"berocca.com.au":[137],"claratyne.com.au":[137],"gemini.pl":[137],"groceries.asda.com":[137],"nokia.com":[137],"oneweb.net":[137],"popularmechanics.com":[137],"spirit.com":[137],"swisscom.ch":[137],"vattenfall.de":[137],"winparts.fr":[137],"nectar.com":[137],"telsy.com":[138],"tim.it":[138],"clickmed.ro":[139],"dedoorbraak.be":[140],"schaette.de":[141],"fitnessfoodcorner.de":[142],"cart-in.re":[143,278],"character.ai":[144],"lepermislibre.fr":[145],"informazione.it":[146,147],"video.lacnews24.it":[146,147],"online.no":[148],"ticket-plus.app":[149],"estrategiasdeinversion.com":[150],"multitronic.fi":[151],"regjeringen.no":[153],"mywot.com":[154],"sailgp.com":[155,156],"vivenu-tickets-usa.sailgp.com":[157],"wells.pt":[158],"hfm.com":[159],"effectiefgeven.be":[160],"bandenconcurrent.nl":[161],"makro.cz":[162],"akkushop.dk":[163],"batterie-boutique.fr":[163],"evzuttya.com.ua":[164],"eobuwie.com.pl":[164],"obuvki.bg":[164],"m-app.volders.de":[165],"gesipausa.com":[166],"metlifeeap.one.telushealth.com":[167],"elavon.ie":[168,180],"omnipedia.app":[169,170],"danskeci.com":[171],"gewerbegebiete.de":[172],"capaciteitentestoefenen.com":[173],"gasterijkruisberg.nl":[173],"skinnyminds.nl":[173],"back2front.be":[173],"huispromotie.nl":[173],"automathoogeveen.nl":[173],"jenrmarketing.nl":[173],"mainova.de":[174],"consent.helagotland.se":[175],"toto.nl":[176],"gekko-computer.de":[177],"jysk.al":[178],"jimms.fi":[179],"fortuluz.es":[179],"leetchi.com":[181],"interhyp.de":[182],"stiwa.com":[183],"sr-ramenendeuren.be":[184],"otpportalok.hu":[185,186,536],"spp.nextpit.it":[187],"benu.cz":[188],"ludvika.se":[189],"tkb.ch":[190],"oem.ee":[191],"app.lepermislibre.fr":[192],"cmp.klart.se":[193],"boerse-stuttgart.de":[194],"inovelli.com":[195],"seasungames.com":[196],"coolbe.com":[197],"citizenwatch.eu":[198],"clickskeks.de":[198],"profesia.cz":[199],"augsburger-allgemeine.de":[200],"taxinstitute.ie":[201],"easyparts-rollerteile.de":[202,203],"vevovo.be":[204,205],"wirkaufendeinauto.at":[204,205],"wijkopenautos.nl":[204,205],"topautoosat.fi":[206,530],"antallaktikaexartimata.gr":[206,530],"nuovifarmaciepatite.it":[207],"verdelab.it":[207],"amitek.it":[207],"frigoplanet.it":[207],"borgomontecedrone.it":[208],"eam.de":[209],"mfr-charentay.fr":[210],"rsag.de":[211],"isstbn.cz":[212],"aljaoptik.cz":[212],"chorvatsko.org":[212],"penzionudvojice.cz":[212],"icmjh.cz":[212],"dja.cz":[212],"start-nrw.de":[213],"newsello.pl":[214],"porp.pl":[215],"wassererleben.ch":[216],"play-asia.com":[217],"ether.fi":[218],"maif.fr":[219],"meteo.tf1.fr":[219],"cosmosdirekt.de":[220],"cowaymega.com":[221,291],"formswim.com":[221],"hairtalk.se":[221],"peopleofshibuya.com":[221],"tbco.com":[221],"tepedirect.com":[222],"vitabiotics.com":[222],"neonet.pl":[223],"incomeshares.com":[224,225],"invidis.com":[226],"malaikaraiss.com":[226],"apk-vk.at":[227],"zsgarwolin.pl":[229,230],"pensjonistforbundet.no":[231],"home-connect.com":[232],"slimbee.cz":[233],"ticsante.com":[234],"athlon.com":[235],"myguide.de":[236],"tvp.info":[238],"mediathek.lfv-bayern.de":[239],"bluelightcard.com.au":[240],"autonet-group.ro":[241,242],"monolithdesign.it":[244],"casper.network":[245],"garante.es":[246,247],"misspap.com":[248,249],"bigsim.de":[250],"handyvertrag.de":[250],"tnt.com":[251],"uzafoundation.be":[252],"uzajobs.be":[252],"roborock.com":[253],"vejdirektoratet.dk":[254,273],"strumentimusicali.net":[255],"zdfheute.de":[256],"rehadat-hilfsmittel.de":[257],"sparbankenbergslagen.se":[258],"sodradalarnassparbank.se":[258],"salasparbank.se":[258],"mjobackssparbank.se":[258],"sparbankentranemo.se":[258],"sparbankenskaraborg.se":[258],"sparbankenrekarne.se":[258],"sparbankenenkoping.se":[258],"awwwards.com":[259],"artifica.fr":[260],"theoceancleanup.com":[261],"villihinta.fi":[262],"nttgame.com":[263],"lassuranceretraite.fr":[264],"mojanorwegia.pl":[265],"aghotelspa.com":[266],"heckenpflanzen-heijnen.de":[267],"caixabank.es":[268],"ioplus.nl":[269,270],"cyberport.at":[271],"druni.es":[272,279],"thewutangclan.com":[274],"realhotelsgroup.com":[276],"profpneumologia.it":[277],"muevo.es":[277],"uco.cat":[277],"biotropica.fr":[277],"desfiladeroediciones.com":[277],"dunamys.inf.br":[277],"eb2b.com.pl":[277],"emalec.com":[277],"farmarsketrhyfuturum.cz":[277],"handelskammaren.com":[277],"hummer.cz":[277],"icld.se":[277],"filmfund.lu":[280],"puresurfcamps.com":[281],"uni-tuebingen.de":[281],"kwizard.hr":[282],"caisse-epargne.fr":[283],"winparts.ie":[284],"chronext.fr":[285],"check24-partnerprogramm.de":[286,287],"electrope.com":[288],"martelaoutlet.fi":[289],"technomarket.bg":[292],"maestroelectronics.com":[293],"housebrand.com":[294,295],"rajsvitidel.cz":[296],"argenta.be":[297,298,299],"archon-studio.com":[300],"llama.com":[301],"energiedirect-bayern.de":[302],"zonercloud.com":[303],"easygo.pl":[304,305,306,307],"wp.pl":[304,305,306,307],"money2money.com.pl":[305,306,307],"allani.pl":[305,306,307],"altibox.no":[308],"gota.io":[309],"entrio.hr":[310],"pizzahut.fi":[311],"bensbergerbank.de":[312],"eu-banking.de":[312],"genobamuc.de":[312],"genobank-unterallgaeu.de":[312],"hdh-voba.de":[312],"huettenberger-bank.de":[312],"meinebank.de":[312],"raiba-aindling.de":[312],"raiba-aitrang-rud.de":[312],"raiba-alsbach.de":[312],"raiba-buehlertal.de":[312],"raiba-neustadt.de":[312],"raibalauenburg.de":[312],"raibamol.de":[312],"raiffeisenbank-plankstetten.de":[312],"raiffeisenbank-westallgaeu.de":[312],"rb-ah.de":[312],"rb-allgaeuerland.de":[312],"rb-as.de":[312],"rb-beuerberg.de":[312],"rb-chiemgau-nord.de":[312],"rb-denzlingen-sexau.de":[312],"rb-elln.de":[312],"rb-gsd.de":[312],"rb-hardt-bruhrain.de":[312],"rb-hfw.de":[312],"rb-lechrain.de":[312],"rb-lorup.de":[312],"rb-nahe.de":[312],"rb-niedere-alb.de":[312],"rb-os.de":[312],"rb-sued-oal.de":[312],"rb-uz.de":[312],"rb-wegscheid.de":[312],"rbok.de":[312],"rbtodenbuettel.de":[312],"v-mn.de":[312],"vb-ascheberg-herbern.de":[312],"vb-bocholt.de":[312],"vb-halle.de":[312],"vb-iw.de":[312],"vbdonw.de":[312],"vbhaseluenne.de":[312],"vbnh.de":[312],"vbohz.de":[312],"vbplus.de":[312],"vbsuedemsland.de":[312],"vbu-volksbank.de":[312],"vereinte-volksbank.de":[312],"voba-mg.de":[312],"voba-sh.de":[312],"volksbank-backnang.de":[312],"volksbank-dresden-bautzen.de":[312],"volksbank-ettlingen.de":[312],"volksbank-freiburg.de":[312],"volksbank-jever.de":[312],"volksbank-langendernbach.de":[312],"volksbank-luebeck.de":[312],"volksbank-sulmtal.de":[312],"volksbank-thueringen-mitte.de":[312],"volksbank-wittgenstein.de":[312],"vr-bank-erding.de":[312],"vr-bank-nordrhoen.de":[312],"vr-bank-wuerzburg.de":[312],"vr-nopf.cz":[312],"vr-partnerbank.de":[312],"vrb-meinebank.de":[312],"vrbank-ffb.de":[312],"vrbank-hw.de":[312],"vrbank-ke-oa.de":[312],"vrbank-suedoldenburg.de":[312],"vreg.de":[312],"sparda-sw.de":[312],"bib-fairbanking.de":[312],"skbwitten.de":[312],"healf.com":[313,314],"teippimestarit.fi":[315],"imaios.com":[316],"www.dpgmediagroup.com":[317],"avinor.no":[318],"resume.io":[319],"whatsmyname.app":[320],"anvelopelider.ro":[321],"bandenleader.nl":[321],"padangulyderis.lt":[321],"tyreleader.ie":[321],"bt.dk":[322],"frenchbee.com":[323],"scandinavianoutdoor.fi":[324],"ixolabs.ai":[325],"aftonbladet.se":[326],"svd.se":[326],"gowinston.ai":[327],"eventim.ro":[328],"finna.fi":[329],"duck.ai":[330,538],"vpg.no":[331,332,333],"infopannes.solutions.hydroquebec.com":[334],"diaforetiko.gr":[335,336],"elizabeth-mitchell.org":[335,336,372],"badayak.com":[335],"privivkainfo.ru":[335,375,380,394],"certificationexamanswers.890m.com":[335],"cookhero.gr":[335],"letsdownloads.com":[335],"luyenthithukhoa.vn":[335],"ribbelmonster.de":[335],"usmleexperiences.review":[335],"yeane.org":[335],"answersafrica.com":[335],"practicetestgeeks.com":[335,359],"serwis-zamkow.com":[335],"daum.net":[335,347],"followmikewynn.com":[335,344],"aileen-novel.online":[335,472],"stockpokeronline.com":[335],"stiridinromania.ro":[335],"paidiatreio.gr":[335,500],"dollarvr.com":[335,337,358],"scarysymptoms.com":[335,505],"battle-one.com":[336,340],"raccontivietati.com":[336],"dialectsarchive.com":[336,373],"flinsetyadi.com":[337,338,339],"eurooptyk.com.pl":[338,350],"iptv4best.com":[338,350],"tiempo.hn":[338,350],"tipssehatcantik.com":[338,350],"riwyat.com":[338,350],"ncert-solutions.com":[338,350],"flashdumpfiles.com":[338,350],"alphagirlreviews.com":[338,350],"kitchennovel.com":[338,350],"codedosa.com":[338,350],"liveyourmaths.com":[338,350],"tempatwisataseru.com":[338,350],"kritichno.bg":[338,350],"psihologiadeazi.ro":[339,350,351],"wikibious.com":[339,357],"filmpornoitaliano.org":[340,341,342],"verselemzes.hu":[340,342,344,365,368,369,399],"coag.pl":[340],"masuit.com":[340,370],"meteoblue.com":[343],"deccanherald.com":[345],"banglainsider.com":[346,347,376],"desijugar.net":[346],"abstream.to":[346],"hoca4u.com":[347,410],"radio5.com.pl":[347],"trentino.pl":[347],"elektro-plast.com.pl":[347],"courseware.cemc.uwaterloo.ca":[347],"mocah.org":[347,484],"warning.or.kr":[347],"magesy.blog":[348,349],"phenomenalityuniform.com":[349,353],"yodelswartlike.com":[349,353],"v-o-e-unblock.com":[349,353],"voe-un-block.com":[349,353],"voeunblck.com":[349,353],"seriesperu.com":[349,401,403],"kwik.cx":[349],"fjordd.com":[349,509],"viveretenerife.com":[352],"freewaysintl.com":[352],"streamvid.net":[352,400],"freewatchtv.top":[352,406],"script-stack.com":[352,360],"digitalfernsehen.de":[352],"playmogo.com":[352,378],"vidply.com":[352,378],"wpchen.net":[352],"readnovel.com":[352,481],"bianity.net":[352],"dicasfinanceirasbr.com":[352],"sssscanlator.com":[352],"mkv-pastes.com":[352,363],"all4pets.com.pl":[352],"nettv4u.com":[352,356],"dba-oracle.com":[354],"bigulnews.tv":[355,377],"erinsakura.com":[356],"globo.com":[356],"foodie.com":[356],"healthdigest.com":[356],"looper.com":[356],"slashgear.com":[356],"thelist.com":[356],"women.com":[356],"wrestlinginc.com":[356],"bloomberglinea.com":[356],"hdrez.com":[357],"eoreuni.com":[357],"mbs.jp":[357],"romprovider.com":[357],"naukridisha.in":[359],"ouasafat.com":[359],"shumilou.com":[361],"talpo.it":[366],"paesifantasma.it":[366],"sbbrisk.com":[367,395],"streamsb.net":[367,395],"yeuphimmoik.com":[368],"delicateseliterare.ro":[368],"olacast.live":[371,381],"mcocguideblog.com":[374],"vidembed.me":[378],"vercalendario.info":[379],"readawrite.com":[382,383,384,385,386,387,388],"watch.lonelil.com":[389],"cinegrabber.com":[390],"thememypc.net":[391],"descargatepelis.com":[392,393],"canale-tv.net":[396,430],"film4e.com":[397],"edailybuzz.com":[398],"cespun.eu":[401],"ilsole24ore.com":[402],"thestar.com.my":[402],"novelpia.com":[404,490,491,492,493],"oceanplay.org":[405],"netuplayer.top":[406],"abysscdn.com":[406],"ing-sat.hu":[407,408],"noweconomy.live":[408],"cda-hd.cc":[408],"viewing.nyc":[409],"autopareri.com":[409],"studyrankers.com":[411],"radartest.com":[412],"infotrucker.ro":[413],"liddread.com":[414],"bintv.fun":[415,416,417],"world-novel.fr":[418,419,420,423,424,425],"1shows.ru":[418,419,420,421],"firestream.to":[418,419,420],"mostream.us":[422],"keytube.net":[426],"s.awa.fm":[427],"hoyolab.com":[428,429],"bandwagon.asia":[431],"radnuk.com.ua":[432,433],"airnavradar.com":[434],"yuuki.me":[435],"flagle.io":[436],"flamecomics.xyz":[437],"forums.sherdog.com":[438],"filefox.cc":[439],"tekstowo.pl":[440],"hqq.tv":[441],"portalportuario.cl":[442],"justtrucks.com.au":[443],"halotracker.com":[444],"102bank.com":[444],"pc3mag.com":[445],"spookshow.net":[446],"juancarlosmolinos.net":[447],"upsrtconline.co.in":[448],"carsguide.com.au":[449],"boerse-express.com":[450],"anime2you.de":[451],"fin24.com":[452],"riftherald.com":[453],"cepuluh.com":[454],"playonlinux.com":[455],"bold.dk":[456],"venusarchives.com":[457],"impotsurlerevenu.org":[458],"fontsfree.pro":[459],"ntvspor.net":[461],"photoshop-online.biz":[462],"themeparktourist.com":[463],"nwherald.com":[464],"motortrader.com.my":[465],"unixhow.com":[466],"anauk.net":[467],"bonobono.com":[468],"bdb.com.pl":[469],"bendigoadvertiser.com.au":[470],"android1pro.com":[471],"comprerural.com":[473],"xtv.cz":[474],"nbcsportsedge.com":[475],"allmovie.com":[476],"fauxid.com":[477],"imooc.com":[478],"peekme.cc":[479],"commandlinux.com":[480],"spanishdict.com":[482],"thinkamericana.com":[483],"c4ddownload.com":[485],"leeyiding.com":[486],"titulky.com":[487],"gamingsinners.com":[488],"acupoffrench.com":[489],"unlimitedfiles.xyz":[494],"iskandinavya.com":[495],"amarillo.com":[496],"augustachronicle.com":[496],"cheboygannews.com":[496],"columbiadailyherald.com":[496],"coshoctontribune.com":[496],"enterprisenews.com":[496],"eveningsun.com":[496],"fosters.com":[496],"heraldmailmedia.com":[496],"lohud.com":[496],"mcdonoughvoice.com":[496],"metrowestdailynews.com":[496],"mycentraljersey.com":[496],"onlineathens.com":[496],"publicopiniononline.com":[496],"reporternews.com":[496],"rrstar.com":[496],"sctimes.com":[496],"southcoasttoday.com":[496],"thegardnernews.com":[496],"thegleaner.com":[496],"thepublicopinion.com":[496],"slideshare.net":[497,498],"bolugundem.com":[499],"sflix.to":[501,502],"sflix2.to":[502],"mgsm.pl":[503],"onlinegiftools.com":[504],"neoseeker.com":[506],"forplayx.ink":[507],"brutal.io":[508],"f2movies.ru":[511],"putlockernew.vc":[511],"vidstream.pro":[511],"sherdog.com":[512],"dogtime.com":[513],"savvytime.com":[513],"techlicious.com":[513],"technicpack.net":[513],"cbr.com":[514,515],"screenrant.com":[514,515],"simpleflying.com":[514,515],"freetvsports.xyz":[516],"xn-----0b4asja7ccgu2b4b0gd0edbjm2jpa1b1e9zva7a0347s4da2797e8qri.xn--1ck2e1b":[517],"puzzle-galaxies.com":[518],"puzzle-tapa.com":[518],"d4armory.io":[519],"teller.jp":[520],"patreon.com":[521],"readcomiconline.li":[522],"abema.tv":[523,533],"manhwa18.cc":[524],"vyvymanga.net":[525],"smalley.com":[526],"nebula.tv":[527,528,539],"dropbox.com":[529],"bhaskar.com":[531],"modxvm.com":[532],"foodnavigator.com":[534],"mandiner.hu":[535],"homesandgardens.com":[537],"itpro.com":[537],"shortlist.com":[537],"techradar.com":[537],"elektroda.pl":[540],"alphacoders.com":[541],"dokkandb.com":[542],"flickzone.org":[543]},"not":{}});
