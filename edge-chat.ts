// Arsin AI chat proxy — Supabase Edge Function
// Forwards chat to free providers server-side (works on networks that block them directly)
// Providers are raced in parallel; a fast failure of one never blocks the others.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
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
): Promise<any> {
  const ctrl = new AbortController();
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
    for (const pr of providers) {
      tryProvider(pr, messages, timeoutMs)
        .then((j) => {
          if (!settled) {
            settled = true;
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body: { messages?: unknown };
  try { body = await req.json(); } catch { return json({ error: "bad-json" }, 400); }
  const messages = Array.isArray(body.messages) ? body.messages.slice(-6) : null;
  if (!messages || !messages.length) return json({ error: "bad-input" }, 400);

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(800);
    for (let i = 0; i < PROVIDERS.length; i += 4) {
      try {
        const j = await raceProviders(PROVIDERS.slice(i, i + 4), messages, 10000);
        return json(j);
      } catch { /* next batch */ }
    }
  }
  return json({ error: "all-providers-failed" }, 502);
});
