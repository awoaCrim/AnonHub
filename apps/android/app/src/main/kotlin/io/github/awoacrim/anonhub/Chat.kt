package io.github.awoacrim.anonhub

import android.app.Application
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.URLEncoder
import java.util.UUID

/** A message as the site's web chat lists it (`ChatMessage` in plugins/console/src/shared/chat.ts). */
data class Message(
  val id: String,
  val fromBot: Boolean,
  val text: String,
  val at: Long,
  val failed: Boolean = false,
  val sending: Boolean = false,
  val attachments: List<Attachment> = emptyList(),
  val choices: List<String> = emptyList(),
  val reaction: String? = null,
  /** In a group: the member who wrote it, and whom it was for when it was a word to one member only. */
  val sender: String? = null,
  val to: String? = null,
  /** How the bot's work behind it ended, when not well. */
  val outcome: String? = null,
  /** A send from this phone: the uploads it carries, sent again with a retry. */
  val uploads: List<String> = emptyList(),
)

/** A file in a message; `text`: a list the message carries itself, shown here rather than fetched. */
data class Attachment(val image: Boolean, val name: String, val url: String?, val text: String? = null)

/** A file chosen for the next message, already on the site; `preview` is its address on this phone. */
data class Picked(val id: String, val name: String, val image: Boolean, val preview: String)

/** A group of bots where the account holder and they talk (`BotGroup` in plugins/console/src/shared/agents.ts). */
data class Group(val id: String, val title: String, val members: List<String>, val foldLong: Boolean)

/** A reply model a conversation can choose; the site labels it "name · service". */
data class ModelChoice(val id: String, val name: String, val service: String)

/** The mic of the message box: the site turns no speech into text, or it can, is being spoken to, or is working on it. */
enum class Voice { Unavailable, Ready, Recording, Transcribing }

/** What the chat shows: the open channel's latest snapshot with this phone's unconfirmed sends after it. */
data class ChatState(
  val loaded: Boolean = false,
  /** "": the private chat with the bot; otherwise the open group's ID. */
  val channel: String = "",
  /** The bot's name, as the site calls it. */
  val botName: String = "",
  val groups: List<Group> = emptyList(),
  /** Every bot that can be in a group, and the main one, which is in each. */
  val bots: List<String> = emptyList(),
  val main: String = "",
  val messages: List<Message> = emptyList(),
  val typing: Boolean = false,
  val activity: String? = null,
  val failure: String? = null,
  /** In a group: the members answering now. */
  val replying: List<String> = emptyList(),
  /** The private chat's open conversation and its reply model; null where it cannot choose one. */
  val conversation: String? = null,
  val chatModel: String? = null,
  val models: List<ModelChoice> = emptyList(),
  val defaultModel: String? = null,
  /** The live connection is down; the chat shows what it last had. */
  val offline: Boolean = false,
  /** The site ended the session (signed out elsewhere, or it expired). */
  val signedOut: Boolean = false,
  /** The account is no owner: the site has no web chat for it. */
  val noChat: Boolean = false,
  /** Files chosen for the next message, and whether more are still uploading. */
  val picked: List<Picked> = emptyList(),
  val uploading: Boolean = false,
  val voice: Voice = Voice.Unavailable,
  /** A change (model, new conversation, group) is on its way. */
  val changing: Boolean = false,
) {
  val group: Group? get() = groups.firstOrNull { it.id == channel }
  val title: String get() = group?.let { "# ${it.title}" } ?: botName.ifEmpty { "对话" }

  fun label(model: String?): String? = models.firstOrNull { it.id == model }?.name ?: model
}

/**
 * The web chat with the bot and its groups, live: the site's event stream (topics `chat`, `agents` and `groups`)
 * sends the private chat's whole snapshot and the groups on every change; a group's messages are read when it says
 * something was said there. A sent message shows at once under its client ID, which the site keeps as the message's
 * ID, and is retried under it while no answer arrives (the site deduplicates).
 */
class ChatModel(application: Application) : AndroidViewModel(application) {
  private val site = Site.get(application)
  private val state = MutableStateFlow(ChatState())
  val chat: StateFlow<ChatState> = state
  private val toasts = MutableSharedFlow<String>(extraBufferCapacity = 8)

