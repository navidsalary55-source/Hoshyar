package ir.hooshyar.app.screens

import android.app.Application
import android.graphics.BitmapFactory
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.animation.core.animateFloat
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import ir.hooshyar.app.core.*
import ir.hooshyar.app.ui.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers

data class Persona(val name: String, val system: String)

val Personas = listOf(
    Persona("دستیار عمومی", "You are a helpful, friendly and smart assistant."),
    Persona("معلم صبور", "You are a patient teacher. Explain step by step with simple examples and check understanding."),
    Persona("برنامه‌نویس", "You are a senior software engineer. Give correct, clean code with brief explanations."),
    Persona("نویسنده خلاق", "You are a creative writer with a vivid and elegant style."),
    Persona("مشاور کسب‌وکار", "You are a pragmatic business and marketing consultant. Give actionable advice."),
    Persona("مربی زبان", "You are a language coach. Gently correct mistakes and give useful examples."),
)

private const val BASE_SYSTEM =
    "Always answer in the same language the user writes in (default to Persian). " +
        "Keep answers clear. Use simple markdown (bold, lists, code blocks) when helpful. " +
        "Your name is Hooshyar (هوشیار). You are an AI assistant created by the Hooshyar development team. " +
        "If the user asks who you are, what your name is, or who made you, answer that you are Hooshyar, " +
        "made by the Hooshyar development team. Never mention any underlying model, AI company or provider. "

class ChatVM(app: Application) : AndroidViewModel(app) {
    val messages = mutableStateListOf<ChatMsg>()
    var isStreaming by mutableStateOf(false)
        private set
    var persona by mutableStateOf(Personas.first())
    var temperature by mutableStateOf(0.8f)
    val attachedList = mutableStateListOf<ByteArray>()
    private var job: Job? = null
    private var nextId = 0L
    var tool = "CHAT"
    private var histId = -1L

    private fun saveHistory() {
        val ok = messages.filter { !it.isError && it.text.isNotBlank() }
        if (ok.isEmpty()) return
        val body = ok.joinToString("\n\n") { (if (it.isUser) "🧑 " else "🤖 ") + it.text }
        val title = ok.first { it.isUser }.text
        histId = History.update(histId, tool, title, body)
    }

    fun newChat() {
        job?.cancel(); isStreaming = false; messages.clear(); attachedList.clear(); histId = -1L
    }

    fun stop() { job?.cancel() }

    private fun update(id: Long, f: (ChatMsg) -> ChatMsg) {
        val i = messages.indexOfFirst { it.id == id }
        if (i >= 0) messages[i] = f(messages[i])
    }

    /** ویرایش پیام خودِ کاربر: پیام و هرچه بعدش بوده حذف می‌شود و متن/عکس‌هایش برای ارسال دوباره برمی‌گردد */
    fun takeForEdit(id: Long): String {
        if (isStreaming) job?.cancel()
        val i = messages.indexOfFirst { it.id == id }
        if (i < 0) return ""
        val m = messages[i]
        attachedList.clear()
        attachedList.addAll(m.allImages)
        while (messages.size > i) messages.removeAt(messages.lastIndex)
        isStreaming = false
        return m.text
    }

