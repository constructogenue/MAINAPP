import { once } from 'node:events';
import { crc32, createDeflateRaw, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * A zip archive: deflated entries, UTF-8 names, one fixed timestamp.
 *
 * Written here rather than taken from a package: it is the one format a tenant
 * export needs (later-list item 12), the whole of it is a hundred lines over
 * `node:zlib`, and a dependency for it would be one more thing to pin and
 * review (ADR-0015). No zip64, so an archive is refused past 65,535 entries or
 * 4 GiB rather than written wrong.
 *
 * The timestamp is fixed (1980-01-01, the format's epoch), so the same entries
 * give the same bytes and the same checksum.
 */

export interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

const LIMIT = 0xffffffff;
const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01

export function writeZip(entries: readonly ZipEntry[]): Buffer {
  if (entries.length > 0xffff) throw new Error('zip: more than 65,535 entries needs zip64, which this does not write');
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const packed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    if (entry.data.length > LIMIT || packed.length > LIMIT || offset > LIMIT) {
      throw new Error('zip: an archive past 4 GiB needs zip64, which this does not write');
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(DEFLATE, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_NAMES, 8);
    central.writeUInt16LE(DEFLATE, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra, comment, disk, internal and external attributes: all zero
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  if (offset > LIMIT) throw new Error('zip: an archive past 4 GiB needs zip64, which this does not write');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** An entry whose bytes may arrive as they are read: a stored document, say, never held whole. */
export interface StreamedZipEntry {
  readonly name: string;
  readonly data: Uint8Array | AsyncIterable<Uint8Array>;
}

/** General-purpose flag bit 3: the entry's CRC and sizes follow its data, in a data descriptor. */
const DATA_DESCRIPTOR = 0x0008;

/**
 * A zip written as it is read, for an archive too big to hold (O-13: an export carries the vault's files). Each entry is
 * deflated as its bytes arrive; its CRC and sizes, known only at its end, follow it in a data descriptor (general-purpose
 * flag bit 3) and are repeated in the central directory, which is what a reader trusts (`readZip` included). Memory is a
 * chunk and the deflater's window, however big the archive. The same limits as `writeZip`: past 65,535 entries or 4 GiB
 * it throws rather than write an archive a reader would misread.
 */
export async function* streamZip(entries: AsyncIterable<StreamedZipEntry> | Iterable<StreamedZipEntry>): AsyncGenerator<Buffer> {
  const centrals: Buffer[] = [];
  let offset = 0;
  let count = 0;
  for await (const entry of entries) {
    count += 1;
    if (count > 0xffff) throw new Error('zip: more than 65,535 entries needs zip64, which this does not write');
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES | DATA_DESCRIPTOR, 6);
    local.writeUInt16LE(DEFLATE, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    // the CRC and both sizes stay zero here: they follow the data
    local.writeUInt16LE(name.length, 26);
    const at = offset;
    yield Buffer.concat([local, name]);
    offset += local.length + name.length;

    let crc = 0;
    let size = 0;
    let packed = 0;
    const deflater = createDeflateRaw();
    const out: Buffer[] = [];
    deflater.on('data', (chunk: Buffer) => out.push(chunk));
    const ended = once(deflater, 'end');
    // met by the await below, or, once the source has thrown, by nothing: a deflater error then is not an unhandled one
    ended.catch(() => undefined);
    const source: AsyncIterable<Uint8Array> | Iterable<Uint8Array> = entry.data instanceof Uint8Array ? [entry.data] : entry.data;
    try {
      for await (const chunk of source) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        if (!deflater.write(chunk)) await once(deflater, 'drain');
        for (let piece = out.shift(); piece !== undefined; piece = out.shift()) {
          packed += piece.length;
          yield piece;
        }
      }
      deflater.end();
      await ended;
      for (let piece = out.shift(); piece !== undefined; piece = out.shift()) {
        packed += piece.length;
        yield piece;
      }
    } finally {
      // a source that threw, or a reader that stopped, leaves no zlib handle behind
      deflater.destroy();
    }
    if (size > LIMIT || packed > LIMIT || at > LIMIT) throw new Error('zip: an archive past 4 GiB needs zip64, which this does not write');

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(packed, 8);
    descriptor.writeUInt32LE(size, 12);
    yield descriptor;
    offset += packed + descriptor.length;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_NAMES | DATA_DESCRIPTOR, 8);
    central.writeUInt16LE(DEFLATE, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(at, 42);
    centrals.push(central, name);
  }
  const directory = Buffer.concat(centrals);
  if (offset > LIMIT) throw new Error('zip: an archive past 4 GiB needs zip64, which this does not write');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  yield Buffer.concat([directory, end]);
}

/**
 * Read back what `writeZip` wrote, checking every entry's CRC. For tests and
 * for checking an export; not a general zip reader (no zip64, no comment).
 */
export function readZip(archive: Uint8Array): ZipEntry[] {
  const buf = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const end = buf.length - 22;
  if (end < 0 || buf.readUInt32LE(end) !== 0x06054b50) throw new Error('zip: no end of central directory');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('zip: a central directory entry is malformed');
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const packedSize = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;

    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`zip: ${name}'s local header is malformed`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const packed = buf.subarray(start, start + packedSize);
    const data = method === DEFLATE ? inflateRawSync(packed) : Buffer.from(packed);
    if (crc32(data) !== crc) throw new Error(`zip: ${name} fails its CRC`);
    out.push({ name, data });
  }
  return out;
}
