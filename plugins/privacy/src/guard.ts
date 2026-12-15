import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { Tokenizer } from "@huggingface/tokenizers";
import { AppError, contentHash, httpFetch, logger, writeFileAtomic, type Clock } from "@yesimbot/foundation";
import type { InferenceSession } from "onnxruntime-node";

import { PRIVACY_ERRORS } from "./errors.js";

const log = logger("privacy.guard");

/**
 * AstrLink Guard (QuantumNous/astrlink-guard, Apache-2.0): a 37 MB int8 token classifier for Chinese and English that
 * finds names, addresses, accounts and credentials in free text, which no rule can. magpie runs the same model
 * (internal/pii/astrlink.go). Its files are fetched at the revision their sha256 were pinned at (v0.1.3, from the
 * publisher's own listing) when the model is switched on, and run on the CPU with ONNX Runtime.
 */
const REVISION = "7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4";
const FILES = [
  { path: "int8/model_int8.onnx", size: 330_781, sha256: "0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a" },
  { path: "int8/model_int8.onnx_data", size: 37_124_608, sha256: "0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067" },
  { path: "int8/tokenizer.json", size: 1_502_881, sha256: "0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4" },
] as const;
/** The model's BIO labels (int8/config.json id2label). */
const LABELS = [
  "O",
  "B-email",
  "I-email",
  "B-phone",
  "I-phone",
  "B-account",
  "I-account",
  "B-payment_card",
  "I-payment_card",
  "B-ip_address",
  "I-ip_address",
  "B-url",
  "I-url",
  "B-common_secret",
  "I-common_secret",
  "B-private_address",
  "I-private_address",
  "B-private_date",
  "I-private_date",
  "B-private_person",
  "I-private_person",
] as const;
const TOKENIZER_CONFIG = {
  model_max_length: 512,
  bos_token: "<s>",
  eos_token: "</s>",
  unk_token: "<unk>",
  pad_token: "<pad>",
  tokenizer_class: "XLMRobertaTokenizerFast",
};
const BOS = 0;
const EOS = 2;
const UNK = 3;
/** 512 tokens a window, `<s>` and `</s>` included, overlapping by 128 (the model card's long-input rule). */
const WINDOW = 510;
const OVERLAP = 128;
/** After a failed download or load, requests are held back at once for this long; the next one after it tries again (magpie's retryAfter). */
const RETRY_MS = 10 * 60_000;
const CACHE_ENTRIES = 8_192;
const GRAPHEMES = new Intl.Segmenter("und", { granularity: "grapheme" });

export type GuardState = "idle" | "loading" | "ready" | "failed";

/** What the model found: `text.slice(start, end)` is a value of `label` (`private_person`, `common_secret`, …). */
export interface GuardFind {
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly score: number;
}

interface Loaded {
  readonly tokenizer: Tokenizer;
  readonly session: InferenceSession;
  readonly tensor: typeof import("onnxruntime-node").Tensor;
}

export class Guard {
  private readonly dir: string;
  private readonly source: string;
  private readonly clock: Clock;
  private loading?: Promise<Loaded | undefined>;
  private failedAt = 0;
  /** Why the last download or load failed. */
  failure?: string;
  private readonly onChange?: () => void;
  private loaded?: Loaded;
  /** Runs one inference at a time: requests queue here instead of fighting for the CPU. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Finds by text hash, most recent last: a conversation's earlier texts come back with every request. */
  private readonly cache = new Map<string, GuardFind[]>();
  private readonly normalized = new Map<string, string>();
  state: GuardState = "idle";

  constructor(options: { dir: string; source: string; clock: Clock; onChange?: () => void }) {
    this.onChange = options.onChange;
    this.dir = join(options.dir, `astrlink-guard-${REVISION.slice(0, 12)}`);
    this.source = options.source.replace(/\/+$/, "");
    this.clock = options.clock;
  }

  /** Starts fetching and loading the model; requests wait for it. */
  start(): void {
    void this.model();
  }

