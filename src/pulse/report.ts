// Builds the JSON returned by get_daily_report and get_trends.
// Deterministic: the same API data always gives byte-identical JSON (fixed key
// order, fixed rounding, no timestamps of when the report was made).

import {
  MODEL_VERSION, PULSE_SOURCE_COMMIT, HRMAX_FORMULAS, robustObservedMaxHR, addDays, analyzeSleep, bedtimeRecommendation, computePulseAge, computeRecovery,
  dayRange, dayStrain, hypnogram, localParts, mainSleep, percentile, plewsTrafficLight, targetStrain, workoutStrain,
  type DayRecord, type SleepAnalysis, type StrainResult,
} from "./scoring.ts";
import { loadNutrition, nutritionAverages, nutritionOut, type NutritionLoad } from "./nutrition.ts";
import { TRAINING_METHOD, isWalkLike, loadMetrics, loadTraining, mergeTrainingStrain, sessionOut, sessionWindow, sessionsByDay, srpeLoad, tonnage, type SessionStrain, type TrainingLoad, type TrainingSession, type TrainingStore } from "./training.ts";
import { ageOn, loadDays, loadProfile, type Cache, type HealthClient, type LoadResult, type Profile } from "./data.ts";

export const REPORT_SCHEMA = "pulse-report/1";
const METHOD_URL = "https://github.com/Luraxx/pulse/blob/main/SETUP.md";
const RECONNECT_PT =
  "O acesso à Google Health expirou ou foi revogado. No claude.ai: Definições → Conectores → este conector → Desligar e depois Ligar, e volta a autorizar com a tua conta Google.";

export interface ReportContext {
  client: HealthClient;
  env: Record<string, any>;
  tz: string;
  /** Today's civil date in tz (passed in so this module never reads the clock). */
  today: string;
  cache: Cache | null;
  /** Manual training log (null when DATA_ENCRYPTION_KEY is not set). */
  training?: TrainingStore | null;
}

const r = (v: number | null | undefined, dp = 1): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function reconnect(extra: Record<string, unknown> = {}) {
  return { status: "reconnect_required", model_version: MODEL_VERSION, schema: REPORT_SCHEMA, ...extra, message: RECONNECT_PT };
}

/** Resting HR for strain: daily value, else 5th percentile of night HR (Pulse SyncEngine fallback). */
function restingForStrain(d: DayRecord, tz: string): { value: number | null; source: string } {
  if (typeof d.restingHR === "number") return { value: d.restingHR, source: "daily_resting_heart_rate" };
  const hr = d.hrSamples ?? [];
  if (!hr.length) return { value: null, source: "default_62" };
  const night = hr.filter((s) => localParts(s.t, tz).minutes < 8 * 60).map((s) => s.bpm);
  const p5 = percentile(night.length >= 30 ? night : hr.map((s) => s.bpm), 0.05);
  return { value: p5, source: "p5_night_heart_rate" };
}

interface Computed {
  strain: Record<string, StrainResult>;
  /** Strain from heart rate alone, before logged sessions were merged in. */
  strainHrOnly: Record<string, number>;
  trainingStrain: Record<string, SessionStrain[]>;
  strainRhrSource: Record<string, string>;
  sleep: Record<string, SleepAnalysis>;
}

/** Days of daily maximum heart rate looked at for the observed HRmax (4 roll-up requests of 14 days). */
export const HRMAX_LOOKBACK_DAYS = 56;

export interface MaxHR {
  value: number;
  source: string;
  formula: "tanaka" | "hunt";
  formula_value: number;
  observed: number | null;
}

/**
 * HRmax for the Karvonen zones. A value set by the user (MAX_HR secret or Google
 * profile) wins; otherwise the higher of the age formula (HUNT by default,
 * HRMAX_FORMULA=tanaka for Pulse's original) and a robust observed maximum
 * (second-highest plausible daily maximum of the last 56 days).
 */
