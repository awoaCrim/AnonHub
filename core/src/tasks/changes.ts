/** How the list of changes starts in a result, and the whole list: its heading and one line for each change. */
export const CHANGES_HEADING = "执行过的改动（不是只读的命令和文件写入，共 ";
const CHANGES_LIST = new RegExp(`\\n(${CHANGES_HEADING}[^\\n]*(?:\\n- [^\\n]*)*)`);

/** A result without its list of changes, and that list: the console shows it apart from what the worker wrote. */
export function splitChanges(result: string): { text: string; changes?: string } {
  const changes = CHANGES_LIST.exec(result)?.[1];
  return changes ? { text: result.replace(`\n${changes}`, () => ""), changes } : { text: result };
}
