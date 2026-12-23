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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","gdpr-cookie-notice-center-loaded","","stay"],["removeClass","no-scroll","body","stay"],["removeClass","unreadable-display","","stay"],["cookieAndReload",".AspNet.Consent","no","",""],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","ARE_FUNCTIONAL_COOKIES_ACCEPTED","true","",""],["cookie","ARE_MARKETING_COOKIES_ACCEPTED","true","",""],["cookie","ARE_REQUIRED_COOKIES_ACCEPTED","true","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_Functional","0","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_MODAL_LOADED","1","",""],["cookie","AcceptAnalyticsCookies","false","",""],["cookie","AcceptFunctionalCookies","true","",""],["cookie","AcceptNonFunctionalCookies","false","",""],["cookie","AcceptedCookieCategories","1","",""],["cookie","AcceptedCookies","true","",""],["cookie","CM_BANNER","false","",""],["cookie","CP_ESSENTIAL","1","",""],["cookie","CP_PREFERENCES","1","",""],["cookie","CakeCookie[cookie_consent_eb]","1","",""],["cookieAndReload","CookieConsent","Necessary","",""],["cookie","CookieConsent","mandatory","",""],["cookie","CookieDisclaimer","1","",""],["cookieAndReload","CookiePolicyAll","1","",""],["cookie","CookiePolicyComf","no","",""],["cookie","CookiesAccept","accept","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","EASYJET_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","EASYJET_ENSIGHTEN_PRIVACY_MODAL_VIEWED","1","",""],["cookie","EASYJET_ENSIGHTEN_PRIVACY_easyJet_Marketing","0","",""],["cookie","EU_COOKIE_LAW_CONSENT","true","",""],["cookie","GBaseConsent","0","",""],["cookie","GBaseConsentToAnalytics","0","",""],["cookie","GDPR","9","",""],["cookie","GDPR_LEVEL","1","",""],["cookie","GDPR_VERSION","1","",""],["cookie","Hotjar","false","",""],["cookie","MSC_Cookiebanner","false","",""],["cookieAndReload","Niko-NikoEu#Consent","true","",""],["cookie","Niko-NikoEu#Functional","true","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","PVH_COOKIES_GDPR","Accept","",""],["cookie","PVH_COOKIES_GDPR_ANALYTICS","Reject","",""],["cookie","PVH_COOKIES_GDPR_SOCIALMEDIA","Reject","",""],["cookie","RSCOMPONENTS_ENSIGHTEN_PRIVACY_Analytics","0","",""],["cookie","RSCOMPONENTS_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","RSCOMPONENTS_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","RgpdBanner","1","",""],["cookie","TPR_Cookie_CONSENT","Reject","",""],["cookie","__cookie_consent","false","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","__prvcy","1","",""],["cookie","__toppy_consent","1","",""],["cookie","__wr_disclaimer_source","1","",""],["cookie","_coo1","1","",""],["cookie","_coo2","1","",""],["cookie","_coo3","1","",""],["cookie","_coo_seen","1","",""],["cookieAndReload","_cookieConsents","1","",""],["cookieAndReload","_gdpr","necessary","",""],["cookie","_marketing","0","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_pc","0","",""],["cookie","_performance","0","",""],["cookie","_rguCookieConsent","0","",""],["cookie","accept-cookie","no","",""],["cookie","accept-cookies","true","",""],["cookie","acceptCookies","true","",""],["cookie","acceptPrivacy","true","",""],["cookie","accept_cookies","accepted","",""],["cookie","acceptcookies","false","",""],["cookie","acceptedCookies","checked","",""],["cookieAndReload","accepted_cookies","true","",""],["cookieAndReload","acris_cookie_acc","1","",""],["cookie","adult_confirm","1","",""],["cookie","advertising-cookie-consent","denied","",""],["cookie","airTRFX_cookies","accepted","",""],["cookie","akasaairCookie","accepted","",""],["cookie","alertCookie","true","",""],["cookie","allow-cookie","1","",""],["cookie","allowAnalyticalCookies","false","",""],["cookie","allowCookie","1","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowTracking","false","",""],["cookie","allow_cookie","false","",""],["cookieAndReload","allowcookies","1","",""],["cookie","amcookie_allowed","1","",""],["cookie","amnesty-cookies","000","",""],["cookie","analyticsConsent","false","",""],["cookie","analyticsCookiesAllowed","false","",""],["cookie","atl-gdpr-consent","0010000","",""],["cookie","av-cookieConsent","false","",""],["cookieAndReload","bannerDissmissal","true","",""],["cookie","c_aceitaAnaliticos","false","",""],["cookie","c_aceitaFuncionais","false","",""],["cookie","c_aceitaNecessarios","true","",""],["cookie","c_aceitaPublicitarios","false","",""],["cookie","ce-cookie","N","",""],["cookie","cf_consent","false","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_google_analytics","deny","",""],["cookie","ckies_paypal","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","coco","00011","",""],["cookieAndReload","cok","1","",""],["cookie","configured_cookie_consents","0","",""],["cookie","confirm_cookies","1","",""],["cookie","consent","accepted","",""],["cookie","consent","functional","",""],["cookie","consent-cookie","1","",""],["cookie","consent-cookie-popup","1","",""],["cookie","consent-cookies","1","",""],["cookie","consentAll","0","",""],["cookie","consentAll","1","",""],["cookie","consent_analytics","false","",""],["cookie","consent_functional","true","",""],["cookie","consent_glassbox","false","",""],["cookie","consent_mktg","false","",""],["cookie","consent_seen","1","",""],["cookie","consent_social","false","",""],["cookie","consented","false","",""],["cookie","contentPersonalisationCookies","false","",""],["cookie","cookie-accepted","true","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-bar","no","",""],["cookieAndReload","cookie-consent","1","",""],["cookie","cookie-consent","true","",""],["cookie","cookie-functional","1","",""],["cookie","cookie-optin","true","",""],["cookieAndReload","cookie-permission","0","",""],["cookie","cookie-policy","true","",""],["cookie","cookie-preference","1","",""],["cookie","cookie-preference_renew10","1","",""],["cookie","cookie-preferences-analytics","no","",""],["cookie","cookie-preferences-marketing","no","",""],["cookie","cookie-preferences-submitted20190710","true","",""],["cookie","cookie-preferences-technical","yes","",""],["cookie","cookie-settings","reject","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieBanner","false","",""],["cookieAndReload","cookieBannerConfirmed","0","",""],["cookie","cookieBannerHidden","true","",""],["cookie","cookieConsent","necessary","",""],["cookie","cookieConsent","rejected","",""],["cookie","cookieConsentAnalyticsGranted","0","",""],["cookie","cookieConsentClosed","true","",""],["cookie","cookieConsentGranted","1","",""],["cookie","cookieConsentMarketingGranted","0","",""],["cookie","cookieConsentUserdata","0","",""],["cookie","cookieControl","true","",""],["cookie","cookieControlPrefs","essential","",""],["cookie","cookieDeclined","1","",""],["cookie","cookieHidden","true","",""],["cookie","cookieModal","false","",""],["cookie","cookieModalShown","true","",""],["cookie","cookiePolicy","4","",""],["cookie","cookiePolicy","true","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookieTechnical","1","",""],["cookie","cookieThirdParty","0","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_banner","closed","",""],["cookie","cookie_consent","1","",""],["cookieAndReload","cookie_consent","1","",""],["cookie","cookie_consent_group_technical","1","",""],["cookie","cookie_consent_level","1","",""],["cookieAndReload","cookie_gdpr","true","",""],["cookie","cookie_layer","1","",""],["cookieAndReload","cookie_pref_accept","1","",""],["cookie","cookie_pref_analytics","0","",""],["cookie","cookie_preference","functional","",""],["cookie","cookie_preferences_set","true","",""],["cookie","cookie_privacy_level","required","",""],["cookie","cookie_warning","1","",""],["cookie","cookiebanner","0","",""],["cookie","cookiebar","1","",""],["cookie","cookieconsent","no","",""],["cookie","cookieconsent","true","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookiehinweis1","1","",""],["cookieAndReload","cookiehinweisnew","2","",""],["cookie","cookiemonster-gdpr","1","",""],["cookie","cookiepolicyinfo_new","true","",""],["cookie","cookiergpdjnz","1","",""],["cookie","cookies-accepted","true","",""],["cookie","cookiesAccepted","3","",""],["cookie","cookiesAccepted","false","",""],["cookie","cookiesAccepted","true","",""],["cookie","cookiesApproved20231","true","",""],["cookie","cookiesConsent","reject","",""],["cookie","cookiesPrivacy","false","",""],["cookieAndReload","cookies_accepted","true","",""],["cookie","cookies_aceptadas","0","",""],["cookieAndReload","cookies_aceptadas","true","",""],["cookie","cookies_allowed","yes","",""],["cookie","cookies_message_bar_hidden","true","",""],["cookie","cookies_ok","true","",""],["cookie","cookiesacceptedGDPR","false","",""],["cookie","cookiesettings_status","allow","",""],["cookie","ctc_rejected","1","",""],["cookie","cvc","true","",""],["cookieAndReload","daimant_collective","accept","",""],["cookie","dbk_cookie_acceptance","declined","",""],["cookieAndReload","defra-cookie-banner-dismissed","true","",""],["cookie","disclaimer-saved","1","",""],["cookie","disclaimeragreed","true","",""],["cookie","dismissCookieBanner","true","",""],["cookie","dw_is_new_consent","true","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","essential","true","",""],["cookie","eu_cookies_acknowledged","true","",""],["cookie","ew_cookieconsent","1","",""],["cookie","ew_cookieconsent_optin_a","true","",""],["cookie","ew_cookieconsent_optin_b","true","",""],["cookie","externalVideosEnabled","true","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fp_policy","1","",""],["cookie","functionalCookies","true","",""],["cookie","ga","false","",""],["cookie","ga-disable-UA-xxxxxxxx-x","true","",""],["cookie","ga_consentement","0","",""],["cookie","gatsby-gdpr-google-tagmanager","true","",""],["cookieAndReload","gdpr-agree-cookie","1","",""],["cookie","gdpr-consent-cookie-level2","1","",""],["cookie","gdpr-consent-cookie-level3","1","",""],["cookieAndReload","gdpr_check_cookie","accepted","",""],["cookie","gdpr_dismissal","true","",""],["cookie","gls-cookie-policy","accepted","",""],["cookie","gsbbanner","0","",""],["cookie","gsbbanner","closed","",""],["cookie","handledCookieMessage","1","",""],["cookie","has_accepted_cookies","true","",""],["cookie","hide-cookie-message","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hide-generic-overlay-techhive","true","",""],["cookieAndReload","hideCookieNotification","true","",""],["cookie","hide_cookies_consent","1","",""],["cookie","hife_eu_cookie_consent","1","",""],["cookie","hs_cookieconsent","true","",""],["cookie","i_c_a","true","",""],["cookie","i_cm_a","false","",""],["cookie","i_sc_a","false","",""],["cookie","infoCookieUses","true","",""],["cookieAndReload","is_allowed_client_traking_niezbedne","1","",""],["cookie","kinemaster-cookieconstent","1","",""],["cookie","kmaCookiesCode2","0","",""],["cookie","kmaCookiesSaved","1","",""],["cookie","kscookies","true","",""],["cookieAndReload","layerCookie","true","",""],["cookie","lopd_medicion","2","",""],["cookie","luci_CC_21d2ab3d-5676-4eb9-aec5-7703f1e15058","true","",""],["cookie","luci_CC_95973f7b-6dbc-4dac-a916-ab2cf3b4af11","true","",""],["cookie","luci_gaConsent_21d2ab3d-5676-4eb9-aec5-7703f1e15058","false","",""],["cookie","luci_gaConsent_95973f7b-6dbc-4dac-a916-ab2cf3b4af11","false","",""],["cookie","mCs-chk","1","",""],["cookie","marketingCookies","false","",""],["cookie","mnd-cookie-accepted-feierstoffde-54","1","",""],["cookie","modalPolicyCookieNotAccepted","notaccepted","",""],["cookie","mos_cookie","true","",""],["cookie","moz-consent-pref","yes","",""],["cookie","msg_cookie_CEX","true","",""],["cookie","necessary","true","",""],["cookie","nhm-functional-202308","1","",""],["cookie","nhm-marketing","0","",""],["cookie","nhm-performance","0","",""],["cookie","notice_preferences","2","",""],["cookie","nov_rgpd_cookie_opt","1","",""],["cookie","ovation.v20231006.essentials","1","",""],["cookieAndReload","ovation.v20231006.essentials","1","",""],["cookie","pc234978122321234","1","",""],["cookie","performance-cookie-consent","denied","",""],["cookieAndReload","plg_cp","1","",""],["cookieAndReload","plg_system_djcookiemonster_informed","1","",""],["cookie","plosCookieConsentStatus","false","",""],["cookieAndReload","privacy-notification","1","",""],["cookieAndReload","privacy-statement-accepted","true","",""],["cookie","privacyAccepted","true","",""],["cookieAndReload","privacyCookie","1","",""],["cookieAndReload","privacyPolicyAccept","1","",""],["cookie","privacy_consent","1","",""],["cookieAndReload","privacy_policy_agreement","7","",""],["cookieAndReload","privacy_popup","true","",""],["cookie","privacy_setting","100","",""],["cookie","promptCookies","1","",""],["cookie","pum-937","true","",""],["cookie","ris_cookie_setting","1","",""],["cookieAndReload","rodo","1","",""],["cookie","set-cookie","cookieAccess","","1"],["cookie","sfConsent","denied","",""],["cookie","shb-consent-cookies","false","",""],["cookie","sscm_consent_widget","1","",""],["cookie","statisticalCookies","false","",""],["cookie","statistics","false","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","terms-accepted","true","",""],["cookieAndReload","terms_agreement_popup_agreed","true","",""],["cookie","tos_consent","allow","",""],["cookie","toutv_cookies_usage_production","1","",""],["cookie","userCookieConsent","true","",""],["cookie","user_cookie_consent","true","",""],["cookie","user_gave_consent","1","",""],["cookie","user_gave_consent_analytics","0","",""],["cookie","valCookie1","1","",""],["cookie","video","true","",""],["cookie","viewedCookieDisclaimer","true","",""],["cookie","vw_mms_hide_cookie_dialog","1","",""],["cookie","wasp-cookies-consent","false","",""],["cookie","web-cookies","2","",""],["cookie","wed_cookie_info","1","",""],["cookie","wikiwand.cookies.consent","true","",""],["cookie","wow-modal-id-1","yes","",""],["cookieAndReload","wwwbf[appi]","1","",""],["cookieAndReload","xn_cookieconsent","false","",""],["cookie","zaraz-consent","1","",""],["cookieAndReload","cookie_accepted","1"],["cookieAndReload","marketing_cookie_agree","false"],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["local","201805-policy|accepted","1"],["local","CookieConsent_v2","false"],["local","CustomCookieBannerAcceptIntent","true"],["local","SHOW_COOKIE_BANNER","no"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","accept-jove-cookie","1"],["local","acceptCookies","true"],["local","accept_cookie_policy","true"],["local","agreeToCookie","false"],["local","amu_cookie_consent","1"],["local","anitrend_analytics_consent","denied"],["local","banner","true"],["local","cn","true"],["local","connect-wallet-legal-consent","true"],["local","consentAccepted","true"],["local","consentCookie","true"],["local","consent_popup","1"],["local","cookie-consent-banner","declined"],["local","cookieAccepted","true"],["local","cookieBannerShown","true"],["local","cookieConsent","1"],["local","cookieConsent","denied"],["local","cookieConsent","false"],["local","cookieConsent","true"],["local","cookieConsentV2","1"],["local","cookieInfoDismissed","true"],["local","cookie_consent","rejected"],["local","cookies-accepted","true"],["local","cookies-agreed-sellers-external-HC","true"],["local","cookies-policy-accepted","true"],["local","cookies-preference","1"],["local","cookies-product","NO"],["local","cookies-selected","true"],["local","cookiesAcknowledged","1"],["local","cookiesConsent","1"],["local","cookies_accepted","yes"],["local","cookies_marketing_consent","false"],["local","cookies_necessary_consent","true"],["local","cookies_statistics_consent","false"],["local","dnt_message_shown","1"],["local","enableCookieBanner","false"],["local","firstVisit","false"],["local","gdpr","0"],["local","gdpr_cookie","accepted"],["local","hasAcceptedCookies","true"],["local","isAcceptCookiesNew","true"],["local","isAllowCookies","true"],["local","isCookiePoliceAccepted","1"],["local","isCookiesAccepted","true"],["local","isCookiesNotificationHidden","true"],["local","lw-accepts-cookies","true"],["local","marketingConsentAccepted","false"],["local","necessary_cookie_confirmed","true"],["local","neoCookiesAdvertisingConsent","1"],["local","neoCookiesPerformanceConsent","1"],["local","nonli_google_analytics_consent","denied"],["local","os_consent","denied"],["local","pg-accept-cookies","true"],["local","set_cookie_stat","false"],["local","set_cookie_tracking","false"],["local","should_display_cookie_banner_v2","false"],["local","showCookies","NO"],["local","sup_gdpr_cookie","accepted"],["local","terms","true"],["local","tiao:analytics-consent","denied"],["local","tracking-state-v2","deny"],["local","userDeniedCookies","1"],["local","wbdLTP","true"],["local","wbx__cookieAccepted","true"],["session","cookieConfirmed","true"],["session","cookieMessageDisagree","true"],["session","dismissedTrackingBanner","true"],["session","fa-games-consent-given","true"],["stopScript","document.createElement","admiral"],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","aktifit-che-cookie-categories","essential","",""],["cookie","dessert-italia-ita-cookie-categories","essential","",""],["cookie","gerber-che-cookie-categories","essential","",""],["cookie","jogurt-pur-che-cookie-categories","essential","",""],["cookie","kaltbach-che-cookie-categories","essential","",""],["cookie","scharfer-maxx-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-at_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-be_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-fi_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-it_cookies_consent_allowlist","0","",""],["cookie","pasticceria-quadrifoglio-ita-cookie-categories","essential","",""],["cookie","KSW-Cookie","false","",""],["cookieAndReload","c24consent","f","",""],["cookie","cookie_consent_set","1","",""],["set","realCookieBanner","{}"],["removeClass","show--consent","body","stay"],["cookie","cookiesConsent","1","",""],["cookie","cookiesPreferences","0","",""],["cookie","cookiesStatistics","0","",""],["set","xv.disclaimer.displayCookiePopup","noopFunc"],["cookie","show-cookie-banner","1","",""],["set","Didomi","noopFunc"],["removeClass","onetrust-banner-open","","stay"],["cookie","Consent","0","",""],["cookie","cookie-bar","hide","",""],["cookie","cookie-settings-social","false","",""],["cookie","cookie-settings-statistics","false","",""],["cookieAndReload","analytics_storage","denied","",""],["removeText","script","realCookieBanner"],["set","realCookieBanner","undefined"],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["local","cookieConsent","necessary"],["cookie","bdp_use_cookies","notagree","",""],["cookie","hh_cookie_consent","{\"v\":1,\"a\":false,\"m\":false,\"t\":$now$}"],["cookie","euconsent-v2","CPt3fQAPt3fQACNAFAENDLCgAAAAAAAAACiQAAAOCgDAB-AIsAZ8A6QDBAHBAAAA.YAAAAAAAAAAA","1year"],["cookie","tracking-opt-in-status","rejected","1year"],["cookie","addtl_consent","1~","1year"],["cookie","myscript","{%22acceptance%22:true%2C%22analytics%22:false}"],["cookie","tm_cookie_setting","Analytics","","","reload","1"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","consent","%7B%22level%22%3A%5B%22necessary%22%5D%2C%22revision%22%3A0%2C%22data%22%3A%7B%22id%22%3A%22DarYF7gx7v%22%7D%2C%22rfc_cookie%22%3Atrue%7D"],["cookie","fixami.app_state","eyJzdGF0ZSI6eyJpc1RheEluY2x1ZGVkIjp0cnVlLCJpc0ZpcnN0VmlzaXQiOnRydWUsImlzQ3VzdG9tZXJTZXJ2aWNlTW9kYWxPcGVuIjpmYWxzZSwiYWNjZXB0ZWRDb29raWVzIjoiMCIsImhhc0FjY2VwdGVkQ29va2llcyI6dHJ1ZSwiaGFzQWNjZXB0ZWRNYXJrZXRpbmdDb29raWVzIjp0cnVlLCJoYXNBY2NlcHRlZFN0YXRpc3RpY3NDb29raWVzIjp0cnVlfSwidmVyc2lvbiI6MH0="],["cookie","euconsent-v2","CP2KIMAP2KIMAAHABBENAcEgAAAAAAAAAAiQAAAAAAEEoAMAARBqDQAYAAiDUKgAwABEGopABgACINQ6ADAAEQaiEAGAAIg1BIAMAARBqGQAYAAiDUAA.YAAAAAAAAAAA","1year","","domain","softonic.pl"],["cookie","cookies-consent","agree"],["click",["button[aria-label=\"close button\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["click",[".accept[onclick=\"cmpConsentWall.acceptAllCookies()\"]"],"","1000"],["cookie","gsbbanner","closed"],["cookie","CONSENTMGR","c14:1|c1:0|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c15:0|ts:1721686992938|consent:true","","","domain","eurostar.com"],["cookie","user-cookie-preferences","{%22necessary-cookies%22:true%2C%22marketing-advertising-cookies%22:false%2C%22functional-cookies%22:false%2C%22analytics-cookies%22:false}","","","domain","virgin.com"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:0%7Cc4:0%7Cts:$now$%7Cconsent:true"],["cookie","userConsent","%7B%22marketing%22%3Afalse%2C%22version%22%3A%225%22%7D","","","domain","lebenslauf.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","brandcrowd-cookie-consent","%7B%22advertisingStorage%22%3Afalse%2C%22analyticsStorage%22%3Afalse%2C%22advertisingUserData%22%3Afalse%2C%22advertisingPersonalization%22%3Afalse%7D"],["cookie","rev_cookie_consent","{%22preferences%22:false%2C%22analytics%22:false%2C%22advertising%22:false}","","","domain","revolut.com"],["cookie","FINNAIR_COOKIE_CONSENTS","W3siY29uc2VudFRleHRJZCI6ImYtY29va2llcy1hbmFseXRpY3MiLCJlZmZlY3RpdmVGcm9tIjoxNzAxNjQwODAwMDAwLCJjb25zZW50U3RhdHVzIjoiZGVjbGluZWQifSx7ImNvbnNlbnRUZXh0SWQiOiJmLWNvb2tpZXMtcGVyc29uYWxpemF0aW9uIiwiZWZmZWN0aXZlRnJvbSI6MTUyMjUzMDAwMDAwMCwiY29uc2VudFN0YXR1cyI6ImRlY2xpbmVkIn0seyJjb25zZW50VGV4dElkIjoiZi1jb29raWVzLWFkdmVydGlzaW5nIiwiZWZmZWN0aXZlRnJvbSI6MTcwODYzOTIwMDAwMCwiY29uc2VudFN0YXR1cyI6ImRlY2xpbmVkIn1d"],["cookie","FINNAIR_COOKIE_ID","l-d3a86210-7bdf-41eb-bc29-9c233e0f4c9c"],["cookie","cookieconsent","saved=1&functional=0&analytics=0&marketing=0","","","reload","1"],["cookie","nwc","!adsense=false!gajs=false!addthis=false","1year"],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","cookie_consent","%7B%22consent%22:true,%22options%22:%5B%5D%7D"],["cookie","isp_consent","{\"v\":1,\"ts\":$now$,\"f\":0,\"e\":0,\"m\":0,\"a\":0}"],["cookie","cookiesjsr","{\"base\":false,\"functional\":false,\"google_tag_ads\":false,\"recaptcha\":false,\"gtag\":false}"],["click",["xpath://div[@id=\"__next\"]/div[@class=\"Toastify\"]/following-sibling::div[1]//button[text()=\"Required only cookies\"]"]],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","_uoeCookiePrefsV4","eyJuZWNlc3NhcnkiOnRydWUsInBlcmZvcm1hbmNlIjpmYWxzZSwiYWR2ZXJ0aXNpbmciOmZhbHNlfQ=="],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["local","notifications-ls","{\"state\":{\"isCookieNotified\":true},\"version\":0}"],["click",[";xpath:/html/body/div[@data-is-layer-marker]//div[@role=\"dialog\"]//button[contains(.,\"Reject all cookies\")]"]],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0003%3A1%2CSPD_BG%3A1%2CC0002%3A1%2CC0004%3A1%2CC0005%3A1","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",[".accept-all"]],["cookie","cad","$now$"],["cookie","cc","2.4"],["cookie","cp",".16.21."],["cookie","cva","W2.0"],["cookie","ubs_cookie_settings_2.0.4","0-2-1"],["cookie","_iub_cs-30166201","%7B%22timestamp%22%3A%222023-09-28T08%3A20%3A53.130Z%22%2C%22version%22%3A%221.51.0%22%2C%22purposes%22%3A%7B%221%22%3Atrue%2C%222%22%3Afalse%2C%223%22%3Atrue%2C%224%22%3Afalse%2C%225%22%3Afalse%7D%2C%22id%22%3A30166201%2C%22cons%22%3A%7B%22rand%22%3A%22e747e3%22%7D%7D"],["cookie","the_green_city","[%22preference%22%2C%22technical%22]"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"5\":false,\"6\":true}"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["click",[".iubenda-cs-customize-btn","#iubFooterBtn"]],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["click",["button[title=\"Accepter\"]"]],["cookie","eupubconsent-v2","CP4mi7gP4mi7gAcABBENAjEgAAAAAAAAACiQAAAAAAAA.YAAAAAAAAAAA"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A0%2CV2STACK42%3A0","1year"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:1%7Cc4:0%7Cts:1706835520229%7Cconsent:true"],["cookie","cookie-management-status","{\"analytics\":false,\"functional\":true,\"strictlyNecessary\":true}"],["cookie","cookie-management-preferences-set","true","",""],["cookie","cookie-management-version","1","",""],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["local","partner-cookies","{\"value\":{\"isAnalyticsCookies\":false,\"isFunctionalCookies\":true}}"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","UN_cookie_consent_v2","{\"marketing\":0,\"statistics\":0,\"personalization\":0,\"time\":1}","","","reload","1"],["click",["button[data-label=\"Weigeren\"]"],"","500"],["cookie","cc_cookie","{\"level\":[\"tecnici\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false}"],["click",["button.cookie-decline-all"],"","1800"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-cmp-ui >>> button[data-action-type=\"deny\"]"],"","1000"],["cookie","pwd-cookie-consent","0,1"],["cookie","CCP","{\"publicuser\":{\"cat2\":\"off\",\"cat3\":\"off\",\"cat4\":\"off\"}}"],["cookie","consentUUID","e4fe2f39-dea0-4d85-b59e-943f634018b9_32_33_38"],["cookie","consentUUID","80144095-b83e-4810-8fa7-7f9099ca6339_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["removeClass","fn-sp","body","stay"],["local","gtagConsents","{\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_storage\":\"denied\"}"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["click",["button[title=\"Alles akzeptieren\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["span#idxrcookiesKO"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","GSK_CONSENTMGR","c1:0%7Cc2:1%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:1%7Cc7:0%7Cc8:0%7Cc9:0%7Cc10:0%7Cc11:0%7Cc12:1%7Cc13:1%7Cc14:0%7Cc15:0%7Cts:1726229678052%7Cconsent:true%7Cid:0191eb4d9db7005233a45cef34fc0406f001a06700f1c"],["click",["button#btn-gdpr-accept"],"","1500"],["set","Object.prototype.hasConsent","trueFunc"],["set","cmp_autoreject","true"],["stopTimeout","checkPURLayerMustBeShown"],["click",["custom-button[id=\"consentAccept\"]"],"","1000"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","luCookieConsent","{\"analyticsConsent\":false,\"marketingConsent\":false,\"expires\":\"1\"}"],["cookie","PRADACONSENT_V3","c1:0|c3:0|c6:0|c9:1|ts:1732678796088|consent:true|id:01936bb4433700035e746aa2453d0406f002006700995"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[title=\"SAVE AND EXIT\"]"]],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["click",[".cmp-accept"],"","2500"],["click",[".cmp-accept"],"","3500"],["click",["[data-testid=\"consent-necessary\"]"]],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["click",["div[class=\"t_cm_ec_reject_button\"]"],"","1000"],["click",["a.hi-cookie-continue-without-accepting"],"","1500"],["local","wbdLTP","687f8fa8"],["click",["a[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button[id=\"cm-acceptNone\"]"],"","1000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","cookiemanager","{\"essential\":1,\"external\":0,\"statistic\":0,\"marketing\":0}"],["click",["button[title=\"Ich bin einverstanden\"]"],"","","1000"],["cookie","cpc_en_ww","eyJhIjoxLCJtIjoxLCJ2IjoxLjl9"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button[title=\"Akzeptieren & Weiter\"]"],"","1000"],["cookie","AcceptedCookies","[\"essential\"]"],["cookie","cookie_consent","{\"functional\":true,\"analytics\":false}"],["click",["button#ensRejectAll"],"","1500"],["click",["button[aria-label=\"Accept functional cookies only\"]"],"","1000"],["cookie","tf_respondent_cc","{\"groups\":[],\"timestamp\":\"1\"}"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","klett_cookie_consent","{%22statistiken%22:false}"],["click",["button.js-deny"],"","1500"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button.cm-btn-accept"],"","1000"],["click",["button[data-testid=\"cookie-popup-reject\"]"],"","1000"],["click",["button#truste-consent-required"],"","1000"],["cookie","cookie-agreed-version","1.0.0"],["click",[".open_modal .modal-dialog .modal-content form .modal-header button[name=\"refuse_all\"]"],"","1000"],["click",["button[id=\"ketch-banner-button-secondary\"]"],"","1000"],["click",["label[for=\"ok\"]"],"","500"],["click",["button.payok__submit"],"","750"],["click",["input[name=\"pill-toggle-external-media\"]"],"","500"],["click",["button.p-layer__button--selection"],"","750"],["cookie","cs-cookie-banner","|essential|"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["click",["button.js-accept-cookies-button"],"","1000"],["click",["button[title=\"Jag godkänner\"]"],"","1000"],["click",["button#popin_tc_privacy_button"],"","1000"],["cookie","noticeCookie","{\"cookieNeeded\":true,\"cookiePerfomance\":true,\"cookieFunctionality\":false,\"cookieTargeted\":false,\"cookieSocial\":false}"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["button[aria-label=\"Accepter kun de nødvendige cookies\"]"],"","1000"],["click",["cookie-consent-element >>> button[aria-label=\"Accepter kun de nødvendige cookies\"]"],"","1000"],["cookie","ty-cookies","{\"necessary\":true,\"performance\":false,\"functional\":false,\"advertising\":false,\"visitor_guid\":\"1\"}"],["click",["button#hs-eu-decline-button"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookie-concent","{\"marketing\":false,\"statistics\":false}"],["click",[".logoContainer > .modalBtnAccept"],"","1000"],["click",["button.js-cookie-banner-decline-all"],"","1000"],["click",["button.cmplz-deny"],"","1000"],["cookie","_cookie-consent","{\"version\":\"1\",\"consent\":\"yes\",\"categories\":[]}"],["cookie","cookie_consent","{\"required_cookies\":\"true\",\"permanent_cookies\":\"false\",\"statistics_cookies\":\"false\",\"marketing_cookies\":\"false\"}","","","reload","1"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["cookie","cookiesConsent","{\"technical\":true,\"personalization\":false,\"analytics\":false}"],["click",["button[class=\"amgdprcookie-button -decline\"]"],"","3000"],["cookie","cookieConsent","{\"essential\":1,\"statistics\":0,\"advertisement\":0}"],["cookie","bm-cookies-settings-v2","{\"basic\":true,\"functional\":false,\"analytic\":false}"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button[data-testid=\"reject-all-cookies-button\"]"],"","1000"],["cookie","cookieConsent","{\"functional\":true,\"security\":true,\"analytics\":true,\"marketing\":false,\"personalization\":false,\"ad_personalization\":false,\"ad_user\":false}"],["click",["button#c-s-bn"],"","1000"],["click",["button#c-rall-bn"],"","1000"],["cookie","_consentik_cookie","[{\"categoriesSelected\":[]}]"],["click",["button#btn-accept-banner"],"","1000"],["click",["button[type=\"submit\"].btn--cookie-consent"],"","1000"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","elgrafico_com_ar","{\"consent\":\"ca\"}"],["cookie","cookiesjsr","{\"functional\":false,\"analytics\":false,\"comscore\":false,\"video\":true,\"cookies_publicitarias\":false}"],["click",["button.primary"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["label[for=\"privacy_pref_optout\"]"],"","800"],["click",["div#consent_prompt_submit"],"","1000"],["click",["a[onclick=\"cmp_pv.cookie.saveConsent('onlyLI');\"]"],"","1000"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["cookie","cookieConsent","{\"necessary\":\"1\",\"statistics\":\"0\",\"advertising\":\"0\"}","","","reload","1"],["click",["button.swal2-cancel"],"","1000"],["click",["button[title=\"Agree and continue\"]"],"","1000"],["click",["span.gmt_refuse"],"","1000"],["click",["a#CookieBoxSaveButton"],"","1000"],["cookie","VisitorCookieSettings","{\"functional\":true,\"advertising\":false,\"tracking\":false,\"timestamp\":1}"],["click",["button#acceptPrivacyPolicy"],"","1000"],["click",["button#consent_prompt_reject"],"","1000"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["a[role=\"button\"][data-cookie-individual]"],"","3200"],["click",["a[role=\"button\"][data-cookie-accept]"],"","3500"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["button#saveChoice"],"","1000"],["click",["button.cn-decline"],"","1000"],["click",["div.tvp-covl__ab"],"","1000"],["local","consentMode","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\"}"],["local","partner-cookies","{\"value\":{\"isAnalyticsCookies\":false,\"isFunctionalCookies\":false},\"expireIn\":1868839599999}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["cookie","cookies-agreed","{\"essential\":true,\"ad_storage\":false,\"analytics_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false,\"version\":2}"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["local","cookieSettings","\"{\\\"necessary\\\":true,\\\"functional\\\":false,\\\"performance\\\":false,\\\"targeting\\\":false}\""],["click",["button#accept-all-gdpr"],"","2800"],["cookie","_notified_","Cookies verified:"],["click",["button#consent_config"],"","600"],["click",["button#consent_saveConfig"],"","750"],["click",["button#declineButton"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["click",[".dsgvo-cookie-modal .content .dsgvo-cookie .cookie-permission--content .dsgvo-cookie--consent-manager .cookie-removal--inline-manager .cookie-consent--save .cookie-consent--save-button"],"","1000"],["cookie","cookietype","strictly_necessary"],["cookie","bp_cookiepopup","{\"performance\":0,\"targeting\":0}"],["cookie","cookie_consent","\"preferences=-1\"","","","reload","1"],["click",["a.eu-cookie-compliance-rocketship--accept-minimal.button"],"","1000"],["local","cookiefirst-consent","{\"necessary\":true,\"performance\":false,\"functional\":false,\"advertising\":false,\"timestamp\":1,\"type\":\"category\",\"version\":\"1\"}"],["click",["button#CookieInfoDialogDecline"],"","1000"],["cookie","BokioDNT","DoNotTrack"],["click",["button[data-cookiefirst-action=\"adjust\"]"],"","600"],["click",["button[data-cookiefirst-action=\"save\"]"],"","750"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["div.rgpdRefuse"],"","1000"],["click",["button.CookieModal--reject-all"],"","1000"],["cookie","cookiesjsr","{\"what_are_cookies_\":true,\"analytical_cookies\":false,\"functional\":true,\"functional_cookies\":true}"],["local","cookiePrefs","{\"cookies.notice.actioned\":true,\"cookies.marketing.accepted\":false,\"cookies.usage.accepted\":false}"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["click",["div#cookieCloseIcon"],"","1000"],["cookie","cookiebar","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"personalization_storage\":\"denied\"}"],["click",["button.button--secondary-h96aj6"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#cookie-accept"],"","1800"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["cookie","OptanonConsentInSided","C0002"],["click",["button#no_consent_btn"],"","1000"],["click",["button[aria-label=\"Nur notwendige\"]"],"","1000"],["click",["button[kind=\"purple\"]"],"","1000"],["cookie","sisu_cookie_consent","[\"necessary\"]","","","reload","1"],["cookie","cookiebanner.services.accepted","accessibility"],["cookie","cookiebanner.version","0.0.3"],["cookie","ktrack","{\"fonctionnels\":true,\"publicitaires\":false,\"statistiques\":false,\"tiers\":false}"],["click",["button#s-rall-bn"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["button[data-dismiss=\"modal\"]"],"","1500"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",[".cookie-footer > button[type=\"submit\"]"],"","1000"],["click",["button[title=\"Essential cookies only\"]"],"","1000"],["cookie","cookieSettings","1,0,0,0"],["cookie","cookie-agreed-categories","[\"essential\"]"],["click",["button#accept-selected"],"","1000"],["click",["div#ccmgt_explicit_accept"],"","1000"],["cookie","_pandectes_gdpr","eyJzdGF0dXMiOiJjdXN0b20iLCJ0aW1lc3RhbXAiOjE3NDA0MjY0MjksInByZWZlcmVuY2VzIjo2LCJpZCI6IjY3YmNjY2JkYTNmMTg5MGNkMGQ1Mjk2YyJ9","1year"],["click",["button[data-trk-consent=\"J'accepte les cookies\"]"],"","1000"],["click",[".show.modal .modal-dialog .modal-content .modal-body button[onclick=\"wsConsentReject();\"]"],"","1000"],["click",["div.t_cm_ec_reject_button"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["click",["button.gdpr-accept-all-btn"],"","1000"],["cookie","Tingstad.CookieConsent","StrictlyNecessary","","","reload","1"],["click",["input[value=\"I agree\"]"],"","1000"],["click",[".yn-cookies--show .yn-cookies__inner .yn-cookies__page--visible .yn-cookies__footer #yn-cookies__deny-all"],"","1000"],["click",["button.js-save-all-cookies"],"","2600"],["click",["input#popup_ok"],"","1000"],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["local","hasConsented","{\"hasConsented\":true,\"timestamp\":1}"],["cookieAndReload","cookieconsent_status","allow","",""],["click",["input[onclick=\"choseSelected()\"]"],"","1000"],["click",["a#alcaCookieKo"],"","1000"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookieAndReload","cookies_confirm","true"],["cookieAndReload","CookiesControl","{\"necessary\":true,\"performance\":false}"],["click",["div[class*=\"cookie\"] div button:first-of-type"]],["cookie","cookie-consent-v2","{\"necessary\":true,\"analytical\":false,\"marketing\":false,\"functional\":true}","1year"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","consent_status","analytics:false,personalization:false,marketing:false,necessary:true"],["local","cookie_bar","manually closed"],["cookieAndReload","cookie-preferences","{\"functionality\":false,\"advertising\":false,\"analytics\":false,\"socialMedia\":false,\"lastUpdated\":\"1\"}"],["cookie","cst_consent_version","c7aa0590f5ea2eeb3474ac21e9bc9e3f71cc3d51","","","reload","1"],["local","cookieSettings","{\"settings\":{\"essential\":true,\"analytics\":false},\"timestamp\":$now$}"],["cookie","cookie_preferences","{\"marketing\":false,\"technical\":false}"],["click",["div.secondary"],"","1000"],["local","brawl360-consent","{\"necessary\":true,\"analytics\":false,\"advertising\":false,\"functional\":false}"],["local","brawl360-consent-timestamp","$now$"],["cookie","DDM2_cookie_management","{\"statistics\":0,\"comfort\":0,\"version\":3}"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["[role=\"button\"][class*=\"366\"]"]],["click",["button.ccc-accept-button"]],["cookie","{ConsentChecked","\"userHasSetCookies\":true,\"functionalityCookies\":false,\"statisticCookies\":false,\"marketingCookies\":false}"],["click",[".message-component button[aria-label=\"Reject\"]"]],["click",[".js-cookie-accept-all-button > button"],"","4000"],["click",["when-visible:button#onetrust-reject-all-handler"]],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onselectstart"],["stopListener","","ctrlKey"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopTimeout","pop"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["removeAttribute","onpaste","#tr_mesaj > td > .text-input.validate\\[required\\]"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","","mdp"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","disable_hot_keys"],["stopScript","document.onselectstart"],["stopScript","document.onmousedown"],["stopOnRead","document.ondragstart"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopScript","document.addEventListener","document.onselectstart"],["stopScript","document.oncopy"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["stopListener","scroll"],["stopOnWrite","disableSelection"],["set","disableSelection","noopFunc"],["stopListener","copy","Source"],["stopListener","copy","preventDefault"],["stopScript","document.addEventListener","contextmenu"],["set","console.clear","undefined"],["set","devtoolsDetector","undefined"],["set","document.oncontextmenu","trueFunc"],["stopOnWrite","disable_keystrokes"],["stopListener","/contextmenu|keydown/"],["removeText","script","document.onselectstart"],["stopTimeout","debugger"],["stopListener","/contextmenu|copy/"],["set","console.clear","noopFunc"],["stopListener","/contextmenu|keydown/","preventDefault"],["removeCookies","kpwc"],["stopListener","mousedown","","elements",".entry-content"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","contextmenu"],["stopOnWrite","document.onkeydown"],["stopListener","contextmenu","_0x"],["removeText","script","wccp"],["removeText","script","console.clear"],["stopInterval","console.clear"],["stopInterval","detect"],["set","DD","trueFunc"],["removeText","script","/contextmenu|reEnable/"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["set","devtoolsDetector.launch","noopFunc"],["set","document.onmousedown","null"],["set","document.oncontextmenu","null"],["stopListener","/cut|copy|paste|contextmenu/"],["stopListener","mousedown","undefined","elements","body"],["removeText","script","/Clipboard|oncontextmenu|wpcp|keyCode/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onload|onblur"],["removeText","style","/-webkit-user-select|webkit-appearance/"],["removeText","script","oncontextmenu"],["stopWindows","layerid","1"],["removeAttribute","onkeydown|onselectstart|oncontextmenu","body[onkeydown*=\"__cfRLUnblockHandlers\"]","complete"],["removeText","script",".preventDefault()","includes","contextmenu"],["removeText","script","'contextmenu'"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopOnRead","HTMLElement.prototype.oncontextmenu"],["removeAttribute","oncontextmenu|onkeydown|onselectstart","body","complete"],["set","HTMLDivElement.prototype.oncontextmenu","noopFunc"],["set","killads","true"],["session","adblock_modal_dismissed","true"],["local","adBlockerAlert_lastShown","$now$"],["session","BT_AM_SOFTWALL_DISMISSED","{\"element\":\"continue-to-site\"}"],["removeText","script","reviveScroll","excludes","self.__next"],["set","nebula.session.flags.adblock","undefined"],["stopOnWrite","adBlockDetected"],["stopScript","document.getElementById","ad-blocker"],["stopScript","jQuery","tweaker"],["set","adblock","false"],["stopTimeout","()","4000"],["stopScript","document.getElementById","block"],["stopOnWrite","loadOutbrain"],["stopOnRead","intsFequencyCap"],["stopTimeout","bioEp.showPopup"],["stopListener","/^(?:keyup|keydown)$/"],["stopTimeout","adsBlocked"],["removeText","script","/wccp|contextmenu/"],["removeText","style","/wccp|user-select/"],["stopOnRead","can_i_run_ads"],["set","hideBannerBlockedMessage","true"],["stopOnRead","_sp_.mms.startMsg"],["set","blurred","false"],["stopScript","jQuery","ai_adb"],["stopOnWrite","ABD"],["stopOnRead","adBlockDetected"],["stopTimeout","vSiteRefresher"],["answerXhr","googlesyndication"],["stopOnRead","locdau"],["stopTimeout","show"],["stopTimeout","adsbygoogle","5000"],["stopListener","/contextmenu|selectstart/"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopScript","document.getElementById","adblockerdetected"],["stopScript","$","btoa"],["removeAttribute","oncontextmenu|onselectstart"],["stopListener","/^(?:contextmenu|copy|keydown|mousedown)$/"],["stopOnRead","disable_hot_keys"],["stopOnRead","nd_shtml"],["set","mps._queue.abdetect","null"],["stopTimeout","myModal","3000"],["set","document.onkeydown","null"],["stopListener","mouseout"],["stopScript","disable_copy"],["stopScript","disable_hot_keys"],["stopOnWrite","disable_ext_code"],["stopListener","/^(?:contextmenu|dragstart|selectstart)$/"],["stopOnRead","carbonLoaded"],["stopOnRead","initAdBlockerPanel"],["stopScript","$","/getScript|error:/"],["removeAttribute","oncontextmenu|onkeydown|onselectstart","body"],["stopOnRead","b2a"],["stopScript","document.getElementById","isMoz"],["set","document.onkeypress","null"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopListener","DOMContentLoaded","rprw"],["local","rprw","$remove$"],["set","lepopup_abd_enabled",""],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopTimeout","length","3000"],["set","disableSelection","undefined"],["stopOnRead","wccp_pro_iscontenteditable"],["stopListener","/contextmenu|mousedown/","return\"undefined\""],["answerFetch","ads"],["set","document.oncontextmenu","true"],["stopTimeout","||null"],["stopOnStack","console.clear"],["set","DisDevTool","undefined"],["stopOnRead","googletag"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["set","mtGlobal.disabledAds","true"],["stopTimeout","pleaseSupportUs"],["removeText","script","XF"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopInterval","devtoolsDetector"],["set","ramp.addUnits","noopFunc"],["stopScript","document.onselectstart","disableselect"],["stopTimeout","adsbygoogle","2000"],["removeText","script","ab927c49cf1b"],["set","forbidDebug","noopFunc"],["stopInterval","getComputedStyle"],["stopListener","DOMContentLoaded","style.display"],["stopListener","visibilitychange","dispatch"],["cookie","leftPanelOpen","0","",""],["stopTimeout","(!0)","8000"],["cookie","firebox_3330","1","",""],["stopListener","mousedown","function(t)"],["local","android-install-modal-skipped-until","9999999999999"],["removeText","script","userData_"],["removeText","script","as_init"],["cookie","FTR_Article_PageView","2","",""],["removeText","script","/oncontextmenu|onselectstart/"],["removeText","script","/wpcp|contextmenu/"],["stopTimeout","ad-block"],["set","ad_allowed","true"],["removeCookies","adblock_counter"],["removeText","script",".onerror"],["stopTimeout",".adsbygoogle?.loaded"],["set","adblockerIsEnabled","false"]],"sites":{"al.com":[0],"comicsands.com":[0],"duffelblog.com":[0],"mlive.com":[0],"westernjournal.com":[0],"modellbau-jung.de":[1],"verpackungsstadl.ch":[1],"dmsg.de":[2],"pflegezeit-berlin.de":[2],"graziellawicki.com":[3],"tui.dk":[4],"cotedecor.com":[5],"cuisin-studio.com":[5],"equisud.com":[5],"etre-visible.local.fr":[5],"ledauphinhotel.com":[5],"leman-instruments.com":[5],"powerball.com":[6],"tiskarik.cz":[6],"umcutrecht.nl":[6],"apps.stratford.gov.uk":[7],"cineman.pl":[8,9,10],"audi.ca":[11,12,13,14],"telepizza.pt":[15,16,17],"sebgroup.com":[18],"mikrocop.com":[19],"woltair.cz":[20],"gift.be":[21,22],"enzobertini.ro":[23],"hscollective.org":[24],"shg-kliniken.de":[25],"travelinsured.com":[26],"kubikum.com":[27,28],"eda.ru":[29],"onlinelekarna.cz":[30,31,32],"silvini.cz":[30,31,32],"easyjet.com":[33,34,35,572],"microfocus.com":[36],"variaine.fi":[37,38],"marinelink.com":[39],"tippmix.hu":[40,41],"feierstoff.de":[42,233,271],"securityconference.org":[43],"niko.eu":[44,45],"oyunskor.com":[46],"spelletjes.nl":[46],"tommy.com":[47,48,49],"uk.rs-online.com":[50,51,52],"bazarchic.com":[53,66,69,698],"thepensionsregulator.gov.uk":[54],"alma.be":[55],"docs.rememberizer.ai":[56],"iftarsaati.org":[57],"toppy.be":[58],"voltafinance.com":[59],"logopaedie-balzer.de":[60,61,62,63],"centrumrowerowe.pl":[64],"notify.events":[65],"allgaeuer-wanderimkerei.de":[67],"kristallkraft-pferdefutter.de":[67],"sc.edu":[68],"rgu.ac.uk":[70],"comte.com":[71],"assos.com":[72],"fletcherzakelijk.nl":[73],"stylewe.com":[74],"freshis.com":[75],"degruyterbrill.com":[76],"pepperstone.com":[77],"e-food.gr":[78,182],"befestigungsfuchs.de":[79],"zbiornik.com":[80],"bppulse.com":[81,285],"avianca.com":[82],"akasaair.com":[83],"aphorisma.de":[84],"kupbilecik.pl":[85,137,692],"sachsen-netze.de":[86,199],"foxracingshox.de":[87],"kryolan.com":[87],"shop.oettinger.de":[87],"dot-st.tw":[88],"lulus.tw":[88],"oktea.tw":[88],"shop.5soap.com":[88],"tiefenthaler-landtechnik.de":[89],"peaks.com":[90],"binsoft.pl":[91],"rayatoys.com":[92],"amnesty.nl":[93],"store.junesjourney.com":[94],"cut.ac.cy":[95,164],"bitbucket.io":[96],"autobassadone.fi":[97],"galaxy.com":[98,396],"throttleman.com":[99,100,101,102],"thegreenmantrumpington.com":[103],"blockdyor.com":[104],"haus-ladn.de":[105,106,108,109,409,410],"worstbassist.com":[105,106,107,108,109,365],"dake.es":[110],"lvs.fi":[110],"scholtenswerkplek.nl":[110],"shl.fi":[110],"attakus.art":[110],"g-star.com":[111,345],"anastore.com":[112],"orbia.com":[113,122,123,127],"dgsf.org":[114],"nordlayer.com":[115],"easyticket.de":[116],"azertyfactor.be":[117],"emb-europe.com":[118],"vansteenbergen-kas.nl":[119],"kastner-oehler.at":[120],"gigasport.at":[121],"bancaakros.it":[124,125],"computacenter.com":[126],"samplerite.cn":[128],"onnibus.com":[129,232,270,306],"account.nowpayments.io":[130],"seventhgeneration.com":[131],"uza.be":[132,676],"era.be":[132,583],"schweizerfleisch.ch":[132,583],"ki.se":[132,583,710],"sartor-stoffe.de":[133],"vivobarefoot.cz":[133],"bargaintown.ie":[134],"joska.com":[135],"netbird.io":[136],"kzvb.de":[138],"akool.com":[139],"eif.org":[140],"armedangels.com":[141,142,174],"butterfly-circus.de":[141],"evocsports.com":[141],"h-andreas.com":[141],"kellermann-online.com":[141],"magicpos.shop":[141],"malermeister-shop.de":[141],"pp-parts.com":[141],"taste-market.de":[141],"thiele-tee.de":[141],"deltatre.com":[143,144,146],"eurosupps.nl":[145],"animaldiversity.org":[147],"ford.fr":[148],"ford.pl":[148],"ford.pt":[148],"darwin.cam.ac.uk":[149],"scharoun-theater-wolfsburg-webshop.tkt-datacenter.net":[150],"tridge.com":[151],"medmerabank.se":[152],"safaricom.co.ke":[153],"obagstore.pl":[154,156,157,158],"hellotv.nl":[155],"harveynorman.hr":[156],"airportrentacar.gr":[159],"kirkkojakaupunki.fi":[160],"ani-one.com":[161],"nurgutes.de":[161],"volksversand.de":[161],"stonly.com":[162],"babiesrus.ca":[163],"medtube.fr":[165],"medtube.pl":[165],"starhub.com":[166],"unijet-systems.com":[167],"happypenguin.altervista.org":[168,169],"xhamster.desi":[170],"xhamster2.com":[170],"aa.com":[171],"rg.ru":[172],"thenounproject.com":[173],"www.uva.nl":[175],"epilog.net":[176],"efortuna.pl":[177,276,307],"qinetiq.com":[178,179],"kinderveiligheidswinkel.nl":[180],"bloosz.nl":[180],"immersivelabs.online":[181],"streema.com":[183],"bamf.de":[184],"tyleenslang.nl":[185],"50plusmatch.fi":[186],"crenolibre.fr":[187],"badhall.at":[188],"beratungskompass-verschwoerungsdenken.de":[188],"karlknauer.de":[188],"northgatevehiclehire.ie":[188],"lsi-bochum.de":[189],"plock.pl":[189,301],"africa-uninet.at":[190],"cdu-fraktion.berlin.de":[191],"byseum.de":[192],"wheatonpm.com":[193],"rdc.pl":[194],"puromarketing.com":[195],"mighty-party.com":[196,309],"scienceopen.com":[197],"etherpad.org":[198],"mediately.co":[200],"trade.bisonapp.com":[201],"jisc.ac.uk":[202],"britishbarbers.com":[203],"photoacompanhantes.com":[204],"top-car-hire.com":[205],"nokportalen.se":[206],"biurobox.pl":[207],"project529.com":[208],"kirklees.gov.uk":[209],"two-notes.com":[210],"jobs.fgcu.edu":[211],"empik.com":[212,491,492,493,494],"daimant.co":[213],"debijenkorf.nl":[214],"environment.data.gov.uk":[215],"okto.tv":[216],"zuerilaufcup.ch":[217],"octopusenergy.it":[218],"debenhams.com":[219],"penni.no":[220,221],"camokoenig.de":[222],"nanuko.de":[222],"zahnputzladen.de":[222],"doppelmayr.com":[223],"shopify.dev":[224],"eurowings.com":[225,226,227],"gdi-sh.de":[228,244],"curate.nd.edu":[229,230],"data.bathspa.ac.uk":[229,230],"figshare.arts.ac.uk":[229,230],"figshare.com":[229,230],"figshare.manchester.ac.uk":[229,230],"orda.shef.ac.uk":[229,230],"ordo.open.ac.uk":[229,230],"portal.sds.ox.ac.uk":[229,230],"publications.cispa.de":[229,230],"rdr.ucl.ac.uk":[229,230],"repository.lincoln.ac.uk":[229,230],"scholarship-exchange.open.ac.uk":[229,230],"fantasypros.com":[231],"understandingsociety.ac.uk":[234,603],"billetterie.auditorium-lyon.com":[235],"swissborg.com":[236],"newpharma.at":[237,238,239],"newpharma.be":[237,238,239],"staff-gallery.com":[240],"calendly.com":[241],"gls-group.eu":[242,703],"thw.de":[243],"vkf-renzel.nl":[245],"graphy.com":[246],"belgee.by":[247],"ford-ah-im-hunsrueck-simmern.de":[248],"ford-besico-nuernberg.de":[248],"ford-bodach-borgentreich.de":[248],"ford-hatzner-karlsruhe.de":[248],"ford-hessengarage-frankfurt.de":[248],"ford-hga-windeck.de":[248],"ford-mgs-radebeul.de":[248],"ford-wagner-mayen.de":[248],"ford-weege-bad-salzuflen.de":[248],"renault-autocenterprignitz-pritzwalk.de":[248],"pcworld.com":[249],"cesaer.org":[250],"velleahome.gr":[251],"hife.es":[252],"heysummit.com":[253],"unifachbuch.de":[254,255,256],"citilink.ru":[257],"hurton.pl":[258],"kinemaster.com":[259],"fm-systeme.de":[260,261],"kangasalansanomat.fi":[262],"bayernlabo.de":[263,318],"enac.es":[264],"libraries.kingston.gov.uk":[265,267],"libraries.merton.gov.uk":[266,268],"grizly.sk":[269],"kyoceradocumentsolutions.es":[270,441,442],"kyoceradocumentsolutions.us":[270,441,442],"prenatal.nl":[270,677],"crown.com":[272],"ag-vmeste.ru":[273],"bugzilla.mozilla.org":[274],"cexpr.es":[275],"nhm.ac.uk":[277,278,279],"adidas.at":[280],"adidas.be":[280],"adidas.com.ar":[280],"adidas.fi":[280],"adidas.gr":[280],"adidas.it":[280],"adidas.mx":[280],"adidas.ru":[280],"novacad.fr":[281],"ovation.ca":[282,283],"e-dojus.lv":[284],"salsajeans.com":[286],"sp215.info":[287],"plos.org":[288],"reading.ac.uk":[289],"keb-automation.com":[290],"voila.ca":[291],"ticket.io":[292],"fhr.biz":[293],"bylena.com":[294],"pixiv.net":[295],"orszak.org":[296],"temu.com":[297],"cualesmiip.com":[298],"viba.barcelona":[298],"floodlit.org":[299],"fuschlamsee.at":[300],"gunskirchen.com":[300],"klausen.eu":[300],"pflegepitztal.at":[300],"saalfelden.at":[300],"sattledt.at":[300],"st.johann.at":[300],"rostics.ru":[302],"sneakerfreaker.com":[303,353],"handelsbanken.com":[304],"wattoo.dk":[305],"posterstore.se":[308],"camp-fire.jp":[310],"nuevoloquo.ch":[311],"ici.tou.tv":[312],"climatecentral.org":[313],"officeprinciples.com":[314],"jelgava.lv":[315,316],"parkguellonline.cat":[317],"www.macysgoldenconfetti.com":[319],"volkswagen-group.com":[320],"wasp.sh":[321],"kovopolotovary.sk":[322],"wedding.pl":[323,530],"wikiwand.com":[324],"ftccollege.edu":[325],"beforward.jp":[326],"portal.payment.eltax.lta.go.jp":[327],"xplay.gg":[328],"tabor.ru":[329],"xistore.by":[330],"alttab.net":[331],"centrooceano.it":[331],"developer-blog.net":[331],"fluidtopics.com":[331],"gogolf.fi":[331,332],"industrialphysics.com":[331],"internetpasoapaso.com":[331],"keravanenergia.fi":[331],"mobeleader.com":[331],"soulbounce.com":[331],"taskus.com":[331],"zurzeit.at":[331],"betterhumans.pub":[333],"betterprogramming.pub":[333],"ascension.gg":[334],"typeform.com":[335,574],"reebok.eu":[336],"43.ru":[337],"48.ru":[337],"ngs42.ru":[337],"sterlitamak1.ru":[337],"ufa1.ru":[337],"jove.com":[338],"dailyrevs.com":[339],"dsworks.ru":[339],"vietjetair.com":[340],"instantspoursoi.fr":[341],"avemaria.edu":[342],"anitrend.co":[343],"astondevs.ru":[344],"core.app":[346,393],"happyplates.com":[347,384],"goodram.com":[348],"sawren.pl":[349],"lustery.com":[350],"mojmaxtv.hrvatskitelekom.hr":[351],"dopesnow.com":[352],"app.midpage.ai":[354],"dorkgpt.com":[355],"unmute.sh":[355],"axionnews.live":[356],"mastersintime.com":[357],"eyeletic.com":[358],"startuphub.ai":[359],"digitalparking.city":[360],"seller.wildberries.ru":[361],"mojposao.hr":[362],"near.org":[363],"k33.com":[364,394],"dev.near.org":[366],"romeo.com":[367],"portal.hepster.com":[368],"autoride.es":[369,370,371],"autoride.io":[369,370,371],"geizhals.at":[372],"walmart.ca":[373,457],"librumreader.com":[374],"inverto.tv":[375],"supreme.com":[376,395,744],"glose.com":[377],"edostavka.by":[378],"emall.by":[378],"gonxt.com":[379],"anhanguera.com":[380],"5sim.net":[381],"aerolineas.com.ar":[381],"yellow.systems":[382],"leeway.tech":[383],"tme.eu":[385],"neofinancial.com":[386,387],"nonli.com":[388],"opensauce.com":[389],"bidup.amtrak.com":[390],"aida64.hu":[391,392],"playtiao.com":[397],"evium.de":[398],"uc.pt":[399],"foodnetwork.com":[400],"wildberries.ru":[401],"ssga.com":[402],"erco.com":[403],"blockchain.com":[404],"html5games.com":[405],"britannica.com":[406],"freep.com":[406,907],"nationalreview.com":[406,852],"scholpp.de":[407],"wetu.com":[407],"assosia.com":[408],"endlesspools.fr":[408],"guildhalldental.com":[408],"mobiltbredband.se":[408],"emmi-aktifit.ch":[411],"emmidessert.it":[412],"gerberfondue.ch":[413],"emmi-pur.ch":[414],"emmi-kaltbach.com":[415],"derscharfemaxx.com":[416],"puzzleyou.at":[417],"puzzleyou.be":[418],"puzzleyou.fi":[419],"puzzleyou.it":[420],"pasticceriaquadrifoglio.com":[421],"klassik-stiftung.de":[422],"check24.de":[423],"cosmote.gr":[424],"snippet.finance":[425],"electronics.semaf.at":[426],"fitzmuseum.cam.ac.uk":[426],"aluypvc.es":[427,428,429],"xv-ru.com":[430],"pohjanmaanhyvinvointi.fi":[431,524],"elconfidencial.com":[432,531],"gamepro.de":[432,532,553,554],"melty.fr":[432],"cnn.com":[433,560,932],"ferienwohnungen-rotzler.de":[434],"landhaus-thaumiller.de":[434],"lingg-oberstdorf.de":[434],"neumann-grafik.de":[434],"ok-bergbahnen.com":[434],"notaire.be":[435,436,437],"biolib.cz":[438],"frixtender.de":[439,440],"artkon.de":[440],"berberin.net":[440],"bestwig.de":[440],"bs-achern.de":[440],"caucasus-naturefund.org":[440],"china-central-consultants.com":[440],"continentale-hannover.de":[440],"devowl.io":[440],"elektrotechnik-schabus.de":[440],"ellasblog.de":[440],"esderaiz.com":[440],"fahrstil.cc":[440],"feuerwehr-oberau.de":[440],"frauzuckerbroetchen.com":[440],"fuckyeah.shop":[440],"gaming-grounds.de":[440],"goeltzschtal-reisen.de":[440],"grid.de":[440],"gymnasium-hochdahl.de":[440],"hans-engelke.de":[440],"hof-droste.de":[440],"hopfner.info":[440],"hypnose.ac":[440],"ichbindochnichthierumbeliebtzusein.com":[440],"imprints.de":[440],"iway.ch":[440],"kasteninblau.de":[440],"kohlkg.de":[440],"levne-sauny.cz":[440],"ls-service.at":[440],"manneskraft-gesteigert.com":[440],"maxkoch.de":[440],"motivationstipp.de":[440],"music-on-net.de":[440],"neuneinhalb.org":[440],"notebook-doktor.de":[440],"ojas.de":[440],"phpconference.com":[440],"pi3g.com":[440],"pinel-medizin.de":[440],"pinel.de":[440],"ridee.bike":[440],"rosgovas.com":[440],"running-green.de":[440],"schnittmuster-datenbank.de":[440],"schulebruetten.ch":[440],"skiweltcup.tv":[440],"stilweb.it":[440],"stricken-online.com":[440],"supertipp-online.de":[440],"technik-hauptstadt.de":[440],"techniknews.net":[440],"trirhena-consulting.de":[440],"tv-sport.de":[440],"visconti.partners":[440],"wallygusto.de":[440],"weingut-knipser.de":[440],"wunderpen.com":[440],"zaunbau-koch.de":[440],"autodude.no":[443],"bpstat.bportugal.pt":[444],"hisarhospital.com":[445],"fandom.com":[446,447,448,933],"myscript.com":[449],"odido.nl":[450],"cineplex.de":[451],"nngroup.com":[451],"werder.de":[451],"mein-grundeinkommen.de":[452],"onlinestempel.ch":[453],"gereedschapcentrum.nl":[454],"softonic.pl":[455],"aonsolutions.es":[456],"uphold.com":[458,507,508],"consent.ladbiblegroup.com":[459,460],"leggo.it":[461,462],"bmbf.de":[463],"eurostar.com":[464],"virgin.com":[465],"swiss.com":[466],"lebenslauf.com":[467],"obi.sk":[468],"design.com":[469],"revolut.com":[470],"finnair.com":[471,472],"cencenelec.eu":[473],"maps-norway.com":[474],"mydealz.de":[475],"dealabs.com":[475],"autonvaraosat24.fi":[476,477],"autopieseonline24.ro":[476,477],"recambioscoches.es":[476,477],"fes.de":[478],"ispazio.net":[479],"tfw.wales":[480],"docs.netbird.io":[481],"groupeonepoint.com":[482],"ed.ac.uk":[483],"kayzen.io":[484],"globus.ru":[485],"online.globus.ru":[485],"canva.com":[486],"deutscheladies.de":[487],"orientladies.de":[487],"piercingladies.de":[487],"gameinformer.com":[488,603],"ansons.de":[489],"digi24.ro":[489,784,847],"emirates.com":[489],"foto-erhardt.de":[489],"nachrichten.at":[489],"peacocktv.com":[489],"pricerunner.com":[489],"purexbox.com":[489],"southwest.com":[489],"timeextension.com":[489],"eurogamer.de":[490],"ubs.com":[495],"player.boom973.com":[496],"thegreencity.gr":[497],"salonydenon.cz":[498],"borncity.com":[499],"luchtvaartnieuws.nl":[499],"nzz.ch":[499],"winfuture.de":[499,541,542,543],"racingnews365.com":[499],"webtoons.com":[500],"bauhaus.se":[500],"billiger.de":[500],"saunierduval.es":[500],"awb.nl":[500],"hpdetijd.nl":[501],"mediaset.it":[502],"iltelegrafolivorno.it":[503],"euronews.com":[504,531],"brut.media":[504],"eden-park.com":[504],"franceinfo.fr":[504],"laredoute.fr":[504],"ouest-france.fr":[504,515,532,714],"pagesjaunes.fr":[504],"publicsenat.fr":[504,532],"suzuki.fr":[504],"sudouest.fr":[504],"sfchronicle.com":[505],"consent.voici.fr":[506],"lufthansa.com":[509,562],"kent.gov.uk":[510,511,512],"omroepwest.nl":[513],"rijnmond.nl":[513],"21vek.by":[514,656,657],"allocine.fr":[515],"cmp.fitbook.de":[516],"cmp.cicero.de":[516],"cmp2.bild.de":[516],"sourcepoint.wetter.de":[516],"sourcepoint.kochbar.de":[516],"vilagitasok.hu":[517],"eneco.nl":[518],"inps.it":[519],"salomon.com":[520],"shieldsgazette.com":[521],"newcastleworld.com":[521],"totallysnookered.com":[521],"wigantoday.net":[521],"srf.ch":[522],"alternate.de":[523],"home.barclays":[525],"bild.de":[526],"geo.de":[527],"tuttoandroid.net":[528],"freenet.de":[529],"atresplayer.com":[531],"divinity.es":[531],"edreams.net":[531],"engadget.com":[531],"es.ara.cat":[531],"fussballtransfers.com":[531],"gooieneemlander.nl":[531],"gva.be":[531],"lacoste.com":[531],"ladepeche.fr":[531],"lecturas.com":[531],"ledauphine.com":[531],"publico.es":[531],"radiofrance.fr":[531],"rossmann.pl":[531],"sport.es":[531],"telegraaf.nl":[531],"tradingsat.com":[531],"informacion.es":[532],"tportal.hr":[532],"letemps.ch":[532],"kotimikro.fi":[532],"wliw.org":[533],"thirteen.org":[533],"sp-consent.szbz.de":[534],"bondekompaniet.no":[535],"vikingline.com":[535],"tfl.gov.uk":[535],"drklein.de":[535],"hildegardis-krankenhaus.de":[535],"tefl.com":[535],"greenstuffworld.com":[536],"salzburgerjobs.at":[537],"cmp.tvtoday.de":[538],"gsk.com":[539],"estadiodeportivo.com":[540],"tempo.com":[540],"daswetter.com":[540],"rp-online.de":[544],"cmp-sp.goettinger-tageblatt.de":[545],"reisereporter.de":[545],"lancaster.ac.uk":[546],"prada.com":[547],"create.hsbc":[548],"the-independent.com":[549],"moebel24.ch":[550,551],"insideparadeplatz.ch":[552],"verksamt.se":[555],"blog.geizhals.at":[556],"amtrak.com":[556],"centrum.sk":[556],"fnac.es":[556],"fourseasons.com":[556],"toujeo.com":[556],"yeti.com":[557],"here.com":[558,716],"prestonpublishing.pl":[559],"telenor.no":[561],"happyland.cc":[563],"xinedome.de":[563],"knipex.de":[564],"lemondeinformatique.fr":[564],"researchgate.net":[564],"telecinco.es":[564],"angelner-dampfeisenbahn.de":[565],"sp-consent.stuttgarter-nachrichten.de":[566],"pirelli.com":[567,688],"geopop.it":[568],"cmp.wetteronline.de":[569],"vierumaki.fi":[570],"airam.fi":[570],"yourvoice.westsussex.gov.uk":[571],"app.trakt.tv":[573],"metro.it":[575],"metro.at":[575],"makro.pt":[575],"makro.pl":[575],"metro.pk":[576],"klett.de":[577],"constructa.com":[578],"akku-shop.nl":[579],"beckhoff.com":[580],"maxi.rs":[581],"garmin.com":[582],"cordia.fr":[584],"chipotle.com":[585],"buienradar.nl":[586,587,868],"teufel.de":[588,589],"malighting.com":[590],"lightpower.de":[590],"imu.nl":[591],"fortressgroup.nl":[591],"wel-com.nl":[591],"greencell.global":[592],"consent.nsd.se":[593],"diners.hr":[594],"squarehabitat.fr":[594],"sumissura.com":[595],"billing.oru.com":[596],"vakgarage.nl":[596],"zomaplast.cz":[596],"dabbolig.dk":[597,598],"tylko.com":[599],"exakta.se":[600],"erfurter-bahn.de":[601],"okazii.ro":[602],"kripa.it":[603],"tribexr.com":[603],"tatararazors.com":[604],"auto.de":[605],"contentkingapp.com":[606],"comune.palermo.it":[607],"abconcerts.be":[608],"n-sport.net":[609],"stoertebeker-eph.com":[610],"allfunds.sg":[611],"dodo.fr":[612],"womex.com":[613],"landespreis-bw.de":[614],"fransdegrebber.nl":[615],"elsevier.support":[616],"werkenbijkruidvat.nl":[617],"exemplary.ai":[618],"arnold-robot.com":[618],"gerth.de":[619],"thombrowne.com":[620],"swisstph.ch":[621],"guildford.gov.uk":[622],"vendezvotrevoiture.be":[623,624],"compramostucoche.es":[623,624],"wijkopenautos.be":[623,624],"autoczescionline24.pl":[625,936],"autodielyonline24.sk":[625,936],"teile-direkt.ch":[625,936],"elgrafico.com.ar":[626],"nvinoticias.com":[627],"divadelniflora.cz":[628],"epatiteb.com":[629],"lapitagora.com":[629],"solpelotic.com":[629],"culturacattolica.it":[629],"gartenhotel-crystal.at":[630],"vsv.be":[631],"proteincompany.fi":[632],"mfr-saint-romain.fr":[633],"pilous.hu":[634],"ispop.info":[634],"sfe.cz":[634],"sprtec.info":[634],"mastrs.cz":[634],"johnmuirhealth.com":[635,636],"paruvendu.fr":[637],"lieferando.at":[638],"but.fr":[639],"breeam.nl":[640],"krakow.pl":[641],"consent-cdn.zeit.de":[642],"coway-usa.com":[643],"zeitreisen.zeit.de":[644],"bruns-grosse-groessen.de":[645],"rocket-league.com":[646],"dws.com":[647],"bosch-homecomfort.com":[648],"internetlekarna.cz":[649],"lowrider.at":[650,651],"intersport.bg":[652],"intersport.ro":[652],"hepster.com":[653],"fmk-steuer.de":[654],"brtvp.pl":[655],"belsat.eu":[655],"allegrolokalnie.pl":[658],"suince.es":[659,660],"bitbrain.com":[661],"department56.com":[662],"passes.com":[663],"car-interface.com":[664],"thematchahouse.com":[664],"le-camping.dk":[665],"orange.es":[666,667],"power.no":[668],"energinet.dk":[668],"team.blue":[669],"warehousefashion.com":[670,671],"hdt.de":[672],"henleyglobal.com":[673],"glassons.com":[674],"fbreader.org":[675],"evac.nl":[677],"groningenairport.nl":[678],"bokio.se":[679],"roughguides.com":[680,681],"sparbankenikarlshamn.se":[682],"virserumssparbank.se":[682],"vimmerbysparbank.se":[682],"vadstenasparbank.se":[682],"sparbankensjuharad.se":[682],"sparbankenalingsas.se":[682],"sparbankenboken.se":[682],"snapphanebygdenssparbank.se":[682],"sidensjosparbank.se":[682],"swedbank.cn":[682],"swedbank.fi":[682],"falkenbergssparbank.se":[682],"homap.fr":[683],"coiffhair.com":[684],"northernpowergrid.com":[685],"signalrgb.com":[686],"snsbank.nl":[687],"pqs.app":[689],"sbab.se":[690],"aliciasuarez.net":[691],"unmardeconstelaciones.com":[691],"berevolk.com":[691],"patronatpremia.cat":[691],"ad-particles.com":[691],"aidaromero.com":[691],"anea.es":[691],"dibujos-animados.net":[691],"gestenaval.com":[691],"granibier.com":[691],"fh-aachen.de":[693],"syacon.com":[694],"robocoast.eu":[694],"community.tre.se":[695],"banquepopulaire.fr":[696],"chronext.de":[697],"ooekultur.at":[699],"igmetall.de":[700,701],"recettesetcabas.com":[702],"intercars.ro":[704,705],"guidepoint.com":[704],"hintertuxergletscher.at":[706],"nltraining.nl":[707],"consent.thetimes.com":[708],"vwfs.se":[709],"raffeldeals.com":[711],"stepstone.de":[712],"chillamo.com":[713],"hagengrote.de":[715],"gibson.com":[717],"cropp.com":[718,719],"novakid.pl":[720],"tingstad.com":[721],"kitsapcu.org":[722],"immohal.de":[723],"cruyff-foundation.org":[724],"tagus-eoficina.grupogimeno.com":[725],"sas.se":[726,727,728,729],"dietz-motoren.de":[730,731],"boligbeton.dk":[732],"pevgrow.com":[733],"essanews.com":[734,735,736,737],"domodi.pl":[734,735,736,737],"pysznosci.pl":[734,735,736,737],"benchmark.pl":[734,735,736,737],"nowydostawczy.pl":[735,736,737],"medikredyt.pl":[735,736,737],"cockta.eu":[738],"customuse.com":[739],"scaleway.com":[740],"pointcool-service.fi":[741],"brandenburgerbank.de":[742],"budenheimervb.de":[742],"donau-iller-bank.de":[742],"grafschafter-volksbank.de":[742],"hamburger-volksbank.de":[742],"hannoversche-volksbank.de":[742],"ihrziel.de":[742],"meine-vrbank.de":[742],"ostfriesische-volksbank.de":[742],"raiba-gr.de":[742],"raiba-gretha.de":[742],"raiba-idafehn.de":[742],"raiba-ndwa.de":[742],"raiba-neumarkt-opf.de":[742],"raiba-oberland.de":[742],"raiffeisenbank-bs.de":[742],"raiffeisenbank-elztal.de":[742],"rb-baunatal.de":[742],"rb-berghuelen.de":[742],"rb-frankenhardt-stimpfach.de":[742],"rb-frs.de":[742],"rb-graevenwiesbach.de":[742],"rb-lauf.de":[742],"rb-mst.de":[742],"rb-muenchen-nord.de":[742],"rbk-haag-gars.de":[742],"rbkalbe-bismark.de":[742],"rbrodenbach.de":[742],"rv-banken.de":[742],"rvb-bad-staffelstein.de":[742],"rvbankries.de":[742],"rvbfresena.de":[742],"skb-buehlertal.de":[742],"vb-brandoberndorf.de":[742],"vb-loebau-zittau.de":[742],"vbbh.de":[742],"vbbs.de":[742],"vbgeest.de":[742],"vbol.de":[742],"vbrb.de":[742],"voba-ermstal-alb.de":[742],"voba-glm.de":[742],"voba-niedergrafschaft.de":[742],"voba-rll.de":[742],"vobadhk.de":[742],"volksbank-albstadt.de":[742],"volksbank-anroechte.de":[742],"volksbank-boerde-bernburg.de":[742],"volksbank-dettenhausen.de":[742],"volksbank-filder.de":[742],"volksbank-hameln-stadthagen.de":[742],"volksbank-magdeburg.de":[742],"volksbank-muensingen.de":[742],"volksbank-neckartal.de":[742],"volksbank-nordschwarzwald.de":[742],"volksbank-raiffeisenbank-regensburg-schwandorf.de":[742],"volksbank-ulrichstein.de":[742],"volksbank-versmold.de":[742],"volksbank-wissmar.de":[742],"volksbank-wittenberg.de":[742],"vr-bank-online.de":[742],"vr-banknordeifel.de":[742],"vr-bayernmitte.de":[742],"vr-dachau.de":[742],"vr-heimatbank.de":[742],"vr-mb.de":[742],"vr-miba.de":[742],"vr-neuburg-rain.de":[742],"vrbank-in-thueringen.de":[742],"vrbank-mkb.de":[742],"vrbank-suedwestpfalz.de":[742],"vrbank-sww.de":[742],"vrbankabd.de":[742],"vrbanknord.de":[742],"vrbsw.de":[742],"vrla.de":[742],"vvrbank-krp.de":[742],"eb.de":[742],"edekabank.de":[742],"evenordbank.de":[742],"meine-bank-no.de":[742],"pax-bkc.de":[742],"psd-muenchen.de":[742],"rikstoto.no":[743],"lmarena.ai":[745],"sport-kessler.com":[746],"airbrush.com":[747],"jorgitoluna.com":[748],"webull.com":[749],"brawl360.com":[750,751],"dedeman.ro":[752],"1001renkaat.com":[753],"bandenleader.be":[753],"centralepneus.ch":[753],"pneuleader.sk":[753],"pneumaticileader.it":[753],"reifenleader.ch":[753],"dailygame.at":[754],"gold.ac.uk":[755],"e-jumbo.ro":[756],"cookie.bmgproductionmusic.com":[757],"shop-sks.com":[758],"edition.cnn.com":[759],"cristelageorgescu.ro":[760,761,767,768,769],"wawlist.com":[760,761,772,773],"zdravenportal.eu":[760,774,788,794],"kirannewsagency.com":[760,799],"kooora4livs.com":[760],"bestjavporn.com":[760,805],"deutschaj.com":[760],"flory4all.com":[760],"geniusjw.com":[760],"ideas0419.com":[760],"velicu.eu":[760],"thailandopen.org":[760,816,817,818,819,820],"infokik.com":[760,816,817,818],"jafekri.com":[760,816,817,818],"satcesc.com":[760,791,799,822,863],"bimiacg.net":[760],"blueraindrops.com":[760,905],"indianhealthyrecipes.com":[760,772,909],"manhwahentai.me":[760],"mostrodifirenze.com":[760],"shaamtv.com":[761],"opportunitydesk.org":[762,764],"jnews5.com":[763,777,815],"sertracen.com.pa":[763,777],"blogvisaodemercado.pt":[763,777],"formatatmak.com":[763,777],"onlineonderdelenshop.nl":[763,777],"hellokpop.com":[763,777],"neuroteam-metz.de":[763,777],"evreporter.com":[763,777],"rozbor-dila.cz":[763,777],"projektowanie-wnetrz-online.pl":[764,771],"easyayurveda.com":[764,777,885,910],"atlas-geografic.net":[765,770,771],"unikampus.net":[765],"exclusifvoyages.com":[765,789],"gamershit.altervista.org":[765],"gagetmatome.com":[765,789],"pcso-lottoresults.com":[765],"dngz.net":[765,768,929],"brownsboys.com":[766],"cyberspace.world":[766],"lendagames.com":[772],"krunkercentral.com":[772],"shinbhu.net":[772,780],"shinchu.net":[772,780],"fraudnavi.com":[774],"terramirabilis.ro":[774,824],"listatv.pl":[774],"adnan-tech.com":[774],"promotor-poz.kylos.pl":[774],"javjavhd.com":[775],"launchreliantcleaverriver.com":[776,781],"voeunbl0ck.com":[776,781],"voeunblk.com":[776,781],"agerpres.ro":[776],"sportnews.to":[778,889,900,901],"katholisches.info":[779],"gasobni.com":[780,845],"zhdcdn1.li":[780],"buzau.net":[780],"roztoczanskipn.pl":[780],"economictimes.indiatimes.com":[780,861],"dzwignice.info":[780],"all3do.com":[780,804],"do0od.com":[780,804],"ufret.jp":[780,886],"gplinks.co":[780],"kpopsea.com":[780],"espn.com":[780],"frstream.life":[780],"pttws.ptt.gov.tr":[782],"adpres.ro":[783],"economica.net":[784],"sarthaks.com":[784],"indiatimes.com":[784],"odiario.com":[784],"polsatnews.pl":[784],"novagente.pt":[784],"milenio.com":[784],"mashed.com":[784],"csid.ro":[785],"cittadinanza.biz":[785,800],"l2gamers.cl":[785,822],"world4.eu":[785,795,891,892,893],"bcs16.ro":[785],"onlinefreecourse.net":[786],"themebanks.com":[786],"neobux.com":[787],"top.howfn.com":[789],"nydailyquote.com":[789],"sokolow-mlp.pl":[790],"hansa-online.de":[792],"theflixertv.to":[793],"braziljournal.com":[795],"promotor.pl":[796],"gukjenews.com":[797],"mainframegurukul.com":[797],"clasicotas.org":[797],"artsy.net":[798],"amlesson.ru":[799,807],"zipcode.com.ng":[801,809],"blog.csdn.net":[802],"juejin.cn":[802],"kursnacukrzyce.pl":[803],"bongdaplus.vn":[806,835],"jfdb.jp":[808],"googleapis.com.de":[808,941],"emturbovid.com":[810],"marriedbiography.com":[811],"vgembed.com":[812,827,828],"bestcam.tv":[813],"technologyreview.jp":[814],"klartext-ne.de":[821],"nullforums.net":[821],"porntv.us":[821,846],"xxxtv.us":[821,846],"senpa.io":[823],"sbot.cf":[825,826],"astoryofmasasstruggles.com":[829],"jetv.xyz":[830,924],"rabbitstream.net":[831],"studyadda.com":[832,833],"bharatavani.in":[834],"mrbenne.com":[836,837,838],"hiphopa.net":[839],"weibo.com":[840],"foxaholic.com":[841,898],"cool-tv.net":[842],"dollardescent.net":[843],"armdb.org":[844],"klubnichka.live":[844],"kinobro.online":[844],"myru.top":[844],"smotritv.su":[844],"voha.tv":[844],"vsetv.click":[844],"callistanise.com":[844],"bysefujedu.com":[844],"bejson.com":[848],"jailbreakchangelogs.xyz":[849],"lofi-nopixel.com":[850],"lofi-onx.com":[850],"metacritic.com":[851],"forums.hfboards.com":[852],"fragrantica.com":[852],"ev.io":[852],"gameknot.com":[852],"pro-football-reference.com":[852],"afropunk.com":[852],"essence.com":[852],"gearside.com":[853],"mzk.starachowice.eu":[854],"kashmirobserver.net":[855],"winaero.com":[856],"intramed.net":[857],"fabricjs.com":[858],"videohelp.com":[859],"polygon.com":[860,864],"wizcase.com":[862],"tunovelaligera.com":[865,866],"zdnet.de":[867],"neowin.net":[869],"clk.ink":[870],"verpornocomic.com":[871],"nakedcapitalism.com":[872],"gamebanana.com":[873,874],"unidivers.fr":[875],"m4uhd.net":[876],"mdlinx.com":[877],"dxmaps.com":[878],"thehouseofportable.com":[879],"mobiflip.de":[880],"titanic-magazin.de":[880],"der-postillon.com":[880],"perlentaucher.de":[880,948],"serieslyawesome.tv":[880],"wallauonline.de":[880],"masrawy.com":[881],"smokingmeatforums.com":[882],"broncoshq.com":[882,921],"as-selection.net":[883],"thegearhunt.com":[884],"rottentomatoes.com":[887],"utour.me":[888],"khou.com":[890],"sklep-agroland.pl":[894],"cssreference.io":[895],"revistavanityfair.es":[896],"sidereel.com":[897,917],"the-scorpions.com":[899],"picallow.com":[902],"realpython.com":[903,904],"fflogs.com":[906],"wildstarlogs.com":[906],"aberdeennews.com":[907],"alamogordonews.com":[907],"blueridgenow.com":[907],"cantonrep.com":[907],"chieftain.com":[907],"cincinnati.com":[907],"cjonline.com":[907],"commercialappeal.com":[907],"courier-journal.com":[907],"courier-tribune.com":[907],"courierpress.com":[907],"dailycomet.com":[907],"delawareonline.com":[907],"desertsun.com":[907],"devilslakejournal.com":[907],"hattiesburgamerican.com":[907],"hoosiertimes.com":[907],"jconline.com":[907],"livingstondaily.com":[907],"lubbockonline.com":[907],"montgomeryadvertiser.com":[907],"palmbeachdailynews.com":[907],"pekintimes.com":[907],"pnj.com":[907],"poughkeepsiejournal.com":[907],"progress-index.com":[907],"recordnet.com":[907],"salina.com":[907],"shelbystar.com":[907],"tcpalm.com":[907],"visaliatimesdelta.com":[907],"zanesvilletimesrecorder.com":[907],"pixwox.com":[908],"shortform.com":[911],"theonegenerator.com":[912],"powerline.io":[913],"flixrave.to":[914,916],"hdtoday.so":[914,915,916],"aboutchromebooks.com":[917],"winhelponline.com":[917],"xhtotal.com":[918],"marinetraffic.com":[919],"galinos.gr":[920],"thegamer.com":[922,923],"arrax.io":[925],"theasianparent.com":[926],"tweaking4all.com":[927],"puzzle-battleships.com":[928],"puzzle-hitori.com":[928],"puzzle-shingoki.com":[928],"puzzle-aquarium.com":[928],"puzzle-kakurasu.com":[928],"puzzle-futoshiki.com":[928],"puzzle-yin-yang.com":[928],"fightful.com":[930],"unknowncheats.me":[931],"filiser.eu":[934],"tmnascommunity.eu":[935],"fanfictionero.com":[937],"theintercept.com":[938],"canuckaudiomart.com":[939],"fitandwell.com":[940],"marieclaire.com":[940],"petsradar.com":[940],"techlearning.com":[940],"tvtechnology.com":[940],"camereliveromania.ro":[942],"docs.paloaltonetworks.com":[943],"dejure.org":[944,945],"snowcrows.com":[946],"tvivu.com":[947]},"not":{}});
