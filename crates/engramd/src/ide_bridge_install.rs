//! Local IDE Bridge extension status and safe bundle installer.
//!
//! Installs `packages/edith-ide-bridge/extension` into supported local IDE
//! extension directories (`cursor`, `antigravity`, `vscode`) with strict
//! symlink-traversal rejection and dry-run support.

use crate::ide_bridge::global_ide_bridge;
use crate::store::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};

pub const EXTENSION_DIR_NAME: &str = "ani-hq.edith-ide-bridge-0.1.0";
pub const SUPPORTED_IDES: &[&str] = &["cursor", "antigravity", "vscode"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeInstallStatus {
    pub ide: String,
    pub label: String,
    pub detected: bool,
    pub installed: bool,
    pub connected: bool,
    pub extension_dir: String,
    pub target_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeInstallAction {
    pub ide: String,
    pub label: String,
    pub extension_dir: String,
    pub target_path: String,
    pub status: String,
    pub dry_run: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files_copied: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct IdeTarget {
    ide: &'static str,
    label: &'static str,
    parent_rel: &'static [&'static str],
    ext_rel: &'static [&'static str],
    only_if_exists: bool,
}

const IDE_TARGETS: &[IdeTarget] = &[
    IdeTarget {
        ide: "cursor",
        label: "Cursor",
        parent_rel: &[".cursor"],
        ext_rel: &[".cursor", "extensions"],
        only_if_exists: false,
    },
    IdeTarget {
        ide: "antigravity",
        label: "Antigravity",
        parent_rel: &[".antigravity"],
        ext_rel: &[".antigravity", "extensions"],
        only_if_exists: false,
    },
    IdeTarget {
        ide: "antigravity-gemini",
        label: "Antigravity (Gemini)",
        parent_rel: &[".gemini", "antigravity"],
        ext_rel: &[".gemini", "antigravity", "extensions"],
        only_if_exists: true,
    },
    IdeTarget {
        ide: "vscode",
        label: "VS Code",
        parent_rel: &[".vscode"],
        ext_rel: &[".vscode", "extensions"],
        only_if_exists: false,
    },
];

fn join_rel(base: &Path, parts: &[&str]) -> PathBuf {
    let mut path = base.to_path_buf();
    for part in parts {
        path.push(part);
    }
    path
}

fn path_exists_no_follow(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

fn is_symlink(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|meta| meta.file_type().is_symlink())
}

/// Rejects any symlink along the relative path components from `base` down to `rel`.
fn ensure_no_symlink_components(base: &Path, rel: &[&str]) -> Result<PathBuf, String> {
    let mut cur = base.to_path_buf();
    for part in rel {
        if *part == ".." || *part == "." || part.is_empty() || part.contains('/') || part.contains('\\') {
            return Err("invalid_path_component".to_string());
        }
        cur.push(part);
        match cur.symlink_metadata() {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("symlink_traversal_rejected: {}", cur.display()));
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("stat_failed: {err}")),
        }
    }
    Ok(cur)
}

/// Ensure a directory exists under `base/rel` without traversing or creating through symlinks.
fn ensure_dir_no_symlink(base: &Path, rel: &[&str]) -> Result<PathBuf, String> {
    let mut cur = base.to_path_buf();
    for part in rel {
        if *part == ".." || *part == "." || part.is_empty() || part.contains('/') || part.contains('\\') {
            return Err("invalid_path_component".to_string());
        }
        cur.push(part);
        match cur.symlink_metadata() {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("symlink_traversal_rejected: {}", cur.display()));
                }
                if !meta.is_dir() {
                    return Err(format!("not_a_directory: {}", cur.display()));
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&cur).map_err(|e| format!("mkdir_failed: {e}"))?;
            }
            Err(err) => return Err(format!("stat_failed: {err}")),
        }
    }
    Ok(cur)
}

fn is_installed_safely(ext_dir: &Path, target_path: &Path) -> bool {
    if is_symlink(ext_dir) || is_symlink(target_path) {
        return false;
    }
    let manifest = target_path.join("package.json");
    manifest
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file() && !meta.file_type().is_symlink())
}

