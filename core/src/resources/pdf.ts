import { extractText } from "unpdf";

/** Whether the bytes are a PDF document. */
export function isPdf(bytes: Uint8Array): boolean {
  return bytes.byteLength > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

/** The text layer of a PDF, pages joined; empty for a scan without one. Throws when the document cannot be read. */
export async function pdfText(bytes: Uint8Array): Promise<{ pages: number; text: string }> {
  // pdf.js takes over the buffer it is given.
  const { totalPages, text } = await extractText(new Uint8Array(bytes), { mergePages: true });
  return { pages: totalPages, text: text.trim() };
}
