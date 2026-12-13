use regex::Regex;
use std::collections::BTreeSet;
use std::sync::LazyLock;

const MAX_SPHERES: usize = 16;

static RE_SPHERE_ENTRY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:all|work|personal|projects|clients|(?:project|client|sphere):[a-z0-9][a-z0-9-]{0,31})$").unwrap()
});
static RE_PERSONAL_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:personal|private|home|journal|health|finance)(?:/|$)").unwrap()
});
static RE_CLIENT_NAMED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^clients?/([a-z0-9][a-z0-9-]{0,31})(?:/|$)").unwrap()
});
static RE_CLIENT_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^clients?(?:/|$)").unwrap()
});
static RE_WORK_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:work|team|company|business|eng|ops|deploy)(?:/|$)").unwrap()
});
static RE_PROJECT_NAMED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:projects?|repos?)/([a-z0-9][a-z0-9-]{0,31})(?:/|$)").unwrap()
});
static RE_PROJECT_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:projects?|repos?)(?:/|$)").unwrap()
});
static RE_SPHERE_NAMED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^spheres/([a-z0-9][a-z0-9-]{0,31})(?:/|$)").unwrap()
});

pub fn normalize_spheres<I, S>(input: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut unique: Vec<String> = Vec::new();
    let mut seen = BTreeSet::new();
    for item in input {
        let normalized = item.as_ref().trim().to_ascii_lowercase();
        if normalized.is_empty() || !RE_SPHERE_ENTRY.is_match(&normalized) {
            continue;
        }
        if seen.insert(normalized.clone()) {
            unique.push(normalized);
            if unique.len() >= MAX_SPHERES {
                break;
            }
        }
    }
    if unique.is_empty() || seen.contains("all") {
        vec!["all".to_string()]
    } else {
        unique
    }
}

pub fn infer_sphere_for_slug(slug: &str) -> String {
    let lower = slug.trim().to_ascii_lowercase();
    let lower = lower.trim_start_matches('/');
    if lower.is_empty() {
        return "all".to_string();
    }
    if RE_PERSONAL_PREFIX.is_match(lower) {
        return "personal".to_string();
    }
    if let Some(caps) = RE_CLIENT_NAMED.captures(lower) {
        return format!("client:{}", &caps[1]);
    }
    if RE_CLIENT_PREFIX.is_match(lower) {
        return "clients".to_string();
    }
    if RE_WORK_PREFIX.is_match(lower) {
        return "work".to_string();
    }
    if let Some(caps) = RE_PROJECT_NAMED.captures(lower) {
        return format!("project:{}", &caps[1]);
    }
    if RE_PROJECT_PREFIX.is_match(lower) {
        return "projects".to_string();
    }
    if let Some(caps) = RE_SPHERE_NAMED.captures(lower) {
        return format!("sphere:{}", &caps[1]);
    }
    "general".to_string()
}

/// Deterministic compartment matcher synced 1:1 with gateway/src/connection-scopes.ts.
pub fn page_matches_spheres(
    slug: Option<&str>,
    tags: Option<&[String]>,
    explicit_sphere: Option<&str>,
    granted_spheres: &[String],
) -> bool {
    if granted_spheres.is_empty() || granted_spheres.iter().any(|s| s.eq_ignore_ascii_case("all")) {
        return true;
    }
    let granted: BTreeSet<String> = granted_spheres.iter().map(|s| s.to_ascii_lowercase()).collect();

    if let Some(sp) = explicit_sphere {
        let explicit = sp.trim().to_ascii_lowercase();
        if !explicit.is_empty() && explicit != "all" && explicit != "general" {
            if granted.contains(&explicit) {
                return true;
            }
            if explicit.starts_with("project:") && granted.contains("projects") {
                return true;
            }
            if explicit.starts_with("client:") && granted.contains("clients") {
                return true;
            }
            if let Some(rest) = explicit.strip_prefix("sphere:") {
                if granted.contains(rest) {
                    return true;
                }
            }
            return false;
        }
    }

    if let Some(tag_list) = tags {
        for raw in tag_list {
            let tag = raw.trim().to_ascii_lowercase();
            if tag.is_empty() {
                continue;
            }
            if matches!(tag.as_str(), "personal" | "private" | "sphere:personal") && !granted.contains("personal") {
                return false;
            }
            if matches!(tag.as_str(), "work" | "business" | "sphere:work") && !granted.contains("work") {
                return false;
            }
            if matches!(tag.as_str(), "clients" | "sphere:clients") && !granted.contains("clients") {
                return false;
            }
            if tag.starts_with("client:") && !granted.contains("clients") && !granted.contains(&tag) {
                return false;
            }
            if tag.starts_with("project:") && !granted.contains("projects") && !granted.contains(&tag) {
                return false;
            }
            if let Some(rest) = tag.strip_prefix("sphere:") {
                if !granted.contains(&tag) && !granted.contains(rest) {
                    return false;
                }
            }
        }
    }

    let Some(s) = slug else {
        return true;
    };
    if s.is_empty() {
        return true;
    }
    let inferred = infer_sphere_for_slug(s);
    match inferred.as_str() {
        "personal" => granted.contains("personal"),
        "work" => granted.contains("work"),
        "clients" => granted.contains("clients"),
        other if other.starts_with("client:") => granted.contains("clients") || granted.contains(other),
        "projects" => granted.contains("projects"),
        other if other.starts_with("project:") => granted.contains("projects") || granted.contains(other),
        other if other.starts_with("sphere:") => {
            granted.contains(other) || other.strip_prefix("sphere:").map_or(false, |rest| granted.contains(rest))
        }
        _ => true,
    }
}

/// Soft session-taint check (ADR D3): returns true if a session that previously
/// read `read_spheres` must undergo elevated conformal scrutiny before writing to `target_sphere`.
pub fn write_requires_taint_scrutiny(read_spheres: &[String], target_sphere: &str) -> bool {
    let target = target_sphere.trim().to_ascii_lowercase();
    let read_personal = read_spheres.iter().any(|s| s.eq_ignore_ascii_case("personal"));
    read_personal && target != "personal"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_compartment_isolation() {
        let work = vec!["work".to_string()];
        let personal = vec!["personal".to_string()];
        let alpha = vec!["project:alpha".to_string()];
        let acme = vec!["client:acme".to_string()];
        let clients = vec!["clients".to_string()];
        assert!(!page_matches_spheres(Some("personal/health"), None, None, &work));
        assert!(page_matches_spheres(Some("work/roadmap"), None, None, &work));
        assert!(!page_matches_spheres(Some("work/roadmap"), None, None, &personal));
        assert!(!page_matches_spheres(Some("notes/x"), Some(&["personal".into()]), None, &work));
        assert!(page_matches_spheres(Some("projects/alpha/spec"), None, None, &alpha));
        assert!(!page_matches_spheres(Some("projects/beta/spec"), None, None, &alpha));
        assert!(page_matches_spheres(Some("clients/acme/pricing"), None, None, &acme));
        assert!(!page_matches_spheres(Some("clients/globex/pricing"), None, None, &acme));
        assert!(!page_matches_spheres(Some("clients/acme/pricing"), None, None, &work));
        assert!(page_matches_spheres(Some("clients/acme/pricing"), None, None, &clients));
        assert!(write_requires_taint_scrutiny(&["personal".into(), "work".into()], "work"));
        assert!(!write_requires_taint_scrutiny(&["work".into()], "work"));
    }
}
