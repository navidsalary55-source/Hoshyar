package ir.hooshyar.app.core

import java.nio.ByteBuffer
import java.security.MessageDigest

/** توکن Sec-MS-GEC نسخهٔ ۲ (مایکروسافت فرمت را عوض کرده؛ SHA-256 ساده دیگر ۴۰۳ می‌دهد). */
object EdgeGec {
    private const val TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
    private fun h(vararg v: Long) = IntArray(v.size) { v[it].toInt() }
    private val INIT = h(0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19)
    private val STATE = h(0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A, 0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2)
    private val SCHED = h(0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA, 0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6, 0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33, 0xD258B060, 0x72766564)
    private val K = h(
        0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
        0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
        0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
        0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
        0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
        0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
        0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
        0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
    )
    private const val ADJ = 0xC9DC06A7L
    private val KB = K.copyOf().also { it[14] = ADJ.toInt() }
    private val CSC = h(
        0xE82E91B1, 0x44DE24C6, 0x3BEB65BC, 0xC89C5933, 0x8D1EC211, 0x314EF5D5, 0xE92491B1,
        0xF0A5B9D5, 0x06064CF3, 0xDA79FA60, 0xBED20560, 0x89F9C9F8, 0x35FA38C6, 0xCB49E3C6,
    )
    private val CSO = h(
        0xB32700D0, 0x88DFF51D, 0x29514038, 0xB328CBDF, 0xD405B4D5, 0x26E55F3C, 0x607801C6,
        0x82B2C1FB, 0xFA51A3DA, 0x207CC464, 0x3C3C74F3, 0xD2D14B61, 0xBB04A2C1, 0xC5626167,
    )

    private fun ror(v: Int, n: Int) = (v ushr n) or (v shl (32 - n))
    private fun rol16(v: Int) = (v shl 16) or (v ushr 16)
    private fun sg0(v: Int) = (v ushr 7) xor (v shl 25) xor (v ushr 18) xor (v shl 14) xor (v ushr 3)
    private fun sg1(v: Int) = (v ushr 17) xor (v shl 15) xor (v ushr 19) xor (v shl 13) xor (v ushr 10)

    private fun rounds(st: IntArray, w: IntArray, first: Int): IntArray {
        var a = st[0]; var b = st[1]; var c = st[2]; var d = st[3]
        var e = st[4]; var f = st[5]; var g = st[6]; var hh = st[7]
        val kk = if (first == 14) KB else K
        for (i in first until 64) {
            val t1 = hh + (ror(e, 6) xor ror(e, 11) xor ror(e, 25)) + (g xor (e and (f xor g))) + kk[i] + w[i]
            val t2 = (ror(a, 2) xor ror(a, 13) xor ror(a, 22)) + ((a and b) or (c and (a or b)))
            hh = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2
        }
        return intArrayOf(a, b, c, d, e, f, g, hh)
    }

    private fun expand(w: IntArray, first: Int) {
        for (i in first until 64) w[i] = sg1(w[i - 2]) + w[i - 7] + sg0(w[i - 15]) + w[i - 16]
    }

    private fun shaInit(d: ByteArray): IntArray {
        val w = IntArray(64)
        fun u(i: Int) = d[i].toInt() and 255
        w[14] = (u(0) shl 16) or (u(1) shl 8) or u(2)
        w[15] = (u(3) shl 24) or (u(4) shl 16) or (u(5) shl 8) or u(6)
        for (i in 16 until 30) {
            var v = SCHED[i - 16]
            if (i - 2 >= 14) v += if (i == 16) (sg1(w[i - 2]) xor 0x000B92C0) else sg1(w[i - 2])
            if (i - 7 >= 14) v += w[i - 7]
            if (i - 15 >= 14) v += if (i == 29) (sg0(w[i - 15]) xor 0x059C0B80) else sg0(w[i - 15])
            w[i] = v
        }
        w[30] = sg1(w[28]) + w[23] + sg0(w[15]) + w[14] + ADJ.toInt() - K[14]
        expand(w, 31)
        val wk = rounds(STATE, w, 14)
        return IntArray(8) { wk[it] + INIT[it] }
    }