fn is_ide_connected(ide: &str, now: i64) -> bool {
    global_ide_bridge()
        .lock()
        .map(|store| store.list_fresh(now).iter().any(|sess| sess.ide == ide))
        .unwrap_or(false)
}

fn resolve_bundle_dir(override_dir: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(dir) = override_dir {
        let meta = dir
            .symlink_metadata()
            .map_err(|_| format!("bundle_not_found: {}", dir.display()))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!("invalid_bundle_dir: {}", dir.display()));
        }
        if !dir.join("package.json").is_file() {
            return Err(format!("bundle_missing_package_json: {}", dir.display()));
        }
        return Ok(dir.to_path_buf());
    }
    if let Ok(explicit) = std::env::var("EDITH_IDE_BRIDGE_BUNDLE_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return resolve_bundle_dir(Some(Path::new(trimmed)));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        // 1. Shipped macOS app bundle: Edith.app/Contents/MacOS/engramd -> ../Resources/ide-bridge-extension
        if let Some(macos_dir) = exe.parent() {
            let bundled = macos_dir.join("../Resources/ide-bridge-extension");
            if bundled.join("package.json").is_file() {
                return resolve_bundle_dir(Some(&bundled));
            }
        }
        // 2. Development cargo target tree ancestor (never untrusted current_dir).
        let rel = Path::new("packages/edith-ide-bridge/extension");
        let mut cursor = exe.parent();
        while let Some(dir) = cursor {
            let candidate = dir.join(rel);
            if candidate.join("package.json").is_file() {
                return resolve_bundle_dir(Some(&candidate));
            }
            cursor = dir.parent();
        }
    }
    Err("ide_bridge_bundle_not_found: expected Edith.app/Contents/Resources/ide-bridge-extension or EDITH_IDE_BRIDGE_BUNDLE_DIR".to_string())
}

fn validate_rel_safe(rel: &Path) -> Result<(), String> {
    for comp in rel.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return Err("invalid_relative_path".to_string()),
        }
    }
    Ok(())
}

fn copy_bundle_dir(src_root: &Path, dst_root: &Path) -> Result<usize, String> {
    let dst_meta = match dst_root.symlink_metadata() {
        Ok(m) => Some(m),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("stat_failed: {e}")),
    };
    if let Some(meta) = dst_meta {
        if meta.file_type().is_symlink() {
            return Err(format!("symlink_traversal_rejected: {}", dst_root.display()));
        }
        if !meta.is_dir() {
            return Err(format!("target_not_directory: {}", dst_root.display()));
        }
    } else {
        fs::create_dir(dst_root).map_err(|e| format!("mkdir_failed: {e}"))?;
    }

    let mut stack = vec![PathBuf::new()];
    let mut copied = 0usize;
    while let Some(rel_dir) = stack.pop() {
        if !rel_dir.as_os_str().is_empty() {
            validate_rel_safe(&rel_dir)?;
        }
        let src_dir = if rel_dir.as_os_str().is_empty() {
            src_root.to_path_buf()
        } else {
            src_root.join(&rel_dir)
        };
        let entries = fs::read_dir(&src_dir).map_err(|e| format!("readdir_failed: {e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("dirent_failed: {e}"))?;
            let name = entry.file_name();
            if name == "node_modules" || name == ".DS_Store" {
                continue;
            }
            let file_type = entry
                .file_type()
                .map_err(|e| format!("filetype_failed: {e}"))?;
            if file_type.is_symlink() {
                continue;
            }
            let child_rel = rel_dir.join(&name);
            validate_rel_safe(&child_rel)?;
            let dst_path = dst_root.join(&child_rel);
            if file_type.is_dir() {
                match dst_path.symlink_metadata() {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() || !meta.is_dir() {
                            return Err(format!("symlink_traversal_rejected: {}", dst_path.display()));
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        fs::create_dir(&dst_path).map_err(|e| format!("mkdir_failed: {e}"))?;
                    }
                    Err(e) => return Err(format!("stat_failed: {e}")),
                }
                stack.push(child_rel);
            } else if file_type.is_file() {
                if let Ok(meta) = dst_path.symlink_metadata() {
                    if meta.file_type().is_symlink() || !meta.is_file() {
                        return Err(format!("symlink_traversal_rejected: {}", dst_path.display()));
                    }
                }
                let mut reader = File::open(entry.path()).map_err(|e| format!("open_src_failed: {e}"))?;
                #[cfg(unix)]
                let mut writer = {
                    use std::os::unix::fs::OpenOptionsExt;
                    OpenOptions::new()
                        .write(true)
                        .create(true)
                        .truncate(true)
                        .mode(0o644)
                        .custom_flags(libc::O_NOFOLLOW)
                        .open(&dst_path)
                        .map_err(|e| format!("open_dst_failed: {e}"))?
                };
                #[cfg(not(unix))]
                let mut writer = OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .open(&dst_path)
                    .map_err(|e| format!("open_dst_failed: {e}"))?;
                io::copy(&mut reader, &mut writer).map_err(|e| format!("copy_failed: {e}"))?;
                copied += 1;
            }
        }
    }
    Ok(copied)
}

