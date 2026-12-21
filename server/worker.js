// سرور هوش مصنوعی هوشیار — Cloudflare Worker + D1
// کلیدها فقط اینجا (Secrets) هستند و داخل برنامه‌ی اندروید نیستند.
// راه‌اندازی: README-SERVER.md

const J = { "content-type": "application/json; charset=utf-8" };
const out = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: J });
const err = (msg, status) => out({ error: { message: msg } }, status);
const num = (v, d) => (v === undefined || v === "" || isNaN(+v) ? d : +v);

// ───────── سهمیه‌ها (با متغیرهای محیطی قابل تغییرند) ─────────
function limits(env, paid) {
  return paid
    ? {
        chat: num(env.PAID_CHAT, 500),         // پیام در روز
        stt: num(env.PAID_STT, 150),           // تبدیل گفتار به متن در روز
        tts: num(env.PAID_TTS, 300),           // خواندن متن در روز
        image: num(env.PAID_IMAGE, 60),        // تصویر در روز
        elchars: num(env.PAID_ELEVEN_CHARS, 60000), // حروف ElevenLabs در ماه
        music: num(env.PAID_MUSIC, 0),         // آهنگ حرفه‌ای در ماه
        avatar: num(env.PAID_AVATAR, 20),      // کارتونی‌سازی با هوش مصنوعی در ماه
        enhance: num(env.PAID_ENHANCE, 40),    // بهبود کیفیت عکس با هوش مصنوعی در ماه
        live: num(env.PAID_LIVE, 30),          // نشست چت صوتی زنده در روز
        livet: num(env.PAID_LIVET, 300),       // نوبت چت صوتی زنده در روز
      }
    : {
        chat: num(env.FREE_CHAT, 30),
        stt: num(env.FREE_STT, 10),
        tts: num(env.FREE_TTS, 15),
        image: num(env.FREE_IMAGE, 6),
        elchars: 0,
        music: 0,
        avatar: 0,
        enhance: 0,
        live: num(env.FREE_LIVE, 3),
        livet: num(env.FREE_LIVET, 10),
      };
}

// ───────── پایگاه داده ─────────
let ready = false, initP = null;
async function init(env) {
  if (ready) return;
  // چند درخواست همزمان روی یک ایزوله‌ی تازه، فقط یک بار پایگاه داده را آماده می‌کنند
  if (!initP) initP = initDb(env).then(() => { ready = true; }).finally(() => { initP = null; });
  return initP;
}
async function initDb(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS upl(id TEXT, i INTEGER, d TEXT, at INTEGER, PRIMARY KEY(id,i))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS usage(dev TEXT, per TEXT, kind TEXT, n INTEGER DEFAULT 0, PRIMARY KEY(dev,per,kind))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sub(dev TEXT PRIMARY KEY, until INTEGER, plan TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS codes(code TEXT PRIMARY KEY, days INTEGER, used_by TEXT, used_at INTEGER, made_at INTEGER)"),
  ]);
  const b2 = env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS refc(code TEXT PRIMARY KEY, dev TEXT UNIQUE)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS refs(invitee TEXT PRIMARY KEY, inviter TEXT, at INTEGER, rewarded INTEGER DEFAULT 0)"),
  ]);
  const b3 = env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS accounts(email TEXT PRIMARY KEY, created INTEGER, last_login INTEGER, until INTEGER DEFAULT 0, note TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS acc_dev(dev TEXT PRIMARY KEY, email TEXT, at INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS otp(email TEXT PRIMARY KEY, h TEXT, exp INTEGER, tries INTEGER DEFAULT 0)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS devs(dev TEXT PRIMARY KEY, first_seen INTEGER, last_seen INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS banned(k TEXT PRIMARY KEY, why TEXT, at INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS paid_tokens(token TEXT PRIMARY KEY, dev TEXT, product TEXT, at INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tglogin(token TEXT PRIMARY KEY, dev TEXT, exp INTEGER, tg_id TEXT, tg_name TEXT)"),
  ]);
  const alters = ["price INTEGER", "note TEXT"].map((col) =>
    env.DB.prepare("ALTER TABLE codes ADD COLUMN " + col).run().catch(() => { /* ستون از قبل هست */ }));
  await Promise.all([b2, b3, ...alters]);
}
const dayKey = () => "D" + new Date(Date.now() + 12600000).toISOString().slice(0, 10);
const monKey = () => "M" + new Date(Date.now() + 12600000).toISOString().slice(0, 7);

async function getN(env, dev, per, kind) {
  const r = await env.DB.prepare("SELECT n FROM usage WHERE dev=?1 AND per=?2 AND kind=?3").bind(dev, per, kind).first();
  return r ? r.n : 0;
}
async function addN(env, dev, per, kind, k) {
  await env.DB.prepare(
    "INSERT INTO usage(dev,per,kind,n) VALUES(?1,?2,?3,?4) ON CONFLICT(dev,per,kind) DO UPDATE SET n=MAX(0,n+?4)"
  ).bind(dev, per, kind, k).run();
}
async function subOf(env, dev) {
  const [r, a] = await Promise.all([
    env.DB.prepare("SELECT until FROM sub WHERE dev=?1").bind(dev).first(),
    env.DB.prepare("SELECT a.until u FROM accounts a JOIN acc_dev d ON d.email=a.email WHERE d.dev=?1").bind(dev).first(),
  ]);
  const u = Math.max(r ? r.until : 0, a ? a.u || 0 : 0);
  return u > Date.now() ? u : 0;
}

// ───────── ورود ─────────
// آی‌پی واقعی کاربر؛ اگر درخواست از واسط خودمان (رانفلر) با کلید مشترک رسید، آی‌پی ارسالی او را قبول می‌کنیم
function clientIp(req, env) {
  const pk = String(env.PROXY_KEY || "");
  if (pk.length >= 12 && req.headers.get("x-proxy-key") === pk) {
    const x = String(req.headers.get("x-client-ip") || "").trim().slice(0, 64);
    if (x) return x;
  }
  return req.headers.get("cf-connecting-ip") || "x";
}

function deviceOf(req) {
  const m = /^Bearer\s+([A-Za-z0-9-]{16,64})$/.exec(req.headers.get("authorization") || "");
  if (m) return m[1];
  if ((req.headers.get("upgrade") || "").toLowerCase() === "websocket") {   // مرورگر در WebSocket هدر نمی‌فرستد؛ شناسه از ?d= خوانده می‌شود
    const d = new URL(req.url).searchParams.get("d") || "";
    if (/^[A-Za-z0-9-]{16,64}$/.test(d)) return d;
  }
  return null;
}

// پیام همگانی برای کاربران: «در حال آپدیت» و «آپدیت جدید رسید» (با متغیرهای NOTICE_* در کلودفلر تنظیم می‌شود)
function noticeOut(env) {
  const code = parseInt(env.NOTICE_UPDATE_CODE || "0", 10) || 0;
  // چند لینک (بازار، مایکت…) را با فاصله، ویرگول یا خط جدید جدا کن
  const links = String(env.NOTICE_UPDATE_URL || "").split(/[\s,;،]+/).filter((x) => /^https:\/\//i.test(x)).map((x) => x.slice(0, 300)).slice(0, 4);
  const body = {
    m: {
      on: env.NOTICE_MAINT_ON === "1",
      t: String(env.NOTICE_MAINT_TEXT || "در حال آپدیت هستیم. به‌زودی بهترین نسخه را خواهید داشت. از صبر و شکیبایی شما سپاسگزاریم.").slice(0, 600),
    },
    u: {
      c: code,
      t: String(env.NOTICE_UPDATE_TEXT || "آپدیت جدید هوشیار منتشر شد. برای بهترین تجربه، برنامه را به‌روز کنید.").slice(0, 600),
      l: links[0] || "",
      ls: links,
    },
    ts: Date.now(),
  };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

async function guard(env, req, dev, kind, cost = 1, ctx = null) {
  // سقف کلی هر IP در روز، برای جلوگیری از ساختن شناسه‌ی جعلی
  const ip = clientIp(req, env);
  const ipCap = num(env.IP_DAILY, 400);
  // سه کوئری مستقل همزمان (قبلاً پشت‌سرهم بودند)
  const [ipUsed, until, used] = await Promise.all([
    getN(env, "ip:" + ip, dayKey(), "all"),
    subOf(env, dev),
    getN(env, dev, dayKey(), kind),
  ]);
  if (ipUsed >= ipCap) return err("تعداد درخواست‌های این شبکه امروز زیاد بود. فردا دوباره امتحان کن.", 429);
  const L = limits(env, !!until);
  if (used + 1 > L[kind]) {
    return err(
      until
        ? "سهمیه‌ی امروز اشتراک تمام شد. فردا دوباره تازه می‌شود."
        : "سهمیه‌ی رایگان امروز تمام شد. فردا دوباره امتحان کن یا اشتراک تهیه کن.",
      429
    );
  }
  // افزایش شمارنده‌ها مسیر پاسخ را معطل نمی‌کند
  const w = Promise.all([addN(env, dev, dayKey(), kind, 1), addN(env, "ip:" + ip, dayKey(), "all", 1)]).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(w); else await w;
  return { until, L };
}

// ───────── چت (سازگار با OpenAI) ─────────
const CHAIN = [
  { name: "gemini", base: "https://generativelanguage.googleapis.com/v1beta/openai", env: "GEMINI_KEY", model: "gemini-3.5-flash-lite", vision: "gemini-3.5-flash-lite" },
  { name: "groq", base: "https://api.groq.com/openai/v1", env: "GROQ_KEY", model: "openai/gpt-oss-20b", vision: "meta-llama/llama-4-scout-17b-16e-instruct", maxImg: 5 },
];
const GROQ_OK = new Set([
  "llama-3.3-70b-versatile", "llama-3.1-8b-instant", "openai/gpt-oss-20b", "openai/gpt-oss-120b",
  "meta-llama/llama-4-scout-17b-16e-instruct",
]);
// کلیدی که سهمیه‌اش تمام شده (یا خراب است) مدتی کنار گذاشته می‌شود تا درخواست‌ها معطل آن نشوند
const cool = new Map();          // کلید ← تا چه زمانی استراحت کند
const strikes = new Map();       // کلید ← تعداد خطاهای پشت‌سرهم
const provCool = new Map();      // سرویسی که کند یا قطع است (برای همه‌ی کلیدهایش)
const deadModels = new Map();    // مدلی که وجود ندارد (۴۰۴)
const coolH = new Map();         // هش کلید ← تا چه زمانی (از D1؛ بین همه‌ی ایزوله‌ها مشترک است)
let GENV = null, GCTX = null, coolLoadedAt = 0, coolTable = false;
function cyrb53(s) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return String(4294967296 * (2097151 & h2) + (h1 >>> 0));
}
const isCool = (k) => { const n = Date.now(); return (cool.get(k) || 0) > n || (coolH.get(cyrb53(k)) || 0) > n; };
async function loadCool(env) {
  if (!env.DB || Date.now() - coolLoadedAt < 12000) return;
  coolLoadedAt = Date.now();
  try {
    if (!coolTable) { await env.DB.prepare("CREATE TABLE IF NOT EXISTS cool(k TEXT PRIMARY KEY, until INTEGER)").run(); coolTable = true; }
    const r = await env.DB.prepare("SELECT k, until FROM cool WHERE until > ?1").bind(Date.now()).all();
    for (const x of (r.results || [])) coolH.set(String(x.k), x.until);
  } catch (e) { /* بدون حافظه‌ی مشترک هم کار می‌کند */ }
}
function persistCool(k, until) {
  const h = cyrb53(k); coolH.set(h, until);
  if (!GENV || !GENV.DB || !coolTable) return;
  const p = GENV.DB.prepare("INSERT INTO cool(k, until) VALUES(?1, ?2) ON CONFLICT(k) DO UPDATE SET until=?2").bind(h, until).run().catch(() => {});
  try { if (GCTX && GCTX.waitUntil) GCTX.waitUntil(p); } catch (e) { /* نادیده */ }
}
const setCool = (k, until) => { cool.set(k, until); persistCool(k, until); };
const isProvCool = (n) => (provCool.get(n) || 0) > Date.now();
const isDead = (m) => (deadModels.get(m) || 0) > Date.now();
// «30s» ، «2m59.5s» ، «1h» ، «120» (ثانیه) ← میلی‌ثانیه
function parseDur(v, bareIsSec) {
  const s = String(v || "").trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return bareIsSec ? Math.round(parseFloat(s) * 1000) : 0;
  let ms = 0, m;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  const U = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  while ((m = re.exec(s))) ms += parseFloat(m[1]) * U[m[2]];
  return Math.round(ms);
}
// کلیدی که سهمیه‌اش تمام شده (یا خراب است) مدتی کنار گذاشته می‌شود تا درخواست‌ها معطل آن نشوند
const coolDown = (k, status, h, text) => {
  const now = Date.now();
  if (status === 401 || status === 403) { setCool(k, now + 3600000); return; }
  if (status === 402) { setCool(k, now + 3 * 3600000); return; }
  if (!(status === 429 || status === 402 || status === 500 || status === 502 || status === 503 || status === 504)) return;
  const n = (strikes.get(k) || 0) + 1;
  strikes.set(k, n);
  const t = String(text || "");
  let ms = h && h.get ? parseDur(h.get("retry-after"), true) : 0;
  if (!ms) { const m = /retry(?:Delay"?\s*:\s*"?| in )\s*([\d.]+)s/i.exec(t); if (m) ms = Math.round(parseFloat(m[1]) * 1000); }
  if (!ms) ms = Math.min(60000 * Math.pow(2, n - 1), 30 * 60000);      // ۱، ۲، ۴ … دقیقه (حداکثر ۳۰)
  if (/per ?day|daily/i.test(t)) ms = Math.max(ms, 2 * 3600000);        // سهمیه‌ی روزانه تمام شده
  setCool(k, now + Math.min(Math.max(ms, 3000), 6 * 3600000));
};
const coolOk = (k) => { strikes.delete(k); };
function whyFa(status, raw) {
  const t = String(raw || "");
  if (status === 429) {
    const m = /retry(?:Delay"?\s*:\s*"?| in )\s*([\d.]+)s/i.exec(t);
    return "سهمیه پر است" + (/per ?day|daily/i.test(t) ? " (روزانه)" : /per ?minute/i.test(t) ? " (دقیقه‌ای)" : "") + (m ? " • تا " + Math.ceil(parseFloat(m[1])) + " ثانیه دیگر" : "");
  }
  if (status === 503) return "سرویس شلوغ است";
  if (status === 402) return "نیاز به پلن پولی";
  if (status === 401) return "کلید غیرفعال یا حذف شده";
  if (status === 403) return /free tier/i.test(t) ? "این پروژه سطح رایگان ندارد" : "مسدود (منطقه یا کلید)";
  return "";
}
function errMsg(o) {
  if (!o) return "";
  if (Array.isArray(o)) return errMsg(o[0]);
  if (typeof o.error === "string") return o.error;
  if (o.error && (o.error.message || o.error.code)) return String(o.error.message || o.error.code);
  return String(o.message || o.detail || "");
}
// اگر سرویس در هدرها بگوید سهمیه‌ی باقی‌مانده ته کشیده، کلید را همین الان کنار می‌گذاریم (قبل از اینکه خطا بدهد)
function earlyCool(k, h, low) {
  try {
    let rem = Infinity, reset = "";
    h.forEach((v, n) => {
      const l = n.toLowerCase();
      if (/ratelimit.*remaining/.test(l)) { const x = parseFloat(v); if (!isNaN(x)) rem = Math.min(rem, x); }
      else if (/ratelimit.*reset/.test(l) && !reset) reset = v;
    });
    if (rem > low) return;   // هدر نبود (Infinity) یا هنوز سهمیه هست
    let ms = parseDur(reset, true);
    const r = parseFloat(reset);
    if (r > 1e12) ms = r - Date.now(); else if (r > 1e9) ms = r * 1000 - Date.now();
    cool.set(k, Date.now() + Math.min(Math.max(ms || 60000, 5000), 3600000));
  } catch (e) { /* بی‌خیال */ }
}
const keysOf = (env, p) => String(env[p.env] || "").split(/[\s,;،]+/).map((s) => s.trim()).filter(Boolean);
function interleave(lists) {
  const o = [];
  const max = lists.reduce((m, l) => Math.max(m, l.length), 0);
  for (let i = 0; i < max; i++) for (const l of lists) if (i < l.length) o.push(l[i]);
  return o;
}
const passthrough = (r, extra) => new Response(r.body, { status: 200, headers: { "content-type": r.headers.get("content-type") || "application/json", ...(extra || {}) } });
// سرویس دلخواه (هر API سازگار با OpenAI): با متغیرهای CUSTOM_BASE و CUSTOM_KEY و CUSTOM_MODEL فعال می‌شود
const provs = (env) => env.CUSTOM_BASE
  ? [...CHAIN, { name: "custom", base: String(env.CUSTOM_BASE).replace(/\/+$/, ""), env: "CUSTOM_KEY", model: env.CUSTOM_MODEL || "gpt-4o-mini", vision: env.CUSTOM_VISION || null, maxImg: 8 }]
  : CHAIN;
const shuffle = (a) => a.map((x) => [Math.random(), x]).sort((p, q) => p[0] - q[0]).map((p) => p[1]);

// فهرست مدل‌های هر سرویس (نیم‌ساعت در حافظه) تا اگر مدلی بازنشسته شد، خودکار مدل زنده انتخاب شود
const modelCache = new Map();
async function listModels(p, k) {
  const c = modelCache.get(p.name);
  if (c && Date.now() - c.at < 30 * 60 * 1000) return c.ids;
  try {
    const r = await fetch(p.base + "/models", { headers: { authorization: "Bearer " + k } });
    if (!r.ok) return c ? c.ids : [];
    const j = await r.json();
    const ids = (j.data || []).map((x) => String(x.id || "").replace(/^models\//, "")).filter(Boolean);
    if (ids.length) modelCache.set(p.name, { at: Date.now(), ids });
    return ids;
  } catch (e) { return c ? c.ids : []; }
}
const PREFER = {
  groq: ["openai/gpt-oss-20b"],
  gemini: ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-flash-lite-latest", "gemini-flash-latest", "gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-2.0-flash"],
};
const BAD = /whisper|guard|tts|embed|moderation|orpheus|playai|speech|transcri|rerank|ocr|safeguard|image|audio|veo|imagen|lyria|live|robotics|computer-use|toolcall|tool-call/i;
async function pickModel(env, p, k, hasImage, wanted, ctx) {
  if (p.name === "custom") return hasImage && p.vision ? p.vision : p.model;
  if (p.name === "groq" && !hasImage && !env.GROQ_MODEL) return p.model;   // همیشه openai/gpt-oss-20b
  const override = env[p.name.toUpperCase() + "_MODEL"];
  // مدل ثابت تصویر را نمی‌فهمد؛ برای Groq با عکس رد می‌شویم
  if (override && !(hasImage && p.name === "groq")) return override;
  // برای متن ساده منتظر لیست مدل‌ها نمی‌مانیم: لیست در پس‌زمینه تازه می‌شود و تا آن موقع مدل پیش‌فرض می‌رود
  const quick = !hasImage;
  let ids;
  if (quick) {
    const c = modelCache.get(p.name);
    if (!c || Date.now() - c.at > 30 * 60 * 1000) { if (ctx && ctx.waitUntil) ctx.waitUntil(listModels(p, k).catch(() => {})); }
    ids = c ? c.ids : [];
  } else {
    ids = await listModels(p, k);
  }
  if (!ids.length) return hasImage && p.vision ? p.vision : p.model;
  if (hasImage) {
    if (p.vision && ids.includes(p.vision)) return p.vision;
    const v = ids.find((id) => /scout|maverick|vision|llama-4|gemini|pixtral|mistral-(small|medium|large)/i.test(id) && !BAD.test(id));
    return v || p.vision || p.model;
  }
  for (const m of PREFER[p.name] || []) if (ids.includes(m)) return m;
  const alt = ids.find((id) => !BAD.test(id));
  return alt || p.model;
}

async function resolveRefs(env, dev, body) {
  for (const m of body.messages || []) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      const u = part && part.image_url && part.image_url.url;
      if (typeof u === "string" && u.startsWith("ref:")) {
        const id = u.slice(4);
        const rows = await env.DB.prepare("SELECT d FROM upl WHERE id=?1 ORDER BY i").bind(dev + ":" + id).all();
        const arr = (rows && rows.results) || [];
        if (!arr.length) return false;
        part.image_url.url = "data:image/jpeg;base64," + arr.map((r) => r.d).join("");
      }
    }
  }
  return true;
}

async function chat(req, env, until, dev, ctx) {
  let body;
  try { body = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  if (!(await resolveRefs(env, dev, body))) return err("عکس منقضی شده؛ دوباره ارسالش کن.", 410);
  const msgsStr = JSON.stringify(body.messages || []);
  const hasImage = msgsStr.includes('"image_url"');
  const nImg = hasImage ? msgsStr.split('"image_url"').length - 1 : 0;
  const cap = until ? 6000 : 3000;
  if (!body.max_tokens || body.max_tokens > cap) body.max_tokens = cap;
  const fast = req.headers.get("x-fast") === "1";
  const wantStream = body.stream === true;
  // «کند» با «خراب» فرق دارد: تلاش کند قطع نمی‌شود؛ اگر تا hedgeMs جواب نیامد، کلید بعدی هم موازی شروع می‌شود و هر کدام زودتر جواب داد برنده است
  const hedgeMs = num(env.CHAT_HEDGE_MS, 6000);
  const hardMs = num(env.CHAT_HARD_MS, wantStream ? 40000 : 90000);   // سقف انتظار برای هر تلاش
  const budget = num(env.CHAT_BUDGET_MS, hardMs + 3000);             // سقف کل
  const maxPar = num(env.CHAT_PARALLEL, 3);
  const low = num(env.KEY_LOW, 1);                                   // اگر سهمیه‌ی باقی‌مانده ≤ این عدد بود کلید کنار می‌رود
  const t0 = Date.now();

  // اولویت: Gemini اول، بعد Groq (با CHAT_TIER1 می‌شود ترتیب یا ترکیب را عوض کرد)
  const usable = (p) => !(hasImage && !p.vision) && !(nImg > (p.maxImg || 99));
  const PROVS = provs(env);
  const byName = (n) => PROVS.find((p) => p.name === n);
  const first = String(env.CHAT_TIER1 || "gemini").split(/[\s,;]+/).map((x) => byName(x.trim())).filter(Boolean);
  const rest = PROVS.filter((p) => !first.includes(p));
  const pool = (p) => (usable(p) ? shuffle(keysOf(env, p)).map((k) => ({ p, k })) : []);
  const all = [...interleave(first.map(pool)), ...rest.flatMap(pool)];
  if (!all.length) return err("سرور هنوز کلید هوش مصنوعی ندارد (مدیر باید GEMINI_KEY یا GROQ_KEY را بگذارد).", 503);
  let list = all.filter((a) => !isCool(a.k) && !isProvCool(a.p.name));
  // اگر همه در استراحت‌اند، به‌جای خطا آن‌هایی را امتحان کن که زودتر آزاد می‌شوند
  if (!list.length) list = [...all].sort((x, y) => (cool.get(x.k) || 0) - (cool.get(y.k) || 0)).slice(0, 4);
  const tries = list.slice(0, num(env.CHAT_MAX_TRIES, 16));

  let idx = 0, nid = 0, bad400 = 0, badText = "", winner = null, winInfo = null, groqBlocked = false;
  const perProv = num(env.CHAT_PER_PROV, 4), launched = {};   // حداکثر تعداد کلید از یک سرویس در هر درخواست (بعدش نوبت سرویس بعدی است)
  const log = [], skip = new Set(), running = new Map();

  // یک تلاش کامل با یک کلید؛ همیشه یک شیء برمی‌گرداند (هیچ‌وقت throw نمی‌کند)
  const runAttempt = async ({ p, k }, ac) => {
    try {
      const b = { ...body };
      const want = b.model;
      b.model = await pickModel(env, p, k, hasImage, want, ctx);
      // پیش‌فرض Gemini همان مدلی است که روی کلیدها تست شده (gemini-3.5-flash-lite). مدل قوی‌تر فقط اگر خودت بخواهی: متغیر GEMINI_BEST
      if (p.name === "gemini" && !hasImage && !fast && !env.GEMINI_MODEL && env.GEMINI_BEST && !isDead(env.GEMINI_BEST)) b.model = env.GEMINI_BEST;
      delete b.reasoning_effort;
      // مدل‌های gpt-oss روی Groq پیش‌فرض زیاد «فکر» می‌کنند؛ برای چت ساده کوتاهش می‌کنیم (اگر نپذیرفت، بدونش دوباره می‌فرستیم)
      if (p.name === "groq" && !hasImage && /gpt-oss/.test(b.model)) b.reasoning_effort = "low";
      // Gemini پیش‌فرض «فکر کردن» طولانی دارد؛ برای متن ساده کوتاهش می‌کنیم (اگر مدل نپذیرفت، بدونش دوباره می‌فرستیم)
      if (p.name === "gemini" && !hasImage && !env.GEMINI_NO_LOW) b.reasoning_effort = "low";
      const send = async (model) => {
        const tm = setTimeout(() => ac.abort(), hardMs);   // فقط تا رسیدن هدرها؛ بعدش استریم قطع نمی‌شود
        try {
          return await fetch(p.base + "/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + k },
            body: JSON.stringify(model ? { ...b, model } : b),
            signal: ac.signal,
          });
        } finally { clearTimeout(tm); }
      };
      let r = await send();
      if (r.status === 400 && (p.name === "gemini" || p.name === "groq") && b.reasoning_effort) { delete b.reasoning_effort; r = await send(); }
      if ((r.status === 404 || r.status === 503 || r.status === 429) && p.name === "gemini" && !env.GEMINI_MODEL) {
        // مدل برای این اکانت در دسترس نیست یا سهمیه‌ی/ظرفیت همین مدل پر است (سهمیه‌ی هر مدل جداست): مدل جایگزین را با همین کلید امتحان کن
        if (r.status === 404) deadModels.set(b.model, Date.now() + 3600000);
        let tried = 0;
        for (const alt of PREFER.gemini) {
          if (alt === b.model || isDead(alt)) continue;
          if (tried++ >= 2) break;
          try {
            const r2 = await send(alt);
            if (r2.ok) {
              if (r.status === 404) modelCache.set("gemini", { at: Date.now(), ids: [alt] });
              return { r: r2, model: alt };
            }
            if (r2.status === 404) deadModels.set(alt, Date.now() + 3600000);
          } catch (e) { if (ac.signal.aborted) throw e; }
        }
      }
      if (r.ok) return { r, model: b.model };
      let txt = "";
      try { txt = await r.clone().text(); } catch (e) { /* بدون جزئیات */ }
      return { status: r.status, headers: r.headers, txt };
    } catch (e) {
      return { err: e && e.name === "AbortError" ? "مهلت" : "شبکه" };
    }
  };
  const launch = () => {
    while (idx < tries.length) {
      const a = tries[idx++];
      if (skip.has(a.p.name) || (launched[a.p.name] || 0) >= perProv) continue;
      launched[a.p.name] = (launched[a.p.name] || 0) + 1;
      const id = nid++, ac = new AbortController();
      running.set(id, { a, ac, pr: runAttempt(a, ac).then((res) => ({ id, a, res })) });
      return true;
    }
    return false;
  };
  // سرویس را فقط وقتی کنار می‌گذاریم که جایگزینی برای امتحان کردن داشته باشیم؛ وگرنه کلیدهای بعدی‌اش را هم امتحان می‌کنیم
  const hasAlt = (name) => tries.slice(idx).some((t) => t.p.name !== name && !skip.has(t.p.name)) || [...running.values()].some((x) => x.a.p.name !== name);
  const sideline = (name, ms) => { if (hasAlt(name)) { skip.add(name); provCool.set(name, Date.now() + ms); } };

  launch();
  while (running.size) {
    const left = budget - (Date.now() - t0);
    if (left <= 0) { log.push("مهلت کل"); break; }
    let ht;
    const tick = new Promise((res) => { ht = setTimeout(() => res({ tick: true }), Math.min(hedgeMs, left)); });
    const ev = await Promise.race([...[...running.values()].map((x) => x.pr), tick]);
    clearTimeout(ht);
    if (ev.tick) { if (running.size < maxPar) launch(); continue; }
    running.delete(ev.id);
    const { a, res } = ev;
    if (res.r) { coolOk(a.k); earlyCool(a.k, res.r.headers, low); winner = res.r; winInfo = { "x-ai-provider": a.p.name, "x-ai-model": String(res.model || ""), "x-ai-ms": String(Date.now() - t0) }; break; }
    if (a.p.name === "groq" && (res.err || res.status === 403)) groqBlocked = true;   // Groq از مسیر فعلی اینترنت در دسترس نیست
    if (res.err) {
      log.push(a.p.name + ":" + res.err);
      sideline(a.p.name, 45000);
    } else {
      let why = "";
      try { why = errMsg(JSON.parse(res.txt)); } catch { why = res.txt; }
      why = String(why).replace(/\s+/g, " ").slice(0, 70);
      log.push(a.p.name + ":" + res.status + (why ? " [" + why + "]" : ""));
      coolDown(a.k, res.status, res.headers, res.txt);
      if (res.status === 402) { skip.add(a.p.name); provCool.set(a.p.name, Date.now() + num(env.PROV_402_MS, 600000)); }   // مشکل پلن/صورتحساب: کلیدهای دیگرش را الان امتحان نکن
      else if (res.status === 403 || res.status === 404) { skip.add(a.p.name); provCool.set(a.p.name, Date.now() + 300000); }     // مسدودی منطقه‌ای یا مدل ناموجود
      if (res.status === 400 || res.status === 422) {
        // ممکن است فقط همین سرویس پارامتر را نپذیرفته باشد؛ اگر دو سرویس مختلف رد کردند یعنی خود درخواست ایراد دارد
        bad400++; badText = res.txt; skip.add(a.p.name);
        if (bad400 >= 2) break;
      }
    }
    // سهمیه‌ی این کلید تمام شد (۴۲۹) یا سرویس شلوغ بود (۵xx): قبل از رفتن سراغ کلید بعدی چند ثانیه صبر کن (KEY_SWITCH_MS، پیش‌فرض ۴ ثانیه)
    if (!res.r && running.size === 0 && idx < tries.length && ((res.status === 429 && !/per ?day|daily|quota/i.test(String(res.txt || ""))) || res.status >= 500)) {
      const wait = Math.min(num(env.KEY_SWITCH_MS, 4000), Math.max(0, budget - (Date.now() - t0) - 1500));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    if (running.size < maxPar) launch();
  }
  // بازنده‌ها را قطع کن (و اگر پاسخ داده بودند بدنه‌شان را دور بریز)
  for (const x of running.values()) {
    x.ac.abort();
    x.pr.then((v) => { if (v.res && v.res.r && v.res.r.body) v.res.r.body.cancel().catch(() => {}); });
  }
  running.clear();
  if (winner) return passthrough(winner, winInfo);

  // آخرین پناه: هوش مصنوعی خود کلودفلر (بدون کلید، بدون محدودیت منطقه؛ فقط متن)
  if (env.AI && env.CF_FALLBACK === "1" && !hasImage && bad400 < 2) {
    try {
      const msgs = (body.messages || []).map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.filter((x) => x && x.type === "text").map((x) => x.text).join("\n") : "" }));
      const r = await env.AI.run(env.CF_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: msgs, max_tokens: Math.min(body.max_tokens || 1024, 2048) });
      const text = (r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "";
      if (text) {
        if (body.stream) {
          const chunk = "data: " + JSON.stringify({ choices: [{ delta: { content: text } }] }) + "\n\ndata: [DONE]\n\n";
          return new Response(new TextEncoder().encode(chunk), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return out({ choices: [{ message: { role: "assistant", content: text } }] });
      }
    } catch (e) { log.push("cf:" + String((e && e.message) || e).slice(0, 40)); }
  }
  if (bad400 >= 2 && badText) return new Response(badText, { status: 400, headers: J });
  const dbg = env.DEBUG === "1" && log.length ? " (" + log.join("، ") + ")" : "";
  if (groqBlocked) return err("سرویس پشتیبان از مسیر اینترنت فعلی در دسترس نیست. لطفاً فیلترشکن را روشن کنید و دوباره بفرستید." + dbg, 503);
  return err("الان درخواست‌ها زیاد است؛ چند ثانیه بعد دوباره امتحان کن." + dbg, 503);
}

async function parseForm(buf, ct) {
  try {
    const fd = await new Response(buf, { headers: { "content-type": ct } }).formData();
    const file = fd.get("file");
    return { file: file && typeof file !== "string" ? file : null, lang: String(fd.get("language") || ""), fmt: String(fd.get("response_format") || "json"), ref: String(fd.get("ref") || ""), mime: String(fd.get("mime") || "") };
  } catch (e) { return { file: null, lang: "", fmt: "json" }; }
}

const LANG_NAMES = { fa: "Persian (Farsi)", en: "English", ar: "Arabic", tr: "Turkish", de: "German", fr: "French", es: "Spanish", it: "Italian", ru: "Russian", zh: "Chinese", ja: "Japanese", ko: "Korean" };

async function geminiStt(env, form, why) {
  const keys = shuffle(String(env.GEMINI_KEY || "").split(/[\s,;،]+/).map((x) => x.trim()).filter(Boolean));
  if (!keys.length || !form.file) return null;
  const bytes = new Uint8Array(await form.file.arrayBuffer());
  let bin = ""; for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  const b64 = btoa(bin);
  const mime = (form.file.type && form.file.type.startsWith("audio/") ? form.file.type : "audio/mpeg").replace("audio/mp3", "audio/mpeg");
  const ln = LANG_NAMES[form.lang] || "";
  const prompt = "You are a speech-to-text engine for a voice assistant app. The user is speaking" + (ln ? " in " + ln : "") +
    " in casual everyday conversation (short sentences such as greetings, questions, requests). Transcribe exactly what was said, with correct spelling and natural punctuation, in the original language. " +
    "Do NOT answer, translate or explain. Output ONLY the transcript. If there is no clear speech, output nothing.";
  const t0 = Date.now();
  for (const k of keys.slice(0, 2)) {
    for (const model of [env.GEMINI_STT_MODEL || "gemini-flash-lite-latest", "gemini-flash-latest"]) {
      if (Date.now() - t0 > 9000) { if (why) why.push("gemini:وقت-تمام"); return null; }
      try {
        const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
          method: "POST", headers: { "x-goog-api-key": k, "content-type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: b64 } }] }], generationConfig: { temperature: 0 } }),
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) { if (why) why.push("gemini:" + r.status); continue; }
        const j = await r.json();
        const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
        return parts.map((x) => x.text || "").join("").trim();
      } catch (e) { if (why) why.push("gemini:" + (e && e.name === "TimeoutError" ? "مهلت" : "شبکه")); continue; }
    }
  }
  if (why && !why.length) why.push("gemini:بدون-کلید-یا-فایل");
  return null;
}

async function cfStt(env, form, why) {
  if (!env.AI || env.CF_FALLBACK !== "1" || !form.file) return null;
  try {
    const bytes = new Uint8Array(await form.file.arrayBuffer());
    let bin = ""; for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    const o = { audio: btoa(bin) };
    if (form.lang) o.language = form.lang;
    const r = await Promise.race([env.AI.run(env.CF_STT_MODEL || "@cf/openai/whisper-large-v3-turbo", o), new Promise((_, rej) => setTimeout(() => rej(new Error("t")), 12000))]);
    const t = r && typeof r.text === "string" ? r.text.trim() : null;
    if (t === null && why) why.push("cf:بدون-متن");
    return t;
  } catch (e) { if (why) why.push("cf:" + String(e && e.message || e).slice(0, 40)); return null; }
}

async function groqStt(env, buf, ct, why) {
  const keys = String(env.GROQ_KEY || "").split(/[\s,;،]+/).map((s) => s.trim()).filter(Boolean);
  for (const k of shuffle(keys).filter((x) => !isCool(x)).slice(0, 2)) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST", headers: { "content-type": ct, authorization: "Bearer " + k }, body: buf, signal: AbortSignal.timeout(6000),
      });
      if (r.ok || r.status === 400) return new Response(r.body, { status: r.status, headers: J });
      if (why) why.push("groq:" + r.status);
      coolDown(k, r.status);
    } catch (e) { if (why) why.push("groq:شبکه"); }
  }
  if (why && !keys.length) why.push("groq:بدون-کلید");
  return null;
}

