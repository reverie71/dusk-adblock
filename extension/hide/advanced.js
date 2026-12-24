// Hides boxes that a stylesheet cannot find, such as "the box around the word Sponsored".
//
// lib/hide.js sends this function into pages that need it, together with the filters. It has to stand on its own: nothing from
// outside the function exists there. tools/convert-hiding.mjs writes a filter as steps:
//   'div.post:has-text(Sponsored):upward(2)'  is  { steps: [['find', 'div.post'], ['text', 'Sponsored'], ['up', 2]] }
export function hideAdvanced(filters) {
  const matcher = (text) => {
    const [, source, flags] = /^\/(.+)\/([imsu]*)$/s.exec(text) ?? [];
    if (source === undefined) return (value) => value.includes(text);
    const regex = new RegExp(source, flags);
    return (value) => regex.test(value);
  };
  const wholeMatcher = (text) => (/^\/.+\/[imsu]*$/s.test(text) ? matcher(text) : (value) => value === text);
  const matching = (elements, selector) => elements.filter((element) => element?.matches(selector));

  function after(element) {
    const list = [];
    for (let next = element.nextElementSibling; next; next = next.nextElementSibling) list.push(next);
    return list;
  }
  function byXpath(element, path) {
    const result = document.evaluate(path, element, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i)).filter((node) => node.nodeType === 1);
  }

  // Each step goes from one element to a list of elements.
  const STEPS = {
    find: (element, selector) => element.querySelectorAll(selector),
    is: (element, selector) => matching([element], selector),
    child: (element, selector) => matching([...element.children], selector),
    next: (element, selector) => matching([element.nextElementSibling], selector),
    after: (element, selector) => matching(after(element), selector),
    shadow: (element, selector) => element.shadowRoot?.querySelectorAll(selector) ?? [],
    up(element, where) {
      if (typeof where === 'string') return [element.parentElement?.closest(where)];
      let parent = element;
      for (let i = 0; i < where; i++) parent = parent?.parentElement;
      return [parent];
    },
    xpath: byXpath,
    has: (element, steps) => (run(steps, [element]).length ? [element] : []),
    not: (element, steps) => (run(steps, [element]).length ? [] : [element]),
    text: (element, text) => (matcher(text)(element.textContent) ? [element] : []),
    longer: (element, length) => (element.textContent.length >= length ? [element] : []),
    path: (element, text) => (matcher(text)(location.pathname + location.search) ? [element] : []),
    screen: (element, query) => (matchMedia(query).matches ? [element] : []),
    looks: (element, name, value, part) => (wholeMatcher(value)(getComputedStyle(element, part).getPropertyValue(name)) ? [element] : []),
    attribute: (element, name, value) => ([...element.attributes].some((a) => wholeMatcher(name)(a.name) && (value === undefined || wholeMatcher(value)(a.value))) ? [element] : []),
  };

  // Everything on the page that is not one of these elements, around one or inside one.
  const others = (elements) => [...document.body.querySelectorAll('*')].filter((other) => !elements.some((element) => other.contains(element) || element.contains(other)));

  function run(steps, elements) {
    for (const [name, ...args] of steps) {
      if (name === 'others') { elements = others(elements); continue; }
      // '//div' searches the whole page, wherever it starts. Once is enough.
      if (name === 'xpath' && /^\(*\//.test(args[0])) elements = elements.slice(0, 1);
      elements = [...new Set(elements.flatMap((element) => [...STEPS[name](element, ...args)]))].filter(Boolean);
      if (!elements.length) break;
    }
    return elements;
  }

  // What to do with the elements. Hiding is undone when a box no longer matches, because pages reuse their boxes.
  const hidden = new Map(); // element -> what its display was
  const ACTIONS = {
    hide() {},
    remove: (element) => element.remove(),
    removeAttribute: (element, names) => names.split('|').forEach((name) => element.removeAttribute(name.trim())),
    removeClass: (element, names) => names.split('|').forEach((name) => element.classList.remove(name.trim())),
    style(element, css) {
      const wanted = new CSSStyleSheet();
      wanted.replaceSync(`x{${css}}`);
      const { style } = wanted.cssRules[0];
      for (const name of style) element.style.setProperty(name, style.getPropertyValue(name), 'important');
    },
  };

  const working = new Set(filters);
  function look() {
    const toHide = new Set();
    for (const filter of working) {
      const { steps, action = 'hide', value } = filter;
      try {
        for (const element of run(steps, [document])) {
          if (action === 'hide') toHide.add(element); else ACTIONS[action](element, value);
        }
      } catch { working.delete(filter); } // a filter that Chrome does not understand is not tried again
    }
    for (const [element, before] of hidden) {
      if (toHide.has(element)) continue;
      element.style.setProperty('display', before);
      hidden.delete(element);
    }
    for (const element of toHide) {
      if (!hidden.has(element)) hidden.set(element, element.style.getPropertyValue('display'));
      if (element.style.getPropertyPriority('display') !== 'important') element.style.setProperty('display', 'none', 'important');
    }
  }

  let planned = false;
  let took = 0; // how long the last look took, in milliseconds
  const observer = new MutationObserver(plan);
  const observe = () => observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'id', 'href', 'src', 'style'] });
  function plan() {
    if (planned) return;
    planned = true;
    setTimeout(() => {
      planned = false;
      observer.disconnect(); // our own changes are not news
      timedLook();
      if (working.size) observe();
    }, Math.max(60, Math.min(took * 10, 5000))); // a slow filter on a big page never takes more than a tenth of the time
  }
  function timedLook() {
    const start = performance.now();
    look();
    took = performance.now() - start;
  }
  observe();
  timedLook();
}
