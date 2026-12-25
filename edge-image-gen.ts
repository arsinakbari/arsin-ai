// Arsin AI Gemini image generation — Supabase Edge Function
// Secret required: POLLINATIONS_KEY (budget-capped, quest balance)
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
function bytesToDataUrl(buf: Uint8Array, mime = "image/jpeg") {
  let bin = "";
  for (let i = 0; i < buf.length; i += 32768) {
    bin += String.fromCharCode(...buf.subarray(i, i + 32768));
  }
  return "data:" + mime + ";base64," + btoa(bin);
}
function isJpeg(buf: Uint8Array) {
  return buf.length > 20000 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}
async function fetchSana(prompt: string, width: number, height: number) {
  const url = "https://image.pollinations.ai/prompt/" + encodeURIComponent(prompt) +
    "?model=sana&width=" + width + "&height=" + height +
    "&seed=" + Math.floor(Math.random() * 1e9) + "&nologo=true";
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error("sana-" + r.status);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (!isJpeg(buf)) throw new Error("sana-invalid-image");
  return buf;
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
  let body: { prompt?: string; width?: number; height?: number };
  try { body = await req.json(); } catch { return json({ error: "bad-json" }, 400); }
  const prompt = String(body.prompt || "").slice(0, 1200).trim();
  if (!prompt) return json({ error: "bad-input" }, 400);
  const width = Math.min(1536, Math.max(256, Number(body.width) || 1024));
  const height = Math.min(1536, Math.max(256, Number(body.height) || 1024));
  const quota = await claimImageQuota(userJson.email || "");
  if (!quota.ok) return json({ error: quota.error, message: quota.message || "" }, quota.status || 403);
  const gapKey = Deno.env.get("GAPGPT_KEY") || "";
  if (gapKey) {
    try {
      const gr = await fetch("https://api.gapgpt.ir/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + gapKey },
        body: JSON.stringify({ model: "gemini-2.5-flash-image", prompt, n: 1, size: width + "x" + height, response_format: "b64_json" }),
      });
      if (gr.ok) {
        const gj = await gr.json().catch(() => null);
        const b64 = gj?.data?.[0]?.b64_json;
        const gurl = gj?.data?.[0]?.url;
        if (b64) return json({ image: "data:image/jpeg;base64," + b64, model: "gemini-nano-banana-gap" });
        if (gurl) {
          const ir = await fetch(gurl);
          if (ir.ok) {
            const buf2 = new Uint8Array(await ir.arrayBuffer());
            let bin2 = "";
            for (let i = 0; i < buf2.length; i += 32768) bin2 += String.fromCharCode(...buf2.subarray(i, i + 32768));
            return json({ image: "data:image/jpeg;base64," + btoa(bin2), model: "gemini-nano-banana-gap" });
          }
        }
      }
    } catch { /* fall through to free model */ }
  }
  let lastStatus = 0;
  let lastDetail = "";
  if (key) {
    try {
      const url = "https://gen.pollinations.ai/image/" + encodeURIComponent(prompt) +
        "?model=z-image&width=" + width + "&height=" + height +
        "&nologo=true&seed=" + Math.floor(Math.random() * 1e9);
      const r = await fetch(url, {
        headers: { Authorization: "Bearer " + key },
        signal: AbortSignal.timeout(30000),
      });
      if (r.ok) {
        const buf = new Uint8Array(await r.arrayBuffer());
        if (isJpeg(buf)) return json({ image: bytesToDataUrl(buf), model: "z-image-turbo" });
        lastDetail = "z-image-invalid-image";
      } else {
        lastStatus = r.status;
        lastDetail = (await r.text()).slice(0, 200);
      }
    } catch (e) {
      lastDetail = String(e).slice(0, 200);
    }
  }
  /* مسیر رایگان سمت سرور؛ شبکه کاربر لازم نیست به Pollinations برسد */
  try {
    const buf = await fetchSana(prompt, width, height);
    return json({ image: bytesToDataUrl(buf), model: "sana-server" });
  } catch (e) {
    await releaseImageQuota(userJson.email || "", quota.day, quota.owner);
    return json({ error: "gen-failed", status: lastStatus, detail: (lastDetail + " | " + String(e)).slice(0, 200) }, 502);
  }
});
