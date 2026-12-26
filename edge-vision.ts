// Arsin AI vision proxy — Supabase Edge Function (Verify JWT: off)
// Guest calls allowed with the publishable apikey header. Forwards the image
// server-side so networks that block OVH/free.ai directly still work.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX_IMAGE_CHARS = 1_500_000; // ~1.5MB data URL per image
const PROVIDERS = [
  {
    url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions",
    model: "Qwen2.5-VL-72B-Instruct",
    timeoutMs: 15000,
  },
  {
    url: "https://api.free.ai/v1/chat/completions",
    model: "auto",
    timeoutMs: 25000,
  },
];
function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...extra },
  });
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
  if (arr.length >= 20) { _rl.set(key, arr); return Math.max(1, Math.ceil((arr[0] + 60000 - now) / 1000)); }
  arr.push(now); _rl.set(key, arr);
  if (_rl.size > 5000) for (const [k, v] of _rl) if (!v.length || now - v[v.length - 1] > 60000) _rl.delete(k);
  return 0;
}
function _acquire(): Promise<boolean> {
  if (_inFlight < 12) { _inFlight++; return Promise.resolve(true); }
  if (_waiters.length >= 24) return Promise.resolve(false);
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

const _vcache = new Map<string, { at: number; answer: string }>();
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!req.headers.get("apikey")) return json({ error: "apikey-required" }, 401);
  const retry = _rateRetry(req);
  if (retry) return json({ error: "rate-limited", retry_after: retry }, 429, { "Retry-After": String(retry) });
  let body: { question?: string; image?: string; images?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad-json" }, 400);
  }
  const question = String(body.question || "").slice(0, 4000).trim() ||
    "این عکس را دقیق ببین و به فارسی توضیح بده.";
  const images: string[] = [];
  if (typeof body.image === "string" && body.image) images.push(body.image);
  if (Array.isArray(body.images)) {
    for (const im of body.images) {
      if (typeof im === "string" && im && images.indexOf(im) === -1) images.push(im);
    }
  }
  if (!images.length) return json({ error: "bad-input" }, 400);
  if (images.length > 4) images.length = 4;
  for (const im of images) {
    if (im.length > MAX_IMAGE_CHARS) return json({ error: "image-too-large" }, 413);
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,/.test(im)) {
      return json({ error: "bad-image" }, 400);
    }
  }
  const content: unknown[] = [{ type: "text", text: question }];
  for (const im of images) {
    content.push({ type: "image_url", image_url: { url: im } });
  }
  const messages = [
    {
      role: "system",
      content:
        "تو Arsin AI هستی، دستیار هوش مصنوعی فارسی ساخته آرسین اکبری. تو همین الان تصویر را دریافت کرده‌ای و آن را می‌بینی؛ هرگز نگو چشم نداری، نمی‌توانی ببینی یا به دوربین دسترسی نداری. بر اساس خود تصویر دقیق تحلیل کن و به فارسی جواب بده.",
    },
    { role: "user", content },
  ];
  const NO_EYES =
    /(چشم ندارم|نمی‌توانم ببینم|نمیتونم ببینم|قابلیت دیدن ندارم|دسترسی به دوربین ندارم|تصویری دریافت نکردم|عکسی به دستم نرسید|نمی‌توانم تصویر|توانایی دیدن ندارم)/;
  const controllers: AbortController[] = [];
  function attempt(pr: (typeof PROVIDERS)[number]): Promise<string> {
    return new Promise((resolve, reject) => {
      const ctrl = new AbortController();
      controllers.push(ctrl);
      const timer = setTimeout(() => ctrl.abort(), pr.timeoutMs);
      fetch(pr.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: pr.model, messages }),
        signal: ctrl.signal,
      })
        .then(async (r) => {
          clearTimeout(timer);
          if (!r.ok) throw new Error(String(r.status));
          const j = await r.json().catch(() => null);
          const ans = String(j?.choices?.[0]?.message?.content || "").trim();
          if (ans.length >= 3 && !NO_EYES.test(ans)) resolve(ans);
          else reject(new Error("weak"));
        })
        .catch((e) => {
          clearTimeout(timer);
          reject(e);
        });
    });
  }
  const vkey = await _sha(question + "|" + images.join("|").slice(0, 200000));
  const vhit = _vcache.get(vkey);
  if (vhit && Date.now() - vhit.at < 600000) return json({ answer: vhit.answer });
  if (!(await _acquire())) return json({ error: "busy", retry_after: 5 }, 503, { "Retry-After": "5" });
  try {
    // OVH first; free.ai only hedges in after 5s or if OVH fails (half the load)
    const answer = await new Promise<string | null>((resolve) => {
      let done = false, started = 0, failed = 0;
      const finish = (ans: string | null) => {
        if (done) return; done = true;
        controllers.forEach((c) => { try { c.abort(); } catch { /* noop */ } });
        resolve(ans);
      };
      const start = (pr: (typeof PROVIDERS)[number]) => {
        if (done) return; started++;
        attempt(pr).then(finish).catch(() => {
          failed++;
          if (started < PROVIDERS.length) start(PROVIDERS[started]);
          else if (failed >= started) finish(null);
        });
      };
      start(PROVIDERS[0]);
      setTimeout(() => { if (!done && started < PROVIDERS.length) start(PROVIDERS[started]); }, 5000);
    });
    if (answer) {
      _vcache.set(vkey, { at: Date.now(), answer });
      if (_vcache.size > 50) _vcache.delete(_vcache.keys().next().value as string);
      return json({ answer });
    }
    return json({ error: "vision-failed" }, 502);
  } finally { _release(); }
});
