// سرور رانفلر (تهران): ۱) صفحهٔ تماس صوتی-تصویری را نشان می‌دهد  ۲) اتصال زندهٔ صفحه را به ورکر می‌رساند  ۳) بقیهٔ درخواست‌های اپ را به ورکر می‌فرستد.
// هیچ کلید هوش مصنوعی اینجا نیست؛ فقط ورکر کلیدها را دارد.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { WebSocketServer, WebSocket } = require("ws");

const UPSTREAM = (process.env.UPSTREAM || "https://api.hooshyarchat.ir").replace(/\/+$/, "");
const PROXY_KEY = process.env.PROXY_KEY || ""; // اختیاری: برای دیده شدن IP واقعی کاربران در ورکر
const PORT = Number(process.env.PORT || 3000);
const SKIP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "accept-encoding"]);
const PAGE = fs.readFileSync(path.join(__dirname, "public", "index.html"));

const realIp = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
const extra = (req) => (PROXY_KEY ? { "x-proxy-key": PROXY_KEY, "x-client-ip": realIp(req) } : {});

const server = http.createServer(async (req, res) => {
  const p = req.url.split("?")[0];
  if (p === "/_ping") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("ok"); }
  if (p === "/" || p === "/call" || p === "/call/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "permissions-policy": "camera=(self), microphone=(self)" });
    return res.end(PAGE);
  }
  try {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!SKIP.has(k)) headers[k] = v;
    Object.assign(headers, extra(req));
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const up = await fetch(UPSTREAM + req.url, {
      method: req.method, headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? "half" : undefined,
      redirect: "manual", signal: ac.signal,
    });
    const out = {};
    up.headers.forEach((v, k) => { if (!SKIP.has(k) && k !== "content-encoding") out[k] = v; });
    res.writeHead(up.status, out);
    if (!up.body) return res.end();
    Readable.fromWeb(up.body).on("error", () => res.end()).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "واسط به سرور اصلی نرسید" } }));
  }
});

// اتصال زنده: مرورگر ⇄ (این سرور) ⇄ ورکر ⇄ Gemini
const wss = new WebSocketServer({ noServer: true, maxPayload: 600000 });
server.on("upgrade", (req, socket, head) => {
  if (req.url.split("?")[0] !== "/ws") return socket.destroy();
  wss.handleUpgrade(req, socket, head, (c) => onClient(c, req));
});

function onClient(client, req) {
  const q = new URL(req.url, "http://x").searchParams;
  const dev = String(q.get("d") || "");
  const lang = String(q.get("lang") || "fa").slice(0, 2);
  const male = q.get("male") === "1" ? "1" : "0";
  const say = (o) => { try { client.send(JSON.stringify(o)); } catch {} };
  if (!/^[A-Za-z0-9-]{16,64}$/.test(dev)) { say({ t: "err", x: "شناسهٔ دستگاه نامعتبر است؛ این صفحه را از داخل اپ باز کن." }); return client.close(); }
  const wsUrl = UPSTREAM.replace(/^http/, "ws") + "/v1/live?lang=" + encodeURIComponent(lang) + "&male=" + male;
  const up = new WebSocket(wsUrl, { headers: { Authorization: "Bearer " + dev, ...extra(req) }, handshakeTimeout: 15000 });
  const pending = [];
  let open = false;
  up.on("open", () => { open = true; for (const m of pending.splice(0)) up.send(m.d, { binary: m.b }); });
  up.on("message", (d, isBin) => { if (client.readyState === 1) client.send(d, { binary: isBin }); });
  up.on("unexpected-response", (_r, res) => {
    let body = ""; res.on("data", (c) => { if (body.length < 800) body += c; });
    res.on("end", () => {
      let m = ""; try { m = JSON.parse(body).error.message; } catch {}
      say({ t: "err", x: m || "اتصال به سرور برقرار نشد (" + res.statusCode + ")" }); client.close();
    });
  });
  up.on("error", (e) => { say({ t: "err", x: "اتصال به سرور برقرار نشد (" + String((e && e.message) || e).slice(0, 80) + ")" }); client.close(); });
  up.on("close", () => { try { client.close(); } catch {} });
  client.on("message", (d, isBin) => { if (open) up.send(d, { binary: isBin }); else if (pending.length < 50) pending.push({ d, b: isBin }); });
  client.on("close", () => { try { up.close(); } catch {} });
  client.on("error", () => { try { up.close(); } catch {} });
}

server.listen(PORT, () => console.log("call server on", PORT, "->", UPSTREAM));
