// Manual training log: validation, strain merge, load metrics, encrypted store,
// tools, and the effect on get_daily_report / get_trends.

import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  createTrainingStore, freeWearableSessions, isWalkLike, linkWearable, loadMetrics, loadTraining, localToMs, mergeTrainingStrain, normaliseSession, rpeZoneIndex, sessionMet, tonnage,
  type TrainingSession, type TrainingStore,
} from "../src/pulse/training.ts";
import { registerPulseTools } from "../src/pulse/tools.ts";
import { dailyReport, trends, type ReportContext } from "../src/pulse/report.ts";
import { addDays, dayRange, strainFromRaw, type StrainResult } from "../src/pulse/scoring.ts";

const TODAY = "2026-12-19";
const civ = (d: string) => ({ year: +d.slice(0, 4), month: +d.slice(5, 7), day: +d.slice(8, 10) });

const memStore = (initial: TrainingSession[] = []): TrainingStore & { data: TrainingSession[] } => {
  const st = { data: [...initial], async list() { return [...st.data]; }, async save(all: TrainingSession[]) { st.data = [...all]; } };
  return st;
};
const sess = (p: Partial<TrainingSession> & { date: string }): TrainingSession => ({
  id: `${p.date}-x${Math.random().toString(16).slice(2, 6)}`, start: "10:00", duration_min: 60, rpe: 8, type: "força", exercises: [], notes: null, ...p,
});

// Same shapes as test/report.test.ts, reduced to what strain and sleep need.
let EXERCISE: any[] = [];
const ex = (start: string, end: string, type: string, name: string, avg?: number) => ({ exercise: { interval: { startTime: start, endTime: end }, exerciseType: type, displayName: name, ...(avg ? { metricsSummary: { averageHeartRateBeatsPerMinute: String(avg) } } : {}) } });
function fakeClient() {
  const daily = (key: string, f: () => Record<string, unknown>, s: string, e: string) => dayRange(s, e).map((d) => ({ [key]: { date: civ(d), ...f() } }));
  return {
    async request() { return { birthDate: civ("1992-05-10"), sex: "MALE" }; },
    async listPoints(type: string, _k: string, s: string, e: string) {
      switch (type) {
        case "daily-heart-rate-variability": return daily("dailyHeartRateVariability", () => ({ averageHeartRateVariabilityMilliseconds: "60" }), s, e);
        case "daily-resting-heart-rate": return daily("dailyRestingHeartRate", () => ({ beatsPerMinute: 50 }), s, e);
        case "sleep":
          return dayRange(s, e).map((d) => ({ sleep: {
            interval: { startTime: `${addDays(d, -1)}T23:00:00Z`, endTime: `${d}T07:00:00Z` },
            stages: [{ type: "LIGHT", startTime: `${addDays(d, -1)}T23:00:00Z`, endTime: `${d}T07:00:00Z` }],
            summary: { minutesAsleep: "460", minutesAwake: "20" }, metadata: { mainSleep: true },
          } }));
        case "exercise": return EXERCISE;
        default: return [];
      }
    },
    async dailyRollUp(type: string, s: string, e: string) {
      if (type === "heart-rate") return dayRange(s, e).map((d) => ({ civilStartTime: { date: civ(d) }, heartRate: { beatsPerMinuteAvg: 70, beatsPerMinuteMax: 170 } }));
      return dayRange(s, e).map((d) => ({ civilStartTime: { date: civ(d) }, steps: { countSum: "9000" } }));
    },
    async rollUp(_t: string, start: string) {
      const t0 = Date.parse(start);
      // 65 bpm all day, 150 bpm 08:00-08:45 UTC (= Lisbon in December).
      return Array.from({ length: 1440 }, (_, m) => ({ startTime: new Date(t0 + m * 60_000).toISOString(), heartRate: { beatsPerMinuteAvg: m >= 480 && m < 525 ? 150 : 65 } }));
    },
  };
}
const ctx = (training: TrainingStore | null): ReportContext => ({ client: fakeClient() as any, env: {}, tz: "Europe/Lisbon", today: TODAY, cache: null, training });

