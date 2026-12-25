import { formatForModel, type Clock } from "@yesimbot/foundation";

import { textRanker, type TextRanker } from "../conversations/text-rank.js";
import type { TaskRecord } from "./store.js";

/** Characters one line shows of what the work was, and of its result where no search says which part. */
const LINE_POINTS = 120;

export interface PastWorkSearch {
  readonly query?: string | undefined;
  readonly offset: number;
  readonly limit: number;
}

/** One task, or every round of one schedule: they share their instruction, so apart they would crowd out all else. */
interface PastWork {
  /** The newest first. */
  readonly rounds: readonly TaskRecord[];
  /** The round the line is about. */
  readonly shown: TaskRecord;
  readonly score: number;
}

/**
 * Earlier work as lines to pick from, `rows` newest first: by how well it fits the query, else by time. A schedule is one
 * line, about the round that itself says most of what is looked for: what all its rounds were told does not tell them apart.
 */
export function pastWorkPage(rows: readonly TaskRecord[], { query, offset, limit }: PastWorkSearch, clock: Clock): string {
  const series = grouped(rows);
  const wanted = query?.trim();
  const ranker = wanted
    ? textRanker(
        [wanted],
        series.map((rounds) => [about(rounds[0]!), ...rounds.map(said)].join("\n")),
      )
    : undefined;
  const found = series
    .map((rounds) => (ranker ? ranked(rounds, ranker) : { rounds, shown: rounds[0]!, score: 1 }))
    .filter((work) => work.score > 0)
    // Stable, so what fits equally well stays newest first.
    .sort((left, right) => right.score - left.score);
  if (!found.length) return wanted ? "没有找到相关的工作。换个说法再查，或不填 query 按时间列。" : "之前没有在后台做过工作。";
  const page = found.slice(offset, offset + limit);
  if (!page.length) return `一共 ${found.length} 件，没有更多了。`;
  const head = `共 ${found.length} 件，${wanted ? "最相关的在前" : "最近的在前"}，这是第 ${offset + 1}–${offset + page.length} 件：`;
  return [head, ...page.map((work) => line(work, ranker, clock))].join("\n");
}

/** The round of the same schedule before this one. */
export function previousRound(rows: readonly TaskRecord[], row: TaskRecord): TaskRecord | undefined {
  const rounds = rows.filter((other) => seriesOf(other) === seriesOf(row));
  return rounds[rounds.indexOf(row) + 1];
}

function ranked(rounds: readonly TaskRecord[], ranker: TextRanker): PastWork {
  let shown = rounds[0]!;
  let best = ranker.score(said(shown));
  for (const round of rounds.slice(1)) {
    const score = ranker.score(said(round));
    if (score > best) [shown, best] = [round, score];
  }
  return { rounds, shown, score: Math.max(best, ranker.score(`${about(shown)}\n${said(shown)}`)) };
}

function line({ rounds, shown }: PastWork, ranker: TextRanker | undefined, clock: Clock): string {
  const who = shown.agent ?? (shown.kind === "schedule" ? "定时任务" : "主对话的后台任务");
  const what = clip(shown.title ?? shown.instruction.split("\n", 1)[0]!.trim());
  const text = said(shown).replace(/\s+/g, " ").trim();
  // What fits may be the request alone: the line then tells how it came out.
  const outcome = ranker?.score(text) ? ranker.excerpt(text) : clip((shown.result ?? "").replace(/\s+/g, " ").trim());
  const more = rounds.length > 1 ? `；这个计划共 ${rounds.length} 轮${shown === rounds[0] ? "，这是最近一轮" : `，最近一轮 id ${rounds[0]!.id}`}` : "";
  return `- ${formatForModel(shown.updatedAt, clock)} ${who} ${shown.status}：${what}${outcome ? ` → ${outcome}` : ""}（id ${shown.id}${more}）`;
}

function grouped(rows: readonly TaskRecord[]): TaskRecord[][] {
  const groups = new Map<string, TaskRecord[]>();
  for (const row of rows) {
    const key = seriesOf(row);
    const rounds = groups.get(key);
    if (rounds) rounds.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

/** A schedule's rounds are keyed `schedule:<schedule>:<occurrence>`. */
const seriesOf = (row: TaskRecord) => (row.kind === "schedule" ? row.key.split(":", 2).join(":") : row.id);

/** What it was asked for; the same in every round of a schedule. */
const about = (row: TaskRecord) => [row.title, row.instruction].filter(Boolean).join("\n");

/** What this one alone has: what it was told later, and how it came out. */
const said = (row: TaskRecord) => [...(row.updates ?? []), row.result].filter(Boolean).join("\n");

function clip(text: string): string {
  const points = Array.from(text);
  return points.length > LINE_POINTS ? `${points.slice(0, LINE_POINTS).join("")}…` : text;
}
