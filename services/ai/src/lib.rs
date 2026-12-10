pub mod api;
pub mod auth;
pub mod config;
pub mod ledger;
pub mod money;
pub mod relay;
pub mod usage;

use std::sync::Arc;

pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

pub const BUILD: &str = env!("CARGO_PKG_VERSION");

/// Build shared state; `policy` and `client` are injected so tests can target a loopback fake upstream.
pub fn state(pool: sqlx::PgPool, config: config::Config, policy: Arc<dyn relay::UpstreamPolicy>, client: relay::UpstreamClient) -> api::Shared {
    let global = Arc::new(tokio::sync::Semaphore::new(config.max_concurrent_global));
    Arc::new(api::AppState { pool, config, policy, client, build: option_env!("AMBULANDO_AI_BUILD").unwrap_or(BUILD).to_string(), global, per_agent: Default::default() })
}

/// Background maintenance: expiry sweep and NIP-98 replay cache pruning.
pub fn spawn_maintenance(pool: sqlx::PgPool) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(300));
        loop {
            tick.tick().await;
            if let Err(e) = ledger::expire_sweep(&pool).await {
                tracing::warn!(error = ?e, "expiry sweep failed");
            }
            let _ = ledger::prune_event_ids(&pool).await;
        }
    });
}
