mod common;

use ambulando_ai::ledger::{self, AdmitRequest, LedgerError, Outcome};
use ambulando_ai::money::{ADMISSION_MIN, PICO_PER_CENT};
use chrono::{Duration, Utc};
use common::*;
use serde_json::json;
use uuid::Uuid;

async fn available(pool: &sqlx::PgPool, account: Uuid) -> i64 {
    ledger::projection(pool, account).await.unwrap()["available"]["pico_usd"].as_str().unwrap().parse().unwrap()
}

fn req<'a>(call: Uuid, grant: Uuid, agent: &'a str) -> AdmitRequest<'a> {
    AdmitRequest { call_id: call, grant_id: grant, agent_npub: agent, model: MODEL, upstream_host: "inference.tinfoil.sh", path: "/v1/chat/completions", ciphertext_sha256: "00" }
}

#[tokio::test]
async fn concurrent_admission_never_oversubscribes_the_gate() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "stripe:cs_1:topup").await;
    // USD 25 / USD 0.21 = 119 concurrent admissions.
    let mut handles = vec![];
    for _ in 0..140 {
        let (pool, agent) = (pool.clone(), agent.clone());
        handles.push(tokio::spawn(async move { ledger::admit(&pool, req(Uuid::new_v4(), g, &agent)).await.is_ok() }));
    }
    let mut ok = 0;
    for h in handles {
        if h.await.unwrap() {
            ok += 1;
        }
    }
    assert_eq!(ok, 119);
    let avail = available(&pool, p.account).await;
    assert_eq!(avail, 2500 * PICO_PER_CENT - 119 * ADMISSION_MIN);
    assert!(avail < ADMISSION_MIN && avail >= 0);
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn below_gate_and_zero_block_with_topup_offer() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    match ledger::admit(&pool, req(Uuid::new_v4(), g, &agent)).await {
        Err(LedgerError::InsufficientCredit { available }) => assert_eq!(available, 0),
        other => panic!("expected insufficient credit, got {:?}", other.err()),
    }
    let proj = ledger::projection(&pool, p.account).await.unwrap();
    assert_eq!(proj["admission"]["state"], "insufficient_credit");
    assert_eq!(proj["topup_options_usd_cents"], json!([2500, 5000]));
}

