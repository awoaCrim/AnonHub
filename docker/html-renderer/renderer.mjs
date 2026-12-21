import { chromium } from "playwright-core";

import { markdownDocument } from "./markdown.mjs";

export const LIMITS = Object.freeze({
  htmlBytes: 200_000,
  markdownBytes: 100_000,
  imageBytes: 5 * 1024 * 1024,
  /** Pictures a request may carry for its page, each up to `imageBytes`. */
  images: 2,
  minWidth: 480,
  maxWidth: 1440,
  maxHeight: 8000,
  timeoutMs: 20_000,
});
// This policy precedes all supplied markup. Additional policies can only restrict it.
const CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";

export class RenderError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.status = status;
  }
}

/** `{html}` (with the `images` it refers to) or `{markdown}`, and a width; Markdown becomes the themed page here. */
export function validateInput(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !["html", "markdown", "width", "height", "images"].includes(key))
  )
    throw new RenderError("invalid_input");
  if (input.images !== undefined && input.html === undefined) throw new RenderError("invalid_input");
  if ((input.html === undefined) === (input.markdown === undefined)) throw new RenderError("invalid_input");
  if (input.markdown !== undefined) {
    if (typeof input.markdown !== "string" || !input.markdown.trim() || Buffer.byteLength(input.markdown) > LIMITS.markdownBytes)
      throw new RenderError("invalid_markdown");
  } else if (typeof input.html !== "string" || !input.html.trim() || Buffer.byteLength(input.html) > LIMITS.htmlBytes) throw new RenderError("invalid_html");
  const width = input.width ?? (input.markdown === undefined ? 1000 : 800);
  if (!Number.isSafeInteger(width) || width < LIMITS.minWidth || width > LIMITS.maxWidth) throw new RenderError("invalid_width");
  // A fixed height makes the page a canvas of exactly that size (a picture drawn on); without it the content decides.
  if (input.height !== undefined && (!Number.isSafeInteger(input.height) || input.height < 1 || input.height > LIMITS.maxHeight))
    throw new RenderError("invalid_height");
  return {
    html: input.markdown === undefined ? attachPictures(input.html, input.images) : markdownDocument(input.markdown),
    width,
    ...(input.height === undefined ? {} : { height: input.height }),
  };
}

export async function launchBrowser(executablePath = process.env.CHROMIUM_PATH || "/usr/bin/chromium") {
  return chromium.launch({
    executablePath,
    headless: true,
    // The unprivileged, network-less container is the OS isolation boundary.
    // Do not grant it the additional capabilities required by Chromium's sandbox.
    chromiumSandbox: false,
    args: [
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-extensions",
      "--disable-sync",
      "--no-first-run",
      "--disable-dev-shm-usage",
    ],
    timeout: LIMITS.timeoutMs,
  });
}

/** One fresh context per request, for a validated document; never navigate to supplied URLs. */
export async function preparePage(browser, { html, width, height: fixed }) {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    serviceWorkers: "block",
    acceptDownloads: false,
    permissions: [],
    viewport: { width, height: fixed ?? 600 },
    deviceScaleFactor: 1,
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  try {
    // Covers HTTP, local services, file URLs, redirects and child-frame requests.
    // Data URLs are handled inside the renderer and allowed only for images/fonts by CSP.
    await context.route("**/*", (route) => route.abort("blockedbyclient"));
    const page = await context.newPage();
    page.setDefaultTimeout(LIMITS.timeoutMs);
    page.on("dialog", (dialog) => dialog.dismiss().catch((error) => console.error("renderer dialog could not be dismissed:", error)));
    await page.setContent(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">${html}`, {
      waitUntil: "load",
      timeout: LIMITS.timeoutMs,
    });
    await page.evaluate(() => document.fonts.ready);
    if (fixed !== undefined) return { context, page, width, height: fixed };
    const height = await page.evaluate(() =>
      Math.ceil(
        Math.max(
          document.body?.scrollHeight ?? 0,
          document.documentElement.scrollHeight,
          document.body?.offsetHeight ?? 0,
          document.documentElement.offsetHeight,
          document.body?.clientHeight ?? 0,
          document.documentElement.clientHeight,
        ),
      ),
    );
    if (height > LIMITS.maxHeight) throw new RenderError("document_too_tall");
    return { context, page, width, height: Math.max(1, height) };
  } catch (error) {
    await context.close().catch((closeError) => console.error("renderer context could not be closed:", closeError));
    throw error;
  }
}

/** Renders `{html}` or `{markdown}` input. */
export function render(browser, input) {
  return draw(browser, validateInput(input));
}

/** The PNG of a validated document. */
export async function draw(browser, document) {
  const { context, page, width, height } = await preparePage(browser, document);
  try {
    // Full-page capture honors the bounded document clip beyond the initial
    // viewport without changing CSS viewport units or responsive layout.
    const bytes = await page.screenshot({
      type: "png",
      fullPage: true,
      clip: { x: 0, y: 0, width, height },
      animations: "disabled",
      timeout: LIMITS.timeoutMs,
    });
    if (bytes.byteLength > LIMITS.imageBytes) throw new RenderError("image_too_large");
    return bytes;
  } finally {
    await context.close().catch((error) => console.error("renderer context could not be closed:", error));
  }
}

/** The picture type of base64 bytes a request carries, by their signature. */
function pictureType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a") return "image/gif";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
}

/**
 * The pictures an HTML page refers to as `attachment:N` (N their index), each checked and made a data URL. They travel
 * beside the page, so a screenshot to draw on does not count against the page's own size.
 */
function attachPictures(html, images) {
  if (images === undefined) return html;
  if (!Array.isArray(images) || !images.length || images.length > LIMITS.images) throw new RenderError("invalid_images");
  const urls = images.map((image) => {
    if (typeof image !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image) || image.length > Math.ceil(LIMITS.imageBytes / 3) * 4)
      throw new RenderError("invalid_images");
    const bytes = Buffer.from(image, "base64");
    const type = pictureType(bytes);
    if (!type || bytes.byteLength > LIMITS.imageBytes) throw new RenderError("invalid_images");
    return `data:${type};base64,${image}`;
  });
  return html.replace(/attachment:(\d+)/g, (token, index) => urls[Number(index)] ?? token);
}
