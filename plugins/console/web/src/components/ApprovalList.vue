<template>
  <section v-if="pending.length" class="arrive space-y-1" aria-label="待审批">
    <h4 class="flex min-h-8 items-center text-xs font-normal text-muted-foreground">待审批</h4>
    <button v-for="item in pending" :key="item.id" type="button" class="side-row plain-row" :disabled="!!busy" @click="selectedId = item.id">
      <span class="plain-icon text-primary"><ShieldAlert class="size-4" /></span>
      <span class="min-w-0 flex-1">
        <strong class="plain-title" :class="{ 'font-mono': item.kind === 'task-command' }">{{ heading(item) }}</strong>
        <span class="side-row-meta"
          ><span v-if="item.scope" class="truncate">{{ conversationOf(item.scope) }}</span
          ><span v-if="item.scope" aria-hidden="true">·</span><time class="shrink-0">{{ formatTime(item.createdAt) }}</time></span
        >
      </span>
    </button>
  </section>
  <section v-if="rules.length" class="arrive intent-scope space-y-1" aria-label="总是允许">
    <h4 class="flex min-h-8 items-center text-xs font-normal text-muted-foreground">总是允许</h4>
    <div v-for="rule in rules" :key="rule.id" class="side-row plain-row group-row">
      <span class="plain-icon"><ShieldTick class="size-4" /></span>
      <span class="min-w-0 flex-1">
        <strong class="plain-title">{{ rule.tool }}</strong>
        <span class="side-row-meta"
          ><span class="truncate">{{ rule.server }}</span></span
        >
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        class="intent-target rounded-full text-muted-foreground"
        :aria-label="`不再总是允许 ${rule.tool}`"
        title="移除"
        :disabled="!!busy"
        @click="removeRule(rule)"
        ><Trash class="size-4"
      /></Button>
    </div>
  </section>
  <Dialog :open="!!selected" @update:open="(open: boolean) => !open && (selectedId = '')">
    <DialogContent class="max-h-[90dvh] overflow-y-auto rounded-[22px] sm:max-w-xl" :aria-describedby="undefined">
      <template v-if="selected">
        <DialogHeader>
          <DialogTitle>{{ selected.kind === "mcp-tool" ? selected.tool : "执行命令" }}</DialogTitle>
          <p class="text-sm text-muted-foreground">
            <template v-if="selected.kind === 'mcp-tool'">{{ selected.server }} · </template
            ><template v-if="selected.scope">{{ conversationOf(selected.scope) }} · </template>{{ formatTime(selected.createdAt) }}
          </p>
        </DialogHeader>
        <p v-if="selected.kind === 'task-command'" class="text-sm">{{ selected.reason }}</p>
        <pre class="max-h-[50dvh] overflow-auto rounded-xl bg-muted p-4 font-mono text-[13px] leading-relaxed break-all whitespace-pre-wrap">{{
          selected.detail
        }}</pre>
        <div class="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" :disabled="!!busy" @click="decide(selected, 'deny')">拒绝</Button>
          <Button v-if="selected.kind === 'mcp-tool'" type="button" variant="outline" :disabled="!!busy" @click="decide(selected, 'always')">总是允许</Button>
          <Button type="button" :disabled="!!busy" @click="decide(selected, 'approve')">批准</Button>
        </div>
      </template>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts">
import { ShieldAlert, ShieldTick, Trash } from "reicon-vue";
import { computed, ref, watch } from "vue";

import type { ApprovalsSnapshot, ApprovalView } from "../../../src/shared/approvals";
import { api, ApiError } from "../lib/api";
import { formatTime } from "../lib/format";
import { toast } from "../lib/toast";
import { useConversationNames } from "../lib/use-conversation-names";
import { useTopic } from "../lib/use-topic";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";

const emit = defineEmits<{ count: [number] }>();
const topic = useTopic<ApprovalsSnapshot>("approvals");
const pending = computed(() => topic.data?.pending ?? []);
const rules = computed(() => topic.data?.rules ?? []);
const selectedId = ref("");
const busy = ref("");
const selected = computed(() => pending.value.find((item) => item.id === selectedId.value));
const conversationOf = useConversationNames();
watch(
  () => pending.value.length + rules.value.length,
  (count) => emit("count", count),
  { immediate: true },
);

function heading(item: ApprovalView) {
  return item.kind === "mcp-tool" ? item.tool : item.detail.split("\n")[0];
}

async function decide(item: ApprovalView, decision: "approve" | "always" | "deny") {
  busy.value = item.id;
  try {
    await api("/yesimbot/api/v1/approvals/decide", { id: item.id, decision });
    selectedId.value = "";
    toast(decision === "deny" ? "已拒绝" : "已批准");
  } catch (cause) {
    toast(cause instanceof ApiError && cause.code === "approval_decided" ? "这项审批已经处理过了" : "操作失败，请稍后重试", "danger");
  } finally {
    busy.value = "";
  }
}

async function removeRule(rule: ApprovalsSnapshot["rules"][number]) {
  busy.value = rule.id;
  try {
    await api("/yesimbot/api/v1/approvals/rules/remove", { id: rule.id });
    toast("已移除");
  } catch {
    toast("操作失败，请稍后重试", "danger");
  } finally {
    busy.value = "";
  }
}
</script>
<style scoped>
.plain-row {
  align-items: flex-start;
  gap: 4px;
}
.plain-icon {
  display: grid;
  flex: none;
  place-items: center;
  width: 24px;
  height: 20px;
  margin-left: -4px;
}
</style>
