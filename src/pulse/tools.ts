// MCP tools of this fork: get_daily_report and get_trends (plus an opt-in
// debug tool used only while confirming API field names against real data).

import { AuthError } from "../core/client.js";
import { parseWorkout } from "./data.ts";
import { MODEL_VERSION } from "./scoring.ts";
import { dailyReport, trends, REPORT_SCHEMA, TRENDS_MAX_DAYS, type ReportContext } from "./report.ts";
import { addDays, localParts, type Workout } from "./scoring.ts";
import { MAX_SESSIONS, TRAINING_METHOD, freeWearableSessions, linkWearable, loadMetrics, normaliseSession, sessionOut, sortSessions, wearableOut } from "./training.ts";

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

  registerTrainingTools(server, z, makeContext);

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

// ---------------------------------------------------------------- manual training log

const NO_STORE =
  "O registo de treinos está desligado: falta o segredo DATA_ENCRYPTION_KEY no Worker (npx wrangler secret put DATA_ENCRYPTION_KEY).";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Wearable exercise sessions starting on local days from..to (one API call). */
async function wearableSessions(ctx: ReportContext, from: string, to: string): Promise<Workout[]> {
  const pts = await (ctx.client as any).listPoints("exercise", "session", from, to, { pageSize: 100 });
  return pts.map(parseWorkout).filter((w: Workout | null): w is Workout => !!w).filter((w: Workout) => { const d = localParts(w.start, ctx.tz).date; return d >= from && d <= to; });
}

