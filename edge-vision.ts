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
  // مسابقه موازی OVH و free.ai؛ اولین جواب خوب برنده است
  const answer = await new Promise<string | null>((resolve) => {
    let pending = PROVIDERS.length;
    let done = false;
    for (const pr of PROVIDERS) {
      attempt(pr).then((ans) => {
        if (done) return;
        done = true;
        controllers.forEach((c) => { try { c.abort(); } catch { /* noop */ } });
        resolve(ans);
      }).catch(() => {
        pending--;
        if (pending === 0 && !done) resolve(null);
      });
    }
  });
  if (answer) return json({ answer });
  return json({ error: "vision-failed" }, 502);
});
