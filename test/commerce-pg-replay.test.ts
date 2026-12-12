import { expect, test } from "bun:test";
import type { AiLedger } from "../src/ai-ledger.ts";
import { Commerce } from "../src/commerce.ts";
import { PostgresDb } from "../src/postgres.ts";
import { FakeLedger, MockStripe } from "./helpers.ts";
import { hasPg, withPg } from "./pg-helper.ts";

test.skipIf(!hasPg)("PostgreSQL receipts survive lost allocation acknowledgement, concurrent redelivery and partial refunds", async () => {
  await withPg(async url => {
    const a = new PostgresDb(url), b = new PostgresDb(url);
    try {
      await a.initialize();
      const provider = new MockStripe(), stripe = provider.factory("test");
      const ledger = new FakeLedger();
      const allocate = ledger.allocate.bind(ledger);
      ledger.allocate = async request => {
        const result = await allocate(request);
        if (!result.replayed) throw new Error("Response lost after the ledger committed");
        return result;
      };
      const workers = [a, b].map(db => new Commerce(db, ledger as unknown as AiLedger, async () => "test", false));
      const payer = { id: 1, npub: "buyer", email: null };
      const { topupId } = await workers[0].startTopup(payer, 2500, stripe, "https://web.test", "web");
      const session = [...provider.sessions.values()][0];
      provider.pay(session.id);
      const event = { type: "checkout.session.completed", data: { object: session } };
      const receipt = session.id + ":ai";
      const source = "stripe:checkout:" + receipt;
      expect(await workers[0].handleEvent(event, stripe)).toBe(false);
      expect(await b.get("payment_ops", receipt)).toMatchObject({ state: "failed", source_ref: source });
      expect(ledger.lots.size).toBe(1);

      const replay = async (message: object) => {
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) => workers[i % 2].handleEvent(message, stripe)));
        expect(results.every(Boolean)).toBe(true);
      };
      await replay(event);
      const paid = await b.get("payment_ops", receipt);
      expect(paid).toMatchObject({ state: "done", last_error: null, source_ref: source });
      expect(Number(paid!.attempts)).toBe(2);
      expect(await b.get("topups", topupId)).toMatchObject({ state: "credited" });
      expect(ledger.lots.size).toBe(1);
      expect(ledger.lots.get(source)).toMatchObject({ amount_cents: 2500, kind: "purchased" });

      const charge = provider.refund({ sessionId: session.id }, [1000]);
      const refund = { type: "charge.refunded", data: { object: { id: charge } } };
      await replay(refund);
      provider.refund({ sessionId: session.id }, [500], charge);
      await replay(refund);
      await replay(event);
      expect([...ledger.reversals.values()].map(r => r.amount_cents)).toEqual([1000, 500]);
      expect(ledger.calls.filter(c => c === "allocate")).toHaveLength(2);
      expect(ledger.calls.filter(c => c === "reverse")).toHaveLength(2);
      expect(await a.get("payment_ops", receipt)).toEqual(paid);
      const history = await a.query("payment_ops", { where: { source_ref: { eq: source } } });
      expect(history).toHaveLength(3);
      expect(history.every(r => r.state === "done")).toBe(true);
      for (const row of history.filter(r => r.kind === "ai_reversal")) {
        expect(JSON.parse(row.params_json).amount).toBe(ledger.reversals.get(row.id).amount_cents);
      }
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
}, 30000);
