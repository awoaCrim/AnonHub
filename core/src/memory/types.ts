import type { ChannelContext } from "../channels/index.js";
import type { MessageRecord } from "../messages/index.js";

/** A message something rests on, in the log of the conversation it was said in. */
export interface MemorySource {
  readonly channel: string;
  readonly messageId: string;
}

/** One paragraph of a note: what is known, and the messages it rests on. */
export interface MemoryEntry {
  readonly id: string;
  /** The conversation it was written in, by its storage directory; others read it only when both are the owner's. */
  readonly channel: string;
  readonly topic: string;
  readonly text: string;
  readonly sources: readonly MemorySource[];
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
  /** The conversations whose notes are read as one with this one's; absent: only its own. */
  readonly among?: readonly string[];
  readonly topic: string;
  /** Required for a new topic; otherwise replaces the topic's line when given. */
  readonly summary?: string;
  readonly text: string;
  /** Message IDs in the conversation's own log. */
  readonly sources: readonly string[];
  /** Entries this text takes the place of; the first one's ID stays, and its conversation unless the owner's web chat had a part (`NoteStore`). */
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

/** Messages of the conversation at work. */
export type ReadMessages = (messageIds: readonly string[]) => Promise<MessageRecord[]>;

/** Messages of whichever conversation each was said in. */
export type ReadSources = (sources: readonly MemorySource[]) => Promise<MessageRecord[]>;
