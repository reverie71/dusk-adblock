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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","unreadable-display","","stay"],["set","cookie_alert_overlay","noopFunc"],["cookieAndReload",".AspNet.Consent","no","",""],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","3LM-Cookie","false","",""],["cookieAndReload","AYTO_CORUNA_COOKIES","1","",""],["cookie","AcceptCookies","false","",""],["cookieAndReload","B2BCloudTracking","Disabled","",""],["cookie","BGDESKTOP_TERMS","1","",""],["cookie","CF_GDPR_COOKIE_CONSENT_VIEWED","1","",""],["cookieAndReload","CMSCookieLevel","0","",""],["cookieAndReload","CMSCookieLevel","1000","",""],["cookie","CONSENT","1","",""],["cookie","CONSENT","15","",""],["cookie","COOKIECONSENT","false","",""],["cookieAndReload","COOKIE_CONSENT","1","",""],["cookie","COOKIE_MARKETING","false","",""],["cookie","COOKIE_NOTIFICATION_V2","0","",""],["cookie","COOKIE_STATIC","false","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","mandatory","",""],["cookie","CookieConsent","true","",""],["cookieAndReload","CookieConsent","true","",""],["cookie","CookieConsentStatus","Allow","",""],["cookie","CookieNotification","1","",""],["cookie","CookiesAccepted","no","",""],["cookie","Cookies_Preferences","accepted","",""],["cookie","Cookies_Preferences_Analytics","declined","",""],["cookie","DmCookiesAccepted","true","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","HighLife-cookie-accept","true","",""],["cookieAndReload","IBKRcampus_functional_optIn","true","",""],["cookie","IBKRcampus_gdpr_optOut","true","",""],["cookie","IBKRcampus_mkting_optOut","true","",""],["cookie","NADevGDPRCookieConsent_portal_2","1","",""],["cookie","NL_COOKIE_KOMFORT","false","",""],["cookieAndReload","NL_COOKIE_MEMORY","true","",""],["cookie","NL_COOKIE_STATS","false","",""],["cookie","ONCOSURCOOK","2","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","PSCCookieConsent","false","",""],["cookie","PVH_COOKIES_GDPR","Accept","",""],["cookie","PVH_COOKIES_GDPR_ANALYTICS","Reject","",""],["cookie","PVH_COOKIES_GDPR_SOCIALMEDIA","Reject","",""],["cookie","S_COOKIES_ACCEPTED","true","",""],["cookie","UserCookieLevel","1","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_Analytics","0","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_Functional","0","",""],["cookie","VAA_ENSIGHTEN_PRIVACY_Marketing","0","",""],["cookie","__Secure-HO_Cookie_Consent_Declined","1","",""],["cookieAndReload","__carry_cookie_module","2","",""],["cookie","__cf_gdpr_accepted","false","",""],["cookie","__cookie_consent","false","",""],["cookie","__radicalMotorsport.ac","true","",""],["cookie","_aCan_analytical","0","",""],["cookie","_aGaB","1","",""],["cookie","_cDaB","1","",""],["cookie","_ca","false","",""],["cookieAndReload","_cb","1","",""],["cookie","_ck_decision","1","",""],["cookie","_cookies_v2","1","",""],["cookie","_ftu","false","",""],["cookie","_gdpr_playbalatro","1","",""],["cookie","_lst18","1","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_tms","1","",""],["cookie","_tv_cookie_choice","1","",""],["cookie","_tv_cookie_consent","y","",""],["cookie","accept-cookies","0","",""],["cookie","acceptCookie","1","",""],["cookie","acceptCookieOhotaktiv","1","",""],["cookie","acceptCookies","1","",""],["cookie","acceptCookies","true","",""],["cookie","accept_cookies","accepted","",""],["cookie","acceptadvertising","no","",""],["cookie","acceptanalytics","no","",""],["cookie","acceptcookies","1","",""],["cookie","accepted","1","",""],["cookie","accepted_cookie_policy","true","",""],["cookie","acceptfunctional","yes","",""],["cookie","advertising","false","",""],["cookie","ag_analytics_consent","declined","",""],["cookie","alertCookie","true","",""],["cookie","alert_cookie","1","",""],["cookie","allow-marketing-tracking","false","",""],["cookie","allow-statistical-tracking","false","",""],["cookie","allowCookies","true","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allow_cookie","false","",""],["cookie","allow_hiper_cookie","true","",""],["cookie","amcookie_allowed","1","",""],["cookie","amcookie_policy_restriction","allowed","",""],["cookie","analytics","false","",""],["cookie","appBannerPopUpRulesCookie","true","",""],["cookie","are_essential_consents_given","1","",""],["cookie","blukit_novo","true","",""],["cookie","br-lgpd-cookie-notice-agreement-v1","1","",""],["cookie","camra_experience_cookie_consent","1","",""],["cookie","cbChecked","true","",""],["cookie","cc-accepted","2","",""],["cookie","ck_dnt","1","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_paypal","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","closedCookieBanner","true","",""],["cookie","cmp_level","15","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","cmplz_rt_banner-status","dismissed","",""],["cookie","complianceCookie","accepted","",""],["cookie","complianceCookie","true","",""],["cookieAndReload","confirmed-cookies","1","",""],["cookie","consent","0","",""],["cookie","consent","denied","",""],["cookie","consent-cookies","1","",""],["cookie","consentAdvertising","false","",""],["cookie","consentAnalytics","false","",""],["cookie","consentBanner","closed","",""],["cookieAndReload","consentIsSetByUser","true","",""],["cookie","consentPersonalization","false","",""],["cookie","consentTracking","true","",""],["cookie","consentTrackingPopupCookie","true","",""],["cookie","consent__marketing","false","",""],["cookie","consent__necessary","false","",""],["cookie","consent__preferences","false","",""],["cookie","consent__statistics","false","",""],["cookie","consent_analytics_storage","denied","",""],["cookie","consent_essential","allow","",""],["cookie","consent_is_cleared_20230908","true","",""],["cookie","consent_is_set","true","",""],["cookie","consent_level","2","",""],["cookie","consent_updated","true","",""],["cookie","cookie-accepted","yes","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-consent","essential","",""],["cookie","cookie-consent","false","",""],["cookie","cookie-notice","true","",""],["cookieAndReload","cookie-notification","ACCEPTED","",""],["cookie","cookie-pref","rejected","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-preference","1","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieBar-cookies-accepted","true","",""],["cookieAndReload","cookieConsent","0","",""],["cookie","cookieConsent","accepted","",""],["cookie","cookieConsent","rejected","",""],["cookie","cookieConsent","true","",""],["cookie","cookieConsentDismissed","true","",""],["cookie","cookieConsentLevel","functional","",""],["cookie","cookieConsent_marketing","false","",""],["cookieAndReload","cookieConsent_required","true","",""],["cookie","cookieControl","true","",""],["cookie","cookieDeclined","1","",""],["cookie","cookieModal","false","",""],["cookie","cookieMold","true","",""],["cookie","cookiePolicy","true","",""],["cookie","cookiePreference","1","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookieTermsDismissed","true","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_analytics","false","",""],["cookie","cookie_consent","3","",""],["cookie","cookie_consent","denied","",""],["cookie","cookie_consent_analytics","false","",""],["cookie","cookie_consent_granted","true","",""],["cookie","cookie_consent_marketing","false","",""],["cookie","cookie_consent_user_accepted","true","",""],["cookie","cookie_preferences","Essential","",""],["cookie","cookie_read 1","","",""],["cookie","cookie_settings","1000","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","deny","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookiehinweis","2","",""],["cookie","cookiepolicyinfo_new","true","",""],["cookie","cookiepref","1","",""],["cookie","cookies-accept","1","",""],["cookieAndReload","cookies-accepted","true","",""],["cookie","cookies-allowance","true","",""],["cookieAndReload","cookies-essential","true","",""],["cookieAndReload","cookies-notice","1","",""],["cookie","cookies.consent","false","",""],["cookie","cookiesAccepted","true","",""],["cookie","cookiesConsent","false","",""],["cookie","cookiesConsent","true","",""],["cookie","cookiesOk","true","",""],["cookie","cookies_accepted","0","",""],["cookieAndReload","cookies_aceptadas","true","",""],["cookie","cookies_config","deny","",""],["cookieAndReload","cookies_confirmed","1","",""],["cookie","cookies_consented","yes","",""],["cookie","cookiesetting","off","",""],["cookieAndReload","cookiewarning","1","",""],["cookie","cookiewarning","Y","",""],["cookie","cuvva.app.website.cookie-policy.consent","1","",""],["cookieAndReload","decline","true","",""],["cookie","disclaimer-overlay","true","",""],["cookieAndReload","eRecruiterCookieConsent","false","",""],["cookieAndReload","epCookieConsent","0","",""],["cookieAndReload","essentiell","1","",""],["cookie","euCookieNotify","agree","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fv.cookies_accepted","dismissed","",""],["cookie","ga_consent","false","",""],["cookie","gatsby-gdpr-google-tagmanager","false","",""],["cookie","gdpr","0","",""],["cookie","gdpr","1","",""],["cookie","gdpr","accepted","",""],["cookie","gdpr-banner","1","",""],["cookieAndReload","gdpr-consent","1","",""],["cookie","gdprPGA","true","",""],["cookie","gdrp_popup_showed","1","",""],["cookie","googleConsent","1","",""],["cookie","googlemaps","1","",""],["cookie","gvCookieConsentAccept","1","","reload"],["cookie","has-agreed-to-cookies","false","",""],["cookieAndReload","has-declined-cookies","true","",""],["cookie","hasSeenCookiePopUp","yes","",""],["cookie","hide-gdpr-bar","true","",""],["cookieAndReload","hideCookieNotification","true","",""],["cookie","iccb_init","1","",""],["cookie","is_gdpr","1","",""],["cookie","is_personalized_content_consent_given","1","",""],["cookie","jovem-nerd-cookie-consent","false","",""],["cookie","kt_tcookie","1","",""],["cookie","lgpd-paulus-accepted-paulusloja","true","",""],["cookie","lgpd-paulus-first-view-paulusloja","true","",""],["cookie","lgpdConsent","true","",""],["cookie","localConsent","false","",""],["cookie","mCs-chk","1","",""],["cookieAndReload","mal_consent_gdpr_analytical","f","",""],["cookie","mal_consent_gdpr_personalization","f","",""],["cookie","mal_consent_gdpr_remarketing","f","",""],["cookie","marketing","false","",""],["cookie","marketingCookies","false","",""],["cookie","nc","1","",""],["cookie","notice_preferences","2","",""],["cookie","obligatory","true","",""],["cookie","ocn_accepted","true","",""],["cookieAndReload","opc_webapp_cookiesaccepted_be264d3fecc64041f12c2afcba82edc0","1","",""],["cookie","optionalCookiePolicy","accept","",""],["cookie","ownit_cookie_data_permissions","1","",""],["cookie","pelm_consent","1","",""],["cookie","pelm_cstate","1","",""],["cookie","personalization_consent","denied","",""],["cookieAndReload","phpbb3_gc8h1_ca","1","",""],["cookie","politica_cookies_rgpd","0","",""],["cookie","privacy-notice-responded","0","",""],["cookie","privacy-policy-2023","accept","",""],["cookie","privacyExpiration","1","",""],["cookie","privacySettings","1","",""],["cookie","privacy_comodidade","false","",""],["cookie","privacy_marketing","false","",""],["cookie","privacy_mv","1","",""],["cookie","promptCookies","1","",""],["cookie","pum-1182","true","",""],["cookie","pum-9213","true","",""],["cookie","rc_given_consent_closed","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rta_terms_accepted","true","",""],["cookie","sa_enable","off","",""],["cookie","sat_track","false","",""],["cookie","sc-privacy-settings","true","",""],["cookieAndReload","sf-tracking-consent","true","",""],["cookie","show_cookies_banner","false","",""],["cookie","show_gdpr_cookie_message_388801234_cz","no","",""],["cookieAndReload","site_cookie_info","2","",""],["cookie","slc_vitrine_cookies-date-submitted","1","",""],["cookie","slc_vitrine_cookies_analytics","0","",""],["cookie","slc_vitrine_cookies_recaptcha","1","",""],["cookie","slc_vitrine_cookies_youtube","1","",""],["cookie","splash_Page_Accepted","true","",""],["cookie","stagewise-cookie-consent","denied","",""],["cookie","standard_gdpr_consent","true","",""],["cookie","stat_cookies_accepted","0","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","taunton_user_consent_advertising","false","",""],["cookie","taunton_user_consent_analytics","false","",""],["cookie","taunton_user_consent_submitted","true","",""],["cookie","termos-aceitos","ok","",""],["cookie","terms_conditions_web","true","",""],["cookieAndReload","tibber_cc_essential","approved","",""],["cookie","tracking_cookie","1","",""],["cookie","ud_accept_analytical_cookies","no","",""],["cookie","ud_accept_marketing_cookies","no","",""],["cookie","user_accepted_cookies","1","",""],["cookie","user_accepts_cookies","true","",""],["cookie","user_cookie_consent","1","",""],["cookie","varmafi_mandatory","true","",""],["cookie","veeqo_consent","granted","",""],["cookie","visual_cookies_accepted","0","",""],["cookie","web-cookies","2","",""],["cookie","wow-modal-id-1","yes","",""],["cookie","wpca_consent","1","",""],["cookie","wpl_viewed_cookie","no","",""],["cookie","ws-cookie-Marketing","false","",""],["cookie","ws-cookie-Techniques","true","",""],["cookie","youtube","1","",""],["cookie","zoommer-cookie_agreed","true","",""],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-functional","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-markkinointi","no","",""],["cookie","cookielawinfo-checkbox-tilastointi","no","",""],["local","201805-policy|accepted","1"],["local","COOKIE_CHECK","false"],["local","COOKIE_CONSENT","1"],["local","LGPDconsent","1"],["local","Pechinchou:CookiesModal","true"],["local","PrivacyPolicy[][core]","forbidden"],["local","PrivacyPolicy[][maps]","forbidden"],["local","PrivacyPolicy[][readSpeaker]","forbidden"],["local","PrivacyPolicy[][videos]","forever"],["local","ROCUMENTS.cookieConsent","true"],["local","StorageMartCookiesPolicySeen","true"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","accept_all_cookies","false"],["local","acceptedCookies","false"],["local","adsAccepted","false"],["local","amCookieBarFirstShow","1"],["local","analytics","false"],["local","analyticsAccepted","false"],["local","analytics_gdpr_accept","yes"],["local","app_gdpr_consent","1"],["local","areCookiesAccepted","true"],["local","c","false"],["local","c15t","1"],["local","canada-cookie-acknowledge","1"],["local","cb-accept-cookie","true"],["local","consentManager_shown","true"],["local","consent_accepted","true"],["local","consent_necessary","true"],["local","consent_performance","false"],["local","cookie","true"],["local","cookie-accepted","false"],["local","cookie-closed","true"],["local","cookie-consent","\"denied\""],["local","cookie-consent","1"],["local","cookie-consent","declined"],["local","cookie-consent","necessary"],["local","cookie-consent","true"],["local","cookie-permission","false"],["local","cookieAllowed","false"],["local","cookieClosed","true"],["local","cookieConsent","accepted"],["local","cookieConsent","denied"],["local","cookieConsent","true"],["local","cookiePolicyAccepted","yes"],["local","cookie_accepted","true"],["local","cookie_consent","accepted"],["local","cookie_consent","declined"],["local","cookie_consent","false"],["local","cookie_consent","granted"],["local","cookie_consent","no"],["local","cookie_usage_acknowledged_2","1"],["local","cookie_usage_acknowledged_2","true"],["local","cookieinfo","1"],["local","cookies","1"],["local","cookies-preference","1"],["local","cookies-toast-shown","true"],["local","cookiesAccepted","true"],["local","cookiesAccepted","yes"],["local","cookies_policy_acceptance","denied"],["local","cvcConsentGiven","true"],["local","dataConsentChoice","declined"],["local","dnt","1"],["local","dnt_a","1"],["local","fb-cookies-accepted","false"],["local","framerCookiesDismissed","true"],["local","hasConsent","false"],["local","ignore_cookie_warn","true"],["local","isCookies","1"],["local","lgpd-agree","1"],["local","lgpd_consent","true"],["local","of_cookies_consent","YES"],["local","of_cookiewall_banner_seen","YES"],["local","open_modal_update_policy","1"],["local","otherCookie","true"],["local","pcClosedOnce","true"],["local","privacy.com.br","accepted"],["local","rgpd.consent","1"],["local","room-welcome-ack-v1","1"],["local","rudderstack_cookie_consent","true"],["local","saveCookie","true"],["local","show_consent_modal","1"],["local","show_cookies_popup","false"],["local","store-cookie-consent","accepted"],["local","user_consents","[]"],["local","youtube_gdpr_accept","yes"],["local","z_cookie_consent","true"],["session","ACCEPT_LGPD","true"],["session","DS_COOKIENOTIFY_CLOSED","true"],["stopScript","document.createElement","admiral"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","mrm_gdpr","1","",""],["cookie","necessary_consent","accepted","",""],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","Cookie_Category_analytics_2","false","",""],["cookie","Cookie_Category_save_2","true","",""],["cookie","Cookie_Category_system_1","true","",""],["cookie","my-love-my-life-aut-cookie-categories","essential","",""],["cookie","rmbb-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-se_cookies_consent_allowlist","0","",""],["cookie","cookie_consent_v2_0_functional_third_party","1","",""],["cookie","cookie_consent_v2_0_marketing_third_party","0","",""],["cookie","cookie_consent_v2_0_required","1","",""],["removeClass","show--consent","body","stay"],["stopListener","/^(?:click|scroll|keydown|touchstart|mouseenter)$/","cookie.get"],["set","useGDPR","false"],["cookieAndReload","dar_ca","true","",""],["cookie","township_tooltip","true","",""],["cookie","cookie-notification","ACCEPTED","",""],["set","Didomi","noopFunc"],["removeClass","gcs-cc-lock","html","stay"],["cookie","Consent","0","",""],["cookie","dsgvo","1","",""],["cookie","gaconsent","true","",""],["cookieAndReload","CA_DT_V2","0","",""],["cookie","CA_DT_V3","0","",""],["set","realCookieBanner","undefined"],["cookie","advertisement","deny","",""],["cookie","functional_cookies","allow","",""],["cookie","marketing_cookies","deny","",""],["cookie","statistic_cookies","deny","",""],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["set","tcfAllowUseCookies","true"],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_Advertising","0","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_Experience","0","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_MODAL_LOADED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_MODAL_VIEWED","1","",""],["cookie","TESCOBANK_ENSIGHTEN_PRIVACY_Measurement","0","",""],["cookie","viewed_cookie_policy","yes","",""],["local","cookieConsent","necessary"],["cookie","tincx_cookie_notice_accepted","true","",""],["cookie","CookieConsent","{stamp:%27BvqlZ34xqOpzSOaxY1VgwOy5CZ1lfC4Xs2JNiDqz9M4rNuyyAY56Jg==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1%2Cutc:1697932000537}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27fbbiPQWa8SRQm47Ge8hRVOAPAgw2jXlG8o/+hp1euVVi1qtFQj1O3w==%27%2Cnecessary:true%2Cpreferences:true%2Cstatistics:true%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:4}","1year"],["cookie","swapcard-cookie-consent","%7B%22accepted%22%3Afalse%7D"],["local","acceptConsent","{\"acceptAnalysis\":false,\"acceptMarketing\":false,\"showCookie\":1}"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["cookie","gsbbanner","closed"],["cookie","consent","%7B%22functional%22%3A%7B%22consent%22%3Atrue%7D%2C%22analytical%22%3A%7B%22consent%22%3Afalse%7D%2C%22personalization%22%3A%7B%22consent%22%3Afalse%7D%2C%22geolocation%22%3A%7B%22consent%22%3Afalse%7D%2C%22ads%22%3A%7B%22consent%22%3Afalse%7D%7D"],["cookie","server_consent","%7B%22functional%22%3A%7B%22consent%22%3Atrue%7D%2C%22analytical%22%3A%7B%22consent%22%3Afalse%7D%2C%22personalization%22%3A%7B%22consent%22%3Afalse%7D%2C%22geolocation%22%3A%7B%22consent%22%3Afalse%7D%2C%22ads%22%3A%7B%22consent%22%3Afalse%7D%7D"],["cookie","server_addtl_consent","1~"],["cookie","USE_COOKIE_CONSENT_STATE","{%22necessary%22:true}"],["local","sddan:cmp","{\"tc\":\"CQdF08AQdF08ABcAKCENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA\",\"lp\":$now$}"],["cookie","euconsent-v2","CQdF08AQdF08ABcAKBENCLFgAAAAAEPgAAqIJNQAASagZgALgAcAB4AFQALgAcABAACQAFQAMoAaABqADwAJkAXABdADEAGgAN4AfAA_ACEgEQARIAw4BlAGWANEAc8A-wD9AIQARQAiwBGICOAI6ASYAq4BcwC8gGKANEAa8A2gB_wEegJiATSAocBTQC1AFzALzAYsAyQBpoDkwAA"],["click",[".qc-cmp2-banner-buttons > button[mode=\"secondary\"]"]],["click",["button#reject-all-btn"],"","1000"],["cookie","TVPtcs22","CQDpp0AQDpp0AFfADAENBCFgAAAAAAAAAB5YAAAUvAJMNCogDLIkJCDQMIIEAKgrCAigQAAAAkDRAQAmDAp2BgEusJEAIAUAAwQAgABRkACAAASABCIAIACgQAAQCBQABgAQDAQAMDAAGACwEAgABAdAhTAggUCwASMyIhTAhCASCAlsqEEgCBBXCEIs8CCAREwUAAAJABWAAICwWBxJICViQQJcQbQAAEACAQQAVCKTswBBAGbLUXiybRlaQFo-YLntMAwAAAAA.YAAAAAAABYAAAAAA"],["cookie","TVPtcs22ver","66","",""],["click",["button.denyAll"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","userConsent","%7B%22marketing%22%3Afalse%2C%22version%22%3A%225%22%7D","","","domain","xing.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","cookieOptions","{\"analitics\":false,\"marketing\":false}"],["cookieAndReload","cookieVer","1","",""],["cookie","cookieconsent_status","accept_selected"],["cookie","cookieconsent_preferences_disabled","functionality,analytics,marketing"],["cookie","eduskunta_cookie_consent","cookie-consent_rejected","5259487"],["local","Cookies","{\"googleAnalytics\":false,\"facebookPixel\":false,\"tikTokPixel\":false,\"googleConversionTag\":false}"],["cookie","euconsent-v2","CQULowAQULowAAHABBENBxFgAAAAAAAAAAiQAAAAAACkoAMAAQWrKQAYAAgtWOgAwABBashABgACC1YSADAAEFqw.YAAAAAAAAAAA","1year","","domain","filehippo.jp"],["click",["button#CybotCookiebotDialogBodyButtonDecline"]],["cookie","website_cookies_bar","{\"required\": true, \"optional\": false}","1year"],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["cookie","cookie-consent","{\"categories\":[\"analytics\"],\"level\":[\"analytics\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false,\"consent_date\":\"$currentISODate$\",\"consent_uuid\":\"738928d9-c950-46d2-a732-700c986cf81a\",\"last_consent_update\":\"$currentISODate$\"}","1year"],["cookie","cookiebar","CookieDisallowed"],["local","gtmCookieAccept","{\"value\":true}"],["local","gtmCookieAdvertisingAccept","{\"value\":false}"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["click",["#didomi-notice-disagree-button"]],["click",[".b-cookie button[data-cookie-reject]"],"","500"],["click",["button[aria-label=\"Reject All\"]"],"","1000"],["local","mage_consent","{\"timestamp\":$now$,\"data\":{\"functional\":true,\"marketing\":false}}"],["click",["div[aria-labelledby=\"modal-title-cookieDisclaimerModal\"] button[class*=\"SecondaryButton\"]"]],["cookie","cookie-preferences","eyJ2ZXJzaW9uIjoiMjAyNTA1MDciLCJmdW5jdGlvbmFsIjp7ImNhIjp0cnVlfSwiYW5hbHl0aWNhbCI6eyJhdyI6ZmFsc2UsImNlIjpmYWxzZSwiZGQiOmZhbHNlLCJnYSI6ZmFsc2UsIm9wIjpmYWxzZSwidHAiOmZhbHNlfSwibWFya2V0aW5nIjp7ImZiIjpmYWxzZSwiZ21wIjpmYWxzZSwiaW4iOmZhbHNlLCJqcyI6ZmFsc2UsImtrIjpmYWxzZSwibGkiOmZhbHNlLCJtYSI6ZmFsc2UsInJkIjpmYWxzZSwic2MiOmZhbHNlLCJzdCI6ZmFsc2UsInR0IjpmYWxzZX19","","","reload","1"],["click",["#onetrust-consent-sdk button.ot-pc-refuse-all-handler"]],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["cookie","copol_www_thomas-krenn_com_optin_categories","%5B%22essential%22%5D","","","domain",".www.thomas-krenn.com"],["local","DM_prefs","{\"cookie_hint\":true,\"accept_cookies\":false,\"_childs\":[],\"_type\":1}"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["button[id=\"rejectAll\"]"],"","1000"],["cookie","cookiefirst-consent","%7B%22cookiefirst%22%3Atrue%2C%22google_analytics%22%3Atrue%2C%22google_tag_manager%22%3Atrue%2C%22linkedin_ads%22%3Afalse%2C%22hubspot%22%3Atrue%2C%22twitter%22%3Afalse%2C%22active-campaign%22%3Atrue%2C%22email-marketing%22%3Atrue%2C%22bing_ads%22%3Afalse%2C%22type%22%3A%22granular%22%7D"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonAccept"]],["cookie","cookieconsent_dismissed","1%7C%7C1%7C%7Crt2d2f69if8tq2hiq7dmjejrd2","1year","","reload","1"],["cookie","cookie-preferences","{\"performance\":false,\"marketing\":false,\"functionality\":true,\"social\":true,\"essential\":true}"],["cookie","hp__gdpr_consent","!demographics=false!googletagmanager=false!facebook=true!twitter=true!instagram=true!youtube=true!optimize=false!helphero=false!fbpixel=false!iterable=false!kayakWidget=false!vimeo=true!lastminute=false!apple=true!google=true!hotjar=false!getYourGuide=false!gad=false","1year","","reload","1"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["button.minimal"],"","1000"],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["cookie","cookies_accept","local,third"],["cookie","nero_consents","%7B%22analytics%22%3Afalse%2C%22targeting%22%3Afalse%7D"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0"],["cookie","dsm-cookie-preferences","{%221%22:true%2C%222%22:true}"],["click",["button.glue-cookie-notification-bar__reject"],"","1000"],["cookie","CookieConsentLevel","functional_analytics"],["cookieAndReload","CookieNotificationSeen","1","",""],["cookie","CookieChoicesApr2021","%7B%22functionality%22%3Afalse%2C%22anonymousMeasurement%22%3Afalse%2C%22performance%22%3Afalse%2C%22advertising%22%3Afalse%7D"],["local","COOKIE_CONSENT","\"TECHNICAL_SELECTED\""],["cookie","aok_cookie_settings","{\"functional\":{\"key\":\"functional\",\"name\":\"Funktionale Cookies\",\"required\":true,\"approved\":true},\"comfort\":{\"key\":\"comfort\",\"name\":\"Komfort-Cookies\",\"required\":false,\"approved\":false},\"tracking\":{\"key\":\"tracking\",\"name\":\"Marketing-Cookies\",\"required\":false,\"approved\":false}}"],["cookie","user_cookie_settings","WyJwcC1mdW5jdGlvbmFsIl0=","","","reload","1"],["cookie","BCP","AD=0&AL=0&SM=0","1year"],["local","CookiesConsent","{\"necessary\":true,\"functional\":true}"],["local","aw-thirds","{\"mode\":\"forced-choice\",\"google_analytics\":\"deny\",\"google_tag_manager\":\"deny\",\"facebook_pixel\":\"deny\",\"linkedin\":\"deny\",\"youtube\":\"allow\",\"google_maps\":\"allow\"}"],["cookie","cookie-consent-settings","{\"necessary\":true,\"statistics\":false,\"marketing\":false,\"personalization\":true}"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","consentPreferences","{\"timestamp\":\"1\",\"version\":1,\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","TC_PRIVACY","1%40032%7C1%7C4525%40%402%401713310882911%2C1713310882911%2C1747006882911%40"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-accept-all-button\"]"],"","1000"],["click",[".as-oil__close-banner"],"","1000"],["cookie","consentUUID","61ee8c80-7b19-45aa-a06d-7288610e46ed_34_38"],["cookie","consentUUID","c6ff7694-6696-4ff0-8b31-313cfe867877_34_38"],["cookie","consentUUID","b35fa5cf-67b5-4b59-a089-5e34f820f649_34"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["cookie","__Secure-HO_Cookie_Consent_Declined","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1","","","domain","www.redbullracing.com"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","www.redbullracing.com"],["click",["#didomi-notice-agree-button"],"","1000"],["cookie","cookie_consent_202401","{\"sentry\":false,\"braze\":false,\"userpilot\":false,\"googleAnalytics\":false,\"amplitude\":false,\"hotjar\":false,\"facebookPixel\":false,\"googleAds\":false,\"kwanko\":false}"],["click",["button[data-testid=\"granular-banner-button-decline-all\"]"],"","1000"],["cookie","consentData","sn"],["cookie","acceptanceData","{\"defined\":true,\"required\":true,\"statistics\":false,\"marketing\":false,\"partners\":false}"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","GDPR_CONSENT","ACCEPT_NECESSARY"],["cookie","klaro","{\"principal\":true,\"googleanalytics\":false,\"youtube\":false}"],["click",["button.deny-btn"],"","1000"],["click",["button#consent_wall_optin"]],["cookie","CONSENTMGR","c1:0%7Cc10:0%7Cc11:0%7Cc12:0%7Cc13:0%7Cc14:0%7Cc15:0%7Cc2:0%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:0%7Cc7:0%7Cc8:1%7Cc9:0%7Cconsent:true%7Cts:$now$","","","domain","1und1.de"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["button.fc-primary-button"],"","1000"],["click",["a.cmptxt_btn_no"],"","1000"],["cookie","cookieConsent","%5B%7B%22name%22%3A%22essenziell%22%2C%22value%22%3A%22on%22%7D%2C%7B%22name%22%3A%22komfort%22%2C%22value%22%3A%22on%22%7D%2C%7B%22name%22%3A%22statistik%22%2C%22value%22%3A%22off%22%7D%2C%7B%22name%22%3A%22speichern%22%2C%22value%22%3A%22on%22%7D%5D"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","accept","20240307"],["cookie","preference","\"necessary,preferences\""],["click",["#notice button[title^=\"ACCEPT\"i]"],"","1000"],["click",["#notice button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["cookie","gdpr-consent","eyJnZHByQ29uc2VudCI6dHJ1ZSwiYWNjZXB0QW5hbHl0aWNzIjpmYWxzZX0%3D.2E%2Fad7KO%2BBCTIdGO5NrEBzs4AewsGSs%2BOSs7w88rg7o","","","reload","1"],["click",["button[title=\"Agree\"]"],"","1500"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","BRENGER_CM","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\"}"],["cookie","CookieConsent","{\"necessary\":1,\"statistics\":0,\"marketing\":0}","","","reload","1"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["local","cookieConsent","{\"optional\":[{\"id\":\"google\",\"accepted\":false}]}"],["click",["button[data-cookiefirst-action=\"accept\"]"],"","1000"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button#ensRejectAll"],"","1500"],["click",["button.btn.customize"],"","800"],["click",["button.confirm-button"],"","1200"],["click",["button.reject-btn"],"","1000"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","cookie_accepted","{\"security\":true}"],["cookie","consent_functional","DENY","",""],["cookie","consent_marketing","DENY","",""],["cookie","consent_technical","ALLOW","",""],["cookie","consent_version","2.8"],["click",["button[data-type=\"nothing\"]"],"","1000"],["cookie","OESP_LGPD_ACEITE","VERDADEIRO"],["cookie","cookie-agreed-version","1.0.0"],["cookie","consent","%7B%22analytics%22%3Afalse%2C%22marketing%22%3Afalse%2C%22functional%22%3Atrue%7D"],["click",["button#button-accept-necessary"],"","1500"],["click",["button[onclick=\"SelectNone()\"]"],"","1000"],["click",["button[onclick=\"confirmAll('theme-showcase')\"]"],"","1000"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button[data-analytics-cms-event-name=\"cookies.button.alleen-noodzakelijk\"]"],"","2600"],["click",["a[data-form=\".eprivacy_optin_decline\"]"],"","1000"],["cookie","cookie_consent","{\"marketing\":false,\"functional\":true,\"statistical\":false}"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","fd_m_c_c_a_t","%22accept_only_necessary%22"],["click",[".cookie-text > .large-btn"],"","1000"],["click",[".l-cookies-notice .btn-wrapper button[data-name=\"accept-all-cookies\"]"],"","1000"],["cookie","polityka-prywatnosci-b4utxgfk","on_init","","","reload","1"],["cookie","privacy_settings","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\"}"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["button[onclick=\"wsSetAcceptedCookies(this);\"]"],"","1000"],["click",["button[title=\"Concordar\"]"],"","1000"],["cookie","rodoCookieSettings","[{\"purpose\":\"required\",\"value\":true},{\"purpose\":\"youtube\",\"value\":true},{\"purpose\":\"ga\",\"value\":false},{\"purpose\":\"fbpixel\",\"value\":false},{\"purpose\":\"gads\",\"value\":false},{\"purpose\":\"matomo\",\"value\":false}]"],["click",["div#consent_prompt_decline_submit"],"","1000"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["click",["button.env-button--primary"],"","1000"],["click",["button#js-ssmp-clrButtonLabel"],"","1000"],["click",[".modal.in .modal-dialog .modal-content .modal-footer button#saveGDPR"],"","2000"],["cookie","consent","false"],["cookie","cookieprefs","{\"func\":false,\"perf\":false,\"trgt\":false,\"thrd\":false}"],["click",["button[aria-label=\"Continuer sans accepter\"]"],"","1000"],["cookie","cookieyes-consent","consentid:1,consent:no,action:yes,necessary:yes,functional:no,analytics:no,performance:no,advertisement:no,other:no"],["cookie","gdprconsent","{basic:true,useful:false,analytics:false,marketing:false}"],["cookie","cookiesConsent","{\"marketing\":false,\"analytic\":false,\"preferences\":false}","","","reload","1"],["cookie","cookiesjsr","{\"functional\":true,\"recaptcha\":true,\"video\":true}"],["cookie","klaro","{\"default\":true,\"privacy\":true,\"youtube\":true,\"vimeo\":true,\"trusted_shops\":false,\"google_analytics\":false,\"facebook\":false,\"hotjar\":false,\"awin\":false,\"ads\":false,\"sentry\":false}"],["click",["button#c-s-bn"],"","1000"],["click",["button.cc-btn.save"],"","1000"],["click",["button[aria-label=\"Accept all\"]"],"","1000"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","allowedCookies","technical"],["cookie","cookie_consent_consent","gived"],["cookie","melindres_options","{\"required\":true,\"analytics\":false,\"advertising\":false}"],["click",["a.cc-deny"],"","1000"],["click",["button.orejime-Modal-saveButton"],"","1000"],["click",["a[data-tst=\"reject-additional\"]"],"","1000"],["click",["a[data-button-action=\"essential\"]"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","CookieChoicesApr2021","{\"functionality\":false,\"anonymousMeasurement\":false,\"performance\":false,\"advertising\":false}"],["click",["button.cookiebanner__buttons__deny"],"","1000"],["cookie","cb-enabled","declined"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["local","collage_public/web/CookieSettings","{\"lastModified\":1,\"functional\":false,\"analytics\":false,\"targeting\":null}"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["click",["[aria-label=\"allow cookies\"]"],"","1000"],["cookieAndReload","iabbb_cookies_preferences_set","true","",""],["cookie","iabbb_cookies_policy","%7B%22necessary%22%3Atrue%2C%22functional%22%3Afalse%2C%22performance%22%3Afalse%2C%22marketing%22%3Afalse%7D","","","domain",".bbb.org"],["click",["button[data-component-name=\"reject\"]"],"","1000"],["click",["button.fides-reject-all-button"],"","1000"],["cookie","cookie-agreed-categories","[\"mandatory\"]"],["click",[".is-open .o-cookie__overlay .o-cookie__container .o-cookie__actions .is-space-between button[data-action=\"save\"]"],"","1000"],["cookie","gdpr2","base"],["local","consentMode","{\"functionality_storage\":\"denied\",\"security_storage\":\"denied\",\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"preferences_storage\":\"denied\"}"],["cookie","Consent_status","!youtube=true!matomo=false!tarteaucitron=true"],["cookie","cookieConsent","{\"preferences\":false,\"analytics\":false,\"marketing\":false}"],["local","cookieMonster","war schon da"],["click",["button.p-button.p-privacy-settings__accept-selected-button"],"","2500"],["click",["button.cn-decline"],"","1000"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",["button.accept-all"]],["cookie","cookieControlPrefs","[\"maps\"]"],["click",["div.tvp-covl__ab"],"","1000"],["click",["span.decline"],"","1500"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["click",["a.cookie-essentials"],"","1800"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["cookie","configuracion_cookies","true|false"],["click",["button#declineButton"],"","1000"],["click",["a.fs-cc-banner_button-2"],"","1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["click",["button#consent_wall_optout"],"","1000"],["cookie","ols_cookieconsent","disagree"],["cookie","cookie-agreed-categories","[\"technical_cookies\"]"],["cookie","COOKIE_PREF","ANL_0|PSN_0|PRTN_0"],["cookie","accepted_optional_cookies","statistics:0|marketing:0","","","reload","1"],["click",["a[aria-label=\"deny cookies\"]"],"","1000"],["cookie","tmp_eu_cookie_consent","{\"strictly_cookie\":\"1\"}","","","reload","1"],["click",["itau-cookie-consent-banner >>> button#itau-cookie-consent-banner-reject-cookies-btn"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["button.modal-cookie-consent-btn-reject"],"","1000"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["button.consent_agree_essential"],"","1000"],["click",["button.tarteaucitronDeny"],"","1800"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["cookie","neoCookieConsent","{\"functionality_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"denied\"}"],["cookie","popup-cookie-alertca","viewed"],["click",["button#gdpr_consent_accept_essential_btn"],"","1000"],["cookie","cookie-consent","{\"functional\":true,\"analytics\":false,\"marketing\":false}","","","reload","1"],["click",["button#denyallcookie-btn"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["cookie","RBXcb","RBXViralAcquisition=false&RBXSource=false&GoogleAnalytics=false"],["local","cookieConsent","{\"preferences\":{\"technical\":true},\"timestamp\":1}"],["click",["button[onclick*=\"setTimeout(Didomi.setUserAgreeToAll"],"0);\"]","","1800"],["click",["button#axeptio_btn_dismiss"],"","1000"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["click",["a.aanvaarden.green.active"],"","1000"],["cookie","mycookies_v2","{\"statistik\":false}"],["local","ntd_storage_prefer","ntd-gdpr-basic"],["click",["span.cookie-overlay__modal__footer__decline"],"","1000"],["click",["button[onclick=\"setCOOKIENOTIFYOK()\"]"],"","1000"],["click",["button#privacy_pref_optout"],"","1000"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",["._brlbs-refuse-btn > ._brlbs-cursor._brlbs-btn"],"","1000"],["click",["button#cookie-banner-agree-all"],"","1000"],["click",["#redesignCmpWrapper > div > div > a[href^=\"https://cadenaser.com/\"]"]],["click",["a.gdpr-cookie-notice-nav-item-decline"],"","1000"],["cookie","cookie-consent-settings","{\"tracking\":false,\"marketing\":false}"],["click",[".show .modal-dialog .modal-content .modal-footer .s-cookie-transparency__btn-accept-all-and-close"],"","1000"],["click",["a[data-gtm-action=\"accept-all\"]"],"","1000"],["cookie","crgpd","UUID=1;CUSTOM_USER_ID=;USER_HAS_MADE_CHOICE=true;ANALYTICS_COOKIES=false;FUNCTIONAL_COOKIES=false;ADVERTISING_COOKIES=false"],["cookie","eupubconsent-v2","CQQt_NAQQt_NAAcABBENBnFgAAAAAAAAABpYJQMB3CJ8BSFDYSZ1IIskaIUXwRABxkQhAgLBAwABiBKAOIQAkCAgAABANCACAAIAMHBAAAFADIAAAAAAIAgAIAAMIAAQAABIIABAAAAAAAAQCAgAAABAAQAQgmAEAAcAgAAlgAIoAFAAAABCAACBAAAAEAAFAAEAAAAAAAAAAAAIICwABQAAjAAAAAAAABgQAAAAAAAEAAABoQAIAA4ATgD9wIVhIEQACwAKgAcAA8ACAAGQANAAeABMACkAFUAN4AegA_ACEAEcAJoAYYAygBzgDuAH6AP8AkoBfQEiAJ2AUOAtgBeYDLgGxgQYAheKgBABMAEcMgBABMAEcOADQAOAA8ANAAjgCEAP3AhWOgSAALAAqABwAEAAMgAaAA8ACYAFIAKoAYgA3gB6AD8AJoATgAwwBlADRAHOAO4AfoA_wCLAEdAJKAiwBF4CRAE7AKHAWwAvMBlgDLgIMEAAYADwA0AQrIQDgAFgBMACqAGIAN4AegBHADnAHcAP8AvoCFgEWAQYJAAwB3AMsAfuSgHgALAA4ADwAJgAUgAqgBiAEcAhYBFgCLwEiALYAXmBBgoAJAEcAJwAdwB_wFSAKyAfuBCsCF5SA-AAsACoAHAAQAAyABoADwAJgAUgAqgBiAD8AMoAaIA5wB-gEWAI6ASUAuoB7QELAIvASIAnYBQ4C2AF5gMsAZcBBgsAYAAeABkAFQAQgAkABsAEcAKQAdwBRQCmgF2AMIAZwA04B1QD2gIFAQsAtgBj4DYwICgQwA.YAAAAAAAAAAA","","","domain",".max.com","reload","1"],["cookie","bt_privacy_consent","Agreed_Necessary"],["local","consent_preferences","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["local","cookieConsents","{\"required\":true,\"linkedin\":true,\"googleAnalytics\":false,\"googleAdsense\":false,\"facebook\":false,\"comfort\":false,\"personalization\":false}"],["cookie","Oru-accept-cookies","oru-denied","","","reload","1"],["local","hasConsented","{\"hasConsented\":true,\"timestamp\":1}"],["cookieAndReload","cookieconsent_status","allow","",""],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["pie-cookie-banner >>> [data-test-id=\"actions-manage-prefs\"]","pie-cookie-banner >>> #functional >>> .c-switch-input","pie-cookie-banner >>> pie-modal >>> pie-button >>> button[type=\"submit\"]"],"","1000"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["stopListener","click","/isTrusted.*stopImmediatePropagation/"],["click",["body > div[id] >>> #pg-modal #pg-accept-btn"]],["cookie","fs-cc","%257B%2522id%2522%253A%2522WsCwWq4mY23eR7nPDUKlP%2522%252C%2522consents%2522%253A%257B%2522analytics%2522%253Afalse%252C%2522essential%2522%253Atrue%252C%2522marketing%2522%253Afalse%252C%2522personalization%2522%253Atrue%252C%2522uncategorized%2522%253Afalse%257D%257D","1year"],["cookie","cookieConsent","{\"session\":false,\"persistent\":false,\"preference\":false}"],["local","consentStateKey1","{\"necessary\":true,\"analytics\":false,\"preferences\":false,\"marketing\":false}"],["cookie","saved_cmp_consent_v1","1801278498090","","","domain",".transfernow.net"],["cookie","saved_cmp_vendors_v1","{%22paramAnalytics%22:false%2C%22paramCrisp%22:false%2C%22paramHotjar%22:false%2C%22paramAds%22:false%2C%22paramAdv%22:false}","","","domain",".transfernow.net"],["cookie","consentMode","{\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\"}"],["cookie","daad_cookie_consent","{\"availableCookies\":[\"google-analytics\",\"daad-chatbot\",\"sticky-alert\",\"third-party\",\"session\",\"daad-cookie-consent\"],\"acceptedCookies\":[\"daad-chatbot\",\"sticky-alert\",\"third-party\",\"session\",\"daad-cookie-consent\"],\"lastUpdated\":1}","","","reload","1"],["click",["button[data-hook=\"consent-banner-decline-all-button\""]],["cookie","consentMode","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\",\"security_storage\":\"granted\"}"],["cookie","cookie_consent","%7B%22functionality_storage%22%3Atrue%2C%22statistics_storage%22%3Afalse%2C%22ad_storage%22%3Afalse%7D","1year","","reload","1"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["local","state/privacy/familyModeCookieConsentShown","{\"time\":$now$,\"value\":\"true\"}"],["local","state/privacy/pokiAnalytics","{\"time\":$now$,\"value\":\"false\"}"],["cookie","starter-cookie-data","hasAckowledged"],["cookie","validCookies","general"],["local","cookieConsent_1004","{\"essential\":true,\"analytics\":false,\"timestamp\":\"$currentISODate$\"}"],["local","cookie_consent","{\"necessary\":true,\"analytics\":false,\"marketing\":false}"],["cookieAndReload","gol_youtube_consent","yup"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopOnRead","onload"],["stopListener","beforepaste"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopListener","contextmenu"],["stopListener","/keydown|keyup/","keyCode"],["stopListener","keydown","disabledEvent"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","/^(?:copy|paste)$/","undefined"],["stopListener","","mdp"],["stopOnWrite","document.onselectstart"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopListener","/contextmenu|selectstart|copy|dragstart/"],["stopOnRead","cpp_loc"],["stopOnWrite","disable_hot_keys"],["stopOnWrite","disable_copy"],["stopScript","document.onselectstart"],["stopListener","/contextmenu|select|copy/"],["stopInterval","_0x"],["stopOnRead","alert"],["removeAttribute","oncontextmenu|onselectstart","body"],["stopScript","jQuery","contextmenu"],["stopOnRead","document.onkeypress"],["removeAttribute","oncontextmenu|onselectstart|onmousedown","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["set","console.clear","undefined"],["stopListener","/contextmenu|keydown/"],["stopScript","check","debugger"],["stopTimeout","debugger"],["stopListener","/contextmenu|copy/"],["set","console.clear","noopFunc"],["stopInterval","debug"],["stopOnRead","devtoolsDetector"],["cookie","intro_popup_last_hidden_at","$currentDate$"],["stopListener","/contextmenu|keydown/","preventDefault"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeAttribute","oncontextmenu","[oncontextmenu=\"return false;\"]"],["stopListener","mouseleave"],["stopOnWrite","document.onkeydown"],["removeText","script","/contextmenu|devtool/"],["removeText","script","devtoolsDetector"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["removeAttribute","oncontextmenu|ondragstart","","complete"],["stopListener","/select|copy|contextmenu/"],["stopScript","addEventListener","ays_tooltip"],["removeText","style","::selection"],["stopOnRead","getSelection"],["stopOnWrite","clickIE4"],["set","devtoolsDetector","{}"],["removeText","style","-ms-user-select: none"],["stopListener","mousedown","","elements",".trackContainer"],["replaceArgument","String.prototype.includes","0","","condition","preview-cms"],["removeText","script","'contextmenu'"],["stopListener","/^(?:pointerdown|mousedown)$/","","elements",".js-pachete-online-internet2"],["set","document.onselectstart","null"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["set","HTMLDivElement.prototype.oncontextmenu","trueFunc"],["set","ads_enabled","true"],["stopTimeout","AdBlocker"],["local","adBlockerAlert_lastShown","$now$"],["set","detectAdBlock","noopFunc"],["removeText","script","reviveScroll","excludes","self.__next"],["local","/^fs\\./","$remove$"],["session","adp-closed","1"],["stopOnWrite","addLink"],["stopOnRead","addLink"],["stopOnRead","abde"],["stopListener","/^(?:contextmenu|copy)$/","preventDefault"],["removeAttribute","oncopy"],["stopScript","jQuery","AdBlock"],["stopOnRead","_sp_._networkListenerData"],["stopOnWrite","$adframe"],["set","samDetected","true"],["stopScript","jQuery","ads"],["set","adsAreShown","true"],["stopTimeout","innerHTML"],["stopScript","message","clickIE"],["stopScript","preventSelection"],["stopListener","mouseout","pop"],["set","webkitRequestFileSystem","undefined"],["stopTimeout","adsBlocked"],["stopTimeout","showOverlay"],["stopOnRead","document.documentElement.oncopy"],["stopListener","keydown","disable_in_input"],["stopOnRead","_sp_.mms.startMsg"],["stopInterval","height"],["stopOnRead","RL.licenseman.init"],["stopTimeout","offsetHeight"],["stopScript","jQuery","ai_adb"],["stopTimeout","adblock"],["stopOnWrite","ABD"],["removeAttribute","oncontextmenu|onmousedown|onselectstart"],["removeAttribute","oncontextmenu|onkeydown"],["removeAttribute","ondragstart|onselectstart"],["stopListener","contextmenu","a"],["stopTimeout","exit_popup","10000"],["set","adsEnabled","true"],["stopScript","onload"],["stopScript","$","offsetHeight"],["stopTimeout","noscroll","3000"],["removeAttribute","onmousemove|ondragstart|onselectstart|oncontextmenu","body"],["stopListener","/contextmenu|selectstart/"],["stopTimeout","google_jobrunner"],["stopScript","document.getElementById","adblock"],["set","window.SteadyWidgetSettings.adblockActive","false"],["set","document.ondragstart","null"],["stopTimeout","adb"],["stopScript","setTimeout","newsletterPopup"],["stopTimeout","blocker"],["stopTimeout","SignUPPopup_load","5000"],["set","document.onkeydown","noopFunc"],["stopOnRead","_0xfff1"],["stopListener","/contextmenu|mousedown/"],["stopScript","soclInit"],["stopTimeout","Zord.analytics.registerBeforeLeaveEvent","3000"],["stopScript","document.addEventListener","preventDefault"],["set","document.onkeydown","null"],["stopListener","mouseout"],["stopScript","disable_copy"],["stopListener","/keyup|keydown/","wpcc"],["set","onload","null"],["stopScript","String.prototype.charCodeAt","ai_"],["stopScript","addEventListener","keydown"],["stopInterval","clearInterval(loginReady)"],["stopOnWrite","document.body.oncopy"],["set","document.oncopy","null"],["removeAttribute","oncontextmenu|ondragstart|onselect"],["local","simple-funnel-name","$remove$"],["stopTimeout","gnt_mol_oy"],["stopScript","nocontext"],["stopOnStack","document.getElementById","nouplaod"],["removeAttribute","oncontextmenu","img[oncontextmenu=\"return false;\"]","stay"],["fastInterval","Clipboard","1000","0.001"],["stopTimeout","||null"],["stopOnStack","console.clear"],["set","DisDevTool","undefined"],["stopScript","document.getElementsByTagName","admiral"],["set","admiral","noopFunc"],["stopListener","contextmenu","[native code]"],["removeText","script","e.preventDefault();"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["session","fs.adb.dis","1"],["removeText","script","disable_show_error"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopListener","rocket-DOMContentLoaded","bind(document)"],["removeText","script","ctrlKey"],["set","ramp.addUnits","noopFunc"],["removeText","script","ab927c49cf1b"],["stopOnRead","nitroAds"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1000"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1100"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1200"],["click",["[data-testid=\"consentBanner\"] > button[data-testid=\"banner-button\"]"],"","1300"],["fastTimeout","viewClickAttributeId"],["answerXhr","ads"],["set","__NEXT_DATA__.props.pageProps.adPlacements","undefined"],["stopListener","copy","clipboardData"],["removeText","script","/devtool|debugger/"],["set","confirm","noopFunc"],["removeAttribute","oncontextmenu|oncopy|oncut","[id^=\"chapter\"]","complete"],["stopListener","selectionchange",".html"],["stopCall","RegExp.prototype.test","\"contact@foxteller.com\"","abort"],["removeAttribute","oncontextmenu|oncopy|onselectstart","body","complete"],["fastInterval"],["stopTimeout","(!0)","8000"],["cookie","iAgree","1","",""],["stopListener","mousedown","function(t)"],["session","popupClosed","true"],["stopScript","document.createElement","setTimeout"],["cookie","FTR_Article_PageView","2","",""],["removeJson","data.page_content.slot_widgets"],["local","TUTORIAL_CLOSED_SNACKS_HOME","fechado"],["local","TUTORIAL_VIEWED_SNACKS_HOME","true"],["local","guest_user_banner_aon_closed","$now$"],["click",["button#b"],"","1750"],["cookie","disable_server_sso_redirect","1","1year"]],"sites":{"newatlas.com":[0],"playstationlifestyle.net":[0],"toledoblade.com":[0],"koenvandenheuvel.be":[1],"ampire.de":[2],"imkershoperzgebirge.de":[2],"esthetique-meyerbeer.com":[3],"foodker.hu":[4],"hetwkz.nl":[5],"payworks.ca":[5],"tlaciarik.sk":[5],"ecaytrade.com":[6],"rapidonline.com":[6],"3landesmuseen-braunschweig.de":[7],"sede.coruna.gal":[8],"uhb.nhs.uk":[9],"cloud.kaspersky.com":[10],"berkeleygroup.digital":[11],"cyberfolks.ro":[12],"worldpressphoto.org":[13],"wearconferences.com":[14],"kaputt.de":[15,429,430,431,432],"map.blitzortung.org":[15],"blitzortung.org":[16],"news.samsung.com":[17],"refurbished.at":[18,19,21],"refurbished.be":[18,19,21],"pathe.nl":[20,572],"meity.gov.in":[22],"blaguss.com":[23],"getunleash.io":[24],"tidningenbalans.se":[25],"bjootify.com":[26],"forgeofempires.com":[27],"tui.nl":[28],"velo-antwerpen.be":[29,30],"cesky-sport.cz":[31,33,34],"eleven-sportswear.cz":[32,33,34],"highliferoleplay.net":[35],"ibkrcampus.com":[36,37,38],"airastana.com":[39],"skihuette-oberbeuren.de":[40,41,42],"oncosur.org":[43],"flashgames.ru":[44],"gioco.it":[44],"ojogos.com.br":[44],"polarsignals.com":[45],"calvinklein.com.br":[46,47,48],"serasa.com.br":[49],"dhbbank.de":[50,163],"virginatlantic.com":[51,52,53,54,55],"hetzner.com":[56,541],"carry.pl":[57],"chatfuel.com":[58],"statik.be":[59],"youthforum.org":[59],"radicalmotorsport.com":[60],"porndoe.com":[61,62,63],"plantasjen.no":[64,68],"biano.hu":[65],"bigbank.nl":[66],"blablacar.com.br":[67],"playbalatro.com":[69],"kinky.nl":[70,72,243],"couplechallenge.com":[71],"tenvinilo-argentina.com":[73,74],"brawlstats.com":[75],"alohabrowser.app":[76],"alohabrowser.com":[76],"ohotaktiv.ru":[77],"sistemacomponentes.com.br":[78],"fletcher.nl":[79],"mayflex.com":[79],"anker.com":[80],"simsherpa.com":[81,82,86],"visti.it":[83],"croisieresendirect.com":[84],"studentapan.se":[85],"shakespeare.org.uk":[87,99],"getanchorgrid.com":[88],"aphorisma-verlag.eu":[89],"aphorisma.org":[89],"wizardshop.su":[90],"dbschenker.com":[91,92,255,362,363],"petdesk.com":[93],"byhue-official.com":[94],"ludeya.com":[94],"nisoro.com":[94],"shop.teascovery.com":[94],"tw.istayreal.com":[94],"wealthshop888.com":[94],"yvonnebennetti.com":[95],"clinicadelsudor.es":[96],"penn-elcom.com":[97],"converse.pl":[98],"mjob.si":[99,241,245],"wamba.com":[100],"cams.ashemaletube.com":[101,230],"blukit.com.br":[102],"jusbrasil.com.br":[103,835],"camra.org.uk":[104,307],"justanswer.de":[105],"mullgs.se":[106],"charleskeith.com":[107,127,128],"hutwiller.de":[108,109,110,111,404,405],"swissmilk.ch":[112],"digionline.ro":[113],"aceitessatunion.com":[114,691],"apogeeagency.com":[114],"arabesque-formation.org":[114],"campergarage.es":[114],"cometh-consulting.com":[114],"frissebips.nl":[114],"krampouz.com":[114],"ylojarvenuutiset.fi":[114],"huddle.today":[115],"zukunft-jetzt.deutsche-rentenversicherung.de":[116],"theblueschronicles.com":[117,425],"hannahgraaf.com":[118],"designmynight.com":[119],"huellendirekt.de":[120],"bouwmatron.nl":[121],"devo-veenendaal.nl":[121],"eventure.nl":[121],"thecoachingcompany.nl":[121],"carlson.fi":[122,123,126,257,258],"barnardos.org.uk":[124],"parkenflughafen.de":[125],"acb.com":[129,130,131,132],"dpp.cz":[133,135,136],"griffbereit24.de":[134],"dnb.no":[137,547],"moneyfarm.com":[138],"fizjobaza.pl":[139],"zdf-studios.com":[140,593,648],"anadibank.com":[140,593,674],"feinaactiva.gencat.cat":[141],"thegraph.com":[142],"streamily.com":[143],"portal.by.aok.de":[144],"inmobi.com":[145],"0815.at":[146],"alpine-hygiene.ch":[146],"belisse-beauty.de":[146],"calmwaters.de":[146],"drinkitnow.de":[146],"esm-computer.de":[146],"extremeaudio.de":[146],"fleurop.de":[146],"hitado.de":[146],"holzhof24.de":[146],"leiternprofi24.de":[146],"opencycle.com":[146],"stuhl24-shop.de":[146],"vita-world24.de":[146],"w6-wertarbeit.de":[146],"grillrost.com":[147],"ford.fi":[148],"ford.gr":[148],"ford.it":[148],"hume.ai":[149],"niezawodny.pl":[150],"fanvue.com":[151,210],"royalenfield.com":[152],"leotrippi.com":[153],"queisser.de":[153],"endclothing.com":[154,165],"flugladen.de":[155],"aha.or.at":[156,157],"swd-darmstadt.de":[158,659],"insound.de":[159],"toysrus.ca":[160],"casellimoveis.com.br":[161],"butter.us":[162],"flamecontrol.gr":[164],"pharmahall.gr":[164],"trimel.gr":[164],"xhtab4.com":[166],"okpoznan.pl":[167,181],"web.spaggiari.eu":[168],"jobcenter-ge.de":[169,252],"opera.com":[170,171,172],"lotusantwerp.wacs.online":[173],"truphone.com":[174],"cybershoke.net":[175],"psmw.de":[176],"schoeck.com":[177],"suzuki.at":[178],"flying15.org.uk":[179],"ship.pirateship.com":[179],"shop.hicksnurseries.com":[179],"tvtv.us":[179],"stadtwerke-weilburg.de":[180],"ing.nl":[182,675],"app.erevie.pl":[183],"ilarahealth.com":[184],"ton.org":[185],"online-arzt.gtv-europe.com":[186],"secularism.org.uk":[187],"live.theworldgames.org":[188],"scheels.com":[189],"wevolver.com":[190],"avell.com.br":[191],"bibliothek.bahai.de":[192],"7745.by":[193,282,298],"elpicazo.org":[194],"cinemark.com.br":[195],"truckmall.sk":[196],"sbermarket.ru":[197],"cifas.org.uk":[198],"twenga.es":[199],"twenga.nl":[199],"jpralves.net":[200],"cuvva.com":[201],"reservations.helveticmotion.ch":[202],"deutsche-finanzagentur.de":[203],"karriere.austrocontrol.at":[204],"fantecshop.de":[205],"schoonmaakgroothandelemmen.nl":[205],"steinmetz-baldauf.de":[206,221,305],"mountain.com":[207],"data.lib.vt.edu":[208,209],"drum.um.edu.mt":[208,209],"assets4godot.com":[211],"bcorporation.net":[212],"kinopoisk.ru":[213],"rule34.xxx":[214,217],"infotainment.mazdahandsfree.com":[215],"buyandapply.nexus.org.uk":[216],"pga.com":[218],"sinparty.com":[219],"editorajuspodivm.com.br":[220],"barcawelt.de":[222],"calm.com":[223,224],"resolution.de":[225],"ford-busch-kirchberg.de":[226],"ford-geberzahn-koeln.de":[226],"ford-janssen-sonsbeck.de":[226],"ford-muecke-berlin.de":[226],"ford-nrw-garage-duesseldorf.de":[226],"ford-reinicke-muecheln.de":[226],"ford-schankola-dudweiler.de":[226],"ford-sg-goeppingen.de":[226],"ford-wahl-fritzlar.de":[226],"ford-wahl-siegen.de":[226],"renault-spenrath-juelich.de":[226],"piusx-college.nl":[227],"uniqueshop.gr":[228],"pickyou.ru":[229],"jovemnerd.com.br":[231],"gayhits.com":[232,279],"gaypornvideos.xxx":[232,279],"loja.paulus.com.br":[233,234],"lojaboschferramentas.com.br":[235,259,260],"aquis.eu":[236],"eramba.org":[236],"grizly.cz":[237],"mall.sk":[238,239,240],"kyoceradocumentsolutions.ch":[242,433,434],"kyoceradocumentsolutions.com.br":[242,433,434],"adidas.com.br":[244],"adidas.com.ph":[244],"adidas.com.vn":[244],"adidas.se":[244],"rededaltro.com.br":[246],"sebo.ddns.opc-asp.de":[247],"wetv.vip":[248],"ownit.se":[249],"theweathernetwork.com":[250,251,485],"forum.robsoft.nu":[253],"vilanova.cat":[254],"musicmap.info":[256],"mobilevikings.be":[261],"anynouxines.barcelona":[262],"calteixidor.cat":[262],"urbex-datenbank.ch":[263],"ghostinternational.com":[264],"sotka.fi":[265],"bzgbga.it":[266],"chiusa.eu":[266],"compact-online.de":[266,428],"eggelsberg.at":[266],"gais.eu":[266],"ris.at":[266],"selva.eu":[266],"traun.at":[266],"varna.eu":[266],"villabassa.eu":[266],"ashemaletube.com":[267],"account.samsung.com":[268],"login.ingbank.pl":[269],"cashback-cards.ch":[270],"ethiopianairlines.com":[271],"minhaconexao.com.br":[272],"zelezodum.cz":[273],"mytime.mk":[274],"valadie-immobilier.com":[275,276,277,278],"stagewise.io":[280],"standard.sk":[281],"posterstore.de":[283],"posterstore.no":[283],"greenbuildingadvisor.com":[284,285,286],"youcom.com.br":[287],"arcadiumlithium.com":[288],"tibber.com":[289],"mantel.com":[290],"mandarinstone.com":[291,292],"autohaus24.de":[293],"cam.start.canon":[294],"dtksoft.com":[295],"varma.fi":[296],"veeqo.com":[297],"kovopolotovary.cz":[299],"nuc.edu":[300],"xlogic.org":[301],"elliberal.cat":[302],"shopbuddies.nl":[303,304],"zoommer.ge":[306],"biographyonline.net":[307],"chinaimportal.com":[307],"datakauppa.fi":[307],"de-sjove-jokes.dk":[307],"emondo.de":[307],"equifab.es":[307],"funkypotato.com":[307,308,309],"havocpoint.it":[307],"iziconfort.com":[307],"jornaldoalgarve.pt":[307],"kelkay.com":[307],"malcorentacar.com":[307],"medical.edu.mt":[307],"ortorex.ch":[307],"raymond-weil.com":[307,513],"serramenti-milano.it":[307],"tampereenratikka.fi":[307,309,310,311],"worldairlineawards.com":[307],"wtsenergy.com":[307],"thebolditalic.com":[312],"titantvguide.com":[313],"settings.gg":[314],"chavesnamao.com.br":[315],"pechinchou.com.br":[316],"idar-oberstein.de":[317,318,319,320],"triumphtechnicalinformation.com":[321],"my-account.storage-mart.com":[322],"116.ru":[323],"74.ru":[323],"86.ru":[323],"ngs24.ru":[323],"app.bionic-reading.com":[324],"blommerscoffee.shipping-portal.com":[325],"puregoldprotein.com":[326,329,368],"beermerchants.com":[327],"revanced.app":[328],"lumieresdelaville.net":[330,396],"klimwinkel.nl":[331],"opentip.kaspersky.com":[332],"telemetr.io":[333],"criticalsoftware.com":[334],"zeglins.com":[335],"cuba-buddy.de":[336],"emag.berliner-woche.de":[337,339,340],"reebokwork.com":[338],"eyefitu.com":[341],"metro1.com.br":[341],"nove.fr":[341],"everest-24.pl":[342,343],"todoist.com":[344],"116117.fi":[345],"addonup.com":[346],"chessarena.gg":[347],"jmonline.com.br":[348],"datamask.app":[349],"column.com":[350],"lemwarm.com":[351],"min.io":[352],"mundwerk-rottweil.de":[353],"paapiidesign.com":[354],"printedwaste.com":[354],"archiup.com":[355],"ctol.digital":[356],"fadxploit.my.id":[357],"rig-flip.com":[358],"chipcitycookies.com":[359],"search.odin.io":[360],"posthog.com":[361],"unobike.com":[364],"mod.io":[365],"near.ai":[366],"ranobelib.me":[367],"spectrumtherapeutics.com":[368],"arkanium.serveminecraft.net":[369],"bananacraft.serveminecraft.net":[369],"mobilefuse.com":[370],"bbc.com":[371,918,919,920,921,922],"bssmvalues.com":[372],"eversports.de":[373,374],"studiofabiobiesel.com":[375],"letsverne.com":[376],"snipp.gg":[377],"bcgame.vc":[378],"nloto.ru":[379],"madeiramadeira.com.br":[380],"steamkeysglobais.com.br":[381],"omroepflevoland.nl":[382,383],"olx.com.br":[384],"evropochta.by":[385,391],"schneidewind-immobilien.de":[386],"privacy.com.br":[387],"greubelforsey.com":[388],"theroom.lol":[389],"rudderstack.com":[390],"auto24parts.com":[392,395],"litteravera.pl":[392],"cryptorank.io":[393],"granado.com.br":[394],"canonvannederland.nl":[397],"c6bank.com.br":[398],"prosciutteriasandaniele.it":[399],"boston.com":[400],"legacy.com":[400,904],"knowyourmeme.com":[400],"bassicostruzioni.it":[401],"chestnut-tree-house.org.uk":[401],"emri.nl":[401],"northeastspace.ie":[401],"stbarnabas-hospice.org.uk":[401],"weetabix.com":[401],"weetabix.no":[401],"studienwahl.de":[402,403],"limogeshabitat.fr":[406,407,408],"mylove-mylife.at":[409],"regiomolkerei.ch":[410],"puzzleyou.se":[411],"ljudmakarn.se":[412,413,414],"consordini.com":[415],"liftshare.com":[415],"sfd.pl":[415],"evroopt.by":[416],"qastack.fr":[417],"dar.nl":[418,419],"clasohlson.com":[420],"jofogas.hu":[421],"globalcitizensolutions.com":[422],"baldauf-oberstdorf.de":[423],"dach-bau.info":[423],"kornau.de":[423],"oberstdorf-buchen.de":[423],"steinbockhuette.de":[423],"umarex.com":[424],"kaup24.ee":[426,427],"actrento.com":[428],"asga.ch":[428],"aspies.de":[428],"barracred.com.br":[428],"bewusstes-zentrum.de":[428],"bklm-ahaus.de":[428],"brill-art.de":[428],"cleverpush.com":[428],"dasmagazin.de":[428],"dayspamainz.de":[428],"derhoerbuchblog.de":[428],"dg-pw.de":[428],"draisinenbahn.de":[428],"drive4brands.de":[428],"ekiwi.de":[428],"englishradar.com":[428],"epages.com":[428],"europace.de":[428],"everbloom.eu":[428],"fild.de":[428],"flaviamelissa.com.br":[428],"floristasgarcia.es":[428],"fobizz.com":[428],"gcol.de":[428],"gerdes-reisen.de":[428],"goldpreis24.de":[428],"horizonte.com":[428],"itv4.de":[428],"jadent.de":[428],"janamaenz.photography":[428],"karver-systems.com":[428],"katzenbaumdesign.de":[428],"kuechenboerse.de":[428],"lazyinvestors.de":[428],"leben-mit-ohne.de":[428],"lobetalarbeit.de":[428],"mario-kaps.de":[428],"nmmn.com":[428],"oculyze.net":[428],"olmatic.de":[428],"online.ch":[428],"patchbox.com":[428],"railwebcams.net":[428],"readyforboarding.pl":[428],"reinhardstrempel.de":[428],"reise-zikaden.de":[428],"schneelaeuferzunft.de":[428],"schuetzendepot.de":[428],"signisalc.org":[428],"stonk-market.com":[428],"tc-equipment.de":[428],"terra-natur.com":[428],"thegeekfreaks.de":[428],"thingybob.de":[428],"topblogs.de":[428],"torinostoria.com":[428],"ubisys.de":[428],"udo-lermann.de":[428],"versicherungsmakler-leistenschneider.de":[428],"vzm.de":[428],"wp-loft.de":[428],"wt-onlineakademie.de":[428],"wzl-zwickau.de":[428],"yplay.de":[428],"anna.fi":[435],"direct.travelinsurance.tescobank.com":[436,437,438,439,440,441,442,443],"valostore.fi":[444],"profire.it":[445],"restaurant-stmichael.com":[445],"plaion.com":[446],"danbolig.dk":[447],"finanzmarktwelt.de":[447],"neue.at":[447],"toyota-forklifts.se":[447],"ekstrabladet.dk":[448],"informatech.com":[449],"spv.no":[450],"1001jogos.com.br":[451,506,507],"consent.gamingbible.com":[452,453],"consent.sportbible.com":[452,453],"verfassungsschutz.de":[454],"delfi.ee":[455,456,457],"programme.conventus.de":[458],"gizmodo.com":[459,460],"open.online":[461,462],"tvpworld.com":[463,464,660],"mediamarktsaturn.com":[465],"max.com":[466,712],"nofrills.ca":[466,517],"provigo.ca":[466,517],"zehrs.ca":[466,517],"xing.com":[467],"obi.cz":[468],"gamearena.pl":[469,470],"bambaw.com":[471,472],"riksdagen.fi":[473],"deltaforce.garena.com":[474],"filehippo.jp":[475],"politiken.dk":[476],"bockscornerbrewery.com":[477],"preisjaeger.at":[478],"alehinta.fi":[479],"mediani.fi":[480],"posthaus.com.br":[481,482],"autodeler.co.no":[483,484],"autopecasonline24.pt":[483,484],"mediaguru.cz":[486],"marykay.com":[487],"smartphonehoesjes.nl":[488],"schroders.com":[489],"coolblue.de":[490],"rtlplay.be":[491],"natgeotv.com":[491],"h-f.at":[492],"thomas-krenn.com":[493],"penny-publish.blaetterkatalog.de":[494],"erfahreneladies.de":[495],"grosseladies.de":[495],"jungeladies.de":[495],"nymphomaneladies.de":[495],"justeat.it":[496,497,498],"pyszne.pl":[496,497,498,640],"telekom.com":[499],"hemmersbach.com":[500],"digisport.ro":[501],"mail.com":[501],"pricerunner.se":[501],"travelandleisure.com":[501],"wowbiz.ro":[501],"antena3.ro":[501],"roadtovr.com":[502],"sandberg.world":[503],"uswitch.com":[504],"urlaubspiraten.at":[505],"wakacyjnipiraci.pl":[505],"babolat-tenis.pl":[508],"avstore.pl":[509],"meblewypoczynkowe.pl":[509],"supportart.pl":[509],"bauhaus.no":[510],"meraluna.de":[510],"protherm.sk":[510],"saunierduval.hu":[510],"saunierduval.ro":[510],"rd.nl":[511],"lanazione.it":[512],"boursobank.com":[513],"lamontagne.fr":[513],"libramemoria.com":[513],"thetelegraph.com":[514],"24ur.com":[515],"greencaffenero.pl":[516],"getdigitalradio.com":[518],"developer.android.com":[519],"registry.google":[519],"praxis.nl":[520,521],"mishcon.com":[522,637],"terviseportaal.ee":[523],"www.aok.de":[524],"meine.aok.de":[525],"copilot.microsoft.com":[526],"hopetv.de":[527],"soprema.es":[528],"pieceauto-discount.com":[529],"sourcepoint.rtl.de":[530],"cmp.computerbild.de":[530],"cmp.petbook.de":[530],"kosik.cz":[531],"nottinghamworld.com":[532],"mytheresa.com":[533],"douglas.de":[534],"lactostop.de":[534],"postbank.de":[534],"morenutrition.de":[535],"raiplay.it":[536],"raiplaysound.it":[536],"computerbild.de":[537],"rtl.de":[538],"krzbb.de":[539],"delladio.it":[540],"repubblica.it":[540],"redbullracing.com":[542,543],"cnews.fr":[544],"diariosur.es":[544],"elcomercio.es":[544],"eldiariomontanes.es":[544],"elle.fr":[544],"energytv.es":[544],"factoriadeficcion.com":[544],"haarlemsdagblad.nl":[544],"idealista.pt":[544],"lc.nl":[544],"leboncoin.fr":[544,619],"leidschdagblad.nl":[544],"lunion.fr":[544],"mtmad.es":[544],"notretemps.com":[544],"ondacero.es":[544],"podiumpodcast.com":[544],"rtl.lu":[544],"trailrun.es":[544],"vroomly.com":[545],"americanexpress.com":[546],"arsys.es":[548],"volunteer.digitalboost.org.uk":[549],"shipping-portal.com":[550],"caib.es":[551],"csob.sk":[552],"1und1.de":[553,554],"wienerjobs.at":[555],"pogoda.com":[556],"formulatv.com":[557],"gaggenau.com":[558],"skatbank.de":[559,724],"cmp-sp.saechsische.de":[560],"cz.de":[560],"haz.de":[560],"privacy.maennersache.de":[560],"glamino.com":[561,562],"privacy.crash.net":[563],"privacy.auto-motor-und-sport.de":[564],"mobi24.es":[565],"meubelo.nl":[565,566],"morgenpost.de":[567],"credit-suisse.com":[568],"dhl.de":[568],"dunelm.com":[568],"polskieradio.pl":[568],"vinted.com":[568],"zoominfo.com":[568],"allegiantair.com":[569],"openbb.co":[570],"cmp.motorcyclenews.com":[571],"bnc.ca":[572],"engelvoelkers.com":[572],"idealista.com":[572],"infolibre.es":[572],"ing.es":[572],"stroilioro.com":[572],"zimbra.free.fr":[572],"brenger.be":[573],"miljonlotteriet.se":[574],"baseendpoint.brigitte.de":[575],"cmpv2.berliner-zeitung.de":[575],"stadtwerke-heidenheim.de":[576],"replay.lsm.lv":[577],"ltv.lsm.lv":[577],"bernistaba.lsm.lv":[577],"verl.de":[578],"fanpage.it":[579],"tescobank.com":[580],"homary.com":[581,582],"metro-tr.com":[583],"akkushop-austria.at":[584],"eavalyne.lt":[585],"solcellsel.se":[586],"huk.de":[587,588,589,590],"bienmanger.com":[591],"estadao.com.br":[592,768,940,941],"grandado.com":[594],"nordania.dk":[595],"danica.dk":[595],"lafi.fr":[596],"expertise.unimi.it":[597],"eurofirms.com":[598],"abp.nl":[599],"bw-bank.de":[600],"bebicsosz.hu":[601],"thehuddle.nl":[602],"mcnetiq.nl":[602],"dewit-elektro.nl":[602],"iclas.org":[602],"qr.finedinemenu.com":[603],"flip.bg":[604],"leirovins.be":[605],"analizy.pl":[606,607,875],"giga-hamburg.de":[608],"larca.de":[609],"spp.nextpit.com.br":[610],"komerso.pl":[611],"otterbox.com":[612],"stoertebeker.com":[613],"kammarkollegiet.se":[614],"statestreet.com":[615],"beopen.lv":[616],"lta.org.uk":[617,618],"nljug.org":[620],"skagenfunds.is":[621],"pemacz.cz":[622],"architectes.org":[623],"pyroweb.de":[624],"pracezarohem.cz":[625],"atmoskop.cz":[625],"seduo.sk":[625],"cvonline.lt":[625],"visidarbi.lv":[625],"otsintood.ee":[625],"stabila.com":[626],"get-in-it.de":[627],"reservdelar24.se":[628,935],"reservedeler24.co.no":[628,935],"belabel.cz":[629],"uebba.com":[630],"epatitec.info":[630],"indennizzolegge210.it":[630],"ims.sm":[630],"omcmachinery.com":[630],"maestralia.com":[631],"rentingcoches.com":[631],"recaro-shop.com":[632],"mfr-lapalma.fr":[633],"nationaltrust.org.uk":[634],"esaa-eu.org":[635],"aknw.de":[635],"webkamery.online":[636],"arco-feed.cz":[636],"kartum.cz":[636],"zbrane-slany.cz":[636],"zszitomirska.info":[636],"ural.cz":[636],"whippets-dog.cz":[636],"gamersgate.com":[638],"nadeta.cz":[639],"londonpicturearchive.org.uk":[641],"atu.de":[642],"sparkasse.at":[642],"dockin.de":[643],"bbb.org":[644,645],"shop.app":[646],"wufoo.com":[647],"merkur.dk":[649],"nmhh.hu":[650],"townsmith.de":[651],"miethke.com":[652],"mega.io":[653],"pointomega.de":[654],"peterstaler.de":[655],"1xinternet.com":[656],"futterhaus.de":[656],"frischeparadies.de":[656],"daad.de":[657,733],"talksport.com":[658],"warnung.bund.de":[661],"pillhof.com":[662,663],"bodensee-airport.eu":[664],"shop.enesco.com":[665],"salusinv.es":[666],"skousen.dk":[667],"aaron.ai":[668],"oasisfashion.com":[669,670],"betterhomes.at":[671],"drillisch-online.de":[672],"maxxim.de":[672],"sim.de":[672],"ticket-onlineshop.com":[673],"kunsthauswien.com":[676],"korvonal.com":[677],"toyota.com.ph":[678],"itau.com.br":[679],"alemssparbank.se":[680],"wwsparbank.se":[680],"tidaholms-sparbank.se":[680],"hogsbysparbank.se":[680],"swedbank.lv":[680],"swedbank.se":[680],"ekebysparbank.se":[680],"dalsbank.se":[680],"ville-cesson.fr":[681],"kaasuvalo.fi":[682],"kaluste10.fi":[682],"ptc.eu":[683],"zappo.fr":[684],"blgwonen.nl":[685],"bookings.rnsportscentre.com":[686],"ops.alertcalifornia.org":[687],"usaa.com":[688],"vbtverhuurmakelaars.nl":[689],"metroag.de":[690],"broncoillustration.com":[691],"tsconline.es":[691],"kunterbunte-kinder.de":[691],"grafika-dtp-produkcia.sk":[691],"dosc.es":[691],"zlotaraczkalublin.pl":[691],"asapservicios.net":[691],"osteofisintegral.es":[691],"braeu-stueble.de":[691],"cecjecuador.org.ec":[691],"espaisperconviure.es":[691],"grupoisn.com":[691],"roblox.com":[692],"adultfriendfinder.com":[693],"purepeople.com":[694],"welcometothejungle.com":[695],"hfwu.de":[696],"winparts.eu":[697],"klinik-am-ring.de":[698],"epochtimes.fr":[699],"nsinternational.com":[700],"meinbildkalender.de":[701],"chilis.com":[702],"tiwag.at":[703],"online-physiotherapie.de":[704],"kmudigital.at":[705],"cadenaser.com":[706],"capristores.gr":[707],"crediteurope.ro":[708],"autoczescizielonki.pl":[709],"portalridice.cz":[710],"ubaldi.com":[711],"budgetthuis.nl":[713],"nuvomagazine.com":[714],"steirerjobs.at":[715],"oru.se":[716],"arredabook.it":[717,718],"condok.org":[717,718],"ipolska24.pl":[719,720,721,722],"abczdrowie.pl":[719,720,721,722],"kafeteria.pl":[719,720,721,722],"wakacje.pl":[719,720,721,722],"extradom.pl":[719,720,721,722],"chinskiesamochody.pl":[720,721,722],"bistro.sk":[723],"dovoba.de":[724],"dvrb.de":[724],"ems-vechte.de":[724],"fehntjer-voba.de":[724],"fs-bank.de":[724],"gladbacher-bank.de":[724],"huemmlinger-volksbank.de":[724],"landbank-horlofftal.de":[724],"mendener-bank.de":[724],"oldenburger-volksbank.de":[724],"raiba-altschweier.de":[724],"raiba-flachsmeer.de":[724],"raiba-msp.de":[724],"raiba-pfaffenhofen.dee":[724],"raiba-pfaffenwinkel.de":[724],"raiba-wallgau-kruen.de":[724],"raiffeisenbank-hiltenfingen.de":[724],"raiffeisenbank-ottenbach.de":[724],"raiffeisenbank-rosenstein.de":[724],"raiffeisenbank-wyhl.de":[724],"rb-am-kulm.de":[724],"rb-arge.de":[724],"rb-bechhofen.de":[724],"rb-biebergrund-petersberg.de":[724],"rb-eschweiler.de":[724],"rb-hessennord.de":[724],"rb-hs.de":[724],"rb-ichenhausen.de":[724],"rb-kieselbronn.de":[724],"rb-mittelschwaben.de":[724],"rb-sondelfingen.de":[724],"rb-tofk.de":[724],"rb-tuerkheim.de":[724],"rb-westeifel.de":[724],"rbkk.de":[724],"rbnl.de":[724],"rbopr.de":[724],"rbowschlag.de":[724],"rbseestermuehe.de":[724],"rbui.de":[724],"rileg.de":[724],"skb-hammah.de":[724],"sob-bank.de":[724],"sylter-bank.de":[724],"unsere-voba.de":[724],"vb-alzey-worms.de":[724],"vb-eg.de":[724],"vb-grebenhain.de":[724],"vb-hm.de":[724],"vb-isun.de":[724],"vb-merz.de":[724],"vb-mittelhessen.de":[724],"vb-senden.de":[724],"vb-westerstede.de":[724],"vbbraunlage.de":[724],"vbhalle.de":[724],"vbidr.de":[724],"vbsolling.de":[724],"vbwinsenermarsch.de":[724],"voba-rhein-erft-koeln.de":[724],"voba-schwanewede.de":[724],"voba-zuff.de":[724],"vobaeg.de":[724],"vobawhv.de":[724],"volksbank-aktiv.de":[724],"volksbank-gardelegen.de":[724],"volksbank-lindenberg.de":[724],"volksbank-mittleres-erzgebirge.de":[724],"volksbank-remseck.de":[724],"volksbank-sangerhausen.de":[724],"volksbank-trier-eifel.de":[724],"volksbank-trossingen.de":[724],"volksbankeg.de":[724],"volksbankeisenberg.de":[724],"vr-ll.de":[724],"vr-memmingen.de":[724],"vr-rheinahreifel.de":[724],"vrbank-ellwangen.de":[724],"vrbank-hessenland.de":[724],"vrbank-mittelhaardt.de":[724],"vrbank-osnordland.de":[724],"vrbank-wl.de":[724],"vrbankeg.de":[724],"vrbanking.de":[724],"vrbankmitte.de":[724],"waldeck-frankenberger-bank.de":[724],"sparda-a.de":[724],"kd-bank.de":[724],"myprivacy.dpgmediagroup.net":[725,726],"viper.patriotmemory.com":[727],"indiapost.gov.in":[728],"g4skins.com":[729],"transfernow.net":[730,731],"app.gomining.com":[732],"accursia-capital.de":[734],"fireflies.ai":[735],"auctionet.com":[736],"centralepneus.fr":[737],"maxigumi.hu":[737],"pneuleader.cz":[737],"poki.com":[738,739],"videohelper.com":[740],"silknet.com":[741],"offers-exchange.com":[742],"zonerai.com":[743],"gamingonlinux.com":[744],"ilovevaldinon.it":[745,746],"juegosdetiempolibre.org":[745,746],"ggeguide.com":[745,746],"sekaikomik.live":[745],"creative-chemistry.org.uk":[745],"firmwarefile.com":[745],"workhouses.org.uk":[745],"freereadnovel.online":[745,797,798,799,800,801],"ferroviando.com.br":[745,797,798,799],"kulinarnastronamocy.pl":[745,797,798,799],"guidingliterature.com":[745,747,754],"hindi-gk.com":[745,754,776,777],"oparana.com.br":[745],"neyrologos.gr":[745,746],"seikatsu-hyakka.com":[745],"upstream.to":[745,879],"koszalincity.pl":[745,756],"theghostinmymachine.com":[745],"clujust.ro":[745,747,776],"7misr4day.com":[745,754,778],"totemat.pl":[746],"qiangwaikan.com":[746,750],"the-masters-voice.com":[747,748,764,767],"songs-wayaku.com":[748,762],"famousintel.com":[748,762],"pitesti24.ro":[748,762],"winmeen.com":[748,762],"visse.com.br":[748,762],"immobiliaremia.com":[748,762],"bigdatauni.com":[748,762],"getective.com":[748,762],"drkrok.com":[748,762],"maduras.vip":[748,762],"aprendeinglessila.com":[748,762],"koalasplayground.com":[748,762],"jornaljoca.com.br":[748,762],"home.novel-gate.com":[748,762],"tritinia.com":[749,750,763],"hotpornfile.org":[750,751,752,784],"icourse163.org":[750,753,756],"statelibrary.us":[750,851],"mainframestechhelp.com":[750],"jacquieetmichel.net":[750],"ciweimao.com":[750,892],"dushu.qq.com":[750,751,753],"sdewery.me":[754,755],"cabinetexpert.ro":[754,755],"ilife97.com":[755,769],"adslink.pw":[756,761],"felizemforma.com":[756,764],"aepos.ap.gov.in":[757,758],"sportsupa.com":[757],"romet.pl":[757],"nogizaka46.com":[757],"smartkhabrinews.com":[757,764,914],"ibomma.pw":[758],"javbix.com":[758],"52bdys.com":[759],"mooc.chaoxing.com":[760],"nonesnanking.com":[761,766],"gamoneinterrupted.com":[761,766],"cyamidpulverulence530.com":[761,766],"greaseball6eventual20.com":[761,766],"audaciousdefaulthouse.com":[761,766],"un-block-voe.net":[761,766],"wormate.io":[761],"foxteller.com":[761,878,928,929,930],"voe.sx":[764,765],"coinsparty.com":[764],"sgd.de":[764],"skidrowcodex.net":[764,767],"d0000d.com":[764,787],"dooodster.com":[764,787],"ds2video.com":[764,787],"vsco.co":[764,830],"oferty.dsautomobiles.pl":[764],"rule34hentai.net":[764],"cocomanga.com":[764],"ukrainashop.com":[764],"celtadigital.com":[764],"hemas.pl":[764],"cool-etv.net":[764,792],"kpopjjang.com":[767],"abril.com.br":[768],"delfi.lt":[768],"uol.com.br":[768,832],"gazetadopovo.com.br":[768],"otempo.com.br":[768],"ofuxico.com.br":[768],"emailfake.com":[768],"grunge.com":[768],"bloomberglinea.com.br":[768],"cristoiublog.ro":[769,772],"cmg24.pl":[769],"wader.toys":[769],"clipartmax.com":[769],"planetagibi.com.br":[769,772],"planetagibiblog.com.br":[769,772],"epitesti.ro":[769,773,815],"ihbarweb.org.tr":[770],"pisr.org":[771],"giromarilia.com.br":[773],"toppremiumpro.com":[774,775],"interviewgig.com":[778],"orangespotlight.com":[779],"actvid.com":[780],"sbface.com":[780,789],"putlocker.pe":[780],"dreamlandresort.com":[781],"kijyomatome-ch.com":[782],"polskacanada.com":[783],"poplinks.idolmaster-official.jp":[785],"tercihiniyap.net":[786],"nostracasa.com.br":[786],"topperlearning.com":[788],"pawastreams.pro":[790],"webnovel.com":[791,792,793],"invado.pl":[791],"chillx.top":[794],"playerx.stream":[794],"entra.news":[795],"substack.com":[795],"likey.me":[796],"love4u.net":[802],"kickante.com.br":[803],"gaz.com.br":[804],"playertv.net":[805],"watchx.top":[806,816],"embasic.pro":[807],"aniwatch.to":[808],"megacloud.tv":[808],"rapid-cloud.co":[808],"reportergazeta.pl":[809,822,873],"odiarioonline.com.br":[809,884],"geotips.net":[809,887,888],"animefire.plus":[810],"studiestoday.com":[811],"japonhentai.com":[812,813],"dicionariocriativo.com.br":[814],"bibliacatolica.com.br":[814],"togetogebox.org":[817],"fpmmusic.com":[818],"hk01.com":[819],"hamis.romponalis.st":[820],"orange.ro":[821],"hochu.tv":[823],"kingp2p.top":[823],"oxax.tv":[823],"pokaz.me":[823],"rutv.pw":[823],"tvin.su":[823],"tvnoov.com":[824],"radarbox.com":[825],"lazyadmin.nl":[826,905],"lofi-prestige.com":[827],"soundcloudmp3.org":[828],"globe.adsbexchange.com":[829],"tvtv.ca":[829],"probuildstats.com":[829],"baseball-reference.com":[829],"basketball-reference.com":[829],"hockey-reference.com":[829],"sports-reference.com":[829],"beautycon.com":[829],"adult-tv-channels.click":[831],"infomoney.com.br":[833],"otvfoco.com.br":[833],"mixmods.com.br":[834],"ebc.com.br":[836],"flyertalk.com":[837],"med1.de":[838],"loudersound.com":[838,938],"raven-mythic.com":[839],"techkings.org":[840],"japancamerahunter.com":[841],"airlinercafe.com":[841],"webwereld.nl":[842],"portableapps.com":[843],"fordogtrainers.pl":[844,845],"lugarcerto.com.br":[846],"technologyreview.com":[847],"eater.com":[848],"mmafighting.com":[848],"sbnation.com":[848],"addons.opera.com":[849],"priberam.org":[850],"laptopmag.com":[852],"guitarworld.com":[852,938],"musicradar.com":[852,938],"smashboards.com":[853],"recantodasletras.com.br":[854],"playbill.com":[855],"pureinfotech.com":[856],"asheville.com":[857],"hedgeaccordingly.com":[858],"mdpr.jp":[859],"atribuna.com.br":[860],"diariodoiguacu.com.br":[861],"ttv.pl":[862],"tvn7.pl":[862],"tvnfabula.pl":[862],"karamellstore.com.br":[863],"strangermeetup.com":[864],"routenote.com":[865],"themosvagas.com.br":[865,884,890],"dodge-forum.eu":[866],"foreignaffairs.com":[867],"sopot.net":[868],"book.zhulang.com":[869],"tadu.com":[869],"endorfinese.com.br":[870],"full-anime.fr":[871],"critic.de":[872],"mediotejo.net":[872],"madeinbocholt.de":[872],"goodnews-magazin.de":[872],"malekal.com":[874],"webcamtaxi.com":[876],"dreamstime.com":[877],"699pic.com":[880,891],"cissamagazine.com.br":[881,882],"observatoriodocinema.uol.com.br":[883],"promobit.com.br":[885],"portalcriatividade.com.br":[886,897],"ubuntudde.com":[889],"logonews.cn":[893],"uemeds.cn":[894],"eodev.com":[895],"burlingtoncountytimes.com":[896],"citizen-times.com":[896],"coloradoan.com":[896],"columbiatribune.com":[896],"daily-jeff.com":[896],"floridatoday.com":[896],"greenvilleonline.com":[896],"hillsdale.net":[896],"htrnews.com":[896],"independentmail.com":[896],"indystar.com":[896],"lansingstatejournal.com":[896],"lcsun-news.com":[896],"monroenews.com":[896],"mpnnow.com":[896],"news-press.com":[896],"nwfdailynews.com":[896],"petoskeynews.com":[896],"pjstar.com":[896],"reporter-times.com":[896],"seacoastonline.com":[896],"southbendtribune.com":[896],"stargazette.com":[896],"statesmanjournal.com":[896],"staugustine.com":[896],"the-review.com":[896],"timesrecordnews.com":[896],"timestelegram.com":[896],"tmnews.com":[896],"tricountyindependent.com":[896],"tuscaloosanews.com":[896],"vvdailypress.com":[896],"wausaudailyherald.com":[896],"ydr.com":[896],"fantasytagtree.com":[898,899],"onlinepngtools.com":[900],"vid2faf.site":[901,902,903],"movies2watch.ru":[902],"saikaiscans.net":[906],"gdrivedescarga.com":[907],"xhvictory.com":[908],"xhwide5.com":[908],"270towin.com":[909],"mathcrave.com":[910],"thethings.com":[911,912],"wrosinski.pl":[913],"arras.io":[915],"puzzle-words.com":[916],"puzzle-lits.com":[916],"puzzle-pipes.com":[916],"puzzle-stitches.com":[916],"puzzle-sudoku.com":[916],"puzzle-bridges.com":[916],"helldivers.io":[917],"solarmagazine.nl":[923],"archon.gg":[924],"cnblogs.com":[925],"streamruby.com":[926],"astro-cric.pages.dev":[927],"tnt2-cricstreaming.pages.dev":[927],"wlo-cricstreamiing.pages.dev":[927],"blindhelp.net":[931],"loverslab.com":[932],"zalukaj.io":[933],"bangbros.com":[934],"erzsebetvaros.hu":[936],"napiszar.com":[937],"androidcentral.com":[938],"golfmonthly.com":[938],"guitarplayer.com":[938],"whatculture.com":[938],"allen.in":[939],"investidor10.com.br":[942],"streamdumpling.cyou":[943],"hd.kinopoisk.ru":[944],"www.kinopoisk.ru":[944]},"not":{}});
