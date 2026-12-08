import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { newId, readJson, withPathLock, writeJsonAtomic, type Clock } from "@yesimbot/foundation";

import type { BotGroup } from "./shared/agents.js";

export const GROUP_LIMITS = { title: 40, groups: 200, members: 50 };

export type BotGroupFields = Partial<Pick<BotGroup, "title" | "members" | "foldLong">>;

/**
 * The instance's groups of bots, in the console's own data: small, read and rewritten whole. The account holder changes
 * them on the page, the main bot with its tools; `changed` runs after either, `forget` drops what a
 * removed group had: its messages and its schedules.
 */
export class BotGroups {
  constructor(
    private readonly path: string,
    private readonly clock: Pick<Clock, "now">,
    private readonly changed: () => void,
    private readonly forget: (id: string) => Promise<void>,
    /** The main bot, which is in every group: it is kept in none and listed first in each. */
    private readonly main: () => Promise<string>,
  ) {}
  async list(): Promise<BotGroup[]> {
    const main = await this.main();
    return (await this.read()).map((group) => withMain(group, main));
  }
  private async read(): Promise<BotGroup[]> {
    const rows = (await readJson(this.path, { parse: (value) => value as BotGroup[] })) ?? [];
    return rows.filter((row) => !!row && typeof row.id === "string" && typeof row.title === "string" && Array.isArray(row.members));
  }
  /** Makes a group; nothing when there are too many. */
  async create(fields: Required<Pick<BotGroupFields, "title" | "members">> & Pick<BotGroupFields, "foldLong">): Promise<BotGroup | undefined> {
    const main = await this.main();
    const group: BotGroup = {
      id: newId(),
      title: fields.title,
      members: fields.members.filter((name) => name !== main),
      createdAt: this.clock.now(),
      ...(fields.foldLong === undefined ? {} : { foldLong: fields.foldLong }),
    };
    return this.write((rows) => (rows.length < GROUP_LIMITS.groups ? { rows: [...rows, group], result: withMain(group, main) } : undefined));
  }
  /** Changes the named fields; nothing when the group is gone. */
  async update(id: string, fields: BotGroupFields): Promise<BotGroup | undefined> {
    const main = await this.main();
    return this.write((rows) => {
      const current = rows.find((row) => row.id === id);
      const group = current && { ...current, ...fields, members: (fields.members ?? current.members).filter((name) => name !== main) };
      return group && { rows: rows.map((row) => (row === current ? group : row)), result: withMain(group, main) };
    });
  }
  /** Takes a bot out of every group it is in. */
  async leave(name: string): Promise<void> {
    await this.write((rows) =>
      rows.some((row) => row.members.includes(name))
        ? { rows: rows.map((row) => (row.members.includes(name) ? { ...row, members: row.members.filter((member) => member !== name) } : row)), result: true }
        : undefined,
    );
  }
  /** Removes a group with what was said in it and its schedules. */
  async remove(id: string): Promise<boolean> {
    const removed = await this.write((rows) => (rows.some((row) => row.id === id) ? { rows: rows.filter((row) => row.id !== id), result: true } : undefined));
    if (removed) await this.forget(id);
    return !!removed;
  }
  private async write<T>(change: (rows: BotGroup[]) => { rows: BotGroup[]; result: T } | undefined): Promise<T | undefined> {
    const next = await withPathLock(`${this.path}#groups`, async () => {
      const next = change(await this.read());
      if (next) {
        await mkdir(dirname(this.path), { recursive: true });
        await writeJsonAtomic(this.path, next.rows);
      }
      return next;
    });
    if (next) this.changed();
    return next?.result;
  }
}

const withMain = (group: BotGroup, main: string): BotGroup => ({ ...group, members: [main, ...group.members.filter((name) => name !== main)] });

/** A group's title, members and folding when they are of their kind; `undefined` when one is not. */
export function groupFields(title: unknown, members: unknown, foldLong?: unknown): BotGroupFields | undefined {
  const name = (value: unknown) => typeof value === "string" && !!value.trim() && value.length <= GROUP_LIMITS.title;
  if (title !== undefined && !name(title)) return undefined;
  if (members !== undefined && (!Array.isArray(members) || members.length > GROUP_LIMITS.members || !members.every(name))) return undefined;
  if (foldLong !== undefined && typeof foldLong !== "boolean") return undefined;
  return {
    ...(foldLong === undefined ? {} : { foldLong }),
    ...(title === undefined ? {} : { title: (title as string).trim() }),
    ...(members === undefined ? {} : { members: [...new Set(members as string[])] }),
  };
}