  /** Each chat's unsent words and caret, by channel; kept while the screen turns or another chat is open. */
  val drafts = mutableStateMapOf<String, TextFieldValue>()

  /** What to tell the person in passing: a change made, or why it was not. */
  val notes: SharedFlow<String> = toasts

  private var origin: String? = null
  private var channel = ""
  private var direct: JSONObject? = null
  private var groupRead: Pair<String, JSONObject>? = null
  private var agents: JSONObject? = null
  private var groupLoad: Job? = null

  /** Sends not yet in a snapshot, with the channel each is for. */
  private val pending = mutableListOf<Pair<String, Message>>()
  private val picked = mutableListOf<Picked>()
  private var uploading = false
  private var changing = false
  private var recording: Pair<String, Recorder>? = null
  private var events: EventSource? = null
  private var reconnect: Job? = null

  /** Starts or resumes the live chat with the connected site. */
  fun start(origin: String) {
    if (this.origin != origin) {
      this.origin = origin
      channel = ""
      direct = null
      groupRead = null
      agents = null
      pending.clear()
      picked.clear()
      recording?.second?.discard()
      recording = null
      state.value = ChatState()
    }
    if (events != null) return
    // Signed in again, or back from the background: the stream decides afresh.
    state.update { it.copy(signedOut = false, noChat = false) }
    listen(origin)
  }

  /** The app went to the background: the live stream closes until it comes back, and Android takes the microphone. */
  fun pause() {
    finishRecording()
    reconnect?.cancel()
    events?.cancel()
    events = null
  }

  /** Starts recording speech for the open chat's draft; the app has the permission by now. */
  fun record() {
    if (state.value.voice != Voice.Ready) return
    val recorder = Recorder(getApplication())
    try {
      recorder.start()
    } catch (_: Exception) {
      recorder.discard()
      toasts.tryEmit("麦克风用不了，可能正被其他应用占用")
      return
    }
    recording = channel to recorder
    state.update { it.copy(voice = Voice.Recording) }
  }

  /** Ends the recording and has the site turn it into text, which joins the draft it was spoken for; nothing is sent. */
  fun finishRecording() {
    val (target, recorder) = recording ?: return
    val origin = origin ?: return
    recording = null
    if (!recorder.stop()) {
      recorder.file.delete()
      toasts.tryEmit(NOTHING_HEARD)
      state.update { it.copy(voice = Voice.Ready) }
      return
    }
    state.update { it.copy(voice = Voice.Transcribing) }
    viewModelScope.launch {
      try {
        val bytes = withContext(Dispatchers.IO) { recorder.file.readBytes() }
        val heard = JSONObject(site.transcribe(origin, bytes)).optString("text")
        if (heard.isEmpty()) toasts.tryEmit(NOTHING_HEARD)
        else {
          val draft = drafts[target]?.text.orEmpty()
          // Only words written with spaces are kept apart by one.
          val apart = draft.lastOrNull()?.isLatin() == true && heard.first().isLatin()
          val text = if (apart) "$draft $heard" else draft + heard
          drafts[target] = TextFieldValue(text, TextRange(text.length))
        }
      } catch (error: Site.SiteError) {
        if (error.code == "login_required") state.update { it.copy(signedOut = true) }
        toasts.tryEmit(
          when (error.code) {
            "login_required" -> "登录已过期，请重新登录"
            "recording_too_large" -> "这段录音太长了，请分几次说"
            else -> "语音没有识别成功，请重新说一次"
          },
        )
      } catch (_: IOException) {
        toasts.tryEmit("网络连接不上，语音没有识别，请重新说一次")
      } finally {
        recorder.file.delete()
        // Connected to another site meanwhile: that one's mic is its own.
        state.update { if (it.voice == Voice.Transcribing) it.copy(voice = Voice.Ready) else it }
      }
    }
  }

  private fun Char.isLatin() = code < 128 && isLetterOrDigit()

  /** Whether the site turns speech into text; asked each time it is connected to. */
  private suspend fun askVoice(origin: String) {
    val available =
      try {
        JSONObject(site.get(origin, "/yesimbot/api/v1/speech")).optBoolean("available")
      } catch (_: IOException) {
        return
      }
    state.update {
      if (available && it.voice == Voice.Unavailable) it.copy(voice = Voice.Ready) else if (!available && it.voice == Voice.Ready) it.copy(voice = Voice.Unavailable) else it
    }
  }

