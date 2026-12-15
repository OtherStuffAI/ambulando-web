//! HTTP API. Every authenticated route verifies NIP-98 over the exact public URL, method and body.

use crate::auth::{self, Verified};
use crate::config::Config;
use crate::ledger::{self, LedgerError};
use crate::money;
use crate::relay::{self, UpstreamClient, UpstreamPolicy};
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use http_body_util::{BodyExt as _, Full};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

pub struct AppState {
    pub pool: PgPool,
    pub config: Config,
    pub policy: Arc<dyn UpstreamPolicy>,
    pub client: UpstreamClient,
    pub build: String,
    pub global: Arc<Semaphore>,
    pub per_agent: Mutex<HashMap<String, Arc<Semaphore>>>,
}

pub type Shared = Arc<AppState>;

pub struct ApiError {
    status: StatusCode,
    body: Value,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &str, message: impl Into<String>) -> Self {
        ApiError { status, body: json!({"error": code, "message": message.into()}) }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut r = (self.status, Json(self.body)).into_response();
        r.headers_mut().insert("cache-control", "no-store".parse().unwrap());
        r
    }
}

impl From<LedgerError> for ApiError {
    fn from(e: LedgerError) -> Self {
        use LedgerError::*;
        match e {
            BadRequest(m) => ApiError::new(StatusCode::BAD_REQUEST, "bad_request", m),
            Forbidden => ApiError::new(StatusCode::FORBIDDEN, "forbidden", "Not permitted for this account."),
            GrantInvalid(r) => ApiError { status: StatusCode::FORBIDDEN, body: json!({"error": "grant_invalid", "reason": r, "message": "The spend grant is missing, revoked, expired or for another agent."}) },
            InsufficientCredit { available, required } => ApiError {
                status: StatusCode::PAYMENT_REQUIRED,
                body: json!({"error": "insufficient_credit", "message": "Insufficient available managed AI credit for this model. Top up USD 25 or USD 50.", "available": money::amount(available), "minimum": money::amount(required), "topup_options_usd_cents": money::TOPUP_OPTIONS_CENTS}),
            },
            AccountDebt { debt } => ApiError {
                status: StatusCode::PAYMENT_REQUIRED,
                body: json!({"error": "account_debt", "message": "A previous call exceeded available credit. Top up to continue.", "debt": money::amount(debt), "topup_options_usd_cents": money::TOPUP_OPTIONS_CENTS}),
            },
            CallReplayed(receipt) => ApiError { status: StatusCode::CONFLICT, body: json!({"error": "call_replayed", "message": "This call id was already used; it is never dispatched twice.", "receipt": receipt}) },
            Conflict(code) => ApiError::new(StatusCode::CONFLICT, code, "Conflicts with an existing record."),
            NotFound => ApiError::new(StatusCode::NOT_FOUND, "not_found", "Not found."),
            ModelNotPriced => ApiError::new(StatusCode::BAD_REQUEST, "model_not_priced", "This model has no active retail tariff."),
            Db(m) => {
                tracing::error!(error = %m, "database error");
                ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "service_unavailable", "Ledger unavailable. Please retry.")
            }
        }
    }
}

type ApiResult<T> = Result<T, ApiError>;

async fn authenticate(st: &AppState, method: &Method, uri: &Uri, headers: &HeaderMap, body: &[u8]) -> ApiResult<Verified> {
    let pq = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let url = format!("{}{}", st.config.public_base_url, pq);
    let now = Utc::now().timestamp();
    let header = relay::single_header(headers, "authorization").map_err(|_| ApiError::new(StatusCode::UNAUTHORIZED, "unauthenticated", "Exactly one Authorization header is required."))?;
    let v = auth::verify(header, &url, method.as_str(), body, now)
        .map_err(|e| ApiError::new(StatusCode::UNAUTHORIZED, "unauthenticated", format!("NIP-98 authorization rejected: {e:?}")))?;
    if !ledger::consume_event_id(&st.pool, &v.event_id).await? {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "unauthenticated", "NIP-98 authorization already used."));
    }
    Ok(v)
}

fn require(list: &[String], npub: &str) -> ApiResult<()> {
    if list.iter().any(|n| n == npub) {
        Ok(())
    } else {
        Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden", "Caller lacks the required role."))
    }
}

