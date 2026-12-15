use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Config {
    pub database_url: String,
    /// Public origin used in NIP-98 `u` tags, e.g. https://ai.ambulando.example
    pub public_base_url: String,
    pub port: u16,
    /// Relay is disabled (503) when absent. Never logged.
    pub tinfoil_api_key: Option<String>,
    pub upstream_hosts: Vec<String>,
    pub atc_host: String,
    pub upstream_suffix: String,
    pub router_host_ttl: Duration,
    pub allocator_npubs: Vec<String>,
    pub reporter_npubs: Vec<String>,
    pub self_credit_npubs: Vec<String>,
    pub admin_npubs: Vec<String>,
    /// "test" or "live": allocations must carry matching payment evidence.
    pub payment_mode: String,
    pub max_request_bytes: usize,
    pub drain_timeout: Duration,
    pub drain_max_bytes: u64,
    pub call_timeout: Duration,
    pub max_concurrent_per_agent: usize,
    pub max_concurrent_global: usize,
}

fn list(v: &str) -> Vec<String> {
    v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

fn num<T: std::str::FromStr>(name: &str, default: T) -> Result<T, String> {
    match std::env::var(name) {
        Ok(v) => v.parse().map_err(|_| format!("{name} is not a valid number")),
        Err(_) => Ok(default),
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let req = |k: &str| std::env::var(k).map_err(|_| format!("{k} is required"));
        let payment_mode = std::env::var("PAYMENT_MODE").unwrap_or_else(|_| "test".into());
        if !matches!(payment_mode.as_str(), "test" | "live") {
            return Err("PAYMENT_MODE must be test or live".into());
        }
        let public_base_url = req("PUBLIC_BASE_URL")?.trim_end_matches('/').to_string();
        if !(public_base_url.starts_with("https://") || public_base_url.starts_with("http://127.0.0.1") || public_base_url.starts_with("http://localhost")) {
            return Err("PUBLIC_BASE_URL must be https (or loopback http)".into());
        }
        let validate_npubs = |k: &str| -> Result<Vec<String>, String> {
            let v = list(&std::env::var(k).unwrap_or_default());
            for n in &v {
                nostr::key::PublicKey::parse(n).map_err(|_| format!("{k} contains an invalid npub"))?;
            }
            Ok(v)
        };
        let reporters = validate_npubs("REPORTER_NPUBS")?;
        let admins = validate_npubs("ADMIN_NPUBS")?;
        let allocators = validate_npubs("ALLOCATOR_NPUBS")?;
        let self_credit_npubs = validate_npubs("SELF_CREDIT_NPUBS")?;
        if self_credit_npubs.iter().any(|n| !n.starts_with("npub1") || reporters.contains(n) || allocators.contains(n)) {
            return Err("SELF_CREDIT_NPUBS requires human npubs separate from reporting and allocator keys".into());
        }
        if reporters.iter().any(|n| admins.contains(n) || allocators.contains(n)) {
            return Err("Reporting keys must be separate from administrator and allocator keys".into());
        }
        Ok(Config {
            database_url: req("DATABASE_URL")?,
            public_base_url,
            port: num("PORT", 80)?,
            tinfoil_api_key: std::env::var("TINFOIL_API_KEY").ok().filter(|s| !s.is_empty()),
            upstream_hosts: list(&std::env::var("TINFOIL_UPSTREAM_HOSTS").unwrap_or_else(|_| "inference.tinfoil.sh".into())),
            atc_host: std::env::var("TINFOIL_ATC_HOST").unwrap_or_else(|_| "atc.tinfoil.sh".into()),
            upstream_suffix: std::env::var("TINFOIL_UPSTREAM_SUFFIX").unwrap_or_else(|_| ".tinfoil.sh".into()),
            router_host_ttl: Duration::from_secs(num("ROUTER_HOST_TTL_SECS", 3600)?),
            allocator_npubs: allocators,
            reporter_npubs: reporters,
            self_credit_npubs,
            admin_npubs: admins,
            payment_mode,
            max_request_bytes: num("MAX_REQUEST_BYTES", 8 * 1024 * 1024)?,
            drain_timeout: Duration::from_secs(num("DRAIN_TIMEOUT_SECS", 120)?),
            drain_max_bytes: num("DRAIN_MAX_BYTES", 64 * 1024 * 1024)?,
            call_timeout: Duration::from_secs(num("CALL_TIMEOUT_SECS", 600)?),
            max_concurrent_per_agent: num("MAX_CONCURRENT_PER_AGENT", 4)?,
            max_concurrent_global: num("MAX_CONCURRENT_GLOBAL", 64)?,
        })
    }
}
