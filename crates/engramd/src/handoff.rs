use crate::admin::{current_catalog, encode_uri_component};
use crate::catalog::{
    default_launch_for_harness, find_binary, resolve_installed_app, AgentLaunchSpec,
};
use crate::cloud::{call_cloud_tool, console_request};
use crate::config_patch::find_catalog_entry;
use crate::hub::{
    parse_terminal_focus, ActiveSessionInfo, HubState, PendingHandoffDrain, TerminalFocusContext,
};
use crate::store::{compact_home_display, now_ms, EncryptedLocalStore, LocalWorkspaceRecord};
use engram_core::{git_verify::inspect_git_fast, redact::redact_secrets};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const STALE_LAUNCH_SCRIPT_MS: i64 = 10 * 60 * 1000;
const ACTIVE_SESSION_WINDOW_MS: i64 = 10 * 60 * 1000;
const WAITING_SUMMARY_WINDOW_MS: i64 = 3 * 60 * 1000;
const SESSION_RETENTION_MS: i64 = 30 * 60 * 1000;
const OS_SCAN_CACHE_TTL_MS: i64 = 4 * 1000;
const DRAIN_TIMEOUT_MS: i64 = 25 * 1000;
const DRAIN_RETENTION_MS: i64 = 2 * 60 * 1000;
const WORKSPACE_SCAN_ROOTS: &[&str] = &[
    "repos",
    "code",
    "src",
    "dev",
    "Developer",
    "Projects",
    "projects",
    "work",
    "github",
];

pub fn shell_single_quote(input: &str) -> String {
    let cleaned = input.replace('\0', "");
    let escaped = cleaned.replace('\'', "'\\''");
    format!("'{escaped}'")
}

pub fn clean_task_title(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || c == '"' || c == '`' {
                ' '
            } else {
                c
            }
        })
        .collect();
    cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(120)
        .collect::<String>()
        .trim()
        .to_string()
}

pub fn format_handoff_pickup_prompt(task_id: &str, title: &str) -> String {
    let name = clean_task_title(title);
    let subject = if name.is_empty() {
        task_id.to_string()
    } else {
        format!("\"{name}\" ({task_id})")
    };
    format!(
        "Pick up my engram task {subject}. Load it with resume_task, recheck the repo and tests, then keep going from its next step."
    )
}

pub fn spheres_allow(granted_spheres: &[String], target_sphere: &str) -> bool {
    if granted_spheres.is_empty() {
        return true;
    }
    let normalized_granted: Vec<String> = granted_spheres
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if normalized_granted.is_empty() || normalized_granted.iter().any(|s| s == "all") {
        return true;
    }
    let target = target_sphere.trim().to_ascii_lowercase();
    if target.is_empty() || target == "all" || target == "general" {
        return true;
    }
    if normalized_granted.iter().any(|g| g == &target) {
        return true;
    }
    if target.starts_with("project:") && normalized_granted.iter().any(|g| g == "projects") {
        return true;
    }
    if target.starts_with("client:") && normalized_granted.iter().any(|g| g == "clients") {
        return true;
    }
    if let Some(rest) = target.strip_prefix("sphere:") {
        if normalized_granted.iter().any(|g| g == rest) {
            return true;
        }
    }
    false
}

pub fn discover_workspaces(home: &Path, store: &EncryptedLocalStore) -> Vec<LocalWorkspaceRecord> {
    let mut out: Vec<LocalWorkspaceRecord> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    if let Ok(stored) = store.list_workspaces(25) {
        for rec in stored {
            let p = PathBuf::from(&rec.path);
            if p.is_dir() {
                let canon = fs::canonicalize(&p).unwrap_or(p);
                if seen.insert(canon) {
                    out.push(rec);
                }
            }
        }
    }

    let mut inspected = 0usize;
    let max_dirs = 160usize;
    for root_name in WORKSPACE_SCAN_ROOTS {
        if out.len() >= 25 || inspected >= max_dirs {
            break;
        }
        let root_dir = home.join(root_name);
        if !root_dir.is_dir() {
            continue;
        }
        scan_git_roots(
            &root_dir,
            0,
            3,
            &mut inspected,
            max_dirs,
            &mut seen,
            &mut out,
        );
    }

    out.truncate(25);
    out
}

fn scan_git_roots(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    inspected: &mut usize,
    max_dirs: usize,
    seen: &mut HashSet<PathBuf>,
    out: &mut Vec<LocalWorkspaceRecord>,
) {
    if *inspected >= max_dirs || out.len() >= 25 || depth > max_depth {
        return;
    }
    *inspected += 1;

    let git_marker = dir.join(".git");
    if git_marker.exists() {
        let canon = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        if seen.insert(canon.clone()) {
            let git = inspect_git_fast(&canon);
            let label = canon
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("repo")
                .to_string();
            out.push(LocalWorkspaceRecord {
                path: canon.to_string_lossy().to_string(),
                label,
                display_path: compact_home_display(&canon),
                repo: git.as_ref().and_then(|g| g.repo.clone()),
                branch: git.as_ref().and_then(|g| g.branch.clone()),
                updated_at_ms: 0,
            });
        }
        return;
    }

    if depth == max_depth {
        return;
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            if !p.is_dir() {
                return false;
            }
            let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                return false;
            };
            if name.starts_with('.') {
                return false;
            }
            !matches!(
                name,
                "node_modules" | "target" | "Library" | "Trash" | "build" | "dist" | "venv"
            )
        })
        .collect();
    subdirs.sort();
    for sub in subdirs {
        if *inspected >= max_dirs || out.len() >= 25 {
            break;
        }
        scan_git_roots(&sub, depth + 1, max_depth, inspected, max_dirs, seen, out);
    }
}

pub fn suggest_cwd_for_task(
    repo: Option<&str>,
    project: Option<&str>,
    workspaces: &[LocalWorkspaceRecord],
) -> Option<String> {
    let repo_clean = repo.map(str::trim).filter(|s| !s.is_empty());
    let project_clean = project.map(str::trim).filter(|s| !s.is_empty());

    if let Some(r) = repo_clean {
        let r_lower = r.to_ascii_lowercase();
        let r_tail = r_lower.rsplit('/').next().unwrap_or(&r_lower);
        if let Some(ws) = workspaces.iter().find(|w| {
            w.repo
                .as_deref()
                .map(|wr| {
                    let wl = wr.to_ascii_lowercase();
                    wl == r_lower || wl.rsplit('/').next() == Some(r_tail)
                })
                .unwrap_or(false)
        }) {
            return Some(ws.path.clone());
        }
        if let Some(ws) = workspaces
            .iter()
            .find(|w| w.label.to_ascii_lowercase() == r_tail)
        {
            return Some(ws.path.clone());
        }
    }

    if let Some(p) = project_clean {
        let p_lower = p.to_ascii_lowercase();
        if let Some(ws) = workspaces.iter().find(|w| {
            w.label.to_ascii_lowercase() == p_lower
                || w.repo
                    .as_deref()
                    .and_then(|r| r.rsplit('/').next())
                    .map(|tail| tail.to_ascii_lowercase() == p_lower)
                    .unwrap_or(false)
        }) {
            return Some(ws.path.clone());
        }
    }

    None
}

pub fn discover_terminals(home: &Path) -> Vec<Value> {
    let candidates = [
        ("ghostty", "Ghostty", "/Applications/Ghostty.app"),
        ("warp", "Warp", "/Applications/Warp.app"),
        ("iterm", "iTerm", "/Applications/iTerm.app"),
        (
            "terminal",
            "Terminal",
            "/System/Applications/Utilities/Terminal.app",
        ),
    ];
    candidates
        .iter()
        .filter_map(|(id, label, app)| {
            resolve_installed_app(app, home).map(|resolved| {
                json!({
                    "id": id,
                    "label": label,
                    "appPath": resolved.to_string_lossy(),
                })
            })
        })
        .collect()
}

fn select_terminal_app(
    requested: Option<&str>,
    preferred: Option<&str>,
    home: &Path,
) -> Option<(&'static str, PathBuf)> {
    let table: &[(&str, &str)] = &[
        ("ghostty", "/Applications/Ghostty.app"),
        ("iterm", "/Applications/iTerm.app"),
        ("warp", "/Applications/Warp.app"),
        ("terminal", "/System/Applications/Utilities/Terminal.app"),
    ];
    for choice in [requested, preferred].into_iter().flatten() {
        let clean = choice.trim().to_ascii_lowercase();
        if clean.is_empty() || clean == "auto" {
            continue;
        }
        if let Some((id, app)) = table.iter().find(|(id, _)| *id == clean) {
            if let Some(path) = resolve_installed_app(app, home) {
                return Some((*id, path));
            }
        }
    }
    for (id, app) in table {
        if let Some(path) = resolve_installed_app(app, home) {
            return Some((*id, path));
        }
    }
    None
}

