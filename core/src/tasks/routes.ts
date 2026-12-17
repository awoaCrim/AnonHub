import type { ModelFailure } from "@yesimbot/agent-runtime";
import type { Clock } from "@yesimbot/foundation";

/** Failures that say the model, not the request, is the trouble: another model of the route may answer. */
const ROUTED_FAILURES: ReadonlySet<ModelFailure> = new Set(["authentication", "permission", "quota", "rate_limit", "unavailable", "network", "timeout"]);

/**
 * A named route (user, 2026-12-17, after CLIProxyAPI's alias pools): one name a bot's model can be, standing for
 * models in order. Work goes to the first one not resting; one that fails rests a while and the work goes on with the
 * next.
 */
export interface TaskRoute {
  readonly name: string;
  readonly models: readonly string[];
}

/** Which models of the routes are resting after a failure, and until when. Shared by every task, kept in memory. */
export class RouteCooldowns {
  private readonly until = new Map<string, number>();
  constructor(private readonly clock: Clock) {}
  /** Fill-first: the first model not resting; when all are, the one back soonest. `except` is never chosen. */
  pick(models: readonly string[], except?: string): string | undefined {
    const now = this.clock.now();
    const open = models.filter((model) => model !== except);
    return open.find((model) => (this.until.get(model) ?? 0) <= now) ?? (except ? undefined : [...open].sort((a, b) => this.rest(a) - this.rest(b))[0]);
  }
  rest(model: string): number {
    return this.until.get(model) ?? 0;
  }
  cool(model: string, ms: number) {
    this.until.set(model, this.clock.now() + ms);
  }
}

export function routedFailure(kind: string | undefined): boolean {
  return ROUTED_FAILURES.has(kind as ModelFailure);
}
