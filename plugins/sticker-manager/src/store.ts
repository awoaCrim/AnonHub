import { AppError, contentHash, type Clock } from "@yesimbot/foundation";
import { RESOURCE_MAX_BYTES, withAbortSignal } from "koishi-plugin-yesimbot/kernel";

import { STICKER_ERRORS } from "./errors.js";
import type { StickerFileStore } from "./files.js";
import { rankStickers } from "./ranking.js";
import {
  isActive,
  normalizeCategory,
  STICKER_REPEAT_WINDOW,
  toProjection,
  type CategorySummary,
  type CleanupResult,
  type SaveStickerInput,
  type SaveStickerResult,
  type StickerCandidate,
  type StickerProjection,
  type StickerQuery,
  type StickerRow,
} from "./types.js";

/** Row filter: every given field must be equal. */
export type StickerRowQuery = Partial<Pick<StickerRow, "scopeKey" | "category" | "contentId">>;

/** Where sticker rows live; `SqliteStickerTable` implements it. */
export interface StickerTable {
  find(query: StickerRowQuery): Promise<StickerRow[]>;
  insert(row: StickerRow): Promise<void>;
  /** Returns how many rows matched. */
  update(query: StickerRowQuery & { id?: string }, patch: Partial<StickerRow>): Promise<number>;
  /** Returns how many rows were removed. */
  remove(query: StickerRowQuery): Promise<number>;
  /** Content ids of a conversation's latest sends, newest first. */
  recentSends(channelKey: string, limit: number): Promise<string[]>;
  recordSend(channelKey: string, contentId: string, sentAt: string): Promise<void>;
}

export interface StickerRecordBinding {
  readonly sticker: StickerProjection;
  release(): void;
}

export interface StickerRemovalResult {
  readonly removed: number;
  readonly files: number;
  readonly warning?: "sticker_file_cleanup_failed";
}

export interface StickerMutationGuard {
  readonly signal?: AbortSignal;
  readonly stillAllowed?: () => boolean;
}

export class StickerStore {
  private mutationTail: Promise<void> = Promise.resolve();
  private readonly bindingRows = new WeakMap<StickerRecordBinding, { scopeKey: string; contentId: string; rowId: string }>();
  private readonly liveBindings = new Map<string, Set<StickerRecordBinding>>();

  public constructor(
    private readonly table: StickerTable,
    private readonly files: StickerFileStore,
    private readonly clock: Clock,
  ) {}

  public ensure(): Promise<void> {
    return this.files.ensure();
  }

  public save(input: SaveStickerInput, guard?: StickerMutationGuard): Promise<SaveStickerResult> {
    return this.mutate(async () => {
      checkMutationGuard(guard);
      const contentId = contentHash(input.bytes);
      const now = this.now();
      const existing = await this.findRow(input.scopeKey, contentId);
      checkMutationGuard(guard);
      if (existing) {
        // Saving again brings a binned sticker back, and gives one that has no description its first.
        const patch: Partial<StickerRow> = {
          ...(existing.deletedAt ? { deletedAt: null } : {}),
          ...(!existing.description && input.description ? { description: input.description } : {}),
        };
        if (Object.keys(patch).length > 0) await this.table.update({ id: existing.id }, { ...patch, updatedAt: now });
        return { status: existing.deletedAt ? "created" : "duplicate", sticker: toProjection({ ...existing, ...patch }) };
      }

      const category = normalizeCategory(input.category) || "未分类";
      const row: StickerRow = {
        id: `${input.scopeKey}:${contentId}`,
        contentId,
        scopeKey: input.scopeKey,
        category,
        description: input.description,
        disabled: false,
        deletedAt: null,
        mime: input.mediaType,
        size: input.bytes.byteLength,
        source: input.source,
        usageCount: 0,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
      };

      await this.files.write(input.bytes, contentId);
      try {
        checkMutationGuard(guard);
        await this.table.insert(row);
      } catch (cause) {
        if (!(await this.isReferenced(contentId))) {
          await this.files.remove(contentId);
        }
        throw cause;
      }

      return { status: "created", sticker: toProjection(row) };
    });
  }

  public get(scopeKey: string, contentId: string): Promise<StickerProjection | null> {
    return this.mutate(async () => {
      const row = await this.findRow(scopeKey, contentId);
      return row && isActive(row) ? toProjection(row) : null;
    });
  }