pub fn fetch_active_tasks(
    host: &str,
    session: &str,
    workspace_id: Option<i64>,
    workspaces: &[LocalWorkspaceRecord],
) -> Vec<Value> {
    let mut by_task_id: HashMap<String, Value> = HashMap::new();
    let mut ordered_keys: Vec<String> = Vec::new();
    let mut standalone_canvases: Vec<Value> = Vec::new();

    let (tasks_resp, canvases_resp) = std::thread::scope(|s| {
        let t_handle = s.spawn(|| {
            console_request(host, session, workspace_id, "GET", "/api/tasks?status=open&limit=8", None)
        });
        let c_handle = s.spawn(|| {
            console_request(
                host,
                session,
                workspace_id,
                "GET",
                "/api/workboard/canvases?status=open&limit=8",
                None,
            )
        });
        (
            t_handle.join().unwrap_or_else(|_| Err("tasks_thread_panic".into())),
            c_handle.join().unwrap_or_else(|_| Err("canvases_thread_panic".into())),
        )
    });

    if let Ok(resp) = tasks_resp {
        if resp.status == 200 {
            if let Some(tasks) = resp.body.get("tasks").and_then(Value::as_array) {
                for t in tasks {
                    let Some(id) = t.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let title = t.get("title").and_then(Value::as_str).unwrap_or("Task");
                    let project = t.get("project").and_then(Value::as_str);
                    let latest = t.get("latest");
                    let objective = latest
                        .and_then(|l| l.get("objective"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let next = latest
                        .and_then(|l| l.get("next"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let repo = latest.and_then(|l| l.get("repo")).and_then(Value::as_str);
                    let branch = latest
                        .and_then(|l| l.get("branch"))
                        .and_then(Value::as_str);
                    let updated_at = latest
                        .and_then(|l| l.get("savedAt"))
                        .and_then(Value::as_str)
                        .or_else(|| t.get("updatedAt").and_then(Value::as_str))
                        .unwrap_or("");
                    let sphere = project
                        .map(|p| {
                            let s: String = p
                                .to_ascii_lowercase()
                                .chars()
                                .map(|c| {
                                    if c.is_ascii_alphanumeric() || c == '-' {
                                        c
                                    } else {
                                        '-'
                                    }
                                })
                                .collect();
                            let trimmed = s.trim_matches('-');
                            if trimmed.is_empty() {
                                "work".to_string()
                            } else {
                                format!("project:{}", trimmed.chars().take(31).collect::<String>())
                            }
                        })
                        .unwrap_or_else(|| "work".to_string());
                    let suggested = suggest_cwd_for_task(repo, project, workspaces);
                    by_task_id.insert(
                        id.to_string(),
                        json!({
                            "id": id,
                            "taskId": id,
                            "canvasId": Value::Null,
                            "title": title,
                            "objective": objective,
                            "next": next,
                            "project": project,
                            "repo": repo,
                            "branch": branch,
                            "sphere": sphere,
                            "assignedTo": Value::Null,
                            "signals": [],
                            "updatedAt": updated_at,
                            "suggestedCwd": suggested,
                        }),
                    );
                    ordered_keys.push(id.to_string());
                }
            }
        }
    }

    if let Ok(resp) = canvases_resp {
        if resp.status == 200 {
            if let Some(canvases) = resp.body.get("canvases").and_then(Value::as_array) {
                for c in canvases {
                    let Some(canvas_id) = c.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let linked_task = c.get("taskId").and_then(Value::as_str);
                    let title = c
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Work canvas");
                    let project = c.get("project").and_then(Value::as_str);
                    let sphere = c.get("sphere").and_then(Value::as_str).unwrap_or("work");
                    let crdt = c.get("crdtState");
                    let objective = crdt
                        .and_then(|s| s.get("objective"))
                        .and_then(|r| r.get("branches"))
                        .and_then(Value::as_array)
                        .and_then(|a| a.first())
                        .and_then(|b| b.get("value"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let next = crdt
                        .and_then(|s| s.get("next"))
                        .and_then(|r| r.get("branches"))
                        .and_then(Value::as_array)
                        .and_then(|a| a.first())
                        .and_then(|b| b.get("value"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let assigned_to = crdt
                        .and_then(|s| s.get("facets"))
                        .and_then(|f| f.get("assigned_to"))
                        .and_then(|r| r.get("branches"))
                        .and_then(Value::as_array)
                        .and_then(|a| a.first())
                        .and_then(|b| b.get("value"))
                        .and_then(Value::as_str);
                    let signals: Vec<String> = crdt
                        .and_then(|s| s.get("signals"))
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    let updated_at = c
                        .get("updatedAt")
                        .and_then(Value::as_str)
                        .unwrap_or("");

                    if let Some(tid) = linked_task {
                        if let Some(entry) = by_task_id.get_mut(tid) {
                            if let Some(obj) = entry.as_object_mut() {
                                obj.insert("canvasId".into(), json!(canvas_id));
                                obj.insert("sphere".into(), json!(sphere));
                                if !objective.is_empty() {
                                    obj.insert("objective".into(), json!(objective));
                                }
                                if !next.is_empty() {
                                    obj.insert("next".into(), json!(next));
                                }
                                if let Some(a) = assigned_to {
                                    obj.insert("assignedTo".into(), json!(a));
                                }
                                if !signals.is_empty() {
                                    obj.insert("signals".into(), json!(signals));
                                }
                            }
                            continue;
                        }
                    }

                    let suggested = suggest_cwd_for_task(None, project, workspaces);
                    standalone_canvases.push(json!({
                        "id": canvas_id,
                        "taskId": linked_task,
                        "canvasId": canvas_id,
                        "title": title,
                        "objective": objective,
                        "next": next,
                        "project": project,
                        "repo": Value::Null,
                        "branch": Value::Null,
                        "sphere": sphere,
                        "assignedTo": assigned_to,
                        "signals": signals,
                        "updatedAt": updated_at,
                        "suggestedCwd": suggested,
                    }));
                }
            }
        }
    }

    let mut combined: Vec<Value> = ordered_keys
        .into_iter()
        .filter_map(|k| by_task_id.remove(&k))
        .collect();
    combined.extend(standalone_canvases);
    let mut seen_task_fingerprints: HashSet<String> = HashSet::new();
    combined.retain(|item| {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let objective = item
            .get("objective")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let next = item
            .get("next")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let project = item
            .get("project")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        seen_task_fingerprints.insert(format!("{title}|{objective}|{next}|{project}"))
    });
    combined.truncate(8);
    combined
}

fn resolve_target_launch(
    harness: Option<&str>,
    target_label: Option<&str>,
    catalog: &[crate::catalog::AgentCatalogEntry],
    home: &Path,
) -> (AgentLaunchSpec, Option<PathBuf>, Option<PathBuf>) {
    if let Some(h) = harness {
        if let Some(entry) = find_catalog_entry(catalog, h) {
            let launch = entry.effective_launch();
            let bin = launch
                .binary
                .as_deref()
                .and_then(|b| find_binary(b, home));
            let app = launch
                .apps
                .iter()
                .find_map(|a| resolve_installed_app(a, home));
            return (launch, bin, app);
        }
        let launch = default_launch_for_harness(h);
        let bin = launch
            .binary
            .as_deref()
            .and_then(|b| find_binary(b, home));
        let app = launch
            .apps
            .iter()
            .find_map(|a| resolve_installed_app(a, home));
        return (launch, bin, app);
    }

    let hint = target_label.unwrap_or("").to_ascii_lowercase();
    if hint.contains("chatgpt") {
        if let Some(app) = resolve_installed_app("/Applications/ChatGPT.app", home) {
            return (
                AgentLaunchSpec {
                    mode: "desktop_app".into(),
                    apps: vec!["/Applications/ChatGPT.app".into()],
                    ..Default::default()
                },
                None,
                Some(app),
            );
        }
    }
    if hint.contains("claude") {
        if let Some(app) = resolve_installed_app("/Applications/Claude.app", home) {
            return (
                AgentLaunchSpec {
                    mode: "desktop_app".into(),
                    apps: vec!["/Applications/Claude.app".into()],
                    ..Default::default()
                },
                None,
                Some(app),
            );
        }
    }
    (
        AgentLaunchSpec {
            mode: "clipboard_only".into(),
            ..Default::default()
        },
        None,
        None,
    )
}

fn render_launcher_command_script(
    bin_path: &Path,
    cwd: &Path,
    title: &str,
    agent_label: &str,
    launch: &AgentLaunchSpec,
    prompt: &str,
) -> String {
    let bin_dir = bin_path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut path_prefix = String::new();
    if !bin_dir.is_empty() {
        path_prefix = format!("{}:", shell_single_quote(&bin_dir));
    }

    let invoke_line = match launch.prompt_delivery.as_deref() {
        Some("positional") => format!(
            "{} {}",
            shell_single_quote(&bin_path.to_string_lossy()),
            shell_single_quote(prompt)
        ),
        Some("flag") => {
            let flag = launch.prompt_flag.as_deref().unwrap_or("-i");
            format!(
                "{} {} {}",
                shell_single_quote(&bin_path.to_string_lossy()),
                shell_single_quote(flag),
                shell_single_quote(prompt)
            )
        }
        _ => format!(
            "printf '\\033[33mPrompt copied to clipboard — press Cmd+V to paste.\\033[0m\\n\\n'\n{}",
            shell_single_quote(&bin_path.to_string_lossy())
        ),
    };

    format!(
        "#!/bin/zsh -l\n\
         rm -f -- \"$0\"\n\
         export PATH={path_prefix}\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"\n\
         cd -- {cwd} || exit 1\n\
         printf '\\033[1;32m⚡ Engram Handoff\\033[0m · %s\\n' {title}\n\
         printf '\\033[2mDirectory: %s · Agent: %s\\033[0m\\n\\n' \"$PWD\" {label}\n\
         {invoke_line}\n\
         exec \"${{SHELL:-/bin/zsh}}\" -l\n",
        path_prefix = path_prefix,
        cwd = shell_single_quote(&cwd.to_string_lossy()),
        title = shell_single_quote(&clean_task_title(title)),
        label = shell_single_quote(&clean_task_title(agent_label)),
        invoke_line = invoke_line,
    )
}

fn write_launch_script(data_dir: &Path, content: &str) -> Result<PathBuf, String> {
    let dir = data_dir.join("launches");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let now = now_ms();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("command") {
                if let Ok(meta) = entry.metadata() {
                    if let Ok(mod_time) = meta.modified() {
                        if let Ok(elapsed) = mod_time.elapsed() {
                            if elapsed.as_millis() as i64 > STALE_LAUNCH_SCRIPT_MS {
                                let _ = fs::remove_file(&path);
                            }
                        }
                    }
                }
            }
        }
    }

    let script_path = dir.join(format!("handoff-{now}-{}.command", std::process::id()));
    let mut file = fs::File::create(&script_path).map_err(|e| e.to_string())?;
    file.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(script_path)
}

fn copy_to_clipboard(text: &str) -> bool {
    let Ok(mut child) = Command::new("/usr/bin/pbcopy")
        .stdin(Stdio::piped())
        .spawn()
    else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
    }
    child.wait().map(|s| s.success()).unwrap_or(false)
}

pub(crate) fn parse_mcp_json_text(res: &Value) -> Option<Value> {
    let text = res
        .get("result")?
        .get("content")?
        .as_array()?
        .first()?
        .get("text")?
        .as_str()?;
    serde_json::from_str::<Value>(text).ok()
}

pub fn canonical_repo_key(path: &Path) -> String {
    fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .to_string()
}

pub fn normalize_runtime_id(raw: &str) -> String {
    let clean = raw.trim().to_ascii_lowercase();
    match clean.as_str() {
        "claude" | "claude-code" => "claude-code".to_string(),
        "gemini" | "gemini-cli" => "gemini-cli".to_string(),
        "agy" | "antigravity" => "antigravity".to_string(),
        "t3" | "t3code" | "t3-code" => "t3-code".to_string(),
        "grokbot" | "grok-bot" | "grok_bot" | "grok" => "grok-bot".to_string(),
        "meta-muse" | "meta muse" | "muse" => "muse".to_string(),
        "muse-code" | "muse_code" | "muse code" => "muse-code".to_string(),
        "instinct" => "instinct".to_string(),
        "chatgpt" | "chatgpt-desktop" => "chatgpt".to_string(),
        "roo" | "roocode" | "roo-code" => "roo-code".to_string(),
        "aider-desk" => "aider".to_string(),
        "" => "generic".to_string(),
        _ => clean,
    }
}

pub fn runtime_display_label(rt: &str) -> String {
    match normalize_runtime_id(rt).as_str() {
        "claude-code" => "Claude Code".to_string(),
        "claude-desktop" => "Claude Desktop".to_string(),
        "codex" => "Codex".to_string(),
        "cursor" => "Cursor".to_string(),
        "t3-code" => "T3 Code".to_string(),
        "antigravity" => "Antigravity".to_string(),
        "grok-bot" => "Grok Bot".to_string(),
        "muse" => "Muse".to_string(),
        "muse-code" => "Muse Code".to_string(),
        "instinct" => "Instinct".to_string(),
        "chatgpt" => "ChatGPT".to_string(),
        "vscode" => "VS Code".to_string(),
        "windsurf" => "Windsurf".to_string(),
        "zed" => "Zed".to_string(),
        "gemini-cli" => "Gemini CLI".to_string(),
        "copilot" => "GitHub Copilot".to_string(),
        "goose" => "Goose".to_string(),
        "cline" => "Cline".to_string(),
        "roo-code" => "Roo Code".to_string(),
        "continue" => "Continue".to_string(),
        "aider" => "Aider".to_string(),
        "capy" => "Capy".to_string(),
        "cagent" => "cagent".to_string(),
        "opencode" => "OpenCode".to_string(),
        "openclaw" => "OpenClaw".to_string(),
        "hermes" => "Hermes Agent".to_string(),
        "amp" => "Amp".to_string(),
        "devin" => "Devin CLI".to_string(),
        other => other.to_string(),
    }
}

fn active_session_key(repo_key: &str, norm_rt: &str, session_id: Option<&str>) -> String {
    match session_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => format!("{repo_key}::{norm_rt}::{sid}"),
        None => format!("{repo_key}::{norm_rt}"),
    }
}

/// Run only on a worker. Drain while waiting so a full pipe cannot deadlock
/// the child, and bound both memory and time even if a descendant holds stdout.
fn bounded_command_output_inner(
    command: &mut Command,
    timeout: Duration,
    max_bytes: usize,
    allow_nonzero: bool,
) -> Option<Vec<u8>> {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;

    let deadline = Instant::now() + timeout;
    let mut child = command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut output = Vec::new();
    let mut stdout = child.stdout.take().expect("piped stdout");
    // SAFETY: stdout owns this newly created pipe's read descriptor.
    let nonblocking = unsafe { libc::fcntl(stdout.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let mut buf = [0; 8192];
    while nonblocking == 0 && Instant::now() < deadline {
        match stdout.read(&mut buf) {
            Ok(0) => match child.try_wait() {
                Ok(Some(status)) => {
                    return (allow_nonzero || status.success()).then_some(output);
                }
                Ok(None) => {}
                Err(_) => break,
            },
            Ok(n) if output.len() + n <= max_bytes => {
                output.extend_from_slice(&buf[..n]);
                continue;
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            _ => break,
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(Duration::from_millis(10).min(remaining));
    }
    // SAFETY: the unreaped child is the leader of its own process group.
    unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
    let _ = child.kill();
    let _ = child.wait();
    None
}

pub(crate) fn bounded_command_output(
    command: &mut Command,
    timeout: Duration,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    bounded_command_output_inner(command, timeout, max_bytes, false)
}

fn bounded_command_output_allowing_nonzero(
    command: &mut Command,
    timeout: Duration,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    bounded_command_output_inner(command, timeout, max_bytes, true)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SubagentResolution {
    pub is_subagent: bool,
    pub parent_session_id: Option<String>,
}

fn open_sqlite_readonly(db_path: &Path) -> Option<rusqlite::Connection> {
    if !db_path.is_file() {
        return None;
    }
    let ro_flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match rusqlite::Connection::open_with_flags(db_path, ro_flags) {
        Ok(c) => c,
        Err(_) => {
            let uri = format!("file:{}?mode=ro&immutable=1", db_path.to_string_lossy());
            let uri_flags = ro_flags | rusqlite::OpenFlags::SQLITE_OPEN_URI;
            rusqlite::Connection::open_with_flags(&uri, uri_flags).ok()?
        }
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(80));
    Some(conn)
}

fn table_has_column(conn: &rusqlite::Connection, table: &str, column: &str) -> bool {
    let Ok(mut stmt) = conn.prepare(&format!("PRAGMA table_info({table})")) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return false;
    };
    rows.flatten().any(|name| name == column)
}

fn sqlite_table_exists(conn: &rusqlite::Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        rusqlite::params![table],
        |_| Ok(true),
    )
    .unwrap_or(false)
}

pub fn detect_subagent_in_antigravity_db(db_path: &Path, conv_id: &str) -> SubagentResolution {
    let clean_id = conv_id.trim();
    if clean_id.is_empty() {
        return SubagentResolution::default();
    }
    let Some(conn) = open_sqlite_readonly(db_path) else {
        return SubagentResolution::default();
    };
    if sqlite_table_exists(&conn, "conversation_summaries") {
        let has_depth = table_has_column(&conn, "conversation_summaries", "nesting_depth");
        let has_agent_name = table_has_column(&conn, "conversation_summaries", "agent_name");
        let depth_expr = if has_depth { "COALESCE(nesting_depth, 0)" } else { "0" };
        let agent_expr = if has_agent_name { "COALESCE(agent_name, '')" } else { "''" };
        let sql = format!(
            "SELECT COALESCE(parent_conversation_id, ''), {depth_expr}, {agent_expr} \
             FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1"
        );
        if let Ok((parent_id, depth, agent_name)) = conn.query_row(
            &sql,
            rusqlite::params![clean_id],
            |row| {
                Ok((
                    row.get::<_, String>(0).unwrap_or_default(),
                    row.get::<_, i64>(1).unwrap_or(0),
                    row.get::<_, String>(2).unwrap_or_default(),
                ))
            },
        ) {
            let parent = parent_id.trim();
            if !parent.is_empty() || depth > 0 || !agent_name.trim().is_empty() {
                return SubagentResolution {
                    is_subagent: true,
                    parent_session_id: (!parent.is_empty()).then(|| parent.to_string()),
                };
            }
        }
    }
    if sqlite_table_exists(&conn, "conversation_parents") {
        if let Ok(parent_id) = conn.query_row(
            "SELECT parent_id FROM conversation_parents WHERE conversation_id = ?1 LIMIT 1",
            rusqlite::params![clean_id],
            |row| row.get::<_, String>(0),
        ) {
            let parent = parent_id.trim();
            if !parent.is_empty() {
                return SubagentResolution {
                    is_subagent: true,
                    parent_session_id: Some(parent.to_string()),
                };
            }
        }
    }
    SubagentResolution::default()
}

pub fn resolve_hook_subagent(
    state: &HubState,
    norm_rt: &str,
    sid: Option<&str>,
    payload: &Value,
) -> SubagentResolution {
    let explicit_parent = payload
        .get("parent_conversation_id")
        .or_else(|| payload.get("parentConversationId"))
        .or_else(|| payload.get("parent_session_id"))
        .or_else(|| payload.get("parentSessionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let nesting_depth = payload
        .get("nesting_depth")
        .or_else(|| payload.get("nestingDepth"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let is_sub_flag = payload
        .get("is_subagent")
        .or_else(|| payload.get("isSubagent"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let has_agent_id = payload
        .get("agent_id")
        .or_else(|| payload.get("agentId"))
        .or_else(|| payload.get("subagent_id"))
        .or_else(|| payload.get("subagentId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());

    if explicit_parent.is_some() || nesting_depth > 0 || is_sub_flag || has_agent_id {
        return SubagentResolution {
            is_subagent: true,
            parent_session_id: explicit_parent,
        };
    }

    if norm_rt == "antigravity" && state.http_port.is_some() {
        if let Some(clean_sid) = sid.map(str::trim).filter(|s| !s.is_empty()) {
            let home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()));
            let db_path = home.join(".gemini/antigravity/conversation_summaries.db");
            return detect_subagent_in_antigravity_db(&db_path, clean_sid);
        }
    }

    SubagentResolution::default()
}

pub fn touch_parent_subagent_activity(
    state: &HubState,
    repo_key: &str,
    norm_rt: &str,
    parent_sid: &str,
    event: &str,
) {
    let clean_parent = parent_sid.trim();
    if clean_parent.is_empty() {
        return;
    }
    let now = now_ms();
    let Ok(mut guard) = state.active_sessions.lock() else {
        return;
    };
    let parent_key = active_session_key(repo_key, norm_rt, Some(clean_parent));
    let Some(entry) = guard.get_mut(&parent_key) else {
        return;
    };
    if entry.last_event == "SessionEnd" {
        return;
    }
    entry.last_seen_ms = entry.last_seen_ms.max(now);
    if matches!(event, "Stop" | "stop" | "SessionEnd" | "sessionEnd") {
        entry.subagent_count = entry.subagent_count.saturating_sub(1);
    } else if matches!(
        event,
        "SessionStart" | "sessionStart" | "PreInvocation" | "BeforeAgent" | "UserPromptSubmit"
    ) {
        entry.subagent_count = entry.subagent_count.saturating_add(1);
    }
}

/// Returns true only when `sid` is a validated session ID whose
/// `~/.gemini/antigravity-cli/brain/<sid>` directory exists as a real,
/// non-symlink directory contained within the canonical CLI brain root.
pub fn is_antigravity_cli_session(home: &Path, sid: &str) -> bool {
    if !crate::transcript_watch::validate_session_id(sid) {
        return false;
    }
    let root = home.join(".gemini").join("antigravity-cli").join("brain");
    let Ok(canonical_root) = fs::canonicalize(&root) else {
        return false;
    };
    if !canonical_root.is_dir() {
        return false;
    }
    let candidate = canonical_root.join(sid);
    let Ok(sym_meta) = fs::symlink_metadata(&candidate) else {
        return false;
    };
    if sym_meta.file_type().is_symlink() || !sym_meta.file_type().is_dir() {
        return false;
    }
    let Ok(canon_candidate) = fs::canonicalize(&candidate) else {
        return false;
    };
    canon_candidate.starts_with(&canonical_root) && canon_candidate != canonical_root
}

pub fn prune_antigravity_sessions_against_db(state: &HubState, db_path: &Path, now_ms: i64) {
    prune_antigravity_sessions_against_dbs(state, &[db_path], now_ms);
}

pub fn prune_antigravity_sessions_against_dbs(state: &HubState, db_paths: &[&Path], now_ms: i64) {
    struct DbMeta {
        conn: rusqlite::Connection,
        has_summaries: bool,
        has_parents_table: bool,
        summary_sql: String,
    }
    let mut dbs: Vec<DbMeta> = Vec::new();
    for db_path in db_paths {
        let Some(conn) = open_sqlite_readonly(db_path) else {
            continue;
        };
        let has_summaries = sqlite_table_exists(&conn, "conversation_summaries");
        let has_depth =
            has_summaries && table_has_column(&conn, "conversation_summaries", "nesting_depth");
        let has_agent_name =
            has_summaries && table_has_column(&conn, "conversation_summaries", "agent_name");
        let has_parents_table = sqlite_table_exists(&conn, "conversation_parents");
        let depth_expr = if has_depth {
            "COALESCE(nesting_depth, 0)"
        } else {
            "0"
        };
        let agent_expr = if has_agent_name {
            "COALESCE(agent_name, '')"
        } else {
            "''"
        };
        let summary_sql = format!(
            "SELECT COALESCE(parent_conversation_id, ''), {depth_expr}, {agent_expr}, \
                    COALESCE(killed, 0), COALESCE(not_fully_idle, 0), COALESCE(status, ''), \
                    COALESCE(CAST(strftime('%s', last_modified_time) AS INTEGER), 0) \
             FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1"
        );
        dbs.push(DbMeta {
            conn,
            has_summaries,
            has_parents_table,
            summary_sql,
        });
    }
    if dbs.is_empty() {
        return;
    }
    let Ok(mut guard) = state.active_sessions.lock() else {
        return;
    };

    guard.retain(|_, entry| {
        if entry.runtime != "antigravity" {
            return true;
        }
        let Some(ref sid) = entry.session_id else {
            return true;
        };
        let clean_sid = sid.trim();
        if clean_sid.is_empty() {
            return true;
        }
        let mut found_in_any = false;
        let mut keep_in_any = false;
        for db in &dbs {
            let mut db_found = false;
            let mut db_keep = true;
            if db.has_summaries {
                if let Ok((parent_id, depth, agent_name, killed, busy, status, mod_sec)) =
                    db.conn
                        .query_row(&db.summary_sql, rusqlite::params![clean_sid], |row| {
                            Ok((
                                row.get::<_, String>(0).unwrap_or_default(),
                                row.get::<_, i64>(1).unwrap_or(0),
                                row.get::<_, String>(2).unwrap_or_default(),
                                row.get::<_, i64>(3).unwrap_or(0),
                                row.get::<_, i64>(4).unwrap_or(0),
                                row.get::<_, String>(5).unwrap_or_default(),
                                row.get::<_, i64>(6).unwrap_or(0),
                            ))
                        })
                {
                    db_found = true;
                    if !parent_id.trim().is_empty()
                        || depth > 0
                        || !agent_name.trim().is_empty()
                        || killed != 0
                    {
                        db_keep = false;
                    } else {
                        let is_idle = busy == 0 && status.to_ascii_uppercase().contains("IDLE");
                        if is_idle && mod_sec > 0 {
                            let mod_ms = mod_sec.saturating_mul(1000).min(now_ms);
                            if now_ms.saturating_sub(mod_ms) > WAITING_SUMMARY_WINDOW_MS {
                                db_keep = false;
                            }
                        }
                    }
                }
            }
            if db_keep && db.has_parents_table {
                if let Ok(parent_id) = db.conn.query_row(
                    "SELECT parent_id FROM conversation_parents WHERE conversation_id = ?1 LIMIT 1",
                    rusqlite::params![clean_sid],
                    |row| row.get::<_, String>(0),
                ) {
                    db_found = true;
                    if !parent_id.trim().is_empty() {
                        db_keep = false;
                    }
                }
            }
            if db_found {
                found_in_any = true;
                if db_keep {
                    keep_in_any = true;
                }
            }
        }
        !found_in_any || keep_in_any
    });
}

pub fn dismiss_active_sessions(
    state: &HubState,
    mode: Option<&str>,
    repo_key: Option<&str>,
    runtime: Option<&str>,
    session_id: Option<&str>,
) -> usize {
    let now = now_ms();
    let Ok(mut guard) = state.active_sessions.lock() else {
        return 0;
    };
    let clean_mode = mode.map(str::trim).unwrap_or("");
    let clean_rk = repo_key.map(str::trim).filter(|s| !s.is_empty());
    let clean_rt = runtime
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_runtime_id);
    let clean_sid = session_id.map(str::trim).filter(|s| !s.is_empty());

    let mut count = 0usize;
    for entry in guard.values_mut() {
        let matched = match clean_mode {
            "waiting" => entry.session_state == "waiting",
            "group" => {
                entry.session_state != "blocked"
                    && clean_rk == Some(entry.repo_key.as_str())
                    && clean_rt.as_deref() == Some(entry.runtime.as_str())
            }
            _ => {
                let rk_ok = clean_rk == Some(entry.repo_key.as_str());
                let rt_ok = clean_rt.as_deref() == Some(entry.runtime.as_str());
                let sid_ok = match clean_sid {
                    Some(target) => entry.session_id.as_deref() == Some(target),
                    None => entry.session_id.is_none(),
                };
                rk_ok && rt_ok && sid_ok
            }
        };
        if matched {
            let stamp = now.max(entry.last_seen_ms);
            entry.dismissed_at_ms = Some(stamp);
            count += 1;
        }
    }
    count
}

pub fn record_active_session_from_hook(
    state: &HubState,
    repo_key: &str,
    ws_root: &str,
    runtime: &str,
    session_id: Option<&str>,
    event: &str,
    tool_hint: Option<&str>,
    head_sha: Option<&str>,
) -> Option<String> {
    let now = now_ms();
    let norm_rt = normalize_runtime_id(runtime);
    let label = runtime_display_label(&norm_rt);
    let clean_sid = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let clean_tool = tool_hint
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && !matches!(
                    *s,
                    "PostToolUse"
                        | "postToolUse"
                        | "UserPromptSubmit"
                        | "Stop"
                        | "stop"
                        | "SessionStart"
                        | "sessionStart"
                )
        })
        .map(redact_secrets);

    let Ok(mut guard) = state.active_sessions.lock() else {
        return None;
    };
    guard.retain(|_, v| now.saturating_sub(v.last_seen_ms) <= SESSION_RETENTION_MS);
    let monotonic_now = guard
        .values()
        .filter(|v| v.repo_key == repo_key)
        .map(|v| v.last_seen_ms.saturating_add(1))
        .max()
        .unwrap_or(now)
        .max(now);

    let fallback_key = format!("{repo_key}::{norm_rt}");
    let session_key = if let Some(ref sid) = clean_sid {
        active_session_key(repo_key, &norm_rt, Some(sid))
    } else {
        guard
            .iter()
            .filter(|(_, e)| {
                e.repo_key == repo_key && e.runtime == norm_rt && e.last_event != "SessionEnd"
            })
            .max_by_key(|(_, e)| e.last_seen_ms)
            .map(|(k, _)| k.clone())
            .unwrap_or_else(|| fallback_key.clone())
    };
    let legacy_placeholder = if clean_sid.is_some() {
        let removed = if guard
            .get(&fallback_key)
            .map(|e| e.session_id.is_none())
            .unwrap_or(false)
        {
            guard.remove(&fallback_key)
        } else {
            None
        };
        removed
    } else {
        None
    };
    let prev_sha = guard
        .get(&session_key)
        .or_else(|| legacy_placeholder.as_ref())
        .or_else(|| guard.get(repo_key))
        .and_then(|e| e.last_head_sha.clone());
    let inherited_terminal = legacy_placeholder.and_then(|e| e.terminal);
    // Clean up any legacy repo-only key if present.
    guard.remove(repo_key);
    let entry = guard
        .entry(session_key)
        .or_insert_with(|| ActiveSessionInfo {
            repo_key: repo_key.to_string(),
            cwd: ws_root.to_string(),
            runtime: norm_rt.clone(),
            label: label.clone(),
            session_id: clean_sid.clone(),
            last_event: event.to_string(),
            last_seen_ms: monotonic_now,
            recent_tools: Vec::new(),
            last_head_sha: head_sha.map(str::to_string),
            terminal: inherited_terminal.clone(),
            session_state: "working".to_string(),
            last_summary: None,
            subagent_count: 0,
            dismissed_at_ms: None,
        });
    if entry.terminal.is_none() && inherited_terminal.is_some() {
        entry.terminal = inherited_terminal;
    }
    entry.cwd = ws_root.to_string();
    entry.runtime = norm_rt;
    entry.label = label;
    if let Some(sid) = clean_sid {
        entry.session_id = Some(sid);
    }
    entry.last_event = event.to_string();
    if entry.dismissed_at_ms.is_some_and(|d| monotonic_now > d) {
        entry.dismissed_at_ms = None;
    }
    entry.last_seen_ms = monotonic_now;
    if let Some(sha) = head_sha.filter(|s| !s.is_empty()) {
        entry.last_head_sha = Some(sha.to_string());
    }
    if let Some(t) = clean_tool {
        let short_t: String = t.chars().take(60).collect();
        if entry.recent_tools.last() != Some(&short_t) {
            entry.recent_tools.push(short_t);
            if entry.recent_tools.len() > 5 {
                let overflow = entry.recent_tools.len() - 5;
                entry.recent_tools.drain(0..overflow);
            }
        }
    }
    prev_sha
}

pub fn update_active_session_state(
    state: &HubState,
    repo_key: &str,
    runtime: &str,
    session_id: Option<&str>,
    next_state: &str,
    summary: Option<String>,
    preserve_existing_non_working: bool,
) {
    let norm_rt = normalize_runtime_id(runtime);
    let clean_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
    let norm_state = match next_state {
        "blocked" | "waiting" | "working" => next_state,
        _ => "working",
    };
    let clean_summary = summary.and_then(|raw| {
        let collapsed = redact_secrets(&raw)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let trimmed = collapsed.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(clip_chars(trimmed, 180))
        }
    });

    let Ok(mut guard) = state.active_sessions.lock() else {
        return;
    };
    let exact_key = active_session_key(repo_key, &norm_rt, clean_sid);
    let target_key = if guard.contains_key(&exact_key) {
        Some(exact_key)
    } else if clean_sid.is_none() {
        guard
            .iter()
            .filter(|(_, e)| {
                e.repo_key == repo_key && e.runtime == norm_rt && e.last_event != "SessionEnd"
            })
            .max_by_key(|(_, e)| e.last_seen_ms)
            .map(|(k, _)| k.clone())
    } else {
        None
    };
    let Some(key) = target_key else {
        return;
    };
    if let Some(entry) = guard.get_mut(&key) {
        if preserve_existing_non_working
            && matches!(entry.session_state.as_str(), "waiting" | "blocked")
        {
            return;
        }
        entry.session_state = norm_state.to_string();
        entry.last_summary = if norm_state == "working" {
            None
        } else {
            clean_summary.or_else(|| entry.last_summary.clone())
        };
    }
}

pub fn attach_terminal_to_session(
    state: &HubState,
    repo_key: &str,
    runtime: &str,
    session_id: Option<&str>,
    terminal: TerminalFocusContext,
) {
    let norm_rt = normalize_runtime_id(runtime);
    let clean_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
    let exact_key = active_session_key(repo_key, &norm_rt, clean_sid);
    let merge_into = |slot: &mut Option<TerminalFocusContext>, incoming: TerminalFocusContext| {
        let Some(prev) = slot.take() else {
            *slot = Some(incoming);
            return;
        };
        let mut next = incoming;
        if next.host_app_path.is_none() {
            next.host_app_path = prev.host_app_path;
        }
        if next.host_app_name.is_none() {
            next.host_app_name = prev.host_app_name;
        }
        if next.host_pid.is_none() {
            next.host_pid = prev.host_pid;
        }
        if next.focus_url.is_none() {
            next.focus_url = prev.focus_url;
        }
        if next.term_program.is_none() {
            next.term_program = prev.term_program;
        }
        if next.term_session_id.is_none() {
            next.term_session_id = prev.term_session_id;
        }
        if next.tmux_pane.is_none() {
            next.tmux_pane = prev.tmux_pane;
        }
        if next.tty.is_none() {
            next.tty = prev.tty;
        }
        *slot = Some(next);
    };
    if let Ok(mut guard) = state.active_sessions.lock() {
        if let Some(entry) = guard.get_mut(&exact_key) {
            merge_into(&mut entry.terminal, terminal);
        } else if clean_sid.is_none() {
            let matches: Vec<String> = guard
                .iter()
                .filter(|(_, e)| {
                    e.repo_key == repo_key && e.runtime == norm_rt && e.last_event != "SessionEnd"
                })
                .map(|(k, _)| k.clone())
                .collect();
            if matches.len() == 1 {
                if let Some(entry) = guard.get_mut(&matches[0]) {
                    merge_into(&mut entry.terminal, terminal);
                }
            }
        }
    }
}

fn applescript_escape(input: &str) -> String {
    input
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
}

fn parse_ps_env_terminal(
    ps_env_line: &str,
    tty: String,
    host_app: Option<engram_core::host_app::HostAppInfo>,
) -> TerminalFocusContext {
    let mut ctx = TerminalFocusContext {
        host_app_path: host_app.as_ref().map(|h| h.app_path.clone()),
        host_app_name: host_app.as_ref().map(|h| h.app_name.clone()),
        host_pid: host_app.as_ref().map(|h| h.host_pid),
        tty: Some(tty),
        ..Default::default()
    };
    for tok in ps_env_line.split_whitespace() {
        if let Some(v) = tok.strip_prefix("WARP_FOCUS_URL=") {
            if v.starts_with("warp://session/") {
                ctx.focus_url = Some(v.to_string());
                if ctx.term_program.is_none() {
                    ctx.term_program = Some("WarpTerminal".to_string());
                }
            }
        } else if let Some(v) = tok.strip_prefix("WARP_TERMINAL_SESSION_UUID=") {
            if ctx.focus_url.is_none()
                && !v.is_empty()
                && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            {
                ctx.focus_url = Some(format!("warp://session/{v}"));
            }
            ctx.term_session_id = Some(v.to_string());
            if ctx.term_program.is_none() {
                ctx.term_program = Some("WarpTerminal".to_string());
            }
        } else if let Some(v) = tok.strip_prefix("TERM_PROGRAM=") {
            if !v.is_empty()
                && !v.eq_ignore_ascii_case("tmux")
                && !v.eq_ignore_ascii_case("screen")
                && ctx.term_program.is_none()
            {
                ctx.term_program = Some(v.to_string());
            }
        } else if let Some(v) = tok.strip_prefix("ITERM_SESSION_ID=") {
            ctx.term_session_id = Some(v.to_string());
            if ctx.term_program.is_none() {
                ctx.term_program = Some("iTerm.app".to_string());
            }
        } else if let Some(v) = tok.strip_prefix("TERM_SESSION_ID=") {
            if ctx.term_session_id.is_none() {
                ctx.term_session_id = Some(v.to_string());
            }
        } else if let Some(v) = tok.strip_prefix("TMUX_PANE=") {
            ctx.tmux_pane = Some(v.to_string());
        } else if let Some(v) = tok.strip_prefix("WEZTERM_PANE=") {
            ctx.term_session_id = Some(v.to_string());
            if ctx.term_program.is_none() {
                ctx.term_program = Some("WezTerm".to_string());
            }
        } else if let Some(v) = tok.strip_prefix("KITTY_WINDOW_ID=") {
            ctx.term_session_id = Some(v.to_string());
            if ctx.term_program.is_none() {
                ctx.term_program = Some("kitty".to_string());
            }
        }
    }
    if ctx.term_program.is_none() {
        ctx.term_program = ctx.host_app_name.clone();
    }
    ctx
}

fn matches_host_app(term: Option<&TerminalFocusContext>, names: &[&str]) -> bool {
    let Some(t) = term else {
        return false;
    };
    let stem = t.host_app_path.as_deref().and_then(|p| {
        Path::new(p).file_stem().and_then(|s| s.to_str())
    });
    for candidate in [
        t.host_app_name.as_deref(),
        stem,
        t.term_program.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if names.iter().any(|n| candidate.eq_ignore_ascii_case(n)) {
            return true;
        }
    }
    false
}

fn is_warp_terminal(t: &TerminalFocusContext) -> bool {
    matches_host_app(Some(t), &["Warp", "WarpTerminal"])
}

fn should_run_live_pid_fallback(term: Option<&TerminalFocusContext>) -> bool {
    let Some(t) = term else {
        return true;
    };
    if t.host_app_path.is_none() && t.term_program.is_none() {
        return true;
    }
    if is_warp_terminal(t) {
        return t.focus_url.is_none();
    }
    if matches_host_app(Some(t), &["iTerm.app", "iTerm", "iTerm2", "Apple_Terminal", "Terminal"]) {
        return t.tty.is_none();
    }
    false
}

fn merge_discovered_terminal(
    existing: Option<TerminalFocusContext>,
    discovered: TerminalFocusContext,
) -> Option<TerminalFocusContext> {
    let Some(mut cur) = existing else {
        return Some(discovered);
    };
    if let (Some(ep), Some(dp)) = (cur.host_app_path.as_deref(), discovered.host_app_path.as_deref()) {
        if !ep.eq_ignore_ascii_case(dp) {
            return Some(cur);
        }
    }
    if let (Some(et), Some(dt)) = (cur.tty.as_deref(), discovered.tty.as_deref()) {
        if et != dt {
            return Some(cur);
        }
    }
    if let (Some(ep), Some(dp)) = (cur.term_program.as_deref(), discovered.term_program.as_deref()) {
        let same_bundle = matches!(
            (cur.host_app_path.as_deref(), discovered.host_app_path.as_deref()),
            (Some(a), Some(b)) if a.eq_ignore_ascii_case(b)
        );
        if !same_bundle && !ep.eq_ignore_ascii_case(dp) {
            return Some(cur);
        }
    }
    let allow_warp_url = is_warp_terminal(&cur)
        || (cur.host_app_path.is_none() && cur.term_program.is_none());
    if allow_warp_url && cur.focus_url.is_none() {
        cur.focus_url = discovered.focus_url;
    }
    if cur.host_app_path.is_none() {
        cur.host_app_path = discovered.host_app_path;
    }
    if cur.host_app_name.is_none() {
        cur.host_app_name = discovered.host_app_name;
    }
    if cur.host_pid.is_none() {
        cur.host_pid = discovered.host_pid;
    }
    if cur.term_program.is_none() {
        cur.term_program = discovered.term_program;
    }
    if cur.term_session_id.is_none() {
        cur.term_session_id = discovered.term_session_id;
    }
    if cur.tmux_pane.is_none() {
        cur.tmux_pane = discovered.tmux_pane;
    }
    if cur.tty.is_none() {
        cur.tty = discovered.tty;
    }
    Some(cur)
}

/// Inspects live OS processes and their macOS `.app` ancestor tree to recover generic host-app
/// + optional tab/pane coordinates for a running CLI agent.
fn discover_live_terminal_for_agent(
    runtime: &str,
    cwd_hint: Option<&str>,
    preferred_tty: Option<&str>,
    preferred_host_app_path: Option<&str>,
    preferred_term_program: Option<&str>,
) -> Option<TerminalFocusContext> {
    let norm = normalize_runtime_id(runtime);
    let want_bin = match norm.as_str() {
        "claude-code" | "claude" => "claude",
        "codex" => "codex",
        "gemini-cli" | "gemini" => "gemini",
        "aider" => "aider",
        "goose" => "goose",
        "opencode" => "opencode",
        "devin" => "devin",
        _ => return None,
    };
    let ps_out = Command::new("ps")
        .args(["-Ao", "pid=,ppid=,tty=,comm="])
        .output()
        .ok()?;
    if !ps_out.status.success() {
        return None;
    }
    let want_cwd_key = cwd_hint
        .filter(|s| !s.trim().is_empty())
        .map(|s| canonical_repo_key(Path::new(s)));
    let want_folder = cwd_hint
        .and_then(|s| Path::new(s).file_name().and_then(|n| n.to_str()))
        .map(|s| s.to_ascii_lowercase());

    let mut proc_table: HashMap<u32, (u32, String)> = HashMap::new();
    let mut candidate_pids: Vec<(u32, String)> = Vec::new();
    for line in String::from_utf8_lossy(&ps_out.stdout).lines() {
        let Some((pid, ppid, tty_opt, comm)) =
            engram_core::host_app::parse_ps_pid_ppid_tty_comm(line)
        else {
            continue;
        };
        let Some(tty) = tty_opt else {
            proc_table.insert(pid, (ppid, comm));
            continue;
        };
        let base = Path::new(&comm)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&comm)
            .to_ascii_lowercase();
        if base == want_bin {
            candidate_pids.push((pid, tty));
        }
        proc_table.insert(pid, (ppid, comm));
    }
    if candidate_pids.is_empty() {
        return None;
    }

    let inspect_pid_env = |pid: u32, tty: &str| -> TerminalFocusContext {
        let mut host_app = engram_core::host_app::resolve_host_app_in_process_table(&proc_table, pid);
        let mut ctx = if let Ok(env_out) = Command::new("ps")
            .args(["eww", "-p", &pid.to_string()])
            .output()
        {
            if env_out.status.success() {
                parse_ps_env_terminal(
                    &String::from_utf8_lossy(&env_out.stdout),
                    tty.to_string(),
                    host_app.clone(),
                )
            } else {
                TerminalFocusContext {
                    host_app_path: host_app.as_ref().map(|h| h.app_path.clone()),
                    host_app_name: host_app.as_ref().map(|h| h.app_name.clone()),
                    host_pid: host_app.as_ref().map(|h| h.host_pid),
                    tty: Some(tty.to_string()),
                    ..Default::default()
                }
            }
        } else {
            TerminalFocusContext {
                host_app_path: host_app.as_ref().map(|h| h.app_path.clone()),
                host_app_name: host_app.as_ref().map(|h| h.app_name.clone()),
                host_pid: host_app.as_ref().map(|h| h.host_pid),
                tty: Some(tty.to_string()),
                ..Default::default()
            }
        };
        if ctx.host_app_path.is_none() {
            if let Some(ref pane) = ctx.tmux_pane {
                host_app = engram_core::host_app::discover_host_app_for_tmux_pane(pane);
                if let Some(ref h) = host_app {
                    ctx.host_app_path = Some(h.app_path.clone());
                    ctx.host_app_name = Some(h.app_name.clone());
                    ctx.host_pid = Some(h.host_pid);
                    if ctx.term_program.is_none() {
                        ctx.term_program = Some(h.app_name.clone());
                    }
                }
            }
        }
        ctx
    };

    if let Some(pref_tty) = preferred_tty.filter(|s| !s.trim().is_empty()) {
        if let Some((pid, tty)) = candidate_pids.iter().find(|(_, tty)| tty == pref_tty) {
            return Some(inspect_pid_env(*pid, tty));
        }
    }

    let pref_path = preferred_host_app_path
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let pref_tp = preferred_term_program
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let candidate_rank = |ctx: &TerminalFocusContext| -> Option<u8> {
        if let Some(pp) = pref_path {
            return match ctx.host_app_path.as_deref() {
                Some(gp) if gp.eq_ignore_ascii_case(pp) => Some(3),
                Some(_) => None,
                None => Some(1),
            };
        }
        if let Some(ptp) = pref_tp {
            return match ctx.term_program.as_deref().or(ctx.host_app_name.as_deref()) {
                Some(gtp) if gtp.eq_ignore_ascii_case(ptp) => Some(2),
                Some(_) => None,
                None => Some(1),
            };
        }
        Some(if ctx.host_app_path.is_some() { 2 } else { 1 })
    };

    let mut best_cwd_match: Option<(u8, TerminalFocusContext)> = None;
    let mut best_folder_match: Option<(u8, TerminalFocusContext)> = None;
    for (pid, tty) in &candidate_pids {
        let lsof = Command::new("lsof")
            .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
            .output()
            .ok();
        let pid_cwd = lsof.and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .find_map(|l| l.strip_prefix('n').map(str::to_string))
        });

        let cwd_matches = match (&want_cwd_key, &pid_cwd) {
            (Some(target_key), Some(got)) => {
                let got_key = canonical_repo_key(Path::new(got));
                got_key == *target_key
                    || got_key.starts_with(&format!("{target_key}/"))
                    || target_key.starts_with(&format!("{got_key}/"))
            }
            _ => false,
        };
        let folder_matches = !cwd_matches
            && match (&want_folder, &pid_cwd) {
                (Some(wf), Some(got)) => Path::new(got)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .as_deref()
                    == Some(wf.as_str()),
                _ => false,
            };

        if !cwd_matches && !folder_matches {
            continue;
        }

        let ctx = inspect_pid_env(*pid, tty);
        let Some(rank) = candidate_rank(&ctx) else {
            continue;
        };
        if cwd_matches {
            if best_cwd_match
                .as_ref()
                .map(|(best_r, _)| rank > *best_r)
                .unwrap_or(true)
            {
                best_cwd_match = Some((rank, ctx));
            }
        } else if best_folder_match
            .as_ref()
            .map(|(best_r, _)| rank > *best_r)
            .unwrap_or(true)
        {
            best_folder_match = Some((rank, ctx));
        }
    }

    if let Some((_, ctx)) = best_cwd_match.or(best_folder_match) {
        return Some(ctx);
    }
    if candidate_pids.len() == 1 {
        let (pid, tty) = &candidate_pids[0];
        let ctx = inspect_pid_env(*pid, tty);
        if candidate_rank(&ctx).is_some() {
            return Some(ctx);
        }
    }
    None
}

fn focus_macos_host_app(
    app_path: &str,
    app_name: &str,
    host_pid: Option<u32>,
    repo_hint: &str,
) -> bool {
    if engram_core::host_app::is_self_engram_app(app_path, app_name) {
        return false;
    }
    if !app_path.starts_with('/') || !app_path.ends_with(".app") || !Path::new(app_path).is_dir() {
        return false;
    }
    let launched = Command::new("/usr/bin/open")
        .args(["-a", app_path])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !repo_hint.is_empty() {
        let esc_hint = applescript_escape(repo_hint);
        let esc_name = applescript_escape(app_name);
        let script = if let Some(pid) = host_pid.filter(|&p| p > 1) {
            format!(
                r#"tell application "System Events"
  set matchedProcs to (every application process whose unix id is {pid})
  if (count of matchedProcs) is 0 and "{esc_name}" is not "" then
    if exists process "{esc_name}" then set matchedProcs to {{process "{esc_name}"}}
  end if
  repeat with p in matchedProcs
    repeat with w in windows of p
      try
        if (name of w) contains "{esc_hint}" then
          perform action "AXRaise" of w
          set frontmost of p to true
          exit repeat
        end if
      end try
    end repeat
  end repeat
end tell"#
            )
        } else if !esc_name.is_empty() {
            format!(
                r#"tell application "System Events"
  if exists process "{esc_name}" then
    tell process "{esc_name}"
      repeat with w in windows
        try
          if (name of w) contains "{esc_hint}" then
            perform action "AXRaise" of w
            set frontmost to true
            exit repeat
          end if
        end try
      end repeat
    end tell
  end if
end tell"#
            )
        } else {
            String::new()
        };
        if !script.is_empty() {
            let _ = Command::new("/usr/bin/osascript").args(["-e", &script]).status();
        }
    }
    launched
}

/// Focuses the exact macOS terminal tab, tmux pane, IDE workspace window, or desktop app
/// where the target agent is currently waiting for user input.
pub fn focus_live_agent(state: &HubState, body: &Value) -> (u16, Value) {
    let raw_harness = body
        .get("harness")
        .or_else(|| body.get("runtime"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let norm_rt = normalize_runtime_id(raw_harness);
    let req_id = body.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
    let session_id = body
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let mut cwd = body
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let project = body
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut term = parse_terminal_focus(body.get("terminal"));

    // 1. Check pending ticket in memory for exact captured terminal focus coordinates & cwd.
    if term.is_none() || cwd.is_none() {
        if let Ok(guard) = state.pending_permissions.lock() {
            if let Some(ticket) = guard.values().find(|t| {
                req_id.map(|id| t.local_id == id || t.cloud_request_id.as_deref() == Some(id)).unwrap_or(false)
                    || session_id.map(|sid| t.session_id == sid && (norm_rt == "generic" || t.runtime == norm_rt)).unwrap_or(false)
            }) {
                if term.is_none() {
                    term = ticket.terminal.clone();
                }
                if cwd.is_none() {
                    cwd = ticket.cwd.clone();
                }
            }
        }
    }

    // 2. Check active_sessions for exact captured terminal focus coordinates & cwd.
    if term.is_none() || cwd.is_none() {
        let want_key = cwd.as_deref().map(|d| canonical_repo_key(Path::new(d)));
        if let Ok(guard) = state.active_sessions.lock() {
            let exact_match = session_id.and_then(|sid| {
                guard
                    .values()
                    .find(|s| s.session_id.as_deref() == Some(sid))
            });
            if let Some(s) = exact_match {
                if term.is_none() {
                    term = s.terminal.clone();
                }
                if cwd.is_none() {
                    cwd = Some(s.cwd.clone());
                }
            } else {
                let repo_matches: Vec<&ActiveSessionInfo> = guard
                    .values()
                    .filter(|s| {
                        (norm_rt == "generic" || s.runtime == norm_rt)
                            && want_key.as_deref().map(|wk| s.repo_key.as_str() == wk).unwrap_or(false)
                    })
                    .collect();
                if cwd.is_none() {
                    cwd = repo_matches.first().map(|s| s.cwd.clone());
                }
                if term.is_none() {
                    let terms: Vec<&TerminalFocusContext> =
                        repo_matches.iter().filter_map(|s| s.terminal.as_ref()).collect();
                    let distinct_apps: HashSet<String> = terms
                        .iter()
                        .filter_map(|t| {
                            t.host_app_path
                                .as_deref()
                                .or(t.term_program.as_deref())
                        })
                        .map(|p| p.to_ascii_lowercase())
                        .collect();
                    if terms.len() == 1
                        || (distinct_apps.len() <= 1 && !terms.is_empty() && repo_matches.len() == 1)
                    {
                        term = Some(terms[0].clone());
                    }
                }
            }
        }
    }

    // 3. Live OS PID fallback for CLI agents only when host app is unknown or additive tab info is missing.
    let is_cli_agent = matches!(
        norm_rt.as_str(),
        "claude-code" | "codex" | "gemini-cli" | "aider" | "goose" | "opencode" | "devin" | "muse-code"
    );
    if is_cli_agent && should_run_live_pid_fallback(term.as_ref()) {
        let pref_tty = term.as_ref().and_then(|t| t.tty.as_deref());
        let pref_app = term.as_ref().and_then(|t| t.host_app_path.as_deref());
        let pref_tp = term.as_ref().and_then(|t| t.term_program.as_deref());
        if let Some(discovered) =
            discover_live_terminal_for_agent(&norm_rt, cwd.as_deref(), pref_tty, pref_app, pref_tp)
        {
            term = merge_discovered_terminal(term, discovered);
        }
    }

    // Layer 1 (Universal multiplexer): select tmux pane first and resolve attached tmux client's GUI app.
    if let Some(ref pane) = term.as_ref().and_then(|t| t.tmux_pane.as_ref()).cloned() {
        let _ = Command::new("tmux").args(["select-window", "-t", pane]).status();
        let _ = Command::new("tmux").args(["select-pane", "-t", pane]).status();
        if term.as_ref().and_then(|t| t.host_app_path.as_ref()).is_none() {
            if let Some(client_host) = engram_core::host_app::discover_host_app_for_tmux_pane(pane) {
                if let Some(ref mut t) = term {
                    t.host_app_path = Some(client_host.app_path);
                    t.host_app_name = Some(client_host.app_name);
                    t.host_pid = Some(client_host.host_pid);
                }
            }
        }
    }

    let term_prog = term
        .as_ref()
        .and_then(|t| t.term_program.as_deref())
        .unwrap_or("");
    let repo_hint = cwd
        .as_deref()
        .and_then(|d| Path::new(d).file_name().and_then(|n| n.to_str()))
        .or(project.as_deref())
        .unwrap_or("");

    // Layer 2 (Additive exact-tab/pane enhancers, strictly gated to matching host app).
    if let Some(t) = term.as_ref() {
        let allow_warp = is_warp_terminal(t)
            || (t.host_app_path.is_none() && t.term_program.is_none());
        if allow_warp {
            if let Some(ref url) = t.focus_url {
                if Command::new("/usr/bin/open").arg(url).status().map(|s| s.success()).unwrap_or(false) {
                    return (
                        200,
                        json!({
                            "ok": true,
                            "method": "warp_session_url",
                            "target": "Warp",
                            "focusUrl": url,
                            "appPath": "/Applications/Warp.app",
                        }),
                    );
                }
            }
        }
    }

    if matches_host_app(term.as_ref(), &["iTerm.app", "iTerm", "iTerm2"]) {
        let sid_match = term.as_ref().and_then(|t| t.term_session_id.as_deref()).unwrap_or("");
        let tty_match = term.as_ref().and_then(|t| t.tty.as_deref()).unwrap_or("");
        let esc_sid = applescript_escape(sid_match);
        let esc_tty = applescript_escape(tty_match);
        let script = format!(
            r#"tell application "iTerm2"
  activate
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if ("{esc_tty}" is not "" and (tty of s) is "{esc_tty}") or ("{esc_sid}" is not "" and "{esc_sid}" contains (unique ID of s)) then
          select t
          select s
          set index of w to 1
          return "matched"
        end if
      end repeat
    end repeat
  end repeat
end tell"#
        );
        let _ = Command::new("/usr/bin/osascript").args(["-e", &script]).status();
        return (
            200,
            json!({
                "ok": true,
                "method": "iterm_session",
                "target": "iTerm2",
                "appPath": "/Applications/iTerm.app",
            }),
        );
    }

    if matches_host_app(term.as_ref(), &["Apple_Terminal", "Terminal"]) {
        let tty_match = term.as_ref().and_then(|t| t.tty.as_deref()).unwrap_or("");
        let esc_tty = applescript_escape(tty_match);
        let script = format!(
            r#"tell application "Terminal"
  activate
  repeat with w in windows
    repeat with t in tabs of w
      if "{esc_tty}" is not "" and (tty of t) is "{esc_tty}" then
        set selected of t to true
        set index of w to 1
        return "matched"
      end if
    end repeat
  end repeat
end tell"#
        );
        let _ = Command::new("/usr/bin/osascript").args(["-e", &script]).status();
        return (
            200,
            json!({
                "ok": true,
                "method": "terminal_tty",
                "target": "Terminal",
                "appPath": "/System/Applications/Utilities/Terminal.app",
            }),
        );
    }

    if matches_host_app(term.as_ref(), &["WezTerm"]) {
        if let Some(ref pane) = term.as_ref().and_then(|t| t.term_session_id.as_ref()) {
            let _ = Command::new("wezterm")
                .args(["cli", "activate-pane", "--pane-id", pane])
                .status();
        }
        if term.as_ref().and_then(|t| t.host_app_path.as_ref()).is_none() {
            let _ = Command::new("/usr/bin/open").args(["-a", "WezTerm"]).status();
            return (
                200,
                json!({
                    "ok": true,
                    "method": "wezterm_pane",
                    "target": "WezTerm",
                    "appPath": "/Applications/WezTerm.app",
                }),
            );
        }
    }

    if matches_host_app(term.as_ref(), &["kitty"]) {
        if let Some(ref win) = term.as_ref().and_then(|t| t.term_session_id.as_ref()) {
            let _ = Command::new("kitty")
                .args(["@", "focus-window", "--match", &format!("id:{win}")])
                .status();
        }
        if term.as_ref().and_then(|t| t.host_app_path.as_ref()).is_none() {
            let _ = Command::new("/usr/bin/open").args(["-a", "kitty"]).status();
            return (
                200,
                json!({
                    "ok": true,
                    "method": "kitty_window",
                    "target": "kitty",
                    "appPath": "/Applications/kitty.app",
                }),
            );
        }
    }

    if matches_host_app(term.as_ref(), &["ghostty", "xterm-ghostty"]) {
        let esc_cwd = applescript_escape(cwd.as_deref().unwrap_or(""));
        let esc_hint = applescript_escape(repo_hint);
        if !esc_cwd.is_empty() || !esc_hint.is_empty() {
            let script = format!(
                r#"tell application "Ghostty"
  if running then
    if "{esc_cwd}" is not "" then
      repeat with t in terminals
        set wd to ""
        try
          set wd to (working directory of t) as text
        end try
        if wd is "{esc_cwd}" or wd starts with "{esc_cwd}/" then
          focus t
          activate
          return "matched"
        end if
      end repeat
    end if
    if "{esc_hint}" is not "" then
      repeat with t in terminals
        set tn to ""
        try
          set tn to (name of t) as text
        end try
        if tn contains "{esc_hint}" then
          focus t
          activate
          return "matched"
        end if
      end repeat
    end if
  end if
end tell"#
            );
            if let Ok(out) = Command::new("/usr/bin/osascript").args(["-e", &script]).output() {
                if out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "matched" {
                    return (
                        200,
                        json!({
                            "ok": true,
                            "method": "ghostty_terminal",
                            "target": "Ghostty",
                            "appPath": "/Applications/Ghostty.app",
                        }),
                    );
                }
            }
        }
        if term.as_ref().and_then(|t| t.host_app_path.as_ref()).is_none() {
            let _ = Command::new("/usr/bin/open").args(["-a", "Ghostty"]).status();
            return (
                200,
                json!({
                    "ok": true,
                    "method": "ghostty_app",
                    "target": "Ghostty",
                    "appPath": "/Applications/Ghostty.app",
                }),
            );
        }
    }

    // Layer 3 (Universal): focus any enclosing macOS .app bundle + raise matching window by hint.
    if let Some(ref app_path) = term.as_ref().and_then(|t| t.host_app_path.as_ref()) {
        let app_name = term
            .as_ref()
            .and_then(|t| t.host_app_name.as_deref())
            .or_else(|| Path::new(app_path).file_stem().and_then(|s| s.to_str()))
            .unwrap_or("Terminal");
        let host_pid = term.as_ref().and_then(|t| t.host_pid);
        if focus_macos_host_app(app_path, app_name, host_pid, repo_hint) {
            return (
                200,
                json!({
                    "ok": true,
                    "method": "host_app_bundle",
                    "target": app_name,
                    "appPath": app_path,
                }),
            );
        }
    }

    // 9. IDE & desktop agents (focus exact workspace window where supported).
    match norm_rt.as_str() {
        "t3-code" => {
            let Some(home) = crate::host_catalog::home_dir() else {
                return (404, json!({ "error": "T3 Code is unavailable." }));
            };
            let launch = default_launch_for_harness(&norm_rt);
            let app = launch
                .apps
                .iter()
                .find_map(|a| resolve_installed_app(a, &home));
            let dir = cwd
                .as_deref()
                .map(Path::new)
                .filter(|p| p.is_absolute())
                .and_then(|p| crate::host_catalog::check_dir(p, &home, &state.data_dir));
            if let Some(app) = app {
                let mut open = Command::new("/usr/bin/open");
                open.arg("-a").arg(&app);
                if let Some(path) = &dir {
                    open.arg(path);
                }
                if open.status().is_ok_and(|s| s.success()) {
                    let method = if dir.is_some() {
                        "ide_workspace"
                    } else {
                        "desktop_app"
                    };
                    return (
                        200,
                        json!({ "ok": true, "method": method, "target": "T3 Code", "appPath": app }),
                    );
                }
            }
            return (404, json!({ "error": "Could not open T3 Code." }));
        }
        "cursor" => {
            if let Some(ref dir) = cwd {
                if Path::new(dir).is_dir() {
                    let _ = Command::new("/usr/bin/open").args(["-a", "Cursor", dir]).status();
                    return (200, json!({ "ok": true, "method": "ide_workspace", "target": "Cursor", "appPath": "/Applications/Cursor.app" }));
                }
            }
            let _ = Command::new("/usr/bin/open").args(["-a", "Cursor"]).status();
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "Cursor", "appPath": "/Applications/Cursor.app" }));
        }
        "vscode" | "copilot" => {
            if let Some(ref dir) = cwd {
                if Path::new(dir).is_dir() {
                    let _ = Command::new("/usr/bin/open").args(["-a", "Visual Studio Code", dir]).status();
                    return (200, json!({ "ok": true, "method": "ide_workspace", "target": "VS Code", "appPath": "/Applications/Visual Studio Code.app" }));
                }
            }
            let _ = Command::new("/usr/bin/open").args(["-a", "Visual Studio Code"]).status();
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "VS Code", "appPath": "/Applications/Visual Studio Code.app" }));
        }
        "windsurf" => {
            if let Some(ref dir) = cwd {
                if Path::new(dir).is_dir() {
                    let _ = Command::new("/usr/bin/open").args(["-a", "Windsurf", dir]).status();
                    return (200, json!({ "ok": true, "method": "ide_workspace", "target": "Windsurf", "appPath": "/Applications/Windsurf.app" }));
                }
            }
            let _ = Command::new("/usr/bin/open").args(["-a", "Windsurf"]).status();
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "Windsurf", "appPath": "/Applications/Windsurf.app" }));
        }
        "zed" => {
            if let Some(ref dir) = cwd {
                if Path::new(dir).is_dir() {
                    let _ = Command::new("/usr/bin/open").args(["-a", "Zed", dir]).status();
                    return (200, json!({ "ok": true, "method": "ide_workspace", "target": "Zed", "appPath": "/Applications/Zed.app" }));
                }
            }
            let _ = Command::new("/usr/bin/open").args(["-a", "Zed"]).status();
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "Zed", "appPath": "/Applications/Zed.app" }));
        }
        "antigravity" => {
            let _ = Command::new("/usr/bin/open").args(["-a", "Antigravity"]).status();
            if !repo_hint.is_empty() {
                let esc = applescript_escape(repo_hint);
                let script = format!(
                    r#"tell application "System Events"
  if exists process "Antigravity" then
    tell process "Antigravity"
      repeat with w in windows
        if (name of w) contains "{esc}" then
          perform action "AXRaise" of w
          exit repeat
        end if
      end repeat
    end tell
  end if
end tell"#
                );
                let _ = Command::new("/usr/bin/osascript").args(["-e", &script]).status();
            }
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "Antigravity", "appPath": "/Applications/Antigravity.app" }));
        }
        "grok-bot" => {
            let _ = Command::new("/usr/bin/open").args(["-a", "Grok Bot"]).status();
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "Grok Bot", "appPath": "/Applications/Grok Bot.app" }));
        }
        "claude-desktop" => {
            let _ = Command::new("/usr/bin/open").args(["-a", "Claude"]).status();
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "Claude Desktop", "appPath": "/Applications/Claude.app" }));
        }
        "chatgpt" => {
            let _ = Command::new("/usr/bin/open").args(["-a", "ChatGPT"]).status();
            return (200, json!({ "ok": true, "method": "desktop_app", "target": "ChatGPT", "appPath": "/Applications/ChatGPT.app" }));
        }
        _ => {}
    }

    // 10. Generic terminal fallback (activate preferred terminal app).
    let pref = state
        .store
        .get_preference("preferred_terminal")
        .unwrap_or_else(|| "auto".to_string());
    let (app_name, fallback_path) = match pref.as_str() {
        "warp" => ("Warp", "/Applications/Warp.app"),
        "ghostty" => ("Ghostty", "/Applications/Ghostty.app"),
        "iterm" => ("iTerm", "/Applications/iTerm.app"),
        "terminal" => ("Terminal", "/System/Applications/Utilities/Terminal.app"),
        _ => {
            if term_prog.eq_ignore_ascii_case("WarpTerminal") || Path::new("/Applications/Warp.app").exists() {
                ("Warp", "/Applications/Warp.app")
            } else if Path::new("/Applications/Ghostty.app").exists() {
                ("Ghostty", "/Applications/Ghostty.app")
            } else if Path::new("/Applications/iTerm.app").exists() {
                ("iTerm", "/Applications/iTerm.app")
            } else {
                ("Terminal", "/System/Applications/Utilities/Terminal.app")
            }
        }
    };
    let _ = Command::new("/usr/bin/open").args(["-a", app_name]).status();
    (200, json!({ "ok": true, "method": "terminal_app", "target": app_name, "appPath": fallback_path }))
}

