// The frames of the Ancient choice (the owner, 28 Dec 2026), in letters: an Ancient's box of gold with a stone in each
// corner, the same lit under the pointer, the window round the boxes and round the hand, the arrow over the lit box. The
// page draws them itself, as landscape.ts, and gives them to the stylesheet as pictures (picker.css: border-image).

const INK: Readonly<Record<string, string>> = {
  k: '#000000', W: '#fffbe0', L: '#f3e3a0', G: '#e8c547', D: '#b8960a', // the outline, gold from light to dark
  l: '#d6cdee', v: '#8a6fd6', p: '#4b2f94', // lavender: the window and the stones
  n: '#1c1240', // the window's ground (picker.css): its first pixel, or at Windows' 125 % the sky shows between the two
};
const LIT = { ...INK, L: '#ffffff', G: '#fff6c8', D: '#ffe066' };

// A frame is cut into nine: its corners, and between them one pixel that is drawn as long as the side.
const BOX = [
  '..kkkkkkkkkkk..', '.kLLLLLLLLLGDk.', 'kLWGGGGGGGGGGDk', 'kLGlvGkkkGlvGDk', 'kLGvpGk.kGvpGDk', 'kLGGGDk.kGGGGDk', 'kLGkkk...kkkGDk',
  'kLGk.......kGDk',
  'kLGkkk...kkkGDk', 'kLGLLLk.kLLLGDk', 'kLGlvGk.kGlvGDk', 'kLGvpGkkkGvpGDk', 'kLGGGGGGGGGGGDk', '.kGDDDDDDDDDDk.', '..kkkkkkkkkkk..'];
const WINDOW = [
  '...kkkkk...', '.kklllllkk.', '.klvvvvvlk.', 'klvpkkkpvlk', 'klvknnnkvpk',
  'klvkn.nkvpk',
  'klvknnnkvpk', 'kllpkkkpvpk', '.klvvvvvpk.', '.kkpppppkk.', '...kkkkk...'];
const ARROW = ['kkkkkkkkk', 'kWLLLLLGk', '.kLGGGDk.', '..kGGDk..', '...kDk...', '....k....'];

/** Drawn this many times as large, so that the edges are sharp in a browser that smooths what it scales (picker.css counts with it). */
const SCALE = 12;

function picture(rows: readonly string[], ink: Readonly<Record<string, string>>): string {
  const canvas = document.createElement('canvas');
  Object.assign(canvas, { width: rows[0]!.length * SCALE, height: rows.length * SCALE });
  const g = canvas.getContext('2d');
  if (!g) return 'none';
  rows.forEach((row, y) => [...row].forEach((letter, x) => {
    if (!ink[letter]) return;
    g.fillStyle = ink[letter];
    g.fillRect(x * SCALE, y * SCALE, SCALE, SCALE);
  }));
  return `url(${canvas.toDataURL()})`;
}

let drawn: ReadonlyArray<readonly [name: string, picture: string]> | null = null;

/** Gives the picker its frames, under the names that the stylesheet knows. */
export function framePicker(picker: HTMLElement): void {
  drawn ??= [['--box', picture(BOX, INK)], ['--box-lit', picture(BOX, LIT)], ['--window', picture(WINDOW, INK)], ['--arrow', picture(ARROW, INK)]];
  for (const [name, image] of drawn) picker.style.setProperty(name, image);
}
