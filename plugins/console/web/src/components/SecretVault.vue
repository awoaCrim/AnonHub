<template>
  <SettingsGroup label="密钥" class="intent-scope">
    <template #actions>
      <Button variant="ghost" size="sm" class="rounded-full" :disabled="!ready || busy" @click="adding = true">添加</Button>
    </template>
    <div v-if="!ready && loading" class="grid gap-2 p-2" aria-busy="true"><Skeleton v-for="n in 2" :key="n" class="h-10" /></div>
    <GroupRow v-for="(item, index) in items" :key="item.name" :title="item.name" :value="item.note">
      <Button
        variant="ghost"
        size="icon-sm"
        class="intent-target rounded-full text-muted-foreground"
        :aria-label="`删除 ${item.name}`"
        title="删除"
        :disabled="busy"
        @click="remove(index)"
        ><Trash class="size-4"
      /></Button>
    </GroupRow>
    <GroupRow v-if="ready && !items.length" title="已保存" value="无" />
  </SettingsGroup>
  <Dialog :open="adding" @update:open="(open: boolean) => !busy && (adding = open)">
    <DialogContent class="rounded-[22px] sm:max-w-md" :aria-describedby="undefined">
      <DialogHeader><DialogTitle>添加密钥</DialogTitle></DialogHeader>
      <form class="grid gap-4" @submit.prevent="add">
        <label class="grid gap-2 text-sm"
          >名称<Input v-model="draft.name" required pattern="[A-Za-z0-9_.\-]{1,64}" placeholder="github_token" autocomplete="off"
        /></label>
        <label class="grid gap-2 text-sm">用途<Input v-model="draft.note" placeholder="GitHub 令牌" autocomplete="off" /></label>
        <label class="grid gap-2 text-sm">值<Input v-model="draft.value" required type="password" autocomplete="new-password" /></label>
        <p v-if="duplicate" class="text-sm text-destructive" role="alert">已有同名密钥</p>
        <div class="flex justify-end"><Button type="submit" :disabled="busy || duplicate">保存</Button></div>
      </form>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts">
import { Trash } from "reicon-vue";
import { computed, onUnmounted, reactive, ref, watch } from "vue";

import type { PluginsSnapshot } from "../../../src/shared/plugin-config";
import { useLive } from "../context";
import { flattenPlugins } from "../lib/plugin-config";
import { toast, toastErrors } from "../lib/toast";
import { createConfigFieldsEditor } from "../state/config-fields";
import GroupRow from "./group/GroupRow.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Skeleton } from "./ui/skeleton";

/**
 * The owner's credentials for the bot (Core's `secrets`): names and what they are for; values go to the secrets file and
 * never come back. The bot writes `{{secret:<名称>}}` and sees only that.
 */
const subscription = useLive().use<PluginsSnapshot>("plugins");
onUnmounted(subscription.release);
const core = computed(() => flattenPlugins(subscription.state.data?.tree ?? []).find((item) => item.name === "yesimbot" && !item.group));
const editor = createConfigFieldsEditor(["secrets"], { savedNotice: "" });
onUnmounted(editor.dispose);
toastErrors(
  () => editor.state.error,
  () => (editor.state.error = ""),
  () => editor.state.busy,
  () => (editor.state.config ? undefined : () => void editor.load()),
);
watch(
  () => core.value?.path,
  (path) => path && void editor.load(path),
  { immediate: true },
);
const ready = computed(() => !!editor.state.config && !!subscription.state.data?.writable && !core.value?.locked);
const loading = computed(() => editor.state.loading);
const busy = computed(() => editor.state.busy || editor.state.loading);
const items = computed(() => (editor.state.value.secrets as Secret[] | undefined) ?? []);
const adding = ref(false);
const draft = reactive({ name: "", note: "", value: "" });
const duplicate = computed(() => items.value.some((item) => item.name === draft.name.trim()));

/** One credential as the editor holds it. */
interface Secret {
  name: string;
  note?: string;
  /** A stored value comes back as a marker the server restores. */
  value: unknown;
}

async function persist(next: Secret[], done: string) {
  editor.set(["secrets"], next);
  if (await editor.save()) {
    toast(done);
    return true;
  }
  return false;
}

async function add() {
  const name = draft.name.trim();
  if (!name || !draft.value || duplicate.value) return;
  if (await persist([...items.value, { name, note: draft.note.trim(), value: draft.value }], "已保存")) {
    Object.assign(draft, { name: "", note: "", value: "" });
    adding.value = false;
  }
}

async function remove(index: number) {
  await persist(
    items.value.filter((_, at) => at !== index),
    "已删除",
  );
}
</script>
