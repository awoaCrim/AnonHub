import { channelStorageDirectory } from "@yesimbot/contracts";

import type { ChannelContext } from "../channels/index.js";
import { refuse } from "./errors.js";
import { containsCredential } from "./evidence.js";
import type { NoteStore } from "./store.js";
import type { ManagedMemory, MemoryEntry } from "./types.js";

/** Every conversation's notes for the account holder; callers authenticate them first. */
export class MemoryLibrary {
  public constructor(
    private readonly store: NoteStore,
    private readonly conversations: () => Promise<readonly ChannelContext[]>,
  ) {}

  public async list(): Promise<ManagedMemory[]> {
    const sources = await this.sources();
    return this.store.all().map((entry) => managed(entry, sources));
  }

  public async update(input: { id: string; revision: number; text: string }): Promise<ManagedMemory> {
    if (!input.text.trim() || containsCredential(input.text)) throw refuse("invalid_memory_content");
    const sources = await this.sources();
    return managed(this.store.edit(input.id, input.revision, input.text), sources);
  }

  public delete(input: { id: string; revision: number }): { deleted: true } {
    this.store.remove(input.id, input.revision);
    return { deleted: true };
  }

  private async sources(): Promise<Map<string, ChannelContext>> {
    return new Map((await this.conversations()).map((context) => [channelStorageDirectory(context), context]));
  }
}

function managed({ id, channel, topic, text, revision, updatedAt }: MemoryEntry, sources: ReadonlyMap<string, ChannelContext>): ManagedMemory {
  const source = sources.get(channel);
  return { id, channel, topic, text, revision, updatedAt, ...(source ? { source } : {}) };
}
