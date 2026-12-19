// Cloudflare Pages worker (_worker.js) — handles POST /api/checkout, serves the site files for everything else
// Starts a Stripe payment for one CD plus shipping. The amount is worked out here, never taken from the page.
// Needs two settings in Cloudflare (Settings → Variables and Secrets):
//   STRIPE_SECRET_KEY       (secret)  sk_live_… or sk_test_…
//   STRIPE_PUBLISHABLE_KEY  (plain)   pk_live_… or pk_test_…
// The demo checkout (/demo, admin only) needs two more; only test keys are accepted there:
//   STRIPE_TEST_SECRET_KEY       (secret)  sk_test_…
//   STRIPE_TEST_PUBLISHABLE_KEY  (plain)   pk_test_…

const ITEM = "btw-cd";
const NAME = "bringthewaterbacktothevalley CD";
const PRICE = 300;                                   // Kč
const LIMIT = 100;                                   // copies
const OFFLINE = 81;                                  // copies sold outside the site (DMs); raise it when you sell one by hand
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
async function sold(env, seen = new Set()) {
  let n = 0, page;
  for (let i = 0; i < 5; i++) {
    const q = { query: `status:'succeeded' AND metadata['item']:'${ITEM}'`, limit: "100" };
    if (page) q.page = page;
    let r = REFUNDS ? await stripe(env, "GET", "payment_intents/search", { ...q, "expand[]": "data.latest_charge" }) : null;
    if (!r || !r.ok) { if (r) REFUNDS = false; r = await stripe(env, "GET", "payment_intents/search", q); }
    if (!r.ok || !Array.isArray(r.data.data)) throw new Error("count");
    for (const pi of r.data.data) {
      const c = pi.latest_charge;
      seen.add(pi.id);
      if (c && typeof c === "object" && c.refunded === true) continue;
      n += Math.max(1, parseInt(pi.metadata?.qty, 10) || 1);
    }
    if (!r.data.has_more) break;
    page = r.data.next_page;
  }
  return n;
}

// The exact count, for the checkout. Stripe's search can lag a minute behind, so the last 24 hours are also read
// straight from the list of payments. An unpaid checkout holds its copies for 15 minutes so two people can't pay for
// the last one at once; when a hold runs out, or the same buyer starts again, the old unpaid payment is cancelled
// so it can never go through later.
const HOLD = 15 * 60;
async function available(env, email) {
  const seen = new Set();
  let paid = await sold(env, seen), held = 0;
  const now = Math.floor(Date.now() / 1000);
  const r = await stripe(env, "GET", "payment_intents", { "created[gte]": String(now - 86400), limit: "100", "expand[]": "data.latest_charge" });
  if (!r.ok || !Array.isArray(r.data.data)) throw new Error("count");
  for (const pi of r.data.data) {
    if (pi.metadata?.item !== ITEM) continue;
    const q = Math.max(1, parseInt(pi.metadata?.qty, 10) || 1);
    if (pi.status === "succeeded") {
      const c = pi.latest_charge;
      if (!seen.has(pi.id) && !(c && typeof c === "object" && c.refunded === true)) paid += q;
    } else if (pi.status === "processing" || pi.status === "requires_capture") held += q;
    else if (["requires_payment_method", "requires_confirmation", "requires_action"].includes(pi.status)) {
      const mine = String(pi.metadata?.email || "").toLowerCase() === String(email || "").toLowerCase();
      if (!mine && now - pi.created < HOLD) held += q;
      else if (email) await stripe(env, "POST", `payment_intents/${pi.id}/cancel`, {});
    }
  }
  return { left: Math.max(0, LIMIT - OFFLINE - paid), free: LIMIT - OFFLINE - paid - held };
}

// copies left, kept for 15 seconds so page loads stay quick; the checkout itself always counts fresh
async function leftNow(env) {
  const key = new Request("https://cache.internal/btw-left");
  try {
    const hit = await caches.default.match(key);
    if (hit) return parseInt(await hit.text(), 10);
    const left = (await available(env, "")).left;
    await caches.default.put(key, new Response(String(left), { headers: { "cache-control": "max-age=15" } }));
    return left;
  } catch { return null; }
}

async function onRequestGet({ env }) {
  try { return json({ left: (await available(env, "")).left, refunds: REFUNDS }); }
  catch { return json({ error: "unavailable" }, 502); }
}

