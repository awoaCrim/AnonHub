<template>
  <section class="grid gap-9" aria-label="全部 Bot">
    <p v-if="topic.failed && !topic.data" class="text-sm text-destructive" role="alert">暂时无法读取 Bot，请稍后重试。</p>
    <LoadingRows v-else-if="!topic.data" :count="2" label="正在读取 Bot" />
    <div v-else class="arrive-list grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <div v-for="bot in cards" :key="bot.name" class="bot-card">
        <span class="flex min-w-0 items-center gap-3" :class="{ 'card-head': !bot.main }">
          <BotAvatar v-if="bot.main" class="rounded-full" style="--avatar-size: 44px" />
          <SubBotAvatar v-else :name="bot.name" :look="bot.look" :avatar="bot.avatar" :engine="bot.engine" badge style="--avatar-size: 44px" />
          <span class="grid min-w-0 flex-1 gap-1">
            <span class="flex min-w-0 items-center gap-2"
              ><RouterLink :to="{ name: 'bot', params: { name: bot.name } }" class="card-link truncate text-base font-semibold leading-tight">{{
                bot.title || bot.name
              }}</RouterLink
              ><Badge v-if="bot.main" class="rounded-lg px-2 py-0">主 Bot</Badge></span
            >
            <span v-if="about(bot)" class="truncate text-xs text-muted-foreground">{{ about(bot) }}</span>
          </span>
        </span>
        <span v-if="!bot.main" class="flex min-h-6 min-w-0 items-center gap-2 text-sm text-muted-foreground">
          <template v-if="bot.work">
            <LoaderCircle v-if="bot.work.status === 'running'" class="size-4 shrink-0 animate-spin text-foreground" aria-hidden="true" />
            <span
              v-if="bot.work.status !== 'succeeded'"
              class="shrink-0"
              :class="bot.work.status === 'failed' ? 'text-destructive' : taskLive(bot.work.status) ? 'font-medium text-foreground' : ''"
              >{{ TASK_STATUS[bot.work.status] ?? bot.work.status }}</span
            >
            <span class="min-w-0 flex-1 truncate" :class="{ 'text-foreground': taskLive(bot.work.status) }">{{ documentPreview(bot.work.title) }}</span>
            <time v-if="!taskLive(bot.work.status)" class="shrink-0 text-xs">{{ formatLast(bot.work.updatedAt) }}</time>
          </template>
          <template v-else>暂无活动</template>
        </span>
        <span v-if="computerOf(bot)" class="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          <Laptop class="size-4 shrink-0" aria-hidden="true" />
          <span class="min-w-0 truncate">{{ computerOf(bot)!.name }}</span>
          <span class="shrink-0" :class="{ 'text-destructive': computerOf(bot)!.online === false }">{{ onlineLabel(computerOf(bot)!.online) }}</span>
        </span>
        <Button v-if="!bot.main" size="sm" class="assign rounded-lg" @click="assigning = bot.name">派活</Button>
      </div>
    </div>
    <AssignWork :bot="bots.find((bot) => bot.name === assigning)" @close="assigning = ''" />
    <CharacterEditor :open="creating === 'bot'" create @close="creating = undefined" />
    <SubBotEditor
      :open="creating === 'sub'"
      :names="bots.map((bot) => bot.name)"
      :tools="topic.data?.tools ?? []"
      :models="topic.data?.models ?? []"
      :computers="computers"
      @close="creating = undefined"
    />
  </section>
</template>
<script setup lang="ts">
import { Laptop, Loader as LoaderCircle } from "reicon-vue";
import { computed, ref } from "vue";

