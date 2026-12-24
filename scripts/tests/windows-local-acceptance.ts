import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { DeviceCapability, DeviceInvocation } from "@yesimbot/contracts";

import { LocalDeviceTransport, LocalShellDriver, LocalFilesDriver, WindowsDesktopDriver } from "../../packages/device-client/src/index.js";

// Run only as an explicitly launched interactive Windows acceptance task, in an isolated directory.
/** What the drivers return, as far as this run reads it. */
interface DesktopView {
  snapshot: string;
  windows: Array<{ title: string; handle: number }>;
  controls: Array<{ ref: string; type: string; name: string }>;
}

const root = resolve(process.argv[2]!);
const id = randomUUID(),
  tenantId = randomUUID();
const conversation = { tenantId, botId: "acceptance", platform: "test", kind: "direct" as const, conversationId: "fixture" };
const shell = new LocalShellDriver(join(root, "workspace"), true);
const desktop = new WindowsDesktopDriver(join(root, "desktop-worker.ps1"));
const transport = await LocalDeviceTransport.open({
  directory: join(root, "ledgers", id),
  record: {
    tenantId,
    deviceId: id,
    name: "isolated acceptance",
    platform: "win32",
    createdAt: Date.now(),
    capabilities: ["workspace.files", "computer.shell", "computer.desktop"],
  },
  policy: { version: 1, direct: { enabled: true, tools: ["*"] }, group: { enabled: false, tools: [] }, actors: [] },
  drivers: [new LocalFilesDriver(join(root, "workspace")), shell, desktop],
});
const invoke = async <T>(capability: DeviceCapability, method: string, input: unknown): Promise<T> => {
  const invocation: DeviceInvocation = { operationId: randomUUID(), capability, method, input, conversation, actors: [], expiresAt: Date.now() + 45000 };
  const result = await transport.invoke(id, invocation);
  if (result.status !== "succeeded") throw new Error(JSON.stringify({ capability, method, result }));
  return result.output as T;
};
const report: Record<string, unknown> = { startedAt: new Date().toISOString(), session: process.env.SESSIONNAME };
let fixture: ReturnType<typeof spawn> | undefined;
try {
  await invoke("workspace.files", "write", { path: "acceptance.txt", data: Buffer.from("local tools share this file").toString("base64") });
  const command = await invoke<{ stdout: string; cwd: string; durationMs: number }>("computer.shell", "exec", {
    command: "Get-Content -Raw -LiteralPath acceptance.txt",
  });
  if (!command.stdout.includes("local tools share this file")) throw new Error("workspace_shell_mismatch");
  report.shell = { ok: true, cwdMatches: command.cwd === join(root, "workspace"), durationMs: command.durationMs };
  fixture = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-STA", "-File", join(root, "fixture.ps1")], {
    windowsHide: false,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let fixtureError = "";
  fixture.stderr?.on("data", (chunk) => {
    fixtureError += chunk.toString();
  });
  const until = Date.now() + 15000;
  let view: DesktopView | undefined, window: DesktopView["windows"][number] | undefined;
  while (Date.now() < until) {
    view = await invoke<DesktopView>("computer.desktop", "inspect", { limit: 2 });
    window = view.windows.find((w) => w.title === "YesImBot isolated acceptance");
    if (window) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!window) {
    report.nativeInspect = { windows: view?.windows, keys: Object.keys(view ?? {}), fixturePid: fixture.pid, fixtureExit: fixture.exitCode };
    throw new Error("fixture_window_missing: " + fixtureError.slice(0, 2000));
  }
  view = await invoke<DesktopView>("computer.desktop", "inspect", { window: window.handle });
  const input = view.controls.find((c) => c.type === "ControlType.Edit");
  if (!input) throw new Error("fixture_input_missing");
  await invoke("computer.desktop", "control", { snapshot: view.snapshot, ref: input.ref, action: "setValue", text: "native controls work" });
  view = await invoke<DesktopView>("computer.desktop", "inspect", { window: window.handle });
  const button = view.controls.find((c) => c.type === "ControlType.Button" && c.name === "Apply");
  if (!button) throw new Error("fixture_button_missing");
  await invoke("computer.desktop", "control", { snapshot: view.snapshot, ref: button.ref, action: "invoke" });
  view = await invoke<DesktopView>("computer.desktop", "inspect", { window: window.handle });
  if (!view.controls.some((c) => c.name === "native controls work")) throw new Error("native_result_not_observed");
  const screen = await invoke<{ width: number; height: number; data: string }>("computer.desktop", "execute", { actions: [] });
  report.desktop = {
    ok: true,
    controls: view.controls.length,
    width: screen.width,
    height: screen.height,
    screenshotBytes: Buffer.from(screen.data, "base64").length,
  };
  report.ok = true;
} catch (error) {
  report.ok = false;
  report.error = error instanceof Error ? error.message : String(error);
} finally {
  await transport.close();
  // Only the process created by this acceptance run, never existing user windows.
  if (fixture?.pid) spawn("taskkill.exe", ["/pid", String(fixture.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
  report.finishedAt = new Date().toISOString();
  await writeFile(join(root, "acceptance.json"), JSON.stringify(report, null, 2));
}
