import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3CallOptions, LanguageModelV3GenerateResult, LanguageModelV3StreamPart, LanguageModelV3StreamResult } from "@ai-sdk/provider";
import { systemClock } from "@yesimbot/foundation";
import { describe, expect, it } from "vitest";

import { moduleConfig, type Config } from "../src/config.js";
import { Guard, type GuardFind } from "../src/guard.js";
import { Masker, pendingTail } from "../src/masker.js";
import { privacyMiddleware } from "../src/middleware.js";
import { Privacy } from "../src/privacy.js";
import { findByRules } from "../src/rules.js";

// All values below are made up.
const KEY = "sk-proj-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
const config = (overrides: Partial<Config> = {}): Config => ({ ...moduleConfig.schema.parse({}), ...overrides });
const masker = () => new Masker(new Uint8Array(32).fill(7));
const values = (text: string, options: Partial<Parameters<typeof findByRules>[1]> = {}) =>
  findByRules(text, { secrets: true, personal: new Set(), words: [], ...options }).map((span) => `${span.kind} ${text.slice(span.start, span.end)}`);

describe("rules", () => {
  it("finds keys, tokens, URL passwords and assignments, and leaves ordinary code alone", () => {
    expect(values(`OPENAI_API_KEY=${KEY}`)).toContain(`API_KEY ${KEY}`);
    expect(values("Authorization: Bearer abcdefghijklmnop1234")).toEqual(["TOKEN abcdefghijklmnop1234"]);
    expect(values("postgres://admin:s3cretpw@db.example.com/app")).toEqual(["PASSWORD s3cretpw"]);
    expect(values('{"password": "hunter2-xyz"}')).toEqual(["PASSWORD hunter2-xyz"]);
    expect(values("服务器密码是 Qwe!2345678")).toEqual(["PASSWORD Qwe!2345678"]);
    expect(values("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA\n-----END OPENSSH PRIVATE KEY-----")[0]).toMatch(/^PRIVATE_KEY -----BEGIN/);
    expect(values('{"access_token":"a1b2c3d4e5f6","refresh_token":"f6e5d4c3b2a1"}')).toEqual(["PASSWORD a1b2c3d4e5f6", "PASSWORD f6e5d4c3b2a1"]);
    // JSON inside a JSON string.
    expect(values(String.raw`{\"access_token\":\"a1b2c3d4e5f6\"}`)).toEqual(["PASSWORD a1b2c3d4e5f6"]);
    expect(values("Set-Cookie: session=abcdef123456; Path=/; HttpOnly")).toEqual(["COOKIE session=abcdef123456; Path=/"]);
    expect(values("Cookie: sid=abcdef123; theme=dark")).toEqual(["COOKIE sid=abcdef123; theme=dark"]);
    expect(values("账号 demo 密码 Qwe12345")).toEqual(["PASSWORD Qwe12345"]);
    expect(values("密码 manager 和 cookie: 不要写进去")).toEqual([]);
    expect(values("password: string; token = process.env.TOKEN")).toEqual([]);
    expect(values(`OPENAI_API_KEY=${KEY}`, { secrets: false })).toEqual([]);
  });

  it("finds the personal data chosen, checking ID and card numbers", () => {
    const text = "邮箱 li.lei@example.com，手机 138 1234 5678，身份证 11010519491231002X，卡号 4111 1111 1111 1111，订单 4111111111111112";
    expect(values(text)).toEqual([]);
    expect(values(text, { secrets: false, personal: new Set(["email", "phone", "id_card", "bank_card"]) })).toEqual([
      "EMAIL li.lei@example.com",
      "PHONE 138 1234 5678",
      "ID_CARD 11010519491231002X",
      "BANK_CARD 4111 1111 1111 1111",
    ]);
    expect(values("身份证 110105194912310021", { personal: new Set(["id_card"]) })).toEqual([]);
    expect(values("项目代号 Nightjar 下周上线", { words: ["Nightjar"] })).toEqual(["WORD Nightjar"]);
  });
});

