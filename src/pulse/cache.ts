// Encrypted KV cache of finished days' minute heart rate, so get_trends does
// not have to re-download weeks of heart rate (Workers free plan: 50
// subrequests per call). The AES-GCM key is derived from the Google refresh
// token, which only exists decrypted while Claude's own token is presented:
// the stored values are unreadable without your grant, and reconnecting simply
// starts a fresh cache. Entries expire after 120 days.

import type { HRSample } from "./scoring.ts";
import type { Cache } from "./data.ts";

const TTL_SECONDS = 120 * 86_400;
const enc = new TextEncoder();
const dec = new TextDecoder();

async function deriveKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("pulse-health-mcp/cache/v1"), info: enc.encode("hr-minutes") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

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

export function createCache(kv: KVNamespace | undefined, userId: string, secret: string): Cache | null {
  if (!kv || !secret) return null;
  const keyP = deriveKey(secret);
  const name = async (date: string) => `hr:${await sha256Hex(`${userId}|${date}`)}`;

  return {
    async getHr(date) {
      const stored = await kv.get(await name(date));
      if (!stored) return null;
      const [iv, ct] = stored.split(".").map(unb64);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await keyP, ct).catch(() => null);
      if (!plain) return null; // different grant: ignore and refetch
      const { t0, p } = JSON.parse(dec.decode(plain)) as { t0: number; p: [number, number][] };
      return p.map(([dt, b]) => ({ t: t0 + dt * 1000, bpm: b / 10 }));
    },
    async putHr(date, samples: HRSample[]) {
      if (!samples.length) return;
      const t0 = samples[0].t;
      const body = JSON.stringify({ t0, p: samples.map((s) => [Math.round((s.t - t0) / 1000), Math.round(s.bpm * 10)]) });
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyP, enc.encode(body)));
      await kv.put(await name(date), `${b64(iv)}.${b64(ct)}`, { expirationTtl: TTL_SECONDS });
    },
  };
}