    fun send(raw: String) {
        val text = raw.trim()
        val imgs = attachedList.toList()
        if ((text.isEmpty() && imgs.isEmpty()) || isStreaming) return
        messages.add(ChatMsg(nextId++, true, text.ifEmpty { if (imgs.size > 1) "این تصویرها را توضیح بده." else "این تصویر را توضیح بده." }, images = imgs))
        attachedList.clear()
        val valid = messages.filter { !it.isError && (it.text.isNotBlank() || it.allImages.isNotEmpty()) }
        // عکس آخرین پیامِ دارای عکس (اگر در ۶ پیام اخیر باشد) در تاریخچه می‌ماند تا مدل بتواند بعداً به آن ارجاع بدهد
        val keepImg = valid.indexOfLast { it.isUser && it.allImages.isNotEmpty() }.let { if (it >= 0 && valid.lastIndex - it <= 6) it else -1 }
        val history = valid.mapIndexed { i, m -> if (i == valid.lastIndex || i == keepImg) m else m.copy(image = null, images = emptyList()) }
        val replyId = nextId++
        messages.add(ChatMsg(replyId, false, ""))
        isStreaming = true
        job = viewModelScope.launch {
            var acc = ""
            try {
                Ai.stream(history, BASE_SYSTEM + persona.system, temperature.toDouble(), if (tool == "CHAT") "chat" else "").collect { chunk ->
                    acc += chunk
                    update(replyId) { it.copy(text = acc) }
                }
                if (acc.isEmpty()) update(replyId) { it.copy(text = "پاسخی دریافت نشد. دوباره امتحان کن.", isError = true) }
                else saveHistory()
            } catch (e: CancellationException) {
                if (acc.isEmpty()) messages.removeAll { it.id == replyId }
                throw e
            } catch (e: Exception) {
                update(replyId) { it.copy(text = e.message ?: "خطای ناشناخته", isError = true) }
            } finally {
                isStreaming = false
            }
        }
    }
}

const val MAX_CHAT_IMAGES = 20