fn parse_json<T: for<'de> Deserialize<'de>>(body: &[u8]) -> ApiResult<T> {
    serde_json::from_slice(body).map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", format!("Invalid JSON body: {e}")))
}

pub fn router(st: Shared) -> Router {
    let limit = st.config.max_request_bytes;
    Router::new()
        .route("/health", get(health))
        .route("/v1/tariffs", get(tariffs))
        .route("/v1/account/usage", get(personal_usage))
        .route("/internal/v1/usage", post(web_usage))
        .route("/admin/v1/usage", post(operator_usage))
        .route("/v1/account", get(account))
        .route("/v1/account/entries", get(account_entries))
        .route("/v1/grants", post(create_grant).get(list_grants))
        .route("/v1/grants/{id}", delete(revoke_grant))
        .route("/v1/agent/status", get(agent_status))
        .route("/v1/calls/{id}", get(call))
        .route("/v1/relay/.well-known/tinfoil-attestation", get(attestation))
        .route("/v1/relay/router-attestation", get(router_attestation))
        .route("/v1/relay/v1/chat/completions", post(infer))
        .route("/v1/relay/v1/responses", post(infer))
        .route("/internal/v1/accounts", post(internal_account))
        .route("/internal/v1/accounts/projection", post(internal_projection))
        .route("/internal/v1/allocations", post(internal_allocation))
        .route("/internal/v1/reversals", post(internal_reversal))
        .route("/admin/v1/pending", get(admin_pending))
        .route("/admin/v1/audit", get(admin_audit))
        .route("/admin/v1/calls/{id}/resolve", post(admin_resolve))
        .route("/admin/v1/tariffs", post(admin_tariff))
        .route("/admin/v1/tariffs/activate", post(admin_activate))
        .route("/admin/v1/self-credit", post(self_credit))
        .route("/admin/v1/historical", post(self_credit))
        .route("/admin/v1/expire", post(admin_expire))
        .layer(DefaultBodyLimit::max(limit))
        .with_state(st)
}

async fn health(State(st): State<Shared>) -> Response {
    let db = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM _sqlx_migrations WHERE success").fetch_one(&st.pool).await;
    let ok = db.is_ok();
    let body = json!({"ok": ok, "service": "ambulando-ai", "build": st.build, "database": ok, "migrations": db.unwrap_or(0),
                      "relay_enabled": st.config.tinfoil_api_key.is_some(), "payment_mode": st.config.payment_mode, "admission_minimum": money::amount(ledger::admission_minimum(&st.pool).await.unwrap_or(money::ADMISSION_MIN))});
    (if ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE }, Json(body)).into_response()
}

async fn tariffs(State(st): State<Shared>) -> ApiResult<Json<Value>> {
    Ok(Json(json!({"version": 1, "currency": "USD", "unit": "pico_usd_per_token", "tariffs": ledger::active_tariffs(&st.pool).await?})))
}

#[derive(Deserialize)]
struct AccountQuery {
    account_id: Option<Uuid>,
    after: Option<i64>,
    limit: Option<i64>,
}

async fn resolve_account(st: &AppState, who: &str, account_id: Option<Uuid>) -> ApiResult<Uuid> {
    match account_id {
        Some(id) => {
            if !ledger::is_admin(&st.pool, id, who).await? {
                return Err(LedgerError::Forbidden.into());
            }
            Ok(id)
        }
        None => Ok(ledger::ensure_account(&st.pool, "person", who, &[]).await?),
    }
}

async fn account(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Query(q): Query<AccountQuery>) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, b"").await?;
    let id = resolve_account(&st, &v.npub, q.account_id).await?;
    Ok(Json(ledger::projection(&st.pool, id).await?))
}

async fn account_entries(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Query(q): Query<AccountQuery>) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, b"").await?;
    let id = resolve_account(&st, &v.npub, q.account_id).await?;
    Ok(Json(ledger::entries(&st.pool, id, q.after, q.limit.unwrap_or(25)).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GrantBody {
    grant_id: Uuid,
    account_id: Option<Uuid>,
    agent_npub: String,
    workspace_id: Option<String>,
    expires_at: Option<DateTime<Utc>>,
}

async fn create_grant(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, &body).await?;
    let b: GrantBody = parse_json(&body)?;
    let account_id = resolve_account(&st, &v.npub, b.account_id).await?;
    if b.workspace_id.as_ref().is_some_and(|w| w.is_empty() || w.len() > 200) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid workspace_id."));
    }
    let g = ledger::create_grant(
        &st.pool,
        ledger::NewGrant { grant_id: b.grant_id, account_id, payer_npub: v.npub, agent_npub: b.agent_npub, workspace_id: b.workspace_id, expires_at: b.expires_at, evidence: json!({"nip98": v.event_json, "body_sha256": auth::sha256_hex(&body)}) },
    )
    .await?;
    Ok(Json(g))
}

