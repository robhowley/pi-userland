import { runInNewContext } from 'node:vm';
import { expect, vi } from 'vitest';
import { harness } from './board-fixture.ts';

export async function loadBrowser(
  fetch: (route: string, init?: RequestInit) => Promise<Response>,
  initialChannel: string | null = null,
  initialTheme: string | null = null,
  initialStorage: Record<string, string> = {},
  loadMarkdown = false,
  viewportWidth = 1024,
) {
  const html = await (await harness.fetchBoard(`${harness.url}/`)).text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const focus: { current?: Element } = {};
  class Element extends EventTarget {
    // Keep the exported browser fixture's event types nameable in TypeScript declarations.
    declare addEventListener: EventTarget['addEventListener'];
    declare removeEventListener: EventTarget['removeEventListener'];
    declare dispatchEvent: EventTarget['dispatchEvent'];
    constructor(readonly tagName = '') {
      super();
    }
    id = '';
    className = '';
    value = '';
    placeholder = '';
    scrollTop = 0;
    scrollHeight = 0;
    clientHeight = 0;
    offsetHeight = 0;
    style = { height: '' };
    content?: { cloneNode: () => Element };
    declare innerHTML: string;
    hidden = true;
    disabled = false;
    selectionStart = 0;
    selectionEnd = 0;
    childNodes: (Element | string)[] = [];
    get children() {
      return this.childNodes.filter((node): node is Element => typeof node !== 'string');
    }
    get childElementCount() {
      return this.children.length;
    }
    get firstElementChild(): Element | null {
      return this.children[0] ?? null;
    }
    get textContent(): string {
      return this.childNodes
        .map((node) => (typeof node === 'string' ? node : node.textContent))
        .join('');
    }
    set textContent(text: string) {
      this.childNodes = text ? [text] : [];
    }
    attributes = new Map<string, string>();
    classList = { add: vi.fn(), remove: vi.fn() };
    onclick?: () => void | Promise<void>;
    getAttribute = (name: string) => this.attributes.get(name) ?? null;
    setAttribute = this.attributes.set.bind(this.attributes);
    removeAttribute = this.attributes.delete.bind(this.attributes);
    append = (...nodes: (Element | string)[]) =>
      this.childNodes.push(
        ...nodes.flatMap((node) =>
          node instanceof Element && node.tagName === '#fragment' ? node.childNodes : [node],
        ),
      );
    appendChild = (child: Element) => this.append(child);
    contains = (node: Element): boolean =>
      this === node || this.children.some((c) => c.contains(node));
    insertBefore(child: Element, reference: Element | null) {
      if (reference === null) {
        this.appendChild(child);
        return;
      }
      const index = this.childNodes.indexOf(reference);
      if (index < 0) throw new Error('Reference is not a child');
      this.childNodes.splice(index, 0, child);
    }
    prepend = (...nodes: (Element | string)[]) => this.childNodes.unshift(...nodes);
    querySelector(selector: string): Element | null {
      const child = this.children.find((node) =>
        node.className.split(/\s+/).some((cls) => `.${cls}` === selector),
      );
      if (child) return child;
      const body =
        selector === '.chat-body' &&
        this.innerHTML?.match(/<span class="chat-body">([\s\S]*?)<\/span>/);
      if (!body) return null;
      const span = new Element('span');
      span.className = 'chat-body';
      span.textContent = body[1]!;
      this.append(span);
      return span;
    }
    removeChild(child: Element) {
      this.childNodes.splice(this.childNodes.indexOf(child), 1);
    }
    replaceChildren = (...nodes: (Element | string)[]) => {
      this.childNodes = nodes;
    };
    focus = () => {
      focus.current = this;
    };
    blur = () => {
      if (focus.current === this) delete focus.current;
    };
    setSelectionRange = (start: number, end: number) => {
      this.selectionStart = start;
      this.selectionEnd = end;
    };
    scrollIntoView = vi.fn();
    getBoundingClientRect = () => ({ top: 0, bottom: 0 });
    open = false;
    returnValue = '';
    previousFocus: Element | undefined;
    showModal = () => {
      this.previousFocus = focus.current;
      this.open = true;
    };
    close = (value?: string) => {
      if (!this.open) return;
      if (value !== undefined) this.returnValue = value;
      this.open = false;
      if (focus.current && this.contains(focus.current)) this.previousFocus?.focus();
      this.dispatchEvent(new Event('close'));
    };
    escape = () => {
      if (this.open && this.dispatchEvent(new Event('cancel', { cancelable: true }))) this.close();
    };
  }
  const elements = new Map<string, Element>();
  function node(id: string) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  }
  Object.assign(node('input'), { form: new Element('form') });
  node('bitchxSplash').content = {
    cloneNode: () => Object.assign(new Element(), { className: 'startup-splash' }),
  };
  const storage = new Map<string, string | null>([
    ...Object.entries(initialStorage),
    ['pi_troutline_channel', initialChannel],
    ['pi_troutline_theme', initialTheme],
  ]);
  const listeners = new Map<string, (event: { data: string }) => void>();
  const document = Object.assign(new EventTarget(), {
    body: node('body'),
    getElementById: node,
    createElement: (name: string) => new Element(name),
    createDocumentFragment: () => new Element('#fragment'),
    getSelection: () => null,
    hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: node('body'),
  });
  Object.defineProperty(document, 'activeElement', { get: () => focus.current ?? document.body });
  const browser = {
    AbortController,
    AbortSignal,
    TextEncoder,
    crypto: globalThis.crypto,
    document,
    window: new EventTarget(),
    matchMedia: (query: string) => ({
      matches:
        query === '(hover: hover) and (pointer: fine)' ||
        viewportWidth <= Number(/^\(max-width: (\d+)px\)$/.exec(query)?.[1]),
    }),
    localStorage: {
      getItem: (name: string) => storage.get(name) ?? null,
      setItem: storage.set.bind(storage),
    },
    Option: class {},
    EventSource: class {
      addEventListener = listeners.set.bind(listeners);
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: vi.fn(),
    performance: { now: () => 0 },
    fetch,
    URL,
    location: new URL(harness.url),
  };
  if (loadMarkdown) {
    const asset = html.match(/<script src="([^"]+)"><\/script>/)?.[1];
    expect(asset).toBe('/chat-markdown.js');
    const response = await harness.fetchBoard(harness.url + asset);
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    runInNewContext(await response.text(), browser);
  }
  await runInNewContext(script, browser);
  return {
    html,
    document,
    node,
    storage,
    run: (js: string, context = {}) => runInNewContext(js, Object.assign(browser, context)),
    event: (name: string, data?: unknown) => listeners.get(name)!({ data: JSON.stringify(data) }),
  };
}

