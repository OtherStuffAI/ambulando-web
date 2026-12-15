mod common;

use ambulando_ai::ledger::{self, AdmitRequest, LedgerError, Outcome};
use ambulando_ai::money::PICO_PER_CENT;
const FIXTURE_HOLD: i64 = 131_072 * 300_000 + 4096 * 1_200_000;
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
    // Leave exactly five reservations plus change by reversing the rest.
    ledger::reverse(&pool, "reversal", "stripe:cs_1:topup", 2475, "allocator").await.unwrap();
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
    assert_eq!(ok, 5);
    let avail = available(&pool, p.account).await;
    assert_eq!(avail, 25 * PICO_PER_CENT - 5 * FIXTURE_HOLD);
    assert!(avail < FIXTURE_HOLD && avail >= 0);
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
        Err(LedgerError::InsufficientCredit { available, required: FIXTURE_HOLD }) => assert_eq!(available, 0),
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
    match ledger::finish(&pool, c1, Some("prompt=1000,completion=500,total=1500,model=gpt-oss-120b,cost_usd=0.00045"), Some(200), None).await.unwrap() {
        Outcome::Settled { charge } => assert_eq!(charge, 1000 * 300_000 + 500 * 1_200_000),
        Outcome::Pending { reason } => panic!("{reason}"),
    }
    let proj = ledger::projection(&pool, p.account).await.unwrap();
    assert_eq!(proj["purchased"]["pico_usd"], (2500 * PICO_PER_CENT).to_string());
    assert_eq!(proj["monthly_included"]["pico_usd"], (5000 * PICO_PER_CENT - 900_000_000).to_string());
    let receipt = ledger::call_receipt(&pool, c1).await.unwrap();
    assert_eq!(receipt["state"], "settled");
    assert_eq!(receipt["provider_cost_signal_usd"], "0.00045");

    // Credit reversed after dispatch can still leave debt.
    let c2 = Uuid::new_v4();
    ledger::admit(&pool, req(c2, g, &agent)).await.unwrap();
    ledger::mark_dispatched(&pool, c2).await.unwrap();
    ledger::reverse(&pool, "refund1", "stripe:cs_2:topup", 2500, "allocator").await.unwrap();
    ledger::reverse(&pool, "refund2", "stripe:invoice:in_1:ai", 5000, "allocator").await.unwrap();
    let big = "prompt=10000,completion=10,model=gpt-oss-120b";
    assert!(matches!(ledger::finish(&pool, c2, Some(big), Some(200), None).await.unwrap(), Outcome::Settled { .. }));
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
        (Some("prompt=1,completion=1,model=gpt-oss-120b,web_search_calls=2"), None, "unpriced_web_search"),
        (Some("garbage"), None, "malformed_usage"),
        (Some("prompt=1,completion=1,model=gpt-oss-120b"), Some("drain_timeout"), "drain_timeout"),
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
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT - 5 * FIXTURE_HOLD);
    let pending = ledger::pending_calls(&pool).await.unwrap();
    assert_eq!(pending.len(), 5);
    let id: Uuid = pending[0]["call_id"].as_str().unwrap().parse().unwrap();
    assert!(ledger::resolve(&pool, id, "admin", "settle", Some("prompt=10,completion=10,model=gpt-oss-120b"), "").await.is_err());
    let r = ledger::resolve(&pool, id, "admin", "settle", Some("prompt=10,completion=10,model=gpt-oss-120b"), "matched provider dashboard").await.unwrap();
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
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT - FIXTURE_HOLD);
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
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT - FIXTURE_HOLD);
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn reversal_removes_unspent_and_turns_spent_portion_into_debt() {
    let pool = fresh_db().await;
    let t = ambulando_ai::usage::Tariff { input: 12_000_000, ..tariff() };
    ledger::create_tariff(&pool, &t, "fixture", "test").await.unwrap();
    ledger::activate_tariff(&pool, MODEL, Some(&t.id), "test").await.unwrap();
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "stripe:cs_r:topup").await;
    let c = Uuid::new_v4();
    ledger::admit(&pool, req(c, g, &agent)).await.unwrap();
    ledger::mark_dispatched(&pool, c).await.unwrap();
    ledger::finish(&pool, c, Some("prompt=100000,completion=0,model=gpt-oss-120b"), Some(200), None).await.unwrap(); // USD 1.20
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

