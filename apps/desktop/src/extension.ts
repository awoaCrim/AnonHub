import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The extension's files in the app (`build.mjs`), inside its archive, where a browser cannot read them. */
const SHIPPED = join(__dirname, "extension");
/** What the browser compares to see an update; written last, when the other files are already the new ones. */
const MANIFEST = "manifest.json";

/** Where the browser loads the extension from: the same folder for good, so an app update reaches it there. */
export const extensionFolder = (root: string) => join(root, "AnonHub-extension");

/** Puts this version's extension there; the browser takes a changed one when it next connects (`extension/background.js`). */
export async function placeExtension(root: string, shipped = SHIPPED): Promise<void> {
  const folder = extensionFolder(root);
  await mkdir(folder, { recursive: true });
  const files = (await readdir(shipped)).filter((name) => name !== MANIFEST);
  for (const name of [...files, MANIFEST]) await writeFile(join(folder, name), await readFile(join(shipped, name)));
}
