// get_daily_report / get_trends against a fake Google Health client.
// The payload shapes follow the Google Health API v4 reference; real-data checks
// confirm them (see data_quality.field_sources in live output).

import test from "node:test";
import assert from "node:assert/strict";
import { dailyReport, trends, type ReportContext } from "../src/pulse/report.ts";
import { addDays, dayRange } from "../src/pulse/scoring.ts";
import { ApiError, AuthError } from "../src/core/client.js";

const TODAY = "2026-12-19";
const civ = (d: string) => ({ year: +d.slice(0, 4), month: +d.slice(5, 7), day: +d.slice(8, 10) });

function fakeClient(opts: { authFail?: boolean; dailyMax?: number; profile?: Record<string, unknown>; nutrition?: "logs" | "forbidden" } = {}) {
  const calls: string[] = [];
  const daily = (key: string, f: (d: string, i: number) => Record<string, unknown>, start: string, end: string) =>
    dayRange(start, end).map((d, i) => ({ [key]: { date: civ(d), ...f(d, i) } }));
  return {
    calls,
    async request(path: string) {
      calls.push(path);
      if (opts.authFail) throw new AuthError("Google Health access expired or was revoked.");
      return opts.profile ?? { birthDate: civ("1992-05-10"), sex: "MALE" };
    },
    async listPoints(type: string, _k: string, s: string, e: string) {
      calls.push(`list:${type}`);
      if (opts.authFail) throw new AuthError("Google Health access expired or was revoked.");
      const wobble = (i: number) => (i % 3) - 1;
      switch (type) {
        case "daily-heart-rate-variability": return daily("dailyHeartRateVariability", (_, i) => ({ averageHeartRateVariabilityMilliseconds: String(60 + 4 * wobble(i)) }), s, e);
        case "daily-resting-heart-rate": return daily("dailyRestingHeartRate", (_, i) => ({ beatsPerMinute: 50 + wobble(i) }), s, e);
        case "daily-respiratory-rate": return daily("dailyRespiratoryRate", (_, i) => ({ breathsPerMinute: 14 + 0.2 * wobble(i) }), s, e);
        case "daily-oxygen-saturation": return daily("dailyOxygenSaturation", () => ({ averagePercentage: 96.5, lowerBoundPercentage: 93 }), s, e);
        case "daily-sleep-temperature-derivations": return daily("dailySleepTemperatureDerivations", (_, i) => ({ nightlyTemperatureCelsius: 34 + 0.1 * wobble(i) }), s, e);
        case "daily-vo2-max": return daily("dailyVo2Max", () => ({ vo2Max: 47.5 }), s, e);
        case "sleep":
          return dayRange(s, e).map((d) => ({
            sleep: {
              interval: { startTime: `${addDays(d, -1)}T23:00:00Z`, endTime: `${d}T07:00:00Z` },
              stages: [
                { type: "LIGHT", startTime: `${addDays(d, -1)}T23:00:00Z`, endTime: `${d}T01:00:00Z` },
                { type: "DEEP", startTime: `${d}T01:00:00Z`, endTime: `${d}T02:30:00Z` },
                { type: "AWAKE", startTime: `${d}T02:30:00Z`, endTime: `${d}T02:50:00Z` },
                { type: "REM", startTime: `${d}T02:50:00Z`, endTime: `${d}T07:00:00Z` },
              ],
              summary: { minutesAsleep: "460", minutesAwake: "20" },
              metadata: { mainSleep: true },
            },
          }));
        case "nutrition-log":
        case "hydration-log":
          if (opts.nutrition === "forbidden") throw new ApiError("Missing permission (403).", 403);
          if (opts.nutrition !== "logs") return [];
          // Shapes from developers.google.com/health/data-types/nutrition (NutritionLog / HydrationLog).
          if (type === "hydration-log")
            return [{ hydrationLog: { interval: { startTime: `${TODAY}T09:00:00Z`, endTime: `${TODAY}T09:01:00Z` }, amountConsumed: { milliliters: 500 } } }];
          return [
            { nutritionLog: { interval: { startTime: `${TODAY}T08:00:00Z`, endTime: `${TODAY}T08:10:00Z`, civilStartTime: { date: civ(TODAY) } }, mealType: "BREAKFAST",
              energy: { kcal: 600 }, totalCarbohydrate: { grams: 70 }, totalFat: { grams: 15 },
              nutrients: [{ nutrient: "PROTEIN", quantity: { grams: 40 } }, { nutrient: "DIETARY_FIBER", quantity: { grams: 8 } }, { nutrient: "SODIUM", quantity: { grams: 0.6 } }] } },
            { nutritionLog: { interval: { startTime: `${TODAY}T13:00:00Z`, endTime: `${TODAY}T13:20:00Z` }, mealType: "LUNCH",
              energy: { kcal: 800 }, totalCarbohydrate: { grams: 90 }, totalFat: { grams: 25 },
              nutrients: [{ nutrient: "PROTEIN", quantity: { grams: 55 } }] } },
          ];
        case "exercise":
          return [{ exercise: { interval: { startTime: `${TODAY}T08:00:00Z`, endTime: `${TODAY}T08:45:00Z` }, displayName: "Run", metricsSummary: { averageHeartRateBeatsPerMinute: "150" } } }];
        default: return [];
      }
    },
    async dailyRollUp(type: string, s: string, e: string) {
      calls.push(`dailyRollUp:${type}`);
      if (type === "heart-rate")
        return dayRange(s, e).map((d, i) => ({ civilStartTime: { date: civ(d) }, heartRate: { beatsPerMinuteAvg: 70, beatsPerMinuteMax: (opts.dailyMax ?? 172) - (i % 4) } }));
      return dayRange(s, e).map((d) => ({ civilStartTime: { date: civ(d) }, steps: { countSum: "9000" } }));
    },
    async rollUp(type: string, start: string) {
      calls.push(`rollUp:${type}`);
      const t0 = Date.parse(start);
      return Array.from({ length: 1440 }, (_, m) => ({
        startTime: new Date(t0 + m * 60_000).toISOString(),
        heartRate: { beatsPerMinuteAvg: m >= 480 && m < 525 ? 150 : 65, beatsPerMinuteMax: 160 },
      }));
    },
  };
}

