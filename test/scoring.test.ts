// Unit tests for src/pulse/scoring.ts with synthetic data.
// Sections mirror Pulse's own self-test (SelfTest/Sources/pulse-selftest/main.swift)
// so the port is checked against the same expectations as the original.

import test from "node:test";
import assert from "node:assert/strict";
import {
  accumulate, addDays, analyzeSleep, baseline, bedtimeRecommendation, computePulseAge, computeRecovery,
  dayStrain, fitnessAge, hrvAge, isReliable, logistic, normVo2max, percentile, plewsTrafficLight,
  recoveryZone, removeSpikes, strainFromRaw, targetStrain, workoutStrain, zoneIndex, zScore,
  type DayRecord, type SleepSession,
} from "../src/pulse/scoring.ts";
import { demoDays } from "./helpers/demo.ts";

const near = (a: number | null | undefined, b: number, tol = 1e-9) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) <= tol, `${a} ≉ ${b}`);
const MIN = 60_000;

test("stats (Pulse: Statistik)", () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(percentile([10], 0.05), 10);
  near(logistic(0), 0.5);
  const b = baseline([60, 62, 64, 66, 68])!;
  near(b.mean, 64);
  assert.ok(isReliable(b));
  near(zScore(b, 64), 0);
  assert.equal(baseline([1, 2]), null);
});

test("strain scale and zones (Pulse: Strain-Engine)", () => {
  assert.equal(strainFromRaw(0), 0);
  const [s60, s300, s900, s5000] = [60, 300, 900, 5000].map((r) => strainFromRaw(r));
  assert.ok(s60 > 2 && s60 < 4);
  assert.ok(s300 > 9 && s300 < 12);
  assert.ok(s900 > 16 && s900 < 19);
  assert.ok(s5000 < 21 && s60 < s300 && s300 < s900 && s900 < s5000);
  const [t90, t67, t34] = [90, 67, 34].map(targetStrain);
  assert.ok(t90 >= 17 && t90 <= 18.5 && t67 >= 13 && t67 <= 14 && t34 >= 6 && t34 <= 8);
  assert.ok(targetStrain(5) >= 3 && targetStrain(99) <= 18.5);
  assert.equal(zoneIndex(0.1), null);
  assert.equal(zoneIndex(0.5), 2);
  assert.equal(zoneIndex(0.99), 5);

  const base = Date.parse("2026-07-17T00:00:00Z");
  const rest = Array.from({ length: 10 }, (_, i) => ({ t: base + i * MIN, bpm: 60 }));
  const acc = accumulate(rest, 58, 190);
  assert.equal(acc.zones.reduce((a, b) => a + b, 0), 0);
  assert.ok(acc.restMin >= 9);
  const r = dayStrain({ date: "2026-07-17", hrSamples: rest }, 58, { age: 30 });
  assert.ok(r.strain < 1 && r.trackedMinutes >= 9);
});

test("strain: hand-computed Karvonen example", () => {
  // age 34 -> HRmax 208 - 23.8 = 184.2; RHR 50 -> reserve 134.2.
  // 30 min at 150 bpm: fraction 0.745 -> zone index 4 (weight 8) -> raw 240.
  const t0 = Date.parse("2026-12-01T18:00:00Z");
  const hr = Array.from({ length: 30 }, (_, i) => ({ t: t0 + i * MIN, bpm: 150 }));
  const r = dayStrain({ date: "2026-12-01", hrSamples: hr }, 50, { age: 34 });
  near(r.maxHR, 184.2, 1e-9);
  near(r.rawLoad, 240);
  near(r.strain, 21 * (1 - Math.exp(-240 / 450)));
  assert.deepEqual(r.zoneMinutes, [0, 0, 0, 0, 30, 0]);
  // Measured HRmax overrides Tanaka.
  assert.equal(dayStrain({ date: "x", hrSamples: hr }, 50, { age: 34, maxHROverride: 195 }).maxHR, 195);
});

