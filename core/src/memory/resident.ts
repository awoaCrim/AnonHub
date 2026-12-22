import type { ModelMessage } from "ai";

/**
 * The conversation's notes, placed before the dialogue. They are read again at each turn's start, so what was just
 * written, tidied or edited counts from the next turn; the text changes only when the notes do, which is all that costs
 * the provider's prompt cache. Within a turn they never change.
 */
export class ResidentMemory {
  private text = "";
  private turnId: string | undefined;

  public constructor(private readonly render: () => string) {}

  public prepare(messages: readonly ModelMessage[], turnId: string): readonly ModelMessage[] {
    if (turnId !== this.turnId) {
      this.turnId = turnId;
      this.text = this.render();
    }
    if (!this.text) return messages;
    const dialogue = messages.findIndex((message) => message.role !== "system");
    const at = dialogue < 0 ? messages.length : dialogue;
    return [...messages.slice(0, at), { role: "system", content: this.text }, ...messages.slice(at)];
  }
}
