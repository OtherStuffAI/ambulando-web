import { expect, test } from "bun:test";
import { ownerTrial } from "../src/owner-trial.ts";
import { PETE_NPUB } from "../src/config.ts";

const approval = { authorization_id: crypto.randomUUID(), correction_id: crypto.randomUUID(), expires: Date.now() + 60000 };

function fixture() {
  const zero = { pico_usd: "0" };
  const full = { pico_usd: "21000000000000" };
  const account_id = crypto.randomUUID();
  const p = { owner: { kind: "person", npub: PETE_NPUB }, currency: "USD", account_id,
    trial: zero, available: zero, held: zero, debt: zero, purchased: zero, monthly_included: zero, adopted: zero };
  const calls: any[] = [];
  const ledger = {
    async projection(npub: string) { expect(npub).toBe(PETE_NPUB); return { ...p }; },
    async allocate(a: any) {
      calls.push(a);
      Object.assign(p, { trial: full, available: full, admission: { state: "ok" } });
      return { ...a, amount: full, replayed: false };
    },
  };
  return { ledger, p, calls };
}

test("one account-bound test lot and verified readback", async () => {
  const { ledger, p, calls } = fixture();
  expect(await ownerTrial(ledger, approval)).toBe("verified");
  expect(await ownerTrial(ledger, approval)).toBe("existing");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ account_id: p.account_id, kind: "trial", amount_cents: 2100,
    source_ref: "test:trial:" + approval.authorization_id + ":" + p.account_id, evidence: { mode: "test" } });
});

test("reject unexpected balances and identities", async () => {
  const { ledger, p, calls } = fixture();
  p.trial = { pico_usd: "1" };
  expect(await ownerTrial(ledger, approval)).toBe("review");
  p.owner.npub = "wrong";
  await expect(ownerTrial(ledger, approval)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

test("spent replay cannot report success", async () => {
  const { ledger } = fixture();
  ledger.allocate = async a => ({ ...a, replayed: true, amount: { pico_usd: "21000000000000" } });
  expect(await ownerTrial(ledger, approval)).toBe("review");
});
