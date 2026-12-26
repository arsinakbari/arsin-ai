// Arsin AI news proxy — Supabase Edge Function (Verify JWT: off)
// Guest calls allowed with the publishable apikey header. Fetches news RSS
// server-side (Bing fa + Google News in parallel, IRNA fallback) so the
// robot can answer about today's news.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...extra },
  });
}
function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function tag(item: string, name: string): string {
  const m = item.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
  return m ? decode(m[1]) : "";
}
type NewsItem = { title: string; link: string; pubDate: string; source: string };
function parseRss(xml: string, fallbackSource: string): NewsItem[] {
  const out: NewsItem[] = [];
  const items = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || [];
  for (const it of items) {
    const title = tag(it, "title");
    let link = tag(it, "link");
    // Bing wraps the real URL in ?url=... — unwrap it.
    const um = link.match(/[?&]url=([^&]+)/);
    if (um) { try { link = decodeURIComponent(um[1]); } catch { /* keep */ } }
    if (!title) continue;
    out.push({
      title: title.slice(0, 300),
      link: link.slice(0, 500),
      pubDate: tag(it, "pubDate"),
      source: tag(it, "source") || tag(it, "News:Source") || fallbackSource,
    });
    if (out.length >= 12) break;
  }
  return out;
}
async function fetchRss(url: string, source: string, timeoutMs = 8000): Promise<NewsItem[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, "Accept": "application/rss+xml, application/xml, text/xml" },
      signal: ctrl.signal,
      redirect: "follow",
    });
    if (!r.ok) return [];
    return parseRss(await r.text(), source);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// --- hardening: per-IP rate limit + concurrency queue (in-memory, per isolate) ---
const _rl = new Map<string, number[]>();
let _inFlight = 0;
const _waiters: Array<() => void> = [];
function _ip(req: Request): string {
  const xf = req.headers.get("x-forwarded-for") || "";
  return (xf.split(",")[0] || "").trim() ||
    req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || "unknown";
}
function _rateRetry(req: Request): number { // 0 = ok, else seconds to wait
  const now = Date.now(), key = _ip(req);
  let arr = (_rl.get(key) || []).filter((t) => now - t < 60000);
  if (arr.length >= 30) { _rl.set(key, arr); return Math.max(1, Math.ceil((arr[0] + 60000 - now) / 1000)); }
  arr.push(now); _rl.set(key, arr);
  if (_rl.size > 5000) for (const [k, v] of _rl) if (!v.length || now - v[v.length - 1] > 60000) _rl.delete(k);
  return 0;
}
function _acquire(): Promise<boolean> {
  if (_inFlight < 16) { _inFlight++; return Promise.resolve(true); }
  if (_waiters.length >= 32) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const i = _waiters.indexOf(wake); if (i >= 0) _waiters.splice(i, 1);
      resolve(false);
    }, 8000);
    const wake = () => { clearTimeout(timer); _inFlight++; resolve(true); };
    _waiters.push(wake);
  });
}
function _release() {
  _inFlight = Math.max(0, _inFlight - 1);
  const w = _waiters.shift(); if (w) w();
}
async function _sha(s: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const _ncache = new Map<string, { at: number; body: unknown }>();
const _npending = new Map<string, Promise<unknown>>();
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!req.headers.get("apikey")) return json({ error: "apikey-required" }, 401);
  const retry = _rateRetry(req);
  if (retry) return json({ error: "rate-limited", retry_after: retry }, 429, { "Retry-After": String(retry) });
  let body: { query?: string };
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const query = String(body.query || "").slice(0, 200).trim() || "ایران";
  const hit = _ncache.get(query);
  if (hit && Date.now() - hit.at < 300000) return json(hit.body);
  const pend = _npending.get(query);
  if (pend) return json(await pend);
  if (!(await _acquire())) return json({ error: "busy", retry_after: 5 }, 503, { "Retry-After": "5" });
  const work = (async () => {
  const q = encodeURIComponent(query);
  // Bing فارسی + Google News موازی؛ نتایج ادغام و تکراری‌ها حذف می‌شوند
  const [bing, google] = await Promise.all([
    fetchRss(`https://www.bing.com/news/search?q=${q}&format=rss&setlang=fa`, "Bing News"),
    fetchRss(`https://news.google.com/rss/search?q=${q}&hl=fa&gl=IR&ceid=IR:fa`, "Google News"),
  ]);
  let items = [...bing, ...google];
  if (!items.length) {
    // جایگزین: آخرین اخبار ایرنا
    items = await fetchRss("https://www.irna.ir/rss", "ایرنا");
  }
  const seen = new Set<string>();
  const deduped: NewsItem[] = [];
  for (const it of items) {
    const key = it.title.replace(/\s+/g, " ").slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(it);
  }
  deduped.sort((a, b) =>
    (Date.parse(b.pubDate) || 0) - (Date.parse(a.pubDate) || 0));
  return { query, items: deduped.slice(0, 8) };
  })();
  _npending.set(query, work);
  try {
    const out = await work;
    if ((out as any).items?.length) {
      _ncache.set(query, { at: Date.now(), body: out });
      if (_ncache.size > 100) _ncache.delete(_ncache.keys().next().value as string);
    }
    return json(out);
  } finally { _npending.delete(query); _release(); }
});
