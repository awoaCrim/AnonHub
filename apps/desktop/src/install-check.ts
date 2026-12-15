import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** The list of installed files, beside them in the app's resources. */
export const INSTALL_LIST = "install-files.json";
/** The runtime archive, whose size is checked too: an installer stopped while writing it leaves it cut short. */
const ARCHIVE = "runtime.asar";

interface InstallList {
  /** Paths under the resources: the archive, the files unpacked beside it, the desktop driver. */
  readonly files: readonly string[];
  readonly archiveSize: number;
}

/**
 * The installed files that are missing (or the archive cut short), against the list the package was built with; the
 * list itself when it is gone. An update interrupted half way leaves files out, and the bot or this computer then fails
 * without a clear reason. `stat` must see real files: Electron's own `fs` answers for an archive's unpacked entries
 * from the archive and calls the archive a folder.
 */
export async function missingFiles(resources: string, stat: (path: string) => Promise<{ size: number }>): Promise<string[]> {
  let list: InstallList;
  try {
    list = JSON.parse(await readFile(join(resources, INSTALL_LIST), "utf8")) as InstallList;
  } catch {
    return [INSTALL_LIST];
  }
  const found = await Promise.all(
    list.files.map((file) =>
      stat(join(resources, file)).then(
        (stats) => file !== ARCHIVE || stats.size === list.archiveSize,
        () => false,
      ),
    ),
  );
  return list.files.filter((_, index) => !found[index]);
}