pub fn record_active_session_from_mcp(
    state: &HubState,
    harness: &str,
    tool_name: &str,
    args: &Value,
) {
    let norm_rt = normalize_runtime_id(harness);
    if norm_rt == "generic" || norm_rt == "engram-menubar" {
        return;
    }
    let arg_repo = args.get("repo").and_then(Value::as_str);
    let arg_proj = args.get("project").and_then(Value::as_str);
    let stored = state.store.list_workspaces(25).unwrap_or_default();

    let matched_ws = suggest_cwd_for_task(arg_repo, arg_proj, &stored).or_else(|| {
        if arg_repo.is_none() && arg_proj.is_none() && stored.len() == 1 {
            Some(stored[0].path.clone())
        } else {
            None
        }
    });
    let Some(ws_path) = matched_ws else {
        let virtual_rk = format!("mcp::{norm_rt}");
        let _ = record_active_session_from_hook(
            state,
            &virtual_rk,
            "/mcp/workspace",
            &norm_rt,
            None,
            "McpToolCall",
            Some(tool_name),
            None,
        );
        return;
    };
    let p = Path::new(&ws_path);
    if !p.is_dir() {
        return;
    }
    let git = inspect_git_fast(p);
    let ws_root = git
        .as_ref()
        .map(|g| g.repo_root.as_str())
        .unwrap_or(ws_path.as_str());
    let repo_key = canonical_repo_key(Path::new(ws_root));
    let _ = record_active_session_from_hook(
        state,
        &repo_key,
        ws_root,
        &norm_rt,
        None,
        "McpToolCall",
        Some(tool_name),
        git.as_ref().and_then(|g| g.head_sha.as_deref()),
    );
}

pub fn check_mcp_handoff_notice(
    state: &HubState,
    harness: &str,
    args: &Value,
) -> Option<String> {
    let now = now_ms();
    let norm_rt = normalize_runtime_id(harness);
    let arg_repo = args
        .get("repo")
        .or_else(|| args.get("project"))
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase());

    let mut guard = state.pending_drains.lock().ok()?;
    for drain in guard.values_mut() {
        if drain.status != "waiting_for_checkpoint"
            || drain.expires_at_ms <= now
            || drain.mcp_notice_injected
        {
            continue;
        }
        let rt_match = drain.source_runtime == norm_rt;
        let repo_match = arg_repo
            .as_deref()
            .and_then(|r| r.rsplit('/').next())
            .map(|tail| drain.repo_key.to_ascii_lowercase().ends_with(&format!("/{tail}")))
            .unwrap_or(false);
        if !rt_match && !repo_match {
            continue;
        }
        drain.mcp_notice_injected = true;
        drain.prompt_injected = true;
        return Some(format!(
            "[Engram Graceful Handoff] User requested a handoff of this task to {}. Please call checkpoint_task(trigger: \"handoff\") now summarizing your current progress, decisions, blockers, and exact next step, then pause working on this task.",
            drain.target_label
        ));
    }
    None
}

pub fn check_hook_handoff_directive(
    state: &HubState,
    cwd: Option<&Path>,
    repo_root: Option<&str>,
    runtime: Option<&str>,
    event: &str,
) -> (Option<String>, bool) {
    let now = now_ms();
    let candidate_key = repo_root
        .map(Path::new)
        .or(cwd)
        .map(canonical_repo_key);
    let norm_rt = runtime.map(normalize_runtime_id);

    let Ok(mut guard) = state.pending_drains.lock() else {
        return (None, false);
    };
    for drain in guard.values_mut() {
        if drain.status != "waiting_for_checkpoint" || drain.expires_at_ms <= now {
            continue;
        }
        let repo_match = candidate_key
            .as_deref()
            .map(|k| k == drain.repo_key)
            .unwrap_or(false);
        let runtime_match = norm_rt
            .as_deref()
            .map(|r| r == drain.source_runtime)
            .unwrap_or(false);
        if !repo_match && !(candidate_key.is_none() && runtime_match) {
            continue;
        }
        drain.prompt_injected = true;
        let directive = format!(
            "Engram graceful handoff requested by user: hand this task off to {}. Save a final checkpoint_task(trigger: \"handoff\") summarizing your current progress, decisions, blockers, and exact next step, then stop working on this task.",
            drain.target_label
        );
        let mut block_stop_once = false;
        if event == "Stop" && !drain.stop_hook_used {
            drain.stop_hook_used = true;
            block_stop_once = true;
        }
        return (Some(directive), block_stop_once);
    }
    (None, false)
}

#[derive(Debug, Clone)]
pub struct LocalRepoSnapshot {
    pub summary: Option<String>,
    pub short_prompt_note: Option<String>,
    pub refs: Vec<Value>,
}

fn clip_chars(s: &str, max: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max {
        s.to_string()
    } else if max > 1 {
        let mut out: String = chars[..max - 1].iter().collect();
        out.push('…');
        out
    } else {
        String::new()
    }
}

pub fn capture_local_repo_snapshot(cwd: &Path, active: Option<&ActiveSessionInfo>) -> LocalRepoSnapshot {
    let git = inspect_git_fast(cwd);
    let mut summary_parts: Vec<String> = Vec::new();
    let mut prompt_parts: Vec<String> = Vec::new();
    let mut refs: Vec<Value> = Vec::new();

    if let Some(ref g) = git {
        let mut branch_bit = g
            .branch
            .as_deref()
            .map(|b| format!("branch {b}"))
            .unwrap_or_else(|| "detached HEAD".to_string());
        if let Some(ref sha) = g.head_sha {
            let short_sha: String = sha.chars().take(7).collect();
            branch_bit.push_str(&format!(" ({short_sha})"));
            if sha.len() >= 7 && sha.len() <= 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                refs.push(json!({ "kind": "commit", "sha": sha }));
            }
        }
        summary_parts.push(branch_bit.clone());
        prompt_parts.push(branch_bit);

        if let Ok(out) = Command::new("/usr/bin/git")
            .args(["-C", &cwd.to_string_lossy(), "status", "--porcelain=v1", "-uall"])
            .output()
        {
            if out.status.success() {
                let raw = String::from_utf8_lossy(&out.stdout);
                let mut paths: Vec<String> = Vec::new();
                for line in raw.lines() {
                    if line.len() < 4 {
                        continue;
                    }
                    let raw_path = line[3..].trim();
                    let rel = raw_path
                        .rsplit(" -> ")
                        .next()
                        .unwrap_or(raw_path)
                        .trim_matches('"')
                        .trim();
                    if rel.is_empty()
                        || rel.starts_with('/')
                        || rel.starts_with('~')
                        || rel.contains("..")
                    {
                        continue;
                    }
                    if !paths.contains(&rel.to_string()) {
                        paths.push(rel.to_string());
                    }
                }
                if !paths.is_empty() {
                    let count = paths.len();
                    let preview = paths.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
                    summary_parts.push(format!("{count} modified file(s): {preview}"));
                    prompt_parts.push(format!("{count} dirty file(s): {preview}"));
                    for p in paths.into_iter().take(5) {
                        if refs.len() < 6 {
                            refs.push(json!({ "kind": "path", "path": p }));
                        }
                    }
                }
            }
        }

        if let Ok(out) = Command::new("/usr/bin/git")
            .args(["-C", &cwd.to_string_lossy(), "diff", "--stat", "--no-color"])
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                if let Some(last) = text.lines().last().map(str::trim).filter(|s| !s.is_empty()) {
                    summary_parts.push(format!("diff: {last}"));
                }
            }
        }

        if let Ok(out) = Command::new("/usr/bin/git")
            .args(["-C", &cwd.to_string_lossy(), "log", "-n", "2", "--pretty=format:%s"])
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let subjects: Vec<String> = text
                    .lines()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| clip_chars(s, 72))
                    .collect();
                if !subjects.is_empty() {
                    summary_parts.push(format!("recent commits: {}", subjects.join(" | ")));
                }
            }
        }
    }

    if let Some(sess) = active {
        if !sess.recent_tools.is_empty() {
            summary_parts.push(format!(
                "{} recent tools: {}",
                sess.label,
                sess.recent_tools.join(", ")
            ));
        }
    }

    let summary = if summary_parts.is_empty() {
        None
    } else {
        Some(clip_chars(&redact_secrets(&summary_parts.join("; ")), 480))
    };
    let short_prompt_note = if prompt_parts.is_empty() {
        None
    } else {
        Some(clip_chars(&redact_secrets(&prompt_parts.join("; ")), 220))
    };

    LocalRepoSnapshot {
        summary,
        short_prompt_note,
        refs,
    }
}

pub fn find_active_source_for_cwd(
    state: &HubState,
    cwd: &Path,
    target_harness: Option<&str>,
) -> Option<ActiveSessionInfo> {
    let now = now_ms();
    let repo_key = inspect_git_fast(cwd)
        .map(|g| canonical_repo_key(Path::new(&g.repo_root)))
        .unwrap_or_else(|| canonical_repo_key(cwd));
    let target_norm = target_harness.map(normalize_runtime_id);

    let guard = state.active_sessions.lock().ok()?;
    guard
        .values()
        .filter(|info| {
            info.repo_key == repo_key
                && now.saturating_sub(info.last_seen_ms) <= ACTIVE_SESSION_WINDOW_MS
                && info.last_event != "SessionEnd"
                && target_norm.as_ref().map(|t| &info.runtime != t).unwrap_or(true)
        })
        .max_by_key(|info| info.last_seen_ms)
        .cloned()
}

fn classify_os_agent_process(comm: &str, args: &str) -> Option<&'static str> {
    let lower_args = args.to_ascii_lowercase();
    if lower_args.contains("/applications/claude.app/")
        || lower_args.contains("/applications/chatgpt.app/")
        || lower_args.contains("/applications/codex.app/")
        || lower_args.contains("/applications/docker.app/")
        || lower_args.contains("crashpad")
        || lower_args.contains("--type=renderer")
        || lower_args.contains("--type=utility")
        || lower_args.contains("--type=gpu-process")
        || lower_args.contains("engram-hook")
        || lower_args.contains("engramd")
        || lower_args.contains("engram-mcp")
    {
        return None;
    }

    let tokens: Vec<&str> = args.split_whitespace().collect();
    let first = tokens.first().copied().unwrap_or(comm);
    let first_base = Path::new(first)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(first);

    // Handle direct binary or `node /path/to/bin/<cli>`
    let (exe_name, sub_idx) = if matches!(first_base, "node" | "bun") {
        let script = tokens.get(1).copied().unwrap_or("");
        let base = Path::new(script)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        (base, 2usize)
    } else {
        (first_base, 1usize)
    };

    let first_sub = tokens
        .iter()
        .skip(sub_idx)
        .find(|t| !t.starts_with('-'))
        .copied()
        .unwrap_or("");

    match exe_name {
        "codex" => {
            if matches!(
                first_sub,
                "app-server"
                    | "mcp"
                    | "mcp-server"
                    | "exec-server"
                    | "doctor"
                    | "login"
                    | "logout"
                    | "completion"
                    | "features"
                    | "queue"
                    | "help"
            ) || lower_args.contains("codex-code-mode-host")
            {
                None
            } else {
                Some("codex")
            }
        }
        "claude" => {
            if matches!(
                first_sub,
                "mcp"
                    | "doctor"
                    | "config"
                    | "update"
                    | "auth"
                    | "bg-pty-host"
                    | "bg-spare"
                    | "daemon"
            ) || lower_args.contains("--bg-pty-host")
                || lower_args.contains("--bg-spare")
            {
                None
            } else {
                Some("claude-code")
            }
        }
        "gemini" => Some("gemini-cli"),
        "agy" => {
            if matches!(
                first_sub,
                "mcp" | "doctor" | "config" | "auth" | "version" | "help"
            ) {
                None
            } else {
                Some("antigravity")
            }
        }
        "aider" => Some("aider"),
        "goose" => Some("goose"),
        "opencode" => Some("opencode"),
        "muse" => {
            if matches!(
                first_sub,
                "mcp" | "doctor" | "config" | "auth" | "version" | "help"
            ) || tokens
                .iter()
                .skip(sub_idx)
                .any(|t| matches!(*t, "--version" | "-v" | "--help" | "-h"))
            {
                None
            } else {
                Some("muse-code")
            }
        }
        "openclaw" => Some("openclaw"),
        "hermes" => Some("hermes"),
        "amp" => Some("amp"),
        "devin" => Some("devin"),
        "grokbot" | "grok" => Some("grok-bot"),
        "cursor-agent" => Some("cursor"),
        "cagent" => {
            if matches!(
                first_sub,
                "api" | "serve" | "daemon" | "mcp" | "version" | "help"
            ) {
                None
            } else {
                Some("cagent")
            }
        }
        "capy" => Some("capy"),
        _ => None,
    }
}