// Production, 2026-12-23: the model marked `pw` and `22`, and every word and number holding them was broken up.
describe("ordinary words and numbers", () => {
  const found = (text: string, label: string, value: string) => {
    const start = text.indexOf(value);
    const guard = { find: async () => [{ start, end: start + value.length, label, score: 0.99 }] } as unknown as Guard;
    const all = config({ personal: ["phone", "bank_card", "ip", "url"] });
    return new Privacy(all, masker(), { guard, clock: systemClock() }).maskAll([text]).then(([out]) => out);
  };

  it("leaves what cannot be a value of the kind the model says", async () => {
    for (const [text, label, value] of [
      ["用 pwsh 打开，再执行 pwd", "common_secret", "pw"],
      ["amber 主题", "common_secret", "amber"],
      ["ssh 端口 22，耗时 1797998222", "ip_address", "22"],
      ["http 127.0.0.1 正常", "ip_address", "127.0.0.1"],
      ["营收 104.8 亿", "ip_address", "104.8"],
      ["共 999 999 条", "phone", "999 999"],
      ["看 artifact://render/0a1b", "url", "artifact://render/0a1b"],
      ["开 http://127.0.0.1:8080/x", "url", "http://127.0.0.1:8080/x"],
    ] as const)
      expect(await found(text, label, value)).toBe(text);
    expect(await found("服务器 203.0.113.9 在线", "ip_address", "203.0.113.9")).toMatch(/^服务器 \{\{IP_[a-z2-7]{8}\}\} 在线$/);
    expect(await found("看 https://demo.example.com/a", "url", "https://demo.example.com/a")).toMatch(/^看 \{\{URL_/);
    // Found in part, masked whole.
    expect(await found("暗号 hunter2abc9 记好", "common_secret", "hunter2a")).toMatch(/^暗号 \{\{SECRET_[a-z2-7]{8}\}\} 记好$/);
  });

  it("masks a known number or word only where it stands alone", () => {
    const m = masker();
    m.placeholder("IP", "10.1.2.3");
    m.placeholder("PHONE", "13812345678");
    m.placeholder("PASSWORD", "monkey");
    m.placeholder("PASSWORD", "abc12345");
    const text = "110.1.2.34 0.13812345678 913812345678 monkeys";
    expect(m.mask(text, [])).toBe(text);
    expect(m.mask("10.1.2.3:80 13812345678。 monkey -pabc12345", [])).toMatch(
      /^\{\{IP_\w+\}\}:80 \{\{PHONE_\w+\}\}。 \{\{PASSWORD_\w+\}\} -p\{\{PASSWORD_\w+\}\}$/,
    );
  });

  it("does not take decimals, post IDs or a working directory for cards, phones or passwords", () => {
    const personal = new Set(["phone", "bank_card", "id_card"]);
    expect(values("0.4111111111111111 和 0.13812345678", { personal })).toEqual([]);
    expect(values("帖子 1000000000000000009", { personal })).toEqual([]);
    expect(values('{"pwd":"/home/demo/work"}')).toEqual([]);
  });
});

describe("masker", () => {
  it("gives a value the same placeholder every time and masks it wherever it comes back", () => {
    const m = masker();
    const first = m.mask(`key ${KEY}`, [{ start: 4, end: 4 + KEY.length, kind: "API_KEY" }]);
    expect(first).toMatch(/^key \{\{API_KEY_[a-z2-7]{8}\}\}$/);
    // A later text with the value and no rule around it.
    expect(m.mask(`用的还是 ${KEY} 吗`, [])).toBe(`用的还是 ${first.slice(4)} 吗`);
    expect(masker().mask(`key ${KEY}`, [{ start: 4, end: 4 + KEY.length, kind: "API_KEY" }])).toBe(first);
    expect(m.unmask(`换成 ${first.slice(4)} 了，{{EMAIL_zzzzzzzz}} 不认识`)).toBe(`换成 ${KEY} 了，{{EMAIL_zzzzzzzz}} 不认识`);
  });

  it("writes a value back escaped inside JSON, and keeps the longer of two overlapping values", () => {
    const m = masker();
    const quoted = m.placeholder("PASSWORD", 'pa"ss\\word');
    expect(JSON.parse(m.unmask(`{"password":"${quoted}"}`, (value) => JSON.stringify(value).slice(1, -1)))).toEqual({ password: 'pa"ss\\word' });
    expect(
      m.mask("北京市海淀区中关村大街 27 号", [
        { start: 0, end: 3, kind: "ADDRESS" },
        { start: 0, end: 16, kind: "ADDRESS" },
      ]),
    ).toMatch(/^\{\{ADDRESS_[a-z2-7]{8}\}\}$/);
  });

  it("holds back only what can still become a placeholder", () => {
    expect(pendingTail("hello {{API_KEY_k3")).toBe(12);
    expect(pendingTail("hello {")).toBe(1);
    expect(pendingTail("a {{X_abcdefgh}} done")).toBe(0);
    expect(pendingTail("代码 {a: 1}")).toBe(0);
  });
});

describe("model requests", () => {
  const call = (prompt: LanguageModelV3CallOptions["prompt"]) => ({ prompt }) as LanguageModelV3CallOptions;

  it("masks every text of a request and keeps ids, names and media", async () => {
    const privacy = new Privacy(config({ personal: ["email"] }), masker(), { clock: systemClock() });
    const middleware = privacyMiddleware(() => privacy);
    const image = new Uint8Array([1, 2, 3]);
    const { prompt } = await middleware.transformParams!({
      type: "stream",
      model: {} as never,
      params: call([
        { role: "system", content: "主人的邮箱是 owner@example.com" },
        {
          role: "user",
          content: [
            { type: "text", text: `我的 key 是 ${KEY}` },
            { type: "file", mediaType: "image/png", data: image },
          ],
        },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call-1", toolName: "send_message", input: { text: `收到 ${KEY}` } }] },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "call-1", toolName: "send_message", output: { type: "json", value: { echo: "owner@example.com" } } }],
        },
      ]),
    });
    const text = JSON.stringify(prompt);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("owner@example.com");
    expect(text).toContain('"toolCallId":"call-1"');
    expect(text).toContain('"toolName":"send_message"');
    expect((prompt[1]!.content as Array<{ data?: unknown }>)[1]!.data).toBe(image);
  });

  it("puts the values back in a whole answer and in tool calls", async () => {
    const privacy = new Privacy(config(), masker(), { clock: systemClock() });
    const placeholder = privacy.masker.placeholder("PASSWORD", 'a"b-secret');
    const result = await privacyMiddleware(() => privacy).wrapGenerate!({
      doGenerate: async () =>
        ({
          content: [
            { type: "text", text: `密码是 ${placeholder}` },
            { type: "tool-call", toolCallId: "c", toolName: "send_message", input: JSON.stringify({ text: `密码 ${placeholder}` }) },
          ],
        }) as unknown as LanguageModelV3GenerateResult,
      doStream: async () => ({}) as never,
      params: call([]),
      model: {} as never,
    });
    expect(result.content[0]).toMatchObject({ text: '密码是 a"b-secret' });
    expect(JSON.parse((result.content[1] as { input: string }).input)).toEqual({ text: '密码 a"b-secret' });
  });

  it("puts a placeholder split across stream pieces back whole", async () => {
    const privacy = new Privacy(config(), masker(), { clock: systemClock() });
    const placeholder = privacy.masker.placeholder("API_KEY", KEY);
    const pieces: LanguageModelV3StreamPart[] = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: `新的 key：${placeholder.slice(0, 9)}` },
      { type: "text-delta", id: "t", delta: `${placeholder.slice(9)} 已经换好` },
      { type: "text-delta", id: "t", delta: " {" },
      { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: {} as never },
    ];
    const { stream } = await privacyMiddleware(() => privacy).wrapStream!({
      doStream: async () => ({ stream: new ReadableStream({ start: (c) => (pieces.forEach((p) => c.enqueue(p)), c.close()) }) }) as LanguageModelV3StreamResult,
      doGenerate: async () => ({}) as never,
      params: call([]),
      model: {} as never,
    });
    const out: LanguageModelV3StreamPart[] = [];
    for await (const part of stream as unknown as AsyncIterable<LanguageModelV3StreamPart>) out.push(part);
    const text = out.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("");
    expect(text).toBe(`新的 key：${KEY} 已经换好 {`);
    expect(out.at(-2)).toEqual({ type: "text-end", id: "t" });
  });

  it("uses the model's finds of the kinds switched on, above the threshold", async () => {
    const finds: GuardFind[] = [
      { start: 3, end: 5, label: "private_person", score: 0.99 },
      { start: 9, end: 19, label: "common_secret", score: 0.95 },
      { start: 0, end: 2, label: "private_person", score: 0.5 },
    ];
    const guard = { find: async () => finds } as unknown as Guard;
    const text = "请联系张伟，暗号 hunter2abc";
    expect(await new Privacy(config(), masker(), { guard, clock: systemClock() }).maskAll([text])).toEqual([
      expect.stringMatching(/^请联系张伟，暗号 \{\{SECRET_[a-z2-7]{8}\}\}$/),
    ]);
    expect(await new Privacy(config({ personal: ["name"] }), masker(), { guard, clock: systemClock() }).maskAll([text])).toEqual([
      expect.stringMatching(/^请联系\{\{NAME_[a-z2-7]{8}\}\}，暗号 \{\{SECRET_/),
    ]);
  });
});

describe("settings page", () => {
  it("counts the different values masked in the last day, and previews without remembering or counting", async () => {
    let now = 1_000_000;
    let told = 0;
    const m = masker();
    const privacy = new Privacy(config({ personal: ["email"] }), m, { clock: { now: () => now } as never, onMasked: () => told++ });
    // The whole conversation goes again with every request: the key is one value, however often it is sent.
    await privacy.maskAll([`key ${KEY}`]);
    await privacy.maskAll([`key ${KEY}`, "邮箱 a@example.com，再说一次 b@example.com"]);
    expect(privacy.snapshot()).toEqual({
      masked: [
        { label: "邮箱", count: 2 },
        { label: "密钥", count: 1 },
      ],
      lastAt: now,
    });
    expect(told).toBe(2);

    const known = m.size;
    expect(await privacy.preview(`试试 ${KEY} 和 c@example.com`)).toMatch(/^试试 \{\{API_KEY_[a-z2-7]{8}\}\} 和 \{\{EMAIL_[a-z2-7]{8}\}\}$/);
    expect(m.size).toBe(known);
    expect(privacy.snapshot().masked).toEqual([
      { label: "邮箱", count: 2 },
      { label: "密钥", count: 1 },
    ]);

    now += 24 * 3_600_000 + 1;
    expect(privacy.snapshot()).toEqual({ masked: [] });
    // With the model on, its state is part of the page.
    const guard = { state: "failed", failure: "HTTP 404", find: async () => [] } as unknown as Guard;
    expect(new Privacy(config({ model: true }), masker(), { guard, clock: systemClock() }).snapshot().model).toEqual({ state: "failed", error: "HTTP 404" });
  });
});

describe("local model unavailable", () => {
  it("holds requests back while it cannot be fetched, and tries again only after a while", async () => {
    const dir = await mkdtemp(join(tmpdir(), "privacy-guard-"));
    let now = 1_000_000;
    // Nothing listens there: the download fails at once.
    const guard = new Guard({ dir, source: "https://127.0.0.1:9", clock: { now: () => now } as never });
    try {
      await expect(guard.find("请联系张伟")).rejects.toMatchObject({ code: "privacy_model_unavailable" });
      expect(guard.state).toBe("failed");
      // Held back at once, with no new download, until ten minutes have passed.
      const started = performance.now();
      await expect(guard.find("还是张伟")).rejects.toMatchObject({ code: "privacy_model_unavailable" });
      expect(performance.now() - started).toBeLessThan(50);
      now += 10 * 60_000;
      const retry = guard.find("再试一次");
      expect(guard.state).toBe("loading");
      await expect(retry).rejects.toMatchObject({ code: "privacy_model_unavailable" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends nothing when the model cannot look at the request", async () => {
    const guard = { find: async () => Promise.reject(Object.assign(new Error("unavailable"), { code: "privacy_model_unavailable" })) } as unknown as Guard;
    const privacy = new Privacy(config({ model: true }), masker(), { guard, clock: systemClock() });
    await expect(
      privacyMiddleware(() => privacy).transformParams!({
        type: "stream",
        model: {} as never,
        params: { prompt: [{ role: "system", content: "你好" }] } as never,
      }),
    ).rejects.toMatchObject({ code: "privacy_model_unavailable" });
    // With nothing it would look for (secrets and personal data off), the model is not asked.
    const off = new Privacy(config({ secrets: false, words: ["Nightjar"] }), masker(), { guard, clock: systemClock() });
    expect(await off.maskAll(["Nightjar 上线"])).toEqual([expect.stringMatching(/^\{\{WORD_/)]);
  });
});

// The model's own files (int8/ of astrlink-guard): YESIMBOT_GUARD_DIR=<dir with astrlink-guard-7216b6a3b897/>.
const guardDir = process.env.YESIMBOT_GUARD_DIR;
describe.skipIf(!guardDir || !existsSync(`${guardDir}/astrlink-guard-7216b6a3b897/model_int8.onnx`))("local model", () => {
  it("finds what the model card's examples show, at the same places", async () => {
    const guard = new Guard({ dir: guardDir!, source: "https://huggingface.co", clock: systemClock() });
    const text = "请联系张伟，电话 13812345678，邮箱 zhangwei@example.com，收货地址：北京市海淀区中关村大街 27 号。";
    const finds = (await guard.find(text))!.map((find) => `${find.label} ${text.slice(find.start, find.end)}`);
    expect(finds).toEqual(["private_person 张伟", "phone 13812345678", "email zhangwei@example.com", "private_address 北京市海淀区中关村大街 27 号"]);
    // Past one 512-token window, with full-width text and emoji before the value.
    const long = `${"小明：今天天气不错，我们去公园吧。😀 ＡＢＣ ".repeat(80)}王芳的生日是 1992 年 7 月 8 日`;
    const late = (await guard.find(long))!.map((find) => `${find.label} ${long.slice(find.start, find.end)}`);
    expect(late).toContain("private_person 王芳");
    expect(late).toContain("private_date 1992 年 7 月 8 日");
    // Text the tokenizer normalizes or cannot read still lines up (a refusal would hold the request back).
    for (const odd of [
      "e\u0301te\u0301 cafe\u0301",
      "zero\u200bwidth\u200djoin",
      "tab\there\r\nwin",
      "👨‍👩‍👧 家庭 🇨🇳",
      "ﾊﾝｶｸ ｶﾀｶﾅ ①②③ ㈱ ℡",
      "مرحبا بالعالم",
      "\u0000ctrl\u0007bell",
      "▁literal▁marker",
      "🀄️ 𠀀𠀁 𪚥",
      "１２３ ＡＢＣ　全角空格",
      "  leading spaces 123   456  ",
      "x".repeat(3000),
      '<at id="123"/> [CURRENT_MESSAGE] {{API_KEY_abcdefgh}}',
      "\ud800 lone surrogate",
      // Binary log bytes read as text: unknown pieces in a row, before the same known one.
      "G\"߮ Ǵ   3     6' /ݦ Z",
      "ﾊ߮߮�ݦӴӴ\u0007 ߮ZZ�",
    ])
      expect(await guard.find(odd)).toBeInstanceOf(Array);
  }, 60_000);
});

// Production, 2026-12-20: a busy host forgot the values of answers still streaming, and their placeholders reached the tools.
it("keeps every value masked within the last hour, past its limit", () => {
  let now = 0;
  const small = new Masker(new Uint8Array(32).fill(7), 2, { now: () => now });
  const placeholders = ["a@x.io", "b@x.io", "c@x.io"].map((value) => small.placeholder("EMAIL", value));
  expect(placeholders.map((placeholder) => small.unmask(placeholder))).toEqual(["a@x.io", "b@x.io", "c@x.io"]);
  now = 2 * 60 * 60 * 1000;
  small.placeholder("EMAIL", "d@x.io");
  expect(small.unmask(placeholders[0]!)).toBe(placeholders[0]);
  expect(small.size).toBe(2);
});
