//! Routing tokens are `base64url(JSON).base64url(HMAC-SHA256(secret, first_segment))`.
//! Both segments omit padding. The signed input is the exact ASCII first segment.

use std::collections::HashSet;
use std::fmt;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use tokio::sync::watch;

const MAX_TOKEN_BYTES: usize = 8192;
pub(crate) const MAX_ID_BYTES: usize = 256;
const ADMIN_TOKEN_DOMAIN: &[u8] = b"edith-relay-admin-v1";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Host,
    Controller,
}

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Claims {
    #[serde(with = "route_hex")]
    pub routing_id: [u8; 32],
    pub role: Role,
    pub host_id: String,
    pub device_id: String,
    pub org_id: String,
    pub aud: String,
    pub exp_unix_s: u64,
}

mod route_hex {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(id: &[u8; 32], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&hex::encode(id))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<[u8; 32], D::Error> {
        let encoded = String::deserialize(deserializer)?;
        let mut id = [0; 32];
        hex::decode_to_slice(encoded, &mut id).map_err(D::Error::custom)?;
        Ok(id)
    }
}

impl Claims {
    fn validate(&self) -> Result<(), AuthError> {
        for field in [&self.host_id, &self.device_id, &self.org_id, &self.aud] {
            if field.len() > MAX_ID_BYTES
                || field.trim().is_empty()
                || field.contains(char::is_control)
            {
                return Err(AuthError);
            }
        }
        Ok(())
    }

    /// Expire immediately if the wall clock or timer deadline is invalid.
    pub fn remaining(&self) -> Duration {
        let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else {
            return Duration::ZERO;
        };
        let ttl = Duration::from_secs(self.exp_unix_s).saturating_sub(now);
        if Instant::now().checked_add(ttl).is_none() {
            return Duration::ZERO;
        }
        ttl
    }

    pub fn is_expired(&self) -> bool {
        self.remaining().is_zero()
    }

    /// Check the route on every Packet and Resume, before looking up any routes.
    pub fn check_route(&self, routing_id: &[u8; 32]) -> Result<(), AuthError> {
        if bool::from(self.routing_id.ct_eq(routing_id)) {
            Ok(())
        } else {
            Err(AuthError)
        }
    }
}

/// All authentication and route failures deliberately look the same to peers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthError;

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("authentication failed")
    }
}

impl std::error::Error for AuthError {}

/// Clones share the same live set. A subscriber observes even a revocation
/// between initial token verification and starting the connection task.
#[derive(Clone)]
pub struct Revocations(watch::Sender<HashSet<String>>);

impl Default for Revocations {
    fn default() -> Self {
        Self(watch::Sender::new(HashSet::new()))
    }
}

impl Revocations {
    pub fn revoke(&self, device_id: impl Into<String>) {
        let device_id = device_id.into();
        self.0.send_if_modified(|devices| devices.insert(device_id));
    }

    pub fn is_revoked(&self, device_id: &str) -> bool {
        self.0.borrow().contains(device_id)
    }

    pub async fn revoked(&self, device_id: &str) {
        let mut rx = self.0.subscribe();
        let _ = rx.wait_for(|devices| devices.contains(device_id)).await;
    }
}

fn signature(secret: &[u8], payload: &str) -> Result<[u8; 32], AuthError> {
    if secret.is_empty() {
        return Err(AuthError);
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).map_err(|_| AuthError)?;
    mac.update(payload.as_bytes());
    Ok(mac.finalize().into_bytes().into())
}

pub fn admin_bearer_token(relay_secret: &[u8]) -> String {
    if relay_secret.is_empty() {
        return String::new();
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(relay_secret).expect("HMAC accepts any key size");
    mac.update(ADMIN_TOKEN_DOMAIN);
    hex::encode(mac.finalize().into_bytes())
}

pub fn verify_admin_bearer(relay_secret: &[u8], auth_header: Option<&str>) -> bool {
    if relay_secret.is_empty() {
        return false;
    }
    let Some(header) = auth_header else {
        return false;
    };
    let Some(provided) = header.strip_prefix("Bearer ") else {
        return false;
    };
    let expected = admin_bearer_token(relay_secret);
    bool::from(expected.as_bytes().ct_eq(provided.as_bytes()))
}

pub fn mint_routing_token(secret: &[u8], claims: &Claims) -> Result<String, AuthError> {
    claims.validate()?;
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).map_err(|_| AuthError)?);
    let tag = URL_SAFE_NO_PAD.encode(signature(secret, &payload)?);
    Ok(format!("{payload}.{tag}"))
}

