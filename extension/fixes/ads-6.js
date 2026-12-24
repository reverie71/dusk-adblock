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
})({"fixes":[["stopInterval","fireEvent","500"],["answerFetch","adsbygoogle"],["stopEval"],["set","nsShowMaxCount","0"],["answerFetch","toiads"],["set","objVc.interstitial_web",""],["stopInterval","adb"],["stopOnRead","__eiPb"],["stopListener","","adb"],["stopTimeout","adb"],["stopTimeout","show"],["stopOnRead","SmartAdServerASMI"],["replaceText","script","\"adBlockWallEnabled\":true","\"adBlockWallEnabled\":false"],["removeJson","CLIENT_STORE_INITIAL_STATE.pageAggregation.advertisement.adBlockWallEnabled"],["removeJson","CLIENT_STORE_INITIAL_STATE.pageAggregation.advertisement.adsOn"],["fastTimeout","","10000"],["stopOnRead","_sp_._networkListenerData"],["stopWebRtc"],["removeText","script","adserverDomain"],["stopOnWrite","_sp_"],["stopOnRead","_sp_.mms.startMsg"],["stopOnRead","LieDetector"],["stopOnRead","ExoLoader.serve"],["stopOnWrite","Fingerprint2"],["answerXhr","doubleclick"],["stopOnRead","open"],["stopListener","load","onload"],["stopScript","setTimeout","admc"],["stopOnRead","exoNoExternalUI38djdkjDDJsio96"],["stopWindows"],["stopOnStack","String.prototype.charCodeAt","ai_"],["noBlockerFound"],["stopScript","$","window.open"],["answerXhr","googlesyndication"],["set","Object.prototype._getSalesHouseConfigurations","noopFunc"],["answerFetch","player-feedback"],["stopScript","decodeURI","decodeURIComponent"],["stopOnRead","Date.prototype.toUTCString"],["stopOnRead","Adcash"],["removeText","script","/adbl/i"],["stopScript","String.fromCharCode","shift"],["stopScript","addEventListener","displayMessage"],["stopOnRead","showAds"],["stopOnRead","ExoLoader"],["stopOnRead","loadTool"],["removeAttribute","onclick"],["fastInterval"],["set","blurred","false"],["stopOnRead","decodeURI"],["set","adsEnabled","true"],["stopOnRead","document.dispatchEvent"],["stopScript","$","Adblock"],["stopOnRead","adBlockDetected"],["noPopAds"],["fastTimeout"],["stopOnRead","AaDetector"],["stopScript","puShown","/doOpen|popundr/"],["stopOnWrite","pURL"],["removeText","script","window.open"],["stopOnRead","btoa"],["stopOnWrite","AdBlockDetectorWorkaround"],["stopTimeout","/Adb|moneyDetect/"],["stopOnWrite","__htapop"],["stopListener","click","exopop"],["stopListener","/^(?:load|click)$/","popMagic"],["stopScript","document.createElement","script"],["stopOnWrite","atOptions"],["set","flashvars.adv_pre_vast",""],["stopListener","getexoloader"],["stopListener","","pop"],["stopOnRead","popns"],["set","Object.prototype.AdOverlay","noopFunc"],["set","tkn_popunder","null"],["stopOnStack","document.querySelector","detect"],["set","globalThis","null"],["stopOnRead","NREUM"],["set","adblock","false"],["stopOnWrite","popzone"],["set","FlixPop.isPopGloballyEnabled","falseFunc"],["stopListener","","/exo"],["stopTimeout","checkPub","6000"],["set","console.clear","undefined"],["stopScript","document.createElement","l.parentNode.insertBefore(s"],["stopListener","","_blank"],["stopOnRead","ExoLoader.addZone"],["stopOnWrite","encodeURIComponent"],["stopOnRead","popTimes"],["stopOnRead","phantomPopunders"],["stopScript","document.getElementById","undefined"],["set","adsenseadBlock","noopFunc"],["stopOnRead","exoJsPop101"],["stopOnWrite","tiPopAction"],["stopListener","click","preventDefault"],["stopScript","document.querySelectorAll","popMagic"],["stopOnRead","__Y"],["stopScript","btoa","BOOTLOADER_LOADED"],["stopTimeout","nextFunction","2000"],["stopWindows","_blank"],["stopOnRead","adblock"],["stopScript","getCookie"],["stopListener","","history.go"],["answerFetch","googlesyndication"],["stopOnWrite","adBlockDetected"],["stopTimeout","CANG","3000"],["stopListener","DOMContentLoaded","adlinkfly"],["stopScript","document.getElementById","adblock"],["fastInterval","counter","2000"],["stopTimeout","css_class"],["stopWindows","","10"],["stopScript","JSON.parse","atob"],["stopOnRead","mm"],["stopOnRead","_sp_"],["answerFetch","method:HEAD"],["stopOnRead","popAdsClickCount"],["fastInterval","","","0"],["stopTimeout","redirectPage"],["answerXhr","ad_"],["stopListener","/^(?:click|mousedown)$/","popunder"],["stopScript","Math.floor","hilltop"],["stopOnRead","Aloader.serve"],["stopOnRead","app_vars.force_disable_adblock"],["set","adsBlocked","false"],["set","CaptchmeState.adb","undefined"],["stopScript","$","open"],["stopListener","load","adverts-top-container"],["stopTimeout","CekAab","0"],["stopScript","document.addEventListener","google_ad_client"],["stopOnRead","googletag"],["set","CnnXt.Event.fire","noopFunc"],["answerXhr","method:HEAD"],["stopOnRead","BetterJsPop"],["stopTimeout","adblock"],["set","ads","true"],["stopScript","eval","replace"],["removeText","script","adsbygoogle"],["stopScript","jQuery","AdBlock"],["stopScript","document.createElement","onerror"],["stopTimeout","adsbygoogle"],["stopListener","click","_0x"],["stopTimeout","adblock_popup","500"],["stopOnRead","_0x311a"],["stopScript","crakPopInParams"],["stopScript","onload","onclick"],["set","flashvars.protect_block",""],["set","jQuery.adblock","false"],["stopTimeout","#rbm_block_active","1000"],["stopScript","$","#pageWrapper"],["stopScript","$","banner"],["stopTimeout","google_jobrunner"],["stopOnWrite","check"],["answerFetch","ads"],["answerFetch","doubleclick","length:10","{\"type\":\"cors\"}"],["stopScript","addEventListener","nextFunction"],["stopListener","click","trigger"],["removeText","script","FingerprintJS"],["stopScript","$","adblock"],["stopListener","mouseout","clientWidth"],["stopTimeout","adrecover"],["set","cmnnrunads","true"],["stopOnWrite","phtData"],["stopTimeout","window.open"],["stopTimeout","innerHTML"],["stopListener","load","autoRecov"],["stopOnRead","popit"],["stopListener","popstate","noPop"],["set","flashvars.popunder_url",""],["stopOnRead","decodeURIComponent"],["set","check","true"],["answerXhr","ads"],["fastInterval","clearInterval","*"],["set","adblockEnabled","false"],["fastTimeout","","","0.02"],["stopOnRead","XMLHttpRequest"],["set","pogo.intermission.staticAdIntermissionPeriod","0"],["stopOnRead","localStorage"],["fastInterval","seconds"],["fastInterval","","","0.02"],["set","t","0"],["stopListener","click","_blank"],["stopOnRead","nombre_dominio"],["stopScript","document.documentElement","break;case $."],["removeText","script","/adblock.php"],["stopTimeout","ai_adb"],["removeText","script","/adb/i"],["stopOnStack","Math","inlineScript"],["set","count","0"],["set","showPremLite","true"],["stopTimeout","adblock","5"],["noBlockAdBlock"],["answerFetch","googlesyndication.com/pagead/js/adsbygoogle.js","length:20000","{\"headers\":{\"content-type\":\"text/javascript; charset=UTF-8\"}}"],["stopScript","document.getElementById","block"],["stopScript","document.addEventListener","nextFunction"],["stopWindows","/^/","1"],["stopInterval","visibility","1000"],["stopOnRead","aclib"],["stopListener","scroll","_0x"],["set","doads","true"],["stopScript","document.write","iframe"],["set","jsUnda","noopFunc"],["stopOnRead","advads_passive_ads"],["stopOnWrite","showMsgAb"],["stopScript","Date","='\\x"],["stopScript","document.head.appendChild","='\\x"],["removeCookies","ref_cookie"],["stopOnRead","$REACTBASE_STATE.serverModules.push"],["stopTimeout","ipod"],["set","pr_okvalida","true"],["stopScript","btoa","href"],["stopOnWrite","adblockCheck"],["stopOnWrite","ExoSupport"],["stopScript","document.createElement","pop"],["stopTimeout","AdBlock"],["stopOnRead","detectAdBlock"],["stopOnRead","adsBlocked"],["removeAttribute","oncontextmenu"],["stopScript","encodeURIComponent","XMLHttpRequest"],["stopScript","disableItToContinue"],["stopListener","popstate"],["set","adv","true"],["stopListener","/^(click|mousedown|mousemove|touchstart|touchend|touchmove)/","system.popunder"],["stopScript","loadTool","popping"],["stopTimeout","undefined"],["stopScript","$","modal"],["stopTimeout","adsBlocked"],["removeText","script","ExoLoader"],["set","dclm_ajax_var.disclaimer_redirect_url",""],["stopTimeout","nextFunction"],["stopListener","","checkTarget"],["answerXhr","doubleclick","length:10"],["stopOnRead","b2a"],["set","blockAdBlock","trueFunc"],["stopTimeout","bait"],["removeText","script","adblock"],["set","foundation.adPlayer.bitmovin","{}"],["answerXhr","homad-global-configs"],["replaceInXhr","/\"enabled\":\\s*true/","\"enabled\":false","svonm.com"],["set","window.__gv_org_tfa","undefined"],["stopOnRead","angular"],["stopListener","load","undefined"],["set","go_popup","{}"],["stopScript","$","offsetHeight"],["stopScript","globalThis","break;case"],["stopTimeout","purple_box"],["answerXhr","adsbygoogle"],["set","detectAdblock","noopFunc"],["stopOnRead","adblockDetect"],["stopListener","","show"],["stopScript","addEventListener","google_ad_client"],["stopTimeout","Detected","500"],["set","letShowAds","true"],["stopOnRead","adblockDetector"],["set","ulp_noadb","true"],["set","adsbygoogle.loaded","true"],["set","xxSetting.adBlockerDetection","false"],["set","Drupal.behaviors.adBlockerPopup","null"],["stopTimeout","bADBlock"],["stopListener","DOMContentLoaded","AdBlock"],["removeText","script","window[_0x"],["stopTimeout","alert"],["stopOnRead","ea.add"],["stopListener","mouseleave","NativeDisplayAdID"],["stopTimeout","ads"],["stopListener","DOMContentLoaded","adsBlocked"],["stopOnStack","encodeURIComponent","inlineScript"],["stopOnRead","_cpp"],["set","sgpbCanRunAds","true"],["stopScript","addEventListener","AdBlocker"],["stopScript","document.addEventListener","adsBlocked"],["stopListener","DOMContentLoaded","script[data-domain="],["stopTimeout",".call(null)","10"],["removeText","script","DisplayAcceptableAdIfAdblocked"],["removeText","script","adslotFilledByCriteo"],["stopOnStack","Math.random","/injectedScript.*inlineScript/"],["removeText","script","/==undefined.*body/"],["removeText","script","/h=decodeURIComponent|popundersPerIP/"],["stopListener","click","popMagic"],["stopListener","","popMagic"],["stopScript","WebAssembly","Promise"],["stopScript","setTimeout","l.parentNode.insertBefore(s"],["stopScript","document.createElement","target.appendChild(s"],["stopScript","document.dispatchEvent","myEl"],["stopOnRead","adver.abFucker.serve"],["stopTimeout","appendChild"],["replaceText","script","a.onerror","xxx"],["stopTimeout","offsetWidth","2000"],["replaceText","script","adv_","no_adv_","condition","kt_player.swf","sedCount","10"],["removeText","script",";}}};break;case $."],["stopScript","JSON.parse","break;case $."],["stopScript","parseInt","break;case $."],["stopListener","","break;case $."],["stopScript","Math","break;case $."],["stopScript","String.fromCharCode","/btoa|break/"],["stopScript","navigator","break;case $."],["stopScript","EventTarget.prototype.addEventListener","delete window"],["removeText","script","{delete window["],["stopScript","JSON","break;case"],["stopOnStack","Math.random","/\\st\\.[a-zA-Z]*\\sinlineScript/"],["answerXhr","outbrain"],["stopScript","WebAssembly","atob"],["stopListener","DOMContentLoaded","window.open"],["removeText","script","wpadmngr.com"],["stopScript","Date.prototype.toISOString","wpadmngr.com"],["stopScript","navigator","FingerprintJS"],["stopScript","addEventListener","HTMLAllCollection"],["set","univresalP","noopFunc"],["stopListener","DOMContentLoaded","history.go"],["stopListener","click","puTSstrpcht"],["stopTimeout","getComputedStyle"],["stopTimeout","displayMessage","2000"],["stopEvalIf","/chp_?ad/"],["stopEvalIf","js_func_decode_base_64"],["stopEvalIf","adsbygoogle"],["stopOnStack","document.querySelectorAll","/(?=^(?!.*(https|injectedScript)))/"],["removeText","script","/decodeURIComponent\\(escape|fairAdblock/"],["stopOnStack","document.getElementById","fairAdblock"],["stopCall","eval","\"/chp_?ad/\"","prevent"],["removeText","script","onerror"],["removeText","script","adsBlocked"],["stopListener","load","abDetectorPro"],["stopTimeout","ai_"],["stopTimeout","mdp"],["answerFetch","/googlesyndication|doubleclick/","length:10","{\"type\": \"cors\"}"],["answerXhr","/googlesyndication|doubleclick/","length:10"],["removeText","script","deblocker"],["set","tie.ad_blocker_detector","false"],["stopScript","document.createElement","admiral"],["set","admiral","noopFunc"],["removeText","script","/\"v4ac1eiZr0\"|\"\"\\)\\.split\\(\",\"\\)\\[4\\]|(\\.localStorage\\)|JSON\\.parse\\(\\w)\\.getItem\\(\"|[\"']_aQS0\\w+[\"']|decodeURI\\(decodeURI\\(\"|<a href=\"https:\\/\\/getad%|\"cmp\\.updated\"/"],["removeText","script","admiral","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","adblockerDisabled","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","[]).push(arguments)","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","/typeof [a-z]\\.unshift/","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","__apNoHold"],["removeText","script","adblockerDisabled","excludes",",\\\""],["removeText","script","/admiral|adblockerDisabled/i","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","/admiral|\\[\\]\\)\\.push\\(arguments\\)|adblockerDisabled/","excludes","/,\\\\\"|self\\.__next|pageProps/"],["removeText","script","window.admiral","excludes",",\\\""],["removeText","script","[]).push(arguments)","excludes",",\\\""],["removeText","script","admiral","excludes",",\\\""],["removeText","script",".cmd.unshift","excludes",",\\\""],["removeText","script","/adblockerDisabled|\\.cmd\\.unshift|admiral/","excludes",",\\\""],["set","gnt.x.uam","undefined","runAt","interactive"],["stopListener","error","blocker"],["stopScript","admiral"],["removeJsonInFetch","ads","","propsToMatch","/runtime-config"],["replaceText","script","/admiral-initializer\\\\\",\\\\\"children\\\\\":\\\\\"[^\"]+\\\\\"/","admiral-initializer\\\",\\\"children\\\":\\\"\\\""],["removeText","script","document.referrer.indexOf"],["stopTimeout","error-report.com"],["replaceArgument","Element.prototype.setAttribute","1","","condition","/error-report|new Promise|;await new|:\\[?window|&&window,|void 0\\]|location\\.href|void 0\\|\\|window|,window,|void 0,window|,window\\]|\\)\\.join\\(String\\.fromCharCode|adShieldError/"],["removeAttribute","onerror","script[id][onerror]","asap","quitAfter","10"],["removeText","script","/HTMLIFrameElement|JSON\\[|_contentWindow/","excludes","self.__next"],["set","loadShield","noopFunc"],["set","adLight","true"],["removeText","script","nowprocket","excludes","self.__next"],["removeText","script","adshield"],["set","objAd.loadAdShield","noopFunc"],["removeJson","RT-1562-AdShield-script-on-Huffpost"],["removeText","script","error-report.com"],["removeText","script","html-load.com"],["stopInnerHtml","script","html-load.com"],["set","disableAdShield","true"],["stopTimeout","[native code]","500"],["replaceArgument","document.getElementById","0","json:\"freestar-bootstrap\"","condition","/^[A-Z][a-z]+_$/"],["removeText","script","adrecover.com"],["stopListener","load","error-report.com"],["removeText","script","head.appendChild.bind"],["removeText","script","/^\\(async\\(\\)=>\\{function.{1,200}head.{1,100}\\.bind.{1,900}location\\.href.{1,100}\\}\\)\\(\\);$/"],["removeText","script","/\\(async\\s*\\(\\)\\s*=>\\s*\\{\\s*try\\s*\\{\\s*(const|var)/"],["removeText","script","await eval"],["removeText","script","()=>eval"],["removeText","script","/:\\[?window,/"],["removeText","script","&&window,"],["removeText","script","void 0||window,"],["removeText","script","void 0 || window,"],["removeText","script",").join(String.fromCharCode"],["removeText","script","\"data-sdk\""],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:\\[?window,/"],["removeText","script","/\\(\\)=>eval|html-load\\.com|await eval|:window/"],["removeText","script","/\\(\\)=>eval|&&window\\}/"],["removeText","script","/:window,|\\)\\.join\\(String\\.fromCharCode/"],["removeText","script","/html-load\\.com|:\\[?window,/"],["removeText","script","/\\)\\.join\\(String\\.fromCharCode|html-load\\.com/"],["removeText","script","__adblocker","excludes","self.__next"],["stopScript","document.createElement","abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="],["set","detectAdBlock","noopFunc"],["removeText","script","/admiral|adshield/"],["editJsonInFetch",".featureFlags.*[?.featureName==\"AdShield\"]","propsToMatch","/configs"],["removeText","script","/__adblocker|html-load/"],["removeText","script","/__adblocker|html-load/","excludes","self.__next"],["stopScript","String.prototype.match","__adblocker","/^data:/"],["set","__INITIAL_STATE__.config.theme.ads.isAdBlockerEnabled","false"],["fastInterval","generalTimeLeft","*","0.001"],["removeText","script","/adblock/i"],["removeText","script","/adblock|popunder|openedPop|WebAssembly|wpadmngr/"],["stopOnRead","__aaZoneid"],["stopOnWrite","DoodPop"],["removeAttribute","style","#over"],["set","document.ontouchend","null"],["set","document.onclick","null"],["replaceResult","Array.prototype.shift","/^.+$/s","","condition","https"],["stopOnStack","HTMLElement.prototype.click","_0x"],["replaceText","script","(isNoAds)","(true)"],["set","premium","'1'"],["replaceText","script","/openNewTab\\(\".*?\"\\)/g","null"],["stopEvalIf","setInterval"],["removeText","script","/WebAssembly|forceunder/"],["stopInterval","adblock"],["fastTimeout","counter"],["removeText","script","/HTMLAllCollection|popundersPerIP|referrerPolicy|WebAssembly/"],["stopScript","document.write","unescape"],["removeText","script","/detect/i"],["removeText","script","popundersPerIP"],["set","HTMLScriptElement.prototype.onerror","undefined"],["removeText","script","/h=decodeURIComponent|popundersPerIP|popup|\\.onerror|WebAssembly/i"],["removeText","script","popup"],["removeJson","ads playerAds"],["removeText","script","/detectAdblock|WebAssembly|pop1stp|popMagic/i"],["removeText","script","/popMagic|pop1stp/"],["stopScript","pop_init"],["answerFetch","mode:no-cors"],["set","NMAFMediaPlayerController.vastManager.vastShown","true"],["stopScript","document.addEventListener","fakeAd"],["answerFetch","/doubleclick|ad-delivery|googlesyndication/"],["removeText","script","dataLayer"],["stopScript","document.addEventListener","window.open"],["stopTimeout","offsetHeight"],["answerFetch","doubleclick"],["set","googletag._loaded_","true"],["stopListener","DOMContentLoaded","bait"],["removeText","script","offsetHeight"],["stopTimeout","backRedirect"],["stopOnWrite","adv_pre_duration"],["stopOnWrite","adv_post_duration"],["stopListener","click","pop_"],["replaceText","script","/manageAds\\(video_urls\\[activeItem\\], video_seconds\\[activeItem\\], ad_urls\\[activeItem],true\\);/","playVideo();","condition","playAdd"],["replaceText","script","prerollEnabled:true","prerollEnabled:false"],["replaceText","script","shouldShowAds() ?","false ?"],["stopListener","click","document.createElement"],["stopTimeout","height"],["stopListener","load","/AdBlock/i"],["stopTimeout","showModal"],["stopListener","DOMContentLoaded",".ready"],["replaceText","script","vastTag","v"],["set","WebSite.plsDisableAdBlock","null"],["stopOnRead","NoAdBlock"],["stopScript","url","Math.random"],["stopTimeout","eabdModal"],["stopScript","$",".show"],["stopOnStack","$","/(?=^(?!.*(https)))/"],["stopScript","$","samAdBlockAction"],["stopScript","RegExp","googlebot"],["stopTimeout","/blocker|\"!=I&&/"],["set","isContentBlocked","falseFunc"],["stopOnRead","GetWindowHeight"],["stopListener","","/pop|wm|forceClick/"],["fastInterval","counter","*"],["stopListener","load","block"],["stopListener","DOMContentLoaded","adblock"],["local","lastRedirect","true"],["removeText","script","contextmenu"],["stopOnWrite","HTMLElement.prototype.insertAdjacentHTML"],["stopTimeout","googletag"],["stopOnRead","canRunAds"],["stopTimeout",".offsetHeight"],["stopListener","error"],["set","openWindow","noopFunc"],["stopTimeout","Check"],["stopEvalIf","show"],["stopOnRead","checkCookieClick"],["stopWindows","!vidmoly"],["removeJson","data.attributes.ssaiInfo.forecastTimeline data.attributes.ssaiInfo.vendorAttributes.nonLinearAds data.attributes.ssaiInfo.vendorAttributes.videoView data.attributes.ssaiInfo.vendorAttributes.breaks.[].ads.[].adMetadata data.attributes.ssaiInfo.vendorAttributes.breaks.[].ads.[].adParameters data.attributes.ssaiInfo.vendorAttributes.breaks.[].timeOffset"],["removeXml","xpath(//*[name()=\"MPD\"][.//*[name()=\"BaseURL\" and contains(text(),'dash_clear_fmp4') and contains(text(),'/a/')]]/@mediaPresentationDuration | //*[name()=\"Period\"][./*[name()=\"BaseURL\" and contains(text(),'dash_clear_fmp4') and contains(text(),'/a/')]])","",".mpd"],["stopInterval",".offsetHeight"],["stopListener","DOMContentLoaded","offsetHeight"],["set","HTMLScriptElement.prototype.onload","noopFunc"],["removeText","script",".offsetParent"],["stopScript","document.getElementById","body"],["answerFetch","adsbygoogle.js"],["removeAttribute","onclick","a[href][onclick^=\"getFullStory\"]"],["removeText","script","/parentNode\\.removeChild|textContent=atob/"],["stopScript","atob","/parentNode\\.removeChild|textContent=atob/"],["removeText","script","__unfair"],["set","DHAntiAdBlocker","true"],["stopScript","ishop_codes"],["stopOnWrite","__aaZoneid"],["stopOnWrite","app_advert"],["stopScript","__tnt","compatibility"],["stopOnRead","history.replaceState"],["stopOnStack","setTimeout","adsBlocked"],["stopOnRead","ai_run_scripts"],["replaceText","script","document.head.appendChild","xxx"],["stopScript","jQuery","ads"],["fastTimeout","download","1100"],["stopOnWrite","__spotSettings"],["stopScript","onload","fetch"],["stopOnStack","Math.floor",""],["stopTimeout","Adb"],["answerXhr","googlesyndication","length:10"],["straightenLinks","a[href^=\"https://link.asiaon.top/full?api=\"][href*=\"&url=aHR0c\"]","?url -base64"],["editJsonInFetch",".pageProps.__APOLLO_STATE__.*[?.__typename==\"AotSidebar\"]","propsToMatch","/_next/data"],["removeJsonInFetch","pageProps.__TEMPLATE_QUERY_DATA__.aotFooterWidgets","","propsToMatch","/_next/data"],["removeJson","props.pageProps.data.aotHomepageTopBar props.pageProps.data.aotHomepageTopBar props.pageProps.data.aotHeaderAdScripts props.pageProps.data.aotFooterWidgets"],["fastInterval","counter--"],["stopScript","document.createElement","_htas"],["set","google_unique_id","6"],["stopOnStack","document.createElement","make_rand_div"],["cookie","downloadbypass","1","",""],["stopOnStack","_pop"],["stopListener","load","checkAdblock"],["stopScript","$","adsbygoogle"],["stopWindows","!bowfile.com"],["answerFetch","cloudfront.net/?"],["removeAttribute","href|target|data-onclick","a[id=\"dl\"][data-onclick^=\"window.open\"]","stay"],["answerXhr","googlesyndication","a.getAttribute(\"data-ad-client\")||\"\""],["stopOnStack","setTimeout","ads"],["stopOnStack","HTMLSelectElement","Object"],["stopOnStack","String.prototype.charCodeAt","https"],["answerXhr","/^/"],["stopScript","b2a"],["answerXhr","/analytics|livestats/"],["stopScript","onload","iframe"],["fastTimeout","() => n(t)","*"],["fastTimeout","() => t()","*"],["stopScript","document.getElementById","AdBlock"],["set","Object.prototype.ads.nopreroll_","true"],["removeText","script","popunder"],["stopScript","jQuery","No"],["set","HP_Scout.adBlocked","false"],["stopEvalIf","adblock"],["stopScript","Math","String.fromCharCode"],["removeJson","ads"],["removeFromPlaylist","/,ad\\n.+?(?=#UPLYNK-SEGMENT)/gm","/uplynk\\.com\\/.*?\\.m3u8/"],["fastInterval","counter"],["set","Object.prototype.enableInterstitial","false"],["stopScript","$","adsBlocked"],["stopTimeout","/show|document\\.createElement/"],["set","ads","undefined"],["stopScript","String.fromCharCode","ai_adb"],["answerXhr","/coinzillatag|czilladx/"],["stopOnRead","Script_Manager"],["stopOnRead","Script_Manager_Time"],["stopOnWrite","bullads"],["stopScript","eval","decodeURIComponent"],["stopListener","/click|mousedown/","catch"],["replaceText","script","const PerformanceTracker","aiptag.cmd.display.push=a=>{},aiptag.cmd.player.push=a=>a(),aipPlayer=class{constructor(a){this.o=a}startPreRoll(a,s){this.o.AIP_REWARDEDCOMPLETE()}},aipAPItag={sdkBlocked:!1};const PerformanceTracker"],["set","google.ima.OmidVerificationVendor","{}"],["stopScript","document.write","lycos_ad"],["stopScript","String.fromCharCode","replace"],["removeText","script","googlesyndication"],["answerFetch","vlitag"],["stopListener","blur"],["stopOnRead","Object.prototype.loadCosplay"],["stopOnRead","Object.prototype.loadImages"],["set","pandaAdviewValidate","true"],["set","init_welcome_ad","noopFunc"],["editJsonInFetch",".adShowPreload=false","propsToMatch","/getPreloaderInfo"],["editJsonInFetch",".adShowAfterGame=false","propsToMatch","/getPreloaderInfo"],["fastTimeout","[native code]","5000"],["editJsonInFetch",".freewheel.prerolls=false","propsToMatch","/player"],["editJsonInFetch",".freewheel.midrolls=false","propsToMatch","/player"],["answerFetch","imasdk"],["stopOnRead","afStorage"],["stopScript","document.getElementById","fakeElement"],["set","document.onclick",""],["removeXml","xpath(//*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start | //*[name()=\"Period\"][not(.//*[name()=\"SegmentTimeline\"])][not(.//*[name()=\"ContentProtection\"])] | //*[name()=\"Period\"][./*[name()=\"BaseURL\"]][not(.//*[name()=\"ContentProtection\"])])","","/-vod-.+\\.mpd/"],["stopListener","load","htmls"],["answerFetch","bmcdn6"],["set","displayAds","0"],["stopScript","$","wbar"],["stopListener","","document.body"],["set","adt","0"],["set","document.visibilityState","json:\"visible\""],["set","vastEnabled","false"],["answerXhr","czilladx"],["stopTimeout","ga"],["set","two_worker_data_js.js","[]"],["stopOnRead","antiAdBlockerHandler"],["stopListener","DOMContentLoaded","adsSrc"],["answerFetch","google-analytics"],["stopScript","jQuery","modal"],["stopTimeout","myTestAd"],["stopTimeout","click"],["removeText","script","/AdBlock/i"],["stopCall","eval","\"adsBlocked\""],["removeJson","stream.insertion.adSession stream.insertion.points stream.insertion stream.sources.*.insertion pods.0.ads"],["removeJson","ads.metadata ads.document ads.dxc ads.live ads.vod"],["stopEvalIf","String.fromCharCode"],["fastTimeout","redirectpage","13500","0.001"],["stopTimeout","offsetHeight","100"],["answerFetch","/adoto|googlesyndication/"],["removeJson","props.sponsoredAlternative"],["fastInterval","consoleLoaded?clearInterval"],["removeText","script","insertAdjacentHTML"],["stopOnRead","aoAdBlockDetected"],["stopTimeout","displayMessage"],["removeText","script","adb"],["removeText","#text","【広告】"],["replaceText","script","/devtoolsDetector\\.launch\\(\\)\\;/"],["click",["button[data-testid=\"close-modal\"]"]],["stopTimeout","onDetected"],["removeAttribute","href","a[href*=\"torrentico.top/sim/go.php\"]"],["removeJson","success.page.spaces.player.widget_wrappers.[].widget.data.intervention_data"],["editJson",".props.pageProps.page.blocks.*[?..resource^=\"nc-ad\"]"],["set","navigator.userAgent","{\"value\": \"Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile/15E148 Safari/604.1\"}"],["set","navigator.standalone","true"],["stopCall","Storage.prototype.setItem","searchCount"],["set","google.ima.settings.setDisableFlashAds","noopFunc"],["fastInterval","counter","1000","0.001"],["replaceArgument","document.addEventListener","0","json:\"click\"","condition","visibilitychange"],["stopTimeout","akadb"],["removeText","script","liedetector"],["stopTimeout","/[a-z]\\(!0\\)/","800"],["set","FAVE.settings.ads.ssai.prod.clips.enabled","false"],["set","FAVE.settings.ads.ssai.prod.liveAuth.enabled","false"],["set","FAVE.settings.ads.ssai.prod.liveUnauth.enabled","false"],["removeJsonInFetch","ssaiInfo fallback.ssaiInfo","","propsToMatch","/playbackInfo"],["removeJsonInXhr","ssaiInfo fallback.ssaiInfo","","propsToMatch","/playbackInfo"],["removeXml","xpath(//*[name()=\"MPD\"]/@mediaPresentationDuration | //*[name()=\"Period\"]/@start | //*[name()=\"Period\"][.//*[name()=\"BaseURL\" and contains(text(),\".prd.media.\")]])","","/dash.mpd"],["stopOnStack","decodeURIComponent","autoptimize"],["set","loadpagecheck","noopFunc"],["set","art3m1sItemNames.affiliate-wrapper","\"\""],["set","document.hasFocus","trueFunc"],["set","di.app.WebplayerApp.Ads.Adblocks.app.AdBlockDetectApp.startWithParent","false"],["removeText","script","/eval.*RegExp/"],["set","settings.adBlockDetectionEnabled","false"],["set","flashvars.video_click_url",""],["removeText","script","Symbol.iterator"],["removeText","script","Exo"],["stopInterval","banner"],["removeText","script","/window\\[\\'open\\'\\]/"],["set","toggleAdBlockInfo","falseFunc"],["set","HTMLImageElement.prototype.onerror","undefined"],["stopScript","$","googleAdUrl"],["replaceText","script","clickCount === numberOfAdsBeforeCopy","numberOfAdsBeforeCopy >= clickCount"],["fastTimeout","-1","*","0.001"],["answerXhr","/googlesyndication|nitropay/"],["stopOnWrite","uBlockActive"],["stopScript","Math","localStorage['\\x"],["stopListener","click","ShouldShow"],["cookieAndReload","ts_popunder","true","",""],["replaceText","script","popunder","","condition","popunder","stay","1"],["stopListener","click","[native code]","elements",".main-wrap"],["stopScript","document.createElement","window.ts"],["editWhenSet","initials",".*[?.advertiser]"],["editWhenSet","initials","$./^(bannerUnderComments|bannerBottom)$/"],["editWhenSet","initials","$.xplayerPluginSettings./^(ads|banner|bannerBottom)$/"],["removeText","script","bannerRight"],["removeCookies","video_view_count"],["fastTimeout","0x","*"],["stopListener","click","location.href"],["removeJson","adtagparameter","enabled"],["stopTimeout","warn"],["stopOnRead","adc"],["set","majorse","true"],["stopTimeout","readyWait"],["stopOnRead","document.body.style.backgroundPosition"],["stopListener","DOMContentLoaded","antiAdBlockerHandler"],["stopCall","Node.prototype.removeChild","/^\\[object HTMLImageElement\\]$/","prevent","/emojis8\\.js:/"],["addHtml","html","<img src=\"x:\" style=\"display:none\" onerror=\"(()=>{const u=x=>CryptoJSAesJson.decrypt(x,'yourmumandjerome').split('autoptimize').join('%61utoptimize');if(typeof window.tea==='string'){let l=document.createElement('link');l.rel='stylesheet';l.setAttribute('href',u(window.tea));document.head.prepend(l);return}let v;Object.defineProperty(window,'tea',{configurable:true,get(){return v},set(x){v=x;document.write('<link rel=stylesheet href='+u(x)+'>')}})})();this.remove()\">"],["fastInterval","/attachonce == false/","800","0.001"],["removeText","script","imgSrc"],["removeText","script","document.createElement(\"script\")"],["removeJson","adRequest"],["set","nitroAds.abp","true"],["removeText","script","/fairAdblock|popMagic/"],["session","realm.Oidc.3pc","$remove$"],["set","tmDetectAdBlocker","falseFunc"],["set","consentGiven","true"],["removeText","script","aclib.runPop"],["stopScript","document.readyState","mdpDeblocker"],["removeText","script","catch"],["removeJsonInFetch","adDetails","","propsToMatch","/secure?"],["replaceText","script","var _Hasync","jfun_show_TV();var _Hasync"],["set","Object.prototype.ADBLOCK_DETECTION",""],["editJson",".features.*[?.slug==\"adblock-detection\"].enabled=false"],["fastInterval","/count|verify|isCompleted/","","0.001"],["answerFetch","/outbrain|adligature|quantserve|adligature|srvtrck/"],["stopListener","DOMContentLoaded","leaderboardAd"],["stopScript","document.addEventListener","#leaderboardAd"],["stopOnRead","popurl"],["removeText","script","=\");"],["answerFetch","/ethicalads\\.io|nitropay\\.com/"],["set","HTMLImageElement.prototype.onload","undefined"],["stopListener","load","img"],["set","Image.prototype.complete","false"],["stopCanvas","2d"],["set","Element.prototype.getBoundingClientRect","undefined"],["stopTimeout",".length"],["set","HTMLImageElement.prototype.naturalWidth","240"],["stopInnerHtml","#artifactFileContent"],["removeText","script","m9-ad-modal"],["stopWindows","/aff|jump/"],["stopWindows","!/mlbbox\\.me|_self/"],["replaceText","script","/\\$\\(['\"]\\.play-overlay['\"]\\)\\.click.+/s","document.getElementById(\"mainvideo\").src=srclink;player.currentTrack=0;})})","condition","srclink"],["set","Element.prototype.closest","falseFunc"],["stopWindows","!nikaplayer.com"],["removeText","script","LieDetector"],["removeJsonInFetch","data.[-].inner.ctaCopy","","propsToMatch","?page="],["replaceText","script","(self.__next_f=","[\"timeupdate\",\"durationchange\",\"ended\",\"enterpictureinpicture\",\"leavepictureinpicture\",\"loadeddata\",\"loadedmetadata\",\"loadstart\",\"pause\",\"play\",\"playing\",\"ratechange\",\"resize\",\"seeked\",\"seeking\",\"suspend\",\"volumechange\",\"waiting\"].forEach((e=>{window.addEventListener(e,(()=>{const e=document.getElementById(\"player\"),t=document.querySelector(\".plyr__time\");e.src.startsWith(\"https://i.imgur.com\")&&\"none\"===window.getComputedStyle(t).display&&(e.src=\"https://cdn.plyr.io/static/blank.mp4\",e.paused&&e.plyr.play())}))}));(self.__next_f=","sedCount","1"],["answerFetch","/gampad/ads?"],["set","Object.prototype.DetectByGoogleAd","noopFunc"],["stopElementCall","HTMLAnchorElement.prototype.click","a[target=\"_blank\"]"],["removeText","script","/adbl/i","stay","1"],["local","ad_free_expiry","9999999999999"],["removeText","script","navigator.userAgent"],["stopTimeout","document['\\x"],["replaceText","script","vid.vast","//vid.vast"],["answerXhr","outbrain.com","outbrain"],["answerXhr","s4.cdnpc.net/front/css/style.min.css","slider--features"],["answerXhr","s4.cdnpc.net/vite-bundle/main.css","data-v-d23a26c8"],["answerXhr","cdn.taboola.com/libtrc/san1go-network/loader.js","feOffset"],["stopOnWrite","adbEnableForPage"],["removeText","script","/h=decodeURIComponent|popundersPerIP|wpadmngr|popMagic/"],["stopOnStack","clearTimeout","/\\b[a-z] inlineScript:/"],["answerFetch","googletagmanager","length:10"],["answerFetch","imasdk","ad.doubleclick.net bid.g.doubleclick.net ggpht.com google.co.uk google.com googleads.g.doubleclick.net googleads4.g.doubleclick.net googleadservices.com googlesyndication.com googleusercontent.com gstatic.com gvt1.com prod.google.com pubads.g.doubleclick.net s0.2mdn.net static.doubleclick.net surveys.g.doubleclick.net youtube.com ytimg.com"],["set","adsSlotRenderEndSeen","true"],["removeText","script","==\"]"],["stopCall","DOMTokenList.prototype.add","\"-\""],["stopScript","$","cdgPops"],["set","document.referrer","json:\"1\""],["stopWindows","_blank","1"],["removeText","script","/adsBlocked|\"popundersPerIP\"/"],["removeText","script","ab.php"],["cookieAndReload","godbayadblock","godbayadblock"],["removeClass","froc-blur","","stay"],["cookie","download-counter","1","",""],["set","Object.prototype._adsDisabled","true"],["removeCookies","/__adblocker|ccuid/"],["removeText","script","__adblocker"],["session","_x_popped","{}"],["removeText","script","/alert|brave|blocker/i"],["stopOnStack","document.createElement","onload"],["stopOnStack","XMLHttpRequest","/(?=^(?!.*(_next)))/"],["removeText","script","/delete window|popundersPerIP|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["removeText","script","/delete window|popundersPerIP|var FingerprintJS|adserverDomain|globalThis;break;case|ai_adb|adContainer/"],["stopWindows","!/^\\/|_self|alexsports|nativesurge/"],["stopScript","atob","self.Math"],["stopTimeout","location.replace","100"],["stopScript","EventTarget.prototype.addEventListener","open"],["stopTimeout","bait.remove"],["removeJson","*","rot_url"],["removeJson","*","pop_type"],["stopTimeout","fired"],["stopListener","click","PopURL"],["stopWindows","/^ [-\\d]/"],["removeText","script","_0x"],["removeText","script","destroyContent"],["removeText","script","/dismissAdBlock|533092QTEErr/"],["stopListener","load","adLoaded"],["stopListener","error","adsbygoogle"],["fastInterval","timeleftlink","1000","0.001"],["stopListener","click","handlePopup"],["removeText","script","debugger"],["stopListener","play","openPopunder"],["removeText","script","decodeURIComponent"],["stopTimeout","sub"],["stopWindows","!notunmovie"],["replaceText","script","playerUnlocked = false","playerUnlocked = true"],["removeText","script","isWindows"],["removeText","script","/adConfig|'ph'/"],["removeText","script","/FingerprintJS|Adcash/"],["editJsonInFetch",".metadata.hideAds=true","propsToMatch","a2d.tv/play/"],["removeText","script","/pirate/i"],["stopListener","load","/await|clientHeight/"],["stopTimeout","Function"],["removeText","script",".offsetHeight"],["set","prads","[]"],["replaceArgument","String.prototype.split","this","","condition","null,http"],["set","RLCONF.wgAdShieldActive","false"],["set","wgAffiliateEnabled","false"],["set","ads","null"],["set","openUp","noopFunc"],["stopScript","EventTarget.prototype.addEventListener","window.open"],["set","KAA.state.revspot","undefined"],["set","KAA.state.popads","undefined"],["stopListener","","/popMagic|shield/"],["stopInterval","enforceVideoShield"],["stopOnStack","document.createElement","startOrchestrator"],["set","__US_CONFIG__.ads.adblock_measure_enabled","false"],["set","__US_CONFIG__.ads.adblock_wall_enabled","false"],["set","__US_CONFIG__.ads.urls"],["removeJsonInFetch","*.*","","propsToMatch","/api/banners"],["stopListener","DOMContentLoaded","checkBanners"],["addHtml","#juicy-ads-banner > div[data-juicy-ads-slot] > div","<iframe></iframe>"],["addHtml","head","<img src=\"x\" onerror=\"'use strict';const DocumentElement=document.documentElement,Observer=new MutationObserver(()=>{var e,t;const n=document.querySelector('main #juicy-ads-banner');if(!n)return;const o=Object.keys(n).find(e=>e.startsWith('__reactFiber$')),i=o?n[o]:void 0;'function'==typeof(null===(t=null===(e=null==i?void 0:i.child)||void 0===e?void 0:e.memoizedProps)||void 0===t?void 0:t.onAdClick)&&(i.child.memoizedProps.onAdClick(),Observer.disconnect())});Observer.observe(DocumentElement,{childList:!0,subtree:!0,attributes:!0});\">"],["removeText","script","/_0x|'innerHTML'/"],["set","ConFig.config.ads","json:{\"pause\":{\"state\":{}}}"],["replaceText","script","let ConFig","var ConFig"],["replaceText","script","\"markers\":","\"nomarkers\":","condition","premidroll"],["stopListener","click","fireAd"],["stopTimeout","checkAdBlock"],["stopWindows","!youtu"],["local","_ad_last","$now$"],["editJson",".isAdFree=true"],["replaceArgument","String.prototype.indexOf","0","json:\"none\"","condition","VAST"],["removeText","script","adbWarn"],["stopListener","DOMContentLoaded","popup-dialog-id"],["stopTimeout","utilAds"],["removeText","script","globalThis.innerWidth"],["removeText","script","blur"],["setAttribute","body","data-allok","y"],["replaceText","script","== \"y\"","!== \"y\""],["removeAttribute","onerror","script","asap","quitAfter","1000"],["removeText","script","adp.innerHTML"],["set","__kbAdBait","true"],["answerFetch","tag.min.js"],["stopListener","DOMContentLoaded","isBlocked"],["answerXhr","just-detect-adblock","thistextshouldbethere"],["stopListener","","enforce"],["answerFetch","highperformanceformat"],["set","adb_failed","false"],["replaceText","script","= '30'","= '0'"],["removeText","script",".open","includes","\\\\x20*"],["set","googletag.pubadsReady","true"],["removeJsonInFetch","data.ads_onload ads_onload"],["removeJson","stream.ads data.ads_onload ads_onload"],["stopWindows","!comix."],["replaceArgument","JSON.parse","0","repl:/\"preRollAds\":/\"noPreRollAds\":/","condition","preRollAds"],["removeText","script","/visibility === 'hidden'|adConfig/"],["set","adblock_detector","false"],["removeText","script","adblock-detector"],["set","document.hidden","false"],["fastInterval","/.?/","*","0.02"],["replaceText","script","/false;/gm","true;","condition","isSubscribed"],["replaceText","script","('t_modal')","('go_d2')"],["replaceText","script","/android/gi","false","stay","1"],["replaceArgument","getComputedStyle","0","body","condition","getComputedStyle"],["removeText","script","/ai_|b2a/"],["set","hasFocus","trueFunc"],["stopOnRead","AdBDetected"],["replaceText","script","timeLeft = duration","timeLeft = 0"],["replaceText","script","stopTimeout();","startTimeout();"],["stopListener","/visibilitychange|blur/"],["stopListener","blur","stopCountdown"],["replaceText","script","stopCountdown();","resumeCountdown();"],["removeText","script","close-modal"],["stopEvalIf","ppuQnty"],["cookie","ad_expire=true;","$now$"],["removeJson","web_share_ads_adsterra_config wap_short_link_middle_page_ad wap_short_link_middle_page_show_time data.ads_cpm_info"],["fastTimeout","value","*"],["replaceText","script","window.location.href = adsUrl;"],["addHtml","div","<img src='/x.png' onerror=\"(function(){'use strict';function fixLinks(){document.querySelectorAll('a[href^=&quot;intent://&quot;]').forEach(link=>{const href=link.href;const match=href.match(/intent:\\/\\/([^#]+)/);if(match&&match[1]){link.href='https://'+match[1];link.onclick=e=>e.stopPropagation();}});}fixLinks();new MutationObserver(fixLinks).observe(document.body||document.documentElement,{childList:true,subtree:true});})()\">"],["replaceText","script","4000","10"],["replaceText","script","/func.*justDetect.*warnarea.*?;/gm"],["removeText","script","getComputedStyle(el"],["replaceText","script","/\\d{4}/gms","10"],["stopTimeout","/adblock|isRequestPresent/"],["stopScript","window.onload","devtools"],["removeText","script","/bypass.php"],["stopTimeout","documentElement.innerHTML"],["answerFetch","doubleclick","","{\"type\": \"opaque\"}"],["replaceText","script","/^([^{])/","document.addEventListener('DOMContentLoaded',()=>{const i=document.createElement('iframe');i.style='height:0;width:0;border:0';i.id='aswift_0';document.body.appendChild(i);i.focus();const f=document.createElement('div');f.id='9JJFp';document.body.appendChild(f);});$1","sedCount","2"],["stopTimeout","/window\\.location\\.href|n/","8000"],["replaceArgument","document.getElementById","0","json:\"ADs-1\"","condition","/randomAds|div-gpt-ad|divAdsInit/"],["replaceArgument","window.addEventListener","0","json:\"click\"","condition","/visibilitychange|blur|pageshow|keydown|beforeunload|pagehide/"],["answerFetch","/outbrain\\.com|taboola\\.com|criteo\\.net|rubiconproject\\.com|adform\\.net|casalemedia\\.com|adservice\\.google\\.com|adsboosters\\.xyz|cleverwebserver\\.com|orbsdiacle\\.com|vaudona\\.com|centratag\\.com/","","{\"type\": \"opaque\"}"],["stopCall","fetch","/^(?!(?!.*adservice\\.google\\.com)(?!.*casalemedia\\.com)(?!.*adform\\.net)(?!.*rubiconproject\\.com)(?!.*criteo\\.net)(?!.*taboola\\.com)(?!.*outbrain\\.com)(?!.*scorecardresearch\\.com)(?!.*adsboosters\\.xyz)(?!.*centratag\\.com)(?!.*cleverwebserver\\.com)(?!.*orbsdiacle\\.com)(?!.*vaudona\\.com))/","abort"],["stopListener","click","shouldOpenPopUp"],["stopListener","/blur|focus/"],["set","vhit.detectAdblock","noopFunc"],["stopListener","load","bypass"],["removeAttribute","href",".MyAd > a[target=\"_blank\"]"],["stopListener","DOMContentLoaded","location.href"],["stopTimeout","_0x","500"],["stopOnWrite","onScriptError"],["replaceText","script","'IFRAME'","'BODY'"],["fastTimeout","div_form"],["set","private","false"],["set","navigator.webkitTemporaryStorage.queryUsageAndQuota","noopFunc"],["set","document.onkeydown","noopFunc"],["stopListener","contextmenu","preventDefault"],["stopListener","visibilitychange","remainingSeconds"],["fastInterval","timer","1600","0.001"],["stopScript","document.createElement","antiAdBlockerHandler"],["replaceText","scipt","_blank","_self"],["stopOnStack","fetch","http"],["stopListener","click","rel"],["removeText","script","/FingerprintJS|openPopup/"],["replaceText","script","isadblock = 1;","isadblock = 0;"],["replaceText","script","\"#sdl\"","\"#dln\""],["removeText","script","DisableDevtool"],["stopWindows","!devuploads.com"],["fastInterval","","*","0.02"],["fastTimeout","","*","0.02"],["removeText","script","popUp"],["removeText","script","onDevToolOpen"],["fastTimeout","","6000"],["stopScript","fetch","Math.random"],["stopListener","click","appendChild"],["set","advertisement3","true"],["stopWindows","!gcloud"],["removeText","script","/detectAdBlock|checkFakeAd|adBlockNotDetected/"],["stopListener","/^(pointerdown|pointermove|pointercancel|click)$/","/isTrusted|clientX|clearTimeout/","elements","window"],["removeText","script","removeEventListener(\""],["removeText","script","\"+\"","excludes","/self\\.__next|recaptcha|document|window|const|var|let/"],["stopInnerHtml","script","!/document|window|const|var|let/"],["stopScript","RegExp.prototype.exec.constructor","\"+\""],["stopScript","Function.prototype.constructor","\"+\""],["stopOnStack","document.addEventListener","anonymous@https"],["stopOnStack","Document.prototype.addEventListener.call","anonymous@https"],["set","HTMLElement.prototype.click.call","noopFunc"],["set","HTMLElement.prototype.click.apply","noopFunc"],["stopListener","click","/document.createElement|window.open/"],["stopWindows",".cfd"],["removeText","script","/\"\\+\"g|\"\\+\"'a|self\\.__next.*?,typeof document|self\\.__next&&|\\|\\|self\\.__next,\\(|\\(\"\\+\"t|'\\+'F|0\\|\\|window|\\}\\)\\(\\),typeof|'\\+'s|this\\['F.*\\('\\+'\"|\\)\\)\"'\\)\\(\\);\\(\\(\\)\\=>|\\('\\+'\"|\\}\\)\\(\\);window\\|\\||\",\"[^\"]+\":(?:\"[^\"]*\"|-?\\d+)(?:,\"[^\"]+\":(?:\"[^\"]*\"|-?\\d+)){2","}\\};/g","excludes","/^self\\.__next_f\\.push/"],["set","googletag.apiReady","true"],["answerFetch","tag/js/gpt.js mode:no-cors"],["answerFetch","/securepubads\\.g\\.doubleclick\\.net|outbrain|criteo|media\\.net|adligature|quantserve|srvtrck|ohbayersbur/"],["set","document.hasFocus","falseFunc"],["stopWindows","!work","120","obj"],["removeText","script","/adb_detected|AdBlockCheck|;break;case \\$\\./i"],["answerXhr","/pagead2\\.googlesyndication\\.com|inklinkor\\.com/"],["stopTimeout","checkAdblock"],["removeJsonInXhr","stream.insertion","","propsToMatch","/video/auth/media"],["set","akamaiDisableServerIpLookup","noopFunc"],["set","Object.prototype.adService.initialize","noopFunc"],["set","ga","noopFunc"],["replaceText","script","adsEnabled:true","adsEnabled:false"],["set","_satellite","{}"],["set","newPageViewSpeedtest","noopFunc"],["stopInterval","setInterval"],["stopScript","KeenTracking"],["fastInterval","skipAdSeconds","","0.02"],["answerXhr","/recommendations."],["set","Object.prototype.setDisableFlashAds","noopFunc"],["set","DD_RUM.addTiming","noopFunc"],["set","listingGoogleEETracking","noopFunc"],["set","pa","{}"],["set","optimizely","{}"],["set","optimizely.initialized","true"],["set","iom","{}"],["set","_conv_q","{}"],["set","_conv_q.push","noopFunc"],["set","_satellite.track","noopFunc"],["set","Sentry","{}"],["set","fingerprint","{}"],["set","get_fingerprint","noopFunc"],["set","dataLayer.push","noopFunc"],["set","s","{}"],["set","s.tl","noopFunc"],["replaceText","script","var ISMLIB","!function(){const o={apply:(o,n,r)=>(new Error).stack.includes(\"refreshad\")?0:Reflect.apply(o,n,r)};window.Math.floor=new Proxy(window.Math.floor,o)}();var ISMLIB"],["set","gtm","{}"],["set","gtm.trackEvent","noopFunc"],["set","pa.sendEvent","noopFunc"],["set","RISKX","{}"],["set","RISKX.go","noopFunc"],["set","RISKX.setSid","noopFunc"],["set","_uxa","{}"],["set","_uxa.push","noopFunc"],["set","Sentry.onLoad","noopFunc"],["stopScript","Math.random","parseInt(localStorage['\\x"],["set","OffscreenCanvas.prototype.getContext","undefined"],["stopOnStack","Image",".js"],["stopOnStack","Element.prototype.removeChild","/blocked|tick/"],["set","navigator.userActivation.isActive","false"],["stopScript","atob","/__|aHR/"],["stopCall","Element.prototype.attachShadow","/^/","abort","!/challenges\\.cloudflare\\.com|hcaptcha|recaptcha/"],["stopCall","Node.prototype.appendChild","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Node.prototype.insertBefore","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Node.prototype.replaceChild","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Element.prototype.append","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Element.prototype.prepend","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Element.prototype.after","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Element.prototype.before","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Element.prototype.replaceWith","/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Element.prototype.insertAdjacentElement","/^/|/HTMLIFrameElement/","abort","/^(?![\\s\\S]*challenges\\.cloudflare\\.com)[\\s\\S]*\\/script\\.min\\.js/"],["stopCall","Navigator.prototype.sendBeacon","/\\/i\\/[0-9a-f]{8}\\/[0-9a-f]{10}|\\/api\\/v1\\/|[?&]ver=[0-9a-z]{6}\\.[0-9a-f]{8}/","prevent"],["answerFetch","/\\/i\\/[0-9a-f]{8}\\/[0-9a-f]{10}|\\/api\\/v1\\/|[?&]ver=[0-9a-z]{6}\\.[0-9a-f]{8}/"],["stopCall","URL.createObjectURL","/^/","abort"],["stopCall","Element.prototype.setHTMLUnsafe","/^/","abort"],["stopCall","Document.parseHTMLUnsafe","/^/","abort"],["sameInFrames","Node.prototype.appendChild","Element.prototype.attachShadow"],["sameInFrames","Node.prototype.appendChild","Element.prototype.setHTMLUnsafe"],["sameInFrames","Node.prototype.appendChild","Document.parseHTMLUnsafe"],["sameInFrames","Node.prototype.appendChild","Node.prototype.appendChild Element.prototype.prepend Element.prototype.append Node.prototype.insertBefore Element.prototype.after Element.prototype.before Function.prototype.toString fetch Object.getOwnPropertyDescriptor Object.prototype.hasOwnProperty Array.isArray Element.prototype.attachShadow"],["sameInFrames","Node.prototype.insertBefore","Node.prototype.appendChild Element.prototype.prepend Element.prototype.append Node.prototype.insertBefore Element.prototype.after Element.prototype.before Function.prototype.toString fetch Object.getOwnPropertyDescriptor Object.prototype.hasOwnProperty Array.isArray Element.prototype.attachShadow"],["sameInFrames","Element.prototype.append","Node.prototype.appendChild Element.prototype.prepend Element.prototype.append Node.prototype.insertBefore Element.prototype.after Element.prototype.before Function.prototype.toString fetch Object.getOwnPropertyDescriptor Object.prototype.hasOwnProperty Array.isArray Element.prototype.attachShadow"],["sameInFrames","Element.prototype.prepend","Node.prototype.appendChild Element.prototype.prepend Element.prototype.append Node.prototype.insertBefore Element.prototype.after Element.prototype.before Function.prototype.toString fetch Object.getOwnPropertyDescriptor Object.prototype.hasOwnProperty Array.isArray Element.prototype.attachShadow"],["sameInFrames","Element.prototype.after","Node.prototype.appendChild Element.prototype.prepend Element.prototype.append Node.prototype.insertBefore Element.prototype.after Element.prototype.before Function.prototype.toString fetch Object.getOwnPropertyDescriptor Object.prototype.hasOwnProperty Array.isArray Element.prototype.attachShadow"],["sameInFrames","Element.prototype.before","Node.prototype.appendChild Element.prototype.prepend Element.prototype.append Node.prototype.insertBefore Element.prototype.after Element.prototype.before Function.prototype.toString fetch Object.getOwnPropertyDescriptor Object.prototype.hasOwnProperty Array.isArray Element.prototype.attachShadow"],["stopCall","Element.prototype.setAttribute","/^[Ss][Rr][Cc][Dd][Oo][Cc]$/","abort"],["stopCall","Node.prototype.appendChild","/^ov$/","abort"],["stopCall","Node.prototype.insertBefore","/^ov$/","abort"],["stopCall","Node.prototype.replaceChild","/^ov$/","abort"],["stopCall","Element.prototype.append","/^ov$/","abort"],["stopCall","Element.prototype.prepend","/^ov$/","abort"],["stopCall","Element.prototype.after","/^ov$/","abort"],["stopCall","Element.prototype.before","/^ov$/","abort"],["stopCall","Element.prototype.replaceWith","/^ov$/","abort"],["stopCall","Element.prototype.insertAdjacentElement","/^/|/^ov$/","abort"],["stopCall","HTMLDialogElement.prototype.showModal","undefined","abort"],["stopCall","HTMLElement.prototype.showPopover","undefined","abort"],["stopCall","HTMLElement.prototype.togglePopover","/^/","abort"],["stopOnStack","Object.prototype.stage","/./"],["stopCall","Document.prototype.adoptNode","/^/","abort"],["stopCall","Document.prototype.write","/[Ss][Hh][Aa][Dd][Oo][Ww][Rr][Oo][Oo][Tt]/","abort"],["stopCall","Document.prototype.writeln","/[Ss][Hh][Aa][Dd][Oo][Ww][Rr][Oo][Oo][Tt]/","abort"],["sameInFrames","Node.prototype.appendChild","Document.prototype.write Document.prototype.writeln Document.prototype.adoptNode"],["sameInFrames","Node.prototype.insertBefore","Document.prototype.write Document.prototype.writeln Document.prototype.adoptNode Element.prototype.attachShadow"],["sameInFrames","Node.prototype.replaceChild","Document.prototype.write Document.prototype.writeln Document.prototype.adoptNode Element.prototype.attachShadow"],["sameInFrames","Element.prototype.replaceWith","Document.prototype.write Document.prototype.writeln Document.prototype.adoptNode Element.prototype.attachShadow"],["sameInFrames","Element.prototype.replaceChildren","Document.prototype.write Document.prototype.writeln Document.prototype.adoptNode Element.prototype.attachShadow"],["stopCall","Object.create","null","abort","/^stackDepth:\\d+(?:\\t [^\\t]*(?:injectedScript|inlineScript)[^\\t]*)*\\t (?:[^\\t .]*[<\\/] )?https?:\\/\\/[^\\t ]+\\/script\\.min\\.js[^\\t]*(?:\\t [^\\t]*\\/script\\.min\\.js[^\\t]*)*$/"],["stopCall","Object.setPrototypeOf","|null","abort","/^stackDepth:\\d+(?:\\t [^\\t]*(?:injectedScript|inlineScript)[^\\t]*)*\\t (?:[^\\t .]*[<\\/] )?https?:\\/\\/[^\\t ]+\\/script\\.min\\.js[^\\t]*(?:\\t [^\\t]*\\/script\\.min\\.js[^\\t]*)*$/"],["stopCall","Reflect.setPrototypeOf","|null","abort","/^stackDepth:\\d+(?:\\t [^\\t]*(?:injectedScript|inlineScript)[^\\t]*)*\\t (?:[^\\t .]*[<\\/] )?https?:\\/\\/[^\\t ]+\\/script\\.min\\.js[^\\t]*(?:\\t [^\\t]*\\/script\\.min\\.js[^\\t]*)*$/"],["stopCall","Document.prototype.write","|/[Ss][Hh][Aa][Dd][Oo][Ww][Rr][Oo][Oo][Tt]/","abort"],["stopCall","Document.prototype.writeln","|/[Ss][Hh][Aa][Dd][Oo][Ww][Rr][Oo][Oo][Tt]/","abort"],["stopCall","Document.prototype.write","/<[Tt][Ee][Mm][Pp][Ll][Aa][Tt][Ee]\\s*$/","abort"],["stopCall","Document.prototype.createElement","/^\\w+-/","abort"],["stopCall","Document.prototype.createElementNS","|/^\\w+-/","abort"],["sameInFrames","Node.prototype.appendChild","Document.prototype.createElement"],["sameInFrames","Node.prototype.appendChild","Document.prototype.createElementNS"],["stopCall","CSSStyleSheet.prototype.replaceSync","/^/","abort"],["sameInFrames","Node.prototype.appendChild","CSSStyleSheet.prototype.replaceSync"],["stopCall","CSSStyleSheet.prototype.replace","/^/","abort"],["stopCall","CSSStyleSheet.prototype.insertRule","/^/","abort"],["stopCall","CSSStyleSheet.prototype.addRule","/^/","abort"],["stopCall","CSSGroupingRule.prototype.insertRule","/^/","abort"],["stopOnWrite","document.adoptedStyleSheets"],["stopCall","CustomElementRegistry.prototype.define","/^/","abort","/\\/script\\.min\\.js/"],["removeText","script","String.fromCharCode"],["stopScript","atob","new Function(atob("],["set","Navigator.prototype.globalPrivacyControl","false"],["set","navigator.globalPrivacyControl","false"],["stopScript","setTimeout","succeedscene.com"],["stopScript","decodeURI","/Array\\.isArray.+?\\.unshift|\\|pubads|blocker/"],["stopScript","document.getElementsByTagName",".pubads"],["stopListener","/load|error/",",G=null),clearTimeout(K),!"],["stopOnStack","admiral",".js?"],["stopOnStack","decodeURI","/(?=^(?!.*\\.js))/"],["stopTimeout",",G=null),clearTimeout(K),!"],["removeText","script","\"v4ac1eiZr0\""],["removeText","script","admiral"],["set","admrlWpJsonP","emptyObj"],["cookieAndReload","admbenefits","1"],["stopInnerHtml","*","/-logo\\.svg/i"],["removeAttribute","class","div[style*=visibility]","stay"],["removeAttribute","style","body[style*=overflow]","stay"],["removeAttribute","style","html[style*=overflow]","stay"],["stopOnWrite","tmx_profiling_started"],["set","OfflineAudioContext","undefined"],["set","navigator.bluetooth","undefined"],["answerFetch","body:browser"],["set","_hjSettings","undefined"],["set","google_tag_manager","undefined"],["removeText","script","/join\\(\\'\\'\\)/"],["removeText","script","/^Function\\(\\\"/"],["local","adshield-analytics-uuid","$remove$"],["local","/_fa_bGFzdF9iZmFfYXQ=$/","$remove$"],["local","/_fa_dXVpZA==$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWNjZXB0YWJsZV9hZHM=$/","$remove$"],["local","/_fa_Y2FjaGVfaXNfYmxvY2tpbmdfYWRz$/","$remove$"],["local","/_fa_Y2FjaGVfYWRibG9ja19jaXJjdW12ZW50X3Njb3Jl$/","$remove$"],["removeCookies","_ALGOLIA","when","scroll keydown"],["removeJson","require.0.3.0.__bbox.define.[].2.is_linkshim_supported"],["straightenLinks","a[href^=\"https://drivevideo.xyz/link?link=http\"]","?link"],["straightenLinks","a[href^=\"https://click.linksynergy.com/deeplink?id=\"][href*=\"&murl=\"]","?murl"],["straightenLinks","a[href*=\"?\"][href*=\"&url=http\"]","?url"],["straightenLinks","a[href*=\"?\"][href*=\"&u=http\"]","?u"],["straightenLinks","a[href^=\"https://shopping.yahoo.com/rdlw?\"][href*=\"gcReferrer=http\"]","?gcReferrer"],["straightenLinks","body a[href*=\"?\"][href*=\"u=http\"]:is([href*=\".com/c/\"],[href*=\".io/c/\"],[href*=\".net/c/\"],[href*=\"?subId1=\"],[href^=\"https://affportal.bhphoto.com/dl/redventures/?\"])","?u"],["straightenLinks","body a[href*=\"?\"][href*=\"url=http\"]:is([href^=\"https://cc.\"][href*=\".com/v1/otc/\"],[href^=\"https://go.skimresources.com\"],[href^=\"https://go.redirectingat.com\"],[href^=\"https://invol.co/aff_m?\"],[href^=\"https://shop-links.co/link\"],[href^=\"https://track.effiliation.com/servlet/effi.redir?\"],[href^=\"https://atmedia.link/product?url=http\"],[href^=\"https://track.flexlinks\"],[href^=\"https://www.\"][href*=\".com/t/\"],[href*=\".prsm1.com/r?\"],[href*=\".com/click-\"],[href*=\".net/click-\"],a[href*=\".com/t/t?a=\"],[href*=\".com/a.ashx?\"],a[href*=\".dk/t/t?a=\"])","?url"],["straightenLinks","a.autolinker_link[href*=\".com/t/\"][href*=\"url=http\"]","?url"],["removeCookies","realm.cookiesAndJavascript"],["removeCookies","MicrosoftApplicationsTelemetryDeviceId","when","scroll keydown"],["removeCookies","MicrosoftApplicationsTelemetryFirstLaunchTime"],["cookie","Geo","OK","",""],["removeCookies","kt_ips"],["removeCookies","/_pcid|_pctx|amp_|cX|incap/","when","scroll keydown"],["local","/amplitude|lastUtms|gaAccount|cX|_ls_ttl/","$remove$"],["session","_cX_S","$remove$"],["stopAnimation","cX_atfr"],["removeCookies","ajs_anonymous_id","when","scroll keydown"],["removeCookies","/ppid$/"],["removeCookies","/ph_phc|remark_lead/","when","scroll keydown"],["local","remark_lead","$remove$"],["session","/^ph_phc/","$remove$"],["cookie","fw_se","","0","","domain",".hpplus.jp"],["cookie","fw_uid","","0","","domain",".hpplus.jp"],["local","/^fw_/","$remove$"],["removeCookies","device_id"],["local","/sales-ninja|snj/","$remove$"],["local","/__anon_id|browserId/","$remove$"],["local","/mixpanel/","$remove$"],["cookie","attribution_user_id","","0","","domain",".typeform.com"],["straightenLinks","a[href*=\"https://www.dealabs.com/visit/\"][title^=\"https://\"]","[title]"],["straightenLinks","a[href*=\"https://www.mydealz.de/visit/\"][title^=\"https://\"]","[title]"],["session","nxt_is_incognito","false"],["removeCookies","/^DEVICEFP/"],["cookie","DEVICEFP","00000000000","","","domain",".hoyoverse.com"],["cookie","DEVICEFP_SEED_ID","","0","","domain",".hoyoverse.com"],["cookie","DEVICEFP_SEED_TIME","","0","","domain",".hoyoverse.com"],["local","/adthrive|ccuid|at_sticky_data|geo-location|OPTABLE_/","$remove$"],["session","/previous/","$remove$"],["set","adthrive._components.start","noopFunc"],["answerFetch","tvid.in/log/"],["answerXhr","excess.duolingo.com/batch"],["answerXhr","t.wayfair.com/b.php?"],["set","navigator.sendBeacon","noopFunc"],["answerFetch","mparticle.com"],["answerFetch","pluto.smallpdf.com"],["answerXhr","/eventhub\\.\\w+\\.miro\\.com\\/api\\/stream/"],["answerXhr","s73cloud.com/metrics/"],["removeText","script","sendFakeRequest"],["stopInterval","fetch"],["answerFetch","litix.io"],["answerXhr","brightline.tv"]],"sites":{"tvtoday.de":[0,236,269],"allmusic.com":[1,327],"wowescape.com":[1],"leechpremium.link":[1,47,274],"decrypt.day":[1],"discover-sharm.com":[1],"weshare.is":[1,550,886],"vintagesexpass.com":[2,119],"xxx-image.com":[2,25,37,172,213,214],"fuskator.com":[2,259],"finexxxvideos.com":[2,119],"grannyfuckxxx.com":[2,119],"teenhubxxx.com":[2,119],"vintagepornnew.com":[2,119],"ifreefuck.com":[2,119],"whitexxxtube.com":[2,119],"sextubedot.com":[2,119],"sexlargetube.com":[2,119],"xfuckonline.com":[2,119],"cnnamador.com":[2,69,219,284,285,430,431,432],"timesofindia.indiatimes.com":[3,4,8,9,1030,1096],"economictimes.indiatimes.com":[5,6],"divinelifestyle.com":[7],"myfunkytravel.com":[7],"panlasangpinoymeatrecipes.com":[7],"lizs-early-learning-spot.com":[7,201,202],"ledauphine.com":[7,201,202],"ultimateninjablazingx.com":[7,201,202],"utahsweetsavings.com":[7,201,202],"drrtyr.mx":[8],"paperzonevn.com":[9],"happypenguin.altervista.org":[9],"eska.pl":[9],"areatopik.com":[10],"nullforums.net":[10],"truthnews.de":[10],"crazydl.net":[10],"babiato.tech":[10],"turkishaudiocenter.com":[10],"storefront.com.ng":[10],"bild.de":[11,12,13,14,348,376],"spiele.bild.de":[15],"al.com":[16,325,333,1027,1030,1032],"alphr.com":[16,388],"maxisciences.com":[16,348,369],"mlive.com":[16,325,333,1027,1030,1032],"neonmag.fr":[16],"schoener-wohnen.de":[16,233,269],"freecardano.com":[17],"onhockey.tv":[17],"buffstreamz.com":[17,222],"dlive.sx":[18],"frstream.life":[18,274],"ianimes.one":[18],"links.totalsportekl.is":[18,303],"mlbbox.me":[18,82,180,293,692,761],"soccerworldcup.me":[18,154,194,735,736],"cesoirtv.com":[19,358,1048,1049,1050,1051,1052,1053],"huffingtonpost.com":[19],"eurogamer.de":[20],"reddflix.com":[21,25,93],"mp4mania1.net":[21],"realgfporn.com":[22,43,53,62,63,64,65],"teenpornvideo.xxx":[22],"imx.to":[22,241,274,298],"dump.xxx":[22,25,53],"cumshotlist.com":[22],"dfiles.eu":[23],"downloadpirate.com":[23,97,241],"asiaontop.com":[24,93,112,298,497,498,499,500,501],"voici.fr":[24,348,349,378,926],"videoszoofiliahd.com":[25,117],"fullxxxmovies.net":[25],"eplsite.uk":[25,55],"orsm.net":[25],"pornj.com":[25],"mybestxtube.com":[25,50],"xecce.com":[25],"pornlift.com":[25],"einfachtitten.com":[25,68,282],"pornozebra.com":[25,68,282,496],"rpmplay.xyz":[25],"cutearn.net":[25,47,120],"vevioz.com":[25,47,120,287],"animesite.net":[25],"computercrack.com":[25,289],"downloadgames.info":[25],"megamovies.org":[25,289],"moviefree2.com":[25,289],"siteflix.org":[25],"superapk.org":[25],"watchmovies2.com":[25,289],"gload.to":[25,541],"hellabyte.one":[25],"almohtarif-tech.net":[26],"subtitles.cam":[27],"sunporno.com":[28,84,275],"asiansex.life":[28,93],"oosex.net":[28,50,93],"tube-teen-18.com":[28],"xxx-asian-tube.com":[28],"mangoporn.net":[29,50,56,57,1056],"picturelol.com":[29,43],"empflix.com":[29,77,78,79],"donkparty.com":[29,87],"clasicotas.org":[29,179],"0xxx.ws":[29,36],"fullhdxxx.com":[29,43,59,217,218],"webtor.io":[29],"savesubs.com":[29],"slaughtergays.com":[29,48],"all3do.com":[29,36,293,393,394,395],"do0od.com":[29,36,180,393,394,395],"caseyseemavoid.com":[29,81,241,298],"caseyimpactstation.com":[29,81,241,298],"christopheruntilpoint.com":[29,81,241,298],"garylargeavailable.com":[29,81,241,298],"matthewhotelscience.com":[29,81,241,298],"mikaylaarealike.com":[29,81,241,298],"emturbovid.com":[29,160,402,403],"mdbekjwqa.pw":[29,136,404],"gettapeads.com":[29,38,274,289,405,406,407],"tapelovesads.org":[29,38,180,286,405,406,407],"watchadsontape.com":[29,38,293,405,406,407,693],"luluvid.com":[29,277,293,408,409,410,411],"novelaplay.com":[29,82,428],"twistedporn.com":[29],"siteunblocked.info":[29,166,453,454],"booru.eu":[29,93],"borwap.xxx":[29,44,93],"longporn.xyz":[29,44,93],"xvideos.name":[29,93],"sbot.cf":[29],"fifaultimateteam.it":[29,184],"hindimovies.to":[29,274,286,529],"videos.remilf.com":[29],"mega4upload.net":[29,293],"watchmalcolminthemiddle.com":[29],"dinnerexa.com":[29],"coverapi.space":[29],"westmanga.org":[29],"tinyzonetv.se":[29],"xvideos2.com":[29,638],"arbitrarydecisions.com":[29,293,654],"bysedikamoum.com":[29,293,654],"bysefujedu.com":[29,293,654],"bysejikuar.com":[29,293,654],"bysewihe.com":[29,293,654],"g9r6.com":[29,293,654],"forexwikitrading.com":[29,488],"roystream.com":[29,109],"erothots.co":[29],"7mm003.cc":[29],"7mmtv.sx":[29,93,672],"godriveplayer.com":[29],"g-porno.com":[29],"embed.hideiframe.com":[29],"playtube.tv":[29],"vegamovies3.org":[29],"casthill.net":[29,194,735,736],"sterham.net":[29,38,194,735,736],"porn00.org":[29,82,93],"oimsmosy.fun":[29,637],"series9movies.com":[29,629],"linksheild.site":[29,293],"viper.to":[29],"animixstream.com":[29],"primevid.click":[29,415],"animelok.xyz":[29,794],"indoav.com":[29],"balbums.st":[29,298],"spotsaver.net":[29],"0123movie.space":[29],"turtle4up.top":[29,815,816],"get-to.link":[29,50,90,274],"birdurls.com":[29,47,93,274,287],"shorterall.com":[29,36,47,66,258,288],"filespayout.com":[29],"dayuploads.com":[29],"go.shortnest.com":[29,887],"lnbzi.com":[29,47,101,293,911,912,913,957,958,959,960,961,962,963,964,965,966,967,968,969,970,971,972,973,974,975,976,977,978,979,980,981,982,983,984,985,986,987,988,989,990,991,992,993,994,995,996,997,998,999,1000,1001,1002,1003,1004,1005,1006,1007,1008,1009,1010,1011,1012,1013,1014,1015,1016,1017,1018,1019,1020],"tpi.li":[29,47,101,293,911,912,913,957,958,959,960,961,962,963,964,965,966,967,968,969,970,971,972,973,974,975,976,977,978,979,980,981,982,983,984,985,986,987,988,989,990,991,992,993,994,995,996,997,998,999,1000,1001,1002,1003,1004,1005,1006,1007,1008,1009,1010,1011,1012,1013,1014,1015,1016,1017,1018,1019,1020],"a6iqb4m8.xyz":[29,637],"jmzkzesy.xyz":[29,637],"teknoasian.com":[29,955,956],"animecast.net":[30,93],"mobility.com.ng":[30],"newstvonline.com":[30],"papagiovannipaoloii.altervista.org":[30],"riverdesdelatribuna.com.ar":[30],"world4.eu":[30,489],"javhoho.com":[30,93],"spaste.com":[31],"architecturaldigest.com":[31],"brides.com":[31,348],"jaysndees.com":[31,193],"filerice.com":[32],"ge-map-overlays.appspot.com":[33,137],"idealfollow.in":[33],"nurulislam.org":[33,318],"sportnews.to":[33,101,576,577,717,718],"webmatrices.com":[33],"animehub.ac":[33],"infidrive.net":[33,634],"crn.com":[33],"svetatnazdraveto.bg":[33,101,560],"mrscript.net":[33],"player.glomex.com":[34,35],"tz.de":[34,269,358,361,1048,1049,1050,1051,1052,1053],"footballstream.tv":[36],"nbastream.tv":[36],"moviesxxx.cc":[36,90,93],"hispasexy.org":[36,70,264,274],"evfancy.link":[38],"tous-sports.ru":[38,293],"pepperlivestream.online":[38],"flostreams.xyz":[38],"sansat.link":[38],"mahajobwala.in":[39],"hesgoal-vip.to":[39],"imagenesderopaparaperros.com":[40,47,120,290],"aofsoru.com":[41],"ikaza.net":[42],"pornodoido.com":[43],"befap.com":[43,91],"canalporno.com":[43],"teensexvideos.me":[43],"mysexybabes.com":[44,84],"nakedbabes.club":[44,84,220],"sikwap.xyz":[44,418],"super-games.cz":[44],"eroticity.net":[44],"porncoven.com":[44],"bs.to":[45,92],"4download.net":[46,152],"onle.co":[46],"ufreegames.com":[46],"otomi-games.com":[46,70,82,93,290],"rgl.vn":[47],"exey.io":[47,215,216,288],"cybertechng.com":[47,239],"bblink.com":[47],"myshrinker.com":[47],"tlin.me":[47,287],"faucetcrypto.net":[47,542,573],"go.babylinks.in":[47],"upfiles-urls.com":[47,305,571,856,857,858,859,860],"set.seturl.in":[47,841,874,875],"rekogap.xyz":[47,826],"joktop.com":[47,878],"shortnest.com":[47],"pornoman.pl":[48,93,140],"line25.com":[48],"classicpornbest.com":[48,174,217],"18girlssex.com":[48,280],"mypussydischarge.com":[48,52,93],"gourmandix.com":[48],"freehardcore.com":[48],"pervclips.com":[48],"freep.com":[49,325,341],"gottanut.com":[50],"18asiantube.com":[50],"classicpornvids.com":[50],"dirtytubemix.com":[50],"amateur-twink.com":[50],"frostytube.com":[50],"gayboyshd.com":[50,93],"ohueli.net":[50],"ytboob.com":[50],"wife-home-videos.com":[50],"nylondolls.com":[50],"beermoneyforum.com":[51],"freebitcoin.win":[52,122],"faresgame.com":[52],"iptvspor.com":[52],"kollhong.com":[52],"getmega.net":[52,287],"kontrolkalemi.com":[52],"wgzimmer.ch":[52],"share1223.com":[52],"techmyntra.net":[54,288],"siriusfiles.com":[54],"pbabes.com":[55],"noxx.to":[55,257],"supertelevisionhd.com":[55],"down.dataaps.com":[58],"filespayouts.com":[58,437],"gayforfans.com":[58,93],"parents.at":[60],"bestgames.com":[61],"sexuhot.com":[66,487],"amateur8.com":[67,493,543],"sortporn.com":[67,493],"18tube.sex":[68],"punishworld.com":[68,93,627],"blackpornhq.com":[69,93],"deephot.link":[70],"japangaysex.com":[70,82,274],"premiumporn.org":[70,274,417],"rat.xxx":[70,197],"porndig.com":[71,72],"videos.porndig.com":[73],"sh.st":[74,290],"lavozdigital.es":[75],"news-und-nachrichten.de":[76],"tempr.email":[76],"trust.zone":[76],"serengo.net":[80],"playhydrax.com":[81,192,396,397,398,399,400,401],"rabbitstream.net":[81],"besthdgayporn.com":[82,93,417],"braflix.win":[82,790],"desikamababa.com":[82],"hornyfap.tv":[82],"jav-forum.com":[82,93],"kahanighar.com":[82],"mangatv.net":[82],"manhwa68.com":[82,289],"pantieshub.net":[82,754],"pastelink.net":[82],"pelimeli.com":[82],"pinayflix.me":[82],"shemale6.com":[82,274,1068],"sharinghubs.com":[82],"smarttrend.xyz":[82],"panuvideo.com":[82,133,278,580,581],"pornforrelax.com":[83,281],"sexybabesart.com":[84],"favefreeporn.com":[84],"onlygayvideo.com":[84,93],"badjojo.com":[85],"repelis.net":[86],"deepbrid.com":[88,89],"xianzhenyuan.cn":[88],"k511.me":[88],"devdrive.cloud":[88],"allporncomic.com":[90,209],"3dhentai.club":[93],"allcelebs.club":[93],"animeidhentai.com":[93],"anusling.info":[93],"asianpornfilms.com":[93],"asianteenagefucking.com":[93],"banglachoti-story.com":[93],"bbw6.com":[93],"bestcam.tv":[93],"bestgrannies.com":[93],"bestjavporn.com":[93],"bigwank.com":[93],"bjhub.me":[93],"blackamateursnaked.com":[93],"bondagevalley.cc":[93],"bootyexpo.net":[93,213],"bustmonkey.com":[93],"bustyfats.com":[93],"chubbyelders.com":[93],"clicporn.com":[93],"criollasx.com":[93,752],"cutiecomics.com":[93],"daftsex.biz":[93,751],"domahatv.com":[93],"eroasmr.com":[93,442],"eroclips.org":[93],"eztvtorrent.co":[93],"famosas-desnudas.org":[93],"famousnipple.com":[93],"fattubevideos.net":[93],"fuxnxx.com":[93],"gayboystube.top":[93],"gelbooru.com":[93,298],"ggbases.com":[93],"glavmatures.com":[93],"greensmut.com":[93],"hcbdsm.com":[93],"hentai-hot.com":[93],"hentai-ia.com":[93,274],"hentairead.com":[93],"indianxxx.us":[93],"ingyenszexvideok.hu":[93],"japteenx.com":[93],"jav380.com":[93],"javhun.com":[93,274],"javjavhd.com":[93],"javpan.net":[93],"jotea.cl":[93],"justsexpictures.com":[93],"lewdweb.net":[93],"mamochki.info":[93],"mangaforfree.com":[93,300],"manhwahentai.me":[93],"maxjizztube.com":[93],"meetdownload.com":[93],"mespornogratis.com":[93],"milftoon.xxx":[93],"mobileporn.cam":[93],"mommy-pussy.com":[93],"mydesibaba.com":[93],"mygalls.com":[93],"nsfwalbum.com":[93],"nudemomshots.com":[93],"nyaatorrent.com":[93],"phim85.com":[93],"picspornamateur.com":[93],"porn3dx.com":[93],"porndude.tv":[93],"porngun.net":[93],"pornhex.com":[93],"pornissimo.org":[93,143],"porntin.com":[93,298],"porntv.us":[93],"pornvibe.org":[93],"ramdomlives.com":[93],"rusteensex.com":[93],"sesso-escort.com":[93],"sexoverdose.com":[93],"sheeshfans.com":[93],"simply-hentai.com":[93],"skinnyhq.com":[93],"somulhergostosa.com":[93],"subdivx.com":[93,203],"thefantazy.com":[93],"thothd.com":[93],"truyenvn.dev":[93],"tubepornnow.com":[93],"upicsz.com":[93],"videosputas.xxx":[93],"vipporns.com":[93],"x-videos.name":[93],"xxxhub.cc":[93],"xxxxselfie.com":[93],"youngbelle.net":[93],"freeshot.live":[93,274,676],"tyler-brown.com":[93,492],"sbchill.com":[94,110],"javleaked.com":[94],"dorkly.com":[95],"gentlemansgazette.com":[95,388],"skinnyms.com":[95,388],"thehappierhomemaker.com":[95,388],"yoima2.hatenablog.com":[96],"paste-drop.com":[97,632,633],"usersdrive.com":[97,178,679,680,694,895,896,897,898,899,900,901,902,903,904,905],"vik1ngfile.site":[97,194,694,737,889,895,896,897,898,899,900,901,902,903,904,905],"manhwaclub.net":[97,300,760],"kaa.lt":[97,241,746,773,774,775,776,777,778],"apps2app.com":[97,800],"net11.cc":[97,412,631,801,802,803,804],"worldaide.fr":[98],"kino-zeit.de":[99],"hblinks.pro":[100,110],"ghscanner.com":[101,318],"theusaposts.com":[101],"globlenews.in":[101],"mathsspot.com":[101],"snapwordz.com":[101,392],"custommapposter.com":[101],"zippyshare.day":[101],"carbuzz.com":[101,343,524],"hotcars.com":[101,524,1032],"polygon.com":[101,343,524],"thegamer.com":[101,325,342,343,524,1032],"thesportster.com":[101,127,524],"play.starsites.fun":[101],"forum.thresholdx.net":[101],"howtoconcepts.com":[101],"mixrootmods.com":[101],"ridvanmau.com":[102],"minutolivre.com":[102],"svapo.it":[102],"notiziemusica.it":[102],"hdmotori.it":[103],"zpaste.net":[104,123,274,290,694,895,896,897,898,899,900,901,902,903,904,905],"seeitworks.com":[105],"gawbne.com":[106],"satcesc.com":[107,309],"apfelpatient.de":[107],"hdgay.net":[108],"sportsonline.si":[109,668],"forgepattern.net":[109,194],"kinoking.cc":[110,274,766],"speedtest.net":[111],"livingstondaily.com":[111,341],"bowfile.com":[112,154,180,295,510,511,512,513,694,895,896,897,898,899,900,901,902,903,904,905],"karaokegratis.com.ar":[112],"rinconpsicologia.com":[112,309],"sempredirebanzai.it":[112],"filmex.to":[112],"tradingref.com":[112,412],"lnk.news":[113,114,115],"easylinkref.com":[114],"frkn64modding.com":[116],"hdbraze.com":[118],"acutetube.net":[119],"curto.win":[120,153],"studybullet.com":[121,309,518],"acienciasgalilei.com":[124],"kjanime.net":[125],"klartext-ne.de":[126],"laurasia.info":[126],"mmo69.com":[126],"ysokuhou.blog.jp":[126],"valuable.hatenablog.com":[126],"gaget.hatenablog.com":[126],"lib.hatenablog.com":[126],"godtube.com":[127,337],"epicstream.com":[127],"selfhacked.com":[127,388],"ocregister.com":[128,1088],"redlandsdailyfacts.com":[128,1088],"saratogian.com":[128,1088],"tampabay.com":[128],"trentonian.com":[128,1088],"dailydemocrat.com":[128,1088],"orovillemr.com":[128,1088],"redbluffdailynews.com":[128,1088],"yrtourguide.com":[129,694,822,876,877],"richhioon.eu":[130],"player.hdgay.net":[130],"tvnet.lv":[131],"benzinpreis.de":[131,667],"sssam.com":[132],"downloadcursos.top":[133],"cardiagn.com":[133,320],"electomania.es":[133],"moddedguru.com":[133],"apkmagic.com.ar":[133,168],"7xm.xyz":[133,582],"omeuemprego.online":[134],"andiim3.com":[135],"freeshib.biz":[136,549],"bitzite.com":[136,174,213,309,565,656,862,863,864,865,866],"googleapis.com.de":[138],"freegamescasual.com":[139],"camvideos.org":[141,142],"sexcams-24.com":[143,165],"tuotromedico.com":[144],"phoneswiki.com":[144],"25yearslatersite.com":[144],"bisceglielive.it":[145],"contractpharma.com":[146],"happi.com":[146],"mpo-mag.com":[146],"printedelectronicsnow.com":[146],"savevideo.me":[147],"wcoanimedub.tv":[148],"ohorse.com":[149],"dotabuff.com":[150],"clamor.pl":[150],"govtportal.org":[150],"savego.org":[150,861],"s0ft4pc.com":[151,228],"globalssh.net":[152],"cheatglobal.com":[152],"larvelfaucet.com":[152,193,456],"addonbiz.com":[152],"hiphopa.net":[154,274,295,309],"sms-receive.net":[155],"smallseotools.com":[156,157],"comnuan.com":[158],"donk69.com":[159],"viralharami.com":[160,747],"juneauharborwebcam.com":[161],"portmiamiwebcam.com":[161],"macwelt.de":[162,269,327,336,1030],"geo.de":[162,233],"animesexclip.com":[163,164],"daddyfuckmovies.com":[163,164],"pornjapanesesex.com":[163,164],"retrosexfilms.com":[163,164],"xhamster-art.com":[163,164],"xxxvideo.asia":[163,164],"xxxyoungtv.com":[163,164],"love4porn.com":[165,490],"shush.se":[167],"taming.io":[168],"globfone.com":[168],"terabox.fun":[169,839,840],"thuglink.com":[170],"voipreview.org":[170],"file.magiclen.org":[171],"pogo.com":[173],"ladepeche.fr":[174],"claimbits.io":[175],"legionpeliculas.org":[176,177],"5moviess.com":[180],"7starmv.com":[180],"9anime.pe":[180],"imagelovers.com":[180,192,399,400],"mp3fusion.net":[180,288],"myflixertv.to":[180,286],"naijachoice.com.ng":[180],"radamel.icu":[180],"tvpclive.com":[180,274],"uptomega.net":[180,293],"vadbam.net":[180],"vidspeed.cc":[180],"xoxocomic.com":[180],"xsportbox.com":[180],"zoechip.cc":[180],"faucet.ovh":[181],"mashtips.com":[182,388],"nxbrew.net":[183,315],"fitnessholic.net":[185,309],"trickms.com":[185],"barchart.com":[186,388],"tagblatt.ch":[187],"gamershit.altervista.org":[188],"senpa.io":[188],"duden.de":[189],"ratemyteachers.com":[190],"uyduportal.net":[191],"rosefile.net":[191],"ab.nanacdn.com":[192,397,398,399,400],"vidlii.com":[193,230,252],"checkfiletype.com":[193],"afasiaarchzine.com":[193],"pcso-lottoresults.com":[193],"hornpot.net":[194,735,736],"ninguno.cc":[194,734,736],"beautypageants.indiatimes.com":[195],"0rechner.de":[196],"uptostream.com":[198],"citynow.it":[199],"filesharing.io":[200],"closermag.fr":[202],"mitele.es":[204],"telecinco.es":[204],"lne.es":[205,756],"diaridegirona.cat":[206,756],"diariodemallorca.es":[206,756],"seireshd.com":[207],"puhutv.com":[208],"iporntv.net":[210],"voyageforum.com":[211],"juba-get.com":[212],"alternativa104.net":[213],"examscisco.com":[213],"mscdroidlabs.es":[213,309],"ultimate-catch.eu":[221,309],"yepi.com":[222],"creditcardgenerator.com":[223],"sexo5k.com":[224],"coolporno.net":[225],"handypornos.net":[225],"hardcorelesbian.xyz":[225],"lesbianvideotube.com":[225],"ear-phone-review.com":[226],"listatv.pl":[226],"coin-profits.xyz":[226,309],"imagenpic.com":[227],"allusione.org":[229],"cyberstumble.com":[229],"12thman.com":[230],"bceagles.com":[230],"bgsufalcons.com":[230],"dbupatriots.com":[230],"friars.com":[230],"goarmywestpoint.com":[230],"gobobcats.com":[230],"gocards.com":[230],"gotigersgo.com":[230],"gowyo.com":[230],"gwusports.com":[230],"lsusports.net":[230],"nkunorse.com":[230],"tulsahurricane.com":[230],"uncwsports.com":[230],"unlvrebels.com":[230],"utepathletics.com":[230],"wkusports.com":[230],"bubraves.com":[230],"pirateblue.org":[230],"tribeathletics.com":[230],"godrakebulldogs.net":[230],"goislanders.com":[230],"rollrivers.com":[230],"uncpbraves.com":[230],"columbiacougars.com":[230],"roadrunnersathletics.com":[230],"gobearcats.com":[230],"rolltide.com":[230],"uclabruins.com":[230],"cuse.com":[230],"k-statesports.com":[230],"theacc.com":[230],"moneyhouse.ch":[231],"bgmiesports.in":[231],"relampagomovies.com":[231,274,424,429],"bchtechnologies.com":[232],"flatai.org":[232],"wetter.de":[234],"toggo.de":[235,662],"spinbot.com":[237],"thelanb.com":[238],"photovoltaikforum.com":[240],"robot-forum.com":[240],"animeflv.net":[241],"mtlurb.com":[242],"bedavahesap.org":[243],"dailyrevs.com":[243],"missavtv.com":[243,276,426],"pngs.gg":[243],"meteolive.it":[243],"origami.me":[243],"call4cloud.nl":[244],"truyenaudiocv.net":[245],"gazetalubuska.pl":[246],"strefaagro.pl":[246,338],"ministryofsolutions.com":[247],"garaveli.de":[247],"allindiaroundup.com":[248],"1shortlink.com":[249],"thepoorcoder.com":[250],"u-s-news.com":[251],"iammagnus.com":[252],"cdn77.org":[253],"ujszo.com":[254],"palermotoday.it":[255],"arezzonotizie.it":[255,481],"bresciatoday.it":[255,481],"genovatoday.it":[255,481],"milanotoday.it":[255,481],"novaratoday.it":[255,481],"perugiatoday.it":[255,481],"reggiotoday.it":[255,481],"recipahi.com":[256,587,588,607],"marketbeat.com":[260],"worldtravelling.com":[261],"tutcourse.com":[262],"replica-watch.info":[262],"programmiedovetrovarli.it":[263],"biopills.net":[263],"newsinlevels.com":[265,358,1048,1049,1050,1051,1052,1053],"gudangfirmwere.com":[266],"torresette.news":[267],"hdhub4u.fail":[268],"4players.de":[269],"abseits-ka.de":[269],"antenne.de":[269],"aussenwirtschaftslupe.de":[269],"babyclub.de":[269],"bikerszene.de":[269],"blackd.de":[269],"da-imnetz.de":[269],"einfachschoen.me":[269],"finanztreff.de":[269],"formel1.de":[269,270,339],"freenet.de":[269],"futurezone.de":[269],"gamepro.de":[269],"gipfelbuch.ch":[269],"gruenderlexikon.de":[269],"hardwareluxx.de":[269],"hartziv.org":[269],"haus-garten-test.de":[269],"kochbar.de":[269],"kurierverlag.de":[269,358],"lampertheimer-zeitung.de":[269],"lifeline.de":[269],"linux-magazin.de":[269],"mail.de":[269],"medisite.fr":[269],"messen.de":[269,270],"metalflirt.de":[269],"motorsport-total.com":[269,339],"news.at":[269],"nn.de":[269],"playfront.de":[269],"psychic.de":[269,425],"rimondo.com":[269],"rp-online.de":[269],"rtv.de":[269],"schwarzwaelder-bote.de":[269],"sixx.de":[269],"stuttgarter-nachrichten.de":[269],"techstage.de":[269],"teltarif.de":[269,270,271],"virtualnights.com":[269],"webfail.com":[269],"weihnachten.me":[269],"wetterauer-zeitung.de":[269,358],"wiesbadener-tagblatt.de":[269],"winfuture.de":[269,347,348,358,364,650,1048,1049,1050,1051,1052,1053],"wolfenbuetteler-zeitung.de":[269],"woman.at":[269],"wp.de":[269],"zeit.de":[269],"telexplorer.com.ar":[272],"letocard.fr":[273],"meilleurpronostic.fr":[273],"populist.press":[273],"republicbrief.com":[273],"protrumpnews.com":[273],"4chanarchives.com":[274],"9xmovies.koeln":[274],"aiblog.tv":[274,300],"asianclipdedhd.net":[274],"bestporncomix.com":[274],"blackcockchurch.org":[274],"blizzpaste.com":[274],"cuevana3.fan":[274],"datawav.club":[274,298],"dofusports.xyz":[274],"dragontranslation.com":[274,516],"elrefugiodelpirata.com":[274],"fapptime.com":[274],"filmesonlinex.org":[274],"girlscanner.org":[274],"gosbagotui.com":[274,298,413],"hdsaprevodom.com":[274],"hentais.tube":[274,468],"hoodsite.com":[274],"hornylips.com":[274],"imgtraffic.com":[274],"iwatchfriendsonline.net":[274,610],"javleak.com":[274],"javsex.to":[274],"justfullporn.net":[274],"meusanimes.net":[274],"myeasymusic.ir":[274],"mzansifun.com":[274],"notformembersonly.com":[274,507],"onepiece-mangaonline.com":[274],"pagalworld.cc":[274],"pinkueiga.net":[274],"pirateiro.com":[274],"pmvzone.com":[274],"pubfilmz.com":[274],"rockdilla.com":[274],"sgpics.net":[274,300],"superfastrelease.xyz":[274,764,765],"teamos.xyz":[274],"thebussybandit.com":[274],"thelastdisaster.vip":[274],"topdrama.net":[274],"torrage.info":[274],"tpb-proxy.xyz":[274],"turbovid.me":[274],"watchbrooklynnine-nine.com":[274],"watchf1full.com":[274,293],"watchmmafull.com":[274],"yumeost.net":[274,309],"pornblade.com":[275,283],"x-fetish.tube":[275,298],"frauporno.com":[276],"javsunday.com":[276,416],"pornborne.com":[276],"tunemovie.fun":[279],"18teen-tube.com":[280],"vidspeeds.com":[286,289],"appvn.com":[287],"hdzone.org":[287],"la123movies.org":[287,289],"megashare-website.com":[287],"allosoccer.com":[288],"katmoviehd4.com":[288],"kingdomfiles.com":[288],"linksly.co":[288],"moviedekho.in":[288],"mp3juices.su":[288],"pelispoptv.com":[288],"stopstreamtv.net":[288],"totallyfuzzy.net":[288],"aagmaal.com":[289,306],"cydiasources.net":[289],"fakedetail.com":[289],"seriezloaded.com.ng":[289,292],"comandotorrentshds.org":[290],"hostxy.com":[290],"naijahits.com":[290],"nbch.com.ar":[290],"pregledaj.net":[290],"thekingavatar.com":[290],"vdtgr.com":[290],"vidomo.xyz":[290],"gplinks.co":[291],"10hitmovies.com":[293],"cataz.stream":[293],"ebook-hunter.org":[293],"gidplayer.online":[293],"giize.com":[293],"lato.sx":[293],"likemanga.ink":[293,417],"nmac.to":[293],"snowmtl.ru":[293],"storynavigation.com":[293],"theflixertv.to":[293,303],"vidora.stream":[293,303],"vidzy.org":[293],"watch.ug":[293],"watch32.sx":[293],"watchug.to":[293],"zorroplay.xyz":[293,1104],"animesonlinecc.us":[293,707,708,709,710],"animesup.info":[293,707,708,709,710],"flyanimes.cloud":[293,707,708,709,710],"ev01.to":[294],"minoplres.xyz":[294],"topcinema.cam":[294],"vidnest.live":[294,738,739,740,741,742],"bitfly.io":[296],"file4go.net":[297],"anizm.net":[298],"bos21.site":[298],"momon-ga.la":[298],"play.playkrx18.site":[298],"popjav.in":[298],"rule34.xyz":[298],"teenager365.to":[298],"thefappeningblog.com":[298],"x-x-x.video":[298,417,755],"kungfutv.net":[299],"fuckflix.click":[300],"rawdex.top":[300],"niyaniya.moe":[301],"s2dfree.to":[302],"123animes.ru":[303],"rcostation.xyz":[303,796],"zoechip.gg":[303],"kaamuu.cfd":[304],"carnewz.site":[305],"calgaryherald.com":[307,334,348,350,377,916,1027],"calgarysun.com":[307,334,348,350,377,916,1027],"canada.com":[307,334,348,350,377,916],"financialpost.com":[307,334,348,350,377,916,1027],"leaderpost.com":[307,334,348,350,377,916],"ontariofarmer.com":[307,334,348,350,377,916],"thewhig.com":[307,334,348,350,377],"torontosun.com":[307,327,334,348,350,368,377,916,1027],"giff.cloud":[307],"freegames44.com":[308],"skat-karten.de":[308],"the1security.com":[308],"yoima.hatenadiary.com":[308],"aboedman.com":[309],"adminreboot.com":[309],"adnan-tech.com":[309],"alliptvs.com":[309],"anime7.download":[309,485],"animetwixtor.com":[309],"anodee.com":[309],"askcerebrum.com":[309],"autocadcommand.com":[309],"ayuka.link":[309],"bandstand.ph":[309],"beisbolinvernal.com":[309],"bif24.pl":[309],"bitview.cloud":[309],"brevi.eu":[309],"bright-b.com":[309],"bsmaurya.com":[309],"businesstrend.jp":[309],"claydscap.com":[309],"codeastro.com":[309],"codemystery.com":[309],"cola16.app":[309],"constructionmethodology.com":[309],"crackthemes.com":[309],"cricket12.com":[309],"cwc.utah.gov":[309],"davewigstone.com":[309],"demonyslowianskie.pl":[309],"deutschpersischtv.com":[309],"diencobacninh.com":[309],"donlego.com":[309],"downloadtanku.org":[309],"dredyson.com":[309],"dvd-flix.com":[309,514],"editions-actu.org":[309],"egram.com.ng":[309],"einewelteinezukunft.de":[309],"ferdroid.net":[309],"fibwatch.store":[309],"forex-yours.com":[309],"foxaholic.com":[309],"freemockups.org":[309],"freeoseocheck.com":[309],"freewoodworking.ca":[309],"friedrichshainblog.de":[309],"fx-22.com":[309],"giuseppegravante.com":[309],"gokushiteki.com":[309],"grafikos.cz":[309],"gurbetseli.net":[309],"hbnews24.com":[309],"hipsteralcolico.altervista.org":[309],"howtoblogformoney.net":[309],"infrafandub.com":[309],"inprogrammer.com":[309],"interculturalita.it":[309],"italiadascoprire.net":[309],"khabardinbhar.net":[309],"kits4beats.com":[309],"lacrima.jp":[309],"law101.org.za":[309],"lawyercontact.us":[309],"lebois-racing.com":[309],"letrasgratis.com.ar":[309],"marimo-info.net":[309],"mastakongo.info":[309],"mdn.lol":[309,566,847,848,849],"midis.com.ar":[309],"minecraftwild.com":[309],"mmfenix.com":[309],"motofan-r.com":[309],"mundovideoshd.com":[309],"murtonroofing.com":[309],"my-ford-focus.de":[309],"myicloud.info":[309],"negative.tboys.ro":[309],"news-geinou100.com":[309],"nghetruyenma.net":[309],"nichetechy.com":[309],"notesformsc.org":[309],"noteshacker.com":[309],"novelsparadise.site":[309],"ntucgm.com":[309],"nyangames.altervista.org":[309],"ofwork.net":[309],"onestringlab.com":[309],"orenoraresne.com":[309],"pepar.net":[309],"piratemods.com":[309],"plc4free.com":[309],"pliroforiki-edu.gr":[309],"pricemint.in":[309],"promiblogs.de":[309],"pupuweb.com":[309],"seogroup.bookmarking.info":[309],"sukuyou.com":[309],"swietaslowianskie.pl":[309],"techlog.ta-yan.ai":[309],"telephone-soudan.com":[309,312],"tespedia.com":[309],"turkishseriestv.net":[309],"uiuxsource.com":[309],"underground.tboys.ro":[309],"videosgays.net":[309],"virabux.com":[309],"warcok.xyz":[309],"welcometojapan.jp":[309],"wikipooster.com":[309],"xn--kckzb2722b.com":[309],"ycongnghe.com":[309,321,322],"youlife24.com":[309],"yumekomik.com":[309],"zien.pl":[309],"zyromod.com":[309],"link1s.com":[309],"vipotv.com":[310],"manhuaga.com":[311],"ragnarokscanlation.opchapters.com":[313,711],"hispajav.com":[314,417],"client.pylexnodes.net":[316],"listar-mc.net":[316],"appsbull.com":[316,565,866,867,868],"maqal360.com":[316,565,866,867,868,869,870,871,872],"fcsnew.net":[317],"vip-box.app":[318],"mobilanyheter.net":[319],"ariversegl.com":[321,322],"basketballbuzz.ca":[323],"dribbblegraphics.com":[323],"jnews5.com":[324],"forums.hfboards.com":[325,327],"nationalreview.com":[325,327,1032],"pwinsider.com":[325,327,1033],"thenerdstash.com":[325,327,388,389],"webmail.wiki":[325],"pcworld.com":[326,336,1027],"agrodigital.com":[327],"briefeguru.de":[327,1032],"dailyvoice.com":[327,1032],"eldiariony.com":[327],"miamiherald.com":[327,330],"nsjonline.com":[327,1032],"patheos.com":[327],"pep.ph":[327,363],"reelmama.com":[327],"sidereel.com":[327,1027,1032],"stacysrandomthoughts.com":[327,1032],"theflowspace.com":[327],"timesofisrael.com":[327],"usmagazine.com":[327],"wcnc.com":[327,335,1027,1030],"woojr.com":[327],"wsj.com":[328],"foxnews.com":[329,331,332,346,1025,1028,1031,1034,1035,1036,1037,1038,1039],"thehealthy.com":[329,337,1025,1027],"bradenton.com":[330],"heraldsun.com":[330],"islandpacket.com":[330],"mcclatchydc.com":[330],"modbee.com":[330],"sacbee.com":[330,1026],"thestate.com":[330],"lehighvalleylive.com":[333,1027,1030,1032],"beautyriot.com":[333],"channel3000.com":[333],"kxly.com":[333],"cnyhomepage.com":[335],"cw23.com":[335],"everythinglubbock.com":[335],"fox23albany.com":[335],"keloland.com":[335],"kfor.com":[335],"khon2.com":[335],"khou.com":[335,1027,1030],"king5.com":[335,1027,1030],"klfy.com":[335],"mychamplainvalley.com":[335],"myfox8.com":[335],"mywabashvalley.com":[335],"phl17.com":[335],"pix11.com":[335],"siouxlandproud.com":[335],"thv11.com":[335,1027],"tristatehomepage.com":[335],"valleycentral.com":[335],"virginiafirst.com":[335],"wcia.com":[335],"wfmynews2.com":[335,1027,1030],"whnt.com":[335],"wnep.com":[335,1027,1030],"yourcentralvalley.com":[335],"lifeaudio.com":[337],"regiodom.pl":[338],"shownews.pl":[338],"cracked.com":[340],"aberdeennews.com":[341],"blueridgenow.com":[341],"cantonrep.com":[341],"chieftain.com":[341],"cincinnati.com":[341],"cjonline.com":[341],"commercialappeal.com":[341],"courier-journal.com":[341],"courierpress.com":[341],"dailycomet.com":[341],"delawareonline.com":[341],"desertsun.com":[341],"hattiesburgamerican.com":[341],"jconline.com":[341],"lubbockonline.com":[341],"montgomeryadvertiser.com":[341],"palmbeachdailynews.com":[341],"pekintimes.com":[341],"pnj.com":[341],"poughkeepsiejournal.com":[341],"progress-index.com":[341],"recordnet.com":[341],"salina.com":[341],"shelbystar.com":[341],"tcpalm.com":[341],"visaliatimesdelta.com":[341],"zanesvilletimesrecorder.com":[341],"mtv.com":[343],"prydwen.gg":[343,344],"13wham.com":[345],"wpgh53.com":[345],"picrew.me":[347,348,1048,1049,1050,1051,1052,1053],"sportsrec.com":[347,1048,1049,1050,1051,1052,1053],"wfmz.com":[347,358,1048,1049,1050,1051,1052,1053],"gazetaprawna.pl":[347,358,1048,1049,1050,1051,1052,1053],"indiatimes.com":[347,355,358],"dailypaws.com":[348],"eatingwell.com":[348],"ew.com":[348],"investopedia.com":[348],"cuisineaz.com":[348,349,378],"deco.fr":[348,349,378],"tacoma4g.com":[348,349,350,379],"taycanforum.com":[348,349,350,379],"birminghamworld.uk":[348,368],"donegallive.ie":[348,368],"newcastleworld.com":[348,368],"shieldsgazette.com":[348,368],"totallysnookered.com":[348,368],"wigantoday.net":[348,368],"fitbook.de":[348,376],"petbook-magazine.com":[348,376],"decanter.com":[348,349,380],"fitandwell.com":[348,349,380],"marieclaire.com":[348,349,380],"techlearning.com":[348,349,380],"tvtechnology.com":[348,349,380],"hechosfizzle.com":[348,368],"tipsandtricksarab.com":[348,368],"tipsandtricksjapan.com":[348,368],"astrozop.com":[348],"bike-news.jp":[348,374],"gearjunkie.com":[348,349,374],"packhacker.com":[348,349,374],"theinertia.com":[348,349,374],"wyborcza.pl":[348,349,370],"astro-seek.com":[348,368],"canuckaudiomart.com":[348,369],"chloeting.com":[348,359],"euronews.com":[348,349,350,370],"fandom.com":[348,349,350,370,374,769,770,929,930,1067],"football-ukraine.com":[348],"gamebanana.com":[348,349,385],"gezondnu.nl":[348,368],"happyinshape.com":[348,368],"higherorlowergame.com":[348,373],"hollywoodlife.com":[348,367,533],"lettersolver.com":[348,358,369],"liveandletsfly.com":[348,368,1032],"lootlemon.com":[348,369],"natalie.mu":[348,358],"onemileatatime.com":[348,370],"pinterpoin.com":[348,368,369],"timeful.app":[348,371],"watchdocumentaries.com":[348,358,369,1048,1049,1050,1051,1052,1053],"whattomine.com":[348,370],"worldjournal.com":[348,349,358,372,1048,1049,1050,1051,1052,1053],"pickleballteamleagues.com":[348,362],"bosoxinjection.com":[348,361,375],"dawnofthedawg.com":[348,361,375],"dodgersway.com":[348,361,375],"motorcitybengals.com":[348,361,375],"musketfire.com":[348,361,375],"phinphanatic.com":[348,361,375],"ripcityproject.com":[348,361,375],"southsideshowdown.com":[348,361,375],"whodatdish.com":[348,361,375],"s10forum.com":[349,358],"saabcentral.com":[349,358,383],"sailnet.com":[349,358],"shercoforums.com":[349,358],"shotgunworld.com":[349,358],"smartevforum.com":[349,358],"snowmobileforum.com":[349,358],"snowmobileworld.com":[349,358],"sonataforums.com":[349,358],"speakev.com":[349,358],"specialstage.com":[349,358],"spyderchat.com":[349,358],"spydertalk.com":[349,358],"stromtrooper.com":[349,358],"survivalistboards.com":[349,358],"suzukicentral.com":[349,358],"emisorascolombianas.co":[350,381],"radio-espana.es":[350,381],"radio-korea.com":[350,381],"radio-maroc.org":[350,381],"radioindia.in":[350,381],"ev.io":[350],"gameknot.com":[350],"hometalk.com":[351],"hometalkpaid.com":[351],"upstyledaily.com":[351],"cumnockchronicle.com":[352],"dunfermlinepress.com":[352],"peeblesshirenews.com":[352],"scotlandrugbynews.com":[352],"theterrace.scot":[352],"essexlive.news":[353],"galwaybeo.ie":[353],"afropunk.com":[354],"essence.com":[354],"huffpost.com":[356,360,527],"forum.mobilism.me":[357],"kezdo5.hu":[357],"dropgame.jp":[357,358,1048,1049,1050,1051,1052,1053],"manta.com":[357,1048,1049,1050,1051,1052,1053],"tportal.hr":[357,1048,1049,1050,1051,1052,1053],"as-web.jp":[358,1048,1049,1050,1051,1052,1053],"curbsideclassic.com":[358,388],"driveteslacanada.ca":[358,388],"ev-times.com":[358,1048,1049,1050,1051,1052,1053],"hvac-talk.com":[358],"indianhealthyrecipes.com":[358,388],"jablickar.cz":[358,1048,1049,1050,1051,1052,1053],"kinmaweb.jp":[358,1048,1049,1050,1051,1052,1053],"kstp.com":[358,387],"kurashinista.jp":[358,1048,1049,1050,1051,1052,1053],"kyoteibiyori.com":[358,1048,1049,1050,1051,1052,1053],"lawyersgunsmoneyblog.com":[358],"mafab.hu":[358],"malaymail.com":[358,1048,1049,1050,1051,1052,1053],"minkou.jp":[358,1048,1049,1050,1051,1052,1053],"operawire.com":[358],"pptvhd36.com":[358,1048,1049,1050,1051,1052,1053],"raetsel-hilfe.de":[358,1048,1049,1050,1051,1052,1053],"sankei.com":[358],"sotolover.com":[358],"transparentnevada.com":[358,1048,1049,1050,1051,1052,1053],"ufret.jp":[358,1048,1049,1050,1051,1052,1053],"wanderworthy.com":[358,387],"wdwnt.jp":[358,387],"wetteronline.de":[358],"2chblog.jp":[358,1048,1049,1050,1051,1052,1053],"2monkeys.jp":[358,1048,1049,1050,1051,1052,1053],"blog.jp":[358,1048,1049,1050,1051,1052,1053],"blogo.jp":[358,1048,1049,1050,1051,1052,1053],"doorblog.jp":[358,1048,1049,1050,1051,1052,1053],"golog.jp":[358,1048,1049,1050,1051,1052,1053],"gamejksokuhou.com":[358,1048,1049,1050,1051,1052,1053],"ikarishintou.com":[358,1048,1049,1050,1051,1052,1053],"jyoseisama.com":[358,1048,1049,1050,1051,1052,1053],"kirarafan.com":[358,1048,1049,1050,1051,1052,1053],"nmb48-mtm.com":[358,1048,1049,1050,1051,1052,1053],"npb-news.com":[358,1048,1049,1050,1051,1052,1053],"ocsoku.com":[358,1048,1049,1050,1051,1052,1053],"ske48matome.net":[358,1048,1049,1050,1051,1052,1053],"sukattojapan.com":[358,1048,1049,1050,1051,1052,1053],"uwakich.com":[358,1048,1049,1050,1051,1052,1053],"vault76.info":[358,1048,1049,1050,1051,1052,1053],"gardeninthekitchen.com":[358,388],"thecookierookie.com":[358,388],"tutti-dolci.com":[358,388],"24rhein.de":[358],"mangfall24.de":[358],"mannheim24.de":[358],"news.bayern":[358],"sauerlandkurier.de":[358],"123easy4me.com":[358],"125ccsportsbikes.com":[358],"1911talk.com":[358],"2-seriesforum.com":[358],"460ford.com":[358],"959panigale.net":[358],"992forum.com":[358],"airsoftsociety.com":[358],"alfaowner.com":[358],"allfordmustangs.com":[358],"ar15forums.com":[358],"arizonagunowners.com":[358],"atvdragracers.com":[358],"avengerforumz.com":[358],"b15u.com":[358],"babybmw.net":[358],"bcaquaria.com":[358],"beaglesunlimited.com":[358],"bimmerfest.com":[358],"bimmerwerkz.com":[358],"brightdropforum.com":[358],"burgmanusa.com":[358],"c10trucks.com":[358],"californiaevforum.com":[358],"canadianmoneyforum.com":[358],"canamspyderforums.com":[358],"carnivalforums.com":[358],"catfish1.com":[358],"cayenneforums.com":[358],"celicasupra.com":[358],"cfmotoforums.com":[358],"challengerforumz.com":[358],"chargerforumz.com":[358],"chevymalibuforum.com":[358],"civic11forum.com":[358],"cl500forum.com":[358],"clubroadster.net":[358],"clubrsx.com":[358],"clubwrx.net":[358],"coloradofans.com":[358],"corral.net":[358],"crosstourownersclub.com":[358],"crownforums.com":[358],"crvownersclub.com":[358],"cx30talk.com":[358],"cx70forum.com":[358],"diabetesforum.com":[358],"diecastcrazy.com":[358],"ducatimonster.org":[358],"duckhuntingchat.com":[358],"ebikerforums.com":[358],"elantrasport.com":[358],"electriciantalk.com":[358],"evotuners.net":[358],"ex-500.com":[358],"f150ecoboost.net":[358],"f800riders.org":[358],"ferrari296forum.com":[358],"ffcars.com":[358],"fiskerbuzz.com":[358],"focaljet.com":[358],"focusfanatics.com":[358],"focusst.org":[358],"focusstoc.com":[358],"fordforums.com":[358],"forteturbo.org":[358],"fullsizebronco.com":[358],"gen3insight.com":[358],"ghibliforum.com":[358],"goldenretrieverforum.com":[358],"goldwingfacts.com":[358],"goldwingowners.com":[358],"gromforum.com":[358],"gunboards.com":[358],"gunhub.com":[358],"hardcoresledder.com":[358],"harley-davidsonforums.com":[358],"hedgehogcentral.com":[358],"hemitruckclub.com":[358],"hobbytalk.com":[358],"hockeyforum.com":[358],"hometheatershack.com":[358],"hondacb1000r.com":[358],"hondagrom.net":[358],"hondanxriders.com":[358],"hondarebelforum.com":[358],"hrvforum.com":[358],"ilovemycockapoo.com":[358],"infinitijxforum.com":[358],"infinitiqx60.org":[358],"insterevforum.com":[358],"ioniqforum.com":[358],"jaguarforum.com":[358],"jdfanatics.com":[358],"jeepevforum.com":[358],"kandiforums.com":[358],"kawiforums.com":[358],"kiatellurideforums.com":[358],"krxforum.com":[358],"lamborghini-talk.com":[358],"landroverevforum.com":[358],"lumberjocks.com":[358],"lynkcoforum.com":[358],"m1000xrforum.com":[358],"macanforum.com":[358],"majestyusa.com":[358],"maverickforums.net":[358],"mazda3forums.com":[358],"mr2oc.com":[358],"mybikeforums.com":[358],"mylawnmowerforum.com":[358],"mytreg.com":[358],"nagca.com":[358],"niocarclub.com":[358],"nissanforums.com":[358],"nissankicksforum.com":[358],"nitroforumz.com":[358],"nv200forum.com":[358],"ohiosportsman.com":[358],"paintballforum.com":[358],"panameraforum.com":[358],"panamericaforums.com":[358],"passatworld.com":[358],"pelotonforum.com":[358],"performanceboats.com":[358],"pickleballertalk.com":[358],"planet4x4.net":[358],"plumbingzone.com":[358],"promasterforum.com":[358],"prophecyowners.com":[358],"r1200gs.info":[358],"r125forum.com":[358],"ram1500diesel.com":[358],"ramchargercentral.com":[358],"raptorforum.com":[358],"rinconriders.com":[358],"roguesportforum.com":[358],"routerforums.com":[358],"runeriders.com":[358],"tennspeed.net":[358],"terrainforum.com":[358],"teslabottalk.com":[358],"thedieselstop.com":[358],"thegoatspot.net":[358],"theprofilebrotherhood.com":[358],"tidalfish.com":[358],"tiguanevforum.com":[358],"titanxdforum.com":[358],"tlzone.net":[358],"toyotachrforum.com":[358],"triumphrat.net":[358],"ttora.com":[358],"volvoevforum.com":[358],"walkingstickforum.com":[358],"watchfreeks.com":[358],"workingfromhomeforum.com":[358],"xc40forum.com":[358],"xclassforums.com":[358],"xr150lforum.com":[358],"yariscrossclub.com":[358],"yoursciontc.com":[358],"zx-10r.net":[358],"zx4rforum.com":[358],"neowin.net":[361,365,366],"slobodnadalmacija.hr":[363,1048,1049,1050,1051,1052,1053],"jakdojade.pl":[382],"newsweek.pl":[382],"blogmura.com":[383,1048,1049,1050,1051,1052,1053],"deckshop.pro":[383],"dic.pixiv.net":[383],"myforecast.com":[383],"smithsonianmag.com":[383,677,678],"thefreebieguy.com":[383,1048,1049,1050,1051,1052,1053],"weatherwx.com":[384],"rome2rio.com":[386],"101planners.com":[387],"10fragrances.com":[387],"123homeschool4me.com":[387],"2sistersrecipes.com":[387],"365daysofbakingandmore.com":[387],"3boysandadog.com":[387],"3dinosaurs.com":[387],"40plusstyle.com":[387],"4filming.com":[387],"4pics1-word.com":[387],"eandpcrochet.com":[387],"easydinnerrecipes.com":[387],"easyhomemaderecipes.ca":[387],"easylowsodiumrecipes.com":[387],"eatingwithzion.com":[387],"eatliverun.com":[387],"eatplayshae.com":[387],"ecoconsumerguide.com":[387],"ecstatichappiness.com":[387],"edelwyn.com":[387],"elmundoeats.es":[387],"emilyaclark.com":[387],"emojikeyboard.io":[387],"engineeryourfinances.com":[387],"enginepatrol.com":[387],"entertainingdiva.com":[387],"entirelyelizabeth.com":[387],"entoin.com":[387],"epawaweather.com":[387],"equippinggodlywomen.com":[387],"erinliveswhole.com":[387],"erynwhalenonline.com":[387],"eurasiareview.com":[387],"eurocheapo.com":[387],"everydayannie.com":[387],"everywherewithclaire.com":[387],"extraordinarychaos.com":[387],"jaylynnlittle.com":[387],"jeanelleats.com":[387],"jeep392.com":[387],"jenhdao.com":[387],"jenniferallwoodhome.com":[387],"jenontherun.com":[387],"jenwoodhouse.com":[387],"jetdrift.com":[387],"jetsetchristina.com":[387],"jigcraft.com":[387],"jillbjarvis.com":[387],"journalbuddies.com":[387],"joybauer.com":[387],"joyfulmesses.com":[387],"joyfulmommaskitchen.com":[387],"juliapacheco.com":[387],"juliemarieeats.com":[387],"jumbleanswer.com":[387],"junkyardmob.com":[387],"justsotasty.com":[387],"jz-eats.com":[387],"katerinafaith.com":[387],"kathleenscravings.com":[387],"kellyelko.com":[387],"kellyleighcreates.com":[387],"kelseysfoodreviews.com":[387],"keynotesupport.com":[387],"keystoneforums.com":[387],"kindergartenworksheetsandgames.com":[387],"kitchenathoskins.com":[387],"kitchendivas.com":[387],"kneadsomesweets.com":[387],"ladysavings.com":[387],"lakelandmom.com":[387],"laneandgreyfare.com":[387],"lastwar.wiki":[387],"laurelberninteriors.com":[387,727,728,729,1093,1094,1095],"laurenfromscratch.com":[387],"lavieongrand.com":[387],"laylita.com":[387],"leaguefeed.net":[387],"leaguetips.gg":[387],"learnaboutnature.com":[387],"letterboxedanswers.com":[387],"lifecurrentsblog.com":[387],"lifeinourcorner.com":[387],"lifemeasure.com":[387],"lifeovercs.com":[387],"lifepathdoc.com":[387],"liftbigeatbig.com":[387],"lilaloa.com":[387],"lilyloutay.com":[387],"lindsaypleskot.com":[387],"linuxsimply.com":[387],"littleferrarokitchen.com":[387],"littlehousebigalaska.com":[387],"livecrafteat.com":[387],"livelovefruit.com":[387],"livinghealthywithchocolate.com":[387],"livingonadime.com":[387],"lollyjane.com":[387],"lorcana.gg":[387],"loveourreallife.com":[387],"low-offset.com":[387],"lowcarbinspirations.com":[387],"luciddreamsociety.com":[387],"lydioutloud.com":[387],"nailsalonsnearme.com":[387],"nanascraftyhome.com":[387],"natashaskitchen.com":[387],"nationalparksmom.com":[387],"naturallysavvy.com":[387],"ncraoa.com":[387],"neighborfoodblog.com":[387],"nerdsandscoundrels.com":[387],"newlywoodwards.com":[387],"nextlevelgents.com":[387],"ninersdaily.com":[387],"noracooks.com":[387],"noshingwiththenolands.com":[387],"nourishingjoy.com":[387],"novelgames.com":[387,555,556,923],"nursefern.com":[387],"ofbatteranddough.com":[387],"officerassignments.com":[387],"officialgamerules.org":[387],"ohmy-creative.com":[387],"ohsimply.com":[387],"ohsospotless.com":[387],"ohthatsgood.com":[387],"oldhousecalling.com":[387],"oldhousesunder50k.com":[387],"oldhousetonewhome.net":[387],"olgasflavorfactory.com":[387],"oliveandmango.com":[387],"oliveyouwhole.com":[387],"on3.com":[387],"onehappydish.com":[387],"onelovelylife.com":[387],"onionringsandthings.com":[387],"onlygators.com":[387],"onsuttonplace.com":[387],"organisemyhouse.com":[387],"organizedisland.com":[387],"orgjunkie.com":[387],"outsidergaming.com":[387],"quickweeknightmeals.com":[387],"u-createcrafts.com":[387],"unclutteredsimplicity.com":[387],"unexpectedelegance.com":[387],"unoriginalmom.com":[387],"unrulygardening.com":[387],"upstateramblings.com":[387],"urbancowgirllife.com":[387],"usadventurer.com":[387],"veganderlust.com":[387],"veganricha.com":[387],"vegasfoodandfun.com":[387],"vettemod.com":[387],"viewalongtheway.com":[387],"visatraveler.com":[387],"visualfractions.com":[387],"vlhhealth.com":[387],"voronoiapp.com":[387],"voyagela.com":[387],"voyageraleigh.com":[387],"vtcoa.com":[387],"wallflowerkitchen.com":[387],"wandercooks.com":[387],"watertemp.org":[387],"wdio.com":[387],"webbikeworld.com":[387],"weddingpioneer.com":[387],"weldingmastermind.com":[387],"welovecatsandkittens.com":[387],"whatdresscodeblog.com":[387],"whatmollymade.com":[387],"whatsgabycooking.com":[387],"whatsinthepan.com":[387],"whippeditup.com":[387],"whistleandivy.com":[387],"whiteonricecouple.com":[387],"whiteoutdata.com":[387],"wholekitchensink.com":[387],"wholenewmom.com":[387],"wholesomeyum.com":[387],"whycalculator.com":[387],"wichitabyeb.com":[387],"win10faq.com":[387],"winemakingtalk.com":[387],"winnieowners.com":[387],"womanscribbles.net":[387],"wondercrochet.blog":[387],"word-crossy.com":[387],"word-stacks.com":[387],"wordcookies.info":[387],"worddb.com":[387],"wordmaker.info":[387],"wordonlinetips.com":[387],"wordsaladanswers.com":[387],"worldofprintables.com":[387],"worldsalaries.com":[387],"wrestling-world.com":[387],"wutheringwaves.gg":[387],"yarnandchai.com":[387],"yarnutopia.com":[387],"yayforyarn.com":[387],"youbrewmytea.com":[387],"yourfreecareertest.com":[387],"youshouldgrow.com":[387],"yuzubakes.com":[387],"ac3filter.net":[388],"acedarspoon.com":[388],"acrochetedsimplicity.com":[388],"adamtheautomator.com":[388],"addictedtodates.com":[388],"addictedtovacation.com":[388],"adventuresofmel.com":[388],"aestheticsmilereconstruction.com":[388],"afarmgirlsdabbles.com":[388],"afrugalchick.com":[388],"agoudalife.com":[388],"airfryingfoodie.com":[388],"airoomplanner.com":[388],"aline-made.com":[388],"alisononfoot.com":[388],"allfortheboys.com":[388],"allthedifferences.com":[388],"allwritealright.com":[388],"alphamom.com":[388],"altdriver.com":[388],"amomsimpression.com":[388],"amybakesbread.com":[388],"andersonandgrant.com":[388],"angrybbq.com":[388],"anorcadianabroad.com":[388],"antique-bottles.net":[388],"apaigeofpositivity.com":[388],"apieceofrainbow.com":[388],"apieceoftravel.com":[388],"aquariustraveller.com":[388],"aquiltinglife.com":[388],"archtoolbox.com":[388],"areinventedmom.com":[388],"artbarblog.com":[388],"ashcroftfamilytable.com":[388],"ashevilletrails.com":[388],"asianacircus.com":[388],"asouthernsoul.com":[388],"aspdotnethelp.com":[388],"asprinklingofcayenne.com":[388],"astrostyle.com":[388],"astyleset.com":[388],"at4forum.com":[388],"atastykitchen.com":[388],"atthepicketfence.com":[388],"audreyslittlefarm.com":[388],"axleandchassis.com":[388],"babaganosh.org":[388],"backyarddigs.com":[388],"bahaiforums.com":[388],"bakedbyrachel.com":[388],"bakerbynature.com":[388],"baptistboard.com":[388],"barbarabakes.com":[388],"bargpt.app":[388],"barleyandbirch.com":[388],"barleyandsage.com":[388],"barrescueupdates.com":[388],"baseballrumors.me":[388],"basketballhistory.org":[388],"bballrumors.com":[388],"beautifulwithbrains.com":[388],"beautyofbirds.com":[388],"becoming.is":[388],"becomingunbusy.com":[388],"beerintheevening.com":[388],"beeyondcereal.com":[388],"bellacococrochet.com":[388],"beneathmyheart.net":[388],"berlyskitchen.com":[388],"bestofmachinery.com":[388],"bestrecipebox.com":[388],"betterhealthwhileaging.net":[388],"betterwander.com":[388],"betweennapsontheporch.net":[388],"biddytarot.com":[388],"bigsmallscreen.com":[388],"biscuitsandburlap.com":[388],"blessthismeal.com":[388],"bogoten.com":[388],"bonappeteach.com":[388],"bonvoyagewithkids.com":[388],"brandeating.com":[388],"braziliankitchenabroad.com":[388],"breakingbourbon.com":[388],"breastfeedingplace.com":[388],"brendid.com":[388],"brilliantmaps.com":[388],"britannica.com":[388],"brokenovenbaking.com":[388],"brownsnationforum.com":[388],"brownthumbmama.com":[388],"bunsinmyoven.com":[388],"busbysbakery.com":[388],"business-opportunities.biz":[388],"busylittlekiddies.com":[388],"butterbeready.com":[388],"butterloveandsalt.com":[388],"buttermilkbysam.com":[388],"bydeannyd.com":[388],"bytheforkful.com":[388],"cakenknife.com":[388],"cambreabakes.com":[388],"castandspear.com":[388],"cavaliersnation.com":[388],"charactercounter.com":[388],"chefdehome.com":[388],"chickensandmore.com":[388],"chumplady.com":[388],"cillacrochets.com":[388],"cinderstravels.com":[388],"clashguideswithdusk.net":[388],"classbforum.com":[388],"classyyettrendy.com":[388],"cleanandscentsible.com":[388],"closetcooking.com":[388],"cocinadominicana.com":[388],"cockroachzone.com":[388],"cocoandash.com":[388],"coffeelevels.com":[388],"comicsands.com":[388],"computeruser.com":[388],"cookdinnertonight.com":[388],"cookingandme.com":[388],"cookingwithcoit.com":[388],"cookingwithparita.com":[388],"cookinwithmima.com":[388],"cookrepublic.com":[388],"copykatchat.com":[388],"couponingtodisney.com":[388],"cowboyszone.com":[388],"craftinghappiness.com":[388],"craftyourhappyplace.com":[388],"cravingsomecreativity.com":[388],"createandfind.com":[388],"crockpotladies.com":[388],"crockpotsandflipflops.com":[388],"crossplaygames.com":[388],"crossword-explorer.net":[388],"crowdworknews.com":[388],"crowsurvival.com":[388],"cryptoprofitcalculator.com":[388],"cryptoquoteanswer.com":[388],"crystalandcomp.com":[388],"cubesnjuliennes.com":[388],"culinaryhill.com":[388],"culturedvoyages.com":[388],"cutnmakecrafts.com":[388],"cycletraveloverload.com":[388],"dailycaring.com":[388],"dailydiylife.com":[388],"dailyveganmeal.com":[388],"darlingcelebrations.com":[388],"dateyourspouse.com":[388],"deliciouslyrushed.com":[388],"deliciouslyseasoned.com":[388],"delishknowledge.com":[388],"deltadigital.co":[388],"denversportsradio.com":[388],"designertrapped.com":[388],"designmom.com":[388],"desireerd.com":[388],"dessertnowdinnerlater.com":[388],"destguides.com":[388],"devx.com":[388],"dietmenus.com":[388],"dinnerthendessert.com":[388],"dirtydiaperlaundry.com":[388],"discoverzermatt.com":[388],"discussfastpitch.com":[388],"disfordisney.com":[388],"dishbydish.net":[388],"dishesdelish.com":[388],"disneydining.com":[388],"distiller.com":[388],"divascancook.com":[388],"divorceandfinance.org":[388],"diyshowoff.com":[388],"doggysaurus.com":[388],"dolphinnation.com":[388],"dolphinstalk.com":[388],"domesticdreamboat.com":[388],"downsizingdinner.com":[388],"draftlegame.com":[388],"dreamystays.com":[388],"dressedformyday.com":[388],"drivenbydecor.com":[388],"drizzlemeskinny.com":[388],"dronexl.co":[388],"drumhelper.com":[388],"drumspy.com":[388],"drveganblog.com":[388],"dutchmenowners.org":[388],"familyvacationdesign.com":[388],"fantabulosity.com":[388],"fatimacooks.net":[388],"fearlessdining.com":[388],"feedmephoebe.com":[388],"feelgoodfoodie.net":[388],"feelinfabulouswithkayla.com":[388],"femalefoodie.com":[388],"fiatforum.com":[388],"findcatnames.com":[388],"findingouradventure.com":[388],"finmasters.com":[388],"firstdown.studio":[388],"fishtankreport.com":[388],"flamingotoes.com":[388],"fluxingwell.com":[388],"foodbloggersofcanada.com":[388],"foodforlifegarden.com":[388],"foodpleasureandhealth.com":[388],"foodwithfeeling.com":[388],"fordtruckfanatics.com":[388],"forensicfilesnow.com":[388],"forscubadivers.com":[388],"fridaywereinlove.com":[388],"fromthiskitchentable.com":[388],"front-porch-ideas-and-more.com":[388],"frugalcouponliving.com":[388],"frugalfarmwife.com":[388],"frugalforless.com":[388],"frugalginger.com":[388],"funktionalhome.com":[388],"gadgetreview.com":[388],"gamerhour.net":[388],"gameslikefinder.com":[388],"gamesolver.net":[388],"garnishandglaze.com":[388],"gatorenvy.com":[388],"gearpatrol.com":[388],"gearthhacks.com":[388],"geekspin.co":[388],"generatorgrid.com":[388],"gfactorliving.com":[388],"gina-michele.com":[388],"glow-diaries.com":[388],"goingconcern.com":[388],"goodfoodpittsburgh.com":[388],"goodlivingguide.com":[388],"gotechtor.com":[388],"graceelkus.com":[388],"grainfreetable.com":[388],"grannysinthekitchen.com":[388],"grayingwithgrace.com":[388],"greedygirlgourmet.com":[388],"gritdaily.com":[388],"growfully.com":[388],"growingslower.com":[388],"gta-xtreme.com":[388],"guidetodetailing.com":[388],"guidingtech.com":[388],"guitarlobby.com":[388],"gymnaverse.com":[388],"haleiwatown.com":[388],"happihomemade.com":[388],"happilyevermom.com":[388],"happilyevertravels.com":[388],"happymoneysaver.com":[388],"headfonia.com":[388],"healthecooks.com":[388],"healthyambitions.co":[388],"healthyfloflo.com":[388],"healthygreenkitchen.com":[388],"healthylifetrainer.com":[388],"heartfullofmom.com":[388],"heroesfire.com":[388],"heyorlando.com":[388],"hisugarplum.com":[388],"hobbyhelp.com":[388],"hockeyanswered.com":[388],"holidayexpert.com":[388],"homegrail.com":[388],"homegrounds.co":[388],"homemodelenginemachinist.com":[388],"homestoriesatoz.com":[388],"hometheateracademy.com":[388],"homeyohmy.com":[388],"honestlyadhd.com":[388],"honeyandlime.co":[388],"honeybuilthome.com":[388],"honeyname.com":[388],"hot-thai-kitchen.com":[388],"houndgames.com":[388],"housewifehowtos.com":[388],"howchoo.com":[388],"howtofeedaloon.com":[388],"howtomakedinner.com":[388],"hummusapien.com":[388],"hungryforinspiration.com":[388],"hungrypaprikas.com":[388],"iclarified.com":[388],"ifoodreal.com":[388],"iheartcraftythings.com":[388],"iheartorganizing.com":[388],"iheartumami.com":[388],"imightbefunny.com":[388],"indianveggiedelight.com":[388],"injennieskitchen.com":[388],"inmamamaggieskitchen.com":[388],"inspirationmadesimple.com":[388],"interviewpenguin.com":[388],"intoindiegames.com":[388],"irishamericanmom.com":[388],"isabeleats.com":[388],"isitpacked.com":[388],"itdoesnttastelikechicken.com":[388],"iteachtoo.com":[388],"macreports.com":[388],"maddysavenue.com":[388],"madebygootie.com":[388],"madetobeamomma.com":[388],"magicalclan.com":[388],"magicalguides.com":[388],"makeitdough.com":[388],"mamakatslosinit.com":[388],"mamanatural.com":[388],"mangoful.com":[388],"manhattan-nest.com":[388],"maple.kitchen":[388],"maplejubilee.com":[388],"mapmaster.io":[388],"marlybird.com":[388],"martysmusings.net":[388],"mashed.com":[388],"matchsimulator.com":[388],"math-salamanders.com":[388],"mathwarehouse.com":[388],"maytheray.com":[388],"meatrabbits.org":[388],"mediatakeout.com":[388],"melissaknorris.com":[388],"melissassouthernstylekitchen.com":[388],"menhairstylist.com":[388],"mexicanfoodjournal.com":[388],"mexicanmademeatless.com":[388],"mezzoguild.com":[388],"miakouppa.com":[388],"micechat.com":[388],"michaelsaves.com":[388],"michellemorfett.com":[388],"midgetmomma.com":[388],"midwesternhomelife.com":[388],"midwestlifeandstyle.com":[388],"millennial-grind.com":[388],"mindfulzen.co":[388],"ministryofcurry.com":[388],"minoomakesstuff.com":[388],"modandmood.com":[388],"mommyneedschocolate.com":[388],"mommythrives.com":[388],"moneyning.com":[388],"moneysavingmom.com":[388],"moneywise.com":[388],"monpetitfour.com":[388],"morethankyounotes.com":[388],"mostcraft.com":[388],"mrandmrshowe.com":[388],"muybuenoblog.com":[388],"mycaliforniatravels.com":[388],"myexcelonline.com":[388],"myfooddata.com":[388],"mygolfspy.com":[388],"mygorgeousrecipes.com":[388],"myheavenlyrecipes.com":[388],"myketoplate.com":[388],"mymocktailforest.com":[388],"mymorningespresso.com":[388],"myorganizedchaos.net":[388],"mywordgames.com":[388],"padresmission.com":[388],"pastrybysaloni.com":[388],"pattyplates.com":[388],"pennantchase.com":[388],"pennymediallc.com":[388],"pennypinchinmom.com":[388],"pepperscale.com":[388],"percolately.com":[388],"perfectbrew.com":[388],"persnicketyplates.com":[388],"personalityhunt.com":[388],"pestpush.com":[388],"petalstopicots.com":[388],"petsoid.com":[388],"phlebotomyexaminer.com":[388],"phlebotomypracticetest.net":[388],"picky-palate.com":[388],"pinstripesnation.com":[388],"pizzablab.com":[388],"plantbaes.com":[388],"planthebestvacation.com":[388],"playingmtg.com":[388],"pletaura.com":[388],"poemanalysis.com":[388],"poemsandoccasions.com":[388],"pokemoncoders.com":[388],"pontoonopedia.com":[388],"pregnantchicken.com":[388],"prettyhandygirl.com":[388],"prettyprovidence.com":[388],"prettysimplesweet.com":[388],"pricescope.com":[388],"primallyinspired.com":[388],"printablesforlife.com":[388],"profusioncurry.com":[388],"prouddogmom.com":[388],"proudtobeprimary.com":[388],"prudentpennypincher.com":[388],"pupswithchopsticks.com":[388],"putacupinit.com":[388],"radiantlydressed.com":[388],"randomcity.net":[388],"rav4resource.com":[388],"rdr2.org":[388],"realfoodrealdeals.com":[388],"reallifedinner.com":[388],"reallifenutritionist.com":[388],"realoem.com":[388],"recessedlighting.com":[388],"recipe-diaries.com":[388],"recipeswithessentialoils.com":[388],"redcurrantbakery.com":[388],"remingtonavenue.com":[388],"reptilecraze.com":[388],"resetera.com":[388],"resolutioneats.com":[388],"restonnow.com":[388],"retail-insider.com":[388],"retiredom.net":[388],"retropotluck.com":[388],"retrorenovation.com":[388],"review42.com":[388],"rexgarden.com":[388],"roadfood.com":[388],"rockyourhomeschool.net":[388],"roomfortuesday.com":[388],"runbundle.com":[388],"runeterrafire.com":[388],"runnerslab.com":[388],"runningshoesguru.com":[388],"runsforcookies.com":[388],"rvlife.com":[388],"sammibrondo.com":[388],"sarahtitus.com":[388],"sarcasticmommy.com":[388],"savorysweetspoon.com":[388],"savorytooth.com":[388],"savvyhomebody.com":[388],"savvyhoney.com":[388],"sawdust2stitches.com":[388],"scantechy.com":[388],"scratchmommy.com":[388],"scrumptiously.com":[388],"seahawks.net":[388],"seevanessacraft.com":[388],"selfdecode.com":[388],"selftattoo.com":[388],"sensibledigs.com":[388],"septle.com":[388],"sewnikki.com":[388],"shapinguptobeamom.com":[388],"sharksinfo.com":[388],"shetriedwhat.com":[388],"shortstackkitchen.com":[388],"shoutoutdfw.com":[388],"shuttermuse.com":[388],"silodrome.com":[388],"simplebakingwithjolene.com":[388],"simpleeverydaymom.com":[388],"simplegreenmoms.com":[388],"simplyscratchmade.com":[388],"simscommunity.info":[388],"sinfullyspicy.com":[388],"slateauto.forum":[388],"smartgardenguide.com":[388],"smilingcolors.com":[388],"smokingmeatforums.com":[388],"snappygourmet.com":[388],"snowest.com":[388],"soapdelinews.com":[388],"soccerballworld.com":[388],"sokoskitchen.com":[388],"sourceofthespring.com":[388],"sourdoughjesha.com":[388],"southernhomemagazine.com":[388],"southernplate.com":[388],"spacechatter.com":[388],"spicebangla.com":[388],"sporked.com":[388],"sportsmansparadiseonline.com":[388],"sporttrac.org":[388],"spreadsheetpoint.com":[388],"sqlserverguides.com":[388],"static.com":[388],"stemandspoon.com":[388],"stockcharts.com":[388],"storyberries.com":[388],"stuckonsweet.com":[388],"sublimereflection.com":[388],"sugarandcharm.com":[388],"sugarhero.com":[388],"sugarologie.com":[388],"summle.net":[388],"superhealthykids.com":[388],"supermanhomepage.com":[388],"supplyme.com":[388],"swgoh.gg":[388],"syzygist.com":[388],"tablefortwoblog.com":[388],"tarotgoddess.com":[388],"tarynwhiteaker.com":[388],"tastycocktailrecipes.com":[388],"tatyanaseverydayfood.com":[388],"tbirdforum.com":[388],"teakandthyme.com":[388],"techguided.com":[388],"tenacrebaker.com":[388],"tenniscompanion.org":[388],"tequilaoclock.com":[388],"thatsmycrystal.com":[388],"thebakerupstairs.com":[388],"thebensonstreet.com":[388],"thebestkidscraftsandactivities.com":[388],"thebudgetbabe.com":[388],"thebutteryfairytale.com":[388],"thecaglediaries.com":[388],"thecandidcooks.com":[388],"thecandidly.com":[388],"thecarefreekitchen.com":[388],"thecentsofmoney.com":[388],"theclevercarrot.com":[388],"thecomicboard.com":[388],"thecookful.com":[388],"thecookinchicks.com":[388],"thecookingmom.com":[388],"thecottagemarket.com":[388],"thecreativemuggle.com":[388],"thediaryofadisneydad.com":[388],"thediyplaybook.com":[388],"thediyvillage.com":[388],"thefashionablehousewife.com":[388],"thefastrecipe.com":[388],"thefedoralounge.com":[388],"thefieryvegetarian.com":[388],"thefirstyearblog.com":[388],"thefitnessphantom.com":[388],"thefitnesstribe.com":[388],"theflavorbender.com":[388],"thefoodhussy.com":[388],"thegameslayer.com":[388],"thehomesihavemade.com":[388],"thehoya.com":[388],"thekeeperofthememories.com":[388],"thekimsixfix.com":[388],"thekitchengirl.com":[388],"thelittleepicurean.com":[388],"themamahandbook.com":[388],"themomfriend.com":[388],"thenaturalnurturer.com":[388],"thenavagepatch.com":[388],"thenewknew.com":[388],"thenourishinghome.com":[388],"thenwewalked.com":[388],"theoi.com":[388],"theoldhouselife.com":[388],"theproductanalyst.com":[388],"therealfarmhouse.com":[388],"therealfooddietitians.com":[388],"therecipecritic.com":[388],"theresearchedtraveler.com":[388],"therugbyforum.com":[388],"theshadowleague.com":[388],"thesimplycraftedlife.com":[388],"thesimplyluxuriouslife.com":[388],"theskeletalsystem.net":[388],"thesoapscoop.com":[388],"thesoccermomblog.com":[388],"thesqueakymixer.com":[388],"thestressfreechristmas.com":[388],"thesundaymorningedit.com":[388],"thetakeout.com":[388,917],"thetoastedpinenut.com":[388],"theveganlarder.com":[388],"theyummylife.com":[388],"thinbluefoods.com":[388],"thisdishisvegetarian.com":[388],"thisevergreenhome.com":[388],"thisitaliankitchen.com":[388],"thispilgrimlife.com":[388],"thisreadingmama.com":[388],"thorforums.com":[388],"thriftyfrugalmom.com":[388],"thriftynomads.com":[388],"tideschart.com":[388],"tidymom.net":[388],"timefordelish.com":[388],"tinboats.net":[388],"tipbuzz.com":[388],"todaysthebestday.com":[388],"tokaiforum.com":[388],"tonsofthanks.com":[388],"tophotsprings.com":[388],"totallygoldens.com":[388],"town-n-country-living.com":[388],"toysnbricks.com":[388],"trashschedules.com":[388],"travellerselixir.com":[388],"traversewithtaylor.com":[388],"trippy.com":[388],"tryhardguides.com":[388],"trythisanswer.com":[388],"tun.com":[388],"tvovermind.com":[388],"twistmepretty.com":[388],"twocloveskitchen.com":[388],"arcade.lemonde.fr":[390,391],"games.abqjournal.com":[390,391],"games.bradenton.com":[390,391],"games.crosswordgiant.com":[390,391],"games.heraldsun.com":[390,391],"games.islandpacket.com":[390,391],"games.miamiherald.com":[390,391],"games.modbee.com":[390,391],"games.pressdemocrat.com":[390,391],"games.sacbee.com":[390,391],"games.springfieldnewssun.com":[390,391],"games.thestate.com":[390,391],"games.triviatoday.com":[390,391],"puzzles.crosswordsolver.org":[390,391],"puzzles.pressherald.com":[390,391],"puzzles.sunjournal.com":[390,391],"filedot.to":[411],"av1encodes.com":[412],"surf-magazin.de":[412],"kickbd.org":[412,805],"gaqghe.com":[413],"gasobni.com":[413],"gobsao8u.com":[413],"crizyman.online":[414,844,845,846],"hentai4f.com":[416],"javring.com":[416],"kin8-jav.com":[416],"pig69.com":[416],"hentaitv.fun":[417],"sport.es":[419],"sextb.cc":[419,749,750],"news.now.com":[420],"alleveilingen.nl":[421],"telegraaf.nl":[422],"ariase.com":[423],"lared.cl":[426,427,1081,1103],"atresplayer.com":[426,557,558,559],"vtmgo.be":[426],"estudyme.com":[426],"repositoratacadao.cyou":[433],"dizipal1538.com":[434],"dizipal1551.com":[434],"dizipal1554.com":[434],"dizipal1563.com":[434],"dizipal1566.com":[434],"dizipal1575.com":[434],"dizipal1578.com":[434],"dizipal1591.com":[434],"trgoals1535.xyz":[435],"trgoals1538.xyz":[435],"inattv1283.xyz":[435],"inattv1295.xyz":[435],"inattv1306.xyz":[435],"inattv1318.xyz":[435],"inattv1322.xyz":[435],"inattv1331.xyz":[435],"inattv1334.xyz":[435],"inattv1346.xyz":[435],"optraco.top":[436],"osuskins.net":[438,635,636],"flight-report.com":[439],"nurparatodos.com.ar":[440],"megaplayer.bokracdn.run":[441],"tw-calc.net":[443],"comparteunclic.com":[444],"punisoku.blogo.jp":[445],"breatheheavy.com":[446],"taigoforum.de":[447],"myuploadedpremium.de":[448],"cracking.org":[449,450],"yellowbridge.com":[451,452],"dreamcheeky.com":[455],"fidlarmusic.com":[455],"kingsleynyc.com":[455],"nousdecor.com":[455],"claimtrx.com":[456],"parispi.net":[457],"exambd.net":[458,459],"th-cam.com":[460],"purposegames.com":[461],"standardmedia.co.ke":[462],"ludwig-van.com":[462],"meinvz.eu":[463,820,821],"tu.no":[464],"decompiler.com":[464,631,681,682,683,684,685,686,687,688,689,952,953,954],"9jarock.org":[465],"fritidsmarkedet.dk":[466],"pokemundo.com":[467],"lewebde.com":[467],"kaembed.net":[469],"watch.foodnetwork.com":[470,471],"beverfood.com":[472,473],"hogtiehub.com":[474,809,810],"pemersatu.top":[475],"cryptowin.io":[476],"hindustantimes.com":[477,478],"thesun.ie":[479,480,799],"rackusreads.com":[482],"sexflashgame.org":[483],"nudostar.com":[484,568],"elvocero.com":[486],"zdravenportal.eu":[491],"bittools.net":[494],"naijaray.com.ng":[495],"nursexfilme.com":[496],"hdpornos.net":[496],"trzpro.com":[502],"justcastingporn.com":[503],"klykradio.com":[504],"kmed.com":[504],"kwro.com":[504],"pcbeta.com":[505],"tvshows4mobile.org":[506],"warddogs.com":[508],"ceylonssh.com":[509],"xozilla.xxx":[515],"freewp.io":[517],"goduke.com":[519],"helpdice.com":[520],"media.cms.nova.cz":[521],"mediatn.cms.nova.cz":[522],"btcadspace.com":[523],"freeroms.com":[525],"sgxnifty.org":[526],"gsmware.com":[528],"foxsports.com":[530,531],"srcimdb.com":[532],"droidmirror.com":[532],"infokik.com":[532,574,575],"gamingbeasts.com":[532],"babia.to":[534,535],"mat6tube.com":[536],"apkmodhub.in":[537],"freesolana.top":[538],"nhentai.io":[539,540],"egg.dance":[544],"egghead.institute":[544],"eggtown.org":[544],"humanorganising.org":[544],"manoramamax.com":[545],"angelfire.com":[546],"erotom.com":[547],"fetchpik.com":[548],"linkbin.me":[551,552],"eaglesnovel.com":[553],"fedscoop.com":[554],"deutschekanale.com":[560],"seriesmetro.net":[561],"emsnow.com":[562],"likecs.com":[563],"peacocktv.com":[564],"linkspy.cc":[567],"commands.gg":[569],"mydaddy.cc":[570],"crocotube.com":[572],"tubewolf.com":[572],"freepik-downloader.com":[578],"freepic-downloader.com":[578],"financialjuice.com":[579],"azoranov.com":[583],"filmestorrent.tv":[583],"justpaste.top":[583],"medibok.se":[583],"multivideodownloader.com":[583],"radio-deejay.com":[583],"rsrlink.in":[583],"ymknow.xyz":[583],"disneyplus.com":[584,585],"cdn.gledaitv.live":[586],"mixrootmod.com":[589],"alternativeto.net":[590],"benchmark.pl":[591],"pysznosci.pl":[591],"tempinbox.xyz":[592],"hygiena.com":[593],"youwatch-serie.com":[594],"pcgeeks-games.com":[595],"fm.sekkaku.net":[596],"idoitmyself.xyz":[597],"truthsocial.com":[598],"merlininkazani.com":[599],"domaha.tv":[600],"hotstar.com":[601],"androidauthority.com":[602,1054,1062],"app.blubank.com":[603,604],"shomareh-yab.ir":[605],"sporteurope.tv":[606],"wealthcatal.com":[608,853,854,855],"vijviral.com":[608,853,854,855],"criptologico.com":[609],"hentai-one.com":[611],"cnn.com":[612,613,614,615,616,617,1106,1107],"teknisitv.com":[618],"freshremix.net":[619],"trakt.tv":[620],"tiktokcounter.net":[621,850,851,852],"devuploads.com":[621,694,822,895,896,897,898,899,900,901,902,903,904,905],"radiotunes.com":[622],"rockradio.com":[622],"jenismac.com":[623],"iwanttfc.com":[624],"multi.xxx":[625],"rediff.com":[626],"hortidaily.com":[628],"biletomat.pl":[630],"xhlease.world":[639,640,641,642,643,644,645,646,647],"xhtotal.com":[639,640,641,642,643,644,645,646,647],"thehouseofportable.com":[648],"a2zapk.io":[649],"thefreedictionary.com":[651,652,653],"ajt.xooit.org":[655],"dragontea.ink":[657,658,659],"thehackernews.com":[660],"mielec.pl":[661],"purediablo.com":[663],"mrbenne.com":[664],"sfchronicle.com":[665,1064],"tmailor.com":[666],"asia.5ivttv.vip":[669],"auto-crypto.click":[670],"zee5.com":[671,925],"hartvannederland.nl":[673,674],"unblockedgames.world":[675],"m9.news":[690],"jokerscores.com":[691],"jokersportshd.org":[691],"steamgg.net":[694,895,896,897,898,899,900,901,902,903,904,905],"worldofpcgames.com":[694,895,896,897,898,899,900,901,902,903,904,905],"nikaplayer.com":[695],"send.now":[696],"fomo.id":[697],"filiser.eu":[698],"shahid.mbc.net":[699,1100],"pes6.es":[700],"work.ink":[701,814,906,907,908,909,910],"multishows.top":[702,703],"sat-sharing.com":[704],"iqksisgw.xyz":[705],"cdn.tiesraides.lv":[706],"xbaaz.com":[712,713],"tab-maker.com":[714],"newyorkjets.com":[715],"rateyourmusic.com":[716],"comdotgame.com":[719,720],"indoav.app":[721],"rebajagratis.com":[722],"fetcheveryone.com":[723],"game4you.top":[724],"kwejk.pl":[725],"opensubtitles.org":[726],"njavtv.com":[730],"godlikeproductions.com":[731],"vidfast.pro":[732,733],"koddo.to":[741,742],"bgsi.gg":[743],"rarbg.how":[744],"6jlvu.com":[745,951],"djx10.org":[745,951],"l8e8.com":[745,951],"mmsbee42.com":[748],"fnjplay.xyz":[753],"informacion.es":[756],"elperiodicomediterraneo.com":[756],"epe.es":[756],"movied.link":[757],"streamflash.sx":[758],"techbloat.com":[759],"mtv.fi":[762],"seoschmiede.at":[763],"naijavault.com":[766],"fastpeoplesearch.com":[767],"aether.mom":[768],"kenshi.fandom.com":[771],"play.doramasplus.net":[772],"uniquestream.net":[779,780,781],"dstat.space":[782,783],"litomi.in":[784,785],"planetf1.com":[786],"huavod.com":[787,788],"antenna.gr":[789],"encurtads.net":[791,885],"damitv.live":[792,793],"player.kinoton.cc":[795],"pilotsglobal.com":[797],"ondebola.com":[798],"nuviatoon.com":[806],"modelviewer.lol":[807],"ss.randomkzn.com":[808],"guiafinanceiro.top":[811,812],"mxdrop.click":[813],"comix.li":[817],"tranimaci.com":[818],"lewdsteam.com":[819],"tech8s.net":[823,824,825],"healthmyst.com":[823,824,892],"imagereviser.com":[827,828,829],"sharclub.in":[830,831],"labgame.io":[832,833,834,835,836,837,838],"liteshort.com":[841,842],"seturl.in":[842],"babylinks.in":[843],"freethailottery.live":[873],"djxmaza.in":[879,880,881,882,883,884],"theuser.cloud":[888],"file-upload.net":[890],"neonxcloud.top":[891],"watchnow7.space":[893,894],"espn.com":[914,1023,1024],"br.de":[915],"theinventory.com":[917],"metacritic.com":[918],"lumens.com":[919,934],"verizon.com":[920],"businessinsider.com":[921],"unito.life":[922],"azby.fmworld.net":[924],"nettiauto.com":[927],"campusfrance.org":[928,944],"szbz.de":[931],"platform.autods.com":[932,933],"roaringapps.com":[935,950],"geiriadur.ac.uk":[936,937],"welsh-dictionary.ac.uk":[936,937],"myfitnesspal.com":[938],"optimum.net":[939,940],"jprime.jp":[941],"eservice.directauto.com":[942,943],"book.trivago.com":[945,946,947],"northeast.aaa.com":[948,949],"aspireatlas.com":[1021],"crimsonav.com":[1022],"engadget.com":[1023,1024,1060],"jdsports.com":[1023,1024],"pandora.com":[1023,1024],"fox11online.com":[1029],"ajc.com":[1030],"beavertonvalleytimes.com":[1030],"faithhub.net":[1032],"pinkonthecheek.com":[1032],"qtoptens.com":[1032],"thecurvyfashionista.com":[1032],"timesnews.net":[1032],"53.com":[1040],"homedepot.com":[1040],"my100bank.com":[1040],"navyfederal.org":[1040],"samsclub.com":[1040],"td.com":[1040],"tdbank.com":[1040],"aliexpress.ru":[1041,1042],"search.brave.com":[1043],"dataunlocker.com":[1044,1045,1047],"creatordrop.com":[1046],"dailynewshungary.com":[1048,1049,1050,1051,1052,1053],"gloria.hr":[1048,1049,1050,1051,1052,1053],"tasty.co":[1048,1049,1050,1051,1052,1053],"ygosu.com":[1048,1049,1050,1051,1052,1053],"threads.net":[1055],"nowinstock.net":[1057,1058,1059],"purewow.com":[1061,1062],"forums.redflagdeals.com":[1063],"newstimes.com":[1064],"web.skype.com":[1065,1066],"elconfidencial.com":[1069,1070,1071,1072],"miro.com":[1073,1102],"businessinsider.jp":[1074],"darntough.com":[1075,1076,1077],"hpplus.jp":[1078,1079,1080],"sky.pro":[1082],"humbot.ai":[1083],"mobalytics.gg":[1084],"form.typeform.com":[1085],"dealabs.com":[1086],"mydealz.de":[1087],"paradisepost.com":[1088],"pressandguide.com":[1088],"sun-sentinel.com":[1088],"www.hoyoverse.com":[1089],"hoyoverse.com":[1090,1091,1092],"duolingo.com":[1097],"wayfair.com":[1098,1099],"smallpdf.com":[1101],"archive.is":[1105]},"not":{"www.hoyoverse.com":[1090,1091,1092]}});
