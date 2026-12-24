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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["set","cicc.cookie_cat_statistic","true"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","no-scroll","body","stay"],["removeClass","unreadable-display","","stay"],["set","cookie_alert_overlay","noopFunc"],["cookie","ACCEPTED_COOKIES","true","",""],["cookie","ATA.gdpr.popup","true","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_MODAL_LOADED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_MODAL_VIEWED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_Performance","0","",""],["cookieAndReload","AcceptKeksit","0","",""],["cookie","AllowCookies","true","",""],["cookie","BABY_MARKETING_COOKIES_CONSENTED","false","",""],["cookie","BABY_NECESSARY_COOKIES_CONSENTED","true","",""],["cookie","BABY_PERFORMANCE_COOKIES_CONSENTED","false","",""],["cookie","COOKIE-POLICY-ACCEPT","true","",""],["cookie","COOKIEBAR_1945","0","",""],["cookie","COOKIES_ACCEPT","true","",""],["cookie","COOKIES_CONSENT","0","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","true","",""],["cookie","CookieConsentV2","YES","",""],["cookie","CookieConsentV4","false","",""],["cookie","Cookieinfoauswahl","false","",""],["cookie","Cookies-Accepted","true","",""],["cookieAndReload","CookiesConfigurationRia","false","",""],["cookie","DlwPro-DlwProWeb#essential","true","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","EMR-CookieConsent-Advertising","0","",""],["cookieAndReload","EMR-CookieConsent-Analytical","0","",""],["cookie","G-SYB3DEBSY1","1","",""],["cookie","GDPRp","no","",""],["cookie","I6COMPARECOUNT","0","",""],["cookieAndReload","I6IISCOOKIECONSENT0","n","",""],["cookie","K2Go[consent]","required","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","RBCookie-Alert","1","",""],["cookie","Rodo","1","",""],["cookie","SeenCookieBar","true","",""],["cookie","UBI_PRIVACY_ADS_OPTOUT","true","",""],["cookie","UBI_PRIVACY_POLICY_ACCEPTED","false","",""],["cookie","UBI_PRIVACY_POLICY_ACCEPTED","true","",""],["cookie","UBI_PRIVACY_POLICY_VIEWED","true","",""],["cookie","UBI_PRIVACY_VIDEO_OPTOUT","false","",""],["cookie","UBI_PRIVACY_VID_OPTOUT","false","",""],["cookie","USER_AGREEMENT","1","",""],["cookie","__consent","1","",""],["cookie","__cookie_consent","false","",""],["cookie","__ddna__cookie_consent_analytics","false","",""],["cookie","__ddna__cookie_consent_marketing","false","",""],["cookieAndReload","_acceptCookies","1","",""],["cookie","_cmsCookieaccept","Y","",""],["cookie","_consent_analytics","denied","",""],["cookie","_consent_marketing","denied","",""],["cookie","_consent_personalization","denied","",""],["cookie","_cookies_v2","1","",""],["cookie","_msp_cc","yes","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_u123_cc","yes","",""],["cookie","acceptConverseCookiePolicy","0","",""],["cookie","acceptCookie","true","",""],["cookie","acceptCookieCookie","true","",""],["cookie","acceptCookies","true","",""],["cookie","accept_cookie","1","",""],["cookie","accept_cookie_flag","1","",""],["cookie","accept_cookies","0","",""],["cookie","accept_cookies","accepted","",""],["cookieAndReload","accepted","true","",""],["cookie","acceptedCookies","true","",""],["cookieAndReload","accepted_cookies","functional","",""],["cookie","acepta_cookies_funcionales","1","",""],["cookie","acepta_cookies_obligatorias","1","",""],["cookie","acepta_cookies_personalizacion","1","",""],["cookieAndReload","acris_cookie_acc","1","",""],["cookie","advertisement-age-show-alcohol","false","",""],["cookie","advertisement-age-show-gamble","false","",""],["cookie","agreedToCookiesanon","1","",""],["cookie","agreed_cookie_policy","1","",""],["cookie","allowAnalyticalCookies","false","",""],["cookie","allowCookies","yes","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowMarketingCookies","false","",""],["cookie","allowStats","0","",""],["cookie","allyccb","OK","",""],["cookieAndReload","amc-cookies-accepted","true","",""],["cookie","amcookie_allowed","1","",""],["cookie","amcookie_policy_restriction","allowed","",""],["cookie","analitics_cookies","0","",""],["cookie","analytics_cookies","0","",""],["cookie","animated_drawings","true","",""],["cookie","baypol_banner","true","",""],["cookie","baypol_functional","true","",""],["cookie","c_aceitaAnaliticos","false","",""],["cookie","c_aceitaFuncionais","false","",""],["cookie","c_aceitaNecessarios","true","",""],["cookie","c_aceitaPublicitarios","false","",""],["cookie","cb-enabled","accepted","",""],["cookie","cbChecked","true","",""],["cookie","cc-answered","true","",""],["cookie","cc-item-google","false","",""],["cookie","cc-marketing","false","",""],["cookie","cc-needed","true","",""],["cookie","cc-statistics","false","",""],["cookie","ccValues","1","",""],["cookie","ccpa-notice-viewed-02","true","",""],["cookie","ce-cookie","N","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_google_analytics","deny","",""],["cookie","cm-accepted","true","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","cmplz_marketing","allow","",""],["cookie","cmplz_preferences","allow","",""],["cookie","consent","1","",""],["cookie","consent","true","",""],["cookie","consent-cookies","1","",""],["cookie","consent-data-v2","0","",""],["cookieAndReload","consent-granted","1","",""],["cookie","consent-granted-version","23","",""],["cookie","consent_3rdparties_cookies","false","",""],["cookie","consent_additional_cookies","false","",""],["cookieAndReload","consent_cookie_ue","1","",""],["cookie","consent_experience_cookies","false","",""],["cookie","consent_glassbox","false","",""],["cookie","consent_measurement_cookies","false","",""],["cookie","consent_mktg","false","",""],["cookie","consent_targeting_cookies","false","",""],["cookie","cookie","accepted","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookieAndReload","cookie-consent","declined","",""],["cookie","cookie-hint-default","1","",""],["cookie","cookie-hint-statistik","0","",""],["cookie","cookie-hint-youtube","1","",""],["cookie","cookie-law-concent","true","",""],["cookie","cookie-policy-agree","true","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-set-popup","0","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieConfirm","true","",""],["cookie","cookieConsent","essential","",""],["cookie","cookieConsent","rejected","",""],["cookie","cookieConsent","true","",""],["cookie","cookieConsent3","true","",""],["cookie","cookieConsentGranted","1","",""],["cookie","cookieControl","true","",""],["cookie","cookieIsAgree","true","",""],["cookie","cookieNotice","true","",""],["cookie","cookieNotification","true","",""],["cookie","cookiePolicyAccepted","true","",""],["cookie","cookiePrivacyPreferenceBannerProduction","accepted","",""],["cookieAndReload","cookieSettings","11","",""],["cookieAndReload","cookieType","255","",""],["cookie","cookie__newsletter_popup","1","",""],["cookie","cookie__privacy_policy","1","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_accepted","1","",""],["cookieAndReload","cookie_accepted","false","",""],["cookie","cookie_choice_made","decline","",""],["cookie","cookie_consent","0","",""],["cookieAndReload","cookie_consent","1","",""],["cookie","cookie_consent","yes","",""],["cookie","cookie_consent_","1","",""],["cookie","cookie_consent_accept","true","",""],["cookie","cookie_consent_external-media","true","",""],["cookie","cookie_consent_shown","true","",""],["cookie","cookie_consent_statistics","false","",""],["cookieAndReload","cookie_gdpr","true","",""],["cookie","cookie_notice","1","",""],["cookie","cookie_notice_accepted","true","",""],["cookie","cookie_preference","functional","",""],["cookie","cookie_privacy_on","1","",""],["cookie","cookiebanner","0","",""],["cookie","cookiebanner","essential","",""],["cookie","cookiebar","1","",""],["cookie","cookieconsent","false","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookies-info","true","",""],["cookie","cookiesAccepted","1","","reload"],["cookie","cookiesAccepted","true","",""],["cookie","cookiesClosed","1","",""],["cookieAndReload","cookies_accepted","1","",""],["cookie","cookies_accepted","yes","",""],["cookie","cookies_allowed","false","",""],["cookie","cookies_analitycs_allowed","true","",""],["cookie","cookies_informed","true","",""],["cookie","cookies_marketing_ok","false","",""],["cookie","cookies_modal","true","",""],["cookie","cookies_ok","true","",""],["cookie","cookies_popup","true","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cp_cc_ads","0","",""],["cookie","cp_cc_required","1","",""],["cookie","cp_cc_stats","0","",""],["cookie","cs","0","",""],["cookie","dhl-webapp-track","allowed","",""],["cookie","disclaimer_show","1","",""],["cookie","dismissCookieBanner","true","",""],["cookie","dw_cookies_accepted","1","",""],["cookie","efile-cookiename-","1","",""],["cookie","eg_asked","1","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookie","el_consent","necessary","",""],["cookie","enableNonEssentialCookies","false","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","es_cookie_settings_closed","1","",""],["cookieAndReload","euCookiePref","0","",""],["cookie","eurac_cookie_consent","true","",""],["cookie","fedconsent","1","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fm-consent","1","",""],["cookie","functionalCookie","true","",""],["cookie","ga-disable","true","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookie","gdpr","1","",""],["cookie","gdpr","deny","",""],["cookieAndReload","gdpr-agree-cookie","1","",""],["cookie","gdpr-consent-cookie-level2","1","",""],["cookie","gdpr-consent-cookie-level3","1","",""],["cookie","gdpr-cookie-notification","closed","",""],["cookie","gdpr-cookies","1","",""],["cookie","gdprPolicyAccepted","true","",""],["cookie","gdpr_consent","true","",""],["cookie","gdpr_cookie_consent","declined","",""],["cookie","gdpr_cookie_token","1","",""],["cookieAndReload","genovaPrivacyOptions","1","",""],["cookie","google-tagmanager","false","",""],["cookie","gsbbanner","0","",""],["cookie","hasSeenCookieDisclosure","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hideBanner","1","",""],["cookie","hideCookiesNotification_AU_en","1","",""],["cookie","informedConsent","1","",""],["cookie","isCookieLegalBannerSelected","true","",""],["cookie","isPolicyCookieForAllPage","1","",""],["cookie","localConsent","true","",""],["cookie","macfarlanes-necessary-cookies","accepted","",""],["cookie","marketingCookies","false","",""],["cookie","marketing_cookies","false","",""],["cookie","mktck","false","",""],["cookie","moon-v1-permissions","false","",""],["cookie","msg_cookie_CEX","true","",""],["cookie","nCookieVisible","2","",""],["cookie","notice_preferences","2","",""],["cookie","oa","0","",""],["cookie","oph-mandatory-cookies-accepted","true","",""],["cookieAndReload","ponal_cookie_consent","1","",""],["cookie","privacy-policy-accepted","1","",""],["cookie","privacySettings","1","",""],["cookie","privacy_settings","1","",""],["cookie","promptCookies","1","",""],["cookie","protecteur","1","",""],["cookie","r_hasConsent","true","",""],["cookie","ra-cookie-disclaimer-11-05-2022","true","",""],["cookie","required","1","",""],["cookie","required-cookies-acknowledged","2","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rodo-acceptace","1","",""],["cookie","sc-privacy-settings","true","",""],["cookie","shb-consent-cookies","false","",""],["cookie","shb-consent-cookies","true","",""],["cookie","squla-analytical-agreement","0","",""],["cookie","squla-cookie-agreement","1","",""],["cookie","squla-marketing-agreement","0","",""],["cookie","statistics_cookies","false","",""],["cookie","statistik","0","",""],["cookie","surbma-gpga","no","",""],["cookie","swapcard-cookie-consent","accepted","",""],["cookie","switchCookies","1","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","szuf_consent","0","",""],["cookie","tek-cookie-agreed","2","",""],["cookieAndReload","tiki_cookies_accepted","y","",""],["cookie","tracking","0","",""],["cookie","trackingConfirm","false","",""],["cookie","tracking_cookies","0","",""],["cookie","tw_cc","false","",""],["cookie","uce-cookie","N","",""],["cookie","user_allowed_save_cookie","true","",""],["cookieAndReload","user_cookie_consent","false","",""],["cookie","website_cookies_bar","true","",""],["cookie","wtr_cookie_consent","1","",""],["cookie","wtr_cookies_advertising","0","",""],["cookie","wtr_cookies_analytics","0","",""],["cookie","wtr_cookies_functional","0","",""],["cookie","xf_notice_dismiss","1","",""],["cookie","youtube-video","1","",""],["cookieAndReload","gdpr","1"],["cookieAndReload","viewed_cookie_policy","yes","",""],["local","Express.cookie_agreement_shown","true"],["local","FP_cookiesAccepted","true"],["local","GDPR:RBI:accepted","false"],["local","HAS_ACCEPTED_PRIVACY_POLICY","true"],["local","OPTIONAL_COOKIES_ACCEPTED_0","true"],["local","PrivacyPolicy[][core]","forbidden"],["local","PrivacyPolicy[][maps]","forbidden"],["local","PrivacyPolicy[][readSpeaker]","forbidden"],["local","PrivacyPolicy[][tracking]","forbidden"],["local","PrivacyPolicy[][videos]","forever"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","VISITED_0","true"],["local","acceptedAllCookies","false"],["local","acceptedCookies","true"],["local","agreed-cookies","true"],["local","bunq:CookieConsentStore:isBannerVisible","false"],["local","consent","[]"],["local","consent","true"],["local","contao-privacy-center.hidden","1"],["local","cookie-approvment","1"],["local","cookie-consent","false"],["local","cookie-consent","rejected"],["local","cookie-consent-declined-version","1"],["local","cookieAccepted","true"],["local","cookieBanner","false"],["local","cookieConsent","1"],["local","cookieConsent","denied"],["local","cookieConsent","false"],["local","cookieConsent","true"],["local","cookieIsAccepted","true"],["local","cookiePreference","essential"],["local","cookiePreference","required"],["local","cookie_banner:hidden","true"],["local","cookie_consent","accepted"],["local","cookie_consent","rejected"],["local","cookie_consent","true"],["local","cookie_consent-2","NO"],["local","cookies-accept","true"],["local","cookies-pref","[]"],["local","cookies-toast-shown","true"],["local","cookiesModule","true"],["local","cookies_enabled","true"],["local","ctu-cm-a","0"],["local","ctu-cm-m","0"],["local","ctu-cm-n","1"],["local","dataProtectionInfoAccepted","true"],["local","df-cookies-allowed","true"],["local","duckaiHasAgreedToTerms","true"],["local","framerCookiesDismissed","true"],["local","hasConsentedPH","no"],["local","isUserAcceptCookiesPolicy","true"],["local","itbl_consent_timestamp","1"],["local","keeper_cookie_consent","true"],["local","ns_cookies","1"],["local","safe-storage/v1/tracking-consent/trackingConsentAdvertisingKey","false"],["local","safe-storage/v1/tracking-consent/trackingConsentAnalyticsKey","false"],["local","safe-storage/v1/tracking-consent/trackingConsentMarketingKey","false"],["local","set_cookie_stat","false"],["local","set_cookie_tracking","false"],["local","show_consent_modal","1"],["local","superset-analytics-consent","denied"],["session","CookieTerm18","true"],["session","aesirx-analytics-rejected","true"],["session","cookieDeclined","true"],["session","cookieModal2","1"],["session","cookiePref","1"],["session","griffinConsentIgnored","1"],["stopScript","document.createElement","admiral"],["cookieAndReload","hide_cookieoverlay_v2","1","",""],["cookie","performance-cookies_allowed_v2","0","",""],["cookie","socialmedia-cookies_allowed_v2","0","",""],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","emmi-nld-cookie-categories","essential","",""],["cookie","le-petit-chevrier-che-cookie-categories","essential","",""],["cookie","tonis-che-cookie-categories","essential","",""],["cookie","mnd-cookie-accepted-businesshemdencom1","1","",""],["cookie","mnd-mkt_cookie","false","",""],["cookie","mnd-statistics_cookie","false","",""],["cookieAndReload","puzzleyou-ca_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-es_cookies_consent_allowlist","0","",""],["cookie","csnGDPR","true","",""],["cookie","cookie_consent_v2_0_functional_third_party","1","",""],["cookie","cookie_consent_v2_0_marketing_third_party","0","",""],["cookie","cookie_consent_v2_0_required","1","",""],["set","BrockmanAllowedCookies.functional","true"],["set","BrockmanAllowedCookies.targeting","true"],["local","userConsented","false"],["removeClass","body","cmplz-banner-active"],["cookie","vkicookieconsent","0","",""],["cookie","cookie-consent-status","0","",""],["set","Didomi","noopFunc"],["cookie","Consent","0","",""],["cookieAndReload","CA_DT_V2","0","",""],["cookie","CA_DT_V3","0","",""],["set","realCookieBanner","undefined"],["cookie","isAnalyticsCookiesAccepted","false","",""],["cookieAndReload","isCookieConsentAccepted","true","",""],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["cookie","cm_ads","0","",""],["cookie","cm_analytics","0","",""],["cookie","cm_default","1","",""],["set","cicc.cookie_cat_functional","true"],["set","cicc.cookie_cat_marketing","true"],["cookie","COOKIES_CONSENT","essential","",""],["set","window.scrollTo","noopFunc"],["cookie","fig_save_consent","iTTPgpSWqAGGcd3vV88zNDbHsABxE1hB","1year"],["cookie","euconsent-v2","CPubvkAPubvkAAHABBENDMCgAAAAAAAAAB5YAAAAAAAA.YAAAAAAAAAAA","1year"],["cookie","PUR_SUBSCRIPTION","PREMIUM"],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false}","1year"],["cookie","viucom-cookie-accept","[\"technical_necessary\"]"],["cookie","BN.User.CookieConsent","CAE%3D"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:6}","1year"],["click",[".cmp__dialog-footer-buttons > .is-secondary"]],["cookie","euconsent-v2","CP2KIMAP2KIMAAHABBENAcEgAAAAAAAAAAiQAAAAAAEEoAMAARBqDQAYAAiDUKgAwABEGopABgACINQ6ADAAEQaiEAGAAIg1BIAMAARBqGQAYAAiDUAA.YAAAAAAAAAAA","1year","","domain","softonic.com"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"]],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["local","isTrackingAllowed","false"],["local","trackingAllowedOrDeniedAt","$currentISODate$"],["cookie","gsbbanner","closed"],["local","cookies","{\"essential\":true,\"performance\":false,\"marketing\":false}"],["local","cookieManagement","{\"googleAnalytics\":false,\"facebook\":false}"],["local","legalsAccepted","true"],["cookie","cookieBasicConsent","accepted","",""],["cookie","cookiePolicyAcceptedDate","$currentISODate$"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0004%3A0%2CC0003%3A0","","","domain","ted.com"],["cookie","cookie_4_cookie","%7B%22onswingers%22%3Atrue%2C%22google-analytics%22%3Afalse%7D","","","domain","onswingers.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","COOKIE_CONSENT","%7B%22ANALYTICS%22%3Afalse%7D","","","domain","zus.pl"],["cookie","COOKIE_CONSENT_EZUS","{\"FUNCTIONAL\":true,\"ANALYTICS\":false}","","","domain","zus.pl"],["local","reduxStore","{\"tracking\":{\"consents\":{\"All\":false,\"functional\":false,\"Segment.io\":true},\"dialog\":{\"open\":false,\"dirty\":false},\"isConfigured\":true},\"loyalty\":{\"hasSeenLoyaltyPage\":false}}"],["cookie","cookify","eyJuZWNlc3NhcnkiOnRydWUsIm1hcmtldGluZyI6ZmFsc2UsInZpZXdlZCI6dHJ1ZX0=","1year"],["cookie","eduskunta_cookie_consent","cookie-consent_rejected","5259487"],["local","consent","{\"statistics\":false}"],["cookie","elli_cookie_consent","[\"ESSENTIAL\"]","1year"],["cookie","p_cc","min","1year"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["cookie","cookie_consent","eyJpdiI6ImwwWXVzYitiUmpWSDJmMWtkdHMvanc9PSIsInZhbHVlIjoicERPYnN6akRVbCttQVBaSHhMTzd3TW4xZGJTVWxqK2JwTlNYWjhlZ29JanVXOWdQU2x5RVhaRVpuR0l3QjBYOSIsIm1hYyI6ImM4YmU4OTYzZjYwODEyMmRlMmFmZjU1ZmE0YjcyZDA0ZmQ2MmEyOWZhNjA5NzA4ZGQwOWY2NzgyNjEwOTBhMDAiLCJ0YWciOiIifQ%3D%3D","1year","","reload","1"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",[".cookie-layer-dialog button.confirm-selection"]],["cookie","urlando_consent","{\"analytics\":false,\"marketing\":false,\"timestamp\":\"$currentISODate$\"}"],["click",["#meru-cm button.meru-cc__bn[aria-label=\"Reject All\"]"],"","2000"],["cookie","consent:cookie","{\"essentialCookies\":true,\"marketingCookies\":false,\"analyticCookies\":false,\"consentStatus\":\"Rejected\",\"id\":\"\"}","","","domain",".garuda-indonesia.com"],["local","cookies","agree"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","cookieconsent_status","deny","",""],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["button[aria-label=\"Essential only cookies\"]"]],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","allowCookies","{\"uvc\":true,\"__cfduid\":true}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A1","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","ConsentChecked","{\"userHasSetCookies\":true,\"functionalityCookies\":true,\"statisticCookies\":false,\"marketingCookies\":false}","","","reload","1"],["local","appconsent","{\"consents\":{},\"i18n\":{},\"ui\":{},\"vendorlist\":{},\"CMP_VERSION\":10,\"xchange\":{},\"events\":[],\"client\":{\"externalIds\":{},\"floatingPurposes\":[{\"id\":\"\",\"version\":0}],\"floatingPurposesConsent\":[{\"extra_id\":\"\",\"type\":0,\"given_at\":null,\"version\":0}]},\"consentstring\":\"CPzBFAAPzBFAAACAKAFRDUCoAAAAAH_AAAqIIzNF_H_dSSNj8X5_Yft0eY1P5dAz7uQxBhaJg6QFyBLEsJwXwmAIIEnqAKgKGBIEskJAIQBlCAHABUEAYIEBISGMAEAQIQAAJiAEEEERAmJICBBJG4AgEAIQglgCABQAgAsESFsoQMhAAIAABUJAAAgggIABAgAIBDAAQAAAAAAAAgAAEAAAAAAAAAAEABBHYAkw1LiABsiAkJpAwigRAjCIICKBQAAACQMEAACQIAlBGASgwAQAgRQAEBAAAAFEAAAAAAIAEIAAgACBAABAIBAAAABAAAAAQAAAgAIAQAAAABADAEAABAAAAAAACAECEIAAIACAgAAgAEAIAAAAAAIBAIBAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAgAAAA.YAAAAAAAAAAA\",\"consentstringUpdatedAt\":{}}"],["cookie","cookiepreferences","necessary#true|marketing#false"],["cookie","privacy_consent","%7B%22essentials%22%3Atrue%2C%22statistics%22%3Afalse%2C%22marketing%22%3Afalse%2C%22maps%22%3Atrue%2C%22youtube%22%3Atrue%7D"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["click",[".cmp-scroll-padding .cmp-info[style] #cmp-paywall #cmp-consent #cmp-btn-accept"],"","2000"],["click",["button#pt-accept-all"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["cookie","amcookie_allowed","0","",""],["local","am-last-cookie-acceptance","$now$"],["click",[".privacy-popup > div > button"],"","2000"],["local","cookie_setting","{\"analytical_cookies\":false,\"functional_cookies\":true}"],["cookie","rwc","%7B%22data%22%3A%5B%7B%22code%22%3A%22analytics%22%2C%22permissions%22%3A%5B%5D%7D%2C%7B%22code%22%3A%22marketing%22%2C%22permissions%22%3A%5B%5D%7D%5D%2C%22common%22%3A%7B%22accepted%22%3A1703366235541%7D%7D"],["click",[".didomi-continue-without-agreeing"],"","1000"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["cookie","SEBConsents","%7B%22version%22%3A%222%22%2C%22consents%22%3A%7B%22mandatory%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%2C%22simplified_login%22%3Atrue%7D%7D"],["cookie","CookieConsentLevel","functional_analytics"],["cookieAndReload","CookieNotificationSeen","1","",""],["cookie","bkpolicy","aceptacion=selectiva//tecnicas=si//personalizacion=si//analiticas=no//publicitarias=no//version=0","","","domain","bankinter.com"],["cookie","cookie-policy-agreement","%7B%22REVISION%22%3A20%2C%22consentLevel%22%3A1%7D"],["local","persist:privacy","{\"allowExternalContent\":\"false\",\"allowTracking\":\"false\",\"allowFunctionalCookies\":\"true\",\"allowRequiredCookies\":\"true\",\"showConsentBanner\":\"false\",\"_persist\":\"{\\\"version\\\":-1,\\\"rehydrated\\\":true}\"}"],["cookie","orejime","{\"matomo\":false,\"youtube\":true}"],["local","cookieSettings","{\"fullOptIn\":false,\"googleAnalytics\":false,\"facebookTrackingPixel\":false,\"googleAds\":false}"],["cookie","CookieConsentV2","YES%2CTOI","","","domain","matkahuolto.fi"],["cookie","CookieConsent","mandatory|external"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","cc_cookie","{\"categories\":[\"necessary\"],\"level\":[\"necessary\"],\"revision\":1,\"data\":null,\"rfc_cookie\":true,\"consent_date\":\"1\",\"consent_uuid\":\"1\",\"last_consent_update\":\"1\"}"],["cookie","dp_cookieconsent_status","{\"status\":\"approved\",\"checkboxes\":[{\"name\":\"statistics\",\"checked\":false},{\"name\":\"marketing\",\"checked\":false},{\"name\":\"functional\",\"checked\":true},{\"name\":\"read-speaker\",\"checked\":true}]}"],["click",["button.decline-all"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",["button[id=\"ue-accept-notice-button\"]"],"","2000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-accept-all-button\"]"],"","1000"],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:true}"],["cookie","pleaseFix.privacy","{%22analyticsCookie%22:false%2C%22personalisationCookie%22:false%2C%22targetedAdvertisingCookie%22:false%2C%22multimediaPlayerCookie%22:true}"],["click",["button[action-name=\"agreeAll\"]"],"","1000"],["cookie","consentUUID","798788d9-0aa9-4d39-b8f0-edb272b7ca39_32_38"],["cookie","consentUUID","9a37eb15-cd55-4e72-9073-e7c42c5998fd_32_38"],["cookie","consentUUID","a33808b0-2dce-4060-80a8-0e9d829383ef_34_38"],["cookie","consentUUID","8717f4cd-f101-4527-9818-21e1be78a1ef_32_38"],["cookie","consentUUID","8ec72931-7f30-41ee-8e7a-3eeed042376e_32_33_38"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["when-visible:button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Reject all\"]"],"","1000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["cookie","CONSENTMGR","c1:0|c6:0|c9:0|ts:1718751098255|consent:false|id:01902d7e715a00551abb1b4878180206f003606700fb9","","","domain",".tedbaker.com"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["set","__tcfapi_user_acctepted","true"],["local","df-cookies-allowed","{\"functional\":true,\"analytical\":true}"],["click",["button[title=\"Godkänn alla cookies\"]"],"","1000"],["click",["button[title=\"I Agree\"]"],"","1000"],["click",["button[title=\"Hyväksy kaikki\"]"],"","1000"],["click",["button[aria-label=\"Allow essential cookies only\"]"],"","1000"],["click",["button[title=\"Accepter\"]"],"","1000"],["click",["button[title=\"Accept All & Close\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year","","domain","posti.fi"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0003%3A1%2CC0002%3A0%2CC0004%3A0%2CC0005%3A0","1year","","domain","posti.fi"],["click",["button#btn-gdpr-accept"],"","1500"],["cookie","boards-eu-gdpr","eu","","","domain","ignboards.com","reload","1"],["click",["button.button__acceptAll"],"","1000"],["click",["custom-button[id=\"consentAccept\"]"],"","1000"],["cookie","ck","bbc3afa1f99650a097dc655e829ea82db262c98c%7Ee452fcf3a43bf2d79554343150020333","","","reload","1"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","_pm_datenschutz_cookie","80ce7170aa:false;4b086eb24b:true;3a0521a8ad:false","","","reload","1"],["cookie","cookieAccepted","required,functional","","","reload","1"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["cookie","UBI_PRIVACY_AA_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_ADS_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_CUSTOMIZATION_OPTOUT","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_POLICY_ACCEPTED","true","","","domain","ubi.com"],["cookie","UBI_PRIVACY_POLICY_VIEWED","true","","","domain","ubi.com"],["click",["a.cmptxt_btn_yes"]],["click",[".cmp-accept"],"","2500"],["click",[".cmp-accept"],"","3500"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","ClickMed_cookie_consent","1-e18b7d57b26905f5036b3beb3df83214","","","reload","1"],["cookie","consent-policy","{\"ess\":1,\"func\":0,\"anl\":0,\"adv\":0,\"dt3\":1,\"ts\":99535825}"],["click",["a.cookie-permission--accept-button"],"","1600"],["click",["button.pixelmate-general-deny"],"","1000"],["click",["a#cookies-consent-essential"],"","1000"],["cookie","cookie_consent_v1","reject_all"],["click",["button[aria-label=\"Close\"]"],"","1000"],["cookie","FMI_COOKIE_CONSENT","%7B%22ts%22%3A%221970-01-01T00%3A00%3A00.000Z%22%2C%22allow%22%3A%7B%22necessary%22%3A%7B%22fmi_necessary%22%3A1%7D%2C%22preferences%22%3A%7B%22fmi_preferences%22%3A1%7D%2C%22analytics%22%3A%7B%22rs%22%3A1%2C%22userneeds%22%3A2%7D%2C%22other%22%3A%7B%22youtube%22%3A1%2C%22fyrebox%22%3A1%7D%7D%7D","1year"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["a[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","consentCookieV2","{\"consentAnalytics\":false,\"consentAds\":false,\"functionality_storage\":true,\"security_storage\":true,\"personalization_storage\":true,\"ad_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false,\"analytics_storage\":false}","15778476"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["click",["button[id=\"userSelectAll\"]"],"","1000"],["cookie","cookies_consent_disclaimer","closed","","","reload","1"],["cookie","cookieConsent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","sgp-cp-acceptance","true","",""],["local","cookies-consent-674994311cb8576b78bbaad6","{\"functional\":true,\"performance\":false,\"marketing\":false}"],["click",["button.CybotCookiebotDialogBodyButton"],"","1000"],["cookie","orejime","{\"functional\":true,\"analytical\":false,\"marketing\":false,\"targeting\":false,\"analytical_and_marketing_and_targeting\":false}"],["click",["button#btn-reject-all"],"","1000"],["click",["button[data-consent-trigger=\"1\"]"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","klaro","{\"awin\":false,\"bing\":false,\"google-ads-conversion\":false,\"adobe-typekit\":true,\"amplitude\":false,\"google-analytics\":true,\"gtm\":true,\"vwo\":true,\"hotjar\":false}"],["click",["button.cm-btn-accept"],"","1000"],["local","lw-cookie-policy-preferences","{\"mandatory\":true,\"functional\":false,\"analytical\":false,\"lastModified\":$now$}"],["cookie","cookiesPolicy","{\"analytics\":false,\"marketing\":false,\"functional\":false,\"essential\":true}"],["cookie","cookie-agreed-version","1.0.0"],["click",["button#button-accept-necessary"],"","1500"],["click",[".open > ng-transclude > footer > button.accept-selected-btn"],"","1000"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:0%7Cc7:0%7Cc8:0%7Cc9:0%7Cc10:0%7Cc11:0%7Cc12:0%7Cc13:0%7Cc14:0%7Cc15:0%7Cc16:0%7Cts:1771500110005%7Cconsent:true"],["click",["button[title=\"Jag godkänner\"]"],"","1000"],["cookie","nlportal.cookieConsent","basis"],["click",["button#DenyAll"],"","1000"],["click",["button.gdpr-btn.gdpr-btn-white"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","gdpr_preferences","{\"consent\":false,\"pref\":{\"analytics\":0,\"targeting\":0,\"thirdparty\":0},\"ts\":1}"],["cookie","LeetchiRGPDCookie","{\"security\":true,\"analytics\":false,\"marketing\":false}"],["click",["button#cm-btnRejectAll"],"","1000"],["cookie","siwa-cb","media=true,essentials=true"],["click",["button.cky-btn-reject"],"","1000"],["cookieAndReload","cookie_prod","1","",""],["cookie","cookie_time_prod","$now$"],["click",["button[title=\"Accettare e continuare\"]"],"","1000"],["click",["button[name=\"rejectAll\"]"],"","1000"],["click",["button.env-button--primary"],"","1000"],["cookie","_cfy_cc","%7B%22Consents%22%3A%7B%22essential%22%3Atrue%2C%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%7D%7D","","","reload","1"],["cookie","cookieConsent","functional=1&analytics=0&marketing=0&updated=1","","","reload","1"],["click",["button[data-testid=\"cookie-modal-actions-decline\"]"],"","1000"],["click",["button[aria-label=\"Godkänn alla\"]"],"","1000"],["cookie","COOKIE_CONSENT","ALLOW_REQUIRED","","","reload","1"],["click",["button[data-testid=\"reject-all-cookies-button\"]"],"","1000"],["cookie","cookie_flag","{\"necessary\":1,\"analytics\":0}"],["click",["div.rejectLink___zHIdj"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button#pgwl_pur-option-accept-button"],"","1800"],["click",["a.disable-cookies"],"","1000"],["click",["button.btn_cookie_savesettings"],"","500"],["click",["button.btn_cookie_savesettings"],"","750"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["cookie","waconcookiemanagement","setwcmmints1"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a[data-button-action=\"essential\"]"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["session","_pv_CookieOptInt","closed"],["click",["div[onclick=\"javascript:ns_gdpr();\"]"],"","1000"],["click",["button.cookies-banner__button"],"","1000"],["click",["button#btn-accept-required-banner"],"","1000"],["click",["button.acbut.continue"],"","1000"],["cookie","EtherFiGDPR","{\"functionalEnabled\":true,\"analyticsEnabled\":false}"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["local","user_cookies_acceptance","{\"necessary\":true,\"analytics\":false,\"functional\":false,\"marketing\":false}"],["local","policyAccepted","true"],["local","policyAcceptedDate","$currentDate$"],["click",["a#CookieBoxSaveButton"],"","1000"],["cookie","cb_permissions","[\"Notwendige\"]"],["click",["a[onclick=\"consentLayer.buttonAcceptMandatory();\"]"],"","1000"],["cookie","cookieControlPrefs","[]"],["cookie","cookieConsent","{\"necessary\":true,\"analytics\":false,\"personalize\":false,\"marketing\":false}"],["click",["button.js-deny"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["button#consentRefuseAllCookies"],"","1000"],["click",["button[data-cookie-consent-accept-necessary-btn]"],"","1000"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",["button.accept-all"]],["click",["div.tvp-covl__ab"],"","1000"],["click",["a.-confirm-selection"],"","1000"],["cookie","privacy","{\"cga\":0,\"cgc\":0,\"cfb\":0,\"cfb_share\":0,\"cvwo\":0}"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["cookie","cookieconsent_mode","[]"],["click",["button#accept-all-gdpr"],"","2800"],["cookie","fs-cc","%7B%22id%22%3A%22CtPFSrvSu0U7lxOz8lYFN%22%2C%22consents%22%3A%7B%22analytics%22%3Afalse%2C%22essential%22%3Atrue%2C%22marketing%22%3Afalse%2C%22personalization%22%3Afalse%2C%22uncategorized%22%3Afalse%7D%7D"],["cookie","_pCookiesP","1","",""],["cookie","_pCookies","[\"2\",\"3\",\"1\"]"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["click",["button#consent_wall_optout"],"","1000"],["click",["button.cc-button--rejectAll"],"","","1000"],["click",["a.eu-cookie-compliance-rocketship--accept-minimal.button"],"","1000"],["click",["button[aria-label=\"dismiss cookie message\"]"],"","1000"],["click",["mon-cb-main >>> mon-cb-home >>> mon-cb-button >>> button[aria-label=\"Tillad kun nødvendige cookies\"]"],"","1000"],["click",["div#cookiescript_button_continue_text"],"","1000"],["click",["button[data-testid=\"cmp-revoke-all\"]"],"","1000"],["cookie","cookieInfo","ja"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["cookie","__w_cc","{\"preferences\":false,\"analysis\":false,\"marketing\":false}"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["cookie","toc_cookie_consent","strictly_necessary"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","gnb-cookie-agree","agree"],["click",["button.tarteaucitronDeny"],"","1800"],["click",["div.new-cookies__btn"],"","1000"],["cookie","neoCookieConsent","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","cookies-preferences","{\"functionalCookies\":true,\"analyticalCookies\":false,\"marketingCookies\":false}"],["click",["a[data-ref-origin=\"POLITICA-COOKIES-DENEGAR-NAVEGANDO-FALDON\"]"],"","1000"],["local","consentInteraction","true"],["local","consentSettings","{\"essential\":true,\"embeds\":true}"],["click",["button#consent-reject-all"],"","1000"],["click",["button[aria-label=\"Reject\"]"],"","1000"],["click",["mon-cb-main >>> mon-cb-home >>> mon-cb-button[e2e-tag=\"acceptAllCookiesButton\"]"],"","1000"],["cookie","pow-cookie-cats-34421","[]","","","reload","1"],["cookie","OptanonConsent","groups=0:1","1:0","2:0","3:0","1year"],["cookie","_deCookiesConsent","[%22needed%22]"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["click",["button[aria-label=\"Rechazar\"]"],"","1000"],["click",["button#axeptio_btn_dismiss"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["cookie","tarteaucitron","!gajs=false!googletagmanager=false!facebook=false!twitter=false!dailymotion=false!vimeo=false!youtube=false"],["click",["button#no_consent_btn"],"","1000"],["click",["a.aanvaarden.green.active"],"","1000"],["click",["button[aria-label=\"Seulement nécessaire\"]"],"","1000"],["cookie","consent","false_false_true"],["cookie","ignore_consent","true","",""],["cookie","__cc_prefs","{\"saved\":true,\"events\":{\"cc_necessary_given\":0,\"cc_tracking_given\":0},\"date_accepted\":\"1\"}"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6dHJ1ZSwiaW1wbGljdCI6ZmFsc2UsInJlZ2lvbiI6IiIsInRva2VuIjoiRGxJaWVvNzVCWmNubFQ1eHlPRmNlaUV4cjZnWVROajhjQVd6OWdVQW9IT1pGSzhyNGlyMDZiYjhTNkNuOWc0bCIsInRpbWVzdGFtcCI6IjIwMjUtMDItMjNUMjA6NTc6MzkuMzYyWiIsImFsbEFsbG93ZWQiOmZhbHNlLCJjYXRlZ29yaWVzIjpbMSwyXSwidmVuZG9ycyI6W10sInNlcnZpY2VzIjpbXX0=","1year"],["click",["a#r-cookies-wall--btn--accept"],"","1000"],["cookie","Coway_Cookie_Acceptance","Coway_Cookie_Acceptance"],["click",["button.tm-button.secondary-invert"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["cookie","_cc_20240307","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_storage\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","acceptCookiePolicyDate","-1317055050"],["cookie","acceptCookiePolicy","0","",""],["cookie","sg_cookie_settings","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["body > div[class=\"x1n2onr6 x1vjfegm\"] div[aria-hidden=\"false\"] > .x1o1ewxj div[class]:last-child > div[aria-hidden=\"true\"] + div div[role=\"button\"] > div[role=\"none\"][class^=\"x1ja2u2z\"][class*=\"x1oktzhs\"]"]],["click",["button.sp-dsgvo-privacy-btn-accept-nothing"],"","1000"],["cookie","zoner-cookies-consent-v1","{\"necessary\":true,\"functional\":false,\"analytical\":false,\"marketing\":false}"],["cookie","dsgvo_preferences","{\"cookiebanner\":1,\"dsgvo_statistics\":\"0\",\"dsgvo_marketing\":\"0\",\"dsgvo_external_3rd_party_youtube\":\"1\"}","","reload","1"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["[id=\"CybotCookiebotDialogBodyButtonDecline\"]"],"","2000"],["click",["button#acceptCookies"],"","1000"],["cookie","entrio_cookie","[{\"title\":\"Necessary\",\"id\":\"REQ\",\"checked\":true},{\"title\":\"Statistics\",\"id\":\"STATS\",\"checked\":false},{\"title\":\"Marketing\",\"id\":\"MARK\",\"checked\":false}]"],["local","privacySettings","{\"consent\":true,\"additionalSettings\":{\"preferences\":true,\"statistics\":false,\"marketing\":false},\"version\":2}"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["local","cookie-banner-accepted","true"],["local","cookie-banner-preferences","{\"necessary\":true,\"performance\":false,\"functional\":true,\"targeting\":false}"],["cookie","consent-policy","%7B%22ess%22%3A1%2C%22func%22%3A1%2C%22anl%22%3A0%2C%22adv%22%3A0%2C%22dt3%22%3A1%2C%22ts%22%3A29230412%7D","1year"],["click",["div#continueWithoutAccepting"],"","1000"],["click",[".cookie-banner--open button[data-variant=\"primary\"] + [data-variant=\"primary\"]"],"","1000"],["cookie","cookie_consent","[\"EssentialCookies\"]","","","reload","1"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["#CybotCookiebotDialogBodyButtonDecline"]],["click",["#onetrust-reject-all-handler"],"","1000"],["local","cookieconsent","{\"consents\":[\"ESSENTIAL\"]}"],["cookie","ixo_cookie_consent","{\"essential\":true,\"analytics\":false,\"functional\":false}"],["click",["#notice button[title=\"Godkänn alla\"]"]],["click",["button.cky-btn-accept"]],["click",["#cmpwrapper >>> .cmpboxbtnyes"]],["click",[".js-accept-all"],"","1000"],["local","duckaiRetentionBrowserPromo","{\"dismissed\":true,\"firstShown\":true,\"newChatsSinceShown\":0,\"learnMoreChatId\":null}"],["click",["#cookieConsentModal.show .js-cookie-configuration-button .btn-primary"],"","2000"],["click",["input[id=\"cookie_ønskeliste-og-andre-funksjoner\"]:not(:checked)"],"","2500"],["click",["xpath://button[@class=\"btn btn-primary js-offcanvas-cookie-submit\"][normalize-space(.)=\"Lagre\"]"],"","3000"],["local","VERSION_CU","{\"version\":13,\"date\":\"$currentISODate$\"}"],["click",["#onetrust-accept-btn-handler"]],["click",["when-visible:.gdpr-modal__button--accept"]],["cookie","cookieyes-consent","consent:yes,action:yes,necessary:yes,functional:yes,analytics:no,performance:no,advertisement:no,other:no","1year"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["set","mb.advertisingShouldBeEnabled","false"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopEvalIf","disable_copy"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopOnRead","nocontextmenu"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopOnWrite","document.onmousedown"],["stopOnWrite","document.onselectstart"],["set","disableselect","trueFunc"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopScript","document.onselectstart"],["stopOnRead","document.ondragstart"],["set","x5engine.utils.imCodeProtection","null"],["stopInterval","_0x"],["stopScript","jQuery","contextmenu"],["stopOnRead","document.onkeypress"],["stopInterval","debugger"],["stopScript","addEventListener","ctrlKey"],["stopOnWrite","nocontext"],["stopScript","disableselect","reEnable"],["set","disableSelection","noopFunc"],["stopScript","reEnable","killcopy"],["stopListener","/contextmenu|keydown|keyup|copy/"],["stopListener","copy","Source"],["stopListener","copy","pagelink"],["set","securityTool.disableRightClick","noopFunc"],["set","securityTool.disableF12","noopFunc"],["set","securityTool.disableCtrlP","noopFunc"],["set","securityTool.disableCtrlS","noopFunc"],["set","securityTool.disablePrintScreen","noopFunc"],["set","securityTool.disablePrintThisPage","noopFunc"],["set","securityTool.disableElementForPrintThisPage","noopFunc"],["set","navigator.userAgent",""],["set","console.clear","undefined"],["removeAttribute","oncontextmenu","a#download_link","stay"],["stopListener","/keydown|mousedown/"],["set","document.oncontextmenu","trueFunc"],["stopOnWrite","disable_keystrokes"],["stopScript","check","debugger"],["removeText","script","preventDefault"],["stopScript","AudiosL10n"],["stopListener","/contextmenu|copy/"],["stopScript","jQuery","keyCode"],["removeText","script","debugger"],["removeText","script","contextmenu"],["stopListener","mouseleave"],["stopEvalIf","String.fromCharCode"],["set","devtoolsDetector.launch","noopFunc"],["set","document.onmousedown","null"],["set","document.oncontextmenu","null"],["answerFetch","googlesyndication"],["stopListener","/cut|copy|paste|contextmenu/"],["stopScript","document.onmousedown","disableclick"],["removeText","script","oncontextmenu"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopListener","keydown","123===i"],["removeText","script","/devtoolsDetector|keyCode|preventDefault/"],["stopListener","keydown","key"],["stopListener","/copy|selectstart/","return"],["stopListener","contextmenu","/preventDefault|pointerType/"],["removeAttribute","oncontextmenu","#lyrics[oncontextmenu]","complete"],["stopListener","contextmenu","[native code]","elements","#__next"],["stopListener","contextmenu","","elements","img[no-copy=\"true\"]"],["stopListener","contextmenu","preventDefault","elements",".viewer-container"],["removeText","script",".preventDefault()","includes","contextmenu"],["removeAttribute","onmousedown|onselectstart|oncontextmenu",".article","complete"],["set","document.oncopy","undefined"],["removeAttribute","oncopy",".articles-content[oncopy]","complete"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopAlerts"],["set","ads_enabled","true"],["stopTimeout","adsbygoogle"],["stopTimeout","googlesyndication"],["local","adBlockedModal:lastDismiss","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopTimeout","whetherdo"],["removeText","script","raptiveAdblockDetected"],["stopListener","blur"],["stopOnWrite","addLink"],["stopTimeout","check","100"],["stopOnRead","addLink"],["set","Drupal.behaviors.detectAdblockers","noopFunc"],["stopOnWrite","adBlockDetected"],["stopTimeout","Adblocker","10000"],["set","adBlockFunction","trueFunc"],["stopOnWrite","ABDSettings"],["stopScript","document.addEventListener","alert"],["set","isAdblockDisabled","true"],["stopTimeout","()","1000"],["stopScript","document.getElementById","undefined"],["stopOnRead","Date.prototype.toUTCString"],["removeAttribute","oncontextmenu|onkeydown|onmousedown"],["stopScript","$","load"],["stopScript","eval","abd"],["stopScript","jQuery","ai_adb"],["stopOnRead","alerte_declanchee"],["set","adBlock","false"],["stopListener","contextmenu","a"],["stopListener","/contextmenu|selectstart/"],["stopTimeout","google_jobrunner"],["stopInterval","visibility","1000"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","canRunAds"],["stopScript","eval","isNaN"],["removeAttribute","oncontextmenu|onselectstart|onselect|ondragstart|ondrag","body"],["removeAttribute","oncontextmenu|ondragstart|onselectstart","body"],["removeAttribute","oncopy|oncontextmenu|onselectstart|onselect|ondragstart|ondrag|onbeforeprint|onafterprint","body"],["stopInterval","modal"],["removeText","script","/contextmenu|wpcp/"],["stopScript","disable_hot_keys"],["stopOnRead","append_link"],["stopTimeout","pgblck"],["stopOnWrite","admrlWpJsonP"],["stopScript","$","/getScript|error:/"],["stopListener","error"],["stopOnRead","addCopyright"],["stopListener","selectstart"],["stopOnRead","copy_div_id"],["stopOnRead","LBF.define"],["set","SD_BLOCKTHROUGH","true"],["stopInterval","offsetHeight"],["stopInterval","adsbygoogle"],["stopOnRead","b2a"],["removeAttribute","oncontextmenu|onkeydown|onselectstart"],["stopScript","$","\"input\""],["stopScript","$","test"],["stopScript","stopPrntScr"],["set","document.ondragstart","trueFunc"],["set","document.onselectstart","trueFunc"],["replaceText","style",".np{",".dummy{","condition","@media print"],["removeText","script","/disableclick|devtool/"],["removeAttribute","oncontextmenu|ondragstart|ondrop|onselectstart","[oncontextmenu]","complete"],["stopScript","console.log","document.referer"],["stopOnRead","kan_vars.adblock"],["stopTimeout","gnt_mol_oy"],["stopScript","ab_tests"],["stopListener","mouseleave","scribd_ad"],["removeText","script","reEnable"],["stopScript","document.addEventListener","copy"],["stopScript","checkAdblockBait"],["fastInterval","Clipboard","1000","0.001"],["stopScript","wccp_pro_iscontenteditable"],["set","document.oncontextmenu","true"],["removeText","script","initPopup"],["stopTimeout","Premium"],["stopOnStack","console.clear"],["stopOnRead","googletag"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["removeText","script","ab927c49cf1b"],["stopOnRead","nitroAds"],["click",[".z_share_popover div.gap_2 > button.mt_24px.rounded_100vh + button.text_tint.disabled\\:opacity_0\\.4.h_50px"]],["local","halfSheetAppBannerDismissed","{\"halfSheetAppBannerDismissed\":{\"expiration\":2000000000000,\"data\":true}}"],["removeText","script","checkAdsBlocked"],["click",["#com-onboarding-OnboardingWelcomeModal__title + div .com-a-Button--dark"]],["stopTimeout","detect_modal"],["removeText","script","window.location.href"],["removeAttribute","onselectstart|oncopy","body","complete"],["local","/^freeVideoFriendly/","$remove$"],["replaceArgument","Storage.prototype.setItem","0","json:\"freeVideoFriendly\"","condition","freeVideoFriendlySlug"],["click",[".dig-Modal:has(div[data-testid=\"digTruncateTooltipTrigger\"]) > .dig-Modal-close-btn"],"","2000"],["stopListener","mousedown","function(t)"],["set","Object.prototype.dbskrat","true"],["local","xvmDialogLastShown","$now$"],["click",[".com-onboarding-OnboardingWelcomeModal__button-wrapper > .com-a-Button--dark"]],["replaceText","script","CopyrightLayer","abc"],["removeClass","modal-open","body","stay"],["removeClass","body","no_scroll","complete"],["cookie","FTR_Article_PageView","2","",""],["local","aichatPromoDismissal","{\"promoReleaseDate\":\"2026-01-05\",\"dismissedPromos\":[\"subscription\",\"browserUpsell\"],\"allPromosDismissed\":true}"],["click",["main div[data-theater-mode] button[type=\"submit\"]"],"","1000"],["stopTimeout","typeof loadElement"],["replaceText","script","countdown <= 0","countdown => 0"],["local","adBlockPromptDismissedAt","$now$"],["click",["button#b"],"","1750"],["removeText","script","location.pathname","includes","hv="],["replaceText","script","> 0","< 0","includes","clearInterval"],["removeText","script","/wpcp|contextmenu|unselectable/"]],"sites":{"cleveland.com":[0],"mandatory.com":[0],"musicfeeds.com.au":[0,365],"pgatour.com":[0],"totalbeauty.com":[0],"tieku.fi":[1,402,403],"jongcdenv.be":[2],"compravo.de":[3],"perpedale.de":[3],"tillit-bikes.shop":[3],"wolff-mueller.de":[4,489],"tui.se":[5],"az-renovation.fr":[6],"desrayaud-paysagistes.com":[6],"hotel-aigoual.com":[6],"hotel-restaurant-pau.com":[6],"institut-bio-naturel-nice.fr":[6],"saintjoursexpertmaritime.com":[6],"laptophardware.hu":[7],"paplanvilag.hu":[7],"kaggle.com":[8],"aruba.com":[9],"audi-mediacenter.com":[10,11,12],"proficient.fi":[13],"fups.com":[14,43],"babyshop.com":[15,16,17],"ivyexec.com":[18],"toshiba-aircondition.com":[19],"systemfala.pl":[20],"volonclick.it":[21],"herzum.com":[22],"tester.userbrain.com":[22],"free.navalny.com":[23],"softlist.com.ua":[23],"matkahuolto.fi":[24,488],"confused.com":[25],"bhw.de":[26],"pc-canada.com":[27],"riacurrencyexchange.es":[28],"delawareconsulting.com":[29],"purefiji.cz":[30,31,32],"vitalvibe.eu":[30,31,32],"emr.ch":[33,34],"gasolinapromociones.bridgestone.es":[35],"bremerhaven.de":[36],"penta.cz":[37,38],"sendasmile.de":[39],"smart.com":[40],"mora.hu":[41],"fabrykacukiernika.pl":[42,176],"ubisoft.com":[44,45,47,48],"store.ubisoft.com":[46,49],"authedu.mosreg.ru":[50],"tekniikkaosat.fi":[51],"neokyo.com":[52],"imazing.com":[53,54],"jeger.pl":[55],"taiwantrade.com":[56],"petcity.lt":[57,58,59,233],"blablacar.com.ua":[60],"blablacar.ru":[60],"meinspielplan.de":[61,221],"okimono.nl":[62],"uhrzeit123.de":[63,221],"converse.com":[64,205],"ielts.com.au":[65],"makeronline.com":[65],"enescofrance.com":[66,211],"intermatic.com":[67],"argenta.be":[67,704,705],"pccomponentes.it":[68],"d5render.com":[69],"nhghealth.com.sg":[70],"reforge.com":[71,346],"ogladajanime.pl":[72],"vivaldi.com":[73],"wobit.com.pl":[74],"electronicacerler.com":[75,76,77],"vinusta.com":[78],"grandprixradio.nl":[79,80,93,188,284],"inspections.vcha.ca":[81],"producthunt.com":[82],"drewag.de":[83,86,186],"buf.build":[84],"amai.tw":[85],"mkup.tw":[85],"shingfangpastry.com":[85],"dillingen.bayernlab.bayern.de":[87,239],"ally.com":[88],"amcoustics.com":[89],"animaze.us":[90],"merrell.pl":[90,91],"moemax.bg":[90],"patricia.bg":[90,91],"weekend.ee":[90],"projectenglish.com.pl":[92,258],"sketch.metademolab.com":[94],"polizei.bayern.de":[95,96],"lanidor.com":[97,98,99,100],"westhost.com":[101],"justanswer.com":[102],"sigma-foto.de":[103,105,106,107],"1a-sehen.de":[104],"kjell.com":[108],"ratemyprofessors.com":[109],"carsupermarket.com":[110],"knitted-anatomy.at":[111,112],"leoschilbach.de":[111,371],"aubi-plus.de":[113],"aiconsultores.com":[114],"akaanseutu.fi":[114],"opendoors.fi":[114,115,116],"orivedensanomat.fi":[114],"ttisi.nl":[114],"autohero.com":[117],"bgld.wifi.at":[118],"heatstore.eu":[118],"bigcheese.software":[119],"retailmarketingpartner.nl":[119],"rijkenis.nl":[119],"huutokaupat.com":[120],"dozapteka.pl":[121,122],"sshoc.eu":[123,124,126,128,130],"restore.bg":[125],"bancobpm.it":[127,129],"sexeo.de":[131],"natlawreview.com":[132],"openfiler.com":[132],"polymtl.ca":[133],"omnipedia.app":[133,577],"bagosport.cz":[134],"dilynakotle.cz":[134],"deutsche-alpenstrasse.de":[135],"insiderwire.com":[135],"tierklinik-hofheim.de":[136,137,138],"mein.vav.at":[139],"coolermaster.com":[140],"akustik-projekt.at":[141],"catolet.de":[141],"dagvandewebshop.be":[141],"der-puten-shop.de":[141],"eheizung24.de":[141],"fidlock.com":[141],"fluidmaster.it":[141],"j-koenig.de":[141],"lenox-trading.at":[141],"mellerud.de":[141],"novagenics.com":[141],"ojskate.com":[141],"pruegeltorten.tirol":[141],"sammlershop24.de":[141],"travelite.com":[141],"trendpet.de":[141],"hifitest.de":[142],"ford.dk":[143],"case-score.com":[144,283],"roadworksscotland.org":[145],"toll.no":[146],"context.news":[147],"flamecomics.xyz":[147,838],"senda.pl":[148],"xcen.se":[149],"zsgarwolin.pl":[150,636],"limehd.tv":[151],"takealot.com":[152],"starofservice.com":[153],"lifemiles.com":[154,247,273],"tradingview.com":[155],"derma-line.gr":[156],"vlachakis-systems.com":[156],"works-hellas.com":[156],"sneltoner.nl":[157],"dacapopress.com":[158,159],"xham.live":[160],"xhamster19.com":[160],"xhamster3.com":[160],"59northwheels.se":[161],"kamera-express.be":[162],"bookings.hermesairports.com":[163],"vacanceo.com":[164],"scitec.it":[165],"afoto.cz":[166],"kektura.hu":[167],"viu.com":[168],"gasometer.de":[169,170,171],"skb-leasing.si":[172],"cotopaxi.com":[173],"rappjmed.ch":[174],"boogschietshop.nl":[175],"bafin.de":[177],"materna.de":[177],"jugend-praesentiert.de":[178],"pvcbuis.com":[179],"movetex.com":[180],"oeko-tex.com":[181],"touristik.at":[181],"united-internet.de":[181],"autoform.pl":[182],"innovationsstiftung-bildung.at":[183],"eltiempo.com":[184],"platforma.eb2b.com.pl":[185],"rovia.es":[185],"citaalen.com":[186],"zurueckzumursprung.at":[187],"ambassadorcruiseline.com":[188],"byggern.no":[189],"superalink.com":[190],"gobiernodecanarias.org":[191],"tesa.com":[192],"bolist.se":[193,195],"angelifybeauty.com":[194],"thebeerstore.ca":[196],"twenga.se":[197],"canalplus.com":[198,199,200,478],"de-de.eundl.de":[201],"webtrack.dhlecs.com":[202],"tutu.ru":[203],"octopusenergy.es":[204,277],"e-file.pl":[206],"gallmeister.fr":[207],"jbf.no":[208,209],"earnlab.com":[210],"kaffeediscount.com":[212],"kreativverliebt.de":[212],"shopforyou47.de":[212],"eurosender.com":[213],"homebrewwest.ie":[214],"eurac.edu":[215],"minfin.fgov.be":[216],"data.dtu.dk":[217,218],"drs.britishmuseum.org":[217,218],"researchrepository.ul.ie":[217,218],"myaccount.puffininsurance.com":[219],"cellcolabsclinical.com":[220],"50five.com":[222],"boosty.to":[223],"e-chladiva.cz":[223],"nhif.bg":[223],"mobiliteit.nl":[224],"newpharma.nl":[225,226,227],"airasia.com":[228],"hajduk.hr":[229],"cottonon.com":[230],"patientimages.yarraradiology.com.au":[231],"openweathermap.org":[232],"gdx.net":[234],"x-team.com":[235],"bafa.de":[236,421],"epidemicsound.com":[237],"ford-bathauer-bad-harzburg.de":[238],"ford-behrend-waren.de":[238],"ford-bunk-voelklingen.de":[238],"ford-jochem-stingbert.de":[238],"ford-ohm-rendsburg.de":[238],"ford-sg-pforzheim.de":[238],"anacondastores.com":[240],"antpool.com":[241],"falabella.com.co":[242],"sodimac.cl":[242],"ntvspor.net":[243,863],"ditchthelabel.org":[244],"macfarlanes.com":[245],"kyoceradocumentsolutions.cl":[246,397,398],"kyoceradocumentsolutions.de":[246,397,398],"f1store4.formula1.com":[248],"moonvalleynurseries.com":[249],"correosexpress.pt":[250],"esim.redteago.com":[251],"adidas.ca":[252],"adidas.co.in":[252],"adidas.com.au":[252],"adidas.com.my":[252],"adidas.es":[252],"adidas.nl":[252],"overleaf.com":[253],"opintopolku.fi":[254],"ponal.de":[255],"pacstall.dev":[256],"img.ly":[257],"dbnetbcn.com":[259],"lamparasherrero.com":[259],"ptittraindunord.com":[260],"reise.ruter.no":[261],"researchaffiliates.com":[262],"bayern.de":[263],"kb.uconn.edu":[264],"brunnenthal.at":[265],"bzgvin.it":[265],"ccvalleisarco.it":[265],"compact-shop.de":[265],"groedig.at":[265],"gvcc.net":[265],"santacristina.eu":[265],"vahrn.eu":[265],"memo-book.pl":[266],"americanexpress.ch":[267],"handelsbanken.se":[268,269],"studygo.com":[270,271,272],"stmas.bayern.de":[274],"cetaf.org":[275],"attend.techevents.informaconnect.com":[276],"posterstore.ch":[278],"posterstore.com":[278],"posterstore.hu":[278],"magyarorszag.hu":[279],"tek.fi":[280],"coseleurope.eu":[281],"vrsdigital.de":[282],"truewealth.ch":[285],"rtu.lv":[286],"vandalism-sounds.com":[287],"makeresearchpay.com":[288],"nucom.odoo.dev":[289],"waitrosecellar.com":[290,291,292,293],"forum.digitalfernsehen.de":[294],"global-messer.shop":[295],"dom.ria.com":[296],"ahepaseniorliving.org":[297],"benejamrefrigeracion.com":[297],"contaspoupanca.pt":[297],"francetvpub.fr":[297],"hagagruppen.se":[297],"hanse-haus-greifswald.de":[297],"kallidus.com":[297],"kinderleicht.berlin":[297],"kuopas.fi":[297],"vert.eco":[297],"bcs-express.ru":[298],"flyingpapers.com":[299],"region-bayreuth.de":[300],"bhaskar.com":[301,927],"beta.character.ai":[302,309],"rhein-pfalz-kreis.de":[303,304,305,306,307],"53.ru":[308],"71.ru":[308],"89.ru":[308],"voronezh1.ru":[308],"grass.io":[310,328],"fijiairways.com":[311],"renebieder.com":[312],"web.bunq.com":[313],"engeldirekt.de":[314],"random-group.olafneumann.org":[315],"eezy.nrw":[316],"rbinternational.com.pl":[317],"quantumcanary.org":[318],"openhardware.directory":[319],"optionsgroup.com":[320],"passport-photo.online":[321],"rodrigue-app.ct.ws":[321],"wales.nhs.attendanywhere.com":[322],"cultistcircle.com":[323],"musehub.com":[324],"kyutai.org":[325],"cricketgully.com":[326],"parrotsec.org":[326],"sberdisk.ru":[327],"gesundheitsmanufaktur.de":[329,344],"jibjab.com":[330],"goodpods.com":[331],"openwebui.com":[332],"energylevel.net":[333],"howtotestfrontend.com":[334],"gostanford.com":[335],"sportbooking.info":[336],"mangalib.org":[337],"titan.co.in":[338],"myoffers.smartbuy.hdfcbank.com":[339],"cvut.cz":[340,341,342],"adventurespiele.net":[343],"open24.ee":[344],"duck.ai":[345,736,934],"bunq.com":[346],"inceptionlabs.ai":[346],"mollie.com":[346],"jito.wtf":[347],"n.exchange":[348],"mamamia.com.au":[349],"keepersecurity.com":[350],"cwallet.com":[351],"app.klarna.com":[352,353,354],"aida64.com.ua":[355,356],"morowo.com.pl":[357,515],"superset.sh":[358],"fatalmodel.com":[359],"iscc-system.org":[360],"teknokutu.com":[361],"workwide.de":[362],"getyournec.scot":[363],"griffin.com":[364],"savvytime.com":[365],"techlicious.com":[365],"technicpack.net":[365],"dogtime.com":[365],"doka.com":[366,367,368],"scholpp.pl":[369],"deniswilliams.ie":[370],"globalfocusmagazine.com":[370],"ramotavla.se":[370],"upitrek.com":[370],"emminutritionals.com":[372],"lepetitchevrier.ch":[373],"tonis.ch":[374],"businesshemden.com":[375,376,377],"puzzleyou.com":[378],"puzzleyou.es":[379],"carsales.com.au":[380],"hifi-punkten.se":[381,382,383],"eurogamer.pl":[384,385,456,457,458,459],"eurogamer.pt":[384,385,456,457,458,459],"vg247.com":[384,385,456,457],"pjspub.com":[386],"vanlifecampers.com":[387],"vki.at":[388],"b-immobree.be":[389],"euromaster.de":[390],"ahrtal-klinik.de":[391],"alte-sennerei.com":[391],"pigu.lt":[392,393],"accace.com":[394],"akzent-magazin.com":[394],"antik-shop.de":[394],"betec.de":[394],"bierspot.de":[394],"blueoceangaming.com":[394],"bricksforge.io":[394],"brodbeck-dd.de":[394],"brunozimmer.de":[394],"crazeuk.com":[394],"crossculture-academy.com":[394],"domaintools.com":[394],"elisazunder.de":[394],"erlebnispark-ziegenhagen.de":[394],"financeads.com":[394],"flugschule-hochries.de":[394],"gasthaus-schmidmayer.de":[394],"gefahrgutjaeger.de":[394],"guiademayores.com":[394],"herrlichergarten.de":[394],"host.pl":[394],"ilyabiz.com":[394],"immobilien-skiba.de":[394],"imprimare3d.com":[394],"istdasvegan.eu":[394],"it-koehler.com":[394],"kbmv-matting.de":[394],"krefindo.de":[394],"lenovocampus.de":[394],"linzerbier.at":[394],"ltmemory.de":[394],"maniac.de":[394],"meinstream.net":[394],"missinfogeek.net":[394],"mummelito.de":[394],"ontuscia.it":[394],"philosophenlexikon.de":[394],"philosophia-perennis.com":[394],"piazzadeimestieri.it":[394],"playcentral.de":[394],"presto-personaldienste.de":[394],"randombrick.de":[394],"schwechater.at":[394],"senckenberg.de":[394],"sl-landschaftsgestaltung.de":[394],"spherity.com":[394],"spieltraum-berlin.de":[394],"spytunes.com":[394],"stadt-schoeneck.de":[394],"stefan-froescher.eu":[394],"stefaniegoldmarie.com":[394],"suedafrika-wein.de":[394],"suitapp.de":[394],"tanzschulebogner.de":[394],"volksfest-nuernberg.de":[394],"weber-senf.at":[394],"wind-craft.eu":[394],"yenivatan.at":[394],"zahnarzt-kuboth.de":[394],"zumkutscher.de":[394],"amway-lithuania.com":[395,396],"alueviesti.fi":[399,400,401],"kiuruvesilehti.fi":[399,400,401],"trading212.com":[404],"podimo.com":[405],"lefigaro.fr":[406,528],"filmweb.pl":[407],"all3dp.com":[408],"ellisphere.com":[409],"windhager.eu":[410],"banknorwegian.no":[411],"banknorwegian.de":[411],"egmont.com":[412],"nordiskfilm.com":[412],"refinery29.com":[413,839],"dr.dk":[414],"tumblr.com":[415,909],"softonic.com":[416],"tracker.fressnapf.de":[417],"1001jocuri.ro":[418,464,465],"1001jogos.pt":[418,464,465],"grajteraz.pl":[418,464,465],"spilxl.dk":[418,464,465],"scarlet.be":[418,681],"auf1.tv":[419,420],"schleswig-holstein.de":[421],"bfarm.de":[421],"ganztagsschulen.org":[421],"steuerbot.com":[422],"wesendit.com":[423,424],"vm.co.mz":[425,426],"ted.com":[427,428],"onswingers.com":[429],"obi.at":[430],"zus.pl":[431,432],"linasmatkasse.se":[433],"opendoors.org":[434],"eduskunta.fi":[435],"parliament.fi":[435],"feedbutler.app":[436],"elli.eco":[437],"pirha.fi":[438],"wero-wallet.eu":[439],"16100.fi":[440],"antallaktikaonline.gr":[441,442],"automobilovedily24.cz":[441,442],"pkwteile.at":[441,442],"united-domains.de":[443],"urlando.de":[444],"tirerack.com":[445],"garuda-indonesia.com":[446,447],"geneanet.org":[448,689],"inwerk.de":[449,649],"ifun.de":[450],"iphone-ticker.de":[450],"oloid.de":[450],"wasserkunst-hamburg.de":[450],"consent.formula1.com":[451],"behaarteladies.de":[452],"bizarrladies.de":[452],"devoteladies.de":[452],"hobbyladies.de":[452],"rasierteladies.de":[452],"schokoladies.de":[452],"jekabpils.lv":[453],"sydan.fi":[454],"flytap.com":[455],"kizi.com":[455],"nintendolife.com":[455],"oe24.at":[455],"player.pl":[455,862],"starwarscelebration.com":[455],"sweatybetty.com":[455],"tvn24.pl":[455,514,862],"vicko.gr":[460],"lachainemeteo.com":[461],"sanidirect.nl":[462],"starcar.de":[463],"vipera.com.pl":[466],"foto-tip.pl":[467],"plantica.pl":[467],"wetter.com":[468],"youmath.it":[469,751,769,770,771],"beursgorilla.nl":[470],"deichmann.com":[471,494,635],"protherm.ua":[471],"curacao.nu":[472],"primor.eu":[473,474],"fortune.com":[475],"manta.net":[476],"rb.cz":[477],"boursorama.com":[478,513],"midilibre.fr":[478,697],"orpi.com":[478],"web-agri.fr":[478],"safety.google":[479],"seb.lt":[480],"seb.ee":[480],"brico.be":[481,482],"bankinter.com":[483],"anwb.nl":[484],"vreden.de":[485],"haut-koenigsbourg.fr":[486],"cnmaarthouse.de":[487],"rtvutrecht.nl":[490],"consent.oe24.at":[491],"sourcepoint.sport.de":[491],"consent.finanzen.net":[491],"cmp-sp.siegener-zeitung.de":[491],"klarmobil.de":[491],"extrudr.com":[492],"versorgungslandkarte.de":[493],"sunderlandecho.com":[495],"northernirelandworld.com":[495],"lincolnshireworld.com":[495],"expansion.com":[496],"hornbach.nl":[497],"immowelt.de":[498],"fastnedcharging.com":[499],"issue-council.robertsspaceindustries.com":[500],"marca.com":[501],"faz.net":[502],"t3n.de":[503],"focus.de":[504],"kino.de":[505],"faszination-fankurve.de":[506],"consent.faz.net":[507],"automoto.it":[508],"studentagency.cz":[509],"consent.kino.de":[510],"tedbaker.com":[511],"antena3internacional.com":[512],"atresmediastudios.com":[512],"caracol.com.co":[512],"charentelibre.fr":[512],"cope.es":[512],"correryfitness.com":[512],"decathlon.nl":[512],"diariodenavarra.es":[512],"diariovasco.com":[512],"diepresse.com":[512],"edreams.de":[512],"filmstarts.de":[512],"hbvl.be":[512],"lavozdegalicia.es":[512],"libremercado.com":[512],"limburger.nl":[512],"los40.com":[512],"mediaset.es":[512],"multilife.com.pl":[512],"silicon.es":[512],"telequebec.tv":[512],"tf1.fr":[512],"ivoox.com":[513],"sudinfo.be":[513],"maxjeune-tgvinoui.sncf":[513],"cmp.svd.se":[516],"cmpv2.arnnet.com.au":[517],"cmpv2.tori.fi":[518],"app.one.telushealth.com":[519],"consent.geo.fr":[520],"consent.spielaffe.de":[521],"universumglobal.com":[522],"cmp.focus.de":[523,643],"posti.fi":[524,525],"tiempo.com":[526],"ignboards.com":[527],"volksfreund.de":[529],"pekro.cz":[530],"siegener-zeitung.de":[531],"wavecon.de":[532],"falatozz.hu":[533],"hsbcnet.com":[534],"living24.uk":[535],"ubi.com":[536,537,538,539,540],"gutefrage.net":[541],"gamestar.de":[542,543,560],"unity.com":[544],"bepanthen.com.au":[544],"berocca.com.au":[544],"claratyne.com.au":[544],"gemini.pl":[544],"groceries.asda.com":[544],"nokia.com":[544],"oneweb.net":[544],"popularmechanics.com":[544],"spirit.com":[544],"swisscom.ch":[544],"vattenfall.de":[544],"winparts.fr":[544],"nectar.com":[544],"telsy.com":[545],"tim.it":[545],"clickmed.ro":[546],"dedoorbraak.be":[547],"schaette.de":[548],"fitnessfoodcorner.de":[549],"cart-in.re":[550,684],"character.ai":[551],"lepermislibre.fr":[552],"ilmatieteenlaitos.fi":[553],"informazione.it":[554,555],"video.lacnews24.it":[554,555],"online.no":[556],"ticket-plus.app":[557],"estrategiasdeinversion.com":[558],"multitronic.fi":[559],"regjeringen.no":[561],"mywot.com":[562],"sailgp.com":[563,564],"vivenu-tickets-usa.sailgp.com":[565],"wells.pt":[566],"hfm.com":[567],"effectiefgeven.be":[568],"bandenconcurrent.nl":[569],"makro.cz":[570],"akkushop.dk":[571],"batterie-boutique.fr":[571],"evzuttya.com.ua":[572],"eobuwie.com.pl":[572],"obuvki.bg":[572],"m-app.volders.de":[573],"gesipausa.com":[574],"metlifeeap.one.telushealth.com":[575],"elavon.ie":[576,587],"danskeci.com":[578],"gewerbegebiete.de":[579],"capaciteitentestoefenen.com":[580],"gasterijkruisberg.nl":[580],"skinnyminds.nl":[580],"back2front.be":[580],"huispromotie.nl":[580],"automathoogeveen.nl":[580],"jenrmarketing.nl":[580],"mainova.de":[581],"consent.helagotland.se":[582],"toto.nl":[583],"gekko-computer.de":[584],"jysk.al":[585],"jimms.fi":[586],"fortuluz.es":[586],"leetchi.com":[588],"interhyp.de":[589],"stiwa.com":[590],"sr-ramenendeuren.be":[591],"otpportalok.hu":[592,593,932],"spp.nextpit.it":[594],"benu.cz":[595],"ludvika.se":[596],"tkb.ch":[597],"oem.ee":[598],"app.lepermislibre.fr":[599],"cmp.klart.se":[600],"boerse-stuttgart.de":[601],"inovelli.com":[602],"seasungames.com":[603],"coolbe.com":[604],"citizenwatch.eu":[605],"clickskeks.de":[605],"profesia.cz":[606],"augsburger-allgemeine.de":[607],"taxinstitute.ie":[608],"easyparts-rollerteile.de":[609,610],"vevovo.be":[611,612],"wirkaufendeinauto.at":[611,612],"wijkopenautos.nl":[611,612],"topautoosat.fi":[613,926],"antallaktikaexartimata.gr":[613,926],"nuovifarmaciepatite.it":[614],"verdelab.it":[614],"amitek.it":[614],"frigoplanet.it":[614],"borgomontecedrone.it":[615],"eam.de":[616],"mfr-charentay.fr":[617],"rsag.de":[618],"isstbn.cz":[619],"aljaoptik.cz":[619],"chorvatsko.org":[619],"penzionudvojice.cz":[619],"icmjh.cz":[619],"dja.cz":[619],"start-nrw.de":[620],"newsello.pl":[621],"porp.pl":[622],"wassererleben.ch":[623],"play-asia.com":[624],"ether.fi":[625],"maif.fr":[626],"meteo.tf1.fr":[626],"cosmosdirekt.de":[627],"cowaymega.com":[628,698],"formswim.com":[628],"hairtalk.se":[628],"peopleofshibuya.com":[628],"tbco.com":[628],"tepedirect.com":[629],"vitabiotics.com":[629],"neonet.pl":[630],"incomeshares.com":[631,632],"invidis.com":[633],"malaikaraiss.com":[633],"apk-vk.at":[634],"pensjonistforbundet.no":[637],"home-connect.com":[638],"slimbee.cz":[639],"ticsante.com":[640],"athlon.com":[641],"myguide.de":[642],"tvp.info":[644],"mediathek.lfv-bayern.de":[645],"bluelightcard.com.au":[646],"autonet-group.ro":[647,648],"monolithdesign.it":[650],"casper.network":[651],"garante.es":[652,653],"misspap.com":[654,655],"bigsim.de":[656],"handyvertrag.de":[656],"tnt.com":[657],"uzafoundation.be":[658],"uzajobs.be":[658],"roborock.com":[659],"vejdirektoratet.dk":[660,679],"strumentimusicali.net":[661],"zdfheute.de":[662],"rehadat-hilfsmittel.de":[663],"sparbankenbergslagen.se":[664],"sodradalarnassparbank.se":[664],"salasparbank.se":[664],"mjobackssparbank.se":[664],"sparbankentranemo.se":[664],"sparbankenskaraborg.se":[664],"sparbankenrekarne.se":[664],"sparbankenenkoping.se":[664],"awwwards.com":[665],"artifica.fr":[666],"theoceancleanup.com":[667],"villihinta.fi":[668],"nttgame.com":[669],"lassuranceretraite.fr":[670],"mojanorwegia.pl":[671],"aghotelspa.com":[672],"heckenpflanzen-heijnen.de":[673],"caixabank.es":[674],"ioplus.nl":[675,676],"cyberport.at":[677],"druni.es":[678,685],"thewutangclan.com":[680],"realhotelsgroup.com":[682],"profpneumologia.it":[683],"muevo.es":[683],"uco.cat":[683],"biotropica.fr":[683],"desfiladeroediciones.com":[683],"dunamys.inf.br":[683],"eb2b.com.pl":[683],"emalec.com":[683],"farmarsketrhyfuturum.cz":[683],"handelskammaren.com":[683],"hummer.cz":[683],"icld.se":[683],"filmfund.lu":[686],"puresurfcamps.com":[687],"uni-tuebingen.de":[687],"kwizard.hr":[688],"caisse-epargne.fr":[690],"winparts.ie":[691],"chronext.fr":[692],"check24-partnerprogramm.de":[693,694],"electrope.com":[695],"martelaoutlet.fi":[696],"technomarket.bg":[699],"maestroelectronics.com":[700],"housebrand.com":[701,702],"rajsvitidel.cz":[703],"archon-studio.com":[706],"llama.com":[707],"energiedirect-bayern.de":[708],"zonercloud.com":[709],"siebenbuergisches-museum.de":[710],"oh-heilbronn.de":[710],"museumsfreunde.org":[710],"easygo.pl":[711,712,713,714],"wp.pl":[711,712,713,714],"money2money.com.pl":[712,713,714],"allani.pl":[712,713,714],"altibox.no":[715],"gota.io":[716],"entrio.hr":[717],"pizzahut.fi":[718],"bensbergerbank.de":[719],"eu-banking.de":[719],"genobamuc.de":[719],"genobank-unterallgaeu.de":[719],"hdh-voba.de":[719],"huettenberger-bank.de":[719],"meinebank.de":[719],"raiba-aindling.de":[719],"raiba-aitrang-rud.de":[719],"raiba-alsbach.de":[719],"raiba-buehlertal.de":[719],"raiba-neustadt.de":[719],"raibalauenburg.de":[719],"raibamol.de":[719],"raiffeisenbank-plankstetten.de":[719],"raiffeisenbank-westallgaeu.de":[719],"rb-ah.de":[719],"rb-allgaeuerland.de":[719],"rb-as.de":[719],"rb-beuerberg.de":[719],"rb-chiemgau-nord.de":[719],"rb-denzlingen-sexau.de":[719],"rb-elln.de":[719],"rb-gsd.de":[719],"rb-hardt-bruhrain.de":[719],"rb-hfw.de":[719],"rb-lechrain.de":[719],"rb-lorup.de":[719],"rb-nahe.de":[719],"rb-niedere-alb.de":[719],"rb-os.de":[719],"rb-sued-oal.de":[719],"rb-uz.de":[719],"rb-wegscheid.de":[719],"rbok.de":[719],"rbtodenbuettel.de":[719],"v-mn.de":[719],"vb-ascheberg-herbern.de":[719],"vb-bocholt.de":[719],"vb-halle.de":[719],"vb-iw.de":[719],"vbdonw.de":[719],"vbhaseluenne.de":[719],"vbnh.de":[719],"vbohz.de":[719],"vbplus.de":[719],"vbsuedemsland.de":[719],"vbu-volksbank.de":[719],"vereinte-volksbank.de":[719],"voba-mg.de":[719],"voba-sh.de":[719],"volksbank-backnang.de":[719],"volksbank-dresden-bautzen.de":[719],"volksbank-ettlingen.de":[719],"volksbank-freiburg.de":[719],"volksbank-jever.de":[719],"volksbank-langendernbach.de":[719],"volksbank-luebeck.de":[719],"volksbank-sulmtal.de":[719],"volksbank-thueringen-mitte.de":[719],"volksbank-wittgenstein.de":[719],"vr-bank-erding.de":[719],"vr-bank-nordrhoen.de":[719],"vr-bank-wuerzburg.de":[719],"vr-nopf.cz":[719],"vr-partnerbank.de":[719],"vrb-meinebank.de":[719],"vrbank-ffb.de":[719],"vrbank-hw.de":[719],"vrbank-ke-oa.de":[719],"vrbank-suedoldenburg.de":[719],"vreg.de":[719],"sparda-sw.de":[719],"bib-fairbanking.de":[719],"skbwitten.de":[719],"healf.com":[720,721],"teippimestarit.fi":[722],"imaios.com":[723],"avinor.no":[724],"resume.io":[725],"whatsmyname.app":[726],"anvelopelider.ro":[727],"bandenleader.nl":[727],"padangulyderis.lt":[727],"tyreleader.ie":[727],"bt.dk":[728],"frenchbee.com":[729],"scandinavianoutdoor.fi":[730],"ixolabs.ai":[731],"aftonbladet.se":[732],"svd.se":[732],"gowinston.ai":[733],"eventim.ro":[734],"finna.fi":[735],"vpg.no":[737,738,739],"infopannes.solutions.hydroquebec.com":[740],"profit.ro":[741],"duunitori.fi":[742],"hintaseuranta.fi":[743],"diaforetiko.gr":[744,745],"elizabeth-mitchell.org":[744,745,780],"badayak.com":[744],"privivkainfo.ru":[744,783,787,800],"certificationexamanswers.890m.com":[744],"cookhero.gr":[744],"letsdownloads.com":[744],"luyenthithukhoa.vn":[744],"ribbelmonster.de":[744],"usmleexperiences.review":[744],"yeane.org":[744],"answersafrica.com":[744],"practicetestgeeks.com":[744,773],"serwis-zamkow.com":[744],"daum.net":[744,756],"followmikewynn.com":[744,753],"aileen-novel.online":[744,874],"stockpokeronline.com":[744],"stiridinromania.ro":[744],"paidiatreio.gr":[744,903],"dollarvr.com":[744,746,766],"scarysymptoms.com":[744,906],"battle-one.com":[745,749],"raccontivietati.com":[745],"dialectsarchive.com":[745,781],"flinsetyadi.com":[746,747,748],"eurooptyk.com.pl":[747,759],"iptv4best.com":[747,759],"tiempo.hn":[747,759],"tipssehatcantik.com":[747,759],"riwyat.com":[747,759],"ncert-solutions.com":[747,759],"flashdumpfiles.com":[747,759],"alphagirlreviews.com":[747,759],"kitchennovel.com":[747,759],"codedosa.com":[747,759],"liveyourmaths.com":[747,759],"tempatwisataseru.com":[747,759],"kritichno.bg":[747,759],"psihologiadeazi.ro":[748,759,760],"wikibious.com":[748,765],"filmpornoitaliano.org":[749,750,751],"verselemzes.hu":[749,751,753,774,777,778,805],"coag.pl":[749],"masuit.com":[749,779],"meteoblue.com":[752],"deccanherald.com":[754],"banglainsider.com":[755,756,784],"desijugar.net":[755],"abstream.to":[755],"radio5.com.pl":[756],"trentino.pl":[756],"elektro-plast.com.pl":[756],"courseware.cemc.uwaterloo.ca":[756],"mocah.org":[756,886],"warning.or.kr":[756],"magesy.blog":[757,758],"v-o-e-unblock.com":[758,762],"voe-un-block.com":[758,762],"voeunblck.com":[758,762],"seriesperu.com":[758,807,809],"newslive.com":[758],"livenewschat.eu":[758],"kwik.cx":[758],"fjordd.com":[758,908],"viveretenerife.com":[761],"freewaysintl.com":[761],"streamvid.net":[761,806],"freewatchtv.top":[761,810],"movy.sx":[761],"canale-tv.net":[761,802,829,833],"rd-s.live":[761],"tvonline24.net":[761],"script-stack.com":[761,767],"digitalfernsehen.de":[761],"playmogo.com":[761,796],"vidply.com":[761,796],"wpchen.net":[761],"readnovel.com":[761,883],"bianity.net":[761],"mkv-pastes.com":[761,770],"all4pets.com.pl":[761],"nettv4u.com":[761,764],"bigulnews.tv":[763,785],"erinsakura.com":[764],"globo.com":[764],"foodie.com":[764],"healthdigest.com":[764],"looper.com":[764],"slashgear.com":[764],"thelist.com":[764],"women.com":[764],"wrestlinginc.com":[764],"bloomberglinea.com":[764],"hdrez.com":[765],"eoreuni.com":[765],"mbs.jp":[765],"romprovider.com":[765],"shumilou.com":[768],"dba-oracle.com":[772],"naukridisha.in":[773],"ouasafat.com":[773],"talpo.it":[775],"paesifantasma.it":[775],"sbbrisk.com":[776,801],"streamsb.net":[776,801],"yeuphimmoik.com":[777],"delicateseliterare.ro":[777],"mcocguideblog.com":[782],"vercalendario.info":[786],"readawrite.com":[788,789,790,791,792,793,794],"watch.lonelil.com":[795],"vidembed.me":[796],"thememypc.net":[797],"descargatepelis.com":[798,799],"film4e.com":[803],"edailybuzz.com":[804],"cespun.eu":[807],"ilsole24ore.com":[808],"thestar.com.my":[808],"netuplayer.top":[810],"abysscdn.com":[810],"ing-sat.hu":[811,812],"noweconomy.live":[812],"cda-hd.cc":[812],"viewing.nyc":[813],"autopareri.com":[813],"studyrankers.com":[814],"radartest.com":[815],"infotrucker.ro":[816],"world-novel.fr":[817,818,819,822,823,824],"1shows.ru":[817,818,819,820],"firestream.to":[817,818,819],"mostream.us":[821],"keytube.net":[825],"s.awa.fm":[826],"hoyolab.com":[827,828],"bandwagon.asia":[830],"radnuk.com.ua":[831,832],"cdniptvpotok.com":[833],"hotelki.tv":[833],"incvideo1.online":[833],"magtv.top":[833],"mediamaniya.site":[833],"tennis-live.su":[833],"tvtut.top":[833],"minochinos.com":[833],"historicaerials.com":[834],"airnavradar.com":[835],"yuuki.me":[836],"flagle.io":[837],"azlyrics.com":[839],"forums.sherdog.com":[839],"fbref.com":[839],"essencestudios.com":[839],"neoseeker.com":[840,841],"filefox.cc":[842],"tekstowo.pl":[843],"hqq.tv":[844],"portalportuario.cl":[845],"justtrucks.com.au":[846],"halotracker.com":[847],"102bank.com":[847],"pc3mag.com":[848],"spookshow.net":[849],"juancarlosmolinos.net":[850],"upsrtconline.co.in":[851],"carsguide.com.au":[852],"boerse-express.com":[853],"anime2you.de":[854],"fin24.com":[855],"cepuluh.com":[856],"playonlinux.com":[857],"bold.dk":[858],"venusarchives.com":[859],"impotsurlerevenu.org":[860],"fontsfree.pro":[861],"photoshop-online.biz":[864],"themeparktourist.com":[865],"nwherald.com":[866],"motortrader.com.my":[867],"unixhow.com":[868],"anauk.net":[869],"bonobono.com":[870],"bdb.com.pl":[871],"bendigoadvertiser.com.au":[872],"android1pro.com":[873],"comprerural.com":[875],"xtv.cz":[876],"nbcsportsedge.com":[877],"allmovie.com":[878],"fauxid.com":[879],"imooc.com":[880],"peekme.cc":[881],"commandlinux.com":[882],"spanishdict.com":[884],"thinkamericana.com":[885],"c4ddownload.com":[887],"leeyiding.com":[888],"titulky.com":[889],"gamingsinners.com":[890],"acupoffrench.com":[891],"novelpia.com":[892,893,894,895,896],"unlimitedfiles.xyz":[897],"iskandinavya.com":[898],"amarillo.com":[899],"augustachronicle.com":[899],"cheboygannews.com":[899],"columbiadailyherald.com":[899],"coshoctontribune.com":[899],"enterprisenews.com":[899],"eveningsun.com":[899],"fosters.com":[899],"heraldmailmedia.com":[899],"lohud.com":[899],"mcdonoughvoice.com":[899],"metrowestdailynews.com":[899],"mycentraljersey.com":[899],"onlineathens.com":[899],"publicopiniononline.com":[899],"reporternews.com":[899],"rrstar.com":[899],"sctimes.com":[899],"southcoasttoday.com":[899],"thegardnernews.com":[899],"thegleaner.com":[899],"thepublicopinion.com":[899],"slideshare.net":[900,901],"bolugundem.com":[902],"mgsm.pl":[904],"onlinegiftools.com":[905],"brutal.io":[907],"f2movies.ru":[910],"putlockernew.vc":[910],"vidstream.pro":[910],"sherdog.com":[911],"cbr.com":[912,913],"screenrant.com":[912,913],"simpleflying.com":[912,913],"puzzle-galaxies.com":[914],"puzzle-tapa.com":[914],"d4armory.io":[915],"teller.jp":[916],"patreon.com":[917],"readcomiconline.li":[918],"abema.tv":[919,929],"manhwa18.cc":[920],"vyvymanga.net":[921],"smalley.com":[922],"nebula.tv":[923,924,935],"dropbox.com":[925],"modxvm.com":[928],"foodnavigator.com":[930],"mandiner.hu":[931],"homesandgardens.com":[933],"itpro.com":[933],"shortlist.com":[933],"techradar.com":[933],"elektroda.pl":[936],"alphacoders.com":[937],"dokkandb.com":[938],"flixdrop.cyou":[939,940],"fsicomics.com":[941],"liddread.com":[942]},"not":{}});
