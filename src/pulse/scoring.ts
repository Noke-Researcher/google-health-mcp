// Pulse-style scores for the Google Health MCP Worker.
//
// The recovery, strain, sleep and "Pulse Age" engines are a TypeScript port of
// Pulse by Luraxx (https://github.com/Luraxx/pulse, Apache-2.0, commit
// 1d67d7b26046ad51be8af6cf933a158b99bd192a): Core/Metrics/{Stats,RecoveryEngine,
// StrainEngine,SleepEngine,AgeEngine}.swift. See NOTICE. Changes from the
// original are marked "CHANGE:". The Plews HRV traffic light and the 7-day CV
// are additions of this fork.
//
// Everything here is pure and deterministic: no clock, no I/O, no randomness.
// Times are epoch milliseconds; days are "YYYY-MM-DD" civil dates.

export const MODEL_VERSION = "pulse-port/1.0.0";
export const PULSE_SOURCE_COMMIT = "1d67d7b26046ad51be8af6cf933a158b99bd192a";

// ---------------------------------------------------------------- statistics

export interface Baseline {
  mean: number;
  sd: number;
  count: number;
}

export function mean(values: number[]): number {
  if (!values.length) return 0;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

/** Sample standard deviation (n - 1), as in Pulse's Stats.standardDeviation. */
export function standardDeviation(values: number[]): number {
  if (values.length <= 1) return 0;
  const m = mean(values);
  let s = 0;
  for (const v of values) s += (v - m) * (v - m);
  return Math.sqrt(s / (values.length - 1));
}

/** Percentile with linear interpolation, p in 0..1. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = clamp(p, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const f = pos - lo;
  return sorted[lo] * (1 - f) + sorted[hi] * f;
}

export const median = (values: number[]) => percentile(values, 0.5);
export const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
export const logistic = (x: number) => 1 / (1 + Math.exp(-x));

/** Rolling baseline; null with fewer than 3 points. Reliable from 5 points. */
export function baseline(values: number[]): Baseline | null {
  if (values.length < 3) return null;
  return { mean: mean(values), sd: standardDeviation(values), count: values.length };
}
export const isReliable = (b: Baseline | null) => !!b && b.count >= 5;
export const zScore = (b: Baseline, value: number, minSD = 0.0001) => (value - b.mean) / Math.max(b.sd, minSD);

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

// ---------------------------------------------------------------- civil dates

const DAY_MS = 86_400_000;
const civilMs = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
export const addDays = (d: string, n: number) => new Date(civilMs(d) + n * DAY_MS).toISOString().slice(0, 10);
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

const clockFormatters = new Map<string, Intl.DateTimeFormat>();
/** Local wall-clock parts of an instant in an IANA time zone. */
export function localParts(ms: number, tz: string) {
  let f = clockFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    clockFormatters.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hm: `${p.hour}:${p.minute}`,
    minutes: +p.hour * 60 + +p.minute,
  };
}

// ---------------------------------------------------------------- inputs

export type SleepStage = "awake" | "light" | "deep" | "rem" | "unknown";

export interface StageSpan {
  stage: SleepStage;
  start: number;
  end: number;
}

export interface SleepSession {
  start: number;
  end: number;
  minutesAsleep: number;
  minutesAwake: number;
  isMainSleep: boolean;
  stages: StageSpan[];
}

export interface HRSample {
  t: number;
  bpm: number;
}

export interface Workout {
  start: number;
  end: number;
  averageHR: number | null;
  name?: string;
  /** API exerciseType (e.g. WALKING), when given. */
  type?: string | null;
}

/** Everything known about one civil day. Night values belong to the day you wake up. */
export interface DayRecord {
  date: string;
  hrvRmssd?: number | null;
  restingHR?: number | null;
  respiratoryRate?: number | null;
  spo2Avg?: number | null;
  spo2Min?: number | null;
  /** Nightly skin temperature in °C (absolute). */
  skinTemp?: number | null;
  vo2max?: number | null;
  steps?: number | null;
  sleepSessions?: SleepSession[];
  workouts?: Workout[];
  /** Heart rate at 1-minute resolution. */
  hrSamples?: HRSample[];
  /** Highest heart rate of the day (daily roll-up), for the observed HRmax. */
  dailyMaxHR?: number | null;
}