  /** Only active delivery leases retain bindings; row deletion permanently retires them. */
  public bindForDelivery(scopeKey: string, contentId: string, signal?: AbortSignal): Promise<StickerRecordBinding | null> {
    return this.mutate(async () => {
      signal?.throwIfAborted();
      const row = await withAbortSignal(this.findRow(scopeKey, contentId), signal);
      signal?.throwIfAborted();
      if (!row || !isActive(row)) return null;
      const binding: StickerRecordBinding = Object.freeze({
        sticker: toProjection(row),
        release: () => this.releaseBinding(binding),
      });
      this.bindingRows.set(binding, { scopeKey, contentId, rowId: row.id });
      const bindings = this.liveBindings.get(row.id) ?? new Set<StickerRecordBinding>();
      bindings.add(binding);
      this.liveBindings.set(row.id, bindings);
      return binding;
    });
  }

  public isBindingCurrent(binding: StickerRecordBinding): boolean {
    const row = this.bindingRows.get(binding);
    return !!row && this.liveBindings.get(row.rowId)?.has(binding) === true;
  }

  /**
   * Serialize the final scoped-row/byte read with deletion, then start transport synchronously.
   * The callback returns a handle, never an awaited network promise: transport must not hold the
   * Store queue (accounting itself uses that queue). A retired binding cannot revive on reinsert.
   */
  public startDelivery<T>(
    binding: StickerRecordBinding,
    start: (bytes: Uint8Array) => { readonly value: T },
    signal?: AbortSignal,
  ): Promise<{ readonly value: T } | null> {
    return this.mutate(async () => {
      signal?.throwIfAborted();
      const owned = this.bindingRows.get(binding);
      if (!owned || !this.isBindingCurrent(binding)) return null;
      const row = await withAbortSignal(this.findRow(owned.scopeKey, owned.contentId), signal);
      if (!row || !isActive(row)) {
        this.liveBindings.delete(owned.rowId);
        return null;
      }
      const bytes = await withAbortSignal(this.readBytes(toProjection(row), RESOURCE_MAX_BYTES, signal), signal);
      signal?.throwIfAborted();
      if (!this.isBindingCurrent(binding)) return null;
      return start(bytes);
    });
  }

  public listCategories(scopeKey: string): Promise<CategorySummary[]> {
    return this.mutate(async () => {
      const counts = new Map<string, number>();
      for (const row of await this.activeRows(scopeKey)) counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
      return [...counts.entries()].map(([category, count]) => ({ category, count })).sort((left, right) => left.category.localeCompare(right.category));
    });
  }

  /** What the model may send (or, with `disabled`, what it has switched off), ranked: the best answer to `query` first, lately sent ones behind. */
  public search(scopeKey: string, query: StickerQuery = {}): Promise<StickerCandidate[]> {
    return this.mutate(async () => {
      let rows = query.disabled ? (await this.rows(scopeKey)).filter((row) => row.disabled && !row.deletedAt) : await this.activeRows(scopeKey);
      if (query.category) rows = rows.filter((row) => row.category === query.category);
      const limit = query.limit && query.limit > 0 ? Math.min(query.limit, 30) : 10;
      return rankStickers(rows.map(toProjection), query.query?.trim() || undefined, query.recent ?? new Set()).slice(0, limit);
    });
  }

  public random(scopeKey: string, category?: string): Promise<StickerProjection | null> {
    return this.mutate(async () => {
      let rows = await this.activeRows(scopeKey);
      if (category) rows = rows.filter((row) => row.category === category);
      if (rows.length === 0) return null;
      return toProjection(rows[Math.floor(Math.random() * rows.length)]!);
    });
  }

  public listCategory(scopeKey: string, category: string): Promise<StickerProjection[]> {
    return this.mutate(async () => {
      const rows = (await this.activeRows(scopeKey))
        .filter((row) => row.category === category)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      return rows.map(toProjection);
    });
  }

  public renameCategory(scopeKey: string, oldName: string, newName: string, guard?: StickerMutationGuard): Promise<number> {
    return this.mutate(async () => {
      checkMutationGuard(guard);
      const target = normalizeCategory(newName);
      if (!target) throw new AppError(STICKER_ERRORS.sticker_category_invalid, { effect: "none" });
      return this.table.update({ scopeKey, category: oldName }, { category: target, updatedAt: this.now() });
    });
  }