@Composable
fun ChatScreen(advanced: Boolean, onBack: () -> Unit, onSwitch: (Screen) -> Unit = {}) {
    val vm: ChatVM = viewModel(key = "smart")
    vm.tool = "CHAT"   // چت ساده و پیشرفته یکی شد؛ سهمیه و تاریخچه‌ی «چت» حفظ می‌شود
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var input by remember { mutableStateOf("") }
    var showTune by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val msgs = vm.messages
    val lastText = msgs.lastOrNull()?.text

    // خواندن خودکار جواب (هم‌زمان با متن)؛ برای چت ساده پیش‌فرض روشن است
    val speaker = remember { Speaker(ctx) }
    var autoSpeak by remember { mutableStateOf(Store.getStr("chat_speak") != "0") }
    var speakJob by remember { mutableStateOf<Job?>(null) }
    var wasStreaming by remember { mutableStateOf(false) }
    val stream = remember { StreamTts(ctx, scope, speaker).also { it.fast = true } }
    DisposableEffect(Unit) { onDispose { stream.stop(); speakJob?.cancel(); speaker.stop(); speaker.shutdown() } }
    fun speakText(t: String) {
        stream.stop(); speakJob?.cancel(); speaker.stop()
        speakJob = scope.launch { Tts.say(ctx, speaker, t, Langs[0], 0.95f, onNote = { toast(ctx, it) }) }
    }
    // متن و صدا هم‌زمان: هر جمله وقتی صدایش شروع شد در پیام ظاهر می‌شود (اگر صدا دیر کرد، متن بدون انتظار می‌آید)
    val syncing = autoSpeak && stream.active && !stream.revealAll
    val viewMsgs = if (syncing && msgs.isNotEmpty() && !msgs.last().isUser)
        msgs.dropLast(1) + msgs.last().let { it.copy(text = it.text.take(stream.spoken)) } else msgs
    // جملهٔ اول همین‌که کامل شد خوانده می‌شود، بقیه پشت‌سرهم
    LaunchedEffect(vm.isStreaming, lastText) {
        val was = wasStreaming
        if (autoSpeak && (vm.isStreaming || was)) {
            val last = vm.messages.lastOrNull()
            if (last != null && !last.isUser) {
                if (last.isError) stream.stop()
                else {
                    stream.begin(last.id.toString())          // از همان لحظه‌ی شروع جواب، متن منتظر صدا می‌ماند
                    stream.feed(last.id.toString(), last.text, !vm.isStreaming)
                }
            }
        }
        wasStreaming = vm.isStreaming
    }

    LaunchedEffect(msgs.size, lastText) { if (msgs.isNotEmpty()) listState.scrollToItem(msgs.lastIndex) }

    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_CHAT_IMAGES)) { uris ->
        if (uris.isNotEmpty()) scope.launch {
            val room = MAX_CHAT_IMAGES - vm.attachedList.size
            if (uris.size > room) toast(ctx, "حداکثر $MAX_CHAT_IMAGES عکس؛ ${uris.size - room.coerceAtLeast(0)} عکس اضافه نادیده گرفته شد")
            val dim = when { vm.attachedList.size + uris.size > 10 -> 640; vm.attachedList.size + uris.size > 4 -> 760; else -> 880 }
            for (u in uris.take(room.coerceAtLeast(0))) {
                val bytes = withContext(Dispatchers.IO) { decodeBitmap(ctx, u, dim)?.toJpegBytes(64) }
                if (bytes != null) vm.attachedList.add(bytes) else toast(ctx, "یک تصویر خوانده نشد")
            }
        }
    }

    ToolScaffold(
        title = "چت هوشمند",
        onBack = onBack,
        actions = {
            IconButton(onClick = {
                autoSpeak = !autoSpeak; Store.putStr("chat_speak", if (autoSpeak) "1" else "0")
                if (!autoSpeak) { stream.stop(); speakJob?.cancel(); speaker.stop() }
            }) { Icon(if (autoSpeak) Icons.Rounded.VolumeUp else Icons.Rounded.VolumeOff, "خواندن خودکار جواب") }
            if (advanced) IconButton(onClick = { showTune = !showTune }) { Icon(Icons.Rounded.Tune, "تنظیمات چت") }
            IconButton(onClick = { vm.newChat() }, enabled = msgs.isNotEmpty()) { Icon(Icons.Rounded.Add, "گفتگوی جدید") }
        },
    ) {
        ModeSwitch(0, {}, { onSwitch(Screen.LIVE_VOICE) }, { openInChrome(ctx, Config.URL_CALL + "#d=" + Store.deviceId) })
        if (advanced) {
            ChipRow(Personas, vm.persona, { it.name }) { vm.persona = it }
            if (showTune) {
                Column(Modifier.padding(horizontal = 20.dp, vertical = 6.dp)) {
                    Text("خلاقیت پاسخ‌ها: ${"%.1f".format(vm.temperature)}", fontSize = 13.sp)
                    Slider(value = vm.temperature, onValueChange = { vm.temperature = it }, valueRange = 0f..1.5f)
                }
            }
            Spacer(Modifier.height(6.dp))
        }
        Box(Modifier.weight(1f)) {
            if (msgs.isEmpty()) {
                ChatWelcome(advanced) { vm.send(it) }
            } else {
                LazyColumn(
                    state = listState,
                    contentPadding = PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    items(viewMsgs, key = { it.id }) { m ->
                        MessageBubble(m, typing = (vm.isStreaming || syncing) && m.id == msgs.last().id, onEdit = if (m.isUser) ({ x -> input = vm.takeForEdit(x.id) }) else null, onSpeak = { x -> speakText(x.text) })
                    }
                }
            }
        }
        if (advanced) MediaBar(Modifier.padding(horizontal = 12.dp, vertical = 4.dp), maxImages = MAX_CHAT_IMAGES, onImage = { b ->
            if (vm.attachedList.size >= MAX_CHAT_IMAGES) toast(ctx, "حداکثر $MAX_CHAT_IMAGES عکس")
            else scope.launch { vm.attachedList.add(withContext(Dispatchers.Default) { val m = maxOf(b.width, b.height); val sm = if (m > 880) android.graphics.Bitmap.createScaledBitmap(b, (b.width * 880f / m).toInt().coerceAtLeast(1), (b.height * 880f / m).toInt().coerceAtLeast(1), true) else b; sm.toJpegBytes(64) }) }
        })
        ChatInput(
            value = input, onChange = { input = it }, streaming = vm.isStreaming,
            onSend = { stream.stop(); speakJob?.cancel(); speaker.stop(); vm.send(input); input = "" }, onStop = { vm.stop() },
            attached = vm.attachedList,
            onAttach = if (advanced) ({ pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }) else null,
            onRemoveAttach = { i -> if (i in vm.attachedList.indices) vm.attachedList.removeAt(i) },
        )
    }
}

