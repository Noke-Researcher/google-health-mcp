// Synthetic data generator modelled on Pulse's DemoData.swift (training rhythm,
// recovery dips after hard days, occasional alcohol nights). Uses the same
// xorshift64 generator and seed, but its floating-point draws are not
// bit-identical to Swift's Double.random(in:using:), so values differ from the
// Pulse app's demo mode; the exact comparison uses test/fixtures/pulse-reference.json.

import type { DayRecord, HRSample, SleepSession, StageSpan, Workout } from "../../src/pulse/scoring.ts";
import { addDays, clamp } from "../../src/pulse/scoring.ts";

class XorShift {
  private s: bigint;
  constructor(seed: bigint) {
    this.s = seed === 0n ? 0x9e3779b97f4a7c15n : seed;
  }
  next(): bigint {
    const M = (1n << 64n) - 1n;
    this.s ^= (this.s << 13n) & M;
    this.s ^= this.s >> 7n;
    this.s ^= (this.s << 17n) & M;
    return this.s;
  }
  uniform(lo: number, hi: number) {
    return lo + (hi - lo) * (Number(this.next() >> 11n) / 2 ** 53);
  }
  index(n: number) {
    return Number(this.next() % BigInt(n));
  }
}

const MIN = 60_000;

function trainingIntensity(weekday: number, rng: XorShift) {
  const base = ({ 1: 0.85, 2: 0.55, 3: 0.25, 4: 0.8, 5: 0.1, 6: 0.7 } as Record<number, number>)[weekday] ?? 0; // 0 = Sunday
  return base > 0 ? clamp(base + rng.uniform(-0.15, 0.15), 0, 1) : 0;
}

function sleepSession(bed: number, wake: number, rng: XorShift): SleepSession {
  const stages: StageSpan[] = [];
  const total = (wake - bed) / MIN;
  let cursor = bed, awake = 0, elapsed = 0;
  while (cursor < wake) {
    const progress = elapsed / total;
    const roll = rng.uniform(0, 1);
    const stage = roll < 0.05 && elapsed > 30 ? "awake" : progress < 0.45 ? (roll < 0.42 ? "deep" : "light") : progress > 0.55 ? (roll < 0.4 ? "rem" : "light") : "light";
    const len = stage === "awake" ? rng.uniform(2, 7) : rng.uniform(14, 36);
    const end = Math.min(cursor + len * MIN, wake);
    stages.push({ stage, start: cursor, end });
    if (stage === "awake") awake += (end - cursor) / MIN;
    elapsed += (end - cursor) / MIN;
    cursor = end;
  }
  return { start: bed, end: wake, minutesAsleep: total - awake, minutesAwake: awake, isMainSleep: true, stages };
}

/** Days ending on `endDate` (UTC civil days). */
export function demoDays(endDate: string, daysBack = 120, seed = 42n): Record<string, DayRecord> {
  const rng = new XorShift(seed);
  const out: Record<string, DayRecord> = {};
  let prevIntensity = 0, prevAlcohol = false;
  for (let offset = daysBack - 1; offset >= 0; offset--) {
    const date = addDays(endDate, -offset);
    const dayStart = Date.parse(`${date}T00:00:00Z`);
    const weekday = new Date(dayStart).getUTCDay();
    const intensity = trainingIntensity(weekday, rng);
    const weekend = weekday === 0 || weekday === 6;
    const alcohol = rng.uniform(0, 1) < (weekend ? 0.2 : 0.06);
    const slowWave = Math.sin((daysBack - offset) / 14 * Math.PI) * 3.5;

    const hrv = clamp(62 + slowWave + rng.uniform(-6, 6) - prevIntensity * 11 - (prevAlcohol ? 12 : 0), 25, 110);
    const rhr = clamp(52 - slowWave * 0.4 + rng.uniform(-2, 2) + prevIntensity * 4 + (prevAlcohol ? 5 : 0), 42, 78);
    const spo2 = clamp(96.8 + rng.uniform(-0.8, 0.6), 93, 99);
    const rec: DayRecord = {
      date, hrvRmssd: hrv, restingHR: rhr,
      respiratoryRate: 14.2 + rng.uniform(-0.35, 0.35) + (prevAlcohol ? 0.9 : 0),
      spo2Avg: spo2, spo2Min: spo2 - rng.uniform(1.2, 2.8),
      skinTemp: 33.9 + rng.uniform(-0.25, 0.25) + (prevAlcohol ? 0.4 : 0),
      vo2max: clamp(46 + slowWave * 0.3 + rng.uniform(-0.5, 0.5), 36, 52),
    };

    const wake = dayStart + (6.8 + (weekend ? 0.9 : 0) + rng.uniform(-0.4, 0.5)) * 3600_000;
    const inBed = clamp(444 + rng.uniform(-55, 45) + (prevAlcohol ? -35 : 0) - prevIntensity * 10, 300, 560);
    const session = sleepSession(wake - inBed * MIN, wake, rng);
    rec.sleepSessions = [session];
    if (rng.uniform(0, 1) < 0.06) {
      const start = dayStart + 14.2 * 3600_000;
      const m = rng.uniform(18, 40);
      rec.sleepSessions.push({ start, end: start + m * MIN, minutesAsleep: m * 0.9, minutesAwake: m * 0.1, isMainSleep: false, stages: [] });
    }

    let workout: Workout | null = null;
    if (intensity > 0.2) {
      const names = weekday === 1 || weekday === 4 ? ["Intervals", "Run"] : weekday === 2 ? ["Strength", "Ride"] : weekday === 6 ? ["Long run", "Ride"] : ["Run", "Ride", "Strength"];
      const name = names[rng.index(names.length)];
      const duration = 35 + intensity * 60 + rng.uniform(0, 20);
      const start = dayStart + (weekday === 6 ? 10 : 17.5 + rng.uniform(-1, 1.5)) * 3600_000;
      workout = { name, start, end: start + duration * MIN, averageHR: rhr + (187 - rhr) * (0.48 + intensity * 0.32) };
      rec.workouts = [workout];
    }
    rec.steps = Math.floor(3500 + intensity * 9000 + rng.uniform(0, 2500));

    if (offset < 28) {
      const hr: HRSample[] = [];
      for (let m = 0; m < 1440; m += 2) {
        const t = dayStart + m * MIN;
        let bpm: number;
        if (t >= session.start && t < session.end) bpm = rhr + rng.uniform(-2, 6);
        else if (workout && t >= workout.start && t < workout.end && workout.averageHR) {
          const ramp = Math.min(1, ((t - workout.start) / Math.max(60_000, workout.end - workout.start)) * 4);
          bpm = rhr + (workout.averageHR - rhr) * ramp + rng.uniform(-8, 10);
        } else {
          bpm = rhr + 14 + rng.uniform(-6, 14);
          if (rng.uniform(0, 1) < 0.03) bpm += rng.uniform(10, 30);
        }
        hr.push({ t, bpm: clamp(bpm, 40, 195) });
      }
      rec.hrSamples = hr;
    }
    out[date] = rec;
    prevIntensity = intensity;
    prevAlcohol = alcohol;
  }
  return out;
}
