package ir.hooshyar.app.ui

import android.content.Context
import android.os.Build
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.sp
import ir.hooshyar.app.core.Net
import ir.hooshyar.app.core.Provider
import ir.hooshyar.app.core.Store
import ir.hooshyar.app.core.openInChrome
import kotlinx.coroutines.delay
import org.json.JSONObject

private fun myCode(ctx: Context): Int = try {
    val i = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
    if (Build.VERSION.SDK_INT >= 28) i.longVersionCode.toInt() else @Suppress("DEPRECATION") i.versionCode
} catch (_: Exception) { 0 }

/**
 * پیام همگانی از سرور: «در حال آپدیت» و «آپدیت جدید رسید».
 * از متغیرهای NOTICE_* ورکر خوانده می‌شود؛ هر ۳ دقیقه و هنگام باز شدن برنامه بررسی می‌شود.
 */
@Composable
fun NoticeHost() {
    val ctx = LocalContext.current
    var maint by remember { mutableStateOf("") }
    var updCode by remember { mutableStateOf(0) }
    var updText by remember { mutableStateOf("") }
    var updLinks by remember { mutableStateOf(listOf<String>()) }
    var maintClosed by rememberSaveable { mutableStateOf("") }
    var updClosed by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        while (true) {
            try {
                val txt = Net.getText(Provider.SERVER.baseUrl + "/notice", "Authorization", "Bearer " + Store.deviceId)
                val j = JSONObject(txt)
                val m = j.optJSONObject("m")
                maint = if (m != null && m.optBoolean("on")) m.optString("t") else ""
                val u = j.optJSONObject("u")
                val code = u?.optInt("c") ?: 0
                updCode = if (code > myCode(ctx)) code else 0
                updText = u?.optString("t").orEmpty()
                val arr = u?.optJSONArray("ls")
                val ls = ArrayList<String>()
                if (arr != null) for (k in 0 until arr.length()) { val x = arr.optString(k); if (x.startsWith("https://")) ls.add(x) }
                val one = u?.optString("l").orEmpty()
                if (ls.isEmpty() && one.startsWith("https://")) ls.add(one)
                updLinks = ls
            } catch (_: Exception) { }
            delay(180_000)
        }
    }

    if (maint.isNotBlank() && maint != maintClosed) {
        AlertDialog(
            onDismissRequest = { maintClosed = maint },
            title = { Text("در حال به‌روزرسانی") },
            text = { Text(maint, lineHeight = 24.sp) },
            confirmButton = { TextButton(onClick = { maintClosed = maint }) { Text("باشه") } },
        )
    } else if (updCode > 0 && !updClosed && Store.getStr("upd_seen") != updCode.toString() + ":" + (System.currentTimeMillis() / 86_400_000L)) {
        AlertDialog(
            onDismissRequest = { updClosed = true; Store.putStr("upd_seen", updCode.toString() + ":" + (System.currentTimeMillis() / 86_400_000L)) },
            title = { Text("آپدیت جدید رسید") },
            text = { Text(updText, lineHeight = 24.sp) },
            confirmButton = {
                androidx.compose.foundation.layout.Row {
                    if (updLinks.isEmpty()) {
                        TextButton(onClick = {
                            updClosed = true
                            Store.putStr("upd_seen", updCode.toString() + ":" + (System.currentTimeMillis() / 86_400_000L))
                        }) { Text("باشه") }
                    }
                    for (link in updLinks) {
                        TextButton(onClick = {
                            updClosed = true
                            Store.putStr("upd_seen", updCode.toString() + ":" + (System.currentTimeMillis() / 86_400_000L))
                            openInChrome(ctx, link)
                        }) { Text(if (link.contains("bazaar", true)) "بازار" else if (link.contains("myket", true)) "مایکت" else "به‌روزرسانی") }
                    }
                }
            },
            dismissButton = {
                TextButton(onClick = {
                    updClosed = true
                    Store.putStr("upd_seen", updCode.toString() + ":" + (System.currentTimeMillis() / 86_400_000L))
                }) { Text("بعداً") }
            },
        )
    }
}
