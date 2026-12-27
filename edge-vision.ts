// Arsin AI vision proxy — Supabase Edge Function (Verify JWT: off)
// Guest calls allowed with the publishable apikey header. Forwards the image
// server-side so networks that block OVH/free.ai directly still work.
// v7.26: AvalAI cheapest multimodal first (gpt-6-luna, 1/6 units per 1M;
// vision support assumed from the model family — verify on first deploy,
// override with secret AVALAI_VISION_MODEL), key from secret AVALAI_KEY or app_secrets table (admin panel entry);
// any error/402 falls back to the free providers below.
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

let _avalSkipUntil = 0;

// AvalAI key: env secret AVALAI_KEY first, else app_secrets table
// (Arsin pastes it in his admin panel). Cached 5 min; never logged.
let _avalKeyCache = { key: "", at: 0 };
async function getAvalKey(): Promise<string> {
  const envKey = Deno.env.get("AVALAI_KEY") || "";
  if (envKey) return envKey;
  const _age = Date.now() - _avalKeyCache.at;
  if (_avalKeyCache.key ? _age < 300000 : _age < 30000) return _avalKeyCache.key;
  let key = "";
  try {
    const url = Deno.env.get("SUPABASE_URL") || "";
    const svc = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (url && svc) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const r = await fetch(url + "/rest/v1/app_secrets?key=eq.AVALAI_KEY&select=value", {
        headers: { apikey: svc, Authorization: "Bearer " + svc },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (r.ok) {
        const rows = await r.json().catch(() => null);
        key = String(rows?.[0]?.value || "");
      }
    }
  } catch { key = ""; }
  _avalKeyCache = { key, at: Date.now() };
  return key;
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
        "تو Arsin AI هستی، دستیار هوش مصنوعی فارسی ساخته آرسین اکبری. تو همین الان تصویر را دریافت کرده‌ای و آن را می‌بینی؛ هرگز نگو چشم نداری، نمی‌توانی ببینی یا به دوربین دسترسی نداری. بر اساس خود تصویر دقیق تحلیل کن و به فارسی جواب بده. اگر سؤال امتحانی است اول جواب نهایی را کوتاه و واضح بگو، بعد اگر لازم بود یک خط توضیح.",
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
    let avalAnswer: string | null = null;
    const avalKey = Date.now() >= _avalSkipUntil ? await getAvalKey() : "";
    if (avalKey && Date.now() >= _avalSkipUntil) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 25000);
        const r = await fetch("https://api.avalai.ir/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + avalKey },
          body: JSON.stringify({
            model: Deno.env.get("AVALAI_VISION_MODEL") || "gpt-6-luna",
            messages, max_tokens: 600, temperature: 0.2,
          }),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (!r.ok) {
          if (r.status === 401 || r.status === 402 || r.status === 403) _avalSkipUntil = Date.now() + 600000;
          throw new Error("avalai-" + r.status);
        }
        const j = await r.json().catch(() => null);
        const ans = String(j?.choices?.[0]?.message?.content || "").trim();
        if (ans.length >= 3 && !NO_EYES.test(ans)) avalAnswer = ans;
      } catch { /* free fallback */ }
    }
    const answer = avalAnswer || await new Promise<string | null>((resolve) => {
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
