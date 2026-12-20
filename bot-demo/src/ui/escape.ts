// Escaping for text that reaches the DOM. Owner during Phase 0: `seam`.
//
// The game screen still builds most of its DOM from innerHTML templates. Every
// value in them that is not a constant of the game (player names, log lines,
// ritual messages, anything an opponent's client could influence) goes through
// `esc` there; new code should prefer `setText` / `textContent`.

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * HTML-escapes `value` for an innerHTML template, in element content and in
 * quoted attribute values alike. Non-strings are converted with String();
 * null and undefined become ''.
 */
export function esc(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);
}

/** Sets an element's text. Never parsed as HTML. */
export function setText(el: Node, text: string): void {
  el.textContent = text;
}