const ctx = (client: any): ReportContext => ({ client, env: {}, tz: "Europe/Lisbon", today: TODAY, cache: null });

test("get_daily_report: full JSON with scores, raw values and quality", async () => {
  const rep: any = await dailyReport(ctx(fakeClient()));
  assert.equal(rep.status, "ok");
  assert.equal(rep.model_version, "pulse-port/1.0.0");
  assert.equal(rep.date, TODAY);
  assert.ok(rep.recovery.score >= 1 && rep.recovery.score <= 99);
  assert.equal(rep.recovery.calibrating, false);
  assert.deepEqual(rep.recovery.components.map((c: any) => c.key), ["hrv", "rhr", "sleep", "resp"]);
  assert.equal(rep.strain.method, "intraday_hr");
  // 34 years on 2026-12-19: HUNT 211 - 0.64 x 34 = 189.2 (observed 172 is lower, so the formula wins)
  assert.equal(rep.strain.hr_max_used, 189.2);
  assert.equal(rep.strain.hr_max_source, "hunt_formula");
  assert.equal(rep.strain.hr_max_observed_56d, 172);
  assert.equal(rep.strain.workouts.length, 1);
  assert.equal(rep.sleep.asleep_min, 460);
  assert.equal(rep.sleep.hypnogram.length, 4);
  assert.equal(rep.hrv.plews.status, "green");
  assert.equal(rep.pulse_age.chrono_age, 34);
  assert.ok(typeof rep.pulse_age.value === "number");
  assert.equal(rep.raw.steps, 9000);
  assert.equal(rep.raw.spo2_min_pct, 93);
  assert.equal(rep.data_quality.completeness, 1);
  assert.equal(rep.data_quality.field_sources.hrv, "daily-heart-rate-variability.averageHeartRateVariabilityMilliseconds");
  assert.equal(rep.data_quality.field_sources.heart_rate, "heart-rate:rollUp(60s).heartRate.beatsPerMinuteAvg");
  assert.equal(rep.data_quality.field_sources.steps, "steps:dailyRollUp.steps.countSum");
  assert.equal(rep.data_quality.field_sources.daily_max_hr, "heart-rate:dailyRollUp.heartRate.beatsPerMinuteMax");
});

