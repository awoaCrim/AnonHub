import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ADMIN = { username: "owner", password: "e2e-owner-password" } as const;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BOOT_TIMEOUT_MS = 90_000;

/** The model service the bot uses: the fake one by its address, or a real one by its settings. */
export interface ModelService {
  /** OpenAI Chat Completions base URL of a fake model. */
  readonly url: string;
  /** A real service: one entry of the model provider's `connections`, with exactly one chat model, and its API key. */
  readonly connection?: { readonly settings: Record<string, unknown> & { chatModels: ReadonlyArray<{ id: string }> }; readonly apiKey: string };
}

/**
 * What a scenario asks of the host, in host-neutral terms; the driver turns it into the host's `config/`.
 */
export interface HostOptions {
  readonly model: ModelService;
  /** Channels the bot may hear; anything else is denied. */
  readonly allowedChannels: ReadonlyArray<{ platform: string; channelId: string; isDirect?: boolean }>;
  /** QQ through NapCat (OneBot v11, NapCat dials in over WebSocket). */
  readonly qq?: { readonly account: string };
  /** The chat model takes pictures as input. */
  readonly vision?: boolean;
  /** Files to put in the state directory before the host starts (path relative to it; objects are written as JSON), mode 0600. */
  readonly files?: Readonly<Record<string, string | object>>;
  /** Main-model input size (tokens, at least 8000) at which the conversation history is summarized in the background. */
  readonly contextTriggerTokens?: number;
  /** The owner's credentials for the bot (Core's `secrets`), by name; their values go to the secrets file. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** Debug logging, for investigating a failing scenario. */
  readonly debug?: boolean;
  /** More of Core's own settings (`config/yesimbot.json`). */
  readonly core?: Readonly<Record<string, unknown>>;
  /** Extensions to turn on, by module ID, with their settings (`config/<module>.json`). */
  readonly modules?: Readonly<Record<string, Record<string, unknown>>>;
  /** The main bot's role card, a directory under `data/yesimbot/characters` (put there with `files`). */
  readonly characterCard?: string;
  /** The computer the workspace works on (Core's `workspace.computer.deviceId`); absent: the sandbox. */
  readonly computer?: string;
  /** WeChat through the agent-wechat daemon. */
  readonly wechat?: {
    readonly endpoint: string;
    readonly token: string;
    readonly account: string;
    readonly rooms?: readonly string[];
    readonly peers?: readonly string[];
  };
}

