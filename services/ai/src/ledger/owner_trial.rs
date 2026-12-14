//! One release-only test allowance. No route or runtime environment parameter can select
//! the recipient, amount or idempotency key. A subsequent approval cannot refill the lot.
use super::*;

const OWNER: &str = "npub1jss47s4fvv6usl7tn6yp5zamv2u60923ncgfea0e6thkza5p7c3q0afmzy";
const ORIGIN: &str = "https://ambulando-ai.a.otherstuff.ai";
const SOURCE: &str = "test:owner-trial:v1";
const ACTOR: &str = "release:owner-trial:v1";
const CENTS: i64 = 100_000;

pub async fn verify(
    pool: &PgPool,
    payment_mode: &str,
    origin: &str,
    approval: &str,
    expected_account: &str,
) -> LResult<()> {
    let authorization = Uuid::parse_str(approval).map_err(|_| LedgerError::Forbidden)?;
    if payment_mode != "test" || origin != ORIGIN || authorization.is_nil() {
        return Err(LedgerError::Forbidden);
    }
    let account: Uuid = sqlx::query_scalar(
        "SELECT id FROM billing_accounts WHERE owner_kind='person' AND owner_ref=$1",
    )
    .bind(OWNER)
    .fetch_optional(pool)
    .await?
    .ok_or(LedgerError::NotFound)?;
    if account.to_string() != expected_account {
        return Err(LedgerError::Forbidden);
    }
    let evidence =
        json!({"mode": "test", "authorization_id": authorization, "purpose": "model_testing"});
    let allocation = Allocation {
        source_ref: SOURCE.into(),
        account_id: account,
        kind: "trial".into(),
        amount_cents: CENTS,
        period_start: None,
        period_end: None,
        evidence: evidence.clone(),
    };
    apply_allocation(pool, allocation, ACTOR, Some(OWNER)).await?;

    // Independent readback. Replays check the original credit and current ledger, never
    // require the unspent amount to equal its opening value.
    let verified: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM lots l JOIN billing_accounts b ON b.id=l.account_id
            JOIN ledger_entries e ON e.lot_id=l.id AND e.account_id=b.id
            WHERE b.owner_kind='person' AND b.owner_ref=$1 AND b.id=$2
            AND l.source_ref=$3 AND l.amount=$4 AND l.kind='trial' AND l.expires_at IS NULL
            AND l.evidence=$5 AND e.kind='allocation' AND e.actor=$6 AND e.lot_delta=l.amount
            AND e.memo->'evidence'=l.evidence AND e.idempotency_key='alloc:' || l.source_ref
            AND l.remaining=(SELECT SUM(lot_delta) FROM ledger_entries WHERE lot_id=l.id)
        )",
    )
    .bind(OWNER)
    .bind(account)
    .bind(SOURCE)
    .bind(CENTS * money::PICO_PER_CENT)
    .bind(evidence)
    .bind(ACTOR)
    .fetch_one(pool)
    .await?;
    let balance = balances(pool, account).await?;
    let tariffs = active_tariffs(pool).await?;
    if !verified
        || balance.debt != 0
        || tariffs.is_empty()
        || !tariffs.iter().all(|t| {
            t["minimum"]["pico_usd"]
                .as_str()
                .and_then(|s| s.parse::<i64>().ok())
                .is_some_and(|hold| balance.available() >= hold)
        })
    {
        return Err(LedgerError::Conflict("owner_trial_review"));
    }
    Ok(())
}
