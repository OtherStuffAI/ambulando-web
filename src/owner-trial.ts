import { AiLedger, AiLedgerError } from "./ai-ledger.ts";
import { PETE_NPUB, type Config } from "./config.ts";

type Approval = { authorization_id: string; correction_id: string; expires: number };
const amount = "21000000000000";

// Release-only migration. No HTTP trigger or caller-selected recipient.
export async function ownerTrial(ledger: Pick<AiLedger, "projection" | "allocate">, { authorization_id, correction_id }: Approval) {
  const read = async () => {
    const p = await ledger.projection(PETE_NPUB);
    if (p?.owner?.kind !== "person" || p.owner.npub !== PETE_NPUB || p.currency !== "USD" ||
        !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(p.account_id)) throw Error("Unexpected account");
    return p;
  };
  const before = await read();
  const funded = (p: any) => p.trial?.pico_usd === amount && p.available?.pico_usd === amount && p.admission?.state === "ok";
  if (funded(before)) return "existing";
  if (["trial", "available", "held", "debt", "purchased", "monthly_included", "adopted"].some(k => before[k]?.pico_usd !== "0")) return "review";
  const account_id = before.account_id;
  const source_ref = `test:trial:${authorization_id}:${account_id}`;
  const lot = await ledger.allocate({
    source_ref, account_id, kind: "trial", amount_cents: 2100,
    evidence: { mode: "test", authorization_id, correction_id },
  });
  const after = await read();
  if (lot.account_id !== account_id || lot.source_ref !== source_ref || lot.kind !== "trial" ||
      lot.amount?.pico_usd !== amount || after.account_id !== account_id || !funded(after)) return "review";
  return lot.replayed ? "reconciled" : "verified";
}

export async function trialMigration(config: Config, approval: Approval) {
  if (config.nstack?.ownerNpub !== PETE_NPUB || !(Date.now() < approval.expires)) return "inactive";
  try {
    return await ownerTrial(new AiLedger("https://ambulando-ai.a.otherstuff.ai", config.nstack.appSecret), approval);
  } catch (e) {
    return e instanceof AiLedgerError ? `ledger-${e.status}` : "failed";
  }
}
