<template>
  <ChatPane :aria-label="`和${bot.name}对话`">
    <ChatMessages ref="list" :chat="chat" :empty="'新的对话'" :bot-name="bot.name" @open="viewing = $event">
      <template #top><slot name="top" /></template>
    </ChatMessages>

    <ChatComposer
      ref="composer"
      v-model="draft"
      input-id="web-chat-input"
      :class="{ dropping: dragging, refusing: dragging && !acceptsDrop() }"
      label="发送消息"
      :placeholder="state.unavailable ? '网页对话未开启' : `发送消息给 ${bot.name}`"
      :disabled="state.unavailable"
      :ready="(!!draft.trim() || !!files.length) && !uploading && !state.unavailable"
      :stoppable="stoppable"
      :stopping="state.stopping"
      :error="state.error"
      @submit="submit"
      @stop="stopReply"
      @paste="paste"
      @dragenter="dragEnter"
      @dragover="dragOver"
      @dragleave="dragLeave"
      @drop="drop"
    >
      <template #above>
        <div v-if="dragging" class="drop-hint" role="status">{{ acceptsDrop() ? "松开即可上传" : "现在不能上传" }}</div>
        <div v-if="files.length" class="pending-files">
          <template v-for="file in files" :key="file.id">
            <span v-if="previews.get(file.id)" class="pending-image">
              <button
                type="button"
                class="pending-thumb"
                :aria-label="'查看 ' + file.name"
                @click="viewing = { kind: 'image', name: file.name, url: previews.get(file.id) }"
              >
                <img :src="previews.get(file.id)" :alt="file.name" />
              </button>
              <Button variant="secondary" size="icon-sm" class="pending-remove" :aria-label="'移除 ' + file.name" @click="removeFile(file.id)">×</Button>
            </span>
            <span v-else class="inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 text-xs"
              ><Icon :name="file.kind === 'image' ? 'image' : 'file'" /><span class="truncate">{{ file.name }}</span
              ><Button variant="ghost" size="icon-sm" :aria-label="'移除 ' + file.name" @click="removeFile(file.id)">×</Button></span
            >
          </template>
        </div>
        <input ref="fileInput" type="file" multiple class="hidden" aria-label="选择附件" @change="selectFiles" />
      </template>
      <template #before>
        <Button
          variant="ghost"
          size="icon"
          type="button"
          class="tool"
          :disabled="!uploadAvailable || uploading"
          :title="uploadTitle"
          :aria-label="uploading ? '正在上传' : '上传图片或文件'"
          @click="fileInput?.click()"
          ><span v-if="uploading && uploadProgress !== undefined" class="text-xs tabular-nums">{{ uploadProgress }}%</span
          ><LoaderCircle v-else-if="uploading" class="size-5 animate-spin" /><Plus v-else class="size-5"
        /></Button>
      </template>
      <template #after>
        <PickerMenu
          v-if="open && state.snapshot?.models?.length"
          v-model="modelValue"
          class="model"
          label="这个对话用的回复模型"
          placement="up"
          :options="modelOptions"
          :disabled="state.changing"
        >
          <Sparkles class="model-icon size-4" aria-hidden="true" /><span class="model-name truncate" :title="shortModel">{{ shortModel }}</span>
        </PickerMenu>
      </template>
    </ChatComposer>
    <AttachmentViewer :attachment="viewing" @close="viewing = undefined" />
  </ChatPane>
</template>
<script setup lang="ts">
import { Loader as LoaderCircle, Add as Plus, Stars as Sparkles } from "reicon-vue";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";