test("normaliseSession: validates and rounds; rejects bad input in Portuguese", () => {
  const s = normaliseSession({ start_time: "18:30", duration_min: 65.4, session_rpe: 7.3, exercises: [{ name: " Agachamento ", sets: 5, reps: 5, load_kg: 100 }] }, TODAY, () => "abcd1234");
  assert.equal(s.id, `${TODAY}-abcd1234`);
  assert.equal(s.date, TODAY);
  assert.equal(s.duration_min, 65);
  assert.equal(s.rpe, 7.5);
  assert.equal(s.type, "força");
  assert.deepEqual(s.exercises, [{ name: "Agachamento", sets: 5, reps: 5, load_kg: 100, rir: null }]);
  assert.equal(tonnage(s), 2500);
  assert.throws(() => normaliseSession({ start_time: "25:00", duration_min: 60, session_rpe: 7 }, TODAY, () => "x"), /HH:MM/);
  assert.throws(() => normaliseSession({ start_time: "10:00", duration_min: 0, session_rpe: 7 }, TODAY, () => "x"), /duration_min/);
  assert.throws(() => normaliseSession({ start_time: "10:00", duration_min: 60, session_rpe: 11 }, TODAY, () => "x"), /session_rpe/);
  assert.throws(() => normaliseSession({ date: "2026-12-20", start_time: "10:00", duration_min: 60, session_rpe: 7 }, TODAY, () => "x"), /futuro/);
});

test("RPE to Pulse zone and METs (2024 Adult Compendium)", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(rpeZoneIndex), [null, 0, 0, 1, 1, 2, 2, 3, 3, 4, 5]);
  assert.deepEqual([3, 5, 6, 7, 10].map(sessionMet), [3.5, 5.0, 5.0, 6.0, 6.0]);
});

test("localToMs: Lisbon local time, winter and summer", () => {
  assert.equal(new Date(localToMs("2026-12-19", "10:00", "Europe/Lisbon")).toISOString(), "2026-12-19T10:00:00.000Z");
  assert.equal(new Date(localToMs("2026-07-01", "10:00", "Europe/Lisbon")).toISOString(), "2026-07-01T09:00:00.000Z");
});

test("strain merge: the larger of HR and RPE load counts inside the window, never both", () => {
  const t0 = Date.parse("2026-12-19T10:00:00Z");
  const base: StrainResult = { strain: strainFromRaw(100), rawLoad: 100, zoneMinutes: [0, 0, 0, 0, 0, 0], restMinutes: 0, trackedMinutes: 0, avgHR: null, peakHR: null, maxHR: 190, restingHRUsed: 50, method: "intraday_hr" };
  const low = Array.from({ length: 60 }, (_, m) => ({ t: t0 + m * 60_000, bpm: 70 }));
  const m1 = mergeTrainingStrain(base, low, [sess({ date: TODAY, start: "10:00", duration_min: 60, rpe: 8 })], "Europe/Lisbon");
  assert.equal(m1.details[0].used, "rpe");
  assert.equal(m1.details[0].rpe_raw, 300);
  assert.equal(m1.addedRaw, 300 - m1.details[0].hr_raw);
  assert.equal(m1.strain.rawLoad, 100 + m1.addedRaw);
  const high = Array.from({ length: 60 }, (_, m) => ({ t: t0 + m * 60_000, bpm: 175 }));
  const m2 = mergeTrainingStrain(base, high, [sess({ date: TODAY, start: "10:00", duration_min: 60, rpe: 3 })], "Europe/Lisbon");
  assert.equal(m2.details[0].used, "hr");
  assert.equal(m2.addedRaw, 0);
  assert.equal(m2.strain, base);
});

test("load metrics: 7:28 ACWR, monotony, calibration", () => {
  const sessions = dayRange(addDays(TODAY, -27), TODAY).filter((_, i) => i % 7 !== 6).map((d) => sess({ date: d, rpe: 7, duration_min: 60 }));
  const m = loadMetrics(sessions, TODAY);
  assert.equal(m.acute_7d_au, 6 * 420);
  assert.equal(m.chronic_28d_weekly_au, 6 * 420);
  assert.equal(m.acwr, 1);
  assert.equal(m.acwr_zone, "sweet_spot");
  assert.equal(m.sessions_7d, 6);
  assert.ok(m.monotony_7d! > 0);
  const young = loadMetrics([sess({ date: TODAY })], TODAY);
  assert.equal(young.acwr_zone, "calibrating");
  assert.equal(young.monotony_7d, 0.41);
});

test("encrypted store: round trip, unreadable with another key, off without the secret", async () => {
  const kv = new Map<string, string>();
  const fakeKv: any = { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v) };
  const a = createTrainingStore(fakeKv, "user-1", "a-very-long-secret-key-123")!;
  const one = sess({ date: TODAY, notes: "agachamento pesado" });
  await a.save([one]);
  assert.deepEqual(await a.list(), [one]);
  const stored = [...kv.values()][0];
  assert.ok(!stored.includes("agachamento"), "stored value must be encrypted");
  assert.ok(![...kv.keys()][0].includes("user-1"), "key must not contain the user id");
  const b = createTrainingStore(fakeKv, "user-1", "another-long-secret-key-456")!;
  const bad = await loadTraining(b);
  assert.equal(bad.status, "error");
  assert.equal(createTrainingStore(fakeKv, "user-1", undefined), null);
  assert.equal((await loadTraining(null)).status, "not_configured");
});

