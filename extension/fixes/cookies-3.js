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
})({"fixes":[["click",["button[data-test-id=\"reject-button\"]"],"","500"],["click",["[role=\"dialog\"]:has([href=\"https://www.facebook.com/policies/cookies/\"]) [aria-hidden=\"true\"] + [aria-label][tabindex=\"0\"]"],"","1000"],["click",["button.sp_choice_type_11"]],["click",["button[aria-label=\"Accept All\"]"],"","1000"],["cookie","consentUUID","4828f4be-a6c6-46d4-b46a-5a812a8c0f81_35"],["cookie","dm-euconsent-v2","CQEXy8AQEXy8ABpAIAENAtEgAAAAAEPgAAqIAABBqALMNCogD7IkJCLQMIoEAKgrCAigQAAAAkDRAQAmDAp2BgEusJEAIAUAAwQAgABRkACAAASABCIAJACgQAAQCBQAAgAACAQAMDAAGAC0EAgABAdAhTAggUCwASMyIhTAhCgSCAlsoEEgCBBXCEIs8CCAREwUAAAJABWAAICwWAxJICViQQJcQbQAAEACAQQgVCKTowBDAmbLVXiibRlaQFoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAIAA.YAAACfwAAAAA"],["cookie","pfUserCookPolicy","12562660:1"],["local","dlnews:settings","{\"state\":{\"cookiesConsent\":{\"marketing\":false,\"analytical\":false},\"chartsOptions\":[{\"id\":\"defi-tvl\"},{\"id\":\"top-protocol\"},{\"id\":\"dexs-volume\"},{\"id\":\"chains-tvl-pie\"}],\"isPriceFeedPaused\":false,\"showSubscriptionModal\":false},\"version\":2}"],["click",["button.fides-reject-all-button"],"","500"],["local","komoot_gdpr_data","{\"requestDone\":true,\"technicalAcceptedTrackers\":[],\"analyticsAcceptedTrackers\":[],\"profilingAcceptedTrackers\":[],\"lastAcceptedVersion\":1}"],["local","gdpr-done","true"],["local","cookiesSettings","{\"remarketing\":false,\"personalisation\":false,\"statistics\":false}"],["cookie","website_cookies_bar","{\"required\": true, \"optional\": false}"],["cookie","cookie_consent","100","1year"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["cookie","__consent","%5B%22required%22%5D","",""],["cookie","LEGO_COOKIE_SETTINGS","{\"preferences\":[{\"key\":\"necessary\",\"value\":true},{\"key\":\"analytics\",\"value\":false},{\"key\":\"legomarketing\",\"value\":false},{\"key\":\"thirdparty\",\"value\":false}]}"],["cookie","LEGO_COOKIE_SETTINGS","{\"preferences\":[{\"key\":\"analytics\",\"value\":false},{\"key\":\"legomarketing\",\"value\":false},{\"key\":\"necessary\",\"value\":true},{\"key\":\"thirdparty\",\"value\":false}]}"],["cookie","LEGO_OPT_OUT_SETTINGS","{\"preferences\":[{\"key\":\"doNotAdvertiseBasedOnMyPersonalData\",\"value\":true}]}"],["cookie","veriff_cookie_consent_completed","true","",""],["cookie","veriff_cookie_consent","%7B%22performance%22%3Afalse%2C%22functionality%22%3Afalse%2C%22targeting%22%3Afalse%7D"],["cookie","veriff_cookie_notice","%7B%22dismisssed%22%3Atrue%7D"],["local","acceptedCookies","{\"security\":true,\"analytics\":false,\"sentry\":false}"],["cookie","__consent","%5B%22required%22%5D"],["local","sddan:cmp","{\"tc\":\"CQdF08AQdF08ABcAKCENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA\",\"lp\":$now$}"],["cookie","euconsent-v2","CQdF08AQdF08ABcAKBENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA"],["cookie","cookie_consent","{\"purposes\":{\"marketing\":false,\"analytics\":false}}"],["local","COOKIE_CONSENT_STATUS_4124","\"dismissed\""],["cookie","euconsent","CQB2TAAQB2TAAGRABAENA8EgAAAAAAAAAAAAAAAUrgAAAAAA.YAAAAAAAAAAA,","","","domain","ilovefreegle.org"],["cookie","cookieyes-consent","consent:no,action:yes,necessary:yes,functional:no,analytics:no,performance:no,advertisement:no,other:no","","","domain","ilovefreegle.org"],["cookie","OptanonConsent","groups=C0004%3A0%2CC0005%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1%2CV2STACK42%3A1","","","domain","blick.ch"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["click",["button[kind=\"secondary\"][data-test=\"cookie-necessary-button\"]"],"","1000"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["click",["button[data-cookiebanner=\"accept_only_essential_button\"]"],"","1000"],["cookie","a9_cookie_control_prefs_v2","%255B%2522essential%2522%255D"],["cookie","cc_cookie","%7B%22level%22%3A%5B%22necessary%22%5D%2C%22revision%22%3A0%2C%22data%22%3Anull%2C%22rfc_cookie%22%3Atrue%7D","1year"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6dHJ1ZSwiaW1wbGljdCI6ZmFsc2UsInJlZ2lvbiI6IiIsInRva2VuIjoiUzZqU1p4bmtZcW5QaENqN3QxbkR4SXlkTnZtbFYxY2tmN1R6dXBhekQ1RWZoZjZ5MU45WHYxdnd6c2Z5UXJEMSIsInRpbWVzdGFtcCI6IjIwMjUtMDMtMjJUMjM6MDE6MjYuNDk0WiIsImFsbEFsbG93ZWQiOmZhbHNlLCJjYXRlZ29yaWVzIjpbXSwidmVuZG9ycyI6W10sInNlcnZpY2VzIjpbXSwiaW1wbGljaXQiOmZhbHNlfQ==","1year"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.pl"],["click",["#pubtech-cmp button[aria-label=\"Continue without accepting\"]"]],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["local","itera_cookie_consent","{\"strictlyNecessary\":true,\"analytics\":false,\"marketing\":false,\"functional\":false}"],["cookie","cookieConsent","{\"consentAnalytics\":\"denied\",\"consentAds\":\"denied\"}","1year"],["click",["button#CookieBoxSaveButton"],"","1000"],["local","admind_cookie_consent_v1","{\"necessary\":true,\"analytics\":false,\"preferences\":false,\"timestamp\":\"$currentISODate$\",\"version\":1}"],["click",[".didomi-continue-without-agreeing"]],["cookieAndReload","cookieConsent","onlyNeeded"],["local","cookieConsent","\"needed\""],["local","kc_cookie_consent","{\"analytics\":false,\"functional\":false,\"marketing\":false,\"ai\":false,\"necessary\":true,\"consentedAt\":\"$currentISODate$\",\"version\":\"1.1\"}"],["cookie","OPTOUTCONSENT","1:1&2:0&3:0&4:0","","","domain",".vodafone.pt"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","otakuthon_cookie_consent","{\"choice\":\"denied\",\"analytics\":false,\"updatedAt\":\"$currentISODate$\"}"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["cookie","_EVAcookieaccept","Y","1year"],["cookie","_EVAGDPRfunctional","Y","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A1%2CC0003%3A1%2CC0004%3A0%2CC0005%3A0","1year"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0%2CSTACK42%3A0","1year"],["cookie","eupubconsent-v2","CPwbUmgPwbUmgAcABBENDSCgAAAAAH_AAChQJnNf_X__b2_r-_7_f_t0eY1P9_7__-0zjhfdl-8N3f_X_L8X52M5vF36tqoKuR4ku3bBIUdlHPHcTVmw6okVryPsbk2cr7NKJ7PEmlMbM2dYGH9_n9_z-ZKY7___f__z_v-v___9____7-3f3__5__--__e_V_-9zfn9_____9vP___9v-_9_3________3_r9_7_D_-f_87_XWxBQAJMNS4gC7IkZCbaMIoEQIwrCQqgUAFEAkLRAYQurgp2VwE-sBkAIEUATwQAhgBRkACAAASAJCIAJAjgQCAQCAQAAgAVCAQAMbAAPAC0EAgAFAdCxTigCUCwgyISIhTAhKkSCgnsqEEoP1BXCEMssCKDR_xUICNZAxWBEJCxehwBICXiSQPdUb4ACEAKAUUoViKT8wBDgmbLVXgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAA.YAAAD_gAAAAA","1year"],["cookie","allow_cookies","{\"essential\":\"1\",\"functional\":{\"all\":\"1\"},\"marketing\":{\"all\":\"0\"}}"],["click",["kpcf-cookie-toestemming >>> button[class=\"ohgs-button-primary-green\"]"],"","1000"],["click",[".privacy-cp-wall #privacy-cp-wall-accept"]],["local","user_consent","{\"version\":1,\"consents\":{\"statistics\":false,\"videoIntegration\":true}}"],["cookie","OptanonConsent","groups=C0003%3A1%2CC0002%3A1%2CC0001%3A1%2CC0005%3A1%2CC0004%3A1","1year"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","Vendd:AcceptedCookieConsents","FunctionalityCookies=-29&StatisticsCookies=-30&MarketingCookies=-31"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["session","opd","\"1\""],["click",["#privacy-cp-wall-accept"]],["click",["[aria-labelledby=\"banner-title\"] > div[class^=\"buttons_\"] > button[class*=\"secondaryButton_\"] + button"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_save"],"","1000"],["cookie","3sat_cmp_client","{%22version%22:%22v1%22%2C%22iteration%22:1%2C%22consents%22:[{%22id%22:%22erforderlich%22%2C%22value%22:true}%2C{%22id%22:%22erfolgsmessung%22%2C%22value%22:true}%2C{%22id%22:%22personalisierung%22%2C%22value%22:false}%2C{%22id%22:%22socialMedia%22%2C%22value%22:false}%2C{%22id%22:%22twitter%22%2C%22value%22:false}%2C{%22id%22:%22instagram%22%2C%22value%22:false}%2C{%22id%22:%22facebook%22%2C%22value%22:false}%2C{%22id%22:%22drittsysteme%22%2C%22value%22:false}]}"],["cookie","3sat_cmp_configuration","true","",""],["cookie","OptanonConsent","groups=C0004%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1","1year"],["cookie","OnetrustActiveGroups","C0003C0001","1year"],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","consts","{%22ad_storage%22:%22denied%22%2C%22analytics_storage%22:%22denied%22%2C%22functionality_storage%22:%22granted%22}"],["cookie","_CookiesPolicyAccepted","[%22necessary%22]"],["click",["#ccAcceptOnlyFunctional"],"","4000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["click",["button[data-gdpr-expression=\"acceptAll\"]"]],["cookie","SEBConsents","%7B%22version%22%3A%222%22%2C%22consents%22%3A%7B%22mandatory%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%2C%22simplified_login%22%3Atrue%7D%7D"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","plenty-shop-cookie","{\"necessary\":{\"amazonPay\":true,\"consent\":true,\"consentActiveStatus\":true,\"externalId\":true,\"session\":true,\"csrf\":true,\"paypal-cookies\":true},\"tracking\":{\"googleanalytics\":false,\"bingads\":false},\"marketing\":{\"googleads\":false,\"facebookpixel\":false,\"pinterest\":false},\"media\":{\"reCaptcha\":true},\"convenience\":{\"languageDetection\":false}}"],["cookie","CookiesConsent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\"}"],["cookie","txl_consent_status","functional","","","domain","transferxl.com"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","cookiesaccepted","{%22marketing%22:false%2C%22statistic%22:false%2C%22thirdParty%22:true}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["local","cookieConsent","{\"created\":\"1\",\"versionNumber\":2,\"consents\":[{\"type\":\"ANALYTICS_STORAGE\",\"status\":\"DENIED\"},{\"type\":\"AD_STORAGE\",\"status\":\"DENIED\"},{\"type\":\"AD_USER_DATA\",\"status\":\"DENIED\"},{\"type\":\"AD_PERSONALIZATION\",\"status\":\"DENIED\"}],\"gtmParams\":{\"analytics_storage\":\"granted\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}}"],["click",[".button--necessary-approve"],"","2000"],["cookie","UN_cookie_consent_v2","%7B%22marketing%22%3A0%2C%22statistics%22%3A0%2C%22personalization%22%3A0%2C%22time%22%3A1711880201%2C%22id%22%3A%221%22%7D","","","reload","1"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["[data-testid=\"cookie-policy-banner-accept\"]"],"","500"],["cookie","consentUUID","e4ca3d8d-75f7-4b97-a468-25fc5e9dc1fd_32_33_34_38"],["cookie","consentUUID","1_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","pr-cookie-consent","[]"],["cookie","utwente__avgconsent","{\"a\":false,\"c\":true,\"v\":\"1\",\"lc\":\"$currentDate$\",\"isset\":true}","","","domain","utwente.nl"],["cookie","103by__cookiesNotification","{\"analytics\":false,\"advertising\":false,\"applied\":false}","","","reload","1"],["cookie","orejime","{%22mandatory%22:true%2C%22matomo-tag-manager%22:false}"],["click",["button.sd-cmp-ELoVp"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","vidal_consent","tracking=0&content=0&comm=0&pub=0&social=1&date_consent=$now$&validity_date_consent=$now$","","","domain","vidal.fr"],["click",["span#cmpbntyestxt"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["cookie","cookie_tracking_enabled","4-false"],["click",["button#btn-gdpr-accept"],"","1500"],["local","cookieConsent","{\"requiredCookies\":true,\"functionality\":true,\"advertisingAndRetargeting\":false,\"analytics\":false}"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","consent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"granted\",\"security_storage\":\"granted\"}"],["cookie","acceptCookies","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["button[data-tpl-type=\"Button\"]"],"","1000"],["cookie","cookieConsent","{\"adConsentGranted\":false,\"adUserDataConsentGranted\":false,\"adPersonalizationConsentGranted\":false,\"analyticsConsentGranted\":false,\"personalizationConsentGranted\":false}","","","reload","1"],["cookie","cookie-consent-settings","%5B%5D"],["click",["a.cmptxt_btn_yes"]],["click",["button[data-action=\"adverts#accept\"]"],"","1000"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","cookiesConsent","{\"necessary\":true,\"statistical\":false,\"marketing\":false}","","","reload","1"],["cookie","cookieConsent","{\"essential\":true,\"analytical\":false,\"functional\":false,\"marketing\":false}"],["click",["button[title=\"Agree\"]"],"","1500"],["click",["button[title=\"Zustimmen\"]"],"","1000"],["cookie","_pandectes_gdpr","eyJzdGF0dXMiOiJjdXN0b20iLCJ0aW1lc3RhbXAiOjE3MzQ3OTQ2MjQsInByZWZlcmVuY2VzIjo2LCJpZCI6IjY3NjZkZDgxY2VmNzg3NzE0ZjU4YzAxZSJ9","1year"],["local","userTrackingConsent","{\"necessary\":true,\"marketing\":false}"],["click",["button[aria-label=\"Prijať všetko\"]"]],["cookie","CMSCookieLevel","0","",""],["cookie","CookieConsentPerformance","0","",""],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["button[id=\"fupi_decline_cookies_btn\"]"],"","1000"],["click",["button.inv-cmp-button.inv-font-btn"],"","1800"],["cookie","CookieConsentResult","$currentISODate$"],["cookie","cookieconsent_status","accept_functional"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","_consentCookie","{\"categories\":[\"required\"]}"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button[id=\"save-all-pur\"]"],"","1000"],["cookie","errCookieConsent","necessary,functional,embed"],["click",["a.js-cookie-popup"],"","650"],["click",["button.button_default"],"","800"],["click",["button[title=\"Accept\"]"],"","1000"],["click",["button[onclick=\"CookieInformation.declineAllCategories()\"]"],"","1000"],["click",["button#cookiebotDialogOkButton"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["click",["button.js-deny"],"","1500"],["click",["a.jliqhtlu__close"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["click",["button.button-large.secondary"],"","800"],["click",["button.button-large.primary-accent"],"","1300"],["click",["button.ui-cookie-consent__decline-button"],"","1000"],["cookie","cookie_settings","{\"necessary\":true,\"marketing\":false,\"analytics\":false,\"preferences\":false}"],["click",["button[data-dismiss=\"modal\"]"],"","1000"],["cookie","cookie-agreed","2","",""],["cookie","cookie-agreed-version","1.0.0"],["click",["div.button_cookies[onclick=\"RefuseCookie()\"]"]],["local","COOKIES_CONSENTS","{\"marketingAndStatistics\":false,\"personalization\":false,\"at\":1}"],["click",["button[id=\"ketch-banner-button-secondary\"]"],"","1000"],["click",["button.cmpt_customer--cookie--banner--continue"],"","1000"],["click",["button#cookieModuleRejectAll"],"","1000"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button#footer_tc_privacy_button_2"],"","1000"],["cookie","cookiePolicyGDPR__details","{\"cookieCreateTimestamp\":$now$}"],["cookie","cookiePolicyGDPR","1","",""],["cookie","cookiePolicyINCPS","1","",""],["click",["button[data-testid=\"granular-banner-button-decline-all\"]"],"","1500"],["cookie","CONSENTMGR","consent:false%7Cts:1"],["click",["button#saveCookieSelection"],"","1000"],["click",["input.cookieacceptall"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["input[value=\"Acceptér valgte\"]"],"","1000"],["click",["button[data-tid=\"banner-accept\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["cookie","analyticsConsents","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["click",["button[data-cookiebanner=\"accept_button\"]"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["click",["button#UCButtonSettings"],"500"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"750"],["click",["button.env-button--primary"],"","1000"],["click",["button#btnAcceptAllCookies"],"","1000"],["click",["button.save.btn-form.btn-inverted"],"","1000"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["cookie","cookiesjsr","{\"base\":false,\"analytics\":false}"],["cookie","cookie-processed-02","ck_1:true%2Cck_2:false"],["click",[".cmp-root-container >>> .cmp-button-accept-all"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button#c-s-bn"],"","700"],["click",["button#s-sv-bn"],"","850"],["click",["button.xlt-modalCookiesBtnAllowNecessary"],"","1000"],["click",["button#js-data-privacy-manage-cookies"],"","1000"],["click",["button#js-manage-data-privacy-save-button"],"1500"],["cookie","evendo_privacysettings","{\"confirmed\":1,\"level\":2,\"state\":{\"t\":{\"accept\":1},\"p\":{\"accept\":0},\"s\":{\"accept\":0},\"k\":{\"accept\":0}}}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true}"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["local","cookieformData","option0=1&analytical=0&performance=0&targeting=0&functional=0&marketing=0"],["click",["button[data-omcookie-panel-save=\"min\"]"],"","3500"],["cookie","user_cookie_consent","{\"analytics\":false,\"ad_storage\":false}"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["button[onclick=\"CookieConsent.apply(['ESSENTIAL'])\"]"],"","1000"],["click",["input#accept_selected_cookies"],"","1000"],["click",["div#close_button.btn"],"","1000"],["click",["button#btn-accept-required-banner"],"","1000"],["cookie","dw_cookies_accepted","{\"other\":false,\"analytical\":false,\"advertising\":false,\"social_networks\":false}"],["cookie","cookie_policy_version","1.0.1"],["cookie","ads","false","",""],["cookie","functional","true","",""],["cookie","measure","false","",""],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[title=\"Continue without accepting\"]"],"","1000"],["click",["button[title=\"Reject All\"]"],"","1000"],["cookie","CookieInformationConsent","{\"website_uuid\":\"0fabd588-2344-49cd-9abb-ce5ffad2757e\",\"timestamp\":\"$currentDate$\",\"consent_url\":\"https://www.karkkainen.com/\",\"consent_website\":\"karkkainen.com\",\"consent_domain\":\"www.karkkainen.com\",\"user_uid\":\"\",\"consents_approved\":[\"cookie_cat_necessary\",\"cookie_cat_functional\"],\"consents_denied\":[],\"user_agent\":\"\"}"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["button.js-ot-deny"],"","1000"],["click",["button.cn-decline"],"","1000"],["cookie","cookiesOptions","{\"ad_storage\":0,\"analytics_storage\":0}"],["click",["button.btn-secondary[autofocus=\"true\"]"],"","1000"],["cookie","cookie_settings","{\"accepted\":true,\"performance\":false,\"functional\":false}"],["cookie","dragnsurvey_cc","{\"choice\":true,\"analytics\":false}"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["click",["a.cookie__close_text"],"","1000"],["cookie","orejime","{\"core\":true,\"analytics\":false,\"streaming\":false}"],["click",["a#eu-cookie-details-anzeigen-b"],"","600"],["click",["button.consentManagerButton__NQM"],"","750"],["cookie","_notified_","Cookies verified:"],["cookie","klaro","{\"functional\":true,\"analytics\":false,\"marketing\":false,\"others\":false}"],["click",["button#declineButton"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["local","consentBannerLastShown","1"],["local","consentState","{\"marketing\":false,\"analytics\":false,\"preferences\":false}"],["click",["a.reject--cookies"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["cookie","vzs_consent_necessary","granted"],["click",["button[title=\"Accept all\"]"],"","1000"],["cookie","RP_PRIVACY_SETTINGS","{\"isCookiesAccepted\":true}"],["click",["button#consent_wall_optout"],"","1000"],["cookie","cookieConsent","{\"necessary\":true,\"basic\":true,\"experience\":false,\"measurement\":false,\"targeting\":false}"],["local","userAgreeOfCookieOfData","{\"isUserAgreeCollectionOfCookies\":true,\"userConsentDataStorageTime\":1}"],["cookie","CookieScriptConsent","{\"action\":\"reject\",\"categories\":\"[]\"}"],["cookie","hide-gdpr-bar","true","",""],["cookie","gdpr-opt-ins","[]"],["cookie","gdpr-categories","[%22required%22]"],["click",["div.modal-close"],"","1000"],["click",["button#c-t-bn"],"","1000"],["cookie","skovborghoghCookieConsent","{\"functionalOnOff\":false,\"statisticalOnOff\":false,\"marketingOnOff\":false,\"cookieId\":\"1\",\"dateOfConsent\":\"1\"}"],["cookie","lz-us-ac","NE%2CAN%2CMK","","","reload","1"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["span[data-cookieaccept=\"current\"]"],"","1000"],["cookie","allowCookies","[]"],["local","consent","\"granted\""],["click",["button[data-testid=\"zweiwegen-accept-button\"]"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["local","cookieSettings","{\"essential\":true,\"statistics\":false,\"thirdparty\":false,\"cookiesAccepted\":true}"],["click",["button.Cmp__action--yes"],"","2500"],["cookie","privacy-preferences","{\"essential\":true,\"analytics\":false}"],["click",["button.fig-consent-banner__accept"],"","1000"],["click",["button#zdf-cmp-deny-btn"],"","1000"],["click",["button[value=\"popup_decline\"]"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","RY_COOKIE_CONSENT","true","",""],["cookie","STORAGE_PREFERENCES","{\"STRICTLY_NECESSARY\":true,\"PERFORMANCE\":false,\"FUNCTIONAL\":false,\"TARGETING\":false,\"SOCIAL_MEDIA\":false,\"PIXEL\":false,\"__VERSION\":4}"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["click",["a.weigeren.active"],"","1000"],["click",["button[aria-label=\"Alleen noodzakelijk\"]"],"","1000"],["click",["button#s-rall-bn"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["cookie","hw-cc-first-party","{\"uuid\":\"1\",\"statistics\":false,\"marketing\":false}"],["cookie","hw-cc-gtm","{\"statistics\":true,\"marketing\":false}"],["local","accepted_tos","20241119"],["local","terra_cookie_consent","{\"Ads\":false,\"Analytics\":false}"],["cookie","laravel_eu_cookie_consent","{\"essential_cookies\":\"1\"}","","","reload","1"],["click",[".show .modal-dialog .modal-content .modal-footer #RejectAllCookiesModal"],"","1000"],["click",["span[data-cookieaccept=\"current\"]"],"","1500"],["cookie","cookieConsent","a100","5256000"],["click",["a#accept-cookies"],"","1000"],["cookie","bmf_bstage_accept_cookie","{\"e\":true,\"f\":false,\"a\":false,\"d\":1}"],["cookie","_pandectes_gdpr","eyJjb3VudHJ5Ijp7ImNvZGUiOiJGSSIsInN0YXRlIjoiMTUiLCJkZXRlY3RlZCI6MTc0MDkyOTg5M30sInN0YXR1cyI6ImN1c3RvbSIsInRpbWVzdGFtcCI6MTc0MDkyOTkxMiwicHJlZmVyZW5jZXMiOjYsImlkIjoiNjdjNDdiNzgzN2MyYmQzZjQwMTJiMDM4In0=","1year"],["click",["button[title=\"Do not sell or share my personal information\"]"],"","1000"],["cookie","consentDate","$currentISODate$"],["cookie","consentUUID","37ab4eb6-4bfa-4619-8ee5-71b4a40871d7_52_55"],["click",["body > div[class=\"x1n2onr6 x1vjfegm\"] div[aria-hidden=\"false\"] > .x1o1ewxj div[class]:last-child > div[aria-hidden=\"true\"] + div div[role=\"button\"] > div[role=\"none\"][class^=\"x1ja2u2z\"][class*=\"x1oktzhs\"]"]],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["click",["input[onclick=\"choseSelected()\"]"],"","1000"],["click",["button.Distribution-Close"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["#CybotCookiebotDialogBodyLevelButtonStatisticsInline","#CybotCookiebotDialogBodyLevelButtonMarketingInline","#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection"]],["cookie","amcookie_allowed","1%2C4","1year"],["local","cookiePreferences","allow-required"],["click",["[data-form=\".eprivacy_optin_decline\"]"],"","1000"],["click",["com-consent-layer >>> #cmpDenyAll"],"","2500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["click",["[id^=\"pg-\"][id*=\"shadow\"] >>> button#pg-accept-btn"]],["cookie","cookieSettings","%7B%22indicatorSeen%22%3Atrue%2C%22analyseCookies%22%3Afalse%2C%22marketingCookies%22%3Afalse%2C%22systemCookies%22%3Afalse%7D"],["local","efl-saved-consent","{\"categories\":{\"essential\":true,\"functional\":false,\"marketing\":false,\"other\":false}}"],["click",["body > div.w-screen.p-\\[1\\.25rem\\].fixed.left-0.top-0.flex button:first-child + button"]],["cookie","DMV_CONSENT","{\"analytics\":false,\"targeting\":false}"],["cookie","cookie_consent","{\"necessary\":true,\"targeting\":false,\"performance\":false,\"viewed\":true}"],["click",["#ketch-banner-buttons-container-compact > button#ketch-banner-button-primary"]],["cookie","_swb","ce58de8a-3d03-4cf7-a8ac-cc8f5573e48f","1year"],["cookie","cookie-preferences","eyJmdW5jdGlvbmFsIjp0cnVlfQ%3D%3D","","","reload","1"],["click",["button#button-3df9db503c"],"","1000"],["click",["button#c-t-bn"]],["click",["#pubtech-cmp button#pt-close"]],["click",["#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonPreferences","#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonStatistics","#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonMarketing","#CybotCookiebotDialog button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection"]],["click",["button[data-testid=\"tou-agree-btn\"]"],"","2000"],["cookie","consent","{\"necessary\":true,\"preferences\":true,\"analytics\":false,\"marketing\":false,\"uncategorized\":false}","1year"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["cookie","dilosi_cookie","Accept_cookies"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0","","","domain","weddingbee.com"],["local","abcya_cb_production","{\"value\":\"1\",\"expiry\":9999999999999}"],["click",["button[class^=\"sd-cmp\"]:has(.sd-cmp-cWOb7)"],"","1000"],["click",[".CmpUnsubscriber .Cmp__action--yes"],"","1000"],["local","vcstate","{\"required\":{\"necessary\":true,\"functional\":false,\"analysis\":false,\"ads\":false,\"hasSetCookies\":1}}"],["local","@sumi/consent","{\"essential\":true,\"performance\":false,\"functional\":true,\"advertising\":false}"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopListener","","keyCode"],["stopTimeout","$"],["stopScript","$","Promise"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopScript","document.onselectstart"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopListener","/copy|contextmenu/"],["stopOnRead","disableEnterKey"],["stopScript","jQuery","oncontextmenu"],["stopListener","","undefined"],["stopScript","document.onmousedown"],["stopScript","matchMedia"],["stopOnRead","shortcut"],["removeAttribute","oncontextmenu","body","complete"],["stopOnRead","alert"],["removeAttribute","oncontextmenu|onDragStart|onSelectStart"],["stopOnRead","document.onclick"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["replaceInXhr","/,\"category_sensitive\"[^\\n]+?\"follow_button\":\\{\"__typename\":\"CometFeedStoryFollowButtonStrategy\"[^\\n]+\"cursor\":\"[^\"]+\"\\}/g","}","/api/graphql"],["removeJson","require.0.3.0.__bbox.define.[].2.is_linkshim_supported require.0.3.0.__bbox.define.[].2.click_ids"],["stopOnWrite","disableSelection"],["stopScript","disableselect","reEnable"],["set","console.clear","undefined"],["stopScript","document.onkeypress"],["stopScript","console.clear","contextmenu"],["stopListener","/contextmenu|copy/"],["removeText","script","debugger"],["stopListener","/contextmenu|keydown/","preventDefault"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","document.oncontextmenu"],["stopOnWrite","document.onkeydown"],["stopListener","contextmenu","_0x"],["removeText","script","nocontextmenu"],["stopTimeout","_detectLoop"],["stopScript","RegExp","contextmenu"],["stopListener","keydown","disabledKeys"],["replaceText","style","/\\.novel-box \\*:not\\(a\\)|@media print/g"],["stopInterval","devtool"],["stopTimeout","devtool"],["set","devtoolsDetector.launch","noopFunc"],["answerFetch","googlesyndication"],["stopOnWrite","ABB_config"],["set","document.onmousedown","noopFunc"],["removeText","script","while(!![]){try{var"],["set","login_completed","true"],["removeText","script","/oncontextmenu|wccp/"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopListener","keydown","123===i"],["stopOnWrite","clickIE4"],["stopScript","RegExp","disableRightClick"],["removeAttribute","onselectstart","html[onselectstart]"],["removeAttribute","oncopy|oncut|onmousemove|onmousedown|style","#lyric_area[oncopy]","complete"],["removeAttribute","oncontextmenu","#lyric_area > p[oncontextmenu]","complete"],["removeAttribute","oncontextmenu|onselectstart","body[oncontextmenu]","complete"],["replaceText","style","@media print {body { display: none !important; }}"],["removeText","script","onselectstart"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["answerFetch","www3.doubleclick.net"],["answerFetch","doubleclick"],["local","adBlockerAlert_lastShown","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopOnRead","blazemedia_adBlock"],["set","_adBlockCheck","true"],["set","navigator.storage.estimate","undefined"],["stopTimeout","ads","2000"],["stopTimeout","scan","500"],["stopScript","jQuery","#sign-up-popup"],["stopOnWrite","adBlockDetected"],["stopTimeout","onload_popup","8000"],["stopOnRead","_sp_._networkListenerData"],["set","BIA.ADBLOCKER","false"],["stopTimeout","()","2000"],["set","google_jobrunner","true"],["stopScript","document.getElementById","undefined"],["stopTimeout","()","1500"],["removeAttribute","oncontextmenu|ondragstart|onkeydown|onmousedown|onselectstart"],["set","pageService.initDownloadProtection","noopFunc"],["stopOnWrite","document.oncopy"],["stopTimeout","adsBlocked"],["stopScript","$","blur"],["stopOnRead","__cmpGdprAppliesGlobally"],["stopOnRead","disableselect"],["stopTimeout","slideout"],["stopOnRead","_sp_.mms.startMsg"],["stopScript","document.getElementsByTagName","null"],["stopOnWrite","reEnable"],["stopTimeout","adblock"],["removeAttribute","oncontextmenu|onselectstart|ondragstart|oncopy|oncut|onpaste|onbeforecopy"],["stopOnWrite","ondragstart"],["removeAttribute","onselectstart|ondragstart"],["removeText","script","disableSelection"],["removeAttribute","oncontextmenu|onmousedown|onselectstart"],["stopTimeout","()","5000"],["stopOnRead","adBlockDetected"],["stopListener","/contextmenu|selectstart|copy/"],["answerXhr","googlesyndication"],["stopListener","contextmenu","a"],["stopTimeout","show"],["removeAttribute","ondrop|ondragstart"],["stopScript","onload"],["stopListener","/^(mouseout|mouseleave)$/"],["stopTimeout","google_jobrunner"],["removeAttribute","onselectstart|ondragstart|onmousedown|onkeydown|oncontextmenu","body"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopOnWrite","generatePopup"],["stopListener","/contextmenu|keydown|dragstart/"],["removeAttribute","oncontextmenu|onselectstart|ondragstart|onclick"],["stopInterval","visibility","1000"],["stopOnRead","tjQuery"],["stopOnRead","disable_hot_keys"],["stopTimeout","adb"],["stopTimeout","offsetHeight","100"],["set","fuckAdBlock","trueFunc"],["stopOnWrite","disableselect"],["set","document.onkeydown","null"],["set","document.oncontextmenu","noopFunc"],["stopListener","mouseout"],["stopScript","disable_hot_keys"],["stopTimeout","pipaId","0"],["stopOnWrite","document.onkeypress"],["stopListener","/^(?:contextmenu|copy)$/"],["set","document.documentElement.AdBlockDetection","noopFunc"],["stopScript","String.prototype.charCodeAt","ai_"],["stopScript","jQuery","preventDefault"],["stopListener","/contextmenu|selectstart|select|copy|dragstart/"],["stopOnRead","_0x1a4c"],["set","ab","false"],["stopOnStack","encodeURIComponent","inlineScript"],["stopListener","/contextmenu|dragstart|keydown/","event.dispatch.apply"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopListener","","key"],["stopInterval","dfgh-adsbygoogle"],["stopTimeout","広告"],["set","Object.prototype.bgOverlay","noopFunc"],["set","Object.prototype.fixedContentPos","noopFunc"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopOnStack","document.oncontextmenu"],["stopOnStack","Object","/(?=^(?!.*(jquery|inlineScript)))/"],["stopScript","RegExp","googlebot"],["stopOnRead","sneakerGoogleTag"],["removeAttribute","onclick","[onclick=\"myFunction()\"]"],["stopOnRead","wccp_pro_iscontenteditable"],["stopTimeout","ad"],["answerFetch","ads"],["stopOnRead","googletag"],["stopScript","document.createElement","admiral"],["removeText","script","btnHtml"],["fastTimeout","count"],["stopListener","mouseout","cookie"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["session","fs.adb.dis","1"],["replaceText","script","if(floovy()) {","if(false) {"],["stopOnRead","googletag.cmd"],["click",["[data-automation=\"continue-to-ads-btn\"]"],"","10000"],["stopInterval","devtoolsDetector"],["stopEvalIf","debugger"],["local","ad_blocker","false"],["stopOnRead","checkDevTools"],["removeText","script","ab927c49cf1b"],["set","adblock","2"],["removeText","script","adblock"],["removeText","script","disableselect"],["stopListener","load","ad-wrap"],["click",[".erc-existing-profile-onboarding-modal button[class^=\"modal-portal__close-button\"]"]],["replaceText","style","@media print"],["stopScript","RegExp","console"],["stopTimeout",".LoginSection"],["set","confirm","noopFunc"],["fastInterval","counter","1000","0.001"],["set","HTMLImageElement.prototype.onerror","undefined"],["stopOnRead","PieScriptConfig"],["local","adblockNotice","{\"dismissed\":true,\"impressionCount\":1}"],["stopScript","alert","location.href"],["stopListener","mousedown","function(t)"],["removeText","script","getComputedStyle"],["stopTimeout","ad_blocker_detector_modal"],["local","android-install-modal-skipped-until","9999999999999"],["removeClass","dragscroll"],["set","show_modal","noopFunc"],["removeAttribute","href","[href*=\"ad.adverticum.net\"]"],["cookie","FTR_Article_PageView","2","",""],["local","appDownloadPromptDismissedV3Ttl","{\"value\":\"99999999999999\",\"expiresAt\":99999999999999}"],["stopScript","document.addEventListener","preventDefault","/^data:text\\/javascript/"],["click",["button#b"],"","750"],["removeText","script","location.pathname","includes","hv="]],"sites":{"gemini.google.com":[0],"facebook.com":[1],"heise.de":[2],"forbes.com":[3,77],"dailymotion.com":[4,5],"pizzafan.gr":[6],"dlnews.com":[7],"nytimes.com":[8,126,440,441],"komoot.com":[9],"krasa.cz":[10,11],"ontinet.com":[12],"launer.com":[13],"1001hry.cz":[14,71,72],"gamespot.com":[14,57],"isladejuegos.com":[14,71,72],"pushsquare.com":[14,59,64,65,447],"zoom.us":[14,83,84],"libero.it":[15],"lastmile.lt":[16,24],"education.lego.com":[17],"lego.com":[18,19,33],"veriff.com":[20,21,22],"monkeytype.com":[23],"kotaku.com":[25,26],"fotografiska.com":[27],"hatch.co":[28],"ilovefreegle.org":[29,30,194],"blick.ch":[31,32,59],"everyeye.it":[32,40,337],"obi.ch":[34],"ai.meta.com":[35],"aimigo.coach":[36],"gymglish.com":[36],"siivous.fi":[37],"hus.fi":[38],"filehippo.pl":[39],"auto-onderdelen24.nl":[41,42],"autoalkatreszonline24.hu":[41,42],"czesciauto24.pl":[41,42],"pkwteile.ch":[41,42],"iteraplay.com":[43],"tietokonekauppa.fi":[44],"lpi.org":[45],"admind-ai.com":[46],"clubic.com":[47,110],"filen.io":[48],"app.filen.io":[49],"satualumni.itb.ac.id":[50],"vodafone.pt":[51],"autoritedelaconcurrence.fr":[52],"carrieres.groupegalerieslafayette.com":[52],"otakuthon.com":[53],"gearnews.com":[54],"hoerbert.com":[54],"evaair.com":[55,56],"mollyladies.de":[58],"zierlicheladies.de":[58],"buienradar.be":[59],"crunchyroll.com":[59,542],"rugbypass.com":[59],"southparkstudios.com":[59,175],"wizzair.com":[59],"eurogamer.es":[60,61,62,63],"eurogamer.nl":[60,61,62,63],"gamesindustry.biz":[60,61],"call-a-pizza.de":[66],"ohra.nl":[67],"corriere.it":[68],"noctua.at":[69],"breitbart.com":[70],"stergioufamily.gr":[73],"plastiflora.pl":[74],"salonydenon.pl":[74],"makemytrip.com":[75],"sosfanta.com":[76],"beursonline.nl":[78],"dailybuzz.nl":[78],"saunierduval.at":[79],"group.vattenfall.com":[80],"3sat.de":[81,82,284],"o2.fr":[85],"seloger.com":[85],"societe.com":[85],"flip.gr":[86],"andersiahotel.pl":[87],"nutri-plus.de":[88],"timesunion.com":[89],"cloud.google.com":[90],"huffingtonpost.fr":[91],"seb.lv":[92],"rtvdrenthe.nl":[93],"stilord.com":[94],"onlia.ca":[95],"transferxl.com":[96],"cmp-sp.tagesspiegel.de":[97],"cmp2.freiepresse.de":[97],"sazkamobil.cz":[98],"scotsman.com":[99],"burnleyexpress.net":[99],"auto.nl":[100],"eurocard.com":[101],"tlkhorgaszaruhaz.hu":[102],"s-pankki.fi":[103],"bayer04.de":[103],"fitnessfirst.de":[103],"mapillary.com":[104],"t-online.de":[105],"bt.no":[106],"ansa.it":[107],"internazionale.it":[107],"lastampa.it":[107],"privacy.menshealth.de":[108],"consent.desired.de":[108],"ibellud.com":[109],"barometern.se":[109],"atresmedia.com":[109],"bemad.es":[109],"bonniernews.se":[109],"courrier-picard.fr":[109],"cuatro.com":[109],"distrifood.nl":[109],"dnevnik.hr":[109],"dvhn.nl":[109],"elcorreo.com":[109],"eldesmarque.com":[109],"elperiodico.com":[109],"melodia-fm.com":[109],"naszemiasto.pl":[109],"nationalgeographic.com.es":[109],"okdiario.com":[109],"profil.at":[109],"public.fr":[109],"rfi.fr":[109],"sensacine.com":[109],"laprovincia.es":[110],"bienpublic.com":[110],"lesechos.fr":[110,147],"marianne.net":[110,145],"jaysjournal.com":[110],"turvakauppa.com":[111],"utwente.nl":[112],"103.by":[113],"uliege.be":[114],"futbolfantasy.com":[115],"starhotels.com":[116],"vidal.fr":[117],"4fansites.de":[118],"infranken.de":[118],"tirolerjobs.at":[119],"doordash.com":[120,560],"tempo.pt":[121],"florence.com.tr":[122],"szlz.de":[123],"schindelhauerbikes.com":[124],"fletcherhotelscheveningen.nl":[125],"prospre.io":[127],"joinrs.com":[128],"berlin-live.de":[129],"thueringen24.de":[129],"pdfupload.io":[130],"booking.com":[131],"ceskatelevize.cz":[131],"de.vanguard":[131],"fello.se":[131],"nintendo.com":[131],"questdiagnostics.com":[131],"rockstargames.com":[131],"spiele.heise.de":[131],"theepochtimes.com":[131,496],"nowtv.com.tr":[131],"tradersunion.com":[132],"nizke-napeti.cz.abb.com":[133],"lovo.ai":[134],"cmp.heise.de":[135,136],"sportamore.com":[137],"crumblcookies.com":[138],"privacy.topreality.sk":[139],"privacy.autobazar.eu":[139],"krungsrifinnovate.com":[140,141,148],"adnkronos.com":[142,143],"einthusan.tv":[142,143,420],"youcat.org":[144],"edreams.it":[145],"egora.fr":[145],"festo.com":[145],"francemediasmonde.com":[145],"vistaalegre.com":[145],"tribecawine.com":[146],"energie-aanbiedingen.com":[149],"baseendpoint.urbia.de":[150],"golem.de":[150],"consent.t-online.de":[150],"consent2.express.de":[150],"outdooractive.com":[151],"cookist.it":[152],"lexplain.it":[152],"gmx.net":[153,499],"err.ee":[154],"internetaptieka.lv":[155,156],"spcmp.crosswordsolver.com":[157],"ecco.com":[158],"reserved.com":[159],"metro.sk":[160],"metro-cc.ru":[161],"balay.es":[162],"dafy-moto.com":[163],"akkushop.de":[164],"ecipele.hr":[165],"eschuhe.de":[165],"eobuv.cz":[166,167],"swedbank.ee":[168],"arcadiafinance.co.za":[169],"zitekick.dk":[170],"caf.fr":[171,172],"vola.fr":[173],"erli.pl":[174],"atida.fr":[176],"vestel.es":[177],"clairejoster.com":[178],"erstecardclub.hr":[179],"ing.pl":[180,181,182],"resy.com":[183],"services.totalenergies.fr":[184],"malerblatt-medienservice.de":[185],"architekturbuch.de":[185],"medienservice-holz.de":[185],"casius.nl":[186],"vakgaragevannunen.nl":[187],"envafors.dk":[188],"roli.com":[189],"wu.ac.at":[190],"trexanchemicals.com":[190],"portalprzedszkolny.pl":[191],"nebius.com":[192],"transparency.meta.com":[193],"sinsay.com":[195,196],"stockholmresilience.org":[197],"cesukoncertzale.lv":[198],"icvs2023.conf.tuwien.ac.at":[199],"lilliputpress.ie":[200],"landshut.de":[201],"desitek.dk":[202],"serienjunkies.de":[203],"clickskeks.at":[204],"wittmann-group.com":[204],"prace.cz":[205],"suncalc.org":[206,207],"canyon.com":[208,209,210],"panzerfux.de":[211],"store.godox.pl":[212],"vikoberallebiler.dk":[213,214],"noicompriamoauto.it":[213,214],"auto-doc.fr":[215],"autoalkatreszek24.hu":[215,552],"besteonderdelen.nl":[215,552],"titancoop.sm":[216],"fllifranchini.com":[216],"gies.sm":[216],"superwatchman.com":[217],"eam-netz.de":[218],"reliablecontrols.com":[219],"envirodesign.eu":[220],"doprava-usti.cz":[220],"dolin.eu":[220],"egrus.cz":[220],"omnibooks.cz":[220],"domaciobuv.com":[220],"jirislezak.cz":[220],"mirdacars.cz":[220],"vestax.net":[220],"wohnen-im-alter.de":[221],"herrvoneden.com":[222],"golfbreaks.com":[223],"unisg.ch":[224],"paulaschoice.nl":[225],"beobank.be":[226,227,228,229],"dpdgroup.com":[230],"arktis.de":[231],"consent.dailymotion.com":[232],"laposte.fr":[232],"consent-manager.thenextweb.com":[233],"karkkainen.com":[234],"elmleblanc-optibox.fr":[235],"intersport.com.cy":[236],"jpg.fr":[237],"dasfutterhaus.at":[238],"transgourmet.de":[238],"bta.ee":[239],"vinmonopolet.no":[240],"atomichub.io":[241],"dragnsurvey.com":[242],"allendesignsstudio.com":[243],"miumiu.com":[244],"blogs.pcsoft.fr":[245],"smileypack.de":[246,247],"kais-caravan.dk":[248],"dancamper.dk":[248],"e-kruk.pl":[249],"fdm-travel.dk":[250],"velliv.dk":[250],"costautoricambi.com":[251],"lotto.it":[251],"surnamedb.com":[252,253],"thebathcollection.com":[254],"karenmillen.com":[255,256],"betterhomes.de":[257],"musti.no":[258],"mustijamirri.fi":[258],"sourcepoint.theguardian.com":[259,306],"residentportal.com":[260],"cybersim.de":[261],"sim24.de":[261],"roshtein.com":[262],"puravita.ch":[263],"programmes.uliege.be":[264],"renault-hoffmann-niedernhausen.de":[265,266,267],"maisonmargiela.com":[268],"dragonflyshipping.ca":[269],"outdooradventure.dk":[270],"lezhinus.com":[271],"ulricehamnssparbank.se":[272],"sparbankengotland.se":[272],"ltvsparbank.se":[272],"lekebergssparbank.se":[272],"laholmssparbank.se":[272],"ivetoftasparbank.se":[272],"sparbankenskane.se":[272],"sparbankenlidkoping.se":[272],"haradssparbanken.se":[272],"fryksdalenssparbank.se":[272],"masku.com":[273],"ziegert-group.com":[274,301],"censhare.com":[275],"beatsperminuteonline.com":[276],"aachener-zeitung.de":[277],"ledocom.cz":[278],"lamagnalonga.org":[278],"gymnosport.com":[278],"easyhomes.com.es":[278],"congresoscostadelsol.com":[278],"acaluca.org":[278],"bio-cord.es":[278],"brendanoharamp.scot":[278],"caytas.com.tr":[278],"centropolisportivomassari.it":[278],"cervosgrup.com":[278],"euroenvio.com":[278],"goia.org.pl":[278],"helitecnics.com":[278],"ict-project.it":[278],"routershop.nl":[279],"banja-tellig.de":[280],"lequipe.fr":[281,346],"sex.com":[282],"gala.fr":[283],"fbto.nl":[285],"hs-kempten.de":[286],"ku.de":[286],"ryanair.com":[287,288],"inyova.ch":[289],"winparts.nl":[290],"chronext.nl":[291],"univie.ac.at":[292],"lucidchart.com":[293],"scribd.com":[293,478],"jockenhoefer.de":[294],"hellowork.com":[295,296],"archiveofourown.org":[297],"tryterra.co":[298],"citydack.se":[299],"dt.mef.gov.it":[300],"on24.fi":[302],"b-s.de":[303],"h1key-official.com":[304],"wilfa.com":[305],"www.theguardian.com":[307,308],"meta.com":[309],"sas.dk":[310,311,312,313],"dukh.dk":[314],"ya.ru":[315],"money.pl":[316,317,318,319],"open.fm":[316,317,318,319],"gadzetomania.pl":[316,317,318,319],"nerwica.com":[316,317,318,319],"o2.pl":[316,317,318,319],"pudelek.pl":[316,317,318,319],"historiapoznania.pl":[317,318,319],"nowyosobowy.pl":[317,318,319],"zuiderzeemuseum.nl":[320],"halvathinnat.com":[321],"cloud.samsungsds.com":[322],"spk-schaumburg.de":[323],"comdirect.de":[324],"bodenseebank.de":[325],"die-vrbank.de":[325],"echterdinger-bank.de":[325],"elvb.de":[325],"hagnauer-volksbank.de":[325],"levo-bank.de":[325],"myvoba.com":[325],"raiba-bobingen.de":[325],"raiba-hoechberg.de":[325],"raiba-kaarst.de":[325],"raiba-kms.de":[325],"raiba-rhh.de":[325],"raiba-westhausen.de":[325],"raibawesermarschsued.de":[325],"raiffeisenbank-eifel.de":[325],"raiffeisenbank-maitis.de":[325],"rb-chamer-land.de":[325],"rb-dreifranken.de":[325],"rb-fuldaerland.de":[325],"rb-grabfeld.de":[325],"rb-gymnich.de":[325],"rb-holzkirchen-otterfing.de":[325],"rb-lala.de":[325],"rb-mn.de":[325],"rb-parkstetten.de":[325],"rb-rattiszell-konzell.de":[325],"rb-thannhausen.de":[325],"rb-wald.de":[325],"rb-wl.de":[325],"rbobermain.de":[325],"rbsum.de":[325],"vb-bochumwitten.de":[325],"vb-elsen-wewer-borchen.de":[325],"vb-jerichower-land.de":[325],"vb-schermbeck.de":[325],"vb-ue-saw.de":[325],"vbbremennord.de":[325],"vbdessau.de":[325],"vbleos.de":[325],"vblh.de":[325],"vbloeningen.de":[325],"vbstendal.de":[325],"verbundvolksbank-owl.de":[325],"vobarl.de":[325],"vobda.de":[325],"volksbank-hamm.de":[325],"volksbank-mit-herz.de":[325],"volksbank-mittweida.de":[325],"volksbank-niedersachsen-mitte.de":[325],"volksbank-nottuln.de":[325],"volksbank-rhede.de":[325],"volksbanking.de":[325],"vr-bank-freudenberg-niederfischbach.de":[325],"vr-bank-mittelsachsen.de":[325],"vr-mfr.de":[325],"vr-nopf.de":[325],"vr-obm.de":[325],"vr-sl-mh.de":[325],"vrbank-altenburgerland.de":[325],"vrbank-brs.de":[325],"vrbank-ihn.de":[325],"vrbank-lb.de":[325],"vrbank-ostalb.de":[325],"vrbankgl.de":[325],"vrbanksn.de":[325],"vrbk.de":[325],"vrdo.de":[325],"wvb.de":[325],"psd-berlin-brandenburg.de":[325],"myprivacy.dpgmedia.nl":[326],"migros.com.tr":[327,328],"exxen.com":[329],"destekmerkezi.vestel.com.tr":[330],"mrcrayfish.com":[331],"cbsnews.com":[332],"southparkstudios.nu":[333],"stremio-addons.net":[334],"clave.gob.es":[335],"oeq.org":[336],"vcg.de":[338],"aetv.com":[339],"kuntarekry.fi":[340],"dackleader.se":[341],"dilosi.services.gov.gr":[342],"weddingbee.com":[343],"abcya.com":[344],"01net.com":[345],"visualcrossing.com":[347],"groupsumi.fi":[348],"www-daftarharga.blogspot.com":[349,354],"starbene.it":[349,377],"lataifas.ro":[349,379,380],"myoplay.club":[349],"divineyogaschool.blogspot.com":[349],"secondlifetranslations.com":[349,400,401,402,403,404,505],"reborntrans.com":[349,400,401,402,403,404],"tinyppt.com":[349,361,362],"mtbtutoriales.com":[349,463],"hebrew4christians.com":[349,467,468],"tfp.is":[349],"mt-milcom.blogspot.com":[349,374],"freerapidleechlist.blogspot.com":[349],"lalawin.com":[349,486],"bumigemilang.com":[349,495],"cdramalove.com":[349],"musicallyvideos.com":[349],"rightnonel.com":[350,357,358],"flashplayer.org.ua":[350,357,360],"feel-the-darkness.rocks":[350,357,358],"genesistls.com":[351,363],"viatasisanatate.com":[352,368],"ncertsolutions.guru":[352,368],"ananda-yoga.ro":[352,368],"infodifesa.it":[352,368],"day-hoc.org":[352,368],"kicknews.today":[352,368],"sharktankblog.com":[353,368,487,520],"elitepvpers.com":[355,356],"canale.live":[357],"mimaletadepeliculas.blogspot.com":[357,374],"wjx.cn":[357,359,503],"69translations.blogspot.com":[358,359,387],"techieway.blogspot.com":[359],"my-code4you.blogspot.com":[360],"yusepjaelani.blogspot.com":[360],"polagriparts.pl":[360,498],"karsaz-law.com":[361,392,507,543],"appd.at":[362,378],"utorrentgamesps2.blogspot.com":[363,376],"vinaurl.blogspot.com":[363,382,383],"crewus.net":[363,369],"librospreuniversitariospdf.blogspot.com":[363,366,374,477,536],"teachoo.com":[364],"4kwebplay.xyz":[365],"nulled.life":[365],"sat-charts.eu":[365],"meteo.org.pl":[365],"suedkurier.de":[365],"sekai-kabuka.com":[365],"javbest.xyz":[366],"javgrab.com":[366],"safetxt.net":[366],"10000recipe.com":[366],"valeronevijao.com":[367,370],"generatesnitrosate.com":[367,370],"30sensualizeexpression.com":[367,370],"toxitabellaeatrebates306.com":[367,370],"tiktok.com":[367],"faptiti.com":[367],"vinstartheme.com":[367,411],"marksandspencer.com":[369],"digital.lasegunda.com":[369],"asia2tv.com":[369],"mixstreams.top":[369,415],"duracell.de":[369],"peliculas24.me":[369,392],"do7go.com":[369,394],"doply.net":[369,394],"festival-cannes.com":[369],"poli-vsp.ru":[369],"stowarzyszenie-impuls.eu":[369],"citroen.pl":[369,497],"news24.jp":[369],"gaminplay.com":[369],"4media.com":[369],"dicasdevalor.net":[369],"singingdalong.blogspot.com":[371,393],"blitzrechner.de":[372],"yuque.com":[372],"explore.com":[372],"foodrepublic.com":[372],"ggulpass.com":[373],"mimaletamusical.blogspot.com":[373],"dailynews.us.com":[374],"downloadtutorials.net":[375,472],"zeeebatch.blogspot.com":[381],"wasserstoff-leitprojekte.de":[384],"tecmundo.net":[385],"loveplay123.com":[386],"erovideoseek.com":[388],"gats.io":[388],"bikesell.co.kr":[388],"ohli365.vip":[389],"enjoytaiwan.co.kr":[389],"web.facebook.com":[390],"www.facebook.com":[390,391],"resourcepack.net":[392,426],"justswallows.net":[394],"telenovelas-turcas.com.es":[394,409],"ntuplay.xyz":[395],"nsfwzone.xyz":[396],"qidian.com":[397],"nicekkk.com":[398],"tips97tech.blogspot.com":[398],"broflix.cc":[399],"audiologyresearch.org":[405],"pancreas.ro":[406],"racevpn.com":[406],"mangareader.to":[407],"teamkong.tk":[408],"vtube.network":[410],"mskmangaz.blogspot.com":[412],"v6embed.xyz":[413,414],"ymovies.vip":[415],"aniwatchtv.to":[415],"maxedtech.com":[416,473],"mineskin.org":[417],"gmarket.co.kr":[418,493],"stblion.xyz":[419],"2mnews.ro":[421],"adevarurisecrete.com":[421],"popcornmovies.io":[422,423,424,425],"daya-jewelry.com":[427],"esscctv.com":[428],"rocklyric.jp":[429,430],"j-lyric.net":[431,432],"kashiland.jp":[433],"vixcloud.co":[434],"tools.jabrek.net":[435],"sporttotal.tv":[436,548],"lofi-prodigy.com":[437],"tapology.com":[438],"time.is":[438],"tracklock.gg":[438],"tvpassport.com":[438],"punto-informatico.it":[439],"columbiaspectator.com":[442],"mediafire.com":[443],"searchenginewatch.com":[444],"b4usa.com":[445],"webcodegeeks.com":[446],"protest.eu":[448],"opedge.com":[449],"ultimate-bravery.net":[449],"pokemonforever.com":[450],"siliconinvestor.com":[451],"howjsay.com":[452],"insurance-corporate.blogspot.com":[453],"radioony.fm":[454],"cmjornal.pt":[455],"funnyordie.com":[456],"mmamania.com":[456],"racked.com":[456],"athletic.net":[457],"cinemablend.com":[458,559],"chimica-online.it":[459],"lifo.gr":[460],"livescience.com":[461,559],"creativebloq.com":[461,559],"bitblokes.de":[462],"ajanstv.com.tr":[464],"theitaliantimes.it":[465],"nfltraderumors.co":[466],"japan-academy-prize.jp":[469],"keybr.com":[470],"trojmiasto.pl":[471],"miniminiplus.pl":[474],"infoplease.com":[475],"metropoliaztm.pl":[476],"segnidalcielo.it":[479],"kamerabudaya.com":[480],"mimikama.org":[481],"langweiledich.net":[481],"fxstreet.com":[482],"lokercirebon.com":[483],"visaonoticias.com":[484],"iphonecake.com":[485],"audiostereo.pl":[488],"guides4gamers.com":[489],"sovetromantica.com":[490],"tutoganga.blogspot.com":[491],"allsmo.com":[492],"zerohedge.com":[494],"lowkeytech.com":[500],"techsini.com":[501],"yamibo.com":[502],"epn.bz":[504],"wenku.baidu.com":[506],"linkmate.xyz":[508],"coolwallpapers.me":[509],"fnbrjp.com":[510],"ggwash.org":[511,512],"swtorlogs.com":[513],"azcentral.com":[514],"burlingtonfreepress.com":[514],"caller.com":[514],"cantondailyledger.com":[514],"chillicothegazette.com":[514],"currentargus.com":[514],"delmarvanow.com":[514],"desmoinesregister.com":[514],"eveningtribune.com":[514],"examiner-enterprise.com":[514],"gastongazette.com":[514],"jacksonsun.com":[514],"milforddailynews.com":[514],"newbernsj.com":[514],"news-journalonline.com":[514],"portclintonnewsherald.com":[514],"postcrescent.com":[514],"press-citizen.com":[514],"pressconnects.com":[514],"ruidosonews.com":[514],"sj-r.com":[514],"starcourier.com":[514],"sturgisjournal.com":[514],"theadvertiser.com":[514],"theleafchronicle.com":[514],"thenews-messenger.com":[514],"thenewsstar.com":[514],"vcstar.com":[514],"jamilacuisine.ro":[515,516],"memoryhackers.org":[517],"sneakernews.com":[518],"myfreemp3juices.cc":[519],"ikorektor.pl":[521],"mcskinhistory.com":[522],"harvardmagazine.com":[523],"cattime.com":[524],"gnome-look.org":[525,526],"linux-apps.com":[525,526],"oreilly.com":[527],"seexh.com":[528],"valuexh.life":[528],"xhbranch5.com":[528],"xhplanet2.com":[528],"getemoji.com":[529],"heidisql.com":[530],"pagesix.com":[531],"moovitapp.com":[532],"vidstreaming.xyz":[533],"movie-web.app":[534],"scenexe.io":[535],"puzzle-shakashaka.com":[537],"vnexpress.net":[538],"xanimu.com":[539],"cosxplay.com":[539],"noicetranslations.blogspot.com":[540],"timeanddate.de":[541],"timeanddate.no":[541],"veev.to":[544],"openanesthesia.org":[545],"jio.pftv.ws":[546],"wallpapercat.com":[547],"labreakfastburrito.com":[549],"duckduckgo.com":[550],"zeustranslations.blogspot.com":[551],"bangkokpost.com":[553],"qrcode.best":[554],"ficbook.net":[555],"nichepcgamer.com":[556],"arcanum.com":[557],"mindmegette.hu":[558],"theweek.com":[559],"whattowatch.com":[559],"cografyahocasi.com":[561],"sflix.gd":[562,563]},"not":{"app.filen.io":[48]}});
