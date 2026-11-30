import { AppError } from "@yesimbot/foundation";
import type { ChannelContext } from "koishi-plugin-yesimbot/kernel";

import type { StickerConfig } from "./config.js";
import { STICKER_ERRORS } from "./errors.js";

/** A sticker sent in the last this-many sends of a conversation cannot go out there again. */
export const STICKER_REPEAT_WINDOW = 10;

export const DESCRIPTION_MAX_LENGTH = 100;

export type StickerSourceKind = "steal" | "import";

export type SaveStickerResult = { status: "created"; sticker: StickerProjection } | { status: "duplicate"; sticker: StickerProjection };

export interface StickerSource {
  kind: StickerSourceKind;
  platform?: string;
  channelId?: string;
  userId?: string;
  messageId?: string;
}

export interface StickerRow {
  id: string;
  contentId: string;
  scopeKey: string;
  category: string;
  /** One line: the picture, the mood, where it fits. Empty until written. */
  description: string;
  /** Switched off by the model: kept, but out of search and delivery. */
  disabled: boolean;
  /** In the recycle bin since this time: out of search and delivery until restored. */
  deletedAt: string | null;
  mime: string;
  size: number;
  source: StickerSource;
  usageCount: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StickerProjection {
  id: string;
  category: string;
  description: string;
  disabled: boolean;
  deletedAt: string | null;
  mime: string;
  size: number;
  source: StickerSource;
  usageCount: number;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CategorySummary {
  category: string;
  count: number;
}

export interface StickerQuery {
  category?: string;
  /** A sentence; matched against descriptions and category names. */
  query?: string;
  /** Only the switched-off ones, so the model can switch them back on. */
  disabled?: boolean;
  limit?: number;
  /** Ids recently sent in this conversation: marked as recently used and ranked lower. */
  recent?: ReadonlySet<string>;
}

/** A search hit: the sticker, and whether this conversation sent it lately. */
export interface StickerCandidate extends StickerProjection {
  recentlyUsed: boolean;
}

export interface SaveStickerInput {
  scopeKey: string;
  bytes: Uint8Array;
  mediaType: string;
  category: string;
  description: string;
  source: StickerSource;
}

export interface CleanupResult {
  orphanFiles: number;
  missingFiles: string[];
  deletedOrphanFiles: number;
}

export function scopeKeyFor(scope: ChannelContext, config: Pick<StickerConfig, "scope">): string {
  if (config.scope === "global") return "global";
  if (!scope.selfId) throw new AppError(STICKER_ERRORS.sticker_scope_unavailable, { effect: "none" });
  return JSON.stringify(["conversation-v2", scope.platform, scope.selfId, scope.type, scope.channelId]);
}

/** The key one conversation's recent sends are kept under. */
export function channelKeyFor(scope: ChannelContext): string {
  return JSON.stringify([scope.platform, scope.selfId ?? "", scope.type, scope.channelId]);
}

export function normalizeCategory(value: string): string {
  const cleaned = [...value]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      if (code === 32 || (code >= 33 && code <= 126) || code >= 128) return character;
      return " ";
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 64 ? cleaned.slice(0, 64).trim() : cleaned;
}

/** One line without control characters; empty when nothing is left. */
export function normalizeDescription(value: string): string {
  return value
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DESCRIPTION_MAX_LENGTH)
    .trim();
}

/** Shown to search, delivery and preview; a switched-off or binned sticker is not. */
export function isActive(row: Pick<StickerRow, "disabled" | "deletedAt">): boolean {
  return !row.disabled && !row.deletedAt;
}

export function toProjection(row: StickerRow): StickerProjection {
  return {
    id: row.contentId,
    category: row.category,
    description: row.description,
    disabled: row.disabled,
    deletedAt: row.deletedAt,
    mime: row.mime,
    size: row.size,
    source: row.source,
    usageCount: row.usageCount,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
  };
}

export type { StickerConfig, StickerScopeMode } from "./config.js";