  public mergeCategories(scopeKey: string, source: string, target: string, guard?: StickerMutationGuard): Promise<number> {
    return this.mutate(async () => {
      checkMutationGuard(guard);
      const normalizedTarget = normalizeCategory(target);
      if (!normalizedTarget) throw new AppError(STICKER_ERRORS.sticker_category_invalid, { effect: "none" });
      return this.table.update({ scopeKey, category: source }, { category: normalizedTarget, updatedAt: this.now() });
    });
  }

  public moveSticker(scopeKey: string, contentId: string, category: string, guard?: StickerMutationGuard): Promise<number> {
    return this.mutate(async () => {
      checkMutationGuard(guard);
      const target = normalizeCategory(category);
      if (!target) throw new AppError(STICKER_ERRORS.sticker_category_invalid, { effect: "none" });
      const matched = await this.table.update({ scopeKey, contentId }, { category: target, updatedAt: this.now() });
      if (matched === 0) throw new AppError(STICKER_ERRORS.sticker_not_found, { effect: "none" });
      return matched;
    });
  }

  public setDescription(scopeKey: string, contentId: string, description: string, guard?: StickerMutationGuard): Promise<number> {
    return this.change(scopeKey, contentId, { description }, guard);
  }

  public setDisabled(scopeKey: string, contentId: string, disabled: boolean, guard?: StickerMutationGuard): Promise<number> {
    return this.change(scopeKey, contentId, { disabled }, guard);
  }

  /** Delete by the model: into the recycle bin, out of search and delivery, bytes kept. */
  public trash(scopeKey: string, contentId: string, guard?: StickerMutationGuard): Promise<number> {
    return this.change(scopeKey, contentId, { deletedAt: this.now() }, guard);
  }

  public restore(scopeKey: string, contentId: string): Promise<number> {
    return this.change(scopeKey, contentId, { deletedAt: null });
  }

  /** Everything in the recycle bin, newest first, in every scope. */
  public listTrashed(): Promise<Array<StickerProjection & { scopeKey: string }>> {
    return this.mutate(async () =>
      (await this.table.find({}))
        .filter((row) => row.deletedAt)
        .sort((left, right) => (right.deletedAt ?? "").localeCompare(left.deletedAt ?? ""))
        .map((row) => ({ ...toProjection(row), scopeKey: row.scopeKey })),
    );
  }

  /** Empties the recycle bin of one sticker for good: the row, and the bytes when no other scope keeps the picture. */
  public purgeTrashed(scopeKey: string, contentId: string): Promise<StickerRemovalResult> {
    return this.mutate(async () => {
      const row = await this.findRow(scopeKey, contentId);
      if (!row?.deletedAt) throw new AppError(STICKER_ERRORS.sticker_not_found, { effect: "none" });
      return this.removeRows({ scopeKey, contentId });
    });
  }

  /** The picture of a binned sticker, for the recycle bin's thumbnail. */
  public readTrashed(scopeKey: string, contentId: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
    return this.mutate(async () => {
      const row = await this.findRow(scopeKey, contentId);
      return row?.deletedAt ? { bytes: await this.files.read(contentId, RESOURCE_MAX_BYTES), mime: row.mime } : null;
    });
  }

  /** One sticker per picture that still has no description, for the background writer. */
  public listUndescribed(): Promise<StickerProjection[]> {
    return this.mutate(async () => {
      const seen = new Set<string>();
      return (await this.table.find({}))
        .filter((row) => !row.description && !row.deletedAt && !seen.has(row.contentId) && !!seen.add(row.contentId))
        .map(toProjection);
    });
  }

  /** The background writer's result: fills only the rows of this picture that are still empty. */
  public describeUndescribed(contentId: string, description: string): Promise<number> {
    return this.mutate(async () => {
      let filled = 0;
      for (const row of await this.table.find({ contentId }))
        if (!row.description) filled += await this.table.update({ id: row.id }, { description, updatedAt: this.now() });
      return filled;
    });
  }

  public recentSends(channelKey: string): Promise<string[]> {
    return this.mutate(() => this.table.recentSends(channelKey, STICKER_REPEAT_WINDOW));
  }

  public recordSend(channelKey: string, contentId: string): Promise<void> {
    return this.mutate(() => this.table.recordSend(channelKey, contentId, this.now()));
  }

  public deleteSticker(scopeKey: string, contentId: string, guard?: StickerMutationGuard): Promise<StickerRemovalResult> {
    return this.mutate(() => this.removeRows({ scopeKey, contentId }, guard));
  }