fn proposed(raw: &str) -> ambulando_ai::usage::Tariff {
    let fixture: serde_json::Value = serde_json::from_str(raw).unwrap();
    let t = &fixture["tariff"];
    ambulando_ai::usage::Tariff {
        id: t["id"].as_str().unwrap().into(),
        model: t["model"].as_str().unwrap().into(),
        input: t["input_pico_per_token"].as_i64().unwrap(),
        cached_input: t["cached_input_pico_per_token"].as_i64(),
        output: t["output_pico_per_token"].as_i64().unwrap(),
        max_output_tokens: t["max_output_tokens"].as_i64().unwrap().try_into().unwrap(),
    }
}

#[tokio::test]
async fn model_holds_compete_and_review_uses_frozen_cached_rates() {
    let pool = fresh_db().await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "multi").await;
    let kimi = proposed(include_str!("../tariffs/tinfoil-kimi-k3-1-pro-2026-12-12.json"));
    let glm = proposed(include_str!("../tariffs/tinfoil-glm-5-3-2026-12-12.json"));
    let flash = proposed(include_str!("../tariffs/tinfoil-deepseek-v4-1-flash-2026-12-12.json"));
    for (t, input, cached, output) in [
        (&kimi, 8_000_000, 800_000, 40_000_000),
        (&glm, 3_600_000, 900_000, 11_500_000),
        (&flash, 1_200_000, 20_000, 2_900_000),
    ] {
        assert_eq!((t.input, t.cached_input, t.output), (input, Some(cached), output));
        assert_eq!(t.hold(), Some(1_048_576 * input + 8192 * output));
        ledger::create_tariff(&pool, t, "fixture", "test").await.unwrap();
        ledger::activate_tariff(&pool, &t.model, Some(&t.id), "test").await.unwrap();
    }
    assert_eq!(ledger::active_tariffs(&pool).await.unwrap().len(), 3);
    let mut jobs = vec![];
    for _ in 0..8 {
        let (pool, agent, model) = (pool.clone(), agent.clone(), kimi.model.clone());
        jobs.push(tokio::spawn(async move {
            let id = Uuid::new_v4();
            ledger::admit(&pool, AdmitRequest { model: &model, ..req(id, g, &agent) }).await.map(|_| id)
        }));
    }
    let held = kimi.hold().unwrap();
    let remaining = 2500 * PICO_PER_CENT - 2 * held;
    let mut calls = vec![];
    for job in jobs {
        match job.await.unwrap() {
            Ok(id) => calls.push(id),
            Err(LedgerError::InsufficientCredit { available, required }) => assert_eq!((available, required), (remaining, held)),
            Err(e) => panic!("{e:?}"),
        }
    }
    assert_eq!(calls.len(), 2);
    let third = Uuid::new_v4();
    ledger::admit(&pool, AdmitRequest { model: &glm.model, ..req(third, g, &agent) }).await.unwrap();
    assert_eq!(available(&pool, p.account).await, remaining - glm.hold().unwrap());
    ledger::release_undispatched(&pool, third, "cancel").await.unwrap();
    for &id in &calls {
        ledger::mark_dispatched(&pool, id).await.unwrap();
    }
    let mut replacement = kimi.clone();
    replacement.id.push_str("-new");
    replacement.cached_input = Some(1);
    ledger::create_tariff(&pool, &replacement, "fixture", "test").await.unwrap();
    ledger::activate_tariff(&pool, &kimi.model, Some(&replacement.id), "test").await.unwrap();
    let wrong = "model=glm-5-3,prompt=10,completion=2";
    let actual = "model=kimi-k3-1-pro,prompt=10,cached_prompt_tokens=6,uncached_prompt_tokens=4,completion=2";
    let cost = 4 * 8_000_000 + 6 * 800_000 + 2 * 40_000_000;
    assert!(matches!(ledger::finish(&pool, calls[0], Some(wrong), Some(200), None).await.unwrap(), Outcome::Pending { .. }));
    assert!(ledger::resolve(&pool, calls[0], "admin", "settle", Some(wrong), "review").await.is_err());
    assert_eq!(available(&pool, p.account).await, remaining);
    ledger::resolve(&pool, calls[0], "admin", "settle", Some(actual), "verified receipt").await.unwrap();
    assert!(matches!(ledger::finish(&pool, calls[1], Some(actual), Some(200), None).await.unwrap(), Outcome::Settled { charge } if charge == cost));
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT - 2 * cost);
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn legacy_activation_without_known_limits_cannot_admit() {
    let pool = fresh_db().await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "legacy").await;
    let mut t = tariff();
    t.model = "unknown".into();
    ledger::create_tariff(&pool, &t, "fixture", "test").await.unwrap();
    assert!(ledger::activate_tariff(&pool, &t.model, Some(&t.id), "test").await.is_err());
    sqlx::query("INSERT INTO tariff_activations (model, tariff_id, activated_by) VALUES ($1,$2,'legacy')")
        .bind(&t.model).bind(&t.id).execute(&pool).await.unwrap();
    assert!(ledger::active_tariffs(&pool).await.unwrap().is_empty());
    let request = AdmitRequest { model: &t.model, ..req(Uuid::new_v4(), g, &agent) };
    assert!(matches!(ledger::admit(&pool, request).await, Err(LedgerError::ModelNotPriced)));
    assert_eq!(available(&pool, p.account).await, 2500 * PICO_PER_CENT);
}

