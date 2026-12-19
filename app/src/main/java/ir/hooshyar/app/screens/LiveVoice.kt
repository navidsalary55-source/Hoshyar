package ir.hooshyar.app.screens

import android.Manifest
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.*
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ir.hooshyar.app.core.*
import ir.hooshyar.app.ui.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.util.concurrent.TimeUnit

private data class LiveLine(val user: Boolean, val text: String)

/** چت صوتی زنده (نوبتی): هر جملهٔ تو با یک درخواست معمولی به سرور می‌رود و صدای جواب همان‌جا پخش می‌شود. */
private class LiveCtl(val ctx: Context, val scope: CoroutineScope) {
    var active by mutableStateOf(false)
    var connecting by mutableStateOf(false)
    var botTalking by mutableStateOf(false)
    var level by mutableStateOf(0f)
    var status by mutableStateOf("برای شروع، دکمه را بزن")
    var muted by mutableStateOf(false)
    var halfDuplex by mutableStateOf(true)
    val lines = mutableStateListOf<LiveLine>()

    private var rec: AudioRecord? = null
    private var track: AudioTrack? = null
    private var micJob: Job? = null
    private var playJob: Job? = null
    private var playQ = Channel<ByteArray>(Channel.UNLIMITED)
    private var call: okhttp3.Call? = null
    @Volatile private var running = false
    @Volatile private var busy = false
    @Volatile private var playUntil = 0L
    private var closedTurn = false
    private var lang = "fa"
    private var male = false
    private var am: AudioManager? = null
    private var oldMode = AudioManager.MODE_NORMAL
    private var oldSpeaker = false
    private var aec: AcousticEchoCanceler? = null
    private var ns: NoiseSuppressor? = null
    private val stt = SpeechInput(ctx)
    private val speaker by lazy { Speaker(ctx) }
    private var spokeLazy = false
    @Volatile private var lowBw = false
    @Volatile private var turnDone = false
    private val replyBuf = StringBuilder()
    private var sttFails = 0
    private var textMode = false
    private var tag = "fa-IR"

    private fun ui(f: () -> Unit) { scope.launch(Dispatchers.Main) { f() } }

    private fun addText(user: Boolean, t: String) {
        if (t.isEmpty()) return
        val last = lines.lastOrNull()
        if (last != null && last.user == user && !closedTurn) {
            lines[lines.lastIndex] = last.copy(text = last.text + t)
        } else {
            lines.add(LiveLine(user, t.trimStart()))
            closedTurn = false
        }
    }

    private fun playChunk(b: ByteArray) {
        val now = System.currentTimeMillis()
        playUntil = maxOf(now, playUntil) + b.size / 48L // 24kHz×2 بایت = ۴۸ بایت در میلی‌ثانیه
        playQ.trySend(b)
    }

    fun start(lang: String, male: Boolean, tag: String) {
        if (active) return
        if (!Store.serverOn) { status = "آدرس سرور تنظیم نشده است"; return }
        this.lang = lang; this.male = male; this.tag = tag
        textMode = stt.available()
        running = true; busy = false; playUntil = 0L; lowBw = false; sttFails = 0
        playQ = Channel(Channel.UNLIMITED)
        active = true
        status = "گوش می‌دهم… حرف بزن"
        startAudio()
        if (textMode && running) listenText()
    }

    /** تشخیص گفتار با گوگل گوشی؛ فقط متن به سرور می‌رود و صدای جواب (Gemini) برمی‌گردد */
    private fun listenText() {
        if (!running || busy) return
        if (!hasMic(ctx)) { status = "اجازهٔ میکروفون لازم است"; stop(false); return }
        status = "گوش می‌دهم… حرف بزن"
        stt.start(tag, onText = { t -> sttFails = 0; sendTextTurn(t) }, onFail = { m ->
            if (running) {
                if (m.contains("اجازه")) { status = m; stop(false) }
                else {
                    if (m.contains("خطا داد")) sttFails++
                    if (sttFails >= 12) { status = m; stop(false) }
                    else scope.launch { kotlinx.coroutines.delay(if (sttFails > 0) 1500L else 500L); listenText() }
                }
            }
        })
    }

