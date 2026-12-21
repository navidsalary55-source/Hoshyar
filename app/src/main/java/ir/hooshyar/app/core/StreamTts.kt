package ir.hooshyar.app.core

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch

/**
 * خواندن جواب هم‌زمان با نوشته شدنش: به‌محض کامل شدن اولین جمله، ساخت صدا شروع می‌شود
 * و جمله‌های بعدی هم‌زمان آماده می‌شوند؛ پخش پشت‌سرهم و بدون وقفه است.
 */
class StreamTts(private val ctx: Context, private val scope: CoroutineScope, private val speaker: Speaker) {
    private class Item(val text: String, val audio: Deferred<ByteArray?>, val end: Int, val meta: HashMap<String, String>)

    private var queue = Channel<Item>(Channel.UNLIMITED)
    private val pending = ArrayList<Deferred<ByteArray?>>()
    private var player: Job? = null
    private var key = ""
    private var consumed = 0
    private var first = true
    private var finished = false
    /** وقتی پخش شروع/تمام می‌شود (برای نمایش وضعیت) */
    var onState: ((Boolean) -> Unit)? = null

    /** تا کدام حرف از متن جواب «خوانده شده/در حال خواندن» است؛ متن همین‌قدر نشان داده می‌شود تا صدا و متن هم‌زمان باشند */
    var spoken by mutableStateOf(0); private set
    /** از اولین جمله تا پایان صدا true است */
    var active by mutableStateOf(false); private set
    /** اگر صدا دیر رسید، متن بدون انتظار کامل نشان داده می‌شود */
    var revealAll by mutableStateOf(false); private set
    private var revealJob: Job? = null
    /** شناسه‌ی صدا (nova، kidg، elder…)؛ خالی = صدای انتخابی در تنظیمات */
    var voice: String? = null
    /** صدای باکیفیت‌تر (Gemini اول)؛ برای چت صوتی */
    var hq: Boolean = false
    /** فقط Edge (سریع‌ترین)؛ برای چت متنی */
    var fast: Boolean = false

    suspend fun join() { player?.join() }

    fun stop() {
        player?.cancel(); player = null
        revealJob?.cancel(); revealJob = null
        active = false; spoken = 0; revealAll = false
        for (d in pending) d.cancel()
        pending.clear()
        queue.close()
        queue = Channel(Channel.UNLIMITED)
        try { speaker.stop() } catch (_: Exception) {}
        key = ""; consumed = 0; first = true; finished = false
    }

    /** از لحظه‌ی شروع جواب صدا کنید تا متن از همان ابتدا هم‌گام با صدا نمایش داده شود (بدون ظاهر و ناپدید شدن) */
    fun begin(msgKey: String) {
        if (msgKey == key) return
        stop(); key = msgKey
        ensurePlayer()
    }

    /** [full] کل متن تا این لحظه؛ [final] وقتی جواب تمام شده است. */
    fun feed(msgKey: String, full: String, final: Boolean) {
        if (msgKey != key) { stop(); key = msgKey }
        if (finished) return
        ensurePlayer()
        var end = full.length
        if (!final) {
            val fences = Regex("```").findAll(full).count()
            if (fences % 2 == 1) end = full.lastIndexOf("```").coerceAtLeast(consumed)
        }
        while (consumed < end) {
            val cut = nextCut(full, consumed, end, final) ?: break
            emit(full.substring(consumed, cut), cut)
            consumed = cut
        }
        if (final) {
            finished = true
            queue.close()
        }
    }

    private fun nextCut(s: String, from: Int, end: Int, final: Boolean): Int? {
        val minLen = if (first) 8 else 90
        var i = from
        while (i < end) {
            val ch = s[i]
            if (ch == '.' || ch == '!' || ch == '?' || ch == '؟' || ch == '۔' || ch == '…' || ch == '\n') {
                val nextOk = i + 1 >= end || s[i + 1].isWhitespace()
                if ((nextOk && (i + 1 < end || final)) && (i + 1 - from) >= minLen) return i + 1
            }
            i++
        }
        // جملهٔ اول خیلی طولانی بود: همان‌جا که کلمه‌ای کامل شده ببُر تا سریع شروع شود
        if (first && end - from >= 28) {
            val k = maxOf(s.lastIndexOf('،', end - 1), s.lastIndexOf(',', end - 1), s.lastIndexOf(' ', end - 1))
            if (k > from + 14) return k + 1
        }
        if (end - from >= 240) {
            val k = s.lastIndexOf(' ', end - 1)
            if (k > from + 60) return k + 1
        }
        if (final && end > from) return end
        return null
    }

    private fun emit(raw: String, end: Int) {
        val clean = forSpeech(raw)
        if (clean.length < 2) { if (end > spoken) spoken = end; return }
        first = false
        val meta = HashMap<String, String>()
        val d = scope.async(Dispatchers.IO) {
            if (!Store.voiceOnline) return@async null
            try { Poll.speech(clean, voice ?: Store.botVoice, null, hq, meta, fast) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { null }
        }
        pending.add(d)
        queue.trySend(Item(clean, d, end, meta))
    }

    private fun ensurePlayer() {
        if (player?.isActive == true) return
        val q = queue
        active = true; revealAll = false; spoken = 0
        revealJob?.cancel()
        revealJob = scope.launch { delay(4500); if (spoken == 0) revealAll = true }
        player = scope.launch {
            try {
                for (it in q) {
                    val b = try { it.audio.await() } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
                    if (it.end > spoken) spoken = it.end     // همین‌جا متنِ این جمله هم‌زمان با شروع صدایش ظاهر می‌شود
                    onState?.invoke(true)
                    if (b != null) {
                        val fx = if (it.meta["src"] == "gemini") null else VoiceStyle.of(voice ?: Store.botVoice)
                        playAudioBytes(ctx, b, fx?.first ?: 1f, fx?.second ?: 1f)
                    }
                    else if (speaker.hasVoice(Langs[0].locale)) speaker.speak(it.text, 0.95f, 1f, Langs[0].locale)
                }
            } finally { onState?.invoke(false); active = false }
        }
    }

    companion object {
        fun forSpeech(t: String): String = t
            .replace(Regex("```[\\s\\S]*?(```|$)"), " ")
            .replace(Regex("\\[([^\\]]*)]\\((.*?)\\)"), "$1")
            .replace(Regex("https?://\\S+"), " ")
            .replace(Regex("`([^`]*)`"), "$1")
            .replace(Regex("[*#_>~|]"), " ")
            .replace(Regex("^\\s*[-•]\\s+", RegexOption.MULTILINE), "")
            .replace(Regex("[\\p{So}\\p{Cs}]"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
    }
}