import type { ChatAttachment, ChatSnapshot, ChatUploadReply, ChatUploadStatus } from "../../../src/shared/chat";
import { api, ApiError } from "../lib/api";
import { formatBytes } from "../lib/format";
import type { PickerOption } from "../lib/picker";
import { webTitle } from "../lib/talk";
import { dismissToast, toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import { injectBotIdentity } from "../shell/bot-identity";
import Icon from "../shell/Icon.vue";
import { createWebChat } from "../state/web-chat";
import AttachmentViewer from "./AttachmentViewer.vue";
import ChatComposer from "./ChatComposer.vue";
import ChatMessages from "./ChatMessages.vue";
import ChatPane from "./ChatPane.vue";
import PickerMenu from "./PickerMenu.vue";
import { Button } from "./ui/button";

/**
 * The account holder's private chat with their own bot, on the web: the open conversation (the 对话 page's
 * list picks it). Each conversation counts as a private chat with its own history, and may pick its own role
 * card and reply model (only for itself; QQ and the rest keep 设置). The live `chat` topic keeps it current.
 */
/** The 对话 page shares its chat state (it lists and opens the conversations); on its own it keeps one. */
/** The host takes a file in parts of this size (`chat-uploads.ts`). */
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
const props = defineProps<{ chat?: ReturnType<typeof createWebChat> }>();
const chat = props.chat ?? createWebChat();
const { state, messages, typing } = chat;
const list = ref<InstanceType<typeof ChatMessages>>();
const topic = useTopic<ChatSnapshot>("chat");
watch(() => topic.data, chat.accept, { immediate: true });

// ---------- Conversations ----------
const conversations = computed(() => state.snapshot?.conversations ?? []);
/** The open conversation; absent on servers with a single web chat. */
const open = computed(() => conversations.value.find((item) => item.id === state.snapshot?.conversation.id));
async function act(body: Parameters<typeof chat.change>[0], done?: string) {
  const error = await chat.change(body);
  if (error) toast(error, "danger");
  else if (done) toast(done);
  return !error;
}

const bot = injectBotIdentity();

// ---------- Its reply model in this conversation ----------
const labelOf = (id?: string) => state.snapshot?.models?.find((model) => model.id === id)?.label ?? id ?? "";
const defaultModelLabel = computed(() => labelOf(state.snapshot?.defaultModel));
/** The picker shows only the model's name; the list shows name · service. */
const shortModel = computed(() => (open.value?.chatModel ? labelOf(open.value.chatModel) : defaultModelLabel.value || "设置里的模型").split(" · ")[0]);
const modelValue = computed({
  get: () => open.value?.chatModel ?? "@settings",
  set: (value: string) => {
    const conversation = open.value;
    if (!conversation) return;
    void act(
      { action: "update", id: conversation.id, chatModel: value === "@settings" ? null : value },
      `这个对话之后用 ${value === "@settings" ? defaultModelLabel.value || "设置里的模型" : labelOf(value)} 回复。`,
    );
  },
});
/** Model labels are "name · service": the name leads, the service is the quiet note. */
const modelOptions = computed<PickerOption[]>(() => [
  { value: "@settings", label: "跟随设置", note: defaultModelLabel.value.split(" · ")[0] },
  ...(state.snapshot?.models ?? []).map((model, index) => {
    const [name, ...service] = model.label.split(" · ");
    return { value: model.id, label: name ?? model.label, note: service.join(" · "), divider: index === 0 };
  }),
]);
watch(
  () => topic.unavailable,
  (unavailable) => {
    if (unavailable && !state.snapshot) state.unavailable = true;
  },
  { immediate: true },
);

const draft = ref(""),
  composer = ref<InstanceType<typeof ChatComposer>>();
defineExpose({
  /** Starts a message for the account holder to finish. */
  compose(text: string) {
    draft.value = text;
    void nextTick(() => composer.value?.field()?.focus());
  },
});
const fileInput = ref<HTMLInputElement>();
const files = ref<Array<{ id: string; name: string; kind: string }>>([]),
  /** Images can be sent; `fileUploads`: the conversation's computer also takes other files. */
  uploadAvailable = ref(false),
  fileUploads = ref(false),
  uploadMaxBytes = ref(180 * 1024),
  imageMaxBytes = ref(20 * 1024 * 1024),
  uploading = ref(false),
  /** Percent sent of a file that goes in parts. */
  uploadProgress = ref<number>();
/** Local previews of images waiting to be sent, by upload ID; a sent message keeps showing its own until the page closes. */
const previews = reactive(new Map<string, string>());
const localUrls: string[] = [];
/** The attachment open in the viewer. */
const viewing = ref<ChatAttachment>();
const uploadTitle = computed(() =>
  !uploadAvailable.value
    ? "现在不能上传"
    : fileUploads.value
      ? `上传图片或文件（图片不超过 ${formatBytes(imageMaxBytes.value)}，文件不超过 ${formatBytes(uploadMaxBytes.value)}）`
      : `上传图片（不超过 ${formatBytes(imageMaxBytes.value)}）；发其他文件要先连接电脑`,
);
function removeFile(id: string) {
  files.value = files.value.filter((file) => file.id !== id);
  const url = previews.get(id);
  previews.delete(id);
  if (url) URL.revokeObjectURL(url);
}
const IMAGE_FILE = /^image\/(png|jpeg|gif|webp)$/i;
const isImageFile = (file: File) => IMAGE_FILE.test(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name);
let uploadPoll: ReturnType<typeof setTimeout> | undefined,
  uploadToast: number | undefined,
  disposed = false,
  uploadGeneration = 0;
const uploadSession = computed(() => {
  const conversation = state.snapshot?.conversation;
  return JSON.stringify([conversation?.channel, conversation?.id, conversation?.session]);
});
watch(uploadSession, () => uploadGeneration++, { flush: "sync" });
const canUpload = () => !disposed && !state.unavailable && !state.changing && uploadAvailable.value;
function clearUploadError() {
  if (uploadToast !== undefined) dismissToast(uploadToast);
  uploadToast = undefined;
}

function showUploadError(message: string) {
  clearUploadError();
  uploadToast = toast(message, "danger");
}

async function checkUploads() {
  if (disposed) return;
  try {
    const result = await api<ChatUploadStatus>("/yesimbot/api/v1/chat/uploads", undefined, { fresh: true });
    if (!disposed) {
      uploadAvailable.value = result.available;
      fileUploads.value = result.files ?? result.available;
      uploadMaxBytes.value = result.maxBytes;
      imageMaxBytes.value = result.imageMaxBytes ?? result.maxBytes;
    }
  } catch {
    if (!disposed) uploadAvailable.value = fileUploads.value = false;
  } finally {
    if (!disposed) uploadPoll = setTimeout(checkUploads, 15000);
  }
}

/** A native file picker hands over its selection; the input is cleared only after the whole batch has settled. */
async function selectFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  if (uploading.value) return;
  try {
    await uploadFiles(Array.from(input.files ?? []));
  } finally {
    // Keep the native selection alive until the whole upload batch has settled.
    input.value = "";
  }
}

