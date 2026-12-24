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
    const isCode = (node) => /^(script|style)$/i.test(node?.nodeName);
    const changed = new WeakMap(); // element -> { before, after }: its own text, and what we made of it
    const visit = (node) => {
      if (!wanted.test(node.nodeName)) return;
      const now = node.textContent;
      const last = changed.get(node);
      if (now === last?.after) return;
      // On a slow connection a script comes in pieces, and the next one is added to what we made of the ones before.
      const before = last && isCode(node) && now.startsWith(last.after) ? last.before + now.slice(last.after.length) : now;
      const after = change(before);
      if (after === now) return;
      changed.set(node, { before, after });
      try { node.textContent = after; } catch { /* the page only allows its own script texts */ }
    };
    const observer = new MutationObserver((changes) => {
      for (const { target, addedNodes } of changes) {
        for (const node of addedNodes) { visit(node); if (node.childElementCount) node.querySelectorAll('*').forEach(visit); }
        const element = target.nodeType === Node.TEXT_NODE ? target.parentNode : target;
        if (isCode(element)) visit(element); // a next piece of its text
      }
    });
    observer.observe(document, { childList: true, characterData: true, subtree: true });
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
  // Asks for the page again, so that the site gets the cookie. Right away, before the page has loaded anything. Only once, also when
  // the site takes the cookie away each time.
  function reloadOnce(changed) {
    if (changed && performance.getEntriesByType('navigation')[0]?.type !== 'reload') location.reload();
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
})({"fixes":[["answerFetch","adsbygoogle"],["stopEval"],["stopOnRead","__eiPb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","LieDetector"],["stopOnRead","newcontent"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["stopScript","setTimeout","admc"],["removeText","script","fundingChoicesCalled"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopWindows"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopScript","$","window.open"],["stopOnRead","SBMGlobal.run.gramCallback"],["stopListener","load","(!i)"],["answerXhr","googlesyndication"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Adcash"],["removeText","script","/adbl/i"],["stopListener","","_0x"],["stopListener","","Adblock"],["stopOnWrite","Adcash"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["set","flashvars.adv_pre_src",""],["set","page_params.holiday_promo","true"],["stopOnWrite","ads_priv"],["stopOnRead","document.dispatchEvent"],["stopOnRead","adBlockDetected"],["stopOnWrite","t4PP"],["stopOnRead","document.createElement"],["removeAttribute","href|target","a[href=\"https://imgprime.com/view.php\"][target=\"_blank\"]","complete"],["noPopAds"],["fastTimeout"],["stopOnRead","AaDetector"],["stopScript","ExoLoader"],["stopScript","puShown","/doOpen|popundr/"],["removeText","script","window.open"],["stopOnRead","btoa"],["set","blockAdBlock","true"],["stopOnWrite","__htapop"],["stopScript","document.createElement","script"],["set","flashvars.adv_pre_vast",""],["stopListener","getexoloader"],["stopOnRead","oms.ads_detect"],["stopOnRead","hasAdBlock"],["stopListener","","pop"],["stopOnRead","popns"],["stopOnStack","navigator.userAgent","pushiserve"],["stopListener","load","creativeLoaded-"],["stopAnimation","exoframe"],["stopListener","/^load[A-Za-z]{12,}/"],["stopOnStack","document.createElement","rollexzone"],["stopTimeout","tick","1000"],["set","registerLazyExo","noopFunc"],["set","can_run_ads","true"],["stopTimeout","test","0"],["set","adblock","false"],["stopTimeout","checkPub","6000"],["set","console.clear","undefined"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopListener","","_blank"],["stopOnRead","ExoLoader.addZone"],["set","isAdBlockActive","false"],["stopEvalIf","replace"],["set","$.magnificPopup.open","noopFunc"],["stopOnRead","console.clear"],["stopScript","document.getElementById","undefined"],["stopOnWrite","stagedPopUnder"],["fastInterval","clearInterval"],["stopTimeout","document.querySelector","5000"],["stopOnRead","exoJsPop101"],["set","adblockSuspected","false"],["set","cRAds","false"],["stopScript","document.querySelectorAll","popMagic"],["stopListener","load","adb"],["stopOnRead","__Y"],["stopOnRead","document.createEvent"],["stopOnWrite","ShowAdbblock"],["stopTimeout","style"],["stopEvalIf","ExoLoader"],["set","flashvars.adv_pause_html",""],["stopScript","btoa","BOOTLOADER_LOADED"],["stopTimeout","nextFunction","2000"],["stopListener","load","nextFunction"],["stopOnWrite","smrtSB"],["stopWindows","_blank"],["stopListener","","history.go"],["stopOnRead","dataPopUnder"],["stopScript","is_noadblock","window.location"],["stopListener","load","hblocked"],["stopScript","$","AdBlockUtil"],["set","showAds","true"],["answerFetch","googlesyndication"],["stopTimeout","css_class.show"],["stopOnWrite","adBlockDetected"],["stopListener","DOMContentLoaded","adlinkfly"],["stopTimeout","updato-overlay","500"],["stopTimeout","innerText","2000"],["stopOnRead","SmartWallSDK"],["removeJson","*","*.adserverDomain"],["stopScript","JSON.parse","atob"],["answerXhr","/doubleclick|googlesyndication/"],["set","blockAdBlock","noopFunc"],["stopOnRead","registerSlideshowAd"],["stopTimeout","()","50"],["stopOnRead","mm"],["answerFetch","method:HEAD"],["stopListener","","0x"],["stopOnRead","_0xbeb9"],["fastInterval","","1800"],["stopScript","$","azar"],["stopOnRead","jsPopunder"],["stopListener","/^(?:click|mousedown)$/","_0x"],["stopOnRead","Aloader.serve"],["set","sp_ad","true"],["stopOnRead","app_vars.force_disable_adblock"],["stopListener","click","pop_under"],["stopTimeout","location.href","500"],["set","CaptchmeState.adb","undefined"],["stopScript","$","open"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","googletag"],["stopOnRead","performance"],["stopOnWrite","getIfc"],["stopTimeout","_0x"],["set","adblockcheck","false"],["stopWindows","!bergblock","10"],["set","_pop","noopFunc"],["stopTimeout","n.trigger","1"],["set","CnnXt.Event.fire","noopFunc"],["stopScript","document.getElementById","ads"],["answerXhr","method:HEAD"],["stopOnRead","encodeURIComponent"],["set","frg","1"],["stopTimeout","adblock"],["set","ads","true"],["stopOnWrite","KillAdBlock"],["stopListener","click","read_cookie"],["stopScript","eval","replace"],["stopOnWrite","checkAdBlocker"],["stopListener","","midRoll"],["stopOnRead","Debugger"],["stopTimeout","warning","100"],["set","VMG.Components.Adblock","false"],["stopOnRead","isAdEnabled"],["stopTimeout","Adblock"],["stopScript","crakPopInParams"],["stopScript","onload","onclick"],["stopOnRead","console.log"],["set","hasPoped","true"],["stopOnStack","Math.round","inlineScript"],["set","jQuery.adblock","false"],["stopScript","document.getElementById","blocker_div"],["stopOnRead","checkAdblock"],["stopTimeout","google_jobrunner"],["answerFetch","ads"],["answerFetch","doubleclick","length:10","{\"type\":\"cors\"}"],["stopTimeout","null","4000"],["stopListener","load","showModal"],["stopScript","addEventListener","nextFunction"],["stopTimeout","()","2500"],["removeText","script","FingerprintJS"],["set","gadb","false"],["stopTimeout","showPopup"],["set","checkadBlock","noopFunc"],["stopScript","document.getElementsByTagName","script"],["stopTimeout","window.open"],["stopTimeout","innerHTML"],["stopListener","load","autoRecov"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["stopOnWrite","Ha"],["stopOnWrite","spot"],["set","flashvars.popunder_url",""],["stopOnRead","decodeURIComponent"],["answerXhr","ads"],["fastInterval","clearInterval","*"],["set","is_adblocked","false"],["stopOnRead","XMLHttpRequest"],["stopOnRead","localStorage"],["stopScript","document.documentElement","break;case $."],["stopWindows","adblock","1","obj"],["answerFetch","ujsmediatags method:HEAD"],["set","adsAreBlocked","false"],["stopScript","document.oncontextmenu"],["stopScript","document.onmousedown"],["stopScript","document.onkeydown"],["stopTimeout","ai_adb"],["stopOnRead","pa"],["stopOnRead","checkAds"],["stopTimeout","displayCookieWallBanner"],["stopScript","atob","encodeURIComponent"],["answerXhr","svonm"],["answerXhr","/\\/VisitorAPI\\.js|\\/AppMeasurement\\.js/"],["stopTimeout","Math.round","1000"],["set","count","0"],["set","LoadThisScript","true"],["stopOnRead","Popunder"],["stopOnRead","initPu"],["noBlockAdBlock"],["set","pop_target","null"],["set","$easyadvtblock","false"],["stopOnRead","popunder"],["stopScript","document.getElementById","send"],["stopScript","document.addEventListener","nextFunction"],["stopWindows","/^/","1"],["stopInterval","visibility","1000"],["stopOnRead","aclib"],["stopEvalIf","tmohentai"],["stopOnWrite","ai_adb_overlay"],["set","Advertisement","1"],["stopEvalIf","ads"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["stopOnWrite","popup_ads"],["stopOnRead","scriptwz_url"],["stopScript","Math.random","Exoloader"],["stopTimeout","offsetWidth"],["stopScript","jQuery","undefined"],["stopScript","document.getElementById","for-variations"],["stopOnRead","pwparams"],["stopOnRead","detectAdBlock"],["stopOnRead","adsBlocked"],["stopOnRead","Base64"],["answerFetch","google"],["stopOnRead","parcelRequire"],["stopListener","popstate"],["stopScript","adver"],["set","canRunAds","true"],["stopOnWrite","mdp_deblocker"],["stopTimeout","","1"],["stopScript","$","modal"],["removeText","script","ExoLoader"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopListener","","checkTarget"],["stopTimeout","blocker"],["stopOnRead","b2a"],["set","blockAdBlock","trueFunc"],["stopTimeout","bait"],["removeText","script","adblock"],["stopScript","jQuery","adblocker"],["stopScript","$","Math.random"],["set","ezstandalone.enabled","true"],["replaceText","script","/'globalConfig':.*?\",\\s};var exportz/s","};var exportz"],["set","foundation.adPlayer.bitmovin","{}"],["removeJson","adReinsertion"],["set","Object.prototype.adReinsertion.homad.enabled","false"],["stopScript","$","detected"],["stopListener","DOMContentLoaded","scriptwz_url"],["set","go_popup","{}"],["stopScript","$","offsetHeight"],["set","noBlocker","true"],["set","adsbygoogle","null"],["stopScript","document.createElement","adblock"],["stopScript","globalThis","break;case"],["stopOnRead","penci_adlbock"],["stopOnRead","onload"],["removeText","script","popUnderUrl"],["removeAttribute","data-popunder-url"],["cookie","juicyads0","1","",""],["cookie","juicyads1","1","",""],["cookie","juicyads2","1","",""],["answerXhr","adsbygoogle"],["set","adsLoadable","true"],["stopRefresh"],["stopListener","","show"],["stopTimeout","0x"],["stopScript","addEventListener","google_ad_client"],["stopOnRead","mdpDeBlocker"],["stopTimeout","modal"],["stopListener","load","antiblock"],["stopScript","decodeURIComponent","ai_"],["stopTimeout","native"],["fastInterval","countdown","*","0.001"],["stopWindows","!t.me"],["stopTimeout","bADBlock"],["fastInterval","secondsLeft"],["set","adBlockDetected","null"],["stopOnRead","document.write"],["stopTimeout","alert"],["stopTimeout","ads"],["fastTimeout","","10000","0"],["set","sgpbCanRunAds","true"],["stopOnRead","pareAdblock"],["stopListener","DOMContentLoaded","script[data-domain="],["stopTimeout",".call(null)","10"],["stopTimeout",".call(null)"],["removeText","script","DisplayAcceptableAdIfAdblocked"],["stopTimeout","(null)","10"],["stopOnStack","Math","onerror"],["removeText","script","/==undefined.*body/"],["stopOnStack","Math.random","/injectedScript|blob/"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["removeText","script","popMagic"],["stopListener","click","popMagic"],["stopListener","","popMagic"],["replaceText","script","/.*adConfig.*frequency_period.*/","(async () => {const a=location.href;if(!a.includes(\"/download?link=\"))return;const b=new URL(a),c=b.searchParams.get(\"link\");try{location.assign(`${location.protocol}//${c}`)}catch(a){}} )();"],["stopScript","WebAssembly","Promise"],["stopTimeout","no-referrer-when-downgrade"],["removeText","script","/popns|\\)\\.substr/"],["stopScript","document.dispatchEvent","myEl"],["stopOnRead","ExoDetector"],["stopTimeout","/loadMomoVip|loadExo|includeSpecial/"],["stopOnStack","document.createElement","loadNeverBlock"],["stopScript","CustomEvent","ExoLoader"],["stopTimeout","appendChild"],["stopTimeout","offsetWidth","2000"],["replaceText","script","adv_","no_adv_","condition","kt_player.swf","sedCount","10"],["removeText","script",";}}};break;case $."],["stopScript","Math","zfgloaded"],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopListener","","break;case $."],["stopScript","Math","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopOnStack","Math.random","/\\st\\.[a-zA-Z]*\\s/"],["stopScript","navigator","break;case $."],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["stopScript","JSON","break;case"],["stopScript","Math","zfgcodeloaded"],["stopScript","WebAssembly","atob"],["removeText","script","wpadmngr.com"],["stopScript","globalThis","adserverDomain","/^data:/"],["stopScript","navigator","FingerprintJS"],["stopScript","addEventListener","HTMLAllCollection"],["stopOnStack","document.getElementsByTagName","_createCatchAllDiv"],["stopListener","/click|mouse/","[native code]","elements","document"],["set","PlayerConfig.trusted","true"],["set","PlayerConfig.config.AffiliateAdViewLevel","3"],["removeText","script","univresalP"],["stopListener","DOMContentLoaded","history.go"],["stopListener","load","puTSstrpcht"],["fastInterval","timer"],["stopWindows","!/prcf.fiyar|themes|pixsense|.jpg/"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopEvalIf","js_func_decode_base_64"],["stopScript","document.createElement","js_func_decode_base_64"],["stopEvalIf","adsbygoogle"],["stopListener","load","innerHTML"],["removeText","script","detectAdBlock"],["removeText","script","onerror"],["stopOnStack","document.getElementsByTagName","adsBlocked"],["stopOnWrite","ai_front"],["stopScript","b2a","ai_adb","/^data:/"],["removeText","script","ai_adb"],["stopListener","load","abDetectorPro"],["stopTimeout","ai_"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["removeText","script","deblocker"],["stopScript","document.createElement","admiral"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","adblockerDisabled","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","/admiral|-engaged/","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/admiral|adblockerDisabled/i","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)|adblockerDisabled/","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["removeText","script","/adblockerDisabled|\\.cmd\\.unshift|admiral/","excludes",",\\\""],["editJson",".EnableAdmiral=false"],["editJson",".ShowAds=false"],["set","gnt.x.uam","undefined","runAt","interactive"],["editJson","..admiralScriptCode"],["stopScript","admiral"],["editJson","..props.children.*[?.key==\"admiral-script\"]"],["editJson","..props.config.ad.enabled=false"],["editJson","..Admiral.isEnabled=false"],["editJson","..admiral=false"],["stopTimeout","error-report.com"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["removeText","script","/HTMLIFrameElement|JSON\\[|_contentWindow/","excludes","self.__next"],["set","loadShield","noopFunc"],["replaceArgument","Range.prototype.createContextualFragment","0","json:\"<script></script>\"","condition","html-load.com"],["set","adLight","true"],["removeText","script","adshield"],["replaceText","script","/^.+/gms","!function(){var e=Object.getOwnPropertyDescriptor(Element.prototype,\"innerHTML\").set;Object.defineProperty(Element.prototype,\"innerHTML\",{set:function(t){return t.includes(\"html-load.com\")?e.call(this,\"\"):e.call(this,t)}})}();","condition","html-load.com"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["stopTimeout","[native code]","500"],["removeText","script","adrecover.com"],["removeText","script","head.appendChild.bind"],["removeText","script","/^\\(async\\(\\)=>\\{function.{1,200}head.{1,100}\\.bind.{1,900}location\\.href.{1,100}\\}\\)\\(\\);$/"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","() => eval"],["removeText","script","/:\\[?window,/"],["removeText","script",": window,"],["removeText","script","await new Promise"],["removeText","script","&&window,"],["removeText","script","void 0||window,"],["removeText","script","void 0 || window,"],["removeText","script",").join(String.fromCharCode"],["removeText","script","\"nowprocket\""],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["editJson","..AdShield.isEnabled=false"],["editJson",".runtimeConfig.enableShieldScript=false"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["stopScript","btoa","_contentWindow"],["removeText","script","antiAdBlockerHandler"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock/i"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["replaceResult","Array.prototype.shift","/^.+$/s","","condition","https"],["stopOnStack","HTMLElement.prototype.click","_0x"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["removeText","script","/h=decodeURIComponent|popundersPerIP|dtnoppu|adserverDomain/"],["stopScript","addEventListener","adserverDomain"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["removeText","script","/HTMLAllCollection|popundersPerIP|referrerPolicy|WebAssembly/"],["stopScript","document.write","unescape"],["removeText","script","/detect/i"],["removeText","script","popundersPerIP"],["stopScript","document.createElement","/blocker|detected/"],["removeText","script","document.getElementsByTagName"],["set","HTMLScriptElement.prototype.onerror","undefined"],["removeText","script","popup"],["removeJson","ads playerAds"],["editJson","..allowAdblock=true"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["stopListener","np.detect"],["answerFetch","googlesyndication","length:40000-60000"],["answerFetch","mode:no-cors"],["stopListener","DOMContentLoaded","adb"],["stopListener","DOMContentLoaded","adClosedTimestamp"],["removeText","script","ads"],["editJson","..adBlockerDetectorEnabled=false"],["removeText","script","/popunder/i"],["removeText","script","location.href"],["stopScript","document.addEventListener","window.open"],["stopTimeout","offsetHeight"],["stopTimeout","adbl"],["answerFetch","doubleclick"],["set","googletag._loaded_","true"],["removeText","script","/bait/i"],["local","locker_timestamp","$now$"],["stopTimeout","checkAdblockUser"],["stopListener","click","pop_"],["stopScript","RegExp","navigator.userAgent"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["stopListener","click","localStorage"],["set","appContext.adManager.context.current.adFriendly","false"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","dsanity_ad_block_vars"],["fastTimeout","downloadbtn"],["set","blockAdBlock._options.baitClass","null"],["stopListener","/^(?:click|mousedown)$/","latest!=="],["stopTimeout","showModal"],["stopScript","$","css"],["stopOnRead","detectAdBlocker"],["removeText","script","afbcea-js"],["stopOnStack","document.getElementById","adsBlocked"],["set","fuckAdBlock._options.baitClass","null"],["set","qpcheck.ads","noopFunc"],["fastInterval","counter","*"],["set","googletag._vars_","{}"],["set","googletag._loadStarted_","true"],["set","google_unique_id","1"],["set","google.javascript","{}"],["set","google.javascript.ads","{}"],["set","google_global_correlator","1"],["stopOnRead","u_cfg"],["stopInterval","debugger"],["removeText","script","visibility === 'hidden'"],["stopOnRead","adthrive.config"],["stopTimeout","ad-block-popup"],["fastInterval","countDown"],["removeText","script","/adblock|var Data.*];/"],["set","countdown","0"],["stopOnStack","Math","showModal"],["removeText","script","var Data"],["stopListener","click","open"],["stopTimeout","adsense"],["stopOnRead","document.head.appendChild"],["stopOnRead","canRunAds"],["removeAttribute","onclick","[onclick*=\"window.open\"]","stay"],["set","openWindow","noopFunc"],["stopEvalIf","show"],["stopListener","DOMContentLoaded","anchor.href"],["stopOnRead","wpsite_clickable_data"],["stopTimeout","insertBefore"],["removeJson","ssaiInfo"],["answerFetch","adsbygoogle.js"],["removeText","script","__unfair"],["stopOnRead","adBlockerDetected"],["set","DHAntiAdBlocker","true"],["stopTimeout","/out.php"],["stopEvalIf","window.open"],["stopOnRead","adp"],["stopOnRead","rexxx.swp"],["stopScript","String.fromCharCode","constructor"],["stopOnWrite","__spotSettings"],["stopScript","jQuery","length"],["stopScript","String.fromCharCode","ai_"],["stopOnRead","google_jobrunner"],["stopOnWrite","afScript"],["fastInterval","timer","1000","0.001"],["stopScript","$","test"],["stopScript","fetch","result"],["straightenLinks","a[href^=\"https://link.asiaon.top/full?api=\"][href*=\"&url=aHR0c\"]","?url -base64"],["stopInterval","daadb"],["stopScript","document.createElement","_htas"],["set","history.pushState","noopFunc"],["set","google_unique_id","6"],["answerXhr","googlesyndication","a.getAttribute(\"data-ad-client\")||\"\""],["stopInterval","!display"],["answerFetch","/nerveheels/"],["stopOnStack","$","inlineScript"],["stopOnRead","inhumanity_pop_var_name"],["stopOnRead","app_vars.please_disable_adblock"],["set","timeleft","0"],["stopOnStack","setTimeout","ads"],["set","starPop","1"],["stopWindows","youtube"],["fastTimeout","aTagChange","12000"],["stopOnStack","String.prototype.charCodeAt","https"],["set","detectBlockAds","noopFunc"],["answerFetch","analytics"],["stopTimeout","eb"],["stopOnWrite","b2a"],["removeText","script","htmls"],["fastTimeout","isScrexed","5000"],["stopListener","load","popMagic"],["stopScript","document.write"],["set","D4zz","noopFunc"],["set","Object.prototype.ads.nopreroll_","true"],["stopTimeout",").show()"],["removeText","script","popunder"],["stopScript","jQuery","No"],["stopOnStack","Math","_0x"],["set","Object.prototype.isNoAds","{}"],["fastInterval","distance"],["stopEvalIf","adblock"],["stopTimeout","site-access"],["stopScript","chAdblock"],["stopOnRead","PvVideoSlider"],["stopOnWrite","_chjeuHenj"],["stopWindows","!download"],["stopListener","/click|mousedown/","catch"],["set","AdService.info.abd","noopFunc"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["stopInterval","ads"],["fastTimeout","submit","5000"],["stopScript","navigator","popunder"],["stopScript","$","sam"],["set","pandaAdviewValidate","true"],["set","timeSec","0"],["stopEvalIf","adsBlocked"],["answerXhr","/googlesyndication|doubleclick/"],["stopOnRead","adsRedirectPopups"],["answerFetch","adsbygoogle","length:11000"],["fastTimeout","setinteracted","2000"],["removeAttribute","href",".MediaStep","stay"],["stopTimeout","null","10"],["stopOnWrite","adBlocked"],["stopScript","document.createElement","AdBlock"],["removeJson","adtech-brightline adtech-google-pal adtech-iab-om"],["stopListener","click","event.dispatch"],["stopListener","load","htmls"],["stopListener","","Math"],["removeText","script","serve"],["stopListener","DOMContentLoaded","popupurls"],["stopInterval","childNodes"],["stopScript","document.createElement","appendChild"],["stopListener","load","AdBlocker"],["set","paAddUnit","noopFunc"],["stopListener","","modal"],["stopEvalIf","interactionCount"],["replaceArgument","document.querySelector","0","noopFunc","condition","adblock"],["stopScript","document.createElement","adsBlocked"],["cookie","unlock_chapter_guest","1","",""],["replaceArgument","String.prototype.includes","0","json:\"\"","condition","unlock"],["answerXhr","adswizz.com"],["stopTimeout","keepChecking"],["stopScript","document.onkeypress"],["removeText","script","/ConsoleBan|alert|AdBlocker/"],["stopOnRead","antiAdBlockerHandler"],["removeAttribute","style","[style*=\"background-image: url\"]","stay"],["removeAttribute","href","[href*=\"click?\"]","stay"],["removeText","script","/AdTop|customElements/"],["answerFetch","/freychang|passback|popunder|tag|banquetunarmedgrater/"],["cookie","visits","1","",""],["stopTimeout","myTestAd"],["stopListener","","AdB"],["stopTimeout","open"],["stopTimeout","Delay"],["set","Cookiebot","noopFunc"],["stopCall","eval","\"adsBlocked\""],["stopOnStack","document.addEventListener","litespeed"],["removeFromPlaylist","/#EXT-X-DISCONTINUITY.{1,100}#EXT-X-DISCONTINUITY/gm","mixed.m3u8"],["stopWindows","?"],["fastInterval","downloadToken"],["fastInterval","consoleLoaded?clearInterval"],["stopTimeout","/salesPopup|mira-snackbar/"],["stopScript","document.createElement","window.open"],["stopScript","$","blockAdBlock"],["fastInterval","current-=1","*","0.001"],["editJsonInXhr",".access=true","propsToMatch","/no_ads/config"],["set","chp_adblock_browser","noopFunc"],["stopListener","DOMContentLoaded",".clientHeight"],["removeAttribute","onload","[onload^=\"window.open\"]"],["removeAttribute","onclick","button[onclick^=\"window.open\"]"],["set","googletag","true"],["stopOnWrite","pbjs"],["set","tOS2","150"],["fastInterval","_0x","*","0.001"],["removeText","script","adb"],["stopOnStack","Error","/stackDepth:1\\s/"],["removeText","#text","関連動画"],["stopTimeout","chkADB"],["stopTimeout","onDetected"],["removeText","script","navigator.brave"],["set","setTimer","0"],["stopListener","DOMContentLoaded","daadb_get_data_fetch"],["set","penci_adlbock.ad_blocker_detector","0"],["stopTimeout","siteAccessPopup"],["removeText","script","closeAd"],["set","Object.prototype.adblockDetector","noopFunc"],["stopTimeout","biteDisplay"],["set","blext","true"],["set","S_Popup","10"],["stopOnWrite","counter"],["stopScript","document.querySelector","adblock"],["removeText","script","ad blocker"],["stopScript","jQuery","popupAt"],["set","document.hasFocus","trueFunc"],["removeText","script","AdBlockEnabled"],["removeText","script","/$.*(css|oncontextmenu)/"],["removeText","script","/ads?Block/i"],["stopOnRead","aab"],["replaceText","script","(hasBlocker)","(false)"],["answerFetch","/adsbygoogle|doubleclick/"],["local","email","true"],["set","powerAPITag","emptyObj"],["replaceText","script","/(function downloadHD\\(obj\\) {)[\\s\\S]*?(datahref.*)[\\s\\S]*?(window.location.href = datahref;)[\\s\\S]*/","$1$2$3}"],["stopOnRead","atob"],["click",["#no-thanks-btn"]],["click",["button[data-test=\"watch-ad-button\"]"]],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\":\"cors\"}"],["stopTimeout","removeChild"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["stopTimeout","trigger","0"],["removeText","script","/detectedAdblock|DevTools/"],["set","detectedAdblock","noopFunc"],["answerFetch","/googlesyndication|googletagservices/"],["set","DisableDevtool","noopFunc"],["stopOnStack","document.addEventListener","blocker"],["stopTimeout","readyWait"],["answerXhr","adsbygoogle","length:10"],["fastInterval","invoke","1000"],["fastTimeout","countdown","*"],["stopTimeout","getComputedStyle","2000"],["stopScript","$","load_banner"],["stopListener","load","doTest"],["stopOnRead","showada"],["stopTimeout","detectAdBlocker"],["stopScript","jQuery","this"],["stopEvalIf","shift"],["removeText","script","antiAdBlock"],["stopOnRead","popUrl"],["setAttribute","iframe#pmt-smart-frame[src=\"about:blank\"][data-pmt-player-src^=\"http\"]","src","[data-pmt-player-src]"],["stopScript","jQuery","ad-block"],["stopScript","document.readyState","mdpDeblocker"],["stopTimeout","...","300"],["stopTimeout","/\\{[a-z]\\(!0\\)\\}/"],["stopListener","DOMContentLoaded","canRedirect"],["removeText","script","catch"],["set","GEMG.GPT.Interstitial","noopFunc"],["removeText","script","adblocker"],["cookie","dscl","1","",""],["cookie","ppndr","1","",""],["replaceInXhr","/#EXTINF:[^\\n]+\\n[^\\n]+?\\/preroll\\/[^\\n]+/gms","",".m3u8"],["stopOnStack","document.getElementById","/(?=^(?!.*(orchestrate|cloudflare)))/"],["removeText","h2","/creeperhost/i"],["removeFromPlaylist","/^\\w{11}[1-9]\\d+\\.ts/",".m3u8"],["stopOnWrite","detectedAdblock"],["stopWindows","!vidhidepre.com"],["removeJson","placements.processingFile"],["removeText","script","/adserverDomain|\\);break;case /"],["removeText","script","initializeInterstitial"],["session","adViewed","true"],["removeText","script","adetect"],["set","Object.prototype.adUrl"],["replaceText","script","playVideo();","loadEmbedVideo();"],["removeJson","sorts.[].recommendationList.[-].contentMetadata.EncryptedAdTrackingData"],["removeText","script","mdpDeblocker"],["stopInterval","pop"],["fastTimeout","","10000","0.001"],["replaceText","script","/\\$\\(['\"]\\.play-overlay['\"]\\)\\.click.+/s","document.getElementById(\"mainvideo\").src=srclink;player.currentTrack=0;})})","condition","srclink"],["set","Element.prototype.closest","falseFunc"],["stopTimeout","getComputedStyle(testAd)"],["set","adBlockerDetected","false"],["stopListener","click","openPopupForChapter"],["stopOnRead","Object.prototype.popupOpened"],["stopScript","clearTimeout","popundersPerIP"],["set","abd","{}"],["set","checkerimg","noopFunc"],["stopScript","setTimeout","document.getElementById"],["replaceText","script","(self.__next_f=","[\"timeupdate\",\"durationchange\",\"ended\",\"enterpictureinpicture\",\"leavepictureinpicture\",\"loadeddata\",\"loadedmetadata\",\"loadstart\",\"pause\",\"play\",\"playing\",\"ratechange\",\"resize\",\"seeked\",\"seeking\",\"suspend\",\"volumechange\",\"waiting\"].forEach((e=>{window.addEventListener(e,(()=>{const e=document.getElementById(\"player\"),t=document.querySelector(\".plyr__time\");e.src.startsWith(\"https://i.imgur.com\")&&\"none\"===window.getComputedStyle(t).display&&(e.src=\"https://cdn.plyr.io/static/blank.mp4\",e.paused&&e.plyr.play())}))}));(self.__next_f=","sedCount","1"],["removeText","script","/_0x|brave|onerror/"],["replaceText","script","/  function [a-zA-Z]{1,2}\\([a-zA-Z]{1,2},[a-zA-Z]{1,2}\\).*?\\(\\)\\{return [a-zA-Z]{1,2}\\;\\}\\;return [a-zA-Z]{1,2}\\(\\)\\;\\}/"],["stopTimeout",".adv-"],["replaceResult","atob",".length === 0",".length === 31"],["replaceText","script","/\\}\\)\\;\\s+\\(function\\(\\)\\{var .*?\\)\\;\\}\\)\\(\\)\\;\\s+\\$\\(\\\"\\#reportChapte/","}); $(\"#reportChapte"],["replaceResult","atob","window.matchMedia('(display-mode: standalone)').matches","true"],["stopElementCall","HTMLAnchorElement.prototype.click","a[target=\"_blank\"][style]"],["stopListener","click","/adsActive|POPUNDER/i"],["set","window.navigator.brave","undefined"],["set","flashvars.mlogo",""],["stopScript","showTav"],["removeText","script","kmtAdsData"],["stopOnWrite","showADBOverlay"],["answerXhr","outbrain.com","outbrain"],["answerXhr","s4.cdnpc.net/front/css/style.min.css","slider--features"],["answerXhr","s4.cdnpc.net/vite-bundle/main.css","data-v-d23a26c8"],["answerXhr","cdn.taboola.com/libtrc/san1go-network/loader.js","feOffset"],["stopTimeout","hasAdblock"],["answerXhr","taboola"],["local","adWatched","true"],["replaceText","script","/(function reklamla\\([^)]+\\) {)/","$1rekgecyen(0);"],["stopOnWrite","window.onload"],["removeJsonInFetch","configs.*.properties.componentConfigs.slideshowConfigs.*.interstitialNativeAds","","propsToMatch","url:/config"],["removeJsonInFetch","*","list.[].link.kicker","propsToMatch","/content/v1/cms/api/amp/Document"],["removeJsonInFetch","properties.tiles.[-].isAd","","propsToMatch","/mestripewc/default/config"],["stopTimeout","visibility","2000"],["set","openPop","noopFunc"],["removeText","script","/key in document|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["answerFetch","imasdk","ad.doubleclick.net bid.g.doubleclick.net ggpht.com google.co.uk google.com googleads.g.doubleclick.net googleads4.g.doubleclick.net googleadservices.com googlesyndication.com googleusercontent.com gstatic.com gvt1.com prod.google.com pubads.g.doubleclick.net s0.2mdn.net static.doubleclick.net surveys.g.doubleclick.net youtube.com ytimg.com"],["stopOnWrite","lifeOnwer"],["stopTimeout","adblock","2000"],["removeCookies","PHPSESSID"],["answerXhr","cloudflareinsights"],["stopCall","DOMTokenList.prototype.add","\"-\""],["cookie","lastClicked","9999999999999"],["stopScript","document.createElement","warning"],["removeText","script","ads-blocked"],["removeText","script","#adbd"],["set","showModal","noopFunc"],["removeText","script","AdBl"],["set","flashvars.mlogo_link",""],["set","flashvars.logo_text",""],["stopScript","document.querySelector","akadb"],["answerFetch","/doubleclick|googlesyndication/","length:10","{\"type\": \"cors\"}"],["fastTimeout","remaining","","0.02"],["stopScript","document.write","insertAd"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopWindows","!/^\\/|_self|alexsports|nativesurge/"],["answerFetch","googlesyndication","method:HEAD mode:no-cors"],["removeCookies","videoPlayedNumber"],["removeJson","*","rot_url"],["removeJson","*","pop_type"],["removeText","script","videoList"],["answerFetch","/rekaa"],["stopOnStack","atob","/HTMLDocument|blob/"],["replaceText","script","window.location.replace(urlRandom);",""],["replaceText","script","isVipUser = false","isVipUser = true"],["stopWindows","/go/out"],["set","adbon","0"],["stopWindows","/^ [-\\d]/"],["local","superberb_disable","1"],["local","superberb_disable_date","$now$"],["stopListener","DOMContentLoaded","Visibility"],["stopTimeout","Visibility"],["removeText","script","advanced_ads_check_adblocker"],["set","uas","[]"],["answerFetch","widgets.outbrain.com"],["editJsonInFetch",".ads={\"movie\":false,\"series\":false,\"episode\":false,\"comments\":false,\"preroll\":false}","propsToMatch","/settings"],["editJsonInFetch",".preroll.ad","","propsToMatch","/play"],["editJsonInFetch",".preroll.countdownSec=0","propsToMatch","/play"],["fastTimeout","()=>j(e=>e-1)","*"],["stopTimeout","start"],["stopScript","document.addEventListener","adblock"],["stopTimeout","moneyDetect"],["stopTimeout","sub"],["stopTimeout","/createElement|addEventListener|clientHeight/"],["stopWindows",".php"],["stopEvalIf","/adblock/i"],["stopTimeout","testAd"],["stopListener","DOMContentLoaded","setInterval"],["set","__aab_init","true"],["stopListener","popstate","window.location.href"],["set","appState.features.enableAdBlockerDetection","false"],["removeText","script","AD_URL"],["stopWindows","/pop?"],["stopListener","click","link.click"],["stopTimeout","doubleclick"],["stopScript","addEventListener","fallback"],["local","student_id","$remove$"],["replaceText","script",":{content:","no:{content:"],["removeText","script",".offsetHeight"],["set","clicked","2"],["removeText","script","\"hidden\""],["stopTimeout","","3200-"],["stopTimeout","location.href","5000"],["stopOnStack","Promise.all","imageProbe"],["stopEvalIf","Adblock"],["answerXhr","ad-ipd"],["answerXhr","smartclip"],["stopWindows","maddenwiped"],["removeText","script","/_0x|'innerHTML'/"],["stopInterval","getComputedStyle"],["stopOnRead","juicy_tags"],["fastTimeout","timeLeft--","*"],["removeJsonInXhr","source.ads","","propsToMatch","/player"],["addHtml","head","<div id=\"Googadsenseref\"></div>"],["answerXhr","googlesyndication","length:1000-1010"],["stopTimeout","Advert"],["removeText","script","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"],["stopTimeout","()=>","1000"],["set","gsmAccessGate","noopFunc"],["removeText","script","/adblock|simgad|publishertag|ad-banner|getcomputedstyle|offsetheight/i"],["removeText","script","!adsbygoogle.loaded"],["set","poseidonAdBootstrap.freestarReady","true"],["replaceArgument","String.prototype.startsWith","0","json:\"/\"","condition","/^\\/contact-us\\/$/"],["removeJson","sponsored_ads"],["removeText","script","_blank","includes","window.open"],["removeText","#text","/Adblock/i"],["answerFetch","client=ca-pub-"],["spoofStyle",".pub-slot-wrapper","visibility","visible","top","0px"],["editJsonInFetch","$..durationInSeconds=0","propsToMatch","-ssai-vod-"],["removeXml","Period:has(> EventStream[schemeIdUri=\"urn:sva:advertising-wg:ad-id-signaling\"])","/dash"],["stopTimeout","/getComputedStyle|offsetHeight/"],["removeText","script","shown_at"],["replaceText","script","/AdblockDialogContainer/i"],["editJson",".vast=0"],["editJson",".prerolls=0"],["replaceArgument","Promise","0","noopFunc","condition","onerror"],["removeText","script","guard"],["set","checkJuicyPopBlocked","noopFunc"],["stopWindows","!comix."],["removeText","script","puURL"],["set","Object.prototype.allow_adblock","true"],["set","Object.prototype.settings","emptyObj"],["removeJsonInFetch","data.settings"],["removeJson","stream.ads"],["set","document.hidden","false"],["fastInterval","/.?/","*","0.02"],["replaceText","script","/false;/gm","true;","condition","isSubscribed"],["replaceText","script","('t_modal')","('go_d2')"],["replaceText","script","/android/gi","false","stay","1"],["fastInterval","counter","*","0.02"],["fastTimeout","getlink","*","0.001"],["fastInterval","/.?/","*","0.001"],["removeText","script","/DName|#iframe_id|AdscoreSignatureLoaded/"],["removeJson","web_share_ads_adsterra_config wap_short_link_middle_page_ad wap_short_link_middle_page_show_time data.ads_cpm_info"],["fastTimeout","value","*"],["replaceText","script","/func.*justDetect.*warnarea.*?;/gm"],["removeText","script","getComputedStyle(el"],["replaceText","script","/\\d{4}/gms","10"],["replaceText","script","2000);","10);"],["stopTimeout","documentElement.innerHTML"],["answerFetch","doubleclick","","{\"type\": \"opaque\"}"],["replaceText","script","/^([^{])/","document.addEventListener('DOMContentLoaded',()=>{const i=document.createElement('iframe');i.style='height:0;width:0;border:0';i.id='aswift_0';document.body.appendChild(i);i.focus();const f=document.createElement('div');f.id='9JJFp';document.body.appendChild(f);});$1","sedCount","2"],["answerFetch","/adoto|\\/ads\\/js/"],["stopListener","load","bypass"],["replaceResult","decodeURIComponent","Math.random() <= 0.15","false"],["cookie","__gads","1","",""],["stopOnStack","navigator.userAgent","checkBrowser"],["stopOnRead","bypass_url"],["stopCall","Element.prototype.getAttribute","\"data-adblock\"","prevent"],["replaceText","script","timeLeft = duration","timeLeft = 1"],["stopEvalIf","ppu"],["removeText","script","/aclib|break;|zoneNativeSett/"],["stopWindows","","5"],["fastTimeout","/.?/","*","0.001"],["click",["1000","#next-timer-btn > .btn-success","600","#mid-progress-wrapper > .btn-success","1300","#final-nextbutton"],"3500"],["click",["#next-link-wrapper > .btn-success"],"","1600"],["stopOnStack","fetch","http"],["stopListener","click","rel"],["replaceText","script","/element\\.contains\\(document\\.activeElement\\)|document\\.hidden && !timeCounted/g","true"],["set","sensorsDataAnalytic201505","{}"],["replaceText","script","window.location.href","temp","includes","linkToOpen"],["set","detectedAdblock","undefined"],["stopListener","click","adForm"],["removeText","script","dummy"],["stopScript","atob","charCodeAt"],["replaceText","script","900","100"],["removeText","script","ctrlKey"],["stopScript","JSON.parse","document.head.appendChild"],["stopWindows","zigi_tag_id"],["replaceText","script","/kiwi|firefox/","false","stay","1"],["replaceText","script","isFirefox || isKiwi || !isChrome","false","stay","1"],["answerXhr","google","length:10"],["replaceText","script","/2000|1000/","10"],["replaceText","script","/10;|6;/","1;","condition","progress"],["removeText","script","/delete win/"],["replaceText","script","isProcessing = true;","redirectUser();"],["replaceArgument","document.getElementById","0","json:\"header\"","condition","/ad-chk|aads-frame/"],["removeText","script","\"+\"","excludes","/self\\.__next|recaptcha|document|window|const|var|let/"],["stopInnerHtml","script","!/document|window|const|var|let/"],["stopScript","RegExp.prototype.exec.constructor","\"+\""],["stopScript","Function.prototype.constructor","\"+\""],["stopOnStack","document.addEventListener","anonymous@https"],["stopOnStack","Document.prototype.addEventListener.call","anonymous@https"],["set","HTMLElement.prototype.click.call","noopFunc"],["set","HTMLElement.prototype.click.apply","noopFunc"],["stopListener","click","/document.createElement|window.open/"],["stopWindows",".cfd"],["removeText","script","/\"\\+\"g|\"\\+\"'a|self\\.__next.*?,typeof document|self\\.__next&&|\\|\\|self\\.__next,\\(|\\(\"\\+\"t|'\\+'F|0\\|\\|window|\\}\\)\\(\\),typeof|'\\+'s|this\\['F.*\\('\\+'\"|\\)\\)\"'\\)\\(\\);\\(\\(\\)\\=>|\\('\\+'\"|\\}\\)\\(\\);window\\|\\||\",\"[^\"]+\":(?:\"[^\"]*\"|-?\\d+)(?:,\"[^\"]+\":(?:\"[^\"]*\"|-?\\d+)){2","}\\};/g","excludes","/^self\\.__next_f\\.push/"],["stopListener","click","/isTrusted|defaultPrevented|ctrlKey|metaKey|shiftKey|altKey|:getAttribute|tagName/","elements","document"],["removeText","script","/charCodeAt\\(i\\)\\s*-\\s*1\\s*-\\s*i\\s*%\\s*3/"],["stopListener","","(ev)"],["stopListener","click","run(e)"],["stopOnWrite","onclick"],["stopOnWrite","onmousedown"],["stopElementCall","HTMLAnchorElement.prototype.dispatchEvent","a[target], a[target][style*=\"display: none;\"]"],["stopCall","EventTarget.prototype.dispatchEvent","click|mousedown|pointerdown|touchstart","prevent"],["sameInFrames","Element.prototype.appendChild"],["stopCall","Node.prototype.appendChild","/^https:\\/\\/admediacore\\.com\\//","abort"],["stopCall","Node.prototype.insertBefore","/^https:\\/\\/admediacore\\.com\\//","abort"],["set","Event.prototype.ctrlKey","true"],["set","Event.prototype.isTrusted","false"],["removeText","script","/pushState[\\s\\S]+popstate/"],["stopOnRead","Keen"],["set","Object.prototype.adService.initialize","noopFunc"],["set","DD_RUM.addAction","noopFunc"],["set","dvtag.getTargeting","trueFunc"],["set","ga","noopFunc"],["answerFetch","marmalade"],["set","AdmostClient","{}"],["setAttribute",":is(.watch-on-link-logo, li.post) img.ezlazyload[src^=\"data:image\"][data-ezsrc]","src","[data-ezsrc]"],["set","dcsMultiTrack","noopFunc"],["set","urlStrArray","noopFunc"],["set","pa","{}"],["answerXhr","/gtm.js"],["set","YT.ImaManager","noopFunc"],["set","UOLPD","{}"],["set","UOLPD.dataLayer","{}"],["set","__configuredDFPTags","{}"],["set","URL_VAST_YOUTUBE","{}"],["fastTimeout","/EzoIvent|TDELAY/","5000"],["replaceArgument","document.querySelector","0","{\"value\": \".ad-placement-interstitial\"}","condition",".easyAdsBox"],["set","hasAdblocker","true"],["set","Sentry","{}"],["set","fingerprint","{}"],["set","fingerprint.getCookie","noopFunc"],["replaceText","script","!function","setTimeout((()=>{document.querySelectorAll(\"a[href]\").forEach((e=>{Object.keys(e).forEach((t=>{t.startsWith(\"__reactProps\")&&\"function\"==typeof e[t].onClick&&e[t].onClick.toString().includes(\"preventDefault\")&&(e[t].onClick=void 0)}))}))}),3e3);!function"],["set","ShowRewards","noopFunc"],["set","DD_RUM.addError","noopFunc"],["set","sensorsDataAnalytic201505.init","noopFunc"],["set","sensorsDataAnalytic201505.quick","noopFunc"],["set","sensorsDataAnalytic201505.track","noopFunc"],["set","smartech","noopFunc"],["set","sensors","{}"],["set","sensors.init","noopFunc"],["set","_vwo_code","{}"],["set","gtag","noopFunc"],["set","_taboola","{}"],["set","_taboola.push","noopFunc"],["set","elasticApm","{}"],["set","elasticApm.init","noopFunc"],["set","Object.prototype.shouldExpectGoogleCMP","false"],["set","pa.sendEvent","noopFunc"],["set","ramp","undefined"],["stopListener","click","","elements",".dropdown-menu a[href]"],["set","Sentry.addBreadcrumb","noopFunc"],["set","executaGoogleAnalytics3","noopFunc"],["set","pa.getVisitorId","noopFunc"],["set","baMet.register","noopFunc"],["set","googleAnalytics","noopFunc"],["stopScript","Math.random","parseInt(localStorage['\\x"],["stopTimeout",".offsetHeight>0"],["removeText","script","/google_jobrunner|AdBlock|pubadx|embed\\.html/i"],["replaceText","script","/ ads\\.map[\\S\\s\\n]+?join\\(''\\)/"],["stopListener","DOMContentLoaded","fullscreenEnabled"],["stopListener","beforeunload","/[Ww]orker/"],["stopScript","fetch","_0x","/^data:/"],["stopScript","WebSocket","event.data"],["stopEvalIf","_0x"],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["cookieAndReload","GPC","1","",""],["stopScript","setTimeout","succeedscene.com"],["stopScript","document.getElementsByTagName",".pubads"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["removeText","script","\"v4ac1eiZr0\""],["stopOnWrite","tmx_profiling_started"],["removeText","script","/join\\(\\'\\'\\)/"],["removeText","script","api.dataunlocker.com"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["answerXhr","method:POST"],["straightenLinks","a[href^=\"https://click.linksynergy.com/\"][href*=\"link?id=\"][href*=\"&murl=http\"]","?murl"],["straightenLinks","a[href^=\"/vp/player/to/?u=http\"], a[href^=\"/vp/download/goto/?u=http\"]","?u"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"ued=http\"]","?ued"],["straightenLinks","body a[href*=\"awin1.com/\"][href*=\".php?\"][href*=\"p=http\"]","?p"],["straightenLinks","body a[href^=\"https://gate.sc\"][href*=\"?url=http\"]","?url"],["replaceArgument","HTMLAnchorElement.prototype.getAttribute","0","json:\"class\"","condition","data-direct-ad"],["removeCookies","realm.cookiesAndJavascript"],["removeCookies","/^blaize_/","when","scroll keydown"],["removeCookies","MicrosoftApplicationsTelemetryDeviceId","when","scroll keydown"],["cookie","MicrosoftApplicationsTelemetryDeviceId","","0"],["removeCookies","kt_ips"],["removeCookies","/^(_pc|cX_)/","when","scroll keydown"],["removeCookies","/ana_client_session_id|wshh_uid/"],["local","youbora.youboraDeviceUUID","$remove$"],["removeCookies","rdsTracking","when","scroll keydown"],["removeCookies","/^\\.(b|s|xp|ub\\.)id/","when","scroll keydown"],["removeCookies","X-XAct-ID"],["removeCookies","/_pk_id|hk01_annonymous_id/","when","scroll keydown"],["set","process","{}"],["set","process.env","{}"],["cookie","trk","","0","","domain",".4game.com"],["local","/fingerprint|trackingEvents/","$remove$"],["removeCookies","/sstk_anonymous_id|htjs_anonymous_id/","when","scroll keydown"],["local","/htjs_|stck_|statsig/","$remove$"],["removeCookies","/sc_anonymous_id|sc_tracking_anonymous_id/","when","scroll keydown"],["local","/sc_tracking_anonymous_id|statsig/","$remove$"],["answerXhr","/VisitorAPI|AppMeasurement/"],["set","Visitor","{}"],["straightenLinks","a[href*=\"https://www.preisjaeger.at/visit/\"][title^=\"https://\"]","[title]"],["straightenLinks","a[href*=\"https://www.pelando.com.br/api/redirect?url=\"]","?url"],["session","nxt_is_incognito","false"],["answerXhr","discord.com/api/v9/science"],["straightenLinks","a[href^=\"https://cts.businesswire.com/ct/CT?\"][href*=\"url=http\"]","?url"],["stopInterval","blogherads"],["stopOnStack","Math.sqrt","update"],["stopInterval","fetch"],["stopInterval","location.reload"],["answerXhr","igniteseurope.com/stats/"],["answerFetch","litix.io"],["answerXhr","brightline.tv"]],"sites":{"updateroj24.com":[0],"weights.com":[0],"technicalline.store":[0],"watchmygf.me":[1,15,38,79],"1xxx-tube.com":[1,128],"freemomstube.com":[1,128],"gofetishsex.com":[1,128],"picbaron.com":[1,15,30,34,310],"latribunadelpaisvasco.com":[1,109],"fc.lc":[1,36,42,130,219,220,892],"arcadepunks.com":[1,270,356],"xxxtubedot.com":[1,128],"maturewomenfucks.com":[1,128],"do-xxx.com":[1,128],"dotfreesex.com":[1,128],"easymilftube.net":[1,128],"electsex.com":[1,128],"milfpussy-sex.com":[1,128],"nicexxxtube.com":[1,128],"bigtitsporn-tube.com":[1,128],"badgehungry.com":[2],"cornerstoneconfessions.com":[2],"libramemoria.com":[2],"lovegrowswild.com":[2],"blwideas.com":[2,227,228],"pinoyrecipe.net":[2,227,228],"spring.org.uk":[2,227,228],"tamaratattles.com":[2,227,228],"fluentu.com":[2],"electriciansforums.net":[3],"keralatelecom.info":[3],"supermarioemulator.com":[3],"betaseries.com":[3],"freegogpcgames.com":[4,20,26],"celtadigital.com":[4],"bloground.ro":[4],"witcherhour.com":[4,170],"torrentmac.net":[4,334,600],"sportshub.to":[4,14,26,107,199,614,615,616,781],"nesiaku.my.id":[4,280],"gamemodsbase.com":[4],"chefkoch.de":[5,302,303],"motorcyclenews.com":[5],"nola.com":[5],"ydr.com":[5,382],"doodle.com":[5],"web.livecricket.is":[6,326,327],"zimabdko.com":[6,15],"v.qq.com":[6],"1stream.eu":[7,20],"antennasports.ru":[7,195,323],"boxingstream.me":[7,332,339],"cricstreams.re":[7,176],"dartsstreams.com":[7],"istreameast.app":[7],"nhlbox.me":[7],"topstreams.info":[7],"worldsports.me":[7],"crackstreamer.net":[7],"autobytel.com":[8],"familyhandyman.com":[8,96,370,376,1021,1022],"wwd.com":[8,373,390,391,392,404,414,1022,1023],"lapresse.ca":[8,266],"eltern.de":[9,300],"iobit.com":[10],"pagalfree.com":[10,519],"rule34.xxx":[11],"pornhd.com":[12,20,46,59,60],"pornhdin.com":[12,15,88],"bdsmstreak.com":[12,75,88],"japanesefuck.com":[12],"tmohentai.com":[12,88,223],"ritzysex.com":[12],"souqsky.net":[13],"3dzip.org":[14,169,171,172],"minhaconexao.com.br":[14,243],"7vibelife.com":[14,888,929,930,931,932],"rule34hentai.net":[15,307],"mujeresdesnudas.club":[15,125],"porndoe.com":[15,33,131,132],"mega-p2p.net":[15,325],"twister.porn":[15],"pornflip.com":[15,215],"upstream.to":[15,269,307],"pornicom.com":[15,41],"deinesexfilme.com":[15,57,320],"pornofisch.com":[15,57,320],"pornohelm.com":[15,57,320],"charexempire.com":[15,36,307,325,550],"unblocksite.pw":[15,193],"y2mate.com":[15],"downloadsite.org":[15],"jockantv.com":[15,195,326,641],"earnbee.xyz":[15],"interviewgig.com":[16],"upxin.net":[16],"bit-shares.com":[16],"zerotopay.com":[16],"atomtt.com":[17],"livesport24.net":[17,28,328],"dronedj.com":[18],"mangoporn.co":[19,20,1037],"pandamovies.me":[19,20,1037],"8boobs.com":[19,34,76],"pleasuregirl.net":[19,34,76],"xnxxporn.video":[19],"gifhq.com":[19,23,134,315,824],"teen-hd-sex.com":[19],"momondo.com":[20],"cut-fly.com":[20,36],"pornve.com":[20,148],"opjav.com":[20],"pornult.com":[20,52,85,231,232],"exe.io":[20,130,240],"savevideo.tube":[20,48],"sexiestpicture.com":[20,37],"xh.video":[20],"cataz.to":[20,340],"d0000d.com":[20,27,195,435,436,437],"dooodster.com":[20,27,332,435,436,437],"ds2video.com":[20,27,195,435,436,437],"y2tube.pro":[20],"juliaeachsomeone.com":[20,73,269,336],"rebeccapracticeloss.com":[20,73,269,336],"timmaybealready.com":[20,73,269,336],"voe.sx":[20,73,269,336],"turboplayers.xyz":[20,181,440,441],"miiiiixdrop.net":[20,442,443],"mixdropjmk.pw":[20,442],"advertape.net":[20,28,332,444,445,446,737],"luluvido.com":[20,312,447,448,449],"vidavra.com":[20,451,452,453],"watchporn4k.com":[20,88],"ymp4.download":[20,328],"theproxy.app":[20],"7misr4day.com":[20,35,42,226],"cararegistrasi.com":[20,348],"javynow.com":[20],"freeadultcomix.com":[20,51],"1cloudfile.com":[20,195,545,546,547,738,937,938,939,940,941,942,943,944,945,946,947],"uploady.io":[20,78,551],"moddroid.com":[20,327],"novelssites.com":[20,36,598],"domainwheel.com":[20],"protege-liens.com":[20],"sitefilme.com":[20],"nicomanga.com":[20,61,74,340,611,612],"love4u.net":[20,611,612],"nhl66.ir":[20],"bitchesgirls.com":[20],"besargaji.com":[20],"stagatvfiles.com":[20,195,642],"dlupload.com":[20],"pesktop.com":[20,195],"truyen-hentai.com":[20,247,670],"elamigosedition.com":[20,695],"f75s.com":[20,332,696],"rupertisdivingintoocean.com":[20,332,696],"an1.com":[20,699],"5j386s9.sbs":[20],"nyaa.land":[20],"mp3y.info":[20],"lovetofu.cyou":[20],"alldeepfake.ink":[20],"surrit.store":[20],"kimcilonlyofc.com":[20,734],"gdfile.org":[20],"movielinkbd4u.com":[20,754,755],"ebook-hell.to":[20],"wooflix.tv":[20,32],"uns.bio":[20,307],"besthdmovies.com":[20],"duplex-full.lol":[20],"strmup.ws":[20,332,450],"vegamoviese.blog":[20],"redtub.live":[20,823],"javhd.today":[20],"mycloudz.cc":[20,23,635],"misterdonghua.in":[20],"yurn.online":[20],"cracked-games.org":[20,838],"javideo.net":[20,74,88,310,336],"sfile.mobi":[20,35],"uiil.ink":[20,36,130,512,934],"iptvbin.com":[21],"armyranger.com":[21],"boxylucha.com":[21],"keepkoding.com":[21],"organismes.org":[21],"rencah.com":[21],"theorie-musik.de":[21],"zentralplus.ch":[22],"mypapercraft.net":[22],"mel.fm":[22],"cntraveler.com":[22],"easybib.com":[24,25,35,678],"paste.bin.sx":[26,363,651,652],"edealinfo.com":[26,265],"obutecodanet.ig.com.br":[26],"adslink.pw":[26,36,74,88,195,307,332,458,488,691,693,694],"fordownloader.com":[26,664],"fxmag.pl":[26],"scriptsrbx.com":[26],"hostserverz.com":[26],"tophostdeal.com":[26],"selfhostt.com":[26],"godstoryinfo.com":[26,666,769,904,905,906,907],"artoffocas.com":[26,666,769,904,905,906,907],"faperplace.com":[27,85,88],"freepornstream.cc":[27,85],"kinkyporn.cc":[27,85,88],"movstube.net":[27,85],"tvporn.cc":[27,85,88],"napiszar.com":[27,88],"acervodaputaria.com.br":[27],"championdrive.co":[28],"megacanais.com":[28],"sanet.lc":[28],"ythd.org":[28,332,340],"dailypudding.com":[28,222],"turkedebiyati.org":[29],"bestmp3converter.com":[29,578],"animeindo.asia":[30],"badtaste.it":[31],"mylivestream.pro":[32,450],"voodc.com":[32,114,222,794],"tubedupe.com":[33,155],"madchensex.com":[33],"eroxia.com":[33],"pornoleon.com":[33,317,318],"jumboporn.xyz":[34],"exgirlfriendmarket.com":[34],"123strippoker.com":[34],"striptube.net":[34],"short-url.link":[35,152],"s.sseluxx.com":[35],"link-to.net":[35,98],"underhentai.net":[35,289,307],"linkconfig.com":[35],"anomize.xyz":[35,221],"bdlink.pw":[35],"telenord.it":[35],"vkprime.com":[35],"yesdownloader.com":[35],"tonanmedia.my.id":[35,106,653],"modcombo.com":[35],"linkjust.com":[36],"qlinks.eu":[36],"pewgame.com":[36,130,329,330],"link.asiaon.top":[36,130],"beingtek.com":[36,130],"techymedies.com":[36,153],"trxking.xyz":[36],"windowslite.net":[36,264],"droplink.co":[36,130],"themezon.net":[36,100,130,702,908],"atglinks.com":[36,236,911],"gotgayporn.com":[37],"vikiporn.com":[37,57],"pussyspot.net":[37,88],"porndr.com":[37],"liveru.sx":[37],"insuredhome.org":[39],"nudegista.com":[39],"uflash.tv":[40,196,197],"teensark.com":[41],"collegehdsex.com":[41],"twatis.com":[41,76],"uiporn.com":[41],"sensualgirls.org":[41],"ariestube.com":[41],"asian-teen-sex.com":[41],"asianporntube69.com":[41],"bdsmwaytube.com":[41],"desimmshd.com":[41,310],"exclusiveindianporn.com":[41],"figtube.com":[41],"hd-tube-porn.com":[41],"alotporn.com":[41,54,80,88],"pornmam.com":[41,88],"pornabcd.com":[41,88],"wowpornlist.xyz":[41],"xemales.com":[41,88],"coindice.win":[42,133],"orangespotlight.com":[42],"plugincim.com":[42],"fivemturk.com":[42],"digitalstudiome.com":[42],"mcfucker.com":[43],"imgprime.com":[44,45],"imgcloud.pw":[46],"namethatporn.com":[46],"3movs.com":[46,94,95],"clipartmax.com":[47],"novohot.com":[48],"gulf-up.com":[48,328],"ancensored.com":[48,127],"hentaipulse.com":[49],"celebritymovieblog.com":[50],"hentaianimedownloads.com":[50],"boobsrealm.com":[50,213],"nimegami.id":[52],"noticias.gospelmais.com.br":[53],"cotannualconference.org.uk":[55],"freeporn8.com":[56,532,579],"hotpornfile.org":[57,138,139,140,141],"jizzberry.com":[57],"filmpornofrancais.fr":[57],"onlinemschool.com":[58],"redhdtube.xxx":[61],"leviathanmanga.com":[61],"pussyspace.com":[62,63,64,65,66,67,68],"webcheats.com.br":[69,70],"friendproject.net":[71],"nationalgeographic.fr":[72,208],"asyaanimeleri.top":[74],"axomtube.in":[74],"banglachotigolpo.xyz":[74],"coomer1.net":[74],"echiman.com":[74],"incgrepacks.com":[74],"javsubindo.com":[74,337],"kuronavi.blog":[74],"mangarawad.fit":[74],"mangatrend.org":[74,871],"sexpin.net":[74],"socigames.com":[74],"spotidownloader.com":[74],"tatli.biz":[74],"theblank.net":[74],"porhubvideo.com":[74,153,623],"webseriessex.com":[74,153,623],"nakedgirlsroom.com":[76],"filehorse.com":[77],"watchanimesub.net":[77],"wcoanimesub.tv":[77],"healthfirstweb.com":[78,587,890],"vestimage.site":[80,348,349],"getfreesmsnumber.com":[81],"sextingforum.net":[82],"cheatcloud.cc":[83],"updato.com":[84,111],"webnovel.com":[86],"streamruby.com":[87,332,336,337,760],"19-days-manga.com":[88],"3prn.com":[88,315],"adult-empire.com":[88],"allureamateurs.net":[88],"amateurfun.net":[88],"arcjav.com":[88,339],"azmen.com":[88,797],"bestsextoons.com":[88],"bestshemaleclips.com":[88],"bolly-tube.com":[88],"boobs-mania.com":[88],"bucetaspeludas.com.br":[88],"cat3movie.org":[88,336],"centralboyssp.com.br":[88],"crazyporn.xxx":[88],"cuckold.it":[88],"depvailon.com":[88,307,336,576,577],"desimms.co":[88],"devere-group-hongkong.com":[88],"digitalbeautybabes.com":[88],"dlgal.com":[88],"dorohedoro.online":[88],"ehotpics.com":[88],"fapxl.com":[88],"finding-camellia.com":[88],"free-gay-clips.com":[88],"freegrannypornmovies.com":[88],"freehdvideos.xxx":[88],"freshshemaleporn.com":[88],"gaypornhot.com":[88,116,307,679,802],"hentai-for.net":[88],"hentai4k.com":[88],"highheelstrample.com":[88],"hotmarathistories.com":[88],"javbix.com":[88],"javenspanish.com":[88],"javfun.me":[88],"javheroine.com":[88],"jpg2.su":[88],"jpvhub.com":[88,311],"kaoskrew.org":[88],"kvador.com":[88],"lustfocus.net":[88],"mangarawjp.asia":[88],"mdtaiwan.com":[88],"milkporntube.com":[88],"momspost.com":[88],"momxxx.video":[88],"mp4-porn.net":[88],"nicheporno.com":[88],"onlineporno.cc":[88],"perisxxx.com":[88],"pinayviralsexx.com":[88],"pornachi.com":[88],"porndaa.com":[88],"pornditt.com":[88],"pornfuzzy.com":[88],"pornloupe.com":[88],"pornmom.net":[88],"pornoperra.com":[88],"queerdiary.com":[88],"readfireforce.com":[88],"rubias19.com":[88],"rule34h.com":[88],"see-xxx.com":[88],"sekaikomik.live":[88],"sexpuss.org":[88],"sexsq.com":[88],"sextubeset.com":[88],"sexyasianteenspics.com":[88],"shemalegape.net":[88,307,308,365,366],"teenxxxporn.pro":[88],"thotporn.tv":[88],"vcp.xxx":[88],"verpeliculasporno.gratis":[88],"videosxxxputas.com":[88],"viralxvideos.es":[88],"watchfreekav.com":[88],"watchporninpublic.com":[88],"webcams.casa":[88],"wetpussy.sexy":[88],"wow-mature.com":[88],"xxxxxx.hu":[88],"youramateurporn.com":[88],"yporn.tv":[88],"yufap.com":[88],"ki24.info":[89],"javplaya.com":[90],"javsubbed.xyz":[90],"embedwish.com":[90,668],"pronpic.org":[91,92,93],"gayck.com":[95],"printablecrush.com":[96,429],"psychologyjunkie.com":[96,429],"skintagsgone.com":[96],"dictionnaire-medical.net":[97],"anime-i.com":[97],"mp3fiber.com":[98,127,142],"mangacanblog.com":[98],"itudong.com":[98],"eurotruck2.com.br":[98],"megawarez.org":[99],"donghuaworld.com":[100,352,359,669],"vikingf1le.us.to":[100,346,676,928],"otomoto.pl":[100],"apl373.me":[100],"abyssplay.pages.dev":[100],"5masterzzz.site":[100],"cinefreak.net":[100,843],"nuovo.vidplayer.live":[100,455,456],"vidbox.dev":[100,121,350],"cdn.vifey.de":[100,468],"cloudorchestranova.com":[100],"zokaj.net":[100],"katdrive.link":[101],"hypershort.com":[101,922],"celebjihad.com":[102],"siamfishing.com":[103],"haaretz.com":[104,105,106,107],"quizack.com":[107,562],"getintoway.com":[107,588,589],"now.gg":[107],"selfstudybrain.com":[107],"universityequality.com":[107],"virtualstudybrain.com":[107],"websitesball.com":[107],"watchx.top":[107,661],"animefire.plus":[107],"freewsad.com":[107,673],"yt-downloaderz.com":[107],"imagetranslator.io":[107],"tekken8combo.kagewebsite.com":[107],"vectorx.top":[107],"101soundboards.com":[107,736],"backyardboss.net":[107,566],"moms.com":[107,566],"thethings.com":[107,566,1024],"vitalitygames.com":[107],"metin2alerts.com":[107],"topnewsshow.com":[108,352],"bollywoodshaadis.com":[109,156],"practicequiz.com":[109],"aplus.my.id":[109],"bbyhaber.com":[109],"bracontece.com.br":[109],"fairforexbrokers.com":[109],"line-stickers.com":[109],"m5g.it":[109],"oportaln10.com.br":[109],"safehomefarm.com":[109],"pipocamoderna.com.br":[109],"megalinks.info":[110],"megapastes.com":[110],"camhub.cc":[112,188,774,1048],"fyxxr.to":[112,321,322],"gamekult.com":[113,205],"antenasports.ru":[115],"dogsexporn.net":[116,791],"sportlife.es":[117],"inhabitat.com":[118],"lusthero.com":[119],"kissasia.cc":[120,122],"asiaon.top":[121,540],"juegosdetiempolibre.org":[121],"riazor.org":[121],"link.tl":[123,124],"sab.bz":[126],"yourhomemadetube.com":[128],"ojogos.com.br":[129],"blog.linksfire.co":[130],"e-monsite.com":[133],"udvl.com":[134,601,602],"umagame.info":[135],"gametter.com":[135],"blog.livedoor.jp":[135,399,1028,1029,1030,1031,1032,1033],"nbcnews.com":[136,368,1035,1038,1039,1040,1041],"upi.com":[136],"alcasthq.com":[137],"newscon.org":[139,582,643,644,645,646,647],"dailytech-news.eu":[139,226,918],"bostonherald.com":[143,144,1068],"pasadenastarnews.com":[144,1068],"dailylocal.com":[144,1068],"tennisactu.net":[145],"opentunnel.net":[146,780],"quizz.biz":[146],"biovetro.net":[146,738,884,916,917],"jobnoid.net":[146,738,884,916,917],"gocurrycracker.com":[147,429],"naturalbd.com":[147],"police.community":[149],"onlinesudoku.games":[150],"mpg.football":[150],"svipvids.com":[151],"vfxdownload.net":[153],"rtilinks.com":[153],"bullfrag.com":[153],"chiangraitimes.com":[153],"nullpk.com":[153,326,488],"smgplaza.com":[153,284,607,629],"simulatormods.com":[153],"ravenscans.com":[153],"cryptofaucet.xyz":[153],"butterpolish.com":[153],"chd4.com":[154],"eslfast.com":[157],"dallasobserver.com":[158],"huim.com":[159],"timesnownews.com":[160],"camporn.tube":[161,162],"camwhorescloud.com":[161,162,165],"camgoddess.tv":[163,164],"neoteo.com":[166],"oyungibi.com":[166],"newhome.de":[167],"wpgdadatong.com":[168],"heavy.com":[170,429],"admediaflex.com":[170,903],"cdrab.com":[170,903],"2ndrun.tv":[173,526],"jumpmanclubbrasil.com.br":[174],"sshconect.com.br":[174],"gagaltotal666.my.id":[174],"pandajogosgratis.com.br":[175],"uploadhaven.com":[176],"texteditor.nsspot.net":[177],"searchenginereports.net":[178],"temp-mail.org":[179],"imagetwist.com":[180,249],"miamiairportcam.com":[182],"njwildlifecam.com":[182],"portnywebcam.com":[182],"sxmislandcam.com":[182],"capital.de":[183],"animexxxsex.com":[184,185],"bravotube.asia":[184,185],"brutalanimalsfuck.com":[184,185],"fuck-beeg.com":[184,185],"milfxxxpussy.com":[184,185],"plainasianporn.com":[184,185],"sex-free-movies.com":[184,185],"sexxxanimal.com":[184,185],"narcity.com":[186],"xxxdan.com":[187,514],"kpopjjang.com":[189,238],"play-games.com":[190,399],"terashare.me":[191,893,894],"lavoixdux.com":[192],"jacquieetmichel.net":[192,272,273],"jemontremonminou.com":[194],"cinemabaz.com":[195],"cool-etv.net":[195],"darkibox.com":[195],"f123movies.com":[195],"freemoviesfull.com":[195],"fsl-stream.lu":[195],"gdrivelatino.net":[195],"kaido.to":[195,323],"megadb.net":[195],"megafilmeshd50.com":[195],"movielinkhub.xyz":[195],"moviestowatch.tv":[195],"mreader.co":[195],"onepiecepower.com":[195,222],"temp.modpro.co":[195],"remodelista.com":[198],"drivelinks.me":[199,200],"tanfacil.net":[199,200,201],"robloxscripts.com":[202],"freewebcart.com":[202,510,511],"phonenumber-lookup.info":[203],"tcheats.com":[204],"ciudadgamer.com":[206],"vox.de":[207,300],"optifine.net":[209],"mcafee-com.com":[210,610,666],"filmypoints.in":[210,352,537],"pianetamountainbike.it":[211],"bdsmporntub.com":[212],"printedwaste.com":[214],"vw-page.com":[216],"phimmoiaz.cc":[217],"notebookcheck-ru.com":[218,300,390,411],"devotag.com":[219],"swift4claim.com":[221],"androidtunado.com.br":[221],"dota2freaks.com":[221],"getpczone.com":[221],"khsm.io":[221,350,536],"desicinema.se":[222],"adffdafdsafds.sbs":[222,775],"capo6play.com":[222,794,795],"capoplay.net":[222,794,795],"ziggogratis.site":[222,794,795],"medihelp.life":[224],"mega-debrid.eu":[225],"crotpedia.net":[226],"myhindigk.com":[226],"acefile.co":[229,307],"softwaredescargas.com":[230,263],"izzylaif.com":[233],"samash.com":[234],"bilasport.net":[235],"ayo24.id":[237],"berich8.com":[237],"bloooog.it":[237,352],"chataigpt.org":[237],"nakiny.com":[237,251],"ufacw.com":[239],"pahe.ink":[241,346,543,738,948,949,950,951,952,953,954,955,956,957,958,959,960,961],"txxxporn.tube":[242],"camvideoshub.com":[243],"godmods.com":[244],"lowellsun.com":[245,1068],"playmyopinion.com":[246],"artificialnudes.com":[248],"pornahegao.xyz":[248],"nilopolisonline.com.br":[250],"thebharatexpressnews.com":[251],"gojo2.com":[251],"boredbat.com":[251],"atlantic10.com":[252],"big12sports.com":[252],"daytonflyers.com":[252],"gamecocksonline.com":[252],"golobos.com":[252],"mutigers.com":[252],"navysports.com":[252],"smcgaels.com":[252],"ucirvinesports.com":[252],"1pack1goal.com":[252],"mercerbears.com":[252],"towsontigers.com":[252],"godrakebulldog.com":[252],"lonestarconference.org":[252],"alaskananooks.com":[252],"golancers.ca":[252],"kentstatesports.com":[252],"pittband.com":[252],"sidearmsocial.com":[252],"snhupenmen.com":[252],"collegefootballplayoff.com":[252],"cubuffs.com":[252],"osubeavers.com":[252],"pittsburghpanthers.com":[252],"thesundevils.com":[252],"goducks.com":[252],"k-statewomenshoops.org":[252],"ksusports.com":[252],"scarletknights.com":[252],"texastech.com":[252],"ukathletics.com":[252],"utsports.com":[252],"animenew.com.br":[253],"idealight.it":[253],"zataz.com":[253],"theshedend.com":[254],"miniwebtool.com":[254],"jotapov.com":[255],"fangraphs.com":[256,257],"player.gamezone.de":[258],"brigitte.de":[259,300],"plus.rtl.de":[260,846],"rtl.de":[261,300,594],"xiaomi-miui.gr":[262],"ilovephd.com":[267],"almezoryae.com":[268],"dafontvn.com":[268],"fapeza.com":[269,336,808,809],"gigaho.com":[271],"haoweichi.com":[271],"9hentai.so":[274,275,276],"boainformacao.com.br":[277],"soundboards.gg":[277],"fake-it.ws":[278],"telesintese.com.br":[279],"dzienniklodzki.pl":[280],"gloswielkopolski.pl":[280],"gol24.pl":[280,377],"kurierlubelski.pl":[280],"seznamzpravy.cz":[281,618,619],"xiaomitools.com":[282],"link.cgtips.org":[282,509],"ourcoincash.xyz":[282,561,599,844],"nysainfo.pl":[283],"brandstofprijzen.info":[285],"gamingvital.com":[286],"acdriftingpro.com":[287,288],"avellinotoday.it":[290,524],"casertanews.it":[290,524],"cataniatoday.it":[290,524],"riminitoday.it":[290,524],"salernotoday.it":[290,524],"gdl.freegogpcgames.xyz":[291],"paste4free.site":[291,307,350],"onworks.net":[292],"yabiladi.com":[292],"androidadult.com":[293,295,307,352,639,640,784],"tvepg.eu":[294],"subsvip.com":[296],"testlanguages.com":[297],"paginadanoticia.com.br":[298],"telegratuita.com":[299],"allgemeine-zeitung.de":[300],"ariva.de":[300],"auto-motor-und-sport.de":[300],"autoextrem.de":[300],"autorevue.at":[300],"berliner-zeitung.de":[300],"buzzfeed.de":[300,399],"cavallo.de":[300],"computerbild.de":[300,390,417,1049],"derwesten.de":[300],"donnerwetter.de":[300,302],"e-hausaufgaben.de":[300],"fanfiktion.de":[300,302],"fettspielen.de":[300],"finanznachrichten.de":[300],"fnp.de":[300,399],"funandnews.de":[300],"fussballdaten.de":[300],"gamezone.de":[300],"giessener-allgemeine.de":[300,399],"haz.de":[300],"hifi-forum.de":[300],"klettern-magazin.de":[300],"laut.de":[300],"lustaufsleben.at":[300],"lustich.de":[300],"meine-anzeigenzeitung.de":[300,399],"mittelbayerische.de":[300],"modhoster.de":[300],"morgenpost.de":[300],"musikexpress.de":[300],"newsbreak24.de":[300],"notebookchat.com":[300],"noz-cdn.de":[300],"och.to":[300],"promipool.de":[300],"promobil.de":[300],"radio.dk":[300],"radio.net":[300],"rheinische-anzeigenblaetter.de":[300],"salzgitter-zeitung.de":[300],"schwaebische-post.de":[300,399],"taschenhirn.de":[300],"tv-media.at":[300],"unicum.de":[300],"unnuetzes.com":[300],"unsere-helden.com":[300,302],"weather.us":[300],"werra-rundschau.de":[300,399],"ze.tt":[300],"meineorte.com":[301],"ipatriot.com":[304],"concomber.com":[305],"funnyand.com":[305],"dailytruthreport.com":[305],"livinggospeldaily.com":[305],"thepolitistick.com":[305],"kresy.pl":[305],"wltreport.com":[305],"appteka.store":[306],"1bit.space":[307,502],"3dporndude.com":[307],"4horlover.com":[307,352],"aeblender.com":[307],"ak47sports.com":[307],"allplayer.tk":[307],"anidl.org":[307,326],"animespire.net":[307],"animestotais.xyz":[307],"anitube.pro":[307],"bikinitryon.net":[307],"boyfuck.me":[307,352,365,366],"cashurl.in":[307],"countylocalnews.com":[307],"cumception.com":[307],"deutschepornos.me":[307],"downloadrips.com":[307],"dyngutter.net":[307],"estrenosdoramas.net":[307],"femdom-joi.com":[307,337],"hdpornflix.com":[307],"hopepaste.download":[307],"infosgj.free.fr":[307],"jav-zozo.live":[307],"javsek.net":[307,735],"jrants.com":[307,362],"krussdomi.com":[307],"lplaygo.com":[307],"luluvdoo.com":[307,332,336,340],"novelpdf.xyz":[307],"oubghas.xyz":[307,336],"pornfits.com":[307],"pornofaps.com":[307],"pornotorrent.com.br":[307],"pxxbay.com":[307],"robaldowns.com":[307],"romancetv.site":[307],"sexdicted.com":[307,336],"stream25.xyz":[307],"streambucket.net":[307],"telegramgroups.xyz":[307],"tightsexteens.com":[307],"torrsexvid.com":[307],"tubexplayer.com":[307],"turkishseriestv.org":[307],"turksub24.net":[307],"vfxmed.com":[307],"vstorrent.org":[307],"yeshd.net":[307,325],"yourdailypornvideos.ws":[307],"zerion.cc":[307],"zerocoin.top":[307],"tabootube.to":[308],"icyporno.com":[309],"kr18plus.com":[310],"subtaboo.com":[310],"fireflix.pages.dev":[313],"letsporn.com":[314],"sexmoza.com":[315],"blowjobgif.net":[316],"hentaiocean.com":[319],"web.epalovo.com":[321,322],"pimpbunny.com":[322],"api.webs.moe":[323],"infinityscans.net":[323,749,750,751,752,753],"playertv.net":[323,628],"skidrowcodex.net":[323,714],"stream4free.live":[323,327],"watchdoctorwhoonline.com":[323,326],"movieloversworld.com":[324],"airportseirosafar.com":[325],"givemenbastreams.com":[325],"gyonlineng.com":[325],"hdmovies23.com":[325],"janjua.tv":[325],"lespassionsdechinouk.com":[325,326,327],"mangasco.com":[325],"uppit.com":[325,331],"yt1s.com":[325],"fileguru.net":[326],"gentlewasher.com":[326],"hds-streaming-hd.com":[326],"moviescounnter.com":[326],"nkiri.com":[326],"tcpermaculture.com":[326],"uctnew.com":[326],"watchtheofficetv.com":[326],"wintub.com":[326],"y-2mate.com":[326],"ytconverter.app":[326],"animespank.com":[327],"downloadmusic.info":[327],"linksdegrupos.com.br":[327],"projectfreetv.one":[327],"yts-subs.com":[327],"8-ball-magic.com":[328],"arnaqueinternet.com":[328],"readingbd.com":[328],"theismailiusa.org":[328],"zplayer.live":[328],"anime3rb.com":[332],"embasic.pro":[332],"filmyzilla5.com":[332],"fsportshd.net":[332],"fztvseries.ng":[332,517],"mgread.io":[332],"movieku.ink":[332],"olympustaff.com":[332,825,826],"pressplay.cam":[332],"sportsloverz.xyz":[332,450],"streamta.site":[332,737],"ups2up.fun":[332,335,336,337,346,568],"vcloud.lol":[332],"crichd-player.top":[332],"anitube.vip":[332,761,762,763,764,766],"caroloportunidades.com.br":[332,761,762,763,764,765],"fstream365.com":[333],"streamtpmedia.com":[333],"webxzplay.cfd":[333],"18comic.vip":[336],"18jav.tv":[336],"anchira.to":[336],"cyberdrop.me":[336],"javlab.net":[336],"javmeta.com":[336],"madouqu.com":[336,458],"nsfwyoutube.com":[336],"pawchive.pw":[336],"rawkuma.net":[336,340],"twitchnosub.com":[336,474,841],"xxxpicss.com":[336],"youwatch.monster":[336],"mym-db.com":[337],"pawastreams.pro":[338,346,361],"mc-hacks.net":[339,360],"123animehub.cc":[340],"duboku.info":[340],"jkanime.net":[340],"movies4us.co":[340],"toonily.com":[340],"updown.icu":[340],"nekolink.site":[341,342,343,344],"javeve.tv":[345,879],"book18.fans":[347],"driving.ca":[350,374,390,392,418,963,1022],"ottawasun.com":[350,374,390,392,418,963,1022],"thestarphoenix.com":[350,374,390,392,418,963],"winnipegsun.com":[350,374,390,392,418,963],"weknowconquer.com":[350],"idlixku.com":[350,815,816,817,818,819],"splay.id":[350,847],"livetv.moviebite.cc":[350,849],"engel-horoskop.de":[351],"3gpterbaru.com":[352],"3rabsports.com":[352],"4spaces.org":[352],"9-gld.net":[352],"alanyapower.com":[352],"allcelebritywiki.com":[352],"analysis-chess.io.vn":[352],"androidfacil.org":[352],"anime-torrent.com":[352],"aozoraapps.net":[352],"atgstudy.com":[352],"audiotrip.org":[352],"baithak.news":[352],"beaddiagrams.com":[352],"bibliotecadecorte.com":[352],"bibliotecahermetica.com.br":[352],"bigdata-social.com":[352],"byswiizen.fr":[352],"calvyn.com":[352],"championpeoples.com":[352],"check-imei.info":[352],"chihouban.com":[352],"chikonori.com":[352],"crackcodes.in":[352],"dailytips247.com":[352],"derusblog.com":[352],"dinheirocursosdownload.com":[352],"djqunjab.in":[352],"doumura.com":[352],"downloads.sayrodigital.net":[352],"drakecomic.com":[352],"dubaitime.net":[352],"ecommercewebsite.store":[352],"editorsadda.com":[352],"edivaldobrito.com.br":[352],"edukamer.info":[352],"elearning-cpge.com":[352],"ent.f-frontier.com":[352],"epsilonakdemy.com":[352],"erreguete.gal":[352],"faqwiki.us":[352,617,1010],"felicetommasino.com":[352],"forexrw7.com":[352,891,913,914,915],"francaisfacile.net":[352],"freegetcoins.com":[352],"funeral-memorial.com":[352],"gadgetxplore.com":[352],"gaminglariat.com":[352],"gogueducation.com":[352],"gsdn.live":[352],"gtavi.pl":[352],"harbigol.com":[352],"healthcheckup.com":[352],"heartrainbowblog.com":[352],"hobbykafe.com":[352],"hojii.net":[352],"hoofoot.net":[352],"hyogo.ie-t.net":[352],"iggtech.com":[352,711],"individualogist.com":[352],"infocycles.com":[352],"informatudo.com.br":[352],"insider-gaming.com":[352,368,399,429,1024],"insurancepost.xyz":[352],"jcutrer.com":[352],"juninhoscripts.com.br":[352],"kali.wiki":[352],"kana-mari-shokudo.com":[352],"kinisuru.com":[352],"kodaika.com":[352],"korogashi-san.org":[352],"lecanalauditif.ca":[352],"lectormh.com":[352],"lglbmm.com":[352],"librasol.com.br":[352],"linuxexplain.com":[352],"lucrebem.com.br":[352],"lycee-maroc.com":[352],"manhastro.net":[352],"maps4study.com.br":[352],"masterpctutoriales.com":[352],"medytour.com":[352],"mixmods.com.br":[352],"mockupcity.com":[352],"mockupgratis.com":[352],"morinaga-office.net":[352],"msonglyrics.com":[352,358],"musictip.net":[352],"mypace.sasapurin.com":[352],"neservicee.com":[352],"nodenspace.com":[352],"novel-gate.com":[352],"novelbob.com":[352],"oatuu.org":[352],"onneddy.com":[352],"otokukensaku.jp":[352],"pandanote.info":[352],"paolo9785.com":[352],"parisporn.org":[352],"parking-map.info":[352],"pc-hobby.com":[352],"pdfstandards.net":[352],"porlalibreportal.com":[352],"pressurewasherpumpdiagram.com":[352],"publicdomainq.net":[352],"railwebcams.net":[352],"recipenp.com":[352],"revistaapolice.com.br":[352],"rightdark-scan.com":[352],"ryansharich.com":[352],"saekita.com":[352],"samurai.rzword.xyz":[352],"satoshifaucet.io":[352],"shipseducation.com":[352],"socebd.com":[352],"softcobra.com":[352],"spinoff.link":[352],"start-to-run.be":[352],"stimotion.pl":[352],"sullacollina.it":[352],"superpackpormega.com":[352],"symboleslowianskie.pl":[352],"technewslive.org":[352],"technorozen.com":[352],"thedigitaltheater.com":[352],"thegnomishgazette.com":[352],"thiagorossi.com.br":[352],"tokoasrimotedanpayet.my.id":[352],"toorco.com":[352],"trgtkls.org":[352],"trovapromozioni.it":[352],"tukangsapu.net":[352],"tutorialesdecalidad.com":[352],"tw.xn--h9jepie9n6a5394exeq51z.com":[352],"udemyking.com":[352],"uozzart.com":[352],"ustvgo.live":[352],"venus-and-mars.com":[352],"viciante.com.br":[352],"voidtruth.com":[352],"wolfgame-ar.site":[352],"www2.tmyinsight.net":[352],"yakisurume.com":[352],"yestech.xyz":[352],"mathcrave.com":[352,363],"richtoscan.com":[352],"headlinerpost.com":[352,909],"thesaltysoldier.com":[353],"hardwaretimes.com":[354],"naruldonghua.com":[355],"old-young.vip":[357],"karanpc.com":[359,367],"drivers.plus":[359],"wristreview.com":[360],"abogadosrosarinos.com":[360,1015],"volksliederarchiv.de":[362],"ibooks.to":[362,534],"prajwaldesai.com":[364,574],"cgtips.org":[365,366,508],"freereadnovel.online":[365,366],"portable4pc.com":[365,366,491,492],"kemiox.com":[367],"teksnologi.com":[367],"franceprefecture.fr":[367,628],"jazbaat.in":[367],"appkamods.com":[367],"blackenterprise.com":[368],"knowyourmeme.com":[368,379,1071],"motorbiscuit.com":[368,429],"playstationlifestyle.net":[368,373],"15min.lt":[369,521],"allaboutthetea.com":[369],"audiomack.com":[369],"brobible.com":[369,429],"didyouknowfacts.com":[369,1024],"fark.com":[369],"flickr.com":[369,482],"free-power-point-templates.com":[369],"freeconvert.com":[369,399,1024],"grunge.com":[369,429],"homeglowdesign.com":[369,1024],"last.fm":[369],"mardomreport.net":[369,1024],"melangery.com":[369,1024],"nothingbutnewcastle.com":[369,1024],"sbnation.com":[369],"sportsgamblingpodcast.com":[369,1024],"worldstar.com":[369,384,1000,1050],"gameslantern.com":[371],"centredaily.com":[372],"ledger-enquirer.com":[372],"sanluisobispo.com":[372],"tri-cityherald.com":[372],"billboard.com":[373,390,391,392,414,1021,1022],"deadline.com":[373,390,391,392,404,414,1021],"sourcingjournal.com":[373,390,391,392,414],"liveoutdoors.com":[373],"applevalleynewsnow.com":[373],"crossroadstoday.com":[373],"myupnow.com":[373],"5newsonline.com":[375,1022,1023],"cbs19.tv":[375,1022],"cenlanow.com":[375],"fox51.com":[375],"informnny.com":[375],"kdvr.com":[375],"kron4.com":[375],"ksn.com":[375],"ksnt.com":[375],"nwahomepage.com":[375],"rochesterfirst.com":[375],"wbtw.com":[375],"weareiowa.com":[375,1022],"wearewvproud.com":[375],"wnct.com":[375],"wsav.com":[375],"wtol.com":[375,1022,1023],"wvnstv.com":[375],"wwltv.com":[375,1022,1023],"wzzm13.com":[375,1022,1023],"biblestudytools.com":[376,667],"worshiphousekids.com":[376],"mountain-forecast.com":[376,378],"snow-forecast.com":[376,378],"motorsport.com":[378,399,608,609],"cheezburger.com":[380,381],"burlingtoncountytimes.com":[382],"citizen-times.com":[382],"coloradoan.com":[382],"columbiatribune.com":[382],"daily-jeff.com":[382],"floridatoday.com":[382],"greenvilleonline.com":[382],"hillsdale.net":[382],"htrnews.com":[382],"independentmail.com":[382],"indystar.com":[382],"lansingstatejournal.com":[382],"lcsun-news.com":[382],"monroenews.com":[382],"mpnnow.com":[382],"news-press.com":[382],"nwfdailynews.com":[382],"petoskeynews.com":[382],"phillyburbs.com":[382],"pjstar.com":[382],"reporter-times.com":[382],"seacoastonline.com":[382],"southbendtribune.com":[382],"stargazette.com":[382],"statesmanjournal.com":[382],"staugustine.com":[382],"the-review.com":[382],"timesrecordnews.com":[382],"timestelegram.com":[382],"tmnews.com":[382],"tricountyindependent.com":[382],"tuscaloosanews.com":[382],"vvdailypress.com":[382],"wausaudailyherald.com":[382],"dexerto.com":[383,399],"eater.com":[384],"dengarden.com":[385,386,387,388,426],"mensfitness.com":[385,386,387,388,426],"paradehomeandgarden.com":[385,386,387,388,426],"sportsseoul.com":[389,1028,1029,1030,1031,1032,1033],"mykhel.com":[389,425,1028,1029,1030,1031,1032,1033],"bhg.com":[390],"lifewire.com":[390],"mydomaine.com":[390],"simplyrecipes.com":[390],"woodmagazine.com":[390],"femmeactuelle.fr":[390,391,419],"harpersbazaar.fr":[390,391,419],"broncosportforum.com":[390,391,392,420],"cayenneevforum.com":[390,391,392,420],"cybertruckownersclub.com":[390,391,392,420],"mustang6g.com":[390,391,392,420],"rivianforums.com":[390,391,392,420],"xterraforum.com":[390,391,392,420],"nationalworld.com":[390,405],"nottinghamworld.com":[390,405],"myhomebook.de":[390,417],"petbook.de":[390,417],"androidcentral.com":[390,391,421],"discover.futureplc.com":[390,391,421],"golfmonthly.com":[390,391,421],"guitarplayer.com":[390,391,421],"guitarworld.com":[390,391,421],"imore.com":[390,391,421],"laptopmag.com":[390,391,421],"loudersound.com":[390,391,421],"musicradar.com":[390,391,421],"toptenreviews.com":[390,391,421],"conselhosetruques.com":[390,405],"trucs-et-astuces.co":[390,405],"gamezop.com":[390,503],"gamezop.io":[390],"umogames.com":[390],"irunfar.com":[390,391,414,429],"chillizet.pl":[390,391,408],"haps.pl":[390,391,408],"adrenaline.com.br":[390,408],"animalia.bio":[390,412],"buchstaben.com":[390,399,407],"computerfrage.net":[390,399,405,1028,1029,1030,1031,1032,1033],"exceljet.net":[390,405],"hk01.com":[390,427,1055],"km77.com":[390,399,410,411,1028,1029,1030,1031,1032,1033],"mamastar.jp":[390,391,399,405,409,413,1028,1029,1030,1031,1032,1033],"newatlas.com":[390,399,400,402,403,405],"oxfordlearnersdictionaries.com":[390,391,392,399,405,408,1028,1029,1030,1031,1032,1033],"sms24.me":[390,391,414],"thetruthaboutcars.com":[390,393],"tvtv.ca":[390,399,406,606,1028,1029,1030,1031,1032,1033],"tvtv.us":[390,399,406,606,1028,1029,1030,1031,1032,1033],"wordfinderx.com":[390,399],"wykop.pl":[390,391,408,867],"arrowheadaddict.com":[390,400,416],"beargoggleson.com":[390,400,416],"climbingtalshill.com":[390,400,416],"ebonybird.com":[390,400,416],"huskercorner.com":[390,400,416],"ninernoise.com":[390,400,416],"thatballsouttahere.com":[390,400,416],"thepewterplank.com":[390,400,416],"s1000rrforum.com":[391,399],"santafeforums.com":[391,399],"seadoospark.org":[391,399],"seltosforum.com":[391,399],"solanforum.com":[391,399],"spoiledmaltese.com":[391,399],"srt4mation.com":[391,399],"srtforums.com":[391,399],"ssrfanatic.com":[391,399],"stevesnovasite.com":[391,399],"suzukiatvforums.com":[391,399],"radio-ao-vivo.com":[392,422],"radio-canada-online.com":[392,422],"radio-ecuador.org":[392,422],"radios-bolivia.com":[392,422],"probuildstats.com":[392],"kprofiles.com":[392],"relogioonline.com.br":[392,430],"spanjevandaag.com":[392],"vclock.com":[392],"redesigndaily.com":[393],"petguide.com":[393],"weeronline.nl":[394],"centralfifetimes.com":[395],"eastlothiancourier.com":[395],"irvinetimes.com":[395],"beautycon.com":[396],"lifehacker.jp":[397,1028,1029,1030,1031,1032,1033],"gentosha-go.com":[398],"mp1st.com":[399,429],"aucfree.com":[399,1028,1029,1030,1031,1032,1033],"canarystreetcrafts.com":[399,429],"cinetrafic.fr":[399,1028,1029,1030,1031,1032,1033],"dallashoopsjournal.com":[399],"fixthecfaa.com":[399],"freeride.com":[399,429],"horairesdouverture24.fr":[399,1028,1029,1030,1031,1032,1033],"idokep.hu":[399,1028,1029,1030,1031,1032,1033],"invoice-generator.com":[399],"jigsawexplorer.com":[399,428],"nationaltoday.com":[399,1028,1029,1030,1031,1032,1033],"petitfute.com":[399,1028,1029,1030,1031,1032,1033],"soccerdigestweb.com":[399,1028,1029,1030,1031,1032,1033],"spaghetti-interactive.it":[399],"videocelts.com":[399],"vimm.net":[399],"wamgame.jp":[399],"akb48glabo.com":[399,1028,1029,1030,1031,1032,1033],"dareda.net":[399,1028,1029,1030,1031,1032,1033],"exawarosu.net":[399,1028,1029,1030,1031,1032,1033],"fiveslot777.com":[399,1028,1029,1030,1031,1032,1033],"girlsvip-matome.com":[399,1028,1029,1030,1031,1032,1033],"jumpsokuhou.com":[399,1028,1029,1030,1031,1032,1033],"kijyomatome-ch.com":[399,1028,1029,1030,1031,1032,1033],"konoyubitomare.jp":[399,1028,1029,1030,1031,1032,1033],"livedoor.blog":[399,1028,1029,1030,1031,1032,1033],"news-buzz1.com":[399,1028,1029,1030,1031,1032,1033],"squallchannel.com":[399,1028,1029,1030,1031,1032,1033],"stellanspice.com":[399,429],"automesseweb.jp":[399],"webcartop.jp":[399],"24hamburg.de":[399],"chiemgau24.de":[399],"echo24.de":[399],"herbstfest-rosenheim.de":[399],"homeofsports.de":[399],"nextg.tv":[399],"rosenheim24.de":[399],"300cforumz.com":[399],"350z-tech.com":[399],"360tuna.com":[399],"3800pro.com":[399],"4activetalk.com":[399],"4xeforums.com":[399],"6thgenram.com":[399],"adxtalk.com":[399],"antaraownersclub.com":[399],"archerytalk.com":[399],"arkansashunting.net":[399],"arteonforums.com":[399],"basset.net":[399],"bc4x4.com":[399],"bowfishingcountry.com":[399],"broncosporttalk.com":[399],"bullnettlenews.com":[399],"byd-forums.com":[399],"cadillacforums.com":[399],"caliberforumz.com":[399],"can-amelectric.com":[399],"cheyennechat.com":[399],"chicagolandfishing.com":[399],"chiefmotorcycleforum.com":[399],"civinfo.com":[399],"classic-jdm.com":[399],"climbingforums.com":[399],"club4g.org":[399],"clubxterra.org":[399],"coltforum.com":[399],"commanderforums.org":[399],"cx3forum.com":[399],"cx500forum.com":[399],"cx50forums.com":[399],"cycleforums.com":[399],"danieldefenseforums.com":[399],"daytonaowners.com":[399],"dealsforum.com":[399],"defendersource.com":[399],"defensivecarry.com":[399],"dendroboard.com":[399],"dfwstangs.net":[399],"dodge-nitro.com":[399],"dootalk.com":[399],"drywalltalk.com":[399],"e46fanatics.com":[399],"electricmotorcyclesforum.com":[399],"etransitforum.com":[399],"ex90forum.com":[399],"f150forumz.com":[399],"ferrari-talk.com":[399],"fordfusionclub.com":[399],"fordtough.ca":[399],"fordtransitusaforum.com":[399],"g5club.net":[399],"genesisevforum.com":[399],"genesisforums.org":[399],"genesisg70forum.com":[399],"georgianbaymessageboard.com":[399],"gl1800riders.com":[399],"glaowners.com":[399],"gsxr.com":[399],"gtoforum.com":[399],"havocxforum.com":[399],"hkpro.com":[399],"iawaterfowlers.com":[399],"ifish.net":[399],"imboc.com":[399],"infinitiq60.org":[399],"jeepgarage.org":[399],"jeeppatriot.com":[399],"jettajunkie.com":[399],"jpaceforum.com":[399],"k1600forum.com":[399],"kawasakiz650.com":[399],"kiastonicforum.org":[399],"lakestclair.net":[399],"landcruiser-forum.com":[399],"layitlow.com":[399],"legacygt.org":[399],"lincolnevforum.com":[399],"lotustalk.com":[399],"ls1gto.com":[399],"ltr450hq.com":[399],"lxforums.com":[399],"magnetoforum.com":[399],"michigan-sportsman.com":[399],"midwest-horse.com":[399],"millwrighttalk.com":[399],"mitsubishi-forums.com":[399],"modeltrainforum.com":[399],"motorcycletherapy.net":[399],"motorsportsracingtalk.com":[399],"nationalgunforum.com":[399],"newbeetle.org":[399],"newbrunswickhunting.com":[399],"newcougar.org":[399],"newscionxb.com":[399],"nordenforums.com":[399],"novas.net":[399],"ourbeagleworld.com":[399],"outbackers.com":[399],"pacificaforums.com":[399],"powerequipmentforum.com":[399],"powerstroke.org":[399],"predatortalk.com":[399],"preludeonline.com":[399],"preparedsociety.com":[399],"r1-forum.com":[399],"r6messagenet.com":[399],"rangerforums.net":[399],"rangerovers.net":[399],"rimfirecentral.com":[399],"roofingtalk.com":[399],"rzrforums.net":[399],"t-goforum.com":[399],"texas4x4.org":[399],"thebassbarn.com":[399],"thektog.org":[399],"thelureforum.com":[399],"thenewx.org":[399],"tjcruiserforums.com":[399],"transalpowners.com":[399],"triumph675.net":[399],"trx250r.net":[399],"v8bikeriders.com":[399],"vikingforum.net":[399],"vn750.com":[399],"volkszone.com":[399],"vwscout.org":[399],"wranglerboard.com":[399],"xdforum.com":[399],"xdtalk.com":[399],"xmowners.com":[399],"xpowerforums.com":[399],"xrv.org.uk":[399],"yorkshire-divers.com":[399],"zrvforum.com":[399],"zxforums.com":[399],"niice-woker.com":[401,1028,1029,1030,1031,1032,1033],"gamingbible.com":[415],"sportbible.com":[415],"thecontentbible.com":[415],"fakt.pl":[423,470],"lendi.pl":[423],"kr-weathernews.com":[424],"winshell.de":[425],"tikmate.app":[425,674,675],"quotesshine.com":[425],"101cookingfortwo.com":[428],"12minuteathlete.com":[428],"1500days.com":[428],"180sx.club":[428],"320sycamoreblog.com":[428],"411mania.com":[428],"604now.com":[428],"8020automotive.com":[428],"easydessertrecipes.com":[428],"easynotecards.com":[428],"easyrecipedepot.com":[428],"eatfigsnotpigs.com":[428],"eatingwitherica.com":[428],"eatlittlebird.com":[428],"ebicycles.com":[428],"economicshelp.org":[428],"ellaclaireinspired.com":[428],"emilylaurae.com":[428],"employmentlawhandbook.com":[428],"enchartedcook.com":[428],"encyclopedia.com":[428],"engineerboards.com":[428],"english-grammar-lessons.com":[428],"entertainmentnow.com":[428],"episodehive.com":[428],"eregulations.com":[428],"erinobrien.life":[428],"errenskitchen.com":[428],"errorfixer.co":[428],"ethanchlebowski.com":[428],"eutawstreetreport.com":[428],"everydaycheapskate.com":[428],"everydaynourishingfoods.com":[428],"jamiecooksitup.net":[428],"jaroflemons.com":[428],"jawnsicooked.com":[428],"jazznearyou.com":[428],"jesshuff.com":[428],"jessicadimas.com":[428],"jessicanturner.com":[428],"jonathanzaragoza.com":[428],"jordanjetsets.com":[428],"joujoutravels.com":[428],"joyousapron.com":[428],"justbrightideas.com":[428],"justplaincooking.ca":[428],"justweather.org":[428],"k9ofmine.com":[428],"kanji.tools":[428],"katheats.com":[428],"kdnuggets.com":[428],"kiddingaroundcharlotte.com":[428],"kidsactivitiesblog.com":[428],"kindergartenworks.com":[428],"kingshotcalculator.com":[428],"kingshotoptimizer.com":[428],"kitchen335co.com":[428],"kitchensanity.com":[428],"kitchenseer.com":[428],"kitchentreaty.com":[428],"kitchinsider.com":[428],"knitfarious.com":[428],"knitting-news.com":[428],"lakemchenryscanner.com":[428],"lanebakery.com":[428],"largescaleforums.com":[428,567],"laughingplace.com":[428],"laurenslatest.com":[428],"lavenderandmacarons.com":[428],"lavidanomad.com":[428],"lazyadmin.nl":[428],"leafyjournal.com":[428],"learnenglish.com":[428],"lemonsandlattes.com":[428],"lexiscleankitchen.com":[428],"lifeismessyandbrilliant.com":[428],"lifeissweeterbydesign.com":[428],"linuxgenie.net":[428],"listverse.com":[428],"littlebitsof.com":[428],"littlehouseoffour.com":[428],"littlesunnykitchen.com":[428],"littleworldofwhimsy.com":[428],"liveboldandbloom.com":[428],"liveeatlearn.com":[428],"livinglifeandlearning.com":[428],"lmld.org":[428],"louisianacookin.com":[428],"loveandlemons.com":[428],"loveandrenovations.com":[428],"lovefilipinofood.com":[428],"lovefromtheoven.com":[428],"lowcarblove.com":[428],"lucykatecrochet.com":[428],"luv2garden.com":[428],"lyricle.app":[428],"nerdburglars.net":[428],"nextofwindows.com":[428],"nexuspointnews.com":[428],"ninahendrick.com":[428],"nobiggie.net":[428],"norinesnest.com":[428],"notjustahousewife.net":[428],"nourish-and-fete.com":[428],"nourishingminimalism.com":[428],"nremtpracticetest.com":[428],"numstheword.com":[428],"nutritionistreviews.com":[428],"nycforfree.co":[428],"oilburners.net":[428],"oldhousesusa.com":[428],"omaddiet.com":[428],"omgchocolatedesserts.com":[428],"onebalancedlife.com":[428],"onebeautifulhomeblog.com":[428],"onepotdishrecipe.com":[428],"oneshetwoshe.com":[428],"onlineguitarbooks.com":[428],"optimizedportfolio.com":[428],"orangebloods.com":[428],"organizingmoms.com":[428],"orlando-parenting.com":[428],"ourhappymess.com":[428],"ourlifetastesgood.com":[428],"ourwovenjourney.com":[428],"outdoors.com":[428],"outdoortroop.com":[428],"overthebigmoon.com":[428],"uglyducklingbakery.com":[428],"uncovercolorado.com":[428],"uncovervietnam.com":[428],"unscramblex.com":[428],"upliftingmayhem.com":[428],"vanlifers.com":[428],"veganfamilyrecipes.com":[428],"veganfoodlover.com":[428],"vegehomecooking.com":[428],"veggiekinsblog.com":[428],"videochums.com":[428],"vincenzosplate.com":[428],"vintageleatherjackets.org":[428],"voyagebaltimore.com":[428],"webdesignerdepot.com":[428],"wendaful.com":[428],"weraveyou.com":[428],"wereintherockies.com":[428],"wereparents.com":[428],"whatihavelearnedteaching.com":[428],"whattogetmy.com":[428],"whereverwriter.com":[428],"wholesomemadeeasy.com":[428],"wideopenspaces.com":[428],"wildernessredefined.com":[428],"wildexplained.com":[428],"winning-homebrew.com":[428],"witchyspiritualstuff.com":[428],"withthewoodruffs.com":[428],"woodimprove.com":[428],"wordsaladgame.com":[428],"worldboxingnews.com":[428],"worldwarwings.com":[428],"wrappedinrust.com":[428],"wrestlecrap.com":[428],"yellowbrickhome.com":[428],"yogabasics.com":[428],"youhadmeatgardening.com":[428],"yourastrologyreading.com":[428],"yourfriendthenomad.com":[428],"yourguardianchef.com":[428],"yummiestfood.com":[428],"zardyplants.com":[428],"zenaskitchen.com":[428],"zenless.gg":[428],"zestforbaking.com":[428],"abudhabitravelplanner.com":[429],"accidentalhappybaker.com":[429],"accountantforums.com":[429],"acrylicpouring.com":[429],"addicted2decorating.com":[429],"addsaltandserve.com":[429],"adimesaved.com":[429],"afk.global":[429],"allthesvgs.com":[429],"allthingstarget.com":[429],"alphafoodie.com":[429],"alternativedish.com":[429],"alxnow.com":[429],"amandascookin.com":[429],"amazingclassiccars.com":[429],"amtraktrains.com":[429],"amytreasure.com":[429],"animalspot.net":[429],"antennaland.com":[429],"aplinsinthealps.com":[429],"appliancerepairforums.com":[429],"aquariumadvice.com":[429],"aquariumgenius.com":[429],"aquariumsource.com":[429],"areweranked.com":[429],"areyouscreening.com":[429],"aroundthenook.com":[429],"arrestyourdebt.com":[429],"artsandclassy.com":[429],"aseasyasapplepie.com":[429],"aspicyperspective.com":[429],"astrologyking.com":[429],"asvabpracticetests.com":[429],"attractiondiary.com":[429],"attractionsmagazine.com":[429],"aubreyskitchen.com":[429],"audiolgy.com":[429],"authority.pub":[429],"autismforums.com":[429],"averagesocialite.com":[429],"avforums.com":[429],"aviationa2z.com":[429],"awickedwhisk.com":[429],"awortheyread.com":[429],"azurelessons.com":[429],"b-inspiredmama.com":[429],"bakedambrosia.com":[429],"bakefromscratch.com":[429],"bakeorbreak.com":[429],"baketobefit.com":[429],"bakewithjamie.com":[429],"bakingbeauty.net":[429],"bakingforfriends.com":[429],"bakinghermann.com":[429],"bakingupmemories.com":[429],"balancingeverything.com":[429],"ball-pythons.net":[429],"barefeetinthekitchen.com":[429],"bargainbabe.com":[429],"baseballtrainingworld.com":[429],"basicswithbails.com":[429],"bassmagazine.com":[429],"beatofhawaii.com":[429],"beatthebudget.com":[429],"bevcooks.com":[429],"beyerbeware.net":[429],"beyondkimchee.com":[429],"bhookedcrochet.com":[429],"bikersrights.com":[429],"binkysculinarycarnival.com":[429],"biplaneforum.com":[429],"birdforum.net":[429],"birdnature.com":[429],"blendtw.com":[429],"blissfullylowcarb.com":[429],"blogofdoom.com":[429],"boatsafe.com":[429],"bostonterriersociety.com":[429],"brewerfanatic.com":[429],"brightgreendoor.com":[429],"bubbapie.com":[429],"budgetsavvydiva.com":[429],"build-basic.com":[429],"bunnymuffins.lol":[429],"busyfamilyrecipes.com":[429],"butternutbakeryblog.com":[429],"buythiscookthat.com":[429],"carlaaston.com":[429],"carrowaycrochet.com":[429],"caseihforum.com":[429],"castironketo.net":[429],"casualepicure.com":[429],"casualfoodist.com":[429],"casualgeographical.com":[429],"cathydiep.com":[429],"celebratednest.com":[429],"celebschitchat.com":[429],"centsationalstyle.com":[429],"cgdirector.com":[429],"chachingonashoestring.com":[429],"chachingqueen.com":[429],"chalkbucket.com":[429],"chascrazycreations.com":[429],"chefani.com":[429],"chemicalaid.com":[429],"chopstickchronicles.com":[429],"christinamariablog.com":[429],"christinascucina.com":[429],"ciaochowbambina.com":[429],"ciaoflorentina.com":[429],"cinenerdle2.app":[429],"circuitsforum.com":[429],"civicsquestions.com":[429],"classic-armory.org":[429],"cleverlysimple.com":[429],"closetfulofclothes.com":[429],"cocktailsandappetizers.com":[429],"codeshack.io":[429],"colorkit.co":[429],"comfyliving.net":[429],"comicyears.com":[429],"commonsensehome.com":[429],"competitionplus.com":[429],"constellation-guide.com":[429],"cookingwithayeh.com":[429],"copykat.com":[429],"cornercoffeestore.com":[429],"cottageonbunkerhill.com":[429],"countrydiaries.com":[429],"countryroadssourdough.com":[429],"courtneyssweets.com":[429],"cozinhalegal.com.br":[429],"cozydiyhome.com":[429],"craftberrybush.com":[429],"craftknights.com":[429],"cravethegood.com":[429],"creamofthecropcrochet.com":[429],"creepycatalog.com":[429],"crisslecrossle.com":[429],"crosswordanswers911.net":[429],"crunchtimekitchen.com":[429],"dadcooksdinner.com":[429],"dailysoapdish.com":[429],"dailywritingtips.com":[429],"danaberez.com":[429],"dancearoundthekitchen.com":[429],"dcurbanmom.com":[429],"deliacreates.com":[429],"delicioustable.com":[429],"delscookingtwist.com":[429],"desertblossomcrafts.com":[429],"designorate.com":[429],"destinationsanddesserts.com":[429],"destinyislands.com":[429],"dicecitysports.com":[429],"diffen.com":[429],"dimplesandtangles.com":[429],"dinneratthezoo.com":[429],"dinnerin321.com":[429],"dinnersdonequick.com":[429],"disabledveterans.org":[429],"dishingdelish.com":[429],"disneydreamer.com":[429],"displacedhousewife.com":[429],"diyswank.com":[429],"doesitreallywork.org":[429],"dogfoodsmart.com":[429],"dogsbestlife.com":[429],"dogsnet.com":[429],"dogster.com":[429],"dontwastethecrumbs.com":[429],"downhomeinspiration.com":[429],"downredbuddrive.com":[429],"dralpana.com":[429],"drinkswithdanica.com":[429],"driverbase.com":[429],"drkarenslee.com":[429],"droidviews.com":[429],"ducatiforum.com":[429],"fabeveryday.com":[429],"facilycasero.com":[429],"famivita.com.br":[429],"fantasydata.com":[429],"fantasyfootballranker.com":[429],"farmgirlgourmet.com":[429],"farmlifediy.com":[429],"fatherandus.com":[429],"feedingourflamingos.com":[429],"feelingfoodish.com":[429],"financestrategists.com":[429],"finearttutorials.com":[429],"fishforums.net":[429],"fivebarks.com":[429],"floorcritics.com":[429],"floridapanhandle.com":[429],"focusdailynews.com":[429],"fodmapeveryday.com":[429],"foodal.com":[429],"foodbymars.com":[429],"fooddoodles.com":[429],"foodiecrush.com":[429],"footprinthero.com":[429],"forgetsugarfriday.com":[429],"forkinthekitchen.com":[429],"forzafire.com":[429],"fouraroundtheworld.com":[429],"fpl.team":[429],"frameratetest.com":[429],"free-n8n-templates.com":[429],"freedomcardboard.com":[429],"freshaprilflours.com":[429],"freshoffthegrid.com":[429],"fridasofiaeats.com":[429],"fuelly.com":[429],"funattic.com":[429],"funhandprintartblog.com":[429],"funkyjunkinteriors.net":[429],"fynesdesigns.com":[429],"gameclubz.com":[429],"gamedayculture.com":[429],"gamezebo.com":[429],"gardenmyths.com":[429],"gardenzeus.com":[429],"gentlenursery.com":[429],"genxfinance.com":[429],"getmorevocab.com":[429],"getonmyplate.com":[429],"gigashock.com":[429],"gimmesomeoven.com":[429],"gingerdivine.com":[429],"gingersnapsbakingaffairs.com":[429],"gislounge.com":[429],"godairyfree.org":[429],"godandman.com":[429],"golfworkoutprogram.com":[429],"goodcarbadcar.net":[429],"goodhomeautomation.com":[429],"gopests.com":[429],"grantourismotravels.com":[429],"grassfedgirl.com":[429],"greatgrubdelicioustreats.com":[429],"grilledcheesesocial.com":[429],"grillinwithdad.com":[429],"gritsandgouda.com":[429],"gritsandpinecones.com":[429],"groovypost.com":[429],"growingajeweledrose.com":[429],"grownandflown.com":[429],"gsowners.com":[429],"gwens-nest.com":[429],"halicopteraway.com":[429],"happyhealthyeaters.com":[429],"happyhealthymama.com":[429],"happyheartyhome.com":[429],"hashtaginvesting.com":[429],"hawaii.com":[429],"hazyandhoppy.com":[429],"hdontap.com":[429],"hellohoneycomb.blog":[429],"herepup.com":[429],"hilltoprecipes.com":[429],"homeautomation.forum":[429],"homebrewtalk.com":[429],"homecookingadventure.com":[429],"homecookingmemories.com":[429],"homemadeandyummy.com":[429],"homemadebycarmona.com":[429],"homemadehooplah.com":[429],"homeoomph.com":[429],"homeschoolhappiness.com":[429],"honeywerehome.com":[429],"honkai.gg":[429],"hotelgyms.com":[429],"hotvehs.com":[429],"houseofdebt.org":[429],"howtomurderpests.com":[429],"hubbardbroadcasting.com":[429],"huddle.today":[429],"hugsandcookiesxoxo.com":[429],"humorliving.com":[429],"hundredpushups.com":[429],"hungryhealthyhappy.com":[429],"iankewks.com":[429],"ibreatheimhungry.com":[429],"idrlabs.com":[429],"igamemom.com":[429],"iloveclassicrock.com":[429],"indiepanda.net":[429],"indoorplaygroundforkids.com":[429],"inflatableblast.com":[429],"inflightfeed.com":[429],"inkatrinaskitchen.com":[429],"inkdecks.com":[429],"inkristaskitchen.com":[429],"insidetheupgrade.com":[429],"instafreshmeals.com":[429],"instantramen.com":[429],"internet-access-guide.com":[429],"intjsecrets.com":[429],"intmath.com":[429],"intoxicatedonlife.com":[429],"itrwrestling.com":[429],"itslivb.com":[429],"itsnotcomplicatedrecipes.com":[429],"mainelysubarus.com":[429],"maisondecinq.com":[429],"maisondepax.com":[429],"makefunprintables.com":[429],"makehealthyrecipes.com":[429],"makingsenseofcents.com":[429],"mallorynikolaus.com":[429],"mamacheaps.com":[429],"mamainstincts.com":[429],"manusmenu.com":[429],"mapofus.org":[429],"marcellinaincucina.com":[429],"marvelrivals.gg":[429],"masonjarcraftslove.com":[429],"mathmonks.com":[429],"maureenabood.com":[429],"mealplanpros.com":[429],"meatloafandmelodrama.com":[429],"meetways.com":[429],"meta-chart.com":[429],"mexicoinmykitchen.com":[429],"miketabor.com":[429],"milkglasshome.com":[429],"minecraftstation.com":[429],"mixop.net":[429],"mjsoffthehookdesigns.com":[429],"momdoesreviews.com":[429],"momlifemadeeasy.com":[429],"momlovesbaking.com":[429],"mommalew.com":[429],"mommylabornurse.com":[429],"mommymusings.com":[429],"mommyonpurpose.com":[429],"momooze.com":[429],"moneyzine.com":[429],"monkeyandmekitchenadventures.com":[429],"motherearthtravel.com":[429],"mountainmamacooks.com":[429],"mrishtanna.com":[429],"msshiandmrhe.com":[429],"munchygoddess.com":[429],"musclecarclub.com":[429],"musicpiechart.com":[429],"myadventuresacrosstheworld.com":[429],"mybakingaddiction.com":[429],"mychicobsession.com":[429],"myfrugalhome.com":[429],"myjoyfilledlife.com":[429],"mykitchenescapades.com":[429],"mylifeelsewhere.com":[429],"mysavings.com":[429],"myspicetrunk.com":[429],"mytrailco.com":[429],"mywinston-salem.com":[429],"paddlingmag.com":[429],"pagingsupermom.com":[429],"pancakerecipes.com":[429],"pantrymama.com":[429],"parapropracticetest.com":[429],"parkrangerjohn.com":[429],"pastatwins.com":[429],"pastrieslikeapro.com":[429],"pcosnutritionistalyssa.com":[429],"peaktoplate.com":[429],"peanutblossom.com":[429],"peasandcrayons.com":[429],"peelwithzeal.com":[429],"penaltyfile.com":[429],"penniesintopearls.com":[429],"pestleanalysis.com":[429,486],"petdogowner.com":[429],"pickerwheel.com":[429],"pickledbarrel.com":[429],"picksandparlays.net":[429,1028,1029,1030,1031,1032,1033],"pimylifeup.com":[429,505,967],"pinkpopdesign.com":[429],"pipeburn.com":[429],"pitcherlist.com":[429],"pivot-table.com":[429],"pkmncards.com":[429],"playtivities.com":[429],"playtolearnpreschool.us":[429],"plowingthroughlife.com":[429],"pocketchangegourmet.com":[429],"pokemap.net":[429],"prettymyparty.com":[429],"prettyprudent.com":[429],"pricematchguarantee.net":[429],"ptcbpracticetest.com":[429],"ptcgpocket.gg":[429],"pttrns.com":[429],"puppyweightcalculator.com":[429],"purelykaylie.com":[429],"purseblog.com":[429],"puttingmetogether.com":[429],"rainbowplantlife.com":[429],"raisinghealthyfamilies.com":[429],"randomgenerators.com":[429],"ratracerebellion.com":[429],"rctalk.com":[429],"readingmiddlegrade.com":[429],"recipesandplaces.com":[429],"recipesfromleftovers.com":[429],"recipeteacher.com":[429],"recipezazz.com":[429],"recteqforum.com":[429],"redandhoney.com":[429],"redbus2us.com":[429],"redcottagechronicles.com":[429],"redherringanswers.com":[429],"redtedart.com":[429],"reinventeddelaware.com":[429],"reneerenovates.com":[429],"reneeroaming.com":[429],"resin-expert.com":[429],"retrohousewifegoesgreen.com":[429],"returnpolicyguide.com":[429],"rhythmsofplay.com":[429],"ride.guru":[429],"rogerebert.com":[429],"rootsandradishes.com":[429],"rtwin30days.com":[429],"ruffledblog.com":[429],"runningonrealfood.com":[429],"runningtothekitchen.com":[429],"runtothefinish.com":[429],"salesforcefaqs.com":[429],"saltbuttersmoke.com":[429],"saltypearlcrochet.com":[429],"sasstrology.com":[429],"savorandsavvy.com":[429],"savoringitaly.com":[429],"savoryexperiments.com":[429],"sayyes.com":[429],"sciencefacts.net":[429],"scienceofpeople.com":[429],"scientificallysweet.com":[429],"scratchandstitch.com":[429],"screenidle.app":[429],"seasonalcravings.com":[429],"seededatthetable.com":[429],"seniortailwaggers.com":[429],"setup.gg":[429],"sheaffertoldmeto.com":[429],"sheetaki.com":[429],"shelikesmilk.com":[429],"shinesheets.com":[429],"shoutoutsouthcarolina.com":[429],"simplemadepretty.com":[429],"simplesimonandco.com":[429],"simplyhappenings.com":[429],"simplykinder.com":[429],"simplyquinoa.com":[429],"skilledgolf.com":[429],"skillscouter.com":[429],"skincarehero.com":[429],"smallfootprintfamily.com":[429],"smartdoglover.com":[429],"smartfundiy.com":[429],"smartringnews.com":[429],"smoking-meat.com":[429],"smoothdraw.com":[429],"snippetsofparis.com":[429],"snootysims.com":[429],"socialadventures.net":[429],"southerncastiron.com":[429],"southgeorgiastyle.com":[429],"spanishmama.com":[429],"spanishsabores.com":[429],"spguides.com":[429],"spiceography.com":[429],"spidersworlds.com":[429],"spiritanimaltest.org":[429],"spiritualmeanings.org":[429],"spoonfulofsi.com":[429],"sportsfoundation.org":[429],"sportstalkatl.com":[429],"spreadsheetpage.com":[429],"sprinkleofthis.com":[429],"statisticsglobe.com":[429],"statscrew.com":[429],"steamandbake.com":[429],"steerplanet.com":[429],"stephiecooks.com":[429],"stephreallife.com":[429],"stocktitan.net":[429],"streamscheme.com":[429],"stressfreemommies.com":[429],"studentdevos.com":[429],"stylebyemilyhenderson.com":[429],"succulentcity.com":[429],"sufficientself.com":[429],"sustainmycrafthabit.com":[429],"sweetlysplendid.com":[429],"sweetpealifestyle.com":[429],"sweetpeasandsaffron.com":[429],"sweetpeaskitchen.com":[429],"sweetsugarbelle.com":[429],"swoonhub.com":[429],"tampabaydatenightguide.com":[429],"tarantulaforum.com":[429],"tarathueson.com":[429],"tasteofreality.com":[429],"tasteslovely.com":[429],"tcdb.com":[429],"teaandinksociety.com":[429],"technologydots.com":[429],"techrt.com":[429],"techsiting.com":[429],"temeculablogs.com":[429],"thai-foodie.com":[429],"thatfoodiegirl.in":[429],"thatoregonlife.com":[429],"the5krunner.com":[429],"theadventuresatlas.com":[429],"thebeachhousekitchen.com":[429],"thebigmansworld.com":[429],"thecafesucrefarine.com":[429],"thecalculatorsite.com":[429],"thecambridgeconsultant.com":[429],"thecellguide.com":[429],"thecentsableshoppin.com":[429],"thechaosandtheclutter.com":[429],"thecheekychickpea.com":[429],"thecoconutmama.com":[429],"thecollector.com":[429],"thecottagejournal.com":[429],"thecountrycook.net":[429],"thecraftsmanblog.com":[429],"thecraftyblogstalker.com":[429],"thecreativefolk.com":[429],"theculinarycompass.com":[429],"thedeliciouscrescent.com":[429],"thedetroitbureau.com":[429],"theendlessappetite.com":[429],"thefriendlyredfox.com":[429],"thegamecrater.com":[429],"thegayglobetrotter.com":[429],"thegoldhive.com":[429],"thegraciouswife.com":[429],"thegradcafe.com":[429],"thehappypuppysite.com":[429],"theheirloompantry.co":[429],"thehiddenveggies.com":[429],"thehoneyhome.com":[429],"thehousethatlarsbuilt.com":[429],"theimpulsivebuy.com":[429],"theinspirationboard.com":[429],"thekindergartenconnection.com":[429],"theleftrough.com":[429],"themagicalslowcooker.com":[429],"themiracleofessentialoils.com":[429],"themomcreative.com":[429],"themorrismansionblog.com":[429],"themountainkitchen.com":[429],"thenicolechase.com":[429],"thenourishinggourmet.com":[429],"theottoolbox.com":[429],"thepastaqueen.cooking":[429],"thepeasantsdaughter.net":[429],"theperfectloaf.com":[429],"thephotoforum.com":[429],"thepointsinsider.com":[429],"thepopupprincess.com":[429],"theramblingredhead.com":[429],"thereviewgeek.com":[429],"thermo.kitchen":[429],"thesaltycooker.com":[429],"thesaltymarshmallow.com":[429],"thesaltysarge.com":[429],"theshabbycreekcottage.com":[429],"thesportsrush.com":[429],"thestitchinmommy.com":[429],"thestrive.co":[429],"thesugarhit.com":[429],"thethingswellmake.com":[429],"thethriftycouple.com":[429],"theunsealed.com":[429],"thevgnway.com":[429],"theviewfromgreatisland.com":[429],"thewave.ca":[429],"thewaystowealth.com":[429],"thezag.com":[429],"thisorganicgirl.com":[429],"tidbits-cami.com":[429],"tipsaholic.com":[429],"todaysdelight.com":[429],"topsecretrecipes.com":[429],"topshelfdiy.com":[429],"tortoiseknowledge.com":[429],"townandtourist.com":[429],"toyhabits.com":[429],"trailboss.org":[429],"treasuredtips.com":[429],"treasurenet.com":[429],"triedandtrueblog.com":[429],"true-north-kitchen.com":[429],"truemoneysaver.com":[429],"truity.com":[429],"trx-forum.com":[429],"turntablekitchen.com":[429],"twelveonmain.com":[429],"twistandtoast.com":[429],"twokooksinthekitchen.com":[429],"serial4.com":[431],"arena.gamesforthebrain.com":[432,433],"bestpuzzlesandgames.com":[432,433],"cointiply.arkadiumarena.com":[432,433],"games.amny.com":[432,433],"games.boston.com":[432,433],"games.centredaily.com":[432,433],"games.charlottegames.cnhinews.com":[432,433],"games.ledger-enquirer.com":[432,433],"games.macon.com":[432,433],"games.sanluisobispo.com":[432,433],"games.tri-cityherald.com":[432,433],"philly.arkadiumarena.com":[432,433],"puzzles.nola.com":[432,433],"xboxdynasty.de":[434],"fembedx.top":[438,439],"gogatv.net":[439],"temp-mail.africa":[449],"powerover.online":[450],"livesports4u.pw":[450],"webmaal.cfd":[450],"moviebaztv.com":[450],"filespace.com":[453,730],"trueachievements.com":[453],"truesteamachievements.com":[453],"myhentaicomics.com":[453,835],"moenime.com":[453],"tour-magazin.de":[453],"soft.cr3zyblog.com":[454,895,896,897],"p2pplay.pro":[455],"3minx.com":[457],"555fap.com":[457],"cnxx.me":[457],"kin8-av.com":[457],"erotic-beauties.com":[459],"minecraft.buzz":[460],"rarepike.com":[460],"zone.msn.com":[461],"online-smss.com":[462,814],"carryflix.com":[462],"scan-hentai.net":[463],"iplark.com":[464],"sbazar.cz":[465],"tvasports.ca":[466],"abezara.com":[467],"kuyhaa.me":[469,827],"mail.com":[470,580],"hormuz.data-tracking.net":[470],"bgmateriali.com":[471],"zerioncc.pl":[472],"atozmath.com":[473,496,497,498,499,500,501],"disneyembed.wtf":[475],"elamigosgamez.net":[476],"penterosa.lat":[477],"joymaxtr.net":[478],"dizipal1547.com":[479],"dizipal1559.com":[479],"dizipal1560.com":[479],"dizipal1572.com":[479],"dizipal1584.com":[479],"dizipal1587.com":[479],"dizipal1596.com":[479],"dizipal1599.com":[479],"trgoals1532.xyz":[480],"inattv1276.xyz":[480],"inattv1279.xyz":[480],"inattv1280.xyz":[480],"inattv1292.xyz":[480],"inattv1303.xyz":[480],"inattv1315.xyz":[480],"inattv1327.xyz":[480],"inattv1339.xyz":[480],"inattv1340.xyz":[480],"inattv1343.xyz":[480],"truyenqq.com.vn":[481],"pleated-jeans.com":[483],"gal-dem.com":[484,626],"uploadking.net":[485],"vulture.com":[487],"straatosphere.com":[488],"freepornsex.net":[488,552],"supermarches.ca":[489],"infocorp.io":[490],"arenascan.com":[492],"freelistenonline.com":[493],"quickporn.net":[494],"publicananker.com":[495],"restorbio.com":[495],"outerspace.com.br":[504],"hypebeast.com":[506],"studyinghuman6js.shop":[507],"siamblockchain.com":[511],"rule34video.co":[512],"ibeconomist.com":[513],"files.fm":[515],"fztvseries.live":[516],"tvseries.in":[516],"gamesrepacks.com":[518],"aegeanews.gr":[520],"thetoneking.com":[520],"play.discoveryplus.com":[522,1076,1077],"puzzleship.com":[523,866],"panel.skynode.pro":[525],"mysexgamer.com":[527],"sexgamescc.com":[527],"xnxx-sex-videos.com":[527],"xdld.pages.dev":[528],"radiocountrylive.com":[529],"rexxx.org":[530],"freepornxxxhd.com":[531],"shemalesin.com":[532],"insidertracking.com":[533],"baikin.net":[535],"tamilbrahmins.com":[538],"archpaper.com":[539,595],"rollstroll.com":[541],"justfamilyporn.com":[542],"indiansexstories2.net":[543],"kejoam.com":[544],"kelaam.com":[544],"krktcountry.com":[544],"kxbxfm.com":[544],"pornpapa.com":[548],"videojav.com":[548],"inhumanity.com":[549],"porngames.club":[553],"ytsubme.com":[554,555],"yt5s.com":[556],"mobile-tracker-free.com":[557],"wyze.com":[558],"joomlabeginner.com":[559],"ubuntudde.com":[560],"cempakajaya.com":[561,599,666,902],"cocomanga.com":[563],"lover937.net":[564,745,746],"desitelugusex.com":[565],"banned.video":[566],"madmaxworld.tv":[566],"dollarindex.org":[569],"stream.bunkr.ru":[570],"tv3play.skaties.lv":[571],"redirect.dafontvn.com":[572],"arldeemix.com":[573],"drawize.com":[575],"math.international":[581],"overeasy.club":[581],"urbanegger.com":[581],"animedb.in":[582],"romsgames.net":[583],"vrporn.com":[584],"odum.cl":[585],"lightsnovel.com":[586],"vebo1.com":[590],"theappstore.org":[591],"mboost.me":[592,593],"rlxtech24h.com":[596],"play.max.com":[597],"expresskaszubski.pl":[603],"shesfreaky.com":[604],"einrichtungsbeispiele.de":[605],"motorsport.uol.com.br":[609],"hotfm.audio":[613],"zeeplayer.pages.dev":[617],"super.cz":[620],"smartkhabrinews.com":[621,622],"diyphotography.net":[624],"sempreupdate.com.br":[625],"mixed.de":[626],"plaion.com":[627],"allcelebspics.com":[628],"hamzag.com":[628],"mirrorpoi.my.id":[628],"nekopoi.my.id":[628],"shmapp.ca":[628],"tv3monde.com":[628],"mephimtv.cc":[630],"fikper.com":[631,632],"abczdrowie.pl":[633],"kafeteria.pl":[633],"vpntester.org":[634],"photooxy.com":[636],"busuu.com":[637,638],"yunjiema.top":[647],"narviks.nl":[647],"cgaa.org":[648],"dvdrev.com":[649],"printablecreative.com":[650],"leak.sx":[651,652],"historyofroyalwomen.com":[654],"illustratemagazine.com":[655],"rgb.vn":[656],"jovemnerd.com.br":[657],"vod.pl":[658],"megadrive-emulator.com":[659,660],"yify-subtitles.org":[662],"tudongnghia.com":[663],"hentaibooty.com":[665],"tiktokrealtime.com":[666,899,900,901],"tvbanywherena.com":[671],"howdy.id":[672],"leechpremium.net":[676],"tourbobit.net":[677],"turbobif.com":[677],"turbobita.net":[677],"mjakmama24.pl":[680],"xhadult2.com":[681,682,683,684,685,686,687,688,689],"xhvictory.com":[681,682,683,684,685,686,687,688,689],"xhwide5.com":[681,682,683,684,685,686,687,688,689],"eodev.com":[690],"10gb.vn":[692],"pomofocus.io":[697],"restegourmet.de":[698],"fm-arena.com":[700],"bailiwickexpress.com":[701,1024],"drivemoe.com":[703],"dsharer.com":[703],"spontacts.com":[704],"deano.me":[705],"kickassanime.ch":[706],"treasl.com":[707],"fansubseries.com.br":[708],"video.pemersatu.org":[709],"ripleyfieldworktracker.com":[710],"cryptorank.io":[712,713],"indexsubtitle.cc":[715],"govexec.com":[716],"onlineweb.tools":[717],"porno-baguette.com":[718,719],"mais.sbt.com.br":[720,1051],"limiteddollqjc.shop":[721],"modrinth.com":[722],"phim1080.in":[723],"popcdn.day":[724],"vidhidepre.com":[725],"upscaler.stockphotos.com":[726],"daddylivestream.com":[727],"moneycontrol.com":[728,729],"player.vidplus.pro":[731],"vidplus.pro":[732],"roblox.com":[733,1070],"datavaults.co":[738,839,842,923,924,937,938,939,940,941,942,943,944,945,946,947],"file-upload.org":[738,927,937,938,939,940,941,942,943,944,945,946,947],"en-thunderscans.com":[739],"onlinesoccermanager.com":[740],"realmoasis.com":[741,742],"111movies.com":[743],"mconverter.eu":[744],"zalukaj.io":[747],"regenzi.site":[748],"reliabletv.me":[756],"boobsradar.com":[757,788,789],"fileplanet.com":[758],"handirect.fr":[759],"coempregos.com.br":[765],"foodiesgallery.com":[765],"gputrends.net":[767],"filmizleplus.cc":[768],"www.msn.com":[770,771,772,796],"camhub.world":[773],"clevelandbrowns.com":[776],"raiders.com":[776],"titansonline.com":[776],"op.gg":[777,778],"embed.wcostream.com":[779,1011],"sumax43.autos":[782],"moviediskhd.cloud":[783],"ghbrisk.com":[785],"reporterpb.com.br":[786],"bacasitus.com":[787],"katoikos.world":[787],"onlyssh.my.id":[790],"whyvpn.my.id":[790],"transfaze.com":[792],"jav.sb":[793],"vidnest.fun":[798,799],"goplay.ml":[798],"letemsvetemapplem.eu":[800,801],"1337x.fyi":[803],"download.yasir252.com":[804,805],"goodstream.one":[806],"2glho.org":[807,1009],"hmt6u.com":[807,1009],"l455o.com":[807,1009],"xcoic.com":[807,1009],"friv.com":[810,811],"bmamag.com":[812],"gradehgplus.com":[813],"kamehaus.net":[813],"crimsonscrolls.net":[820],"freegames.com":[821],"lacronicabadajoz.com":[822],"mahfda.com":[828],"dameungrrr.videoid.baby":[829],"talksport.com":[830,831,856,857],"xmorex.com":[832],"pics-view.com":[833],"atalantini.online":[834],"doubtnut.com":[836],"streamed.pk":[837],"youboxtv.com":[840],"softdevelopp.com":[844],"beta.plus.rtl.de":[845],"football365.com":[848],"javsub.my":[850],"9mod.com":[851],"play.1188.lv":[852],"jlaforums.com":[853,854],"maps.blitzortung.org":[855],"greeksubsmovies.me":[858],"ilforumdeibrutti.is":[859],"phototrans.net":[860],"uploadvr.com":[861],"jeechallenger.com":[862],"xprivo.com":[863],"anihq.cc":[864,865],"play.mercadolivre.com.br":[868,869],"playmate.to":[870],"tnlive.sk":[872],"kinob.net":[873,874],"kickasssubtitles.com":[875],"magazinelib.com":[876],"erogames.to":[877],"comix.ws":[878],"vidhigh-player.com":[880,881,882,883],"drop.carbikenation.com":[885,886,887],"tech5s.co":[885,886,887],"xtglinks.com":[888,929,930],"freethemesy.com":[889],"mtc4.igimsopd.com":[898],"gamezizo.com":[910],"lootdest.com":[912],"share.hntv.tv":[919,988,989,990],"xdl.my.id":[920],"tickhosting.com":[921],"3dsfree.org":[925,926],"bgmiconfig.ink":[933],"qr1.me-qr.com":[935],"coinclix.co":[936],"pythonjobshq.com":[962],"indeed.com":[964],"zillow.com":[964,987],"bbc.com":[965],"gizmodo.com":[966,1018,1019],"arsiv.mackolik.com":[968],"wnynewsnow.com":[969],"thaiairways.com":[970,971],"hikvision.com":[972,1001,1006],"securegames.iwin.com":[973],"uol.com.br":[974,975,976,977,978],"neurotray.com":[979],"purepeople.com":[980],"vidaextra.com":[981],"prod.hydra.sophos.com":[982,1004],"ioe.vn":[983,984],"reclameaqui.com.br":[985],"clickjogos.com.br":[986],"hdfcfund.com":[991],"user.guancha.cn":[992,993],"tatacommunications.com":[994],"suamusica.com.br":[995,996,997],"pruefernavi.de":[998,999],"iogames.space":[1002],"dukeofed.org":[1003],"ebc.com.br":[1005],"ridge.com":[1007],"firstinspires.org":[1008],"fo76db.com":[1012],"z13.web.core.windows.net":[1013],"web.core.windows.net":[1014],"casteloforte.com.br":[1016],"centerfabril.com.br":[1016],"forqueen.cz":[1016],"jollibee.com.vn":[1016],"up-shop.org":[1016],"yairalon.com.br":[1016],"msm-wroclaw.pl":[1017],"aiskillsnavigator.microsoft.com":[1018,1019],"boston.com":[1018,1019],"dollargeneral.com":[1018,1019],"soundcloud.com":[1018,1019,1042,1062,1063],"usaa.com":[1018,1019,1020],"gamerjournalist.com":[1023],"gameskinny.com":[1023],"commercialobserver.com":[1024],"competentedigitale.ro":[1024],"muddybootsanddiamonds.com":[1024],"oakvillenews.org":[1024],"fisglobal.com":[1025],"ingbank.pl":[1025],"life360.com":[1025],"optumbank.com":[1025],"paddypower.com":[1025],"tescobank.com":[1025],"tiaa.org":[1025],"nookgaming.com":[1026],"intercity.technology":[1027],"adria.gg":[1027],"badmouth1.com":[1028,1029,1030,1031,1032,1033],"jamaicaobserver.com":[1028,1029,1030,1031,1032,1033],"thatgossip.com":[1028,1029,1030,1031,1032,1033],"endbasic.dev":[1034],"fingerprint.com":[1034],"gofucker.com":[1036],"beeg.porn":[1036],"mangoparody.com":[1037],"pandamovie.in":[1037],"notebookcheck.net":[1038],"otherweb.com":[1039],"slant.co":[1043],"middletownpress.com":[1044],"nhregister.com":[1044],"columbian.com":[1045],"microsoft.com":[1046,1047],"msn.com":[1046],"redis.io":[1052],"galaxus.de":[1053],"terra.com.br":[1054],"trendyol.com":[1056,1057],"trendyol-milla.com":[1056,1057],"4game.com":[1058,1059],"shutterstock.com":[1060,1061],"natgeotv.com":[1064,1065],"preisjaeger.at":[1066],"pelando.com.br":[1067],"broomfieldenterprise.com":[1068],"coloradodaily.com":[1068],"excelsiorcalifornia.com":[1068],"journal-advocate.com":[1068],"marinij.com":[1068],"mcall.com":[1068],"mendocinobeacon.com":[1068],"discord.com":[1069],"deviantart.com":[1072],"archive.fo":[1073],"climaaovivo.com.br":[1074],"igniteseurope.com":[1075]},"not":{"dev.fingerprint.com":[1034],"docs.fingerprint.com":[1034]}});