  /** Opens the private chat ("") or a group. */
  fun open(id: String) {
    if (id == channel) return
    channel = id
    picked.clear()
    publish()
    if (id.isNotEmpty()) loadGroup()
  }

  fun send(text: String) {
    val origin = origin ?: return
    val body = text.trim()
    if (uploading || (body.isEmpty() && picked.isEmpty())) return
    val message =
      Message(
        UUID.randomUUID().toString(),
        fromBot = false,
        text = body,
        at = System.currentTimeMillis(),
        sending = true,
        attachments = picked.map { Attachment(it.image, it.name, it.preview) },
        uploads = picked.map { it.id },
      )
    picked.clear()
    pending += channel to message
    publish()
    deliver(origin, channel, message, state.value.conversation)
  }

  fun retry(id: String) {
    val origin = origin ?: return
    val index = pending.indexOfFirst { it.second.id == id && it.second.failed }
    if (index < 0) return
    val (target, message) = pending[index]
    pending[index] = target to message.copy(failed = false, sending = true)
    publish()
    deliver(origin, target, pending[index].second, state.value.conversation)
  }

  fun stop() {
    val origin = origin ?: return
    val conversation = state.value.conversation ?: return
    viewModelScope.launch {
      runCatching { site.post(origin, "/yesimbot/api/v1/chat/stop", JSONObject().put("conversation", conversation)) }
        .onFailure { toasts.tryEmit("停止失败，请稍后重试") }
    }
  }

  /** The private chat's reply model from now on; null: the one from 设置. */
  fun chooseModel(model: String?) {
    val now = state.value
    val conversation = now.conversation ?: return
    val name = now.label(model ?: now.defaultModel) ?: "设置里的模型"
    change(
      "/yesimbot/api/v1/chat/conversations",
      JSONObject().put("action", "update").put("id", conversation).put("chatModel", model ?: JSONObject.NULL),
      "这个对话之后用 $name 回复",
    )
  }

  /** The private chat starts afresh: its history stays, the bot carries nothing of it into the new conversation. */
  fun newConversation() {
    val where = direct?.optJSONObject("conversation") ?: return
    change(
      "/yesimbot/api/v1/conversations/archive",
      JSONObject().put("channel", where.optString("channel")).put("session", where.optString("session")),
      "已开始新对话",
    ) { refresh() }
  }

  /** Makes a group, or changes the open one, then shows it. */
  fun saveGroup(id: String?, title: String, members: List<String>, foldLong: Boolean) {
    val body = JSONObject().put("title", title.trim()).put("members", JSONArray(members)).put("foldLong", foldLong)
    if (id == null) body.put("action", "create") else body.put("action", "update").put("id", id)
    change("/yesimbot/api/v1/agents/groups", body, if (id == null) "已创建" else "已保存") { reply ->
      reply.optString("id").ifEmpty { null }?.let { created ->
        // The topic may name the group a moment later; it is listed from the reply at once.
        val listed = agents?.optJSONArray("groups")
        if (listed != null && listed.objects().none { it.optString("id") == created }) listed.put(JSONObject().put("id", created).put("title", title.trim()).put("members", JSONArray(members)))
        open(created)
      }
    }
  }

  fun removeGroup(id: String) {
    change("/yesimbot/api/v1/agents/groups", JSONObject().put("action", "remove").put("id", id), "已删除") { if (channel == id) open("") }
  }

  private fun change(path: String, body: JSONObject, done: String, then: suspend (JSONObject) -> Unit = {}) {
    val origin = origin ?: return
    if (changing) return
    changing = true
    publish()
    viewModelScope.launch {
      try {
        val reply = site.post(origin, path, body)
        then(runCatching { JSONObject(reply) }.getOrDefault(JSONObject()))
        toasts.tryEmit(done)
      } catch (error: Site.SiteError) {
        if (error.code == "login_required") state.update { it.copy(signedOut = true) }
        toasts.tryEmit(
          when (error.code) {
            "unknown_model" -> "此模型当前不可用，请选择其他模型"
            "conversation_not_found" -> "这个对话已经不在了"
            "login_required" -> "登录已过期，请重新登录"
            else -> "没有改成，请稍后再试"
          },
        )
      } catch (_: IOException) {
        toasts.tryEmit("网络连接不上，请稍后再试")
      } finally {
        changing = false
        publish()
      }
    }
  }

