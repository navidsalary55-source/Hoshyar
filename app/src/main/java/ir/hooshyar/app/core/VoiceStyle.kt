package ir.hooshyar.app.core

/** جلوه‌ی صدا برای صداهای ساخته‌شده (بچه، پیرمرد…): (زیروبمی، سرعت). فقط روی صدای Edge اعمال می‌شود، نه Gemini. */
object VoiceStyle {
    fun of(id: String?): Pair<Float, Float>? = when (id) {
        "kidg" -> 1.32f to 1.08f
        "kidb" -> 1.22f to 1.05f
        "elder" -> 0.82f to 0.90f
        "granny" -> 0.88f to 0.92f
        "cheer" -> 1.08f to 1.10f
        "onyx" -> 0.90f to 0.97f
        else -> null
    }

    /** صدا را می‌سازد و جلوه‌ی مناسب را هم برمی‌گرداند (اگر صدا از Gemini آمده باشد جلوه‌ای لازم نیست). */
    suspend fun speech(text: String, voice: String, lang: String?, hq: Boolean = false, fast: Boolean = false): Pair<ByteArray, Pair<Float, Float>?> {
        val meta = HashMap<String, String>()
        val b = Poll.speech(text, voice, lang, hq, meta, fast)
        return b to (if (meta["src"] == "gemini") null else of(voice))
    }
}