async fn list_grants(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Query(q): Query<AccountQuery>) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, b"").await?;
    let id = resolve_account(&st, &v.npub, q.account_id).await?;
    Ok(Json(json!({"version": 1, "grants": ledger::list_grants_for_admin(&st.pool, id).await?})))
}

async fn revoke_grant(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Path(id): Path<Uuid>) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, b"").await?;
    Ok(Json(ledger::revoke_grant(&st.pool, id, &v.npub, json!({"nip98": v.event_json})).await?))
}

async fn agent_status(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, b"").await?;
    Ok(Json(ledger::agent_status(&st.pool, &v.npub).await?))
}

async fn call(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Path(id): Path<Uuid>) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, b"").await?;
    if !ledger::call_visible_to(&st.pool, id, &v.npub).await? {
        return Err(LedgerError::NotFound.into());
    }
    Ok(Json(ledger::call_receipt(&st.pool, id).await?))
}

// ---------- relay ----------

fn relay_enabled(st: &AppState) -> ApiResult<&str> {
    st.config.tinfoil_api_key.as_deref().ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "service_unavailable", "Managed relay is not configured."))
}

fn permits(st: &AppState, agent: &str) -> ApiResult<(OwnedSemaphorePermit, OwnedSemaphorePermit)> {
    let busy = || ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many concurrent managed calls. Please retry shortly.");
    let g = st.global.clone().try_acquire_owned().map_err(|_| busy())?;
    let sem = st.per_agent.lock().unwrap().entry(agent.to_string()).or_insert_with(|| Arc::new(Semaphore::new(st.config.max_concurrent_per_agent))).clone();
    let a = sem.try_acquire_owned().map_err(|_| busy())?;
    Ok((g, a))
}

async fn passthrough_get(st: &AppState, target: String) -> ApiResult<Response> {
    let req = http::Request::get(&target).header("accept", "application/json").body(Full::new(Bytes::new())).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid target."))?;
    let res = relay::send(&st.client, req).await.map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, "upstream_unavailable", e.message))?;
    if res.status.is_redirection() {
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "upstream_unavailable", "Upstream redirect refused."));
    }
    let body = http_body_util::Limited::new(res.body, 1024 * 1024).collect().await.map_err(|_| ApiError::new(StatusCode::BAD_GATEWAY, "upstream_unavailable", "Attestation body unreadable or too large."))?.to_bytes();
    let mut out = HeaderMap::new();
    for name in ["content-type", relay::ROUTER_HOST_HEADER] {
        if let Some(v) = res.headers.get(name) {
            out.insert(http::HeaderName::from_static(name), v.clone());
        }
    }
    if let Some(h) = res.headers.get(relay::ROUTER_HOST_HEADER).and_then(|v| v.to_str().ok()) {
        st.policy.announce(h);
    }
    out.insert("access-control-expose-headers", "Tinfoil-Router-Host".parse().unwrap());
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = res.status;
    *r.headers_mut() = out;
    Ok(r)
}

fn valid_query_value(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | ',' | '_'))
}

#[derive(Deserialize)]
struct AttestationQuery {
    nonce: String,
    enclave: Option<String>,
    exclude: Option<String>,
}

async fn attestation(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Query(q): Query<AttestationQuery>) -> ApiResult<Response> {
    relay_enabled(&st)?;
    authenticate(&st, &method, &uri, &headers, b"").await?;
    let host = q.enclave.unwrap_or_default();
    if !valid_query_value(&q.nonce, 256) || !q.nonce.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "nonce must be hex."));
    }
    let origin = st.policy.origin(&host).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "upstream_not_allowed", "Enclave host is not allowed."))?;
    passthrough_get(&st, format!("{origin}/.well-known/tinfoil-attestation?nonce={}", q.nonce)).await
}