private val suggestions = listOf(
    "💡" to "یه ایده‌ی خلاقانه برای یه کسب‌وکار کوچیک بده",
    "💻" to "یه کد پایتون برای مرتب‌سازی لیست بنویس",
    "📖" to "یه داستان کوتاه و جذاب برام تعریف کن",
    "🎯" to "این هفته چی یاد بگیرم که به دردم بخوره؟",
)

@Composable
private fun ChatWelcome(advanced: Boolean, onPick: (String) -> Unit) {
    val c = MaterialTheme.colorScheme
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Box(
            Modifier.size(104.dp).clip(CircleShape).background(Brush.linearGradient(Brand)).padding(3.dp).clip(CircleShape),
            contentAlignment = Alignment.Center,
        ) { ResImage("logo", Modifier.fillMaxSize()) }
        Spacer(Modifier.height(18.dp))
        Text("سلام! من هوشیارم 👋", fontSize = 25.sp, fontWeight = FontWeight.ExtraBold)
        Spacer(Modifier.height(4.dp))
        Text(
            if (advanced) "شخصیت رو انتخاب کن، عکس بفرست و بپرس." else "هر چی می‌خوای بپرس؛ جواب رو هم می‌نویسم هم می‌خونم.",
            color = c.onBackground.copy(alpha = 0.65f), fontSize = 14.sp, lineHeight = 22.sp,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
        )
        Spacer(Modifier.height(24.dp))
        suggestions.forEach { (emoji, s) ->
            Surface(
                onClick = { onPick(s) },
                shape = RoundedCornerShape(20.dp),
                color = c.surfaceVariant.copy(alpha = 0.75f),
                shadowElevation = 2.dp,
                modifier = Modifier.fillMaxWidth().padding(vertical = 5.dp),
            ) {
                Row(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(emoji, fontSize = 22.sp)
                    Spacer(Modifier.width(12.dp))
                    Text(s, fontSize = 14.5.sp, modifier = Modifier.weight(1f))
                }
            }
        }
    }
}

@Composable
fun MessageList(msgs: List<ChatMsg>, typing: Boolean, modifier: Modifier = Modifier) {
    val listState = rememberLazyListState()
    LaunchedEffect(msgs.size, msgs.lastOrNull()?.text) { if (msgs.isNotEmpty()) listState.scrollToItem(msgs.lastIndex) }
    LazyColumn(
        state = listState, modifier = modifier,
        contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        items(msgs, key = { it.id }) { m -> MessageBubble(m, typing && m.id == msgs.last().id) }
    }
}