test("tools: log, replace, list and delete a session", async () => {
  const handlers: Record<string, (a: any) => Promise<any>> = {};
  const server = { registerTool: (name: string, _d: unknown, h: any) => { handlers[name] = h; } };
  const store = memStore();
  registerPulseTools(server, { z, makeContext: () => ctx(store) });
  const parse = (res: any) => JSON.parse(res.content[0].text);

  const created = parse(await handlers.log_training_session({ start_time: "18:00", duration_min: 70, session_rpe: 8, exercises: [{ name: "Supino", sets: 4, reps: 8, load_kg: 80 }] }));
  assert.equal(created.status, "ok");
  assert.equal(created.action, "created");
  assert.equal(created.session.srpe_load_au, 560);
  assert.equal(created.session.tonnage_kg, 2560);
  assert.equal(created.session.met, 6);
  const id = created.session.id;

  const replaced = parse(await handlers.log_training_session({ id, start_time: "18:00", duration_min: 60, session_rpe: 7 }));
  assert.equal(replaced.action, "replaced");
  assert.equal(store.data.length, 1);

  const listed = parse(await handlers.list_training_sessions({}));
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].srpe_load_au, 420);

  const bad = await handlers.log_training_session({ start_time: "nope", duration_min: 60, session_rpe: 7 });
  assert.equal(bad.isError, true);

  assert.equal(parse(await handlers.delete_training_session({ id })).status, "ok");
  assert.equal(parse(await handlers.delete_training_session({ id })).status, "not_found");
  assert.equal(store.data.length, 0);

  const off: Record<string, any> = {};
  registerPulseTools({ registerTool: (n: string, _d: unknown, h: any) => { off[n] = h; } }, { z, makeContext: () => ctx(null) });
  assert.equal(parse(await off.list_training_sessions({})).status, "not_configured");
  assert.equal((await off.log_training_session({ start_time: "10:00", duration_min: 60, session_rpe: 7 })).isError, true);
});

test("daily report: a logged session raises strain and tonight's sleep need; recovery unchanged", async () => {
  const plain: any = await dailyReport(ctx(memStore()));
  const withSession: any = await dailyReport(ctx(memStore([sess({ id: "s-gym-1", date: TODAY, start: "10:00", duration_min: 60, rpe: 8 })])));
  assert.equal(plain.training, null);
  assert.equal(plain.strain.training_adjusted, false);
  assert.equal(withSession.strain.value_hr_only, plain.strain.value);
  assert.ok(withSession.strain.value > plain.strain.value);
  assert.equal(withSession.strain.training_adjusted, true);
  assert.equal(withSession.training.sessions[0].strain_counted, "rpe");
  assert.equal(withSession.training.day.srpe_load_au, 480);
  assert.ok(withSession.sleep.tonight.need_min > plain.sleep.tonight.need_min);
  assert.deepEqual(withSession.recovery, plain.recovery);
  assert.equal(withSession.data_quality.training_status, "ok");

  // A session inside the high-HR window with a low RPE leaves strain as it was.
  const easy: any = await dailyReport(ctx(memStore([sess({ date: TODAY, start: "08:00", duration_min: 45, rpe: 3 })])));
  assert.equal(easy.strain.value, plain.strain.value);
  assert.equal(easy.training.sessions[0].strain_counted, "hr");
  assert.equal((await dailyReport(ctx(null)) as any).data_quality.training_status, "not_configured");
});

test("trends: training columns and the next day's sleep need", async () => {
  const yesterday = addDays(TODAY, -1);
  const tr: any = await trends(ctx(memStore([sess({ date: yesterday, duration_min: 90, rpe: 9 })])), 3);
  const plain: any = await trends(ctx(memStore()), 3);
  const row = tr.series.find((x: any) => x.date === yesterday);
  assert.equal(row.training_min, 90);
  assert.equal(row.srpe_load_au, 810);
  assert.ok(row.strain > row.strain_hr_only);
  const next = (t: any) => t.series.find((x: any) => x.date === TODAY).sleep_need_min;
  assert.ok(next(tr) > next(plain));
  assert.equal(tr.data_quality.days_with_training, 1);
  assert.equal(plain.series[0].training_min, null);
});

