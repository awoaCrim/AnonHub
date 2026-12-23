import type { AgentModelRequestContext } from "@yesimbot/agent-runtime";
import { AppError } from "@yesimbot/foundation";

import type { MagicContextConfig } from "../config.js";
import { CONTEXT_TRIGGER_TOKENS, estimateContextMessage, requestUnits } from "./context-budget.js";
import { RUNTIME_ERRORS } from "./errors.js";

/** Default `session.magicContext.idleTriggerTokens`: actual main-model input that starts summaries once the main bot is idle. */
export const CONTEXT_IDLE_TRIGGER_TOKENS = 100_000;

export const CONTEXT_TARGET_TOKENS = 80_000;

/** Smallest configurable trigger: below this the system prompt and tools alone would keep it firing. */
export const MIN_CONTEXT_TRIGGER_TOKENS = 8_000;

export const CONTEXT_REGION_SOURCE_BYTES = 48_000;

/** How far the summaries last sent may run over their allowance before they are chosen again (`contextTiersToSend`). */
export const CONTEXT_SUMMARY_SLACK = 1.25;

/** Default `session.magicContext.summaryPercent` and `recentPercent`: the shares of the target. */
export const CONTEXT_SHARE_PERCENT = 20;

export const DEFAULT_CONTEXT_THRESHOLDS: ContextThresholds = {
  idle: CONTEXT_IDLE_TRIGGER_TOKENS,
  trigger: CONTEXT_TRIGGER_TOKENS,
  target: CONTEXT_TARGET_TOKENS,
  summary: (CONTEXT_TARGET_TOKENS * CONTEXT_SHARE_PERCENT) / 100,
  recent: (CONTEXT_TARGET_TOKENS * CONTEXT_SHARE_PERCENT) / 100,
};

/** What stands above each summary: its ID and the time it covers. */
const SUMMARY_HEAD_BYTES = 128;

const tiers: readonly ContextTier[] = ["P1", "P2", "P3", "P4"];

export type ContextTier = "P1" | "P2" | "P3" | "P4";

export interface TierRegion {
  readonly id: string;
  readonly data: { readonly importance: number; readonly tiers: Readonly<Record<ContextTier, string>> };
}

/**
 * Two layers, and nothing beyond them. `idle`: summaries start once the main bot's turn has ended, and never change its
 * context while it runs. `trigger` (larger): summaries start and commit while it runs, so a conversation that never goes
 * idle stays bounded; it is the only upper line, whatever the model's window. Both work toward `target`, 80% of the idle trigger.
 *
 * What gives way, in this order: the tool results of finished turns but the latest few, folded to a line; the older
 * dialogue, summarized; the summaries' detail, the least important and oldest first, down to `summary`. The latest
 * dialogue (`recent`), the turn under way and the prompt never do. Notes and the pinned list have their own caps
 * (`memory.residentMaxChars`, `pins.residentMaxChars`) and are never summarized.
 */
export interface ContextThresholds {
  readonly idle: number;
  readonly trigger: number;
  readonly target: number;
  /** What all summaries together may take. */
  readonly summary: number;
  /** The latest dialogue that stays as it was said. */
  readonly recent: number;
}

/** The configured triggers, or the defaults (100k idle, 250k running); an unusable value never silently becomes a tiny trigger. */
export function contextThresholds(config: Partial<MagicContextConfig> = {}): ContextThresholds {
  const trigger = validTrigger(config.triggerTokens ?? CONTEXT_TRIGGER_TOKENS);
  // An idle trigger above the running one would never come first.
  const idle = Math.min(validTrigger(config.idleTriggerTokens ?? CONTEXT_IDLE_TRIGGER_TOKENS), trigger);
  const target = Math.floor(idle * 0.8);
  const share = (percent = CONTEXT_SHARE_PERCENT) => Math.floor((target * percent) / 100);
  return { idle, trigger, target, summary: share(config.summaryPercent), recent: share(config.recentPercent) };
}

/** Which layer the main model's actual input has reached. */
export function contextPressure(actual: number | undefined, thresholds: ContextThresholds = DEFAULT_CONTEXT_THRESHOLDS) {
  const valid = typeof actual === "number" && Number.isFinite(actual) && actual > 0;
  return { idle: valid && actual >= thresholds.idle, ordinary: valid && actual >= thresholds.trigger };
}