async function stt(req, env, dev) {
  let ct = req.headers.get("content-type") || "";
  let buf = await req.arrayBuffer();
  let form = await parseForm(buf, ct);
  if (!form.file && form.ref) {
    // صدا تکه‌تکه با /v1/up آپلود شده؛ از D1 سر هم می‌کنیم
    const rows = await env.DB.prepare("SELECT d FROM upl WHERE id=?1 ORDER BY i").bind(dev + ":" + form.ref).all();
    const arr = (rows && rows.results) || [];
    if (!arr.length) return err("صدا ناقص رسید؛ دوباره بگو.", 410);
    const bin = atob(arr.map((r) => r.d).join(""));
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const mime = form.mime || "audio/mpeg";
    const fd = new FormData();
    fd.set("file", new File([u8], mime.includes("wav") ? "voice.wav" : "voice.mp3", { type: mime }));
    fd.set("model", "whisper-large-v3-turbo");
    fd.set("response_format", form.fmt || "json");
    fd.set("temperature", "0");
    if (form.lang) fd.set("language", form.lang);
    const rs = new Response(fd);
    ct = rs.headers.get("content-type");
    buf = await rs.arrayBuffer();
    form = await parseForm(buf, ct);
  }
  const timed = form.fmt === "verbose_json";
  const why = [];
  if (!form.file) why.push("فایل-صدا-نرسید");
  // برای فارسی (و جمله‌های کوتاه) Gemini دقیق‌تر از Whisper است؛ زمان‌بندی خط‌به‌خط فقط با Groq ممکن است
  if (!timed && form.lang === "fa") {
    const cfP = cfStt(env, form, why);
    const text = await geminiStt(env, form, why);
    if (text !== null) return out({ text });
    const g = await groqStt(env, buf, ct, why);
    if (g) return g;
    const c = await cfP;
    if (c !== null) return out({ text: c });
  } else {
    const g = await groqStt(env, buf, ct, why);
    if (g) return g;
    if (!timed) {
      const text = await geminiStt(env, form, why);
      if (text !== null) return out({ text });
    }
  }
  if (!timed && form.lang !== "fa") {
    const c = await cfStt(env, form, why);
    if (c !== null) return out({ text: c });
  }
  return err("تشخیص گفتار جواب نداد (" + why.slice(0, 6).join("، ") + ")", 503);
}

// ───────── صدا ─────────
const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_VER = "143.0.3650.75";
const EDGE_VOICES = {
  fa: ["fa-IR-DilaraNeural", "fa-IR-FaridNeural"], en: ["en-US-JennyNeural", "en-US-GuyNeural"],
  ar: ["ar-SA-ZariyahNeural", "ar-SA-HamedNeural"], tr: ["tr-TR-EmelNeural", "tr-TR-AhmetNeural"],
  de: ["de-DE-KatjaNeural", "de-DE-ConradNeural"], fr: ["fr-FR-DeniseNeural", "fr-FR-HenriNeural"],
  es: ["es-ES-ElviraNeural", "es-ES-AlvaroNeural"], it: ["it-IT-ElsaNeural", "it-IT-DiegoNeural"],
  ru: ["ru-RU-SvetlanaNeural", "ru-RU-DmitryNeural"], zh: ["zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural"],
  ja: ["ja-JP-NanamiNeural", "ja-JP-KeitaNeural"], ko: ["ko-KR-SunHiNeural", "ko-KR-InJoonNeural"],
};
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
const rid = () => crypto.randomUUID().replace(/-/g, "");
const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

// توکن Sec-MS-GEC نسخهٔ ۲ (مایکروسافت فرمت قدیمی SHA-256 را رد می‌کند)
const gecV2 = (() => {
const TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const INIT = [0x6A09E667,0xBB67AE85,0x3C6EF372,0xA54FF53A,0x510E527F,0x9B05688C,0x1F83D9AB,0x5BE0CD19];
const STATE = [0xFD9FBEA2,0x91243CE7,0xBE499094,0xCD2E1E0A,0x6C006F49,0x04BD35AB,0xFEB0A7E4,0x03EFFBD2];
const SCHED = [0xEB24BF9E,0x1558691F,0xA0C09EE2,0x0CFA32BA,0xA622EE8C,0xD1DD9491,0xC0DD25A0,0xF9E70AB6,0xF0C31573,0x7058CE4E,0x7188E606,0x00E5AB33,0xD258B060,0x72766564];
const K = [0x428A2F98,0x71374491,0xB5C0FBCF,0xE9B5DBA5,0x3956C25B,0x59F111F1,0x923F82A4,0xAB1C5ED5,0xD807AA98,0x12835B01,0x243185BE,0x550C7DC3,0x72BE5D74,0x80DEB1FE,0x9BDC06A7,0xC19BF174,0xE49B69C1,0xEFBE4786,0x0FC19DC6,0x240CA1CC,0x2DE92C6F,0x4A7484AA,0x5CB0A9DC,0x76F988DA,0x983E5152,0xA831C66D,0xB00327C8,0xBF597FC7,0xC6E00BF3,0xD5A79147,0x06CA6351,0x14292967,0x27B70A85,0x2E1B2138,0x4D2C6DFC,0x53380D13,0x650A7354,0x766A0ABB,0x81C2C92E,0x92722C85,0xA2BFE8A1,0xA81A664B,0xC24B8B70,0xC76C51A3,0xD192E819,0xD6990624,0xF40E3585,0x106AA070,0x19A4C116,0x1E376C08,0x2748774C,0x34B0BCB5,0x391C0CB3,0x4ED8AA4A,0x5B9CCA4F,0x682E6FF3,0x748F82EE,0x78A5636F,0x84C87814,0x8CC70208,0x90BEFFFA,0xA4506CEB,0xBEF9A3F7,0xC67178F2];
const ADJ = 0xC9DC06A7, S0ADJ = 0x059C0B80, S1ADJ = 0x000B92C0;
const KB = K.slice(); KB[14] = ADJ;
const CS = [[0xE82E91B1,0xB32700D0],[0x44DE24C6,0x88DFF51D],[0x3BEB65BC,0x29514038],[0xC89C5933,0xB328CBDF],[0x8D1EC211,0xD405B4D5],[0x314EF5D5,0x26E55F3C],[0xE92491B1,0x607801C6],[0xF0A5B9D5,0x82B2C1FB],[0x06064CF3,0xFA51A3DA],[0xDA79FA60,0x207CC464],[0xBED20560,0x3C3C74F3],[0x89F9C9F8,0xD2D14B61],[0x35FA38C6,0xBB04A2C1],[0xCB49E3C6,0xC5626167]];
const mul = Math.imul;
const ror = (v, n) => ((v >>> n) | (v << (32 - n))) >>> 0;
const rol16 = (v) => ((v << 16) | (v >>> 16)) >>> 0;
const sg0 = (v) => ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0;
const sg1 = (v) => ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0;
function rounds(st, w, first) {
  let [a, b, c, d, e, f, g, h] = st;
  const kk = first === 14 ? KB : K;
  for (let i = first; i < 64; i++) {
    const t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + (g ^ (e & (f ^ g))) + kk[i] + w[i]) >>> 0;
    const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) | (c & (a | b)))) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}
function expand(w, first) {
  for (let i = first; i < 64; i++) w.push((sg1(w[i - 2]) + w[i - 7] + sg0(w[i - 15]) + w[i - 16]) >>> 0);
}
function shaInit(d7) {
  const w = new Array(14).fill(0);
  w.push(((d7[0] << 16) | (d7[1] << 8) | d7[2]) >>> 0);
  w.push(((d7[3] * 16777216) + (d7[4] << 16) + (d7[5] << 8) + d7[6]) >>> 0);
  for (let i = 16; i < 30; i++) {
    let v = SCHED[i - 16];
    if (i - 2 >= 14) v += i === 16 ? ((sg1(w[i - 2]) ^ S1ADJ) >>> 0) : sg1(w[i - 2]);
    if (i - 7 >= 14) v += w[i - 7];
    if (i - 15 >= 14) v += i === 29 ? ((sg0(w[i - 15]) ^ S0ADJ) >>> 0) : sg0(w[i - 15]);
    w.push(v >>> 0);
  }
  w.push((sg1(w[28]) + w[23] + sg0(w[15]) + w[14] + ADJ - K[14]) >>> 0);
  expand(w, 31);
  const wk = rounds(STATE, w, 14);
  return wk.map((x, i) => (x + INIT[i]) >>> 0);
}
function shaDigest(data) {
  const length = 57 + data.length;
  const rest = data.slice(7);
  const padLen = (((55 - length) % 64) + 64) % 64;
  const p = new Uint8Array(rest.length + 1 + padLen + 8);
  p.set(rest); p[rest.length] = 0x80;
  new DataView(p.buffer).setBigUint64(p.length - 8, BigInt(length * 8));
  let st = shaInit(data.slice(0, 7));
  const dv = new DataView(p.buffer);
  for (let o = 0; o < p.length; o += 64) {
    const w = []; for (let i = 0; i < 16; i++) w.push(dv.getUint32(o + i * 4));
    expand(w, 16);
    const wk = rounds(st, w, 0);
    st = st.map((x, i) => (x + wk[i]) >>> 0);
  }
  const out = new Uint8Array(32); const od = new DataView(out.buffer);
  st.forEach((x, i) => od.setUint32(i * 4, x));
  return out;
}
function cs64(data, digest) {
  const dv = new DataView(digest.buffer, digest.byteOffset);
  const ka = (dv.getUint32(0, true) | 1) >>> 0, kb = (dv.getUint32(4, true) | 1) >>> 0;
  const f = [mul(ka, 0x82893933) >>> 0, mul(kb, 0x82893933) >>> 0];
  const terms = [], offs = [];
  CS.forEach(([c, o], i) => { terms.push(mul(c, f[i % 2]) >>> 0); offs.push(o); });
  const raw = new Uint8Array(1 + data.length); raw.set(data, 1);
  let n = Math.ceil(raw.length / 4); if (n % 2) n++;
  const pad = new Uint8Array(n * 4); pad.set(raw);
  const pv = new DataView(pad.buffer);
  for (let i = 0; i < n; i++) {
    const w = pv.getUint32(i * 4, true);
    let t = mul(w, i % 2 === 0 ? ka : kb) >>> 0;
    let o = mul(rol16(w), i % 2 === 0 ? 0xEF0569FB : 0xC31713DB) >>> 0;
    if (i === 0) { t = (t + mul(0xF2F90B1A, f[0])) >>> 0; o = (o + 0x0B1A0000) >>> 0; }
    terms.push(t); offs.push(o);
  }
  let swapAcc = 0, swapLast = 0, state = 0, acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i], y = terms[i + 1];
    let t = rol16((offs[i] + x) >>> 0);
    let q = mul(t, 0x76F50F34) >>> 0;
    swapAcc = (swapAcc + ((mul(rol16(q), 0xC3EFEA97) + q) >>> 0)) >>> 0;
    t = rol16((offs[i + 1] + y) >>> 0);
    q = mul(t, 0x1881CE3C) >>> 0;
    swapLast = (mul(rol16(q), 0x35BD1EC9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;
    state = (mul(state, ka) + x) >>> 0;
    state = mul(rol16(state), 0xCF98B111) >>> 0;
    state = mul(rol16(state), 0x87085B9F) >>> 0;
    state = mul(rol16(state), 0x12CEB96D) >>> 0;
    state = mul(rol16(state), 0x257E1D83) >>> 0;
    acc = (acc + state) >>> 0;
    t = (mul(state, kb) + y) >>> 0;
    t = mul(rol16(t), 0xA27416F5) >>> 0;
    t = mul(rol16(t), 0xD38396FF) >>> 0;
    state = mul(rol16(mul(rol16(t), 0x7C932B89) >>> 0), 0xBFA49F69) >>> 0;
    acc = (acc + state) >>> 0;
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}
function gecV2(nowSec) {
  let secs = BigInt(Math.floor(nowSec)) + 11644473600n;
  secs -= secs % 300n;
  const data = new TextEncoder().encode((secs * 10000000n).toString() + TOKEN);
  const digest = shaDigest(data);
  const [a, b] = cs64(data, digest);
  const le = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
  return le(a) + le(b) + "-" + [...digest].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

  return gecV2;
})();

// صداها: روی دو صدای Edge (زن/مرد) با تغییر زیر‌وبمی و سرعت ساخته می‌شوند؛ در Gemini هم صدای جدا و لحن مخصوص دارند
const VOICES = {
  nova: { m: 0, rate: 4, pitch: 0, gv: "Kore", gs: "شاد و گرم" },
  shimmer: { m: 0, rate: -10, pitch: -1, gv: "Aoede", gs: "آرام و نرم" },
  alloy: { m: 0, rate: 0, pitch: 0, gv: "Zephyr", gs: "" },
  echo: { m: 1, rate: 0, pitch: 0, gv: "Charon", gs: "" },
  fable: { m: 1, rate: -10, pitch: -1, gv: "Fenrir", gs: "قصه‌گو و با احساس" },
  onyx: { m: 1, rate: -4, pitch: 0, fx: [0.9, 0.97], gv: "Orus", gs: "بم و باوقار" },
  kidg: { m: 0, rate: 0, pitch: 0, fx: [1.32, 1.08], gv: "Leda", gs: "دختربچه‌ی شاد و بامزه" },
  kidb: { m: 1, rate: 0, pitch: 0, fx: [1.22, 1.05], gv: "Puck", gs: "پسربچه‌ی شاد و بامزه" },
  elder: { m: 1, rate: 0, pitch: 0, fx: [0.82, 0.9], gv: "Gacrux", gs: "پیرمرد مهربان و آرام" },
  granny: { m: 0, rate: 0, pitch: 0, fx: [0.88, 0.92], gv: "Sulafat", gs: "مادربزرگ مهربان" },
  cheer: { m: 0, rate: 0, pitch: 0, fx: [1.08, 1.1], gv: "Puck", gs: "پرانرژی و خوشحال" },
};
const sgn = (n) => (n >= 0 ? "+" : "") + n;

async function edgeTts(text, lang, male, vp) {
  const v = (EDGE_VOICES[lang] || EDGE_VOICES.en)[male ? 1 : 0];
  const gec = gecV2(Date.now() / 1000);
  const major = EDGE_VER.split(".")[0];
  let resp = null;
  for (const pre of ["2-"]) {
    const url = "https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1" +
      `?TrustedClientToken=${EDGE_TOKEN}&ConnectionId=${rid()}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${pre}${EDGE_VER}`;
    resp = await fetch(url, {
      signal: AbortSignal.timeout(6000),
      headers: {
        Upgrade: "websocket", Pragma: "no-cache", "Cache-Control": "no-cache",
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`,
        Cookie: "muid=" + rid().toUpperCase() + ";",
      },
    });
    if (resp.webSocket) break;
  }
  const ws = resp.webSocket;
  if (!ws) throw new Error("Edge " + resp.status);
  ws.accept();
  try { ws.binaryType = "arraybuffer"; } catch {}
  return await new Promise((resolve, reject) => {
    const chunks = [];
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("Edge timeout")); }, 8000);
    const finish = () => {
      clearTimeout(timer);
      const size = chunks.reduce((a, c) => a + c.length, 0);
      if (size < 100) return reject(new Error("Edge empty"));
      const o = new Uint8Array(size); let off = 0;
      for (const c of chunks) { o.set(c, off); off += c.length; }
      resolve(o);
    };
    ws.addEventListener("message", (ev) => {
      const d = ev.data;
      if (typeof d === "string") {
        if (d.includes("Path:turn.end")) { try { ws.close(); } catch {} finish(); }
      } else {
        const u = new Uint8Array(d);
        if (u.length < 2) return;
        const hl = (u[0] << 8) | u[1];
        const head = new TextDecoder().decode(u.slice(2, 2 + hl));
        if (head.includes("Path:audio")) chunks.push(u.slice(2 + hl));
      }
    });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Edge ws error")); });
    const ts = new Date().toString().replace(/ GMT.*/, "") + " GMT+0000 (Coordinated Universal Time)";
    ws.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
      `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-96kbitrate-mono-mp3"}}}}\r\n`);
    ws.send(`X-RequestId:${rid()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n` +
      `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${v}'><prosody pitch='+0Hz' rate='${sgn(-4 + ((vp && vp.rate) || 0))}%' volume='+20%'>${xml(text)}</prosody></voice></speak>`);
  });
}

async function elevenTts(env, text, male) {
  const voice = male ? env.ELEVEN_VOICE_M || "JBFqnCBsd6RMkjVDRZzb" : env.ELEVEN_VOICE_F || "EXAVITQu4vr4xnSDxMaL";
  let lastErr = "ElevenLabs";
  for (const model of [env.ELEVEN_MODEL || "eleven_v3", "eleven_multilingual_v2"]) {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": env.ELEVEN_KEY, "content-type": "application/json" },
      body: JSON.stringify({ text, model_id: model }),
    });
    if (r.ok) return new Uint8Array(await r.arrayBuffer());
    lastErr = "ElevenLabs " + r.status;
    if (r.status === 401 || r.status === 402) break;
  }
  throw new Error(lastErr);
}

// صدای طبیعی‌تر فارسی با Gemini TTS (اگر GEMINI_KEY هست و سهمیه دارد؛ وگرنه خودکار می‌رود سراغ Edge)
function wavOf(pcm, sr) {
  const h = new ArrayBuffer(44), v = new DataView(h);
  const s = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  s(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); s(8, "WAVE"); s(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, pcm.length, true);
  const o = new Uint8Array(44 + pcm.length); o.set(new Uint8Array(h), 0); o.set(pcm, 44); return o;
}
async function geminiTts(env, text, male, vp) {
  const keys = shuffle(String(env.GEMINI_KEY || "").split(/[\s,;،]+/).map((s) => s.trim()).filter(Boolean)).filter((k) => !isCool("gtts:" + k)).slice(0, 2);
  if (!keys.length) throw new Error("Gemini TTS در استراحت");
  let last = "Gemini";
  for (const k of keys) {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + (env.GEMINI_TTS_MODEL || "gemini-2.5-flash-preview-tts") + ":generateContent", {
      signal: AbortSignal.timeout(8000), method: "POST", headers: { "x-goog-api-key": k, "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: (vp && vp.gs ? "با صدا و لحنِ «" + vp.gs + "» و با تلفظ و لهجه‌ی معیار فارسیِ ایران (تهرانی؛ نه تاجیکی و نه افغانی) روان و واضح بخوان: " : "با لحن گرم و طبیعی و با تلفظ و لهجه‌ی معیار فارسیِ ایران (تهرانی؛ نه تاجیکی و نه افغانی) روان و واضح بخوان: ") + text }] }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: vp && vp.gv && vp !== VOICES.nova && vp !== VOICES.echo ? vp.gv : male ? (env.GEMINI_VOICE_M || "Charon") : (env.GEMINI_VOICE_F || "Kore") } } } },
      }),
    });
    if (!r.ok) { coolDown("gtts:" + k, r.status); last = "Gemini " + r.status; continue; }
    const j = await r.json();
    const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    const p = parts.find((x) => x.inlineData || x.inline_data);
    const d = p && (p.inlineData || p.inline_data).data;
    if (d) return wavOf(b64ToBytes(d), 24000);
    last = "Gemini خالی";
  }
  throw new Error(last);
}

