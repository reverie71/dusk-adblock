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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","gdpr-cookie-notice-center-loaded","","stay"],["removeClass","no-scroll","body","stay"],["removeClass","unreadable-display","","stay"],["cookieAndReload",".AspNet.Consent","no","",""],["cookieAndReload",".AspNet.Consent","yes","",""],["cookie","ARE_FUNCTIONAL_COOKIES_ACCEPTED","true","",""],["cookie","ARE_MARKETING_COOKIES_ACCEPTED","true","",""],["cookie","ARE_REQUIRED_COOKIES_ACCEPTED","true","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_Functional","0","",""],["cookie","AUDI_ENSIGHTEN_PRIVACY_MODAL_LOADED","1","",""],["cookie","AcceptAnalyticsCookies","false","",""],["cookie","AcceptFunctionalCookies","true","",""],["cookie","AcceptNonFunctionalCookies","false","",""],["cookie","AcceptedCookieCategories","1","",""],["cookie","AcceptedCookies","true","",""],["cookie","CM_BANNER","false","",""],["cookie","CP_ESSENTIAL","1","",""],["cookie","CP_PREFERENCES","1","",""],["cookie","CakeCookie[cookie_consent_eb]","1","",""],["cookieAndReload","CookieConsent","Necessary","",""],["cookie","CookieConsent","mandatory","",""],["cookie","CookieDisclaimer","1","",""],["cookieAndReload","CookiePolicyAll","1","",""],["cookie","CookiePolicyComf","no","",""],["cookie","CookiesAccept","accept","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","EASYJET_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","EASYJET_ENSIGHTEN_PRIVACY_MODAL_VIEWED","1","",""],["cookie","EASYJET_ENSIGHTEN_PRIVACY_easyJet_Marketing","0","",""],["cookie","EU_COOKIE_LAW_CONSENT","true","",""],["cookie","GBaseConsent","0","",""],["cookie","GBaseConsentToAnalytics","0","",""],["cookie","GDPR","9","",""],["cookie","GDPR_LEVEL","1","",""],["cookie","GDPR_VERSION","1","",""],["cookie","Hotjar","false","",""],["cookie","MSC_Cookiebanner","false","",""],["cookieAndReload","Niko-NikoEu#Consent","true","",""],["cookie","Niko-NikoEu#Functional","true","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","PVH_COOKIES_GDPR","Accept","",""],["cookie","PVH_COOKIES_GDPR_ANALYTICS","Reject","",""],["cookie","PVH_COOKIES_GDPR_SOCIALMEDIA","Reject","",""],["cookie","RSCOMPONENTS_ENSIGHTEN_PRIVACY_Analytics","0","",""],["cookie","RSCOMPONENTS_ENSIGHTEN_PRIVACY_BANNER_LOADED","1","",""],["cookie","RSCOMPONENTS_ENSIGHTEN_PRIVACY_BANNER_VIEWED","1","",""],["cookie","RgpdBanner","1","",""],["cookie","TPR_Cookie_CONSENT","Reject","",""],["cookie","__cookie_consent","false","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","__prvcy","1","",""],["cookie","__toppy_consent","1","",""],["cookie","__wr_disclaimer_source","1","",""],["cookie","_coo1","1","",""],["cookie","_coo2","1","",""],["cookie","_coo3","1","",""],["cookie","_coo_seen","1","",""],["cookieAndReload","_cookieConsents","1","",""],["cookieAndReload","_gdpr","necessary","",""],["cookie","_marketing","0","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","_pc","0","",""],["cookie","_performance","0","",""],["cookie","_rguCookieConsent","0","",""],["cookie","accept-cookie","no","",""],["cookie","accept-cookies","true","",""],["cookie","acceptCookies","true","",""],["cookie","acceptPrivacy","true","",""],["cookie","accept_cookies","accepted","",""],["cookie","acceptcookies","false","",""],["cookie","acceptedCookies","checked","",""],["cookieAndReload","accepted_cookies","true","",""],["cookieAndReload","acris_cookie_acc","1","",""],["cookie","adult_confirm","1","",""],["cookie","advertising-cookie-consent","denied","",""],["cookie","airTRFX_cookies","accepted","",""],["cookie","akasaairCookie","accepted","",""],["cookie","alertCookie","true","",""],["cookie","allow-cookie","1","",""],["cookie","allowAnalyticalCookies","false","",""],["cookie","allowCookie","1","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookie","allowTracking","false","",""],["cookie","allow_cookie","false","",""],["cookieAndReload","allowcookies","1","",""],["cookie","amcookie_allowed","1","",""],["cookie","amnesty-cookies","000","",""],["cookie","analyticsConsent","false","",""],["cookie","analyticsCookiesAllowed","false","",""],["cookie","atl-gdpr-consent","0010000","",""],["cookie","av-cookieConsent","false","",""],["cookieAndReload","bannerDissmissal","true","",""],["cookie","c_aceitaAnaliticos","false","",""],["cookie","c_aceitaFuncionais","false","",""],["cookie","c_aceitaNecessarios","true","",""],["cookie","c_aceitaPublicitarios","false","",""],["cookie","ce-cookie","N","",""],["cookie","cf_consent","false","",""],["cookie","ckies_cloudflare","allow","",""],["cookie","ckies_facebook_pixel","deny","",""],["cookie","ckies_google_analytics","deny","",""],["cookie","ckies_paypal","allow","",""],["cookie","ckies_web_store_state","allow","",""],["cookie","ckies_youtube","allow","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","coco","00011","",""],["cookieAndReload","cok","1","",""],["cookie","configured_cookie_consents","0","",""],["cookie","confirm_cookies","1","",""],["cookie","consent","accepted","",""],["cookie","consent","functional","",""],["cookie","consent-cookie","1","",""],["cookie","consent-cookie-popup","1","",""],["cookie","consent-cookies","1","",""],["cookie","consentAll","0","",""],["cookie","consentAll","1","",""],["cookie","consent_analytics","false","",""],["cookie","consent_functional","true","",""],["cookie","consent_glassbox","false","",""],["cookie","consent_mktg","false","",""],["cookie","consent_seen","1","",""],["cookie","consent_social","false","",""],["cookie","consented","false","",""],["cookie","contentPersonalisationCookies","false","",""],["cookie","cookie-accepted","true","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-bar","no","",""],["cookieAndReload","cookie-consent","1","",""],["cookie","cookie-consent","true","",""],["cookie","cookie-functional","1","",""],["cookie","cookie-optin","true","",""],["cookieAndReload","cookie-permission","0","",""],["cookie","cookie-policy","true","",""],["cookie","cookie-preference","1","",""],["cookie","cookie-preference_renew10","1","",""],["cookie","cookie-preferences-analytics","no","",""],["cookie","cookie-preferences-marketing","no","",""],["cookie","cookie-preferences-submitted20190710","true","",""],["cookie","cookie-preferences-technical","yes","",""],["cookie","cookie-settings","reject","",""],["cookie","cookieAcknowledged","true","",""],["cookie","cookieBanner","false","",""],["cookieAndReload","cookieBannerConfirmed","0","",""],["cookie","cookieBannerHidden","true","",""],["cookie","cookieConsent","necessary","",""],["cookie","cookieConsent","rejected","",""],["cookie","cookieConsentAnalyticsGranted","0","",""],["cookie","cookieConsentClosed","true","",""],["cookie","cookieConsentGranted","1","",""],["cookie","cookieConsentMarketingGranted","0","",""],["cookie","cookieConsentUserdata","0","",""],["cookie","cookieControl","true","",""],["cookie","cookieControlPrefs","essential","",""],["cookie","cookieDeclined","1","",""],["cookie","cookieHidden","true","",""],["cookie","cookieModal","false","",""],["cookie","cookieModalShown","true","",""],["cookie","cookiePolicy","4","",""],["cookie","cookiePolicy","true","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookieTechnical","1","",""],["cookie","cookieThirdParty","0","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_banner","closed","",""],["cookie","cookie_consent","1","",""],["cookieAndReload","cookie_consent","1","",""],["cookie","cookie_consent_group_technical","1","",""],["cookie","cookie_consent_level","1","",""],["cookieAndReload","cookie_gdpr","true","",""],["cookie","cookie_layer","1","",""],["cookieAndReload","cookie_pref_accept","1","",""],["cookie","cookie_pref_analytics","0","",""],["cookie","cookie_preference","functional","",""],["cookie","cookie_preferences_set","true","",""],["cookie","cookie_privacy_level","required","",""],["cookie","cookie_warning","1","",""],["cookie","cookiebanner","0","",""],["cookie","cookiebar","1","",""],["cookie","cookieconsent","no","",""],["cookie","cookieconsent","true","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookieconsent_status_new","1","",""],["cookie","cookiehinweis1","1","",""],["cookieAndReload","cookiehinweisnew","2","",""],["cookie","cookiemonster-gdpr","1","",""],["cookie","cookiepolicyinfo_new","true","",""],["cookie","cookiergpdjnz","1","",""],["cookie","cookies-accepted","true","",""],["cookie","cookiesAccepted","3","",""],["cookie","cookiesAccepted","false","",""],["cookie","cookiesAccepted","true","",""],["cookie","cookiesApproved20231","true","",""],["cookie","cookiesConsent","reject","",""],["cookie","cookiesPrivacy","false","",""],["cookieAndReload","cookies_accepted","true","",""],["cookie","cookies_aceptadas","0","",""],["cookieAndReload","cookies_aceptadas","true","",""],["cookie","cookies_allowed","yes","",""],["cookie","cookies_message_bar_hidden","true","",""],["cookie","cookies_ok","true","",""],["cookie","cookiesacceptedGDPR","false","",""],["cookie","cookiesettings_status","allow","",""],["cookie","ctc_rejected","1","",""],["cookie","cvc","true","",""],["cookieAndReload","daimant_collective","accept","",""],["cookie","dbk_cookie_acceptance","declined","",""],["cookieAndReload","defra-cookie-banner-dismissed","true","",""],["cookie","disclaimer-saved","1","",""],["cookie","disclaimeragreed","true","",""],["cookie","dismissCookieBanner","true","",""],["cookie","dw_is_new_consent","true","",""],["cookie","eika_consent_marketing","false","",""],["cookie","eika_consent_set","true","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","essential","true","",""],["cookie","eu_cookies_acknowledged","true","",""],["cookie","ew_cookieconsent","1","",""],["cookie","ew_cookieconsent_optin_a","true","",""],["cookie","ew_cookieconsent_optin_b","true","",""],["cookie","externalVideosEnabled","true","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","fp_policy","1","",""],["cookie","functionalCookies","true","",""],["cookie","ga","false","",""],["cookie","ga-disable-UA-xxxxxxxx-x","true","",""],["cookie","ga_consentement","0","",""],["cookie","gatsby-gdpr-google-tagmanager","true","",""],["cookieAndReload","gdpr-agree-cookie","1","",""],["cookie","gdpr-consent-cookie-level2","1","",""],["cookie","gdpr-consent-cookie-level3","1","",""],["cookieAndReload","gdpr_check_cookie","accepted","",""],["cookie","gdpr_dismissal","true","",""],["cookie","gls-cookie-policy","accepted","",""],["cookie","gsbbanner","0","",""],["cookie","gsbbanner","closed","",""],["cookie","handledCookieMessage","1","",""],["cookie","has_accepted_cookies","true","",""],["cookie","hide-cookie-message","true","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hide-generic-overlay-techhive","true","",""],["cookieAndReload","hideCookieNotification","true","",""],["cookie","hide_cookies_consent","1","",""],["cookie","hife_eu_cookie_consent","1","",""],["cookie","hs_cookieconsent","true","",""],["cookie","i_c_a","true","",""],["cookie","i_cm_a","false","",""],["cookie","i_sc_a","false","",""],["cookie","infoCookieUses","true","",""],["cookieAndReload","is_allowed_client_traking_niezbedne","1","",""],["cookie","kinemaster-cookieconstent","1","",""],["cookie","kmaCookiesCode2","0","",""],["cookie","kmaCookiesSaved","1","",""],["cookie","kscookies","true","",""],["cookieAndReload","layerCookie","true","",""],["cookie","lopd_medicion","2","",""],["cookie","luci_CC_21d2ab3d-5676-4eb9-aec5-7703f1e15058","true","",""],["cookie","luci_CC_95973f7b-6dbc-4dac-a916-ab2cf3b4af11","true","",""],["cookie","luci_gaConsent_21d2ab3d-5676-4eb9-aec5-7703f1e15058","false","",""],["cookie","luci_gaConsent_95973f7b-6dbc-4dac-a916-ab2cf3b4af11","false","",""],["cookie","mCs-chk","1","",""],["cookie","marketingCookies","false","",""],["cookie","mnd-cookie-accepted-feierstoffde-54","1","",""],["cookie","modalPolicyCookieNotAccepted","notaccepted","",""],["cookie","mos_cookie","true","",""],["cookie","moz-consent-pref","yes","",""],["cookie","msg_cookie_CEX","true","",""],["cookie","necessary","true","",""],["cookie","nhm-functional-202308","1","",""],["cookie","nhm-marketing","0","",""],["cookie","nhm-performance","0","",""],["cookie","notice_preferences","2","",""],["cookie","nov_rgpd_cookie_opt","1","",""],["cookie","ovation.v20231006.essentials","1","",""],["cookieAndReload","ovation.v20231006.essentials","1","",""],["cookie","pc234978122321234","1","",""],["cookie","performance-cookie-consent","denied","",""],["cookieAndReload","plg_cp","1","",""],["cookieAndReload","plg_system_djcookiemonster_informed","1","",""],["cookie","plosCookieConsentStatus","false","",""],["cookieAndReload","privacy-notification","1","",""],["cookieAndReload","privacy-statement-accepted","true","",""],["cookie","privacyAccepted","true","",""],["cookieAndReload","privacyCookie","1","",""],["cookieAndReload","privacyPolicyAccept","1","",""],["cookie","privacy_consent","1","",""],["cookieAndReload","privacy_policy_agreement","7","",""],["cookieAndReload","privacy_popup","true","",""],["cookie","privacy_setting","100","",""],["cookie","promptCookies","1","",""],["cookie","pum-937","true","",""],["cookie","ris_cookie_setting","1","",""],["cookieAndReload","rodo","1","",""],["cookie","set-cookie","cookieAccess","","1"],["cookie","sfConsent","denied","",""],["cookie","shb-consent-cookies","false","",""],["cookie","sscm_consent_widget","1","",""],["cookie","statisticalCookies","false","",""],["cookie","statistics","false","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","terms-accepted","true","",""],["cookieAndReload","terms_agreement_popup_agreed","true","",""],["cookie","tos_consent","allow","",""],["cookie","toutv_cookies_usage_production","1","",""],["cookie","userCookieConsent","true","",""],["cookie","user_cookie_consent","true","",""],["cookie","user_gave_consent","1","",""],["cookie","user_gave_consent_analytics","0","",""],["cookie","valCookie1","1","",""],["cookie","video","true","",""],["cookie","viewedCookieDisclaimer","true","",""],["cookie","vw_mms_hide_cookie_dialog","1","",""],["cookie","wasp-cookies-consent","false","",""],["cookie","web-cookies","2","",""],["cookie","wed_cookie_info","1","",""],["cookie","wikiwand.cookies.consent","true","",""],["cookie","wow-modal-id-1","yes","",""],["cookieAndReload","wwwbf[appi]","1","",""],["cookieAndReload","xn_cookieconsent","false","",""],["cookie","zaraz-consent","1","",""],["cookieAndReload","cookie_accepted","1"],["cookieAndReload","marketing_cookie_agree","false"],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["local","201805-policy|accepted","1"],["local","CookieConsent_v2","false"],["local","CustomCookieBannerAcceptIntent","true"],["local","SHOW_COOKIE_BANNER","no"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","accept-jove-cookie","1"],["local","acceptCookies","true"],["local","accept_cookie_policy","true"],["local","agreeToCookie","false"],["local","amu_cookie_consent","1"],["local","anitrend_analytics_consent","denied"],["local","banner","true"],["local","cn","true"],["local","connect-wallet-legal-consent","true"],["local","consentAccepted","true"],["local","consentCookie","true"],["local","consent_popup","1"],["local","cookie-consent-banner","declined"],["local","cookieAccepted","true"],["local","cookieBannerShown","true"],["local","cookieConsent","1"],["local","cookieConsent","denied"],["local","cookieConsent","false"],["local","cookieConsent","true"],["local","cookieConsentV2","1"],["local","cookieInfoDismissed","true"],["local","cookie_consent","rejected"],["local","cookies-accepted","true"],["local","cookies-agreed-sellers-external-HC","true"],["local","cookies-policy-accepted","true"],["local","cookies-preference","1"],["local","cookies-product","NO"],["local","cookies-selected","true"],["local","cookiesAcknowledged","1"],["local","cookiesConsent","1"],["local","cookies_accepted","yes"],["local","cookies_marketing_consent","false"],["local","cookies_necessary_consent","true"],["local","cookies_statistics_consent","false"],["local","dnt_message_shown","1"],["local","enableCookieBanner","false"],["local","firstVisit","false"],["local","gdpr","0"],["local","gdpr_cookie","accepted"],["local","hasAcceptedCookies","true"],["local","isAcceptCookiesNew","true"],["local","isAllowCookies","true"],["local","isCookiePoliceAccepted","1"],["local","isCookiesAccepted","true"],["local","isCookiesNotificationHidden","true"],["local","lw-accepts-cookies","true"],["local","marketingConsentAccepted","false"],["local","necessary_cookie_confirmed","true"],["local","neoCookiesAdvertisingConsent","1"],["local","neoCookiesPerformanceConsent","1"],["local","nonli_google_analytics_consent","denied"],["local","os_consent","denied"],["local","pg-accept-cookies","true"],["local","set_cookie_stat","false"],["local","set_cookie_tracking","false"],["local","should_display_cookie_banner_v2","false"],["local","showCookies","NO"],["local","sup_gdpr_cookie","accepted"],["local","terms","true"],["local","tiao:analytics-consent","denied"],["local","tracking-state-v2","deny"],["local","userDeniedCookies","1"],["local","wbdLTP","true"],["local","wbx__cookieAccepted","true"],["session","cookieConfirmed","true"],["session","cookieMessageDisagree","true"],["session","dismissedTrackingBanner","true"],["session","fa-games-consent-given","true"],["stopScript","document.createElement","admiral"],["removeClass","with-featherlight","","stay"],["removeClass","wcc-popup-overflow","body","stay"],["cookieAndReload","ckies_google_analytics","deny","",""],["cookie","ckies_stripe","allow","",""],["cookie","aktifit-che-cookie-categories","essential","",""],["cookie","dessert-italia-ita-cookie-categories","essential","",""],["cookie","gerber-che-cookie-categories","essential","",""],["cookie","jogurt-pur-che-cookie-categories","essential","",""],["cookie","kaltbach-che-cookie-categories","essential","",""],["cookie","scharfer-maxx-che-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-at_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-be_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-fi_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-it_cookies_consent_allowlist","0","",""],["cookie","pasticceria-quadrifoglio-ita-cookie-categories","essential","",""],["cookie","KSW-Cookie","false","",""],["cookieAndReload","c24consent","f","",""],["cookie","cookie_consent_set","1","",""],["set","realCookieBanner","{}"],["removeClass","show--consent","body","stay"],["cookie","cookiesConsent","1","",""],["cookie","cookiesPreferences","0","",""],["cookie","cookiesStatistics","0","",""],["set","xv.disclaimer.displayCookiePopup","noopFunc"],["cookie","show-cookie-banner","1","",""],["set","Didomi","noopFunc"],["removeClass","onetrust-banner-open","","stay"],["cookie","Consent","0","",""],["cookie","cookie-bar","hide","",""],["cookie","cookie-settings-social","false","",""],["cookie","cookie-settings-statistics","false","",""],["cookieAndReload","analytics_storage","denied","",""],["removeText","script","realCookieBanner"],["set","realCookieBanner","undefined"],["cookie","essentialsCookies","true","",""],["cookie","internalCookies","false","",""],["local","cookieConsent","necessary"],["cookie","bdp_use_cookies","notagree","",""],["cookie","hh_cookie_consent","{\"v\":1,\"a\":false,\"m\":false,\"t\":$now$}"],["cookie","euconsent-v2","CPt3fQAPt3fQACNAFAENDLCgAAAAAAAAACiQAAAOCgDAB-AIsAZ8A6QDBAHBAAAA.YAAAAAAAAAAA","1year"],["cookie","tracking-opt-in-status","rejected","1year"],["cookie","addtl_consent","1~","1year"],["cookie","myscript","{%22acceptance%22:true%2C%22analytics%22:false}"],["cookie","tm_cookie_setting","Analytics","","","reload","1"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","consent","%7B%22level%22%3A%5B%22necessary%22%5D%2C%22revision%22%3A0%2C%22data%22%3A%7B%22id%22%3A%22DarYF7gx7v%22%7D%2C%22rfc_cookie%22%3Atrue%7D"],["cookie","fixami.app_state","eyJzdGF0ZSI6eyJpc1RheEluY2x1ZGVkIjp0cnVlLCJpc0ZpcnN0VmlzaXQiOnRydWUsImlzQ3VzdG9tZXJTZXJ2aWNlTW9kYWxPcGVuIjpmYWxzZSwiYWNjZXB0ZWRDb29raWVzIjoiMCIsImhhc0FjY2VwdGVkQ29va2llcyI6dHJ1ZSwiaGFzQWNjZXB0ZWRNYXJrZXRpbmdDb29raWVzIjp0cnVlLCJoYXNBY2NlcHRlZFN0YXRpc3RpY3NDb29raWVzIjp0cnVlfSwidmVyc2lvbiI6MH0="],["cookie","euconsent-v2","CP2KIMAP2KIMAAHABBENAcEgAAAAAAAAAAiQAAAAAAEEoAMAARBqDQAYAAiDUKgAwABEGopABgACINQ6ADAAEQaiEAGAAIg1BIAMAARBqGQAYAAiDUAA.YAAAAAAAAAAA","1year","","domain","softonic.pl"],["cookie","cookies-consent","agree"],["click",["button[aria-label=\"close button\"]"],"","1000"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["click",[".accept[onclick=\"cmpConsentWall.acceptAllCookies()\"]"],"","1000"],["cookie","gsbbanner","closed"],["cookie","CONSENTMGR","c14:1|c1:0|c2:0|c3:0|c4:0|c5:0|c6:0|c7:0|c8:0|c9:0|c10:0|c11:0|c12:0|c13:0|c15:0|ts:1721686992938|consent:true","","","domain","eurostar.com"],["cookie","user-cookie-preferences","{%22necessary-cookies%22:true%2C%22marketing-advertising-cookies%22:false%2C%22functional-cookies%22:false%2C%22analytics-cookies%22:false}","","","domain","virgin.com"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:0%7Cc4:0%7Cts:$now$%7Cconsent:true"],["cookie","userConsent","%7B%22marketing%22%3Afalse%2C%22version%22%3A%225%22%7D","","","domain","lebenslauf.com"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","brandcrowd-cookie-consent","%7B%22advertisingStorage%22%3Afalse%2C%22analyticsStorage%22%3Afalse%2C%22advertisingUserData%22%3Afalse%2C%22advertisingPersonalization%22%3Afalse%7D"],["cookie","rev_cookie_consent","{%22preferences%22:false%2C%22analytics%22:false%2C%22advertising%22:false}","","","domain","revolut.com"],["cookie","FINNAIR_COOKIE_CONSENTS","W3siY29uc2VudFRleHRJZCI6ImYtY29va2llcy1hbmFseXRpY3MiLCJlZmZlY3RpdmVGcm9tIjoxNzAxNjQwODAwMDAwLCJjb25zZW50U3RhdHVzIjoiZGVjbGluZWQifSx7ImNvbnNlbnRUZXh0SWQiOiJmLWNvb2tpZXMtcGVyc29uYWxpemF0aW9uIiwiZWZmZWN0aXZlRnJvbSI6MTUyMjUzMDAwMDAwMCwiY29uc2VudFN0YXR1cyI6ImRlY2xpbmVkIn0seyJjb25zZW50VGV4dElkIjoiZi1jb29raWVzLWFkdmVydGlzaW5nIiwiZWZmZWN0aXZlRnJvbSI6MTcwODYzOTIwMDAwMCwiY29uc2VudFN0YXR1cyI6ImRlY2xpbmVkIn1d"],["cookie","FINNAIR_COOKIE_ID","l-d3a86210-7bdf-41eb-bc29-9c233e0f4c9c"],["cookie","cookieconsent","saved=1&functional=0&analytics=0&marketing=0","","","reload","1"],["cookie","nwc","!adsense=false!gajs=false!addthis=false","1year"],["click",["button[data-t=\"rejectAll\"]"],"","1000"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","cookie_consent","%7B%22consent%22:true,%22options%22:%5B%5D%7D"],["cookie","isp_consent","{\"v\":1,\"ts\":$now$,\"f\":0,\"e\":0,\"m\":0,\"a\":0}"],["cookie","cookiesjsr","{\"base\":false,\"functional\":false,\"google_tag_ads\":false,\"recaptcha\":false,\"gtag\":false}"],["click",["xpath://div[@id=\"__next\"]/div[@class=\"Toastify\"]/following-sibling::div[1]//button[text()=\"Required only cookies\"]"]],["click",["button#tarteaucitronAllDenied2"],"","1600"],["cookie","_uoeCookiePrefsV4","eyJuZWNlc3NhcnkiOnRydWUsInBlcmZvcm1hbmNlIjpmYWxzZSwiYWR2ZXJ0aXNpbmciOmZhbHNlfQ=="],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["local","notifications-ls","{\"state\":{\"isCookieNotified\":true},\"version\":0}"],["click",[";xpath:/html/body/div[@data-is-layer-marker]//div[@role=\"dialog\"]//button[contains(.,\"Reject all cookies\")]"]],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0003%3A1%2CSPD_BG%3A1%2CC0002%3A1%2CC0004%3A1%2CC0005%3A1","","","reload","1"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",[".accept-all"]],["cookie","cad","$now$"],["cookie","cc","2.4"],["cookie","cp",".16.21."],["cookie","cva","W2.0"],["cookie","ubs_cookie_settings_2.0.4","0-2-1"],["cookie","_iub_cs-30166201","%7B%22timestamp%22%3A%222023-09-28T08%3A20%3A53.130Z%22%2C%22version%22%3A%221.51.0%22%2C%22purposes%22%3A%7B%221%22%3Atrue%2C%222%22%3Afalse%2C%223%22%3Atrue%2C%224%22%3Afalse%2C%225%22%3Afalse%7D%2C%22id%22%3A30166201%2C%22cons%22%3A%7B%22rand%22%3A%22e747e3%22%7D%7D"],["cookie","the_green_city","[%22preference%22%2C%22technical%22]"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"5\":false,\"6\":true}"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["cookie","cookie_consent","custom-functional"],["click",[".iubenda-cs-customize-btn","#iubFooterBtn"]],["click",["#pubtech-cmp #pt-close"]],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","_consent_cookie","{\"services\":[\"jwp\",\"twitter\"]}"],["click",["button[title=\"Accepter\"]"]],["cookie","eupubconsent-v2","CP4mi7gP4mi7gAcABBENAjEgAAAAAAAAACiQAAAAAAAA.YAAAAAAAAAAA"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A0%2CV2STACK42%3A0","1year"],["cookie","CONSENTMGR","c1:1%7Cc2:0%7Cc3:1%7Cc4:0%7Cts:1706835520229%7Cconsent:true"],["cookie","cookie-management-status","{\"analytics\":false,\"functional\":true,\"strictlyNecessary\":true}"],["cookie","cookie-management-preferences-set","true","",""],["cookie","cookie-management-version","1","",""],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["local","partner-cookies","{\"value\":{\"isAnalyticsCookies\":false,\"isFunctionalCookies\":true}}"],["click",["button[onclick=\"Didomi.setUserAgreeToAll();\"]"],"","1800"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["cookie","UN_cookie_consent_v2","{\"marketing\":0,\"statistics\":0,\"personalization\":0,\"time\":1}","","","reload","1"],["click",["button[data-label=\"Weigeren\"]"],"","500"],["cookie","cc_cookie","{\"level\":[\"tecnici\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false}"],["click",["button.cookie-decline-all"],"","1800"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["click",["#usercentrics-cmp-ui >>> button[data-action-type=\"deny\"]"],"","1000"],["cookie","pwd-cookie-consent","0,1"],["cookie","CCP","{\"publicuser\":{\"cat2\":\"off\",\"cat3\":\"off\",\"cat4\":\"off\"}}"],["cookie","consentUUID","e4fe2f39-dea0-4d85-b59e-943f634018b9_32_33_38"],["cookie","consentUUID","80144095-b83e-4810-8fa7-7f9099ca6339_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["removeClass","fn-sp","body","stay"],["local","gtagConsents","{\"ad_personalization\":\"denied\",\"analytics_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_storage\":\"denied\"}"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","wnet_vppa_assent","{\"choice\":\"decline\",\"expires\":1}"],["click",["button[title=\"Alles akzeptieren\"]"],"","1000"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["click",["span#idxrcookiesKO"],"","1000"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","GSK_CONSENTMGR","c1:0%7Cc2:1%7Cc3:0%7Cc4:0%7Cc5:0%7Cc6:1%7Cc7:0%7Cc8:0%7Cc9:0%7Cc10:0%7Cc11:0%7Cc12:1%7Cc13:1%7Cc14:0%7Cc15:0%7Cts:1726229678052%7Cconsent:true%7Cid:0191eb4d9db7005233a45cef34fc0406f001a06700f1c"],["click",["button#btn-gdpr-accept"],"","1500"],["set","Object.prototype.hasConsent","trueFunc"],["set","cmp_autoreject","true"],["stopTimeout","checkPURLayerMustBeShown"],["click",["custom-button[id=\"consentAccept\"]"],"","1000"],["local","acceptedCookies","{\"\":false,\"AMCV_###@AdobeOrg /\":true,\"AMCVS_###@AdobeOrg\":true,\"APISID, HSID, SAPISID, SID ja SSID cookies\":true,\"(auch GTM)\":true,\"NID cookie\":true,\"SIDCC cookie\":true,\"Youtube cookies\":true,\"mbox\":true,\"consent_adform\":false,\"consent_adobeanalytics\":false,\"consent_adobetarget\":false,\"consent_googleanalytics\":false,\"consent_googleads\":false,\"consent_facebook\":false,\"consent_giosg\":false,\"consent_nid\":true}"],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["cookie","luCookieConsent","{\"analyticsConsent\":false,\"marketingConsent\":false,\"expires\":\"1\"}"],["cookie","PRADACONSENT_V3","c1:0|c3:0|c6:0|c9:1|ts:1732678796088|consent:true|id:01936bb4433700035e746aa2453d0406f002006700995"],["click",["button[id=\"teal-consent-prompt-submit\"]"],"","1000"],["click",["button[title=\"SAVE AND EXIT\"]"]],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["a.cmptxt_btn_yes"]],["click",[".cmp-accept"],"","2500"],["click",[".cmp-accept"],"","3500"],["click",["[data-testid=\"consent-necessary\"]"]],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["click",["button.onetrust-close-btn-handler"],"","1000"],["click",["div[class=\"t_cm_ec_reject_button\"]"],"","1000"],["click",["a.hi-cookie-continue-without-accepting"],"","1500"],["local","wbdLTP","687f8fa8"],["click",["a[id=\"consent_prompt_decline\"]"],"","1000"],["click",["button[id=\"cm-acceptNone\"]"],"","1000"],["click",["button.brlbs-btn-save"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["cookie","cookiemanager","{\"essential\":1,\"external\":0,\"statistic\":0,\"marketing\":0}"],["click",["button[title=\"Ich bin einverstanden\"]"],"","","1000"],["cookie","cpc_en_ww","eyJhIjoxLCJtIjoxLCJ2IjoxLjl9"],["click",[".gdpr-modal .gdpr-btn--secondary",".gdpr-modal .gdpr-modal__box-bottom-dx > button.gdpr-btn--br:first-child"]],["click",["button[title=\"Akzeptieren & Weiter\"]"],"","1000"],["cookie","AcceptedCookies","[\"essential\"]"],["cookie","cookie_consent","{\"functional\":true,\"analytics\":false}"],["click",["button#ensRejectAll"],"","1500"],["click",["button[aria-label=\"Accept functional cookies only\"]"],"","1000"],["cookie","tf_respondent_cc","{\"groups\":[],\"timestamp\":\"1\"}"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["cookie","klett_cookie_consent","{%22statistiken%22:false}"],["click",["button.js-deny"],"","1500"],["click",["a.cookie-consent--reject-button"],"","1000"],["click",["button.cm-btn-accept"],"","1000"],["click",["button[data-testid=\"cookie-popup-reject\"]"],"","1000"],["click",["button#truste-consent-required"],"","1000"],["cookie","cookie-agreed-version","1.0.0"],["click",[".open_modal .modal-dialog .modal-content form .modal-header button[name=\"refuse_all\"]"],"","1000"],["click",["button[id=\"ketch-banner-button-secondary\"]"],"","1000"],["click",["label[for=\"ok\"]"],"","500"],["click",["button.payok__submit"],"","750"],["click",["input[name=\"pill-toggle-external-media\"]"],"","500"],["click",["button.p-layer__button--selection"],"","750"],["cookie","cs-cookie-banner","|essential|"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["click",["button.js-accept-cookies-button"],"","1000"],["click",["button[title=\"Jag godkänner\"]"],"","1000"],["click",["button#popin_tc_privacy_button"],"","1000"],["cookie","noticeCookie","{\"cookieNeeded\":true,\"cookiePerfomance\":true,\"cookieFunctionality\":false,\"cookieTargeted\":false,\"cookieSocial\":false}"],["click",["button[data-role=\"necessary\"]"],"","1000"],["click",["button[aria-label=\"Accepter kun de nødvendige cookies\"]"],"","1000"],["click",["cookie-consent-element >>> button[aria-label=\"Accepter kun de nødvendige cookies\"]"],"","1000"],["cookie","ty-cookies","{\"necessary\":true,\"performance\":false,\"functional\":false,\"advertising\":false,\"visitor_guid\":\"1\"}"],["click",["button#hs-eu-decline-button"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookie-concent","{\"marketing\":false,\"statistics\":false}"],["click",[".logoContainer > .modalBtnAccept"],"","1000"],["click",["button.js-cookie-banner-decline-all"],"","1000"],["click",["button.cmplz-deny"],"","1000"],["cookie","_cookie-consent","{\"version\":\"1\",\"consent\":\"yes\",\"categories\":[]}"],["cookie","cookie_consent","{\"required_cookies\":\"true\",\"permanent_cookies\":\"false\",\"statistics_cookies\":\"false\",\"marketing_cookies\":\"false\"}","","","reload","1"],["click",["button.js-acceptNecessaryCookies"],"","1000"],["cookie","cookiesConsent","{\"technical\":true,\"personalization\":false,\"analytics\":false}"],["click",["button[class=\"amgdprcookie-button -decline\"]"],"","3000"],["cookie","cookieConsent","{\"essential\":1,\"statistics\":0,\"advertisement\":0}"],["cookie","orejime","{\"strictly_necessary\":true,\"tracking\":false,\"youtube\":true,\"dailymotion\":true,\"Facebook\":true}"],["cookie","bm-cookies-settings-v2","{\"basic\":true,\"functional\":false,\"analytic\":false}"],["click",["button#shopify-pc__banner__btn-decline"],"","1000"],["click",["button[data-testid=\"reject-all-cookies-button\"]"],"","1000"],["cookie","cookieConsent","{\"functional\":true,\"security\":true,\"analytics\":true,\"marketing\":false,\"personalization\":false,\"ad_personalization\":false,\"ad_user\":false}"],["click",["button#c-s-bn"],"","1000"],["click",["button#c-rall-bn"],"","1000"],["cookie","_consentik_cookie","[{\"categoriesSelected\":[]}]"],["click",["button#btn-accept-banner"],"","1000"],["click",["button[type=\"submit\"].btn--cookie-consent"],"","1000"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","elgrafico_com_ar","{\"consent\":\"ca\"}"],["cookie","cookiesjsr","{\"functional\":false,\"analytics\":false,\"comscore\":false,\"video\":true,\"cookies_publicitarias\":false}"],["click",["button.primary"],"","1000"],["cookie","cookie_consent_consent","gived"],["click",["a.cc-deny"],"","1000"],["click",["button#cookieconsent-banner-accept-necessary-button"],"","1000"],["cookie","air_cookie_consent","{\"1\":true,\"2\":false,\"3\":false,\"4\":false}"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["click",["label[for=\"privacy_pref_optout\"]"],"","800"],["click",["div#consent_prompt_submit"],"","1000"],["click",["a[onclick=\"cmp_pv.cookie.saveConsent('onlyLI');\"]"],"","1000"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["click",["button#popin_tc_privacy_button_2"],"","1800"],["cookie","cookieConsent","{\"necessary\":\"1\",\"statistics\":\"0\",\"advertising\":\"0\"}","","","reload","1"],["click",["button.swal2-cancel"],"","1000"],["click",["button[title=\"Agree and continue\"]"],"","1000"],["click",["span.gmt_refuse"],"","1000"],["click",["a#CookieBoxSaveButton"],"","1000"],["cookie","VisitorCookieSettings","{\"functional\":true,\"advertising\":false,\"tracking\":false,\"timestamp\":1}"],["click",["button#acceptPrivacyPolicy"],"","1000"],["click",["button#consent_prompt_reject"],"","1000"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["a[role=\"button\"][data-cookie-individual]"],"","3200"],["click",["a[role=\"button\"][data-cookie-accept]"],"","3500"],["click",["div[data-vtest=\"reject-all\"]"],"","1000"],["click",["button#saveChoice"],"","1000"],["click",["button.cn-decline"],"","1000"],["click",["div.tvp-covl__ab"],"","1000"],["local","consentMode","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"denied\"}"],["local","partner-cookies","{\"value\":{\"isAnalyticsCookies\":false,\"isFunctionalCookies\":false},\"expireIn\":1868839599999}"],["click",["button[data-role=\"reject-rodo\"]"],"","2500"],["cookie","CookieShow","true","",""],["cookie","CookiePreferences","[]"],["cookie","cookies-agreed","{\"essential\":true,\"ad_storage\":false,\"analytics_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false,\"version\":2}"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["local","cookieSettings","\"{\\\"necessary\\\":true,\\\"functional\\\":false,\\\"performance\\\":false,\\\"targeting\\\":false}\""],["click",["button#accept-all-gdpr"],"","2800"],["cookie","_notified_","Cookies verified:"],["click",["button#consent_config"],"","600"],["click",["button#consent_saveConfig"],"","750"],["click",["button#declineButton"],"","1000"],["click",["button.iubenda-cs-reject-btn"],"1000"],["click",["button[aria-label=\"LET ME CHOOSE\"]"],"","2000"],["click",["button[aria-label=\"Save My Preferences\"]"],"","2300"],["click",[".dsgvo-cookie-modal .content .dsgvo-cookie .cookie-permission--content .dsgvo-cookie--consent-manager .cookie-removal--inline-manager .cookie-consent--save .cookie-consent--save-button"],"","1000"],["cookie","cconsent","{\"version\":1,\"categories\":{\"necessary\":{\"wanted\":true},\"Microsoft\":{\"wanted\":false},\"Google\":{\"wanted\":false},\"Facebook\":{\"wanted\":false},\"YouTube\":{\"wanted\":false}},\"services\":[\"Microsoft\",\"analytics\",\"facebook\",\"YouTube\"]}"],["cookie","cookietype","strictly_necessary"],["cookie","bp_cookiepopup","{\"performance\":0,\"targeting\":0}"],["cookie","cookie_consent","\"preferences=-1\"","","","reload","1"],["click",["a.eu-cookie-compliance-rocketship--accept-minimal.button"],"","1000"],["local","cookiefirst-consent","{\"necessary\":true,\"performance\":false,\"functional\":false,\"advertising\":false,\"timestamp\":1,\"type\":\"category\",\"version\":\"1\"}"],["click",["button#CookieInfoDialogDecline"],"","1000"],["cookie","BokioDNT","DoNotTrack"],["click",["button[data-cookiefirst-action=\"adjust\"]"],"","600"],["click",["button[data-cookiefirst-action=\"save\"]"],"","750"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["click",["div.rgpdRefuse"],"","1000"],["click",["button.CookieModal--reject-all"],"","1000"],["cookie","cookiesjsr","{\"what_are_cookies_\":true,\"analytical_cookies\":false,\"functional\":true,\"functional_cookies\":true}"],["local","cookiePrefs","{\"cookies.notice.actioned\":true,\"cookies.marketing.accepted\":false,\"cookies.usage.accepted\":false}"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["click",["div#cookieCloseIcon"],"","1000"],["cookie","cookiebar","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"personalization_storage\":\"denied\"}"],["click",["button.button--secondary-h96aj6"],"","1000"],["cookie","cookies_and_content_security_policy","[]"],["click",["button#cookie-accept"],"","1800"],["cookie","in2cookiemodal-selection","[%22essential%22]"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["cookie","OptanonConsentInSided","C0002"],["click",["button#no_consent_btn"],"","1000"],["click",["button[aria-label=\"Nur notwendige\"]"],"","1000"],["click",["button[kind=\"purple\"]"],"","1000"],["cookie","sisu_cookie_consent","[\"necessary\"]","","","reload","1"],["cookie","cookiebanner.services.accepted","accessibility"],["cookie","cookiebanner.version","0.0.3"],["cookie","ktrack","{\"fonctionnels\":true,\"publicitaires\":false,\"statistiques\":false,\"tiers\":false}"],["click",["button#s-rall-bn"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["button[data-dismiss=\"modal\"]"],"","1500"],["click",["button.bh-cookies-popup-save-selection"],"","1000"],["click",[".cookie-footer > button[type=\"submit\"]"],"","1000"],["click",["button[title=\"Essential cookies only\"]"],"","1000"],["cookie","tarteaucitron","!gtag=false!youtube=true"],["cookie","cookieSettings","1,0,0,0"],["cookie","cookie-agreed-categories","[\"essential\"]"],["click",["button#accept-selected"],"","1000"],["click",["div#ccmgt_explicit_accept"],"","1000"],["cookie","_pandectes_gdpr","eyJzdGF0dXMiOiJjdXN0b20iLCJ0aW1lc3RhbXAiOjE3NDA0MjY0MjksInByZWZlcmVuY2VzIjo2LCJpZCI6IjY3YmNjY2JkYTNmMTg5MGNkMGQ1Mjk2YyJ9","1year"],["click",["button[data-trk-consent=\"J'accepte les cookies\"]"],"","1000"],["click",[".show.modal .modal-dialog .modal-content .modal-body button[onclick=\"wsConsentReject();\"]"],"","1000"],["click",["div.t_cm_ec_reject_button"],"","1000"],["click",[".show .modal-dialog .modal-content #essentialCookies"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["click",["button.gdpr-accept-all-btn"],"","1000"],["cookie","Tingstad.CookieConsent","StrictlyNecessary","","","reload","1"],["click",["input[value=\"I agree\"]"],"","1000"],["click",[".yn-cookies--show .yn-cookies__inner .yn-cookies__page--visible .yn-cookies__footer #yn-cookies__deny-all"],"","1000"],["click",["button.js-save-all-cookies"],"","2600"],["click",["input#popup_ok"],"","1000"],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["local","hasConsented","{\"hasConsented\":true,\"timestamp\":1}"],["cookieAndReload","cookieconsent_status","allow","",""],["click",["input[onclick=\"choseSelected()\"]"],"","1000"],["click",["a#alcaCookieKo"],"","1000"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["cookieAndReload","cookies_confirm","true"],["cookieAndReload","CookiesControl","{\"necessary\":true,\"performance\":false}"],["click",["div[class*=\"cookie\"] div button:first-of-type"]],["cookie","cookie-consent-v2","{\"necessary\":true,\"analytical\":false,\"marketing\":false,\"functional\":true}","1year"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","consent_status","analytics:false,personalization:false,marketing:false,necessary:true"],["local","cookie_bar","manually closed"],["cookieAndReload","cookie-preferences","{\"functionality\":false,\"advertising\":false,\"analytics\":false,\"socialMedia\":false,\"lastUpdated\":\"1\"}"],["cookie","cst_consent_aspects","Vimeo,Youtube,GoogleMaps"],["cookie","cst_consent_version","c7aa0590f5ea2eeb3474ac21e9bc9e3f71cc3d51","","","reload","1"],["local","cookieSettings","{\"settings\":{\"essential\":true,\"analytics\":false},\"timestamp\":$now$}"],["cookie","cookie_preferences","{\"marketing\":false,\"technical\":false}"],["click",["div.secondary"],"","1000"],["local","brawl360-consent","{\"necessary\":true,\"analytics\":false,\"advertising\":false,\"functional\":false}"],["local","brawl360-consent-timestamp","$now$"],["cookie","DDM2_cookie_management","{\"statistics\":0,\"comfort\":0,\"version\":3}"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["click",["[role=\"button\"][class*=\"366\"]"]],["click",["button.ccc-accept-button"]],["cookie","{ConsentChecked","\"userHasSetCookies\":true,\"functionalityCookies\":false,\"statisticCookies\":false,\"marketingCookies\":false}"],["click",[".message-component button[aria-label=\"Reject\"]"]],["click",[".js-cookie-accept-all-button > button"],"","4000"],["click",["when-visible:button#onetrust-reject-all-handler"]],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onselectstart"],["stopListener","","ctrlKey"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopScript","jQuery","keydown"],["stopTimeout","pop"],["stopListener","contextmenu"],["stopListener","keydown","disabledEvent"],["removeAttribute","onpaste","#tr_mesaj > td > .text-input.validate\\[required\\]"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","","mdp"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnWrite","disable_hot_keys"],["stopScript","document.onselectstart"],["stopScript","document.onmousedown"],["stopOnRead","document.ondragstart"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopScript","document.addEventListener","document.onselectstart"],["stopScript","document.oncopy"],["removeAttribute","oncontextmenu","body"],["removeAttribute","oncontextmenu|onselectstart|ondragstart"],["stopListener","scroll"],["stopOnWrite","disableSelection"],["set","disableSelection","noopFunc"],["stopListener","copy","Source"],["stopListener","copy","preventDefault"],["stopScript","document.addEventListener","contextmenu"],["set","console.clear","undefined"],["set","devtoolsDetector","undefined"],["set","document.oncontextmenu","trueFunc"],["stopOnWrite","disable_keystrokes"],["stopListener","/contextmenu|keydown/"],["removeText","script","document.onselectstart"],["stopTimeout","debugger"],["stopListener","/contextmenu|copy/"],["set","console.clear","noopFunc"],["stopListener","/contextmenu|keydown/","preventDefault"],["removeCookies","kpwc"],["stopListener","mousedown","","elements",".entry-content"],["stopScript","reEnable"],["stopScript","jQuery","wccp_pro"],["stopScript","clear_body_at_all_for_extentions"],["set","nocontext","undefined"],["set","disable_hot_keys","undefined"],["removeText","script","contextmenu"],["stopOnWrite","document.onkeydown"],["stopListener","contextmenu","_0x"],["removeText","script","wccp"],["removeText","script","console.clear"],["stopInterval","console.clear"],["stopInterval","detect"],["set","DD","trueFunc"],["removeText","script","/contextmenu|reEnable/"],["stopCall","Function.prototype.constructor","\"debugger\"","abort"],["set","devtoolsDetector.launch","noopFunc"],["set","document.onmousedown","null"],["set","document.oncontextmenu","null"],["stopListener","/cut|copy|paste|contextmenu/"],["stopListener","mousedown","undefined","elements","body"],["removeText","script","/Clipboard|oncontextmenu|wpcp|keyCode/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onload|onblur"],["removeText","style","/-webkit-user-select|webkit-appearance/"],["removeText","script","oncontextmenu"],["stopWindows","layerid","1"],["removeAttribute","onkeydown|onselectstart|oncontextmenu","body[onkeydown*=\"__cfRLUnblockHandlers\"]","complete"],["removeText","script",".preventDefault()","includes","contextmenu"],["removeText","script","'contextmenu'"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["stopOnRead","HTMLElement.prototype.oncontextmenu"],["removeAttribute","oncontextmenu|onkeydown|onselectstart","body","complete"],["set","HTMLDivElement.prototype.oncontextmenu","noopFunc"],["set","killads","true"],["session","adblock_modal_dismissed","true"],["local","adBlockerAlert_lastShown","$now$"],["session","BT_AM_SOFTWALL_DISMISSED","{\"element\":\"continue-to-site\"}"],["removeText","script","reviveScroll","excludes","self.__next"],["set","nebula.session.flags.adblock","undefined"],["stopOnWrite","adBlockDetected"],["stopScript","document.getElementById","ad-blocker"],["stopScript","jQuery","tweaker"],["set","adblock","false"],["stopTimeout","()","4000"],["stopScript","document.getElementById","block"],["stopOnWrite","loadOutbrain"],["stopOnRead","intsFequencyCap"],["stopTimeout","bioEp.showPopup"],["stopListener","/^(?:keyup|keydown)$/"],["stopTimeout","adsBlocked"],["removeText","script","/wccp|contextmenu/"],["removeText","style","/wccp|user-select/"],["stopOnRead","can_i_run_ads"],["set","hideBannerBlockedMessage","true"],["stopOnRead","_sp_.mms.startMsg"],["set","blurred","false"],["stopScript","jQuery","ai_adb"],["stopOnWrite","ABD"],["stopOnRead","adBlockDetected"],["stopTimeout","vSiteRefresher"],["answerXhr","googlesyndication"],["stopOnRead","locdau"],["stopTimeout","show"],["stopTimeout","adsbygoogle","5000"],["stopListener","/contextmenu|selectstart/"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopScript","document.getElementById","adblockerdetected"],["stopScript","$","btoa"],["removeAttribute","oncontextmenu|onselectstart"],["stopListener","/^(?:contextmenu|copy|keydown|mousedown)$/"],["stopOnRead","disable_hot_keys"],["stopOnRead","nd_shtml"],["set","mps._queue.abdetect","null"],["stopTimeout","myModal","3000"],["set","document.onkeydown","null"],["stopListener","mouseout"],["stopScript","disable_copy"],["stopScript","disable_hot_keys"],["stopOnWrite","disable_ext_code"],["stopListener","/^(?:contextmenu|dragstart|selectstart)$/"],["stopOnRead","carbonLoaded"],["stopOnRead","initAdBlockerPanel"],["stopScript","$","/getScript|error:/"],["removeAttribute","oncontextmenu|onkeydown|onselectstart","body"],["stopOnRead","b2a"],["stopScript","document.getElementById","isMoz"],["set","document.onkeypress","null"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopListener","DOMContentLoaded","rprw"],["local","rprw","$remove$"],["set","lepopup_abd_enabled",""],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopTimeout","length","3000"],["set","disableSelection","undefined"],["stopOnRead","wccp_pro_iscontenteditable"],["stopListener","/contextmenu|mousedown/","return\"undefined\""],["answerFetch","ads"],["set","document.oncontextmenu","true"],["stopTimeout","||null"],["stopOnStack","console.clear"],["set","DisDevTool","undefined"],["stopOnRead","googletag"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["set","mtGlobal.disabledAds","true"],["stopTimeout","pleaseSupportUs"],["removeText","script","XF"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["stopInterval","devtoolsDetector"],["set","ramp.addUnits","noopFunc"],["stopScript","document.onselectstart","disableselect"],["stopTimeout","adsbygoogle","2000"],["removeText","script","ab927c49cf1b"],["set","forbidDebug","noopFunc"],["stopInterval","getComputedStyle"],["stopListener","DOMContentLoaded","style.display"],["stopListener","visibilitychange","dispatch"],["cookie","leftPanelOpen","0","",""],["stopTimeout","(!0)","8000"],["cookie","firebox_3330","1","",""],["stopListener","mousedown","function(t)"],["local","android-install-modal-skipped-until","9999999999999"],["removeText","script","userData_"],["removeText","script","as_init"],["cookie","FTR_Article_PageView","2","",""],["removeText","script","/oncontextmenu|onselectstart/"],["removeText","script","/wpcp|contextmenu/"],["stopTimeout","ad-block"],["set","ad_allowed","true"],["removeCookies","adblock_counter"],["removeText","script",".onerror"],["stopTimeout",".adsbygoogle?.loaded"],["set","adblockerIsEnabled","false"]],"sites":{"al.com":[0],"comicsands.com":[0],"duffelblog.com":[0],"mlive.com":[0],"westernjournal.com":[0],"modellbau-jung.de":[1],"verpackungsstadl.ch":[1],"dmsg.de":[2],"pflegezeit-berlin.de":[2],"graziellawicki.com":[3],"tui.dk":[4],"cotedecor.com":[5],"cuisin-studio.com":[5],"equisud.com":[5],"etre-visible.local.fr":[5],"ledauphinhotel.com":[5],"leman-instruments.com":[5],"powerball.com":[6],"tiskarik.cz":[6],"umcutrecht.nl":[6],"apps.stratford.gov.uk":[7],"cineman.pl":[8,9,10],"audi.ca":[11,12,13,14],"telepizza.pt":[15,16,17],"sebgroup.com":[18],"mikrocop.com":[19],"woltair.cz":[20],"gift.be":[21,22],"enzobertini.ro":[23],"hscollective.org":[24],"shg-kliniken.de":[25],"travelinsured.com":[26],"kubikum.com":[27,28],"eda.ru":[29],"onlinelekarna.cz":[30,31,32],"silvini.cz":[30,31,32],"easyjet.com":[33,34,35,574],"microfocus.com":[36],"variaine.fi":[37,38],"marinelink.com":[39],"tippmix.hu":[40,41],"feierstoff.de":[42,234,272],"securityconference.org":[43],"niko.eu":[44,45],"oyunskor.com":[46],"spelletjes.nl":[46],"tommy.com":[47,48,49],"uk.rs-online.com":[50,51,52],"bazarchic.com":[53,66,69,702],"thepensionsregulator.gov.uk":[54],"alma.be":[55],"docs.rememberizer.ai":[56],"iftarsaati.org":[57],"toppy.be":[58],"voltafinance.com":[59],"logopaedie-balzer.de":[60,61,62,63],"centrumrowerowe.pl":[64],"notify.events":[65],"allgaeuer-wanderimkerei.de":[67],"kristallkraft-pferdefutter.de":[67],"sc.edu":[68],"rgu.ac.uk":[70],"comte.com":[71],"assos.com":[72],"fletcherzakelijk.nl":[73],"stylewe.com":[74],"freshis.com":[75],"degruyterbrill.com":[76],"pepperstone.com":[77],"e-food.gr":[78,183],"befestigungsfuchs.de":[79],"zbiornik.com":[80],"bppulse.com":[81,286],"avianca.com":[82],"akasaair.com":[83],"aphorisma.de":[84],"kupbilecik.pl":[85,138,696],"sachsen-netze.de":[86,200],"foxracingshox.de":[87],"kryolan.com":[87],"shop.oettinger.de":[87],"dot-st.tw":[88],"lulus.tw":[88],"oktea.tw":[88],"shop.5soap.com":[88],"tiefenthaler-landtechnik.de":[89],"peaks.com":[90],"binsoft.pl":[91],"rayatoys.com":[92],"amnesty.nl":[93],"store.junesjourney.com":[94],"cut.ac.cy":[95,165],"bitbucket.io":[96],"autobassadone.fi":[97],"galaxy.com":[98,397],"throttleman.com":[99,100,101,102],"thegreenmantrumpington.com":[103],"blockdyor.com":[104],"haus-ladn.de":[105,106,108,109,410,411],"worstbassist.com":[105,106,107,108,109,110,366],"dake.es":[111],"lvs.fi":[111],"scholtenswerkplek.nl":[111],"shl.fi":[111],"attakus.art":[111],"g-star.com":[112,346],"anastore.com":[113],"orbia.com":[114,123,124,128],"dgsf.org":[115],"nordlayer.com":[116],"easyticket.de":[117],"azertyfactor.be":[118],"emb-europe.com":[119],"vansteenbergen-kas.nl":[120],"kastner-oehler.at":[121],"gigasport.at":[122],"bancaakros.it":[125,126],"computacenter.com":[127],"samplerite.cn":[129],"onnibus.com":[130,233,271,307],"account.nowpayments.io":[131],"seventhgeneration.com":[132],"uza.be":[133,680],"era.be":[133,585],"schweizerfleisch.ch":[133,585],"ki.se":[133,585,715],"sartor-stoffe.de":[134],"vivobarefoot.cz":[134],"bargaintown.ie":[135],"joska.com":[136],"netbird.io":[137],"kzvb.de":[139],"akool.com":[140],"eif.org":[141],"armedangels.com":[142,143,175],"butterfly-circus.de":[142],"evocsports.com":[142],"h-andreas.com":[142],"kellermann-online.com":[142],"magicpos.shop":[142],"malermeister-shop.de":[142],"pp-parts.com":[142],"taste-market.de":[142],"thiele-tee.de":[142],"deltatre.com":[144,145,147],"eurosupps.nl":[146],"animaldiversity.org":[148],"ford.fr":[149],"ford.pl":[149],"ford.pt":[149],"darwin.cam.ac.uk":[150],"scharoun-theater-wolfsburg-webshop.tkt-datacenter.net":[151],"tridge.com":[152],"medmerabank.se":[153],"safaricom.co.ke":[154],"obagstore.pl":[155,157,158,159],"hellotv.nl":[156],"harveynorman.hr":[157],"airportrentacar.gr":[160],"kirkkojakaupunki.fi":[161],"ani-one.com":[162],"nurgutes.de":[162],"volksversand.de":[162],"stonly.com":[163],"babiesrus.ca":[164],"medtube.fr":[166],"medtube.pl":[166],"starhub.com":[167],"unijet-systems.com":[168],"happypenguin.altervista.org":[169,170],"xhamster.desi":[171],"xhamster2.com":[171],"aa.com":[172],"rg.ru":[173],"thenounproject.com":[174],"www.uva.nl":[176],"epilog.net":[177],"efortuna.pl":[178,277,308],"qinetiq.com":[179,180],"kinderveiligheidswinkel.nl":[181],"bloosz.nl":[181],"immersivelabs.online":[182],"streema.com":[184],"bamf.de":[185],"tyleenslang.nl":[186],"50plusmatch.fi":[187],"crenolibre.fr":[188],"badhall.at":[189],"beratungskompass-verschwoerungsdenken.de":[189],"karlknauer.de":[189],"northgatevehiclehire.ie":[189],"lsi-bochum.de":[190],"plock.pl":[190,302],"africa-uninet.at":[191],"cdu-fraktion.berlin.de":[192],"byseum.de":[193],"wheatonpm.com":[194],"rdc.pl":[195],"puromarketing.com":[196],"mighty-party.com":[197,310],"scienceopen.com":[198],"etherpad.org":[199],"mediately.co":[201],"trade.bisonapp.com":[202],"jisc.ac.uk":[203],"britishbarbers.com":[204],"photoacompanhantes.com":[205],"top-car-hire.com":[206],"nokportalen.se":[207],"biurobox.pl":[208],"project529.com":[209],"kirklees.gov.uk":[210],"two-notes.com":[211],"jobs.fgcu.edu":[212],"empik.com":[213,492,493,494,495],"daimant.co":[214],"debijenkorf.nl":[215],"environment.data.gov.uk":[216],"okto.tv":[217],"zuerilaufcup.ch":[218],"octopusenergy.it":[219],"debenhams.com":[220],"penni.no":[221,222],"camokoenig.de":[223],"nanuko.de":[223],"zahnputzladen.de":[223],"doppelmayr.com":[224],"shopify.dev":[225],"eurowings.com":[226,227,228],"gdi-sh.de":[229,245],"curate.nd.edu":[230,231],"data.bathspa.ac.uk":[230,231],"figshare.arts.ac.uk":[230,231],"figshare.com":[230,231],"figshare.manchester.ac.uk":[230,231],"orda.shef.ac.uk":[230,231],"ordo.open.ac.uk":[230,231],"portal.sds.ox.ac.uk":[230,231],"publications.cispa.de":[230,231],"rdr.ucl.ac.uk":[230,231],"repository.lincoln.ac.uk":[230,231],"scholarship-exchange.open.ac.uk":[230,231],"fantasypros.com":[232],"understandingsociety.ac.uk":[235,605],"billetterie.auditorium-lyon.com":[236],"swissborg.com":[237],"newpharma.at":[238,239,240],"newpharma.be":[238,239,240],"staff-gallery.com":[241],"calendly.com":[242],"gls-group.eu":[243,707],"thw.de":[244],"vkf-renzel.nl":[246],"graphy.com":[247],"belgee.by":[248],"ford-ah-im-hunsrueck-simmern.de":[249],"ford-besico-nuernberg.de":[249],"ford-bodach-borgentreich.de":[249],"ford-hatzner-karlsruhe.de":[249],"ford-hessengarage-frankfurt.de":[249],"ford-hga-windeck.de":[249],"ford-mgs-radebeul.de":[249],"ford-wagner-mayen.de":[249],"ford-weege-bad-salzuflen.de":[249],"renault-autocenterprignitz-pritzwalk.de":[249],"pcworld.com":[250],"cesaer.org":[251],"velleahome.gr":[252],"hife.es":[253],"heysummit.com":[254],"unifachbuch.de":[255,256,257],"citilink.ru":[258],"hurton.pl":[259],"kinemaster.com":[260],"fm-systeme.de":[261,262],"kangasalansanomat.fi":[263],"bayernlabo.de":[264,319],"enac.es":[265],"libraries.kingston.gov.uk":[266,268],"libraries.merton.gov.uk":[267,269],"grizly.sk":[270],"kyoceradocumentsolutions.es":[271,442,443],"kyoceradocumentsolutions.us":[271,442,443],"prenatal.nl":[271,681],"crown.com":[273],"ag-vmeste.ru":[274],"bugzilla.mozilla.org":[275],"cexpr.es":[276],"nhm.ac.uk":[278,279,280],"adidas.at":[281],"adidas.be":[281],"adidas.com.ar":[281],"adidas.fi":[281],"adidas.gr":[281],"adidas.it":[281],"adidas.mx":[281],"adidas.ru":[281],"novacad.fr":[282],"ovation.ca":[283,284],"e-dojus.lv":[285],"salsajeans.com":[287],"sp215.info":[288],"plos.org":[289],"reading.ac.uk":[290],"keb-automation.com":[291],"voila.ca":[292],"ticket.io":[293],"fhr.biz":[294],"bylena.com":[295],"pixiv.net":[296],"orszak.org":[297],"temu.com":[298],"cualesmiip.com":[299],"viba.barcelona":[299],"floodlit.org":[300],"fuschlamsee.at":[301],"gunskirchen.com":[301],"klausen.eu":[301],"pflegepitztal.at":[301],"saalfelden.at":[301],"sattledt.at":[301],"st.johann.at":[301],"rostics.ru":[303],"sneakerfreaker.com":[304,354],"handelsbanken.com":[305],"wattoo.dk":[306],"posterstore.se":[309],"camp-fire.jp":[311],"nuevoloquo.ch":[312],"ici.tou.tv":[313],"climatecentral.org":[314],"officeprinciples.com":[315],"jelgava.lv":[316,317],"parkguellonline.cat":[318],"www.macysgoldenconfetti.com":[320],"volkswagen-group.com":[321],"wasp.sh":[322],"kovopolotovary.sk":[323],"wedding.pl":[324,531],"wikiwand.com":[325],"ftccollege.edu":[326],"beforward.jp":[327],"portal.payment.eltax.lta.go.jp":[328],"xplay.gg":[329],"tabor.ru":[330],"xistore.by":[331],"alttab.net":[332],"centrooceano.it":[332],"developer-blog.net":[332],"fluidtopics.com":[332],"gogolf.fi":[332,333],"industrialphysics.com":[332],"internetpasoapaso.com":[332],"keravanenergia.fi":[332],"mobeleader.com":[332],"soulbounce.com":[332],"taskus.com":[332],"zurzeit.at":[332],"betterhumans.pub":[334],"betterprogramming.pub":[334],"ascension.gg":[335],"typeform.com":[336,576],"reebok.eu":[337],"43.ru":[338],"48.ru":[338],"ngs42.ru":[338],"sterlitamak1.ru":[338],"ufa1.ru":[338],"jove.com":[339],"dailyrevs.com":[340],"dsworks.ru":[340],"vietjetair.com":[341],"instantspoursoi.fr":[342],"avemaria.edu":[343],"anitrend.co":[344],"astondevs.ru":[345],"core.app":[347,394],"happyplates.com":[348,385],"goodram.com":[349],"sawren.pl":[350],"lustery.com":[351],"mojmaxtv.hrvatskitelekom.hr":[352],"dopesnow.com":[353],"app.midpage.ai":[355],"dorkgpt.com":[356],"unmute.sh":[356],"axionnews.live":[357],"mastersintime.com":[358],"eyeletic.com":[359],"startuphub.ai":[360],"digitalparking.city":[361],"seller.wildberries.ru":[362],"mojposao.hr":[363],"near.org":[364],"k33.com":[365,395],"dev.near.org":[367],"romeo.com":[368],"portal.hepster.com":[369],"autoride.es":[370,371,372],"autoride.io":[370,371,372],"geizhals.at":[373],"walmart.ca":[374,458],"librumreader.com":[375],"inverto.tv":[376],"supreme.com":[377,396,749],"glose.com":[378],"edostavka.by":[379],"emall.by":[379],"gonxt.com":[380],"anhanguera.com":[381],"5sim.net":[382],"aerolineas.com.ar":[382],"yellow.systems":[383],"leeway.tech":[384],"tme.eu":[386],"neofinancial.com":[387,388],"nonli.com":[389],"opensauce.com":[390],"bidup.amtrak.com":[391],"aida64.hu":[392,393],"playtiao.com":[398],"evium.de":[399],"uc.pt":[400],"foodnetwork.com":[401],"wildberries.ru":[402],"ssga.com":[403],"erco.com":[404],"blockchain.com":[405],"html5games.com":[406],"britannica.com":[407],"freep.com":[407,913],"nationalreview.com":[407,858],"scholpp.de":[408],"wetu.com":[408],"assosia.com":[409],"endlesspools.fr":[409],"guildhalldental.com":[409],"mobiltbredband.se":[409],"emmi-aktifit.ch":[412],"emmidessert.it":[413],"gerberfondue.ch":[414],"emmi-pur.ch":[415],"emmi-kaltbach.com":[416],"derscharfemaxx.com":[417],"puzzleyou.at":[418],"puzzleyou.be":[419],"puzzleyou.fi":[420],"puzzleyou.it":[421],"pasticceriaquadrifoglio.com":[422],"klassik-stiftung.de":[423],"check24.de":[424],"cosmote.gr":[425],"snippet.finance":[426],"electronics.semaf.at":[427],"fitzmuseum.cam.ac.uk":[427],"aluypvc.es":[428,429,430],"xv-ru.com":[431],"pohjanmaanhyvinvointi.fi":[432,525],"elconfidencial.com":[433,532],"gamepro.de":[433,533,555,556],"melty.fr":[433],"cnn.com":[434,562,938],"ferienwohnungen-rotzler.de":[435],"landhaus-thaumiller.de":[435],"lingg-oberstdorf.de":[435],"neumann-grafik.de":[435],"ok-bergbahnen.com":[435],"notaire.be":[436,437,438],"biolib.cz":[439],"frixtender.de":[440,441],"artkon.de":[441],"berberin.net":[441],"bestwig.de":[441],"bs-achern.de":[441],"caucasus-naturefund.org":[441],"china-central-consultants.com":[441],"continentale-hannover.de":[441],"devowl.io":[441],"elektrotechnik-schabus.de":[441],"ellasblog.de":[441],"esderaiz.com":[441],"fahrstil.cc":[441],"feuerwehr-oberau.de":[441],"frauzuckerbroetchen.com":[441],"fuckyeah.shop":[441],"gaming-grounds.de":[441],"goeltzschtal-reisen.de":[441],"grid.de":[441],"gymnasium-hochdahl.de":[441],"hans-engelke.de":[441],"hof-droste.de":[441],"hopfner.info":[441],"hypnose.ac":[441],"ichbindochnichthierumbeliebtzusein.com":[441],"imprints.de":[441],"iway.ch":[441],"kasteninblau.de":[441],"kohlkg.de":[441],"levne-sauny.cz":[441],"ls-service.at":[441],"manneskraft-gesteigert.com":[441],"maxkoch.de":[441],"motivationstipp.de":[441],"music-on-net.de":[441],"neuneinhalb.org":[441],"notebook-doktor.de":[441],"ojas.de":[441],"phpconference.com":[441],"pi3g.com":[441],"pinel-medizin.de":[441],"pinel.de":[441],"ridee.bike":[441],"rosgovas.com":[441],"running-green.de":[441],"schnittmuster-datenbank.de":[441],"schulebruetten.ch":[441],"skiweltcup.tv":[441],"stilweb.it":[441],"stricken-online.com":[441],"supertipp-online.de":[441],"technik-hauptstadt.de":[441],"techniknews.net":[441],"trirhena-consulting.de":[441],"tv-sport.de":[441],"visconti.partners":[441],"wallygusto.de":[441],"weingut-knipser.de":[441],"wunderpen.com":[441],"zaunbau-koch.de":[441],"autodude.no":[444],"bpstat.bportugal.pt":[445],"hisarhospital.com":[446],"fandom.com":[447,448,449,939],"myscript.com":[450],"odido.nl":[451],"cineplex.de":[452],"nngroup.com":[452],"werder.de":[452],"mein-grundeinkommen.de":[453],"onlinestempel.ch":[454],"gereedschapcentrum.nl":[455],"softonic.pl":[456],"aonsolutions.es":[457],"uphold.com":[459,508,509],"consent.ladbiblegroup.com":[460,461],"leggo.it":[462,463],"bmbf.de":[464],"eurostar.com":[465],"virgin.com":[466],"swiss.com":[467],"lebenslauf.com":[468],"obi.sk":[469],"design.com":[470],"revolut.com":[471],"finnair.com":[472,473],"cencenelec.eu":[474],"maps-norway.com":[475],"mydealz.de":[476],"dealabs.com":[476],"autonvaraosat24.fi":[477,478],"autopieseonline24.ro":[477,478],"recambioscoches.es":[477,478],"fes.de":[479],"ispazio.net":[480],"tfw.wales":[481],"docs.netbird.io":[482],"groupeonepoint.com":[483],"ed.ac.uk":[484],"kayzen.io":[485],"globus.ru":[486],"online.globus.ru":[486],"canva.com":[487],"deutscheladies.de":[488],"orientladies.de":[488],"piercingladies.de":[488],"gameinformer.com":[489,605],"ansons.de":[490],"digi24.ro":[490,790,853],"emirates.com":[490],"foto-erhardt.de":[490],"nachrichten.at":[490],"peacocktv.com":[490],"pricerunner.com":[490],"purexbox.com":[490],"southwest.com":[490],"timeextension.com":[490],"eurogamer.de":[491],"ubs.com":[496],"player.boom973.com":[497],"thegreencity.gr":[498],"salonydenon.cz":[499],"borncity.com":[500],"luchtvaartnieuws.nl":[500],"nzz.ch":[500],"winfuture.de":[500,542,543,544],"racingnews365.com":[500],"webtoons.com":[501],"bauhaus.se":[501],"billiger.de":[501],"saunierduval.es":[501],"awb.nl":[501],"hpdetijd.nl":[502],"mediaset.it":[503],"iltelegrafolivorno.it":[504],"euronews.com":[505,532],"brut.media":[505],"eden-park.com":[505],"franceinfo.fr":[505],"laredoute.fr":[505],"ouest-france.fr":[505,516,533,719],"pagesjaunes.fr":[505],"publicsenat.fr":[505,533],"suzuki.fr":[505],"sudouest.fr":[505],"sfchronicle.com":[506],"consent.voici.fr":[507],"lufthansa.com":[510,564],"kent.gov.uk":[511,512,513],"omroepwest.nl":[514],"rijnmond.nl":[514],"21vek.by":[515,659,660],"allocine.fr":[516],"cmp.fitbook.de":[517],"cmp.cicero.de":[517],"cmp2.bild.de":[517],"sourcepoint.wetter.de":[517],"sourcepoint.kochbar.de":[517],"vilagitasok.hu":[518],"eneco.nl":[519],"inps.it":[520],"salomon.com":[521],"shieldsgazette.com":[522],"newcastleworld.com":[522],"totallysnookered.com":[522],"wigantoday.net":[522],"srf.ch":[523],"alternate.de":[524],"home.barclays":[526],"bild.de":[527],"geo.de":[528],"tuttoandroid.net":[529],"freenet.de":[530],"atresplayer.com":[532],"divinity.es":[532],"edreams.net":[532],"engadget.com":[532],"es.ara.cat":[532],"fussballtransfers.com":[532],"gooieneemlander.nl":[532],"gva.be":[532],"lacoste.com":[532],"ladepeche.fr":[532],"lecturas.com":[532],"ledauphine.com":[532],"publico.es":[532],"radiofrance.fr":[532],"rossmann.pl":[532],"sport.es":[532],"telegraaf.nl":[532],"tradingsat.com":[532],"informacion.es":[533],"tportal.hr":[533],"letemps.ch":[533],"kotimikro.fi":[533],"wliw.org":[534],"thirteen.org":[534],"sp-consent.szbz.de":[535],"bondekompaniet.no":[536],"vikingline.com":[536],"tfl.gov.uk":[536],"drklein.de":[536],"hildegardis-krankenhaus.de":[536],"tefl.com":[536],"greenstuffworld.com":[537],"salzburgerjobs.at":[538],"cmp.tvtoday.de":[539],"gsk.com":[540],"estadiodeportivo.com":[541],"tempo.com":[541],"daswetter.com":[541],"rp-online.de":[545],"bestdrive.no":[546],"cmp-sp.goettinger-tageblatt.de":[547],"reisereporter.de":[547],"lancaster.ac.uk":[548],"prada.com":[549],"create.hsbc":[550],"the-independent.com":[551],"moebel24.ch":[552,553],"insideparadeplatz.ch":[554],"verksamt.se":[557],"blog.geizhals.at":[558],"amtrak.com":[558],"centrum.sk":[558],"fnac.es":[558],"fourseasons.com":[558],"toujeo.com":[558],"yeti.com":[559],"here.com":[560,721],"prestonpublishing.pl":[561],"telenor.no":[563],"happyland.cc":[565],"xinedome.de":[565],"knipex.de":[566],"lemondeinformatique.fr":[566],"researchgate.net":[566],"telecinco.es":[566],"angelner-dampfeisenbahn.de":[567],"sp-consent.stuttgarter-nachrichten.de":[568],"pirelli.com":[569,692],"geopop.it":[570],"cmp.wetteronline.de":[571],"vierumaki.fi":[572],"airam.fi":[572],"yourvoice.westsussex.gov.uk":[573],"app.trakt.tv":[575],"metro.it":[577],"metro.at":[577],"makro.pt":[577],"makro.pl":[577],"metro.pk":[578],"klett.de":[579],"constructa.com":[580],"akku-shop.nl":[581],"beckhoff.com":[582],"maxi.rs":[583],"garmin.com":[584],"cordia.fr":[586],"chipotle.com":[587],"buienradar.nl":[588,589,874],"teufel.de":[590,591],"malighting.com":[592],"lightpower.de":[592],"imu.nl":[593],"fortressgroup.nl":[593],"wel-com.nl":[593],"greencell.global":[594],"consent.nsd.se":[595],"diners.hr":[596],"squarehabitat.fr":[596],"sumissura.com":[597],"billing.oru.com":[598],"vakgarage.nl":[598],"zomaplast.cz":[598],"dabbolig.dk":[599,600],"tylko.com":[601],"exakta.se":[602],"erfurter-bahn.de":[603],"okazii.ro":[604],"kripa.it":[605],"tribexr.com":[605],"tatararazors.com":[606],"auto.de":[607],"contentkingapp.com":[608],"comune.palermo.it":[609],"abconcerts.be":[610],"n-sport.net":[611],"stoertebeker-eph.com":[612],"allfunds.sg":[613],"dodo.fr":[614],"womex.com":[615],"palaisgalliera.paris.fr":[616],"landespreis-bw.de":[617],"fransdegrebber.nl":[618],"elsevier.support":[619],"werkenbijkruidvat.nl":[620],"exemplary.ai":[621],"arnold-robot.com":[621],"gerth.de":[622],"thombrowne.com":[623],"swisstph.ch":[624],"guildford.gov.uk":[625],"vendezvotrevoiture.be":[626,627],"compramostucoche.es":[626,627],"wijkopenautos.be":[626,627],"autoczescionline24.pl":[628,942],"autodielyonline24.sk":[628,942],"teile-direkt.ch":[628,942],"elgrafico.com.ar":[629],"nvinoticias.com":[630],"divadelniflora.cz":[631],"epatiteb.com":[632],"lapitagora.com":[632],"solpelotic.com":[632],"culturacattolica.it":[632],"gartenhotel-crystal.at":[633],"vsv.be":[634],"proteincompany.fi":[635],"mfr-saint-romain.fr":[636],"pilous.hu":[637],"ispop.info":[637],"sfe.cz":[637],"sprtec.info":[637],"mastrs.cz":[637],"johnmuirhealth.com":[638,639],"paruvendu.fr":[640],"lieferando.at":[641],"but.fr":[642],"breeam.nl":[643],"krakow.pl":[644],"consent-cdn.zeit.de":[645],"coway-usa.com":[646],"zeitreisen.zeit.de":[647],"bruns-grosse-groessen.de":[648],"rocket-league.com":[649],"dws.com":[650],"bosch-homecomfort.com":[651],"internetlekarna.cz":[652],"lowrider.at":[653,654],"intersport.bg":[655],"intersport.ro":[655],"hepster.com":[656],"fmk-steuer.de":[657],"brtvp.pl":[658],"belsat.eu":[658],"allegrolokalnie.pl":[661],"suince.es":[662,663],"bitbrain.com":[664],"department56.com":[665],"passes.com":[666],"car-interface.com":[667],"thematchahouse.com":[667],"le-camping.dk":[668],"orange.es":[669,670],"power.no":[671],"energinet.dk":[671],"team.blue":[672],"warehousefashion.com":[673,674],"hdt.de":[675],"jobsireland.ie":[676],"henleyglobal.com":[677],"glassons.com":[678],"fbreader.org":[679],"evac.nl":[681],"groningenairport.nl":[682],"bokio.se":[683],"roughguides.com":[684,685],"sparbankenikarlshamn.se":[686],"virserumssparbank.se":[686],"vimmerbysparbank.se":[686],"vadstenasparbank.se":[686],"sparbankensjuharad.se":[686],"sparbankenalingsas.se":[686],"sparbankenboken.se":[686],"snapphanebygdenssparbank.se":[686],"sidensjosparbank.se":[686],"swedbank.cn":[686],"swedbank.fi":[686],"falkenbergssparbank.se":[686],"homap.fr":[687],"coiffhair.com":[688],"northernpowergrid.com":[689],"signalrgb.com":[690],"snsbank.nl":[691],"pqs.app":[693],"sbab.se":[694],"aliciasuarez.net":[695],"unmardeconstelaciones.com":[695],"berevolk.com":[695],"patronatpremia.cat":[695],"ad-particles.com":[695],"aidaromero.com":[695],"anea.es":[695],"dibujos-animados.net":[695],"gestenaval.com":[695],"granibier.com":[695],"fh-aachen.de":[697],"syacon.com":[698],"robocoast.eu":[698],"community.tre.se":[699],"banquepopulaire.fr":[700],"chronext.de":[701],"ooekultur.at":[703],"igmetall.de":[704,705],"recettesetcabas.com":[706],"intercars.ro":[708,709],"guidepoint.com":[708],"hintertuxergletscher.at":[710],"nltraining.nl":[711],"consent.thetimes.com":[712],"vendeeglobe.org":[713],"vwfs.se":[714],"raffeldeals.com":[716],"stepstone.de":[717],"chillamo.com":[718],"hagengrote.de":[720],"gibson.com":[722],"cropp.com":[723,724],"novakid.pl":[725],"tingstad.com":[726],"kitsapcu.org":[727],"immohal.de":[728],"cruyff-foundation.org":[729],"tagus-eoficina.grupogimeno.com":[730],"sas.se":[731,732,733,734],"dietz-motoren.de":[735,736],"boligbeton.dk":[737],"pevgrow.com":[738],"essanews.com":[739,740,741,742],"domodi.pl":[739,740,741,742],"pysznosci.pl":[739,740,741,742],"benchmark.pl":[739,740,741,742],"nowydostawczy.pl":[740,741,742],"medikredyt.pl":[740,741,742],"cockta.eu":[743],"customuse.com":[744],"scaleway.com":[745],"pointcool-service.fi":[746],"brandenburgerbank.de":[747],"budenheimervb.de":[747],"donau-iller-bank.de":[747],"grafschafter-volksbank.de":[747],"hamburger-volksbank.de":[747],"hannoversche-volksbank.de":[747],"ihrziel.de":[747],"meine-vrbank.de":[747],"ostfriesische-volksbank.de":[747],"raiba-gr.de":[747],"raiba-gretha.de":[747],"raiba-idafehn.de":[747],"raiba-ndwa.de":[747],"raiba-neumarkt-opf.de":[747],"raiba-oberland.de":[747],"raiffeisenbank-bs.de":[747],"raiffeisenbank-elztal.de":[747],"rb-baunatal.de":[747],"rb-berghuelen.de":[747],"rb-frankenhardt-stimpfach.de":[747],"rb-frs.de":[747],"rb-graevenwiesbach.de":[747],"rb-lauf.de":[747],"rb-mst.de":[747],"rb-muenchen-nord.de":[747],"rbk-haag-gars.de":[747],"rbkalbe-bismark.de":[747],"rbrodenbach.de":[747],"rv-banken.de":[747],"rvb-bad-staffelstein.de":[747],"rvbankries.de":[747],"rvbfresena.de":[747],"skb-buehlertal.de":[747],"vb-brandoberndorf.de":[747],"vb-loebau-zittau.de":[747],"vbbh.de":[747],"vbbs.de":[747],"vbgeest.de":[747],"vbol.de":[747],"vbrb.de":[747],"voba-ermstal-alb.de":[747],"voba-glm.de":[747],"voba-niedergrafschaft.de":[747],"voba-rll.de":[747],"vobadhk.de":[747],"volksbank-albstadt.de":[747],"volksbank-anroechte.de":[747],"volksbank-boerde-bernburg.de":[747],"volksbank-dettenhausen.de":[747],"volksbank-filder.de":[747],"volksbank-hameln-stadthagen.de":[747],"volksbank-magdeburg.de":[747],"volksbank-muensingen.de":[747],"volksbank-neckartal.de":[747],"volksbank-nordschwarzwald.de":[747],"volksbank-raiffeisenbank-regensburg-schwandorf.de":[747],"volksbank-ulrichstein.de":[747],"volksbank-versmold.de":[747],"volksbank-wissmar.de":[747],"volksbank-wittenberg.de":[747],"vr-bank-online.de":[747],"vr-banknordeifel.de":[747],"vr-bayernmitte.de":[747],"vr-dachau.de":[747],"vr-heimatbank.de":[747],"vr-mb.de":[747],"vr-miba.de":[747],"vr-neuburg-rain.de":[747],"vrbank-in-thueringen.de":[747],"vrbank-mkb.de":[747],"vrbank-suedwestpfalz.de":[747],"vrbank-sww.de":[747],"vrbankabd.de":[747],"vrbanknord.de":[747],"vrbsw.de":[747],"vrla.de":[747],"vvrbank-krp.de":[747],"eb.de":[747],"edekabank.de":[747],"evenordbank.de":[747],"meine-bank-no.de":[747],"pax-bkc.de":[747],"psd-muenchen.de":[747],"rikstoto.no":[748],"lmarena.ai":[750],"sport-kessler.com":[751,752],"airbrush.com":[753],"jorgitoluna.com":[754],"webull.com":[755],"brawl360.com":[756,757],"dedeman.ro":[758],"1001renkaat.com":[759],"bandenleader.be":[759],"centralepneus.ch":[759],"pneuleader.sk":[759],"pneumaticileader.it":[759],"reifenleader.ch":[759],"dailygame.at":[760],"gold.ac.uk":[761],"e-jumbo.ro":[762],"cookie.bmgproductionmusic.com":[763],"shop-sks.com":[764],"edition.cnn.com":[765],"cristelageorgescu.ro":[766,767,773,774,775],"wawlist.com":[766,767,778,779],"zdravenportal.eu":[766,780,794,800],"kirannewsagency.com":[766,805],"kooora4livs.com":[766],"bestjavporn.com":[766,811],"deutschaj.com":[766],"flory4all.com":[766],"geniusjw.com":[766],"ideas0419.com":[766],"velicu.eu":[766],"thailandopen.org":[766,822,823,824,825,826],"infokik.com":[766,822,823,824],"jafekri.com":[766,822,823,824],"satcesc.com":[766,797,805,828,869],"bimiacg.net":[766],"blueraindrops.com":[766,911],"indianhealthyrecipes.com":[766,778,915],"manhwahentai.me":[766],"mostrodifirenze.com":[766],"shaamtv.com":[767],"opportunitydesk.org":[768,770],"jnews5.com":[769,783,821],"sertracen.com.pa":[769,783],"blogvisaodemercado.pt":[769,783],"formatatmak.com":[769,783],"onlineonderdelenshop.nl":[769,783],"hellokpop.com":[769,783],"neuroteam-metz.de":[769,783],"evreporter.com":[769,783],"rozbor-dila.cz":[769,783],"projektowanie-wnetrz-online.pl":[770,777],"easyayurveda.com":[770,783,891,916],"atlas-geografic.net":[771,776,777],"unikampus.net":[771],"exclusifvoyages.com":[771,795],"gamershit.altervista.org":[771],"gagetmatome.com":[771,795],"pcso-lottoresults.com":[771],"dngz.net":[771,774,935],"brownsboys.com":[772],"cyberspace.world":[772],"lendagames.com":[778],"krunkercentral.com":[778],"shinbhu.net":[778,786],"shinchu.net":[778,786],"fraudnavi.com":[780],"terramirabilis.ro":[780,830],"listatv.pl":[780],"adnan-tech.com":[780],"promotor-poz.kylos.pl":[780],"javjavhd.com":[781],"launchreliantcleaverriver.com":[782,787],"voeunbl0ck.com":[782,787],"voeunblk.com":[782,787],"agerpres.ro":[782],"sportnews.to":[784,895,906,907],"katholisches.info":[785],"gasobni.com":[786,851],"zhdcdn1.li":[786],"buzau.net":[786],"roztoczanskipn.pl":[786],"economictimes.indiatimes.com":[786,867],"dzwignice.info":[786],"all3do.com":[786,810],"do0od.com":[786,810],"ufret.jp":[786,892],"gplinks.co":[786],"kpopsea.com":[786],"espn.com":[786],"frstream.life":[786],"pttws.ptt.gov.tr":[788],"adpres.ro":[789],"economica.net":[790],"sarthaks.com":[790],"indiatimes.com":[790],"odiario.com":[790],"polsatnews.pl":[790],"novagente.pt":[790],"milenio.com":[790],"mashed.com":[790],"csid.ro":[791],"cittadinanza.biz":[791,806],"l2gamers.cl":[791,828],"world4.eu":[791,801,897,898,899],"bcs16.ro":[791],"onlinefreecourse.net":[792],"themebanks.com":[792],"neobux.com":[793],"top.howfn.com":[795],"nydailyquote.com":[795],"sokolow-mlp.pl":[796],"hansa-online.de":[798],"theflixertv.to":[799],"braziljournal.com":[801],"promotor.pl":[802],"gukjenews.com":[803],"mainframegurukul.com":[803],"clasicotas.org":[803],"artsy.net":[804],"amlesson.ru":[805,813],"zipcode.com.ng":[807,815],"blog.csdn.net":[808],"juejin.cn":[808],"kursnacukrzyce.pl":[809],"bongdaplus.vn":[812,841],"jfdb.jp":[814],"googleapis.com.de":[814,947],"emturbovid.com":[816],"marriedbiography.com":[817],"vgembed.com":[818,833,834],"bestcam.tv":[819],"technologyreview.jp":[820],"klartext-ne.de":[827],"nullforums.net":[827],"porntv.us":[827,852],"xxxtv.us":[827,852],"senpa.io":[829],"sbot.cf":[831,832],"astoryofmasasstruggles.com":[835],"jetv.xyz":[836,930],"rabbitstream.net":[837],"studyadda.com":[838,839],"bharatavani.in":[840],"mrbenne.com":[842,843,844],"hiphopa.net":[845],"weibo.com":[846],"foxaholic.com":[847,904],"cool-tv.net":[848],"dollardescent.net":[849],"armdb.org":[850],"klubnichka.live":[850],"kinobro.online":[850],"myru.top":[850],"smotritv.su":[850],"voha.tv":[850],"vsetv.click":[850],"callistanise.com":[850],"bysefujedu.com":[850],"bejson.com":[854],"jailbreakchangelogs.xyz":[855],"lofi-nopixel.com":[856],"lofi-onx.com":[856],"metacritic.com":[857],"forums.hfboards.com":[858],"fragrantica.com":[858],"ev.io":[858],"gameknot.com":[858],"pro-football-reference.com":[858],"afropunk.com":[858],"essence.com":[858],"gearside.com":[859],"mzk.starachowice.eu":[860],"kashmirobserver.net":[861],"winaero.com":[862],"intramed.net":[863],"fabricjs.com":[864],"videohelp.com":[865],"polygon.com":[866,870],"wizcase.com":[868],"tunovelaligera.com":[871,872],"zdnet.de":[873],"neowin.net":[875],"clk.ink":[876],"verpornocomic.com":[877],"nakedcapitalism.com":[878],"gamebanana.com":[879,880],"unidivers.fr":[881],"m4uhd.net":[882],"mdlinx.com":[883],"dxmaps.com":[884],"thehouseofportable.com":[885],"mobiflip.de":[886],"titanic-magazin.de":[886],"der-postillon.com":[886],"perlentaucher.de":[886,954],"serieslyawesome.tv":[886],"wallauonline.de":[886],"masrawy.com":[887],"smokingmeatforums.com":[888],"broncoshq.com":[888,927],"as-selection.net":[889],"thegearhunt.com":[890],"rottentomatoes.com":[893],"utour.me":[894],"khou.com":[896],"sklep-agroland.pl":[900],"cssreference.io":[901],"revistavanityfair.es":[902],"sidereel.com":[903,923],"the-scorpions.com":[905],"picallow.com":[908],"realpython.com":[909,910],"fflogs.com":[912],"wildstarlogs.com":[912],"aberdeennews.com":[913],"alamogordonews.com":[913],"blueridgenow.com":[913],"cantonrep.com":[913],"chieftain.com":[913],"cincinnati.com":[913],"cjonline.com":[913],"commercialappeal.com":[913],"courier-journal.com":[913],"courier-tribune.com":[913],"courierpress.com":[913],"dailycomet.com":[913],"delawareonline.com":[913],"desertsun.com":[913],"devilslakejournal.com":[913],"hattiesburgamerican.com":[913],"hoosiertimes.com":[913],"jconline.com":[913],"livingstondaily.com":[913],"lubbockonline.com":[913],"montgomeryadvertiser.com":[913],"palmbeachdailynews.com":[913],"pekintimes.com":[913],"pnj.com":[913],"poughkeepsiejournal.com":[913],"progress-index.com":[913],"recordnet.com":[913],"salina.com":[913],"shelbystar.com":[913],"tcpalm.com":[913],"visaliatimesdelta.com":[913],"zanesvilletimesrecorder.com":[913],"pixwox.com":[914],"shortform.com":[917],"theonegenerator.com":[918],"powerline.io":[919],"flixrave.to":[920,922],"hdtoday.so":[920,921,922],"aboutchromebooks.com":[923],"winhelponline.com":[923],"xhtotal.com":[924],"marinetraffic.com":[925],"galinos.gr":[926],"thegamer.com":[928,929],"arrax.io":[931],"theasianparent.com":[932],"tweaking4all.com":[933],"puzzle-battleships.com":[934],"puzzle-hitori.com":[934],"puzzle-shingoki.com":[934],"puzzle-aquarium.com":[934],"puzzle-kakurasu.com":[934],"puzzle-futoshiki.com":[934],"puzzle-yin-yang.com":[934],"fightful.com":[936],"unknowncheats.me":[937],"filiser.eu":[940],"tmnascommunity.eu":[941],"fanfictionero.com":[943],"theintercept.com":[944],"canuckaudiomart.com":[945],"fitandwell.com":[946],"marieclaire.com":[946],"petsradar.com":[946],"techlearning.com":[946],"tvtechnology.com":[946],"camereliveromania.ro":[948],"docs.paloaltonetworks.com":[949],"dejure.org":[950,951],"snowcrows.com":[952],"tvivu.com":[953]},"not":{}});