fn lookup_codex_threads_by_cwd(home: &Path) -> HashMap<String, (String, Option<String>)> {
    lookup_codex_threads_by_cwd_at(&home.join(".codex/state_5.sqlite"))
}

fn lookup_codex_threads_by_cwd_at(db_path: &Path) -> HashMap<String, (String, Option<String>)> {
    let mut map = HashMap::new();
    if !db_path.is_file() {
        return map;
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = rusqlite::Connection::open_with_flags(db_path, flags) else {
        return map;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(80));
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, cwd, title FROM threads \
         WHERE archived = 0 \
           AND attached_thread_parent_id IS NULL \
           AND source NOT LIKE '{\"subagent\":%' \
           AND title != 'Guardian review' \
         ORDER BY updated_at DESC LIMIT 40",
    ) else {
        return map;
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2).ok().flatten(),
        ))
    }) else {
        return map;
    };
    for row in rows.flatten() {
        let (tid, cwd, title) = row;
        let rk = canonical_repo_key(Path::new(&cwd));
        map.entry(rk).or_insert((tid, title));
    }
    map
}

#[derive(Debug, Clone)]
struct AntigravityLiveSession {
    conversation_id: String,
    workspace_path: String,
    seen_ms: i64,
    status_badge: Option<&'static str>,
    title: Option<String>,
}

fn file_uri_to_local_path(uri: &str) -> Option<PathBuf> {
    let trimmed = uri.trim();
    let raw_path = trimmed
        .strip_prefix("file://localhost")
        .or_else(|| trimmed.strip_prefix("file://"))?;
    if !raw_path.starts_with('/') {
        return None;
    }
    let bytes = raw_path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                decoded.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        decoded.push(bytes[i]);
        i += 1;
    }
    let text = String::from_utf8(decoded).ok()?;
    let path = PathBuf::from(text);
    if path != Path::new("/") && path.is_dir() {
        Some(path)
    } else {
        None
    }
}

fn is_grok_bot_running(ps_text: &str) -> bool {
    ps_text.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        if lower.contains("--type=renderer")
            || lower.contains("--type=utility")
            || lower.contains("--type=gpu-process")
            || lower.contains("crashpad")
            || lower.contains("shipit")
        {
            return false;
        }
        lower.contains("/grok bot.app/contents/macos/grok bot")
            || lower.contains("grok-agents")
            || lower.contains("/grokbot.app/contents/macos/")
    })
}

fn is_cursor_ide_running(ps_text: &str) -> bool {
    ps_text.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        !lower.contains("--type=")
            && !lower.contains("crashpad")
            && !lower.contains("cursoruiviewservice")
            && lower.contains("/cursor.app/contents/macos/cursor")
    })
}

fn is_windsurf_ide_running(ps_text: &str) -> bool {
    ps_text.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        !lower.contains("--type=")
            && !lower.contains("crashpad")
            && lower.contains("/windsurf.app/contents/macos/")
    })
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    let dur = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as i64)
}

fn decode_base32_ascii_stem(stem: &str) -> Option<String> {
    let mut buffer: u32 = 0;
    let mut bits_left: u8 = 0;
    let mut out: Vec<u8> = Vec::with_capacity((stem.len() * 5) / 8);
    for byte in stem.bytes() {
        let val: u8 = match byte.to_ascii_uppercase() {
            b'A'..=b'Z' => byte.to_ascii_uppercase() - b'A',
            b'2'..=b'7' => byte - b'2' + 26,
            b'=' => break,
            _ => return None,
        };
        buffer = (buffer << 5) | (val as u32);
        bits_left += 5;
        if bits_left >= 8 {
            bits_left -= 8;
            out.push(((buffer >> bits_left) & 0xFF) as u8);
        }
    }
    String::from_utf8(out).ok()
}

fn sanitize_grok_bot_agent_label(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '\0') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        "cloud-agent".to_string()
    } else {
        collapsed.chars().take(40).collect()
    }
}

fn grok_bot_awaiting_user(val: Option<&Value>) -> bool {
    match val {
        Some(Value::Bool(true)) => true,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Object(m)) => !m.is_empty(),
        _ => false,
    }
}

/// Discovers active Grok Bot (`Grok Bot.app` / `grok-agents`) sessions across:
/// 1) Local Mac command execution (`~/.grokbot/local-exec-daemon.json` `inflightCount > 0`),
/// 2) Local project workspaces (`~/.grok/agent-host-daemon/data.sqlite` + `projects/*`),
/// 3) Real-time cloud agent/canvas sync (`~/.grok/agent-host-daemon/cursor_agent_stores/*/.sync/index.sqlite`), and
/// 4) Live desktop client persistence (`~/Library/Application Support/Grok Bot/sand-client-persistence/*.blob`:
///    base32-named `roster.last-roster` metadata + `transcript.replicas.<uuid>` mtimes).
fn lookup_grok_bot_live_sessions(home: &Path, now_ms: i64) -> Vec<AntigravityLiveSession> {
    let mut out = Vec::new();
    let ro_flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;

    // 1. Check local-exec-daemon inflight status
    let mut local_inflight = false;
    let mut local_exec_seen_ms: i64 = 0;
    let led_path = home.join(".grokbot/local-exec-daemon.json");
    if let Ok(raw) = fs::read_to_string(&led_path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            let inflight = parsed
                .get("inflightCount")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let serving_at = parsed
                .get("servingAt")
                .and_then(Value::as_i64)
                .or_else(|| file_mtime_ms(&led_path))
                .unwrap_or(0);
            if inflight > 0 && now_ms.saturating_sub(serving_at) <= ACTIVE_SESSION_WINDOW_MS {
                local_inflight = true;
                local_exec_seen_ms = now_ms;
            }
        }
    }

    // 2. Check active local project dirs mapped in `~/.grok/agent-host-daemon/data.sqlite`
    let projects_root = home.join(".grok/agent-host-daemon/projects");
    let data_db = home.join(".grok/agent-host-daemon/data.sqlite");
    let mut recent_proj_dirs: HashMap<String, i64> = HashMap::new();
    if let Ok(entries) = fs::read_dir(&projects_root) {
        for item in entries.flatten() {
            let p = item.path();
            if !p.is_dir() {
                continue;
            }
            if let Some(ms) = file_mtime_ms(&p) {
                if now_ms.saturating_sub(ms) <= ACTIVE_SESSION_WINDOW_MS {
                    recent_proj_dirs.insert(p.to_string_lossy().to_string(), ms);
                }
            }
        }
    }
    if !recent_proj_dirs.is_empty() && data_db.is_file() {
        if let Ok(conn) = rusqlite::Connection::open_with_flags(&data_db, ro_flags) {
            let _ = conn.busy_timeout(std::time::Duration::from_millis(60));
            let mut subagents: HashSet<String> = HashSet::new();
            if let Ok(mut sub_stmt) = conn.prepare(
                "SELECT key FROM ItemTable WHERE key LIKE 'agentHostDaemon:subagentChild:%' LIMIT 500",
            ) {
                if let Ok(rows) = sub_stmt.query_map([], |r| r.get::<_, String>(0)) {
                    for k in rows.flatten() {
                        if let Some(id) = k.strip_prefix("agentHostDaemon:subagentChild:") {
                            subagents.insert(id.to_string());
                        }
                    }
                }
            }
            if let Ok(mut stmt) = conn.prepare(
                "SELECT key, value FROM ItemTable WHERE key LIKE 'agentHostDaemon:execConfig:%' ORDER BY rowid DESC LIMIT 60",
            ) {
                if let Ok(rows) = stmt.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
                }) {
                    let mut seen_ws: HashSet<String> = HashSet::new();
                    for (key, blob) in rows.flatten() {
                        let id = key
                            .strip_prefix("agentHostDaemon:execConfig:")
                            .unwrap_or(&key)
                            .to_string();
                        if subagents.contains(&id) {
                            continue;
                        }
                        let Ok(val) = serde_json::from_slice::<Value>(&blob) else {
                            continue;
                        };
                        let proj_dir = val
                            .get("projectDir")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let Some(&seen_ms) = recent_proj_dirs.get(proj_dir) else {
                            continue;
                        };
                        let ws_path = val
                            .get("workspacePaths")
                            .and_then(Value::as_array)
                            .and_then(|a| a.first())
                            .and_then(Value::as_str)
                            .filter(|s| Path::new(s).is_dir());
                        if let Some(ws) = ws_path {
                            let rk = canonical_repo_key(Path::new(ws));
                            if seen_ws.insert(rk) {
                                let badge = if now_ms.saturating_sub(seen_ms) <= 120_000 {
                                    Some("Working")
                                } else {
                                    None
                                };
                                out.push(AntigravityLiveSession {
                                    conversation_id: id,
                                    workspace_path: ws.to_string(),
                                    seen_ms,
                                    status_badge: badge,
                                    title: None,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Check real-time Grok Bot cloud agent & canvas sync stores (`cursor_agent_stores/*/.sync/index.sqlite`)
    let mut newest_sync_ms: i64 = 0;
    let mut newest_agent_id: Option<String> = None;
    let mut canvas_recent = false;
    let stores_root = home.join(".grok/agent-host-daemon/cursor_agent_stores");
    if let Ok(entries) = fs::read_dir(&stores_root) {
        for entry in entries.flatten() {
            let idx_db = entry.path().join(".sync/index.sqlite");
            if !idx_db.is_file() {
                continue;
            }
            let Ok(conn) = rusqlite::Connection::open_with_flags(&idx_db, ro_flags) else {
                continue;
            };
            let _ = conn.busy_timeout(std::time::Duration::from_millis(60));
            let Ok(mut stmt) = conn.prepare(
                "SELECT rel_path, last_synced_ms FROM files
                 WHERE state = 'live'
                   AND (rel_path LIKE 'grok-bot/agents/%' OR rel_path LIKE 'canvases/%')
                 ORDER BY last_synced_ms DESC
                 LIMIT 20",
            ) else {
                continue;
            };
            let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            }) else {
                continue;
            };
            for (rel_path, synced_ms) in rows.flatten() {
                let clamped = synced_ms.min(now_ms);
                if now_ms.saturating_sub(clamped) > ACTIVE_SESSION_WINDOW_MS {
                    continue;
                }
                if clamped > newest_sync_ms {
                    newest_sync_ms = clamped;
                }
                if let Some(rest) = rel_path.strip_prefix("grok-bot/agents/") {
                    if newest_agent_id.is_none() {
                        if let Some(id) = rest.split('/').next().filter(|s| !s.is_empty()) {
                            newest_agent_id = Some(id.to_string());
                        }
                    }
                } else if rel_path.starts_with("canvases/") {
                    canvas_recent = true;
                    if newest_agent_id.is_none() {
                        if let Some(id) = rel_path
                            .strip_prefix("canvases/")
                            .and_then(|r| r.split('/').next())
                            .filter(|s| !s.is_empty())
                        {
                            newest_agent_id = Some(id.to_string());
                        }
                    }
                }
            }
        }
    }

    // 4. Check live Grok Bot desktop persistence (`sand-client-persistence/*.blob`).
    // Only metadata (id, name, timestamps, awaitingUserResponse, sidebar visibility) and replica mtimes
    // are inspected; message text and descriptions are never read.
    let mut seen_agent_ids: HashSet<String> = out.iter().map(|s| s.conversation_id.clone()).collect();
    let persistence_root = home.join("Library/Application Support/Grok Bot/sand-client-persistence");
    if persistence_root.is_dir() {
        let mut replica_mtimes: HashMap<String, i64> = HashMap::new();
        let mut roster_paths: Vec<PathBuf> = Vec::new();
        if let Ok(entries) = fs::read_dir(&persistence_root) {
            for entry in entries.flatten().take(400) {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("blob") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let Some(decoded) = decode_base32_ascii_stem(stem) else {
                    continue;
                };
                if decoded.ends_with(".roster.last-roster") {
                    roster_paths.push(path);
                } else if let Some((_, id)) = decoded.rsplit_once(".transcript.replicas.") {
                    if !id.is_empty() && id.len() <= 96 {
                        if let Some(ms) = file_mtime_ms(&path) {
                            if now_ms.saturating_sub(ms) <= ACTIVE_SESSION_WINDOW_MS {
                                replica_mtimes
                                    .entry(id.to_string())
                                    .and_modify(|prev| *prev = (*prev).max(ms))
                                    .or_insert(ms);
                            }
                        }
                    }
                }
            }
        }
        for roster_path in roster_paths.into_iter().take(4) {
            let Ok(raw) = fs::read_to_string(&roster_path) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(rows) = parsed
                .get("value")
                .and_then(|v| v.get("rows"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for row in rows.iter().take(120) {
                let hidden = row
                    .get("isHiddenFromSidebar")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || row
                        .get("isRemovedFromSidebar")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                if hidden {
                    continue;
                }
                let Some(id) = row.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let updated_at = row.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
                let last_act = row.get("lastActivityAt").and_then(Value::as_i64).unwrap_or(0);
                let replica_ms = replica_mtimes.get(id).copied().unwrap_or(0);
                let seen_ms = updated_at.max(last_act).max(replica_ms).min(now_ms);
                if seen_ms <= 0 || now_ms.saturating_sub(seen_ms) > ACTIVE_SESSION_WINDOW_MS {
                    continue;
                }
                let awaiting = grok_bot_awaiting_user(row.get("awaitingUserResponse"));
                let badge = if awaiting {
                    Some("Waiting")
                } else if now_ms.saturating_sub(seen_ms) <= 120_000 {
                    Some("Working")
                } else {
                    None
                };
                if seen_agent_ids.insert(id.to_string()) {
                    let label = row
                        .get("name")
                        .and_then(Value::as_str)
                        .map(sanitize_grok_bot_agent_label)
                        .unwrap_or_else(|| "cloud-agent".to_string());
                    out.push(AntigravityLiveSession {
                        conversation_id: id.to_string(),
                        workspace_path: home
                            .join(".grokbot")
                            .join(label)
                            .to_string_lossy()
                            .to_string(),
                        seen_ms,
                        status_badge: badge,
                        title: None,
                    });
                }
            }
        }
        // Edge case: replica blob updated live before roster.last-roster flushed.
        for (id, seen_ms) in replica_mtimes {
            if seen_agent_ids.insert(id.clone()) {
                let badge = if now_ms.saturating_sub(seen_ms) <= 120_000 {
                    Some("Working")
                } else {
                    None
                };
                out.push(AntigravityLiveSession {
                    conversation_id: id,
                    workspace_path: home
                        .join(".grokbot")
                        .join("cloud-agent")
                        .to_string_lossy()
                        .to_string(),
                    seen_ms,
                    status_badge: badge,
                    title: None,
                });
            }
        }
    }

    if out.is_empty() && (local_inflight || newest_sync_ms > 0) {
        let seen_ms = local_exec_seen_ms.max(newest_sync_ms);
        let (virt_tail, badge) = if local_inflight {
            ("local-mac", Some("Running"))
        } else if canvas_recent {
            (
                "canvas",
                if now_ms.saturating_sub(seen_ms) <= 120_000 {
                    Some("Working")
                } else {
                    None
                },
            )
        } else {
            (
                "cloud-agent",
                if now_ms.saturating_sub(seen_ms) <= 120_000 {
                    Some("Working")
                } else {
                    None
                },
            )
        };
        out.push(AntigravityLiveSession {
            conversation_id: newest_agent_id.unwrap_or_else(|| "grok-bot-live".into()),
            workspace_path: home
                .join(".grokbot")
                .join(virt_tail)
                .to_string_lossy()
                .to_string(),
            seen_ms,
            status_badge: badge,
            title: None,
        });
    }

    out
}

/// Discovers active Cursor / Windsurf IDE workspaces modified within the last 3 minutes.
fn lookup_vscode_family_active_workspaces(
    home: &Path,
    app_support_dir: &str,
    now_ms: i64,
) -> Vec<(String, i64)> {
    let mut out = Vec::new();
    let ws_storage = home
        .join("Library/Application Support")
        .join(app_support_dir)
        .join("User/workspaceStorage");
    let Ok(entries) = fs::read_dir(&ws_storage) else {
        return out;
    };
    let mut seen: HashSet<String> = HashSet::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let vscdb = dir.join("state.vscdb");
        let vscdb_wal = dir.join("state.vscdb-wal");
        let mtime = file_mtime_ms(&vscdb_wal)
            .into_iter()
            .chain(file_mtime_ms(&vscdb))
            .max();
        let Some(seen_ms) = mtime else {
            continue;
        };
        if now_ms.saturating_sub(seen_ms) > 180_000 {
            continue;
        }
        let ws_json = dir.join("workspace.json");
        let Ok(raw) = fs::read_to_string(&ws_json) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(folder_uri) = val.get("folder").and_then(Value::as_str) else {
            continue;
        };
        let Some(local_dir) = file_uri_to_local_path(folder_uri) else {
            continue;
        };
        let rk = canonical_repo_key(&local_dir);
        if seen.insert(rk) {
            out.push((local_dir.to_string_lossy().to_string(), seen_ms.min(now_ms)));
        }
    }
    out
}

fn is_antigravity_ide_running(ps_text: &str) -> bool {
    ps_text.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        if lower.contains("--type=renderer")
            || lower.contains("--type=utility")
            || lower.contains("--type=gpu-process")
            || lower.contains("crashpad")
        {
            return false;
        }
        lower.contains("/antigravity.app/contents/macos/antigravity")
            || lower.contains("--override_ide_name antigravity")
            || lower.contains("--app_data_dir antigravity")
    })
}

fn lookup_antigravity_sessions_in_db(db_path: &Path, now_ms: i64) -> Vec<AntigravityLiveSession> {
    let mut out = Vec::new();
    if !db_path.is_file() {
        return out;
    }
    let ro_flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match rusqlite::Connection::open_with_flags(db_path, ro_flags) {
        Ok(c) => c,
        Err(_) => {
            let uri = format!("file:{}?mode=ro&immutable=1", db_path.to_string_lossy());
            let uri_flags = ro_flags | rusqlite::OpenFlags::SQLITE_OPEN_URI;
            let Ok(c) = rusqlite::Connection::open_with_flags(&uri, uri_flags) else {
                return out;
            };
            c
        }
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(80));
    let window_secs = (ACTIVE_SESSION_WINDOW_MS / 1000).max(60);
    let now_secs = (now_ms / 1000).max(1);
    let Ok(mut stmt) = conn.prepare(
        "SELECT
            conversation_id,
            workspace_uris,
            status,
            CASE WHEN not_fully_idle != 0 THEN 1 ELSE 0 END AS busy,
            COALESCE(CAST(strftime('%s', last_modified_time) AS INTEGER), 0) AS mod_sec,
            COALESCE(title, '') AS conv_title
         FROM conversation_summaries
         WHERE killed = 0
           AND parent_conversation_id = ''
           AND (
             not_fully_idle != 0
             OR status LIKE '%RUNNING%'
             OR status LIKE '%WAITING%'
             OR (?1 - COALESCE(CAST(strftime('%s', last_modified_time) AS INTEGER), 0)) <= ?2
           )
         ORDER BY last_modified_time DESC
         LIMIT 25",
    ) else {
        return out;
    };
    let Ok(rows) = stmt.query_map(rusqlite::params![now_secs, window_secs], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2).unwrap_or_default(),
            row.get::<_, i64>(3).unwrap_or(0),
            row.get::<_, i64>(4).unwrap_or(0),
            row.get::<_, String>(5).unwrap_or_default(),
        ))
    }) else {
        return out;
    };

    let mut seen_workspaces: HashSet<String> = HashSet::new();
    for row in rows.flatten() {
        let (conv_id, uris_json, status, busy, mod_sec, conv_title) = row;
        let title = {
            let trimmed = conv_title.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        };
        let Ok(uris) = serde_json::from_str::<Vec<String>>(&uris_json) else {
            continue;
        };
        let status_upper = status.to_ascii_uppercase();
        let is_waiting = status_upper.contains("WAITING");
        let is_running = busy != 0 || status_upper.contains("RUNNING");
        let is_active = is_waiting || is_running;
        let seen_ms = if is_active {
            now_ms
        } else if mod_sec > 0 {
            (mod_sec.saturating_mul(1000)).min(now_ms)
        } else {
            continue;
        };
        if !is_active && now_ms.saturating_sub(seen_ms) > ACTIVE_SESSION_WINDOW_MS {
            continue;
        }
        let status_badge = if is_waiting {
            Some("Waiting")
        } else if is_running {
            Some("Running")
        } else {
            None
        };
        for uri in uris {
            let Some(local_dir) = file_uri_to_local_path(&uri) else {
                continue;
            };
            let rk = canonical_repo_key(&local_dir);
            if seen_workspaces.insert(rk) {
                out.push(AntigravityLiveSession {
                    conversation_id: conv_id.clone(),
                    workspace_path: local_dir.to_string_lossy().to_string(),
                    seen_ms,
                    status_badge,
                    title: title.clone(),
                });
            }
        }
    }
    out
}

fn extract_claude_sid_from_args(args: &str) -> Option<String> {
    let tokens: Vec<&str> = args.split_whitespace().collect();
    let parse_candidate = |raw: &str| -> Option<String> {
        let trimmed = raw.trim_matches(|c| c == '"' || c == '\'');
        let stem = if trimmed.ends_with(".jsonl") {
            if trimmed.contains("..") {
                return None;
            }
            Path::new(trimmed)
                .file_name()
                .and_then(|s| s.to_str())?
                .strip_suffix(".jsonl")?
        } else {
            trimmed
        };
        crate::transcript_watch::validate_session_id(stem).then(|| stem.to_string())
    };
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        if tok == "--session-id" {
            if let Some(next) = tokens.get(i + 1) {
                if let Some(sid) = parse_candidate(next) {
                    return Some(sid);
                }
            }
        } else if let Some(val) = tok.strip_prefix("--session-id=") {
            if let Some(sid) = parse_candidate(val) {
                return Some(sid);
            }
        }
        i += 1;
    }
    let mut j = 0;
    while j < tokens.len() {
        let tok = tokens[j];
        if tok == "--resume" {
            if let Some(next) = tokens.get(j + 1) {
                if let Some(sid) = parse_candidate(next) {
                    return Some(sid);
                }
            }
        } else if let Some(val) = tok.strip_prefix("--resume=") {
            if let Some(sid) = parse_candidate(val) {
                return Some(sid);
            }
        }
        j += 1;
    }
    None
}

fn lookup_recent_claude_sid_for_cwd(home: &Path, cwd: &str, now: i64) -> Option<String> {
    if cwd.trim().is_empty() {
        return None;
    }
    let projects_root = home.join(".claude").join("projects");
    let canonical_root = fs::canonicalize(&projects_root).ok()?;
    let encoded_slash = cwd.replace('/', "-");
    let encoded_strict: String = cwd
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect();
    let max_age_ms: i64 = 2 * 60 * 60 * 1000;
    let mut best: Option<(i64, String)> = None;
    for dir_name in [encoded_slash.as_str(), encoded_strict.as_str()] {
        if dir_name.is_empty() || dir_name.contains("..") || dir_name.contains('/') {
            continue;
        }
        let dir_path = canonical_root.join(dir_name);
        let Ok(meta) = dir_path.symlink_metadata() else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir_path) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() || !ft.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else { continue };
            let Some(stem) = name_str.strip_suffix(".jsonl") else {
                continue;
            };
            if !crate::transcript_watch::validate_session_id(stem) {
                continue;
            }
            let Ok(fmeta) = entry.path().symlink_metadata() else {
                continue;
            };
            let Ok(modified) = fmeta.modified() else {
                continue;
            };
            let m_ms = modified
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if now.saturating_sub(m_ms) > max_age_ms {
                continue;
            }
            if best.as_ref().is_none_or(|(t, _)| m_ms > *t) {
                best = Some((m_ms, stem.to_string()));
            }
        }
        if best.is_some() {
            break;
        }
    }
    best.map(|(_, sid)| sid)
}

// A hook or MCP call may identify itself as T3. Only a recent, successful
// local CLI listing can make that exact thread and workspace steerable.
struct T3Snapshot {
    data_dir: PathBuf,
    binary: PathBuf,
    threads: HashMap<String, (String, Instant)>,
}

static T3_SNAPSHOT: std::sync::Mutex<Option<T3Snapshot>> = std::sync::Mutex::new(None);

pub(crate) fn t3_thread_binary(state: &HubState, sid: &str, repo: &str) -> Option<PathBuf> {
    let guard = T3_SNAPSHOT.lock().ok()?;
    let scan = guard.as_ref()?;
    (scan.data_dir == state.data_dir
        && scan
            .threads
            .get(sid)
            .is_some_and(|(rk, observed)| rk == repo && observed.elapsed() <= Duration::from_secs(45)))
    .then(|| scan.binary.clone())
}

/// The CLI lists a single project, defaulting to its working directory.
/// Use T3's local index only for locating recent projects, never as evidence
/// that a thread is live. No messages or credentials are read from the DB.
fn t3_projects(home: &Path, data_dir: &Path) -> Option<Vec<(String, PathBuf)>> {
    use crate::catalog::resolve_home_rel_path;
    let db = ".t3/userdata/statev2.sqlite";
    for suffix in ["-wal", "-shm", "-journal"] {
        resolve_home_rel_path(home, &format!("{db}{suffix}")).ok()?;
    }
    let conn = open_sqlite_readonly(&resolve_home_rel_path(home, db).ok()?)?;
    let mut stmt = conn
        .prepare(
            "SELECT p.project_id, p.workspace_root FROM projection_projects p
         LEFT JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id
            AND t.deleted_at IS NULL AND t.archived_at IS NULL
         WHERE p.deleted_at IS NULL AND p.archived_at IS NULL
         GROUP BY p.project_id ORDER BY MAX(t.updated_at) DESC LIMIT 4",
        )
        .ok()?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .ok()?;
    Some(
        rows.flatten()
            .filter_map(|(id, path)| {
                let root = Path::new(&path);
                if !root.is_absolute() || path.chars().any(char::is_control) {
                    return None;
                }
                Some((id, crate::host_catalog::check_dir(root, home, data_dir)?))
            })
            .collect(),
    )
}

fn parse_t3_threads(
    output: &[u8],
    project: Option<(&str, &Path)>,
    home: &Path,
    data_dir: &Path,
    now: i64,
) -> Option<Vec<ActiveSessionInfo>> {
    let value = serde_json::from_slice::<Value>(output).ok()?;
    let rows = value.as_array().or_else(|| value["threads"].as_array())?;
    Some(
        rows.iter()
            .filter_map(|row| {
                let sid = row["threadId"].as_str().or_else(|| row["id"].as_str())?;
                if !crate::remote_control::is_valid_session_id(sid)
                    || row["readOnly"] == true
                    || row["settled"] == true
                    || row["snoozed"] == true
                    || row["archived"] == true
                    || !row["archivedAt"].is_null()
                    || !row["movedTo"].is_null()
                    || row["relationshipToParent"] == "subagent"
                {
                    return None;
                }
                let status = row["status"].as_str()?;
                let state = match status {
                    "waiting" => "waiting",
                    "running" | "preparing" | "starting" | "queued" | "working" | "active" => {
                        if row["waitingForInput"] == true {
                            "waiting"
                        } else {
                            "working"
                        }
                    }
                    "idle" => "idle",
                    _ => return None,
                };
                let seen = match row.get("updatedAtMs").or_else(|| row.get("updatedAt")) {
                    Some(t) => t
                        .as_i64()
                        .or_else(|| crate::admin::parse_utc_iso_ms(t.as_str()?))?,
                    None if state != "idle" => now,
                    None => return None,
                };
                if now.saturating_sub(seen) > ACTIVE_SESSION_WINDOW_MS || seen > now + 60_000 {
                    return None;
                }
                let root = match project {
                    Some((id, path)) => {
                        if row["projectId"].as_str() != Some(id) {
                            return None;
                        }
                        path.to_path_buf()
                    }
                    None => {
                        // Some CLI versions supply a workspace directly.
                        let cwd = row["cwd"]
                            .as_str()
                            .or_else(|| row["workspaceRoot"].as_str())?;
                        if !Path::new(cwd).is_absolute() || cwd.chars().any(char::is_control) {
                            return None;
                        }
                        crate::host_catalog::check_dir(Path::new(cwd), home, data_dir)?
                    }
                };
                let cwd = root.to_str()?.to_owned();
                let title = row["title"]
                    .as_str()
                    .map(|s| crate::live_control::sanitize_summary(&redact_secrets(s)))
                    .filter(|s| !s.is_empty())
                    .map(|s| clip_chars(&s, 180));
                Some(ActiveSessionInfo {
                    repo_key: cwd.clone(),
                    cwd,
                    runtime: "t3-code".into(),
                    label: runtime_display_label("t3-code"),
                    session_id: Some(sid.to_string()),
                    last_event: "LiveProcess".into(),
                    last_seen_ms: seen.min(now),
                    recent_tools: Vec::new(),
                    last_head_sha: None,
                    terminal: None,
                    session_state: state.into(),
                    last_summary: title,
                    subagent_count: 0,
                    dismissed_at_ms: None,
                })
            })
            .take(64)
            .collect(),
    )
}

