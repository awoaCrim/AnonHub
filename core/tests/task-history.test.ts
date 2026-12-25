import { manualClock } from "@yesimbot/foundation";
import { expect, it } from "vitest";

import { pastWorkPage, previousRound } from "../src/tasks/history.js";
import type { TaskRecord } from "../src/tasks/store.js";

const START = Date.UTC(2026, 11, 25);
const clock = manualClock(START);
let minutes = 0;
const row = (values: Partial<TaskRecord> & Pick<TaskRecord, "id">): TaskRecord =>
  ({ key: values.id, kind: "task", status: "succeeded", instruction: "", updatedAt: START + minutes++ * 60_000, ...values }) as TaskRecord;

const PLAN = "每 30 分钟检查：la9929 上 AGY 凭证的周额度、磁盘、签到";
const round = (id: string, result: string) => row({ id, key: `schedule:heart:${id}`, kind: "schedule", title: "心跳计划", instruction: PLAN, result });

/** Newest first, as the caller lists them. */
const rows = [
  row({ id: "fix", agent: "运维", instruction: "修 la9929 的 AGY 凭证", result: "AGY 凭证过期，在 la9929 重新登录后恢复，新凭证 90 天后到期。" }),
  row({ id: "other", agent: "查价", instruction: "查显卡价格", result: "最低 3999。" }),
  ...Array.from({ length: 30 }, (_, index) => round(`r${index}`, "检查完成，一切正常。")),
  round("bad", `${"检查完成，磁盘和签到正常。".repeat(20)}AGY 凭证在 la9929 上读不到，已跳过。`),
  ...Array.from({ length: 30 }, (_, index) => round(`s${index}`, "检查完成，一切正常。")),
].reverse();
const search = (query?: string, offset = 0, limit = 20) => pastWorkPage(rows, { query, offset, limit }, clock).split("\n");

it("puts what the query is about first, and a schedule in one line with the round that says it", () => {
  const [head, ...lines] = search("la9929 AGY 凭证");
  expect(head).toBe("共 2 件，最相关的在前，这是第 1–2 件：");
  const heartbeat = lines.find((line) => line.includes("心跳计划"))!;
  expect(lines.find((line) => line.includes("id fix"))).toContain("运维 succeeded：修 la9929 的 AGY 凭证 → AGY 凭证过期，在 la9929 重新登录后恢复");
  // The part that fits, not the round's opening words.
  expect(heartbeat).toContain("AGY 凭证在 la9929 上读不到，已跳过。（id bad；这个计划共 61 轮，最近一轮 id s29）");
});

it("finds work by some of the words, and says so when nothing fits", () => {
  expect(search("显卡 多少钱")[1]).toContain("id other");
  expect(search("量子计算")).toEqual(["没有找到相关的工作。换个说法再查，或不填 query 按时间列。"]);
});

it("lists by time without a query, a schedule once, and pages", () => {
  const [head, ...lines] = search(undefined, 0, 2);
  expect(head).toBe("共 3 件，最近的在前，这是第 1–2 件：");
  expect(lines[0]).toContain("（id s29；这个计划共 61 轮，这是最近一轮）");
  expect(lines[1]).toContain("id other");
  expect(search(undefined, 2, 2)[1]).toContain("id fix");
  expect(search(undefined, 9)).toEqual(["一共 3 件，没有更多了。"]);
});

it("walks a schedule back round by round", () => {
  const at = (id: string) => rows.find((item) => item.id === id)!;
  expect(previousRound(rows, at("s0"))?.id).toBe("bad");
  expect(previousRound(rows, at("r0"))).toBeUndefined();
  expect(previousRound(rows, at("fix"))).toBeUndefined();
});
