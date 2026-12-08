/**
 * Which CRM agent a WhatsApp sender is. An agent often posts from a second number that isn't the phone on their CRM row, so an agent
 * may also carry alt phones (REALTY_AGENT_ALT_PHONES, merged in by withAltPhones), and a sender matches by phone or email.
 * Portable: no node:*, no next, no bare process.
 *
 * Numbers are normalized to digits in E.164 without the '+', with Trinidad & Tobago as the default country (+1 868).
 */

export type AgentIdentity = { id: number; phone?: string | null; altPhones?: readonly string[]; email?: string | null };

export type SenderIdentity = { phone?: string | null; email?: string | null };

const TT_PREFIX = "1868";

/**
 * A WhatsApp or plain phone as "+<digits>", or null when there are no digits. Anything after "@" (a WhatsApp suffix such as
 * "@c.us" or "@s.whatsapp.net") is dropped first. 7 digits are a local T&T number (+1868), 10 starting 868 get the country code 1,
 * 11 starting 1 are taken as they are, and any other number of 8 or more digits is kept as it is.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const d = (raw.split("@")[0] ?? "").replace(/\D/g, "");
  if (!d) return null;
  if (d.length === 7) return `+${TT_PREFIX}${d}`;
  if (d.length === 10 && d.startsWith("868")) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  if (d.length >= 8) return `+${d}`;
  return null;
}

function normalizeEmail(raw: string | null | undefined): string | null {
  const e = (raw ?? "").trim().toLowerCase();
  return e || null;
}

/**
 * The CRM agent this sender is: the agent whose phone or any alt phone normalizes to the sender's phone, or whose email is the
 * sender's email (case-insensitive). Null when no agent matches, or when the sender matches two different agents.
 */
export function agentIdOfSender(sender: SenderIdentity, agents: readonly AgentIdentity[]): number | null {
  const phone = normalizePhone(sender.phone);
  const email = normalizeEmail(sender.email);
  const hits = new Set<number>();
  for (const a of agents) {
    if (phone && [a.phone, ...(a.altPhones ?? [])].some((p) => normalizePhone(p) === phone)) hits.add(a.id);
    if (email && normalizeEmail(a.email) === email) hits.add(a.id);
  }
  return hits.size === 1 ? [...hits][0]! : null;
}

/**
 * True only when the sender is the listing's own agent (the same agent, not another agent at the same firm). A listing with no
 * holding agent (id 0 or less) has no own agent, so nothing is its own.
 */
export function isOwnAgentListing(sender: SenderIdentity, listingAgentId: number, agents: readonly AgentIdentity[]): boolean {
  if (!(listingAgentId > 0)) return false;
  return agentIdOfSender(sender, agents) === listingAgentId;
}

/**
 * REALTY_AGENT_ALT_PHONES as JSON: {"<agent id>": ["+18685551234", "868 555 9999"]}. A bad or non-object value gives an empty map
 * and never throws. Keys that aren't positive integers and values that aren't strings are skipped.
 */
export function parseAgentAltPhones(raw: string | undefined): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (!raw || !raw.trim()) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const id = Number(key);
    if (!Number.isInteger(id) || id <= 0) continue;
    const phones = (Array.isArray(value) ? value : [value]).flatMap((p) => (typeof p === "string" && p.trim() ? [p.trim()] : []));
    if (phones.length) out.set(id, phones);
  }
  return out;
}

/** The agents with their alt phones merged in (the existing altPhones kept). Agents with no entry are returned as they are. */
export function withAltPhones<T extends AgentIdentity>(agents: readonly T[], altPhones: ReadonlyMap<number, readonly string[]>): T[] {
  return agents.map((a) => {
    const extra = altPhones.get(a.id);
    return extra?.length ? { ...a, altPhones: [...(a.altPhones ?? []), ...extra] } : a;
  });
}