let edgeDownUntil = 0;
// پشتیبان سبک و کم‌حجم (mp3): صدای مترجم گوگل؛ وقتی Edge بسته است و Gemini (فایل WAV بزرگ) از شبکهٔ کاربر رد نمی‌شود
async function gtransTts(text, lang) {
  const parts = [];
  let rest = text.replace(/\s+/g, " ").trim();
  while (rest && parts.length < 4) {
    let cut = Math.min(180, rest.length);
    if (rest.length > 180) { const k = Math.max(rest.lastIndexOf(" ", 180), rest.lastIndexOf("،", 180), rest.lastIndexOf(".", 180)); if (k > 40) cut = k + 1; }
    parts.push(rest.slice(0, cut).trim()); rest = rest.slice(cut).trim();
  }
  const bufs = [];
  for (const q of parts) {
    const qs = "ie=UTF-8&q=" + encodeURIComponent(q) + "&tl=" + encodeURIComponent(lang) + "&total=1&idx=0&textlen=" + q.length + "&prev=input&ttsspeed=1";
    const urls = ["https://translate.google.com/translate_tts?client=tw-ob&" + qs, "https://translate.googleapis.com/translate_tts?client=gtx&" + qs];
    let ok = null, last = "";
    for (const u of urls) {
      try {
        const r = await fetch(u, {
          signal: AbortSignal.timeout(6000),
          headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile Safari/537.36", Accept: "audio/mpeg,*/*" },
        });
        if (r.ok) { ok = new Uint8Array(await r.arrayBuffer()); if (ok.length > 300) break; ok = null; last = "empty"; } else last = String(r.status);
      } catch (e) { last = String((e && e.message) || e); }
    }
    if (!ok) throw new Error("GTTS " + last);
    bufs.push(ok);
  }
  const size = bufs.reduce((a, c) => a + c.length, 0);
  if (size < 500) throw new Error("GTTS empty");
  const o = new Uint8Array(size); let off = 0;
  for (const c of bufs) { o.set(c, off); off += c.length; }
  return o;
}

async function tts(req, env, dev, until, L) {
  let b;
  try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const text = String(b.text || "").slice(0, until ? 1200 : 600).trim();
  if (!text) return err("متنی نیست.", 400);
  const vp = VOICES[b.voice] || null;
  const male = vp ? vp.m === 1 : ["onyx", "echo", "fable"].includes(b.voice);
  const lang = String(b.lang || "fa").slice(0, 2);
  const mon = monKey();
  const useEleven = !!(until && env.ELEVEN_KEY && L.elchars &&
    (lang !== "fa" || env.ELEVEN_FA === "1") &&
    (await getN(env, dev, mon, "elchars")) + text.length <= L.elchars);
  let src = "edge", audio, fails = [];
  if (useEleven) {
    try {
      audio = await elevenTts(env, text, male); src = "elevenlabs";
      await addN(env, dev, mon, "elchars", text.length);
    } catch (e) { fails.push(String(e.message || e)); }
  }
  if (!audio) {
    // Edge و Gemini را هم‌زمان (Gemini با کمی تأخیر) اجرا کن و اولین جواب را بردار؛ اگر Edge اخیراً خراب بود مستقیم برو سراغ Gemini
    const canGem = lang === "fa" && env.GEMINI_KEY && env.GEMINI_TTS !== "0";   // hq:true یعنی صدای باکیفیت‌تر (Gemini اول)
    const edgeDown = Date.now() < edgeDownUntil;
    const gemFirst = canGem && (env.TTS_FIRST === "gemini" || b.hq === true);   // فارسی: صدای طبیعی‌تر Gemini اول؛ اگر خطا داد یا دیر شد Edge جایگزین می‌شود
    let settled = false;
    const runs = [];
    let gemP = null;
    if (canGem) {
      gemP = new Promise((r) => setTimeout(r, gemFirst || edgeDown ? 0 : b.small ? 2800 : 1800)).then(() => { if (settled) throw new Error("skip"); return geminiTts(env, text, male, vp); }).then((a) => ({ a, s: "gemini" }));
      runs.push(gemP);
      gemP.catch((e) => { if (!(e && e.message === "skip")) fails.push("gemini:" + String((e && e.message) || e).slice(0, 60)); });
    }
    {
      const wait = gemFirst
        ? Promise.race([new Promise((r) => setTimeout(r, b.hq === true ? num(env.HQ_EDGE_DELAY_MS, 3500) : num(env.EDGE_DELAY_MS, 2500))), gemP.then(() => new Promise(() => {}), () => 0)])
        : edgeDown && canGem ? new Promise((r) => setTimeout(r, 1500)) : Promise.resolve();
      runs.push(wait.then(() => { if (settled) throw new Error("skip"); return edgeTts(text, lang, male, vp); }).then((a) => ({ a, s: "edge" }), (e) => { if (!(e && e.message === "skip")) { edgeDownUntil = Date.now() + 90 * 1000; fails.push("edge:" + String((e && e.message) || e).slice(0, 60)); } throw e; }));
    }
    if (env.GTTS !== "0") {
      runs.push(new Promise((r) => setTimeout(r, (b.small ? (edgeDown ? 0 : 1500) : edgeDown ? 2500 : 3500) + (gemFirst ? (b.hq === true ? 6000 : 1500) : 0))).then(() => { if (settled) throw new Error("skip"); return gtransTts(text, lang); }).then((a) => ({ a, s: "gtts" })));
    }
    try { const w = await Promise.any(runs); settled = true; audio = w.a; src = w.s; }
    catch (e) { settled = true; fails.push(((e && e.errors) || [e]).map((x) => String((x && x.message) || x)).join(" | ")); }
  }
  if (!audio) return err("ساخت صدا ممکن نشد (" + fails.join(" | ") + ")", 502);
  return new Response(audio, { headers: { "content-type": src === "gemini" ? "audio/wav" : "audio/mpeg", "x-voice-source": src, "x-voice-fx": src !== "gemini" && vp && vp.fx ? vp.fx.join(",") : "", "x-voice-fail": fails.join("|").replace(/[^\x20-\x7E]/g, "?").slice(0, 160), "access-control-expose-headers": "x-voice-source,x-voice-fail,x-voice-fx" } });
}

// ───────── چت صوتی زنده (Gemini Live؛ صدا به صدا، از طریق ورکر) ─────────
const LIVE_MODELS = ["gemini-2.5-flash-native-audio-preview-12-2025", "gemini-2.5-flash-native-audio-preview-09-2025", "gemini-live-2.5-flash-preview"];
const LIVE_LANG = { fa: "Persian (Farsi)", en: "English", ar: "Arabic", tr: "Turkish", de: "German", fr: "French", es: "Spanish", it: "Italian", ru: "Russian", zh: "Chinese", ja: "Japanese", ko: "Korean" };
function bytesB64(u) { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
const liveText = (d) => (typeof d === "string" ? d : new TextDecoder().decode(d));

async function liveUpstream(key, model, setup, why) {
  const r = await fetch("https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=" + encodeURIComponent(key), {
    headers: { Upgrade: "websocket" },
  });
  const t0 = Date.now();
  const ws = r.webSocket;
  if (!ws) { why.push(model + ":" + r.status); throw new Error("no ws"); }
  ws.accept();
  try { ws.binaryType = "arraybuffer"; } catch {}
  const q = [];
  let sink = null;
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => { why.push(model + ":silent " + (Date.now() - t0) + "ms"); reject(new Error("timeout")); }, 9000);
    ws.addEventListener("message", (ev) => {
      if (sink) return sink(ev);
      let j; try { j = JSON.parse(liveText(ev.data)); } catch (e) { clearTimeout(t); why.push(model + ":badmsg " + ((ev.data && ev.data.constructor && ev.data.constructor.name) || typeof ev.data)); reject(new Error("bad")); return; }
      if (j.setupComplete !== undefined) { clearTimeout(t); resolve(); }
      else { clearTimeout(t); why.push(model + ":msg " + liveText(ev.data).slice(0, 200)); reject(new Error("unexpected")); }
    });
    ws.addEventListener("close", (ev) => { clearTimeout(t); why.push(model + ":" + ev.code + " " + String(ev.reason || "").slice(0, 80) + " @" + (Date.now() - t0) + "ms"); reject(new Error("closed")); });
    ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("error")); });
  });
  ws.send(JSON.stringify(setup));
  try { await ready; } catch (e) { try { ws.close(); } catch {} throw e; }
  return { ws, attach: (fn) => { sink = fn; } };
}

async function live(req, env, dev, url, ctx) {
  if ((req.headers.get("upgrade") || "").toLowerCase() !== "websocket") return err("این مسیر فقط برای اتصال زنده است.", 426);
  const g = await guard(env, req, dev, "live");
  if (g instanceof Response) return g;
  const keys = shuffle(String(env.GEMINI_KEY || "").split(/[\s,;،]+/).map((x) => x.trim()).filter(Boolean)).slice(0, 2);
  if (!keys.length) return err("کلید Gemini روی سرور تنظیم نشده است.", 503);
  const lang = String(url.searchParams.get("lang") || "fa").slice(0, 2);
  const male = url.searchParams.get("male") === "1";
  const voice = male ? env.LIVE_VOICE_M || "Charon" : env.LIVE_VOICE_F || "Kore";
  const sys = "You are Hooshyar, a warm, friendly voice assistant. Always speak and understand " + (LIVE_LANG[lang] || "Persian (Farsi)") +
    " unless the user clearly switches language. Keep answers short and natural: one to three spoken sentences, no lists, no markdown, no emoji. If you did not hear clearly, ask politely to repeat.";
  const models = [env.LIVE_MODEL, ...LIVE_MODELS].filter(Boolean);
  const why = [];
  let up = null;
  outer: for (const model of models) {
    for (const k of keys) {
      try {
        up = await liveUpstream(k, model, {
          setup: {
            model: "models/" + model,
            generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
            systemInstruction: { parts: [{ text: sys }] },
            inputAudioTranscription: {}, outputAudioTranscription: {},
          },
        }, why);
        break outer;
      } catch (e) { if (!why.length || !String(why[why.length - 1]).startsWith(model)) why.push(model + ":" + String(e.message || e)); }
    }
  }
  if (!up) {
    await addN(env, dev, dayKey(), "live", -1);
    return err("اتصال زنده برقرار نشد (" + why.slice(0, 4).join("، ").slice(0, 300) + ")", 502);
  }
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  try { server.binaryType = "arraybuffer"; } catch {}
  const maxMs = g.until ? 10 * 60000 : 2 * 60000;
  let done = false;
  let keepDone = () => {};
  try { ctx.waitUntil(new Promise((r) => { keepDone = () => r(true); })); } catch {}
  const end = (code, reason) => { if (done) return; done = true; keepDone(); try { up.ws.close(); } catch {} try { server.close(code, reason); } catch {} };
  const timer = setTimeout(() => { try { server.send(JSON.stringify({ t: "limit" })); } catch {} setTimeout(() => end(1000, "limit"), 300); }, maxMs);
  up.attach((ev) => { try {
    let j; try { j = JSON.parse(liveText(ev.data)); } catch { return; }
    const sc = j.serverContent;
    if (sc) {
      const parts = (sc.modelTurn && sc.modelTurn.parts) || [];
      for (const p of parts) { const d = p.inlineData || p.inline_data; if (d && d.data) { try { server.send('{"t":"a","d":"' + d.data + '"}'); } catch {} } }
      if (sc.inputTranscription && sc.inputTranscription.text) server.send(JSON.stringify({ t: "in", x: sc.inputTranscription.text }));
      if (sc.outputTranscription && sc.outputTranscription.text) server.send(JSON.stringify({ t: "out", x: sc.outputTranscription.text }));
      if (sc.interrupted) server.send(JSON.stringify({ t: "int" }));
      if (sc.turnComplete) server.send(JSON.stringify({ t: "turn" }));
    }
    if (j.goAway) { try { server.send(JSON.stringify({ t: "bye" })); } catch {} }
  } catch (e) { try { server.send(JSON.stringify({ t: "err", x: "relay: " + String((e && e.message) || e).slice(0, 80) })); } catch {} } });
  up.ws.addEventListener("close", (ev) => { clearTimeout(timer); try { server.send(JSON.stringify({ t: "err", x: "gemini " + ev.code + " " + String(ev.reason || "").slice(0, 120) })); } catch {} setTimeout(() => end(1000, "upstream"), 200); });
  up.ws.addEventListener("error", () => { clearTimeout(timer); try { server.send(JSON.stringify({ t: "err", x: "gemini error" })); } catch {} setTimeout(() => end(1011, "upstream error"), 200); });
  server.addEventListener("message", (ev) => {
    if (done) return;
    try {
      if (typeof ev.data === "string") {
        if (ev.data.startsWith("a:")) {
          const b = ev.data.slice(2);
          if (b.length > 0 && b.length < 90000 && b.indexOf('"') < 0 && b.indexOf("\\") < 0) up.ws.send('{"realtimeInput":{"audio":{"data":"' + b + '","mimeType":"audio/pcm;rate=16000"}}}');
          return;
        }
        if (ev.data.startsWith("v:")) {
          const b = ev.data.slice(2);
          if (b.length > 100 && b.length < 300000 && b.indexOf('"') < 0 && b.indexOf("\\") < 0) up.ws.send('{"realtimeInput":{"video":{"data":"' + b + '","mimeType":"image/jpeg"}}}');
          return;
        }
        let j = null; try { j = JSON.parse(ev.data); } catch {}
        if (j && j.text) up.ws.send(JSON.stringify({ realtimeInput: { text: String(j.text).slice(0, 500) } }));
        else if (ev.data === "end") up.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      } else {
        const u = new Uint8Array(ev.data);
        if (u.length && u.length < 65536) up.ws.send(JSON.stringify({ realtimeInput: { audio: { data: bytesB64(u), mimeType: "audio/pcm;rate=16000" } } }));
      }
    } catch {}
  });
  server.addEventListener("close", () => { clearTimeout(timer); end(1000, "bye"); });
  server.addEventListener("error", () => { clearTimeout(timer); end(1011, "err"); });
  server.send(JSON.stringify({ t: "ready", max: Math.round(maxMs / 1000) }));
  return new Response(null, { status: 101, webSocket: client });
}

// چت صوتی زنده به‌صورت «نوبتی» با درخواست HTTP معمولی (بدون WebSocket؛ از هر شبکه‌ای رد می‌شود)
async function liveTurn(req, env, dev, ctx) {
  const g = await guard(env, req, dev, "livet");
  if (g instanceof Response) return g;
  let body;
  try { body = await req.json(); } catch { await addN(env, dev, dayKey(), "livet", -1); return err("درخواست نامعتبر است.", 400); }
  const text = String(body.text || "").trim().slice(0, 600);
  const noaudio = !!body.noaudio;
  if (body.retry) await addN(env, dev, dayKey(), "livet", -1); // تکرار همان نوبت (بدون صدا) سهمیه نمی‌خورد
  let audio = String(body.audio || "");
  const rate = body.rate === 8000 ? 8000 : 16000;
  if (!text && body.ref && /^[a-f0-9]{16,40}$/.test(String(body.ref))) {
    const rows = await env.DB.prepare("SELECT d FROM upl WHERE id=?1 ORDER BY i").bind(dev + ":" + body.ref).all();
    audio = (rows.results || []).map((r) => r.d).join("");
  }
  if (!text && (audio.length < 2000 || audio.length > 2000000 || audio.indexOf('"') >= 0)) { await addN(env, dev, dayKey(), "livet", -1); return err("صدای ارسالی نامعتبر است.", 400); }
  const keys = shuffle(String(env.GEMINI_KEY || "").split(/[\s,;،]+/).map((x) => x.trim()).filter(Boolean)).slice(0, 2);
  if (!keys.length) return err("کلید Gemini روی سرور تنظیم نشده است.", 503);
  const lang = String(body.lang || "fa").slice(0, 2);
  const voice = body.male ? env.LIVE_VOICE_M || "Charon" : env.LIVE_VOICE_F || "Kore";
  let hist = "";
  if (Array.isArray(body.hist)) {
    hist = body.hist.slice(-8).map((h) => (h && h.u ? "User: " : "You: ") + String((h && h.x) || "").slice(0, 300)).join("\n");
  }
  const sys = "You are Hooshyar, a warm, friendly voice assistant. Always speak and understand " + (LIVE_LANG[lang] || "Persian (Farsi)") +
    " unless the user clearly switches language. Keep answers short and natural: one to three spoken sentences, no lists, no markdown, no emoji. If you did not hear clearly, ask politely to repeat." +
    (hist ? "\nThe conversation so far (for context only, do not repeat it):\n" + hist : "");
  const models = [env.LIVE_MODEL, ...LIVE_MODELS].filter(Boolean);
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const put = (str) => w.write(enc.encode(str + "\n")).catch(() => {});
  ctx.waitUntil((async () => {
    const why = [];
    let up = null;
    try {
      outer: for (const model of models) {
        for (const k of keys) {
          try {
            up = await liveUpstream(k, model, {
              setup: {
                model: "models/" + model,
                generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
                systemInstruction: { parts: [{ text: sys }] },
                inputAudioTranscription: {}, outputAudioTranscription: {},
              },
            }, why);
            break outer;
          } catch (e) { if (!why.length || !String(why[why.length - 1]).startsWith(model)) why.push(model + ":" + String(e.message || e)); }
        }
      }
      if (!up) {
        await addN(env, dev, dayKey(), "livet", -1);
        await put(JSON.stringify({ t: "err", x: "اتصال به هوش مصنوعی برقرار نشد (" + why.slice(0, 3).join("، ").slice(0, 250) + ")" }));
        return;
      }
      await new Promise((resolve) => {
        let finished = false;
        const fin = () => { if (finished) return; finished = true; resolve(); };
        const timer = setTimeout(fin, 28000);
        up.attach((ev) => {
          try {
            const j = JSON.parse(liveText(ev.data));
            const sc = j.serverContent;
            if (!sc) return;
            const parts = (sc.modelTurn && sc.modelTurn.parts) || [];
            if (!noaudio) for (const p of parts) { const d = p.inlineData || p.inline_data; if (d && d.data) put('{"t":"a","d":"' + d.data + '"}'); }
            if (sc.inputTranscription && sc.inputTranscription.text) put(JSON.stringify({ t: "in", x: sc.inputTranscription.text }));
            if (sc.outputTranscription && sc.outputTranscription.text) put(JSON.stringify({ t: "out", x: sc.outputTranscription.text }));
            if (sc.turnComplete) { clearTimeout(timer); setTimeout(fin, 150); }
          } catch {}
        });
        up.ws.addEventListener("close", () => { clearTimeout(timer); fin(); });
        up.ws.addEventListener("error", () => { clearTimeout(timer); fin(); });
        const send = (o) => up.ws.send(typeof o === "string" ? o : JSON.stringify(o));
if (text) send({ realtimeInput: { text } });
        else {
                send('{"realtimeInput":{"audio":{"data":"' + audio + '","mimeType":"audio/pcm;rate=' + rate + '"}}}');
        send('{"realtimeInput":{"audio":{"data":"' + "A".repeat(rate === 8000 ? 12800 : 25600) + '","mimeType":"audio/pcm;rate=' + rate + '"}}}');
        send({ realtimeInput: { audioStreamEnd: true } });
        }
      });
      await put(JSON.stringify({ t: "turn" }));
    } catch (e) {
      await put(JSON.stringify({ t: "err", x: "خطا: " + String((e && e.message) || e).slice(0, 120) }));
    } finally {
      try { up && up.ws.close(); } catch {}
      try { await w.close(); } catch {}
    }
  })());
  return new Response(readable, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}

// ساخت و ویرایش تصویر با Gemini (gemini-2.5-flash-image): کلیدها نوبتی، کلید پرشده کنار می‌رود و بین کلیدها KEY_SWITCH_MS مکث می‌شود
async function geminiImg(env, parts, aspect, why) {
  const model = env.AVATAR_GEMINI_MODEL || "gemini-2.5-flash-image";
  const keys = shuffle(String(env.GEMINI_KEY || "").split(/[\s,;،]+/).map((s) => s.trim()).filter(Boolean)).filter((k) => !isCool("gimg:" + k)).slice(0, 4);
  if (!keys.length) { why.push("همه‌ی کلیدها در استراحت"); return null; }
  let firstKey = true;
  const tStart = Date.now();
  for (const k of keys) {
    if (!firstKey && Date.now() - tStart > 55000) { why.push("زمان"); break; }   // اپ بیشتر از این منتظر نمی‌ماند
    if (!firstKey) await new Promise((r) => setTimeout(r, num(env.KEY_SWITCH_MS, 4000)));
    firstKey = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const gc = { responseModalities: ["IMAGE"] };
      if (aspect && attempt === 0) gc.imageConfig = { aspectRatio: aspect };
      let r;
      try {
        r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
          method: "POST", headers: { "x-goog-api-key": k, "content-type": "application/json" },
          body: JSON.stringify({ contents: [{ parts }], generationConfig: gc }), signal: AbortSignal.timeout(40000),
        });
      } catch (e) { why.push("شبکه"); break; }
      if (r.status === 400 && attempt === 0 && aspect) continue;   // شاید نسبت تصویر را نپذیرفت؛ بدونش دوباره
      if (!r.ok) {
        let t = ""; try { t = await r.text(); } catch (e) { /* بدون جزئیات */ }
        why.push(String(r.status)); coolDown("gimg:" + k, r.status, r.headers, t); break;
      }
      const j = await r.json();
      const ps = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
      const p = ps.find((x) => x.inlineData || x.inline_data);
      const d = p && (p.inlineData || p.inline_data);
      if (d && d.data) { coolOk("gimg:" + k); return { bytes: b64ToBytes(d.data), mime: d.mimeType || d.mime_type || "image/png" }; }
      why.push("خالی"); break;
    }
  }
  return null;
}

async function image(req, env, dev) {
  let b;
  try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const prompt = String(b.prompt || "").slice(0, 700).trim();
  if (!prompt) return err("توضیح تصویر خالی است.", 400);
  const clamp = (v, d) => Math.min(1536, Math.max(256, Math.round(+v || d)));
  const w = clamp(b.w, 1024), h = clamp(b.h, 1024), seed = Math.floor(+b.seed || Math.random() * 1e6);
  if (env.GEMINI_KEY && env.IMG_PROVIDER !== "pollinations") {
    const aspect = w === h ? "1:1" : w > h ? (w > h * 1.6 ? "16:9" : "4:3") : (h > w * 1.6 ? "9:16" : "3:4");
    const why = [];
    const g = await geminiImg(env, [{ text: "Create a high-quality image: " + prompt }], aspect, why);
    if (g) return new Response(g.bytes, { headers: { "content-type": g.mime } });
    if (env.IMG_FALLBACK === "0") {
      await addN(env, dev, dayKey(), "image", -1);
      return err("الان ساخت تصویر شلوغ است؛ چند لحظه بعد دوباره امتحان کن." + (env.DEBUG === "1" ? " (" + why.join("،") + ")" : ""), 503);
    }
  }
  const q = encodeURIComponent(prompt);
  const urls = [];
  if (env.POLL_KEY) urls.push(`https://gen.pollinations.ai/image/${q}?width=${w}&height=${h}&seed=${seed}&model=flux&nologo=true&key=${env.POLL_KEY}`);
  urls.push(`https://image.pollinations.ai/prompt/${q}?width=${w}&height=${h}&seed=${seed}&nologo=true&model=flux`);
  for (let round = 0; round < 2; round++) {
    for (const u of urls) {
      try {
        const r = await fetch(u, { headers: { "user-agent": "Mozilla/5.0" } });
        const ct = r.headers.get("content-type") || "";
        if (r.ok && ct.startsWith("image/")) return new Response(r.body, { headers: { "content-type": ct } });
      } catch (e) { /* بعدی */ }
    }
  }
  await addN(env, dev, dayKey(), "image", -1);
  return err("ساخت تصویر جواب نداد. چند لحظه بعد دوباره امتحان کن.", 502);
}

async function music(req, env, dev, until, L) {
  if (!until) return err("ساخت آواز حرفه‌ای فقط برای اشتراک‌داران است. لطفاً اشتراک تهیه کنید.", 402);
  if (!env.ELEVEN_KEY) return err("سرور کلید ElevenLabs ندارد.", 503);
  const mon = monKey();
  if ((await getN(env, dev, mon, "music")) >= L.music) return err("سهمیه‌ی آواز حرفه‌ای این ماه تمام شد.", 429);
  await addN(env, dev, mon, "music", 1);
  const body = await req.text();
  const r = await fetch("https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128", {
    method: "POST", headers: { "xi-api-key": env.ELEVEN_KEY, "content-type": "application/json" }, body,
  });
  if (!r.ok) {
    await addN(env, dev, mon, "music", -1);
    return err("ساخت آواز ناموفق بود (ElevenLabs " + r.status + ").", 502);
  }
  return new Response(r.body, { headers: { "content-type": "audio/mpeg" } });
}

// ───────── تبدیل عکس به کارتون/آواتار (فقط اشتراک) ─────────
// اولویت: OPENAI_KEY (gpt-image-1، بهترین) ← GEMINI_KEY (gemini-2.5-flash-image، سهمیه‌ی رایگان دارد) ← در غیر این صورت binding «AI» کلودفلر (SD img2img، شباهت کمتر)
const AVATAR_STYLES = {
  flat: "Redraw this photo as a clean flat vector cartoon illustration, like a modern adult animated TV series: uniform dark outlines, flat colours with minimal cel shading, simplified details, plain light background. Keep the same person, full body, pose, face, beard, hairstyle and clothes exactly recognizable.",
  pixar: "Transform this photo into a Pixar-style 3D animated movie character. Keep the same person, face shape, hairstyle, skin tone and clothes so they are clearly recognizable. Soft cinematic lighting, big expressive eyes, clean smooth 3D render.",
  anime: "Redraw this photo as a high-quality anime illustration in a Japanese anime movie style. Keep the same person, hairstyle, hair colour, face features and clothes so they stay recognizable. Clean line art, soft cel shading, vibrant colours.",
  cartoon: "Turn this photo into a fun 2D cartoon character in a modern western cartoon style with bold outlines and flat colours. Keep the person's recognizable face, hairstyle and clothes.",
  figure: "Turn this person into a collectible 3D toy figure (vinyl art toy), glossy plastic, standing on a small base, studio lighting. Keep the face, hair and outfit recognizable.",
  caricature: "Make a friendly artistic caricature of this person with slightly exaggerated features, painted illustration style. Keep them clearly recognizable.",
  clay: "Turn this photo into a handmade claymation character (plasticine clay look, fingerprints texture, stop-motion style). Keep the person recognizable.",
  comic: "Redraw this photo as a comic-book superhero illustration with ink outlines, halftone shading and dramatic colours. Keep the person's face and hair recognizable.",
  watercolor: "Repaint this photo as an elegant watercolor portrait with soft washes and visible paper texture. Keep the person recognizable.",
};
const b64ToBytes = (s) => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };

async function avatar(req, env, dev, until, L) {
  if (!until) return err("این بخش فقط برای اشتراک‌داران است. لطفاً اشتراک تهیه کنید.", 402);
  if (!env.OPENAI_KEY && !env.GEMINI_KEY && !env.AI) return err("سرور هنوز برای کارتونی‌سازی تنظیم نشده است.", 503);
  let b;
  try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  let img = String(b.image || "");
  if (!img && typeof b.ref === "string" && /^[a-f0-9]{16,40}$/.test(b.ref)) {
    const rows = await env.DB.prepare("SELECT d FROM upl WHERE id=?1 ORDER BY i").bind(dev + ":" + b.ref).all();
    img = ((rows && rows.results) || []).map((r) => r.d).join("");
    if (!img) return err("عکس منقضی شده؛ دوباره ارسالش کن.", 410);
  }
  if (img.length < 1000 || img.length > 4_000_000) return err("اندازه‌ی عکس مناسب نیست.", 400);
  const style = AVATAR_STYLES[b.style] ? b.style : "pixar";
  const custom = typeof b.prompt === "string" ? b.prompt.trim().slice(0, 600) : "";
  const promptText = custom
    ? "Edit this photo exactly as the following instruction says (the instruction may be in Persian; understand it). Keep everything else, including the people's faces and identity, unchanged unless the instruction says otherwise. Output only the edited image. Instruction: " + custom
    : AVATAR_STYLES[style];
  const mon = monKey();
  if ((await getN(env, dev, mon, "avatar")) >= L.avatar) return err("سهمیه‌ی کارتونی‌سازی این ماه تمام شد.", 429);
  await addN(env, dev, mon, "avatar", 1);
  const fail = async (m, s) => { await addN(env, dev, mon, "avatar", -1); return err(m, s); };
  try {
    const bytes = b64ToBytes(img);
    if (env.OPENAI_KEY && env.AVATAR_PROVIDER === "openai") {
      const fd = new FormData();
      fd.append("model", env.AVATAR_MODEL || "gpt-image-1");
      fd.append("prompt", promptText);
      fd.append("size", "1024x1024");
      fd.append("quality", env.AVATAR_QUALITY || "medium");
      fd.append("input_fidelity", "high");
      fd.append("image", new Blob([bytes], { type: "image/jpeg" }), "photo.jpg");
      const r = await fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { authorization: "Bearer " + env.OPENAI_KEY }, body: fd });
      if (!r.ok) return await fail("ساخت ناموفق بود (OpenAI " + r.status + ").", 502);
      const j = await r.json();
      const d = j.data && j.data[0] && j.data[0].b64_json;
      if (!d) return await fail("پاسخ خالی از سرویس تصویر.", 502);
      return new Response(b64ToBytes(d), { headers: { "content-type": "image/png" } });
    }
    if (env.GEMINI_KEY) {
      const why = [];
      const g = await geminiImg(env, [{ text: promptText }, { inline_data: { mime_type: "image/jpeg", data: img } }], null, why);
      if (g) return new Response(g.bytes, { headers: { "content-type": g.mime } });
      if (!env.AI || env.CF_FALLBACK !== "1") return await fail("الان ساخت تصویر شلوغ است؛ چند لحظه بعد دوباره امتحان کن." + (env.DEBUG === "1" ? " (" + why.join("،") + ")" : ""), 502);
    }
    const res = await env.AI.run("@cf/runwayml/stable-diffusion-v1-5-img2img", {
      prompt: promptText.slice(-300), image: [...bytes], strength: 0.55, num_steps: 20, guidance: 8,
    });
    return new Response(res, { headers: { "content-type": "image/png" } });
  } catch (e) {
    return await fail("ساخت ناموفق بود: " + String(e && e.message ? e.message : e).slice(0, 80), 502);
  }
}

