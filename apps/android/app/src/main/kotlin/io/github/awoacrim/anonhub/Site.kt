package io.github.awoacrim.anonhub

import android.content.Context
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebSettings
import androidx.core.content.edit
import androidx.core.net.toUri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * The website the app is connected to, as the desktop app connects to one: its origin, and whether the person has
 * signed in there. Until then the app shows only the page that connects. The sign-in itself is the site's own page,
 * so the session is the WebView's cookie, which the app's own requests share.
 */
class Site private constructor(context: Context) {
  private val prefs = context.getSharedPreferences("site", Context.MODE_PRIVATE)
  private val state = MutableStateFlow(read())

  /** The connected website's origin, or null while connecting or disconnected. */
  val connected: StateFlow<String?> = state

  /** The last address typed, kept for the connect page. */
  val lastOrigin: String? get() = prefs.getString(ORIGIN, null)

  val userAgent = "${WebSettings.getDefaultUserAgent(context)} YesImBotApp/${BuildConfig.VERSION_NAME}"

  val http: OkHttpClient =
    OkHttpClient
      .Builder()
      .cookieJar(WebCookies)
      .connectTimeout(15, TimeUnit.SECONDS)
      .addInterceptor { chain ->
        val request = chain.request()
        // The site accepts writes only from its own pages, which it tells by their Origin.
        val origin = "${request.url.scheme}://${request.url.host}${portSuffix(request.url)}"
        chain.proceed(request.newBuilder().header("User-Agent", userAgent).header("Origin", origin).build())
      }.build()

  fun connect(origin: String) {
    prefs.edit {
      putString(ORIGIN, origin)
      putBoolean(CONNECTED, true)
    }
    state.value = origin
  }

  /** Signs out on the website and forgets its session here; the address stays for next time. */
  suspend fun disconnect() {
    val origin = state.value
    state.value = null
    prefs.edit { putBoolean(CONNECTED, false) }
    // Already signed out there, or unreachable: forgetting the session here is what matters.
    if (origin != null)
      try {
        post(origin, "/yesimbot/admin/logout", JSONObject())
      } catch (_: IOException) {
      }
    withContext(Dispatchers.Main) {
      CookieManager.getInstance().removeAllCookies(null)
      CookieManager.getInstance().flush()
    }
  }

  /** The site's sign-in state; null when it is no AnonHub site or cannot be reached. */
  suspend fun session(origin: String): Session? =
    runCatching {
      val body = JSONObject(get(origin, "/yesimbot/admin/session"))
      if (!body.has("authenticated")) return null
      Session(body.optBoolean("authenticated"), body.optString("role").ifEmpty { null })
    }.getOrNull()

  suspend fun get(origin: String, path: String): String = call(Request.Builder().url(origin + path).build())

  suspend fun post(origin: String, path: String, body: JSONObject): String =
    call(Request.Builder().url(origin + path).post(body.toString().toRequestBody(JSON)).build())

  /** A file's bytes as the request body, as the web chat uploads one. */
  suspend fun postBytes(origin: String, path: String, bytes: ByteArray): String =
    call(Request.Builder().url(origin + path).post(bytes.toRequestBody(BYTES)).build())

  /** A recording's words, as `{ text }`. The site answers once it has heard all of it, which takes a while for a long one. */
  suspend fun transcribe(origin: String, recording: ByteArray): String =
    call(
      Request.Builder().url("$origin/yesimbot/api/v1/speech").post(recording.toRequestBody(BYTES)).build(),
      http.newBuilder().readTimeout(5, TimeUnit.MINUTES).build(),
    )

  private suspend fun call(request: Request, client: OkHttpClient = http): String =
    withContext(Dispatchers.IO) {
      client.newCall(request).execute().use { response ->
        val text = response.body.string()
        if (!response.isSuccessful) throw SiteError(response.code, runCatching { JSONObject(text).optString("message") }.getOrNull().orEmpty())
        text
      }
    }

  private fun read(): String? = prefs.getString(ORIGIN, null)?.takeIf { prefs.getBoolean(CONNECTED, false) }

  class Session(val authenticated: Boolean, val role: String?)

  class SiteError(val status: Int, val code: String) : IOException("$status $code")

  /** The WebView's cookies, so the app's requests carry the session its sign-in page started. */
  private object WebCookies : CookieJar {
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
      val manager = CookieManager.getInstance()
      for (cookie in cookies) manager.setCookie(url.toString(), cookie.toString())
      manager.flush()
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> =
      CookieManager
        .getInstance()
        .getCookie(url.toString())
        ?.split(';')
        ?.mapNotNull { Cookie.parse(url, it.trim()) }
        .orEmpty()
  }

  companion object {
    private const val ORIGIN = "origin"
    private const val CONNECTED = "connected"
    private val JSON = "application/json".toMediaType()
    private val BYTES = "application/octet-stream".toMediaType()

    @Volatile private var instance: Site? = null

    fun get(context: Context): Site = instance ?: synchronized(this) { instance ?: Site(context.applicationContext).also { instance = it } }

    /**
     * An address as typed, as an origin: https, or http only on this phone itself or the local network (a computer's
     * AnonHub, which has no certificate); without a scheme, http there and https elsewhere. Null when it is none.
     */
    fun origin(input: String): String? {
      val text = input.trim()
      if (text.isEmpty()) return null
      val typed = Regex("^[a-z][a-z0-9+.-]*://", RegexOption.IGNORE_CASE).containsMatchIn(text)
      val uri: Uri = (if (typed) text else "http://$text").toUri()
      val host = uri.host?.lowercase() ?: return null
      if (uri.userInfo != null) return null
      val local = local(host)
      val scheme = if (typed) uri.scheme?.lowercase() else if (local) "http" else "https"
      if (!(scheme == "https" || (scheme == "http" && local))) return null
      return "$scheme://$host${if (uri.port != -1) ":${uri.port}" else ""}"
    }

    /** This phone itself, or a private IPv4 address of the network it is on. */
    private fun local(host: String): Boolean {
      if (host == "localhost" || host == "[::1]" || host == "::1") return true
      val parts = host.split('.').map { it.toIntOrNull()?.takeIf { part -> part in 0..255 } ?: return false }
      if (parts.size != 4) return false
      val (a, b) = parts
      return a == 127 || a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31)
    }

    private fun portSuffix(url: HttpUrl) = if (url.port == HttpUrl.defaultPort(url.scheme)) "" else ":${url.port}"
  }
}