pub fn normalize_ide_filter(raw: Option<&str>) -> Result<Option<&'static str>, String> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(v) => match v.to_ascii_lowercase().as_str() {
            "all" => Ok(None),
            "cursor" => Ok(Some("cursor")),
            "antigravity" | "agy" => Ok(Some("antigravity")),
            "vscode" | "vs-code" | "code" => Ok(Some("vscode")),
            other => Err(format!("unsupported_ide: {other} (expected cursor|antigravity|vscode|all)")),
        },
    }
}

pub fn inspect_status(home: &Path, filter: Option<&str>) -> Vec<IdeInstallStatus> {
    let now = now_ms();
    let want = normalize_ide_filter(filter).ok().flatten();
    let mut out = Vec::new();
    for target in IDE_TARGETS {
        if want.is_some_and(|w| w != target.ide) {
            continue;
        }
        let parent_dir = join_rel(home, target.parent_rel);
        let ext_dir = join_rel(home, target.ext_rel);
        let target_path = ext_dir.join(EXTENSION_DIR_NAME);
        let ext_exists = path_exists_no_follow(&ext_dir);
        let parent_exists = path_exists_no_follow(&parent_dir);
        if target.only_if_exists && !ext_exists {
            continue;
        }
        let detected = (ext_exists && !is_symlink(&ext_dir)) || (parent_exists && !is_symlink(&parent_dir));
        let installed = is_installed_safely(&ext_dir, &target_path);
        let connected = is_ide_connected(target.ide, now);
        out.push(IdeInstallStatus {
            ide: target.ide.to_string(),
            label: target.label.to_string(),
            detected,
            installed,
            connected,
            extension_dir: ext_dir.to_string_lossy().to_string(),
            target_path: target_path.to_string_lossy().to_string(),
        });
    }
    out
}

pub fn status_json(home: &Path, filter: Option<&str>) -> Value {
    let items = inspect_status(home, filter);
    json!({
        "ok": true,
        "extensionDirName": EXTENSION_DIR_NAME,
        "ides": items,
    })
}