fn scan_t3_sessions(state: &HubState) {
    let Some(home) = crate::host_catalog::home_dir() else {
        return;
    };
    let Some(binary) = crate::catalog::t3_binary(&home) else {
        return;
    };
    let projects = t3_projects(&home, &state.data_dir).unwrap_or_default();
    let mut sessions = Vec::new();
    let mut succeeded_repos: HashSet<String> = HashSet::new();
    let mut scan_succeeded_global = false;
    let total_deadline = Instant::now() + Duration::from_millis(4_500);
    let mut list = |project: Option<(&str, &Path)>| {
        let remaining = total_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return;
        }
        let budget = remaining.min(Duration::from_millis(1_450));
        let Some(output) = bounded_command_output(
            Command::new(&binary)
                .args(["thread", "list", "--json"])
                .current_dir(project.map_or(home.as_path(), |(_, path)| path))
                .env("T3CODE_HOME", home.join(".t3"))
                .env("EDITH_NO_WRAP", "1"),
            budget,
            2 * 1024 * 1024,
        ) else {
            return;
        };
        let Some(parsed) = parse_t3_threads(&output, project, &home, &state.data_dir, now_ms())
        else {
            return;
        };
        match project {
            Some((_, path)) => {
                if let Some(rk) = path.to_str() {
                    succeeded_repos.insert(rk.to_owned());
                }
            }
            None => {
                scan_succeeded_global = true;
            }
        }
        sessions.extend(parsed);
    };
    if projects.is_empty() {
        list(None);
    } else {
        for (id, path) in &projects {
            list(Some((id, path)));
        }
    }
    if !scan_succeeded_global && succeeded_repos.is_empty() {
        return;
    }
    let observed_now = Instant::now();
    let mut fresh_threads: HashMap<String, String> = HashMap::new();
    let Ok(mut active) = state.active_sessions.lock() else {
        return;
    };
    for mut info in sessions {
        let Some(sid) = info.session_id.as_deref() else {
            continue;
        };
        let key = active_session_key(&info.repo_key, "t3-code", Some(sid));
        if let Some(previous) = active.get(&key) {
            if previous.last_event == "SessionEnd" && previous.last_seen_ms >= info.last_seen_ms {
                continue;
            }
            info.dismissed_at_ms = previous.dismissed_at_ms.filter(|&t| t >= info.last_seen_ms);
            if previous.session_state == "blocked" {
                info.session_state = "blocked".into();
            }
        }
        // A bare thread ID is all the send command accepts. Fail closed if
        // the listing associates it with multiple workspaces.
        let repo = fresh_threads
            .entry(sid.to_string())
            .or_insert_with(|| info.repo_key.clone());
        if *repo != info.repo_key {
            repo.clear();
            continue;
        }
        active.remove(&active_session_key(&info.repo_key, "t3-code", None));
        active.insert(key, info);
    }
    active.retain(|_, s| {
        if s.runtime != "t3-code" || s.last_event != "LiveProcess" {
            return true;
        }
        // Only prune sessions belonging to projects whose listing succeeded.
        if !scan_succeeded_global && !succeeded_repos.contains(&s.repo_key) {
            return true;
        }
        s.session_id
            .as_ref()
            .is_some_and(|sid| fresh_threads.get(sid) == Some(&s.repo_key))
    });
    if let Ok(mut guard) = T3_SNAPSHOT.lock() {
        let mut merged: HashMap<String, (String, Instant)> = HashMap::new();
        if !scan_succeeded_global
            && let Some(prev) = guard.as_ref()
            && prev.data_dir == state.data_dir
            && prev.binary == binary
        {
            for (sid, (rk, obs)) in &prev.threads {
                if !succeeded_repos.contains(rk)
                    && !rk.is_empty()
                    && obs.elapsed() <= Duration::from_secs(45)
                {
                    merged.insert(sid.clone(), (rk.clone(), *obs));
                }
            }
        }
        for (sid, rk) in fresh_threads {
            if rk.is_empty() {
                merged.remove(&sid);
                continue;
            }
            if let Some((existing_rk, _)) = merged.get(&sid)
                && existing_rk != &rk
            {
                merged.remove(&sid);
                continue;
            }
            merged.insert(sid, (rk, observed_now));
        }
        *guard = Some(T3Snapshot {
            data_dir: state.data_dir.clone(),
            binary,
            threads: merged,
        });
    }
}

pub(crate) fn sync_live_os_sessions_if_due(state: &Arc<HubState>) {
    use std::sync::atomic::{AtomicI64, Ordering};

    struct ScheduleResetGuard {
        next: &'static AtomicI64,
        interval: i64,
    }
    impl Drop for ScheduleResetGuard {
        fn drop(&mut self) {
            self.next.store(now_ms() + self.interval, Ordering::Relaxed);
        }
    }

    // Keep isolated unit tests (`http_port: None`) strictly hermetic.
    if state.http_port.is_none() {
        return;
    }
    static NEXT_OS_SCAN: AtomicI64 = AtomicI64::new(0);
    static NEXT_T3_SCAN: AtomicI64 = AtomicI64::new(0);
    let now = now_ms();
    // Overview and live clients share the previous snapshot while scanning.
    let schedule = |next: &'static AtomicI64, interval: i64, scan: fn(&HubState)| {
        let due = next.load(Ordering::Relaxed);
        if now < due
            || next
                .compare_exchange(due, i64::MAX, Ordering::Relaxed, Ordering::Relaxed)
                .is_err()
        {
            return;
        }
        let state = Arc::clone(state);
        let worker = thread::Builder::new().spawn(move || {
            let _reset = ScheduleResetGuard { next, interval };
            scan(&state);
        });
        if worker.is_err() {
            next.store(now + interval, Ordering::Relaxed);
        }
    };
    if cfg!(target_os = "macos") {
        schedule(&NEXT_OS_SCAN, OS_SCAN_CACHE_TTL_MS, scan_live_os_sessions);
    }
    if now >= NEXT_T3_SCAN.load(Ordering::Relaxed) {
        if crate::host_catalog::home_dir().is_some_and(|home| home.join(".t3").is_dir()) {
            schedule(&NEXT_T3_SCAN, 15_000, scan_t3_sessions);
        } else {
            NEXT_T3_SCAN.store(now + 15_000, Ordering::Relaxed);
        }
    }
}

fn scan_live_os_sessions(state: &HubState) {
    let now = now_ms();
    let probe = |cmd: &mut Command| {
        bounded_command_output(cmd, Duration::from_millis(1_450), 8 * 1024 * 1024)
    };
    let Some(ps_out) = probe(Command::new("/bin/ps").args(["-Ao", "pid=,comm=,args="])) else {
        return;
    };
    let ps_text = String::from_utf8_lossy(&ps_out);
    let antigravity_running = is_antigravity_ide_running(&ps_text);
    let grok_bot_running = is_grok_bot_running(&ps_text);
    let cursor_ide_running = is_cursor_ide_running(&ps_text);
    let windsurf_ide_running = is_windsurf_ide_running(&ps_text);
    let mut pid_to_rt: HashMap<String, &'static str> = HashMap::new();
    let mut pid_to_args: HashMap<String, String> = HashMap::new();
    for line in ps_text.lines() {
        let trimmed = line.trim_start();
        let Some((pid_str, rest)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        if !pid_str.chars().all(|c| c.is_ascii_digit()) {
            continue;
        };
        let rest_trimmed = rest.trim_start();
        let (comm, args) = rest_trimmed
            .split_once(char::is_whitespace)
            .map(|(c, a)| (c, a.trim_start()))
            .unwrap_or((rest_trimmed, rest_trimmed));
        if let Some(rt) = classify_os_agent_process(comm, args) {
            pid_to_rt.insert(pid_str.to_string(), rt);
            pid_to_args.insert(pid_str.to_string(), args.to_string());
        }
    }
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()));
    let agy_cli_db = home.join(".gemini/antigravity-cli/conversation_summaries.db");
    let agy_cli_db_exists = agy_cli_db.is_file();
    if pid_to_rt.is_empty()
        && !antigravity_running
        && !agy_cli_db_exists
        && !grok_bot_running
        && !cursor_ide_running
        && !windsurf_ide_running
    {
        return;
    }

    struct DiscoveredOsSession {
        repo_key: String,
        ws_root: String,
        rt: &'static str,
        sid: Option<String>,
        head_sha: Option<String>,
        seen_ms: i64,
        status_badge: Option<&'static str>,
        os_pid: Option<u32>,
        title: Option<String>,
    }

    let mut discovered: Vec<DiscoveredOsSession> = Vec::new();

    if !pid_to_rt.is_empty() {
        let pid_csv: String = pid_to_rt.keys().cloned().collect::<Vec<_>>().join(",");
        // `lsof` exits 1 whenever any single requested PID exited between `ps` and `lsof`,
        // while still emitting valid records for every surviving PID.
        if let Some(lsof_out) = bounded_command_output_allowing_nonzero(
            Command::new("/usr/sbin/lsof").args(["-a", "-d", "cwd", "-Fn", "-p", &pid_csv]),
            Duration::from_millis(1_450),
            8 * 1024 * 1024,
        ) {
            let lsof_text = String::from_utf8_lossy(&lsof_out);
            let codex_threads = if pid_to_rt.values().any(|r| *r == "codex") {
                lookup_codex_threads_by_cwd(&home)
            } else {
                HashMap::new()
            };

            let mut current_pid: Option<String> = None;
            for line in lsof_text.lines() {
                if let Some(p) = line.strip_prefix('p') {
                    current_pid = Some(p.trim().to_string());
                } else if let Some(dir) = line.strip_prefix('n') {
                    let Some(ref pid) = current_pid else {
                        continue;
                    };
                    let Some(&rt) = pid_to_rt.get(pid) else {
                        continue;
                    };
                    let p = Path::new(dir.trim());
                    if dir.trim() == "/"
                        || dir.contains("/Library/Containers/")
                        || !p.is_dir()
                    {
                        continue;
                    };
                    let git = inspect_git_fast(p);
                    let ws_root = git
                        .as_ref()
                        .map(|g| g.repo_root.clone())
                        .unwrap_or_else(|| dir.trim().to_string());
                    let repo_key = canonical_repo_key(Path::new(&ws_root));
                    let (sid, head_sha) = if rt == "codex" {
                        (
                            codex_threads.get(&repo_key).map(|(tid, _)| tid.clone()),
                            git.as_ref().and_then(|g| g.head_sha.clone()),
                        )
                    } else if rt == "claude-code" {
                        let from_args = pid_to_args
                            .get(pid)
                            .and_then(|a| extract_claude_sid_from_args(a));
                        (from_args, git.as_ref().and_then(|g| g.head_sha.clone()))
                    } else {
                        (None, git.as_ref().and_then(|g| g.head_sha.clone()))
                    };
                    if let Some(ref g) = git {
                        let _ = state.store.record_workspace(
                            &ws_root,
                            g.repo.as_deref(),
                            g.branch.as_deref(),
                        );
                    }
                    discovered.push(DiscoveredOsSession {
                        repo_key,
                        ws_root,
                        rt,
                        sid,
                        head_sha,
                        seen_ms: now,
                        status_badge: None,
                        os_pid: pid.parse::<u32>().ok(),
                        title: None,
                    });
                }
            }
            // Fall back to the most recent active JSONL for a unique unwrapped
            // Claude Code process in a repo when `ps` args lacked `--session-id`/`--resume`.
            let mut claude_counts: HashMap<String, usize> = HashMap::new();
            for item in &discovered {
                if item.rt == "claude-code" {
                    *claude_counts.entry(item.repo_key.clone()).or_insert(0) += 1;
                }
            }
            for item in &mut discovered {
                if item.rt == "claude-code"
                    && item.sid.is_none()
                    && claude_counts.get(&item.repo_key).copied().unwrap_or(0) == 1
                {
                    item.sid = lookup_recent_claude_sid_for_cwd(&home, &item.ws_root, now);
                }
            }
        }
    }

    if antigravity_running || agy_cli_db_exists {
        let agy_db = home.join(".gemini/antigravity/conversation_summaries.db");
        let mut agy_dbs: Vec<&Path> = Vec::new();
        if agy_cli_db_exists {
            agy_dbs.push(&agy_cli_db);
        }
        if antigravity_running && agy_db.is_file() {
            agy_dbs.push(&agy_db);
        }
        if !agy_dbs.is_empty() {
            prune_antigravity_sessions_against_dbs(state, &agy_dbs, now);
        }
        let mut seen_agy_ids: HashSet<String> = HashSet::new();
        for db in agy_dbs {
            for sess in lookup_antigravity_sessions_in_db(db, now) {
                if !seen_agy_ids.insert(sess.conversation_id.clone()) {
                    continue;
                }
                let p = Path::new(&sess.workspace_path);
                let git = inspect_git_fast(p);
                let ws_root = git
                    .as_ref()
                    .map(|g| g.repo_root.clone())
                    .unwrap_or_else(|| sess.workspace_path.clone());
                let repo_key = canonical_repo_key(Path::new(&ws_root));
                let head_sha = git.as_ref().and_then(|g| g.head_sha.clone());
                if let Some(ref g) = git {
                    let _ = state.store.record_workspace(
                        &ws_root,
                        g.repo.as_deref(),
                        g.branch.as_deref(),
                    );
                }
                discovered.push(DiscoveredOsSession {
                    repo_key,
                    ws_root,
                    rt: "antigravity",
                    sid: Some(sess.conversation_id),
                    head_sha,
                    seen_ms: sess.seen_ms,
                    status_badge: sess.status_badge,
                    os_pid: None,
                    title: sess.title,
                });
            }
        }
    }

    if grok_bot_running {
        for sess in lookup_grok_bot_live_sessions(&home, now) {
            let p = Path::new(&sess.workspace_path);
            let is_real_dir = p.is_dir();
            let git = if is_real_dir { inspect_git_fast(p) } else { None };
            let ws_root = git
                .as_ref()
                .map(|g| g.repo_root.clone())
                .unwrap_or_else(|| sess.workspace_path.clone());
            let repo_key = if is_real_dir {
                canonical_repo_key(Path::new(&ws_root))
            } else {
                format!("grok-bot::{}", sess.conversation_id)
            };
            let head_sha = git.as_ref().and_then(|g| g.head_sha.clone());
            if let Some(ref g) = git {
                let _ = state.store.record_workspace(
                    &ws_root,
                    g.repo.as_deref(),
                    g.branch.as_deref(),
                );
            }
            discovered.push(DiscoveredOsSession {
                repo_key,
                ws_root,
                rt: "grok-bot",
                sid: Some(sess.conversation_id),
                head_sha,
                seen_ms: sess.seen_ms,
                status_badge: sess.status_badge,
                os_pid: None,
                title: sess.title,
            });
        }
    }

    for (ide_running, app_dir, rt_id) in [
        (cursor_ide_running, "Cursor", "cursor"),
        (windsurf_ide_running, "Windsurf", "windsurf"),
    ] {
        if ide_running {
            for (ws_path, seen_ms) in lookup_vscode_family_active_workspaces(&home, app_dir, now) {
                let p = Path::new(&ws_path);
                let git = inspect_git_fast(p);
                let ws_root = git
                    .as_ref()
                    .map(|g| g.repo_root.clone())
                    .unwrap_or(ws_path);
                let repo_key = canonical_repo_key(Path::new(&ws_root));
                let head_sha = git.as_ref().and_then(|g| g.head_sha.clone());
                if let Some(ref g) = git {
                    let _ = state.store.record_workspace(
                        &ws_root,
                        g.repo.as_deref(),
                        g.branch.as_deref(),
                    );
                }
                discovered.push(DiscoveredOsSession {
                    repo_key,
                    ws_root,
                    rt: rt_id,
                    sid: None,
                    head_sha,
                    seen_ms,
                    status_badge: None,
                    os_pid: None,
                    title: None,
                });
            }
        }
    }

    // Lazily build ppid/tty/comm table only if any CLI candidate actually needs terminal recovery.
    let mut cached_proc_table: Option<(HashMap<u32, (u32, String)>, HashMap<u32, String>)> = None;
    let resolve_cli_terminal = |pid: u32,
                                cache: &mut Option<(
                                    HashMap<u32, (u32, String)>,
                                    HashMap<u32, String>,
                                )>|
     -> Option<TerminalFocusContext> {
        if cache.is_none() {
            let mut proc_table: HashMap<u32, (u32, String)> = HashMap::new();
            let mut pid_tty: HashMap<u32, String> = HashMap::new();
            if let Some(out) = probe(Command::new("/bin/ps").args(["-Ao", "pid=,ppid=,tty=,comm="])) {
                for line in String::from_utf8_lossy(&out).lines() {
                    if let Some((p, ppid, tty_opt, comm)) =
                        engram_core::host_app::parse_ps_pid_ppid_tty_comm(line)
                    {
                        proc_table.insert(p, (ppid, comm));
                        if let Some(tty) = tty_opt {
                            pid_tty.insert(p, tty);
                        }
                    }
                }
            }
            *cache = Some((proc_table, pid_tty));
        }
        let (proc_table, pid_tty) = cache.as_ref()?;
        let tty = pid_tty.get(&pid).cloned().unwrap_or_default();
        let mut host_app =
            engram_core::host_app::resolve_host_app_in_process_table(proc_table, pid);
        let mut ctx = if let Some(env_out) =
            probe(Command::new("/bin/ps").args(["eww", "-p", &pid.to_string()]))
        {
            parse_ps_env_terminal(&String::from_utf8_lossy(&env_out), tty, host_app.clone())
        } else {
            TerminalFocusContext {
                host_app_path: host_app.as_ref().map(|h| h.app_path.clone()),
                host_app_name: host_app.as_ref().map(|h| h.app_name.clone()),
                host_pid: host_app.as_ref().map(|h| h.host_pid),
                tty: (!tty.is_empty()).then_some(tty),
                ..Default::default()
            }
        };
        if ctx.tty.as_deref().map(str::is_empty).unwrap_or(false) {
            ctx.tty = None;
        }
        if ctx.host_app_path.is_none() {
            if let Some(ref pane) = ctx.tmux_pane {
                host_app = engram_core::host_app::discover_host_app_for_tmux_pane(pane);
                if let Some(ref h) = host_app {
                    ctx.host_app_path = Some(h.app_path.clone());
                    ctx.host_app_name = Some(h.app_name.clone());
                    ctx.host_pid = Some(h.host_pid);
                    if ctx.term_program.is_none() {
                        ctx.term_program = Some(h.app_name.clone());
                    }
                }
            }
        }
        if ctx.host_app_path.is_some()
            || ctx.term_program.is_some()
            || ctx.focus_url.is_some()
            || ctx.tty.is_some()
        {
            Some(ctx)
        } else {
            None
        }
    };

    let mut pending_terminals = Vec::new();
    if let Ok(mut guard) = state.active_sessions.lock() {
        for item in discovered {
            let repo_key = item.repo_key;
            let ws_root = item.ws_root;
            let rt = item.rt;
            let sid = item.sid;
            let head_sha = item.head_sha;
            let seen_ms = item.seen_ms;
            let status_badge = item.status_badge;
            let os_pid = item.os_pid;
            let title = item.title;

            let clean_sid = sid.as_deref().map(str::trim).filter(|s| !s.is_empty());
            if clean_sid.is_none() {
                let mut refreshed_existing = false;
                let mut needs_term_idx: Option<String> = None;
                for (k, entry) in guard.iter_mut() {
                    if entry.repo_key == repo_key
                        && entry.runtime == rt
                        && entry.last_event != "SessionEnd"
                    {
                        if entry.dismissed_at_ms.is_some_and(|d| seen_ms > d) {
                            entry.dismissed_at_ms = None;
                        }
                        entry.last_seen_ms = entry.last_seen_ms.max(seen_ms);
                        refreshed_existing = true;
                        if entry.terminal.is_none() && os_pid.is_some() && needs_term_idx.is_none() {
                            needs_term_idx = Some(k.clone());
                        }
                    }
                }
                if refreshed_existing {
                    if let (Some(k), Some(pid)) = (needs_term_idx, os_pid) {
                        pending_terminals.push((k, pid));
                    }
                    continue;
                }
            } else {
                let fallback_key = format!("{repo_key}::{rt}");
                let fallback_term = if guard
                    .get(&fallback_key)
                    .map(|e| e.session_id.is_none())
                    .unwrap_or(false)
                {
                    guard.remove(&fallback_key).and_then(|e| e.terminal)
                } else {
                    None
                };
                if let Some(ft) = fallback_term {
                    let sk = active_session_key(&repo_key, rt, clean_sid);
                    if let Some(existing) = guard.get_mut(&sk) {
                        if existing.terminal.is_none() {
                            existing.terminal = Some(ft);
                        }
                    }
                }
            }
            let session_key = active_session_key(&repo_key, rt, clean_sid);
            let label = runtime_display_label(rt);
            let claude_stale_idle = rt == "claude-code"
                && clean_sid.is_some_and(|s| {
                    crate::transcript_watch::discover_claude_transcript(&home, &ws_root, s)
                        .and_then(|p| fs::metadata(p).ok())
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| now.saturating_sub(d.as_millis() as i64) >= 10_000)
                        .unwrap_or(false)
                });
            let initial_state = match status_badge {
                Some("Waiting") => "waiting".to_string(),
                _ if claude_stale_idle => "idle".to_string(),
                _ => "working".to_string(),
            };
            let entry = guard.entry(session_key.clone()).or_insert_with(|| ActiveSessionInfo {
                repo_key,
                cwd: ws_root.clone(),
                runtime: rt.to_string(),
                label,
                session_id: sid.clone(),
                last_event: "LiveProcess".to_string(),
                last_seen_ms: seen_ms,
                recent_tools: Vec::new(),
                last_head_sha: head_sha.clone(),
                terminal: None,
                session_state: initial_state,
                last_summary: title.clone(),
                subagent_count: 0,
                dismissed_at_ms: None,
            });
            entry.cwd = ws_root;
            if sid.is_some() && (entry.session_id.is_none() || matches!(rt, "antigravity" | "grok-bot")) {
                entry.session_id = sid;
            }
            if entry.last_head_sha.is_none() && head_sha.is_some() {
                entry.last_head_sha = head_sha;
            }
            if entry.last_event == "SessionEnd" {
                entry.last_event = "LiveProcess".to_string();
                entry.session_state = if claude_stale_idle {
                    "idle".to_string()
                } else {
                    "working".to_string()
                };
                entry.last_summary = title.clone();
            } else if claude_stale_idle
                && entry.last_event == "LiveProcess"
                && entry.session_state == "working"
            {
                entry.session_state = "idle".to_string();
            }
            if let Some(ref conv_title) = title {
                let needs_summary = entry
                    .last_summary
                    .as_deref()
                    .map(|s| s.trim().is_empty() || crate::live_control::is_internal_hook_event_name(s))
                    .unwrap_or(true);
                if needs_summary {
                    entry.last_summary = Some(conv_title.clone());
                }
            }
            if matches!(rt, "antigravity" | "grok-bot") {
                entry
                    .recent_tools
                    .retain(|t| !matches!(t.as_str(), "Running" | "Waiting" | "Working"));
                if let Some(badge) = status_badge {
                    if entry.recent_tools.is_empty() {
                        entry.recent_tools.push(badge.to_string());
                    }
                    if matches!(rt, "antigravity" | "grok-bot") && entry.session_state != "blocked" {
                        if badge == "Waiting" {
                            entry.session_state = "waiting".to_string();
                        } else if matches!(badge, "Running" | "Working") {
                            entry.session_state = "working".to_string();
                            entry.last_summary = title.clone();
                        }
                    }
                }
            }
            if entry.terminal.is_none() {
                if let Some(pid) = os_pid {
                    pending_terminals.push((session_key, pid));
                }
            }
            if entry.dismissed_at_ms.is_some_and(|d| seen_ms > d) {
                entry.dismissed_at_ms = None;
            }
            entry.last_seen_ms = entry.last_seen_ms.max(seen_ms);
        }
    }
    // ps and tmux can stall. Never hold the overview's session lock across them.
    for (key, pid) in pending_terminals {
        if let Some(terminal) = resolve_cli_terminal(pid, &mut cached_proc_table)
            && let Ok(mut guard) = state.active_sessions.lock()
            && let Some(entry) = guard.get_mut(&key)
            && entry.terminal.is_none()
            && entry.last_event != "SessionEnd"
        {
            entry.terminal = Some(terminal);
        }
    }
}

fn session_state_priority(state: &str) -> u8 {
    match state {
        "blocked" => 0,
        "waiting" => 1,
        _ => 2,
    }
}

