package io.github.awoacrim.anonhub

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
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
)

data class Attachment(val image: Boolean, val name: String, val url: String?)

/** What the chat shows: the site's latest snapshot with this phone's unconfirmed sends after it. */
data class ChatState(
  val loaded: Boolean = false,
  val conversation: String? = null,
  val title: String = "",
  val messages: List<Message> = emptyList(),
  val typing: Boolean = false,
  val activity: String? = null,
  val failure: String? = null,
  /** The live connection is down; the chat shows what it last had. */
  val offline: Boolean = false,
  /** The site ended the session (signed out elsewhere, or it expired). */
  val signedOut: Boolean = false,
  /** The account is no owner: the site has no web chat for it. */
  val noChat: Boolean = false,
  val error: String? = null,
)

/**
 * The web chat with the bot, live: one read of `/yesimbot/api/v1/chat`, then the `chat` topic of the site's event
 * stream, which sends the whole snapshot again on every change. A sent message shows at once under its client ID,
 * which the site keeps as the message's ID, and is retried under it while no answer arrives (the site deduplicates).
 */
class ChatModel(application: Application) : AndroidViewModel(application) {
  private val site = Site.get(application)
  private val state = MutableStateFlow(ChatState())
  val chat: StateFlow<ChatState> = state

  private var snapshot: ChatState = ChatState()
  private val pending = mutableListOf<Message>()
  private var events: EventSource? = null
  private var reconnect: Job? = null
  private var origin: String? = null

  /** Starts or resumes the live chat with the connected site. */
  fun start(origin: String) {
    if (this.origin != origin) {
      this.origin = origin
      snapshot = ChatState()
      pending.clear()
      publish()
    }
    if (events != null) return
    // Signed in again, or back from the background: the stream decides afresh.
    state.update { it.copy(signedOut = false, noChat = false) }
    listen(origin)
  }

  /** The app went to the background: the live stream closes until it comes back. */
  fun pause() {
    reconnect?.cancel()
    events?.cancel()
    events = null
  }

  fun send(text: String) {
    val origin = origin ?: return
    val body = text.trim()
    if (body.isEmpty()) return
    val message = Message(UUID.randomUUID().toString(), fromBot = false, text = body, at = System.currentTimeMillis(), sending = true)
    pending += message
    publish()
    deliver(origin, message, snapshot.conversation)
  }

  fun retry(id: String) {
    val origin = origin ?: return
    val index = pending.indexOfFirst { it.id == id && it.failed }
    if (index < 0) return
    pending[index] = pending[index].copy(failed = false, sending = true)
    publish()
    deliver(origin, pending[index], snapshot.conversation)
  }

  fun stop() {
    val origin = origin ?: return
    val conversation = snapshot.conversation ?: return
    viewModelScope.launch {
      runCatching { site.post(origin, "/yesimbot/api/v1/chat/stop", JSONObject().put("conversation", conversation)) }
        .onFailure { state.update { it.copy(error = "停止失败，请稍后重试") } }
    }
  }

  fun dismissError() = state.update { it.copy(error = null) }

  private fun deliver(origin: String, message: Message, conversation: String?) {
    viewModelScope.launch {
      val body = JSONObject().put("text", message.text).put("clientId", message.id)
      if (conversation != null) body.put("conversation", conversation)
      for (wait in RETRY_DELAYS) {
        try {
          site.post(origin, "/yesimbot/api/v1/chat/send", body)
          return@launch
        } catch (error: Site.SiteError) {
          if (error.code == "login_required") state.update { it.copy(signedOut = true) }
          break
        } catch (_: IOException) {
          if (wait == null) break
          delay(wait)
        }
      }
      val index = pending.indexOfFirst { it.id == message.id }
      if (index >= 0) pending[index] = pending[index].copy(sending = false, failed = true)
      publish()
    }
  }

  private fun listen(origin: String) {
    val request = Request.Builder().url("$origin/yesimbot/api/v1/events?topics=chat").header("Accept", "text/event-stream").build()
    events =
      EventSources.createFactory(site.http.newBuilder().readTimeout(java.time.Duration.ZERO).build()).newEventSource(
        request,
        object : EventSourceListener() {
          override fun onOpen(eventSource: EventSource, response: Response) {
            state.update { it.copy(offline = false) }
          }

          override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
            when (type) {
              "snapshot", "update" -> {
                val event = runCatching { JSONObject(data) }.getOrNull() ?: return
                if (event.optString("topic") != "chat") return
                val read = runCatching { parse(event.getJSONObject("data"), origin) }.getOrNull() ?: return
                viewModelScope.launch { accept(read) }
              }
              "unavailable" -> state.update { it.copy(loaded = true, noChat = true) }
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

  private fun accept(read: ChatState) {
    snapshot = read
    val listed = read.messages.mapTo(HashSet()) { it.id }
    pending.removeAll { it.id in listed }
    publish()
  }

  private fun publish() {
    state.update {
      snapshot.copy(
        messages = snapshot.messages + pending,
        offline = it.offline,
        signedOut = it.signedOut || snapshot.signedOut,
        noChat = it.noChat,
        error = it.error,
      )
    }
  }

  override fun onCleared() {
    pause()
  }

  private companion object {
    /** Waits before each retry of a send that got no answer; null: no more. */
    val RETRY_DELAYS = listOf(1500L, 4000L, null)

    fun parse(data: JSONObject, origin: String): ChatState {
      val conversation = data.optJSONObject("conversation")?.let { if (it.has("id")) it.optString("id") else null }
      val title =
        data
          .optJSONArray("conversations")
          .objects()
          .firstOrNull { it.optString("id") == conversation }
          ?.optString("title")
          .orEmpty()
      return ChatState(
        loaded = true,
        conversation = conversation,
        title = title,
        messages = data.optJSONArray("messages").objects().map { message(it, origin) },
        typing = data.optBoolean("typing"),
        activity = data.optString("activity").ifEmpty { null },
        failure = data.optJSONObject("failure")?.optString("text")?.ifEmpty { null },
      )
    }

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
          },
        choices = item.optJSONArray("choices").strings(),
        reaction = item.optString("reaction").ifEmpty { null },
      )

    fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

    fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).mapNotNull { optString(it).ifEmpty { null } }
  }
}
