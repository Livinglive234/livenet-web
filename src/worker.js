import { handleAdmin } from "./admin.js";
import { getSession, handleAuth } from "./auth.js";
import { handleBlog } from "./blog.js";
import { handleComments } from "./comments.js";

// Cloudflare Worker for livenet.host.
// Handles POST /api/beta. Everything else is served from public/ by Cloudflare.
// Saves each request in the BETA_REQUESTS KV namespace, one per email. Optionally also posts
// to a Discord webhook if the DISCORD_WEBHOOK secret is set. Every request must
// pass a Cloudflare Turnstile check (needs the TURNSTILE_SECRET secret).

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// Hostnames Turnstile may report for tokens issued on our pages. Never add localhost here.
const TURNSTILE_HOSTNAMES = ["livenet.host", "livenet.beer"];
const TURNSTILE_ACTION = "beta-request";

async function passesTurnstile(data, request, env) {
  const token = data["cf-turnstile-response"];
  if (!env.TURNSTILE_SECRET || typeof token !== "string" || !token || token.length > 2048) return false;

  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({
        secret: env.TURNSTILE_SECRET,
        response: token,
        remoteip: request.headers.get("CF-Connecting-IP") ?? "",
      }),
    });
    const result = await response.json();
    return (
      result.success === true &&
      result.action === TURNSTILE_ACTION &&
      TURNSTILE_HOSTNAMES.includes(result.hostname)
    );
  } catch {
    return false;
  }
}

// The "Intended use" choices. The form sends the fixed key (the visible text is translated by browsers such as
// Chrome, which used to change what was sent); the English label is what gets saved and shown in /admin.
const USES = {
  playing: "Minecraft network (playing)",
  hosting: "Game server hosting",
  both: "Both",
  other: "Other",
};

async function handleBeta(request, env, ctx) {
  // Only signed-in people can ask for access, and the email is always the account's, whatever the form sent.
  // This comes first, so that nothing else (not even the honeypot's fake success) is answered to a signed-out post.
  const session = await getSession(request, env);
  if (!session) return json({ error: "Please sign in to request beta access." }, 401);
  if (!session.email) return json({ error: "Your account has no email address, so we can't take a request." }, 400);

  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "Invalid request." }, 400);
  }

  // Honeypot: bots fill this in. Pretend it worked.
  if (data.website) return json({ ok: true });

  // Turnstile gate. Fails closed.
  if (!(await passesTurnstile(data, request, env))) {
    return json({ error: "Verification failed. Please reload the page and try again." }, 400);
  }

  const name = String(data.name ?? "").trim().slice(0, 100);
  const email = String(session.email).trim().slice(0, 200);
  const use = typeof data.use === "string" && Object.hasOwn(USES, data.use) ? USES[data.use] : "";
  const reason = String(data.reason ?? "").trim().slice(0, 2000);

  if (typeof data.use === "string" && data.use !== "" && !use) {
    return json({ error: "Please choose one of the options for Intended use." }, 400);
  }
  if (!name || !email || !use || !reason) {
    return json({ error: "Please fill in every field." }, 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "That email address doesn't look right." }, 400);
  }

  if (!env.BETA_REQUESTS && !env.DISCORD_WEBHOOK) {
    return json({ error: "Requests aren't set up yet. Please try again later." }, 503);
  }

  const entry = { name, email, use, reason, status: "pending", submitted: new Date().toISOString() };

  // One request per email. A repeat looks like success but is not saved again.
  if (env.BETA_REQUESTS) {
    const key = `email:${email.toLowerCase()}`;
    if (await env.BETA_REQUESTS.get(key)) return json({ ok: true });
    await env.BETA_REQUESTS.put(key, JSON.stringify(entry));
  }

  if (env.DISCORD_WEBHOOK) {
    // The request is already saved, so a slow or failing Discord must not hold up or fail the visitor's response.
    // With no KV namespace the webhook is the only record, so then its result matters and is awaited.
    const notify = fetch(env.DISCORD_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `**New beta request**\n**Name:** ${name}\n**Email:** ${email}\n**Use:** ${use}\n**Reason:** ${reason}`.slice(0, 1900),
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (env.BETA_REQUESTS) {
      ctx.waitUntil(notify.catch((error) => console.error("beta webhook failed:", error?.name ?? "error")));
    } else {
      try {
        const response = await notify;
        if (!response.ok) throw new Error(`status ${response.status}`);
      } catch {
        return json({ error: "We couldn't record your request. Please try again later." }, 502);
      }
    }
  }

  return json({ ok: true });
}