pub fn install_extensions(
    home: &Path,
    ide_filter: Option<&str>,
    dry_run: bool,
    bundle_dir_override: Option<&Path>,
) -> Result<Value, String> {
    let want = normalize_ide_filter(ide_filter)?;
    let bundle_dir = resolve_bundle_dir(bundle_dir_override)?;
    let mut results: Vec<IdeInstallAction> = Vec::new();
    let mut ok = true;

    for target in IDE_TARGETS {
        let matches_filter = match want {
            Some("antigravity") => target.ide == "antigravity" || target.ide == "antigravity-gemini",
            Some(w) => w == target.ide,
            None => true,
        };
        if !matches_filter {
            continue;
        }
        let parent_dir = join_rel(home, target.parent_rel);
        let ext_dir = join_rel(home, target.ext_rel);
        let detected = path_exists_no_follow(&parent_dir) || path_exists_no_follow(&ext_dir);
        if target.only_if_exists && !path_exists_no_follow(&ext_dir) {
            continue;
        }
        // On "all" (want == None), never mkdir directories for absent IDEs.
        if want.is_none() && !detected {
            continue;
        }
        let target_path = ext_dir.join(EXTENSION_DIR_NAME);

        // Validate no symlink traversal on parent / extension dir / destination dir.
        let mut target_rel = target.ext_rel.to_vec();
        target_rel.push(EXTENSION_DIR_NAME);
        if let Err(err) = ensure_no_symlink_components(home, &target_rel) {
            ok = false;
            results.push(IdeInstallAction {
                ide: target.ide.to_string(),
                label: target.label.to_string(),
                extension_dir: ext_dir.to_string_lossy().to_string(),
                target_path: target_path.to_string_lossy().to_string(),
                status: "error".to_string(),
                dry_run,
                files_copied: None,
                error: Some(err),
            });
            continue;
        }

        if dry_run {
            results.push(IdeInstallAction {
                ide: target.ide.to_string(),
                label: target.label.to_string(),
                extension_dir: ext_dir.to_string_lossy().to_string(),
                target_path: target_path.to_string_lossy().to_string(),
                status: "planned".to_string(),
                dry_run: true,
                files_copied: None,
                error: None,
            });
            continue;
        }

        let install_res = ensure_dir_no_symlink(home, target.ext_rel)
            .and_then(|_| ensure_no_symlink_components(home, &target_rel))
            .and_then(|dst| copy_bundle_dir(&bundle_dir, &dst));

        match install_res {
            Ok(copied) => results.push(IdeInstallAction {
                ide: target.ide.to_string(),
                label: target.label.to_string(),
                extension_dir: ext_dir.to_string_lossy().to_string(),
                target_path: target_path.to_string_lossy().to_string(),
                status: "installed".to_string(),
                dry_run: false,
                files_copied: Some(copied),
                error: None,
            }),
            Err(err) => {
                ok = false;
                results.push(IdeInstallAction {
                    ide: target.ide.to_string(),
                    label: target.label.to_string(),
                    extension_dir: ext_dir.to_string_lossy().to_string(),
                    target_path: target_path.to_string_lossy().to_string(),
                    status: "error".to_string(),
                    dry_run: false,
                    files_copied: None,
                    error: Some(err),
                });
            }
        }
    }

    Ok(json!({
        "ok": ok,
        "dryRun": dry_run,
        "bundleDir": bundle_dir.to_string_lossy(),
        "extensionDirName": EXTENSION_DIR_NAME,
        "results": results,
        "ides": inspect_status(home, ide_filter),
    }))
}

pub fn handle_admin_install(home: &Path, body: &Value) -> (u16, Value) {
    let ide = body.get("ide").and_then(Value::as_str);
    let dry_run = body.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
    if normalize_ide_filter(ide).is_err() {
        return (
            400,
            json!({ "ok": false, "error": "invalid_ide", "supported": SUPPORTED_IDES }),
        );
    }
    match install_extensions(home, ide, dry_run, None) {
        Ok(payload) => {
            let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
            (if ok { 200 } else { 409 }, payload)
        }
        Err(err) => (500, json!({ "ok": false, "error": err })),
    }
}

