/** The smallest bytes a PDF signature check accepts, and a name to tell them apart. */
export const pdfBytes = (label: string): Uint8Array => new TextEncoder().encode(`%PDF-1.7
% ${label}
%%EOF
`);