#[tokio::test]
async fn settlement_spends_monthly_first_then_purchased_and_overrun_becomes_debt() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    let start = Utc::now() - Duration::days(1);
    ledger::allocate(&pool, ledger::Allocation { source_ref: "stripe:invoice:in_1:ai".into(), account_id: p.account, kind: "monthly_included".into(), amount_cents: 5000, period_start: Some(start), period_end: Some(start + Duration::days(30)), evidence: json!({"mode": "test"}) }, "allocator", "test").await.unwrap();
    purchased(&pool, p.account, 2500, "stripe:cs_2:topup").await;

    let c1 = Uuid::new_v4();
    ledger::admit(&pool, req(c1, g, &agent)).await.unwrap();
    ledger::mark_dispatched(&pool, c1).await.unwrap();
    // 1000 prompt + 500 completion = 0.0003 + 0.0006 = USD 0.0009
    match ledger::finish(&pool, c1, Some("prompt=1000,completion=500,total=1500,model=test-model,cost_usd=0.00045"), Some(200), None).await.unwrap() {
        Outcome::Settled { charge } => assert_eq!(charge, 1000 * 300_000 + 500 * 1_200_000),
        Outcome::Pending { reason } => panic!("{reason}"),
    }
    let proj = ledger::projection(&pool, p.account).await.unwrap();
    assert_eq!(proj["purchased"]["pico_usd"], (2500 * PICO_PER_CENT).to_string());
    assert_eq!(proj["monthly_included"]["pico_usd"], (5000 * PICO_PER_CENT - 900_000_000).to_string());
    let receipt = ledger::call_receipt(&pool, c1).await.unwrap();
    assert_eq!(receipt["state"], "settled");
    assert_eq!(receipt["provider_cost_signal_usd"], "0.00045");

    // Overrun: a large completion exceeding all credit records debt and blocks admission.
    let c2 = Uuid::new_v4();
    ledger::admit(&pool, req(c2, g, &agent)).await.unwrap();
    ledger::mark_dispatched(&pool, c2).await.unwrap();
    let big = "prompt=300000000,completion=10,model=test-model"; // USD 90 input
    matches!(ledger::finish(&pool, c2, Some(big), Some(200), None).await.unwrap(), Outcome::Settled { .. });
    let proj = ledger::projection(&pool, p.account).await.unwrap();
    assert_eq!(proj["admission"]["state"], "debt");
    assert!(matches!(ledger::admit(&pool, req(Uuid::new_v4(), g, &agent)).await, Err(LedgerError::AccountDebt { .. })));
    // The next top-up repays debt first.
    purchased(&pool, p.account, 5000, "stripe:cs_3:topup").await;
    let proj = ledger::projection(&pool, p.account).await.unwrap();
    assert_eq!(proj["debt"]["pico_usd"], "0");
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn uncertain_usage_stays_pending_with_hold_until_reviewed() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "r1").await;
    for (usage, failure, reason) in [
        (None, None, "missing_usage"),
        (Some("prompt=1,completion=1,model=other"), None, "usage_model_mismatch"),
        (Some("prompt=1,completion=1,model=test-model,web_search_calls=2"), None, "unpriced_web_search"),
        (Some("garbage"), None, "malformed_usage"),
        (Some("prompt=1,completion=1,model=test-model"), Some("drain_timeout"), "drain_timeout"),
    ] {
        let c = Uuid::new_v4();
        ledger::admit(&pool, req(c, g, &agent)).await.unwrap();
        ledger::mark_dispatched(&pool, c).await.unwrap();
        match ledger::finish(&pool, c, usage, Some(200), failure).await.unwrap() {
            Outcome::Pending { reason: r } => assert_eq!(r, reason),
            Outcome::Settled { .. } => panic!("must not settle {usage:?}"),
        }
        // Not releasable as unsent once dispatched.
        assert!(ledger::release_undispatched(&pool, c, "x").await.is_err());
    }
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT - 5 * ADMISSION_MIN);
    let pending = ledger::pending_calls(&pool).await.unwrap();
    assert_eq!(pending.len(), 5);
    let id: Uuid = pending[0]["call_id"].as_str().unwrap().parse().unwrap();
    assert!(ledger::resolve(&pool, id, "admin", "settle", Some("prompt=10,completion=10,model=test-model"), "").await.is_err());
    let r = ledger::resolve(&pool, id, "admin", "settle", Some("prompt=10,completion=10,model=test-model"), "matched provider dashboard").await.unwrap();
    assert_eq!(r["state"], "settled");
    let id2: Uuid = pending[1]["call_id"].as_str().unwrap().parse().unwrap();
    assert_eq!(ledger::resolve(&pool, id2, "admin", "write_off", None, "provider confirms no record").await.unwrap()["state"], "resolved_written_off");
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn duplicate_call_id_never_redispatches() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "r1").await;
    let c = Uuid::new_v4();
    ledger::admit(&pool, req(c, g, &agent)).await.unwrap();
    let mut handles = vec![];
    for _ in 0..10 {
        let (pool, agent) = (pool.clone(), agent.clone());
        handles.push(tokio::spawn(async move { ledger::admit(&pool, req(c, g, &agent)).await }));
    }
    for h in handles {
        assert!(matches!(h.await.unwrap(), Err(LedgerError::CallReplayed(_))));
    }
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT - ADMISSION_MIN);
}

