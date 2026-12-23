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
})({"fixes":[["stopListener","load","function(){if(s.readyState==XMLHttpRequest.DONE"],["stopOnRead","__cmpGdprAppliesGlobally"],["set","cicc.cookie_cat_statistic","true"],["set","config.requireCookieConsent","false"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","unreadable-display","","stay"],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","ACCEPTED_TERMS","true","",""],["cookie","ARE_DSGVO_PREFERENCES_SUBMITTED","true","",""],["cookie","AnalyticalCookie","false","",""],["cookie","CF_GDPR_COOKIE_CONSENT_VIEWED","1","",""],["cookieAndReload","CMSCookieLevel","1000","",""],["cookie","COOKIEBAR_1","0","",""],["cookie","COOKIELEGAL_BH_V2","N","",""],["cookie","CST_COOKIE_CONSENT","1","",""],["cookie","ConsentCookies","false","",""],["cookie","CookieAccept","true","",""],["cookie","CookieConsent","1","",""],["cookie","CookieConsent","mandatory","",""],["cookieAndReload","CookieConsent","true","",""],["cookie","CookieLayerDismissed","true","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","Fitnessing21-15-9","0","",""],["cookie","FunctionalCookie","true","",""],["cookie","GA_COOKIE_READINGS","false","",""],["cookie","HANA-RGPD","accepted","",""],["cookie","LG_COOKIE_CONSENT","0","",""],["cookie","MATOMO_CONSENT_GIVEN","0","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","PLUSPORTAL_COOKIES_ACCEPT","1","",""],["cookie","RODOclosed","true","",""],["cookie","RodoPopup","0","",""],["cookie","USER_AGREEMENT","1","",""],["cookie","WarningsAndPolicyAccepted","true","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","_acceptsEssential","true","",""],["cookie","_ck_o","1","",""],["cookie","_cookieaccept","1","",""],["cookie","_cookietools","1","",""],["cookie","_pandectes_gdpr","1","",""],["cookieAndReload","ac_consent","f","",""],["cookie","accept-cookie-20240708","false","",""],["cookie","acceptAnalyticsCookies","False","",""],["cookie","acceptAnalyticsCookies","false","",""],["cookie","acceptCookies","0","",""],["cookie","acceptFunctionalCookies","False","",""],["cookie","acceptFunctionalCookies","True","",""],["cookie","acceptFunctionalCookies","true","",""],["cookie","accept_cookies","accepted","",""],["cookie","accept_policy_regulation","1","",""],["cookieAndReload","accepted-cookies","essential","",""],["cookie","accepted-cookies","false","",""],["cookie","acceptedPolicy","true","",""],["cookie","accepted_functional","yes","",""],["cookie","accepted_marketing","no","",""],["cookie","acknowledged","true","",""],["cookie","adsCookies","false","",""],["cookie","ae-cookiebanner","true","",""],["cookie","ae-esential","true","",""],["cookie","ae-statistics","false","",""],["cookie","agreeCookie","true","",""],["cookie","allowAnalyticalCookies","false","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowMarketingCookies","false","",""],["cookie","allow_the_cookie","yes","",""],["cookie","allowed_consent","yes","",""],["cookie","amcookie_allowed","1","",""],["cookie","analyticalConsent","false","",""],["cookieAndReload","approvedcookies","no","",""],["cookie","c_tos","1","",""],["cookie","cb_accepted","1","",""],["cookie","cb_validCookies","1","",""],["cookie","cbgwc_cookie_consent","reject","",""],["cookie","cbnr","1","",""],["cookieAndReload","cc-set","1","",""],["cookie","cc_advertising","false","",""],["cookie","cc_analytics","false","",""],["cookie","cconsent","1","",""],["cookie","cconsent","1000","",""],["cookieAndReload","chcCookieHint","1","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_paypal","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","cky-action","yes","",""],["cookie","cmp_level","3","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","codecamps.cookiesConsent","true","",""],["cookieAndReload","consent","0","",""],["cookie","consent","1","",""],["cookie","consent","accepted","",""],["cookie","consent-shown","1","",""],["cookieAndReload","consent18","0","",""],["cookie","consentAdvertising","false","",""],["cookie","consentAll","0","",""],["cookie","consentAll","1","",""],["cookie","consentAnalytics","false","",""],["cookie","consentPersonalization","false","",""],["cookie","consentStored","true","",""],["cookie","consentTracking","false","",""],["cookie","consent_cookies","1","",""],["cookieAndReload","consent_setting","OK","",""],["cookie","consentcookies_Esenciales","OK","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-banner-us","rejected","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-confirm","1","",""],["cookie","cookie-policy-accepted-v3","true","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-preference","1","",""],["cookie","cookie-preference-v3","1","",""],["cookie","cookie-preferences-mythical","1","",""],["cookie","cookie-status-analytics","false","",""],["cookie","cookieAccepted","true","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieBarSeen","true","",""],["cookie","cookieChoice","0","",""],["cookieAndReload","cookieConsent","0","",""],["cookie","cookieConsent","accepted","",""],["cookieAndReload","cookieConsent","true","",""],["cookie","cookieConsent-2023-03","false","",""],["cookie","cookieIsAgree","true","",""],["cookie","cookieMessageDismissed","1","",""],["cookie","cookieModal","false","",""],["cookie","cookiePolicy","4","",""],["cookieAndReload","cookiePolicyConfirmed","True","",""],["cookieAndReload","cookiePolicyConfirmed","true","",""],["cookie","cookie__newsletter_popup","1","",""],["cookie","cookie__privacy_policy","1","",""],["cookie","cookie_accept","1","",""],["cookieAndReload","cookie_accepted","false","",""],["cookieAndReload","cookie_agreement","1","",""],["cookie","cookie_consent","necessary","",""],["cookie","cookie_consent","true","",""],["cookie","cookie_consent","true","","1year"],["cookie","cookie_consent_v2","true","",""],["cookie","cookie_control_consent","true","",""],["cookie","cookie_control_enabled_cookies","required","",""],["cookieAndReload","cookie_info","1","",""],["cookie","cookie_policy","true","",""],["cookie","cookie_visited","true","",""],["cookieAndReload","cookieaccept","required","",""],["cookie","cookiebar","1","",""],["cookie","cookieconsent_advertising","false","",""],["cookie","cookieconsent_dismissed","no","",""],["cookie","cookieconsent_statistics","false","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookiemonster-gdpr","1","",""],["cookie","cookienotification","1","",""],["cookie","cookies-accepted","true","",""],["cookieAndReload","cookies-acknowledged","true","",""],["cookie","cookies-functional","true","",""],["cookie","cookies-informer-close","true","",""],["cookie","cookies-marketing","false","",""],["cookie","cookies-preferences","false","",""],["cookie","cookiesAccepted","1","","reload"],["cookie","cookiesAccepted","true","",""],["cookie","cookiesAgree","true","",""],["cookie","cookiesLevel1","1","",""],["cookie","cookies_accepted","true","",""],["cookie","cookies_configured","1","",""],["cookieAndReload","cookies_confirmed","1","",""],["cookie","cookies_func","true","",""],["cookie","cookies_tracking","false","",""],["cookieAndReload","cookiesallowedbyuser","1","",""],["cookie","cookieyes-functional","no","",""],["cookie","cookieyes-necessary","yes","",""],["cookie","cookieyes-other","no","",""],["cookie","cs_viewed_cookie_policy","yes","",""],["cookie","ctc_rejected","1","",""],["cookie","dad_consent","true","",""],["cookie","doctordle_cookies_accepted","true","",""],["cookie","drcookie","true","",""],["cookie","dsgvo-mark","no","",""],["cookie","dsgvo-stat","yes","",""],["cookie","dvag_cookies2023","1","",""],["cookie","ecologi_cookie_consent_20220224","false","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookie","enable_analytical_cookies","false","",""],["cookie","enable_marketing_cookies","false","",""],["cookieAndReload","enabled_cookie_accept_cookies","0","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","euc","1","",""],["cookie","explicit_consent","true","",""],["cookie","ff_cookie_notice","1","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fmalertcookies","true","",""],["cookieAndReload","framework_cookies_date","1","",""],["cookie","functionality","false","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookieAndReload","gdpr-agree-cookie","1","",""],["cookie","gdpr-consent-cookie-level2","1","",""],["cookie","gdpr-consent-cookie-level3","1","",""],["cookie","gem_cookies_usage_production","1","",""],["cookie","general","true","",""],["cookie","general","true","","1year"],["cookie","gsbbanner","0","",""],["cookie","gsbbanner","closed","",""],["cookie","has_pending_cookie_consent_sync","true","",""],["cookie","hdcab","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hidecookiesbanner","1","",""],["cookie","i3-cookie-consent","1","",""],["cookie","i3-required-cookies","1","",""],["cookie","ibe.acceptedCookie","true","",""],["cookie","inshopCookiesSet","true","",""],["cookie","intramuros-analytics","false","",""],["cookie","intramuros-cookie-consent","true","",""],["cookie","kc_c","yes","",""],["cookie","konicaminolta.us","1","",""],["cookieAndReload","layerCookie","true","",""],["cookie","localConsent","true","",""],["cookieAndReload","mal_consent_gdpr_analytical","f","",""],["cookie","mal_consent_gdpr_personalization","f","",""],["cookie","mal_consent_gdpr_remarketing","f","",""],["cookie","marketingCookies","false","",""],["cookie","mnd-cookie-accepted-wwwarbrikadrexde1","1","",""],["cookieAndReload","mse_consent_necessary","granted","",""],["cookie","myAwesomeCookieName3","true","",""],["cookie","nicequest_optIn","1","",""],["cookie","no_cookies","1","",""],["cookie","note","1","",""],["cookie","notice_preferences","2","",""],["cookie","oeCookiePolicyState","0","",""],["cookie","performance","false","",""],["cookie","pixieset_analytics","denied","",""],["cookie","pixieset_marketing","denied","",""],["cookieAndReload","precmp","1","",""],["cookieAndReload","privacy-202605041328","0","",""],["cookie","privacy-consent-given","0","",""],["cookieAndReload","privacy-manager-settings","functional","",""],["cookie","privacyExpiration","1","",""],["cookie","privacySettings","1","",""],["cookie","privacy_status","1","",""],["cookie","promptCookies","1","",""],["cookie","pum-128427","true","",""],["cookie","pum-13751","true","",""],["cookie","pws_gdrp_accept","1","",""],["cookie","rcl_consent_given","true","",""],["cookie","rcl_marketing_consent","false","",""],["cookie","rcl_preferences_consent","true","",""],["cookie","required","1","",""],["cookie","rgp-gdpr-policy","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","saphpbypassnondoc","true","",""],["cookie","sber.pers_notice_en","1","",""],["cookie","sbrf.pers_notice1","1","",""],["cookie","stampen-cookies-hide-information","yes","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","targeting","false","",""],["cookieAndReload","tracking","0","",""],["cookie","uev2.gg","true","",""],["cookie","use_cookie","1","",""],["cookie","userConsentCookiePolicy","off","",""],["cookie","user_cookie_consent","1","",""],["cookie","video","true","",""],["cookie","was_cookie_consent","no","",""],["cookie","website_cookies_bar","true","",""],["cookie","withings_cookieconsent_dismissed","1","",""],["cookieAndReload","tlc_cookie_banner_declined","true"],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["cookie","cookielawinfo-checkbox-analytics","no","",""],["local","2020-04-05","1"],["local","Analytics:accepted","false"],["local","COOKIE_NOTIFICATION_SUBMITED_v2","true"],["local","CookieDisclosure-/","true"],["local","GDPR:accepted","true"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","_APP_COOKIE_NOTICE","reject"],["local","accepted-cookies","true"],["local","acceptedCookies","false"],["local","accepts-cookie-notice","true"],["local","aha_cookie_consent","declined"],["local","alreadyAcceptCookie","true"],["local","analytics-consent","accepted"],["local","analytics_cookies_acceptance","true"],["local","analytics_gdpr_accept","yes"],["local","artisan_acceptCookie","true"],["local","bcCookieAccepted","true"],["local","ccb_contao_token_1","1"],["local","consentMode","1"],["local","consents.show_consent_modal","1"],["local","contao-privacy-center.hidden","1"],["local","cookie","true"],["local","cookie-consent-status","closed"],["local","cookie-notice-dismissed","true"],["local","cookieBanner","false"],["local","cookieBarVisible","false"],["local","cookieConsent","false"],["local","cookieConsent","true"],["local","cookie_accept","true"],["local","cookie_acceptance","true"],["local","cookie_accepted","true"],["local","cookie_analytic","false"],["local","cookie_consent","false"],["local","cookie_consent","true"],["local","cookie_necessary","true"],["local","cookiebanner-active","false"],["local","cookieconsent_status","true"],["local","cookies","no"],["local","cookies-eu-necessary","true"],["local","cookies-eu-statistics","false"],["local","cookies-notification-message-is-hidden","true"],["local","cookies-toast-shown","true"],["local","cookiesAccepted","true"],["local","cookiesAllowed","false"],["local","cps28","1"],["local","display_cookie_modal","false"],["local","dnt_message_shown","1"],["local","gdpr","deny"],["local","gdprConsent","false"],["local","gdprPreferencesAccepted","true"],["local","gtag.consent.option","1"],["local","hasAcceptedGdpr","true"],["local","isAcceptedCookie","1"],["local","ka:4:legal-updates","true"],["local","pc-cookie-accepted","true"],["local","pc-cookie-technical-accepted","true"],["local","psh:cookies-other","false"],["local","psh:cookies-seen","true"],["local","psh:cookies-social","true"],["local","set_cookie_stat","false"],["local","set_cookie_tracking","false"],["local","showCookieUse","false"],["local","show_consent_modal","1"],["local","skanzen-cookie-consent","false"],["local","termsOfUseAccepted","true"],["local","user-cookies-setting","1"],["local","user-has-consent-decision","true"],["local","userAcceptsCookies","1"],["session","cookies_dismissed","1"],["session","disclaimerOpened","1"],["session","privacyPopupShown","true"],["stopScript","document.createElement","admiral"],["cookie","acceptAll","false","",""],["cookie","consentGiven","true","",""],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","ckies_facebook_post","deny","",""],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_itunes","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","leeb-aut-cookie-categories","essential","",""],["cookie","walserstolz-aut-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-de_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-lu_cookies_consent_allowlist","0","",""],["cookie","Drupal.visitor.WEBSITECOOKIEALLOWED","yes","",""],["local","force_hide_cookie_dialog","1"],["cookie","marketing_cookie_consent","false","",""],["cookie","user_experience_cookie_consent","false","",""],["cookie","cookie_analytics_allow","no","",""],["cookie","cookie_notice_dismissed","yes","",""],["cookie","mer_cc_dim_rem_allow","no","",""],["set","settings.consent","true"],["set","WHT.ShowConsentForm","trueFunc"],["cookie","pwd-cookie-consent","0","",""],["cookie","show-cookie-banner","1","",""],["cookie","cookieconsent2_dismissed","yes","",""],["cookie","Consent","0","",""],["removeText","script","/cookie-policy"],["cookie","amdcookiechoice","necessary","",""],["removeText","script","realCookieBanner"],["set","realCookieBanner","undefined"],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["cookieAndReload","cookieAccepted","1","",""],["set","cicc.cookie_cat_functional","true"],["set","cicc.cookie_cat_marketing","true"],["cookie","viewed_cookie_policy","yes","",""],["local","cookieConsent","necessary"],["cookie","cookielawinfo-checkbox-toiminnalliset-evasteet","yes","",""],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false}","1year"],["cookie","tm_cookie_setting","Analytics","","","reload","1"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["click",["button.reject-all"]],["local","gdpr-done","true"],["local","cookiesSettings","{\"remarketing\":false,\"personalisation\":false,\"statistics\":false}"],["click",["a.btn--primary"]],["cookie","cc_analytics","0","",""],["cookie","cc_essential","1","",""],["cookie","consent_setting","analytics%3A0%7Cfunctional%3A1%7Cmarketing%3A0","","","reload","1"],["cookie","euconsent-v2","CP20-YAP20-YAAKAyBENAfEgAAAAAAAAAAwIAAAI8gBAGfAR4AAA.YAAAAAAAAAAA","1year"],["local","_cmpRepromptHash","CP20-YAP20-YAAKAyBENAfEgAAAAAAAAAAwIAAAI8gBAGfAR4AAA.YAAAAAAAAAAA.1.l4yppBwRRyXiPrnFNrkJzQ==.P21TmRP21TmRAKAaAB4AAAAA"],["local","noniabvendorconsent","P21TmRP21TmRAKAaAB4AAAAA"],["cookie","consentUUID","cefc5c9f-0e4c-4d6f-ad00-41a1e49409ed_27_29"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["cookie","gsbbanner","closed"],["local","cookie_consent","{\"consent\":true,\"necessary\":true,\"preference\":false,\"statistics\":false,\"marketing\":false}"],["cookie","cookieConsent","technical=true&analytics=false&advertising=false"],["cookie","acceptTracking","{\"technical\":true,\"analytics\":false,\"advertising\":false}"],["cookie","cookiePolicy","{\"accepted\":true,\"technical\":true,\"statistics\":false,\"marketing\":false,\"expire\":$now$}","","","domain","abw.by"],["local","cookie.settings","{\"required\":true,\"experience\":false,\"performance\":false,\"analytics\":false,\"date\":$now$,\"version\":1}"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["click",["button[data-tracking-name=\"cookie-preferences-mloi-initial-opt-out\"]"]],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","OptanonConsent","isMarketing=0&isStatistic=0"],["cookie","ka3kaaa","$now$#REFUSE_ALL"],["cookie","gdpr_consent","necessary%3D1%26analytics%3D0","","","domain","tvprofil.com","reload","1"],["cookie","cookiesjsr","%7B%22functional%22%3Afalse%2C%22analytics%22%3Afalse%2C%22facebook_pixel%22%3Afalse%2C%22recaptcha%22%3Afalse%2C%22gtag%22%3Afalse%2C%22video%22%3Afalse%7D"],["local","reduxStore","{\"tracking\":{\"consents\":{\"All\":false,\"functional\":false,\"Segment.io\":false},\"dialog\":{\"open\":false,\"dirty\":false},\"isConfigured\":true},\"loyalty\":{\"hasSeenLoyaltyPage\":false}}"],["cookie","cookiesettings","block:performance,marketing","1year","","reload","1"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",["#didomi-notice-disagree-button"]],["cookie","pr-cookie-consent","[]","","","domain",".craftelier.com"],["click",["button#cookie-dismiss"],"!cookie:cookie-consent","1000"],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["local","82-consent-v1","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"decided\":true}"],["cookie","CONSENTMGR","c1:1|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c14:0|c15:0|c16:0|ts:$now$|consent:true|id:0"],["cookie","dav-cookie-banner-already-shown","$now$"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["local","cookieConsent","{\"analytics\":false,\"functional\":false,\"marketing\":false}"],["cookie","cookieconsent_status","deny","",""],["cookie","cookieconsent_preferences_disabled","analytics,marketing,functionality"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["div[data-project=\"mol-fe-cmp\"] button[class*=\"consent\"]:not([class*=\"reject\"])"]],["cookie","OptanonConsent","groups=C0004%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1%2CSTACK42%3A0","1year"],["cookie","eupubconsent-v2","CPt6LrpPt6LrpAcABBENDKCgAAAAAAAAAAYgGBtX_T5eb2vj-3ZcN_tkaYwP55y3o2wzhhaIke8NwIeH7BoGJ2MwvBV4JiACGBAkkiKBAQVlHGBcCQAAgIgRiSKMYk2MjzNKJLJAilMbO0NYCD9mnkHT2ZCY70-uO__zvneAAAAYJABAXmKgAgLzGQAQF5joAIC8yUAEBeZSACAvMAAA.YAAAAAAAAAAA","1year","","reload","1"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","opt_out","analyse,werbe"],["cookie","euconsent-v2","CPuy0IAPuy0IAAHABBENDNCgAAAAAAAAAAAAJNFB_G5cSWNhOHJvY9tUaQ0HwFR4o6AgDgCZA4wBCRIAMIwF0GAAIEBAIAgAAAAEAAJAAAAEAAHAAAAAAIEBASCIAEAAIBAAICAAAAABQgAACABJGwAAEAAAAEQEABQAgAIAQBuAQEAAAAAAAAAAAAgBAABBAAAAAAAgAAAIAAAAAAgAEAAAAAAAAAAAABAAEAAAAAEAAABIaADAAEExRUAGAAIJihIAMAAQTFEQAYAAgmKMgAwABBMUdABgACCYpCADAAEExSUAGAAIJilIAMAAQTFA.YAAAAAAAAAAA"],["cookie","p","eyJnZHByX3RwIjoyLCJnZHByX3AiOjF9","1year","","reload","1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["local","cookieSettings","{\"technical\":true,\"bugsnag\":false,\"adjust\":false}"],["click",["button[aria-label=\"Continua senza accettare\"]"]],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:1}","1year"],["cookie","notion_check_cookie_consent","true","",""],["cookie","notion_cookie_consent","{%22id%22:%2282a41727-b652-4011-a0a4-13a4499c039a%22%2C%22permission%22:{%22necessary%22:true%2C%22preference%22:true%2C%22performance%22:false%2C%22targeting%22:false}%2C%22policy_version%22:%22v8%22}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookieAndReload","sv-cookie-consent","true","",""],["click",[".call"]],["click",["#cl-consent button[data-role=\"b_decline\"]"]],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","sj_consent_v1","%7B%22consent%22%3A%7B%22PERSONALIZATION%22%3Afalse%2C%22MARKETING%22%3Afalse%7D%2C%22uuid%22%3A%22d599dc64-52b7-4dc7-bff3-1e18d5cebc1a%22%7D"],["click",["button#pt-accept-all"]],["cookie","vl-cookie-consent-cookie-consent-date","$now$"],["cookie","vl-cookie-consent-cookie-consent","true","",""],["cookie","vl-cookie-consent-functional","true","",""],["click",["[for=\"checkbox_niezbedne\"]","[for=\"checkbox_spolecznosciowe\"]",".btn-primary"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","CookieConsent","1.0.0.0.0"],["cookie","user","%7B%22necessary%22%3Atrue%2C%22preferences%22%3Afalse%2C%22statistics%22%3Afalse%2C%22marketing%22%3Afalse%7D"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","user_preferences","{\"necessary\":\"on\",\"marketing\":\"off\",\"analytics\":\"off\",\"preferences\":\"off\",\"unclassified\":\"off\"}"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["click",["button[title=\"Godta alle\"]"],"","1000"],["click",[".btns-container > button[title=\"Tilpass cookies\"]"],"","1000"],["click",["2000",".pm-main > .type-box:nth-of-type(1) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(2) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(3) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(4) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100","button.sp_choice_type_SAVE_AND_EXIT"]],["cookie","notice_gdpr_prefs","0,1,2::implied"],["cookie","notice_preferences","2:"],["cookie","cmapi_cookie_privacy","permit 1,2,3"],["cookieAndReload","privacyConsent_version","1","",""],["cookie","privacyConsent","false","",""],["cookie","qubitconsent","Declined"],["cookie","qubitconsent_version","2.0.0"],["cookie","privacyConsent_type","explicit"],["cookie","cookiesAccepted","%7B%22necessary%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%7D"],["click",["button[data-cy=\"cookie-banner-necessary\"]"]],["local","consents","{\"*\":true}"],["click",[".cky-btn-accept"]],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","omCookieConsent","group-1.1,group-3.1,dismiss"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","CookieConsent","necessary:true%2C%20preference:true%2C%20statistics:false%2C%20marketing:false"],["click",["button[id=\"ue-accept-notice-button\"]"],"","2000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["cookie","euconsent-v2","CQXRZAAQXRZAAD3ACQCSB6FsAP_gAEPgAATIJNQJgAFAAQAAqABkAEAAKAAZAA0ACSAEwAJwAWwAvwBhAGIAQEAggCEAEUAI4ATgAoQBxADuAIQAUgA04COgE2gKkAVkAtwBeYDGQGWAMuAf4BAcCMwEmgSrgKgAVABAADIAGgATAAxAB-AEIAI4ATgA7gCEAEWATaAqQBWQC3AF5gMsAZcBKsAA.YAAAAAAAAWAA","","","domain","seznam.cz"],["click",[".szn-cmp-dialog-container >>> button[data-testid=\"cw-button-agree-with-ads\"]"],"","2000"],["cookie","consentUUID","4faab741-5ce6-430f-b701-df2242b1ff3d_34_38"],["cookie","consentUUID","a673c12a-841c-4ef9-9019-1cecb12d7cdd_32_38"],["cookie","consentUUID","a8dac56d-c5d7-4a8a-bab2-da9eb2f28d08_34_38"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["local","userConsents","{\"functional-technology\":true}"],["click",["a[href=\"javascript:Didomi.setUserAgreeToAll();\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["click",["button[title=\"I Agree\"]"],"","1000"],["click",["button[title=\"AKZEPTIEREN UND WEITER\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["set","cmp_importvendors","{\"value\": [\"s23\",\"s2564\"]}"],["set","Object.prototype.hasConsent","trueFunc"],["set","cmp_autoreject","true"],["click",["button.accept-button"]],["click",["button[mode=\"primary\"]"],"","1000"],["click",["a.cmptxt_btn_no"],"","1000"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["click",["button.refuseAll"],"","1000"],["click",["button[data-tracking-name=\"cookie-preferences-sloo-opt-out\"]"],"","1000"],["click",["button[data-purpose=\"cookieBar.button.accept\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["cookieAndReload","tkConsentDiensteVonDrittanbietern","1","",""],["cookie","tkConsentNutzergerechteGestaltung","0","",""],["cookie","tkConsentWirtschaftlicherWerbeeinsatz","0","",""],["cookie","tkConsentSettingsSaved","v2"],["cookie","CONSENTMGR","c1:0%7Cc3:0%7Cc9:1%7Cts:$now$%7Cconsent:true","","","domain","www.tk.de"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","cookies-settings","{\"necessary\":true,\"functional\":false,\"statistical\":false,\"marketing\":false}"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button[id=\"cm-acceptNone\"]"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["a[href=\"javascript:Didomi.setUserDisagreeToAll()\"]"],"","1000"],["cookie","je-cookieConsent","necessary","","","domain","lieferando.de"],["cookie","customerCookieConsent","[{\"consentTypeId\":103,\"consentTypeName\":\"necessary\",\"isAccepted\":true,\"decisionAt\":\"$now$\"},{\"consentTypeId\":104,\"consentTypeName\":\"functional\",\"isAccepted\":true,\"decisionAt\":\"$now$\"},{\"consentTypeId\":105,\"consentTypeName\":\"analytical\",\"isAccepted\":false,\"decisionAt\":\"$now$\"},{\"consentTypeId\":106,\"consentTypeName\":\"personalized\",\"isAccepted\":false,\"decisionAt\":\"$now$\"}]","","","domain","lieferando.de"],["click",["cds-button[id=\"cookie-allow-necessary-et\"]"],"","1000"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","cookies-consent|kanga","1836378181|NECESSARY"],["click",["button[title=\"Consent and continue\"]"],"","1000"],["cookie","_consentCookie","{\"categories\":[\"required\"]}"],["cookie","cookie_consent_status","[\"necessary\"]","","","reload","1"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",["button[id=\"save-all-conditionally\"]"],"","1000"],["click",["a[onclick=\"AcceptAllCookies(true); \"]"],"","1000"],["cookie","VersionedCookieConsent","v:2,essential:1,analytics:0,social:0,perso_cont_ads:0,ads_external:0"],["cookie","cookie_agreement_version","cookie-agreement-V1","","","reload","1"],["cookie","cookiesjsr","%7B%22functional%22:false,%22gtag%22:false,%22recaptcha%22:false,%22addtoany%22:false,%22twitter%22:true,%22video%22:true,%22vimeo%22:true%7D"],["cookie","cookieConsents","{\"analytics\":false,\"marketing\":false,\"userPreferences\":false}"],["click",["button.cookieselection-confirm-selection"],"","1000"],["cookie","controlCookies","{\"functional\":true,\"analytics\":false,\"publicity\":false}"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","sj_consent_v1","%7B%22consent%22%3A%7B%22PERSONALIZATION%22%3Afalse%2C%22MARKETING%22%3Afalse%7D%2C%22uuid%22%3A%221%22%7D"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","consent_functional","DENY","",""],["cookie","consent_marketing","DENY","",""],["cookie","consent_technical","ALLOW","",""],["cookie","consent_version","2.8"],["cookie","cookie_consents","{\"essential\":true,\"functional\":false,\"analytical\":false,\"promotional\":false}","","","reload","1"],["cookie","ck_consent","AT","","","reload","1"],["local","privacy_preferences_2024-04","{\"required\":true,\"functional\":false,\"analytics\":false,\"marketing\":false}"],["click",["button#footer_tc_privacy_button_2"],"","1000"],["click",["div[data-id=\"refuse\"]"],"","1000"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","cs_cookie_prefs","[\"essential\"]"],["cookie","st_consent_v1","{\"necessary\":true,\"analytics\":false,\"ts\":1,\"gpc\":true}","",""],["click",["button.btn-accept-necessary"],"","1000"],["cookie","_uc","ad_storage=denied:analytics_storage=denied"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["button#popin-cookies-btn-refuse"],"","1000"],["click",["button.AP_mdf-accept"],"","1500"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookie_consent","\"analytics=-1\""],["click",["button[title=\"Aceptar y continuar\"]"],"","1000"],["cookie","consent-cookie-storage","{\"cookies-checkbox-essential\":true,\"cookies-checkbox-statistics\":false,\"cookies-checkbox-external-media\":true,\"cookies-checkbox-googlemaps\":true}"],["cookie","cookie_preference","[{\"key\":\"necessary\",\"value\":true},{\"key\":\"analytics\",\"value\":false},{\"key\":\"personalization\",\"value\":false},{\"key\":\"third-party\",\"value\":true}]"],["cookie","cookiejs_preferences","{\"preferences_selected\":true}"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button[data-testing=\"cookie-bar-deny-all\"]"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button.cm-btn-success"],"","1000"],["click",["a.p-cookie-layer__accept-selected-cookies-button[nb-cmp=\"button\"]"],"","1500"],["click",["button.btn_cookie_savesettings"],"","500"],["click",["button.btn_cookie_savesettings"],"","750"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button.cc-deny"],"","1000"],["cookie","dp_cookieconsent_status","{\"status\":\"approved\",\"checkboxes\":[{\"name\":\"statistics\",\"checked\":false},{\"name\":\"marketing\",\"checked\":false},{\"name\":\"googlemaps\",\"checked\":false},{\"name\":\"require\",\"checked\":true}]}"],["click",["button.consent-reject"],"","1500"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","nebo","{\"acceptance\":true,\"analytics\":false}"],["click",["div.approve.button"],"","1000"],["cookie","consent-studio__storage","[%22functional%22]"],["cookie","consent-studio__seen","1","",""],["cookie","consent-studio__consent-id","1","",""],["cookie","cookie_policy_version","1.2"],["cookie","enabled_policies","[\"necessary\",\"functional\"]"],["click",["button.cookiebanner__buttons__deny"],"","1000"],["click",["button.button-refuse"],"","1000"],["click",["button[title=\"Pokračovať s nevyhnutnými cookies →\"]"],"","1000"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["a[aria-label=\"settings cookies\"]"],"","600"],["click",["a[onclick=\"Pandectes.fn.savePreferences()\"]"],"","750"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["cookie","GDPR_Consent","{\"essential\":true,\"functional\":true,\"analytical\":false,\"advertising\":false}"],["click",["button[data-cookieman-save]"],"","1000"],["cookie","cookieControlPrefs","[\"essential\"]"],["click",["a#CookieBoxSaveButton"],"","1000"],["click",["div#cookiescript_reject"],"","1000"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["div.tvp-covl__ab"],"","1000"],["cookie","cookieConsent","{}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["click",["button#moreSettings"],"","600"],["click",["button#saveSettings"],"","750"],["click",["button[data-stellar=\"Secondary-button\"]"],"","1500"],["cookie","cookieconsent_mode","[]"],["click",["button[class=\"consent-button agree-necessary-cookie\"]"],"","1000"],["cookie","orejime","{\"google-analitics\":false,\"wordpress\":true}"],["cookie","_notified_","Cookies verified:"],["click",["button[data-test=\"cookie-finom-card-continue-without-accepting\"]"],"","2000"],["click",["button#declineButton"],"","1000"],["cookie","_pCookiesP","1","",""],["cookie","_pCookies","[\"2\",\"3\",\"1\"]"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","vzs_consent_necessary","granted"],["click",["button#consent_wall_optout"],"","1000"],["cookie","brd_cookie_consent","{\"name\":\"accept_mkt\",\"saved_at\":1,\"settings\":{\"necessary\":true,\"pers\":false,\"perf\":false,\"mkt\":false}}"],["click",["button#footer_tc_privacy_button_3"],"","1000"],["cookie","cookienote","set"],["click",["button[aria-label=\"vypnout personalizaci\"]"],"","1800"],["cookie","cookieInfo","ja"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["span.sd-cmp-2jmDj"],"","1000"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","gdpr","mandatory=1,marketing=0,media=1"],["click",["button.tarteaucitronDeny"],"","1800"],["click",["button[data-cookie_version=\"true3\"]"],"","1000"],["click",["button.button-tertiary"],"","600"],["click",["button[class=\"focus:text-gray-500\"]"],"","1000"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["cookie","ppw-cookie","{\"consents\":[12],\"uuid\":\"1\",\"acceptance-time\":\"1\"}"],["click",["button#denyBtn"],"","1000"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27}","1year"],["click",["a.cookie-settings"],"","700"],["click",["button.cookie-popup-close"],"","900"],["cookie","sc-ccv2","ack"],["cookie","cookies_and_content_security_policy","[]"],["click",["a[data-vtest=\"reject-all\"]"],"","2000"],["cookie","gdpr_c","c","","","reload","1"],["click",["button#_tealiumModalClose"],"","1000"],["cookie","gdprcookienotice","{\"date\":\"1\",\"necessary\":true,\"performance\":false,\"analytics\":false,\"marketing\":false}"],["click",["span.as-js-close-banner"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","cookie-consent","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\"}"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",["#cookiescript_reject"],"","500"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["cookie","consentCookie","{\"necessary\":\"NO_CHOICE\",\"functional\":\"DENIED\",\"performance\":\"DENIED\",\"targeting\":\"DENIED\",\"social\":\"DENIED\"}"],["click",["button#CTA_BUTTON_TEXT_CTA_WRAPPER"],"","2000"],["local","cookiesAllowed","[\"strictly\"]"],["local","cookie-preferences","{\"analytics-cookies\":false,\"profiling-cookies\":false}"],["local","cookie-notice-accepted-version","1"],["click",["a.necessary_cookies"],"","1200"],["click",["button.cookies-btn"],"","1000"],["click",["span[data-ga-action=\"disallow_all_cookies\"]"],"","1000"],["click",["button[onclick=\"cancelCookies()\"]"],"","1000"],["click",["pnl-cookie-wall-widget >>> button.pci-button--secondary"],"","2500"],["click",["button#refuse-cookies-faldon"],"","1000"],["cookie","cookiebar_accept_functional","$now$"],["cookie","cookiebar_accept_version","20231122093052"],["cookie","onfy_consents","necessary=unbedingt_erforderliche_cookies&targeting=&functional=&performance="],["cookieAndReload","onfy_consents_version","2","",""],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookie","hol_CookiePreferences","{\"necessary\":true,\"analytics\":false,\"advertising\":false}"],["click",["#cmpwrapper >>> a.cust-btn[onclick*=\"__cmp('setConsent'"],"1)\"]","","1500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0"],["click",["a[fs-consent-element=\"deny\"]"],"","2000"],["click",["button.c_link"],"","1000"],["cookie","cookie-consent-1","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["[style] > [style] > s-button[data-testid=\"button--einstellungen-speichern\"] > button.s-button__button"]],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["[id=\"qc-cmp2-ui\"] [mode=\"secondary\"]"],"","2000"],["click",["[id=\"qc-cmp2-ui\"] button[class*=\"css-\"]:nth-of-type(1)"],"","3000"],["click",["button[id=\"didomi-notice-agree-button\"]"]],["local","acceptedCookies","{\"performance\":false,\"necessary\":true}"],["click",["#qc-cmp2-container #disagree-btn"],"","4000"],["click",["#notice button[title=\"Godkänn alla\"]"]],["cookieAndReload","cookie-preferences","{\"functionality\":true,\"advertising\":false,\"analytics\":false,\"socialMedia\":true,\"lastUpdated\":\"99999999999999\"}"],["click",[".cmp-banner .accept-all"]],["click",[".btn.btn-primary"]],["click",[".cmp-banner button.accept-all"]],["local","cookie_consent","{\"necessary\":true,\"functional\":true,\"analytics\":false,\"marketing\":false,\"timestamp\":\"$currentISODate$\"}"],["cookie","cookieyes-consent","consentid:0,consent:yes,action:yes,necessary:yes,functional:yes,analytics:no,performance:yes,advertisement:no,other:no"],["click",[".ccm--decline-cookies"],"","1000"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","/copy|keydown/"],["stopOnRead","nocontextmenu"],["stopListener","","mdp"],["stopOnWrite","document.onselectstart"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","disable_copy"],["stopScript","document.onselectstart"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopScript","document.oncopy"],["stopScript","jQuery","contextmenu"],["stopInterval","debugger"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|style","#body_game"],["stopScript","disableSelection"],["stopOnWrite","disableSelection"],["stopListener","copy","pagelink"],["stopScript","document.body.oncontextmenu"],["stopScript","document.addEventListener","contextmenu"],["stopScript","document.onkeypress"],["set","console.clear","undefined"],["removeAttribute","oncontextmenu","#VdoPlayerDiv"],["stopOnRead","openOverlaySignup"],["removeText","script","preventDefault"],["removeText","script","stopRefreshSite"],["stopListener","/contextmenu|copy/"],["stopListener","mousedown","dispatch"],["removeText","script","stopPrntScr"],["stopOnWrite","mensagem"],["removeText","script","contextmenu"],["stopListener","contextmenu","_0x"],["set","devtoolsOpen","false"],["removeText","script","devtoolsDetector"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["stopInterval","devtool"],["stopTimeout","devtool"],["stopListener","afterKeydown"],["stopListener","keydown","void"],["stopListener","copy","void"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["stopOnRead","document.body.onselectstart"],["answerFetch","googlesyndication"],["stopInterval","DevToolsOpen"],["stopOnStack","$","/mainseto.js:286:1"],["removeText","script","contentprotector"],["replaceText","script","keydown","ooo"],["replaceText","script","onkeydown","ooo"],["replaceText","script","contextmenu","ccc"],["stopOnRead","oncontextmenu"],["stopListener","/contextmenu|copy|cut|key/","","elements","document"],["fastInterval","j.value--","1000","0.001"],["set","document.onmousedown","trueFunc"],["stopListener","","blockEvent"],["replaceText","script","/\\be(vent)?\\.preventDefault\\(\\);?/g"],["removeText","script","'contextmenu'"],["stopListener","contextmenu","event.dispatch"],["removeAttribute","onpaste","input[onpaste=\"return false\"]","complete"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopOnRead","HTMLElement.prototype.oncontextmenu"],["stopOnRead","uxGuid"],["set","killads","true"],["set","PASSER_videoPAS_apres","0"],["stopTimeout","adsbygoogle"],["stopTimeout","AdBlocker"],["answerXhr","googlesyndication","length:10"],["removeText","script","__ADB_COOLDOWN__"],["replaceText","script","/^self\\./","(()=>{const a={apply:(a,e,o)=>(o[0]?.src?.includes?.(\"nitropay.com/ads\")&&setTimeout((()=>{window.nitroAds=window.nitroAds||{createAd:()=>{let n='function ye(e,t){var r;if(\"\"!=typeof t)return y.R.error(typeof t),y.R.error(t),null;const n=JSON.parse(JSON.stringify(t));if(t.acceptable)return null;if(t.sizes||=[],t.sizes&&t.sizes.length>0){const e=[];for(const r of t.sizes)2===r.length?e.push([Number(r[0]),Number(r[1])]):y.R.error(\"\");t.sizes=e}if(t.format&&t.format===w.e.Article)return(0,v.zL)(e,t,ve);if(t.format&&t.format===w.e.StickyStack)return(0,v.ek)(e,t,ve);if((0,c.zI)(t.format)||t.format===w.e.Rail){const n=me.findIndex((t=>e===t.id)),i=n>-1?me[n]:null;if(i&&i.createdAt&&Date.now()-i.createdAt<50)return y.R.debug(\"\"),null;const o=document.getElementById(e);if(o){try{y.R.debug(\"\"),o.remove(),i&&null!=(r=document.getElementById(i.id+\"\"))&&r.remove()}catch(e){y.R.debug(e)}return ve(e,t)}}return t.delayLoading?(0,v.hZ)(e,t,ve):t.format===w.e.SmartFlex?async function(e,t,r){const n=document.getElementById(e);if(!n)return y.R.warn(\"\"),[];t.format=w.e.SmartFlex,t.video||={},t.video.float=w.jz.Never;const i=[],o=W(n);if((o.width||o.maxWidth||window.innerWidth)<300)return y.R.warn(\"\"),n.remove(),[];n.style.maxWidth=\"\",n.style.width=\"\",n.style.height=\"\",n.style.display=\"\",n.style.flexWrap=\"\",n.style.flexDirection=\"\",n.style.placeContent=\"\";let l=document.getElementById(\"\");return l||(l=document.createElement(\"\"),l.id=\"\",n.appendChild(l)),t.sizes=L(n,{ignoreBounds:!0}),i.push(await r(\"\",t)),i}(e,t,ve):(y.R.getLevel()===y.R.levels.TRACE&&console.log(\"\",{id:e,originalOptions:n,options:t}),ve(e,t))}'},siteId:1487,addUserToken:()=>{},clearUserTokens:()=>{},blocklist:[],queue:[],loaded:!0,version:\"20251114 2dd5c12\",geo:\"\"}}),1e3),Reflect.apply(a,e,o))};window.HTMLBodyElement.prototype.appendChild=new Proxy(window.HTMLBodyElement.prototype.appendChild,a)})();self.","sedCount","1"],["stopTimeout",".getState();","4500"],["stopTimeout","holidAds"],["local","jelonka_news_ad_access_gate_v2_first_detected_at","$now$"],["local","jelonka_news_ad_access_gate_v2_soft_dismissed_at","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopOnRead","addLink"],["set","valid_user","true"],["stopOnRead","_sp_._networkListenerData"],["stopScript","jQuery","undefined"],["stopTimeout","()","2000"],["stopOnRead","ABDSettings"],["stopOnWrite","hidekeep"],["stopScript","jQuery","restriction"],["stopTimeout","()","1500"],["set","abd","false"],["set","detectPrivateMode","noopFunc"],["stopTimeout","adsBlocked"],["stopTimeout","loginModal","500"],["stopTimeout","__ext_loaded"],["stopTimeout","faq/whitelist"],["stopOnRead","abStyle"],["stopTimeout","offsetHeight"],["stopOnRead","ga_ExitPopup3339"],["stopListener","","t.preventDefault"],["stopScript","jQuery","ai_adb"],["stopListener","copy","replaceCopiedText"],["stopScript","$","undefined"],["stopOnWrite","ondragstart"],["set","better_ads_adblock","0"],["stopScript","document.addEventListener"],["stopTimeout","body"],["stopListener","","ads"],["stopOnRead","document.body.setAttribute"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onkeydown|onmousedown"],["stopListener","contextmenu","a"],["removeAttribute","onselectstart|ondragstart|oncontextmenu","div.story_text","complete"],["stopOnRead","document.body.oncopy"],["removeAttribute","oncontextmenu|ondragstart"],["stopScript","document.getElementById","adblock"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopScript","$","juicyads"],["stopEvalIf","oncontextmenu"],["stopListener","","adtoniq"],["stopOnWrite","FuckAdBlock"],["stopTimeout","adStillHere"],["removeAttribute","oncontextmenu|onMouseDown|style"],["stopScript","$","Adblock"],["removeAttribute","oncontextmenu|oncopy"],["removeAttribute","oncontextmenu|ondragstart|onselectstart","body"],["set","getSelection","undefined"],["stopListener","/contextmenu|mousedown/"],["set","document.onkeydown","null"],["stopOnRead","admrlWpJsonP"],["stopScript","addEventListener","adsbygoogle.length"],["stopListener","/dragstart|keyup|keydown/"],["removeAttribute","oncontextmenu|ondragstart|oncopy|oncut",".select-none","stay"],["stopTimeout","ads"],["removeAttribute","oncontextmenu|onDragStart|onselectstart"],["stopListener","load","adLazy"],["removeAttribute","style","body[style=\"user-select: none;\"]","stay"],["stopOnRead","b2a"],["removeAttribute","oncopy|oncut|onselectstart|style|unselectable","body","stay"],["set","document.body.oncut","null"],["set","document.body.oncopy","null"],["stopListener","/copy|cut|selectstart/"],["stopTimeout","donation-modal"],["stopScript","update_visit_count"],["stopTimeout","onscroll","5500"],["stopTimeout","login","5000"],["stopScript","showAdblockerModal"],["local","simple-funnel-name","$remove$"],["removeText","script","/setTimeout.*style/"],["removeAttribute","oncontextmenu|ondragstart|onkeydown|onmousedown|onselectstart|onselect|oncopy|onbeforecopy|onmouseup"],["stopOnStack","document.createElement","createAdblockFallbackSubscribeToProtopageAdDiv"],["stopTimeout","gnt_mol_oy"],["stopTimeout","adsok"],["removeClass","disable-selection","body"],["stopListener","/contextmenu|keydown|keypress|copy/"],["removeText","script","/adblock/i"],["stopListener","DOMContentLoaded","ready"],["set","document.body.oncopy","null","3"],["set","document.body.onselectstart","null","3"],["set","document.body.oncontextmenu","null","3"],["fastInterval","Clipboard","1000","0.001"],["stopListener","keydown","keyCode"],["set","Object.prototype._detectLoop","noopFunc"],["cookie","ezgwcc","1","",""],["stopOnStack","console.clear"],["stopListener","contextmenu","undefined"],["removeText","script","btnHtml"],["fastTimeout","count"],["set","document.oncopy","noopFunc"],["removeText","script","/$.*ready.*setInterval/"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["removeText","script","disable_copy"],["removeText","script","nocontext"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopListener","DOMContentLoaded","ads"],["stopInterval","ads"],["set","placeAdsHandler","noopFunc"],["session","adblock","true"],["stopTimeout","adsbygoogle","2000"],["removeText","script","ab927c49cf1b"],["removeText","script","adblock"],["cookie","_ad","0","",""],["fastInterval","loadexternal","1000"],["stopScript","document.onkeydown","disableCTRL"],["removeText","script","keyCode"],["stopListener","contextmenu","return\"undefined\""],["click",[".seo-landing-modal-cancel-btn .design-system-button-container"],"","500"],["removeText","script","/adbl/i"],["stopScript","document.oncontextmenu","preventDefault"],["local","reference_offer","__q_objt|{\"offer_type\":\"PROMOTION\"}"],["local","show_offer","__q_bool|0"],["local","show_offer_timestamp","__q_numb|9999999999999"],["stopListener","mousedown","function(t)"],["removeText","script","onerror"],["local","android-install-modal-skipped-until","9999999999999"],["removeClass","modal-open","body"],["removeClass","darken","body"],["replaceArgument","navigator.registerProtocolHandler","0","noopFunc","condition","mailto"],["cookie","FTR_Article_PageView","2","",""],["click",["div[id^=\"alia-popup-root-alia-\"] div[aria-label=\"Close popup\"]"]]],"sites":{"sss.fi":[0],"allkpop.com":[1],"keengamer.com":[1],"merriam-webster.com":[1],"sevenforums.com":[1],"sportsnaut.com":[1],"windows101tricks.com":[1,825],"elgiganten.dk":[2],"gigantti.fi":[2],"historianet.fi":[2,374,375,498],"fimfiction.net":[3,855],"nahima.be":[4],"stemcelldonor.be":[4],"verpackungsstadl.at":[5],"ras.bz.it":[6],"gabriel-godard.com":[7],"motoclubernee.com":[7],"printscan.com":[8],"unka.bilecik.edu.tr":[8],"gov.pt":[9],"app.arzt-direkt.de":[10],"melee.gg":[11,21,27],"cyberfolks.pl":[12],"pigmentmarkets.com":[13],"raceresult.com":[13],"timeoutdoors.com":[13],"bettersafe.at":[14],"bhbikes.com":[15],"generalitranquilidade.pt":[16,126],"shrapnel.com":[17],"traqq.com":[18],"hfm-frankfurt.de":[19],"hikoki-powertools.eu":[20],"kontextwochenzeitung.de":[20],"oekolandbau.de":[20],"photovoltaik-bw.de":[20],"swrng.de":[22],"3d-foto.cz":[23,24,25],"plavte.cz":[23,24,25],"ulevapronohy.cz":[23,24,25],"fantasyfitnessing.com":[26],"lektury.gov.pl":[28],"hana-book.fr":[29],"logo.pt":[30,126],"bvmed.de":[31],"spel.nl":[32],"plusportal.hr":[33],"crfop.gdos.gov.pl":[34],"techmot24.pl":[35],"myschool.mos.ru":[36],"consumidor.gov.pt":[37],"gpiaaf.gov.pt":[37],"docs.civic.com":[38],"docs.yagpdb.xyz":[38],"sutterhealth.org":[39],"rvsq.gouv.qc.ca":[40],"bad-scherer.de":[41,42],"everjump.fit":[43],"geurwolkje.nl":[43],"mamm.ch":[43],"pureness.se":[43],"snockscoffee.com":[43],"aurumcars.de":[44],"skyrc.com":[45],"tickets.dehortus.nl":[46,49,129],"webshopdewisselslag.recreatex.be":[46,50,130],"fineartsmuseum.recreatex.be":[47,51,130],"evivanlanschot.nl":[48],"triviacreator.com":[52],"blaze.bet.br":[53],"sushi.com":[54],"uranium.io":[55],"quantamagazine.org":[56,235],"qatarairways.com":[57,58,68,144,176],"hello.one":[59],"zonerpress.cz":[60,211],"mader.bz.it":[61,62,63],"renewal.ru":[64],"enso.de":[65,67,160],"cuapp.com":[66],"store-philips.tw":[66],"vilson.com":[66],"zeoob.com":[69],"teodor.bg":[70],"cancercentrum.se":[71,102],"sverigesingenjorer.se":[72],"latimes.com":[73],"shop.elbers-hof.de":[74,75],"clickbank.com":[76],"autotrader.ca":[77],"sweet24.de":[78],"mycare.de":[79,80,111],"eneba.com":[81],"my.eneba.com":[82],"easywintergarten.de":[83],"die-plank.de":[84,85,86,87,346,347,348,349],"zutobi.com":[88,169,170,171],"digi.ro":[89],"acce.es":[90],"beerballer.com":[90],"lempaala.ideapark.fi":[90],"omviajesyrelatos.com":[90],"productosmanchegos.es":[90],"varcevanje-energije.si":[90],"codecamps.com":[91],"vilgain.com":[92],"electroprecio.com":[93],"scidoo.com":[94],"photopoint.ee":[95],"translit.ru":[96],"halonen.fi":[97,100,101,237,238],"kastner-oehler.de":[98],"gigasport.de":[99],"mahindraelectricsuv.com":[103],"community.creative-assembly.com":[104],"cotswoldoutdoor.com":[105],"amigosmuseoreinasofia.org":[106],"knime.com":[107,195],"press.princeton.edu":[107],"rolls-roycemotorcars.com":[108],"kupkolo.cz":[109],"pompo.cz":[109],"snowboardel.cz":[109],"xm.sk":[109],"okko.tv":[110],"g-nestle.de":[112],"mientus.com":[112],"natuerlich-holzschuhe.de":[112],"pnel.de":[112],"sanha.com":[112],"shop.ac-zaun-center.de":[112],"sps-handel.net":[112],"storm-proof.com":[112],"vansprint.de":[112],"zeinpharma.de":[112],"hofer-kerzen.at":[113],"karls-shop.de":[114],"mythical.market":[115],"prageru.com":[116,155,157],"smartservices.icp.gov.ae":[117],"ford.se":[118],"olx.kz":[119],"omega-nuernberg.servicebund.com":[120],"brazzersnetwork.com":[121],"tuffaloy.com":[122],"hiking.biji.co":[123],"guide-bordeaux-gironde.com":[124],"guide-du-perigord.com":[124],"russia-tv.online":[125],"roomsandspaces.ca":[127],"medtube.net":[128],"hachettebookgroup.com":[131,132],"brasiltec.ind.br":[133],"xhamster.com":[133],"xhamster1.desi":[133],"xhchannel.com":[133,890],"kamera-express.nl":[134],"aplgo.com":[135],"datezone.com":[136],"alphaspel.se":[137],"fundamenta.hu":[137,200],"ebank.fundamenta.hu":[138,201],"pazarama.com":[139],"crosig.hr":[140,141],"sanswiss.pl":[142],"intergiro.com":[143],"ananas.rs":[143,597,598],"svenskhalsokost.se":[145],"drainagebuizen.nl":[146],"schrikdraad.net":[146],"withings.com":[147,149,264],"valtiokonttori.fi":[148],"oead.at":[150],"oklo.com":[151],"arning-bau.de":[152],"norlysplay.dk":[153],"vivenu.com":[154],"playlumi.com":[155,157,158],"novayagazeta.eu":[156],"hdi-mobility-solution-fr.com":[159],"tokvila.lt":[161,162],"beta-accounts.paradoxinteractive.com":[163],"markets.com":[164,166,167],"truckmall.cz":[165],"omniwood.be":[168],"raspberrypi.dk":[172],"etsy.com":[173,432],"againstdata.com":[174],"doctordle.org":[175],"votegroup.de":[177,178],"dvag.de":[179],"ecologi.com":[180],"eikaforsikring.no":[181,182],"catawiki.com":[183,184,204],"dragshop.com":[185],"biona-shop.de":[186],"hair-body-24.de":[186],"kierratyskeskuspatina.fi":[186],"prague-catering.cz":[187],"ti.com":[188],"plastischechirurgie-muenchen.info":[189],"aura.american.edu":[190,191],"openaccess.wgtn.ac.nz":[190,191],"gmr-foto.at":[192],"royalhuisman.com":[193],"booking2.reederei-hiddensee.de":[194,230,255],"allfunds.com":[195],"newpharma.de":[196,197,198],"gem.cbc.ca":[199],"destatis.de":[202],"auslandsschulwesen.de":[203],"kijiji.ca":[205],"autohaus-diefenbach-waldbrunn.de":[206],"ford-bischoff-neumuenster.de":[206],"ford-dinnebier-leipzig.de":[206],"ford-kestel-marktzeuln.de":[206],"ford-klaiber-bad-friedrichshall.de":[206],"ford-sg-neu-ulm.de":[206],"geosfreiberg.de":[207,226],"techstores.gr":[208,209],"businessclass.com":[210,286],"intramuros.org":[212,213],"kinocheck.de":[214],"konicaminolta.ca":[215],"konicaminolta.us":[215],"bayernlb.de":[216,261],"copaamerica.com":[217],"mall.cz":[218,219,220],"kyoceradocumentsolutions.fr":[221,371,372],"arbrikadrex.de":[222],"arkenzoo.se":[223,631],"playtesting.games":[224],"nicequest.com":[225],"cleverbot.com":[227],"adidas.cl":[228],"adidas.de":[228],"adidas.no":[228],"oesterreichsenergie.at":[229],"pixieset.com":[231,232],"web2.0calc.fr":[233],"bike-components.de":[234],"linztourismus.at":[236],"godbolt.org":[239],"anmarlube.com":[240],"vitalllit.com":[240],"lifespan.io":[241],"cooleygo.com":[242],"pwsweather.com":[243],"bitscrunch.com":[244,245,246],"bayern-gegen-gewalt.de":[247],"flixclassic.pl":[248],"bzgcc.bz.it":[249],"caldaro.eu":[249],"ccsaltosciliar.it":[249],"comun.sanmartindetor.bz.it":[249],"comune.braies.bz.it":[249],"comune.campotures.bz.it":[249],"comune.chiusa.bz.it":[249],"comune.egna.bz.it":[249],"comune.falzes.bz.it":[249],"comune.gais.bz.it":[249],"comune.laces.bz.it":[249],"comune.naturno.bz.it":[249],"comune.naz-sciaves.bz.it":[249],"comune.parcines.bz.it":[249],"comune.perca.bz.it":[249],"comune.plaus.bz.it":[249],"comune.prato.bz.it":[249],"comune.predoi.bz.it":[249],"comune.proves.bz.it":[249],"comune.rasunanterselva.bz.it":[249],"comune.renon.bz.it":[249],"comune.rifiano.bz.it":[249],"comune.rodengo.bz.it":[249],"comune.salorno.bz.it":[249],"comune.sanleonardoinpassiria.bz.it":[249],"comune.sanlorenzodisebato.bz.it":[249],"comune.sanmartinoinbadia.bz.it":[249],"comune.sanmartinoinpassiria.bz.it":[249],"comune.sanpancrazio.bz.it":[249],"comune.santacristina.bz.it":[249],"comune.sarentino.bz.it":[249],"comune.scena.bz.it":[249],"comune.selvadivalgardena.bz.it":[249],"comune.senales.bz.it":[249],"comune.sesto.bz.it":[249],"comune.silandro.bz.it":[249],"comune.sluderno.bz.it":[249],"comune.valdaora.bz.it":[249],"comune.valdivizze.bz.it":[249],"famos.bz.it":[249],"gem2go.info":[249],"gemeinde.gais.bz.it":[249],"gemeinde.klausen.bz.it":[249],"gemeinde.latsch.bz.it":[249],"gemeinde.naturns.bz.it":[249],"gemeinde.natz-schabs.bz.it":[249],"gemeinde.neumarkt.bz.it":[249],"gemeinde.olang.bz.it":[249],"gemeinde.partschins.bz.it":[249],"gemeinde.percha.bz.it":[249],"gemeinde.pfalzen.bz.it":[249],"gemeinde.pfitsch.bz.it":[249],"gemeinde.plaus.bz.it":[249],"gemeinde.prad.bz.it":[249],"gemeinde.prags.bz.it":[249],"gemeinde.prettau.bz.it":[249],"gemeinde.proveis.bz.it":[249],"gemeinde.rasenantholz.bz.it":[249],"gemeinde.riffian.bz.it":[249],"gemeinde.ritten.bz.it":[249],"gemeinde.rodeneck.bz.it":[249],"gemeinde.salurn.bz.it":[249],"gemeinde.sandintaufers.bz.it":[249],"gemeinde.sarntal.bz.it":[249],"gemeinde.schenna.bz.it":[249],"gemeinde.schlanders.bz.it":[249],"gemeinde.schluderns.bz.it":[249],"gemeinde.schnals.bz.it":[249],"gemeinde.sexten.bz.it":[249],"gemeinde.stchristina.bz.it":[249],"gemeinde.stleonhardinpasseier.bz.it":[249],"gemeinde.stlorenzen.bz.it":[249],"gemeinde.stmartininthurn.bz.it":[249],"gemeinde.stpankraz.bz.it":[249],"gemeinde.wolkensteiningroeden.bz.it":[249],"hoechst.at":[249],"kitzbuehel.at":[249],"renon.eu":[249],"ritten.eu":[249],"st-pankraz.at":[249],"stockerau.at":[249],"help.sap.com":[250],"sberbank.com":[251,252],"ttela.se":[253],"posterstore.eu":[254],"sgbdigital.de":[256],"ubereats.com":[257,404,512],"beinsports.com":[258,461],"manutd.com":[259],"ecuavisa.com":[260],"kosmas.cz":[262],"czapek.com":[263],"travelfranceonline.com":[265],"bluebell-railway.com":[266],"ipouritinc.com":[266,267,268],"mailhilfe.de":[266],"myc-media.de":[266],"powerup-gaming.com":[266],"prolocotarquinia.it":[266],"pulltaps.com":[266],"raoul-follereau.org":[266],"techfundingnews.com":[266],"kymppikatsastus.fi":[267,269,376,378],"opencascade.com":[267],"visnos.com":[270],"ccaf.io":[271,274],"mvideo.ru":[272],"pmi.org":[273],"178.ru":[275],"56.ru":[275],"68.ru":[275],"93.ru":[275],"ngs55.ru":[275],"ya62.ru":[275],"bytello.com":[276],"app.standards.site":[277],"helium.com":[278],"evernote.com":[279,293,668,669],"aha-music.com":[280,780],"markimicrowave.com":[281],"thai-novel.com":[282],"sonyliv.com":[283,299],"adef-emploi.fr":[284],"artisan.co":[285],"mein-osttirol.rocks":[287],"ickonic.com":[288],"fiberlogy.com":[289],"nationalexpress.de":[290],"femibion.rs":[291],"justinguitar.com":[292],"sharesight.com":[294,319],"gdh.digital":[295],"lazyrecords.app":[296],"estrelabet.bet.br":[297],"hiring.amazon.com":[297],"ticketmelon.com":[298],"ctrader.com":[300,301,304],"6amgroup.com":[302],"traefik.io":[303],"voltadol.at":[305],"ksef.podatki.gov.pl":[306],"fold.dev":[307],"sekisuialveo.com":[308,309],"simpleswap.io":[310],"anilib.me":[311],"hentailib.me":[311],"p2p.land":[312],"studiobookr.com":[313],"pngtree.com":[314,320],"wokularach.pl":[315],"geizhals.de":[316],"oneskin.co":[317],"baic.cz":[318],"learngerman.dw.com":[321],"giselles.ai":[322],"khanacademy.org":[323,522],"erlus.com":[324,325],"omroepbrabant.nl":[326,327,328],"aida64.it":[329,330],"aida64russia.com":[329,330],"v2.xmeye.net":[331],"negrasport.pl":[332],"skanzen.hu":[333],"data.carbonmapper.org":[334],"solscan.io":[335],"andsafe.de":[336],"inselberlin.de":[337],"remington-europe.com":[338],"communitycrimemap.com":[339],"beenverified.com":[340],"wrestlezone.com":[341],"norskfamilie.no":[342,343],"scholpp.com":[344],"cateringvandenberg.nl":[345],"ceratrends.com":[345],"cirrusassessment.com":[345],"cmos.ie":[345],"newsbook.com.mt":[345],"leeb-milch.at":[350],"walserstolz.at":[351],"puzzleyou.de":[352],"puzzleyou.lu":[353],"hartfordbusiness.com":[354],"godtlevert.no":[355,410],"conversion-rate-experts.com":[356,357],"merkur.si":[358,359,360],"vadhander.kramfors.se":[361,398],"gadgethacks.com":[362],"autismiliitto.fi":[363,364],"la-becanerie.com":[365],"breitachklamm.com":[366],"fewo-heides-haus.de":[366],"landurlaub-allgaeu.de":[366],"schraudolf-oberstdorf.de":[366],"zipfelbund.de":[366],"immobilise.com":[367],"artemide.com":[368],"4kfilme.de":[369,370],"199-euro-computer.de":[370],"abcteile24.de":[370],"adzurro.de":[370],"airportwebcams.net":[370],"annabeauty-stuttgart.de":[370],"audiovision.de":[370],"baycix.de":[370],"bbfun.de":[370],"beeze.de":[370],"blogyourthing.com":[370],"burzaucebnic.sk":[370],"campingbuddies.de":[370],"ciss.de":[370],"compagniefruitiere.fr":[370],"cornhub.army":[370],"dacsa.com":[370],"dollenberg-isolierung.de":[370],"egro-direktwerbung.de":[370],"ekiwi-blog.de":[370],"erp-up.de":[370],"fabian-heinz-webdesign.de":[370],"farbenherz.com":[370],"fitnesscenter-schardt.de":[370],"forum-koepenick.de":[370],"freegossip.gr":[370],"frohreich.de":[370],"gesundheitsladen-online.de":[370],"goerlach-gmbh.com":[370],"goessential.com":[370],"grupo-loma.com":[370],"gutshaus-neuendorf-usedom.de":[370],"holzkisten-fabrik.de":[370],"hookahx.de":[370],"hotelkristall.it":[370],"ivfp.de":[370],"jpgames.de":[370],"kmsw.de":[370],"knoblauch.de":[370],"lameerooftop.com":[370],"lb-consultores.com":[370],"lepetitmarchedauvergne.fr":[370],"media-consulting.ch":[370],"mfu-pilotenclub.at":[370],"mmo-sankar.de":[370],"nahrungsmittel-intoleranz.com":[370,836],"nebenwerte-magazin.com":[370],"noaf.de":[370],"nordlicht-ev.de":[370],"openforests.com":[370],"photofloh.de":[370],"profiel.de":[370],"pureselfmade.com":[370],"rechtsanwalt-nierfeld.de":[370],"symposium.org":[370],"tecalliance.net":[370],"tecsafe.de":[370],"theoblog.de":[370],"thinkingwithyou.com":[370],"timo-bernhard.de":[370],"tkm-systemtechnik.de":[370],"toplink.de":[370],"transport-versicherungen.info":[370],"tutonaut.de":[370],"upreply.de":[370],"vcfrankfurt.de":[370],"vectorsoft.de":[370],"vienna-interiors.at":[370],"vivoil.com":[370],"webtapete.de":[370],"weiterbildungsfinder.de":[370],"wildbits.de":[370],"wildpark-ortenburg.de":[370],"wolfgangallgaeuer.com":[370],"youngimages.de":[370],"rjtkauto.com":[373],"autodude.dk":[377],"valostore.se":[377],"tme.com":[379],"tele2.nl":[380],"apoteket.se":[381],"euroatla.pt":[381],"harzwasserwerke.de":[381],"werkenbijlidl.nl":[381],"consent.yahoo.com":[382],"vivantis-shop.at":[383,384],"e-shop.leonidas.com":[385,386,387],"bever.nl":[388],"forums.tomsguide.com":[389,390,391],"tomsguide.com":[392,804,919],"1001jeux.fr":[393,444,445],"1001pelit.com":[393,444,445],"elkspel.nl":[393,444,445],"giochixl.it":[393,444,445],"spelo.se":[393,444,445],"vkmag.com":[393,427,428],"webuyanycar.com":[393],"consent.ladbible.com":[394,395],"consent.unilad.com":[394,395],"consent.tyla.com":[394,395],"deejay.it":[396],"bne-portal.de":[397],"govirtuo.com":[399,400],"abw.by":[401],"onelink.to":[402],"bitget.com":[403,406],"yourindependentgrocer.ca":[403,464],"uber.com":[404,512],"obi.si":[405],"vous.sncf-connect.com":[407],"tvprofil.com":[408],"flibco.com":[409],"potilaanlaakarilehti.fi":[411],"pieces24.be":[412,413],"piecesauto24.com":[412,413,672],"guce.yahoo.com":[414],"craftelier.com":[415],"etos.nl":[416],"ploonk.fr":[417],"82-0.com":[418],"bahn.de":[419],"alpinclub-berlin.de":[420],"etudiant.gouv.fr":[421],"parcoursup.gouv.fr":[421],"perspektywy.pl":[422],"happy-420.de":[423,424],"hawle.de":[423,621],"erneuerbare-energien-aktuell.de":[425],"hornetsecurity.com":[425],"zahnspange-oelde.de":[425],"dailymail.com":[426],"asialadies.de":[429],"dominanteladies.de":[429],"fkk24.de":[429],"tattooladies.de":[429],"zaertlicheladies.de":[429],"1a-singleboerse.de":[430],"1a-stellenmarkt.de":[430],"europe1.fr":[431,498,529],"thuisbezorgd.nl":[433,434,435,602],"abola.pt":[436,843],"watson.ch":[436,793],"theverge.com":[436,813],"tunein.com":[436],"uefa.com":[436,509],"dicebreaker.com":[437,438],"thepopverse.com":[437,438],"app.solit-kapital.de":[439],"cmp.sky.it":[440],"stadtmobil.de":[441],"notion.so":[442,443],"viss.nu":[446],"consent-pref.trustarc.com":[447],"calciomercato.com":[448],"monocerus.pl":[449],"sj.se":[450,549],"eunews.it":[451],"omgevingsloketinzage.omgeving.vlaanderen.be":[452,453,454],"pip.gov.pl":[455],"dosenbach.ch":[456],"dw.com":[456,505,506],"hermann-saunierduval.it":[457],"protherm.cz":[457],"ab.gr":[458],"collectibles.mclaren.com":[459],"quotidiano.net":[460],"beauxarts.com":[461],"idealista.it":[461],"lejdd.fr":[461,497],"la-croix.com":[461],"lesnumeriques.com":[461],"marieclaire.fr":[461],"meteofrance.com":[461],"orange.fr":[461],"programme-television.org":[461,498],"tether.to":[462],"chron.com":[463],"greenwichtime.com":[463],"cmpv2.finn.no":[465],"cmp.e24.no":[466,467],"cmp.minmote.no":[466,467],"sap.com":[468,469,470],"oxxio.nl":[471,472,473,474,475],"fishingclash.game":[476],"remarkable.com":[477],"if-cdn.com":[478],"glowfestival.fi":[479],"omropfryslan.nl":[480],"spieljochbahn.at":[481],"ozap.com":[482],"le10sport.com":[482],"sourcepoint.n-tv.de":[483,510],"liverpoolworld.uk":[484],"londonworld.com":[484],"manchesterworld.uk":[484],"walesworld.com":[484],"warwickshireworld.com":[484],"leabank.no":[485],"elmundo.es":[486,498],"neumann.com":[487],"seznam.cz":[488],"cmp.seznam.cz":[489],"pcwelt.de":[490],"familie.de":[491],"n-tv.de":[492],"derstandard.at":[493],"movieplayer.it":[494],"multiplayer.it":[494],"skuola.net":[494,754],"weather.com":[495],"idnes.cz":[496],"actu.fr":[497],"bt.se":[497],"cas.sk":[497],"challenges.fr":[497],"ciclismoafondo.es":[497],"ebuyclub.com":[497],"eldiario.es":[497],"expressen.se":[497],"folkbladet.nu":[497],"france.tv":[497],"hoy.es":[497],"lalibre.be":[497],"laverdad.es":[497],"leparisien.fr":[497],"lesoir.be":[497,817],"marianne.cz":[497],"moviepilot.de":[497],"nieuwsblad.be":[497],"sncf-connect.com":[497],"tijd.be":[497,528],"video-streaming.orange.fr":[497],"lemon.fr":[498],"njpbs.org":[499],"cmpv2.foundryco.com":[500],"cmpv2.infoworld.com":[500],"sp-cdn.pcgames.de":[501],"lekiaviation.com":[502],"lotto.pl":[502],"kaerntnerjobs.at":[503],"octopusenergy.de":[504],"consent.caminteresse.fr":[507],"the-express.com":[508],"bluray-disc.de":[509],"elio-systems.com":[509],"dewezet.de":[510],"dnn.de":[510],"op-marburg.de":[510],"ostsee-zeitung.de":[510],"sn-online.de":[510],"waz-online.de":[510],"sinergy.ch":[511],"poco.de":[513,515],"moebel.de":[514,515],"moebel24.at":[514,515],"bike-magazin.de":[516],"connect.de":[516],"tk.de":[517,518,519,520],"www.tk.de":[521],"acmemarkets.com":[522],"n26.com":[522],"omnipod.com":[522],"pluto.tv":[522],"swisspass.ch":[522],"yoigo.com":[522],"incorez.com":[523],"timenterprise.it":[523],"hammerphones.com":[524],"cornwalllive.com":[525,526],"tuttoeuropei.com":[525,526],"austrian.com":[527],"orf.at":[528],"lieferando.de":[530,531,602],"elisa.ee":[532],"baseendpoint.haeuser.de":[533],"baseendpoint.stern.de":[533],"kanga.exchange":[534],"sp-manager-magazin-de.manager-magazin.de":[535],"blb-tourismus.de":[536],"bencebutor.hu":[537],"auto-medienportal.net":[538],"gmx.ch":[539],"mojehobby.pl":[540],"albert.cz":[541],"fass.se":[542],"lcp.fr":[543],"portal.newdaycards.com":[544],"landkreis-kronach.de":[545],"lisbonsaobentohotel.pt":[546],"metro.de":[547],"metro.rs":[548],"eobuv.sk":[550],"epantofi.ro":[550],"epapoutsia.gr":[550],"huk24.de":[551,552,553,554,691],"rooader.pl":[555],"fastweb.it":[556],"aelia.pl":[557],"budni.de":[558],"midasbuy.com":[559],"deterraskoning.nl":[560],"ventilatieland.nl":[561],"slightlytechnical.rs":[562],"vias.be":[563],"jobagent.ch":[564],"coolinarika.com":[565],"horsch.com":[566],"terchemicals-cee.com":[566],"terasiapacific.com":[566],"podleze-piekielko.pl":[566],"tgvinoui.sncf":[567],"l-bank.de":[568],"eok.ee":[569],"kubinaut.de":[570],"spp.nextpit.es":[571],"artvertisement.de":[572],"masmovilpanama.com":[573],"gov.ie":[574],"tonyschocolonely.com":[575],"lexibo.com":[575],"turncamp.com":[576],"seduo.cz":[577],"cv.lv":[577],"dirbam.lt":[577],"pamiatki.pl":[578],"initse.com":[579],"easyparts-recambios.es":[580,581],"tuttoautoricambi.it":[582,913],"pecasauto24.pt":[582,913],"piecesauto24.lu":[582,913],"rezervesdalas24.lv":[582,913],"cirrosi.com":[583],"attiva-mente.info":[583],"eingutertag.org":[584],"fayn.com":[585],"swffm.de":[586],"sklavenitis.gr":[587],"veiligverkeer.be":[588],"proteincompany.no":[589],"mfr.fr":[590],"iwabijoux.cz":[591],"bodysalon.cz":[591],"thkadan.cz":[591],"mobilservis.sk":[591],"nebo.app":[592],"etransport.pl":[593],"happysoaps.com":[594,595,596],"airbaltic.com":[599],"zorgzaam010.nl":[600],"privacy.bazar.sk":[601],"fortuneo.fr":[603],"dpd.com":[604],"finlayson.fi":[605,606],"cowaymega.ca":[605,606],"belleek.com":[607],"loopearplugs.com":[607,608],"letec.be":[609],"autobahn.de":[610],"javeahouses.com":[611],"ecmrecords.com":[612],"koch-mit.de":[612],"aerotime.aero":[613],"intersport.gr":[614],"tvp.pl":[615],"tvpparlament.pl":[615],"cunardcruceros.com":[616],"ceneo.pl":[617],"eon.pl":[618,619],"mega-image.ro":[620],"clickdoc.fr":[622],"europemetalfil.fr":[623],"silkeborgcaravancenter.dk":[624],"bronderslevcaravan.dk":[624],"finom.co":[625],"jysk.nl":[626],"dibaq.com":[627,628],"boohooman.com":[629,630],"bildconnect.de":[632],"m2m-mobil.de":[632],"brightdata.com":[633],"cdiscount.com":[634],"becker-antriebe.shop":[635],"nemck.cz":[636],"rehadat-gkv.de":[637],"swedbankrobur.se":[638],"skurupssparbank.se":[638],"roslagenssparbank.se":[638],"kindaydresparbank.se":[638],"sparbankennord.se":[638],"swedbank.no":[638],"topannonces.fr":[639],"keiju.fi":[640],"puolenkuunpelit.com":[640],"sydanmerkki.fi":[640],"verkkokauppatukku.fi":[640],"buyzoxs.de":[641],"interieur.gouv.fr":[642],"toureiffel.paris":[642],"economie.gouv.fr":[642],"education.gouv.fr":[642],"livoo.fr":[642],"su.se":[642],"digitalo.de":[643],"teichitekten24.de":[644,645],"koempf24.de":[644,645],"asnbank.nl":[646],"stadtwerke-bonn.de":[647],"kfzparts24.de":[648],"napakka.fi":[649],"ubb-pensions.bg":[650,651],"supply.amazon.com":[652],"diazfloristasestrella.com":[653],"sumoingenio.com":[653],"elserratplanoles.com":[653],"afplr.fr":[653],"agiratou.com":[653],"ayudatranspersonal.com":[653],"caleulalia.com":[653],"cande-sur-beuvron.com":[653],"casadelaveiga.com":[653],"cortilar.com":[653],"glaskogen.se":[653],"helux.se":[653],"informamiele.it":[653],"e-jumbo.gr":[654],"printsimple.eu":[655],"tracfone.com":[656],"weareethos.com":[657],"rai.it":[658],"hs-coburg.de":[659],"hs-rm.de":[659],"uni-ulm.de":[659],"zen.com":[660],"erlebnissennerei-zillertal.at":[661],"swiss-sport.tv":[662],"targobank-magazin.de":[663],"adisfaction.ch":[664],"shop.mango.com":[665],"washingtonpost.com":[666],"nomorobo.com":[667],"collinsaerospace.com":[670],"radioapp.lv":[671],"setasdesevilla.com":[673],"postnl.be":[674],"sacyr.com":[675],"natgeojunior.nl":[676,677],"onfy.de":[678,679],"totalmoney.pl":[680,681,682,683],"deliciousmagazine.pl":[680,681,682,683],"dailywrap.ca":[681,682,683],"dailywrap.uk":[681,682,683],"hukumonline.com":[684],"nwzonline.de":[685],"abtsgmuender-bank.de":[686],"bank1saar.de":[686],"die-raiffeisenbank.de":[686],"eckernfoerder-bank.de":[686],"frankfurter-volksbank.de":[686],"gestalterbank.de":[686],"muenchner-bank.de":[686],"raiba-gh.de":[686],"raiba-grimma.de":[686],"raiba-rastede.de":[686],"raiba-smue-stauden.de":[686],"raiba-suedhardt.de":[686],"raibacalw.de":[686],"raibadirekt.de":[686],"raibahallertau.de":[686],"raiffeisenbank-gruibingen.de":[686],"raiffeisenbank-regensburg.de":[686],"raiffeisenbankersingen.de":[686],"rb-af.de":[686],"rb-alw.de":[686],"rb-arnstorf.de":[686],"rb-bad-saulgau.de":[686],"rb-dietersheim.de":[686],"rb-eggenthal.de":[686],"rb-kirchweihtal.de":[686],"rb-koetzting.de":[686],"rb-oberaudorf.de":[686],"rb-pfaffenhausen.de":[686],"rb-reute-gaisbeuren.de":[686],"rb-sobland.de":[686],"rbbai.de":[686],"rbleezen.de":[686],"rbscharrel.de":[686],"rheingauer-volksbank.de":[686],"rv-ebe.de":[686],"unsere-raiba.de":[686],"v-vb.de":[686],"vb-gescher.de":[686],"vb-kempen.de":[686],"vb-lauterecken.de":[686],"vb-muensterland.de":[686],"vb-nordhuemmling.de":[686],"vb-sauerland.de":[686],"vb-vso.de":[686],"vb3.de":[686],"vbank.de":[686],"vbgebhardshain.de":[686],"vbghb.de":[686],"vbgn.de":[686],"vbinswf.de":[686],"vbkraichgau.de":[686],"vboyten.de":[686],"vbrb-amg.de":[686],"vbrn.de":[686],"vbsprockhoevel.de":[686],"vbvechta.de":[686],"vbvorpommern.de":[686],"voba-fds.de":[686],"voba-kw.de":[686],"voba-mainspitze.de":[686],"voba-owd.de":[686],"voba-worpswede.de":[686],"vobakn.de":[686],"volksbank-berg.de":[686],"volksbank-brawo.de":[686],"volksbank-buehl.de":[686],"volksbank-butzbach.de":[686],"volksbank-heinsberg.de":[686],"volksbank-kassel-goettingen.de":[686],"volksbank-kierspe.de":[686],"volksbank-kleverland.de":[686],"volksbank-lahr.de":[686],"volksbank-niederrhein.de":[686],"volksbank-pirna.de":[686],"volksbank-riesa.de":[686],"volksbank-rietberg.de":[686],"volksbank-rottweil.de":[686],"volksbank-schlangen.de":[686],"volksbank-vor-ort.de":[686],"volksbank-weschnitztal.de":[686],"vr-bank-muenchen-land.de":[686],"vr-bank-muldental.de":[686],"vr-dm.de":[686],"vr-ff.de":[686],"vr-lif-ebn.de":[686],"vr-meissen.de":[686],"vr-ofrm.de":[686],"vr-teilhaberbank.de":[686],"vr-vp.de":[686],"vrb-niederschlesien.de":[686],"vrbprignitz.de":[686],"vrsta.de":[686],"winterbacher-bank.de":[686],"sparda-bank-hamburg.de":[686],"dkm.de":[686],"psd-west.de":[686],"infisical.com":[687],"codewars.com":[688],"formazionepro.it":[689],"akt.no":[690],"centralepneus.be":[692],"daekleader.dk":[692],"liderpnevmatik.si":[692],"neumaticoslider.es":[692],"reifenleader.at":[692],"riepulideris.lv":[692],"itavisen.no":[693,694],"frandroid.com":[695],"learner.mycreds.ca":[696],"nemzetisport.hu":[697],"godare.se":[698],"arena.ai":[699],"ladbible.com":[700],"tlc.com":[701],"cmp.travelbook.de":[702],"kuulolaiteparistokauppa.fi":[703],"automicgold.com":[704],"marks.hn":[705],"mercenaryenrollment.com":[706],"tchadcarriere.com":[706,707],"deportealdia.live":[706],"funivie.org":[706],"starsunfolded.com":[706,744],"kooora4lives.net":[706],"fabioambrosi.it":[706],"fv2freegifts.org":[706],"jeyran.net":[706],"untitle.org":[706],"arenavalceana.ro":[706,739],"zgbk.com":[706,782,783],"clk.sh":[706,735],"shrinkearn.com":[706,735],"legionprogramas.org":[706,732],"download.ipeenk.com":[706],"musicindustryhowto.com":[706,708,826],"crunchyscan.fr":[706],"stream.bunkr.is":[706],"newsme.gr":[706,708,730],"ontools.net":[706],"whoisnovel.com":[706],"digitalsynopsis.com":[707,711],"ponselharian.com":[707,711,713],"kapitalis.com":[709,722],"anime-drama.jp":[709,722],"jbjbgame.com":[709,722],"globaldefensecorp.com":[709,722],"coffeeapps.ir":[709,722],"rukim.id":[709,722],"primicia.com.ve":[709,722],"postcourier.com.pg":[709,711,722,726,824,874],"hayatbilgileri.com":[709,722],"placementstore.com":[709,722],"newspao.gr":[709,722],"hiraethtranslation.com":[709,722],"plural.jor.br":[709,722],"viewsofgreece.gr":[709,722],"csiplearninghub.com":[709,722],"medeberiya.site":[709,722,756],"generationamiga.com":[710,728],"karyawanesia.com":[711],"pngitem.com":[711],"badzjeszczelepszy.pl":[712,713,819],"farm-ro.desigusxpro.com":[714],"droidtekno.com":[715,716],"businessemailetiquette.com":[715,716],"naaree.com":[715,769,848,856],"onna.kr":[716,727,728,732],"articlesmania.me":[717,718],"img999.com":[718],"matzoo.pl":[718,724],"liveonsat.com":[718],"pcpobierz.pl":[718],"animeunity.it":[718],"edurev.in":[719,727,751],"maxstream.video":[720,721,746],"boonlessbestselling244.com":[721,725],"guidon40hyporadius9.com":[721,725],"20demidistance9elongations.com":[721,725],"matriculant401merited.com":[721,725],"telyn610zoanthropy.com":[721,725],"leakedzone.com":[721,881,882],"dubznetwork.com":[723,748],"clubulbebelusilor.ro":[724],"hibiki-radio.jp":[724],"ipphone-warehouse.com":[724,765,766,767],"tvtun.com":[724],"n1mwq.org":[724,788],"kapiert.de":[724],"d000d.com":[724,749],"artesacro.org":[724,735],"wzamrani.com":[724],"wirtualnyspac3r.pl":[724],"uslsoftware.com":[724],"read.amazon.com":[724],"postype.com":[724,873],"lofter.com":[724],"janvissersweer.nl":[726],"mediafax.ro":[727],"deepl.com":[727],"pendulumedu.com":[727],"transinfo.pl":[727],"chowhound.com":[727],"moneydigest.com":[727],"baixedetudo.net.br":[728,729],"classnotes.org.in":[728],"jobsbotswana.info":[728,809],"onlinecoursebay.com":[731],"thewpclub.net":[731],"skandynawiainfo.pl":[731],"foodviva.com":[733],"techtrickseo.com":[734,744],"musixmatch.com":[736],"myflixerz.to":[737],"nekopoi.web.id":[738,834],"pornhd8k.net":[740],"streamservicehd.click":[741],"mhwg.org":[742],"altranotizia.it":[743],"randomstory.org":[744],"frameboxxindore.com":[745],"fucktube4k.com":[747],"veblr.com":[750],"themeslide.com":[752],"jpost.com":[753],"wallpaperaccess.com":[755],"encurtandourl.com":[757],"stifler.ro":[758],"txori.com":[759],"kukaj.io":[760],"asumanaksoy.com":[761],"t.17track.net":[762],"dlions.pro":[762],"vid-guard.com":[763,764],"hianimez.to":[768],"nordkorea-info.de":[769,851],"ncrtsolutions.in":[770],"curseforge.com":[771],"ngelmat.net":[772],"indahonline.com":[773],"nihongoaz.com":[774],"bintvs.fun":[775,776,777],"cine.to":[778],"webnoveltranslations.com":[779],"prpm.dbp.gov.my":[781],"camere-live.ro":[784],"one.oregon.gov":[785,786],"cdntvmedia.com":[787],"rapp.su":[787],"rutele.top":[787],"tv11.ruvideo.site":[787],"morencius.com":[787],"audinifer.com":[787],"sportsnet.ca":[789],"xclient.info":[790],"impots.gouv.fr":[791],"9xbuddy.com":[792],"granfondo-cycling.com":[794],"roleplayer.me":[795],"duneawakening.th.gl":[796,797],"paxdei.th.gl":[796,797],"starresonance.th.gl":[796,797],"temperatur.nu":[798],"jelonka.com":[799,800],"personality-database.com":[801],"u.gg":[801],"adevarul.ro":[802],"city-data.com":[802],"tvtropes.org":[803],"centrumher.eu":[805],"bronze-bravery.com":[806],"short-story.net":[806],"sbenny.com":[806],"heypoorplayer.com":[807],"linuxslaves.com":[808],"cagesideseats.com":[810],"palemoon.org":[811],"mexiconewsdaily.com":[812],"twinkietown.com":[813],"zulily.com":[814],"lookmovie.ag":[815],"anisearch.com":[816],"liverpool.no":[818],"xxxonlinegames.com":[818],"androidweblog.com":[820],"casertace.net":[821],"civildigital.com":[821],"cronista.com":[822],"yaledailynews.com":[823],"minecraftforge.net":[827],"venea.net":[828],"kurosave.com":[829],"citpekalongan.com":[830],"itvn.pl":[831],"tvn24bis.pl":[831],"quotev.com":[832,833],"klsescreener.com":[835,901,902],"cleanthinking.de":[836],"milfzr.com":[837],"runmods.com":[838],"thegatewaypundit.com":[839],"jeu2048.fr":[840],"diffchecker.com":[841],"money-sense.club":[842],"railf.jp":[844],"rdsong.com":[845],"lyricstranslate.com":[846],"trakteer.id":[847],"progameguides.com":[849],"kitguru.net":[850],"novelism.jp":[852],"streaminglearningcenter.com":[853],"pixnet.net":[854],"lethalpanda.com":[857],"gardenia.net":[858,859,860,861],"criticalthinking.org":[862],"investorvillage.com":[863],"geeksforgeeks.org":[864,865,866],"nosdevoirs.fr":[867],"valid.x86.fr":[868],"gakki.me":[869],"protopage.com":[870],"battlecreekenquirer.com":[871],"bucyrustelegraphforum.com":[871],"courierpostonline.com":[871],"daily-times.com":[871],"dailyamerican.com":[871],"dailyworld.com":[871],"fdlreporter.com":[871],"gadsdentimes.com":[871],"houmatoday.com":[871],"hutchnews.com":[871],"ithacajournal.com":[871],"kinston.com":[871],"kitsapsun.com":[871],"lenconnect.com":[871],"marionstar.com":[871],"marshfieldnewsherald.com":[871],"news-leader.com":[871],"newsherald.com":[871],"recordonline.com":[871],"stevenspointjournal.com":[871],"thecalifornian.com":[871],"thedailyjournal.com":[871],"thedailyreporter.com":[871],"thehawkeye.com":[871],"theintell.com":[871],"thetowntalk.com":[871],"times-gazette.com":[871],"craftpip.github.io":[872],"freefilesync.org":[875],"joysound.com":[876,877,878,879],"onlinestringtools.com":[880],"onlinetexttools.com":[880],"onlinetools.com":[880],"scitechdaily.com":[883],"mcloud.to":[884],"comikey.com":[885],"xfce-look.org":[886,887],"thejakartapost.com":[888,889],"fullxh.com":[890],"megaxh.com":[890],"xhofficial.com":[890],"brokensilenze.net":[891,892],"makeuseof.com":[893,894],"movieweb.com":[893,894],"alfred.camera":[895,896],"digminecraft.com":[897],"afterclass.io":[898],"notificationsounds.com":[899],"puzzle-thermometers.com":[900],"puzzle-slant.com":[900],"puzzle-star-battle.com":[900],"puzzle-killer-sudoku.com":[900],"puzzle-nurikabe.com":[900],"remixsearch.es":[903],"cyberalert.gr":[904],"cyberdom.blog":[905],"francis-bacon.com":[906],"lemon8-app.com":[907],"cowcotland.com":[908],"torontosom.ca":[909],"bitchute.com":[910,911,912],"toweroffantasy.info":[914],"fic.fan":[915],"hetek.hu":[916],"traffihunter.hu":[917],"mail.yahoo.com":[918],"cyclingweekly.com":[919],"gamesradar.com":[919],"kiplinger.com":[919],"moneyweek.com":[919],"womanandhome.com":[919],"aeropress.com":[920]},"not":{}});
