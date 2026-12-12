// Cloudflare Pages worker (_worker.js) — handles POST /api/checkout, serves the site files for everything else
// Starts a Stripe payment for one CD plus shipping. The amount is worked out here, never taken from the page.
// Needs two settings in Cloudflare (Settings → Variables and Secrets):
//   STRIPE_SECRET_KEY       (secret)  sk_live_… or sk_test_…
//   STRIPE_PUBLISHABLE_KEY  (plain)   pk_live_… or pk_test_…

const ITEM = "btw-cd";
const NAME = "bringthewaterbacktothevalley CD";
const PRICE = 300;                                   // Kč
const LIMIT = 100;                                   // copies
const MAXQ = 10;                                     // copies per order
const SHIP = { CZ: ["Czech Republic", 119], EU: ["EU", 229], WORLD: ["Rest of world", 289] };
const EU = "AT BE BG HR CY DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(" ");
const zone = c => (c === "CZ" ? "CZ" : EU.includes(c) ? "EU" : "WORLD");

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function stripe(env, method, path, params) {
  const init = { method, headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } };
  let url = `https://api.stripe.com/v1/${path}`;
  if (params && method === "GET") url += `?${new URLSearchParams(params)}`;
  else if (params) { init.body = new URLSearchParams(params); init.headers["content-type"] = "application/x-www-form-urlencoded"; }
  const r = await fetch(url, init);
  return { ok: r.ok, data: await r.json() };
}

// copies already paid for through this checkout; a fully refunded order gives its copies back
let REFUNDS = true;                                  // false when the Stripe key may not read the charge, then refunded orders still count
async function sold(env) {
  let n = 0, page;
  for (let i = 0; i < 5; i++) {
    const q = { query: `status:'succeeded' AND metadata['item']:'${ITEM}'`, limit: "100" };
    if (page) q.page = page;
    let r = REFUNDS ? await stripe(env, "GET", "payment_intents/search", { ...q, "expand[]": "data.latest_charge" }) : null;
    if (!r || !r.ok) { if (r) REFUNDS = false; r = await stripe(env, "GET", "payment_intents/search", q); }
    if (!r.ok || !Array.isArray(r.data.data)) throw new Error("count");
    for (const pi of r.data.data) {
      const c = pi.latest_charge;
      if (c && typeof c === "object" && c.refunded === true) continue;
      n += Math.max(1, parseInt(pi.metadata?.qty, 10) || 1);
    }
    if (!r.data.has_more) break;
    page = r.data.next_page;
  }
  return n;
}

async function onRequestGet({ env }) {
  try { return json({ left: Math.max(0, LIMIT - (await sold(env))), refunds: REFUNDS }); }
  catch { return json({ error: "unavailable" }, 502); }
}

async function onRequestPost({ request, env }) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PUBLISHABLE_KEY) return json({ error: "not_configured" }, 500);
  let b; try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400); }
  const s = k => String(b[k] ?? "").trim().slice(0, 200);
  const d = { email: s("email"), name: s("name"), phone: s("phone").slice(0, 30), news: b.news === true, line1: s("line1"), line2: s("line2"), city: s("city"), postal: s("postal"), country: s("country").toUpperCase() };
  if (!/^\S+@\S+\.\S+$/.test(d.email) || !d.name || d.phone.replace(/\D/g, "").length < 6 || !d.line1 || !d.city || !d.postal || !/^[A-Z]{2}$/.test(d.country))
    return json({ error: "missing_details" }, 400);
  if (d.country !== "CZ") return json({ error: "country" }, 400);   // ships within the Czech Republic only

  const qty = Math.min(MAXQ, Math.max(1, parseInt(b.qty, 10) || 1));
  try { const left = LIMIT - (await sold(env)); if (qty > left) return json({ error: "sold_out", left: Math.max(0, left) }, 409); }
  catch { return json({ error: "unavailable" }, 502); }

  const z = zone(d.country), [zoneName, ship] = SHIP[z], total = (PRICE + ship) * qty;   // shipping is charged per copy
  const p = {
    amount: String(total * 100), currency: "czk",
    "automatic_payment_methods[enabled]": "true",
    description: `${qty} × ${NAME} + shipping (${zoneName})`,
    receipt_email: d.email,
    "shipping[name]": d.name,
    "shipping[phone]": d.phone,
    "shipping[address][line1]": d.line1,
    "shipping[address][city]": d.city,
    "shipping[address][postal_code]": d.postal,
    "shipping[address][country]": d.country,
    "metadata[item]": ITEM, "metadata[qty]": String(qty), "metadata[zone]": z, "metadata[shipping_czk]": String(ship * qty), "metadata[email]": d.email, "metadata[phone]": d.phone, "metadata[newsletter]": d.news ? "yes" : "no",
  };
  if (d.line2) p["shipping[address][line2]"] = d.line2;

  const r = await stripe(env, "POST", "payment_intents", p);
  if (!r.ok) return json({ error: "stripe", message: r.data?.error?.message || "" }, 502);
  return json({ clientSecret: r.data.client_secret, publishableKey: env.STRIPE_PUBLISHABLE_KEY, item: PRICE * qty, shipping: ship * qty, zone: zoneName, total, qty });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    // newsletter: one list for the signup page and the checkout tick box, stored in the NEWS key-value store
    if (pathname === "/api/newsletter") {
      if (request.method !== "POST") return json({ error: "method" }, 405);
      if (!env.NEWS) return json({ error: "not_configured" }, 500);
      let b; try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400); }
      const email = String(b.email ?? "").trim().toLowerCase().slice(0, 200);
      if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "email" }, 400);
      const source = b.source === "checkout" ? "checkout" : "page";
      if (!(await env.NEWS.get(email))) await env.NEWS.put(email, JSON.stringify({ source, added: new Date().toISOString() }));
      return json({ ok: true });
    }
    if (pathname === "/api/checkout") {
      if (request.method === "POST") return onRequestPost({ request, env });
      if (request.method === "GET") return onRequestGet({ env });
      return json({ error: "method" }, 405);
    }
    // Apple Pay checks this address to confirm the domain; the file is Stripe's own, passed through unchanged
    if (pathname === "/.well-known/apple-developer-merchantid-domain-association")
      return fetch("https://stripe.com/files/apple-pay/apple-developer-merchantid-domain-association");
    // link-preview and home-screen icon: one of six peace signs, picked at random on every request
    if (/^\/(apple-touch-icon(-precomposed)?|icon)\.png$/.test(pathname)) {
      const r = await env.ASSETS.fetch(new URL(`/peace-${1 + Math.floor(Math.random() * 6)}.png`, request.url));
      return new Response(r.body, { status: r.status, headers: { "content-type": "image/png", "cache-control": "no-store" } });
    }
    return env.ASSETS.fetch(request);
  },
};
