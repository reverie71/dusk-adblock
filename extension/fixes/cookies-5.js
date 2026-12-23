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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","unreadable-display","","stay"],["set","cookie_alert_overlay","noopFunc"],["cookieAndReload",".AspNet.Consent","no","",""],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","3LM-Cookie","false","",""],["cookieAndReload","AYTO_CORUNA_COOKIES","1","",""],["cookie","AcceptCookies","false","",""],["cookieAndReload","B2BCloudTracking","Disabled","",""],["cookie","BGDESKTOP_TERMS","1","",""],["cookie","CF_GDPR_COOKIE_CONSENT_VIEWED","1","",""],["cookieAndReload","CMSCookieLevel","0","",""],["cookieAndReload","CMSCookieLevel","1000","",""],["cookie","CONSENT","1","",""],["cookie","CONSENT","15","",""],["cookie","COOKIECONSENT","false","",""],["cookieAndReload","COOKIE_CONSENT","1","",""],["cookie","COOKIE_MARKETING","false","",""],["cookie","COOKIE_NOTIFICATION_V2","0","",""],["cookie","COOKIE_STATIC","false","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","mandatory","",""],["cookie","CookieConsent","true","",""],["cookieAndReload","CookieConsent","true","",""],["cookie","CookieConsentStatus","Allow","",""],["cookie","CookieNotification","1","",""],["cookie","CookiesAccepted","no","",""],["cookie","Cookies_Preferences","accepted","",""],["cookie","Cookies_Preferences_Analytics","declined","",""],["cookie","DmCookiesAccepted","true","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","HighLife-cookie-accept","true","",""],["cookieAndReload","IBKRcampus_functional_optIn","true","",""],["cookie","IBKRcampus_gdpr_optOut","true","",""],["cookie","IBKRcampus_mkting_optOut","true","",""],["cookie","NADevGDPRCookieConsent_portal_2","1","",""],["cookie","NL_COOKIE_KOMFORT","false","",""],["cookieAndReload","NL_COOKIE_MEMORY","true","",""],["cookie","NL_COOKIE_STATS","false","",""],["cookie","ONCOSURCOOK","2","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","PSCCookieConsent","false","",""],["cookie","PVH_COOKIES_GDPR","Accept","",""],["cookie","PVH_COOKIES_GDPR_ANALYTICS","Reject","",""],["cookie","PVH_COOKIES_GDPR_SOCIALMEDIA","Reject","",""],["cookie","S_COOKIES_ACCEPTED","true","",""],["cookie","UserCookieLevel","1","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_Analytics","0","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_Functional","0","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_Marketing","0","",""],["cookie","__Secure-HO_Cookie_Consent_Declined","1","",""],["cookieAndReload","__carry_cookie_module","2","",""],["cookie","__cf_gdpr_accepted","false","",""],["cookie","__cookie_consent","false","",""],["cookie","__radicalMotorsport.ac","true","",""],["cookie","_aCan_analytical","0","",""],["cookie","_aGaB","1","",""],["cookie","_cDaB","1","",""],["cookie","_ca","false","",""],["cookieAndReload","_cb","1","",""],["cookie","_ck_decision","1","",""],["cookie","_cookies_v2","1","",""],["cookie","_ftu","false","",""],["cookie","_gdpr_playbalatro","1","",""],["cookie","_lst18","1","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_tms","1","",""],["cookie","_tv_cookie_choice","1","",""],["cookie","_tv_cookie_consent","y","",""],["cookie","accept-cookies","0","",""],["cookie","acceptCookie","1","",""],["cookie","acceptCookieOhotaktiv","1","",""],["cookie","acceptCookies","1","",""],["cookie","acceptCookies","true","",""],["cookie","accept_cookies","accepted","",""],["cookie","acceptadvertising","no","",""],["cookie","acceptanalytics","no","",""],["cookie","acceptcookies","1","",""],["cookie","accepted","1","",""],["cookie","accepted_cookie_policy","true","",""],["cookie","acceptfunctional","yes","",""],["cookie","advertising","false","",""],["cookie","ag_analytics_consent","declined","",""],["cookie","alertCookie","true","",""],["cookie","alert_cookie","1","",""],["cookie","allow-marketing-tracking","false","",""],["cookie","allow-statistical-tracking","false","",""],["cookie","allowCookies","true","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allow_cookie","false","",""],["cookie","allow_hiper_cookie","true","",""],["cookie","amcookie_allowed","1","",""],["cookie","amcookie_policy_restriction","allowed","",""],["cookie","analytics","false","",""],["cookie","appBannerPopUpRulesCookie","true","",""],["cookie","are_essential_consents_given","1","",""],["cookie","blukit_novo","true","",""],["cookie","br-lgpd-cookie-notice-agreement-v1","1","",""],["cookie","camra_experience_cookie_consent","1","",""],["cookie","cbChecked","true","",""],["cookie","cc-accepted","2","",""],["cookie","ck_dnt","1","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_paypal","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","closedCookieBanner","true","",""],["cookie","cmp_level","15","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","cmplz_rt_banner-status","dismissed","",""],["cookie","complianceCookie","accepted","",""],["cookie","complianceCookie","true","",""],["cookieAndReload","confirmed-cookies","1","",""],["cookie","consent","0","",""],["cookie","consent","denied","",""],["cookie","consent-cookies","1","",""],["cookie","consentAdvertising","false","",""],["cookie","consentAnalytics","false","",""],["cookie","consentBanner","closed","",""],["cookieAndReload","consentIsSetByUser","true","",""],["cookie","consentPersonalization","false","",""],["cookie","consentTracking","true","",""],["cookie","consentTrackingPopupCookie","true","",""],["cookie","consent__marketing","false","",""],["cookie","consent__necessary","false","",""],["cookie","consent__preferences","false","",""],["cookie","consent__statistics","false","",""],["cookie","consent_analytics_storage","denied","",""],["cookie","consent_essential","allow","",""],["cookie","consent_is_cleared_20230908","true","",""],["cookie","consent_is_set","true","",""],["cookie","consent_level","2","",""],["cookie","consent_updated","true","",""],["cookie","cookie-accepted","yes","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-consent","essential","",""],["cookie","cookie-consent","false","",""],["cookie","cookie-notice","true","",""],["cookieAndReload","cookie-notification","ACCEPTED","",""],["cookie","cookie-pref","rejected","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-preference","1","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieBar-cookies-accepted","true","",""],["cookieAndReload","cookieConsent","0","",""],["cookie","cookieConsent","accepted","",""],["cookie","cookieConsent","rejected","",""],["cookie","cookieConsent","true","",""],["cookie","cookieConsentDismissed","true","",""],["cookie","cookieConsentLevel","functional","",""],["cookie","cookieConsent_marketing","false","",""],["cookieAndReload","cookieConsent_required","true","",""],["cookie","cookieControl","true","",""],["cookie","cookieDeclined","1","",""],["cookie","cookieModal","false","",""],["cookie","cookieMold","true","",""],["cookie","cookiePolicy","true","",""],["cookie","cookiePreference","1","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookieTermsDismissed","true","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_analytics","false","",""],["cookie","cookie_consent","3","",""],["cookie","cookie_consent","denied","",""],["cookie","cookie_consent_analytics","false","",""],["cookie","cookie_consent_granted","true","",""],["cookie","cookie_consent_marketing","false","",""],["cookie","cookie_consent_user_accepted","true","",""],["cookie","cookie_preferences","Essential","",""],["cookie","cookie_read 1","","",""],["cookie","cookie_settings","1000","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","deny","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookiehinweis","2","",""],["cookie","cookiepolicyinfo_new","true","",""],["cookie","cookiepref","1","",""],["cookie","cookies-accept","1","",""],["cookieAndReload","cookies-accepted","true","",""],["cookie","cookies-allowance","true","",""],["cookieAndReload","cookies-essential","true","",""],["cookieAndReload","cookies-notice","1","",""],["cookie","cookies.consent","false","",""],["cookie","cookiesAccepted","true","",""],["cookie","cookiesConsent","false","",""],["cookie","cookiesConsent","true","",""],["cookie","cookiesOk","true","",""],["cookie","cookies_accepted","0","",""],["cookieAndReload","cookies_aceptadas","true","",""],["cookie","cookies_config","deny","",""],["cookieAndReload","cookies_confirmed","1","",""],["cookie","cookies_consented","yes","",""],["cookie","cookiesetting","off","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cookiewarning","Y","",""],["cookie","cuvva.app.website.cookie-policy.consent","1","",""],["cookieAndReload","decline","true","",""],["cookie","disclaimer-overlay","true","",""],["cookieAndReload","eRecruiterCookieConsent","false","",""],["cookieAndReload","epCookieConsent","0","",""],["cookieAndReload","essentiell","1","",""],["cookie","euCookieNotify","agree","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fv.cookies_accepted","dismissed","",""],["cookie","ga_consent","false","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookie","gdpr","0","",""],["cookie","gdpr","1","",""],["cookie","gdpr","accepted","",""],["cookie","gdpr-banner","1","",""],["cookieAndReload","gdpr-consent","1","",""],["cookie","gdprPGA","true","",""],["cookie","gdrp_popup_showed","1","",""],["cookie","googleConsent","1","",""],["cookie","googlemaps","1","",""],["cookie","gvCookieConsentAccept","1","","reload"],["cookie","has-agreed-to-cookies","false","",""],["cookieAndReload","has-declined-cookies","true","",""],["cookie","hasSeenCookiePopUp","yes","",""],["cookie","hide-gdpr-bar","true","",""],["cookieAndReload","hideCookieNotification","true","",""],["cookie","iccb_init","1","",""],["cookie","is_gdpr","1","",""],["cookie","is_personalized_content_consent_given","1","",""],["cookie","jovem-nerd-cookie-consent","false","",""],["cookie","kt_tcookie","1","",""],["cookie","lgpd-paulus-accepted-paulusloja","true","",""],["cookie","lgpd-paulus-first-view-paulusloja","true","",""],["cookie","lgpdConsent","true","",""],["cookie","localConsent","false","",""],["cookie","mCs-chk","1","",""],["cookieAndReload","mal_consent_gdpr_analytical","f","",""],["cookie","mal_consent_gdpr_personalization","f","",""],["cookie","mal_consent_gdpr_remarketing","f","",""],["cookie","marketing","false","",""],["cookie","marketingCookies","false","",""],["cookie","nc","1","",""],["cookie","notice_preferences","2","",""],["cookie","obligatory","true","",""],["cookie","ocn_accepted","true","",""],["cookieAndReload","opc_webapp_cookiesaccepted_be264d3fecc64041f12c2afcba82edc0","1","",""],["cookie","optionalCookiePolicy","accept","",""],["cookie","ownit_cookie_data_permissions","1","",""],["cookie","pelm_consent","1","",""],["cookie","pelm_cstate","1","",""],["cookie","personalization_consent","denied","",""],["cookieAndReload","phpbb3_gc8h1_ca","1","",""],["cookie","politica_cookies_rgpd","0","",""],["cookie","privacy-notice-responded","0","",""],["cookie","privacy-policy-2023","accept","",""],["cookie","privacyExpiration","1","",""],["cookie","privacySettings","1","",""],["cookie","privacy_comodidade","false","",""],["cookie","privacy_marketing","false","",""],["cookie","privacy_mv","1","",""],["cookie","promptCookies","1","",""],["cookie","pum-1182","true","",""],["cookie","pum-9213","true","",""],["cookie","rc_given_consent_closed","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rta_terms_accepted","true","",""],["cookie","sa_enable","off","",""],["cookie","sat_track","false","",""],["cookie","sc-privacy-settings","true","",""],["cookieAndReload","sf-tracking-consent","true","",""],["cookie","show_cookies_banner","false","",""],["cookie","show_gdpr_cookie_message_388801234_cz","no","",""],["cookieAndReload","site_cookie_info","2","",""],["cookie","slc_vitrine_cookies-date-submitted","1","",""],["cookie","slc_vitrine_cookies_analytics","0","",""],["cookie","slc_vitrine_cookies_recaptcha","1","",""],["cookie","splash_Page_Accepted","true","",""],["cookie","stagewise-cookie-consent","denied","",""],["cookie","standard_gdpr_consent","true","",""],["cookie","stat_cookies_accepted","0","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","taunton_user_consent_advertising","false","",""],["cookie","taunton_user_consent_analytics","false","",""],["cookie","taunton_user_consent_submitted","true","",""],["cookie","termos-aceitos","ok","",""],["cookie","terms_conditions_web","true","",""],["cookieAndReload","tibber_cc_essential","approved","",""],["cookie","tracking_cookie","1","",""],["cookie","ud_accept_analytical_cookies","no","",""],["cookie","ud_accept_marketing_cookies","no","",""],["cookie","user_accepted_cookies","1","",""],["cookie","user_accepts_cookies","true","",""],["cookie","user_cookie_consent","1","",""],["cookie","varmafi_mandatory","true","",""],["cookie","veeqo_consent","granted","",""],["cookie","visual_cookies_accepted","0","",""],["cookie","web-cookies","2","",""],["cookie","wow-modal-id-1","yes","",""],["cookie","wpca_consent","1","",""],["cookie","wpl_viewed_cookie","no","",""],["cookie","ws-cookie-Marketing","false","",""],["cookie","ws-cookie-Techniques","true","",""],["cookie","zoommer-cookie_agreed","true","",""],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-functional","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-markkinointi","no","",""],["cookie","cookielawinfo-checkbox-tilastointi","no","",""],["local","201805-policy|accepted","1"],["local","COOKIE_CHECK","false"],["local","COOKIE_CONSENT","1"],["local","LGPDconsent","1"],["local","Pechinchou:CookiesModal","true"],["local","PrivacyPolicy[][core]","forbidden"],["local","PrivacyPolicy[][maps]","forbidden"],["local","PrivacyPolicy[][readSpeaker]","forbidden"],["local","PrivacyPolicy[][videos]","forever"],["local","ROCUMENTS.cookieConsent","true"],["local","StorageMartCookiesPolicySeen","true"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","accept_all_cookies","false"],["local","acceptedCookies","false"],["local","adsAccepted","false"],["local","amCookieBarFirstShow","1"],["local","analytics","false"],["local","analyticsAccepted","false"],["local","analytics_gdpr_accept","yes"],["local","app_gdpr_consent","1"],["local","areCookiesAccepted","true"],["local","c","false"],["local","c15t","1"],["local","canada-cookie-acknowledge","1"],["local","cb-accept-cookie","true"],["local","consentManager_shown","true"],["local","consent_accepted","true"],["local","consent_necessary","true"],["local","consent_performance","false"],["local","cookie","true"],["local","cookie-accepted","false"],["local","cookie-closed","true"],["local","cookie-consent","\"denied\""],["local","cookie-consent","1"],["local","cookie-consent","declined"],["local","cookie-consent","necessary"],["local","cookie-consent","true"],["local","cookie-permission","false"],["local","cookieAllowed","false"],["local","cookieClosed","true"],["local","cookieConsent","accepted"],["local","cookieConsent","denied"],["local","cookieConsent","true"],["local","cookiePolicyAccepted","yes"],["local","cookie_accepted","true"],["local","cookie_consent","accepted"],["local","cookie_consent","declined"],["local","cookie_consent","false"],["local","cookie_consent","granted"],["local","cookie_consent","no"],["local","cookie_usage_acknowledged_2","1"],["local","cookie_usage_acknowledged_2","true"],["local","cookieinfo","1"],["local","cookies","1"],["local","cookies-preference","1"],["local","cookies-toast-shown","true"],["local","cookiesAccepted","true"],["local","cookiesAccepted","yes"],["local","cookies_policy_acceptance","denied"],["local","cvcConsentGiven","true"],["local","dataConsentChoice","declined"],["local","dnt","1"],["local","dnt_a","1"],["local","fb-cookies-accepted","false"],["local","framerCookiesDismissed","true"],["local","hasConsent","false"],["local","ignore_cookie_warn","true"],["local","isCookies","1"],["local","lgpd-agree","1"],["local","lgpd_consent","true"],["local","of_cookies_consent","YES"],["local","of_cookiewall_banner_seen","YES"],["local","open_modal_update_policy","1"],["local","otherCookie","true"],["local","pcClosedOnce","true"],["local","privacy.com.br","accepted"],["local","rgpd.consent","1"],["local","room-welcome-ack-v1","1"],["local","rudderstack_cookie_consent","true"],["local","saveCookie","true"],["local","show_consent_modal","1"],["local","show_cookies_popup","false"],["local","store-cookie-consent","accepted"],["local","user_consents","[]"],["local","z_cookie_consent","true"],["session","ACCEPT_LGPD","true"],["session","DS_COOKIENOTIFY_CLOSED","true"],["stopScript","document.createElement","admiral"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","mrm_gdpr","1","",""],["cookie","necessary_consent","accepted","",""],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","Cookie_Category_analytics_2","false","",""],["cookie","Cookie_Category_save_2","true","",""],["cookie","Cookie_Category_system_1","true","",""],["cookie","my-love-my-life-aut-cookie-categories","essential","",""],["cookie","rmbb-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-se_cookies_consent_allowlist","0","",""],["cookie","cookie_consent_v2_0_functional_third_party","1","",""],["cookie","cookie_consent_v2_0_marketing_third_party","0","",""],["cookie","cookie_consent_v2_0_required","1","",""],["removeClass","show--consent","body","stay"],["stopListener","/^(?:click|scroll|keydown|touchstart|mouseenter)$/","cookie.get"],["set","useGDPR","false"],["cookieAndReload","dar_ca","true","",""],["cookie","township_tooltip","true","",""],["cookie","cookie-notification","ACCEPTED","",""],["set","Didomi","noopFunc"],["removeClass","gcs-cc-lock","html","stay"],["cookie","Consent","0","",""],["cookie","dsgvo","1","",""],["cookie","gaconsent","true","",""],["cookieAndReload","CA_DT_V2","0","",""],["cookie","CA_DT_V3","0","",""],["set","realCookieBanner","undefined"],["cookie","advertisement","deny","",""],["cookie","functional_cookies","allow","",""],["cookie","marketing_cookies","deny","",""],["cookie","statistic_cookies","deny","",""],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["set","tcfAllowUseCookies","true"],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_Advertising","0","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_Experience","0","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_MODAL_LOADED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_MODAL_VIEWED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_Measurement","0","",""],["cookie","viewed_cookie_policy","yes","",""],["local","cookieConsent","necessary"],["cookie","tincx_cookie_notice_accepted","true","",""],["cookie","CookieConsent","{stamp:%27BvqlZ34xqOpzSOaxY1VgwOy5CZ1lfC4Xs2JNiDqz9M4rNuyyAY56Jg==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1%2Cutc:1697932000537}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27fbbiPQWa8SRQm47Ge8hRVOAPAgw2jXlG8o/+hp1euVVi1qtFQj1O3w==%27%2Cnecessary:true%2Cpreferences:true%2Cstatistics:true%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:4}","1year"],["cookie","swapcard-cookie-consent","%7B%22accepted%22%3Afalse%7D"],["local","acceptConsent","{\"acceptAnalysis\":false,\"acceptMarketing\":false,\"showCookie\":1}"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["cookie","gsbbanner","closed"],["cookie","consent","%7B%22functional%22%3A%7B%22consent%22%3Atrue%7D%2C%22analytical%22%3A%7B%22consent%22%3Afalse%7D%2C%22personalization%22%3A%7B%22consent%22%3Afalse%7D%2C%22geolocation%22%3A%7B%22consent%22%3Afalse%7D%2C%22ads%22%3A%7B%22consent%22%3Afalse%7D%7D"],["cookie","server_consent","%7B%22functional%22%3A%7B%22consent%22%3Atrue%7D%2C%22analytical%22%3A%7B%22consent%22%3Afalse%7D%2C%22personalization%22%3A%7B%22consent%22%3Afalse%7D%2C%22geolocation%22%3A%7B%22consent%22%3Afalse%7D%2C%22ads%22%3A%7B%22consent%22%3Afalse%7D%7D"],["cookie","server_addtl_consent","1~"],["cookie","USE_COOKIE_CONSENT_STATE","{%22necessary%22:true}"],["local","sddan:cmp","{\"tc\":\"CQdF08AQdF08ABcAKCENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA\",\"lp\":$now$}"],["cookie","euconsent-v2","CQdF08AQdF08ABcAKBENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA"],["click",[".qc-cmp2-banner-buttons > button[mode=\"secondary\"]"]],["click",["button#reject-all-btn"],"","1000"],["cookie","TVPtcs22","CQDpp0AQDpp0AFfADAENBCFgAAAAAAAAAB5YAAAUvAJMNCogDLIkJCDQMIIEAKgrCAigQAAAAkDRAQAmDAp2BgEusJEAIAUAAwQAgABRkACAAASABCIAIACgQAAQCBQABgAQDAQAMDAAGACwEAgABAdAhTAggUCwASMyIhTAhCASCAlsqEEgCBBXCEIs8CCAREwUAAAJABWAAICwWBxJICViQQJcQbQAAEACAQQAVCKTswBBAGbLUXiybRlaQFo-YLntMAwAAAAA.YAAAAAAABYAAAAAA"],["cookie","TVPtcs22ver","66","",""],["click",["button.denyAll"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","userConsent","%7B%22marketing%22%3Afalse%2C%22version%22%3A%225%22%7D","","","domain","xing.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","cookieOptions","{\"analitics\":false,\"marketing\":false}"],["cookieAndReload","cookieVer","1","",""],["cookie","cookieconsent_status","accept_selected"],["cookie","cookieconsent_preferences_disabled","functionality,analytics,marketing"],["cookie","eduskunta_cookie_consent","cookie-consent_rejected","5259487"],["local","Cookies","{\"googleAnalytics\":false,\"facebookPixel\":false,\"tikTokPixel\":false,\"googleConversionTag\":false}"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.jp"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["cookie","website_cookies_bar","{\"required\": true, \"optional\": false}","1year"],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["cookie","cookie-consent","{\"categories\":[\"analytics\"],\"level\":[\"analytics\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false,\"consent_date\":\"$currentISODate$\",\"consent_uuid\":\"738928d9-c950-46d2-a732-700c986cf81a\",\"last_consent_update\":\"$currentISODate$\"}","1year"],["cookie","cookiebar","CookieDisallowed"],["local","gtmCookieAccept","{\"value\":true}"],["local","gtmCookieAdvertisingAccept","{\"value\":false}"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",["#didomi-notice-disagree-button"]],["click",[".b-cookie button[data-cookie-reject]"],"","500"],["click",["button[aria-label=\"Reject All\"]"],"","1000"],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["click",["div[aria-labelledby=\"modal-title-cookieDisclaimerModal\"] button[class*=\"SecondaryButton\"]"]],["cookie","cookie-preferences","eyJ2ZXJzaW9uIjoiMjAyNTA1MDciLCJmdW5jdGlvbmFsIjp7ImNhIjp0cnVlfSwiYW5hbHl0aWNhbCI6eyJhdyI6ZmFsc2UsImNlIjpmYWxzZSwiZGQiOmZhbHNlLCJnYSI6ZmFsc2UsIm9wIjpmYWxzZSwidHAiOmZhbHNlfSwibWFya2V0aW5nIjp7ImZiIjpmYWxzZSwiZ21wIjpmYWxzZSwiaW4iOmZhbHNlLCJqcyI6ZmFsc2UsImtrIjpmYWxzZSwibGkiOmZhbHNlLCJtYSI6ZmFsc2UsInJkIjpmYWxzZSwic2MiOmZhbHNlLCJzdCI6ZmFsc2UsInR0IjpmYWxzZX19","","","reload","1"],["click",["#onetrust-consent-sdk button.ot-pc-refuse-all-handler"]],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["cookie","copol_www_thomas-krenn_com_optin_categories","%5B%22essential%22%5D","","","domain",".www.thomas-krenn.com"],["local","DM_prefs","{\"cookie_hint\":true,\"accept_cookies\":false,\"_childs\":[],\"_type\":1}"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["button[id=\"rejectAll\"]"],"","1000"],["cookie","cookiefirst-consent","%7B%22cookiefirst%22%3Atrue%2C%22google_analytics%22%3Atrue%2C%22google_tag_manager%22%3Atrue%2C%22linkedin_ads%22%3Afalse%2C%22hubspot%22%3Atrue%2C%22twitter%22%3Afalse%2C%22active-campaign%22%3Atrue%2C%22email-marketing%22%3Atrue%2C%22bing_ads%22%3Afalse%2C%22type%22%3A%22granular%22%7D"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonAccept"]],["cookie","cookieconsent_dismissed","1%7C%7C1%7C%7Crt2d2f69if8tq2hiq7dmjejrd2","1year","","reload","1"],["cookie","cookie-preferences","{\"performance\":false,\"marketing\":false,\"functionality\":true,\"social\":true,\"essential\":true}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["button.minimal"],"","1000"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","cookies_accept","local,third"],["cookie","nero_consents","%7B%22analytics%22%3Afalse%2C%22targeting%22%3Afalse%7D"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["cookie","dsm-cookie-preferences","{%221%22:true%2C%222%22:true}"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["cookie","CookieConsentLevel","functional_analytics"],["cookieAndReload","CookieNotificationSeen","1","",""],["cookie","CookieChoicesApr2021","%7B%22functionality%22%3Afalse%2C%22anonymousMeasurement%22%3Afalse%2C%22performance%22%3Afalse%2C%22advertising%22%3Afalse%7D"],["local","COOKIE_CONSENT","\"TECHNICAL_SELECTED\""],["cookie","aok_cookie_settings","{\"functional\":{\"key\":\"functional\",\"name\":\"Funktionale Cookies\",\"required\":true,\"approved\":true},\"comfort\":{\"key\":\"comfort\",\"name\":\"Komfort-Cookies\",\"required\":false,\"approved\":false},\"tracking\":{\"key\":\"tracking\",\"name\":\"Marketing-Cookies\",\"required\":false,\"approved\":false}}"],["cookie","user_cookie_settings","WyJwcC1mdW5jdGlvbmFsIl0=","","","reload","1"],["cookie","BCP","AD=0&AL=0&SM=0","1year"],["local","CookiesConsent","{\"necessary\":true,\"functional\":true}"],["cookie","cookie-consent-settings","{\"necessary\":true,\"statistics\":false,\"marketing\":false,\"personalization\":true}"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","consentPreferences","{\"timestamp\":\"1\",\"version\":1,\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","TC_PRIVACY","1%40032%7C1%7C4525%40%402%401713310882911%2C1713310882911%2C1747006882911%40"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-accept-all-button\"]"],"","1000"],["click",[".as-oil__close-banner"],"","1000"],["cookie","consentUUID","61ee8c80-7b19-45aa-a06d-7288610e46ed_34_38"],["cookie","consentUUID","c6ff7694-6696-4ff0-8b31-313cfe867877_34_38"],["cookie","consentUUID","b35fa5cf-67b5-4b59-a089-5e34f820f649_34"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["cookie","__Secure-HO_Cookie_Consent_Declined","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1","","","domain","www.redbullracing.com"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","www.redbullracing.com"],["click",["#didomi-notice-agree-button"],"","1000"],["cookie","cookie_consent_202401","{\"sentry\":false,\"braze\":false,\"userpilot\":false,\"googleAnalytics\":false,\"amplitude\":false,\"hotjar\":false,\"facebookPixel\":false,\"googleAds\":false,\"kwanko\":false}"],["click",["button[data-testid=\"granular-banner-button-decline-all\"]"],"","1000"],["cookie","consentData","sn"],["cookie","acceptanceData","{\"defined\":true,\"required\":true,\"statistics\":false,\"marketing\":false,\"partners\":false}"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","GDPR_CONSENT","ACCEPT_NECESSARY"],["click",["button.deny-btn"],"","1000"],["click",["button#consent_wall_optin"]],["cookie","CONSENTMGR","c1:0%7Cc10:0%7Cc11:0%7Cc12:0%7Cc13:0%7Cc14:0%7Cc15:0%7Cc2:0%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:0%7Cc7:0%7Cc8:1%7Cc9:0%7Cconsent:true%7Cts:$now$","","","domain","1und1.de"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["button.fc-primary-button"],"","1000"],["click",["a.cmptxt_btn_no"],"","1000"],["cookie","cookieConsent","%5B%7B%22name%22%3A%22essenziell%22%2C%22value%22%3A%22on%22%7D%2C%7B%22name%22%3A%22komfort%22%2C%22value%22%3A%22on%22%7D%2C%7B%22name%22%3A%22statistik%22%2C%22value%22%3A%22off%22%7D%2C%7B%22name%22%3A%22speichern%22%2C%22value%22%3A%22on%22%7D%5D"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","accept","20240307"],["cookie","preference","\"necessary,preferences\""],["click",["#notice button[title^=\"ACCEPT\"i]"],"","1000"],["click",["#notice button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","gdpr-consent","eyJnZHByQ29uc2VudCI6dHJ1ZSwiYWNjZXB0QW5hbHl0aWNzIjpmYWxzZX0%3D.2E%2Fad7KO%2BBCTIdGO5NrEBzs4AewsGSs%2BOSs7w88rg7o","","","reload","1"],["click",["button[title=\"Agree\"]"],"","1500"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","BRENGER_CM","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\"}"],["cookie","CookieConsent","{\"necessary\":1,\"statistics\":0,\"marketing\":0}","","","reload","1"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["local","cookieConsent","{\"optional\":[{\"id\":\"google\",\"accepted\":false}]}"],["click",["button[data-cookiefirst-action=\"accept\"]"],"","1000"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button#ensRejectAll"],"","1500"],["click",["button.btn.customize"],"","800"],["click",["button.confirm-button"],"","1200"],["click",["button.reject-btn"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","cookie_accepted","{\"security\":true}"],["cookie","consent_functional","DENY","",""],["cookie","consent_marketing","DENY","",""],["cookie","consent_technical","ALLOW","",""],["cookie","consent_version","2.8"],["click",["button[data-type=\"nothing\"]"],"","1000"],["cookie","OESP_LGPD_ACEITE","VERDADEIRO"],["cookie","cookie-agreed-version","1.0.0"],["cookie","consent","%7B%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%2C%22functional%22%3Atrue%7D"],["click",["button#button-accept-necessary"],"","1500"],["click",["button[onclick=\"SelectNone()\"]"],"","1000"],["click",["button[onclick=\"confirmAll('theme-showcase')\"]"],"","1000"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button[data-analytics-cms-event-name=\"cookies.button.alleen-noodzakelijk\"]"],"","2600"],["click",["a[data-form=\".eprivacy_optin_decline\"]"],"","1000"],["cookie","cookie_consent","{\"marketing\":false,\"functional\":true,\"statistical\":false}"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","fd_m_c_c_a_t","%22accept_only_necessary%22"],["click",[".cookie-text > .large-btn"],"","1000"],["click",[".l-cookies-notice .btn-wrapper button[data-name=\"accept-all-cookies\"]"],"","1000"],["cookie","polityka-prywatnosci-b4utxgfk","on_init","","","reload","1"],["cookie","privacy_settings","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\"}"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["button[onclick=\"wsSetAcceptedCookies(this);\"]"],"","1000"],["click",["button[title=\"Concordar\"]"],"","1000"],["click",["div#consent_prompt_decline_submit"],"","1000"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["click",["button.env-button--primary"],"","1000"],["click",["button#js-ssmp-clrButtonLabel"],"","1000"],["click",[".modal.in .modal-dialog .modal-content .modal-footer button#saveGDPR"],"","2000"],["cookie","consent","false"],["cookie","cookieprefs","{\"func\":false,\"perf\":false,\"trgt\":false,\"thrd\":false}"],["click",["button[aria-label=\"Continuer sans accepter\"]"],"","1000"],["cookie","cookieyes-consent","consentid:1,consent:no,action:yes,necessary:yes,functional:no,analytics:no,performance:no,advertisement:no,other:no"],["cookie","gdprconsent","{basic:true,useful:false,analytics:false,marketing:false}"],["cookie","cookiesConsent","{\"marketing\":false,\"analytic\":false,\"preferences\":false}","","","reload","1"],["cookie","cookiesjsr","{\"functional\":true,\"recaptcha\":true,\"video\":true}"],["click",["button#c-s-bn"],"","1000"],["click",["button.cc-btn.save"],"","1000"],["click",["button[aria-label=\"Accept all\"]"],"","1000"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","allowedCookies","technical"],["cookie","cookie_consent_consent","gived"],["cookie","melindres_options","{\"required\":true,\"analytics\":false,\"advertising\":false}"],["click",["a.cc-deny"],"","1000"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a[data-tst=\"reject-additional\"]"],"","1000"],["click",["a[data-button-action=\"essential\"]"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","CookieChoicesApr2021","{\"functionality\":false,\"anonymousMeasurement\":false,\"performance\":false,\"advertising\":false}"],["click",["button.cookiebanner__buttons__deny"],"","1000"],["cookie","cb-enabled","declined"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["local","collage_public/web/CookieSettings","{\"lastModified\":1,\"functional\":false,\"analytics\":false,\"targeting\":null}"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["cookieAndReload","iabbb_cookies_preferences_set","true","",""],["cookie","iabbb_cookies_policy","%7B%22necessary%22%3Atrue%2C%22functional%22%3Afalse%2C%22performance%22%3Afalse%2C%22marketing%22%3Afalse%7D","","","domain",".bbb.org"],["click",["button[data-component-name=\"reject\"]"],"","1000"],["click",["button.fides-reject-all-button"],"","1000"],["cookie","cookie-agreed-categories","[\"mandatory\"]"],["click",[".is-open .o-cookie__overlay .o-cookie__container .o-cookie__actions .is-space-between button[data-action=\"save\"]"],"","1000"],["cookie","gdpr2","base"],["local","consentMode","{\"functionality_storage\":\"denied\",\"security_storage\":\"denied\",\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"preferences_storage\":\"denied\"}"],["cookie","cookieConsent","{\"preferences\":false,\"analytics\":false,\"marketing\":false}"],["local","cookieMonster","war schon da"],["click",["button.p-button.p-privacy-settings__accept-selected-button"],"","2500"],["click",["button.cn-decline"],"","1000"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",["button.accept-all"]],["cookie","cookieControlPrefs","[\"maps\"]"],["click",["div.tvp-covl__ab"],"","1000"],["click",["span.decline"],"","1500"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["click",["a.cookie-essentials"],"","1800"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["cookie","configuracion_cookies","true|false"],["click",["button#declineButton"],"","1000"],["click",["a.fs-cc-banner_button-2"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["click",["button#consent_wall_optout"],"","1000"],["cookie","ols_cookieconsent","disagree"],["cookie","cookie-agreed-categories","[\"technical_cookies\"]"],["cookie","COOKIE_PREF","ANL_0|PSN_0|PRTN_0"],["cookie","accepted_optional_cookies","statistics:0|marketing:0","","","reload","1"],["click",["a[aria-label=\"deny cookies\"]"],"","1000"],["cookie","tmp_eu_cookie_consent","{\"strictly_cookie\":\"1\"}","","","reload","1"],["click",["itau-cookie-consent-banner >>> button#itau-cookie-consent-banner-reject-cookies-btn"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["button.consent_agree_essential"],"","1000"],["click",["button.tarteaucitronDeny"],"","1800"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["cookie","neoCookieConsent","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","popup-cookie-alertca","viewed"],["click",["button#gdpr_consent_accept_essential_btn"],"","1000"],["cookie","cookie-consent","{\"functional\":true,\"analytics\":false,\"marketing\":false}","","","reload","1"],["click",["button#denyallcookie-btn"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["cookie","RBXcb","RBXViralAcquisition=false&RBXSource=false&GoogleAnalytics=false"],["local","cookieConsent","{\"preferences\":{\"technical\":true},\"timestamp\":1}"],["click",["button[onclick*=\"setTimeout(Didomi.setUserAgreeToAll"],"0);\"]","","1800"],["click",["button#axeptio_btn_dismiss"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["click",["a.aanvaarden.green.active"],"","1000"],["cookie","mycookies_v2","{\"statistik\":false}"],["local","ntd_storage_prefer","ntd-gdpr-basic"],["click",["span.cookie-overlay__modal__footer__decline"],"","1000"],["click",["button[onclick=\"setCOOKIENOTIFYOK()\"]"],"","1000"],["click",["button#privacy_pref_optout"],"","1000"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["button#cookie-banner-agree-all"],"","1000"],["click",["#redesignCmpWrapper > div > div > a[href^=\"https://cadenaser.com/\"]"]],["click",["a.gdpr-cookie-notice-nav-item-decline"],"","1000"],["cookie","cookie-consent-settings","{\"tracking\":false,\"marketing\":false}"],["click",[".show .modal-dialog .modal-content .modal-footer .s-cookie-transparency__btn-accept-all-and-close"],"","1000"],["click",["a[data-gtm-action=\"accept-all\"]"],"","1000"],["cookie","crgpd","UUID=1;CUSTOM_USER_ID=;USER_HAS_MADE_CHOICE=true;ANALYTICS_COOKIES=false;FUNCTIONAL_COOKIES=false;ADVERTISING_COOKIES=false"],["cookie","eupubconsent-v2","CQQt_NAQQt_NAAcABBENBnFgAAAAAAAAABpYJQMB3CJ8BSFDYSZ1IIskaIUXwRABxkQhAgLBAwABiBKAOIQAkCAgAABANCACAAIAMHBAAAFADIAAAAAAIAgAIAAMIAAQAABIIABAAAAAAAAQCAgAAABAAQAQgmAEAAcAgAAlgAIoAFAAAABCAACBAAAAEAAFAAEAAAAAAAAAAAAIICwABQAAjAAAAAAAABgQAAAAAAAEAAABoQAIAA4ATgD9wIVhIEQACwAKgAcAA8ACAAGQANAAeABMACkAFUAN4AegA_ACEAEcAJoAYYAygBzgDuAH6AP8AkoBfQEiAJ2AUOAtgBeYDLgGxgQYAheKgBABMAEcMgBABMAEcOADQAOAA8ANAAjgCEAP3AhWOgSAALAAqABwAEAAMgAaAA8ACYAFIAKoAYgA3gB6AD8AJoATgAwwBlADRAHOAO4AfoA_wCLAEdAJKAiwBF4CRAE7AKHAWwAvMBlgDLgIMEAAYADwA0AQrIQDgAFgBMACqAGIAN4AegBHADnAHcAP8AvoCFgEWAQYJAAwB3AMsAfuSgHgALAA4ADwAJgAUgAqgBiAEcAhYBFgCLwEiALYAXmBBgoAJAEcAJwAdwB_wFSAKyAfuBCsCF5SA-AAsACoAHAAQAAyABoADwAJgAUgAqgBiAD8AMoAaIA5wB-gEWAI6ASUAuoB7QELAIvASIAnYBQ4C2AF5gMsAZcBBgsAYAAeABkAFQAQgAkABsAEcAKQAdwBRQCmgF2AMIAZwA04B1QD2gIFAQsAtgBj4DYwICgQwA.YAAAAAAAAAAA","","","domain",".max.com","reload","1"],["cookie","bt_privacy_consent","Agreed_Necessary"],["local","consent_preferences","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["local","cookieConsents","{\"required\":true,\"linkedin\":true,\"googleAnalytics\":false,\"googleAdsense\":false,\"facebook\":false,\"comfort\":false,\"personalization\":false}"],["cookie","Oru-accept-cookies","oru-denied","","","reload","1"],["local","hasConsented","{\"hasConsented\":true,\"timestamp\":1}"],["cookieAndReload","cookieconsent_status","allow","",""],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["pie-cookie-banner >>> [data-test-id=\"actions-manage-prefs\"]","pie-cookie-banner >>> #functional >>> .c-switch-input","pie-cookie-banner >>> pie-modal >>> pie-button >>> button[type=\"submit\"]"],"","1000"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["stopListener","click","/isTrusted.*stopImmediatePropagation/"],["click",["body > div[id] >>> #pg-modal #pg-accept-btn"]],["cookie","fs-cc","%257B%2522id%2522%253A%2522WsCwWq4mY23eR7nPDUKlP%2522%252C%2522consents%2522%253A%257B%2522analytics%2522%253Afalse%252C%2522essential%2522%253Atrue%252C%2522marketing%2522%253Afalse%252C%2522personalization%2522%253Atrue%252C%2522uncategorized%2522%253Afalse%257D%257D","1year"],["cookie","cookieConsent","{\"session\":false,\"persistent\":false,\"preference\":false}"],["local","consentStateKey1","{\"necessary\":true,\"analytics\":false,\"preferences\":false,\"marketing\":false}"],["cookie","saved_cmp_consent_v1","1801278498090","","","domain",".transfernow.net"],["cookie","saved_cmp_vendors_v1","{%22paramAnalytics%22:false%2C%22paramCrisp%22:false%2C%22paramHotjar%22:false%2C%22paramAds%22:false%2C%22paramAdv%22:false}","","","domain",".transfernow.net"],["cookie","consentMode","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\"}"],["cookie","daad_cookie_consent","{\"availableCookies\":[\"google-analytics\",\"daad-chatbot\",\"sticky-alert\",\"third-party\",\"session\",\"daad-cookie-consent\"],\"acceptedCookies\":[\"daad-chatbot\",\"sticky-alert\",\"third-party\",\"session\",\"daad-cookie-consent\"],\"lastUpdated\":1}","","","reload","1"],["click",["button[data-hook=\"consent-banner-decline-all-button\""]],["cookie","consentMode","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"security_storage\":\"granted\"}"],["cookie","cookie_consent","%7B%22functionality_storage%22%3Atrue%2C%22statistics_storage%22%3Afalse%2C%22ad_storage%22%3Afalse%7D","1year","","reload","1"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["local","state/privacy/familyModeCookieConsentShown","{\"time\":$now$,\"value\":\"true\"}"],["local","state/privacy/pokiAnalytics","{\"time\":$now$,\"value\":\"false\"}"],["cookie","starter-cookie-data","hasAckowledged"],["cookie","validCookies","general"],["local","cookieConsent_1004","{\"essential\":true,\"analytics\":false,\"timestamp\":\"$currentISODate$\"}"],["local","cookie_consent","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","beforepaste"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","/keydown|keyup/","keyCode"],["stopListener","keydown","disabledEvent"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","/^(?:copy|paste)$/","undefined"],["stopListener","","mdp"],["stopOnWrite","document.onselectstart"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopListener","/contextmenu|selectstart|copy|dragstart/"],["stopOnRead","cpp_loc"],["stopOnWrite","disable_hot_keys"],["stopOnWrite","disable_copy"],["stopScript","document.onselectstart"],["stopListener","/contextmenu|select|copy/"],["stopInterval","_0x"],["stopOnRead","alert"],["removeAttribute","oncontextmenu|onselectstart","body"],["stopScript","jQuery","contextmenu"],["stopOnRead","document.onkeypress"],["removeAttribute","oncontextmenu|onselectstart|onmousedown","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["set","console.clear","undefined"],["stopListener","/contextmenu|keydown/"],["stopScript","check","debugger"],["stopTimeout","debugger"],["stopListener","/contextmenu|copy/"],["set","console.clear","noopFunc"],["stopInterval","debug"],["stopOnRead","devtoolsDetector"],["cookie","intro_popup_last_hidden_at","$currentDate$"],["stopListener","/contextmenu|keydown/","preventDefault"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeAttribute","oncontextmenu","[oncontextmenu=\"return false;\"]"],["stopListener","mouseleave"],["stopOnWrite","document.onkeydown"],["removeText","script","/contextmenu|devtool/"],["removeText","script","devtoolsDetector"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["removeAttribute","oncontextmenu|ondragstart","","complete"],["stopListener","/select|copy|contextmenu/"],["stopScript","addEventListener","ays_tooltip"],["removeText","style","::selection"],["stopOnRead","getSelection"],["stopOnWrite","clickIE4"],["set","devtoolsDetector","{}"],["removeText","style","-ms-user-select: none"],["stopListener","mousedown","","elements",".trackContainer"],["replaceArgument","String.prototype.includes","0","","condition","preview-cms"],["removeText","script","'contextmenu'"],["stopListener","/^(?:pointerdown|mousedown)$/","","elements",".js-pachete-online-internet2"],["set","document.onselectstart","null"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["set","HTMLDivElement.prototype.oncontextmenu","trueFunc"],["set","ads_enabled","true"],["stopTimeout","AdBlocker"],["local","adBlockerAlert_lastShown","$now$"],["set","detectAdBlock","noopFunc"],["removeText","script","reviveScroll","excludes","self.__next"],["local","/^fs\\./","$remove$"],["session","adp-closed","1"],["stopOnWrite","addLink"],["stopOnRead","addLink"],["stopOnRead","abde"],["stopListener","/^(?:contextmenu|copy)$/","preventDefault"],["removeAttribute","oncopy"],["stopScript","jQuery","AdBlock"],["stopOnRead","_sp_._networkListenerData"],["stopOnWrite","$adframe"],["set","samDetected","true"],["stopScript","jQuery","ads"],["set","adsAreShown","true"],["stopTimeout","innerHTML"],["stopScript","message","clickIE"],["stopScript","preventSelection"],["stopListener","mouseout","pop"],["set","webkitRequestFileSystem","undefined"],["stopTimeout","adsBlocked"],["stopTimeout","showOverlay"],["stopOnRead","document.documentElement.oncopy"],["stopListener","keydown","disable_in_input"],["stopOnRead","_sp_.mms.startMsg"],["stopInterval","height"],["stopOnRead","RL.licenseman.init"],["stopTimeout","offsetHeight"],["stopScript","jQuery","ai_adb"],["stopTimeout","adblock"],["stopOnWrite","ABD"],["removeAttribute","oncontextmenu|onmousedown|onselectstart"],["removeAttribute","oncontextmenu|onkeydown"],["removeAttribute","ondragstart|onselectstart"],["stopListener","contextmenu","a"],["stopTimeout","exit_popup","10000"],["set","adsEnabled","true"],["stopScript","onload"],["stopScript","$","offsetHeight"],["stopTimeout","noscroll","3000"],["removeAttribute","onmousemove|ondragstart|onselectstart|oncontextmenu","body"],["stopListener","/contextmenu|selectstart/"],["stopTimeout","google_jobrunner"],["stopScript","document.getElementById","adblock"],["set","window.SteadyWidgetSettings.adblockActive","false"],["set","document.ondragstart","null"],["stopTimeout","adb"],["stopScript","setTimeout","newsletterPopup"],["stopTimeout","blocker"],["stopTimeout","SignUPPopup_load","5000"],["set","document.onkeydown","noopFunc"],["stopOnRead","_0xfff1"],["stopListener","/contextmenu|mousedown/"],["stopScript","soclInit"],["stopTimeout","Zord.analytics.registerBeforeLeaveEvent","3000"],["stopScript","document.addEventListener","preventDefault"],["set","document.onkeydown","null"],["stopListener","mouseout"],["stopScript","disable_copy"],["stopListener","/keyup|keydown/","wpcc"],["set","onload","null"],["stopScript","String.prototype.charCodeAt","ai_"],["stopScript","addEventListener","keydown"],["stopInterval","clearInterval(loginReady)"],["stopOnWrite","document.body.oncopy"],["set","document.oncopy","null"],["removeAttribute","oncontextmenu|ondragstart|onselect"],["local","simple-funnel-name","$remove$"],["stopTimeout","gnt_mol_oy"],["stopScript","nocontext"],["stopOnStack","document.getElementById","nouplaod"],["removeAttribute","oncontextmenu","img[oncontextmenu=\"return false;\"]","stay"],["fastInterval","Clipboard","1000","0.001"],["stopTimeout","||null"],["stopOnStack","console.clear"],["set","DisDevTool","undefined"],["stopScript","document.getElementsByTagName","admiral"],["set","admiral","noopFunc"],["stopListener","contextmenu","[native code]"],["removeText","script","e.preventDefault();"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["session","fs.adb.dis","1"],["removeText","script","disable_show_error"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopListener","rocket-DOMContentLoaded","bind(document)"],["removeText","script","ctrlKey"],["set","ramp.addUnits","noopFunc"],["removeText","script","ab927c49cf1b"],["stopOnRead","nitroAds"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1000"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1100"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1200"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1300"],["fastTimeout","viewClickAttributeId"],["answerXhr","ads"],["set","__NEXT_DATA__.props.pageProps.adPlacements","undefined"],["stopListener","copy","clipboardData"],["removeText","script","/devtool|debugger/"],["set","confirm","noopFunc"],["removeAttribute","oncontextmenu|oncopy|oncut","[id^=\"chapter\"]","complete"],["stopListener","selectionchange",".html"],["stopCall","RegExp.prototype.test","\"contact@foxteller.com\"","abort"],["removeAttribute","oncontextmenu|oncopy|onselectstart","body","complete"],["fastInterval"],["stopTimeout","(!0)","8000"],["cookie","iAgree","1","",""],["stopListener","mousedown","function(t)"],["session","popupClosed","true"],["stopScript","document.createElement","setTimeout"],["cookie","FTR_Article_PageView","2","",""],["removeJson","data.page_content.slot_widgets"],["local","TUTORIAL_CLOSED_SNACKS_HOME","fechado"],["local","TUTORIAL_VIEWED_SNACKS_HOME","true"],["local","guest_user_banner_aon_closed","$now$"],["click",["button#b"],"","1750"],["cookie","disable_server_sso_redirect","1","1year"]],"sites":{"newatlas.com":[0],"playstationlifestyle.net":[0],"toledoblade.com":[0],"koenvandenheuvel.be":[1],"ampire.de":[2],"imkershoperzgebirge.de":[2],"esthetique-meyerbeer.com":[3],"foodker.hu":[4],"hetwkz.nl":[5],"payworks.ca":[5],"tlaciarik.sk":[5],"ecaytrade.com":[6],"rapidonline.com":[6],"3landesmuseen-braunschweig.de":[7],"sede.coruna.gal":[8],"uhb.nhs.uk":[9],"cloud.kaspersky.com":[10],"berkeleygroup.digital":[11],"cyberfolks.ro":[12],"worldpressphoto.org":[13],"wearconferences.com":[14],"kaputt.de":[15,426,427,428,429],"map.blitzortung.org":[15],"blitzortung.org":[16],"news.samsung.com":[17],"refurbished.at":[18,19,21],"refurbished.be":[18,19,21],"pathe.nl":[20,566],"meity.gov.in":[22],"blaguss.com":[23],"getunleash.io":[24],"tidningenbalans.se":[25],"bjootify.com":[26],"forgeofempires.com":[27],"tui.nl":[28],"velo-antwerpen.be":[29,30],"cesky-sport.cz":[31,33,34],"eleven-sportswear.cz":[32,33,34],"highliferoleplay.net":[35],"ibkrcampus.com":[36,37,38],"airastana.com":[39],"skihuette-oberbeuren.de":[40,41,42],"oncosur.org":[43],"flashgames.ru":[44],"gioco.it":[44],"ojogos.com.br":[44],"polarsignals.com":[45],"calvinklein.com.br":[46,47,48],"serasa.com.br":[49],"dhbbank.de":[50,163],"virginatlantic.com":[51,52,53,54,55],"hetzner.com":[56,536],"carry.pl":[57],"chatfuel.com":[58],"statik.be":[59],"youthforum.org":[59],"radicalmotorsport.com":[60],"porndoe.com":[61,62,63],"plantasjen.no":[64,68],"biano.hu":[65],"bigbank.nl":[66],"blablacar.com.br":[67],"playbalatro.com":[69],"kinky.nl":[70,72,243],"couplechallenge.com":[71],"tenvinilo-argentina.com":[73,74],"brawlstats.com":[75],"alohabrowser.app":[76],"alohabrowser.com":[76],"ohotaktiv.ru":[77],"sistemacomponentes.com.br":[78],"fletcher.nl":[79],"mayflex.com":[79],"anker.com":[80],"simsherpa.com":[81,82,86],"visti.it":[83],"croisieresendirect.com":[84],"studentapan.se":[85],"shakespeare.org.uk":[87,99],"getanchorgrid.com":[88],"aphorisma-verlag.eu":[89],"aphorisma.org":[89],"wizardshop.su":[90],"dbschenker.com":[91,92,255,360,361],"petdesk.com":[93],"byhue-official.com":[94],"ludeya.com":[94],"nisoro.com":[94],"shop.teascovery.com":[94],"tw.istayreal.com":[94],"wealthshop888.com":[94],"yvonnebennetti.com":[95],"clinicadelsudor.es":[96],"penn-elcom.com":[97],"converse.pl":[98],"mjob.si":[99,241,245],"wamba.com":[100],"cams.ashemaletube.com":[101,230],"blukit.com.br":[102],"jusbrasil.com.br":[103,825],"camra.org.uk":[104,305],"justanswer.de":[105],"mullgs.se":[106],"charleskeith.com":[107,127,128],"hutwiller.de":[108,109,110,111,401,402],"swissmilk.ch":[112],"digionline.ro":[113],"aceitessatunion.com":[114,682],"apogeeagency.com":[114],"arabesque-formation.org":[114],"campergarage.es":[114],"cometh-consulting.com":[114],"frissebips.nl":[114],"krampouz.com":[114],"ylojarvenuutiset.fi":[114],"huddle.today":[115],"zukunft-jetzt.deutsche-rentenversicherung.de":[116],"theblueschronicles.com":[117,422],"hannahgraaf.com":[118],"designmynight.com":[119],"huellendirekt.de":[120],"bouwmatron.nl":[121],"devo-veenendaal.nl":[121],"eventure.nl":[121],"thecoachingcompany.nl":[121],"carlson.fi":[122,123,126,257,258],"barnardos.org.uk":[124],"parkenflughafen.de":[125],"acb.com":[129,130,131,132],"dpp.cz":[133,135,136],"griffbereit24.de":[134],"dnb.no":[137,542],"moneyfarm.com":[138],"fizjobaza.pl":[139],"zdf-studios.com":[140,587,640],"anadibank.com":[140,587,665],"feinaactiva.gencat.cat":[141],"thegraph.com":[142],"streamily.com":[143],"portal.by.aok.de":[144],"inmobi.com":[145],"0815.at":[146],"alpine-hygiene.ch":[146],"belisse-beauty.de":[146],"calmwaters.de":[146],"drinkitnow.de":[146],"esm-computer.de":[146],"extremeaudio.de":[146],"fleurop.de":[146],"hitado.de":[146],"holzhof24.de":[146],"leiternprofi24.de":[146],"opencycle.com":[146],"stuhl24-shop.de":[146],"vita-world24.de":[146],"w6-wertarbeit.de":[146],"grillrost.com":[147],"ford.fi":[148],"ford.gr":[148],"ford.it":[148],"hume.ai":[149],"niezawodny.pl":[150],"fanvue.com":[151,210],"royalenfield.com":[152],"leotrippi.com":[153],"queisser.de":[153],"endclothing.com":[154,165],"flugladen.de":[155],"aha.or.at":[156,157],"swd-darmstadt.de":[158,650],"insound.de":[159],"toysrus.ca":[160],"casellimoveis.com.br":[161],"butter.us":[162],"flamecontrol.gr":[164],"pharmahall.gr":[164],"trimel.gr":[164],"xhtab4.com":[166],"okpoznan.pl":[167,181],"web.spaggiari.eu":[168],"jobcenter-ge.de":[169,252],"opera.com":[170,171,172],"lotusantwerp.wacs.online":[173],"truphone.com":[174],"cybershoke.net":[175],"psmw.de":[176],"schoeck.com":[177],"suzuki.at":[178],"flying15.org.uk":[179],"ship.pirateship.com":[179],"shop.hicksnurseries.com":[179],"tvtv.us":[179],"stadtwerke-weilburg.de":[180],"ing.nl":[182,666],"app.erevie.pl":[183],"ilarahealth.com":[184],"ton.org":[185],"online-arzt.gtv-europe.com":[186],"secularism.org.uk":[187],"live.theworldgames.org":[188],"scheels.com":[189],"wevolver.com":[190],"avell.com.br":[191],"bibliothek.bahai.de":[192],"7745.by":[193,281,297],"elpicazo.org":[194],"cinemark.com.br":[195],"truckmall.sk":[196],"sbermarket.ru":[197],"cifas.org.uk":[198],"twenga.es":[199],"twenga.nl":[199],"jpralves.net":[200],"cuvva.com":[201],"reservations.helveticmotion.ch":[202],"deutsche-finanzagentur.de":[203],"karriere.austrocontrol.at":[204],"fantecshop.de":[205],"schoonmaakgroothandelemmen.nl":[205],"steinmetz-baldauf.de":[206,221],"mountain.com":[207],"data.lib.vt.edu":[208,209],"drum.um.edu.mt":[208,209],"assets4godot.com":[211],"bcorporation.net":[212],"kinopoisk.ru":[213],"rule34.xxx":[214,217],"infotainment.mazdahandsfree.com":[215],"buyandapply.nexus.org.uk":[216],"pga.com":[218],"sinparty.com":[219],"editorajuspodivm.com.br":[220],"barcawelt.de":[222],"calm.com":[223,224],"resolution.de":[225],"ford-busch-kirchberg.de":[226],"ford-geberzahn-koeln.de":[226],"ford-janssen-sonsbeck.de":[226],"ford-muecke-berlin.de":[226],"ford-nrw-garage-duesseldorf.de":[226],"ford-reinicke-muecheln.de":[226],"ford-schankola-dudweiler.de":[226],"ford-sg-goeppingen.de":[226],"ford-wahl-fritzlar.de":[226],"ford-wahl-siegen.de":[226],"renault-spenrath-juelich.de":[226],"piusx-college.nl":[227],"uniqueshop.gr":[228],"pickyou.ru":[229],"jovemnerd.com.br":[231],"gayhits.com":[232,278],"gaypornvideos.xxx":[232,278],"loja.paulus.com.br":[233,234],"lojaboschferramentas.com.br":[235,259,260],"aquis.eu":[236],"eramba.org":[236],"grizly.cz":[237],"mall.sk":[238,239,240],"kyoceradocumentsolutions.ch":[242,430,431],"kyoceradocumentsolutions.com.br":[242,430,431],"adidas.com.br":[244],"adidas.com.ph":[244],"adidas.com.vn":[244],"adidas.se":[244],"rededaltro.com.br":[246],"sebo.ddns.opc-asp.de":[247],"wetv.vip":[248],"ownit.se":[249],"theweathernetwork.com":[250,251,482],"forum.robsoft.nu":[253],"vilanova.cat":[254],"musicmap.info":[256],"mobilevikings.be":[261],"anynouxines.barcelona":[262],"calteixidor.cat":[262],"urbex-datenbank.ch":[263],"ghostinternational.com":[264],"sotka.fi":[265],"bzgbga.it":[266],"chiusa.eu":[266],"compact-online.de":[266,425],"eggelsberg.at":[266],"gais.eu":[266],"ris.at":[266],"selva.eu":[266],"traun.at":[266],"varna.eu":[266],"villabassa.eu":[266],"ashemaletube.com":[267],"account.samsung.com":[268],"login.ingbank.pl":[269],"cashback-cards.ch":[270],"ethiopianairlines.com":[271],"minhaconexao.com.br":[272],"zelezodum.cz":[273],"mytime.mk":[274],"valadie-immobilier.com":[275,276,277],"stagewise.io":[279],"standard.sk":[280],"posterstore.de":[282],"posterstore.no":[282],"greenbuildingadvisor.com":[283,284,285],"youcom.com.br":[286],"arcadiumlithium.com":[287],"tibber.com":[288],"mantel.com":[289],"mandarinstone.com":[290,291],"autohaus24.de":[292],"cam.start.canon":[293],"dtksoft.com":[294],"varma.fi":[295],"veeqo.com":[296],"kovopolotovary.cz":[298],"nuc.edu":[299],"xlogic.org":[300],"elliberal.cat":[301],"shopbuddies.nl":[302,303],"zoommer.ge":[304],"biographyonline.net":[305],"chinaimportal.com":[305],"datakauppa.fi":[305],"de-sjove-jokes.dk":[305],"emondo.de":[305],"equifab.es":[305],"funkypotato.com":[305,306,307],"havocpoint.it":[305],"iziconfort.com":[305],"jornaldoalgarve.pt":[305],"kelkay.com":[305],"malcorentacar.com":[305],"medical.edu.mt":[305],"ortorex.ch":[305],"raymond-weil.com":[305,509],"serramenti-milano.it":[305],"tampereenratikka.fi":[305,307,308,309],"worldairlineawards.com":[305],"wtsenergy.com":[305],"thebolditalic.com":[310],"titantvguide.com":[311],"settings.gg":[312],"chavesnamao.com.br":[313],"pechinchou.com.br":[314],"idar-oberstein.de":[315,316,317,318],"triumphtechnicalinformation.com":[319],"my-account.storage-mart.com":[320],"116.ru":[321],"74.ru":[321],"86.ru":[321],"ngs24.ru":[321],"app.bionic-reading.com":[322],"blommerscoffee.shipping-portal.com":[323],"puregoldprotein.com":[324,327,366],"beermerchants.com":[325],"revanced.app":[326],"lumieresdelaville.net":[328],"klimwinkel.nl":[329],"opentip.kaspersky.com":[330],"telemetr.io":[331],"criticalsoftware.com":[332],"zeglins.com":[333],"cuba-buddy.de":[334],"emag.berliner-woche.de":[335,337,338],"reebokwork.com":[336],"eyefitu.com":[339],"metro1.com.br":[339],"nove.fr":[339],"everest-24.pl":[340,341],"todoist.com":[342],"116117.fi":[343],"addonup.com":[344],"chessarena.gg":[345],"jmonline.com.br":[346],"datamask.app":[347],"column.com":[348],"lemwarm.com":[349],"min.io":[350],"mundwerk-rottweil.de":[351],"paapiidesign.com":[352],"printedwaste.com":[352],"archiup.com":[353],"ctol.digital":[354],"fadxploit.my.id":[355],"rig-flip.com":[356],"chipcitycookies.com":[357],"search.odin.io":[358],"posthog.com":[359],"unobike.com":[362],"mod.io":[363],"near.ai":[364],"ranobelib.me":[365],"spectrumtherapeutics.com":[366],"arkanium.serveminecraft.net":[367],"bananacraft.serveminecraft.net":[367],"mobilefuse.com":[368],"bbc.com":[369,908,909,910,911,912],"bssmvalues.com":[370],"eversports.de":[371,372],"studiofabiobiesel.com":[373],"letsverne.com":[374],"snipp.gg":[375],"bcgame.vc":[376],"nloto.ru":[377],"madeiramadeira.com.br":[378],"steamkeysglobais.com.br":[379],"omroepflevoland.nl":[380,381],"olx.com.br":[382],"evropochta.by":[383,389],"schneidewind-immobilien.de":[384],"privacy.com.br":[385],"greubelforsey.com":[386],"theroom.lol":[387],"rudderstack.com":[388],"auto24parts.com":[390,393],"litteravera.pl":[390],"cryptorank.io":[391],"granado.com.br":[392],"canonvannederland.nl":[394],"c6bank.com.br":[395],"prosciutteriasandaniele.it":[396],"boston.com":[397],"legacy.com":[397,894],"knowyourmeme.com":[397],"bassicostruzioni.it":[398],"chestnut-tree-house.org.uk":[398],"emri.nl":[398],"northeastspace.ie":[398],"stbarnabas-hospice.org.uk":[398],"weetabix.com":[398],"weetabix.no":[398],"studienwahl.de":[399,400],"limogeshabitat.fr":[403,404,405],"mylove-mylife.at":[406],"regiomolkerei.ch":[407],"puzzleyou.se":[408],"ljudmakarn.se":[409,410,411],"consordini.com":[412],"liftshare.com":[412],"sfd.pl":[412],"evroopt.by":[413],"qastack.fr":[414],"dar.nl":[415,416],"clasohlson.com":[417],"jofogas.hu":[418],"globalcitizensolutions.com":[419],"baldauf-oberstdorf.de":[420],"dach-bau.info":[420],"kornau.de":[420],"oberstdorf-buchen.de":[420],"steinbockhuette.de":[420],"umarex.com":[421],"kaup24.ee":[423,424],"actrento.com":[425],"asga.ch":[425],"aspies.de":[425],"barracred.com.br":[425],"bewusstes-zentrum.de":[425],"bklm-ahaus.de":[425],"brill-art.de":[425],"cleverpush.com":[425],"dasmagazin.de":[425],"dayspamainz.de":[425],"derhoerbuchblog.de":[425],"dg-pw.de":[425],"draisinenbahn.de":[425],"drive4brands.de":[425],"ekiwi.de":[425],"englishradar.com":[425],"epages.com":[425],"europace.de":[425],"everbloom.eu":[425],"fild.de":[425],"flaviamelissa.com.br":[425],"floristasgarcia.es":[425],"fobizz.com":[425],"gcol.de":[425],"gerdes-reisen.de":[425],"goldpreis24.de":[425],"horizonte.com":[425],"itv4.de":[425],"jadent.de":[425],"janamaenz.photography":[425],"karver-systems.com":[425],"katzenbaumdesign.de":[425],"kuechenboerse.de":[425],"lazyinvestors.de":[425],"leben-mit-ohne.de":[425],"lobetalarbeit.de":[425],"mario-kaps.de":[425],"nmmn.com":[425],"oculyze.net":[425],"olmatic.de":[425],"online.ch":[425],"patchbox.com":[425],"railwebcams.net":[425],"readyforboarding.pl":[425],"reinhardstrempel.de":[425],"reise-zikaden.de":[425],"schneelaeuferzunft.de":[425],"schuetzendepot.de":[425],"signisalc.org":[425],"stonk-market.com":[425],"tc-equipment.de":[425],"terra-natur.com":[425],"thegeekfreaks.de":[425],"thingybob.de":[425],"topblogs.de":[425],"torinostoria.com":[425],"ubisys.de":[425],"udo-lermann.de":[425],"versicherungsmakler-leistenschneider.de":[425],"vzm.de":[425],"wp-loft.de":[425],"wt-onlineakademie.de":[425],"wzl-zwickau.de":[425],"yplay.de":[425],"anna.fi":[432],"direct.travelinsurance.tescobank.com":[433,434,435,436,437,438,439,440],"valostore.fi":[441],"profire.it":[442],"restaurant-stmichael.com":[442],"plaion.com":[443],"danbolig.dk":[444],"finanzmarktwelt.de":[444],"neue.at":[444],"toyota-forklifts.se":[444],"ekstrabladet.dk":[445],"informatech.com":[446],"spv.no":[447],"1001jogos.com.br":[448,502,503],"consent.gamingbible.com":[449,450],"consent.sportbible.com":[449,450],"verfassungsschutz.de":[451],"delfi.ee":[452,453,454],"programme.conventus.de":[455],"gizmodo.com":[456,457],"open.online":[458,459],"tvpworld.com":[460,461,651],"mediamarktsaturn.com":[462],"max.com":[463,703],"nofrills.ca":[463,513],"provigo.ca":[463,513],"zehrs.ca":[463,513],"xing.com":[464],"obi.cz":[465],"gamearena.pl":[466,467],"bambaw.com":[468,469],"riksdagen.fi":[470],"deltaforce.garena.com":[471],"filehippo.jp":[472],"politiken.dk":[473],"bockscornerbrewery.com":[474],"preisjaeger.at":[475],"alehinta.fi":[476],"mediani.fi":[477],"posthaus.com.br":[478,479],"autodeler.co.no":[480,481],"autopecasonline24.pt":[480,481],"mediaguru.cz":[483],"marykay.com":[484],"smartphonehoesjes.nl":[485],"schroders.com":[486],"coolblue.de":[487],"rtlplay.be":[488],"natgeotv.com":[488],"h-f.at":[489],"thomas-krenn.com":[490],"penny-publish.blaetterkatalog.de":[491],"erfahreneladies.de":[492],"grosseladies.de":[492],"jungeladies.de":[492],"nymphomaneladies.de":[492],"justeat.it":[493,494,495],"pyszne.pl":[493,494,495,632],"telekom.com":[496],"hemmersbach.com":[497],"digisport.ro":[498],"mail.com":[498],"pricerunner.se":[498],"travelandleisure.com":[498],"wowbiz.ro":[498],"antena3.ro":[498],"roadtovr.com":[499],"sandberg.world":[500],"uswitch.com":[501],"babolat-tenis.pl":[504],"avstore.pl":[505],"meblewypoczynkowe.pl":[505],"supportart.pl":[505],"bauhaus.no":[506],"meraluna.de":[506],"protherm.sk":[506],"saunierduval.hu":[506],"saunierduval.ro":[506],"rd.nl":[507],"lanazione.it":[508],"boursobank.com":[509],"lamontagne.fr":[509],"libramemoria.com":[509],"thetelegraph.com":[510],"24ur.com":[511],"greencaffenero.pl":[512],"getdigitalradio.com":[514],"developer.android.com":[515],"registry.google":[515],"praxis.nl":[516,517],"mishcon.com":[518,629],"terviseportaal.ee":[519],"www.aok.de":[520],"meine.aok.de":[521],"copilot.microsoft.com":[522],"hopetv.de":[523],"pieceauto-discount.com":[524],"sourcepoint.rtl.de":[525],"cmp.computerbild.de":[525],"cmp.petbook.de":[525],"kosik.cz":[526],"nottinghamworld.com":[527],"mytheresa.com":[528],"douglas.de":[529],"lactostop.de":[529],"postbank.de":[529],"morenutrition.de":[530],"raiplay.it":[531],"raiplaysound.it":[531],"computerbild.de":[532],"rtl.de":[533],"krzbb.de":[534],"delladio.it":[535],"repubblica.it":[535],"redbullracing.com":[537,538],"cnews.fr":[539],"diariosur.es":[539],"elcomercio.es":[539],"eldiariomontanes.es":[539],"elle.fr":[539],"energytv.es":[539],"factoriadeficcion.com":[539],"haarlemsdagblad.nl":[539],"idealista.pt":[539],"lc.nl":[539],"leboncoin.fr":[539,612],"leidschdagblad.nl":[539],"lunion.fr":[539],"mtmad.es":[539],"notretemps.com":[539],"ondacero.es":[539],"podiumpodcast.com":[539],"rtl.lu":[539],"trailrun.es":[539],"vroomly.com":[540],"americanexpress.com":[541],"arsys.es":[543],"volunteer.digitalboost.org.uk":[544],"shipping-portal.com":[545],"csob.sk":[546],"1und1.de":[547,548],"wienerjobs.at":[549],"pogoda.com":[550],"formulatv.com":[551],"gaggenau.com":[552],"skatbank.de":[553,715],"cmp-sp.saechsische.de":[554],"cz.de":[554],"haz.de":[554],"privacy.maennersache.de":[554],"glamino.com":[555,556],"privacy.crash.net":[557],"privacy.auto-motor-und-sport.de":[558],"mobi24.es":[559],"meubelo.nl":[559,560],"morgenpost.de":[561],"credit-suisse.com":[562],"dhl.de":[562],"dunelm.com":[562],"polskieradio.pl":[562],"vinted.com":[562],"zoominfo.com":[562],"allegiantair.com":[563],"openbb.co":[564],"cmp.motorcyclenews.com":[565],"bnc.ca":[566],"engelvoelkers.com":[566],"idealista.com":[566],"infolibre.es":[566],"ing.es":[566],"stroilioro.com":[566],"zimbra.free.fr":[566],"brenger.be":[567],"miljonlotteriet.se":[568],"baseendpoint.brigitte.de":[569],"cmpv2.berliner-zeitung.de":[569],"stadtwerke-heidenheim.de":[570],"replay.lsm.lv":[571],"ltv.lsm.lv":[571],"bernistaba.lsm.lv":[571],"verl.de":[572],"fanpage.it":[573],"tescobank.com":[574],"homary.com":[575,576],"metro-tr.com":[577],"akkushop-austria.at":[578],"eavalyne.lt":[579],"solcellsel.se":[580],"huk.de":[581,582,583,584],"bienmanger.com":[585],"estadao.com.br":[586,758,930,931],"grandado.com":[588],"nordania.dk":[589],"danica.dk":[589],"lafi.fr":[590],"expertise.unimi.it":[591],"eurofirms.com":[592],"abp.nl":[593],"bw-bank.de":[594],"bebicsosz.hu":[595],"thehuddle.nl":[596],"mcnetiq.nl":[596],"dewit-elektro.nl":[596],"iclas.org":[596],"qr.finedinemenu.com":[597],"flip.bg":[598],"leirovins.be":[599],"analizy.pl":[600,601,865],"giga-hamburg.de":[602],"larca.de":[603],"spp.nextpit.com.br":[604],"otterbox.com":[605],"stoertebeker.com":[606],"kammarkollegiet.se":[607],"statestreet.com":[608],"beopen.lv":[609],"lta.org.uk":[610,611],"nljug.org":[613],"skagenfunds.is":[614],"pemacz.cz":[615],"architectes.org":[616],"pracezarohem.cz":[617],"atmoskop.cz":[617],"seduo.sk":[617],"cvonline.lt":[617],"visidarbi.lv":[617],"otsintood.ee":[617],"stabila.com":[618],"get-in-it.de":[619],"reservdelar24.se":[620,925],"reservedeler24.co.no":[620,925],"belabel.cz":[621],"uebba.com":[622],"epatitec.info":[622],"indennizzolegge210.it":[622],"ims.sm":[622],"omcmachinery.com":[622],"maestralia.com":[623],"rentingcoches.com":[623],"recaro-shop.com":[624],"mfr-lapalma.fr":[625],"nationaltrust.org.uk":[626],"esaa-eu.org":[627],"aknw.de":[627],"webkamery.online":[628],"arco-feed.cz":[628],"kartum.cz":[628],"zbrane-slany.cz":[628],"zszitomirska.info":[628],"ural.cz":[628],"whippets-dog.cz":[628],"gamersgate.com":[630],"nadeta.cz":[631],"londonpicturearchive.org.uk":[633],"atu.de":[634],"sparkasse.at":[634],"dockin.de":[635],"bbb.org":[636,637],"shop.app":[638],"wufoo.com":[639],"merkur.dk":[641],"nmhh.hu":[642],"townsmith.de":[643],"mega.io":[644],"pointomega.de":[645],"peterstaler.de":[646],"1xinternet.com":[647],"futterhaus.de":[647],"frischeparadies.de":[647],"daad.de":[648,724],"talksport.com":[649],"warnung.bund.de":[652],"pillhof.com":[653,654],"bodensee-airport.eu":[655],"shop.enesco.com":[656],"salusinv.es":[657],"skousen.dk":[658],"aaron.ai":[659],"oasisfashion.com":[660,661],"betterhomes.at":[662],"drillisch-online.de":[663],"maxxim.de":[663],"sim.de":[663],"ticket-onlineshop.com":[664],"kunsthauswien.com":[667],"korvonal.com":[668],"toyota.com.ph":[669],"itau.com.br":[670],"alemssparbank.se":[671],"wwsparbank.se":[671],"tidaholms-sparbank.se":[671],"hogsbysparbank.se":[671],"swedbank.lv":[671],"swedbank.se":[671],"ekebysparbank.se":[671],"dalsbank.se":[671],"ville-cesson.fr":[672],"kaasuvalo.fi":[673],"kaluste10.fi":[673],"ptc.eu":[674],"zappo.fr":[675],"blgwonen.nl":[676],"bookings.rnsportscentre.com":[677],"ops.alertcalifornia.org":[678],"usaa.com":[679],"vbtverhuurmakelaars.nl":[680],"metroag.de":[681],"broncoillustration.com":[682],"tsconline.es":[682],"kunterbunte-kinder.de":[682],"grafika-dtp-produkcia.sk":[682],"dosc.es":[682],"zlotaraczkalublin.pl":[682],"asapservicios.net":[682],"osteofisintegral.es":[682],"braeu-stueble.de":[682],"cecjecuador.org.ec":[682],"espaisperconviure.es":[682],"grupoisn.com":[682],"roblox.com":[683],"adultfriendfinder.com":[684],"purepeople.com":[685],"welcometothejungle.com":[686],"hfwu.de":[687],"winparts.eu":[688],"klinik-am-ring.de":[689],"epochtimes.fr":[690],"nsinternational.com":[691],"meinbildkalender.de":[692],"chilis.com":[693],"tiwag.at":[694],"online-physiotherapie.de":[695],"kmudigital.at":[696],"cadenaser.com":[697],"capristores.gr":[698],"crediteurope.ro":[699],"autoczescizielonki.pl":[700],"portalridice.cz":[701],"ubaldi.com":[702],"budgetthuis.nl":[704],"nuvomagazine.com":[705],"steirerjobs.at":[706],"oru.se":[707],"arredabook.it":[708,709],"condok.org":[708,709],"ipolska24.pl":[710,711,712,713],"abczdrowie.pl":[710,711,712,713],"kafeteria.pl":[710,711,712,713],"wakacje.pl":[710,711,712,713],"extradom.pl":[710,711,712,713],"chinskiesamochody.pl":[711,712,713],"bistro.sk":[714],"dovoba.de":[715],"dvrb.de":[715],"ems-vechte.de":[715],"fehntjer-voba.de":[715],"fs-bank.de":[715],"gladbacher-bank.de":[715],"huemmlinger-volksbank.de":[715],"landbank-horlofftal.de":[715],"mendener-bank.de":[715],"oldenburger-volksbank.de":[715],"raiba-altschweier.de":[715],"raiba-flachsmeer.de":[715],"raiba-msp.de":[715],"raiba-pfaffenhofen.dee":[715],"raiba-pfaffenwinkel.de":[715],"raiba-wallgau-kruen.de":[715],"raiffeisenbank-hiltenfingen.de":[715],"raiffeisenbank-ottenbach.de":[715],"raiffeisenbank-rosenstein.de":[715],"raiffeisenbank-wyhl.de":[715],"rb-am-kulm.de":[715],"rb-arge.de":[715],"rb-bechhofen.de":[715],"rb-biebergrund-petersberg.de":[715],"rb-eschweiler.de":[715],"rb-hessennord.de":[715],"rb-hs.de":[715],"rb-ichenhausen.de":[715],"rb-kieselbronn.de":[715],"rb-mittelschwaben.de":[715],"rb-sondelfingen.de":[715],"rb-tofk.de":[715],"rb-tuerkheim.de":[715],"rb-westeifel.de":[715],"rbkk.de":[715],"rbnl.de":[715],"rbopr.de":[715],"rbowschlag.de":[715],"rbseestermuehe.de":[715],"rbui.de":[715],"rileg.de":[715],"skb-hammah.de":[715],"sob-bank.de":[715],"sylter-bank.de":[715],"unsere-voba.de":[715],"vb-alzey-worms.de":[715],"vb-eg.de":[715],"vb-grebenhain.de":[715],"vb-hm.de":[715],"vb-isun.de":[715],"vb-merz.de":[715],"vb-mittelhessen.de":[715],"vb-senden.de":[715],"vb-westerstede.de":[715],"vbbraunlage.de":[715],"vbhalle.de":[715],"vbidr.de":[715],"vbsolling.de":[715],"vbwinsenermarsch.de":[715],"voba-rhein-erft-koeln.de":[715],"voba-schwanewede.de":[715],"voba-zuff.de":[715],"vobaeg.de":[715],"vobawhv.de":[715],"volksbank-aktiv.de":[715],"volksbank-gardelegen.de":[715],"volksbank-lindenberg.de":[715],"volksbank-mittleres-erzgebirge.de":[715],"volksbank-remseck.de":[715],"volksbank-sangerhausen.de":[715],"volksbank-trier-eifel.de":[715],"volksbank-trossingen.de":[715],"volksbankeg.de":[715],"volksbankeisenberg.de":[715],"vr-ll.de":[715],"vr-memmingen.de":[715],"vr-rheinahreifel.de":[715],"vrbank-ellwangen.de":[715],"vrbank-hessenland.de":[715],"vrbank-mittelhaardt.de":[715],"vrbank-osnordland.de":[715],"vrbank-wl.de":[715],"vrbankeg.de":[715],"vrbanking.de":[715],"vrbankmitte.de":[715],"waldeck-frankenberger-bank.de":[715],"sparda-a.de":[715],"kd-bank.de":[715],"myprivacy.dpgmediagroup.net":[716,717],"viper.patriotmemory.com":[718],"indiapost.gov.in":[719],"g4skins.com":[720],"transfernow.net":[721,722],"app.gomining.com":[723],"accursia-capital.de":[725],"fireflies.ai":[726],"auctionet.com":[727],"centralepneus.fr":[728],"maxigumi.hu":[728],"pneuleader.cz":[728],"poki.com":[729,730],"videohelper.com":[731],"silknet.com":[732],"offers-exchange.com":[733],"zonerai.com":[734],"ilovevaldinon.it":[735,736],"juegosdetiempolibre.org":[735,736],"ggeguide.com":[735,736],"sekaikomik.live":[735],"creative-chemistry.org.uk":[735],"firmwarefile.com":[735],"workhouses.org.uk":[735],"freereadnovel.online":[735,787,788,789,790,791],"ferroviando.com.br":[735,787,788,789],"kulinarnastronamocy.pl":[735,787,788,789],"guidingliterature.com":[735,737,744],"hindi-gk.com":[735,744,766,767],"oparana.com.br":[735],"neyrologos.gr":[735,736],"seikatsu-hyakka.com":[735],"upstream.to":[735,869],"koszalincity.pl":[735,746],"theghostinmymachine.com":[735],"clujust.ro":[735,737,766],"7misr4day.com":[735,744,768],"totemat.pl":[736],"qiangwaikan.com":[736,740],"the-masters-voice.com":[737,738,754,757],"songs-wayaku.com":[738,752],"famousintel.com":[738,752],"pitesti24.ro":[738,752],"winmeen.com":[738,752],"visse.com.br":[738,752],"immobiliaremia.com":[738,752],"bigdatauni.com":[738,752],"getective.com":[738,752],"drkrok.com":[738,752],"maduras.vip":[738,752],"aprendeinglessila.com":[738,752],"koalasplayground.com":[738,752],"jornaljoca.com.br":[738,752],"home.novel-gate.com":[738,752],"tritinia.com":[739,740,753],"hotpornfile.org":[740,741,742,774],"icourse163.org":[740,743,746],"statelibrary.us":[740,841],"mainframestechhelp.com":[740],"jacquieetmichel.net":[740],"ciweimao.com":[740,882],"dushu.qq.com":[740,741,743],"sdewery.me":[744,745],"cabinetexpert.ro":[744,745],"ilife97.com":[745,759],"adslink.pw":[746,751],"felizemforma.com":[746,754],"aepos.ap.gov.in":[747,748],"sportsupa.com":[747],"romet.pl":[747],"nogizaka46.com":[747],"smartkhabrinews.com":[747,754,904],"ibomma.pw":[748],"javbix.com":[748],"52bdys.com":[749],"mooc.chaoxing.com":[750],"nonesnanking.com":[751,756],"gamoneinterrupted.com":[751,756],"cyamidpulverulence530.com":[751,756],"greaseball6eventual20.com":[751,756],"audaciousdefaulthouse.com":[751,756],"un-block-voe.net":[751,756],"wormate.io":[751],"foxteller.com":[751,868,918,919,920],"voe.sx":[754,755],"coinsparty.com":[754],"sgd.de":[754],"skidrowcodex.net":[754,757],"d0000d.com":[754,777],"dooodster.com":[754,777],"ds2video.com":[754,777],"vsco.co":[754,820],"oferty.dsautomobiles.pl":[754],"rule34hentai.net":[754],"cocomanga.com":[754],"ukrainashop.com":[754],"celtadigital.com":[754],"hemas.pl":[754],"cool-etv.net":[754,782],"kpopjjang.com":[757],"abril.com.br":[758],"delfi.lt":[758],"uol.com.br":[758,822],"gazetadopovo.com.br":[758],"otempo.com.br":[758],"ofuxico.com.br":[758],"emailfake.com":[758],"grunge.com":[758],"bloomberglinea.com.br":[758],"cristoiublog.ro":[759,762],"cmg24.pl":[759],"wader.toys":[759],"clipartmax.com":[759],"planetagibi.com.br":[759,762],"planetagibiblog.com.br":[759,762],"epitesti.ro":[759,763,805],"ihbarweb.org.tr":[760],"pisr.org":[761],"giromarilia.com.br":[763],"toppremiumpro.com":[764,765],"interviewgig.com":[768],"orangespotlight.com":[769],"actvid.com":[770],"sbface.com":[770,779],"putlocker.pe":[770],"dreamlandresort.com":[771],"kijyomatome-ch.com":[772],"polskacanada.com":[773],"poplinks.idolmaster-official.jp":[775],"tercihiniyap.net":[776],"nostracasa.com.br":[776],"topperlearning.com":[778],"pawastreams.pro":[780],"webnovel.com":[781,782,783],"invado.pl":[781],"chillx.top":[784],"playerx.stream":[784],"entra.news":[785],"substack.com":[785],"likey.me":[786],"love4u.net":[792],"kickante.com.br":[793],"gaz.com.br":[794],"playertv.net":[795],"watchx.top":[796,806],"embasic.pro":[797],"aniwatch.to":[798],"megacloud.tv":[798],"rapid-cloud.co":[798],"reportergazeta.pl":[799,812,863],"odiarioonline.com.br":[799,874],"geotips.net":[799,877,878],"animefire.plus":[800],"studiestoday.com":[801],"japonhentai.com":[802,803],"dicionariocriativo.com.br":[804],"bibliacatolica.com.br":[804],"togetogebox.org":[807],"fpmmusic.com":[808],"hk01.com":[809],"hamis.romponalis.st":[810],"orange.ro":[811],"hochu.tv":[813],"kingp2p.top":[813],"oxax.tv":[813],"pokaz.me":[813],"rutv.pw":[813],"tvin.su":[813],"tvnoov.com":[814],"radarbox.com":[815],"lazyadmin.nl":[816,895],"lofi-prestige.com":[817],"soundcloudmp3.org":[818],"globe.adsbexchange.com":[819],"tvtv.ca":[819],"probuildstats.com":[819],"baseball-reference.com":[819],"basketball-reference.com":[819],"hockey-reference.com":[819],"sports-reference.com":[819],"beautycon.com":[819],"adult-tv-channels.click":[821],"infomoney.com.br":[823],"otvfoco.com.br":[823],"mixmods.com.br":[824],"ebc.com.br":[826],"flyertalk.com":[827],"med1.de":[828],"loudersound.com":[828,928],"raven-mythic.com":[829],"techkings.org":[830],"japancamerahunter.com":[831],"airlinercafe.com":[831],"webwereld.nl":[832],"portableapps.com":[833],"fordogtrainers.pl":[834,835],"lugarcerto.com.br":[836],"technologyreview.com":[837],"eater.com":[838],"mmafighting.com":[838],"sbnation.com":[838],"addons.opera.com":[839],"priberam.org":[840],"laptopmag.com":[842],"guitarworld.com":[842,928],"musicradar.com":[842,928],"smashboards.com":[843],"recantodasletras.com.br":[844],"playbill.com":[845],"pureinfotech.com":[846],"asheville.com":[847],"hedgeaccordingly.com":[848],"mdpr.jp":[849],"atribuna.com.br":[850],"diariodoiguacu.com.br":[851],"ttv.pl":[852],"tvn7.pl":[852],"tvnfabula.pl":[852],"karamellstore.com.br":[853],"strangermeetup.com":[854],"routenote.com":[855],"themosvagas.com.br":[855,874,880],"dodge-forum.eu":[856],"foreignaffairs.com":[857],"sopot.net":[858],"book.zhulang.com":[859],"tadu.com":[859],"endorfinese.com.br":[860],"full-anime.fr":[861],"critic.de":[862],"mediotejo.net":[862],"madeinbocholt.de":[862],"goodnews-magazin.de":[862],"malekal.com":[864],"webcamtaxi.com":[866],"dreamstime.com":[867],"699pic.com":[870,881],"cissamagazine.com.br":[871,872],"observatoriodocinema.uol.com.br":[873],"promobit.com.br":[875],"portalcriatividade.com.br":[876,887],"ubuntudde.com":[879],"logonews.cn":[883],"uemeds.cn":[884],"eodev.com":[885],"burlingtoncountytimes.com":[886],"citizen-times.com":[886],"coloradoan.com":[886],"columbiatribune.com":[886],"daily-jeff.com":[886],"floridatoday.com":[886],"greenvilleonline.com":[886],"hillsdale.net":[886],"htrnews.com":[886],"independentmail.com":[886],"indystar.com":[886],"lansingstatejournal.com":[886],"lcsun-news.com":[886],"monroenews.com":[886],"mpnnow.com":[886],"news-press.com":[886],"nwfdailynews.com":[886],"petoskeynews.com":[886],"pjstar.com":[886],"reporter-times.com":[886],"seacoastonline.com":[886],"southbendtribune.com":[886],"stargazette.com":[886],"statesmanjournal.com":[886],"staugustine.com":[886],"the-review.com":[886],"timesrecordnews.com":[886],"timestelegram.com":[886],"tmnews.com":[886],"tricountyindependent.com":[886],"tuscaloosanews.com":[886],"vvdailypress.com":[886],"wausaudailyherald.com":[886],"ydr.com":[886],"fantasytagtree.com":[888,889],"onlinepngtools.com":[890],"vid2faf.site":[891,892,893],"movies2watch.ru":[892],"saikaiscans.net":[896],"gdrivedescarga.com":[897],"xhvictory.com":[898],"xhwide5.com":[898],"270towin.com":[899],"mathcrave.com":[900],"thethings.com":[901,902],"wrosinski.pl":[903],"arras.io":[905],"puzzle-words.com":[906],"puzzle-lits.com":[906],"puzzle-pipes.com":[906],"puzzle-stitches.com":[906],"puzzle-sudoku.com":[906],"puzzle-bridges.com":[906],"helldivers.io":[907],"solarmagazine.nl":[913],"archon.gg":[914],"cnblogs.com":[915],"streamruby.com":[916],"astro-cric.pages.dev":[917],"tnt2-cricstreaming.pages.dev":[917],"wlo-cricstreamiing.pages.dev":[917],"blindhelp.net":[921],"loverslab.com":[922],"zalukaj.io":[923],"bangbros.com":[924],"erzsebetvaros.hu":[926],"napiszar.com":[927],"androidcentral.com":[928],"golfmonthly.com":[928],"guitarplayer.com":[928],"whatculture.com":[928],"allen.in":[929],"investidor10.com.br":[932],"streamdumpling.cyou":[933],"hd.kinopoisk.ru":[934],"www.kinopoisk.ru":[934]},"not":{}});