async function uploadFiles(selected: File[]) {
  if (uploading.value) return;
  if (!selected.length || !canUpload()) return;
  clearUploadError();
  if (selected.length + files.value.length > 8) {
    showUploadError("一次最多上传 8 个附件");
    return;
  }
  const token = uploadGeneration;
  const current = () => token === uploadGeneration && canUpload();
  // Keep an in-flight batch separate so a new conversation cannot inherit its late results.
  const uploadedFiles: typeof files.value = [];
  const uploadedPreviews = new Map<string, string>();
  let failureMessage = "上传未能确认，请检查电脑连接及文件大小后重试。";
  uploading.value = true;
  try {
    for (const file of selected) {
      if (!current()) return;
      // An image goes to the conversation itself; anything else (or a larger image) needs the computer.
      const limit = Math.max(isImageFile(file) ? imageMaxBytes.value : 0, fileUploads.value ? uploadMaxBytes.value : 0);
      failureMessage = limit ? `文件必须非空且不超过 ${formatBytes(limit)}` : COMPUTER_FOR_FILES;
      if (file.size > limit || !file.size) throw Error(failureMessage);
      failureMessage = "上传未能确认，请检查电脑连接及文件大小后重试。";
      // A file that fits in one part, or an image the bot can be shown, goes as it is; a larger one names its size and sends its first part.
      const parts = file.size > UPLOAD_PART_BYTES && !(isImageFile(file) && file.size <= imageMaxBytes.value);
      let reply = await api<ChatUploadReply>(
        `/yesimbot/api/v1/chat/uploads?name=${encodeURIComponent(file.name)}${parts ? `&size=${file.size}` : ""}`,
        undefined,
        { rawBody: parts ? file.slice(0, UPLOAD_PART_BYTES) : file },
      );
      while ("received" in reply) {
        if (!current()) return;
        uploadProgress.value = Math.floor((reply.received / file.size) * 100);
        reply = await api<ChatUploadReply>(`/yesimbot/api/v1/chat/uploads/${encodeURIComponent(reply.id)}?offset=${reply.received}`, undefined, {
          rawBody: file.slice(reply.received, reply.received + UPLOAD_PART_BYTES),
        });
      }
      uploadProgress.value = undefined;
      const uploaded = reply;
      if (!current()) return;
      uploadedFiles.push(uploaded);
      if (uploaded.kind === "image" && typeof URL.createObjectURL === "function") uploadedPreviews.set(uploaded.id, URL.createObjectURL(file));
    }
  } catch (error) {
    if (error instanceof ApiError && (error.code === "upload_computer_required" || error.code === "upload_computer_unavailable"))
      failureMessage = COMPUTER_FOR_FILES;
    if (current()) showUploadError(failureMessage);
  } finally {
    const keep = !disposed && current();
    if (keep) files.value.push(...uploadedFiles);
    for (const [id, url] of uploadedPreviews) {
      if (keep) {
        previews.set(id, url);
        localUrls.push(url);
      } else URL.revokeObjectURL(url);
    }
    if (!disposed) {
      uploading.value = false;
      uploadProgress.value = undefined;
    }
  }
}