async fn router_attestation(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Query(q): Query<AttestationQuery>) -> ApiResult<Response> {
    relay_enabled(&st)?;
    authenticate(&st, &method, &uri, &headers, b"").await?;
    if !valid_query_value(&q.nonce, 256) || !q.nonce.chars().all(|c| c.is_ascii_hexdigit()) || q.exclude.as_ref().is_some_and(|e| !valid_query_value(e, 2048)) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid attestation query."));
    }
    let mut target = format!("{}/router-attestation?nonce={}", st.policy.atc_origin(), q.nonce);
    if let Some(e) = q.exclude {
        target.push_str(&format!("&exclude={e}"));
    }
    passthrough_get(&st, target).await
}

fn header_str<'a>(h: &'a HeaderMap, name: &str, required: bool) -> ApiResult<Option<&'a str>> {
    match relay::single_header(h, name) {
        Err(()) => Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", format!("{name} must appear once as text."))),
        Ok(None) if required => Err(ApiError::new(StatusCode::BAD_REQUEST, "missing_header", format!("{name} is required."))),
        Ok(v) => Ok(v),
    }
}

async fn infer(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let key = relay_enabled(&st)?.to_string();
    let v = authenticate(&st, &method, &uri, &headers, &body).await?;
    let call_id: Uuid = header_str(&headers, "x-ambulando-call-id", true)?.unwrap().parse().map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "X-Ambulando-Call-Id must be a UUID."))?;
    let grant_id: Uuid = header_str(&headers, "x-ambulando-grant-id", true)?.unwrap().parse().map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "X-Ambulando-Grant-Id must be a UUID."))?;
    let model = header_str(&headers, "x-tinfoil-model", true)?.unwrap().to_string();
    if !valid_query_value(&model, 128) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid X-Tinfoil-Model."));
    }
    let encapsulated = header_str(&headers, "ehbp-encapsulated-key", true)?.unwrap();
    if encapsulated.is_empty() || encapsulated.len() > 4096 || !encapsulated.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Ehbp-Encapsulated-Key must be hex; plaintext requests are refused."));
    }
    let host = relay::enclave_host(header_str(&headers, "x-tinfoil-enclave-url", true)?.unwrap()).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "upstream_not_allowed", "Invalid X-Tinfoil-Enclave-Url."))?;
    let origin = st.policy.origin(&host).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "upstream_not_allowed", "Upstream host is not allowed."))?;
    let requested_max: Option<i64> = match header_str(&headers, "x-tinfoil-max-output-tokens", false)? {
        Some(s) => Some(s.parse().ok().filter(|n: &i64| *n > 0).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid X-Tinfoil-Max-Output-Tokens."))?),
        None => None,
    };
    let path = uri.path().strip_prefix("/v1/relay").unwrap_or("/").to_string();
    let digest = auth::sha256_hex(&body);
    let _permits = permits(&st, &v.npub)?;

    let admitted = ledger::admit_with_limit(&st.pool, ledger::AdmitRequest { call_id, grant_id, agent_npub: &v.npub, model: &model, upstream_host: &host, path: &path, ciphertext_sha256: &digest }, requested_max).await?;
    let max_out = admitted.tariff.max_output_tokens;

    let mut req = http::Request::post(format!("{origin}{path}"));
    {
        let h = req.headers_mut().unwrap();
        for name in relay::FORWARD_REQUEST_HEADERS {
            if let Some(val) = headers.get(name) {
                h.insert(http::HeaderName::from_static(name), val.clone());
            }
        }
        h.insert("authorization", relay::header_value(&format!("Bearer {key}")));
        h.insert("x-tinfoil-request-usage-metrics", "true".parse().unwrap());
        h.insert("x-tinfoil-completion-count", "1".parse().unwrap());
        h.insert("x-tinfoil-model", relay::header_value(&model));
        h.insert("x-tinfoil-max-output-tokens", relay::header_value(&max_out.to_string()));
        h.insert("te", "trailers".parse().unwrap());
    }
    let req = match req.body(Full::new(body)) {
        Ok(r) => r,
        Err(_) => {
            ledger::release_undispatched(&st.pool, call_id, "request_build_failed").await?;
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Could not build upstream request."));
        }
    };
    // Once admitted, cancellation of the HTTP handler must not abandon an active
    // hold. A detached task owns the single dispatch through receipt of headers,
    // then the stream pump owns settlement even if nobody awaits the response.
    tokio::spawn(dispatch_admitted(st, call_id, req, _permits)).await
        .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "dispatch_failed", "Managed inference dispatch failed."))?
}

