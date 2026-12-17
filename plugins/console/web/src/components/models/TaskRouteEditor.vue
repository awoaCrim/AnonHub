<template>
  <SettingsSubpage :open="open" :title="route ? route.name : '新建路由'" dialog-class="sm:max-w-xl" @update:open="!$event && emit('close')">
    <div class="editor">
      <label class="field"><span class="field-name">名字</span><Input v-model="name" maxlength="40" :disabled="!editable" /></label>
      <SettingsGroup title="模型">
        <GroupRow v-for="(model, index) in models" :key="model" :title="labelOf(model)" class="route-model">
          <div class="row-actions">
            <Button variant="ghost" size="icon-sm" :aria-label="`上移 ${model}`" :disabled="!editable || index === 0" @click="move(index, -1)"
              ><ArrowUp
            /></Button>
            <Button variant="ghost" size="icon-sm" :aria-label="`下移 ${model}`" :disabled="!editable || index === models.length - 1" @click="move(index, 1)"
              ><ArrowDown
            /></Button>
            <Button variant="ghost" size="icon-sm" :aria-label="`移除 ${model}`" :disabled="!editable" @click="models.splice(index, 1)"><X /></Button>
          </div>
        </GroupRow>
        <div class="add">
          <PickerMenu
            field
            label="添加模型"
            placeholder="添加模型"
            model-value=""
            :options="addable"
            :disabled="!editable || !addable.length"
            @update:model-value="add"
          />
        </div>
      </SettingsGroup>
    </div>
    <template #footer>
      <Button v-if="route" variant="ghost" class="mr-auto text-destructive hover:text-destructive" :disabled="!editable" @click="remove">删除</Button>
      <Button :disabled="!editable || !valid" @click="save">保存</Button>
    </template>
  </SettingsSubpage>
</template>
<script setup lang="ts">
import { ArrowDown, ArrowUp, X } from "reicon-vue";
import { computed, inject, ref, watch } from "vue";

import type { TaskRoute } from "../../../../src/model-settings-types";
import type { PickerOption } from "../../lib/picker";
import { MODELS_PAGE } from "../../state/models-page";
import GroupRow from "../group/GroupRow.vue";
import SettingsGroup from "../group/SettingsGroup.vue";
import PickerMenu from "../PickerMenu.vue";
import SettingsSubpage from "../SettingsSubpage.vue";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/**
 * One route of the 子 bots (user, 2026-12-17, after CLIProxyAPI): a name a bot's model can be, and its models in order.
 * Work takes the first that is not resting after a failure. Nothing is written until 保存; without `route`, a new one.
 */
const props = defineProps<{ open: boolean; route?: TaskRoute }>();
const emit = defineEmits<{ close: [] }>();
const { view, state, editable } = inject(MODELS_PAGE)!;
const name = ref("");
const models = ref<string[]>([]);
watch(
  () => [props.open, props.route] as const,
  ([open]) => {
    if (!open) return;
    name.value = props.route?.name ?? "";
    models.value = [...(props.route?.models ?? [])];
  },
  { immediate: true },
);
const routes = computed(() => state.draft?.taskRoutes ?? []);
/** A model reference has a colon: a name without one is never taken for a model. */
const valid = computed(() => {
  const next = name.value.trim();
  return !!next && !next.includes(":") && models.value.length > 0 && !routes.value.some((item) => item.name === next && item !== props.route);
});
const addable = computed((): PickerOption[] => view.modelChoices().filter((choice) => !models.value.includes(choice.value)));
function add(value: string) {
  if (value && !models.value.includes(value)) models.value.push(value);
}

function move(index: number, by: number) {
  const [model] = models.value.splice(index, 1);
  models.value.splice(index + by, 0, model!);
}

async function save() {
  if (!valid.value) return;
  const next = { name: name.value.trim(), models: [...models.value] };
  const list = props.route ? routes.value.map((item) => (item === props.route ? next : item)) : [...routes.value, next];
  if (await view.setTaskRoutes(list)) emit("close");
}

async function remove() {
  if (await view.setTaskRoutes(routes.value.filter((item) => item !== props.route))) emit("close");
}

/** A model as the page names it elsewhere; one gone since keeps its reference. */
function labelOf(model: string) {
  return view.modelChoices().find((choice) => choice.value === model)?.label ?? model;
}
</script>
<style scoped>
@reference "../../styles/app.css";
.editor {
  display: grid;
  gap: 32px;
}
.field {
  display: grid;
  gap: 8px;
}
.field-name {
  @apply text-sm font-medium;
}
/* Moving and removing show where the pointer or focus is. */
.row-actions {
  display: flex;
  gap: 4px;
  opacity: 0;
  transition: opacity var(--t-fast) ease;
}
.route-model:hover .row-actions,
.route-model:focus-within .row-actions {
  opacity: 1;
}
@media (hover: none) {
  .row-actions {
    opacity: 1;
  }
}
.add {
  padding: 8px 16px 0;
}
</style>