async function onRequestPost({ request, env }) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PUBLISHABLE_KEY) return json({ error: "not_configured" }, 500);
  let b; try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400); }
  // a demo page must never reach the live payment code, and a real page never the demo one
  const demo = await demoOn(request, env);
  if ((b.demo === true) !== demo) return json({ error: "demo_mismatch" }, 409);
  if (demo) env = demoEnv(env);
  const s = k => String(b[k] ?? "").trim().slice(0, 200);
  const d = { email: s("email"), name: s("name"), phone: s("phone").slice(0, 30), news: b.news === true, line1: s("line1"), line2: s("line2"), city: s("city"), postal: s("postal"), country: s("country").toUpperCase() };
  if (!/^\S+@\S+\.\S+$/.test(d.email) || !d.name || d.phone.replace(/\D/g, "").length < 6 || !d.line1 || !d.city || !d.postal || !/^[A-Z]{2}$/.test(d.country))
    return json({ error: "missing_details" }, 400);
  if (d.country !== "CZ") return json({ error: "country" }, 400);   // ships within the Czech Republic only

  const qty = Math.min(MAXQ, Math.max(1, parseInt(b.qty, 10) || 1));
  if (!demo) try {
    const { left, free } = await available(env, d.email);
    if (qty > left) return json({ error: "sold_out", left }, 409);
    if (qty > free) return json({ error: "held", left }, 409);   // the rest are in someone else's unfinished checkout
  }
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