import type { BotsSnapshot, BotView } from "../../../src/shared/agents";
import type { SchedulesSnapshot } from "../../../src/shared/schedules";
import { api } from "../lib/api";
import { documentPreview } from "../lib/document-summary";
import { formatLast, onlineLabel } from "../lib/format";
import { TASK_STATUS, taskLive } from "../lib/task-status";
import type { ComputerView } from "../lib/use-computers";
import { useConversationNames } from "../lib/use-conversation-names";
import { useTopic } from "../lib/use-topic";
import BotAvatar from "../shell/BotAvatar.vue";
import AssignWork from "./AssignWork.vue";
import CharacterEditor from "./CharacterEditor.vue";
import LoadingRows from "./LoadingRows.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import SubBotEditor from "./SubBotEditor.vue";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

/**
 * Every bot of the instance as a member of a team (user, 2026-12-29): who it is, what it is at. One list, not
 * sorted into groups, the main bot first. A card opens the bot's own page; what it is made of is set there. 派活 hands
 * it work from here.
 */
type Card = Pick<BotView, "name" | "title" | "main" | "duty" | "look" | "avatar" | "engine" | "computer" | "shared" | "home" | "work">;
const props = defineProps<{ computers: ComputerView[] }>();
const topic = useTopic<BotsSnapshot>("agents");
const conversationOf = useConversationNames();
const bots = computed(() => topic.data?.items ?? []);
const cards = computed((): Card[] => {
  // A main bot without a card speaks with the built-in persona.
  const main: Card = bots.value.find((bot) => bot.main) ?? { name: topic.data?.main ?? "", main: true, duty: "" };
  return [main, ...bots.value.filter((bot) => !bot.main)];
});
/** How many plans under way each bot has. */
const plans = ref<Record<string, number>>({});
void api<SchedulesSnapshot>("/yesimbot/api/v1/schedules")
  .then(({ tasks }) => {
    const counts: Record<string, number> = {};
    for (const task of tasks) if (task.agent && task.state === "enabled") counts[task.agent] = (counts[task.agent] ?? 0) + 1;
    plans.value = counts;
  })
  // The 定时计划 tab beside this list reads the same and says so when it fails.
  .catch(() => {});
/** Its name under its post, whose it is, and its plans. */
function about(bot: Card): string {
  if (bot.main) return documentPreview(bot.duty);
  return [
    bot.title ? bot.name : "",
    bot.shared ? "全实例共用" : bot.home ? conversationOf(bot.home) : "",
    plans.value[bot.name] ? `${plans.value[bot.name]} 个计划` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
/** The computer it works on, while that is one of the instance's. */
const computerOf = (bot: Card) => (bot.computer ? props.computers.find((device) => device.deviceId === bot.computer) : undefined);
const assigning = ref("");
const creating = ref<"bot" | "sub">();
defineExpose({ create: (kind: "bot" | "sub") => (creating.value = kind) });
</script>
<style scoped>
@reference "../styles/app.css";
.bot-card {
  position: relative;
  display: grid;
  align-content: start;
  gap: 16px;
  min-width: 0;
  padding: 20px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--badge-ground);
  --badge-ground: color-mix(in srgb, var(--surface-2) 45%, var(--bg));
}
.bot-card:hover {
  border-color: var(--line-strong);
  --badge-ground: var(--surface-2);
}
/* The whole card opens the bot; 派活 lies above that. */
.card-link {
  @apply text-foreground no-underline outline-none;
}
.card-link::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: 16px;
}
.card-link:focus-visible::after {
  @apply ring-3 ring-ring/50;
}
.assign {
  position: absolute;
  top: 16px;
  right: 16px;
  z-index: 1;
  opacity: 0;
}
.bot-card:hover .assign,
.bot-card:focus-within .assign {
  opacity: 1;
}
/* While 派活 shows, the name ends before it. */
.bot-card:hover .card-head,
.bot-card:focus-within .card-head {
  padding-right: 60px;
}
/* Nothing hovers on a touch screen: the button stays, and the name leaves it room. */
@media (hover: none) {
  .assign {
    position: static;
    justify-self: start;
    opacity: 1;
  }
  .bot-card:hover .card-head,
  .bot-card:focus-within .card-head {
    padding-right: 0;
  }
}
</style>
