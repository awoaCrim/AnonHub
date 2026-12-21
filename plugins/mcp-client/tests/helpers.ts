import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeStateDb, configureStorage, manualClock, type Clock } from "@yesimbot/foundation";

import { Approvals, type ApprovalRecord } from "../../../core/src/approvals/index.js";
import type { Config } from "../src/config.js";
import { McpService } from "../src/service.js";

/** What the tests' fake host context offers Core, in the shape the service takes. */
interface FakeContext {
  readonly yesimbot: {
    identity: { conversation(scope: never): Promise<never> };
    resource: { get(scope: never): Promise<never> };
    agent: { use(plugin: never): () => void };
  };
}

/** Approvals in a fresh, empty database of their own. */
export function testApprovals(decided: (record: ApprovalRecord) => Promise<void> = async () => {}): Approvals {
  closeStateDb();
  configureStorage({ dataRoot: mkdtempSync(join(tmpdir(), "mcp-approvals-")) });
  return new Approvals(manualClock(Date.UTC(2026, 10, 24)), decided);
}

/** The service on a fake host. The clock starts at a fixed instant. */
export function createService(
  ctx: FakeContext,
  config: Config,
  clock: Clock = manualClock(Date.UTC(2026, 10, 24)),
  approvals: Approvals = testApprovals(),
): McpService {
  return new McpService(
    config,
    {
      conversation: (scope) => ctx.yesimbot.identity.conversation(scope as never),
      resources: (scope) => ctx.yesimbot.resource.get(scope as never),
      publish: (plugin) => ctx.yesimbot.agent.use(plugin as never),
      approvals,
    },
    clock,
  );
}
