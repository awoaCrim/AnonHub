<template>
  <div class="grid min-h-0 content-start overflow-y-auto px-5 py-4">
    <p v-if="!sessions.length" class="py-2 text-sm text-muted-foreground">暂无会话</p>
    <template v-for="part in parts" :key="part.key">
      <button v-if="part.archived" type="button" class="archive-toggle" :aria-expanded="archivedOpen" @click="archivedOpen = !archivedOpen">
        <component :is="archivedOpen ? ArrowDown2 : ArrowRight2" class="size-4 shrink-0" aria-hidden="true" />已归档 {{ part.items.length }}
      </button>
      <template v-if="!part.archived || archivedOpen">
        <section v-for="session in part.items" :key="session.id" class="intent-scope session">
          <div class="session-row">
            <form v-if="renaming === session.id" class="min-w-0 flex-1 pl-8" @submit.prevent="rename(session)">
              <Input
                ref="titleInput"
                v-model="title"
                :maxlength="TITLE_MAX"
                aria-label="会话标题"
                class="h-8"
                :disabled="busy"
                @keydown.esc.prevent="renaming = ''"
                @blur="rename(session)"
              />
            </form>
            <button v-else type="button" class="session-head" :aria-expanded="opened === session.id" @click="opened = opened === session.id ? '' : session.id">
              <component :is="opened === session.id ? ArrowDown2 : ArrowRight2" class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span class="min-w-0 flex-1">
                <strong class="session-title">{{ session.title }}</strong>
                <span class="session-meta"
                  ><span v-if="session.busy" class="text-primary">正在做</span><span v-if="session.busy" aria-hidden="true">·</span
                  ><template v-if="session.group && groupTitles[session.group]"
                    ><span class="truncate"># {{ groupTitles[session.group] }}</span
                    ><span aria-hidden="true">·</span></template
                  ><span>{{ session.rounds.length }} 轮</span><span aria-hidden="true">·</span><time>{{ formatTime(session.updatedAt) }}</time></span
                >
              </span>
            </button>
            <span v-if="renaming !== session.id" class="session-actions">
              <Button
                variant="ghost"
                size="icon-sm"
                class="intent-target rounded-full"
                aria-label="重命名"
                title="重命名"
                :disabled="busy"
                @click="startRename(session)"
                ><Edit2
              /></Button>
              <Button
                variant="ghost"
                size="icon-sm"
                class="intent-target rounded-full"
                :aria-label="session.archived ? '取消归档' : '归档'"
                :title="session.archived ? '取消归档' : '归档'"
                :disabled="busy"
                @click="archive(session, !session.archived)"
                ><component :is="session.archived ? ArchiveUp : Archive"
              /></Button>
            </span>
          </div>
          <ol v-if="opened === session.id" class="rounds">
            <li v-for="round in session.rounds" :key="round.id" class="round">
              <span class="min-w-0 flex-1 truncate">{{ round.title }}</span>
              <span
                class="shrink-0 text-muted-foreground"
                :class="{ 'text-primary': round.status === 'running', 'text-destructive': round.status === 'failed' }"
                >{{ STATUS[round.status] ?? round.status }}</span
              >
              <time class="shrink-0 text-muted-foreground">{{ formatTime(round.updatedAt) }}</time>
            </li>
          </ol>
        </section>
      </template>
    </template>
  </div>
</template>
<script setup lang="ts">
import { Archive, ArchiveUp, ArrowDown2, ArrowRight2, Edit2 } from "reicon-vue";
import { computed, nextTick, ref } from "vue";

import type { BotSession, BotSessionRequest, BotsSnapshot } from "../../../src/shared/agents";
import { api, ApiError } from "../lib/api";
import { formatTime } from "../lib/format";
import { toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/**
 * A bot's sessions (user, 2026-12-18): what it was handed round after round, each to rename or archive. Archived ones
 * are kept whole (user: archive, never delete) and listed apart, folded.
 */
const props = defineProps<{ sessions: BotSession[] }>();
const parts = computed(() => {
  const archived = props.sessions.filter((session) => session.archived);
  return [
    { key: "active", archived: false, items: props.sessions.filter((session) => !session.archived) },
    ...(archived.length ? [{ key: "archived", archived: true, items: archived }] : []),
  ];
});
/** As Core's THREAD_TITLE_MAX. */
const TITLE_MAX = 40;
const STATUS: Record<string, string> = {
  queued: "等待执行",
  running: "执行中",
  waiting: "需要补充",
  succeeded: "已完成",
  failed: "未完成",
  cancelled: "已取消",
  unknown: "已中断",
};
const bots = useTopic<BotsSnapshot>("agents");
const groupTitles = computed(() => Object.fromEntries((bots.data?.groups ?? []).map((group) => [group.id, group.title])));
const opened = ref(""),
  renaming = ref(""),
  title = ref(""),
  busy = ref(false),
  archivedOpen = ref(false),
  titleInput = ref<{ $el?: HTMLInputElement }[]>();

async function send(request: BotSessionRequest): Promise<boolean> {
  busy.value = true;
  try {
    await api("/yesimbot/api/v1/agents/sessions", request);
    return true;
  } catch (cause) {
    toast(cause instanceof ApiError && cause.code === "task_session_unknown" ? "这个会话已经不在了。" : "没有保存，请重试。", "danger");
    return false;
  } finally {
    busy.value = false;
  }
}
function startRename(session: BotSession) {
  renaming.value = session.id;
  title.value = session.title;
  void nextTick(() => {
    const input = titleInput.value?.[0]?.$el;
    input?.focus();
    input?.select();
  });
}
async function rename(session: BotSession) {
  if (renaming.value !== session.id || busy.value) return;
  const next = title.value.trim();
  if (!next || next === session.title) {
    renaming.value = "";
    return;
  }
  if (await send({ id: session.id, title: next })) {
    renaming.value = "";
    toast("已保存");
  }
}
/** Archiving deletes nothing; its toast's 撤销 brings it back. */
async function archive(session: BotSession, archived: boolean) {
  if (!(await send({ id: session.id, archived }))) return;
  if (archived) toast("已归档", "ok", undefined, { label: "撤销", run: () => void archive(session, false) });
  else toast("已取消归档");
}
</script>
<style scoped>
@reference "../styles/app.css";
.session + .session {
  @apply mt-1;
}
.session-row {
  @apply flex min-h-14 items-center gap-2 rounded-xl;
}
.session-head {
  @apply flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-muted;
}
.session-title {
  @apply block truncate text-sm font-medium text-foreground;
}
.session-meta {
  @apply flex min-w-0 items-center gap-1 text-xs text-muted-foreground;
}
.archive-toggle {
  @apply mt-4 flex min-h-8 items-center gap-3 self-start px-2 text-xs text-muted-foreground hover:text-foreground;
}
.session-actions {
  @apply flex shrink-0 items-center gap-1;
}
/* Under the title: the head's padding, its arrow and the gap after it. */
.rounds {
  @apply mb-2 ml-11 grid gap-1;
}
.round {
  @apply flex min-w-0 items-center gap-3 py-1 text-sm;
}
</style>