export function resolveMaxHR(load: LoadResult, profile: Profile, age: number | null, d: string, env: Record<string, any>): MaxHR {
  const formula: "tanaka" | "hunt" = String(env.HRMAX_FORMULA ?? "hunt").toLowerCase() === "tanaka" ? "tanaka" : "hunt";
  const formulaValue = HRMAX_FORMULAS[formula](age ?? 30);
  const observed = robustObservedMaxHR(dayRange(addDays(d, -(HRMAX_LOOKBACK_DAYS - 1)), d).map((k) => load.days[k]?.dailyMaxHR));
  const base = { formula, formula_value: r(formulaValue, 1)!, observed };
  if (profile.maxHR !== null) return { value: profile.maxHR, source: profile.source.maxHR, ...base };
  if (observed !== null && observed > formulaValue) return { value: observed, source: "observed_daily_max_56d", ...base };
  return { value: r(formulaValue, 1)!, source: age === null ? `${formula}_formula_default_age_30` : `${formula}_formula`, ...base };
}

function computeAll(load: LoadResult, ctx: ReportContext, maxHR: MaxHR, age: number | null, sleepFrom: string, to: string, sessions: TrainingSession[] = []): Computed {
  const cfg = { age: age ?? 30, maxHROverride: maxHR.value };
  const strain: Record<string, StrainResult> = {};
  const strainHrOnly: Record<string, number> = {};
  const trainingStrain: Record<string, SessionStrain[]> = {};
  const strainRhrSource: Record<string, string> = {};
  const byDay = sessionsByDay(sessions);
  for (const d of Object.keys(load.days).sort()) {
    const rhr = restingForStrain(load.days[d], ctx.tz);
    const base = dayStrain(load.days[d], rhr.value, cfg);
    strainHrOnly[d] = base.strain;
    if (byDay[d]?.length) {
      const m = mergeTrainingStrain(base, load.days[d].hrSamples ?? [], byDay[d], ctx.tz);
      strain[d] = m.strain;
      trainingStrain[d] = m.details;
    } else strain[d] = base;
    strainRhrSource[d] = rhr.source;
  }
  const sleepDays: Record<string, DayRecord> = {};
  for (const d of dayRange(sleepFrom, to)) if (load.days[d]) sleepDays[d] = load.days[d];
  const strainByDay = Object.fromEntries(Object.entries(strain).map(([d, s]) => [d, s.strain]));
  return { strain, strainHrOnly, trainingStrain, strainRhrSource, sleep: analyzeSleep(sleepDays, ctx.tz, strainByDay) };
}

const historyBefore = (load: LoadResult, d: string) => Object.keys(load.days).sort().filter((k) => k < d).map((k) => load.days[k]);
const rmssdMap = (load: LoadResult) => Object.fromEntries(Object.entries(load.days).map(([k, v]) => [k, v.hrvRmssd ?? null]));

function plewsOut(load: LoadResult, d: string) {
  const p = plewsTrafficLight(rmssdMap(load), d);
  return {
    status: p.status,
    ln_rmssd_7d_mean: r(p.lnRmssd7dMean, 3),
    normal_range_60d: p.lower === null ? null : { mean: r(p.lnRmssd60dMean, 3), sd: r(p.lnRmssd60dSd, 3), lower: r(p.lower, 3), upper: r(p.upper, 3) },
    cv_7d_pct: r(p.cv7dPct, 2),
    nights_7d: p.n7,
    nights_60d: p.n60,
  };
}

function pulseAgeFor(load: LoadResult, sleep: Record<string, SleepAnalysis>, d: string, profile: Profile, age: number | null, maxHR: MaxHR) {
  if (age === null) return { value: null, reason: "idade desconhecida (o perfil Google não a deu e o segredo PROFILE_BIRTH_DATE não está definido)" };
  const win = dayRange(addDays(d, -29), d).map((k) => load.days[k]).filter(Boolean);
  const nums = (f: (x: DayRecord) => number | null | undefined) => win.map(f).filter((v): v is number => typeof v === "number");
  const res = computePulseAge({
    chronoAge: age, sex: profile.sex,
    vo2maxValues: nums((x) => x.vo2max), rmssdValues: nums((x) => x.hrvRmssd), restingHRValues: nums((x) => x.restingHR),
    sleepPerformances: dayRange(addDays(d, -29), d).filter((k) => sleep[k]?.hasData).map((k) => sleep[k].performance),
    stepsValues: nums((x) => x.steps),
    validDayCount: win.filter((x) => typeof x.hrvRmssd === "number" || typeof x.restingHR === "number").length,
    maxHROverride: maxHR.value,
  });
  return {
    value: r(res.pulseAge, 1),
    delta_years: r(res.deltaYears, 1),
    chrono_age: age,
    sex: profile.sex,
    vo2max_median: r(res.vo2max, 1),
    fitness_age: r(res.fitnessAge, 1),
    hrv_age: r(res.hrvAge, 1),
    components: res.components.map((c) => ({ key: c.key, kind: c.kind, delta_years: r(c.deltaYears, 2), value: r(c.value, 1) })),
    calibrating: res.calibrating,
    calibration_days: `${res.calibrationHave}/${res.calibrationNeed}`,
    ...(res.vo2max === null ? { reason: "sem VO2max medido nos últimos 30 dias (são precisos ≥3 valores)" } : {}),
  };
}