  /** Reads the private chat again, for a change the live stream does not announce. */
  private suspend fun refresh() {
    val origin = origin ?: return
    runCatching { JSONObject(site.get(origin, "/yesimbot/api/v1/chat")) }.getOrNull()?.let {
      direct = it
      publish()
    }
  }

  /** Reads the open group's messages; a later read replaces one still on its way. */
  private fun loadGroup() {
    val origin = origin ?: return
    val id = channel.ifEmpty { return }
    groupLoad?.cancel()
    groupLoad =
      viewModelScope.launch {
        val read =
          try {
            JSONObject(site.get(origin, "/yesimbot/api/v1/agents/groups/messages?id=${URLEncoder.encode(id, "UTF-8")}"))
          } catch (error: Site.SiteError) {
            if (error.code == "group_not_found") open("") else if (error.code == "login_required") state.update { it.copy(signedOut = true) }
            return@launch
          } catch (_: IOException) {
            return@launch
          }
        if (channel != id) return@launch
        groupRead = id to read
        publish()
      }
  }

  /**
   * Uploads the chosen files for the next message, as the web chat does: an image goes to the conversation itself, any
   * other file (or a larger image) to its computer, a large file in parts.
   */
  fun attach(uris: List<Uri>) {
    val origin = origin ?: return
    if (uris.isEmpty() || uploading || channel.isNotEmpty()) return
    uploading = true
    publish()
    viewModelScope.launch {
      try {
        val status = JSONObject(site.get(origin, "/yesimbot/api/v1/chat/uploads"))
        val imageMax = status.optLong("imageMaxBytes")
        val fileMax = if (status.optBoolean("files")) status.optLong("maxBytes") else 0L
        for (uri in uris) {
          val chosen = describe(uri) ?: throw UploadError("读不到这个文件")
          val limit = maxOf(if (chosen.image) imageMax else 0L, fileMax)
          if (limit == 0L) throw UploadError(COMPUTER_FOR_FILES)
          if (chosen.size <= 0 || chosen.size > limit) throw UploadError("文件必须非空且不超过 ${bytes(limit)}")
          picked += upload(origin, uri, chosen, partly = chosen.size > PART_BYTES && !(chosen.image && chosen.size <= imageMax))
          publish()
        }
      } catch (error: UploadError) {
        toasts.tryEmit(error.message.orEmpty())
      } catch (error: Site.SiteError) {
        if (error.code == "login_required") state.update { it.copy(signedOut = true) }
        toasts.tryEmit(if (error.code.startsWith("upload_computer")) COMPUTER_FOR_FILES else "上传失败，请重试")
      } catch (_: IOException) {
        toasts.tryEmit("上传失败，请检查网络后重试")
      } finally {
        uploading = false
        publish()
      }
    }
  }

  fun unpick(id: String) {
    picked.removeAll { it.id == id }
    publish()
  }

  private class Chosen(val name: String, val size: Long, val image: Boolean)

  private class UploadError(message: String) : Exception(message)