export function submitBrowserCommand(
  browser: Awaited<ReturnType<typeof loadBrowser>>,
  text: string,
) {
  const input = browser.node('input');
  input.focus();
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  browser.run('updateDraft()');
  return browser.run('composerKey(event)', { event: draftKey('Enter') });
}

export function browserStartupLine(browser: Awaited<ReturnType<typeof loadBrowser>>) {
  const phase = browser.node('workerStartupPhase').textContent;
  return phase ? phase + browser.node('workerStartupTime').textContent : undefined;
}

export function submitGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

type DraftKeyOptions = {
  isTrusted?: boolean;
  code?: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
};

export function draftKey(key: string, { isTrusted = true, ...overrides }: DraftKeyOptions = {}) {
  const event = new Event('keydown', { cancelable: true });
  Object.defineProperty(event, 'isTrusted', { value: isTrusted });
  return Object.assign(event, {
    key,
    code: key === 'Enter' ? 'Enter' : '',
    ...overrides,
  });
}

export async function connectBrowserFeed(
  browser: Awaited<ReturnType<typeof loadBrowser>>,
  events = ['status', 'channels', 'message'],
) {
  const res = await harness.fetchBoard(`${harness.url}/api/events`);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const pump = (async () => {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      buffer += decoder.decode(part.value, { stream: true });
      for (let end; (end = buffer.indexOf('\n\n')) !== -1; ) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (\w+)\ndata: (.+)$/.exec(frame);
        if (event && events.includes(event[1]!)) browser.event(event[1]!, JSON.parse(event[2]!));
      }
    }
  })();
  return async () => {
    await reader.cancel();
    await pump;
  };
}

export const queueBrowser = () =>
  loadBrowser(
    (route, init) =>
      harness.fetchBoard(harness.url + route, init as Parameters<typeof harness.fetchBoard>[1]),
    'work',
  );

export function promptSuffix(browser: Awaited<ReturnType<typeof loadBrowser>>, id: string) {
  return browser.run(
    "displayed.get(id)?.node.querySelector('.chat-body')?.querySelector('.prompt-suffix')?.textContent",
    { id },
  );
}
