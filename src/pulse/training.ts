// Manual training log: sessions the wearable does not detect (strength training
// in a gym). Each session has a local start time, a duration and a session RPE
// (CR-10, Foster et al. 2001), optionally with exercises (sets x reps x kg).
//
// Storage: one AES-GCM encrypted KV value per user. The key is derived from the
// Worker secret DATA_ENCRYPTION_KEY (not from the Google grant), so the log
// survives reconnecting the connector. Without that secret the log is off.
//
// How a session enters the Pulse model (CHANGE, addition to the port):
//   strain: inside the session's time window the day keeps the larger of the
//           heart-rate load (Karvonen zones) and an RPE-equivalent load
//           (minutes x the Pulse zone weight that the RPE maps to), so the
//           same minutes are never counted twice. The rest of the day is untouched.
//   sleep need: follows automatically, because the next night's need uses the
//           day's strain.
//   recovery: unchanged on purpose. It measures the body's response (HRV,
//           resting HR, sleep, breathing) on the next morning.
// Plus training-load metrics that do not touch the Pulse scores: session-RPE
// load, rolling 7:28 acute:chronic ratio, Foster monotony and strain, tonnage,
// and METs from the 2024 Adult Compendium (codes 02054 3.5, 02052 5.0, 02050 6.0).

import { STRAIN_ZONE_WEIGHTS, accumulate, addDays, dayRange, localParts, strainFromRaw, type HRSample, type StrainResult, type Workout } from "./scoring.ts";

export interface Exercise {
  name: string;
  sets: number | null;
  reps: number | null;
  load_kg: number | null;
  rir: number | null;
}

export interface TrainingSession {
  id: string;
  date: string;
  start: string;
  duration_min: number;
  rpe: number;
  type: string;
  exercises: Exercise[];
  notes: string | null;
  /** Exercise session recorded by the wearable that this log belongs to (exact time window). */
  wearable?: WearableLink | null;
}

export interface WearableLink {
  start_ms: number;
  end_ms: number;
  name: string | null;
  avg_hr: number | null;
}

export interface TrainingStore {
  list(): Promise<TrainingSession[]>;
  save(all: TrainingSession[]): Promise<void>;
}

export type TrainingStatus = "ok" | "not_configured" | "error";
export interface TrainingLoad {
  status: TrainingStatus;
  sessions: TrainingSession[];
  error?: string;
}

export const MAX_SESSIONS = 3000;
const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------------------------------------------------------------- storage

async function sha256Hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function b64(u: Uint8Array) {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function createTrainingStore(kv: KVNamespace | undefined, userId: string, secret: string | undefined): TrainingStore | null {
  if (!kv || !userId || !secret || secret.length < 16) return null;
  const keyP = (async () => {
    const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: enc.encode("pulse-health-mcp/training/v1"), info: enc.encode(userId) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  })();
  const nameP = sha256Hex(`training|${userId}`).then((h) => `training:${h}`);
  return {
    async list() {
      const stored = await kv.get(await nameP);
      if (!stored) return [];
      const [iv, ct] = stored.split(".").map(unb64);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await keyP, ct).catch(() => null);
      if (!plain) throw new Error("O registo de treinos não pôde ser lido (a chave DATA_ENCRYPTION_KEY mudou?).");
      const data = JSON.parse(dec.decode(plain));
      return Array.isArray(data?.sessions) ? data.sessions : [];
    },
    async save(all) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const body = enc.encode(JSON.stringify({ v: 1, sessions: all }));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyP, body));
      await kv.put(await nameP, `${b64(iv)}.${b64(ct)}`);
    },
  };
}

/** Never throws: the reports keep working when the log is off or unreadable. */
export async function loadTraining(store: TrainingStore | null | undefined): Promise<TrainingLoad> {
  if (!store) return { status: "not_configured", sessions: [] };
  try {
    return { status: "ok", sessions: sortSessions(await store.list()) };
  } catch (e: any) {
    return { status: "error", sessions: [], error: e?.message || String(e) };
  }
}

export const sortSessions = (s: TrainingSession[]) => [...s].sort((a, b) => (a.date + a.start + a.id < b.date + b.start + b.id ? -1 : 1));

// ---------------------------------------------------------------- input

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const num = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null;