function registerTrainingTools(server: any, z: any, makeContext: () => ReportContext) {
  const exercise = z.object({
    name: z.string().min(1).max(80).describe("Exercise name, e.g. Agachamento"),
    sets: z.number().int().min(1).max(50).optional(),
    reps: z.number().int().min(1).max(200).optional().describe("Reps per set"),
    load_kg: z.number().min(0).max(1000).optional().describe("Load per rep in kg"),
    rir: z.number().min(0).max(10).optional().describe("Reps in reserve"),
  });

  server.registerTool(
    "log_training_session",
    {
      description:
        "Save a training session with its session RPE (CR-10, asked about 30 min after the session) and optionally exercises (sets, reps, kg). It may belong to an exercise session the user started on the wearable (e.g. strength training in Google Health): first call list_training_sessions for that day and look at unlogged_wearable_sessions. If there is one, ASK the user whether these exercises belong to it (say its start time, name and duration); if yes, omit start_time and duration_min (or pass its start_time) and the server links it and uses its exact time window and duration. If there is none, ask for start time and duration. Never guess start time, duration or RPE. Pass id to replace an existing session. Effect: inside the session window the day's strain uses the larger of heart-rate load and the RPE-equivalent load (no double counting), which also raises the next night's sleep need; recovery is not changed.",
      inputSchema: z.object({
        date: z.string().optional().describe("Day, YYYY-MM-DD. Default: today in the server's time zone."),
        start_time: z.string().optional().describe("Local start time, HH:MM. Omit to use the day's only unlogged wearable session"),
        duration_min: z.number().int().min(1).max(300).optional().describe("Omit to use the linked wearable session's duration"),
        link_wearable: z.boolean().optional().describe("false: never link to a wearable session. Default true"),
        session_rpe: z.number().min(0).max(10).describe("Session RPE, CR-10 scale (0-10)"),
        type: z.string().max(40).optional().describe("e.g. força, hipertrofia, potência. Default: força"),
        exercises: z.array(exercise).max(40).optional(),
        notes: z.string().max(500).optional(),
        id: z.string().max(40).optional().describe("Existing session id to replace"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args: any) =>
      run(async () => {
        const ctx = makeContext();
        if (!ctx.training) throw new Error(NO_STORE);
        const all = await ctx.training.list();
        const date = args?.date || ctx.today;
        let input = args;
        let link = null;
        if (args?.link_wearable !== false && DATE_RE.test(date)) {
          let workouts: Workout[] = [];
          try {
            workouts = await wearableSessions(ctx, date, date);
          } catch (e) {
            if (e instanceof AuthError) throw e;
            if (!args?.start_time) throw new Error("Não consegui ler as sessões da Fitbit agora. Pergunta a hora de início e a duração.");
          }
          ({ input, link } = linkWearable(args, workouts, all, ctx.tz, date));
        }
        const session = normaliseSession(input, ctx.today, () => crypto.randomUUID().slice(0, 8), link);
        const replaced = all.some((s) => s.id === session.id);
        if (!replaced && all.length >= MAX_SESSIONS) throw new Error(`O registo já tem ${MAX_SESSIONS} sessões.`);
        const next = sortSessions([...all.filter((s) => s.id !== session.id), session]);
        await ctx.training.save(next);
        return {
          status: "ok",
          action: replaced ? "replaced" : "created",
          session: sessionOut(session, undefined, 450, ctx.tz),
          linked_wearable_session: !!session.wearable,
          load: loadMetrics(next, session.date),
          note: `${session.wearable ? "Ligado à sessão da Fitbit (janela e duração exatas). " : ""}Entra na carga do dia e na necessidade de sono no próximo get_daily_report. A recuperação não muda: mede a resposta do corpo na manhã seguinte.`,
          method: TRAINING_METHOD,
        };
      })(),
  );

  server.registerTool(
    "list_training_sessions",
    {
      description:
        "Logged training sessions in a date range (default: the last 28 days) with session-RPE load, tonnage, METs, plus load metrics on end_date (acute 7 d, chronic 28 d, ACWR, Foster monotony and strain), and unlogged_wearable_sessions: exercise sessions recorded by the wearable (walks excluded) that no logged session covers yet, i.e. still missing RPE and exercises.",
      inputSchema: z.object({
        start_date: z.string().optional().describe("First day, YYYY-MM-DD (inclusive). Default: 27 days before end_date."),
        end_date: z.string().optional().describe("Last day, YYYY-MM-DD (inclusive). Default: today."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: any) =>
      run(async () => {
        const ctx = makeContext();
        if (!ctx.training) return { status: "not_configured", message: NO_STORE, sessions: [] };
        const end = args?.end_date || ctx.today;
        const start = args?.start_date || addDays(end, -27);
        if (!DATE_RE.test(start) || !DATE_RE.test(end) || start > end) throw new Error("Datas inválidas (YYYY-MM-DD, início ≤ fim).");
        const all = sortSessions(await ctx.training.list());
        let unlogged: ReturnType<typeof wearableOut>[] | null = null;
        let wearableError: string | null = null;
        try {
          unlogged = freeWearableSessions(await wearableSessions(ctx, start, end), all, ctx.tz).map((w) => ({ date: localParts(w.start, ctx.tz).date, ...wearableOut(w, ctx.tz) }));
        } catch (e: any) {
          if (e instanceof AuthError) throw e;
          wearableError = e?.message || String(e);
        }
        return {
          status: "ok",
          range: [start, end],
          sessions: all.filter((s) => s.date >= start && s.date <= end).map((s) => sessionOut(s, undefined, 450, ctx.tz)),
          unlogged_wearable_sessions: unlogged,
          ...(wearableError ? { wearable_error: wearableError } : {}),
          total_logged: all.length,
          load: loadMetrics(all, end),
          method: TRAINING_METHOD,
        };
      })(),
  );

  server.registerTool(
    "delete_training_session",
    {
      description: "Delete one logged training session by id (from list_training_sessions). Confirm with the user first.",
      inputSchema: z.object({ id: z.string().min(4).max(40) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: any) =>
      run(async () => {
        const ctx = makeContext();
        if (!ctx.training) throw new Error(NO_STORE);
        const all = await ctx.training.list();
        const hit = all.find((s) => s.id === args.id);
        if (!hit) return { status: "not_found", id: args.id };
        await ctx.training.save(all.filter((s) => s.id !== args.id));
        return { status: "ok", deleted: sessionOut(hit, undefined, 450, ctx.tz) };
      })(),
  );
}