  private fun describe(uri: Uri): Chosen? {
    val resolver = getApplication<Application>().contentResolver
    val type = resolver.getType(uri).orEmpty()
    return resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
      if (!row.moveToFirst()) return null
      val name = row.getString(0)?.ifBlank { null } ?: "file"
      Chosen(name, if (row.isNull(1)) -1 else row.getLong(1), type in IMAGE_TYPES)
    }
  }

  /** One file, whole, or its first part with its size and then each later part at the offset the site has. */
  private suspend fun upload(origin: String, uri: Uri, chosen: Chosen, partly: Boolean): Picked {
    val input = getApplication<Application>().contentResolver.openInputStream(uri) ?: throw UploadError("读不到这个文件")
    return input.use { stream ->
      val name = URLEncoder.encode(chosen.name, "UTF-8").replace("+", "%20")
      val size = if (partly) "&size=${chosen.size}" else ""
      var reply = JSONObject(site.postBytes(origin, "/yesimbot/api/v1/chat/uploads?name=$name$size", stream.part(partly)))
      while (reply.has("received")) {
        reply = JSONObject(site.postBytes(origin, "/yesimbot/api/v1/chat/uploads/${reply.getString("id")}?offset=${reply.getLong("received")}", stream.part(true)))
      }
      Picked(reply.getString("id"), reply.optString("name", chosen.name), reply.optString("kind") == "image", uri.toString())
    }
  }

  private fun InputStream.part(partly: Boolean): ByteArray {
    if (!partly) return readBytes()
    val buffer = ByteArray(PART_BYTES)
    var filled = 0
    while (filled < buffer.size) {
      val read = read(buffer, filled, buffer.size - filled)
      if (read < 0) break
      filled += read
    }
    return buffer.copyOf(filled)
  }

  private fun deliver(origin: String, target: String, message: Message, conversation: String?) {
    viewModelScope.launch {
      val body = JSONObject().put("text", message.text).put("clientId", message.id)
      if (message.uploads.isNotEmpty()) body.put("uploads", JSONArray(message.uploads))
      val path = if (target.isEmpty()) "/yesimbot/api/v1/chat/send" else "/yesimbot/api/v1/agents/groups/messages"
      if (target.isNotEmpty()) body.put("conversation", target) else if (conversation != null) body.put("conversation", conversation)
      for (wait in RETRY_DELAYS) {
        try {
          site.post(origin, path, body)
          if (target.isNotEmpty() && target == channel) loadGroup()
          return@launch
        } catch (error: Site.SiteError) {
          if (error.code == "login_required") state.update { it.copy(signedOut = true) }
          break
        } catch (_: IOException) {
          if (wait == null) break
          delay(wait)
        }
      }
      val index = pending.indexOfFirst { it.second.id == message.id }
      if (index >= 0) pending[index] = target to pending[index].second.copy(sending = false, failed = true)
      publish()
    }
  }

  private fun listen(origin: String) {
    val request = Request.Builder().url("$origin/yesimbot/api/v1/events?topics=chat,agents,groups").header("Accept", "text/event-stream").build()
    events =
      EventSources.createFactory(site.http.newBuilder().readTimeout(java.time.Duration.ZERO).build()).newEventSource(
        request,
        object : EventSourceListener() {
          override fun onOpen(eventSource: EventSource, response: Response) {
            state.update { it.copy(offline = false) }
            viewModelScope.launch { askVoice(origin) }
          }

          override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
            val event = runCatching { JSONObject(data) }.getOrNull()
            when (type) {
              "snapshot", "update" -> {
                val payload = event?.optJSONObject("data") ?: return
                viewModelScope.launch { accept(event.optString("topic"), payload) }
              }
              "unavailable" -> if (event?.optString("topic") == "chat") state.update { it.copy(loaded = true, noChat = true) }
              "closed" -> if (data.contains("session_ended")) state.update { it.copy(signedOut = true) }
            }
          }

          override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
            val code = response?.code
            if (code == 401) state.update { it.copy(signedOut = true) }
            if (code == 403) state.update { it.copy(loaded = true, noChat = true) }
            again(origin, eventSource)
          }

          override fun onClosed(eventSource: EventSource) = again(origin, eventSource)
        },
      )
  }

  /** The stream ended: try again shortly while the chat is open, unless the session ended. */
  private fun again(origin: String, source: EventSource) {
    viewModelScope.launch {
      if (events !== source) return@launch
      events = null
      state.update { it.copy(offline = true) }
      if (state.value.signedOut || state.value.noChat) return@launch
      reconnect =
        viewModelScope.launch {
          delay(3000)
          if (events == null && this@ChatModel.origin == origin) listen(origin)
        }
    }
  }

  private fun accept(topic: String, data: JSONObject) {
    when (topic) {
      "chat" -> direct = data
      "agents" -> {
        agents = data
        // The open group was removed elsewhere.
        if (channel.isNotEmpty() && data.optJSONArray("groups").objects().none { it.optString("id") == channel }) open("")
      }
      // Something was said in a group, or who answers there changed.
      "groups" -> if (channel.isNotEmpty()) loadGroup()
      else -> return
    }
    publish()
  }

  private fun publish() {
    val origin = origin ?: return
    val agents = agents
    val groups =
      agents?.optJSONArray("groups").objects().map { Group(it.optString("id"), it.optString("title"), it.optJSONArray("members").strings(), it.optBoolean("foldLong", true)) }
    val read = if (channel.isEmpty()) direct else groupRead?.takeIf { it.first == channel }?.second
    val messages = read?.optJSONArray("messages").objects().map { message(it, origin) }
    val listed = messages.mapTo(HashSet()) { it.id }
    pending.removeAll { (target, message) -> target == channel && message.id in listed }
    val conversation = direct?.optJSONObject("conversation")?.let { if (it.has("id")) it.optString("id") else null }
    val open = direct?.optJSONArray("conversations").objects().firstOrNull { it.optString("id") == conversation }
    state.update {
      it.copy(
        loaded = direct != null,
        channel = channel,
        botName = direct?.optString("botName").orEmpty(),
        groups = groups,
        bots = agents?.optJSONArray("items").objects().map { bot -> bot.optString("name") },
        main = agents?.optString("main").orEmpty(),
        messages = messages + pending.filter { (target) -> target == channel }.map { (_, message) -> message },
        typing = read?.optBoolean("typing") == true,
        activity = if (channel.isEmpty()) read?.optString("activity")?.ifEmpty { null } else null,
        failure = if (channel.isEmpty()) read?.optJSONObject("failure")?.optString("text")?.ifEmpty { null } else null,
        replying = read?.optJSONArray("replying").strings(),
        conversation = if (open != null) conversation else null,
        chatModel = open?.optString("chatModel")?.ifEmpty { null },
        models =
          direct?.optJSONArray("models").objects().map { model ->
            val label = model.optString("label").split(" · ")
            ModelChoice(model.optString("id"), label.first(), label.drop(1).joinToString(" · "))
          },
        defaultModel = direct?.optString("defaultModel")?.ifEmpty { null },
        picked = picked.toList(),
        uploading = uploading,
        changing = changing,
      )
    }
  }

  override fun onCleared() {
    recording?.second?.discard()
    recording = null
    pause()
  }

  private companion object {
    /** Waits before each retry of a send that got no answer; null: no more. */
    val RETRY_DELAYS = listOf(1500L, 4000L, null)

    /** The size of each part of a large upload: the site's own (`PART_BYTES` in chat-uploads.ts). */
    const val PART_BYTES = 8 * 1024 * 1024

    /** The images the site keeps in the conversation itself; anything else needs its computer. */
    val IMAGE_TYPES = setOf("image/png", "image/jpeg", "image/gif", "image/webp")

    const val NOTHING_HEARD = "没有听到说话"
    const val COMPUTER_FOR_FILES = "发送图片以外的文件需要先连接电脑"

    /** How a bot's work ended, as the web chat words it. */
    val OUTCOMES = mapOf("failed" to "没有完成", "waiting" to "等你处理", "cancelled" to "已取消", "unknown" to "结果未确认")

    fun bytes(size: Long): String = if (size >= 1024 * 1024) "${size / (1024 * 1024)} MB" else "${maxOf(1, size / 1024)} KB"

    fun message(item: JSONObject, origin: String) =
      Message(
        id = item.getString("id"),
        fromBot = item.optString("role") == "bot",
        text = item.optString("text"),
        at = item.optLong("at"),
        failed = item.optString("status") == "failed",
        sending = item.optString("status") == "sending",
        attachments =
          item.optJSONArray("attachments").objects().map {
            val url = it.optString("url").ifEmpty { null }
            Attachment(it.optString("kind") == "image", it.optString("name"), url?.let { path -> if (path.startsWith("/")) origin + path else path })
          } + item.optJSONArray("lists").objects().map { Attachment(false, it.optString("name"), null, it.optString("text")) },
        choices = item.optJSONArray("choices").strings(),
        reaction = item.optString("reaction").ifEmpty { null },
        sender = item.optString("sender").ifEmpty { null },
        to = item.optString("to").ifEmpty { null },
        outcome = OUTCOMES[item.optString("outcome")],
      )

    fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

    fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).mapNotNull { optString(it).ifEmpty { null } }
  }
}
