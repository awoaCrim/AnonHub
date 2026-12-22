package io.github.awoacrim.anonhub

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.widget.Toast
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.material3.TextButton
import androidx.compose.ui.window.Dialog
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil3.compose.AsyncImage
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.m3.markdownColor
import com.mikepenz.markdown.m3.markdownTypography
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
fun ChatScreen(model: ChatModel, onPanel: (String) -> Unit, onConsole: () -> Unit, onSignIn: () -> Unit, onDisconnect: () -> Unit) {
  val chat by model.chat.collectAsStateWithLifecycle()
  val context = LocalContext.current
  LaunchedEffect(model) { model.notes.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() } }
  var confirmNew by remember { mutableStateOf(false) }
  // null: closed; "": a new group; otherwise the group being changed.
  var editing by remember { mutableStateOf<String?>(null) }
  // A surface, so every text and icon takes the theme's colour (dark mode included) unless it says otherwise.
  Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
    Column(Modifier.fillMaxSize()) {
      TopBar(
        chat,
        onOpen = model::open,
        onNewGroup = { editing = "" },
        onNewConversation = { confirmNew = true },
        onManageGroup = { editing = chat.channel },
        onPanel = { onPanel(chat.channel) },
        onConsole = onConsole,
        onDisconnect = onDisconnect,
      )
      if (chat.offline && chat.loaded && !chat.signedOut) Notice("正在重新连接")
      when {
        chat.signedOut -> Center("登录已过期", "重新登录", onSignIn)
        chat.noChat -> Center("这个账号没有对话", "打开网页", onConsole)
        !chat.loaded -> Box(Modifier.weight(1f).fillMaxWidth(), Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 1.5.dp) }
        else -> {
          Messages(chat, model, Modifier.weight(1f))
          Composer(chat, model)
        }
      }
    }
  }
  if (confirmNew)
    AlertDialog(
      onDismissRequest = { confirmNew = false },
      title = { Text("开始新的对话？") },
      text = { Text("聊天记录会保留。新对话不带入旧聊天和摘要，未完成任务会取消。") },
      confirmButton = {
        TextButton(onClick = {
          confirmNew = false
          model.newConversation()
        }) { Text("开始新对话") }
      },
      dismissButton = { TextButton(onClick = { confirmNew = false }) { Text("取消") } },
    )
  editing?.let { id ->
    val group = chat.groups.firstOrNull { it.id == id }
    GroupEditor(
      chat,
      group,
      onDismiss = { editing = null },
      onSave = { title, members, foldLong ->
        editing = null
        model.saveGroup(group?.id, title, members, foldLong)
      },
      onRemove = {
        editing = null
        group?.let { model.removeGroup(it.id) }
      },
    )
  }
}