/* ---------- admin panel, maintenance page, visitor password ----------
   The admin password is the Cloudflare secret ADMIN_PASSWORD (Settings → Variables and Secrets). Without it /admin stays shut and the site is always live.
   The switch and the scrambled visitor password are stored under the key "_site" in the NEWS store, next to the newsletter addresses. */
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
async function scramble(pw, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 10000 }, k, 256));
}
const cookieOf = (req, name) => { const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|; )" + name + "=([^;]+)")); return m ? m[1] : ""; };
async function pass(env, kind, extra, days) { const exp = Date.now() + days * 864e5; return exp + "." + (await hmac(env.ADMIN_PASSWORD, kind + ":" + exp + ":" + extra)); }
async function passOk(env, kind, extra, t) {
  const [exp, sig] = String(t || "").split(".");
  if (!env.ADMIN_PASSWORD || !exp || !sig || !(+exp > Date.now())) return false;
  return same(sig, await hmac(env.ADMIN_PASSWORD, kind + ":" + exp + ":" + extra));
}
const setCookie = (name, value, days) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.round(days * 86400)}`;
const isAdmin = (req, env) => passOk(env, "admin", "", cookieOf(req, "btw_admin"));
// demo checkout: the real checkout on Stripe's test keys, so nothing is charged and the sold-out count is untouched.
// Works only in a browser that is logged in as admin and has opened /demo; everyone else keeps seeing the live site.
const DEMO_LEFT = 10;
const demoReady = env => /^sk_test_/.test(env.STRIPE_TEST_SECRET_KEY || "") && /^pk_test_/.test(env.STRIPE_TEST_PUBLISHABLE_KEY || "");
const demoEnv = env => ({ STRIPE_SECRET_KEY: env.STRIPE_TEST_SECRET_KEY, STRIPE_PUBLISHABLE_KEY: env.STRIPE_TEST_PUBLISHABLE_KEY });
const demoOn = async (req, env) => cookieOf(req, "btw_demo") === "1" && demoReady(env) && (await isAdmin(req, env));
async function demoSwitch(request, env, on) {
  if (on && !(await isAdmin(request, env))) return new Response(null, { status: 302, headers: { location: "/admin", "cache-control": "no-store" } });
  if (on && !demoReady(env)) return html(SHELL(`<p>Stripe test keys not set in Cloudflare yet</p><p><a href="/admin">Back</a></p>`, ""), 503);
  return new Response(null, { status: 302, headers: { location: on ? "/" : "/admin", "cache-control": "no-store", "set-cookie": setCookie("btw_demo", on ? "1" : "", on ? 1 / 12 : 0) } });
}
const sameOrigin = req => req.headers.get("origin") === new URL(req.url).origin;
const MODES = ["live", "maintenance", "locked"];
async function siteState(env) {
  if (!env.NEWS || !env.ADMIN_PASSWORD) return { mode: "live" };
  try { const v = await env.NEWS.get("_site", { type: "json" }); return v && MODES.includes(v.mode) ? v : { mode: "live" }; }
  catch { return { mode: "live" }; }
}
// eight wrong passwords from one address shut the door for fifteen minutes
const TRIES = 8;
const ipOf = req => req.headers.get("cf-connecting-ip") || "unknown";
async function tries(env, ip) { try { return parseInt(await env.NEWS.get("_try:" + ip), 10) || 0; } catch { return 0; } }
async function miss(env, ip, n) { try { await env.NEWS.put("_try:" + ip, String(n + 1), { expirationTtl: 900 }); } catch {} }
async function subscribers(env) {
  const out = []; let cursor;
  for (let i = 0; i < 10; i++) {
    const r = await env.NEWS.list(cursor ? { cursor } : {});
    for (const k of r.keys) if (k.name.includes("@")) out.push(k.name);
    if (r.list_complete || !r.cursor) break;
    cursor = r.cursor;
  }
  return out;
}

const PEACE = `<svg class="peace" xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" role="img" aria-label="Peace"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="10.5"/><path d="M12 1.5v21M12 12l-7.4 7.4M12 12l7.4 7.4"/></g></svg>`;
const CSS = `:root{--bg:#fff;--fg:#262626;--hot:#ff5a00;--sans:"Helvetica Neue",Helvetica,Arial,sans-serif;--u:15px;--col:calc(var(--u)*23);--in:calc(var(--u)*2);--out:calc(var(--u)*4);color-scheme:light}
*{box-sizing:border-box}html,body{min-height:100%;overflow-x:clip}
body{background:var(--bg);color:var(--fg);font:400 11px/var(--u) var(--sans);letter-spacing:.01em;margin:0;-webkit-text-size-adjust:100%;display:flex;flex-direction:column;min-height:100vh;min-height:100dvh;
padding:calc(var(--in) + env(safe-area-inset-top,0px)) var(--u) calc(var(--in) + env(safe-area-inset-bottom,0px))}
a,button{color:inherit;font:inherit;line-height:inherit;background:none;border:0;border-radius:0;padding:0;margin:0;text-decoration:none;-webkit-tap-highlight-color:transparent;touch-action:manipulation;cursor:pointer}
@media (hover:hover){a,button{transition:background-color .18s ease,color .18s ease,box-shadow .18s ease,border-color .18s ease}a:hover,button:hover{background:var(--hot);color:var(--bg);box-shadow:-5px 0 0 var(--hot),5px 0 0 var(--hot)}.add:hover{border-color:var(--hot);box-shadow:none}}
::selection{background:var(--hot);color:var(--bg)}p{margin:0}[hidden]{display:none!important}
.mast{display:grid;justify-items:center;text-align:center;margin-bottom:var(--out)}
main,footer{width:min(100%,var(--col));margin-inline:auto}
main{flex:1 0 auto;display:flex;flex-direction:column;justify-content:center;row-gap:var(--out);text-align:center}
.box{display:grid;justify-items:center;width:100%;row-gap:var(--in)}
.field{display:block;width:50%;height:22px;border-bottom:1px solid var(--fg);overflow:hidden}
.field input{font:400 16px/32px var(--sans);letter-spacing:.01em;color:var(--fg);background:none;border:0;border-radius:0;padding:0;margin:0;text-align:center;outline:0;width:calc(100%/.6875);height:32px;transform:scale(.6875);transform-origin:0 0;-webkit-appearance:none;appearance:none}
.field input::placeholder{color:var(--fg);opacity:.45}
.field input:-webkit-autofill{-webkit-box-shadow:0 0 0 1000px var(--bg) inset;-webkit-text-fill-color:var(--fg);caret-color:var(--fg);transition:background-color 99999s}
.add{height:22px;width:50%;padding:0 var(--in);border:1px solid var(--fg);text-align:center}
.add:disabled{pointer-events:none;opacity:.4}
.msg{min-height:var(--u)}form.box{position:relative}form.box>.msg{position:absolute;left:0;right:0;top:calc(100% + var(--u))}
.modes{display:flex;justify-content:space-between;width:100%}
.modes button[aria-pressed="true"]{text-decoration:underline;text-underline-offset:3px}
.rows{display:flex;justify-content:space-between;width:100%}
footer{margin-top:var(--out);display:grid;justify-items:center}
.peace{display:inline-block;width:9.5px;height:9.5px;vertical-align:-1px;overflow:visible}`;
const SHELL = (body, script) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><title>bringthewaterbacktothevalley</title><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="icon" type="image/png" href="/icon.png"><style>${CSS}</style></head><body>
<header class="mast"><span>bringthewaterbacktothevalley</span><span>dirtythepressa &amp; arty</span></header>
<main>${body}</main>
<footer><span>${PEACE} 2026</span></footer>
<script>
const FALL=["#ff6a13","#e0a100","#c2185b","#a3410f","#7a2e6b","#7c8a12"];document.documentElement.style.setProperty("--hot",FALL[Math.floor(Math.random()*FALL.length)]);
const post=(url,body)=>fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body||{})}).then(async r=>({ok:r.ok,status:r.status,data:await r.json().catch(()=>({}))}));
const $=id=>document.getElementById(id);
${script}
</script></body></html>`;
const html = (body, status = 200, extra = {}) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", ...extra } });

const NEWS_FORM = `<form class="box" id="news" novalidate><label class="field"><input type="email" name="email" placeholder="email" autocomplete="email" inputmode="email" aria-label="Email" required></label><button type="submit" class="add">Sign up</button><span class="msg" role="status"></span></form>`;
const NEWS_JS = `$("news").addEventListener("submit",e=>{e.preventDefault();const f=e.target,m=f.querySelector(".msg"),v=f.email.value.trim();if(!/^\\S+@\\S+\\.\\S+$/.test(v)){m.textContent="That email doesn't look right";return;}m.textContent="One moment";post("/api/newsletter",{email:v,source:"page"}).then(r=>{if(!r.ok)throw 0;f.reset();m.textContent="Peace. You're in.";}).catch(()=>{m.textContent="Didn't go through, try again";});});`;

// what visitors get while the site is closed
function gatePage(mode) {
  if (mode === "locked") return html(SHELL(
    `<form class="box" id="pw" novalidate><label class="field"><input type="password" name="password" placeholder="password" autocomplete="off" aria-label="Password" required></label><button type="submit" class="add">Enter</button><span class="msg" role="status"></span></form>${NEWS_FORM}`,
    `$("pw").addEventListener("submit",e=>{e.preventDefault();const f=e.target,m=f.querySelector(".msg");if(!f.password.value){return;}m.textContent="One moment";post("/api/unlock",{password:f.password.value}).then(r=>{if(r.ok){location.reload();return;}m.textContent=r.status===429?"Too many tries, wait a while":"Wrong password";f.password.value="";}).catch(()=>{m.textContent="Didn't go through, try again";});});${NEWS_JS}`), 401);
  return html(SHELL(`<p>Under maintenance</p>${NEWS_FORM}`, NEWS_JS), 503, { "retry-after": "3600" });
}

function adminPage() {
  return html(SHELL(
    `<form class="box" id="in" novalidate hidden><label class="field"><input type="password" name="password" placeholder="admin password" autocomplete="current-password" aria-label="Admin password" required></label><button type="submit" class="add">Enter</button><span class="msg" role="status"></span></form>