async fn dispatch_admitted(
    st: Shared,
    call_id: Uuid,
    req: http::Request<Full<Bytes>>,
    _permits: (OwnedSemaphorePermit, OwnedSemaphorePermit),
) -> ApiResult<Response> {
    if let Err(e) = ledger::mark_dispatched(&st.pool, call_id).await {
        let _ = ledger::release_undispatched(&st.pool, call_id, "dispatch_not_recorded").await;
        return Err(e.into());
    }
    let deadline = tokio::time::Instant::now() + st.config.call_timeout;
    let res = match tokio::time::timeout_at(deadline, relay::send(&st.client, req)).await {
        Ok(Ok(r)) => r,
        Err(_) => {
            // The request may have reached the provider. Never retry it automatically.
            ledger::finish(&st.pool, call_id, None, None, Some("upstream_header_timeout")).await?;
            tracing::warn!(call = %call_id, reason = "upstream_header_timeout", "pending_reconcile");
            return Err(ApiError::new(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout", "Upstream response timed out. Check the call receipt before retrying."));
        }
        Ok(Err(e)) => {
            if e.unsent {
                ledger::release_unsent(&st.pool, call_id, "upstream_connect_failed", true).await?;
            } else {
                ledger::finish(&st.pool, call_id, None, None, Some("upstream_send_failed")).await?;
            }
            tracing::warn!(call = %call_id, unsent = e.unsent, error = %e.message, "upstream send failed");
            return Err(ApiError::new(StatusCode::BAD_GATEWAY, "upstream_unavailable", "Managed model upstream unavailable."));
        }
    };
    if res.status.is_redirection() {
        ledger::finish(&st.pool, call_id, None, Some(res.status.as_u16()), Some("upstream_redirect")).await?;
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "upstream_unavailable", "Upstream redirect refused."));
    }
    let status = res.status;
    // Tinfoil: "Failed or rejected requests are not billed" (tinfoil.sh/pricing). A client-error status with no EHBP response
    // nonce was produced before the enclave opened the request (EHBP §5.3); without usage it is released, not held.
    // Authentication/authorization refusals (our upstream key or account was refused) cannot be billed even when the
    // enclave-hosted router sealed the error; other client errors qualify only when no enclave nonce is present.
    let rejected_before_enclave = relay::UNBILLED_AUTH_REJECTIONS.contains(&status.as_u16())
        || (relay::UNBILLED_REJECTIONS.contains(&status.as_u16()) && !res.headers.contains_key("ehbp-response-nonce"));
    let header_usage = relay::usage_header(&res.headers);
    let mut out_headers = HeaderMap::new();
    relay::copy_response_headers(&res.headers, &mut out_headers);
    out_headers.insert("x-ambulando-call-id", relay::header_value(&call_id.to_string()));
    out_headers.insert("cache-control", "no-store".parse().unwrap());

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(32);
    let pool = st.pool.clone();
    let (drain, drain_max) = (st.config.drain_timeout, st.config.drain_max_bytes);
    tokio::spawn(async move {
        let _permits = _permits;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let r = relay::pump(res.body, header_usage, tx, drain, drain_max, remaining).await;
        if rejected_before_enclave && r.usage.is_none() && r.failure.is_none() {
            match ledger::release_unsent(&pool, call_id, &format!("upstream_rejected_unbilled_{}", status.as_u16()), true).await {
                Ok(()) => tracing::info!(call = %call_id, status = status.as_u16(), "released: upstream rejected before enclave"),
                Err(e) => tracing::error!(call = %call_id, error = ?e, "release after rejection failed"),
            }
            return;
        }
        match ledger::finish(&pool, call_id, r.usage.as_deref(), Some(status.as_u16()), r.failure).await {
            Ok(ledger::Outcome::Settled { charge }) => tracing::info!(call = %call_id, charge, bytes = r.bytes, client_gone = r.client_gone, "settled"),
            Ok(ledger::Outcome::Pending { reason }) => tracing::warn!(call = %call_id, %reason, bytes = r.bytes, client_gone = r.client_gone, "pending_reconcile"),
            Err(e) => tracing::error!(call = %call_id, error = ?e, "settlement failed; call remains dispatched until recovery"),
        }
    });
    let mut resp = Response::new(Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)));
    *resp.status_mut() = status;
    *resp.headers_mut() = out_headers;
    Ok(resp)
}