function quality(load: LoadResult, d: string, profile: Profile, profileError: string | null, isToday: boolean, extra: Record<string, unknown> = {}) {
  const day = load.days[d] ?? { date: d };
  const has: Record<string, boolean> = {
    hrv: typeof day.hrvRmssd === "number",
    resting_hr: typeof day.restingHR === "number",
    respiratory_rate: typeof day.respiratoryRate === "number",
    sleep: !!mainSleep(day.sleepSessions),
    heart_rate_minutes: load.hrDays.includes(d),
    spo2: typeof day.spo2Avg === "number",
    skin_temp: typeof day.skinTemp === "number",
    steps: typeof day.steps === "number",
    vo2max: typeof day.vo2max === "number",
  };
  const core = ["hrv", "resting_hr", "respiratory_rate", "sleep", "heart_rate_minutes"];
  const errors = Object.fromEntries(Object.entries(load.errors).filter(([k]) => !k.startsWith("heart_rate_") || k === `heart_rate_${d}`).sort());
  return {
    completeness: r(core.filter((k) => has[k]).length / core.length, 2),
    present: Object.keys(has).filter((k) => has[k]),
    missing: Object.keys(has).filter((k) => !has[k]),
    heart_rate_minutes: (day.hrSamples ?? []).length,
    heart_rate_coverage_pct: r(((day.hrSamples ?? []).length / 1440) * 100, 0),
    partial_day: isToday,
    profile_sources: profile.source,
    ...(profileError ? { profile_error: profileError } : {}),
    field_sources: Object.fromEntries(Object.entries(load.sources).sort()),
    ...(Object.keys(errors).length ? { fetch_errors: errors } : {}),
    ...extra,
  };
}

function planFor(ctx: ReportContext, from: string, to: string, hrDays: string[], budget: number) {
  return {
    tz: ctx.tz, today: ctx.today, hrvFrom: addDays(from, -66), dailyFrom: addDays(from, -30), sleepFrom: addDays(from, -28), to,
    hrDays, hrRequestBudget: budget, cache: ctx.cache, hrMaxFrom: addDays(to, -(HRMAX_LOOKBACK_DAYS - 1)),
  };
}

/** Nutrition of one day plus the 7-day mean over logged days; null when nothing is logged (the card stays hidden). */
function nutritionBlock(nut: NutritionLoad, d: string) {
  const today = nutritionOut(nut.days[d]);
  const week = nutritionAverages(dayRange(addDays(d, -6), d).map((k) => nut.days[k]));
  if (!today && !week.days_logged) return null;
  return { day: today, mean_7d_logged_days: week, source: "nutrition-log + hydration-log (e.g. MacroFactor via Health Connect)" };
}

/** Logged sessions of day d with their strain merge, plus 7:28 load metrics; null when nothing was logged in 28 days. */
function trainingBlock(tr: TrainingLoad, d: string, tz: string, details: SessionStrain[] = []) {
  if (tr.status !== "ok") return null;
  const day = tr.sessions.filter((s) => s.date === d);
  const recent = tr.sessions.some((s) => s.date <= d && s.date > addDays(d, -28));
  if (!day.length && !recent) return null;
  const ton = day.map(tonnage).filter((v): v is number => typeof v === "number");
  return {
    sessions: day.map((s) => sessionOut(s, details.find((x) => x.id === s.id), 450, tz)),
    day: {
      sessions: day.length,
      minutes: day.reduce((a, s) => a + s.duration_min, 0),
      srpe_load_au: r(day.reduce((a, s) => a + srpeLoad(s), 0), 0),
      tonnage_kg: ton.length ? r(ton.reduce((a, b) => a + b, 0), 0) : null,
    },
    load: loadMetrics(tr.sessions.filter((s) => s.date <= d), d),
    method: TRAINING_METHOD,
  };
}

