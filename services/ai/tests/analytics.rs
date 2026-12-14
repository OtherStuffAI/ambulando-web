mod common;
use ambulando_ai::auth::testsign;
use common::*;
use nostr::key::Keys;
use serde_json::{json, Value};
use std::time::Duration;

#[tokio::test]
async fn signed_analytics_binary() {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let p = payer(&pool).await;
    let agent = npub(&Keys::generate());
    let g = grant(&pool, &p, &agent).await;
    // Tie timestamps across a page boundary. Costs exceed JS safe integers.
    sqlx::query(r#"INSERT INTO calls(id,account_id,grant_id,agent_npub,model,tariff_id,upstream_host,path,ciphertext_sha256,
        hold_amount,state,charge,usage_raw,usage,finished_at)
        SELECT gen_random_uuid(),$1,$2,$3,CASE WHEN i<=26 THEN $4 ELSE 'other' END,$5,'fixture','/','00',
        CASE WHEN i=27 THEN 0 ELSE 1 END,
        CASE i WHEN 28 THEN 'pending_reconcile' WHEN 29 THEN 'resolved_written_off' ELSE 'settled' END,
        CASE WHEN i<=26 THEN 2 ELSE 0 END,'private-canary',
        CASE WHEN i<28 THEN '{"prompt":10,"completion":3,"cached_prompt":4,"cost_usd":"9008.000000000001"}'::jsonb END,
        CASE WHEN i=30 THEN now()-interval '40 days' WHEN i<=27 THEN now() END
        FROM generate_series(1,30) i"#)
        .bind(p.account).bind(g).bind(&agent).bind(MODEL).bind(tariff().id).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO ledger_entries(account_id,call_id,kind,debt_delta,idempotency_key,actor)
        SELECT account_id,id,'debt',1,gen_random_uuid()::text,'fixture' FROM calls CROSS JOIN generate_series(1,2) WHERE charge=2",
    )
    .execute(&pool)
    .await
    .unwrap();

    let web = Keys::generate();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let base = format!("http://127.0.0.1:{port}");
    let db: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&pool)
        .await
        .unwrap();
    let root = std::env::var("TEST_DATABASE_URL").unwrap();
    let mut service = tokio::process::Command::new(env!("CARGO_BIN_EXE_ambulando-ai"))
        .kill_on_drop(true)
        .env_clear()
        .env(
            "DATABASE_URL",
            format!("{}/{db}", root.rsplit_once('/').unwrap().0),
        )
        .env("REPORTER_NPUBS", npub(&web))
        .env("PORT", port.to_string())
        .env("PUBLIC_BASE_URL", &base)
        .spawn()
        .unwrap();
    let client = reqwest::Client::new();
    for _ in 0..100 {
        if client.get(format!("{base}/health")).send().await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let url = format!("{base}/admin/v1/usage");
    let post = |key: &Keys, q: Value| {
        let body = q.to_string();
        client
            .post(&url)
            .header(
                "authorization",
                testsign::header(
                    key,
                    &url,
                    "POST",
                    body.as_bytes(),
                    chrono::Utc::now().timestamp() as u64,
                ),
            )
            .body(body)
            .send()
    };
    let read = |q| {
        let response = post(&web, q);
        async move {
            response
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    let mut q = json!({"analytics":true,"days":30,"model":null,"owner":null,"agent":null,"status":null,"cursor":null});
    assert_eq!(post(&p.keys, q.clone()).await.unwrap().status(), 403);
    for bad in [
        json!({"sort":"owner"}),
        json!({"dir":"up"}),
        json!({"q":"x".repeat(129)}),
        json!({"from":"2020-01-01"}),
        json!({"days":0,"to":"2026-02-29"}),
        json!({"days":0,"from":"2026-2-01"}),
        json!({"days":0,"from":"2026-02-02","to":"2026-02-01"}),
        json!({"days":2}),
        json!({"days":"30"}),
        json!({"before":null}),
        json!({"status":"held"}),
        json!({"cursor":"bad"}),
    ] {
        let mut invalid = q.clone();
        invalid
            .as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        assert_eq!(post(&web, invalid).await.unwrap().status(), 400);
    }
    let first = read(q.clone()).await;
    assert_eq!(first.as_object().unwrap().len(), 5);
    assert!(!first.to_string().contains("private-canary"));
    assert_eq!(
        first["total"],
        json!({"calls":29,"input":null,"output":null,"retail":"52",
      "cost":"243216000000000027","margin":"-243215999999999975","paid_calls":26,"waived_calls":1,
      "pending":1,"written_off":1,"missing":0,"paid_cost":"234208000000000026","waived_cost":"9008000000000001",
      "paid_off_ratio":26,"paid_2x_variance":"-468416000000000000","mismatches":1})
    );
    assert_eq!(first["models"][0]["model"], MODEL);
    assert_eq!(first["models"][0]["input"], 260);
    assert_eq!(first["models"][0]["output"], 78);
    assert_eq!(
        first["daily"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["calls"].as_u64().unwrap())
            .sum::<u64>(),
        29
    );
    assert_eq!(first["requests"].as_array().unwrap().len(), 25);
    q["cursor"] = first["next_cursor"].clone();
    let second = read(q).await;
    for k in ["total", "models", "daily"] {
        assert_eq!(first[k], second[k]);
    }
    assert!(second["next_cursor"].is_null());
    assert_eq!(second["requests"].as_array().unwrap().len(), 4);
    let mut ids = std::collections::HashSet::new();
    let mut previous = None;
    for r in first["requests"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["requests"].as_array().unwrap())
    {
        assert!(ids.insert(&r["id"]));
        let key = (r["at"].as_str().unwrap(), r["id"].as_str().unwrap());
        assert!(previous.is_none_or(|prior| prior > key));
        previous = Some(key);
        assert_eq!(r.as_object().unwrap().len(), 13);
        for field in [
            "id", "at", "model", "owner", "agent", "status", "input", "output", "cached", "retail",
            "cost", "margin", "tariff",
        ] {
            assert!(r.get(field).is_some());
        }
        assert_eq!(r["agent"], agent);
        assert_eq!(r["owner"], p.npub);
        assert_eq!(r["tariff"], tariff().id);
        assert!(r["at"].as_str().unwrap().ends_with('Z'));
        if r["status"] == "paid" {
            assert_eq!(r["input"], 10);
            assert_eq!(r["output"], 3);
            assert_eq!(r["cached"], 4);
            assert_eq!(r["margin"], "-9007999999999999");
        } else if r["status"] != "waived" {
            assert!(r["retail"].is_null() && r["cost"].is_null() && r["margin"].is_null());
        }
    }
    assert_eq!(
        read(json!({"analytics":true,"days":0})).await["total"]["calls"],
        30
    );
    for field in ["owner", "model", "agent"] {
        let empty = read(json!({"analytics":true,(field):"unmatched"})).await;
        assert_eq!(empty["total"]["calls"], 0);
        assert_eq!(empty["requests"], json!([]));
    }
    assert_eq!(
        first,
        read(json!({"analytics":true,"sort":null,"dir":null,"q":null,"from":null,"to":null})).await
    );
    for (term, count) in [
        (agent.to_uppercase(), 29),
        (p.npub.to_uppercase(), 29),
        ("OsS".into(), 26),
        (
            first["requests"][0]["id"].as_str().unwrap().to_uppercase(),
            1,
        ),
        ("%".into(), 0),
        ("_".into(), 0),
        ("private-canary".into(), 0),
        ("x".repeat(128), 0),
    ] {
        assert_eq!(
            read(json!({"analytics":true,"q":term})).await["total"]["calls"],
            count
        );
    }
    assert_eq!(
        read(json!({"analytics":true,"q":"OSS","status":"waived"})).await["total"]["calls"],
        0
    );
    sqlx::query(r#"UPDATE calls SET finished_at='2020-02-29T23:59:59.999999Z',
        usage='{"prompt":2,"completion":11,"cost_usd":"0.000000000009"}' WHERE finished_at < now()-interval '35 days'"#)
        .execute(&pool).await.unwrap();
    for (from, to, count) in [
        (Some("2020-02-29"), Some("2020-02-29"), 1),
        (None, Some("2020-02-28"), 0),
        (Some("2020-03-01"), None, 29),
    ] {
        assert_eq!(
            read(json!({"analytics":true,"days":0,"from":from,"to":to})).await["total"]["calls"],
            count
        );
    }
    for sort in ["at", "cost", "margin", "retail", "input", "output"] {
        for dir in ["asc", "desc"] {
            let mut query = json!({"analytics":true,"days":0,"sort":sort,"dir":dir});
            let a = read(query.clone()).await;
            assert_eq!(a["requests"].as_array().unwrap().len(), 25);
            query["cursor"] = a["next_cursor"].clone();
            let b = read(query).await;
            assert!(b["next_cursor"].is_null());
            assert_eq!(a["total"], b["total"]);
            let rows: Vec<_> = a["requests"]
                .as_array()
                .unwrap()
                .iter()
                .chain(b["requests"].as_array().unwrap())
                .collect();
            assert_eq!(
                rows.iter()
                    .map(|r| &r["id"])
                    .collect::<std::collections::HashSet<_>>()
                    .len(),
                30
            );
            for pair in rows.windows(2) {
                let (x, y) = (&pair[0][sort], &pair[1][sort]);
                if x == y {
                    assert!(pair[0]["id"].as_str() > pair[1]["id"].as_str());
                } else if !y.is_null() {
                    assert!(!x.is_null());
                    let number = |v: &Value| {
                        v.as_str()
                            .map(|s| s.parse::<i128>().unwrap())
                            .unwrap_or_else(|| v.as_i64().unwrap() as i128)
                    };
                    let less = if sort == "at" {
                        x.as_str() < y.as_str()
                    } else {
                        number(x) < number(y)
                    };
                    assert_eq!(less, dir == "asc", "{sort} {dir}");
                }
            }
        }
    }
    sqlx::query("UPDATE calls SET usage=NULL WHERE hold_amount=0")
        .execute(&pool)
        .await
        .unwrap();
    let gap = read(
        json!({"analytics":true,"status":"waived","agent":agent,"owner":p.npub,"model":"other"}),
    )
    .await;
    assert_eq!(gap["total"]["missing"], 1);
    for row in [
        &gap["total"],
        &gap["models"][0],
        &gap["daily"][0],
        &gap["requests"][0],
    ] {
        assert!(row["cost"].is_null() && row["margin"].is_null());
    }
    sqlx::query("UPDATE calls SET usage=usage-'cost_usd' WHERE charge=2")
        .execute(&pool)
        .await
        .unwrap();
    let paid = read(json!({"analytics":true,"days":7,"status":"paid"})).await;
    assert_eq!(paid["total"]["missing"], 26);
    assert_eq!(paid["total"]["retail"], "52");
    for field in [
        "paid_cost",
        "cost",
        "margin",
        "paid_off_ratio",
        "paid_2x_variance",
    ] {
        assert!(paid["total"][field].is_null());
    }
    let null_page = read(json!({"analytics":true,"sort":"cost","dir":"asc"})).await;
    let tail =
        read(json!({"analytics":true,"sort":"cost","dir":"asc","cursor":null_page["next_cursor"]}))
            .await;
    assert_eq!(tail["requests"].as_array().unwrap().len(), 4);
    assert!(null_page["requests"][24]["id"].as_str() > tail["requests"][0]["id"].as_str());
    service.kill().await.unwrap();
}