// ---------- internal (ambulando-web) ----------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountBody {
    owner_kind: String,
    owner_ref: String,
    #[serde(default)]
    admin_npubs: Vec<String>,
}

async fn internal_account(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, &body).await?;
    require(&st.config.allocator_npubs, &v.npub)?;
    let b: AccountBody = parse_json(&body)?;
    for n in b.admin_npubs.iter().chain((b.owner_kind == "person").then_some(&b.owner_ref)) {
        nostr::key::PublicKey::parse(n).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid npub."))?;
    }
    let id = ledger::ensure_account(&st.pool, &b.owner_kind, &b.owner_ref, &b.admin_npubs).await?;
    Ok(Json(json!({"account_id": id, "owner_kind": b.owner_kind, "owner_ref": b.owner_ref})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectionBody {
    owner_kind: String,
    owner_ref: String,
}

/// Read-only balance projection for the website (which cannot sign as a locked password user).
async fn internal_projection(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, &body).await?;
    require(&st.config.allocator_npubs, &v.npub)?;
    let b: ProjectionBody = parse_json(&body)?;
    if b.owner_kind == "person" {
        nostr::key::PublicKey::parse(&b.owner_ref).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid npub."))?;
    }
    let id = ledger::ensure_account(&st.pool, &b.owner_kind, &b.owner_ref, &[]).await?;
    Ok(Json(ledger::projection(&st.pool, id).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AllocationBody {
    source_ref: String,
    account_id: Uuid,
    kind: String,
    amount_cents: i64,
    period_start: Option<DateTime<Utc>>,
    period_end: Option<DateTime<Utc>>,
    evidence: Value,
}

async fn internal_allocation(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, &body).await?;
    require(&st.config.allocator_npubs, &v.npub)?;
    let b: AllocationBody = parse_json(&body)?;
    let a = ledger::Allocation { source_ref: b.source_ref, account_id: b.account_id, kind: b.kind, amount_cents: b.amount_cents, period_start: b.period_start, period_end: b.period_end, evidence: b.evidence };
    Ok(Json(ledger::allocate(&st.pool, a, &v.npub, &st.config.payment_mode).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReversalBody {
    source_ref: String,
    allocation_source_ref: String,
    amount_cents: i64,
}

async fn internal_reversal(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, &body).await?;
    require(&st.config.allocator_npubs, &v.npub)?;
    let b: ReversalBody = parse_json(&body)?;
    Ok(Json(ledger::reverse(&st.pool, &b.source_ref, &b.allocation_source_ref, b.amount_cents, &v.npub).await?))
}

// ---------- admin ----------

async fn self_credit(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = authenticate(&st, &method, &uri, &headers, &body).await?;
    require(&st.config.self_credit_npubs, &v.npub)?;
    let mut nonces = v.event_json["tags"].as_array().into_iter().flatten().filter(|tag| tag[0] == "nonce");
    if !nonces.next().and_then(|t| t[1].as_str()).is_some_and(|s| {
        s.len() == 32 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) || nonces.next().is_some() {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "unauthenticated", "One signed nonce required."));
    }
    if uri.path() == "/admin/v1/historical" {
        if st.config.self_credit_npubs.len() != 1 {
            return Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden", "Single owner required."));
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Historical { batch: String }
        let Historical { batch } = parse_json(&body)?;
        if uri.query().is_some() || body.as_ref() != json!({"batch":batch}).to_string().as_bytes()
            || (batch != "preview" && !(batch.len()==64 && batch.bytes().all(|b| b.is_ascii_hexdigit()))) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Expected preview or batch digest."));
        }
        return Ok(Json(ledger::settlement(&st.pool, &v.npub, &batch, &v.event_id).await?));
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Request { request_id: Uuid }
    let Request { request_id } = parse_json(&body)?;
    if uri.query().is_some() || request_id.get_version_num() != 4 || request_id.get_variant() != uuid::Variant::RFC4122 || body.as_ref() != json!({"request_id": request_id}).to_string().as_bytes() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Canonical request_id body required."));
    }
    Ok(Json(ledger::self_credit(&st.pool, &v.npub, request_id, &v.event_id).await?))
}

async fn admin(st: &AppState, method: &Method, uri: &Uri, headers: &HeaderMap, body: &[u8]) -> ApiResult<Verified> {
    let v = authenticate(st, method, uri, headers, body).await?;
    require(&st.config.admin_npubs, &v.npub)?;
    Ok(v)
}

async fn admin_pending(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap) -> ApiResult<Json<Value>> {
    admin(&st, &method, &uri, &headers, b"").await?;
    Ok(Json(json!({"version": 1, "calls": ledger::pending_calls(&st.pool).await?})))
}

async fn admin_audit(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap) -> ApiResult<Json<Value>> {
    admin(&st, &method, &uri, &headers, b"").await?;
    Ok(Json(ledger::audit(&st.pool).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveBody {
    resolution: String,
    usage: Option<String>,
    evidence: String,
}

async fn admin_resolve(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Path(id): Path<Uuid>, body: Bytes) -> ApiResult<Json<Value>> {
    let v = admin(&st, &method, &uri, &headers, &body).await?;
    let b: ResolveBody = parse_json(&body)?;
    Ok(Json(ledger::resolve(&st.pool, id, &v.npub, &b.resolution, b.usage.as_deref(), &b.evidence).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TariffBody {
    id: String,
    model: String,
    input_pico_per_token: i64,
    cached_input_pico_per_token: Option<i64>,
    output_pico_per_token: i64,
    max_output_tokens: i32,
    #[serde(default)]
    notes: String,
}

async fn admin_tariff(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = admin(&st, &method, &uri, &headers, &body).await?;
    let b: TariffBody = parse_json(&body)?;
    if !valid_query_value(&b.id, 128) || !valid_query_value(&b.model, 128) || b.input_pico_per_token < 0 || b.output_pico_per_token < 0 || b.cached_input_pico_per_token.is_some_and(|c| c < 0) || b.max_output_tokens <= 0 {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "Invalid tariff."));
    }
    let t = crate::usage::Tariff { id: b.id, model: b.model, input: b.input_pico_per_token, cached_input: b.cached_input_pico_per_token, output: b.output_pico_per_token, max_output_tokens: b.max_output_tokens };
    ledger::create_tariff(&st.pool, &t, &b.notes, &v.npub).await?;
    Ok(Json(json!({"id": t.id, "created": true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActivateBody {
    model: String,
    tariff_id: Option<String>,
}

async fn admin_activate(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Json<Value>> {
    let v = admin(&st, &method, &uri, &headers, &body).await?;
    let b: ActivateBody = parse_json(&body)?;
    ledger::activate_tariff(&st.pool, &b.model, b.tariff_id.as_deref(), &v.npub).await?;
    Ok(Json(json!({"model": b.model, "tariff_id": b.tariff_id})))
}

async fn admin_expire(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap) -> ApiResult<Json<Value>> {
    admin(&st, &method, &uri, &headers, b"").await?;
    Ok(Json(json!({"expired_lots": ledger::expire_sweep(&st.pool).await?})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UsagePage {
    before: Option<i64>,
    limit: Option<i64>,
}

async fn customer_report(st: &AppState, owner: &str, page: UsagePage) -> ApiResult<Response> {
    let limit = page.limit.unwrap_or(25);
    if !(1..=100).contains(&limit) || page.before.is_some_and(|id| id <= 0) {
        return Err(LedgerError::BadRequest("Invalid usage page".into()).into());
    }
    let report: Value = sqlx::query_scalar(include_str!("customer.sql"))
        .bind(owner).bind(page.before).bind(limit)
        .fetch_one(&st.pool).await.map_err(LedgerError::from)?;
    Ok(([("cache-control","private, no-store")], Json(report)).into_response())
}

async fn personal_usage(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Query(page): Query<UsagePage>) -> ApiResult<Response> {
    let signer = authenticate(&st, &method, &uri, &headers, b"").await?;
    customer_report(&st, &signer.npub, page).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WebUsage {
    owner: String,
    before: Option<String>,
}

async fn web_usage(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let signer = authenticate(&st, &method, &uri, &headers, &body).await?;
    require(&st.config.reporter_npubs, &signer.npub)?;
    let q: WebUsage = parse_json(&body)?;
    if !q.owner.starts_with("npub1") || nostr::key::PublicKey::parse(&q.owner).is_err() {
        return Err(LedgerError::BadRequest("Invalid owner".into()).into());
    }
    let before = q.before.map(|v| v.parse()).transpose().map_err(|_| LedgerError::BadRequest("Invalid cursor".into()))?;
    customer_report(&st, &q.owner, UsagePage { before, limit: None }).await
}

pub const OPERATOR_SQL: &str = concat!(include_str!("operator_rows.sql"), include_str!("operator.sql"));
const ANALYTICS_SQL: &str = concat!(include_str!("operator_rows.sql"), include_str!("analytics.sql"));

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum OperatorPage {
    Customers { before: Option<Uuid> },
    Analytics {
        analytics: bool,
        days: Option<i32>,
        model: Option<String>,
        owner: Option<String>,
        agent: Option<String>,
        status: Option<String>,
        cursor: Option<String>,
        sort: Option<String>,
        dir: Option<String>,
        q: Option<String>,
        from: Option<String>,
        to: Option<String>,
    },
}

async fn operator_usage(State(st): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let signer = authenticate(&st, &method, &uri, &headers, &body).await?;
    require(&st.config.reporter_npubs, &signer.npub)?;
    let page: OperatorPage = parse_json(&body)?;
    let query = match page {
        OperatorPage::Customers { before } => sqlx::query_scalar(OPERATOR_SQL).bind(before),
        OperatorPage::Analytics { analytics, days, model, owner, agent, status, cursor, sort, dir, q, from, to } => {
            let sort = sort.as_deref().unwrap_or("at");
            let dir = dir.as_deref().unwrap_or("desc");
            let date = |value: String| {
                chrono::NaiveDate::parse_from_str(&value, "%Y-%m-%d").ok()
                    .filter(|d| value.len() == 10 && d.to_string() == value && !value.starts_with("0000"))
                    .ok_or_else(|| LedgerError::BadRequest("Invalid UTC date".into()))
            };
            let from = from.map(date).transpose()?;
            let to = to.map(date).transpose()?;
            let days = days.unwrap_or(30);
            if !analytics || !matches!(days, 0 | 1 | 7 | 30 | 90)
                || !matches!(sort, "at" | "cost" | "retail" | "input" | "output" | "margin")
                || !matches!(dir, "asc" | "desc")
                || q.as_ref().is_some_and(|v| v.chars().count() > 128 || v.contains('\0'))
                || (days != 0 && (from.is_some() || to.is_some()))
                || from.zip(to).is_some_and(|(a, b)| a > b)
                || !matches!(status.as_deref(), None | Some("paid" | "waived" | "pending" | "written_off"))
            {
                return Err(LedgerError::BadRequest("Invalid analytics filters".into()).into());
            }
            let mut boundary = None;
            let mut id = None;
            if let Some(token) = cursor {
                use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
                let invalid = || LedgerError::BadRequest("Invalid cursor".into());
                let bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| invalid())?;
                let (value, key) = std::str::from_utf8(&bytes).ok()
                    .and_then(|s| s.split_once('/')).ok_or_else(invalid)?;
                // Default ordering retains the original epoch-microseconds/UUID cursor.
                if sort == "at" {
                    let micros = value.parse::<i64>().map_err(|_| invalid())?;
                    DateTime::<Utc>::from_timestamp_micros(micros).ok_or_else(invalid)?;
                    boundary = Some(micros.to_string());
                } else if value != "null" {
                    boundary = Some(value.parse::<i128>().map_err(|_| invalid())?.to_string());
                }
                id = Some(Uuid::parse_str(key).map_err(|_| invalid())?);
            }
            sqlx::query_scalar(ANALYTICS_SQL).bind(days).bind(model).bind(owner)
                .bind(agent).bind(status).bind(boundary).bind(id)
                .bind(sort.to_owned()).bind(dir.to_owned()).bind(q).bind(from).bind(to)
        }
    };
    let report: Value = query
        .fetch_one(&st.pool).await.map_err(LedgerError::from)?;
    Ok(([("cache-control","private, no-store")], Json(report)).into_response())
}