#[tokio::test]
async fn historical_zero_holds_settle_but_new_personal_calls_are_billed() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let owner = npub(&nostr::key::Keys::generate());
    let owner = owner.as_str();
    let agent = npub(&nostr::key::Keys::generate());
    let account = ledger::ensure_account(&pool, "person", owner, &[]).await.unwrap();
    let workspace = ledger::ensure_account(&pool, "workspace", owner, &[owner.into()]).await.unwrap();
    let grant_for = |account_id| ledger::create_grant(&pool, ledger::NewGrant {
        grant_id: Uuid::new_v4(), account_id, payer_npub: owner.into(), agent_npub: agent.clone(),
        workspace_id: None, expires_at: None, evidence: json!({}),
    });
    let id = |v: serde_json::Value| Uuid::parse_str(v["grant_id"].as_str().unwrap()).unwrap();
    let g = id(grant_for(account).await.unwrap());
    let wg = id(grant_for(workspace).await.unwrap());
    let projection = ledger::projection(&pool, account).await.unwrap();
    assert_eq!(projection["unlimited"], false);
    assert_ne!(projection["admission"]["minimum"]["pico_usd"], "0");
    assert_eq!(projection["admission"]["state"], "insufficient_credit");
    assert_eq!(ledger::projection(&pool, workspace).await.unwrap()["unlimited"], false);
    assert!(matches!(ledger::admit(&pool, req(Uuid::new_v4(), wg, &agent)).await, Err(LedgerError::InsufficientCredit { .. })));
    assert!(matches!(ledger::admit(&pool, req(Uuid::new_v4(), g, owner)).await, Err(LedgerError::GrantInvalid(_))));
    let states = ledger::agent_status(&pool, &agent).await.unwrap();
    let active = states["grants"].as_array().unwrap().iter().find(|v| v["grant_id"] == g.to_string()).unwrap();
    assert_eq!(active["unlimited"], false);
    assert_eq!(active["available_at_least_gate"], false);
    let usage = "prompt=100,completion=20,model=gpt-oss-120b,cost_usd=0.000027";
    for reviewed in [false, true] {
        if reviewed {
            purchased(&pool, account, 2500, "retained").await;
        }
        let call = Uuid::new_v4();
        // Reproduce an in-flight pre-upgrade reservation and its immutable authorization.
        sqlx::query("INSERT INTO calls (id,account_id,grant_id,agent_npub,model,tariff_id,upstream_host,path,hold_amount,ciphertext_sha256,state)
            VALUES ($1,$2,$3,$4,$5,$6,'fixture','/',0,'00','held')")
            .bind(call).bind(account).bind(g).bind(&agent).bind(MODEL).bind(tariff().id).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO ledger_entries (account_id,call_id,kind,idempotency_key,actor,memo)
            VALUES ($1,$2,'hold',$3,$4,$5)").bind(account).bind(call).bind(format!("hold:{call}")).bind(&agent)
            .bind(json!({"unlimited":true})).execute(&pool).await.unwrap();
        ledger::mark_dispatched(&pool, call).await.unwrap();
        if reviewed {
            ledger::finish(&pool, call, None, Some(200), None).await.unwrap();
            ledger::resolve(&pool, call, "admin", "settle", Some(usage), "review").await.unwrap();
        } else {
            assert!(matches!(ledger::finish(&pool, call, Some(usage), Some(200), None).await.unwrap(), Outcome::Settled { charge: 0 }));
        }
        let r = ledger::call_receipt(&pool, call).await.unwrap();
        assert_eq!(r["hold"]["pico_usd"], "0");
        assert_eq!(r["charge"]["pico_usd"], "0");
        assert_eq!(r["provider_cost_signal_usd"], "0.000027");
        assert!(matches!(ledger::admit(&pool, req(call, g, &agent)).await, Err(LedgerError::CallReplayed(_))));
    }
    let after = ledger::projection(&pool, account).await.unwrap();
    assert_eq!(after["purchased"]["pico_usd"], (2500 * PICO_PER_CENT).to_string());
    assert_eq!(after["debt"]["pico_usd"], "0");
    let audit = ledger::audit(&pool).await.unwrap();
    assert_eq!(audit["ok"], true);
    assert_eq!(audit["unlimited_accounts"], 0);
    assert_eq!(audit["unlimited_settlements"], 2);
    assert_eq!(audit["unlimited_metered_pico_usd"], "108000000");
    let operator: serde_json::Value = sqlx::query_scalar(ambulando_ai::api::OPERATOR_SQL)
        .bind(Option::<Uuid>::None).fetch_one(&pool).await.unwrap();
    assert_eq!(operator["total"]["retail"], "0");
    assert_eq!(operator["total"]["wholesale"], "54000000");
    assert_eq!(operator["total"]["margin"], "-54000000");
    assert_eq!(operator["total"]["mismatches"], 0);
    let usage: serde_json::Value = sqlx::query_scalar(include_str!("../src/customer.sql"))
        .bind(owner).bind(Option::<i64>::None).bind(10i64).fetch_one(&pool).await.unwrap();
    assert_eq!(usage["unlimited"], false);
    assert_eq!(usage["models"][0]["tokens"], 240);
    assert_eq!(usage["models"][0]["spend"], "0");
    assert_eq!(operator["total"]["waived_metered"], "108000000");
    assert_eq!(operator["total"]["waived_cost"], "54000000");
    assert_eq!(operator["total"]["waived_calls"], 2);
    assert_eq!(operator["total"]["paid_calls"], 0);
    assert_eq!(operator["total"]["paid_off_ratio"], 0);

    // Same owner, paid workspace. Opposite differences cancel only in the total.
    purchased(&pool, workspace, 2500, "workspace-paid").await;
    for cost in ["0.000026", "0.000028", "0.000027"] {
        let call = Uuid::new_v4();
        ledger::admit(&pool, req(call, wg, &agent)).await.unwrap();
        ledger::mark_dispatched(&pool, call).await.unwrap();
        let receipt = format!("prompt=100,completion=20,model=gpt-oss-120b,cost_usd={cost}");
        ledger::finish(&pool, call, Some(&receipt), Some(200), None).await.unwrap();
    }
    sqlx::query("UPDATE calls SET usage=usage-'cost_usd' WHERE account_id=$1")
        .bind(account).execute(&pool).await.unwrap();
    let mixed: serde_json::Value = sqlx::query_scalar(ambulando_ai::api::OPERATOR_SQL)
        .bind(Option::<Uuid>::None).fetch_one(&pool).await.unwrap();
    let total = &mixed["total"];
    assert_eq!(total["paid_calls"], 3);
    assert_eq!(total["paid_retail"], "162000000");
    assert_eq!(total["paid_cost"], "81000000");
    assert_eq!(total["paid_2x_variance"], "0");
    assert_eq!(total["paid_off_ratio"], 2);
    assert_eq!(total["mismatches"], 0);
    assert_eq!(total["waived_missing"], 2);
    assert!(total["waived_cost"].is_null() && total["margin"].is_null());
    let workspace_row = mixed["customers"].as_array().unwrap().iter().find(|r| r["kind"] == "workspace").unwrap();
    assert_eq!(workspace_row["margin"], "81000000");
    assert_eq!(workspace_row["waived_calls"], 0);

    let call = Uuid::new_v4();
    ledger::admit(&pool, req(call, g, &agent)).await.unwrap();
    ledger::mark_dispatched(&pool, call).await.unwrap();
    let receipt = "prompt=100,completion=20,model=gpt-oss-120b,cost_usd=0.000027";
    assert!(matches!(ledger::finish(&pool, call, Some(receipt), Some(200), None).await.unwrap(), Outcome::Settled { charge: 54_000_000 }));
    let report: serde_json::Value = sqlx::query_scalar(include_str!("../src/customer.sql"))
        .bind(owner).bind(Option::<i64>::None).bind(10i64).fetch_one(&pool).await.unwrap();
    assert_eq!(report["models"][0]["spend"], "54000000");
    assert_eq!(report["models"][0]["tokens"], 360);
    assert_eq!(ledger::projection(&pool, account).await.unwrap()["purchased"]["pico_usd"], (2500 * PICO_PER_CENT - 54_000_000).to_string());
    ledger::revoke_grant(&pool, g, owner, json!({})).await.unwrap();
    assert!(matches!(ledger::admit(&pool, req(Uuid::new_v4(), g, &agent)).await, Err(LedgerError::GrantInvalid("grant_revoked"))));
}

