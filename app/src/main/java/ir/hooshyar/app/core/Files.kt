package ir.hooshyar.app.core

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.widget.Toast
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream
import kotlin.math.max

fun toast(ctx: Context, msg: String) = Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show()

/** ذخیره، دانلود، کپی و اشتراک‌گذاری نتیجه فقط با اشتراک؛ در غیر این صورت پنجره‌ی اشتراک باز می‌شود */
fun canExport(): Boolean {
    if (Store.paid) return true
    Store.showPaywall = true
    return false
}

fun hasMic(ctx: Context) =
    ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.RECORD_AUDIO) ==
        android.content.pm.PackageManager.PERMISSION_GRANTED

fun decodeBitmap(ctx: Context, uri: Uri, maxDim: Int = 1280): Bitmap? = try {
    val src = ImageDecoder.createSource(ctx.contentResolver, uri)
    ImageDecoder.decodeBitmap(src) { dec, info, _ ->
        dec.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        val m = max(info.size.width, info.size.height)
        if (m > maxDim) {
            val s = maxDim.toFloat() / m
            dec.setTargetSize(
                (info.size.width * s).toInt().coerceAtLeast(1),
                (info.size.height * s).toInt().coerceAtLeast(1),
            )
        }
    }
} catch (e: Exception) {
    null
}

fun Bitmap.toJpegBytes(quality: Int = 85): ByteArray {
    val o = ByteArrayOutputStream()
    compress(Bitmap.CompressFormat.JPEG, quality, o)
    return o.toByteArray()
}

fun saveBitmapToGallery(ctx: Context, bmp: Bitmap, name: String = "AIHub_${System.currentTimeMillis()}"): Boolean = try {
    val values = ContentValues().apply {
        put(MediaStore.Images.Media.DISPLAY_NAME, "$name.png")
        put(MediaStore.Images.Media.MIME_TYPE, "image/png")
        put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/AIHub")
    }
    val uri = ctx.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)!!
    ctx.contentResolver.openOutputStream(uri)!!.use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
    true
} catch (e: Exception) {
    false
}

fun saveBytesToDownloads(ctx: Context, fileName: String, mime: String, bytes: ByteArray): Boolean = try {
    val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, fileName)
        put(MediaStore.Downloads.MIME_TYPE, mime)
        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/AIHub")
    }
    val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)!!
    ctx.contentResolver.openOutputStream(uri)!!.use { it.write(bytes) }
    true
} catch (e: Exception) {
    false
}

private fun mediaTarget(mime: String): Pair<Uri, String> = when {
    mime.startsWith("video/") -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI to (Environment.DIRECTORY_MOVIES + "/AIHub")
    mime.startsWith("audio/") -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI to (Environment.DIRECTORY_MUSIC + "/AIHub")
    mime.startsWith("image/") -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI to (Environment.DIRECTORY_PICTURES + "/AIHub")
    else -> MediaStore.Downloads.EXTERNAL_CONTENT_URI to (Environment.DIRECTORY_DOWNLOADS + "/AIHub")
}

