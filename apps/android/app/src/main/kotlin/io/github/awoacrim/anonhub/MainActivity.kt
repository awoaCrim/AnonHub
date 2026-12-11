package io.github.awoacrim.anonhub

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.core.net.toUri
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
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
    setContent {
      AnonHubTheme {
        val origin by site.connected.collectAsStateWithLifecycle()
        val connected = origin
        if (connected == null) ConnectScreen(site, onSignIn = { WebActivity.open(this, it, signIn = true) })
        else
          ChatScreen(
            chat,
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
    val origin = Site.get(this).connected.value ?: return
    val current = updater ?: Updater(this, origin.toUri(), Site.get(this).userAgent).also { updater = it }
    current.check()
  }

  override fun onStop() {
    chat.pause()
    super.onStop()
  }
}
