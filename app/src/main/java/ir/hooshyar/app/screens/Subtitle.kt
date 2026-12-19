package ir.hooshyar.app.screens

import android.content.Intent
import android.net.Uri
import android.widget.VideoView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import ir.hooshyar.app.core.*
import ir.hooshyar.app.ui.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/** زیرنویس خودکار ویدیو: صدای ویدیو را تکه‌تکه به متن تبدیل می‌کند و فایل SRT می‌دهد */

private class SubLine(val startMs: Long, val endMs: Long, text: String) {
    var text by mutableStateOf(text)
}

private val subLangs = listOf("فارسی" to "fa", "English" to "en", "العربية" to "ar", "Türkçe" to "tr")

private const val WIN_MS = 10_000L
private const val FREE_SEC = 30
private const val MAX_LINE = 42

private fun srtTime(ms: Long): String {
    val t = max(0L, ms)
    val h = t / 3_600_000; val m = (t / 60_000) % 60; val s = (t / 1000) % 60; val x = t % 1000
    return "%02d:%02d:%02d,%03d".format(h, m, s, x)
}

private fun clockTime(ms: Long): String {
    val t = max(0L, ms)
    return "%d:%02d".format(t / 60_000, (t / 1000) % 60)
}

/** متن را به خط‌های کوتاه تقسیم می‌کند */
private fun splitLines(text: String): List<String> {
    val parts = ArrayList<String>()
    val sentences = text.replace("\n", " ").split(Regex("(?<=[.!?؟۔،,;؛])\\s+")).map { it.trim() }.filter { it.isNotEmpty() }
    for (s in sentences) {
        if (s.length <= MAX_LINE) { parts.add(s); continue }
        var cur = ""
        for (w in s.split(' ')) {
            if (cur.isEmpty()) cur = w
            else if ((cur + " " + w).length <= MAX_LINE) cur += " $w"
            else { parts.add(cur); cur = w }
        }
        if (cur.isNotEmpty()) parts.add(cur)
    }
    return parts
}

/** هر تکه‌ی ۱۰ ثانیه‌ای را بین خط‌هایش به نسبت طول متن تقسیم می‌کند */
private fun placeLines(winStart: Long, winLen: Long, text: String): List<SubLine> {
    val lines = splitLines(text)
    if (lines.isEmpty()) return emptyList()
    val total = lines.sumOf { it.length }.coerceAtLeast(1)
    val out = ArrayList<SubLine>()
    var t = winStart
    for ((i, l) in lines.withIndex()) {
        val share = (winLen * l.length / total)
        val end = if (i == lines.lastIndex) winStart + winLen else t + max(700L, share)
        out.add(SubLine(t, min(end, winStart + winLen), l))
        t = out.last().endMs
    }
    return out
}

private fun toSrt(lines: List<SubLine>): String {
    val sb = StringBuilder()
    var n = 1
    for (l in lines) {
        val tx = l.text.trim()
        if (tx.isEmpty()) continue
        sb.append(n++).append('\n')
        sb.append(srtTime(l.startMs)).append(" --> ").append(srtTime(max(l.endMs, l.startMs + 500))).append('\n')
        sb.append(tx).append("\n\n")
    }
    return sb.toString()
}

private fun toMono(p: MediaTrim.Pcm): ShortArray {
    if (p.ch != 2) return p.data
    val n = p.data.size / 2
    val o = ShortArray(n)
    for (i in 0 until n) o[i] = ((p.data[2 * i].toInt() + p.data[2 * i + 1].toInt()) / 2).toShort()
    return o
}

