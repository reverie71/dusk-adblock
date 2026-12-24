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
})({"fixes":[["stopListener","load","function(){if(s.readyState==XMLHttpRequest.DONE"],["stopOnRead","__cmpGdprAppliesGlobally"],["set","cicc.cookie_cat_statistic","true"],["set","config.requireCookieConsent","false"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","unreadable-display","","stay"],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","ACCEPTED_TERMS","true","",""],["cookie","ARE_DSGVO_PREFERENCES_SUBMITTED","true","",""],["cookie","AnalyticalCookie","false","",""],["cookie","CF_GDPR_COOKIE_CONSENT_VIEWED","1","",""],["cookieAndReload","CMSCookieLevel","1000","",""],["cookie","COOKIEBAR_1","0","",""],["cookie","COOKIELEGAL_BH_V2","N","",""],["cookie","CST_COOKIE_CONSENT","1","",""],["cookie","ConsentCookies","false","",""],["cookie","CookieAccept","true","",""],["cookie","CookieConsent","1","",""],["cookie","CookieConsent","mandatory","",""],["cookieAndReload","CookieConsent","true","",""],["cookie","CookieLayerDismissed","true","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","Fitnessing21-15-9","0","",""],["cookie","FunctionalCookie","true","",""],["cookie","GA_COOKIE_READINGS","false","",""],["cookie","HANA-RGPD","accepted","",""],["cookie","LG_COOKIE_CONSENT","0","",""],["cookie","MATOMO_CONSENT_GIVEN","0","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","PLUSPORTAL_COOKIES_ACCEPT","1","",""],["cookie","RODOclosed","true","",""],["cookie","RodoPopup","0","",""],["cookie","USER_AGREEMENT","1","",""],["cookie","WarningsAndPolicyAccepted","true","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","_acceptsEssential","true","",""],["cookie","_ck_o","1","",""],["cookie","_cookieaccept","1","",""],["cookie","_cookietools","1","",""],["cookie","_pandectes_gdpr","1","",""],["cookieAndReload","ac_consent","f","",""],["cookie","accept-cookie-20240708","false","",""],["cookie","acceptAnalyticsCookies","False","",""],["cookie","acceptAnalyticsCookies","false","",""],["cookie","acceptCookies","0","",""],["cookie","acceptFunctionalCookies","False","",""],["cookie","acceptFunctionalCookies","True","",""],["cookie","acceptFunctionalCookies","true","",""],["cookie","accept_cookies","accepted","",""],["cookie","accept_policy_regulation","1","",""],["cookieAndReload","accepted-cookies","essential","",""],["cookie","accepted-cookies","false","",""],["cookie","acceptedPolicy","true","",""],["cookie","accepted_functional","yes","",""],["cookie","accepted_marketing","no","",""],["cookie","acknowledged","true","",""],["cookie","adsCookies","false","",""],["cookie","ae-cookiebanner","true","",""],["cookie","ae-esential","true","",""],["cookie","ae-statistics","false","",""],["cookie","agreeCookie","true","",""],["cookie","allowAnalyticalCookies","false","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowMarketingCookies","false","",""],["cookie","allow_the_cookie","yes","",""],["cookie","allowed_consent","yes","",""],["cookie","amcookie_allowed","1","",""],["cookie","analyticalConsent","false","",""],["cookieAndReload","approvedcookies","no","",""],["cookie","c_tos","1","",""],["cookie","cb_accepted","1","",""],["cookie","cb_validCookies","1","",""],["cookie","cbgwc_cookie_consent","reject","",""],["cookie","cbnr","1","",""],["cookieAndReload","cc-set","1","",""],["cookie","cc_advertising","false","",""],["cookie","cc_analytics","false","",""],["cookie","cconsent","1","",""],["cookie","cconsent","1000","",""],["cookieAndReload","chcCookieHint","1","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_paypal","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","ckies_youtube","allow","",""],["cookie","cky-action","yes","",""],["cookie","cmp_level","3","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","codecamps.cookiesConsent","true","",""],["cookieAndReload","consent","0","",""],["cookie","consent","1","",""],["cookie","consent","accepted","",""],["cookie","consent-shown","1","",""],["cookieAndReload","consent18","0","",""],["cookie","consentAdvertising","false","",""],["cookie","consentAll","0","",""],["cookie","consentAll","1","",""],["cookie","consentAnalytics","false","",""],["cookie","consentPersonalization","false","",""],["cookie","consentStored","true","",""],["cookie","consentTracking","false","",""],["cookie","consent_cookies","1","",""],["cookieAndReload","consent_setting","OK","",""],["cookie","consentcookies_Esenciales","OK","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-banner-us","rejected","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-confirm","1","",""],["cookie","cookie-policy-accepted-v3","true","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-preference","1","",""],["cookie","cookie-preference-v3","1","",""],["cookie","cookie-preferences-mythical","1","",""],["cookie","cookie-status-analytics","false","",""],["cookie","cookieAccepted","true","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieBarSeen","true","",""],["cookie","cookieChoice","0","",""],["cookieAndReload","cookieConsent","0","",""],["cookie","cookieConsent","accepted","",""],["cookieAndReload","cookieConsent","true","",""],["cookie","cookieConsent-2023-03","false","",""],["cookie","cookieIsAgree","true","",""],["cookie","cookieMessageDismissed","1","",""],["cookie","cookieModal","false","",""],["cookie","cookiePolicy","4","",""],["cookieAndReload","cookiePolicyConfirmed","True","",""],["cookieAndReload","cookiePolicyConfirmed","true","",""],["cookie","cookie__newsletter_popup","1","",""],["cookie","cookie__privacy_policy","1","",""],["cookie","cookie_accept","1","",""],["cookieAndReload","cookie_accepted","false","",""],["cookieAndReload","cookie_agreement","1","",""],["cookie","cookie_consent","necessary","",""],["cookie","cookie_consent","true","",""],["cookie","cookie_consent","true","","1year"],["cookie","cookie_consent_v2","true","",""],["cookie","cookie_control_consent","true","",""],["cookie","cookie_control_enabled_cookies","required","",""],["cookieAndReload","cookie_info","1","",""],["cookie","cookie_policy","true","",""],["cookie","cookie_visited","true","",""],["cookieAndReload","cookieaccept","required","",""],["cookie","cookiebar","1","",""],["cookie","cookieconsent_advertising","false","",""],["cookie","cookieconsent_dismissed","no","",""],["cookie","cookieconsent_statistics","false","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookiemonster-gdpr","1","",""],["cookie","cookienotification","1","",""],["cookie","cookies-accepted","true","",""],["cookieAndReload","cookies-acknowledged","true","",""],["cookie","cookies-functional","true","",""],["cookie","cookies-informer-close","true","",""],["cookie","cookies-marketing","false","",""],["cookie","cookies-preferences","false","",""],["cookie","cookiesAccepted","1","","reload"],["cookie","cookiesAccepted","true","",""],["cookie","cookiesAgree","true","",""],["cookie","cookiesLevel1","1","",""],["cookie","cookies_accepted","true","",""],["cookie","cookies_configured","1","",""],["cookieAndReload","cookies_confirmed","1","",""],["cookie","cookies_func","true","",""],["cookie","cookies_tracking","false","",""],["cookieAndReload","cookiesallowedbyuser","1","",""],["cookie","cookieyes-functional","no","",""],["cookie","cookieyes-necessary","yes","",""],["cookie","cookieyes-other","no","",""],["cookie","cs_viewed_cookie_policy","yes","",""],["cookie","ctc_rejected","1","",""],["cookie","dad_consent","true","",""],["cookie","doctordle_cookies_accepted","true","",""],["cookie","drcookie","true","",""],["cookie","dsgvo-mark","no","",""],["cookie","dsgvo-stat","yes","",""],["cookie","dvag_cookies2023","1","",""],["cookie","ecologi_cookie_consent_20220224","false","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookie","enable_analytical_cookies","false","",""],["cookie","enable_marketing_cookies","false","",""],["cookieAndReload","enabled_cookie_accept_cookies","0","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","euc","1","",""],["cookie","explicit_consent","true","",""],["cookie","ff_cookie_notice","1","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fmalertcookies","true","",""],["cookieAndReload","framework_cookies_date","1","",""],["cookie","functionality","false","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookieAndReload","gdpr-agree-cookie","1","",""],["cookie","gdpr-consent-cookie-level2","1","",""],["cookie","gdpr-consent-cookie-level3","1","",""],["cookie","gem_cookies_usage_production","1","",""],["cookie","general","true","",""],["cookie","general","true","","1year"],["cookie","gsbbanner","0","",""],["cookie","gsbbanner","closed","",""],["cookie","has_pending_cookie_consent_sync","true","",""],["cookie","hdcab","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hidecookiesbanner","1","",""],["cookie","i3-cookie-consent","1","",""],["cookie","i3-required-cookies","1","",""],["cookie","ibe.acceptedCookie","true","",""],["cookie","inshopCookiesSet","true","",""],["cookie","intramuros-analytics","false","",""],["cookie","intramuros-cookie-consent","true","",""],["cookie","kc_c","yes","",""],["cookie","konicaminolta.us","1","",""],["cookieAndReload","layerCookie","true","",""],["cookie","localConsent","true","",""],["cookieAndReload","mal_consent_gdpr_analytical","f","",""],["cookie","mal_consent_gdpr_personalization","f","",""],["cookie","mal_consent_gdpr_remarketing","f","",""],["cookie","marketingCookies","false","",""],["cookie","mnd-cookie-accepted-wwwarbrikadrexde1","1","",""],["cookieAndReload","mse_consent_necessary","granted","",""],["cookie","myAwesomeCookieName3","true","",""],["cookie","nicequest_optIn","1","",""],["cookie","no_cookies","1","",""],["cookie","note","1","",""],["cookie","notice_preferences","2","",""],["cookie","oeCookiePolicyState","0","",""],["cookie","performance","false","",""],["cookie","pixieset_analytics","denied","",""],["cookie","pixieset_marketing","denied","",""],["cookieAndReload","precmp","1","",""],["cookieAndReload","privacy-202605041328","0","",""],["cookie","privacy-consent-given","0","",""],["cookieAndReload","privacy-manager-settings","functional","",""],["cookie","privacyExpiration","1","",""],["cookie","privacySettings","1","",""],["cookie","privacy_status","1","",""],["cookie","promptCookies","1","",""],["cookie","pum-128427","true","",""],["cookie","pum-13751","true","",""],["cookie","pws_gdrp_accept","1","",""],["cookie","rcl_consent_given","true","",""],["cookie","rcl_marketing_consent","false","",""],["cookie","rcl_preferences_consent","true","",""],["cookie","required","1","",""],["cookie","rgp-gdpr-policy","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","saphpbypassnondoc","true","",""],["cookie","sber.pers_notice_en","1","",""],["cookie","sbrf.pers_notice1","1","",""],["cookie","stampen-cookies-hide-information","yes","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","targeting","false","",""],["cookieAndReload","tracking","0","",""],["cookie","uev2.gg","true","",""],["cookie","use_cookie","1","",""],["cookie","userConsentCookiePolicy","off","",""],["cookie","user_cookie_consent","1","",""],["cookie","video","true","",""],["cookie","was_cookie_consent","no","",""],["cookie","website_cookies_bar","true","",""],["cookie","withings_cookieconsent_dismissed","1","",""],["cookieAndReload","tlc_cookie_banner_declined","true"],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["cookie","cookielawinfo-checkbox-analytics","no","",""],["local","2020-04-05","1"],["local","Analytics:accepted","false"],["local","COOKIE_NOTIFICATION_SUBMITED_v2","true"],["local","CookieDisclosure-/","true"],["local","GDPR:accepted","true"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","_APP_COOKIE_NOTICE","reject"],["local","accepted-cookies","true"],["local","acceptedCookies","false"],["local","accepts-cookie-notice","true"],["local","aha_cookie_consent","declined"],["local","alreadyAcceptCookie","true"],["local","analytics-consent","accepted"],["local","analytics_cookies_acceptance","true"],["local","analytics_gdpr_accept","yes"],["local","artisan_acceptCookie","true"],["local","bcCookieAccepted","true"],["local","ccb_contao_token_1","1"],["local","consentMode","1"],["local","consents.show_consent_modal","1"],["local","contao-privacy-center.hidden","1"],["local","cookie","true"],["local","cookie-consent-status","closed"],["local","cookie-notice-dismissed","true"],["local","cookieBanner","false"],["local","cookieBarVisible","false"],["local","cookieConsent","false"],["local","cookieConsent","true"],["local","cookie_accept","true"],["local","cookie_acceptance","true"],["local","cookie_accepted","true"],["local","cookie_analytic","false"],["local","cookie_consent","false"],["local","cookie_consent","true"],["local","cookie_necessary","true"],["local","cookiebanner-active","false"],["local","cookieconsent_status","true"],["local","cookies","no"],["local","cookies-eu-necessary","true"],["local","cookies-eu-statistics","false"],["local","cookies-notification-message-is-hidden","true"],["local","cookies-toast-shown","true"],["local","cookiesAccepted","true"],["local","cookiesAllowed","false"],["local","cps28","1"],["local","display_cookie_modal","false"],["local","dnt_message_shown","1"],["local","gdpr","deny"],["local","gdprConsent","false"],["local","gdprPreferencesAccepted","true"],["local","gtag.consent.option","1"],["local","hasAcceptedGdpr","true"],["local","isAcceptedCookie","1"],["local","ka:4:legal-updates","true"],["local","pc-cookie-accepted","true"],["local","pc-cookie-technical-accepted","true"],["local","psh:cookies-other","false"],["local","psh:cookies-seen","true"],["local","psh:cookies-social","true"],["local","set_cookie_stat","false"],["local","set_cookie_tracking","false"],["local","showCookieUse","false"],["local","show_consent_modal","1"],["local","skanzen-cookie-consent","false"],["local","termsOfUseAccepted","true"],["local","user-cookies-setting","1"],["local","user-has-consent-decision","true"],["local","userAcceptsCookies","1"],["local","youtube_gdpr_accept","yes"],["session","cookies_dismissed","1"],["session","disclaimerOpened","1"],["session","privacyPopupShown","true"],["stopScript","document.createElement","admiral"],["cookie","acceptAll","false","",""],["cookie","consentGiven","true","",""],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","ckies_facebook_post","deny","",""],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_itunes","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","leeb-aut-cookie-categories","essential","",""],["cookie","walserstolz-aut-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-de_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-lu_cookies_consent_allowlist","0","",""],["cookie","Drupal.visitor.WEBSITECOOKIEALLOWED","yes","",""],["local","force_hide_cookie_dialog","1"],["cookie","marketing_cookie_consent","false","",""],["cookie","user_experience_cookie_consent","false","",""],["cookie","cookie_analytics_allow","no","",""],["cookie","cookie_notice_dismissed","yes","",""],["cookie","mer_cc_dim_rem_allow","no","",""],["set","settings.consent","true"],["set","WHT.ShowConsentForm","trueFunc"],["cookie","pwd-cookie-consent","0","",""],["cookie","show-cookie-banner","1","",""],["cookie","cookieconsent2_dismissed","yes","",""],["cookie","Consent","0","",""],["removeText","script","/cookie-policy"],["cookie","amdcookiechoice","necessary","",""],["removeText","script","realCookieBanner"],["set","realCookieBanner","undefined"],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["cookieAndReload","cookieAccepted","1","",""],["set","cicc.cookie_cat_functional","true"],["set","cicc.cookie_cat_marketing","true"],["cookie","viewed_cookie_policy","yes","",""],["local","cookieConsent","necessary"],["cookie","cookielawinfo-checkbox-toiminnalliset-evasteet","yes","",""],["cookie","CookieConsent","{necessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false}","1year"],["cookie","tm_cookie_setting","Analytics","","","reload","1"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["click",["button.reject-all"]],["local","gdpr-done","true"],["local","cookiesSettings","{\"remarketing\":false,\"personalisation\":false,\"statistics\":false}"],["click",["a.btn--primary"]],["cookie","cc_analytics","0","",""],["cookie","cc_essential","1","",""],["cookie","consent_setting","analytics%3A0%7Cfunctional%3A1%7Cmarketing%3A0","","","reload","1"],["cookie","euconsent-v2","CP20-YAP20-YAAKAyBENAfEgAAAAAAAAAAwIAAAI8gBAGfAR4AAA.YAAAAAAAAAAA","1year"],["local","_cmpRepromptHash","CP20-YAP20-YAAKAyBENAfEgAAAAAAAAAAwIAAAI8gBAGfAR4AAA.YAAAAAAAAAAA.1.l4yppBwRRyXiPrnFNrkJzQ==.P21TmRP21TmRAKAaAB4AAAAA"],["local","noniabvendorconsent","P21TmRP21TmRAKAaAB4AAAAA"],["cookie","consentUUID","cefc5c9f-0e4c-4d6f-ad00-41a1e49409ed_27_29"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["cookie","gsbbanner","closed"],["local","cookie_consent","{\"consent\":true,\"necessary\":true,\"preference\":false,\"statistics\":false,\"marketing\":false}"],["cookie","cookieConsent","technical=true&analytics=false&advertising=false"],["cookie","acceptTracking","{\"technical\":true,\"analytics\":false,\"advertising\":false}"],["cookie","cookiePolicy","{\"accepted\":true,\"technical\":true,\"statistics\":false,\"marketing\":false,\"expire\":$now$}","","","domain","abw.by"],["local","cookie.settings","{\"required\":true,\"experience\":false,\"performance\":false,\"analytics\":false,\"date\":$now$,\"version\":1}"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["click",["button[data-tracking-name=\"cookie-preferences-mloi-initial-opt-out\"]"]],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","OptanonConsent","isMarketing=0&isStatistic=0"],["cookie","ka3kaaa","$now$#REFUSE_ALL"],["cookie","gdpr_consent","necessary%3D1%26analytics%3D0","","","domain","tvprofil.com","reload","1"],["cookie","cookiesjsr","%7B%22functional%22%3Afalse%2C%22analytics%22%3Afalse%2C%22facebook_pixel%22%3Afalse%2C%22recaptcha%22%3Afalse%2C%22gtag%22%3Afalse%2C%22video%22%3Afalse%7D"],["local","reduxStore","{\"tracking\":{\"consents\":{\"All\":false,\"functional\":false,\"Segment.io\":false},\"dialog\":{\"open\":false,\"dirty\":false},\"isConfigured\":true},\"loyalty\":{\"hasSeenLoyaltyPage\":false}}"],["cookie","cookiesettings","block:performance,marketing","1year","","reload","1"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",["#didomi-notice-disagree-button"]],["cookie","pr-cookie-consent","[]","","","domain",".craftelier.com"],["click",["button#cookie-dismiss"],"!cookie:cookie-consent","1000"],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["local","82-consent-v1","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"decided\":true}"],["cookie","CONSENTMGR","c1:1|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c14:0|c15:0|c16:0|ts:$now$|consent:true|id:0"],["cookie","dav-cookie-banner-already-shown","$now$"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["local","cookieConsent","{\"analytics\":false,\"functional\":false,\"marketing\":false}"],["cookie","cookieconsent_status","deny","",""],["cookie","cookieconsent_preferences_disabled","analytics,marketing,functionality"],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["click",["div[data-project=\"mol-fe-cmp\"] button[class*=\"consent\"]:not([class*=\"reject\"])"]],["cookie","OptanonConsent","groups=C0004%3A0%2CC0003%3A1%2CC0002%3A0%2CC0001%3A1%2CSTACK42%3A0","1year"],["cookie","eupubconsent-v2","CPt6LrpPt6LrpAcABBENDKCgAAAAAAAAAAYgGBtX_T5eb2vj-3ZcN_tkaYwP55y3o2wzhhaIke8NwIeH7BoGJ2MwvBV4JiACGBAkkiKBAQVlHGBcCQAAgIgRiSKMYk2MjzNKJLJAilMbO0NYCD9mnkHT2ZCY70-uO__zvneAAAAYJABAXmKgAgLzGQAQF5joAIC8yUAEBeZSACAvMAAA.YAAAAAAAAAAA","1year","","reload","1"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","opt_out","analyse,werbe"],["cookie","euconsent-v2","CPuy0IAPuy0IAAHABBENDNCgAAAAAAAAAAAAJNFB_G5cSWNhOHJvY9tUaQ0HwFR4o6AgDgCZA4wBCRIAMIwF0GAAIEBAIAgAAAAEAAJAAAAEAAHAAAAAAIEBASCIAEAAIBAAICAAAAABQgAACABJGwAAEAAAAEQEABQAgAIAQBuAQEAAAAAAAAAAAAgBAABBAAAAAAAgAAAIAAAAAAgAEAAAAAAAAAAAABAAEAAAAAEAAABIaADAAEExRUAGAAIJihIAMAAQTFEQAYAAgmKMgAwABBMUdABgACCYpCADAAEExSUAGAAIJilIAMAAQTFA.YAAAAAAAAAAA"],["cookie","p","eyJnZHByX3RwIjoyLCJnZHByX3AiOjF9","1year","","reload","1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["local","cookieSettings","{\"technical\":true,\"bugsnag\":false,\"adjust\":false}"],["click",["button[aria-label=\"Continua senza accettare\"]"]],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:1}","1year"],["cookie","notion_check_cookie_consent","true","",""],["cookie","notion_cookie_consent","{%22id%22:%2282a41727-b652-4011-a0a4-13a4499c039a%22%2C%22permission%22:{%22necessary%22:true%2C%22preference%22:true%2C%22performance%22:false%2C%22targeting%22:false}%2C%22policy_version%22:%22v8%22}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookieAndReload","sv-cookie-consent","true","",""],["click",[".call"]],["click",["#cl-consent button[data-role=\"b_decline\"]"]],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","sj_consent_v1","%7B%22consent%22%3A%7B%22PERSONALIZATION%22%3Afalse%2C%22MARKETING%22%3Afalse%7D%2C%22uuid%22%3A%22d599dc64-52b7-4dc7-bff3-1e18d5cebc1a%22%7D"],["click",["button#pt-accept-all"]],["cookie","vl-cookie-consent-cookie-consent-date","$now$"],["cookie","vl-cookie-consent-cookie-consent","true","",""],["cookie","vl-cookie-consent-functional","true","",""],["click",["[for=\"checkbox_niezbedne\"]","[for=\"checkbox_spolecznosciowe\"]",".btn-primary"]],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","CookieConsent","1.0.0.0.0"],["cookie","user","%7B%22necessary%22%3Atrue%2C%22preferences%22%3Afalse%2C%22statistics%22%3Afalse%2C%22marketing%22%3Afalse%7D"],["cookie","tarteaucitron","!tarteaucitron=true!website=true!analytics=false!regex_analytic=false!regex_ads=true!googletagmanager=false!facebookpixel=false!addtoanyshare=false!youtube=true","1year"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","user_preferences","{\"necessary\":\"on\",\"marketing\":\"off\",\"analytics\":\"off\",\"preferences\":\"off\",\"unclassified\":\"off\"}"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["click",["button[title=\"Godta alle\"]"],"","1000"],["click",[".btns-container > button[title=\"Tilpass cookies\"]"],"","1000"],["click",["2000",".pm-main > .type-box:nth-of-type(1) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(2) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(3) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(4) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100","button.sp_choice_type_SAVE_AND_EXIT"]],["cookie","notice_gdpr_prefs","0,1,2::implied"],["cookie","notice_preferences","2:"],["cookie","cmapi_cookie_privacy","permit 1,2,3"],["cookieAndReload","privacyConsent_version","1","",""],["cookie","privacyConsent","false","",""],["cookie","qubitconsent","Declined"],["cookie","qubitconsent_version","2.0.0"],["cookie","privacyConsent_type","explicit"],["cookie","cookiesAccepted","%7B%22necessary%22%3Atrue%2C%22statistical%22%3Afalse%2C%22marketing%22%3Afalse%7D"],["click",["button[data-cy=\"cookie-banner-necessary\"]"]],["local","consents","{\"*\":true}"],["click",[".cky-btn-accept"]],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","omCookieConsent","group-1.1,group-3.1,dismiss"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["cookie","userconsent","{\"analytics\":false,\"youtube\":true}"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","GDPR","[\"gdpr\",\"youtube\"]"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","CookieConsent","necessary:true%2C%20preference:true%2C%20statistics:false%2C%20marketing:false"],["click",["button[id=\"ue-accept-notice-button\"]"],"","2000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["cookie","euconsent-v2","CQXRZAAQXRZAAD3ACQCSB6FsAP_gAEPgAATIJNQJgAFAAQAAqABkAEAAKAAZAA0ACSAEwAJwAWwAvwBhAGIAQEAggCEAEUAI4ATgAoQBxADuAIQAUgA04COgE2gKkAVkAtwBeYDGQGWAMuAf4BAcCMwEmgSrgKgAVABAADIAGgATAAxAB-AEIAI4ATgA7gCEAEWATaAqQBWQC3AF5gMsAZcBKsAA.YAAAAAAAAWAA","","","domain","seznam.cz"],["click",[".szn-cmp-dialog-container >>> button[data-testid=\"cw-button-agree-with-ads\"]"],"","2000"],["cookie","consentUUID","4faab741-5ce6-430f-b701-df2242b1ff3d_34_38"],["cookie","consentUUID","a673c12a-841c-4ef9-9019-1cecb12d7cdd_32_38"],["cookie","consentUUID","a8dac56d-c5d7-4a8a-bab2-da9eb2f28d08_34_38"],["click",["button[title=\"Einverstanden\"]"],"","1000"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["local","userConsents","{\"functional-technology\":true}"],["click",["a[href=\"javascript:Didomi.setUserAgreeToAll();\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["click",["button[title=\"I Agree\"]"],"","1000"],["click",["button[title=\"AKZEPTIEREN UND WEITER\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["set","cmp_importvendors","{\"value\": [\"s23\",\"s2564\"]}"],["set","Object.prototype.hasConsent","trueFunc"],["set","cmp_autoreject","true"],["click",["button.accept-button"]],["click",["button[mode=\"primary\"]"],"","1000"],["click",["a.cmptxt_btn_no"],"","1000"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["click",["button.refuseAll"],"","1000"],["click",["button[data-tracking-name=\"cookie-preferences-sloo-opt-out\"]"],"","1000"],["click",["button[data-purpose=\"cookieBar.button.accept\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["cookieAndReload","tkConsentDiensteVonDrittanbietern","1","",""],["cookie","tkConsentNutzergerechteGestaltung","0","",""],["cookie","tkConsentWirtschaftlicherWerbeeinsatz","0","",""],["cookie","tkConsentSettingsSaved","v2"],["cookie","CONSENTMGR","c1:0%7Cc3:0%7Cc9:1%7Cts:$now$%7Cconsent:true","","","domain","www.tk.de"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","cookies-settings","{\"necessary\":true,\"functional\":false,\"statistical\":false,\"marketing\":false}"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button[id=\"cm-acceptNone\"]"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["a[href=\"javascript:Didomi.setUserDisagreeToAll()\"]"],"","1000"],["cookie","je-cookieConsent","necessary","","","domain","lieferando.de"],["cookie","customerCookieConsent","[{\"consentTypeId\":103,\"consentTypeName\":\"necessary\",\"isAccepted\":true,\"decisionAt\":\"$now$\"},{\"consentTypeId\":104,\"consentTypeName\":\"functional\",\"isAccepted\":true,\"decisionAt\":\"$now$\"},{\"consentTypeId\":105,\"consentTypeName\":\"analytical\",\"isAccepted\":false,\"decisionAt\":\"$now$\"},{\"consentTypeId\":106,\"consentTypeName\":\"personalized\",\"isAccepted\":false,\"decisionAt\":\"$now$\"}]","","","domain","lieferando.de"],["click",["cds-button[id=\"cookie-allow-necessary-et\"]"],"","1000"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","cookies-consent|kanga","1836378181|NECESSARY"],["click",["button[title=\"Consent and continue\"]"],"","1000"],["cookie","_consentCookie","{\"categories\":[\"required\"]}"],["cookie","cookie_consent_status","[\"necessary\"]","","","reload","1"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",["button[id=\"save-all-conditionally\"]"],"","1000"],["click",["a[onclick=\"AcceptAllCookies(true); \"]"],"","1000"],["cookie","VersionedCookieConsent","v:2,essential:1,analytics:0,social:0,perso_cont_ads:0,ads_external:0"],["cookie","cookie_agreement_version","cookie-agreement-V1","","","reload","1"],["cookie","cookiesjsr","%7B%22functional%22:false,%22gtag%22:false,%22recaptcha%22:false,%22addtoany%22:false,%22twitter%22:true,%22video%22:true,%22vimeo%22:true%7D"],["cookie","cookieConsents","{\"analytics\":false,\"marketing\":false,\"userPreferences\":false}"],["click",["button.cookieselection-confirm-selection"],"","1000"],["cookie","controlCookies","{\"functional\":true,\"analytics\":false,\"publicity\":false}"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","sj_consent_v1","%7B%22consent%22%3A%7B%22PERSONALIZATION%22%3Afalse%2C%22MARKETING%22%3Afalse%7D%2C%22uuid%22%3A%221%22%7D"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","consent_functional","DENY","",""],["cookie","consent_marketing","DENY","",""],["cookie","consent_technical","ALLOW","",""],["cookie","consent_version","2.8"],["cookie","cookie_consents","{\"essential\":true,\"functional\":false,\"analytical\":false,\"promotional\":false}","","","reload","1"],["cookie","ck_consent","AT","","","reload","1"],["local","privacy_preferences_2024-04","{\"required\":true,\"functional\":false,\"analytics\":false,\"marketing\":false}"],["click",["button#footer_tc_privacy_button_2"],"","1000"],["click",["div[data-id=\"refuse\"]"],"","1000"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","cs_cookie_prefs","[\"essential\"]"],["cookie","st_consent_v1","{\"necessary\":true,\"analytics\":false,\"ts\":1,\"gpc\":true}","",""],["click",["button.btn-accept-necessary"],"","1000"],["cookie","_uc","ad_storage=denied:analytics_storage=denied"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["button#popin-cookies-btn-refuse"],"","1000"],["click",["button.AP_mdf-accept"],"","1500"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookie_consent","\"analytics=-1\""],["click",["button[title=\"Aceptar y continuar\"]"],"","1000"],["cookie","consent-cookie-storage","{\"cookies-checkbox-essential\":true,\"cookies-checkbox-statistics\":false,\"cookies-checkbox-external-media\":true,\"cookies-checkbox-googlemaps\":true}"],["cookie","cookie_preference","[{\"key\":\"necessary\",\"value\":true},{\"key\":\"analytics\",\"value\":false},{\"key\":\"personalization\",\"value\":false},{\"key\":\"third-party\",\"value\":true}]"],["cookie","cookiejs_preferences","{\"preferences_selected\":true}"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button[data-testing=\"cookie-bar-deny-all\"]"],"","1000"],["click",["button#c-s-bn"],"","1000"],["click",["button.cm-btn-success"],"","1000"],["click",["a.p-cookie-layer__accept-selected-cookies-button[nb-cmp=\"button\"]"],"","1500"],["click",["button.btn_cookie_savesettings"],"","500"],["click",["button.btn_cookie_savesettings"],"","750"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button.cc-deny"],"","1000"],["cookie","dp_cookieconsent_status","{\"status\":\"approved\",\"checkboxes\":[{\"name\":\"statistics\",\"checked\":false},{\"name\":\"marketing\",\"checked\":false},{\"name\":\"googlemaps\",\"checked\":false},{\"name\":\"require\",\"checked\":true}]}"],["click",["button.consent-reject"],"","1500"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","nebo","{\"acceptance\":true,\"analytics\":false}"],["click",["div.approve.button"],"","1000"],["cookie","consent-studio__storage","[%22functional%22]"],["cookie","consent-studio__seen","1","",""],["cookie","consent-studio__consent-id","1","",""],["cookie","cookie_policy_version","1.2"],["cookie","enabled_policies","[\"necessary\",\"functional\"]"],["click",["button.cookiebanner__buttons__deny"],"","1000"],["click",["button.button-refuse"],"","1000"],["click",["button[title=\"Pokračovať s nevyhnutnými cookies →\"]"],"","1000"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["button#popin_tc_privacy_button_3"],"","1000"],["click",["a[aria-label=\"settings cookies\"]"],"","600"],["click",["a[onclick=\"Pandectes.fn.savePreferences()\"]"],"","750"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["cookie","GDPR_Consent","{\"essential\":true,\"functional\":true,\"analytical\":false,\"advertising\":false}"],["click",["button[data-cookieman-save]"],"","1000"],["cookie","cookieControlPrefs","[\"essential\"]"],["click",["a#CookieBoxSaveButton"],"","1000"],["click",["div#cookiescript_reject"],"","1000"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["div.tvp-covl__ab"],"","1000"],["cookie","cookieConsent","{}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["click",["button#moreSettings"],"","600"],["click",["button#saveSettings"],"","750"],["click",["button[data-stellar=\"Secondary-button\"]"],"","1500"],["cookie","cookieconsent_mode","[]"],["click",["button[class=\"consent-button agree-necessary-cookie\"]"],"","1000"],["cookie","orejime","{\"google-analitics\":false,\"wordpress\":true}"],["cookie","_notified_","Cookies verified:"],["click",["button[data-test=\"cookie-finom-card-continue-without-accepting\"]"],"","2000"],["click",["button#declineButton"],"","1000"],["cookie","_pCookiesP","1","",""],["cookie","_pCookies","[\"2\",\"3\",\"1\"]"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","vzs_consent_necessary","granted"],["click",["button#consent_wall_optout"],"","1000"],["cookie","brd_cookie_consent","{\"name\":\"accept_mkt\",\"saved_at\":1,\"settings\":{\"necessary\":true,\"pers\":false,\"perf\":false,\"mkt\":false}}"],["cookie","tarteaucitron","!googletagmanager=false!matomotm=false!addtoanyshare=false!vimeo=false!youtube=false"],["click",["button#footer_tc_privacy_button_3"],"","1000"],["cookie","cookienote","set"],["click",["button[aria-label=\"vypnout personalizaci\"]"],"","1800"],["cookie","cookieInfo","ja"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["span.sd-cmp-2jmDj"],"","1000"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["cookie","gdpr","mandatory=1,marketing=0,media=1"],["click",["button.tarteaucitronDeny"],"","1800"],["click",["button[data-cookie_version=\"true3\"]"],"","1000"],["click",["button.button-tertiary"],"","600"],["click",["button[class=\"focus:text-gray-500\"]"],"","1000"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["cookie","ppw-cookie","{\"consents\":[12],\"uuid\":\"1\",\"acceptance-time\":\"1\"}"],["click",["button#denyBtn"],"","1000"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27}","1year"],["click",["a.cookie-settings"],"","700"],["click",["button.cookie-popup-close"],"","900"],["cookie","sc-ccv2","ack"],["cookie","cookies_and_content_security_policy","[]"],["click",["a[data-vtest=\"reject-all\"]"],"","2000"],["cookie","gdpr_c","c","","","reload","1"],["click",["button#_tealiumModalClose"],"","1000"],["cookie","gdprcookienotice","{\"date\":\"1\",\"necessary\":true,\"performance\":false,\"analytics\":false,\"marketing\":false}"],["local","user_anonymous_profile","{\"config\":{\"tracking\":false,\"userprofile\":false,\"youtube\":true,\"twitter\":true,\"facebook\":true,\"iframe\":true,\"video\":{\"useSubtitles\":true,\"useAudioDescription\":true}},\"votings\":[],\"msgflash\":[],\"history\":[]}"],["click",["span.as-js-close-banner"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","tarteaucitron","!mc_analytics=false!siteimproveanalytics=false!facebook=false!instagramembed=false!twitterembed=false!youtube=false"],["cookie","cookie-consent","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\"}"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",["#cookiescript_reject"],"","500"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["cookie","consentCookie","{\"necessary\":\"NO_CHOICE\",\"functional\":\"DENIED\",\"performance\":\"DENIED\",\"targeting\":\"DENIED\",\"social\":\"DENIED\"}"],["click",["button#CTA_BUTTON_TEXT_CTA_WRAPPER"],"","2000"],["local","cookiesAllowed","[\"strictly\"]"],["local","cookie-preferences","{\"analytics-cookies\":false,\"profiling-cookies\":false}"],["local","cookie-notice-accepted-version","1"],["click",["a.necessary_cookies"],"","1200"],["click",["button.cookies-btn"],"","1000"],["click",["span[data-ga-action=\"disallow_all_cookies\"]"],"","1000"],["click",["button[onclick=\"cancelCookies()\"]"],"","1000"],["click",["pnl-cookie-wall-widget >>> button.pci-button--secondary"],"","2500"],["click",["button#refuse-cookies-faldon"],"","1000"],["cookie","cookiebar_accept_functional","$now$"],["cookie","cookiebar_accept_version","20231122093052"],["cookie","onfy_consents","necessary=unbedingt_erforderliche_cookies&targeting=&functional=&performance="],["cookieAndReload","onfy_consents_version","2","",""],["cookie","dsgvo_preferences","{\"cookiebanner\":1,\"dsgvo_statistics\":\"0\",\"dsgvo_marketing\":\"0\",\"dsgvo_external_3rd_party_youtube\":\"1\"}","","reload","1"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookie","hol_CookiePreferences","{\"necessary\":true,\"analytics\":false,\"advertising\":false}"],["click",["#cmpwrapper >>> a.cust-btn[onclick*=\"__cmp('setConsent'"],"1)\"]","","1500"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","GHCC","Required:1-Analytics:0-SocialMedia:0-Advertising:0"],["click",["a[fs-consent-element=\"deny\"]"],"","2000"],["click",["button.c_link"],"","1000"],["cookie","cookie-consent-1","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["[style] > [style] > s-button[data-testid=\"button--einstellungen-speichern\"] > button.s-button__button"]],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["[id=\"qc-cmp2-ui\"] [mode=\"secondary\"]"],"","2000"],["click",["[id=\"qc-cmp2-ui\"] button[class*=\"css-\"]:nth-of-type(1)"],"","3000"],["click",["button[id=\"didomi-notice-agree-button\"]"]],["local","acceptedCookies","{\"performance\":false,\"necessary\":true}"],["click",["#qc-cmp2-container #disagree-btn"],"","4000"],["click",["#notice button[title=\"Godkänn alla\"]"]],["cookieAndReload","cookie-preferences","{\"functionality\":true,\"advertising\":false,\"analytics\":false,\"socialMedia\":true,\"lastUpdated\":\"99999999999999\"}"],["click",[".cmp-banner .accept-all"]],["click",[".btn.btn-primary"]],["click",[".cmp-banner button.accept-all"]],["local","cookie_consent","{\"necessary\":true,\"functional\":true,\"analytics\":false,\"marketing\":false,\"timestamp\":\"$currentISODate$\"}"],["cookie","cookieyes-consent","consentid:0,consent:yes,action:yes,necessary:yes,functional:yes,analytics:no,performance:yes,advertisement:no,other:no"],["click",[".ccm--decline-cookies"],"","1000"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","/copy|keydown/"],["stopOnRead","nocontextmenu"],["stopListener","","mdp"],["stopOnWrite","document.onselectstart"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","disable_copy"],["stopScript","document.onselectstart"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopScript","document.oncopy"],["stopScript","jQuery","contextmenu"],["stopInterval","debugger"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|style","#body_game"],["stopScript","disableSelection"],["stopOnWrite","disableSelection"],["stopListener","copy","pagelink"],["stopScript","document.body.oncontextmenu"],["stopScript","document.addEventListener","contextmenu"],["stopScript","document.onkeypress"],["set","console.clear","undefined"],["removeAttribute","oncontextmenu","#VdoPlayerDiv"],["stopOnRead","openOverlaySignup"],["removeText","script","preventDefault"],["removeText","script","stopRefreshSite"],["stopListener","/contextmenu|copy/"],["stopListener","mousedown","dispatch"],["removeText","script","stopPrntScr"],["stopOnWrite","mensagem"],["removeText","script","contextmenu"],["stopListener","contextmenu","_0x"],["set","devtoolsOpen","false"],["removeText","script","devtoolsDetector"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["stopInterval","devtool"],["stopTimeout","devtool"],["stopListener","afterKeydown"],["stopListener","keydown","void"],["stopListener","copy","void"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["stopOnRead","document.body.onselectstart"],["answerFetch","googlesyndication"],["stopInterval","DevToolsOpen"],["stopOnStack","$","/mainseto.js:286:1"],["removeText","script","contentprotector"],["replaceText","script","keydown","ooo"],["replaceText","script","onkeydown","ooo"],["replaceText","script","contextmenu","ccc"],["stopOnRead","oncontextmenu"],["stopListener","/contextmenu|copy|cut|key/","","elements","document"],["fastInterval","j.value--","1000","0.001"],["set","document.onmousedown","trueFunc"],["stopListener","","blockEvent"],["replaceText","script","/\\be(vent)?\\.preventDefault\\(\\);?/g"],["removeText","script","'contextmenu'"],["stopListener","contextmenu","event.dispatch"],["removeAttribute","onpaste","input[onpaste=\"return false\"]","complete"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopOnRead","HTMLElement.prototype.oncontextmenu"],["stopOnRead","uxGuid"],["set","killads","true"],["set","PASSER_videoPAS_apres","0"],["stopTimeout","adsbygoogle"],["stopTimeout","AdBlocker"],["answerXhr","googlesyndication","length:10"],["removeText","script","__ADB_COOLDOWN__"],["replaceText","script","/^self\\./","(()=>{const a={apply:(a,e,o)=>(o[0]?.src?.includes?.(\"nitropay.com/ads\")&&setTimeout((()=>{window.nitroAds=window.nitroAds||{createAd:()=>{let n='function ye(e,t){var r;if(\"\"!=typeof t)return y.R.error(typeof t),y.R.error(t),null;const n=JSON.parse(JSON.stringify(t));if(t.acceptable)return null;if(t.sizes||=[],t.sizes&&t.sizes.length>0){const e=[];for(const r of t.sizes)2===r.length?e.push([Number(r[0]),Number(r[1])]):y.R.error(\"\");t.sizes=e}if(t.format&&t.format===w.e.Article)return(0,v.zL)(e,t,ve);if(t.format&&t.format===w.e.StickyStack)return(0,v.ek)(e,t,ve);if((0,c.zI)(t.format)||t.format===w.e.Rail){const n=me.findIndex((t=>e===t.id)),i=n>-1?me[n]:null;if(i&&i.createdAt&&Date.now()-i.createdAt<50)return y.R.debug(\"\"),null;const o=document.getElementById(e);if(o){try{y.R.debug(\"\"),o.remove(),i&&null!=(r=document.getElementById(i.id+\"\"))&&r.remove()}catch(e){y.R.debug(e)}return ve(e,t)}}return t.delayLoading?(0,v.hZ)(e,t,ve):t.format===w.e.SmartFlex?async function(e,t,r){const n=document.getElementById(e);if(!n)return y.R.warn(\"\"),[];t.format=w.e.SmartFlex,t.video||={},t.video.float=w.jz.Never;const i=[],o=W(n);if((o.width||o.maxWidth||window.innerWidth)<300)return y.R.warn(\"\"),n.remove(),[];n.style.maxWidth=\"\",n.style.width=\"\",n.style.height=\"\",n.style.display=\"\",n.style.flexWrap=\"\",n.style.flexDirection=\"\",n.style.placeContent=\"\";let l=document.getElementById(\"\");return l||(l=document.createElement(\"\"),l.id=\"\",n.appendChild(l)),t.sizes=L(n,{ignoreBounds:!0}),i.push(await r(\"\",t)),i}(e,t,ve):(y.R.getLevel()===y.R.levels.TRACE&&console.log(\"\",{id:e,originalOptions:n,options:t}),ve(e,t))}'},siteId:1487,addUserToken:()=>{},clearUserTokens:()=>{},blocklist:[],queue:[],loaded:!0,version:\"20251114 2dd5c12\",geo:\"\"}}),1e3),Reflect.apply(a,e,o))};window.HTMLBodyElement.prototype.appendChild=new Proxy(window.HTMLBodyElement.prototype.appendChild,a)})();self.","sedCount","1"],["stopTimeout",".getState();","4500"],["stopTimeout","holidAds"],["local","jelonka_news_ad_access_gate_v2_first_detected_at","$now$"],["local","jelonka_news_ad_access_gate_v2_soft_dismissed_at","$now$"],["removeText","script","reviveScroll","excludes","self.__next"],["stopOnRead","addLink"],["set","valid_user","true"],["stopOnRead","_sp_._networkListenerData"],["stopScript","jQuery","undefined"],["stopTimeout","()","2000"],["stopOnRead","ABDSettings"],["stopOnWrite","hidekeep"],["stopScript","jQuery","restriction"],["stopTimeout","()","1500"],["set","abd","false"],["set","detectPrivateMode","noopFunc"],["stopTimeout","adsBlocked"],["stopTimeout","loginModal","500"],["stopTimeout","__ext_loaded"],["stopTimeout","faq/whitelist"],["stopOnRead","abStyle"],["stopTimeout","offsetHeight"],["stopOnRead","ga_ExitPopup3339"],["stopListener","","t.preventDefault"],["stopScript","jQuery","ai_adb"],["stopListener","copy","replaceCopiedText"],["stopScript","$","undefined"],["stopOnWrite","ondragstart"],["set","better_ads_adblock","0"],["stopScript","document.addEventListener"],["stopTimeout","body"],["stopListener","","ads"],["stopOnRead","document.body.setAttribute"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onkeydown|onmousedown"],["stopListener","contextmenu","a"],["removeAttribute","onselectstart|ondragstart|oncontextmenu","div.story_text","complete"],["stopOnRead","document.body.oncopy"],["removeAttribute","oncontextmenu|ondragstart"],["stopScript","document.getElementById","adblock"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopScript","$","juicyads"],["stopEvalIf","oncontextmenu"],["stopListener","","adtoniq"],["stopOnWrite","FuckAdBlock"],["stopTimeout","adStillHere"],["removeAttribute","oncontextmenu|onMouseDown|style"],["stopScript","$","Adblock"],["removeAttribute","oncontextmenu|oncopy"],["removeAttribute","oncontextmenu|ondragstart|onselectstart","body"],["set","getSelection","undefined"],["stopListener","/contextmenu|mousedown/"],["set","document.onkeydown","null"],["stopOnRead","admrlWpJsonP"],["stopScript","addEventListener","adsbygoogle.length"],["stopListener","/dragstart|keyup|keydown/"],["removeAttribute","oncontextmenu|ondragstart|oncopy|oncut",".select-none","stay"],["stopTimeout","ads"],["removeAttribute","oncontextmenu|onDragStart|onselectstart"],["stopListener","load","adLazy"],["removeAttribute","style","body[style=\"user-select: none;\"]","stay"],["stopOnRead","b2a"],["removeAttribute","oncopy|oncut|onselectstart|style|unselectable","body","stay"],["set","document.body.oncut","null"],["set","document.body.oncopy","null"],["stopListener","/copy|cut|selectstart/"],["stopTimeout","donation-modal"],["stopScript","update_visit_count"],["stopTimeout","onscroll","5500"],["stopTimeout","login","5000"],["stopScript","showAdblockerModal"],["local","simple-funnel-name","$remove$"],["removeText","script","/setTimeout.*style/"],["removeAttribute","oncontextmenu|ondragstart|onkeydown|onmousedown|onselectstart|onselect|oncopy|onbeforecopy|onmouseup"],["stopOnStack","document.createElement","createAdblockFallbackSubscribeToProtopageAdDiv"],["stopTimeout","gnt_mol_oy"],["stopTimeout","adsok"],["removeClass","disable-selection","body"],["stopListener","/contextmenu|keydown|keypress|copy/"],["removeText","script","/adblock/i"],["stopListener","DOMContentLoaded","ready"],["set","document.body.oncopy","null","3"],["set","document.body.onselectstart","null","3"],["set","document.body.oncontextmenu","null","3"],["fastInterval","Clipboard","1000","0.001"],["stopListener","keydown","keyCode"],["set","Object.prototype._detectLoop","noopFunc"],["cookie","ezgwcc","1","",""],["stopOnStack","console.clear"],["stopListener","contextmenu","undefined"],["removeText","script","btnHtml"],["fastTimeout","count"],["set","document.oncopy","noopFunc"],["removeText","script","/$.*ready.*setInterval/"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["removeText","script","disable_copy"],["removeText","script","nocontext"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopListener","DOMContentLoaded","ads"],["stopInterval","ads"],["set","placeAdsHandler","noopFunc"],["session","adblock","true"],["stopTimeout","adsbygoogle","2000"],["removeText","script","ab927c49cf1b"],["removeText","script","adblock"],["cookie","_ad","0","",""],["fastInterval","loadexternal","1000"],["stopScript","document.onkeydown","disableCTRL"],["removeText","script","keyCode"],["stopListener","contextmenu","return\"undefined\""],["click",[".seo-landing-modal-cancel-btn .design-system-button-container"],"","500"],["removeText","script","/adbl/i"],["stopScript","document.oncontextmenu","preventDefault"],["local","reference_offer","__q_objt|{\"offer_type\":\"PROMOTION\"}"],["local","show_offer","__q_bool|0"],["local","show_offer_timestamp","__q_numb|9999999999999"],["stopListener","mousedown","function(t)"],["removeText","script","onerror"],["local","android-install-modal-skipped-until","9999999999999"],["removeClass","modal-open","body"],["removeClass","darken","body"],["replaceArgument","navigator.registerProtocolHandler","0","noopFunc","condition","mailto"],["cookie","FTR_Article_PageView","2","",""],["click",["div[id^=\"alia-popup-root-alia-\"] div[aria-label=\"Close popup\"]"]]],"sites":{"sss.fi":[0],"allkpop.com":[1],"keengamer.com":[1],"merriam-webster.com":[1],"sevenforums.com":[1],"sportsnaut.com":[1],"windows101tricks.com":[1,834],"elgiganten.dk":[2],"gigantti.fi":[2],"historianet.fi":[2,376,377,503],"fimfiction.net":[3,864],"nahima.be":[4],"stemcelldonor.be":[4],"verpackungsstadl.at":[5],"ras.bz.it":[6],"gabriel-godard.com":[7],"motoclubernee.com":[7],"printscan.com":[8],"unka.bilecik.edu.tr":[8],"gov.pt":[9],"app.arzt-direkt.de":[10],"melee.gg":[11,21,27],"cyberfolks.pl":[12],"pigmentmarkets.com":[13],"raceresult.com":[13],"timeoutdoors.com":[13],"bettersafe.at":[14],"bhbikes.com":[15],"generalitranquilidade.pt":[16,127],"shrapnel.com":[17],"traqq.com":[18],"hfm-frankfurt.de":[19],"hikoki-powertools.eu":[20],"kontextwochenzeitung.de":[20],"oekolandbau.de":[20],"photovoltaik-bw.de":[20],"swrng.de":[22],"3d-foto.cz":[23,24,25],"plavte.cz":[23,24,25],"ulevapronohy.cz":[23,24,25],"fantasyfitnessing.com":[26],"lektury.gov.pl":[28],"hana-book.fr":[29],"logo.pt":[30,127],"bvmed.de":[31],"spel.nl":[32],"plusportal.hr":[33],"crfop.gdos.gov.pl":[34],"techmot24.pl":[35],"myschool.mos.ru":[36],"consumidor.gov.pt":[37],"gpiaaf.gov.pt":[37],"docs.civic.com":[38],"docs.yagpdb.xyz":[38],"sutterhealth.org":[39],"rvsq.gouv.qc.ca":[40],"bad-scherer.de":[41,42],"everjump.fit":[43],"geurwolkje.nl":[43],"mamm.ch":[43],"pureness.se":[43],"snockscoffee.com":[43],"aurumcars.de":[44],"skyrc.com":[45],"tickets.dehortus.nl":[46,49,130],"webshopdewisselslag.recreatex.be":[46,50,131],"fineartsmuseum.recreatex.be":[47,51,131],"evivanlanschot.nl":[48],"triviacreator.com":[52],"blaze.bet.br":[53],"sushi.com":[54],"uranium.io":[55],"quantamagazine.org":[56,236],"qatarairways.com":[57,58,68,145,177],"hello.one":[59],"zonerpress.cz":[60,212],"mader.bz.it":[61,62,63],"renewal.ru":[64],"enso.de":[65,67,161],"cuapp.com":[66],"store-philips.tw":[66],"vilson.com":[66],"zeoob.com":[69],"teodor.bg":[70],"cancercentrum.se":[71,103],"sverigesingenjorer.se":[72],"latimes.com":[73],"shop.elbers-hof.de":[74,75],"clickbank.com":[76],"autotrader.ca":[77],"sweet24.de":[78],"mycare.de":[79,80,112],"eneba.com":[81],"my.eneba.com":[82],"easywintergarten.de":[83],"die-plank.de":[84,85,86,87,88,348,349,350,351],"zutobi.com":[89,170,171,172],"digi.ro":[90],"acce.es":[91],"beerballer.com":[91],"lempaala.ideapark.fi":[91],"omviajesyrelatos.com":[91],"productosmanchegos.es":[91],"varcevanje-energije.si":[91],"codecamps.com":[92],"vilgain.com":[93],"electroprecio.com":[94],"scidoo.com":[95],"photopoint.ee":[96],"translit.ru":[97],"halonen.fi":[98,101,102,238,239],"kastner-oehler.de":[99],"gigasport.de":[100],"mahindraelectricsuv.com":[104],"community.creative-assembly.com":[105],"cotswoldoutdoor.com":[106],"amigosmuseoreinasofia.org":[107],"knime.com":[108,196],"press.princeton.edu":[108],"rolls-roycemotorcars.com":[109],"kupkolo.cz":[110],"pompo.cz":[110],"snowboardel.cz":[110],"xm.sk":[110],"okko.tv":[111],"g-nestle.de":[113],"mientus.com":[113],"natuerlich-holzschuhe.de":[113],"pnel.de":[113],"sanha.com":[113],"shop.ac-zaun-center.de":[113],"sps-handel.net":[113],"storm-proof.com":[113],"vansprint.de":[113],"zeinpharma.de":[113],"hofer-kerzen.at":[114],"karls-shop.de":[115],"mythical.market":[116],"prageru.com":[117,156,158],"smartservices.icp.gov.ae":[118],"ford.se":[119],"olx.kz":[120],"omega-nuernberg.servicebund.com":[121],"brazzersnetwork.com":[122],"tuffaloy.com":[123],"hiking.biji.co":[124],"guide-bordeaux-gironde.com":[125],"guide-du-perigord.com":[125],"russia-tv.online":[126],"roomsandspaces.ca":[128],"medtube.net":[129],"hachettebookgroup.com":[132,133],"brasiltec.ind.br":[134],"xhamster.com":[134],"xhamster1.desi":[134],"xhchannel.com":[134,899],"kamera-express.nl":[135],"aplgo.com":[136],"datezone.com":[137],"alphaspel.se":[138],"fundamenta.hu":[138,201],"ebank.fundamenta.hu":[139,202],"pazarama.com":[140],"crosig.hr":[141,142],"sanswiss.pl":[143],"intergiro.com":[144],"ananas.rs":[144,602,603],"svenskhalsokost.se":[146],"drainagebuizen.nl":[147],"schrikdraad.net":[147],"withings.com":[148,150,265],"valtiokonttori.fi":[149],"oead.at":[151],"oklo.com":[152],"arning-bau.de":[153],"norlysplay.dk":[154],"vivenu.com":[155],"playlumi.com":[156,158,159],"novayagazeta.eu":[157],"hdi-mobility-solution-fr.com":[160],"tokvila.lt":[162,163],"beta-accounts.paradoxinteractive.com":[164],"markets.com":[165,167,168],"truckmall.cz":[166],"omniwood.be":[169],"raspberrypi.dk":[173],"etsy.com":[174,434],"againstdata.com":[175],"doctordle.org":[176],"votegroup.de":[178,179],"dvag.de":[180],"ecologi.com":[181],"eikaforsikring.no":[182,183],"catawiki.com":[184,185,205],"dragshop.com":[186],"biona-shop.de":[187],"hair-body-24.de":[187],"kierratyskeskuspatina.fi":[187],"prague-catering.cz":[188],"ti.com":[189],"plastischechirurgie-muenchen.info":[190],"aura.american.edu":[191,192],"openaccess.wgtn.ac.nz":[191,192],"gmr-foto.at":[193],"royalhuisman.com":[194],"booking2.reederei-hiddensee.de":[195,231,256],"allfunds.com":[196],"newpharma.de":[197,198,199],"gem.cbc.ca":[200],"destatis.de":[203],"auslandsschulwesen.de":[204],"kijiji.ca":[206],"autohaus-diefenbach-waldbrunn.de":[207],"ford-bischoff-neumuenster.de":[207],"ford-dinnebier-leipzig.de":[207],"ford-kestel-marktzeuln.de":[207],"ford-klaiber-bad-friedrichshall.de":[207],"ford-sg-neu-ulm.de":[207],"geosfreiberg.de":[208,227],"techstores.gr":[209,210],"businessclass.com":[211,287],"intramuros.org":[213,214],"kinocheck.de":[215],"konicaminolta.ca":[216],"konicaminolta.us":[216],"bayernlb.de":[217,262],"copaamerica.com":[218],"mall.cz":[219,220,221],"kyoceradocumentsolutions.fr":[222,373,374],"arbrikadrex.de":[223],"arkenzoo.se":[224,636],"playtesting.games":[225],"nicequest.com":[226],"cleverbot.com":[228],"adidas.cl":[229],"adidas.de":[229],"adidas.no":[229],"oesterreichsenergie.at":[230],"pixieset.com":[232,233],"web2.0calc.fr":[234],"bike-components.de":[235],"linztourismus.at":[237],"godbolt.org":[240],"anmarlube.com":[241],"vitalllit.com":[241],"lifespan.io":[242],"cooleygo.com":[243],"pwsweather.com":[244],"bitscrunch.com":[245,246,247],"bayern-gegen-gewalt.de":[248],"flixclassic.pl":[249],"bzgcc.bz.it":[250],"caldaro.eu":[250],"ccsaltosciliar.it":[250],"comun.sanmartindetor.bz.it":[250],"comune.braies.bz.it":[250],"comune.campotures.bz.it":[250],"comune.chiusa.bz.it":[250],"comune.egna.bz.it":[250],"comune.falzes.bz.it":[250],"comune.gais.bz.it":[250],"comune.laces.bz.it":[250],"comune.naturno.bz.it":[250],"comune.naz-sciaves.bz.it":[250],"comune.parcines.bz.it":[250],"comune.perca.bz.it":[250],"comune.plaus.bz.it":[250],"comune.prato.bz.it":[250],"comune.predoi.bz.it":[250],"comune.proves.bz.it":[250],"comune.rasunanterselva.bz.it":[250],"comune.renon.bz.it":[250],"comune.rifiano.bz.it":[250],"comune.rodengo.bz.it":[250],"comune.salorno.bz.it":[250],"comune.sanleonardoinpassiria.bz.it":[250],"comune.sanlorenzodisebato.bz.it":[250],"comune.sanmartinoinbadia.bz.it":[250],"comune.sanmartinoinpassiria.bz.it":[250],"comune.sanpancrazio.bz.it":[250],"comune.santacristina.bz.it":[250],"comune.sarentino.bz.it":[250],"comune.scena.bz.it":[250],"comune.selvadivalgardena.bz.it":[250],"comune.senales.bz.it":[250],"comune.sesto.bz.it":[250],"comune.silandro.bz.it":[250],"comune.sluderno.bz.it":[250],"comune.valdaora.bz.it":[250],"comune.valdivizze.bz.it":[250],"famos.bz.it":[250],"gem2go.info":[250],"gemeinde.gais.bz.it":[250],"gemeinde.klausen.bz.it":[250],"gemeinde.latsch.bz.it":[250],"gemeinde.naturns.bz.it":[250],"gemeinde.natz-schabs.bz.it":[250],"gemeinde.neumarkt.bz.it":[250],"gemeinde.olang.bz.it":[250],"gemeinde.partschins.bz.it":[250],"gemeinde.percha.bz.it":[250],"gemeinde.pfalzen.bz.it":[250],"gemeinde.pfitsch.bz.it":[250],"gemeinde.plaus.bz.it":[250],"gemeinde.prad.bz.it":[250],"gemeinde.prags.bz.it":[250],"gemeinde.prettau.bz.it":[250],"gemeinde.proveis.bz.it":[250],"gemeinde.rasenantholz.bz.it":[250],"gemeinde.riffian.bz.it":[250],"gemeinde.ritten.bz.it":[250],"gemeinde.rodeneck.bz.it":[250],"gemeinde.salurn.bz.it":[250],"gemeinde.sandintaufers.bz.it":[250],"gemeinde.sarntal.bz.it":[250],"gemeinde.schenna.bz.it":[250],"gemeinde.schlanders.bz.it":[250],"gemeinde.schluderns.bz.it":[250],"gemeinde.schnals.bz.it":[250],"gemeinde.sexten.bz.it":[250],"gemeinde.stchristina.bz.it":[250],"gemeinde.stleonhardinpasseier.bz.it":[250],"gemeinde.stlorenzen.bz.it":[250],"gemeinde.stmartininthurn.bz.it":[250],"gemeinde.stpankraz.bz.it":[250],"gemeinde.wolkensteiningroeden.bz.it":[250],"hoechst.at":[250],"kitzbuehel.at":[250],"renon.eu":[250],"ritten.eu":[250],"st-pankraz.at":[250],"stockerau.at":[250],"help.sap.com":[251],"sberbank.com":[252,253],"ttela.se":[254],"posterstore.eu":[255],"sgbdigital.de":[257],"ubereats.com":[258,406,517],"beinsports.com":[259,464],"manutd.com":[260],"ecuavisa.com":[261],"kosmas.cz":[263],"czapek.com":[264],"travelfranceonline.com":[266],"bluebell-railway.com":[267],"ipouritinc.com":[267,268,269],"mailhilfe.de":[267],"myc-media.de":[267],"powerup-gaming.com":[267],"prolocotarquinia.it":[267],"pulltaps.com":[267],"raoul-follereau.org":[267],"techfundingnews.com":[267],"kymppikatsastus.fi":[268,270,378,380],"opencascade.com":[268],"visnos.com":[271],"ccaf.io":[272,275],"mvideo.ru":[273],"pmi.org":[274],"178.ru":[276],"56.ru":[276],"68.ru":[276],"93.ru":[276],"ngs55.ru":[276],"ya62.ru":[276],"bytello.com":[277],"app.standards.site":[278],"helium.com":[279],"evernote.com":[280,294,676,677],"aha-music.com":[281,789],"markimicrowave.com":[282],"thai-novel.com":[283],"sonyliv.com":[284,300],"adef-emploi.fr":[285,339],"artisan.co":[286],"mein-osttirol.rocks":[288],"ickonic.com":[289],"fiberlogy.com":[290],"nationalexpress.de":[291],"femibion.rs":[292],"justinguitar.com":[293],"sharesight.com":[295,320],"gdh.digital":[296],"lazyrecords.app":[297],"estrelabet.bet.br":[298],"hiring.amazon.com":[298],"ticketmelon.com":[299],"ctrader.com":[301,302,305],"6amgroup.com":[303],"traefik.io":[304],"voltadol.at":[306],"ksef.podatki.gov.pl":[307],"fold.dev":[308],"sekisuialveo.com":[309,310],"simpleswap.io":[311],"anilib.me":[312],"hentailib.me":[312],"p2p.land":[313],"studiobookr.com":[314],"pngtree.com":[315,321],"wokularach.pl":[316],"geizhals.de":[317],"oneskin.co":[318],"baic.cz":[319],"learngerman.dw.com":[322],"giselles.ai":[323],"khanacademy.org":[324,527],"erlus.com":[325,326],"omroepbrabant.nl":[327,328,329],"aida64.it":[330,331],"aida64russia.com":[330,331],"v2.xmeye.net":[332],"negrasport.pl":[333],"skanzen.hu":[334],"data.carbonmapper.org":[335],"solscan.io":[336],"andsafe.de":[337],"inselberlin.de":[338],"remington-europe.com":[340],"communitycrimemap.com":[341],"beenverified.com":[342],"wrestlezone.com":[343],"norskfamilie.no":[344,345],"scholpp.com":[346],"cateringvandenberg.nl":[347],"ceratrends.com":[347],"cirrusassessment.com":[347],"cmos.ie":[347],"newsbook.com.mt":[347],"leeb-milch.at":[352],"walserstolz.at":[353],"puzzleyou.de":[354],"puzzleyou.lu":[355],"hartfordbusiness.com":[356],"godtlevert.no":[357,412],"conversion-rate-experts.com":[358,359],"merkur.si":[360,361,362],"vadhander.kramfors.se":[363,400],"gadgethacks.com":[364],"autismiliitto.fi":[365,366],"la-becanerie.com":[367],"breitachklamm.com":[368],"fewo-heides-haus.de":[368],"landurlaub-allgaeu.de":[368],"schraudolf-oberstdorf.de":[368],"zipfelbund.de":[368],"immobilise.com":[369],"artemide.com":[370],"4kfilme.de":[371,372],"199-euro-computer.de":[372],"abcteile24.de":[372],"adzurro.de":[372],"airportwebcams.net":[372],"annabeauty-stuttgart.de":[372],"audiovision.de":[372],"baycix.de":[372],"bbfun.de":[372],"beeze.de":[372],"blogyourthing.com":[372],"burzaucebnic.sk":[372],"campingbuddies.de":[372],"ciss.de":[372],"compagniefruitiere.fr":[372],"cornhub.army":[372],"dacsa.com":[372],"dollenberg-isolierung.de":[372],"egro-direktwerbung.de":[372],"ekiwi-blog.de":[372],"erp-up.de":[372],"fabian-heinz-webdesign.de":[372],"farbenherz.com":[372],"fitnesscenter-schardt.de":[372],"forum-koepenick.de":[372],"freegossip.gr":[372],"frohreich.de":[372],"gesundheitsladen-online.de":[372],"goerlach-gmbh.com":[372],"goessential.com":[372],"grupo-loma.com":[372],"gutshaus-neuendorf-usedom.de":[372],"holzkisten-fabrik.de":[372],"hookahx.de":[372],"hotelkristall.it":[372],"ivfp.de":[372],"jpgames.de":[372],"kmsw.de":[372],"knoblauch.de":[372],"lameerooftop.com":[372],"lb-consultores.com":[372],"lepetitmarchedauvergne.fr":[372],"media-consulting.ch":[372],"mfu-pilotenclub.at":[372],"mmo-sankar.de":[372],"nahrungsmittel-intoleranz.com":[372,845],"nebenwerte-magazin.com":[372],"noaf.de":[372],"nordlicht-ev.de":[372],"openforests.com":[372],"photofloh.de":[372],"profiel.de":[372],"pureselfmade.com":[372],"rechtsanwalt-nierfeld.de":[372],"symposium.org":[372],"tecalliance.net":[372],"tecsafe.de":[372],"theoblog.de":[372],"thinkingwithyou.com":[372],"timo-bernhard.de":[372],"tkm-systemtechnik.de":[372],"toplink.de":[372],"transport-versicherungen.info":[372],"tutonaut.de":[372],"upreply.de":[372],"vcfrankfurt.de":[372],"vectorsoft.de":[372],"vienna-interiors.at":[372],"vivoil.com":[372],"webtapete.de":[372],"weiterbildungsfinder.de":[372],"wildbits.de":[372],"wildpark-ortenburg.de":[372],"wolfgangallgaeuer.com":[372],"youngimages.de":[372],"rjtkauto.com":[375],"autodude.dk":[379],"valostore.se":[379],"tme.com":[381],"tele2.nl":[382],"apoteket.se":[383],"euroatla.pt":[383],"harzwasserwerke.de":[383],"werkenbijlidl.nl":[383],"consent.yahoo.com":[384],"vivantis-shop.at":[385,386],"e-shop.leonidas.com":[387,388,389],"bever.nl":[390],"forums.tomsguide.com":[391,392,393],"tomsguide.com":[394,813,928],"1001jeux.fr":[395,446,447],"1001pelit.com":[395,446,447],"elkspel.nl":[395,446,447],"giochixl.it":[395,446,447],"spelo.se":[395,446,447],"vkmag.com":[395,429,430],"webuyanycar.com":[395],"consent.ladbible.com":[396,397],"consent.unilad.com":[396,397],"consent.tyla.com":[396,397],"deejay.it":[398],"bne-portal.de":[399],"govirtuo.com":[401,402],"abw.by":[403],"onelink.to":[404],"bitget.com":[405,408],"yourindependentgrocer.ca":[405,467],"uber.com":[406,517],"obi.si":[407],"vous.sncf-connect.com":[409],"tvprofil.com":[410],"flibco.com":[411],"potilaanlaakarilehti.fi":[413],"pieces24.be":[414,415],"piecesauto24.com":[414,415,680],"guce.yahoo.com":[416],"craftelier.com":[417],"etos.nl":[418],"ploonk.fr":[419],"82-0.com":[420],"bahn.de":[421],"alpinclub-berlin.de":[422],"etudiant.gouv.fr":[423],"parcoursup.gouv.fr":[423],"perspektywy.pl":[424],"happy-420.de":[425,426],"hawle.de":[425,626],"erneuerbare-energien-aktuell.de":[427],"hornetsecurity.com":[427],"zahnspange-oelde.de":[427],"dailymail.com":[428],"asialadies.de":[431],"dominanteladies.de":[431],"fkk24.de":[431],"tattooladies.de":[431],"zaertlicheladies.de":[431],"1a-singleboerse.de":[432],"1a-stellenmarkt.de":[432],"europe1.fr":[433,503,534],"thuisbezorgd.nl":[435,436,437,607],"abola.pt":[438,852],"watson.ch":[438,802],"theverge.com":[438,822],"tunein.com":[438],"uefa.com":[438,514],"dicebreaker.com":[439,440],"thepopverse.com":[439,440],"app.solit-kapital.de":[441],"cmp.sky.it":[442],"stadtmobil.de":[443],"notion.so":[444,445],"viss.nu":[448],"consent-pref.trustarc.com":[449],"calciomercato.com":[450],"monocerus.pl":[451],"sj.se":[452,554],"eunews.it":[453],"omgevingsloketinzage.omgeving.vlaanderen.be":[454,455,456],"pip.gov.pl":[457],"dosenbach.ch":[458],"dw.com":[458,510,511],"hermann-saunierduval.it":[459],"protherm.cz":[459],"ab.gr":[460],"collectibles.mclaren.com":[461],"tobis.de":[462],"quotidiano.net":[463],"beauxarts.com":[464],"idealista.it":[464],"lejdd.fr":[464,502],"la-croix.com":[464],"lesnumeriques.com":[464],"marieclaire.fr":[464],"meteofrance.com":[464],"orange.fr":[464],"programme-television.org":[464,503],"tether.to":[465],"chron.com":[466],"greenwichtime.com":[466],"cmpv2.finn.no":[468],"cmp.e24.no":[469,470],"cmp.minmote.no":[469,470],"sap.com":[471,472,473],"oxxio.nl":[474,475,476,477,478],"fishingclash.game":[479],"remarkable.com":[480],"if-cdn.com":[481],"glowfestival.fi":[482],"omropfryslan.nl":[483],"spieljochbahn.at":[484],"ozap.com":[485],"le10sport.com":[485],"pharmacieauterive-ropars.mesoigner.fr":[486],"sourcepoint.n-tv.de":[487,515],"hrlab.de":[488],"liverpoolworld.uk":[489],"londonworld.com":[489],"manchesterworld.uk":[489],"walesworld.com":[489],"warwickshireworld.com":[489],"leabank.no":[490],"elmundo.es":[491,503],"neumann.com":[492],"seznam.cz":[493],"cmp.seznam.cz":[494],"pcwelt.de":[495],"familie.de":[496],"n-tv.de":[497],"derstandard.at":[498],"movieplayer.it":[499],"multiplayer.it":[499],"skuola.net":[499,763],"weather.com":[500],"idnes.cz":[501],"actu.fr":[502],"bt.se":[502],"cas.sk":[502],"challenges.fr":[502],"ciclismoafondo.es":[502],"ebuyclub.com":[502],"eldiario.es":[502],"expressen.se":[502],"folkbladet.nu":[502],"france.tv":[502],"hoy.es":[502],"lalibre.be":[502],"laverdad.es":[502],"leparisien.fr":[502],"lesoir.be":[502,826],"marianne.cz":[502],"moviepilot.de":[502],"nieuwsblad.be":[502],"sncf-connect.com":[502],"tijd.be":[502,533],"video-streaming.orange.fr":[502],"lemon.fr":[503],"njpbs.org":[504],"cmpv2.foundryco.com":[505],"cmpv2.infoworld.com":[505],"sp-cdn.pcgames.de":[506],"lekiaviation.com":[507],"lotto.pl":[507],"kaerntnerjobs.at":[508],"octopusenergy.de":[509],"consent.caminteresse.fr":[512],"the-express.com":[513],"bluray-disc.de":[514],"elio-systems.com":[514],"dewezet.de":[515],"dnn.de":[515],"op-marburg.de":[515],"ostsee-zeitung.de":[515],"sn-online.de":[515],"waz-online.de":[515],"sinergy.ch":[516],"poco.de":[518,520],"moebel.de":[519,520],"moebel24.at":[519,520],"bike-magazin.de":[521],"connect.de":[521],"tk.de":[522,523,524,525],"www.tk.de":[526],"acmemarkets.com":[527],"n26.com":[527],"omnipod.com":[527],"pluto.tv":[527],"swisspass.ch":[527],"yoigo.com":[527],"incorez.com":[528],"timenterprise.it":[528],"hammerphones.com":[529],"cornwalllive.com":[530,531],"tuttoeuropei.com":[530,531],"austrian.com":[532],"orf.at":[533],"lieferando.de":[535,536,607],"elisa.ee":[537],"baseendpoint.haeuser.de":[538],"baseendpoint.stern.de":[538],"kanga.exchange":[539],"sp-manager-magazin-de.manager-magazin.de":[540],"blb-tourismus.de":[541],"bencebutor.hu":[542],"auto-medienportal.net":[543],"gmx.ch":[544],"mojehobby.pl":[545],"albert.cz":[546],"fass.se":[547],"lcp.fr":[548],"portal.newdaycards.com":[549],"landkreis-kronach.de":[550],"lisbonsaobentohotel.pt":[551],"metro.de":[552],"metro.rs":[553],"eobuv.sk":[555],"epantofi.ro":[555],"epapoutsia.gr":[555],"huk24.de":[556,557,558,559,700],"rooader.pl":[560],"fastweb.it":[561],"aelia.pl":[562],"budni.de":[563],"midasbuy.com":[564],"deterraskoning.nl":[565],"ventilatieland.nl":[566],"slightlytechnical.rs":[567],"vias.be":[568],"jobagent.ch":[569],"coolinarika.com":[570],"horsch.com":[571],"terchemicals-cee.com":[571],"terasiapacific.com":[571],"podleze-piekielko.pl":[571],"tgvinoui.sncf":[572],"l-bank.de":[573],"eok.ee":[574],"kubinaut.de":[575],"spp.nextpit.es":[576],"artvertisement.de":[577],"masmovilpanama.com":[578],"gov.ie":[579],"tonyschocolonely.com":[580],"lexibo.com":[580],"turncamp.com":[581],"seduo.cz":[582],"cv.lv":[582],"dirbam.lt":[582],"pamiatki.pl":[583],"initse.com":[584],"easyparts-recambios.es":[585,586],"tuttoautoricambi.it":[587,922],"pecasauto24.pt":[587,922],"piecesauto24.lu":[587,922],"rezervesdalas24.lv":[587,922],"cirrosi.com":[588],"attiva-mente.info":[588],"eingutertag.org":[589],"fayn.com":[590],"swffm.de":[591],"sklavenitis.gr":[592],"veiligverkeer.be":[593],"proteincompany.no":[594],"mfr.fr":[595],"iwabijoux.cz":[596],"bodysalon.cz":[596],"thkadan.cz":[596],"mobilservis.sk":[596],"nebo.app":[597],"etransport.pl":[598],"happysoaps.com":[599,600,601],"airbaltic.com":[604],"zorgzaam010.nl":[605],"privacy.bazar.sk":[606],"fortuneo.fr":[608],"dpd.com":[609],"finlayson.fi":[610,611],"cowaymega.ca":[610,611],"belleek.com":[612],"loopearplugs.com":[612,613],"letec.be":[614],"autobahn.de":[615],"javeahouses.com":[616],"ecmrecords.com":[617],"koch-mit.de":[617],"aerotime.aero":[618],"intersport.gr":[619],"tvp.pl":[620],"tvpparlament.pl":[620],"cunardcruceros.com":[621],"ceneo.pl":[622],"eon.pl":[623,624],"mega-image.ro":[625],"clickdoc.fr":[627],"europemetalfil.fr":[628],"silkeborgcaravancenter.dk":[629],"bronderslevcaravan.dk":[629],"finom.co":[630],"jysk.nl":[631],"dibaq.com":[632,633],"boohooman.com":[634,635],"bildconnect.de":[637],"m2m-mobil.de":[637],"brightdata.com":[638],"ofaj.org":[639],"cdiscount.com":[640],"becker-antriebe.shop":[641],"nemck.cz":[642],"rehadat-gkv.de":[643],"swedbankrobur.se":[644],"skurupssparbank.se":[644],"roslagenssparbank.se":[644],"kindaydresparbank.se":[644],"sparbankennord.se":[644],"swedbank.no":[644],"topannonces.fr":[645],"keiju.fi":[646],"puolenkuunpelit.com":[646],"sydanmerkki.fi":[646],"verkkokauppatukku.fi":[646],"buyzoxs.de":[647],"interieur.gouv.fr":[648],"toureiffel.paris":[648],"economie.gouv.fr":[648],"education.gouv.fr":[648],"livoo.fr":[648],"su.se":[648],"digitalo.de":[649],"teichitekten24.de":[650,651],"koempf24.de":[650,651],"asnbank.nl":[652],"stadtwerke-bonn.de":[653],"kfzparts24.de":[654],"napakka.fi":[655],"ubb-pensions.bg":[656,657],"supply.amazon.com":[658],"diazfloristasestrella.com":[659],"sumoingenio.com":[659],"elserratplanoles.com":[659],"afplr.fr":[659],"agiratou.com":[659],"ayudatranspersonal.com":[659],"caleulalia.com":[659],"cande-sur-beuvron.com":[659],"casadelaveiga.com":[659],"cortilar.com":[659],"glaskogen.se":[659],"helux.se":[659],"informamiele.it":[659],"e-jumbo.gr":[660],"printsimple.eu":[661],"tracfone.com":[662],"weareethos.com":[663],"phoenix.de":[664],"rai.it":[665],"hs-coburg.de":[666],"hs-rm.de":[666],"uni-ulm.de":[666],"journeesdupatrimoine.culture.gouv.fr":[667],"zen.com":[668],"erlebnissennerei-zillertal.at":[669],"swiss-sport.tv":[670],"targobank-magazin.de":[671],"adisfaction.ch":[672],"shop.mango.com":[673],"washingtonpost.com":[674],"nomorobo.com":[675],"collinsaerospace.com":[678],"radioapp.lv":[679],"setasdesevilla.com":[681],"postnl.be":[682],"sacyr.com":[683],"natgeojunior.nl":[684,685],"onfy.de":[686,687],"schule-mainhardt.de":[688],"totalmoney.pl":[689,690,691,692],"deliciousmagazine.pl":[689,690,691,692],"dailywrap.ca":[690,691,692],"dailywrap.uk":[690,691,692],"hukumonline.com":[693],"nwzonline.de":[694],"abtsgmuender-bank.de":[695],"bank1saar.de":[695],"die-raiffeisenbank.de":[695],"eckernfoerder-bank.de":[695],"frankfurter-volksbank.de":[695],"gestalterbank.de":[695],"muenchner-bank.de":[695],"raiba-gh.de":[695],"raiba-grimma.de":[695],"raiba-rastede.de":[695],"raiba-smue-stauden.de":[695],"raiba-suedhardt.de":[695],"raibacalw.de":[695],"raibadirekt.de":[695],"raibahallertau.de":[695],"raiffeisenbank-gruibingen.de":[695],"raiffeisenbank-regensburg.de":[695],"raiffeisenbankersingen.de":[695],"rb-af.de":[695],"rb-alw.de":[695],"rb-arnstorf.de":[695],"rb-bad-saulgau.de":[695],"rb-dietersheim.de":[695],"rb-eggenthal.de":[695],"rb-kirchweihtal.de":[695],"rb-koetzting.de":[695],"rb-oberaudorf.de":[695],"rb-pfaffenhausen.de":[695],"rb-reute-gaisbeuren.de":[695],"rb-sobland.de":[695],"rbbai.de":[695],"rbleezen.de":[695],"rbscharrel.de":[695],"rheingauer-volksbank.de":[695],"rv-ebe.de":[695],"unsere-raiba.de":[695],"v-vb.de":[695],"vb-gescher.de":[695],"vb-kempen.de":[695],"vb-lauterecken.de":[695],"vb-muensterland.de":[695],"vb-nordhuemmling.de":[695],"vb-sauerland.de":[695],"vb-vso.de":[695],"vb3.de":[695],"vbank.de":[695],"vbgebhardshain.de":[695],"vbghb.de":[695],"vbgn.de":[695],"vbinswf.de":[695],"vbkraichgau.de":[695],"vboyten.de":[695],"vbrb-amg.de":[695],"vbrn.de":[695],"vbsprockhoevel.de":[695],"vbvechta.de":[695],"vbvorpommern.de":[695],"voba-fds.de":[695],"voba-kw.de":[695],"voba-mainspitze.de":[695],"voba-owd.de":[695],"voba-worpswede.de":[695],"vobakn.de":[695],"volksbank-berg.de":[695],"volksbank-brawo.de":[695],"volksbank-buehl.de":[695],"volksbank-butzbach.de":[695],"volksbank-heinsberg.de":[695],"volksbank-kassel-goettingen.de":[695],"volksbank-kierspe.de":[695],"volksbank-kleverland.de":[695],"volksbank-lahr.de":[695],"volksbank-niederrhein.de":[695],"volksbank-pirna.de":[695],"volksbank-riesa.de":[695],"volksbank-rietberg.de":[695],"volksbank-rottweil.de":[695],"volksbank-schlangen.de":[695],"volksbank-vor-ort.de":[695],"volksbank-weschnitztal.de":[695],"vr-bank-muenchen-land.de":[695],"vr-bank-muldental.de":[695],"vr-dm.de":[695],"vr-ff.de":[695],"vr-lif-ebn.de":[695],"vr-meissen.de":[695],"vr-ofrm.de":[695],"vr-teilhaberbank.de":[695],"vr-vp.de":[695],"vrb-niederschlesien.de":[695],"vrbprignitz.de":[695],"vrsta.de":[695],"winterbacher-bank.de":[695],"sparda-bank-hamburg.de":[695],"dkm.de":[695],"psd-west.de":[695],"infisical.com":[696],"codewars.com":[697],"formazionepro.it":[698],"akt.no":[699],"centralepneus.be":[701],"daekleader.dk":[701],"liderpnevmatik.si":[701],"neumaticoslider.es":[701],"reifenleader.at":[701],"riepulideris.lv":[701],"itavisen.no":[702,703],"frandroid.com":[704],"learner.mycreds.ca":[705],"nemzetisport.hu":[706],"godare.se":[707],"arena.ai":[708],"ladbible.com":[709],"tlc.com":[710],"cmp.travelbook.de":[711],"kuulolaiteparistokauppa.fi":[712],"automicgold.com":[713],"marks.hn":[714],"mercenaryenrollment.com":[715],"tchadcarriere.com":[715,716],"deportealdia.live":[715],"funivie.org":[715],"starsunfolded.com":[715,753],"kooora4lives.net":[715],"fabioambrosi.it":[715],"fv2freegifts.org":[715],"jeyran.net":[715],"untitle.org":[715],"arenavalceana.ro":[715,748],"zgbk.com":[715,791,792],"clk.sh":[715,744],"shrinkearn.com":[715,744],"legionprogramas.org":[715,741],"download.ipeenk.com":[715],"musicindustryhowto.com":[715,717,835],"crunchyscan.fr":[715],"stream.bunkr.is":[715],"newsme.gr":[715,717,739],"ontools.net":[715],"whoisnovel.com":[715],"digitalsynopsis.com":[716,720],"ponselharian.com":[716,720,722],"kapitalis.com":[718,731],"anime-drama.jp":[718,731],"jbjbgame.com":[718,731],"globaldefensecorp.com":[718,731],"coffeeapps.ir":[718,731],"rukim.id":[718,731],"primicia.com.ve":[718,731],"postcourier.com.pg":[718,720,731,735,833,883],"hayatbilgileri.com":[718,731],"placementstore.com":[718,731],"newspao.gr":[718,731],"hiraethtranslation.com":[718,731],"plural.jor.br":[718,731],"viewsofgreece.gr":[718,731],"csiplearninghub.com":[718,731],"medeberiya.site":[718,731,765],"generationamiga.com":[719,737],"karyawanesia.com":[720],"pngitem.com":[720],"badzjeszczelepszy.pl":[721,722,828],"farm-ro.desigusxpro.com":[723],"droidtekno.com":[724,725],"businessemailetiquette.com":[724,725],"naaree.com":[724,778,857,865],"onna.kr":[725,736,737,741],"articlesmania.me":[726,727],"img999.com":[727],"matzoo.pl":[727,733],"liveonsat.com":[727],"pcpobierz.pl":[727],"animeunity.it":[727],"edurev.in":[728,736,760],"maxstream.video":[729,730,755],"boonlessbestselling244.com":[730,734],"guidon40hyporadius9.com":[730,734],"20demidistance9elongations.com":[730,734],"matriculant401merited.com":[730,734],"telyn610zoanthropy.com":[730,734],"leakedzone.com":[730,890,891],"dubznetwork.com":[732,757],"clubulbebelusilor.ro":[733],"hibiki-radio.jp":[733],"ipphone-warehouse.com":[733,774,775,776],"tvtun.com":[733],"n1mwq.org":[733,797],"kapiert.de":[733],"d000d.com":[733,758],"artesacro.org":[733,744],"wzamrani.com":[733],"wirtualnyspac3r.pl":[733],"uslsoftware.com":[733],"read.amazon.com":[733],"postype.com":[733,882],"lofter.com":[733],"janvissersweer.nl":[735],"mediafax.ro":[736],"deepl.com":[736],"pendulumedu.com":[736],"transinfo.pl":[736],"chowhound.com":[736],"moneydigest.com":[736],"baixedetudo.net.br":[737,738],"classnotes.org.in":[737],"jobsbotswana.info":[737,818],"onlinecoursebay.com":[740],"thewpclub.net":[740],"skandynawiainfo.pl":[740],"foodviva.com":[742],"techtrickseo.com":[743,753],"musixmatch.com":[745],"myflixerz.to":[746],"nekopoi.web.id":[747,843],"pornhd8k.net":[749],"streamservicehd.click":[750],"mhwg.org":[751],"altranotizia.it":[752],"randomstory.org":[753],"frameboxxindore.com":[754],"fucktube4k.com":[756],"veblr.com":[759],"themeslide.com":[761],"jpost.com":[762],"wallpaperaccess.com":[764],"encurtandourl.com":[766],"stifler.ro":[767],"txori.com":[768],"kukaj.io":[769],"asumanaksoy.com":[770],"t.17track.net":[771],"dlions.pro":[771],"vid-guard.com":[772,773],"hianimez.to":[777],"nordkorea-info.de":[778,860],"ncrtsolutions.in":[779],"curseforge.com":[780],"ngelmat.net":[781],"indahonline.com":[782],"nihongoaz.com":[783],"bintvs.fun":[784,785,786],"cine.to":[787],"webnoveltranslations.com":[788],"prpm.dbp.gov.my":[790],"camere-live.ro":[793],"one.oregon.gov":[794,795],"cdntvmedia.com":[796],"rapp.su":[796],"rutele.top":[796],"tv11.ruvideo.site":[796],"morencius.com":[796],"audinifer.com":[796],"sportsnet.ca":[798],"xclient.info":[799],"impots.gouv.fr":[800],"9xbuddy.com":[801],"granfondo-cycling.com":[803],"roleplayer.me":[804],"duneawakening.th.gl":[805,806],"paxdei.th.gl":[805,806],"starresonance.th.gl":[805,806],"temperatur.nu":[807],"jelonka.com":[808,809],"personality-database.com":[810],"u.gg":[810],"adevarul.ro":[811],"city-data.com":[811],"tvtropes.org":[812],"centrumher.eu":[814],"bronze-bravery.com":[815],"short-story.net":[815],"sbenny.com":[815],"heypoorplayer.com":[816],"linuxslaves.com":[817],"cagesideseats.com":[819],"palemoon.org":[820],"mexiconewsdaily.com":[821],"twinkietown.com":[822],"zulily.com":[823],"lookmovie.ag":[824],"anisearch.com":[825],"liverpool.no":[827],"xxxonlinegames.com":[827],"androidweblog.com":[829],"casertace.net":[830],"civildigital.com":[830],"cronista.com":[831],"yaledailynews.com":[832],"minecraftforge.net":[836],"venea.net":[837],"kurosave.com":[838],"citpekalongan.com":[839],"itvn.pl":[840],"tvn24bis.pl":[840],"quotev.com":[841,842],"klsescreener.com":[844,910,911],"cleanthinking.de":[845],"milfzr.com":[846],"runmods.com":[847],"thegatewaypundit.com":[848],"jeu2048.fr":[849],"diffchecker.com":[850],"money-sense.club":[851],"railf.jp":[853],"rdsong.com":[854],"lyricstranslate.com":[855],"trakteer.id":[856],"progameguides.com":[858],"kitguru.net":[859],"novelism.jp":[861],"streaminglearningcenter.com":[862],"pixnet.net":[863],"lethalpanda.com":[866],"gardenia.net":[867,868,869,870],"criticalthinking.org":[871],"investorvillage.com":[872],"geeksforgeeks.org":[873,874,875],"nosdevoirs.fr":[876],"valid.x86.fr":[877],"gakki.me":[878],"protopage.com":[879],"battlecreekenquirer.com":[880],"bucyrustelegraphforum.com":[880],"courierpostonline.com":[880],"daily-times.com":[880],"dailyamerican.com":[880],"dailyworld.com":[880],"fdlreporter.com":[880],"gadsdentimes.com":[880],"houmatoday.com":[880],"hutchnews.com":[880],"ithacajournal.com":[880],"kinston.com":[880],"kitsapsun.com":[880],"lenconnect.com":[880],"marionstar.com":[880],"marshfieldnewsherald.com":[880],"news-leader.com":[880],"newsherald.com":[880],"recordonline.com":[880],"stevenspointjournal.com":[880],"thecalifornian.com":[880],"thedailyjournal.com":[880],"thedailyreporter.com":[880],"thehawkeye.com":[880],"theintell.com":[880],"thetowntalk.com":[880],"times-gazette.com":[880],"craftpip.github.io":[881],"freefilesync.org":[884],"joysound.com":[885,886,887,888],"onlinestringtools.com":[889],"onlinetexttools.com":[889],"onlinetools.com":[889],"scitechdaily.com":[892],"mcloud.to":[893],"comikey.com":[894],"xfce-look.org":[895,896],"thejakartapost.com":[897,898],"fullxh.com":[899],"megaxh.com":[899],"xhofficial.com":[899],"brokensilenze.net":[900,901],"makeuseof.com":[902,903],"movieweb.com":[902,903],"alfred.camera":[904,905],"digminecraft.com":[906],"afterclass.io":[907],"notificationsounds.com":[908],"puzzle-thermometers.com":[909],"puzzle-slant.com":[909],"puzzle-star-battle.com":[909],"puzzle-killer-sudoku.com":[909],"puzzle-nurikabe.com":[909],"remixsearch.es":[912],"cyberalert.gr":[913],"cyberdom.blog":[914],"francis-bacon.com":[915],"lemon8-app.com":[916],"cowcotland.com":[917],"torontosom.ca":[918],"bitchute.com":[919,920,921],"toweroffantasy.info":[923],"fic.fan":[924],"hetek.hu":[925],"traffihunter.hu":[926],"mail.yahoo.com":[927],"cyclingweekly.com":[928],"gamesradar.com":[928],"kiplinger.com":[928],"moneyweek.com":[928],"womanandhome.com":[928],"aeropress.com":[929]},"not":{}});