export interface SessionInput {
  id?: string;
  date?: string;
  start_time?: string;
  duration_min?: number;
  session_rpe: number;
  type?: string;
  exercises?: { name: string; sets?: number; reps?: number; load_kg?: number; rir?: number }[];
  notes?: string;
}

/** Validates and normalises one session; throws a Portuguese message on bad input. */
export function normaliseSession(input: SessionInput, today: string, newId: () => string, wearable: WearableLink | null = null): TrainingSession {
  const date = input.date || today;
  if (!DATE_RE.test(date)) throw new Error("date tem de ser YYYY-MM-DD.");
  if (date > today) throw new Error("date não pode ser no futuro.");
  if (!HM_RE.test(String(input.start_time ?? ""))) throw new Error("start_time tem de ser HH:MM (hora local de início).");
  const dur = num(input.duration_min, 1, 300);
  if (dur === null) throw new Error("duration_min tem de ser entre 1 e 300 minutos.");
  const rpe = num(input.session_rpe, 0, 10);
  if (rpe === null) throw new Error("session_rpe tem de ser entre 0 e 10 (escala CR-10).");
  const exercises = (input.exercises ?? []).slice(0, 40).map((e) => {
    const name = String(e?.name ?? "").trim().slice(0, 80);
    if (!name) throw new Error("Cada exercício precisa de nome.");
    return {
      name,
      sets: num(e.sets, 1, 50),
      reps: num(e.reps, 1, 200),
      load_kg: num(e.load_kg, 0, 1000),
      rir: num(e.rir, 0, 10),
    };
  });
  const id = input.id && /^[\w-]{4,40}$/.test(input.id) ? input.id : `${date}-${newId()}`;
  return {
    id,
    date,
    start: input.start_time,
    duration_min: Math.round(dur),
    rpe: Math.round(rpe * 2) / 2,
    type: String(input.type ?? "força").trim().slice(0, 40) || "força",
    exercises,
    notes: input.notes ? String(input.notes).trim().slice(0, 500) || null : null,
    wearable,
  };
}

// ---------------------------------------------------------------- wearable sessions

/** Walking sessions are never treated as training (phone or watch auto-detection while moving around). */
export const isWalkLike = (w: Pick<Workout, "name" | "type">) => /walk/i.test(String(w.type ?? "")) || /^walk/i.test(String(w.name ?? ""));
const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 && b0 < a1;

/** Time window of a logged session: the linked wearable session when there is one. */
export function sessionWindow(s: TrainingSession, tz: string): [number, number] {
  if (s.wearable) return [s.wearable.start_ms, s.wearable.end_ms];
  const t0 = localToMs(s.date, s.start, tz);
  return [t0, t0 + s.duration_min * 60_000];
}

/** Shorter wearable sessions are taken as accidental start/stop and never linked. */
export const MIN_WEARABLE_MINUTES = 5;

/** Wearable sessions (not walks, at least 5 min) of a day that no other logged session is linked to or overlaps. */
export function freeWearableSessions(workouts: Workout[], logged: TrainingSession[], tz: string, exceptId?: string): Workout[] {
  const others = logged.filter((s) => s.id !== exceptId);
  return workouts
    .filter((w) => !isWalkLike(w) && w.end - w.start >= MIN_WEARABLE_MINUTES * 60_000)
    .filter((w) => !others.some((s) => { const [a, b] = sessionWindow(s, tz); return overlaps(a, b, w.start, w.end); }))
    .sort((a, b) => a.start - b.start);
}

const hm = (ms: number, tz: string) => localParts(ms, tz).hm;
export const wearableOut = (w: Workout, tz: string) => ({
  start: hm(w.start, tz), end: hm(w.end, tz), duration_min: Math.round((w.end - w.start) / 60_000), name: w.name ?? null, type: w.type ?? null,
  avg_hr: typeof w.averageHR === "number" ? Math.round(w.averageHR) : null,
});

/**
 * Fills start/duration from a wearable session and links it. With start_time:
 * links the free session that overlaps it. Without: links the only free session
 * of the day; zero or several is an error that lists the choices.
 */
