// Loads Google Health API v4 data into scoring.ts DayRecords.
//
// Field names below were taken from the Google Health API reference and the
// upstream server; every extractor records which field it actually used in
// `sources`, so data_quality shows what the API really returned.

import type { DayRecord, HRSample, SleepSession, SleepStage, Workout } from "./scoring.ts";
import { addDays, dayRange, localParts, removeSpikes } from "./scoring.ts";
import { AuthError } from "../core/client.js";

export interface HealthClient {
  request(path: string, opts?: { method?: string; query?: Record<string, unknown>; body?: unknown }): Promise<any>;
  listPoints(type: string, kind: string, start: string, end: string, opts?: { maxPages?: number; pageSize?: number }): Promise<any[]>;
  dailyRollUp(type: string, start: string, end: string): Promise<any[]>;
  rollUp(type: string, startTime: string, endTime: string, windowSeconds: number): Promise<any[]>;
}

export interface Profile {
  birthDate: string | null;
  /** Whole years as reported by the Google profile (it gives `age`, not a birth date). */
  age: number | null;
  sex: "male" | "female" | "unspecified";
  maxHR: number | null;
  source: { birthDate: string; age: string; sex: string; maxHR: string };
}

export interface LoadResult {
  days: Record<string, DayRecord>;
  /** Metric -> error message for fetches that failed (data simply missing is not an error). */
  errors: Record<string, string>;
  /** Metric -> API field the value was read from. */
  sources: Record<string, string>;
  /** Days whose minute heart rate was loaded (from the API or the cache). */
  hrDays: string[];
  /** Days skipped because the per-call request budget ran out (not missing data). */
  hrSkipped: string[];
  authError: Error | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const civil = (c: any): string | null =>
  c && c.year !== undefined ? `${c.year}-${String(c.month).padStart(2, "0")}-${String(c.day).padStart(2, "0")}` : null;
const payloadOf = (point: any, key: string) => point?.[key] ?? Object.values(point ?? {}).find((v) => v && typeof v === "object" && !Array.isArray(v));

/** First numeric field among `keys` (in order); returns [value, key]. */
function pick(obj: any, keys: string[]): [number | null, string | null] {
  for (const k of keys) {
    const v = num(obj?.[k]);
    if (v !== null) return [v, k];
  }
  return [null, null];
}

/** Local midnight of a civil date in `tz` as RFC 3339 with offset. */
export function localMidnightIso(d: string, tz: string): string {
  const noon = new Date(Date.parse(`${d}T12:00:00Z`));
  const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(noon).find((p) => p.type === "timeZoneName")!.value;
  return `${d}T00:00:00${name === "GMT" ? "+00:00" : name.replace("GMT", "")}`;
}

const STAGE: Record<string, SleepStage> = { AWAKE: "awake", WAKE: "awake", RESTLESS: "awake", LIGHT: "light", ASLEEP: "light", DEEP: "deep", REM: "rem" };

export function parseSleep(point: any): SleepSession | null {
  const s = point?.sleep ?? point;
  const start = Date.parse(s?.interval?.startTime);
  const end = Date.parse(s?.interval?.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const stages = (s.stages ?? [])
    .map((x: any) => ({ stage: STAGE[String(x.type).toUpperCase()] ?? "unknown", start: Date.parse(x.startTime), end: Date.parse(x.endTime) }))
    .filter((x: any) => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start)
    .sort((a: any, b: any) => a.start - b.start);
  const sum = s.summary ?? {};
  const fromStages = (pred: (st: SleepStage) => boolean) => stages.filter((x: any) => pred(x.stage)).reduce((a: number, x: any) => a + (x.end - x.start) / 60_000, 0);
  let asleep = num(sum.minutesAsleep);
  if (asleep === null) asleep = fromStages((st) => st === "light" || st === "deep" || st === "rem") || null;
  let awake = num(sum.minutesAwake);
  if (awake === null) awake = fromStages((st) => st === "awake");
  if (asleep === null) return null;
  return { start, end, minutesAsleep: asleep, minutesAwake: awake ?? 0, isMainSleep: s.metadata?.mainSleep === true, stages };
}

export function parseWorkout(point: any): Workout | null {
  const e = point?.exercise ?? point;
  const start = Date.parse(e?.interval?.startTime);
  const end = Date.parse(e?.interval?.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end, averageHR: num(e.metricsSummary?.averageHeartRateBeatsPerMinute), name: e.displayName || e.exerciseType || "Workout", type: e.exerciseType ?? null };
}

/** Value of a roll-up point: its single payload object, preferring an average/mean field. */
function rollupValue(point: any, prefer: RegExp): [number | null, string | null] {
  const { startTime, endTime, civilStartTime, civilEndTime, ...rest } = point ?? {};
  for (const [outer, val] of Object.entries<any>(rest)) {
    if (val && typeof val === "object") {
      const keys = Object.keys(val);
      const ordered = [...keys.filter((k) => prefer.test(k)), ...keys.filter((k) => !prefer.test(k))];
      for (const k of ordered) {
        const v = num(val[k]);
        if (v !== null) return [v, `${outer}.${k}`];
      }
    } else {
      const v = num(val);
      if (v !== null) return [v, outer];
    }
  }
  return [null, null];
}

export interface Cache {
  getHr(date: string): Promise<HRSample[] | null>;
  putHr(date: string, samples: HRSample[]): Promise<void>;
}

export interface LoadPlan {
  tz: string;
  today: string;
  /** Inclusive civil-date windows per metric group. */
  hrvFrom: string;
  dailyFrom: string;
  sleepFrom: string;
  to: string;
  /** Days for which minute heart rate is wanted, most important first. */
  hrDays: string[];
  /** Max API requests for minute heart rate (Workers free plan: 50 subrequests per call). */
  hrRequestBudget: number;
  /** First day for daily maximum heart rate (observed HRmax); omitted = not fetched. */
  hrMaxFrom?: string;
  cache?: Cache | null;
}

/** Fetches everything for the plan; one failing metric never hides the others. */
export async function loadDays(client: HealthClient, plan: LoadPlan): Promise<LoadResult> {
  const { tz, to } = plan;
  const days: Record<string, DayRecord> = {};
  for (const d of dayRange(plan.hrvFrom, to)) days[d] = { date: d, sleepSessions: [], workouts: [] };
  const errors: Record<string, string> = {};
  const sources: Record<string, string> = {};
  let authError: Error | null = null;
  const fail = (k: string, e: any) => {
    errors[k] = e?.message || String(e);
    if (e instanceof AuthError) authError ||= e;
  };

  const daily = async (key: string, type: string, payloadKey: string, from: string, fields: string[], set: (r: DayRecord, v: number, p: any) => void) => {
    try {
      const pts = await client.listPoints(type, "daily", from, to, { pageSize: 1000 });
      for (const p of pts) {
        const v = payloadOf(p, payloadKey);
        const d = civil(v?.date);
        const [val, field] = pick(v, fields);
        if (!d || !days[d] || val === null) continue;
        set(days[d], val, v);
        sources[key] ||= `${type}.${field}`;
      }
    } catch (e) {
      fail(key, e);
    }
  };

  await Promise.all([
    daily("hrv", "daily-heart-rate-variability", "dailyHeartRateVariability", plan.hrvFrom, ["averageHeartRateVariabilityMilliseconds"], (r, v) => (r.hrvRmssd = v)),
    daily("resting_hr", "daily-resting-heart-rate", "dailyRestingHeartRate", plan.hrvFrom, ["beatsPerMinute"], (r, v) => (r.restingHR = v)),
    daily("respiratory_rate", "daily-respiratory-rate", "dailyRespiratoryRate", plan.dailyFrom, ["breathsPerMinute"], (r, v) => (r.respiratoryRate = v)),
    daily("spo2", "daily-oxygen-saturation", "dailyOxygenSaturation", plan.dailyFrom, ["averagePercentage"], (r, v, p) => {
      r.spo2Avg = v;
      const [lo, f] = pick(p, ["lowerBoundPercentage"]);
      if (lo !== null) {
        r.spo2Min = lo;
        sources.spo2_min ||= `daily-oxygen-saturation.${f}`;
      }
    }),
    daily("skin_temp", "daily-sleep-temperature-derivations", "dailySleepTemperatureDerivations", plan.dailyFrom, ["nightlyTemperatureCelsius"], (r, v) => (r.skinTemp = v)),
    daily("vo2max", "daily-vo2-max", "dailyVo2Max", plan.dailyFrom, ["vo2Max"], (r, v) => (r.vo2max = v)),
    (async () => {
      if (!plan.hrMaxFrom) return;
      try {
        // 14-day API limit for heart-rate roll-ups: the client splits the range.
        for (const p of await client.dailyRollUp("heart-rate", plan.hrMaxFrom, to)) {
          const d = civil(p.civilStartTime?.date ?? p.civilStartTime);
          const [v, field] = rollupValue(p, /max/i);
          if (d && days[d] && v !== null && /max/i.test(field ?? "")) {
            days[d].dailyMaxHR = v;
            sources.daily_max_hr ||= `heart-rate:dailyRollUp.${field}`;
          }
        }
      } catch (e) {
        fail("daily_max_hr", e);
      }
    })(),
    (async () => {
      try {
        for (const p of await client.dailyRollUp("steps", plan.dailyFrom, to)) {
          const d = civil(p.civilStartTime?.date ?? p.civilStartTime);
          const [v, field] = rollupValue(p, /sum|count/i);
          if (d && days[d] && v !== null) {
            days[d].steps = v;
            sources.steps ||= `steps:dailyRollUp.${field}`;
          }
        }
      } catch (e) {
        fail("steps", e);
      }
    })(),
    (async () => {
      try {
        const pts = await client.listPoints("sleep", "sleep", plan.sleepFrom, to, { pageSize: 100 });
        for (const p of pts) {
          const s = parseSleep(p);
          if (!s) continue;
          const d = localParts(s.end, tz).date; // a night belongs to the day you wake up
          if (days[d]) days[d].sleepSessions!.push(s);
        }
        for (const d of Object.keys(days)) {
          const list = days[d].sleepSessions!.sort((a, b) => a.start - b.start);
          // Mark the longest as main when the API flags none (as Pulse does).
          if (list.length && !list.some((s) => s.isMainSleep)) list.reduce((a, b) => (b.minutesAsleep > a.minutesAsleep ? b : a)).isMainSleep = true;
        }
        if (pts.length) sources.sleep = "sleep.summary.minutesAsleep + stages";
      } catch (e) {
        fail("sleep", e);
      }
    })(),
    (async () => {
      try {
        for (const p of await client.listPoints("exercise", "session", plan.sleepFrom, to, { pageSize: 100 })) {
          const w = parseWorkout(p);
          if (!w) continue;
          const d = localParts(w.start, tz).date;
          if (days[d]) days[d].workouts!.push(w);
        }
      } catch (e) {
        fail("workouts", e);
      }
    })(),
  ]);

  // Minute heart rate: cache first, then the API within the request budget.
  const hrDays: string[] = [];
  const hrSkipped: string[] = [];
  let budget = plan.hrRequestBudget;
  for (const d of plan.hrDays) {
    if (!days[d] || authError) continue;
    const finished = d < addDays(plan.today, -1); // today and yesterday can still sync
    const cached = finished && plan.cache ? await plan.cache.getHr(d).catch(() => null) : null;
    if (cached) {
      days[d].hrSamples = cached;
      hrDays.push(d);
      continue;
    }
    if (budget <= 0) {
      hrSkipped.push(d);
      continue;
    }
    budget -= 1;
    try {
      const pts = await client.rollUp("heart-rate", localMidnightIso(d, tz), localMidnightIso(addDays(d, 1), tz), 60);
      const samples: HRSample[] = [];
      for (const p of pts) {
        const t = Date.parse(p.startTime);
        const [bpm, field] = rollupValue(p, /avg|average|mean/i);
        if (!Number.isFinite(t) || bpm === null || bpm <= 0) continue;
        samples.push({ t, bpm });
        sources.heart_rate ||= `heart-rate:rollUp(60s).${field}`;
      }
      samples.sort((a, b) => a.t - b.t);
      const clean = removeSpikes(samples);
      if (clean.length) {
        days[d].hrSamples = clean;
        hrDays.push(d);
        if (finished && plan.cache) await plan.cache.putHr(d, clean).catch(() => {});
      }
    } catch (e) {
      fail(`heart_rate_${d}`, e);
    }
  }

  return { days, errors, sources, hrDays, hrSkipped, authError };
}

/** Age, sex and HRmax: Google profile first, then the optional Worker secrets. */
export async function loadProfile(client: HealthClient, env: Record<string, any>): Promise<{ profile: Profile; error: string | null; raw: any }> {
  let raw: any = null;
  let error: string | null = null;
  try {
    raw = await client.request("/profile");
  } catch (e: any) {
    error = e?.message || String(e);
  }
  const p = raw?.profile ?? raw ?? {};
  const apiBirth = typeof p.birthDate === "string" ? p.birthDate : civil(p.birthDate) ?? civil(p.dateOfBirth) ?? (typeof p.birthday === "string" ? p.birthday : null);
  const apiSex = String(p.sex ?? p.gender ?? p.biologicalSex ?? "").toUpperCase();
  const sexFrom = (s: string) => (s.startsWith("M") ? "male" : s.startsWith("F") ? "female" : "unspecified") as Profile["sex"];
  const envSex = String(env.PROFILE_SEX ?? "").toUpperCase();
  const [apiMax] = pick(p, ["maxHeartRate", "maximumHeartRate", "maxHeartRateBeatsPerMinute"]);
  const envMax = num(env.MAX_HR);
  const profile: Profile = {
    birthDate: apiBirth ?? (env.PROFILE_BIRTH_DATE || null),
    age: num(p.age),
    sex: apiSex ? sexFrom(apiSex) : envSex ? sexFrom(envSex) : "unspecified",
    maxHR: envMax ?? apiMax,
    source: {
      birthDate: apiBirth ? "google_profile" : env.PROFILE_BIRTH_DATE ? "worker_secret" : "missing",
      age: num(p.age) !== null ? "google_profile.age" : "missing",
      sex: apiSex ? "google_profile" : envSex ? "worker_secret" : "missing",
      maxHR: envMax !== null ? "worker_secret" : apiMax !== null ? "google_profile" : "formula_or_observed",
    },
  };
  return { profile, error, raw };
}

export function ageOn(birthDate: string | null, date: string): number | null {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}/.test(birthDate)) return null;
  const [by, bm, bd] = birthDate.slice(0, 10).split("-").map(Number);
  const [y, m, d] = date.split("-").map(Number);
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}