    private fun shaDigest(data: ByteArray): ByteArray {
        val length = 57 + data.size
        val rest = data.copyOfRange(7, data.size)
        val padLen = (((55 - length) % 64) + 64) % 64
        val p = ByteArray(rest.size + 1 + padLen + 8)
        System.arraycopy(rest, 0, p, 0, rest.size)
        p[rest.size] = 0x80.toByte()
        ByteBuffer.wrap(p).putLong(p.size - 8, length.toLong() * 8)
        var st = shaInit(data.copyOfRange(0, 7))
        val bb = ByteBuffer.wrap(p)
        var o = 0
        while (o < p.size) {
            val w = IntArray(64)
            for (i in 0 until 16) w[i] = bb.getInt(o + i * 4)
            expand(w, 16)
            val wk = rounds(st, w, 0)
            st = IntArray(8) { st[it] + wk[it] }
            o += 64
        }
        val out = ByteBuffer.allocate(32)
        for (x in st) out.putInt(x)
        return out.array()
    }

    private fun le(n: Int) = (0 until 4).joinToString("") { "%02X".format((n ushr (8 * it)) and 255) }

    private fun cs64(data: ByteArray, digest: ByteArray): String {
        val dv = ByteBuffer.wrap(digest).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        val ka = dv.getInt(0) or 1
        val kb = dv.getInt(4) or 1
        val f0 = ka * 0x82893933L.toInt()
        val f1 = kb * 0x82893933L.toInt()
        val terms = ArrayList<Int>(); val offs = ArrayList<Int>()
        for (i in 0 until 14) { terms.add(CSC[i] * (if (i % 2 == 0) f0 else f1)); offs.add(CSO[i]) }
        val raw = ByteArray(1 + data.size); System.arraycopy(data, 0, raw, 1, data.size)
        var n = (raw.size + 3) / 4; if (n % 2 == 1) n++
        val pad = ByteArray(n * 4); System.arraycopy(raw, 0, pad, 0, raw.size)
        val pv = ByteBuffer.wrap(pad).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until n) {
            val w = pv.getInt(i * 4)
            var t = w * (if (i % 2 == 0) ka else kb)
            var o = rol16(w) * (if (i % 2 == 0) 0xEF0569FBL.toInt() else 0xC31713DBL.toInt())
            if (i == 0) { t += 0xF2F90B1AL.toInt() * f0; o += 0x0B1A0000 }
            terms.add(t); offs.add(o)
        }
        var swapAcc = 0; var swapLast = 0; var state = 0; var acc = 0
        var i = 0
        while (i < terms.size) {
            val x = terms[i]; val y = terms[i + 1]
            var t = rol16(offs[i] + x)
            var q = t * 0x76F50F34
            swapAcc += rol16(q) * 0xC3EFEA97L.toInt() + q
            t = rol16(offs[i + 1] + y)
            q = t * 0x1881CE3C
            swapLast = rol16(q) * 0x35BD1EC9 + q
            swapAcc += swapLast
            state = state * ka + x
            state = rol16(state) * 0xCF98B111L.toInt()
            state = rol16(state) * 0x87085B9FL.toInt()
            state = rol16(state) * 0x12CEB96D
            state = rol16(state) * 0x257E1D83
            acc += state
            t = state * kb + y
            t = rol16(t) * 0xA27416F5L.toInt()
            t = rol16(t) * 0xD38396FFL.toInt()
            state = rol16(rol16(t) * 0x7C932B89) * 0xBFA49F69L.toInt()
            acc += state
            i += 2
        }
        return le(swapLast xor state) + le(swapAcc xor acc)
    }

    /** مقدار هدر/پارامتر Sec-MS-GEC برای همین لحظه */
    fun token(nowSec: Long = System.currentTimeMillis() / 1000): String {
        var secs = nowSec + 11644473600L
        secs -= secs % 300
        val data = (secs * 10_000_000L).toString().plus(TOKEN).toByteArray(Charsets.US_ASCII)
        val digest = shaDigest(data)
        return cs64(data, digest) + "-" + digest.joinToString("") { "%02X".format(it) }
    }
}
