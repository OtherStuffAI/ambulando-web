import { expect, test } from "bun:test";
import { historyPrices } from "../src/history-prices.ts";
import { standardPrice, usd } from "../src/client/money.ts";
import type { Report } from "../src/analytics.ts";

const entry = { kind: "charge", at: "2026-12-14T08:45:14.000001Z", model: "kimi-k3.1-pro",
  agent: "agent", tokens: 1229, delta: "0" };
const receipt = { ...entry, owner: "person", status: "waived", retail: "0", cost: "5668000000",
  input: 1182, output: 47, cached: 300, margin: "-5668000000", tariff: "test", id: "request" };
const page = (requests: Report["requests"], next_cursor: string | null = null) =>
  ({ requests, next_cursor } as Report);

test("exact historical price, no private fields, paid tariff and adjustment preserved", async () => {
  const paid = { ...entry, delta: "-42" };
  const adjustment = { ...entry, kind: "adjustment" };
  const rows = await historyPrices({ analytics: async q => {
    expect(q).toMatchObject({ owner: "person", status: "waived", days: 0, from: "2026-12-14", to: "2026-12-14" });
    return q.cursor ? page([receipt]) : page([], "next");
  } }, "person", [entry, paid, adjustment]);
  expect(rows).toEqual([{ ...entry, standard_price: "11336000000" }, paid, adjustment]);
  expect(usd(standardPrice(receipt.cost))).toBe("$0.011336");
  expect(standardPrice(receipt.cost, "42")).toBe("11336000042");
  expect(standardPrice(null, "42")).toBeNull();
  expect(standardPrice("0", "9007199254740993")).toBe("9007199254740993");
});

test("owner, precision, ambiguity, missing signals and incomplete pagination fail closed", async () => {
  for (const change of [{ owner: "other" }, { agent: "other" }, { model: "other" },
    { at: entry.at.replace("1Z", "2Z") }, { input: 1181 }, { cost: null }, { status: "paid" }]) {
    const [row] = await historyPrices({ analytics: async () => page([{ ...receipt, ...change }]) }, "person", [entry]);
    expect((row as any).standard_price ?? null).toBeNull();
  }
  for (const mode of ["repeat", "duplicate", "failure"]) {
    const [row] = await historyPrices({ analytics: async q => {
      if (q.cursor && mode === "failure") throw Error();
      return page([receipt], q.cursor && mode === "duplicate" ? null : "next");
    } }, "person", [entry]);
    expect((row as any).standard_price ?? null).toBeNull();
  }
});
