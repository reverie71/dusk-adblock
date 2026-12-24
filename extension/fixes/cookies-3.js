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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","gdpr-cookie-notice-center-loaded","","stay"],["removeClass","is-active-cookiebar","","stay"],["removeClass","unreadable-display","","stay"],["set","cookie_alert_overlay","noopFunc"],["cookie","%22generic-cookie-agreement%22","true","",""],["cookieAndReload","AcceptKeksit","0","",""],["cookie","AcceptUseCookie","Accept","",""],["cookie","AcceptedCookieCategories","1","",""],["cookie","AceptacionCookieAnalitica","no","",""],["cookie","AceptacionCookiePersonalizacion","yes","",""],["cookie","AceptacionCookiePublicidad","no","",""],["cookieAndReload","CMSCookieLevel","1000","",""],["cookie","CONS","100","",""],["cookieAndReload","COOKIES_ACK","1","",""],["cookie","COOKIES_NEWACCEPTED","1","",""],["cookie","Cookie-Information","false","",""],["cookie","CookieConsent","1","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","true","",""],["cookie","CookieConsentChoice","3","",""],["cookie","CookieLaw","on","",""],["cookie","CookieLaw_komfort","0","",""],["cookie","CookieLaw_personalisierung","0","",""],["cookie","CookieLaw_statistik 0","","",""],["cookie","CookienatorConsent","false","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","EssentialCookie","true","",""],["cookie","EssentialSession","true","",""],["cookie","Event","accept","",""],["cookie","FPL-CookieNotice","true","",""],["cookie","I6COMPARECOUNT","0","",""],["cookieAndReload","I6IISCOOKIECONSENT0","n","",""],["cookie","KeebSupplyCookieConsent","true","",""],["cookieAndReload","MDEF_COOKIE_CONSENT_1595777","true","",""],["cookie","MRP_cookiebanner","1","",""],["cookie","Marketing","false","",""],["cookieAndReload","MicrocenterPrivacy","Accepted","",""],["cookie","NTCookies","0","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","Performance","false","",""],["cookie","Preferences","false","",""],["cookie","RY_COOKIE_CONSENT","true","",""],["cookieAndReload","ReadlyCookieConsent","7","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","__hs_gpc_banner_dismiss","true","",""],["cookie","__hs_opt_out","yes","",""],["cookie","_cookies_v2","1","",""],["cookie","_evidon_suppress_notification_cookie","1","",""],["cookie","_func","true","",""],["cookie","_mash_privacy_accepted","true","",""],["cookie","a1wcc","NECESSARY","",""],["cookie","abz_seo_choosen","1","",""],["cookie","accept-analytical-cookies","false","",""],["cookie","accept-cookies","1","",""],["cookie","accept-cookies","true","",""],["cookie","accept-marketing-cookies","false","",""],["cookie","acceptConsent","true","",""],["cookie","acceptCookies","true","",""],["cookie","acceptMatomo","true","",""],["cookie","accept_cookie","1","",""],["cookie","accept_cookies","accepted","",""],["cookie","acceptsAdvertisingCookies","false","",""],["cookie","adsConsent","false","",""],["cookie","adsCookies","false","",""],["cookie","agree","true","",""],["cookieAndReload","agreeTerms","1","",""],["cookie","agreesWithCookies","true","",""],["cookie","airTRFX_cookies","accepted","",""],["cookieAndReload","alertCookie","1","",""],["cookieAndReload","allow-all","0","",""],["cookie","allow-cookie","1","",""],["cookie","allow-marketing-tracking","false","",""],["cookie","allow-statistical-tracking","false","",""],["cookie","allowAnalyticsCookiesKvK","0","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowLoadExternRessources","1","",""],["cookie","allowTracking","0","",""],["cookie","allowTrackingCookiesKvK","0","",""],["cookie","allris-cookie-msg","1","",""],["cookie","amcookie_allowed","1","",""],["cookie","anal-opt-in","false","",""],["cookie","analysis-cookies","0","",""],["cookie","analyticsConsent","false","",""],["cookie","analyticsStatus","false","",""],["cookieAndReload","artpl_cmp_cookies","accepted","",""],["cookie","bitso_cc","1","",""],["cookie","cb-enabled","accepted","",""],["cookie","cb-enabled","declined","",""],["cookie","cc","accepted","",""],["cookie","cc-cookie-policy","true","",""],["cookie","cc_ads","denied","",""],["cookie","cc_analytics","denied","",""],["cookie","ck-cp","accepted","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_google_analytics","deny","",""],["cookie","ckies_google_maps","allow","",""],["cookie","ckies_youtube","allow","",""],["cookie","cky-action","yes","",""],["cookie","closeNotificationAboutCookie","true","",""],["cookie","cm_level","0","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","cnp_consent","true","",""],["cookie","cokiban","true","",""],["cookie","confirm_cookies","1","",""],["cookie","consent","0","",""],["cookie","consent","1","",""],["cookie","consent","denied","",""],["cookie","consent","true","",""],["cookie","consent-status","1","",""],["cookie","consentcookierega","0","",""],["cookie","cookie-accepted","yes","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-bar","hidden","",""],["cookieAndReload","cookie-consent","accepted","",""],["cookieAndReload","cookie-consent","declined","",""],["cookie","cookie-consent","denied","",""],["cookie","cookie-consent","true","",""],["cookie","cookie-functional","1","",""],["cookie","cookie-policy","true","",""],["cookie","cookie-preference","1","",""],["cookie","cookie-use-accept","false","",""],["cookie","cookieAccepted","true","",""],["cookie","cookieAccepter","1","",""],["cookie","cookieAcknowledged","true","",""],["cookieAndReload","cookieBannerAccepted","1","",""],["cookie","cookieConsent","1","",""],["cookie","cookieConsent","accept","",""],["cookie","cookieConsent","accepted","",""],["cookieAndReload","cookieConsent","necessary","",""],["cookie","cookieConsent","true","",""],["cookie","cookieIsAgree","true","",""],["cookie","cookieLevelCodeKVK","1","",""],["cookieAndReload","cookieMsg","true","",""],["cookie","cookiePermission","essential","",""],["cookie","cookiePolicy","1","",""],["cookie","cookiePolicyAccepted","true","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookie_accept","1","",""],["cookieAndReload","cookie_accept","none","",""],["cookieAndReload","cookie_accepted","false","",""],["cookie","cookie_analytics","denied","",""],["cookie","cookie_consent","false","",""],["cookie","cookie_consent","functional","",""],["cookie","cookie_consent","necessary","",""],["cookie","cookie_consent","rejected","",""],["cookie","cookie_consent","true","",""],["cookie","cookie_consent_seen","1","",""],["cookie","cookie_consent_shown","1","",""],["cookie","cookie_consent_user_accepted","false","",""],["cookie","cookie_layer","1","",""],["cookie","cookie_marketing","denied","",""],["cookieAndReload","cookie_policy_closed","1","",""],["cookie","cookie_policy_level","\"1\"","",""],["cookieAndReload","cookie_status","1","",""],["cookieAndReload","cookie_tou","1","",""],["cookie","cookie_ul","granted","",""],["cookie","cookie_visit","1","",""],["cookie","cookiebanner","essential","",""],["cookie","cookieconsent","1","",""],["cookie","cookieconsent_dismissed","yes","",""],["cookie","cookieconsent_essential","yes","",""],["cookie","cookieconsent_state","2","",""],["cookie","cookieconsent_statistics","no","",""],["cookie","cookieconsent_status","1","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","deny","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookiemanager","15","",""],["cookie","cookiepolicyinfo_new2","true","",""],["cookie","cookies","true","",""],["cookie","cookiesAllowRequired","true","",""],["cookie","cookies_after_approvals","true","",""],["cookie","cookies_and_content_security_policy","false","",""],["cookie","cookies_consent","true","",""],["cookie","cookies_popup","yes","",""],["cookie","cookiewarn","1","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cookieyes-functional","no","",""],["cookie","cookieyes-necessary","yes","",""],["cookie","cookieyes-other","no","",""],["cookie","cr","true","",""],["cookie","ctc_rejected","1","",""],["cookie","dhl-webapp-track","allowed","",""],["cookieAndReload","disclaimerSeen","1","",""],["cookie","dismissCookiePreferencesMessage","1","",""],["cookie","dsgvo_consent","1","",""],["cookie","educathai_educa2024_cookie_accepted","accept","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookie","enableCookies","true","",""],["cookieAndReload","enablecookie","false","",""],["cookie","epCookieConsent","0","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","euconsent","1","",""],["cookie","euconsent-bypass","1","",""],["cookieAndReload","featureConsent","false","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","ft_gdprUserConsent","yes","",""],["cookie","gaCookies","false","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookie","gdpr","1","",""],["cookie","gdpr-allow-analytics","false","",""],["cookie","gdpr-allow-marketing","false","",""],["cookie","gdpr-analytics-enabled","false","",""],["cookie","gdpr-consent","true","",""],["cookie","gdpr-google-analytics","false","",""],["cookie","gdpr_consent","true","",""],["cookie","gdpr_consent-legacy","true","",""],["cookie","gdpr_ok","necessary","",""],["cookie","gdpr_popup_shown","true","",""],["cookie","have18","1","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hideCookieNotice","1","",""],["cookie","hidePopup","true","",""],["cookie","htg_consent","0","",""],["cookie","inshopCookiesSet","true","",""],["cookie","isAgreed","no","",""],["cookie","isCookieLegalBannerSelected","true","",""],["cookie","is_analytics_allowed","0","",""],["cookie","kt_tcookie","1","",""],["cookie","mCs-chk","1","",""],["cookie","marketingCookies","false","",""],["cookie","md-cookies-dialog","1","",""],["cookieAndReload","mfi_consent_necessary","granted","",""],["cookie","microlink_cookie_notice","1","",""],["cookieAndReload","mno_consent_necessary","granted","",""],["cookie","myAwesomeCookieName2","true","",""],["cookie","necessary","true","",""],["cookie","notice_preferences","2","",""],["cookie","npp_analytical","0","",""],["cookie","oai_consent_analytics","false","",""],["cookie","oai_consent_marketing","false","",""],["cookie","optOutAccepted","true","",""],["cookie","optOutsTouched","true","",""],["cookie","pd_cc","1","",""],["cookie","performanceCookies","false","",""],["cookie","permission_funktional_cookies","1","",""],["cookie","permission_marketing_cookies","0","",""],["cookie","permission_statistic_cookies","0","",""],["cookie","pf-cookie-banner-accepted","true","",""],["cookie","privacy-notice-responded","0","",""],["cookie","privacy-shown","true","",""],["cookieAndReload","privacyLevel","flagmajob_ads_shown","","1"],["cookie","privacy_level","1","",""],["cookie","promptCookies","1","",""],["cookie","propk-googlemaps-permanent","true","",""],["cookie","psd-google-ads-enabled","0","",""],["cookie","psd-gtm-activated","1","",""],["cookie","requierd_cookies","true","",""],["cookie","required","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rodo-acceptace","1","",""],["cookie","sc-cookies-accepted","true","",""],["cookie","sc-privacy-settings","true","",""],["cookie","sei-ccpa-banner","true","",""],["cookie","shareloft_cookie_decision","1","",""],["cookie","slimstat_optout_tracking","true","",""],["cookie","socialMediaStatus","false","",""],["cookie","splash_Page_Accepted","true","",""],["cookie","statistics","false","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","tGoogleAnalytics","disabled","",""],["cookie","techspot_pro_cookie_consent","1","",""],["cookie","tenstorrent_cookie_preferences","true","",""],["cookieAndReload","third-party","required","",""],["cookie","tincxTerminiPopUp","1","",""],["cookie","tp_privacy_base","1","",""],["cookieAndReload","trackEssentialCookie","enabled","",""],["cookie","tracking","yes","",""],["cookie","ui-tnc-agreed","true","",""],["cookie","user-cookies-set","1","",""],["cookie","userCookies","true","",""],["cookie","user_allowed_save_cookie","1","",""],["cookie","user_cookie_consent","false","",""],["cookie","user_gave_consent","1","",""],["cookie","user_gave_consent_new","1","",""],["cookie","valamis_cookie_analytics","false","",""],["cookie","valamis_cookie_marketing","false","",""],["cookieAndReload","valamis_cookie_message","true","",""],["cookieAndReload","vzs_consent_necessary","granted","",""],["cookie","warn","true","",""],["cookie","wishlist-enabled","1","",""],["cookie","ws-cookie-Marketing","false","",""],["cookie","ws-cookie-Techniques","true","",""],["cookie","wtr_cookie_consent","1","",""],["cookie","wtr_cookies_functional","1","",""],["cookie","www_hostfly_by:443-s1-CookiePRO_cancel","1","",""],["cookieAndReload","yshccmfg","true","",""],["cookieAndReload","cookies_confirmed_18","4"],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-functional","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["cookie","cookielawinfo-checkbox-analytics","no","",""],["cookie","cookielawinfo-checkbox-performance","no","",""],["local","COOKIE_CONSENT","no"],["local","CerezUyariGosterildi","true"],["local","CookieWarning","true"],["local","CookiesConsent","1"],["local","GDPR-fingerprint:accepted","true"],["local","ISOLAR_COOKIE_VISIT","1"],["local","LOCALSTORAGE_COOKIE_ALLOW","false"],["local","PrivacyPolicy[][core]","forbidden"],["local","PrivacyPolicy[][maps]","forbidden"],["local","PrivacyPolicy[][readSpeaker]","forbidden"],["local","PrivacyPolicy[][videos]","forever"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","__EOBUWIE__consents_accepted","true","","reload","1"],["local","accepted_cookie","true"],["local","accepted_cookies","true"],["local","akasha__cookiePolicy","true"],["local","analyticsNoticeDismissedSet","true"],["local","areCookiesAccepted","true"],["local","byFoodCookiePolicyRequire","false"],["local","cok","true"],["local","consents-analytics","false"],["local","cookie-accepted","1"],["local","cookie-consent","1"],["local","cookie-consent","false"],["local","cookie-consent","true"],["local","cookie-consent-v2","false"],["local","cookieConsent","1"],["local","cookieConsent","denied"],["local","cookiePolicy","true"],["local","cookieStatus","rejected"],["local","cookie_consent","denied"],["local","cookie_consent","no"],["local","cookie_usage_acknowledged_2","1"],["local","cookiebanner:extMedia","false"],["local","cookiebanner:statistic","false"],["local","cookies-consent","0"],["local","cookiesAccepted","false"],["local","cookiesAccepted","true"],["local","cookiesAceptadas","true"],["local","cookiesAgree","true"],["local","dismissed","true"],["local","dnt_message_shown","1"],["local","duckaiHasAgreedToTerms","true"],["local","framerCookiesDismissed","true"],["local","grnk-cookies-accepted","true"],["local","has-dismissed","1"],["local","isAcceptCookie","false"],["local","isAcceptCookie","true"],["local","isCookieAccepted","true"],["local","is_accept_cookie","true"],["local","localConsent","true"],["local","modal_terms_policy_update_notification","true"],["local","ngx-webstorage|cookies","false"],["local","no-cookie-notice-dismissed","true"],["local","optionalDataExchangeConsent","false"],["local","partnerConsentVersion","0"],["local","privacyModalSeen","true"],["local","psh:cookies-other","false"],["local","psh:cookies-seen","true"],["local","psh:cookies-social","true"],["local","sxCookie","true"],["local","takex3.cookie-consent","declined"],["local","user-preference","false"],["local","user_cookie","1"],["local","viewedCookieConsent","true"],["local","ytsc_accepted_cookies","true"],["local","zora-discover-14-03-23","false"],["session","cookie_reject","true"],["stopScript","document.createElement","admiral"],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","aktifit-che-cookie-categories","essential","",""],["cookie","emmi-che-cookie-categories","essential","",""],["cookie","luzerner-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-sk_cookies_consent_allowlist","0","",""],["cookie","acceptedCookiesRemarketing","required","",""],["cookie","cookie_consent_v2_0_functional_third_party","1","",""],["cookie","cookie_consent_v2_0_marketing_third_party","0","",""],["cookie","cookie_consent_v2_0_required","1","",""],["set","BrockmanAllowedCookies.functional","true"],["set","BrockmanAllowedCookies.targeting","true"],["cookie","ad_storage","denied","",""],["cookie","analytics_storage","denied","",""],["cookie","stickyCookiesSet","true","",""],["removeClass","show--consent","body","stay"],["cookie","cookie_analytics","0","",""],["cookie","cookie_functional","1","",""],["cookie","cookie_pref_saved","1","",""],["set","CookiePolicy","{}"],["set","CookiePolicy.init","noopFunc"],["cookie","Consent","0","",""],["stopAnimation","catch"],["removeText","script","realCookieBanner"],["set","realCookieBanner","undefined"],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["set","window.cmpmngr.setConsentViaBtn","noopFunc"],["cookie","cm_ads","0","",""],["cookie","cm_analytics","0","",""],["cookie","cm_default","1","",""],["cookie","N0_CONSENT","essential","",""],["local","cookieConsent","necessary"],["cookieAndReload","dgtlconsent","essential","",""],["cookie","tincx_cookie_notice_accepted","true","",""],["click",["button[data-test-id=\"reject-button\"]"],"","500"],["click",["[role=\"dialog\"]:has([href=\"https://www.facebook.com/policies/cookies/\"]) [aria-hidden=\"true\"] + [aria-label][tabindex=\"0\"]"],"","1000"],["click",["button.sp_choice_type_11"]],["click",["button[aria-label=\"Accept All\"]"],"","1000"],["cookie","consentUUID","4828f4be-a6c6-46d4-b46a-5a812a8c0f81_35"],["cookie","dm-euconsent-v2","CQEXy8AQEXy8ABpAIAENAtEgAAAAAEPgAAqIAABBqALMNCogD7IkJCLQMIoEAKgrCAigQAAAAkDRAQAmDAp2BgEusJEAIAUAAwQAgABRkACAAASABCIAJACgQAAQCBQAAgAACAQAMDAAGAC0EAgABAdAhTAggUCwASMyIhTAhCgSCAlsoEEgCBBXCEIs8CCAREwUAAAJABWAAICwWAxJICViQQJcQbQAAEACAQQgVCKTowBDAmbLVXiibRlaQFoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAIAA.YAAACfwAAAAA"],["cookie","pfUserCookPolicy","12562660:1"],["local","dlnews:settings","{\"state\":{\"cookiesConsent\":{\"marketing\":false,\"analytical\":false},\"chartsOptions\":[{\"id\":\"defi-tvl\"},{\"id\":\"top-protocol\"},{\"id\":\"dexs-volume\"},{\"id\":\"chains-tvl-pie\"}],\"isPriceFeedPaused\":false,\"showSubscriptionModal\":false},\"version\":2}"],["click",["button.fides-reject-all-button"],"","500"],["local","komoot_gdpr_data","{\"requestDone\":true,\"technicalAcceptedTrackers\":[],\"analyticsAcceptedTrackers\":[],\"profilingAcceptedTrackers\":[],\"lastAcceptedVersion\":1}"],["local","gdpr-done","true"],["local","cookiesSettings","{\"remarketing\":false,\"personalisation\":false,\"statistics\":false}"],["cookie","website_cookies_bar","{\"required\": true, \"optional\": false}"],["cookie","cookie_consent","100","1year"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["cookie","__consent","%5B%22required%22%5D","",""],["cookie","LEGO_COOKIE_SETTINGS","{\"preferences\":[{\"key\":\"necessary\",\"value\":true},{\"key\":\"analytics\",\"value\":false},{\"key\":\"legomarketing\",\"value\":false},{\"key\":\"thirdparty\",\"value\":false}]}"],["cookie","LEGO_COOKIE_SETTINGS","{\"preferences\":[{\"key\":\"analytics\",\"value\":false},{\"key\":\"legomarketing\",\"value\":false},{\"key\":\"necessary\",\"value\":true},{\"key\":\"thirdparty\",\"value\":false}]}"],["cookie","LEGO_OPT_OUT_SETTINGS","{\"preferences\":[{\"key\":\"doNotAdvertiseBasedOnMyPersonalData\",\"value\":true}]}"],["cookie","veriff_cookie_consent_completed","true","",""],["cookie","veriff_cookie_consent","%7B%22performance%22%3Afalse%2C%22functionality%22%3Afalse%2C%22targeting%22%3Afalse%7D"],["cookie","veriff_cookie_notice","%7B%22dismisssed%22%3Atrue%7D"],["local","acceptedCookies","{\"security\":true,\"analytics\":false,\"sentry\":false}"],["cookie","__consent","%5B%22required%22%5D"],["local","sddan:cmp","{\"tc\":\"CQdF08AQdF08ABcAKCENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA\",\"lp\":$now$}"],["cookie","euconsent-v2","CQdF08AQdF08ABcAKBENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA"],["cookie","cookie_consent","{\"purposes\":{\"marketing\":false,\"analytics\":false}}"],["local","COOKIE_CONSENT_STATUS_4124","\"dismissed\""],["cookie","euconsent","CQB2TAAQB2TAAGRABAENA8EgAAAAAAAAAAAAAAAUrgAAAAAA.YAAAAAAAAAAA,","","","domain","ilovefreegle.org"],["cookie","cookieyes-consent","consent:no,action:yes,necessary:yes,functional:no,analytics:no,performance:no,advertisement:no,other:no","","","domain","ilovefreegle.org"],["cookie","OptanonConsent","groups=C0004%3A0%2CC0005%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1%2CV2STACK42%3A1","","","domain","blick.ch"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["click",["button[kind=\"secondary\"][data-test=\"cookie-necessary-button\"]"],"","1000"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["click",["button[data-cookiebanner=\"accept_only_essential_button\"]"],"","1000"],["cookie","a9_cookie_control_prefs_v2","%255B%2522essential%2522%255D"],["cookie","cc_cookie","%7B%22level%22%3A%5B%22necessary%22%5D%2C%22revision%22%3A0%2C%22data%22%3Anull%2C%22rfc_cookie%22%3Atrue%7D","1year"],["cookie","cookiehub","eyJhbnN3ZXJlZCI6dHJ1ZSwicmV2aXNpb24iOjEsImRudCI6ZmFsc2UsImFsbG93U2FsZSI6dHJ1ZSwiaW1wbGljdCI6ZmFsc2UsInJlZ2lvbiI6IiIsInRva2VuIjoiUzZqU1p4bmtZcW5QaENqN3QxbkR4SXlkTnZtbFYxY2tmN1R6dXBhekQ1RWZoZjZ5MU45WHYxdnd6c2Z5UXJEMSIsInRpbWVzdGFtcCI6IjIwMjUtMDMtMjJUMjM6MDE6MjYuNDk0WiIsImFsbEFsbG93ZWQiOmZhbHNlLCJjYXRlZ29yaWVzIjpbXSwidmVuZG9ycyI6W10sInNlcnZpY2VzIjpbXSwiaW1wbGljaXQiOmZhbHNlfQ==","1year"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.pl"],["click",["#pubtech-cmp button[aria-label=\"Continue without accepting\"]"]],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["local","itera_cookie_consent","{\"strictlyNecessary\":true,\"analytics\":false,\"marketing\":false,\"functional\":false}"],["cookie","cookieConsent","{\"consentAnalytics\":\"denied\",\"consentAds\":\"denied\"}","1year"],["click",["button#CookieBoxSaveButton"],"","1000"],["local","admind_cookie_consent_v1","{\"necessary\":true,\"analytics\":false,\"preferences\":false,\"timestamp\":\"$currentISODate$\",\"version\":1}"],["click",[".didomi-continue-without-agreeing"]],["cookieAndReload","cookieConsent","onlyNeeded"],["local","cookieConsent","\"needed\""],["local","kc_cookie_consent","{\"analytics\":false,\"functional\":false,\"marketing\":false,\"ai\":false,\"necessary\":true,\"consentedAt\":\"$currentISODate$\",\"version\":\"1.1\"}"],["cookie","OPTOUTCONSENT","1:1&2:0&3:0&4:0","","","domain",".vodafone.pt"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","otakuthon_cookie_consent","{\"choice\":\"denied\",\"analytics\":false,\"updatedAt\":\"$currentISODate$\"}"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["cookie","_EVAcookieaccept","Y","1year"],["cookie","_EVAGDPRfunctional","Y","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A1%2CC0003%3A1%2CC0004%3A0%2CC0005%3A0","1year"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","consentUUID","f2fed351-3e4d-4e37-a3d6-bf942c6146e1_25"],["cookie","euconsent-v2","CP0C_wAP0C_wAAGABBENDbCgAP_AAAAAAApAJLNV_H__bX9r8X7_6ft0eY1f9_jz7uQxBhfJk-4F3LvW_JwX32E7NF36tq4KmRoEu1JBIUNlHIHUDUmwaogVrzHsakWcpTNKJ6BkkFMRU2dYCF5um4tjeQKY5_p_d3f52T-9_dv839zz38VHv3cZX--12PDdU5-9Dfn9fRfb89IL9_78v4v8_t_rk2_eT13_tetr_DAAAAaEgogAIAAXABQAFQAOQAeACAAGAAMoAaABqADwAIgATAAngBVADMAG8APQAfgBCQCGAIkARwAlgBNAClAGAAMOAZQBlgDZgHcAd8A9gD4gH2AfsA_wEAAIpARcBGACNAElAJSAUGAp4CrgFzAMUAaIA2gBuADiAIdASIAnYBQ4CjwFIgLYAXIAu8BgwDDYGRgZIAycBlwDOQGfANIgauBrIDbwG6gOCgcmBygDlwHjgPaAfSBBgCEMELQQvAhyBD0CH4EcQI-gR_AkUBJAIACAJoAtwNAEAKeAh0BnwDlBEAQAp4CHQGfAOUFQAwGfAOUAheMgBgM-AcoBC8hA4AAWABQAFwAMQAagBMACmAFUALgAYgA3gB6AEcAKUAYAAyoB3AHeAP8AigBJQCUgFBAKfAVEBVwC5gGKANoAc4A6gCVAFNAKsAWKAsoBaIC4AFyAMjAZOAzkBnwDRAGqgOAAcoA8cB9IEGAIUAQtAheBDoCHoEcQJFASQHQaQAFwAUABUADkAHwAgABdADAAMoAaABqADwAIgATAAngBVgC4ALoAYgAzABvAD0AH6AQwBEgCWAE0AKMAUoAwABhgDKAGiANkAd4A9oB9gH6AP8AikBFgEYAI6ASUAlIBQQCnwFRAVcAsQBc4C8gL0AYoA2gBuADiAHOAOoAfYBDoCLwEiAJUATIAnYBQ4CjwFNAKsAWKAsoBbAC3QFwALkAXaAu8BfQDBgGGgMegZGBkgDJwGVAMsAZcAzMBnIDPgGiANIAarA1cDWAG3gN1AcXA5MDlAHLgPHAe0A-kB9YEAQIMAQtAhfBDkEOgIegRxAjsBH0CP4EigJIDgAIC3CUDQABAACwAKAAcAA_ADAAMQAeABEACYAFUALgAYoBDAESAI4AUYAwABsgDvAH4AU-AqICrgFzAMUAdQBDoCJgEXgJEAUeAsUBZQC2IGRgZIAycBnIDPgGkANYAbeA4AB7QD6QIAgQPAgwBCECF4EPQI4gSKAkgBJUkABAW4UgpAALgAoACoAHIAPgBBADAAMYAaABqADwAIgATAAngBSACqAGIAMwAfoBDAESAKMAUoAwABlADRAGyAO-AfgB-gEWAIwAR0AkoBKQCgwFRAVcAuYBeQDFAG0ANwAdQA9oB9gEOgImAReAkQBOwChwFWALFAWwAuABcgC7QF9AMNgZGBkgDJwGWAMuAZyAz4BpEDWANZAbeA3UBwUDkwOUAcuA8UB44D2gH0gQYAhCBC0CF4EM4Icgh0BHECOwEfQI_gSKAkgUAAgLc.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0%2CSTACK42%3A0","1year"],["cookie","eupubconsent-v2","CPwbUmgPwbUmgAcABBENDSCgAAAAAH_AAChQJnNf_X__b2_r-_7_f_t0eY1P9_7__-0zjhfdl-8N3f_X_L8X52M5vF36tqoKuR4ku3bBIUdlHPHcTVmw6okVryPsbk2cr7NKJ7PEmlMbM2dYGH9_n9_z-ZKY7___f__z_v-v___9____7-3f3__5__--__e_V_-9zfn9_____9vP___9v-_9_3________3_r9_7_D_-f_87_XWxBQAJMNS4gC7IkZCbaMIoEQIwrCQqgUAFEAkLRAYQurgp2VwE-sBkAIEUATwQAhgBRkACAAASAJCIAJAjgQCAQCAQAAgAVCAQAMbAAPAC0EAgAFAdCxTigCUCwgyISIhTAhKkSCgnsqEEoP1BXCEMssCKDR_xUICNZAxWBEJCxehwBICXiSQPdUb4ACEAKAUUoViKT8wBDgmbLVXgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAA.YAAAD_gAAAAA","1year"],["cookie","allow_cookies","{\"essential\":\"1\",\"functional\":{\"all\":\"1\"},\"marketing\":{\"all\":\"0\"}}"],["click",["kpcf-cookie-toestemming >>> button[class=\"ohgs-button-primary-green\"]"],"","1000"],["click",[".privacy-cp-wall #privacy-cp-wall-accept"]],["local","user_consent","{\"version\":1,\"consents\":{\"statistics\":false,\"videoIntegration\":true}}"],["cookie","OptanonConsent","groups=C0003%3A1%2CC0002%3A1%2CC0001%3A1%2CC0005%3A1%2CC0004%3A1","1year"],["cookie","hp__gdpr_consent","!demographics=false!googletagmanager=false!facebook=true!twitter=true!instagram=true!youtube=true!optimize=false!helphero=false!fbpixel=false!iterable=false!kayakWidget=false!vimeo=true!lastminute=false!apple=true!google=true!hotjar=false!getYourGuide=false!gad=false","1year","","reload","1"],["cookie","hs365-accepted-cookies","[{%22description%22:%22Enable%20you%20to%20navigate%20and%20use%20the%20basic%20functions%20and%20to%20store%20preferences.%22%2C%22key%22:%22technically_required%22%2C%22label%22:%22Technically%20necessary%20cookies%22%2C%22isMandatory%22:true}%2C{%22description%22:%22Display%20third%20party%20content%20like%2C%20for%20example%2C%20YouTube%20videos%20or%20twitter%20feeds.%22%2C%22key%22:%223rdParty%22%2C%22label%22:%22Third-Party%20Content%22}]"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","Vendd:AcceptedCookieConsents","FunctionalityCookies=-29&StatisticsCookies=-30&MarketingCookies=-31"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["session","opd","\"1\""],["click",["#privacy-cp-wall-accept"]],["click",["[aria-labelledby=\"banner-title\"] > div[class^=\"buttons_\"] > button[class*=\"secondaryButton_\"] + button"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_save"],"","1000"],["cookie","3sat_cmp_client","{%22version%22:%22v1%22%2C%22iteration%22:1%2C%22consents%22:[{%22id%22:%22erforderlich%22%2C%22value%22:true}%2C{%22id%22:%22erfolgsmessung%22%2C%22value%22:true}%2C{%22id%22:%22personalisierung%22%2C%22value%22:false}%2C{%22id%22:%22socialMedia%22%2C%22value%22:false}%2C{%22id%22:%22twitter%22%2C%22value%22:false}%2C{%22id%22:%22instagram%22%2C%22value%22:false}%2C{%22id%22:%22facebook%22%2C%22value%22:false}%2C{%22id%22:%22drittsysteme%22%2C%22value%22:false}]}"],["cookie","3sat_cmp_configuration","true","",""],["cookie","OptanonConsent","groups=C0004%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1","1year"],["cookie","OnetrustActiveGroups","C0003C0001","1year"],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","consts","{%22ad_storage%22:%22denied%22%2C%22analytics_storage%22:%22denied%22%2C%22functionality_storage%22:%22granted%22}"],["cookie","_CookiesPolicyAccepted","[%22necessary%22]"],["click",["#ccAcceptOnlyFunctional"],"","4000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["click",["button[data-gdpr-expression=\"acceptAll\"]"]],["cookie","SEBConsents","%7B%22version%22%3A%222%22%2C%22consents%22%3A%7B%22mandatory%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%2C%22simplified_login%22%3Atrue%7D%7D"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","plenty-shop-cookie","{\"necessary\":{\"amazonPay\":true,\"consent\":true,\"consentActiveStatus\":true,\"externalId\":true,\"session\":true,\"csrf\":true,\"paypal-cookies\":true},\"tracking\":{\"googleanalytics\":false,\"bingads\":false},\"marketing\":{\"googleads\":false,\"facebookpixel\":false,\"pinterest\":false},\"media\":{\"reCaptcha\":true},\"convenience\":{\"languageDetection\":false}}"],["cookie","CookiesConsent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\"}"],["cookie","txl_consent_status","functional","","","domain","transferxl.com"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","cookiesaccepted","{%22marketing%22:false%2C%22statistic%22:false%2C%22thirdParty%22:true}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["local","cookieConsent","{\"created\":\"1\",\"versionNumber\":2,\"consents\":[{\"type\":\"ANALYTICS_STORAGE\",\"status\":\"DENIED\"},{\"type\":\"AD_STORAGE\",\"status\":\"DENIED\"},{\"type\":\"AD_USER_DATA\",\"status\":\"DENIED\"},{\"type\":\"AD_PERSONALIZATION\",\"status\":\"DENIED\"}],\"gtmParams\":{\"analytics_storage\":\"granted\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}}"],["click",[".button--necessary-approve"],"","2000"],["cookie","UN_cookie_consent_v2","%7B%22marketing%22%3A0%2C%22statistics%22%3A0%2C%22personalization%22%3A0%2C%22time%22%3A1711880201%2C%22id%22%3A%221%22%7D","","","reload","1"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["[data-testid=\"cookie-policy-banner-accept\"]"],"","500"],["cookie","consentUUID","e4ca3d8d-75f7-4b97-a468-25fc5e9dc1fd_32_33_34_38"],["cookie","consentUUID","1_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","pr-cookie-consent","[]"],["cookie","utwente__avgconsent","{\"a\":false,\"c\":true,\"v\":\"1\",\"lc\":\"$currentDate$\",\"isset\":true}","","","domain","utwente.nl"],["cookie","103by__cookiesNotification","{\"analytics\":false,\"advertising\":false,\"applied\":false}","","","reload","1"],["cookie","orejime","{%22mandatory%22:true%2C%22matomo-tag-manager%22:false}"],["click",["button.sd-cmp-ELoVp"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","vidal_consent","tracking=0&content=0&comm=0&pub=0&social=1&date_consent=$now$&validity_date_consent=$now$","","","domain","vidal.fr"],["click",["span#cmpbntyestxt"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["cookie","cookie_tracking_enabled","4-false"],["click",["button#btn-gdpr-accept"],"","1500"],["local","cookieConsent","{\"requiredCookies\":true,\"functionality\":true,\"advertisingAndRetargeting\":false,\"analytics\":false}"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","consent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"granted\",\"security_storage\":\"granted\"}"],["cookie","acceptCookies","{\"necessary\":true,\"preferences\":false,\"statistics\":false,\"marketing\":false}"],["click",["button[data-tpl-type=\"Button\"]"],"","1000"],["cookie","cookieConsent","{\"adConsentGranted\":false,\"adUserDataConsentGranted\":false,\"adPersonalizationConsentGranted\":false,\"analyticsConsentGranted\":false,\"personalizationConsentGranted\":false}","","","reload","1"],["cookie","cookie-consent-settings","%5B%5D"],["click",["a.cmptxt_btn_yes"]],["click",["button[data-action=\"adverts#accept\"]"],"","1000"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","cookiesConsent","{\"necessary\":true,\"statistical\":false,\"marketing\":false}","","","reload","1"],["cookie","cookieConsent","{\"essential\":true,\"analytical\":false,\"functional\":false,\"marketing\":false}"],["click",["button[title=\"Agree\"]"],"","1500"],["click",["button[title=\"Zustimmen\"]"],"","1000"],["cookie","_pandectes_gdpr","eyJzdGF0dXMiOiJjdXN0b20iLCJ0aW1lc3RhbXAiOjE3MzQ3OTQ2MjQsInByZWZlcmVuY2VzIjo2LCJpZCI6IjY3NjZkZDgxY2VmNzg3NzE0ZjU4YzAxZSJ9","1year"],["local","userTrackingConsent","{\"necessary\":true,\"marketing\":false}"],["click",["button[aria-label=\"Prijať všetko\"]"]],["cookie","CMSCookieLevel","0","",""],["cookie","CookieConsentPerformance","0","",""],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["button[id=\"fupi_decline_cookies_btn\"]"],"","1000"],["click",["button.inv-cmp-button.inv-font-btn"],"","1800"],["cookie","CookieConsentResult","$currentISODate$"],["cookie","cookieconsent_status","accept_functional"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","_consentCookie","{\"categories\":[\"required\"]}"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button[id=\"save-all-pur\"]"],"","1000"],["cookie","errCookieConsent","necessary,functional,embed"],["click",["a.js-cookie-popup"],"","650"],["click",["button.button_default"],"","800"],["click",["button[title=\"Accept\"]"],"","1000"],["click",["button[onclick=\"CookieInformation.declineAllCategories()\"]"],"","1000"],["click",["button#cookiebotDialogOkButton"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["click",["button.js-deny"],"","1500"],["click",["a.jliqhtlu__close"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["click",["button.button-large.secondary"],"","800"],["click",["button.button-large.primary-accent"],"","1300"],["click",["button.ui-cookie-consent__decline-button"],"","1000"],["cookie","cookie_settings","{\"necessary\":true,\"marketing\":false,\"analytics\":false,\"preferences\":false}"],["click",["button[data-dismiss=\"modal\"]"],"","1000"],["cookie","cookie-agreed-version","1.0.0"],["click",["div.button_cookies[onclick=\"RefuseCookie()\"]"]],["local","COOKIES_CONSENTS","{\"marketingAndStatistics\":false,\"personalization\":false,\"at\":1}"],["click",["button[id=\"ketch-banner-button-secondary\"]"],"","1000"],["click",["button.cmpt_customer--cookie--banner--continue"],"","1000"],["click",["button#cookieModuleRejectAll"],"","1000"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button#footer_tc_privacy_button_2"],"","1000"],["cookie","cookiePolicyGDPR__details","{\"cookieCreateTimestamp\":$now$}"],["cookie","cookiePolicyGDPR","1","",""],["cookie","cookiePolicyINCPS","1","",""],["click",["button[data-testid=\"granular-banner-button-decline-all\"]"],"","1500"],["cookie","CONSENTMGR","consent:false%7Cts:1"],["click",["button#saveCookieSelection"],"","1000"],["click",["input.cookieacceptall"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["input[value=\"Acceptér valgte\"]"],"","1000"],["click",["button[data-tid=\"banner-accept\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["cookie","analyticsConsents","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["click",["button[data-cookiebanner=\"accept_button\"]"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["click",["button#UCButtonSettings"],"500"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"750"],["click",["button.env-button--primary"],"","1000"],["click",["button#btnAcceptAllCookies"],"","1000"],["click",["button.save.btn-form.btn-inverted"],"","1000"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["cookie","cookiesjsr","{\"base\":false,\"analytics\":false}"],["cookie","cookie-processed-02","ck_1:true%2Cck_2:false"],["click",[".cmp-root-container >>> .cmp-button-accept-all"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button#c-s-bn"],"","700"],["click",["button#s-sv-bn"],"","850"],["click",["button.xlt-modalCookiesBtnAllowNecessary"],"","1000"],["click",["button#js-data-privacy-manage-cookies"],"","1000"],["click",["button#js-manage-data-privacy-save-button"],"1500"],["cookie","evendo_privacysettings","{\"confirmed\":1,\"level\":2,\"state\":{\"t\":{\"accept\":1},\"p\":{\"accept\":0},\"s\":{\"accept\":0},\"k\":{\"accept\":0}}}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true}"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["local","cookieformData","option0=1&analytical=0&performance=0&targeting=0&functional=0&marketing=0"],["click",["button[data-omcookie-panel-save=\"min\"]"],"","3500"],["cookie","user_cookie_consent","{\"analytics\":false,\"ad_storage\":false}"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["button[onclick=\"CookieConsent.apply(['ESSENTIAL'])\"]"],"","1000"],["click",["input#accept_selected_cookies"],"","1000"],["click",["div#close_button.btn"],"","1000"],["cookie","cookie_consent","{\"consent\":true,\"options\":[\"calendly\",\"google_maps\",\"podigee\",\"vimeo\",\"youtube\"]}"],["click",["button#btn-accept-required-banner"],"","1000"],["cookie","dw_cookies_accepted","{\"other\":false,\"analytical\":false,\"advertising\":false,\"social_networks\":false}"],["cookie","cookie_policy_version","1.0.1"],["cookie","ads","false","",""],["cookie","functional","true","",""],["cookie","measure","false","",""],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[title=\"Continue without accepting\"]"],"","1000"],["click",["button[title=\"Reject All\"]"],"","1000"],["cookie","CookieInformationConsent","{\"website_uuid\":\"0fabd588-2344-49cd-9abb-ce5ffad2757e\",\"timestamp\":\"$currentDate$\",\"consent_url\":\"https://www.karkkainen.com/\",\"consent_website\":\"karkkainen.com\",\"consent_domain\":\"www.karkkainen.com\",\"user_uid\":\"\",\"consents_approved\":[\"cookie_cat_necessary\",\"cookie_cat_functional\"],\"consents_denied\":[],\"user_agent\":\"\"}"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["cookie","Consent_status","!youtube=true!matomo=false!tarteaucitron=true"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["button.js-ot-deny"],"","1000"],["click",["button.cn-decline"],"","1000"],["cookie","cookiesOptions","{\"ad_storage\":0,\"analytics_storage\":0}"],["click",["button.btn-secondary[autofocus=\"true\"]"],"","1000"],["cookie","cookie_settings","{\"accepted\":true,\"performance\":false,\"functional\":false}"],["cookie","dragnsurvey_cc","{\"choice\":true,\"analytics\":false}"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["click",["a.cookie__close_text"],"","1000"],["cookie","orejime","{\"core\":true,\"analytics\":false,\"streaming\":false}"],["click",["a#eu-cookie-details-anzeigen-b"],"","600"],["click",["button.consentManagerButton__NQM"],"","750"],["cookie","_notified_","Cookies verified:"],["cookie","klaro","{\"functional\":true,\"analytics\":false,\"marketing\":false,\"others\":false}"],["click",["button#declineButton"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["local","consentBannerLastShown","1"],["local","consentState","{\"marketing\":false,\"analytics\":false,\"preferences\":false}"],["click",["a.reject--cookies"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["cookie","vzs_consent_necessary","granted"],["click",["button[title=\"Accept all\"]"],"","1000"],["cookie","RP_PRIVACY_SETTINGS","{\"isCookiesAccepted\":true}"],["click",["button#consent_wall_optout"],"","1000"],["cookie","cookieConsent","{\"necessary\":true,\"basic\":true,\"experience\":false,\"measurement\":false,\"targeting\":false}"],["local","userAgreeOfCookieOfData","{\"isUserAgreeCollectionOfCookies\":true,\"userConsentDataStorageTime\":1}"],["cookie","CookieScriptConsent","{\"action\":\"reject\",\"categories\":\"[]\"}"],["cookie","gdpr-opt-ins","[]"],["cookie","gdpr-categories","[%22required%22]"],["click",["div.modal-close"],"","1000"],["click",["button#c-t-bn"],"","1000"],["cookie","skovborghoghCookieConsent","{\"functionalOnOff\":false,\"statisticalOnOff\":false,\"marketingOnOff\":false,\"cookieId\":\"1\",\"dateOfConsent\":\"1\"}"],["cookie","lz-us-ac","NE%2CAN%2CMK","","","reload","1"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","allowCookies","[]"],["local","consent","\"granted\""],["click",["button[data-testid=\"zweiwegen-accept-button\"]"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["local","cookieSettings","{\"essential\":true,\"statistics\":false,\"thirdparty\":false,\"cookiesAccepted\":true}"],["click",["button.Cmp__action--yes"],"","2500"],["cookie","privacy-preferences","{\"essential\":true,\"analytics\":false}"],["click",["button.fig-consent-banner__accept"],"","1000"],["click",["button#zdf-cmp-deny-btn"],"","1000"],["click",["button[value=\"popup_decline\"]"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","STORAGE_PREFERENCES","{\"STRICTLY_NECESSARY\":true,\"PERFORMANCE\":false,\"FUNCTIONAL\":false,\"TARGETING\":false,\"SOCIAL_MEDIA\":false,\"PIXEL\":false,\"__VERSION\":4}"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["click",["a.weigeren.active"],"","1000"],["click",["button[aria-label=\"Alleen noodzakelijk\"]"],"","1000"],["click",["button#s-rall-bn"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["cookie","hw-cc-first-party","{\"uuid\":\"1\",\"statistics\":false,\"marketing\":false}"],["cookie","hw-cc-gtm","{\"statistics\":true,\"marketing\":false}"],["local","accepted_tos","20241119"],["local","terra_cookie_consent","{\"Ads\":false,\"Analytics\":false}"],["cookie","laravel_eu_cookie_consent","{\"essential_cookies\":\"1\"}","","","reload","1"],["click",[".show .modal-dialog .modal-content .modal-footer #RejectAllCookiesModal"],"","1000"],["click",["span[data-cookieaccept=\"current\"]"],"","1500"],["cookie","cookieConsent","a100","5256000"],["click",["a#accept-cookies"],"","1000"],["cookie","bmf_bstage_accept_cookie","{\"e\":true,\"f\":false,\"a\":false,\"d\":1}"],["cookie","_pandectes_gdpr","eyJjb3VudHJ5Ijp7ImNvZGUiOiJGSSIsInN0YXRlIjoiMTUiLCJkZXRlY3RlZCI6MTc0MDkyOTg5M30sInN0YXR1cyI6ImN1c3RvbSIsInRpbWVzdGFtcCI6MTc0MDkyOTkxMiwicHJlZmVyZW5jZXMiOjYsImlkIjoiNjdjNDdiNzgzN2MyYmQzZjQwMTJiMDM4In0=","1year"],["click",["button[title=\"Do not sell or share my personal information\"]"],"","1000"],["cookie","consentDate","$currentISODate$"],["cookie","consentUUID","37ab4eb6-4bfa-4619-8ee5-71b4a40871d7_52_55"],["click",["body > div[class=\"x1n2onr6 x1vjfegm\"] div[aria-hidden=\"false\"] > .x1o1ewxj div[class]:last-child > div[aria-hidden=\"true\"] + div div[role=\"button\"] > div[role=\"none\"][class^=\"x1ja2u2z\"][class*=\"x1oktzhs\"]"]],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["click",["input[onclick=\"choseSelected()\"]"],"","1000"],["click",["button.Distribution-Close"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["#CybotCookiebotDialogBodyLevelButtonStatisticsInline","#CybotCookiebotDialogBodyLevelButtonMarketingInline","#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection"]],["cookie","amcookie_allowed","1%2C4","1year"],["local","cookiePreferences","allow-required"],["click",["[data-form=\".eprivacy_optin_decline\"]"],"","1000"],["click",["com-consent-layer >>> #cmpDenyAll"],"","2500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["stopListener","click","/isTrusted.*stopImmediatePropagation/"],["click",["body > div[id] >>> #pg-modal #pg-accept-btn"]],["cookie","cookieSettings","%7B%22indicatorSeen%22%3Atrue%2C%22analyseCookies%22%3Afalse%2C%22marketingCookies%22%3Afalse%2C%22systemCookies%22%3Afalse%7D"],["local","efl-saved-consent","{\"categories\":{\"essential\":true,\"functional\":false,\"marketing\":false,\"other\":false}}"],["click",["body > div.w-screen.p-\\[1\\.25rem\\].fixed.left-0.top-0.flex button:first-child + button"]],["cookie","DMV_CONSENT","{\"analytics\":false,\"targeting\":false}"],["cookie","cookie_consent","{\"necessary\":true,\"targeting\":false,\"performance\":false,\"viewed\":true}"],["click",["#ketch-banner-buttons-container-compact > button#ketch-banner-button-primary"]],["cookie","_swb","ce58de8a-3d03-4cf7-a8ac-cc8f5573e48f","1year"],["cookie","cookie-preferences","eyJmdW5jdGlvbmFsIjp0cnVlfQ%3D%3D","","","reload","1"],["click",["button#button-3df9db503c"],"","1000"],["click",["button#c-t-bn"]],["click",["#pubtech-cmp button#pt-close"]],["click",["#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonPreferences","#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonStatistics","#CybotCookiebotDialog input#CybotCookiebotDialogBodyLevelButtonMarketing","#CybotCookiebotDialog button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection"]],["click",["button[data-testid=\"tou-agree-btn\"]"],"","2000"],["cookie","consent","{\"necessary\":true,\"preferences\":true,\"analytics\":false,\"marketing\":false,\"uncategorized\":false}","1year"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["cookie","dilosi_cookie","Accept_cookies"],["cookie","tarteaucitron","!eulerian-analytics=false!instagram=true!twitter=true!twitterembed=true!dailymotion=true!youtube=true"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0","","","domain","weddingbee.com"],["local","abcya_cb_production","{\"value\":\"1\",\"expiry\":9999999999999}"],["click",["button[class^=\"sd-cmp\"]:has(.sd-cmp-cWOb7)"],"","1000"],["click",[".CmpUnsubscriber .Cmp__action--yes"],"","1000"],["local","vcstate","{\"required\":{\"necessary\":true,\"functional\":false,\"analysis\":false,\"ads\":false,\"hasSetCookies\":1}}"],["local","@sumi/consent","{\"essential\":true,\"performance\":false,\"functional\":true,\"advertising\":false}"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopListener","","keyCode"],["stopTimeout","$"],["stopScript","$","Promise"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["stopListener","/copy|contextmenu/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnRead","disableEnterKey"],["stopScript","jQuery","oncontextmenu"],["stopListener","","undefined"],["stopScript","document.onselectstart"],["stopScript","document.onmousedown"],["stopScript","matchMedia"],["stopOnRead","shortcut"],["removeAttribute","oncontextmenu","body","complete"],["stopOnRead","alert"],["removeAttribute","oncontextmenu|onDragStart|onSelectStart"],["stopOnRead","document.onclick"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["replaceInXhr","/,\"category_sensitive\"[^\\n]+?\"follow_button\":\\{\"__typename\":\"CometFeedStoryFollowButtonStrategy\"[^\\n]+\"cursor\":\"[^\"]+\"\\}/g","}","/api/graphql"],["removeJson","require.0.3.0.__bbox.define.[].2.is_linkshim_supported require.0.3.0.__bbox.define.[].2.click_ids"],["stopOnWrite","disableSelection"],["stopScript","disableselect","reEnable"],["stopScript","document.onkeypress"],["set","console.clear","undefined"],["stopScript","console.clear","contextmenu"],["stopListener","/contextmenu|copy/"],["removeText","script","debugger"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","document.oncontextmenu"],["stopOnWrite","document.onkeydown"],["stopListener","contextmenu","_0x"],["stopTimeout","_detectLoop"],["stopScript","RegExp","contextmenu"],["stopListener","keydown","disabledKeys"],["replaceText","style","/\\.novel-box \\*:not\\(a\\)|@media print/g"],["stopInterval","devtool"],["stopTimeout","devtool"],["set","devtoolsDetector.launch","noopFunc"],["answerFetch","googlesyndication"],["stopOnWrite","ABB_config"],["set","login_completed","true"],["removeText","script","/oncontextmenu|wccp/"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopListener","keydown","123===i"],["stopOnWrite","clickIE4"],["stopScript","RegExp","disableRightClick"],["removeAttribute","onselectstart","html[onselectstart]"],["removeAttribute","oncopy|oncut|onmousemove|onmousedown|style","#lyric_area[oncopy]","complete"],["removeAttribute","oncontextmenu","#lyric_area > p[oncontextmenu]","complete"],["removeAttribute","oncontextmenu|onselectstart","body[oncontextmenu]","complete"],["replaceText","style","@media print {body { display: none !important; }}"],["removeText","script","onselectstart"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopListener","/dragstart|selectstart|touchstart|mouse/","","elements",".w-slide"],["answerFetch","www3.doubleclick.net"],["answerFetch","doubleclick"],["local","adBlockerAlert_lastShown","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopOnRead","blazemedia_adBlock"],["set","_adBlockCheck","true"],["set","navigator.storage.estimate","undefined"],["stopTimeout","ads","2000"],["stopTimeout","scan","500"],["stopScript","jQuery","#sign-up-popup"],["stopOnWrite","adBlockDetected"],["stopTimeout","onload_popup","8000"],["stopOnRead","_sp_._networkListenerData"],["set","BIA.ADBLOCKER","false"],["stopTimeout","()","2000"],["set","google_jobrunner","true"],["stopScript","document.getElementById","undefined"],["stopTimeout","()","1500"],["removeAttribute","oncontextmenu|ondragstart|onkeydown|onmousedown|onselectstart"],["set","pageService.initDownloadProtection","noopFunc"],["stopOnWrite","document.oncopy"],["stopTimeout","adsBlocked"],["stopScript","$","blur"],["stopOnRead","disableselect"],["stopTimeout","slideout"],["stopOnRead","_sp_.mms.startMsg"],["stopScript","document.getElementsByTagName","null"],["stopOnWrite","reEnable"],["stopOnWrite","ondragstart"],["removeAttribute","onselectstart|ondragstart"],["removeText","script","disableSelection"],["removeAttribute","oncontextmenu|onmousedown|onselectstart"],["stopTimeout","()","5000"],["stopOnRead","adBlockDetected"],["stopListener","/contextmenu|selectstart|copy/"],["answerXhr","googlesyndication"],["stopListener","contextmenu","a"],["stopTimeout","show"],["removeAttribute","ondrop|ondragstart"],["stopScript","onload"],["stopListener","/^(mouseout|mouseleave)$/"],["removeAttribute","onselectstart|ondragstart|onmousedown|onkeydown|oncontextmenu","body"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopOnWrite","generatePopup"],["stopListener","/contextmenu|keydown|dragstart/"],["removeAttribute","oncontextmenu|onselectstart|ondragstart|onclick"],["stopInterval","visibility","1000"],["stopOnRead","tjQuery"],["stopOnRead","disable_hot_keys"],["stopTimeout","adb"],["stopTimeout","offsetHeight","100"],["set","fuckAdBlock","trueFunc"],["stopOnWrite","disableselect"],["set","document.onkeydown","null"],["set","document.oncontextmenu","noopFunc"],["stopListener","mouseout"],["stopScript","disable_hot_keys"],["stopTimeout","pipaId","0"],["stopOnWrite","document.onkeypress"],["stopListener","/^(?:contextmenu|copy)$/"],["set","document.documentElement.AdBlockDetection","noopFunc"],["set","document.onmousedown","noopFunc"],["stopScript","String.prototype.charCodeAt","ai_"],["stopScript","jQuery","preventDefault"],["stopListener","/contextmenu|selectstart|select|copy|dragstart/"],["stopOnRead","_0x1a4c"],["set","ab","false"],["stopOnStack","encodeURIComponent","inlineScript"],["stopListener","/contextmenu|dragstart|keydown/","event.dispatch.apply"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopListener","","key"],["stopInterval","dfgh-adsbygoogle"],["stopTimeout","広告"],["set","Object.prototype.bgOverlay","noopFunc"],["set","Object.prototype.fixedContentPos","noopFunc"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopOnStack","document.oncontextmenu"],["stopOnStack","Object","/(?=^(?!.*(jquery|inlineScript)))/"],["stopScript","RegExp","googlebot"],["stopOnRead","sneakerGoogleTag"],["removeAttribute","onclick","[onclick=\"myFunction()\"]"],["stopOnRead","wccp_pro_iscontenteditable"],["stopTimeout","ad"],["answerFetch","ads"],["stopOnRead","googletag"],["removeText","script","btnHtml"],["fastTimeout","count"],["stopListener","mouseout","cookie"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["session","fs.adb.dis","1"],["replaceText","script","if(floovy()) {","if(false) {"],["stopOnRead","googletag.cmd"],["click",["[data-automation=\"continue-to-ads-btn\"]"],"","10000"],["stopInterval","devtoolsDetector"],["local","ad_blocker","false"],["stopEvalIf","debugger"],["stopOnRead","checkDevTools"],["removeText","script","ab927c49cf1b"],["set","adblock","2"],["removeText","script","adblock"],["removeText","script","disableselect"],["stopListener","load","ad-wrap"],["click",[".erc-existing-profile-onboarding-modal button[class^=\"modal-portal__close-button\"]"]],["replaceText","style","@media print"],["stopScript","RegExp","console"],["stopTimeout",".LoginSection"],["set","confirm","noopFunc"],["fastInterval","counter","1000","0.001"],["set","HTMLImageElement.prototype.onerror","undefined"],["stopOnRead","PieScriptConfig"],["local","adblockNotice","{\"dismissed\":true,\"impressionCount\":1}"],["stopScript","alert","location.href"],["stopListener","mousedown","function(t)"],["removeText","script","getComputedStyle"],["stopTimeout","ad_blocker_detector_modal"],["local","android-install-modal-skipped-until","9999999999999"],["removeClass","dragscroll"],["set","show_modal","noopFunc"],["removeAttribute","href","[href*=\"ad.adverticum.net\"]"],["cookie","FTR_Article_PageView","2","",""],["local","appDownloadPromptDismissedV3Ttl","{\"value\":\"99999999999999\",\"expiresAt\":99999999999999}"],["stopScript","document.addEventListener","preventDefault","/^data:text\\/javascript/"]],"sites":{"cinemablend.com":[0,962],"foxvalleyfoodie.com":[0],"listenonrepeat.com":[0],"readlightnovel.org":[0],"bgk.pl":[1],"cyberforum.de":[1],"technoalpin.com":[1],"funnelcockpit.com":[2],"werkenbijkruidvat.be":[3],"dj4events.fr":[4],"les-anges-gardiens.fr":[4],"lesjardinsinterieurs.com":[4],"nature-et-bois.fr":[4],"saubusse-thermes.com":[4],"systelia.fr":[4],"milestone66.hu":[5],"reformsziget.hu":[5],"figurepos.com":[6],"eco-toimistotarvikkeet.fi":[7],"hyte.com":[8],"seb.se":[9],"aegon.es":[10,11,12,32],"kocbayi.com.tr":[13],"forosupercontable.com":[14],"qrzcq.com":[15],"ebikelohr.de":[16],"dslbank.de":[17],"arera.it":[18],"opayweb.com":[19],"spline.design":[19],"dentmania.de":[20],"hanos.nl":[21],"wagner-tuning.com":[22,23,24,25],"bassolsenergia.com":[26],"karel.cz":[27,28,29],"mo-tools.cz":[27,28,29],"nutrimedium.com":[27,28,29],"openreach.com":[30],"snapchat.com":[31,39,43,44,260],"pickmypostcode.com":[33],"epenta.sk":[34,35],"keeb.supply":[36],"reclutamiento.defensa.gob.es":[37],"myrewardspoints.com":[38],"microcenter.com":[40],"viajesatodotren.com":[41],"agame.com":[42],"jetztspielen.de":[42],"jeux.fr":[42],"ryanair.com":[45,696],"readly.com":[46],"docs.apica.io":[47],"docs.eclipse.xyz":[47],"news.kenmei.co":[47],"hubspot.com":[48],"swissaccounting.org":[49],"blablacar.com.tr":[50],"crunchyroll.com":[51,466,945],"codex.online":[52],"mash.ru":[53],"cork.arccinema.ie":[54],"aqua-store.fr":[55],"monese.com":[56,58,59],"verumvinum.se":[57],"sportsstation.id":[60],"clipchamp.com":[61],"gdemoideti.ru":[61],"singkinderlieder.de":[62],"pccomponentes.com":[63],"ankersolix.com":[64],"leafly.com":[65,367],"digimobil.es":[66,86],"mydigi.digi.pt":[66,86],"kancelarskepotreby.net":[67,223,243],"dinamalar.com":[68],"wildthings.club":[69],"xledger.net":[70],"singaporeair.com":[71],"ticketingcine.fr":[72],"smartfilmbase.se":[73,85,278],"kupbilecik.de":[74,124],"dbschenkerarkas.com.tr":[75,76,248,335],"kvk.nl":[77,81,138],"anns.tw":[78],"countess.tw":[78],"faduobra.com":[78],"freshdays-shop.com":[78],"gartencenter-meier.ch":[79,80,220],"bonn.sitzung-online.de":[82],"elevator.de":[83],"erdbeerprofi.de":[83],"foryouehealth.de":[83],"holzkern.com":[83],"mtbmarket.de":[83],"novap.fr":[83],"okfurniture.co.za":[83],"atani.com":[84,180],"jn.fo":[87,265],"domeny.art.pl":[88],"bitso.com":[89],"ktchng.com":[90],"ige.ch":[91],"swaggystocks.com":[92],"cifraclub.com":[93],"poudouleveis.gr":[94,95,162],"kapoorwatch.com":[96],"la-grotta-solar.es":[97,98,99,100,101],"prodyna.com":[102,184,185,186],"101internet.ru":[103],"northumbriasport.com":[104],"aspock.com":[105],"focusonreproduction.eu":[105],"napos.cz":[105],"pirmediat.fi":[105],"gansel-rechtsanwaelte.de":[106],"sander-apotheken.de":[107],"fz-juelich.de":[108],"myriadicity.net":[108],"sudoku.coach":[109],"bettertires.com":[110],"hoesjesdirect.nl":[111],"luvly.care":[112],"wko.at":[112],"nadia.gov.gr":[113],"rega.ch":[114],"lc.paragon-software.com":[115],"hygieniapassit.info":[116],"5asec.ch":[117],"caf.fr":[117,581],"rockpoint.sk":[118],"snowboardel.es":[118],"proex2000.cz":[119],"lilcat.com":[120],"bajuwarenhof.de":[121],"dndbeyond.com":[122],"psbank.ru":[123],"tunnelmb.net":[125],"balance-fahrradladen.de":[126],"der-schweighofer.de":[126],"gerho.it":[126,273],"hela-shop.eu":[126],"riapsport.de":[126],"shop.almawin.de":[126,254,255,289],"vivande.de":[126],"wohlleben-sports.de":[126],"sugi-net.jp":[127],"optimism.io":[128],"gryphline.com":[129],"ford.de":[130],"ford.no":[130],"pricehubble.com":[131],"instantoffices.com":[132],"paf.se":[132],"app.filen.io":[133,456],"seacom.co.za":[134],"seacom.com":[134],"redro.pl":[135],"search.upright-music.dk":[136],"pervyi-tv.online":[137],"ilmotorsport.de":[139],"nationalholidays.com":[140],"showtv.com.tr":[141],"tise.com":[142],"exclusivevip.gr":[143],"mikroutsikos.gr":[143],"sunshine.gr":[143],"valuexh.life":[144,931],"folimage.fr":[145,163],"foto-gregor.de":[146],"pixers.com.tr":[147,157,178],"freeletics.com":[148],"tullingecupen.se":[148],"ouderenfonds.nl":[149],"fydeos.io":[150,352],"opengraph.xyz":[151],"nettyworth.io":[152],"polizei-beratung.de":[152,253],"guard.io":[153],"avito.ru":[154],"stiegeler.com":[155],"ifortuna.sk":[156,235,267],"dailymotion.com":[158,411,412],"samsungsds.com":[159],"levi.pt":[160],"sororedit.com":[161],"theateramrand.de":[164],"hot.si":[165,244,245,246],"randivonal.hu":[166],"blista.de":[167,169],"bgs-shop.de":[168],"ehealth.gov.gr":[170],"chromeindustries.com":[171],"md-store.de":[171],"tannheimertal.com":[171],"thinktankphoto.com":[172],"grants.at":[173],"rameder.de":[174],"pzw.org.pl":[175],"secrid.com":[176],"salzer.at":[177],"galaxykayaks.ro":[179],"chocolateemporium.com":[181],"turboimagehost.com":[182],"twenga.fr":[183],"twenga.pl":[183],"biegnaszczyt.pl":[187],"careers.cloud.com":[188],"webtrack.dhlglobalmail.com":[189],"xxxcams.com.es":[190],"octopus.energy":[191],"dasfutterhaus.at":[192,649],"event.educathai.com":[193],"bien.no":[194,195],"udi-immo.com":[196],"onderwijsvacaturebank.nl":[197],"liisakoski.com":[198],"bikepro.de":[199],"hexen-werkstatt.shop":[199],"holland-shop.com":[199],"ymere.nl":[200],"gmx.fr":[201],"feature.fm":[202],"datahub.hku.hk":[203,204],"popcornflix.com":[205],"legalteam.hu":[206],"quebueno.es":[207],"agenziavista.it":[208],"sam.si":[209,210,217],"wewantjusticedao.org":[211],"auth.kontur.ru":[212],"twomates.de":[213],"meiosepublicidade.pt":[214,215],"xn--lkylen-vxa.se":[216],"xfree.com":[218],"autohaus-diefenbach.de":[219],"ford-arndt-goerlitz.de":[219],"ford-hommert-coburg.de":[219],"ford-jungmann-wuppertal.de":[219],"ford-kohlhoff-mannheim.de":[219],"renault-hoffmann-niedernhausen.de":[219,676,677],"notdiamond.ai":[221],"hitech-gamer.com":[222],"noriel.ro":[224],"falabella.com":[225],"microlinkpc.com":[226,232],"xxxshemaleporn.com":[227,266],"grizly.hu":[228],"grizly.ro":[228],"kyoceradocumentsolutions.it":[229,397,398],"kyoceradocumentsolutions.mx":[229,397,398],"kyoceradocumentsolutions.ru":[229,397,398],"moidom.citylink.pro":[230],"mustijamirri.fi":[231,669],"musti.no":[233,669],"rudalle.ru":[234],"adidas.co.kr":[236],"adidas.sk":[236],"nio.com":[237],"chatgpt.com":[238,239],"moebel-mahler-siebenlehn.de":[240,241],"electronoobs.com":[242],"genomicpress.kglmeridian.com":[247],"brettspiel-angebote.de":[249,264],"flagma.by":[250],"scheidegger.nl":[251],"fincaparera.com":[252],"miceportal.com":[256],"schwanger-in-bayern.de":[257],"braunau.at":[258],"bzgsaltenschlern.it":[258],"jenbach.at":[258],"niederdorf.eu":[258],"racines.eu":[258],"sand-in-taufers.com":[258],"stlorenzen.eu":[258],"stmp.it":[258],"ostrzegamy.online":[259],"swisscard.ch":[261],"7-eleven.com":[262],"shareloft.com":[263],"posterstore.dk":[268],"posterstore.kr":[268],"developer.nintendo.com":[269,275],"dexterdaily.com":[270],"tenstorrent.com":[271],"stroga-festival.de":[272],"tp-link.com":[274],"diffus.de":[276],"rule34.paheal.net":[277],"eatsalad.com":[279],"istore.co.za":[280],"gasspisen.se":[281],"sseriga.edu":[282,283],"valamis.com":[284,285,286],"vetzoo.se":[287],"calendardate.com":[288],"shopbuddies.fr":[290,291],"waitrose.com":[292,293],"hostfly.by":[294],"yesstyle.com":[295],"baur.eu":[296],"automationafrica.co.za":[297],"bomdia.eu":[297],"brusselshealthnetwork.be":[297],"clausnehring.com":[297],"dublinhealthscreening.ie":[297],"espacocasa.com":[297],"natureatblog.com":[297],"nomanssky.com":[297],"safehaven.io":[297],"serverprofis.de":[297],"steamdeckhq.com":[297,298,299,300,301,302],"uvetgbt.com":[297],"worldcupchampionships.com":[297],"xymogen-sa.co.za":[297],"manuals.annafreud.org":[303],"akkushop-turkiye.com.tr":[304],"applecinemas.com":[305],"alfa.com.ec":[306],"rts.com.ec":[306],"tropicalida.com.ec":[306],"fvd.nl":[307],"isolarcloud.com":[308],"isolarcloud.eu":[308],"twgtea.com":[309],"vogelsbergkreis.de":[310,311,312,313],"14.ru":[314],"161.ru":[314],"173.ru":[314],"26.ru":[314],"45.ru":[314],"51.ru":[314],"63.ru":[314],"fontanka.ru":[314],"sochi1.ru":[314],"eschuhe.de":[315,575],"tattoodo.com":[316,317],"akasha.org":[318],"massaschadeconsument.nl":[319],"hospihousing.com":[320],"byfood.com":[321],"etelecinema.hu":[322],"receptagemini.pl":[323],"rozklady.bielsko.pl":[324],"gptgirlfriend.online":[325],"emergetools.com":[326],"atlas.workland.com":[327],"skynet.certik.com":[328],"cryptofalka.hu":[329],"turbo.ai":[329],"opmaatzagen.nl":[330],"plente.com":[331],"rightsize.dk":[332],"luel.ai":[333],"granola.ai":[334],"haleon-gebro.at":[336,337],"alohafromdeer.com":[338],"photo.codes":[339],"kundenportal.harzenergie.de":[340],"novaventa.com":[341],"bazaartracker.com":[342],"polypane.app":[343],"geizhals.eu":[344],"duckduckgo.com":[345,953],"zave.it":[346],"gronkh.tv":[347],"daraz.com":[348],"baseblocks.tenereteam.com":[349],"ishoppurium.com":[350],"fiyat.mercedes-benz.com.tr":[351],"fydeos.com":[352],"komdigi.go.id":[353],"kroger.com":[354],"home.shortcutssoftware.com":[355],"cape.co":[356],"store.toogoodtogo.com":[357,358],"metamask.io":[359],"nhnieuws.nl":[360,361,362],"salex.md":[363],"taketaketake.com":[364],"arweave.org":[365],"format.bike":[366],"subscribercounter.com":[368],"zora.co":[369],"brightonandhovealbion.com":[370],"cattime.com":[371],"scholpp.es":[372],"klinger.fi":[373],"portea.fr":[373],"weetabix-arabia.com":[373],"emmi.com":[374],"emmilangnau.ch":[375],"emmi-luzerner.ch":[376],"puzzleyou.sk":[377],"conotoxia.com":[378],"larsbengtsson.se":[379,380,381],"eurogamer.es":[382,383,467,468,469,470],"stickypassword.com":[384,385,386],"bomagasinet.dk":[387],"jobs.cz":[387],"panwybierak.pl":[387],"prace.cz":[387,614],"vesely-drak.cz":[387],"autobedrijfnaessens.be":[388,389,390],"saos.org.pl":[391,392],"art-harder.de":[393],"golfschwung.com":[393],"getaawp.com":[394,396],"minaprotocol.com":[395],"accace.sk":[396],"afi-ipl.org":[396],"angelmagazin.de":[396],"animalwebcams.net":[396],"automatiksysteme.com":[396],"babiceurican.cz":[396],"blindbild.com":[396],"carbon.ag":[396],"classic-emaille.de":[396],"cloudiway.com":[396],"cocktailsworld.net":[396],"der-windows-papst.de":[396],"efg-passau.de":[396],"energiemetropole-leipzig.de":[396],"erbsenprinzessin.com":[396],"estudio-nous.com":[396],"fasteninfos.de":[396],"feuerhexen.de":[396],"flow-in-yoga.de":[396],"fschemie-goettingen.de":[396],"gosch.de":[396],"htvb.org":[396],"hundewelpe.de":[396],"hundgemacht.net":[396],"iqskitchen.de":[396],"karlhoeffkes.de":[396],"kiyoua-news.de":[396],"knauer-galabau.de":[396],"lacasadavantialsole.org":[396],"lang-ag.com":[396],"lemarit.com":[396],"lightcon.com":[396],"locandazita.com":[396],"luegeten.ch":[396],"m-m-m.de":[396],"mack-design.com":[396],"madame-lenormand.de":[396],"mannschaft.com":[396],"miriamkreativ.de":[396],"music-service-geiger.de":[396],"nachbelichtet.com":[396],"narrwalla.de":[396],"neumarkt-egna.it":[396],"osmc.de":[396],"patria.net":[396],"pentadoc-radar.com":[396],"reisekontakte.at":[396],"savvista.com":[396],"schreiners-it.de":[396],"smiley.blue":[396],"sonderversum.com":[396],"sv-langenfeld.de":[396],"tango-flores.de":[396],"tourismus-uckermark.de":[396],"webtimiser.de":[396],"weimar-touristinformation.de":[396],"welte-glasuren.com":[396],"zertificon.com":[396],"zouboulis.com":[396],"sourceforge.net":[399],"urjalansanomat.fi":[400,401,402],"flynorse.com":[403],"valostore.no":[404],"monkey47.com":[405],"pohl-immobilien.it":[406],"troyer.it":[406],"gemini.google.com":[407],"facebook.com":[408],"heise.de":[409],"forbes.com":[410,486],"pizzafan.gr":[413],"dlnews.com":[414],"nytimes.com":[415,536,847,848],"komoot.com":[416],"krasa.cz":[417,418],"ontinet.com":[419],"launer.com":[420],"1001hry.cz":[421,480,481],"gamespot.com":[421,464],"isladejuegos.com":[421,480,481],"pushsquare.com":[421,466,471,472,854],"zoom.us":[421,492,493],"libero.it":[422],"lastmile.lt":[423,431],"education.lego.com":[424],"lego.com":[425,426,440],"veriff.com":[427,428,429],"monkeytype.com":[430],"kotaku.com":[432,433],"fotografiska.com":[434],"hatch.co":[435],"ilovefreegle.org":[436,437,603],"blick.ch":[438,439,466],"everyeye.it":[439,447,746],"maxi.ca":[439,499],"realcanadiansuperstore.ca":[439,499],"obi.ch":[441],"ai.meta.com":[442],"aimigo.coach":[443],"gymglish.com":[443],"siivous.fi":[444],"hus.fi":[445],"filehippo.pl":[446],"auto-onderdelen24.nl":[448,449],"autoalkatreszonline24.hu":[448,449],"czesciauto24.pl":[448,449],"pkwteile.ch":[448,449],"iteraplay.com":[450],"tietokonekauppa.fi":[451],"lpi.org":[452],"admind-ai.com":[453],"clubic.com":[454,520],"filen.io":[455],"satualumni.itb.ac.id":[457],"vodafone.pt":[458],"autoritedelaconcurrence.fr":[459],"carrieres.groupegalerieslafayette.com":[459],"otakuthon.com":[460],"gearnews.com":[461],"hoerbert.com":[461],"evaair.com":[462,463],"mollyladies.de":[465],"zierlicheladies.de":[465],"buienradar.be":[466],"rugbypass.com":[466],"southparkstudios.com":[466,584],"wizzair.com":[466],"eurogamer.nl":[467,468,469,470],"gamesindustry.biz":[467,468],"call-a-pizza.de":[473],"ohra.nl":[474],"corriere.it":[475],"noctua.at":[476],"breitbart.com":[477],"urlaubspiraten.de":[478],"viajerospiratas.es":[478],"hubsite365.com":[479],"stergioufamily.gr":[482],"plastiflora.pl":[483],"salonydenon.pl":[483],"makemytrip.com":[484],"sosfanta.com":[485],"beursonline.nl":[487],"dailybuzz.nl":[487],"saunierduval.at":[488],"group.vattenfall.com":[489],"3sat.de":[490,491,693],"o2.fr":[494],"seloger.com":[494],"societe.com":[494],"flip.gr":[495],"andersiahotel.pl":[496],"nutri-plus.de":[497],"timesunion.com":[498],"cloud.google.com":[500],"huffingtonpost.fr":[501],"seb.lv":[502],"rtvdrenthe.nl":[503],"stilord.com":[504],"onlia.ca":[505],"transferxl.com":[506],"cmp-sp.tagesspiegel.de":[507],"cmp2.freiepresse.de":[507],"sazkamobil.cz":[508],"scotsman.com":[509],"burnleyexpress.net":[509],"auto.nl":[510],"eurocard.com":[511],"tlkhorgaszaruhaz.hu":[512],"s-pankki.fi":[513],"bayer04.de":[513],"fitnessfirst.de":[513],"mapillary.com":[514],"t-online.de":[515],"bt.no":[516],"ansa.it":[517],"internazionale.it":[517],"lastampa.it":[517],"privacy.menshealth.de":[518],"consent.desired.de":[518],"barometern.se":[519],"atresmedia.com":[519],"bemad.es":[519],"bonniernews.se":[519],"courrier-picard.fr":[519],"cuatro.com":[519],"distrifood.nl":[519],"dnevnik.hr":[519],"dvhn.nl":[519],"elcorreo.com":[519],"eldesmarque.com":[519],"elperiodico.com":[519],"melodia-fm.com":[519],"naszemiasto.pl":[519],"nationalgeographic.com.es":[519],"okdiario.com":[519],"profil.at":[519],"public.fr":[519],"rfi.fr":[519],"sensacine.com":[519],"laprovincia.es":[520],"bienpublic.com":[520],"lesechos.fr":[520,557],"marianne.net":[520,555],"jaysjournal.com":[520],"turvakauppa.com":[521],"utwente.nl":[522],"103.by":[523],"uliege.be":[524],"futbolfantasy.com":[525],"starhotels.com":[526],"vidal.fr":[527],"4fansites.de":[528],"infranken.de":[528],"tirolerjobs.at":[529],"doordash.com":[530,963],"tempo.pt":[531],"florence.com.tr":[532],"szlz.de":[533],"schindelhauerbikes.com":[534],"fletcherhotelscheveningen.nl":[535],"prospre.io":[537],"joinrs.com":[538],"berlin-live.de":[539],"thueringen24.de":[539],"pdfupload.io":[540],"booking.com":[541],"ceskatelevize.cz":[541],"de.vanguard":[541],"fello.se":[541],"nintendo.com":[541],"questdiagnostics.com":[541],"rockstargames.com":[541],"spiele.heise.de":[541],"theepochtimes.com":[541,899],"nowtv.com.tr":[541],"tradersunion.com":[542],"nizke-napeti.cz.abb.com":[543],"lovo.ai":[544],"cmp.heise.de":[545,546],"sportamore.com":[547],"crumblcookies.com":[548],"privacy.topreality.sk":[549],"privacy.autobazar.eu":[549],"krungsrifinnovate.com":[550,551,558],"adnkronos.com":[552,553],"einthusan.tv":[552,553,826],"youcat.org":[554],"edreams.it":[555],"egora.fr":[555],"festo.com":[555],"francemediasmonde.com":[555],"vistaalegre.com":[555],"tribecawine.com":[556],"energie-aanbiedingen.com":[559],"baseendpoint.urbia.de":[560],"golem.de":[560],"consent.t-online.de":[560],"consent2.express.de":[560],"outdooractive.com":[561],"cookist.it":[562],"lexplain.it":[562],"gmx.net":[563,902],"err.ee":[564],"internetaptieka.lv":[565,566],"spcmp.crosswordsolver.com":[567],"ecco.com":[568],"reserved.com":[569],"metro.sk":[570],"metro-cc.ru":[571],"balay.es":[572],"dafy-moto.com":[573],"akkushop.de":[574],"ecipele.hr":[575],"eobuv.cz":[576,577],"swedbank.ee":[578],"arcadiafinance.co.za":[579],"zitekick.dk":[580],"vola.fr":[582],"erli.pl":[583],"atida.fr":[585],"vestel.es":[586],"clairejoster.com":[587],"erstecardclub.hr":[588],"ing.pl":[589,590,591],"resy.com":[592],"services.totalenergies.fr":[593],"malerblatt-medienservice.de":[594],"architekturbuch.de":[594],"medienservice-holz.de":[594],"casius.nl":[595],"vakgaragevannunen.nl":[596],"envafors.dk":[597],"roli.com":[598],"wu.ac.at":[599],"trexanchemicals.com":[599],"portalprzedszkolny.pl":[600],"nebius.com":[601],"transparency.meta.com":[602],"sinsay.com":[604,605],"stockholmresilience.org":[606],"cesukoncertzale.lv":[607],"icvs2023.conf.tuwien.ac.at":[608],"lilliputpress.ie":[609],"landshut.de":[610],"desitek.dk":[611],"serienjunkies.de":[612],"clickskeks.at":[613],"wittmann-group.com":[613],"suncalc.org":[615,616],"canyon.com":[617,618,619],"panzerfux.de":[620],"store.godox.pl":[621],"vikoberallebiler.dk":[622,623],"noicompriamoauto.it":[622,623],"auto-doc.fr":[624],"autoalkatreszek24.hu":[624,955],"besteonderdelen.nl":[624,955],"titancoop.sm":[625],"fllifranchini.com":[625],"gies.sm":[625],"superwatchman.com":[626],"eam-netz.de":[627],"reliablecontrols.com":[628],"envirodesign.eu":[629],"doprava-usti.cz":[629],"dolin.eu":[629],"egrus.cz":[629],"omnibooks.cz":[629],"domaciobuv.com":[629],"jirislezak.cz":[629],"mirdacars.cz":[629],"vestax.net":[629],"wohnen-im-alter.de":[630],"herrvoneden.com":[631],"golfbreaks.com":[632],"gastronovi.com":[633],"unisg.ch":[634],"paulaschoice.nl":[635],"beobank.be":[636,637,638,639],"dpdgroup.com":[640],"arktis.de":[641],"consent.dailymotion.com":[642],"laposte.fr":[642],"consent-manager.thenextweb.com":[643],"karkkainen.com":[644],"elmleblanc-optibox.fr":[645],"pin-freunde.de":[646],"intersport.com.cy":[647],"jpg.fr":[648],"transgourmet.de":[649],"bta.ee":[650],"vinmonopolet.no":[651],"atomichub.io":[652],"dragnsurvey.com":[653],"allendesignsstudio.com":[654],"miumiu.com":[655],"blogs.pcsoft.fr":[656],"smileypack.de":[657,658],"kais-caravan.dk":[659],"dancamper.dk":[659],"e-kruk.pl":[660],"fdm-travel.dk":[661],"velliv.dk":[661],"costautoricambi.com":[662],"lotto.it":[662],"surnamedb.com":[663,664],"thebathcollection.com":[665],"karenmillen.com":[666,667],"betterhomes.de":[668],"sourcepoint.theguardian.com":[670,714],"residentportal.com":[671],"cybersim.de":[672],"sim24.de":[672],"roshtein.com":[673],"puravita.ch":[674],"programmes.uliege.be":[675],"maisonmargiela.com":[678],"dragonflyshipping.ca":[679],"outdooradventure.dk":[680],"lezhinus.com":[681],"ulricehamnssparbank.se":[682],"sparbankengotland.se":[682],"ltvsparbank.se":[682],"lekebergssparbank.se":[682],"laholmssparbank.se":[682],"ivetoftasparbank.se":[682],"sparbankenskane.se":[682],"sparbankenlidkoping.se":[682],"haradssparbanken.se":[682],"fryksdalenssparbank.se":[682],"masku.com":[683],"censhare.com":[684],"beatsperminuteonline.com":[685],"aachener-zeitung.de":[686],"ledocom.cz":[687],"lamagnalonga.org":[687],"gymnosport.com":[687],"easyhomes.com.es":[687],"congresoscostadelsol.com":[687],"acaluca.org":[687],"bio-cord.es":[687],"brendanoharamp.scot":[687],"caytas.com.tr":[687],"centropolisportivomassari.it":[687],"cervosgrup.com":[687],"euroenvio.com":[687],"goia.org.pl":[687],"helitecnics.com":[687],"ict-project.it":[687],"routershop.nl":[688],"banja-tellig.de":[689],"lequipe.fr":[690,756],"sex.com":[691],"gala.fr":[692],"fbto.nl":[694],"hs-kempten.de":[695],"ku.de":[695],"inyova.ch":[697],"winparts.nl":[698],"chronext.nl":[699],"univie.ac.at":[700],"lucidchart.com":[701],"scribd.com":[701,882],"jockenhoefer.de":[702],"hellowork.com":[703,704],"archiveofourown.org":[705],"tryterra.co":[706],"citydack.se":[707],"dt.mef.gov.it":[708],"ziegert-group.com":[709],"on24.fi":[710],"b-s.de":[711],"h1key-official.com":[712],"wilfa.com":[713],"www.theguardian.com":[715,716],"meta.com":[717],"sas.dk":[718,719,720,721],"dukh.dk":[722],"ya.ru":[723],"money.pl":[724,725,726,727],"open.fm":[724,725,726,727],"gadzetomania.pl":[724,725,726,727],"nerwica.com":[724,725,726,727],"o2.pl":[724,725,726,727],"pudelek.pl":[724,725,726,727],"historiapoznania.pl":[725,726,727],"nowyosobowy.pl":[725,726,727],"zuiderzeemuseum.nl":[728],"halvathinnat.com":[729],"cloud.samsungsds.com":[730],"spk-schaumburg.de":[731],"comdirect.de":[732],"bodenseebank.de":[733],"die-vrbank.de":[733],"echterdinger-bank.de":[733],"elvb.de":[733],"hagnauer-volksbank.de":[733],"levo-bank.de":[733],"myvoba.com":[733],"raiba-bobingen.de":[733],"raiba-hoechberg.de":[733],"raiba-kaarst.de":[733],"raiba-kms.de":[733],"raiba-rhh.de":[733],"raiba-westhausen.de":[733],"raibawesermarschsued.de":[733],"raiffeisenbank-eifel.de":[733],"raiffeisenbank-maitis.de":[733],"rb-chamer-land.de":[733],"rb-dreifranken.de":[733],"rb-fuldaerland.de":[733],"rb-grabfeld.de":[733],"rb-gymnich.de":[733],"rb-holzkirchen-otterfing.de":[733],"rb-lala.de":[733],"rb-mn.de":[733],"rb-parkstetten.de":[733],"rb-rattiszell-konzell.de":[733],"rb-thannhausen.de":[733],"rb-wald.de":[733],"rb-wl.de":[733],"rbobermain.de":[733],"rbsum.de":[733],"vb-bochumwitten.de":[733],"vb-elsen-wewer-borchen.de":[733],"vb-jerichower-land.de":[733],"vb-schermbeck.de":[733],"vb-ue-saw.de":[733],"vbbremennord.de":[733],"vbdessau.de":[733],"vbleos.de":[733],"vblh.de":[733],"vbloeningen.de":[733],"vbstendal.de":[733],"verbundvolksbank-owl.de":[733],"vobarl.de":[733],"vobda.de":[733],"volksbank-hamm.de":[733],"volksbank-mit-herz.de":[733],"volksbank-mittweida.de":[733],"volksbank-niedersachsen-mitte.de":[733],"volksbank-nottuln.de":[733],"volksbank-rhede.de":[733],"volksbanking.de":[733],"vr-bank-freudenberg-niederfischbach.de":[733],"vr-bank-mittelsachsen.de":[733],"vr-mfr.de":[733],"vr-nopf.de":[733],"vr-obm.de":[733],"vr-sl-mh.de":[733],"vrbank-altenburgerland.de":[733],"vrbank-brs.de":[733],"vrbank-ihn.de":[733],"vrbank-lb.de":[733],"vrbank-ostalb.de":[733],"vrbankgl.de":[733],"vrbanksn.de":[733],"vrbk.de":[733],"vrdo.de":[733],"wvb.de":[733],"psd-berlin-brandenburg.de":[733],"myprivacy.dpgmedia.nl":[734,735],"migros.com.tr":[736,737],"exxen.com":[738],"destekmerkezi.vestel.com.tr":[739],"mrcrayfish.com":[740],"cbsnews.com":[741],"southparkstudios.nu":[742],"stremio-addons.net":[743],"clave.gob.es":[744],"oeq.org":[745],"vcg.de":[747],"aetv.com":[748],"kuntarekry.fi":[749],"dackleader.se":[750],"dilosi.services.gov.gr":[751],"elysee.fr":[752],"weddingbee.com":[753],"abcya.com":[754],"01net.com":[755],"visualcrossing.com":[757],"groupsumi.fi":[758],"www-daftarharga.blogspot.com":[759,764],"starbene.it":[759,785],"lataifas.ro":[759,788,789],"myoplay.club":[759],"divineyogaschool.blogspot.com":[759],"secondlifetranslations.com":[759,809,810,811,812,813,909],"reborntrans.com":[759,809,810,811,812,813],"tinyppt.com":[759,771,772],"mtbtutoriales.com":[759,869],"hebrew4christians.com":[759,871,872],"tfp.is":[759],"mt-milcom.blogspot.com":[759,790],"freerapidleechlist.blogspot.com":[759],"lalawin.com":[759,889],"bumigemilang.com":[759,898],"cdramalove.com":[759],"musicallyvideos.com":[759],"rightnonel.com":[760,767,768],"flashplayer.org.ua":[760,767,770],"feel-the-darkness.rocks":[760,767,768],"genesistls.com":[761,773],"viatasisanatate.com":[762,778],"ncertsolutions.guru":[762,778],"ananda-yoga.ro":[762,778],"infodifesa.it":[762,778],"kicknews.today":[762,778],"sharktankblog.com":[763,778,890,924],"elitepvpers.com":[765,766],"canale.live":[767],"mimaletadepeliculas.blogspot.com":[767,790],"wjx.cn":[767,769,907],"69translations.blogspot.com":[768,769,797],"techieway.blogspot.com":[769],"my-code4you.blogspot.com":[770],"yusepjaelani.blogspot.com":[770],"polagriparts.pl":[770,901],"karsaz-law.com":[771,802,911,946],"appd.at":[772,787],"utorrentgamesps2.blogspot.com":[773,784],"vinaurl.blogspot.com":[773,792,793],"librospreuniversitariospdf.blogspot.com":[773,776,790,881,939],"teachoo.com":[774],"sat-charts.eu":[775],"meteo.org.pl":[775],"suedkurier.de":[775],"sekai-kabuka.com":[775],"javbest.xyz":[776],"javgrab.com":[776],"safetxt.net":[776],"10000recipe.com":[776],"30sensualizeexpression.com":[777,780],"toxitabellaeatrebates306.com":[777,780],"tiktok.com":[777],"vinstartheme.com":[777,819],"marksandspencer.com":[779],"digital.lasegunda.com":[779],"asia2tv.com":[779],"duracell.de":[779],"peliculas24.me":[779,802],"do7go.com":[779,805],"doply.net":[779,805],"festival-cannes.com":[779],"citroen.pl":[779,900],"gaminplay.com":[779],"4media.com":[779],"dicasdevalor.net":[779],"blitzrechner.de":[781],"yuque.com":[781],"explore.com":[781],"foodrepublic.com":[781],"mimaletamusical.blogspot.com":[782],"downloadtutorials.net":[783,876],"singingdalong.blogspot.com":[786,803],"dailynews.us.com":[790],"zeeebatch.blogspot.com":[791],"wasserstoff-leitprojekte.de":[794],"tecmundo.net":[795],"loveplay123.com":[796],"gats.io":[798],"bikesell.co.kr":[798],"ohli365.vip":[799],"enjoytaiwan.co.kr":[799],"web.facebook.com":[800],"www.facebook.com":[800,801],"resourcepack.net":[802,832],"ntuplay.xyz":[804],"justswallows.net":[805],"telenovelas-turcas.com.es":[805,817],"nsfwzone.xyz":[806],"qidian.com":[807],"nicekkk.com":[808],"tips97tech.blogspot.com":[808],"audiologyresearch.org":[814],"pancreas.ro":[815],"racevpn.com":[815],"mangareader.to":[816],"vtube.network":[818],"mskmangaz.blogspot.com":[820],"v6embed.xyz":[821,822],"ymovies.vip":[823],"aniwatchtv.to":[823],"maxedtech.com":[824,877],"mineskin.org":[825],"2mnews.ro":[827],"adevarurisecrete.com":[827],"popcornmovies.io":[828,829,830,831],"daya-jewelry.com":[833],"esscctv.com":[834],"rocklyric.jp":[835,836],"j-lyric.net":[837,838],"kashiland.jp":[839],"euroball.ru":[840],"ontivi.net":[840],"telik.live":[840],"tivix.co":[840],"tvline.live":[840],"vibuxer.com":[840],"fiio.com":[841],"tools.jabrek.net":[842],"sporttotal.tv":[843,951],"lofi-prodigy.com":[844],"fujirumors.com":[845],"inquirer.com":[845],"onlineradiobox.com":[845],"tapology.com":[845],"time.is":[845],"tracklock.gg":[845],"tvpassport.com":[845],"punto-informatico.it":[846],"columbiaspectator.com":[849],"mediafire.com":[850],"searchenginewatch.com":[851],"b4usa.com":[852],"webcodegeeks.com":[853],"protest.eu":[855],"opedge.com":[856],"ultimate-bravery.net":[856],"pokemonforever.com":[857],"siliconinvestor.com":[858],"howjsay.com":[859],"insurance-corporate.blogspot.com":[860],"radioony.fm":[861],"cmjornal.pt":[862],"funnyordie.com":[863],"mmamania.com":[863],"racked.com":[863],"athletic.net":[864],"chimica-online.it":[865],"lifo.gr":[866],"livescience.com":[867,962],"creativebloq.com":[867,962],"bitblokes.de":[868],"nfltraderumors.co":[870],"japan-academy-prize.jp":[873],"keybr.com":[874],"trojmiasto.pl":[875],"miniminiplus.pl":[878],"infoplease.com":[879],"metropoliaztm.pl":[880],"kamerabudaya.com":[883],"mimikama.org":[884],"langweiledich.net":[884],"fxstreet.com":[885],"lokercirebon.com":[886],"visaonoticias.com":[887],"iphonecake.com":[888],"audiostereo.pl":[891],"guides4gamers.com":[892],"sovetromantica.com":[893],"tutoganga.blogspot.com":[894],"allsmo.com":[895],"gmarket.co.kr":[896,903],"zerohedge.com":[897],"lowkeytech.com":[904],"techsini.com":[905],"yamibo.com":[906],"epn.bz":[908],"wenku.baidu.com":[910],"linkmate.xyz":[912],"coolwallpapers.me":[913],"fnbrjp.com":[914],"ggwash.org":[915,916],"swtorlogs.com":[917],"azcentral.com":[918],"burlingtonfreepress.com":[918],"caller.com":[918],"cantondailyledger.com":[918],"chillicothegazette.com":[918],"currentargus.com":[918],"delmarvanow.com":[918],"desmoinesregister.com":[918],"eveningtribune.com":[918],"examiner-enterprise.com":[918],"gastongazette.com":[918],"jacksonsun.com":[918],"milforddailynews.com":[918],"newbernsj.com":[918],"news-journalonline.com":[918],"portclintonnewsherald.com":[918],"postcrescent.com":[918],"press-citizen.com":[918],"pressconnects.com":[918],"ruidosonews.com":[918],"sj-r.com":[918],"starcourier.com":[918],"sturgisjournal.com":[918],"theadvertiser.com":[918],"theleafchronicle.com":[918],"thenews-messenger.com":[918],"thenewsstar.com":[918],"vcstar.com":[918],"jamilacuisine.ro":[919,920],"memoryhackers.org":[921],"sneakernews.com":[922],"myfreemp3juices.cc":[923],"ikorektor.pl":[925],"mcskinhistory.com":[926],"harvardmagazine.com":[927],"gnome-look.org":[928,929],"linux-apps.com":[928,929],"oreilly.com":[930],"seexh.com":[931],"xhbranch5.com":[931],"xhplanet2.com":[931],"getemoji.com":[932],"heidisql.com":[933],"pagesix.com":[934],"moovitapp.com":[935],"vidstreaming.xyz":[936],"scenexe.io":[937],"movie-web.app":[938],"puzzle-shakashaka.com":[940],"vnexpress.net":[941],"xanimu.com":[942],"cosxplay.com":[942],"noicetranslations.blogspot.com":[943],"timeanddate.de":[944],"timeanddate.no":[944],"veev.to":[947],"openanesthesia.org":[948],"jio.pftv.ws":[949],"wallpapercat.com":[950],"labreakfastburrito.com":[952],"zeustranslations.blogspot.com":[954],"bangkokpost.com":[956],"qrcode.best":[957],"ficbook.net":[958],"nichepcgamer.com":[959],"arcanum.com":[960],"mindmegette.hu":[961],"theweek.com":[962],"whattowatch.com":[962],"cografyahocasi.com":[964]},"not":{"app.filen.io":[455]}});
