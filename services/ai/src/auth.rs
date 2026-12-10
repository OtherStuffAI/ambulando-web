//! NIP-98 HTTP auth verification using the rust-nostr `nostr` crate (event id + BIP-340 signature).

use base64::Engine;
use nostr::nips::nip19::ToBech32;
use nostr::event::{Event, Kind};
use sha2::{Digest, Sha256};

pub const MAX_SKEW_SECS: i64 = 60;

#[derive(Debug, Clone)]
pub struct Verified {
    pub npub: String,
    pub event_id: String,
    pub event_json: serde_json::Value,
}

#[derive(Debug, PartialEq)]
pub enum AuthError {
    Missing,
    Malformed,
    BadSignature,
    WrongKind,
    Stale,
    UrlMismatch,
    MethodMismatch,
    PayloadMismatch,
}

pub fn sha256_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

fn tag<'a>(ev: &'a Event, name: &str) -> Vec<&'a str> {
    ev.tags
        .iter()
        .filter_map(|t| {
            let s = t.as_slice();
            (s.len() >= 2 && s[0] == name).then(|| s[1].as_str())
        })
        .collect()
}

/// Verify `Authorization: Nostr <base64 event>` over the exact absolute URL, method and body.
pub fn verify(header: Option<&str>, url: &str, method: &str, body: &[u8], now: i64) -> Result<Verified, AuthError> {
    let h = header.ok_or(AuthError::Missing)?;
    let b64 = h.strip_prefix("Nostr ").ok_or(AuthError::Malformed)?.trim();
    if b64.len() > 16 * 1024 {
        return Err(AuthError::Malformed);
    }
    let raw = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| AuthError::Malformed)?;
    let json = std::str::from_utf8(&raw).map_err(|_| AuthError::Malformed)?;
    let ev = Event::from_json(json).map_err(|_| AuthError::Malformed)?;
    ev.verify().map_err(|_| AuthError::BadSignature)?;
    if ev.kind != Kind::HttpAuth {
        return Err(AuthError::WrongKind);
    }
    let created = ev.created_at.as_secs() as i64;
    if (created - now).abs() > MAX_SKEW_SECS {
        return Err(AuthError::Stale);
    }
    let u = tag(&ev, "u");
    if u.len() != 1 || u[0] != url {
        return Err(AuthError::UrlMismatch);
    }
    let m = tag(&ev, "method");
    if m.len() != 1 || !m[0].eq_ignore_ascii_case(method) {
        return Err(AuthError::MethodMismatch);
    }
    let p = tag(&ev, "payload");
    if body.is_empty() {
        if p.len() > 1 || (p.len() == 1 && p[0] != sha256_hex(b"")) {
            return Err(AuthError::PayloadMismatch);
        }
    } else if p.len() != 1 || !p[0].eq_ignore_ascii_case(&sha256_hex(body)) {
        return Err(AuthError::PayloadMismatch);
    }
    Ok(Verified {
        npub: ev.pubkey.to_bech32().map_err(|_| AuthError::Malformed)?,
        event_id: ev.id.to_hex(),
        event_json: serde_json::from_str(json).map_err(|_| AuthError::Malformed)?,
    })
}

/// Test/client helper: signs a NIP-98 header with caller-supplied keys.
pub mod testsign {
    use base64::Engine;
    use nostr::event::{EventBuilder, FinalizeEvent, Kind, Tag};
    use nostr::key::Keys;
    use nostr::types::Timestamp;

    pub fn header(keys: &Keys, url: &str, method: &str, body: &[u8], created_at: u64) -> String {
        // A random nonce tag keeps two otherwise identical requests in the same second distinct.
        let nonce = hex::encode(uuid::Uuid::new_v4().as_bytes());
        let mut tags = vec![Tag::custom("u", [url]), Tag::custom("method", [method]), Tag::custom("nonce", [nonce])];
        if !body.is_empty() {
            tags.push(Tag::custom("payload", [super::sha256_hex(body)]));
        }
        let ev = EventBuilder::new(Kind::HttpAuth, "").tags(tags).custom_created_at(Timestamp::from(created_at)).finalize(keys).unwrap();
        format!("Nostr {}", base64::engine::general_purpose::STANDARD.encode(ev.as_json()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::key::Keys;
    #[test]
    fn verifies_exact_request() {
        let k = Keys::generate();
        let now = 1_800_000_000;
        let h = testsign::header(&k, "https://ai.example/v1/x?a=1", "POST", b"cipher", now as u64);
        let v = verify(Some(&h), "https://ai.example/v1/x?a=1", "POST", b"cipher", now).unwrap();
        assert_eq!(v.npub, k.public_key().to_bech32().unwrap());
        assert_eq!(verify(Some(&h), "https://ai.example/v1/x", "POST", b"cipher", now).unwrap_err(), AuthError::UrlMismatch);
        assert_eq!(verify(Some(&h), "https://ai.example/v1/x?a=1", "GET", b"cipher", now).unwrap_err(), AuthError::MethodMismatch);
        assert_eq!(verify(Some(&h), "https://ai.example/v1/x?a=1", "POST", b"other", now).unwrap_err(), AuthError::PayloadMismatch);
        assert_eq!(verify(Some(&h), "https://ai.example/v1/x?a=1", "POST", b"cipher", now + 120).unwrap_err(), AuthError::Stale);
        assert_eq!(verify(None, "u", "GET", b"", now).unwrap_err(), AuthError::Missing);
    }
    #[test]
    fn rejects_tampered_signature() {
        let k = Keys::generate();
        let h = testsign::header(&k, "https://a/b", "GET", b"", 1_800_000_000);
        let raw = base64::engine::general_purpose::STANDARD.decode(h.strip_prefix("Nostr ").unwrap()).unwrap();
        let mut v: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        v["content"] = "x".into();
        let bad = format!("Nostr {}", base64::engine::general_purpose::STANDARD.encode(v.to_string()));
        assert!(matches!(verify(Some(&bad), "https://a/b", "GET", b"", 1_800_000_000), Err(AuthError::BadSignature) | Err(AuthError::Malformed)));
    }
}