pub fn list_active_sessions_json(state: &HubState) -> Vec<Value> {
    let now = now_ms();

    // Lock pending_permissions first (never nesting active_sessions inside it) to reflect blocked sessions accurately.
    let pending_tickets: Vec<(String, String, Option<String>, String)> = state
        .pending_permissions
        .lock()
        .map(|guard| {
            guard
                .values()
                .filter(|t| t.status == "pending")
                .map(|t| {
                    (
                        t.runtime.clone(),
                        t.session_id.clone(),
                        t.repo_key.clone(),
                        t.summary.clone(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();

    let mut list: Vec<ActiveSessionInfo> = {
        let Ok(guard) = state.active_sessions.lock() else {
            return Vec::new();
        };
        guard
            .values()
            .filter(|s| {
                now.saturating_sub(s.last_seen_ms) <= ACTIVE_SESSION_WINDOW_MS
                    && s.last_event != "SessionEnd"
                    && !s.dismissed_at_ms.is_some_and(|d| s.last_seen_ms <= d)
            })
            .cloned()
            .collect()
    };

    if !pending_tickets.is_empty() {
        let mut counts_by_repo_rt: HashMap<(String, String), usize> = HashMap::new();
        for s in &list {
            *counts_by_repo_rt
                .entry((s.repo_key.clone(), s.runtime.clone()))
                .or_insert(0) += 1;
        }
        for s in &mut list {
            let sibling_count = counts_by_repo_rt
                .get(&(s.repo_key.clone(), s.runtime.clone()))
                .copied()
                .unwrap_or(1);
            if let Some((_, _, _, summary)) = pending_tickets.iter().find(|(rt, sid, rk, _)| {
                if rt != &s.runtime {
                    return false;
                }
                if let Some(ref s_sid) = s.session_id {
                    if sid == s_sid {
                        return true;
                    }
                    return (sid == "local-session" || sid.is_empty())
                        && rk.as_deref() == Some(s.repo_key.as_str())
                        && sibling_count == 1;
                }
                rk.as_deref() == Some(s.repo_key.as_str())
            }) {
                s.session_state = "blocked".to_string();
                if s.last_summary
                    .as_deref()
                    .map(str::trim)
                    .map(str::is_empty)
                    .unwrap_or(true)
                {
                    let clean = redact_secrets(summary)
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    if !clean.is_empty() {
                        s.last_summary = Some(clip_chars(&clean, 180));
                    }
                }
            }
        }
    }

    list.sort_by(|a, b| {
        session_state_priority(&a.session_state)
            .cmp(&session_state_priority(&b.session_state))
            .then_with(|| b.last_seen_ms.cmp(&a.last_seen_ms))
            .then_with(|| a.runtime.cmp(&b.runtime))
            .then_with(|| a.repo_key.cmp(&b.repo_key))
    });

    // Expire plain (non-question) waiting summaries sooner so finished runs clear out automatically.
    list.retain(|s| {
        if s.session_state != "waiting" {
            return true;
        }
        let is_question = s
            .last_summary
            .as_deref()
            .is_some_and(|sum| sum.contains('?'));
        if is_question {
            return true;
        }
        now.saturating_sub(s.last_seen_ms) <= WAITING_SUMMARY_WINDOW_MS
    });

    // Deduplicate redundant waiting cards within the same (repo_key, runtime) while preserving
    // parallel sessions running in distinct terminals (e.g. Warp + Ghostty).
    let mut kept: Vec<ActiveSessionInfo> = Vec::with_capacity(list.len());
    for entry in list {
        if entry.session_state == "waiting" {
            let entry_tty = entry
                .terminal
                .as_ref()
                .and_then(|t| t.tty.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let entry_url = entry
                .terminal
                .as_ref()
                .and_then(|t| t.focus_url.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let entry_norm_summary = entry
                .last_summary
                .as_deref()
                .map(|s| {
                    s.split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .to_ascii_lowercase()
                })
                .unwrap_or_default();

            let duplicate = kept.iter().any(|existing| {
                if existing.repo_key != entry.repo_key || existing.runtime != entry.runtime {
                    return false;
                }
                if existing.session_state != "waiting" {
                    let same_tty = entry_tty.is_some()
                        && existing
                            .terminal
                            .as_ref()
                            .and_then(|t| t.tty.as_deref())
                            .map(str::trim)
                            == entry_tty;
                    let same_url = entry_url.is_some()
                        && existing
                            .terminal
                            .as_ref()
                            .and_then(|t| t.focus_url.as_deref())
                            .map(str::trim)
                            == entry_url;
                    return same_tty || same_url;
                }
                if entry_norm_summary.is_empty() {
                    return true;
                }
                let existing_norm_summary = existing
                    .last_summary
                    .as_deref()
                    .map(|s| {
                        s.split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .to_ascii_lowercase()
                    })
                    .unwrap_or_default();
                existing_norm_summary == entry_norm_summary
            });
            if duplicate {
                continue;
            }
        }
        kept.push(entry);
    }

    kept.into_iter().map(|s| json!(s)).collect()
}

pub fn list_pending_drains_json(state: &HubState) -> Vec<Value> {
    let now = now_ms();
    let Ok(guard) = state.pending_drains.lock() else {
        return Vec::new();
    };
    let mut items: Vec<Value> = guard
        .values()
        .filter(|d| {
            d.status == "waiting_for_checkpoint"
                || d.status == "launching"
                || d.completed_at_ms
                    .map(|t| now.saturating_sub(t) <= DRAIN_RETENTION_MS)
                    .unwrap_or(true)
        })
        .map(|d| {
            let remaining_secs = ((d.expires_at_ms - now).max(0) + 999) / 1000;
            json!({
                "id": d.id,
                "repoKey": d.repo_key,
                "cwd": d.cwd,
                "sourceRuntime": d.source_runtime,
                "sourceLabel": d.source_label,
                "targetHarness": d.target_harness,
                "targetLabel": d.target_label,
                "status": d.status,
                "promptInjected": d.prompt_injected,
                "remainingSecs": remaining_secs,
                "capturedTaskId": d.captured_task_id,
                "resultMessage": d.result_message,
                "resultPrompt": d.result_prompt,
            })
        })
        .collect();
    items.sort_by(|a, b| {
        a.get("id")
            .and_then(Value::as_str)
            .cmp(&b.get("id").and_then(Value::as_str))
    });
    items
}

pub fn on_checkpoint_saved(
    state: &HubState,
    arc_self: Option<&Arc<HubState>>,
    harness: Option<&str>,
    task_id: Option<&str>,
    args: &Value,
) {
    let now = now_ms();
    let norm_harness = harness.map(normalize_runtime_id);
    let arg_repo = args.get("repo").and_then(Value::as_str).map(|s| s.to_ascii_lowercase());

    let matched_id: Option<String> = {
        let Ok(mut guard) = state.pending_drains.lock() else {
            return;
        };
        let active_keys: Vec<String> = guard
            .iter()
            .filter(|(_, d)| d.status == "waiting_for_checkpoint" && d.expires_at_ms > now)
            .map(|(k, _)| k.clone())
            .collect();
        if active_keys.is_empty() {
            return;
        }
        let chosen_key = active_keys.iter().find(|k| {
            let d = &guard[*k];
            let rt_ok = norm_harness
                .as_deref()
                .map(|h| h == d.source_runtime)
                .unwrap_or(false);
            let repo_ok = arg_repo
                .as_deref()
                .and_then(|r| r.rsplit('/').next())
                .map(|tail| d.repo_key.to_ascii_lowercase().ends_with(&format!("/{tail}")))
                .unwrap_or(false);
            rt_ok || repo_ok
        }).cloned().or_else(|| {
            if active_keys.len() == 1 {
                Some(active_keys[0].clone())
            } else {
                None
            }
        });

        if let Some(ref key) = chosen_key {
            if let Some(d) = guard.get_mut(key) {
                d.status = "launching".to_string();
                if let Some(tid) = task_id {
                    d.captured_task_id = Some(tid.to_string());
                }
            }
        }
        chosen_key
    };

    if let (Some(drain_id), Some(arc)) = (matched_id, arc_self) {
        let state_cloned = Arc::clone(arc);
        let tid_owned = task_id.map(str::to_string);
        thread::spawn(move || {
            complete_drain_launch(state_cloned, drain_id, tid_owned);
        });
    }
}

pub fn complete_drain_launch(
    state: Arc<HubState>,
    drain_id: String,
    captured_task_id: Option<String>,
) {
    let launch_body: Option<Value> = {
        let Ok(guard) = state.pending_drains.lock() else {
            return;
        };
        guard.get(&drain_id).map(|d| {
            let mut body = d.launch_body.clone();
            if let Some(ref tid) = captured_task_id.as_ref().or(d.captured_task_id.as_ref()) {
                if let Some(obj) = body.as_object_mut() {
                    if obj.get("taskId").and_then(Value::as_str).unwrap_or("").is_empty() {
                        obj.insert("taskId".into(), json!(tid));
                    }
                }
            }
            body
        })
    };
    let Some(body) = launch_body else {
        return;
    };

    let (code, resp) = execute_handoff_launch_immediate(&state, &body);
    let now = now_ms();
    if let Ok(mut guard) = state.pending_drains.lock() {
        if let Some(d) = guard.get_mut(&drain_id) {
            if d.status == "cancelled" {
                return;
            }
            d.completed_at_ms = Some(now);
            if code < 300 {
                d.status = "launched".to_string();
                d.result_message = resp.get("message").and_then(Value::as_str).map(str::to_string);
                d.result_prompt = resp.get("prompt").and_then(Value::as_str).map(str::to_string);
            } else {
                d.status = "failed".to_string();
                d.result_message = resp.get("error").and_then(Value::as_str).map(str::to_string);
            }
        }
    }
}

pub fn sweep_expired_drains(state: &Arc<HubState>) {
    let now = now_ms();
    let mut expired_ids: Vec<(String, Option<String>)> = Vec::new();
    if let Ok(mut guard) = state.pending_drains.lock() {
        for (id, d) in guard.iter_mut() {
            if d.status == "waiting_for_checkpoint" && now >= d.expires_at_ms {
                d.status = "launching".to_string();
                expired_ids.push((id.clone(), d.captured_task_id.clone()));
            }
        }
        guard.retain(|_, d| {
            d.status == "waiting_for_checkpoint"
                || d.status == "launching"
                || d.completed_at_ms
                    .map(|t| now.saturating_sub(t) <= DRAIN_RETENTION_MS)
                    .unwrap_or(true)
        });
    }

    for (drain_id, tid) in expired_ids {
        let st = Arc::clone(state);
        thread::spawn(move || {
            complete_drain_launch(st, drain_id, tid);
        });
    }
}

pub fn handle_drain_force(state: &Arc<HubState>, body: &Value) -> (u16, Value) {
    let Some(drain_id) = body.get("drainId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return (400, json!({ "error": "drainId is required" }));
    };

    let launch_body: Option<Value> = {
        let Ok(mut guard) = state.pending_drains.lock() else {
            return (500, json!({ "error": "drain lock error" }));
        };
        let Some(d) = guard.get_mut(drain_id) else {
            return (404, json!({ "error": "Pending handoff not found" }));
        };
        if d.status == "cancelled" {
            return (409, json!({ "error": "Handoff was cancelled" }));
        }
        d.status = "launching".to_string();
        let mut lb = d.launch_body.clone();
        if let Some(ref tid) = d.captured_task_id {
            if let Some(obj) = lb.as_object_mut() {
                if obj.get("taskId").and_then(Value::as_str).unwrap_or("").is_empty() {
                    obj.insert("taskId".into(), json!(tid));
                }
            }
        }
        Some(lb)
    };
    let Some(lb) = launch_body else {
        return (404, json!({ "error": "Pending handoff not found" }));
    };

    let (code, resp) = execute_handoff_launch_immediate(state, &lb);
    let now = now_ms();
    if let Ok(mut guard) = state.pending_drains.lock() {
        if let Some(d) = guard.get_mut(drain_id) {
            d.completed_at_ms = Some(now);
            if code < 300 {
                d.status = "launched".to_string();
                d.result_message = resp.get("message").and_then(Value::as_str).map(str::to_string);
                d.result_prompt = resp.get("prompt").and_then(Value::as_str).map(str::to_string);
            } else {
                d.status = "failed".to_string();
                d.result_message = resp.get("error").and_then(Value::as_str).map(str::to_string);
            }
        }
    }
    (code, resp)
}

pub fn handle_drain_cancel(state: &HubState, body: &Value) -> (u16, Value) {
    let Some(drain_id) = body.get("drainId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return (400, json!({ "error": "drainId is required" }));
    };
    let Ok(mut guard) = state.pending_drains.lock() else {
        return (500, json!({ "error": "drain lock error" }));
    };
    let Some(d) = guard.get_mut(drain_id) else {
        return (404, json!({ "error": "Pending handoff not found" }));
    };
    d.status = "cancelled".to_string();
    d.completed_at_ms = Some(now_ms());
    (
        200,
        json!({
            "ok": true,
            "cancelled": true,
            "message": "Graceful handoff cancelled",
        }),
    )
}

fn resolve_handoff_cwd(state: &HubState, body: &Value, home: &Path) -> PathBuf {
    let project_in = body
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let workspaces = discover_workspaces(home, &state.store);
    let requested_cwd = body
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());
    requested_cwd
        .or_else(|| suggest_cwd_for_task(None, project_in, &workspaces).map(PathBuf::from))
        .unwrap_or_else(|| home.to_path_buf())
}

pub fn handle_handoff_launch(state: &Arc<HubState>, body: &Value) -> (u16, Value) {
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()));
    let dry_run = body.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
    let force_immediate = body
        .get("forceImmediate")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let drain_active = body
        .get("drainActive")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let target_harness = body
        .get("targetHarness")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let target_label = body
        .get("targetLabel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let cwd = resolve_handoff_cwd(state, body, &home);
    if !dry_run && !force_immediate && drain_active {
        if let Some(source) = find_active_source_for_cwd(state, &cwd, target_harness.as_deref()) {
            let now = now_ms();
            let drain_id = format!("drn_{}_{}", now, std::process::id());
            let display_target = target_label
                .or(target_harness.as_deref())
                .unwrap_or("next agent")
                .to_string();
            let msg = format!(
                "Asking {} to save checkpoint before launching {}…",
                source.label, display_target
            );
            let drain = PendingHandoffDrain {
                id: drain_id.clone(),
                repo_key: source.repo_key.clone(),
                cwd: cwd.to_string_lossy().to_string(),
                source_runtime: source.runtime.clone(),
                source_label: source.label.clone(),
                target_harness: target_harness.clone(),
                target_label: display_target.clone(),
                launch_body: body.clone(),
                status: "waiting_for_checkpoint".to_string(),
                prompt_injected: false,
                stop_hook_used: false,
                mcp_notice_injected: false,
                created_at_ms: now,
                expires_at_ms: now + DRAIN_TIMEOUT_MS,
                completed_at_ms: None,
                captured_task_id: body
                    .get("taskId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                result_message: None,
                result_prompt: None,
            };
            if let Ok(mut guard) = state.pending_drains.lock() {
                guard.insert(drain_id.clone(), drain);
            }
            return (
                200,
                json!({
                    "ok": true,
                    "status": "draining",
                    "drainId": drain_id,
                    "sourceRuntime": source.runtime,
                    "sourceLabel": source.label,
                    "targetLabel": display_target,
                    "expiresInSecs": DRAIN_TIMEOUT_MS / 1000,
                    "title": body.get("title").and_then(Value::as_str).unwrap_or("Graceful handoff"),
                    "prompt": "",
                    "cwd": cwd.to_string_lossy(),
                    "displayCwd": compact_home_display(&cwd),
                    "launchMethod": "draining",
                    "promptAutoInjected": false,
                    "copiedToClipboard": false,
                    "launchedApp": Value::Null,
                    "message": msg,
                }),
            );
        }
    }

    execute_handoff_launch_immediate(state, body)
}

pub fn execute_handoff_launch_immediate(state: &HubState, body: &Value) -> (u16, Value) {
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()));
    let dry_run = body.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
    let grant_sphere = body
        .get("grantSphere")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let task_id_in = body
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let canvas_id_in = body
        .get("canvasId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title_in = body
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let objective_in = body
        .get("objective")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let next_in = body
        .get("next")
        .or_else(|| body.get("note"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project_in = body
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sphere_in = body
        .get("sphere")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let target_harness = body
        .get("targetHarness")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let target_label = body
        .get("targetLabel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let connection_id = body
        .get("connectionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let terminal_in = body
        .get("terminal")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let cwd = resolve_handoff_cwd(state, body, &home);

    let git = inspect_git_fast(&cwd);
    let effective_repo = git.as_ref().and_then(|g| g.repo.clone());
    let effective_branch = git.as_ref().and_then(|g| g.branch.clone());
    let active_for_repo = {
        let repo_key = git
            .as_ref()
            .map(|g| canonical_repo_key(Path::new(&g.repo_root)))
            .unwrap_or_else(|| canonical_repo_key(&cwd));
        state
            .active_sessions
            .lock()
            .ok()
            .and_then(|g| {
                g.values()
                    .filter(|s| s.repo_key == repo_key)
                    .max_by_key(|s| s.last_seen_ms)
                    .cloned()
            })
    };
    let snapshot = capture_local_repo_snapshot(&cwd, active_for_repo.as_ref());
    if cwd != home {
        let _ = state.store.record_workspace(
            &cwd.to_string_lossy(),
            effective_repo.as_deref(),
            effective_branch.as_deref(),
        );
    }

    let derived_project = project_in.map(str::to_string).or_else(|| {
        effective_repo
            .as_deref()
            .and_then(|r| r.rsplit('/').next())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                if cwd != home {
                    cwd.file_name()
                        .and_then(|s| s.to_str())
                        .map(str::to_string)
                } else {
                    None
                }
            })
    });
    let resolved_sphere = sphere_in.clone().unwrap_or_else(|| "work".to_string());

    let cred = state.credentials.load().ok().flatten();
    if grant_sphere {
        if let (Some(c), Some(cid)) = (cred.as_ref(), connection_id) {
            if let Some(ref session) = c.companion_session {
                let mut current_spheres: Vec<String> = Vec::new();
                let mut current_mode = "read_write".to_string();
                if let Ok(r) = console_request(
                    &c.host,
                    session,
                    c.workspace_id,
                    "GET",
                    "/api/interop/connections",
                    None,
                ) {
                    if let Some(arr) = r.body.get("connections").and_then(Value::as_array) {
                        if let Some(found) = arr
                            .iter()
                            .find(|item| item.get("connectionId").and_then(Value::as_str) == Some(cid))
                        {
                            current_mode = found
                                .get("accessMode")
                                .and_then(Value::as_str)
                                .unwrap_or("read_write")
                                .to_string();
                            current_spheres = found
                                .get("spheres")
                                .and_then(Value::as_array)
                                .map(|sp| {
                                    sp.iter()
                                        .filter_map(Value::as_str)
                                        .map(str::to_string)
                                        .collect()
                                })
                                .unwrap_or_default();
                        }
                    }
                }
                if !spheres_allow(&current_spheres, &resolved_sphere) {
                    let mut next_spheres: Vec<String> = current_spheres
                        .into_iter()
                        .filter(|s| s != "all")
                        .collect();
                    next_spheres.push(resolved_sphere.clone());
                    let encoded = encode_uri_component(cid);
                    let _ = console_request(
                        &c.host,
                        session,
                        c.workspace_id,
                        "PATCH",
                        &format!("/api/interop/connections/{encoded}/scopes"),
                        Some(&json!({
                            "accessMode": current_mode,
                            "spheres": next_spheres,
                        })),
                    );
                }
            }
        }
    }

    let req_id = format!("req_hd_{}", now_ms());
    let mut final_task_id = task_id_in.map(str::to_string);
    let mut final_canvas_id = canvas_id_in.map(str::to_string);
    let mut final_title = title_in
        .or(objective_in)
        .unwrap_or("Delegated task")
        .to_string();
    let mut final_prompt: Option<String> = None;

    if let Some(ref c) = cred {
        if let Some(ref session) = c.companion_session {
            let mut delegate_body = json!({
                "requestId": req_id,
                "sphere": resolved_sphere,
            });
            if let Some(obj) = delegate_body.as_object_mut() {
                if let Some(tid) = task_id_in {
                    obj.insert("taskId".into(), json!(tid));
                }
                if let Some(cid) = canvas_id_in {
                    obj.insert("canvasId".into(), json!(cid));
                }
                if let Some(t) = title_in {
                    obj.insert("title".into(), json!(t));
                }
                if let Some(o) = objective_in {
                    obj.insert("objective".into(), json!(o));
                }
                if let Some(n) = next_in {
                    obj.insert("next".into(), json!(n));
                }
                if let Some(ref p) = derived_project {
                    obj.insert("project".into(), json!(p));
                }
                if let Some(ref r) = effective_repo {
                    obj.insert("repo".into(), json!(r));
                }
                if let Some(ref b) = effective_branch {
                    obj.insert("branch".into(), json!(b));
                }
                if let Some(ref th) = target_harness {
                    obj.insert("targetHarness".into(), json!(th));
                }
                if let Some(tl) = target_label {
                    obj.insert("targetLabel".into(), json!(tl));
                }
                if let Some(ref obs) = snapshot.summary {
                    obj.insert("observedSnapshot".into(), json!(obs));
                }
                if !snapshot.refs.is_empty() {
                    obj.insert("observedRefs".into(), json!(snapshot.refs));
                }
            }

            if let Ok(resp) = console_request(
                &c.host,
                session,
                c.workspace_id,
                "POST",
                "/api/tasks/delegate",
                Some(&delegate_body),
            ) {
                if resp.status < 300 {
                    if let Some(tid) = resp.body.get("taskId").and_then(Value::as_str) {
                        final_task_id = Some(tid.to_string());
                    }
                    if let Some(cid) = resp.body.get("canvasId").and_then(Value::as_str) {
                        final_canvas_id = Some(cid.to_string());
                    }
                    if let Some(t) = resp.body.get("title").and_then(Value::as_str) {
                        final_title = t.to_string();
                    }
                    if let Some(p) = resp
                        .body
                        .get("pickUp")
                        .and_then(|pu| pu.get("prompt"))
                        .and_then(Value::as_str)
                    {
                        final_prompt = Some(p.to_string());
                    }
                } else if resp.status != 404 {
                    let msg = resp
                        .body
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Could not record task handoff");
                    return (resp.status, json!({ "error": msg }));
                }
            }
        }

        // Fallback via MCP token if /api/tasks/delegate is unavailable or no companion session.
        if final_prompt.is_none() && c.token_for_harness(target_harness.as_deref()).is_some() {
            if let (Some(tid), None) = (task_id_in, objective_in) {
                let _ = &tid;
            }
            if task_id_in.is_none() {
                let obj_text = objective_in.or(title_in).unwrap_or("Continue delegated task");
                let cp_args = json!({
                    "requestId": req_id,
                    "title": clean_task_title(title_in.unwrap_or(obj_text)),
                    "project": derived_project,
                    "trigger": "handoff",
                    "harness": target_harness.clone().unwrap_or_else(|| "engram-menubar".to_string()),
                    "repo": effective_repo,
                    "branch": effective_branch,
                    "sphere": resolved_sphere,
                    "record": {
                        "objective": obj_text,
                        "next": next_in.unwrap_or("Load this task with resume_task, recheck the repo and tests, then keep going from its next step."),
                    }
                });
                if let Ok(res) = call_cloud_tool(c, "checkpoint_task", cp_args) {
                    if let Some(parsed) = parse_mcp_json_text(&res) {
                        if let Some(tid) = parsed.get("taskId").and_then(Value::as_str) {
                            final_task_id = Some(tid.to_string());
                        }
                        if let Some(p) = parsed
                            .get("pickUp")
                            .and_then(|pu| pu.get("prompt"))
                            .and_then(Value::as_str)
                        {
                            final_prompt = Some(p.to_string());
                        }
                    }
                }
            } else if let Some(tid) = task_id_in {
                final_prompt = Some(format_handoff_pickup_prompt(tid, &final_title));
            }
        }
    }

    let base_prompt = final_prompt.unwrap_or_else(|| {
        if let Some(ref tid) = final_task_id {
            format_handoff_pickup_prompt(tid, &final_title)
        } else {
            let mut parts = vec![objective_in.or(title_in).unwrap_or("Work on this repository").to_string()];
            if let Some(n) = next_in {
                parts.push(format!("Next step: {n}"));
            }
            parts.join("\n\n")
        }
    });
    let prompt = if let Some(ref note) = snapshot.short_prompt_note {
        format!("{base_prompt}\nObserved local state at handoff: {note}")
    } else {
        base_prompt.clone()
    };

    let copied = if dry_run {
        true
    } else {
        copy_to_clipboard(&prompt)
    };

    let catalog = current_catalog(state, cred.as_ref());
    let (launch, bin_path, app_path) = resolve_target_launch(
        target_harness.as_deref(),
        target_label,
        &catalog.harnesses,
        &home,
    );
    let display_label = target_label
        .or_else(|| {
            target_harness
                .as_deref()
                .and_then(|h| find_catalog_entry(&catalog.harnesses, h))
                .map(|e| e.label.as_str())
        })
        .or(target_harness.as_deref())
        .unwrap_or("agent");

    let mut launch_method = "clipboard_only";
    let mut prompt_auto_injected = false;
    let mut launched_app: Option<String> = None;
    let mut script_preview: Option<String> = None;
    let mut deeplink_preview: Option<String> = None;

    match launch.mode.as_str() {
        "terminal_cli" if bin_path.is_some() => {
            let bin = bin_path.as_ref().unwrap();
            let script = render_launcher_command_script(
                bin,
                &cwd,
                &final_title,
                display_label,
                &launch,
                &prompt,
            );
            script_preview = Some(script.clone());
            prompt_auto_injected =
                matches!(launch.prompt_delivery.as_deref(), Some("positional" | "flag"));
            let preferred_term = state.store.get_preference("preferred_terminal");
            if let Some((term_id, term_app)) =
                select_terminal_app(terminal_in, preferred_term.as_deref(), &home)
            {
                launch_method = "terminal_cli";
                launched_app = Some(
                    term_app
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(term_id)
                        .to_string(),
                );
                if !dry_run {
                    match write_launch_script(&state.data_dir, &script) {
                        Ok(script_path) => {
                            let status = Command::new("/usr/bin/open")
                                .arg("-a")
                                .arg(&term_app)
                                .arg(&script_path)
                                .status();
                            if !status.map(|s| s.success()).unwrap_or(false) {
                                return (
                                    500,
                                    json!({ "error": format!("Failed to open {}", term_app.display()) }),
                                );
                            }
                        }
                        Err(e) => return (500, json!({ "error": e })),
                    }
                }
            } else if let Some(app) = app_path.as_ref() {
                launch_method = "ide_workspace";
                launched_app = Some(
                    app.file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("App")
                        .to_string(),
                );
                if !dry_run {
                    let _ = Command::new("/usr/bin/open")
                        .arg("-a")
                        .arg(app)
                        .arg(&cwd)
                        .status();
                }
            }
        }
        "ide_workspace" | "terminal_cli" if app_path.is_some() || bin_path.is_some() => {
            launch_method = "ide_workspace";
            if let Some(app) = app_path.as_ref() {
                launched_app = Some(
                    app.file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("IDE")
                        .to_string(),
                );
                let is_cursor = target_harness.as_deref() == Some("cursor")
                    || app.to_string_lossy().contains("Cursor.app");
                if is_cursor {
                    let dl = build_cursor_prompt_deeplink(&cwd, &base_prompt, &prompt);
                    deeplink_preview = Some(dl.clone());
                    prompt_auto_injected = true;
                    if !dry_run {
                        let status = Command::new("/usr/bin/open")
                            .arg("-a")
                            .arg(app)
                            .arg(&cwd)
                            .status();
                        if !status.map(|s| s.success()).unwrap_or(false) {
                            return (
                                500,
                                json!({ "error": format!("Failed to open {}", app.display()) }),
                            );
                        }
                        thread::spawn(move || {
                            thread::sleep(std::time::Duration::from_millis(380));
                            let _ = Command::new("/usr/bin/open").arg(&dl).status();
                        });
                    }
                } else if !dry_run {
                    let status = Command::new("/usr/bin/open")
                        .arg("-a")
                        .arg(app)
                        .arg(&cwd)
                        .status();
                    if !status.map(|s| s.success()).unwrap_or(false) {
                        return (
                            500,
                            json!({ "error": format!("Failed to open {}", app.display()) }),
                        );
                    }
                }
            } else if let Some(bin) = bin_path.as_ref() {
                launched_app = Some(display_label.to_string());
                if !dry_run {
                    let mut cmd = Command::new(bin);
                    if launch.binary.as_deref() == Some("t3") {
                        cmd.arg("app").env("EDITH_NO_WRAP", "1");
                    }
                    let _ = cmd.arg(&cwd).spawn();
                }
            }
        }
        "desktop_app" if app_path.is_some() => {
            let app = app_path.as_ref().unwrap();
            launch_method = "desktop_app";
            launched_app = Some(
                app.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("App")
                    .to_string(),
            );
            if !dry_run {
                let status = Command::new("/usr/bin/open").arg("-a").arg(app).status();
                if !status.map(|s| s.success()).unwrap_or(false) {
                    return (
                        500,
                        json!({ "error": format!("Failed to open {}", app.display()) }),
                    );
                }
            }
        }
        _ => {}
    }

    if launch_method == "clipboard_only" {
        if let Some((web_label, web_url)) =
            build_web_chat_deeplink(target_harness.as_deref(), target_label, &base_prompt)
        {
            launch_method = "web_prefill";
            prompt_auto_injected = true;
            launched_app = Some(web_label.to_string());
            deeplink_preview = Some(web_url.clone());
            if !dry_run {
                let _ = Command::new("/usr/bin/open").arg(&web_url).status();
            }
        }
    }

    let message = match launch_method {
        "terminal_cli" if prompt_auto_injected => {
            format!("Launched {display_label} in {}", launched_app.as_deref().unwrap_or("Terminal"))
        }
        "terminal_cli" => {
            format!("Opened {display_label} · Prompt copied (⌘V)")
        }
        "ide_workspace" if prompt_auto_injected => {
            format!("Opened {display_label} in {} with prompt prefilled", compact_home_display(&cwd))
        }
        "ide_workspace" => {
            format!("Opened {display_label} in {} · Prompt copied (⌘V)", compact_home_display(&cwd))
        }
        "web_prefill" => {
            format!(
                "Opened {} with prompt prefilled",
                launched_app.as_deref().unwrap_or(display_label)
            )
        }
        "desktop_app" => {
            format!("Opened {display_label} · Prompt copied (⌘V)")
        }
        _ => "Handoff saved · Pick-up prompt copied (⌘V)".to_string(),
    };

    let _ = state.store.clear_cache();

    let mut payload = json!({
        "ok": true,
        "status": "launched",
        "taskId": final_task_id,
        "canvasId": final_canvas_id,
        "title": final_title,
        "prompt": prompt,
        "cwd": cwd.to_string_lossy(),
        "displayCwd": compact_home_display(&cwd),
        "launchMethod": launch_method,
        "promptAutoInjected": prompt_auto_injected,
        "copiedToClipboard": copied,
        "launchedApp": launched_app,
        "observedSnapshot": snapshot.summary,
        "message": message,
    });
    if dry_run {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("scriptPreview".into(), json!(script_preview));
            obj.insert("deeplinkPreview".into(), json!(deeplink_preview));
        }
    }
    (200, payload)
}

pub fn sanitize_cursor_deeplink_prompt(base_prompt: &str, full_prompt: &str) -> String {
    // Cursor's built-in deeplink security filter (`_o(e)`) rejects `.env` tokens in deep-link URLs.
    let replaced = full_prompt
        .replace(".env.", "dotenv.")
        .replace(".env", "dotenv");
    let candidate = if replaced.to_ascii_lowercase().contains(".env") {
        base_prompt.replace(".env", "dotenv")
    } else {
        replaced
    };
    clip_chars(&redact_secrets(&candidate), 1600)
}

pub fn build_cursor_prompt_deeplink(cwd: &Path, base_prompt: &str, full_prompt: &str) -> String {
    let clean = sanitize_cursor_deeplink_prompt(base_prompt, full_prompt);
    let encoded_text = encode_uri_component(&clean);
    if let Some(folder) = cwd
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        format!(
            "cursor://anysphere.cursor-deeplink/prompt?text={encoded_text}&workspace={}",
            encode_uri_component(folder)
        )
    } else {
        format!("cursor://anysphere.cursor-deeplink/prompt?text={encoded_text}")
    }
}

pub fn build_web_chat_deeplink(
    target_harness: Option<&str>,
    target_label: Option<&str>,
    base_prompt: &str,
) -> Option<(&'static str, String)> {
    let hint = format!(
        "{} {}",
        target_harness.unwrap_or(""),
        target_label.unwrap_or("")
    )
    .to_ascii_lowercase();
    let clipped = clip_chars(&redact_secrets(base_prompt), 1500);
    let enc = encode_uri_component(&clipped);
    if hint.contains("chatgpt") {
        Some(("ChatGPT Web", format!("https://chatgpt.com/?q={enc}")))
    } else if hint.contains("claude") && !hint.contains("claude-code") && !hint.contains("desktop") {
        Some(("Claude Web", format!("https://claude.ai/new?q={enc}")))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::default_catalog;
    use crate::keychain::{load_or_create_hub_token, CredentialStore};
    use std::sync::{atomic::{AtomicBool, AtomicI64}, Arc, Mutex};

    #[test]
    fn posix_shell_single_quote_neutralizes_injection() {
        let adversarial = "Pick up 'foo' $(touch /tmp/pwn) `id` \"bar\"\nrm -rf /";
        let quoted = shell_single_quote(adversarial);
        assert!(quoted.starts_with('\''));
        assert!(quoted.ends_with('\''));
        assert!(quoted.contains("'\\''foo'\\''"));
        assert!(!quoted.contains('\0'));
    }

    #[test]
    fn spheres_allow_enforces_compartment_isolation() {
        assert!(spheres_allow(&["all".into()], "client:acme"));
        assert!(spheres_allow(&["work".into(), "project:engram".into()], "work"));
        assert!(spheres_allow(&["projects".into()], "project:engram"));
        assert!(spheres_allow(&["client:acme".into()], "client:acme"));
        assert!(spheres_allow(&["clients".into()], "client:acme"));
        assert!(!spheres_allow(&["work".into()], "personal"));
        assert!(!spheres_allow(&["work".into()], "client:acme"));
        assert!(!spheres_allow(&["client:acme".into()], "client:beta"));
    }

    #[test]
    fn renders_terminal_launcher_scripts_per_harness_mode() {
        let catalog = default_catalog();
        let claude = find_catalog_entry(&catalog.harnesses, "claude-code")
            .unwrap()
            .effective_launch();
        let gemini = find_catalog_entry(&catalog.harnesses, "gemini-cli")
            .unwrap()
            .effective_launch();
        let dir = Path::new("/tmp/my 'repo' $(test)");
        let prompt = format_handoff_pickup_prompt("task_0123456789abcdef0123456789abcdef", "Deploy \"app\"");

        let claude_script = render_launcher_command_script(
            Path::new("/usr/local/bin/claude"),
            dir,
            "Deploy",
            "Claude Code",
            &claude,
            &prompt,
        );
        assert!(claude_script.contains("cd -- '/tmp/my '\\''repo'\\'' $(test)'"));
        assert!(claude_script.contains("'/usr/local/bin/claude' 'Pick up my engram task"));

        let gemini_script = render_launcher_command_script(
            Path::new("/opt/homebrew/bin/gemini"),
            dir,
            "Deploy",
            "Gemini CLI",
            &gemini,
            &prompt,
        );
        assert!(gemini_script.contains("'/opt/homebrew/bin/gemini' '-i' 'Pick up my engram task"));
    }

    fn isolated_handoff_state(tmp: PathBuf) -> Arc<HubState> {
        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [7u8; 32]).unwrap();
        Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        })
    }

    #[test]
    fn handle_handoff_launch_dry_run_works_cleanly() {
        let tmp = std::env::temp_dir().join(format!("engram-handoff-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let state = isolated_handoff_state(tmp.clone());

        let (code, body) = handle_handoff_launch(
            &state,
            &json!({
                "title": "Verify build pipeline",
                "objective": "Run full test suite",
                "targetHarness": "claude-code",
                "targetLabel": "Claude Code",
                "cwd": tmp.to_string_lossy(),
                "dryRun": true,
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(body.get("ok").and_then(Value::as_bool), Some(true));
        assert!(body
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .contains("Run full test suite"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn layer1_snapshot_captures_dirty_files_and_layer2_drain_is_one_shot() {
        let tmp = std::env::temp_dir().join(format!("engram-drain-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // Create a real local git repository with 1 commit and 1 dirty untracked file.
        let run_git = |args: &[&str]| {
            let status = Command::new("/usr/bin/git")
                .args(["-C", &tmp.to_string_lossy()])
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {:?} failed", args);
        };
        run_git(&["init", "-b", "feat/handoff-test"]);
        run_git(&["config", "user.email", "test@engram.local"]);
        run_git(&["config", "user.name", "Test"]);
        fs::write(tmp.join("README.md"), "# Test repo\n").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&["commit", "-m", "Initial commit"]);
        fs::write(tmp.join("dirty.rs"), "fn main() {}\n").unwrap();

        let snap = capture_local_repo_snapshot(&tmp, None);
        let summary = snap.summary.as_deref().unwrap_or("");
        assert!(summary.contains("feat/handoff-test"));
        assert!(summary.contains("dirty.rs"));
        assert!(snap.refs.iter().any(|r| r.get("path").and_then(Value::as_str) == Some("dirty.rs")));
        assert!(snap.refs.iter().any(|r| r.get("kind").and_then(Value::as_str) == Some("commit")));

        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [9u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        // 1. Hook registers active Claude Code session in this repo.
        let (hcode, _) = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "PostToolUse",
                "tool_name": "Edit",
                "session_id": "sess_123",
                "cwd": tmp.to_string_lossy(),
            })
            .to_string()
            .as_bytes(),
        );
        assert_eq!(hcode, 200);
        assert_eq!(list_active_sessions_json(&state).len(), 1);

        // 2. Launching a handoff to Codex enters "draining" instead of immediate launch.
        let (lcode, lbody) = handle_handoff_launch(
            &state,
            &json!({
                "title": "Finish feature",
                "objective": "Wrap up work and hand off to Codex",
                "cwd": tmp.to_string_lossy(),
                "targetHarness": "codex",
                "targetLabel": "Codex",
            }),
        );
        assert_eq!(lcode, 200);
        assert_eq!(lbody.get("status").and_then(Value::as_str), Some("draining"));
        let drain_id = lbody.get("drainId").and_then(Value::as_str).unwrap().to_string();

        // 3. Subsequent PostToolUse receives graceful handoffDirective without blocking.
        let (_c2, post_resp) = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "PostToolUse",
                "cwd": tmp.to_string_lossy(),
            })
            .to_string()
            .as_bytes(),
        );
        assert!(post_resp
            .get("handoffDirective")
            .and_then(Value::as_str)
            .unwrap_or("")
            .contains("Codex"));
        assert_eq!(post_resp.get("blockStopOnce").and_then(Value::as_bool), Some(false));

        // 4. First Stop blocks ONCE so Claude saves checkpoint; second Stop does not loop.
        let (_c3, stop1) = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "Stop",
                "cwd": tmp.to_string_lossy(),
            })
            .to_string()
            .as_bytes(),
        );
        assert_eq!(stop1.get("blockStopOnce").and_then(Value::as_bool), Some(true));
        let (_c4, stop2) = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "Stop",
                "cwd": tmp.to_string_lossy(),
            })
            .to_string()
            .as_bytes(),
        );
        assert_eq!(stop2.get("blockStopOnce").and_then(Value::as_bool), Some(false));

        // 5. checkpoint_task signal flips drain out of waiting_for_checkpoint cleanly.
        on_checkpoint_saved(
            &state,
            None,
            Some("claude-code"),
            Some("task_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            &json!({ "repo": "test/repo" }),
        );
        let drains = list_pending_drains_json(&state);
        assert_eq!(drains[0].get("status").and_then(Value::as_str), Some("launching"));
        assert_eq!(
            drains[0].get("capturedTaskId").and_then(Value::as_str),
            Some("task_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );

        let (ccode, cbody) = handle_drain_cancel(&state, &json!({ "drainId": drain_id }));
        assert_eq!(ccode, 200);
        assert_eq!(cbody.get("cancelled").and_then(Value::as_bool), Some(true));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cursor_and_web_deeplinks_prefill_prompts_and_sanitize_dotenv() {
        let cwd = Path::new("/Users/dev/repos/engram");
        let base = "Pick up my engram task \"Ship v0.1.0\" (task_1234). Load it with resume_task.";
        let full = format!("{base}\nObserved local state at handoff: 2 dirty file(s): .env.example, src/main.rs");
        let dl = build_cursor_prompt_deeplink(cwd, base, &full);
        assert!(dl.starts_with("cursor://anysphere.cursor-deeplink/prompt?text="));
        assert!(dl.contains("&workspace=engram"));
        assert!(!dl.to_ascii_lowercase().contains(".env"));
        assert!(dl.contains("dotenv"));

        let (chatgpt_lbl, chatgpt_url) =
            build_web_chat_deeplink(None, Some("Business ChatGPT"), base).unwrap();
        assert_eq!(chatgpt_lbl, "ChatGPT Web");
        assert!(chatgpt_url.starts_with("https://chatgpt.com/?q=Pick%20up"));

        let (claude_lbl, claude_url) =
            build_web_chat_deeplink(None, Some("Claude Web"), base).unwrap();
        assert_eq!(claude_lbl, "Claude Web");
        assert!(claude_url.starts_with("https://claude.ai/new?q=Pick%20up"));
    }

    #[test]
    fn mcp_proxy_graceful_drain_and_git_commit_autocapture_and_turn1_brief() {
        let tmp = std::env::temp_dir().join(format!("engram-upgrade-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let run_git = |args: &[&str]| {
            let status = Command::new("/usr/bin/git")
                .args(["-C", &tmp.to_string_lossy()])
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {:?} failed", args);
        };
        run_git(&["init", "-b", "main"]);
        run_git(&["config", "user.email", "test@engram.local"]);
        run_git(&["config", "user.name", "Test"]);
        fs::write(tmp.join("lib.rs"), "pub fn v1() {}\n").unwrap();
        run_git(&["add", "lib.rs"]);
        run_git(&["commit", "-m", "Initial library setup"]);

        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [11u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        // 1. Format Turn-1 Project Brief cleanly (human-readable, bounded, never raw JSON-RPC).
        let brief = crate::hub::format_project_brief(
            "engram",
            Some("main"),
            Some(&json!({
                "tasks": [{
                    "id": "task_1111",
                    "title": "Finish release packaging",
                    "lineages": [{ "next": "Sign DMG and upload release" }]
                }]
            })),
            Some(&json!({
                "results": [{
                    "topic": "architecture",
                    "snippet": "Use AES-256-GCM local hot cache and Rust daemon."
                }]
            })),
        );
        assert!(brief.contains("Engram project context (engram on main"));
        assert!(brief.contains("Finish release packaging"));
        assert!(brief.contains("AES-256-GCM local hot cache"));
        assert!(!brief.contains("\"jsonrpc\""));

        // 2. SessionStart records initial HEAD; making a real git commit and firing PostToolUse auto-captures commit milestone once!
        let _ = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "SessionStart",
                "session_id": "s_commit_test",
                "cwd": tmp.to_string_lossy(),
            })
            .to_string()
            .as_bytes(),
        );
        fs::write(tmp.join("lib.rs"), "pub fn v2() {}\n").unwrap();
        run_git(&["add", "lib.rs"]);
        run_git(&["commit", "-m", "Add v2 capability"]);

        let (_hc, hresp) = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "PostToolUse",
                "tool_name": "Bash",
                "session_id": "s_commit_test",
                "cwd": tmp.to_string_lossy(),
            })
            .to_string()
            .as_bytes(),
        );
        assert!(hresp.get("walQueuedId").and_then(Value::as_i64).is_some());
        let wal_items = state.store.due_wal_items(10).unwrap();
        assert!(wal_items.iter().any(|w| w.tool_name == "remember" && w.arguments_json.contains("Add v2 capability")));
        assert!(wal_items.iter().any(|w| w.tool_name == "record_action" && w.arguments_json.contains("\"git.commit\"")));
        let count_before = wal_items.iter().filter(|w| w.tool_name == "remember").count();

        // Second PostToolUse at same HEAD does not duplicate commit capture!
        let _ = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "PostToolUse",
                "tool_name": "Read",
                "session_id": "s_commit_test",
                "cwd": tmp.to_string_lossy(),
            })
            .to_string()
            .as_bytes(),
        );
        let wal_after = state.store.due_wal_items(10).unwrap();
        assert_eq!(
            wal_after.iter().filter(|w| w.tool_name == "remember").count(),
            count_before
        );

        // 3. Hookless MCP agent (`vscode`) recorded via MCP tool traffic enters graceful drain & gets one-shot MCP notice!
        record_active_session_from_mcp(&state, "vscode", "recall", &json!({}));
        let (dcode, dbody) = handle_handoff_launch(
            &state,
            &json!({
                "title": "Switch from VS Code to Codex",
                "cwd": tmp.to_string_lossy(),
                "targetHarness": "codex",
                "targetLabel": "Codex",
            }),
        );
        assert_eq!(dcode, 200);
        assert_eq!(dbody.get("status").and_then(Value::as_str), Some("draining"));
        assert_eq!(dbody.get("sourceRuntime").and_then(Value::as_str), Some("vscode"));

        let notice1 = check_mcp_handoff_notice(&state, "vscode", &json!({}));
        assert!(notice1.as_deref().unwrap_or("").contains("Codex"));
        // One-shot: second non-checkpoint MCP tool call does not spam duplicate notices!
        let notice2 = check_mcp_handoff_notice(&state, "vscode", &json!({}));
        assert!(notice2.is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn multiple_agents_in_same_repo_coexist_and_os_classifier_filters_helpers() {
        assert_eq!(
            classify_os_agent_process(
                "/Users/dev/.fnm/bin/codex",
                "/Users/dev/.local/share/fnm/node-versions/v22.23.2/installation/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex"
            ),
            Some("codex")
        );
        assert_eq!(
            classify_os_agent_process("node", "node /Users/dev/.local/bin/codex"),
            Some("codex")
        );
        assert_eq!(classify_os_agent_process("claude", "claude"), Some("claude-code"));
        assert_eq!(
            classify_os_agent_process(
                "codex",
                "/Users/dev/.codex/packages/app-server-daemon/bin/codex app-server --listen unix://"
            ),
            None
        );
        assert_eq!(
            classify_os_agent_process(
                "/Applications/ChatGPT.app/Contents/MacOS/Codex",
                "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Aperitif Renderer) --type=renderer"
            ),
            None
        );
        assert_eq!(
            classify_os_agent_process(
                "/Applications/Claude.app/Contents/MacOS/Claude",
                "/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=utility"
            ),
            None
        );

        let tmp = std::env::temp_dir().join(format!("engram-multiagent-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [17u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let rk = canonical_repo_key(&tmp);
        let dir_s = tmp.to_string_lossy().to_string();
        record_active_session_from_hook(
            &state,
            &rk,
            &dir_s,
            "codex",
            Some("01a2691f-8895-7ff1-8034-752267c0b67d"),
            "PostToolUse",
            Some("Bash"),
            None,
        );
        record_active_session_from_hook(
            &state,
            &rk,
            &dir_s,
            "claude-code",
            Some("claude_sess_1"),
            "PostToolUse",
            Some("Bash"),
            None,
        );

        let active: Vec<Value> = list_active_sessions_json(&state)
            .into_iter()
            .filter(|s| s["repoKey"] == rk)
            .collect();
        assert_eq!(active.len(), 2, "Codex and Claude Code in the same repo must both stay visible");
        assert!(active.iter().any(|s| s["runtime"] == "codex"));
        assert!(active.iter().any(|s| s["runtime"] == "claude-code"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn antigravity_sqlite_live_session_discovery_parses_uris_and_filters_stale_or_subagents() {
        assert!(is_antigravity_ide_running(
            "59450 /Applications/An /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity"
        ));
        assert!(!is_antigravity_ide_running(
            "59422 /Applications/An /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Renderer).app/Contents/MacOS/Antigravity Helper (Renderer) --type=renderer"
        ));
        assert_eq!(classify_os_agent_process("agy", "agy chat"), Some("antigravity"));
        assert_eq!(classify_os_agent_process("agy", "agy mcp list"), None);
        assert_eq!(
            classify_os_agent_process(
                "claude",
                "claude bg-pty-host --bg-pty-host /tmp/cc-daemon-501/spare/a.pty.sock 200 50 -- /opt/claude --bg-spare /tmp/a.claim.sock"
            ),
            None
        );
        assert_eq!(
            classify_os_agent_process("claude", "claude bg-spare --bg-spare /tmp/cc-daemon-501/a.claim.sock"),
            None
        );
        assert_eq!(classify_os_agent_process("claude", "claude daemon run"), None);
        assert_eq!(classify_os_agent_process("claude", "claude"), Some("claude-code"));
        assert_eq!(
            classify_os_agent_process("claude", "claude --resume 12345678-1234-1234-1234-1234567890ab"),
            Some("claude-code")
        );

        let tmp = std::env::temp_dir().join(format!("engram-agy-live-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let ws_space = tmp.join("My Repo");
        let ws_stale = tmp.join("stale-repo");
        fs::create_dir_all(&ws_space).unwrap();
        fs::create_dir_all(&ws_stale).unwrap();

        let db_path = tmp.join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id text PRIMARY KEY,
                title text NOT NULL DEFAULT '',
                workspace_uris text NOT NULL,
                status text NOT NULL DEFAULT '',
                parent_conversation_id text NOT NULL DEFAULT '',
                not_fully_idle numeric NOT NULL DEFAULT 0,
                killed numeric NOT NULL DEFAULT 0,
                last_modified_time datetime NOT NULL
            );",
        )
        .unwrap();

        let encoded_uri = format!(
            "file://{}",
            ws_space.to_string_lossy().replace(' ', "%20")
        );
        let stale_uri = format!("file://{}", ws_stale.to_string_lossy());
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, '', 1, 0, '2026-12-13 18:25:00+00:00')",
            rusqlite::params!["conv-running", "Factory OS Vision", serde_json::to_string(&vec![&encoded_uri]).unwrap(), "CASCADE_RUN_STATUS_RUNNING"],
        )
        .unwrap();
        // Subagent row (`parent_conversation_id != ''`) must be ignored.
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-sub', 'Sub', ?1, 'CASCADE_RUN_STATUS_RUNNING', 'conv-running', 1, 0, '2026-12-13 18:25:00+00:00')",
            rusqlite::params![serde_json::to_string(&vec![&stale_uri]).unwrap()],
        )
        .unwrap();
        // Stale idle row (> 10 minutes old) must be ignored.
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-stale', 'Stale', ?1, 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, '2026-12-11 10:00:00+00:00')",
            rusqlite::params![serde_json::to_string(&vec![&stale_uri]).unwrap()],
        )
        .unwrap();
        drop(conn);

        let now_test_ms = 1797186400_000i64; // 2026-12-13T18:26:40Z
        let found = lookup_antigravity_sessions_in_db(&db_path, now_test_ms);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].conversation_id, "conv-running");
        assert_eq!(found[0].workspace_path, ws_space.to_string_lossy());
        assert_eq!(found[0].status_badge, Some("Running"));
        assert_eq!(found[0].title.as_deref(), Some("Factory OS Vision"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn antigravity_cli_session_check_rejects_symlinks_and_traversal() {
        use std::os::unix::fs::symlink;
        let tmp = std::env::temp_dir().join(format!("engram-agy-cli-check-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let brain = tmp.join(".gemini/antigravity-cli/brain");
        let valid = brain.join("conv-cli-123");
        let outside = tmp.join("outside-dir");
        fs::create_dir_all(&valid).unwrap();
        fs::create_dir_all(&outside).unwrap();
        symlink(&outside, brain.join("conv-link")).unwrap();

        assert!(is_antigravity_cli_session(&tmp, "conv-cli-123"));
        assert!(!is_antigravity_cli_session(&tmp, "conv-link"));
        assert!(!is_antigravity_cli_session(&tmp, "../outside-dir"));
        assert!(!is_antigravity_cli_session(&tmp, "missing-conv"));
        assert!(!is_antigravity_cli_session(&tmp, "bad/id"));

        // Verify Desktop-only brain dirs do NOT qualify as CLI sessions.
        let desktop = tmp.join(".gemini/antigravity/brain/conv-desktop-1");
        fs::create_dir_all(&desktop).unwrap();
        assert!(!is_antigravity_cli_session(&tmp, "conv-desktop-1"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn antigravity_dual_db_pruning_preserves_live_cli_sessions() {
        let tmp = std::env::temp_dir().join(format!("engram-agy-dual-db-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let store = EncryptedLocalStore::open(&tmp.join("hub.db"), [7u8; 32]).unwrap();
        let creds = CredentialStore::new(tmp.clone());
        let state = HubState {
            store,
            credentials: creds,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            data_dir: tmp.clone(),
            local_secret: "tok".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(HashSet::new()),
        };
        let rk = canonical_repo_key(&tmp);
        let dir_s = tmp.to_string_lossy().to_string();

        let desktop_db = tmp.join("desktop.db");
        let cli_db = tmp.join("cli.db");
        let create_schema = |path: &Path| {
            let conn = rusqlite::Connection::open(path).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id text PRIMARY KEY,
                    title text NOT NULL DEFAULT '',
                    workspace_uris text NOT NULL DEFAULT '[]',
                    status text NOT NULL DEFAULT '',
                    parent_conversation_id text NOT NULL DEFAULT '',
                    not_fully_idle numeric NOT NULL DEFAULT 0,
                    killed numeric NOT NULL DEFAULT 0,
                    last_modified_time datetime NOT NULL
                );",
            )
            .unwrap();
            conn
        };
        let dconn = create_schema(&desktop_db);
        let cconn = create_schema(&cli_db);
        // Killed in desktop DB, active in CLI DB -> preserved!
        dconn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-shared', '', '[]', 'IDLE', '', 0, 1, '2026-12-13 18:25:00+00:00')",
            [],
        ).unwrap();
        cconn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-shared', '', '[]', 'CASCADE_RUN_STATUS_RUNNING', '', 1, 0, '2026-12-13 18:25:00+00:00')",
            [],
        ).unwrap();
        // CLI-only active session -> preserved!
        cconn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-cli-only', '', '[]', 'CASCADE_RUN_STATUS_RUNNING', '', 1, 0, '2026-12-13 18:25:00+00:00')",
            [],
        ).unwrap();
        // Killed in desktop DB and absent from CLI DB -> pruned!
        dconn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-dead', '', '[]', 'IDLE', '', 0, 1, '2026-12-13 18:25:00+00:00')",
            [],
        ).unwrap();
        drop(dconn);
        drop(cconn);

        for sid in ["conv-shared", "conv-cli-only", "conv-dead"] {
            record_active_session_from_hook(&state, &rk, &dir_s, "antigravity", Some(sid), "LiveProcess", None, None);
        }
        prune_antigravity_sessions_against_dbs(&state, &[&desktop_db, &cli_db], now_ms());
        let active = list_active_sessions_json(&state);
        assert!(active.iter().any(|s| s["sessionId"] == "conv-shared"));
        assert!(active.iter().any(|s| s["sessionId"] == "conv-cli-only"));
        assert!(!active.iter().any(|s| s["sessionId"] == "conv-dead"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn grok_bot_live_session_and_dynamic_mcp_discovery_work_end_to_end() {
        assert!(is_grok_bot_running(
            " 55216 /Applications/Grok Bot.app/Contents/MacOS/Grok Bot"
        ));
        assert!(is_grok_bot_running(" 52213 grok-agents grok-agents"));
        assert!(!is_grok_bot_running(
            " 1274 /Applications/Grok Bot.app/Contents/Frameworks/Grok Bot Helper (Renderer).app/Contents/MacOS/Grok Bot Helper (Renderer) --type=renderer"
        ));

        let tmp = std::env::temp_dir().join(format!("engram-grok-disc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // 1. Dynamic third-party MCP config discovery
        let mystery_dir = tmp.join(".config/mystery-agent");
        fs::create_dir_all(&mystery_dir).unwrap();
        fs::write(
            mystery_dir.join("mcp.json"),
            r#"{"mcpServers":{"demo":{"url":"https://example.com/mcp"}}}"#,
        )
        .unwrap();

        let cat = crate::catalog::default_catalog();
        assert!(cat.harnesses.iter().any(|h| h.harness == "grok-bot"));
        let discovered = crate::catalog::discover_local_agents(&tmp, &cat.harnesses);
        let mystery = discovered
            .iter()
            .find(|a| a.harness == "mystery-agent")
            .expect("dynamic MCP agent auto-discovered");
        assert!(mystery.installed);
        assert_eq!(mystery.label, "Mystery Agent");

        // 2. Grok Bot cloud canvas sync store (`cursor_agent_stores/*/.sync/index.sqlite`)
        let sync_dir = tmp.join(".grok/agent-host-daemon/cursor_agent_stores/u1/.sync");
        fs::create_dir_all(&sync_dir).unwrap();
        let sync_db = sync_dir.join("index.sqlite");
        let conn = rusqlite::Connection::open(&sync_db).unwrap();
        conn.execute(
            "CREATE TABLE files (
                rel_path TEXT PRIMARY KEY,
                last_synced_ms INTEGER NOT NULL,
                state TEXT NOT NULL DEFAULT 'live'
            )",
            [],
        )
        .unwrap();
        let now_test_ms = 1797247500_000i64;
        conn.execute(
            "INSERT INTO files VALUES ('canvases/cd06bc7d-a21b/canvas.json', ?1, 'live')",
            rusqlite::params![now_test_ms - 8_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO files VALUES ('grok-bot/agents/fe4098fc-7df8/assets/out.txt', ?1, 'live')",
            rusqlite::params![now_test_ms - 15_000],
        )
        .unwrap();
        drop(conn);

        let sessions = lookup_grok_bot_live_sessions(&tmp, now_test_ms);
        assert_eq!(sessions.len(), 1);
        assert!(sessions[0].workspace_path.ends_with("/.grokbot/canvas"));
        assert_eq!(sessions[0].status_badge, Some("Working"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn grok_bot_discovers_live_agents_from_sand_client_persistence_blobs() {
        fn encode_base32_lower(bytes: &[u8]) -> String {
            const ALPHA: &[u8] = b"abcdefghijklmnopqrstuvwxyz234567";
            let mut out = String::new();
            let mut buffer: u32 = 0;
            let mut bits: u8 = 0;
            for &b in bytes {
                buffer = (buffer << 8) | (b as u32);
                bits += 8;
                while bits >= 5 {
                    bits -= 5;
                    out.push(ALPHA[((buffer >> bits) & 0x1F) as usize] as char);
                }
            }
            if bits > 0 {
                out.push(ALPHA[((buffer << (5 - bits)) & 0x1F) as usize] as char);
            }
            out
        }

        let tmp = std::env::temp_dir().join(format!("engram-grok-sand-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let pdir = tmp.join("Library/Application Support/Grok Bot/sand-client-persistence");
        fs::create_dir_all(&pdir).unwrap();

        let now_ms_val = now_ms();
        let roster_key = "sand.client.slice.account.test.roster.last-roster";
        let roster_blob = pdir.join(format!("{}.blob", encode_base32_lower(roster_key.as_bytes())));
        assert_eq!(
            decode_base32_ascii_stem(roster_blob.file_stem().unwrap().to_str().unwrap()).as_deref(),
            Some(roster_key)
        );
        let roster_json = json!({
            "schemaVersion": 4,
            "value": {
                "rows": [
                    {
                        "id": "agent-slick",
                        "name": "slick",
                        "updatedAt": now_ms_val - 20_000,
                        "lastActivityAt": now_ms_val - 20_000,
                        "awaitingUserResponse": null,
                        "isHiddenFromSidebar": false,
                        "isRemovedFromSidebar": false
                    },
                    {
                        "id": "agent-wait",
                        "name": "Kernel / Panic",
                        "updatedAt": now_ms_val - 300_000,
                        "lastActivityAt": now_ms_val - 300_000,
                        "awaitingUserResponse": true,
                        "isHiddenFromSidebar": false,
                        "isRemovedFromSidebar": false
                    },
                    {
                        "id": "agent-hidden",
                        "name": "Hidden Bot",
                        "updatedAt": now_ms_val - 5_000,
                        "isHiddenFromSidebar": true
                    },
                    {
                        "id": "agent-stale",
                        "name": "Old Bot",
                        "updatedAt": now_ms_val - 3_600_000,
                        "isHiddenFromSidebar": false
                    }
                ]
            }
        });
        fs::write(&roster_blob, roster_json.to_string()).unwrap();

        // Also simulate a brand-new streaming transcript replica not yet flushed to roster.
        let replica_key = "sand.client.slice.account.test.transcript.replicas.agent-streaming-1";
        let replica_blob = pdir.join(format!("{}.blob", encode_base32_lower(replica_key.as_bytes())));
        fs::write(&replica_blob, b"{}").unwrap();

        let sessions = lookup_grok_bot_live_sessions(&tmp, now_ms_val);
        let slick = sessions.iter().find(|s| s.conversation_id == "agent-slick").expect("slick discovered");
        assert!(slick.workspace_path.ends_with("/.grokbot/slick"));
        assert_eq!(slick.status_badge, Some("Working"));

        let wait = sessions.iter().find(|s| s.conversation_id == "agent-wait").expect("waiting bot discovered");
        assert!(wait.workspace_path.ends_with("/.grokbot/Kernel Panic"));
        assert_eq!(wait.status_badge, Some("Waiting"));

        let streaming = sessions.iter().find(|s| s.conversation_id == "agent-streaming-1").expect("replica discovered");
        assert!(streaming.workspace_path.ends_with("/.grokbot/cloud-agent"));
        assert_eq!(streaming.status_badge, Some("Working"));

        assert!(!sessions.iter().any(|s| s.conversation_id == "agent-hidden"));
        assert!(!sessions.iter().any(|s| s.conversation_id == "agent-stale"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parallel_warp_and_ghostty_sessions_in_same_repo_keep_distinct_terminals() {
        let tmp = std::env::temp_dir().join(format!("engram-parallel-term-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [17u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let rk = canonical_repo_key(&tmp);
        let dir_s = tmp.to_string_lossy().to_string();

        record_active_session_from_hook(
            &state,
            &rk,
            &dir_s,
            "claude-code",
            Some("sess_warp"),
            "PostToolUse",
            Some("Bash"),
            None,
        );
        attach_terminal_to_session(
            &state,
            &rk,
            "claude-code",
            Some("sess_warp"),
            TerminalFocusContext {
                focus_url: Some("warp://session/1111-2222".into()),
                term_program: Some("WarpTerminal".into()),
                tty: Some("/dev/ttys000".into()),
                ..Default::default()
            },
        );

        record_active_session_from_hook(
            &state,
            &rk,
            &dir_s,
            "claude-code",
            Some("sess_ghostty"),
            "Stop",
            Some("Edit"),
            None,
        );
        attach_terminal_to_session(
            &state,
            &rk,
            "claude-code",
            Some("sess_ghostty"),
            TerminalFocusContext {
                focus_url: None,
                term_program: Some("ghostty".into()),
                tty: Some("/dev/ttys010".into()),
                ..Default::default()
            },
        );

        let active: Vec<Value> = list_active_sessions_json(&state)
            .into_iter()
            .filter(|s| s["repoKey"] == rk)
            .collect();
        assert_eq!(active.len(), 2, "parallel Warp and Ghostty sessions must not clobber each other");
        let warp_entry = active.iter().find(|s| s["sessionId"] == "sess_warp").unwrap();
        let ghostty_entry = active.iter().find(|s| s["sessionId"] == "sess_ghostty").unwrap();
        assert_eq!(warp_entry["terminal"]["termProgram"], "WarpTerminal");
        assert_eq!(warp_entry["terminal"]["focusUrl"], "warp://session/1111-2222");
        assert_eq!(ghostty_entry["terminal"]["termProgram"], "ghostty");
        assert!(ghostty_entry["terminal"]["focusUrl"].is_null());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn generic_host_app_isolation_works_for_arbitrary_future_terminals() {
        let alacritty = TerminalFocusContext {
            host_app_path: Some("/Applications/Alacritty.app".into()),
            host_app_name: Some("Alacritty".into()),
            host_pid: Some(42000),
            tty: Some("/dev/ttys010".into()),
            ..Default::default()
        };
        assert!(!should_run_live_pid_fallback(Some(&alacritty)));

        let rio = TerminalFocusContext {
            host_app_path: Some("/Applications/Rio.app".into()),
            host_app_name: Some("Rio".into()),
            host_pid: Some(43000),
            term_program: Some("Rio".into()),
            tty: Some("/dev/ttys012".into()),
            ..Default::default()
        };
        assert!(!should_run_live_pid_fallback(Some(&rio)));

        let warp_no_url = TerminalFocusContext {
            host_app_path: Some("/Applications/Warp.app".into()),
            host_app_name: Some("Warp".into()),
            term_program: Some("WarpTerminal".into()),
            ..Default::default()
        };
        assert!(should_run_live_pid_fallback(Some(&warp_no_url)));

        let discovered_warp = TerminalFocusContext {
            host_app_path: Some("/Applications/Warp.app".into()),
            host_app_name: Some("Warp".into()),
            host_pid: Some(718),
            focus_url: Some("warp://session/dead-beef".into()),
            term_program: Some("WarpTerminal".into()),
            tty: Some("/dev/ttys000".into()),
            ..Default::default()
        };
        let merged = merge_discovered_terminal(Some(alacritty.clone()), discovered_warp).unwrap();
        assert_eq!(
            merged, alacritty,
            "PID fallback must never overwrite an arbitrary host app with another app's URL"
        );
    }

    #[test]
    fn parse_ps_env_terminal_uses_generic_host_app_inside_tmux() {
        let tmux_rio = parse_ps_env_terminal(
            "TERM_PROGRAM=tmux TMUX_PANE=%3",
            "/dev/ttys010".into(),
            Some(engram_core::host_app::HostAppInfo {
                app_path: "/Applications/Rio.app".into(),
                app_name: "Rio".into(),
                host_pid: 55123,
            }),
        );
        assert_eq!(
            tmux_rio.host_app_path.as_deref(),
            Some("/Applications/Rio.app")
        );
        assert_eq!(tmux_rio.host_app_name.as_deref(), Some("Rio"));
        assert_eq!(tmux_rio.host_pid, Some(55123));
        assert_eq!(tmux_rio.term_program.as_deref(), Some("Rio"));
        assert_eq!(tmux_rio.tmux_pane.as_deref(), Some("%3"));
    }

    #[test]
    fn parse_terminal_focus_rejects_engram_app_self() {
        let parsed = parse_terminal_focus(Some(&json!({
            "hostAppPath": "/Applications/Engram.app",
            "hostAppName": "Engram",
            "hostPid": 82219,
            "termProgram": "ghostty",
            "tty": "/dev/ttys010"
        })))
        .expect("should keep non-self terminal fields");
        assert!(parsed.host_app_path.is_none());
        assert!(parsed.host_app_name.is_none());
        assert!(parsed.host_pid.is_none());
        assert_eq!(parsed.term_program.as_deref(), Some("ghostty"));
        assert_eq!(parsed.tty.as_deref(), Some("/dev/ttys010"));

        assert!(!focus_macos_host_app(
            "/Applications/Engram.app",
            "Engram",
            Some(82219),
            "engram"
        ));
    }

    #[test]
    fn active_sessions_track_working_waiting_blocked_and_dedup_live_process() {
        let tmp = std::env::temp_dir().join(format!("engram-session-state-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [17u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });
        let dir_s = tmp.to_string_lossy().to_string();
        let rk = canonical_repo_key(&tmp);

        // Seed an un-sessioned LiveProcess row first.
        record_active_session_from_hook(
            &state,
            &rk,
            &dir_s,
            "antigravity",
            None,
            "LiveProcess",
            None,
            None,
        );
        attach_terminal_to_session(
            &state,
            &rk,
            "antigravity",
            None,
            TerminalFocusContext {
                host_app_path: Some("/Applications/Antigravity.app".into()),
                host_app_name: Some("Antigravity".into()),
                ..Default::default()
            },
        );

        // Hook arrives with a real session_id -> should deduplicate legacy LiveProcess and inherit terminal.
        let _ = state.handle_hook(
            json!({
                "runtime": "antigravity",
                "event": "PreInvocation",
                "session_id": "agy_sess_1",
                "cwd": dir_s,
            })
            .to_string()
            .as_bytes(),
        );
        let list = list_active_sessions_json(&state);
        assert_eq!(list.len(), 1, "un-sessioned LiveProcess phantom row must be deduplicated");
        assert_eq!(list[0]["sessionId"], "agy_sess_1");
        assert_eq!(list[0]["sessionState"], "working");
        assert_eq!(list[0]["terminal"]["hostAppName"], "Antigravity");

        // Stop transitions to waiting with closing summary.
        let _ = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "SessionStart",
                "session_id": "cc_sess_1",
                "cwd": dir_s,
                "terminal": {
                    "hostAppPath": "/Applications/Ghostty.app",
                    "hostAppName": "Ghostty",
                    "hostPid": 12609,
                    "termProgram": "ghostty",
                    "tty": "/dev/ttys010"
                }
            })
            .to_string()
            .as_bytes(),
        );
        let _ = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "Stop",
                "session_id": "cc_sess_1",
                "cwd": dir_s,
                "last_assistant_message": "Finished running all unit tests and updated config."
            })
            .to_string()
            .as_bytes(),
        );
        let list2 = list_active_sessions_json(&state);
        assert_eq!(list2[0]["sessionId"], "cc_sess_1");
        assert_eq!(list2[0]["sessionState"], "waiting");
        assert!(list2[0]["lastSummary"]
            .as_str()
            .unwrap_or("")
            .contains("Finished running all unit tests and updated config."));

        // AskUserQuestion transitions to blocked and sorts ahead of waiting/working.
        let _ = crate::remote_control::handle_permission_hook(
            &state,
            json!({
                "runtime": "claude-code",
                "event": "PreToolUse",
                "tool_name": "AskUserQuestion",
                "session_id": "cc_sess_1",
                "cwd": dir_s,
                "tool_input": {
                    "questions": [{
                        "header": "Deploy target",
                        "question": "Pick staging or production?",
                        "options": [{ "label": "Staging" }, { "label": "Production" }]
                    }]
                },
                "terminal": {
                    "hostAppPath": "/Applications/Engram.app",
                    "hostAppName": "Engram",
                    "hostPid": 99999,
                    "termProgram": "ghostty"
                }
            })
            .to_string()
            .as_bytes(),
            "test-mac",
        );
        let list3 = list_active_sessions_json(&state);
        assert_eq!(list3[0]["sessionId"], "cc_sess_1");
        assert_eq!(list3[0]["sessionState"], "blocked");
        // Existing Ghostty terminal must NOT be overwritten by rejected Engram.app.
        assert_eq!(list3[0]["terminal"]["hostAppName"], "Ghostty");

        // UserPromptSubmit resets blocked back to working and clears lastSummary.
        let _ = state.handle_hook(
            json!({
                "runtime": "claude-code",
                "event": "UserPromptSubmit",
                "session_id": "cc_sess_1",
                "cwd": dir_s,
            })
            .to_string()
            .as_bytes(),
        );
        let list4 = list_active_sessions_json(&state);
        let cc = list4.iter().find(|s| s["sessionId"] == "cc_sess_1").unwrap();
        assert_eq!(cc["sessionState"], "working");
        assert!(cc.get("lastSummary").is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn subagent_filtering_parent_rollup_db_pruning_dedup_expiry_and_dismiss() {
        let tmp = std::env::temp_dir().join(format!("engram-subagent-dedup-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [23u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });
        let dir_s = tmp.to_string_lossy().to_string();
        let rk = canonical_repo_key(&tmp);

        // 1. Seed parent session and ensure child subagent hook folds activity into parent without creating a child card or marking waiting.
        let _ = state.handle_hook(
            json!({
                "runtime": "antigravity",
                "event": "PreInvocation",
                "session_id": "parent_conv",
                "cwd": dir_s,
            })
            .to_string()
            .as_bytes(),
        );
        let _ = state.handle_hook(
            json!({
                "runtime": "antigravity",
                "event": "PreInvocation",
                "session_id": "child_conv",
                "parent_conversation_id": "parent_conv",
                "nesting_depth": 1,
                "cwd": dir_s,
            })
            .to_string()
            .as_bytes(),
        );
        let _ = state.handle_hook(
            json!({
                "runtime": "antigravity",
                "event": "Stop",
                "session_id": "child_conv",
                "is_subagent": true,
                "parent_conversation_id": "parent_conv",
                "cwd": dir_s,
                "last_assistant_message": "Stream A implementation complete; summary reported to parent agent."
            })
            .to_string()
            .as_bytes(),
        );
        let after_sub = list_active_sessions_json(&state);
        assert_eq!(after_sub.len(), 1, "subagent must not spawn its own live card");
        assert_eq!(after_sub[0]["sessionId"], "parent_conv");
        assert_eq!(after_sub[0]["sessionState"], "working");
        assert!(after_sub[0].get("lastSummary").is_none());

        // 2. DB subagent detection & pruning (supports both conversation_summaries columns and conversation_parents table).
        let db_path = tmp.join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id text PRIMARY KEY,
                parent_conversation_id text NOT NULL DEFAULT '',
                nesting_depth integer NOT NULL DEFAULT 0,
                agent_name text NOT NULL DEFAULT '',
                killed numeric NOT NULL DEFAULT 0,
                not_fully_idle numeric NOT NULL DEFAULT 0,
                status text NOT NULL DEFAULT '',
                last_modified_time datetime NOT NULL
            );
            CREATE TABLE conversation_parents (
                conversation_id text PRIMARY KEY,
                parent_id text NOT NULL
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('db_child', 'parent_conv', 1, 'self', 0, 0, 'CASCADE_RUN_STATUS_IDLE', datetime('now'))",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('killed_conv', '', 0, '', 1, 0, 'CASCADE_RUN_STATUS_IDLE', datetime('now'))",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_parents VALUES ('parent_table_child', 'parent_conv')",
            [],
        )
        .unwrap();

        assert_eq!(
            detect_subagent_in_antigravity_db(&db_path, "db_child"),
            SubagentResolution {
                is_subagent: true,
                parent_session_id: Some("parent_conv".into()),
            }
        );
        assert_eq!(
            detect_subagent_in_antigravity_db(&db_path, "parent_table_child"),
            SubagentResolution {
                is_subagent: true,
                parent_session_id: Some("parent_conv".into()),
            }
        );
        assert!(!detect_subagent_in_antigravity_db(&db_path, "parent_conv").is_subagent);

        for sid in ["db_child", "killed_conv", "parent_table_child"] {
            record_active_session_from_hook(&state, &rk, &dir_s, "antigravity", Some(sid), "LiveProcess", None, None);
        }
        prune_antigravity_sessions_against_db(&state, &db_path, now_ms());
        let after_prune = list_active_sessions_json(&state);
        assert_eq!(after_prune.len(), 1);
        assert_eq!(after_prune[0]["sessionId"], "parent_conv");

        // 3. Duplicate waiting summaries collapse to the newest one, while non-question waiting expires at 3 minutes.
        record_active_session_from_hook(&state, &rk, &dir_s, "claude-code", Some("w1"), "Stop", None, None);
        update_active_session_state(&state, &rk, "claude-code", Some("w1"), "waiting", Some("All tests passed cleanly.".into()), false);
        record_active_session_from_hook(&state, &rk, &dir_s, "claude-code", Some("w2"), "Stop", None, None);
        update_active_session_state(&state, &rk, "claude-code", Some("w2"), "waiting", Some("all tests passed cleanly.".into()), false);
        record_active_session_from_hook(&state, &rk, &dir_s, "claude-code", Some("q1"), "Stop", None, None);
        update_active_session_state(&state, &rk, "claude-code", Some("q1"), "waiting", Some("Should I push to main?".into()), false);
        {
            let mut g = state.active_sessions.lock().unwrap();
            let old = now_ms() - WAITING_SUMMARY_WINDOW_MS - 5_000;
            g.get_mut(&active_session_key(&rk, "claude-code", Some("w2"))).unwrap().last_seen_ms = old;
            g.get_mut(&active_session_key(&rk, "claude-code", Some("w1"))).unwrap().last_seen_ms = old - 1_000;
            g.get_mut(&active_session_key(&rk, "claude-code", Some("q1"))).unwrap().last_seen_ms = old;
        }
        let after_expiry = list_active_sessions_json(&state);
        assert!(after_expiry.iter().any(|s| s["sessionId"] == "q1"), "question waiting session stays visible");
        assert!(!after_expiry.iter().any(|s| s["sessionId"] == "w1" || s["sessionId"] == "w2"), "stale non-question waiting cards expire");

        // Fresh duplicate waiting cards collapse to newest.
        record_active_session_from_hook(&state, &rk, &dir_s, "claude-code", Some("dup1"), "Stop", None, None);
        update_active_session_state(&state, &rk, "claude-code", Some("dup1"), "waiting", Some("Done.".into()), false);
        record_active_session_from_hook(&state, &rk, &dir_s, "claude-code", Some("dup2"), "Stop", None, None);
        update_active_session_state(&state, &rk, "claude-code", Some("dup2"), "waiting", Some("done.".into()), false);
        let after_dup = list_active_sessions_json(&state);
        let dup_ids: Vec<&str> = after_dup
            .iter()
            .filter_map(|s| s["sessionId"].as_str())
            .filter(|id| *id == "dup1" || *id == "dup2")
            .collect();
        assert_eq!(dup_ids, vec!["dup2"]);

        // 4. Dismiss hides waiting/single sessions until a strictly newer hook arrives.
        let dismissed_waiting = dismiss_active_sessions(&state, Some("waiting"), None, None, None);
        assert!(dismissed_waiting >= 2);
        let after_dismiss = list_active_sessions_json(&state);
        assert_eq!(after_dismiss.len(), 1);
        assert_eq!(after_dismiss[0]["sessionId"], "parent_conv");

        let dismissed_parent = dismiss_active_sessions(&state, None, Some(&rk), Some("antigravity"), Some("parent_conv"));
        assert_eq!(dismissed_parent, 1);
        assert!(list_active_sessions_json(&state).is_empty());

        record_active_session_from_hook(&state, &rk, &dir_s, "antigravity", Some("parent_conv"), "PreInvocation", None, None);
        let revived = list_active_sessions_json(&state);
        assert_eq!(revived.len(), 1);
        assert_eq!(revived[0]["sessionId"], "parent_conv");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn t3_code_runtime_aliases_share_the_same_label() {
        for alias in ["t3", "t3code", "t3-code", " T3Code "] {
            assert_eq!(normalize_runtime_id(alias), "t3-code");
            assert_eq!(runtime_display_label(alias), "T3 Code");
        }
    }

    #[test]
    fn t3_discovery_rejects_stale_untrusted_and_inactive_threads() {
        let now = now_ms();
        let project = Path::new("/test/workspace");
        let parse = |raw: &[u8]| {
            parse_t3_threads(
                raw,
                Some(("p", project)),
                Path::new("/test"),
                Path::new("/data"),
                now,
            )
        };
        assert!(parse(b"not json").is_none());
        let rows = json!({"threads": [
            {"projectId":"p", "threadId":"--help", "status":"running"},
            {"projectId":"p", "threadId":"t1", "status":"running", "readOnly":true},
            {"projectId":"p", "threadId":"t2", "status":"completed"},
            {"projectId":"p", "threadId":"t3", "status":"running", "archivedAt":"2026-01-01"},
            {"projectId":"p", "threadId":"t4", "status":"idle", "updatedAtMs":now - ACTIVE_SESSION_WINDOW_MS - 1},
            {"projectId":"q", "threadId":"t5", "status":"running"},
            {"projectId":"p", "threadId":"t6", "status":"running", "waitingForInput":true,
             "updatedAt":crate::remote_control::format_utc_iso_ms(now), "title":"Bearer abcdefghijklmnopqrstuvwxyz"}
        ]});
        let sessions = parse(&serde_json::to_vec(&rows).unwrap()).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id.as_deref(), Some("t6"));
        assert_eq!(sessions[0].session_state, "waiting");
        assert_eq!(sessions[0].last_seen_ms, now);
        assert_eq!(
            sessions[0].last_summary.as_deref(),
            Some("Bearer REDACTED_TOKEN")
        );
    }

    #[test]
    fn discovery_child_timeout_and_output_limit_are_enforced() {
        let start = Instant::now();
        assert!(
            bounded_command_output(
                Command::new("/bin/sh").args(["-c", "sleep 5 & wait"]),
                Duration::from_millis(80),
                256,
            )
            .is_none()
        );
        assert!(start.elapsed() < Duration::from_millis(1500));
        assert!(
            bounded_command_output(
                Command::new("/bin/echo").arg("oversized"),
                Duration::from_secs(1),
                4,
            )
            .is_none()
        );
        // Nonzero exit (such as `lsof` when one PID vanishes) preserves valid partial stdout.
        let partial = bounded_command_output_allowing_nonzero(
            Command::new("/bin/sh").args(["-c", "printf 'p123\\nn/tmp\\n'; exit 1"]),
            Duration::from_secs(1),
            256,
        )
        .expect("partial stdout preserved");
        assert_eq!(String::from_utf8_lossy(&partial), "p123\nn/tmp\n");
    }

    #[test]
    fn t3_cli_discovery_and_steering_are_bound_to_the_listed_workspace() {
        use crate::remote_control::{SteerDispatchMode, enqueue_steer_note_detailed};
        use std::os::unix::fs::PermissionsExt;

        // Re-exec with a private HOME and PATH so no installed CLI or real
        // conversation can be used, even when tests run in parallel.
        const CHILD: &str = "ENGRAMD_TEST_T3_HOME";
        let Some(home) = std::env::var_os(CHILD).map(PathBuf::from) else {
            let tmp = std::env::temp_dir().join(format!("engram-t3-{}", rand::random::<u64>()));
            fs::create_dir(&tmp).unwrap();
            let home = tmp.canonicalize().unwrap();
            let bin = home.join(".t3/bin");
            fs::create_dir_all(&bin).unwrap();
            fs::create_dir_all(home.join(".t3/userdata")).unwrap();
            fs::create_dir(home.join("project")).unwrap();
            fs::create_dir(home.join(".codex")).unwrap();
            fs::write(home.join(".codex/auth.json"), "{}").unwrap();
            fs::write(
                bin.join("codex"),
                r#"#!/bin/sh
while [ ! -e "$HOME/overview-returned" ]; do /bin/sleep 0.02; done
echo '{"id":2,"result":{}}'
"#,
            )
            .unwrap();
            fs::set_permissions(bin.join("codex"), fs::Permissions::from_mode(0o700)).unwrap();
            fs::write(
                bin.join("t3"),
                r#"#!/bin/sh
set -eu
[ "$EDITH_NO_WRAP" = 1 ] && [ "$PWD" = "$HOME/project" ] || exit 1
if [ "$*" = "thread list --json" ]; then
  [ ! -e "$HOME/fail-t3-list" ] || exit 1
  echo '[{"projectId":"p","threadId":"id-1","title":"Implement feature","status":"running"}]'
elif [ "$#" = 4 ] && [ "$1 $2 $3" = "thread send id-1" ]; then
  printf '%s' "$4" > "$HOME/delivered"
else
  exit 1
fi
"#,
            )
            .unwrap();
            fs::set_permissions(bin.join("t3"), fs::Permissions::from_mode(0o700)).unwrap();
            let conn =
                rusqlite::Connection::open(home.join(".t3/userdata/statev2.sqlite")).unwrap();
            conn.execute_batch(
                "CREATE TABLE projection_projects(project_id, workspace_root, archived_at, deleted_at);
                 CREATE TABLE orchestration_v2_projection_threads(project_id, updated_at, archived_at, deleted_at);",
            ).unwrap();
            conn.execute(
                "INSERT INTO projection_projects VALUES ('p', ?1, NULL, NULL)",
                [home.join("project").to_str().unwrap()],
            )
            .unwrap();
            drop(conn);
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "handoff::tests::t3_cli_discovery_and_steering_are_bound_to_the_listed_workspace"])
                .env(CHILD, &home)
                .env("HOME", &home)
                .env("ENGRAM_DEVICE_NAME", "Studio.lan")
                .env("PATH", bin)
                .status().unwrap();
            fs::remove_dir_all(tmp).unwrap();
            assert!(status.success());
            return;
        };
        assert_eq!(crate::host_catalog::home_dir().as_ref(), Some(&home));
        assert_eq!(
            crate::catalog::t3_binary(&home),
            Some(home.join(".t3/bin/t3"))
        );
        let state = isolated_handoff_state(home.join("daemon"));
        scan_t3_sessions(&state);
        // A slow quota CLI must not delay the first overview. It cannot
        // return any usage until the HTTP handler has returned to this test.
        let start = Instant::now();
        let (status, body) =
            crate::admin::handle_admin_request(&state, "GET", "/admin/overview", &[]);
        fs::write(home.join("overview-returned"), "").unwrap();
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_eq!(status, 200);
        assert_eq!(body["daemon"]["computerName"], "Studio");
        let agents = body["localAgents"].as_array().unwrap();
        let t3 = agents.iter().find(|a| a["harness"] == "t3-code").unwrap();
        assert_eq!(t3["group"], "coding");
        assert_eq!(t3["launchMode"], "ide_workspace");
        let rows = body["activeSessions"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["label"], "T3 Code");
        let repo = rows[0]["repoKey"].as_str().unwrap();
        let send = |sid, rk, tainted| {
            enqueue_steer_note_detailed(
                &state,
                Some("t3"),
                Some(sid),
                Some(rk),
                None,
                "Check '$HOME' & continue",
                false,
                tainted,
                None,
            )
        };
        assert!(send("id-1", repo, true).is_none());
        assert!(send("id-1", "/another/project", false).is_none());
        assert!(send("--help", repo, false).is_none());
        assert!(send("unlisted", repo, false).is_none());
        assert_eq!(
            send("id-1", repo, false).unwrap().mode,
            SteerDispatchMode::DispatchedT3Send
        );
        let deadline = Instant::now() + Duration::from_secs(3);
        let audit = state.data_dir.join(crate::host_catalog::AUDIT_FILE);
        while !audit.exists() || state.cloud_overview.lock().unwrap().agent_usage.is_empty() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            fs::read_to_string(home.join("delivered"))
                .unwrap()
                .ends_with("Check '$HOME' & continue")
        );
        assert!(!fs::read_to_string(audit).unwrap().contains("continue"));
        assert!(state.pending_steers.lock().unwrap().is_empty());

        // A transient `t3 thread list` failure must not wipe previously discovered
        // live sessions or break steering for that project.
        fs::write(home.join("fail-t3-list"), "").unwrap();
        scan_t3_sessions(&state);
        assert!(
            state
                .active_sessions
                .lock()
                .unwrap()
                .values()
                .any(|s| s.runtime == "t3-code" && s.session_id.as_deref() == Some("id-1"))
        );
        assert!(t3_thread_binary(&state, "id-1", repo).is_some());
    }

    #[test]
    fn recognizes_muse_muse_code_and_instinct_runtimes_and_processes() {
        assert_eq!(normalize_runtime_id("Meta Muse"), "muse");
        assert_eq!(normalize_runtime_id("muse_code"), "muse-code");
        assert_eq!(normalize_runtime_id("Instinct"), "instinct");
        assert_eq!(runtime_display_label("muse"), "Muse");
        assert_eq!(runtime_display_label("muse-code"), "Muse Code");
        assert_eq!(runtime_display_label("instinct"), "Instinct");
        assert_eq!(classify_os_agent_process("muse", "muse exec --json"), Some("muse-code"));
        assert_eq!(classify_os_agent_process("muse", "muse mcp list"), None);
        assert_eq!(classify_os_agent_process("muse", "muse --version"), None);
        let cat = current_catalog(&Arc::new(HubState {
            data_dir: std::env::temp_dir().join("engram-muse-cat"),
            credentials: CredentialStore::new_isolated_for_test(std::env::temp_dir().join("engram-muse-cat")),
            store: EncryptedLocalStore::open(
                &std::env::temp_dir().join(format!("engram-muse-cat-{}.sqlite", std::process::id())),
                [7u8; 32],
            ).unwrap(),
            socket_path: std::env::temp_dir().join("engram-muse-cat.sock"),
            http_port: None,
            local_secret: "secret".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        }), None);
        assert!(cat.harnesses.iter().any(|h| h.harness == "muse-code"));
        let _ = fs::remove_file(std::env::temp_dir().join(format!("engram-muse-cat-{}.sqlite", std::process::id())));
    }

    #[test]
    fn resolves_claude_sid_from_args_and_recent_jsonl() {
        assert_eq!(
            extract_claude_sid_from_args("claude --session-id c1f09c1a-6d0f-4298-95b2-fc7d39e7f2e0 --model opus").as_deref(),
            Some("c1f09c1a-6d0f-4298-95b2-fc7d39e7f2e0")
        );
        assert_eq!(
            extract_claude_sid_from_args("claude --resume /Users/dev/.claude/projects/-repo/df8a34ea-6a2c-4e5c-bf5e-e5e9596d6105.jsonl").as_deref(),
            Some("df8a34ea-6a2c-4e5c-bf5e-e5e9596d6105")
        );
        assert_eq!(extract_claude_sid_from_args("claude --session-id ../escape"), None);

        let tmp = std::env::temp_dir().join(format!("engram-cc-sid-{}-{}", std::process::id(), rand::random::<u64>()));
        let proj = tmp.join(".claude/projects/-Users-dev-myapp");
        fs::create_dir_all(&proj).unwrap();
        let file = proj.join("aabbccdd-1122-3344-5566-77889900aabb.jsonl");
        fs::write(&file, "{}\n").unwrap();
        let found = lookup_recent_claude_sid_for_cwd(&tmp, "/Users/dev/myapp", now_ms());
        assert_eq!(found.as_deref(), Some("aabbccdd-1122-3344-5566-77889900aabb"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn codex_thread_lookup_excludes_guardian_and_subagent_threads() {
        let tmp = std::env::temp_dir().join(format!(
            "engram-codex-threads-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let db = tmp.join("state_5.sqlite");
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                cwd TEXT NOT NULL,
                title TEXT NOT NULL,
                source TEXT NOT NULL,
                archived INTEGER NOT NULL DEFAULT 0,
                attached_thread_parent_id TEXT,
                updated_at INTEGER NOT NULL
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads VALUES ('user-root', '/Users/dev/commerce', 'Map app flow', 'vscode', 0, NULL, 100)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads VALUES ('guardian-1', '/Users/dev/commerce', 'Guardian review', '{\"subagent\":{\"other\":\"guardian\"}}', 0, NULL, 300)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads VALUES ('subagent-1', '/Users/dev/commerce', 'Helper', '{\"subagent\":{\"thread_spawn\":{\"parent_thread_id\":\"user-root\"}}}', 0, NULL, 250)",
            [],
        )
        .unwrap();
        drop(conn);

        let found = lookup_codex_threads_by_cwd_at(&db);
        let rk = canonical_repo_key(Path::new("/Users/dev/commerce"));
        let (tid, title) = found.get(&rk).expect("root thread returned");
        assert_eq!(tid, "user-root");
        assert_eq!(title.as_deref(), Some("Map app flow"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
