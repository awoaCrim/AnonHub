// Packs the client's browser extension and has the browser install it by policy, so the browser runs with no debugging
// flag and shows no debugging bar. Runs while the image is built, as root, under a display (packing starts the browser).
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [browser, source, target, policies] = process.argv.slice(2);
if (!browser || !source || !target || !policies) throw new Error("usage: install-extension.mjs <browser> <extension dir> <target dir> <policy dir>");
const updates = `file://${join(target, "updates.xml")}`;
const work = mkdtempSync(join(tmpdir(), "extension-"));
try {
  const unpacked = join(work, "anonhub");
  cpSync(source, unpacked, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(unpacked, "manifest.json"), "utf8"));
  // Without its own update address the browser looks for newer versions in the store.
  writeFileSync(join(unpacked, "manifest.json"), JSON.stringify({ ...manifest, update_url: updates }));
  execFileSync(browser, ["--no-sandbox", `--user-data-dir=${join(work, "profile")}`, `--pack-extension=${unpacked}`], { stdio: "ignore" });
  mkdirSync(target, { recursive: true });
  const id = extensionId(readFileSync(`${unpacked}.pem`, "utf8"));
  cpSync(`${unpacked}.crx`, join(target, "anonhub.crx"));
  writeFileSync(
    join(target, "updates.xml"),
    `<?xml version='1.0' encoding='UTF-8'?><gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'><app appid='${id}'><updatecheck codebase='file://${join(target, "anonhub.crx")}' version='${manifest.version}'/></app></gupdate>\n`,
  );
  mkdirSync(policies, { recursive: true });
  writeFileSync(
    join(policies, "anonhub.json"),
    JSON.stringify({ ExtensionSettings: { [id]: { installation_mode: "force_installed", update_url: updates } } }, null, 2) + "\n",
  );
  process.stdout.write(`${id}\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

/** An extension's ID is the start of its public key's SHA-256, written with the letters a to p. */
function extensionId(privateKey) {
  const der = createPublicKey(createPrivateKey(privateKey)).export({ type: "spki", format: "der" });
  return createHash("sha256")
    .update(der)
    .digest("hex")
    .slice(0, 32)
    .replace(/./g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}
