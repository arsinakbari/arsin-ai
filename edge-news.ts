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
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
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
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!req.headers.get("apikey")) return json({ error: "apikey-required" }, 401);
  let body: { query?: string };
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const query = String(body.query || "").slice(0, 200).trim() || "ایران";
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
  return json({ query, items: deduped.slice(0, 8) });
});