  /**
   * The model's finds in `text`. A request waits while the model loads; one it cannot serve (download or load failed,
   * text it cannot read) throws, and the request is held back rather than sent with only the rules' masking.
   */
  async find(text: string): Promise<readonly GuardFind[]> {
    const model = await this.model();
    if (!model) throw new AppError(PRIVACY_ERRORS.privacy_model_unavailable, { effect: "none", detail: this.failure });
    if (!/[\p{L}\p{N}]/u.test(text)) return [];
    const key = contentHash(text);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    const run = this.queue.then(() => this.infer(model, text));
    this.queue = run.catch(() => undefined);
    const finds = await run;
    if (!finds) throw new AppError(PRIVACY_ERRORS.privacy_text_unreadable, { effect: "none" });
    this.cache.set(key, finds);
    if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    return finds;
  }

  private model(): Promise<Loaded | undefined> {
    if (this.loaded) return Promise.resolve(this.loaded);
    if (this.loading) return this.loading;
    if (this.state === "failed" && this.clock.now() - this.failedAt < RETRY_MS) return Promise.resolve(undefined);
    this.state = "loading";
    this.onChange?.();
    this.loading = this.load().then(
      (loaded) => {
        this.loaded = loaded;
        this.state = "ready";
        this.loading = undefined;
        this.onChange?.();
        return loaded;
      },
      (error: unknown) => {
        this.state = "failed";
        this.failedAt = this.clock.now();
        this.failure = error instanceof Error ? error.message : String(error);
        this.loading = undefined;
        log.warn("guard.load_failed", { error: this.failure, source: this.source });
        this.onChange?.();
        return undefined;
      },
    );
    return this.loading;
  }

  private async load(): Promise<Loaded> {
    await mkdir(this.dir, { recursive: true });
    for (const file of FILES) {
      const path = join(this.dir, file.path.split("/").at(-1)!);
      const present = await stat(path).then(
        (info) => info.size === file.size,
        () => false,
      );
      if (present) continue;
      const url = `${this.source}/QuantumNous/astrlink-guard/resolve/${REVISION}/${file.path}`;
      log.info("guard.download", { file: file.path, bytes: file.size });
      const response = await httpFetch(url, { purpose: "public", timeoutMs: 15 * 60_000, maxBytes: file.size, maxRedirects: 5 });
      if (!response.ok) {
        await response.cancel();
        throw new Error(`${file.path}: HTTP ${response.status}`);
      }
      const bytes = await response.bytes();
      if (bytes.length !== file.size || contentHash(bytes) !== file.sha256) throw new Error(`${file.path}: not the pinned file`);
      await writeFileAtomic(path, bytes, { mode: 0o644 });
    }
    const [{ Tokenizer }, ort] = await Promise.all([import("@huggingface/tokenizers"), import("onnxruntime-node")]);
    const tokenizer = new Tokenizer(JSON.parse(await readFile(join(this.dir, "tokenizer.json"), "utf8")) as object, TOKENIZER_CONFIG);
    const session = await ort.InferenceSession.create(join(this.dir, "model_int8.onnx"), { executionProviders: ["cpu"], intraOpNumThreads: 2 });
    log.info("guard.ready", { revision: REVISION.slice(0, 12) });
    return { tokenizer, session, tensor: ort.Tensor };
  }

