package ir.hooshyar.app.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.rounded.ChevronLeft
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.History as HistoryIcon
import androidx.compose.material.icons.rounded.Menu
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ir.hooshyar.app.core.Config
import ir.hooshyar.app.core.History
import ir.hooshyar.app.core.Store
import ir.hooshyar.app.ui.BannerBox
import ir.hooshyar.app.ui.ResImage
import ir.hooshyar.app.ui.Screen
import ir.hooshyar.app.ui.rememberAsset
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val newTools = setOf(Screen.LIVE_VOICE, Screen.STORY, Screen.QR, Screen.PASSPORT, Screen.SCAN, Screen.SHRINK, Screen.REMOVE, Screen.ENHANCE, Screen.ART, Screen.TRIM, Screen.SUBTITLE, Screen.VIDEO_EDIT, Screen.CHAR3D, Screen.ANIMATE, Screen.SPEECH_VIDEO, Screen.MATH, Screen.CAREER)
private val featured = listOf(Screen.LIVE_VOICE, Screen.MATH, Screen.STORY, Screen.ART, Screen.CHAR3D, Screen.SONG, Screen.ADV_CHAT, Screen.VOICE_CHANGER)

private fun greeting(): String {
    val h = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY)
    return when (h) { in 5..11 -> "صبح بخیر ☀️ امروز چی بسازیم؟"; in 12..16 -> "ظهر بخیر 🌤️ چه کاری داری؟"; in 17..20 -> "عصر بخیر 🌇 بیا خلاقیت کنیم"; else -> "شب بخیر 🌙 هنوز بیداری؟ بیا بسازیم" }
}

private val origins = listOf(
    TransformOrigin(0.15f, 0.2f), TransformOrigin(0.5f, 0.5f), TransformOrigin(0.85f, 0.8f),
    TransformOrigin(0.85f, 0.2f), TransformOrigin(0.15f, 0.8f), TransformOrigin(0.5f, 0.15f),
)

private val dailyTips = listOf(
    "به‌جای «بنویس»، بگو برای چه کسی، با چه لحنی و چقدر طولانی؛ جواب‌ها خیلی بهتر می‌شوند.",
    "در عکس‌خوان یک عکس از متن کتاب یا تابلو بگیر؛ هم می‌خواند، هم ترجمه می‌کند.",
    "آزمون‌ساز را قبل از امتحان امتحان کن: موضوع را بده و خودت را بسنج.",
    "در چت صوتی «گفتگوی پیوسته» را روشن کن تا مثل تماس تلفنی با ربات حرف بزنی.",
    "مقاله‌ی بلند را لینکش را در خلاصه‌ساز بگذار؛ نکات کلیدی‌اش را در ده ثانیه می‌گیری.",
    "هر روز سهمیه‌ی رایگان داری؛ با اشتراک (تنظیمات ← حساب و اشتراک) سهمیه‌ات بیشتر می‌شود.",
    "برنامه‌ریز هدفت را به چک‌لیست روزانه تبدیل می‌کند؛ هر روز یک تیک بزن.",
    "برای ساخت نقاشی بهتر، سبک را انتخاب کن و جزئیات رنگ و نور را بنویس.",
    "با آشپز هوشمند مواد داخل یخچال را بنویس تا غذای شام را پیشنهاد بدهد.",
    "یادداشت صوتی را ضبط کن و بگو «لیست کارها» تا حرف‌هایت چک‌لیست شود.",
    "همه‌ی کارهایت در «تاریخچه» ذخیره می‌شود؛ هر وقت خواستی برگرد و ادامه بده.",
    "ویجت هوش مصنوعی هوشیار را روی صفحه‌ی اصلی گوشی بگذار تا با یک لمس به بخش‌های پرکاربرد برسی.",
    "با مربی زبان، قبل از سفر مکالمه‌ی رستوران یا فرودگاه را تمرین کن.",
    "در برنامه‌ریز یادآور روزانه را روشن کن تا هر روز کار بعدی را در اعلان ببینی.",
    "در ایده‌ساز کسب‌وکار نوع کار را عوض کن تا از اسم و شعار تا تقویم محتوا بگیری.",
)

