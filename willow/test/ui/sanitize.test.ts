// displayText() and sendableText(): what players write, made safe to show and fit to send.
import { describe, expect, it } from 'vitest';
import { TEXT_NEVER_RANGES, isMessageText } from '../../src/net/social-contract';
import { EMPTY_TEXT, displayText, sendableText } from '../../src/ui/sanitize';

/** Everything in `text` as U+ numbers, so that a failing test can be read. */
const codes = (text: string) => [...text].map((c) => `U+${c.codePointAt(0)!.toString(16)}`);

describe('displayText', () => {
  it.each([
    'gg', 'Ça va ? Đặng, naïve', 'שלום', 'مرحبا ١٢٣', 'नमस्ते', 'こんにちは', '안녕하세요', 'မြွှာ', 'ภาษาที่', '1 < 2 && "x" > \'y\'',
    '👍🏽', '👨\u200d👩\u200d👧\u200d👦', '🏳\ufe0f\u200d🌈', '👩🏾\u200d🚀', '❤\ufe0f', '1\ufe0f\u20e3', '🇫🇷', '☠\ufe0e',
  ])('leaves %s as it is', (text) => {
    expect(displayText(text)).toBe(text);
  });

  it('leaves markup to the text node it goes into', () => {
    const attack = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    expect(displayText(attack)).toBe(attack);
  });

  it('takes out what turns the line around, wherever it stands', () => {
    const marks = ['\u200e', '\u200f', '\u061c', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069'];
    expect(codes(displayText(`${marks.join('a')}b`))).toEqual(codes(`${'a'.repeat(marks.length - 1)}b`));
    expect(displayText('user\u202egnp.exe')).toBe('usergnp.exe');
  });

  it('takes out controls, line breaks and characters without a width', () => {
    expect(displayText('a\u0000b\u0007c\u001b[31md\u007fe\u009ff')).toBe('abc[31mdef');
    expect(displayText('one\ntwo\r\n\u2028three\u2029')).toBe('onetwothree');
    expect(displayText('z\u200be\u200cr\u200do\u2060\ufeff\u00ad\u034f\u180e\ufff9')).toBe('zero');
    expect(displayText(`a${'\u200b'.repeat(500)}b`)).toBe('ab');
  });

  it('keeps an invisible character only inside the emoji it belongs to', () => {
    expect(codes(displayText('\u200d👨\u200d\u200d👩\ufe0f\u200dx\ufe0f'))).toEqual(codes('👨👩\ufe0fx'));
  });

  it('leaves two marks on a letter and takes the rest of the pile away', () => {
    const pile = '\u0301\u0302\u0303\u0304\u0305'.repeat(40);
    expect(displayText(`z${pile}a${pile}`)).toBe('z\u0301\u0302a\u0301\u0302');
    expect(displayText('z\u0301\u200b\u0302\u034f\u0303')).toBe('z\u0301\u0302'); // nothing hides between them
  });

  it('never leaves half a character', () => {
    expect(displayText('a\ud83db\udc4dc')).toBe('abc');
  });

  it.each<[string, string]>([
    ['nothing', ''],
    ['spaces of every kind', ' \u00a0\u1680\u2000\u200a\u202f\u205f\u3000'],
    ['500 zero-width characters', '\u200b'.repeat(500)],
    ['Hangul fillers', '\u3164\u115f\u1160\uffa0'],
    ['empty Braille', '\u2800\u2800 \u2800'],
    ['soft hyphens', '\u00ad\u00ad'],
    ['only direction marks', '\u202e\u2066\u200f'],
    ['an object without its object', '\ufffc'],
  ])('shows "(empty)" for %s', (_what, text) => {
    expect(displayText(text)).toBe(EMPTY_TEXT);
  });

  it('shows "(empty)" for the three that pass the rules and look like nothing', () => {
    for (const text of ['\u3164', '\u2800', '\u00ad']) {
      expect(isMessageText(text)).toBe(true);
      expect(displayText(text)).toBe('(empty)');
    }
  });
});

describe('sendableText', () => {
  it('makes a time copied from a browser one that can be sent', () => {
    const copied = 'play at 3:45\u202fPM?';
    expect(isMessageText(copied)).toBe(false);
    expect(sendableText(copied)).toBe('play at 3:45 PM?');
    expect(isMessageText(sendableText(copied))).toBe(true);
  });

  it('makes one line of several, without spaces at its ends', () => {
    expect(sendableText('  good\tgame\r\nwell\u2028played\n ')).toBe('good game  well played');
  });

  it('leaves nothing that the rules refuse in every message, and everything else', () => {
    const refused = TEXT_NEVER_RANGES.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, i) => String.fromCharCode(first + i)));
    expect(isMessageText(sendableText(`a${refused.join('')}b`))).toBe(true);
    for (const text of ['Ça va ?', '👨\u200d👩\u200d👧\u200d👦 ok', 'שלום', '<b>hi</b>']) expect(sendableText(text)).toBe(text);
  });

  it('leaves nothing of a text without anything in it', () => {
    expect(sendableText(' \t\u00a0\u202e\n')).toBe('');
  });
});
