import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";

import type { AgentTool } from "@yesimbot/agent-runtime";
import { uuid, type DeviceView } from "@yesimbot/contracts";
import { errorFields, logger, readJson, systemClock, writeFileAtomic, type Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { Devices, WorkspaceComputerSwitch, WorkspaceSwitchControl } from "../devices.js";
import type { WorkspaceComputerConfig } from "./types.js";

const SWITCH_COMPUTER_SCHEMA = z.strictObject({ deviceId: z.string().describe("要切换到的电脑 ID，取自不填参数时列出的结果").optional() });

const SWITCH = z.object({ deviceId: uuid, switchedAt: z.number().finite() });

const RECORD_FILE = z.object({ version: z.literal(2), basis: z.string(), bots: z.record(z.string(), SWITCH) });

const log = logger("yesimbot.workspace");

/** The key of the main bot's switch; a 普通 bot's is its name. */
const MAIN_BOT = "";

/**
 * The computers the bots switched to themselves, one per bot: the main bot's applies to every conversation it speaks
 * in, a 普通 bot's to its own work. Each is read at call time, so a switch takes effect without replacing any runtime.
 * They survive restarts and are dropped once the owner's setting changes or the owner chooses in the console.
 */
export class ComputerSwitchStore implements WorkspaceSwitchControl {
  private bots: Record<string, WorkspaceComputerSwitch> = {};
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly basis: string,
    private readonly clock: Clock = systemClock(),
  ) {}

  async load(): Promise<void> {
    let value: z.infer<typeof RECORD_FILE> | null | undefined;
    try {
      value = await readJson(this.file, RECORD_FILE);
    } catch (error) {
      // Unreadable or in another format: the owner's choice wins, as for a stale record.
      log.warn("workspace.computer_switch_unreadable", { file: this.file, ...errorFields(error) });
      value = null;
    }
    if (value === undefined) return;
    if (value && value.basis === this.basis) this.bots = value.bots;
    else await rm(this.file, { force: true });
  }

  /** The bot's own switch in force: the main bot's when `bot` is absent. */
  current(bot = MAIN_BOT): WorkspaceComputerSwitch | undefined {
    const record = this.bots[bot];
    return record && { ...record };
  }

  switchTo(deviceId: string, bot = MAIN_BOT): Promise<void> {
    const record = { deviceId: uuid.parse(deviceId), switchedAt: this.clock.now() };
    return this.save({ ...this.bots, [bot]: record });
  }

  /** Drops one bot's switch; without `bot`, every bot's (the owner chose in the console). */
  clear(bot?: string): Promise<void> {
    if (bot === undefined) return this.save({});
    const { [bot]: _dropped, ...rest } = this.bots;
    return this.save(rest);
  }

  private save(bots: Record<string, WorkspaceComputerSwitch>): Promise<void> {
    const write = async () => {
      if (!Object.keys(bots).length) await rm(this.file, { force: true });
      else {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFileAtomic(this.file, JSON.stringify({ version: 2, basis: this.basis, bots }) + "\n");
      }
      this.bots = bots;
    };
    const next = this.writes.then(write, write);
    this.writes = next.catch(() => {});
    return next;
  }
}

/** The owner's computer setting, in a stable form. */
export function computerSelectionBasis(config: WorkspaceComputerConfig | undefined): string {
  return JSON.stringify([config?.deviceId ?? ""]);
}

/**
 * Lists the paired computers and switches the one the whole bot uses. `current` is the computer this
 * conversation uses now; `configured` is the owner's choice for it. Switching back to the owner's choice
 * drops the switch instead of recording it.
 */
export function createComputerSwitchTool(
  devices: Devices,
  store: ComputerSwitchStore,
  current: () => string | undefined,
  configured: () => string | undefined,
  bot?: string,
): AgentTool {
  return {
    name: "computer_switch",
    description:
      "查看已接入的电脑（云端沙箱也在其中，只有文件和命令），或把你当前使用的电脑换成另一台。不填 deviceId 只列出电脑、是否在线和当前用的是哪台。只在确有需要时切换：对方点名要用某台电脑，或当前电脑离线、缺少要用的能力。切换只对你自己生效，你在所有对话里都立即改用那台，其他 bot 不受影响；工作区文件也跟着换到那台电脑，原电脑上的文件不会自动过去。主人在电脑页重新选择会覆盖这次切换。切换后告诉对方换到了哪台。",
    inputSchema: SWITCH_COMPUTER_SCHEMA,
    execute: async (input) => {
      const computers = (await devices.list()).filter(isComputer);
      const using = current();
      const describe = (device: DeviceView) => ({ deviceId: device.deviceId, name: device.name, platform: device.platform, online: device.online });
      if (!input.deviceId)
        return {
          status: "succeeded",
          ...(store.current(bot)?.deviceId === using ? { switchedByBot: true } : {}),
          computers: computers.map((device) => ({
            ...describe(device),
            abilities: device.capabilities.map((capability) => capability.replace(/^(computer|workspace)\./, "")).join(","),
            ...(device.deviceId === using ? { current: true } : {}),
            ...(device.deviceId === configured() ? { ownerDefault: true } : {}),
          })),
        };
      const target = computers.find((device) => device.deviceId === input.deviceId);
      if (!target) return { status: "rejected", code: "unknown_computer", message: "没有这台已接入的电脑。先不填参数列出可用的电脑。" };
      if (!target.online) return { status: "rejected", code: "computer_offline", message: `${target.name} 当前离线，没有切换。` };
      const previous = computers.find((device) => device.deviceId === using);
      if (target.deviceId === using) return { status: "succeeded", changed: false, current: describe(target), message: `已经在用 ${target.name}。` };
      if (target.deviceId === configured()) await store.clear(bot);
      else await store.switchTo(target.deviceId, bot);
      return {
        status: "succeeded",
        changed: true,
        from: previous ? describe(previous) : using,
        current: describe(target),
        message: `你现在改用 ${target.name}。工作区文件也在这台电脑上，原电脑上的文件不会自动过去。`,
      };
    },
  };
}

/** A paired computer the bot can work on (a platform-only bridge is not one). */
function isComputer(device: DeviceView): boolean {
  return !device.revokedAt && device.capabilities.some((capability) => capability.startsWith("computer.") || capability === "workspace.files");
}
