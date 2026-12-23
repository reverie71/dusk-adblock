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
})({"fixes":[["cookie","CookieConsent","{stamp:%27BvqlZ34xqOpzSOaxY1VgwOy5CZ1lfC4Xs2JNiDqz9M4rNuyyAY56Jg==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1%2Cutc:1697932000537}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27fbbiPQWa8SRQm47Ge8hRVOAPAgw2jXlG8o/+hp1euVVi1qtFQj1O3w==%27%2Cnecessary:true%2Cpreferences:true%2Cstatistics:true%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:4}","1year"],["cookie","swapcard-cookie-consent","%7B%22accepted%22%3Afalse%7D"],["local","acceptConsent","{\"acceptAnalysis\":false,\"acceptMarketing\":false,\"showCookie\":1}"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["cookie","gsbbanner","closed"],["cookie","consent","%7B%22functional%22%3A%7B%22consent%22%3Atrue%7D%2C%22analytical%22%3A%7B%22consent%22%3Afalse%7D%2C%22personalization%22%3A%7B%22consent%22%3Afalse%7D%2C%22geolocation%22%3A%7B%22consent%22%3Afalse%7D%2C%22ads%22%3A%7B%22consent%22%3Afalse%7D%7D"],["cookie","server_consent","%7B%22functional%22%3A%7B%22consent%22%3Atrue%7D%2C%22analytical%22%3A%7B%22consent%22%3Afalse%7D%2C%22personalization%22%3A%7B%22consent%22%3Afalse%7D%2C%22geolocation%22%3A%7B%22consent%22%3Afalse%7D%2C%22ads%22%3A%7B%22consent%22%3Afalse%7D%7D"],["cookie","server_addtl_consent","1~"],["cookie","USE_COOKIE_CONSENT_STATE","{%22necessary%22:true}"],["local","sddan:cmp","{\"tc\":\"CQdF08AQdF08ABcAKCENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA\",\"lp\":$now$}"],["cookie","euconsent-v2","CQdF08AQdF08ABcAKBENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA"],["click",[".qc-cmp2-banner-buttons > button[mode=\"secondary\"]"]],["click",["button#reject-all-btn"],"","1000"],["cookie","TVPtcs22","CQDpp0AQDpp0AFfADAENBCFgAAAAAAAAAB5YAAAUvAJMNCogDLIkJCDQMIIEAKgrCAigQAAAAkDRAQAmDAp2BgEusJEAIAUAAwQAgABRkACAAASABCIAIACgQAAQCBQABgAQDAQAMDAAGACwEAgABAdAhTAggUCwASMyIhTAhCASCAlsqEEgCBBXCEIs8CCAREwUAAAJABWAAICwWBxJICViQQJcQbQAAEACAQQAVCKTswBBAGbLUXiybRlaQFo-YLntMAwAAAAA.YAAAAAAABYAAAAAA"],["cookie","TVPtcs22ver","66","",""],["click",["button.denyAll"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","userConsent","%7B%22marketing%22%3Afalse%2C%22version%22%3A%225%22%7D","","","domain","xing.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","cookieOptions","{\"analitics\":false,\"marketing\":false}"],["cookieAndReload","cookieVer","1","",""],["cookie","cookieconsent_status","accept_selected"],["cookie","cookieconsent_preferences_disabled","functionality,analytics,marketing"],["cookie","cookie_level","%7B%22necessary%22%3A%221%22%2C%22performance%22%3A%220%22%2C%22remarketing%22%3A%220%22%7D"],["cookie","cookie_optin","accepted","",""],["cookie","eduskunta_cookie_consent","cookie-consent_rejected","5259487"],["local","Cookies","{\"googleAnalytics\":false,\"facebookPixel\":false,\"tikTokPixel\":false,\"googleConversionTag\":false}"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.jp"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["cookie","website_cookies_bar","{\"required\": true, \"optional\": false}","1year"],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["cookie","cookie-consent","{\"categories\":[\"analytics\"],\"level\":[\"analytics\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false,\"consent_date\":\"$currentISODate$\",\"consent_uuid\":\"738928d9-c950-46d2-a732-700c986cf81a\",\"last_consent_update\":\"$currentISODate$\"}","1year"],["cookie","cookiebar","CookieDisallowed"],["local","gtmCookieAccept","{\"value\":true}"],["local","gtmCookieAdvertisingAccept","{\"value\":false}"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","cookies_config","deny","",""],["click",["#didomi-notice-disagree-button"]],["click",[".b-cookie button[data-cookie-reject]"],"","500"],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["click",["div[aria-labelledby=\"modal-title-cookieDisclaimerModal\"] button[class*=\"SecondaryButton\"]"]],["cookie","cookie-preferences","eyJ2ZXJzaW9uIjoiMjAyNTA1MDciLCJmdW5jdGlvbmFsIjp7ImNhIjp0cnVlfSwiYW5hbHl0aWNhbCI6eyJhdyI6ZmFsc2UsImNlIjpmYWxzZSwiZGQiOmZhbHNlLCJnYSI6ZmFsc2UsIm9wIjpmYWxzZSwidHAiOmZhbHNlfSwibWFya2V0aW5nIjp7ImZiIjpmYWxzZSwiZ21wIjpmYWxzZSwiaW4iOmZhbHNlLCJqcyI6ZmFsc2UsImtrIjpmYWxzZSwibGkiOmZhbHNlLCJtYSI6ZmFsc2UsInJkIjpmYWxzZSwic2MiOmZhbHNlLCJzdCI6ZmFsc2UsInR0IjpmYWxzZX19","","","reload","1"],["click",["#onetrust-consent-sdk button.ot-pc-refuse-all-handler"]],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["cookie","copol_www_thomas-krenn_com_optin_categories","%5B%22essential%22%5D","","","domain",".www.thomas-krenn.com"],["local","DM_prefs","{\"cookie_hint\":true,\"accept_cookies\":false,\"_childs\":[],\"_type\":1}"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["button[id=\"rejectAll\"]"],"","1000"],["cookie","cookiefirst-consent","%7B%22cookiefirst%22%3Atrue%2C%22google_analytics%22%3Atrue%2C%22google_tag_manager%22%3Atrue%2C%22linkedin_ads%22%3Afalse%2C%22hubspot%22%3Atrue%2C%22twitter%22%3Afalse%2C%22active-campaign%22%3Atrue%2C%22email-marketing%22%3Atrue%2C%22bing_ads%22%3Afalse%2C%22type%22%3A%22granular%22%7D"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonAccept"]],["cookie","cookieconsent_dismissed","1%7C%7C1%7C%7Crt2d2f69if8tq2hiq7dmjejrd2","1year","","reload","1"],["cookie","cookie-preferences","{\"performance\":false,\"marketing\":false,\"functionality\":true,\"social\":true,\"essential\":true}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["button.minimal"],"","1000"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","cookies_accept","local,third"],["cookie","nero_consents","%7B%22analytics%22%3Afalse%2C%22targeting%22%3Afalse%7D"],["cookie","dsm-cookie-preferences","{%221%22:true%2C%222%22:true}"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["cookie","CookieConsentLevel","functional_analytics"],["cookieAndReload","CookieNotificationSeen","1","",""],["cookie","CookieChoicesApr2021","%7B%22functionality%22%3Afalse%2C%22anonymousMeasurement%22%3Afalse%2C%22performance%22%3Afalse%2C%22advertising%22%3Afalse%7D"],["local","COOKIE_CONSENT","\"TECHNICAL_SELECTED\""],["cookie","aok_cookie_settings","{\"functional\":{\"key\":\"functional\",\"name\":\"Funktionale Cookies\",\"required\":true,\"approved\":true},\"comfort\":{\"key\":\"comfort\",\"name\":\"Komfort-Cookies\",\"required\":false,\"approved\":false},\"tracking\":{\"key\":\"tracking\",\"name\":\"Marketing-Cookies\",\"required\":false,\"approved\":false}}"],["cookie","user_cookie_settings","WyJwcC1mdW5jdGlvbmFsIl0=","","","reload","1"],["cookie","BCP","AD=0&AL=0&SM=0","1year"],["local","CookiesConsent","{\"necessary\":true,\"functional\":true}"],["cookie","cookie-consent-settings","{\"necessary\":true,\"statistics\":false,\"marketing\":false,\"personalization\":true}"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","consentPreferences","{\"timestamp\":\"1\",\"version\":1,\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","TC_PRIVACY","1%40032%7C1%7C4525%40%402%401713310882911%2C1713310882911%2C1747006882911%40"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-accept-all-button\"]"],"","1000"],["click",[".as-oil__close-banner"],"","1000"],["cookie","consentUUID","61ee8c80-7b19-45aa-a06d-7288610e46ed_34_38"],["cookie","consentUUID","c6ff7694-6696-4ff0-8b31-313cfe867877_34_38"],["cookie","consentUUID","b35fa5cf-67b5-4b59-a089-5e34f820f649_34"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["cookie","__Secure-HO_Cookie_Consent_Declined","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1","","","domain","www.redbullracing.com"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","www.redbullracing.com"],["click",["#didomi-notice-agree-button"],"","1000"],["cookie","cookie_consent_202401","{\"sentry\":false,\"braze\":false,\"userpilot\":false,\"googleAnalytics\":false,\"amplitude\":false,\"hotjar\":false,\"facebookPixel\":false,\"googleAds\":false,\"kwanko\":false}"],["click",["button[data-testid=\"granular-banner-button-decline-all\"]"],"","1000"],["cookie","consentData","sn"],["cookie","acceptanceData","{\"defined\":true,\"required\":true,\"statistics\":false,\"marketing\":false,\"partners\":false}"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","GDPR_CONSENT","ACCEPT_NECESSARY"],["click",["button.deny-btn"],"","1000"],["local","cookieConsent","denied"],["click",["button#consent_wall_optin"]],["cookie","CONSENTMGR","c1:0%7Cc10:0%7Cc11:0%7Cc12:0%7Cc13:0%7Cc14:0%7Cc15:0%7Cc2:0%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:0%7Cc7:0%7Cc8:1%7Cc9:0%7Cconsent:true%7Cts:$now$","","","domain","1und1.de"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["button.fc-primary-button"],"","1000"],["click",["a.cmptxt_btn_no"],"","1000"],["cookie","cookieConsent","%5B%7B%22name%22%3A%22essenziell%22%2C%22value%22%3A%22on%22%7D%2C%7B%22name%22%3A%22komfort%22%2C%22value%22%3A%22on%22%7D%2C%7B%22name%22%3A%22statistik%22%2C%22value%22%3A%22off%22%7D%2C%7B%22name%22%3A%22speichern%22%2C%22value%22%3A%22on%22%7D%5D"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","accept","20240307"],["cookie","preference","\"necessary,preferences\""],["click",["#notice button[title^=\"ACCEPT\"i]"],"","1000"],["click",["#notice button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","gdpr-consent","eyJnZHByQ29uc2VudCI6dHJ1ZSwiYWNjZXB0QW5hbHl0aWNzIjpmYWxzZX0%3D.2E%2Fad7KO%2BBCTIdGO5NrEBzs4AewsGSs%2BOSs7w88rg7o","","","reload","1"],["click",["button[title=\"Agree\"]"],"","1500"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","BRENGER_CM","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\"}"],["cookie","CookieConsent","{\"necessary\":1,\"statistics\":0,\"marketing\":0}","","","reload","1"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["local","cookieConsent","{\"optional\":[{\"id\":\"google\",\"accepted\":false}]}"],["click",["button[data-cookiefirst-action=\"accept\"]"],"","1000"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button#ensRejectAll"],"","1500"],["click",["button.btn.customize"],"","800"],["click",["button.confirm-button"],"","1200"],["click",["button.reject-btn"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","cookie_accepted","{\"security\":true}"],["cookie","consent_functional","DENY","",""],["cookie","consent_marketing","DENY","",""],["cookie","consent_technical","ALLOW","",""],["cookie","consent_version","2.8"],["click",["button[data-type=\"nothing\"]"],"","1000"],["cookie","OESP_LGPD_ACEITE","VERDADEIRO"],["cookie","cookie-agreed","2","",""],["cookie","cookie-agreed-version","1.0.0"],["cookie","consent","%7B%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%2C%22functional%22%3Atrue%7D"],["click",["button#button-accept-necessary"],"","1500"],["click",["button[onclick=\"SelectNone()\"]"],"","1000"],["click",["button[onclick=\"confirmAll('theme-showcase')\"]"],"","1000"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button[data-analytics-cms-event-name=\"cookies.button.alleen-noodzakelijk\"]"],"","2600"],["click",["a[data-form=\".eprivacy_optin_decline\"]"],"","1000"],["cookie","cookie_consent","{\"marketing\":false,\"functional\":true,\"statistical\":false}"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","fd_m_c_c_a_t","%22accept_only_necessary%22"],["click",[".cookie-text > .large-btn"],"","1000"],["click",[".l-cookies-notice .btn-wrapper button[data-name=\"accept-all-cookies\"]"],"","1000"],["cookie","polityka-prywatnosci-b4utxgfk","on_init","","","reload","1"],["cookie","privacy_settings","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\"}"],["cookie","cmplz_rt_banner-status","dismissed","",""],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["button[onclick=\"wsSetAcceptedCookies(this);\"]"],"","1000"],["click",["button[title=\"Concordar\"]"],"","1000"],["click",["div#consent_prompt_decline_submit"],"","1000"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["click",["button.env-button--primary"],"","1000"],["click",["button#js-ssmp-clrButtonLabel"],"","1000"],["click",[".modal.in .modal-dialog .modal-content .modal-footer button#saveGDPR"],"","2000"],["cookie","consent","false"],["cookie","cookieprefs","{\"func\":false,\"perf\":false,\"trgt\":false,\"thrd\":false}"],["click",["button[aria-label=\"Continuer sans accepter\"]"],"","1000"],["cookie","cookieyes-consent","consentid:1,consent:no,action:yes,necessary:yes,functional:no,analytics:no,performance:no,advertisement:no,other:no"],["cookie","gdprconsent","{basic:true,useful:false,analytics:false,marketing:false}"],["cookie","cookiesConsent","{\"marketing\":false,\"analytic\":false,\"preferences\":false}","","","reload","1"],["cookie","cookiesjsr","{\"functional\":true,\"recaptcha\":true,\"video\":true}"],["click",["button#c-s-bn"],"","1000"],["click",["button.cc-btn.save"],"","1000"],["click",["button[aria-label=\"Accept all\"]"],"","1000"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","allowedCookies","technical"],["cookie","cookie_consent_consent","gived"],["cookie","melindres_options","{\"required\":true,\"analytics\":false,\"advertising\":false}"],["click",["a.cc-deny"],"","1000"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a[data-tst=\"reject-additional\"]"],"","1000"],["click",["a[data-button-action=\"essential\"]"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","CookieChoicesApr2021","{\"functionality\":false,\"anonymousMeasurement\":false,\"performance\":false,\"advertising\":false}"],["click",["button.cookiebanner__buttons__deny"],"","1000"],["cookie","cb-enabled","declined"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["local","collage_public/web/CookieSettings","{\"lastModified\":1,\"functional\":false,\"analytics\":false,\"targeting\":null}"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["cookieAndReload","iabbb_cookies_preferences_set","true","",""],["cookie","iabbb_cookies_policy","%7B%22necessary%22%3Atrue%2C%22functional%22%3Afalse%2C%22performance%22%3Afalse%2C%22marketing%22%3Afalse%7D","","","domain",".bbb.org"],["click",["button[data-component-name=\"reject\"]"],"","1000"],["click",["button.fides-reject-all-button"],"","1000"],["cookie","cookie-agreed-categories","[\"mandatory\"]"],["click",[".is-open .o-cookie__overlay .o-cookie__container .o-cookie__actions .is-space-between button[data-action=\"save\"]"],"","1000"],["cookie","gdpr2","base"],["cookie","cookieControl","true","",""],["local","consentMode","{\"functionality_storage\":\"denied\",\"security_storage\":\"denied\",\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"preferences_storage\":\"denied\"}"],["cookie","cookieConsent","{\"preferences\":false,\"analytics\":false,\"marketing\":false}"],["local","cookieMonster","war schon da"],["click",["button.p-button.p-privacy-settings__accept-selected-button"],"","2500"],["click",["button.cn-decline"],"","1000"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",["button.accept-all"]],["cookie","cookieControlPrefs","[\"maps\"]"],["click",["div.tvp-covl__ab"],"","1000"],["click",["span.decline"],"","1500"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["click",["a.cookie-essentials"],"","1800"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["cookie","configuracion_cookies","true|false"],["click",["button#declineButton"],"","1000"],["click",["a.fs-cc-banner_button-2"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["click",["button#consent_wall_optout"],"","1000"],["cookie","ols_cookieconsent","disagree"],["cookie","cookie-agreed-categories","[\"technical_cookies\"]"],["cookie","COOKIE_PREF","ANL_0|PSN_0|PRTN_0"],["cookie","accepted_optional_cookies","statistics:0|marketing:0","","","reload","1"],["click",["a[aria-label=\"deny cookies\"]"],"","1000"],["cookie","tmp_eu_cookie_consent","{\"strictly_cookie\":\"1\"}","","","reload","1"],["click",["itau-cookie-consent-banner >>> button#itau-cookie-consent-banner-reject-cookies-btn"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["button.consent_agree_essential"],"","1000"],["click",["button.tarteaucitronDeny"],"","1800"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["cookie","neoCookieConsent","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","popup-cookie-alertca","viewed"],["click",["button#gdpr_consent_accept_essential_btn"],"","1000"],["cookie","cookie-consent","{\"functional\":true,\"analytics\":false,\"marketing\":false}","","","reload","1"],["click",["button#denyallcookie-btn"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["cookie","RBXcb","RBXViralAcquisition=false&RBXSource=false&GoogleAnalytics=false"],["local","cookieConsent","{\"preferences\":{\"technical\":true},\"timestamp\":1}"],["click",["button[onclick*=\"setTimeout(Didomi.setUserAgreeToAll"],"0);\"]","","1800"],["click",["button#axeptio_btn_dismiss"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["click",["a.aanvaarden.green.active"],"","1000"],["cookie","mycookies_v2","{\"statistik\":false}"],["local","ntd_storage_prefer","ntd-gdpr-basic"],["click",["span.cookie-overlay__modal__footer__decline"],"","1000"],["click",["button[onclick=\"setCOOKIENOTIFYOK()\"]"],"","1000"],["click",["button#privacy_pref_optout"],"","1000"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["button#cookie-banner-agree-all"],"","1000"],["click",["#redesignCmpWrapper > div > div > a[href^=\"https://cadenaser.com/\"]"]],["click",["a.gdpr-cookie-notice-nav-item-decline"],"","1000"],["cookie","cookie-consent-settings","{\"tracking\":false,\"marketing\":false}"],["click",[".show .modal-dialog .modal-content .modal-footer .s-cookie-transparency__btn-accept-all-and-close"],"","1000"],["click",["a[data-gtm-action=\"accept-all\"]"],"","1000"],["cookie","crgpd","UUID=1;CUSTOM_USER_ID=;USER_HAS_MADE_CHOICE=true;ANALYTICS_COOKIES=false;FUNCTIONAL_COOKIES=false;ADVERTISING_COOKIES=false"],["cookie","eupubconsent-v2","CQQt_NAQQt_NAAcABBENBnFgAAAAAAAAABpYJQMB3CJ8BSFDYSZ1IIskaIUXwRABxkQhAgLBAwABiBKAOIQAkCAgAABANCACAAIAMHBAAAFADIAAAAAAIAgAIAAMIAAQAABIIABAAAAAAAAQCAgAAABAAQAQgmAEAAcAgAAlgAIoAFAAAABCAACBAAAAEAAFAAEAAAAAAAAAAAAIICwABQAAjAAAAAAAABgQAAAAAAAEAAABoQAIAA4ATgD9wIVhIEQACwAKgAcAA8ACAAGQANAAeABMACkAFUAN4AegA_ACEAEcAJoAYYAygBzgDuAH6AP8AkoBfQEiAJ2AUOAtgBeYDLgGxgQYAheKgBABMAEcMgBABMAEcOADQAOAA8ANAAjgCEAP3AhWOgSAALAAqABwAEAAMgAaAA8ACYAFIAKoAYgA3gB6AD8AJoATgAwwBlADRAHOAO4AfoA_wCLAEdAJKAiwBF4CRAE7AKHAWwAvMBlgDLgIMEAAYADwA0AQrIQDgAFgBMACqAGIAN4AegBHADnAHcAP8AvoCFgEWAQYJAAwB3AMsAfuSgHgALAA4ADwAJgAUgAqgBiAEcAhYBFgCLwEiALYAXmBBgoAJAEcAJwAdwB_wFSAKyAfuBCsCF5SA-AAsACoAHAAQAAyABoADwAJgAUgAqgBiAD8AMoAaIA5wB-gEWAI6ASUAuoB7QELAIvASIAnYBQ4C2AF5gMsAZcBBgsAYAAeABkAFQAQgAkABsAEcAKQAdwBRQCmgF2AMIAZwA04B1QD2gIFAQsAtgBj4DYwICgQwA.YAAAAAAAAAAA","","","domain",".max.com","reload","1"],["cookie","bt_privacy_consent","Agreed_Necessary"],["local","consent_preferences","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["local","cookieConsents","{\"required\":true,\"linkedin\":true,\"googleAnalytics\":false,\"googleAdsense\":false,\"facebook\":false,\"comfort\":false,\"personalization\":false}"],["cookie","Oru-accept-cookies","oru-denied","","","reload","1"],["local","hasConsented","{\"hasConsented\":true,\"timestamp\":1}"],["cookieAndReload","cookieconsent_status","allow","",""],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["pie-cookie-banner >>> [data-test-id=\"actions-manage-prefs\"]","pie-cookie-banner >>> #functional >>> .c-switch-input","pie-cookie-banner >>> pie-modal >>> pie-button >>> button[type=\"submit\"]"],"","1000"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookieAndReload","dummy","1","",""],["cookie","fs-cc","%257B%2522id%2522%253A%2522WsCwWq4mY23eR7nPDUKlP%2522%252C%2522consents%2522%253A%257B%2522analytics%2522%253Afalse%252C%2522essential%2522%253Atrue%252C%2522marketing%2522%253Afalse%252C%2522personalization%2522%253Atrue%252C%2522uncategorized%2522%253Afalse%257D%257D","1year"],["cookie","cookieConsent","{\"session\":false,\"persistent\":false,\"preference\":false}"],["local","consentStateKey1","{\"necessary\":true,\"analytics\":false,\"preferences\":false,\"marketing\":false}"],["cookie","saved_cmp_consent_v1","1801278498090","","","domain",".transfernow.net"],["cookie","saved_cmp_vendors_v1","{%22paramAnalytics%22:false%2C%22paramCrisp%22:false%2C%22paramHotjar%22:false%2C%22paramAds%22:false%2C%22paramAdv%22:false}","","","domain",".transfernow.net"],["cookie","consentMode","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\"}"],["cookie","daad_cookie_consent","{\"availableCookies\":[\"google-analytics\",\"daad-chatbot\",\"sticky-alert\",\"third-party\",\"session\",\"daad-cookie-consent\"],\"acceptedCookies\":[\"daad-chatbot\",\"sticky-alert\",\"third-party\",\"session\",\"daad-cookie-consent\"],\"lastUpdated\":1}","","","reload","1"],["click",["button[data-hook=\"consent-banner-decline-all-button\""]],["cookie","consentMode","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"security_storage\":\"granted\"}"],["cookie","cookie_consent","%7B%22functionality_storage%22%3Atrue%2C%22statistics_storage%22%3Afalse%2C%22ad_storage%22%3Afalse%7D","1year","","reload","1"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["local","state/privacy/familyModeCookieConsentShown","{\"time\":$now$,\"value\":\"true\"}"],["local","state/privacy/pokiAnalytics","{\"time\":$now$,\"value\":\"false\"}"],["cookie","starter-cookie-data","hasAckowledged"],["cookie","validCookies","general"],["local","cookieConsent_1004","{\"essential\":true,\"analytics\":false,\"timestamp\":\"$currentISODate$\"}"],["local","cookie_consent","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","beforepaste"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","/keydown|keyup/","keyCode"],["stopListener","keydown","disabledEvent"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","/^(?:copy|paste)$/","undefined"],["stopScript","document.onselectstart"],["stopListener","","mdp"],["stopOnWrite","document.onselectstart"],["stopListener","/contextmenu|selectstart|copy|dragstart/"],["stopOnRead","cpp_loc"],["stopOnWrite","disable_hot_keys"],["stopOnWrite","disable_copy"],["stopListener","/contextmenu|select|copy/"],["stopInterval","_0x"],["stopOnRead","alert"],["removeAttribute","oncontextmenu|onselectstart","body"],["stopScript","jQuery","contextmenu"],["stopOnRead","document.onkeypress"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|onmousedown","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["set","console.clear","undefined"],["stopScript","runPageBugger"],["stopScript","document.onkeypress"],["set","document.onkeydown","trueFunc"],["set","document.oncontextmenu","trueFunc"],["stopListener","/contextmenu|keydown/"],["stopScript","check","debugger"],["stopTimeout","debugger"],["stopListener","/contextmenu|copy/"],["set","console.clear","noopFunc"],["stopInterval","debug"],["stopOnRead","devtoolsDetector"],["cookie","intro_popup_last_hidden_at","$currentDate$"],["removeText","script","debugger"],["stopListener","/contextmenu|keydown/","preventDefault"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeAttribute","oncontextmenu","[oncontextmenu=\"return false;\"]"],["stopListener","mouseleave"],["stopOnWrite","document.onkeydown"],["removeText","script","/contextmenu|devtool/"],["removeText","script","devtoolsDetector"],["set","document.onselectstart","trueFunc"],["set","document.onkeypress","trueFunc"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["stopInterval","devtool"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["removeAttribute","oncontextmenu|ondragstart","","complete"],["stopListener","/select|copy|contextmenu/"],["stopScript","addEventListener","ays_tooltip"],["removeText","style","::selection"],["stopOnRead","getSelection"],["stopOnWrite","clickIE4"],["set","devtoolsDetector","{}"],["removeText","style","-ms-user-select: none"],["removeText","script","ctrlKey"],["stopListener","mousedown","","elements",".trackContainer"],["replaceArgument","String.prototype.includes","0","","condition","preview-cms"],["removeText","script","'contextmenu'"],["stopListener","/^(?:pointerdown|mousedown)$/","","elements",".js-pachete-online-internet2"],["set","document.onselectstart","null"],["set","ads_enabled","true"],["stopTimeout","AdBlocker"],["local","adBlockerAlert_lastShown","$now$"],["set","detectAdBlock","noopFunc"],["removeText","script","reviveScroll","excludes","self.__next"],["stopOnWrite","addLink"],["stopOnRead","addLink"],["stopOnRead","abde"],["stopListener","/^(?:contextmenu|copy)$/","preventDefault"],["removeAttribute","oncopy"],["stopScript","jQuery","AdBlock"],["stopOnRead","_sp_._networkListenerData"],["stopOnWrite","$adframe"],["set","samDetected","true"],["stopScript","jQuery","ads"],["set","adsAreShown","true"],["stopTimeout","innerHTML"],["stopScript","message","clickIE"],["stopScript","preventSelection"],["stopListener","mouseout","pop"],["stopTimeout","adsBlocked"],["set","webkitRequestFileSystem","undefined"],["stopTimeout","showOverlay"],["stopOnRead","document.documentElement.oncopy"],["stopListener","keydown","disable_in_input"],["stopOnRead","_sp_.mms.startMsg"],["stopInterval","height"],["stopOnRead","RL.licenseman.init"],["stopTimeout","offsetHeight"],["stopScript","jQuery","ai_adb"],["stopTimeout","adblock"],["stopOnWrite","ABD"],["removeAttribute","oncontextmenu|onmousedown|onselectstart"],["removeAttribute","oncontextmenu|onkeydown"],["removeAttribute","ondragstart|onselectstart"],["stopListener","/^(contextmenu|keydown)$/"],["stopListener","contextmenu","a"],["stopTimeout","exit_popup","10000"],["set","adsEnabled","true"],["stopScript","onload"],["stopScript","$","offsetHeight"],["stopTimeout","noscroll","3000"],["removeAttribute","onmousemove|ondragstart|onselectstart|oncontextmenu","body"],["stopListener","/contextmenu|selectstart/"],["stopTimeout","google_jobrunner"],["stopScript","document.getElementById","adblock"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopInterval","visibility","1000"],["set","document.ondragstart","null"],["stopTimeout","adb"],["stopScript","setTimeout","newsletterPopup"],["stopTimeout","blocker"],["stopTimeout","SignUPPopup_load","5000"],["set","document.onkeydown","noopFunc"],["stopOnRead","_0xfff1"],["stopListener","/contextmenu|mousedown/"],["stopScript","soclInit"],["stopTimeout","Zord.analytics.registerBeforeLeaveEvent","3000"],["stopScript","document.addEventListener","preventDefault"],["set","document.onkeydown","null"],["stopListener","mouseout"],["stopScript","disable_copy"],["stopListener","/keyup|keydown/","wpcc"],["set","onload","null"],["stopListener","/contextmenu|cut|copy|keydown/"],["stopScript","String.prototype.charCodeAt","ai_"],["stopScript","addEventListener","keydown"],["stopInterval","clearInterval(loginReady)"],["stopOnWrite","document.body.oncopy"],["removeAttribute","oncontextmenu|ondragstart|onkeydown|onmousedown|onselectstart|style","body"],["set","document.oncopy","null"],["removeAttribute","oncontextmenu|ondragstart|onselect"],["local","simple-funnel-name","$remove$"],["stopScript","document.addEventListener","onkeydown"],["stopTimeout","gnt_mol_oy"],["stopScript","nocontext"],["stopOnStack","document.getElementById","nouplaod"],["removeAttribute","oncontextmenu","img[oncontextmenu=\"return false;\"]","stay"],["fastInterval","Clipboard","1000","0.001"],["stopTimeout","||null"],["stopOnStack","console.clear"],["set","DisDevTool","undefined"],["stopScript","document.createElement","admiral"],["stopScript","document.getElementsByTagName","admiral"],["set","admiral","noopFunc"],["stopListener","contextmenu","[native code]"],["removeText","script","e.preventDefault();"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["session","fs.adb.dis","1"],["removeText","script","disable_show_error"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopListener","rocket-DOMContentLoaded","bind(document)"],["set","ramp.addUnits","noopFunc"],["removeText","script","/ctrlKey|clickNS|disableselect/","quitAfter","2000"],["removeText","script","ab927c49cf1b"],["stopOnRead","nitroAds"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1000"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1100"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1200"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1300"],["fastTimeout","viewClickAttributeId"],["answerXhr","ads"],["set","__NEXT_DATA__.props.pageProps.adPlacements","undefined"],["stopListener","copy","clipboardData"],["removeText","script","/devtool|debugger/"],["set","confirm","noopFunc"],["removeAttribute","oncontextmenu|oncopy|oncut","[id^=\"chapter\"]","complete"],["stopListener","selectionchange",".html"],["stopCall","RegExp.prototype.test","\"contact@foxteller.com\"","abort"],["removeAttribute","oncontextmenu|oncopy|onselectstart","body","complete"],["fastInterval"],["stopTimeout","(!0)","8000"],["cookie","iAgree","1","",""],["stopListener","mousedown","function(t)"],["session","popupClosed","true"],["stopScript","document.createElement","setTimeout"],["cookie","FTR_Article_PageView","2","",""],["removeJson","data.page_content.slot_widgets"],["local","TUTORIAL_CLOSED_SNACKS_HOME","fechado"],["local","TUTORIAL_VIEWED_SNACKS_HOME","true"],["local","guest_user_banner_aon_closed","$now$"]],"sites":{"plaion.com":[0],"danbolig.dk":[1],"finanzmarktwelt.de":[1],"neue.at":[1],"toyota-forklifts.se":[1],"ekstrabladet.dk":[2],"informatech.com":[3],"spv.no":[4],"1001jogos.com.br":[5,61,62],"consent.gamingbible.com":[6,7],"consent.sportbible.com":[6,7],"verfassungsschutz.de":[8],"delfi.ee":[9,10,11],"programme.conventus.de":[12],"gizmodo.com":[13,14],"open.online":[15,16],"tvpworld.com":[17,18,213],"mediamarktsaturn.com":[19],"max.com":[20,265],"xing.com":[21],"obi.cz":[22],"gamearena.pl":[23,24],"bambaw.com":[25,26],"cosmotemessageplus.gr":[27,28],"riksdagen.fi":[29],"deltaforce.garena.com":[30],"filehippo.jp":[31],"politiken.dk":[32],"bockscornerbrewery.com":[33],"preisjaeger.at":[34],"alehinta.fi":[35],"mediani.fi":[36],"posthaus.com.br":[37,38],"autodeler.co.no":[39,40],"autopecasonline24.pt":[39,40],"cinemark.com.br":[41],"theweathernetwork.com":[42],"mediaguru.cz":[43],"smartphonehoesjes.nl":[44],"schroders.com":[45],"coolblue.de":[46],"rtlplay.be":[47],"natgeotv.com":[47],"h-f.at":[48],"thomas-krenn.com":[49],"penny-publish.blaetterkatalog.de":[50],"erfahreneladies.de":[51],"grosseladies.de":[51],"jungeladies.de":[51],"nymphomaneladies.de":[51],"justeat.it":[52,53,54],"pyszne.pl":[52,53,54,193],"telekom.com":[55],"hemmersbach.com":[56],"digisport.ro":[57],"mail.com":[57],"pricerunner.se":[57],"travelandleisure.com":[57],"wowbiz.ro":[57],"antena3.ro":[57],"roadtovr.com":[58],"sandberg.world":[59],"uswitch.com":[60],"babolat-tenis.pl":[63],"avstore.pl":[64],"meblewypoczynkowe.pl":[64],"supportart.pl":[64],"bauhaus.no":[65],"meraluna.de":[65],"protherm.sk":[65],"saunierduval.hu":[65],"saunierduval.ro":[65],"rd.nl":[66],"lanazione.it":[67],"raymond-weil.com":[68],"boursobank.com":[68],"lamontagne.fr":[68],"libramemoria.com":[68],"thetelegraph.com":[69],"24ur.com":[70],"greencaffenero.pl":[71],"getdigitalradio.com":[72],"developer.android.com":[73],"registry.google":[73],"praxis.nl":[74,75],"mishcon.com":[76,190],"terviseportaal.ee":[77],"www.aok.de":[78],"meine.aok.de":[79],"copilot.microsoft.com":[80],"hopetv.de":[81],"pieceauto-discount.com":[82],"sourcepoint.rtl.de":[83],"cmp.computerbild.de":[83],"cmp.petbook.de":[83],"kosik.cz":[84],"nottinghamworld.com":[85],"mytheresa.com":[86],"douglas.de":[87],"lactostop.de":[87],"postbank.de":[87],"morenutrition.de":[88],"raiplay.it":[89],"raiplaysound.it":[89],"computerbild.de":[90],"rtl.de":[91],"krzbb.de":[92],"delladio.it":[93],"repubblica.it":[93],"hetzner.com":[94],"redbullracing.com":[95,96],"cnews.fr":[97],"diariosur.es":[97],"elcomercio.es":[97],"eldiariomontanes.es":[97],"elle.fr":[97],"energytv.es":[97],"factoriadeficcion.com":[97],"haarlemsdagblad.nl":[97],"idealista.pt":[97],"lc.nl":[97],"leboncoin.fr":[97,173],"leidschdagblad.nl":[97],"lunion.fr":[97],"mtmad.es":[97],"notretemps.com":[97],"ondacero.es":[97],"podiumpodcast.com":[97],"rtl.lu":[97],"trailrun.es":[97],"vroomly.com":[98],"americanexpress.com":[99],"dnb.no":[100],"arsys.es":[101],"volunteer.digitalboost.org.uk":[102],"shipping-portal.com":[103],"csob.sk":[104],"mundwerk-rottweil.de":[105],"1und1.de":[106,107],"wienerjobs.at":[108],"pogoda.com":[109],"formulatv.com":[110],"gaggenau.com":[111],"skatbank.de":[112,277],"cmp-sp.saechsische.de":[113],"cz.de":[113],"haz.de":[113],"privacy.maennersache.de":[113],"glamino.com":[114,115],"privacy.crash.net":[116],"privacy.auto-motor-und-sport.de":[117],"mobi24.es":[118],"meubelo.nl":[118,119],"morgenpost.de":[120],"credit-suisse.com":[121],"dhl.de":[121],"dunelm.com":[121],"polskieradio.pl":[121],"vinted.com":[121],"zoominfo.com":[121],"allegiantair.com":[122],"openbb.co":[123],"cmp.motorcyclenews.com":[124],"pathe.nl":[125],"bnc.ca":[125],"engelvoelkers.com":[125],"idealista.com":[125],"infolibre.es":[125],"ing.es":[125],"stroilioro.com":[125],"zimbra.free.fr":[125],"brenger.be":[126],"miljonlotteriet.se":[127],"baseendpoint.brigitte.de":[128],"cmpv2.berliner-zeitung.de":[128],"stadtwerke-heidenheim.de":[129],"replay.lsm.lv":[130],"ltv.lsm.lv":[130],"bernistaba.lsm.lv":[130],"verl.de":[131],"fanpage.it":[132],"tescobank.com":[133],"homary.com":[134,135],"metro-tr.com":[136],"akkushop-austria.at":[137],"eavalyne.lt":[138],"solcellsel.se":[139],"huk.de":[140,141,142,143],"bienmanger.com":[144],"estadao.com.br":[145,321,504,505],"zdf-studios.com":[146,147,201],"anadibank.com":[146,147,227],"grandado.com":[148],"nordania.dk":[149],"danica.dk":[149],"lafi.fr":[150],"expertise.unimi.it":[151],"eurofirms.com":[152],"abp.nl":[153],"bw-bank.de":[154],"bebicsosz.hu":[155],"thehuddle.nl":[156],"mcnetiq.nl":[156],"dewit-elektro.nl":[156],"iclas.org":[156],"qr.finedinemenu.com":[157],"flip.bg":[158],"leirovins.be":[159],"analizy.pl":[160,161,435],"huddle.today":[162],"giga-hamburg.de":[163],"larca.de":[164],"spp.nextpit.com.br":[165],"otterbox.com":[166],"stoertebeker.com":[167],"kammarkollegiet.se":[168],"statestreet.com":[169],"beopen.lv":[170],"lta.org.uk":[171,172],"nljug.org":[174],"skagenfunds.is":[175],"pemacz.cz":[176],"architectes.org":[177],"pracezarohem.cz":[178],"atmoskop.cz":[178],"seduo.sk":[178],"cvonline.lt":[178],"visidarbi.lv":[178],"otsintood.ee":[178],"stabila.com":[179],"get-in-it.de":[180],"reservdelar24.se":[181,499],"reservedeler24.co.no":[181,499],"belabel.cz":[182],"uebba.com":[183],"epatitec.info":[183],"indennizzolegge210.it":[183],"ims.sm":[183],"omcmachinery.com":[183],"maestralia.com":[184],"rentingcoches.com":[184],"recaro-shop.com":[185],"mfr-lapalma.fr":[186],"nationaltrust.org.uk":[187],"esaa-eu.org":[188],"aknw.de":[188],"webkamery.online":[189],"arco-feed.cz":[189],"kartum.cz":[189],"zbrane-slany.cz":[189],"zszitomirska.info":[189],"ural.cz":[189],"whippets-dog.cz":[189],"gamersgate.com":[191],"nadeta.cz":[192],"londonpicturearchive.org.uk":[194],"atu.de":[195],"sparkasse.at":[195],"dockin.de":[196],"bbb.org":[197,198],"shop.app":[199],"wufoo.com":[200],"merkur.dk":[202],"nmhh.hu":[203],"swd-darmstadt.de":[204,212],"townsmith.de":[205],"mega.io":[206],"pointomega.de":[207],"peterstaler.de":[208],"1xinternet.com":[209],"futterhaus.de":[209],"frischeparadies.de":[209],"daad.de":[210,285],"talksport.com":[211],"warnung.bund.de":[214],"pillhof.com":[215,216],"bodensee-airport.eu":[217],"shop.enesco.com":[218],"salusinv.es":[219],"skousen.dk":[220],"aaron.ai":[221],"oasisfashion.com":[222,223],"betterhomes.at":[224],"drillisch-online.de":[225],"maxxim.de":[225],"sim.de":[225],"ticket-onlineshop.com":[226],"ing.nl":[228],"kunsthauswien.com":[229],"korvonal.com":[230],"toyota.com.ph":[231],"itau.com.br":[232],"alemssparbank.se":[233],"wwsparbank.se":[233],"tidaholms-sparbank.se":[233],"hogsbysparbank.se":[233],"swedbank.lv":[233],"swedbank.se":[233],"ekebysparbank.se":[233],"dalsbank.se":[233],"ville-cesson.fr":[234],"kaasuvalo.fi":[235],"kaluste10.fi":[235],"ptc.eu":[236],"zappo.fr":[237],"blgwonen.nl":[238],"bookings.rnsportscentre.com":[239],"ops.alertcalifornia.org":[240],"usaa.com":[241],"vbtverhuurmakelaars.nl":[242],"metroag.de":[243],"broncoillustration.com":[244],"tsconline.es":[244],"kunterbunte-kinder.de":[244],"aceitessatunion.com":[244],"grafika-dtp-produkcia.sk":[244],"dosc.es":[244],"zlotaraczkalublin.pl":[244],"asapservicios.net":[244],"osteofisintegral.es":[244],"braeu-stueble.de":[244],"cecjecuador.org.ec":[244],"espaisperconviure.es":[244],"grupoisn.com":[244],"roblox.com":[245],"adultfriendfinder.com":[246],"purepeople.com":[247],"welcometothejungle.com":[248],"hfwu.de":[249],"winparts.eu":[250],"klinik-am-ring.de":[251],"epochtimes.fr":[252],"nsinternational.com":[253],"meinbildkalender.de":[254],"chilis.com":[255],"tiwag.at":[256],"online-physiotherapie.de":[257],"kmudigital.at":[258],"cadenaser.com":[259],"capristores.gr":[260],"crediteurope.ro":[261],"autoczescizielonki.pl":[262],"portalridice.cz":[263],"ubaldi.com":[264],"budgetthuis.nl":[266],"nuvomagazine.com":[267],"steirerjobs.at":[268],"oru.se":[269],"arredabook.it":[270,271],"condok.org":[270,271],"ipolska24.pl":[272,273,274,275],"abczdrowie.pl":[272,273,274,275],"kafeteria.pl":[272,273,274,275],"wakacje.pl":[272,273,274,275],"extradom.pl":[272,273,274,275],"chinskiesamochody.pl":[273,274,275],"bistro.sk":[276],"dovoba.de":[277],"dvrb.de":[277],"ems-vechte.de":[277],"fehntjer-voba.de":[277],"fs-bank.de":[277],"gladbacher-bank.de":[277],"huemmlinger-volksbank.de":[277],"landbank-horlofftal.de":[277],"mendener-bank.de":[277],"oldenburger-volksbank.de":[277],"raiba-altschweier.de":[277],"raiba-flachsmeer.de":[277],"raiba-msp.de":[277],"raiba-pfaffenhofen.dee":[277],"raiba-pfaffenwinkel.de":[277],"raiba-wallgau-kruen.de":[277],"raiffeisenbank-hiltenfingen.de":[277],"raiffeisenbank-ottenbach.de":[277],"raiffeisenbank-rosenstein.de":[277],"raiffeisenbank-wyhl.de":[277],"rb-am-kulm.de":[277],"rb-arge.de":[277],"rb-bechhofen.de":[277],"rb-biebergrund-petersberg.de":[277],"rb-eschweiler.de":[277],"rb-hessennord.de":[277],"rb-hs.de":[277],"rb-ichenhausen.de":[277],"rb-kieselbronn.de":[277],"rb-mittelschwaben.de":[277],"rb-sondelfingen.de":[277],"rb-tofk.de":[277],"rb-tuerkheim.de":[277],"rb-westeifel.de":[277],"rbkk.de":[277],"rbnl.de":[277],"rbopr.de":[277],"rbowschlag.de":[277],"rbseestermuehe.de":[277],"rbui.de":[277],"rileg.de":[277],"skb-hammah.de":[277],"sob-bank.de":[277],"sylter-bank.de":[277],"unsere-voba.de":[277],"vb-alzey-worms.de":[277],"vb-eg.de":[277],"vb-grebenhain.de":[277],"vb-hm.de":[277],"vb-isun.de":[277],"vb-merz.de":[277],"vb-mittelhessen.de":[277],"vb-senden.de":[277],"vb-westerstede.de":[277],"vbbraunlage.de":[277],"vbhalle.de":[277],"vbidr.de":[277],"vbsolling.de":[277],"vbwinsenermarsch.de":[277],"voba-rhein-erft-koeln.de":[277],"voba-schwanewede.de":[277],"voba-zuff.de":[277],"vobaeg.de":[277],"vobawhv.de":[277],"volksbank-aktiv.de":[277],"volksbank-gardelegen.de":[277],"volksbank-lindenberg.de":[277],"volksbank-mittleres-erzgebirge.de":[277],"volksbank-remseck.de":[277],"volksbank-sangerhausen.de":[277],"volksbank-trier-eifel.de":[277],"volksbank-trossingen.de":[277],"volksbankeg.de":[277],"volksbankeisenberg.de":[277],"vr-ll.de":[277],"vr-memmingen.de":[277],"vr-rheinahreifel.de":[277],"vrbank-ellwangen.de":[277],"vrbank-hessenland.de":[277],"vrbank-mittelhaardt.de":[277],"vrbank-osnordland.de":[277],"vrbank-wl.de":[277],"vrbankeg.de":[277],"vrbanking.de":[277],"vrbankmitte.de":[277],"waldeck-frankenberger-bank.de":[277],"sparda-a.de":[277],"kd-bank.de":[277],"myprivacy.dpgmediagroup.net":[278],"viper.patriotmemory.com":[279],"indiapost.gov.in":[280],"g4skins.com":[281],"transfernow.net":[282,283],"app.gomining.com":[284],"accursia-capital.de":[286],"fireflies.ai":[287],"auctionet.com":[288],"centralepneus.fr":[289],"maxigumi.hu":[289],"pneuleader.cz":[289],"poki.com":[290,291],"videohelper.com":[292],"silknet.com":[293],"offers-exchange.com":[294],"zonerai.com":[295],"ilovevaldinon.it":[296,297],"juegosdetiempolibre.org":[296,297],"ggeguide.com":[296,297],"sekaikomik.live":[296],"creative-chemistry.org.uk":[296],"firmwarefile.com":[296],"workhouses.org.uk":[296],"freereadnovel.online":[296,355,356,357,358,359],"ferroviando.com.br":[296,355,356,357],"kulinarnastronamocy.pl":[296,355,356,357],"ezmanga.net":[296,355,356,357],"guidingliterature.com":[296,298,305],"hindi-gk.com":[296,305,329,330],"oparana.com.br":[296],"lolle21.com":[296],"neyrologos.gr":[296,297],"seikatsu-hyakka.com":[296],"upstream.to":[296,439],"koszalincity.pl":[296,307],"theghostinmymachine.com":[296],"clujust.ro":[296,298,329],"7misr4day.com":[296,305,324],"totemat.pl":[297],"qiangwaikan.com":[297,301],"the-masters-voice.com":[298,299,316,320],"songs-wayaku.com":[299,314],"famousintel.com":[299,314],"tvshowstars.com":[299,314],"pitesti24.ro":[299,314],"winmeen.com":[299,314],"visse.com.br":[299,314],"immobiliaremia.com":[299,314],"colegiosconcertados.info":[299,314],"bigdatauni.com":[299,314],"getective.com":[299,314],"drkrok.com":[299,314],"maduras.vip":[299,314],"aprendeinglessila.com":[299,314],"koalasplayground.com":[299,314],"jornaljoca.com.br":[299,314],"home.novel-gate.com":[299,314],"tritinia.com":[300,301,315],"hotpornfile.org":[301,302,303,336],"cinemakottaga.top":[301],"icourse163.org":[301,304,307],"statelibrary.us":[301,409],"mainframestechhelp.com":[301],"jacquieetmichel.net":[301],"ciweimao.com":[301,453],"dushu.qq.com":[301,302,304],"sdewery.me":[305,306],"cabinetexpert.ro":[305,306],"ilife97.com":[306,322],"adslink.pw":[307,313],"felizemforma.com":[307,316],"rivestream.org":[308,316,368],"aepos.ap.gov.in":[309,310],"sportsupa.com":[309],"romet.pl":[309],"nogizaka46.com":[309],"smartkhabrinews.com":[309,316,379],"ibomma.pw":[310],"javbix.com":[310],"52bdys.com":[311],"mooc.chaoxing.com":[312],"nonesnanking.com":[313,318],"gamoneinterrupted.com":[313,318],"metagnathtuggers.com":[313,318],"wolfdyslectic.com":[313,318],"cyamidpulverulence530.com":[313,318],"greaseball6eventual20.com":[313,318],"audaciousdefaulthouse.com":[313,318],"un-block-voe.net":[313,318],"wormate.io":[313],"foxteller.com":[313,438,492,493,494],"voe.sx":[316,317],"coinsparty.com":[316],"sgd.de":[316],"skidrowcodex.net":[316,320],"d0000d.com":[316,340],"dooodster.com":[316,340],"ds2video.com":[316,340],"vsco.co":[316],"oferty.dsautomobiles.pl":[316],"rule34hentai.net":[316],"cocomanga.com":[316],"ukrainashop.com":[316],"celtadigital.com":[316],"hemas.pl":[316],"cool-etv.net":[316,349],"giromarilia.com.br":[319],"epitesti.ro":[319,322,376],"kpopjjang.com":[320],"abril.com.br":[321],"delfi.lt":[321],"uol.com.br":[321,390],"gazetadopovo.com.br":[321],"otempo.com.br":[321],"ofuxico.com.br":[321],"emailfake.com":[321],"grunge.com":[321],"bloomberglinea.com.br":[321],"cristoiublog.ro":[322,326],"cmg24.pl":[322],"gordiando.com.br":[322],"wader.toys":[322],"clipartmax.com":[322],"planetagibi.com.br":[322,326],"planetagibiblog.com.br":[322,326],"ihbarweb.org.tr":[323],"interviewgig.com":[324],"pisr.org":[325],"toppremiumpro.com":[327,328],"orangespotlight.com":[331],"actvid.com":[332],"sbface.com":[332,346],"putlocker.pe":[332],"dreamlandresort.com":[333],"kijyomatome-ch.com":[334],"polskacanada.com":[335],"eplayer.click":[337,342],"downfile.site":[337,458],"memangbau.com":[337,458],"poplinks.idolmaster-official.jp":[338],"tercihiniyap.net":[339],"nostracasa.com.br":[339],"smokelearned.net":[341],"0123movies.ch":[343,344,365,366],"topperlearning.com":[345],"pawastreams.pro":[347],"webnovel.com":[348,349,350],"invado.pl":[348],"maxt.church":[349],"chillx.top":[351],"playerx.stream":[351],"entra.news":[352],"substack.com":[352],"camcaps.io":[353],"likey.me":[354],"love4u.net":[360],"kickante.com.br":[361],"gaz.com.br":[362],"playertv.net":[363],"watchx.top":[364,377],"embasic.pro":[367],"aniwatch.to":[369],"megacloud.tv":[369],"rapid-cloud.co":[369],"reportergazeta.pl":[370,384,433],"odiarioonline.com.br":[370,444],"geotips.net":[370,447,448],"animefire.plus":[371],"studiestoday.com":[372],"japonhentai.com":[373,374],"dicionariocriativo.com.br":[375],"bibliacatolica.com.br":[375],"togetogebox.org":[378],"fpmmusic.com":[380],"hk01.com":[381],"hamis.romponalis.st":[382],"orange.ro":[383],"radarbox.com":[385],"lazyadmin.nl":[386,469],"lofi-prestige.com":[387],"scmp3.org":[388],"soundcloudmp3.org":[388],"tvtv.ca":[389],"infomoney.com.br":[391],"otvfoco.com.br":[391],"mixmods.com.br":[392],"jusbrasil.com.br":[393],"ebc.com.br":[394],"flyertalk.com":[395],"med1.de":[396],"loudersound.com":[396,502],"raven-mythic.com":[397],"techkings.org":[398],"japancamerahunter.com":[399],"airlinercafe.com":[399],"webwereld.nl":[400],"portableapps.com":[401],"fordogtrainers.pl":[402,403],"lugarcerto.com.br":[404],"heroesneverdie.com":[405],"eater.com":[405],"mmafighting.com":[405],"sbnation.com":[405],"technologyreview.com":[406],"addons.opera.com":[407],"priberam.org":[408],"laptopmag.com":[410],"guitarworld.com":[410,502],"musicradar.com":[410,502],"smashboards.com":[411],"recantodasletras.com.br":[412],"playbill.com":[413],"pureinfotech.com":[414],"asheville.com":[415],"hedgeaccordingly.com":[416],"mdpr.jp":[417],"atribuna.com.br":[418],"diariodoiguacu.com.br":[419],"tepat.id":[420],"ttv.pl":[421],"tvn7.pl":[421],"tvnfabula.pl":[421],"karamellstore.com.br":[422],"strangermeetup.com":[423],"routenote.com":[424],"themosvagas.com.br":[424,444,451],"dodge-forum.eu":[425],"foreignaffairs.com":[426],"sopot.net":[427],"book.zhulang.com":[428],"tadu.com":[428],"endorfinese.com.br":[429],"full-anime.fr":[430],"critic.de":[431],"mediotejo.net":[431],"madeinbocholt.de":[431],"goodnews-magazin.de":[431],"compartiendofull.net":[432],"malekal.com":[434],"webcamtaxi.com":[436],"dreamstime.com":[437],"699pic.com":[440,452],"cissamagazine.com.br":[441,442],"observatoriodocinema.uol.com.br":[443],"hardcoregames.ca":[444,449],"promobit.com.br":[445],"portalcriatividade.com.br":[446,460],"ubuntudde.com":[450],"perangkatguruku.com":[454],"logonews.cn":[455],"uemeds.cn":[456],"eodev.com":[457],"burlingtoncountytimes.com":[459],"citizen-times.com":[459],"coloradoan.com":[459],"columbiatribune.com":[459],"daily-jeff.com":[459],"floridatoday.com":[459],"greenvilleonline.com":[459],"hillsdale.net":[459],"htrnews.com":[459],"independentmail.com":[459],"indystar.com":[459],"lansingstatejournal.com":[459],"lcsun-news.com":[459],"monroenews.com":[459],"mpnnow.com":[459],"news-press.com":[459],"nwfdailynews.com":[459],"petoskeynews.com":[459],"pjstar.com":[459],"reporter-times.com":[459],"seacoastonline.com":[459],"southbendtribune.com":[459],"stargazette.com":[459],"statesmanjournal.com":[459],"staugustine.com":[459],"the-review.com":[459],"timesrecordnews.com":[459],"timestelegram.com":[459],"tmnews.com":[459],"tricountyindependent.com":[459],"tuscaloosanews.com":[459],"vvdailypress.com":[459],"wausaudailyherald.com":[459],"ydr.com":[459],"fantasytagtree.com":[461,462],"onlinepngtools.com":[463],"vid2faf.site":[464,465,466],"movies2watch.ru":[465],"boston.com":[467],"knowyourmeme.com":[467],"legacy.com":[468],"saikaiscans.net":[470],"gdrivedescarga.com":[471],"xhvictory.com":[472],"xhwide5.com":[472],"270towin.com":[473],"mathcrave.com":[474],"thethings.com":[475,476],"wrosinski.pl":[477],"arras.io":[478],"xn--90afacv0clj6ac0dxa.xn--p1ai":[479],"puzzle-words.com":[480],"puzzle-lits.com":[480],"puzzle-pipes.com":[480],"puzzle-stitches.com":[480],"puzzle-sudoku.com":[480],"puzzle-bridges.com":[480],"helldivers.io":[481],"bbc.com":[482,483,484,485,486],"solarmagazine.nl":[487],"archon.gg":[488],"cnblogs.com":[489],"streamruby.com":[490],"astro-cric.pages.dev":[491],"tnt2-cricstreaming.pages.dev":[491],"wlo-cricstreamiing.pages.dev":[491],"blindhelp.net":[495],"loverslab.com":[496],"zalukaj.io":[497],"bangbros.com":[498],"erzsebetvaros.hu":[500],"napiszar.com":[501],"androidcentral.com":[502],"golfmonthly.com":[502],"guitarplayer.com":[502],"whatculture.com":[502],"allen.in":[503],"investidor10.com.br":[506]},"not":{}});
