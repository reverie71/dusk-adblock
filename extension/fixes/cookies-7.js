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
})({"fixes":[["stopOnRead","__cmpGdprAppliesGlobally"],["set","cicc.cookie_cat_statistic","true"],["removeClass","cookieconsent-active","body","stay"],["removeClass","disable","div","stay"],["removeClass","dp--cookie-consent","body","stay"],["removeClass","is-active-cookiebar","","stay"],["removeClass","unreadable-display","","stay"],["cookieAndReload",".OG.Consent","no","",""],["cookieAndReload","0_required","accepted","",""],["cookie","20240903_chronextCookieMessageShown","1","",""],["cookie","2x1cookies","1","",""],["cookie","AOCookiebannerConsent","declined","",""],["cookie","AVENIS_PRIVACY_LEVEL_ANALYTICS","0","",""],["cookie","AVENIS_PRIVACY_LEVEL_COMMON","1","",""],["cookie","AcceptedCookies","1","",""],["cookie","AcceptedCookies","true","",""],["cookie","BRANDED_COOKIES_CONSENT","DECLINED","",""],["cookie","BokadirektCookiePreferencesMP","1","",""],["cookieAndReload","COOKIE_CONSENT","1","",""],["cookie","COOKIE_CONSENT","TRUE","",""],["cookie","COOKIE_MARKETING","false","",""],["cookie","COOKIE_SETTINGS_SAVED","true","",""],["cookie","COOKIE_STATIC","false","",""],["cookie","COOKIE_SUPPORT","true","",""],["cookie","CST_COOKIE_CONSENT","1","",""],["cookieAndReload","CookieConsent","0","",""],["cookie","CookieConsent","1","",""],["cookieAndReload","CookieConsent","Necessary","",""],["cookie","CookieConsent","false","",""],["cookie","CookieConsent","required","",""],["cookie","CookieConsent","true","",""],["cookieAndReload","CookieConsent","true","",""],["cookie","Cookie_Category_analytics","false","",""],["cookie","Cookie_Category_tracking","false","",""],["cookie","Cookie_Consent","1","",""],["cookie","DNB_CookiePolicy_consentpopup","1","",""],["cookie","DmCookiesAccepted","true","",""],["cookieAndReload","DmCookiesAccepted","true","",""],["cookie","DmCookiesAnalytics","false","",""],["cookie","DmCookiesMarketing","false","",""],["cookie","EU_COOKIE_LAW_CONSENT_POLY","true","",""],["cookie","GA_CONSENT","FALSE","",""],["cookie","GA_COOKIE_SMOG","accepted","",""],["cookie","GBaseConsent","0","",""],["cookie","GBaseConsentToAnalytics","0","",""],["cookie","GDPR_LEVEL","1","",""],["cookie","GDPR_VERSION","1","",""],["cookieAndReload","IsCookieAccepted","yes","",""],["cookie","MANA_CONSENT","true","",""],["cookie","MKT_AOCookiebannerGDPRV2","declined","",""],["cookie","OptanonAlertBoxClosed","true","",""],["cookie","POMELO_COOKIES","1","",""],["cookie","PrivacyPolicyOptOut","yes","",""],["cookie","UserCookieLevel","1","",""],["cookie","VMAKE_COOKIE_POLICY","0","",""],["cookie","YourCoockieName","true","",""],["cookie","_CookiePolicyHint","true","",""],["cookie","__cookie_consent","false","",""],["cookie","__gitbook_cookie_granted","no","",""],["cookie","_cookies_v2","1","",""],["cookie","_pandectes_gdpr","1","",""],["cookie","a1wcc","NECESSARY","",""],["cookie","accept-cookies","accepted","",""],["cookieAndReload","accept-selected-cookies","true","",""],["cookie","acceptAnalyticsCookies","false","",""],["cookie","acceptEssential","1","",""],["cookie","acceptFunctionalCookies","true","",""],["cookie","accept_cookies","accepted","",""],["cookieAndReload","accept_cookies","yes","",""],["cookieAndReload","accept_cookies2","true","",""],["cookie","acceptcookietermCookieBanner","true","",""],["cookie","advertisingCookie","false","",""],["cookie","agree_with_cookies","1","",""],["cookieAndReload","allowCookies","1","",""],["cookie","allowGetPrivacyInfo","true","",""],["cookieAndReload","amara_cookie_consent","1","",""],["cookie","amcookie_allowed","1","",""],["cookie","analitics-cookies-consent","0","",""],["cookie","analytic_cookies","0","",""],["cookie","analyticsAccepted","false","",""],["cookie","analyticsCookie","false","",""],["cookie","analytics_consent","rejected","",""],["cookie","applus_consent","1","",""],["cookie","awx_cookie_consent","true","",""],["cookie","banner_interaction","1","",""],["cookie","bb_consent","rejected","",""],["cookie","biloba-open-ai-dsgvo-consent","","","declined"],["cookie","cb-enabled","accepted","",""],["cookie","cb-enabled-fi","accepted","",""],["cookieAndReload","cc_granted","true","",""],["cookieAndReload","cdisc","true","",""],["cookie","ck_pref_all","1","",""],["cookie","ckies_cookielaw","allow","",""],["cookie","cmplz_banner-status","dismissed","",""],["cookie","comfortConsent","true","",""],["cookie","comfortCookiesAccepted","false","",""],["cookieAndReload","config","0000","",""],["cookieAndReload","config","1","",""],["cookieAndReload","confirm-use-cookie","1","",""],["cookieAndReload","consent","0","",""],["cookie","consent","1","",""],["cookie","consent-cookies","1","",""],["cookie","consent-state","true","",""],["cookie","consentTracking","false","",""],["cookie","consent_cookie","1","",""],["cookie","consent_given","true","",""],["cookie","cookie-agreed","0","",""],["cookie","cookie-agreed","2","",""],["cookie","cookie-bar","0","",""],["cookie","cookie-consent","accepted","",""],["cookie","cookie-consent","required","",""],["cookie","cookie-consent","true","",""],["cookie","cookie-disclaimer","1","",""],["cookie","cookie-preference","1","",""],["cookieAndReload","cookie-preference","1","",""],["cookie","cookieAccepted","true","",""],["cookie","cookieAuth","1","",""],["cookie","cookieBasic","true","",""],["cookie","cookieConfig","1","",""],["cookie","cookieConsent","allowed","",""],["cookie","cookieConsent","true","",""],["cookieAndReload","cookieConsent","true","",""],["cookie","cookieInform","reject","",""],["cookie","cookieIsAgree","true","",""],["cookie","cookieMessageDismissed","1","",""],["cookieAndReload","cookiePolicyConfirmed","true","",""],["cookie","cookiePreference","1","",""],["cookie","cookiePreferences","true","",""],["cookieAndReload","cookieSettings","11","",""],["cookie","cookie_ADT_tecnica","true","",""],["cookie","cookie_accept","1","",""],["cookie","cookie_accepted","1","",""],["cookieAndReload","cookie_accepted","false","",""],["cookie","cookie_accepted","true","",""],["cookie","cookie_consent","1","",""],["cookieAndReload","cookie_consent","1","",""],["cookie","cookie_consent","denied","",""],["cookie","cookie_consent","true","",""],["cookie","cookie_consent_given","true","",""],["cookieAndReload","cookie_gdpr","true","",""],["cookie","cookie_layer","1","",""],["cookie","cookie_optin_q","false","",""],["cookie","cookie_policy_acknowledgement","true","",""],["cookie","cookie_settings","1","",""],["cookie","cookie_toast","true","",""],["cookieAndReload","cookieaccept","required","",""],["cookie","cookieconsent","1","",""],["cookie","cookieconsent_status","allow","",""],["cookieAndReload","cookieconsent_status","dismiss","",""],["cookie","cookiecookie","1","",""],["cookieAndReload","cookielaw_module","1","",""],["cookie","cookienotice_eid","dismiss","",""],["cookie","cookiepolicy","decline","",""],["cookie","cookiepref","true","",""],["cookie","cookies","1000","",""],["cookie","cookies","false","",""],["cookieAndReload","cookies-accepted","true","",""],["cookie","cookies-allowed","00000","",""],["cookieAndReload","cookies-required","1","",""],["cookie","cookiesDirective_","N","",""],["cookie","cookiesPolicy20211101","1","",""],["cookie","cookiesPopup","1","",""],["cookieAndReload","cookies_accepted","1","",""],["cookieAndReload","cookies_analytics_enabled","0","",""],["cookie","cookies_consent","true","",""],["cookie","cookies_mandatory","true","",""],["cookie","cookieshown","1","",""],["cookie","cp","true","",""],["cookie","cpaccepted","true","",""],["cookie","cpaccpted","true","",""],["cookieAndReload","crtmcookiesProtDatos","1","",""],["cookie","deva_accepted","yes","",""],["cookie","dismissed_cookie_banner_recaptcha","true","",""],["cookie","doSomethingOnlyOnce","true","",""],["cookie","efile-cookie-128","1","",""],["cookie","efile-cookiename-28","1","",""],["cookie","efile-cookiename-74","1","",""],["cookie","elrowCookiePolicy","yes","",""],["cookieAndReload","epCookieConsent","0","",""],["cookie","et_cookie_consent","true","",""],["cookie","euconsent-bypass","1","",""],["cookie","eucookie","1","",""],["cookie","figshare-cookies-essential","true","",""],["cookie","figshareCookiesAccepted","true","",""],["cookie","forced-cookies-modal","2","",""],["cookie","frogHideGDPRBanner","true","",""],["cookie","frtnrs_consent","true","",""],["cookie","functionalCookie","true","",""],["cookie","functionalCookiesAccepted","true","",""],["cookie","functional_cookies","0","",""],["cookie","functionality","false","",""],["cookieAndReload","funnycase_cookie_policy_v2","1","",""],["cookie","gdpr","accept","",""],["cookieAndReload","gdpr-agree-cookie","1","",""],["cookie","gdpr-consent-cookie-level2","1","",""],["cookie","gdpr-consent-cookie-level3","1","",""],["cookie","gdpr-cookie-notice","1","",""],["cookie","gdpr2","true","",""],["cookie","gdpr2_required","true","",""],["cookie","gdpr_decline","1","",""],["cookie","gdpr_level_1_necessary","1","",""],["cookie","gsbbanner","0","",""],["cookie","gsbbanner","closed","",""],["cookie","gtm-disable-GTM-NLVRXX8","true","",""],["cookie","gtm-scripts-accepted-cookies-1712054031","required","",""],["cookie","hasPolicy","Y","",""],["cookie","hide-gdpr-bar","true","",""],["cookie","hideCookieBanner","true","",""],["cookie","inderes_consent","necessary","",""],["cookieAndReload","isSiteCookieReviewed","0","",""],["cookie","is_privacy_policy_shown","true","",""],["cookie","kraftwerkCookiePolicyState","1","",""],["cookie","loader","1","",""],["cookieAndReload","mal_consent_gdpr_analytical","f","",""],["cookie","mal_consent_gdpr_personalization","f","",""],["cookie","mal_consent_gdpr_remarketing","f","",""],["cookie","marketing_consent","denied","",""],["cookie","marketing_consent","rejected","",""],["cookie","marketing_cookie_akkoord","0","",""],["cookie","modalCloseDownloadCookie","2","",""],["cookie","msg_cookie_ADT","true","",""],["cookie","mtm_cookie_consent","1","",""],["cookie","necessary","true","",""],["cookie","necessaryCookies","true","",""],["cookie","necessary_cookies","1","",""],["cookie","ng-cc-accepted","accepted","",""],["cookie","ng-cc-necessary","1","",""],["cookie","notice_preferences","2","",""],["cookieAndReload","od_track","0","",""],["cookieAndReload","ofdb_werbung","Y","",""],["cookie","paydirektCookieAllowed","false","",""],["cookie","performance","false","",""],["cookie","permissionExperience","false","",""],["cookie","permissionMarketing","false","",""],["cookie","permissionPerformance","false","",""],["cookie","permission_funktional_cookies","1","",""],["cookieAndReload","personalization-cookies-consent","0","",""],["cookie","personalization_consent","denied","",""],["cookie","phpbb3_4zn6j_ca","true","",""],["cookie","pp-acknowledged","true","",""],["cookie","ppCookieConsent","false","",""],["cookie","pr1Cookie","true","",""],["cookie","privacy_allow_advertising","0","",""],["cookie","privacy_allow_performance","0","",""],["cookie","privacy_allow_social","0","",""],["cookie","purecookieDismiss","1","",""],["cookie","ris_cookie_setting","1","",""],["cookie","rodo-modal-displayed","1","",""],["cookie","rodo-reminder-displayed","1","",""],["cookie","royaloakTermsCookie","1","",""],["cookie","sc-cookies-accepted","true","",""],["cookie","sch-ckmdl","true","",""],["cookie","site_cookie_akkoord","1","",""],["cookie","smile_allow_cookies","true","",""],["cookie","statistics","false","",""],["cookie","statisticsCookiesAccepted","false","",""],["cookie","synapse-cookie-preferences-set","true","",""],["cookie","tachyon-accepted-cookie-notice","true","",""],["cookie","targeting","false","",""],["cookie","te_cookie_ok","1","",""],["cookie","tecnicaCookie","true","",""],["cookie","texthelp_cookie_consent","yes","",""],["cookie","texthelp_cookie_consent_in_eu","0","",""],["cookie","ubcc","0","",""],["cookie","ud_accept_analytical_cookies","0","",""],["cookie","ud_accept_marketing_cookies","0","",""],["cookieAndReload","ulse_atc","no","",""],["cookie","user-accepted-AEPD-cookies","1","",""],["cookie","userAcceptedAnalytics","false","",""],["cookie","user_cookie_prefs","1","",""],["cookie","uuAppCookiesAgreement","true","",""],["cookie","videoConsent","true","",""],["cookie","ws-cookie-Techniques","true","",""],["cookie","www.ufs.br","1","",""],["cookieAndReload","viewed_cookie_policy","yes","",""],["cookie","cookielawinfo-checkbox-functional","yes","",""],["cookie","cookielawinfo-checkbox-necessary","yes","",""],["cookie","cookielawinfo-checkbox-non-necessary","no","",""],["cookie","cookielawinfo-checkbox-advertisement","no","",""],["cookie","cookielawinfo-checkbox-analytics","no","",""],["cookie","cookielawinfo-checkbox-performance","no","",""],["local","201805-policy|accepted","1"],["local","202306151200.shown.production","true"],["local","CookieConsent--hideCookieConsent","true"],["local","Do-not-share","true"],["local","QMOptIn","false"],["local","UMP_CONSENT_NOTIFICATION","true"],["local","_ccpa_analytics","false"],["local","_ccpa_marketing","false"],["local","_ccpa_personal","false"],["local","a_c","true"],["local","accepted-cookies","true"],["local","agekey-cookie-consent","true"],["local","allow-cookies","false"],["local","allowCookies","allowed"],["local","consent","false"],["local","consentLevel","1"],["local","consentManager_shown","true"],["local","consent_analytics","false"],["local","consent_granted","true"],["local","consent_marketing","false"],["local","consent_necessary","true"],["local","consent_performance","false"],["local","contao-privacy-center.hidden","1"],["local","cookie-accepted","true"],["local","cookie-permission","false"],["local","cookieAndRecommendsAgreement","true"],["local","cookieBanner","true"],["local","cookieBannerShown","true"],["local","cookieChoice","rejected"],["local","cookieConsent","denied"],["local","cookieConsent","essential"],["local","cookieConsent","true"],["local","cookie_consent","false"],["local","cookie_consent","granted"],["local","cookie_consent","no"],["local","cookieconsent","decline"],["local","cookies","true"],["local","cookies-toast-shown","true"],["local","cookiesAccepted","false"],["local","cookiesAccepted","true"],["local","cookies_marketing_consent","false"],["local","cookies_necessary_consent","true"],["local","cookies_statistics_consent","false"],["local","df-cookies-allowed","true"],["local","felhasznalo_cookie_preferencia","0"],["local","framerCookiesDismissed","true"],["local","gskConsentClosedv2","true"],["local","hacktron-cookie-consent","rejected"],["local","has-seen-ccpa-notice","true"],["local","hasAnalyticalCookies","false"],["local","hasStrictlyNecessaryCookies","true"],["local","isCookie","Yes"],["local","isCookiesAccepted","true"],["local","lscache-klbq-bucket-scceptCookie","true"],["local","marketingConsent","false"],["local","mbm-analytics-consent","denied"],["local","necessaryConsent","true"],["local","personalisationConsent","false"],["local","show_consent_modal","1"],["local","supabase-consent-ph","false"],["local","userConsent","true"],["local","wu.ccpa-toast-viewed","true"],["local","zapgroup_dev_policy_uuid","1"],["session","acceptCookies","false"],["session","cookiesAccepted","true"],["session","hasConsent","1"],["session","hasDsg","1"],["session","sae-conversational-consent-msg-closed","true"],["session","terms-and-policy-accepted","true"],["session","va-notice-seen","1"],["stopScript","document.createElement","admiral"],["removeClass","wcc-popup-overflow","body","stay"],["cookie","cafe-latte-che-cookie-categories","essential","",""],["cookie","chaesbueb-che-cookie-categories","essential","",""],["cookie","energy-milk-che-cookie-categories","essential","",""],["cookie","lesa-che-cookie-categories","essential","",""],["cookie","rachelli-ita-cookie-categories","essential","",""],["cookieAndReload","puzzleyou-fr_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-ie_cookies_consent_allowlist","0","",""],["cookieAndReload","puzzleyou-pl_cookies_consent_allowlist","0","",""],["set","cookieManager","{}"],["set","cookieManager.initialize","noopFunc"],["set","cookieManager.needsConsentBanner","falseFunc"],["set","xv.disclaimer.displayNewCookiePopup","noopFunc"],["cookie","jour_analytics","false","",""],["cookie","jour_cookies","1","",""],["cookie","jour_functional","true","",""],["cookie","jour_marketing","false","",""],["set","BrockmanAllowedCookies.functional","true"],["set","BrockmanAllowedCookies.targeting","true"],["removeClass","show--consent","body","stay"],["set","xv.disclaimer.displayCookiePopup","noopFunc"],["cookie","LithiumFunctionalCookiesAccepted","2","",""],["cookie","LithiumNecessaryCookiesAccepted","1","",""],["cookie","LithiumPerformanceCookiesAccepted","2","",""],["cookie","LithiumTargetingCookiesAccepted","2","",""],["cookie","Consent","0","",""],["cookie","juwcmp_external","0","",""],["cookie","juwcmp_retargeting","0","",""],["cookie","juwcmp_rolex","0","",""],["cookie","juwcmp_tracking","0","",""],["cookie","rlx-consent","false","",""],["stopAnimation","catch"],["set","realCookieBanner","undefined"],["cookie","isAnalyticsCookiesAccepted","false","",""],["cookieAndReload","isCookieConsentAccepted","true","",""],["set","cockieConsentManagement","noopFunc"],["local","cookieConsent","necessary"],["cookie","consents","essential","",""],["cookie","am-sub","1","",""],["set","dataLayer","[]"],["set","gtag","noopFunc"],["click",["[title=\"Manage Cookies\"]"]],["click",["[title=\"Reject All\"]"],"","1000"],["click",["button.sp_choice_type_11"]],["click",["button[aria-label=\"Accept All\"]"],"","1000"],["click",["button#cmp-consent-button"],"","2500"],["click",[".terms-conditions button.transfer__button"]],["click",[".fides-consent-wall .fides-banner-button-group > button.fides-reject-all-button"]],["local","cv:cookiesAllowed","{\"mandatoryCookies\":true,\"statsCookies\":false,\"marketingCookies\":false}"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:2}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:3}","1year"],["cookie","CookieConsent","{stamp:%27Uv9YOAVP5djCBw71lxhE4rNAfTObaGck2Sn3rKWf9dPCYpqcWvAlpA==%27%2Cnecessary:true%2Cpreferences:false%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:5}","1year"],["local","cookies_settings","{\"json\":{\"state\":\"only-essential\"}}"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year"],["click",["button.sp_choice_type_12[title$=\"Settings\"]"],"","800"],["click",["button[title=\"REJECT ALL\"]"],"","1200"],["click",["button.iubenda-cs-customize-btn","button.iub-cmp-reject-btn","button#iubFooterBtn"],"","1000"],["click",[".accept[onclick=\"cmpConsentWall.acceptAllCookies()\"]"],"","1000"],["cookie","gsbbanner","closed"],["cookie","sncc","P%3D15%3AV%3D33.0.0%26C%3DC01%26D%3Dtrue","","","domain","biomedcentral.com"],["cookie","sncc","P%3D17%3AV%3D54.0.0%26C%3DC01%26D%3Dtrue","","","domain","link.springer.com"],["cookie","sncc","P%3D71%3AV%3D9.0.0%26C%3DC01%26D%3Dtrue","","","domain","apress.com"],["cookie","sncc","P%3D144%3AV%3D10.0.0%26C%3DC01%2CC02%2CC03%2CC04%2CC05%2CC06%26D%3Dtrue","","","domain","scientificamerican.com"],["cookie","OptanonAlertBoxClosed","$currentDate$"],["cookie","visme_cookies_settings","{\"analytics\":false,\"advertisement\":false,\"functionality\":false}","","","domain","visme.co"],["cookie","visme_cookies_use","no","","","domain","visme.co"],["cookie","obiConsent","c1-1|c2-0|c3-0|c4-0|c5-0|ts-$now$|consent-true"],["cookie","cc","{%22disagreement%22:[%22ad%22%2C%22visit%22]%2C%22creation%22:$now$%2C%22update%22:$now$}","","","domain","mediapart.fr"],["cookie","OptanonConsent","groups=C0003%3A0%2CC0004%3A0%2CC0002%3A0%2CC0001%3A1","","","domain","www.saal-digital.de"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","www.saal-digital.de"],["cookie","gdpr","-ga-ads-fbp-htj-yt","2629743"],["local","cookie-data","{\"version\":\"20210906\",\"value\":\"-ga-ads-fbp-htj-yt\"}"],["cookie","eupubconsent-v2","CQUX_xAQUX_xAAcABBENByFgAAAAAAAAABpYAAAAAAGhAAgADgBOAP3AhWEgRAALAAqABwADwAIAAZAA0AB4AEwAKQAVQA3gB-AEIAI4ATQAwwBlADnAHcAP0Af4BJQC-gHtASIAnYBQ4C2AF5gMuAbGBBgCF4qAGAEwARwB7RkAMAJgAjgD2jgA0ADgAPADQAI4AhAD9wIVjoEYACwAKgAcABAADIAGgAPAAmABSACqAG8APwAmgBOADDAGUANEAc4A7gB-gD_AIsAR0AkoB7QEWAIvASIAnYBQ4C2AF5gMsAZcBBggADAAeAGgCFZCAaAAsAJgAVQA3gCOAHOAO4Af4BfQD2gIWARYBBgkADAHcAywB-5KAcAAsADgAPAAmABSACqAI4BCwCLAEXgJEAWwAvMCDBQASAI4ATgA7gD_gKkAVkA_cCFYELykB4ABYAFQAOAAgABkADQAHgATAApABVAD8AMoAaIA5wB-gEWAI6ASUAuoB7QELAIvASIAnYBQ4C2AF5gMsAZcBBgsAYAAeABkAFQAQgAkABsAEcAKQAdwBRQCmgF2AMIAZwA04B1QD2gIFAQsAtgBj4DYwICgQwA.YAAAAAAAAAAA","1year"],["local","user_consent","{\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["cookie","apex__cookiePreferences","Operational"],["local","glue.CookieNotificationBar","[{\"category\":\"2A\",\"date\":\"$currentISODate$\",\"eea\":true,\"siteId\":\"ai.google.dev\",\"status\":\"ACCEPTED\"}]"],["click",["[data-ga-action=\"disallow_all_cookies\"]"]],["click",["button[data-cookies=\"disallow_all_cookies\"]"]],["cookie","USE_COOKIE_CONSENT_STATE","{\"firstParty\":true,\"thirdParty\":false,\"necessary\":true}"],["click",[".js_cookie_content button[data-cookie_consent=\"0\"]"],"","1000"],["cookie","CookieConsent","{stamp:'',necessary:true,preferences:false,statistics:false,marketing:false,method:'explicit'}"],["cookie","cookie-preferences","eyJ2ZXJzaW9uIjoiMjAyNTA1MDciLCJmdW5jdGlvbmFsIjp7ImNhIjp0cnVlfSwiYW5hbHl0aWNhbCI6eyJhdyI6ZmFsc2UsImNlIjpmYWxzZSwiZGQiOmZhbHNlLCJnYSI6ZmFsc2UsIm9wIjpmYWxzZSwidHAiOmZhbHNlfSwibWFya2V0aW5nIjp7ImZiIjpmYWxzZSwiZ21wIjpmYWxzZSwiaW4iOmZhbHNlLCJqcyI6ZmFsc2UsImtrIjpmYWxzZSwibGkiOmZhbHNlLCJtYSI6ZmFsc2UsInJkIjpmYWxzZSwic2MiOmZhbHNlLCJzdCI6ZmFsc2UsInR0IjpmYWxzZX19","","","reload","1"],["local","cookieConsent","{\"performance\":false,\"functionality\":false,\"advertising\":false}"],["click",["button#tarteaucitronAllDenied2"],"","1600"],["local","cookieConsent","{\"analytics\":false,\"functional\":false,\"marketing\":false}"],["cookie","cookieconsent_status","deny","",""],["click",["button.brlbs-btn-accept-only-essential"],"","1000"],["stopListener","DOMContentLoaded","cookieConsent"],["cookie","OptanonConsent","groups=1%3A1%2C2%3A0%2C3%3A1%2C4%3A0%2C5%3A1%2CBG57%3A0%2CBG58%3A0%2CBG59%3A0","1year"],["cookie","ladies-cookies-overlay","%7B%22cookie-category-essential%22%3Atrue%2C%22cookie-category-stats%22%3Afalse%2C%22cookie-category-map_services%22%3Atrue%7D","","","reload","1"],["cookie","opt_out","analyse,werbe"],["cookie","STYXKEY_your_privacy_settings","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%221%22%2C%22advanced%22%3A%220%22%7D","1year","","reload","1"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0%2CC0005%3A1","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A0%2CC0004%3A1"],["cookie","cookieConsent","functional","",""],["cookie","je-cookieConsent","necessary","1year"],["cookie","customerCookieConsent","%5B%7B%22consentTypeId%22%3A103%2C%22consentTypeName%22%3A%22necessary%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A104%2C%22consentTypeName%22%3A%22functional%22%2C%22isAccepted%22%3Atrue%7D%2C%7B%22consentTypeId%22%3A105%2C%22consentTypeName%22%3A%22analytical%22%2C%22isAccepted%22%3Afalse%7D%2C%7B%22consentTypeId%22%3A106%2C%22consentTypeName%22%3A%22personalized%22%2C%22isAccepted%22%3Afalse%7D%5D","1year"],["click",["button[id=\"rejectAll\"]"],"","1000"],["click",["#onetrust-accept-btn-handler"],"","1000"],["click",["button[title=\"Accept and continue\"]"]],["click",["button[title=\"Accept All Cookies\"]"]],["cookie","AtomStore[COOKIES_ACCEPTED]","1","1year","","reload","1"],["cookie","AtomStore[FUNCTIONAL_COOKIES_ACCEPTED]","1","1year"],["cookie","AtomStore[MARKETING_COOKIES_ACCEPTED]","0","1year"],["cookie","euconsent-v2","CPxurkAPxurkAAHABBENDVCgAP8AAE4AAAiQIkNf_X_fb2vj-_p99_t0eY1P9_6_t6wzjheNk-8NyZ_X_J4Xp2M6rB34pqIKuR4kunLBIQdlHGHcTUgg4IkFoSPsYk2MizJKJ7JEmlMbE2dYGG9vn8TT-ZKY70__f__zvn-r___97oAAhCAABAAAAAgAAIAAAgAIAAAAAAAAAAAAAAAAAAAAAAAADA4tAsy0bqaFsHT0Lpo4igRGjCuJWoBQGUQCwtkBhmTPCnZHAR-wnUAAxAADBByGAFEaAICCIIAkKgIkEOBAqJAIdAACgAUIBAFRIgEoiLAQCAA0B8PAKKAJSLGDKhIidcCMKxIPu-QAAEAQAAIAAQAAAABAJCgAYAAiCgGgAwABEFARABgACIKAqADAAEQUBkAGAAIgoDwAMAARBQIQAYAAiCgTAAwABEFAqABgACIKAAAA.f-AACcAAAAAA","","","domain","mundodeportivo.com"],["click",["[data-paywall-notifier=\"consent-agreetoall\"]"],"","1000"],["cookie","cookiepreferences","necessary#true|marketing#false"],["cookie","hp__gdpr_consent","!demographics=false!googletagmanager=false!facebook=true!twitter=true!instagram=true!youtube=true!optimize=false!helphero=false!fbpixel=false!iterable=false!kayakWidget=false!vimeo=true!lastminute=false!apple=true!google=true!hotjar=false!getYourGuide=false!gad=false","1year","","reload","1"],["cookie","gdpr","{%22version%22:%221.0_tracking%22%2C%22options%22:{%22typo3%22:true%2C%22gdpr%22:true%2C%22openstreetmap%22:true%2C%22vimeo%22:true%2C%22youtube%22:true%2C%22recaptcha%22:true%2C%22googlemaps%22:true%2C%22tracking%22:false}}"],["cookie","eupubconsent-v2","CP0tkXAP0tkXAAcABBENAXEwAAAAAAAAAAYgAAAAAAHBAHwAAQADQAOAA8ADIALAAjgBQACuAFsARYAlwBfQDUANUAc4A8gB8gEDAIOARwAn8BQwFFALsAZwA3gB6AD5AIbAReAj0BIoCSwErAJlgTYBNoClwFPgLCgWIBYoC6gF3ALyAYFAw8DEAGLQMhAyMBkwDPwGhANGAaYA1MBroDaAG3AN0AcEA6gB2ADuoHkgeUA96B8gHyhIHAACAAFwAUABUADkAHgAgABhADIANQAeABMACqAG8APQAhIBDAESAI4ASwAmgBSgDDAGWANkAd8A9gD4gH2AfoBAICLgIwARoAlIBQQCoAFXALmAYoA2gBuADiAJEATsAocBR4CkQFNgLYAXIAu8BeYDBgGGgMkAZOAzmBrAGsgN1AcmA5cB44YCgAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAAqABXgC2ALkAcwB3AEMAIkARYAlwBSACtAGcANSAbIBwADjAHOAPIAfgBAACMAEmAJ0AUUApcBXgFfALsAX4AzgBsgDbAG8AOOAc0A6gB2QD1AHyAP2AhIBDYCLwEdQJEAkUBJcCWgJeATYAnYBQkCkQKSAU2AsUBaIC5AF0ALuAXoAwIBh4DHoGRgZIAycBnIDPAGhANMga0BrsDcgN0AdQA7gB7wgCcAAEAAwADgAKAAigBOAFgAMIAeAB6AEIAI4ATAArgBbgDmAO4AhgBEgCLAEuAKQAVoAzgBqQDZAOAAcYA5wB5AD5AH4AQAAjABJgCdAFFAKXAV4BXwC7AF-AM4AagA2wBvADjgHNAOyAeoA-QB-wEJAIbAReAjuBIgEigJLgS0BLwCbAE7AKEAUkApuBYgFigLRAXIAugBdwC9AGBAMPAY8AyQBk4DOQGhANMga0BroDdAHUAO4Ae8KARgAigBUAFgAQgAmABcAEcAKQAZQA1ABwAEcAKLAV4BXwC7AF-AM4AbwA5oB-wEegJFAS8AmwBYoC0QFsALuAXoAw8BnIDPAGhQNaA14BuQD3hgCAAEUAKgAsACEAEwARwApABqADgAI4AUWArwCvgF2AL8AZwA3gBzQD9gI9ASKAl4BNgC0QFsALuAXoAw8BnIDPAGhQNaA10B7wD4hwF6AAwAEQAOAA8AC4AGQAWAA5AB8AEcAJoAUAArgBbAC-AGgAQgAiwBHACXAFIALIAXwAwoBmgGcANQAc4A7gB5AD5gIAAgcBBwEIAI4ATiAnwCfgFFAKWAVAArIBdgC9AGcAN4AccA6QB6AD5AIbAREAioBHoCRQElgJWATEAmWBNgE2gKQAUmApcBVQCxAFlALUAWzAugC6gF3AL6AYEAxABiYDFgGQgMmAZeAz8BoQDRoGmAaaA1OBroGwANoAbcA48BywDnwHWAOwAdxA8kDygHpAPeAfEA-UB9oD8R0EcABcAFAAVAA5AB8AIAAXQAwADUAHgATAAqwBcAF0AMQAZgA3gB6gEMARIAlgBNACjAFKAMMAZQA0QBsgDvAHtAPsA_QB_wEWARgAlIBQQCrgFiALmAXkAxQBtADcAHEAOoAi8BIgCVAEyAJ2AUOAo-BTQFNgLFAWwAuABcgC7QF3gLzAYMAw0BjwDJAGTgMqAZYAzkBogDVQGsAN1AcWA5MBy4DxwH1kAFwACAAMgAsACaAF8ANAApABZAC-AGcANQAc4BHACcAE-gKGAooBSwCsgFiALSAXYA3gBzQD0AI9ASLAmwCbQFJgLEgWyBbQC7gF5AMCAYlAzwDPwGhANTAa6A2ABtwDnwHRgOwgeSB5QD3gHxEIEAACwAKAAuABiAEwAKoAXAAxABvAD0AI4Ad4A_wCUgFBAKuAXMAxQBtADqAJUAU0AsUBaIC4AFyAMnAZyA0QBqoDgAHjkgGIABgAHAAXAAyACwAHIARwAmgBUAC-AGQANoAhABSACyAGdANQA1QB3AEAAI4AT6ApoCoAFZALSAXYA3gB8gEVAI6AR6AkUBKwCWoE2ATaApMBVICxAFlALuAYsAyyBngGfgNCAa6A2ABuQDsAHlAPeJQHQAEAALAAoAByAGAAYgA8ACYAFUALgAYoBDAESAI4AUYA2QB3gD8AKuAYoA6gCLwEiAKPAWKAtgBeYDJwGcgNYAcAUgYgALgAoACoAHIAPgBBADAANQAeABMACkAFUAMQAZoBDAESAKMAUoAygBogDZAHfAPwA_QCLAEYAJSAUEAq4BcwC8gGKANoAbgBF4CRAE7AKHAU2AsUBbAC4AFyALtAXmAw0BkgDJwGcwNYA1kBuoDkwHLgPHKAQAALgAZABYADkAI4ATQAqABfADIAG0AQgAiwBHACZAFIALIAXwAwgBnQDUANUAc4A7oB8gH2AQAAjgBPgChgFLgKyArYBYoC6gLsAa8A3gB2wD0AH_AR0Aj0BIoCSwExQJsAm0BSACnwFiALoAXcAvIBfQDAgGLAMmgZ4Bn4DQgGiQNSA1OBroGwAOCAdgA7gB5QD3gHxAPlAA.YAAAAAAAAAAA","1year"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0005%3A0%2CC0004%3A0%2CC0048%3A1%2CC0030%3A1%2CC0046%3A1%2CC0032%3A1%2CC0033%3A1%2CC0057%3A1%2CC0054%3A1%2CC0056%3A1%2CC0043%3A1%2CC0029%3A1%2CC0055%3A1%2CC0026%3A1","1year"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:true%2Cmarketing:true%2Cmethod:%27explicit%27%2Cver:1}","1year","","reload","1"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":false,\"6\":false}"],["cookie","_x13eucookie","{\"1\":true,\"2\":false,\"3\":false,\"4\":false,\"5\":true,\"6\":false}"],["cookie","consent_identifier","16f69085-c6f2-42f6-a4cd-807b24a37c0b","","","reload","1"],["cookie","consent_setting","analytics%3A0%7Cfunctional%3A1%7Cmarketing%3A0"],["click",["#cmpwrapper >>> #cmpbntyestxt"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_no"],"","1000"],["click",["#cmpwrapper >>> .cmptxt_btn_save"],"","1000"],["cookie","zdf_cmp_client","{%22version%22:%22v1%22%2C%22iteration%22:1%2C%22consents%22:[{%22id%22:%22personalisierung%22%2C%22value%22:false}%2C{%22id%22:%22socialMedia%22%2C%22value%22:true}%2C{%22id%22:%22instagram%22%2C%22value%22:true}%2C{%22id%22:%22twitter%22%2C%22value%22:true}%2C{%22id%22:%22facebook%22%2C%22value%22:true}%2C{%22id%22:%22drittsysteme%22%2C%22value%22:true}%2C{%22id%22:%22erforderlich%22%2C%22value%22:true}%2C{%22id%22:%22erfolgsmessung%22%2C%22value%22:true}]}"],["click",["#pubtech-cmp #pt-close"]],["cookie","acepta_cookie","acepta","",""],["cookie","acceptedCookies","{\"necessary\":true,\"functionallity\":true,\"analysis\":false,\"marketing\":false}"],["cookie","cn-cc","%7B%22ccGoogleTagManager%22%3Afalse%2C%22ccGA4%22%3Afalse%2C%22ccSalesviewer%22%3Afalse%7D"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0005%3A1%2CC0002%3A0%2CC0004%3A0%2CC0003%3A0","1year","","reload","1","domain","mesta.net"],["cookie","cookieConsent","{%22essential%22:true%2C%22tracking%22:false%2C%22marketing%22:false}"],["click",[".didomi-continue-without-agreeing"],"","1000"],["cookie","umr-data-consent","{%22essential%22:true%2C%22functional%22:null%2C%22statistics%22:false%2C%22marketing%22:false}"],["click",["button[title=\"Accepter\"]"]],["click",[".btns-container > button[title=\"Tilpass cookies\"]"],"","1000"],["click",["2000",".pm-main > .type-box:nth-of-type(1) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(2) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(3) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100",".pm-main > .type-box:nth-of-type(4) .tcfv2-stack .pur-buttons-container > button:nth-of-type(2)","100","button.sp_choice_type_SAVE_AND_EXIT"]],["cookie","tracking-preferences","{%22destinations%22:{%22Amplitude%22:false%2C%22Braze%20Cloud%20Mode%20(Actions)%22:false%2C%22Braze%20Web%20Mode%20(Actions)%22:false%2C%22FullStory%22:false%2C%22Hindsight%22:false%2C%22Impact%20Partnership%20Cloud%22:false%2C%22Oura%20Marketing%20Id%20Middleware%20(Oura)%22:false%2C%22Statsig%22:false%2C%22Visual%20Tagger%22:false%2C%22Webhooks%22:false%2C%22Facebook%20Conversions%20API%20(Actions)%22:false%2C%22Google%20Tag%20Manager%22:false%2C%22Snap%20Conversions%20Api%22:false}%2C%22custom%22:{%22functional%22:false%2C%22marketing%22:false%2C%22advertising%22:false}}"],["cookie","website_privacycookie_relaunch","accetta"],["cookie","website_privacycookie","accetta"],["cookie","cookiepolicy","1-1722973184631"],["click",["h2 ~ div[class^=\"_\"] > div[class^=\"_\"] > a[rel=\"noopener noreferrer\"][target=\"_self\"][class^=\"_\"]:only-child"]],["cookie","OptanonConsent","groups=1%3A1%2C2%3A0%2C3%3A1%2C4%3A0%2CV2STACK42%3A0"],["cookie","consent-cookie-toggles","[{%22type%22:%22social%22%2C%22value%22:3}%2C{%22type%22:%22remaining%22%2C%22value%22:3}]"],["cookie","plenty-shop-cookie","{\"necessary\":{\"amazonPay\":true,\"consent\":true,\"consentActiveStatus\":true,\"externalId\":true,\"session\":true,\"csrf\":true,\"paypal-cookies\":true},\"tracking\":{\"googleanalytics\":false,\"bingads\":false},\"marketing\":{\"googleads\":false,\"facebookpixel\":false,\"pinterest\":false},\"media\":{\"reCaptcha\":true},\"convenience\":{\"languageDetection\":false}}"],["cookie","disclaimer","2015040809"],["cookie","ConsentCookie","required:1,functional:1,analytic:0"],["cookie","CookiePermissionInfo","{\"LastModifiedDate\":\"1\",\"ExpirationDate\":\"1\",\"Allow\":true,\"CategoryPermission\":[{\"Category\":\"Cat.8\",\"Permission\":true},{\"Category\":\"Cat.9\",\"Permission\":true},{\"Category\":\"Cat.10\",\"Permission\":false},{\"Category\":\"Cat.12\",\"Permission\":false}]}"],["click",["button[title^=\"Alle akzeptieren\" i]"],"","1000"],["click",["button[aria-label=\"I Accept\"]"],"","1000"],["cookie","sve_cc_options","{\"values\":[{\"key\":\"necessary\",\"checked\":true},{\"key\":\"ad_storage\",\"checked\":false},{\"key\":\"analytics_storage\",\"checked\":false},{\"key\":\"functionality_storage\",\"checked\":false}],\"version\":\"2023-1\",\"timestamp\":1}"],["click",[".ReactModal__Overlay button[class*=\"terms-modal_done__\"]"]],["cookie","cookiesRules","{\"analytics\":false,\"personalized\":false,\"ads\":false}"],["click",["#usercentrics-root >>> button[data-testid=\"uc-deny-all-button\"]"],"","1000"],["cookie","OptanonConsent","groups=BG117%3A1%2CC0001%3A1%2CC0003%3A1%2CC0002%3A1%2CSPD_BG%3A1%2CC0004%3A1"],["cookie","consentUUID","a1751fd7-1671-4239-982b-e9ae1abe6cc3_34_38"],["click",["button.iubenda-cs-accept-btn"],"","2000"],["set","_iub.cs.options.callback.onConsentRejected","noopFunc"],["set","_iub.cs.options.callback.onConsentFirstRejected","noopFunc"],["click",["button.iubenda-cs-close-btn"]],["click",["button[title=\"Akzeptieren und weiter\"]"],"","1000"],["click",["#didomi-notice-agree-button"],"","1000"],["click",["#didomi-notice-agree-button"]],["cookie","nmcmpv2","{\"ad\":0,\"analytics\":0,\"functionality\":0,\"personalization\":0,\"security\":0}"],["click",["#CybotCookiebotDialogBodyButtonDecline"],"","1000"],["cookie","tv2reg_cookie_consent","{\"revision\":1,\"consent\":[{\"handle\":\"necessary\",\"value\":true},{\"handle\":\"functional\",\"value\":false},{\"handle\":\"statistics\",\"value\":false},{\"handle\":\"preferences\",\"value\":false},{\"handle\":\"marketing\",\"value\":true}]}"],["cookie","cookieConsents","{%22required%22:true%2C%22statistics%22:null%2C%22comfort%22:true%2C%22personalization%22:null}"],["click",["button[title=\"Akzeptieren\"]"],"","1000"],["cookie","CookieConsent","{stamp:%27WpKgN4qzUCpEZsz6QOUxyXrv30fnb7GdP7uhCS2+tW4zpN9MSRfCig==%27%2Cnecessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:false%2Cmethod:%27explicit%27%2Cver:1%2Cutc:$now$}"],["click",["button#btn-gdpr-accept"],"","1500"],["click",["button.button__skip"]],["replaceText","script","typeof jQuery !==","(()=>{window.addEventListener(\"load\",(function(){if(window.localStorage.appconsent){const consents=window.JSON.parse(window.localStorage.appconsent);if(consents&&consents.consents&&consents.consents.vendors){for(vendor of consents.consents.vendors){if(vendor.name===\"Facebook\"&&vendor.status===1)return}}}let i=0;var intervalId=window.setInterval((function(){try{i+=1;if(typeof _gtm?.consent?.cm?.strategy?.updateExtraVendorStatus!==\"function\")return;[\"facebook\",\"instagram\",\"pinterest\",\"twitter\",\"youtube\"].forEach((vendor=>{_gtm.consent.cm.strategy.updateExtraVendorStatus(vendor,!0)}))}catch(_){return}if(i===5)clearInterval(intervalId)}),1e3)}))})();typeof jQuery !=="],["set","_gtm.consent.cm.strategy.options.cmpay.enabled","false"],["cookie","cookie-preferences","{%22necessary%22:true%2C%22marketingAndAnalytics%22:false%2C%22functional%22:false%2C%22advertising%22:false}","","","reload","1","domain","app.idagio.com"],["cookie","cookie-preferences","{%22necessary%22:true%2C%22marketingAndAnalytics%22:false%2C%22functional%22:false%2C%22advertising%22:false}","","","reload","1","domain","www.idagio.com"],["click",["a.cmptxt_btn_no"],"","1000"],["cookie","Cookie","accept_cookies,,","","","reload","1"],["cookie","general_cookie_consent",""],["click",["button[title=\"Einwilligen und weiter\"]"],"","1000"],["click",["button[data-cc-action=\"accept\"]"],"","1000"],["click",["button[data-testid=\"uc-button-decline\"]"],"","1000"],["click",["button[data-testid=\"uc-button-accept-and-close\"]"],"","1000"],["click",["button[id=\"onetrust-reject-all-handler\"]"],"","1500"],["cookie","acceptedCookies","{\"strictlyNecessary\":true,\"marketingCookies\":false}"],["click",["a.cookie-permission--accept-button"],"","1600"],["cookie","OptanonAlertBoxClosed","$currentDate$","1year","","","domain","automobiles.honda.com"],["cookie","OptanonConsent","groups=C0001:1,C0002:1,C0003:1,C0004:1","1year","","","domain","automobiles.honda.com"],["click",["button[data-testid=\"buttonCookiesAccept\"]"],"","1500"],["cookie","pref","%7B%22t%22%3A%22explicit%22%2C%22f%22%3Afalse%2C%22a%22%3Afalse%2C%22m%22%3Afalse%7D"],["cookie","cookie-perms","2%3A$now$%7Cf","","","domain","stripe.com"],["click",["button.sc-9a9fe76b-0.jgpQHZ"],"","1000"],["click",[".qc-cmp2-summary-buttons > button[mode=\"primary\"]"],"","3000"],["click",["button[class*=\"cipa-accept-btn\"]"],"","2000"],["click",["button[data-js=\"cookieConsentReject\"]"],"","1000"],["click",["button[id=\"didomi-notice-disagree-button\"]"],"","1000"],["click",["button[onclick=\"Didomi.setUserDisagreeToAll();\"]"],"","1000"],["click",["button.decline-button"],"","1000"],["click",["button[data-testid=\"cookies-politics-reject-button--button\"]"],"","1000"],["click",["button[title*=\"Zustimmen\" i]"],"","1000"],["cookie","CookieConsentSyreta","eyJ2ZXJzaW9uIjoxLCJjYXRlZ29yeSI6WyIxIl19"],["cookie","cc_cookie","{\"categories\":[\"necessary\"],\"level\":[\"necessary\"],\"revision\":0,\"data\":null,\"rfc_cookie\":false,\"consent_date\":\"$currentISODate$\",\"consent_uuid\":\"a3cbbb35-63e1-4ee9-ab8c-b327fd3a863e\",\"last_consent_update\":\"$currentISODate$\"}"],["click",["button[data-cookiefirst-action=\"reject\"]"],"","1000"],["click",["button[title=\"Akzeptieren & Weiter\"]"],"","1000"],["click",["button[title=\"Accept & Continue\"]"],"","1000"],["cookie","consent_settings","{\"consentAnalytics\":false,\"consentMarketing\":false\"lastUpdated\":1}"],["click",["button[onclick=\"CookieInformation.declineAllCategories()\"]"],"","1000"],["click",["button.reject-btn"],"","1000"],["click",["button.accept-btn"],"","1000"],["click",["button[title=\"Alle Cookies akzeptieren\"]"],"","1000"],["click",["button[data-test-id=\"customer-necessary-consents-button\"]"],"","1000"],["cookie","tavex_cookie_consent","{\"necessary\":true,\"preference\":false,\"marketing\":false,\"statistic\":false}"],["click",["button#truste-consent-required"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true,\"preferential\":false,\"analytics\":false,\"marketing\":false}","","","reload","1"],["cookie","ett_cookie_acceptance","{\"strictlyNecessaryCookies\":true,\"analysisCookies\":false,\"functionaliyOrPersonalizationCookies\":false}"],["click",["button.blp-cookie-notice__btn--reject"],"","1000"],["cookie","wc__cookie-consent","{\"functionality\":false,\"performance\":false,\"tracking\":false}"],["cookie","userCookieConsent-145","{\"1\":true,\"2\":false,\"3\":false}"],["local","cookieConsent","{\"functional\":true,\"statistical\":false,\"marketing\":false}"],["cookie","user_cookie_consent","{\"essential\":true,\"analytics\":false,\"social\":false}"],["click",["button[aria-label=\"Vypnúť personalizáciu\"]"],"","1000"],["click",["button#popin_tc_privacy_button"],"","1000"],["click",["button#cb-RejectAll"],"","1000"],["click",["button[name=\"decline-all\"]"],"","1000"],["click",["button#saveCookieSelection"],"","1000"],["click",["button[data-role=\"necessary\"]"],"","1000"],["cookie","CookieConsent","mandatory"],["click",["div#cookiescript_accept"],"","1000"],["click",["button.cky-btn-reject"],"","1000"],["cookie","cookies_confirmed","1;2,3,4,5","","","reload","1"],["click",["button[aria-label=\"Reject all\"]"],"","1000"],["click",["div#consent_prompt_reject"],"","1000"],["click",["button.cookieselection-confirm-necessary"],"","2500"],["click",["button.btn--white.l-border.cookie-notice__btn"],"","1000"],["click",["a#bstCookieAlertBtnNecessary"],"","1000"],["cookie","cookie_accepted","{\"first_option\":true,\"second_option\":false}"],["click",["button.ch2-deny-all-btn"],"","1500"],["cookie","anthropic-consent-preferences","{\"analytics\":false,\"marketing\":false}","","","reload","1"],["cookie","BIH-Cookie","requiredCookies"],["cookie","COOKIES_SETTINGS_N","technicalallowed"],["click",["a[aria-label=\"Continue without accepting\"]"],"","1000"],["click",["a[data-mrf-role=\"userPayToReject\"]"],"","1000"],["click",["button.ccm--decline-cookies"],"","1000"],["click",["button#c-s-bn"],"","1000"],["cookie","cookieconsent_status","!tarteaucitron=true!website=true!youtube=true!openstreetmap=true!matomo=false"],["click",["a[data-cookies-action=\"accept\"]"],"","1000"],["click",["span[data-qa-selector=\"gdpr-banner-configuration-button\"]"],"","300"],["click",["span[data-qa-selector=\"gdpr-banner-accept-selected-button\"]"],"","500"],["click",["button[data-cookies=\"disallow_all_cookies\"]"],"","1000"],["cookie","gen_consent","{\"choices\":{\"site-improve\":false,\"google-analytics\":false,\"google\":false,\"watchity\":false,\"twitter\":false}}"],["click",["a[onclick=\"denyCookiePolicyAndSetHash();\"]"],"","1000"],["cookie","cookie_consent_consent","gived"],["cookie","_consentik_cookie","[{\"categoriesSelected\":[\"necessary\"]}]"],["click",["a.cc-deny"],"","1000"],["click",["button.orejime-Modal-saveButton"],"","1000"],["cookie","cookie-ag","{\"necessary\":1,\"functional\":0,\"performance\":0,\"marketing\":0}"],["cookie","UN_cookie_consent_v2","%7B%22marketing%22%3A0%2C%22statistics%22%3A0%2C%22personalization%22%3A0%2C%22time%22%3A1%2C%22id%22%3A%221%22%7D","","","reload","1"],["click",["button[aria-disabled=\"false\"]"],"","1000"],["click",["button.dp_accept"],"","1000"],["cookie","cookie-consent","given"],["click",["pie-cookie-banner >>> pie-button[data-test-id=\"actions-necessary-only\"]"],"","1000"],["cookie","cds_cs","{\"cookies\":{\"cookies_performance_analytics\":0,\"cookies_functional\":0,\"cookies_marketing_targeting\":0},\"version\":6,\"all\":0}"],["click",["button.btn.btn-success"],"","750"],["click",["button[aria-label=\"allow cookies\"]"],"","1000"],["cookie","COOKIE_CONSENT","{\"technical-cookies\":true,\"analytics\":false,\"ads\":false}"],["cookie","cookie_setting","{\"functional\":true,\"analytic\":false}"],["cookie","user_agree_to_save","true","",""],["cookie","userPrivacyCookie","{\"analytics\":{\"enabled\":false,\"date\":1},\"marketing\":{\"enabled\":false,\"date\":1}}"],["cookie","allow-cookies","essential-only"],["click",["span.btn-btn-save"],"","1500"],["click",["button[data-action=\"disallow-all\"]"],"","1000"],["local","consent","{\"version\":1,\"consent\":{\"essential\":\"1\",\"analytics\":0,\"marketing\":0,\"external\":\"1\"}}"],["click",["dock-privacy-settings >>> bbg-button#decline-all-modal-dialog"],"","1000"],["cookie","cookiesSettings","{\"necessary\":true}","","reload","1"],["click",["button.cookie-consent__button--decline"],"","1000"],["click",["button.cn-decline"],"","1000"],["click",["button#js-gateaux-secs-deny"],"","1500"],["click",["button.qa-cookie-consent-accept-required"],"","1500"],["click",[".cvcm-cookie-consent-settings-basic__learn-more-button"],"","600"],["click",[".cvcm-cookie-consent-settings-detail__footer-button"],"","750"],["local","iracingCookieSettings","{\"performance-cookies\":false,\"functional-cookies\":false,\"marketing-cookies\":false}"],["click",["span.ucm-popin-close-text"],"","1000"],["cookie","cookieconsent_mode","[]"],["click",["button.Avada-CookiesBar_BtnDeny"],"","1000"],["cookie","orejime","{\"google-analitics\":false,\"wordpress\":true}"],["cookie","_notified_","Cookies verified:"],["click",["button#declineButton"],"","1000"],["click",["a[fs-cc=\"deny\"]"],"","1000"],["click",["button[data-test-id=\"decline-button\"]"],"","2400"],["cookie","gdprCookiesAccepted","bhWebsiteAccepted:true"],["cookie","razzi_newsletter_popup_prevent","$now$"],["click",["button#consent_wall_optout"],"","1000"],["cookie","gdpr-opt-ins","[]"],["cookie","gdpr-categories","[%22required%22]"],["click",["button#tarteaucitronDenyAll"],"","1000"],["cookie","csrv_cookie_consent","{\"essential\":true,\"ad_storage\":false,\"analytics_storage\":false,\"ad_user_data\":false,\"ad_personalization\":false}"],["cookie","cookienote","set"],["click",["button#wi-CookieConsent_Selection"],"","1000"],["click",["button#CookieInfoDialogDecline"],"","1000"],["click",["div.agree-mandatory"],"","1000"],["click",["button[aria-label=\"deny cookies\"]"],"","1000"],["cookie","COOKIE_CONSENT","functi-0|market-0"],["local","CXAgreeTerms","{\"agreed\":true}"],["cookie","cookiefirst-consent","%7B%22necessary%22%3Atrue%2C%22performance%22%3Afalse%2C%22functional%22%3Atrue%2C%22advertising%22%3Afalse%2C%22type%22%3A%22category%22%7D","1year"],["click",["button[data-action=\"basic-cookie\"]"],"","1000"],["click",["button[data-cookie_version=\"true3\"]"],"","1000"],["cookie","cookiebar","marketing=0&statistic=0","","","reload","1"],["click",[".cookie-overlay[style] .cookie-consent .cookie-button-group .cookie-buttons #cookie-deny"],"","1000"],["click",["button#cookieAccept"],"","1000"],["cookie","orejime","{\"system\":false,\"google-analytics\":false}"],["click",["button#elc-decline-all-link"],"","1000"],["click",["button#consent-reject-all"],"","1000"],["click",["button#accept-all-cookies"],"","1000"],["click",["button[aria-label=\"Reject\"]"],"","1000"],["click",["a#reject-button"],"","700"],["click",["a#reject-button"],"","900"],["cookie","cookie_consent","necessary=granted&marketing=denied&functional=denied"],["click",["button.essentialCat-button"],"","3600"],["cookie","cookies_and_content_security_policy","[]"],["cookie","cookieConsentPrefs","{\"cg_essential\":1,\"cg_analytical\":0,\"cg_marketing\":0,\"expire\":1,\"secure\":1}"],["click",["button#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll"],"","1000"],["click",["button[aria-label=\"Rechazar\"]"],"","1000"],["cookie","fyCcDecision","{\"ccStatistics\":false}"],["click",["button#gr-btn-agree"],"","1000"],["cookie","CookieScriptConsent","{\"action\":\"reject\",\"consenttime\":1,\"categories\":\"[]\"}"],["click",["button[onclick*=\"(()=>{ CassieWidgetLoader.Widget.rejectAll\"]"],"","1000"],["click",["button#zdf-cmp-deny-btn"],"","1000"],["cookie","moove_gdpr_popup","%7B%22strict%22%3A%221%22%2C%22thirdparty%22%3A%220%22%2C%22advanced%22%3A%221%22%7D"],["cookie","okosgazdi_gdpr_cookies_accepted_list","{\"0\":\"necessary\"}"],["cookieAndReload","okosgazdi_gdpr_cookies_state_agreed","1","",""],["click",["a.aanvaarden.green.active"],"","1000"],["click",["button[aria-label=\"Only necessary\"]"],"","1000"],["click",["button[data-action=\"reject\"]"],"","1000"],["click",["button.osano-cm-denyAll"],"","1000"],["click",["._brlbs-accept > ._brlbs-btn-accept-all"],"","1000"],["click",["button.it-cc__button-decline"],"","1000"],["click",["button#btn-accept-cookie"],"","1000"],["cookie","Cookie_Consent","1%2C1%2C1%2C0%2C0"],["click",["a.footer-cookies-button-save-all"],"","1000"],["local","cookieSelection","[true,false,false]"],["click",["button#js_keksNurNotwendigeKnopf"],"","1000"],["local","btdm.cookies","[0,1]"],["cookie","ongeo_cookie","{\"cookies-necessary\":true,\"cookies-preferences\":false,\"cookies-analytical\":false,\"cookies-marketing\":false,\"cookies-other\":false}"],["click",[".show.modal .modal-dialog .modal-content .modal-body #cookieStart input[onclick=\"wsConsentDefault();\"]"],"","1000"],["click",["button.js_cookie-consent-modal__disagreement"],"","1000"],["click",["button#UCButtonSettings"],"","800"],["click",["button#CybotCookiebotDialogBodyLevelButtonAccept"],"","900"],["cookie","cookies_consent_reco","false","",""],["cookie","cookies_consent_performance","false","",""],["cookieAndReload","cookies_consent_targeting","false","",""],["cookie","cookies_consent_set","$now$"],["cookie","wpconsent_preferences","{\"essential\":true,\"statistics\":false,\"marketing\":false}"],["cookie","bmf_bstage_accept_cookie","{\"e\":true,\"f\":false,\"a\":false,\"d\":1}"],["click",[".cookie-warning-active .cookie-warning-wrapper .gdpr-cookie-btns a.gdpr_submit_all_button"],"","1000"],["cookie","cookieSettings","{\"essential\":true,\"functional\":false,\"analytical\":false,\"advertising\":false}","","","reload","1"],["cookie","cookie.setting","basic"],["click",["pnl-cookie-wall-widget >>> button.pci-button--secondary"],"","2500"],["cookie","cookie_preferences","{\"advertising\":false,\"analytics\":false,\"version\":2}"],["cookie","_cookiefunctional","true","",""],["cookie","_cookieanalytics","false","",""],["cookie","_cookiepersonalization","false","",""],["cookie","_cookienew","acknowledged"],["cookie","dsgvo_preferences","{\"cookiebanner\":1,\"dsgvo_statistics\":\"0\",\"dsgvo_marketing\":\"0\",\"dsgvo_external_3rd_party_youtube\":\"1\"}","","reload","1"],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"] + button:not([class*=\" \"])"],"","2300"],["click",["body > div[class] > div[class] > div[class]:has(a[href*=\"holding.wp.pl\"]) > div[class] > div[class]:only-child > button:first-child"]],["click",["body > div[class] > div[class] > div[class] > div[class][aria-label=\"Treść informacji\"][aria-live=\"polite\"] + div[class] > div[class]> button:last-child"]],["click",["div[class]:has(a[href*=\"holding.wp.pl\"]) div[class]:only-child > button[class*=\" \"]:not(#wp-article-save-button) + button:not([class*=\" \"])"]],["click",["[id=\"CybotCookiebotDialogBodyButtonDecline\"]"],"","2000"],["cookie","OptanonConsent","groups=C0001%3A1%2CC0002%3A0%2CC0003%3A1%2CC0004%3A0","","","domain",".wrc.com"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain",".wrc.com"],["cookie","CookieConsent","{necessary:true%2Cpreferences:true%2Cstatistics:false%2Cmarketing:false}","1year"],["local","cookie-consent","{\"name\":\"cookie-consent\",\"default\":false,\"date\":\"$currentDate$\",\"permissions\":{\"ad_personalization\":\"denied\",\"ad_storage\":\"denied\",\"ad_user_data\":\"denied\",\"analytics_storage\":\"denied\",\"personalization_storage\":\"denied\",\"functionality_storage\":\"granted\",\"security_storage\":\"granted\"}}"],["cookie","cookieConsent","[{\"name\":\"essenziell\",\"value\":\"on\"},{\"name\":\"komfort\",\"value\":\"off\"},{\"name\":\"marketing\",\"value\":\"off\"},{\"name\":\"statistik\",\"value\":\"off\"},{\"name\":\"speichern\",\"value\":\"on\"}]"],["cookie","sparda.privacySettings","[\"necessary\",\"\",\"\",\"\"]"],["cookie","EGDATA_COOKIES_2","eyJnb29nbGVBbmFseXRpY3MiOmZhbHNlLCJzZWxmSG9zdGVkQW5hbHl0aWNzIjp0cnVlLCJnb29nbGVDb25zZW50Ijp7ImFkX3N0b3JhZ2UiOiJkZW5pZWQiLCJhZF91c2VyX2RhdGEiOiJkZW5pZWQiLCJhZF9wZXJzb25hbGl6YXRpb24iOiJkZW5pZWQiLCJhbmFseXRpY3Nfc3RvcmFnZSI6ImRlbmllZCIsImZ1bmN0aW9uYWxpdHlfc3RvcmFnZSI6ImdyYW50ZWQiLCJwZXJzb25hbGl6YXRpb25fc3RvcmFnZSI6ImRlbmllZCIsInNlY3VyaXR5X3N0b3JhZ2UiOiJncmFudGVkIn0sImFocmVmc0FuYWx5dGljcyI6ZmFsc2V9","","","domain",".egdata.app"],["click",["cmp-banner >>> cmp-dialog >>> cmp-button >>> .button.button--primary"],"","1000"],["replaceText","script","(self","(()=>{let t,e=!1;const o=new MutationObserver(((e,o)=>{const c=t?.querySelector('cmp-button[variant=\"primary\"]');c&&(c.click(),o.disconnect())})),c={apply:(c,n,a)=>{const r=Reflect.apply(c,n,a);return!e&&n.matches(\"cmp-dialog\")&&(e=!0,t=r),o.observe(r,{subtree:!0,childList:!0}),r}};window.Element.prototype.attachShadow=new Proxy(window.Element.prototype.attachShadow,c)})();(self","sedCount","1"],["local","memegenqc-cookie-consent","{\"analytics\":false,\"advertising\":false,\"timestamp\":$now$}"],["cookie","lvh_cookies_accepted","{%22GB%22:[%22essential%22]}"],["local","cookieConsent","necessary,preferences"],["cookie","ac","{\"version\":\"1\",\"functional_storage\":\"granted\",\"analytics_storage\":\"denied\",\"ad_storage\":\"denied\"}","1year","","reload","1"],["local","wistia_cookie_consent","{\"ad_storage\":\"denied\",\"analytics_storage\":\"denied\",\"functionality_storage\":\"granted\",\"personalization_storage\":\"denied\",\"security_storage\":\"granted\",\"ad_user_data\":\"denied\",\"ad_personalization\":\"denied\"}"],["click",["button.btn.btn--privacy-primary"],"","1000"],["cookie","zenski_cmp","basic"],["cookieAndReload","cookie_agreement_level","IlJFUVVJUkVEIg=="],["cookieAndReload","cookie_agreement_level","FUNCTIONAL"],["cookie","cookie_consent","%7B%22functional%22%3A1%2C%22analytics%22%3A0%2C%22ads%22%3A0%7D","1day","","reload","1"],["click",[".hds-cc__target >>> .hds-cc__all-cookies-button"]],["cookie","OptanonConsent","groups=C0001%3A1%2CC0003%3A0%2CC0004%3A0%2CC0002%3A1","","","domain","jysk.no"],["cookie","OptanonAlertBoxClosed","$currentDate$","","","domain","jysk.no"],["cookie","dp_cookieconsent_status","{\"status\":\"approved\",\"checkboxes\":[{\"name\":\"statistics\",\"checked\":false},{\"name\":\"marketing\",\"checked\":false}]}"],["stopScript","document.oncontextmenu"],["stopOnRead","disableSelection"],["stopScript","document.ondragstart"],["stopScript","disableSelection","reEnable"],["stopOnRead","disable_copy"],["stopOnRead","document.oncontextmenu"],["stopOnRead","document.onmousedown"],["stopOnRead","document.onselectstart"],["stopOnRead","document.onkeydown"],["stopOnRead","document.oncopy"],["stopOnWrite","disableEnterKey"],["stopOnWrite","document.ondragstart"],["stopScript","document.onkeydown"],["stopListener","keydown"],["removeAttribute","oncontextmenu"],["stopScript","$","contextmenu"],["stopListener","contextmenu","preventDefault"],["stopOnRead","nocontext"],["stopListener","contextmenu"],["stopOnWrite","stopPrntScr"],["stopListener","copy"],["stopOnWrite","document.oncontextmenu"],["stopListener","dragstart"],["stopOnRead","nocontextmenu"],["stopListener","","mdp"],["removeAttribute","onselectstart"],["removeAttribute","oncontextmenu|ondragstart|onselectstart"],["stopOnRead","disableEnterKey"],["stopScript","document.onselectstart"],["stopOnRead","document.ondragstart"],["stopListener","/contextmenu|select|copy/"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onkeydown|oncopy|oncut"],["stopListener","","0x"],["removeAttribute","oncontextmenu","body","complete"],["stopInterval","_0x"],["stopScript","jQuery","contextmenu"],["stopInterval","debugger"],["removeAttribute","oncontextmenu","body"],["stopScript","disableSelection"],["stopListener","scroll"],["stopOnWrite","disableSelection"],["stopOnWrite","nocontext"],["stopScript","disableselect","reEnable"],["stopScript","document.ondragstart","document.oncontextmenu"],["stopListener","/^(?:contextmenu|copy|keydown)$/"],["removeAttribute","oncontextmenu|onselectstart|onselect|oncopy"],["stopScript","jQuery","Drupal"],["stopOnStack","getSelection","quoty-public"],["set","console.clear","undefined"],["set","devtoolsDetector","undefined"],["stopOnStack","Drupal.CTools.Modal.show","/(^(?!.*(injectedScript|makeProxy).*))/"],["stopListener","/contextmenu|keydown/"],["stopTimeout","concertAds"],["set","console.clear","noopFunc"],["stopScript","jQuery","devtool"],["stopOnRead","devtoolsDetector"],["removeText","script","debugger"],["stopListener","/contextmenu|keydown/","preventDefault"],["stopListener","mouseout","openLayer"],["removeText","script","stopPrntScr"],["removeText","script","contextmenu"],["removeText","script","/document.onkeydown|document.ondragstart/"],["stopListener","mouseleave"],["stopOnWrite","document.onkeydown"],["stopInterval","console.clear"],["stopTimeout","_detectLoop"],["answerFetch","/adsbygoogle|ad-manager/"],["stopInterval","devtool"],["stopTimeout","devtool"],["set","devtoolsDetector.launch","noopFunc"],["set","document.oncontextmenu","null"],["stopScript","jQuery","hmwp_is_devtool"],["set","console.clear","trueFunc"],["set","console.log","trueFunc"],["set","console.table","trueFunc"],["stopOnRead","getSelection"],["removeAttribute","oncopy|oncut"],["replaceText","script","\"copyRProtection\":true","\"copyRProtection\":false"],["replaceText","script","rcoverride < 1","false"],["removeText","script",".blockContextMenu"],["set","HTMLDivElement.prototype.oncontextmenu","null"],["removeAttribute","oncontextmenu|onkeydown|onselectstart","body","complete"],["stopTimeout","adsbygoogle"],["replaceArgument","String.prototype.endsWith","0","","condition","/edit"],["removeText","script","reviveScroll","excludes","self.__next"],["stopScript","document.getElementById","advert-tester"],["stopListener","/^(?:contextmenu|copy|selectstart)$/"],["removeAttribute","oncopy"],["stopOnWrite","adBlockDetected"],["stopOnWrite","adMessage"],["stopScript","document.getElementById","block"],["set","checkAds","trueFunc"],["stopTimeout","w3ad"],["stopScript","document.getElementById","undefined"],["stopTimeout","bioEp.showPopup"],["stopOnRead","a1lck"],["stopTimeout","adsBlocked"],["stopOnWrite","addLinkToCopy"],["stopTimeout","NoAd","8000"],["stopTimeout","()","700"],["removeAttribute","oncontextmenu|onkeydown|onmousedown"],["stopOnRead","disableselect"],["stopOnRead","_sp_.mms.startMsg"],["stopListener","copy","getSelection"],["stopTimeout","offsetHeight"],["stopTimeout","adblock"],["stopScript","addEventListener","which"],["stopListener","/^(contextmenu|copy|dragstart|selectstart)$/"],["stopTimeout","null"],["stopOnRead","ABD"],["stopTimeout","{e(n,t,r)}","30000"],["stopTimeout","popup"],["stopScript","document.getElementById","banner"],["stopListener","/contextmenu|selectstart|copy/"],["set","document.oncontextmenu","undefined"],["stopListener","contextmenu","a"],["stopTimeout","adblocker"],["stopScript","$","copy"],["set","better_ads_adblock","null"],["set","window.SteadyWidgetSettings.adblockActive","false"],["stopListener","","_0x"],["set","f12lock","false"],["stopOnRead","HTMLIFrameElement"],["stopOnRead","disable_hot_keys"],["set","document.onkeyup","null"],["set","document.ondragstart","null"],["stopTimeout","premium"],["removeAttribute","onkeydown|oncontextmenu","body"],["stopTimeout","blocked","1000"],["set","document.onkeydown","noopFunc"],["stopTimeout",".modal","1000"],["set","document.oncontextmenu","noopFunc"],["stopScript","$","AdBlock"],["stopScript","$","adBlock"],["stopOnWrite","admrlWpJsonP"],["set","document.ondragstart","noopFunc"],["set","document.onmousedown","noopFunc"],["set","document.onselectstart","noopFunc"],["removeAttribute","oncontextmenu|ondragstart|onselectstart|onselect|oncopy|onbeforecopy|onkeydown|onunload"],["stopListener","selectionchange","quill.emitter"],["stopOnWrite","document.body.oncopy"],["set","document.body.onmouseup","null"],["stopTimeout","&adslot"],["removeAttribute","oncopy|oncontextmenu|oncut|onpaste","input"],["set","canRunAds","true"],["stopScript","oncontextmenu","keydown"],["stopScript","document.oncontextmenu","nocontextmenu"],["stopOnStack","String.prototype.charCodeAt","ai_"],["stopScript","attachToDom","ad-fallback"],["stopTimeout","gnt_mol_oy"],["stopScript","document.addEventListener","keydown"],["fastInterval","Clipboard","1000","0.001"],["answerFetch","/googlesyndication|googletag/"],["stopWindows"],["stopOnRead","googletag"],["removeText","script","btnHtml"],["fastTimeout","count"],["set","initials.layout.layoutPromoProps.promoMessagesWrapperProps.shouldDisplayAdblockMessage","false"],["local","WkdGcGJIbEpiV0ZuWlVSaGRHRT0=","$remove$"],["answerFetch","cloudflareinsights.com"],["removeCookies","/articlesLimit|articlesRead|previousPage/","when","scroll keydown"],["set","maxUnauthenicatedArticleViews","null"],["set","nitroAds.loaded","true"],["removeText","script","ab927c49cf1b"],["stopListener","/contextmenu|selectstart|dragstart/"],["stopOnRead","FuckAdBlock"],["click",["#web-modal button.css-1d86b5p"]],["stopListener","contextmenu","return\"undefined\""],["removeText","script","/oncontextmenu|disableselect/"],["stopOnStack","player.pause","/stackDepth:(9|10).+https:[./0-9a-z]+\\/video\\.[0-9a-f]+\\.js:1\\d{2}:1.+\\.emit/"],["stopListener","mousedown","function(t)"],["replaceResult","String.prototype.trim","iframe","nonframe"],["removeText","script","clipboard_disabled"],["stopListener","mouseleave","showFbPopup"],["stopTimeout","FbExit","3000"],["removeClass","blurry","body > :not(.m-fbPopup)","stay"],["cookie","FTR_Article_PageView","2","",""],["replaceArgument","document.getElementById","0","json:\"header\"","condition","/^[A-Za-z]{12}$/"],["replaceText","script","timeLeft > 0","timeLeft = 0","includes","clearInterval"],["removeText","script",".offsetHeight"],["stopTimeout","ie,250"],["cookie","refresh","yes","3600","","reload","1"]],"sites":{"ccn.com":[0],"gamerevolution.com":[0],"superherohype.com":[0],"thefashionspot.com":[0],"elgiganten.se":[1],"stammzellenspender.be":[2],"futspo.de":[3],"gpd-nordost-onlineberatung.de":[4],"werkenbijiciparisxl.nl":[5],"agvillagecamarguais.com":[6],"allokebab-pau.fr":[6],"biomeo-environnement.com":[6],"croco-kid.com":[6],"onderlingenederland.nl":[7],"cvwarehouse.com":[8],"chronext.com":[9,676],"experienciasfree.com":[10],"ao.com":[11,49],"silverboats.fi":[12,13],"more.com":[14],"dbs.si":[15],"gobranded.com":[16],"bokadirekt.se":[17],"refurbishedstore.de":[18,20,22],"seller.samsungapps.com":[19,41],"umweltportal.nrw.de":[21,23],"generali.at":[24,124,484,485],"careers.ing.com":[25],"haustier-berater.de":[26],"strmix.com":[27],"legab.it":[28],"jku.at":[29],"cataloagedeoferte.ro":[30],"openbookpublishers.com":[31],"sandisk-cashback.de":[32,33,34],"dnbeiendom.no":[35],"napojecerveny.cz":[36,38,39],"teplickedorty.cz":[36,38,39],"norwayshop.cz":[37,38,39],"silvini.sk":[37,38,39],"polycomp.bg":[40],"esa.nask.pl":[42],"turvakilvet.fi":[43,44],"szerencsejatek.hu":[45,46],"de-appletradein.likewize.com":[47],"mesanalyses.fr":[48],"games.co.id":[50],"gamesgames.com":[50],"jeu.fr":[50],"juegos.com":[50],"ourgames.ru":[50],"permainan.co.id":[50],"pomelo.la":[51],"uio.no":[52],"dhbbank.be":[53,126],"dhbbank.com":[53,126],"vmake.ai":[54],"megasport.co.il":[55],"bequiet.com":[56],"telli.dpd.ee":[57],"docs.skydeck.ai":[58],"docs.webstudio.is":[58],"thehacker.recipes":[58],"blablacar.rs":[59],"dynmcyou.com":[60],"pfotenmond.de":[60],"snocks.com":[60],"omniplex.ie":[61],"itv.com":[62],"vinothekwaespi.ch":[63,127,222],"jaapeden.nl":[64,66,125],"lueneburger-heide.de":[65],"store.pw.live":[67],"bio-hoflieferant.de":[68],"ahorn24.de":[69],"crushwineco.com":[70],"starlux-airlines.com":[71,80,187],"termania.net":[72],"zwembaddekouter.be":[73],"ausupreme.com":[74],"e-hilltop.com":[74],"shopping.dradvice.asia":[74],"trygogo.com":[74],"amara.org":[75],"teodor-shop.com":[76],"athletic-club.eus":[77,236,267],"customsclearance.net":[78,189,224],"gadis.es":[79,115],"openai.com":[81,217],"astroportal.com":[82],"airwallex.com":[83],"fossil.com":[84,242,243,244],"blackbit.sh":[85],"sportboerse-shop.de":[86,113],"uk2.net":[87],"ajanvaraus.veripalvelu.fi":[88],"www.e-tec.at":[89],"kissnofrog.com":[90],"burnesspaull.com":[91],"msa-berlin.de":[92],"sahne-band.de":[92],"juomaposti.fi":[93],"bayernportal.de":[94,121,271],"lhsystems.com":[95,188,223,255],"ccoo.es":[96],"sae.fsc.ccoo.es":[97],"schoolpetrov.ru":[98],"np-brijuni.hr":[99],"leibniz.com":[100],"kozijnen-hijnekamp.nl":[101],"vanbeekbedden.nl":[101],"headout.com":[102],"auto.mahindra.com":[103],"manyavar.com":[103],"premierinn.com":[104,232,233,234],"urbania.ca":[105],"ldz.lv":[106],"mtishows.com":[107],"wizards.com":[107],"akumo.cz":[108],"oveckarna.cz":[108],"parfum-zentrum.de":[108],"ifg-life.id":[109],"engie.be":[110],"exeedme.com":[111],"sinemalar.com":[112],"akkushop-schweiz.ch":[113,554],"katapult-shop.de":[113],"kletterkogel.de":[113],"kwj-computer.de":[113],"liv.si":[113],"maybach-luxury.com":[113],"technikdirekt.de":[113],"wpc-shop24.de":[113],"zeinpharma.com":[113],"dosenmatrosen.de":[114],"deutschebanksae.my.site.com":[116],"mbhszepkartya.hu":[117],"1blu.de":[118],"werkenbijaswatson.nl":[119],"truecar.com":[120],"getcontact.com":[122],"litehd.tv":[123],"feelhealthy.gr":[128],"correosaduanas.es":[129,220],"xhchannel2.com":[130],"xhspot.com":[130,893],"generalprepper.com":[131],"kamera-express.de":[132],"kamera-express.lu":[132],"m.kaskus.co.id":[133],"ayudatpymes.com":[134],"shoutcast.com":[134],"thefly.com":[134],"zipjob.com":[134],"amd.by":[135],"arbeitsagentur.de":[136,216,237],"blxxded.com":[137],"k-einbruch.de":[137,203],"efl.com":[138],"amzs.si":[139],"casapariurilor.ro":[140,222,254],"efortuna.ro":[140,222,254],"neander-zahn.de":[141],"deps.dev":[142],"voxweb.nl":[143],"moscow.shop.megafon.ru":[144],"healthwell.dk":[145],"raiffeisen-mobil.at":[146,235],"burkle.tech":[147],"cic.ch":[147],"diy-academy.eu":[147],"bca.co.id":[148],"locateyoursound.com":[148],"schulfahrt.de":[149],"fixtout.fr":[150],"eid.gov.mt":[151],"bsh-group.com":[152],"developer.ing.com":[153],"toyotabank.pl":[154],"ocean.io":[155],"paderborn.de":[156],"hsk.de":[157],"kivikangas.fi":[158],"lumingerie.com":[158],"melkkobrew.fi":[158],"compra.fredolsen.es":[159],"myeventeo.com":[160],"justjoin.it":[161],"tpsgarage.com":[162],"ilsaggiatore.com":[163],"iberostar.com":[164],"shop.hansapark.de":[165],"checkwx.com":[166],"armenia.travel":[167],"songtradr.com":[168,169],"crtm.es":[170],"devagroup.pl":[171],"ovpay.nl":[172],"cloud.aeolservice.es":[173],"platnik.e-pity.pl":[174],"e-pity.pl":[175],"fillup.pl":[176],"elrow.com":[177],"xn--digitaler-notenstnder-m2b.com":[178],"endlesstools.io":[179],"gmx.com":[180,794],"liverpoolphil.com":[181],"scholardata.sun.ac.za":[182,183],"yabelana.ukzn.ac.za":[182,183],"zivahub.uct.ac.za":[182,183],"frisco.pl":[184],"frog.co":[185],"frontieresmedia.fr":[186],"booking.reederei-zingst.de":[190,231,258],"funnycase.pl":[191],"railtech.com":[192],"newpharma.fr":[193,194,195],"keh.com":[196],"publibike.ch":[197,198],"iconoclasts.blog":[199],"bonbon.hr":[200],"bmleh.de":[201],"buendnisse-fuer-bildung.de":[201],"dqr.de":[202],"droptica.com":[204],"zs-watch.com":[205],"ford-gerstmann-duesseldorf.de":[206],"ford-strunk-koeln.de":[206],"ford-toenjes-zetel.de":[206],"renault-beier.de":[206,637,638],"bitecode.dev":[207],"inderes.fi":[208],"radyofenomen.com":[209],"glassesusa.com":[210],"kraftwerk.co.at":[211],"umlandscout.de":[212],"mall.hr":[213,214,215],"mimovrste.com":[213,214,215],"louwman.nl":[218,252],"filmora.wondershare.com":[219],"buildtheearth.net":[221],"tommy.hr":[225,226],"adidas.co":[227],"adidas.fr":[227],"adidas.ie":[227],"adidas.pl":[227],"adidas.pt":[227],"overdrive.com":[228],"ofdb.de":[229],"paydirekt.de":[230],"elsate.com":[238],"holidayworld.com":[239],"potsdamerplatz.de":[240],"tailorit.de":[241],"skymsen.com":[245],"algund.eu":[246],"bezirksgemeinschaftpustertal.it":[246],"comunitacomprensorialevallepusteria.it":[246],"eugendorf.at":[246],"pettenbach.at":[246],"ried.at":[246],"wolfurt.at":[246],"go.netia.pl":[247,248],"royal-oak.org":[249],"snap.com":[250],"schoenherr.eu":[251],"smile.io":[253],"posterstore.at":[256],"posterstore.be":[256],"posterstore.it":[256],"m.twitch.tv":[257],"teenage.engineering":[259],"pibank.com":[260],"texthelp.com":[261,262],"dedicatedteacher.cambridge.org":[263],"tradefixdirect.com":[264,265],"ul.se":[266],"app.aave.com":[268],"wayfair.de":[269],"edookit.com":[270],"woolsocks.eu":[272],"ufs.br":[273],"atman.pl":[274,275,276],"atw.jp":[274],"cosasdeviajes.com":[274],"eett.gr":[274,275,276],"epochtimes.nl":[274],"fabriziovanmarciano.com":[274,275,276],"hemglass.se":[274,276,278,279,280],"lesfruitsetlegumesfrais.com":[274],"moovly.com":[274],"nationalrail.com":[274,275,276],"protos.com":[274,276,277],"sk-nic.sk":[274],"ukbrewerytours.com":[274],"underground-england.com":[274],"wide-angle.nl":[274],"500ish.com":[281],"gitconnected.com":[281],"writingcooperative.com":[281],"code.likeagirl.io":[281],"shonenjumpplus.com":[282],"teamtailor.com":[283],"withpersona.com":[284,293],"ashleyfurniture.com":[285],"164.ru":[286],"29.ru":[286],"e1.ru":[286],"izh1.ru":[286],"ngs.ru":[286],"sunnyside.shop":[287,288,289],"scinapse.io":[290],"ef.co.id":[291],"agekey.org":[292],"findmcserver.com":[294],"dewesoft.com":[295],"beterbed.nl":[296],"nordkurier.de":[297,301,302],"operaneon.com":[298,299,300],"bahnland-bayern.de":[303],"abastible.cl":[304],"humandataincome.com":[305],"r-ulybka.ru":[306],"anonpaste.pw":[307],"montecwear.com":[308],"sqlook.com":[309],"incidenthub.cloud":[310],"unisa.ac.za":[311],"firsty.app":[312],"gpuscout.nl":[312],"go.bkk.hu":[313],"moondao.com":[313],"ukrinform.ua":[314],"hatchet.run":[315],"apply.opentech.fund":[316],"crealitycloud.com":[317],"hentailib.org":[318],"mangalib.me":[318],"shlib.life":[318],"filmzie.com":[319],"asianet.co.id":[320],"bo3.gg":[320],"autoride.cz":[321,322,323],"pancernik.eu":[324,339],"onlinepenztarca.hu":[325],"framer.com":[326],"meningitis.com":[327],"hacktron.ai":[328],"sanluisgarbage.com":[329],"owgr.com":[330,331],"swisstours.com":[332],"cellcom.co.il":[333],"strinova.com":[334],"webhallen.com":[335,337,338],"momentbymoment.app":[336],"supabase.com":[340],"carinfo.app":[341],"wunderground.com":[342],"d.co.il":[343],"doctors.co.il":[343],"mishpati.co.il":[343],"mitchatnim.co.il":[343],"rest.co.il":[343],"weekend.co.il":[343],"wisebuy.co.il":[343],"zap.co.il":[343],"zapcars.co.il":[343],"zapgroup.co.il":[343],"zapx.co.il":[343],"gedik.com":[344],"adcock.com":[345],"cachecrawler.com":[346,347],"shop-apotheke.at":[348],"shop-apotheke.com":[348],"smartwielen.lu":[349],"walmart.com":[350],"ijr.com":[351],"inquirer.net":[351],"nofilmschool.com":[351],"thedraftnetwork.com":[351],"xda-developers.com":[351,896,897],"efmdglobal.org":[352],"hermesit.net":[352],"hotspring.be":[352],"memoreclame.nl":[352],"tundra.fi":[352],"weetabix.it":[352],"emmi-caffelatte.com":[353],"chaesbueb.ch":[354],"emmi-energy-milk.ch":[355],"lesa.ch":[356],"rachelli.it":[357],"puzzleyou.fr":[358],"puzzleyou.ie":[359],"puzzleyou.pl":[360],"uncrossy.com":[361,362,363],"xvideos.com":[364,372],"journal.hr":[365,366,367,368],"rockpapershotgun.com":[369,370,451,452],"flota.es":[371],"hotdk2023.kre.hu":[371],"tvprato.it":[371],"allegro.pl":[373,374,375,376],"marktbaehnle.de":[377],"blome-uhren.de":[378,379,380,381,382],"mhmscreenprinting.com":[383],"t-challenge.com":[383],"accademiainformatica.com":[384],"ausfraukesfeder.de":[384],"autoverwertung-berk.de":[384],"balsamico.shop":[384],"baumarkt-vogl.at":[384],"bildung-ab-50.de":[384],"blhv.de":[384],"boheme-schwabing.de":[384],"cargoe.at":[384],"coworkingrepublic.com":[384],"danielederosa.de":[384],"donostiroller.com":[384],"engl.it":[384],"erfurt-touristinformation.de":[384],"eventhotels.com":[384],"exitroom.berlin":[384],"flughafen.tips":[384],"frigge-dinstak.de":[384],"gamenite.de":[384],"gooloo.de":[384],"haarausfall-stopp.com":[384],"hallesches-fotoatelier.de":[384],"hauspanorama.de":[384],"hs-soft.com":[384],"insidetrading.de":[384],"josefbergs.com":[384],"kaiser-mania.de":[384],"kd-slovenija.de":[384],"klicks-kaufen.de":[384],"klsys.com":[384],"komm-mit.com":[384],"kunstmuseum-heidenheim.de":[384],"kwerfeldein.de":[384],"lattinepersonalizzate.it":[384],"mallorca-unternehmen.com":[384],"marketing-strategen.com":[384],"myclim8.com":[384],"naturseifen-moosmed.de":[384],"odw-journal.de":[384],"ousuca.com":[384],"pferde-hunde-therapie.de":[384],"popp.eu":[384],"prodottidellapiazza.it":[384],"proofing.de":[384],"pulpe.eu":[384],"rissland-kunststoffe.de":[384],"roschmann.de":[384],"rotlichtaus.de":[384],"schiffe-und-kreuzfahrten.de":[384],"steinway-park-seesen.de":[384],"subitec.com":[384],"supereight.net":[384],"tonispizza-rastatt.de":[384],"trettin-apotheken.de":[384],"von-zinsen-leben.de":[384],"winlocal.de":[384],"zipfer.at":[384],"amway-estonia.com":[385,386],"philips-hue.com":[387],"autodude.se":[388],"fruugonorge.com":[389],"mediaite.com":[390,468],"ksp.co.il":[391,392],"sourcepointcmp.bloomberg.com":[393,394,395],"bloomberg.com":[396,397],"wetransfer.com":[398,399],"carvertical.com":[400],"nos.pt":[401],"fof.se":[402],"kino.dk":[403],"screen.studio":[404],"1001games.com":[405,461,462],"1001spiele.de":[405,461,462],"auth.hbomax.com":[405,424],"mtvuutiset.fi":[405,440],"spillespill.no":[405,461,462],"thejournal.ie":[405,445],"zdnet.com":[405,444],"mesta.net":[405,476],"consent.uniladtech.com":[406,407],"capital.it":[408],"ilmattino.it":[408,409],"tiscali.it":[408],"ble.de":[410],"rki.de":[410],"biomedcentral.com":[411,525],"link.springer.com":[412],"apress.com":[413],"scientificamerican.com":[414],"larousse.fr":[415,488],"costcobusinessdelivery.com":[415,500],"visme.co":[416,417],"obi.de":[418],"obi-italia.it":[418],"mediapart.fr":[419,621],"www.saal-digital.de":[420,421],"veikkaus.fi":[422,423],"ditjesendatjes.nl":[425],"hvr-amazon.my.site.com":[426],"ai.google.dev":[427],"bildelaronline24.se":[428,429],"onderdelen24.be":[428,429],"pkwteile.de":[428,429],"moleson.rentalp.com":[430],"voelkner.de":[431],"asket.com":[432],"coolblue.be":[433],"indonesiabusinesspost.com":[434],"pompes-direct.com":[435],"engirank.eu":[436],"bioquelle.at":[437,627],"glow25.de":[438],"kampfkunst-herz.de":[438],"tcm-whieda.de":[438],"linsenplatz.de":[439],"exklusivladies.de":[441],"kussladies.de":[441],"ladies.de":[441],"latinaladies.de":[441],"osteuropaladies.de":[441],"tsladies.de":[441],"1a-finanzmarkt.de":[442],"christianconcern.com":[443],"takeaway.com":[446,447,448,605],"telekom.de":[449],"mcmcomiccon.com":[450],"observatornews.ro":[450],"proximus.be":[450,677],"proximus.com":[450],"videoland.com":[450],"dlalakierni.pl":[453,454,455],"mundodeportivo.com":[456,457,507],"bensanitair.nl":[458],"piratinviaggio.it":[459],"vakantiepiraten.nl":[459],"go-e.com":[460,568],"goed.at":[463],"zdrowomania.pl":[464],"byinsomnia.com":[465],"handloteka.net":[465],"hiprom.pl":[465],"produkcjakartonow.pl":[465],"yoclub.pl":[465],"snowandrock.com":[466,467],"drimble.nl":[468],"beurs.nl":[468],"belegger.nl":[468],"reifendirekt.ch":[468],"beko-group.de":[469],"continental-tires.com":[469],"slashdot.org":[469],"spar.hu":[470],"zdf.de":[471,671],"ilgiorno.it":[472],"algarvevacation.net":[473,474],"crossnative.com":[475],"paf.com":[477],"decathlon.fr":[478,540],"diverto.tv":[478],"leprogres.fr":[478],"lopinion.fr":[478],"rmcbfmplay.com":[478,508],"science-et-vie.com":[478,507],"med.uni-rostock.de":[479],"programme-tv.net":[480],"cmp.tek.no":[481,482],"ouraring.com":[483],"bancaditalia.it":[486],"netzwelt.de":[487],"rtvnoord.nl":[489],"stilord.de":[490],"ls-tc.de":[491],"sogeti.com":[492],"postnl.nl":[493,701],"cmp.autobild.de":[494],"cmp.bz-berlin.de":[494],"glasgowworld.com":[495],"svepomoci.cz":[496],"tver.jp":[497],"canatura.com":[498],"e-pribory.cz":[498],"engaro.hu":[498],"dr-beckmann.com":[499],"falke.com":[499],"hypofriend.de":[499],"post.ch":[499],"rts.ch":[499],"autobild.de":[501],"macitynet.it":[502],"tomshw.it":[502,830],"tuttotech.net":[502],"ilgazzettino.it":[503,504,505],"ilmessaggero.it":[503,504,505],"cmpv2.fn.de":[506],"spp.nextpit.de":[506],"20minutos.es":[507],"beleggersbelangen.nl":[507],"cadenadial.com":[507],"decathlon.pl":[507],"europafm.com":[507],"footmercato.net":[507],"ghacks.net":[507],"ideal.es":[507],"krone.at":[507],"kurier.at":[507],"lasprovincias.es":[507],"latribune.fr":[507],"marmiton.org":[507],"noordhollandsdagblad.nl":[507],"techcrunch.com":[507],"slam.nl":[508],"shadow.tech":[508],"rtl.be":[508,540],"reviewingthebrew.com":[508],"reignoftroy.com":[508],"nomonday.pl":[509],"kleer.se":[510],"tvsyd.dk":[511],"suedtirolerjobs.it":[512],"cmp.tvspielfilm.de":[513],"biomarkt.de":[514],"theweather.net":[515],"linternaute.com":[516,517,518],"app.idagio.com":[519],"www.idagio.com":[520],"lz.de":[521],"gardengirls.de":[522],"webuildgroup.com":[523],"maz-online.de":[524],"paz-online.de":[524],"rga.de":[524],"rnd.de":[524],"meubles.fr":[526,527],"living24.pl":[526],"lamborghini.com":[528],"parkside-diy.com":[528],"radissonhotels.com":[528],"ricardo.ch":[528],"technologyfromsage.com":[528],"uber-platz.de":[528],"wallapop.com":[528],"workingtitlefilms.com":[528],"byutv.org":[529],"shop.schaette-pferd.de":[530],"automobiles.honda.com":[531,532],"brainmarket.pl":[533],"figma.com":[534],"stripe.com":[535],"negociardivida.spcbrasil.org.br":[536],"mymovies.it":[537,538],"taxscouts.com":[539],"ewmagazine.nl":[540],"laprovence.com":[540],"libertaddigital.com":[540],"wsp.com":[540],"usinenouvelle.com":[541],"reussir.fr":[542],"latamairlines.com":[543],"cmp.tag24.de":[544],"kreuzmayr.at":[545],"webtic.it":[546,588],"cubo-sauna.de":[547],"mbl.is":[547],"sp.stylevamp.de":[548,549],"sp.stylevamp.com":[549],"postfinance.ch":[550],"georgjensen.com":[551],"metro.fr":[552],"sklepy-odido.pl":[552],"rastreator.com":[552],"metro.ua":[553],"chaussures.fr":[555],"ecipo.hu":[555],"tavid.ee":[556],"osprey.com":[557],"lekarna-bella.cz":[558,618],"lekarenvkocke.sk":[558],"eurofirmsgroup.com":[559],"bricklink.com":[560,578],"wooclap.com":[561],"jobs.siemens-healthineers.com":[562],"icverpleegkundige.com":[563],"vmock.com":[564],"simplea.sk":[565],"edf.fr":[566],"virbac.com":[566],"economiapertutti.bancaditalia.it":[567],"leuchtstark.de":[569,641],"paid.ai":[570],"topnatur.cz":[570],"whalesurfvpn.com":[570],"ter-as.pt":[571],"teringredients.es":[571],"ternordic.com":[571],"gehring-montgomery.com":[571],"lr-shop-direkt.de":[572],"dojusagro.lt":[573],"originalky.cz":[574],"get-in-engineering.de":[575],"cazenovecapital.com":[576],"bezirk-schwaben.de":[577],"bestinver.es":[579],"top-energie.fr":[580],"baabuk.com":[581],"console.anthropic.com":[582],"bihealth.org":[583],"wwz.ch":[584],"hoteldesartssaigon.com":[585],"computerhoy.20minutos.es":[586],"apfelpage.de":[587],"abt-sportsline.de":[587],"teamio.com":[588],"gesundheit-nordhessen.de":[589],"drimsim.com":[590],"vikoperdinbil.se":[591,592],"vendezvotrevoiture.fr":[591,592],"recambioscoche.es":[593,906],"govern.cat":[594],"mahle-aftermarket.com":[595],"epac.it":[596],"agesc.it":[596],"maraverbena.com":[596],"lanxshoes.com":[597],"flyingtiger.com":[598,645],"mfr-lamure.fr":[599],"pivovarium.cz":[600],"zshercikova.cz":[600],"larok.cz":[600],"truhlarstvinavratil.cz":[600],"muszerdepo.hu":[601],"spektrum.de":[602],"markushaenni.com":[603],"anywhereesim.com":[604],"espares.com":[606],"flaxmanestates.com":[607],"inland-casas.com":[607],"maxi-pet.ro":[608],"paper-republic.com":[608],"universcine.com":[609],"myqnapcloud.com":[610,611],"dashlane.com":[612],"mojomortgages.com":[613],"steiners.shop":[614],"omegawatches.com":[615],"germany.travel":[616],"boschrexroth.com":[617],"millenniumprize.org":[619],"selgros.de":[620],"snoopmedia.com":[622],"cornelsen.de":[623,624],"iracing.com":[625],"louisvuitton.com":[626],"designsbylolita.co":[628],"sufilog.com":[629],"moellegaarden.dk":[630],"whiteaway.com":[631],"whiteaway.no":[631],"skousen.no":[631],"elkjop.no":[631],"futureverse.com":[632],"wolt.com":[633],"betterhomes.ch":[634],"betterhomes-international.com":[634],"featherliteladders.com":[635],"simplytel.de":[636],"smartmobil.de":[636],"cinemas-lumiere.com":[639],"craftserve.com":[640],"webfleet.com":[642],"broekhuis.nl":[643],"sap-press.com":[644],"olandsbank.se":[646],"avsparbank.se":[646],"valdemarsvikssparbank.se":[646],"tjorns-sparbank.se":[646],"sormlandssparbank.se":[646],"smsparbank.se":[646],"clipix.com":[647],"rieker-shop.fi":[648],"bkk.hu":[649],"smdv.de":[650],"africatours.dk":[651],"regiobank.nl":[652],"effector.pl":[653],"inkasso.de":[654],"devolksbank.nl":[655],"cyberport.de":[656],"runnersneed.com":[657],"druni.pt":[658,666],"onliner.by":[659,660],"city-kebap-bestellen.de":[661],"consorsbank.de":[662],"kamensenica.sk":[663],"polifast.it":[663],"videogenic.es":[663],"calamo.se":[663],"ecoparquets.com":[663],"alligatorbioscience.se":[663],"letrayframe.com":[663],"berliner-haeuser.de":[663],"carlhag.se":[663],"copysud.fr":[663],"direkt-immobilie.de":[663],"eurotex.es":[663],"imprentalaspalmas.com":[663],"amanvida.eu":[664],"woo.pt":[665],"finya.de":[667],"rmf.fm":[668],"hearthis.at":[669],"global.abb":[670],"inyova.de":[672],"okosgazdi.hu":[673,674],"winparts.se":[675],"everand.com":[678],"kieferorthopaede-freisingsmile.de":[679],"berlinale.de":[680],"lebonlogiciel.com":[681],"tierklinik-elversberg.de":[682],"easycosmetic.ch":[683],"casalepanayiotis.com":[684],"angelplatz.de":[685],"beststuff.hu":[686],"ongeo.pl":[687],"vorteilshop.com":[688],"getaround.com":[689],"mohito.com":[690,691],"mymuesli.com":[692,693,694,695],"9to5linux.com":[696],"artms.mod-haus.shop":[697],"metropoliten.rs":[698],"apollo.pl":[699],"inshared.nl":[700],"amazon.jobs":[702],"sas.fi":[703,704,705,706],"dr-schweizer-schubert.com":[707],"boehringer.net":[707],"dobreprogramy.pl":[708,709,710,711],"komorkomania.pl":[708,709,710,711],"parenting.pl":[708,709,710,711],"vibez.pl":[708,709,710,711],"dailywrap.net":[708,709,710,711],"genialne.pl":[708,709,710,711],"audioteka.com":[708,709,710,711],"pcformat.pl":[709,710,711],"altibox.dk":[712],"wrc.com":[713,714],"storyhouseegmont.com":[715],"kabasakalonline.com":[716],"bernhauser-bank.de":[717],"bremischevb.de":[717],"dervolksbanker.de":[717],"diebank.de":[717],"genobank.de":[717],"harzer-volksbank.de":[717],"raiba-bidingen.de":[717],"raiba-donau-heuberg.de":[717],"raiba-elsavatal.de":[717],"raiba-rehling.de":[717],"raiba-ueda.de":[717],"raiffeisenbank-erlenbach.de":[717],"raiffeisenbank-kastellaun.de":[717],"raiffeisenbank-regenstauf.de":[717],"raiffeisenbank-straubing.de":[717],"raiffeisenbank-wangen.de":[717],"rb-ehekirchen.de":[717],"rb-grainet.de":[717],"rb-hirschau.de":[717],"rb-hl.de":[717],"rb-mehr.de":[717],"rb-onw.de":[717],"rb-opf-jura.de":[717],"rb-schaafheim.de":[717],"rb-wuestenselbitz.de":[717],"rmbeg.de":[717],"rvb-donauwoerth.de":[717],"rvb-hassberge.de":[717],"rvbwemding.de":[717],"skb-rheinstetten.de":[717],"vb-heimbach.de":[717],"vb-im-hochsauerland.de":[717],"vb-kirnau-krautheim.de":[717],"vbga.de":[717],"vblastrup.de":[717],"vbraesfeldunderle.de":[717],"vbsdn.de":[717],"vbvisbek.de":[717],"vereinigte-vrbk.de":[717],"voba-aw.de":[717],"voba-deisslingen.de":[717],"voba-moeckmuehl.de":[717],"vobakl.de":[717],"volksbank-adelebsen.de":[717],"volksbank-allgaeu-oberschwaben.de":[717],"volksbank-daaden.de":[717],"volksbank-hellweg.de":[717],"volksbank-oldenburgland-delmenhorst.de":[717],"volksbank-plochingen.de":[717],"volksbank-pur.de":[717],"volksbank-rot.de":[717],"volksbank-wml.de":[717],"volksbankinostwestfalen.de":[717],"vr-amberg.de":[717],"vrb-spangenberg.de":[717],"vrbank-bayreuth-hof.de":[717],"vrbank-coburg.de":[717],"vrbank-isar-vils.de":[717],"vrbank-obb-so.de":[717],"vrblausitz.de":[717],"vrnu.de":[717],"vvr-bank.de":[717],"vvrb.de":[717],"westkreis.de":[717],"bbbank.de":[717],"psd-hannover.de":[717],"skb-badhomburg.de":[717],"sparda-west.de":[718],"egdata.app":[719],"joyn.de":[720,721],"memegenqc.app":[722],"loveholidays.com":[723],"dinox.fi":[724],"elastikaleader.gr":[725],"gumelider.com.hr":[725],"pneuslider.pt":[725],"wistia.com":[726],"hbomax.com":[727],"zenskirecenziraj.com":[728],"shop.a1.by":[729],"a1.by":[730],"megateh.fi":[731],"hel.fi":[732],"jysk.no":[733,734],"alpsgo.it":[735],"gnt24365.net":[736,764],"androidmtk.com":[736],"mm9841.cc":[736,785],"bingotingo.com":[736,746],"psychologiazycia.com":[736,778],"felico.pl":[736],"kusonime.com":[736,748,842],"manianomikata.com":[736,776],"pentruea.com":[736,756],"hulnews.top":[736,755],"info-beihilfe.de":[736],"outidesigoto.com":[736],"jpopsingles.eu":[736,748,752,755,771,886],"daily-tohoku.news":[736,774],"raindropteamfan.com":[736],"geeksoncoffee.com":[736,763],"autophorie.de":[737],"gay69.stream":[737,777],"oceanof-games.com":[737,743,744,850],"fruit01.xyz":[737,757,865],"androidtvbox.eu":[738,758,759],"selfstudyanthro.com":[738,740],"samsungtechwin.com":[739,753],"cours-de-droit.net":[739,753],"ibps.in":[739,753],"learninsta.com":[739,753],"media.framu.world":[739,753,799],"visefierbinti.ro":[739,753],"cyberkrafttraining.com":[739,753],"voxvalachorum.ro":[739,753],"tech-recipes.com":[739,753],"afrikmag.com":[739,753],"moneyexcel.com":[739,753],"jootc.com":[740,749,757,859,860,861],"e-sushi.fr":[741,764],"evasion-online.com":[741,764],"knshow.com":[741,822],"lexlog.pl":[741,742,743],"langitmovie.com":[741],"book.zongheng.com":[741,761],"360doc.com":[741,876,877],"cafe.naver.com":[741,743,765],"blog.kwick.de":[744,771,837],"jpnn.com":[745],"qualityfilehosting.com":[746,779],"newsbook.pl":[746,747],"hitproversion.com":[747,763],"empregoestagios.com":[747,763],"elektrikmen.com":[747,763],"jobskaro.com":[747,763],"crewbase.net":[748,754],"guiasaude.info":[748,754],"wasza-farma.pl":[750],"megawypas.com":[750],"megatube.xxx":[750],"hienzo.com":[750],"debeste.de":[750],"visionias.net":[751],"nny360.com":[752,814],"televizia.org":[752],"scrolller.com":[754],"futbollatam.com":[754],"fileditchvids.st":[754],"weeb.tv":[754],"televid.top":[754],"portalwrc.pl":[754],"music.apple.com":[754],"d0o0d.com":[754,784],"vvide0.com":[754,784],"cnki.net":[754],"njjzxl.net":[754],"cypherscans.xyz":[754],"twitchemotes.com":[754],"boke112.com":[755],"libertatea.ro":[756],"ziare.com":[756],"citas.in":[756],"bilibili.com":[756,875,905],"news.17173.com":[756],"nickiswift.com":[756],"tistory.com":[757],"luoghidavedere.it":[757,764],"texte.work":[757,837,863],"alltechnerd.com":[757],"thememazing.com":[760],"uwayapply.com":[762],"th-world.com":[766,767,768],"wouterplanet.com":[769,770],"fantricks.com":[771],"phimfit.com":[772,801],"avdelphi.com":[772,856,857],"kuroko-analyze.com":[773],"news.dwango.jp":[773],"proboards.com":[775],"techsupportall.com":[780],"gezimanya.com":[781,782],"ilovefreesoftware.com":[783],"timeshighereducation.com":[786],"charbelnemnom.com":[787],"goldenstateofmind.com":[788],"photopea.com":[789],"jk-market.com":[790],"phimdinhcao.com":[791,881],"rubyvid.com":[791],"stream.hownetwork.xyz":[792],"way2movies.vip":[793,916],"blog.tangwudi.com":[795],"iptvromania.ro":[796],"espressocafe.ro":[796],"anascrie.ro":[797],"corriereadriatico.it":[798],"bluphim.com":[800],"ark-unity.com":[802],"bembed.net":[803,804],"listeamed.net":[803,804],"putlocker.vip":[805],"vidtube.site":[805],"intergate.info":[806],"firescans.xyz":[807],"rapidairmax.site":[808,809,810],"anikaitv.to":[808,809],"bloombergquint.com":[811,833],"xossipy.com":[812],"isekaitube.com":[813],"primariasector2.ro":[815],"rustv.fun":[816,817],"smotrufilm.ru":[816],"sportplu-s.ru":[816],"zerogpt.net":[818],"civitai.com":[819],"civitai.red":[819],"icy-veins.com":[820,862],"thesimsresource.com":[820],"eca-anime.net":[821],"pandurul.ro":[823,853],"esercizinglese.com":[824],"kollyinsider.com":[825],"thegraillords.net":[826],"fosshub.com":[827],"numberempire.com":[828],"majorgeeks.com":[829,890],"vpnmentor.com":[830],"ctrl.blog":[831],"vox.com":[832],"ruwix.com":[834],"rp5.by":[835],"tekloggers.com":[836],"t3.com":[838,912],"news.chosun.com":[839],"olarila.com":[840],"fairyabc.com":[841],"fcportables.com":[843],"theherald-news.com":[844],"insidermonkey.com":[845],"sh.reddit.com":[846],"www.reddit.com":[846],"searchenginejournal.com":[847],"includehelp.com":[848],"blog.naver.com":[849],"itvnextra.pl":[851],"tvn.pl":[851],"tvnstyle.pl":[851],"mocospace.com":[852],"adslayuda.com":[854],"handball-world.news":[855],"lwlies.com":[855],"earth.com":[858],"digitaltrends.com":[858],"cpuid.com":[864],"megapixl.com":[866],"torrentlawyer.com":[867,871,872,873],"lcpdfr.com":[868,901],"whatfontis.com":[869],"nbcsports.com":[870],"myhtebooks.com":[874],"tiermaker.com":[878],"auth.alipay.com":[879],"affbank.com":[880],"techgyd.com":[882],"waves4you.com":[883],"warcraftlogs.com":[884],"beaconjournal.com":[885],"buckscountycouriertimes.com":[885],"dailycommercial.com":[885],"dailyrecord.com":[885],"ellwoodcityledger.com":[885],"goupstate.com":[885],"greenbaypressgazette.com":[885],"heraldtribune.com":[885],"hollandsentinel.com":[885],"newarkadvocate.com":[885],"northjersey.com":[885],"ocala.com":[885],"pal-item.com":[885],"poconorecord.com":[885],"pontiacdailyleader.com":[885],"providencejournal.com":[885],"redding.com":[885],"rgj.com":[885],"savannahnow.com":[885],"scsun-news.com":[885],"sooeveningnews.com":[885],"statesman.com":[885,890],"telegram.com":[885],"tennessean.com":[885],"theledger.com":[885],"thenorthwestern.com":[885],"thestarpress.com":[885],"thetimesnews.com":[885],"timesreporter.com":[885],"usatoday.com":[885],"onlinejpgtools.com":[887],"bypass.city":[888,889],"adbypass.org":[888,889],"medievalists.net":[890],"store.kde.org":[891,892],"opendesktop.org":[891,892],"pling.com":[891,892],"galleryxh.site":[893],"xhreal2.com":[893],"www.watermarkremover.io":[894],"amtraker.com":[895],"howtogeek.com":[896,897],"maxroll.gg":[898],"puzzle-heyawake.com":[899],"puzzle-nonograms.com":[899],"naver.com":[900],"wrtn.jp":[902],"animedrive.hu":[903],"zabawkahurtownia.pl":[904],"shein.com":[907],"adressit.com":[908],"vezess.hu":[909,910,911],"gardeningknowhow.com":[912],"pcgamer.com":[912],"space.com":[912],"enternity.gr":[913],"freemagazines.top":[914],"parsatv.com":[915],"fastpic.org":[917]},"not":{"internet.a1.by":[730],"myaccount.a1.by":[730],"shop.a1.by":[730],"support.a1.by":[730],"new.fastpic.org":[917]}});