#[tokio::test]
async fn grants_are_bound_to_agent_and_revocation_is_immediate() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let other = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "r1").await;
    assert!(matches!(ledger::admit(&pool, req(Uuid::new_v4(), g, &other)).await, Err(LedgerError::GrantInvalid("grant_not_for_agent"))));
    ledger::revoke_grant(&pool, g, &p.npub, json!({})).await.unwrap();
    assert!(matches!(ledger::admit(&pool, req(Uuid::new_v4(), g, &agent)).await, Err(LedgerError::GrantInvalid("grant_revoked"))));
    // Another person's account cannot be granted or revoked.
    let stranger = payer(&pool).await;
    let r = ledger::create_grant(&pool, ledger::NewGrant { grant_id: Uuid::new_v4(), account_id: p.account, payer_npub: stranger.npub.clone(), agent_npub: agent.clone(), workspace_id: None, expires_at: None, evidence: json!({}) }).await;
    assert!(matches!(r, Err(LedgerError::Forbidden)));
    let expired = Uuid::new_v4();
    ledger::create_grant(&pool, ledger::NewGrant { grant_id: expired, account_id: p.account, payer_npub: p.npub.clone(), agent_npub: agent.clone(), workspace_id: None, expires_at: Some(Utc::now() - Duration::seconds(1)), evidence: json!({}) }).await.unwrap();
    assert!(matches!(ledger::admit(&pool, req(Uuid::new_v4(), expired, &agent)).await, Err(LedgerError::GrantInvalid("grant_expired"))));
    // Same grant id with different terms conflicts; identical replays.
    let gid = Uuid::new_v4();
    let mk = |a: &str| ledger::NewGrant { grant_id: gid, account_id: p.account, payer_npub: p.npub.clone(), agent_npub: a.into(), workspace_id: None, expires_at: None, evidence: json!({}) };
    ledger::create_grant(&pool, mk(&agent)).await.unwrap();
    ledger::create_grant(&pool, mk(&agent)).await.unwrap();
    assert!(matches!(ledger::create_grant(&pool, mk(&other)).await, Err(LedgerError::Conflict("grant_conflict"))));
}

#[tokio::test]
async fn allocations_are_idempotent_mode_checked_and_monthly_once_per_period() {
    let pool = fresh_db().await;
    let p = payer(&pool).await;
    let a1 = purchased(&pool, p.account, 2500, "stripe:cs_9:topup").await;
    let a2 = purchased(&pool, p.account, 2500, "stripe:cs_9:topup").await;
    assert_eq!(a1["lot_id"], a2["lot_id"]);
    assert_eq!(a2["replayed"], true);
    let conflict = ledger::allocate(&pool, ledger::Allocation { source_ref: "stripe:cs_9:topup".into(), account_id: p.account, kind: "purchased".into(), amount_cents: 5000, period_start: None, period_end: None, evidence: json!({"mode": "test"}) }, "a", "test").await;
    assert!(matches!(conflict, Err(LedgerError::Conflict("allocation_conflict"))));
    let bad_amount = ledger::allocate(&pool, ledger::Allocation { source_ref: "x".into(), account_id: p.account, kind: "purchased".into(), amount_cents: 1000, period_start: None, period_end: None, evidence: json!({"mode": "test"}) }, "a", "test").await;
    assert!(matches!(bad_amount, Err(LedgerError::BadRequest(_))));
    let live_in_test = ledger::allocate(&pool, ledger::Allocation { source_ref: "y".into(), account_id: p.account, kind: "purchased".into(), amount_cents: 2500, period_start: None, period_end: None, evidence: json!({"mode": "live"}) }, "a", "test").await;
    assert!(matches!(live_in_test, Err(LedgerError::BadRequest(_))));
    let start = Utc::now();
    let monthly = |r: &str| ledger::Allocation { source_ref: r.into(), account_id: p.account, kind: "monthly_included".into(), amount_cents: 5000, period_start: Some(start), period_end: Some(start + Duration::days(30)), evidence: json!({"mode": "test"}) };
    ledger::allocate(&pool, monthly("stripe:invoice:in_a:ai"), "a", "test").await.unwrap();
    assert!(matches!(ledger::allocate(&pool, monthly("stripe:invoice:in_b:ai"), "a", "test").await, Err(LedgerError::Conflict(_))));
    assert_eq!(available(&pool, p.account).await, 7500 * PICO_PER_CENT);
}

