import { join } from "node:path";

import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Conversation, Extension, Harness, Registry, ToolRegistration } from "@earendil-works/pi-durable";
import type { AgentDiagnostic } from "@yesimbot/agent-runtime";

import { coreModelProvider, CORE_PROVIDER, type CoreModel } from "./models.js";
import { loadPi, type PiModules } from "./runtime.js";

/** What a code mode script's VM may hold. */
const SANDBOX_MEMORY_BYTES = 256 * 1024 * 1024;

/**
 * Tokens of tool declarations a task's prompt carries, the shortest first; the tools past it are listed by name and
 * looked up with `api()`. With none declared a script guessed the arguments or spent calls asking (production
 * 2026-12-23: 472 lookups in 159 sessions, and `description` left out the most frequent error). It fits every tool of a
 * bot given a dozen, and all but the longest of one that has them all.
 */
const DECLARATIONS_BUDGET = 6_000;

export interface PiWorkersOptions {
  /** Where the Harness keeps its database (`pi.sqlite`). */
  readonly directory: string;
  /** Retries of a failed model request before a run ends (Core's `modelRetries`), read at every request. */
  readonly maxRetries: () => number;
}

/**
 * The pi engine of Core's background bots: one Harness over SQLite in the tasks directory. Each running task lends it
 * its model (`useModel`) and its tools (`install`) under its own names; conversations select exactly those and code
 * mode. Conversations outlive tasks: a bot's session in a conversation is one pi conversation, resumed by submitting
 * to it again.
 */
export class PiWorkers {
  private constructor(
    /** pi's packages, for what the tasks build with them. */
    readonly pi: PiModules,
    private readonly models: Map<string, { model: CoreModel; language: LanguageModelV3; failure?: AgentDiagnostic }>,
    readonly harness: Harness,
    private readonly registry: Registry,
    readonly codemode: Extension,
    private readonly sandbox: CodemodeSandbox,
  ) {}

  static async open(options: PiWorkersOptions): Promise<PiWorkers> {
    const pi = await loadPi();
    const lent = new Map<string, { model: CoreModel; language: LanguageModelV3; failure?: AgentDiagnostic }>();
    const models = pi.ai.createModels();
    models.setProvider(
      coreModelProvider(
        {
          models: () => [...lent.values()].map((entry) => entry.model),
          resolve: (id) => {
            const entry = lent.get(id);
            if (!entry) throw new Error(`模型 ${id} 已不在使用中`);
            return entry.language;
          },
          failed: (id, diagnostic) => {
            const entry = lent.get(id);
            if (entry) entry.failure = diagnostic;
          },
        },
        pi.ai,
      ),
    );
    const registry = pi.durable.createRegistry();
    const sandbox = new pi.sandbox.CodemodeSandbox({ memoryLimitBytes: SANDBOX_MEMORY_BYTES });
    const codemode = pi.codemode.createCodemodeExtension({ sandbox, models: false, inlineBudget: DECLARATIONS_BUDGET });
    registry.install(codemode);
    const storage = await pi.sqlite.openNodeSqliteStorage(join(options.directory, "pi.sqlite"));
    const harness = await pi.durable.Harness.open(
      storage,
      {
        models,
        registry,
        settings: {
          // A conversation selects its own extensions; none is shared by default.
          extensions: [codemode],
          get retry() {
            return { maxRetries: options.maxRetries() };
          },
        },
      },
      pi.context.BACKGROUND_CONTEXT,
    );
    return new PiWorkers(pi, lent, harness, registry, codemode, sandbox);
  }

  /** Lends a model to pi under `key` until the returned release. */
  useModel(key: string, language: LanguageModelV3, limits: { contextWindow: number; maxTokens?: number; images: boolean }): () => void {
    this.models.set(key, { model: { id: key, ...limits }, language });
    return () => void this.models.delete(key);
  }

  /** How the latest failed request of a lent model was classified. */
  failure(key: string): AgentDiagnostic | undefined {
    return this.models.get(key)?.failure;
  }

  /** Installs (or replaces) an extension of a task; its conversation selects it by name. */
  install(extension: Extension): () => void {
    this.registry.install(extension);
    return () => this.registry.uninstall(extension);
  }

  /** The tool the model writes scripts with. */
  get codemodeTool(): ToolRegistration {
    return this.codemode.tools!.find((tool) => tool.name === this.pi.codemode.CODEMODE_TOOL_NAME)!;
  }

  /** An existing conversation, or a new one when `id` is absent or gone, which starts with `history`. */
  async conversation(id: string | undefined, history: readonly Message[] = [], context: Context = this.pi.context.BACKGROUND_CONTEXT): Promise<Conversation> {
    const { AssistantEntry, ToolResultEntry, UserEntry } = this.pi.durable;
    const known = id ? await this.harness.conversation(id as never, context) : undefined;
    return (
      known ??
      (await this.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          init: async (tx, conversationId) => {
            for (const message of history) {
              if (message.role === "toolResult") await tx.appendEntry(ToolResultEntry, conversationId, { model: [message], data: { diagnostics: [] } });
              else if (message.role === "user" || message.role === "assistant")
                await tx.appendEntry(message.role === "user" ? UserEntry : AssistantEntry, conversationId, { model: [message] });
            }
          },
        },
        context,
      ))
    );
  }

  modelRef(key: string) {
    return { provider: CORE_PROVIDER, modelId: key };
  }

  async close() {
    await this.harness.close(this.pi.context.BACKGROUND_CONTEXT);
    await this.sandbox.close();
  }
}