// ---------- Dropping and pasting files ----------
const dragging = ref(false);
let dragDepth = 0;
const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
const acceptsDrop = () => canUpload() && !uploading.value;
const UPLOAD_UNAVAILABLE = "暂时无法上传：机器人尚未就绪，请稍后重试。";
const COMPUTER_FOR_FILES = "未连接电脑时仅可发送图片（PNG、JPG、GIF、WebP，不超过 20 MB）；发送其他文件需先连接网页对话绑定的电脑。";
/** Hand dropped or pasted files to the upload path; without a connected computer say why nothing happened. */
function receiveFiles(list: File[]) {
  if (!list.length) return;
  if (!uploadAvailable.value || state.unavailable) showUploadError(UPLOAD_UNAVAILABLE);
  else void uploadFiles(list);
}

function dragEnter(event: DragEvent) {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  dragging.value = true;
}

function dragOver(event: DragEvent) {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = acceptsDrop() ? "copy" : "none";
  dragging.value = true;
}

function dragLeave(event: DragEvent) {
  if (!carriesFiles(event)) return;
  // Entering a child fires leave on its parent first; only the last leave ends the drag.
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dragging.value = false;
}

function drop(event: DragEvent) {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  dragging.value = false;
  receiveFiles(Array.from(event.dataTransfer?.files ?? []));
}