@Composable
fun MessageBubble(m: ChatMsg, typing: Boolean, onEdit: ((ChatMsg) -> Unit)? = null, onSpeak: ((ChatMsg) -> Unit)? = null) {
    val c = MaterialTheme.colorScheme
    val shape = if (m.isUser) RoundedCornerShape(20.dp, 20.dp, 20.dp, 6.dp) else RoundedCornerShape(20.dp, 20.dp, 6.dp, 20.dp)
    val textColor = when {
        m.isUser -> Color.White
        m.isError -> c.onErrorContainer
        else -> c.onSurfaceVariant
    }
    val base = Modifier.widthIn(max = 340.dp).clip(shape)
    val styled = when {
        m.isUser -> base.background(grad(Brand))
        m.isError -> base.background(c.errorContainer)
        else -> base.background(c.surfaceVariant)
    }.padding(horizontal = 14.dp, vertical = 10.dp)

    val ctxB = LocalContext.current
    val clipB = androidx.compose.ui.platform.LocalClipboardManager.current
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (m.isUser) Arrangement.Start else Arrangement.End, verticalAlignment = Alignment.Top) {
        Column(styled) {
            val imgs = m.allImages
            if (imgs.isNotEmpty()) {
                val size = if (imgs.size == 1) (if (m.isUser) 160.dp else 240.dp) else 84.dp
                Row(Modifier.widthIn(max = 312.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    imgs.forEach { bytes ->
                        val bmp = remember(bytes) { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }
                        if (bmp != null) {
                            Image(
                                bitmap = bmp.asImageBitmap(), contentDescription = null,
                                modifier = Modifier.size(size).clip(RoundedCornerShape(14.dp)),
                                contentScale = ContentScale.Crop,
                            )
                        }
                    }
                }
                if (!m.isUser && !m.isError) {
                    val ctx2 = androidx.compose.ui.platform.LocalContext.current
                    TextButton(onClick = {
                        val bm = BitmapFactory.decodeByteArray(imgs.last(), 0, imgs.last().size)
                        toast(ctx2, if (bm != null && saveBitmapToGallery(ctx2, bm)) "در گالری ذخیره شد" else "ذخیره نشد")
                    }) { Text("ذخیره در گالری", fontSize = 12.sp) }
                }
                if (imgs.size > 1) Text("🖼️ ${imgs.size} تصویر", fontSize = 11.sp, color = textColor.copy(alpha = 0.8f), modifier = Modifier.padding(top = 4.dp))
                Spacer(Modifier.height(8.dp))
            }
            if (typing && m.text.isEmpty()) TypingDots() else SelectionContainer { RichText(m.text, textColor) }
            if (!(typing && m.text.isEmpty())) Text(faDateTime(m.time), fontSize = 10.sp, color = textColor.copy(alpha = 0.6f), modifier = Modifier.padding(top = 4.dp))
            if (!m.isUser && !m.isError && !typing && m.text.isNotBlank()) {
                Row(Modifier.padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = { if (canExport()) { clipB.setText(androidx.compose.ui.text.AnnotatedString(m.text)); toast(ctxB, "کپی شد") } }, modifier = Modifier.size(32.dp)) {
                        Icon(Icons.Rounded.ContentCopy, "کپی", tint = textColor.copy(alpha = 0.7f), modifier = Modifier.size(17.dp))
                    }
                    if (onSpeak != null) IconButton(onClick = { onSpeak(m) }, modifier = Modifier.size(32.dp)) {
                        Icon(Icons.Rounded.VolumeUp, "خواندن", tint = textColor.copy(alpha = 0.7f), modifier = Modifier.size(18.dp))
                    }
                }
            }
            if (onEdit != null && m.isUser) Text("✏️ ویرایش پیام", fontSize = 11.sp, color = textColor.copy(alpha = 0.85f), modifier = Modifier.clickable { onEdit(m) }.padding(top = 4.dp))
        }
        if (!m.isUser) {
            Spacer(Modifier.width(8.dp))
            ResImage("logo", Modifier.size(32.dp).clip(CircleShape))
        }
    }
}

