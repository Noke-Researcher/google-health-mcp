// Browser-facing routes: consent page, Google sign-in and callback.
// Adapted from Cloudflare's remote-mcp-google-oauth demo (MIT).

import { Hono } from "hono";
import {
  addApprovedClient,
  bindStateToSession,
  createOAuthState,
  generateCSRFProtection,
  isClientApproved,
  OAuthError,
  renderApprovalDialog,
  validateCSRFToken,
  validateOAuthState,
} from "./workers-oauth-utils.ts";
import { googleAuthorizeUrl, exchangeGoogleCode, googleUserInfo } from "./google.js";
import { SCOPES } from "../core/client.js";

const app = new Hono();

// Key for signing the consent cookies. COOKIE_ENCRYPTION_KEY is optional:
// without it a key is derived from the Google client secret.
async function cookieKey(env) {
  if (env.COOKIE_ENCRYPTION_KEY) return env.COOKIE_ENCRYPTION_KEY;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`google-health-mcp:cookies:${env.GOOGLE_CLIENT_SECRET}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SERVER_INFO = {
  name: "Pulse Health MCP",
  description: "Private, read-only access to your Google Health data (Fitbit): sleep, HRV, resting heart rate, heart rate, SpO2, breathing rate, skin temperature, activity, workouts, VO2max, nutrition and hydration (e.g. from MacroFactor) and profile (age, sex). When Claude calls a tool, the data is fetched from Google, scored and sent to Claude (Anthropic). Stored: an encrypted sign-in token, an encrypted cache of past days' minute heart rate (unreadable without your sign-in, expires after 120 days) and, only if you log them, your own training sessions (encrypted). Unofficial; not affiliated with Google, Fitbit or WHOOP. Not a medical device.",
};

const page = (title, body, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
      `<body style="font-family:-apple-system,system-ui,sans-serif;max-width:560px;margin:64px auto;padding:0 20px;line-height:1.5"><h2>${title}</h2>${body}</body>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );

function checkConfig(env) {
  // ALLOWED_EMAILS is mandatory in this fork: without it the server refuses every sign-in.
  const missing = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ALLOWED_EMAILS"].filter((k) => !env[k]);
  if (!env.OAUTH_KV) missing.push("OAUTH_KV (KV binding)");
  return missing.length ? page("Setup incomplete", `<p>Missing Worker secrets: <code>${missing.join(", ")}</code>. See the README.</p>`, 500) : null;
}

function redirectToGoogle(request, env, stateToken, headers = {}) {
  return new Response(null, {
    status: 302,
    headers: { ...headers, location: googleAuthorizeUrl(env, { redirectUri: new URL("/callback", request.url).href, state: stateToken }) },
  });
}

app.get("/", (c) =>
  page(
    "Pulse Health MCP",
    `<p>A private, single-user server that reads its owner's Google Health (Fitbit) data, read-only, and computes recovery, strain and sleep scores for use in Claude.</p>` +
      `<p>Only the owner's Google account can sign in. Source code: <a href="https://github.com/Noke-Researcher/google-health-mcp">github.com/Noke-Researcher/google-health-mcp</a>.</p>` +
      `<p>Connector URL: <code>${new URL("/mcp", c.req.url).href}</code></p>` +
      `<p><a href="/privacy">Privacy policy</a></p>`,
  ),
);

app.get("/privacy", () =>
  page(
    "Privacy policy",
    `<p><b>Who uses it.</b> This is a personal, non-commercial server used by one person, its owner. Sign-in is refused for every other Google account.</p>` +
      `<p><b>What it reads.</b> With the owner's consent it reads, read-only, Google Health data: sleep, activity and fitness, health metrics and measurements, nutrition and hydration, and profile (age, sex). It never writes or deletes Google Health data.</p>` +
      `<p><b>Where data goes.</b> Data is fetched from Google only when the owner's Claude client calls a tool, is scored on this server and is returned to that client (Claude, by Anthropic). It is not sold, shared, used for advertising or used to train models by this server.</p>` +
      `<p><b>What is stored.</b> An encrypted Google sign-in token, and an encrypted cache of past days' minute heart rate that expires after 120 days and can only be decrypted with the owner's sign-in. If the owner logs training sessions (time, duration, effort, exercises), they are stored encrypted with a key that exists only as a Worker secret, until the owner deletes them. All of this lives in Cloudflare Workers KV.</p>` +
      `<p><b>Revoking access.</b> Remove the app at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a> or disconnect the connector in Claude; the token then stops working and the cache becomes unreadable.</p>` +
      `<p><b>Google API Services User Data Policy.</b> Use and transfer of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>` +
      `<p>Not a medical device. Not affiliated with Google, Fitbit or WHOOP.</p>`,
  ),
);

