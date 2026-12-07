import { expect, it } from "vitest";

import { isPdf, pdfText } from "../src/resources/pdf.js";

function pdf(text: string): Uint8Array {
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  return new TextEncoder().encode(
    [
      "%PDF-1.4",
      "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
      "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
      "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj",
      `4 0 obj<</Length ${stream.length}>>stream`,
      stream,
      "endstream endobj",
      "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj",
      "trailer<</Root 1 0 R>>",
      "%%EOF",
    ].join("\n"),
  );
}

it("reads the text layer of a PDF", async () => {
  const bytes = pdf("Invoice total 42 due 2026-12-31");
  expect(isPdf(bytes)).toBe(true);
  expect(isPdf(new TextEncoder().encode("plain text"))).toBe(false);
  expect(await pdfText(bytes)).toEqual({ pages: 1, text: "Invoice total 42 due 2026-12-31" });
});
