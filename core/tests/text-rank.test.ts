import { expect, it } from "vitest";

import { textRanker } from "../src/conversations/text-rank.js";

const best = (wordings: string[], corpus: string[]) => {
  const ranker = textRanker(wordings, corpus);
  return corpus
    .map((text) => ({ text, score: ranker.score(text) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score)
    .map((item) => item.text);
};

it("finds what was said under another name once the other name is given", () => {
  const corpus = ["GPU 的报价是六千八", "今天天气不错", "周五去看电影"];
  expect(best(["显卡价格"], corpus)).toEqual([]);
  expect(best(["显卡价格", "GPU 报价", "gpu"], corpus)).toEqual([corpus[0]]);
});

it("ranks by the wording a text fits best, so more wordings never push a good match down", () => {
  const corpus = ["服务器要换新的", "路由器重启后就好了", "路由器"];
  expect(best(["路由器重启", "网关重启", "软路由断网"], corpus)[0]).toBe("路由器重启后就好了");
});

it("puts a text with the fuller wording before one with only the short one, and finds signs without words", () => {
  const corpus = ["GPU 用二手的", "GPU 报价六千八", "收到👌"];
  expect(best(["GPU 报价", "GPU"], corpus)).toEqual([corpus[1], corpus[0]]);
  expect(best(["👌"], corpus)).toEqual([corpus[2]]);
});

it("lets words most texts hold weigh little", () => {
  const corpus = ["之前说的那个事", "之前说的另一个事", "之前说的都行", "端口映射写错了"];
  expect(best(["之前说的端口"], corpus)[0]).toBe("端口映射写错了");
});

it("treats case and full-width forms alike, and cuts a long text around what matched", () => {
  const long = `${"前".repeat(200)}ＮＡＳ 的地址改了${"后".repeat(200)}`;
  const ranker = textRanker(["nas"], [long]);
  expect(ranker.score(long)).toBeGreaterThan(0);
  const excerpt = ranker.excerpt(long);
  expect(excerpt).toContain("ＮＡＳ 的地址改了");
  expect([...excerpt].length).toBe(122);
  expect(ranker.excerpt("短句")).toBe("短句");
});

it("cuts around what matched also behind signs that folding makes longer or joins", () => {
  for (const sign of ["℃", "ﬁ", "Ⅲ", "e\u0301", "👨‍👩‍👧"]) {
    const long = `${sign.repeat(60)}${"前".repeat(200)}端口映射写错了${"后".repeat(200)}`;
    const excerpt = textRanker(["端口映射"], [long]).excerpt(long);
    expect(excerpt).toContain("端口映射写错了");
    expect([...excerpt].indexOf("端")).toBe(41);
  }
});