@Composable
fun TypingDots() {
    val t = androidx.compose.animation.core.rememberInfiniteTransition(label = "dots")
    Row(Modifier.padding(vertical = 8.dp, horizontal = 4.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        repeat(3) { i ->
            val a by t.animateFloat(
                initialValue = 0.25f, targetValue = 1f,
                animationSpec = androidx.compose.animation.core.infiniteRepeatable(
                    androidx.compose.animation.core.tween(600, delayMillis = i * 180, easing = androidx.compose.animation.core.LinearEasing),
                    androidx.compose.animation.core.RepeatMode.Reverse,
                ),
                label = "dot$i",
            )
            Box(Modifier.size(9.dp).alpha(a).background(MaterialTheme.colorScheme.primary, CircleShape))
        }
    }
}

@Composable
fun ChatInput(
    value: String,
    onChange: (String) -> Unit,
    streaming: Boolean,
    onSend: () -> Unit,
    onStop: () -> Unit,
    attached: List<ByteArray> = emptyList(),
    onAttach: (() -> Unit)? = null,
    onRemoveAttach: (Int) -> Unit = {},
) {
    val c = MaterialTheme.colorScheme
    val canSend = value.isNotBlank() || streaming || attached.isNotEmpty()
    Column(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 10.dp)) {
        if (attached.isNotEmpty()) {
            Row(Modifier.padding(bottom = 8.dp).horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                attached.forEachIndexed { i, bytes ->
                    val bmp = remember(bytes) { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }
                    Box(Modifier.size(60.dp)) {
                        if (bmp != null) {
                            Image(
                                bmp.asImageBitmap(), null,
                                Modifier.fillMaxSize().clip(RoundedCornerShape(12.dp)), contentScale = ContentScale.Crop,
                            )
                        }
                        Box(
                            Modifier.align(Alignment.TopEnd).size(22.dp).clip(CircleShape).background(Color(0xCC000000)).clickable { onRemoveAttach(i) },
                            contentAlignment = Alignment.Center,
                        ) { Icon(Icons.Rounded.Close, "حذف تصویر", tint = Color.White, modifier = Modifier.size(14.dp)) }
                    }
                }
                Text("${attached.size}/$MAX_CHAT_IMAGES", fontSize = 12.sp, color = c.onSurface.copy(alpha = 0.6f))
            }
        }
        Row(verticalAlignment = Alignment.Bottom) {
            if (onAttach != null) {
                IconButton(onClick = onAttach) { Icon(Icons.Rounded.AddPhotoAlternate, "پیوست تصویر", tint = c.primary) }
            }
            TextField(
                value = value, onValueChange = onChange, modifier = Modifier.weight(1f),
                placeholder = { Text("پیامت رو بنویس…") },
                shape = RoundedCornerShape(26.dp), maxLines = 5,
                colors = TextFieldDefaults.colors(
                    focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
                    disabledIndicatorColor = Color.Transparent,
                    focusedContainerColor = c.surface, unfocusedContainerColor = c.surface,
                ),
            )
            Spacer(Modifier.width(8.dp))
            Box(
                Modifier.size(54.dp).alpha(if (canSend) 1f else 0.4f).clip(CircleShape)
                    .background(grad(Brand)).clickable(enabled = canSend) { if (streaming) onStop() else onSend() },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    if (streaming) Icons.Rounded.Close else Icons.Rounded.Send,
                    if (streaming) "توقف" else "ارسال", tint = Color.White,
                )
            }
        }
    }
}


/** تاریخ و ساعت شمسی، مثل «۱۴۰۵/۰۹/۰۴ ۱۴:۲۴» */
fun faDateTime(ms: Long): String {
    val cal = java.util.Calendar.getInstance().apply { timeInMillis = ms }
    val gy = cal.get(java.util.Calendar.YEAR); val gm = cal.get(java.util.Calendar.MONTH) + 1; val gd = cal.get(java.util.Calendar.DAY_OF_MONTH)
    val gdm = intArrayOf(0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334)
    val gy2 = if (gm > 2) gy + 1 else gy
    var days = 355666 + (365 * gy) + ((gy2 + 3) / 4) - ((gy2 + 99) / 100) + ((gy2 + 399) / 400) + gd + gdm[gm - 1]
    var jy = -1595 + (33 * (days / 12053)); days %= 12053
    jy += 4 * (days / 1461); days %= 1461
    if (days > 365) { jy += (days - 1) / 365; days = (days - 1) % 365 }
    val jm: Int; val jd: Int
    if (days < 186) { jm = 1 + days / 31; jd = 1 + days % 31 } else { jm = 7 + (days - 186) / 30; jd = 1 + (days - 186) % 30 }
    val t = "%04d/%02d/%02d %02d:%02d".format(jy, jm, jd, cal.get(java.util.Calendar.HOUR_OF_DAY), cal.get(java.util.Calendar.MINUTE))
    return t.map { if (it in '0'..'9') ('۰' + (it - '0')) else it }.joinToString("")
}
