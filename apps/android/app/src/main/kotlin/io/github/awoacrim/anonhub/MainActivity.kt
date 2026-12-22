package io.github.awoacrim.anonhub

import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import coil3.ImageLoader
import coil3.SingletonImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import kotlinx.coroutines.launch

/**
 * The app: the connect page until a website is connected (the desktop app's 连接网页), then the chat with the bot.
 * The console and the sign-in are the website's own pages ([WebActivity]).
 */
class MainActivity : ComponentActivity() {
  private val chat: ChatModel by viewModels()
  private var updater: Updater? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    window.isNavigationBarContrastEnforced = false
    val site = Site.get(this)
    // The chat's pictures are the owner's only: they load with the site's session, as the app's own requests do.
    SingletonImageLoader.setSafe { context -> ImageLoader.Builder(context).components { add(OkHttpNetworkFetcherFactory(callFactory = { site.http })) }.build() }
    setContent {
      AnonHubTheme {
        val origin by site.connected.collectAsStateWithLifecycle()
        val connected = origin
        if (connected == null) ConnectScreen(site, onSignIn = { WebActivity.open(this, it, signIn = true) })
        else
          ChatScreen(
            chat,
            // The site's own side panel: its home page with the panel open, for the private chat or the open group.
            onPanel = { group -> WebActivity.open(this, "$connected/?panel=tasks" + if (group.isEmpty()) "" else "&g=${Uri.encode(group)}") },
            onConsole = { WebActivity.open(this, "$connected/settings") },
            onSignIn = { WebActivity.open(this, connected, signIn = true) },
            onDisconnect = { lifecycleScope.launch { site.disconnect() } },
          )
      }
    }
  }

  override fun onStart() {
    super.onStart()
    val origin = Site.get(this).connected.value ?: return
    chat.start(origin)
  }

  override fun onResume() {
    super.onResume()
    val current = updater ?: Updater(this, Site.get(this).userAgent).also { updater = it }
    current.check()
  }

  override fun onStop() {
    chat.pause()
    super.onStop()
  }
}