@Composable
fun HomeScreen(onOpen: (Screen) -> Unit) {
    val c = MaterialTheme.colorScheme
    var query by remember { mutableStateOf("") }
    var cat by remember { mutableStateOf(Screen.categories[0]) }
    val shown = Screen.tools.filter { s ->
        (cat == Screen.categories[0] || s.category == cat) &&
            (query.isBlank() || s.title.contains(query.trim()) || s.sub.contains(query.trim()))
    }
    val tip = remember { dailyTips[((System.currentTimeMillis() / 86_400_000L) % dailyTips.size).toInt()] }
    val robot = rememberAsset("page_bg")
    var net by remember { mutableStateOf(0) } // 0 در حال بررسی، 1 وصل، 2 قطع
    var netTick by remember { mutableStateOf(0) }
    LaunchedEffect(netTick) {
        net = 0
        net = if (ir.hooshyar.app.core.Server.ping()) 1 else 2
    }
    val drawerState = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    BackHandler(enabled = drawerState.isOpen) { scope.launch { drawerState.close() } }

    ModalNavigationDrawer(
        drawerState = drawerState,
        drawerContent = {
            ModalDrawerSheet(drawerShape = RoundedCornerShape(topStart = 0.dp, bottomStart = 0.dp, topEnd = 28.dp, bottomEnd = 28.dp)) {
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                    Box(Modifier.fillMaxWidth().height(176.dp)) {
                        ResImage("hero_bg", Modifier.fillMaxSize())
                        Box(
                            Modifier.fillMaxSize().background(
                                Brush.verticalGradient(listOf(Color(0x660B1020), Color(0xEE0B1020)))
                            )
                        )
                        Column(
                            Modifier.align(Alignment.BottomStart).padding(horizontal = 20.dp, vertical = 16.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                ResImage("logo", Modifier.size(60.dp).clip(CircleShape))
                                Spacer(Modifier.width(12.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(Config.APP_NAME, color = Color.White, fontWeight = FontWeight.ExtraBold, fontSize = 18.sp)
                                    Text("سازنده: ${Config.OWNER}", color = Color.White.copy(alpha = 0.8f), fontSize = 12.sp)
                                }
                            }
                            Spacer(Modifier.height(10.dp))
                            Box(
                                Modifier.clip(RoundedCornerShape(50)).background(
                                    if (Store.paid) Brush.horizontalGradient(listOf(Color(0xFF16A34A), Color(0xFF3FA2F7)))
                                    else Brush.horizontalGradient(listOf(Color(0x33FFFFFF), Color(0x33FFFFFF)))
                                ).padding(horizontal = 12.dp, vertical = 4.dp)
                            ) {
                                Text(if (Store.paid) "⭐ اشتراک فعال" else "نسخه‌ی رایگان", color = Color.White, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                            }
                        }
                    }
                    Spacer(Modifier.height(14.dp))
                    Column(Modifier.padding(horizontal = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Screen.drawerItems.forEach { s ->
                            DrawerCard(s, highlight = s == Screen.PLANS && !Store.paid) { scope.launch { drawerState.close() }; onOpen(s) }
                        }
                    }
                    Spacer(Modifier.height(16.dp))
                    Text(
                        "نسخه ${Config.APP_VERSION}",
                        Modifier.fillMaxWidth().padding(bottom = 20.dp),
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        fontSize = 11.sp, color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.5f),
                    )
                }
            }
        },
    ) {
        Column(Modifier.fillMaxSize().navigationBarsPadding()) {
            BannerBox(height = 188.dp) { top ->
                IconButton(
                    onClick = { scope.launch { drawerState.open() } },
                    modifier = Modifier.align(Alignment.TopStart).padding(top = top, start = 8.dp),
                ) { Icon(Icons.Rounded.Menu, "منو", tint = Color.White) }
                IconButton(
                    onClick = { onOpen(Screen.SETTINGS) },
                    modifier = Modifier.align(Alignment.TopEnd).padding(top = top, end = 8.dp),
                ) { Icon(Icons.Rounded.Settings, "تنظیمات", tint = Color.White) }
                Row(
                    Modifier.align(Alignment.BottomStart).padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ResImage("logo", Modifier.size(64.dp).clip(CircleShape))
                    Spacer(Modifier.width(14.dp))
                    Column(Modifier.weight(1f)) {
                        Text(Config.APP_NAME, color = Color.White, fontWeight = FontWeight.ExtraBold, fontSize = 23.sp)
                        Text(
                            remember { greeting() },
                            color = Color.White.copy(alpha = 0.8f), fontSize = 12.5.sp,
                        )
                    }
                }
            }
            LazyVerticalGrid(
                columns = GridCells.Fixed(2),
                contentPadding = PaddingValues(16.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                if (net == 2) {
                    item(span = { GridItemSpan(2) }) {
                        Surface(shape = RoundedCornerShape(18.dp), color = Color(0xFFF59E0B).copy(alpha = 0.18f)) {
                            Column(Modifier.fillMaxWidth().padding(14.dp)) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Text("🛡️", fontSize = 22.sp)
                                    Spacer(Modifier.width(10.dp))
                                    Text(
                                        "اتصال به سرور برقرار نشد. فیلترشکن (VPN) را روشن کن و دوباره امتحان کن.",
                                        fontSize = 13.5.sp, lineHeight = 22.sp, fontWeight = FontWeight.Bold,
                                    )
                                }
                                Spacer(Modifier.height(8.dp))
                                TextButton(onClick = { netTick++ }) { Text("بررسی دوباره اتصال") }
                            }
                        }
                    }
                }
                if (!Store.paid) {
                    item(span = { GridItemSpan(2) }) {
                        Surface(
                            onClick = { onOpen(Screen.SETTINGS) },
                            shape = RoundedCornerShape(18.dp),
                            color = c.primary.copy(alpha = 0.14f),
                        ) {
                            Text(
                                "همه‌ی بخش‌ها را می‌توانی رایگان امتحان کنی؛ برای ذخیره، دانلود و کپی نتیجه اشتراک لازم است. ←",
                                Modifier.fillMaxWidth().padding(14.dp), fontSize = 13.5.sp, lineHeight = 22.sp,
                            )
                        }
                    }
                }
                item(span = { GridItemSpan(2) }) {
                    Surface(shape = RoundedCornerShape(20.dp), color = c.surface.copy(alpha = 0.9f)) {
                        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text("💡", fontSize = 26.sp)
                            Spacer(Modifier.width(10.dp))
                            Column {
                                Text("نکته‌ی امروز", fontWeight = FontWeight.Bold, fontSize = 13.sp, color = c.primary)
                                Text(tip, fontSize = 12.5.sp, lineHeight = 20.sp, color = c.onSurface)
                            }
                        }
                    }
                }
                item(span = { GridItemSpan(2) }) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("✨ پیشنهاد ویژه", fontWeight = FontWeight.Bold, fontSize = 14.sp, color = c.onBackground)
                        LazyRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            items(featured) { s ->
                                Box(
                                    Modifier.width(158.dp).height(96.dp).shadow(8.dp, RoundedCornerShape(22.dp)).clip(RoundedCornerShape(22.dp))
                                        .background(Brush.linearGradient(listOf(s.c1, s.c2))).clickable { onOpen(s) }.padding(12.dp),
                                ) {
                                    Box(Modifier.size(34.dp).align(Alignment.TopStart).background(Color.White.copy(alpha = 0.24f), CircleShape), contentAlignment = Alignment.Center) {
                                        Icon(s.icon, null, tint = Color.White, modifier = Modifier.size(20.dp))
                                    }
                                    Text(s.title, color = Color.White, fontWeight = FontWeight.Bold, fontSize = 14.sp, maxLines = 1, modifier = Modifier.align(Alignment.BottomStart))
                                }
                            }
                        }
                    }
                }
                History.items.firstOrNull()?.let { h ->
                    item(span = { GridItemSpan(2) }) {
                        Surface(
                            onClick = { onOpen(try { Screen.valueOf(h.tool) } catch (_: Exception) { Screen.HISTORY }) }, shape = RoundedCornerShape(20.dp),
                            color = c.primary.copy(alpha = 0.14f),
                        ) {
                            Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                                Icon(Icons.Rounded.HistoryIcon, null, tint = c.primary)
                                Spacer(Modifier.width(10.dp))
                                Column(Modifier.weight(1f)) {
                                    Text("ادامه از آخرین کار", fontSize = 11.5.sp, color = c.primary, fontWeight = FontWeight.Bold)
                                    Text(h.title, fontSize = 13.5.sp, maxLines = 1, color = c.onSurface)
                                }
                            }
                        }
                    }
                }
                item(span = { GridItemSpan(2) }) {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedTextField(
                            value = query, onValueChange = { query = it }, modifier = Modifier.fillMaxWidth(),
                            placeholder = { Text("جستجوی ابزار…") }, singleLine = true, shape = RoundedCornerShape(28.dp),
                            leadingIcon = { Icon(Icons.Rounded.Search, null) },
                            trailingIcon = { if (query.isNotEmpty()) IconButton({ query = "" }) { Icon(Icons.Rounded.Close, "پاک") } },
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedContainerColor = c.surface.copy(alpha = 0.92f), unfocusedContainerColor = c.surface.copy(alpha = 0.92f),
                            ),
                        )
                        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Screen.categories.forEach { name ->
                                val sel = name == cat
                                Surface(onClick = { cat = name }, shape = RoundedCornerShape(50), color = if (sel) c.primary else c.surface.copy(alpha = 0.9f)) {
                                    Text(
                                        name, Modifier.padding(horizontal = 14.dp, vertical = 8.dp), fontSize = 13.sp,
                                        color = if (sel) Color.White else c.onSurface, fontWeight = if (sel) FontWeight.Bold else FontWeight.Normal,
                                    )
                                }
                            }
                        }
                    }
                }
                if (shown.isEmpty()) {
                    item(span = { GridItemSpan(2) }) {
                        Text("ابزاری پیدا نشد", Modifier.fillMaxWidth().padding(24.dp), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                    }
                }
                itemsIndexed(shown) { i, s ->
                    val o = origins[i % origins.size]
                    val appear = remember(s) { Animatable(0f) }
                    LaunchedEffect(s) { delay((i % 8) * 45L); appear.animateTo(1f, androidx.compose.animation.core.tween(380)) }
                    Box(
                        Modifier
                            .graphicsLayer { alpha = appear.value; translationY = (1f - appear.value) * 40f }
                            .fillMaxWidth()
                            .height(144.dp)
                            .shadow(8.dp, RoundedCornerShape(26.dp))
                            .clip(RoundedCornerShape(26.dp))
                            .clickable { onOpen(s) }
                    ) {
                        if (robot != null) {
                            Image(
                                robot, null,
                                Modifier.fillMaxSize().graphicsLayer { scaleX = 1.7f; scaleY = 1.7f; transformOrigin = o },
                                contentScale = ContentScale.Crop,
                            )
                        }
                        // لایه‌ی رنگی شفاف‌تر تا عکس ربات واضح‌تر دیده شود
                        val a1 = if (robot != null) 0.28f else 1f
                        val a2 = if (robot != null) 0.18f else 1f
                        Box(
                            Modifier.fillMaxSize().background(
                                Brush.linearGradient(listOf(s.c1.copy(alpha = a1), s.c2.copy(alpha = a2)))
                            )
                        )
                        // سایه‌ی ملایم پایین کارت برای خوانایی متن
                        Box(
                            Modifier.fillMaxSize().background(
                                Brush.verticalGradient(listOf(Color(0x14000000), Color(0x99000000)))
                            )
                        )
                        if (s in newTools) Text(
                            "جدید", color = Color.White, fontSize = 10.sp, fontWeight = FontWeight.Bold,
                            modifier = Modifier.align(Alignment.TopEnd).padding(10.dp).background(Color(0xFFFF5C8A), RoundedCornerShape(50)).padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                        Column(
                            Modifier.fillMaxSize().padding(16.dp),
                            verticalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Box(
                                Modifier.size(44.dp).background(Color.White.copy(alpha = 0.26f), CircleShape),
                                contentAlignment = Alignment.Center,
                            ) { Icon(s.icon, null, tint = Color.White, modifier = Modifier.size(24.dp)) }
                            Column {
                                Text(s.title, color = Color.White, fontWeight = FontWeight.Bold, fontSize = 16.sp, maxLines = 1, style = LocalTextStyle.current.copy(shadow = Shadow(Color(0xCC000000), blurRadius = 8f)))
                                Text(
                                    s.sub, color = Color.White.copy(alpha = 0.92f), fontSize = 11.5.sp,
                                    lineHeight = 15.sp, maxLines = 2, style = LocalTextStyle.current.copy(shadow = Shadow(Color(0xCC000000), blurRadius = 8f)),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}


/** کارت گردِ آیتم منوی کشو: نشان رنگی + عنوان + فلش */
@Composable
private fun DrawerCard(s: Screen, highlight: Boolean, onClick: () -> Unit) {
    val c = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(20.dp)
    Surface(
        onClick = onClick, shape = shape,
        color = if (highlight) Color.Transparent else c.surfaceColorAtElevation(2.dp),
        shadowElevation = 3.dp, modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.then(if (highlight) Modifier.background(Brush.horizontalGradient(listOf(s.c1, s.c2))) else Modifier)
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier.size(42.dp).clip(RoundedCornerShape(14.dp)).background(
                    if (highlight) Brush.horizontalGradient(listOf(Color(0x40FFFFFF), Color(0x40FFFFFF)))
                    else Brush.linearGradient(listOf(s.c1, s.c2))
                ),
                contentAlignment = Alignment.Center,
            ) { Icon(s.icon, null, tint = Color.White, modifier = Modifier.size(24.dp)) }
            Spacer(Modifier.width(14.dp))
            Text(
                s.title, Modifier.weight(1f), fontWeight = FontWeight.Bold, fontSize = 15.sp,
                color = if (highlight) Color.White else c.onSurface,
            )
            Icon(
                Icons.Rounded.ChevronLeft, null, modifier = Modifier.size(22.dp),
                tint = if (highlight) Color.White.copy(alpha = 0.85f) else c.onSurface.copy(alpha = 0.35f),
            )
        }
    }
}
