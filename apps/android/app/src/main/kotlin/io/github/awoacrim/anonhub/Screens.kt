package io.github.awoacrim.anonhub

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil3.compose.AsyncImage
import kotlinx.coroutines.launch

/** The site's colours (plugins/console/web/src/styles/theme.css): black, white and greys; both chat sides share one bubble. */
private val Light = lightColorScheme(
  primary = Color(0xFF181818),
  onPrimary = Color.White,
  background = Color.White,
  onBackground = Color(0xFF181818),
  surface = Color.White,
  onSurface = Color(0xFF181818),
  surfaceVariant = Color(0xFFF0F0F0),
  onSurfaceVariant = Color(0xFF6A6A6A),
  surfaceContainer = Color.White,
  error = Color(0xFFD92D20),
)

private val Dark = darkColorScheme(
  primary = Color(0xFFEDEDED),
  onPrimary = Color(0xFF111111),
  background = Color(0xFF111111),
  onBackground = Color(0xFFEDEDED),
  surface = Color(0xFF111111),
  onSurface = Color(0xFFEDEDED),
  surfaceVariant = Color(0xFF262626),
  onSurfaceVariant = Color(0xFFA0A0A0),
  surfaceContainer = Color(0xFF1A1A1A),
  error = Color(0xFFF97066),
)

@Composable
fun AnonHubTheme(content: @Composable () -> Unit) {
  MaterialTheme(colorScheme = if (isSystemInDarkTheme()) Dark else Light, content = content)
}

/** The address of the website, then its own sign-in page; an already signed-in site connects at once. */
@Composable
fun ConnectScreen(site: Site, onSignIn: (String) -> Unit) {
  var address by rememberSaveable { mutableStateOf(site.lastOrigin.orEmpty()) }
  var error by remember { mutableStateOf<String?>(null) }
  var busy by remember { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val connect = {
    val origin = Site.origin(address)
    if (origin == null) error = "地址要以 https:// 开头"
    else if (!busy) {
      busy = true
      error = null
      scope.launch {
        val session = site.session(origin)
        busy = false
        when {
          session == null -> error = "连不上这个网站"
          session.authenticated -> site.connect(origin)
          else -> onSignIn(origin)
        }
      }
    }
  }
  Column(
    Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).statusBarsPadding().imePadding().padding(horizontal = 24.dp),
    verticalArrangement = Arrangement.Center,
  ) {
    Text("连接网站", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onBackground)
    Spacer(Modifier.size(24.dp))
    TextField(
      value = address,
      onValueChange = {
        address = it
        error = null
      },
      modifier = Modifier.fillMaxWidth(),
      placeholder = { Text("https://") },
      singleLine = true,
      shape = RoundedCornerShape(12.dp),
      colors = fieldColors(),
      keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
      keyboardActions = KeyboardActions(onGo = { connect() }),
    )
    error?.let {
      Spacer(Modifier.size(8.dp))
      Text(it, fontSize = 14.sp, color = MaterialTheme.colorScheme.error)
    }
    Spacer(Modifier.size(16.dp))
    Button(
      onClick = connect,
      enabled = !busy && address.isNotBlank(),
      modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
      shape = RoundedCornerShape(12.dp),
    ) { Text(if (busy) "正在连接" else "连接", fontSize = 16.sp) }
  }
}

@Composable
fun ChatScreen(model: ChatModel, onConsole: () -> Unit, onSignIn: () -> Unit, onDisconnect: () -> Unit) {
  val chat by model.chat.collectAsStateWithLifecycle()
  Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
    TopBar(chat.title.ifEmpty { "对话" }, onConsole, onDisconnect)
    if (chat.offline && chat.loaded && !chat.signedOut) Notice("正在重新连接")
    when {
      chat.signedOut -> Center("登录已过期", "重新登录", onSignIn)
      chat.noChat -> Center("这个账号没有对话", "打开网页", onConsole)
      !chat.loaded -> Box(Modifier.weight(1f).fillMaxWidth(), Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 1.5.dp) }
      else -> {
        Messages(chat, model, Modifier.weight(1f))
        Composer(chat.typing, onSend = model::send, onStop = model::stop)
      }
    }
  }
  chat.error?.let { message ->
    LaunchedEffect(message) {
      kotlinx.coroutines.delay(3000)
      model.dismissError()
    }
  }
}

@Composable
private fun TopBar(title: String, onConsole: () -> Unit, onDisconnect: () -> Unit) {
  var open by remember { mutableStateOf(false) }
  Row(Modifier.fillMaxWidth().statusBarsPadding().padding(start = 24.dp, end = 8.dp).heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically) {
    Text(title, Modifier.weight(1f), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
    Box {
      IconButton(onClick = { open = true }) { Icon(painterResource(R.drawable.ic_more), "更多", Modifier.size(24.dp)) }
      DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = RoundedCornerShape(12.dp)) {
        DropdownMenuItem(text = { Text("控制台") }, onClick = {
          open = false
          onConsole()
        })
        DropdownMenuItem(text = { Text("断开") }, onClick = {
          open = false
          onDisconnect()
        })
      }
    }
  }
}