/** Main sleep = the flagged session, else the longest (Pulse DayRecord.mainSleep). */
export function mainSleep(sessions: SleepSession[] = []): SleepSession | null {
  if (!sessions.length) return null;
  const flagged = sessions.find((s) => s.isMainSleep);
  if (flagged) return flagged;
  return sessions.reduce((a, b) => (b.minutesAsleep > a.minutesAsleep ? b : a));
}

export const sessionInBedMinutes = (s: SleepSession) => Math.max(0, (s.end - s.start) / 60_000);
export function sessionEfficiency(s: SleepSession): number | null {
  const inBed = sessionInBedMinutes(s);
  return inBed > 0 ? Math.min(100, (s.minutesAsleep / inBed) * 100) : null;
}
export function stageMinutes(s: SleepSession): Partial<Record<SleepStage, number>> {
  const out: Partial<Record<SleepStage, number>> = {};
  for (const sp of s.stages) out[sp.stage] = (out[sp.stage] ?? 0) + Math.max(0, (sp.end - sp.start) / 60_000);
  return out;
}

// ---------------------------------------------------------------- recovery

export type RecoveryZone = "green" | "yellow" | "red";

export interface RecoveryComponent {
  key: "hrv" | "rhr" | "sleep" | "resp";
  score01: number;
  /** Normalised weight (all present components sum to 1). */
  weight: number;
  value: number;
  baseline: Baseline | null;
  z: number | null;
}

export interface RecoveryResult {
  score: number;
  zone: RecoveryZone;
  /** Weighted score before penalties (0-100, unclamped). */
  baseScore: number;
  components: RecoveryComponent[];
  penalties: { key: "spo2" | "skin_temp"; points: number; value: number; z?: number }[];
  calibrating: boolean;
  hrvBaseline: Baseline | null;
  rhrBaseline: Baseline | null;
}

export const RECOVERY_WEIGHTS = { hrv: 0.4, rhr: 0.25, sleep: 0.25, resp: 0.1 } as const;
export const recoveryZone = (score: number): RecoveryZone => (score >= 67 ? "green" : score >= 34 ? "yellow" : "red");

const lastN = (xs: (number | null | undefined)[], n: number) => xs.filter(isNum).slice(-n);

/**
 * Recovery 1-99 % (RecoveryEngine.compute). `history` = earlier days in
 * chronological order; each baseline uses the last 30 available values.
 */
export function computeRecovery(today: DayRecord, history: DayRecord[], sleepPerformance: number | null): RecoveryResult | null {
  if (!isNum(today.hrvRmssd) && !isNum(today.restingHR)) return null;

  const hrvBaseline = baseline(lastN(history.map((d) => d.hrvRmssd), 30).map(Math.log));
  const rhrBaseline = baseline(lastN(history.map((d) => d.restingHR), 30));
  const respBaseline = baseline(lastN(history.map((d) => d.respiratoryRate), 30));
  const tempBaseline = baseline(lastN(history.map((d) => d.skinTemp), 30));

  const raw: Omit<RecoveryComponent, "weight">[] = [];

  if (isNum(today.hrvRmssd)) {
    const z = hrvBaseline ? zScore(hrvBaseline, Math.log(today.hrvRmssd), 0.03) : null;
    raw.push({ key: "hrv", score01: z === null ? 0.5 : logistic(z * 1.1), value: today.hrvRmssd, baseline: hrvBaseline, z });
  }
  if (isNum(today.restingHR)) {
    const z = rhrBaseline ? zScore(rhrBaseline, today.restingHR, 0.8) : null;
    raw.push({ key: "rhr", score01: z === null ? 0.5 : logistic(-z * 1.1), value: today.restingHR, baseline: rhrBaseline, z });
  }
  if (isNum(sleepPerformance)) {
    raw.push({ key: "sleep", score01: clamp(sleepPerformance / 100, 0.1, 1.0), value: sleepPerformance, baseline: null, z: null });
  }
  if (isNum(today.respiratoryRate)) {
    const z = respBaseline ? zScore(respBaseline, today.respiratoryRate, 0.25) : null;
    // Only penalises breathing ABOVE baseline (beyond +0.3 SD).
    const score01 = z === null ? 0.65 : clamp(0.85 - Math.max(0, z - 0.3) * 0.2, 0.2, 0.85);
    raw.push({ key: "resp", score01, value: today.respiratoryRate, baseline: respBaseline, z });
  }

  const total = raw.reduce((a, c) => a + RECOVERY_WEIGHTS[c.key], 0);
  if (total <= 0) return null;

  let weighted = 0;
  const components: RecoveryComponent[] = raw.map((c) => {
    const weight = RECOVERY_WEIGHTS[c.key] / total; // missing components are re-weighted
    weighted += c.score01 * weight;
    return { ...c, weight };
  });

  const baseScore = weighted * 100;
  let score = baseScore;
  const penalties: RecoveryResult["penalties"] = [];
  if (isNum(today.spo2Min) && today.spo2Min < 90) {
    score -= 7;
    penalties.push({ key: "spo2", points: -7, value: today.spo2Min });
  }
  if (isNum(today.skinTemp) && tempBaseline) {
    const z = zScore(tempBaseline, today.skinTemp, 0.15);
    if (z > 1.8) {
      score -= 5;
      penalties.push({ key: "skin_temp", points: -5, value: today.skinTemp, z });
    }
  }

  const final = Math.round(clamp(score, 1, 99));
  const calibrating =
    (isNum(today.hrvRmssd) && !isReliable(hrvBaseline)) || (isNum(today.restingHR) && !isReliable(rhrBaseline));

  return { score: final, zone: recoveryZone(final), baseScore, components, penalties, calibrating, hrvBaseline, rhrBaseline };
}

