use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::Url;

pub fn is_private_or_reserved_host(hostname: &str) -> bool {
    let host = hostname.trim().to_ascii_lowercase();
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return true;
    }
    if matches!(
        host,
        "localhost" | "metadata.google.internal" | "metadata.google" | "metadata"
    ) || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => is_private_v4(v4),
            IpAddr::V6(v6) => is_private_v6(v6),
        };
    }
    false
}

fn is_private_v4(v4: Ipv4Addr) -> bool {
    let [a, b, _, _] = v4.octets();
    a == 0
        || a == 10
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
        || a >= 224
}

fn is_private_v6(v6: Ipv6Addr) -> bool {
    let seg = v6.segments();
    v6.is_loopback()
        || v6.is_unspecified()
        || (seg[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
        || (seg[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
        || v6.to_ipv4_mapped().is_some()
}

/// Validates an outbound autonomous trigger webhook URL (strictly public HTTPS:443).
pub fn validate_webhook_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Webhook target URL is required.".into());
    }
    let url = Url::parse(trimmed).map_err(|_| "Webhook target URL must be a valid https URL.".to_string())?;
    if url.scheme() != "https" {
        return Err("Webhook target URL must use https.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Webhook target URL must not include embedded credentials.".into());
    }
    if let Some(port) = url.port() {
        if port != 443 {
            return Err("Webhook target URL must use the standard HTTPS port (443).".into());
        }
    }
    let host = url.host_str().unwrap_or("");
    if is_private_or_reserved_host(host) {
        return Err("Webhook target URL must not point to localhost, private networks, or cloud metadata hosts.".into());
    }
    Ok(url.to_string())
}

/// Validates an Engram server base URL (HTTPS anywhere, or HTTP strictly on loopback).
pub fn validate_engram_endpoint(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Engram host URL is required.".into());
    }
    let url = Url::parse(trimmed).map_err(|_| "Engram host URL is invalid.".to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Engram host URL must not include credentials.".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("Engram host URL must not include query parameters or fragments.".into());
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let is_loopback = matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1");
    match url.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        _ => return Err("Engram host URL must use https (or http only on localhost/127.0.0.1).".into()),
    }
    Ok(url.to_string().trim_end_matches('/').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_blocks_ssrf_and_allows_public_https() {
        assert!(validate_webhook_url("https://hooks.grok-bot.example/engram").is_ok());
        for bad in [
            "http://hooks.example/engram",
            "https://user:pass@hooks.example/engram",
            "https://hooks.example:8443/engram",
            "https://localhost/cb",
            "https://127.0.0.1/cb",
            "https://10.0.0.1/cb",
            "https://172.16.0.1/cb",
            "https://192.168.1.1/cb",
            "https://169.254.169.254/latest/meta-data",
            "https://metadata.google.internal/",
            "https://[::1]/cb",
            "https://svc.internal/cb",
        ] {
            assert!(validate_webhook_url(bad).is_err(), "expected error for {bad}");
        }
    }

    #[test]
    fn engram_endpoint_allows_https_and_loopback_http() {
        assert_eq!(
            validate_engram_endpoint("https://engram.ani.computer/").unwrap(),
            "https://engram.ani.computer"
        );
        assert_eq!(
            validate_engram_endpoint("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert!(validate_engram_endpoint("http://engram.ani.computer").is_err());
        assert!(validate_engram_endpoint("https://u:p@engram.ani.computer").is_err());
    }
}
