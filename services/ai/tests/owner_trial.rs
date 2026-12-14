mod common;
use ambulando_ai::ledger::{self, owner_trial::verify};
use uuid::Uuid;
const OWNER: &str = "npub1jss47s4fvv6usl7tn6yp5zamv2u60923ncgfea0e6thkza5p7c3q0afmzy";
const ORIGIN: &str = "https://ambulando-ai.a.otherstuff.ai";

#[tokio::test]
async fn owner_release_is_test_only_bound_to_existing_person_and_never_replenishes() {
    let pool = common::fresh_db().await;
    common::install_tariff(&pool).await;
    let auth = Uuid::new_v4().to_string();
    let other = ledger::ensure_account(&pool, "workspace", OWNER, &[])
        .await
        .unwrap();
    let wrong_id = other.to_string();
    assert!(verify(&pool, "test", ORIGIN, &auth, &wrong_id)
        .await
        .is_err());
    let account = ledger::ensure_account(&pool, "person", OWNER, &[])
        .await
        .unwrap();
    let id = account.to_string();
    for (mode, origin, approval, expected) in [
        ("test", ORIGIN, auth.as_str(), wrong_id.as_str()),
        ("live", ORIGIN, &auth, &id),
        ("test", "https://other.invalid", &auth, &id),
        ("test", ORIGIN, "invalid", &id),
        ("test", ORIGIN, "00000000-0000-0000-0000-000000000000", &id),
    ] {
        assert!(verify(&pool, mode, origin, approval, expected)
            .await
            .is_err());
    }
    assert_eq!(
        ledger::projection(&pool, account).await.unwrap()["trial"]["pico_usd"],
        "0"
    );
    common::purchased(&pool, account, 2500, "existing").await;
    let run = || verify(&pool, "test", ORIGIN, &auth, &id);
    let (a, b) = tokio::join!(run(), run());
    a.unwrap();
    b.unwrap();
    let p = ledger::projection(&pool, account).await.unwrap();
    assert_eq!(p["trial"]["pico_usd"], "1000000000000000");
    assert_eq!(p["available"]["pico_usd"], "1025000000000000");
    assert_eq!(
        ledger::projection(&pool, other).await.unwrap()["available"]["pico_usd"],
        "0"
    );
    assert!(
        verify(&pool, "test", ORIGIN, &Uuid::new_v4().to_string(), &id)
            .await
            .is_err()
    );
    ledger::reverse(&pool, "test-reversal", "test:owner-trial:v1", 500, "test")
        .await
        .unwrap();
    run().await.unwrap();
    assert_eq!(
        ledger::projection(&pool, account).await.unwrap()["trial"]["pico_usd"],
        "995000000000000"
    );
    assert_eq!(ledger::audit(&pool).await.unwrap()["ok"], true);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ledger_entries WHERE kind='allocation' AND actor='release:owner-trial:v1'").fetch_one(&pool).await.unwrap();
    assert_eq!(count, 1);
}