#[tokio::test]
async fn expired_monthly_credit_is_unavailable_and_purchased_carries_forward() {
    let pool = fresh_db().await;
    let p = payer(&pool).await;
    let start = Utc::now() - Duration::days(31);
    ledger::allocate(&pool, ledger::Allocation { source_ref: "m-old".into(), account_id: p.account, kind: "monthly_included".into(), amount_cents: 5000, period_start: Some(start), period_end: Some(start + Duration::days(30)), evidence: json!({"mode": "test"}) }, "a", "test").await.unwrap();
    purchased(&pool, p.account, 2500, "p1").await;
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT);
    assert_eq!(ledger::expire_sweep(&pool).await.unwrap(), 1);
    assert_eq!(ledger::expire_sweep(&pool).await.unwrap(), 0);
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT);
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn startup_recovery_releases_undispatched_and_marks_dispatched_pending() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "r1").await;
    let (held, sent) = (Uuid::new_v4(), Uuid::new_v4());
    ledger::admit(&pool, req(held, g, &agent)).await.unwrap();
    ledger::admit(&pool, req(sent, g, &agent)).await.unwrap();
    ledger::mark_dispatched(&pool, sent).await.unwrap();
    assert_eq!(ledger::recover(&pool).await.unwrap(), (1, 1));
    assert_eq!(ledger::call_receipt(&pool, held).await.unwrap()["state"], "released");
    assert_eq!(ledger::call_receipt(&pool, sent).await.unwrap()["state"], "pending_reconcile");
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT - ADMISSION_MIN);
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn reversal_removes_unspent_and_turns_spent_portion_into_debt() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "stripe:cs_r:topup").await;
    let c = Uuid::new_v4();
    ledger::admit(&pool, req(c, g, &agent)).await.unwrap();
    ledger::mark_dispatched(&pool, c).await.unwrap();
    ledger::finish(&pool, c, Some("prompt=4000000,completion=0,model=test-model"), Some(200), None).await.unwrap(); // USD 1.20
    let r = ledger::reverse(&pool, "stripe:refund:re_1", "stripe:cs_r:topup", 2500, "allocator").await.unwrap();
    assert_eq!(r["removed"]["pico_usd"], (2380 * PICO_PER_CENT).to_string());
    assert_eq!(r["debt_added"]["pico_usd"], (120 * PICO_PER_CENT).to_string());
    let again = ledger::reverse(&pool, "stripe:refund:re_1", "stripe:cs_r:topup", 2500, "allocator").await.unwrap();
    assert_eq!(again["replayed"], true);
    assert!(ledger::reverse(&pool, "stripe:refund:re_2", "stripe:cs_r:topup", 100, "allocator").await.is_err());
    assert_eq!(ledger::projection(&pool, p.account).await.unwrap()["admission"]["state"], "debt");
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn ledger_history_and_tariffs_are_immutable() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    purchased(&pool, p.account, 2500, "r1").await;
    assert!(sqlx::query("UPDATE ledger_entries SET lot_delta = 0").execute(&pool).await.is_err());
    assert!(sqlx::query("DELETE FROM ledger_entries").execute(&pool).await.is_err());
    assert!(sqlx::query("UPDATE tariffs SET output_pico_per_token = 0").execute(&pool).await.is_err());
    let mut changed = tariff();
    changed.output += 1;
    assert!(matches!(ledger::create_tariff(&pool, &changed, "", "t").await, Err(LedgerError::Conflict("tariff_conflict"))));
}

#[tokio::test]
async fn racing_call_id_from_two_agents_leaks_no_receipt_to_the_loser() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let (pa, pb) = (payer(&pool).await, payer(&pool).await);
    purchased(&pool, pa.account, 2500, "a").await;
    purchased(&pool, pb.account, 2500, "b").await;
    let (agent_a, agent_b) = (npub(&nostr::key::Keys::generate()), npub(&nostr::key::Keys::generate()));
    let (ga, gb) = (grant(&pool, &pa, &agent_a).await, grant(&pool, &pb, &agent_b).await);
    for _ in 0..20 {
        let call = Uuid::new_v4();
        let (p1, p2, a1, a2) = (pool.clone(), pool.clone(), agent_a.clone(), agent_b.clone());
        let h1 = tokio::spawn(async move { ledger::admit(&p1, req(call, ga, &a1)).await });
        let h2 = tokio::spawn(async move { ledger::admit(&p2, req(call, gb, &a2)).await });
        let (r1, r2) = (h1.await.unwrap(), h2.await.unwrap());
        assert!(r1.is_ok() ^ r2.is_ok(), "exactly one admission wins");
        for r in [r1, r2] {
            match r {
                Ok(_) => {}
                Err(LedgerError::Conflict("call_id_unavailable")) => {}
                Err(other) => panic!("loser must get a neutral conflict, got {other:?}"),
            }
        }
    }
}