    private suspend fun speakText(t: String) {
        val clean = t.take(550)
        try {
            val b = Poll.speech(clean, Store.botVoice, lang)
            playAudioBytes(ctx, b)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            try { spokeLazy = true; speaker.speak(clean, locale = java.util.Locale.forLanguageTag(tag)) } catch (x: Exception) { }
        }
    }

    private fun sendTextTurn(text: String) {
        busy = true
        val hist = org.json.JSONArray()
        lines.toList().takeLast(6).forEach { hist.put(JSONObject().put("u", it.user).put("x", it.text.take(300))) }
        addText(true, text); closedTurn = true
        synchronized(replyBuf) { replyBuf.setLength(0) }
        status = "در حال فکر کردن…"
        scope.launch(Dispatchers.IO) {
            var got = 0
            var failMsg: String? = null
            try {
                got = postTurn(JSONObject().put("lang", lang).put("male", male).put("hist", hist).put("text", text).put("noaudio", lowBw))
            } catch (e: Exception) {
                failMsg = (e.message ?: e.javaClass.simpleName).take(60)
            }
            if (running && !lowBw && !turnDone) {
                // جریان صدا وسط راه ایستاد (متن ناقص است): همین نوبت را بدون صدا و فقط متن دوباره می‌گیریم
                lowBw = true
                ui {
                    status = "در حال دریافت جواب کامل…"
                    if (lines.lastOrNull()?.user == false) lines.removeAt(lines.lastIndex)
                    closedTurn = true
                }
                synchronized(replyBuf) { replyBuf.setLength(0) }
                failMsg = null
                try {
                    got = postTurn(JSONObject().put("lang", lang).put("male", male).put("hist", hist).put("text", text).put("noaudio", true).put("retry", true))
                } catch (e: Exception) {
                    failMsg = (e.message ?: e.javaClass.simpleName).take(60)
                }
            }
            val reply = synchronized(replyBuf) { replyBuf.toString().trim() }
            if (running && reply.isNotEmpty() && (lowBw || got < 2)) {
                // صدای Gemini (حجیم) کامل نرسید؛ از این به بعد فقط متن می‌گیریم و با صدای کم‌حجم می‌خوانیم
                lowBw = true
                ui { status = "در حال خواندن جواب…" }
                try { speakText(reply) } catch (e: Exception) { }
                got = 1
                failMsg = null
            }
            if (running && failMsg != null) ui { status = "ارتباط با سرور برقرار نشد؛ دوباره حرف بزن ($failMsg)" }
            while (running && System.currentTimeMillis() < playUntil + 200) kotlinx.coroutines.delay(150)
            if (got == 0) kotlinx.coroutines.delay(2500)
            busy = false
            kotlinx.coroutines.delay(700)
            ui { if (running) { if (status.contains("سهمیه")) stop(false) else listenText() } }
        }
    }

