<template>
  <div v-if="core" class="grid min-w-0">
    <SettingsGroup title="主人账号">
      <template v-if="editor.state.config" #actions>
        <Button variant="outline" size="sm" type="button" :disabled="!editable" @click="open">添加账号</Button>
      </template>
      <div v-if="!editor.state.config" class="p-2"><Skeleton class="h-10" aria-busy="true" /></div>
      <template v-else>
        <GroupRow
          v-for="account in accounts"
          :key="account.userId"
          :title="nameOf(account.userId) ?? account.userId"
          :detail="nameOf(account.userId) ? account.userId : undefined"
          :icon="User"
        >
          <Button
            variant="ghost"
            size="icon-sm"
            class="remove"
            type="button"
            :aria-label="`移除主人账号 ${account.userId}`"
            :disabled="!editable"
            @click="remove(account)"
            ><X
          /></Button>
        </GroupRow>
        <GroupRow v-if="!accounts.length" title="账号" value="尚未添加" tone="idle" :icon="User" />
      </template>
    </SettingsGroup>
    <SettingsSubpage :open="adding" title="添加主人账号" dialog-class="sm:max-w-md" @update:open="adding = $event">
      <form :id="formId" class="grid gap-4" @submit.prevent="add">
        <SettingsGroup>
          <GroupRow :title="idLabel" help="和这个账号的私聊与网页对话一样：共用长期记忆，后台任务能查阅所有会话以前的工作" :icon="User">
            <SuggestInput v-model="draft" class="control mono-input target" label="机器人的好友" :options="friends" />
          </GroupRow>
        </SettingsGroup>
        <p v-if="problem" class="problem" role="alert">{{ problem }}</p>
      </form>
      <template #footer>
        <Button variant="outline" type="button" @click="adding = false">取消</Button>
        <Button type="submit" :form="formId" :disabled="!editable || !draft.trim() || autosave.saving.value">添加</Button>
      </template>
    </SettingsSubpage>
  </div>
</template>
<script setup lang="ts">
import { displayChannelId, platformDefinition } from "@yesimbot/contracts/platforms";
import { User, X } from "reicon-vue";
import { computed, onBeforeUnmount, ref, toRaw, watch } from "vue";

import type { ContactsResponse } from "../../../src/shared/contacts";
import type { PluginsSnapshot } from "../../../src/shared/plugin-config";
import { api } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import type { PickerOption } from "../lib/picker";
import { flattenPlugins, pluginIdentity } from "../lib/plugin-config";
import { toast, toastErrors } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import { createAutosave } from "../state/autosave";
import { createConfigFieldsEditor } from "../state/config-fields";
import GroupRow from "./group/GroupRow.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import SettingsSubpage from "./SettingsSubpage.vue";
import SuggestInput from "./SuggestInput.vue";
import { Button } from "./ui/button";
import { Skeleton } from "./ui/skeleton";

/**
 * The accounts on one platform whose private chats are the owner's own (Core's `ownerAccounts`): they share the web
 * chat's long-term memory.
 */
interface OwnerAccount {
  platform: string;
  userId: string;
}
const props = defineProps<{ platform: string }>();
const formId = `owner-add-${props.platform}`;
const plugins = useTopic<PluginsSnapshot>("plugins");
const editor = createConfigFieldsEditor(["ownerAccounts"]);
let disposed = false;
const autosave = createAutosave({
  read: (path) => editor.state.value[path[0]!],
  target: () => editor,
  disposed: () => disposed,
  notify: (text, undo) => toast(text, "ok", undefined, undo && { label: "撤销", run: undo }),
});
const core = computed(() => flattenPlugins(plugins.data?.tree ?? []).find((entry) => !entry.group && entry.name === "yesimbot"));
const editable = computed(() => !!plugins.data?.writable && !!core.value && !core.value.locked && !editor.state.loading);
toastErrors(
  () => editor.state.error,
  () => (editor.state.error = ""),
  () => editor.state.busy,
  () => (editor.state.config ? undefined : () => void editor.load()),
);
const all = computed(() => (autosave.value(["ownerAccounts"]) ?? []) as OwnerAccount[]);
const accounts = computed(() => all.value.filter((account) => account.platform === props.platform));
const idLabel = platformDefinition(props.platform)?.ids.direct ?? "账号";

const friends = ref<PickerOption[]>([]);
void api<ContactsResponse>("/yesimbot/api/v1/bot/contacts")
  .then(({ bots }) => {
    friends.value = bots
      .filter((bot) => bot.platform === props.platform)
      .flatMap((bot) => bot.contacts.filter((contact) => contact.direct))
      .map(({ channelId, name }) => ({ value: displayChannelId(props.platform, channelId), label: name, note: displayChannelId(props.platform, channelId) }));
  })
  // Names only help typing.
  .catch(() => {});
const nameOf = (userId: string) => friends.value.find((friend) => friend.value === userId)?.label;

const adding = ref(false),
  draft = ref(""),
  problem = ref("");
function open() {
  draft.value = problem.value = "";
  adding.value = true;
}
function commit(next: OwnerAccount[]) {
  return autosave.commit("主人账号", [[["ownerAccounts"], structuredClone(toRaw(next).map((item) => ({ ...item })))]]);
}
/** The last one is asked about: after it no private chat here is the owner's. */
async function remove(account: OwnerAccount) {
  const last = accounts.value.length === 1;
  if (last && !(await confirmDialog({ title: `移除最后一个主人账号「${nameOf(account.userId) ?? account.userId}」？`, confirmLabel: "移除", danger: true })))
    return;
  void commit(all.value.filter((item) => item.platform !== account.platform || item.userId !== account.userId));
}
/** The window closes once the account is kept: a failed save leaves what was typed. */
async function add() {
  const userId = displayChannelId(props.platform, draft.value.trim());
  if (!userId || /\s/.test(userId) || (props.platform === "onebot" && !/^\d+$/.test(userId))) problem.value = `${idLabel}不正确。`;
  else if (accounts.value.some((account) => account.userId === userId)) problem.value = "这个账号已经在列表里了。";
  else {
    problem.value = "";
    await commit([...all.value, { platform: props.platform, userId }]);
    if (accounts.value.some((account) => account.userId === userId)) adding.value = false;
  }
}
watch(
  () => core.value?.path,
  (path, previous) => {
    if (!path) return;
    if (previous && pluginIdentity(path) === pluginIdentity(previous)) editor.state.path = path;
    else void editor.load(path);
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  disposed = true;
  editor.dispose();
});
</script>
<style scoped>
@reference "../styles/app.css";

.remove {
  @apply text-muted-foreground;
}
.remove:hover:not(:disabled) {
  @apply text-destructive;
}
.target {
  width: min(16rem, 48vw);
}
.problem {
  @apply text-sm text-destructive;
  margin: 0;
}
</style>
