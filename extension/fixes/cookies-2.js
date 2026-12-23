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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["stopOnRead","all_delere_cookie"],["stopOnRead","cookieconsent.Popup"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","is-active-cookiebar","","stay"],["removeClass","no-scroll","body","stay"],["removeClass","unreadable-display","","stay"],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","3t-cookies-essential","1","",""],["cookie","3t-cookies-functional","1","",""],["cookie","3t-cookies-performance","0","",""],["cookie","3t-cookies-social","0","",""],["cookie","AgreeCookies","true","",""],["cookieAndReload","AllowAllCookies","1","",""],["cookieAndReload","AllowCookies","false","",""],["cookie","AreCookiesSet","true","",""],["cookieAndReload","AtomStore[COOKIES_ACCEPTED]","1","",""],["cookie","AtomStore[FUNCTIONAL_COOKIES_ACCEPTED]","1","",""],["cookie","AtomStore[MARKETING_COOKIES_ACCEPTED]","0","",""],["cookieAndReload","BDK_CookieLawAccepted","false","",""],["cookie","CB393_DONOTREOPEN","true","",""],["cookie","COOKIES_ACCEPTED","true","",""],["cookie","COOKIE_CONSENT_ACCEPTED","true","",""],["cookie","COOKIE_SUPPORT","true","",""],["cookieAndReload","CookieConsent","Necessary","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","true","",""],["cookieAndReload","CookieConsent","true","",""],["cookie","CookieConsentFT","1","",""],["cookieAndReload","DenyAllCookies","1","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","FTCookieCompliance","1","",""],["cookie","GDPR.CONSENT.ANALYTICS","false","",""],["cookie","GDPR.CONSENT.MARKETING","false","",""],["cookie","GDPR.CONSENT.NECESSARY","true","",""],["cookieAndReload","GDPR.CONSENT.STATUS","true","",""],["cookie","Guess.CookieWallSet","true","",""],["cookie","Guess.CookieWallThirdParties","false","",""],["cookie","I6COMPARECOUNT","0","",""],["cookieAndReload","I6IISCOOKIECONSENT0","n","",""],["cookie","ING_GPP","0","",""],["cookie","ING_GPT","0","",""],["cookie","KantafiCookies","false","",""],["cookie","OptanonAlertBoxClosed","ok","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","STAR_COOKIE_MESSAGE_ACCEPTED","true","",""],["cookie","STAR_PERSONALIZE","false","",""],["cookie","STAR_STATISTICS","false","",""],["cookie","STAgreement","1","",""],["cookie","Segro-necessary-cookies","accepted","",""],["cookieAndReload","SuperCamps.CookieConsent","True","",""],["cookie","UserCookieLevel","1","",""],["cookie","__Host-cnil","true","",""],["cookie","__cookie_consent","false","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","__hs_opt_out","yes","",""],["cookie","__sees_cnsnt","1","",""],["cookie","_cky_opt_in","false","",""],["cookie","_cky_opt_in_dismiss","true","",""],["cookie","_cookieconsentv2","1","",""],["cookie","_cookies_accepted","essential","",""],["cookie","_dbe_cookies_accepted","1","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_reiff-consent-cookie","yes","",""],["cookie","_ttCookiePermissions","0","",""],["cookie","_tvsPrivacy","true","",""],["cookie","_ul_cookie_consent","allow","",""],["cookie","a1wcc","NECESSARY","",""],["cookie","a1wcc","all","",""],["cookie","acceptCookieCookie","true","",""],["cookie","acceptSpusuCookies","necessary","",""],["cookie","accept_cookie","1","",""],["cookie","accept_cookies","1","",""],["cookieAndReload","acceptcookies","no","",""],["cookie","accepted_cookie_policy","false","",""],["cookie","accepted_cookies","yes","",""],["cookie","accepted_tos_via_serp","true","",""],["cookie","acceptsCookies","false","",""],["cookie","acknowledgeCookieBanner","true","",""],["cookie","acsr","1","",""],["cookie","advertisement-age-show-alcohol","false","",""],["cookie","advertisement-age-show-gamble","false","",""],["cookie","agreement","1","",""],["cookieAndReload","all_cookies_allowed","1","",""],["cookie","allow-marketing-tracking","false","",""],["cookie","allow-statistical-tracking","false","",""],["cookie","allowCookies","0","",""],["cookie","allowCookies","true","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowTracking","false","",""],["cookie","amcookie_allowed","1","",""],["cookie","amcookie_policy_restriction","allowed","",""],["cookie","analyticsCookieAccepted","0","",""],["cookie","analyticsCookieConsent","0","",""],["cookie","analytics_consent","yes","",""],["cookie","analytics_cookies","0","",""],["cookieAndReload","as-set-cookies","true","",""],["cookie","bvkcookie","true","",""],["cookieAndReload","c","0","",""],["cookie","cbChecked","true","",""],["cookieAndReload","cc-set","1","",""],["cookie","ce-cookie","N","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","cky-action","yes","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","cmplz_marketing","allow","",""],["cookie","cmswheels_cookie","no","",""],["cookie","complianceCookie","on","",""],["cookie","complianceCookie","true","",""],["cookieAndReload","config-message-052fd829-3229-4b96-a597-13e6f2ebee5f","1","",""],["cookieAndReload","consent","0","",""],["cookieAndReload","consent","000","",""],["cookie","consent","1","",""],["cookieAndReload","consent","1","",""],["cookie","consent","essential","",""],["cookie","consent","false","",""],["cookie","consent","rejected","",""],["cookie","consent","true","",""],["cookieAndReload","consent","true","",""],["cookie","consent-state","true","",""],["cookie","consentTrackingVerified","true","",""],["cookie","consent_analytics","false","",""],["cookie","consent_cookie","1","",""],["cookie","consent_needed","1","",""],["cookie","consent_panel","1","",""],["cookie","consent_received","true","",""],["cookie","consent_to_cookies","true","",""],["cookie","consented","false","",""],["cookie","cookie","true","",""],["cookie","cookie-accepted","true","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-byte-consent-essentials","true","",""],["cookie","cookie-byte-consent-showed","true","",""],["cookie","cookie-byte-consent-statistics","false","",""],["cookie","cookie-consent","0","",""],["cookieAndReload","cookie-consent","1","",""],["cookie","cookie-consent","false","",""],["cookie","cookie-consent","true","",""],["cookieAndReload","cookie-consent-io","necessary","",""],["cookie","cookie-consent-io-gdpr","1","",""],["cookie","cookie-level-v4","0","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-preference","1","",""],["cookie","cookie.consent.finished","1","",""],["cookie","cookieAccepted","0","",""],["cookie","cookieAccepted","true","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieAgree","true","",""],["cookie","cookieBanner","true","",""],["cookie","cookieBarSeen","true","",""],["cookie","cookieCompliancyAccepted","1","",""],["cookie","cookieConsent","1000","",""],["cookie","cookieConsent","accepted","",""],["cookie","cookieConsent","required","",""],["cookie","cookieConsentGranted","1","",""],["cookie","cookieConsentSet","1","",""],["cookie","cookieConsentSet","true","",""],["cookie","cookieControl","true","",""],["cookie","cookieDeclined","1","",""],["cookie","cookieDisclaimerShown","true","",""],["cookie","cookieModal","true","",""],["cookie","cookieModalAccept","no","",""],["cookie","cookieNotify","dismissed","",""],["cookie","cookiePopupAccepted","true","",""],["cookie","cookiePreference","1","",""],["cookie","cookiePreference","reject","",""],["cookie","cookieSelection","required","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookieStatus","true","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_accept","true","",""],["cookieAndReload","cookie_accepted","false","",""],["cookie","cookie_accepted","true","",""],["cookie","cookie_banner_preference","reject","",""],["cookieAndReload","cookie_consent","1","",""],["cookieAndReload","cookie_consent","all","",""],["cookie","cookie_consent","false","",""],["cookieAndReload","cookie_consent","reject","",""],["cookie","cookie_consent","true","",""],["cookie","cookie_consent","yes","",""],["cookie","cookie_consent_closed","1","",""],["cookie","cookie_consent_given","true","",""],["cookie","cookie_consent_options","3","",""],["cookieAndReload","cookie_consent_required","accepted","",""],["cookie","cookie_consent_status","allow","",""],["cookie","cookie_declined","true","",""],["cookie","cookie_layer","1","",""],["cookie","cookie_preference","1","",""],["cookie","cookie_preferences","10","",""],["cookie","cookiebar","1","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","deny","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookieconsent_status_new","1","",""],["cookieAndReload","cookiehinweisnew","2","",""],["cookie","cookienotice","true","",""],["cookie","cookies-accepted","false","",""],["cookie","cookies-allowed","00000","",""],["cookie","cookies-banner-shown","true","",""],["cookie","cookies-configured","1","",""],["cookie","cookies-consent","rejected","",""],["cookie","cookies-policy","1","",""],["cookie","cookies-rejected","true","",""],["cookie","cookies-view","1","",""],["cookieAndReload","cookies_accepted","1","",""],["cookie","cookies_accepted","false","",""],["cookie","cookies_accepted","true","",""],["cookie","cookies_consent","1","",""],["cookie","cookies_popup","1","",""],["cookieAndReload","cookiesallowedbyuser","1","",""],["cookie","cookietypes","OK","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cookieyes-functional","no","",""],["cookie","cookieyes-necessary","yes","",""],["cookie","cookieyes-other","no","",""],["cookie","coookieaccept","ok","",""],["cookieAndReload","custom-cookies-accepted","1","",""],["cookie","dama.cookieConsent","false","",""],["cookie","df_consent","no","",""],["cookie","digibestCookieInfo","true","",""],["cookie","dominos_cookies_accepted","1","",""],["cookie","dtPCB","true","",""],["cookie","eb_cookie_agree_0124","1","",""],["cookie","edsuk_coookie_control","4","",""],["cookie","edsuk_coookie_functional","1","",""],["cookie","enableAnalyticsCookies","denied","",""],["cookie","enableNonEssentialCookies","false","",""],["cookie","enableTargetingAdvertisingCookies","denied","",""],["cookie","endgame-accept-policy","true","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","epole_cookies_settings","true","",""],["cookie","essential_cookies_enabled","true","",""],["cookie","europarlcookiepolicysagreement","0","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","firstPartyDataPrefSet","true","",""],["cookie","fjallravenCookie","1","",""],["cookie","fn_cookie_banner","1","",""],["cookie","ga-disable-UA-126693142-3","true","",""],["cookie","gatsby-gdpr","false","",""],["cookie","gatsby-plugin-google-tagmanager","false","",""],["cookieAndReload","gcp","1","",""],["cookie","gdpr","1","",""],["cookie","gdpr__depop__functional","true","",""],["cookie","gdpr__facebook__social","false","",""],["cookie","gdpr__google__analytics","false","",""],["cookie","gdpr_agreed","4","",""],["cookieAndReload","gdpr_cookie","functional","",""],["cookie","gdpr_cookie_consent","1","",""],["cookie","gdpr_cookie_groups","1","",""],["cookie","gdpr_level","1","",""],["cookieAndReload","gdpr_opted_in","true","",""],["cookie","gdprcm","true","",""],["cookie","google_cookies_enabled","false","",""],["cookie","gradeproof_shown_cookie_warning","true","",""],["cookie","gsbbanner","0","",""],["cookieAndReload","has-seen-cookie-notice","true","",""],["cookie","hasMadeConsentSelection","true","",""],["cookie","hasMadeConsentSelectionGPC","true","",""],["cookie","has_accepted_gdpr","1","",""],["cookie","hide-cookie-banner","1","",""],["cookie","hide-cookie-message","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","huss_cookie_version","1","",""],["cookie","isCookieConsentAccepted","true","",""],["cookie","isCookieLegalBannerSelected","true","",""],["cookie","isCookiesAccepted","true","",""],["cookie","jazzfm-privacy","true","",""],["cookie","kali-cc-agreed","true","",""],["cookie","kh_cookie_level1","true","",""],["cookie","kh_cookie_level3","false","",""],["cookie","kh_cookie_level4","false","",""],["cookie","kt_tcookie","1","",""],["cookie","legalOk","true","",""],["cookie","livedoor-blog-gdpr-agreed","1","",""],["cookie","longines-cookiesstatus-analytics","false","",""],["cookie","longines-cookiesstatus-functional","false","",""],["cookie","longines-cookiesstatus-necessary","true","",""],["cookie","longines-cookiesstatus-social","false","",""],["cookie","mCs-chk","1","",""],["cookieAndReload","mal_consent_gdpr_analytical","f","",""],["cookie","mal_consent_gdpr_personalization","f","",""],["cookie","mal_consent_gdpr_remarketing","f","",""],["cookie","marketing","false","",""],["cookie","marketingCookieConsent","0","",""],["cookie","marketingCookies","false","",""],["cookie","myAwesomeCookieName2","true","",""],["cookie","nagAccepted","true","",""],["cookie","nc_analytics","rejected","",""],["cookie","nc_cookies","accepted","",""],["cookie","nc_marketing","rejected","",""],["cookie","necessary","true","",""],["cookie","necessary_cookies","true","",""],["cookie","nelioCookiesAccepted","true","",""],["cookie","notice_preferences","2","",""],["cookie","opncl_general","true","",""],["cookie","pc_analitica_bizkaia","false","",""],["cookie","pc_preferencias_bizkaia","true","",""],["cookie","pc_tecnicas_bizkaia","true","",""],["cookie","pc_terceros_bizkaia","false","",""],["cookie","performanceAnalytics","false","",""],["cookie","permission-getimg","1","",""],["cookie","permissionExperience","false","",""],["cookie","permissionMarketing","false","",""],["cookie","permissionPerformance","false","",""],["cookie","policyDirective","rejected","",""],["cookie","privacy-notice-responded","0","",""],["cookieAndReload","privacyLevel","2","",""],["cookieAndReload","privacyPolicyAccept","0","",""],["cookie","privacy_settings","1","",""],["cookie","promptCookies","1","",""],["cookie","pum-172440","true","",""],["cookie","pz_cookie_consent","true","",""],["cookie","rc_given_consent_closed","1","",""],["cookie","rcl_consent_given","true","",""],["cookie","required_cookies_set","1","",""],["cookie","rgpdLassoCheck","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rittalCC","1","",""],["cookie","rm-first-time-modal-welcome","1","",""],["cookieAndReload","rodo","1","",""],["cookie","set_functional_cookies","1","",""],["cookie","set_necessary_cookies","1","",""],["cookie","shb-consent-cookies","false","",""],["cookie","show_msg_cookies","false","",""],["cookie","solo_opt_in","false","",""],["cookie","splash_Page_Accepted","true","",""],["cookie","st-cookie-token","true","",""],["cookie","statistics","false","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","termsfeed_pc1_notice_banner_hidden","true","",""],["cookie","trackingAccepted","true","",""],["cookie","trackingConsent","1","",""],["cookie","tracking_cookies","0","",""],["cookie","twtr_pixel_opt_in","N","",""],["cookie","ud_accept_analytical_cookies","0","",""],["cookie","ud_accept_marketing_cookies","0","",""],["cookie","user_cookie_consent","1","",""],["cookie","user_cookie_prefs","1","",""],["cookie","viewedCookieDisclaimer","true","",""],["cookie","ws-cookie-Marketing","false","",""],["cookie","ws-cookie-Techniques","true","",""],["cookie","ws-cookiebar-mobire","7","",""],["cookie","yoyocookieconsent_viewed","true","",""],["cookieAndReload","ytprefs_gdpr_consent","1","",""],["cookie","yuboto-telephony.gr_CookiesAcceptedN","1","",""],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-functional","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-non-necessary","no","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["cookie","cookielawinfo-checkbox-advertisement","yes","",""],["cookie","cookielawinfo-checkbox-analytics","no","",""],["cookie","cookielawinfo-checkbox-performance","no","",""],["local","201805-policy|accepted","1"],["local","AI Alliance_ReactCookieAcceptance_hasSetCookies","true"],["local","COOKIE_CONSENT","false"],["local","CPCCookies","true"],["local","PrivacyPolicy[][videos]","forever"],["local","SAFE__analyticsPreference","false"],["local","SWCOOKIESACC","1"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","_lukCookieAgree","2"],["local","acceptCookies","no"],["local","accepted-cookies","[]"],["local","acceptsAnalyticsCookies","false"],["local","acceptsNecessaryCookies","true"],["local","allowCookies","true"],["local","allowFunctionalCookies","false"],["local","allowed_cookies","true"],["local","cookie-consent","true"],["local","cookieBanner","true"],["local","cookieBannerRead","true"],["local","cookieBannerReadDate","1"],["local","cookieConsent","declined"],["local","cookieConsent","false"],["local","cookieConsent","true"],["local","cookieConsentV2","1"],["local","cookiePreference","required"],["local","cookie_consent","1"],["local","cookie_consent","false"],["local","cookie_consent","true"],["local","cookie_usage_acknowledged_2","1"],["local","cookieconsent","true"],["local","cookies","0"],["local","cookies-selected","true"],["local","cookies-toast-shown","true"],["local","cookiesAccepted","1"],["local","cookiesAccepted","false"],["local","cookiesAccepted","true"],["local","cookiesMin","1"],["local","cookies_accepted_6pzworitz8","true"],["local","cookies_policy_status","true"],["local","cookies_view","true"],["local","dismissedPrivacyCookieMessage","1"],["local","dnt_preference","true"],["local","docs-cookie-consent","essential"],["local","explicitCookieAccept-24149","true"],["local","framerCookiesDismissed","true"],["local","gtag_enabled","1"],["local","hide-legal","1"],["local","injectjs-consent","denied"],["local","load-scripts-v2","2"],["local","privacy-cookie-consent","1"],["local","privacy-policy-accepted","true"],["local","safe.global","false"],["local","set_cookie_stat","false"],["local","set_cookie_tracking","false"],["local","sn.store.cookie_consent","1"],["local","soCookiesPolicy","1"],["local","storagePermission","true"],["local","technikmuseum-required-enabled","true"],["local","uninavIsAgreeCookie","true"],["local","userAcceptedAnalytics","false"],["local","vue-cookie-accept-decline-cookiePanel","accept"],["local","zglobal_Acookie_optOut","3"],["session","cb","1"],["session","sae-conversational-consent-msg-closed","true"],["stopScript","document.createElement","admiral"],["cookie","__a1cns","true","",""],["cookie","__a1cp","false","",""],["removeClass","wcc-popup-overflow","body","stay"],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","AcceptCookieOnOff","1","",""],["cookie","GoogleAnalyticOnOff","0","",""],["cookie","beleaf-che-cookie-categories","essential","",""],["cookie","bonta-divina-ita-cookie-categories","essential","",""],["cookie","emmi-che-cookie-categories","essential","",""],["cookie","studer-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-co-uk_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-cz_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-dk_cookies_consent_allowlist","0","",""],["cookie","acceptedCookiesRemarketing","required","",""],["set","BrockmanAllowedCookies.functional","true"],["set","BrockmanAllowedCookies.targeting","true"],["removeClass","show--consent","body","stay"],["set","Didomi","noopFunc"],["cookie","flexkcookie","1","",""],["cookie","wp_consent_functional","deny","",""],["cookie","wp_consent_marketing","deny","",""],["cookie","wp_consent_statistics","deny","",""],["cookie","Consent","0","",""],["cookie","cookie-bar","hide","",""],["cookie","cookie-settings-social","false","",""],["cookie","cookie-settings-statistics","false","",""],["cookie","gaconsent","true","",""],["cookieAndReload","CA_DT_V2","0","",""],["cookie","CA_DT_V3","0","",""],["stopAnimation","catch"],["set","realCookieBanner","undefined"],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["cookieAndReload","cookieAccepted","1","",""],["removeClass","hasCookieBanner","body","stay"],["set","tweakersConfig.userConfiguredConsent.googlemaps.approved","true"],["set","tweakersConfig.userConfiguredConsent.knightlab.approved","true"],["set","tweakersConfig.userConfiguredConsent.omny.approved","true"],["set","tweakersConfig.userConfiguredConsent.pcnltelecom.approved","true"],["set","tweakersConfig.userConfiguredConsent.soundcloud.approved","true"],["set","tweakersConfig.userConfiguredConsent.streamable.approved","true"],["cookie","tincx_cookie_notice_accepted","true","",""],["click",["button._a9_1"],"","1000"],["click",["[title=\"Manage Cookies\"]"]],["click",["[title=\"Reject All\"]"],"","1000"],["click",["button.sp_choice_type_11"]],["click",["button[aria-label=\"Accept All\"]"],"","1000"],["set","flagTcfLoaded","true"],["local","CMPList","$currentDate$"],["click",[".sp_choice_type_12[title=\"Options\"]"]],["click",["[title=\"REJECT ALL\"]"],"","500"],["click",["button[title=\"READ FOR FREE\"]"],"","1000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0008%3A0","1year"],["cookie","cb","{\"version\":\"1\",\"date\":\"2029_07_03\",\"third_party_consent\":\"withdrawn\",\"categories\":{},\"integration_controls\":{}}","","","reload","1"],["cookie","datr","mWTaZBxAoW8lFl0v3EpECGYi","1year","","reload","1"],["cookie","CookieControl","{\"interactedWith\":true,\"acceptedCategories\":[\"essentials\"]}"],["cookie","allow-marketing","false","",""],["cookie","allow-analytics","false","",""],["local","elementor","{\"__expiration\":{},\"pageViews\":1,\"popup_1276_times\":1}"],["click",["button[title^=\"Consent\"]"]],["click",["button[title^=\"Einwilligen\"]"]],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","CookieConsent","{stamp:%27IGA8uzBNs1DBQ0+vp/j0/Pjdqka8o6XzxQ05fqYJv31Y3xQgSRvliw==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1%2Cutc:1%2Cregion:%27null%27}","1year"],["cookie","CookieConsents","{\"StrictlyNecessary\":true,\"Analytical\":false,\"Performance\":false,\"AdvertisingAndTargeting\":false,\"timestamp\":\"\"}"],["cookie","cookie-consent-news-4","{\"categories\":{\"required\":true,\"improved_experience\":false,\"partners\":false},\"version\":4}"],["cookie","hbl_cookie_prefs_v1","[%22Essential%22]"],["cookie","mmc-cookie-consent","{\"Id\":\"c2457eddbecc20cbab3869374900e864\",\"CategoryID\":4}","1year"],["click",["button[onclick=\"IMOK()\"]"],"","500"],["cookie","FCCDCF","%5Bnull%2Cnull%2Cnull%2C%5B%22CP2G1QAP2G1QAEsACDENAdEgAAAAAAAAAAwIAAAGfgAgGfAA%22%2C%221~%22%2C%22EA7F77A0-0F26-47A6-A8A4-74D65175A664%22%5D%2Cnull%2Cnull%2C%5B%5D%5D"],["local","cookieConsent","{\"consented\":true,\"consentId\":\"1\",\"timestamp\":\"$now$\",\"levels\":{\"level1\":true,\"level2\":false,\"level3\":false,\"level4\":false}}"],["cookie","cookieConsent","functional=1&analytics=0&marketing=0","","","reload","1"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"]],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["local","UserCookieConsent","{\"__typename\":\"CookieConfigModel\",\"cookieSettings\":[],\"essential\":true,\"statistics\":false,\"marketing\":false}"],["cookie","gsbbanner","closed"],["cookie","cookie_preferences","{%22performance%22:false%2C%22marketing%22:false%2C%22necessary%22:true}"],["cookie","USE_COOKIE_CONSENT_STATE","{%22necessary%22:true}"],["cookie","sncc","P%3D8%3AV%3D77.0.0%26C%3DC01%26D%3Dtrue","","","domain","nature.com"],["cookie","sncc","P%3D65%3AV%3D14.0.0%26C%3DC01%26D%3Dtrue","","","domain","palgrave.com"],["cookie","ww-cookie-settings","{\"functional\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["cookie","bolConsentChoices","source#OFC|version#6|int-tran#false|ext-tran#false|int-beh#false|ext-beh#false","","","domain","www.bol.com","reload","1"],["cookie","cookiesjsr","%7B%22functional%22%3Atrue%2C%22analytics%22%3Afalse%2C%22facebook_pixel%22%3Afalse%2C%22iframe%22%3Atrue%2C%22video%22%3Atrue%2C%22facebook_messenger%22%3Afalse%7D"],["cookie","cookieconsent_status","dismiss","",""],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A0%2CC0005%3A0","","","domain","olympics.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","cookiesSettingsData","{\"1\":2,\"2\":0,\"3\":0,\"4\":0}"],["cookie","CONSENTMGR","consent:true%7Cts:$now$%7Cc1:0%7Cc3:0%7Cc5:1%7Cc6:0%7Cc7:0%7Cc8:0%7Cc9:1","","","domain","ups.com"],["cookie","HASSEENRECNOTICE","TRUE","","","domain","ups.com"],["cookie","SK_CONSENT","{%22hasAccepted%22:true%2C%22functional%22:false%2C%22necessary%22:true%2C%22statistics%22:false}","","","domain","skandia.se"],["cookie","ConsentChecked","{\"userHasSetCookies\":true,\"functionalityCookies\":false,\"statisticCookies\":false,\"marketingCookies\":false}"],["cookie","gcbca","","1day"],["cookie","gcbpl","p1|st1|pt1","1year"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0","","","domain","github.com"],["click",["#qc-cmp2-container button#disagree-btn:not([disabled])"]],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.com"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6ZmFsc2UsImltcGxpY3QiOmZhbHNlLCJyZWdpb24iOiIiLCJ0b2tlbiI6IlI1T3BFRU1NQTFmWGJQcHZVZ2Rnbm5PNGROMjJMejBQUzN2ajA0T0dHZFpTckd2RW9GVlpRVkpUSklUNElRbVYiLCJ0aW1lc3RhbXAiOiIyMDI1LTA3LTA5VDExOjMzOjEyLjAwNVoiLCJhbGxBbGxvd2VkIjpmYWxzZSwiY2F0ZWdvcmllcyI6W10sInZlbmRvcnMiOltdLCJzZXJ2aWNlcyI6W10sImltcGxpY2l0IjpmYWxzZX0=","1year"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["cookie","cookie_consent","1|0|0","1year"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","_evidon_suppress_notification_cookie","{\"date\":\"$currentISODate$\",\"suppressed\":true}","","","domain",".lenovo.com"],["cookie","cookie-consent","{\"marketing\":false,\"necessary\":true,\"version\":2}","","","domain",".gx.me"],["click",["button[data-role=\"necessary\"]"]],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["cookie","cookiesOptin","false","","","domain",".ing.be"],["local","DTAG_GUEST_PRIVACY_FLAGS","{\"infoService\":null,\"infoToBroadcasters\":false,\"infoToThirdParty\":null,\"marketing\":false,\"personalAdvertising\":false,\"personalizedUi\":false,\"productImprovements\":false,\"thirdParty\":false}"],["click",[".reject-all > button"]],["click",["#onetrust-consent-sdk button.ot-pc-refuse-all-handler"]],["click",["when-visible:#reject-all-gdpr"]],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","cookie_consent","{\"method\":\"DENY\",\"groups\":[]}","","","reload","1","domain",".hailo-windsystems.com"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["button.iubenda-cs-reject-btn"]],["click",["div[data-project=\"mol-fe-cmp\"] button[class*=\"consent\"]:not([class*=\"reject\"])"]],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","opt_out","analyse,werbe"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0009%3A0%2CC0002%3A0%2CC0003%3A1%2CC0004%3A1","1year"],["cookie","consents",":4:6:7:8:9:10:11:12:13:19:"],["set","dataLayer","{\"value\":[{\"signals\":[\"remixd\"]},{\"event\":\"remixd_gtm_fire\"}]}"],["cookie","xf_consent","%5B%22_third_party%22%5D","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","external-data-googlemaps-is-enabled","true","",""],["cookie","external-data-spotify-is-enabled","true","",""],["cookie","d_prefs","MjoxLGNvbnNlbnRfdmVyc2lvbjoyLHRleHRfdmVyc2lvbjoxMDAw","2629743","","domain","x.com"],["cookie","cookie_consent","%7B%22allowEssentials%22%3Atrue%2C%22allowFunctional%22%3Atrue%2C%22allowAnalytics%22%3Afalse%2C%22allowMarketing%22%3Afalse%7D"],["click",[".privacy-cp-wall #privacy-cp-wall-accept"]],["cookie","cm_default_preferences","{%22consent%22:[%22necessary%22%2C%22functional%22]%2C%22region%22:%22DEFAULT%22}"],["cookie","cm_eu_preferences","{%22consent%22:[%22necessary%22%2C%22functional%22]%2C%22region%22:%22EU%22}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["local","acceptedCookiesAt","$now$"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["cookie","OptanonConsent","groups=C0003%3A0%2CC0002%3A0%2CC0004%3A1%2CC0001%3A1%2CC0009%3A0","1year"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","cookie_preference","functional"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["local","solvia-consents","{\"tec\":true,\"pers\":false,\"ana\":false,\"publi\":false}"],["cookie","didomi_token","eyJ1c2VyX2lkIjoiMThkMmRlNWUtZWViOC02YmY3LWJiMGItYTA4MzI0OWNiNGFhIiwiY3JlYXRlZCI6IjIwMjQtMDEtMjFUMjE6MjE6MDAuMTg0WiIsInVwZGF0ZWQiOiIyMDI0LTAxLTIxVDIxOjIxOjA0Ljg4OFoiLCJ2ZW5kb3JzIjp7ImVuYWJsZWQiOlsiZ29vZ2xlIiwiYzpmYWNlYm9vay1ZeUpSQXllZCIsImM6eW91dHViZSIsImM6YWRvYmVhdWRpLUFXZTdyd3FkIiwiYzphbnVuY2lhbnRlX2xhX2xpZ2EiLCJjOmJlc29jeS1tRlVFYVpCTSJdfSwicHVycG9zZXMiOnsiZW5hYmxlZCI6WyJkYXRhX3NoYXJpbmciLCJkYXRhX3NoYXJpbmdfd2ViIiwiZGV2aWNlX2NoYXJhY3RlcmlzdGljcyIsImdlb2xvY2F0aW9uX2RhdGEiXX0sInZlcnNpb24iOjIsImFjIjoiREU2QU9BRVlBTmdBbFFEekFJY0FpU0RFNEFBQS5BQUFBIn0="],["cookie","euconsent-v2","CP4u7EAP4u7EAAHABBENAjEsAP_gAAAAAAAAg1NX_H__bX9r8Xr36ft0eY1f99j77uQxBhfJk-4FzLvW_JwX32EzNA26tqYKmRIEu3ZBIQFlHJHURVigaogVrzHsYkGchTNKJ6BkiFMRc2dYCF5vmYtj-QKY5_p_d3f52T-9_dv83dzzz81nv3f5f-clcLCdQ58tDfn_bRKb-5IO9_78v4v09t_rk2_eTVn_tevr7B-uft-7_XV-9_ffeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAxKADAAEQaikAGAAIg1DoAMAARBqIQAYAAiDUEgAwABEGotABgACINQAAA.f_wAAAAAAAAA"],["cookie","correosCookies","{\"tecnicas\":\"true\",\"analiticas\":\"false\",\"publicidad\":\"false\"}"],["local","CookiesConsent","{\"necessary\":true,\"functional\":true}"],["click",[".cky-btn-accept"]],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","plenty-shop-cookie","{\"necessary\":{\"amazonPay\":true,\"consent\":true,\"consentActiveStatus\":true,\"externalId\":true,\"session\":true,\"csrf\":true,\"paypal-cookies\":true},\"tracking\":{\"googleanalytics\":false,\"bingads\":false},\"marketing\":{\"googleads\":false,\"facebookpixel\":false,\"pinterest\":false},\"media\":{\"reCaptcha\":true},\"convenience\":{\"languageDetection\":false}}"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"Alle akzeptieren\"]"]],["cookie","aceptarCookiesSeen","{\"necesarias\":true,\"estadisticas\":false}","","","reload","1"],["cookie","cc_cookie","{\"level\":[\"necessary\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",[".button--necessary-approve"],"","4000"],["cookie","cookiesRules","{\"analytics\":false,\"personalized\":false,\"ads\":false}"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A1%2CC0003%3A1%2CC0004%3A1%2CC0005%3A1"],["cookie","CONSENTMGR","c1:0|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c14:0|c15:0|ts:1717325114359|consent:false"],["cookie","mml-cookie-agreed-version","1.0.0"],["cookie","mml-cookie-agreed","2","",""],["cookie","consentUUID","ce12400a-9c73-4bf8-8098-9e756366f942_34_38"],["cookie","consentUUID","4de1a7f3-4c2d-4f4e-9d18-b809b5d73ddb_33_34_38"],["cookie","consentUUID","b90d74c1-472a-4b7b-b6db-6fbac1efa5af_34_38"],["cookie","consentUUID","de4972d9-e581-40c3-921b-296d6456fad0_34"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Reject all\"]"],"","1000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"secondary\"]"]],["click",["[class^=\"qc-cmp2-buttons\"] > [data-tmdatatrack=\"privacy-other-save\"]"],"","1000"],["click",["button[mode=\"primary\"][data-tmdatatrack=\"privacy-cookie\"]"],"","1000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","1000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1","","","domain","www.redbull.com"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","www.redbull.com"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["click",["button[title=\"Zustimmen und weiter\"]"],"","1000"],["cookie","glf.functionality_consent","{\"functionality\":false,\"advertising\":false}","","","reload","1"],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["cookie","OptanonAlertBoxClosed","$currentISODate$"],["cookie","pr-cookie-consent","[]"],["cookie","cc","2:f","","","reload","1"],["click",["button[title*=\"AGREE\"]"],"","1000"],["click",["button[title=\"Godkänn alla cookies\"]"],"","1000"],["click",["button[title=\"AKZEPTIEREN UND WEITER\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["a[href][onclick=\"ov.cmp.acceptAllConsents()\"]"],"","1000"],["click",["button[data-id=\"save-all-pur\"]"],"","1000"],["click",["when-visible:button#save-all-pur"]],["click",["a[aria-label=\"Abonnieren Sie ein Postfach ohne Fremdwerbung\"]"],"","1000"],["cookie","ota_ga_consent","eyJkYXRlIjoiMjAyNC0wOS0yOFQxODoyNToxMy40MjlaIiwibmVzY2Vzc2FyeSI6dHJ1ZSwicGVyZm9ybWFuY2UiOmZhbHNlLCJtYXJrZXRpbmciOmZhbHNlfQ=="],["cookie","lush-commerce-cookies","%7B%22necessary%22%3Atrue%2C%22statistical%22%3Afalse%2C%22chat%22%3Atrue%2C%22reviews%22%3Atrue%7D","","","domain","lush.com"],["click",["button[mode=\"primary\"]"],"","1000"],["click",["#qc-cmp2-container button#accept-btn"]],["cookie","cc_cookie","{\"categories\":[\"consent-log\",\"cookie-consent\",\"mapSettings\"],\"revision\":0,\"data\":null,\"consentTimestamp\":\"$currentISODate$\",\"consentId\":\"ca1ba17b-868a-47b7-82e2-fd5499b57521\",\"lastConsentTimestamp\":\"$currentISODate$\"}","1year"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","acceptCookies","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[id=\"consent_prompt_submit\"]"],"","1000"],["click",["button[name=\"accept\"]"],"","1000"],["click",["button[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button[id=\"explicit-consent-prompt-reject\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["[data-testid=\"submit-login-button\"].decline-consent"],"","1000"],["click",["button[type=\"submit\"].btn-deny"],"","1000"],["setAttribute","img.js-lazy-img[src^=\"data:image/\"]","src","[data-src]"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["click",["div[class=\"t_cm_ec_reject_button\"]"],"","1000"],["click",["button[data-testid=\"required_cookies\"]"],"","1000"],["cookie","roamless_consent","%7B%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%2C%22necessary%22%3Afalse%2C%22preferences%22%3Afalse%7D"],["cookie","cookie_notice","eyJpdiI6InAvamFqQUdoTmhCajR0RWdyQmI2K2c9PSIsInZhbHVlIjoiZDFFdXdZNHkwOFltT0ZPYmVJWURpWXExMTJQQmRSQ1RndThac3lhMEwzRFhnTTIyVkVxcHVuQU83d1pWY2srd2dGTHI3MU9BYkg1Rmc4VzNBK0s0N3BuUDlkWXN3T21RNUJabVBsSEhESEtjYmQ3NmJZajZ6RlNMcXFqaFhsbHpVc281SFBUSzFWVEFSNUthMkhoRlhzVnljSmlvZkZsSklONlZSU3pIcFhYR3VORHlkN2wyZGZScHZzY0gxR2VwKytmNG8wU3FQR2JtSjY0NVpYS2JwNHhHVW5PZ1c1cHZaZDBVdWNnRVExSTlGTU1KYmk1Y1hRNWw2VHdKRWlaYXBUNVlXV3lMUklKWHZhSEVseUJpbHlENHpORjJBM05GN09WcXgzYzVRY29CL3ZOMXFFQ2d2c2RHRW1JcVlaUFVGM3k5dktTOVBYZUR4WmRTakZjVEdnPT0iLCJtYWMiOiJjYTFkZDJlMzhhNDVkMzI2MzE1NGQ5ODVkM2Y2MzM2MGE2ZmY3ZWU3MWFhZGFkODEwNjU3OTZiZmI2MzZhNTlkIiwidGFnIjoiIn0%3D","","","reload","1"],["cookie","cc-categories","[\"ESSENTIAL\"]"],["click",["button[title=\"Agree\"]"],"","1500"],["click",["a.cookie-permission--accept-button"],"","1600"],["click",["a.mmcm-btn-decline"],"","1000"],["click",["button.hi-cookie-btn-accept-necessary"],"","1000"],["click",["button[aria-label=\"Close\"]"],"","1000"],["local","wbdLTP","6934f2b8"],["click",["a.cc-btn.cc-allow"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["cookie","usercentrics_consent","{\"ad_storage\":0,\"analytics_storage\":0,\"functional\":0}"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["a#cookie-accept"],"","1000"],["cookie","cookie-optIn","{\"required\":true,\"statistics\":false,\"thirdParty\":true}"],["cookie","BRENGER_CM","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\"}"],["click",["button[title=\"Ich bin einverstanden\"]"],"","","1000"],["click",["button[title=\"Consent and continue\"]"],"","1000"],["local","cookieConsent","{\"consentedAt\":\"$currentISODate$\"}"],["click",["button.button-reject"],"","1000"],["click",["button.mde-consent-accept-btn"],"","2600"],["click",["button#consent_prompt_decline"],"","1000"],["cookie","cookie_policy","1718029577"],["cookie","cpc_en_gb","eyJhIjowLCJtIjowLCJ2IjoxLjl9"],["cookie","consent_date","$now$"],["cookie","consent_choice","functional","",""],["click",["button#ensRejectAll"],"","1500"],["click",["button[title=\"Kun nødvendige\"]"],"","2500"],["cookie","DR-cookie-consent","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["click",["button#btn-reject-all"],"","1000"],["click",["button[data-consent-trigger=\"1\"]"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","_nasStorageConsent","all=False&analysis=False&marketing=False&v=1"],["cookie","tavex_cookie_consent","{\"necessary\":true,\"preference\":false,\"marketing\":false,\"statistic\":false}"],["local","flipdish-cookies-expiry","$now$"],["local","flipdish-cookies-preferences","necessary"],["local","analytics_consent","{\"value\":\"denied\",\"version\":\"v1\",\"ts\":1}"],["cookie","__CA__","ODY4ODQxMA=="],["click",["button[data-dismiss=\"modal\"]"],"","1000"],["cookie","cookie-agreed-version","1.0.0"],["cookie","cookie_consents","{\"essential\":true,\"functional\":false,\"analytical\":false,\"promotional\":false}","","","reload","1"],["click",["button.oax-cookie-consent-select-necessary"],"","1000"],["cookie","CONSENTMGR","c2:0%7Cc3:0%7Cts:1737578911415%7Cconsent:false"],["click",["button.js-cookie-accept-all"],"","1000"],["cookie","consent","{\"consentId\":\"1\",\"categories\":{\"TechnicalRequired\":true,\"AnalyticsAndPerformance\":false,\"Marketing\":false}}"],["cookie","consentmode2","{\"ads\":false,\"analytics\":false,\"functional\":true,\"personal\":true,\"security\":true}","","","reload","1"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A0","1year"],["click",["button#zenEPrivacy_acceptAllBtn"],"","1000"],["cookie","tlnk_cwc","necessary_cookies=true"],["click",["button#cb-RejectAll"],"","1000"],["click",["button#DenyAll"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","gdpr_preferences","{\"consent\":false,\"pref\":{\"analytics\":0,\"targeting\":0,\"thirdparty\":0},\"ts\":1}"],["cookie","CookieConsent","mandatory"],["click",["button.cky-btn-reject"],"","1000"],["click",["button#reject-all-gdpr"],"","1000"],["click",["button#consentDisagreeButton"],"","1000"],["click",["button[title=\"Agree\"]"],"","1000"],["click",["button[title=\"Accepter et continuer\"]"],"","1500"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["click",[".show.modal .modal-dialog .modal-content .modal-footer a.s-cookie-transparency__link-reject-all"],"","1000"],["cookie","gCookieConsent","{\"stats\":false,\"prefs\":false,\"ads\":false,\"updatedAt\":1,\"respondedAt\":1}"],["click",["button.cookieselection-confirm-necessary"],"","2500"],["click",["button[value=\"essential\"]"],"","1000"],["click",["button.manage-cookies"],"","500"],["click",["button.save.primary-button"],"","750"],["cookie","consent","{\"functionality\":true,\"security\":true,\"ad\":false,\"personalization\":false,\"analytics\":false}","","","reload","1"],["cookie","cookies_consent","!gtag=false"],["click",["button.consent-info-cta.more"],"","500"],["click",["button.consent-console-save.ko"],"","750"],["cookie","CookieConsent","!teadspixel=false!gtag=false!matomocloud=false!tiktok=false!googletagmanager=false!pinterest=false"],["click",["label[title=\"Externe Medien\"]"],"","1000"],["click",["button.save-cookie-settings"],"","1200"],["cookie","cookie_consent","{\"technical\":true,\"marketing\":false,\"statistical\":false,\"cjValue\":null}","","","reload","1"],["click",["button.shared-elements-cookies-popup__modify-button"],"","1100"],["click",["button.shared-cookies-modal__current-button"],"","1300"],["local","cookie-policy","approve"],["click",["button#c-s-bn"],"","1000"],["cookie","consent_cookiespolicy","V2"],["cookie","consent_privacypolicy","V2"],["cookie","consent_termsofuse","V3"],["click",["a.cc-btn-decline"],"","1000"],["local","spaseekers:cookie-decision","accepted"],["local","spaseekers:cookie-preferences","{\"necessary\":\"granted\",\"functional\":\"denied\",\"analytics\":\"denied\",\"marketing\":\"denied\"}"],["click",["button.btn-reject-additional-cookies"],"","1000"],["cookie","evendo_privacysettings","{\"confirmed\":1,\"level\":2,\"state\":{\"t\":{\"accept\":1},\"p\":{\"accept\":0},\"s\":{\"accept\":0},\"k\":{\"accept\":0}}}"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["click",["button[aria-label=\"Accept selected cookies\"]"],"","1000"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["button[data-test=\"button-customize\"]"],"","500"],["click",["button[data-test=\"button-save\"]"],"","750"],["click",["button.cc-decline"],"","1000"],["cookie","consent_cookie","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}","","","reload","1"],["cookie","cookieBasic","$now$"],["cookie","_evidon_suppress_notification_cookie","{\"date\":\"$currentISODate$\"}"],["cookie","consent","S.false-T.false"],["cookieAndReload","pcseucookie","true","",""],["cookie","cookieconsent","technical"],["cookie","cookieconsentTimestamp","$now$"],["local","cookieConsent","{\"timestamp\":$now$,\"value\":false}"],["local","cookieConsentScopes","{\"timestamp\":$now$,\"value\":{\"allowMarketing\":false,\"allowStatistics\":false}}"],["click",["button[name=\"saveCookiesPlusPreferences\"]"],"","1000"],["click",["button#cmCloseBanner"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["click",["div.privacy-more-information"],"","600"],["click",["div#preferences_prompt_submit"],"","750"],["click",["button[data-component-name=\"reject\"]"],"","1000"],["click",["div[aria-label=\"Only allow essential cookies\"]"],"","1000"],["local","cookiesManager","{\"acceptedCategories\":[\"necessary\"]}"],["cookie","cookieControlPrefs","[]"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["cookie","COOKIE_OPT_IN","NO_OPT_IN"],["cookie","consents","{\"marketing\":false,\"marketing.marketing.marketing\":false,\"necessary\":true,\"necessary.necessary.necessary\":true,\"preferences\":false,\"preferences.preferences.preferences\":false,\"statistics\":false,\"statistics.statistics.statistics\":false}"],["click",["button#consentRefuseAllCookies"],"","1000"],["click",["button.cookies-ko"],"","1000"],["cookie","hide_cn","core"],["local","PrivacyPolicy[][core]","forever"],["click",["button.reject"],"","1000"],["click",["button.ot-btn-deny"],"","1000"],["click",["button.cn-decline"],"","1000"],["cookie","fc_cookieconsent_status","general"],["cookie","orejime","{\"site\":true,\"analytics\":false}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["click",["button#modalSettingBtn"],"","1500"],["click",["button#allRejectBtn"],"","1750"],["cookie","privacy","{\"cga\":0,\"cgc\":0,\"cfb\":0,\"cfb_share\":0,\"cvwo\":0}"],["click",["button#ez-accept-all"],"","1000"],["click",["a.cookie__close_text"],"","1000"],["cookie","orejime","{\"strictly_necessary\":1,\"tracking\":false}"],["click",["button#declineButton"],"","1000"],["click",["a[fs-cc=\"deny\"]"],"","1000"],["click",["button[title=\"Accept all\"]"],"","1000"],["cookie","museumnl-cookie-consent","{\"generalConsent\":true,\"version\":3}"],["click",["button#consent_wall_optout"],"","1000"],["cookie","complianceCookie","system"],["click",["button#saveCookies"],"","1800"],["cookie","BokioDNT","DoNotTrack"],["cookie","dataMercedesBenz","Marketing"],["click",["button.cc-button.cc-secondary"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["button.cookiesBtn__link"],"","1000"],["click",["div.cookie-reject"],"","1000"],["cookie","COOKIES","1|"],["click",["div.show-more-options"],"","500"],["click",["div.save-options"],"","650"],["cookie","cookieConsent","basis"],["cookie","thbcookies","{\"1\":0}"],["cookie","CMP","{\"categoryPreferences\":{\"essential\":true,\"analytics\":false,\"functional\":false,\"advertising\":false}}","","","reload","1"],["cookie","cookie-consent-1","{\"required_storage\":true,\"functionality_storage\":true,\"statistics_storage\":false,\"ad_storage\":false}"],["cookie","cookie-consent-2","%7B%22version%22%3A2%2C%22categories%22%3A%7B%22required%22%3Atrue%2C%22improved_experience%22%3Afalse%2C%22partners%22%3Afalse%7D%7D","1year"],["click",["a[role=\"button\"].button--secondary"],"","1000"],["click",["button[data-selector-cookie-button=\"reject-all\"]"],"","500"],["click",["button.ens-reject"],"","1000"],["click",["button.essential"],"","1000"],["cookie","gdpr","{\"types\":[\"ESSENTIAL\"],\"platform\":\"web\"}"],["cookie","cookies_and_content_security_policy","[]"],["click",["button[title=\"Close cookie notice without specifying preferences\"]"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["click",[".wt-ecl-button[href=\"#refuse\"]"],"","1000"],["click",["button.cc-nb-reject"],"","1000"],["click",["button[aria-label=\"Nur notwendige\"]"],"","1000"],["click",["button[aria-label=\"Only necessary\"]"],"","1000"],["click",["a#optout_link"],"","1000"],["cookie","cc_cookie_accept","null"],["cookie","cc_cookie_decline","cc_cookie_decline"],["cookie","cookie-agreed","C0000"],["click",["button#s-rall-bn"],"","1000"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"denied\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","","","reload","1"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["button[class=\"amgdprcookie-button -allow\"]"],"","1000"],["cookie","cookie_consent","{\"essential\":true,\"uid\":\"1\"}","","","reload","1"],["click",["button#js_keksNurNotwendigeKnopf"],"","1000"],["click",["#cookietoggle","input[id=\"CookieFunctional\"]","[value=\"Hyväksy vain valitut\"]"]],["click",[".show.modal .modal-dialog .modal-content .modal-body button[onclick=\"wsConsentReject();\"]"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["cookie","cookie-agreed","2"],["cookie","cookie-agreed-categories","[\"required\",\"video\"]"],["cookie","adiva_cookies","{\"success\":true,\"data\":{\"cookies\":{\"neophodniKolacici\":\"true\",\"statistickiKolacici\":\"false\",\"marketinskiKolacici\":\"false\"}}"],["cookie","cookieconsent_wig_2","{\"v\":2,\"c\":[],\"lc\":\"1\"}"],["cookie","user_cookie_consent","{\"values\":[\"essential\"],\"created_at\":1746326596,\"ttl\":131536000,\"version_name\":\"pl_1.0\",\"consent_id\":\"1\"}"],["cookie","__hs_cookie_cat_pref","1:false,2:false,3:false"],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookie","cc_cookie","{\"categories\":[\"necessary\",\"preference\"],\"level\":[\"necessary\",\"preference\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false,\"consent_date\":\"$currentISODate$\",\"consent_uuid\":\"00000000-0000-0000-0000-000000000000\",\"last_consent_update\":\"$currentISODate$\"}","","","domain",".www.drk-hannover.de"],["cookie","cc_external","allow","",""],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:true}","1year"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:true%2Cmarketing:true}","1year"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","sparda.privacySettings","[\"necessary\",\"\",\"\",\"\"]"],["cookie","cookie_info","all:0|req:1|track:1|marketing:0|social:0"],["click",["div[data-project=\"mol-fe-cmp\"] button[class*=\"level1PrimaryButton-\"]:not([class*=\"reject\"])"]],["cookie","HN-Cookie-Consent","base64:eyJWaWRlb0Nvb2tpZXMiOnRydWUsIkFuYWx5dGljc0Nvb2tpZXMiOmZhbHNlfQ==","","","domain",".helsenorge.no"],["click",[".prelim-manage-cookies-button.btn-default"]],["click",["button.UnstyledButton-module_root__FkkDX.Button-module_root__8RX49.csm_5f3e068b"],"","1200"],["local","cookie_consent","{\"essential\":true,\"analytics\":false}"],["local","winkCookieConsent","{\"accept\":false,\"rejectTime\":1}"],["cookie","CONSENTMGR","c1:1|c2:0|c3:0|c8:1|ts:$now$|consent:true"],["click",["#cookiescript_accept"]],["cookie","gdpr_settings","{\"allow\":\"I_ACCEPT\"}"],["click",["[data-qa=\"reject-non-essential-button\"]"]],["click",["button#disclaimer-reject_cookies-btn"]],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["#notice button[title=\"Godkänn alla\"]"]],["cookie","starter-cookie-data","hasAckowledged"],["click",["#cmpwrapper >>> .cmpboxbtnyes"]],["stopScript","document.oncontextmenu"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","/copy|cut|paste|selectstart/"],["stopTimeout","pop"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopScript","nocontextmenu"],["removeAttribute","onselectstart"],["stopOnWrite","document.onselectstart"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","disable_hot_keys"],["stopOnWrite","disable_copy"],["stopScript","document.onselectstart"],["stopScript","document.onmousedown"],["removeAttribute","oncontextmenu|onselectstart","body"],["stopScript","jQuery","contextmenu"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["stopScript","jQuery","overlay"],["stopListener","scroll"],["stopOnWrite","disableSelection"],["stopOnWrite","nocontext"],["stopScript","disableselect","reEnable"],["set","disableSelection","noopFunc"],["stopScript","eval","contextmenu"],["stopListener","copy","preventDefault"],["stopScript","disableEnterKey"],["set","console.clear","undefined"],["set","document.oncontextmenu","trueFunc"],["stopListener","/contextmenu|keydown/"],["set","Object.prototype.preroll","[]"],["stopScript","shortcut"],["stopScript","check","debugger"],["stopTimeout","debugger"],["set","console.clear","noopFunc"],["stopScript","oncontextmenu"],["stopScript","navigator","devtools"],["stopScript","setInterval","stateObject"],["stopScript","setTimeout","debugger"],["stopOnRead","devtoolsDetector"],["stopScript","RegExp","debugger"],["removeAttribute","onselectstart","body"],["set","flashvars.autoplay",""],["stopListener","mouseout","openLayer"],["removeText","script","stopPrntScr"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","contextmenu"],["stopListener","/contextmenu|keyup|keydown/"],["stopEvalIf","alert"],["set","Object.prototype._detectLoop","undefined"],["stopScript","RegExp","contextmenu"],["stopListener","keydown","123"],["stopInterval","devtool"],["stopTimeout","devtool"],["removeText","script","loc.hostname"],["removeText","script","var lh = location.host;"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["replaceText","script","window.location.reload"],["answerFetch","googlesyndication"],["removeText","style","selection"],["removeText","script","oncontextmenu"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopOnWrite","clickIE4"],["removeAttribute","oncontextmenu|onselectstart|onmousedown",".all-lyrics[oncontextmenu]","complete"],["stopListener","dragstart","","elements",".all-lyrics"],["removeText","script","nocontextmenu"],["stopListener","mousedown","","elements",".fancybox-container"],["removeText","script","disableRightClick"],["removeText","script","'contextmenu'"],["set","document.onselectstart","null"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopTimeout","pro-modal"],["answerFetch","doubleclick"],["removeText","script","reviveScroll","excludes","self.__next"],["editJson",".props[?.id==\"freestar-adblock-recovery\"].dangerouslySetInnerHTML"],["stopOnWrite","addLink"],["stopOnWrite","_sp_"],["stopOnRead","addLink"],["stopOnWrite","adBlockDetected"],["set","ADBdetected","noopFunc"],["stopOnRead","_sp_._networkListenerData"],["stopTimeout","Adblocker","10000"],["stopTimeout","()","2000"],["set","samDetected","true"],["set","checkPrivacyWall","noopFunc"],["stopScript","document.getElementById","undefined"],["stopTimeout","innerHTML"],["stopOnRead","oSpPOptions"],["set","detector_active","true"],["set","aoezone_adchecker","true"],["stopOnRead","fuckAdBlock"],["set","_sharedData.is_whitelisted_crawl_bot","true"],["set","ads_not_blocked","true"],["stopOnWrite","stopSelect"],["stopTimeout","faq/whitelist"],["stopOnRead","_sp_.mms.startMsg"],["stopTimeout","modal"],["stopTimeout","offsetHeight"],["stopScript","document.getElementById","none"],["stopScript","$","undefined"],["removeText","script","copyprotect"],["stopListener","/contextmenu|selectstart|copy/"],["stopOnRead","adtoniq"],["stopListener","contextmenu","a"],["stopScript","$","offsetHeight"],["stopTimeout","google_jobrunner"],["stopOnWrite","gdpr_popin_path"],["stopScript","$","showEmailNewsletterModal"],["removeAttribute","oncontextmenu|onselectstart"],["stopInterval","visibility","1000"],["removeAttribute","style","div#novelBoby","stay"],["set","commonUtil.openToast","null"],["set","NS_TVER_EQ.checkEndEQ","trueFunc"],["stopTimeout","adBlockDetected"],["removeAttribute","oncontextmenu|oncopy"],["stopInterval","removeChild"],["stopTimeout","an_message","500"],["set","document.oncontextmenu","noopFunc"],["stopListener","mouseout"],["stopOnWrite","ai_front"],["stopOnWrite","document.onkeypress"],["removeAttribute","oncopy|oncontextmenu","body"],["stopTimeout","forceRefresh"],["stopTimeout","head"],["stopListener","/copy|dragstart/"],["stopListener","","AdB"],["stopListener","copy","jQuery!==\"undefined\""],["stopOnRead","LBF.define"],["removeAttribute","onbeforecopy|oncontextmenu|oncopy|ondragstart|onmouseup|onselect|onselectstart"],["set","document.onkeydown","trueFunc"],["removeAttribute","oncontextmenu|onselectstart|oncut|oncopy"],["stopTimeout","Delay"],["stopScript","document.querySelector","adblock"],["stopScript","stopPrntScr"],["removeClass","click-to-scroll","body"],["stopTimeout","ai_"],["set","checkAds","noopFunc"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopListener","/contextmenu|copy|drag|dragstart/"],["stopScript","document.querySelectorAll","adblock"],["set","document.body.oncontextmenu","null","3"],["answerXhr","/hotjar|googletagmanager/"],["set","document.oncontextmenu","null","3"],["stopListener","DOMContentLoaded","load"],["set","SteadyWidgetSettings.adblockActive","false"],["stopOnRead","googletag"],["removeText","script","btnHtml"],["fastTimeout","count"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["set","ANN.ads.adblocked","false"],["stopTimeout","nn_mpu1","5000"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopOnRead","googletag.cmd"],["stopListener","/^(contextmenu|mousedown|keydown)$/","preventDefault"],["set","ramp.addUnits","noopFunc"],["removeText","script","ab927c49cf1b"],["stopListener","load","ad-wrap"],["replaceInXhr","/,\"expanded_url\":\"([^\"]+)\",\"url\":\"[^\"]+\"/g",",\"expanded_url\":\"$1\",\"url\":\"$1\"","/graphql"],["replaceInXhr","/,\"expanded_url\":\"([^\"]+)\",\"indices\":([^\"]+)\"url\":\"[^\"]+\"/g",",\"expanded_url\":\"$1\",\"indices\":$2\"url\":\"$1\"","/tweet-result"],["stopListener","copy","","elements","#__next"],["local","adblockNoticePermaDismiss","true"],["local","lastViewTime","$currentDate$"],["replaceArgument","Array.prototype.includes","0","undefined","condition","visitor-gate"],["stopOnStack","document.getSelection","inlineScript"],["set","confirm","noopFunc"],["answerFetch","adsbygoogle"],["stopListener","mousedown","function(t)"],["stopTimeout","clientHeight"],["local","mobile-app-recommend","{\"dismissed\":true,\"day\":30}"],["removeAttribute","style","body","stay"],["cookie","_tsr_pc","0","",""],["cookie","FTR_Article_PageView","2","",""],["stopInterval","e","1000"],["stopTimeout",".abort();","1000"],["stopListener","keydown","||_0x"],["removeText","script","Adblocker"]],"sites":{"calendarpedia.co.uk":[0],"gamepur.com":[0],"theodysseyonline.com":[0],"schools.by":[1],"claritin.ca":[2],"stamceldonor.be":[3],"bike-supply.de":[4],"modellbahndealer.de":[4],"modellbau-vordermaier.de":[4],"proabschluss-beratung.de":[5],"rassenlijst.info":[6],"5asec.pt":[7],"tui.fi":[7],"artech-sellerie.com":[8],"cambridge-centre.fr":[8],"helenevue.com":[8],"kinechartreuse.com":[8],"midlands.englandhockey.co.uk":[9],"studio3t.com":[10,11,12,13],"aeromexico.com":[14,17],"opticron.co.uk":[15],"variohm.de":[15],"gardenmediaguild.co.uk":[16],"zadowolenie.pl":[18,19,20],"borger.dk":[21],"bgextras.co.uk":[22],"queensfishandchipsgloucester.co.uk":[23],"learn.inesdi.com":[24],"mercedes-benz.cr":[25,790],"bere.co.uk":[26],"milvus.io":[27],"vegvesen.no":[27],"flexwhere.de":[28,246],"secfi.com":[28],"roxi.tv":[29],"firsttable.co.uk":[30],"chilledpackaging.co.uk":[31],"flamantonlineshop.cz":[32,33,34],"sandratex.cz":[32,33,34],"voda-zdarma.cz":[32,33,34],"fertagus.pt":[35],"warrenjames.co.uk":[36,37,38,39],"guess.eu":[40,41],"czech-server.cz":[42,43],"suntech.cz":[42,43],"ing.it":[44,45],"kanta.fi":[46],"rte.ie":[47,642],"games.co.uk":[48],"spielen.com":[48],"staralliance.com":[49,50,51],"serverstoplist.com":[52],"segro.com":[53],"supercamps.co.uk":[54],"dhbbank.nl":[55,170],"urban-rivals.com":[56],"dagvandewetenschap.be":[57],"docs.dyrector.io":[58],"docs.proxyman.com":[58],"docs.rehide.io":[58],"docs.unsloth.ai":[58],"gitbook.com":[58],"workable.com":[59,833],"sees.com":[60],"app.argos.education":[61,62],"startrescue.co.uk":[63],"ubuntu.com":[64],"dirtbikexpress.co.uk":[65],"saricurls.de":[66],"bo.de":[67],"careers.omedastudios.com":[68],"lasestrellas.tv":[69],"teket.jp":[70],"thelivingroomcinema.co.uk":[71],"admit-one.co.uk":[72],"arccinema.co.uk":[72],"genesiscinema.co.uk":[72],"omniplexcinemas.co.uk":[72],"reelcinemas.co.uk":[72],"enesco.co.uk":[73,232],"spusu.co.uk":[74],"pccomponentes.fr":[75],"pccomponentes.pt":[75],"bimedis.com":[76],"yambits.co.uk":[77],"athleticsreg.ca":[78],"bhaptics.com":[79],"whitepages.com":[80],"cycling74.com":[81],"atombank.co.uk":[82,231,233],"simpl.rent":[83],"grandprixradio.dk":[84,85,99,210,339],"bsh-russia.ru":[86],"asdatyres.co.uk":[87,321],"dbschenker-seino.jp":[88,89,312,388],"gov.lv":[90],"inmuebles24.com":[91],"airbubu.com":[92],"as-eweb.com":[92],"basiik.com":[92],"bearboss.com":[92],"odout.com":[92],"ouiorganic.com":[92],"tiefenthaler-landtechnik.ch":[93],"aaronia.com":[94],"alpenverein.shop":[94],"anglingdirect.co.uk":[94,95],"spanienweinonline.ch":[94],"tehnomix.bg":[94],"batesenvironmental.co.uk":[96,150],"aquacard.co.uk":[97,161,290],"myscience.org":[98],"gandwfurniture.co.uk":[100],"bvk-beamtenversorgung.de":[101],"zlavomat.sk":[102],"justanswer.co.uk":[103],"justanswer.es":[103],"innenrollo.de":[104,648],"arnosarms.co.uk":[105],"barntgreeninn.co.uk":[105],"browns-restaurants.co.uk":[105],"castleportobello.co.uk":[105],"dehemspub.co.uk":[105],"dukeofdevonshireeastbourne.co.uk":[105],"edinborocastlepub.co.uk":[105],"flanagansappleliverpool.co.uk":[105],"fontbrighton.co.uk":[105],"harrycookcheltenham.co.uk":[105],"hartsboatyard.co.uk":[105],"harvester.co.uk":[105],"hawkinsforge.co.uk":[105],"hopeandbearreading.co.uk":[105],"millerandcarter.co.uk":[105],"ploughandharrowaldridge.co.uk":[105],"princessofwalespub.co.uk":[105],"queenandcastlekenilworth.co.uk":[105],"radicalsandvictuallers.co.uk":[105],"redlionhandcross.co.uk":[105],"sonofsteak.co.uk":[105],"stgeorgeanddragon.co.uk":[105],"stonehouserestaurants.co.uk":[105],"the-albany.co.uk":[105],"theadelphileeds.co.uk":[105],"theanchorinnirby.co.uk":[105],"theappletreegerrardscross.co.uk":[105],"thearkley.co.uk":[105],"theashtonbristol.co.uk":[105],"thebankplymouth.co.uk":[105],"thebathamptonmill.co.uk":[105],"theblackbullyarm.co.uk":[105],"thebootmappleboroughgreen.co.uk":[105],"thebotanistbristol.co.uk":[105],"thebullislington.co.uk":[105],"thecavershamrosereading.co.uk":[105],"thechampionpub.co.uk":[105],"thecliffcanfordcliffs.co.uk":[105],"thecockinncockfosters.co.uk":[105],"thederbyarmsepsom.co.uk":[105],"thedewdropinnoxford.co.uk":[105],"thedukesheadcrawley.co.uk":[105],"theencorestratford.co.uk":[105],"theferry.co.uk":[105],"thejerichooxford.co.uk":[105],"thejunctionharborne.co.uk":[105],"thelambchiswick.co.uk":[105],"thepalaceleeds.co.uk":[105],"therailwayblackheath.co.uk":[105],"theramsheaddisley.co.uk":[105],"therocketeustonroad.co.uk":[105],"thesalisburyarmsedinburgh.co.uk":[105],"thesheepheidedinburgh.co.uk":[105],"thespaniardshampstead.co.uk":[105],"thesunclapham.co.uk":[105],"theswanbroadway.co.uk":[105],"thevolunteernw1.co.uk":[105],"thewarrenwokingham.co.uk":[105],"thewashingtonhampstead.co.uk":[105],"thewhitehartpirbright.co.uk":[105],"thewhitehartse19.co.uk":[105],"tobycarvery.co.uk":[105],"vintageinn.co.uk":[105],"whitehartbrasted.co.uk":[105],"whitehorseradlett.co.uk":[105],"woolpackstokemandeville.co.uk":[105],"cora-broodjes.nl":[106,391,428],"haban-uhren.at":[106,107,428,429],"firstclasswatches.co.uk":[108,218,219,220],"etbygg.com":[109],"fantasyfootballgeek.co.uk":[109],"garcia-ibanez.com":[109],"produx.ch":[109],"statisticsanddata.org":[110],"cms-wheels.com":[111],"mypensiontracker.co.uk":[112],"thejazzcafe.com":[113,452],"vivamanchester.co.uk":[113,452],"m-tac.pl":[114],"baltic-watches.com":[115],"boardstar.cz":[116],"horecaworld.be":[117,213],"ihrlabor.befundpost.at":[118],"auto1.com":[119,128],"fetch.ai":[120],"solana.com":[121,385],"wifikaernten.at":[122],"nike.com.pe":[123],"london-tickets.co.uk":[124],"neuhauschocolates.com":[125],"allstarssportsbars.co.uk":[126,130],"barandblock.co.uk":[127,308,309,310],"beefeater.co.uk":[127,308,309,310],"brewersfayre.co.uk":[127,308,309,310],"tabletable.co.uk":[127,308,309,310],"whitbreadinns.co.uk":[127,308,309,310],"my2n.com":[129],"smartsavebank.co.uk":[131],"samplerite.com":[132],"seswater.co.uk":[133,306],"remanga.org":[134,382],"topuniversities.com":[135],"alhurra.com":[135,686],"rockpoint.cz":[136],"skaling.de":[137,138,139],"cineplanet.com.pe":[140],"esimplus.me":[141],"followalice.com":[142,143],"karate.com":[143],"myriad.social":[143],"quooker.nl":[144,145],"helmut-fischer.com":[146],"0815.eu":[147],"bar-tek.com":[147],"belisse-beauty.co.uk":[147],"berrybase.de":[147],"billerbeck.shop":[147],"cordon.de":[147],"damasko-watches.com":[147],"gameseal.com":[147],"khebikes.com":[147],"korodrogerie.de":[147,148],"leki.com":[147],"nordfishing77.at":[147],"tz-bedarf.de":[147],"fizz.hu":[149,256],"dom.ru":[151],"igta5.com":[151],"zhik.com":[151],"ford.lt":[152],"stromnetz.berlin":[153,172],"containerandpackaging.com":[154],"olx.uz":[155],"searchforsites.co.uk":[156],"citibank.pl":[157],"407etr.com":[158],"watchaut.film":[159],"safedeliveries.nl":[160],"britishcornershop.co.uk":[162],"guter-gerlach.de":[163,762],"premium-hifi-shop.com":[164],"prosenectute.ch":[165],"kpcen-torun.edu.pl":[166],"healthygamer.gg":[167],"atlanticcouncil.org":[168],"smiggle.co.uk":[169],"marcos.com":[171],"skouras-carpets.gr":[173],"cambridgebs.co.uk":[174],"xhaccess.com":[175,1034],"xhopen.com":[175,1034],"xhwebsite5.com":[175,1034],"affordablemobiles.co.uk":[176,425,426],"s-court.me":[176],"kamera-express.fr":[177],"photospecialist.co.uk":[177],"photobooth.online":[178],"pangleglobal.com":[179],"shopbuilder.co.nl":[180],"thomasmorris.co.uk":[180,668],"ludlowbrewery.co.uk":[181],"cote.co.uk":[182],"unsplash.com":[182],"afarmaciaonline.pt":[183],"m.supersport.hr":[184],"kitepackaging.co.uk":[185,188],"privatekeys.pw":[186],"wst.tv":[187],"regenwald-schuetzen.org":[189],"santander.rewardgateway.co.uk":[190,194],"supporthub.experian.co.uk":[191],"ifortuna.cz":[192,297],"hashop.nl":[193,571],"pvcvoordeel.nl":[195],"witway.nl":[195],"physikinstrumente.de":[196],"vu.lt":[196,655],"cormarcarpets.co.uk":[197],"radurlaub.com":[197],"bulletindegestion.fr":[198],"etwinning.at":[199],"plassenburg.de":[200],"roofingmegastore.co.uk":[201],"plusujemy.pl":[202],"lemke.de":[203],"dirk.nl":[204],"chipsaway.co.uk":[205],"nft.chaingpt.org":[206],"zagorz.pl":[207,209],"biggreenegg.co.uk":[208],"donauauen.at":[211],"gotransit.com":[212],"secondsol.com":[213],"epicdrama.eu":[214],"magdeleyns.be":[215],"sandboxservices.be":[215],"book-n-drive.de":[216],"twenga.co.uk":[217],"twenga.it":[217],"drinksking.sk":[221],"vitbikes.de":[222],"daltonmaag.com":[223],"doutorfinancas.pt":[224],"digibest.pt":[225],"dominospizza.pl":[226],"delta.com":[227,805],"ebilet.pl":[228],"ehlers-danlos.org":[229,230],"endgame.id":[234],"anderweltverlag.com":[235],"forcetools-kepmar.eu":[235],"shop-naturstrom.de":[235],"vamos-skateshop.com":[235],"e-pole.pl":[236],"spuntinoheathrow.com":[237,259],"europarl.europa.eu":[238],"figshare.unimelb.edu.au":[239,240],"figshare.wesleyan.edu":[239,240],"indigo.uic.edu":[239,240],"irr.singaporetech.edu.sg":[239,240],"researchdata.smu.edu.sg":[239,240],"kaleidoscope.co.uk":[241],"foxtrail.fjallraven.com":[242],"fogaonet.com":[243],"wps.com":[244,248],"lasmallagency.com":[245],"watch.sonlifetv.com":[247],"depop.com":[249,250,251],"usnews.com":[252],"bsi.si":[253],"reliant.co.uk":[254,255],"flinders.edu.au":[257],"shopping.copaair.com":[258],"outwrite.com":[260],"bka.de":[261],"repair.wd40.com":[262],"imola.motorsportreg.com":[263,264],"motorsportreg.com":[263,264],"yoomoney.ru":[265],"mx.com":[266],"geelyautomobile.by":[267],"autohaus-musberg.de":[268],"autohaus-reitermayer.de":[268],"ford-autogalerie-alfeld.de":[268],"ford-diermeier-muenchen.de":[268],"ford-duennes-regensburg.de":[268],"ford-foerster-koblenz.de":[268],"ford-fuchs-uffenheim.de":[268],"ford-haefner-und-strunk-kassel.de":[268],"ford-hessengarage-dreieich.de":[268],"ford-horstmann-rastede.de":[268],"ford-mertens-beckum.de":[268],"ford-norren-weissenthurm.de":[268],"ford-westhoff-hamm.de":[268],"huss-licht-ton.de":[269],"margin.utex.io":[270],"falabella.com.pe":[271],"coin360.com":[272],"jazz.fm":[273],"clearblue.com":[274],"kh.hu":[275,276,277],"sextubespot.com":[278,332],"qwice.com":[279],"livedoor.biz":[280],"longines.com":[281,282,283,284],"grizly.pl":[285],"mall.hu":[286,287,288],"bulder.no":[289,297,334],"kyoceradocumentsolutions.co.uk":[291,457,458],"encord.com":[292],"ourworldofpixels.com":[293],"courierexchange.co.uk":[294,295,296],"haulageexchange.co.uk":[294,295,296],"goteborg2023.com":[298],"neliosoftware.com":[299],"adidas.co.uk":[300],"adidas.cz":[300],"adidas.dk":[300],"supplier.stellantis.com":[301],"bizkaia.eus":[302,303,304,305],"getimg.ai":[307],"ionmobile.es":[311],"helitransair.com":[313],"schulze-immobilien.de":[314],"ledenicheur.fr":[315],"pricespy.co.uk":[315],"argentos.barcelona":[316],"crearunapaginaweb.cat":[316],"monitorulneamt.ro":[317],"vater-it.de":[318],"asko.fi":[319],"yourstorebox.com":[320],"lassociation.fr":[322],"bzgeisacktal.it":[323],"kaltern.eu":[323],"kontaktbazar.at":[323],"lagundo.eu":[323],"myhome.at":[323],"pasching.at":[323],"ratschings.eu":[323],"wals-siezenheim.at":[323],"rittal.com":[324],"reviewmeta.com":[325,971],"investmap.pl":[326],"fitnesstukku.fi":[327,328],"handelsbanken.co.uk":[329],"handelsbanken.fi":[329],"juntadeandalucia.es":[330],"solo.io":[331],"clearspend.natwest.com":[333],"posterstore.ca":[335],"posterstore.es":[335],"posterstore.jp":[335],"posterstore.nl":[335],"cut-tec.co.uk":[336],"dresscode-knoppers.de":[337],"hypotheker.nl":[338],"gdpr.twitter.com":[340],"kinetico.co.uk":[341,342],"theradiatorcentre.com":[341,342],"exaktacreative.se":[343],"wayfair.co.uk":[344],"wayfair.ie":[344],"dunkinextras.com":[345],"shopbuddies.be":[346,347],"shopbuddies.it":[346,347],"mobire.ee":[348],"gamemaker.io":[349],"blog.documentfoundation.org":[350],"yuboto-telephony.gr":[351],"abels.co.uk":[352],"ames-tools.co.uk":[352],"arturofuente.com":[352,354,355],"businessaccountingbasics.co.uk":[352,353,354,356,358,359],"cosasdemujer.com":[352],"drei-franken-info.de":[352],"equalexchange.co.uk":[352,353,354],"healthera.co.uk":[352],"inds.co.uk":[352],"kiakkoradio.fi":[352],"lyndonroofing.co.uk":[352],"motofocus.pl":[352],"netrix.de":[352,354],"prenota.humanitas.it":[352],"ribescasals.com":[352],"sumsub.com":[352,353,354],"swnsdigital.com":[352,353,354],"toyota.co.uk":[352,353,354,357,358,359],"turcolegal.com":[352],"bettermarketing.pub":[360],"thealliance.ai":[361],"ultrahuman.com":[362],"cpc2r.ch":[363],"chamaeleon.de":[364,768,769],"safe.global":[365,411],"starwalk.space":[366],"vitotechnology.com":[366],"76.ru":[367],"ircity.ru":[367],"ngs70.ru":[367],"lukify.app":[368],"adfilteringdevsummit.com":[369],"lifesum.com":[370],"drafthound.com":[371,372],"mediathekviewweb.de":[373],"gs1.se":[374,395],"ecoints.com":[375],"virginexperiencedays.co.uk":[376],"sacal.it":[377],"fwd.com":[378,379],"luvvoice.com":[380],"varusteleka.com":[381],"watch.co.uk":[383],"espadrij.com":[384],"hygiene-shop.eu":[384],"worldlibertyfinancial.com":[386,419],"schneideranwaelte.de":[387],"faucetcrypto.com":[389],"tennessine.co.uk":[390],"animelib.org":[392],"yaoilib.net":[392],"europemadesoftware.eu":[393],"erc51.ru":[394],"streamclipsgermany.de":[395],"thingtesting.com":[395],"kokku-online.de":[396],"ultraleds.co.uk":[397],"cityfalcon.ai":[398],"villagrancanaria.com":[399],"octopusenergy.co.jp":[400],"winerack.com":[401],"mui.com":[402],"form.fillout.com":[403],"tower.dev":[404],"geomiq.com":[405],"wifiman.com":[406],"injectjs.net":[407],"namensetiketten.de":[408],"app.privacy.com":[409],"geotastic.net":[410],"aida64.co.uk":[412,413],"aida64.de":[412,413],"store.servicenow.com":[414],"soquest.xyz":[415],"bittimittari.fi":[416],"technikmuseum.berlin":[417],"abs-cbn.com":[418],"fleksberegner.dk":[420],"zoho.com":[421],"threads.com":[422,479],"farmaline.be":[423],"redcare.it":[423,657],"order-order.com":[424],"alpen.co.uk":[427],"clinicalondon.co.uk":[427],"foleys.ie":[427],"fryerndental.co.uk":[427],"hampshireimplantcentre.co.uk":[427],"heikkala.com":[427],"innohome.com":[427],"londonwomenscentre.co.uk":[427],"simkort.se":[427],"weetabix.co.uk":[427],"weetabix.es":[427],"weetabix.nl":[427],"weetabixea.com":[427],"weetabixfoodcompany.co.uk":[427],"weetabixonthego.co.uk":[427],"argos-tradein.co.uk":[430,431],"beleaf.ch":[432],"bontadivina.it":[433],"emmi-industrie.com":[434],"kaeserei-studer.ch":[435],"puzzleyou.co.uk":[436],"puzzleyou.cz":[437],"puzzleyou.dk":[438],"cinkciarz.pl":[439],"eurogamer.net":[440,441,550,551,552,553],"unavidadeviaje.com":[442],"lavanguardia.com":[443,608],"strefabiznesu.pl":[443],"sachisushi.dk":[444,445,446,447],"erholung-oberstdorf.de":[448],"gaestehaus-schlegel.de":[448],"gasthof-riefenkopf.de":[448],"kueren.de":[448],"reifenservice-oberstdorf.de":[448],"notaris.be":[449,450,451],"220.lv":[453,454],"pdfa.org":[455],"tuhlteim.de":[455,456],"1000-haushaltstipps.de":[456],"24hessen.de":[456],"ac-grimmen.de":[456],"accace.cz":[456],"akademie-management.de":[456],"arabesque-essen.de":[456],"arsdigita.de":[456],"autobrinkmann.de":[456],"b757.info":[456],"brachmannofficial.com":[456],"brauerei-strate.de":[456],"bsk-consulting.de":[456],"c-parts.de":[456],"canvascga.com":[456],"cranimax.com":[456],"denk-doch-mal.de":[456],"derklassiker.de":[456],"desser.co.uk":[456],"devm.io":[456],"duft-werk.de":[456],"egon-w-kreutzer.de":[456],"evkirche-eilsen.de":[456],"fakturia.de":[456],"feucht-obsttechnik.de":[456],"ffzblossin.de":[456],"forwardis.com":[456],"goesser.at":[456],"hannover-living.de":[456],"hardware-helden.de":[456],"infobroker.de":[456],"inicionet.com":[456],"jankarres.de":[456],"lichttraeumer.de":[456],"m38a1.de":[456],"manyanet.org":[456],"mixingmonster.com":[456],"oakbeardcare.com":[456],"pandore-gendarmerie.org":[456],"pizzeria-algusto.de":[456],"plzenoviny.cz":[456],"pndracingteam.net":[456],"pocket-pirates-prt.de":[456],"puntigamer.at":[456],"restaurantsbrighton.co.uk":[456],"rolandgermany.com":[456],"rossoft.co.uk":[456],"salzerkfz.de":[456],"salzstreuner.de":[456],"samenbank-berlin.de":[456],"seifriz-preis.de":[456],"softedu.pl":[456],"stefke-heilbronn.de":[456],"testefiorite.it":[456],"thomasschlechter.de":[456],"tuhlteim-pedia.de":[456],"tulipize.com":[456],"vapecoco.com":[456],"viel-unterwegs.de":[456],"visitmedia.de":[456],"von-neindorff-stiftung.de":[456],"wichmann.biz":[456],"wohnmobilcenter-drechsler.de":[456],"yogainspires.co.uk":[456],"yurishop.it":[456],"zabel-group.de":[456],"zahnarzt-dr-henkel.de":[456],"zimmerwetter.de":[456],"kenbrownmotors.co.uk":[459],"pentagon-group.co.uk":[459],"suttonparkgroup.co.uk":[459],"toomeymotorgroup.co.uk":[459],"blog.whatsapp.com":[460],"faq.whatsapp.com":[460],"www.whatsapp.com":[460],"tweakers.net":[461,462,463,464,465,466],"alpewa.com":[467],"faroshopping.it":[467],"instagram.com":[468,976],"sourcepointcmp.bloomberg.co.jp":[469,470,471],"independent.co.uk":[471],"giga.de":[471],"consent.fastcar.co.uk":[472],"tapmaster.ca":[472],"express.co.uk":[473,474],"cmpv2.standard.co.uk":[475,476],"cmpv2.independent.co.uk":[477],"thetrainline.com":[478,499],"messenger.com":[480],"stwater.co.uk":[481,732],"easyfind.ch":[482,483,484],"spiegel.de":[485,486,595],"bergbauernmilch.de":[487],"wwf.fi":[487],"dasinvestment.com":[488],"rmg.co.uk":[489],"chase.co.uk":[490],"svt.se":[491],"hubblehq.com":[492],"hwebber.co.uk":[493],"fplstatistics.co.uk":[494,495],"vr.fi":[496],"oem.no":[497],"my.tonies.com":[498],"cambio-carsharing.de":[498],"festoolcanada.com":[498],"myfabrics.co.uk":[498],"glamour.com":[499,567],"jatekokxl.hu":[499,561,562],"tredz.co.uk":[499,572],"visitsingapore.com":[499,694],"online.depo-diy.ee":[500],"aufstiegs-bafoeg.de":[501],"planningportal.co.uk":[502],"canva.dev":[503],"nature.com":[504],"palgrave.com":[505],"webwave.me":[506],"bol.com":[507],"osmanlicakelam.net":[508],"mic.eucast.org":[509],"olympics.com":[510,511],"patagonia.com":[510,590],"atlanticsuperstore.ca":[510,572],"fortinos.ca":[510,572],"newfoundlandgrocerystores.ca":[510,572],"obi.pl":[512],"buywholefoodsonline.co.uk":[513],"ups.com":[514,515],"skandia.se":[516],"welcomestores.gr":[517],"gallup.com":[518,519],"github.com":[520],"ilgiornale.it":[521],"filehippo.com":[522],"autoliitto.fi":[523],"dimensione.com":[524],"pepper.pl":[525],"hotukdeals.com":[525],"chollometro.com":[525],"spares2repair.co.uk":[526],"autoparti.it":[527,528],"avtochastionline24.bg":[527,528],"bildeleshop.dk":[527,528],"buycarparts.co.uk":[527,528],"lenovo.com":[529],"gx.me":[530],"opensea.io":[531],"handyhuellen.de":[532],"ing.be":[533],"web.magentatv.de":[534],"insights.assetmanagement.hsbc.com":[535],"20min.ch":[536],"ardushop.ro":[537],"immo-banques.fr":[538],"hailo-windsystems.com":[539],"straschu-ev.de":[540],"virgilio.it":[541],"dailymail.co.uk":[542],"busenladies.de":[543],"massierendeladies.de":[543],"nsladies.de":[543],"1a-immobilienmarkt.de":[544],"1a-reisemarkt.de":[544],"vogue.co.uk":[545],"news.sky.com":[546],"radiox.co.uk":[547],"technopat.net":[548],"salesforce.com":[549],"paxsite.com":[549],"pricerunner.dk":[549],"theaa.ie":[549],"thehaul.com":[549],"reedpop.com":[550,551],"videogameschronicle.com":[550,551],"constantin.film":[554,555],"x.com":[556,1044],"nordax.com":[557],"oggi.it":[558],"coinbase.com":[559,560],"alan.com":[563],"iex.nl":[564],"lrb.co.uk":[565],"vanharen.nl":[565],"nd.nl":[566],"ilrestodelcarlino.it":[568],"mappy.com":[569,658],"bfmtv.com":[569,609],"boursier.com":[569,659],"hotelsbarriere.com":[569],"lechorepublicain.fr":[569],"maville.com":[569],"parismatch.com":[569],"mysanantonio.com":[570],"seattlepi.com":[570],"sfgate.com":[570],"solvia.es":[573],"as.com":[574,575,609],"correos.es":[576],"adventisten.de":[577],"money.it":[578],"omroepzeeland.nl":[579],"stilord.pl":[580],"stilord.fr":[580],"xataka.com":[581],"consent.finanzen.ch":[582],"cmp.techbook.de":[582],"cmp-sp.sportbuzzer.de":[582],"technikum-wien.at":[583],"seen.es":[584],"yazio.com":[585],"blackpoolgazette.co.uk":[586],"lep.co.uk":[586],"northamptonchron.co.uk":[586],"thestar.co.uk":[586],"portsmouth.co.uk":[586],"anguscountyworld.co.uk":[586],"banburyguardian.co.uk":[586],"bedfordtoday.co.uk":[586],"biggleswadetoday.co.uk":[586],"bucksherald.co.uk":[586],"buxtonadvertiser.co.uk":[586],"chad.co.uk":[586],"daventryexpress.co.uk":[586],"derbyshiretimes.co.uk":[586],"derbyworld.co.uk":[586],"derryjournal.com":[586],"dewsburyreporter.co.uk":[586],"doncasterfreepress.co.uk":[586],"falkirkherald.co.uk":[586],"fifetoday.co.uk":[586],"halifaxcourier.co.uk":[586],"harboroughmail.co.uk":[586],"harrogateadvertiser.co.uk":[586],"hartlepoolmail.co.uk":[586],"hemeltoday.co.uk":[586],"hucknalldispatch.co.uk":[586],"lancasterguardian.co.uk":[586],"leightonbuzzardonline.co.uk":[586],"lutontoday.co.uk":[586],"meltontimes.co.uk":[586],"miltonkeynes.co.uk":[586],"newryreporter.com":[586],"newsletter.co.uk":[586],"northantstelegraph.co.uk":[586],"northumberlandgazette.co.uk":[586],"peterboroughtoday.co.uk":[586],"rotherhamadvertiser.co.uk":[586],"stornowaygazette.co.uk":[586],"surreyworld.co.uk":[586],"thescarboroughnews.co.uk":[586],"thesouthernreporter.co.uk":[586],"wakefieldexpress.co.uk":[586],"worksopguardian.co.uk":[586],"yorkshireeveningpost.co.uk":[586],"yorkshirepost.co.uk":[586],"saseurobonusmastercard.se":[587],"engaro.sk":[588],"flaschenpost.de":[589],"gloeckle.de":[589],"barclays.co.uk":[591],"maanmittauslaitos.fi":[592,593],"chip.de":[594],"raspberry-pi-geek.de":[596],"lbc.co.uk":[597],"derstandard.de":[598],"huffingtonpost.it":[599],"spaziogames.it":[599],"today.it":[599],"consent.economist.com":[600],"privacy.motorradonline.de":[601],"dailystar.co.uk":[602,603,604,605],"mirror.co.uk":[602,603,604,605],"redbull.com":[606,607],"st.nu":[608],"24sata.hr":[608],"androidplanet.nl":[608],"belfasttelegraph.co.uk":[608],"di.se":[608],"diariocordoba.com":[608],"dn.se":[608],"dumpert.nl":[608],"elplural.com":[608],"france24.com":[608],"heraldo.es":[608],"lasexta.com":[608,879],"lejsl.com":[608],"letelegramme.fr":[608],"nicematin.com":[608,1010],"rankia.com":[608],"rtbf.be":[608,658],"shure.com":[608],"standaard.be":[608,658],"sydsvenskan.se":[608],"xpress.fr":[608],"mein-mmo.de":[609],"heureka.sk":[609],"film.at":[609],"dna.fr":[609],"cmp.motorsport-magazin.com":[610],"foodbooking.com":[611],"njspotlightnews.org":[612],"sportiva.shueisha.co.jp":[613],"wpb.shueisha.co.jp":[613,875],"badgeland.no":[614],"stickerland.dk":[614],"bergans.com":[615],"consent.radiotimes.com":[616],"cmp.omni.se":[617],"cmp.tv.nu":[617],"sp-cdn.pcgameshardware.de":[618],"cmp.mz.de":[618],"epochtimes.de":[619],"cmp.chip.de":[620],"yourweather.co.uk":[621],"kicker.de":[622],"web.de":[623,625],"plus.web.de":[624],"visionapartments.com":[626],"lush.com":[627],"dailypost.co.uk":[628],"dailyrecord.co.uk":[629],"rally-maps.com":[630],"lvz.de":[631],"ndz.de":[631],"solinger-tageblatt.de":[631],"sportbuzzer.de":[631],"torgauerzeitung.de":[631],"fletcherlandgoedhotelrenesse.nl":[632],"gbm.hsbc.com":[633],"hsbc.co.uk":[634],"internationalservices.hsbc.com":[634],"history.hsbc.com":[634],"about.hsbc.co.uk":[635],"privatebanking.hsbc.com":[636],"argos.co.uk":[637],"mobi24.it":[638],"lipo.ch":[639],"schubiger.ch":[640],"salzburg.info":[641],"beko.com":[642],"carrefour.fr":[642],"flightradar24.com":[642,658],"konami.com":[642],"jobs.redbull.com":[642],"stenaline.co.uk":[642],"tntsports.co.uk":[642],"wickes.co.uk":[642],"hallmarkchannel.com":[643],"noovle.com":[643],"plarium.com":[643],"vodafone.com":[644],"unternehmensregister.de":[645],"roamless.com":[646],"myjobquote.co.uk":[647],"cmp.am-online.com":[649],"consent.newsnow.co.uk":[649],"koeser.com":[650],"kuehlungsborn.de":[651],"espressocoffeeshop.com":[652],"zara.com":[653],"ncaa.com":[654],"protothema.gr":[656],"flash.gr":[656],"geny.com":[658],"philibertnet.com":[658],"sbk.org":[660],"brengertransport.de":[661],"sp-consent.stuttgarter-zeitung.de":[662],"consent.11freunde.de":[663],"goodtape.io":[664],"centrum24.pl":[665],"mobile.de":[666],"royalmail.com":[667],"metzeler.com":[669],"miles-and-more.com":[670,671],"experian.co.uk":[672],"postoffice.co.uk":[672],"cmpv2.dba.dk":[673],"dropreference.com":[674],"chaingpt.org":[675],"bandenexpert.be":[676],"metro-cc.hr":[677],"metro-kz.com":[678],"metro.md":[678],"norwegian.com":[679],"tavexbullion.co.uk":[680],"nickosfishbar.co.uk":[681,682],"pizzadelight-menu.co.uk":[681,682],"intiqore.de":[683],"swiatleku.pl":[684],"eltechno.dk":[685],"okazik.pl":[685],"imt-mines-ales.fr":[686,828,829],"powiat-gniezno.pl":[687],"altenberg.de":[688],"tsb.co.uk":[689,690],"ulm.de":[691],"bazaarofmagic.eu":[692],"borgch.nl":[693],"technotrafficcontrol.nl":[693],"kiertokanki.com":[695],"tallink.com":[696],"arbitrobancariofinanziario.it":[697],"smit-sport.de":[698],"testbericht.de":[699],"mosaicidonamurano.com":[699],"elavon.co.uk":[700],"terfrance.fr":[701],"teritalia.com":[701],"teruk.co.uk":[701],"nextdaycatering.co.uk":[702],"safran-group.com":[702],"bestbuycyprus.com":[703],"strato-hosting.co.uk":[704],"spp.nextpit.com":[705],"spp.nextpit.fr":[706],"stoertebeker-brauquartier.com":[707],"aparts.pl":[708],"dolnimorava.cz":[709],"dorfen.de":[710],"nutsinbulk.co.uk":[711],"racshop.co.uk":[712,713],"dogfydiet.com":[714],"cremadescalvosotelo.com":[715],"la-vie-naturelle.com":[716,717],"lofer.com":[718],"oper.koeln":[719,720],"gant.sk":[721],"ejobs.ro":[722,723],"haberturk.com":[724],"stores.sk":[725],"nerdstar.de":[725],"profesia.sk":[725],"cv.ee":[725],"bemmaisseguro.com":[726,727,728],"salvagny.org":[729],"spaseekers.com":[730,731],"sks-germany.com":[733],"autoteiledirekt.de":[734,1053],"onlinecarparts.co.uk":[734,1053],"malattieautoimmunidelfegato.it":[735],"dehogerielen.be":[736],"gera.de":[737],"mfrvilliemorgon.asso.fr":[738],"zsamskrovi.cz":[739],"theprotocol.it":[740,741],"lightandland.co.uk":[742],"futoncompany.co.uk":[743],"mbhbank.hu":[744],"forums.lenovo.com":[745],"pcspecialist.de":[746,747],"museumsbahn-bremerhaven-bederkesa.de":[748,749],"deribit.com":[750,751],"hennamorena.com":[752],"holidayhypermarket.co.uk":[753],"atu-flottenloesungen.de":[754],"particuliers.sg.fr":[754],"tf1info.fr":[754],"desktronic.de":[755],"brauzz.com":[755],"dryrobe.com":[755,756],"hallmark.co.uk":[755,756],"pullup-dip.com":[755],"sanctum.shop":[755],"beam.co.uk":[757,758],"shopify.com":[759],"help.instagram.com":[760],"wildernesshotels.fi":[761],"lekarnasvjosefa.cz":[763],"icscards.nl":[764],"rodekruis.be":[765],"techopital.com":[766],"tiendaplayaundi.com":[767],"ajtix.co.uk":[770],"raja.fr":[771],"avery-zweckform.com":[772],"akbw.de":[773],"parcours-formations.fr":[774],"czc.cz":[775],"ylasatakunta.fi":[776,777],"bluelightcard.co.uk":[778],"savoriurbane.com":[779,883],"church-footwear.com":[780],"debatpublic.fr":[781],"hummel.dk":[782],"tandem.co.uk":[783],"xohotels.com":[784],"museum.nl":[785],"premiumsim.de":[786],"birenbach.de":[787],"brabus.com":[788],"bokio.co.uk":[789],"portal.taxi.eu":[791],"varbergssparbank.se":[792],"sodrahestrasparbank.se":[792],"sparbankenvm.se":[792],"sparbankengoinge.se":[792],"sparbankeneken.se":[792],"leksandssparbank.se":[792],"bjursassparbank.se":[792],"unihomes.co.uk":[793],"ogresnovads.lv":[794],"pre-flight-shopping.com":[795],"zikodermo.pl":[796,797],"nederlandseloterij.nl":[798],"thbaker.co.uk":[799],"helloprint.co.uk":[800],"svtplay.se":[801,802],"slevomat.cz":[803],"sportpursuit.com":[804],"parfuemerie-becker.de":[806],"shopstyle.co.uk":[807],"cosechavida.com":[808],"aligepro.es":[808],"grundschule-remagen.de":[808],"textsteine.de":[808],"agiletalon.fr":[808],"cegef.com":[808],"cerai.org":[808],"drpuigdollers.com":[808],"gruporhzaragoza.com":[808],"hermanosalcaraz.com":[808],"oxfordeconomics.com":[809],"hs-esslingen.de":[810],"tum.de":[810],"europa.eu":[811],"bigmammagroup.com":[812],"studentagency.sk":[812],"studentagency.eu":[812],"chronext.ch":[813],"chronext.co.uk":[814],"galerieslafayette.com":[815],"onelottery.co.uk":[816,817],"yourschoollottery.co.uk":[816,817],"rainbowlottery.co.uk":[816,817],"ajbell.co.uk":[818],"gls-group.com":[819],"reifenleader.de":[820,860],"zeit-verlagsgruppe.de":[821],"mintysquare.com":[822],"partsinmotion.co.uk":[823],"brillenplatz.de":[824],"offistore.fi":[825],"hemden-meister.de":[826],"epiphone.com":[827],"adiva.hr":[830],"wijzeringeldzaken.nl":[831],"youmoney.pl":[832],"flysas.com":[834,835,836,837],"superauto.pl":[838,839,840,841],"forum.echirurgia.pl":[838,839,840,841],"wirtualnemedia.pl":[839,840,841],"www.drk-hannover.de":[842,843],"cosmohairshop.de":[844],"logistics.vr.fi":[845],"alxinger-bank.de":[846],"bankhaus-rsa.de":[846],"berliner-volksbank.de":[846],"bopfinger-bank.de":[846],"dettinger-bank.de":[846],"genoba-weil.de":[846],"ihre-vb.de":[846],"leipziger-volksbank.de":[846],"maerkische-bank.de":[846],"meine-rvb.de":[846],"meine-volksbank-online.de":[846],"meine-vvb.de":[846],"meinevrbank.de":[846],"oberlandbank.de":[846],"onstmettinger-bank.de":[846],"raiba-boellingertal.de":[846],"raiba-burgthann.de":[846],"raiba-muc-sued.de":[846],"raiba-rupertiwinkel.de":[846],"raiba-seenplatte.de":[846],"raiba-steingaden.de":[846],"raiba-tuengental.de":[846],"raiffeisen-volksbank-neustadt.de":[846],"raiffeisenbank-gmund.de":[846],"raiffeisenbank-im-breisgau.de":[846],"rb-anger.de":[846],"rb-eching.de":[846],"rb-geiselhoering.de":[846],"rb-idt.de":[846],"rb-kirtorf.de":[846],"rb-om.de":[846],"rb-schwaben.de":[846],"rb-singoldtal.de":[846],"rb-thurnauerland.de":[846],"rbelbmarsch.de":[846],"rbfalkenstein-woerth.de":[846],"rbuv.de":[846],"rvbvarelnordenham.de":[846],"sdk-bockum-hoevel.de":[846],"sdkinlamstedt.de":[846],"skb-gemuenden.de":[846],"spreewaldbank.de":[846],"vb-bia.de":[846],"vb-eow.de":[846],"vb-hohenlohe.de":[846],"vb-limbach.de":[846],"vb-rb.de":[846],"vb-westenholz.de":[846],"vbheiden.de":[846],"vbsila.de":[846],"vbspn.de":[846],"vereinigtevolksbankeg.de":[846],"voba-alb.de":[846],"voba-bl.de":[846],"voba-eg.de":[846],"voba-heuchelheim.de":[846],"voba-hoba.de":[846],"voba-rnh.de":[846],"volksbank-brenztal.de":[846],"volksbank-dr.de":[846],"volksbank-franken.de":[846],"volksbank-goeppingen.de":[846],"volksbank-nordkirchen.de":[846],"volksbank-ostlippe.de":[846],"volksbank-pfullendorf.de":[846],"volksbank-rhein-ruhr.de":[846],"volksbank-sandhofen.de":[846],"volksbank-staufen.de":[846],"volksbank-stuttgart.de":[846],"volksbank-ulm-biberach.de":[846],"volksbank-zwickau.de":[846],"volksbankviersen.de":[846],"vr-bank-passau.de":[846],"vr-genobank.de":[846],"vr-glauchau.de":[846],"vr-sf.de":[846],"vrbank-bamberg-forchheim.de":[846],"vrbank-hsh.de":[846],"vrbank-in-holstein.de":[846],"vrbank-suedpfalz.de":[846],"vrbank-weimar.de":[846],"vrbank.de":[846],"vrben.de":[846],"westerwaldbank.de":[846],"sparda-h.de":[846],"cvw-privatbank-ag.de":[846],"ligabank.de":[846],"sparda-n.de":[847],"sparda.at":[848],"metro.co.uk":[849],"helsenorge.no":[850],"infshop.fi":[851],"cs.money":[852],"efset.org":[853],"wink.ai":[854],"firstchoice.co.uk":[855],"likumi.lv":[856],"eplus.jp":[857],"discovery.nus.edu.sg":[858],"xnxx.com":[859,975],"centralepneus.lu":[860],"tyreleader.co.uk":[860],"omni.se":[861],"tv.nu":[861],"trxmusic.com":[862],"donaukurier.de":[863],"openfinanza.it":[864,865,870],"truyenbanquyen.com":[864,888,889,923,924,925],"thezealots.org":[864],"sachonthi.com":[864],"goodbakery.ru":[864,893],"asianexpress.co.uk":[864],"zoommastory.com":[864],"descopera.ro":[864],"kolnovel.com":[864,923,924,925,926,927],"runningnews.gr":[864,895,900],"ilclubdellericette.it":[864],"globaledu.jp":[864,892],"zgywyd.cn":[864],"3xyaoi.com":[864,875],"licensekeys.org":[866,876],"mediahiburan.my":[866,876],"ziarulargesul.ro":[866,876],"poolpiscina.com":[866,876],"ieltsliz.com":[866,876],"wikiofcelebs.com":[866,876],"arcanescans.com":[866,876],"filmzone.com":[866,876],"malybelgrad.pl":[867],"demolandia.net":[867],"bricksrus.com":[867],"ytv.co.jp":[867],"willow.arlen.icu":[868,1059],"ndtvprofit.com":[869],"arti-definisi-pengertian.info":[871,886,939],"husseinezzat.com":[872,879],"ligowiec.net":[873],"nzbstars.com":[873],"wattpad.com":[873,1009],"47news.jp":[874],"sizyreelingly.com":[875,880],"realfinanceblogcenter.com":[875,880],"voeunblock3.com":[875,880],"vedantu.com":[875],"selfstudys.com":[875,919],"zsti.zsti.civ.pl":[875],"www.ntv.co.jp":[875],"hotleak.vip":[875,933],"hotleaks.tv":[875,933],"topfaps.com":[875,933],"alensat.com":[875],"revenue.land":[876,904],"hollywoodmask.com":[877,878],"mbalib.com":[877],"strcloud.in":[879],"nationalgeographic.com":[879],"hentaihaven.xxx":[879],"box-manga.com":[879],"labs.j-novel.club":[879],"mfw09.org":[879,955],"freecam.ro":[879],"lublin.eu":[879],"hitcena.pl":[879],"tv-asahi.co.jp":[879,894],"suzylu.co.uk":[879],"garyfeinbergphotography.com":[879],"peugeot.pl":[879,1005],"hongxiu.com":[879,1012],"uihtm.com":[879],"virpe.cc":[879,885,1002],"btvnovinite.bg":[879],"j91.asia":[879],"darktranslation.com":[881],"veneto.info":[882],"agrointel.ro":[882],"ciberduvidas.iscte-iul.pt":[882],"nowcoder.com":[882],"glam.com":[882],"housedigest.com":[882],"outdoorguide.com":[882],"slashfilm.com":[882],"tecnotutoshd.net":[883,900],"glistranieri.it":[883,901],"xiaomi4mi.com":[883],"habuteru.com":[883],"appofmirror.com":[884],"seoul.cs.land.to":[885],"northumberland-walks.co.uk":[887],"shushan.zhangyue.net":[887],"timponline.ro":[889,898,899],"verdadeiroolhar.pt":[890],"japan-fans.com":[891],"wpplugins.tips":[893],"cdn.gamemonetize.com":[894],"umk.co.jp":[894],"oggiscuola.com":[896],"boards.net":[897],"freeforums.net":[897],"kurazone.net":[898,947],"nhentaihaven.org":[902],"alphapolis.co.jp":[903,939,954,995],"jeniusplay.com":[905,931],"katerionews.com":[905],"news.ntv.co.jp":[906],"goodhub.xyz":[907],"animecruzers.com":[908],"top1iq.com":[909],"itscybertech.com":[910],"zefoy.com":[911],"hqq.to":[911,912,939,1014],"pepperlive.info":[912],"phimlongtieng.net":[913,914,915,916,917],"camcaps.to":[918],"heavyfetish.com":[920],"gmx.co.uk":[921],"monitoruldevrancea.ro":[922,942],"lyrical-nonsense.com":[928],"translate.goog":[929],"isekaipalace.com":[930],"vtbe.to":[932],"embed.su":[933,934],"embedv.net":[934,935],"www-liverpoolecho-co-uk.translate.goog":[936],"www-themirror-com.translate.goog":[936],"www-football-london.translate.goog":[936],"www-devonlive-com.translate.goog":[936],"www-cornwalllive-com.translate.goog":[936],"www-glasgowlive-co-uk.translate.goog":[936],"www-kentlive-news.translate.goog":[936],"www-essexlive-news.translate.goog":[936],"www-lincolnshirelive-co-uk.translate.goog":[936],"www-leeds--live-co-uk.translate.goog":[936],"www-insider-co-uk.translate.goog":[936],"economictimes-indiatimes-com.translate.goog":[937],"pupupul.site":[938],"megaplay.buzz":[938],"chronologia.pl":[939,954],"tv-tokyo.co.jp":[939],"baumbet.ro":[940],"socialcounts.org":[941],"e-panigiria.gr":[943],"streambuddy.net":[943],"firestream.site":[944,945,946,1061],"oricon.co.jp":[948,949],"homegymreview.co.uk":[950],"milesofmusik.com":[951],"javx357.com":[952],"dlstreams.st":[953],"ritsatv.ru":[955],"telluri.ru":[955],"tv-1-kinoserial.net":[955],"hanerix.com":[955],"pokeos.com":[956,957],"royaleapi.com":[958],"fantasyfootballscout.co.uk":[958],"naturallycurly.com":[958],"emojipedia.org":[959],"elheraldo.hn":[960],"warringtonguardian.co.uk":[961],"springfieldspringfield.co.uk":[962],"badgerandblade.com":[963],"ancient.eu":[964],"greenocktelegraph.co.uk":[965],"books-world.net":[966],"htmlreference.io":[967],"northwestfirearms.com":[968],"humo.be":[969],"coffeeforums.co.uk":[970],"motogon.ru":[972],"wheel-size.com":[973],"aoezone.net":[974],"wired.co.uk":[977],"gq-magazine.co.uk":[977],"glamourmagazine.co.uk":[977],"targetstudy.com":[978],"anisearch.de":[979],"digitalcameraworld.com":[980,1058],"keighleynews.co.uk":[980],"xe.gr":[981],"fotor.com":[982],"balticlivecam.com":[983],"molineuxmix.co.uk":[984],"skidrowreloaded.com":[985],"uta-net.com":[986],"theregister.co.uk":[987],"kuchniaplus.pl":[988],"tvnturbo.pl":[988],"x-link.pl":[988],"mt07-forum.de":[989],"telefon-treff.de":[989],"ukworkshop.co.uk":[990],"airfrance.co.jp":[991],"phrasemix.com":[992],"iwanichi.co.jp":[993],"ziperto.com":[994],"photobank.mainichi.co.jp":[996],"tbs.co.jp":[997],"polyflore.net":[998],"spectank.jp":[999],"bluemoon-mcfc.co.uk":[1000],"fosspost.org":[1001],"techjunkie.com":[1003],"10tv.com":[1003],"solotrend.net":[1004],"korona.co.jp":[1006],"drawasaurus.org":[1007],"prepostseo.com":[1008],"moegirl.org.cn":[1011],"doc.mbalib.com":[1013],"c315.cn":[1015],"zwei-euro.com":[1016],"ssuathletics.com":[1017],"novelza.com":[1018,1019],"techus.website":[1020],"morosedog.gitlab.io":[1021],"esologs.com":[1022],"argusleader.com":[1023],"dnj.com":[1023],"elpasotimes.com":[1023],"gainesville.com":[1023],"galesburg.com":[1023],"gosanangelo.com":[1023],"heraldnews.com":[1023],"indeonline.com":[1023],"jacksonville.com":[1023],"journalstandard.com":[1023],"jsonline.com":[1023],"ldnews.com":[1023],"naplesnews.com":[1023],"norwichbulletin.com":[1023],"oakridger.com":[1023],"oklahoman.com":[1023],"starnewsonline.com":[1023],"tallahassee.com":[1023],"tauntongazette.com":[1023],"the-dispatch.com":[1023],"the-leader.com":[1023],"thespectrum.com":[1023],"timesonline.com":[1023],"uticaod.com":[1023],"wisconsinrapidstribune.com":[1023],"poipiku.com":[1024],"steamcollector.com":[1025],"colors.sonicthehedgehog.com":[1026,1028,1029],"neilpatel.com":[1027],"enduro-mtb.com":[1030],"comingsoon.net":[1031],"daysoftheyear.com":[1031],"appimagehub.com":[1032,1033],"xhadult4.com":[1034],"xhbig.com":[1034],"xhmoon5.com":[1034],"animenewsnetwork.com":[1035],"bluesnews.com":[1036],"dualshockers.com":[1037,1038],"decider.com":[1039],"starzunion.com":[1040],"arras.netlify.app":[1041],"puzzle-tents.com":[1042],"puzzle-masyu.com":[1042],"puzzle-skyscrapers.com":[1042],"puzzle-jigsaw-sudoku.com":[1042],"puzzle-binairo.com":[1042],"timeanddate.com":[1043],"twitter.com":[1044],"platform.twitter.com":[1045],"leetcode.cn":[1046],"camspider.com":[1047],"cu.tbs.co.jp":[1048],"perplexity.ai":[1049],"tweaktown.com":[1050],"shz.al":[1051],"wiibackupmanager.co.uk":[1052],"pogdesign.co.uk":[1054],"teamblind.com":[1055],"blikk.hu":[1056],"thestudentroom.co.uk":[1057],"advnture.com":[1058],"avnetwork.com":[1058],"countrylife.co.uk":[1058],"homebuilding.co.uk":[1058],"idealhome.co.uk":[1058],"livingetc.com":[1058],"marieclaire.co.uk":[1058],"myvouchercodes.co.uk":[1058],"windowscentral.com":[1058],"t3.chat":[1060],"stadt-bremerhaven.de":[1062]},"not":{"logistics.vr.fi":[496],"platform.twitter.com":[1044]}});