  public markUsed(scopeKey: string, contentId: string): Promise<StickerProjection> {
    return this.mutate(async () => {
      const row = await this.findRow(scopeKey, contentId);
      if (!row) throw new AppError(STICKER_ERRORS.sticker_not_found, { effect: "none" });
      const now = this.now();
      await this.table.update({ scopeKey, contentId }, { usageCount: row.usageCount + 1, lastUsedAt: now, updatedAt: now });
      return toProjection({ ...row, usageCount: row.usageCount + 1, lastUsedAt: now, updatedAt: now });
    });
  }

  public async readBytes(projection: StickerProjection, maxBytes?: number, signal?: AbortSignal): Promise<Uint8Array> {
    return this.files.read(projection.id, maxBytes, signal);
  }

  public listByScopeKey(scopeKey: string): Promise<StickerProjection[]> {
    return this.mutate(async () => (await this.activeRows(scopeKey)).map(toProjection));
  }

  public cleanup(): Promise<CleanupResult> {
    return this.mutate(async () => {
      const [rows, files] = await Promise.all([this.table.find({}), this.files.list()]);
      const referenced = new Set(rows.map((row) => row.contentId));
      const orphanFiles = files.filter((name) => !referenced.has(name));
      let deletedOrphanFiles = 0;
      for (const name of orphanFiles) {
        await this.files.remove(name);
        deletedOrphanFiles += 1;
      }
      const missingFiles = (await Promise.all(rows.map(async (row) => ((await this.files.exists(row.contentId)) ? null : row.contentId)))).filter(
        (contentId): contentId is string => contentId !== null,
      );
      return { orphanFiles: orphanFiles.length, missingFiles, deletedOrphanFiles };
    });
  }

  private async findRow(scopeKey: string, contentId: string): Promise<StickerRow | null> {
    const rows = await this.table.find({ scopeKey, contentId });
    return rows[0] ?? null;
  }

  private async rows(scopeKey: string): Promise<StickerRow[]> {
    return this.table.find({ scopeKey });
  }

  private async activeRows(scopeKey: string): Promise<StickerRow[]> {
    return (await this.rows(scopeKey)).filter(isActive);
  }

  private change(scopeKey: string, contentId: string, patch: Partial<StickerRow>, guard?: StickerMutationGuard): Promise<number> {
    return this.mutate(async () => {
      checkMutationGuard(guard);
      if (!(await this.findRow(scopeKey, contentId))) throw new AppError(STICKER_ERRORS.sticker_not_found, { effect: "none" });
      checkMutationGuard(guard);
      return this.table.update({ scopeKey, contentId }, { ...patch, updatedAt: this.now() });
    });
  }

  private releaseBinding(binding: StickerRecordBinding): void {
    const row = this.bindingRows.get(binding);
    if (!row) return;
    const bindings = this.liveBindings.get(row.rowId);
    bindings?.delete(binding);
    if (bindings?.size === 0) this.liveBindings.delete(row.rowId);
  }

  /** Called only inside mutate; preserve row effects even when later file cleanup fails. */
  private async removeRows(query: { scopeKey: string; category?: string; contentId?: string }, guard?: StickerMutationGuard): Promise<StickerRemovalResult> {
    checkMutationGuard(guard);
    const rows = await this.table.find(query);
    checkMutationGuard(guard);
    const removed = await this.table.remove(query);
    for (const row of rows) this.liveBindings.delete(row.id);
    let files = 0;
    let warning: StickerRemovalResult["warning"];
    for (const contentId of new Set(rows.map((row) => row.contentId))) {
      try {
        if (!(await this.isReferenced(contentId))) {
          await this.files.remove(contentId);
          files += 1;
        }
      } catch {
        warning = "sticker_file_cleanup_failed";
      }
    }
    return { removed, files, ...(warning ? { warning } : {}) };
  }

  private async isReferenced(contentId: string): Promise<boolean> {
    const rows = await this.table.find({ contentId });
    return rows.length > 0;
  }

  private now(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutationTail.then(operation, operation);
    this.mutationTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

function checkMutationGuard(guard?: StickerMutationGuard): void {
  guard?.signal?.throwIfAborted();
  if (guard?.stillAllowed?.() === false) throw new AppError(STICKER_ERRORS.sticker_capability_retired, { effect: "none" });
}
