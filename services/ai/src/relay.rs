//! Ciphertext-only Tinfoil EHBP relay. Bodies are never parsed or decrypted. The upstream Tinfoil key
//! is attached here and only for allowlisted HTTPS hosts. Usage arrives in `X-Tinfoil-Usage-Metrics`
//! (header for non-streaming, HTTP trailer for streaming responses) and is consumed, not forwarded.

use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt as _, Full};
use hyper_util::client::legacy::connect::dns::Name;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

pub const USAGE_HEADER: &str = "x-tinfoil-usage-metrics";
/// Client-error statuses that Tinfoil documents as unbilled when returned before the enclave opened the request.
pub const UNBILLED_REJECTIONS: [u16; 9] = [400, 401, 402, 403, 404, 405, 413, 415, 422];
/// Refusals of the relay's own upstream credential/account: never billable, with or without an enclave nonce.
pub const UNBILLED_AUTH_REJECTIONS: [u16; 3] = [401, 402, 403];
pub const ROUTER_HOST_HEADER: &str = "tinfoil-router-host";

/// Decides which upstream origins may receive the Tinfoil key.
pub trait UpstreamPolicy: Send + Sync {
    /// Absolute origin (scheme://authority) for an allowed host, else None.
    fn origin(&self, host: &str) -> Option<String>;
    /// Origin of the attestation catalogue (ATC).
    fn atc_origin(&self) -> String;
    /// Record a router host announced by the ATC via `Tinfoil-Router-Host`.
    fn announce(&self, host: &str);
}

/// Production policy: exact configured hosts plus ATC-announced `*.tinfoil.sh` routers within a TTL.
pub struct TinfoilPolicy {
    exact: HashSet<String>,
    atc_host: String,
    suffix: String,
    ttl: Duration,
    announced: Mutex<HashMap<String, Instant>>,
}

impl TinfoilPolicy {
    pub fn new(exact: Vec<String>, atc_host: String, suffix: String, ttl: Duration) -> Self {
        Self { exact: exact.into_iter().map(|h| h.to_ascii_lowercase()).collect(), atc_host: atc_host.to_ascii_lowercase(), suffix: suffix.to_ascii_lowercase(), ttl, announced: Mutex::new(HashMap::new()) }
    }
    fn well_formed(&self, host: &str) -> bool {
        !host.is_empty()
            && host.len() <= 253
            && host.ends_with(&self.suffix)
            && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
            && !host.starts_with('.')
            && !host.contains("..")
    }
}

impl UpstreamPolicy for TinfoilPolicy {
    fn origin(&self, host: &str) -> Option<String> {
        let host = host.to_ascii_lowercase();
        if !self.well_formed(&host) {
            return None;
        }
        let ok = self.exact.contains(&host) || self.announced.lock().unwrap().get(&host).is_some_and(|t| t.elapsed() < self.ttl);
        ok.then(|| format!("https://{host}"))
    }
    fn atc_origin(&self) -> String {
        format!("https://{}", self.atc_host)
    }
    fn announce(&self, host: &str) {
        let host = host.trim().to_ascii_lowercase();
        if self.well_formed(&host) {
            self.announced.lock().unwrap().insert(host, Instant::now());
        }
    }
}

/// Parse `X-Tinfoil-Enclave-Url` into a bare host. Only `https://host[/]` (port 443 implied) is accepted.
pub fn enclave_host(v: &str) -> Option<String> {
    let u: Uri = v.trim().parse().ok()?;
    if u.scheme_str() != Some("https") {
        return None;
    }
    let a = u.authority()?;
    if a.as_str().contains('@') || a.port_u16().is_some_and(|p| p != 443) {
        return None;
    }
    if !(u.path() == "/" || u.path().is_empty()) || u.query().is_some() {
        return None;
    }
    Some(a.host().to_ascii_lowercase())
}

pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !(v.is_private() || v.is_loopback() || v.is_link_local() || v.is_broadcast() || v.is_documentation() || v.is_unspecified() || v.is_multicast()
                || o[0] == 0 || (o[0] == 100 && (o[1] & 0xc0) == 64) || (o[0] == 192 && o[1] == 0 && o[2] == 0) || (o[0] == 198 && (o[1] & 0xfe) == 18) || o[0] >= 240)
        }
        IpAddr::V6(v) => {
            if let Some(m) = v.to_ipv4_mapped() {
                return is_public(IpAddr::V4(m));
            }
            let s = v.segments();
            !(v.is_loopback() || v.is_unspecified() || v.is_multicast() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 || s[0] == 0x2001 && s[1] == 0xdb8)
        }
    }
}

/// DNS resolver that refuses non-public destinations (unless explicitly allowed for local tests).
#[derive(Clone)]
pub struct PublicResolver {
    pub allow_loopback: bool,
}

