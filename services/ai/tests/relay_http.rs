//! End-to-end: signed client -> relay (real axum server, real Postgres) -> loopback fake EHBP upstream.
//! The fake upstream is plumbing only: it does not implement EHBP cryptography or a real enclave.
mod common;

use ambulando_ai::{auth::testsign, config::Config, ledger, relay};
use bytes::Bytes;
use common::*;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use serde_json::Value;
use std::convert::Infallible;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use uuid::Uuid;

const KEY: &str = "tinfoil-test-key-not-real";
const CANARY: &[u8] = b"PLAINTEXT-CANARY-7f3a";

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Stream,
    NoTrailer,
    Slow,
    HeaderUsage,
    DelayedHeaders,
    MissingHeaders,
    ConflictingUsage,
    DuplicateUsage,
    CombinedUsage,
    Reject401,
    Reject401WithNonce,
    Reject400WithNonce,
}

#[derive(Default)]
struct Seen {
    requests: AtomicUsize,
    last_headers: Mutex<Option<http::HeaderMap>>,
    last_body: Mutex<Vec<u8>>,
    last_path: Mutex<String>,
}

const CHUNKS: [&[u8]; 3] = [b"\x00\x00\x00\x04ct-1", b"\x00\x00\x00\x04ct-2", b"\x00\x00\x00\x04ct-3"];

async fn fake_upstream(mode: Mode, seen: Arc<Seen>) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (sock, _) = listener.accept().await.unwrap();
            let seen = seen.clone();
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |req: http::Request<hyper::body::Incoming>| {
                    let seen = seen.clone();
                    async move {
                        seen.requests.fetch_add(1, Ordering::SeqCst);
                        *seen.last_path.lock().unwrap() = req.uri().to_string();
                        *seen.last_headers.lock().unwrap() = Some(req.headers().clone());
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        *seen.last_body.lock().unwrap() = body.to_vec();
                        if mode == Mode::DelayedHeaders {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                        if mode == Mode::MissingHeaders {
                            std::future::pending::<()>().await;
                        }
                        let usage = "prompt=100,completion=20,total=120,model=gpt-oss-120b,cost_usd=0.00004";
                        if matches!(mode, Mode::Reject401 | Mode::Reject401WithNonce | Mode::Reject400WithNonce) {
                            let (tx, rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, Infallible>>(1);
                            let _ = tx.send(Ok(Frame::data(Bytes::from_static(b"{\"error\":{\"code\":\"invalid_api_key\"}}")))).await;
                            drop(tx);
                            let mut res = http::Response::new(StreamBody::new(tokio_stream::wrappers::ReceiverStream::new(rx)));
                            *res.status_mut() = if mode == Mode::Reject400WithNonce { http::StatusCode::BAD_REQUEST } else { http::StatusCode::UNAUTHORIZED };
                            if matches!(mode, Mode::Reject401WithNonce | Mode::Reject400WithNonce) {
                                res.headers_mut().insert("ehbp-response-nonce", "ab".repeat(32).parse().unwrap());
                            }
                            return Ok::<_, Infallible>(res);
                        }
                        let (tx, rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, Infallible>>(8);
                        tokio::spawn(async move {
                            for c in CHUNKS {
                                if mode == Mode::Slow {
                                    tokio::time::sleep(Duration::from_millis(150)).await;
                                }
                                if tx.send(Ok(Frame::data(Bytes::from_static(c)))).await.is_err() {
                                    return;
                                }
                            }
                            if matches!(mode, Mode::Stream | Mode::Slow | Mode::ConflictingUsage | Mode::DuplicateUsage | Mode::CombinedUsage) {
                                let mut t = http::HeaderMap::new();
                                t.insert(relay::USAGE_HEADER, usage.parse().unwrap());
                                let _ = tx.send(Ok(Frame::trailers(t))).await;
                            }
                        });
                        let mut res = http::Response::new(StreamBody::new(tokio_stream::wrappers::ReceiverStream::new(rx)));
                        res.headers_mut().insert("ehbp-response-nonce", "ab".repeat(32).parse().unwrap());
                        res.headers_mut().insert("content-type", "text/event-stream".parse().unwrap());
                        res.headers_mut().insert("x-upstream-secret", "must-not-leak".parse().unwrap());
                        if matches!(mode, Mode::Stream | Mode::Slow | Mode::ConflictingUsage | Mode::DuplicateUsage | Mode::CombinedUsage) {
                            res.headers_mut().insert("trailer", relay::USAGE_HEADER.parse().unwrap());
                        }
                        if mode == Mode::ConflictingUsage {
                            res.headers_mut().insert(relay::USAGE_HEADER, "prompt=1,completion=1,model=other".parse().unwrap());
                        }
                        if matches!(mode, Mode::HeaderUsage | Mode::DuplicateUsage | Mode::DelayedHeaders) {
                            res.headers_mut().insert(relay::USAGE_HEADER, usage.parse().unwrap());
                        }
                        if mode == Mode::CombinedUsage {
                            res.headers_mut().insert(relay::USAGE_HEADER, format!("{usage}, {usage}").parse().unwrap());
                        }
                        Ok::<_, Infallible>(res)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(sock), svc).await;
            });
        }
    });
    port
}

struct LoopbackPolicy {
    port: u16,
}

impl relay::UpstreamPolicy for LoopbackPolicy {
    fn origin(&self, host: &str) -> Option<String> {
        (host == "inference.tinfoil.sh").then(|| format!("http://127.0.0.1:{}", self.port))
    }
    fn atc_origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
    fn announce(&self, _: &str) {}
}

struct Env {
    admin: nostr::key::Keys,
    base: String,
    pool: sqlx::PgPool,
    agent: nostr::key::Keys,
    payer: Payer,
    grant: Uuid,
    seen: Arc<Seen>,
    http: reqwest::Client,
}

async fn env(mode: Mode, fund: bool, upstream_port: Option<u16>) -> Env {
    configured_env(mode, fund, upstream_port, "test", vec![]).await
}