test("HRmax: observed peak above the formula wins; Tanaka on request; secret overrides", async () => {
  const hi: any = await dailyReport(ctx(fakeClient({ dailyMax: 196 })));
  assert.equal(hi.strain.hr_max_used, 196);
  assert.equal(hi.strain.hr_max_source, "observed_daily_max_56d");
  const tanaka: any = await dailyReport({ ...ctx(fakeClient()), env: { HRMAX_FORMULA: "tanaka" } });
  assert.equal(tanaka.strain.hr_max_used, 184.2);
  const fixed: any = await dailyReport({ ...ctx(fakeClient({ dailyMax: 196 })), env: { MAX_HR: "191" } });
  assert.equal(fixed.strain.hr_max_used, 191);
  assert.equal(fixed.strain.hr_max_source, "worker_secret");
});

test("real profile shape: Google gives `age` (no birth date, no sex)", async () => {
  // Shape seen on a real account, 2026-12-19.
  const rep: any = await dailyReport(ctx(fakeClient({ profile: { name: "users/1/profile", age: 34, membershipStartDate: civ("2023-12-25") } })));
  assert.equal(rep.strain.hr_max_used, 189.2);
  assert.equal(rep.strain.hr_max_source, "hunt_formula");
  assert.equal(rep.pulse_age.chrono_age, 34);
  assert.equal(rep.data_quality.profile_sources.age, "google_profile.age");
  assert.equal(rep.data_quality.profile_sources.sex, "missing");
});

test("nutrition: summed per day from logs; hidden when empty; missing permission is not an error", async () => {
  const rep: any = await dailyReport(ctx(fakeClient({ nutrition: "logs" })));
  assert.deepEqual(rep.nutrition.day, { kcal: 1400, protein_g: 95, carbs_g: 160, fat_g: 40, fiber_g: 8, sugar_g: null, sodium_mg: 600, water_ml: 500, logs: 2 });
  assert.equal(rep.nutrition.mean_7d_logged_days.days_logged, 1);
  assert.equal(rep.data_quality.nutrition_status, "ok");

  const none: any = await dailyReport(ctx(fakeClient()));
  assert.equal(none.nutrition, null);
  assert.equal(none.data_quality.nutrition_status, "no_logs");

  const forbidden: any = await dailyReport(ctx(fakeClient({ nutrition: "forbidden" })));
  assert.equal(forbidden.status, "ok");
  assert.equal(forbidden.nutrition, null);
  assert.equal(forbidden.data_quality.nutrition_status, "missing_permission");

  const t: any = await trends(ctx(fakeClient({ nutrition: "logs" })), 7);
  assert.equal(t.series.at(-1).protein_g, 95);
  assert.equal(t.series.at(-2).kcal, null);
  assert.equal(t.averages.nutrition_logged_days.kcal, 1400);
  assert.equal(t.data_quality.days_with_nutrition, 1);
});

test("get_daily_report is deterministic", async () => {
  const a = JSON.stringify(await dailyReport(ctx(fakeClient()), "2026-12-10"));
  const b = JSON.stringify(await dailyReport(ctx(fakeClient()), "2026-12-10"));
  assert.equal(a, b);
});

test("subrequest budget: daily report stays well under 50", async () => {
  const c = fakeClient();
  await dailyReport(ctx(c));
  assert.ok(c.calls.length <= 15, `${c.calls.length} calls`);
  const t = fakeClient();
  await trends(ctx(t), 30);
  assert.ok(t.calls.length <= 30, `${t.calls.length} calls`);
});

test("get_trends: series, averages and fallback marking", async () => {
  const t: any = await trends(ctx(fakeClient()), 30);
  assert.equal(t.series.length, 30);
  assert.deepEqual(t.range, [addDays(TODAY, -29), TODAY]);
  assert.equal(t.data_quality.strain_from_minute_hr, 14);
  assert.equal(t.data_quality.strain_fallback_days.length, 16);
  assert.ok(t.series.every((x: any) => x.recovery !== null && x.plews_status));
  assert.ok(typeof t.averages.recovery === "number");
});

test("expired Google access -> reconnect_required (not an error)", async () => {
  const rep: any = await dailyReport(ctx(fakeClient({ authFail: true })));
  assert.equal(rep.status, "reconnect_required");
  assert.match(rep.message, /Desligar e depois Ligar/);
  const t: any = await trends(ctx(fakeClient({ authFail: true })), 7);
  assert.equal(t.status, "reconnect_required");
});

test("input validation", async () => {
  await assert.rejects(dailyReport(ctx(fakeClient()), "2026-13-99x"));
  await assert.rejects(dailyReport(ctx(fakeClient()), "2027-01-01"));
  await assert.rejects(trends(ctx(fakeClient()), 0));
  await assert.rejects(trends(ctx(fakeClient()), 91));
});