// ---------------------------------------------------------------- strain

export interface StrainConfig {
  age: number;
  maxHROverride?: number | null;
  /**
   * CHANGE: Pulse always uses Tanaka (208 - 0.7 x age, JACC 2001). "hunt" is
   * Nes et al. 2013 (211 - 0.64 x age, HUNT Fitness Study, measured HRmax in
   * 3320 healthy adults). Default "tanaka" keeps the port identical to Pulse.
   */
  formula?: "tanaka" | "hunt";
  /** Time constant of the logarithmic 0-21 scale. */
  tau?: number;
}

export const STRAIN_ZONE_LOWER_BOUNDS = [0.2, 0.3, 0.45, 0.6, 0.72, 0.85];
export const STRAIN_ZONE_WEIGHTS = [0.5, 1.0, 2.5, 5.0, 8.0, 11.0];

export const HRMAX_FORMULAS = {
  tanaka: (age: number) => 208 - 0.7 * age,
  hunt: (age: number) => 211 - 0.64 * age,
} as const;

/** HRmax: override, else the age formula (Tanaka unless configured). */
export const maxHRFor = (c: StrainConfig) => c.maxHROverride ?? HRMAX_FORMULAS[c.formula ?? "tanaka"](c.age);

/**
 * CHANGE (addition): a robust observed HRmax from daily maxima. Uses the
 * SECOND-highest plausible daily maximum (150-220 bpm), so one artefact day
 * cannot set it; null with fewer than two plausible days.
 */
export function robustObservedMaxHR(dailyMax: (number | null | undefined)[]): number | null {
  const v = dailyMax.filter((x): x is number => isNum(x) && x >= 150 && x <= 220).sort((a, b) => b - a);
  return v.length >= 2 ? v[1] : null;
}

export function strainFromRaw(raw: number, tau = 450): number {
  return raw > 0 ? 21 * (1 - Math.exp(-raw / tau)) : 0;
}

/** Daily strain target from morning recovery: 0.2 x recovery, capped 3..18.5. */
export const targetStrain = (recovery: number) => clamp(0.2 * recovery, 3, 18.5);

/** Karvonen zone index for a fraction of heart-rate reserve, or null below zone 0. */
export function zoneIndex(fraction: number): number | null {
  let idx: number | null = null;
  STRAIN_ZONE_LOWER_BOUNDS.forEach((b, i) => {
    if (fraction >= b) idx = i;
  });
  return idx;
}