pub fn cli(args: &[String]) -> Result<(), String> {
    let home = crate::host_catalog::home_dir()
        .ok_or_else(|| "HOME environment variable is not set".to_string())?;
    let sub = args.get(1).map(String::as_str).unwrap_or("status");
    let mut ide: Option<String> = None;
    let mut dry_run = false;
    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--ide" => {
                i += 1;
                ide = Some(
                    args.get(i)
                        .cloned()
                        .ok_or_else(|| "Missing value for --ide".to_string())?,
                );
            }
            "--dry-run" => dry_run = true,
            other => {
                if let Some(v) = other.strip_prefix("--ide=") {
                    ide = Some(v.to_string());
                } else {
                    return Err(format!("Unknown flag for ide-bridge: {other}"));
                }
            }
        }
        i += 1;
    }

    match sub {
        "status" => {
            if ide.is_some() {
                normalize_ide_filter(ide.as_deref())?;
            }
            let out = status_json(&home, ide.as_deref());
            println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            Ok(())
        }
        "install" => {
            let out = install_extensions(&home, ide.as_deref(), dry_run, None)?;
            println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            if out.get("ok").and_then(Value::as_bool) == Some(false) {
                return Err("One or more IDE bridge installs failed".to_string());
            }
            Ok(())
        }
        other => Err(format!(
            "Unknown ide-bridge subcommand '{other}'. Expected status|install."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("edith-ide-inst-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_bundle(root: &Path) -> PathBuf {
        let bundle = root.join("bundle");
        fs::create_dir_all(bundle.join("dist")).unwrap();
        fs::write(
            bundle.join("package.json"),
            r#"{"name":"edith-ide-bridge","version":"0.1.0","publisher":"edith"}"#,
        )
        .unwrap();
        fs::write(bundle.join("dist/extension.js"), "module.exports = {};\n").unwrap();
        bundle
    }

    #[test]
    fn install_dry_run_and_copy_work_for_cursor_antigravity_and_vscode() {
        let root = temp_dir("install");
        let home = root.join("home");
        fs::create_dir_all(home.join(".cursor/extensions")).unwrap();
        fs::create_dir_all(home.join(".gemini/antigravity/extensions")).unwrap();
        fs::create_dir_all(home.join(".vscode")).unwrap();
        let bundle = make_bundle(&root);

        let before = inspect_status(&home, None);
        assert_eq!(before.len(), 4);
        assert!(before.iter().all(|s| !s.installed));
        assert!(before.iter().find(|s| s.ide == "cursor").unwrap().detected);
        assert!(before.iter().find(|s| s.ide == "vscode").unwrap().detected);

        let plan = install_extensions(&home, Some("all"), true, Some(&bundle)).unwrap();
        assert_eq!(plan["ok"], true);
        assert_eq!(plan["dryRun"], true);
        assert!(!home
            .join(".cursor/extensions")
            .join(EXTENSION_DIR_NAME)
            .exists());

        let applied = install_extensions(&home, Some("all"), false, Some(&bundle)).unwrap();
        assert_eq!(applied["ok"], true);
        assert_eq!(applied["dryRun"], false);

        for rel in [
            ".cursor/extensions",
            ".gemini/antigravity/extensions",
            ".vscode/extensions",
        ] {
            let dst = home.join(rel).join(EXTENSION_DIR_NAME);
            assert!(dst.join("package.json").is_file(), "missing {}", dst.display());
            assert!(dst.join("dist/extension.js").is_file());
        }
        // Absent .antigravity must not be fabricated by "all" install.
        assert!(!home.join(".antigravity").exists());

        let after = inspect_status(&home, None);
        assert!(after.iter().filter(|s| s.detected).all(|s| s.installed));
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn install_rejects_symlink_traversal() {
        let root = temp_dir("symlink");
        let home = root.join("home");
        let outside = root.join("outside");
        fs::create_dir_all(home.join(".cursor")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, home.join(".cursor/extensions")).unwrap();
        let bundle = make_bundle(&root);

        let res = install_extensions(&home, Some("cursor"), false, Some(&bundle)).unwrap();
        assert_eq!(res["ok"], false);
        let err = res["results"][0]["error"].as_str().unwrap_or("");
        assert!(err.contains("symlink_traversal_rejected"), "unexpected err: {err}");
        assert!(!outside.join(EXTENSION_DIR_NAME).exists());
        let _ = fs::remove_dir_all(&root);
    }
}