private fun loud(a: ShortArray, from: Int, to: Int): Boolean {
    var s = 0.0
    val n = max(1, to - from)
    val step = max(1, n / 2000)
    var c = 0
    var i = from
    while (i < to) { val v = a[i].toDouble(); s += v * v; c++; i += step }
    return kotlin.math.sqrt(s / max(1, c)) > 120.0
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SubtitleScreen(onBack: () -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val clip = LocalClipboardManager.current
    val task = remember { TaskState() }
    var uri by remember { mutableStateOf<Uri?>(null) }
    var inf by remember { mutableStateOf<MediaTrim.Info?>(null) }
    var lang by remember { mutableStateOf(subLangs[0]) }
    var prog by remember { mutableStateOf("") }
    val lines = remember { mutableStateListOf<SubLine>() }
    var vv by remember { mutableStateOf<VideoView?>(null) }
    var playing by remember { mutableStateOf(false) }
    var nowMs by remember { mutableStateOf(0L) }
    var playJob by remember { mutableStateOf<Job?>(null) }

    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { u ->
        if (u != null) {
            try { ctx.contentResolver.takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION) } catch (_: Exception) {}
            scope.launch {
                val i = withContext(Dispatchers.IO) { MediaTrim.info(ctx, u) }
                if (i == null || !i.hasAudio) { toast(ctx, "این فایل خوانده نشد یا صدا ندارد؛ ویدیوی دیگری انتخاب کن"); return@launch }
                playJob?.cancel(); playing = false; vv?.pause()
                uri = u; inf = i; lines.clear(); prog = ""; nowMs = 0
            }
        }
    }

    DisposableEffect(Unit) { onDispose { playJob?.cancel(); vv?.stopPlayback() } }

    fun togglePlay() {
        val v = vv ?: return
        if (playing) { playJob?.cancel(); v.pause(); playing = false; return }
        v.start(); playing = true
        playJob = scope.launch {
            while (v.isPlaying) { nowMs = v.currentPosition.toLong(); delay(120) }
            playing = false
        }
    }

    fun build() {
        val u = uri ?: return
        val i = inf ?: return
        task.launch(scope) {
            lines.clear()
            val maxSec = if (Store.paid) MediaTrim.MAX_AUDIO_SEC else FREE_SEC
            val endUs = min(i.durMs, maxSec * 1000L) * 1000L
            prog = "در حال جدا کردن صدا…"
            val pcm = withContext(Dispatchers.Default) { MediaTrim.decodeRange(ctx, u, 0L, endUs) { } }
                ?: throw Exception("صدای ویدیو خوانده نشد.")
            val mono = toMono(pcm)
            val sr = pcm.sr
            val winSamples = (sr * WIN_MS / 1000L).toInt()
            val count = (mono.size + winSamples - 1) / winSamples
            if (count <= 0) throw Exception("صدایی پیدا نشد.")
            var fails = 0
            var lastErr = ""
            for (k in 0 until count) {
                prog = "تبدیل گفتار به متن: ${k + 1} از $count"
                val from = k * winSamples
                val to = min(mono.size, from + winSamples)
                if (to - from < sr / 2) continue
                if (!loud(mono, from, to)) continue
                val chunk = mono.copyOfRange(from, to)
                var text = ""
                var ok = false
                for (attempt in 0..1) {
                    try {
                        text = Ai.transcribePcm(chunk, sr, lang.second).trim()
                        ok = true
                        break
                    } catch (e: kotlinx.coroutines.CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        lastErr = e.message ?: "خطا"
                    }
                }
                if (!ok) {
                    fails++
                    if (fails >= 2) throw Exception(lastErr.ifBlank { "تبدیل گفتار به متن ناموفق بود." })
                    continue
                }
                if (text.isNotEmpty()) lines.addAll(placeLines(from * 1000L / sr, (to - from) * 1000L / sr, text))
            }
            prog = ""
            if (lines.isEmpty()) throw Exception("گفتاری در این ویدیو تشخیص داده نشد.")
            if (!Store.paid && i.durMs > FREE_SEC * 1000L) toast(ctx, "نسخهٔ رایگان فقط ${FREE_SEC} ثانیهٔ اول را زیرنویس می‌کند")
        }
    }

    fun srtFile(): File {
        val dir = File(ctx.cacheDir, "camera").apply { mkdirs() }
        val base = (inf?.name ?: "subtitle").substringBeforeLast('.').ifBlank { "subtitle" }
        val f = File(dir, "$base.srt")
        f.writeText(toSrt(lines), Charsets.UTF_8)
        return f
    }

    ToolScaffold("زیرنویس خودکار", onBack) {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                "ویدیو را انتخاب کن؛ صدایش به متن تبدیل می‌شود. متن‌ها را ویرایش کن و فایل زیرنویس (SRT) بگیر.",
                Modifier.padding(horizontal = 16.dp), fontSize = 14.sp,
            )
            OutlinedButton({ pick.launch(arrayOf("video/*", "audio/*")) }, Modifier.padding(horizontal = 16.dp).fillMaxWidth()) {
                Icon(Icons.Rounded.VideoLibrary, null); Spacer(Modifier.width(6.dp)); Text(if (uri == null) "انتخاب ویدیو" else "تغییر ویدیو")
            }
            val i = inf
            if (i != null) {
                Text("${i.name}  •  ${clockTime(i.durMs)}", Modifier.padding(horizontal = 16.dp), fontSize = 13.sp)
                if (i.hasVideo) {
                    Box(
                        Modifier.padding(horizontal = 16.dp).fillMaxWidth().height(220.dp).clip(RoundedCornerShape(16.dp)).background(androidx.compose.ui.graphics.Color.Black),
                        contentAlignment = Alignment.BottomCenter,
                    ) {
                        AndroidView(
                            factory = { VideoView(it).also { v -> vv = v } },
                            update = { v -> if (v.tag != uri) { v.tag = uri; v.setVideoURI(uri); v.seekTo(1) } },
                            modifier = Modifier.fillMaxSize(),
                        )
                        val cur = lines.firstOrNull { nowMs >= it.startMs && nowMs < it.endMs }
                        if (cur != null && cur.text.isNotBlank()) {
                            Surface(
                                color = androidx.compose.ui.graphics.Color(0xB3000000), shape = RoundedCornerShape(8.dp),
                                modifier = Modifier.padding(bottom = 12.dp, start = 12.dp, end = 12.dp),
                            ) {
                                Text(cur.text, Modifier.padding(horizontal = 10.dp, vertical = 4.dp), color = androidx.compose.ui.graphics.Color.White, fontSize = 15.sp)
                            }
                        }
                    }
                    OutlinedButton({ togglePlay() }, Modifier.padding(horizontal = 16.dp).fillMaxWidth()) {
                        Icon(if (playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow, null)
                        Spacer(Modifier.width(6.dp)); Text(if (playing) "توقف" else "پخش با زیرنویس")
                    }
                }
                SectionTitle("زبان گفتار")
                ChipRow(subLangs, lang, { it.first }) { lang = it }
                GradButton(
                    "ساخت زیرنویس", icon = Icons.Rounded.ClosedCaption, loading = task.loading,
                    modifier = Modifier.padding(horizontal = 16.dp).fillMaxWidth(),
                    onClick = { build() },
                )
                if (task.loading && prog.isNotBlank()) Text(prog, Modifier.padding(horizontal = 16.dp), fontSize = 13.sp)
                if (!Store.paid) Text(
                    "نسخهٔ رایگان: ${FREE_SEC} ثانیهٔ اول ویدیو. با اشتراک تا ${MediaTrim.MAX_AUDIO_SEC / 60} دقیقه.",
                    Modifier.padding(horizontal = 16.dp), fontSize = 12.sp,
                )
            }
            ErrorText(task.error)
            if (lines.isNotEmpty()) {
                SectionTitle("زیرنویس‌ها (برای اصلاح روی هر خط بزن)")
                lines.forEach { l ->
                    Column(Modifier.padding(horizontal = 16.dp)) {
                        Text(clockTime(l.startMs) + " → " + clockTime(l.endMs), fontSize = 11.sp)
                        AppField(l.text, { l.text = it }, "متن", maxLines = 3)
                    }
                }
                GradButton(
                    "ذخیره فایل SRT", icon = Icons.Rounded.Save,
                    modifier = Modifier.padding(horizontal = 16.dp).fillMaxWidth(),
                    onClick = {
                        val f = srtFile()
                        val ok = saveBytesToDownloads(ctx, f.name, "application/x-subrip", f.readBytes())
                        toast(ctx, if (ok) "در پوشهٔ Download/AIHub ذخیره شد" else "ذخیره نشد؛ از دکمهٔ اشتراک‌گذاری استفاده کن")
                    },
                )
                OutlinedButton({ shareFile(ctx, srtFile(), "application/x-subrip") }, Modifier.padding(horizontal = 16.dp).fillMaxWidth()) {
                    Icon(Icons.Rounded.Share, null); Spacer(Modifier.width(6.dp)); Text("اشتراک‌گذاری فایل زیرنویس")
                }
                OutlinedButton(
                    { clip.setText(AnnotatedString(lines.joinToString("\n") { it.text.trim() }.trim())); toast(ctx, "متن کپی شد") },
                    Modifier.padding(horizontal = 16.dp).fillMaxWidth(),
                ) { Icon(Icons.Rounded.ContentCopy, null); Spacer(Modifier.width(6.dp)); Text("کپی کل متن") }
                Text(
                    "نکته: فایل SRT را کنار ویدیو با همان نام بگذار تا پخش‌کننده‌هایی مثل VLC و MX Player زیرنویس را نشان بدهند. روی خود ویدیو چسبانده نمی‌شود.",
                    Modifier.padding(horizontal = 16.dp), fontSize = 12.sp,
                )
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}