export function accumulate(samples: HRSample[], restingHR: number, maxHR: number) {
  const zones = STRAIN_ZONE_WEIGHTS.map(() => 0);
  if (!samples.length || !(maxHR > restingHR + 20)) return { raw: 0, zones, avgHR: null as number | null, peakHR: null as number | null, restMin: 0 };
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  let raw = 0, restMin = 0, sum = 0, peak = 0;
  let prev: number | null = null;
  for (const s of sorted) {
    const dt = prev === null ? 1 : clamp((s.t - prev) / 60_000, 0, 5);
    prev = s.t;
    sum += s.bpm;
    peak = Math.max(peak, s.bpm);
    const z = zoneIndex((s.bpm - restingHR) / (maxHR - restingHR));
    if (z === null) {
      restMin += dt;
      continue;
    }
    raw += STRAIN_ZONE_WEIGHTS[z] * dt;
    zones[z] += dt;
  }
  return { raw, zones, avgHR: sum / sorted.length as number | null, peakHR: peak as number | null, restMin };
}

export interface StrainResult {
  strain: number;
  rawLoad: number;
  zoneMinutes: number[];
  restMinutes: number;
  trackedMinutes: number;
  avgHR: number | null;
  peakHR: number | null;
  maxHR: number;
  restingHRUsed: number;
  method: "intraday_hr" | "workouts_and_steps";
}

/** Day strain from minute heart rate; falls back to workouts' average HR and steps. */
export function dayStrain(record: DayRecord, restingHR: number | null, config: StrainConfig): StrainResult {
  const rhr = restingHR ?? 62;
  const maxHR = maxHRFor(config);
  const tau = config.tau ?? 450;
  const samples = record.hrSamples ?? [];
  if (samples.length) {
    const a = accumulate(samples, rhr, maxHR);
    return {
      strain: strainFromRaw(a.raw, tau), rawLoad: a.raw, zoneMinutes: a.zones, restMinutes: a.restMin,
      trackedMinutes: a.restMin + a.zones.reduce((x, y) => x + y, 0), avgHR: a.avgHR, peakHR: a.peakHR,
      maxHR, restingHRUsed: rhr, method: "intraday_hr",
    };
  }
  let raw = 0;
  const zones = STRAIN_ZONE_WEIGHTS.map(() => 0);
  for (const w of record.workouts ?? []) {
    if (!isNum(w.averageHR)) continue;
    const z = zoneIndex((w.averageHR - rhr) / (maxHR - rhr));
    if (z === null) continue;
    const dur = Math.max(0, (w.end - w.start) / 60_000);
    raw += STRAIN_ZONE_WEIGHTS[z] * dur;
    zones[z] += dur;
  }
  if (isNum(record.steps) && record.steps > 0) raw += (record.steps / 1000) * 2.0;
  return {
    strain: strainFromRaw(raw, tau), rawLoad: raw, zoneMinutes: zones, restMinutes: 0,
    trackedMinutes: zones.reduce((x, y) => x + y, 0), avgHR: null, peakHR: null, maxHR, restingHRUsed: rhr,
    method: "workouts_and_steps",
  };
}

/** Strain of one workout on its own 0-21 scale. */
export function workoutStrain(w: Workout, daySamples: HRSample[], restingHR: number | null, config: StrainConfig): number | null {
  const rhr = restingHR ?? 62;
  const maxHR = maxHRFor(config);
  const slice = daySamples.filter((s) => s.t >= w.start && s.t <= w.end);
  if (slice.length >= 3) return strainFromRaw(accumulate(slice, rhr, maxHR).raw, config.tau ?? 450);
  if (!isNum(w.averageHR)) return null;
  const z = zoneIndex((w.averageHR - rhr) / (maxHR - rhr));
  if (z === null) return 0;
  return strainFromRaw(STRAIN_ZONE_WEIGHTS[z] * Math.max(0, (w.end - w.start) / 60_000), config.tau ?? 450);
}