impl tower_service::Service<Name> for PublicResolver {
    type Response = std::vec::IntoIter<SocketAddr>;
    type Error = std::io::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;
    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }
    fn call(&mut self, name: Name) -> Self::Future {
        let allow_loopback = self.allow_loopback;
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            let ok: Vec<SocketAddr> = addrs.into_iter().filter(|a| is_public(a.ip()) || (allow_loopback && a.ip().is_loopback())).collect();
            if ok.is_empty() {
                return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "upstream resolved to no public address"));
            }
            Ok(ok.into_iter())
        })
    }
}

pub type UpstreamClient = Client<hyper_rustls::HttpsConnector<HttpConnector<PublicResolver>>, Full<Bytes>>;

#[allow(deprecated)]
pub fn client(allow_loopback: bool, allow_plain_http: bool) -> UpstreamClient {
    let mut http = HttpConnector::new_with_resolver(PublicResolver { allow_loopback });
    http.enforce_http(false);
    http.set_connect_timeout(Some(Duration::from_secs(10)));
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("tls versions")
        .with_root_certificates(rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() })
        .with_no_client_auth();
    let builder = hyper_rustls::HttpsConnectorBuilder::new().with_tls_config(tls);
    let https = if allow_plain_http { builder.https_or_http() } else { builder.https_only() }.enable_http1().enable_http2().wrap_connector(http);
    Client::builder(TokioExecutor::new()).build(https)
}

/// Headers copied from the client to upstream (all others are dropped).
pub const FORWARD_REQUEST_HEADERS: [&str; 3] = ["ehbp-encapsulated-key", "content-type", "accept"];
/// Headers copied from upstream back to the client.
pub const FORWARD_RESPONSE_HEADERS: [&str; 3] = ["ehbp-response-nonce", "content-type", "cache-control"];

pub fn single_header<'a>(h: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, ()> {
    let mut it = h.get_all(name).iter();
    let first = it.next();
    if it.next().is_some() {
        return Err(());
    }
    match first {
        None => Ok(None),
        Some(v) => v.to_str().map(Some).map_err(|_| ()),
    }
}

/// This exception to single-header handling is exclusively for provider usage.
/// Authorization and other security-sensitive headers remain strictly single-valued.
pub fn usage_header(headers: &HeaderMap) -> Result<Option<String>, ()> {
    let mut usage = None;
    merge_usage(&mut usage, headers)?;
    Ok(usage)
}

fn merge_usage(usage: &mut Option<String>, headers: &HeaderMap) -> Result<(), ()> {
    for value in headers.get_all(USAGE_HEADER) {
        let value = value.to_str().map_err(|_| ())?;
        match usage {
            None => *usage = Some(value.to_owned()),
            Some(first) if crate::usage::same_observation(first, value) => {}
            Some(_) => return Err(()),
        }
    }
    Ok(())
}

pub struct Forwarded {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: hyper::body::Incoming,
}

/// Errors from sending the upstream request. `unsent` is true only when the connection failed before any request byte.
pub struct SendError {
    pub unsent: bool,
    pub message: String,
}

pub async fn send(client: &UpstreamClient, req: Request<Full<Bytes>>) -> Result<Forwarded, SendError> {
    match client.request(req).await {
        Ok(res) => {
            let (parts, body) = res.into_parts();
            Ok(Forwarded { status: parts.status, headers: parts.headers, body })
        }
        Err(e) => Err(SendError { unsent: e.is_connect(), message: e.to_string() }),
    }
}

/// Result of streaming an upstream response.
#[derive(Debug, Default)]
pub struct StreamResult {
    pub usage: Option<String>,
    pub failure: Option<&'static str>,
    pub client_gone: bool,
    pub bytes: u64,
}

/// Forward data frames to the client channel; capture the usage trailer; keep draining (bounded) if the client leaves.
pub async fn pump(
    mut body: hyper::body::Incoming,
    header_usage: Result<Option<String>, ()>,
    tx: tokio::sync::mpsc::Sender<Result<Bytes, std::io::Error>>,
    drain_timeout: Duration,
    drain_max_bytes: u64,
    total_timeout: Duration,
) -> StreamResult {
    let mut r = StreamResult::default();
    match header_usage {
        Ok(v) => r.usage = v,
        Err(()) => r.failure = Some("invalid_usage_header"),
    }
    let started = Instant::now();
    let mut gone_at: Option<(Instant, u64)> = None;
    loop {
        let deadline = match gone_at {
            Some((t, _)) => (t + drain_timeout).min(started + total_timeout),
            None => started + total_timeout,
        };
        let frame = match tokio::time::timeout_at(deadline.into(), body.frame()).await {
            Err(_) => {
                r.failure = Some(if gone_at.is_some() { "drain_timeout" } else { "upstream_timeout" });
                break;
            }
            Ok(None) => break,
            Ok(Some(Err(_))) => {
                r.failure = Some("upstream_stream_error");
                break;
            }
            Ok(Some(Ok(f))) => f,
        };
        if frame.is_trailers() {
            if let Ok(t) = frame.into_trailers() {
                if merge_usage(&mut r.usage, &t).is_err() {
                    r.failure = Some("ambiguous_usage");
                }
            }
            continue;
        }
        if let Ok(data) = frame.into_data() {
            r.bytes += data.len() as u64;
            if gone_at.is_none() {
                // A connected but stalled downstream must not keep a hold and a
                // concurrency permit open forever by filling the forwarding queue.
                match tokio::time::timeout_at(deadline.into(), tx.send(Ok(data))).await {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) => {
                        r.client_gone = true;
                        gone_at = Some((Instant::now(), r.bytes));
                    }
                    Err(_) => {
                        r.failure = Some("downstream_timeout");
                        break;
                    }
                }
            } else if let Some((_, at)) = gone_at {
                if r.bytes - at > drain_max_bytes {
                    r.failure = Some("drain_bound_exceeded");
                    break;
                }
            }
        }
    }
    r
}

