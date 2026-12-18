<template>
  <section class="grid gap-9" aria-label="全部 Bot">
    <LoadingRows v-if="!topic.data && !topic.failed" :count="2" label="正在读取 Bot" />
    <p v-else-if="topic.failed && !topic.data" class="text-sm text-destructive" role="alert">暂时无法读取 Bot，请稍后重试。</p>
    <template v-else>
      <section v-for="group in groups" :key="group.label" class="grid gap-4" :aria-label="group.label">
        <h2 v-if="groups.length > 1" class="text-sm font-semibold">{{ group.label }}</h2>
        <div class="arrive-list grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <article v-for="bot in group.bots" :key="keyOf(bot)" class="bot-card">
            <div class="flex items-center gap-3">
              <BotAvatar v-if="bot.main" class="rounded-full" style="--avatar-size: 40px" />
              <SubBotAvatar v-else :name="bot.name" :avatar="bot.avatar" :engine="bot.engine" style="--avatar-size: 40px" />
              <div class="grid min-w-0 flex-1">
                <span class="flex min-w-0 items-center gap-2"
                  ><strong class="truncate text-sm font-semibold">{{ bot.name }}</strong
                  ><Badge v-if="bot.main" class="rounded-lg px-2 py-0">主 Bot</Badge></span
                >
                <span v-if="bot.duty" class="truncate text-xs text-muted-foreground">{{ bot.duty }}</span>
              </div>
            </div>
            <p class="truncate font-mono text-[11px] text-muted-foreground">{{ bot.main ? "SOUL.md · MEMORY.md · AGENTS.md" : "SOUL.md · AGENTS.md" }}</p>
            <div class="flex gap-2">
              <Button size="sm" class="flex-1 rounded-lg" @click="edit(bot)">编辑文件</Button>
              <Button v-if="bot.main" variant="outline" size="sm" class="rounded-lg" as-child><RouterLink :to="pages.home.path">单聊</RouterLink></Button>
            </div>
          </article>
        </div>
      </section>
    </template>
    <CharacterEditor :open="open && target.kind === 'bot'" :bot="target.kind === 'bot' ? targetBot : undefined" :create="target.create" @close="open = false" />
    <SubBotEditor
      :open="open && target.kind === 'sub'"
      :bot="target.kind === 'sub' ? targetBot : undefined"
      :names="bots.map((bot) => bot.name)"
      :tools="topic.data?.tools ?? []"
      :models="topic.data?.models ?? []"
      :computers="computers"
      @close="open = false"
    />
  </section>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { computed, ref } from "vue";

import type { BotsSnapshot, BotView } from "../../../src/shared/agents";
import { useTopic } from "../lib/use-topic";
import { pages } from "../nav";
import { injectBotIdentity } from "../shell/bot-identity";
import BotAvatar from "../shell/BotAvatar.vue";
import CharacterEditor from "./CharacterEditor.vue";
import LoadingRows from "./LoadingRows.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import SubBotEditor from "./SubBotEditor.vue";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

/**
 * Every bot of the instance as a card (user's layout, 2026-12-02): the 普通 bots with the main one first, then the 子 bots,
 * which can never be the main one. A card opens its files.
 */
type Card = Pick<BotView, "name" | "character" | "main" | "duty" | "avatar">;
defineProps<{ computers: DeviceView[] }>();
const identity = injectBotIdentity();
const topic = useTopic<BotsSnapshot>("agents");
const bots = computed(() => topic.data?.items ?? []);
const groups = computed((): { label: string; bots: Card[] }[] => {
  const characters = bots.value.filter((bot) => bot.character);
  // A main bot without a card speaks with the built-in persona.
  const main: Card = characters.find((bot) => bot.main) ?? { name: identity.value.name, main: true, duty: "" };
  return [
    { label: "普通 Bot", bots: [main, ...characters.filter((bot) => !bot.main)] },
    { label: "子 Bot", bots: bots.value.filter((bot) => !bot.character) },
  ].filter((group) => group.bots.length);
});
const keyOf = (bot: Card) => bot.character ?? (bot.main ? "main" : `sub:${bot.name}`);
/** What the windows show; it stays while they close. */
const target = ref<{ kind: "bot" | "sub"; key?: string; create?: boolean }>({ kind: "bot" });
const open = ref(false);
const targetBot = computed(() => bots.value.find((bot) => keyOf(bot) === target.value.key));
function edit(bot: Card) {
  target.value = { kind: bot.character || bot.main ? "bot" : "sub", key: keyOf(bot) };
  open.value = true;
}
defineExpose({
  create(kind: "bot" | "sub") {
    target.value = { kind, create: kind === "bot" };
    open.value = true;
  },
});
</script>
<style scoped>
.bot-card {
  display: grid;
  gap: 12px;
  min-width: 0;
  padding: 20px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: color-mix(in srgb, var(--surface-2) 45%, var(--bg));
}
</style>
