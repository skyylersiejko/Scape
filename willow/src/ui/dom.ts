// A tiny DOM builder that cannot inject markup.
//
//   el('button', { class: 'btn-green', attrs: { id: 'btn-go', type: 'button' }, on: { click: go } }, 'Play')
//
// - Strings and numbers become text nodes, never markup, so untrusted text such as a
//   player's name is safe anywhere in a tree. null, undefined and false are skipped;
//   arrays are flattened.
// - Attribute values go through setAttribute. Event-handler attributes (on*) are refused
//   (use `on`), as are srcdoc and javascript:/vbscript: URLs in URL attributes.
// - Tags that run or embed code or change how the page loads (script, style, iframe, ...)
//   are refused.
//
// Nothing here uses innerHTML. Elsewhere, set changing text with `textContent`.

/** Tags el() refuses: they can run code, embed documents or change how the page loads. */
const UNSAFE_TAGS = [
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'base', 'link', 'meta',
] as const;

export type UnsafeTag = (typeof UNSAFE_TAGS)[number];
export type SafeTag = Exclude<keyof HTMLElementTagNameMap, UnsafeTag>;

/** What el() accepts as a child. */
export type Child = Node | string | number | null | undefined | false | readonly Child[];

/** true sets the attribute with an empty value; false, null and undefined leave it out. */
export type AttrValue = string | number | boolean | null | undefined;

export type Listeners = {
  readonly [K in keyof HTMLElementEventMap]?: (event: HTMLElementEventMap[K]) => void;
};

export interface ElOptions {
  /** Class names: one string, or a list whose falsy entries are skipped. */
  readonly class?: string | ReadonlyArray<string | false | null | undefined>;
  readonly attrs?: Readonly<Record<string, AttrValue>>;
  /** Event listeners, added with addEventListener. */
  readonly on?: Listeners;
}

const UNSAFE_TAG_SET: ReadonlySet<string> = new Set(UNSAFE_TAGS);
const ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const URL_ATTRS: ReadonlySet<string> = new Set([
  'href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'cite', 'background', 'data',
]);
// Browsers ignore ASCII whitespace and control characters inside a URL scheme, so
// "java\tscript:" and " javascript:" are script URLs too.
const SCRIPT_URL = /^(?:javascript|vbscript):/;

/** Creates `<tag>` with the given class, attributes, listeners and children. */
export function el<K extends SafeTag>(
  tag: K,
  options?: ElOptions | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  if (UNSAFE_TAG_SET.has(String(tag).toLowerCase())) {
    throw new Error(`el: <${String(tag)}> is not allowed`);
  }
  const node = document.createElement(tag);
  if (options?.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) setAttr(node, name, value);
  }
  const className = classNames(options?.class);
  if (className) node.className = className;
  if (options?.on) {
    for (const [type, listener] of Object.entries(options.on)) {
      if (listener) node.addEventListener(type, listener as EventListener);
    }
  }
  append(node, children);
  return node;
}

/** Appends children to `parent` with el()'s rules: strings and numbers as text nodes. */
export function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      append(parent, child as readonly Child[]);
    } else if (typeof child === 'string' || typeof child === 'number') {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child as Node);
    }
  }
}

/** Sets a text only when it changes, so that a screen reader does not hear the same words every second. */
export function say(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** The same for a place that shows a text only at times: hidden while there is none. */
export function setText(node: HTMLElement, text: string | null): void {
  node.hidden = text === null;
  if (text !== null) say(node, text);
}

/** A click on a link to another page of the game: the router takes a plain one; with a modifier key or another button the browser opens the link. */
export function routeClick(event: MouseEvent, go: () => void): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  go();
}

/** Sets one attribute, refusing names and values that could run script. */
export function setAttr(node: Element, name: string, value: AttrValue): void {
  if (!ATTR_NAME.test(name)) throw new Error(`el: bad attribute name ${JSON.stringify(name.slice(0, 40))}`);
  const lower = name.toLowerCase();
  if (lower.startsWith('on')) throw new Error(`el: event-handler attribute ${name}; use the \`on\` option`);
  if (lower === 'srcdoc') throw new Error('el: srcdoc is not allowed');
  if (value === false || value === null || value === undefined) return;
  const text = value === true ? '' : String(value);
  if (URL_ATTRS.has(lower) && isScriptUrl(text)) throw new Error(`el: script URL in ${name}`);
  node.setAttribute(name, text);
}

export function isScriptUrl(value: string): boolean {
  return SCRIPT_URL.test(value.replace(/[\u0000- \u007f]/g, '').toLowerCase());
}

function classNames(value: ElOptions['class']): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  return value.filter((name): name is string => typeof name === 'string' && name !== '').join(' ');
}

/** The page's main pointer is a finger (a phone or a tablet): nothing hovers, nothing is double-clicked, and the keyboard comes up over the page. */
export const byFinger = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
