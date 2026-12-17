import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EphemeralImageProjectionStore, type AgentToolExecuteContext } from "@yesimbot/agent-runtime";
import type { DeviceInvocation } from "@yesimbot/contracts";
import { OperationStore } from "@yesimbot/device-store";
import type { ChannelContext } from "koishi-plugin-yesimbot";
import { afterEach, expect, it, vi } from "vitest";

import { ComputerActivity } from "../../../core/src/computer-activity.js";
import type { DeviceDriver } from "../../../packages/device-client/src/driver.js";
import { DeviceExecutor } from "../../../packages/device-client/src/executor.js";
import { createWorkspaceComputerTools } from "../src/computer.js";

const tenantId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const scope: ChannelContext = { type: "direct", platform: "onebot", selfId: "bot", channelId: "private:owner", userId: "owner" };
const roots: string[] = [];
const executors: DeviceExecutor[] = [];
afterEach(async () => {
  for (const executor of executors.splice(0)) await executor.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function fixture(methods: DeviceDriver["methods"]) {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-desktop-backends-"));
  roots.push(root);
  const executor = new DeviceExecutor({ tenantId, deviceId }, [{ capability: "computer.desktop", methods }], await OperationStore.open(root));
  executors.push(executor);
  const invoke = vi.fn(async (_device: string, input: Omit<DeviceInvocation, "conversation"> & { scope: ChannelContext; holder?: string }) => {
    const { scope: origin, holder: _holder, ...request } = input;
    return executor.execute({
      ...request,
      conversation: {
        tenantId,
        botId: origin.selfId!,
        platform: origin.platform,
        kind: origin.type === "direct" ? "direct" : "group",
        conversationId: origin.channelId,
      },
    });
  });
  const devices = { invoke, activity: new ComputerActivity() } as never;
  const execution = (id: string) => ({ runtime: { id: "runtime" }, turnId: "turn", toolCallId: id, messages: [] }) as AgentToolExecuteContext;
  return { devices, invoke, execution };
}

const screenshot = () => ({ status: "succeeded" as const, output: { data: "AQID", mediaType: "image/png" } });

it("runs a device method in direct chats and groups alike; a method the driver lacks is method_unavailable", async () => {
  const ui = vi.fn(async () => screenshot());
  const f = await fixture({ ui: { execute: ui } });
  const tools = createWorkspaceComputerTools(f.devices, scope, { deviceId }, new EphemeralImageProjectionStore(), () => true);
  expect(tools.map((tool) => tool.name)).not.toContain("computer_desktop");
  const accessible = tools.find((tool) => tool.name === "computer_ui")!;
  expect(await accessible.execute({ tool: "screenshot" }, f.execution("ui"))).toMatchObject({ status: "succeeded" });
  const groupScope = { type: "guild" as const, platform: "onebot", selfId: "bot", channelId: "room", guildId: "room" };
  const group = createWorkspaceComputerTools(f.devices, groupScope, { deviceId }, new EphemeralImageProjectionStore(), () => true);
  expect(await group.find((tool) => tool.name === "computer_ui")!.execute({ tool: "screenshot" }, f.execution("group"))).toMatchObject({ status: "succeeded" });
  expect(ui).toHaveBeenCalledTimes(2);
  const none = await fixture({});
  const missing = createWorkspaceComputerTools(none.devices, scope, { deviceId }, new EphemeralImageProjectionStore(), () => true);
  expect(await missing.find((tool) => tool.name === "computer_ui")!.execute({ tool: "screenshot" }, none.execution("none"))).toMatchObject({
    status: "rejected",
    code: "method_unavailable",
  });
});
