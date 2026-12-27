import type { AgentPlugin, AgentTool } from "@yesimbot/agent-runtime";

/** What a name may be: what the model writes inside `{{secret:…}}`. */
export const SECRET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Tools that keep what they are given for a later run: they store the references, which that run's own calls turn into values. */
const KEEPS_REFERENCES = new Set(["schedule_create", "schedule_update"]);

const REFERENCE = /\{\{secret:([^{}\s]*)\}\}/g;

/** A credential the owner keeps for the bot: the model only ever sees `{{secret:<name>}}`. */
export interface VaultSecret {
  readonly name: string;
  readonly note: string;
  readonly value: string;
}

/**
 * The owner's credentials in every tool call and none in the model's context. A tool's arguments may name a secret as
 * `{{secret:<name>}}`, which becomes its value only for the tool itself, inside every hook and journal; whatever the
 * tool returns has each value turned back into its reference. A tool that speaks in the conversation (`send_message`)
 * is given references as they are, so no value is ever said there; one that stores its arguments (a schedule) too.
 */
export function createSecretsPlugin(secrets: readonly VaultSecret[]): AgentPlugin {
  return {
    name: "core.secrets",
    enforce: "post",
    ...(secrets.length
      ? {
          appendSystemPrompt: () =>
            [
              "## 密钥",
              "需要凭据（令牌、密码、API Key）时，在工具参数里写 {{secret:名称}}：工具执行时换成真实值，工具结果里出现的真实值会换回这个写法。不要在消息里写出或向人索要这些值；需要新的凭据时请主人在控制台的「设置 › 密钥」里添加。",
              ...secrets.map((secret) => `- ${secret.name}${secret.note ? `：${secret.note}` : ""}`),
            ].join("\n"),
        }
      : {}),
    extendTools: (tools) =>
      tools.map((tool) => (tool.capability?.executionKind === "communication" || KEEPS_REFERENCES.has(tool.name) ? tool : withSecrets(tool, secrets))),
  };
}

/** `value` with every secret's value turned back into its reference, in every string of plain objects and arrays. */
export function conceal<T>(value: T, secrets: readonly VaultSecret[]): T {
  if (!secrets.length) return value;
  // The longest first, so a value that contains another is not split by it.
  const ordered = [...secrets].filter((secret) => secret.value).sort((a, b) => b.value.length - a.value.length);
  return mapStrings(value, (text) => ordered.reduce((current, secret) => current.split(secret.value).join(`{{secret:${secret.name}}}`), text));
}

/** `text` with every reference to a secret there is turned into its value. */
export function reveal(text: string, secrets: readonly VaultSecret[], unknown?: Set<string>): string {
  return text.replace(REFERENCE, (reference, name: string) => {
    const secret = secrets.find((item) => item.name === name);
    if (!secret) unknown?.add(name);
    return secret?.value ?? reference;
  });
}

function withSecrets(tool: AgentTool, secrets: readonly VaultSecret[]): AgentTool {
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (input, context) => {
      const unknown = new Set<string>();
      const expanded = mapStrings(input, (text) => reveal(text, secrets, unknown));
      if (unknown.size)
        return {
          error: "secret_unknown",
          message: `没有这些密钥：${[...unknown].join("、")}。${secrets.length ? `能用的有：${secrets.map((secret) => secret.name).join("、")}。` : "主人还没有添加任何密钥。"}这次调用没有执行。`,
        };
      return conceal(await execute(expanded, context), secrets);
    },
  };
}

function mapStrings<T>(value: T, map: (text: string) => string): T {
  if (typeof value === "string") return map(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => mapStrings(item, map)) as T;
  if (value && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    // Only plain data: bytes, media handles and class instances pass as they are.
    if (prototype !== Object.prototype && prototype !== null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)])) as T;
  }
  return value;
}