@Composable
private fun Notice(text: String) {
  Text(text, Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp), fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun Center(text: String, action: String, onAction: () -> Unit) {
  Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
    Text(text, fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    Spacer(Modifier.size(16.dp))
    OutlinedButton(onClick = onAction, shape = RoundedCornerShape(12.dp)) { Text(action) }
  }
}

@Composable
private fun Messages(chat: ChatState, model: ChatModel, modifier: Modifier) {
  val newestFirst = remember(chat.messages) { chat.messages.asReversed() }
  LazyColumn(modifier.fillMaxWidth(), reverseLayout = true, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
    val status = chat.activity ?: if (chat.typing) "正在输入…" else chat.failure
    if (status != null) item(key = "status") { Text(status, Modifier.padding(horizontal = 8.dp), fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    items(newestFirst, key = { it.id }) { message -> Bubble(message, onRetry = { model.retry(message.id) }, onChoice = model::send) }
  }
}

@Composable
private fun Bubble(message: Message, onRetry: () -> Unit, onChoice: (String) -> Unit) {
  val context = LocalContext.current
  Column(Modifier.fillMaxWidth(), horizontalAlignment = if (message.fromBot) Alignment.Start else Alignment.End) {
    message.attachments.forEach { attachment ->
      if (attachment.image && attachment.url != null)
        AsyncImage(
          model = attachment.url,
          contentDescription = attachment.name,
          modifier = Modifier.padding(bottom = 4.dp).widthIn(max = 240.dp).heightIn(max = 320.dp).clip(RoundedCornerShape(12.dp)),
          contentScale = ContentScale.Fit,
        )
      else
        Row(
          Modifier
            .padding(bottom = 4.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .clickable(enabled = attachment.url != null) { attachment.url?.let { WebActivity.open(context, it) } }
            .padding(horizontal = 12.dp, vertical = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Icon(painterResource(R.drawable.ic_file), null, Modifier.size(18.dp))
          Spacer(Modifier.size(8.dp))
          Text(attachment.name, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    if (message.text.isNotEmpty())
      SelectionContainer {
        Text(
          message.text,
          Modifier
            .widthIn(max = 320.dp)
            .clip(RoundedCornerShape(20.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .padding(horizontal = 16.dp, vertical = 12.dp),
          fontSize = 16.sp,
          lineHeight = 24.sp,
          color = MaterialTheme.colorScheme.onSurface,
        )
      }
    message.reaction?.let { Text(it, Modifier.padding(top = 4.dp), fontSize = 16.sp) }
    if (message.failed)
      Text("未发送，点按重试", Modifier.padding(top = 4.dp).clickable(onClick = onRetry), fontSize = 14.sp, color = MaterialTheme.colorScheme.error)
    if (message.choices.isNotEmpty())
      FlowRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        message.choices.forEach { choice -> OutlinedButton(onClick = { onChoice(choice) }, shape = RoundedCornerShape(12.dp)) { Text(choice, fontSize = 14.sp) } }
      }
  }
}

@Composable
private fun Composer(typing: Boolean, onSend: (String) -> Unit, onStop: () -> Unit) {
  var text by rememberSaveable { mutableStateOf("") }
  Row(Modifier.fillMaxWidth().navigationBarsPadding().imePadding().padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.Bottom) {
    TextField(
      value = text,
      onValueChange = { text = it },
      modifier = Modifier.weight(1f).heightIn(min = 48.dp),
      maxLines = 6,
      shape = RoundedCornerShape(24.dp),
      colors = fieldColors(),
    )
    Spacer(Modifier.size(8.dp))
    val stop = typing && text.isBlank()
    Button(
      onClick = {
        if (stop) onStop()
        else {
          onSend(text)
          text = ""
        }
      },
      enabled = stop || text.isNotBlank(),
      modifier = Modifier.size(48.dp),
      shape = CircleShape,
      contentPadding = PaddingValues(0.dp),
      colors = ButtonDefaults.buttonColors(),
    ) { Icon(painterResource(if (stop) R.drawable.ic_stop else R.drawable.ic_send), if (stop) "停止" else "发送", Modifier.size(24.dp)) }
  }
}

@Composable
private fun fieldColors() =
  TextFieldDefaults.colors(
    focusedContainerColor = MaterialTheme.colorScheme.surfaceVariant,
    unfocusedContainerColor = MaterialTheme.colorScheme.surfaceVariant,
    disabledContainerColor = MaterialTheme.colorScheme.surfaceVariant,
    focusedIndicatorColor = Color.Transparent,
    unfocusedIndicatorColor = Color.Transparent,
    disabledIndicatorColor = Color.Transparent,
  )
