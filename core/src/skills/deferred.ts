import type { AgentPlugin, AgentTool } from "@yesimbot/agent-runtime";
import { asSchema, jsonSchema, type JSONSchema7, type ModelMessage } from "ai";

import { isSkillInstructions, SKILL_URI, type Skill } from "./index.js";

/** Heads the tools' part of a SKILL.md; a read without it did not show the model the tools. */
const TOOLS_HEADING = "## 本技能的工具";

/**
 * A conversation's skill tools, without a tool list that changes: the definitions lead every request, so adding a tool
 * once its skill is read costs the provider cache of the whole history (owner, 2026-12-25: 16 such changes in a day, 1.36M
 * tokens). The list is the same from the first request to the last; a deferred tool stands in it with its parameters
 * alone, its full definition comes with the SKILL.md the model reads, which is history like any other, and a call made
 * before that is refused.
 */
export class DeferredSkillTools {
  /** The conversation's skills; the SKILL.md of one with deferred tools ends with their full definitions. */
  public readonly skills: readonly Skill[];
  /** The skills that bring each deferred tool. */
  private readonly skillsOf = new Map<string, string[]>();
  private readonly full = new Map<string, AgentTool>();
  /** The skills whose SKILL.md is in the latest request as it was read. */
  private read: ReadonlySet<string> = new Set();

  /** `resident`: the conversation has the tools of the instance's own skills in full; an outside server's stay deferred. */
  public constructor(skills: readonly Skill[], resident: boolean) {
    const deferred = (skill: Skill): skill is Skill & { tools: readonly string[] } =>
      "tools" in skill && !!skill.tools?.length && (!resident || !!skill.external);
    const shown = new Set(skills.flatMap((skill) => ("tools" in skill && !deferred(skill) ? (skill.tools ?? []) : [])));
    for (const skill of skills.filter(deferred))
      for (const tool of skill.tools) if (!shown.has(tool)) this.skillsOf.set(tool, [...(this.skillsOf.get(tool) ?? []), skill.name]);
    this.skills = skills.map((skill) => {
      if (!("instructions" in skill) || !skill.tools?.some((tool) => this.skillsOf.has(tool))) return skill;
      const { instructions, tools } = skill;
      return {
        ...skill,
        instructions: async () => `${typeof instructions === "string" ? instructions : await instructions()}\n\n${await this.definitions(tools)}`,
      };
    });
  }

  /** Whether the conversation has any deferred tool. */
  public get any(): boolean {
    return this.skillsOf.size > 0;
  }

  /** Notes which skills the model can see in the request about to be sent; a summary may have replaced an earlier read. */
  public see(messages: readonly ModelMessage[]): void {
    if (this.any) this.read = readSkills(messages);
  }

  /** The first plugin refuses early calls before any other looks at them; the second runs once every tool is declared. */
  public plugins(): AgentPlugin[] {
    if (!this.any) return [];
    return [
      {
        name: "core.skill-tools-gate",
        enforce: "pre",
        beforeToolCall: ({ toolName }) => {
          const skills = this.skillsOf.get(toolName);
          if (!skills || skills.some((skill) => this.read.has(skill))) return undefined;
          return { type: "block", reason: `没有执行：${toolName} 的完整说明不在当前对话里。先用 read 读 skill://${skills[0]}/SKILL.md，再照说明调用。` };
        },
      },
      {
        name: "core.skill-tools",
        enforce: "post",
        extendTools: (tools) =>
          tools.map((tool) => {
            const skills = this.skillsOf.get(tool.name);
            if (!skills) return tool;
            this.full.set(tool.name, tool);
            const schema = asSchema(tool.inputSchema);
            return {
              ...tool,
              description: `技能 ${skills.join("、")} 的工具，读过它的 SKILL.md 才能调用，完整说明在里面。`,
              inputSchema: jsonSchema(async () => parametersOnly(await schema.jsonSchema), schema.validate ? { validate: schema.validate } : {}),
            } as AgentTool;
          }),
      },
    ];
  }

  private async definitions(names: readonly string[]): Promise<string> {
    const tools = names.flatMap((name) => this.full.get(name) ?? []);
    const parts = tools.map(async (tool) => {
      const { $schema: _dialect, ...schema } = await asSchema(tool.inputSchema).jsonSchema;
      return `### ${tool.name}\n${tool.description ?? ""}\n参数：${JSON.stringify(schema)}`;
    });
    return [TOOLS_HEADING, ...(await Promise.all(parts))].join("\n\n");
  }
}

/** The skills whose SKILL.md these messages show with its tools. */
function readSkills(messages: readonly ModelMessage[]): Set<string> {
  const calls = new Map<string, string>();
  const read = new Set<string>();
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-call" && part.toolName === "read") {
        const uri = (part.input as { uri?: unknown } | undefined)?.uri;
        if (isSkillInstructions(uri)) calls.set(part.toolCallId, SKILL_URI.exec(uri)![1]!);
      } else if (part.type === "tool-result") {
        const skill = calls.get(part.toolCallId);
        if (skill && JSON.stringify(part.output).includes(TOOLS_HEADING)) read.add(skill);
      }
    }
  }
  return read;
}

/** A tool's parameters as the list shows them before its skill is read: names, types and choices, no prose. */
export function parametersOnly(schema: JSONSchema7): JSONSchema7 {
  return bare(schema) as JSONSchema7;
}

const PROSE = new Set(["$schema", "$comment", "title", "description", "examples"]);
/** Keywords whose value maps names of the author's choosing to schemas: a parameter may itself be called `description`. */
const NAMED = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** Keywords whose value is data, not a schema. */
const DATA = new Set(["enum", "const", "default", "required"]);

function bare(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(bare);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !PROSE.has(key))
      .map(([key, value]) => {
        if (DATA.has(key)) return [key, value];
        if (NAMED.has(key) && value && typeof value === "object")
          return [key, Object.fromEntries(Object.entries(value).map(([name, item]) => [name, bare(item)]))];
        return [key, bare(value)];
      }),
  );
}