#[tokio::test]
async fn review_reuses_only_supported_historical_cached_receipts() {
    let pool = fresh_db().await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "original").await;
    let t = proposed(include_str!("../tariffs/tinfoil-gpt-oss-120b-2026-12-10.json"));
    ledger::create_tariff(&pool, &t, "fixture", "test").await.unwrap();
    ledger::activate_tariff(&pool, MODEL, Some(&t.id), "test").await.unwrap();
    assert_eq!(ledger::admission_minimum(&pool).await.unwrap(), 49_152_000_000);
    for (reason, cost, expected) in [
        ("cached_tokens_without_cached_tariff", "0.000027", true),
        ("cached_tokens_without_cached_tariff", "0.000071", false),
        ("ambiguous_usage", "0.000027", false),
    ] {
        let c = Uuid::new_v4();
        ledger::admit(&pool, req(c, g, &agent)).await.unwrap();
        ledger::mark_dispatched(&pool, c).await.unwrap();
        let raw = format!("prompt=100,completion=20,model=gpt-oss-120b,cached_prompt_tokens=90,uncached_prompt_tokens=10,cost_usd={cost}");
        ledger::finish(&pool, c, Some(&raw), Some(200), Some(reason)).await.unwrap();
        let r = ledger::resolve(&pool, c, "admin", "settle", None, "original receipt").await;
        assert_eq!(r.is_ok(), expected);
        if expected {
            assert_eq!(r.unwrap()["charge"]["pico_usd"], "54000000");
            assert!(ledger::resolve(&pool, c, "admin", "settle", None, "replayed").await.is_err());
        } else {
            assert_eq!(ledger::call_receipt(&pool, c).await.unwrap()["state"], "pending_reconcile");
        }
    }
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn lower_output_budget_is_frozen_and_cannot_hide_a_provider_overrun() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "bounded").await;
    ledger::reverse(&pool, "refund", "bounded", 2496, "test").await.unwrap();
    let id = Uuid::new_v4();
    assert!(matches!(ledger::admit(&pool, req(id, g, &agent)).await, Err(LedgerError::InsufficientCredit { .. })));
    let a = ledger::admit_with_limit(&pool, req(id, g, &agent), Some(10)).await.unwrap();
    assert_eq!(a.tariff.max_output_tokens, 10);
    assert_eq!(available(&pool, p.account).await, 4 * PICO_PER_CENT - 131_072 * 300_000 - 10 * 1_200_000);
    ledger::mark_dispatched(&pool, id).await.unwrap();
    let wrong = "prompt=1,completion=11,model=gpt-oss-120b";
    assert!(matches!(ledger::finish(&pool, id, Some(wrong), Some(200), None).await.unwrap(), Outcome::Pending { .. }));
    assert!(ledger::resolve(&pool, id, "admin", "settle", Some(wrong), "review").await.is_err());
    let audit = ledger::audit(&pool).await.unwrap();
    assert_eq!(audit["pending_reconcile"], 1);
    assert!(audit["oldest_pending_seconds"].as_i64().is_some());
    assert_eq!(audit["held_calls"], 0);
    assert_eq!(audit["dispatched_calls"], 0);
    assert_eq!(audit["ok"], true);
}

