import type { Report, Spend, Metrics } from "../src/analytics.ts";

export function fixture(q: Record<string, unknown>): Report {
  const rows: Spend[] = Array.from({ length: 84 }, (_, i) => {
    const model = [
      "DeepSeek V3.1",
      "Qwen3 Coder 480B",
      "Llama 3.3 70B",
      "Kimi K2 Thinking",
    ][i % 4];
    const waived = i % 5 === 1;
    const cost = BigInt((84 - i) * ((i % 4) + 1) * 1250310);
    return {
      id: "edab5cf4-abbc-45ba-9931-" + String(i).padStart(12, "0"),
      at: new Date(Date.UTC(2026, 11, 14, 12, -i * i * 3)).toISOString(),
      model,
      owner: "npub1" + (i % 2 ? "q7dywr" : "wr2p9c").repeat(9) + "kxu",
      agent: i % 3 ? "npub1" + "zpm3dg".repeat(9) + "uwp" : "Scout & Co",
      status: waived ? "waived" : "paid",
      input: 3400 + i * 25,
      output: 305 + i,
      cached: 100,
      retail: waived ? "0" : String(cost * 2n),
      cost: String(cost),
      margin: String(waived ? -cost : cost),
      tariff: "managed-v2",
    };
  });
  rows.push({
    ...rows[0],
    id: "pending",
    at: "2026-11-20T09:00:00Z",
    status: "pending",
    cost: null,
    retail: null,
    margin: null,
    input: null,
    output: null,
    cached: null,
  });
  const filtered = rows.filter(
    (r) =>
      (!q.from || r.at!.slice(0, 10) >= String(q.from)) &&
      (!q.to || r.at!.slice(0, 10) <= String(q.to)) &&
      (!q.q ||
        [r.id, r.agent, r.model, r.owner].some((v) =>
          v?.toLowerCase().includes(String(q.q).toLowerCase()),
        )) &&
      (!q.days ||
        Date.parse(r.at!) >
          Date.UTC(2026, 11, 14, 13) - Number(q.days) * 86400000) &&
      (["model", "owner", "agent", "status"] as const).every(
        (k) => !q[k] || r[k] === q[k],
      ),
  );
  const key = (q.sort ?? "at") as keyof Spend;
  filtered.sort((a, b) => {
    const x = a[key],
      y = b[key];
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    const delta =
      key === "at"
        ? String(x).localeCompare(String(y))
        : Number(BigInt(x) - BigInt(y));
    return q.dir === "asc" ? delta : -delta;
  });
  function stats(group: Spend[]): Metrics {
    const sum = (k: "retail" | "margin" | "cost", set = group) =>
      set.some((r) => r[k] == null)
        ? null
        : String(set.reduce((v, r) => v + BigInt(r[k]!), 0n));
    const paid = group.filter((r) => r.status === "paid"),
      waived = group.filter((r) => r.status === "waived"),
      settled = [...paid, ...waived];
    const tokens = (k: "input" | "output") =>
      group.some((r) => r[k] == null)
        ? null
        : group.reduce((v, r) => v + r[k]!, 0);
    return {
      calls: group.length,
      input: tokens("input"),
      output: tokens("output"),
      retail: sum("retail", settled),
      cost: sum("cost", settled),
      margin: sum("margin", settled),
      paid_calls: paid.length,
      waived_calls: waived.length,
      pending: group.length - settled.length,
      written_off: 0,
      missing: 0,
      paid_cost: sum("cost", paid),
      waived_cost: sum("cost", waived),
      paid_off_ratio: 0,
      paid_2x_variance: "0",
      mismatches: 0,
    };
  }
  const offset = Number(String(q.cursor ?? "0").split("+")[0]);
  return {
    total: stats(filtered),
    models: Object.entries(Object.groupBy(filtered, (r) => r.model!)).map(
      ([model, g]) => ({ model, ...stats(g!) }),
    ),
    daily: Object.entries(
      Object.groupBy(filtered, (r) => r.at!.slice(0, 10)),
    ).map(([day, g]) => ({ day, ...stats(g!) })),
    requests: filtered.slice(offset, offset + 25),
    next_cursor: filtered.length > offset + 25 ? offset + 25 + "+/=" : null,
  };
}
