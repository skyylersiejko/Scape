// A zip written and read with Node alone, so the kit needs no package of its own: each file deflated (or stored, when
// that is no larger), names in UTF-8, folders as entries of their own, and a comment. build.mjs writes the kit with it;
// test/tools/kit.test.ts reads the kit back.
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
/** General purpose flag 11: the names are UTF-8. */
const UTF8 = 0x0800;

/** `when` as zip keeps it: DOS time and date, local time, to two seconds. */
function dos(when) {
  return {
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
    date: ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
  };
}

/** The zip of `entries`, [name, Buffer] for a file and [name ending in "/", null] for a folder, in their order. */
export function writeZip(entries, { comment = '', when = new Date() } = {}) {
  const { time, date } = dos(when);
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const folder = data === null;
    const raw = folder ? Buffer.alloc(0) : data;
    const deflated = folder ? raw : deflateRawSync(raw, { level: 9 });
    const method = !folder && deflated.length < raw.length ? 8 : 0;
    const body = method === 8 ? deflated : raw;
    const crc = folder ? 0 : crc32(raw);
    const named = Buffer.from(name, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4); // version needed to extract: 2.0
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(named.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, named, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE(0x031e, 4); // made by Unix, zip 3.0: so that the modes below count
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(named.length, 28);
    // Extra field, comment, disk and internal attributes: none. External: the Unix mode, and the DOS folder bit.
    central.writeUInt32LE((folder ? 0o40755 : 0o100644) * 0x10000 + (folder ? 0x10 : 0), 38);
    central.writeUInt32LE(offset, 42);
    directory.push(central, named);
    offset += local.length + named.length + body.length;
  }
  const note = Buffer.from(comment, 'utf8');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.reduce((n, b) => n + b.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(note.length, 20);
  return Buffer.concat([...parts, ...directory, end, note]);
}

/** A zip's entries in their order, { name, data } (a folder's data is empty), and its comment. Each file's size and
 *  CRC are checked. */
export function readZip(zip) {
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === END) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip: no end of central directory');
  const count = zip.readUInt16LE(end + 10);
  const comment = zip.subarray(end + 22, end + 22 + zip.readUInt16LE(end + 20)).toString('utf8');
  const entries = [];
  for (let k = 0, at = zip.readUInt32LE(end + 16); k < count; k++) {
    if (zip.readUInt32LE(at) !== CENTRAL) throw new Error(`entry ${k}: not a central directory header`);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const length = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const local = zip.readUInt32LE(at + 42);
    if (zip.readUInt32LE(local) !== LOCAL) throw new Error(`${name}: not a local header`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`${name}: compression method ${method}`);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    if (data.length !== length || crc32(data) !== crc) throw new Error(`${name}: damaged (size or CRC)`);
    entries.push({ name, data });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return { entries, comment };
}
