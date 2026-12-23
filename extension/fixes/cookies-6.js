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
})({"fixes":[["cookie","euconsent-v2","CPt3fQAPt3fQACNAFAENDLCgAAAAAAAAACiQAAAOCgDAB-AIsAZ8A6QDBAHBAAAA.YAAAAAAAAAAA","1year"],["cookie","tracking-opt-in-status","rejected","1year"],["cookie","addtl_consent","1~","1year"],["cookie","myscript","{%22acceptance%22:true%2C%22analytics%22:false}"],["cookie","tm_cookie_setting","Analytics","","","reload","1"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","consent","%7B%22level%22%3A%5B%22necessary%22%5D%2C%22revision%22%3A0%2C%22data%22%3A%7B%22id%22%3A%22DarYF7gx7v%22%7D%2C%22rfc_cookie%22%3Atrue%7D"],["cookie","fixami.app_state","eyJzdGF0ZSI6eyJpc1RheEluY2x1ZGVkIjp0cnVlLCJpc0ZpcnN0VmlzaXQiOnRydWUsImlzQ3VzdG9tZXJTZXJ2aWNlTW9kYWxPcGVuIjpmYWxzZSwiYWNjZXB0ZWRDb29raWVzIjoiMCIsImhhc0FjY2VwdGVkQ29va2llcyI6dHJ1ZSwiaGFzQWNjZXB0ZWRNYXJrZXRpbmdDb29raWVzIjp0cnVlLCJoYXNBY2NlcHRlZFN0YXRpc3RpY3NDb29raWVzIjp0cnVlfSwidmVyc2lvbiI6MH0="],["cookie","euconsent-v2","CP2KIMAP2KIMAAHABBENAcEgAAAAAAAAAAiQAAAAAAEEoAMAARBqDQAYAAiDUKgAwABEGopABgACINQ6ADAAEQaiEAGAAIg1BIAMAARBqGQAYAAiDUAA.YAAAAAAAAAAA","1year","","domain","softonic.pl"],["cookie","cookies-consent","agree"],["click",["button[aria-label=\"close button\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["click",[".accept[onclick=\"cmpConsentWall.acceptAllCookies()\"]"],"","1000"],["cookie","gsbbanner","closed"],["cookie","CONSENTMGR","c14:1|c1:0|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c15:0|ts:1721686992938|consent:true","","","domain","eurostar.com"],["cookie","user-cookie-preferences","{%22necessary-cookies%22:true%2C%22marketing-advertising-cookies%22:false%2C%22functional-cookies%22:false%2C%22analytics-cookies%22:false}","","","domain","virgin.com"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:0%7Cc4:0%7Cts:$now$%7Cconsent:true"],["cookie","userConsent","%7B%22marketing%22%3Afalse%2C%22version%22%3A%225%22%7D","","","domain","lebenslauf.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","brandcrowd-cookie-consent","%7B%22advertisingStorage%22%3Afalse%2C%22analyticsStorage%22%3Afalse%2C%22advertisingUserData%22%3Afalse%2C%22advertisingPersonalization%22%3Afalse%7D"],["cookie","rev_cookie_consent","{%22preferences%22:false%2C%22analytics%22:false%2C%22advertising%22:false}","","","domain","revolut.com"],["cookie","FINNAIR_COOKIE_CONSENTS","W3siY29uc2VudFRleHRJZCI6ImYtY29va2llcy1hbmFseXRpY3MiLCJlZmZlY3RpdmVGcm9tIjoxNzAxNjQwODAwMDAwLCJjb25zZW50U3RhdHVzIjoiZGVjbGluZWQifSx7ImNvbnNlbnRUZXh0SWQiOiJmLWNvb2tpZXMtcGVyc29uYWxpemF0aW9uIiwiZWZmZWN0aXZlRnJvbSI6MTUyMjUzMDAwMDAwMCwiY29uc2VudFN0YXR1cyI6ImRlY2xpbmVkIn0seyJjb25zZW50VGV4dElkIjoiZi1jb29raWVzLWFkdmVydGlzaW5nIiwiZWZmZWN0aXZlRnJvbSI6MTcwODYzOTIwMDAwMCwiY29uc2VudFN0YXR1cyI6ImRlY2xpbmVkIn1d"],["cookie","FINNAIR_COOKIE_ID","l-d3a86210-7bdf-41eb-bc29-9c233e0f4c9c"],["cookie","cookieconsent","saved=1&functional=0&analytics=0&marketing=0","","","reload","1"],["cookie","nwc","!adsense=false!gajs=false!addthis=false","1year"],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","cookie_consent","%7B%22consent%22:true,%22options%22:%5B%5D%7D"],["cookie","isp_consent","{\"v\":1,\"ts\":$now$,\"f\":0,\"e\":0,\"m\":0,\"a\":0}"],["cookie","cookiesjsr","{\"base\":false,\"functional\":false,\"google_tag_ads\":false,\"recaptcha\":false,\"gtag\":false}"],["click",["xpath://div[@id=\"__next\"]/div[@class=\"Toastify\"]/following-sibling::div[1]//button[text()=\"Required only cookies\"]"]],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","_uoeCookiePrefsV4","eyJuZWNlc3NhcnkiOnRydWUsInBlcmZvcm1hbmNlIjpmYWxzZSwiYWR2ZXJ0aXNpbmciOmZhbHNlfQ=="],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["local","notifications-ls","{\"state\":{\"isCookieNotified\":true},\"version\":0}"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0003%3A1%2CSPD_BG%3A1%2CC0002%3A1%2CC0004%3A1%2CC0005%3A1","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",[".accept-all"]],["cookie","cad","$now$"],["cookie","cc","2.4"],["cookie","cp",".16.21."],["cookie","cva","W2.0"],["cookie","ubs_cookie_settings_2.0.4","0-2-1"],["cookie","_iub_cs-30166201","%7B%22timestamp%22%3A%222023-09-28T08%3A20%3A53.130Z%22%2C%22version%22%3A%221.51.0%22%2C%22purposes%22%3A%7B%221%22%3Atrue%2C%222%22%3Afalse%2C%223%22%3Atrue%2C%224%22%3Afalse%2C%225%22%3Afalse%7D%2C%22id%22%3A30166201%2C%22cons%22%3A%7B%22rand%22%3A%22e747e3%22%7D%7D"],["cookie","the_green_city","[%22preference%22%2C%22technical%22]"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"5\":false,\"6\":true}"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["click",[".iubenda-cs-customize-btn","#iubFooterBtn"]],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["click",["button[title=\"Accepter\"]"]],["cookie","eupubconsent-v2","CP4mi7gP4mi7gAcABBENAjEgAAAAAAAAACiQAAAAAAAA.YAAAAAAAAAAA"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A0%2CV2STACK42%3A0","1year"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:1%7Cc4:0%7Cts:1706835520229%7Cconsent:true"],["cookie","cookie-management-status","{\"analytics\":false,\"functional\":true,\"strictlyNecessary\":true}"],["cookie","cookie-management-preferences-set","true","",""],["cookie","cookie-management-version","1","",""],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["local","partner-cookies","{\"value\":{\"isAnalyticsCookies\":false,\"isFunctionalCookies\":true}}"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","UN_cookie_consent_v2","{\"marketing\":0,\"statistics\":0,\"personalization\":0,\"time\":1}","","","reload","1"],["click",["button[data-label=\"Weigeren\"]"],"","500"],["cookie","cc_cookie","{\"level\":[\"tecnici\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false}"],["click",["button.cookie-decline-all"],"","1800"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-cmp-ui >>> button[data-action-type=\"deny\"]"],"","1000"],["cookie","pwd-cookie-consent","0,1"],["cookie","show-cookie-banner","1","",""],["cookie","CCP","{\"publicuser\":{\"cat2\":\"off\",\"cat3\":\"off\",\"cat4\":\"off\"}}"],["cookie","consentUUID","e4fe2f39-dea0-4d85-b59e-943f634018b9_32_33_38"],["cookie","consentUUID","80144095-b83e-4810-8fa7-7f9099ca6339_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["removeClass","fn-sp","body","stay"],["local","gtagConsents","{\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_storage\":\"denied\"}"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["click",["button[title=\"Alles akzeptieren\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["span#idxrcookiesKO"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","GSK_CONSENTMGR","c1:0%7Cc2:1%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:1%7Cc7:0%7Cc8:0%7Cc9:0%7Cc10:0%7Cc11:0%7Cc12:1%7Cc13:1%7Cc14:0%7Cc15:0%7Cts:1726229678052%7Cconsent:true%7Cid:0191eb4d9db7005233a45cef34fc0406f001a06700f1c"],["click",["button#btn-gdpr-accept"],"","1500"],["set","Object.prototype.hasConsent","trueFunc"],["set","cmp_autoreject","true"],["stopTimeout","checkPURLayerMustBeShown"],["click",["custom-button[id=\"consentAccept\"]"],"","1000"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","luCookieConsent","{\"analyticsConsent\":false,\"marketingConsent\":false,\"expires\":\"1\"}"],["cookie","PRADACONSENT_V3","c1:0|c3:0|c6:0|c9:1|ts:1732678796088|consent:true|id:01936bb4433700035e746aa2453d0406f002006700995"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[title=\"SAVE AND EXIT\"]"]],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["click",[".cmp-accept"],"","2500"],["click",[".cmp-accept"],"","3500"],["click",["[data-testid=\"consent-necessary\"]"]],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["click",["div[class=\"t_cm_ec_reject_button\"]"],"","1000"],["click",["a.hi-cookie-continue-without-accepting"],"","1500"],["local","wbdLTP","687f8fa8"],["click",["a[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button[id=\"cm-acceptNone\"]"],"","1000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","cookiemanager","{\"essential\":1,\"external\":0,\"statistic\":0,\"marketing\":0}"],["click",["button[title=\"Ich bin einverstanden\"]"],"","","1000"],["cookie","cpc_en_ww","eyJhIjoxLCJtIjoxLCJ2IjoxLjl9"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button[title=\"Akzeptieren & Weiter\"]"],"","1000"],["cookie","AcceptedCookies","[\"essential\"]"],["cookie","cookie_consent","{\"functional\":true,\"analytics\":false}"],["click",["button#ensRejectAll"],"","1500"],["click",["button[aria-label=\"Accept functional cookies only\"]"],"","1000"],["cookie","tf_respondent_cc","{\"groups\":[],\"timestamp\":\"1\"}"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","klett_cookie_consent","{%22statistiken%22:false}"],["click",["button.js-deny"],"","1500"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button.cookies-modal-warning-reject-button"],"","1000"],["click",["button.cm-btn-accept"],"","1000"],["click",["button[data-testid=\"cookie-popup-reject\"]"],"","1000"],["click",["button#truste-consent-required"],"","1000"],["cookie","cookie-agreed","2","",""],["cookie","cookie-agreed-version","1.0.0"],["click",[".open_modal .modal-dialog .modal-content form .modal-header button[name=\"refuse_all\"]"],"","1000"],["click",["button[id=\"ketch-banner-button-secondary\"]"],"","1000"],["click",["label[for=\"ok\"]"],"","500"],["click",["button.payok__submit"],"","750"],["click",["input[name=\"pill-toggle-external-media\"]"],"","500"],["click",["button.p-layer__button--selection"],"","750"],["cookie","cs-cookie-banner","|essential|"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["click",["button.js-accept-cookies-button"],"","1000"],["click",["button[title=\"Jag godkänner\"]"],"","1000"],["click",["button#popin_tc_privacy_button"],"","1000"],["cookie","noticeCookie","{\"cookieNeeded\":true,\"cookiePerfomance\":true,\"cookieFunctionality\":false,\"cookieTargeted\":false,\"cookieSocial\":false}"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["button[aria-label=\"Accepter kun de nødvendige cookies\"]"],"","1000"],["click",["cookie-consent-element >>> button[aria-label=\"Accepter kun de nødvendige cookies\"]"],"","1000"],["cookie","ty-cookies","{\"necessary\":true,\"performance\":false,\"functional\":false,\"advertising\":false,\"visitor_guid\":\"1\"}"],["click",["button#hs-eu-decline-button"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookie-concent","{\"marketing\":false,\"statistics\":false}"],["click",[".logoContainer > .modalBtnAccept"],"","1000"],["click",["button.js-cookie-banner-decline-all"],"","1000"],["click",["button.cmplz-deny"],"","1000"],["cookie","_cookie-consent","{\"version\":\"1\",\"consent\":\"yes\",\"categories\":[]}"],["cookie","cookie_consent","{\"required_cookies\":\"true\",\"permanent_cookies\":\"false\",\"statistics_cookies\":\"false\",\"marketing_cookies\":\"false\"}","","","reload","1"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["cookie","cookiesConsent","{\"technical\":true,\"personalization\":false,\"analytics\":false}"],["click",["button[class=\"amgdprcookie-button -decline\"]"],"","3000"],["cookie","cookieConsent","{\"essential\":1,\"statistics\":0,\"advertisement\":0}"],["cookie","bm-cookies-settings-v2","{\"basic\":true,\"functional\":false,\"analytic\":false}"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button[data-testid=\"reject-all-cookies-button\"]"],"","1000"],["cookie","cookieConsent","{\"functional\":true,\"security\":true,\"analytics\":true,\"marketing\":false,\"personalization\":false,\"ad_personalization\":false,\"ad_user\":false}"],["click",["button#c-s-bn"],"","1000"],["click",["button#c-rall-bn"],"","1000"],["cookie","_consentik_cookie","[{\"categoriesSelected\":[]}]"],["click",["button#btn-accept-banner"],"","1000"],["click",["button[type=\"submit\"].btn--cookie-consent"],"","1000"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","elgrafico_com_ar","{\"consent\":\"ca\"}"],["cookie","cookiesjsr","{\"functional\":false,\"analytics\":false,\"comscore\":false,\"video\":true,\"cookies_publicitarias\":false}"],["click",["button.primary"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["label[for=\"privacy_pref_optout\"]"],"","800"],["click",["div#consent_prompt_submit"],"","1000"],["click",["a[onclick=\"cmp_pv.cookie.saveConsent('onlyLI');\"]"],"","1000"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["cookie","cookieConsent","{\"necessary\":\"1\",\"statistics\":\"0\",\"advertising\":\"0\"}","","","reload","1"],["click",["button.swal2-cancel"],"","1000"],["click",["button[title=\"Agree and continue\"]"],"","1000"],["click",["span.gmt_refuse"],"","1000"],["click",["a#CookieBoxSaveButton"],"","1000"],["cookie","VisitorCookieSettings","{\"functional\":true,\"advertising\":false,\"tracking\":false,\"timestamp\":1}"],["click",["button#acceptPrivacyPolicy"],"","1000"],["click",["button#consent_prompt_reject"],"","1000"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["a[role=\"button\"][data-cookie-individual]"],"","3200"],["click",["a[role=\"button\"][data-cookie-accept]"],"","3500"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["button#saveChoice"],"","1000"],["click",["button.cn-decline"],"","1000"],["click",["div.tvp-covl__ab"],"","1000"],["local","consentMode","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\"}"],["local","partner-cookies","{\"value\":{\"isAnalyticsCookies\":false,\"isFunctionalCookies\":false},\"expireIn\":1868839599999}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["cookie","cookies-agreed","{\"essential\":true,\"ad_storage\":false,\"analytics_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false,\"version\":2}"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["local","cookieSettings","\"{\\\"necessary\\\":true,\\\"functional\\\":false,\\\"performance\\\":false,\\\"targeting\\\":false}\""],["click",["button#accept-all-gdpr"],"","2800"],["cookie","_notified_","Cookies verified:"],["click",["button#consent_config"],"","600"],["click",["button#consent_saveConfig"],"","750"],["click",["button#declineButton"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["click",[".dsgvo-cookie-modal .content .dsgvo-cookie .cookie-permission--content .dsgvo-cookie--consent-manager .cookie-removal--inline-manager .cookie-consent--save .cookie-consent--save-button"],"","1000"],["cookie","cookietype","strictly_necessary"],["cookie","bp_cookiepopup","{\"performance\":0,\"targeting\":0}"],["cookie","cookie_consent","\"preferences=-1\"","","","reload","1"],["click",["a.eu-cookie-compliance-rocketship--accept-minimal.button"],"","1000"],["local","cookiefirst-consent","{\"necessary\":true,\"performance\":false,\"functional\":false,\"advertising\":false,\"timestamp\":1,\"type\":\"category\",\"version\":\"1\"}"],["click",["button#CookieInfoDialogDecline"],"","1000"],["cookie","BokioDNT","DoNotTrack"],["click",["button[data-cookiefirst-action=\"adjust\"]"],"","600"],["click",["button[data-cookiefirst-action=\"save\"]"],"","750"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["div.rgpdRefuse"],"","1000"],["click",["button.CookieModal--reject-all"],"","1000"],["cookie","cookiesjsr","{\"what_are_cookies_\":true,\"analytical_cookies\":false,\"functional\":true,\"functional_cookies\":true}"],["local","cookiePrefs","{\"cookies.notice.actioned\":true,\"cookies.marketing.accepted\":false,\"cookies.usage.accepted\":false}"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["click",["div#cookieCloseIcon"],"","1000"],["cookie","cookiebar","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"personalization_storage\":\"denied\"}"],["click",["button.button--secondary-h96aj6"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#cookie-accept"],"","1800"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["cookie","OptanonConsentInSided","C0002"],["click",["button#no_consent_btn"],"","1000"],["click",["button[aria-label=\"Nur notwendige\"]"],"","1000"],["click",["button[kind=\"purple\"]"],"","1000"],["cookie","sisu_cookie_consent","[\"necessary\"]","","","reload","1"],["cookie","cookiebanner.services.accepted","accessibility"],["cookie","cookiebanner.version","0.0.3"],["cookie","ktrack","{\"fonctionnels\":true,\"publicitaires\":false,\"statistiques\":false,\"tiers\":false}"],["click",["button#s-rall-bn"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["button[data-dismiss=\"modal\"]"],"","1500"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",[".cookie-footer > button[type=\"submit\"]"],"","1000"],["click",["button[title=\"Essential cookies only\"]"],"","1000"],["cookie","cookieSettings","1,0,0,0"],["cookie","cookie-agreed-categories","[\"essential\"]"],["click",["button#accept-selected"],"","1000"],["click",["div#ccmgt_explicit_accept"],"","1000"],["cookie","_pandectes_gdpr","eyJzdGF0dXMiOiJjdXN0b20iLCJ0aW1lc3RhbXAiOjE3NDA0MjY0MjksInByZWZlcmVuY2VzIjo2LCJpZCI6IjY3YmNjY2JkYTNmMTg5MGNkMGQ1Mjk2YyJ9","1year"],["click",["button[data-trk-consent=\"J'accepte les cookies\"]"],"","1000"],["click",[".show.modal .modal-dialog .modal-content .modal-body button[onclick=\"wsConsentReject();\"]"],"","1000"],["click",["div.t_cm_ec_reject_button"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["click",["button.gdpr-accept-all-btn"],"","1000"],["cookie","Tingstad.CookieConsent","StrictlyNecessary","","","reload","1"],["click",["input[value=\"I agree\"]"],"","1000"],["click",[".yn-cookies--show .yn-cookies__inner .yn-cookies__page--visible .yn-cookies__footer #yn-cookies__deny-all"],"","1000"],["click",["button.js-save-all-cookies"],"","2600"],["click",["input#popup_ok"],"","1000"],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["local","hasConsented","{\"hasConsented\":true,\"timestamp\":1}"],["cookieAndReload","cookieconsent_status","allow","",""],["click",["input[onclick=\"choseSelected()\"]"],"","1000"],["click",["a#alcaCookieKo"],"","1000"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookieAndReload","cookies_confirm","true"],["cookieAndReload","CookiesControl","{\"necessary\":true,\"performance\":false}"],["cookie","_scw_rgpd_functional","true","",""],["click",["button.cta-size-big.cta-outline"]],["cookie","cookie-consent-v2","{\"necessary\":true,\"analytical\":false,\"marketing\":false,\"functional\":true}","1year"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","consent_status","analytics:false,personalization:false,marketing:false,necessary:true"],["local","cookie_bar","manually closed"],["cookieAndReload","cookie-preferences","{\"functionality\":false,\"advertising\":false,\"analytics\":false,\"socialMedia\":false,\"lastUpdated\":\"1\"}"],["cookie","cst_consent_version","c7aa0590f5ea2eeb3474ac21e9bc9e3f71cc3d51","","","reload","1"],["local","cookieSettings","{\"settings\":{\"essential\":true,\"analytics\":false},\"timestamp\":$now$}"],["cookie","cookie_preferences","{\"marketing\":false,\"technical\":false}"],["click",["div.secondary"],"","1000"],["local","brawl360-consent","{\"necessary\":true,\"analytics\":false,\"advertising\":false,\"functional\":false}"],["local","brawl360-consent-timestamp","$now$"],["cookie","DDM2_cookie_management","{\"statistics\":0,\"comfort\":0,\"version\":3}"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["[role=\"button\"][class*=\"366\"]"]],["click",["button.ccc-accept-button"]],["cookie","{ConsentChecked","\"userHasSetCookies\":true,\"functionalityCookies\":false,\"statisticCookies\":false,\"marketingCookies\":false}"],["click",[".message-component button[aria-label=\"Reject\"]"]],["click",[".js-cookie-accept-all-button > button"],"","4000"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onselectstart"],["stopListener","","ctrlKey"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopTimeout","pop"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["removeAttribute","onpaste","#tr_mesaj > td > .text-input.validate\\[required\\]"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopScript","document.onselectstart"],["stopListener","","mdp"],["stopOnWrite","disable_hot_keys"],["stopScript","document.onmousedown"],["stopOnRead","document.ondragstart"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopScript","document.addEventListener","document.onselectstart"],["stopScript","document.oncopy"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["stopListener","scroll"],["stopOnWrite","disableSelection"],["set","disableSelection","noopFunc"],["set","console.clear","undefined"],["stopListener","copy","Source"],["stopListener","copy","preventDefault"],["stopScript","document.addEventListener","contextmenu"],["set","devtoolsDetector","undefined"],["set","document.oncontextmenu","trueFunc"],["stopOnWrite","disable_keystrokes"],["stopListener","/contextmenu|keydown/"],["removeText","script","document.onselectstart"],["stopTimeout","debugger"],["stopListener","/contextmenu|copy/"],["set","console.clear","noopFunc"],["stopListener","/contextmenu|keydown/","preventDefault"],["removeCookies","kpwc"],["stopListener","mousedown","","elements",".entry-content"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","contextmenu"],["stopOnWrite","document.onkeydown"],["stopListener","contextmenu","_0x"],["removeText","script","wccp"],["removeText","script","console.clear"],["stopInterval","console.clear"],["set","forbiddenList","[]"],["stopInterval","detect"],["set","DD","trueFunc"],["removeText","script","/contextmenu|reEnable/"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["set","devtoolsDetector.launch","noopFunc"],["set","document.onmousedown","null"],["set","document.oncontextmenu","null"],["stopListener","/cut|copy|paste|contextmenu/"],["stopListener","mousedown","undefined","elements","body"],["removeText","script","/Clipboard|oncontextmenu|wpcp|keyCode/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onload|onblur"],["removeText","style","/-webkit-user-select|webkit-appearance/"],["removeText","script","oncontextmenu"],["stopWindows","layerid","1"],["removeAttribute","onkeydown|onselectstart|oncontextmenu","body[onkeydown*=\"__cfRLUnblockHandlers\"]","complete"],["removeText","script",".preventDefault()","includes","contextmenu"],["removeText","script","'contextmenu'"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["set","killads","true"],["session","adblock_modal_dismissed","true"],["local","adBlockerAlert_lastShown","$now$"],["session","BT_AM_SOFTWALL_DISMISSED","{\"element\":\"continue-to-site\"}"],["removeText","script","reviveScroll","excludes","self.__next"],["set","nebula.session.flags.adblock","undefined"],["stopOnWrite","adBlockDetected"],["stopScript","document.getElementById","ad-blocker"],["stopScript","jQuery","tweaker"],["set","adblock","false"],["stopTimeout","()","4000"],["stopScript","document.getElementById","block"],["stopOnWrite","loadOutbrain"],["stopOnRead","intsFequencyCap"],["stopTimeout","bioEp.showPopup"],["stopTimeout","adsBlocked"],["stopListener","/^(?:keyup|keydown)$/"],["removeText","script","/wccp|contextmenu/"],["removeText","style","/wccp|user-select/"],["stopOnRead","can_i_run_ads"],["set","hideBannerBlockedMessage","true"],["stopOnRead","_sp_.mms.startMsg"],["set","blurred","false"],["stopScript","jQuery","ai_adb"],["stopOnWrite","ABD"],["stopOnRead","adBlockDetected"],["stopTimeout","vSiteRefresher"],["answerXhr","googlesyndication"],["stopOnRead","locdau"],["stopTimeout","show"],["stopTimeout","adsbygoogle","5000"],["stopListener","/contextmenu|selectstart/"],["stopScript","onload","contextmenu"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopScript","document.getElementById","adblockerdetected"],["stopScript","$","btoa"],["removeAttribute","oncontextmenu|onselectstart"],["stopListener","/^(?:contextmenu|copy|keydown|mousedown)$/"],["stopOnRead","disable_hot_keys"],["stopOnRead","nd_shtml"],["set","mps._queue.abdetect","null"],["stopTimeout","myModal","3000"],["stopOnWrite","onload"],["set","document.onkeydown","null"],["stopListener","mouseout"],["stopScript","disable_copy"],["stopScript","disable_hot_keys"],["stopOnWrite","disable_ext_code"],["stopListener","/^(?:contextmenu|dragstart|selectstart)$/"],["stopOnRead","carbonLoaded"],["stopOnRead","initAdBlockerPanel"],["stopScript","$","/getScript|error:/"],["removeAttribute","oncontextmenu|onkeydown|onselectstart","body"],["stopOnRead","b2a"],["stopScript","document.getElementById","isMoz"],["set","document.onkeypress","null"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopScript","document.onselectstart","disableselect"],["stopListener","DOMContentLoaded","rprw"],["local","rprw","$remove$"],["stopScript","jQuery","stopPropagation"],["set","lepopup_abd_enabled",""],["stopScript","document.addEventListener","onkeydown"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopTimeout","length","3000"],["set","disableSelection","undefined"],["stopOnRead","wccp_pro_iscontenteditable"],["stopListener","/contextmenu|mousedown/","return\"undefined\""],["answerFetch","ads"],["set","document.oncontextmenu","true"],["stopTimeout","||null"],["stopOnStack","console.clear"],["set","DisDevTool","undefined"],["stopOnRead","googletag"],["stopScript","document.createElement","admiral"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["set","mtGlobal.disabledAds","true"],["stopTimeout","pleaseSupportUs"],["removeText","script","XF"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopInterval","devtoolsDetector"],["set","ramp.addUnits","noopFunc"],["stopTimeout","adsbygoogle","2000"],["removeText","script","ab927c49cf1b"],["set","forbidDebug","noopFunc"],["stopInterval","getComputedStyle"],["stopListener","DOMContentLoaded","style.display"],["stopListener","visibilitychange","dispatch"],["cookie","leftPanelOpen","0","",""],["stopTimeout","(!0)","8000"],["cookie","firebox_3330","1","",""],["stopListener","mousedown","function(t)"],["local","android-install-modal-skipped-until","9999999999999"],["removeText","script","userData_"],["removeText","script","as_init"],["cookie","FTR_Article_PageView","2","",""],["removeText","script","/oncontextmenu|onselectstart/"],["removeText","script","/wpcp|contextmenu/"],["stopTimeout","ad-block"],["set","ad_allowed","true"],["removeCookies","adblock_counter"],["removeText","script",".onerror"]],"sites":{"fandom.com":[0,1,2,492],"myscript.com":[3],"odido.nl":[4],"cineplex.de":[5],"nngroup.com":[5],"werder.de":[5],"mein-grundeinkommen.de":[6],"onlinestempel.ch":[7],"gereedschapcentrum.nl":[8],"softonic.pl":[9],"aonsolutions.es":[10],"walmart.ca":[11],"uphold.com":[12,60,61],"consent.ladbiblegroup.com":[13,14],"leggo.it":[15,16],"bmbf.de":[17],"eurostar.com":[18],"virgin.com":[19],"swiss.com":[20],"lebenslauf.com":[21],"obi.sk":[22],"design.com":[23],"revolut.com":[24],"finnair.com":[25,26],"cencenelec.eu":[27],"maps-norway.com":[28],"mydealz.de":[29],"dealabs.com":[29],"autonvaraosat24.fi":[30,31],"autopieseonline24.ro":[30,31],"recambioscoches.es":[30,31],"fes.de":[32],"ispazio.net":[33],"tfw.wales":[34],"docs.netbird.io":[35],"groupeonepoint.com":[36],"ed.ac.uk":[37],"kayzen.io":[38],"globus.ru":[39],"online.globus.ru":[39],"deutscheladies.de":[40],"orientladies.de":[40],"piercingladies.de":[40],"gameinformer.com":[41,159],"ansons.de":[42],"digi24.ro":[42,341],"emirates.com":[42],"foto-erhardt.de":[42],"nachrichten.at":[42],"peacocktv.com":[42],"pricerunner.com":[42],"purexbox.com":[42],"southwest.com":[42],"timeextension.com":[42],"eurogamer.de":[43],"empik.com":[44,45,46,47],"ubs.com":[48],"player.boom973.com":[49],"thegreencity.gr":[50],"salonydenon.cz":[51],"borncity.com":[52],"luchtvaartnieuws.nl":[52],"nzz.ch":[52],"winfuture.de":[52,95,96,97],"racingnews365.com":[52],"webtoons.com":[53],"bauhaus.se":[53],"billiger.de":[53],"saunierduval.es":[53],"awb.nl":[53],"hpdetijd.nl":[54],"mediaset.it":[55],"iltelegrafolivorno.it":[56],"euronews.com":[57,85],"brut.media":[57],"eden-park.com":[57],"franceinfo.fr":[57],"laredoute.fr":[57],"ouest-france.fr":[57,68,86,270],"pagesjaunes.fr":[57],"publicsenat.fr":[57,86],"suzuki.fr":[57],"sudouest.fr":[57],"sfchronicle.com":[58],"consent.voici.fr":[59],"lufthansa.com":[62,116],"kent.gov.uk":[63,64,65],"omroepwest.nl":[66],"rijnmond.nl":[66],"21vek.by":[67,212,213],"allocine.fr":[68],"cmp.fitbook.de":[69],"cmp.cicero.de":[69],"cmp2.bild.de":[69],"sourcepoint.wetter.de":[69],"sourcepoint.kochbar.de":[69],"vilagitasok.hu":[70],"eneco.nl":[71],"inps.it":[72],"salomon.com":[73],"shieldsgazette.com":[74],"newcastleworld.com":[74],"totallysnookered.com":[74],"wigantoday.net":[74],"srf.ch":[75],"alternate.de":[76],"pohjanmaanhyvinvointi.fi":[77,78],"home.barclays":[79],"bild.de":[80],"geo.de":[81],"tuttoandroid.net":[82],"freenet.de":[83],"wedding.pl":[84],"atresplayer.com":[85],"divinity.es":[85],"edreams.net":[85],"elconfidencial.com":[85],"engadget.com":[85],"es.ara.cat":[85],"fussballtransfers.com":[85],"gooieneemlander.nl":[85],"gva.be":[85],"lacoste.com":[85],"ladepeche.fr":[85],"lecturas.com":[85],"ledauphine.com":[85],"publico.es":[85],"radiofrance.fr":[85],"rossmann.pl":[85],"sport.es":[85],"telegraaf.nl":[85],"tradingsat.com":[85],"informacion.es":[86],"tportal.hr":[86],"gamepro.de":[86,107,108],"letemps.ch":[86],"kotimikro.fi":[86],"wliw.org":[87],"thirteen.org":[87],"sp-consent.szbz.de":[88],"bondekompaniet.no":[89],"vikingline.com":[89],"tfl.gov.uk":[89],"drklein.de":[89],"hildegardis-krankenhaus.de":[89],"tefl.com":[89],"greenstuffworld.com":[90],"salzburgerjobs.at":[91],"cmp.tvtoday.de":[92],"gsk.com":[93],"estadiodeportivo.com":[94],"tempo.com":[94],"daswetter.com":[94],"rp-online.de":[98],"cmp-sp.goettinger-tageblatt.de":[99],"reisereporter.de":[99],"lancaster.ac.uk":[100],"prada.com":[101],"create.hsbc":[102],"the-independent.com":[103],"moebel24.ch":[104,105],"insideparadeplatz.ch":[106],"verksamt.se":[109],"blog.geizhals.at":[110],"amtrak.com":[110],"centrum.sk":[110],"fnac.es":[110],"fourseasons.com":[110],"toujeo.com":[110],"yeti.com":[111],"here.com":[112,272],"prestonpublishing.pl":[113],"cnn.com":[114,491],"telenor.no":[115],"happyland.cc":[117],"xinedome.de":[117],"knipex.de":[118],"lemondeinformatique.fr":[118],"researchgate.net":[118],"telecinco.es":[118],"angelner-dampfeisenbahn.de":[119],"sp-consent.stuttgarter-nachrichten.de":[120],"pirelli.com":[121,244],"geopop.it":[122],"cmp.wetteronline.de":[123],"vierumaki.fi":[124],"airam.fi":[124],"yourvoice.westsussex.gov.uk":[125],"easyjet.com":[126],"app.trakt.tv":[127],"typeform.com":[128],"metro.it":[129],"metro.at":[129],"makro.pt":[129],"makro.pl":[129],"metro.pk":[130],"klett.de":[131],"constructa.com":[132],"akku-shop.nl":[133],"mudanzavila.es":[134],"beckhoff.com":[135],"maxi.rs":[136],"garmin.com":[137],"era.be":[138,139],"schweizerfleisch.ch":[138,139],"ki.se":[138,139,266],"cordia.fr":[140],"chipotle.com":[141],"buienradar.nl":[142,143,422],"teufel.de":[144,145],"malighting.com":[146],"lightpower.de":[146],"imu.nl":[147],"fortressgroup.nl":[147],"wel-com.nl":[147],"greencell.global":[148],"consent.nsd.se":[149],"diners.hr":[150],"squarehabitat.fr":[150],"sumissura.com":[151],"billing.oru.com":[152],"vakgarage.nl":[152],"zomaplast.cz":[152],"dabbolig.dk":[153,154],"tylko.com":[155],"exakta.se":[156],"erfurter-bahn.de":[157],"okazii.ro":[158],"kripa.it":[159],"tribexr.com":[159],"understandingsociety.ac.uk":[159],"tatararazors.com":[160],"auto.de":[161],"contentkingapp.com":[162],"comune.palermo.it":[163],"abconcerts.be":[164],"n-sport.net":[165],"stoertebeker-eph.com":[166],"allfunds.sg":[167],"dodo.fr":[168],"womex.com":[169],"landespreis-bw.de":[170],"fransdegrebber.nl":[171],"elsevier.support":[172],"werkenbijkruidvat.nl":[173],"exemplary.ai":[174],"arnold-robot.com":[174],"gerth.de":[175],"thombrowne.com":[176],"swisstph.ch":[177],"guildford.gov.uk":[178],"vendezvotrevoiture.be":[179,180],"compramostucoche.es":[179,180],"wijkopenautos.be":[179,180],"autoczescionline24.pl":[181,495],"autodielyonline24.sk":[181,495],"teile-direkt.ch":[181,495],"elgrafico.com.ar":[182],"nvinoticias.com":[183],"divadelniflora.cz":[184],"epatiteb.com":[185],"lapitagora.com":[185],"solpelotic.com":[185],"culturacattolica.it":[185],"gartenhotel-crystal.at":[186],"vsv.be":[187],"proteincompany.fi":[188],"mfr-saint-romain.fr":[189],"pilous.hu":[190],"ispop.info":[190],"sfe.cz":[190],"sprtec.info":[190],"mastrs.cz":[190],"johnmuirhealth.com":[191,192],"paruvendu.fr":[193],"lieferando.at":[194],"but.fr":[195],"breeam.nl":[196],"krakow.pl":[197],"consent-cdn.zeit.de":[198],"coway-usa.com":[199],"zeitreisen.zeit.de":[200],"bruns-grosse-groessen.de":[201],"rocket-league.com":[202],"dws.com":[203],"bosch-homecomfort.com":[204],"internetlekarna.cz":[205],"lowrider.at":[206,207],"intersport.bg":[208],"intersport.ro":[208],"hepster.com":[209],"fmk-steuer.de":[210],"brtvp.pl":[211],"belsat.eu":[211],"allegrolokalnie.pl":[214],"suince.es":[215,216],"bitbrain.com":[217],"department56.com":[218],"passes.com":[219],"car-interface.com":[220],"thematchahouse.com":[220],"le-camping.dk":[221],"orange.es":[222,223],"power.no":[224],"energinet.dk":[224],"team.blue":[225],"warehousefashion.com":[226,227],"hdt.de":[228],"henleyglobal.com":[229],"glassons.com":[230],"fbreader.org":[231],"uza.be":[232],"evac.nl":[233],"prenatal.nl":[233],"groningenairport.nl":[234],"bokio.se":[235],"roughguides.com":[236,237],"sparbankenikarlshamn.se":[238],"virserumssparbank.se":[238],"vimmerbysparbank.se":[238],"vadstenasparbank.se":[238],"sparbankensjuharad.se":[238],"sparbankenalingsas.se":[238],"sparbankenboken.se":[238],"snapphanebygdenssparbank.se":[238],"sidensjosparbank.se":[238],"swedbank.cn":[238],"swedbank.fi":[238],"falkenbergssparbank.se":[238],"homap.fr":[239],"coiffhair.com":[240],"northernpowergrid.com":[241],"signalrgb.com":[242],"snsbank.nl":[243],"pqs.app":[245],"sbab.se":[246],"aliciasuarez.net":[247],"unmardeconstelaciones.com":[247],"berevolk.com":[247],"patronatpremia.cat":[247],"ad-particles.com":[247],"aidaromero.com":[247],"anea.es":[247],"dibujos-animados.net":[247],"gestenaval.com":[247],"granibier.com":[247],"kupbilecik.pl":[248],"fh-aachen.de":[249],"syacon.com":[250],"robocoast.eu":[250],"community.tre.se":[251],"banquepopulaire.fr":[252],"chronext.de":[253],"bazarchic.com":[254],"ooekultur.at":[255],"igmetall.de":[256,257],"recettesetcabas.com":[258],"gls-group.eu":[259],"intercars.ro":[260,261],"guidepoint.com":[260],"hintertuxergletscher.at":[262],"nltraining.nl":[263],"consent.thetimes.com":[264],"vwfs.se":[265],"raffeldeals.com":[267],"stepstone.de":[268],"chillamo.com":[269],"hagengrote.de":[271],"gibson.com":[273],"cropp.com":[274,275],"novakid.pl":[276],"tingstad.com":[277],"kitsapcu.org":[278],"immohal.de":[279],"cruyff-foundation.org":[280],"tagus-eoficina.grupogimeno.com":[281],"sas.se":[282,283,284,285],"dietz-motoren.de":[286,287],"boligbeton.dk":[288],"pevgrow.com":[289],"essanews.com":[290,291,292,293],"domodi.pl":[290,291,292,293],"pysznosci.pl":[290,291,292,293],"benchmark.pl":[290,291,292,293],"nowydostawczy.pl":[291,292,293],"medikredyt.pl":[291,292,293],"cockta.eu":[294],"customuse.com":[295],"scaleway.com":[296,297],"pointcool-service.fi":[298],"brandenburgerbank.de":[299],"budenheimervb.de":[299],"donau-iller-bank.de":[299],"grafschafter-volksbank.de":[299],"hamburger-volksbank.de":[299],"hannoversche-volksbank.de":[299],"ihrziel.de":[299],"meine-vrbank.de":[299],"ostfriesische-volksbank.de":[299],"raiba-gr.de":[299],"raiba-gretha.de":[299],"raiba-idafehn.de":[299],"raiba-ndwa.de":[299],"raiba-neumarkt-opf.de":[299],"raiba-oberland.de":[299],"raiffeisenbank-bs.de":[299],"raiffeisenbank-elztal.de":[299],"rb-baunatal.de":[299],"rb-berghuelen.de":[299],"rb-frankenhardt-stimpfach.de":[299],"rb-frs.de":[299],"rb-graevenwiesbach.de":[299],"rb-lauf.de":[299],"rb-mst.de":[299],"rb-muenchen-nord.de":[299],"rbk-haag-gars.de":[299],"rbkalbe-bismark.de":[299],"rbrodenbach.de":[299],"rv-banken.de":[299],"rvb-bad-staffelstein.de":[299],"rvbankries.de":[299],"rvbfresena.de":[299],"skb-buehlertal.de":[299],"vb-brandoberndorf.de":[299],"vb-loebau-zittau.de":[299],"vbbh.de":[299],"vbbs.de":[299],"vbgeest.de":[299],"vbol.de":[299],"vbrb.de":[299],"voba-ermstal-alb.de":[299],"voba-glm.de":[299],"voba-niedergrafschaft.de":[299],"voba-rll.de":[299],"vobadhk.de":[299],"volksbank-albstadt.de":[299],"volksbank-anroechte.de":[299],"volksbank-boerde-bernburg.de":[299],"volksbank-dettenhausen.de":[299],"volksbank-filder.de":[299],"volksbank-hameln-stadthagen.de":[299],"volksbank-magdeburg.de":[299],"volksbank-muensingen.de":[299],"volksbank-neckartal.de":[299],"volksbank-nordschwarzwald.de":[299],"volksbank-raiffeisenbank-regensburg-schwandorf.de":[299],"volksbank-ulrichstein.de":[299],"volksbank-versmold.de":[299],"volksbank-wissmar.de":[299],"volksbank-wittenberg.de":[299],"vr-bank-online.de":[299],"vr-banknordeifel.de":[299],"vr-bayernmitte.de":[299],"vr-dachau.de":[299],"vr-heimatbank.de":[299],"vr-mb.de":[299],"vr-miba.de":[299],"vr-neuburg-rain.de":[299],"vrbank-in-thueringen.de":[299],"vrbank-mkb.de":[299],"vrbank-suedwestpfalz.de":[299],"vrbank-sww.de":[299],"vrbankabd.de":[299],"vrbanknord.de":[299],"vrbsw.de":[299],"vrla.de":[299],"vvrbank-krp.de":[299],"eb.de":[299],"edekabank.de":[299],"evenordbank.de":[299],"meine-bank-no.de":[299],"pax-bkc.de":[299],"psd-muenchen.de":[299],"rikstoto.no":[300],"supreme.com":[301],"lmarena.ai":[302],"sport-kessler.com":[303],"airbrush.com":[304],"jorgitoluna.com":[305],"webull.com":[306],"brawl360.com":[307,308],"dedeman.ro":[309],"1001renkaat.com":[310],"bandenleader.be":[310],"centralepneus.ch":[310],"pneuleader.sk":[310],"pneumaticileader.it":[310],"reifenleader.ch":[310],"dailygame.at":[311],"gold.ac.uk":[312],"e-jumbo.ro":[313],"cookie.bmgproductionmusic.com":[314],"shop-sks.com":[315],"cristelageorgescu.ro":[316,317,323,324,325],"wawlist.com":[316,317,328,329],"zdravenportal.eu":[316,330,345,350],"kirannewsagency.com":[316,355],"kooora4livs.com":[316],"bestjavporn.com":[316,361],"deutschaj.com":[316],"flory4all.com":[316],"geniusjw.com":[316],"ideas0419.com":[316],"velicu.eu":[316],"thailandopen.org":[316,372,373,374,375,376],"infokik.com":[316,372,373,374],"jafekri.com":[316,372,373,374],"koltry.life":[316,372,373,374,375,376],"satcesc.com":[316,347,355,378,418],"bimiacg.net":[316],"blueraindrops.com":[316,463],"indianhealthyrecipes.com":[316,328,468],"manhwahentai.me":[316],"mostrodifirenze.com":[316],"shaamtv.com":[317],"tvstreampf.xyz":[318,343],"opportunitydesk.org":[318,320],"jnews5.com":[319,333,371],"sertracen.com.pa":[319,333],"blogvisaodemercado.pt":[319,333],"formatatmak.com":[319,333],"onlineonderdelenshop.nl":[319,333],"hellokpop.com":[319,333],"neuroteam-metz.de":[319,333],"evreporter.com":[319,333],"rozbor-dila.cz":[319,333],"projektowanie-wnetrz-online.pl":[320,327],"easyayurveda.com":[320,333,440,469],"atlas-geografic.net":[321,326,327],"unikampus.net":[321],"exclusifvoyages.com":[321,343],"gamershit.altervista.org":[321],"gagetmatome.com":[321,343],"pcso-lottoresults.com":[321],"dngz.net":[321,324,488],"brownsboys.com":[322],"cyberspace.world":[322],"lendagames.com":[328],"krunkercentral.com":[328],"allcryptoz.net":[328,336],"shinbhu.net":[328,336],"shinchu.net":[328,336],"uniqueten.net":[328,336],"fraudnavi.com":[330],"terramirabilis.ro":[330,380],"claplivehdplay.ru":[330],"listatv.pl":[330],"adnan-tech.com":[330],"goalup.live":[330,331],"promotor-poz.kylos.pl":[330],"javjavhd.com":[331],"launchreliantcleaverriver.com":[332,337],"voeunbl0ck.com":[332,337],"voeunblk.com":[332,337],"agerpres.ro":[332],"sportnews.to":[334,445,456,457],"katholisches.info":[335],"roztoczanskipn.pl":[336],"economictimes.indiatimes.com":[336,415],"dzwignice.info":[336],"all3do.com":[336,357],"do0od.com":[336,357],"ufret.jp":[336,441],"daimangajiten.com":[336],"gplinks.co":[336],"kpopsea.com":[336],"espn.com":[336],"pttws.ptt.gov.tr":[338],"neobux.com":[339],"adpres.ro":[340],"economica.net":[341],"sarthaks.com":[341],"indiatimes.com":[341],"odiario.com":[341],"polsatnews.pl":[341],"novagente.pt":[341],"milenio.com":[341],"mashed.com":[341],"csid.ro":[342],"cittadinanza.biz":[342,356],"l2gamers.cl":[342,378],"world4.eu":[342,351,447,448,449],"bcs16.ro":[342],"top.howfn.com":[343],"nydailyquote.com":[343],"onlinefreecourse.net":[344],"themebanks.com":[344],"sokolow-mlp.pl":[346],"hansa-online.de":[348],"theflixertv.to":[349],"braziljournal.com":[351],"promotor.pl":[352],"aztravels.net":[352,464],"gukjenews.com":[353],"mainframegurukul.com":[353],"clasicotas.org":[353],"artsy.net":[354],"amlesson.ru":[355,363],"videobot.stream":[357],"southcloud.tv":[357],"zipcode.com.ng":[358,365],"blog.csdn.net":[359],"juejin.cn":[359],"kursnacukrzyce.pl":[360],"bongdaplus.vn":[362,392],"bphimmoi.net":[364],"jfdb.jp":[364],"loginhit.com.ng":[364],"googleapis.com.de":[364,500],"emturbovid.com":[366],"marriedbiography.com":[367],"vgembed.com":[368,384,385],"bestcam.tv":[369],"technologyreview.jp":[370],"klartext-ne.de":[377],"rds.live":[377],"nullforums.net":[377],"senpa.io":[379],"sbot.cf":[381,382],"mehoathinh2.com":[383],"astoryofmasasstruggles.com":[386],"jetv.xyz":[387,484],"stbnetu.xyz":[388],"rabbitstream.net":[388],"studyadda.com":[389,390],"bharatavani.in":[391],"mrbenne.com":[393,394,395],"hiphopa.net":[396],"weibo.com":[397],"foxaholic.com":[398,454],"cool-tv.net":[399],"dollardescent.net":[400],"kaembed.net":[401],"streamingunity.fun":[401],"bejson.com":[402],"jailbreakchangelogs.xyz":[403],"lofi-nopixel.com":[404],"lofi-onx.com":[404],"metacritic.com":[405],"forums.hfboards.com":[406],"gearside.com":[407],"mzk.starachowice.eu":[408],"kashmirobserver.net":[409],"winaero.com":[410],"intramed.net":[411],"fabricjs.com":[412],"videohelp.com":[413],"polygon.com":[414,417],"wizcase.com":[416],"tunovelaligera.com":[419,420],"zdnet.de":[421],"neowin.net":[423],"clk.ink":[424],"verpornocomic.com":[425],"nakedcapitalism.com":[426],"gamebanana.com":[427,428],"unidivers.fr":[429],"m4uhd.net":[430],"mdlinx.com":[431],"dxmaps.com":[432],"thehouseofportable.com":[433],"nonton78.com":[434],"mobiflip.de":[435],"titanic-magazin.de":[435],"der-postillon.com":[435],"perlentaucher.de":[435],"serieslyawesome.tv":[435],"wallauonline.de":[435],"masrawy.com":[436],"smokingmeatforums.com":[437],"broncoshq.com":[437,481],"as-selection.net":[438],"thegearhunt.com":[439],"rottentomatoes.com":[442],"utour.me":[443],"hentaialtadefinizione.it":[444],"khou.com":[446],"sklep-agroland.pl":[450],"cssreference.io":[451],"revistavanityfair.es":[452],"sidereel.com":[453,476],"the-scorpions.com":[455],"picallow.com":[458],"links.extralinks.casa":[459],"theasianparent.com":[459],"realpython.com":[460,461],"dongphimmoiz.com":[462],"fflogs.com":[465],"wildstarlogs.com":[465],"aberdeennews.com":[466],"alamogordonews.com":[466],"blueridgenow.com":[466],"cantonrep.com":[466],"chieftain.com":[466],"cincinnati.com":[466],"cjonline.com":[466],"commercialappeal.com":[466],"courier-journal.com":[466],"courier-tribune.com":[466],"courierpress.com":[466],"dailycomet.com":[466],"delawareonline.com":[466],"desertsun.com":[466],"devilslakejournal.com":[466],"freep.com":[466,477],"hattiesburgamerican.com":[466],"hoosiertimes.com":[466],"jconline.com":[466],"livingstondaily.com":[466],"lubbockonline.com":[466],"montgomeryadvertiser.com":[466],"palmbeachdailynews.com":[466],"pekintimes.com":[466],"pnj.com":[466],"poughkeepsiejournal.com":[466],"progress-index.com":[466],"recordnet.com":[466],"salina.com":[466],"shelbystar.com":[466],"tcpalm.com":[466],"visaliatimesdelta.com":[466],"zanesvilletimesrecorder.com":[466],"pixwox.com":[467],"shortform.com":[470],"theonegenerator.com":[471],"powerline.io":[472],"flixrave.to":[473,475],"hdtoday.so":[473,474,475],"aboutchromebooks.com":[476],"winhelponline.com":[476],"nationalreview.com":[477],"xhtotal.com":[478],"marinetraffic.com":[479],"galinos.gr":[480],"thegamer.com":[482,483],"arrax.io":[485],"tweaking4all.com":[486],"puzzle-battleships.com":[487],"puzzle-hitori.com":[487],"puzzle-shingoki.com":[487],"puzzle-aquarium.com":[487],"puzzle-kakurasu.com":[487],"puzzle-futoshiki.com":[487],"puzzle-yin-yang.com":[487],"fightful.com":[489],"unknowncheats.me":[490],"filiser.eu":[493],"tmnascommunity.eu":[494],"fanfictionero.com":[496],"theintercept.com":[497],"canuckaudiomart.com":[498],"fitandwell.com":[499],"marieclaire.com":[499],"petsradar.com":[499],"techlearning.com":[499],"tvtechnology.com":[499],"camereliveromania.ro":[501],"docs.paloaltonetworks.com":[502],"dejure.org":[503,504],"snowcrows.com":[505]},"not":{}});
