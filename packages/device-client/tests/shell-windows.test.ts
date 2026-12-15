import { expect, it } from "vitest";

import { plainClixml, windowsShell } from "../src/drivers/shell.js";

it("runs Windows commands in PowerShell 7 when it is installed, on the path or in its own folder", () => {
  const onPath = "C:\\Tools\\pwsh\\pwsh.exe";
  expect(windowsShell({ Path: "C:\\Windows\\system32;C:\\Tools\\pwsh" }, (file) => file === onPath)).toBe(onPath);
  const installed = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  expect(windowsShell({ Path: "C:\\Windows\\system32", ProgramFiles: "C:\\Program Files" }, (file) => file === installed)).toBe(installed);
  // Not installed: the Windows PowerShell every Windows has.
  expect(windowsShell({ Path: "C:\\Windows\\system32" }, () => false)).toBe("powershell.exe");
});

it("shows the errors a nested PowerShell wrote as CLIXML as their plain text", () => {
  const clixml =
    '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
    '<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN></Obj>' +
    '<S S="Error">所在位置 行:1 字符: 221_x000D__x000A_</S>' +
    '<S S="Error">+ ... (&apos;RGB&apos;); c=im.crop((380,150,900,330)) &amp;&amp; x &lt; 3_x000D__x000A_</S></Objs>';
  expect(plainClixml(`before\n${clixml}`)).toBe("before\n所在位置 行:1 字符: 221\r\n+ ... ('RGB'); c=im.crop((380,150,900,330)) && x < 3\r\n");
  // Plain errors are left as they are.
  expect(plainClixml("python: can't open file")).toBe("python: can't open file");
});
