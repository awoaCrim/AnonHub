import type { AgentPlugin } from "@yesimbot/agent-runtime";
import type { ModelMessage, SystemModelMessage } from "ai";

import { CONTEXT_SLOTS, type ContextPart, type ContextSlot, type ContextStep, type PromptSegmentSource } from "../agents/context-part.js";
import type { PromptSection } from "./prompt.js";

export interface PromptSegment {
  /** Stable key: `contract`, `role`, `plugin:<name>`, a context slot, … */
  readonly key: string;
  readonly title: string;
  readonly source: PromptSegmentSource;
  /** False for a switch that is off or a card field that is empty: listed, but not sent. */
  readonly enabled: boolean;
  /** The text as sent; absent for parts written per message (history, the current message). */
  readonly text?: string;
  readonly chars: number;
  readonly plugin?: string;
}

export interface PromptPreview {
  readonly segments: readonly PromptSegment[];
  readonly tools: readonly { readonly name: string; readonly chars: number }[];
}

/** What the agent froze from its plugins when it started. */
export interface PromptSnapshot {
  readonly plugins: readonly { readonly plugin: string; readonly blocks: readonly SystemModelMessage[] }[];
  readonly tools: readonly { readonly name: string; readonly description?: string }[];
}

/**
 * The one place a conversation's request is put together: Core's sections, then what plugins append to the system
 * prompt, the opening parts, the dialogue (its summaries and size are `ContextWorkspace`'s) and the closing parts. The
 * console's overview is read from the same declarations.
 */
export class ContextAssembler {
  private readonly parts = new Map<ContextSlot, ContextPart>();
  /** Messages this put into a request: later steps may hand them back, and they are written anew. */
  private readonly placed = new WeakSet<ModelMessage>();
  private opening: { readonly turnId: string; readonly messages: readonly ModelMessage[] } | undefined;
  private closing: ModelMessage | undefined;

  public constructor(
    private readonly sections: readonly PromptSection[],
    parts: readonly ContextPart[],
  ) {
    for (const part of parts) {
      if (this.parts.has(part.slot)) throw new Error(`context slot ${part.slot} is filled twice`);
      this.parts.set(part.slot, part);
    }
  }

  /** Core's own part of the system prompt; a section that continues the one before shares its message. */
  public system(): SystemModelMessage[] {
    const messages: { role: "system"; content: string }[] = [];
    for (const section of this.sections) {
      if (!section.enabled) continue;
      const previous = messages.at(-1);
      if (section.continues && previous) previous.content += `\n\n${section.text}`;
      else messages.push({ role: "system", content: section.text });
    }
    return messages;
  }

  public plugin(): AgentPlugin {
    return {
      name: "core.context",
      enforce: "post",
      prepareStep: async (messages, context) => {
        const dialogue = messages.filter((message) => !this.placed.has(message));
        if (this.opening?.turnId !== context.turnId) {
          const texts = await this.write("opening", context);
          this.opening = { turnId: context.turnId, messages: texts.map((content) => this.place({ role: "system", content })) };
        }
        const first = dialogue.findIndex((message) => message.role !== "system");
        const at = first < 0 ? dialogue.length : first;
        const content = (await this.write("closing", context)).join("\n\n");
        if (this.closing?.content !== content) this.closing = content ? this.place({ role: "user", content }) : undefined;
        if (this.closing) context.projection?.register(this.closing, { kind: "mandatory", sourceEntryIds: [] });
        return [...dialogue.slice(0, at), ...this.opening.messages, ...dialogue.slice(at), ...(this.closing ? [this.closing] : [])];
      },
    };
  }

  /** The prompt in the order the model reads it, each part with its source; history and the current message are only named. */
  public async preview(snapshot: PromptSnapshot): Promise<PromptPreview> {
    const segments: PromptSegment[] = [];
    const add = (segment: Omit<PromptSegment, "chars">) => segments.push({ ...segment, chars: [...(segment.text ?? "")].length });
    for (const { key, title, source, enabled, text } of this.sections) add({ key, title, source, enabled, text });
    for (const { plugin, blocks } of snapshot.plugins)
      add({ key: `plugin:${plugin}`, title: plugin, source: "plugin", plugin, enabled: true, text: blocks.map((block) => String(block.content)).join("\n\n") });
    const slot = async (key: ContextSlot) => {
      const text = await this.parts.get(key)?.text({ turnId: "" });
      add({ key, ...pick(key), enabled: !!text, ...(text ? { text } : {}) });
    };
    await slot("memory");
    add({ key: "history", title: "历史摘要和聊天记录", source: "auto", enabled: true });
    await slot("pinned");
    add({ key: "current", ...pick("current"), enabled: true });
    await slot("post-history");
    return { segments, tools: snapshot.tools.map((tool) => ({ name: tool.name, chars: [...(tool.description ?? "")].length })) };
  }

  private async write(place: "opening" | "closing", step: ContextStep): Promise<string[]> {
    const texts: string[] = [];
    for (const slot of Object.keys(CONTEXT_SLOTS) as ContextSlot[]) {
      if (CONTEXT_SLOTS[slot].place !== place) continue;
      const text = await this.parts.get(slot)?.text(step);
      if (text) texts.push(text);
    }
    return texts;
  }

  private place(message: ModelMessage): ModelMessage {
    this.placed.add(message);
    return message;
  }
}

function pick(slot: ContextSlot): { title: string; source: PromptSegmentSource } {
  const { title, source } = CONTEXT_SLOTS[slot];
  return { title, source };
}
