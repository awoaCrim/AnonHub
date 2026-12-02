import { renderToString } from "@vue/server-renderer";
import { expect, it, vi } from "vitest";
import * as vue from "vue";

import LimitedList from "../web/src/components/LimitedList.vue";

// Reka's portal only mounts in a browser, so the dialog parts render inline here; LimitedList's own logic is what is under test.
vi.mock("../web/src/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const part = (tag: string) =>
    defineComponent({
      setup:
        (_props, { slots }) =>
        () =>
          h(tag, slots.default?.()),
    });
  const Dialog = defineComponent({
    props: { open: Boolean },
    setup:
      (props, { slots }) =>
      () =>
        props.open ? h("div", { class: "dialog" }, slots.default?.()) : null,
  });
  return { Dialog, DialogContent: part("section"), DialogHeader: part("header"), DialogTitle: part("h2") };
});

const items = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `t${index + 1}`, title: `任务${index + 1}` }));

/** Teleported content (the dialog) lands in `ctx.teleports`, keyed by target. */
async function render(list: Array<{ id: string; title: string }>, open = false) {
  const ctx: { teleports?: Record<string, string> } = {};
  const html = await renderToString(
    vue.createSSRApp({
      render: () =>
        vue.h(
          LimitedList,
          { items: list, buttonLabel: `查看全部 ${list.length} 项`, dialogTitle: `全部 · ${list.length}`, open },
          { row: ({ item }: { item: { title: string } }) => vue.h("button", { class: "row" }, item.title) },
        ),
    }),
    ctx,
  );
  return html + Object.values(ctx.teleports ?? {}).join("");
}
const rows = (html: string) => [...html.matchAll(/<button class="row">([^<]+)<\/button>/g)].map((match) => match[1]);

it("shows five rows and a view-all button when there are more", async () => {
  const html = await render(items(7));
  expect(rows(html)).toEqual(["任务1", "任务2", "任务3", "任务4", "任务5"]);
  expect(html).toContain("查看全部 7 项");
});

it("shows no button and no dialog when there are five or fewer", async () => {
  for (const count of [0, 2, 5]) {
    const html = await render(items(count));
    expect(rows(html)).toHaveLength(count);
    expect(html).not.toContain("查看全部");
    expect(html).not.toContain("data-view-all");
  }
});

it("lists every item, in the same order and with the same row, in the dialog", async () => {
  const html = await render(items(6), true);
  expect(html).toContain("全部 · 6");
  // Five inline rows, then all six again inside the dialog.
  expect(rows(html)).toEqual(["任务1", "任务2", "任务3", "任务4", "任务5", "任务1", "任务2", "任务3", "任务4", "任务5", "任务6"]);
});