test("wearable link: one free session fills time and duration; walks are ignored; several must be chosen", () => {
  const tz = "Europe/Lisbon";
  const gym = { start: Date.parse(`${TODAY}T18:02:00Z`), end: Date.parse(`${TODAY}T18:57:00Z`), averageHR: 118, name: "Treino de força", type: "STRENGTH_TRAINING" };
  const walk = { start: Date.parse(`${TODAY}T11:00:00Z`), end: Date.parse(`${TODAY}T11:20:00Z`), averageHR: 95, name: "Walk", type: "WALKING" };
  assert.equal(isWalkLike(walk), true);
  assert.equal(isWalkLike(gym), false);
  const one = linkWearable({ session_rpe: 8 }, [walk, gym], [], tz, TODAY);
  assert.equal(one.input.start_time, "18:02");
  assert.equal(one.input.duration_min, 55);
  assert.deepEqual(one.link, { start_ms: gym.start, end_ms: gym.end, name: "Treino de força", avg_hr: 118 });
  // Explicit values win; an overlapping start time links too.
  const own = linkWearable({ start_time: "18:00", duration_min: 60, session_rpe: 8 }, [gym], [], tz, TODAY);
  assert.equal(own.input.duration_min, 60);
  assert.ok(own.link);
  assert.equal(linkWearable({ start_time: "09:00", duration_min: 60, session_rpe: 8 }, [gym], [], tz, TODAY).link, null);
  assert.throws(() => linkWearable({ session_rpe: 8 }, [walk], [], tz, TODAY), /Falta start_time/);
  const gym2 = { ...gym, start: Date.parse(`${TODAY}T07:00:00Z`), end: Date.parse(`${TODAY}T07:40:00Z`) };
  assert.throws(() => linkWearable({ session_rpe: 8 }, [gym, gym2], [], tz, TODAY), /07:00 .*18:02/);
  // A session already covered by a log is not free any more.
  const logged = [sess({ id: "s-1", date: TODAY, start: "18:00", duration_min: 60 })];
  assert.equal(freeWearableSessions([gym], logged, tz).length, 0);
  assert.equal(freeWearableSessions([gym], logged, tz, "s-1").length, 1);
});

test("tools: exercises logged later link to the Fitbit strength session; list shows what is still unlogged", async () => {
  // A real 0-minute accidental start/stop (seen 2026-12-22) must be ignored.
  EXERCISE = [ex(`${TODAY}T03:58:00Z`, `${TODAY}T03:58:20Z`, "STRENGTH_TRAINING", "Strength training", 67), ex(`${TODAY}T18:02:00Z`, `${TODAY}T18:57:00Z`, "STRENGTH_TRAINING", "Treino de força", 118), ex(`${TODAY}T11:00:00Z`, `${TODAY}T11:20:00Z`, "WALKING", "Walk")];
  try {
    const handlers: Record<string, (a: any) => Promise<any>> = {};
    const store = memStore();
    registerPulseTools({ registerTool: (n: string, _d: unknown, h: any) => { handlers[n] = h; } }, { z, makeContext: () => ctx(store) });
    const parse = (res: any) => JSON.parse(res.content[0].text);
    const before = parse(await handlers.list_training_sessions({}));
    assert.equal(before.unlogged_wearable_sessions.length, 1);
    assert.equal(before.unlogged_wearable_sessions[0].start, "18:02");
    assert.equal(before.unlogged_wearable_sessions[0].duration_min, 55);
    const saved = parse(await handlers.log_training_session({ session_rpe: 8, exercises: [{ name: "Agachamento", sets: 5, reps: 5, load_kg: 100 }] }));
    assert.equal(saved.status, "ok");
    assert.equal(saved.linked_wearable_session, true);
    assert.equal(saved.session.start, "18:02");
    assert.equal(saved.session.duration_min, 55);
    assert.equal(saved.session.srpe_load_au, 440);
    assert.deepEqual(saved.session.wearable, { start: "18:02", end: "18:57", duration_min: 55, name: "Treino de força", avg_hr: 118 });
    const after = parse(await handlers.list_training_sessions({}));
    assert.equal(after.unlogged_wearable_sessions.length, 0);
    // A second log with no time now has nothing to link to.
    assert.equal((await handlers.log_training_session({ session_rpe: 6 })).isError, true);
    // Report: the Fitbit workout points at the log; the walk does not.
    const rep: any = await dailyReport(ctx(store));
    const w = rep.strain.workouts.find((x: any) => x.start === "18:02");
    assert.equal(w.logged_session_id, saved.session.id);
    assert.equal(w.walk_like, false);
    assert.equal(rep.strain.workouts.find((x: any) => x.start === "11:00").walk_like, true);
    assert.equal(rep.training.sessions[0].wearable.start, "18:02");
  } finally {
    EXERCISE = [];
  }
});
