#![allow(dead_code)]
use ambulando_ai::{ledger, usage::Tariff};
use sqlx::{Connection, PgPool};
use uuid::Uuid;

pub async fn fresh_db() -> PgPool {
    let base = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL (run scripts/test-with-postgres.sh)");
    let name = format!("t_{}", Uuid::new_v4().simple());
    let mut admin = sqlx::PgConnection::connect(&base).await.unwrap();
    sqlx::query(&format!("CREATE DATABASE {name}")).execute(&mut admin).await.unwrap();
    let url = format!("{}/{}", base.rsplit_once('/').unwrap().0, name);
    let pool = sqlx::postgres::PgPoolOptions::new().max_connections(40).connect(&url).await.unwrap();
    ambulando_ai::MIGRATOR.run(&pool).await.unwrap();
    pool
}

pub fn npub(keys: &nostr::key::Keys) -> String {
    use nostr::nips::nip19::ToBech32;
    keys.public_key().to_bech32().unwrap()
}

pub const MODEL: &str = "gpt-oss-120b";

pub fn tariff() -> Tariff {
    // Fixture prices only (not a real Tinfoil tariff): 0.3 µUSD/input token, 1.2 µUSD/output token.
    Tariff { id: "gpt-oss-120b@fixture-1".into(), model: MODEL.into(), input: 300_000, cached_input: Some(30_000), output: 1_200_000, max_output_tokens: 4096 }
}

pub async fn install_tariff(pool: &PgPool) {
    ledger::create_tariff(pool, &tariff(), "fixture", "test").await.unwrap();
    ledger::activate_tariff(pool, MODEL, Some(&tariff().id), "test").await.unwrap();
}

pub async fn purchased(pool: &PgPool, account: Uuid, cents: i64, r: &str) -> serde_json::Value {
    ledger::allocate(pool, ledger::Allocation { source_ref: r.into(), account_id: account, kind: "purchased".into(), amount_cents: cents, period_start: None, period_end: None, evidence: serde_json::json!({"mode": "test"}) }, "allocator", "test").await.unwrap()
}

pub struct Payer {
    pub keys: nostr::key::Keys,
    pub npub: String,
    pub account: Uuid,
}

pub async fn payer(pool: &PgPool) -> Payer {
    let keys = nostr::key::Keys::generate();
    let npub = npub(&keys);
    let account = ledger::ensure_account(pool, "person", &npub, &[]).await.unwrap();
    Payer { keys, npub, account }
}

pub async fn grant(pool: &PgPool, p: &Payer, agent: &str) -> Uuid {
    let id = Uuid::new_v4();
    ledger::create_grant(pool, ledger::NewGrant { grant_id: id, account_id: p.account, payer_npub: p.npub.clone(), agent_npub: agent.into(), workspace_id: None, expires_at: None, evidence: serde_json::json!({}) }).await.unwrap();
    id
}