/** Replaces isolated one-sample artefacts (> maxJump vs both neighbours, same sign). */
export function removeSpikes(samples: HRSample[], maxJump = 40): HRSample[] {
  if (samples.length < 3) return samples;
  const out = samples.slice();
  for (let i = 1; i < samples.length - 1; i++) {
    const prev = samples[i - 1].bpm, cur = samples[i].bpm, next = samples[i + 1].bpm;
    const dPrev = cur - prev, dNext = cur - next;
    if (Math.abs(dPrev) > maxJump && Math.abs(dNext) > maxJump && dPrev * dNext > 0) out[i] = { t: samples[i].t, bpm: (prev + next) / 2 };
  }
  return out;
}

// ---------------------------------------------------------------- sleep

export interface SleepConfig {
  baselineNeedMinutes: number;
  debtRepayFraction: number;
  maxDebtMinutes: number;
  maxDebtGainPerNightMinutes: number;
  strainNeedBoostMaxMinutes: number;
}

export const DEFAULT_SLEEP_CONFIG: SleepConfig = {
  baselineNeedMinutes: 456, // 7 h 36 min
  debtRepayFraction: 0.3,
  maxDebtMinutes: 300,
  maxDebtGainPerNightMinutes: 180,
  strainNeedBoostMaxMinutes: 45,
};

export interface SleepAnalysis {
  date: string;
  hasData: boolean;
  sleptMinutes: number;
  napMinutes: number;
  needMinutes: number;
  /** 0-100: slept / need. */
  performance: number;
  debtAfterMinutes: number;
  /** 0-100 regularity of bed and wake times vs. the previous 4 nights. */
  consistency: number | null;
  efficiency: number | null;
  stageMinutes: Partial<Record<SleepStage, number>>;
  bedTime: number | null;
  wakeTime: number | null;
}

const circularDiff = (a: number, b: number) => {
  const d = Math.abs(a - b);
  return Math.min(d, 1440 - d);
};

/**
 * Walks every day from the first to the last key in `days`, carrying sleep
 * debt and the consistency history (SleepEngine.analyze). `strainByDay` adds
 * the previous day's strain to the need. `tz` gives the local clock for
 * bed/wake consistency (Pulse uses the phone's calendar).
 */
export function analyzeSleep(
  days: Record<string, DayRecord>,
  tz: string,
  strainByDay: Record<string, number> = {},
  config: SleepConfig = DEFAULT_SLEEP_CONFIG,
): Record<string, SleepAnalysis> {
  const keys = Object.keys(days).sort();
  if (!keys.length) return {};
  const out: Record<string, SleepAnalysis> = {};
  let debt = 0;
  const recent: { bed: number; wake: number }[] = [];
  const shifted = (ms: number) => (localParts(ms, tz).minutes + 720) % 1440; // minutes since 12:00

  for (const key of dayRange(keys[0], keys[keys.length - 1])) {
    const sessions = days[key]?.sleepSessions ?? [];
    const main = mainSleep(sessions);
    const slept = sessions.reduce((a, s) => a + s.minutesAsleep, 0);
    const hasData = !!main && slept > 0;

    const prevStrain = strainByDay[addDays(key, -1)] ?? 0;
    const boost = clamp((prevStrain - 8) / 13, 0, 1) * config.strainNeedBoostMaxMinutes;
    const need = clamp(config.baselineNeedMinutes + debt * config.debtRepayFraction + boost, config.baselineNeedMinutes - 30, config.baselineNeedMinutes + 150);
    const performance = hasData ? Math.min(100, (slept / need) * 100) : 0;

    if (hasData) {
      // Debt is booked against baseline + strain boost, not the displayed need (no compounding).
      const delta = Math.min(config.baselineNeedMinutes + boost - slept, config.maxDebtGainPerNightMinutes);
      debt = clamp(debt + delta, 0, config.maxDebtMinutes);
    }

    let consistency: number | null = null;
    if (main) {
      const bed = shifted(main.start);
      const wake = shifted(main.end);
      if (recent.length) {
        const avgDev = mean(recent.map((e) => (circularDiff(e.bed, bed) + circularDiff(e.wake, wake)) / 2));
        consistency = clamp(100 - (avgDev / 90) * 100, 0, 100);
      }
      recent.push({ bed, wake });
      if (recent.length > 4) recent.shift();
    }

    let stages = main ? stageMinutes(main) : {};
    if (main && !Object.keys(stages).length) stages = { light: main.minutesAsleep };

    out[key] = {
      date: key, hasData, sleptMinutes: slept, napMinutes: Math.max(0, slept - (main?.minutesAsleep ?? 0)),
      needMinutes: need, performance, debtAfterMinutes: debt, consistency,
      efficiency: main ? sessionEfficiency(main) : null, stageMinutes: stages,
      bedTime: main?.start ?? null, wakeTime: main?.end ?? null,
    };
  }
  return out;
}

