import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { x as untar } from "tar";

const VERSION = "1.2.0";
const TARBALL = `https://registry.npmjs.org/agent-desktop/-/agent-desktop-${VERSION}.tgz`;
const INTEGRITY = "sha512-sp8hHs8JfnuZe8ZQwiKZrqSOlu26SSeZXkjDog4KsU31L09G3uZJa8pITGN2vORif9uuh0iOSJHD146CEyTqag==";

export const AGENT_DESKTOP_NOTICE = `\nagent-desktop@${VERSION} (Apache-2.0) https://github.com/vercel-labs/agent-desktop\n`;

/** Fetches the pinned agent-desktop tarball from npm when no local copy is given. */
export async function downloadAgentDesktop(directory) {
  const response = await fetch(TARBALL, { redirect: "error", signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error("desktop_driver_download_failed");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 256 * 1024 * 1024) throw new Error("desktop_driver_download_too_large");
  const tarball = join(directory, "agent-desktop.tgz");
  await writeFile(tarball, bytes);
  return tarball;
}

/**
 * Writes the listed agent-desktop binaries into `output`: the tarball is checked against the pinned registry digest,
 * and each binary against the SHA-256 it carries. `files` are `[name]` or `[name, target]` pairs.
 */
export async function extractAgentDesktop(tarball, output, files) {
  const bytes = await readFile(tarball);
  if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== INTEGRITY)
    throw new Error(`agent-desktop tarball does not match agent-desktop@${VERSION}`);
  const work = await mkdtemp(join(tmpdir(), "agent-desktop-"));
  try {
    // In Node, not the system's tar: GNU tar (Git for Windows) reads `C:\…` paths as a remote host.
    await untar({ file: tarball, cwd: work });
    for (const [name, target = name] of files) {
      const data = await readFile(join(work, "package/bin", name));
      const expected = (await readFile(join(work, "package/bin", name + ".sha256"), "utf8")).trim().split(/\s+/)[0];
      if (createHash("sha256").update(data).digest("hex") !== expected) throw new Error(`agent-desktop checksum mismatch: ${name}`);
      await writeFile(join(output, target), data, { mode: 0o755 });
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