// ───────── بهبود کیفیت عکس با هوش مصنوعی (فقط اشتراک) ─────────
// اولویت: REPLICATE_TOKEN (Real-ESRGAN: وفادار به عکس، بزرگ‌نمایی ۲ برابر) ← GEMINI_KEY ← OPENAI_KEY
const ENH_PROMPT = "Restore and enhance this photo: make it sharper, remove noise and blur, recover fine details and natural colours, improve lighting. Keep exactly the same people, faces, composition and content; do not add, remove or change anything.";

async function enhanceAi(req, env, dev, until, L) {
  if (!until) return err("این بخش فقط برای اشتراک‌داران است. لطفاً اشتراک تهیه کنید.", 402);
  if (!env.REPLICATE_TOKEN && !env.GEMINI_KEY && !env.OPENAI_KEY) return err("سرور هنوز برای بهبود کیفیت با هوش مصنوعی تنظیم نشده است.", 503);
  let b;
  try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const img = String(b.image || "");
  if (img.length < 1000 || img.length > 4_000_000) return err("اندازه‌ی عکس مناسب نیست.", 400);
  const mon = monKey();
  if ((await getN(env, dev, mon, "enhance")) >= L.enhance) return err("سهمیه‌ی بهبود کیفیت این ماه تمام شد.", 429);
  await addN(env, dev, mon, "enhance", 1);
  const fail = async (m, s) => { await addN(env, dev, mon, "enhance", -1); return err(m, s); };
  const notes = [];
  try {
    if (env.GEMINI_KEY) {
      const g = await geminiImg(env, [{ text: ENH_PROMPT }, { inline_data: { mime_type: "image/jpeg", data: img } }], null, notes);
      if (g) return new Response(g.bytes, { headers: { "content-type": g.mime } });
    }
    if (env.REPLICATE_TOKEN && env.ENH_PROVIDER === "replicate") {
      try {
        const r = await fetch("https://api.replicate.com/v1/models/" + (env.ESRGAN_MODEL || "nightmareai/real-esrgan") + "/predictions", {
          method: "POST", headers: { authorization: "Bearer " + env.REPLICATE_TOKEN, "content-type": "application/json", prefer: "wait=60" },
          body: JSON.stringify({ input: { image: "data:image/jpeg;base64," + img, scale: 2, face_enhance: true } }),
        });
        let j = await r.json();
        if (r.ok || r.status === 201) {
          for (let i = 0; i < 25 && j && (j.status === "starting" || j.status === "processing"); i++) {
            await new Promise((ok) => setTimeout(ok, 2000));
            const g = await fetch(j.urls.get, { headers: { authorization: "Bearer " + env.REPLICATE_TOKEN } });
            j = await g.json();
          }
          const o = j && j.output ? (Array.isArray(j.output) ? j.output[0] : j.output) : null;
          if (j && j.status === "succeeded" && o) {
            const f = await fetch(o);
            if (f.ok) return new Response(f.body, { headers: { "content-type": f.headers.get("content-type") || "image/png" } });
          }
          notes.push("Replicate " + (j && j.status));
        } else notes.push("Replicate " + r.status);
      } catch (e) { notes.push("Replicate خطا"); }
    }
    if (env.OPENAI_KEY && env.ENH_PROVIDER === "openai") {
      const fd = new FormData();
      fd.append("model", env.AVATAR_MODEL || "gpt-image-1"); fd.append("prompt", ENH_PROMPT); fd.append("size", "1024x1024");
      fd.append("quality", env.AVATAR_QUALITY || "medium"); fd.append("input_fidelity", "high");
      fd.append("image", new Blob([b64ToBytes(img)], { type: "image/jpeg" }), "photo.jpg");
      const r = await fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { authorization: "Bearer " + env.OPENAI_KEY }, body: fd });
      if (r.ok) { const j = await r.json(); const d = j.data && j.data[0] && j.data[0].b64_json; if (d) return new Response(b64ToBytes(d), { headers: { "content-type": "image/png" } }); }
      else notes.push("OpenAI " + r.status);
    }
  } catch (e) { notes.push(String(e && e.message ? e.message : e).slice(0, 60)); }
  return await fail("الان بهبود کیفیت شلوغ است؛ چند لحظه بعد دوباره امتحان کن." + (env.DEBUG === "1" ? " (" + notes.join(" | ") + ")" : ""), 502);
}

// ───────── اشتراک با کد ─────────
async function redeem(req, env, dev) {
  let b;
  try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const bad = await getN(env, dev, dayKey(), "bad");
  if (bad >= 10) return err("تلاش ناموفق زیاد بود. فردا دوباره امتحان کن.", 429);
  const fmt = code.slice(0, 4) + "-" + code.slice(4, 8) + "-" + code.slice(8, 12);
  const row = await env.DB.prepare("SELECT days FROM codes WHERE code=?1 AND used_by IS NULL").bind(fmt).first();
  const res = row ? await env.DB.prepare("UPDATE codes SET used_by=?1, used_at=?2 WHERE code=?3 AND used_by IS NULL").bind(dev, Date.now(), fmt).run() : null;
  if (!row || !res || res.meta.changes !== 1) {
    await addN(env, dev, dayKey(), "bad", 1);
    return err("کد معتبر نیست یا قبلاً استفاده شده.", 400);
  }
  const until = await grant(env, dev, row.days);
  return out({ ok: true, until });
}
async function grant(env, dev, days) {
  const cur = await subOf(env, dev);
  const until = Math.max(Date.now(), cur) + days * 86400000;
  await env.DB.prepare("INSERT INTO sub(dev,until,plan) VALUES(?1,?2,'paid') ON CONFLICT(dev) DO UPDATE SET until=?2").bind(dev, until).run();
  await env.DB.prepare("UPDATE accounts SET until=MAX(COALESCE(until,0),?2) WHERE email=(SELECT email FROM acc_dev WHERE dev=?1)").bind(dev, until).run();
  return until;
}

// ───────── حساب کاربری (ورود با کد ایمیلی) ─────────
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");
const normEmail = (e) => String(e || "").trim().toLowerCase();
const okEmail = (e) => e.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);

async function tg(env, text) {
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) return;
  try {
    await fetch("https://api.telegram.org/bot" + env.TG_BOT_TOKEN + "/sendMessage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text }),
    });
  } catch (e) { /* اطلاع‌رسانی اختیاری است */ }
}

async function sendMail(env, to, code) {
  if (!env.BREVO_KEY || !env.MAIL_FROM) return false;
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST", headers: { "api-key": env.BREVO_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      sender: { email: env.MAIL_FROM, name: env.MAIL_NAME || "هوش مصنوعی هوشیار" },
      to: [{ email: to }],
      subject: "کد ورود هوشیار: " + code,
      htmlContent: '<div dir="rtl" style="font-family:Tahoma,sans-serif;font-size:15px"><p>سلام 👋</p><p>کد ورود شما به «هوش مصنوعی هوشیار»:</p><p style="font-size:30px;letter-spacing:6px;font-weight:bold;direction:ltr">' + code + '</p><p>این کد ۱۰ دقیقه اعتبار دارد. اگر شما درخواست نکرده‌اید، این ایمیل را نادیده بگیرید.</p></div>',
    }),
  });
  return r.ok;
}

async function authRequest(req, env, dev) {
  let b; try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const email = normEmail(b.email);
  if (!okEmail(email)) return err("ایمیل معتبر نیست.", 400);
  if (!env.BREVO_KEY) return err("ارسال ایمیل هنوز روی سرور تنظیم نشده است.", 503);
  const ip = clientIp(req, env);
  if ((await getN(env, "ip:" + ip, dayKey(), "otpreq")) >= 10) return err("درخواست زیاد بود. فردا دوباره امتحان کن.", 429);
  const last = await env.DB.prepare("SELECT exp FROM otp WHERE email=?1").bind(email).first();
  if (last && last.exp - 600000 > Date.now() - 45000) return err("کد را همین الان فرستادیم؛ حدود یک دقیقه صبر کن.", 429);
  await addN(env, "ip:" + ip, dayKey(), "otpreq", 1);
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
  await env.DB.prepare("INSERT INTO otp(email,h,exp,tries) VALUES(?1,?2,?3,0) ON CONFLICT(email) DO UPDATE SET h=?2, exp=?3, tries=0").bind(email, await sha(email + ":" + code), Date.now() + 600000).run();
  if (!(await sendMail(env, email, code))) return err("ارسال ایمیل ناموفق بود. چند دقیقه بعد دوباره امتحان کن.", 502);
  return out({ ok: true });
}

async function authVerify(req, env, dev) {
  let b; try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const email = normEmail(b.email), code = String(b.code || "").replace(/\D/g, "");
  const row = await env.DB.prepare("SELECT h,exp,tries FROM otp WHERE email=?1").bind(email).first();
  if (!row || row.exp < Date.now()) return err("کد منقضی شده؛ دوباره کد بگیر.", 400);
  if (row.tries >= 5) return err("تلاش اشتباه زیاد بود؛ کد جدید بگیر.", 429);
  if ((await sha(email + ":" + code)) !== row.h) {
    await env.DB.prepare("UPDATE otp SET tries=tries+1 WHERE email=?1").bind(email).run();
    return err("کد اشتباه است.", 400);
  }
  await env.DB.prepare("DELETE FROM otp WHERE email=?1").bind(email).run();
  const now = Date.now();
  const had = await env.DB.prepare("SELECT 1 x FROM accounts WHERE email=?1").bind(email).first();
  if (!had) await env.DB.prepare("INSERT INTO accounts(email,created,last_login,until) VALUES(?1,?2,?2,0)").bind(email, now).run();
  else await env.DB.prepare("UPDATE accounts SET last_login=?2 WHERE email=?1").bind(email, now).run();
  if (await env.DB.prepare("SELECT 1 x FROM banned WHERE k=?1").bind("e:" + email).first()) return err("این حساب مسدود شده است.", 403);
  const own = await env.DB.prepare("SELECT until FROM sub WHERE dev=?1").bind(dev).first();
  await env.DB.prepare("INSERT INTO acc_dev(dev,email,at) VALUES(?1,?2,?3) ON CONFLICT(dev) DO UPDATE SET email=?2, at=?3").bind(dev, email, now).run();
  await env.DB.prepare("UPDATE accounts SET until=MAX(COALESCE(until,0),?2) WHERE email=?1").bind(email, own ? own.until : 0).run();
  if (!had) await tg(env, "🆕 ثبت‌نام جدید در هوشیار\n" + email);
  return out({ ok: true, email, label: email, until: await subOf(env, dev) });
}

async function labelOf(env, email) {
  const a = await env.DB.prepare("SELECT note FROM accounts WHERE email=?1").bind(email).first();
  return (a && a.note) || email;
}
async function authMe(env, dev) {
  const r = await env.DB.prepare("SELECT email FROM acc_dev WHERE dev=?1").bind(dev).first();
  return out({ email: r ? r.email : null, label: r ? await labelOf(env, r.email) : null, until: await subOf(env, dev) });
}

// ───────── پرداخت درون‌برنامه‌ای کافه‌بازار ─────────
const PLAN_PRICE = { 1: 300, 2: 550, 3: 800, 4: 1000, 5: 1200, 6: 1400, 7: 1600, 8: 1800, 9: 2200, 10: 2400, 11: 2600, 12: 2800 };
const BZ = "https://pardakht.cafebazaar.ir/devapi/v2";
let bzTok = { t: "", exp: 0 };
async function bazaarToken(env, force) {
  if (!force && bzTok.t && bzTok.exp > Date.now()) return bzTok.t;
  const r = await fetch(BZ + "/auth/token/", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: env.BAZAAR_CLIENT_ID || "", client_secret: env.BAZAAR_CLIENT_SECRET || "", refresh_token: env.BAZAAR_REFRESH_TOKEN || "" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("توکن بازار گرفته نشد (" + r.status + ")");
  bzTok = { t: j.access_token, exp: Date.now() + Math.max(60, (+j.expires_in || 3600) - 120) * 1000 };
  return bzTok.t;
}
async function bazaarValidate(env, product, token) {
  const pkg = env.BAZAAR_PACKAGE || "ir.hooshyar.app";
  for (let attempt = 0; attempt < 2; attempt++) {
    const at = await bazaarToken(env, attempt > 0);
    const r = await fetch(BZ + "/api/validate/" + encodeURIComponent(pkg) + "/inapp/" + encodeURIComponent(product) + "/purchases/" + encodeURIComponent(token) + "/?access_token=" + encodeURIComponent(at), { method: "POST" });
    if (r.status === 401 || r.status === 403) continue;
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j };
  }
  return { ok: false, status: 401, j: {} };
}
async function payBazaar(req, env, dev) {
  let b; try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const product = String(b.productId || ""), token = String(b.purchaseToken || "");
  const m = /^plan_(\d{1,2})m$/.exec(product);
  const months = m ? +m[1] : 0;
  if (!PLAN_PRICE[months] || token.length < 8 || token.length > 400) return err("محصول یا توکن نامعتبر است.", 400);
  if (!env.BAZAAR_CLIENT_ID || !env.BAZAAR_REFRESH_TOKEN) return err("پرداخت بازار هنوز روی سرور تنظیم نشده است.", 503);
  const done = await env.DB.prepare("SELECT dev FROM paid_tokens WHERE token=?1").bind(token).first();
  if (done) return done.dev === dev ? out({ ok: true, already: true, until: await subOf(env, dev) }) : err("این خرید قبلاً برای حساب دیگری ثبت شده است.", 409);
  let v;
  try { v = await bazaarValidate(env, product, token); } catch (e) { return err("بررسی خرید ناموفق بود: " + String(e.message || e).slice(0, 80), 502); }
  if (!v.ok) return err("خرید در بازار تأیید نشد (" + v.status + ").", 402);
  if (v.j && v.j.purchaseState !== undefined && +v.j.purchaseState !== 0) return err("این خرید معتبر نیست (برگشت‌خورده یا لغوشده).", 402);
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO paid_tokens(token,dev,product,at) VALUES(?1,?2,?3,?4)").bind(token, dev, product, Date.now()).run();
  if (ins.meta.changes !== 1) return err("این خرید قبلاً ثبت شده است.", 409);
  const days = months === 12 ? 365 : months * 30;
  const until = await grant(env, dev, days);
  await env.DB.prepare("INSERT INTO codes(code,days,used_by,used_at,made_at,price,note) VALUES(?1,?2,?3,?4,?4,?5,?6)").bind("BZ-" + newCode(), days, dev, Date.now(), PLAN_PRICE[months], "کافه‌بازار " + product).run();
  const em = await env.DB.prepare("SELECT email FROM acc_dev WHERE dev=?1").bind(dev).first();
  await tg(env, "💰 خرید جدید در بازار: " + months + " ماه (" + PLAN_PRICE[months] + " هزار تومان)\n" + (em ? await labelOf(env, em.email) : dev.slice(0, 12)));
  return out({ ok: true, until });
}

// ───────── پرداخت درون‌برنامه‌ای مایکت ─────────
async function payMyket(req, env, dev) {
  let b; try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const product = String(b.productId || ""), token = String(b.purchaseToken || "");
  const m = /^plan_(\d{1,2})m$/.exec(product);
  const months = m ? +m[1] : 0;
  if (!PLAN_PRICE[months] || token.length < 8 || token.length > 400) return err("محصول یا توکن نامعتبر است.", 400);
  if (!env.MYKET_TOKEN) return err("پرداخت مایکت هنوز روی سرور تنظیم نشده است.", 503);
  const done = await env.DB.prepare("SELECT dev FROM paid_tokens WHERE token=?1").bind(token).first();
  if (done) return done.dev === dev ? out({ ok: true, already: true, until: await subOf(env, dev) }) : err("این خرید قبلاً برای حساب دیگری ثبت شده است.", 409);
  const pkg = env.MYKET_PACKAGE || "ir.hooshyar.app";
  let r, j = {};
  try {
    r = await fetch("https://developer.myket.ir/api/partners/applications/" + encodeURIComponent(pkg) + "/purchases/products/" + encodeURIComponent(product) + "/tokens/" + encodeURIComponent(token), { headers: { "X-Access-Token": env.MYKET_TOKEN } });
    j = await r.json().catch(() => ({}));
  } catch (e) { return err("بررسی خرید ناموفق بود.", 502); }
  if (!r.ok) return err("خرید در مایکت تأیید نشد (" + r.status + ").", 402);
  if (j.purchaseState !== undefined && +j.purchaseState !== 0) return err("این خرید معتبر نیست.", 402);
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO paid_tokens(token,dev,product,at) VALUES(?1,?2,?3,?4)").bind(token, dev, product, Date.now()).run();
  if (ins.meta.changes !== 1) return err("این خرید قبلاً ثبت شده است.", 409);
  const days = months === 12 ? 365 : months * 30;
  const until = await grant(env, dev, days);
  await env.DB.prepare("INSERT INTO codes(code,days,used_by,used_at,made_at,price,note) VALUES(?1,?2,?3,?4,?4,?5,?6)").bind("MK-" + newCode(), days, dev, Date.now(), PLAN_PRICE[months], "مایکت " + product).run();
  const em = await env.DB.prepare("SELECT email FROM acc_dev WHERE dev=?1").bind(dev).first();
  await tg(env, "💰 خرید جدید در مایکت: " + months + " ماه (" + PLAN_PRICE[months] + " هزار تومان)\n" + (em ? await labelOf(env, em.email) : dev.slice(0, 12)));
  return out({ ok: true, until });
}

// ───────── ورود با تلگرام ─────────
const tgApi = async (env, method, body) => {
  const r = await fetch("https://api.telegram.org/bot" + env.TG_BOT_TOKEN + "/" + method, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
  });
  return r.json().catch(() => ({}));
};
let botName = "";
const tgSecret = async (env) => (await sha("tgwh:" + env.TG_BOT_TOKEN)).slice(0, 32);

async function tgStart(req, env, dev) {
  if (!env.TG_BOT_TOKEN) return err("ورود با تلگرام هنوز روی سرور تنظیم نشده است.", 503);
  const ip = clientIp(req, env);
  if ((await getN(env, "ip:" + ip, dayKey(), "tgstart")) >= 20) return err("درخواست زیاد بود. فردا دوباره امتحان کن.", 429);
  await addN(env, "ip:" + ip, dayKey(), "tgstart", 1);
  if (!botName) { const me = await tgApi(env, "getMe"); botName = me && me.result ? me.result.username : ""; }
  if (!botName) return err("ربات تلگرام در دسترس نیست.", 502);
  const token = [...crypto.getRandomValues(new Uint8Array(12))].map((x) => ALPHA[x % ALPHA.length]).join("");
  await env.DB.prepare("DELETE FROM tglogin WHERE dev=?1 OR exp<?2").bind(dev, Date.now()).run();
  await env.DB.prepare("INSERT INTO tglogin(token,dev,exp) VALUES(?1,?2,?3)").bind(token, dev, Date.now() + 600000).run();
  return out({ token, link: "https://t.me/" + botName + "?start=" + token, bot: botName });
}

async function tgCheck(req, env, dev) {
  let b; try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const row = await env.DB.prepare("SELECT tg_id, tg_name, exp FROM tglogin WHERE token=?1 AND dev=?2").bind(String(b.token || ""), dev).first();
  if (!row || row.exp < Date.now()) return err("درخواست ورود منقضی شده؛ دوباره امتحان کن.", 410);
  if (!row.tg_id) return out({ done: false });
  const email = "tg:" + row.tg_id, now = Date.now();
  await env.DB.prepare("DELETE FROM tglogin WHERE token=?1").bind(String(b.token)).run();
  if (await env.DB.prepare("SELECT 1 x FROM banned WHERE k=?1").bind("e:" + email).first()) return err("این حساب مسدود شده است.", 403);
  const had = await env.DB.prepare("SELECT 1 x FROM accounts WHERE email=?1").bind(email).first();
  if (!had) await env.DB.prepare("INSERT INTO accounts(email,created,last_login,until,note) VALUES(?1,?2,?2,0,?3)").bind(email, now, row.tg_name || "").run();
  else await env.DB.prepare("UPDATE accounts SET last_login=?2, note=COALESCE(NULLIF(?3,''),note) WHERE email=?1").bind(email, now, row.tg_name || "").run();
  const own = await env.DB.prepare("SELECT until FROM sub WHERE dev=?1").bind(dev).first();
  await env.DB.prepare("INSERT INTO acc_dev(dev,email,at) VALUES(?1,?2,?3) ON CONFLICT(dev) DO UPDATE SET email=?2, at=?3").bind(dev, email, now).run();
  await env.DB.prepare("UPDATE accounts SET until=MAX(COALESCE(until,0),?2) WHERE email=?1").bind(email, own ? own.until : 0).run();
  if (!had) await tg(env, "🆕 ثبت‌نام جدید در هوشیار (تلگرام)\n" + (row.tg_name || email));
  return out({ done: true, email, label: await labelOf(env, email), until: await subOf(env, dev) });
}

async function tgWebhook(req, env) {
  if (!env.TG_BOT_TOKEN || req.headers.get("x-telegram-bot-api-secret-token") !== (await tgSecret(env))) return new Response("no", { status: 403 });
  const u = await req.json().catch(() => ({}));
  const m = u.message;
  if (!m || !m.text || !m.from) return new Response("ok");
  const say = (text) => tgApi(env, "sendMessage", { chat_id: m.chat.id, text });
  const mm = /^\/start(?:\s+([A-Z0-9]{12}))?/.exec(m.text.trim());
  if (!mm) { await say("برای ورود، از داخل اپ «هوش مصنوعی هوشیار» دکمه‌ی «ورود با تلگرام» را بزن."); return new Response("ok"); }
  if (!mm[1]) { await say("سلام 👋 این ربات برای ورود به اپ «هوش مصنوعی هوشیار» است. دکمه‌ی «ورود با تلگرام» را داخل اپ بزن."); return new Response("ok"); }
  const row = await env.DB.prepare("SELECT exp FROM tglogin WHERE token=?1").bind(mm[1]).first();
  if (!row || row.exp < Date.now()) { await say("این درخواست ورود منقضی شده. دوباره از داخل اپ امتحان کن."); return new Response("ok"); }
  const f = m.from;
  const name = (f.username ? "@" + f.username : [f.first_name, f.last_name].filter(Boolean).join(" ")) || String(f.id);
  await env.DB.prepare("UPDATE tglogin SET tg_id=?2, tg_name=?3 WHERE token=?1").bind(mm[1], String(f.id), name.slice(0, 60)).run();
  await say("✅ وارد شدی! حالا به اپ هوشیار برگرد.");
  return new Response("ok");
}
async function authOut(env, dev) {
  await env.DB.prepare("DELETE FROM acc_dev WHERE dev=?1").bind(dev).run();
  return out({ ok: true });
}

// ───────── دعوت دوستان ─────────
// دعوت‌شونده بلافاصله چند روز اشتراک می‌گیرد؛ دعوت‌کننده وقتی جایزه می‌گیرد که دوستش واقعاً از اپ استفاده کرده باشد (حداقل ۵ درخواست).
async function refCodeOf(env, dev) {
  const row = await env.DB.prepare("SELECT code FROM refc WHERE dev=?1").bind(dev).first();
  if (row) return row.code;
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ref:" + dev)));
  for (let o = 0; o < 20; o++) {
    const code = [...h.slice(o, o + 6)].map((x) => ALPHA[x % ALPHA.length]).join("");
    try { await env.DB.prepare("INSERT INTO refc(code,dev) VALUES(?1,?2)").bind(code, dev).run(); return code; } catch (e) { /* تکراری */ }
    const again = await env.DB.prepare("SELECT code FROM refc WHERE dev=?1").bind(dev).first();
    if (again) return again.code;
  }
  return "";
}
const refCfg = (env) => ({ invitee: +env.REF_INVITEE_DAYS || 3, inviter: +env.REF_INVITER_DAYS || 7, max: +env.REF_MAX || 10 });

async function refInfo(env, dev) {
  const C = refCfg(env);
  const code = await refCodeOf(env, dev);
  let done = (await env.DB.prepare("SELECT COUNT(*) c FROM refs WHERE inviter=?1 AND rewarded=1").bind(dev).first()).c;
  const pend = (await env.DB.prepare("SELECT invitee FROM refs WHERE inviter=?1 AND rewarded=0").bind(dev).all()).results;
  for (const p of pend) {
    if (done >= C.max) break;
    const u = await env.DB.prepare("SELECT COALESCE(SUM(n),0) s FROM usage WHERE dev=?1 AND kind NOT IN ('bad','badadmin')").bind(p.invitee).first();
    if (u.s >= 5) {
      const r = await env.DB.prepare("UPDATE refs SET rewarded=1 WHERE invitee=?1 AND rewarded=0").bind(p.invitee).run();
      if (r.meta.changes === 1) { await grant(env, dev, C.inviter); done++; }
    }
  }
  const total = (await env.DB.prepare("SELECT COUNT(*) c FROM refs WHERE inviter=?1").bind(dev).first()).c;
  const used = await env.DB.prepare("SELECT 1 x FROM refs WHERE invitee=?1").bind(dev).first();
  return out({ code, invited: total, rewarded: done, earnedDays: done * C.inviter, max: C.max, inviterDays: C.inviter, inviteeDays: C.invitee, usedCode: !!used });
}

async function refUse(req, env, dev) {
  let b;
  try { b = await req.json(); } catch { return err("درخواست نامعتبر", 400); }
  const code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const ip = clientIp(req, env);
  if ((await getN(env, "ip:" + ip, dayKey(), "refuse")) >= 3) return err("امروز بیش از حد تلاش شد. فردا دوباره امتحان کن.", 429);
  await addN(env, "ip:" + ip, dayKey(), "refuse", 1);
  const row = code.length === 6 ? await env.DB.prepare("SELECT dev FROM refc WHERE code=?1").bind(code).first() : null;
  if (!row) return err("کد دعوت معتبر نیست.", 400);
  if (row.dev === dev) return err("کد دعوت خودت را نمی‌توانی وارد کنی.", 400);
  if (await env.DB.prepare("SELECT 1 x FROM refs WHERE invitee=?1").bind(dev).first()) return err("قبلاً یک کد دعوت وارد کرده‌ای.", 400);
  await env.DB.prepare("INSERT INTO refs(invitee,inviter,at) VALUES(?1,?2,?3)").bind(dev, row.dev, Date.now()).run();
  const C = refCfg(env);
  const until = await grant(env, dev, C.invitee);
  return out({ ok: true, days: C.invitee, until });
}