/** Recommended bedtime tonight (SleepEngine.bedtimeRecommendation). Clock values are local minutes since midnight. */
export function bedtimeRecommendation(currentDebtMinutes: number, strainToday: number, recentWakeTimes: number[], tz: string, config: SleepConfig = DEFAULT_SLEEP_CONFIG) {
  const boost = clamp((strainToday - 8) / 13, 0, 1) * config.strainNeedBoostMaxMinutes;
  const need = clamp(config.baselineNeedMinutes + currentDebtMinutes * config.debtRepayFraction + boost, config.baselineNeedMinutes - 30, config.baselineNeedMinutes + 150);
  if (!recentWakeTimes.length) return { projectedNeedMinutes: need, habitualWakeMinutes: null, recommendedBedtimeMinutes: null };
  const habitualWake = mean(recentWakeTimes.map((t) => localParts(t, tz).minutes));
  return { projectedNeedMinutes: need, habitualWakeMinutes: habitualWake, recommendedBedtimeMinutes: (((habitualWake - need) % 1440) + 1440) % 1440 };
}

/** Hypnogram of a session: stage spans in local time. */
export function hypnogram(s: SleepSession, tz: string) {
  return [...s.stages].sort((a, b) => a.start - b.start).map((sp) => ({
    stage: sp.stage,
    start: localParts(sp.start, tz).hm,
    end: localParts(sp.end, tz).hm,
    minutes: Math.round(((sp.end - sp.start) / 60_000) * 10) / 10,
  }));
}

// ---------------------------------------------------------------- Pulse Age

export type BiologicalSex = "male" | "female" | "unspecified";
type Curve = [number, number][]; // [age, value]

// FRIEND registry 50th percentile, treadmill (Kaminsky et al., Mayo Clin Proc 2015).
const VO2_MALE: Curve = [[25, 48.0], [35, 44.6], [45, 40.3], [55, 35.0], [65, 29.4], [75, 24.4]];
const VO2_FEMALE: Curve = [[25, 37.6], [35, 34.1], [45, 30.9], [55, 27.1], [65, 22.6], [75, 18.3]];
const RMSSD_REF: Curve = [[25, 60], [35, 46], [45, 36], [55, 29], [65, 23]];

const vo2Curve = (sex: BiologicalSex): Curve =>
  sex === "male" ? VO2_MALE : sex === "female" ? VO2_FEMALE : VO2_MALE.map(([a, v], i) => [a, (v + VO2_FEMALE[i][1]) / 2]);
const restingHRRef = (sex: BiologicalSex) => (sex === "male" ? 60 : sex === "female" ? 63 : 61);

const lerp = (a: [number, number], b: [number, number], x: number) => a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]);
const invLerp = (a: [number, number], b: [number, number], v: number) => {
  const d = b[1] - a[1];
  return Math.abs(d) <= 1e-9 ? a[0] : a[0] + ((v - a[1]) / d) * (b[0] - a[0]);
};

export function normVo2max(age: number, sex: BiologicalSex): number {
  const c = vo2Curve(sex);
  if (age <= c[0][0]) return lerp(c[0], c[1], age);
  if (age >= c[c.length - 1][0]) return lerp(c[c.length - 2], c[c.length - 1], age);
  for (let i = 1; i < c.length; i++) if (age <= c[i][0]) return lerp(c[i - 1], c[i], age);
  return c[c.length - 1][1];
}

function invertDecreasing(c: Curve, v: number, lo: number, hi: number): number {
  if (v >= c[0][1]) return clamp(invLerp(c[0], c[1], v), lo, hi);
  if (v <= c[c.length - 1][1]) return clamp(invLerp(c[c.length - 2], c[c.length - 1], v), lo, hi);
  for (let i = 1; i < c.length; i++) if (v >= c[i][1]) return clamp(invLerp(c[i - 1], c[i], v), lo, hi);
  return clamp(c[c.length - 1][0], lo, hi);
}

