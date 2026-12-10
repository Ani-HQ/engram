use regex::{Captures, Regex};
use std::sync::LazyLock;

pub const TRANSCRIPT_CHAR_CAP: usize = 200_000;

static RE_JSON_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)("(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization)"\s*:\s*)"(?:\\.|[^"\\])*""#).unwrap()
});
static RE_QUERY_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)([?&](?:password|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)=)[^&#\s"']+"#).unwrap()
});
static RE_PEM_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----").unwrap()
});
static RE_SK_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bsk-[A-Za-z0-9_-]{20,}").unwrap()
});
static RE_GHP_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bghp_[A-Za-z0-9_]{20,}").unwrap()
});
static RE_GH_PAT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{20,}").unwrap()
});
static RE_GLPAT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bglpat-[A-Za-z0-9_-]{20,}").unwrap()
});
static RE_SLACK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bxox[baprs]-[A-Za-z0-9-]{20,}").unwrap()
});
static RE_AWS_AKIA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap()
});
static RE_ENGRAM_TOKENS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:eng|epr|epc|egs|ens|inv)_[A-Za-z0-9_-]{20,}").unwrap()
});
static RE_BEARER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._\-+/=]{16,}").unwrap()
});
static RE_DB_CONN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp)://[^\s'"`]+"#).unwrap()
});
static RE_CRED_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\bhttps?://[^\s'"`/]+@[^\s'"`]+"#).unwrap()
});
static RE_ENV_ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|DATABASE_URL)[A-Z0-9_]*)[ \t]*=[ \t]*.+$").unwrap()
});
static RE_SCP_GIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^git@([^:]+):(.+)$").unwrap()
});
static RE_NON_SLUG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[^a-z0-9/_-]+").unwrap()
});
static RE_MULTI_SLASH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"/+").unwrap()
});

/// Canonical Engram secret redactor (linear-time DFA, 1:1 parity with gateway/src/redact.ts).
pub fn redact_secrets(input: &str) -> String {
    let out = RE_JSON_SECRET.replace_all(input, |caps: &Captures| {
        format!(r#"{}"REDACTED""#, &caps[1])
    });
    let out = RE_QUERY_SECRET.replace_all(&out, |caps: &Captures| {
        format!("{}REDACTED", &caps[1])
    });
    let out = RE_PEM_KEY.replace_all(&out, "REDACTED_PRIVATE_KEY");
    let out = RE_SK_KEY.replace_all(&out, "REDACTED_API_KEY");
    let out = RE_GHP_TOKEN.replace_all(&out, |caps: &Captures| {
        let full = &caps[0];
        let body = &full["ghp_".len()..];
        if body.bytes().all(|b| b.is_ascii_alphanumeric()) {
            "REDACTED_TOKEN".to_string()
        } else {
            full.to_string()
        }
    });
    let out = RE_GH_PAT.replace_all(&out, "REDACTED_TOKEN");
    let out = RE_GLPAT.replace_all(&out, "REDACTED_TOKEN");
    let out = RE_SLACK.replace_all(&out, "REDACTED_TOKEN");
    let out = RE_AWS_AKIA.replace_all(&out, "REDACTED_ACCESS_KEY");
    let out = RE_ENGRAM_TOKENS.replace_all(&out, "REDACTED_TOKEN");
    let out = RE_BEARER.replace_all(&out, "Bearer REDACTED_TOKEN");
    let out = RE_DB_CONN.replace_all(&out, "REDACTED_CONNECTION");
    let out = RE_CRED_URL.replace_all(&out, "REDACTED_CONNECTION");
    let out = RE_ENV_ASSIGN.replace_all(&out, |caps: &Captures| {
        format!("{}=REDACTED", &caps[1])
    });
    out.into_owned()
}

pub fn cap_transcript(text: &str, cap: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= cap {
        return text.to_string();
    }
    let keep = cap.saturating_sub(80) / 2;
    let head: String = chars[..keep].iter().collect();
    let tail: String = chars[chars.len() - keep..].iter().collect();
    let omitted = chars.len() - keep * 2;
    format!("{head}\n\n[… {omitted} characters omitted …]\n\n{tail}")
}

pub fn normalize_repo(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut value = trimmed.strip_prefix("git+").unwrap_or(trimmed).to_string();
    if let Some(caps) = RE_SCP_GIT.captures(&value) {
        value = format!("{}/{}", &caps[1], &caps[2]);
    }
    if let Some(stripped) = value.strip_prefix("https://").or_else(|| value.strip_prefix("http://")) {
        value = stripped.to_string();
    }
    if let Some(stripped) = value.strip_prefix("ssh://") {
        value = stripped.to_string();
    }
    if let Some(stripped) = value.strip_suffix(".git") {
        value = stripped.to_string();
    }
    value = value.trim_end_matches('/').to_string();
    if let Some(stripped) = value.strip_prefix("www.") {
        value = stripped.to_string();
    }
    let lower = value.to_lowercase();
    if lower.is_empty() { None } else { Some(lower) }
}

pub fn repo_page_slug(repo: Option<&str>) -> String {
    let Some(normalized) = normalize_repo(repo) else {
        return "local".to_string();
    };
    let without_host = normalized
        .strip_prefix("github.com/")
        .or_else(|| normalized.strip_prefix("gitlab.com/"))
        .or_else(|| normalized.strip_prefix("bitbucket.org/"))
        .unwrap_or(&normalized);
    let cleaned = RE_NON_SLUG.replace_all(without_host, "-");
    let cleaned = RE_MULTI_SLASH.replace_all(&cleaned, "/");
    let cleaned = cleaned.trim_matches('-');
    if cleaned.is_empty() {
        "local".to_string()
    } else {
        cleaned.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_all_supported_secret_classes() {
        let sample = concat!(
            r#"{"api_key": "super-secret-value", "ok": "hello"} "#,
            "https://x.test/cb?api_key=abc123456&keep=1 ",
            "eng_1234567890abcdef12345678 ",
            "epr_1234567890abcdef12345678 ",
            "epc_1234567890abcdef12345678 ",
            "sk-ant-1234567890abcdefghij1234 ",
            "AKIAIOSFODNN7EXAMPLE ",
            "Bearer eyJhbGciOiJSUzI1NiJ9.abcdef ",
            "postgresql://user:pass@db.internal:5432/engram ",
            "https://user:pass@example.com/path"
        );
        let redacted = redact_secrets(sample);
        assert!(redacted.contains(r#""api_key": "REDACTED""#));
        assert!(redacted.contains(r#""ok": "hello""#));
        assert!(redacted.contains("?api_key=REDACTED&keep=1"));
        assert!(!redacted.contains("eng_1234"));
        assert!(!redacted.contains("epr_1234"));
        assert!(!redacted.contains("epc_1234"));
        assert!(!redacted.contains("sk-ant-"));
        assert!(redacted.contains("REDACTED_ACCESS_KEY"));
        assert!(redacted.contains("Bearer REDACTED_TOKEN"));
        assert!(!redacted.contains("user:pass"));
    }

    #[test]
    fn normalizes_repo_and_slug() {
        assert_eq!(
            normalize_repo(Some("git@github.com:Ani-HQ/engram.git")).as_deref(),
            Some("github.com/ani-hq/engram")
        );
        assert_eq!(repo_page_slug(Some("https://github.com/Ani-HQ/engram.git")), "ani-hq/engram");
        assert_eq!(repo_page_slug(None), "local");
    }
}
