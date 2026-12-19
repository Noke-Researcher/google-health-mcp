// Nutrition and hydration from Google Health (e.g. logged in MacroFactor and
// passed on through Health Connect), summed per civil day from the individual
// logs. The API's roll-up value fields for nutrition are not documented, so
// the totals are computed here from the documented NutritionLog fields:
// energy.kcal, totalCarbohydrate, totalFat and nutrients[] {nutrient, quantity.grams};
// HydrationLog: amountConsumed.milliliters.

import { localParts } from "./scoring.ts";
import { ApiError, AuthError } from "../core/client.js";
import type { HealthClient } from "./data.ts";

export interface DayNutrition {
  kcal: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  sugar_g: number | null;
  sodium_mg: number | null;
  water_ml: number | null;
  logs: number;
}

export type NutritionStatus = "ok" | "no_logs" | "missing_permission" | "error";

export interface NutritionLoad {
  days: Record<string, DayNutrition>;
  status: NutritionStatus;
  error: string | null;
  authError: Error | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const grams = (q: any): number | null => num(q?.grams) ?? num(q);

function dayOf(interval: any, tz: string): string | null {
  const c = interval?.civilStartTime?.date ?? interval?.civilStartTime;
  if (c && c.year !== undefined) return `${c.year}-${String(c.month).padStart(2, "0")}-${String(c.day).padStart(2, "0")}`;
  const t = Date.parse(interval?.startTime);
  return Number.isFinite(t) ? localParts(t, tz).date : null;
}

const empty = (): DayNutrition => ({ kcal: null, protein_g: null, carbs_g: null, fat_g: null, fiber_g: null, sugar_g: null, sodium_mg: null, water_ml: null, logs: 0 });
const add = (a: number | null, b: number | null) => (b === null ? a : (a ?? 0) + b);

/** Sums one NutritionLog into a day. */
export function addNutritionLog(day: DayNutrition, v: any) {
  const byNutrient = (name: string) => {
    let total: number | null = null;
    for (const n of v?.nutrients ?? []) if (String(n?.nutrient).toUpperCase() === name) total = add(total, grams(n.quantity));
    return total;
  };
  day.kcal = add(day.kcal, num(v?.energy?.kcal));
  day.protein_g = add(day.protein_g, byNutrient("PROTEIN"));
  day.carbs_g = add(day.carbs_g, grams(v?.totalCarbohydrate) ?? byNutrient("CARBOHYDRATES"));
  day.fat_g = add(day.fat_g, grams(v?.totalFat));
  day.fiber_g = add(day.fiber_g, byNutrient("DIETARY_FIBER"));
  day.sugar_g = add(day.sugar_g, byNutrient("SUGAR"));
  const sodium = byNutrient("SODIUM");
  day.sodium_mg = add(day.sodium_mg, sodium === null ? null : sodium * 1000);
  day.logs += 1;
}

export async function loadNutrition(client: HealthClient, from: string, to: string, tz: string): Promise<NutritionLoad> {
  const days: Record<string, DayNutrition> = {};
  const get = (d: string) => (days[d] ||= empty());
  let status: NutritionStatus = "ok";
  let error: string | null = null;
  let authError: Error | null = null;
  const handle = (e: any) => {
    if (e instanceof AuthError) authError = e;
    if (e instanceof ApiError && e.status === 403) status = "missing_permission";
    else if (status !== "missing_permission") status = "error";
    error = e?.message || String(e);
  };
  await Promise.all([
    client.listPoints("nutrition-log", "session", from, to, { pageSize: 500, maxPages: 3 }).then(
      (pts) => {
        for (const p of pts) {
          const v = p?.nutritionLog ?? p;
          const d = dayOf(v?.interval, tz);
          if (d && d >= from && d <= to) addNutritionLog(get(d), v);
        }
      },
      handle,
    ),
    client.listPoints("hydration-log", "session", from, to, { pageSize: 500, maxPages: 3 }).then(
      (pts) => {
        for (const p of pts) {
          const v = p?.hydrationLog ?? p;
          const d = dayOf(v?.interval, tz);
          const ml = num(v?.amountConsumed?.milliliters);
          if (d && d >= from && d <= to && ml !== null) get(d).water_ml = add(get(d).water_ml, ml);
        }
      },
      handle,
    ),
  ]);
  if (status === "ok" && !Object.keys(days).length) status = "no_logs";
  return { days, status, error, authError };
}

const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

/** Rounded output for one day; null when nothing was logged. */
export function nutritionOut(n: DayNutrition | undefined) {
  if (!n) return null;
  return {
    kcal: n.kcal === null ? null : Math.round(n.kcal),
    protein_g: r1(n.protein_g),
    carbs_g: r1(n.carbs_g),
    fat_g: r1(n.fat_g),
    fiber_g: r1(n.fiber_g),
    sugar_g: r1(n.sugar_g),
    sodium_mg: n.sodium_mg === null ? null : Math.round(n.sodium_mg),
    water_ml: n.water_ml === null ? null : Math.round(n.water_ml),
    logs: n.logs,
  };
}

/** Means over the days that have a value (not over calendar days). */
export function nutritionAverages(list: (DayNutrition | undefined)[]) {
  const keys = ["kcal", "protein_g", "carbs_g", "fat_g", "fiber_g", "water_ml"] as const;
  const out: Record<string, number | null> = {};
  for (const k of keys) {
    const v = list.map((x) => x?.[k]).filter((x): x is number => typeof x === "number");
    out[k] = v.length ? r1(v.reduce((a, b) => a + b, 0) / v.length) : null;
  }
  return { ...out, days_logged: list.filter((x) => x && x.logs > 0).length };
}
