import { createIrc } from '../web/irc.js';
import '../server/chat-markdown.js';
import { vi } from 'vitest';

// Rendering tests drive the same roster and transcript callbacks as the Chord page.
export async function mountIrc({
  channels = [{ name: 'lobby', type: 'lobby', status: 'open' }],
  initialChannel = null,
  send = vi.fn(),
  dialog = vi.fn(),
  history = async () => [],
  cwds = [],
  initialStorage = {},
  viewportWidth = 1024,
}: {
  channels?: ({ name: string; type: string } & Record<string, unknown>)[];
  initialChannel?: string | null;
  send?: (body: Record<string, unknown>) => unknown;
  dialog?: (body: Record<string, unknown>) => unknown;
  cwds?: string[];
  initialStorage?: Record<string, string>;
  viewportWidth?: number;
  history?: (name: string, signal: AbortSignal) => Promise<unknown[]>;
} = {}) {
  const { browser, document, node, storage } = createDom(
    initialChannel,
    initialStorage,
    viewportWidth,
  );
  for (const key of [
    'window',
    'document',
    'localStorage',
    'matchMedia',
    'Option',
    'setInterval',
  ] as const)
    vi.stubGlobal(key, browser[key]);
  vi.stubGlobal('location', new URL('http://127.0.0.1/'));
  const board = {
    channels: { value: channels },
    cwds: { value: cwds },
    send,
    dialog,
  };
  const irc = createIrc(board, history, () => {});
  await irc.start();
  irc.roster(board.channels.value, board);
  const input = node('input');
  const type = (value: string, caret = value.length) => {
    input.focus();
    input.value = value;
    input.setSelectionRange(caret, caret);
    input.oninput!();
  };
  const submit = (value?: string) => {
    if (value !== undefined) type(value);
    return input.form!.onsubmit!(new Event('submit', { cancelable: true }));
  };
  return {
    document,
    window: browser.window,
    type,
    submit,
    key: (key: string, options?: DraftKeyOptions) => input.onkeydown!(draftKey(key, options)),
    select: (channel: string) =>
      node('bitchxWindows').children.find((button) => button.value === channel)!.onclick!(),
    node,
    storage,
    offline: irc.offline,
    roster: (rooms: typeof channels) => {
      board.channels.value = rooms;
      irc.roster(rooms, board);
    },
    message: irc.onMessage,
    markdown: (text: string) =>
      Reflect.get(globalThis, 'renderAssistantMarkdown')(text) as typeof document.body,
  };
}

function createDom(
  initialChannel: string | null,
  initialStorage: Record<string, string>,
  viewportWidth: number,
) {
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
    form?: Element;
    onsubmit?: (event: Event) => void | Promise<void>;
    onclick?: () => void | Promise<void>;
    oninput?: () => void;
    onkeyup?: () => void;
    onkeydown?: (event: unknown) => void | Promise<void>;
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
  ]);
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
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: vi.fn(),
    performance: { now: () => 0 },
    URL,
  };
  return { browser, document, node, storage };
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