async fn configured_env(mode: Mode, fund: bool, upstream_port: Option<u16>, payment_mode: &str, allocator_npubs: Vec<String>) -> Env {
    let pool = fresh_db().await;
    install_tariff(&pool).await;
    let seen = Arc::new(Seen::default());
    let port = match upstream_port {
        Some(p) => p,
        None => fake_upstream(mode, seen.clone()).await,
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let payer = payer(&pool).await;
    let admin = nostr::key::Keys::generate();
    let config = Config {
        database_url: String::new(),
        public_base_url: base.clone(),
        port: 0,
        tinfoil_api_key: Some(KEY.into()),
        upstream_hosts: vec![],
        atc_host: String::new(),
        upstream_suffix: ".tinfoil.sh".into(),
        router_host_ttl: Duration::from_secs(60),
        reporter_npubs: allocator_npubs.clone(),
        allocator_npubs,
        admin_npubs: vec![npub(&admin)],
        self_credit_npubs: vec![payer.npub.clone()],
        payment_mode: payment_mode.into(),
        max_request_bytes: 1024 * 1024,
        drain_timeout: Duration::from_secs(5),
        drain_max_bytes: 1024 * 1024,
        call_timeout: if mode == Mode::MissingHeaders { Duration::from_millis(500) } else { Duration::from_secs(20) },
        max_concurrent_per_agent: 4,
        max_concurrent_global: 16,
    };
    let st = ambulando_ai::state(pool.clone(), config, Arc::new(LoopbackPolicy { port }), relay::client(true, true));
    let app = ambulando_ai::api::router(st);
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let agent = nostr::key::Keys::generate();
    let grant = grant(&pool, &payer, &npub(&agent)).await;
    if fund {
        purchased(&pool, payer.account, 2500, "fund").await;
    }
    Env { admin, base, pool, agent, payer, grant, seen, http: reqwest::Client::new() }
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
}

impl Env {
    fn infer(&self, call: Uuid, body: &'static [u8], auth_keys: &nostr::key::Keys) -> reqwest::RequestBuilder {
        self.infer_to(call, body, auth_keys, "https://inference.tinfoil.sh", None)
    }
    fn infer_to(&self, call: Uuid, body: &'static [u8], auth_keys: &nostr::key::Keys, enclave: &str, auth: Option<String>) -> reqwest::RequestBuilder {
        let url = format!("{}/v1/relay/v1/chat/completions", self.base);
        self.http
            .post(&url)
            .header("authorization", auth.unwrap_or_else(|| testsign::header(auth_keys, &url, "POST", body, now())))
            .header("x-ambulando-call-id", call.to_string())
            .header("x-ambulando-grant-id", self.grant.to_string())
            .header("x-tinfoil-model", MODEL)
            .header("x-tinfoil-enclave-url", enclave)
            .header("ehbp-encapsulated-key", "0123abcd".repeat(8))
            .header("content-type", "application/json")
            .header("x-forwarded-secret", "client-secret")
            .body(body)
    }
    async fn wait_state(&self, call: Uuid, want: &str) -> Value {
        for _ in 0..100 {
            let r = ledger::call_receipt(&self.pool, call).await.unwrap();
            if r["state"] == want {
                return r;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("call {call} never reached {want}: {}", ledger::call_receipt(&self.pool, call).await.unwrap());
    }
}

const CIPHERTEXT: &[u8] = b"\x00\x00\x00\x10opaque-ciphertxt";

#[tokio::test]
async fn streams_ciphertext_unchanged_and_settles_from_trailer() {
    let e = env(Mode::Stream, true, None).await;
    let call = Uuid::new_v4();
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["ehbp-response-nonce"], "ab".repeat(32).as_str());
    assert_eq!(res.headers()["x-ambulando-call-id"], call.to_string().as_str());
    assert!(res.headers().get("x-upstream-secret").is_none());
    assert!(res.headers().get(relay::USAGE_HEADER).is_none());
    let body = res.bytes().await.unwrap();
    assert_eq!(&body[..], CHUNKS.concat().as_slice());

    let h = e.seen.last_headers.lock().unwrap().clone().unwrap();
    assert_eq!(h["authorization"], format!("Bearer {KEY}").as_str());
    assert_eq!(h["x-tinfoil-request-usage-metrics"], "true");
    assert_eq!(h["x-tinfoil-model"], MODEL);
    assert_eq!(h["x-tinfoil-completion-count"], "1");
    assert_eq!(h["x-tinfoil-max-output-tokens"], "4096");
    assert_eq!(h["ehbp-encapsulated-key"], "0123abcd".repeat(8).as_str());
    assert!(h.get("x-forwarded-secret").is_none() && h.get("x-ambulando-grant-id").is_none() && h.get("x-tinfoil-enclave-url").is_none());
    assert_eq!(e.seen.last_body.lock().unwrap().as_slice(), CIPHERTEXT);
    assert_eq!(e.seen.last_path.lock().unwrap().as_str(), "/v1/chat/completions");

    let r = e.wait_state(call, "settled").await;
    assert_eq!(r["charge"]["pico_usd"], (100 * 300_000 + 20 * 1_200_000).to_string());
    assert_eq!(ledger::audit(&e.pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn reservation_and_upstream_share_the_clamped_output_cap() {
    let e = env(Mode::Stream, true, None).await;
    let health: Value = e.http.get(format!("{}/health", e.base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["admission_minimum"]["pico_usd"], tariff().reservation().unwrap().to_string());
    for (requested, enforced) in [(32_i64, 32), (i64::MAX, 4096)] {
        let call = Uuid::new_v4();
        e.infer(call, CIPHERTEXT, &e.agent).header("x-tinfoil-max-output-tokens", requested.to_string())
            .send().await.unwrap().bytes().await.unwrap();
        let receipt = e.wait_state(call, "settled").await;
        let mut t = tariff();
        t.max_output_tokens = enforced;
        assert_eq!(receipt["hold"]["pico_usd"], t.reservation().unwrap().to_string());
        assert_eq!(e.seen.last_headers.lock().unwrap().as_ref().unwrap()["x-tinfoil-max-output-tokens"], enforced.to_string().as_str());
    }
}

#[tokio::test]
async fn blocked_forwarding_queue_is_bounded_by_call_deadline() {
    let port = fake_upstream(Mode::Stream, Arc::new(Seen::default())).await;
    let req = http::Request::post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .body(http_body_util::Full::new(Bytes::new())).unwrap();
    let res = relay::send(&relay::client(true, true), req).await.ok().unwrap();
    let (tx, _rx) = tokio::sync::mpsc::channel(1);
    tx.send(Ok(Bytes::new())).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(2), relay::pump(
        res.body, Ok(None), tx, Duration::from_secs(1), 1024, Duration::from_millis(100)
    )).await.unwrap();
    assert_eq!(result.failure, Some("downstream_timeout"));
}

#[tokio::test]
async fn non_streaming_header_usage_settles() {
    let e = env(Mode::HeaderUsage, true, None).await;
    let call = Uuid::new_v4();
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(res.status(), 200);
    res.bytes().await.unwrap();
    e.wait_state(call, "settled").await;
}

#[tokio::test]
async fn disconnect_before_response_headers_does_not_strand_a_dispatch() {
    let e = env(Mode::DelayedHeaders, true, None).await;
    let call = Uuid::new_v4();
    let task = tokio::spawn(e.infer(call, CIPHERTEXT, &e.agent).send());
    tokio::time::timeout(Duration::from_secs(2), async {
        while e.seen.requests.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    e.wait_state(call, "settled").await;
    assert_eq!(e.seen.requests.load(Ordering::SeqCst), 1);
    assert_eq!(ledger::projection(&e.pool, e.payer.account).await.unwrap()["held"]["open_calls"], 0);
}

#[tokio::test]
async fn missing_response_headers_flag_the_dispatch_and_prevent_replay() {
    let e = env(Mode::MissingHeaders, true, None).await;
    let call = Uuid::new_v4();
    let res = e.infer(call, CIPHERTEXT, &e.agent).timeout(Duration::from_secs(3)).send().await.unwrap();
    assert_eq!(res.status(), 504);
    let receipt = e.wait_state(call, "pending_reconcile").await;
    assert_eq!(receipt["reason"], "upstream_header_timeout");
    assert_eq!(ledger::projection(&e.pool, e.payer.account).await.unwrap()["held"]["open_calls"], 1);
    let replay = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(replay.status(), 409);
    assert_eq!(e.seen.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn client_disconnect_drains_upstream_and_still_settles() {
    let e = env(Mode::Slow, true, None).await;
    let call = Uuid::new_v4();
    let mut res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    let first = res.chunk().await.unwrap().unwrap();
    assert_eq!(&first[..], CHUNKS[0]);
    drop(res);
    let r = e.wait_state(call, "settled").await;
    assert!(r["charge"]["pico_usd"].as_str().unwrap() != "0");
}

#[tokio::test]
async fn missing_trailer_stays_pending_with_hold() {
    let e = env(Mode::NoTrailer, true, None).await;
    let call = Uuid::new_v4();
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    res.bytes().await.unwrap();
    let r = e.wait_state(call, "pending_reconcile").await;
    assert_eq!(r["reason"], "missing_usage");
    let proj = ledger::projection(&e.pool, e.payer.account).await.unwrap();
    assert_eq!(proj["held"]["open_calls"], 1);
}

#[tokio::test]
async fn duplicate_call_id_returns_receipt_without_second_upstream_request() {
    let e = env(Mode::Stream, true, None).await;
    let call = Uuid::new_v4();
    e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap().bytes().await.unwrap();
    e.wait_state(call, "settled").await;
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(res.status(), 409);
    let v: Value = res.json().await.unwrap();
    assert_eq!(v["error"], "call_replayed");
    assert_eq!(v["receipt"]["state"], "settled");
    assert_eq!(v["receipt"]["ciphertext_sha256"], ambulando_ai::auth::sha256_hex(CIPHERTEXT));
    assert_eq!(e.seen.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn insufficient_credit_is_refused_before_upstream() {
    let e = env(Mode::Stream, false, None).await;
    let mut t = tariff();
    t.id.push_str("-premium");
    t.input = 10_000_000;
    ledger::create_tariff(&e.pool, &t, "fixture", "test").await.unwrap();
    ledger::activate_tariff(&e.pool, MODEL, Some(&t.id), "test").await.unwrap();
    let res = e.infer(Uuid::new_v4(), CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(res.status(), 402);
    let v: Value = res.json().await.unwrap();
    assert_eq!(v["error"], "insufficient_credit");
    assert_eq!(v["minimum"]["pico_usd"], t.reservation().unwrap().to_string());
    assert_eq!(v["topup_options_usd_cents"], serde_json::json!([2500, 5000]));
    assert_eq!(e.seen.requests.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn plaintext_wrong_signer_replay_and_disallowed_host_are_refused() {
    let e = env(Mode::Stream, true, None).await;
    // No EHBP key: plaintext is never relayed.
    let url = format!("{}/v1/relay/v1/chat/completions", e.base);
    let body: &'static [u8] = b"{\"model\":\"gpt-oss-120b\",\"messages\":[{\"role\":\"user\",\"content\":\"PLAINTEXT-CANARY-7f3a\"}]}";
    let res = e.http.post(&url).header("authorization", testsign::header(&e.agent, &url, "POST", body, now())).header("x-ambulando-call-id", Uuid::new_v4().to_string())
        .header("x-ambulando-grant-id", e.grant.to_string()).header("x-tinfoil-model", MODEL).header("x-tinfoil-enclave-url", "https://inference.tinfoil.sh").body(body).send().await.unwrap();
    assert_eq!(res.status(), 400, "{}", res.text().await.unwrap());
    // A non-agent key holding no grant.
    let stranger = nostr::key::Keys::generate();
    assert_eq!(e.infer(Uuid::new_v4(), CIPHERTEXT, &stranger).send().await.unwrap().status(), 403);
    // Replayed authorization event.
    let call = Uuid::new_v4();
    let auth = testsign::header(&e.agent, &url, "POST", CIPHERTEXT, now());
    let first = e.infer_to(call, CIPHERTEXT, &e.agent, "https://inference.tinfoil.sh", Some(auth.clone())).send().await.unwrap();
    assert_eq!(first.status(), 200);
    first.bytes().await.unwrap();
    let replay = e.infer_to(Uuid::new_v4(), CIPHERTEXT, &e.agent, "https://inference.tinfoil.sh", Some(auth.clone())).send().await.unwrap();
    assert_eq!(replay.status(), 401);
    // Two Authorization headers are refused.
    let fresh = testsign::header(&e.agent, &url, "POST", CIPHERTEXT, now());
    let dup = e.infer_to(Uuid::new_v4(), CIPHERTEXT, &e.agent, "https://inference.tinfoil.sh", Some(fresh)).header("authorization", auth).send().await.unwrap();
    assert_eq!(dup.status(), 401);
    // Body swapped under a valid signature.
    let res = e.infer(Uuid::new_v4(), CIPHERTEXT, &e.agent).body(&b"different-ciphertext"[..]).send().await.unwrap();
    assert_eq!(res.status(), 401);
    // Upstream not allowlisted.
    let res = e.infer_to(Uuid::new_v4(), b"\x00\x00\x00\x02zz", &e.agent, "https://evil.example.com", None).send().await.unwrap();
    assert_eq!(res.status(), 400);
    assert_eq!(e.seen.requests.load(Ordering::SeqCst), 1);
    assert!(!e.seen.last_body.lock().unwrap().windows(CANARY.len()).any(|w| w == CANARY));
}

#[tokio::test]
async fn upstream_connect_failure_releases_hold() {
    // Reserve and close a port so nothing listens on it.
    let dead = { let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); l.local_addr().unwrap().port() };
    let e = env(Mode::Stream, true, Some(dead)).await;
    let call = Uuid::new_v4();
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(res.status(), 502);
    let r = ledger::call_receipt(&e.pool, call).await.unwrap();
    assert_eq!(r["state"], "released");
    assert_eq!(r["reason"], "upstream_connect_failed");
    assert_eq!(ledger::projection(&e.pool, e.payer.account).await.unwrap()["held"]["open_calls"], 0);
}

#[tokio::test]
async fn payer_endpoints_grant_revoke_and_account_projection() {
    let e = env(Mode::Stream, true, None).await;
    let url = format!("{}/v1/account", e.base);
    let res = e.http.get(&url).header("authorization", testsign::header(&e.payer.keys, &url, "GET", b"", now())).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let v: Value = res.json().await.unwrap();
    assert_eq!(v["available"]["display"], "USD 25.00");
    assert_eq!(v["admission"]["state"], "ok");

    let gid = Uuid::new_v4();
    let body = serde_json::to_vec(&serde_json::json!({"grant_id": gid, "agent_npub": npub(&e.agent)})).unwrap();
    let gurl = format!("{}/v1/grants", e.base);
    let res = e.http.post(&gurl).header("authorization", testsign::header(&e.payer.keys, &gurl, "POST", &body, now())).header("content-type", "application/json").body(body.clone()).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let durl = format!("{}/v1/grants/{gid}", e.base);
    // The agent cannot revoke the payer's grant; the payer can.
    assert_eq!(e.http.delete(&durl).header("authorization", testsign::header(&e.agent, &durl, "DELETE", b"", now())).send().await.unwrap().status(), 403);
    let res = e.http.delete(&durl).header("authorization", testsign::header(&e.payer.keys, &durl, "DELETE", b"", now())).send().await.unwrap();
    assert_eq!(res.json::<Value>().await.unwrap()["state"], "revoked");

    let surl = format!("{}/v1/agent/status", e.base);
    let v: Value = e.http.get(&surl).header("authorization", testsign::header(&e.agent, &surl, "GET", b"", now())).send().await.unwrap().json().await.unwrap();
    let states: Vec<&str> = v["grants"].as_array().unwrap().iter().map(|g| g["admission"].as_str().unwrap()).collect();
    assert!(states.contains(&"ok") && states.contains(&"revoked"));
    // Internal routes require an allocator identity.
    let iurl = format!("{}/internal/v1/allocations", e.base);
    let b = br#"{"source_ref":"x","account_id":"00000000-0000-0000-0000-000000000000","kind":"purchased","amount_cents":2500,"evidence":{"mode":"test"}}"#;
    assert_eq!(e.http.post(&iurl).header("authorization", testsign::header(&e.payer.keys, &iurl, "POST", b, now())).body(&b[..]).send().await.unwrap().status(), 403);
}

#[tokio::test]
async fn another_agent_replaying_a_known_call_id_gets_no_receipt() {
    let e = env(Mode::Stream, true, None).await;
    let call = Uuid::new_v4();
    e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap().bytes().await.unwrap();
    e.wait_state(call, "settled").await;
    // Agent B: own payer, own funded account, own valid grant.
    let b_keys = nostr::key::Keys::generate();
    let b_payer = payer(&e.pool).await;
    purchased(&e.pool, b_payer.account, 2500, "fund-b").await;
    let b_grant = grant(&e.pool, &b_payer, &npub(&b_keys)).await;
    let url = format!("{}/v1/relay/v1/chat/completions", e.base);
    let body: &'static [u8] = b"\x00\x00\x00\x02bb";
    let res = e.http.post(&url).header("authorization", testsign::header(&b_keys, &url, "POST", body, now()))
        .header("x-ambulando-call-id", call.to_string()).header("x-ambulando-grant-id", b_grant.to_string()).header("x-tinfoil-model", MODEL)
        .header("x-tinfoil-enclave-url", "https://inference.tinfoil.sh").header("ehbp-encapsulated-key", "0123abcd".repeat(8)).body(body).send().await.unwrap();
    assert_eq!(res.status(), 409);
    let text = res.text().await.unwrap();
    let v: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(v["error"], "call_id_unavailable");
    assert!(v.get("receipt").is_none());
    for leak in [e.payer.account.to_string(), ambulando_ai::auth::sha256_hex(CIPHERTEXT), e.grant.to_string(), npub(&e.agent)] {
        assert!(!text.contains(&leak), "leaked {leak}");
    }
    // B's GET of A's call is also not found.
    let gurl = format!("{}/v1/calls/{call}", e.base);
    assert_eq!(e.http.get(&gurl).header("authorization", testsign::header(&b_keys, &gurl, "GET", b"", now())).send().await.unwrap().status(), 404);
    // Same-agent replay keeps the original binding and receipt.
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    let v: Value = res.json().await.unwrap();
    assert_eq!(v["error"], "call_replayed");
    assert_eq!(v["receipt"]["grant_id"], e.grant.to_string());
    assert_eq!(e.seen.requests.load(Ordering::SeqCst), 1);
    // B's account was never touched.
    assert_eq!(ledger::projection(&e.pool, b_payer.account).await.unwrap()["held"]["open_calls"], 0);
}

#[tokio::test]
async fn unbilled_rejections_release_and_other_enclave_rejections_stay_pending() {
    let e = env(Mode::Reject401, true, None).await;
    let call = Uuid::new_v4();
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(res.status(), 401);
    res.bytes().await.unwrap();
    let r = e.wait_state(call, "released").await;
    assert_eq!(r["reason"], "upstream_rejected_unbilled_401");
    assert_eq!(ledger::projection(&e.pool, e.payer.account).await.unwrap()["held"]["open_calls"], 0);

    // Observed live: Tinfoil's enclave-hosted router seals its 401 invalid_api_key with a response nonce.
    let e = env(Mode::Reject401WithNonce, true, None).await;
    let call = Uuid::new_v4();
    e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap().bytes().await.unwrap();
    assert_eq!(e.wait_state(call, "released").await["reason"], "upstream_rejected_unbilled_401");

    let e = env(Mode::Reject400WithNonce, true, None).await;
    let call = Uuid::new_v4();
    e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap().bytes().await.unwrap();
    let r = e.wait_state(call, "pending_reconcile").await;
    assert_eq!(r["reason"], "missing_usage");
}

#[tokio::test]
async fn signed_trial_allocations_are_test_only_idempotent_and_account_scoped() {
    use serde_json::json;

    let allocator = nostr::key::Keys::generate();
    let e = configured_env(Mode::Stream, false, None, "test", vec![npub(&allocator)]).await;
    let live = configured_env(Mode::Stream, false, None, "live", vec![npub(&allocator)]).await;
    let authorization_id = Uuid::new_v4();
    let evidence = json!({"mode": "test", "authorization_id": authorization_id});
    let trial = |account_id, amount_cents| json!({
        "source_ref": format!("test:trial:{authorization_id}:{account_id}"),
        "account_id": account_id,
        "kind": "trial",
        "amount_cents": amount_cents,
        "evidence": evidence,
    });
    let post = |env: &Env, keys: &nostr::key::Keys, body: Value| {
        let url = format!("{}/internal/v1/allocations", env.base);
        let body = serde_json::to_vec(&body).unwrap();
        env.http.post(&url).header("authorization", testsign::header(keys, &url, "POST", &body, now())).body(body).send()
    };
    let get = |path: &str, keys: &nostr::key::Keys| {
        let url = format!("{}{path}", e.base);
        e.http.get(&url).header("authorization", testsign::header(keys, &url, "GET", b"", now())).send()
    };

    let a = trial(e.payer.account, 2100);
    assert_eq!(post(&e, &e.payer.keys, a.clone()).await.unwrap().status(), 403);
    assert_eq!(post(&e, &allocator, trial(e.payer.account, 2500)).await.unwrap().status(), 400);
    let mut invalid_ref = a.clone();
    invalid_ref["source_ref"] = json!("test:trial:unbound");
    assert_eq!(post(&e, &allocator, invalid_ref).await.unwrap().status(), 400);
    let mut live_trial = trial(live.payer.account, 2100);
    live_trial["evidence"]["mode"] = json!("live");
    let res = post(&live, &allocator, live_trial).await.unwrap();
    assert_eq!(res.status(), 400);
    assert_eq!(res.json::<Value>().await.unwrap()["message"], "trial allocations require PAYMENT_MODE=test");
    assert_eq!(ledger::projection(&live.pool, live.payer.account).await.unwrap()["available"]["pico_usd"], "0");

    let other = nostr::key::Keys::generate();
    let res = get("/v1/account", &other).await.unwrap();
    assert_eq!(res.status(), 200);
    let opened = res.json::<Value>().await.unwrap();
    assert_eq!(opened["owner"]["npub"], npub(&other));
    assert_eq!(opened["available"]["pico_usd"], "0");
    assert_eq!(opened["admission"]["state"], "insufficient_credit");
    let other_id = Uuid::parse_str(opened["account_id"].as_str().unwrap()).unwrap();
    assert_ne!(e.payer.account, other_id);

    for (keys, account_id) in [(&e.payer.keys, e.payer.account), (&other, other_id)] {
        let body = trial(account_id, 2100);
        let res = post(&e, &allocator, body.clone()).await.unwrap();
        assert_eq!(res.status(), 200);
        let lot = res.json::<Value>().await.unwrap();
        assert_eq!(lot["replayed"], false);
        assert_eq!(lot["kind"], "trial");
        assert_eq!(lot["amount"]["pico_usd"], "21000000000000");

        let res = post(&e, &allocator, body).await.unwrap();
        assert_eq!(res.status(), 200);
        let replay = res.json::<Value>().await.unwrap();
        assert_eq!(replay["replayed"], true);
        assert_eq!(replay["lot_id"], lot["lot_id"]);

        let projection = get("/v1/account", keys).await.unwrap().json::<Value>().await.unwrap();
        assert_eq!(projection["account_id"], account_id.to_string());
        assert_eq!(projection["available"]["pico_usd"], "21000000000000");
        assert_eq!(projection["trial"], projection["available"]);
        assert_eq!(projection["purchased"]["pico_usd"], "0");

        let history = get("/v1/account/entries", keys).await.unwrap().json::<Value>().await.unwrap();
        let entries = history["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["lot_id"], lot["lot_id"]);
        assert_eq!(entries[0]["kind"], "allocation");
        assert_eq!(entries[0]["actor"], npub(&allocator));
        assert_eq!(entries[0]["memo"], json!({"kind": "trial", "evidence": evidence}));
    }

    let call = Uuid::new_v4();
    let res = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
    assert_eq!(res.status(), 200);
    res.bytes().await.unwrap();
    e.wait_state(call, "settled").await;
    let projection = ledger::projection(&e.pool, e.payer.account).await.unwrap();
    assert_eq!(projection["trial"]["pico_usd"], "20999946000000");
    assert_eq!(ledger::audit(&e.pool).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn repeated_header_and_trailer_settle_once_and_release_the_hold() {
    for mode in [Mode::DuplicateUsage, Mode::CombinedUsage] {
        let e = env(mode, true, None).await;
        let call = Uuid::new_v4();
        let response = e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap();
        assert!(response.headers().get(relay::USAGE_HEADER).is_none());
        assert_eq!(response.bytes().await.unwrap().as_ref(), CHUNKS.concat().as_slice());
        let receipt = e.wait_state(call, "settled").await;
        assert_eq!(receipt["charge"]["pico_usd"], "54000000");
        assert_eq!(receipt["hold"]["pico_usd"], tariff().reservation().unwrap().to_string());
        let entries: (i64, i64) = sqlx::query_as(
            "SELECT count(*) FILTER (WHERE kind='hold_release'), count(*) FILTER (WHERE kind='charge')
             FROM ledger_entries WHERE call_id=$1"
        ).bind(call).fetch_one(&e.pool).await.unwrap();
        assert_eq!(entries, (1, 1));
        let projection = ledger::projection(&e.pool, e.payer.account).await.unwrap();
        assert_eq!(projection["held"]["open_calls"], 0);
        assert_eq!(ledger::audit(&e.pool).await.unwrap()["ok"], true);
    }
}

#[tokio::test]
async fn conflicting_header_and_trailer_cannot_settle() {
    let e = env(Mode::ConflictingUsage, true, None).await;
    let call = Uuid::new_v4();
    e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap().bytes().await.unwrap();
    assert_eq!(e.wait_state(call, "pending_reconcile").await["reason"], "ambiguous_usage");
}

#[tokio::test]
async fn reports_isolate_owners_and_reconcile_settlements() {
    let web = nostr::key::Keys::generate();
    let e = configured_env(Mode::Stream, true, None, "test", vec![npub(&web)]).await;
    let other = payer(&e.pool).await;
    purchased(&e.pool, other.account, 5000, "private-source").await;
    let call = Uuid::new_v4();
    e.infer(call, CIPHERTEXT, &e.agent).send().await.unwrap().bytes().await.unwrap();
    e.wait_state(call, "settled").await;
    let get = |key: &nostr::key::Keys, query: &str| {
        let url = format!("{}/v1/account/usage?{query}", e.base);
        e.http.get(&url).header("authorization", testsign::header(key, &url, "GET", b"", now())).send()
    };
    let first = get(&e.payer.keys,"limit=1").await.unwrap();
    assert_eq!(first.status(),200);
    assert_eq!(first.headers()["cache-control"],"private, no-store");
    let r: Value = first.json().await.unwrap();
    assert_eq!(r["owner"]["npub"],e.payer.npub);
    assert_eq!(r["available"],"24999946000000");
    assert_eq!(r["history"][0]["delta"],"-54000000");
    for k in ["daily","monthly_spend","agents","models"] {
        assert_eq!(r[k][0]["spend"],"54000000");
        assert_eq!(r[k][0]["tokens"],120);
    }
    for field in ["cost","wholesale","margin","memo","evidence","usage_raw","private-source"] {
        assert!(!r.to_string().contains(field));
    }
    let next: Value = get(&e.payer.keys,&format!("before={}",r["next_before"].as_str().unwrap())).await.unwrap().json().await.unwrap();
    assert_eq!(next["history"][0]["kind"],"allocation");
    assert!(next["next_before"].is_null());
    let isolated: Value = get(&other.keys,"limit=2").await.unwrap().json().await.unwrap();
    assert_eq!(isolated["available"],"50000000000000");
    assert_eq!(isolated["agents"],serde_json::json!([]));
    let empty: Value = get(&e.agent,"limit=1").await.unwrap().json().await.unwrap();
    assert_eq!(empty["owner"]["npub"],npub(&e.agent));
    assert_eq!(empty["available"],"0");
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM billing_accounts").fetch_one(&e.pool).await.unwrap(),2);
    assert_eq!(get(&other.keys,"limit=101").await.unwrap().status(),400);
    assert_eq!(get(&other.keys,"account_id=1").await.unwrap().status(),400);
    let report = |key: &nostr::key::Keys| {
        let url = format!("{}/admin/v1/usage",e.base);
        e.http.post(&url).header("authorization", testsign::header(key,&url,"POST",b"{}",now())).body("{}").send()
    };
    assert_eq!(report(&other.keys).await.unwrap().status(),403);
    let admin: Value = report(&web).await.unwrap().json().await.unwrap();
    assert_eq!(admin["total"]["retail"],"54000000");
    assert_eq!(admin["total"]["wholesale"],"40000000");
    assert_eq!(admin["total"]["margin"],"14000000");
    assert_eq!(admin["total"]["mismatches"],0);
    sqlx::query("UPDATE calls SET usage=NULL,charge=1 WHERE id=$1").bind(call).execute(&e.pool).await.unwrap();
    let gap: Value = report(&web).await.unwrap().json().await.unwrap();
    assert_eq!(gap["total"]["missing"],1);
    assert_eq!(gap["total"]["mismatches"],1);
    assert!(gap["total"]["margin"].is_null());
    let missing: Value = get(&e.payer.keys,"limit=2").await.unwrap().json().await.unwrap();
    assert!(missing["daily"][0]["tokens"].is_null());
}

#[tokio::test]
async fn signed_self_credit_is_personal_fixed_and_idempotent() {
    use serde_json::json;
    let service = nostr::key::Keys::generate();
    let e = configured_env(Mode::Stream, false, None, "live", vec![npub(&service)]).await;
    let url = format!("{}/admin/v1/self-credit", e.base);
    let id = Uuid::new_v4();
    let body = json!({"request_id":id}).to_string();
    let sign = |keys: &nostr::key::Keys, data: &str| testsign::header(keys, &url, "POST", data.as_bytes(), now());
    let post = |auth: String, data: &str| e.http.post(&url).header("authorization", auth)
        .header("content-type", "application/json").body(data.to_owned()).send();
    let keys = &e.payer.keys;
    for denied in [&service, &e.agent, &nostr::key::Keys::generate()] {
        assert_eq!(post(sign(denied, &body), &body).await.unwrap().status(), 403);
    }
    for invalid in [
        json!({"request_id":id,"owner":npub(&e.agent)}).to_string(),
        json!({"request_id":id,"amount":1}).to_string(),
        json!({"request_id":Uuid::nil()}).to_string(),
        format!("{body} "),
    ] {
        assert_eq!(post(sign(keys, &invalid), &invalid).await.unwrap().status(), 400);
    }
    for bad in [
        sign(keys, "{}"),
        testsign::header(keys, &url, "POST", body.as_bytes(), now()-61),
        testsign::header(keys, &e.base, "POST", body.as_bytes(), now()),
        testsign::header(keys, &url, "GET", body.as_bytes(), now()),
    ] {
        assert_eq!(post(bad, &body).await.unwrap().status(), 401);
    }
    for nonce in [None, Some("short"), Some("0123456789ABCDEF0123456789ABCDEF")] {
        use base64::Engine;
        use nostr::event::{EventBuilder, FinalizeEvent, Kind, Tag};
        let mut tags = vec![Tag::custom("u", [url.as_str()]), Tag::custom("method", ["POST"]),
            Tag::custom("payload", [ambulando_ai::auth::sha256_hex(body.as_bytes())])];
        if let Some(value) = nonce {
            tags.push(Tag::custom("nonce", [value]));
        }
        let event = EventBuilder::new(Kind::HttpAuth, "").tags(tags).finalize(keys).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(event.as_json());
        assert_eq!(post(format!("Nostr {encoded}"), &body).await.unwrap().status(), 401);
    }
    let admin = format!("{}/admin/v1/audit", e.base);
    assert_eq!(e.http.get(&admin).header("authorization", testsign::header(keys, &admin, "GET", b"", now()))
        .send().await.unwrap().status(), 403);
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM lots").fetch_one(&e.pool).await.unwrap(), 0);
    sqlx::query("UPDATE billing_accounts SET debt=123 WHERE id=$1").bind(e.payer.account).execute(&e.pool).await.unwrap();
    let source = format!("self-credit:v1:{}:{id}", e.payer.npub);
    let spoof = ledger::Allocation {
        account_id: e.payer.account, kind: "purchased".into(), amount_cents: 2500,
        period_start: None, period_end: None, source_ref: source.clone(), evidence: json!({"mode":"live"}),
    };
    assert!(matches!(ledger::allocate(&e.pool, spoof, &npub(&service), "live").await, Err(ledger::LedgerError::Forbidden)));
    let first = sign(keys, &body);
    let (a,b) = tokio::join!(post(first.clone(), &body), post(sign(keys, &body), &body));
    let mut results = vec![];
    for res in [a,b] {
        results.push(res.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap());
    }
    results.sort_by_key(|v| v["replayed"].as_bool().unwrap());
    for (v,replayed) in results.iter().zip([false,true]) {
        assert_eq!(*v, json!({"request_id":id,"owner":e.payer.npub,"amount":"1000000000000000","replayed":replayed}));
    }
    assert_eq!(post(first, &body).await.unwrap().status(), 401);
    assert!(matches!(ledger::reverse(&e.pool, "reverse", &source, 1000, &npub(&service)).await, Err(ledger::LedgerError::Forbidden)));
    assert_eq!(post(sign(keys, &body), &body).await.unwrap().json::<Value>().await.unwrap()["replayed"], true);
    let next = json!({"request_id":Uuid::new_v4()}).to_string();
    assert_eq!(post(sign(keys, &next), &next).await.unwrap().json::<Value>().await.unwrap()["replayed"], false);
    let report = format!("{}/v1/account/usage", e.base);
    let usage = e.http.get(&report).header("authorization", testsign::header(keys, &report, "GET", b"", now()))
        .send().await.unwrap().json::<Value>().await.unwrap();
    assert_eq!(usage["trial"], "1999999999999877");
    assert_eq!(usage["debt"], "0");
    assert_eq!(usage["unlimited"], false);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM lots l JOIN ledger_entries e ON e.lot_id=l.id
        WHERE e.kind='allocation' AND e.actor=$1 AND l.expires_at IS NULL AND l.evidence->>'source'='self-credit'
        AND length(l.evidence->>'nip98_event_id')=64").bind(&e.payer.npub).fetch_one(&e.pool).await.unwrap();
    assert_eq!(count, 2);
}

#[tokio::test]
async fn signed_historical_batch_is_exact_and_serialized() {
    use serde_json::json;
    let e = env(Mode::Stream, false, None).await;
    let url = format!("{}/admin/v1/historical", e.base);
    let post = |keys: &nostr::key::Keys, batch: &str| {
        let body = json!({"batch":batch}).to_string();
        e.http.post(&url).header("authorization", testsign::header(keys,&url,"POST",body.as_bytes(),now()))
            .header("content-type","application/json").body(body).send()
    };
    let keys = &e.payer.keys;
    assert_eq!(post(&e.agent,"preview").await.unwrap().status(),403);
    for i in 0..3 {
        let call = Uuid::new_v4();
        sqlx::query("INSERT INTO calls (id,account_id,grant_id,agent_npub,model,tariff_id,upstream_host,path,hold_amount,ciphertext_sha256,state)
            VALUES ($1,$2,$3,$4,$5,$6,'fixture','/',0,'00','held')")
            .bind(call).bind(e.payer.account).bind(e.grant).bind(npub(&e.agent)).bind(MODEL).bind(tariff().id).execute(&e.pool).await.unwrap();
        sqlx::query("INSERT INTO ledger_entries (account_id,call_id,kind,idempotency_key,actor,memo)
            VALUES ($1,$2,'hold',$3,$4,$5)").bind(e.payer.account).bind(call).bind(format!("hold:{call}")).bind(npub(&e.agent))
            .bind(json!({"unlimited":true})).execute(&e.pool).await.unwrap();
        ledger::mark_dispatched(&e.pool, call).await.unwrap();
        let raw = if i==1 { "prompt=100,completion=20,model=gpt-oss-120b" }
            else { "prompt=100,completion=20,model=gpt-oss-120b,cost_usd=0.000027" };
        ledger::finish(&e.pool,call,Some(raw),Some(200),None).await.unwrap();
        sqlx::query("UPDATE calls SET finished_at='2026-12-15T05:26:58Z'::timestamptz - $2::int * interval '1 second' WHERE id=$1")
            .bind(call).bind(if i==2 {0} else {1}).execute(&e.pool).await.unwrap();
    }
    let preview = || async { post(keys,"preview").await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap() };
    let first = preview().await;
    assert_eq!(first["count"],1,"{first}");
    assert_eq!(first["missing"],1);
    assert_eq!(first["debit"],"54000000");
    let stale = first["batch"].as_str().unwrap();
    assert!(!post(keys,stale).await.unwrap().status().is_success());
    purchased(&e.pool,e.payer.account,2500,"fund").await;
    assert_eq!(post(keys,stale).await.unwrap().status(),409);
    let funded = preview().await;
    let batch = funded["batch"].as_str().unwrap();
    let (a,b) = tokio::join!(post(keys,batch),post(keys,batch));
    let a = a.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap();
    let b = b.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap();
    assert_ne!(a["replayed"],b["replayed"]);
    assert_eq!(preview().await["count"],0);
    let op: Value = sqlx::query_scalar(ambulando_ai::api::OPERATOR_SQL)
        .bind(Option::<Uuid>::None).fetch_one(&e.pool).await.unwrap();
    assert_eq!(op["total"]["paid_calls"],1);
    assert_eq!(op["total"]["paid_retail"],"54000000");
    assert_eq!(op["total"]["paid_cost"],"27000000");
    assert_eq!(op["total"]["mismatches"],0);
    let personal: Value = sqlx::query_scalar(include_str!("../src/customer.sql"))
        .bind(&e.payer.npub).bind(Option::<i64>::None).bind(10i64).fetch_one(&e.pool).await.unwrap();
    assert_eq!(personal["available"],"24999946000000");
    assert_eq!(personal["daily"][0]["spend"],"54000000");
    let history = personal["history"].as_array().unwrap();
    assert_eq!(history.len(),4);
    assert_eq!(history[0]["kind"],"allocation");
    assert_eq!(history.iter().find(|r| r["delta"]=="-54000000").unwrap()["at"],"2026-12-15T05:26:57.000000Z");
    assert_eq!(ledger::audit(&e.pool).await.unwrap()["ok"],true);
}

#[tokio::test]
async fn signed_tariff_install_and_activation_are_separate_admin_actions() {
    use serde_json::json;
    let e = env(Mode::Stream, false, None).await;
    let post = |keys: &nostr::key::Keys, suffix: &str, data: serde_json::Value| {
        let url = format!("{}/admin/v1/tariffs{suffix}", e.base);
        let body = data.to_string();
        let auth = testsign::header(keys, &url, "POST", body.as_bytes(), now());
        e.http.post(url).header("authorization", auth).header("content-type", "application/json").body(body).send()
    };
    let model = "deepseek-v4-1-flash-1214";
    let tariff = json!({"model": model, "id": "example-1214", "input_pico_per_token": 1200000,
        "cached_input_pico_per_token": 20000, "output_pico_per_token": 2900000, "max_output_tokens": 8192, "notes": "2x list"});
    let activate = json!({"model": model, "tariff_id": "example-1214"});
    assert_eq!(post(&e.payer.keys, "", tariff.clone()).await.unwrap().status(), 403);
    assert_eq!(post(&e.admin, "", tariff).await.unwrap().status(), 200);
    assert_eq!(post(&e.payer.keys, "/activate", activate.clone()).await.unwrap().status(), 403);
    assert!(ambulando_ai::ledger::active_tariff(&e.pool, model).await.unwrap().is_none());
    assert_eq!(post(&e.admin, "/activate", activate).await.unwrap().status(), 200);
    let rows = ambulando_ai::ledger::active_tariffs(&e.pool).await.unwrap();
    let row = rows.iter().find(|row| row["model"] == model).unwrap();
    assert_eq!(row["id"], "example-1214");
    assert_eq!(row["minimum"]["pico_usd"], "1282048000000");
}