    private fun startAudio() {
        if (!hasMic(ctx)) { status = "اجازهٔ میکروفون لازم است"; stop(true); return }
        if (!textMode) try {
            am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            oldMode = am!!.mode; oldSpeaker = am!!.isSpeakerphoneOn
            am!!.mode = AudioManager.MODE_IN_COMMUNICATION
            am!!.isSpeakerphoneOn = true
        } catch (e: Exception) { }
        val outMin = AudioTrack.getMinBufferSize(24000, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val tr = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(if (textMode) AudioAttributes.USAGE_MEDIA else AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(24000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setBufferSizeInBytes(maxOf(outMin, 24000 * 2))
            .setTransferMode(AudioTrack.MODE_STREAM).build()
        track = tr
        tr.play()
        val q = playQ
        playJob = scope.launch(Dispatchers.IO) {
            try { for (b in q) { track?.write(b, 0, b.size) } } catch (e: Exception) { }
        }
        if (textMode) return
        val inMin = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val r = try {
            AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, 16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(inMin, 12800))
        } catch (e: SecurityException) { null }
        if (r == null || r.state != AudioRecord.STATE_INITIALIZED) { status = "میکروفون باز نشد"; stop(true); return }
        rec = r
        try { if (AcousticEchoCanceler.isAvailable()) { aec = AcousticEchoCanceler.create(r.audioSessionId); aec?.enabled = true } } catch (e: Exception) { }
        try { if (NoiseSuppressor.isAvailable()) { ns = NoiseSuppressor.create(r.audioSessionId); ns?.enabled = true } } catch (e: Exception) { }
        r.startRecording()
        micJob = scope.launch(Dispatchers.IO) {
            val buf = ByteArray(3200) // ۱۰۰ میلی‌ثانیه
            val utter = java.io.ByteArrayOutputStream()
            val pre = ArrayDeque<ByteArray>()
            var noise = 300.0
            var speaking = false
            var hot = 0
            var silence = 0
            var lastTalk = false
            while (running) {
                val n = r.read(buf, 0, buf.size)
                if (n <= 0) continue
                var sum = 0.0
                var i = 0
                while (i + 1 < n) { val v = ((buf[i + 1].toInt() shl 8) or (buf[i].toInt() and 0xFF)).toShort().toInt(); sum += v.toDouble() * v; i += 2 }
                val rms = Math.sqrt(sum / (n / 2).coerceAtLeast(1))
                val now = System.currentTimeMillis()
                val talk = now < playUntil + 250
                if (talk != lastTalk) {
                    lastTalk = talk
                    ui { botTalking = talk; if (active && !busy) status = if (talk) "در حال جواب دادن…" else "گوش می‌دهم… حرف بزن" }
                }
                ui { level = (rms / 6000.0).toFloat().coerceIn(0f, 1f) }
                if (muted || busy || (halfDuplex && talk)) {
                    speaking = false; hot = 0; silence = 0; utter.reset(); pre.clear()
                    continue
                }
                val thr = maxOf(800.0, noise * 3.5)
                val frame = buf.copyOf(n)
                if (!speaking) {
                    pre.addLast(frame); if (pre.size > 3) pre.removeFirst()
                    if (rms > thr) {
                        hot++
                        if (hot >= 2) {
                            speaking = true; silence = 0; utter.reset()
                            pre.forEach { utter.write(it) }; pre.clear()
                            if (talk) flushPlayback()
                            ui { status = "دارم می‌شنوم…" }
                        }
                    } else { hot = 0; noise = noise * 0.95 + rms * 0.05 }
                } else {
                    utter.write(frame)
                    if (rms > thr * 0.6) silence = 0 else silence++
                    if (silence >= 8 || utter.size() > 16000 * 2 * 25) {
                        val pcm = utter.toByteArray()
                        speaking = false; hot = 0; silence = 0; utter.reset()
                        if (pcm.size > 16000 * 2 * 0.5) { busy = true; sendTurn(pcm) } else ui { status = "گوش می‌دهم… حرف بزن" }
                    }
                }
            }
        }
    }

    /** از ۱۶ کیلوهرتز به ۸ کیلوهرتز (میانگین هر دو نمونه)؛ حجم نصف می‌شود */
    private fun down8k(pcm: ByteArray): ByteArray {
        val n = pcm.size / 4
        val out = ByteArray(n * 2)
        for (k in 0 until n) {
            val a = ((pcm[4 * k + 1].toInt() shl 8) or (pcm[4 * k].toInt() and 0xFF)).toShort().toInt()
            val b = ((pcm[4 * k + 3].toInt() shl 8) or (pcm[4 * k + 2].toInt() and 0xFF)).toShort().toInt()
            val m = (a + b) / 2
            out[2 * k] = (m and 0xFF).toByte(); out[2 * k + 1] = ((m shr 8) and 0xFF).toByte()
        }
        return out
    }

    /** صدا را تکه‌تکه (چند تکه هم‌زمان) آپلود می‌کند؛ ارسال یک‌جای حجم زیاد بدون فیلترشکن گیر می‌کند */
    private suspend fun uploadChunks(data: ByteArray): String {
        val id = (1..20).joinToString("") { "0123456789abcdef"[kotlin.random.Random.nextInt(16)].toString() }
        val b64 = android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP)
        val size = 6144
        val parts = ArrayList<String>()
        var pos = 0
        while (pos < b64.length) { parts.add(b64.substring(pos, minOf(pos + size, b64.length))); pos += size }
        // HTTP/1.1 تا هر تکه اتصال جدا داشته باشد؛ اگر اتصالی گیر کرد دور انداخته می‌شود و دوباره تلاش می‌کند
        val cl = Net.http.newBuilder().protocols(listOf(okhttp3.Protocol.HTTP_1_1)).callTimeout(8, TimeUnit.SECONDS).build()
        var done = 0
        kotlinx.coroutines.coroutineScope {
            parts.withIndex().chunked(3).forEach { batch ->
                batch.map { (i, part) ->
                    async(Dispatchers.IO) {
                        var ok = false
                        var last: Exception? = null
                        for (n in 0..5) {
                            if (!running) throw java.io.IOException("cancelled")
                            try {
                                val rq = Request.Builder().url(Provider.SERVER.baseUrl + "/up?id=$id&i=$i")
                                    .header("Authorization", "Bearer ${Store.deviceId}")
                                    .post(part.toRequestBody("text/plain".toMediaType())).build()
                                cl.newCall(rq).execute().use { r -> if (r.isSuccessful) ok = true else throw java.io.IOException("HTTP ${r.code}") }
                                if (ok) break
                            } catch (e: Exception) { last = e; try { cl.connectionPool.evictAll() } catch (x: Exception) { } }
                        }
                        if (!ok) throw (last ?: java.io.IOException("آپلود صدا ناموفق بود"))
                        done++
                        val d = done
                        ui { status = "در حال ارسال صدا… $d/${parts.size}" }
                    }
                }.awaitAll()
            }
        }
        return id
    }

    /** یک نوبت را به سرور می‌فرستد و صدای جواب را پخش می‌کند؛ تعداد تکه‌های صدای دریافتی را برمی‌گرداند */
    private fun postTurn(payload: JSONObject): Int {
        var got = 0
        turnDone = false
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(Provider.SERVER.baseUrl + "/live/turn")
                    .header("Authorization", "Bearer ${Store.deviceId}").post(body).build()
                val client = Net.http.newBuilder().protocols(listOf(okhttp3.Protocol.HTTP_1_1)).readTimeout(12, TimeUnit.SECONDS).callTimeout(60, TimeUnit.SECONDS).build()
                val c = client.newCall(req); call = c
                c.execute().use { r ->
                    if (!r.isSuccessful) {
                        val raw = try { r.body?.string().orEmpty() } catch (e: Exception) { "" }
                        val nice = try { JSONObject(raw).optJSONObject("error")?.optString("message").orEmpty() } catch (e: Exception) { "" }
                        ui { status = nice.ifBlank { "خطای سرور (${r.code})" } }
                        return@use
                    }
                    val src = r.body!!.source()
                    while (running && !src.exhausted()) {
                        val line = src.readUtf8Line() ?: break
                        if (line.isBlank()) continue
                        val j = try { JSONObject(line) } catch (e: Exception) { continue }
                        when (j.optString("t")) {
                            "a" -> { got++; playChunk(android.util.Base64.decode(j.optString("d"), android.util.Base64.DEFAULT)) }
                            "in" -> ui { addText(true, j.optString("x")) }
                            "out" -> { val x = j.optString("x"); synchronized(replyBuf) { replyBuf.append(x) }; ui { addText(false, x) } }
                            "turn" -> { turnDone = true; ui { closedTurn = true } }
                            "err" -> ui { status = j.optString("x") }
                        }
                    }
                }
        return got
    }

    private fun sendTurn(pcm16: ByteArray) {
        ui { status = "در حال ارسال صدا…" }
        val hist = org.json.JSONArray()
        lines.toList().takeLast(6).forEach { hist.put(JSONObject().put("u", it.user).put("x", it.text.take(300))) }
        scope.launch(Dispatchers.IO) {
            var got = 0
            try {
                val ref = uploadChunks(down8k(pcm16))
                ui { status = "در حال فکر کردن…" }
                got = postTurn(JSONObject().put("lang", lang).put("male", male).put("hist", hist).put("ref", ref).put("rate", 8000))
            } catch (e: Exception) {
                if (running) ui { status = "ارسال صدا به سرور نشد؛ دوباره حرف بزن (" + (e.message ?: e.javaClass.simpleName).take(60) + ")" }
            } finally {
                busy = false
                if (running && got == 0) ui { if (!status.startsWith("خطا") && !status.contains("برقرار") && !status.contains("سهمیه") && !status.contains("ارسال صدا به سرور")) status = "جوابی نیامد؛ دوباره حرف بزن" }
                else if (running) ui { status = "گوش می‌دهم… حرف بزن" }
            }
        }
    }

    private fun flushPlayback() {
        while (playQ.tryReceive().isSuccess) { }
        playUntil = 0L
        try { track?.pause(); track?.flush(); track?.play() } catch (e: Exception) { }
    }

    fun stop(userClick: Boolean = true) {
        val wasRunning = running
        running = false
        connecting = false
        active = false
        botTalking = false
        busy = false
        level = 0f
        try { call?.cancel() } catch (e: Exception) { }
        call = null
        try { stt.release() } catch (e: Exception) { }
        if (spokeLazy) { try { speaker.stop() } catch (e: Exception) { } }
        micJob?.cancel(); playJob?.cancel()
        try { playQ.close() } catch (e: Exception) { }
        try { aec?.release() } catch (e: Exception) { }
        try { ns?.release() } catch (e: Exception) { }
        aec = null; ns = null
        try { rec?.stop() } catch (e: Exception) { }
        try { rec?.release() } catch (e: Exception) { }
        rec = null
        try { track?.stop() } catch (e: Exception) { }
        try { track?.release() } catch (e: Exception) { }
        track = null
        try { am?.mode = oldMode; am?.isSpeakerphoneOn = oldSpeaker } catch (e: Exception) { }
        if (userClick && wasRunning) status = "تمام شد. برای شروع دوباره دکمه را بزن"
    }
}

/** باز کردن چت صوتی نسخهٔ وب در مرورگر (تشخیص و خواندن با خود گوگل/گوشی؛ فقط متن به سرور می‌رود) */
@Composable
fun WebVoiceButton() {
    val ctx = LocalContext.current
    OutlinedButton(
        onClick = { openInChrome(ctx, Config.URL_WEBAPP.trimEnd('/') + "/voice#d=" + Store.deviceId) },
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
    ) {
        Icon(Icons.Rounded.Language, null)
        Spacer(Modifier.width(8.dp))
        Text("چت صوتی در مرورگر (بدون فیلترشکن)", fontSize = 13.sp)
    }
}

/** تماس صوتی و تصویری در مرورگر (صفحه روی سرور تهران؛ میکروفون و دوربین را خود مرورگر می‌گیرد) */
@Composable
fun CallPageButton() {
    val ctx = LocalContext.current
    Button(
        onClick = { openInChrome(ctx, Config.URL_CALL + "#d=" + Store.deviceId) },
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
    ) {
        Icon(Icons.Rounded.Videocam, null)
        Spacer(Modifier.width(8.dp))
        Text("تماس صوتی و تصویری (مرورگر)", fontSize = 13.sp)
    }
}

@Composable
fun LiveVoiceScreen(onBack: () -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val ctl = remember { LiveCtl(ctx, scope) }
    DisposableEffect(Unit) { onDispose { ctl.stop(false) } }
    var lang by remember { mutableStateOf(Langs[0]) }
    var male by remember { mutableStateOf(false) }
    val c = MaterialTheme.colorScheme

    fun go() { ctl.start(lang.tag.substringBefore('-'), male, lang.tag) }
    val perm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (ok) go() else toast(ctx, "بدون اجازهٔ میکروفون کار نمی‌کند")
    }
    fun onMain() {
        if (ctl.active || ctl.connecting) ctl.stop(true)
        else if (hasMic(ctx)) go() else perm.launch(Manifest.permission.RECORD_AUDIO)
    }

