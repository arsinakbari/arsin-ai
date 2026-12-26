// Arsin AI TTS proxy — Supabase Edge Function (Verify JWT: off)
// Secret required: POLLINATIONS_KEY. Guest calls are free; text capped at 300 chars.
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
  if (arr.length >= 40) { _rl.set(key, arr); return Math.max(1, Math.ceil((arr[0] + 60000 - now) / 1000)); }
  arr.push(now); _rl.set(key, arr);
  if (_rl.size > 5000) for (const [k, v] of _rl) if (!v.length || now - v[v.length - 1] > 60000) _rl.delete(k);
  return 0;
}
function _acquire(): Promise<boolean> {
  if (_inFlight < 8) { _inFlight++; return Promise.resolve(true); }
  if (_waiters.length >= 16) return Promise.resolve(false);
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

const _tcache = new Map<string, { at: number; buf: ArrayBuffer; type: string }>();
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!req.headers.get("apikey")) return json({ error: "apikey-required" }, 401);
  const retry = _rateRetry(req);
  if (retry) return json({ error: "rate-limited", retry_after: retry }, 429, { "Retry-After": String(retry) });
  const key = Deno.env.get("POLLINATIONS_AUDIO_KEY") || Deno.env.get("POLLINATIONS_KEY") || "";
  if (!key) return json({ error: "not-configured" }, 503);
  let body: { text?: string };
  try { body = await req.json(); } catch { return json({ error: "bad-json" }, 400); }
  const text = String(body.text || "").slice(0, 300).trim();
  if (!text) return json({ error: "bad-input" }, 400);
  const tkey = await _sha(text);
  const thit = _tcache.get(tkey);
  if (thit && Date.now() - thit.at < 3600000) {
    return new Response(thit.buf.slice(0), { headers: { ...cors, "Content-Type": thit.type } });
  }
  if (!(await _acquire())) return json({ error: "busy", retry_after: 5 }, 503, { "Retry-After": "5" });
  try {
  const auth = { Authorization: "Bearer " + key };
  const save = (buf: ArrayBuffer, type: string) => {
    if (buf.byteLength < 300000) {
      _tcache.set(tkey, { at: Date.now(), buf, type });
      if (_tcache.size > 50) _tcache.delete(_tcache.keys().next().value as string);
    }
    return new Response(buf.slice(0), { headers: { ...cors, "Content-Type": type } });
  };
  // 1) OpenAI-compatible speech endpoint
  try {
    const r = await fetch("https://gen.pollinations.ai/v1/audio/speech", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/tts-1", voice: "alloy", input: text }),
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) {
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 500) return save(buf, r.headers.get("content-type") || "audio/mpeg");
    }
  } catch { /* fall through */ }
  // 2) GET audio endpoint fallback
  try {
    const url = "https://gen.pollinations.ai/audio/" + encodeURIComponent(text) +
      "?model=tts-1&voice=alloy";
    const r = await fetch(url, { headers: auth, signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 500) return save(buf, r.headers.get("content-type") || "audio/mpeg");
    }
    return json({ error: "tts-failed", status: r.status }, 502);
  } catch {
    return json({ error: "tts-failed" }, 502);
  }
  } finally { _release(); }
});
