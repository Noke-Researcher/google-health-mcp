// Google Health API client: auth headers, retries, pagination and chunking.
// Runtime-agnostic (Node and Cloudflare Workers): the caller supplies the token.

import { addDays, daysBetween, toCivilDate } from "./dates.js";

export const API_BASE = "https://health.googleapis.com/v4/users/me";

// Minimal read-only set for the Pulse-style scores (sleep, HR/HRV/SpO2/temperature,
// activity, exercise, VO2max) plus profile (age and sex for HRmax and Pulse Age).
// ECG, irregular rhythm, mindfulness and location were dropped on purpose.
export const SCOPES = [
  "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
  "https://www.googleapis.com/auth/googlehealth.profile.readonly",
  // Nutrition and hydration (e.g. MacroFactor through Health Connect), read-only.
  "https://www.googleapis.com/auth/googlehealth.nutrition.readonly",
];

export class AuthError extends Error {}
export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} opts
 * @param {(o: {forceRefresh: boolean}) => Promise<string>} opts.getAccessToken
 * @param {string} opts.reauthHint  Tells the user how to sign in again.
 */
export function createClient({ getAccessToken, reauthHint }) {
  function explain(status, body) {
    const err = body?.error || {};
    const reason = err.details?.find((d) => d.reason)?.reason || err.status || "";
    if (reason === "ACCOUNT_NOT_LINKED" || /not linked/i.test(err.message || "")) {
      return "This Google account is not linked to Google Health. Open the Fitbit / Google Health app on your phone and sign in with the same Google account.";
    }
    if (reason === "MISSING_OAUTH_SCOPE" || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || status === 403) {
      return `Missing permission (${reason || status}). ${reauthHint} and tick every permission on the Google consent screen.`;
    }
    return `Google Health API ${status}${reason ? ` ${reason}` : ""}: ${err.message || "unknown error"}`;
  }

  async function request(path, { method = "GET", query, body, text = false } = {}) {
    const url = new URL(API_BASE + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);

    let forceRefresh = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const token = await getAccessToken({ forceRefresh });
      forceRefresh = false;
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: text ? "*/*" : "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return text ? res.text() : res.json();
      const payload = await res.json().catch(() => ({}));
      if (res.status === 401 && attempt === 0) {
        forceRefresh = true; // refresh the access token and retry once
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.status === 401) throw new AuthError(`Google rejected the access token. ${reauthHint}.`);
      throw new ApiError(explain(res.status, payload), res.status);
    }
    throw new ApiError("Google Health API: too many failed attempts.", 0);
  }

  // "heart-rate-variability" -> "heart_rate_variability"
  const snake = (type) => type.replace(/-/g, "_");

  // Filter field per record kind (see developers.google.com/health/filters).
  function filterFor(type, kind, start, endExclusive) {
    const t = snake(type);
    const field = {
      daily: `${t}.date`,
      interval: `${t}.interval.civil_start_time`,
      sample: `${t}.sample_time.civil_time`,
      sleep: `${t}.interval.civil_end_time`, // a night belongs to the day you wake up
      session: `${t}.interval.civil_start_time`,
    }[kind];
    return `${field} >= "${start}" AND ${field} < "${endExclusive}"`;
  }

  /** De-duplicated data points (reconcile) for civil dates [start, end] inclusive. */
  async function listPoints(type, kind, start, end, { maxPages = 20, pageSize } = {}) {
    const out = [];
    let pageToken;
    for (let i = 0; i < maxPages; i++) {
      const data = await request(`/dataTypes/${type}/dataPoints:reconcile`, {
        query: { filter: filterFor(type, kind, start, addDays(end, 1)), pageToken, pageSize },
      });
      out.push(...(data.dataPoints || []));
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  /** Daily aggregates for [start, end] inclusive, chunked to the API's 14 / 90 day limits. */
  async function dailyRollUp(type, start, end) {
    const maxSpan = ["heart-rate", "active-minutes", "calories-in-heart-rate-zone", "total-calories"].includes(type) ? 14 : 90;
    const out = [];
    let chunkStart = start;
    while (daysBetween(chunkStart, end) >= 0) {
      const chunkEnd = daysBetween(chunkStart, end) + 1 > maxSpan ? addDays(chunkStart, maxSpan - 1) : end;
      let pageToken;
      do {
        const data = await request(`/dataTypes/${type}/dataPoints:dailyRollUp`, {
          method: "POST",
          body: { range: { start: toCivilDate(chunkStart), end: toCivilDate(addDays(chunkEnd, 1)) }, windowSizeDays: 1, pageToken },
        });
        out.push(...(data.rollupDataPoints || []));
        pageToken = data.nextPageToken;
      } while (pageToken);
      chunkStart = addDays(chunkEnd, 1);
    }
    return out;
  }

  /** Physical-time aggregates in fixed windows (e.g. heart rate every 5 minutes). */
  async function rollUp(type, startTime, endTime, windowSeconds) {
    const out = [];
    let pageToken;
    do {
      const data = await request(`/dataTypes/${type}/dataPoints:rollUp`, {
        method: "POST",
        body: { range: { startTime, endTime }, windowSize: `${windowSeconds}s`, pageToken },
      });
      out.push(...(data.rollupDataPoints || []));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** GPS track of one exercise as TCX (Training Center XML). Needs the location scope. */
  const exportTcx = (pointName) => request(`/dataTypes/exercise/dataPoints/${encodeURIComponent(pointName.split("/").pop())}:exportExerciseTcx`, { query: { alt: "media" }, text: true });

  return { request, exportTcx, listPoints, dailyRollUp, rollUp, getIdentity: () => request("/identity") };
}
