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
})({"fixes":[["click",["button._a9_1"],"","1000"],["click",["[title=\"Manage Cookies\"]"]],["click",["[title=\"Reject All\"]"],"","1000"],["click",["button.sp_choice_type_11"]],["click",["button[aria-label=\"Accept All\"]"],"","1000"],["set","flagTcfLoaded","true"],["local","CMPList","$currentDate$"],["click",[".sp_choice_type_12[title=\"Options\"]"]],["click",["[title=\"REJECT ALL\"]"],"","500"],["click",["button[title=\"READ FOR FREE\"]"],"","1000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0008%3A0","1year"],["cookie","cb","{\"version\":\"1\",\"date\":\"2029_07_03\",\"third_party_consent\":\"withdrawn\",\"categories\":{},\"integration_controls\":{}}","","","reload","1"],["cookie","datr","mWTaZBxAoW8lFl0v3EpECGYi","1year","","reload","1"],["cookie","CookieControl","{\"interactedWith\":true,\"acceptedCategories\":[\"essentials\"]}"],["cookie","allow-marketing","false","",""],["cookie","allow-analytics","false","",""],["local","elementor","{\"__expiration\":{},\"pageViews\":1,\"popup_1276_times\":1}"],["click",["button[title^=\"Consent\"]"]],["click",["button[title^=\"Einwilligen\"]"]],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","CookieConsent","{stamp:%27IGA8uzBNs1DBQ0+vp/j0/Pjdqka8o6XzxQ05fqYJv31Y3xQgSRvliw==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1%2Cutc:1%2Cregion:%27null%27}","1year"],["cookie","CookieConsents","{\"StrictlyNecessary\":true,\"Analytical\":false,\"Performance\":false,\"AdvertisingAndTargeting\":false,\"timestamp\":\"\"}"],["cookie","cookie-consent-news-4","{\"categories\":{\"required\":true,\"improved_experience\":false,\"partners\":false},\"version\":4}"],["cookie","hbl_cookie_prefs_v1","[%22Essential%22]"],["cookie","mmc-cookie-consent","{\"Id\":\"c2457eddbecc20cbab3869374900e864\",\"CategoryID\":4}","1year"],["click",["button[onclick=\"IMOK()\"]"],"","500"],["cookie","FCCDCF","%5Bnull%2Cnull%2Cnull%2C%5B%22CP2G1QAP2G1QAEsACDENAdEgAAAAAAAAAAwIAAAGfgAgGfAA%22%2C%221~%22%2C%22EA7F77A0-0F26-47A6-A8A4-74D65175A664%22%5D%2Cnull%2Cnull%2C%5B%5D%5D"],["local","cookieConsent","{\"consented\":true,\"consentId\":\"1\",\"timestamp\":\"$now$\",\"levels\":{\"level1\":true,\"level2\":false,\"level3\":false,\"level4\":false}}"],["cookie","cookieConsent","functional=1&analytics=0&marketing=0","","","reload","1"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"]],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["local","UserCookieConsent","{\"__typename\":\"CookieConfigModel\",\"cookieSettings\":[],\"essential\":true,\"statistics\":false,\"marketing\":false}"],["cookie","gsbbanner","closed"],["cookie","cookie_preferences","{%22performance%22:false%2C%22marketing%22:false%2C%22necessary%22:true}"],["cookie","USE_COOKIE_CONSENT_STATE","{%22necessary%22:true}"],["cookie","sncc","P%3D8%3AV%3D77.0.0%26C%3DC01%26D%3Dtrue","","","domain","nature.com"],["cookie","sncc","P%3D65%3AV%3D14.0.0%26C%3DC01%26D%3Dtrue","","","domain","palgrave.com"],["cookie","ww-cookie-settings","{\"functional\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["cookie","bolConsentChoices","source#OFC|version#6|int-tran#false|ext-tran#false|int-beh#false|ext-beh#false","","","domain","www.bol.com","reload","1"],["cookie","cookiesjsr","%7B%22functional%22%3Atrue%2C%22analytics%22%3Afalse%2C%22facebook_pixel%22%3Afalse%2C%22iframe%22%3Atrue%2C%22video%22%3Atrue%2C%22facebook_messenger%22%3Afalse%7D"],["cookie","cookieconsent_status","dismiss","",""],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A0%2CC0005%3A0","","","domain","olympics.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","cookiesSettingsData","{\"1\":2,\"2\":0,\"3\":0,\"4\":0}"],["cookie","CONSENTMGR","consent:true%7Cts:$now$%7Cc1:0%7Cc3:0%7Cc5:1%7Cc6:0%7Cc7:0%7Cc8:0%7Cc9:1","","","domain","ups.com"],["cookie","HASSEENRECNOTICE","TRUE","","","domain","ups.com"],["cookie","SK_CONSENT","{%22hasAccepted%22:true%2C%22functional%22:false%2C%22necessary%22:true%2C%22statistics%22:false}","","","domain","skandia.se"],["cookie","ConsentChecked","{\"userHasSetCookies\":true,\"functionalityCookies\":false,\"statisticCookies\":false,\"marketingCookies\":false}"],["cookie","gcbca","","1day"],["cookie","gcbpl","p1|st1|pt1","1year"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0","","","domain","github.com"],["click",["#qc-cmp2-container button#disagree-btn"]],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.com"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6ZmFsc2UsImltcGxpY3QiOmZhbHNlLCJyZWdpb24iOiIiLCJ0b2tlbiI6IlI1T3BFRU1NQTFmWGJQcHZVZ2Rnbm5PNGROMjJMejBQUzN2ajA0T0dHZFpTckd2RW9GVlpRVkpUSklUNElRbVYiLCJ0aW1lc3RhbXAiOiIyMDI1LTA3LTA5VDExOjMzOjEyLjAwNVoiLCJhbGxBbGxvd2VkIjpmYWxzZSwiY2F0ZWdvcmllcyI6W10sInZlbmRvcnMiOltdLCJzZXJ2aWNlcyI6W10sImltcGxpY2l0IjpmYWxzZX0=","1year"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["cookie","cookie_consent","1|0|0","1year"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","_evidon_suppress_notification_cookie","{\"date\":\"$currentISODate$\",\"suppressed\":true}","","","domain",".lenovo.com"],["cookie","cookie-consent","{\"marketing\":false,\"necessary\":true,\"version\":2}","","","domain",".gx.me"],["click",["button[data-role=\"necessary\"]"]],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["cookie","cookiesOptin","false","","","domain",".ing.be"],["local","DTAG_GUEST_PRIVACY_FLAGS","{\"infoService\":null,\"infoToBroadcasters\":false,\"infoToThirdParty\":null,\"marketing\":false,\"personalAdvertising\":false,\"personalizedUi\":false,\"productImprovements\":false,\"thirdParty\":false}"],["click",[".reject-all > button"]],["click",["#onetrust-consent-sdk button.ot-pc-refuse-all-handler"]],["click",["when-visible:#reject-all-gdpr"]],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","cookie_consent","{\"method\":\"DENY\",\"groups\":[]}","","","reload","1","domain",".hailo-windsystems.com"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["div[data-project=\"mol-fe-cmp\"] button[class*=\"consent\"]:not([class*=\"reject\"])"]],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","opt_out","analyse,werbe"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0009%3A0%2CC0002%3A0%2CC0003%3A1%2CC0004%3A1","1year"],["cookie","consents",":4:6:7:8:9:10:11:12:13:19:"],["set","dataLayer","{\"value\":[{\"signals\":[\"remixd\"]},{\"event\":\"remixd_gtm_fire\"}]}"],["cookie","xf_consent","%5B%22_third_party%22%5D","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","external-data-googlemaps-is-enabled","true","",""],["cookie","external-data-spotify-is-enabled","true","",""],["cookie","d_prefs","MjoxLGNvbnNlbnRfdmVyc2lvbjoyLHRleHRfdmVyc2lvbjoxMDAw","2629743","","domain","x.com"],["cookie","cookie_consent","%7B%22allowEssentials%22%3Atrue%2C%22allowFunctional%22%3Atrue%2C%22allowAnalytics%22%3Afalse%2C%22allowMarketing%22%3Afalse%7D"],["click",[".privacy-cp-wall #privacy-cp-wall-accept"]],["cookie","cm_default_preferences","{%22consent%22:[%22necessary%22%2C%22functional%22]%2C%22region%22:%22DEFAULT%22}"],["cookie","cm_eu_preferences","{%22consent%22:[%22necessary%22%2C%22functional%22]%2C%22region%22:%22EU%22}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["local","acceptedCookiesAt","$now$"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["cookie","OptanonConsent","groups=C0003%3A0%2CC0002%3A0%2CC0004%3A1%2CC0001%3A1%2CC0009%3A0","1year"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","cookie_preference","functional"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["local","solvia-consents","{\"tec\":true,\"pers\":false,\"ana\":false,\"publi\":false}"],["cookie","didomi_token","eyJ1c2VyX2lkIjoiMThkMmRlNWUtZWViOC02YmY3LWJiMGItYTA4MzI0OWNiNGFhIiwiY3JlYXRlZCI6IjIwMjQtMDEtMjFUMjE6MjE6MDAuMTg0WiIsInVwZGF0ZWQiOiIyMDI0LTAxLTIxVDIxOjIxOjA0Ljg4OFoiLCJ2ZW5kb3JzIjp7ImVuYWJsZWQiOlsiZ29vZ2xlIiwiYzpmYWNlYm9vay1ZeUpSQXllZCIsImM6eW91dHViZSIsImM6YWRvYmVhdWRpLUFXZTdyd3FkIiwiYzphbnVuY2lhbnRlX2xhX2xpZ2EiLCJjOmJlc29jeS1tRlVFYVpCTSJdfSwicHVycG9zZXMiOnsiZW5hYmxlZCI6WyJkYXRhX3NoYXJpbmciLCJkYXRhX3NoYXJpbmdfd2ViIiwiZGV2aWNlX2NoYXJhY3RlcmlzdGljcyIsImdlb2xvY2F0aW9uX2RhdGEiXX0sInZlcnNpb24iOjIsImFjIjoiREU2QU9BRVlBTmdBbFFEekFJY0FpU0RFNEFBQS5BQUFBIn0="],["cookie","euconsent-v2","CP4u7EAP4u7EAAHABBENAjEsAP_gAAAAAAAAg1NX_H__bX9r8Xr36ft0eY1f99j77uQxBhfJk-4FzLvW_JwX32EzNA26tqYKmRIEu3ZBIQFlHJHURVigaogVrzHsYkGchTNKJ6BkiFMRc2dYCF5vmYtj-QKY5_p_d3f52T-9_dv83dzzz81nv3f5f-clcLCdQ58tDfn_bRKb-5IO9_78v4v09t_rk2_eTVn_tevr7B-uft-7_XV-9_ffeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAxKADAAEQaikAGAAIg1DoAMAARBqIQAYAAiDUEgAwABEGotABgACINQAAA.f_wAAAAAAAAA"],["cookie","correosCookies","{\"tecnicas\":\"true\",\"analiticas\":\"false\",\"publicidad\":\"false\"}"],["local","CookiesConsent","{\"necessary\":true,\"functional\":true}"],["click",[".cky-btn-accept"]],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","plenty-shop-cookie","{\"necessary\":{\"amazonPay\":true,\"consent\":true,\"consentActiveStatus\":true,\"externalId\":true,\"session\":true,\"csrf\":true,\"paypal-cookies\":true},\"tracking\":{\"googleanalytics\":false,\"bingads\":false},\"marketing\":{\"googleads\":false,\"facebookpixel\":false,\"pinterest\":false},\"media\":{\"reCaptcha\":true},\"convenience\":{\"languageDetection\":false}}"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"Alle akzeptieren\"]"]],["cookie","aceptarCookiesSeen","{\"necesarias\":true,\"estadisticas\":false}","","","reload","1"],["cookie","cc_cookie","{\"level\":[\"necessary\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",[".button--necessary-approve"],"","4000"],["cookie","cookiesRules","{\"analytics\":false,\"personalized\":false,\"ads\":false}"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A1%2CC0003%3A1%2CC0004%3A1%2CC0005%3A1"],["cookie","CONSENTMGR","c1:0|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c14:0|c15:0|ts:1717325114359|consent:false"],["cookie","mml-cookie-agreed-version","1.0.0"],["cookie","mml-cookie-agreed","2","",""],["cookie","consentUUID","ce12400a-9c73-4bf8-8098-9e756366f942_34_38"],["cookie","consentUUID","4de1a7f3-4c2d-4f4e-9d18-b809b5d73ddb_33_34_38"],["cookie","consentUUID","b90d74c1-472a-4b7b-b6db-6fbac1efa5af_34_38"],["cookie","consentUUID","de4972d9-e581-40c3-921b-296d6456fad0_34"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Reject all\"]"],"","1000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"secondary\"]"]],["click",["[class^=\"qc-cmp2-buttons\"] > [data-tmdatatrack=\"privacy-other-save\"]"],"","1000"],["click",["button[mode=\"primary\"][data-tmdatatrack=\"privacy-cookie\"]"],"","1000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","1000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1","","","domain","www.redbull.com"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","www.redbull.com"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["click",["button[title=\"Zustimmen und weiter\"]"],"","1000"],["cookie","glf.functionality_consent","{\"functionality\":false,\"advertising\":false}","","","reload","1"],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["cookie","OptanonAlertBoxClosed","$currentISODate$"],["cookie","pr-cookie-consent","[]"],["cookie","cc","2:f","","","reload","1"],["click",["button[title*=\"AGREE\"]"],"","1000"],["click",["button[title=\"Godkänn alla cookies\"]"],"","1000"],["click",["button[title=\"AKZEPTIEREN UND WEITER\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["a[href][onclick=\"ov.cmp.acceptAllConsents()\"]"],"","1000"],["click",["button[data-id=\"save-all-pur\"]"],"","1000"],["click",["when-visible:button#save-all-pur"]],["click",["a[aria-label=\"Abonnieren Sie ein Postfach ohne Fremdwerbung\"]"],"","1000"],["cookie","ota_ga_consent","eyJkYXRlIjoiMjAyNC0wOS0yOFQxODoyNToxMy40MjlaIiwibmVzY2Vzc2FyeSI6dHJ1ZSwicGVyZm9ybWFuY2UiOmZhbHNlLCJtYXJrZXRpbmciOmZhbHNlfQ=="],["cookie","lush-commerce-cookies","%7B%22necessary%22%3Atrue%2C%22statistical%22%3Afalse%2C%22chat%22%3Atrue%2C%22reviews%22%3Atrue%7D","","","domain","lush.com"],["click",["button[mode=\"primary\"]"],"","1000"],["click",["#qc-cmp2-container button#accept-btn"]],["cookie","cc_cookie","{\"categories\":[\"consent-log\",\"cookie-consent\",\"mapSettings\"],\"revision\":0,\"data\":null,\"consentTimestamp\":\"$currentISODate$\",\"consentId\":\"ca1ba17b-868a-47b7-82e2-fd5499b57521\",\"lastConsentTimestamp\":\"$currentISODate$\"}","1year"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","acceptCookies","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[id=\"consent_prompt_submit\"]"],"","1000"],["click",["button[name=\"accept\"]"],"","1000"],["click",["button[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button[id=\"explicit-consent-prompt-reject\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["[data-testid=\"submit-login-button\"].decline-consent"],"","1000"],["click",["button[type=\"submit\"].btn-deny"],"","1000"],["setAttribute","img.js-lazy-img[src^=\"data:image/\"]","src","[data-src]"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["click",["div[class=\"t_cm_ec_reject_button\"]"],"","1000"],["click",["button[data-testid=\"required_cookies\"]"],"","1000"],["cookie","roamless_consent","%7B%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%2C%22necessary%22%3Afalse%2C%22preferences%22%3Afalse%7D"],["cookie","cookie_notice","eyJpdiI6InAvamFqQUdoTmhCajR0RWdyQmI2K2c9PSIsInZhbHVlIjoiZDFFdXdZNHkwOFltT0ZPYmVJWURpWXExMTJQQmRSQ1RndThac3lhMEwzRFhnTTIyVkVxcHVuQU83d1pWY2srd2dGTHI3MU9BYkg1Rmc4VzNBK0s0N3BuUDlkWXN3T21RNUJabVBsSEhESEtjYmQ3NmJZajZ6RlNMcXFqaFhsbHpVc281SFBUSzFWVEFSNUthMkhoRlhzVnljSmlvZkZsSklONlZSU3pIcFhYR3VORHlkN2wyZGZScHZzY0gxR2VwKytmNG8wU3FQR2JtSjY0NVpYS2JwNHhHVW5PZ1c1cHZaZDBVdWNnRVExSTlGTU1KYmk1Y1hRNWw2VHdKRWlaYXBUNVlXV3lMUklKWHZhSEVseUJpbHlENHpORjJBM05GN09WcXgzYzVRY29CL3ZOMXFFQ2d2c2RHRW1JcVlaUFVGM3k5dktTOVBYZUR4WmRTakZjVEdnPT0iLCJtYWMiOiJjYTFkZDJlMzhhNDVkMzI2MzE1NGQ5ODVkM2Y2MzM2MGE2ZmY3ZWU3MWFhZGFkODEwNjU3OTZiZmI2MzZhNTlkIiwidGFnIjoiIn0%3D","","","reload","1"],["cookie","cc-categories","[\"ESSENTIAL\"]"],["cookieAndReload","cc-set","1","",""],["click",["button[title=\"Agree\"]"],"","1500"],["click",["a.cookie-permission--accept-button"],"","1600"],["click",["a.mmcm-btn-decline"],"","1000"],["click",["button.hi-cookie-btn-accept-necessary"],"","1000"],["click",["button[aria-label=\"Close\"]"],"","1000"],["local","wbdLTP","6934f2b8"],["click",["a.cc-btn.cc-allow"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["cookie","usercentrics_consent","{\"ad_storage\":0,\"analytics_storage\":0,\"functional\":0}"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["a#cookie-accept"],"","1000"],["cookie","cookie-optIn","{\"required\":true,\"statistics\":false,\"thirdParty\":true}"],["cookie","BRENGER_CM","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\"}"],["click",["button[title=\"Ich bin einverstanden\"]"],"","","1000"],["click",["button[title=\"Consent and continue\"]"],"","1000"],["local","cookieConsent","{\"consentedAt\":\"$currentISODate$\"}"],["click",["button.button-reject"],"","1000"],["click",["button.mde-consent-accept-btn"],"","2600"],["click",["button#consent_prompt_decline"],"","1000"],["cookieAndReload","cookie_consent","1","",""],["cookie","cookie_policy","1718029577"],["cookie","cpc_en_gb","eyJhIjowLCJtIjowLCJ2IjoxLjl9"],["cookie","consent_date","$now$"],["cookie","consent_choice","functional","",""],["click",["button#ensRejectAll"],"","1500"],["click",["button[title=\"Kun nødvendige\"]"],"","2500"],["cookie","DR-cookie-consent","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["click",["button#btn-reject-all"],"","1000"],["click",["button[data-consent-trigger=\"1\"]"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","_nasStorageConsent","all=False&analysis=False&marketing=False&v=1"],["cookie","tavex_cookie_consent","{\"necessary\":true,\"preference\":false,\"marketing\":false,\"statistic\":false}"],["local","flipdish-cookies-expiry","$now$"],["local","flipdish-cookies-preferences","necessary"],["local","analytics_consent","{\"value\":\"denied\",\"version\":\"v1\",\"ts\":1}"],["cookie","__CA__","ODY4ODQxMA=="],["click",["button[data-dismiss=\"modal\"]"],"","1000"],["cookie","cookie-agreed","2","",""],["cookie","cookie-agreed-version","1.0.0"],["cookie","cookie_consents","{\"essential\":true,\"functional\":false,\"analytical\":false,\"promotional\":false}","","","reload","1"],["click",["button.oax-cookie-consent-select-necessary"],"","1000"],["cookie","CONSENTMGR","c2:0%7Cc3:0%7Cts:1737578911415%7Cconsent:false"],["click",["button.js-cookie-accept-all"],"","1000"],["cookie","consent","{\"consentId\":\"1\",\"categories\":{\"TechnicalRequired\":true,\"AnalyticsAndPerformance\":false,\"Marketing\":false}}"],["cookie","consentmode2","{\"ads\":false,\"analytics\":false,\"functional\":true,\"personal\":true,\"security\":true}","","","reload","1"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A0","1year"],["click",["button#zenEPrivacy_acceptAllBtn"],"","1000"],["cookie","tlnk_cwc","necessary_cookies=true"],["click",["button#cb-RejectAll"],"","1000"],["click",["button#DenyAll"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","gdpr_preferences","{\"consent\":false,\"pref\":{\"analytics\":0,\"targeting\":0,\"thirdparty\":0},\"ts\":1}"],["cookie","CookieConsent","mandatory"],["click",["button.cky-btn-reject"],"","1000"],["click",["button#reject-all-gdpr"],"","1000"],["click",["button#consentDisagreeButton"],"","1000"],["click",["button[title=\"Agree\"]"],"","1000"],["click",["button[title=\"Accepter et continuer\"]"],"","1500"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["click",[".show.modal .modal-dialog .modal-content .modal-footer a.s-cookie-transparency__link-reject-all"],"","1000"],["cookie","gCookieConsent","{\"stats\":false,\"prefs\":false,\"ads\":false,\"updatedAt\":1,\"respondedAt\":1}"],["click",["button.cookieselection-confirm-necessary"],"","2500"],["click",["button[value=\"essential\"]"],"","1000"],["click",["button.manage-cookies"],"","500"],["click",["button.save.primary-button"],"","750"],["cookie","consent","{\"functionality\":true,\"security\":true,\"ad\":false,\"personalization\":false,\"analytics\":false}","","","reload","1"],["cookie","cookies_consent","!gtag=false"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button.consent-info-cta.more"],"","500"],["click",["button.consent-console-save.ko"],"","750"],["cookie","CookieConsent","!teadspixel=false!gtag=false!matomocloud=false!tiktok=false!googletagmanager=false!pinterest=false"],["click",["label[title=\"Externe Medien\"]"],"","1000"],["click",["button.save-cookie-settings"],"","1200"],["cookie","cookie_consent","{\"technical\":true,\"marketing\":false,\"statistical\":false,\"cjValue\":null}","","","reload","1"],["click",["button.shared-elements-cookies-popup__modify-button"],"","1100"],["click",["button.shared-cookies-modal__current-button"],"","1300"],["local","cookie-policy","approve"],["click",["button#c-s-bn"],"","1000"],["cookie","consent_cookiespolicy","V2"],["cookie","consent_privacypolicy","V2"],["cookie","consent_termsofuse","V3"],["click",["a.cc-btn-decline"],"","1000"],["local","spaseekers:cookie-decision","accepted"],["local","spaseekers:cookie-preferences","{\"necessary\":\"granted\",\"functional\":\"denied\",\"analytics\":\"denied\",\"marketing\":\"denied\"}"],["click",["button.btn-reject-additional-cookies"],"","1000"],["cookie","evendo_privacysettings","{\"confirmed\":1,\"level\":2,\"state\":{\"t\":{\"accept\":1},\"p\":{\"accept\":0},\"s\":{\"accept\":0},\"k\":{\"accept\":0}}}"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["click",["button[aria-label=\"Accept selected cookies\"]"],"","1000"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["button[data-test=\"button-customize\"]"],"","500"],["click",["button[data-test=\"button-save\"]"],"","750"],["click",["button.cc-decline"],"","1000"],["cookie","consent_cookie","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}","","","reload","1"],["cookie","cookieBasic","$now$"],["cookie","_evidon_suppress_notification_cookie","{\"date\":\"$currentISODate$\"}"],["cookie","consent","S.false-T.false"],["cookieAndReload","pcseucookie","true","",""],["cookie","cookieconsent","technical"],["cookie","cookieconsentTimestamp","$now$"],["local","cookieConsent","{\"timestamp\":$now$,\"value\":false}"],["local","cookieConsentScopes","{\"timestamp\":$now$,\"value\":{\"allowMarketing\":false,\"allowStatistics\":false}}"],["click",["button[name=\"saveCookiesPlusPreferences\"]"],"","1000"],["click",["button#cmCloseBanner"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["click",["div.privacy-more-information"],"","600"],["click",["div#preferences_prompt_submit"],"","750"],["click",["button[data-component-name=\"reject\"]"],"","1000"],["click",["div[aria-label=\"Only allow essential cookies\"]"],"","1000"],["local","cookiesManager","{\"acceptedCategories\":[\"necessary\"]}"],["cookie","cookieControlPrefs","[]"],["cookie","cookieControl","true","",""],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["cookie","COOKIE_OPT_IN","NO_OPT_IN"],["cookie","consents","{\"marketing\":false,\"marketing.marketing.marketing\":false,\"necessary\":true,\"necessary.necessary.necessary\":true,\"preferences\":false,\"preferences.preferences.preferences\":false,\"statistics\":false,\"statistics.statistics.statistics\":false}"],["click",["button#consentRefuseAllCookies"],"","1000"],["click",["button.cookies-ko"],"","1000"],["cookie","hide_cn","core"],["local","PrivacyPolicy[][core]","forever"],["local","PrivacyPolicy[][videos]","forever"],["click",["button.reject"],"","1000"],["click",["button.ot-btn-deny"],"","1000"],["click",["button.cn-decline"],"","1000"],["cookie","fc_cookieconsent_status","general"],["cookie","orejime","{\"site\":true,\"analytics\":false}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["click",["button#modalSettingBtn"],"","1500"],["click",["button#allRejectBtn"],"","1750"],["cookie","privacy","{\"cga\":0,\"cgc\":0,\"cfb\":0,\"cfb_share\":0,\"cvwo\":0}"],["click",["button#ez-accept-all"],"","1000"],["click",["a.cookie__close_text"],"","1000"],["cookie","orejime","{\"strictly_necessary\":1,\"tracking\":false}"],["click",["button#declineButton"],"","1000"],["click",["a[fs-cc=\"deny\"]"],"","1000"],["click",["button[title=\"Accept all\"]"],"","1000"],["cookie","museumnl-cookie-consent","{\"generalConsent\":true,\"version\":3}"],["click",["button#consent_wall_optout"],"","1000"],["cookie","complianceCookie","system"],["click",["button#saveCookies"],"","1800"],["cookie","BokioDNT","DoNotTrack"],["cookie","COOKIE_SUPPORT","true","",""],["cookie","dataMercedesBenz","Marketing"],["click",["button.cc-button.cc-secondary"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["button.cookiesBtn__link"],"","1000"],["click",["div.cookie-reject"],"","1000"],["cookie","COOKIES","1|"],["click",["div.show-more-options"],"","500"],["click",["div.save-options"],"","650"],["cookie","cookieConsent","basis"],["cookie","thbcookies","{\"1\":0}"],["cookie","CMP","{\"categoryPreferences\":{\"essential\":true,\"analytics\":false,\"functional\":false,\"advertising\":false}}","","","reload","1"],["cookie","cookie-consent-1","{\"required_storage\":true,\"functionality_storage\":true,\"statistics_storage\":false,\"ad_storage\":false}"],["cookie","cookie-consent-2","%7B%22version%22%3A2%2C%22categories%22%3A%7B%22required%22%3Atrue%2C%22improved_experience%22%3Afalse%2C%22partners%22%3Afalse%7D%7D","1year"],["click",["a[role=\"button\"].button--secondary"],"","1000"],["click",["button[data-selector-cookie-button=\"reject-all\"]"],"","500"],["click",["button.ens-reject"],"","1000"],["click",["button.essential"],"","1000"],["cookie","gdpr","{\"types\":[\"ESSENTIAL\"],\"platform\":\"web\"}"],["cookie","cookies_and_content_security_policy","[]"],["click",["button[title=\"Close cookie notice without specifying preferences\"]"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["click",[".wt-ecl-button[href=\"#refuse\"]"],"","1000"],["click",["button.cc-nb-reject"],"","1000"],["click",["button[aria-label=\"Nur notwendige\"]"],"","1000"],["click",["button[aria-label=\"Only necessary\"]"],"","1000"],["click",["a#optout_link"],"","1000"],["cookie","cc_cookie_accept","null"],["cookie","cc_cookie_decline","cc_cookie_decline"],["cookie","cookie-agreed","C0000"],["click",["button#s-rall-bn"],"","1000"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"denied\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","","","reload","1"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["button[class=\"amgdprcookie-button -allow\"]"],"","1000"],["cookie","cookie_consent","{\"essential\":true,\"uid\":\"1\"}","","","reload","1"],["click",["button#js_keksNurNotwendigeKnopf"],"","1000"],["click",["#cookietoggle","input[id=\"CookieFunctional\"]","[value=\"Hyväksy vain valitut\"]"]],["click",[".show.modal .modal-dialog .modal-content .modal-body button[onclick=\"wsConsentReject();\"]"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["cookie","cookie-agreed","2"],["cookie","cookie-agreed-categories","[\"required\",\"video\"]"],["cookie","adiva_cookies","{\"success\":true,\"data\":{\"cookies\":{\"neophodniKolacici\":\"true\",\"statistickiKolacici\":\"false\",\"marketinskiKolacici\":\"false\"}}"],["cookie","cookieconsent_wig_2","{\"v\":2,\"c\":[],\"lc\":\"1\"}"],["cookie","user_cookie_consent","{\"values\":[\"essential\"],\"created_at\":1746326596,\"ttl\":131536000,\"version_name\":\"pl_1.0\",\"consent_id\":\"1\"}"],["cookie","__hs_opt_out","yes","",""],["cookie","__hs_cookie_cat_pref","1:false,2:false,3:false"],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["click",["input[onclick=\"choseSelected()\"]"],"","1000"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookie","cc_cookie","{\"categories\":[\"necessary\",\"preference\"],\"level\":[\"necessary\",\"preference\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false,\"consent_date\":\"$currentISODate$\",\"consent_uuid\":\"00000000-0000-0000-0000-000000000000\",\"last_consent_update\":\"$currentISODate$\"}","","","domain",".www.drk-hannover.de"],["cookie","cc_external","allow","",""],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:true}","1year"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:true%2Cmarketing:true}","1year"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","sparda.privacySettings","[\"necessary\",\"\",\"\",\"\"]"],["cookie","cookie_info","all:0|req:1|track:1|marketing:0|social:0"],["click",["div[data-project=\"mol-fe-cmp\"] button[class*=\"level1PrimaryButton-\"]:not([class*=\"reject\"])"]],["cookie","HN-Cookie-Consent","base64:eyJWaWRlb0Nvb2tpZXMiOnRydWUsIkFuYWx5dGljc0Nvb2tpZXMiOmZhbHNlfQ==","","","domain",".helsenorge.no"],["click",[".prelim-manage-cookies-button.btn-default"]],["click",["button.UnstyledButton-module_root__FkkDX.Button-module_root__8RX49.csm_5f3e068b"],"","1200"],["local","cookie_consent","{\"essential\":true,\"analytics\":false}"],["local","winkCookieConsent","{\"accept\":false,\"rejectTime\":1}"],["cookie","CONSENTMGR","c1:1|c2:0|c3:0|c8:1|ts:$now$|consent:true"],["click",["#cookiescript_accept"]],["cookie","gdpr_settings","{\"allow\":\"I_ACCEPT\"}"],["click",["[data-qa=\"reject-non-essential-button\"]"]],["click",["button#disclaimer-reject_cookies-btn"]],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["#notice button[title=\"Godkänn alla\"]"]],["cookie","starter-cookie-data","hasAckowledged"],["click",["#cmpwrapper >>> .cmpboxbtnyes"]],["stopScript","document.oncontextmenu"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","/copy|cut|paste|selectstart/"],["stopTimeout","pop"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopScript","nocontextmenu"],["stopScript","document.onselectstart"],["removeAttribute","onselectstart"],["stopOnWrite","document.onselectstart"],["stopOnWrite","disable_hot_keys"],["stopOnWrite","disable_copy"],["stopScript","document.onmousedown"],["removeAttribute","oncontextmenu|onselectstart","body"],["stopScript","jQuery","contextmenu"],["removeAttribute","oncontextmenu","body"],["removeAttribute","onkeydown"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["stopScript","jQuery","overlay"],["stopListener","scroll"],["stopOnWrite","disableSelection"],["stopOnWrite","nocontext"],["stopScript","disableselect","reEnable"],["set","disableSelection","noopFunc"],["stopScript","eval","contextmenu"],["set","console.clear","undefined"],["set","document.onkeydown","trueFunc"],["stopListener","copy","preventDefault"],["stopScript","disableEnterKey"],["set","document.oncontextmenu","trueFunc"],["stopListener","/contextmenu|keydown/"],["set","Object.prototype.preroll","[]"],["stopScript","shortcut"],["stopScript","check","debugger"],["stopTimeout","debugger"],["set","console.clear","noopFunc"],["stopScript","oncontextmenu"],["stopScript","navigator","devtools"],["stopScript","setInterval","stateObject"],["stopScript","setTimeout","debugger"],["stopOnRead","devtoolsDetector"],["stopScript","RegExp","debugger"],["removeAttribute","onselectstart","body"],["set","flashvars.autoplay",""],["stopListener","mouseout","openLayer"],["removeText","script","stopPrntScr"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","contextmenu"],["stopListener","/contextmenu|keyup|keydown/"],["stopEvalIf","alert"],["set","Object.prototype._detectLoop","undefined"],["stopInterval","console.clear"],["removeText","script","nocontextmenu"],["stopScript","RegExp","contextmenu"],["stopListener","keydown","123"],["stopInterval","devtool"],["stopTimeout","devtool"],["removeText","script","loc.hostname"],["removeText","script","var lh = location.host;"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["replaceText","script","window.location.reload"],["answerFetch","googlesyndication"],["removeText","style","selection"],["removeText","script","oncontextmenu"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopOnWrite","clickIE4"],["removeAttribute","oncontextmenu|onselectstart|onmousedown",".all-lyrics[oncontextmenu]","complete"],["stopListener","dragstart","","elements",".all-lyrics"],["stopListener","mousedown","","elements",".fancybox-container"],["removeText","script","disableRightClick"],["removeText","script","'contextmenu'"],["set","document.onselectstart","null"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopTimeout","pro-modal"],["answerFetch","doubleclick"],["removeText","script","reviveScroll","excludes","self.__next"],["stopOnWrite","addLink"],["stopOnWrite","_sp_"],["stopOnRead","addLink"],["stopOnWrite","adBlockDetected"],["set","ADBdetected","noopFunc"],["stopOnRead","_sp_._networkListenerData"],["stopTimeout","Adblocker","10000"],["stopTimeout","()","2000"],["set","samDetected","true"],["set","checkPrivacyWall","noopFunc"],["stopScript","document.getElementById","undefined"],["stopTimeout","innerHTML"],["stopOnRead","oSpPOptions"],["set","detector_active","true"],["set","aoezone_adchecker","true"],["stopOnRead","fuckAdBlock"],["set","_sharedData.is_whitelisted_crawl_bot","true"],["set","ads_not_blocked","true"],["stopOnWrite","stopSelect"],["stopTimeout","faq/whitelist"],["stopOnRead","_sp_.mms.startMsg"],["stopTimeout","modal"],["stopTimeout","offsetHeight"],["stopScript","document.getElementById","none"],["stopScript","$","undefined"],["removeText","script","copyprotect"],["stopListener","/contextmenu|selectstart|copy/"],["stopOnRead","adtoniq"],["stopListener","/contextmenu|copy|keydown/"],["stopListener","contextmenu","a"],["stopScript","$","offsetHeight"],["stopTimeout","google_jobrunner"],["stopOnWrite","gdpr_popin_path"],["stopScript","$","showEmailNewsletterModal"],["removeAttribute","oncontextmenu|onselectstart"],["stopInterval","visibility","1000"],["removeAttribute","style","div#novelBoby","stay"],["set","commonUtil.openToast","null"],["set","NS_TVER_EQ.checkEndEQ","trueFunc"],["stopTimeout","adBlockDetected"],["removeAttribute","oncontextmenu|oncopy"],["stopInterval","removeChild"],["stopTimeout","an_message","500"],["set","document.oncontextmenu","noopFunc"],["stopListener","mouseout"],["stopOnWrite","ai_front"],["stopOnWrite","document.onkeypress"],["removeAttribute","oncopy|oncontextmenu","body"],["stopTimeout","forceRefresh"],["stopTimeout","head"],["stopListener","/copy|dragstart/"],["stopListener","","AdB"],["stopListener","copy","jQuery!==\"undefined\""],["stopOnRead","LBF.define"],["removeAttribute","onbeforecopy|oncontextmenu|oncopy|ondragstart|onmouseup|onselect|onselectstart"],["stopTimeout","ai_"],["removeAttribute","oncontextmenu|onselectstart|oncut|oncopy"],["stopTimeout","Delay"],["stopScript","document.querySelector","adblock"],["stopScript","stopPrntScr"],["removeClass","click-to-scroll","body"],["set","checkAds","noopFunc"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopListener","/contextmenu|copy|drag|dragstart/"],["stopScript","document.querySelectorAll","adblock"],["set","document.body.oncontextmenu","null","3"],["answerXhr","/hotjar|googletagmanager/"],["set","document.oncontextmenu","null","3"],["stopListener","DOMContentLoaded","load"],["set","SteadyWidgetSettings.adblockActive","false"],["stopOnRead","googletag"],["stopScript","document.createElement","admiral"],["removeText","script","btnHtml"],["fastTimeout","count"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["set","console.clear","throwFunc"],["set","ANN.ads.adblocked","false"],["stopTimeout","nn_mpu1","5000"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopOnRead","googletag.cmd"],["stopListener","/^(contextmenu|mousedown|keydown)$/","preventDefault"],["set","ramp.addUnits","noopFunc"],["removeText","script","ab927c49cf1b"],["removeText","script","detectDevTool"],["stopListener","load","ad-wrap"],["replaceInXhr","/,\"expanded_url\":\"([^\"]+)\",\"url\":\"[^\"]+\"/g",",\"expanded_url\":\"$1\",\"url\":\"$1\"","/graphql"],["replaceInXhr","/,\"expanded_url\":\"([^\"]+)\",\"indices\":([^\"]+)\"url\":\"[^\"]+\"/g",",\"expanded_url\":\"$1\",\"indices\":$2\"url\":\"$1\"","/tweet-result"],["stopListener","copy","","elements","#__next"],["local","adblockNoticePermaDismiss","true"],["local","lastViewTime","$currentDate$"],["replaceArgument","Array.prototype.includes","0","undefined","condition","visitor-gate"],["stopOnStack","document.getSelection","inlineScript"],["set","confirm","noopFunc"],["answerFetch","adsbygoogle"],["stopListener","mousedown","function(t)"],["stopTimeout","clientHeight"],["local","mobile-app-recommend","{\"dismissed\":true,\"day\":30}"],["removeAttribute","style","body","stay"],["cookie","_tsr_pc","0","",""],["cookie","FTR_Article_PageView","2","",""],["stopInterval","e","1000"],["stopTimeout",".abort();","1000"],["stopListener","keydown","||_0x"]],"sites":{"instagram.com":[0,520],"sourcepointcmp.bloomberg.co.jp":[1,2,3],"independent.co.uk":[3],"giga.de":[3],"consent.fastcar.co.uk":[4],"tapmaster.ca":[4],"express.co.uk":[5,6],"cmpv2.standard.co.uk":[7,8],"cmpv2.independent.co.uk":[9],"thetrainline.com":[10,31],"threads.com":[11],"messenger.com":[12],"stwater.co.uk":[13,267],"easyfind.ch":[14,15,16],"spiegel.de":[17,18,126],"bergbauernmilch.de":[19],"wwf.fi":[19],"dasinvestment.com":[20],"rmg.co.uk":[21],"chase.co.uk":[22],"svt.se":[23],"hubblehq.com":[24],"hwebber.co.uk":[25],"fplstatistics.co.uk":[26,27],"vr.fi":[28],"oem.no":[29],"my.tonies.com":[30],"cambio-carsharing.de":[30],"festoolcanada.com":[30],"myfabrics.co.uk":[30],"glamour.com":[31,98],"jatekokxl.hu":[31,92,93],"tredz.co.uk":[31,103],"visitsingapore.com":[31,228],"online.depo-diy.ee":[32],"aufstiegs-bafoeg.de":[33],"planningportal.co.uk":[34],"canva.dev":[35],"nature.com":[36],"palgrave.com":[37],"webwave.me":[38],"bol.com":[39],"osmanlicakelam.net":[40],"mic.eucast.org":[41],"olympics.com":[42,43],"patagonia.com":[42,121],"obi.pl":[44],"buywholefoodsonline.co.uk":[45],"ups.com":[46,47],"skandia.se":[48],"welcomestores.gr":[49],"gallup.com":[50,51],"github.com":[52],"ilgiornale.it":[53],"filehippo.com":[54],"autoliitto.fi":[55],"dimensione.com":[56],"pepper.pl":[57],"hotukdeals.com":[57],"chollometro.com":[57],"spares2repair.co.uk":[58],"autoparti.it":[59,60],"avtochastionline24.bg":[59,60],"bildeleshop.dk":[59,60],"buycarparts.co.uk":[59,60],"lenovo.com":[61],"gx.me":[62],"opensea.io":[63],"handyhuellen.de":[64],"ing.be":[65],"web.magentatv.de":[66],"insights.assetmanagement.hsbc.com":[67],"20min.ch":[68],"ardushop.ro":[69],"immo-banques.fr":[70],"hailo-windsystems.com":[71],"straschu-ev.de":[72],"dailymail.co.uk":[73],"busenladies.de":[74],"massierendeladies.de":[74],"nsladies.de":[74],"1a-immobilienmarkt.de":[75],"1a-reisemarkt.de":[75],"vogue.co.uk":[76],"news.sky.com":[77],"radiox.co.uk":[78],"technopat.net":[79],"salesforce.com":[80],"paxsite.com":[80],"pricerunner.dk":[80],"theaa.ie":[80],"thehaul.com":[80],"eurogamer.net":[81,82,83,84],"reedpop.com":[81,82],"videogameschronicle.com":[81,82],"constantin.film":[85,86],"x.com":[87,591],"nordax.com":[88],"oggi.it":[89],"coinbase.com":[90,91],"alan.com":[94],"iex.nl":[95],"lrb.co.uk":[96],"vanharen.nl":[96],"nd.nl":[97],"ilrestodelcarlino.it":[99],"mappy.com":[100,190],"bfmtv.com":[100,140],"boursier.com":[100,191],"hotelsbarriere.com":[100],"lechorepublicain.fr":[100],"maville.com":[100],"parismatch.com":[100],"mysanantonio.com":[101],"seattlepi.com":[101],"sfgate.com":[101],"hashop.nl":[102],"solvia.es":[104],"as.com":[105,106,140],"correos.es":[107],"adventisten.de":[108],"money.it":[109],"omroepzeeland.nl":[110],"stilord.pl":[111],"stilord.fr":[111],"xataka.com":[112],"consent.finanzen.ch":[113],"cmp.techbook.de":[113],"cmp-sp.sportbuzzer.de":[113],"technikum-wien.at":[114],"seen.es":[115],"yazio.com":[116],"blackpoolgazette.co.uk":[117],"lep.co.uk":[117],"northamptonchron.co.uk":[117],"thestar.co.uk":[117],"portsmouth.co.uk":[117],"anguscountyworld.co.uk":[117],"banburyguardian.co.uk":[117],"bedfordtoday.co.uk":[117],"biggleswadetoday.co.uk":[117],"bucksherald.co.uk":[117],"buxtonadvertiser.co.uk":[117],"chad.co.uk":[117],"daventryexpress.co.uk":[117],"derbyshiretimes.co.uk":[117],"derbyworld.co.uk":[117],"derryjournal.com":[117],"dewsburyreporter.co.uk":[117],"doncasterfreepress.co.uk":[117],"falkirkherald.co.uk":[117],"fifetoday.co.uk":[117],"halifaxcourier.co.uk":[117],"harboroughmail.co.uk":[117],"harrogateadvertiser.co.uk":[117],"hartlepoolmail.co.uk":[117],"hemeltoday.co.uk":[117],"hucknalldispatch.co.uk":[117],"lancasterguardian.co.uk":[117],"leightonbuzzardonline.co.uk":[117],"lutontoday.co.uk":[117],"meltontimes.co.uk":[117],"miltonkeynes.co.uk":[117],"newryreporter.com":[117],"newsletter.co.uk":[117],"northantstelegraph.co.uk":[117],"northumberlandgazette.co.uk":[117],"peterboroughtoday.co.uk":[117],"rotherhamadvertiser.co.uk":[117],"stornowaygazette.co.uk":[117],"surreyworld.co.uk":[117],"thescarboroughnews.co.uk":[117],"thesouthernreporter.co.uk":[117],"wakefieldexpress.co.uk":[117],"worksopguardian.co.uk":[117],"yorkshireeveningpost.co.uk":[117],"yorkshirepost.co.uk":[117],"saseurobonusmastercard.se":[118],"engaro.sk":[119],"flaschenpost.de":[120],"gloeckle.de":[120],"barclays.co.uk":[122],"maanmittauslaitos.fi":[123,124],"chip.de":[125],"raspberry-pi-geek.de":[127],"lbc.co.uk":[128],"derstandard.de":[129],"huffingtonpost.it":[130],"spaziogames.it":[130],"today.it":[130],"consent.economist.com":[131],"privacy.motorradonline.de":[132],"dailystar.co.uk":[133,134,135,136],"mirror.co.uk":[133,134,135,136],"redbull.com":[137,138],"st.nu":[139],"24sata.hr":[139],"androidplanet.nl":[139],"belfasttelegraph.co.uk":[139],"di.se":[139],"diariocordoba.com":[139],"dn.se":[139],"dumpert.nl":[139],"elplural.com":[139],"france24.com":[139],"heraldo.es":[139],"lasexta.com":[139,421],"lavanguardia.com":[139],"lejsl.com":[139],"letelegramme.fr":[139],"nicematin.com":[139,555],"rankia.com":[139],"rtbf.be":[139,190],"shure.com":[139],"standaard.be":[139,190],"sydsvenskan.se":[139],"xpress.fr":[139],"mein-mmo.de":[140],"heureka.sk":[140],"film.at":[140],"dna.fr":[140],"cmp.motorsport-magazin.com":[141],"foodbooking.com":[142],"njspotlightnews.org":[143],"sportiva.shueisha.co.jp":[144],"wpb.shueisha.co.jp":[144,417],"badgeland.no":[145],"stickerland.dk":[145],"bergans.com":[146],"consent.radiotimes.com":[147],"cmp.omni.se":[148],"cmp.tv.nu":[148],"sp-cdn.pcgameshardware.de":[149],"cmp.mz.de":[149],"epochtimes.de":[150],"cmp.chip.de":[151],"yourweather.co.uk":[152],"kicker.de":[153],"web.de":[154,156],"plus.web.de":[155],"visionapartments.com":[157],"lush.com":[158],"dailypost.co.uk":[159],"dailyrecord.co.uk":[160],"rally-maps.com":[161],"lvz.de":[162],"ndz.de":[162],"solinger-tageblatt.de":[162],"sportbuzzer.de":[162],"torgauerzeitung.de":[162],"fletcherlandgoedhotelrenesse.nl":[163],"gbm.hsbc.com":[164],"hsbc.co.uk":[165],"internationalservices.hsbc.com":[165],"history.hsbc.com":[165],"about.hsbc.co.uk":[166],"privatebanking.hsbc.com":[167],"argos.co.uk":[168],"mobi24.it":[169],"lipo.ch":[170],"schubiger.ch":[171],"salzburg.info":[172],"beko.com":[173],"carrefour.fr":[173],"flightradar24.com":[173,190],"konami.com":[173],"jobs.redbull.com":[173],"rte.ie":[173],"stenaline.co.uk":[173],"tntsports.co.uk":[173],"wickes.co.uk":[173],"hallmarkchannel.com":[174],"noovle.com":[174],"plarium.com":[174],"vodafone.com":[175],"unternehmensregister.de":[176],"roamless.com":[177],"myjobquote.co.uk":[178],"innenrollo.de":[179,180],"cmp.am-online.com":[181],"consent.newsnow.co.uk":[181],"koeser.com":[182],"kuehlungsborn.de":[183],"espressocoffeeshop.com":[184],"zara.com":[185],"ncaa.com":[186],"vu.lt":[187],"protothema.gr":[188],"flash.gr":[188],"redcare.it":[189],"geny.com":[190],"philibertnet.com":[190],"sbk.org":[192],"brengertransport.de":[193],"sp-consent.stuttgarter-zeitung.de":[194],"consent.11freunde.de":[195],"goodtape.io":[196],"centrum24.pl":[197],"mobile.de":[198],"royalmail.com":[199],"thomasmorris.co.uk":[200,201],"metzeler.com":[202],"miles-and-more.com":[203,204],"experian.co.uk":[205],"postoffice.co.uk":[205],"cmpv2.dba.dk":[206],"dropreference.com":[207],"chaingpt.org":[208],"bandenexpert.be":[209],"metro-cc.hr":[210],"metro-kz.com":[211],"metro.md":[211],"norwegian.com":[212],"tavexbullion.co.uk":[213],"nickosfishbar.co.uk":[214,215],"pizzadelight-menu.co.uk":[214,215],"intiqore.de":[216],"swiatleku.pl":[217],"eltechno.dk":[218],"okazik.pl":[218],"alhurra.com":[219,220],"imt-mines-ales.fr":[220,366,367],"powiat-gniezno.pl":[221],"altenberg.de":[222],"tsb.co.uk":[223,224],"ulm.de":[225],"bazaarofmagic.eu":[226],"borgch.nl":[227],"technotrafficcontrol.nl":[227],"kiertokanki.com":[229],"tallink.com":[230],"arbitrobancariofinanziario.it":[231],"smit-sport.de":[232],"testbericht.de":[233],"mosaicidonamurano.com":[233],"elavon.co.uk":[234],"terfrance.fr":[235],"teritalia.com":[235],"teruk.co.uk":[235],"nextdaycatering.co.uk":[236],"safran-group.com":[236],"bestbuycyprus.com":[237],"strato-hosting.co.uk":[238],"spp.nextpit.com":[239],"spp.nextpit.fr":[240],"stoertebeker-brauquartier.com":[241],"aparts.pl":[242],"dolnimorava.cz":[243],"dorfen.de":[244],"nutsinbulk.co.uk":[245],"racshop.co.uk":[246,247],"dogfydiet.com":[248],"cremadescalvosotelo.com":[249],"fitplus.is":[250],"la-vie-naturelle.com":[251,252],"lofer.com":[253],"oper.koeln":[254,255],"gant.sk":[256],"ejobs.ro":[257,258],"haberturk.com":[259],"stores.sk":[260],"nerdstar.de":[260],"profesia.sk":[260],"cv.ee":[260],"bemmaisseguro.com":[261,262,263],"salvagny.org":[264],"spaseekers.com":[265,266],"sks-germany.com":[268],"autoteiledirekt.de":[269,600],"onlinecarparts.co.uk":[269,600],"malattieautoimmunidelfegato.it":[270],"dehogerielen.be":[271],"gera.de":[272],"mfrvilliemorgon.asso.fr":[273],"zsamskrovi.cz":[274],"theprotocol.it":[275,276],"lightandland.co.uk":[277],"futoncompany.co.uk":[278],"mbhbank.hu":[279],"forums.lenovo.com":[280],"pcspecialist.de":[281,282],"museumsbahn-bremerhaven-bederkesa.de":[283,284],"deribit.com":[285,286],"hennamorena.com":[287],"holidayhypermarket.co.uk":[288],"atu-flottenloesungen.de":[289],"particuliers.sg.fr":[289],"tf1info.fr":[289],"desktronic.de":[290],"brauzz.com":[290],"dryrobe.com":[290,291],"hallmark.co.uk":[290,291],"pullup-dip.com":[290],"sanctum.shop":[290],"beam.co.uk":[292,293],"shopify.com":[294],"help.instagram.com":[295],"wildernesshotels.fi":[296],"guter-gerlach.de":[297,298],"lekarnasvjosefa.cz":[299],"icscards.nl":[300],"rodekruis.be":[301],"techopital.com":[302],"tiendaplayaundi.com":[303],"chamaeleon.de":[304,305,306],"ajtix.co.uk":[307],"raja.fr":[308],"avery-zweckform.com":[309],"akbw.de":[310],"parcours-formations.fr":[311],"czc.cz":[312],"ylasatakunta.fi":[313,314],"bluelightcard.co.uk":[315],"savoriurbane.com":[316,426],"church-footwear.com":[317],"debatpublic.fr":[318],"hummel.dk":[319],"tandem.co.uk":[320],"xohotels.com":[321],"museum.nl":[322],"premiumsim.de":[323],"birenbach.de":[324],"brabus.com":[325],"bokio.co.uk":[326],"mercedes-benz.cr":[327,328],"portal.taxi.eu":[329],"varbergssparbank.se":[330],"sodrahestrasparbank.se":[330],"sparbankenvm.se":[330],"sparbankengoinge.se":[330],"sparbankeneken.se":[330],"leksandssparbank.se":[330],"bjursassparbank.se":[330],"unihomes.co.uk":[331],"ogresnovads.lv":[332],"pre-flight-shopping.com":[333],"zikodermo.pl":[334,335],"nederlandseloterij.nl":[336],"thbaker.co.uk":[337],"helloprint.co.uk":[338],"svtplay.se":[339,340],"slevomat.cz":[341],"sportpursuit.com":[342],"delta.com":[343],"parfuemerie-becker.de":[344],"shopstyle.co.uk":[345],"cosechavida.com":[346],"aligepro.es":[346],"grundschule-remagen.de":[346],"textsteine.de":[346],"agiletalon.fr":[346],"cegef.com":[346],"cerai.org":[346],"drpuigdollers.com":[346],"gruporhzaragoza.com":[346],"hermanosalcaraz.com":[346],"oxfordeconomics.com":[347],"hs-esslingen.de":[348],"tum.de":[348],"europa.eu":[349],"bigmammagroup.com":[350],"studentagency.sk":[350],"studentagency.eu":[350],"chronext.ch":[351],"chronext.co.uk":[352],"galerieslafayette.com":[353],"onelottery.co.uk":[354,355],"yourschoollottery.co.uk":[354,355],"rainbowlottery.co.uk":[354,355],"ajbell.co.uk":[356],"gls-group.com":[357],"reifenleader.de":[358,400],"zeit-verlagsgruppe.de":[359],"mintysquare.com":[360],"partsinmotion.co.uk":[361],"brillenplatz.de":[362],"offistore.fi":[363],"hemden-meister.de":[364],"epiphone.com":[365],"adiva.hr":[368],"wijzeringeldzaken.nl":[369],"youmoney.pl":[370],"workable.com":[371,372],"flysas.com":[373,374,375,376],"ordblindenetvaerket.dk":[377],"superauto.pl":[378,379,380,381],"forum.echirurgia.pl":[378,379,380,381],"wirtualnemedia.pl":[379,380,381],"www.drk-hannover.de":[382,383],"cosmohairshop.de":[384],"logistics.vr.fi":[385],"alxinger-bank.de":[386],"bankhaus-rsa.de":[386],"berliner-volksbank.de":[386],"bopfinger-bank.de":[386],"dettinger-bank.de":[386],"genoba-weil.de":[386],"ihre-vb.de":[386],"leipziger-volksbank.de":[386],"maerkische-bank.de":[386],"meine-rvb.de":[386],"meine-volksbank-online.de":[386],"meine-vvb.de":[386],"meinevrbank.de":[386],"oberlandbank.de":[386],"onstmettinger-bank.de":[386],"raiba-boellingertal.de":[386],"raiba-burgthann.de":[386],"raiba-muc-sued.de":[386],"raiba-rupertiwinkel.de":[386],"raiba-seenplatte.de":[386],"raiba-steingaden.de":[386],"raiba-tuengental.de":[386],"raiffeisen-volksbank-neustadt.de":[386],"raiffeisenbank-gmund.de":[386],"raiffeisenbank-im-breisgau.de":[386],"rb-anger.de":[386],"rb-eching.de":[386],"rb-geiselhoering.de":[386],"rb-idt.de":[386],"rb-kirtorf.de":[386],"rb-om.de":[386],"rb-schwaben.de":[386],"rb-singoldtal.de":[386],"rb-thurnauerland.de":[386],"rbelbmarsch.de":[386],"rbfalkenstein-woerth.de":[386],"rbuv.de":[386],"rvbvarelnordenham.de":[386],"sdk-bockum-hoevel.de":[386],"sdkinlamstedt.de":[386],"skb-gemuenden.de":[386],"spreewaldbank.de":[386],"vb-bia.de":[386],"vb-eow.de":[386],"vb-hohenlohe.de":[386],"vb-limbach.de":[386],"vb-rb.de":[386],"vb-westenholz.de":[386],"vbheiden.de":[386],"vbsila.de":[386],"vbspn.de":[386],"vereinigtevolksbankeg.de":[386],"voba-alb.de":[386],"voba-bl.de":[386],"voba-eg.de":[386],"voba-heuchelheim.de":[386],"voba-hoba.de":[386],"voba-rnh.de":[386],"volksbank-brenztal.de":[386],"volksbank-dr.de":[386],"volksbank-franken.de":[386],"volksbank-goeppingen.de":[386],"volksbank-nordkirchen.de":[386],"volksbank-ostlippe.de":[386],"volksbank-pfullendorf.de":[386],"volksbank-rhein-ruhr.de":[386],"volksbank-sandhofen.de":[386],"volksbank-staufen.de":[386],"volksbank-stuttgart.de":[386],"volksbank-ulm-biberach.de":[386],"volksbank-zwickau.de":[386],"volksbankviersen.de":[386],"vr-bank-passau.de":[386],"vr-genobank.de":[386],"vr-glauchau.de":[386],"vr-sf.de":[386],"vrbank-bamberg-forchheim.de":[386],"vrbank-hsh.de":[386],"vrbank-in-holstein.de":[386],"vrbank-suedpfalz.de":[386],"vrbank-weimar.de":[386],"vrbank.de":[386],"vrben.de":[386],"westerwaldbank.de":[386],"sparda-h.de":[386],"cvw-privatbank-ag.de":[386],"ligabank.de":[386],"sparda-n.de":[387],"sparda.at":[388],"metro.co.uk":[389],"helsenorge.no":[390],"infshop.fi":[391],"cs.money":[392],"efset.org":[393],"wink.ai":[394],"firstchoice.co.uk":[395],"likumi.lv":[396],"eplus.jp":[397],"discovery.nus.edu.sg":[398],"xnxx.com":[399,519],"centralepneus.lu":[400],"tyreleader.co.uk":[400],"omni.se":[401],"tv.nu":[401],"trxmusic.com":[402],"donaukurier.de":[403],"openfinanza.it":[404,405,411],"truyenbanquyen.com":[404,431,432,467,468,469],"thezealots.org":[404],"sachonthi.com":[404],"goodbakery.ru":[404,435],"asianexpress.co.uk":[404],"zoommastory.com":[404],"descopera.ro":[404],"kolnovel.com":[404,467,468,469,470,471],"runningnews.gr":[404,438,443],"msubplix.com":[404],"ilclubdellericette.it":[404],"globaledu.jp":[404,434],"zgywyd.cn":[404],"audiotools.in":[404],"3xyaoi.com":[404,417],"licensekeys.org":[406,418],"mediahiburan.my":[406,418],"ziarulargesul.ro":[406,418],"gossipnextdoor.com":[406,418],"poolpiscina.com":[406,418],"ieltsliz.com":[406,418],"wikiofcelebs.com":[406,418],"arcanescans.com":[406,418],"filmzone.com":[406,418],"malybelgrad.pl":[407],"demolandia.net":[407],"bricksrus.com":[407],"ytv.co.jp":[407],"operatorsekolahdbn.com":[408,414],"willow.arlen.icu":[409,606],"ndtvprofit.com":[410],"arti-definisi-pengertian.info":[412,430,485],"volokit2.com":[412,426],"topcryptoz.net":[413,421],"husseinezzat.com":[414,421],"ligowiec.net":[415],"nzbstars.com":[415],"wattpad.com":[415,554],"sexpox.com":[416],"47news.jp":[416],"rationalityaloelike.com":[417,422],"sizyreelingly.com":[417,422],"realfinanceblogcenter.com":[417,422],"voeunblock3.com":[417,422],"vedantu.com":[417],"selfstudys.com":[417,463],"zsti.zsti.civ.pl":[417],"www.ntv.co.jp":[417],"hotleak.vip":[417,479],"hotleaks.tv":[417,479],"topfaps.com":[417,479],"alensat.com":[417],"revenue.land":[418,449],"hollywoodmask.com":[419,420],"mbalib.com":[419],"strcloud.in":[421],"nationalgeographic.com":[421],"hentaihaven.xxx":[421],"cloudcomputingtopics.net":[421,447],"box-manga.com":[421],"labs.j-novel.club":[421],"tvfreemium.top":[421,484],"lublin.eu":[421],"hitcena.pl":[421],"tv-asahi.co.jp":[421,436],"suzylu.co.uk":[421],"garyfeinbergphotography.com":[421],"peugeot.pl":[421,550],"hongxiu.com":[421,557],"uihtm.com":[421],"virpe.cc":[421,429,547],"btvnovinite.bg":[421],"j91.asia":[421],"northumberland-walks.co.uk":[423],"shushan.zhangyue.net":[423],"darktranslation.com":[424],"veneto.info":[425],"agrointel.ro":[425],"ciberduvidas.iscte-iul.pt":[425],"nowcoder.com":[425],"glam.com":[425],"housedigest.com":[425],"outdoorguide.com":[425],"slashfilm.com":[425],"tecnotutoshd.net":[426,443],"glistranieri.it":[426,444],"xiaomi4mi.com":[426],"gamegame.kr":[426],"habuteru.com":[426],"appofmirror.com":[427],"verdadeiroolhar.pt":[428],"seoul.cs.land.to":[429],"timponline.ro":[432,441,442],"japan-fans.com":[433],"wpplugins.tips":[435],"cdn.gamemonetize.com":[436],"umk.co.jp":[436],"coinurl.net":[437],"oggiscuola.com":[439],"boards.net":[440],"freeforums.net":[440],"kurazone.net":[441,493],"nhentaihaven.org":[445],"jeniusplay.com":[446,475],"katerionews.com":[446],"hqq.to":[447,455,456,485],"alphapolis.co.jp":[448,485,499,540],"news.ntv.co.jp":[450],"goodhub.xyz":[451],"animecruzers.com":[452],"top1iq.com":[453],"itscybertech.com":[454],"zefoy.com":[455],"pepperlive.info":[456],"phimlongtieng.net":[457,458,459,460,461],"camcaps.to":[462],"heavyfetish.com":[464],"gmx.co.uk":[465],"monitoruldevrancea.ro":[466,488],"lyrical-nonsense.com":[472],"translate.goog":[473],"isekaipalace.com":[474],"cdnmoviking.tech":[476],"homegymreview.co.uk":[477],"vtbe.to":[478],"embed.su":[479,480],"embedv.net":[480,481],"www-liverpoolecho-co-uk.translate.goog":[482],"www-themirror-com.translate.goog":[482],"www-football-london.translate.goog":[482],"www-devonlive-com.translate.goog":[482],"www-cornwalllive-com.translate.goog":[482],"www-glasgowlive-co-uk.translate.goog":[482],"www-kentlive-news.translate.goog":[482],"www-essexlive-news.translate.goog":[482],"www-lincolnshirelive-co-uk.translate.goog":[482],"www-leeds--live-co-uk.translate.goog":[482],"www-insider-co-uk.translate.goog":[482],"economictimes-indiatimes-com.translate.goog":[483],"pupupul.site":[484],"megaplay.buzz":[484],"chronologia.pl":[485,499],"tv-tokyo.co.jp":[485],"baumbet.ro":[486],"socialcounts.org":[487],"e-panigiria.gr":[489],"streambuddy.net":[489],"firestream.site":[490,491,492,608],"oricon.co.jp":[494,495],"milesofmusik.com":[496],"javx357.com":[497],"dlstreams.st":[498],"mfw09.org":[500],"pokeos.com":[501,502],"royaleapi.com":[503],"elheraldo.hn":[504],"warringtonguardian.co.uk":[505],"springfieldspringfield.co.uk":[506],"badgerandblade.com":[507],"ancient.eu":[508],"greenocktelegraph.co.uk":[509],"books-world.net":[510],"htmlreference.io":[511],"northwestfirearms.com":[512],"humo.be":[513],"coffeeforums.co.uk":[514],"reviewmeta.com":[515],"motogon.ru":[516],"wheel-size.com":[517],"aoezone.net":[518],"wired.co.uk":[521],"gq-magazine.co.uk":[521],"glamourmagazine.co.uk":[521],"targetstudy.com":[522],"anisearch.de":[523],"digitalcameraworld.com":[524,605],"keighleynews.co.uk":[524],"xe.gr":[525],"fotor.com":[526],"balticlivecam.com":[527],"molineuxmix.co.uk":[528],"skidrowreloaded.com":[529],"uta-net.com":[530],"theregister.co.uk":[531],"myschool-eng.com":[532],"kuchniaplus.pl":[533],"tvnturbo.pl":[533],"x-link.pl":[533],"mt07-forum.de":[534],"telefon-treff.de":[534],"ukworkshop.co.uk":[535],"airfrance.co.jp":[536],"phrasemix.com":[537],"iwanichi.co.jp":[538],"ziperto.com":[539],"photobank.mainichi.co.jp":[541],"tbs.co.jp":[542],"polyflore.net":[543],"spectank.jp":[544],"bluemoon-mcfc.co.uk":[545],"fosspost.org":[546],"techjunkie.com":[548],"10tv.com":[548],"solotrend.net":[549],"korona.co.jp":[551],"drawasaurus.org":[552],"prepostseo.com":[553],"moegirl.org.cn":[556],"doc.mbalib.com":[558],"shopomo.co.uk":[559],"techus.website":[559],"c315.cn":[560],"zwei-euro.com":[561],"ssuathletics.com":[562],"novelza.com":[563,564],"morosedog.gitlab.io":[565],"esologs.com":[566],"argusleader.com":[567],"dnj.com":[567],"elpasotimes.com":[567],"gainesville.com":[567],"galesburg.com":[567],"gosanangelo.com":[567],"heraldnews.com":[567],"indeonline.com":[567],"jacksonville.com":[567],"journalstandard.com":[567],"jsonline.com":[567],"ldnews.com":[567],"naplesnews.com":[567],"norwichbulletin.com":[567],"oakridger.com":[567],"oklahoman.com":[567],"starnewsonline.com":[567],"tallahassee.com":[567],"tauntongazette.com":[567],"the-dispatch.com":[567],"the-leader.com":[567],"thespectrum.com":[567],"timesonline.com":[567],"uticaod.com":[567],"wisconsinrapidstribune.com":[567],"poipiku.com":[568],"steamcollector.com":[569],"colors.sonicthehedgehog.com":[570,572,573],"neilpatel.com":[571],"enduro-mtb.com":[574],"comingsoon.net":[575],"daysoftheyear.com":[575],"order-order.com":[576],"appimagehub.com":[577,578],"xhaccess.com":[579],"xhadult4.com":[579],"xhbig.com":[579],"xhmoon5.com":[579],"xhopen.com":[579],"xhwebsite5.com":[579],"venusembed.site":[580],"animenewsnetwork.com":[581],"bluesnews.com":[582],"dualshockers.com":[583,584],"decider.com":[585],"starzunion.com":[586],"arras.netlify.app":[587],"puzzle-tents.com":[588],"puzzle-masyu.com":[588],"puzzle-skyscrapers.com":[588],"puzzle-jigsaw-sudoku.com":[588],"puzzle-binairo.com":[588],"inattvcom117.xyz":[589],"timeanddate.com":[590],"twitter.com":[591],"platform.twitter.com":[592],"leetcode.cn":[593],"camspider.com":[594],"cu.tbs.co.jp":[595],"perplexity.ai":[596],"tweaktown.com":[597],"shz.al":[598],"wiibackupmanager.co.uk":[599],"pogdesign.co.uk":[601],"teamblind.com":[602],"blikk.hu":[603],"thestudentroom.co.uk":[604],"advnture.com":[605],"avnetwork.com":[605],"countrylife.co.uk":[605],"homebuilding.co.uk":[605],"idealhome.co.uk":[605],"livingetc.com":[605],"marieclaire.co.uk":[605],"myvouchercodes.co.uk":[605],"windowscentral.com":[605],"t3.chat":[607]},"not":{"logistics.vr.fi":[28],"platform.twitter.com":[591]}});
