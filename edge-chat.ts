// Arsin AI chat proxy — Supabase Edge Function
// Forwards chat to free providers server-side (works on networks that block them directly)
// Providers are raced in parallel; a fast failure of one never blocks the others.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...extra },
  });
}
// Many free servers, raced in batches of 4 (tested 2026-12-26)
const PROVIDERS = [
  { url: "https://api.free.ai/v1/chat/completions", model: "auto" },
  { url: "https://api.kilo.ai/api/gateway/chat/completions", model: "prime-intellect/intellect-4:free" },
  { url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions", model: "Qwen3.8-27B" },
  { url: "https://api.free.ai/v1/chat/completions", model: "auto-fast" },
  { url: "https://api.kilo.ai/api/gateway/chat/completions", model: "kilo-auto/free" },
  { url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions", model: "gemma-4-26b-a4b" },
  { url: "https://api.free.ai/v1/chat/completions", model: "auto-coding" },
  { url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions", model: "Qwen2.5-VL-72B-Instruct" },
];

function goodAnswer(j: any): boolean {
  const ans = j?.choices?.[0]?.message?.content;
  if (!ans || String(ans).trim().length < 5) return false;
  const text = String(ans);
  // Reject garbled answers with CJK characters (wrong-language model output)
  if (/[぀-ヿ一-鿿가-힯]/.test(text)) return false;
  return true;
}

async function tryProvider(
  pr: { url: string; model: string },
  messages: unknown[],
  timeoutMs: number,
  outer?: AbortController,
): Promise<any> {
  const ctrl = outer || new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(pr.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: pr.model, messages }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("http-" + r.status);
    const j = await r.json().catch(() => null);
    if (!goodAnswer(j)) throw new Error("bad-answer");
    return j;
  } finally {
    clearTimeout(timer);
  }
}

// Race providers; resolves with the first good answer, rejects only if all fail.
function raceProviders(
  providers: { url: string; model: string }[],
  messages: unknown[],
  timeoutMs: number,
): Promise<any> {
  return new Promise((resolve, reject) => {
    let pending = providers.length;
    let settled = false;
    const ctrls: AbortController[] = [];
    for (const pr of providers) {
      const ctrl = new AbortController();
      ctrls.push(ctrl);
      tryProvider(pr, messages, timeoutMs, ctrl)
        .then((j) => {
          if (!settled) {
            settled = true;
            ctrls.forEach((c) => { try { c.abort(); } catch { /* noop */ } });
            resolve(j);
          }
        })
        .catch(() => {
          pending--;
          if (pending === 0 && !settled) reject(new Error("all-failed"));
        });
    }
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
  if (_inFlight < 24) { _inFlight++; return Promise.resolve(true); }
  if (_waiters.length >= 48) return Promise.resolve(false);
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

// Answer cache + in-flight dedupe for common first questions (no news/book/name context)
const _cache = new Map<string, { at: number; j: any }>();
const _pending = new Map<string, Promise<any>>();
let _rotate = 0;
function _cacheable(messages: any[]): boolean {
  if (messages.length > 3) return false;
  const all = messages.map((m) => typeof m?.content === "string" ? m.content : "").join("\n");
  if (/آخرین خبرهای واقعی|بر اساس کتاب|متن کتاب|اسم کاربر|امروز|الان ساعت/.test(all)) return false;
  const last = messages[messages.length - 1];
  return typeof last?.content === "string" && last.content.length <= 500;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body: { messages?: unknown };
  try { body = await req.json(); } catch { return json({ error: "bad-json" }, 400); }
  const raw = Array.isArray(body.messages) ? body.messages.slice(-6) : null;
  if (!raw || !raw.length) return json({ error: "bad-input" }, 400);
  const messages = raw.map((m: any) => ({
    role: String(m?.role || "user").slice(0, 20),
    content: typeof m?.content === "string" ? m.content.slice(0, 8000) : m?.content,
  }));
  const retry = _rateRetry(req);
  if (retry) return json({ error: "rate-limited", retry_after: retry }, 429, { "Retry-After": String(retry) });

  const cacheable = _cacheable(messages);
  const key = cacheable ? await _sha(JSON.stringify(messages)) : "";
  if (cacheable) {
    const hit = _cache.get(key);
    if (hit && Date.now() - hit.at < 600000) return json(hit.j);
    const pend = _pending.get(key);
    if (pend) { try { return json(await pend); } catch { /* fall through */ } }
  }
  if (!(await _acquire())) return json({ error: "busy", retry_after: 5 }, 503, { "Retry-After": "5" });
  const work = (async () => {
    // batches of 2 (was 4), rotated so users spread across providers;
    // one short retry of the first batch only, with jitter
    const off = (_rotate += 2) % PROVIDERS.length;
    const order = PROVIDERS.slice(off).concat(PROVIDERS.slice(0, off));
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(600 + Math.random() * 900);
      const batches = attempt === 0 ? order : order.slice(0, 2);
      for (let i = 0; i < batches.length; i += 2) {
        if (req.signal?.aborted) throw new Error("client-gone");
        try {
          return await raceProviders(batches.slice(i, i + 2), messages, 8000);
        } catch { /* next batch */ }
      }
    }
    throw new Error("all-providers-failed");
  })();
  if (cacheable) _pending.set(key, work);
  try {
    const j = await work;
    if (cacheable) {
      _cache.set(key, { at: Date.now(), j });
      if (_cache.size > 200) _cache.delete(_cache.keys().next().value as string);
    }
    return json(j);
  } catch {
    return json({ error: "all-providers-failed" }, 502);
  } finally {
    if (cacheable) _pending.delete(key);
    _release();
  }
});
