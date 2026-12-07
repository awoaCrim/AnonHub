<template>
  <Dialog :open="open" @update:open="!$event && emit('close')">
    <DialogContent class="sm:max-w-md" :aria-describedby="undefined">
      <template v-if="group" #actions>
        <Button
          variant="ghost"
          size="icon-sm"
          class="rounded-full text-destructive hover:text-destructive"
          aria-label="删除群聊"
          title="删除群聊"
          :disabled="busy"
          @click="remove"
          ><Trash2
        /></Button>
      </template>
      <DialogHeader>
        <DialogTitle class="truncate leading-normal">{{ group ? group.title : "新建群聊" }}</DialogTitle>
      </DialogHeader>
      <Alert v-if="error" variant="destructive" role="alert">{{ error }}</Alert>
      <form class="grid gap-6" @submit.prevent="save">
        <label class="grid gap-2 text-sm font-medium">名称<Input v-model="title" maxlength="40" required /></label>
        <div class="grid gap-2">
          <span class="text-sm font-medium">成员</span>
          <p v-if="!choices.length" class="text-sm text-muted-foreground">暂无 Bot</p>
          <ToggleGroup v-else v-model="members" type="multiple" variant="outline" size="sm" :spacing="2" class="flex-wrap justify-start" aria-label="成员">
            <ToggleGroupItem v-for="name in choices" :key="name" :value="name" class="px-3">{{ name }}</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <label class="flex items-center justify-between gap-4 text-sm font-medium">折叠长消息<Switch v-model="foldLong" /></label>
        <DialogFooter>
          <Button type="submit" :disabled="busy || !title.trim()">{{ group ? "保存" : "创建" }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts">
import { Trash2 } from "reicon-vue";
import { computed, ref, watch } from "vue";

import type { BotGroup, BotGroupRequest, BotView } from "../../../src/shared/agents";
import { api } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { toast } from "../lib/toast";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

/** A group's name and which bots are in it; without `group` it makes a new one. */
const props = defineProps<{ open: boolean; group?: BotGroup; bots: BotView[]; main: string }>();
const emit = defineEmits<{ close: []; created: [id: string]; removed: [] }>();
const title = ref(""),
  members = ref<string[]>([]),
  foldLong = ref(true),
  busy = ref(false),
  error = ref("");
/** The main bot is in every group. A member whose bot was removed stays listed, so it can be taken out. */
const choices = computed(() => [...new Set([...props.bots.map((bot) => bot.name), ...(props.group?.members ?? [])])].filter((name) => name !== props.main));
watch(
  () => props.open,
  (open) => {
    if (!open) return;
    title.value = props.group?.title ?? "";
    members.value = (props.group?.members ?? []).filter((name) => name !== props.main);
    foldLong.value = props.group?.foldLong !== false;
    error.value = "";
  },
  { immediate: true },
);

async function send(request: BotGroupRequest): Promise<{ id?: string } | undefined> {
  busy.value = true;
  try {
    const result = await api<{ ok: boolean; id?: string }>("/yesimbot/api/v1/agents/groups", request);
    error.value = "";
    return result;
  } catch {
    error.value = "没有保存，请重试。";
    return undefined;
  } finally {
    busy.value = false;
  }
}

async function save() {
  const fields = { title: title.value.trim(), members: members.value, foldLong: foldLong.value };
  const result = await send(props.group ? { action: "update", id: props.group.id, ...fields } : { action: "create", ...fields });
  if (!result) return;
  toast(props.group ? "已保存" : "已创建");
  if (!props.group && result.id) emit("created", result.id);
  emit("close");
}

async function remove() {
  if (
    !props.group ||
    !(await confirmDialog({ title: `删除「${props.group.title}」？`, message: "群里的记录和定时任务一起删除。", confirmLabel: "删除", danger: true }))
  )
    return;
  if (!(await send({ action: "remove", id: props.group.id }))) return;
  toast("已删除");
  emit("removed");
  emit("close");
}
</script>
