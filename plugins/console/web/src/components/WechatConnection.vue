<template>
  <SettingsGroup v-if="stored" :title="session.state.features.local ? '外部服务' : undefined" label="接入方式">
    <GroupRow v-if="!session.state.features.local" title="接入方式" :icon="Plug">
      <Segmented :model-value="mode" :options="MODES" label="接入方式" :disabled="busy || !writable" @update:model-value="choose" />
    </GroupRow>
    <template v-if="mode === 'external'">
      <GroupRow title="地址" :icon="Link">
        <template #below
          ><Input
            v-model="endpoint"
            :class="FIELD"
            aria-label="地址"
            placeholder="https://"
            :aria-invalid="problem === 'endpoint'"
            :disabled="busy || !writable"
            autocomplete="off"
            spellcheck="false"
            @input="problem = ''"
        /></template>
      </GroupRow>
      <GroupRow title="令牌" :icon="Key">
        <template #below>
          <form class="field" @submit.prevent="save">
            <Input
              v-model="token"
              :class="FIELD"
              type="password"
              aria-label="令牌"
              :placeholder="stored.token ? '已设置' : ''"
              :aria-invalid="problem === 'token'"
              :disabled="busy || !writable"
              autocomplete="new-password"
              @input="problem = ''"
            />
            <Button type="submit" variant="outline" size="sm" :disabled="busy || !writable || !changed">保存</Button>
          </form>
          <p v-if="problem" class="problem" role="alert">{{ PROBLEMS[problem] }}</p>
        </template>
      </GroupRow>
    </template>
  </SettingsGroup>
</template>
<script setup lang="ts">
import { Key, Link, Plug } from "reicon-vue";
import { computed, onMounted, ref, watch } from "vue";

import type { WechatConnection } from "../../../src/shared/wechat";
import { useSession } from "../context";
import { api, ApiError } from "../lib/api";
import { toast } from "../lib/toast";
import GroupRow from "./group/GroupRow.vue";
import Segmented from "./group/Segmented.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const session = useSession();

/**
 * WeChat through the agent-wechat built into this instance, or one the owner runs elsewhere at an https address with
 * its token (user, 2026-12-01). The login below works on whichever is in use. The desktop app has only the external one
 * (user, 2026-12-08).
 */
defineProps<{ writable: boolean }>();
const emit = defineEmits<{ mode: [WechatConnection["mode"]] }>();
const MODES = [
  { value: "builtin", label: "内置" },
  { value: "external", label: "外部" },
] as const;
const FIELD = "rounded-[10px] border-transparent bg-group-tile font-mono text-xs shadow-none dark:bg-group-tile";
const PROBLEMS = {
  endpoint: "地址要以 https:// 开头。",
  token: "令牌至少 32 个字符。",
  failed: "切换失败，微信仍使用原接入方式。",
} as const;
const PATH = "/yesimbot/wechat/connection";

const stored = ref<WechatConnection>();
/** Shown: 外部 before its address and token are saved is still only on this page. */
const mode = ref<WechatConnection["mode"]>("builtin");
const endpoint = ref("");
const token = ref("");
const busy = ref(false);
const problem = ref<keyof typeof PROBLEMS | "">("");
const changed = computed(() => mode.value !== stored.value?.mode || endpoint.value.trim() !== (stored.value?.endpoint ?? "") || !!token.value.trim());
watch(
  () => stored.value?.mode,
  (value) => value && emit("mode", value),
);

onMounted(async () => {
  try {
    show(await api<WechatConnection>(PATH, undefined, { fresh: true }));
  } catch {
    // Without its state the switch stays hidden; the login below still works on the daemon in use.
  }
});

function show(connection: WechatConnection) {
  stored.value = connection;
  // The desktop app has no agent-wechat of its own: only the external one is offered.
  mode.value = session.state.features.local ? "external" : connection.mode;
  endpoint.value = connection.endpoint ?? "";
  token.value = "";
}

/** 内置 switches at once; 外部 does too when its address and token are already saved. */
async function choose(next: WechatConnection["mode"]) {
  problem.value = "";
  mode.value = next;
  if (next === stored.value?.mode) return;
  if (next === "builtin" || (stored.value?.endpoint && stored.value.token)) await send({ mode: next });
}

async function save() {
  if (!changed.value) return;
  await send({ mode: "external", endpoint: endpoint.value.trim(), ...(token.value.trim() ? { token: token.value.trim() } : {}) });
}

async function send(body: { mode: WechatConnection["mode"]; endpoint?: string; token?: string }) {
  if (busy.value) return;
  busy.value = true;
  try {
    show(await api<WechatConnection>(PATH, body));
    toast("已保存");
  } catch (error) {
    const code = error instanceof ApiError ? error.code : "";
    problem.value = code === "wechat_endpoint_invalid" ? "endpoint" : code === "wechat_token_invalid" ? "token" : "failed";
    if (body.mode === "builtin" && stored.value) mode.value = stored.value.mode;
  } finally {
    busy.value = false;
  }
}
</script>
<style scoped>
@reference "../styles/app.css";

.field {
  display: flex;
  gap: 8px;
  align-items: center;
}
.problem {
  @apply text-sm text-destructive;
  margin: 8px 0 0;
}
</style>