pub fn copy_response_headers(from: &HeaderMap, to: &mut HeaderMap) {
    for name in FORWARD_RESPONSE_HEADERS {
        for v in from.get_all(name) {
            to.append(http::HeaderName::from_static(name), v.clone());
        }
    }
}

pub fn plain_response(status: StatusCode, body: Bytes, headers: HeaderMap) -> Response<Full<Bytes>> {
    let mut r = Response::new(Full::new(body));
    *r.status_mut() = status;
    *r.headers_mut() = headers;
    r
}

pub fn header_value(s: &str) -> HeaderValue {
    HeaderValue::from_str(s).unwrap_or_else(|_| HeaderValue::from_static("invalid"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_matching_usage_fields_can_repeat() {
        let mut h = HeaderMap::new();
        let usage = "model=m,prompt=1,completion=2,extra=x";
        h.append(USAGE_HEADER, header_value(usage));
        h.append(USAGE_HEADER, header_value("extra=x, completion=2,prompt=1,model=m"));
        assert!(single_header(&h, USAGE_HEADER).is_err());
        assert_eq!(usage_header(&h).unwrap().as_deref(), Some(usage));
        for bad in [
            "model=m,prompt=1,completion=2,extra=y",
            "model=m,prompt=1,completion=2",
            "model=m,prompt=1,completion=2,extra=x,prompt=1",
            "malformed",
        ] {
            let mut conflicting = h.clone();
            conflicting.append(USAGE_HEADER, header_value(bad));
            assert!(usage_header(&conflicting).is_err());
        }
    }

    #[test]
    fn enclave_url_parsing() {
        assert_eq!(enclave_host("https://inference.tinfoil.sh").as_deref(), Some("inference.tinfoil.sh"));
        assert_eq!(enclave_host("https://inference.tinfoil.sh/").as_deref(), Some("inference.tinfoil.sh"));
        assert_eq!(enclave_host("http://inference.tinfoil.sh"), None);
        assert_eq!(enclave_host("https://u@inference.tinfoil.sh"), None);
        assert_eq!(enclave_host("https://inference.tinfoil.sh:8443"), None);
        assert_eq!(enclave_host("https://inference.tinfoil.sh/x"), None);
    }
    #[test]
    fn policy_exact_and_announced() {
        let p = TinfoilPolicy::new(vec!["inference.tinfoil.sh".into()], "atc.tinfoil.sh".into(), ".tinfoil.sh".into(), Duration::from_secs(60));
        assert_eq!(p.origin("inference.tinfoil.sh").as_deref(), Some("https://inference.tinfoil.sh"));
        assert_eq!(p.origin("router1.inf.tinfoil.sh"), None);
        p.announce("router1.inf.tinfoil.sh");
        assert!(p.origin("router1.inf.tinfoil.sh").is_some());
        p.announce("evil.example.com");
        assert_eq!(p.origin("evil.example.com"), None);
        assert_eq!(p.origin("tinfoil.sh.evil.com"), None);
        let p0 = TinfoilPolicy::new(vec![], "atc.tinfoil.sh".into(), ".tinfoil.sh".into(), Duration::from_secs(0));
        p0.announce("r.tinfoil.sh");
        assert_eq!(p0.origin("r.tinfoil.sh"), None);
    }
    #[test]
    fn public_ips() {
        assert!(!is_public("127.0.0.1".parse().unwrap()));
        assert!(!is_public("10.1.2.3".parse().unwrap()));
        assert!(!is_public("169.254.169.254".parse().unwrap()));
        assert!(!is_public("100.64.0.1".parse().unwrap()));
        assert!(!is_public("::1".parse().unwrap()));
        assert!(!is_public("fd00::1".parse().unwrap()));
        assert!(!is_public("::ffff:10.0.0.1".parse().unwrap()));
        assert!(is_public("1.1.1.1".parse().unwrap()));
        assert!(is_public("2606:4700::1111".parse().unwrap()));
    }
}
