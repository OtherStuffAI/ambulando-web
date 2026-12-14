const dimensions = ["model", "owner", "agent", "status", "cursor"] as const;
const amounts = ["retail", "cost", "margin"] as const;
const counts = [
  "calls",
  "input",
  "output",
  "paid_calls",
  "waived_calls",
  "pending",
  "written_off",
  "missing",
  "paid_off_ratio",
  "mismatches",
] as const;
const money = [
  ...amounts,
  "paid_cost",
  "waived_cost",
  "paid_2x_variance",
] as const;
export type Metrics = Record<(typeof counts)[number], number | null> &
  Record<(typeof money)[number], string | null>;
export type Model = Metrics & { model: string };
export type Day = Metrics & { day: string };
export type Spend = Record<
  "id" | "at" | "model" | "owner" | "agent" | "status" | "tariff",
  string | null
> &
  Record<"input" | "output" | "cached", number | null> &
  Record<(typeof amounts)[number], string | null>;
export type Report = {
  total: Metrics;
  models: Model[];
  daily: Day[];
  requests: Spend[];
  next_cursor: string | null;
};

export function analyticsQuery(q: URLSearchParams) {
  const days = q.get("days") ?? "30",
    status = q.get("status");
  const allowed = new Set<string>(["analytics", "days", ...dimensions]);
  if (
    q.get("analytics") !== "true" ||
    !["0", "1", "7", "30", "90"].includes(days) ||
    (status !== null &&
      !["paid", "waived", "pending", "written_off"].includes(status))
  )
    return null;
  for (const [key, value] of q) {
    if (!allowed.delete(key) || !value || /[\x00-\x1f\x7f]/.test(value))
      return null;
  }
  return {
    analytics: true,
    days: Number(days),
    model: q.get("model"),
    owner: q.get("owner"),
    agent: q.get("agent"),
    status,
    cursor: q.get("cursor"),
  };
}

// Keep the browser boundary independent of extra ledger fields.
export function publicAnalytics(r: Report): Report {
  const metrics = (row: Metrics) =>
    Object.fromEntries(
      [...counts, ...money].map((k) => [k, row[k]]),
    ) as Metrics;
  return {
    total: metrics(r.total),
    models: r.models.map((m) => ({ ...metrics(m), model: m.model })),
    daily: r.daily.map((d) => ({ ...metrics(d), day: d.day })),
    requests: r.requests.map(
      ({
        id,
        at,
        model,
        owner,
        agent,
        status,
        input,
        output,
        cached,
        retail,
        cost,
        margin,
        tariff,
      }) => ({
        id,
        at,
        model,
        owner,
        agent,
        status,
        input,
        output,
        cached,
        retail,
        cost,
        margin,
        tariff,
      }),
    ),
    next_cursor: r.next_cursor,
  };
}