test("strain fallback without minute HR uses workouts and steps", () => {
  const start = Date.parse("2026-12-01T18:00:00Z");
  const r = dayStrain({ date: "2026-12-01", steps: 10000, workouts: [{ start, end: start + 40 * MIN, averageHR: 140 }] }, 50, { age: 34 });
  // (140-50)/134.2 = 0.6706 -> zone 3 (weight 5) x 40 min = 200; steps 10 x 2 = 20.
  assert.equal(r.method, "workouts_and_steps");
  near(r.rawLoad, 220);
});

test("spike filter (Pulse: Sync-Helfer)", () => {
  const base = Date.parse("2026-07-17T00:00:00Z");
  const mk = (xs: number[]) => xs.map((bpm, i) => ({ t: base + i * MIN, bpm }));
  assert.ok(removeSpikes(mk([60, 62, 175, 61, 63]))[2].bpm < 100);
  const ramp = mk([60, 105, 150, 175]);
  assert.deepEqual(removeSpikes(ramp).map((s) => s.bpm), ramp.map((s) => s.bpm));
});

function night(date: string, minutes: number): DayRecord {
  const wake = Date.parse(`${date}T07:00:00Z`);
  const s: SleepSession = { start: wake - minutes * MIN, end: wake, minutesAsleep: minutes, minutesAwake: 0, isMainSleep: true, stages: [] };
  return { date, sleepSessions: [s] };
}

test("sleep debt: capped gain, no compounding (Pulse: Schlafschuld)", () => {
  const a = analyzeSleep({ "2026-06-01": night("2026-06-01", 60), "2026-06-02": night("2026-06-02", 456), "2026-06-03": night("2026-06-03", 516) }, "UTC");
  near(a["2026-06-01"].debtAfterMinutes, 180, 0.01);
  near(a["2026-06-02"].debtAfterMinutes, 180, 0.01);
  near(a["2026-06-03"].debtAfterMinutes, 120, 0.01);
  assert.ok(a["2026-06-02"].needMinutes > 456);
  // need = 456 + 180 x 0.3 = 510 -> performance 456/510.
  near(a["2026-06-02"].performance, (456 / 510) * 100);
  assert.equal(a["2026-06-01"].stageMinutes.light, 60); // no stages -> all light
});

test("sleep: efficiency, stages, consistency, gap days", () => {
  const wake = Date.parse("2026-06-02T07:00:00Z");
  const bed = wake - 480 * MIN;
  const s: SleepSession = {
    start: bed, end: wake, minutesAsleep: 450, minutesAwake: 30, isMainSleep: true,
    stages: [
      { stage: "light", start: bed, end: bed + 200 * MIN },
      { stage: "deep", start: bed + 200 * MIN, end: bed + 290 * MIN },
      { stage: "awake", start: bed + 290 * MIN, end: bed + 320 * MIN },
      { stage: "rem", start: bed + 320 * MIN, end: wake },
    ],
  };
  const days = { "2026-06-01": night("2026-06-01", 456), "2026-06-02": { date: "2026-06-02", sleepSessions: [s] }, "2026-06-04": night("2026-06-04", 456) };
  const a = analyzeSleep(days, "UTC");
  near(a["2026-06-02"].efficiency, (450 / 480) * 100);
  assert.deepEqual(a["2026-06-02"].stageMinutes, { light: 200, deep: 90, awake: 30, rem: 160 });
  // Bed 23:00 vs 23:24 the night before (24 min), wake identical -> avg dev 12 -> 100 - 12/90*100.
  near(a["2026-06-02"].consistency, 100 - (12 / 90) * 100);
  assert.equal(a["2026-06-03"].hasData, false); // gap day still present
  assert.equal(a["2026-06-03"].performance, 0);
});