export function linkWearable(input: SessionInput, workouts: Workout[], logged: TrainingSession[], tz: string, date: string): { input: SessionInput; link: WearableLink | null } {
  const free = freeWearableSessions(workouts, logged, tz, input.id);
  const toLink = (w: Workout): WearableLink => ({ start_ms: w.start, end_ms: w.end, name: w.name ?? null, avg_hr: typeof w.averageHR === "number" ? Math.round(w.averageHR) : null });
  if (input.start_time) {
    if (!HM_RE.test(input.start_time)) return { input, link: null };
    const t0 = localToMs(date, input.start_time, tz);
    const t1 = t0 + (num(input.duration_min, 1, 300) ?? 1) * 60_000;
    const hit = free.find((w) => overlaps(t0, Math.max(t1, t0 + 60_000), w.start, w.end));
    if (!hit) return { input, link: null };
    return { input: { ...input, duration_min: input.duration_min ?? Math.round((hit.end - hit.start) / 60_000) }, link: toLink(hit) };
  }
  if (free.length === 1) {
    const w = free[0];
    return { input: { ...input, start_time: hm(w.start, tz), duration_min: input.duration_min ?? Math.round((w.end - w.start) / 60_000) }, link: toLink(w) };
  }
  if (!free.length) throw new Error("Falta start_time: não há nenhuma sessão de treino da Fitbit por ligar neste dia. Pergunta a hora de início e a duração.");
  throw new Error(`Há várias sessões da Fitbit neste dia: ${free.map((w) => { const o = wearableOut(w, tz); return `${o.start} (${o.name}, ${o.duration_min} min)`; }).join("; ")}. Pergunta qual é e passa a sua hora de início em start_time.`);
}

// ---------------------------------------------------------------- model

/** Pulse zone index (0-5) that a session RPE (CR-10) stands for; null for RPE below 1 (rest). */
export function rpeZoneIndex(rpe: number): number | null {
  if (rpe < 1) return null;
  if (rpe < 3) return 0;
  if (rpe < 5) return 1;
  if (rpe < 7) return 2;
  if (rpe < 9) return 3;
  if (rpe < 10) return 4;
  return 5;
}
export const rpeRaw = (s: TrainingSession) => {
  const z = rpeZoneIndex(s.rpe);
  return z === null ? 0 : STRAIN_ZONE_WEIGHTS[z] * s.duration_min;
};

/** METs for resistance training, 2024 Adult Compendium: 02054 (3.5), 02052 (5.0), 02050 (6.0, vigorous). */
export const sessionMet = (rpe: number) => (rpe >= 7 ? 6.0 : rpe >= 5 ? 5.0 : 3.5);
export const srpeLoad = (s: TrainingSession) => s.rpe * s.duration_min;
export function tonnage(s: TrainingSession): number | null {
  const parts = s.exercises.filter((e) => e.sets !== null && e.reps !== null && e.load_kg !== null);
  return parts.length ? parts.reduce((a, e) => a + e.sets! * e.reps! * e.load_kg!, 0) : null;
}

/** Epoch ms of a local civil date + HH:MM in tz. */
export function localToMs(date: string, hm: string, tz: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const [h, mi] = hm.split(":").map(Number);
  const want = Date.UTC(y, m - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = localParts(t, tz);
    const got = Date.UTC(+p.date.slice(0, 4), +p.date.slice(5, 7) - 1, +p.date.slice(8, 10), Math.floor(p.minutes / 60), p.minutes % 60);
    if (got === want) break;
    t += want - got;
  }
  return t;
}

export interface SessionStrain {
  id: string;
  hr_raw: number;
  rpe_raw: number;
  added_raw: number;
  hr_minutes: number;
  used: "rpe" | "hr";
}

/**
 * Day strain with the day's logged sessions: inside each session window the
 * larger of HR load and RPE-equivalent load counts; nothing else changes.
 */
export function mergeTrainingStrain(st: StrainResult, samples: HRSample[], sessions: TrainingSession[], tz: string, tau = 450) {
  const details: SessionStrain[] = [];
  let added = 0;
  for (const s of sessions) {
    const [t0, t1] = sessionWindow(s, tz);
    const slice = samples.filter((x) => x.t >= t0 && x.t < t1);
    const hr = slice.length ? accumulate(slice, st.restingHRUsed, st.maxHR).raw : 0;
    const rpe = rpeRaw(s);
    const extra = Math.max(0, rpe - hr);
    added += extra;
    details.push({ id: s.id, hr_raw: hr, rpe_raw: rpe, added_raw: extra, hr_minutes: slice.length, used: rpe > hr ? "rpe" : "hr" });
  }
  if (!added) return { strain: st, details, addedRaw: 0, hrOnly: st.strain };
  const raw = st.rawLoad + added;
  return { strain: { ...st, rawLoad: raw, strain: strainFromRaw(raw, tau) }, details, addedRaw: added, hrOnly: st.strain };
}