// ---------------------------------------------------------------- get_daily_report

export async function dailyReport(ctx: ReportContext, date?: string) {
  const d = date || ctx.today;
  if (!DATE_RE.test(d)) throw new Error("date tem de ser YYYY-MM-DD.");
  if (d > ctx.today) throw new Error("date não pode ser no futuro.");

  const [{ profile, error: profileError }, load, nut, tr] = await Promise.all([
    loadProfile(ctx.client, ctx.env),
    loadDays(ctx.client, planFor(ctx, d, d, [d, addDays(d, -1)], 2)),
    loadNutrition(ctx.client, addDays(d, -6), d, ctx.tz),
    loadTraining(ctx.training),
  ]);
  if (load.authError || nut.authError) return reconnect({ date: d });

  const age = ageOn(profile.birthDate, d) ?? profile.age;
  const plan = planFor(ctx, d, d, [], 0);
  const maxHR = resolveMaxHR(load, profile, age, d, ctx.env);
  const { strain, strainHrOnly, trainingStrain, strainRhrSource, sleep } = computeAll(load, ctx, maxHR, age, plan.sleepFrom, d, tr.sessions);
  const day = load.days[d];
  const s = sleep[d];
  const rec = computeRecovery(day, historyBefore(load, d), s?.hasData ? s.performance : null);
  const st = strain[d];
  const main = mainSleep(day.sleepSessions);
  const isToday = d === ctx.today;
  const cfg = { age: age ?? 30, maxHROverride: maxHR.value };

  const recentWakes = dayRange(addDays(d, -6), d).map((k) => mainSleep(load.days[k]?.sleepSessions)?.end).filter((t): t is number => typeof t === "number");
  const tonight = s ? bedtimeRecommendation(s.debtAfterMinutes, st.strain, recentWakes, ctx.tz) : null;
  const clock = (m: number | null) => (m === null ? null : `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(Math.round(m % 60) % 60).padStart(2, "0")}`);
  const asleep = s?.sleptMinutes ?? 0;

  return {
    status: Object.keys(load.errors).length ? "partial" : "ok",
    model_version: MODEL_VERSION,
    schema: REPORT_SCHEMA,
    date: d,
    time_zone: ctx.tz,
    ...(rec ? {} : { recovery_reason: "sem VFC, FC de repouso nem sono para este dia: a Fitbit tem de ser usada a dormir (precisa de 5 noites para sair de calibração)" }),
    recovery: rec && {
      score: rec.score,
      zone: rec.zone,
      calibrating: rec.calibrating,
      score_before_penalties: r(rec.baseScore, 2),
      components: rec.components.map((c) => ({
        key: c.key, weight: r(c.weight, 4), score: r(c.score01 * 100, 1), value: r(c.value, c.key === "resp" ? 2 : 1),
        baseline: c.baseline && { mean: r(c.key === "hrv" ? Math.exp(c.baseline.mean) : c.baseline.mean, 2), sd: r(c.baseline.sd, 3), nights: c.baseline.count, scale: c.key === "hrv" ? "ln_rmssd" : "raw" },
        z: r(c.z, 2),
      })),
      penalties: rec.penalties.map((p) => ({ key: p.key, points: p.points, value: r(p.value, 2), ...(p.z !== undefined ? { z: r(p.z, 2) } : {}) })),
    },
    strain: {
      value: r(st.strain, 1),
      target_from_recovery: rec ? r(targetStrain(rec.score), 1) : null,
      method: st.method,
      raw_load: r(st.rawLoad, 1),
      value_hr_only: r(strainHrOnly[d], 1),
      training_adjusted: r(strainHrOnly[d], 1) !== r(st.strain, 1),
      zone_minutes: Object.fromEntries(st.zoneMinutes.map((m, i) => [`z${i + 1}`, r(m, 0)])),
      rest_minutes: r(st.restMinutes, 0),
      tracked_minutes: r(st.trackedMinutes, 0),
      avg_hr: r(st.avgHR, 0),
      peak_hr: r(st.peakHR, 0),
      hr_max_used: r(st.maxHR, 1),
      hr_max_source: maxHR.source,
      hr_max_formula: { name: maxHR.formula, value: maxHR.formula_value },
      hr_max_observed_56d: maxHR.observed,
      resting_hr_used: r(st.restingHRUsed, 1),
      resting_hr_source: strainRhrSource[d],
      workouts: (day.workouts ?? []).map((w) => ({
        name: w.name ?? null,
        start: localParts(w.start, ctx.tz).hm,
        end: localParts(w.end, ctx.tz).hm,
        minutes: r((w.end - w.start) / 60_000, 0),
        avg_hr: r(w.averageHR, 0),
        strain: r(workoutStrain(w, day.hrSamples ?? [], st.restingHRUsed, cfg), 1),
        walk_like: isWalkLike(w),
        logged_session_id: tr.sessions.filter((s) => s.date === d).find((s) => { const [a, b] = sessionWindow(s, ctx.tz); return a < w.end && w.start < b; })?.id ?? null,
      })),
    },
    sleep: s?.hasData
      ? {
          asleep_min: r(asleep, 0),
          nap_min: r(s.napMinutes, 0),
          need_min: r(s.needMinutes, 0),
          performance_pct: r(s.performance, 0),
          debt_min: r(s.debtAfterMinutes, 0),
          efficiency_pct: r(s.efficiency, 0),
          consistency_pct: r(s.consistency, 0),
          bed_time: main ? localParts(main.start, ctx.tz).hm : null,
          wake_time: main ? localParts(main.end, ctx.tz).hm : null,
          stages_min: Object.fromEntries((["awake", "light", "deep", "rem", "unknown"] as const).filter((k) => s.stageMinutes[k] !== undefined).map((k) => [k, r(s.stageMinutes[k], 0)])),
          stages_pct_of_asleep: Object.fromEntries((["light", "deep", "rem"] as const).filter((k) => s.stageMinutes[k] !== undefined && main).map((k) => [k, r(((s.stageMinutes[k] ?? 0) / main!.minutesAsleep) * 100, 0)])),
          hypnogram: main ? hypnogram(main, ctx.tz) : [],
          tonight: tonight && { need_min: r(tonight.projectedNeedMinutes, 0), habitual_wake: clock(tonight.habitualWakeMinutes), recommended_bedtime: clock(tonight.recommendedBedtimeMinutes) },
        }
      : null,
    hrv: {
      rmssd_ms: r(day.hrvRmssd, 1),
      ln_rmssd: r(typeof day.hrvRmssd === "number" ? Math.log(day.hrvRmssd) : null, 3),
      plews: plewsOut(load, d),
    },
    pulse_age: pulseAgeFor(load, sleep, d, profile, age, maxHR),
    nutrition: nutritionBlock(nut, d),
    training: trainingBlock(tr, d, ctx.tz, trainingStrain[d]),
    raw: {
      hrv_rmssd_ms: r(day.hrvRmssd, 1),
      resting_hr_bpm: r(day.restingHR, 1),
      respiratory_rate_bpm: r(day.respiratoryRate, 2),
      spo2_avg_pct: r(day.spo2Avg, 1),
      spo2_min_pct: r(day.spo2Min, 1),
      skin_temp_c: r(day.skinTemp, 2),
      vo2max: r(day.vo2max, 1),
      steps: r(day.steps, 0),
      sleep_sessions: (day.sleepSessions ?? []).length,
    },
    data_quality: quality(load, d, profile, profileError, isToday, {
      baseline_nights: { hrv: rec?.hrvBaseline?.count ?? 0, resting_hr: rec?.rhrBaseline?.count ?? 0 },
      calibrating: { recovery: rec?.calibrating ?? true, plews: plewsTrafficLight(rmssdMap(load), d).status === "calibrating" },
      nutrition_status: nut.status,
      ...(nut.status === "missing_permission" || nut.status === "error" ? { nutrition_error: nut.error } : {}),
      training_status: tr.status,
      ...(tr.error ? { training_error: tr.error } : {}),
    }),
    methodology: { source: `Pulse by Luraxx (Apache-2.0), commit ${PULSE_SOURCE_COMMIT.slice(0, 7)}`, doc: METHOD_URL, additions: ["plews_traffic_light", "cv_7d", "manual_training_log"] },
  };
}

