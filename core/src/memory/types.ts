import type { ChannelContext } from "../channels/index.js";
import type { MessageRecord } from "../messages/index.js";

/** One paragraph of a note: what is known, and the messages of this conversation it rests on. */
export interface MemoryEntry {
  readonly id: string;
  /** The conversation it belongs to, by its storage directory; no other conversation reads it. */
  readonly channel: string;
  readonly topic: string;
  readonly text: string;
  /** Message IDs in the conversation's own log. */
  readonly sources: readonly string[];
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** An entry from before notes, with the line its topic gets when it is new. */
export interface CarriedEntry extends MemoryEntry {
  readonly summary: string;
}

/** A conversation's note on one topic. */
export interface MemoryNote {
  readonly topic: string;
  /** One line for the directory, so the bot can tell whether to open the note. */
  readonly summary: string;
  readonly entries: readonly MemoryEntry[];
  readonly updatedAt: number;
}

export interface MemoryWrite {
  readonly channel: string;
  readonly topic: string;
  /** Required for a new topic; otherwise replaces the topic's line when given. */
  readonly summary?: string;
  readonly text: string;
  readonly sources: readonly string[];
  /** Entries this text takes the place of; the first one's ID stays. */
  readonly replaces?: readonly string[];
}

/** An entry as the account holder manages it in the console. */
export interface ManagedMemory {
  readonly id: string;
  readonly topic: string;
  readonly text: string;
  readonly revision: number;
  readonly updatedAt: number;
  readonly channel: string;
  /** Absent when the conversation itself is gone. */
  readonly source?: ChannelContext;
}

export type ReadMessages = (messageIds: readonly string[]) => Promise<MessageRecord[]>;