  private async infer(model: Loaded, text: string): Promise<GuardFind[] | undefined> {
    const tokens = this.tokenize(model.tokenizer, text);
    if (!tokens) return undefined;
    const labels = new Int8Array(tokens.ids.length);
    const scores = new Float32Array(tokens.ids.length);
    for (let start = 0; ; start += WINDOW - OVERLAP) {
      const end = Math.min(start + WINDOW, tokens.ids.length);
      const ids = [BOS, ...tokens.ids.slice(start, end), EOS];
      const n = ids.length;
      const feeds = {
        input_ids: new model.tensor("int64", BigInt64Array.from(ids, BigInt), [1, n]),
        attention_mask: new model.tensor("int64", new BigInt64Array(n).fill(1n), [1, n]),
        token_type_ids: new model.tensor("int64", new BigInt64Array(n), [1, n]),
      };
      const logits = (await model.session.run(feeds)).logits!;
      const data = logits.data as Float32Array;
      const width = LABELS.length;
      // A token in two windows takes the label of the one it sits further inside.
      const from = start === 0 ? 0 : start + OVERLAP / 2;
      const to = end === tokens.ids.length ? end : end - OVERLAP / 2;
      for (let i = from; i < to; i++) {
        const row = data.subarray((i - start + 1) * width, (i - start + 2) * width);
        let best = 0;
        for (let k = 1; k < width; k++) if (row[k]! > row[best]!) best = k;
        let sum = 0;
        for (let k = 0; k < width; k++) sum += Math.exp(row[k]! - row[best]!);
        labels[i] = best;
        scores[i] = 1 / sum;
      }
      if (end === tokens.ids.length) break;
    }
    const finds: Array<{ start: number; end: number; label: string; score: number }> = [];
    let current: (typeof finds)[number] | undefined;
    for (let i = 0; i < tokens.ids.length; i++) {
      const [start, end] = tokens.offsets[i]!;
      if (end <= start) continue;
      const [tag, label] = LABELS[labels[i]!]!.split("-") as [string, string | undefined];
      if (tag === "O" || !label) {
        current = undefined;
        continue;
      }
      if (tag === "B" || !current || current.label !== label) {
        current = { start, end, label, score: scores[i]! };
        finds.push(current);
      } else {
        current.end = end;
        current.score = Math.min(current.score, scores[i]!);
      }
    }
    return finds;
  }

  /**
   * The text's token ids, and the characters of `text` each comes from. The JS tokenizer gives no offsets, so they are
   * found here: the text is normalized a character at a time (keeping where each came from) and the tokens are read off
   * it in order. Text where that does not line up (none in 17,398 paragraphs of this repository, nor in combining accents, emoji sequences or full-width text) is refused rather than
   * given wrong places.
   */
  private tokenize(tokenizer: Tokenizer, text: string): { ids: number[]; offsets: Array<[number, number]> } | undefined {
    // A grapheme at a time, as magpie's tokenizer does: `e` and a combining accent normalize together to `é`.
    let normal = "";
    const from: number[] = [];
    const to: number[] = [];
    for (const { segment, index } of GRAPHEMES.segment(text)) {
      let mapped = this.normalized.get(segment);
      if (mapped === undefined) {
        mapped = tokenizer.normalizer ? tokenizer.normalizer.normalize(segment) : segment;
        if (this.normalized.size < 65_536) this.normalized.set(segment, mapped);
      }
      for (let k = 0; k < mapped.length; k++) {
        from.push(index);
        to.push(index + segment.length);
      }
      normal += mapped;
    }
    const encoded = tokenizer.encode(normal, { add_special_tokens: false });
    const ids: number[] = [];
    const offsets: Array<[number, number]> = [];
    let at = 0;
    for (let t = 0; t < encoded.ids.length; t++) {
      const id = encoded.ids[t]!;
      if (id === BOS || id === EOS) continue;
      while (at < normal.length && /\s/.test(normal[at]!)) at++;
      let end: number;
      if (id === UNK) {
        // An unknown piece ends where the next known piece starts, never past whitespace (the tokenizer splits there).
        // Two unknown pieces before the same known one (binary output: `߮ Ǵ 3`) leave the second one empty.
        const next = encoded.tokens.slice(t + 1).find((token, k) => encoded.ids[t + 1 + k]! > UNK && token.replace(/▁/g, ""));
        const found = next ? normal.indexOf(next.replace(/▁/g, ""), at + 1) : normal.length;
        const space = normal.slice(at + 1).search(/\s/);
        end = Math.min(found < 0 ? at : found, space < 0 ? normal.length : at + 1 + space);
      } else {
        const piece = encoded.tokens[t]!.replace(/▁/g, "");
        if (!normal.startsWith(piece, at)) return undefined;
        end = at + piece.length;
      }
      ids.push(id);
      offsets.push(end > at ? [from[at]!, to[end - 1]!] : [from[at] ?? text.length, from[at] ?? text.length]);
      at = end;
    }
    return { ids, offsets };
  }
}
