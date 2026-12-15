import type { Report, analyticsQuery } from "./analytics.ts";
import { standardPrice } from "./client/money.ts";

type Entry = { standard_price?: string | null; at: string; agent: string; model: string; tokens: number; kind: string; delta: string };
const key = (e: Pick<Entry, "at" | "agent" | "model" | "tokens">) =>
  JSON.stringify([e.at, e.agent, e.model, e.tokens]);

// The personal history ID identifies a ledger entry, not a request.
// Only attach a price after reading the entire matching receipt window.
export async function historyPrices(ledger: { analytics(q: NonNullable<ReturnType<typeof analyticsQuery>> & {from: string; to: string}): Promise<Report> }, owner: string, rows: Entry[]) {
  const wanted = new Set<string>();
  const days: string[] = [];
  const duplicates = new Set<string>();
  for (const e of rows) {
    if (e.kind !== "charge" || e.delta !== "0" || !e.agent || !e.model ||
        !Number.isSafeInteger(e.tokens) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(e.at)) continue;
    if (wanted.has(key(e))) duplicates.add(key(e));
    wanted.add(key(e));
    days.push(e.at.slice(0, 10));
  }
  if (!days.length || !owner) return rows;
  days.sort();
  const prices = new Map<string, string | null>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  try {
    do {
      const page = await ledger.analytics({ analytics: true, days: 0, owner, status: "waived",
        model: null, agent: null, from: days[0], to: days.at(-1)!, cursor });
      for (const r of page.requests) {
        if (r.owner !== owner || r.status !== "waived" || r.retail !== "0") return rows;
        if (!r.at || !r.agent || !r.model || r.input == null || r.output == null ||
            !Number.isSafeInteger(r.input) || !Number.isSafeInteger(r.output)) continue;
        const k = key({ at: r.at, agent: r.agent, model: r.model, tokens: r.input + r.output });
        if (!wanted.has(k)) continue;
        if (prices.has(k)) duplicates.add(k);
        prices.set(k, standardPrice(r.cost));
      }
      cursor = page.next_cursor;
      if (cursor === null) break;
      if (!cursor || seen.has(cursor)) return rows;
      seen.add(cursor);
    } while (cursor);
  } catch {
    return rows;
  }
  return rows.map(e => e.kind === "charge" && e.delta === "0" && !duplicates.has(key(e))
    ? { ...e, standard_price: prices.get(key(e)) ?? null } : e);
}