function paste(event: ClipboardEvent) {
  const pasted = Array.from(event.clipboardData?.files ?? []);
  // Plain-text paste keeps the browser's own behaviour.
  if (!pasted.length) return;
  event.preventDefault();
  receiveFiles(pasted);
}
function submit() {
  const text = draft.value;
  if ((!text.trim() && !files.value.length) || uploading.value) return;
  list.value?.scrollToEnd(true);
  // The message shows and the input empties at once; a failure stays on the message with a retry.
  const sent = files.value;
  const attachments = sent.map((file) => ({
    kind: file.kind === "image" ? ("image" as const) : ("file" as const),
    name: file.name,
    ...(previews.has(file.id) ? { url: previews.get(file.id) } : {}),
  }));
  files.value = [];
  draft.value = "";
  // The sent bubble keeps showing the local previews until its saved copy arrives.
  for (const file of sent) previews.delete(file.id);
  return chat.send(
    text,
    sent.map((file) => file.id),
    attachments,
  );
}

// ---------- Stop ----------
/** While it replies and nothing is typed, the send button stops the reply instead. */
const stoppable = computed(() => typing.value && !draft.value.trim() && !files.value.length && !state.unavailable);
async function stopReply() {
  const error = await chat.stop();
  if (error) toast(error, "danger");
}

onMounted(() => {
  void checkUploads();
  void chat.load();
});
onBeforeUnmount(() => {
  disposed = true;
  for (const url of localUrls.splice(0)) URL.revokeObjectURL(url);
  previews.clear();
  clearUploadError();
  clearTimeout(uploadPoll);
  if (!props.chat) chat.dispose();
});
</script>
<style scoped>
@reference "../styles/app.css";

/* A file is being dragged over: dashed accent border and a centred hint over the composer. */
.composer.dropping {
  border-style: dashed;
  border-color: var(--accent);
}
.composer.dropping.refusing {
  @apply border-destructive;
}
.drop-hint {
  @apply bg-card/95 text-sm font-medium text-foreground;
  position: absolute;
  inset: 0;
  z-index: 1;
  display: grid;
  place-content: center;
  border-radius: inherit;
  pointer-events: none;
}
.composer.dropping:not(.refusing) .drop-hint {
  color: var(--accent);
}
/* Images and files waiting to be sent, above the text. */
.pending-files {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px 4px;
}
.pending-image {
  position: relative;
  display: inline-block;
}
.pending-thumb {
  @apply rounded-xl bg-muted;
  display: block;
  width: 56px;
  height: 56px;
  overflow: hidden;
  padding: 0;
  border: 1px solid var(--line);
  cursor: zoom-in;
}
.pending-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.pending-remove {
  @apply rounded-full shadow-sm;
  position: absolute;
  top: -8px;
  right: -8px;
  width: 20px;
  height: 20px;
  min-width: 0;
  font-size: 14px;
  line-height: 1;
}
.tool {
  @apply rounded-full text-muted-foreground;
  flex: none;
  margin: 4px 0;
}
.tool:hover {
  @apply text-foreground;
}
/* The reply model: a quiet name beside the text, opened upward. */
.model {
  flex: none;
  margin: 8px 0;
}
.model :deep([data-slot="select-trigger"]) {
  @apply rounded-full bg-transparent text-xs text-muted-foreground;
  height: 32px;
  gap: 4px;
  padding: 0 12px;
}
.model :deep([data-slot="select-trigger"]:hover) {
  @apply bg-muted text-foreground;
}
.model-name {
  display: block;
  max-width: 180px;
}
.model-icon {
  display: none;
}
/* A narrow column keeps the text room: the model shows as an icon alone, its name is in the menu. */
@container chat (max-width: 520px) {
  .model-icon {
    display: block;
  }
  .model-name,
  .model :deep([data-slot="select-trigger"] > svg:last-child) {
    display: none;
  }
  .model :deep([data-slot="select-trigger"]) {
    width: 36px;
    height: 36px;
    padding: 0;
    justify-content: center;
  }
  .model {
    margin: 4px 0;
  }
}
/* On a phone the reply model is not shown. */
@media (max-width: 640px) {
  .model {
    display: none;
  }
}
</style>