test("bedtime recommendation (Pulse: Zubettgeh-Empfehlung)", () => {
  const wake645 = Date.parse("2026-06-10T05:45:00Z"); // 06:45 in Lisbon (WEST, UTC+1)
  const r = bedtimeRecommendation(0, 3, [wake645, wake645, wake645], "Europe/Lisbon");
  near(r.projectedNeedMinutes, 456, 5);
  near(r.recommendedBedtimeMinutes, 1389, 3);
  assert.ok(bedtimeRecommendation(120, 16, [wake645], "Europe/Lisbon").projectedNeedMinutes > r.projectedNeedMinutes);
});

test("recovery: calibration without HRV (Pulse: Recovery-Kalibrierung)", () => {
  const hist = Array.from({ length: 10 }, (_, i) => ({ date: addDays("2026-06-01", i), restingHR: 54 + (i % 3) }));
  const r = computeRecovery({ date: "2026-06-11", restingHR: 55 }, hist, 85)!;
  assert.ok(r);
  assert.equal(r.calibrating, false);
  assert.equal(computeRecovery({ date: "2026-06-05", restingHR: 55 }, hist.slice(0, 3), 85)!.calibrating, true);
  assert.equal(computeRecovery({ date: "x" }, hist, 85), null);
});

test("recovery: hand-computed score, weights, penalties and zones", () => {
  const hist: DayRecord[] = Array.from({ length: 30 }, (_, i) => ({
    date: addDays("2026-11-01", i), hrvRmssd: i % 2 ? 60 : 50, restingHR: i % 2 ? 52 : 50, respiratoryRate: i % 2 ? 14.5 : 14, skinTemp: i % 2 ? 34.0 : 33.8,
  }));
  const today: DayRecord = { date: "2026-12-01", hrvRmssd: 55, restingHR: 51, respiratoryRate: 14.25, skinTemp: 33.9, spo2Min: 93 };
  const r = computeRecovery(today, hist, 80)!;
  const lnB = baseline(hist.map((d) => Math.log(d.hrvRmssd!)))!;
  const hrv = logistic(zScore(lnB, Math.log(55), 0.03) * 1.1);
  const rhr = logistic(-zScore(baseline(hist.map((d) => d.restingHR!))!, 51, 0.8) * 1.1);
  const expected = (0.4 * hrv + 0.25 * rhr + 0.25 * 0.8 + 0.1 * 0.85) * 100;
  near(r.baseScore, expected, 1e-9);
  assert.equal(r.score, Math.round(expected));
  assert.equal(r.penalties.length, 0);
  near(r.components.reduce((a, c) => a + c.weight, 0), 1);

  // Missing components are re-weighted: only HRV and RHR -> 0.4/0.65 and 0.25/0.65.
  const r2 = computeRecovery({ date: "x", hrvRmssd: 55, restingHR: 51 }, hist, null)!;
  near(r2.components.find((c) => c.key === "hrv")!.weight, 0.4 / 0.65);

  // Penalties: SpO2 min < 90 (-7) and skin temperature z > 1.8 (-5).
  const r3 = computeRecovery({ ...today, spo2Min: 88, skinTemp: 34.4 }, hist, 80)!;
  near(r3.baseScore, expected, 1e-9);
  assert.equal(r3.score, Math.round(expected - 12));
  assert.deepEqual(r3.penalties.map((p) => p.key), ["spo2", "skin_temp"]);

  // Breathing below baseline is never penalised.
  const low = computeRecovery({ ...today, respiratoryRate: 12 }, hist, 80)!;
  near(low.components.find((c) => c.key === "resp")!.score01, 0.85);

  assert.equal(recoveryZone(67), "green");
  assert.equal(recoveryZone(66), "yellow");
  assert.equal(recoveryZone(34), "yellow");
  assert.equal(recoveryZone(33), "red");
});

