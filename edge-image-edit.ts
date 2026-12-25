// Arsin AI image edit proxy — Supabase Edge Function
// Secret required: POLLINATIONS_KEY (sk_ key, budget-capped, kontext only)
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

const OWNER_EMAILS = ["a65407118@gmail.com", "a65407118@hotmail.com"];
const IMAGE_LIMITS: Record<string, number> = { free: 2, plus: 50, pro: 100, ultra: 150 };
function tehranDay() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tehran", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
async function claimImageQuota(email: string) {
  const clean = String(email || "").toLowerCase();
  if (OWNER_EMAILS.includes(clean)) return { ok: true, owner: true, day: tehranDay() };
  const base = Deno.env.get("SUPABASE_URL") || "https://utsvimdvoubtaomocoex.supabase.co";
  const svc = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!svc) return { ok: false, status: 503, error: "quota-check-failed" };
  const h = { apikey: svc, Authorization: "Bearer " + svc, "Content-Type": "application/json" };
  let plan = "free";
  const pr = await fetch(base + "/rest/v1/user_plans?email=eq." + encodeURIComponent(clean) + "&select=plan", { headers: h });
  if (pr.ok) {
    const rows = await pr.json().catch(() => []);
    if (rows?.[0]?.plan && IMAGE_LIMITS[rows[0].plan]) plan = rows[0].plan;
  }
  const day = tehranDay();
  const cr = await fetch(base + "/rest/v1/rpc/claim_generation", {
    method: "POST", headers: h,
    body: JSON.stringify({ p_email: clean, p_day: day, p_kind: "image", p_limit: IMAGE_LIMITS[plan] }),
  });
  if (!cr.ok) return { ok: false, status: 503, error: "quota-check-failed" };
  const claimed = await cr.json().catch(() => false);
  if (claimed !== true) return { ok: false, status: 403, error: "quota-exceeded", message: "سهمیه امروز عکست تموم شده؛ باید اشتراک داشته باشید" };
  return { ok: true, owner: false, day };
}
async function releaseImageQuota(email: string, day: string, owner?: boolean) {
  if (owner) return;
  const base = Deno.env.get("SUPABASE_URL") || "https://utsvimdvoubtaomocoex.supabase.co";
  const svc = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!svc) return;
  try {
    await fetch(base + "/rest/v1/rpc/release_generation", {
      method: "POST",
      headers: { apikey: svc, Authorization: "Bearer " + svc, "Content-Type": "application/json" },
      body: JSON.stringify({ p_email: String(email || "").toLowerCase(), p_day: day, p_kind: "image" }),
    });
  } catch { /* best effort */ }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ") || auth.length < 30) {
    return json({ error: "login-required" }, 401);
  }
  const userRes = await fetch(
    (Deno.env.get("SUPABASE_URL") || "https://utsvimdvoubtaomocoex.supabase.co") + "/auth/v1/user",
    { headers: { apikey: Deno.env.get("SUPABASE_ANON_KEY") || "", Authorization: auth } },
  );
  if (!userRes.ok) return json({ error: "login-required" }, 401);
  const userJson = await userRes.json().catch(() => null);
  if (!userJson || !userJson.id) return json({ error: "login-required" }, 401);
  const key = Deno.env.get("POLLINATIONS_KEY") || "";
  if (!key) return json({ error: "not-configured" }, 503);
  let body: { prompt?: string; image?: string };
  try { body = await req.json(); } catch { return json({ error: "bad-json" }, 400); }
  const prompt = String(body.prompt || "").slice(0, 600).trim();
  let image = String(body.image || "");
  if (!prompt || !image) return json({ error: "bad-input" }, 400);
  const quota = await claimImageQuota(userJson.email || "");
  if (!quota.ok) return json({ error: quota.error, message: quota.message || "" }, quota.status || 403);
  const fail = async (body: unknown, status: number) => {
    await releaseImageQuota(userJson.email || "", quota.day, quota.owner);
    return json(body, status);
  };
  if (image.startsWith("data:image/")) {
    const b64 = image.split(",")[1] || "";
    if (b64.length > 4000000) return fail({ error: "image-too-large" }, 413);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "image/jpeg" }), "photo.jpg");
    const up = await fetch("https://media.pollinations.ai/upload", {
      method: "POST",
      headers: { Authorization: "Bearer " + key },
      body: form,
    });
    if (!up.ok) return fail({ error: "upload-failed", status: up.status }, 502);
    const uj = await up.json().catch(() => ({}));
    image = uj.url || uj.publicUrl || (uj.id ? "https://media.pollinations.ai/" + uj.id : "");
    if (!image) return fail({ error: "upload-no-url" }, 502);
  }
  if (!/^https:\/\//.test(image)) return fail({ error: "bad-input" }, 400);
  const url = "https://gen.pollinations.ai/image/" + encodeURIComponent(prompt) +
    "?model=kontext&image=" + encodeURIComponent(image) +
    "&width=1024&height=1024&nologo=true&seed=" + Math.floor(Math.random() * 1e9);
  const r = await fetch(url, { headers: { Authorization: "Bearer " + key } });
  if (!r.ok) {
    const t = await r.text();
    return fail({ error: "edit-failed", status: r.status, detail: t.slice(0, 200) }, 502);
  }
  const buf = new Uint8Array(await r.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 32768) {
    bin += String.fromCharCode(...buf.subarray(i, i + 32768));
  }
  return json({ image: "data:image/jpeg;base64," + btoa(bin) });
});
