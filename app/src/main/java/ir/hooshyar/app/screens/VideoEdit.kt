package ir.hooshyar.app.screens

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ir.hooshyar.app.core.*
import ir.hooshyar.app.ui.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** ویدیو را برای ویرایش به CapCut (یا هر ویرایشگر نصب‌شده) می‌فرستد */
@Composable
fun VideoEditScreen(onBack: () -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var uri by remember { mutableStateOf<Uri?>(null) }
    var name by remember { mutableStateOf("") }

    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { u ->
        if (u != null) {
            try { ctx.contentResolver.takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION) } catch (_: Exception) {}
            scope.launch {
                val i = withContext(Dispatchers.IO) { MediaTrim.info(ctx, u) }
                if (i == null || !i.hasVideo) { toast(ctx, "این فایل ویدیو نیست؛ ویدیوی دیگری انتخاب کن"); return@launch }
                uri = u; name = i.name
            }
        }
    }

    ToolScaffold("ویرایش ویدیو (CapCut)", onBack) {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                "برای افکت، انتقال، متن و موزیک حرفه‌ای، ویدیو را مستقیم به CapCut (یا هر ویرایشگر دیگری که نصب داری) بفرست. بعد از ویرایش، ویدیو را از همان برنامه ذخیره کن.",
                Modifier.padding(horizontal = 16.dp), fontSize = 14.sp, lineHeight = 24.sp,
            )
            OutlinedButton({ pick.launch(arrayOf("video/*")) }, Modifier.padding(horizontal = 16.dp).fillMaxWidth()) {
                Icon(Icons.Rounded.VideoLibrary, null); Spacer(Modifier.width(6.dp)); Text(if (uri == null) "انتخاب ویدیو از گوشی" else "تغییر ویدیو")
            }
            if (uri != null) {
                Text("✅ $name", Modifier.padding(horizontal = 16.dp), fontSize = 13.sp)
                GradButton(
                    "باز کردن در CapCut یا برنامهٔ دیگر", icon = Icons.Rounded.Edit,
                    modifier = Modifier.padding(horizontal = 16.dp).fillMaxWidth(),
                    onClick = { uri?.let { editUriInOtherApp(ctx, it) } },
                )
            }
            Text(
                "• اگر CapCut نصب نیست، فهرست برنامه‌های ویرایش نشان داده می‌شود.\n" +
                    "• برای ساخت ویدیو از چند عکس با موزیک و افکت از «استودیوی استوری» استفاده کن، و برای زیرنویس فارسی از «زیرنویس خودکار».",
                Modifier.padding(horizontal = 16.dp), fontSize = 12.5.sp, lineHeight = 22.sp,
            )
            Spacer(Modifier.height(24.dp))
        }
    }
}
