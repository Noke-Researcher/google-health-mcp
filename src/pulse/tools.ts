// MCP tools of this fork: get_daily_report and get_trends (plus an opt-in
// debug tool used only while confirming API field names against real data).

import { AuthError } from "../core/client.js";
import { MODEL_VERSION } from "./scoring.ts";
import { dailyReport, trends, REPORT_SCHEMA, TRENDS_MAX_DAYS, type ReportContext } from "./report.ts";

const json = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const RECONNECT = {
  status: "reconnect_required",
  model_version: MODEL_VERSION,
  schema: REPORT_SCHEMA,
  message:
    "O acesso à Google Health expirou ou foi revogado. No claude.ai: Definições → Conectores → este conector → Desligar e depois Ligar, e volta a autorizar com a tua conta Google.",
};

function run(fn: () => Promise<unknown>) {
  return async () => {
    try {
      return json(await fn());
    } catch (e: any) {
      if (e instanceof AuthError) return json(RECONNECT);
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ status: "error", model_version: MODEL_VERSION, message: e?.message || String(e) }) }] };
    }
  };
}

export function registerPulseTools(server: any, { z, makeContext, debug = false }: { z: any; makeContext: () => ReportContext; debug?: boolean }) {
  const annotations = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "get_daily_report",
    {
      description:
        "Pulse-style daily report from Google Health (Fitbit) data as deterministic JSON: recovery 1-99 % with zone and components (HRV 40 %, resting HR 25 %, sleep 25 %, breathing 10 %, SpO2/skin-temperature penalties), strain 0-21 from Karvonen heart-rate-reserve zones, sleep (need, debt, performance, efficiency, stages, hypnogram, bedtime tonight), Plews HRV traffic light and 7-day CV, Pulse Age from VO2max (FRIEND norms), the raw values used, model_version and data_quality. status is ok, partial or reconnect_required. Nights belong to the day you wake up.",
      inputSchema: z.object({ date: z.string().optional().describe("Day, YYYY-MM-DD. Default: today in the server's time zone.") }),
      annotations,
    },
    async (args: { date?: string }) => run(() => dailyReport(makeContext(), args?.date))(),
  );

  server.registerTool(
    "get_trends",
    {
      description: `Daily series for the last N days (ending today) as deterministic JSON for charts: recovery and zone, strain, sleep performance/duration/need/debt/efficiency/consistency, deep and REM minutes, HRV (RMSSD, lnRMSSD, Plews 7-day mean and normal range, 7-day CV), resting HR, breathing rate, SpO2, skin temperature, steps, VO2max; plus averages, current Pulse Age, model_version and data_quality. days: 1-${TRENDS_MAX_DAYS}.`,
      inputSchema: z.object({ days: z.number().int().min(1).max(TRENDS_MAX_DAYS).describe("Number of days, including today.") }),
      annotations,
    },
    async (args: { days: number }) => run(() => trends(makeContext(), args?.days))(),
  );

  if (!debug) return;

  // Opt-in (DEBUG_TOOLS=true): raw API payloads to confirm field names. Remove after testing.
  server.registerTool(
    "debug_api_raw",
    {
      description: "DEBUG ONLY. Raw Google Health API response for one data type and day (first points only), or the profile.",
      inputSchema: z.object({
        mode: z.enum(["list", "daily_rollup", "rollup_1h", "profile", "settings"]),
        data_type: z.string().optional(),
        kind: z.enum(["daily", "sample", "interval", "session", "sleep"]).optional(),
        date: z.string().optional(),
        limit: z.number().int().min(1).max(20).optional(),
      }),
      annotations,
    },
    async (a: any) =>
      run(async () => {
        const ctx = makeContext();
        const c: any = ctx.client;
        const date = a.date || ctx.today;
        const limit = a.limit ?? 3;
        if (a.mode === "profile") return c.request("/profile");
        if (a.mode === "settings") return c.request("/settings");
        if (!a.data_type) throw new Error("data_type required");
        if (a.mode === "list") {
          const pts = await c.listPoints(a.data_type, a.kind ?? "daily", date, date, { maxPages: 1, pageSize: limit });
          return { count: pts.length, points: pts.slice(0, limit) };
        }
        if (a.mode === "daily_rollup") return { points: (await c.dailyRollUp(a.data_type, date, date)).slice(0, limit) };
        const start = `${date}T10:00:00Z`;
        const pts = await c.rollUp(a.data_type, start, `${date}T11:00:00Z`, 60);
        return { count: pts.length, points: pts.slice(0, limit) };
      })(),
  );
}
