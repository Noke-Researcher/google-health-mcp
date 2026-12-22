// Remote Google Health MCP server on Cloudflare Workers.
//
// Claude (web, mobile, desktop) connects to https://<worker>/mcp. The Worker
// is its own OAuth server for Claude and signs you in with Google upstream:
// your Google refresh token lives only inside the encrypted grant that the
// OAuth provider stores in KV, and is decrypted per request.

import { env as workerEnv } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp";
import { z } from "zod";

import { createClient } from "../core/client.js";
import { setTimeZone, today } from "../core/dates.js";
import { registerTools } from "../core/tools.js";
import { registerPulseTools } from "../pulse/tools.ts";
import { createCache } from "../pulse/cache.ts";
import { createTrainingStore } from "../pulse/training.ts";
import { GoogleHandler } from "./google-handler.js";
import { refreshGoogleToken } from "./google.js";

const VERSION = "1.4.0-pulse.1";
const EXTRA_TOOLS = ["health_workouts", "health_heart_rate_intraday", "health_activity", "health_body", "health_nutrition_and_hydration", "health_raw_data"];
const REAUTH_HINT = "Reconnect the connector in Claude (Settings → Connectors → this connector → Disconnect, then Connect)";

// Google access tokens cached per user for the life of this isolate (never persisted).
const tokenCache = new Map();

async function googleAccessToken(props, forceRefresh) {
  const key = props.userId;
  const hit = tokenCache.get(key);
  if (hit && !forceRefresh && hit.expiresAt - Date.now() > 120_000) return hit.accessToken;
  const fresh = await refreshGoogleToken(workerEnv, props.refreshToken, REAUTH_HINT);
  tokenCache.set(key, fresh);
  return fresh.accessToken;
}

function createServer() {
  const props = getMcpAuthContext()?.props;
  if (!props?.refreshToken) throw new Error("Not authenticated");
  const tz = workerEnv.TIME_ZONE || "Europe/Lisbon";
  setTimeZone(tz);

  const client = createClient({ getAccessToken: ({ forceRefresh }) => googleAccessToken(props, forceRefresh), reauthHint: REAUTH_HINT });
  const server = new McpServer({ name: "pulse-health", version: VERSION });
  registerPulseTools(server, {
    z,
    debug: workerEnv.DEBUG_TOOLS === "true",
    makeContext: () => ({
      client,
      env: workerEnv,
      tz,
      today: today(),
      cache: createCache(workerEnv.PULSE_CACHE, props.userId, props.refreshToken),
      training: createTrainingStore(workerEnv.PULSE_CACHE, props.userId, workerEnv.DATA_ENCRYPTION_KEY),
    }),
  });
  // Upstream health_* tools: only those that add raw detail the two Pulse tools do not
  // give and that work with this fork's read-only scopes. LEGACY_TOOLS=all registers every one.
  registerTools(server, {
    client,
    z,
    connectionInfo: async () => ({ mode: "remote", account: props.email, version: VERSION }),
    only: workerEnv.LEGACY_TOOLS === "all" ? null : EXTRA_TOOLS,
  });
  return server;
}

const mcpHandler = createMcpHandler(createServer);

// The provider needs this Worker's public /mcp URL. Build it from the first
// request so a fresh deploy works without editing any configuration.
let provider;
function getProvider(request) {
  provider ||= new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: { fetch: (req, env, ctx) => mcpHandler(req, env, ctx) },
    defaultHandler: GoogleHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    resourceMetadata: { resource: new URL("/mcp", request.url).href },
    accessTokenTTL: 3600,
  });
  return provider;
}

export default {
  fetch(request, env, ctx) {
    return getProvider(request).fetch(request, env, ctx);
  },
};