pub fn verify_routing_token(
    secret: &[u8],
    token: &str,
    audience: &str,
    revocations: &Revocations,
) -> Result<Claims, AuthError> {
    if token.len() > MAX_TOKEN_BYTES {
        return Err(AuthError);
    }
    let (payload, tag) = token.split_once('.').ok_or(AuthError)?;
    let provided = URL_SAFE_NO_PAD.decode(tag).map_err(|_| AuthError)?;
    let expected = signature(secret, payload)?;
    if !bool::from(expected.as_slice().ct_eq(&provided)) {
        return Err(AuthError);
    }

    // No JSON parsing or route lookup until the MAC is verified.
    let json = URL_SAFE_NO_PAD.decode(payload).map_err(|_| AuthError)?;
    let claims: Claims = serde_json::from_slice(&json).map_err(|_| AuthError)?;
    claims.validate()?;
    if claims.aud != audience || claims.is_expired() || revocations.is_revoked(&claims.device_id) {
        return Err(AuthError);
    }
    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &[u8] = b"test-key";

    // The test tag was generated with Python hmac.digest. The fields are
    // deliberately ordered differently from the relay's serializer.
    fn json() -> String {
        format!(
            r#"{{"aud":"relay","org_id":"org","host_id":"host","device_id":"client","role":"controller","routing_id":"{}","exp_unix_s":4102444800}}"#,
            "ab".repeat(32)
        )
    }

    fn verify(token: &str) -> Result<Claims, AuthError> {
        verify_routing_token(KEY, token, "relay", &Revocations::default())
    }

    #[test]
    fn accepts_external_signature_and_binds_route() {
        let payload = URL_SAFE_NO_PAD.encode(json());
        let token = format!("{payload}.zQ0UBftDEdNcgpbIPgXd0YpzLjcFOU0Po38ew5wlx9U");
        let claims = verify(&token).unwrap();
        assert_eq!(claims.role, Role::Controller);
        assert!(claims.check_route(&[0xab; 32]).is_ok());
        assert_eq!(claims.check_route(&[0xac; 32]), Err(AuthError));
        let minted = mint_routing_token(KEY, &claims).unwrap();
        assert!(verify(&minted).unwrap() == claims);
    }

    #[test]
    fn rejects_malformed_tokens_even_with_a_valid_tag() {
        for payload in [
            "???".to_string(),
            URL_SAFE_NO_PAD.encode(json().replace(&"ab".repeat(32), "ab")),
            URL_SAFE_NO_PAD.encode(json().replace("controller", "admin")),
            URL_SAFE_NO_PAD.encode(json().replace("client", "")),
            URL_SAFE_NO_PAD.encode(json().replace("client", &"x".repeat(MAX_ID_BYTES + 1))),
            URL_SAFE_NO_PAD.encode(json().replace("4102444800", &u64::MAX.to_string())),
        ] {
            let tag = URL_SAFE_NO_PAD.encode(signature(KEY, &payload).unwrap());
            assert!(verify(&format!("{payload}.{tag}")).is_err());
        }
        for invalid in [
            "",
            "a.b.c",
            "a.!",
            "a.aaaa",
            &"a".repeat(MAX_TOKEN_BYTES + 1),
        ] {
            assert!(verify(invalid).is_err());
        }
    }

    #[tokio::test]
    async fn revocations_reach_existing_and_future_waiters() {
        let revocations = Revocations::default();
        let updater = revocations.clone();
        updater.revoke("unrelated");
        let pending = revocations.revoked("client");
        tokio::pin!(pending);
        tokio::select! {
            biased;
            () = &mut pending => panic!("unrelated revocation"),
            () = std::future::ready(()) => {}
        }
        updater.revoke("client");
        tokio::time::timeout(Duration::from_secs(1), async {
            pending.await;
            revocations.revoked("client").await;
        })
        .await
        .unwrap();
        assert!(revocations.is_revoked("client"));
    }

    #[test]
    fn admin_bearer_token_verifies_in_constant_time_and_rejects_empty_or_malformed() {
        let token = admin_bearer_token(KEY);
        assert_eq!(token.len(), 64);
        assert!(verify_admin_bearer(KEY, Some(&format!("Bearer {token}"))));
        assert!(!verify_admin_bearer(KEY, None));
        assert!(!verify_admin_bearer(KEY, Some(&token)));
        assert!(!verify_admin_bearer(KEY, Some(&format!("Basic {token}"))));
        assert!(!verify_admin_bearer(KEY, Some("Bearer wrong")));
        assert!(!verify_admin_bearer(b"other-key", Some(&format!("Bearer {token}"))));
        assert!(admin_bearer_token(b"").is_empty());
        assert!(!verify_admin_bearer(b"", Some("Bearer ")));
    }
}
