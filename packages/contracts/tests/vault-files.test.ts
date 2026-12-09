import { describe, expect, it } from 'vitest';
import { VAULT_ACCEPT, extensionOf, notTakenSentence, notThisTypeSentence, vaultFileType, vaultFileTypeFor } from '../src/index.js';

describe("the vault's file types, one list for the vault and the upload form (O-10)", () => {
  it('takes a file by what the browser declared, or else by its extension', () => {
    expect(vaultFileTypeFor('plan-L2.dwg', 'image/vnd.dwg')?.contentType).toBe('image/vnd.dwg');
    // a browser declares a drawing as nothing at all, or as a type of its own
    expect(vaultFileTypeFor('plan-L2.DWG', '')?.contentType).toBe('image/vnd.dwg');
    expect(vaultFileTypeFor('plan-L2.dwg', 'application/acad')?.contentType).toBe('image/vnd.dwg');
    expect(vaultFileTypeFor('BOQ.xlsx', 'application/octet-stream')?.contentType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    // what the browser declared wins: an executable named .pdf is a PDF that the signature then refuses
    expect(vaultFileTypeFor('invoice.pdf', 'application/pdf')?.contentType).toBe('application/pdf');
  });

  it('refuses a kind it does not take', () => {
    expect(vaultFileTypeFor('setup.exe', 'application/x-msdownload')).toBeUndefined();
    expect(vaultFileTypeFor('rates.csv', 'text/csv')).toBeUndefined();
    expect(vaultFileTypeFor('README', '')).toBeUndefined();
  });

  it('says so in plain words', () => {
    expect(notTakenSentence('setup.exe')).toBe('EXE files are not accepted. The vault takes PDF, PNG, JPEG, WebP, DWG, XLSX and DOCX files.');
    expect(notTakenSentence('README')).toBe('Files of this kind are not accepted. The vault takes PDF, PNG, JPEG, WebP, DWG, XLSX and DOCX files.');
    // a name that says a kind the vault takes, declared as one it does not: never "PDF files are not accepted"
    expect(notTakenSentence('report.pdf')).toBe('Files of this kind are not accepted. The vault takes PDF, PNG, JPEG, WebP, DWG, XLSX and DOCX files.');
    const pdf = vaultFileType('application/pdf');
    if (pdf === undefined) throw new Error('the vault takes PDFs');
    expect(notThisTypeSentence(pdf)).toBe('This file is not a PDF.');
  });

  it('knows each type by its first bytes', () => {
    const head = (...b: number[]): Uint8Array => new Uint8Array([...b, ...new Array<number>(12).fill(0)]);
    const ascii = (text: string): Uint8Array => head(...[...text].map((ch) => ch.charCodeAt(0)));
    const is = (contentType: string, bytes: Uint8Array): boolean => vaultFileType(contentType)?.signature(bytes) === true;
    expect(is('application/pdf', ascii('%PDF-1.7'))).toBe(true);
    expect(is('image/vnd.dwg', ascii('AC1027'))).toBe(true);
    expect(is('image/vnd.dwg', ascii('AC10XY'))).toBe(false);
    expect(is('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', head(0x50, 0x4b, 0x03, 0x04))).toBe(true);
    expect(is('application/vnd.openxmlformats-officedocument.wordprocessingml.document', head(0x4d, 0x5a, 0x90, 0x00))).toBe(false);
    expect(is('application/pdf', head(0x4d, 0x5a, 0x90, 0x00))).toBe(false);
  });

  it('reads an extension however the name is written', () => {
    expect(extensionOf('Agreement, signed.DOCX')).toBe('docx');
    expect(extensionOf('.env')).toBe('');
    expect(extensionOf('trailing.')).toBe('');
  });

  it('offers the picker every extension and type it takes', () => {
    for (const piece of ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.dwg', '.xlsx', '.docx', 'application/pdf', 'image/vnd.dwg']) {
      expect(VAULT_ACCEPT.split(',')).toContain(piece);
    }
  });
});
