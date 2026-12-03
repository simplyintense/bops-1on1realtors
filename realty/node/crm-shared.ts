import { placesEnabled } from "../flow/places.ts";
import type { PlaceIndex } from "../flow/place-index.ts";
import { createHash } from "node:crypto";
import { Crm, crmEnv } from "../crm.ts";
import { liveCrmSeam, NOT_CONNECTED, type CrmSeam } from "../flow/crm-seam.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { LiveCrmSource } from "../flow/live-crm.ts";

/**
 * One read-only CRM source per server process, so the bot login signs in once and its session is reused (Crm keeps
 * the token until a minute before it expires, then signs in again) and the property tables are read at most once
 * every 30 seconds (LiveCrmSource's cache). Rebuilt only when the CRM settings change. Null without ONEON1_CRM_*.
 * Reads only: nothing here calls Crm.apply, and ONEON1_CRM_WRITES isn't read.
 */

let shared: { key: string; source: LiveCrmSource } | null = null;

export function sharedCrmSource(env: Env = runtimeEnv(), fetcher?: typeof fetch): LiveCrmSource | null {
  const e = crmEnv(env);
  if (!e) return null;
  // The key tells settings apart without keeping the password itself in it.
  const key = createHash("sha256").update(`${e.url}\n${e.email}\n${e.password}`).digest("hex");
  const places = placesEnabled(env);
  if (fetcher) return new LiveCrmSource(new Crm(e, fetcher), { places });
  if (!shared || shared.key !== `${key}|${places}`) shared = { key: `${key}|${places}`, source: new LiveCrmSource(new Crm(e), { places }) };
  return shared.source;
}

/** The longest a search waits for the CRM's place list; past this the search reads the old area text (the list is still cached when it lands). */
export const SEARCH_PLACES_WAIT_MS = 3_000;

/**
 * The CRM's place list for the WhatsApp search, as a PlaceIndex (no taught aliases). Null when there are no CRM settings,
 * DESK_CONTROLLED_PLACES is off, the list can't be read, or it takes longer than SEARCH_PLACES_WAIT_MS. Never throws:
 * a search always runs, on the old text when this is null.
 */
export async function searchPlaceDirectory(env: Env = runtimeEnv()): Promise<PlaceIndex | null> {
  try {
    if (!placesEnabled(env)) return null;
    const source = sharedCrmSource(env);
    if (!source) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SEARCH_PLACES_WAIT_MS);
    });
    try {
      return await Promise.race([source.placeList(), late]);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/** The seam for this server: the live read-only CRM when ONEON1_CRM_* are set, else NOT_CONNECTED. */
export function crmSeamFromEnv(env: Env = runtimeEnv(), fetcher?: typeof fetch): CrmSeam {
  const source = sharedCrmSource(env, fetcher);
  return source ? liveCrmSeam(source) : NOT_CONNECTED;
}