app.get("/authorize", async (c) => {
  const bad = checkConfig(c.env);
  if (bad) return bad;
  const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  if (!oauthReqInfo.clientId) return c.text("Invalid request", 400);

  if (await isClientApproved(c.req.raw, oauthReqInfo.clientId, await cookieKey(c.env))) {
    const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
    const { setCookie } = await bindStateToSession(stateToken);
    return redirectToGoogle(c.req.raw, c.env, stateToken, { "Set-Cookie": setCookie });
  }

  const { token: csrfToken, setCookie } = generateCSRFProtection();
  return renderApprovalDialog(c.req.raw, {
    client: await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId),
    csrfToken,
    server: SERVER_INFO,
    setCookie,
    state: { oauthReqInfo },
  });
});

app.post("/authorize", async (c) => {
  try {
    const formData = await c.req.raw.formData();
    validateCSRFToken(formData, c.req.raw);
    const encoded = formData.get("state");
    if (typeof encoded !== "string") return c.text("Missing state", 400);
    let state;
    try {
      state = JSON.parse(atob(encoded));
    } catch {
      return c.text("Invalid state", 400);
    }
    if (!state.oauthReqInfo?.clientId) return c.text("Invalid request", 400);

    const approvedCookie = await addApprovedClient(c.req.raw, state.oauthReqInfo.clientId, await cookieKey(c.env));
    const { stateToken } = await createOAuthState(state.oauthReqInfo, c.env.OAUTH_KV);
    const { setCookie } = await bindStateToSession(stateToken);
    const headers = new Headers();
    headers.append("Set-Cookie", approvedCookie);
    headers.append("Set-Cookie", setCookie);
    headers.set("location", googleAuthorizeUrl(c.env, { redirectUri: new URL("/callback", c.req.url).href, state: stateToken }));
    return new Response(null, { status: 302, headers });
  } catch (e) {
    if (e instanceof OAuthError) return e.toResponse();
    return c.text(`Internal error: ${e.message}`, 500);
  }
});

app.get("/callback", async (c) => {
  let oauthReqInfo, clearCookie;
  try {
    ({ oauthReqInfo, clearCookie } = await validateOAuthState(c.req.raw, c.env.OAUTH_KV));
  } catch (e) {
    if (e instanceof OAuthError) return e.toResponse();
    return c.text("Internal error", 500);
  }

  const err = c.req.query("error");
  if (err) return page("Sign-in cancelled", `<p>Google returned: <code>${err.replace(/[<>&"]/g, "")}</code>. Close this tab and try connecting again.</p>`, 400);
  const code = c.req.query("code");
  if (!code) return c.text("Missing code", 400);

  let tokens, user;
  try {
    tokens = await exchangeGoogleCode(c.env, { code, redirectUri: new URL("/callback", c.req.url).href });
    user = await googleUserInfo(tokens.access_token);
  } catch (e) {
    return page("Sign-in failed", `<p>${String(e.message).replace(/[<>&]/g, "")}</p>`, 502);
  }

  const allowed = (c.env.ALLOWED_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  // Fail closed: an empty or missing ALLOWED_EMAILS lets nobody in.
  if (!user.email_verified || !allowed.includes(String(user.email).toLowerCase())) {
    return page("Access denied", "<p>This Google account is not allowed to use this server.</p>", 403);
  }
  if (!tokens.refresh_token) {
    return page("Sign-in incomplete", "<p>Google did not return a refresh token. Remove this app's access at <a href=\"https://myaccount.google.com/permissions\">myaccount.google.com/permissions</a> and connect again.</p>", 400);
  }
  const granted = (tokens.scope || "").split(" ");
  const missing = SCOPES.filter((s) => !granted.includes(s));

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReqInfo,
    userId: user.sub,
    scope: oauthReqInfo.scope,
    metadata: { label: user.email, missingScopes: missing },
    // Encrypted by the OAuth provider; only decryptable with a token Claude holds.
    props: { userId: user.sub, email: user.email, refreshToken: tokens.refresh_token },
  });

  const headers = new Headers({ Location: redirectTo });
  if (clearCookie) headers.set("Set-Cookie", clearCookie);
  return new Response(null, { status: 302, headers });
});

export { app as GoogleHandler };
