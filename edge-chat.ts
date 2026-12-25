// Arsin AI chat proxy — Supabase Edge Function
// Forwards chat to free providers server-side (works on networks that block them directly)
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
const PROVIDERS = [
  { url: "https://api.free.ai/v1/chat/completions", model: "auto" },
  { url: "https://api.free.ai/v1/chat/completions", model: "auto-fast" },
  { url: "https://text.pollinations.ai/openai", model: "openai-fast" },
];
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body: { messages?: unknown };
  try { body = await req.json(); } catch { return json({ error: "bad-json" }, 400); }
  const messages = Array.isArray(body.messages) ? body.messages.slice(-6) : null;
  if (!messages || !messages.length) return json({ error: "bad-input" }, 400);
  for (const pr of PROVIDERS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const r = await fetch(pr.url, {
        method: "POST",
        headers: pr.gap
          ? { "Content-Type": "application/json", Authorization: "Bearer " + (Deno.env.get("GAPGPT_KEY") || "") }
          : { "Content-Type": "application/json" },
        body: JSON.stringify({ model: pr.model, messages }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!r.ok) continue;
      const j = await r.json().catch(() => null);
      const ans = j?.choices?.[0]?.message?.content;
      if (ans && String(ans).trim().length >= 5) return json(j);
    } catch { /* try next provider */ }
  }
  return json({ error: "all-providers-failed" }, 502);
});