    ToolScaffold("چت صوتی زنده", onBack) {
        CallPageButton()
        Spacer(Modifier.height(6.dp))
        if (!ctl.active && !ctl.connecting) {
            ChipRow(Langs.take(8), lang, { it.label }) { lang = it }
            Spacer(Modifier.height(4.dp))
            ChipRow(listOf(false, true), male, { if (it) "صدای مرد" else "صدای زن" }) { male = it }
        }
        Text(
            "مثل یک تماس تلفنی: فقط حرف بزن، ربات همان لحظه جواب می‌دهد. اگر هدفون داری بهتر جواب می‌گیری.",
            Modifier.padding(horizontal = 18.dp, vertical = 6.dp), fontSize = 12.sp, color = c.onBackground.copy(alpha = 0.65f),
        )
        val listState = rememberLazyListState()
        LaunchedEffect(ctl.lines.size, ctl.lines.lastOrNull()?.text?.length) {
            if (ctl.lines.isNotEmpty()) listState.scrollToItem(ctl.lines.size - 1)
        }
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(), state = listState,
            contentPadding = PaddingValues(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(ctl.lines) { l ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = if (l.user) Arrangement.Start else Arrangement.End) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = if (l.user) c.primary else c.surfaceVariant,
                        modifier = Modifier.widthIn(max = 300.dp),
                    ) {
                        Text(l.text, Modifier.padding(12.dp), fontSize = 14.sp, color = if (l.user) Color.White else c.onSurfaceVariant)
                    }
                }
            }
        }
        Column(Modifier.fillMaxWidth().padding(bottom = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            val inf = rememberInfiniteTransition(label = "live")
            val pulse by inf.animateFloat(1f, 1.12f, infiniteRepeatable(tween(800, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "p")
            val sc = if (ctl.botTalking) pulse else 1f + ctl.level * 0.3f
            val colors = when {
                ctl.botTalking -> listOf(Color(0xFF12C2A7), Color(0xFF2EC4F1))
                ctl.active -> listOf(Color(0xFFFF6FB1), Color(0xFFFF9A62))
                ctl.connecting -> listOf(Color(0xFFFFB74D), Color(0xFFFF8A5C))
                else -> Brand
            }
            Box(contentAlignment = Alignment.Center, modifier = Modifier.size(132.dp)) {
                Box(Modifier.size(132.dp).graphicsLayer { scaleX = sc * 1.05f; scaleY = sc * 1.05f }.background(colors[0].copy(alpha = 0.18f), CircleShape))
                Box(
                    Modifier.size(92.dp).graphicsLayer { scaleX = sc; scaleY = sc }.background(grad(colors), CircleShape).clickable { onMain() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(if (ctl.active || ctl.connecting) Icons.Rounded.CallEnd else Icons.Rounded.Call, null, tint = Color.White, modifier = Modifier.size(38.dp))
                }
            }
            Spacer(Modifier.height(6.dp))
            Text(ctl.status, fontSize = 13.5.sp, color = c.onBackground.copy(alpha = 0.8f), modifier = Modifier.padding(horizontal = 20.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Switch(checked = ctl.muted, onCheckedChange = { ctl.muted = it })
                Spacer(Modifier.width(8.dp))
                Text("بی‌صدا", fontSize = 12.5.sp)
                Spacer(Modifier.width(18.dp))
                Switch(checked = ctl.halfDuplex, onCheckedChange = { ctl.halfDuplex = it })
                Spacer(Modifier.width(8.dp))
                Text("قطع میکروفون هنگام جواب (بدون هدفون)", fontSize = 12.sp)
            }
        }
    }
}