/** The title opens the list of chats (the private one with the bot, then the groups), then the open chat's side panel; the dots hold the rest. */
@Composable
private fun TopBar(
  chat: ChatState,
  onOpen: (String) -> Unit,
  onNewGroup: () -> Unit,
  onNewConversation: () -> Unit,
  onManageGroup: () -> Unit,
  onPanel: () -> Unit,
  onConsole: () -> Unit,
  onDisconnect: () -> Unit,
) {
  var channels by remember { mutableStateOf(false) }
  var more by remember { mutableStateOf(false) }
  Row(Modifier.fillMaxWidth().statusBarsPadding().padding(start = 12.dp, end = 8.dp).heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically) {
    Box(Modifier.weight(1f)) {
      Row(
        Modifier.clip(RoundedCornerShape(12.dp)).clickable(enabled = chat.loaded) { channels = true }.padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(chat.title, Modifier.weight(1f, fill = false), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Spacer(Modifier.size(4.dp))
        Icon(painterResource(R.drawable.ic_chevron_down), "切换会话", Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
      }
      DropdownMenu(expanded = channels, onDismissRequest = { channels = false }, modifier = Modifier.widthIn(min = 240.dp, max = 320.dp), shape = RoundedCornerShape(16.dp)) {
        MenuLabel("单聊")
        ChannelItem(chat.botName.ifEmpty { "对话" }, chosen = chat.channel.isEmpty()) {
          channels = false
          onOpen("")
        }
        Row(Modifier.fillMaxWidth().padding(top = 8.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
          MenuLabel("群聊", Modifier.weight(1f))
          TextButton(onClick = {
            channels = false
            onNewGroup()
          }, contentPadding = PaddingValues(horizontal = 12.dp)) {
            Icon(painterResource(R.drawable.ic_add), null, Modifier.size(16.dp))
            Spacer(Modifier.size(4.dp))
            Text("新建", fontSize = 14.sp)
          }
        }
        chat.groups.forEach { group ->
          ChannelItem("# ${group.title}", chosen = group.id == chat.channel, count = group.members.size) {
            channels = false
            onOpen(group.id)
          }
        }
      }
    }
    if (chat.loaded && !chat.signedOut && !chat.noChat)
      IconButton(onClick = onPanel) { Icon(painterResource(R.drawable.ic_sidebar), "展开右栏", Modifier.size(20.dp)) }
    Box {
      IconButton(onClick = { more = true }) { Icon(painterResource(R.drawable.ic_more), "更多", Modifier.size(24.dp)) }
      DropdownMenu(expanded = more, onDismissRequest = { more = false }, shape = RoundedCornerShape(16.dp)) {
        if (chat.loaded && chat.channel.isEmpty())
          DropdownMenuItem(text = { Text("开始新对话") }, enabled = !chat.changing, onClick = {
            more = false
            onNewConversation()
          })
        if (chat.group != null)
          DropdownMenuItem(text = { Text("管理群聊") }, onClick = {
            more = false
            onManageGroup()
          })
        DropdownMenuItem(text = { Text("控制台") }, onClick = {
          more = false
          onConsole()
        })
        DropdownMenuItem(text = { Text("断开") }, onClick = {
          more = false
          onDisconnect()
        })
      }
    }
  }
}

@Composable
private fun MenuLabel(text: String, modifier: Modifier = Modifier) {
  Text(text, modifier.padding(horizontal = 16.dp, vertical = 8.dp), fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun ChannelItem(name: String, chosen: Boolean, count: Int? = null, onClick: () -> Unit) {
  DropdownMenuItem(
    text = { Text(name, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, maxLines = 1, overflow = TextOverflow.Ellipsis) },
    onClick = onClick,
    modifier = Modifier.padding(horizontal = 8.dp).clip(RoundedCornerShape(12.dp)).background(if (chosen) MaterialTheme.colorScheme.surfaceVariant else Color.Transparent),
    trailingIcon = count?.let { { Text("$it", fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) } },
  )
}

@Composable
private fun Notice(text: String, color: Color = MaterialTheme.colorScheme.onSurfaceVariant) {
  Text(text, Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp), fontSize = 14.sp, color = color)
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
  var reading by remember { mutableStateOf<Attachment?>(null) }
  BoxWithConstraints(modifier.fillMaxWidth()) {
    // The person's words stay well to the right and the bot's to the left, also on a narrow phone.
    val width = maxWidth - 32.dp
    LazyColumn(Modifier.fillMaxSize(), reverseLayout = true, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
      val status =
        chat.activity
          ?: when {
            chat.replying.isNotEmpty() -> "${chat.replying.joinToString("、")} 正在回复…"
            chat.typing -> "正在输入…"
            else -> chat.failure
          }
      if (status != null) item(key = "status") { Text(status, Modifier.padding(horizontal = 8.dp), fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
      itemsIndexed(newestFirst, key = { _, message -> message.id }) { index, message ->
        // In a group, a member's name heads each run of its messages.
        val older = newestFirst.getOrNull(index + 1)
        val named = message.sender != null && (older == null || older.sender != message.sender || older.to != message.to)
        Bubble(
          message,
          named,
          if (message.fromBot) width * 0.92f else width * 0.8f,
          onRetry = { model.retry(message.id) },
          onChoice = { choice -> model.send(if (message.sender != null) "@${message.sender} $choice" else choice) },
          onRead = { reading = it },
        )
      }
    }
  }
  reading?.let { list ->
    AlertDialog(
      onDismissRequest = { reading = null },
      title = { Text(list.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
      text = { SelectionContainer { Text(list.text.orEmpty(), Modifier.verticalScroll(rememberScrollState()), fontSize = 14.sp, lineHeight = 22.sp) } },
      confirmButton = { TextButton(onClick = { reading = null }) { Text("关闭") } },
    )
  }
}

@Composable
private fun Bubble(message: Message, named: Boolean, maxWidth: Dp, onRetry: () -> Unit, onChoice: (String) -> Unit, onRead: (Attachment) -> Unit) {
  val context = LocalContext.current
  Column(Modifier.fillMaxWidth(), horizontalAlignment = if (message.fromBot) Alignment.Start else Alignment.End) {
    if (named)
      Text(
        message.sender + (message.to?.let { " 私聊 $it" } ?: ""),
        Modifier.padding(start = 8.dp, bottom = 4.dp),
        fontSize = 14.sp,
        fontWeight = FontWeight.Medium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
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
            .clickable(enabled = attachment.url != null || attachment.text != null) {
              if (attachment.text != null) onRead(attachment) else attachment.url?.let { WebActivity.open(context, it) }
            }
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
        val bubble = Modifier
          .widthIn(max = maxWidth)
          .clip(RoundedCornerShape(20.dp))
          .background(MaterialTheme.colorScheme.surfaceVariant)
          .padding(horizontal = 16.dp, vertical = 12.dp)
        // The bot writes Markdown, as the website shows it; the person's words are shown as typed.
        if (message.fromBot) BotText(message.text, bubble)
        else Text(message.text, bubble, fontSize = 16.sp, lineHeight = 24.sp, color = MaterialTheme.colorScheme.onSurface)
      }
    message.reaction?.let { Text(it, Modifier.padding(top = 4.dp), fontSize = 16.sp) }
    message.outcome?.let { Text(it, Modifier.padding(start = 8.dp, top = 4.dp), fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    if (message.failed)
      Text("未发送，点按重试", Modifier.padding(top = 4.dp).clickable(onClick = onRetry), fontSize = 14.sp, color = MaterialTheme.colorScheme.error)
    if (message.choices.isNotEmpty())
      FlowRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        message.choices.forEach { choice -> OutlinedButton(onClick = { onChoice(choice) }, shape = RoundedCornerShape(12.dp)) { Text(choice, fontSize = 14.sp) } }
      }
  }
}

/**
 * The message box: the words on top, the tools under them (添加 and the reply model in the private chat, then the mic
 * and send). In a group, typing @ offers its members.
 */
@Composable
private fun Composer(chat: ChatState, model: ChatModel) {
  // Each chat keeps its own draft while another is open.
  val channel = chat.channel
  val field = model.drafts[channel] ?: TextFieldValue()
  val text = field.text
  val setField = { value: TextFieldValue -> model.drafts[channel] = value }
  val setText = { value: String -> setField(TextFieldValue(value, TextRange(value.length))) }
  val dictation = rememberDictation { change -> setText(change(model.drafts[channel]?.text.orEmpty())) }
  val pick = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { model.attach(it) }
  val direct = channel.isEmpty()
  val members = chat.group?.members?.filter { it in chat.bots }.orEmpty()
  // The word the caret is in, when it starts with @.
  val caret = field.selection.start.coerceIn(0, text.length)
  val before = text.substring(0, caret)
  val at = before.lastIndexOf('@').takeIf { it >= 0 && chat.group != null && before.substring(it).none(Char::isWhitespace) }
  val mentions =
    if (at == null) emptyList()
    else ((if (members.size > 1) listOf("全体成员") else emptyList()) + members).filter { it.contains(before.substring(at + 1), ignoreCase = true) }
  Column(
    Modifier
      .fillMaxWidth()
      .navigationBarsPadding()
      .imePadding()
      .padding(horizontal = 16.dp, vertical = 12.dp)
      .clip(RoundedCornerShape(24.dp))
      .background(MaterialTheme.colorScheme.surfaceVariant),
  ) {
    if (chat.picked.isNotEmpty() || chat.uploading)
      LazyRow(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        items(chat.picked, key = { it.id }) { file -> PickedFile(file, onRemove = { model.unpick(file.id) }) }
        if (chat.uploading) item(key = "uploading") { Box(Modifier.size(56.dp), Alignment.Center) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 1.5.dp) } }
      }
    if (mentions.isNotEmpty())
      LazyRow(Modifier.fillMaxWidth().padding(top = 12.dp), contentPadding = PaddingValues(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        items(mentions) { name ->
          Text(
            name,
            Modifier
              .clip(RoundedCornerShape(16.dp))
              .background(MaterialTheme.colorScheme.background)
              .clickable {
                val head = text.substring(0, at!!) + "@$name "
                setField(TextFieldValue(head + text.substring(caret), TextRange(head.length)))
              }
              .padding(horizontal = 12.dp, vertical = 8.dp),
            fontSize = 14.sp,
          )
        }
      }
    val style = TextStyle(fontSize = 16.sp, lineHeight = 24.sp, color = MaterialTheme.colorScheme.onSurface)
    BasicTextField(
      value = field,
      onValueChange = setField,
      modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
      textStyle = style,
      maxLines = 6,
      cursorBrush = SolidColor(MaterialTheme.colorScheme.onSurface),
      decorationBox = { field ->
        Box {
          if (text.isEmpty())
            Text(
              if (direct) "发送消息给 ${chat.title}" else "发送到 ${chat.group?.title.orEmpty()}",
              style = style.copy(color = MaterialTheme.colorScheme.onSurfaceVariant),
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
            )
          field()
        }
      },
    )
    Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
      if (direct) IconButton(onClick = { pick.launch("*/*") }, enabled = !chat.uploading) { Icon(painterResource(R.drawable.ic_add), "添加文件", Modifier.size(24.dp)) }
      // The model's name takes what the buttons leave and is cut short there: a long one must not push 发送 out of the row.
      Box(Modifier.weight(1f)) { if (direct && chat.conversation != null && chat.models.isNotEmpty()) ModelPicker(chat, model::chooseModel) }
      dictation?.let {
        IconButton(onClick = it.toggle) {
          Icon(
            painterResource(R.drawable.ic_mic),
            if (it.listening) "停止语音输入" else "语音输入",
            Modifier.size(24.dp),
            tint = if (it.listening) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
          )
        }
      }
      val stop = direct && chat.typing && text.isBlank() && chat.picked.isEmpty()
      Button(
        onClick = {
          if (stop) model.stop()
          else {
            dictation?.stop?.invoke()
            model.send(text)
            setText("")
          }
        },
        enabled = stop || (!chat.uploading && (text.isNotBlank() || chat.picked.isNotEmpty())),
        modifier = Modifier.padding(4.dp).size(40.dp),
        shape = CircleShape,
        contentPadding = PaddingValues(0.dp),
        colors = ButtonDefaults.buttonColors(),
      ) { Icon(painterResource(if (stop) R.drawable.ic_stop else R.drawable.ic_send), if (stop) "停止" else "发送", Modifier.size(20.dp)) }
    }
  }
}

/** The private chat's reply model: its name, and the list to choose another (跟随设置: the one from 设置). */
@Composable
private fun ModelPicker(chat: ChatState, onChoose: (String?) -> Unit) {
  var open by remember { mutableStateOf(false) }
  Box {
    Row(
      Modifier.clip(RoundedCornerShape(12.dp)).clickable(enabled = !chat.changing) { open = true }.padding(horizontal = 8.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Icon(painterResource(R.drawable.ic_sparkle), null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
      Spacer(Modifier.size(8.dp))
      Text(
        chat.label(chat.chatModel ?: chat.defaultModel) ?: "设置里的模型",
        Modifier.widthIn(max = 160.dp),
        fontSize = 14.sp,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
    DropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.widthIn(min = 240.dp, max = 320.dp), shape = RoundedCornerShape(16.dp)) {
      ModelItem("跟随设置", chat.label(chat.defaultModel).orEmpty(), chosen = chat.chatModel == null) {
        open = false
        if (chat.chatModel != null) onChoose(null)
      }
      chat.models.forEach { choice ->
        ModelItem(choice.name, choice.service, chosen = chat.chatModel == choice.id) {
          open = false
          if (chat.chatModel != choice.id) onChoose(choice.id)
        }
      }
    }
  }
}

@Composable
private fun ModelItem(name: String, note: String, chosen: Boolean, onClick: () -> Unit) {
  DropdownMenuItem(
    text = {
      Column {
        Text(name, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (note.isNotEmpty()) Text(note, fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    },
    onClick = onClick,
    trailingIcon = if (chosen) ({ Icon(painterResource(R.drawable.ic_check), "当前", Modifier.size(18.dp)) }) else null,
  )
}

/** A group's name and which bots are in it (the main bot is in every one); without `group` it makes a new one. */
@Composable
private fun GroupEditor(chat: ChatState, group: Group?, onDismiss: () -> Unit, onSave: (String, List<String>, Boolean) -> Unit, onRemove: () -> Unit) {
  var title by rememberSaveable { mutableStateOf(group?.title.orEmpty()) }
  var members by rememberSaveable { mutableStateOf(group?.members?.filter { it != chat.main }.orEmpty()) }
  var foldLong by rememberSaveable { mutableStateOf(group?.foldLong ?: true) }
  var removing by remember { mutableStateOf(false) }
  // A member whose bot was removed since stays listed, so it can be taken out.
  val choices = (chat.bots + group?.members.orEmpty()).distinct().filter { it != chat.main }
  Dialog(onDismissRequest = onDismiss) {
    Surface(shape = RoundedCornerShape(28.dp), color = MaterialTheme.colorScheme.background) {
      Column(Modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(24.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(group?.title ?: "新建群聊", Modifier.weight(1f), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
          if (group != null)
            IconButton(onClick = { removing = true }) { Icon(painterResource(R.drawable.ic_trash), "删除群聊", Modifier.size(20.dp), tint = MaterialTheme.colorScheme.error) }
        }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Text("名称", fontSize = 14.sp, fontWeight = FontWeight.Medium)
          TextField(
            value = title,
            onValueChange = { title = it.take(40) },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            colors = fieldColors(),
          )
        }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Text("成员", fontSize = 14.sp, fontWeight = FontWeight.Medium)
          if (choices.isEmpty()) Text("暂无 Bot", fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
          FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            choices.forEach { name ->
              val chosen = name in members
              Text(
                name,
                Modifier
                  .clip(RoundedCornerShape(16.dp))
                  .background(if (chosen) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceVariant)
                  .clickable { members = if (chosen) members - name else members + name }
                  .padding(horizontal = 16.dp, vertical = 8.dp),
                fontSize = 14.sp,
                color = if (chosen) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface,
              )
            }
          }
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text("折叠长消息", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.Medium)
          Switch(checked = foldLong, onCheckedChange = { foldLong = it })
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
          Button(onClick = { onSave(title, members, foldLong) }, enabled = title.isNotBlank() && !chat.changing, shape = RoundedCornerShape(12.dp)) {
            Text(if (group == null) "创建" else "保存")
          }
        }
      }
    }
  }
  if (removing && group != null)
    AlertDialog(
      onDismissRequest = { removing = false },
      title = { Text("删除「${group.title}」？") },
      text = { Text("群里的记录和定时任务一起删除。") },
      confirmButton = {
        TextButton(onClick = {
          removing = false
          onRemove()
        }) { Text("删除", color = MaterialTheme.colorScheme.error) }
      },
      dismissButton = { TextButton(onClick = { removing = false }) { Text("取消") } },
    )
}

/** A file chosen for the next message: an image as its picture, anything else by name; the cross takes it off. */
@Composable
private fun PickedFile(file: Picked, onRemove: () -> Unit) {
  Box {
    if (file.image)
      AsyncImage(model = file.preview, contentDescription = file.name, modifier = Modifier.size(56.dp).clip(RoundedCornerShape(12.dp)), contentScale = ContentScale.Crop)
    else
      Row(
        Modifier.height(56.dp).widthIn(max = 200.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.background).padding(start = 12.dp, end = 28.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(painterResource(R.drawable.ic_file), null, Modifier.size(18.dp))
        Spacer(Modifier.size(8.dp))
        Text(file.name, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    Box(
      Modifier
        .align(Alignment.TopEnd)
        .padding(2.dp)
        .size(20.dp)
        .clip(CircleShape)
        .background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.6f))
        .clickable(onClick = onRemove),
      Alignment.Center,
    ) { Icon(painterResource(R.drawable.ic_close), "移除", Modifier.size(14.dp), tint = MaterialTheme.colorScheme.surface) }
  }
}

/** The mic's state and its one action; `stop` ends listening before a send. */
private class Dictation(val listening: Boolean, val toggle: () -> Unit, val stop: () -> Unit)

/**
 * Dictation into the message box, as on the website: the phone's speech recognition turns speech into text that lands in
 * the draft for review; nothing is sent by itself. Null (no mic) where the phone has no speech recognition.
 * `update` receives a function from the draft as it is to the draft with the speech so far.
 */
@Composable
private fun rememberDictation(update: ((String) -> String) -> Unit): Dictation? {
  val context = LocalContext.current
  if (!remember { SpeechRecognizer.isRecognitionAvailable(context) }) return null
  var listening by remember { mutableStateOf(false) }
  var failure by remember { mutableStateOf<String?>(null) }
  val recognizer = remember { SpeechRecognizer.createSpeechRecognizer(context) }
  DisposableEffect(recognizer) { onDispose { recognizer.destroy() } }
  val start = {
    // What was typed stays; speech is added after it, the unfinished part replaced as it firms up.
    var before: String? = null
    var heard = ""
    val apply = { partial: String ->
      update { draft ->
        val base = before ?: (if (draft.isEmpty() || draft.endsWith(" ")) draft else "$draft ").also { before = it }
        base + heard + partial
      }
    }
    recognizer.setRecognitionListener(
      object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) = Unit

        override fun onBeginningOfSpeech() = Unit

        override fun onRmsChanged(rmsdB: Float) = Unit

        override fun onBufferReceived(buffer: ByteArray?) = Unit

        override fun onEndOfSpeech() = Unit

        override fun onEvent(eventType: Int, params: Bundle?) = Unit

        override fun onPartialResults(partialResults: Bundle?) {
          apply(partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty())
        }

        override fun onResults(results: Bundle?) {
          heard += results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
          apply("")
          listening = false
        }

        override fun onError(error: Int) {
          listening = false
          failure =
            when (error) {
              SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT, SpeechRecognizer.ERROR_CLIENT -> null
              SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "没有允许使用麦克风"
              SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT, SpeechRecognizer.ERROR_SERVER -> "语音识别服务连不上，请稍后重试"
              else -> "语音识别失败，请重试"
            }
        }
      },
    )
    recognizer.startListening(
      Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN")
        .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true),
    )
    listening = true
  }
  val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> if (granted) start() else failure = "没有允许使用麦克风" }
  failure?.let { message ->
    LaunchedEffect(message) {
      android.widget.Toast.makeText(context, message, android.widget.Toast.LENGTH_SHORT).show()
      failure = null
    }
  }
  val stop = {
    if (listening) recognizer.stopListening()
    listening = false
  }
  return Dictation(
    listening,
    toggle = {
      when {
        listening -> stop()
        context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED -> start()
        else -> permission.launch(Manifest.permission.RECORD_AUDIO)
      }
    },
    stop = stop,
  )
}

/** A bot message's Markdown in the bubble's own text size and colours, code on a slightly lighter ground. */
@Composable
private fun BotText(text: String, modifier: Modifier) {
  val body = TextStyle(fontSize = 16.sp, lineHeight = 24.sp, color = MaterialTheme.colorScheme.onSurface)
  val code = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f)
  Markdown(
    content = text,
    modifier = modifier,
    colors = markdownColor(text = MaterialTheme.colorScheme.onSurface, codeBackground = code, inlineCodeBackground = code),
    typography = markdownTypography(
      text = body,
      paragraph = body,
      bullet = body,
      list = body,
      ordered = body,
      code = body.copy(fontSize = 14.sp, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace),
      inlineCode = body.copy(fontSize = 14.sp, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace),
      h1 = body.copy(fontSize = 18.sp, fontWeight = FontWeight.SemiBold),
      h2 = body.copy(fontSize = 18.sp, fontWeight = FontWeight.SemiBold),
      h3 = body.copy(fontWeight = FontWeight.SemiBold),
      h4 = body.copy(fontWeight = FontWeight.SemiBold),
      h5 = body.copy(fontWeight = FontWeight.SemiBold),
      h6 = body.copy(fontWeight = FontWeight.SemiBold),
    ),
  )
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
