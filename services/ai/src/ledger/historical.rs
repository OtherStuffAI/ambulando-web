use super::*;

const CUTOFF: &str = "2026-12-15T05:26:58Z";

// Use the same whole-pico receipt conversion as analytics, with stricter provenance
// requirements for spending. The original charge and zero meter stay immutable.
const CANDIDATES: &str = concat!(
    include_str!("../operator_rows.sql"),
    r#"
SELECT u.id,c.usage_raw,c.cost_signal,c.usage->>'cost_usd' signal,
       CASE WHEN u.cost BETWEEN 1 AND 4611686018427387903 THEN u.cost::bigint END cost,
       (c.charge=0 AND u.retail=0 AND NOT u.mismatch AND g.payer_npub=$2
        AND c.resolution IS NULL AND c.finished_at IS NOT NULL
        AND EXISTS (SELECT FROM ledger_entries e WHERE e.account_id=$1 AND e.call_id=u.id
            AND e.idempotency_key='hold:'||u.id::text AND e.kind='hold'
            AND e.hold_delta=0 AND e.memo->>'unlimited'='true')
        AND EXISTS (SELECT FROM ledger_entries e WHERE e.account_id=$1 AND e.call_id=u.id
            AND e.idempotency_key='meter:'||u.id::text AND e.kind='charge'
            AND e.lot_delta=0 AND e.debt_delta=0 AND e.hold_delta=0)
        AND NOT EXISTS (SELECT FROM ledger_entries e WHERE e.call_id=u.id
            AND (e.account_id<>$1 OR e.lot_delta<>0 OR e.debt_delta<>0 OR e.kind NOT IN ('hold','hold_release','charge')))) clean
FROM usage_rows u JOIN calls c ON c.id=u.id JOIN grants g ON g.id=c.grant_id
WHERE u.account_id=$1 AND u.waived AND u.stamp<$3::text::timestamptz ORDER BY u.id
"#
);

pub(crate) async fn settlement(
    pool: &PgPool,
    actor: &str,
    request: &str,
    event: &str,
) -> LResult<Value> {
    let mut tx = pool.begin().await?;
    let account: Uuid = sqlx::query_scalar(
        "SELECT id FROM billing_accounts WHERE owner_kind='person' AND owner_ref=$1 FOR UPDATE",
    )
    .bind(actor)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(LedgerError::NotFound)?;
    if request != "preview" {
        if let Some(mut receipt) = sqlx::query_scalar::<_,Value>("SELECT memo->'receipt' FROM ledger_entries WHERE account_id=$1 AND kind='charge' AND memo->>'historical_batch'=$2 LIMIT 1")
            .bind(account).bind(request).fetch_optional(&mut *tx).await? {
            receipt["replayed"] = json!(true);
            return Ok(receipt);
        }
    }
    let available: i64 = sqlx::query_scalar(include_str!("available.sql"))
        .bind(account)
        .fetch_one(&mut *tx)
        .await?;
    let rows = sqlx::query(CANDIDATES)
        .bind(account)
        .bind(actor)
        .bind(CUTOFF)
        .fetch_all(&mut *tx)
        .await?;
    let mut calls = Vec::new();
    let mut debit = 0i64;
    let mut missing = 0;
    let mut ambiguous = 0;
    for row in rows {
        if row.get::<Option<bool>, _>("clean") != Some(true) {
            ambiguous += 1;
            continue;
        }
        let raw = row
            .get::<Option<String>, _>("usage_raw")
            .unwrap_or_default();
        let parsed = usage::parse(&raw).ok().and_then(|u| u.cost_usd);
        let Some(cost) = row.get::<Option<i64>, _>("cost") else {
            missing += 1;
            continue;
        };
        if parsed.is_none()
            || parsed != row.get::<Option<String>, _>("signal")
            || parsed != row.get::<Option<String>, _>("cost_signal")
            || raw
                .split(',')
                .filter(|s| s.split('=').next().unwrap_or("").trim() == "cost_usd")
                .count()
                != 1
        {
            ambiguous += 1;
            continue;
        }
        debit = debit
            .checked_add(2 * cost)
            .ok_or(LedgerError::Conflict("batch_overflow"))?;
        calls.push((row.get::<Uuid, _>("id"), 2 * cost));
    }
    let batch = params_hash(&json!([
        "historical-v1",
        actor,
        account,
        CUTOFF,
        available,
        calls,
        missing,
        ambiguous
    ]));
    let mut receipt = json!({"owner":actor,"batch":batch,"cutoff":CUTOFF,"count":calls.len(),
        "missing":missing,"ambiguous":ambiguous,"available":available.to_string(),
        "cost":(debit/2).to_string(),"debit":debit.to_string(),"applied":false,"replayed":false});
    if request == "preview" {
        return Ok(receipt);
    }
    if request != batch || calls.is_empty() {
        return Err(LedgerError::Conflict("preview_changed"));
    }
    if available < debit {
        return Err(LedgerError::InsufficientCredit {
            available,
            required: debit,
        });
    }
    receipt["applied"] = json!(true);
    let evidence = json!({"historical_batch":batch,"nip98_event_id":event,"receipt":receipt});
    for (call, amount) in calls {
        if charge(&mut tx, account, call, amount, actor, evidence.clone()).await? != 0 {
            return Err(LedgerError::Conflict("credit_changed"));
        }
    }
    let after: i64 = sqlx::query_scalar(include_str!("available.sql"))
        .bind(account)
        .fetch_one(&mut *tx)
        .await?;
    if after != available - debit {
        return Err(LedgerError::Conflict("credit_changed"));
    }
    tx.commit().await?;
    Ok(receipt)
}