/** Age at which this VO2max is the FRIEND median (floored at 20). */
export const fitnessAge = (vo2max: number, sex: BiologicalSex) => invertDecreasing(vo2Curve(sex), vo2max, 20, 90);
export const hrvAge = (rmssd: number) => invertDecreasing(RMSSD_REF, rmssd, 18, 85);

export interface AgeInputs {
  chronoAge: number;
  sex: BiologicalSex;
  vo2maxValues: number[];
  rmssdValues: number[];
  restingHRValues: number[];
  observedMaxHR?: number | null;
  maxHROverride?: number | null;
  sleepPerformances: number[];
  stepsValues: number[];
  /** Days in the window with HRV or resting HR. */
  validDayCount: number;
  /**
   * CHANGE: Pulse estimates VO2max from HRmax/HRrest (Uth 2004) when none is
   * measured. Off by default here: Pulse Age is reported only from a measured VO2max.
   */
  allowEstimatedVo2max?: boolean;
}

export interface AgeComponent {
  key: "fitness" | "hrv" | "rhr" | "sleep" | "activity";
  kind: "equivalent" | "adjustment";
  /** Signed years vs. chronological age (negative = younger). */
  deltaYears: number;
  value: number;
}

export interface AgeResult {
  pulseAge: number | null;
  chronoAge: number;
  deltaYears: number | null;
  vo2max: number | null;
  vo2maxEstimated: boolean;
  fitnessAge: number | null;
  hrvAge: number | null;
  components: AgeComponent[];
  calibrating: boolean;
  calibrationHave: number;
  calibrationNeed: number;
}

export const AGE_CALIBRATION_NEED = 30;
const AGE_MIN_PROVISIONAL_DAYS = 14;

export function computePulseAge(inp: AgeInputs): AgeResult {
  const chrono = inp.chronoAge;
  let vo2: number | null = null;
  let vo2Estimated = false;
  const measured = median(inp.vo2maxValues);
  const rhrMedian = median(inp.restingHRValues);

  if (measured !== null && inp.vo2maxValues.length >= 3) {
    vo2 = measured;
  } else if (inp.allowEstimatedVo2max && rhrMedian !== null && inp.restingHRValues.length >= 5) {
    const observed = isNum(inp.observedMaxHR) && inp.observedMaxHR >= 150 && inp.observedMaxHR <= 220 ? inp.observedMaxHR : null;
    const hrMax = inp.maxHROverride ?? observed ?? 211 - 0.64 * chrono;
    if (hrMax > rhrMedian + 20) {
      vo2 = clamp((15.3 * hrMax) / rhrMedian, 15, 80);
      vo2Estimated = true;
    }
  }

  const fAge = vo2 === null ? null : fitnessAge(vo2, inp.sex);
  const rmssdMedian = median(inp.rmssdValues);
  const hAge = inp.rmssdValues.length >= 7 && rmssdMedian !== null ? hrvAge(rmssdMedian) : null;

  const pairs: [number, number][] = [];
  if (fAge !== null) pairs.push([fAge, 0.7]);
  if (hAge !== null) pairs.push([hAge, 0.3]);
  const core = pairs.length ? pairs.reduce((a, [v, w]) => a + v * w, 0) / pairs.reduce((a, [, w]) => a + w, 0) : null;

  // Resting HR only when VO2max was measured (else it is already in the estimate).
  const rhrDelta = !vo2Estimated && rhrMedian !== null && inp.restingHRValues.length >= 5
    ? clamp(((rhrMedian - restingHRRef(inp.sex)) / 10) * 2.5, -3, 3) : null;
  const sleepMean = inp.sleepPerformances.length ? mean(inp.sleepPerformances) : null;
  const sleepDelta = sleepMean === null ? null : clamp((78 - sleepMean) / 12, -1.5, 1.5);
  const stepsMean = inp.stepsValues.length ? mean(inp.stepsValues) : null;
  const activityDelta = stepsMean === null ? null : clamp((1 - clamp(stepsMean / 8000, 0, 1.6)) * 1.5, -1.5, 1.5);

  const components: AgeComponent[] = [];
  if (vo2 !== null && fAge !== null) components.push({ key: "fitness", kind: "equivalent", deltaYears: fAge - chrono, value: vo2 });
  if (hAge !== null && rmssdMedian !== null) components.push({ key: "hrv", kind: "equivalent", deltaYears: hAge - chrono, value: rmssdMedian });
  if (rhrDelta !== null && rhrMedian !== null) components.push({ key: "rhr", kind: "adjustment", deltaYears: rhrDelta, value: rhrMedian });
  if (sleepDelta !== null && sleepMean !== null) components.push({ key: "sleep", kind: "adjustment", deltaYears: sleepDelta, value: sleepMean });
  if (activityDelta !== null && stepsMean !== null) components.push({ key: "activity", kind: "adjustment", deltaYears: activityDelta, value: stepsMean });

  const backbone = vo2 !== null;
  let pulseAge: number | null = null;
  if (backbone && inp.validDayCount >= AGE_MIN_PROVISIONAL_DAYS && core !== null) {
    pulseAge = clamp(core + clamp((rhrDelta ?? 0) + (sleepDelta ?? 0) + (activityDelta ?? 0), -5, 5), 15, 95);
  }

  return {
    pulseAge, chronoAge: chrono, deltaYears: pulseAge === null ? null : pulseAge - chrono,
    vo2max: vo2, vo2maxEstimated: vo2Estimated, fitnessAge: fAge, hrvAge: hAge, components,
    calibrating: inp.validDayCount < AGE_CALIBRATION_NEED || !backbone,
    calibrationHave: Math.min(inp.validDayCount, AGE_CALIBRATION_NEED), calibrationNeed: AGE_CALIBRATION_NEED,
  };
}

