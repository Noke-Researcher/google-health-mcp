// MCP tool definitions, shared by the local (stdio) and remote (Cloudflare) servers.
// Runtime-agnostic: no Node or Workers APIs, and zod is passed in by the caller.

import { resolveRange, today, addDays, localMidnightIso, localTime, getTimeZone } from "./dates.js";
import { assessReadiness, MIN_BASELINE_DAYS } from "./readiness.js";
import { clean, payload, formatSleep, formatRollup, formatWorkout, parseTcxRoute, dailyDate, num, round } from "./format.js";

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 1) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: e?.message || String(e) }] });

/**
 * @param server   McpServer instance (anything with registerTool(name, config, handler))
 * @param opts.client         createClient(...) result
 * @param opts.z              zod
 * @param opts.connectionInfo async () => extra fields for health_connection_status
 */
export function registerTools(server, { client, z, connectionInfo = async () => ({}), only = null }) {
  const TIME_ZONE = getTimeZone();
  const range = {
    start_date: z.string().optional().describe("First day, YYYY-MM-DD (inclusive). Default: 6 days before end_date."),
    end_date: z.string().optional().describe(`Last day, YYYY-MM-DD (inclusive). Default: today (${TIME_ZONE}).`),
  };

  function tool(name, description, shape, handler) {
    if (only && !only.includes(name)) return; // fork: register a chosen subset only
    server.registerTool(
      name,
      { description, inputSchema: z.object(shape), annotations: { readOnlyHint: true, openWorldHint: false } },
      async (args) => {
        try {
          return ok(await handler(args ?? {}));
        } catch (e) {
          return fail(e);
        }
      },
    );
  }

  // Runs fetchers independently so one missing metric does not hide the others.
  async function settle(entries) {
    const res = await Promise.allSettled(entries.map(([, fn]) => fn()));
    const out = {};
    entries.forEach(([k], i) => (out[k] = res[i].status === "fulfilled" ? res[i].value : { error: res[i].reason?.message }));
    return out;
  }

  // ---------- fetchers ----------

  async function sleepData(s, e, timeline = false) {
    const pts = await client.listPoints("sleep", "sleep", s, e, { pageSize: 25 });
    return pts.map((p) => formatSleep(p, { timeline })).sort((a, b) => (a.end < b.end ? -1 : 1));
  }

  async function hrvData(s, e) {
    const pts = await client.listPoints("daily-heart-rate-variability", "daily", s, e);
    return pts
      .map((p) => {
        const v = payload(p, "dailyHeartRateVariability");
        return {
          date: dailyDate(v),
          rmssd_ms: round(num(v.averageHeartRateVariabilityMilliseconds), 1),
          deep_sleep_rmssd_ms: round(num(v.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds), 1),
          non_rem_hr_bpm: num(v.nonRemHeartRateBeatsPerMinute),
          entropy: round(num(v.entropy), 2),
        };
      })
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  async function rhrData(s, e) {
    const pts = await client.listPoints("daily-resting-heart-rate", "daily", s, e);
    return pts
      .map((p) => {
        const v = payload(p, "dailyRestingHeartRate");
        return { date: dailyDate(v), resting_hr_bpm: num(v.beatsPerMinute), method: v.dailyRestingHeartRateMetadata?.calculationMethod };
      })
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  async function spo2Data(s, e) {
    const pts = await client.listPoints("daily-oxygen-saturation", "daily", s, e);
    return pts
      .map((p) => {
        const v = payload(p, "dailyOxygenSaturation");
        return {
          date: dailyDate(v),
          spo2_avg_pct: round(num(v.averagePercentage), 1),
          spo2_low_pct: round(num(v.lowerBoundPercentage), 1),
          spo2_high_pct: round(num(v.upperBoundPercentage), 1),
        };
      })
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  async function breathingData(s, e) {
    const pts = await client.listPoints("daily-respiratory-rate", "daily", s, e);
    return pts.map((p) => clean(payload(p, "dailyRespiratoryRate"))).sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  async function activityData(s, e) {
    const types = ["steps", "distance", "floors", "altitude", "active-zone-minutes", "active-minutes", "sedentary-period", "active-energy-burned", "total-calories"];
    const results = await settle(types.map((t) => [t, () => client.dailyRollUp(t, s, e)]));
    const byDay = {};
    for (const [type, rows] of Object.entries(results)) {
      if (!Array.isArray(rows)) {
        byDay._errors = { ...(byDay._errors || {}), [type]: rows.error };
        continue;
      }
      for (const r of rows.map(formatRollup)) {
        const { date, ...vals } = r;
        // Express any millimetre distance values in km.
        if (vals.distance && typeof vals.distance === "object") {
          vals.distance = Object.fromEntries(
            Object.entries(vals.distance).map(([k, v]) => (/millimeters/i.test(k) && typeof v === "number" ? [k.replace(/millimeters/i, "Km"), round(v / 1e6, 2)] : [k, v])),
          );
        }
        if (vals.altitude && typeof vals.altitude === "object") {
          vals.altitude = Object.fromEntries(
            Object.entries(vals.altitude).map(([k, v]) => (/millimeters/i.test(k) && typeof v === "number" ? [k.replace(/millimeters/i, "Meters"), round(v / 1000, 0)] : [k, v])),
          );
        }
        byDay[date] = { ...(byDay[date] || { date }), ...vals };
      }
    }
    const errors = byDay._errors;
    delete byDay._errors;
    return { days: Object.values(byDay).sort((a, b) => (a.date < b.date ? -1 : 1)), ...(errors ? { unavailable: errors } : {}) };
  }

  async function zoneData(s, e) {
    const pts = await client.listPoints("active-zone-minutes", "interval", s, e, { pageSize: 10000, maxPages: 50 });
    const days = {};
    for (const p of pts) {
      const v = payload(p, "activeZoneMinutes");
      const date = localTime(v.interval?.startTime)?.slice(0, 10);
      if (!date) continue;
      const zone = (v.heartRateZone || "unknown").toLowerCase();
      const d = (days[date] ||= { date, fat_burn_min: 0, cardio_min: 0, peak_min: 0, active_zone_minutes: 0 });
      const azm = num(v.activeZoneMinutes) || 0;
      d.active_zone_minutes += azm;
      if (zone === "fat_burn") d.fat_burn_min += 1;
      else if (zone === "cardio") d.cardio_min += 1;
      else if (zone === "peak") d.peak_min += 1;
    }
    return Object.values(days).sort((a, b) => (a.date < b.date ? -1 : 1));
  }


  const byDate = (a, b) => ((a.date || a.time || a.start || "") < (b.date || b.time || b.start || "") ? -1 : 1);
  const sampleAt = (v) => localTime(v?.sampleTime?.physicalTime);
  const strip = (v, keys) => Object.fromEntries(Object.entries(v || {}).filter(([k]) => !keys.includes(k)));

  async function bodyData(s, e) {
    const r = await settle([
      ["weight", () => client.listPoints("weight", "sample", s, e)],
      ["body_fat", () => client.listPoints("body-fat", "sample", s, e)],
      ["height", () => client.listPoints("height", "sample", "2000-01-01", e, { maxPages: 2 })],
    ]);
    const weight = Array.isArray(r.weight)
      ? r.weight.map((p) => { const v = payload(p, "weight"); return { time: sampleAt(v), weight_kg: round(num(v.weightGrams) / 1000, 2), notes: v.notes }; }).sort(byDate)
      : r.weight;
    const body_fat = Array.isArray(r.body_fat)
      ? r.body_fat.map((p) => { const v = payload(p, "bodyFat"); return { time: sampleAt(v), body_fat_pct: round(num(v.percentage), 1) }; }).sort(byDate)
      : r.body_fat;
    let height_cm;
    if (Array.isArray(r.height) && r.height.length) {
      const last = r.height.map((p) => payload(p, "height")).sort((a, b) => (sampleAt(a) < sampleAt(b) ? -1 : 1)).pop();
      height_cm = round(num(last.heightMillimeters) / 10, 1);
    }
    if (Array.isArray(weight) && height_cm) for (const w of weight) w.bmi = round(w.weight_kg / (height_cm / 100) ** 2, 1);
    return { weight, body_fat, height_cm: height_cm ?? (Array.isArray(r.height) ? null : r.height) };
  }

  async function temperatureData(s, e) {
    const r = await settle([
      ["nightly_skin_temperature", () => client.listPoints("daily-sleep-temperature-derivations", "daily", s, e)],
      ["core_body_temperature", () => client.listPoints("core-body-temperature", "sample", s, e)],
    ]);
    return {
      nightly_skin_temperature: Array.isArray(r.nightly_skin_temperature)
        ? r.nightly_skin_temperature.map((p) => { const v = payload(p, "dailySleepTemperatureDerivations"); return { date: dailyDate(v), ...clean(strip(v, ["date"])) }; }).sort(byDate)
        : r.nightly_skin_temperature,
      core_body_temperature: Array.isArray(r.core_body_temperature)
        ? r.core_body_temperature.map((p) => { const v = payload(p, "coreBodyTemperature"); return { time: sampleAt(v), celsius: round(num(v.temperatureCelsius), 2), location: v.measurementLocation }; }).sort(byDate)
        : r.core_body_temperature,
    };
  }

  async function nutritionData(s, e, meals) {
    const r = await settle([
      ["nutrition", () => client.dailyRollUp("nutrition-log", s, e)],
      ["hydration", () => client.dailyRollUp("hydration-log", s, e)],
      ...(meals ? [["meals", () => client.listPoints("nutrition-log", "session", s, e)]] : []),
    ]);
    const days = {};
    const unavailable = {};
    for (const k of ["nutrition", "hydration"]) {
      if (!Array.isArray(r[k])) { unavailable[k] = r[k]?.error; continue; }
      for (const row of r[k].map(formatRollup)) {
        const { date, ...vals } = row;
        days[date] = { ...(days[date] || { date }), ...vals };
      }
    }
    const out = { days: Object.values(days).sort(byDate) };
    if (meals) {
      out.meals = Array.isArray(r.meals)
        ? r.meals.map((p) => { const v = payload(p, "nutritionLog"); return { start: localTime(v.interval?.startTime), ...clean(strip(v, ["interval"])) }; }).sort(byDate)
        : r.meals;
    }
    if (Object.keys(unavailable).length) out.unavailable = unavailable;
    return out;
  }

  const DATA_TYPES = {
    // daily summaries
    "daily-heart-rate-variability": "daily", "daily-resting-heart-rate": "daily", "daily-heart-rate-zones": "daily",
    "daily-oxygen-saturation": "daily", "daily-respiratory-rate": "daily", "daily-vo2-max": "daily",
    "daily-sleep-temperature-derivations": "daily",
    // samples
    weight: "sample", "body-fat": "sample", height: "sample", "core-body-temperature": "sample", "blood-glucose": "sample",
    "heart-rate": "sample", "heart-rate-variability": "sample", "oxygen-saturation": "sample",
    "respiratory-rate-sleep-summary": "sample", "vo2-max": "sample", "run-vo2-max": "sample",
    // intervals
    steps: "interval", distance: "interval", floors: "interval", altitude: "interval", "active-energy-burned": "interval",
    "active-minutes": "interval", "activity-level": "interval", "sedentary-period": "interval", "swim-lengths-data": "interval",
    "active-zone-minutes": "interval", "time-in-heart-rate-zone": "interval",
    // sessions
    sleep: "sleep", exercise: "session", "nutrition-log": "session", "hydration-log": "session",
    electrocardiogram: "session", "irregular-rhythm-notification": "session", "mindfulness-session": "session",
  };

  // ---------- tools ----------

  tool(
    "health_daily_overview",
    "One-call recovery snapshot for a day: last night's sleep (duration, stages, efficiency), HRV, resting HR, SpO2, breathing rate, steps and Active Zone Minutes, plus a 7-day baseline for HRV and resting HR. Best first call for 'how did I sleep / am I recovered / should I train hard today'.",
    { date: z.string().optional().describe(`Day to summarise, YYYY-MM-DD. Default: today (${TIME_ZONE}).`) },
    async ({ date }) => {
      const [d] = resolveRange(date, date, { defaultDays: 1 });
      const base = addDays(d, -7);
      const r = await settle([
        ["sleep", () => sleepData(d, d)],
        ["hrv", () => hrvData(base, d)],
        ["rhr", () => rhrData(base, d)],
        ["spo2", () => spo2Data(d, d)],
        ["breathing", () => breathingData(d, d)],
        ["activity", () => activityData(d, d)],
      ]);
      const avg = (rows, k) => {
        const v = Array.isArray(rows) ? rows.filter((x) => x.date < d && typeof x[k] === "number").map((x) => x[k]) : [];
        return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length, 1) : undefined;
      };
      const pick = (rows) => (Array.isArray(rows) ? rows.find((x) => x.date === d) ?? null : rows);
      return {
        date: d,
        sleep: Array.isArray(r.sleep) ? r.sleep : r.sleep,
        hrv: pick(r.hrv),
        hrv_7d_avg_rmssd_ms: avg(r.hrv, "rmssd_ms"),
        resting_hr: pick(r.rhr),
        resting_hr_7d_avg_bpm: avg(r.rhr, "resting_hr_bpm"),
        spo2: Array.isArray(r.spo2) ? r.spo2[0] ?? null : r.spo2,
        breathing_rate: Array.isArray(r.breathing) ? r.breathing[0] ?? null : r.breathing,
        activity: r.activity?.days ? r.activity.days[0] ?? null : r.activity,
        note: "Sleep is assigned to the day you woke up. Null means no data synced for that day yet.",
      };
    },
  );

  tool(
    "health_readiness",
    "Training readiness for a day: compares today's HRV and resting heart rate with your own 28-day baseline and last night's sleep with your usual, then gives a verdict (hard_ok, easy, rest) with plain-language reasons. Use for 'should I train hard today / am I recovered'. Rule-based on your personal baselines, not medical advice; needs about a week of data to work.",
    { date: z.string().optional().describe(`Day to assess, YYYY-MM-DD. Default: today (${TIME_ZONE}).`) },
    async ({ date }) => {
      const [d] = resolveRange(date, date, { defaultDays: 1 });
      const r = await settle([
        ["hrv", () => hrvData(addDays(d, -28), d)],
        ["rhr", () => rhrData(addDays(d, -28), d)],
        ["sleep", () => sleepData(addDays(d, -14), d)],
      ]);
      const rows = (x) => (Array.isArray(x) ? x : []);
      const todayVal = (xs, k) => rows(xs).find((x) => x.date === d)?.[k] ?? null;
      const history = (xs, k) => rows(xs).filter((x) => x.date < d && typeof x[k] === "number").map((x) => x[k]);
      const mainSleep = rows(r.sleep).filter((n) => n.main_sleep !== false && typeof n.asleep_min === "number");
      const sleepDate = (n) => (n.end || "").slice(0, 10);
      const lastNight = mainSleep.filter((n) => sleepDate(n) === d).pop();
      const result = assessReadiness({
        hrv: todayVal(r.hrv, "rmssd_ms"),
        hrvHistory: history(r.hrv, "rmssd_ms"),
        rhr: todayVal(r.rhr, "resting_hr_bpm"),
        rhrHistory: history(r.rhr, "resting_hr_bpm"),
        sleepMin: lastNight?.asleep_min ?? null,
        sleepHistory: mainSleep.filter((n) => sleepDate(n) < d).map((n) => n.asleep_min),
      });
      const unavailable = Object.fromEntries(Object.entries(r).filter(([, v]) => !Array.isArray(v)).map(([k, v]) => [k, v?.error]));
      return {
        date: d,
        ...result,
        baseline: `HRV and resting HR: previous 28 days (at least ${MIN_BASELINE_DAYS} needed). Sleep: previous 14 nights.`,
        ...(Object.keys(unavailable).length ? { unavailable } : {}),
        note: "Based on your own trends, not medical advice. Feeling unwell beats any number: if you feel ill, rest.",
      };
    },
  );

  tool(
    "health_sleep",
    "Sleep sessions per night: bed/wake times, time asleep, awake time, efficiency, minutes and % in light/deep/REM, awakenings. Nights are dated by the morning you woke up. Set include_timeline for the minute-by-minute stage timeline (use for 1-3 nights only).",
    { ...range, include_timeline: z.boolean().optional().describe("Include stage-by-stage timeline. Default false.") },
    async ({ start_date, end_date, include_timeline }) => {
      const [s, e] = resolveRange(start_date, end_date);
      const nights = await sleepData(s, e, include_timeline);
      const main = nights.filter((n) => n.main_sleep !== false && typeof n.asleep_min === "number");
      const avg = (k) => (main.length ? round(main.reduce((a, n) => a + (n[k] || 0), 0) / main.length, 0) : undefined);
      return { range: [s, e], nights, averages_main_sleep: main.length ? { asleep_min: avg("asleep_min"), efficiency_pct: avg("efficiency_pct"), nights: main.length } : undefined };
    },
  );

  tool(
    "health_hrv",
    "Daily heart rate variability (RMSSD in ms, measured during sleep), deep-sleep RMSSD and non-REM heart rate. Higher than your own baseline usually means better recovery.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date);
      return { range: [s, e], days: await hrvData(s, e) };
    },
  );

  tool(
    "health_resting_heart_rate",
    "Daily resting heart rate (bpm). A rise of 3+ bpm above your normal can signal fatigue, illness or poor recovery.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date);
      return { range: [s, e], days: await rhrData(s, e) };
    },
  );

  tool(
    "health_spo2_and_breathing",
    "Nightly blood oxygen (SpO2 average/low/high %) and breathing rate (breaths per minute during sleep).",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date);
      return { range: [s, e], ...(await settle([["spo2", () => spo2Data(s, e)], ["breathing_rate", () => breathingData(s, e)]])) };
    },
  );

  tool(
    "health_activity",
    "Daily activity totals: steps, distance (km), floors, elevation gain (m), Active Zone Minutes, active minutes by intensity, sedentary time, active and total calories. Use for questions about how active someone was, step goals or calorie burn over days or weeks (default last 7 days, up to 90). For individual workouts use health_workouts; for minutes per heart-rate zone use health_heart_rate_zones.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { maxDays: 90 });
      return { range: [s, e], ...(await activityData(s, e)) };
    },
  );

  tool(
    "health_heart_rate_zones",
    "Minutes per day in Fitbit heart-rate zones (fat burn, cardio, peak) and total Active Zone Minutes (cardio/peak count double). Use to judge training intensity or weekly Active Zone Minutes goals (default last 7 days, up to 31). For heart rate within a single day use health_heart_rate_intraday.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { maxDays: 31 });
      return { range: [s, e], days: await zoneData(s, e) };
    },
  );

  tool(
    "health_heart_rate_intraday",
    "Heart rate through one day in fixed windows (avg/min/max per window). Useful to look at a workout, a stressful day or night-time HR.",
    {
      date: z.string().optional().describe("Day, YYYY-MM-DD. Default: today."),
      window_minutes: z.number().int().min(1).max(240).optional().describe("Window size in minutes. Default 15."),
    },
    async ({ date, window_minutes = 15 }) => {
      const [d] = resolveRange(date, date, { defaultDays: 1 });
      const rows = await client.rollUp("heart-rate", localMidnightIso(d), localMidnightIso(addDays(d, 1)), window_minutes * 60);
      return { date: d, window_minutes, points: rows.map(formatRollup).filter((r) => Object.keys(r).length > 1).sort((a, b) => (a.date < b.date ? -1 : 1)) };
    },
  );

  tool(
    "health_workouts",
    "Workouts / exercise sessions recorded by Fitbit: type, duration, distance, average HR, calories, pace, time in HR zones, cadence, and whether GPS was recorded (see health_workout_route).",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 14 });
      const pts = await client.listPoints("exercise", "session", s, e, { pageSize: 25 });
      return { range: [s, e], workouts: pts.map(formatWorkout).sort((a, b) => (a.start < b.start ? -1 : 1)) };
    },
  );

  tool(
    "health_vo2max",
    "Cardio fitness (estimated VO2 max, ml/kg/min): daily score with fitness level, individual VO2 max readings and per-run VO2 max where the device records them. Use to track aerobic fitness trends over weeks (default last 30 days); it changes slowly, so compare across weeks rather than days.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 30 });
      const r = await settle([
        ["daily", () => client.listPoints("daily-vo2-max", "daily", s, e)],
        ["readings", () => client.listPoints("vo2-max", "sample", s, e)],
        ["runs", () => client.listPoints("run-vo2-max", "sample", s, e)],
      ]);
      return {
        range: [s, e],
        days: Array.isArray(r.daily)
          ? r.daily.map((p) => { const v = payload(p, "dailyVo2Max"); return { date: dailyDate(v), vo2max: round(num(v.vo2Max), 1), level: v.cardioFitnessLevel, estimated: v.estimated }; }).sort(byDate)
          : r.daily,
        readings: Array.isArray(r.readings)
          ? r.readings.map((p) => { const v = payload(p, "vo2Max"); return { time: sampleAt(v), vo2max: round(num(v.vo2Max), 1), method: v.measurementMethod }; }).sort(byDate)
          : r.readings,
        runs: Array.isArray(r.runs) ? r.runs.map((p) => { const v = payload(p, "runVo2Max"); return { time: sampleAt(v), ...clean(strip(v, ["sampleTime"])) }; }).sort(byDate) : r.runs,
      };
    },
  );

  tool(
    "health_workout_route",
    "GPS route of a workout recorded with GPS (run, ride, walk, open-water swim): start and end point, distance, elevation gain, map bounds and a thinned list of track points (lat/lon/altitude). By default the most recent GPS workout in the range; pass start_time to pick one from health_workouts.",
    {
      ...range,
      start_time: z.string().optional().describe("Workout start as shown by health_workouts, e.g. '2026-12-06 10:15'. Default: latest GPS workout in range."),
      max_points: z.number().int().min(10).max(1000).optional().describe("Track points returned. Default 150."),
    },
    async ({ start_date, end_date, start_time, max_points = 150 }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 14 });
      const pts = await client.listPoints("exercise", "session", s, e, { pageSize: 25 });
      const withGps = pts.map((p) => ({ p, w: formatWorkout(p) })).filter(({ p }) => (p.exercise ?? p).exerciseMetadata?.hasGps).sort((a, b) => (a.w.start < b.w.start ? -1 : 1));
      if (!withGps.length) return { range: [s, e], route: null, note: "No workouts with GPS in this range." };
      const pick = start_time ? withGps.find(({ w }) => w.start?.startsWith(start_time.trim())) : withGps[withGps.length - 1];
      if (!pick) return { range: [s, e], route: null, gps_workouts: withGps.map(({ w }) => ({ start: w.start, type: w.type })), note: "No GPS workout starts at that time. Pick one of gps_workouts." };
      const xml = await client.exportTcx(pick.p.name);
      return { workout: { start: pick.w.start, type: pick.w.type, name: pick.w.name, active_min: pick.w.active_min }, route: parseTcxRoute(xml, max_points) };
    },
  );

  tool(
    "health_body",
    "Body measurements: weight (kg), body fat (%), height and BMI. Comes from smart scales or values logged in the Fitbit / Google Health app.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 90, maxDays: 730 });
      return { range: [s, e], ...(await bodyData(s, e)) };
    },
  );

  tool(
    "health_temperature",
    "Nightly skin temperature measured during sleep (variation from your personal baseline, in °C) and any logged core body temperature readings. Use when checking for early signs of illness or poor recovery (default last 14 days). A sustained rise can come with illness, alcohol, heat or the menstrual cycle; one warm night alone means little.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 14 });
      return { range: [s, e], ...(await temperatureData(s, e)) };
    },
  );

  tool(
    "health_nutrition_and_hydration",
    "Food and water logged in the Fitbit / Google Health app (or synced from apps connected to it): daily calories, macros and water intake. Set include_meals for individual meals.",
    { ...range, include_meals: z.boolean().optional().describe("List each logged meal. Default false.") },
    async ({ start_date, end_date, include_meals }) => {
      const [s, e] = resolveRange(start_date, end_date, { maxDays: 90 });
      return { range: [s, e], ...(await nutritionData(s, e, include_meals)) };
    },
  );

  tool(
    "health_blood_glucose",
    "Blood glucose readings (mg/dL and mmol/L) with meal timing and source, if logged in the Google Health app or synced from a glucose meter. Use for questions about glucose levels or how they relate to meals (default last 14 days). Returns an empty list if nothing was logged; values are as recorded, not medical advice.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 14 });
      const pts = await client.listPoints("blood-glucose", "sample", s, e);
      return {
        range: [s, e],
        readings: pts.map((p) => {
          const v = payload(p, "bloodGlucose");
          const mg = num(v.bloodGlucoseMilligramsPerDeciliter);
          return { time: sampleAt(v), mg_dl: round(mg, 0), mmol_l: round(mg / 18.016, 1), meal: v.mealType, timing: v.measurementTiming, source: v.measurementSource, specimen: v.specimen, notes: v.notes };
        }).sort(byDate),
      };
    },
  );

  tool(
    "health_heart_rhythm",
    "ECG recordings taken with the Fitbit ECG app (result classification such as normal sinus rhythm or atrial fibrillation, average heart rate) and irregular heart rhythm notifications. Shows what the device reported; it is not a diagnosis.",
    { ...range },
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 90, maxDays: 730 });
      const r = await settle([
        ["ecg", () => client.listPoints("electrocardiogram", "session", s, e)],
        ["irregular_rhythm_notifications", () => client.listPoints("irregular-rhythm-notification", "session", s, e)],
      ]);
      return {
        range: [s, e],
        ecg: Array.isArray(r.ecg)
          ? r.ecg.map((p) => { const v = payload(p, "electrocardiogram"); return { start: localTime(v.interval?.startTime), result: v.resultClassification, avg_hr_bpm: num(v.beatsPerMinuteAvg), lead: v.leadNumber, device: clean(v.medicalDeviceInfo) }; }).sort(byDate)
          : r.ecg,
        irregular_rhythm_notifications: Array.isArray(r.irregular_rhythm_notifications)
          ? r.irregular_rhythm_notifications.map((p) => { const v = payload(p, "irregularRhythmNotification"); return { start: localTime(v.interval?.startTime), end: localTime(v.interval?.endTime), alert_windows: clean(v.alertWindows) }; }).sort(byDate)
          : r.irregular_rhythm_notifications,
        note: "Device-reported results only. Not medical advice; talk to a doctor about any rhythm finding.",
      };
    },
  );

  tool(
    "health_mindfulness",
    "Mindfulness and meditation sessions logged in the Fitbit / Google Health app (type, duration and, where available, heart rate during the session). Use for questions about meditation habits or relaxation sessions (default last 30 days). Returns an empty list if none were logged.",
    range,
    async ({ start_date, end_date }) => {
      const [s, e] = resolveRange(start_date, end_date, { defaultDays: 30 });
      const pts = await client.listPoints("mindfulness-session", "session", s, e);
      return {
        range: [s, e],
        sessions: pts.map((p) => { const v = payload(p, "mindfulnessSession"); return { start: localTime(v.interval?.startTime), end: localTime(v.interval?.endTime), ...clean(strip(v, ["interval"])) }; }).sort(byDate),
      };
    },
  );

  tool(
    "health_raw_data",
    "Advanced: raw data points of any Google Health data type, for questions the other tools do not cover (e.g. floors per hour, sedentary periods, swim lengths, SpO2 samples, time in heart-rate zones). Returns cleaned records, newest last.",
    {
      data_type: z.enum(Object.keys(DATA_TYPES)).describe("Google Health data type."),
      ...range,
      limit: z.number().int().min(1).max(500).optional().describe("Max records returned (latest kept). Default 100."),
    },
    async ({ data_type, start_date, end_date, limit = 100 }) => {
      const [s, e] = resolveRange(start_date, end_date, { maxDays: 90 });
      const pts = await client.listPoints(data_type, DATA_TYPES[data_type], s, e, { maxPages: 5 });
      const rows = pts.map((p) => {
        const v = payload(p, data_type.replace(/-([a-z])/g, (_, c) => c.toUpperCase()));
        return clean(strip(v, ["waveformSamples"]));
      });
      return { data_type, range: [s, e], total: rows.length, records: rows.slice(-limit) };
    },
  );

  tool(
    "health_connection_status",
    "Checks the Fitbit / Google Health connection (signed in, token works). Use when data looks missing or a tool reports an auth error.",
    {},
    async () => {
      const [identity] = await Promise.allSettled([client.getIdentity()]);
      return {
        connected: identity.status === "fulfilled",
        ...(identity.status === "rejected" ? { error: identity.reason?.message } : {}),
        today: today(),
        time_zone: TIME_ZONE,
        ...(await connectionInfo()),
      };
    },
  );

  // ---------- prompts (ready-made check-ins shown in the client's prompt menu) ----------

  if (typeof server.registerPrompt === "function") {
    const prompt = (name, title, description, text) =>
      server.registerPrompt(name, { title, description }, () => ({ messages: [{ role: "user", content: { type: "text", text } }] }));

    prompt(
      "daily_check_in",
      "Daily check-in",
      "Morning readiness check: recovery, sleep and a training call for today.",
      "Do my daily health check-in with Google Health. Call health_readiness for today and health_sleep for last night. In 5 lines or fewer: the verdict (train hard, easy or rest) and why, my sleep last night (duration, bedtime, deep and REM), and one concrete thing to do today. Compare with my own baselines, not population norms. Do not give medical advice.",
    );

    prompt(
      "weekly_review",
      "Weekly review",
      "Review of the last 7 days: sleep, recovery, activity and workouts, with trends and one focus for next week.",
      "Do my weekly health review with Google Health for the last 7 days. Use health_sleep, health_hrv, health_resting_heart_rate, health_activity and health_workouts (and health_readiness for today). Cover: average sleep and bedtime consistency, HRV and resting heart rate trend against my baseline, steps and Active Zone Minutes, workouts done. Point out the best and worst day, any pattern (for example late bedtimes before low-HRV mornings), and end with one specific focus for next week. Keep it short and concrete, with numbers. Do not give medical advice.",
    );
  }
}