async function me(env, dev) {
  const until = await subOf(env, dev);
  const L = limits(env, !!until);
  const d = dayKey(), m = monKey();
  return out({
    plan: until ? "paid" : "free", until,
    chat: [await getN(env, dev, d, "chat"), L.chat], stt: [await getN(env, dev, d, "stt"), L.stt],
    tts: [await getN(env, dev, d, "tts"), L.tts], image: [await getN(env, dev, d, "image"), L.image], music: [await getN(env, dev, m, "music"), L.music],
  });
}

// ───────── مدیریت ─────────
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newCode() {
  const r = crypto.getRandomValues(new Uint8Array(12));
  const s = [...r].map((x) => ALPHA[x % ALPHA.length]).join("");
  return s.slice(0, 4) + "-" + s.slice(4, 8) + "-" + s.slice(8, 12);
}
async function admin(req, env, url) {
  const base = "/" + (env.ADMIN_PATH || "admin").replace(/^\/+|\/+$/g, "");
  if (url.pathname === base + "/manifest.json") {
    return new Response(JSON.stringify({
      name: "مدیریت هوشیار", short_name: "مدیریت", lang: "fa", dir: "rtl", display: "standalone",
      start_url: base + "/", scope: base + "/", background_color: "#0f1020", theme_color: "#0f1020",
      icons: [{ src: base + "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
    }), { headers: { "content-type": "application/manifest+json" } });
  }
  if (url.pathname === base + "/icon.svg") {
    return new Response(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c6cff"/><stop offset="1" stop-color="#3fa2f7"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="url(#g)"/><path d="M256 96l128 48v96c0 88-56 142-128 176-72-34-128-88-128-176v-96z" fill="#fff"/><path d="M216 252l30 30 54-60" stroke="#6c5cff" stroke-width="28" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`, { headers: { "content-type": "image/svg+xml" } });
  }
  if (url.pathname === base || url.pathname === base + "/") {
    return new Response(ADMIN_HTML.replaceAll("__BASE__", base), { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", "cache-control": "no-store" } });
  }
  if (url.pathname !== base + "/api" || req.method !== "POST") return err("مسیر ناشناخته", 404);
  // قفل تلاش‌های اشتباه رمز: ۸ بار در روز برای هر IP
  const ip = clientIp(req, env);
  if ((await getN(env, "ip:" + ip, dayKey(), "badadmin")) >= 8) return err("تلاش ناموفق زیاد بود. فردا دوباره امتحان کن.", 429);
  const given = req.headers.get("x-admin") || "";
  const ok = !!env.ADMIN_TOKEN && given.length === env.ADMIN_TOKEN.length &&
    [...given].reduce((d, ch, i) => d | (ch.charCodeAt(0) ^ env.ADMIN_TOKEN.charCodeAt(i)), 0) === 0;
  if (!ok) {
    await addN(env, "ip:" + ip, dayKey(), "badadmin", 1);
    return err("اجازه نداری", 401);
  }
  const b = await req.json().catch(() => ({}));
  if (b.action === "codes") {
    const n = Math.min(Math.max(+b.count || 1, 1), 100), days = Math.min(Math.max(+b.days || 30, 1), 3650);
    const list = [];
    for (let i = 0; i < n; i++) {
      const c = newCode();
      await env.DB.prepare("INSERT INTO codes(code,days,made_at,price,note) VALUES(?1,?2,?3,?4,?5)").bind(c, days, Date.now(), Math.max(0, +b.price || 0), String(b.note || "").slice(0, 80)).run();
      list.push(c);
    }
    return out({ codes: list, days });
  }
  if (b.action === "chatTest") {
    const t = Date.now();
    const rq = new Request("https://internal/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", stream: false, max_tokens: 24, messages: [{ role: "user", content: "یک کلمه‌ی فارسی بگو" }] }) });
    const r = await chat(rq, env, 0, "admin-test", null);
    let text = "", reply = "";
    try { text = await r.text(); } catch (e) { /* بدون متن */ }
    try { const o = JSON.parse(text); reply = (o.choices && o.choices[0] && o.choices[0].message && o.choices[0].message.content) || errMsg(o); } catch { reply = text; }
    return out({ ok: r.ok, status: r.status, provider: r.headers.get("x-ai-provider") || "", model: r.headers.get("x-ai-model") || "", ms: Date.now() - t, reply: String(reply).replace(/\s+/g, " ").slice(0, 220), colo: (req.cf && req.cf.colo) || "" });
  }
  if (b.action === "diag") {
    const tmo = num(env.DIAG_TIMEOUT_MS, 12000);
    const tasks = [];
    for (const p of provs(env)) {
      const keys = keysOf(env, p);
      if (!keys.length) { tasks.push(async () => ({ name: p.name, status: "کلید ندارد" })); continue; }
      keys.forEach((key, i) => tasks.push(async () => {
        const t = Date.now();
        const ping = async (model) => {
          const cb = { model, messages: [{ role: "user", content: "سلام" }], max_tokens: 16, stream: false };
          if (p.name === "gemini") cb.reasoning_effort = "low";
          const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), tmo);
          try {
            return await fetch(p.base + "/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key }, body: JSON.stringify(cb), signal: ac.signal });
          } finally { clearTimeout(tm); }
        };
        try {
          let r, model = "", why = "";
          if (b.chat) {
            // پیام واقعی کوچک: زمان واقعی پاسخ و سهمیه‌ی چت را نشان می‌دهد
            r = await ping(p.model);
            // مثل خود چت: اگر سهمیه یا ظرفیت همین مدل پر بود، مدل سبک‌تر همان کلید را امتحان کن
            if (!r.ok && p.name === "gemini" && (r.status === 429 || r.status === 503 || r.status === 404)) {
              const first = r.status;
              const alt = PREFER.gemini.find((m) => m !== p.model && !isDead(m)) || "gemini-flash-lite-latest";
              const r2 = await ping(alt);
              if (r2.ok) { r = r2; model = alt; why = "مدل اصلی " + first + " داد، با مدل سبک جواب داد"; }
            }
          } else {
            r = await fetch(p.base + "/models", { headers: { authorization: "Bearer " + key } });
          }
          const ms = Date.now() - t;
          if (!r.ok) {
            let tx = "";
            try { tx = await r.text(); try { why = errMsg(JSON.parse(tx)); } catch { why = tx; } } catch (e) { /* بدون جزئیات */ }
            why = String(why).replace(/\s+/g, " ");
            const fa = whyFa(r.status, tx);
            why = fa ? fa + " — " + why.slice(0, 45) : why.slice(0, 80);
          }
          if (r.ok && i === 0 && !model) { modelCache.delete(p.name); await listModels(p, key); model = await pickModel(env, p, key, false, "", null); }
          return { name: p.name, n: i + 1, status: r.status, ok: r.ok, ms, model, why };
        } catch (e) { return { name: p.name, n: i + 1, status: e && e.name === "AbortError" ? "بدون پاسخ" : "خطای شبکه", ms: Date.now() - t }; }
      }));
    }
    // حداکثر ۵ تست همزمان: کلودفلر فقط ۶ اتصالِ منتظر پاسخ را همزمان می‌دهد و بقیه در صف می‌مانند (مهلتشان هم در صف تمام می‌شد)
    const res = new Array(tasks.length);
    let ti = 0;
    const lane = async () => { while (ti < tasks.length) { const my = ti++; res[my] = await tasks[my](); } };
    await Promise.all(Array.from({ length: Math.min(5, tasks.length) }, lane));
    return out({ results: res, colo: (req.cf && req.cf.colo) || "" });
  }
  if (b.action === "list") {
    const r = await env.DB.prepare("SELECT code,days,used_by,used_at,made_at,price,note FROM codes ORDER BY made_at DESC LIMIT 80").all();
    return out({ codes: r.results });
  }
  if (b.action === "revoke") {
    const c = String(b.code || "").toUpperCase();
    const r = await env.DB.prepare("DELETE FROM codes WHERE code=?1 AND used_by IS NULL").bind(c).run();
    return out({ ok: r.meta.changes === 1 });
  }
  if (b.action === "grant") {
    const dev = String(b.device || "").trim();
    if (!/^[A-Za-z0-9-]{16,64}$/.test(dev)) return err("شناسه‌ی دستگاه نامعتبر", 400);
    const days = Math.max(+b.days || 30, 1), price = Math.max(0, +b.price || 0);
    if (price > 0) {
      await env.DB.prepare("INSERT INTO codes(code,days,used_by,used_at,made_at,price,note) VALUES(?1,?2,?3,?4,?4,?5,?6)")
        .bind("MAN-" + newCode(), days, dev, Date.now(), price, String(b.note || "").slice(0, 80)).run();
    }
    return out({ until: await grant(env, dev, days) });
  }
  if (b.action === "bazaarExchange") {
    if (!env.BAZAAR_CLIENT_ID || !env.BAZAAR_CLIENT_SECRET) return err("اول BAZAAR_CLIENT_ID و BAZAAR_CLIENT_SECRET را در Cloudflare بگذار.", 400);
    const r = await fetch(BZ + "/auth/token/", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: String(b.code || "").trim(), client_id: env.BAZAAR_CLIENT_ID, client_secret: env.BAZAAR_CLIENT_SECRET, redirect_uri: String(b.redirect || url.origin + "/").trim() }),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.refresh_token) return err("دریافت توکن ناموفق بود (" + r.status + "): " + JSON.stringify(j).slice(0, 160), 400);
    return out({ refresh_token: j.refresh_token });
  }
  if (b.action === "tgTest") {
    if (!env.TG_BOT_TOKEN) return err("TG_BOT_TOKEN در Cloudflare نیست.", 400);
    if (!env.TG_CHAT_ID) return err("TG_CHAT_ID در Cloudflare نیست.", 400);
    const r = await tgApi(env, "sendMessage", { chat_id: env.TG_CHAT_ID, text: "✅ پیام آزمایشی هوشیار: اطلاع‌رسانی خرید کار می‌کند." });
    return r.ok ? out({ ok: true }) : err("تلگرام نپذیرفت: " + String(r.description || "خطای نامشخص").slice(0, 120), 400);
  }
  if (b.action === "bazaarCheck") {
    try { await bazaarToken(env, true); return out({ ok: true }); } catch (e) { return err(String(e.message || e), 400); }
  }
  if (b.action === "tgSetup") {
    if (!env.TG_BOT_TOKEN) return err("متغیر TG_BOT_TOKEN تنظیم نشده است.", 400);
    const me = await tgApi(env, "getMe");
    if (!me.ok) return err("توکن ربات معتبر نیست.", 400);
    const r = await tgApi(env, "setWebhook", { url: url.origin + "/tg", secret_token: await tgSecret(env), allowed_updates: ["message"], drop_pending_updates: true });
    return out({ ok: !!r.ok, bot: me.result.username, desc: r.description || "" });
  }
  if (b.action === "users") {
    const q = String(b.q || "").trim().toLowerCase();
    const like = "%" + q + "%";
    const accs = (await env.DB.prepare("SELECT a.email, a.created, a.last_login, a.until, (SELECT COUNT(*) FROM acc_dev d WHERE d.email=a.email) devices FROM accounts a WHERE (?1='' OR a.email LIKE ?2 OR LOWER(COALESCE(a.note,'')) LIKE ?2) ORDER BY a.created DESC LIMIT 40").bind(q, like).all()).results;
    let devs = [];
    if (q.length >= 4) devs = (await env.DB.prepare("SELECT d.dev, d.first_seen AS first, d.last_seen AS last, (SELECT email FROM acc_dev x WHERE x.dev=d.dev) email, (SELECT until FROM sub s WHERE s.dev=d.dev) until FROM devs d WHERE d.dev LIKE ?1 ORDER BY d.last_seen DESC LIMIT 20").bind(like).all()).results;
    else if (!q) devs = (await env.DB.prepare("SELECT d.dev, d.first_seen AS first, d.last_seen AS last, (SELECT email FROM acc_dev x WHERE x.dev=d.dev) email, (SELECT until FROM sub s WHERE s.dev=d.dev) until FROM devs d ORDER BY d.last_seen DESC LIMIT 20").all()).results;
    return out({ accounts: accs, devices: devs });
  }
  if (b.action === "user") {
    const email = normEmail(b.email), dev = String(b.device || "").trim();
    let devList = [], acc = null;
    if (email) {
      acc = await env.DB.prepare("SELECT * FROM accounts WHERE email=?1").bind(email).first();
      devList = (await env.DB.prepare("SELECT dev FROM acc_dev WHERE email=?1").bind(email).all()).results.map((x) => x.dev);
    } else if (dev) devList = [dev];
    const info = [];
    for (const dv of devList) {
      const d = await env.DB.prepare("SELECT first_seen AS first, last_seen AS last FROM devs WHERE dev=?1").bind(dv).first();
      const s = await env.DB.prepare("SELECT until FROM sub WHERE dev=?1").bind(dv).first();
      const use = (await env.DB.prepare("SELECT kind, SUM(n) s FROM usage WHERE dev=?1 AND kind NOT IN ('bad') GROUP BY kind").bind(dv).all()).results;
      const today = (await env.DB.prepare("SELECT kind, n FROM usage WHERE dev=?1 AND per=?2").bind(dv, dayKey()).all()).results;
      const codes = (await env.DB.prepare("SELECT code,days,used_at,price,note FROM codes WHERE used_by=?1 ORDER BY used_at DESC").bind(dv).all()).results;
      const rc = await env.DB.prepare("SELECT code FROM refc WHERE dev=?1").bind(dv).first();
      const inv = (await env.DB.prepare("SELECT COUNT(*) c, COALESCE(SUM(rewarded),0) r FROM refs WHERE inviter=?1").bind(dv).first());
      const by = await env.DB.prepare("SELECT inviter FROM refs WHERE invitee=?1").bind(dv).first();
      const ban = await env.DB.prepare("SELECT why FROM banned WHERE k=?1").bind(dv).first();
      info.push({ dev: dv, first: d && d.first, last: d && d.last, until: s ? s.until : 0, total: use, today, codes, refCode: rc && rc.code, invited: inv.c, rewarded: inv.r, invitedBy: by && by.inviter, banned: ban ? ban.why || "مسدود" : null });
    }
    const ebn = email ? await env.DB.prepare("SELECT why FROM banned WHERE k=?1").bind("e:" + email).first() : null;
    return out({ account: acc, devices: info, bannedEmail: ebn ? ebn.why || "مسدود" : null });
  }
  if (b.action === "setSub") {
    const email = normEmail(b.email), dev = String(b.device || "").trim();
    const until = Math.max(0, +b.until || 0);
    if (email) {
      await env.DB.prepare("UPDATE accounts SET until=?2 WHERE email=?1").bind(email, until).run();
      for (const x of (await env.DB.prepare("SELECT dev FROM acc_dev WHERE email=?1").bind(email).all()).results) await env.DB.prepare("UPDATE sub SET until=?2 WHERE dev=?1").bind(x.dev, until).run();
    } else if (dev) await env.DB.prepare("UPDATE sub SET until=?2 WHERE dev=?1").bind(dev, until).run();
    return out({ ok: true });
  }
  if (b.action === "grantEmail") {
    const email = normEmail(b.email), days = Math.max(1, +b.days || 30);
    const a = await env.DB.prepare("SELECT until FROM accounts WHERE email=?1").bind(email).first();
    if (!a) return err("حسابی با این ایمیل نیست.", 404);
    const until = Math.max(Date.now(), a.until || 0) + days * 86400000;
    await env.DB.prepare("UPDATE accounts SET until=?2 WHERE email=?1").bind(email, until).run();
    const price = Math.max(0, +b.price || 0);
    if (price > 0) await env.DB.prepare("INSERT INTO codes(code,days,used_by,used_at,made_at,price,note) VALUES(?1,?2,?3,?4,?4,?5,?6)").bind("MAN-" + newCode(), days, "e:" + email, Date.now(), price, String(b.note || email).slice(0, 80)).run();
    return out({ until });
  }
  if (b.action === "ban") {
    const k = b.email ? "e:" + normEmail(b.email) : String(b.device || "").trim();
    if (!k) return err("چیزی انتخاب نشده", 400);
    if (b.on) await env.DB.prepare("INSERT INTO banned(k,why,at) VALUES(?1,?2,?3) ON CONFLICT(k) DO UPDATE SET why=?2").bind(k, String(b.why || "").slice(0, 80), Date.now()).run();
    else await env.DB.prepare("DELETE FROM banned WHERE k=?1").bind(k).run();
    return out({ ok: true });
  }
  if (b.action === "stats") {
    const d = dayKey();
    const q = async (sql, ...a) => (await env.DB.prepare(sql).bind(...a).first()) || {};
    return out({
      devicesToday: (await q("SELECT COUNT(DISTINCT dev) c FROM usage WHERE per=?1 AND dev NOT LIKE 'ip:%'", d)).c,
      activeSubs: (await q("SELECT COUNT(*) c FROM sub WHERE until>?1", Date.now())).c,
      unusedCodes: (await q("SELECT COUNT(*) c FROM codes WHERE used_by IS NULL")).c,
      today: (await env.DB.prepare("SELECT kind, SUM(n) s FROM usage WHERE per=?1 AND dev NOT LIKE 'ip:%' GROUP BY kind").bind(d).all()).results,
      refs: await q("SELECT COUNT(*) n, COALESCE(SUM(rewarded),0) r FROM refs"),
      devTotal: (await q("SELECT COUNT(*) c FROM devs")).c,
      devNew1: (await q("SELECT COUNT(*) c FROM devs WHERE first_seen>?1", Date.now() - 86400000)).c,
      devNew7: (await q("SELECT COUNT(*) c FROM devs WHERE first_seen>?1", Date.now() - 7 * 86400000)).c,
      devAct7: (await q("SELECT COUNT(*) c FROM devs WHERE last_seen>?1", Date.now() - 7 * 86400000)).c,
      accTotal: (await q("SELECT COUNT(*) c FROM accounts")).c,
      accNew7: (await q("SELECT COUNT(*) c FROM accounts WHERE created>?1", Date.now() - 7 * 86400000)).c,
      sales30: await q("SELECT COUNT(*) n, COALESCE(SUM(price),0) s FROM codes WHERE price>0 AND made_at>?1", Date.now() - 30 * 86400000),
      salesAll: await q("SELECT COUNT(*) n, COALESCE(SUM(price),0) s FROM codes WHERE price>0"),
      bySrc: (await env.DB.prepare("SELECT CASE WHEN code LIKE 'BZ-%' THEN 'bazaar' WHEN code LIKE 'MK-%' THEN 'myket' ELSE 'other' END src, COUNT(*) n, COALESCE(SUM(price),0) s, COALESCE(SUM(CASE WHEN made_at>?1 THEN 1 ELSE 0 END),0) n30, COALESCE(SUM(CASE WHEN made_at>?1 THEN price ELSE 0 END),0) s30 FROM codes WHERE price>0 GROUP BY src").bind(Date.now() - 30 * 86400000).all()).results,
      expiring: (await env.DB.prepare("SELECT dev, until FROM sub WHERE until>?1 AND until<?2 ORDER BY until LIMIT 30").bind(Date.now(), Date.now() + 7 * 86400000).all()).results,
    });
  }
  return err("دستور نامعتبر", 400);
}

