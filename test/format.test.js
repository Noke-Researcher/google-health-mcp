import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, daysBetween, resolveRange, localMidnightIso, civilToString, setTimeZone } from "../src/core/dates.js";
import { formatSleep, formatRollup, formatWorkout } from "../src/core/format.js";

// Upstream expectations are written for Warsaw; this fork's default is Lisbon.
setTimeZone("Europe/Warsaw");

test("date helpers", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(daysBetween("2026-03-01", "2026-03-08"), 7);
  assert.deepEqual(resolveRange("2026-12-01", "2026-12-07"), ["2026-12-01", "2026-12-07"]);
  assert.throws(() => resolveRange("2026-12-07", "2026-12-01"));
  assert.equal(localMidnightIso("2026-12-10"), "2026-12-10T00:00:00+01:00");
  assert.equal(localMidnightIso("2026-07-19"), "2026-07-19T00:00:00+02:00");
  assert.equal(civilToString({ year: 2026, month: 1, day: 5 }), "2026-01-05");
});

test("sleep formatting", () => {
  const r = formatSleep({
    dataPointName: "x",
    sleep: {
      interval: { startTime: "2026-12-09T22:30:00Z", endTime: "2026-12-10T06:00:00Z" },
      type: "STAGES",
      metadata: { mainSleep: true },
      summary: {
        minutesInSleepPeriod: "450", minutesAsleep: "405", minutesAwake: "45", minutesToFallAsleep: "10",
        stagesSummary: [
          { type: "DEEP", minutes: "70", count: "4" }, { type: "REM", minutes: "90", count: "5" },
          { type: "LIGHT", minutes: "245", count: "20" }, { type: "AWAKE", minutes: "45", count: "18" },
        ],
      },
    },
  });
  assert.equal(r.night_ending, "2026-12-10");
  assert.equal(r.start, "2026-12-09 23:30");
  assert.equal(r.asleep_h, 6.75);
  assert.equal(r.efficiency_pct, 90);
  assert.equal(r.stages_min.deep, 70);
  assert.equal(r.stages_pct.rem, 22);
  assert.equal(r.awakenings, 18);
});

test("rollup + workout formatting", () => {
  const r = formatRollup({ civilStartTime: { date: { year: 2026, month: 12, day: 9 } }, civilEndTime: {}, steps: { countSum: "10234" } });
  assert.deepEqual(r, { date: "2026-12-09", steps: { countSum: 10234 } });
  const w = formatWorkout({ exercise: { interval: { startTime: "2026-12-09T16:00:00Z", endTime: "2026-12-09T17:00:00Z" }, exerciseType: "RUNNING", displayName: "Run", activeDuration: "3540s",
    metricsSummary: { distanceMillimeters: 10012000, averageHeartRateBeatsPerMinute: "142", averagePaceSecondsPerMeter: 0.336 } } });
  assert.equal(w.active_min, 59);
  assert.equal(w.distance_km, 10.01);
  assert.equal(w.avg_hr_bpm, 142);
  assert.equal(w.avg_pace_min_per_km, 5.6);
});

test("parseTcxRoute summarises a GPS track", async () => {
  const { parseTcxRoute } = await import("../src/core/format.js");
  const tp = (t, la, lo, a, d) => `<Trackpoint><Time>${t}</Time><Position><LatitudeDegrees>${la}</LatitudeDegrees><LongitudeDegrees>${lo}</LongitudeDegrees></Position><AltitudeMeters>${a}</AltitudeMeters><DistanceMeters>${d}</DistanceMeters></Trackpoint>`;
  const r = parseTcxRoute(`<Track>${tp("2026-12-06T09:00:00Z", 54.5, 18.5, 10, 0)}${tp("2026-12-06T09:05:00Z", 54.51, 18.52, 25, 1000)}${tp("2026-12-06T09:10:00Z", 54.52, 18.53, 15, 2100)}</Track>`);
  assert.equal(r.points, 3);
  assert.equal(r.distance_km, 2.1);
  assert.equal(r.elevation_gain_m, 15);
  assert.deepEqual(r.bounds, { south: 54.5, west: 18.5, north: 54.52, east: 18.53 });
  assert.equal(parseTcxRoute("<Track></Track>").points, 0);
});