/** ذخیره در گالری (ویدیو ← Movies/AIHub، عکس ← Pictures/AIHub) یا پخش‌کننده‌ی موزیک (Music/AIHub) تا بیرون از برنامه هم دیده شود */
fun saveFileToGallery(ctx: Context, f: java.io.File, name: String, mime: String): Boolean = try {
    val (col, path) = mediaTarget(mime)
    val v = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(MediaStore.MediaColumns.RELATIVE_PATH, path)
        put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val u = ctx.contentResolver.insert(col, v)!!
    ctx.contentResolver.openOutputStream(u)!!.use { o -> f.inputStream().use { it.copyTo(o) } }
    ctx.contentResolver.update(u, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
    true
} catch (e: Exception) {
    false
}

fun saveBytesToGallery(ctx: Context, bytes: ByteArray, name: String, mime: String): Boolean = try {
    val (col, path) = mediaTarget(mime)
    val v = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(MediaStore.MediaColumns.RELATIVE_PATH, path)
        put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val u = ctx.contentResolver.insert(col, v)!!
    ctx.contentResolver.openOutputStream(u)!!.use { it.write(bytes) }
    ctx.contentResolver.update(u, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
    true
} catch (e: Exception) {
    false
}

fun shareText(ctx: Context, text: String) {
    val i = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, text)
    }
    ctx.startActivity(Intent.createChooser(i, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

fun openUrl(ctx: Context, url: String) {
    try {
        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (e: Exception) {
        toast(ctx, "برنامه‌ای برای باز کردن لینک پیدا نشد")
    }
}

/** صفحه را در Chrome باز می‌کند (تشخیص گفتار گوگل فقط آنجاست)؛ اگر Chrome نبود مرورگر پیش‌فرض */
fun openInChrome(ctx: Context, url: String) {
    for (pkg in listOf("com.android.chrome", "com.chrome.beta", "com.google.android.apps.chrome")) {
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(pkg).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        } catch (e: Exception) { }
    }
    toast(ctx, "Chrome پیدا نشد؛ اگر مرورگر پیش‌فرض تشخیص گفتار نداشت، Chrome نصب کن")
    openUrl(ctx, url)
}

fun sendEmail(ctx: Context, to: String, subject: String, body: String = "") {
    try {
        val i = Intent(Intent.ACTION_SENDTO).apply {
            data = Uri.parse("mailto:")
            putExtra(Intent.EXTRA_EMAIL, arrayOf(to))
            putExtra(Intent.EXTRA_SUBJECT, subject)
            putExtra(Intent.EXTRA_TEXT, body)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        ctx.startActivity(i)
    } catch (e: Exception) {
        toast(ctx, "برنامه‌ی ایمیل پیدا نشد")
    }
}

/** حذف علامت‌های مارک‌داون برای خواندن با صدا */
fun plainForSpeech(s: String): String =
    s.replace(Regex("```[\\s\\S]*?```"), " ")
        .replace(Regex("[*#`_>~]"), "")
        .replace(Regex("\\s+"), " ")
        .trim()

/** اشتراک‌گذاری فایل (واتساپ، تلگرام، اینستاگرام …) */
fun shareFile(ctx: Context, f: java.io.File, mime: String) {
    try {
        val u = androidx.core.content.FileProvider.getUriForFile(ctx, ctx.packageName + ".files", f)
        val i = Intent(Intent.ACTION_SEND).apply { type = mime; putExtra(Intent.EXTRA_STREAM, u); addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        ctx.startActivity(Intent.createChooser(i, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (e: Exception) { toast(ctx, "اشتراک‌گذاری ممکن نشد") }
}

/** ارسال فایل به یک ویرایشگر دیگر روی گوشی (اول CapCut، اگر نبود فهرست برنامه‌ها) */
private const val CAPCUT_PKG = "com.lemon.lvoverseas"

private fun capcutInstalled(ctx: Context): Boolean = try {
    ctx.packageManager.getPackageInfo(CAPCUT_PKG, 0); true
} catch (e: Exception) { false }

/** اگر CapCut نصب نیست، کاربر را به صفحهٔ نصب می‌برد (فروشگاه، وگرنه سایت رسمی) */
private fun openCapcutInstall(ctx: Context) {
    toast(ctx, "CapCut نصب نیست؛ صفحهٔ نصب باز می‌شود")
    val links = listOf("market://details?id=$CAPCUT_PKG", "https://play.google.com/store/apps/details?id=$CAPCUT_PKG", "https://www.capcut.com/download")
    for (l in links) {
        try { ctx.startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(l)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (e: Exception) { }
    }
}

private fun sendToEditor(ctx: Context, u: android.net.Uri, mime: String) {
    fun send(): Intent = Intent(Intent.ACTION_SEND).apply { type = mime; putExtra(Intent.EXTRA_STREAM, u); addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION) }
    if (capcutInstalled(ctx)) {
        try { ctx.startActivity(send().setPackage(CAPCUT_PKG).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (e: Exception) { }
        try { ctx.startActivity(Intent.createChooser(send(), "ویرایش با برنامهٔ دیگر").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (e: Exception) { }
        toast(ctx, "ارسال به ویرایشگر ممکن نشد")
    } else openCapcutInstall(ctx)
}

fun editInOtherApp(ctx: Context, f: java.io.File, mime: String) {
    try {
        val u = androidx.core.content.FileProvider.getUriForFile(ctx, ctx.packageName + ".files", f)
        sendToEditor(ctx, u, mime)
    } catch (e: Exception) { toast(ctx, "ارسال به ویرایشگر ممکن نشد") }
}

/** ارسال یک ویدیوی انتخاب‌شده (Uri) به ویرایشگر دیگر، بدون ساخت فایل جدید */
fun editUriInOtherApp(ctx: Context, u: android.net.Uri, mime: String = "video/*") {
    sendToEditor(ctx, u, mime)
}

fun shareBitmap(ctx: Context, bmp: Bitmap) {
    try {
        val dir = java.io.File(ctx.cacheDir, "share").apply { mkdirs() }
        val f = java.io.File(dir, "AIHub_${System.currentTimeMillis()}.jpg")
        java.io.FileOutputStream(f).use { bmp.compress(Bitmap.CompressFormat.JPEG, 92, it) }
        shareFile(ctx, f, "image/jpeg")
    } catch (e: Exception) { toast(ctx, "اشتراک‌گذاری ممکن نشد") }
}

/** تبدیل متن (فارسی/انگلیسی) به PDF چندصفحه‌ای A4 */
fun textToPdf(text: String, title: String = "هوش مصنوعی هوشیار"): ByteArray {
    val clean = text.replace(Regex("```"), "")
        .replace(Regex("(?m)^\\s{0,3}#{1,6}\\s*"), "")
        .replace(Regex("\\*\\*|__|`"), "")
        .replace(Regex("(?m)^\\s*[*-]\\s+"), "• ")
    val pageW = 595
    val pageH = 842
    val margin = 48
    val paint = android.text.TextPaint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        color = android.graphics.Color.BLACK
        textSize = 13f
    }
    val width = pageW - 2 * margin
    val layout = android.text.StaticLayout.Builder.obtain(clean, 0, clean.length, paint, width)
        .setAlignment(android.text.Layout.Alignment.ALIGN_NORMAL)
        .setTextDirection(android.text.TextDirectionHeuristics.FIRSTSTRONG_RTL)
        .setLineSpacing(6f, 1f)
        .setIncludePad(false)
        .build()
    val usable = pageH - 2 * margin
    val doc = android.graphics.pdf.PdfDocument()
    var top = 0
    var pageNo = 1
    val total = layout.height
    do {
        val firstLine = layout.getLineForVertical(top)
        var lastLine = layout.getLineForVertical(top + usable)
        if (layout.getLineBottom(lastLine) > top + usable && lastLine > firstLine) lastLine--
        val startY = layout.getLineTop(firstLine)
        val endY = layout.getLineBottom(lastLine)
        val page = doc.startPage(android.graphics.pdf.PdfDocument.PageInfo.Builder(pageW, pageH, pageNo).create())
        val cv = page.canvas
        cv.save()
        cv.translate(margin.toFloat(), margin.toFloat() - startY)
        cv.clipRect(0f, startY.toFloat(), width.toFloat(), endY.toFloat())
        layout.draw(cv)
        cv.restore()
        doc.finishPage(page)
        top = endY
        pageNo++
    } while (top < total && pageNo < 60)
    val out = ByteArrayOutputStream()
    doc.writeTo(out)
    doc.close()
    return out.toByteArray()
}