test("Pulse Age norms (Pulse: Alters-Normen)", () => {
  near(fitnessAge(48.0, "male"), 25, 1.0);
  near(fitnessAge(40.3, "male"), 45, 1.0);
  near(fitnessAge(30.9, "female"), 45, 1.0);
  assert.ok(fitnessAge(55, "male") < fitnessAge(35, "male"));
  const v = fitnessAge(65, "male");
  assert.ok(v >= 20 && v <= 25);
  near(hrvAge(46), 35, 1.5);
  assert.ok(hrvAge(60) < hrvAge(25));
  assert.ok(normVo2max(40, "male") > normVo2max(40, "female"));
});

test("Pulse Age engine (Pulse: Alters-Engine)", () => {
  const fit = computePulseAge({ chronoAge: 30, sex: "male", vo2maxValues: [52, 51, 53, 52, 54], rmssdValues: Array(10).fill(57), restingHRValues: Array(10).fill(51), sleepPerformances: [88, 90, 87, 91], stepsValues: [12000, 11500, 12500], validDayCount: 30 });
  assert.ok(fit.pulseAge! >= 15 && fit.pulseAge! <= 95 && fit.deltaYears! < 0 && !fit.vo2maxEstimated);
  const unfit = computePulseAge({ chronoAge: 30, sex: "male", vo2maxValues: Array(5).fill(30), rmssdValues: Array(10).fill(25), restingHRValues: Array(10).fill(72), sleepPerformances: [60, 63, 58], stepsValues: [3000, 2800, 3200], validDayCount: 30 });
  assert.ok(unfit.deltaYears! > 0 && fit.pulseAge! < unfit.pulseAge!);
  const early = computePulseAge({ chronoAge: 30, sex: "male", vo2maxValues: [50, 51, 52], rmssdValues: Array(8).fill(55), restingHRValues: Array(8).fill(52), sleepPerformances: [], stepsValues: [], validDayCount: 10 });
  assert.equal(early.pulseAge, null);
  assert.ok(early.calibrating);
  assert.equal(early.calibrationHave, 10);
  // Estimated path (Pulse default) — enabled explicitly here.
  const est = computePulseAge({ chronoAge: 40, sex: "male", vo2maxValues: [], rmssdValues: Array(10).fill(40), restingHRValues: Array(12).fill(58), observedMaxHR: 185, sleepPerformances: [80, 82], stepsValues: [9000, 8500], validDayCount: 30, allowEstimatedVo2max: true });
  assert.ok(est.vo2maxEstimated && est.vo2max !== null);
  assert.ok(!est.components.some((c) => c.key === "rhr") && est.components.some((c) => c.key === "fitness"));
  // This fork's default: no measured VO2max -> no Pulse Age.
  const none = computePulseAge({ chronoAge: 40, sex: "male", vo2maxValues: [], rmssdValues: Array(10).fill(40), restingHRValues: Array(12).fill(58), sleepPerformances: [], stepsValues: [], validDayCount: 30 });
  assert.equal(none.pulseAge, null);
  assert.equal(none.vo2max, null);
});

test("Plews traffic light and 7-day CV", () => {
  const end = "2026-12-01";
  const series: Record<string, number> = {};
  for (let i = 0; i < 60; i++) series[addDays(end, -i)] = i % 2 ? 55 : 65; // stable history
  const g = plewsTrafficLight(series, end);
  assert.equal(g.status, "green");
  assert.equal(g.n60, 60);
  assert.equal(g.n7, 7);
  const w7 = Array.from({ length: 7 }, (_, i) => Math.log(series[addDays(end, -i)]));
  const m7 = w7.reduce((a, b) => a + b) / 7;
  near(g.lnRmssd7dMean, m7);
  const sd7 = Math.sqrt(w7.reduce((a, v) => a + (v - m7) ** 2, 0) / 6);
  near(g.cv7dPct, (sd7 / m7) * 100);

  const down = { ...series };
  for (let i = 0; i < 7; i++) down[addDays(end, -i)] = 45; // suppressed week
  assert.equal(plewsTrafficLight(down, end).status, "red");
  const up = { ...series };
  for (let i = 0; i < 7; i++) up[addDays(end, -i)] = 80;
  assert.equal(plewsTrafficLight(up, end).status, "amber");

  const sparse: Record<string, number> = { [end]: 60, [addDays(end, -1)]: 61 };
  assert.equal(plewsTrafficLight(sparse, end).status, "calibrating");
});

