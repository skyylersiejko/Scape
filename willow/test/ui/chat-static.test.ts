// What the chats show was written by other players. So no file that shows it may turn a string into
// markup or code: not the chats' own, and no other one that draws with their parts.
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = new URL('../../src/', import.meta.url).pathname;
const CHATS = [
  'net/rate.ts', 'net/chat.ts', 'net/mchat.ts',
  'ui/sanitize.ts', 'ui/message-actions.ts', 'ui/chat-parts.ts', 'ui/ChatPanel.ts', 'ui/MatchChat.ts', 'ui/ChatSlate.ts',
];
/** Every way from a string to markup or code. */
const FORBIDDEN = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|createContextualFragment|DOMParser|srcdoc|document\.write(?:ln)?|eval|new Function)\b/;

/** The code without its comments, which may name what it doesn't do. */
const codeOf = (file: string) => readFileSync(join(SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|(?<![:'"])\/\/.*$/gm, '');
const showsPlayersText = (file: string) => /from '[^']*\/(?:sanitize|chat-parts)'/.test(codeOf(file));

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => /\.ts$/.test(file));
const watched = [...new Set([...CHATS, ...files.filter(showsPlayersText)])].sort();

describe('no text becomes markup', () => {
  it('finds the files that show what players write', () => {
    expect(watched).toEqual(expect.arrayContaining(CHATS));
    expect(files.filter(showsPlayersText).map((file) => basename(file))).toEqual(expect.arrayContaining(['ChatPanel.ts', 'MatchChat.ts']));
  });

  it.each(watched)('%s', (file) => {
    expect(FORBIDDEN.exec(codeOf(file))?.[0]).toBeUndefined();
  });

  it('would notice', () => {
    for (const line of ['row.innerHTML = text;', 'row.outerHTML = text;', "row.insertAdjacentHTML('beforeend', text);"]) expect(line).toMatch(FORBIDDEN);
  });
});
