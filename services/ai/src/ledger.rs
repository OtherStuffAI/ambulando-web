//! The single managed-AI ledger. Every financial mutation is one Postgres transaction that locks the
//! billing account row (`SELECT … FOR UPDATE`), appends ledger entries and moves projections by exactly
//! those entries' deltas.

use crate::money::{self, ADMISSION_MIN};
use crate::usage::{self, Pricing, Tariff};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

#[derive(Debug)]
pub enum LedgerError {
    BadRequest(String),
    Forbidden,
    GrantInvalid(&'static str),
    InsufficientCredit { available: i64, required: i64 },
    AccountDebt { debt: i64 },
    CallReplayed(Value),
    Conflict(&'static str),
    NotFound,
    ModelNotPriced,
    Db(String),
}

impl From<sqlx::Error> for LedgerError {
    fn from(e: sqlx::Error) -> Self {
        LedgerError::Db(e.to_string())
    }
}

type Tx<'a> = Transaction<'a, Postgres>;
pub type LResult<T> = Result<T, LedgerError>;

pub const OPEN_STATES: [&str; 3] = ["held", "dispatched", "pending_reconcile"];

fn params_hash(v: &Value) -> String {
    hex::encode(Sha256::digest(v.to_string().as_bytes()))
}

async fn entry(
    tx: &mut Tx<'_>,
    account: Uuid,
    kind: &str,
    lot: Option<Uuid>,
    lot_delta: i64,
    debt_delta: i64,
    hold_delta: i64,
    call: Option<Uuid>,
    key: &str,
    actor: &str,
    memo: Value,
) -> LResult<()> {
    sqlx::query(
        "INSERT INTO ledger_entries (account_id, kind, lot_id, lot_delta, debt_delta, hold_delta, call_id, idempotency_key, actor, memo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    )
    .bind(account)
    .bind(kind)
    .bind(lot)
    .bind(lot_delta)
    .bind(debt_delta)
    .bind(hold_delta)
    .bind(call)
    .bind(key)
    .bind(actor)
    .bind(memo)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn lock_account(tx: &mut Tx<'_>, account: Uuid) -> LResult<i64> {
    let row = sqlx::query("SELECT debt FROM billing_accounts WHERE id = $1 FOR UPDATE").bind(account).fetch_optional(&mut **tx).await?;
    row.map(|r| r.get::<i64, _>("debt")).ok_or(LedgerError::NotFound)
}

pub struct Balances {
    pub monthly: i64,
    pub monthly_expires: Option<DateTime<Utc>>,
    pub purchased: i64,
    pub adopted: i64,
    pub trial: i64,
    pub held: i64,
    pub open_calls: i64,
    pub pending: i64,
    pub debt: i64,
}

impl Balances {
    pub fn available(&self) -> i64 {
        self.monthly + self.purchased + self.adopted + self.trial - self.held - self.debt
    }
}

async fn balances<'e, E: sqlx::PgExecutor<'e> + Copy>(ex: E, account: Uuid) -> LResult<Balances> {
    let lots = sqlx::query(
        "SELECT
           COALESCE(SUM(remaining) FILTER (WHERE kind='monthly_included'),0)::bigint AS monthly,
           MIN(expires_at) FILTER (WHERE kind='monthly_included' AND remaining > 0) AS monthly_expires,
           COALESCE(SUM(remaining) FILTER (WHERE kind='purchased'),0)::bigint AS purchased,
           COALESCE(SUM(remaining) FILTER (WHERE kind='adopted'),0)::bigint AS adopted,
           COALESCE(SUM(remaining) FILTER (WHERE kind='trial'),0)::bigint AS trial
         FROM lots WHERE account_id=$1 AND (expires_at IS NULL OR expires_at > now())",
    )
    .bind(account)
    .fetch_one(ex)
    .await?;
    let calls = sqlx::query(
        "SELECT COALESCE(SUM(hold_amount),0)::bigint AS held, COUNT(*) AS open_calls,
                COUNT(*) FILTER (WHERE state='pending_reconcile') AS pending
         FROM calls WHERE account_id=$1 AND state IN ('held','dispatched','pending_reconcile')",
    )
    .bind(account)
    .fetch_one(ex)
    .await?;
    let debt: i64 = sqlx::query_scalar("SELECT debt FROM billing_accounts WHERE id=$1").bind(account).fetch_optional(ex).await?.ok_or(LedgerError::NotFound)?;
    Ok(Balances {
        monthly: lots.get("monthly"),
        monthly_expires: lots.get("monthly_expires"),
        purchased: lots.get("purchased"),
        adopted: lots.get("adopted"),
        trial: lots.get("trial"),
        held: calls.get("held"),
        open_calls: calls.get("open_calls"),
        pending: calls.get("pending"),
        debt,
    })
}

// ---------- accounts ----------

// A personal billing identity, never an administrator role, workspace or agent identity.
pub const UNLIMITED_OWNER: &str = "npub1jss47s4fvv6usl7tn6yp5zamv2u60923ncgfea0e6thkza5p7c3q0afmzy";

fn unlimited_person(kind: &str, owner: &str) -> bool {
    kind == "person" && owner == UNLIMITED_OWNER
}

pub async fn ensure_account(pool: &PgPool, owner_kind: &str, owner_ref: &str, admins: &[String]) -> LResult<Uuid> {
    if !matches!(owner_kind, "person" | "workspace") || owner_ref.is_empty() || owner_ref.len() > 200 {
        return Err(LedgerError::BadRequest("invalid account owner".into()));
    }
    let mut tx = pool.begin().await?;
    sqlx::query("INSERT INTO billing_accounts (id, owner_kind, owner_ref) VALUES ($1,$2,$3) ON CONFLICT (owner_kind, owner_ref) DO NOTHING")
        .bind(Uuid::new_v4())
        .bind(owner_kind)
        .bind(owner_ref)
        .execute(&mut *tx)
        .await?;
    let id: Uuid = sqlx::query_scalar("SELECT id FROM billing_accounts WHERE owner_kind=$1 AND owner_ref=$2").bind(owner_kind).bind(owner_ref).fetch_one(&mut *tx).await?;
    let mut all: Vec<String> = admins.to_vec();
    if owner_kind == "person" {
        all.push(owner_ref.to_string());
    }
    for a in all {
        sqlx::query("INSERT INTO account_admins (account_id, npub) VALUES ($1,$2) ON CONFLICT DO NOTHING").bind(id).bind(a).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(id)
}

pub async fn is_admin(pool: &PgPool, account: Uuid, npub: &str) -> LResult<bool> {
    Ok(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM account_admins WHERE account_id=$1 AND npub=$2").bind(account).bind(npub).fetch_one(pool).await? > 0)
}

pub async fn projection(pool: &PgPool, account: Uuid) -> LResult<Value> {
    let row = sqlx::query("SELECT owner_kind, owner_ref FROM billing_accounts WHERE id=$1").bind(account).fetch_optional(pool).await?.ok_or(LedgerError::NotFound)?;
    let b = balances(pool, account).await?;
    let available = b.available();
    let owner_kind: String = row.get("owner_kind");
    let owner_ref: String = row.get("owner_ref");
    let unlimited = unlimited_person(&owner_kind, &owner_ref);
    let minimum = if unlimited { 0 } else { admission_minimum(pool).await? };
    let state = if unlimited { "ok" } else if b.debt > 0 { "debt" } else if available >= minimum { "ok" } else { "insufficient_credit" };
    Ok(json!({
        "version": 1,
        "account_id": account,
        "owner": if owner_kind == "person" { json!({"kind": "person", "npub": owner_ref}) } else { json!({"kind": "workspace", "workspace_id": owner_ref}) },
        "currency": "USD",
        "available": money::amount(available),
        "monthly_included": {"pico_usd": b.monthly.to_string(), "display": money::display(b.monthly), "expires_at": b.monthly_expires},
        "purchased": money::amount(b.purchased),
        "adopted": money::amount(b.adopted),
        "trial": money::amount(b.trial),
        "held": {"pico_usd": b.held.to_string(), "display": money::display(b.held), "open_calls": b.open_calls},
        "pending_reconcile": {"count": b.pending},
        "debt": money::amount(b.debt),
        "unlimited": unlimited,
        "admission": {"state": state, "minimum": money::amount(minimum)},
        "topup_options_usd_cents": money::TOPUP_OPTIONS_CENTS,
        "as_of": Utc::now(),
    }))
}

pub async fn entries(pool: &PgPool, account: Uuid, after: Option<i64>, limit: i64) -> LResult<Value> {
    let limit = limit.clamp(1, 100);
    let rows = sqlx::query(
        "SELECT id, kind, lot_id, lot_delta, debt_delta, hold_delta, call_id, actor, memo, created_at FROM ledger_entries
         WHERE account_id=$1 AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT $3",
    )
    .bind(account)
    .bind(after)
    .bind(limit + 1)
    .fetch_all(pool)
    .await?;
    let has_more = rows.len() as i64 > limit;
    let items: Vec<Value> = rows
        .iter()
        .take(limit as usize)
        .map(|r| {
            json!({"id": r.get::<i64,_>("id").to_string(), "kind": r.get::<String,_>("kind"), "lot_id": r.get::<Option<Uuid>,_>("lot_id"),
                   "lot_delta": money::amount(r.get("lot_delta")), "debt_delta": money::amount(r.get("debt_delta")), "hold_delta": money::amount(r.get("hold_delta")),
                   "call_id": r.get::<Option<Uuid>,_>("call_id"), "actor": r.get::<String,_>("actor"), "memo": r.get::<Value,_>("memo"),
                   "created_at": r.get::<DateTime<Utc>,_>("created_at")})
        })
        .collect();
    let next = if has_more { items.last().and_then(|v| v["id"].as_str().map(String::from)) } else { None };
    Ok(json!({"version": 1, "entries": items, "has_more": has_more, "next_cursor": next}))
}

// ---------- tariffs ----------

pub async fn create_tariff(pool: &PgPool, t: &Tariff, notes: &str, actor: &str) -> LResult<()> {
    let r = sqlx::query(
        "INSERT INTO tariffs (id, model, input_pico_per_token, cached_input_pico_per_token, output_pico_per_token, max_output_tokens, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
    )
    .bind(&t.id)
    .bind(&t.model)
    .bind(t.input)
    .bind(t.cached_input)
    .bind(t.output)
    .bind(t.max_output_tokens)
    .bind(notes)
    .bind(actor)
    .execute(pool)
    .await?;
    if r.rows_affected() == 0 {
        let same = tariff_by_id(pool, &t.id).await?.map(|e| e.model == t.model && e.input == t.input && e.cached_input == t.cached_input && e.output == t.output && e.max_output_tokens == t.max_output_tokens);
        if same != Some(true) {
            return Err(LedgerError::Conflict("tariff_conflict"));
        }
    }
    Ok(())
}

pub async fn activate_tariff(pool: &PgPool, model: &str, tariff_id: Option<&str>, actor: &str) -> LResult<()> {
    if let Some(id) = tariff_id {
        let t = tariff_by_id(pool, id).await?.ok_or(LedgerError::NotFound)?;
        if t.model != model || t.reservation().is_none() {
            return Err(LedgerError::BadRequest("tariff model mismatch or unsafe billing limits".into()));
        }
    }
    sqlx::query("INSERT INTO tariff_activations (model, tariff_id, activated_by) VALUES ($1,$2,$3)").bind(model).bind(tariff_id).bind(actor).execute(pool).await?;
    Ok(())
}

fn tariff_row(r: &sqlx::postgres::PgRow) -> Tariff {
    Tariff {
        id: r.get("id"),
        model: r.get("model"),
        input: r.get("input_pico_per_token"),
        cached_input: r.get("cached_input_pico_per_token"),
        output: r.get("output_pico_per_token"),
        max_output_tokens: r.get("max_output_tokens"),
    }
}

pub async fn tariff_by_id<'e, E: sqlx::PgExecutor<'e>>(ex: E, id: &str) -> LResult<Option<Tariff>> {
    Ok(sqlx::query("SELECT * FROM tariffs WHERE id=$1").bind(id).fetch_optional(ex).await?.map(|r| tariff_row(&r)))
}

pub async fn active_tariff<'e, E: sqlx::PgExecutor<'e>>(ex: E, model: &str) -> LResult<Option<Tariff>> {
    Ok(sqlx::query(
        "SELECT t.* FROM tariffs t JOIN (SELECT tariff_id FROM tariff_activations WHERE model=$1 ORDER BY id DESC LIMIT 1) a ON a.tariff_id = t.id WHERE t.model=$1",
    )
    .bind(model)
    .fetch_optional(ex)
    .await?
    .map(|r| tariff_row(&r)))
}

async fn active_rows(pool: &PgPool) -> LResult<Vec<sqlx::postgres::PgRow>> {
    let rows = sqlx::query(
        "SELECT t.* FROM tariffs t JOIN (SELECT DISTINCT ON (model) model, tariff_id FROM tariff_activations ORDER BY model, id DESC) a ON a.tariff_id = t.id AND a.model = t.model ORDER BY t.model",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Coarse account status means at least one model can start. Admission always
/// checks the exact model and available balance under the payer lock.
pub async fn admission_minimum(pool: &PgPool) -> LResult<i64> {
    Ok(active_rows(pool).await?.iter().filter_map(|r| tariff_row(r).reservation()).min().unwrap_or(ADMISSION_MIN))
}

pub async fn active_tariffs(pool: &PgPool) -> LResult<Vec<Value>> {
    Ok(active_rows(pool).await?
        .iter()
        .filter_map(|r| {
            let t = tariff_row(r);
            Some(json!({"minimum": money::amount(t.reservation()?), "id": t.id, "model": t.model, "input_pico_per_token": t.input.to_string(), "cached_input_pico_per_token": t.cached_input.map(|v| v.to_string()), "output_pico_per_token": t.output.to_string(), "max_output_tokens": t.max_output_tokens}))
        })
        .collect())
}

// ---------- grants ----------

pub struct NewGrant {
    pub grant_id: Uuid,
    pub account_id: Uuid,
    pub payer_npub: String,
    pub agent_npub: String,
    pub workspace_id: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub evidence: Value,
}

pub async fn create_grant(pool: &PgPool, g: NewGrant) -> LResult<Value> {
    if !is_admin(pool, g.account_id, &g.payer_npub).await? {
        return Err(LedgerError::Forbidden);
    }
    if !g.agent_npub.starts_with("npub1") || nostr::key::PublicKey::parse(&g.agent_npub).is_err() {
        return Err(LedgerError::BadRequest("agent_npub must be a valid npub".into()));
    }
    let terms = json!({"account_id": g.account_id, "payer": g.payer_npub, "agent": g.agent_npub, "workspace": g.workspace_id, "expires_at": g.expires_at});
    let th = params_hash(&terms);
    let r = sqlx::query(
        "INSERT INTO grants (id, account_id, payer_npub, agent_npub, workspace_id, expires_at, terms_hash, evidence) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
    )
    .bind(g.grant_id)
    .bind(g.account_id)
    .bind(&g.payer_npub)
    .bind(&g.agent_npub)
    .bind(&g.workspace_id)
    .bind(g.expires_at)
    .bind(&th)
    .bind(&g.evidence)
    .execute(pool)
    .await?;
    if r.rows_affected() == 0 {
        let existing: Option<String> = sqlx::query_scalar("SELECT terms_hash FROM grants WHERE id=$1").bind(g.grant_id).fetch_optional(pool).await?;
        if existing.as_deref() != Some(&th) {
            return Err(LedgerError::Conflict("grant_conflict"));
        }
    }
    grant_view(pool, g.grant_id).await
}

pub async fn grant_view(pool: &PgPool, id: Uuid) -> LResult<Value> {
    let r = sqlx::query("SELECT * FROM grants WHERE id=$1").bind(id).fetch_optional(pool).await?.ok_or(LedgerError::NotFound)?;
    Ok(grant_json(&r))
}

fn grant_json(r: &sqlx::postgres::PgRow) -> Value {
    let revoked: Option<DateTime<Utc>> = r.get("revoked_at");
    let expires: Option<DateTime<Utc>> = r.get("expires_at");
    let state = if revoked.is_some() { "revoked" } else if expires.is_some_and(|e| e <= Utc::now()) { "expired" } else { "active" };
    json!({"grant_id": r.get::<Uuid,_>("id"), "account_id": r.get::<Uuid,_>("account_id"), "payer_npub": r.get::<String,_>("payer_npub"),
           "agent_npub": r.get::<String,_>("agent_npub"), "workspace_id": r.get::<Option<String>,_>("workspace_id"), "expires_at": expires,
           "created_at": r.get::<DateTime<Utc>,_>("created_at"), "revoked_at": revoked, "state": state})
}

pub async fn list_grants_for_admin(pool: &PgPool, account: Uuid) -> LResult<Vec<Value>> {
    let rows = sqlx::query("SELECT * FROM grants WHERE account_id=$1 ORDER BY created_at DESC LIMIT 200").bind(account).fetch_all(pool).await?;
    Ok(rows.iter().map(grant_json).collect())
}

pub async fn revoke_grant(pool: &PgPool, id: Uuid, by: &str, evidence: Value) -> LResult<Value> {
    let account: Uuid = sqlx::query_scalar("SELECT account_id FROM grants WHERE id=$1").bind(id).fetch_optional(pool).await?.ok_or(LedgerError::NotFound)?;
    if !is_admin(pool, account, by).await? {
        return Err(LedgerError::Forbidden);
    }
    // Lock the account so revocation serialises with admissions.
    let mut tx = pool.begin().await?;
    lock_account(&mut tx, account).await?;
    sqlx::query("UPDATE grants SET revoked_at = now(), revoked_by=$2, revocation_evidence=$3 WHERE id=$1 AND revoked_at IS NULL").bind(id).bind(by).bind(evidence).execute(&mut *tx).await?;
    tx.commit().await?;
    grant_view(pool, id).await
}

pub async fn agent_status(pool: &PgPool, agent: &str) -> LResult<Value> {
    let minimum = admission_minimum(pool).await?;
    let rows = sqlx::query("SELECT g.*, a.owner_kind, a.owner_ref FROM grants g JOIN billing_accounts a ON g.account_id=a.id WHERE g.agent_npub=$1 ORDER BY g.created_at DESC LIMIT 50").bind(agent).fetch_all(pool).await?;
    let mut out = vec![];
    for r in rows {
        let mut g = grant_json(&r);
        let account: Uuid = r.get("account_id");
        let b = balances(pool, account).await?;
        let unlimited = unlimited_person(r.get("owner_kind"), r.get("owner_ref")) && r.get::<&str,_>("payer_npub") == UNLIMITED_OWNER;
        let admission = match g["state"].as_str() {
            Some("active") if unlimited => "ok",
            Some("active") if b.debt > 0 => "debt",
            Some("active") if b.available() >= minimum => "ok",
            Some("active") => "insufficient_credit",
            Some(s) => if s == "revoked" { "revoked" } else { "expired" },
            None => "unknown",
        };
        g["admission"] = json!(admission);
        g["available_at_least_gate"] = json!(admission == "ok");
        g["unlimited"] = json!(unlimited && admission == "ok");
        out.push(g);
    }
    Ok(json!({"version": 1, "agent_npub": agent, "grants": out, "topup_options_usd_cents": money::TOPUP_OPTIONS_CENTS}))
}

// ---------- calls ----------

pub struct AdmitRequest<'a> {
    pub call_id: Uuid,
    pub grant_id: Uuid,
    pub agent_npub: &'a str,
    pub model: &'a str,
    pub upstream_host: &'a str,
    pub path: &'a str,
    /// SHA-256 of the exact ciphertext body (also committed by the NIP-98 payload tag).
    pub ciphertext_sha256: &'a str,
}

pub struct Admitted {
    pub tariff: Tariff,
    pub account_id: Uuid,
}

pub async fn admit(pool: &PgPool, req: AdmitRequest<'_>) -> LResult<Admitted> {
    admit_with_limit(pool, req, None).await
}

/// Reserve against the exact cap the relay forwards to the enclave. No estimate
/// from the encrypted body or an agent is used to reduce the prompt bound.
pub async fn admit_with_limit(pool: &PgPool, req: AdmitRequest<'_>, requested_max: Option<i64>) -> LResult<Admitted> {
    if let Some(e) = replay_error(pool, req.call_id, req.agent_npub).await? {
        return Err(e);
    }
    let g = sqlx::query("SELECT account_id, agent_npub, expires_at, revoked_at FROM grants WHERE id=$1").bind(req.grant_id).fetch_optional(pool).await?.ok_or(LedgerError::GrantInvalid("grant_not_found"))?;
    let account: Uuid = g.get("account_id");
    let mut tx = pool.begin().await?;
    let debt = lock_account(&mut tx, account).await?;
    // Re-read the grant under the account lock so a concurrent revocation is honoured.
    let g = sqlx::query("SELECT g.agent_npub, g.payer_npub, g.expires_at, g.revoked_at, a.owner_kind, a.owner_ref FROM grants g JOIN billing_accounts a ON a.id=g.account_id WHERE g.id=$1").bind(req.grant_id).fetch_one(&mut *tx).await?;
    if g.get::<String, _>("agent_npub") != req.agent_npub {
        return Err(LedgerError::GrantInvalid("grant_not_for_agent"));
    }
    if g.get::<Option<DateTime<Utc>>, _>("revoked_at").is_some() {
        return Err(LedgerError::GrantInvalid("grant_revoked"));
    }
    if g.get::<Option<DateTime<Utc>>, _>("expires_at").is_some_and(|e| e <= Utc::now()) {
        return Err(LedgerError::GrantInvalid("grant_expired"));
    }
    let mut tariff = active_tariff(&mut *tx, req.model).await?.ok_or(LedgerError::ModelNotPriced)?;
    if let Some(requested) = requested_max {
        if requested <= 0 {
            return Err(LedgerError::BadRequest("Output cap must be positive".into()));
        }
        // A smaller cap must never turn an unsafe tariff into an active one.
        tariff.reservation().ok_or(LedgerError::ModelNotPriced)?;
        tariff.max_output_tokens = requested.min(i64::from(tariff.max_output_tokens)) as i32;
    }
    let ceiling = tariff.reservation().ok_or(LedgerError::ModelNotPriced)?;
    let unlimited = unlimited_person(g.get("owner_kind"), g.get("owner_ref")) && g.get::<&str,_>("payer_npub") == UNLIMITED_OWNER;
    let required = if unlimited { 0 } else { ceiling };
    if !unlimited && debt > 0 {
        return Err(LedgerError::AccountDebt { debt });
    }
    let available = {
        let lots: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(remaining),0)::bigint FROM lots WHERE account_id=$1 AND (expires_at IS NULL OR expires_at > now())").bind(account).fetch_one(&mut *tx).await?;
        let held: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(hold_amount),0)::bigint FROM calls WHERE account_id=$1 AND state IN ('held','dispatched','pending_reconcile')").bind(account).fetch_one(&mut *tx).await?;
        lots - held - debt
    };
    if !unlimited && available < required {
        return Err(LedgerError::InsufficientCredit { available, required });
    }
    let ins = sqlx::query(
        "INSERT INTO calls (id, account_id, grant_id, agent_npub, model, tariff_id, upstream_host, path, hold_amount, ciphertext_sha256, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'held') ON CONFLICT (id) DO NOTHING",
    )
    .bind(req.call_id)
    .bind(account)
    .bind(req.grant_id)
    .bind(req.agent_npub)
    .bind(req.model)
    .bind(&tariff.id)
    .bind(req.upstream_host)
    .bind(req.path)
    .bind(required)
    .bind(req.ciphertext_sha256)
    .execute(&mut *tx)
    .await?;
    if ins.rows_affected() == 0 {
        drop(tx);
        return Err(replay_error(pool, req.call_id, req.agent_npub).await?.unwrap_or(LedgerError::Conflict("call_id_unavailable")));
    }
    entry(&mut tx, account, "hold", None, 0, 0, required, Some(req.call_id), &format!("hold:{}", req.call_id), req.agent_npub, json!({"tariff": tariff.id, "model": req.model, "unlimited": unlimited, "output_cap": tariff.max_output_tokens})).await?;
    tx.commit().await?;
    Ok(Admitted { tariff, account_id: account })
}

/// A reused call id never re-dispatches. Only the agent that made the call receives its receipt; any other
/// authenticated caller gets a neutral conflict with no account, billing or digest data (UUID secrecy is not authority).
async fn replay_error(pool: &PgPool, call: Uuid, agent: &str) -> LResult<Option<LedgerError>> {
    let owner: Option<String> = sqlx::query_scalar("SELECT agent_npub FROM calls WHERE id=$1").bind(call).fetch_optional(pool).await?;
    Ok(match owner {
        None => None,
        Some(o) if o == agent => Some(LedgerError::CallReplayed(call_receipt(pool, call).await?)),
        Some(_) => Some(LedgerError::Conflict("call_id_unavailable")),
    })
}

/// Committed before any upstream byte is sent.
pub async fn mark_dispatched(pool: &PgPool, call: Uuid) -> LResult<()> {
    let r = sqlx::query("UPDATE calls SET state='dispatched', dispatched_at=now() WHERE id=$1 AND state='held'").bind(call).execute(pool).await?;
    if r.rows_affected() != 1 {
        return Err(LedgerError::Conflict("call_not_held"));
    }
    Ok(())
}

async fn lock_call(tx: &mut Tx<'_>, call: Uuid) -> LResult<(Uuid, String, i64, String, String)> {
    let account: Uuid = sqlx::query_scalar("SELECT account_id FROM calls WHERE id=$1").bind(call).fetch_optional(&mut **tx).await?.ok_or(LedgerError::NotFound)?;
    lock_account(tx, account).await?;
    let r = sqlx::query("SELECT state, hold_amount, tariff_id, model FROM calls WHERE id=$1 FOR UPDATE").bind(call).fetch_one(&mut **tx).await?;
    Ok((account, r.get("state"), r.get("hold_amount"), r.get("tariff_id"), r.get("model")))
}

async fn release_hold(tx: &mut Tx<'_>, account: Uuid, call: Uuid, hold: i64, actor: &str, memo: Value) -> LResult<()> {
    entry(tx, account, "hold_release", None, 0, 0, -hold, Some(call), &format!("hold_release:{call}"), actor, memo).await
}

/// Release only when the call was never dispatched (no upstream byte could have been sent).
pub async fn release_undispatched(pool: &PgPool, call: Uuid, reason: &str) -> LResult<()> {
    release_unsent(pool, call, reason, false).await
}

/// Release a call whose upstream connection failed before any request byte was written.
/// `after_dispatch` permits the dispatched state for exactly that proven-unsent case.
pub async fn release_unsent(pool: &PgPool, call: Uuid, reason: &str, after_dispatch: bool) -> LResult<()> {
    let mut tx = pool.begin().await?;
    let (account, state, hold, _, _) = lock_call(&mut tx, call).await?;
    if !(state == "held" || (after_dispatch && state == "dispatched")) {
        return Err(LedgerError::Conflict("call_dispatched"));
    }
    release_hold(&mut tx, account, call, hold, "relay", json!({"reason": reason})).await?;
    sqlx::query("UPDATE calls SET state='released', reason=$2, finished_at=now() WHERE id=$1").bind(call).bind(reason).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

// A zero reservation is exclusive to the owner. Check the immutable grant
// decision before waiving a charge. Old nonzero holds keep their historical terms.
async fn bill(tx: &mut Tx<'_>, account: Uuid, call: Uuid, hold: i64, metered: i64, actor: &str) -> LResult<(i64, i64)> {
    if hold != 0 {
        return Ok((metered, charge(tx, account, call, metered, actor).await?));
    }
    let waived: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ledger_entries e JOIN billing_accounts a ON a.id=e.account_id
         WHERE e.account_id=$1 AND e.call_id=$2 AND e.kind='hold' AND e.hold_delta=0
         AND e.memo->>'unlimited'='true' AND a.owner_kind='person' AND a.owner_ref=$3)")
        .bind(account).bind(call).bind(UNLIMITED_OWNER).fetch_one(&mut **tx).await?;
    if !waived {
        return Err(LedgerError::Forbidden);
    }
    entry(tx, account, "charge", None, 0, 0, 0, Some(call), &format!("meter:{call}"), actor,
          json!({"unlimited": true, "metered_pico_usd": metered.to_string()})).await?;
    Ok((0, 0))
}

/// Debit `amount` across unexpired lots in spend order; any shortfall becomes debt.
async fn charge(tx: &mut Tx<'_>, account: Uuid, call: Uuid, amount: i64, actor: &str) -> LResult<i64> {
    let lots = sqlx::query(
        "SELECT id, remaining FROM lots WHERE account_id=$1 AND remaining > 0 AND (expires_at IS NULL OR expires_at > now())
         ORDER BY CASE kind WHEN 'monthly_included' THEN 0 WHEN 'trial' THEN 1 WHEN 'purchased' THEN 2 ELSE 3 END, expires_at NULLS LAST, created_at, id FOR UPDATE",
    )
    .bind(account)
    .fetch_all(&mut **tx)
    .await?;
    let mut left = amount;
    for l in lots {
        if left == 0 {
            break;
        }
        let id: Uuid = l.get("id");
        let take = left.min(l.get::<i64, _>("remaining"));
        sqlx::query("UPDATE lots SET remaining = remaining - $2 WHERE id=$1").bind(id).bind(take).execute(&mut **tx).await?;
        entry(tx, account, "charge", Some(id), -take, 0, 0, Some(call), &format!("charge:{call}:{id}"), actor, json!({})).await?;
        left -= take;
    }
    if left > 0 {
        sqlx::query("UPDATE billing_accounts SET debt = debt + $2 WHERE id=$1").bind(account).bind(left).execute(&mut **tx).await?;
        entry(tx, account, "debt", None, 0, left, 0, Some(call), &format!("debt:{call}"), actor, json!({"reason": "charge_exceeded_credit"})).await?;
    }
    Ok(left)
}

pub enum Outcome {
    Settled { charge: i64 },
    Pending { reason: String },
}

/// Settle from the upstream usage metrics, or move to pending_reconcile when usage cannot be priced.
async fn frozen_output_cap(tx: &mut Tx<'_>, call: Uuid, tariff: &Tariff) -> LResult<i64> {
    let cap = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT (memo->>'output_cap')::bigint FROM ledger_entries WHERE idempotency_key=$1 AND call_id=$2 AND kind='hold'")
        .bind(format!("hold:{call}")).bind(call).fetch_one(&mut **tx).await?;
    Ok(cap.unwrap_or(i64::from(tariff.max_output_tokens)))
}

pub async fn finish(pool: &PgPool, call: Uuid, usage_raw: Option<&str>, upstream_status: Option<u16>, failure: Option<&str>) -> LResult<Outcome> {
    let mut tx = pool.begin().await?;
    let (account, state, hold, tariff_id, model) = lock_call(&mut tx, call).await?;
    if state != "dispatched" {
        return Err(LedgerError::Conflict("call_not_dispatched"));
    }
    let tariff = tariff_by_id(&mut *tx, &tariff_id).await?.ok_or(LedgerError::NotFound)?;
    let output_cap = frozen_output_cap(&mut tx, call, &tariff).await?;
    let parsed = usage_raw.map(usage::parse);
    let pricing = match (&failure, &parsed) {
        (Some(f), _) => Err(f.to_string()),
        (None, None) => Err("missing_usage".to_string()),
        (None, Some(Err(e))) => Err(e.to_string()),
        (None, Some(Ok(_))) if model != tariff.model => Err("tariff_model_mismatch".to_string()),
        (None, Some(Ok(u))) if u.completion > output_cap => Err("completion_exceeds_bound".to_string()),
        (None, Some(Ok(u))) => match usage::price(u, &tariff) {
            Pricing::Charge(c) if hold != 0 && c > hold => Err("charge_exceeds_hold".to_string()),
            Pricing::Charge(c) => Ok(c),
            Pricing::Uncertain(r) => Err(r.to_string()),
        },
    };
    let usage_json = match &parsed {
        Some(Ok(u)) => Some(serde_json::to_value(u).unwrap_or(Value::Null)),
        _ => None,
    };
    let cost_signal = match &parsed {
        Some(Ok(u)) => u.cost_usd.clone(),
        _ => None,
    };
    let out = match pricing {
        Ok(c) => {
            release_hold(&mut tx, account, call, hold, "relay", json!({"reason": "settled"})).await?;
            let (c, shortfall) = bill(&mut tx, account, call, hold, c, "relay").await?;
            sqlx::query("UPDATE calls SET state='settled', usage_raw=$2, usage=$3, charge=$4, cost_signal=$5, upstream_status=$6, finished_at=now(), reason=$7 WHERE id=$1")
                .bind(call)
                .bind(usage_raw)
                .bind(&usage_json)
                .bind(c)
                .bind(&cost_signal)
                .bind(upstream_status.map(i32::from))
                .bind(if shortfall > 0 { Some("charge_exceeded_credit") } else { None })
                .execute(&mut *tx)
                .await?;
            Outcome::Settled { charge: c }
        }
        Err(reason) => {
            sqlx::query("UPDATE calls SET state='pending_reconcile', usage_raw=$2, usage=$3, cost_signal=$4, upstream_status=$5, reason=$6 WHERE id=$1")
                .bind(call)
                .bind(usage_raw)
                .bind(&usage_json)
                .bind(&cost_signal)
                .bind(upstream_status.map(i32::from))
                .bind(&reason)
                .execute(&mut *tx)
                .await?;
            Outcome::Pending { reason }
        }
    };
    tx.commit().await?;
    Ok(out)
}

/// Startup recovery: never-dispatched holds are released; dispatched calls become pending.
pub async fn recover(pool: &PgPool) -> LResult<(u64, u64)> {
    let held: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM calls WHERE state='held'").fetch_all(pool).await?;
    let mut released = 0;
    for c in held {
        if release_undispatched(pool, c, "relay_restart_before_dispatch").await.is_ok() {
            released += 1;
        }
    }
    let r = sqlx::query("UPDATE calls SET state='pending_reconcile', reason='relay_restart_after_dispatch' WHERE state='dispatched'").execute(pool).await?;
    Ok((released, r.rows_affected()))
}

pub async fn call_receipt(pool: &PgPool, call: Uuid) -> LResult<Value> {
    let r = sqlx::query("SELECT * FROM calls WHERE id=$1").bind(call).fetch_optional(pool).await?.ok_or(LedgerError::NotFound)?;
    Ok(json!({
        "version": 1, "call_id": call, "account_id": r.get::<Uuid,_>("account_id"), "grant_id": r.get::<Uuid,_>("grant_id"),
        "agent_npub": r.get::<String,_>("agent_npub"), "model": r.get::<String,_>("model"), "tariff_id": r.get::<String,_>("tariff_id"),
        "ciphertext_sha256": r.get::<String,_>("ciphertext_sha256"), "upstream_host": r.get::<String,_>("upstream_host"), "path": r.get::<String,_>("path"),
        "state": r.get::<String,_>("state"), "reason": r.get::<Option<String>,_>("reason"), "hold": money::amount(r.get("hold_amount")),
        "charge": r.get::<Option<i64>,_>("charge").map(money::amount), "usage": r.get::<Option<Value>,_>("usage"),
        "provider_cost_signal_usd": r.get::<Option<String>,_>("cost_signal"), "upstream_status": r.get::<Option<i32>,_>("upstream_status"),
        "resolution": r.get::<Option<Value>,_>("resolution"),
        "created_at": r.get::<DateTime<Utc>,_>("created_at"), "dispatched_at": r.get::<Option<DateTime<Utc>>,_>("dispatched_at"), "finished_at": r.get::<Option<DateTime<Utc>>,_>("finished_at"),
    }))
}

pub async fn call_visible_to(pool: &PgPool, call: Uuid, npub: &str) -> LResult<bool> {
    let r = sqlx::query("SELECT account_id, agent_npub FROM calls WHERE id=$1").bind(call).fetch_optional(pool).await?.ok_or(LedgerError::NotFound)?;
    Ok(r.get::<String, _>("agent_npub") == npub || is_admin(pool, r.get("account_id"), npub).await?)
}

pub async fn pending_calls(pool: &PgPool) -> LResult<Vec<Value>> {
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM calls WHERE state='pending_reconcile' ORDER BY created_at LIMIT 500").fetch_all(pool).await?;
    let mut out = vec![];
    for id in ids {
        out.push(call_receipt(pool, id).await?);
    }
    Ok(out)
}

/// Reviewed administrator resolution of a pending call.
pub async fn resolve(pool: &PgPool, call: Uuid, admin: &str, resolution: &str, usage_raw: Option<&str>, evidence: &str) -> LResult<Value> {
    if evidence.trim().is_empty() {
        return Err(LedgerError::BadRequest("evidence is required".into()));
    }
    let mut tx = pool.begin().await?;
    let (account, state, hold, tariff_id, model) = lock_call(&mut tx, call).await?;
    if state != "pending_reconcile" {
        return Err(LedgerError::Conflict("call_not_pending"));
    }
    // Only this known legacy pricing gap may reuse a saved receipt. In particular,
    // never treat the surviving half of an ambiguous header/trailer pair as trusted.
    let stored = if resolution == "settle" && usage_raw.is_none() {
        sqlx::query_scalar::<_, String>(
            "SELECT usage_raw FROM calls WHERE id=$1 AND reason='cached_tokens_without_cached_tariff'
             AND upstream_status=200 AND model='gpt-oss-120b' AND tariff_id='gpt-oss-120b_tinfoil-list-2026-12-10_x2'
             AND usage_raw IS NOT NULL")
            .bind(call).fetch_optional(&mut *tx).await?
    } else {
        None
    };
    let usage_raw = usage_raw.or(stored.as_deref());
    let res = json!({"resolution": resolution, "reused_stored_receipt": stored.is_some(), "by": admin, "evidence": evidence, "usage_raw": usage_raw, "at": Utc::now()});
    match resolution {
        "settle" => {
            let raw = usage_raw.ok_or_else(|| LedgerError::BadRequest("usage is required".into()))?;
            let u = usage::parse(raw).map_err(|e| LedgerError::BadRequest(e.into()))?;
            let t = tariff_by_id(&mut *tx, &tariff_id).await?.ok_or(LedgerError::NotFound)?;
            if t.model != model {
                return Err(LedgerError::BadRequest("tariff model mismatch".into()));
            }
            if u.completion > frozen_output_cap(&mut tx, call, &t).await? {
                return Err(LedgerError::BadRequest("Completion exceeded the enforced output cap".into()));
            }
            let c = match usage::price(&u, &t) {
                Pricing::Charge(c) => c,
                Pricing::Uncertain(r) => return Err(LedgerError::BadRequest(format!("usage cannot be priced: {r}"))),
            };
            release_hold(&mut tx, account, call, hold, admin, json!({"reason": "reviewed_settle"})).await?;
            let (c, _) = bill(&mut tx, account, call, hold, c, admin).await?;
            sqlx::query("UPDATE calls SET state='settled', usage_raw=$2, usage=$3, charge=$4, resolution=$5, cost_signal=$6, finished_at=now() WHERE id=$1")
                .bind(call).bind(raw).bind(serde_json::to_value(&u).unwrap_or(Value::Null)).bind(c).bind(&res).bind(&u.cost_usd).execute(&mut *tx).await?;
        }
        "release" | "write_off" => {
            release_hold(&mut tx, account, call, hold, admin, json!({"reason": resolution})).await?;
            if resolution == "write_off" {
                entry(&mut tx, account, "write_off", None, 0, 0, 0, Some(call), &format!("writeoff:{call}"), admin, json!({"evidence": evidence})).await?;
            }
            let st = if resolution == "release" { "resolved_released" } else { "resolved_written_off" };
            sqlx::query("UPDATE calls SET state=$2, resolution=$3, finished_at=now() WHERE id=$1").bind(call).bind(st).bind(&res).execute(&mut *tx).await?;
        }
        _ => return Err(LedgerError::BadRequest("resolution must be settle, release or write_off".into())),
    }
    tx.commit().await?;
    call_receipt(pool, call).await
}

// ---------- allocations ----------

pub mod owner_trial;

pub struct Allocation {
    pub source_ref: String,
    pub account_id: Uuid,
    pub kind: String,
    pub amount_cents: i64,
    pub period_start: Option<DateTime<Utc>>,
    pub period_end: Option<DateTime<Utc>>,
    pub evidence: Value,
}

pub async fn allocate(pool: &PgPool, a: Allocation, actor: &str, payment_mode: &str) -> LResult<Value> {
    if a.source_ref.is_empty() || a.source_ref.len() > 200 {
        return Err(LedgerError::BadRequest("invalid source_ref".into()));
    }
    match a.kind.as_str() {
        "monthly_included" => {
            if a.amount_cents != money::MONTHLY_INCLUDED_CENTS {
                return Err(LedgerError::BadRequest("monthly_included amount must be 5000 cents".into()));
            }
            match (a.period_start, a.period_end) {
                (Some(s), Some(e)) if e > s => {}
                _ => return Err(LedgerError::BadRequest("monthly_included needs period_start < period_end".into())),
            }
        }
        "purchased" => {
            if !money::TOPUP_OPTIONS_CENTS.contains(&a.amount_cents) || a.period_start.is_some() || a.period_end.is_some() {
                return Err(LedgerError::BadRequest("purchased amount must be 2500 or 5000 cents without a period".into()));
            }
        }
        "trial" => {
            if payment_mode != "test" {
                return Err(LedgerError::BadRequest("trial allocations require PAYMENT_MODE=test".into()));
            }
            if a.amount_cents != 2100 || a.period_start.is_some() || a.period_end.is_some() {
                return Err(LedgerError::BadRequest("trial amount must be 2100 cents without a period".into()));
            }
            let authorization_id = a.evidence.get("authorization_id").and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok()).filter(|id| !id.is_nil())
                .ok_or_else(|| LedgerError::BadRequest("trial requires a non-nil evidence.authorization_id UUID".into()))?;
            if a.source_ref != format!("test:trial:{authorization_id}:{}", a.account_id) {
                return Err(LedgerError::BadRequest("trial source_ref must bind the authorization and account IDs".into()));
            }
        }
        _ => return Err(LedgerError::BadRequest("kind must be monthly_included, purchased or trial".into())),
    }
    if a.evidence.get("mode").and_then(Value::as_str) != Some(payment_mode) {
        return Err(LedgerError::BadRequest(format!("evidence.mode must be {payment_mode}")));
    }
    if a.source_ref.starts_with("test:owner-trial:") {
        return Err(LedgerError::Forbidden);
    }
    apply_allocation(pool, a, actor, None).await
}

// Shared transaction for validated allocator requests and the release-only owner grant.
async fn apply_allocation(pool: &PgPool, a: Allocation, actor: &str, owner: Option<&str>) -> LResult<Value> {
    let amount = money::cents_to_pico(a.amount_cents).ok_or_else(|| LedgerError::BadRequest("amount overflow".into()))?;
    let ph = params_hash(&json!({"account": a.account_id, "kind": a.kind, "amount": a.amount_cents, "ps": a.period_start, "pe": a.period_end}));
    let mut tx = pool.begin().await?;
    let debt = lock_account(&mut tx, a.account_id).await?;
    if let Some(npub) = owner {
        let matches: bool = sqlx::query_scalar("SELECT owner_kind='person' AND owner_ref=$2 FROM billing_accounts WHERE id=$1")
            .bind(a.account_id).bind(npub).fetch_one(&mut *tx).await?;
        if !matches {
            return Err(LedgerError::Forbidden);
        }
    }
    if let Some(r) = sqlx::query("SELECT id, params_hash FROM lots WHERE source_ref=$1").bind(&a.source_ref).fetch_optional(&mut *tx).await? {
        if r.get::<String, _>("params_hash") != ph {
            return Err(LedgerError::Conflict("allocation_conflict"));
        }
        let id: Uuid = r.get("id");
        drop(tx);
        return lot_view(pool, id, true).await;
    }
    if a.kind == "monthly_included" {
        let dup: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM lots WHERE account_id=$1 AND kind='monthly_included' AND period_start=$2").bind(a.account_id).bind(a.period_start).fetch_one(&mut *tx).await?;
        if dup > 0 {
            return Err(LedgerError::Conflict("allocation_conflict"));
        }
    }
    let lot = Uuid::new_v4();
    let repay = debt.min(amount);
    sqlx::query("INSERT INTO lots (id, account_id, kind, source_ref, amount, remaining, period_start, expires_at, params_hash, evidence) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")
        .bind(lot).bind(a.account_id).bind(&a.kind).bind(&a.source_ref).bind(amount).bind(amount - repay).bind(a.period_start).bind(a.period_end).bind(&ph).bind(&a.evidence)
        .execute(&mut *tx).await?;
    entry(&mut tx, a.account_id, "allocation", Some(lot), amount, 0, 0, None, &format!("alloc:{}", a.source_ref), actor, json!({"kind": a.kind, "evidence": a.evidence})).await?;
    if repay > 0 {
        sqlx::query("UPDATE billing_accounts SET debt = debt - $2 WHERE id=$1").bind(a.account_id).bind(repay).execute(&mut *tx).await?;
        entry(&mut tx, a.account_id, "debt_repayment", Some(lot), -repay, -repay, 0, None, &format!("debt_repayment:{}", a.source_ref), actor, json!({})).await?;
    }
    tx.commit().await?;
    lot_view(pool, lot, false).await
}

async fn lot_view(pool: &PgPool, id: Uuid, replayed: bool) -> LResult<Value> {
    let r = sqlx::query("SELECT * FROM lots WHERE id=$1").bind(id).fetch_one(pool).await?;
    Ok(json!({"lot_id": id, "account_id": r.get::<Uuid,_>("account_id"), "kind": r.get::<String,_>("kind"), "source_ref": r.get::<String,_>("source_ref"),
              "amount": money::amount(r.get("amount")), "remaining": money::amount(r.get("remaining")), "expires_at": r.get::<Option<DateTime<Utc>>,_>("expires_at"), "replayed": replayed}))
}

pub async fn reverse(pool: &PgPool, source_ref: &str, allocation_ref: &str, amount_cents: i64, actor: &str) -> LResult<Value> {
    let amount = money::cents_to_pico(amount_cents).filter(|a| *a > 0).ok_or_else(|| LedgerError::BadRequest("invalid amount".into()))?;
    let lot = sqlx::query("SELECT id, account_id, amount FROM lots WHERE source_ref=$1").bind(allocation_ref).fetch_optional(pool).await?.ok_or(LedgerError::NotFound)?;
    let (lot_id, account): (Uuid, Uuid) = (lot.get("id"), lot.get("account_id"));
    let ph = params_hash(&json!({"lot": lot_id, "amount": amount_cents}));
    let mut tx = pool.begin().await?;
    lock_account(&mut tx, account).await?;
    if let Some(r) = sqlx::query("SELECT params_hash, removed, debt_added FROM reversals WHERE source_ref=$1").bind(source_ref).fetch_optional(&mut *tx).await? {
        if r.get::<String, _>("params_hash") != ph {
            return Err(LedgerError::Conflict("allocation_conflict"));
        }
        return Ok(json!({"source_ref": source_ref, "removed": money::amount(r.get("removed")), "debt_added": money::amount(r.get("debt_added")), "replayed": true}));
    }
    let prior: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(amount),0)::bigint FROM reversals WHERE lot_id=$1").bind(lot_id).fetch_one(&mut *tx).await?;
    if prior + amount > lot.get::<i64, _>("amount") {
        return Err(LedgerError::BadRequest("reversal exceeds allocation".into()));
    }
    let remaining: i64 = sqlx::query_scalar("SELECT remaining FROM lots WHERE id=$1 FOR UPDATE").bind(lot_id).fetch_one(&mut *tx).await?;
    let removed = remaining.min(amount);
    let debt_added = amount - removed;
    if removed > 0 {
        sqlx::query("UPDATE lots SET remaining = remaining - $2 WHERE id=$1").bind(lot_id).bind(removed).execute(&mut *tx).await?;
    }
    entry(&mut tx, account, "reversal", Some(lot_id), -removed, debt_added, 0, None, &format!("reversal:{source_ref}"), actor, json!({"amount": amount.to_string()})).await?;
    if debt_added > 0 {
        sqlx::query("UPDATE billing_accounts SET debt = debt + $2 WHERE id=$1").bind(account).bind(debt_added).execute(&mut *tx).await?;
    }
    sqlx::query("INSERT INTO reversals (source_ref, lot_id, amount, removed, debt_added, params_hash) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(source_ref).bind(lot_id).bind(amount).bind(removed).bind(debt_added).bind(&ph).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"source_ref": source_ref, "removed": money::amount(removed), "debt_added": money::amount(debt_added), "replayed": false}))
}

/// Record expiry entries for monthly lots past their period end. Availability already excludes them.
pub async fn expire_sweep(pool: &PgPool) -> LResult<u64> {
    let lots = sqlx::query("SELECT id, account_id FROM lots WHERE expires_at <= now() AND remaining > 0").fetch_all(pool).await?;
    let mut n = 0;
    for l in lots {
        let (id, account): (Uuid, Uuid) = (l.get("id"), l.get("account_id"));
        let mut tx = pool.begin().await?;
        lock_account(&mut tx, account).await?;
        let rem: i64 = sqlx::query_scalar("SELECT remaining FROM lots WHERE id=$1 FOR UPDATE").bind(id).fetch_one(&mut *tx).await?;
        if rem > 0 {
            sqlx::query("UPDATE lots SET remaining = 0 WHERE id=$1").bind(id).execute(&mut *tx).await?;
            entry(&mut tx, account, "expiry", Some(id), -rem, 0, 0, None, &format!("expiry:{id}"), "service", json!({})).await?;
            n += 1;
        }
        tx.commit().await?;
    }
    Ok(n)
}

/// Re-derive every projection from the append-only entries.
pub async fn audit(pool: &PgPool) -> LResult<Value> {
    let lot_mismatch: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM lots l WHERE l.remaining <> (SELECT COALESCE(SUM(lot_delta),0) FROM ledger_entries e WHERE e.lot_id = l.id)",
    )
    .fetch_one(pool)
    .await?;
    let debt_mismatch: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM billing_accounts a WHERE a.debt <> (SELECT COALESCE(SUM(debt_delta),0) FROM ledger_entries e WHERE e.account_id = a.id)",
    )
    .fetch_one(pool)
    .await?;
    let hold_mismatch: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM billing_accounts a WHERE
           (SELECT COALESCE(SUM(hold_delta),0) FROM ledger_entries e WHERE e.account_id = a.id) <>
           (SELECT COALESCE(SUM(hold_amount),0) FROM calls c WHERE c.account_id = a.id AND c.state IN ('held','dispatched','pending_reconcile'))",
    )
    .fetch_one(pool)
    .await?;
    let outstanding = sqlx::query(
        "SELECT count(*) FILTER (WHERE state='pending_reconcile') pending,
                count(*) FILTER (WHERE state='held') held,
                count(*) FILTER (WHERE state='dispatched') dispatched,
                floor(extract(epoch FROM now() - min(created_at) FILTER (WHERE state='pending_reconcile')))::bigint oldest
         FROM calls WHERE state IN ('held', 'dispatched', 'pending_reconcile')")
        .fetch_one(pool).await?;
    let pending: i64 = outstanding.get("pending");
    let unlimited_accounts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM billing_accounts WHERE owner_kind='person' AND owner_ref=$1")
        .bind(UNLIMITED_OWNER).fetch_one(pool).await?;
    let meters = sqlx::query(include_str!("unlimited_audit.sql")).bind(UNLIMITED_OWNER).fetch_one(pool).await?;
    let mismatches: i64 = meters.get("mismatches");
    Ok(json!({"unlimited_accounts": unlimited_accounts,
              "held_calls": outstanding.get::<i64,_>("held"),
              "dispatched_calls": outstanding.get::<i64,_>("dispatched"),
              "oldest_pending_seconds": outstanding.get::<Option<i64>,_>("oldest"), "unlimited_meter_mismatches": mismatches,
              "unlimited_settlements": meters.get::<i64,_>("settlements"),
              "unlimited_metered_pico_usd": meters.get::<String,_>("metered"),
              "ok": mismatches == 0 && lot_mismatch == 0 && debt_mismatch == 0 && hold_mismatch == 0, "lot_mismatches": lot_mismatch, "debt_mismatches": debt_mismatch, "hold_mismatches": hold_mismatch, "pending_reconcile": pending}))
}

/// Returns false when this NIP-98 event id was already used.
pub async fn consume_event_id(pool: &PgPool, id: &str) -> LResult<bool> {
    let r = sqlx::query("INSERT INTO nip98_seen (event_id) VALUES ($1) ON CONFLICT DO NOTHING").bind(id).execute(pool).await?;
    Ok(r.rows_affected() == 1)
}

pub async fn prune_event_ids(pool: &PgPool) -> LResult<()> {
    sqlx::query("DELETE FROM nip98_seen WHERE seen_at < now() - interval '10 minutes'").execute(pool).await?;
    Ok(())
}
