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
})({"fixes":[["click",["[title=\"Manage Cookies\"]"]],["click",["[title=\"Reject All\"]"],"","1000"],["click",["button.sp_choice_type_11"]],["click",["button[aria-label=\"Accept All\"]"],"","1000"],["click",["button#cmp-consent-button"],"","2500"],["click",[".terms-conditions button.transfer__button"]],["click",[".fides-consent-wall .fides-banner-button-group > button.fides-reject-all-button"]],["local","cv:cookiesAllowed","{\"mandatoryCookies\":true,\"statsCookies\":false,\"marketingCookies\":false}"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:5}","1year"],["local","cookies_settings","{\"json\":{\"state\":\"only-essential\"}}"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["click",[".accept[onclick=\"cmpConsentWall.acceptAllCookies()\"]"],"","1000"],["cookie","gsbbanner","closed"],["cookie","sncc","P%3D15%3AV%3D33.0.0%26C%3DC01%26D%3Dtrue","","","domain","biomedcentral.com"],["cookie","sncc","P%3D17%3AV%3D54.0.0%26C%3DC01%26D%3Dtrue","","","domain","link.springer.com"],["cookie","sncc","P%3D71%3AV%3D9.0.0%26C%3DC01%26D%3Dtrue","","","domain","apress.com"],["cookie","sncc","P%3D144%3AV%3D10.0.0%26C%3DC01%2CC02%2CC03%2CC04%2CC05%2CC06%26D%3Dtrue","","","domain","scientificamerican.com"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","visme_cookies_settings","{\"analytics\":false,\"advertisement\":false,\"functionality\":false}","","","domain","visme.co"],["cookie","visme_cookies_use","no","","","domain","visme.co"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","cc","{%22disagreement%22:[%22ad%22%2C%22visit%22]%2C%22creation%22:$now$%2C%22update%22:$now$}","","","domain","mediapart.fr"],["cookie","OptanonConsent","groups=C0003%3A0%2CC0004%3A0%2CC0002%3A0%2CC0001%3A1","","","domain","www.saal-digital.de"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","www.saal-digital.de"],["cookie","gdpr","-ga-ads-fbp-htj-yt","2629743"],["local","cookie-data","{\"version\":\"20210906\",\"value\":\"-ga-ads-fbp-htj-yt\"}"],["cookie","eupubconsent-v2","CQUX_xAQUX_xAAcABBENByFgAAAAAAAAABpYAAAAAAGhAAgADgBOAP3AhWEgRAALAAqABwADwAIAAZAA0AB4AEwAKQAVQA3gB-AEIAI4ATQAwwBlADnAHcAP0Af4BJQC-gHtASIAnYBQ4C2AF5gMuAbGBBgCF4qAGAEwARwB7RkAMAJgAjgD2jgA0ADgAPADQAI4AhAD9wIVjoEYACwAKgAcABAADIAGgAPAAmABSACqAG8APwAmgBOADDAGUANEAc4A7gB-gD_AIsAR0AkoB7QEWAIvASIAnYBQ4C2AF5gMsAZcBBggADAAeAGgCFZCAaAAsAJgAVQA3gCOAHOAO4Af4BfQD2gIWARYBBgkADAHcAywB-5KAcAAsADgAPAAmABSACqAI4BCwCLAEXgJEAWwAvMCDBQASAI4ATgA7gD_gKkAVkA_cCFYELykB4ABYAFQAOAAgABkADQAHgATAApABVAD8AMoAaIA5wB-gEWAI6ASUAuoB7QELAIvASIAnYBQ4C2AF5gMsAZcBBgsAYAAeABkAFQAQgAkABsAEcAKQAdwBRQCmgF2AMIAZwA04B1QD2gIFAQsAtgBj4DYwICgQwA.YAAAAAAAAAAA","1year"],["local","user_consent","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","apex__cookiePreferences","Operational"],["local","glue.CookieNotificationBar","[{\"category\":\"2A\",\"date\":\"$currentISODate$\",\"eea\":true,\"siteId\":\"ai.google.dev\",\"status\":\"ACCEPTED\"}]"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","USE_COOKIE_CONSENT_STATE","{\"firstParty\":true,\"thirdParty\":false,\"necessary\":true}"],["click",[".js_cookie_content button[data-cookie_consent=\"0\"]"],"","1000"],["cookie","CookieConsent","{stamp:'',necessary:true,preferences:false,statistics:false,marketing:false,method:'explicit'}"],["cookie","cookie-preferences","eyJ2ZXJzaW9uIjoiMjAyNTA1MDciLCJmdW5jdGlvbmFsIjp7ImNhIjp0cnVlfSwiYW5hbHl0aWNhbCI6eyJhdyI6ZmFsc2UsImNlIjpmYWxzZSwiZGQiOmZhbHNlLCJnYSI6ZmFsc2UsIm9wIjpmYWxzZSwidHAiOmZhbHNlfSwibWFya2V0aW5nIjp7ImZiIjpmYWxzZSwiZ21wIjpmYWxzZSwiaW4iOmZhbHNlLCJqcyI6ZmFsc2UsImtrIjpmYWxzZSwibGkiOmZhbHNlLCJtYSI6ZmFsc2UsInJkIjpmYWxzZSwic2MiOmZhbHNlLCJzdCI6ZmFsc2UsInR0IjpmYWxzZX19","","","reload","1"],["local","cookieConsent","{\"performance\":false,\"functionality\":false,\"advertising\":false}"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["local","cookieConsent","{\"analytics\":false,\"functional\":false,\"marketing\":false}"],["cookie","cookieconsent_status","deny","",""],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["stopListener","DOMContentLoaded","cookieConsent"],["cookie","OptanonConsent","groups=1%3A1%2C2%3A0%2C3%3A1%2C4%3A0%2C5%3A1%2CBG57%3A0%2CBG58%3A0%2CBG59%3A0","1year"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","opt_out","analyse,werbe"],["cookie","STYXKEY_your_privacy_settings","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%221%22%2C%22advanced%22%3A%220%22%7D","1year","","reload","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0%2CC0005%3A1","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["button[id=\"rejectAll\"]"],"","1000"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","AtomStore[COOKIES_ACCEPTED]","1","1year","","reload","1"],["cookie","AtomStore[FUNCTIONAL_COOKIES_ACCEPTED]","1","1year"],["cookie","AtomStore[MARKETING_COOKIES_ACCEPTED]","0","1year"],["cookie","euconsent-v2","CPxurkAPxurkAAHABBENDVCgAP8AAE4AAAiQIkNf_X_fb2vj-_p99_t0eY1P9_6_t6wzjheNk-8NyZ_X_J4Xp2M6rB34pqIKuR4kunLBIQdlHGHcTUgg4IkFoSPsYk2MizJKJ7JEmlMbE2dYGG9vn8TT-ZKY70__f__zvn-r___97oAAhCAABAAAAAgAAIAAAgAIAAAAAAAAAAAAAAAAAAAAAAAADA4tAsy0bqaFsHT0Lpo4igRGjCuJWoBQGUQCwtkBhmTPCnZHAR-wnUAAxAADBByGAFEaAICCIIAkKgIkEOBAqJAIdAACgAUIBAFRIgEoiLAQCAA0B8PAKKAJSLGDKhIidcCMKxIPu-QAAEAQAAIAAQAAAABAJCgAYAAiCgGgAwABEFARABgACIKAqADAAEQUBkAGAAIgoDwAMAARBQIQAYAAiCgTAAwABEFAqABgACIKAAAA.f-AACcAAAAAA","","","domain","mundodeportivo.com"],["click",["[data-paywall-notifier=\"consent-agreetoall\"]"],"","1000"],["cookie","cookiepreferences","necessary#true|marketing#false"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:true%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:1}","1year","","reload","1"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["cookie","consent_identifier","16f69085-c6f2-42f6-a4cd-807b24a37c0b","","","reload","1"],["cookie","consent_setting","analytics%3A0%7Cfunctional%3A1%7Cmarketing%3A0"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_save"],"","1000"],["cookie","zdf_cmp_client","{%22version%22:%22v1%22%2C%22iteration%22:1%2C%22consents%22:[{%22id%22:%22personalisierung%22%2C%22value%22:false}%2C{%22id%22:%22socialMedia%22%2C%22value%22:true}%2C{%22id%22:%22instagram%22%2C%22value%22:true}%2C{%22id%22:%22twitter%22%2C%22value%22:true}%2C{%22id%22:%22facebook%22%2C%22value%22:true}%2C{%22id%22:%22drittsysteme%22%2C%22value%22:true}%2C{%22id%22:%22erforderlich%22%2C%22value%22:true}%2C{%22id%22:%22erfolgsmessung%22%2C%22value%22:true}]}"],["click",["#pubtech-cmp #pt-close"]],["cookie","acepta_cookie","acepta","",""],["cookie","acceptedCookies","{\"necessary\":true,\"functionallity\":true,\"analysis\":false,\"marketing\":false}"],["cookie","cn-cc","%7B%22ccGoogleTagManager%22%3Afalse%2C%22ccGA4%22%3Afalse%2C%22ccSalesviewer%22%3Afalse%7D"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0005%3A1%2CC0002%3A0%2CC0004%3A0%2CC0003%3A0","1year","","reload","1","domain","mesta.net"],["cookie","cookieConsent","{%22essential%22:true%2C%22tracking%22:false%2C%22marketing%22:false}"],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","umr-data-consent","{%22essential%22:true%2C%22functional%22:null%2C%22statistics%22:false%2C%22marketing%22:false}"],["click",["button[title=\"Accepter\"]"]],["click",[".btns-container > button[title=\"Tilpass cookies\"]"],"","1000"],["click",["2000",".pm-main > .type-box:nth-of-type(1) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(2) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(3) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(4) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100","button.sp_choice_type_SAVE_AND_EXIT"]],["cookie","tracking-preferences","{%22destinations%22:{%22Amplitude%22:false%2C%22Braze%20Cloud%20Mode%20(Actions)%22:false%2C%22Braze%20Web%20Mode%20(Actions)%22:false%2C%22FullStory%22:false%2C%22Hindsight%22:false%2C%22Impact%20Partnership%20Cloud%22:false%2C%22Oura%20Marketing%20Id%20Middleware%20(Oura)%22:false%2C%22Statsig%22:false%2C%22Visual%20Tagger%22:false%2C%22Webhooks%22:false%2C%22Facebook%20Conversions%20API%20(Actions)%22:false%2C%22Google%20Tag%20Manager%22:false%2C%22Snap%20Conversions%20Api%22:false}%2C%22custom%22:{%22functional%22:false%2C%22marketing%22:false%2C%22advertising%22:false}}"],["cookie","website_privacycookie_relaunch","accetta"],["cookie","website_privacycookie","accetta"],["cookie","cookiepolicy","1-1722973184631"],["click",["h2 ~ div[class^=\"_\"] > div[class^=\"_\"] > a[rel=\"noopener noreferrer\"][target=\"_self\"][class^=\"_\"]:only-child"]],["cookie","OptanonConsent","groups=1%3A1%2C2%3A0%2C3%3A1%2C4%3A0%2CV2STACK42%3A0"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","plenty-shop-cookie","{\"necessary\":{\"amazonPay\":true,\"consent\":true,\"consentActiveStatus\":true,\"externalId\":true,\"session\":true,\"csrf\":true,\"paypal-cookies\":true},\"tracking\":{\"googleanalytics\":false,\"bingads\":false},\"marketing\":{\"googleads\":false,\"facebookpixel\":false,\"pinterest\":false},\"media\":{\"reCaptcha\":true},\"convenience\":{\"languageDetection\":false}}"],["cookie","disclaimer","2015040809"],["cookie","ConsentCookie","required:1,functional:1,analytic:0"],["cookie","CookiePermissionInfo","{\"LastModifiedDate\":\"1\",\"ExpirationDate\":\"1\",\"Allow\":true,\"CategoryPermission\":[{\"Category\":\"Cat.8\",\"Permission\":true},{\"Category\":\"Cat.9\",\"Permission\":true},{\"Category\":\"Cat.10\",\"Permission\":false},{\"Category\":\"Cat.12\",\"Permission\":false}]}"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","sve_cc_options","{\"values\":[{\"key\":\"necessary\",\"checked\":true},{\"key\":\"ad_storage\",\"checked\":false},{\"key\":\"analytics_storage\",\"checked\":false},{\"key\":\"functionality_storage\",\"checked\":false}],\"version\":\"2023-1\",\"timestamp\":1}"],["click",[".ReactModal__Overlay button[class*=\"terms-modal_done__\"]"]],["cookie","cookiesRules","{\"analytics\":false,\"personalized\":false,\"ads\":false}"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["cookie","OptanonConsent","groups=BG117%3A1%2CC0001%3A1%2CC0003%3A1%2CC0002%3A1%2CSPD_BG%3A1%2CC0004%3A1"],["cookie","consentUUID","a1751fd7-1671-4239-982b-e9ae1abe6cc3_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["set","_iub.cs.options.callback.onConsentRejected","noopFunc"],["set","_iub.cs.options.callback.onConsentFirstRejected","noopFunc"],["click",["button.iubenda-cs-close-btn"]],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","nmcmpv2","{\"ad\":0,\"analytics\":0,\"functionality\":0,\"personalization\":0,\"security\":0}"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","tv2reg_cookie_consent","{\"revision\":1,\"consent\":[{\"handle\":\"necessary\",\"value\":true},{\"handle\":\"functional\",\"value\":false},{\"handle\":\"statistics\",\"value\":false},{\"handle\":\"preferences\",\"value\":false},{\"handle\":\"marketing\",\"value\":true}]}"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","CookieConsent","{stamp:%27WpKgN4qzUCpEZsz6QOUxyXrv30fnb7GdP7uhCS2+tW4zpN9MSRfCig==%27%2Cnecessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1%2Cutc:$now$}"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["button.button__skip"]],["set","_gtm.consent.cm.strategy.options.cmpay.enabled","false"],["cookie","cookie-preferences","{%22necessary%22:true%2C%22marketingAndAnalytics%22:false%2C%22functional%22:false%2C%22advertising%22:false}","","","reload","1","domain","app.idagio.com"],["cookie","cookie-preferences","{%22necessary%22:true%2C%22marketingAndAnalytics%22:false%2C%22functional%22:false%2C%22advertising%22:false}","","","reload","1","domain","www.idagio.com"],["click",["a.cmptxt_btn_no"],"","1000"],["cookie","Cookie","accept_cookies,,","","","reload","1"],["cookie","general_cookie_consent",""],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["click",["button[data-cc-action=\"accept\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["cookie","acceptedCookies","{\"strictlyNecessary\":true,\"marketingCookies\":false}"],["click",["a.cookie-permission--accept-button"],"","1600"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year","","","domain","automobiles.honda.com"],["cookie","OptanonConsent","groups=C0001:1,C0002:1,C0003:1,C0004:1","1year","","","domain","automobiles.honda.com"],["click",["button[data-testid=\"buttonCookiesAccept\"]"],"","1500"],["cookie","pref","%7B%22t%22%3A%22explicit%22%2C%22f%22%3Afalse%2C%22a%22%3Afalse%2C%22m%22%3Afalse%7D"],["cookie","cookie-perms","2%3A$now$%7Cf","","","domain","stripe.com"],["click",["button.sc-9a9fe76b-0.jgpQHZ"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button[data-js=\"cookieConsentReject\"]"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["button[onclick=\"Didomi.setUserDisagreeToAll();\"]"],"","1000"],["click",["button.decline-button"],"","1000"],["click",["button[data-testid=\"cookies-politics-reject-button--button\"]"],"","1000"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","CookieConsentSyreta","eyJ2ZXJzaW9uIjoxLCJjYXRlZ29yeSI6WyIxIl19"],["cookie","cc_cookie","{\"categories\":[\"necessary\"],\"level\":[\"necessary\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false,\"consent_date\":\"$currentISODate$\",\"consent_uuid\":\"a3cbbb35-63e1-4ee9-ab8c-b327fd3a863e\",\"last_consent_update\":\"$currentISODate$\"}"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",["button[title=\"Akzeptieren & Weiter\"]"],"","1000"],["click",["button[title=\"Accept & Continue\"]"],"","1000"],["cookie","consent_settings","{\"consentAnalytics\":false,\"consentMarketing\":false\"lastUpdated\":1}"],["click",["button[onclick=\"CookieInformation.declineAllCategories()\"]"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["click",["button[title=\"Alle Cookies akzeptieren\"]"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","tavex_cookie_consent","{\"necessary\":true,\"preference\":false,\"marketing\":false,\"statistic\":false}"],["click",["button#truste-consent-required"],"","1000"],["cookie","cookie-agreed","2","",""],["cookie","cookiesSettings","{\"necessary\":true,\"preferential\":false,\"analytics\":false,\"marketing\":false}","","","reload","1"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button.blp-cookie-notice__btn--reject"],"","1000"],["cookie","wc__cookie-consent","{\"functionality\":false,\"performance\":false,\"tracking\":false}"],["cookie","userCookieConsent-145","{\"1\":true,\"2\":false,\"3\":false}"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","user_cookie_consent","{\"essential\":true,\"analytics\":false,\"social\":false}"],["click",["button[aria-label=\"Vypnúť personalizáciu\"]"],"","1000"],["click",["button#popin_tc_privacy_button"],"","1000"],["click",["button#cb-RejectAll"],"","1000"],["click",["button[name=\"decline-all\"]"],"","1000"],["click",["button#saveCookieSelection"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookies_confirmed","1;2,3,4,5","","","reload","1"],["click",["button[aria-label=\"Reject all\"]"],"","1000"],["click",["div#consent_prompt_reject"],"","1000"],["click",["button.cookieselection-confirm-necessary"],"","2500"],["click",["button.btn--white.l-border.cookie-notice__btn"],"","1000"],["click",["a#bstCookieAlertBtnNecessary"],"","1000"],["cookie","cookie_accepted","{\"first_option\":true,\"second_option\":false}"],["click",["button.ch2-deny-all-btn"],"","1500"],["cookie","anthropic-consent-preferences","{\"analytics\":false,\"marketing\":false}","","","reload","1"],["cookie","BIH-Cookie","requiredCookies"],["cookie","COOKIES_SETTINGS_N","technicalallowed"],["click",["a[aria-label=\"Continue without accepting\"]"],"","1000"],["click",["a[data-mrf-role=\"userPayToReject\"]"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["cookie","cookie-agreed-categories","[\"necesare_de_functionalitate\"]"],["click",["button#c-s-bn"],"","1000"],["click",["a[data-cookies-action=\"accept\"]"],"","1000"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","gen_consent","{\"choices\":{\"site-improve\":false,\"google-analytics\":false,\"google\":false,\"watchity\":false,\"twitter\":false}}"],["click",["a[onclick=\"denyCookiePolicyAndSetHash();\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["cookie","_consentik_cookie","[{\"categoriesSelected\":[\"necessary\"]}]"],["click",["a.cc-deny"],"","1000"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","UN_cookie_consent_v2","%7B%22marketing%22%3A0%2C%22statistics%22%3A0%2C%22personalization%22%3A0%2C%22time%22%3A1%2C%22id%22%3A%221%22%7D","","","reload","1"],["click",["button[aria-disabled=\"false\"]"],"","1000"],["click",["button.dp_accept"],"","1000"],["cookie","cookie-consent","given"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["cookie","cds_cs","{\"cookies\":{\"cookies_performance_analytics\":0,\"cookies_functional\":0,\"cookies_marketing_targeting\":0},\"version\":6,\"all\":0}"],["click",["button.btn.btn-success"],"","750"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["cookie","COOKIE_CONSENT","{\"technical-cookies\":true,\"analytics\":false,\"ads\":false}"],["cookie","cookie_setting","{\"functional\":true,\"analytic\":false}"],["cookie","user_agree_to_save","true","",""],["cookie","userPrivacyCookie","{\"analytics\":{\"enabled\":false,\"date\":1},\"marketing\":{\"enabled\":false,\"date\":1}}"],["cookie","allow-cookies","essential-only"],["click",["span.btn-btn-save"],"","1500"],["click",["button[data-action=\"disallow-all\"]"],"","1000"],["local","consent","{\"version\":1,\"consent\":{\"essential\":\"1\",\"analytics\":0,\"marketing\":0,\"external\":\"1\"}}"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["button.cookie-consent__button--decline"],"","1000"],["click",["button.cn-decline"],"","1000"],["click",["button#js-gateaux-secs-deny"],"","1500"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",[".cvcm-cookie-consent-settings-basic__learn-more-button"],"","600"],["click",[".cvcm-cookie-consent-settings-detail__footer-button"],"","750"],["local","iracingCookieSettings","{\"performance-cookies\":false,\"functional-cookies\":false,\"marketing-cookies\":false}"],["click",["span.ucm-popin-close-text"],"","1000"],["cookie","cookieconsent_mode","[]"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["cookie","orejime","{\"google-analitics\":false,\"wordpress\":true}"],["cookie","_notified_","Cookies verified:"],["click",["button#declineButton"],"","1000"],["click",["a[fs-cc=\"deny\"]"],"","1000"],["click",["button[data-test-id=\"decline-button\"]"],"","2400"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["cookie","razzi_newsletter_popup_prevent","$now$"],["click",["button#consent_wall_optout"],"","1000"],["cookie","hide-gdpr-bar","true","",""],["cookie","gdpr-opt-ins","[]"],["cookie","gdpr-categories","[%22required%22]"],["click",["button#tarteaucitronDenyAll"],"","1000"],["cookie","csrv_cookie_consent","{\"essential\":true,\"ad_storage\":false,\"analytics_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false}"],["cookie","cookienote","set"],["click",["button#wi-CookieConsent_Selection"],"","1000"],["click",["button#CookieInfoDialogDecline"],"","1000"],["click",["div.agree-mandatory"],"","1000"],["click",["button[aria-label=\"deny cookies\"]"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["local","CXAgreeTerms","{\"agreed\":true}"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["button[data-action=\"basic-cookie\"]"],"","1000"],["click",["button[data-cookie_version=\"true3\"]"],"","1000"],["cookie","cookiebar","marketing=0&statistic=0","","","reload","1"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["click",["button#cookieAccept"],"","1000"],["cookie","orejime","{\"system\":false,\"google-analytics\":false}"],["click",["button#elc-decline-all-link"],"","1000"],["click",["button#consent-reject-all"],"","1000"],["click",["button#accept-all-cookies"],"","1000"],["click",["button[aria-label=\"Reject\"]"],"","1000"],["click",["a#reject-button"],"","700"],["click",["a#reject-button"],"","900"],["cookie","cookie_consent","necessary=granted&marketing=denied&functional=denied"],["click",["button.essentialCat-button"],"","3600"],["cookie","cookies_and_content_security_policy","[]"],["cookie","cookieConsentPrefs","{\"cg_essential\":1,\"cg_analytical\":0,\"cg_marketing\":0,\"expire\":1,\"secure\":1}"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["click",["button[aria-label=\"Rechazar\"]"],"","1000"],["cookie","fyCcDecision","{\"ccStatistics\":false}"],["click",["button#gr-btn-agree"],"","1000"],["cookie","CookieScriptConsent","{\"action\":\"reject\",\"consenttime\":1,\"categories\":\"[]\"}"],["click",["button[onclick*=\"(()=>{ CassieWidgetLoader.Widget.rejectAll\"]"],"","1000"],["click",["button#zdf-cmp-deny-btn"],"","1000"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["cookie","okosgazdi_gdpr_cookies_accepted_list","{\"0\":\"necessary\"}"],["cookieAndReload","okosgazdi_gdpr_cookies_state_agreed","1","",""],["click",["a.aanvaarden.green.active"],"","1000"],["click",["button[aria-label=\"Only necessary\"]"],"","1000"],["click",["button[data-action=\"reject\"]"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["click",["button.it-cc__button-decline"],"","1000"],["click",["button#btn-accept-cookie"],"","1000"],["cookie","Cookie_Consent","1%2C1%2C1%2C0%2C0"],["click",["a.footer-cookies-button-save-all"],"","1000"],["local","cookieSelection","[true,false,false]"],["click",["button#js_keksNurNotwendigeKnopf"],"","1000"],["local","btdm.cookies","[0,1]"],["cookie","ongeo_cookie","{\"cookies-necessary\":true,\"cookies-preferences\":false,\"cookies-analytical\":false,\"cookies-marketing\":false,\"cookies-other\":false}"],["click",[".show.modal .modal-dialog .modal-content .modal-body #cookieStart input[onclick=\"wsConsentDefault();\"]"],"","1000"],["click",["button.js_cookie-consent-modal__disagreement"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["cookie","cookies_consent_reco","false","",""],["cookie","cookies_consent_performance","false","",""],["cookieAndReload","cookies_consent_targeting","false","",""],["cookie","cookies_consent_set","$now$"],["cookie","wpconsent_preferences","{\"essential\":true,\"statistics\":false,\"marketing\":false}"],["cookie","bmf_bstage_accept_cookie","{\"e\":true,\"f\":false,\"a\":false,\"d\":1}"],["click",[".cookie-warning-active .cookie-warning-wrapper .gdpr-cookie-btns a.gdpr_submit_all_button"],"","1000"],["cookie","cookieSettings","{\"essential\":true,\"functional\":false,\"analytical\":false,\"advertising\":false}","","","reload","1"],["cookie","cookie.setting","basic"],["click",["pnl-cookie-wall-widget >>> button.pci-button--secondary"],"","2500"],["cookie","cookie_preferences","{\"advertising\":false,\"analytics\":false,\"version\":2}"],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["[id=\"CybotCookiebotDialogBodyButtonDecline\"]"],"","2000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0","","","domain",".wrc.com"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain",".wrc.com"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:false}","1year"],["local","cookie-consent","{\"name\":\"cookie-consent\",\"default\":false,\"date\":\"$currentDate$\",\"permissions\":{\"ad_personalization\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\",\"functionality_storage\":\"granted\",\"security_storage\":\"granted\"}}"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","sparda.privacySettings","[\"necessary\",\"\",\"\",\"\"]"],["cookie","EGDATA_COOKIES_2","eyJnb29nbGVBbmFseXRpY3MiOmZhbHNlLCJzZWxmSG9zdGVkQW5hbHl0aWNzIjp0cnVlLCJnb29nbGVDb25zZW50Ijp7ImFkX3N0b3JhZ2UiOiJkZW5pZWQiLCJhZF91c2VyX2RhdGEiOiJkZW5pZWQiLCJhZF9wZXJzb25hbGl6YXRpb24iOiJkZW5pZWQiLCJhbmFseXRpY3Nfc3RvcmFnZSI6ImRlbmllZCIsImZ1bmN0aW9uYWxpdHlfc3RvcmFnZSI6ImdyYW50ZWQiLCJwZXJzb25hbGl6YXRpb25fc3RvcmFnZSI6ImRlbmllZCIsInNlY3VyaXR5X3N0b3JhZ2UiOiJncmFudGVkIn0sImFocmVmc0FuYWx5dGljcyI6ZmFsc2V9","","","domain",".egdata.app"],["click",["[id^=\"pg-\"][id*=\"shadow\"] >>> button#pg-accept-btn"]],["click",["cmp-banner >>> cmp-dialog >>> cmp-button >>> .button.button--primary"],"","1000"],["replaceText","script","(self","(()=>{let t,e=!1;const o=new MutationObserver(((e,o)=>{const c=t?.querySelector('cmp-button[variant=\"primary\"]');c&&(c.click(),o.disconnect())})),c={apply:(c,n,a)=>{const r=Reflect.apply(c,n,a);return!e&&n.matches(\"cmp-dialog\")&&(e=!0,t=r),o.observe(r,{subtree:!0,childList:!0}),r}};window.Element.prototype.attachShadow=new Proxy(window.Element.prototype.attachShadow,c)})();(self","sedCount","1"],["local","memegenqc-cookie-consent","{\"analytics\":false,\"advertising\":false,\"timestamp\":$now$}"],["cookie","lvh_cookies_accepted","{%22GB%22:[%22essential%22]}"],["local","cookieConsent","necessary,preferences"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["local","wistia_cookie_consent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["click",["button.btn.btn--privacy-primary"],"","1000"],["cookie","zenski_cmp","basic"],["cookieAndReload","cookie_agreement_level","IlJFUVVJUkVEIg=="],["cookieAndReload","cookie_agreement_level","FUNCTIONAL"],["cookie","cookie_consent","%7B%22functional%22%3A1%2C%22analytics%22%3A0%2C%22ads%22%3A0%7D","1day","","reload","1"],["click",[".hds-cc__target >>> .hds-cc__all-cookies-button"]],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","contextmenu"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","dragstart"],["stopOnRead","nocontextmenu"],["stopScript","document.onselectstart"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopOnRead","disableEnterKey"],["stopOnRead","document.ondragstart"],["stopListener","/contextmenu|select|copy/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onkeydown|oncopy|oncut"],["stopListener","","0x"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopOnRead","alert"],["stopScript","jQuery","contextmenu"],["stopInterval","debugger"],["removeAttribute","oncontextmenu","body"],["stopScript","disableSelection"],["stopListener","scroll"],["stopOnWrite","disableSelection"],["stopOnWrite","nocontext"],["stopScript","disableselect","reEnable"],["stopScript","document.ondragstart","document.oncontextmenu"],["stopListener","/^(?:contextmenu|copy|keydown)$/"],["removeAttribute","oncontextmenu|onselectstart|onselect|oncopy"],["stopScript","jQuery","Drupal"],["set","console.clear","undefined"],["stopOnStack","getSelection","quoty-public"],["stopScript","console.clear","contextmenu"],["set","devtoolsDetector","undefined"],["stopOnStack","Drupal.CTools.Modal.show","/(^(?!.*(injectedScript|makeProxy).*))/"],["stopListener","/contextmenu|keydown/"],["stopTimeout","concertAds"],["set","console.clear","noopFunc"],["stopEvalIf","AdBlocker"],["stopScript","jQuery","devtool"],["stopOnRead","devtoolsDetector"],["removeText","script","debugger"],["stopListener","mouseout","openLayer"],["removeText","script","stopPrntScr"],["removeText","script","contextmenu"],["removeText","script","/document.onkeydown|document.ondragstart/"],["stopListener","mouseleave"],["stopOnWrite","document.onkeydown"],["stopInterval","console.clear"],["stopTimeout","_detectLoop"],["answerFetch","/adsbygoogle|ad-manager/"],["stopListener","keydown","123"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["stopInterval","devtool"],["stopTimeout","devtool"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["set","document.onmousedown","noopFunc"],["stopScript","jQuery","hmwp_is_devtool"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopOnRead","getSelection"],["removeAttribute","oncopy|oncut"],["replaceText","script","\"copyRProtection\":true","\"copyRProtection\":false"],["replaceText","script","rcoverride < 1","false"],["removeText","script",".blockContextMenu"],["stopTimeout","adsbygoogle"],["replaceArgument","String.prototype.endsWith","0","","condition","/edit"],["removeText","script","reviveScroll","excludes","self.__next"],["stopScript","document.getElementById","advert-tester"],["stopListener","/^(?:contextmenu|copy|selectstart)$/"],["removeAttribute","oncopy"],["stopOnWrite","adBlockDetected"],["stopOnWrite","adMessage"],["stopScript","document.getElementById","block"],["set","checkAds","trueFunc"],["stopTimeout","w3ad"],["stopScript","document.getElementById","undefined"],["stopTimeout","bioEp.showPopup"],["stopOnRead","a1lck"],["stopTimeout","adsBlocked"],["stopOnWrite","addLinkToCopy"],["stopTimeout","NoAd","8000"],["stopTimeout","()","700"],["removeAttribute","oncontextmenu|onkeydown|onmousedown"],["stopOnRead","disableselect"],["stopOnRead","_sp_.mms.startMsg"],["stopListener","copy","getSelection"],["stopTimeout","offsetHeight"],["stopTimeout","adblock"],["stopScript","addEventListener","which"],["stopListener","/^(contextmenu|copy|dragstart|selectstart)$/"],["stopTimeout","null"],["stopOnRead","ABD"],["stopTimeout","{e(n,t,r)}","30000"],["stopTimeout","popup"],["stopScript","document.getElementById","banner"],["stopListener","/contextmenu|selectstart|copy/"],["set","document.oncontextmenu","undefined"],["stopListener","contextmenu","a"],["stopTimeout","adblocker"],["stopScript","$","copy"],["set","better_ads_adblock","null"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopListener","","_0x"],["set","f12lock","false"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","disable_hot_keys"],["set","document.onkeyup","null"],["set","document.ondragstart","null"],["stopTimeout","premium"],["removeAttribute","onkeydown|oncontextmenu","body"],["stopTimeout","blocked","1000"],["set","document.onkeydown","noopFunc"],["stopScript","event","stopPropagation"],["stopTimeout",".modal","1000"],["set","document.oncontextmenu","noopFunc"],["stopScript","$","AdBlock"],["stopScript","$","adBlock"],["stopOnWrite","admrlWpJsonP"],["set","document.ondragstart","noopFunc"],["set","document.onselectstart","noopFunc"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onselect|oncopy|onbeforecopy|onkeydown|onunload"],["stopListener","selectionchange","quill.emitter"],["stopOnWrite","document.body.oncopy"],["set","document.body.onmouseup","null"],["stopTimeout","&adslot"],["removeAttribute","oncopy|oncontextmenu|oncut|onpaste","input"],["set","canRunAds","true"],["stopScript","oncontextmenu","keydown"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopOnStack","String.prototype.charCodeAt","ai_"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopScript","document.addEventListener","keydown"],["fastInterval","Clipboard","1000","0.001"],["answerFetch","/googlesyndication|googletag/"],["stopWindows"],["stopOnRead","googletag"],["stopScript","document.createElement","admiral"],["removeText","script","btnHtml"],["fastTimeout","count"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["local","WkdGcGJIbEpiV0ZuWlVSaGRHRT0=","$remove$"],["set","console.clear","throwFunc"],["answerFetch","cloudflareinsights.com"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["removeText","script","/ctrlKey|clickNS|disableselect/","quitAfter","2000"],["set","nitroAds.loaded","true"],["removeText","script","ab927c49cf1b"],["stopListener","/contextmenu|selectstart|dragstart/"],["stopOnRead","FuckAdBlock"],["click",["#web-modal button.css-1d86b5p"]],["stopListener","contextmenu","return\"undefined\""],["removeText","script","/oncontextmenu|disableselect/"],["stopOnStack","player.pause","/stackDepth:(9|10).+https:[./0-9a-z]+\\/video\\.[0-9a-f]+\\.js:1\\d{2}:1.+\\.emit/"],["stopListener","mousedown","function(t)"],["replaceResult","String.prototype.trim","iframe","nonframe"],["removeText","script","clipboard_disabled"],["stopListener","mouseleave","showFbPopup"],["stopTimeout","FbExit","3000"],["removeClass","blurry","body > :not(.m-fbPopup)","stay"],["cookie","FTR_Article_PageView","2","",""],["replaceArgument","document.getElementById","0","json:\"header\"","condition","/^[A-Za-z]{12}$/"],["replaceText","script","timeLeft > 0","timeLeft = 0","includes","clearInterval"],["removeText","script",".offsetHeight"]],"sites":{"sourcepointcmp.bloomberg.com":[0,1,2],"bloomberg.com":[3,4],"wetransfer.com":[5,6],"carvertical.com":[7],"nos.pt":[8],"fof.se":[9],"kino.dk":[10],"screen.studio":[11],"1001games.com":[12,66,67],"1001spiele.de":[12,66,67],"auth.hbomax.com":[12,31],"mtvuutiset.fi":[12,47],"spillespill.no":[12,66,67],"thejournal.ie":[12,52],"zdnet.com":[12,51],"mesta.net":[12,81],"consent.uniladtech.com":[13,14],"capital.it":[15],"ilmattino.it":[15,16],"tiscali.it":[15],"ble.de":[17],"rki.de":[17],"biomedcentral.com":[18,129],"link.springer.com":[19],"apress.com":[20],"scientificamerican.com":[21],"larousse.fr":[22,93],"costcobusinessdelivery.com":[22,105],"visme.co":[23,24],"obi.de":[25],"obi-italia.it":[25],"mediapart.fr":[26,226],"www.saal-digital.de":[27,28],"veikkaus.fi":[29,30],"ditjesendatjes.nl":[32],"hvr-amazon.my.site.com":[33],"ai.google.dev":[34],"bildelaronline24.se":[35,36],"onderdelen24.be":[35,36],"pkwteile.de":[35,36],"moleson.rentalp.com":[37],"voelkner.de":[38],"asket.com":[39],"coolblue.be":[40],"indonesiabusinesspost.com":[41],"pompes-direct.com":[42],"engirank.eu":[43],"bioquelle.at":[44,232],"glow25.de":[45],"kampfkunst-herz.de":[45],"tcm-whieda.de":[45],"linsenplatz.de":[46],"exklusivladies.de":[48],"kussladies.de":[48],"ladies.de":[48],"latinaladies.de":[48],"osteuropaladies.de":[48],"tsladies.de":[48],"1a-finanzmarkt.de":[49],"christianconcern.com":[50],"takeaway.com":[53,54,55,210],"telekom.de":[56],"mcmcomiccon.com":[57],"observatornews.ro":[57],"proximus.be":[57,283],"proximus.com":[57],"videoland.com":[57],"rockpapershotgun.com":[58,59],"dlalakierni.pl":[60,61,62],"mundodeportivo.com":[63,64,112],"bensanitair.nl":[65],"goed.at":[68],"zdrowomania.pl":[69],"byinsomnia.com":[70],"handloteka.net":[70],"hiprom.pl":[70],"produkcjakartonow.pl":[70],"yoclub.pl":[70],"snowandrock.com":[71,72],"drimble.nl":[73],"beurs.nl":[73],"belegger.nl":[73],"mediaite.com":[73],"reifendirekt.ch":[73],"beko-group.de":[74],"continental-tires.com":[74],"slashdot.org":[74],"spar.hu":[75],"zdf.de":[76,277],"ilgiorno.it":[77],"algarvevacation.net":[78,79],"crossnative.com":[80],"paf.com":[82],"decathlon.fr":[83,144],"diverto.tv":[83],"leprogres.fr":[83],"lopinion.fr":[83],"rmcbfmplay.com":[83,113],"science-et-vie.com":[83,112],"med.uni-rostock.de":[84],"programme-tv.net":[85],"cmp.tek.no":[86,87],"ouraring.com":[88],"generali.at":[89,90],"bancaditalia.it":[91],"netzwelt.de":[92],"rtvnoord.nl":[94],"stilord.de":[95],"ls-tc.de":[96],"sogeti.com":[97],"postnl.nl":[98,307],"cmp.autobild.de":[99],"cmp.bz-berlin.de":[99],"glasgowworld.com":[100],"svepomoci.cz":[101],"tver.jp":[102],"canatura.com":[103],"e-pribory.cz":[103],"engaro.hu":[103],"dr-beckmann.com":[104],"falke.com":[104],"hypofriend.de":[104],"post.ch":[104],"rts.ch":[104],"autobild.de":[106],"macitynet.it":[107],"tomshw.it":[107,436],"tuttotech.net":[107],"ilgazzettino.it":[108,109,110],"ilmessaggero.it":[108,109,110],"cmpv2.fn.de":[111],"spp.nextpit.de":[111],"20minutos.es":[112],"beleggersbelangen.nl":[112],"cadenadial.com":[112],"decathlon.pl":[112],"europafm.com":[112],"footmercato.net":[112],"ghacks.net":[112],"ideal.es":[112],"krone.at":[112],"kurier.at":[112],"lasprovincias.es":[112],"latribune.fr":[112],"marmiton.org":[112],"noordhollandsdagblad.nl":[112],"techcrunch.com":[112],"slam.nl":[113],"shadow.tech":[113],"rtl.be":[113,144],"reviewingthebrew.com":[113],"reignoftroy.com":[113],"nomonday.pl":[114],"kleer.se":[115],"tvsyd.dk":[116],"suedtirolerjobs.it":[117],"cmp.tvspielfilm.de":[118],"biomarkt.de":[119],"theweather.net":[120],"linternaute.com":[121,122],"app.idagio.com":[123],"www.idagio.com":[124],"lz.de":[125],"gardengirls.de":[126],"webuildgroup.com":[127],"maz-online.de":[128],"paz-online.de":[128],"rga.de":[128],"rnd.de":[128],"meubles.fr":[130,131],"living24.pl":[130],"lamborghini.com":[132],"parkside-diy.com":[132],"radissonhotels.com":[132],"ricardo.ch":[132],"technologyfromsage.com":[132],"uber-platz.de":[132],"wallapop.com":[132],"workingtitlefilms.com":[132],"byutv.org":[133],"shop.schaette-pferd.de":[134],"automobiles.honda.com":[135,136],"brainmarket.pl":[137],"figma.com":[138],"stripe.com":[139],"negociardivida.spcbrasil.org.br":[140],"mymovies.it":[141,142],"taxscouts.com":[143],"ewmagazine.nl":[144],"laprovence.com":[144],"libertaddigital.com":[144],"wsp.com":[144],"usinenouvelle.com":[145],"reussir.fr":[146],"latamairlines.com":[147],"cmp.tag24.de":[148],"kreuzmayr.at":[149],"webtic.it":[150,194],"cubo-sauna.de":[151],"mbl.is":[151],"sp.stylevamp.de":[152,153],"sp.stylevamp.com":[153],"postfinance.ch":[154],"georgjensen.com":[155],"metro.fr":[156],"sklepy-odido.pl":[156],"rastreator.com":[156],"metro.ua":[157],"akkushop-schweiz.ch":[158],"chaussures.fr":[159],"ecipo.hu":[159],"tavid.ee":[160],"osprey.com":[161],"otpbank.ro":[162,193],"lekarna-bella.cz":[163,223],"lekarenvkocke.sk":[163],"eurofirmsgroup.com":[164],"bricklink.com":[165,183],"wooclap.com":[166],"jobs.siemens-healthineers.com":[167],"icverpleegkundige.com":[168],"vmock.com":[169],"simplea.sk":[170],"edf.fr":[171],"virbac.com":[171],"economiapertutti.bancaditalia.it":[172],"go-e.com":[173],"leuchtstark.de":[174,247],"paid.ai":[175],"topnatur.cz":[175],"whalesurfvpn.com":[175],"ter-as.pt":[176],"teringredients.es":[176],"ternordic.com":[176],"gehring-montgomery.com":[176],"lr-shop-direkt.de":[177],"dojusagro.lt":[178],"originalky.cz":[179],"get-in-engineering.de":[180],"cazenovecapital.com":[181],"bezirk-schwaben.de":[182],"bestinver.es":[184],"top-energie.fr":[185],"baabuk.com":[186],"console.anthropic.com":[187],"bihealth.org":[188],"wwz.ch":[189],"hoteldesartssaigon.com":[190],"computerhoy.20minutos.es":[191],"apfelpage.de":[192],"abt-sportsline.de":[192],"teamio.com":[194],"drimsim.com":[195],"vikoperdinbil.se":[196,197],"vendezvotrevoiture.fr":[196,197],"recambioscoche.es":[198,515],"govern.cat":[199],"mahle-aftermarket.com":[200],"epac.it":[201],"agesc.it":[201],"maraverbena.com":[201],"lanxshoes.com":[202],"flyingtiger.com":[203,251],"mfr-lamure.fr":[204],"pivovarium.cz":[205],"zshercikova.cz":[205],"larok.cz":[205],"truhlarstvinavratil.cz":[205],"muszerdepo.hu":[206],"spektrum.de":[207],"markushaenni.com":[208],"anywhereesim.com":[209],"espares.com":[211],"flaxmanestates.com":[212],"inland-casas.com":[212],"maxi-pet.ro":[213],"paper-republic.com":[213],"universcine.com":[214],"myqnapcloud.com":[215,216],"dashlane.com":[217],"mojomortgages.com":[218],"steiners.shop":[219],"omegawatches.com":[220],"germany.travel":[221],"boschrexroth.com":[222],"millenniumprize.org":[224],"selgros.de":[225],"snoopmedia.com":[227],"cornelsen.de":[228,229],"iracing.com":[230],"louisvuitton.com":[231],"designsbylolita.co":[233],"sufilog.com":[234],"moellegaarden.dk":[235],"whiteaway.com":[236],"whiteaway.no":[236],"skousen.no":[236],"elkjop.no":[236],"futureverse.com":[237],"wolt.com":[238],"betterhomes.ch":[239],"betterhomes-international.com":[239],"featherliteladders.com":[240],"simplytel.de":[241],"smartmobil.de":[241],"renault-beier.de":[242,243,244],"cinemas-lumiere.com":[245],"craftserve.com":[246],"webfleet.com":[248],"broekhuis.nl":[249],"sap-press.com":[250],"olandsbank.se":[252],"avsparbank.se":[252],"valdemarsvikssparbank.se":[252],"tjorns-sparbank.se":[252],"sormlandssparbank.se":[252],"smsparbank.se":[252],"clipix.com":[253],"rieker-shop.fi":[254],"bkk.hu":[255],"smdv.de":[256],"africatours.dk":[257],"regiobank.nl":[258],"effector.pl":[259],"inkasso.de":[260],"devolksbank.nl":[261],"cyberport.de":[262],"runnersneed.com":[263],"druni.pt":[264,272],"onliner.by":[265,266],"city-kebap-bestellen.de":[267],"consorsbank.de":[268],"kamensenica.sk":[269],"polifast.it":[269],"videogenic.es":[269],"calamo.se":[269],"ecoparquets.com":[269],"alligatorbioscience.se":[269],"letrayframe.com":[269],"berliner-haeuser.de":[269],"carlhag.se":[269],"copysud.fr":[269],"direkt-immobilie.de":[269],"eurotex.es":[269],"imprentalaspalmas.com":[269],"amanvida.eu":[270],"woo.pt":[271],"finya.de":[273],"rmf.fm":[274],"hearthis.at":[275],"global.abb":[276],"inyova.de":[278],"okosgazdi.hu":[279,280],"winparts.se":[281],"chronext.com":[282],"everand.com":[284],"kieferorthopaede-freisingsmile.de":[285],"berlinale.de":[286],"lebonlogiciel.com":[287],"tierklinik-elversberg.de":[288],"easycosmetic.ch":[289],"casalepanayiotis.com":[290],"angelplatz.de":[291],"beststuff.hu":[292],"ongeo.pl":[293],"vorteilshop.com":[294],"getaround.com":[295],"mohito.com":[296,297],"mymuesli.com":[298,299,300,301],"9to5linux.com":[302],"artms.mod-haus.shop":[303],"metropoliten.rs":[304],"apollo.pl":[305],"inshared.nl":[306],"amazon.jobs":[308],"sas.fi":[309,310,311,312],"dobreprogramy.pl":[313,314,315,316],"komorkomania.pl":[313,314,315,316],"parenting.pl":[313,314,315,316],"vibez.pl":[313,314,315,316],"dailywrap.net":[313,314,315,316],"genialne.pl":[313,314,315,316],"audioteka.com":[313,314,315,316],"pcformat.pl":[314,315,316],"altibox.dk":[317],"wrc.com":[318,319],"storyhouseegmont.com":[320],"kabasakalonline.com":[321],"bernhauser-bank.de":[322],"bremischevb.de":[322],"dervolksbanker.de":[322],"diebank.de":[322],"genobank.de":[322],"harzer-volksbank.de":[322],"raiba-bidingen.de":[322],"raiba-donau-heuberg.de":[322],"raiba-elsavatal.de":[322],"raiba-rehling.de":[322],"raiba-ueda.de":[322],"raiffeisenbank-erlenbach.de":[322],"raiffeisenbank-kastellaun.de":[322],"raiffeisenbank-regenstauf.de":[322],"raiffeisenbank-straubing.de":[322],"raiffeisenbank-wangen.de":[322],"rb-ehekirchen.de":[322],"rb-grainet.de":[322],"rb-hirschau.de":[322],"rb-hl.de":[322],"rb-mehr.de":[322],"rb-onw.de":[322],"rb-opf-jura.de":[322],"rb-schaafheim.de":[322],"rb-wuestenselbitz.de":[322],"rmbeg.de":[322],"rvb-donauwoerth.de":[322],"rvb-hassberge.de":[322],"rvbwemding.de":[322],"skb-rheinstetten.de":[322],"vb-heimbach.de":[322],"vb-im-hochsauerland.de":[322],"vb-kirnau-krautheim.de":[322],"vbga.de":[322],"vblastrup.de":[322],"vbraesfeldunderle.de":[322],"vbsdn.de":[322],"vbvisbek.de":[322],"vereinigte-vrbk.de":[322],"voba-aw.de":[322],"voba-deisslingen.de":[322],"voba-moeckmuehl.de":[322],"vobakl.de":[322],"volksbank-adelebsen.de":[322],"volksbank-allgaeu-oberschwaben.de":[322],"volksbank-daaden.de":[322],"volksbank-hellweg.de":[322],"volksbank-oldenburgland-delmenhorst.de":[322],"volksbank-plochingen.de":[322],"volksbank-pur.de":[322],"volksbank-rot.de":[322],"volksbank-wml.de":[322],"volksbankinostwestfalen.de":[322],"vr-amberg.de":[322],"vrb-spangenberg.de":[322],"vrbank-bayreuth-hof.de":[322],"vrbank-coburg.de":[322],"vrbank-isar-vils.de":[322],"vrbank-obb-so.de":[322],"vrblausitz.de":[322],"vrnu.de":[322],"vvr-bank.de":[322],"vvrb.de":[322],"westkreis.de":[322],"bbbank.de":[322],"psd-hannover.de":[322],"skb-badhomburg.de":[322],"sparda-west.de":[323],"egdata.app":[324],"autotrack.nl":[325],"joyn.de":[326,327],"memegenqc.app":[328],"loveholidays.com":[329],"dinox.fi":[330],"elastikaleader.gr":[331],"gumelider.com.hr":[331],"pneuslider.pt":[331],"wistia.com":[332],"hbomax.com":[333],"zenskirecenziraj.com":[334],"shop.a1.by":[335],"a1.by":[336],"megateh.fi":[337],"hel.fi":[338],"gnt24365.net":[339,364],"androidmtk.com":[339],"mm9841.cc":[339,390],"bingotingo.com":[339,349],"psychologiazycia.com":[339,382],"felico.pl":[339],"kusonime.com":[339,351,448],"mangaid.click":[339],"manianomikata.com":[339,380],"pentruea.com":[339,360],"dztechphone.com":[339],"hulnews.top":[339,359],"info-beihilfe.de":[339],"outidesigoto.com":[339],"jpopsingles.eu":[339,351,355,359,375,492],"daily-tohoku.news":[339,378],"raindropteamfan.com":[339],"geeksoncoffee.com":[339,367],"autophorie.de":[340],"gay69.stream":[340,381],"oceanof-games.com":[340,346,347,456],"holakikou.com":[340,344],"fruit01.xyz":[340,361,471],"androidtvbox.eu":[341,362,363],"selfstudyanthro.com":[341,343],"samsungtechwin.com":[342,356],"cours-de-droit.net":[342,356],"ibps.in":[342,356],"learninsta.com":[342,356],"media.framu.world":[342,356,404],"visefierbinti.ro":[342,356],"cyberkrafttraining.com":[342,356],"voxvalachorum.ro":[342,356],"tech-recipes.com":[342,356],"afrikmag.com":[342,356],"moneyexcel.com":[342,356],"jootc.com":[343,352,361,465,466,467],"relet365.com":[343,350],"e-sushi.fr":[344,364],"evasion-online.com":[344,364],"knshow.com":[344,428],"lexlog.pl":[344,345,346],"langitmovie.com":[344],"book.zongheng.com":[344,366],"360doc.com":[344,482,483],"cafe.naver.com":[344,346,368],"blog.kwick.de":[347,375,443],"jpnn.com":[348],"qualityfilehosting.com":[349,383],"newsbook.pl":[349,350],"hitproversion.com":[350,367],"empregoestagios.com":[350,367],"elektrikmen.com":[350,367],"jobskaro.com":[350,367],"crewbase.net":[351,357],"guiasaude.info":[351,357],"wasza-farma.pl":[353],"qqwebplay.xyz":[353],"lewblivehdplay.ru":[353],"megawypas.com":[353],"megatube.xxx":[353],"hienzo.com":[353],"debeste.de":[353],"japanxxxmovie.com":[354],"visionias.net":[354],"nny360.com":[355,422],"zippyupload.com":[355],"scrolller.com":[357],"futbollatam.com":[357],"portalwrc.pl":[357],"music.apple.com":[357],"d0o0d.com":[357,387],"vvide0.com":[357,387],"cnki.net":[357],"njjzxl.net":[357],"financasdeouro.com":[357],"cypherscans.xyz":[357],"twitchemotes.com":[357],"uwayapply.com":[358],"boke112.com":[359],"libertatea.ro":[360],"ziare.com":[360],"citas.in":[360],"bilibili.com":[360,481,514],"news.17173.com":[360],"nickiswift.com":[360],"tistory.com":[361],"luoghidavedere.it":[361,364],"texte.work":[361,443,469],"alltechnerd.com":[361],"mesquitaonline.com":[365],"thememazing.com":[365],"th-world.com":[369,370,371],"wouterplanet.com":[372,373],"vipstreams.in":[373,412],"disheye.com":[374],"fantricks.com":[375],"phimfit.com":[376,406],"avdelphi.com":[376,462,463],"kuroko-analyze.com":[377],"news.dwango.jp":[377],"proboards.com":[379],"techsupportall.com":[384],"gezimanya.com":[385,386],"onscreensvideo.com":[387],"mzzcloud.life":[387],"ilovefreesoftware.com":[388],"dlmovies.link":[389],"timeshighereducation.com":[391],"charbelnemnom.com":[392],"goldenstateofmind.com":[393],"unbiasedsenseevent.com":[394],"photopea.com":[394],"romviet.com":[395],"jk-market.com":[396],"phimdinhcao.com":[397,487],"rubyvid.com":[397],"stream.hownetwork.xyz":[398],"gmx.com":[399],"blog.tangwudi.com":[400],"iptvromania.ro":[401],"espressocafe.ro":[401],"anascrie.ro":[402],"corriereadriatico.it":[403],"bluphim.com":[405],"ark-unity.com":[407],"bitcine.app":[408,416,417,418],"autoembed.cc":[409],"bembed.net":[410,411],"listeamed.net":[410,411],"putlocker.vip":[412],"vidtube.site":[412],"intergate.info":[413],"torrentlawyer.com":[414,474,478,479],"firescans.xyz":[415],"rapidairmax.site":[416,417,418],"anikaitv.to":[416,417],"bloombergquint.com":[419,439],"xossipy.com":[420],"isekaitube.com":[421],"primariasector2.ro":[423],"zerogpt.net":[424],"civitai.com":[425],"civitai.red":[425],"icy-veins.com":[426,468],"thesimsresource.com":[426],"eca-anime.net":[427],"pandurul.ro":[429,459],"esercizinglese.com":[430],"kollyinsider.com":[431],"thegraillords.net":[432],"fosshub.com":[433],"numberempire.com":[434],"majorgeeks.com":[435,496],"vpnmentor.com":[436],"ctrl.blog":[437],"vox.com":[438],"ruwix.com":[440],"rp5.by":[441],"tekloggers.com":[442],"t3.com":[444,521],"news.chosun.com":[445],"olarila.com":[446],"fairyabc.com":[447],"fcportables.com":[449],"theherald-news.com":[450],"insidermonkey.com":[451],"sh.reddit.com":[452],"www.reddit.com":[452],"searchenginejournal.com":[453],"includehelp.com":[454],"blog.naver.com":[455],"itvnextra.pl":[457],"tvn.pl":[457],"tvnstyle.pl":[457],"mocospace.com":[458],"adslayuda.com":[460],"handball-world.news":[461],"lwlies.com":[461],"earth.com":[464],"digitaltrends.com":[464],"cpuid.com":[470],"ohmygirl.ml":[472],"megapixl.com":[473],"lcpdfr.com":[475,510],"whatfontis.com":[476],"nbcsports.com":[477],"myhtebooks.com":[480],"tiermaker.com":[484],"auth.alipay.com":[485],"affbank.com":[486],"techgyd.com":[488],"waves4you.com":[489],"warcraftlogs.com":[490],"beaconjournal.com":[491],"buckscountycouriertimes.com":[491],"dailycommercial.com":[491],"dailyrecord.com":[491],"ellwoodcityledger.com":[491],"goupstate.com":[491],"greenbaypressgazette.com":[491],"heraldtribune.com":[491],"hollandsentinel.com":[491],"newarkadvocate.com":[491],"northjersey.com":[491],"ocala.com":[491],"pal-item.com":[491],"poconorecord.com":[491],"pontiacdailyleader.com":[491],"providencejournal.com":[491],"redding.com":[491],"rgj.com":[491],"savannahnow.com":[491],"scsun-news.com":[491],"sooeveningnews.com":[491],"statesman.com":[491,496],"telegram.com":[491],"tennessean.com":[491],"theledger.com":[491],"thenorthwestern.com":[491],"thestarpress.com":[491],"thetimesnews.com":[491],"timesreporter.com":[491],"usatoday.com":[491],"onlinejpgtools.com":[493],"bypass.city":[494,495],"adbypass.org":[494,495],"medievalists.net":[496],"ijr.com":[497],"inquirer.net":[497],"nofilmschool.com":[497],"thedraftnetwork.com":[497],"xda-developers.com":[497,504,505],"store.kde.org":[498,499],"opendesktop.org":[498,499],"pling.com":[498,499],"galleryxh.site":[500],"xhreal2.com":[500],"xhspot.com":[500],"www.watermarkremover.io":[501],"grostembed.online":[502],"premiumembeding.cloud":[502],"amtraker.com":[503],"howtogeek.com":[504,505],"xn--90afacv0cu2a3cr.xn--p1ai":[506],"maxroll.gg":[507],"puzzle-heyawake.com":[508],"puzzle-nonograms.com":[508],"naver.com":[509],"wrtn.jp":[511],"animedrive.hu":[512],"zabawkahurtownia.pl":[513],"shein.com":[516],"adressit.com":[517],"vezess.hu":[518,519,520],"gardeningknowhow.com":[521],"pcgamer.com":[521],"space.com":[521],"enternity.gr":[522],"freemagazines.top":[523],"parsatv.com":[524]},"not":{"internet.a1.by":[336],"myaccount.a1.by":[336],"shop.a1.by":[336],"support.a1.by":[336]}});