const PRIVACY_HTML = `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>سیاست حریم خصوصی — هوش مصنوعی هوشیار</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:720px;margin:0 auto;padding:20px;line-height:2;color:#1c1b2e;background:#fafaff}h1{font-size:22px}h2{font-size:17px;margin-top:26px;color:#4b3fd1}li{margin:4px 0}small{color:#666}</style>
<h1>سیاست حریم خصوصی «هوش مصنوعی هوشیار»</h1>
<small>آخرین به‌روزرسانی: آبان ۱۴۰۵</small>
<h2>چه اطلاعاتی جمع‌آوری می‌شود</h2>
<ul>
<li><b>شناسه‌ی تصادفی دستگاه:</b> فقط برای اعمال سهمیه‌ی روزانه و بررسی اشتراک. به نام یا شماره‌ی شما وصل نیست.</li>
<li><b>ورودی بخش‌های هوش مصنوعی:</b> متن، صدا یا تصویری که برای چت، ساخت تصویر، ترجمه، صدا و مانند آن می‌فرستید، برای پردازش به سرور ما و سرویس‌های هوش مصنوعی طرف‌قرارداد ارسال می‌شود.</li>
<li><b>حساب کاربری (اختیاری):</b> فقط اگر برای خرید یا بازیابی اشتراک وارد شوید؛ شناسه‌ی حساب تلگرام (و نام کاربری آن) یا ایمیل شما برای ورود و نگه‌داری اشتراک ذخیره می‌شود.</li>
<li><b>اطلاعات خرید:</b> شناسه‌ی محصول و توکن خرید برای تأیید پرداخت و فعال‌سازی اشتراک.</li>
<li><b>کد اشتراک:</b> هنگام فعال‌سازی برای تأیید اعتبار ارسال می‌شود.</li>
</ul>
<h2>چه اطلاعاتی جمع‌آوری نمی‌شود</h2>
<ul>
<li>شماره‌ی تلفن، مخاطبین، پیامک یا موقعیت مکانی.</li>
<li>فایل‌هایی که در ابزارهای محلی استفاده می‌شوند (حذف اشیاء، اسکن و PDF، فشرده‌سازی، QR و کارت ویزیت، عکس پاسپورتی، بهبود کیفیت، ویرایش استوری)؛ این پردازش‌ها فقط روی گوشی شما انجام می‌شود.</li>
<li>تاریخچه‌ی چت‌ها و ساخته‌های شما روی سرور ما ذخیره نمی‌شود؛ فقط روی خود گوشی می‌ماند.</li>
</ul>
<h2>دسترسی‌ها</h2>
<ul><li><b>میکروفون:</b> فقط هنگام استفاده از چت صوتی و ابزارهای صدا.</li><li><b>دوربین:</b> فقط هنگام گرفتن عکس برای ابزارها.</li><li><b>ذخیره‌سازی:</b> برای ذخیره‌ی خروجی‌ها در گالری و پوشه‌ی دانلود.</li><li><b>اعلان:</b> برای یادآور برنامه‌ریز.</li></ul>
<h2>اشخاص ثالث</h2>
<p>درخواست‌های هوش مصنوعی ممکن است توسط ارائه‌دهندگانی مانند Google و Groq پردازش شوند و تابع سیاست‌های آن‌ها هستند. پرداخت‌ها از طریق کافه‌بازار (یا مارکت‌های دیگر) انجام می‌شود و اطلاعات کارت بانکی شما در اختیار ما قرار نمی‌گیرد.</p>
<h2>حذف اطلاعات</h2>
<p>برای حذف شناسه‌ی دستگاه یا حساب خود از سرور، از بخش «تماس با ما» داخل اپ پیام بدهید.</p>
<h2>تماس</h2>
<p>سازنده: نوید سالاری — از بخش «تماس با ما» داخل اپ یا از طریق تلگرام: <a href="https://t.me/na112233vi">@na112233vi</a></p>
</html>`;
// ───────── نسخهٔ وب (PWA) برای آیفون و هر مرورگر ─────────
const WEB_HTML = "<!doctype html>\n<html lang=\"fa\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<title>هوش مصنوعی هوشیار</title>\n<meta name=\"theme-color\" content=\"#7c6cff\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-title\" content=\"هوشیار\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<link rel=\"manifest\" href=\"/app/manifest.json\">\n<link rel=\"apple-touch-icon\" href=\"/app/icon.png\">\n<link rel=\"icon\" href=\"/app/icon.png\">\n<style>\n:root{--bg:#f4f3ff;--card:#fff;--ink:#1c1b2e;--mut:#6b6a85;--pri:#6c5ce7;--pri2:#3fa2f7;--user:#6c5ce7;--ai:#e9e7ff;--line:#e2e0f5;--err:#ffe3e6;--errt:#8a1c2b}\n@media (prefers-color-scheme:dark){:root{--bg:#12111f;--card:#1c1b2e;--ink:#eceaff;--mut:#9d9bb8;--ai:#26244a;--line:#2e2c52;--err:#3a1620;--errt:#ffb3be}}\n*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\nhtml,body{height:100%;margin:0}\nbody{background:var(--bg);color:var(--ink);font-family:Vazirmatn,Tahoma,\"Segoe UI\",system-ui,sans-serif;font-size:16px;line-height:1.7;display:flex;flex-direction:column;overscroll-behavior:none}\nheader{padding:calc(env(safe-area-inset-top) + 10px) 14px 10px;background:linear-gradient(135deg,var(--pri),var(--pri2));color:#fff;display:flex;align-items:center;gap:8px}\nheader h1{font-size:17px;margin:0;flex:1}\nheader button,header select{background:rgba(255,255,255,.2);color:#fff;border:0;border-radius:12px;padding:7px 11px;font:inherit;font-size:14px}\nheader select option{color:#000}\n#msgs{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px;-webkit-overflow-scrolling:touch}\n.m{max-width:88%;padding:10px 14px;border-radius:18px;word-wrap:break-word;overflow-wrap:anywhere}\n.m.u{align-self:flex-start;background:var(--user);color:#fff;border-bottom-right-radius:6px}\n.m.a{align-self:flex-end;background:var(--ai);border-bottom-left-radius:6px}\n.m.e{align-self:center;background:var(--err);color:var(--errt);font-size:14px}\n.m p{margin:0 0 8px}.m p:last-child{margin:0}\n.m pre{direction:ltr;text-align:left;background:rgba(0,0,0,.12);padding:10px;border-radius:10px;overflow-x:auto;font-size:13px;margin:6px 0}\n.m code{direction:ltr;unicode-bidi:embed;background:rgba(0,0,0,.1);padding:1px 5px;border-radius:5px;font-size:.92em}\n.m pre code{background:none;padding:0}\n.m ul,.m ol{margin:4px 0 8px;padding-inline-start:22px}\n.cp{font-size:12px;color:var(--mut);background:none;border:0;padding:2px 0;margin-top:4px}\n.hint{text-align:center;color:var(--mut);font-size:14px;margin:auto;padding:20px}\n.hint b{display:block;font-size:20px;color:var(--ink);margin-bottom:6px}\n#bar{padding:8px 10px calc(env(safe-area-inset-bottom) + 8px);background:var(--card);border-top:1px solid var(--line);display:flex;gap:8px;align-items:flex-end}\n#inp{flex:1;resize:none;border:1px solid var(--line);background:var(--bg);color:var(--ink);border-radius:20px;padding:10px 14px;font:inherit;max-height:140px;min-height:44px;outline:none}\n#send{width:46px;height:46px;border-radius:50%;border:0;background:linear-gradient(135deg,var(--pri),var(--pri2));color:#fff;font-size:20px;flex:none}\n#send:disabled{opacity:.5}\n.sheet{position:fixed;inset:0;background:rgba(0,0,0,.45);display:none;align-items:flex-end;z-index:9}\n.sheet.on{display:flex}\n.box{background:var(--card);width:100%;border-radius:22px 22px 0 0;padding:18px 16px calc(env(safe-area-inset-bottom) + 18px);max-height:85%;overflow:auto}\n.box h2{margin:0 0 8px;font-size:18px}\n.box input{width:100%;padding:11px 14px;border-radius:14px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;direction:ltr;text-align:center;letter-spacing:1px}\n.box button.b{width:100%;margin-top:8px;padding:11px;border:0;border-radius:14px;background:var(--pri);color:#fff;font:inherit}\n.box button.c{width:100%;margin-top:6px;padding:10px;border:0;border-radius:14px;background:none;color:var(--mut);font:inherit}\n.st{color:var(--mut);font-size:14px;margin:6px 0 12px}\n#inst{display:none;margin:8px 12px 0;padding:10px 12px;border-radius:14px;background:var(--card);border:1px solid var(--line);font-size:13.5px;color:var(--mut)}\n#inst button{float:left;background:none;border:0;color:var(--mut);font-size:16px}\n\nnav{display:flex;background:var(--card);border-top:1px solid var(--line);padding-bottom:env(safe-area-inset-bottom)}\nnav button{flex:1;border:0;background:none;color:var(--mut);padding:9px 0 7px;font:inherit;font-size:13px}\nnav button.on{color:var(--pri);font-weight:700}\nnav button span{display:block;font-size:20px;line-height:1.2}\n#tools,#tool{flex:1;overflow-y:auto;padding:14px;display:none;-webkit-overflow-scrolling:touch}\n.tg{display:grid;grid-template-columns:1fr 1fr;gap:10px}\n.tc{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:14px 12px;text-align:right;font:inherit;color:var(--ink)}\n.tc b{display:block;margin:2px 0}.tc small{color:var(--mut);font-size:12.5px;line-height:1.5;display:block}\n.tc .ic{font-size:26px}\n.fl{display:block;margin:12px 0 4px;font-size:14px;color:var(--mut)}\n.fi,.fs{width:100%;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:14px;padding:10px 12px;font:inherit}\ntextarea.fi{min-height:110px;resize:vertical}\n.go{width:100%;margin-top:14px;padding:12px;border:0;border-radius:16px;background:linear-gradient(135deg,var(--pri),var(--pri2));color:#fff;font:inherit;font-weight:700}\n.go:disabled{opacity:.55}\n.res{margin-top:14px;background:var(--ai);border-radius:16px;padding:12px 14px;display:none}\n.res img{max-width:100%;border-radius:12px;display:block;margin:0 auto 8px}\n.res a.dl{display:inline-block;margin-top:6px;font-size:14px}\n.bk{background:none;border:0;color:var(--pri);font:inherit;padding:0 0 8px}\n.pv{max-width:100%;max-height:220px;border-radius:12px;margin-top:8px;display:none}\n</style>\n</head>\n<body>\n<header>\n  <h1>هوشیار</h1>\n  <select id=\"per\" aria-label=\"شخصیت\"></select>\n  <button id=\"new\" title=\"گفتگوی تازه\">＋</button>\n  <button id=\"acc\" title=\"اشتراک\">⭐</button>\n</header>\n<div id=\"inst\"><button id=\"instx\">✕</button>برای نصب روی آیفون: دکمهٔ <b>اشتراک‌گذاری</b> (مربع با فلش) را بزن و <b>Add to Home Screen</b> را انتخاب کن.</div>\n<div id=\"msgs\"></div>\n<div id=\"tools\"></div>\n<div id=\"tool\"></div>\n<div id=\"bar\">\n  <textarea id=\"inp\" rows=\"1\" placeholder=\"پیامت را بنویس…\"></textarea>\n  <button id=\"send\" aria-label=\"ارسال\">➤</button>\n</div>\n<nav><button id=\"n1\" class=\"on\"><span>💬</span>گفتگو</button><button id=\"n2\"><span>🧰</span>ابزارها</button></nav>\n<div class=\"sheet\" id=\"sh\"><div class=\"box\">\n  <h2>اشتراک و سهمیه</h2>\n  <div class=\"st\" id=\"st\">در حال دریافت…</div>\n  <input id=\"code\" placeholder=\"XXXX-XXXX-XXXX\" autocomplete=\"off\" autocapitalize=\"characters\">\n  <button class=\"b\" id=\"red\">فعال‌سازی کد اشتراک</button>\n  <div class=\"st\" id=\"rm\"></div>\n  <div class=\"st\">خرید اشتراک: از داخل اپ اندروید (بازار / مایکت) یا پیام در تلگرام <span dir=\"ltr\">@na112233vi</span></div>\n  <button class=\"c\" id=\"cl\">بستن</button>\n</div></div>\n<script>\n(function(){\n\"use strict\";\nvar $=function(i){return document.getElementById(i)};\nvar PERS=[\n [\"دستیار عمومی\",\"You are a helpful, friendly and smart assistant.\"],\n [\"معلم صبور\",\"You are a patient teacher. Explain step by step with simple examples and check understanding.\"],\n [\"برنامه‌نویس\",\"You are a senior software engineer. Give correct, clean code with brief explanations.\"],\n [\"نویسنده خلاق\",\"You are a creative writer with a vivid and elegant style.\"],\n [\"مشاور کسب‌وکار\",\"You are a pragmatic business and marketing consultant. Give actionable advice.\"],\n [\"مربی زبان\",\"You are a language coach. Gently correct mistakes and give useful examples.\"]\n];\nvar BASE=\"Always answer in the same language the user writes in (default to Persian). Keep answers clear. Use simple markdown (bold, lists, code blocks) when helpful. \";\nvar mem={};\nfunction ls(k,v){try{if(v===undefined)return localStorage.getItem(k);localStorage.setItem(k,v)}catch(e){if(v===undefined)return mem[k]||null;mem[k]=v}}\nvar hid=ls(\"hid\");\nif(!hid||!/^[A-Za-z0-9-]{16,64}$/.test(hid)){var a=new Uint8Array(16);crypto.getRandomValues(a);hid=\"web\"+Array.prototype.map.call(a,function(x){return(\"0\"+x.toString(16)).slice(-2)}).join(\"\");ls(\"hid\",hid)}\nvar hist=[];try{hist=JSON.parse(ls(\"hist\")||\"[]\")}catch(e){}\nif(!Array.isArray(hist))hist=[];\nvar per=+ls(\"per\")||0; if(per<0||per>=PERS.length)per=0;\nvar busy=false,ctl=null;\nvar sel=$(\"per\");PERS.forEach(function(p,i){var o=document.createElement(\"option\");o.value=i;o.textContent=p[0];sel.appendChild(o)});sel.value=per;\nsel.onchange=function(){per=+sel.value;ls(\"per\",String(per))};\nfunction save(){try{ls(\"hist\",JSON.stringify(hist.slice(-40)))}catch(e){}}\n// رندر امن مارک‌داون ساده (بدون innerHTML)\nfunction inline(el,t){\n var re=/(\\*\\*[^*]+\\*\\*|`[^`]+`)/g,last=0,m;\n while((m=re.exec(t))){\n  if(m.index>last)el.appendChild(document.createTextNode(t.slice(last,m.index)));\n  var s=m[0],n;\n  if(s[0]===\"`\"){n=document.createElement(\"code\");n.textContent=s.slice(1,-1)}\n  else{n=document.createElement(\"strong\");n.textContent=s.slice(2,-2)}\n  el.appendChild(n);last=m.index+s.length;\n }\n if(last<t.length)el.appendChild(document.createTextNode(t.slice(last)));\n}\nfunction render(el,text){\n el.textContent=\"\";\n var lines=text.split(\"\\n\"),i=0;\n while(i<lines.length){\n  var l=lines[i];\n  if(/^```/.test(l)){var buf=[];i++;while(i<lines.length&&!/^```/.test(lines[i])){buf.push(lines[i]);i++}i++;\n   var pre=document.createElement(\"pre\"),c=document.createElement(\"code\");c.textContent=buf.join(\"\\n\");pre.appendChild(c);el.appendChild(pre);continue}\n  if(/^\\s*([-*•]|\\d+[.)])\\s+/.test(l)){\n   var ord=/^\\s*\\d+[.)]/.test(l),list=document.createElement(ord?\"ol\":\"ul\");\n   while(i<lines.length&&/^\\s*([-*•]|\\d+[.)])\\s+/.test(lines[i])){var li=document.createElement(\"li\");inline(li,lines[i].replace(/^\\s*([-*•]|\\d+[.)])\\s+/,\"\"));list.appendChild(li);i++}\n   el.appendChild(list);continue}\n  if(l.trim()===\"\"){i++;continue}\n  var p=document.createElement(\"p\"),hm=/^#{1,4}\\s+(.*)/.exec(l);\n  if(hm){var b=document.createElement(\"strong\");inline(b,hm[1]);p.appendChild(b)}else inline(p,l);\n  el.appendChild(p);i++;\n }\n}\nvar box=$(\"msgs\");\nfunction scroll(){box.scrollTop=box.scrollHeight}\nfunction add(role,text){\n var d=document.createElement(\"div\");d.className=\"m \"+role;\n if(role===\"u\"||role===\"e\")d.textContent=text;else render(d,text);\n box.appendChild(d);scroll();return d;\n}\nfunction addCopy(d,text){\n var b=document.createElement(\"button\");b.className=\"cp\";b.textContent=\"📋 کپی\";\n b.onclick=function(){try{navigator.clipboard.writeText(text);b.textContent=\"کپی شد ✓\"}catch(e){b.textContent=\"کپی نشد\"}};\n d.appendChild(b);\n}\nfunction welcome(){\n box.textContent=\"\";\n if(!hist.length){var h=document.createElement(\"div\");h.className=\"hint\";var b=document.createElement(\"b\");b.textContent=\"سلام! 👋\";h.appendChild(b);h.appendChild(document.createTextNode(\"هر چی می‌خوای بپرس. گفتگوها فقط روی همین دستگاه ذخیره می‌شن.\"));box.appendChild(h);return}\n hist.forEach(function(m){var d=add(m.role===\"user\"?\"u\":\"a\",m.content);if(m.role!==\"user\")addCopy(d,m.content)});\n}\nfunction setBusy(b){busy=b;$(\"send\").textContent=b?\"■\":\"➤\"}\nasync function send(){\n if(busy){if(ctl)ctl.abort();return}\n var t=$(\"inp\").value.trim();if(!t)return;\n $(\"inp\").value=\"\";$(\"inp\").style.height=\"\";\n if(!hist.length)box.textContent=\"\";\n hist.push({role:\"user\",content:t});add(\"u\",t);\n var rep=add(\"a\",\"…\"),acc=\"\";\n setBusy(true);ctl=new AbortController();\n var msgs=[{role:\"system\",content:BASE+PERS[per][1]}].concat(hist.slice(-20).map(function(m){return{role:m.role,content:m.content}}));\n try{\n  var r=await fetch(\"/v1/chat/completions\",{method:\"POST\",signal:ctl.signal,headers:{\"content-type\":\"application/json\",authorization:\"Bearer \"+hid,\"X-Feature\":\"chat\"},body:JSON.stringify({model:\"auto\",messages:msgs,stream:true,temperature:0.7})});\n  if(!r.ok){var tx=\"\",j=null;try{tx=await r.text();j=JSON.parse(tx)}catch(e){}\n   throw new Error((j&&j.error&&j.error.message)||(\"خطا (\"+r.status+\")\"))}\n  var ct=r.headers.get(\"content-type\")||\"\";\n  if(ct.indexOf(\"text/event-stream\")<0){var jj=await r.json();acc=(jj.choices&&jj.choices[0]&&jj.choices[0].message&&jj.choices[0].message.content)||\"\";render(rep,acc)}\n  else{\n   var rd=r.body.getReader(),dec=new TextDecoder(),buf=\"\";\n   for(;;){var x=await rd.read();if(x.done)break;buf+=dec.decode(x.value,{stream:true});\n    var parts=buf.split(\"\\n\");buf=parts.pop();\n    for(var k=0;k<parts.length;k++){var ln=parts[k].trim();if(ln.indexOf(\"data:\")!==0)continue;var dt=ln.slice(5).trim();if(dt===\"[DONE]\")continue;\n     try{var o=JSON.parse(dt),dl=o.choices&&o.choices[0]&&o.choices[0].delta&&o.choices[0].delta.content;if(dl){acc+=dl;render(rep,acc);scroll()}}catch(e){}}\n   }\n  }\n  if(!acc)throw new Error(\"پاسخی دریافت نشد. دوباره امتحان کن.\");\n  hist.push({role:\"assistant\",content:acc});save();addCopy(rep,acc);\n }catch(e){\n  if(e&&e.name===\"AbortError\"){if(acc){hist.push({role:\"assistant\",content:acc});save();addCopy(rep,acc)}else rep.remove()}\n  else{rep.className=\"m e\";rep.textContent=(e&&e.message)||\"خطای شبکه. دوباره امتحان کن.\";hist.pop();save()}\n }\n setBusy(false);ctl=null;scroll();\n}\n$(\"send\").onclick=send;\n$(\"inp\").addEventListener(\"input\",function(){this.style.height=\"auto\";this.style.height=Math.min(this.scrollHeight,140)+\"px\"});\n$(\"new\").onclick=function(){if(busy)return;hist=[];save();welcome()};\nasync function api(path,body){\n var r=await fetch(path,{method:body?\"POST\":\"GET\",headers:{authorization:\"Bearer \"+hid,\"content-type\":\"application/json\"},body:body?JSON.stringify(body):undefined});\n var j=await r.json().catch(function(){return{}});\n if(!r.ok)throw new Error((j.error&&j.error.message)||\"خطا\");\n return j;\n}\nasync function loadMe(){\n $(\"st\").textContent=\"در حال دریافت…\";\n try{var j=await api(\"/v1/me\");\n  var s=j.plan===\"paid\"?(\"✅ اشتراک فعال تا \"+new Date(j.until).toLocaleDateString(\"fa-IR\")):\"طرح رایگان\";\n  s+=\" · چت امروز: \"+(j.chat?j.chat[0]+\" از \"+j.chat[1]:\"-\");\n  $(\"st\").textContent=s;\n }catch(e){$(\"st\").textContent=e.message}\n}\n$(\"acc\").onclick=function(){$(\"sh\").classList.add(\"on\");$(\"rm\").textContent=\"\";loadMe()};\n$(\"cl\").onclick=function(){$(\"sh\").classList.remove(\"on\")};\n$(\"sh\").onclick=function(e){if(e.target===$(\"sh\"))$(\"sh\").classList.remove(\"on\")};\n$(\"red\").onclick=async function(){\n var c=$(\"code\").value.trim();if(!c)return;\n $(\"rm\").textContent=\"…\";\n try{var j=await api(\"/v1/redeem\",{code:c});$(\"rm\").textContent=\"فعال شد ✅ تا \"+new Date(j.until).toLocaleDateString(\"fa-IR\");$(\"code\").value=\"\";loadMe()}\n catch(e){$(\"rm\").textContent=e.message}\n};\nvar ios=/iphone|ipad|ipod/i.test(navigator.userAgent),stand=window.navigator.standalone||matchMedia(\"(display-mode: standalone)\").matches;\nif(ios&&!stand&&!ls(\"instx\")){$(\"inst\").style.display=\"block\"}\n$(\"instx\").onclick=function(){$(\"inst\").style.display=\"none\";ls(\"instx\",\"1\")};\nif(\"serviceWorker\" in navigator){try{navigator.serviceWorker.register(\"/app/sw.js\",{scope:\"/app/\"}).catch(function(){})}catch(e){}}\n\n// ───────── ابزارها ─────────\nvar FA=\"Reply in Persian (Farsi) unless the user clearly asks for another language. Be clear, practical and well organized. Use simple markdown (bold, bullet lists).\";\nvar LANGS=[\"فارسی|Persian\",\"انگلیسی|English\",\"عربی|Arabic\",\"ترکی استانبولی|Turkish\",\"آلمانی|German\",\"فرانسوی|French\",\"اسپانیایی|Spanish\",\"ایتالیایی|Italian\",\"روسی|Russian\",\"چینی|Chinese\",\"ژاپنی|Japanese\",\"کره‌ای|Korean\"];\nfunction idx(a){return a.map(function(x,i){return[x[0],i]})}\nfunction opts(list){return list.map(function(x){return Array.isArray(x)?x:[x,x]})}\nvar SUM=[[\"خلاصهٔ کوتاه\",\"Summarize the following in 3-4 clear sentences.\"],[\"نکات کلیدی\",\"Extract the 6-10 most important key points as a bullet list.\"],[\"خلاصهٔ کامل با تیتر\",\"Write a structured summary with short headings and bullet points covering all main ideas.\"],[\"سؤال و جواب\",\"Create 5 important questions about this text, each with a short answer.\"],[\"ساده‌سازی\",\"Rewrite the text in very simple words as if explaining to a 12-year-old.\"],[\"کارها و تاریخ‌ها\",\"Extract every action item, deadline, date, number and name mentioned, as a checklist.\"]];\nvar WRI=[[\"خلاصه‌سازی\",\"Summarize the text clearly in a few bullet points.\"],[\"بازنویسی رسمی\",\"Rewrite the text in a polished, formal tone.\"],[\"بازنویسی دوستانه\",\"Rewrite the text in a warm, friendly, casual tone.\"],[\"اصلاح نگارش\",\"Fix spelling, grammar and punctuation. Keep the meaning. Output only the corrected text.\"],[\"نوشتن ایمیل\",\"Turn the text/idea into a complete professional email with a subject line.\"],[\"کپشن اینستاگرام\",\"Write 3 catchy social media captions with fitting emojis and hashtags for this topic.\"],[\"شعر\",\"Write a short, beautiful poem about this topic.\"],[\"ایدهٔ محتوا\",\"Give 8 creative content ideas about this topic, each with one line of explanation.\"],[\"ساده‌سازی\",\"Explain the text in very simple words, as if to a 12-year-old.\"]];\nvar CAR=[[\"رزومه\",\"Write a professional one-page resume (CV) from the information below: summary, skills, experience, education, extra items. Use strong action wording and a clean structure.\"],[\"انگیزه‌نامه\",\"Write a convincing cover letter / motivation letter for the position described, based on the information below.\"],[\"نامهٔ اداری\",\"Write a formal Persian administrative letter (with subject, greeting, body, respectful closing) for the situation below.\"],[\"آماده‌سازی مصاحبه\",\"Prepare me for a job interview: list the 10 most likely questions for this role, a strong sample answer for each, and 5 smart questions I can ask the interviewer.\"],[\"بیو لینکدین و اینستا\",\"Write 3 versions (short, medium, long) of a professional bio for LinkedIn/Instagram from the information below, plus 5 skill keywords.\"],[\"ایمیل کاری\",\"Write a polished work email (subject line + body) for the situation below, in a formal version and a friendly version.\"]];\nvar BIZ=[[\"ایدهٔ استارتاپ\",\"Give 6 creative, realistic startup or side-business ideas for this field, each with target customer, how it earns money and the first step.\"],[\"اسم و شعار برند\",\"Suggest 10 memorable brand names (Persian and English options) and 5 catchy slogans for this business, with a one-line reason for the best three.\"],[\"طرح کسب‌وکار یک‌صفحه‌ای\",\"Write a one-page business plan: problem, solution, customers, revenue, marketing, costs, risks and a 3-month action plan.\"],[\"تقویم محتوای ۳۰ روزه\",\"Create a 30-day social media content calendar (one idea per day with post type and a short hook) for this business.\"],[\"متن آگهی و فروش\",\"Write 3 persuasive sales ad texts (short, medium, long) for this product/service with a clear call to action.\"],[\"پاسخ به نظر مشتری\",\"Write polite, professional replies to this customer message or complaint in 3 tones: formal, friendly, apologetic.\"]];\nvar MSUB=[[\"ریاضی\",\"mathematics (algebra, calculus, statistics, number theory)\"],[\"هندسه\",\"geometry\"],[\"فیزیک\",\"physics\"],[\"شیمی\",\"chemistry\"]];\nvar MLEV=[[\"دبستان\",\"elementary school\"],[\"متوسطه اول\",\"middle school (grades 7-9)\"],[\"متوسطه دوم\",\"high school (grades 10-12)\"],[\"کنکور\",\"Iranian university entrance exam (Konkur)\"],[\"دانشگاه\",\"undergraduate university\"]];\nfunction F(k,l,t,o,ph){return{k:k,l:l,t:t,o:o,ph:ph}}\nvar TOOLS=[\n {id:\"sum\",ic:\"📄\",t:\"خلاصه‌ساز\",d:\"متن بچسبان، خلاصه بگیر\",f:[F(\"m\",\"نوع خلاصه\",\"sel\",idx(SUM)),F(\"x\",\"متن\",\"area\",null,\"متن را اینجا بچسبان\")],\n  b:function(v){return{sys:FA,u:SUM[v.m][1]+\"\\n\\nTEXT:\\n\"+v.x.slice(0,12000),tp:0.3}}},\n {id:\"tr\",ic:\"🌐\",t:\"مترجم\",d:\"ترجمه بین ۱۲ زبان\",f:[F(\"a\",\"از\",\"sel\",LANGS.map(function(x,i){return[x.split(\"|\")[0],i]})),F(\"c\",\"به\",\"sel\",LANGS.map(function(x,i){return[x.split(\"|\")[0],i]})),F(\"x\",\"متن\",\"area\")],\n  def:{a:0,c:1},b:function(v){return{sys:\"You are a professional translator. Translate the user's text from \"+LANGS[v.a].split(\"|\")[1]+\" to \"+LANGS[v.c].split(\"|\")[1]+\". Keep meaning, tone and formatting. Output ONLY the translation, with no notes.\",u:v.x,tp:0.2}}},\n {id:\"wr\",ic:\"✍️\",t:\"دستیار نوشتن\",d:\"ایمیل، کپشن، بازنویسی، شعر…\",f:[F(\"m\",\"کار\",\"sel\",idx(WRI)),F(\"x\",\"متن یا موضوع\",\"area\")],\n  b:function(v){return{sys:WRI[v.m][1]+\" Reply in the same language as the user's text unless asked otherwise (default Persian).\",u:v.x,tp:0.8}}},\n {id:\"car\",ic:\"💼\",t:\"رزومه و نامه\",d:\"رزومه، انگیزه‌نامه، مصاحبه\",f:[F(\"m\",\"کار\",\"sel\",idx(CAR)),F(\"r\",\"عنوان شغل یا موضوع\",\"text\",null,\"مثلاً برنامه‌نویس اندروید\"),F(\"x\",\"اطلاعات خودت\",\"area\",null,\"سابقه، مهارت‌ها، تحصیلات یا توضیح موضوع نامه\")],\n  b:function(v){return{sys:FA+\" Use a polished, professional tone. Never invent facts the user did not give; use clear placeholders like [نام شرکت] where information is missing.\",u:CAR[v.m][1]+\"\\n\\nRole / topic: \"+v.r+\"\\n\\nInformation:\\n\"+v.x,tp:0.6}}},\n {id:\"biz\",ic:\"💡\",t:\"ایده‌ساز کسب‌وکار\",d:\"اسم، شعار، طرح و محتوا\",f:[F(\"m\",\"کار\",\"sel\",idx(BIZ)),F(\"x\",\"کسب‌وکار یا حوزه\",\"area\"),F(\"y\",\"مخاطب یا شهر (اختیاری)\",\"text\")],\n  b:function(v){return{sys:\"You are an experienced business and marketing consultant. \"+FA,u:BIZ[v.m][1]+\"\\n\\nBusiness / input: \"+v.x+(v.y?\"\\nAudience/location: \"+v.y:\"\"),tp:0.85}}},\n {id:\"rec\",ic:\"🍳\",t:\"آشپز هوشمند\",d:\"با مواد خونه غذا پیشنهاد بگیر\",f:[F(\"x\",\"مواد موجود\",\"area\",null,\"مثلاً مرغ، پیاز، برنج، گوجه\"),F(\"s\",\"سبک\",\"sel\",opts([\"ایرانی\",\"فرنگی\",\"سریع و ساده\",\"سالم و رژیمی\"])),F(\"p\",\"تعداد نفرات\",\"text\",null,\"مثلاً 4\")],\n  def:{p:\"4\"},b:function(v){return{sys:\"You are a friendly home chef. \"+FA+\" First suggest 3 dish names with one line each, then give the full recipe of the best one: ingredients with amounts for the given servings, numbered steps, cooking time and a rough calorie estimate. You may assume basic pantry items (salt, oil, water, common spices).\",u:\"Ingredients available: \"+v.x+\"\\nStyle: \"+v.s+\"\\nServings: \"+v.p,tp:0.8}}},\n {id:\"mat\",ic:\"➗\",t:\"ریاضی و علوم\",d:\"حل مسئله با توضیح مرحله‌به‌مرحله\",f:[F(\"s\",\"درس\",\"sel\",MSUB.map(function(x,i){return[x[0],i]})),F(\"l\",\"سطح\",\"sel\",MLEV.map(function(x,i){return[x[0],i]})),F(\"x\",\"صورت مسئله\",\"area\")],\n  def:{l:2},b:function(v){return{sys:\"You are a brilliant, patient teacher and problem solver specialised in \"+MSUB[v.s][1]+\". Student level: \"+MLEV[v.l][1]+\". Reply in Persian (Farsi). Write all mathematics as plain Unicode text (x², √x, π, ≤, ∫, Σ, a/b, x₁). NEVER use LaTeX, never use dollar signs or backslashes. Structure the answer with short markdown headings: **داده‌ها**, **خواسته**, **حل**, **پاسخ نهایی** (the final answer in bold). Number the steps. Double-check every calculation and, when possible, verify the result by substituting back. If the problem is ambiguous or data is missing, say which assumption you make.\",u:v.x,tp:0.2}}},\n {id:\"quiz\",ic:\"📝\",t:\"آزمون‌ساز\",d:\"تست بساز، پاسخ‌نامه بگیر\",f:[F(\"x\",\"موضوع یا متن درس\",\"area\"),F(\"n\",\"تعداد سؤال\",\"sel\",opts([\"5\",\"10\",\"15\"])),F(\"d\",\"سختی\",\"sel\",opts([\"آسان\",\"متوسط\",\"سخت\"]))],\n  b:function(v){return{sys:FA,u:\"Create \"+v.n+\" multiple-choice questions (4 options each, labelled الف تا د) in Persian about the topic or text below. Difficulty: \"+v.d+\". Put the answer key with a one-line explanation for each question at the END, after a line that says «پاسخ‌نامه».\\n\\nTOPIC/TEXT:\\n\"+v.x.slice(0,8000),tp:0.6}}},\n {id:\"plan\",ic:\"🗓️\",t:\"برنامه‌ریز\",d:\"هدف بده، برنامهٔ روزانه بگیر\",f:[F(\"x\",\"هدف\",\"area\",null,\"مثلاً قبولی کنکور تا ۶ ماه دیگر\"),F(\"n\",\"مدت (روز)\",\"text\",null,\"مثلاً 14\"),F(\"h\",\"وقت آزاد در روز (ساعت)\",\"text\",null,\"مثلاً 3\")],\n  def:{n:\"14\",h:\"3\"},b:function(v){return{sys:\"You are a practical planner. \"+FA,u:\"Create a realistic day-by-day plan in Persian for this goal: \"+v.x+\". Number of days: \"+v.n+\". Free time per day: \"+v.h+\" hours. Give a checklist for each day and a short motivation tip at the end.\",tp:0.6}}},\n {id:\"img\",ic:\"🎨\",t:\"ساخت نقاشی\",d:\"از متن تصویر بساز\",kind:\"img\"},\n {id:\"vis\",ic:\"🔍\",t:\"عکس‌خوان\",d:\"توضیح، متن‌خوانی و ترجمهٔ عکس\",kind:\"vis\"}\n];\nvar cur=null,tbusy=false;\nfunction show(v){[\"msgs\",\"tools\",\"tool\"].forEach(function(i){$(i).style.display=(i===v)?(i===\"msgs\"?\"flex\":\"block\"):\"none\"});$(\"bar\").style.display=(v===\"msgs\")?\"flex\":\"none\";$(\"n1\").className=(v===\"msgs\")?\"on\":\"\";$(\"n2\").className=(v!==\"msgs\")?\"on\":\"\"}\nfunction openTools(){\n var g=document.createElement(\"div\");g.className=\"tg\";\n TOOLS.forEach(function(t){var b=document.createElement(\"button\");b.className=\"tc\";\n  var i=document.createElement(\"span\");i.className=\"ic\";i.textContent=t.ic;var h=document.createElement(\"b\");h.textContent=t.t;var s=document.createElement(\"small\");s.textContent=t.d;\n  b.appendChild(i);b.appendChild(h);b.appendChild(s);b.onclick=function(){openTool(t)};g.appendChild(b)});\n $(\"tools\").textContent=\"\";$(\"tools\").appendChild(g);show(\"tools\");\n}\nfunction mk(tag,cls,txt){var e=document.createElement(tag);if(cls)e.className=cls;if(txt!==undefined)e.textContent=txt;return e}\nfunction openTool(t){\n cur=t;var box=$(\"tool\");box.textContent=\"\";\n var bk=mk(\"button\",\"bk\",\"→ همهٔ ابزارها\");bk.onclick=openTools;box.appendChild(bk);\n box.appendChild(mk(\"h2\",\"\",t.ic+\" \"+t.t));\n var inputs={};\n var res=mk(\"div\",\"res\");\n var go=mk(\"button\",\"go\",t.kind===\"img\"?\"بساز\":\"انجام بده\");\n var fields=t.f||[];\n if(t.kind===\"img\")fields=[F(\"x\",\"توضیح تصویر\",\"area\",null,\"مثلاً گربه‌ای با کلاه فضانوردی روی ماه\"),F(\"z\",\"اندازه\",\"sel\",[[\"مربع\",0],[\"عمودی\",1],[\"افقی\",2]])];\n if(t.kind===\"vis\")fields=[F(\"q\",\"می‌خواهی چه کار کنیم؟\",\"sel\",[[\"توضیح بده این عکس چیه\",0],[\"متن داخل عکس را بخوان\",1],[\"متن عکس را به فارسی ترجمه کن\",2],[\"مسئلهٔ داخل عکس را حل کن\",3],[\"سؤال دلخواه من\",4]]),F(\"x\",\"سؤال دلخواه (اگر انتخاب کردی)\",\"area\")];\n fields.forEach(function(f){\n  box.appendChild(mk(\"label\",\"fl\",f.l));var el;\n  if(f.t===\"sel\"){el=mk(\"select\",\"fs\");f.o.forEach(function(o,i){var op=document.createElement(\"option\");op.value=Array.isArray(o)?o[1]:o;op.textContent=Array.isArray(o)?o[0]:o;el.appendChild(op)})}\n  else if(f.t===\"area\"){el=mk(\"textarea\",\"fi\");el.placeholder=f.ph||\"\"}\n  else{el=mk(\"input\",\"fi\");el.placeholder=f.ph||\"\";el.type=\"text\"}\n  var dv=t.def&&t.def[f.k];if(dv!==undefined)el.value=dv;\n  box.appendChild(el);inputs[f.k]=el;\n });\n var file=null,pv=null;\n if(t.kind===\"vis\"){\n  box.appendChild(mk(\"label\",\"fl\",\"عکس\"));file=mk(\"input\",\"fi\");file.type=\"file\";file.accept=\"image/*\";box.appendChild(file);\n  pv=mk(\"img\",\"pv\");box.appendChild(pv);file.onchange=function(){if(file.files[0]){pv.src=URL.createObjectURL(file.files[0]);pv.style.display=\"block\"}};\n }\n box.appendChild(go);box.appendChild(res);\n go.onclick=async function(){\n  if(tbusy)return;\n  var v={};Object.keys(inputs).forEach(function(k){v[k]=inputs[k].value.trim()});\n  res.style.display=\"block\";res.textContent=\"…\";go.disabled=true;tbusy=true;\n  try{\n   if(t.kind===\"img\")await doImage(v,res);\n   else if(t.kind===\"vis\")await doVision(v,file,res);\n   else{\n    var must=t.f.filter(function(f){return f.t!==\"sel\"}).slice(-1)[0];\n    var main=v.x!==undefined?v.x:(must?v[must.k]:\"\");\n    if(!main&&t.id!==\"car\"){throw new Error(\"لطفاً متن را بنویس.\")}\n    var r=t.b(v);var acc=await chatStream([{role:\"system\",content:r.sys},{role:\"user\",content:r.u}],r.tp,function(a){render(res,a);});\n    res.textContent=\"\";render(res,acc);addCopy(res,acc);\n   }\n  }catch(e){res.textContent=(e&&e.message)||\"خطا\";}\n  go.disabled=false;tbusy=false;\n };\n show(\"tool\");\n}\nasync function chatStream(messages,temp,onDelta,extra){\n var r=await fetch(\"/v1/chat/completions\",{method:\"POST\",headers:{\"content-type\":\"application/json\",authorization:\"Bearer \"+hid},body:JSON.stringify({model:\"auto\",messages:messages,stream:true,temperature:temp||0.7,max_tokens:(extra&&extra.max)||3000})});\n if(!r.ok){var j=null;try{j=JSON.parse(await r.text())}catch(e){}throw new Error((j&&j.error&&j.error.message)||(\"خطا (\"+r.status+\")\"))}\n var acc=\"\",ct=r.headers.get(\"content-type\")||\"\";\n if(ct.indexOf(\"text/event-stream\")<0){var jj=await r.json();acc=(jj.choices&&jj.choices[0]&&jj.choices[0].message&&jj.choices[0].message.content)||\"\"}\n else{var rd=r.body.getReader(),dec=new TextDecoder(),buf=\"\";\n  for(;;){var x=await rd.read();if(x.done)break;buf+=dec.decode(x.value,{stream:true});var parts=buf.split(\"\\n\");buf=parts.pop();\n   for(var k=0;k<parts.length;k++){var ln=parts[k].trim();if(ln.indexOf(\"data:\")!==0)continue;var dt=ln.slice(5).trim();if(dt===\"[DONE]\")continue;\n    try{var o=JSON.parse(dt),dl=o.choices&&o.choices[0]&&o.choices[0].delta&&o.choices[0].delta.content;if(dl){acc+=dl;if(onDelta)onDelta(acc)}}catch(e){}}}}\n if(!acc)throw new Error(\"پاسخی دریافت نشد. دوباره امتحان کن.\");\n return acc;\n}\nasync function doImage(v,res){\n if(!v.x)throw new Error(\"توضیح تصویر را بنویس.\");\n var prompt=v.x;\n if(/[؀-ۿ]/.test(prompt)){try{var en=await chatStream([{role:\"system\",content:\"Translate the user's image idea into one vivid English image-generation prompt (max 60 words). Output ONLY the prompt.\"},{role:\"user\",content:prompt}],0.3,null,{max:200});prompt=en.trim().replace(/^[\"']|[\"']$/g,\"\")}catch(e){}}\n var sz=[[1024,1024],[832,1216],[1216,832]][+v.z||0];\n var r=await fetch(\"/v1/image\",{method:\"POST\",headers:{\"content-type\":\"application/json\",authorization:\"Bearer \"+hid},body:JSON.stringify({prompt:prompt,w:sz[0],h:sz[1]})});\n if(!r.ok){var j=null;try{j=await r.json()}catch(e){}throw new Error((j&&j.error&&j.error.message)||(\"خطا (\"+r.status+\")\"))}\n var url=URL.createObjectURL(await r.blob());\n res.textContent=\"\";var im=document.createElement(\"img\");im.src=url;res.appendChild(im);\n var a=mk(\"a\",\"dl\",\"⬇️ ذخیره تصویر\");a.href=url;a.download=\"hooshyar.jpg\";res.appendChild(a);\n}\nfunction readImg(file){return new Promise(function(ok,no){var im=new Image();im.onload=function(){var m=880,w=im.width,h=im.height,s=Math.min(1,m/Math.max(w,h));var c=document.createElement(\"canvas\");c.width=Math.round(w*s);c.height=Math.round(h*s);c.getContext(\"2d\").drawImage(im,0,0,c.width,c.height);ok(c.toDataURL(\"image/jpeg\",0.64).split(\",\")[1])};im.onerror=function(){no(new Error(\"عکس خوانده نشد.\"))};im.src=URL.createObjectURL(file)})}\nasync function upChunks(b64){\n var a=new Uint8Array(10);crypto.getRandomValues(a);var id=Array.prototype.map.call(a,function(x){return(\"0\"+x.toString(16)).slice(-2)}).join(\"\");\n var size=6144,i=0;\n for(var p=0;p<b64.length;p+=size,i++){\n  var part=b64.slice(p,p+size),ok=false;\n  for(var n=0;n<4&&!ok;n++){try{var r=await fetch(\"/v1/up?id=\"+id+\"&i=\"+i,{method:\"POST\",headers:{authorization:\"Bearer \"+hid},body:part});ok=r.ok}catch(e){}}\n  if(!ok)throw new Error(\"ارسال عکس ناموفق بود. دوباره امتحان کن.\");\n }\n return id;\n}\nasync function doVision(v,file,res){\n if(!file||!file.files[0])throw new Error(\"اول یک عکس انتخاب کن.\");\n var Q=[\"Describe this image in detail in Persian.\",\"Read all the text in this image exactly and write it out. Keep the original language and layout.\",\"Read the text in this image and translate it to Persian.\",\"Solve the problem shown in this image step by step in Persian. Write math as plain Unicode text, never LaTeX.\"];\n var q=+v.q<4?Q[+v.q]:(v.x||\"Describe this image in Persian.\");\n res.textContent=\"در حال ارسال عکس…\";\n var id=await upChunks(await readImg(file.files[0]));\n res.textContent=\"…\";\n var acc=await chatStream([{role:\"system\",content:FA},{role:\"user\",content:[{type:\"text\",text:q},{type:\"image_url\",image_url:{url:\"ref:\"+id}}]}],0.3,function(a){render(res,a)});\n res.textContent=\"\";render(res,acc);addCopy(res,acc);\n}\n$(\"n1\").onclick=function(){show(\"msgs\")};\n$(\"n2\").onclick=function(){openTools()};\nshow(\"msgs\");\nwelcome();\n})();\n</script>\n</body>\n</html>\n";
const WEB_MANIFEST = "{\"name\": \"هوش مصنوعی هوشیار\", \"short_name\": \"هوشیار\", \"lang\": \"fa\", \"dir\": \"rtl\", \"display\": \"standalone\", \"start_url\": \"/app/\", \"scope\": \"/app/\", \"background_color\": \"#12111f\", \"theme_color\": \"#7c6cff\", \"icons\": [{\"src\": \"/app/icon.png\", \"sizes\": \"180x180\", \"type\": \"image/png\", \"purpose\": \"any\"}]}";
const WEB_SW = "const C='hooshyar-web-1';\nself.addEventListener('install',e=>{self.skipWaiting()});\nself.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});\nself.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(u.origin!==location.origin||e.request.method!=='GET'||!u.pathname.startsWith('/app'))return;\ne.respondWith(fetch(e.request).then(r=>{if(r.ok){const c=r.clone();caches.open(C).then(x=>x.put(e.request,c))}return r}).catch(()=>caches.match(e.request).then(r=>r||caches.match('/app/'))))});\n";
const WEB_ICON = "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";
const LANDING_HTML = "<!doctype html>\n<html lang=\"fa\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>هوش مصنوعی هوشیار | چت، عکس، صدا و ابزارهای هوشمند به فارسی</title>\n<meta name=\"description\" content=\"هوشیار: دستیار هوش مصنوعی فارسی برای اندروید و آیفون. چت، چت صوتی، ویرایش و ساخت تصویر، مترجم، خلاصه‌ساز، رزومه‌ساز، ریاضی و ده‌ها ابزار دیگر. روزانه استفادهٔ رایگان.\">\n<meta name=\"theme-color\" content=\"#7c6cff\">\n<link rel=\"icon\" href=\"/app/icon.png\">\n<style>\n:root{--bg:#f6f5ff;--card:#fff;--ink:#1c1b2e;--mut:#64638a;--pri:#6c5ce7;--pri2:#3fa2f7;--line:#e4e2f7}\n@media (prefers-color-scheme:dark){:root{--bg:#12111f;--card:#1c1b2e;--ink:#eceaff;--mut:#a3a1c4;--line:#2e2c52}}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--ink);font-family:Vazirmatn,Tahoma,\"Segoe UI\",system-ui,sans-serif;line-height:1.9;font-size:16px}\na{color:var(--pri)}\n.w{max-width:960px;margin:0 auto;padding:0 18px}\n.hero{background:linear-gradient(135deg,var(--pri),var(--pri2));color:#fff;padding:44px 0 56px;text-align:center}\n.hero img{width:92px;height:92px;border-radius:22px;box-shadow:0 8px 24px rgba(0,0,0,.25)}\n.hero h1{font-size:30px;margin:14px 0 6px}\n.hero p{margin:0 auto;max-width:560px;font-size:17px;opacity:.96}\n.btns{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin-top:24px}\n.btn{display:inline-block;padding:12px 22px;border-radius:16px;background:#fff;color:#4a3fd0;text-decoration:none;font-weight:700}\n.btn.o{background:rgba(255,255,255,.18);color:#fff;border:1px solid rgba(255,255,255,.5)}\n.note{font-size:13px;opacity:.85;margin-top:10px}\nh2{font-size:22px;margin:38px 0 14px}\n.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}\n.c{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:14px 16px}\n.c b{display:block;margin-bottom:2px}\n.c span{color:var(--mut);font-size:14px}\n.st{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}\n.st .c{padding:18px}\ndetails{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:12px 16px;margin-bottom:10px}\nsummary{cursor:pointer;font-weight:700}\nfooter{margin:44px 0 28px;text-align:center;color:var(--mut);font-size:14px}\n</style>\n</head>\n<body>\n<div class=\"hero\"><div class=\"w\">\n  <img src=\"/app/icon.png\" alt=\"آیکون هوشیار\">\n  <h1>هوش مصنوعی هوشیار</h1>\n  <p>دستیار هوشمند فارسی: چت، چت صوتی، ساخت و ویرایش تصویر، ترجمه، خلاصه‌سازی و ده‌ها ابزار کاربردی دیگر، همه در یک اپ.</p>\n  <div class=\"btns\">\n    <a class=\"btn\" href=\"https://cafebazaar.ir/app/ir.hooshyar.app\" rel=\"noopener\">دانلود از کافه‌بازار</a>\n    <a class=\"btn\" href=\"https://myket.ir/app/ir.hooshyar.app\" rel=\"noopener\">دانلود از مایکت</a>\n    <a class=\"btn o\" href=\"/app\">نسخهٔ وب (آیفون و کامپیوتر)</a>\n  </div>\n  <div class=\"note\">هر روز مقداری استفادهٔ رایگان دارید. برای استفادهٔ بیشتر، اشتراک ماهانه موجود است.</div>\n</div></div>\n\n<div class=\"w\">\n<h2>چه کارهایی می‌شود کرد؟</h2>\n<div class=\"g\">\n  <div class=\"c\"><b>💬 چت هوشمند</b><span>گفتگو با شخصیت‌های مختلف: معلم، برنامه‌نویس، نویسنده، مشاور کسب‌وکار و مربی زبان.</span></div>\n  <div class=\"c\"><b>🎙️ چت صوتی</b><span>حرف بزنید و جواب را بشنوید.</span></div>\n  <div class=\"c\"><b>🖼️ ساخت و ویرایش تصویر</b><span>ساخت تصویر از متن، کارتونی کردن، افزایش کیفیت، حذف اشیاء.</span></div>\n  <div class=\"c\"><b>🌐 مترجم هوشمند</b><span>ترجمه بین ۱۲ زبان زنده.</span></div>\n  <div class=\"c\"><b>📝 دستیار نوشتن</b><span>خلاصه، ایمیل، کپشن، رزومه، انگیزه‌نامه و نامهٔ اداری.</span></div>\n  <div class=\"c\"><b>➗ ریاضی و علوم</b><span>حل مسئله، هندسه، فیزیک، شیمی و ماشین‌حساب.</span></div>\n  <div class=\"c\"><b>📚 یادگیری</b><span>آزمون‌ساز، خلاصه‌ساز، برنامه‌ریز و مربی زبان.</span></div>\n  <div class=\"c\"><b>🧰 ابزارهای روزمره</b><span>اسکن به PDF، فشرده‌ساز عکس، QR کد، عکس پاسپورتی و آشپز هوشمند.</span></div>\n</div>\n\n<h2>برای هر دستگاه</h2>\n<div class=\"st\">\n  <div class=\"c\"><b>📱 اندروید</b><span>همهٔ امکانات در اپ کامل. از کافه‌بازار یا مایکت نصب کنید.</span></div>\n  <div class=\"c\"><b>🍎 آیفون و کامپیوتر</b><span>نسخهٔ وب با چت متنی. در Safari آدرس <a href=\"/app\">hooshyarchat.ir/app</a> را باز کنید، سپس «اشتراک‌گذاری ← Add to Home Screen». امکانات نسخهٔ وب هنوز کمتر از اپ اندروید است.</span></div>\n</div>\n\n<h2>سؤالات متداول</h2>\n<details><summary>رایگان است؟</summary><p>هر روز مقداری استفادهٔ رایگان دارید. برای سقف بیشتر، اشتراک ماهانه از داخل اپ (بازار یا مایکت) یا با کد اشتراک فعال می‌شود.</p></details>\n<details><summary>روی آیفون هم کار می‌کند؟</summary><p>اپ اختصاصی آیفون نداریم، ولی نسخهٔ وب چت روی آیفون و کامپیوتر کار می‌کند و مثل اپ روی صفحهٔ اصلی نصب می‌شود.</p></details>\n<details><summary>آیا گفتگوهای من ذخیره می‌شوند؟</summary><p>در نسخهٔ وب، گفتگوها فقط روی خود دستگاه شما ذخیره می‌شوند. جزئیات بیشتر در <a href=\"/privacy\">سیاست حریم خصوصی</a> آمده است.</p></details>\n<details><summary>پشتیبانی و خرید اشتراک</summary><p>تلگرام: <a href=\"https://t.me/na112233vi\">@na112233vi</a> · ایمیل: <a href=\"mailto:navidsalary55@gmail.com\">navidsalary55@gmail.com</a></p></details>\n</div>\n\n<footer>\n  <a href=\"/privacy\">حریم خصوصی</a> · ساختهٔ نوید سالاری\n</footer>\n</body>\n</html>\n";
const WEB_VOICE = "<!doctype html><html lang=\"fa\" dir=\"rtl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><meta name=\"theme-color\" content=\"#6c5ce7\"><title>چت صوتی هوشیار</title>\n<style>\n:root{--bg:#f6f5ff;--ink:#1d1b3a;--mut:#6b6a88;--pri:#6c5ce7;--card:#fff;--me:#6c5ce7;--bot:#ecebff}\n@media(prefers-color-scheme:dark){:root{--bg:#14132a;--ink:#f0efff;--mut:#a3a2c4;--card:#1f1e3d;--bot:#2a2950}}\n*{box-sizing:border-box}html,body{height:100%;margin:0}\nbody{background:var(--bg);color:var(--ink);font-family:Vazirmatn,Tahoma,system-ui,sans-serif;display:flex;flex-direction:column;line-height:1.7}\nheader{padding:14px 16px 6px;display:flex;align-items:center;gap:10px}\nheader h1{font-size:18px;margin:0;flex:1}\nselect{background:var(--card);color:var(--ink);border:1px solid #8884;border-radius:10px;padding:6px 8px;font:inherit;font-size:14px}\n#log{flex:1;overflow:auto;padding:8px 14px;display:flex;flex-direction:column;gap:8px}\n.b{max-width:85%;padding:10px 14px;border-radius:16px;font-size:15px;white-space:pre-wrap;word-break:break-word}\n.me{align-self:flex-start;background:var(--me);color:#fff}.bot{align-self:flex-end;background:var(--bot)}\n.hint{color:var(--mut);font-size:13px;text-align:center;padding:10px 20px}\nfooter{padding:8px 16px calc(14px + env(safe-area-inset-bottom));text-align:center}\n#st{min-height:24px;color:var(--mut);font-size:14px;margin-bottom:8px}\n#btn{width:96px;height:96px;border-radius:50%;border:0;background:linear-gradient(135deg,#7b6cff,#3fa9ff);color:#fff;font-size:38px;box-shadow:0 8px 24px #6c5ce766}\n#btn.on{background:linear-gradient(135deg,#ff6fb1,#ff9a62);animation:p 1.4s infinite}\n#btn.talk{background:linear-gradient(135deg,#12c2a7,#2ec4f1)}\n@keyframes p{50%{transform:scale(1.07)}}\nlabel{font-size:13px;color:var(--mut);display:inline-flex;gap:6px;align-items:center;margin-top:10px}\n</style></head><body>\n<header><h1>🎙️ چت صوتی هوشیار</h1><select id=\"lng\"><option value=\"fa-IR\">فارسی</option><option value=\"en-US\">English</option><option value=\"ar-SA\">العربية</option><option value=\"tr-TR\">Türkçe</option><option value=\"de-DE\">Deutsch</option><option value=\"fr-FR\">Français</option><option value=\"es-ES\">Español</option><option value=\"ru-RU\">Русский</option></select></header>\n<div id=\"log\"><div class=\"hint\">دکمه را بزن و حرف بزن. تشخیص و خواندن صدا با خود گوگل/گوشی انجام می‌شود و فقط متن کوتاه به سرور می‌رود؛ بدون فیلترشکن هم کار می‌کند.</div></div>\n<footer><div id=\"st\">آماده</div><button id=\"btn\" aria-label=\"شروع\">🎤</button><br>\n<label><input type=\"checkbox\" id=\"srv\"> صدای سرور (کیفیت بهتر، کمی کندتر)</label></footer>\n<script>\n(function(){\n\"use strict\";\nfunction ls(k,v){try{if(v===undefined)return localStorage.getItem(k);localStorage.setItem(k,v)}catch(e){return null}}\nvar hid=ls(\"hid\");\nvar m=/[#&]d=([A-Za-z0-9-]{16,64})/.exec(location.hash);\nif(m){hid=m[1];ls(\"hid\",hid)}\nif(!hid||!/^[A-Za-z0-9-]{16,64}$/.test(hid)){var a=new Uint8Array(16);crypto.getRandomValues(a);hid=\"web\"+Array.prototype.map.call(a,function(x){return(\"0\"+x.toString(16)).slice(-2)}).join(\"\");ls(\"hid\",hid)}\nvar $=function(i){return document.getElementById(i)};\nvar SR=window.SpeechRecognition||window.webkitSpeechRecognition;\nvar log=$(\"log\"),st=$(\"st\"),btn=$(\"btn\"),lng=$(\"lng\"),srv=$(\"srv\");\nvar active=false,rec=null,hist=[],q=[],pumping=false,streamDone=true,voices=[],audio=new Audio(),fails=0;\nif(ls(\"vlang\"))lng.value=ls(\"vlang\");\nsrv.checked=ls(\"srv\")===\"1\";\nsrv.onchange=function(){ls(\"srv\",srv.checked?\"1\":\"0\")};\nlng.onchange=function(){ls(\"vlang\",lng.value);if(active){stop();}};\nfunction setSt(t){st.textContent=t}\nfunction add(cls,t){var d=document.createElement(\"div\");d.className=\"b \"+cls;d.textContent=t;var h=log.querySelector(\".hint\");if(h)h.remove();log.appendChild(d);log.scrollTop=log.scrollHeight;return d}\nfunction loadVoices(){try{voices=speechSynthesis.getVoices()||[]}catch(e){voices=[]}}\nloadVoices();try{speechSynthesis.onvoiceschanged=loadVoices}catch(e){}\nfunction voiceFor(l){var p=l.slice(0,2).toLowerCase();for(var i=0;i<voices.length;i++){if((voices[i].lang||\"\").toLowerCase().replace(\"_\",\"-\").indexOf(p)===0)return voices[i]}return null}\nfunction sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}\nfunction say(t){\n var l=lng.value,v=voiceFor(l);\n if(v&&!srv.checked)return new Promise(function(res){\n  var u=new SpeechSynthesisUtterance(t);u.voice=v;u.lang=v.lang;var done=false;\n  function fin(){if(!done){done=true;res()}}\n  u.onend=fin;u.onerror=fin;setTimeout(fin,3000+t.length*180);\n  try{speechSynthesis.speak(u)}catch(e){fin()}\n });\n return serverSay(t,l).catch(function(){\n  if(v){return new Promise(function(res){var u=new SpeechSynthesisUtterance(t);u.voice=v;u.lang=v.lang;u.onend=u.onerror=function(){res()};setTimeout(res,3000+t.length*180);try{speechSynthesis.speak(u)}catch(e){res()}})}\n  setSt(\"صدایی برای خواندن پیدا نشد؛ متن بالا را بخوان\");return sleep(500);\n });\n}\nfunction serverSay(t,l){\n return fetch(\"/v1/tts\",{method:\"POST\",headers:{\"content-type\":\"application/json\",authorization:\"Bearer \"+hid},body:JSON.stringify({text:t.slice(0,400),voice:\"nova\",lang:l.slice(0,2),small:true})})\n .then(function(r){if(!r.ok)throw new Error(\"tts \"+r.status);return r.blob()})\n .then(function(b){return new Promise(function(res,rej){var u=URL.createObjectURL(b);audio.onended=function(){URL.revokeObjectURL(u);res()};audio.onerror=function(){URL.revokeObjectURL(u);rej(new Error(\"play\"))};audio.src=u;var p=audio.play();if(p&&p.catch)p.catch(rej)})});\n}\nfunction enqueue(t){t=t.replace(/[*#`_>~]/g,\"\").replace(/\\s+/g,\" \").trim();if(t.length<2)return;q.push(t);pump()}\nfunction pump(){\n if(pumping)return;pumping=true;\n (async function(){\n  while(q.length&&active){var t=q.shift();setSt(\"در حال جواب دادن…\");btn.className=\"talk\";await say(t)}\n  pumping=false;btn.className=active?\"on\":\"\";\n  if(active&&streamDone&&!q.length)listen();\n })();\n}\nasync function ask(text){\n streamDone=false;setSt(\"در حال فکر کردن…\");\n hist.push({role:\"user\",content:text});\n var sys=\"You are Hooshyar, a friendly voice assistant. Reply in the same language as the user (default Persian). This is a spoken conversation: answer in 1 to 3 short natural sentences, no lists, no markdown, no emoji.\";\n var msgs=[{role:\"system\",content:sys}].concat(hist.slice(-10));\n var bubble=add(\"bot\",\"…\"),acc=\"\",buf=\"\";\n try{\n  var r=await fetch(\"/v1/chat/completions\",{method:\"POST\",headers:{\"content-type\":\"application/json\",authorization:\"Bearer \"+hid,\"X-Feature\":\"chat\"},body:JSON.stringify({model:\"auto\",messages:msgs,stream:true,temperature:0.7,max_tokens:300})});\n  if(!r.ok){var e=\"\";try{e=(await r.json()).error.message}catch(x){}throw new Error(e||(\"خطای سرور \"+r.status))}\n  var rd=r.body.getReader(),dec=new TextDecoder(),line=\"\";\n  for(;;){\n   var c=await rd.read();if(c.done)break;line+=dec.decode(c.value,{stream:true});\n   var parts=line.split(\"\\n\");line=parts.pop();\n   for(var i=0;i<parts.length;i++){\n    var p=parts[i].trim();if(p.indexOf(\"data:\")!==0)continue;p=p.slice(5).trim();if(p===\"[DONE]\")continue;\n    try{var j=JSON.parse(p);var d=j.choices&&j.choices[0]&&j.choices[0].delta&&j.choices[0].delta.content;if(d){acc+=d;buf+=d;bubble.textContent=acc;log.scrollTop=log.scrollHeight;\n     var k;while((k=buf.search(/[.!?؟۔\\n]/))>=0&&k>=10){enqueue(buf.slice(0,k+1));buf=buf.slice(k+1)}}}catch(x){}\n   }\n  }\n  if(buf.trim())enqueue(buf);\n  if(!acc.trim())throw new Error(\"جوابی نیامد\");\n  hist.push({role:\"assistant\",content:acc});\n  fails=0;\n }catch(e){bubble.textContent=\"⚠️ \"+(e.message||e);bubble.className=\"b bot\";fails++;if(fails>=3){stop();return}}\n streamDone=true;\n if(!q.length&&!pumping&&active){await sleep(1200);listen()}\n}\nfunction listen(){\n if(!active)return;\n try{if(rec){rec.onend=rec.onerror=rec.onresult=null;rec.abort()}}catch(e){}\n rec=new SR();rec.lang=lng.value;rec.interimResults=true;rec.continuous=false;rec.maxAlternatives=1;\n var got=\"\",final=false;\n rec.onstart=function(){setSt(\"گوش می‌دهم… حرف بزن\");btn.className=\"on\"};\n rec.onresult=function(ev){var t=\"\";for(var i=ev.resultIndex;i<ev.results.length;i++){t+=ev.results[i][0].transcript;if(ev.results[i].isFinal)final=true}got=t;setSt(\"«\"+t+\"»\")};\n rec.onerror=function(ev){\n  var c=ev.error;\n  if(c===\"not-allowed\"||c===\"service-not-allowed\"){setSt(\"اجازهٔ میکروفون داده نشده\");stop();return}\n  if(c===\"network\"){fails++;if(fails>=3){setSt(\"تشخیص گفتار گوگل به اینترنت نرسید\");stop();return}}\n };\n rec.onend=function(){\n  if(!active)return;\n  if(got.trim()){var t=got.trim();got=\"\";add(\"me\",t);ask(t)}\n  else setTimeout(listen,400);\n };\n try{rec.start()}catch(e){setTimeout(listen,600)}\n}\nfunction stop(){\n active=false;q.length=0;try{speechSynthesis.cancel()}catch(e){}try{audio.pause()}catch(e){}\n try{if(rec){rec.onend=null;rec.abort()}}catch(e){}\n btn.className=\"\";btn.textContent=\"🎤\";setSt(\"تمام شد. برای شروع دوباره دکمه را بزن\");\n}\nbtn.onclick=function(){\n if(active){stop();return}\n if(!SR){setSt(\"این مرورگر تشخیص گفتار ندارد؛ با Chrome (اندروید) یا Safari (آیفون) باز کن\");return}\n try{var u=new SpeechSynthesisUtterance(\"\");speechSynthesis.speak(u)}catch(e){}\n try{audio.src=\"data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=\";audio.play().catch(function(){})}catch(e){}\n active=true;fails=0;btn.textContent=\"⏹\";listen();\n};\nif(!SR)setSt(\"برای چت صوتی، این صفحه را با Chrome (اندروید) یا Safari (آیفون) باز کن\");\n})();\n</script></body></html>\n";
function webApp(url) {
  const p = url.pathname.replace(/\/+$/, "");
  if (p === "/app") return new Response(WEB_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  if (p === "/app/voice") return new Response(WEB_VOICE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  if (p === "/app/manifest.json") return new Response(WEB_MANIFEST, { headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600" } });
  if (p === "/app/sw.js") return new Response(WEB_SW, { headers: { "content-type": "application/javascript", "cache-control": "no-cache", "service-worker-allowed": "/app/" } });
  if (p === "/app/icon.png") { const b = Uint8Array.from(atob(WEB_ICON), (c) => c.charCodeAt(0)); return new Response(b, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } }); }
  return null;
}
const devSeen = new Map();
const okDev = new Map();   // دستگاهی که مسدود نیست ← تا ۶۰ ثانیه نیازی به کوئری دوباره نیست
// ───────── مسیریابی ─────────
const WORKER_INNER = {
  async fetch(req, env, ctx) {
    GENV = env; GCTX = ctx;
    const url = new URL(req.url);
    try {
      if (!env.DB) return err("پایگاه داده (D1) به Worker وصل نشده است.", 500);
      await init(env);
      await loadCool(env);   // کلیدهای پرشده را از D1 بخوان تا هیچ درخواستی معطلشان نشود
      const hostN = url.hostname.toLowerCase();
      if ((hostN === "hooshyarchat.ir" || hostN === "www.hooshyarchat.ir") && (url.pathname === "/" || url.pathname === "/home")) return new Response(LANDING_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600" } });
      if (url.pathname === "/home") return new Response(LANDING_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600" } });
      if (url.pathname === "/" ) return new Response("Hooshyar server OK", { headers: { "content-type": "text/plain" } });
      if (url.pathname === "/tg" && req.method === "POST") return await tgWebhook(req, env);
      if (url.pathname === "/privacy") return new Response(PRIVACY_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
      if (url.pathname === "/app" || url.pathname.startsWith("/app/")) { const w = webApp(url); if (w) return w; }
      if (url.pathname !== "/" && !url.pathname.startsWith("/v1/")) return await admin(req, env, url);
      if (url.pathname === "/v1/notice") return noticeOut(env);
      const dev = deviceOf(req);
      if (!dev) return err("شناسه‌ی دستگاه نامعتبر است.", 401);
      {
        const nowT = Date.now(), seen = devSeen.get(dev) || 0;
        const jobs = [];
        if (nowT - seen > 1800000) {
          devSeen.set(dev, nowT);
          if (devSeen.size > 5000) devSeen.clear();
          jobs.push(env.DB.prepare("INSERT INTO devs(dev,first_seen,last_seen) VALUES(?1,?2,?2) ON CONFLICT(dev) DO UPDATE SET last_seen=?2").bind(dev, nowT).run());
        }
        let bn = null;
        if ((okDev.get(dev) || 0) < nowT) {
          jobs.push(env.DB.prepare("SELECT 1 x FROM banned WHERE k=?1 OR k=(SELECT 'e:'||email FROM acc_dev WHERE dev=?1)").bind(dev).first().then((x) => {
            bn = x;
            if (!x) { okDev.set(dev, nowT + 60000); if (okDev.size > 5000) okDev.clear(); }
          }));
        }
        if (jobs.length) await Promise.all(jobs);
        if (bn) return err("دسترسی این حساب مسدود شده است. با پشتیبانی تماس بگیر.", 403);
      }
      if (url.pathname === "/v1/me") return await me(env, dev);
      if (url.pathname === "/v1/models") return out({ data: [...GROQ_OK].map((id) => ({ id })) });
      if (url.pathname === "/v1/redeem" && req.method === "POST") return await redeem(req, env, dev);
      if (url.pathname === "/v1/auth/request" && req.method === "POST") return await authRequest(req, env, dev);
      if (url.pathname === "/v1/auth/verify" && req.method === "POST") return await authVerify(req, env, dev);
      if (url.pathname === "/v1/pay/bazaar" && req.method === "POST") return await payBazaar(req, env, dev);
      if (url.pathname === "/v1/pay/myket" && req.method === "POST") return await payMyket(req, env, dev);
      if (url.pathname === "/v1/auth/tg/start" && req.method === "POST") return await tgStart(req, env, dev);
      if (url.pathname === "/v1/auth/tg/check" && req.method === "POST") return await tgCheck(req, env, dev);
      if (url.pathname === "/v1/auth/me") return await authMe(env, dev);
      if (url.pathname === "/v1/auth/logout" && req.method === "POST") return await authOut(env, dev);
      if (url.pathname === "/v1/ref") return await refInfo(env, dev);
      if (url.pathname === "/v1/ref/use" && req.method === "POST") return await refUse(req, env, dev);
      if (url.pathname === "/v1/enhance" && req.method === "POST") {
        const until = await subOf(env, dev);
        return await enhanceAi(req, env, dev, until, limits(env, !!until));
      }
      if (url.pathname === "/v1/avatar" && req.method === "POST") {
        const until = await subOf(env, dev);
        return await avatar(req, env, dev, until, limits(env, !!until));
      }
      if (url.pathname === "/v1/up" && req.method === "POST") {
        // آپلود تکه‌تکه‌ی عکس (برای شبکه‌هایی که ارسال حجم بزرگ را قطع می‌کنند)
        const id = url.searchParams.get("id") || "", i = parseInt(url.searchParams.get("i") || "-1", 10);
        if (!/^[a-f0-9]{16,40}$/.test(id) || !(i >= 0 && i < 1200)) return err("عکس خیلی بزرگ است؛ یک عکس کوچک‌تر انتخاب کن.", 400);
        const d = await req.text();
        if (d.length > 24000 || !/^[A-Za-z0-9+/=]*$/.test(d)) return err("تکه نامعتبر", 400);
        const now = Date.now();
        await env.DB.prepare("INSERT OR REPLACE INTO upl(id,i,d,at) VALUES(?1,?2,?3,?4)").bind(dev + ":" + id, i, d, now).run();
        if (Math.random() < 0.05) await env.DB.prepare("DELETE FROM upl WHERE at<?1").bind(now - 3 * 3600 * 1000).run();
        return out({ ok: true });
      }
      if (url.pathname === "/v1/live") return await live(req, env, dev, url, ctx);
      if (url.pathname === "/v1/live/turn" && req.method === "POST") return await liveTurn(req, env, dev, ctx);
      const kind = { "/v1/chat/completions": "chat", "/v1/audio/transcriptions": "stt", "/v1/tts": "tts", "/v1/music": "music", "/v1/image": "image" }[url.pathname];
      if (!kind || req.method !== "POST") return err("مسیر ناشناخته", 404);
      if (kind === "music") {
        const until = await subOf(env, dev);
        return await music(req, env, dev, until, limits(env, !!until));
      }
      const g = await guard(env, req, dev, kind, 1, ctx);
      if (g instanceof Response) return g;
      if (kind === "chat") return await chat(req, env, g.until, dev, ctx);
      if (kind === "stt") return await stt(req, env, dev);
      if (kind === "image") return await image(req, env, dev);
      return await tts(req, env, dev, g.until, g.L);
    } catch (e) {
      return err("خطای سرور: " + String(e && e.message ? e.message : e).slice(0, 120), 500);
    }
  },
};

const ADMIN_HTML = String.raw`<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>پنل مدیریت هوشیار</title>
<link rel="manifest" href="__BASE__/manifest.json"><link rel="icon" href="__BASE__/icon.svg"><meta name="theme-color" content="#0f1020">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{font-family:system-ui,Tahoma,sans-serif;max-width:640px;margin:0 auto;padding:16px;background:#0f1020;color:#eceaff;line-height:1.7}
h1{font-size:20px;margin:4px 0 14px}h2{font-size:15px;margin:0 0 10px;color:#b9adff}
.card{background:#181a33;border:1px solid #2b2e57;border-radius:16px;padding:14px;margin-bottom:14px}
input,select,button{font:inherit;width:100%;padding:11px;margin:4px 0;border-radius:12px;border:1px solid #3a3e75;background:#10122a;color:#eceaff}
button{background:linear-gradient(90deg,#7c6cff,#3fa2f7);border:0;font-weight:700;cursor:pointer}
button.s{background:#262a55;font-weight:400}label{display:block;font-size:12px;opacity:.75;margin-top:8px}
.row{display:flex;gap:8px}.row>*{flex:1}
.code{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;margin:5px 0;background:#10122a;border-radius:10px;font-family:monospace;direction:ltr}
.code small{font-family:system-ui;direction:rtl;opacity:.7}.used{opacity:.45;text-decoration:line-through}
#msg{position:sticky;top:6px;z-index:5;background:#3a2b6e;border-radius:10px;padding:8px 12px;margin-bottom:10px;display:none}
</style>
<h1>🛠 پنل مدیریت هوشیار</h1>
<div id=msg></div>
<div class=card>
  <h2>ورود</h2>
  <input id=t type=password placeholder="رمز مدیر (ADMIN_TOKEN)" autocomplete="current-password">
  <button class=s onclick="stats()">ورود و نمایش آمار</button>
  <div id=st style="margin-top:8px;font-size:14px"></div>
</div>
<div class=card>
  <h2>ساخت کد اشتراک</h2>
  <div class=row>
    <div><label>پلن (قیمت به هزار تومان)</label><select id=d onchange="$('pr').value=PR[this.selectedIndex]"></select></div>
    <div><label>تعداد کد</label><input id=n type=number value=1 min=1 max=100></div>
  </div>
  <div class=row>
    <div><label>مبلغ دریافتی (هزار تومان)</label><input id=pr type=number min=0 value=300></div>
    <div><label>یادداشت (نام خریدار)</label><input id=nt maxlength=80></div>
  </div>
  <button onclick="make()">بساز</button>
  <div id=made></div>
  <button class=s id=copyAll style="display:none" onclick="copyAll()">کپی همه‌ی کدها</button>
</div>
<div class=card>
  <h2>پرداخت کافه‌بازار</h2>
  <label>کد دریافتی از بازار (بعد از تأیید دسترسی، از آدرس مرورگر)</label>
  <input id=bzc style="direction:ltr" placeholder="code">
  <button class=s onclick="bzEx()">تبدیل به refresh token</button>
  <button class=s onclick="bzCk()">تست اتصال به API بازار</button>
  <button class=s onclick="tgTs()">ارسال پیام آزمایشی به تلگرام من</button>
  <div id=bzo style="margin-top:8px;font-size:13px;word-break:break-all;direction:ltr"></div>
</div>
<div class=card>
  <h2>ربات تلگرام (ورود کاربران)</h2>
  <button class=s onclick="tgSetup()">فعال‌سازی / بازنشانی ربات</button>
  <div id=tgs style="margin-top:8px;font-size:14px"></div>
</div>
<div class=card>
  <h2>کاربران</h2>
  <input id=uq placeholder="جستجو: ایمیل یا شناسه‌ی گوشی (خالی = جدیدترین‌ها)" style="direction:ltr">
  <button class=s onclick="users()">نمایش / جستجو</button>
  <div id=ul></div>
  <div id=ud></div>
</div>
<div class=card>
  <h2>آخرین کدها</h2>
  <button class=s onclick="list()">نمایش / تازه‌سازی</button>
  <div id=lst></div>
</div>
<div class=card>
  <h2>تست سرویس‌های هوش مصنوعی</h2>
  <button class=s onclick="chatTest()">تست چت واقعی (الان کدام سرویس جواب می‌دهد؟)</button>
  <button class=s onclick="diag()">تست تک‌تک کلیدها</button>
  <div id=dg style="margin-top:8px;font-size:14px"></div>
</div>
<div class=card>
  <h2>فعال‌سازی دستی یک گوشی</h2>
  <input id=dev placeholder="شناسه‌ی گوشی کاربر (از تنظیمات اپ)" style="direction:ltr">
  <select id=gd onchange="$('gp').value=PR[this.selectedIndex]"></select>
  <div class=row>
    <input id=gp type=number min=0 value=300 placeholder="مبلغ دریافتی (هزار تومان؛ ۰ = ثبت نشود)">
    <input id=gn maxlength=80 placeholder="یادداشت">
  </div>
  <button onclick="grant()">فعال کن</button>
</div>
<script>
const $=id=>document.getElementById(id);let last=[];
const PR=[300,550,800,1000,1200,1400,1600,1800,2200,2400,2600,2800];
const lab=m=>(m==12?'۱۲ ماه (یک سال)':m+' ماه')+' — '+PR[m-1];
for(const sel of [$('d'),$('gd')])for(let m=1;m<=12;m++){const o=document.createElement('option');o.value=m==12?365:m*30;o.textContent=lab(m);sel.appendChild(o)}
$('pr').value=PR[0];$('gp').value=PR[0];
const toman=k=>k>=1000?(k/1000).toLocaleString('fa-IR',{maximumFractionDigits:2})+' میلیون':Number(k).toLocaleString('fa-IR')+' هزار';
$('t').value=localStorage.getItem('adm')||'';
function say(x){const m=$('msg');m.textContent=x;m.style.display='block';clearTimeout(say.k);say.k=setTimeout(()=>m.style.display='none',4000)}
async function api(b){localStorage.setItem('adm',$('t').value);
  const r=await fetch(location.pathname.replace(/\/+$/,'')+'/api',{method:'POST',headers:{'x-admin':$('t').value,'content-type':'application/json'},body:JSON.stringify(b)});
  const j=await r.json();if(!r.ok)throw new Error(j.error&&j.error.message||'خطا');return j}
function dayLabel(days){return days>=365?'۱۲ ماه':Math.round(days/30)+' ماه'}
async function stats(){try{const j=await api({action:'stats'});
  const k={chat:'چت',tts:'صدا',stt:'گفتار',music:'آهنگ'};
  $('st').innerHTML='کل گوشی‌ها: <b>'+j.devTotal+'</b> • جدید ۲۴ساعت: <b>'+j.devNew1+'</b> • جدید ۷ روز: <b>'+j.devNew7+'</b> • فعال ۷ روز: <b>'+j.devAct7+'</b><br>حساب‌های ایمیلی: <b>'+j.accTotal+'</b> • جدید ۷ روز: <b>'+j.accNew7+'</b><br>فروش ۳۰ روز اخیر: <b>'+j.sales30.n+' اشتراک • '+toman(j.sales30.s)+' تومان</b><br>کل فروش ثبت‌شده: <b>'+j.salesAll.n+' اشتراک • '+toman(j.salesAll.s)+' تومان</b><br>'+srcLine(j.bySrc)+'<br>دعوت دوستان: <b>'+j.refs.n+' دعوت • '+j.refs.r+' جایزه‌ی پرداخت‌شده</b><br>دستگاه‌های فعال امروز: <b>'+j.devicesToday+'</b><br>اشتراک‌های فعال: <b>'+j.activeSubs+'</b><br>کدهای استفاده‌نشده: <b>'+j.unusedCodes+'</b><br>مصرف امروز: '+(j.today||[]).filter(x=>k[x.kind]).map(x=>k[x.kind]+' '+x.s).join(' • ')+
  '<br><br>اشتراک‌هایی که تا ۷ روز دیگر تمام می‌شوند ('+(j.expiring||[]).length+'):'+(j.expiring||[]).map(x=>'<div class=code><span style="font-size:11px">'+x.dev.slice(0,18)+'…</span><small>'+new Date(x.until).toLocaleDateString('fa-IR')+'</small></div>').join('');
  }catch(e){say(e.message)}}
async function make(){try{const j=await api({action:'codes',count:$('n').value,days:$('d').value,price:$('pr').value,note:$('nt').value});last=j.codes;
  $('made').innerHTML=j.codes.map(c=>'<div class=code><span>'+c+'</span><small>'+dayLabel(j.days)+'</small><button class=s style="width:auto;padding:4px 12px" onclick="cp(\''+c+'\')">کپی</button><button class=s style="width:auto;padding:4px 12px" onclick="cp(msgFor(\''+c+'\','+j.days+'))">پیام آماده</button></div>').join('');
  $('copyAll').style.display=j.codes.length>1?'block':'none';say('ساخته شد ✅')}catch(e){say(e.message)}}
function msgFor(c,d){return 'سلام 🌹 ممنون از خریدت!\nکد اشتراک '+dayLabel(d)+'ه‌ی هوش مصنوعی هوشیار:\n\n'+c+'\n\nروش فعال‌سازی: داخل اپ ← منوی کناری ← تنظیمات ← «کد اشتراک» را وارد کن و «فعال‌سازی اشتراک» را بزن.'}
function cp(t){navigator.clipboard.writeText(t).then(()=>say('کپی شد'))}
function copyAll(){cp(last.join('\n'))}
async function list(){try{const j=await api({action:'list'});
  $('lst').innerHTML=j.codes.map(c=>'<div class="code '+(c.used_by?'used':'')+'"><span>'+c.code+'</span><small>'+dayLabel(c.days)+(c.price?' • '+c.price+'هزار':'')+(c.note?' • '+c.note:'')+(c.used_by?' • استفاده شد':' • آزاد')+'</small>'+(c.used_by?'':'<button class=s style="width:auto;padding:4px 12px" onclick="revoke(\''+c.code+'\')">لغو</button>')+'</div>').join('')||'<small>هنوز کدی نساخته‌ای</small>'}catch(e){say(e.message)}}
const fd=ms=>ms?new Date(ms).toLocaleDateString('fa-IR')+' '+new Date(ms).toLocaleTimeString('fa-IR',{hour:'2-digit',minute:'2-digit'}):'—';
const subTxt=u=>u&&u>Date.now()?'✅ فعال تا '+new Date(u).toLocaleDateString('fa-IR')+' ('+Math.ceil((u-Date.now())/86400000)+' روز)':'رایگان';
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function users(){try{const j=await api({action:'users',q:$('uq').value});
  $('ul').innerHTML=(j.accounts.length?'<small>حساب‌های ایمیلی</small>':'')+j.accounts.map(a=>'<div class=code style="cursor:pointer" data-e="'+esc(a.email)+'" onclick="openUser(this.dataset.e)"><span style="font-size:12px">'+esc(a.note||a.email)+'</span><small>'+subTxt(a.until)+' • '+a.devices+' گوشی</small></div>').join('')
   +(j.devices.length?'<small>گوشی‌ها</small>':'')+j.devices.map(d=>'<div class=code style="cursor:pointer" data-d="'+esc(d.dev)+'" onclick="openDev(this.dataset.d)"><span style="font-size:11px">'+esc(d.dev.slice(0,20))+'…</span><small>'+(d.email?esc(d.email)+' • ':'')+'آخرین بازدید '+fd(d.last)+'</small></div>').join('')
   ||'<small>چیزی پیدا نشد</small>'}catch(e){say(e.message)}}
let cur=null;
async function openUser(e){cur={email:e};await showUser({action:'user',email:e})}
async function openDev(d){cur={device:d};await showUser({action:'user',device:d})}
async function showUser(req){try{const j=await api(req);const A=j.account;const names={chat:'چت',tts:'صدا',stt:'گفتار',image:'تصویر',music:'آهنگ',avatar:'آواتار',enhance:'بهبود',all:'کل'};
  let h='<div class=card style="background:#10122a">';
  if(A)h+='<b>'+esc(A.email)+'</b>'+(A.note?' • '+esc(A.note):'')+'<br>ثبت‌نام: '+fd(A.created)+'<br>آخرین ورود: '+fd(A.last_login)+'<br>اشتراک حساب: '+subTxt(A.until)+(j.bannedEmail?'<br>🚫 مسدود ('+esc(j.bannedEmail)+')':'')+'<br>';
  h+=j.devices.map(d=>'<hr style="border-color:#2b2e57"><small>گوشی: '+esc(d.dev)+'</small><br>اولین بازدید: '+fd(d.first)+' • آخرین: '+fd(d.last)+'<br>اشتراک گوشی: '+subTxt(d.until)
    +'<br>مصرف کل: '+(d.total.filter(x=>names[x.kind]).map(x=>names[x.kind]+' '+x.s).join(' • ')||'—')
    +'<br>مصرف امروز: '+(d.today.filter(x=>names[x.kind]).map(x=>names[x.kind]+' '+x.n).join(' • ')||'—')
    +'<br>کد دعوت: '+esc(d.refCode||'—')+' • دعوت کرده: '+d.invited+' (جایزه '+d.rewarded+')'+(d.invitedBy?' • دعوت‌شده توسط یک گوشی':'')
    +(d.codes.length?'<br>کدهای فعال‌شده: '+d.codes.map(c=>esc(c.code)+(c.price?' ('+c.price+'هزار)':'')).join('، '):'')
    +(d.banned?'<br>🚫 مسدود ('+esc(d.banned)+')':'')).join('');
  h+='</div><div class=row><input id=ugd type=number value=30 min=1><input id=ugp type=number value=0 min=0 placeholder="مبلغ (هزار تومان)"></div><button onclick="uGrant()">افزودن روز اشتراک</button><div class=row><button class=s onclick="uSet(0)">لغو اشتراک</button><button class=s onclick="uBan(1)">مسدود</button><button class=s onclick="uBan(0)">رفع مسدودی</button></div>';
  $('ud').innerHTML=h}catch(e){say(e.message)}}
async function uGrant(){try{if(cur.email){const j=await api({action:'grantEmail',email:cur.email,days:$('ugd').value,price:$('ugp').value});say('اشتراک تا '+new Date(j.until).toLocaleDateString('fa-IR'));openUser(cur.email)}else{const j=await api({action:'grant',device:cur.device,days:$('ugd').value,price:$('ugp').value});say('فعال شد');openDev(cur.device)}}catch(e){say(e.message)}}
async function uSet(u){if(!confirm('اشتراک لغو شود؟'))return;try{await api({action:'setSub',email:cur.email,device:cur.device,until:u});say('لغو شد');cur.email?openUser(cur.email):openDev(cur.device)}catch(e){say(e.message)}}
async function uBan(on){try{await api({action:'ban',email:cur.email,device:cur.device,on:on,why:on?'توسط مدیر':''});say(on?'مسدود شد':'رفع مسدودی شد');cur.email?openUser(cur.email):openDev(cur.device)}catch(e){say(e.message)}}
async function bzEx(){try{const j=await api({action:'bazaarExchange',code:$('bzc').value});$('bzo').innerHTML='refresh token (فقط در Cloudflare بگذار: BAZAAR_REFRESH_TOKEN):<br><b>'+esc(j.refresh_token)+'</b>'}catch(e){say(e.message)}}
function srcLine(a){const m={bazaar:'کافه‌بازار',myket:'مایکت',other:'کد/تلگرام/دستی'};const r=['bazaar','myket','other'].map(k=>{const x=(a||[]).find(y=>y.src===k)||{n:0,s:0,n30:0,s30:0};return m[k]+': <b>'+x.n+' خرید • '+toman(x.s)+' تومان</b> (۳۰ روز: '+x.n30+' • '+toman(x.s30)+')'});return r.join('<br>')}
async function tgTs(){try{await api({action:'tgTest'});say('پیام آزمایشی فرستاده شد؛ تلگرام را نگاه کن ✅')}catch(e){say(e.message)}}
async function bzCk(){try{await api({action:'bazaarCheck'});$('bzo').textContent='✅ اتصال به API بازار برقرار است'}catch(e){$('bzo').textContent='❌ '+e.message}}
async function tgSetup(){try{const j=await api({action:'tgSetup'});$('tgs').textContent=j.ok?('✅ ربات @'+j.bot+' فعال شد'):('❌ '+j.desc)}catch(e){say(e.message)}}
async function revoke(c){if(!confirm('این کد آزاد لغو شود؟'))return;try{const j=await api({action:'revoke',code:c});say(j.ok?'لغو شد':'پیدا نشد');list()}catch(e){say(e.message)}}
async function chatTest(){try{$('dg').textContent='در حال تست چت واقعی…';const j=await api({action:'chatTest'});
  $('dg').innerHTML=(j.colo?'📍 دیتاسنتر Worker: <b>'+esc(j.colo)+'</b><br>':'')+(j.ok?'✅ چت کار می‌کند — ':'❌ چت خطا داد — ')+'<b>'+esc(j.provider||'-')+'</b>'+(j.model?' ('+esc(j.model)+')':'')+' • '+j.ms+'ms<br>'+esc(j.reply||'')}catch(e){say(e.message)}}
async function diag(c){try{$('dg').textContent='در حال تست… (تا ۳۰ ثانیه طول می‌کشد)';const j=await api({action:'diag',chat:c!==false});
  const g={};j.results.forEach(x=>{if(!x.n)return;const a=g[x.name]||(g[x.name]={ok:0,n:0,q:0,busy:0,nr:0,dead:0});a.n++;if(x.ok)a.ok++;else if(x.status==429)a.q++;else if(x.status==503||x.status==500||x.status==502||x.status==504)a.busy++;else if(typeof x.status=='string')a.nr++;else a.dead++});
  const sum=Object.keys(g).map(n=>{const a=g[n];return n+': '+a.ok+' از '+a.n+' سالم'+(a.q?' • '+a.q+' سهمیه پر':'')+(a.busy?' • '+a.busy+' شلوغ':'')+(a.nr?' • '+a.nr+' بدون پاسخ':'')+(a.dead?' • '+a.dead+' خراب/مسدود':'')}).join('<br>');
  $('dg').innerHTML=(j.colo?'📍 دیتاسنتر Worker: <b>'+esc(j.colo)+'</b><br>':'')+'<b>'+sum+'</b><br><br>'+j.results.map(x=>(x.ok?'✅ ':'❌ ')+x.name+(x.n?' #'+x.n:'')+' — '+x.status+(x.ms!==undefined?' • '+x.ms+'ms':'')+(x.model?' ('+x.model+')':'')+(x.why?' ['+esc(x.why)+']':'')).join('<br>')+'<br><small>۲۰۰=سالم • ۴۰۱=کلید اشتباه • ۴۲۹=سهمیه پر • ۴۰۳=مسدود • ۴۰۲=نیاز به پلن پولی</small>'}catch(e){say(e.message)}}
async function grant(){try{const j=await api({action:'grant',device:$('dev').value,days:$('gd').value,price:$('gp').value,note:$('gn').value});
  say('فعال شد تا '+new Date(j.until).toLocaleDateString('fa-IR'))}catch(e){say(e.message)}}
</script></html>`;

// صفحه‌ی تماس (call.hooshyarchat.ir) مستقیم و بدون واسطه‌ی رانفلر با این ورکر حرف می‌زند؛ برای همین CORS لازم است
const CORS_H = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,x-feature",
  "access-control-expose-headers": "x-voice-source,x-voice-fail,x-voice-fx",
  "access-control-max-age": "86400",
};
export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_H });
    const r = await WORKER_INNER.fetch(req, env, ctx);
    if (r.status === 101 || r.webSocket) return r;
    const h = new Headers(r.headers);
    for (const k in CORS_H) h.set(k, CORS_H[k]);
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
  },
};