#[tokio::test]
async fn receipt_comparison_uses_only_settlements_and_never_rounds_missing_costs() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&nostr::key::Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    purchased(&pool, p.account, 2500, "receipt-test").await;
    let report = || async {
        let rows: serde_json::Value = sqlx::query_scalar(ambulando_ai::api::OPERATOR_SQL)
            .bind(Option::<Uuid>::None).fetch_one(&pool).await.unwrap();
        rows["total"].clone()
    };
    let paid = Uuid::new_v4();
    for (id, cost, failure) in [
        (paid, "2.7000001e-5", None),
        (Uuid::new_v4(), "0.09", Some("drain_timeout")),
        (Uuid::new_v4(), "0.08", Some("drain_timeout")),
    ] {
        ledger::admit(&pool, req(id, g, &agent)).await.unwrap();
        ledger::mark_dispatched(&pool, id).await.unwrap();
        let usage = format!("prompt=100,completion=20,model=gpt-oss-120b,cost_usd={cost}");
        ledger::finish(&pool, id, Some(&usage), Some(200), failure).await.unwrap();
        if cost == "0.08" {
            ledger::resolve(&pool, id, "admin", "write_off", None, "reviewed").await.unwrap();
        }
    }
    let total = report().await;
    assert_eq!(total["pending"], 1);
    assert_eq!(total["written_off"], 1);
    assert_eq!(total["retail"], "54000000");
    assert_eq!(total["wholesale"], "27000001");
    assert_eq!(total["margin"], "26999999");
    assert_eq!(total["paid_2x_variance"], "-2");
    assert_eq!(total["paid_off_ratio"], 1);
    assert_eq!(total["missing"], 0);
    assert_eq!(total["mismatches"], 0);
    // Simulate damaged projections in this disposable database.
    for cost in ["1e-13", "invalid", "-1"] {
        sqlx::query("UPDATE calls SET usage=jsonb_set(usage,'{cost_usd}',to_jsonb($2::text)), charge=NULL WHERE id=$1")
            .bind(paid).bind(cost).execute(&pool).await.unwrap();
        let gap = report().await;
        assert_eq!(gap["retail"], "54000000");
        assert_eq!(gap["missing"], 1);
        assert_eq!(gap["paid_missing"], 1);
        assert_eq!(gap["waived_cost"], "0");
        assert!(gap["paid_off_ratio"].is_null() && gap["paid_2x_variance"].is_null());
        assert_eq!(gap["mismatches"], 1);
        assert!(gap["wholesale"].is_null() && gap["margin"].is_null());
    }
    sqlx::query("UPDATE calls SET state='pending_reconcile' WHERE id=$1").bind(paid).execute(&pool).await.unwrap();
    let inconsistent = report().await;
    assert_eq!(inconsistent["mismatches"], 1);
    assert_eq!(inconsistent["retail"], "0");
    assert_eq!(inconsistent["missing"], 0);
}
