// Arsin AI TTS proxy — Supabase Edge Function (Verify JWT: off)
// Secret required: POLLINATIONS_KEY. Guest calls are free; text capped at 300 chars.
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
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!req.headers.get("apikey")) return json({ error: "apikey-required" }, 401);
  const key = Deno.env.get("POLLINATIONS_AUDIO_KEY") || Deno.env.get("POLLINATIONS_KEY") || "";
  if (!key) return json({ error: "not-configured" }, 503);
  let body: { text?: string };
  try { body = await req.json(); } catch { return json({ error: "bad-json" }, 400); }
  const text = String(body.text || "").slice(0, 300).trim();
  if (!text) return json({ error: "bad-input" }, 400);
  const auth = { Authorization: "Bearer " + key };
  // 1) OpenAI-compatible speech endpoint
  try {
    const r = await fetch("https://gen.pollinations.ai/v1/audio/speech", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/tts-1", voice: "alloy", input: text }),
    });
    if (r.ok) {
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 500) {
        return new Response(buf, {
          headers: { ...cors, "Content-Type": r.headers.get("content-type") || "audio/mpeg" },
        });
      }
    }
  } catch { /* fall through */ }
  // 2) GET audio endpoint fallback
  try {
    const url = "https://gen.pollinations.ai/audio/" + encodeURIComponent(text) +
      "?model=tts-1&voice=alloy";
    const r = await fetch(url, { headers: auth });
    if (r.ok) {
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 500) {
        return new Response(buf, {
          headers: { ...cors, "Content-Type": r.headers.get("content-type") || "audio/mpeg" },
        });
      }
    }
    return json({ error: "tts-failed", status: r.status }, 502);
  } catch {
    return json({ error: "tts-failed" }, 502);
  }
});