<p id="off" hidden>Admin password not set in Cloudflare yet</p>
<div class="box" id="panel" hidden>
  <div class="modes" role="group" aria-label="Site"><button type="button" data-mode="live" aria-pressed="false">Live</button><button type="button" data-mode="maintenance" aria-pressed="false">Maintenance</button><button type="button" data-mode="locked" aria-pressed="false">Locked</button></div>
  <form class="box" id="lock" novalidate hidden><label class="field"><input type="text" name="password" placeholder="visitor password" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Visitor password"></label><button type="submit" class="add">Lock site</button></form>
  <span class="msg" id="said" role="status"></span>
  <div class="rows"><span id="count">Newsletter</span><button type="button" id="copy">Copy all</button></div>
  <div class="rows"><a href="/demo">Demo checkout</a></div>
  <div class="rows"><a href="/">View site</a><button type="button" id="out">Log out</button></div>
</div>`,
    `let S=null;const said=$("said");
function draw(){document.querySelectorAll("[data-mode]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.mode===S.mode)));$("count").textContent="Newsletter "+S.subscribers.length;$("lock").password.placeholder=S.hasVisitorPassword?"new visitor password":"visitor password";}
function open(d){S=d;$("in").hidden=true;$("panel").hidden=false;$("lock").hidden=S.mode!=="locked";draw();}
function load(){fetch("/api/admin/state").then(async r=>{const d=await r.json().catch(()=>({}));if(r.ok){open(d);return;}$("panel").hidden=true;if(d.error==="not_configured"){$("off").hidden=false;return;}$("in").hidden=false;});}
function save(body){said.textContent="One moment";return post("/api/admin/state",body).then(r=>{if(r.status===401){load();return;}if(!r.ok){said.textContent=r.data.error==="password"?"Visitor password needs 4 characters or more":"Didn't go through, try again";return;}open(r.data);$("lock").password.value="";said.textContent=S.mode==="live"?"Site is live":S.mode==="maintenance"?"Site shows the maintenance page":"Site is locked";}).catch(()=>{said.textContent="Didn't go through, try again";});}
$("in").addEventListener("submit",e=>{e.preventDefault();const f=e.target,m=f.querySelector(".msg");if(!f.password.value)return;m.textContent="One moment";post("/api/admin/login",{password:f.password.value}).then(r=>{f.password.value="";if(r.ok){m.textContent="";load();return;}m.textContent=r.status===429?"Too many tries, wait a while":"Wrong password";}).catch(()=>{m.textContent="Didn't go through, try again";});});
document.querySelectorAll("[data-mode]").forEach(b=>b.addEventListener("click",()=>{const m=b.dataset.mode;if(m==="locked"){$("lock").hidden=false;said.textContent="";if(S.hasVisitorPassword&&S.mode!=="locked"){said.textContent="Type a new visitor password, or press Lock site to keep the old one";}$("lock").password.focus();return;}$("lock").hidden=true;save({mode:m});}));
$("lock").addEventListener("submit",e=>{e.preventDefault();const v=e.target.password.value;if(!v&&!S.hasVisitorPassword){said.textContent="Type a visitor password first";return;}save(v?{mode:"locked",visitorPassword:v}:{mode:"locked"});});
$("copy").addEventListener("click",()=>{const t=S.subscribers.join("\\n");(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(()=>{said.textContent=S.subscribers.length+" copied";}).catch(()=>{said.textContent="Couldn't copy";});});
$("out").addEventListener("click",()=>{post("/api/admin/logout").then(()=>location.reload());});
load();`));
}

async function adminApi(request, env, pathname) {
  if (!env.ADMIN_PASSWORD || !env.NEWS) return json({ error: "not_configured" }, 503);
  if (request.method === "POST" && !sameOrigin(request)) return json({ error: "origin" }, 403);
  if (pathname === "/api/admin/login" && request.method === "POST") {
    const ip = ipOf(request), n = await tries(env, ip);
    if (n >= TRIES) return json({ error: "wait" }, 429);
    let b; try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400); }
    if (!same(await hmac("cmp", String(b.password ?? "")), await hmac("cmp", env.ADMIN_PASSWORD))) { await miss(env, ip, n); return json({ error: "wrong" }, 401); }
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": setCookie("btw_admin", await pass(env, "admin", "", 7), 7) } });
  }
  if (pathname === "/api/admin/logout" && request.method === "POST")
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": setCookie("btw_admin", "", 0) } });
  if (pathname === "/api/admin/state") {
    if (!(await isAdmin(request, env))) return json({ error: "login" }, 401);
    let st = await siteState(env);
    if (request.method === "POST") {
      let b; try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400); }
      if (!MODES.includes(b.mode)) return json({ error: "mode" }, 400);
      const next = { mode: b.mode, salt: st.salt, hash: st.hash };
      if (b.visitorPassword !== undefined) {
        const pw = String(b.visitorPassword);
        if (pw.length < 4 || pw.length > 200) return json({ error: "password" }, 400);
        next.salt = hex(crypto.getRandomValues(new Uint8Array(16))); next.hash = await scramble(pw, next.salt);
      }
      if (next.mode === "locked" && !next.hash) return json({ error: "password" }, 400);
      await env.NEWS.put("_site", JSON.stringify(next)); st = next;
    } else if (request.method !== "GET") return json({ error: "method" }, 405);
    return json({ mode: st.mode, hasVisitorPassword: !!st.hash, subscribers: await subscribers(env) });
  }
  return json({ error: "not_found" }, 404);
}

async function unlock(request, env) {
  if (!sameOrigin(request)) return json({ error: "origin" }, 403);
  const st = await siteState(env);
  if (st.mode !== "locked" || !st.hash) return json({ ok: true });
  const ip = ipOf(request), n = await tries(env, ip);
  if (n >= TRIES) return json({ error: "wait" }, 429);
  let b; try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400); }
  if (!same(await scramble(String(b.password ?? "").slice(0, 200), st.salt), st.hash)) { await miss(env, ip, n); return json({ error: "wrong" }, 401); }
  return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": setCookie("btw_pass", await pass(env, "visitor", st.hash, 30), 30) } });
}

// null when the visitor may see the site; otherwise the mode that keeps them out. A logged-in admin always gets through.
async function closedFor(request, env) {
  const st = await siteState(env);
  if (st.mode === "live") return null;
  if (await isAdmin(request, env)) return { mode: st.mode, admin: true };
  if (st.mode === "locked" && (await passOk(env, "visitor", st.hash, cookieOf(request, "btw_pass")))) return null;
  return { mode: st.mode };
}


const SITE = ["/", "/index.html", "/about", "/contact", "/newsletter", "/touch", "/thanks", "/checkout"];

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/admin" || pathname === "/admin/") return adminPage();
    if (pathname === "/demo" || pathname === "/demo/off") return demoSwitch(request, env, pathname === "/demo");
    if (pathname.startsWith("/api/admin/")) return adminApi(request, env, pathname);
    if (pathname === "/api/unlock") return request.method === "POST" ? unlock(request, env) : json({ error: "method" }, 405);
    // the site itself: closed to visitors in maintenance or locked mode
    // every page of the site is the same file: /about, /checkout and the rest all answer with it
    const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
    if (request.method === "GET" && SITE.includes(path)) {
      const home = path === "/" || path === "/index.html" ? request : new Request(new URL("/", request.url), request);
      const c = await closedFor(request, env);
      if (c && !c.admin) return gatePage(c.mode);
      // the copies left go into the page itself, so "1x left" / "Sold out" show the moment it loads
      const demo = await demoOn(request, env);
      const [r, left] = await Promise.all([env.ASSETS.fetch(home), demo ? DEMO_LEFT : leftNow(env)]);
      if (!r.ok) return r;
      let page = await r.text();
      if (left !== null) page = page.replace("<script>", `<script>window.BTW_LEFT=${left};${demo ? "window.BTW_DEMO=true;" : ""}</script><script>`);
      if (demo) page = page.replace("</body>", `<a href="/demo/off" style="position:fixed;left:15px;bottom:15px;z-index:9">Demo, exit</a></body>`);
      else if (c) {   // the admin sees the real site, with a note that visitors don't
        const note = `<a href="/admin" style="position:fixed;left:15px;bottom:15px;z-index:9">${c.mode === "locked" ? "Locked" : "Maintenance"} on</a>`;
        page = page.replace("</body>", note + "</body>");
      }
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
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
      if (request.method === "POST") { const c = await closedFor(request, env); if (c && !c.admin) return json({ error: "closed" }, 403); return onRequestPost({ request, env }); }
      if (request.method === "GET") return (await demoOn(request, env)) ? json({ left: DEMO_LEFT, demo: true }) : onRequestGet({ env });
      return json({ error: "method" }, 405);
    }
    // Apple Pay checks this address to confirm the domain; the file is Stripe's own, passed through unchanged
    if (pathname === "/.well-known/apple-developer-merchantid-domain-association")
      return fetch("https://stripe.com/files/apple-pay/apple-developer-merchantid-domain-association");
    // link-preview and home-screen icon: one of six peace signs on a soft patch of the bubble colour, picked at random on every request
    if (/^\/(apple-touch-icon(-precomposed)?|icon)\.png$/.test(pathname)) {
      const r = await env.ASSETS.fetch(new URL(`/glow-${1 + Math.floor(Math.random() * 6)}.png`, request.url));
      return new Response(r.body, { status: r.status, headers: { "content-type": "image/png", "cache-control": "no-store" } });
    }
    return env.ASSETS.fetch(request);
  },
};