test("determinism: same input -> identical output", () => {
  const days = demoDays("2026-12-01", 60);
  const keys = Object.keys(days).sort();
  const run = () => {
    const strain = Object.fromEntries(keys.map((k) => [k, dayStrain(days[k], days[k].restingHR ?? null, { age: 34 }).strain]));
    const sleep = analyzeSleep(days, "UTC", strain);
    const k = keys[keys.length - 1];
    return JSON.stringify({ strain, sleep, rec: computeRecovery(days[k], keys.slice(0, -1).map((x) => days[x]), sleep[k].performance) });
  };
  assert.equal(run(), run());
});

test("end-to-end on demo-style data (Pulse: Demo-Daten & Engines)", () => {
  const days = demoDays("2026-12-01", 120);
  const keys = Object.keys(days).sort();
  assert.equal(keys.length, 120);
  const strainByDay: Record<string, number> = {};
  for (const k of keys) strainByDay[k] = dayStrain(days[k], days[k].restingHR ?? null, { age: 30 }).strain;
  const strains = Object.values(strainByDay);
  assert.ok(strains.every((s) => s >= 0 && s <= 21));
  assert.ok(Math.max(...strains) > 10);
  const avg = strains.reduce((a, b) => a + b) / strains.length;
  assert.ok(avg > 3 && avg < 16, `avg strain ${avg}`);

  const sleep = analyzeSleep(days, "UTC", strainByDay);
  assert.equal(Object.keys(sleep).length, 120);
  for (const a of Object.values(sleep)) {
    assert.ok(a.needMinutes >= 300 && a.needMinutes <= 620);
    assert.ok(a.debtAfterMinutes >= 0 && a.debtAfterMinutes <= 300);
    assert.ok(a.performance >= 0 && a.performance <= 100);
    if (a.consistency !== null) assert.ok(a.consistency >= 0 && a.consistency <= 100);
    assert.ok(Object.keys(a.stageMinutes).length > 0);
  }

  const scores: number[] = [];
  for (const k of keys.slice(-60)) {
    const r = computeRecovery(days[k], keys.filter((x) => x < k).map((x) => days[x]), sleep[k].performance)!;
    assert.ok(r.score >= 1 && r.score <= 99 && r.zone === recoveryZone(r.score));
    near(r.components.reduce((a, c) => a + c.weight, 0), 1, 0.001);
    scores.push(r.score);
  }
  assert.ok(Math.max(...scores) - Math.min(...scores) >= 20, "recovery should spread realistically");

  const withWorkout = keys.slice(-28).find((k) => days[k].workouts?.length)!;
  const ws = workoutStrain(days[withWorkout].workouts![0], days[withWorkout].hrSamples!, days[withWorkout].restingHR ?? null, { age: 30 })!;
  assert.ok(ws > 0 && ws <= 21);

  const win = keys.slice(-30).map((k) => days[k]);
  const age = computePulseAge({
    chronoAge: 30, sex: "male", vo2maxValues: win.map((d) => d.vo2max!), rmssdValues: win.map((d) => d.hrvRmssd!),
    restingHRValues: win.map((d) => d.restingHR!), sleepPerformances: keys.slice(-30).map((k) => sleep[k].performance),
    stepsValues: win.map((d) => d.steps!), validDayCount: 30,
  });
  assert.ok(age.pulseAge! >= 15 && age.pulseAge! <= 45, `pulse age ${age.pulseAge}`);
});
