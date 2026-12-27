// An icon's grid as an SVG (one rect per run of a colour in a row, crisp at any whole multiple of 16 px) and as a
// 16 x 16 PNG (one pixel per letter; a pixel editor opens it as drawn). Pure: build.mjs writes the files, and
// test/ui/icons.test.ts compares them with what these give.
import { deflateSync } from 'node:zlib';
import { PALETTE } from './icons.mjs';

export function svgOf(rows) {
  const rects = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const ch = row[x];
      let w = 1;
      while (row[x + w] === ch) w++;
      if (ch !== '.') rects.push(`<rect x="${x}" y="${y}" width="${w}" height="1" fill="${colour(ch)}"/>`);
      x += w;
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" shape-rendering="crispEdges">${rects.join('')}</svg>\n`;
}

export function pngOf(rows) {
  const [w, h] = [rows[0].length, rows.length];
  const raw = Buffer.alloc((w * 4 + 1) * h);
  rows.forEach((row, y) => {
    const at = y * (w * 4 + 1); // each row starts with its filter byte, 0: none
    [...row].forEach((ch, x) => {
      if (ch === '.') return;
      const hex = colour(ch);
      for (let i = 0; i < 3; i++) raw[at + 1 + x * 4 + i] = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
      raw[at + 1 + x * 4 + 3] = 255;
    });
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4);
  header[8] = 8; header[9] = 6; // 8 bits a channel, RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function colour(ch) {
  const hex = PALETTE[ch];
  if (!hex) throw new Error(`no colour for "${ch}"`);
  return hex;
}

function chunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