export interface Host {
  /** http://127.0.0.1:<port> */
  readonly url: string;
  readonly stateDir: string;
  /** The OneBot WebSocket URL NapCat dials, when QQ is on. */
  readonly onebotUrl?: string;
  readonly admin: { readonly username: string; readonly password: string };
  /** Process output so far, for failure messages. */
  output(): string;
  /** Stops the host as its container does (SIGTERM to the host alone) and starts it again on the same state directory. */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

/** Starts the host (`apps/server`) in a fresh state directory, the way its container does. */
export async function startHost(options: HostOptions): Promise<Host> {
  return startServerHost(options);
}

/** Polls `check` until it is true; the failure message carries `detail()`. */
export async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 20_000, detail: () => string = () => ""): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms\n${detail().slice(-4000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * `apps/server` with `config/` as production has it: one file per module, the API key and the OneBot path in
 * `config/secrets/`, the daemon's token in its own file.
 */
async function startServerHost(options: HostOptions): Promise<Host> {
  const stateDir = await mkdtemp(join(tmpdir(), "yesimbot-e2e-server-"));
  const port = await freePort();
  const onebotPath = `/onebot/${randomBytes(32).toString("hex")}`;
  await writeCredential(join(stateDir, "data/console-admin/credential.json"));
  // No default heartbeat: one due while a test runs would call the fake model.
  await writeFile(join(stateDir, "data/console-admin/default-heartbeat.json"), "{}");
  if (options.wechat) {
    await mkdir(join(stateDir, "data/agent-wechat"), { recursive: true, mode: 0o700 });
    await writeFile(join(stateDir, "data/agent-wechat/api-token"), options.wechat.token + "\n", { mode: 0o600 });
  }
  for (const [path, content] of Object.entries(options.files ?? {})) {
    await mkdir(dirname(join(stateDir, path)), { recursive: true, mode: 0o700 });
    await writeFile(join(stateDir, path), typeof content === "string" ? content : JSON.stringify(content, null, 2), { mode: 0o600 });
  }
  const { connection } = options.model;
  const chatModel = `fake:${connection?.settings.chatModels[0]!.id ?? "main"}`;
  const config = join(stateDir, "config");
  await mkdir(join(config, "secrets"), { recursive: true, mode: 0o700 });
  const files: Record<string, unknown> = {
    "app.json": { server: { host: "127.0.0.1", port }, ...(options.debug ? { log: { level: 3 } } : {}) },
    "yesimbot.json": {
      enabled: true,
      config: {
        allowedChannels: options.allowedChannels,
        ...options.core,
        chatModel,
        ...(options.vision ? { visionModel: chatModel } : {}),
        ...(options.contextTriggerTokens ? { session: { magicContext: { triggerTokens: options.contextTriggerTokens } } } : {}),
        ...(options.characterCard ? { characterCard: options.characterCard } : {}),
        ...(options.computer ? { workspace: { computer: { deviceId: options.computer } } } : {}),
        ...(options.secrets
          ? { secrets: Object.keys(options.secrets).map((name, index) => ({ name, note: "", value: { $secret: `/secrets/${index}/value` } })) }
          : {}),
      },
    },
    ...(options.secrets
      ? { "secrets/yesimbot.json": Object.fromEntries(Object.values(options.secrets).map((value, index) => [`/secrets/${index}/value`, value])) }
      : {}),
    "yesimbot-console.json": {
      enabled: true,
      config: {
        webui: { enabled: true },
        admin: { enabled: true, credentialFile: "data/console-admin/credential.json", sessionHours: 1 },
        napcat: { enabled: false },
        wechat: { enabled: !!options.wechat },
      },
    },
    "yesimbot-model-provider.json": {
      enabled: true,
      config: {
        connections: [
          {
            ...(connection?.settings ?? {
              type: "openai",
              baseURL: options.model.url,
              format: "chat",
              chatModels: [{ id: "main", toolCall: true, reasoning: false }],
            }),
            id: "fake",
            apiKey: { $secret: "/connections/0/apiKey" },
            embeddingModels: [],
          },
        ],
      },
    },
    "secrets/yesimbot-model-provider.json": { "/connections/0/apiKey": connection?.apiKey ?? "sk-e2e-not-a-real-key" },
    ...(options.qq
      ? {
          "adapter-onebot.json": { enabled: true, config: { selfId: options.qq.account, protocol: "ws-reverse", path: { $secret: "/path" } } },
          "secrets/adapter-onebot.json": { "/path": onebotPath },
        }
      : {}),
    ...(options.wechat
      ? {
          "adapter-wechat-bridge.json": {
            enabled: true,
            config: {
              endpoint: options.wechat.endpoint,
              tokenFile: "data/agent-wechat/api-token",
              account: options.wechat.account,
              allowedRooms: [...(options.wechat.rooms ?? [])],
              allowedPeers: [...(options.wechat.peers ?? [])],
            },
          },
        }
      : {}),
    ...Object.fromEntries(Object.entries(options.modules ?? {}).map(([id, config]) => [`${id}.json`, { enabled: true, config }])),
  };
  for (const [name, value] of Object.entries(files)) await writeFile(join(config, name), JSON.stringify(value, null, 2), { mode: 0o600 });
  const launch = () =>
    spawn(process.execPath, [join(REPO, "apps/server/dist/main.js"), "--state", stateDir], {
      cwd: stateDir,
      env: { ...process.env, YESIMBOT_NETWORK_FILE: join(stateDir, "data/network.json") },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
  return boot(launch, stateDir, `http://127.0.0.1:${port}`, options.qq ? `ws://127.0.0.1:${port}${onebotPath}` : undefined);
}

/** Waits until the console answers; a host that never does is stopped and its output reported. */
async function boot(launch: () => ChildProcess, stateDir: string, url: string, onebotUrl?: string): Promise<Host> {
  let output = "";
  let child!: ChildProcess;
  const start = async () => {
    child = launch();
    child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    await waitUntil(
      async () => (await fetch(`${url}/yesimbot/admin/session`).catch(() => undefined))?.ok === true,
      BOOT_TIMEOUT_MS,
      () => output,
    );
  };
  const host: Host = {
    url,
    stateDir,
    ...(onebotUrl ? { onebotUrl } : {}),
    admin: ADMIN,
    output: () => output,
    restart: async () => {
      await stopProcess(child, false);
      await start();
    },
    stop: async () => {
      await stopProcess(child);
      await rm(stateDir, { recursive: true, force: true });
    },
  };
  try {
    await start();
  } catch (error) {
    await host.stop();
    throw error;
  }
  return host;
}

async function writeCredential(path: string): Promise<void> {
  const salt = randomBytes(16);
  const hash = scryptSync(ADMIN.password, salt, 64);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ version: 1, username: ADMIN.username, salt: salt.toString("base64"), hash: hash.toString("base64") }), {
    mode: 0o600,
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** `group`: SIGTERM to everything the host started, at once; otherwise to the host alone, as its container stops it. */
async function stopProcess(child: ChildProcess, group = true): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    // Signal the whole group, so nothing the host started outlives it.
    if (group) process.kill(-child.pid!, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, 10_000);
  await exited;
  clearTimeout(timer);
}
