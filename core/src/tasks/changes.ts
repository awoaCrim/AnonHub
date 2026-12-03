/** How the runtime's own lists start in a result; each line under a heading is one call. */
export const CALLS_HEADING = "停止前代理一共调用了 ";
export const CHANGES_HEADING = "执行过的改动（不是只读的命令和文件写入，共 ";

/** A list the runtime added to a result, as a file of its own. */
export interface ResultList {
  readonly name: string;
  readonly text: string;
}

const LISTS = [
  { name: "最后的调用.txt", pattern: new RegExp(`\\n(${CALLS_HEADING}[^\\n]*(?:\\n\\d+\\. [^\\n]*)*)`) },
  { name: "执行过的改动.txt", pattern: new RegExp(`\\n(${CHANGES_HEADING}[^\\n]*(?:\\n- [^\\n]*)*)`) },
];

/** A result without the runtime's lists, and those: the console shows them apart from what the worker wrote. */
export function splitLists(result: string): { text: string; lists?: ResultList[] } {
  let text = result;
  const lists: ResultList[] = [];
  for (const { name, pattern } of LISTS) {
    const list = pattern.exec(text)?.[1];
    if (!list) continue;
    text = text.replace(`\n${list}`, () => "");
    lists.push({ name, text: list });
  }
  return lists.length ? { text, lists } : { text };
}
