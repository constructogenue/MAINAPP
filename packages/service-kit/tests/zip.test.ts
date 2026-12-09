import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readZip, streamZip, writeZip } from '../src/zip.js';

const entries = [
  { name: 'manifest.json', data: Buffer.from('{"tables":2}\n', 'utf8') },
  { name: 'procurement.vendors.json', data: Buffer.from(JSON.stringify([{ name: 'M/s A&B Interiors — लकड़ी' }]), 'utf8') },
  { name: 'empty.json', data: Buffer.alloc(0) },
];

describe('zip', () => {
  it('reads back what it wrote, byte for byte, names in UTF-8', () => {
    const back = readZip(writeZip(entries));
    expect(back.map((e) => e.name)).toEqual(entries.map((e) => e.name));
    back.forEach((e, i) => expect(Buffer.from(e.data)).toEqual(entries[i]?.data));
  });

  it('writes the same bytes for the same entries, so an export has one checksum', () => {
    const a = createHash('sha256').update(writeZip(entries)).digest('hex');
    const b = createHash('sha256').update(writeZip(entries)).digest('hex');
    expect(a).toBe(b);
  });

  it('refuses a damaged entry rather than returning wrong bytes', () => {
    const archive = writeZip([{ name: 'a.json', data: Buffer.from('x'.repeat(200)) }]);
    // the CRC in the central directory, flipped
    const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive[central + 16] = (archive[central + 16] ?? 0) ^ 0xff;
    expect(() => readZip(archive)).toThrow(/fails its CRC/);
  });

  it('starts and ends where the format says', () => {
    const archive = writeZip(entries);
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    expect(archive.readUInt32LE(archive.length - 22)).toBe(0x06054b50);
  });
});

describe('a zip written as it is read (O-13)', () => {
  async function* inPieces(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
    for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
  }

  async function streamed(list: Parameters<typeof streamZip>[0]): Promise<Buffer> {
    const out: Buffer[] = [];
    for await (const piece of streamZip(list)) out.push(piece);
    return Buffer.concat(out);
  }

  it('reads back, byte for byte, entries held whole and entries that arrive in pieces', async () => {
    const drawing = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 31) % 251));
    const archive = await streamed([
      ...entries,
      { name: 'files/tenants/t/documents/d', data: inPieces(drawing, 7_001) },
    ]);
    const back = readZip(archive);
    expect(back.map((e) => e.name)).toEqual([...entries.map((e) => e.name), 'files/tenants/t/documents/d']);
    entries.forEach((e, i) => expect(Buffer.from(back[i]?.data ?? [])).toEqual(e.data));
    // byte for byte through `Buffer.equals`: `toEqual` walked the 200,000 bytes one at a time through its generic matcher,
    // which made this test 459 ms alone (28 ms now; the zip itself under 10) and over its 5 s under the gate's parallel `test`
    // step (TOOLING-DEFECTS 33)
    const read = Buffer.from(back[3]?.data ?? []);
    expect(read.length).toBe(drawing.length);
    // the first differing byte is looked for only when there is one
    const differs = read.equals(drawing) ? -1 : read.findIndex((b, i) => b !== drawing[i]);
    expect(differs, 'the first byte the drawing read back differs at').toBe(-1);
  });

  it('fails with the source that fails, mid-entry, and lets its deflater go', async () => {
    async function* breaks(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('the first part of a drawing');
      throw new Error('storage stopped sending a file');
    }
    await expect(streamed([{ name: 'a.json', data: Buffer.from('{}') }, { name: 'files/x', data: breaks() }])).rejects.toThrow(
      'storage stopped sending a file',
    );
  });

  it('marks each entry as followed by its data descriptor, which carries its CRC and sizes', async () => {
    const archive = await streamed([{ name: 'a.json', data: Buffer.from('x'.repeat(200)) }]);
    // general-purpose flag bit 3 on the local header
    expect(archive.readUInt16LE(6) & 0x0008).toBe(0x0008);
    const descriptor = archive.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
    expect(descriptor).toBeGreaterThan(0);
    expect(archive.readUInt32LE(descriptor + 12)).toBe(200);
  });
});
