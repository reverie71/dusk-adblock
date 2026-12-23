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
})({"fixes":[["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false}","1year"],["cookie","tm_cookie_setting","Analytics","","","reload","1"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["click",["button.reject-all"]],["local","gdpr-done","true"],["local","cookiesSettings","{\"remarketing\":false,\"personalisation\":false,\"statistics\":false}"],["click",["a.btn--primary"]],["cookie","cc_analytics","0","",""],["cookie","cc_essential","1","",""],["cookie","consent_setting","analytics%3A0%7Cfunctional%3A1%7Cmarketing%3A0","","","reload","1"],["cookie","euconsent-v2","CP20-YAP20-YAAKAyBENAfEgAAAAAAAAAAwIAAAI8gBAGfAR4AAA.YAAAAAAAAAAA","1year"],["local","_cmpRepromptHash","CP20-YAP20-YAAKAyBENAfEgAAAAAAAAAAwIAAAI8gBAGfAR4AAA.YAAAAAAAAAAA.1.l4yppBwRRyXiPrnFNrkJzQ==.P21TmRP21TmRAKAaAB4AAAAA"],["local","noniabvendorconsent","P21TmRP21TmRAKAaAB4AAAAA"],["cookie","consentUUID","cefc5c9f-0e4c-4d6f-ad00-41a1e49409ed_27_29"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["cookie","gsbbanner","closed"],["local","cookie_consent","{\"consent\":true,\"necessary\":true,\"preference\":false,\"statistics\":false,\"marketing\":false}"],["cookie","cookieConsent","technical=true&analytics=false&advertising=false"],["cookie","acceptTracking","{\"technical\":true,\"analytics\":false,\"advertising\":false}"],["cookie","cookiePolicy","{\"accepted\":true,\"technical\":true,\"statistics\":false,\"marketing\":false,\"expire\":$now$}","","","domain","abw.by"],["local","cookie.settings","{\"required\":true,\"experience\":false,\"performance\":false,\"analytics\":false,\"date\":$now$,\"version\":1}"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["click",["button[data-tracking-name=\"cookie-preferences-mloi-initial-opt-out\"]"]],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","OptanonConsent","isMarketing=0&isStatistic=0"],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","ka3kaaa","$now$#REFUSE_ALL"],["cookie","gdpr_consent","necessary%3D1%26analytics%3D0","","","domain","tvprofil.com","reload","1"],["cookie","cookiesjsr","%7B%22functional%22%3Afalse%2C%22analytics%22%3Afalse%2C%22facebook_pixel%22%3Afalse%2C%22recaptcha%22%3Afalse%2C%22gtag%22%3Afalse%2C%22video%22%3Afalse%7D"],["local","reduxStore","{\"tracking\":{\"consents\":{\"All\":false,\"functional\":false,\"Segment.io\":false},\"dialog\":{\"open\":false,\"dirty\":false},\"isConfigured\":true},\"loyalty\":{\"hasSeenLoyaltyPage\":false}}"],["cookie","cookiesettings","block:performance,marketing","1year","","reload","1"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",["#didomi-notice-disagree-button"]],["cookie","pr-cookie-consent","[]","","","domain",".craftelier.com"],["click",["button#cookie-dismiss"],"!cookie:cookie-consent","1000"],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["local","82-consent-v1","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"decided\":true}"],["cookie","CONSENTMGR","c1:1|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c14:0|c15:0|c16:0|ts:$now$|consent:true|id:0"],["cookie","dav-cookie-banner-already-shown","$now$"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["local","cookieConsent","{\"analytics\":false,\"functional\":false,\"marketing\":false}"],["cookie","cookieconsent_status","deny","",""],["cookie","cookieconsent_preferences_disabled","analytics,marketing,functionality"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["div[data-project=\"mol-fe-cmp\"] button[class*=\"consent\"]:not([class*=\"reject\"])"]],["cookie","OptanonConsent","groups=C0004%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1%2CSTACK42%3A0","1year"],["cookie","eupubconsent-v2","CPt6LrpPt6LrpAcABBENDKCgAAAAAAAAAAYgGBtX_T5eb2vj-3ZcN_tkaYwP55y3o2wzhhaIke8NwIeH7BoGJ2MwvBV4JiACGBAkkiKBAQVlHGBcCQAAgIgRiSKMYk2MjzNKJLJAilMbO0NYCD9mnkHT2ZCY70-uO__zvneAAAAYJABAXmKgAgLzGQAQF5joAIC8yUAEBeZSACAvMAAA.YAAAAAAAAAAA","1year","","reload","1"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","opt_out","analyse,werbe"],["cookie","euconsent-v2","CPuy0IAPuy0IAAHABBENDNCgAAAAAAAAAAAAJNFB_G5cSWNhOHJvY9tUaQ0HwFR4o6AgDgCZA4wBCRIAMIwF0GAAIEBAIAgAAAAEAAJAAAAEAAHAAAAAAIEBASCIAEAAIBAAICAAAAABQgAACABJGwAAEAAAAEQEABQAgAIAQBuAQEAAAAAAAAAAAAgBAABBAAAAAAAgAAAIAAAAAAgAEAAAAAAAAAAAABAAEAAAAAEAAABIaADAAEExRUAGAAIJihIAMAAQTFEQAYAAgmKMgAwABBMUdABgACCYpCADAAEExSUAGAAIJilIAMAAQTFA.YAAAAAAAAAAA"],["cookie","p","eyJnZHByX3RwIjoyLCJnZHByX3AiOjF9","1year","","reload","1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["local","cookieSettings","{\"technical\":true,\"bugsnag\":false,\"adjust\":false}"],["click",["button[aria-label=\"Continua senza accettare\"]"]],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:1}","1year"],["cookie","notion_check_cookie_consent","true","",""],["cookie","notion_cookie_consent","{%22id%22:%2282a41727-b652-4011-a0a4-13a4499c039a%22%2C%22permission%22:{%22necessary%22:true%2C%22preference%22:true%2C%22performance%22:false%2C%22targeting%22:false}%2C%22policy_version%22:%22v8%22}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookieAndReload","sv-cookie-consent","true","",""],["click",[".call"]],["click",["#cl-consent button[data-role=\"b_decline\"]"]],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","sj_consent_v1","%7B%22consent%22%3A%7B%22PERSONALIZATION%22%3Afalse%2C%22MARKETING%22%3Afalse%7D%2C%22uuid%22%3A%22d599dc64-52b7-4dc7-bff3-1e18d5cebc1a%22%7D"],["click",["button#pt-accept-all"]],["cookie","vl-cookie-consent-cookie-consent-date","$now$"],["cookie","vl-cookie-consent-cookie-consent","true","",""],["cookie","vl-cookie-consent-functional","true","",""],["click",["[for=\"checkbox_niezbedne\"]","[for=\"checkbox_spolecznosciowe\"]",".btn-primary"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","CookieConsent","1.0.0.0.0"],["cookie","user","%7B%22necessary%22%3Atrue%2C%22preferences%22%3Afalse%2C%22statistics%22%3Afalse%2C%22marketing%22%3Afalse%7D"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","user_preferences","{\"necessary\":\"on\",\"marketing\":\"off\",\"analytics\":\"off\",\"preferences\":\"off\",\"unclassified\":\"off\"}"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["click",["button[title=\"Godta alle\"]"],"","1000"],["click",[".btns-container > button[title=\"Tilpass cookies\"]"],"","1000"],["click",["2000",".pm-main > .type-box:nth-of-type(1) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(2) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(3) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(4) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100","button.sp_choice_type_SAVE_AND_EXIT"]],["cookie","notice_gdpr_prefs","0,1,2::implied"],["cookie","notice_preferences","2:"],["cookie","cmapi_cookie_privacy","permit 1,2,3"],["cookieAndReload","privacyConsent_version","1","",""],["cookie","privacyConsent","false","",""],["cookie","qubitconsent","Declined"],["cookie","qubitconsent_version","2.0.0"],["cookie","privacyConsent_type","explicit"],["cookie","cookiesAccepted","%7B%22necessary%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%7D"],["click",["button[data-cy=\"cookie-banner-necessary\"]"]],["local","consents","{\"*\":true}"],["click",[".cky-btn-accept"]],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","omCookieConsent","group-1.1,group-3.1,dismiss"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","CookieConsent","necessary:true%2C%20preference:true%2C%20statistics:false%2C%20marketing:false"],["click",["button[id=\"ue-accept-notice-button\"]"],"","2000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["cookie","euconsent-v2","CQXRZAAQXRZAAD3ACQCSB6FsAP_gAEPgAATIJNQJgAFAAQAAqABkAEAAKAAZAA0ACSAEwAJwAWwAvwBhAGIAQEAggCEAEUAI4ATgAoQBxADuAIQAUgA04COgE2gKkAVkAtwBeYDGQGWAMuAf4BAcCMwEmgSrgKgAVABAADIAGgATAAxAB-AEIAI4ATgA7gCEAEWATaAqQBWQC3AF5gMsAZcBKsAA.YAAAAAAAAWAA","","","domain","seznam.cz"],["click",[".szn-cmp-dialog-container >>> button[data-testid=\"cw-button-agree-with-ads\"]"],"","2000"],["cookie","consentUUID","4faab741-5ce6-430f-b701-df2242b1ff3d_34_38"],["cookie","consentUUID","a673c12a-841c-4ef9-9019-1cecb12d7cdd_32_38"],["cookie","consentUUID","a8dac56d-c5d7-4a8a-bab2-da9eb2f28d08_34_38"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["local","userConsents","{\"functional-technology\":true}"],["click",["a[href=\"javascript:Didomi.setUserAgreeToAll();\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["click",["button[title=\"I Agree\"]"],"","1000"],["click",["button[title=\"AKZEPTIEREN UND WEITER\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["set","cmp_importvendors","{\"value\": [\"s23\",\"s2564\"]}"],["set","Object.prototype.hasConsent","trueFunc"],["set","cmp_autoreject","true"],["click",["button.accept-button"]],["click",["button[mode=\"primary\"]"],"","1000"],["click",["a.cmptxt_btn_no"],"","1000"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["click",["button.refuseAll"],"","1000"],["click",["button[data-tracking-name=\"cookie-preferences-sloo-opt-out\"]"],"","1000"],["click",["button[data-purpose=\"cookieBar.button.accept\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["cookieAndReload","tkConsentDiensteVonDrittanbietern","1","",""],["cookie","tkConsentNutzergerechteGestaltung","0","",""],["cookie","tkConsentWirtschaftlicherWerbeeinsatz","0","",""],["cookie","tkConsentSettingsSaved","v2"],["cookie","CONSENTMGR","c1:0%7Cc3:0%7Cc9:1%7Cts:$now$%7Cconsent:true","","","domain","www.tk.de"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","cookies-settings","{\"necessary\":true,\"functional\":false,\"statistical\":false,\"marketing\":false}"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button[id=\"cm-acceptNone\"]"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["a[href=\"javascript:Didomi.setUserDisagreeToAll()\"]"],"","1000"],["cookie","je-cookieConsent","necessary","","","domain","lieferando.de"],["cookie","customerCookieConsent","[{\"consentTypeId\":103,\"consentTypeName\":\"necessary\",\"isAccepted\":true,\"decisionAt\":\"$now$\"},{\"consentTypeId\":104,\"consentTypeName\":\"functional\",\"isAccepted\":true,\"decisionAt\":\"$now$\"},{\"consentTypeId\":105,\"consentTypeName\":\"analytical\",\"isAccepted\":false,\"decisionAt\":\"$now$\"},{\"consentTypeId\":106,\"consentTypeName\":\"personalized\",\"isAccepted\":false,\"decisionAt\":\"$now$\"}]","","","domain","lieferando.de"],["click",["cds-button[id=\"cookie-allow-necessary-et\"]"],"","1000"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","cookies-consent|kanga","1836378181|NECESSARY"],["click",["button[title=\"Consent and continue\"]"],"","1000"],["cookie","_consentCookie","{\"categories\":[\"required\"]}"],["cookie","cookie_consent_status","[\"necessary\"]","","","reload","1"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",["button[id=\"save-all-conditionally\"]"],"","1000"],["click",["a[onclick=\"AcceptAllCookies(true); \"]"],"","1000"],["cookie","VersionedCookieConsent","v:2,essential:1,analytics:0,social:0,perso_cont_ads:0,ads_external:0"],["cookie","cookie_agreement_version","cookie-agreement-V1","","","reload","1"],["cookie","cookiesjsr","%7B%22functional%22:false,%22gtag%22:false,%22recaptcha%22:false,%22addtoany%22:false,%22twitter%22:true,%22video%22:true,%22vimeo%22:true%7D"],["cookie","cookieConsents","{\"analytics\":false,\"marketing\":false,\"userPreferences\":false}"],["click",["button.cookieselection-confirm-selection"],"","1000"],["cookie","controlCookies","{\"functional\":true,\"analytics\":false,\"publicity\":false}"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","sj_consent_v1","%7B%22consent%22%3A%7B%22PERSONALIZATION%22%3Afalse%2C%22MARKETING%22%3Afalse%7D%2C%22uuid%22%3A%221%22%7D"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","consent_functional","DENY","",""],["cookie","consent_marketing","DENY","",""],["cookie","consent_technical","ALLOW","",""],["cookie","consent_version","2.8"],["cookie","cookie_consents","{\"essential\":true,\"functional\":false,\"analytical\":false,\"promotional\":false}","","","reload","1"],["cookie","ck_consent","AT","","","reload","1"],["local","privacy_preferences_2024-04","{\"required\":true,\"functional\":false,\"analytics\":false,\"marketing\":false}"],["click",["button#footer_tc_privacy_button_2"],"","1000"],["click",["div[data-id=\"refuse\"]"],"","1000"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","cs_cookie_prefs","[\"essential\"]"],["cookie","st_consent_v1","{\"necessary\":true,\"analytics\":false,\"ts\":1,\"gpc\":true}","",""],["click",["button.btn-accept-necessary"],"","1000"],["cookie","_uc","ad_storage=denied:analytics_storage=denied"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["button#popin-cookies-btn-refuse"],"","1000"],["click",["button.AP_mdf-accept"],"","1500"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookie_consent","\"analytics=-1\""],["click",["button[title=\"Aceptar y continuar\"]"],"","1000"],["cookie","consent-cookie-storage","{\"cookies-checkbox-essential\":true,\"cookies-checkbox-statistics\":false,\"cookies-checkbox-external-media\":true,\"cookies-checkbox-googlemaps\":true}"],["cookie","cookie_preference","[{\"key\":\"necessary\",\"value\":true},{\"key\":\"analytics\",\"value\":false},{\"key\":\"personalization\",\"value\":false},{\"key\":\"third-party\",\"value\":true}]"],["cookie","cookiejs_preferences","{\"preferences_selected\":true}"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button[data-testing=\"cookie-bar-deny-all\"]"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button.cm-btn-success"],"","1000"],["click",["a.p-cookie-layer__accept-selected-cookies-button[nb-cmp=\"button\"]"],"","1500"],["click",["button.btn_cookie_savesettings"],"","500"],["click",["button.btn_cookie_savesettings"],"","750"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button.cc-deny"],"","1000"],["cookie","dp_cookieconsent_status","{\"status\":\"approved\",\"checkboxes\":[{\"name\":\"statistics\",\"checked\":false},{\"name\":\"marketing\",\"checked\":false},{\"name\":\"googlemaps\",\"checked\":false},{\"name\":\"require\",\"checked\":true}]}"],["click",["button.consent-reject"],"","1500"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","nebo","{\"acceptance\":true,\"analytics\":false}"],["click",["div.approve.button"],"","1000"],["cookie","consent-studio__storage","[%22functional%22]"],["cookie","consent-studio__seen","1","",""],["cookie","consent-studio__consent-id","1","",""],["cookie","cookie_policy","true","",""],["cookie","cookie_policy_version","1.2"],["cookie","enabled_policies","[\"necessary\",\"functional\"]"],["click",["button.cookiebanner__buttons__deny"],"","1000"],["click",["button.button-refuse"],"","1000"],["click",["button[title=\"Pokračovať s nevyhnutnými cookies →\"]"],"","1000"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["a[aria-label=\"settings cookies\"]"],"","600"],["click",["a[onclick=\"Pandectes.fn.savePreferences()\"]"],"","750"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["cookie","GDPR_Consent","{\"essential\":true,\"functional\":true,\"analytical\":false,\"advertising\":false}"],["click",["button[data-cookieman-save]"],"","1000"],["cookie","cookieControlPrefs","[\"essential\"]"],["click",["a#CookieBoxSaveButton"],"","1000"],["click",["div#cookiescript_reject"],"","1000"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",["div.tvp-covl__ab"],"","1000"],["cookie","cookieConsent","{}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["click",["button#moreSettings"],"","600"],["click",["button#saveSettings"],"","750"],["click",["button[data-stellar=\"Secondary-button\"]"],"","1500"],["cookie","cookieconsent_mode","[]"],["click",["button[class=\"consent-button agree-necessary-cookie\"]"],"","1000"],["cookie","orejime","{\"google-analitics\":false,\"wordpress\":true}"],["cookie","_notified_","Cookies verified:"],["click",["button[data-test=\"cookie-finom-card-continue-without-accepting\"]"],"","2000"],["click",["button#declineButton"],"","1000"],["cookie","_pCookiesP","1","",""],["cookie","_pCookies","[\"2\",\"3\",\"1\"]"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","vzs_consent_necessary","granted"],["click",["button#consent_wall_optout"],"","1000"],["cookie","brd_cookie_consent","{\"name\":\"accept_mkt\",\"saved_at\":1,\"settings\":{\"necessary\":true,\"pers\":false,\"perf\":false,\"mkt\":false}}"],["click",["button#footer_tc_privacy_button_3"],"","1000"],["cookie","cookienote","set"],["click",["button[aria-label=\"vypnout personalizaci\"]"],"","1800"],["cookie","cookieInfo","ja"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["span.sd-cmp-2jmDj"],"","1000"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","gdpr","mandatory=1,marketing=0,media=1"],["click",["button.tarteaucitronDeny"],"","1800"],["click",["button[data-cookie_version=\"true3\"]"],"","1000"],["click",["button.button-tertiary"],"","600"],["click",["button[class=\"focus:text-gray-500\"]"],"","1000"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["cookie","ppw-cookie","{\"consents\":[12],\"uuid\":\"1\",\"acceptance-time\":\"1\"}"],["click",["button#denyBtn"],"","1000"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27}","1year"],["click",["a.cookie-settings"],"","700"],["click",["button.cookie-popup-close"],"","900"],["cookie","sc-ccv2","ack"],["cookie","cookies_and_content_security_policy","[]"],["click",["a[data-vtest=\"reject-all\"]"],"","2000"],["cookie","gdpr_c","c","","","reload","1"],["click",["button#_tealiumModalClose"],"","1000"],["cookie","gdprcookienotice","{\"date\":\"1\",\"necessary\":true,\"performance\":false,\"analytics\":false,\"marketing\":false}"],["click",["span.as-js-close-banner"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","cookie-consent","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\"}"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",["#cookiescript_reject"],"","500"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["cookie","consentCookie","{\"necessary\":\"NO_CHOICE\",\"functional\":\"DENIED\",\"performance\":\"DENIED\",\"targeting\":\"DENIED\",\"social\":\"DENIED\"}"],["click",["button#CTA_BUTTON_TEXT_CTA_WRAPPER"],"","2000"],["local","cookiesAllowed","[\"strictly\"]"],["local","cookie-preferences","{\"analytics-cookies\":false,\"profiling-cookies\":false}"],["local","cookie-notice-dismissed","true"],["local","cookie-notice-accepted-version","1"],["local","accepts-cookie-notice","true"],["click",["a.necessary_cookies"],"","1200"],["click",["button.cookies-btn"],"","1000"],["click",["span[data-ga-action=\"disallow_all_cookies\"]"],"","1000"],["click",["button[onclick=\"cancelCookies()\"]"],"","1000"],["click",["pnl-cookie-wall-widget >>> button.pci-button--secondary"],"","2500"],["click",["button#refuse-cookies-faldon"],"","1000"],["cookie","cookiebar_accept_functional","$now$"],["cookie","cookiebar_accept_version","20231122093052"],["cookie","onfy_consents","necessary=unbedingt_erforderliche_cookies&targeting=&functional=&performance="],["cookieAndReload","onfy_consents_version","2","",""],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookie","hol_CookiePreferences","{\"necessary\":true,\"analytics\":false,\"advertising\":false}"],["click",["#cmpwrapper >>> a.cust-btn[onclick*=\"__cmp('setConsent'"],"1)\"]","","1500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0"],["click",["a[fs-consent-element=\"deny\"]"],"","2000"],["click",["button.c_link"],"","1000"],["cookie","cookie-consent-1","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["[style] > [style] > s-button[data-testid=\"button--einstellungen-speichern\"] > button.s-button__button"]],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["[id=\"qc-cmp2-ui\"] [mode=\"secondary\"]"],"","2000"],["click",["[id=\"qc-cmp2-ui\"] button[class*=\"css-\"]:nth-of-type(1)"],"","3000"],["click",["button[id=\"didomi-notice-agree-button\"]"]],["local","acceptedCookies","{\"performance\":false,\"necessary\":true}"],["click",["#qc-cmp2-container #disagree-btn"],"","4000"],["click",["#notice button[title=\"Godkänn alla\"]"]],["cookieAndReload","cookie-preferences","{\"functionality\":true,\"advertising\":false,\"analytics\":false,\"socialMedia\":true,\"lastUpdated\":\"99999999999999\"}"],["click",[".cmp-banner .accept-all"]],["click",[".btn.btn-primary"]],["click",[".cmp-banner button.accept-all"]],["local","cookie_consent","{\"necessary\":true,\"functional\":true,\"analytics\":false,\"marketing\":false,\"timestamp\":\"$currentISODate$\"}"],["cookie","cookieyes-consent","consentid:0,consent:yes,action:yes,necessary:yes,functional:yes,analytics:no,performance:yes,advertisement:no,other:no"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","/copy|keydown/"],["stopOnRead","nocontextmenu"],["stopScript","document.onselectstart"],["stopListener","","mdp"],["stopOnWrite","document.onselectstart"],["stopOnWrite","disable_copy"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopScript","document.oncopy"],["stopScript","jQuery","copy"],["stopScript","jQuery","contextmenu"],["stopInterval","debugger"],["removeAttribute","oncontextmenu","body"],["removeAttribute","onkeydown"],["removeAttribute","oncontextmenu|onselectstart|style","#body_game"],["stopScript","disableSelection"],["stopOnWrite","disableSelection"],["set","console.clear","undefined"],["stopListener","copy","pagelink"],["stopScript","document.onkeypress"],["stopScript","document.body.oncontextmenu"],["stopScript","document.addEventListener","contextmenu"],["removeAttribute","oncontextmenu","#VdoPlayerDiv"],["stopOnRead","openOverlaySignup"],["removeText","script","preventDefault"],["stopTimeout","debugger"],["removeText","script","stopRefreshSite"],["stopListener","/contextmenu|copy/"],["stopListener","mousedown","dispatch"],["removeText","script","stopPrntScr"],["stopOnWrite","mensagem"],["removeText","script","contextmenu"],["stopListener","contextmenu","_0x"],["stopOnStack","document.addEventListener","preventDeleteDialog"],["set","devtoolsOpen","false"],["removeText","script","devtoolsDetector"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["stopInterval","devtool"],["stopTimeout","devtool"],["stopListener","afterKeydown"],["stopListener","keydown","void"],["stopListener","copy","void"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["stopOnRead","document.body.onselectstart"],["answerFetch","googlesyndication"],["stopInterval","DevToolsOpen"],["stopOnStack","$","/mainseto.js:286:1"],["removeText","script","contentprotector"],["replaceText","script","keydown","ooo"],["replaceText","script","onkeydown","ooo"],["replaceText","script","contextmenu","ccc"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["stopOnRead","oncontextmenu"],["stopListener","/contextmenu|copy|cut|key/","","elements","document"],["fastInterval","j.value--","1000","0.001"],["removeText","script","ctrlKey"],["set","document.onmousedown","trueFunc"],["stopListener","","blockEvent"],["replaceText","script","/\\be(vent)?\\.preventDefault\\(\\);?/g"],["removeText","script","'contextmenu'"],["stopListener","contextmenu","event.dispatch"],["removeAttribute","onpaste","input[onpaste=\"return false\"]","complete"],["stopOnRead","uxGuid"],["set","killads","true"],["set","PASSER_videoPAS_apres","0"],["stopTimeout","adsbygoogle"],["stopTimeout","AdBlocker"],["answerXhr","googlesyndication","length:10"],["removeText","script","__ADB_COOLDOWN__"],["replaceText","script","/^self\\./","(()=>{const a={apply:(a,e,o)=>(o[0]?.src?.includes?.(\"nitropay.com/ads\")&&setTimeout((()=>{window.nitroAds=window.nitroAds||{createAd:()=>{let n='function ye(e,t){var r;if(\"\"!=typeof t)return y.R.error(typeof t),y.R.error(t),null;const n=JSON.parse(JSON.stringify(t));if(t.acceptable)return null;if(t.sizes||=[],t.sizes&&t.sizes.length>0){const e=[];for(const r of t.sizes)2===r.length?e.push([Number(r[0]),Number(r[1])]):y.R.error(\"\");t.sizes=e}if(t.format&&t.format===w.e.Article)return(0,v.zL)(e,t,ve);if(t.format&&t.format===w.e.StickyStack)return(0,v.ek)(e,t,ve);if((0,c.zI)(t.format)||t.format===w.e.Rail){const n=me.findIndex((t=>e===t.id)),i=n>-1?me[n]:null;if(i&&i.createdAt&&Date.now()-i.createdAt<50)return y.R.debug(\"\"),null;const o=document.getElementById(e);if(o){try{y.R.debug(\"\"),o.remove(),i&&null!=(r=document.getElementById(i.id+\"\"))&&r.remove()}catch(e){y.R.debug(e)}return ve(e,t)}}return t.delayLoading?(0,v.hZ)(e,t,ve):t.format===w.e.SmartFlex?async function(e,t,r){const n=document.getElementById(e);if(!n)return y.R.warn(\"\"),[];t.format=w.e.SmartFlex,t.video||={},t.video.float=w.jz.Never;const i=[],o=W(n);if((o.width||o.maxWidth||window.innerWidth)<300)return y.R.warn(\"\"),n.remove(),[];n.style.maxWidth=\"\",n.style.width=\"\",n.style.height=\"\",n.style.display=\"\",n.style.flexWrap=\"\",n.style.flexDirection=\"\",n.style.placeContent=\"\";let l=document.getElementById(\"\");return l||(l=document.createElement(\"\"),l.id=\"\",n.appendChild(l)),t.sizes=L(n,{ignoreBounds:!0}),i.push(await r(\"\",t)),i}(e,t,ve):(y.R.getLevel()===y.R.levels.TRACE&&console.log(\"\",{id:e,originalOptions:n,options:t}),ve(e,t))}'},siteId:1487,addUserToken:()=>{},clearUserTokens:()=>{},blocklist:[],queue:[],loaded:!0,version:\"20251114 2dd5c12\",geo:\"\"}}),1e3),Reflect.apply(a,e,o))};window.HTMLBodyElement.prototype.appendChild=new Proxy(window.HTMLBodyElement.prototype.appendChild,a)})();self.","sedCount","1"],["stopTimeout",".getState();","4500"],["stopTimeout","holidAds"],["local","jelonka_news_ad_access_gate_first_detected_at","$now$"],["local","jelonka_news_ad_access_gate_soft_dismissed_at","$now$"],["stopOnRead","addLink"],["set","valid_user","true"],["stopOnRead","_sp_._networkListenerData"],["stopScript","jQuery","undefined"],["stopTimeout","()","2000"],["stopOnRead","ABDSettings"],["stopOnWrite","hidekeep"],["stopScript","jQuery","restriction"],["stopTimeout","()","1500"],["set","abd","false"],["stopTimeout","adsBlocked"],["set","detectPrivateMode","noopFunc"],["stopTimeout","loginModal","500"],["stopOnRead","__cmpGdprAppliesGlobally"],["stopTimeout","__ext_loaded"],["stopTimeout","faq/whitelist"],["stopOnRead","abStyle"],["stopTimeout","offsetHeight"],["stopOnRead","ga_ExitPopup3339"],["stopListener","","t.preventDefault"],["stopScript","jQuery","ai_adb"],["stopListener","copy","replaceCopiedText"],["stopScript","$","undefined"],["stopOnWrite","ondragstart"],["set","better_ads_adblock","0"],["stopScript","document.addEventListener"],["stopTimeout","body"],["stopListener","","ads"],["stopOnRead","document.body.setAttribute"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onkeydown|onmousedown"],["stopScript","jQuery","disable_hot_keys"],["stopListener","contextmenu","a"],["removeAttribute","onselectstart|ondragstart|oncontextmenu","div.story_text","complete"],["stopOnRead","document.body.oncopy"],["removeAttribute","oncontextmenu|ondragstart"],["stopScript","document.getElementById","adblock"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopScript","$","juicyads"],["stopEvalIf","oncontextmenu"],["stopListener","","adtoniq"],["stopOnWrite","FuckAdBlock"],["stopTimeout","adStillHere"],["removeAttribute","oncontextmenu|onMouseDown|style"],["stopScript","$","Adblock"],["removeAttribute","oncontextmenu|oncopy"],["stopListener","/contextmenu|cut|copy|paste/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart","body"],["set","getSelection","undefined"],["stopListener","/contextmenu|mousedown/"],["set","document.onkeydown","null"],["stopOnRead","admrlWpJsonP"],["stopScript","addEventListener","adsbygoogle.length"],["stopListener","/dragstart|keyup|keydown/"],["removeAttribute","oncontextmenu|ondragstart|oncopy|oncut",".select-none","stay"],["stopTimeout","ads"],["removeAttribute","oncontextmenu|onDragStart|onselectstart"],["stopListener","load","adLazy"],["removeAttribute","style","body[style=\"user-select: none;\"]","stay"],["stopOnRead","b2a"],["removeAttribute","oncopy|oncut|onselectstart|style|unselectable","body","stay"],["set","document.body.oncut","null"],["set","document.body.oncopy","null"],["stopListener","/copy|cut|selectstart/"],["stopTimeout","donation-modal"],["stopScript","update_visit_count"],["stopTimeout","onscroll","5500"],["stopTimeout","login","5000"],["stopScript","showAdblockerModal"],["local","simple-funnel-name","$remove$"],["removeText","script","/setTimeout.*style/"],["stopScript","document.addEventListener","onkeydown"],["removeAttribute","oncontextmenu|ondragstart|onkeydown|onmousedown|onselectstart|onselect|oncopy|onbeforecopy|onmouseup"],["removeAttribute","oncontextmenu|ondragstart|onselectstart","body","complete"],["stopOnStack","document.createElement","createAdblockFallbackSubscribeToProtopageAdDiv"],["stopTimeout","gnt_mol_oy"],["stopTimeout","adsok"],["removeClass","disable-selection","body"],["stopListener","/contextmenu|keydown|keypress|copy/"],["removeText","script","/adblock/i"],["stopInterval","/_0x|devtools/"],["stopListener","DOMContentLoaded","ready"],["set","document.body.oncopy","null","3"],["set","document.body.onselectstart","null","3"],["set","document.body.oncontextmenu","null","3"],["fastInterval","Clipboard","1000","0.001"],["stopListener","keydown","keyCode"],["set","Object.prototype._detectLoop","noopFunc"],["cookie","ezgwcc","1","",""],["stopOnStack","console.clear"],["stopListener","contextmenu","undefined"],["stopScript","document.createElement","admiral"],["removeText","script","btnHtml"],["fastTimeout","count"],["set","document.oncopy","noopFunc"],["removeText","script","/$.*ready.*setInterval/"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["removeText","script","disable_copy"],["removeText","script","nocontext"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopListener","DOMContentLoaded","ads"],["stopInterval","ads"],["set","placeAdsHandler","noopFunc"],["session","adblock","true"],["stopTimeout","adsbygoogle","2000"],["removeText","script","ab927c49cf1b"],["removeText","script","adblock"],["cookie","_ad","0","",""],["fastInterval","loadexternal","1000"],["stopScript","document.onkeydown","disableCTRL"],["removeText","script","keyCode"],["stopListener","contextmenu","return\"undefined\""],["click",[".seo-landing-modal-cancel-btn .design-system-button-container"],"","500"],["removeText","script","/adbl/i"],["stopScript","document.oncontextmenu","preventDefault"],["local","reference_offer","__q_objt|{\"offer_type\":\"PROMOTION\"}"],["local","show_offer","__q_bool|0"],["local","show_offer_timestamp","__q_numb|9999999999999"],["stopListener","mousedown","function(t)"],["removeText","script","onerror"],["local","android-install-modal-skipped-until","9999999999999"],["removeClass","modal-open","body"],["removeClass","darken","body"],["replaceArgument","navigator.registerProtocolHandler","0","noopFunc","condition","mailto"],["cookie","FTR_Article_PageView","2","",""],["click",["div[id^=\"alia-popup-root-alia-\"] div[aria-label=\"Close popup\"]"]]],"sites":{"tme.com":[0],"tele2.nl":[1],"apoteket.se":[2],"euroatla.pt":[2],"harzwasserwerke.de":[2],"werkenbijlidl.nl":[2],"consent.yahoo.com":[3],"vivantis-shop.at":[4,5],"e-shop.leonidas.com":[6,7,8],"bever.nl":[9],"forums.tomsguide.com":[10,11,12],"tomsguide.com":[13,433,555],"1001jeux.fr":[14,66,67],"1001pelit.com":[14,66,67],"elkspel.nl":[14,66,67],"giochixl.it":[14,66,67],"spelo.se":[14,66,67],"vkmag.com":[14,49,50],"webuyanycar.com":[14],"consent.ladbible.com":[15,16],"consent.unilad.com":[15,16],"consent.tyla.com":[15,16],"deejay.it":[17],"bne-portal.de":[18],"vadhander.kramfors.se":[19],"govirtuo.com":[20,21],"abw.by":[22],"onelink.to":[23],"bitget.com":[24,27],"uber.com":[25,133],"ubereats.com":[25,133],"obi.si":[26],"unka.bilecik.edu.tr":[28],"vous.sncf-connect.com":[29],"tvprofil.com":[30],"flibco.com":[31],"godtlevert.no":[32],"potilaanlaakarilehti.fi":[33],"pieces24.be":[34,35],"piecesauto24.com":[34,35,297],"guce.yahoo.com":[36],"craftelier.com":[37],"etos.nl":[38],"ploonk.fr":[39],"82-0.com":[40],"bahn.de":[41],"alpinclub-berlin.de":[42],"etudiant.gouv.fr":[43],"parcoursup.gouv.fr":[43],"perspektywy.pl":[44],"happy-420.de":[45,46],"hawle.de":[45,244],"erneuerbare-energien-aktuell.de":[47],"hornetsecurity.com":[47],"zahnspange-oelde.de":[47],"dailymail.com":[48],"asialadies.de":[51],"dominanteladies.de":[51],"fkk24.de":[51],"tattooladies.de":[51],"zaertlicheladies.de":[51],"1a-singleboerse.de":[52],"1a-stellenmarkt.de":[52],"europe1.fr":[53,119,150],"etsy.com":[54],"thuisbezorgd.nl":[55,56,57,224],"abola.pt":[58,474],"watson.ch":[58,423],"theverge.com":[58,441],"tunein.com":[58],"uefa.com":[58,130],"dicebreaker.com":[59,60],"thepopverse.com":[59,60],"app.solit-kapital.de":[61],"cmp.sky.it":[62],"stadtmobil.de":[63],"notion.so":[64,65],"viss.nu":[68],"consent-pref.trustarc.com":[69],"calciomercato.com":[70],"monocerus.pl":[71],"sj.se":[72,170],"eunews.it":[73],"omgevingsloketinzage.omgeving.vlaanderen.be":[74,75,76],"pip.gov.pl":[77],"dosenbach.ch":[78],"dw.com":[78,126,127],"hermann-saunierduval.it":[79],"protherm.cz":[79],"ab.gr":[80],"collectibles.mclaren.com":[81],"quotidiano.net":[82],"beauxarts.com":[83],"beinsports.com":[83],"idealista.it":[83],"lejdd.fr":[83,118],"la-croix.com":[83],"lesnumeriques.com":[83],"marieclaire.fr":[83],"meteofrance.com":[83],"orange.fr":[83],"programme-television.org":[83,119],"tether.to":[84],"chron.com":[85],"greenwichtime.com":[85],"cmpv2.finn.no":[86],"cmp.e24.no":[87,88],"cmp.minmote.no":[87,88],"sap.com":[89,90,91],"oxxio.nl":[92,93,94,95,96],"fishingclash.game":[97],"remarkable.com":[98],"if-cdn.com":[99],"glowfestival.fi":[100],"omropfryslan.nl":[101],"spieljochbahn.at":[102],"ozap.com":[103],"le10sport.com":[103],"sourcepoint.n-tv.de":[104,131],"liverpoolworld.uk":[105],"londonworld.com":[105],"manchesterworld.uk":[105],"walesworld.com":[105],"warwickshireworld.com":[105],"leabank.no":[106],"elmundo.es":[107,119],"neumann.com":[108],"seznam.cz":[109],"cmp.seznam.cz":[110],"pcwelt.de":[111],"familie.de":[112],"n-tv.de":[113],"derstandard.at":[114],"movieplayer.it":[115],"multiplayer.it":[115],"skuola.net":[115,382],"weather.com":[116],"idnes.cz":[117],"actu.fr":[118],"bt.se":[118],"cas.sk":[118],"challenges.fr":[118],"ciclismoafondo.es":[118],"ebuyclub.com":[118],"eldiario.es":[118],"expressen.se":[118],"folkbladet.nu":[118],"france.tv":[118],"hoy.es":[118],"lalibre.be":[118],"laverdad.es":[118],"leparisien.fr":[118],"lesoir.be":[118,447],"marianne.cz":[118],"moviepilot.de":[118],"nieuwsblad.be":[118],"sncf-connect.com":[118],"tijd.be":[118,149],"video-streaming.orange.fr":[118],"lemon.fr":[119],"njpbs.org":[120],"cmpv2.foundryco.com":[121],"cmpv2.infoworld.com":[121],"sp-cdn.pcgames.de":[122],"lekiaviation.com":[123],"lotto.pl":[123],"kaerntnerjobs.at":[124],"octopusenergy.de":[125],"consent.caminteresse.fr":[128],"the-express.com":[129],"bluray-disc.de":[130],"elio-systems.com":[130],"dewezet.de":[131],"dnn.de":[131],"op-marburg.de":[131],"ostsee-zeitung.de":[131],"sn-online.de":[131],"waz-online.de":[131],"sinergy.ch":[132],"poco.de":[134,136],"moebel.de":[135,136],"moebel24.at":[135,136],"bike-magazin.de":[137],"connect.de":[137],"tk.de":[138,139,140,141],"www.tk.de":[142],"acmemarkets.com":[143],"khanacademy.org":[143],"n26.com":[143],"omnipod.com":[143],"pluto.tv":[143],"swisspass.ch":[143],"yoigo.com":[143],"incorez.com":[144],"timenterprise.it":[144],"hammerphones.com":[145],"cornwalllive.com":[146,147],"tuttoeuropei.com":[146,147],"austrian.com":[148],"orf.at":[149],"lieferando.de":[151,152,224],"elisa.ee":[153],"baseendpoint.haeuser.de":[154],"baseendpoint.stern.de":[154],"kanga.exchange":[155],"sp-manager-magazin-de.manager-magazin.de":[156],"blb-tourismus.de":[157],"bencebutor.hu":[158],"auto-medienportal.net":[159],"gmx.ch":[160],"mojehobby.pl":[161],"albert.cz":[162],"fass.se":[163],"lcp.fr":[164],"portal.newdaycards.com":[165],"landkreis-kronach.de":[166],"lisbonsaobentohotel.pt":[167],"metro.de":[168],"metro.rs":[169],"eobuv.sk":[171],"epantofi.ro":[171],"epapoutsia.gr":[171],"huk24.de":[172,173,174,175,316],"rooader.pl":[176],"fastweb.it":[177],"aelia.pl":[178],"budni.de":[179],"midasbuy.com":[180],"deterraskoning.nl":[181],"ventilatieland.nl":[182],"slightlytechnical.rs":[183],"vias.be":[184],"jobagent.ch":[185],"coolinarika.com":[186],"horsch.com":[187],"terchemicals-cee.com":[187],"terasiapacific.com":[187],"podleze-piekielko.pl":[187],"tgvinoui.sncf":[188],"l-bank.de":[189],"eok.ee":[190],"kubinaut.de":[191],"spp.nextpit.es":[192],"artvertisement.de":[193],"masmovilpanama.com":[194],"gov.ie":[195],"tonyschocolonely.com":[196],"lexibo.com":[196],"turncamp.com":[197],"seduo.cz":[198],"cv.lv":[198],"dirbam.lt":[198],"pamiatki.pl":[199],"initse.com":[200],"easyparts-recambios.es":[201,202],"tuttoautoricambi.it":[203,549],"pecasauto24.pt":[203,549],"piecesauto24.lu":[203,549],"rezervesdalas24.lv":[203,549],"cirrosi.com":[204],"attiva-mente.info":[204],"eingutertag.org":[205],"fayn.com":[206],"swffm.de":[207],"sklavenitis.gr":[208],"veiligverkeer.be":[209],"proteincompany.no":[210],"mfr.fr":[211],"iwabijoux.cz":[212],"bodysalon.cz":[212],"thkadan.cz":[212],"mobilservis.sk":[212],"nebo.app":[213],"etransport.pl":[214],"happysoaps.com":[215,216,217],"ananas.rs":[218,219,220],"airbaltic.com":[221],"zorgzaam010.nl":[222],"privacy.bazar.sk":[223],"fortuneo.fr":[225],"dpd.com":[226],"finlayson.fi":[227,228],"cowaymega.ca":[227,228],"belleek.com":[229],"loopearplugs.com":[229,230],"letec.be":[231],"autobahn.de":[232],"javeahouses.com":[233],"ecmrecords.com":[234],"koch-mit.de":[234],"aerotime.aero":[235],"intersport.gr":[236],"alumniportal-deutschland.org":[237],"tvp.pl":[238],"tvpparlament.pl":[238],"cunardcruceros.com":[239],"ceneo.pl":[240],"eon.pl":[241,242],"mega-image.ro":[243],"clickdoc.fr":[245],"europemetalfil.fr":[246],"silkeborgcaravancenter.dk":[247],"bronderslevcaravan.dk":[247],"finom.co":[248],"jysk.nl":[249],"dibaq.com":[250,251],"boohooman.com":[252,253],"arkenzoo.se":[254],"bildconnect.de":[255],"m2m-mobil.de":[255],"brightdata.com":[256],"cdiscount.com":[257],"becker-antriebe.shop":[258],"nemck.cz":[259],"rehadat-gkv.de":[260],"swedbankrobur.se":[261],"skurupssparbank.se":[261],"roslagenssparbank.se":[261],"kindaydresparbank.se":[261],"sparbankennord.se":[261],"swedbank.no":[261],"topannonces.fr":[262],"keiju.fi":[263],"puolenkuunpelit.com":[263],"sydanmerkki.fi":[263],"verkkokauppatukku.fi":[263],"buyzoxs.de":[264],"interieur.gouv.fr":[265],"toureiffel.paris":[265],"economie.gouv.fr":[265],"education.gouv.fr":[265],"livoo.fr":[265],"su.se":[265],"digitalo.de":[266],"teichitekten24.de":[267,268],"koempf24.de":[267,268],"asnbank.nl":[269],"stadtwerke-bonn.de":[270],"kfzparts24.de":[271],"napakka.fi":[272],"ubb-pensions.bg":[273,274],"supply.amazon.com":[275],"diazfloristasestrella.com":[276],"sumoingenio.com":[276],"elserratplanoles.com":[276],"afplr.fr":[276],"agiratou.com":[276],"ayudatranspersonal.com":[276],"caleulalia.com":[276],"cande-sur-beuvron.com":[276],"casadelaveiga.com":[276],"cortilar.com":[276],"glaskogen.se":[276],"helux.se":[276],"informamiele.it":[276],"e-jumbo.gr":[277],"printsimple.eu":[278],"tracfone.com":[279],"weareethos.com":[280],"rai.it":[281],"hs-coburg.de":[282],"hs-rm.de":[282],"uni-ulm.de":[282],"zen.com":[283],"erlebnissennerei-zillertal.at":[284],"swiss-sport.tv":[285],"targobank-magazin.de":[286],"adisfaction.ch":[287],"shop.mango.com":[288],"washingtonpost.com":[289],"nomorobo.com":[290],"evernote.com":[291,292,293,294],"collinsaerospace.com":[295],"radioapp.lv":[296],"setasdesevilla.com":[298],"postnl.be":[299],"sacyr.com":[300],"natgeojunior.nl":[301,302],"onfy.de":[303,304],"totalmoney.pl":[305,306,307,308],"deliciousmagazine.pl":[305,306,307,308],"dailywrap.ca":[306,307,308],"dailywrap.uk":[306,307,308],"hukumonline.com":[309],"nwzonline.de":[310],"abtsgmuender-bank.de":[311],"bank1saar.de":[311],"die-raiffeisenbank.de":[311],"eckernfoerder-bank.de":[311],"frankfurter-volksbank.de":[311],"gestalterbank.de":[311],"muenchner-bank.de":[311],"raiba-gh.de":[311],"raiba-grimma.de":[311],"raiba-rastede.de":[311],"raiba-smue-stauden.de":[311],"raiba-suedhardt.de":[311],"raibacalw.de":[311],"raibadirekt.de":[311],"raibahallertau.de":[311],"raiffeisenbank-gruibingen.de":[311],"raiffeisenbank-regensburg.de":[311],"raiffeisenbankersingen.de":[311],"rb-af.de":[311],"rb-alw.de":[311],"rb-arnstorf.de":[311],"rb-bad-saulgau.de":[311],"rb-dietersheim.de":[311],"rb-eggenthal.de":[311],"rb-kirchweihtal.de":[311],"rb-koetzting.de":[311],"rb-oberaudorf.de":[311],"rb-pfaffenhausen.de":[311],"rb-reute-gaisbeuren.de":[311],"rb-sobland.de":[311],"rbbai.de":[311],"rbleezen.de":[311],"rbscharrel.de":[311],"rheingauer-volksbank.de":[311],"rv-ebe.de":[311],"unsere-raiba.de":[311],"v-vb.de":[311],"vb-gescher.de":[311],"vb-kempen.de":[311],"vb-lauterecken.de":[311],"vb-muensterland.de":[311],"vb-nordhuemmling.de":[311],"vb-sauerland.de":[311],"vb-vso.de":[311],"vb3.de":[311],"vbank.de":[311],"vbgebhardshain.de":[311],"vbghb.de":[311],"vbgn.de":[311],"vbinswf.de":[311],"vbkraichgau.de":[311],"vboyten.de":[311],"vbrb-amg.de":[311],"vbrn.de":[311],"vbsprockhoevel.de":[311],"vbvechta.de":[311],"vbvorpommern.de":[311],"voba-fds.de":[311],"voba-kw.de":[311],"voba-mainspitze.de":[311],"voba-owd.de":[311],"voba-worpswede.de":[311],"vobakn.de":[311],"volksbank-berg.de":[311],"volksbank-brawo.de":[311],"volksbank-buehl.de":[311],"volksbank-butzbach.de":[311],"volksbank-heinsberg.de":[311],"volksbank-kassel-goettingen.de":[311],"volksbank-kierspe.de":[311],"volksbank-kleverland.de":[311],"volksbank-lahr.de":[311],"volksbank-niederrhein.de":[311],"volksbank-pirna.de":[311],"volksbank-riesa.de":[311],"volksbank-rietberg.de":[311],"volksbank-rottweil.de":[311],"volksbank-schlangen.de":[311],"volksbank-vor-ort.de":[311],"volksbank-weschnitztal.de":[311],"vr-bank-muenchen-land.de":[311],"vr-bank-muldental.de":[311],"vr-dm.de":[311],"vr-ff.de":[311],"vr-lif-ebn.de":[311],"vr-meissen.de":[311],"vr-ofrm.de":[311],"vr-teilhaberbank.de":[311],"vr-vp.de":[311],"vrb-niederschlesien.de":[311],"vrbprignitz.de":[311],"vrsta.de":[311],"winterbacher-bank.de":[311],"sparda-bank-hamburg.de":[311],"dkm.de":[311],"psd-west.de":[311],"infisical.com":[312],"codewars.com":[313],"formazionepro.it":[314],"akt.no":[315],"centralepneus.be":[317],"daekleader.dk":[317],"liderpnevmatik.si":[317],"neumaticoslider.es":[317],"reifenleader.at":[317],"riepulideris.lv":[317],"itavisen.no":[318,319],"frandroid.com":[320],"learner.mycreds.ca":[321],"nemzetisport.hu":[322],"godare.se":[323],"arena.ai":[324],"ladbible.com":[325],"tlc.com":[326],"cmp.travelbook.de":[327],"kuulolaiteparistokauppa.fi":[328],"automicgold.com":[329],"mercenaryenrollment.com":[330],"tchadcarriere.com":[330,331],"deportealdia.live":[330],"ifdreamscametrue.com":[330,331,349,364],"funivie.org":[330],"newsforbolly.org":[330,368],"starsunfolded.com":[330,371],"kooora4lives.net":[330],"fabioambrosi.it":[330],"fv2freegifts.org":[330],"jeyran.net":[330],"untitle.org":[330],"arenavalceana.ro":[330,365],"zgbk.com":[330,414,415],"clk.sh":[330,357],"shrinkearn.com":[330,357],"legionprogramas.org":[330,359],"download.ipeenk.com":[330],"doranobi-fansub.id":[330,334,461],"musicindustryhowto.com":[330,332,456],"crunchyscan.fr":[330],"stream.bunkr.is":[330],"newsme.gr":[330,332,356],"ontools.net":[330],"whoisnovel.com":[330],"digitalsynopsis.com":[331,335],"ponselharian.com":[331,335,337],"kapitalis.com":[333,347],"anime-drama.jp":[333,347],"jbjbgame.com":[333,347],"globaldefensecorp.com":[333,347],"coffeeapps.ir":[333,347],"rukim.id":[333,347],"primicia.com.ve":[333,347],"postcourier.com.pg":[333,335,347,352,454,508],"hayatbilgileri.com":[333,347],"placementstore.com":[333,347],"newspao.gr":[333,347],"hiraethtranslation.com":[333,347],"plural.jor.br":[333,347],"viewsofgreece.gr":[333,347],"csiplearninghub.com":[333,347],"medeberiya.site":[333,347,384],"generationamiga.com":[334,354],"karyawanesia.com":[335],"pngitem.com":[335],"badzjeszczelepszy.pl":[336,337,449],"ideaberita.com":[338],"farm-ro.desigusxpro.com":[339],"droidtekno.com":[340,341],"businessemailetiquette.com":[340,341],"naaree.com":[340,398,480,488],"onna.kr":[341,353,354,359],"articlesmania.me":[342,343],"img999.com":[343],"matzoo.pl":[343,349],"tutlehd4.com":[343],"liveonsat.com":[343],"pcpobierz.pl":[343],"animeunity.it":[343],"edurev.in":[344,353,378],"maxstream.video":[345,346,375],"figeterpiazine.com":[346,350],"boonlessbestselling244.com":[346,350],"guidon40hyporadius9.com":[346,350],"20demidistance9elongations.com":[346,350],"matriculant401merited.com":[346,350],"telyn610zoanthropy.com":[346,350],"leakedzone.com":[346,516,517],"dubznetwork.com":[348,374],"clubulbebelusilor.ro":[349],"hibiki-radio.jp":[349],"ipphone-warehouse.com":[349,394,395,396],"tvtun.com":[349],"kapiert.de":[349],"d000d.com":[349,372],"artesacro.org":[349,357],"wzamrani.com":[349],"wirtualnyspac3r.pl":[349],"uslsoftware.com":[349],"read.amazon.com":[349],"postype.com":[349,507],"lofter.com":[349],"dicasdefinancas.net":[349],"foodviva.com":[351],"janvissersweer.nl":[352],"arlinadzgn.com":[353],"mediafax.ro":[353],"deepl.com":[353],"pendulumedu.com":[353],"transinfo.pl":[353],"chowhound.com":[353],"moneydigest.com":[353],"baixedetudo.net.br":[354,355],"classnotes.org.in":[354],"jobsbotswana.info":[354,438],"onlinecoursebay.com":[358],"thewpclub.net":[358],"skandynawiainfo.pl":[358],"techtrickseo.com":[360,371],"musixmatch.com":[361],"myflixerz.to":[362],"nekopoi.web.id":[363,465],"pornhd8k.net":[366],"streamservicehd.click":[367],"urbharat.xyz":[367,480],"trangchu.news":[367,501],"mhwg.org":[369],"altranotizia.it":[370],"randomstory.org":[371],"frameboxxindore.com":[373],"fucktube4k.com":[376],"veblr.com":[377],"themeslide.com":[379],"tuborstb.co":[380],"jpost.com":[381],"wallpaperaccess.com":[383],"encurtandourl.com":[385],"stifler.ro":[386],"txori.com":[387],"team-octavi.com":[388],"kukaj.io":[389],"asumanaksoy.com":[390],"freshlifecircle.com":[390],"t.17track.net":[391],"dlions.pro":[391],"vid-guard.com":[392,393],"hianimez.to":[397],"nordkorea-info.de":[398,483],"ncrtsolutions.in":[399],"curseforge.com":[400],"ngelmat.net":[401],"indahonline.com":[402],"nihongoaz.com":[403],"bintvs.fun":[404,405,406],"anikototv.to":[407,408],"cine.to":[409],"webnoveltranslations.com":[410],"aha-music.com":[411],"bookto09.com":[412],"prpm.dbp.gov.my":[413],"camere-live.ro":[416],"one.oregon.gov":[417,418],"sportsnet.ca":[419],"xclient.info":[420],"impots.gouv.fr":[421],"9xbuddy.com":[422],"granfondo-cycling.com":[424],"roleplayer.me":[425],"duneawakening.th.gl":[426,427],"paxdei.th.gl":[426,427],"starresonance.th.gl":[426,427],"temperatur.nu":[428],"jelonka.com":[429,430],"adevarul.ro":[431],"city-data.com":[431],"tvtropes.org":[432],"centrumher.eu":[434],"bronze-bravery.com":[435],"short-story.net":[435],"sbenny.com":[435],"heypoorplayer.com":[436],"linuxslaves.com":[437],"cagesideseats.com":[439],"palemoon.org":[440],"twinkietown.com":[441],"mexiconewsdaily.com":[442],"zulily.com":[443],"windows101tricks.com":[444,455],"lookmovie.ag":[445],"anisearch.com":[446],"liverpool.no":[448],"xxxonlinegames.com":[448],"androidweblog.com":[450],"casertace.net":[451],"civildigital.com":[451],"cronista.com":[452],"yaledailynews.com":[453],"minecraftforge.net":[457],"venea.net":[458],"kurosave.com":[459],"citpekalongan.com":[460],"itvn.pl":[462],"tvn24bis.pl":[462],"quotev.com":[463,464],"klsescreener.com":[466,537,538],"nahrungsmittel-intoleranz.com":[467],"cleanthinking.de":[467],"milfzr.com":[468],"runmods.com":[469],"thegatewaypundit.com":[470],"jeu2048.fr":[471],"diffchecker.com":[472],"money-sense.club":[473],"railf.jp":[475],"dreamsfriend.com":[476],"rdsong.com":[477],"lyricstranslate.com":[478],"trakteer.id":[479],"progameguides.com":[481],"kitguru.net":[482],"novelism.jp":[484],"streaminglearningcenter.com":[485],"pixnet.net":[486],"fimfiction.net":[487],"lethalpanda.com":[489],"gardenia.net":[490,491,492,493],"criticalthinking.org":[494],"investorvillage.com":[495],"geeksforgeeks.org":[496,497,498],"nosdevoirs.fr":[499],"valid.x86.fr":[500],"gakki.me":[502],"lover93.net":[503],"protopage.com":[504],"battlecreekenquirer.com":[505],"bucyrustelegraphforum.com":[505],"courierpostonline.com":[505],"daily-times.com":[505],"dailyamerican.com":[505],"dailyworld.com":[505],"fdlreporter.com":[505],"gadsdentimes.com":[505],"houmatoday.com":[505],"hutchnews.com":[505],"ithacajournal.com":[505],"kinston.com":[505],"kitsapsun.com":[505],"lenconnect.com":[505],"marionstar.com":[505],"marshfieldnewsherald.com":[505],"news-leader.com":[505],"newsherald.com":[505],"recordonline.com":[505],"stevenspointjournal.com":[505],"thecalifornian.com":[505],"thedailyjournal.com":[505],"thedailyreporter.com":[505],"thehawkeye.com":[505],"theintell.com":[505],"thetowntalk.com":[505],"times-gazette.com":[505],"craftpip.github.io":[506],"freefilesync.org":[509],"sflix.ca":[510],"joysound.com":[511,512,513,514],"onlinestringtools.com":[515],"onlinetexttools.com":[515],"onlinetools.com":[515],"scitechdaily.com":[518],"mcloud.to":[519],"comikey.com":[520],"wrestlezone.com":[521],"xfce-look.org":[522,523],"thejakartapost.com":[524,525],"fullxh.com":[526],"megaxh.com":[526],"unlockxh4.com":[526],"xhchannel.com":[526],"xhofficial.com":[526],"brokensilenze.net":[527,528],"makeuseof.com":[529,530],"movieweb.com":[529,530],"alfred.camera":[531,532],"digminecraft.com":[533],"afterclass.io":[534],"notificationsounds.com":[535],"puzzle-thermometers.com":[536],"puzzle-slant.com":[536],"puzzle-star-battle.com":[536],"puzzle-killer-sudoku.com":[536],"puzzle-nurikabe.com":[536],"remixsearch.es":[539],"cyberalert.gr":[540],"cyberdom.blog":[541],"francis-bacon.com":[542],"lemon8-app.com":[543],"cowcotland.com":[544],"torontosom.ca":[545],"bitchute.com":[546,547,548],"toweroffantasy.info":[550],"fic.fan":[551],"hetek.hu":[552],"traffihunter.hu":[553],"mail.yahoo.com":[554],"cyclingweekly.com":[555],"gamesradar.com":[555],"kiplinger.com":[555],"moneyweek.com":[555],"womanandhome.com":[555],"aeropress.com":[556]},"not":{}});