/** Recent protection is token-based. Every source fanout and call/result pair stays atomic. */
export function contextCandidates(
  context: Pick<AgentModelRequestContext, "messages" | "projection" | "currentMessageIds">,
  covered: ReadonlySet<string>,
  multiplier: number,
  baseTokens = 0,
  sourceCosts?: ReadonlyMap<string, number>,
  messageTokenCosts?: readonly number[],
  thresholds: ContextThresholds = DEFAULT_CONTEXT_THRESHOLDS,
): string[][] {
  const current = new Set(context.currentMessageIds);
  const units = requestUnits(context.messages, context.projection?.describe(context.messages) ?? context.messages.map(() => undefined));
  const historical = units
    .filter(
      (unit) =>
        !unit.mandatory &&
        unit.kind === "history" &&
        unit.sourceEntryIds.size > 0 &&
        ![...unit.sourceEntryIds].some((id) => current.has(id) || covered.has(id)),
    )
    .sort((a, b) => a.timestamp - b.timestamp || a.indices[0]! - b.indices[0]!);
  const tokenCost = (index: number) => messageTokenCosts?.[index] ?? estimateContextMessage(context.messages[index]!) * multiplier;
  const mandatoryTokens =
    baseTokens * multiplier +
    units
      .filter((unit) => unit.mandatory || [...unit.sourceEntryIds].some((id) => current.has(id)))
      .reduce((sum, unit) => sum + unit.indices.reduce((total, index) => total + tokenCost(index), 0), 0);
  // A turn that alone nears the running trigger leaves no recent history protected.
  const protectedTokens = Math.max(0, Math.floor(Math.min(thresholds.recent, thresholds.trigger * 0.9 - mandatoryTokens)));
  let tailTokens = 0;
  const eligible = new Set<(typeof historical)[number]>();
  for (const unit of [...historical].reverse()) {
    const cost = unit.indices.reduce((sum, index) => sum + tokenCost(index), 0);
    if (tailTokens + cost > protectedTokens) {
      eligible.add(unit);
      tailTokens = protectedTokens;
    } else tailTokens += cost;
  }
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const unit of historical) {
    if (!eligible.has(unit)) continue;
    // The historian reads public source records, not the full projected tool transcript.
    // Size that input when it is available: complete private tool pairs have zero public
    // body cost and can accompany nearby dialogue without producing empty-only jobs.
    // Manifest overhead still bounds large groups of otherwise zero-cost source IDs.
    const cost = sourceCosts
      ? [...unit.sourceEntryIds].reduce((sum, id) => sum + (sourceCosts.get(id) ?? Infinity), 0) +
        Buffer.byteLength(JSON.stringify([...unit.sourceEntryIds]), "utf8")
      : unit.indices.reduce((sum, index) => sum + estimateContextMessage(context.messages[index]!), 0);
    // Oversized indivisible public sources remain raw; never split a protocol chain.
    if (!Number.isFinite(cost) || cost > CONTEXT_REGION_SOURCE_BYTES) continue;
    if (bytes + cost > CONTEXT_REGION_SOURCE_BYTES && batch.length) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(...unit.sourceEntryIds);
    bytes += cost;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/**
 * The tiers to send for these regions: the ones sent last time while they still fit (within `CONTEXT_SUMMARY_SLACK` of
 * the allowance), else a fresh choice. The estimate is recalibrated after every response, so choosing
 * afresh each step reshuffled the summaries; they sit at the start of the request, and any change there cost the
 * provider's prompt cache for the whole request (seen in production, 2026-12-01).
 */
export function contextTiersToSend(
  regions: readonly TierRegion[],
  previous: ReadonlyMap<string, ContextTier | null> | undefined,
  allowance: number,
  multiplier: number,
): ReadonlyMap<string, ContextTier | null> {
  if (previous) {
    const cost = regions.reduce((sum, region) => {
      const tier = previous.get(region.id);
      return sum + (tier ? tierCost(region, tier, multiplier) : 0);
    }, 0);
    if (cost <= allowance * CONTEXT_SUMMARY_SLACK) return previous;
  }
  return selectContextTiers(regions, allowance, multiplier);
}

/** Age counts newer partitions, never wall-clock time. Pressure applies only to summaries. */
export function selectContextTiers(regions: readonly TierRegion[], budget: number, multiplier: number): Map<string, ContextTier | null> {
  const selected = new Map<string, ContextTier | null>();
  const cost = (region: TierRegion, tier: ContextTier) => tierCost(region, tier, multiplier);
  for (const [index, region] of regions.entries()) {
    const age = regions.length - index - 1;
    const decay = Math.floor(Math.log2(age + 1) / (1 + 2 * region.data.importance));
    selected.set(region.id, decay >= 5 ? null : tiers[Math.min(3, decay)]!);
  }
  let total = regions.reduce((sum, region) => {
    const tier = selected.get(region.id);
    return sum + (tier ? cost(region, tier) : 0);
  }, 0);
  // Low-importance/older regions yield first; latest P1 is a delta until pressure requires less.
  const order = regions.map((region, index) => ({ region, index })).sort((a, b) => a.region.data.importance - b.region.data.importance || a.index - b.index);
  for (let pass = 0; pass < 4 && total > budget; pass++) {
    for (const { region } of order) {
      if (total <= budget) break;
      const tier = selected.get(region.id);
      if (!tier) continue;
      const next = tiers[tiers.indexOf(tier) + 1] ?? null;
      total -= cost(region, tier) - (next ? cost(region, next) : 0);
      selected.set(region.id, next);
    }
  }
  return selected;
}

function validTrigger(tokens: number): number {
  if (!Number.isSafeInteger(tokens) || tokens < MIN_CONTEXT_TRIGGER_TOKENS) throw new AppError(RUNTIME_ERRORS.context_trigger_invalid, { effect: "none" });
  return tokens;
}

function tierCost(region: TierRegion, tier: ContextTier, multiplier: number): number {
  return (Buffer.byteLength(region.data.tiers[tier], "utf8") + SUMMARY_HEAD_BYTES) * multiplier;
}