// ---------------------------------------------------------------- Plews HRV traffic light (addition)

export interface PlewsResult {
  /** green: 7-day mean inside mean60 ± 0.5 SD; red: below; amber: above. */
  status: "green" | "red" | "amber" | "calibrating";
  lnRmssd7dMean: number | null;
  lnRmssd60dMean: number | null;
  lnRmssd60dSd: number | null;
  lower: number | null;
  upper: number | null;
  /** Coefficient of variation of lnRMSSD over the last 7 days, %. */
  cv7dPct: number | null;
  n7: number;
  n60: number;
}

export const PLEWS_MIN_7D = 3;
export const PLEWS_MIN_60D = 14;

/**
 * Plews et al. (2012, 2013) style: the 7-day rolling mean of lnRMSSD compared
 * with a normal range of mean ± 0.5 SD of daily lnRMSSD over the last 60 days
 * (both windows end on `date`, inclusive). `rmssdByDate` holds RMSSD in ms.
 */
export function plewsTrafficLight(rmssdByDate: Record<string, number | null | undefined>, date: string): PlewsResult {
  const pick = (days: number) =>
    dayRange(addDays(date, -(days - 1)), date).map((d) => rmssdByDate[d]).filter((v): v is number => isNum(v) && v > 0).map(Math.log);
  const w7 = pick(7);
  const w60 = pick(60);
  const m7 = w7.length ? mean(w7) : null;
  const cv7 = w7.length >= PLEWS_MIN_7D && m7 ? (standardDeviation(w7) / m7) * 100 : null;
  if (w7.length < PLEWS_MIN_7D || w60.length < PLEWS_MIN_60D || m7 === null) {
    return { status: "calibrating", lnRmssd7dMean: m7, lnRmssd60dMean: w60.length ? mean(w60) : null, lnRmssd60dSd: w60.length > 1 ? standardDeviation(w60) : null, lower: null, upper: null, cv7dPct: cv7, n7: w7.length, n60: w60.length };
  }
  const m60 = mean(w60);
  const sd60 = standardDeviation(w60);
  const lower = m60 - 0.5 * sd60;
  const upper = m60 + 0.5 * sd60;
  const status = m7 < lower ? "red" : m7 > upper ? "amber" : "green";
  return { status, lnRmssd7dMean: m7, lnRmssd60dMean: m60, lnRmssd60dSd: sd60, lower, upper, cv7dPct: cv7, n7: w7.length, n60: w60.length };
}
