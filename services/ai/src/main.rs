use ambulando_ai::{config::Config, ledger, relay, MIGRATOR};
use std::sync::Arc;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into())).init();
    let config = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("configuration error: {e}");
            std::process::exit(2);
        }
    };
    let pool = sqlx::postgres::PgPoolOptions::new().max_connections(20).connect(&config.database_url).await.expect("database connection");
    MIGRATOR.run(&pool).await.expect("migrations");
    let (released, pending) = ledger::recover(&pool).await.expect("startup recovery");
    tracing::info!(released, pending, "startup recovery complete");
    ambulando_ai::spawn_maintenance(pool.clone());
    let policy = Arc::new(relay::TinfoilPolicy::new(config.upstream_hosts.clone(), config.atc_host.clone(), config.upstream_suffix.clone(), config.router_host_ttl));
    let client = relay::client(false, false);
    let port = config.port;
    let mut state = ambulando_ai::state(pool, config, policy, client);
    if let Some(approval) = option_env!("AMBULANDO_AI_OWNER_TRIAL_APPROVAL") {
        let verified = ledger::owner_trial::verify(
            &state.pool, &state.config.payment_mode, &state.config.public_base_url,
            approval, option_env!("AMBULANDO_AI_OWNER_TRIAL_ACCOUNT").unwrap_or_default(),
        ).await.is_ok();
        // Opt-in releases ship with a review marker. Only verified readback clears it.
        let build = &mut Arc::get_mut(&mut state).expect("unshared startup state").build;
        if verified {
            *build = build.trim_end_matches("-review").to_owned();
        } else {
            tracing::warn!("release verification needs review");
            if !build.ends_with("-review") {
                build.push_str("-review");
            }
        }
    }
    let app = ambulando_ai::api::router(state);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.expect("bind");
    tracing::info!(port, "ambulando-ai listening");
    axum::serve(listener, app).with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
    .expect("server");
}