// ---------------------------------------------------------------- get_trends

export const TRENDS_MAX_DAYS = 90;
/** Minute heart-rate days fetched live per call; the rest come from the cache or use the fallback strain. */
export const TRENDS_HR_BUDGET = 14;

export async function trends(ctx: ReportContext, days: number) {
  if (!Number.isInteger(days) || days < 1 || days > TRENDS_MAX_DAYS) throw new Error(`days tem de ser um inteiro entre 1 e ${TRENDS_MAX_DAYS}.`);
  const to = ctx.today;
  const from = addDays(to, -(days - 1));
  const range = dayRange(from, to);

  const [{ profile, error: profileError }, load, nut, tr] = await Promise.all([
    loadProfile(ctx.client, ctx.env),
    loadDays(ctx.client, planFor(ctx, from, to, [...range].reverse(), TRENDS_HR_BUDGET)),
    loadNutrition(ctx.client, from, to, ctx.tz),
    loadTraining(ctx.training),
  ]);
  if (load.authError || nut.authError) return reconnect({ range: [from, to] });

  const age = ageOn(profile.birthDate, to) ?? profile.age;
  const maxHR = resolveMaxHR(load, profile, age, to, ctx.env);
  const { strain, strainHrOnly, sleep } = computeAll(load, ctx, maxHR, age, addDays(from, -28), to, tr.sessions);
  const trByDay = sessionsByDay(tr.sessions);

  const series = range.map((d) => {
    const day = load.days[d];
    const s = sleep[d];
    const rec = computeRecovery(day, historyBefore(load, d), s?.hasData ? s.performance : null);
    const p = plewsTrafficLight(rmssdMap(load), d);
    const st = strain[d];
    return {
      date: d,
      recovery: rec?.score ?? null,
      recovery_zone: rec?.zone ?? null,
      recovery_calibrating: rec ? rec.calibrating : null,
      strain: r(st.strain, 1),
      strain_method: st.method,
      strain_hr_only: r(strainHrOnly[d], 1),
      training_min: trByDay[d] ? trByDay[d].reduce((a, s) => a + s.duration_min, 0) : null,
      srpe_load_au: trByDay[d] ? r(trByDay[d].reduce((a, s) => a + srpeLoad(s), 0), 0) : null,
      tonnage_kg: (() => { const v = (trByDay[d] ?? []).map(tonnage).filter((x): x is number => typeof x === "number"); return v.length ? r(v.reduce((a, b) => a + b, 0), 0) : null; })(),
      acwr: trByDay[d] || tr.sessions.some((s) => s.date < d) ? loadMetrics(tr.sessions.filter((s) => s.date <= d), d).acwr : null,
      sleep_performance_pct: s?.hasData ? r(s.performance, 0) : null,
      asleep_min: s?.hasData ? r(s.sleptMinutes, 0) : null,
      sleep_need_min: s ? r(s.needMinutes, 0) : null,
      sleep_debt_min: s ? r(s.debtAfterMinutes, 0) : null,
      sleep_efficiency_pct: r(s?.efficiency, 0),
      sleep_consistency_pct: r(s?.consistency, 0),
      deep_min: s?.hasData ? r(s.stageMinutes.deep, 0) : null,
      rem_min: s?.hasData ? r(s.stageMinutes.rem, 0) : null,
      hrv_rmssd_ms: r(day.hrvRmssd, 1),
      ln_rmssd: r(typeof day.hrvRmssd === "number" ? Math.log(day.hrvRmssd) : null, 3),
      plews_status: p.status,
      ln_rmssd_7d_mean: r(p.lnRmssd7dMean, 3),
      plews_lower: r(p.lower, 3),
      plews_upper: r(p.upper, 3),
      cv_7d_pct: r(p.cv7dPct, 2),
      resting_hr_bpm: r(day.restingHR, 1),
      respiratory_rate_bpm: r(day.respiratoryRate, 2),
      spo2_avg_pct: r(day.spo2Avg, 1),
      spo2_min_pct: r(day.spo2Min, 1),
      skin_temp_c: r(day.skinTemp, 2),
      steps: r(day.steps, 0),
      vo2max: r(day.vo2max, 1),
      kcal: nutritionOut(nut.days[d])?.kcal ?? null,
      protein_g: nutritionOut(nut.days[d])?.protein_g ?? null,
      carbs_g: nutritionOut(nut.days[d])?.carbs_g ?? null,
      fat_g: nutritionOut(nut.days[d])?.fat_g ?? null,
      water_ml: nutritionOut(nut.days[d])?.water_ml ?? null,
    };
  });

  const avg = (k: keyof (typeof series)[number]) => {
    const v = series.map((x) => x[k]).filter((x): x is number => typeof x === "number");
    return v.length ? r(v.reduce((a, b) => a + b, 0) / v.length, 1) : null;
  };
  const fallbackDays = series.filter((x) => x.strain_method !== "intraday_hr").map((x) => x.date);

  return {
    status: Object.keys(load.errors).length ? "partial" : "ok",
    model_version: MODEL_VERSION,
    schema: REPORT_SCHEMA,
    range: [from, to],
    days: days,
    time_zone: ctx.tz,
    averages: {
      recovery: avg("recovery"), strain: avg("strain"), sleep_performance_pct: avg("sleep_performance_pct"), asleep_min: avg("asleep_min"),
      hrv_rmssd_ms: avg("hrv_rmssd_ms"), resting_hr_bpm: avg("resting_hr_bpm"), steps: avg("steps"),
      nutrition_logged_days: nutritionAverages(range.map((k) => nut.days[k])),
    },
    pulse_age: pulseAgeFor(load, sleep, to, profile, age, maxHR),
    hr_max: { value: maxHR.value, source: maxHR.source, formula: maxHR.formula, formula_value: maxHR.formula_value, observed_56d: maxHR.observed },
    series,
    data_quality: {
      days_with_recovery: series.filter((x) => x.recovery !== null).length,
      days_with_sleep: series.filter((x) => x.asleep_min !== null).length,
      days_with_hrv: series.filter((x) => x.hrv_rmssd_ms !== null).length,
      days_with_nutrition: series.filter((x) => x.kcal !== null || x.protein_g !== null).length,
      days_with_training: series.filter((x) => x.training_min !== null).length,
      training_status: tr.status,
      ...(tr.error ? { training_error: tr.error } : {}),
      nutrition_status: nut.status,
      ...(nut.status === "missing_permission" || nut.status === "error" ? { nutrition_error: nut.error } : {}),
      strain_from_minute_hr: series.length - fallbackDays.length,
      strain_fallback_days: fallbackDays,
      strain_days_without_minute_hr: fallbackDays.filter((d) => !load.hrSkipped.includes(d)),
      strain_days_skipped_budget: fallbackDays.filter((d) => load.hrSkipped.includes(d)),
      strain_note: fallbackDays.length
        ? `Dias sem ritmo cardíaco por minuto usam o método de recurso do Pulse (treinos + passos).${load.hrSkipped.length ? ` ${load.hrSkipped.length} dia(s) não foram descarregados porque cada pedido só busca ${TRENDS_HR_BUDGET} dias (limite do plano gratuito da Cloudflare); ficam em cache encriptada, por isso repetir o pedido completa-os.` : ""}`
        : null,
      partial_last_day: true,
      profile_sources: profile.source,
      ...(profileError ? { profile_error: profileError } : {}),
      field_sources: Object.fromEntries(Object.entries(load.sources).sort()),
      ...(Object.keys(load.errors).length ? { fetch_errors: Object.fromEntries(Object.entries(load.errors).sort()) } : {}),
    },
    methodology: { source: `Pulse by Luraxx (Apache-2.0), commit ${PULSE_SOURCE_COMMIT.slice(0, 7)}`, doc: METHOD_URL, additions: ["plews_traffic_light", "cv_7d", "manual_training_log"] },
  };
}
