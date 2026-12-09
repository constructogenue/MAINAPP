/**
 * The files the document vault takes, one list for both sides (O-10): the vault checks the bytes it stored against it, and
 * the upload form checks the chosen file in the browser before a byte is sent, so a refusal is said in plain words there
 * rather than after the upload, in the vault's.
 *
 * An allowlist, never a denylist: the legacy took anything and served it from a public directory, so an uploaded `.html`
 * became a page on the product's own origin. Every type here has a signature, the leading bytes each file of it begins
 * with, and a file declared as one type and carrying another's bytes (an executable named `.pdf`) is refused. The vault
 * serves a file only as a download (`documentDownload`), never rendered on the product's origin.
 *
 * The drawing and Office types are a contractor's working files: the plans in DWG, the bill of quantities in XLSX, the
 * agreement in DOCX. An OOXML file is a ZIP archive, so its signature is the ZIP local-file header; what Excel or Word does
 * with one that is not a workbook or a document is what it does with any download.
 */

export interface VaultFileType {
  /** The media type the file is declared and stored as. */
  readonly contentType: string;
  /** The extensions a file of this type is named with, lower case, without the dot. */
  readonly extensions: readonly string[];
  /** The type as a person names it, with its article: "This file is not a PDF." */
  readonly named: string;
  /** Whether these leading bytes are this type's (at most `VAULT_SIGNATURE_BYTES` of them are read). */
  readonly signature: (head: Uint8Array) => boolean;
}

/** How many leading bytes a signature needs. */
export const VAULT_SIGNATURE_BYTES = 12;

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((byte, i) => bytes[i] === byte);
}

const isDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 0x30 && byte <= 0x39;

/** `PK\x03\x04`: a ZIP archive's local-file header, which every OOXML file begins with. */
const ZIP = [0x50, 0x4b, 0x03, 0x04];

export const VAULT_FILE_TYPES: readonly VaultFileType[] = [
  // %PDF-
  { contentType: 'application/pdf', extensions: ['pdf'], named: 'a PDF', signature: (b) => startsWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d]) },
  {
    contentType: 'image/png',
    extensions: ['png'],
    named: 'a PNG image',
    signature: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
  { contentType: 'image/jpeg', extensions: ['jpg', 'jpeg'], named: 'a JPEG image', signature: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  // RIFF....WEBP
  {
    contentType: 'image/webp',
    extensions: ['webp'],
    named: 'a WebP image',
    signature: (b) => startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b.subarray(8), [0x57, 0x45, 0x42, 0x50]),
  },
  // AC10nn: every AutoCAD drawing since R13 (AC1012) names its version in its first six bytes
  {
    contentType: 'image/vnd.dwg',
    extensions: ['dwg'],
    named: 'a DWG drawing',
    signature: (b) => startsWith(b, [0x41, 0x43, 0x31, 0x30]) && isDigit(b[4]) && isDigit(b[5]),
  },
  {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extensions: ['xlsx'],
    named: 'an XLSX workbook',
    signature: (b) => startsWith(b, ZIP),
  },
  {
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extensions: ['docx'],
    named: 'a DOCX document',
    signature: (b) => startsWith(b, ZIP),
  },
];

/** The type a file is declared as, if the vault takes it. */
export function vaultFileType(contentType: string): VaultFileType | undefined {
  return VAULT_FILE_TYPES.find((t) => t.contentType === contentType);
}

/** A file name's extension, lower case, without the dot; empty when it has none. */
export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 || dot === fileName.length - 1 ? '' : fileName.slice(dot + 1).toLowerCase();
}

/**
 * The type a chosen file is taken as: what the browser declared, when the vault takes it; otherwise what its extension
 * names, since a browser declares a drawing as anything from `image/vnd.dwg` to nothing at all. `undefined`: refused.
 */
export function vaultFileTypeFor(fileName: string, declared: string): VaultFileType | undefined {
  const byDeclared = vaultFileType(declared);
  if (byDeclared !== undefined) return byDeclared;
  const extension = extensionOf(fileName);
  return VAULT_FILE_TYPES.find((t) => t.extensions.includes(extension));
}

/** What the vault takes, in a sentence a person reads. */
export const VAULT_TAKES = 'The vault takes PDF, PNG, JPEG, WebP, DWG, XLSX and DOCX files.';

/**
 * The refusal of a type the vault does not take, naming it by its extension where that names a kind it does not take: a
 * caller that declared `text/html` for `report.pdf` is not told that PDF files are refused.
 */
export function notTakenSentence(fileName: string): string {
  const extension = extensionOf(fileName);
  const taken = VAULT_FILE_TYPES.some((t) => t.extensions.includes(extension));
  return `${extension === '' || taken ? 'Files of this kind are' : `${extension.toUpperCase()} files are`} not accepted. ${VAULT_TAKES}`;
}

/** The refusal of a file whose bytes are not the type it was declared as. */
export function notThisTypeSentence(type: VaultFileType): string {
  return `This file is not ${type.named}.`;
}

/** The file picker's `accept`: every extension and media type the vault takes. */
export const VAULT_ACCEPT = VAULT_FILE_TYPES.flatMap((t) => [...t.extensions.map((e) => `.${e}`), t.contentType]).join(',');
