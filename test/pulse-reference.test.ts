// Compares the TypeScript port with Pulse's original Swift engines, number by
// number, on Pulse's own demo dataset. The fixture is produced by the
// "pulse-reference" GitHub Actions workflow (tools/pulse-reference) and saved as
// test/fixtures/pulse-reference.json. Skipped when the fixture is absent.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { analyzeSleep, computePulseAge, computeRecovery, dayStrain, workoutStrain, type DayRecord } from "../src/pulse/scoring.ts";

const FIXTURE = new URL("./fixtures/pulse-reference.json", import.meta.url);
const has = existsSync(FIXTURE);

test("matches Pulse (Swift) on its demo data", { skip: !has && "fixture not generated yet" }, () => {
  const fx = JSON.parse(readFileSync(FIXTURE, "utf8"));
  const tz: string = fx.timeZone;
  const days: Record<string, DayRecord> = {};
  for (const [date, r] of Object.entries<any>(fx.inputs)) {
    days[date] = {
      date, hrvRmssd: r.hrvRmssd, restingHR: r.restingHR, respiratoryRate: r.respiratoryRate, spo2Avg: r.spo2Avg,
      spo2Min: r.spo2Min, skinTemp: r.bodyTemp, vo2max: r.vo2max, steps: r.steps,
      sleepSessions: r.sleepSessions, workouts: r.workouts,
      hrSamples: r.hrSamples.map(([t, bpm]: [number, number]) => ({ t, bpm })),
    };
  }
  const keys = Object.keys(days).sort();
  const close = (a: number | null, b: number | null, what: string, tol = 1e-6) => {
    if (a === null || b === null) return assert.equal(a, b, what);
    assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${what}: TS ${a} vs Swift ${b}`);
  };

  const strainByDay: Record<string, number> = {};
  for (const k of keys) {
    const s = dayStrain(days[k], days[k].restingHR ?? null, { age: 30 });
    const e = fx.expected.strain[k];
    close(s.strain, e.strain, `strain ${k}`);
    close(s.rawLoad, e.rawLoad, `rawLoad ${k}`);
    s.zoneMinutes.forEach((z, i) => close(z, e.zoneMinutes[i], `zone${i} ${k}`));
    close(s.avgHR, e.avgHR, `avgHR ${k}`);
    strainByDay[k] = s.strain;
  }

  const sleep = analyzeSleep(days, tz, strainByDay);
  for (const k of keys) {
    const a = sleep[k], e = fx.expected.sleep[k];
    for (const f of ["sleptMinutes", "napMinutes", "needMinutes", "performance", "debtAfterMinutes", "consistency", "efficiency"] as const) {
      close(a[f] as number | null, e[f], `sleep.${f} ${k}`);
    }
    for (const [stage, v] of Object.entries<number>(e.stageMinutes)) close((a.stageMinutes as any)[stage] ?? null, v, `stage ${stage} ${k}`);
  }

  let compared = 0;
  for (const [k, e] of Object.entries<any>(fx.expected.recovery)) {
    const r = computeRecovery(days[k], keys.filter((x) => x < k).map((x) => days[x]), sleep[k].performance)!;
    assert.equal(r.score, e.score, `recovery ${k}`);
    assert.equal(r.zone, e.zone);
    assert.equal(r.calibrating, e.calibrating);
    e.components.forEach((c: any, i: number) => {
      assert.equal(r.components[i].key, c.key);
      close(r.components[i].score01, c.score01, `component ${c.key} ${k}`);
      close(r.components[i].weight, c.weight, `weight ${c.key} ${k}`);
    });
    compared++;
  }
  assert.ok(compared >= 55, `only ${compared} recovery days compared`);

  for (const [k, e] of Object.entries<number>(fx.expected.workoutStrain)) {
    const w = days[k].workouts!.at(-1)!;
    close(workoutStrain(w, days[k].hrSamples!, days[k].restingHR ?? null, { age: 30 }), e, `workout ${k}`);
  }

  const win = keys.slice(-30).map((k) => days[k]);
  const age = computePulseAge({
    chronoAge: 30, sex: "male",
    vo2maxValues: win.map((d) => d.vo2max).filter((v): v is number => v != null),
    rmssdValues: win.map((d) => d.hrvRmssd).filter((v): v is number => v != null),
    restingHRValues: win.map((d) => d.restingHR).filter((v): v is number => v != null),
    sleepPerformances: keys.slice(-30).filter((k) => sleep[k].hasData).map((k) => sleep[k].performance),
    stepsValues: win.map((d) => d.steps).filter((v): v is number => v != null),
    validDayCount: win.filter((d) => d.hrvRmssd != null || d.restingHR != null).length,
    allowEstimatedVo2max: true,
  });
  close(age.pulseAge, fx.expected.age.pulseAge, "pulseAge");
  close(age.fitnessAge, fx.expected.age.fitnessAge, "fitnessAge");
});