// The L1ne product site lives at l1ne.livenet.host. Its pages are in public/l1ne-site/ and are
// served for that hostname only; the shared stylesheet and images are used as they are.
const L1NE_HOST = "l1ne.livenet.host";
const SHARED_ASSETS = ["/css/", "/img/", "/l1ne-site/"];

async function serveL1ne(request, env) {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  if (SHARED_ASSETS.some((prefix) => url.pathname.startsWith(prefix))) return env.ASSETS.fetch(request);

  // Only the site's own two pages. Everything else (including the rest of livenet.host) is a 404 here.
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/privacy" && url.pathname !== "/privacy/") return Response.redirect(new URL("/privacy/", url), 301);
  const page = path === "" ? "/l1ne-site/" : path === "/privacy" ? "/l1ne-site/privacy/" : null;
  if (!page) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });

  const target = new URL(request.url);
  target.pathname = page;
  return env.ASSETS.fetch(new Request(target, request));
}

// ---- Security headers -------------------------------------------------------
// Added to every response from this Worker (the admin dashboard sets its own, stricter policy and keeps it).
// The page policy: scripts only from this site plus Cloudflare Turnstile (the /beta form), images from this site
// and the panel's favicon, forms may post here or to the Authentik sign-in (a form response that redirects there
// is checked against form-action), and nothing may frame these pages (clickjacking on /account).
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "connect-src 'self'",
  "img-src 'self' data: https://panel.livenet.host",
  "style-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self' https://auth.livenet.host",
  "frame-ancestors 'none'",
].join("; ");
// The /beta page loads the Turnstile widget, which cannot be tested against the live site from here, so it
// enforces only the framing and base rules and reports (in the browser console) what the full policy would block.
const BETA_ENFORCED_CSP = "frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

export function withSecurityHeaders(request, response) {
  const secured = new Response(response.body, response); // copy, so the headers can be changed
  const headers = secured.headers;
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  const type = headers.get("Content-Type") ?? "";
  if (/^text\/html/i.test(type)) {
    headers.set("X-Frame-Options", "DENY");
    if (!headers.has("Content-Security-Policy")) {
      const { pathname } = new URL(request.url);
      if (pathname === "/beta" || pathname === "/beta/") {
        headers.set("Content-Security-Policy", BETA_ENFORCED_CSP);
        headers.set("Content-Security-Policy-Report-Only", PAGE_CSP);
      } else {
        headers.set("Content-Security-Policy", PAGE_CSP);
      }
    }
  }
  return secured;
}

async function route(request, env, ctx) {
  const { pathname, hostname } = new URL(request.url);

  if (hostname === L1NE_HOST) return serveL1ne(request, env);

  if (pathname === "/api/beta") {
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    return handleBeta(request, env, ctx);
  }

  if (pathname === "/api/comments" || pathname === "/api/comments/delete") return handleComments(request, env, ctx);

  if (pathname === "/admin" || pathname.startsWith("/admin/")) return handleAdmin(request, env);

  if (pathname === "/beta" || pathname === "/beta/") return handleAuth(request, env);

  if (pathname === "/blog" || pathname.startsWith("/blog/")) return handleBlog(request, env);

  if (pathname.startsWith("/auth/") || pathname === "/account" || pathname.startsWith("/account/")) return handleAuth(request, env);

  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(request, await route(request, env, ctx));
  },
};