export const sessionsByDay = (sessions: TrainingSession[]) => {
  const m: Record<string, TrainingSession[]> = {};
  for (const s of sessions) (m[s.date] ||= []).push(s);
  return m;
};

const r = (v: number | null | undefined, dp = 1): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null;

/**
 * Load metrics on day d: acute 7 d sum, chronic 28 d weekly mean, rolling ACWR
 * (Gabbett 2016 zones, descriptive only), Foster (1998) monotony and strain.
 * Calibrating until the log is 28 days old.
 */
export function loadMetrics(sessions: TrainingSession[], d: string) {
  const byDay = sessionsByDay(sessions);
  const daily = dayRange(addDays(d, -27), d).map((k) => (byDay[k] ?? []).reduce((a, s) => a + srpeLoad(s), 0));
  const last7 = daily.slice(-7);
  const acute = last7.reduce((a, b) => a + b, 0);
  const chronic = daily.reduce((a, b) => a + b, 0) / 4;
  const first = sessions.length ? sessions[0].date : null;
  const calibrating = !first || first > addDays(d, -27);
  const mean7 = acute / 7;
  const sd7 = Math.sqrt(last7.reduce((a, x) => a + (x - mean7) ** 2, 0) / 7);
  const monotony = sd7 > 0 ? mean7 / sd7 : null;
  const acwr = chronic > 0 ? acute / chronic : null;
  const zone = acwr === null ? null : acwr < 0.8 ? "low" : acwr <= 1.3 ? "sweet_spot" : acwr <= 1.5 ? "elevated" : "high";
  return {
    acute_7d_au: r(acute, 0),
    chronic_28d_weekly_au: r(chronic, 0),
    acwr: r(acwr, 2),
    acwr_zone: calibrating ? "calibrating" : zone,
    monotony_7d: r(monotony, 2),
    foster_strain_7d: monotony === null ? null : r(acute * monotony, 0),
    sessions_7d: dayRange(addDays(d, -6), d).reduce((a, k) => a + (byDay[k]?.length ?? 0), 0),
    logging_since: first,
  };
}

/** One session as returned by the tools and the reports. */
export function sessionOut(s: TrainingSession, strain?: SessionStrain, tau = 450, tz = "Europe/Lisbon") {
  const met = sessionMet(s.rpe);
  return {
    id: s.id,
    date: s.date,
    start: s.start,
    duration_min: s.duration_min,
    rpe: s.rpe,
    type: s.type,
    srpe_load_au: r(srpeLoad(s), 0),
    tonnage_kg: r(tonnage(s), 0),
    met,
    kcal_per_kg: r((met * s.duration_min) / 60, 2),
    ...(strain
      ? {
          strain_hr: r(strainFromRaw(strain.hr_raw, tau), 1),
          strain_rpe: r(strainFromRaw(strain.rpe_raw, tau), 1),
          strain_counted: strain.used,
          hr_minutes_in_window: strain.hr_minutes,
        }
      : {}),
    wearable: s.wearable
      ? { start: hm(s.wearable.start_ms, tz), end: hm(s.wearable.end_ms, tz), duration_min: Math.round((s.wearable.end_ms - s.wearable.start_ms) / 60_000), name: s.wearable.name, avg_hr: s.wearable.avg_hr }
      : null,
    exercises: s.exercises,
    notes: s.notes,
  };
}

export const TRAINING_METHOD = {
  session_rpe: "carga = RPE da sessão (CR-10) x minutos (Foster et al. 2001)",
  strain: "na janela do treino conta o maior: carga pela FC ou RPE convertido para a zona do Pulse (RPE 1-2 Z1, 3-4 Z2, 5-6 Z3, 7-8 Z4, 9 Z5, 10 Z6); heurística a calibrar",
  acwr: "7 dias / média semanal de 28 dias (rolante); zonas de Gabbett 2016 só descritivas",
  monotony: "média diária de 7 dias / desvio-padrão (Foster 1998); strain = carga semanal x monotonia",
  met: "2024 Adult Compendium: 3,5 (RPE < 5), 5,0 (RPE 5-6), 6,0 (RPE >= 7); kcal = MET x kg x horas",
};
