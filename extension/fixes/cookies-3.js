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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","gdpr-cookie-notice-center-loaded","","stay"],["removeClass","is-active-cookiebar","","stay"],["removeClass","unreadable-display","","stay"],["set","cookie_alert_overlay","noopFunc"],["cookie","%22generic-cookie-agreement%22","true","",""],["cookieAndReload","AcceptKeksit","0","",""],["cookie","AcceptUseCookie","Accept","",""],["cookie","AcceptedCookieCategories","1","",""],["cookie","AceptacionCookieAnalitica","no","",""],["cookie","AceptacionCookiePersonalizacion","yes","",""],["cookie","AceptacionCookiePublicidad","no","",""],["cookieAndReload","CMSCookieLevel","1000","",""],["cookie","CONS","100","",""],["cookieAndReload","COOKIES_ACK","1","",""],["cookie","COOKIES_NEWACCEPTED","1","",""],["cookie","Cookie-Information","false","",""],["cookie","CookieConsent","1","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","true","",""],["cookie","CookieConsentChoice","3","",""],["cookie","CookieLaw","on","",""],["cookie","CookieLaw_komfort","0","",""],["cookie","CookieLaw_personalisierung","0","",""],["cookie","CookieLaw_statistik 0","","",""],["cookie","CookienatorConsent","false","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","EssentialCookie","true","",""],["cookie","EssentialSession","true","",""],["cookie","Event","accept","",""],["cookie","FPL-CookieNotice","true","",""],["cookie","I6COMPARECOUNT","0","",""],["cookieAndReload","I6IISCOOKIECONSENT0","n","",""],["cookie","KeebSupplyCookieConsent","true","",""],["cookieAndReload","MDEF_COOKIE_CONSENT_1595777","true","",""],["cookie","MRP_cookiebanner","1","",""],["cookie","Marketing","false","",""],["cookieAndReload","MicrocenterPrivacy","Accepted","",""],["cookie","NTCookies","0","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","Performance","false","",""],["cookie","Preferences","false","",""],["cookie","RY_COOKIE_CONSENT","true","",""],["cookieAndReload","ReadlyCookieConsent","7","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","__hs_gpc_banner_dismiss","true","",""],["cookie","__hs_opt_out","yes","",""],["cookie","_cookies_v2","1","",""],["cookie","_evidon_suppress_notification_cookie","1","",""],["cookie","_func","true","",""],["cookie","_mash_privacy_accepted","true","",""],["cookie","a1wcc","NECESSARY","",""],["cookie","abz_seo_choosen","1","",""],["cookie","accept-analytical-cookies","false","",""],["cookie","accept-cookies","1","",""],["cookie","accept-cookies","true","",""],["cookie","accept-marketing-cookies","false","",""],["cookie","acceptConsent","true","",""],["cookie","acceptCookies","true","",""],["cookie","acceptMatomo","true","",""],["cookie","accept_cookie","1","",""],["cookie","accept_cookies","accepted","",""],["cookie","acceptsAdvertisingCookies","false","",""],["cookie","adsConsent","false","",""],["cookie","adsCookies","false","",""],["cookie","agree","true","",""],["cookieAndReload","agreeTerms","1","",""],["cookie","agreesWithCookies","true","",""],["cookie","airTRFX_cookies","accepted","",""],["cookieAndReload","alertCookie","1","",""],["cookieAndReload","allow-all","0","",""],["cookie","allow-cookie","1","",""],["cookie","allow-marketing-tracking","false","",""],["cookie","allow-statistical-tracking","false","",""],["cookie","allowAnalyticsCookiesKvK","0","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowLoadExternRessources","1","",""],["cookie","allowTracking","0","",""],["cookie","allowTrackingCookiesKvK","0","",""],["cookie","allris-cookie-msg","1","",""],["cookie","amcookie_allowed","1","",""],["cookie","anal-opt-in","false","",""],["cookie","analysis-cookies","0","",""],["cookie","analyticsConsent","false","",""],["cookie","analyticsStatus","false","",""],["cookieAndReload","artpl_cmp_cookies","accepted","",""],["cookie","bitso_cc","1","",""],["cookie","cb-enabled","accepted","",""],["cookie","cb-enabled","declined","",""],["cookie","cc","accepted","",""],["cookie","cc-cookie-policy","true","",""],["cookie","cc_ads","denied","",""],["cookie","cc_analytics","denied","",""],["cookie","ck-cp","accepted","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_google_analytics","deny","",""],["cookie","ckies_google_maps","allow","",""],["cookie","cky-action","yes","",""],["cookie","closeNotificationAboutCookie","true","",""],["cookie","cm_level","0","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","cnp_consent","true","",""],["cookie","cokiban","true","",""],["cookie","confirm_cookies","1","",""],["cookie","consent","0","",""],["cookie","consent","1","",""],["cookie","consent","denied","",""],["cookie","consent","true","",""],["cookie","consent-status","1","",""],["cookie","consentcookierega","0","",""],["cookie","cookie-accepted","yes","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-bar","hidden","",""],["cookieAndReload","cookie-consent","accepted","",""],["cookieAndReload","cookie-consent","declined","",""],["cookie","cookie-consent","denied","",""],["cookie","cookie-consent","true","",""],["cookie","cookie-functional","1","",""],["cookie","cookie-policy","true","",""],["cookie","cookie-preference","1","",""],["cookie","cookie-use-accept","false","",""],["cookie","cookieAccepted","true","",""],["cookie","cookieAccepter","1","",""],["cookie","cookieAcknowledged","true","",""],["cookieAndReload","cookieBannerAccepted","1","",""],["cookie","cookieConsent","1","",""],["cookie","cookieConsent","accept","",""],["cookie","cookieConsent","accepted","",""],["cookieAndReload","cookieConsent","necessary","",""],["cookie","cookieConsent","true","",""],["cookie","cookieIsAgree","true","",""],["cookie","cookieLevelCodeKVK","1","",""],["cookieAndReload","cookieMsg","true","",""],["cookie","cookiePermission","essential","",""],["cookie","cookiePolicy","1","",""],["cookie","cookiePolicyAccepted","true","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookie_accept","1","",""],["cookieAndReload","cookie_accept","none","",""],["cookieAndReload","cookie_accepted","false","",""],["cookie","cookie_analytics","denied","",""],["cookie","cookie_consent","false","",""],["cookie","cookie_consent","functional","",""],["cookie","cookie_consent","necessary","",""],["cookie","cookie_consent","rejected","",""],["cookie","cookie_consent","true","",""],["cookie","cookie_consent_seen","1","",""],["cookie","cookie_consent_shown","1","",""],["cookie","cookie_consent_user_accepted","false","",""],["cookie","cookie_layer","1","",""],["cookie","cookie_marketing","denied","",""],["cookieAndReload","cookie_policy_closed","1","",""],["cookie","cookie_policy_level","\"1\"","",""],["cookieAndReload","cookie_status","1","",""],["cookieAndReload","cookie_tou","1","",""],["cookie","cookie_ul","granted","",""],["cookie","cookie_visit","1","",""],["cookie","cookiebanner","essential","",""],["cookie","cookieconsent","1","",""],["cookie","cookieconsent_dismissed","yes","",""],["cookie","cookieconsent_essential","yes","",""],["cookie","cookieconsent_state","2","",""],["cookie","cookieconsent_statistics","no","",""],["cookie","cookieconsent_status","1","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","deny","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookiemanager","15","",""],["cookie","cookiepolicyinfo_new2","true","",""],["cookie","cookies","true","",""],["cookie","cookiesAllowRequired","true","",""],["cookie","cookies_after_approvals","true","",""],["cookie","cookies_and_content_security_policy","false","",""],["cookie","cookies_consent","true","",""],["cookie","cookies_popup","yes","",""],["cookie","cookiewarn","1","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cookieyes-functional","no","",""],["cookie","cookieyes-necessary","yes","",""],["cookie","cookieyes-other","no","",""],["cookie","cr","true","",""],["cookie","ctc_rejected","1","",""],["cookie","dhl-webapp-track","allowed","",""],["cookieAndReload","disclaimerSeen","1","",""],["cookie","dismissCookiePreferencesMessage","1","",""],["cookie","dsgvo_consent","1","",""],["cookie","educathai_educa2024_cookie_accepted","accept","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookie","enableCookies","true","",""],["cookieAndReload","enablecookie","false","",""],["cookie","epCookieConsent","0","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","euconsent","1","",""],["cookie","euconsent-bypass","1","",""],["cookieAndReload","featureConsent","false","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","ft_gdprUserConsent","yes","",""],["cookie","gaCookies","false","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookie","gdpr","1","",""],["cookie","gdpr-allow-analytics","false","",""],["cookie","gdpr-allow-marketing","false","",""],["cookie","gdpr-analytics-enabled","false","",""],["cookie","gdpr-consent","true","",""],["cookie","gdpr-google-analytics","false","",""],["cookie","gdpr_consent","true","",""],["cookie","gdpr_consent-legacy","true","",""],["cookie","gdpr_ok","necessary","",""],["cookie","gdpr_popup_shown","true","",""],["cookie","have18","1","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hideCookieNotice","1","",""],["cookie","hidePopup","true","",""],["cookie","htg_consent","0","",""],["cookie","inshopCookiesSet","true","",""],["cookie","isAgreed","no","",""],["cookie","isCookieLegalBannerSelected","true","",""],["cookie","is_analytics_allowed","0","",""],["cookie","kt_tcookie","1","",""],["cookie","mCs-chk","1","",""],["cookie","marketingCookies","false","",""],["cookie","md-cookies-dialog","1","",""],["cookieAndReload","mfi_consent_necessary","granted","",""],["cookie","microlink_cookie_notice","1","",""],["cookieAndReload","mno_consent_necessary","granted","",""],["cookie","myAwesomeCookieName2","true","",""],["cookie","necessary","true","",""],["cookie","notice_preferences","2","",""],["cookie","npp_analytical","0","",""],["cookie","oai_consent_analytics","false","",""],["cookie","oai_consent_marketing","false","",""],["cookie","optOutAccepted","true","",""],["cookie","optOutsTouched","true","",""],["cookie","pd_cc","1","",""],["cookie","performanceCookies","false","",""],["cookie","permission_funktional_cookies","1","",""],["cookie","permission_marketing_cookies","0","",""],["cookie","permission_statistic_cookies","0","",""],["cookie","pf-cookie-banner-accepted","true","",""],["cookie","privacy-notice-responded","0","",""],["cookie","privacy-shown","true","",""],["cookieAndReload","privacyLevel","flagmajob_ads_shown","","1"],["cookie","privacy_level","1","",""],["cookie","promptCookies","1","",""],["cookie","propk-googlemaps-permanent","true","",""],["cookie","psd-google-ads-enabled","0","",""],["cookie","psd-gtm-activated","1","",""],["cookie","requierd_cookies","true","",""],["cookie","required","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rodo-acceptace","1","",""],["cookie","sc-cookies-accepted","true","",""],["cookie","sc-privacy-settings","true","",""],["cookie","sei-ccpa-banner","true","",""],["cookie","shareloft_cookie_decision","1","",""],["cookie","slimstat_optout_tracking","true","",""],["cookie","socialMediaStatus","false","",""],["cookie","splash_Page_Accepted","true","",""],["cookie","statistics","false","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","tGoogleAnalytics","disabled","",""],["cookie","techspot_pro_cookie_consent","1","",""],["cookie","tenstorrent_cookie_preferences","true","",""],["cookieAndReload","third-party","required","",""],["cookie","tincxTerminiPopUp","1","",""],["cookie","tp_privacy_base","1","",""],["cookieAndReload","trackEssentialCookie","enabled","",""],["cookie","tracking","yes","",""],["cookie","ui-tnc-agreed","true","",""],["cookie","user-cookies-set","1","",""],["cookie","userCookies","true","",""],["cookie","user_allowed_save_cookie","1","",""],["cookie","user_cookie_consent","false","",""],["cookie","user_gave_consent","1","",""],["cookie","user_gave_consent_new","1","",""],["cookie","valamis_cookie_analytics","false","",""],["cookie","valamis_cookie_marketing","false","",""],["cookieAndReload","valamis_cookie_message","true","",""],["cookieAndReload","vzs_consent_necessary","granted","",""],["cookie","warn","true","",""],["cookie","wishlist-enabled","1","",""],["cookie","ws-cookie-Marketing","false","",""],["cookie","ws-cookie-Techniques","true","",""],["cookie","wtr_cookie_consent","1","",""],["cookie","wtr_cookies_functional","1","",""],["cookie","www_hostfly_by:443-s1-CookiePRO_cancel","1","",""],["cookieAndReload","yshccmfg","true","",""],["cookieAndReload","cookies_confirmed_18","4"],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-functional","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["cookie","cookielawinfo-checkbox-analytics","no","",""],["cookie","cookielawinfo-checkbox-performance","no","",""],["local","COOKIE_CONSENT","no"],["local","CerezUyariGosterildi","true"],["local","CookieWarning","true"],["local","CookiesConsent","1"],["local","GDPR-fingerprint:accepted","true"],["local","ISOLAR_COOKIE_VISIT","1"],["local","LOCALSTORAGE_COOKIE_ALLOW","false"],["local","PrivacyPolicy[][core]","forbidden"],["local","PrivacyPolicy[][maps]","forbidden"],["local","PrivacyPolicy[][readSpeaker]","forbidden"],["local","PrivacyPolicy[][videos]","forever"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","__EOBUWIE__consents_accepted","true","","reload","1"],["local","accepted_cookie","true"],["local","accepted_cookies","true"],["local","akasha__cookiePolicy","true"],["local","analyticsNoticeDismissedSet","true"],["local","areCookiesAccepted","true"],["local","byFoodCookiePolicyRequire","false"],["local","cok","true"],["local","consents-analytics","false"],["local","cookie-accepted","1"],["local","cookie-consent","1"],["local","cookie-consent","false"],["local","cookie-consent","true"],["local","cookie-consent-v2","false"],["local","cookieConsent","1"],["local","cookieConsent","denied"],["local","cookiePolicy","true"],["local","cookieStatus","rejected"],["local","cookie_consent","denied"],["local","cookie_consent","no"],["local","cookie_usage_acknowledged_2","1"],["local","cookiebanner:extMedia","false"],["local","cookiebanner:statistic","false"],["local","cookies-consent","0"],["local","cookiesAccepted","false"],["local","cookiesAccepted","true"],["local","cookiesAceptadas","true"],["local","cookiesAgree","true"],["local","dismissed","true"],["local","dnt_message_shown","1"],["local","duckaiHasAgreedToTerms","true"],["local","framerCookiesDismissed","true"],["local","grnk-cookies-accepted","true"],["local","has-dismissed","1"],["local","isAcceptCookie","false"],["local","isAcceptCookie","true"],["local","isCookieAccepted","true"],["local","is_accept_cookie","true"],["local","localConsent","true"],["local","modal_terms_policy_update_notification","true"],["local","ngx-webstorage|cookies","false"],["local","no-cookie-notice-dismissed","true"],["local","optionalDataExchangeConsent","false"],["local","partnerConsentVersion","0"],["local","privacyModalSeen","true"],["local","psh:cookies-other","false"],["local","psh:cookies-seen","true"],["local","psh:cookies-social","true"],["local","sxCookie","true"],["local","takex3.cookie-consent","declined"],["local","user-preference","false"],["local","user_cookie","1"],["local","viewedCookieConsent","true"],["local","ytsc_accepted_cookies","true"],["local","zora-discover-14-03-23","false"],["session","cookie_reject","true"],["stopScript","document.createElement","admiral"],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","aktifit-che-cookie-categories","essential","",""],["cookie","emmi-che-cookie-categories","essential","",""],["cookie","luzerner-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-sk_cookies_consent_allowlist","0","",""],["cookie","acceptedCookiesRemarketing","required","",""],["cookie","cookie_consent_v2_0_functional_third_party","1","",""],["cookie","cookie_consent_v2_0_marketing_third_party","0","",""],["cookie","cookie_consent_v2_0_required","1","",""],["set","BrockmanAllowedCookies.functional","true"],["set","BrockmanAllowedCookies.targeting","true"],["cookie","ad_storage","denied","",""],["cookie","analytics_storage","denied","",""],["cookie","stickyCookiesSet","true","",""],["removeClass","show--consent","body","stay"],["cookie","cookie_analytics","0","",""],["cookie","cookie_functional","1","",""],["cookie","cookie_pref_saved","1","",""],["set","CookiePolicy","{}"],["set","CookiePolicy.init","noopFunc"],["cookie","Consent","0","",""],["stopAnimation","catch"],["removeText","script","realCookieBanner"],["set","realCookieBanner","undefined"],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["set","window.cmpmngr.setConsentViaBtn","noopFunc"],["cookie","cm_ads","0","",""],["cookie","cm_analytics","0","",""],["cookie","cm_default","1","",""],["cookie","N0_CONSENT","essential","",""],["local","cookieConsent","necessary"],["cookieAndReload","dgtlconsent","essential","",""],["cookie","tincx_cookie_notice_accepted","true","",""],["click",["button[data-test-id=\"reject-button\"]"],"","500"],["click",["[role=\"dialog\"]:has([href=\"https://www.facebook.com/policies/cookies/\"]) [aria-hidden=\"true\"] + [aria-label][tabindex=\"0\"]"],"","1000"],["click",["button.sp_choice_type_11"]],["click",["button[aria-label=\"Accept All\"]"],"","1000"],["cookie","consentUUID","4828f4be-a6c6-46d4-b46a-5a812a8c0f81_35"],["cookie","dm-euconsent-v2","CQEXy8AQEXy8ABpAIAENAtEgAAAAAEPgAAqIAABBqALMNCogD7IkJCLQMIoEAKgrCAigQAAAAkDRAQAmDAp2BgEusJEAIAUAAwQAgABRkACAAASABCIAJACgQAAQCBQAAgAACAQAMDAAGAC0EAgABAdAhTAggUCwASMyIhTAhCgSCAlsoEEgCBBXCEIs8CCAREwUAAAJABWAAICwWAxJICViQQJcQbQAAEACAQQgVCKTowBDAmbLVXiibRlaQFoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAIAA.YAAACfwAAAAA"],["cookie","pfUserCookPolicy","12562660:1"],["local","dlnews:settings","{\"state\":{\"cookiesConsent\":{\"marketing\":false,\"analytical\":false},\"chartsOptions\":[{\"id\":\"defi-tvl\"},{\"id\":\"top-protocol\"},{\"id\":\"dexs-volume\"},{\"id\":\"chains-tvl-pie\"}],\"isPriceFeedPaused\":false,\"showSubscriptionModal\":false},\"version\":2}"],["click",["button.fides-reject-all-button"],"","500"],["local","komoot_gdpr_data","{\"requestDone\":true,\"technicalAcceptedTrackers\":[],\"analyticsAcceptedTrackers\":[],\"profilingAcceptedTrackers\":[],\"lastAcceptedVersion\":1}"],["local","gdpr-done","true"],["local","cookiesSettings","{\"remarketing\":false,\"personalisation\":false,\"statistics\":false}"],["cookie","website_cookies_bar","{\"required\": true, \"optional\": false}"],["cookie","cookie_consent","100","1year"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["cookie","__consent","%5B%22required%22%5D","",""],["cookie","LEGO_COOKIE_SETTINGS","{\"preferences\":[{\"key\":\"necessary\",\"value\":true},{\"key\":\"analytics\",\"value\":false},{\"key\":\"legomarketing\",\"value\":false},{\"key\":\"thirdparty\",\"value\":false}]}"],["cookie","LEGO_COOKIE_SETTINGS","{\"preferences\":[{\"key\":\"analytics\",\"value\":false},{\"key\":\"legomarketing\",\"value\":false},{\"key\":\"necessary\",\"value\":true},{\"key\":\"thirdparty\",\"value\":false}]}"],["cookie","LEGO_OPT_OUT_SETTINGS","{\"preferences\":[{\"key\":\"doNotAdvertiseBasedOnMyPersonalData\",\"value\":true}]}"],["cookie","veriff_cookie_consent_completed","true","",""],["cookie","veriff_cookie_consent","%7B%22performance%22%3Afalse%2C%22functionality%22%3Afalse%2C%22targeting%22%3Afalse%7D"],["cookie","veriff_cookie_notice","%7B%22dismisssed%22%3Atrue%7D"],["local","acceptedCookies","{\"security\":true,\"analytics\":false,\"sentry\":false}"],["cookie","__consent","%5B%22required%22%5D"],["local","sddan:cmp","{\"tc\":\"CQdF08AQdF08ABcAKCENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA\",\"lp\":$now$}"],["cookie","euconsent-v2","CQdF08AQdF08ABcAKBENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA"],["cookie","cookie_consent","{\"purposes\":{\"marketing\":false,\"analytics\":false}}"],["local","COOKIE_CONSENT_STATUS_4124","\"dismissed\""],["cookie","euconsent","CQB2TAAQB2TAAGRABAENA8EgAAAAAAAAAAAAAAAUrgAAAAAA.YAAAAAAAAAAA,","","","domain","ilovefreegle.org"],["cookie","cookieyes-consent","consent:no,action:yes,necessary:yes,functional:no,analytics:no,performance:no,advertisement:no,other:no","","","domain","ilovefreegle.org"],["cookie","OptanonConsent","groups=C0004%3A0%2CC0005%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1%2CV2STACK42%3A1","","","domain","blick.ch"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["click",["button[kind=\"secondary\"][data-test=\"cookie-necessary-button\"]"],"","1000"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["click",["button[data-cookiebanner=\"accept_only_essential_button\"]"],"","1000"],["cookie","a9_cookie_control_prefs_v2","%255B%2522essential%2522%255D"],["cookie","cc_cookie","%7B%22level%22%3A%5B%22necessary%22%5D%2C%22revision%22%3A0%2C%22data%22%3Anull%2C%22rfc_cookie%22%3Atrue%7D","1year"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6dHJ1ZSwiaW1wbGljdCI6ZmFsc2UsInJlZ2lvbiI6IiIsInRva2VuIjoiUzZqU1p4bmtZcW5QaENqN3QxbkR4SXlkTnZtbFYxY2tmN1R6dXBhekQ1RWZoZjZ5MU45WHYxdnd6c2Z5UXJEMSIsInRpbWVzdGFtcCI6IjIwMjUtMDMtMjJUMjM6MDE6MjYuNDk0WiIsImFsbEFsbG93ZWQiOmZhbHNlLCJjYXRlZ29yaWVzIjpbXSwidmVuZG9ycyI6W10sInNlcnZpY2VzIjpbXSwiaW1wbGljaXQiOmZhbHNlfQ==","1year"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.pl"],["click",["#pubtech-cmp button[aria-label=\"Continue without accepting\"]"]],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["local","itera_cookie_consent","{\"strictlyNecessary\":true,\"analytics\":false,\"marketing\":false,\"functional\":false}"],["cookie","cookieConsent","{\"consentAnalytics\":\"denied\",\"consentAds\":\"denied\"}","1year"],["click",["button#CookieBoxSaveButton"],"","1000"],["local","admind_cookie_consent_v1","{\"necessary\":true,\"analytics\":false,\"preferences\":false,\"timestamp\":\"$currentISODate$\",\"version\":1}"],["click",[".didomi-continue-without-agreeing"]],["cookieAndReload","cookieConsent","onlyNeeded"],["local","cookieConsent","\"needed\""],["local","kc_cookie_consent","{\"analytics\":false,\"functional\":false,\"marketing\":false,\"ai\":false,\"necessary\":true,\"consentedAt\":\"$currentISODate$\",\"version\":\"1.1\"}"],["cookie","OPTOUTCONSENT","1:1&2:0&3:0&4:0","","","domain",".vodafone.pt"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","otakuthon_cookie_consent","{\"choice\":\"denied\",\"analytics\":false,\"updatedAt\":\"$currentISODate$\"}"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["cookie","_EVAcookieaccept","Y","1year"],["cookie","_EVAGDPRfunctional","Y","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A1%2CC0003%3A1%2CC0004%3A0%2CC0005%3A0","1year"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0%2CSTACK42%3A0","1year"],["cookie","eupubconsent-v2","CPwbUmgPwbUmgAcABBENDSCgAAAAAH_AAChQJnNf_X__b2_r-_7_f_t0eY1P9_7__-0zjhfdl-8N3f_X_L8X52M5vF36tqoKuR4ku3bBIUdlHPHcTVmw6okVryPsbk2cr7NKJ7PEmlMbM2dYGH9_n9_z-ZKY7___f__z_v-v___9____7-3f3__5__--__e_V_-9zfn9_____9vP___9v-_9_3________3_r9_7_D_-f_87_XWxBQAJMNS4gC7IkZCbaMIoEQIwrCQqgUAFEAkLRAYQurgp2VwE-sBkAIEUATwQAhgBRkACAAASAJCIAJAjgQCAQCAQAAgAVCAQAMbAAPAC0EAgAFAdCxTigCUCwgyISIhTAhKkSCgnsqEEoP1BXCEMssCKDR_xUICNZAxWBEJCxehwBICXiSQPdUb4ACEAKAUUoViKT8wBDgmbLVXgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAA.YAAAD_gAAAAA","1year"],["cookie","allow_cookies","{\"essential\":\"1\",\"functional\":{\"all\":\"1\"},\"marketing\":{\"all\":\"0\"}}"],["click",["kpcf-cookie-toestemming >>> button[class=\"ohgs-button-primary-green\"]"],"","1000"],["click",[".privacy-cp-wall #privacy-cp-wall-accept"]],["local","user_consent","{\"version\":1,\"consents\":{\"statistics\":false,\"videoIntegration\":true}}"],["cookie","OptanonConsent","groups=C0003%3A1%2CC0002%3A1%2CC0001%3A1%2CC0005%3A1%2CC0004%3A1","1year"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","Vendd:AcceptedCookieConsents","FunctionalityCookies=-29&StatisticsCookies=-30&MarketingCookies=-31"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["session","opd","\"1\""],["click",["#privacy-cp-wall-accept"]],["click",["[aria-labelledby=\"banner-title\"] > div[class^=\"buttons_\"] > button[class*=\"secondaryButton_\"] + button"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_save"],"","1000"],["cookie","3sat_cmp_client","{%22version%22:%22v1%22%2C%22iteration%22:1%2C%22consents%22:[{%22id%22:%22erforderlich%22%2C%22value%22:true}%2C{%22id%22:%22erfolgsmessung%22%2C%22value%22:true}%2C{%22id%22:%22personalisierung%22%2C%22value%22:false}%2C{%22id%22:%22socialMedia%22%2C%22value%22:false}%2C{%22id%22:%22twitter%22%2C%22value%22:false}%2C{%22id%22:%22instagram%22%2C%22value%22:false}%2C{%22id%22:%22facebook%22%2C%22value%22:false}%2C{%22id%22:%22drittsysteme%22%2C%22value%22:false}]}"],["cookie","3sat_cmp_configuration","true","",""],["cookie","OptanonConsent","groups=C0004%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1","1year"],["cookie","OnetrustActiveGroups","C0003C0001","1year"],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","consts","{%22ad_storage%22:%22denied%22%2C%22analytics_storage%22:%22denied%22%2C%22functionality_storage%22:%22granted%22}"],["cookie","_CookiesPolicyAccepted","[%22necessary%22]"],["click",["#ccAcceptOnlyFunctional"],"","4000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["click",["button[data-gdpr-expression=\"acceptAll\"]"]],["cookie","SEBConsents","%7B%22version%22%3A%222%22%2C%22consents%22%3A%7B%22mandatory%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%2C%22simplified_login%22%3Atrue%7D%7D"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","plenty-shop-cookie","{\"necessary\":{\"amazonPay\":true,\"consent\":true,\"consentActiveStatus\":true,\"externalId\":true,\"session\":true,\"csrf\":true,\"paypal-cookies\":true},\"tracking\":{\"googleanalytics\":false,\"bingads\":false},\"marketing\":{\"googleads\":false,\"facebookpixel\":false,\"pinterest\":false},\"media\":{\"reCaptcha\":true},\"convenience\":{\"languageDetection\":false}}"],["cookie","CookiesConsent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\"}"],["cookie","txl_consent_status","functional","","","domain","transferxl.com"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","cookiesaccepted","{%22marketing%22:false%2C%22statistic%22:false%2C%22thirdParty%22:true}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["local","cookieConsent","{\"created\":\"1\",\"versionNumber\":2,\"consents\":[{\"type\":\"ANALYTICS_STORAGE\",\"status\":\"DENIED\"},{\"type\":\"AD_STORAGE\",\"status\":\"DENIED\"},{\"type\":\"AD_USER_DATA\",\"status\":\"DENIED\"},{\"type\":\"AD_PERSONALIZATION\",\"status\":\"DENIED\"}],\"gtmParams\":{\"analytics_storage\":\"granted\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}}"],["click",[".button--necessary-approve"],"","2000"],["cookie","UN_cookie_consent_v2","%7B%22marketing%22%3A0%2C%22statistics%22%3A0%2C%22personalization%22%3A0%2C%22time%22%3A1711880201%2C%22id%22%3A%221%22%7D","","","reload","1"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["[data-testid=\"cookie-policy-banner-accept\"]"],"","500"],["cookie","consentUUID","e4ca3d8d-75f7-4b97-a468-25fc5e9dc1fd_32_33_34_38"],["cookie","consentUUID","1_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","pr-cookie-consent","[]"],["cookie","utwente__avgconsent","{\"a\":false,\"c\":true,\"v\":\"1\",\"lc\":\"$currentDate$\",\"isset\":true}","","","domain","utwente.nl"],["cookie","103by__cookiesNotification","{\"analytics\":false,\"advertising\":false,\"applied\":false}","","","reload","1"],["cookie","orejime","{%22mandatory%22:true%2C%22matomo-tag-manager%22:false}"],["click",["button.sd-cmp-ELoVp"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","vidal_consent","tracking=0&content=0&comm=0&pub=0&social=1&date_consent=$now$&validity_date_consent=$now$","","","domain","vidal.fr"],["click",["span#cmpbntyestxt"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["cookie","cookie_tracking_enabled","4-false"],["click",["button#btn-gdpr-accept"],"","1500"],["local","cookieConsent","{\"requiredCookies\":true,\"functionality\":true,\"advertisingAndRetargeting\":false,\"analytics\":false}"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","consent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"granted\",\"security_storage\":\"granted\"}"],["cookie","acceptCookies","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["button[data-tpl-type=\"Button\"]"],"","1000"],["cookie","cookieConsent","{\"adConsentGranted\":false,\"adUserDataConsentGranted\":false,\"adPersonalizationConsentGranted\":false,\"analyticsConsentGranted\":false,\"personalizationConsentGranted\":false}","","","reload","1"],["cookie","cookie-consent-settings","%5B%5D"],["click",["a.cmptxt_btn_yes"]],["click",["button[data-action=\"adverts#accept\"]"],"","1000"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","cookiesConsent","{\"necessary\":true,\"statistical\":false,\"marketing\":false}","","","reload","1"],["cookie","cookieConsent","{\"essential\":true,\"analytical\":false,\"functional\":false,\"marketing\":false}"],["click",["button[title=\"Agree\"]"],"","1500"],["click",["button[title=\"Zustimmen\"]"],"","1000"],["cookie","_pandectes_gdpr","eyJzdGF0dXMiOiJjdXN0b20iLCJ0aW1lc3RhbXAiOjE3MzQ3OTQ2MjQsInByZWZlcmVuY2VzIjo2LCJpZCI6IjY3NjZkZDgxY2VmNzg3NzE0ZjU4YzAxZSJ9","1year"],["local","userTrackingConsent","{\"necessary\":true,\"marketing\":false}"],["click",["button[aria-label=\"Prijať všetko\"]"]],["cookie","CMSCookieLevel","0","",""],["cookie","CookieConsentPerformance","0","",""],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["button[id=\"fupi_decline_cookies_btn\"]"],"","1000"],["click",["button.inv-cmp-button.inv-font-btn"],"","1800"],["cookie","CookieConsentResult","$currentISODate$"],["cookie","cookieconsent_status","accept_functional"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","_consentCookie","{\"categories\":[\"required\"]}"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button[id=\"save-all-pur\"]"],"","1000"],["cookie","errCookieConsent","necessary,functional,embed"],["click",["a.js-cookie-popup"],"","650"],["click",["button.button_default"],"","800"],["click",["button[title=\"Accept\"]"],"","1000"],["click",["button[onclick=\"CookieInformation.declineAllCategories()\"]"],"","1000"],["click",["button#cookiebotDialogOkButton"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["click",["button.js-deny"],"","1500"],["click",["a.jliqhtlu__close"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["click",["button.button-large.secondary"],"","800"],["click",["button.button-large.primary-accent"],"","1300"],["click",["button.ui-cookie-consent__decline-button"],"","1000"],["cookie","cookie_settings","{\"necessary\":true,\"marketing\":false,\"analytics\":false,\"preferences\":false}"],["click",["button[data-dismiss=\"modal\"]"],"","1000"],["cookie","cookie-agreed-version","1.0.0"],["click",["div.button_cookies[onclick=\"RefuseCookie()\"]"]],["local","COOKIES_CONSENTS","{\"marketingAndStatistics\":false,\"personalization\":false,\"at\":1}"],["click",["button[id=\"ketch-banner-button-secondary\"]"],"","1000"],["click",["button.cmpt_customer--cookie--banner--continue"],"","1000"],["click",["button#cookieModuleRejectAll"],"","1000"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button#footer_tc_privacy_button_2"],"","1000"],["cookie","cookiePolicyGDPR__details","{\"cookieCreateTimestamp\":$now$}"],["cookie","cookiePolicyGDPR","1","",""],["cookie","cookiePolicyINCPS","1","",""],["click",["button[data-testid=\"granular-banner-button-decline-all\"]"],"","1500"],["cookie","CONSENTMGR","consent:false%7Cts:1"],["click",["button#saveCookieSelection"],"","1000"],["click",["input.cookieacceptall"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["input[value=\"Acceptér valgte\"]"],"","1000"],["click",["button[data-tid=\"banner-accept\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["cookie","analyticsConsents","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["click",["button[data-cookiebanner=\"accept_button\"]"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["click",["button#UCButtonSettings"],"500"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"750"],["click",["button.env-button--primary"],"","1000"],["click",["button#btnAcceptAllCookies"],"","1000"],["click",["button.save.btn-form.btn-inverted"],"","1000"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["cookie","cookiesjsr","{\"base\":false,\"analytics\":false}"],["cookie","cookie-processed-02","ck_1:true%2Cck_2:false"],["click",[".cmp-root-container >>> .cmp-button-accept-all"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button#c-s-bn"],"","700"],["click",["button#s-sv-bn"],"","850"],["click",["button.xlt-modalCookiesBtnAllowNecessary"],"","1000"],["click",["button#js-data-privacy-manage-cookies"],"","1000"],["click",["button#js-manage-data-privacy-save-button"],"1500"],["cookie","evendo_privacysettings","{\"confirmed\":1,\"level\":2,\"state\":{\"t\":{\"accept\":1},\"p\":{\"accept\":0},\"s\":{\"accept\":0},\"k\":{\"accept\":0}}}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true}"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["local","cookieformData","option0=1&analytical=0&performance=0&targeting=0&functional=0&marketing=0"],["click",["button[data-omcookie-panel-save=\"min\"]"],"","3500"],["cookie","user_cookie_consent","{\"analytics\":false,\"ad_storage\":false}"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["button[onclick=\"CookieConsent.apply(['ESSENTIAL'])\"]"],"","1000"],["click",["input#accept_selected_cookies"],"","1000"],["click",["div#close_button.btn"],"","1000"],["click",["button#btn-accept-required-banner"],"","1000"],["cookie","dw_cookies_accepted","{\"other\":false,\"analytical\":false,\"advertising\":false,\"social_networks\":false}"],["cookie","cookie_policy_version","1.0.1"],["cookie","ads","false","",""],["cookie","functional","true","",""],["cookie","measure","false","",""],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[title=\"Continue without accepting\"]"],"","1000"],["click",["button[title=\"Reject All\"]"],"","1000"],["cookie","CookieInformationConsent","{\"website_uuid\":\"0fabd588-2344-49cd-9abb-ce5ffad2757e\",\"timestamp\":\"$currentDate$\",\"consent_url\":\"https://www.karkkainen.com/\",\"consent_website\":\"karkkainen.com\",\"consent_domain\":\"www.karkkainen.com\",\"user_uid\":\"\",\"consents_approved\":[\"cookie_cat_necessary\",\"cookie_cat_functional\"],\"consents_denied\":[],\"user_agent\":\"\"}"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["button.js-ot-deny"],"","1000"],["click",["button.cn-decline"],"","1000"],["cookie","cookiesOptions","{\"ad_storage\":0,\"analytics_storage\":0}"],["click",["button.btn-secondary[autofocus=\"true\"]"],"","1000"],["cookie","cookie_settings","{\"accepted\":true,\"performance\":false,\"functional\":false}"],["cookie","dragnsurvey_cc","{\"choice\":true,\"analytics\":false}"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["click",["a.cookie__close_text"],"","1000"],["cookie","orejime","{\"core\":true,\"analytics\":false,\"streaming\":false}"],["click",["a#eu-cookie-details-anzeigen-b"],"","600"],["click",["button.consentManagerButton__NQM"],"","750"],["cookie","_notified_","Cookies verified:"],["cookie","klaro","{\"functional\":true,\"analytics\":false,\"marketing\":false,\"others\":false}"],["click",["button#declineButton"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["local","consentBannerLastShown","1"],["local","consentState","{\"marketing\":false,\"analytics\":false,\"preferences\":false}"],["click",["a.reject--cookies"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["cookie","vzs_consent_necessary","granted"],["click",["button[title=\"Accept all\"]"],"","1000"],["cookie","RP_PRIVACY_SETTINGS","{\"isCookiesAccepted\":true}"],["click",["button#consent_wall_optout"],"","1000"],["cookie","cookieConsent","{\"necessary\":true,\"basic\":true,\"experience\":false,\"measurement\":false,\"targeting\":false}"],["local","userAgreeOfCookieOfData","{\"isUserAgreeCollectionOfCookies\":true,\"userConsentDataStorageTime\":1}"],["cookie","CookieScriptConsent","{\"action\":\"reject\",\"categories\":\"[]\"}"],["cookie","gdpr-opt-ins","[]"],["cookie","gdpr-categories","[%22required%22]"],["click",["div.modal-close"],"","1000"],["click",["button#c-t-bn"],"","1000"],["cookie","skovborghoghCookieConsent","{\"functionalOnOff\":false,\"statisticalOnOff\":false,\"marketingOnOff\":false,\"cookieId\":\"1\",\"dateOfConsent\":\"1\"}"],["cookie","lz-us-ac","NE%2CAN%2CMK","","","reload","1"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","allowCookies","[]"],["local","consent","\"granted\""],["click",["button[data-testid=\"zweiwegen-accept-button\"]"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["local","cookieSettings","{\"essential\":true,\"statistics\":false,\"thirdparty\":false,\"cookiesAccepted\":true}"],["click",["button.Cmp__action--yes"],"","2500"],["cookie","privacy-preferences","{\"essential\":true,\"analytics\":false}"],["click",["button.fig-consent-banner__accept"],"","1000"],["click",["button#zdf-cmp-deny-btn"],"","1000"],["click",["button[value=\"popup_decline\"]"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","STORAGE_PREFERENCES","{\"STRICTLY_NECESSARY\":true,\"PERFORMANCE\":false,\"FUNCTIONAL\":false,\"TARGETING\":false,\"SOCIAL_MEDIA\":false,\"PIXEL\":false,\"__VERSION\":4}"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["click",["a.weigeren.active"],"","1000"],["click",["button[aria-label=\"Alleen noodzakelijk\"]"],"","1000"],["click",["button#s-rall-bn"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["cookie","hw-cc-first-party","{\"uuid\":\"1\",\"statistics\":false,\"marketing\":false}"],["cookie","hw-cc-gtm","{\"statistics\":true,\"marketing\":false}"],["local","accepted_tos","20241119"],["local","terra_cookie_consent","{\"Ads\":false,\"Analytics\":false}"],["cookie","laravel_eu_cookie_consent","{\"essential_cookies\":\"1\"}","","","reload","1"],["click",[".show .modal-dialog .modal-content .modal-footer #RejectAllCookiesModal"],"","1000"],["click",["span[data-cookieaccept=\"current\"]"],"","1500"],["cookie","cookieConsent","a100","5256000"],["click",["a#accept-cookies"],"","1000"],["cookie","bmf_bstage_accept_cookie","{\"e\":true,\"f\":false,\"a\":false,\"d\":1}"],["cookie","_pandectes_gdpr","eyJjb3VudHJ5Ijp7ImNvZGUiOiJGSSIsInN0YXRlIjoiMTUiLCJkZXRlY3RlZCI6MTc0MDkyOTg5M30sInN0YXR1cyI6ImN1c3RvbSIsInRpbWVzdGFtcCI6MTc0MDkyOTkxMiwicHJlZmVyZW5jZXMiOjYsImlkIjoiNjdjNDdiNzgzN2MyYmQzZjQwMTJiMDM4In0=","1year"],["click",["button[title=\"Do not sell or share my personal information\"]"],"","1000"],["cookie","consentDate","$currentISODate$"],["cookie","consentUUID","37ab4eb6-4bfa-4619-8ee5-71b4a40871d7_52_55"],["click",["body > div[class=\"x1n2onr6 x1vjfegm\"] div[aria-hidden=\"false\"] > .x1o1ewxj div[class]:last-child > div[aria-hidden=\"true\"] + div div[role=\"button\"] > div[role=\"none\"][class^=\"x1ja2u2z\"][class*=\"x1oktzhs\"]"]],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["click",["input[onclick=\"choseSelected()\"]"],"","1000"],["click",["button.Distribution-Close"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["#CybotCookiebotDialogBodyLevelButtonStatisticsInline","#CybotCookiebotDialogBodyLevelButtonMarketingInline","#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection"]],["cookie","amcookie_allowed","1%2C4","1year"],["local","cookiePreferences","allow-required"],["click",["[data-form=\".eprivacy_optin_decline\"]"],"","1000"],["click",["com-consent-layer >>> #cmpDenyAll"],"","2500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["stopListener","click","/isTrusted.*stopImmediatePropagation/"],["click",["body > div[id] >>> #pg-modal #pg-accept-btn"]],["cookie","cookieSettings","%7B%22indicatorSeen%22%3Atrue%2C%22analyseCookies%22%3Afalse%2C%22marketingCookies%22%3Afalse%2C%22systemCookies%22%3Afalse%7D"],["local","efl-saved-consent","{\"categories\":{\"essential\":true,\"functional\":false,\"marketing\":false,\"other\":false}}"],["click",["body > div.w-screen.p-\\[1\\.25rem\\].fixed.left-0.top-0.flex button:first-child + button"]],["cookie","DMV_CONSENT","{\"analytics\":false,\"targeting\":false}"],["cookie","cookie_consent","{\"necessary\":true,\"targeting\":false,\"performance\":false,\"viewed\":true}"],["click",["#ketch-banner-buttons-container-compact > button#ketch-banner-button-primary"]],["cookie","_swb","ce58de8a-3d03-4cf7-a8ac-cc8f5573e48f","1year"],["cookie","cookie-preferences","eyJmdW5jdGlvbmFsIjp0cnVlfQ%3D%3D","","","reload","1"],["click",["button#button-3df9db503c"],"","1000"],["click",["button#c-t-bn"]],["click",["#pubtech-cmp button#pt-close"]],["click",["#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonPreferences","#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonStatistics","#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonMarketing","#CybotCookiebotDialog button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection"]],["click",["button[data-testid=\"tou-agree-btn\"]"],"","2000"],["cookie","consent","{\"necessary\":true,\"preferences\":true,\"analytics\":false,\"marketing\":false,\"uncategorized\":false}","1year"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["cookie","dilosi_cookie","Accept_cookies"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0","","","domain","weddingbee.com"],["local","abcya_cb_production","{\"value\":\"1\",\"expiry\":9999999999999}"],["click",["button[class^=\"sd-cmp\"]:has(.sd-cmp-cWOb7)"],"","1000"],["click",[".CmpUnsubscriber .Cmp__action--yes"],"","1000"],["local","vcstate","{\"required\":{\"necessary\":true,\"functional\":false,\"analysis\":false,\"ads\":false,\"hasSetCookies\":1}}"],["local","@sumi/consent","{\"essential\":true,\"performance\":false,\"functional\":true,\"advertising\":false}"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopListener","","keyCode"],["stopTimeout","$"],["stopScript","$","Promise"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopListener","/copy|contextmenu/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnRead","disableEnterKey"],["stopScript","jQuery","oncontextmenu"],["stopListener","","undefined"],["stopScript","document.onselectstart"],["stopScript","document.onmousedown"],["stopScript","matchMedia"],["stopOnRead","shortcut"],["removeAttribute","oncontextmenu","body","complete"],["stopOnRead","alert"],["removeAttribute","oncontextmenu|onDragStart|onSelectStart"],["stopOnRead","document.onclick"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["replaceInXhr","/,\"category_sensitive\"[^\\n]+?\"follow_button\":\\{\"__typename\":\"CometFeedStoryFollowButtonStrategy\"[^\\n]+\"cursor\":\"[^\"]+\"\\}/g","}","/api/graphql"],["removeJson","require.0.3.0.__bbox.define.[].2.is_linkshim_supported require.0.3.0.__bbox.define.[].2.click_ids"],["stopOnWrite","disableSelection"],["stopScript","disableselect","reEnable"],["stopScript","document.onkeypress"],["set","console.clear","undefined"],["stopScript","console.clear","contextmenu"],["stopListener","/contextmenu|copy/"],["removeText","script","debugger"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","document.oncontextmenu"],["stopOnWrite","document.onkeydown"],["stopListener","contextmenu","_0x"],["stopTimeout","_detectLoop"],["stopScript","RegExp","contextmenu"],["stopListener","keydown","disabledKeys"],["replaceText","style","/\\.novel-box \\*:not\\(a\\)|@media print/g"],["stopInterval","devtool"],["stopTimeout","devtool"],["set","devtoolsDetector.launch","noopFunc"],["answerFetch","googlesyndication"],["stopOnWrite","ABB_config"],["set","login_completed","true"],["removeText","script","/oncontextmenu|wccp/"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopListener","keydown","123===i"],["stopOnWrite","clickIE4"],["stopScript","RegExp","disableRightClick"],["removeAttribute","onselectstart","html[onselectstart]"],["removeAttribute","oncopy|oncut|onmousemove|onmousedown|style","#lyric_area[oncopy]","complete"],["removeAttribute","oncontextmenu","#lyric_area > p[oncontextmenu]","complete"],["removeAttribute","oncontextmenu|onselectstart","body[oncontextmenu]","complete"],["replaceText","style","@media print {body { display: none !important; }}"],["removeText","script","onselectstart"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopListener","/dragstart|selectstart|touchstart|mouse/","","elements",".w-slide"],["answerFetch","www3.doubleclick.net"],["answerFetch","doubleclick"],["local","adBlockerAlert_lastShown","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopOnRead","blazemedia_adBlock"],["set","_adBlockCheck","true"],["set","navigator.storage.estimate","undefined"],["stopTimeout","ads","2000"],["stopTimeout","scan","500"],["stopScript","jQuery","#sign-up-popup"],["stopOnWrite","adBlockDetected"],["stopTimeout","onload_popup","8000"],["stopOnRead","_sp_._networkListenerData"],["set","BIA.ADBLOCKER","false"],["stopTimeout","()","2000"],["set","google_jobrunner","true"],["stopScript","document.getElementById","undefined"],["stopTimeout","()","1500"],["removeAttribute","oncontextmenu|ondragstart|onkeydown|onmousedown|onselectstart"],["set","pageService.initDownloadProtection","noopFunc"],["stopOnWrite","document.oncopy"],["stopTimeout","adsBlocked"],["stopScript","$","blur"],["stopOnRead","disableselect"],["stopTimeout","slideout"],["stopOnRead","_sp_.mms.startMsg"],["stopScript","document.getElementsByTagName","null"],["stopOnWrite","reEnable"],["stopOnWrite","ondragstart"],["removeAttribute","onselectstart|ondragstart"],["removeText","script","disableSelection"],["removeAttribute","oncontextmenu|onmousedown|onselectstart"],["stopTimeout","()","5000"],["stopOnRead","adBlockDetected"],["stopListener","/contextmenu|selectstart|copy/"],["answerXhr","googlesyndication"],["stopListener","contextmenu","a"],["stopTimeout","show"],["removeAttribute","ondrop|ondragstart"],["stopScript","onload"],["stopListener","/^(mouseout|mouseleave)$/"],["removeAttribute","onselectstart|ondragstart|onmousedown|onkeydown|oncontextmenu","body"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopOnWrite","generatePopup"],["stopListener","/contextmenu|keydown|dragstart/"],["removeAttribute","oncontextmenu|onselectstart|ondragstart|onclick"],["stopInterval","visibility","1000"],["stopOnRead","tjQuery"],["stopOnRead","disable_hot_keys"],["stopTimeout","adb"],["stopTimeout","offsetHeight","100"],["set","fuckAdBlock","trueFunc"],["stopOnWrite","disableselect"],["set","document.onkeydown","null"],["set","document.oncontextmenu","noopFunc"],["stopListener","mouseout"],["stopScript","disable_hot_keys"],["stopTimeout","pipaId","0"],["stopOnWrite","document.onkeypress"],["stopListener","/^(?:contextmenu|copy)$/"],["set","document.documentElement.AdBlockDetection","noopFunc"],["set","document.onmousedown","noopFunc"],["stopScript","String.prototype.charCodeAt","ai_"],["stopScript","jQuery","preventDefault"],["stopListener","/contextmenu|selectstart|select|copy|dragstart/"],["stopOnRead","_0x1a4c"],["set","ab","false"],["stopOnStack","encodeURIComponent","inlineScript"],["stopListener","/contextmenu|dragstart|keydown/","event.dispatch.apply"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopListener","","key"],["stopInterval","dfgh-adsbygoogle"],["stopTimeout","広告"],["set","Object.prototype.bgOverlay","noopFunc"],["set","Object.prototype.fixedContentPos","noopFunc"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopOnStack","document.oncontextmenu"],["stopOnStack","Object","/(?=^(?!.*(jquery|inlineScript)))/"],["stopScript","RegExp","googlebot"],["stopOnRead","sneakerGoogleTag"],["removeAttribute","onclick","[onclick=\"myFunction()\"]"],["stopOnRead","wccp_pro_iscontenteditable"],["stopTimeout","ad"],["answerFetch","ads"],["stopOnRead","googletag"],["removeText","script","btnHtml"],["fastTimeout","count"],["stopListener","mouseout","cookie"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["session","fs.adb.dis","1"],["replaceText","script","if(floovy()) {","if(false) {"],["stopOnRead","googletag.cmd"],["click",["[data-automation=\"continue-to-ads-btn\"]"],"","10000"],["stopInterval","devtoolsDetector"],["local","ad_blocker","false"],["stopEvalIf","debugger"],["stopOnRead","checkDevTools"],["removeText","script","ab927c49cf1b"],["set","adblock","2"],["removeText","script","adblock"],["removeText","script","disableselect"],["stopListener","load","ad-wrap"],["click",[".erc-existing-profile-onboarding-modal button[class^=\"modal-portal__close-button\"]"]],["replaceText","style","@media print"],["stopScript","RegExp","console"],["stopTimeout",".LoginSection"],["set","confirm","noopFunc"],["fastInterval","counter","1000","0.001"],["set","HTMLImageElement.prototype.onerror","undefined"],["stopOnRead","PieScriptConfig"],["local","adblockNotice","{\"dismissed\":true,\"impressionCount\":1}"],["stopScript","alert","location.href"],["stopListener","mousedown","function(t)"],["removeText","script","getComputedStyle"],["stopTimeout","ad_blocker_detector_modal"],["local","android-install-modal-skipped-until","9999999999999"],["removeClass","dragscroll"],["set","show_modal","noopFunc"],["removeAttribute","href","[href*=\"ad.adverticum.net\"]"],["cookie","FTR_Article_PageView","2","",""],["local","appDownloadPromptDismissedV3Ttl","{\"value\":\"99999999999999\",\"expiresAt\":99999999999999}"],["stopScript","document.addEventListener","preventDefault","/^data:text\\/javascript/"]],"sites":{"cinemablend.com":[0,956],"foxvalleyfoodie.com":[0],"listenonrepeat.com":[0],"readlightnovel.org":[0],"bgk.pl":[1],"cyberforum.de":[1],"technoalpin.com":[1],"funnelcockpit.com":[2],"werkenbijkruidvat.be":[3],"dj4events.fr":[4],"les-anges-gardiens.fr":[4],"lesjardinsinterieurs.com":[4],"nature-et-bois.fr":[4],"saubusse-thermes.com":[4],"systelia.fr":[4],"milestone66.hu":[5],"reformsziget.hu":[5],"figurepos.com":[6],"eco-toimistotarvikkeet.fi":[7],"hyte.com":[8],"seb.se":[9],"aegon.es":[10,11,12,32],"kocbayi.com.tr":[13],"forosupercontable.com":[14],"qrzcq.com":[15],"ebikelohr.de":[16],"dslbank.de":[17],"arera.it":[18],"opayweb.com":[19],"spline.design":[19],"dentmania.de":[20],"hanos.nl":[21],"wagner-tuning.com":[22,23,24,25],"bassolsenergia.com":[26],"karel.cz":[27,28,29],"mo-tools.cz":[27,28,29],"nutrimedium.com":[27,28,29],"openreach.com":[30],"snapchat.com":[31,39,43,44,259],"pickmypostcode.com":[33],"epenta.sk":[34,35],"keeb.supply":[36],"reclutamiento.defensa.gob.es":[37],"myrewardspoints.com":[38],"microcenter.com":[40],"viajesatodotren.com":[41],"agame.com":[42],"jetztspielen.de":[42],"jeux.fr":[42],"ryanair.com":[45,691],"readly.com":[46],"docs.apica.io":[47],"docs.eclipse.xyz":[47],"news.kenmei.co":[47],"hubspot.com":[48],"swissaccounting.org":[49],"blablacar.com.tr":[50],"crunchyroll.com":[51,465,939],"codex.online":[52],"mash.ru":[53],"cork.arccinema.ie":[54],"aqua-store.fr":[55],"monese.com":[56,58,59],"verumvinum.se":[57],"sportsstation.id":[60],"clipchamp.com":[61],"gdemoideti.ru":[61],"singkinderlieder.de":[62],"pccomponentes.com":[63],"ankersolix.com":[64],"leafly.com":[65,366],"digimobil.es":[66,86],"mydigi.digi.pt":[66,86],"kancelarskepotreby.net":[67,222,242],"dinamalar.com":[68],"wildthings.club":[69],"xledger.net":[70],"singaporeair.com":[71],"ticketingcine.fr":[72],"smartfilmbase.se":[73,85,277],"kupbilecik.de":[74,123],"dbschenkerarkas.com.tr":[75,76,247,334],"kvk.nl":[77,81,137],"anns.tw":[78],"countess.tw":[78],"faduobra.com":[78],"freshdays-shop.com":[78],"gartencenter-meier.ch":[79,80,219],"bonn.sitzung-online.de":[82],"elevator.de":[83],"erdbeerprofi.de":[83],"foryouehealth.de":[83],"holzkern.com":[83],"mtbmarket.de":[83],"novap.fr":[83],"okfurniture.co.za":[83],"atani.com":[84,179],"jn.fo":[87,264],"domeny.art.pl":[88],"bitso.com":[89],"ktchng.com":[90],"ige.ch":[91],"swaggystocks.com":[92],"cifraclub.com":[93],"poudouleveis.gr":[94,95,161],"kapoorwatch.com":[96],"la-grotta-solar.es":[97,98,99,100],"prodyna.com":[101,183,184,185],"101internet.ru":[102],"northumbriasport.com":[103],"aspock.com":[104],"focusonreproduction.eu":[104],"napos.cz":[104],"pirmediat.fi":[104],"gansel-rechtsanwaelte.de":[105],"sander-apotheken.de":[106],"fz-juelich.de":[107],"myriadicity.net":[107],"sudoku.coach":[108],"bettertires.com":[109],"hoesjesdirect.nl":[110],"luvly.care":[111],"wko.at":[111],"nadia.gov.gr":[112],"rega.ch":[113],"lc.paragon-software.com":[114],"hygieniapassit.info":[115],"5asec.ch":[116],"caf.fr":[116,578],"rockpoint.sk":[117],"snowboardel.es":[117],"proex2000.cz":[118],"lilcat.com":[119],"bajuwarenhof.de":[120],"dndbeyond.com":[121],"psbank.ru":[122],"tunnelmb.net":[124],"balance-fahrradladen.de":[125],"der-schweighofer.de":[125],"gerho.it":[125,272],"hela-shop.eu":[125],"riapsport.de":[125],"shop.almawin.de":[125,253,254,288],"vivande.de":[125],"wohlleben-sports.de":[125],"sugi-net.jp":[126],"optimism.io":[127],"gryphline.com":[128],"ford.de":[129],"ford.no":[129],"pricehubble.com":[130],"instantoffices.com":[131],"paf.se":[131],"app.filen.io":[132,455],"seacom.co.za":[133],"seacom.com":[133],"redro.pl":[134],"search.upright-music.dk":[135],"pervyi-tv.online":[136],"ilmotorsport.de":[138],"nationalholidays.com":[139],"showtv.com.tr":[140],"tise.com":[141],"exclusivevip.gr":[142],"mikroutsikos.gr":[142],"sunshine.gr":[142],"valuexh.life":[143,925],"folimage.fr":[144,162],"foto-gregor.de":[145],"pixers.com.tr":[146,156,177],"freeletics.com":[147],"tullingecupen.se":[147],"ouderenfonds.nl":[148],"fydeos.io":[149,351],"opengraph.xyz":[150],"nettyworth.io":[151],"polizei-beratung.de":[151,252],"guard.io":[152],"avito.ru":[153],"stiegeler.com":[154],"ifortuna.sk":[155,234,266],"dailymotion.com":[157,410,411],"samsungsds.com":[158],"levi.pt":[159],"sororedit.com":[160],"theateramrand.de":[163],"hot.si":[164,243,244,245],"randivonal.hu":[165],"blista.de":[166,168],"bgs-shop.de":[167],"ehealth.gov.gr":[169],"chromeindustries.com":[170],"md-store.de":[170],"tannheimertal.com":[170],"thinktankphoto.com":[171],"grants.at":[172],"rameder.de":[173],"pzw.org.pl":[174],"secrid.com":[175],"salzer.at":[176],"galaxykayaks.ro":[178],"chocolateemporium.com":[180],"turboimagehost.com":[181],"twenga.fr":[182],"twenga.pl":[182],"biegnaszczyt.pl":[186],"careers.cloud.com":[187],"webtrack.dhlglobalmail.com":[188],"xxxcams.com.es":[189],"octopus.energy":[190],"dasfutterhaus.at":[191,644],"event.educathai.com":[192],"bien.no":[193,194],"udi-immo.com":[195],"onderwijsvacaturebank.nl":[196],"liisakoski.com":[197],"bikepro.de":[198],"hexen-werkstatt.shop":[198],"holland-shop.com":[198],"ymere.nl":[199],"gmx.fr":[200],"feature.fm":[201],"datahub.hku.hk":[202,203],"popcornflix.com":[204],"legalteam.hu":[205],"quebueno.es":[206],"agenziavista.it":[207],"sam.si":[208,209,216],"wewantjusticedao.org":[210],"auth.kontur.ru":[211],"twomates.de":[212],"meiosepublicidade.pt":[213,214],"xn--lkylen-vxa.se":[215],"xfree.com":[217],"autohaus-diefenbach.de":[218],"ford-arndt-goerlitz.de":[218],"ford-hommert-coburg.de":[218],"ford-jungmann-wuppertal.de":[218],"ford-kohlhoff-mannheim.de":[218],"renault-hoffmann-niedernhausen.de":[218,671,672],"notdiamond.ai":[220],"hitech-gamer.com":[221],"noriel.ro":[223],"falabella.com":[224],"microlinkpc.com":[225,231],"xxxshemaleporn.com":[226,265],"grizly.hu":[227],"grizly.ro":[227],"kyoceradocumentsolutions.it":[228,396,397],"kyoceradocumentsolutions.mx":[228,396,397],"kyoceradocumentsolutions.ru":[228,396,397],"moidom.citylink.pro":[229],"mustijamirri.fi":[230,664],"musti.no":[232,664],"rudalle.ru":[233],"adidas.co.kr":[235],"adidas.sk":[235],"nio.com":[236],"chatgpt.com":[237,238],"moebel-mahler-siebenlehn.de":[239,240],"electronoobs.com":[241],"genomicpress.kglmeridian.com":[246],"brettspiel-angebote.de":[248,263],"flagma.by":[249],"scheidegger.nl":[250],"fincaparera.com":[251],"miceportal.com":[255],"schwanger-in-bayern.de":[256],"braunau.at":[257],"bzgsaltenschlern.it":[257],"jenbach.at":[257],"niederdorf.eu":[257],"racines.eu":[257],"sand-in-taufers.com":[257],"stlorenzen.eu":[257],"stmp.it":[257],"ostrzegamy.online":[258],"swisscard.ch":[260],"7-eleven.com":[261],"shareloft.com":[262],"posterstore.dk":[267],"posterstore.kr":[267],"developer.nintendo.com":[268,274],"dexterdaily.com":[269],"tenstorrent.com":[270],"stroga-festival.de":[271],"tp-link.com":[273],"diffus.de":[275],"rule34.paheal.net":[276],"eatsalad.com":[278],"istore.co.za":[279],"gasspisen.se":[280],"sseriga.edu":[281,282],"valamis.com":[283,284,285],"vetzoo.se":[286],"calendardate.com":[287],"shopbuddies.fr":[289,290],"waitrose.com":[291,292],"hostfly.by":[293],"yesstyle.com":[294],"baur.eu":[295],"automationafrica.co.za":[296],"bomdia.eu":[296],"brusselshealthnetwork.be":[296],"clausnehring.com":[296],"dublinhealthscreening.ie":[296],"espacocasa.com":[296],"natureatblog.com":[296],"nomanssky.com":[296],"safehaven.io":[296],"serverprofis.de":[296],"steamdeckhq.com":[296,297,298,299,300,301],"uvetgbt.com":[296],"worldcupchampionships.com":[296],"xymogen-sa.co.za":[296],"manuals.annafreud.org":[302],"akkushop-turkiye.com.tr":[303],"applecinemas.com":[304],"alfa.com.ec":[305],"rts.com.ec":[305],"tropicalida.com.ec":[305],"fvd.nl":[306],"isolarcloud.com":[307],"isolarcloud.eu":[307],"twgtea.com":[308],"vogelsbergkreis.de":[309,310,311,312],"14.ru":[313],"161.ru":[313],"173.ru":[313],"26.ru":[313],"45.ru":[313],"51.ru":[313],"63.ru":[313],"fontanka.ru":[313],"sochi1.ru":[313],"eschuhe.de":[314,572],"tattoodo.com":[315,316],"akasha.org":[317],"massaschadeconsument.nl":[318],"hospihousing.com":[319],"byfood.com":[320],"etelecinema.hu":[321],"receptagemini.pl":[322],"rozklady.bielsko.pl":[323],"gptgirlfriend.online":[324],"emergetools.com":[325],"atlas.workland.com":[326],"skynet.certik.com":[327],"cryptofalka.hu":[328],"turbo.ai":[328],"opmaatzagen.nl":[329],"plente.com":[330],"rightsize.dk":[331],"luel.ai":[332],"granola.ai":[333],"haleon-gebro.at":[335,336],"alohafromdeer.com":[337],"photo.codes":[338],"kundenportal.harzenergie.de":[339],"novaventa.com":[340],"bazaartracker.com":[341],"polypane.app":[342],"geizhals.eu":[343],"duckduckgo.com":[344,947],"zave.it":[345],"gronkh.tv":[346],"daraz.com":[347],"baseblocks.tenereteam.com":[348],"ishoppurium.com":[349],"fiyat.mercedes-benz.com.tr":[350],"fydeos.com":[351],"komdigi.go.id":[352],"kroger.com":[353],"home.shortcutssoftware.com":[354],"cape.co":[355],"store.toogoodtogo.com":[356,357],"metamask.io":[358],"nhnieuws.nl":[359,360,361],"salex.md":[362],"taketaketake.com":[363],"arweave.org":[364],"format.bike":[365],"subscribercounter.com":[367],"zora.co":[368],"brightonandhovealbion.com":[369],"cattime.com":[370],"scholpp.es":[371],"klinger.fi":[372],"portea.fr":[372],"weetabix-arabia.com":[372],"emmi.com":[373],"emmilangnau.ch":[374],"emmi-luzerner.ch":[375],"puzzleyou.sk":[376],"conotoxia.com":[377],"larsbengtsson.se":[378,379,380],"eurogamer.es":[381,382,466,467,468,469],"stickypassword.com":[383,384,385],"bomagasinet.dk":[386],"jobs.cz":[386],"panwybierak.pl":[386],"prace.cz":[386,611],"vesely-drak.cz":[386],"autobedrijfnaessens.be":[387,388,389],"saos.org.pl":[390,391],"art-harder.de":[392],"golfschwung.com":[392],"getaawp.com":[393,395],"minaprotocol.com":[394],"accace.sk":[395],"afi-ipl.org":[395],"angelmagazin.de":[395],"animalwebcams.net":[395],"automatiksysteme.com":[395],"babiceurican.cz":[395],"blindbild.com":[395],"carbon.ag":[395],"classic-emaille.de":[395],"cloudiway.com":[395],"cocktailsworld.net":[395],"der-windows-papst.de":[395],"efg-passau.de":[395],"energiemetropole-leipzig.de":[395],"erbsenprinzessin.com":[395],"estudio-nous.com":[395],"fasteninfos.de":[395],"feuerhexen.de":[395],"flow-in-yoga.de":[395],"fschemie-goettingen.de":[395],"gosch.de":[395],"htvb.org":[395],"hundewelpe.de":[395],"hundgemacht.net":[395],"iqskitchen.de":[395],"karlhoeffkes.de":[395],"kiyoua-news.de":[395],"knauer-galabau.de":[395],"lacasadavantialsole.org":[395],"lang-ag.com":[395],"lemarit.com":[395],"lightcon.com":[395],"locandazita.com":[395],"luegeten.ch":[395],"m-m-m.de":[395],"mack-design.com":[395],"madame-lenormand.de":[395],"mannschaft.com":[395],"miriamkreativ.de":[395],"music-service-geiger.de":[395],"nachbelichtet.com":[395],"narrwalla.de":[395],"neumarkt-egna.it":[395],"osmc.de":[395],"patria.net":[395],"pentadoc-radar.com":[395],"reisekontakte.at":[395],"savvista.com":[395],"schreiners-it.de":[395],"smiley.blue":[395],"sonderversum.com":[395],"sv-langenfeld.de":[395],"tango-flores.de":[395],"tourismus-uckermark.de":[395],"webtimiser.de":[395],"weimar-touristinformation.de":[395],"welte-glasuren.com":[395],"zertificon.com":[395],"zouboulis.com":[395],"sourceforge.net":[398],"urjalansanomat.fi":[399,400,401],"flynorse.com":[402],"valostore.no":[403],"monkey47.com":[404],"pohl-immobilien.it":[405],"troyer.it":[405],"gemini.google.com":[406],"facebook.com":[407],"heise.de":[408],"forbes.com":[409,483],"pizzafan.gr":[412],"dlnews.com":[413],"nytimes.com":[414,533,841,842],"komoot.com":[415],"krasa.cz":[416,417],"ontinet.com":[418],"launer.com":[419],"1001hry.cz":[420,477,478],"gamespot.com":[420,463],"isladejuegos.com":[420,477,478],"pushsquare.com":[420,465,470,471,848],"zoom.us":[420,489,490],"libero.it":[421],"lastmile.lt":[422,430],"education.lego.com":[423],"lego.com":[424,425,439],"veriff.com":[426,427,428],"monkeytype.com":[429],"kotaku.com":[431,432],"fotografiska.com":[433],"hatch.co":[434],"ilovefreegle.org":[435,436,600],"blick.ch":[437,438,465],"everyeye.it":[438,446,741],"maxi.ca":[438,496],"realcanadiansuperstore.ca":[438,496],"obi.ch":[440],"ai.meta.com":[441],"aimigo.coach":[442],"gymglish.com":[442],"siivous.fi":[443],"hus.fi":[444],"filehippo.pl":[445],"auto-onderdelen24.nl":[447,448],"autoalkatreszonline24.hu":[447,448],"czesciauto24.pl":[447,448],"pkwteile.ch":[447,448],"iteraplay.com":[449],"tietokonekauppa.fi":[450],"lpi.org":[451],"admind-ai.com":[452],"clubic.com":[453,517],"filen.io":[454],"satualumni.itb.ac.id":[456],"vodafone.pt":[457],"autoritedelaconcurrence.fr":[458],"carrieres.groupegalerieslafayette.com":[458],"otakuthon.com":[459],"gearnews.com":[460],"hoerbert.com":[460],"evaair.com":[461,462],"mollyladies.de":[464],"zierlicheladies.de":[464],"buienradar.be":[465],"rugbypass.com":[465],"southparkstudios.com":[465,581],"wizzair.com":[465],"eurogamer.nl":[466,467,468,469],"gamesindustry.biz":[466,467],"call-a-pizza.de":[472],"ohra.nl":[473],"corriere.it":[474],"noctua.at":[475],"breitbart.com":[476],"stergioufamily.gr":[479],"plastiflora.pl":[480],"salonydenon.pl":[480],"makemytrip.com":[481],"sosfanta.com":[482],"beursonline.nl":[484],"dailybuzz.nl":[484],"saunierduval.at":[485],"group.vattenfall.com":[486],"3sat.de":[487,488,688],"o2.fr":[491],"seloger.com":[491],"societe.com":[491],"flip.gr":[492],"andersiahotel.pl":[493],"nutri-plus.de":[494],"timesunion.com":[495],"cloud.google.com":[497],"huffingtonpost.fr":[498],"seb.lv":[499],"rtvdrenthe.nl":[500],"stilord.com":[501],"onlia.ca":[502],"transferxl.com":[503],"cmp-sp.tagesspiegel.de":[504],"cmp2.freiepresse.de":[504],"sazkamobil.cz":[505],"scotsman.com":[506],"burnleyexpress.net":[506],"auto.nl":[507],"eurocard.com":[508],"tlkhorgaszaruhaz.hu":[509],"s-pankki.fi":[510],"bayer04.de":[510],"fitnessfirst.de":[510],"mapillary.com":[511],"t-online.de":[512],"bt.no":[513],"ansa.it":[514],"internazionale.it":[514],"lastampa.it":[514],"privacy.menshealth.de":[515],"consent.desired.de":[515],"barometern.se":[516],"atresmedia.com":[516],"bemad.es":[516],"bonniernews.se":[516],"courrier-picard.fr":[516],"cuatro.com":[516],"distrifood.nl":[516],"dnevnik.hr":[516],"dvhn.nl":[516],"elcorreo.com":[516],"eldesmarque.com":[516],"elperiodico.com":[516],"melodia-fm.com":[516],"naszemiasto.pl":[516],"nationalgeographic.com.es":[516],"okdiario.com":[516],"profil.at":[516],"public.fr":[516],"rfi.fr":[516],"sensacine.com":[516],"laprovincia.es":[517],"bienpublic.com":[517],"lesechos.fr":[517,554],"marianne.net":[517,552],"jaysjournal.com":[517],"turvakauppa.com":[518],"utwente.nl":[519],"103.by":[520],"uliege.be":[521],"futbolfantasy.com":[522],"starhotels.com":[523],"vidal.fr":[524],"4fansites.de":[525],"infranken.de":[525],"tirolerjobs.at":[526],"doordash.com":[527,957],"tempo.pt":[528],"florence.com.tr":[529],"szlz.de":[530],"schindelhauerbikes.com":[531],"fletcherhotelscheveningen.nl":[532],"prospre.io":[534],"joinrs.com":[535],"berlin-live.de":[536],"thueringen24.de":[536],"pdfupload.io":[537],"booking.com":[538],"ceskatelevize.cz":[538],"de.vanguard":[538],"fello.se":[538],"nintendo.com":[538],"questdiagnostics.com":[538],"rockstargames.com":[538],"spiele.heise.de":[538],"theepochtimes.com":[538,893],"nowtv.com.tr":[538],"tradersunion.com":[539],"nizke-napeti.cz.abb.com":[540],"lovo.ai":[541],"cmp.heise.de":[542,543],"sportamore.com":[544],"crumblcookies.com":[545],"privacy.topreality.sk":[546],"privacy.autobazar.eu":[546],"krungsrifinnovate.com":[547,548,555],"adnkronos.com":[549,550],"einthusan.tv":[549,550,820],"youcat.org":[551],"edreams.it":[552],"egora.fr":[552],"festo.com":[552],"francemediasmonde.com":[552],"vistaalegre.com":[552],"tribecawine.com":[553],"energie-aanbiedingen.com":[556],"baseendpoint.urbia.de":[557],"golem.de":[557],"consent.t-online.de":[557],"consent2.express.de":[557],"outdooractive.com":[558],"cookist.it":[559],"lexplain.it":[559],"gmx.net":[560,896],"err.ee":[561],"internetaptieka.lv":[562,563],"spcmp.crosswordsolver.com":[564],"ecco.com":[565],"reserved.com":[566],"metro.sk":[567],"metro-cc.ru":[568],"balay.es":[569],"dafy-moto.com":[570],"akkushop.de":[571],"ecipele.hr":[572],"eobuv.cz":[573,574],"swedbank.ee":[575],"arcadiafinance.co.za":[576],"zitekick.dk":[577],"vola.fr":[579],"erli.pl":[580],"atida.fr":[582],"vestel.es":[583],"clairejoster.com":[584],"erstecardclub.hr":[585],"ing.pl":[586,587,588],"resy.com":[589],"services.totalenergies.fr":[590],"malerblatt-medienservice.de":[591],"architekturbuch.de":[591],"medienservice-holz.de":[591],"casius.nl":[592],"vakgaragevannunen.nl":[593],"envafors.dk":[594],"roli.com":[595],"wu.ac.at":[596],"trexanchemicals.com":[596],"portalprzedszkolny.pl":[597],"nebius.com":[598],"transparency.meta.com":[599],"sinsay.com":[601,602],"stockholmresilience.org":[603],"cesukoncertzale.lv":[604],"icvs2023.conf.tuwien.ac.at":[605],"lilliputpress.ie":[606],"landshut.de":[607],"desitek.dk":[608],"serienjunkies.de":[609],"clickskeks.at":[610],"wittmann-group.com":[610],"suncalc.org":[612,613],"canyon.com":[614,615,616],"panzerfux.de":[617],"store.godox.pl":[618],"vikoberallebiler.dk":[619,620],"noicompriamoauto.it":[619,620],"auto-doc.fr":[621],"autoalkatreszek24.hu":[621,949],"besteonderdelen.nl":[621,949],"titancoop.sm":[622],"fllifranchini.com":[622],"gies.sm":[622],"superwatchman.com":[623],"eam-netz.de":[624],"reliablecontrols.com":[625],"envirodesign.eu":[626],"doprava-usti.cz":[626],"dolin.eu":[626],"egrus.cz":[626],"omnibooks.cz":[626],"domaciobuv.com":[626],"jirislezak.cz":[626],"mirdacars.cz":[626],"vestax.net":[626],"wohnen-im-alter.de":[627],"herrvoneden.com":[628],"golfbreaks.com":[629],"unisg.ch":[630],"paulaschoice.nl":[631],"beobank.be":[632,633,634,635],"dpdgroup.com":[636],"arktis.de":[637],"consent.dailymotion.com":[638],"laposte.fr":[638],"consent-manager.thenextweb.com":[639],"karkkainen.com":[640],"elmleblanc-optibox.fr":[641],"intersport.com.cy":[642],"jpg.fr":[643],"transgourmet.de":[644],"bta.ee":[645],"vinmonopolet.no":[646],"atomichub.io":[647],"dragnsurvey.com":[648],"allendesignsstudio.com":[649],"miumiu.com":[650],"blogs.pcsoft.fr":[651],"smileypack.de":[652,653],"kais-caravan.dk":[654],"dancamper.dk":[654],"e-kruk.pl":[655],"fdm-travel.dk":[656],"velliv.dk":[656],"costautoricambi.com":[657],"lotto.it":[657],"surnamedb.com":[658,659],"thebathcollection.com":[660],"karenmillen.com":[661,662],"betterhomes.de":[663],"sourcepoint.theguardian.com":[665,709],"residentportal.com":[666],"cybersim.de":[667],"sim24.de":[667],"roshtein.com":[668],"puravita.ch":[669],"programmes.uliege.be":[670],"maisonmargiela.com":[673],"dragonflyshipping.ca":[674],"outdooradventure.dk":[675],"lezhinus.com":[676],"ulricehamnssparbank.se":[677],"sparbankengotland.se":[677],"ltvsparbank.se":[677],"lekebergssparbank.se":[677],"laholmssparbank.se":[677],"ivetoftasparbank.se":[677],"sparbankenskane.se":[677],"sparbankenlidkoping.se":[677],"haradssparbanken.se":[677],"fryksdalenssparbank.se":[677],"masku.com":[678],"censhare.com":[679],"beatsperminuteonline.com":[680],"aachener-zeitung.de":[681],"ledocom.cz":[682],"lamagnalonga.org":[682],"gymnosport.com":[682],"easyhomes.com.es":[682],"congresoscostadelsol.com":[682],"acaluca.org":[682],"bio-cord.es":[682],"brendanoharamp.scot":[682],"caytas.com.tr":[682],"centropolisportivomassari.it":[682],"cervosgrup.com":[682],"euroenvio.com":[682],"goia.org.pl":[682],"helitecnics.com":[682],"ict-project.it":[682],"routershop.nl":[683],"banja-tellig.de":[684],"lequipe.fr":[685,750],"sex.com":[686],"gala.fr":[687],"fbto.nl":[689],"hs-kempten.de":[690],"ku.de":[690],"inyova.ch":[692],"winparts.nl":[693],"chronext.nl":[694],"univie.ac.at":[695],"lucidchart.com":[696],"scribd.com":[696,876],"jockenhoefer.de":[697],"hellowork.com":[698,699],"archiveofourown.org":[700],"tryterra.co":[701],"citydack.se":[702],"dt.mef.gov.it":[703],"ziegert-group.com":[704],"on24.fi":[705],"b-s.de":[706],"h1key-official.com":[707],"wilfa.com":[708],"www.theguardian.com":[710,711],"meta.com":[712],"sas.dk":[713,714,715,716],"dukh.dk":[717],"ya.ru":[718],"money.pl":[719,720,721,722],"open.fm":[719,720,721,722],"gadzetomania.pl":[719,720,721,722],"nerwica.com":[719,720,721,722],"o2.pl":[719,720,721,722],"pudelek.pl":[719,720,721,722],"historiapoznania.pl":[720,721,722],"nowyosobowy.pl":[720,721,722],"zuiderzeemuseum.nl":[723],"halvathinnat.com":[724],"cloud.samsungsds.com":[725],"spk-schaumburg.de":[726],"comdirect.de":[727],"bodenseebank.de":[728],"die-vrbank.de":[728],"echterdinger-bank.de":[728],"elvb.de":[728],"hagnauer-volksbank.de":[728],"levo-bank.de":[728],"myvoba.com":[728],"raiba-bobingen.de":[728],"raiba-hoechberg.de":[728],"raiba-kaarst.de":[728],"raiba-kms.de":[728],"raiba-rhh.de":[728],"raiba-westhausen.de":[728],"raibawesermarschsued.de":[728],"raiffeisenbank-eifel.de":[728],"raiffeisenbank-maitis.de":[728],"rb-chamer-land.de":[728],"rb-dreifranken.de":[728],"rb-fuldaerland.de":[728],"rb-grabfeld.de":[728],"rb-gymnich.de":[728],"rb-holzkirchen-otterfing.de":[728],"rb-lala.de":[728],"rb-mn.de":[728],"rb-parkstetten.de":[728],"rb-rattiszell-konzell.de":[728],"rb-thannhausen.de":[728],"rb-wald.de":[728],"rb-wl.de":[728],"rbobermain.de":[728],"rbsum.de":[728],"vb-bochumwitten.de":[728],"vb-elsen-wewer-borchen.de":[728],"vb-jerichower-land.de":[728],"vb-schermbeck.de":[728],"vb-ue-saw.de":[728],"vbbremennord.de":[728],"vbdessau.de":[728],"vbleos.de":[728],"vblh.de":[728],"vbloeningen.de":[728],"vbstendal.de":[728],"verbundvolksbank-owl.de":[728],"vobarl.de":[728],"vobda.de":[728],"volksbank-hamm.de":[728],"volksbank-mit-herz.de":[728],"volksbank-mittweida.de":[728],"volksbank-niedersachsen-mitte.de":[728],"volksbank-nottuln.de":[728],"volksbank-rhede.de":[728],"volksbanking.de":[728],"vr-bank-freudenberg-niederfischbach.de":[728],"vr-bank-mittelsachsen.de":[728],"vr-mfr.de":[728],"vr-nopf.de":[728],"vr-obm.de":[728],"vr-sl-mh.de":[728],"vrbank-altenburgerland.de":[728],"vrbank-brs.de":[728],"vrbank-ihn.de":[728],"vrbank-lb.de":[728],"vrbank-ostalb.de":[728],"vrbankgl.de":[728],"vrbanksn.de":[728],"vrbk.de":[728],"vrdo.de":[728],"wvb.de":[728],"psd-berlin-brandenburg.de":[728],"myprivacy.dpgmedia.nl":[729,730],"migros.com.tr":[731,732],"exxen.com":[733],"destekmerkezi.vestel.com.tr":[734],"mrcrayfish.com":[735],"cbsnews.com":[736],"southparkstudios.nu":[737],"stremio-addons.net":[738],"clave.gob.es":[739],"oeq.org":[740],"vcg.de":[742],"aetv.com":[743],"kuntarekry.fi":[744],"dackleader.se":[745],"dilosi.services.gov.gr":[746],"weddingbee.com":[747],"abcya.com":[748],"01net.com":[749],"visualcrossing.com":[751],"groupsumi.fi":[752],"www-daftarharga.blogspot.com":[753,758],"starbene.it":[753,779],"lataifas.ro":[753,782,783],"myoplay.club":[753],"divineyogaschool.blogspot.com":[753],"secondlifetranslations.com":[753,803,804,805,806,807,903],"reborntrans.com":[753,803,804,805,806,807],"tinyppt.com":[753,765,766],"mtbtutoriales.com":[753,863],"hebrew4christians.com":[753,865,866],"tfp.is":[753],"mt-milcom.blogspot.com":[753,784],"freerapidleechlist.blogspot.com":[753],"lalawin.com":[753,883],"bumigemilang.com":[753,892],"cdramalove.com":[753],"musicallyvideos.com":[753],"rightnonel.com":[754,761,762],"flashplayer.org.ua":[754,761,764],"feel-the-darkness.rocks":[754,761,762],"genesistls.com":[755,767],"viatasisanatate.com":[756,772],"ncertsolutions.guru":[756,772],"ananda-yoga.ro":[756,772],"infodifesa.it":[756,772],"kicknews.today":[756,772],"sharktankblog.com":[757,772,884,918],"elitepvpers.com":[759,760],"canale.live":[761],"mimaletadepeliculas.blogspot.com":[761,784],"wjx.cn":[761,763,901],"69translations.blogspot.com":[762,763,791],"techieway.blogspot.com":[763],"my-code4you.blogspot.com":[764],"yusepjaelani.blogspot.com":[764],"polagriparts.pl":[764,895],"karsaz-law.com":[765,796,905,940],"appd.at":[766,781],"utorrentgamesps2.blogspot.com":[767,778],"vinaurl.blogspot.com":[767,786,787],"librospreuniversitariospdf.blogspot.com":[767,770,784,875,933],"teachoo.com":[768],"sat-charts.eu":[769],"meteo.org.pl":[769],"suedkurier.de":[769],"sekai-kabuka.com":[769],"javbest.xyz":[770],"javgrab.com":[770],"safetxt.net":[770],"10000recipe.com":[770],"30sensualizeexpression.com":[771,774],"toxitabellaeatrebates306.com":[771,774],"tiktok.com":[771],"vinstartheme.com":[771,813],"marksandspencer.com":[773],"digital.lasegunda.com":[773],"asia2tv.com":[773],"duracell.de":[773],"peliculas24.me":[773,796],"do7go.com":[773,799],"doply.net":[773,799],"festival-cannes.com":[773],"citroen.pl":[773,894],"gaminplay.com":[773],"4media.com":[773],"dicasdevalor.net":[773],"blitzrechner.de":[775],"yuque.com":[775],"explore.com":[775],"foodrepublic.com":[775],"mimaletamusical.blogspot.com":[776],"downloadtutorials.net":[777,870],"singingdalong.blogspot.com":[780,797],"dailynews.us.com":[784],"zeeebatch.blogspot.com":[785],"wasserstoff-leitprojekte.de":[788],"tecmundo.net":[789],"loveplay123.com":[790],"gats.io":[792],"bikesell.co.kr":[792],"ohli365.vip":[793],"enjoytaiwan.co.kr":[793],"web.facebook.com":[794],"www.facebook.com":[794,795],"resourcepack.net":[796,826],"ntuplay.xyz":[798],"justswallows.net":[799],"telenovelas-turcas.com.es":[799,811],"nsfwzone.xyz":[800],"qidian.com":[801],"nicekkk.com":[802],"tips97tech.blogspot.com":[802],"audiologyresearch.org":[808],"pancreas.ro":[809],"racevpn.com":[809],"mangareader.to":[810],"vtube.network":[812],"mskmangaz.blogspot.com":[814],"v6embed.xyz":[815,816],"ymovies.vip":[817],"aniwatchtv.to":[817],"maxedtech.com":[818,871],"mineskin.org":[819],"2mnews.ro":[821],"adevarurisecrete.com":[821],"popcornmovies.io":[822,823,824,825],"daya-jewelry.com":[827],"esscctv.com":[828],"rocklyric.jp":[829,830],"j-lyric.net":[831,832],"kashiland.jp":[833],"euroball.ru":[834],"ontivi.net":[834],"telik.live":[834],"tivix.co":[834],"tvline.live":[834],"vibuxer.com":[834],"fiio.com":[835],"tools.jabrek.net":[836],"sporttotal.tv":[837,945],"lofi-prodigy.com":[838],"fujirumors.com":[839],"inquirer.com":[839],"onlineradiobox.com":[839],"tapology.com":[839],"time.is":[839],"tracklock.gg":[839],"tvpassport.com":[839],"punto-informatico.it":[840],"columbiaspectator.com":[843],"mediafire.com":[844],"searchenginewatch.com":[845],"b4usa.com":[846],"webcodegeeks.com":[847],"protest.eu":[849],"opedge.com":[850],"ultimate-bravery.net":[850],"pokemonforever.com":[851],"siliconinvestor.com":[852],"howjsay.com":[853],"insurance-corporate.blogspot.com":[854],"radioony.fm":[855],"cmjornal.pt":[856],"funnyordie.com":[857],"mmamania.com":[857],"racked.com":[857],"athletic.net":[858],"chimica-online.it":[859],"lifo.gr":[860],"livescience.com":[861,956],"creativebloq.com":[861,956],"bitblokes.de":[862],"nfltraderumors.co":[864],"japan-academy-prize.jp":[867],"keybr.com":[868],"trojmiasto.pl":[869],"miniminiplus.pl":[872],"infoplease.com":[873],"metropoliaztm.pl":[874],"kamerabudaya.com":[877],"mimikama.org":[878],"langweiledich.net":[878],"fxstreet.com":[879],"lokercirebon.com":[880],"visaonoticias.com":[881],"iphonecake.com":[882],"audiostereo.pl":[885],"guides4gamers.com":[886],"sovetromantica.com":[887],"tutoganga.blogspot.com":[888],"allsmo.com":[889],"gmarket.co.kr":[890,897],"zerohedge.com":[891],"lowkeytech.com":[898],"techsini.com":[899],"yamibo.com":[900],"epn.bz":[902],"wenku.baidu.com":[904],"linkmate.xyz":[906],"coolwallpapers.me":[907],"fnbrjp.com":[908],"ggwash.org":[909,910],"swtorlogs.com":[911],"azcentral.com":[912],"burlingtonfreepress.com":[912],"caller.com":[912],"cantondailyledger.com":[912],"chillicothegazette.com":[912],"currentargus.com":[912],"delmarvanow.com":[912],"desmoinesregister.com":[912],"eveningtribune.com":[912],"examiner-enterprise.com":[912],"gastongazette.com":[912],"jacksonsun.com":[912],"milforddailynews.com":[912],"newbernsj.com":[912],"news-journalonline.com":[912],"portclintonnewsherald.com":[912],"postcrescent.com":[912],"press-citizen.com":[912],"pressconnects.com":[912],"ruidosonews.com":[912],"sj-r.com":[912],"starcourier.com":[912],"sturgisjournal.com":[912],"theadvertiser.com":[912],"theleafchronicle.com":[912],"thenews-messenger.com":[912],"thenewsstar.com":[912],"vcstar.com":[912],"jamilacuisine.ro":[913,914],"memoryhackers.org":[915],"sneakernews.com":[916],"myfreemp3juices.cc":[917],"ikorektor.pl":[919],"mcskinhistory.com":[920],"harvardmagazine.com":[921],"gnome-look.org":[922,923],"linux-apps.com":[922,923],"oreilly.com":[924],"seexh.com":[925],"xhbranch5.com":[925],"xhplanet2.com":[925],"getemoji.com":[926],"heidisql.com":[927],"pagesix.com":[928],"moovitapp.com":[929],"vidstreaming.xyz":[930],"scenexe.io":[931],"movie-web.app":[932],"puzzle-shakashaka.com":[934],"vnexpress.net":[935],"xanimu.com":[936],"cosxplay.com":[936],"noicetranslations.blogspot.com":[937],"timeanddate.de":[938],"timeanddate.no":[938],"veev.to":[941],"openanesthesia.org":[942],"jio.pftv.ws":[943],"wallpapercat.com":[944],"labreakfastburrito.com":[946],"zeustranslations.blogspot.com":[948],"bangkokpost.com":[950],"qrcode.best":[951],"ficbook.net":[952],"nichepcgamer.com":[953],"arcanum.com":[954],"mindmegette.hu":[955],"theweek.com":[956],"whattowatch.com":[956],"cografyahocasi.com":[958]},"not":{"app.filen.io":[454]}});
