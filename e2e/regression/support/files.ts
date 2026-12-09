import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Download, Page } from '@playwright/test';

/**
 * Outputs, opened: downloads captured and parsed, so a test asserts what the
 * file says, not only that a link fired (plan Part 1 §4, layer "File").
 */

export interface CapturedFile {
  readonly suggestedName: string;
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

/** Click something that downloads, and capture the file. */
export async function captureDownload(page: Page, trigger: () => Promise<void>, timeout = 30_000): Promise<CapturedFile> {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout }), trigger()]);
  return fromDownload(download);
}

export async function fromDownload(download: Download): Promise<CapturedFile> {
  const path = await download.path();
  const bytes = readFileSync(path);
  return { suggestedName: download.suggestedFilename(), path, bytes, sha256: sha256(bytes) };
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export const UTF8_BOM = '﻿';

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. Returns rows of cells. */
export function parseCsv(text: string): string[][] {
  const src = text.startsWith(UTF8_BOM) ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src.charAt(i);
    if (quoted) {
      if (ch === '"') {
        if (src.charAt(i + 1) === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src.charAt(i + 1) === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** A CSV as header + objects keyed by header. */
export function csvRecords(text: string): { header: string[]; records: Array<Record<string, string>> } {
  const [header = [], ...body] = parseCsv(text);
  return { header, records: body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))) };
}

/** A cell a spreadsheet would execute (formula injection): starts with = + - @, tab or CR. */
export function isFormulaCell(cell: string): boolean {
  return /^[=+\-@\t\r]/.test(cell);
}

/**
 * The text of a PDF, good enough to assert on field presence.
 *
 * Reads the uncompressed text operators and the literal strings of a PDF. The
 * renderer (Typst) compresses content streams, so this inflates FlateDecode
 * streams first with node's zlib.
 */
export async function pdfText(bytes: Buffer): Promise<string> {
  const { inflateSync } = await import('node:zlib');
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('not a PDF');
  const src = bytes.toString('latin1');
  const parts: string[] = [];
  const stream = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = stream.exec(src)) !== null) {
    const raw = Buffer.from(m[1] ?? '', 'latin1');
    let text: string;
    try {
      text = inflateSync(raw).toString('latin1');
    } catch {
      text = raw.toString('latin1');
    }
    const literals = text.match(/\((?:\\.|[^\\)])*\)/g) ?? [];
    parts.push(literals.map((l) => l.slice(1, -1).replace(/\\(.)/g, '$1')).join(''));
  }
  return parts.join('\n');
}
