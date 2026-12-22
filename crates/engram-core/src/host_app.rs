use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::process::Command;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostAppInfo {
    pub app_path: String,
    pub app_name: String,
    pub host_pid: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AncestorTerminalInfo {
    pub host_app: Option<HostAppInfo>,
    pub tty: Option<String>,
}

fn has_control_chars(s: &str) -> bool {
    s.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}')
}

/// Skip hook wrappers in both current and legacy bundles during host discovery.
pub fn is_self_engram_app(app_path: &str, app_name: &str) -> bool {
    let name = app_name.trim();
    let bundle = Path::new(app_path.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    ["Edith", "Engram"]
        .iter()
        .any(|s| name.eq_ignore_ascii_case(s))
        || ["Edith.app", "Engram.app"]
            .iter()
            .any(|s| bundle.eq_ignore_ascii_case(s) || name.eq_ignore_ascii_case(s))
}

/// Validates and extracts `(app_path, app_name)` from a macOS `.app/Contents/...` executable path.
/// Uses the *first* `.app/Contents/` segment so nested helpers (e.g. `Foo.app/Contents/Frameworks/Foo Helper.app/Contents/...`)
/// resolve to the outermost parent `.app` bundle.
pub fn extract_macos_app_bundle_path(comm: &str) -> Option<(String, String)> {
    let trimmed = comm.trim();
    if !trimmed.starts_with('/') || has_control_chars(trimmed) {
        return None;
    }
    let idx = trimmed.find(".app/Contents/")?;
    let app_path = &trimmed[..idx + 4];
    if app_path.len() > 240 {
        return None;
    }
    if Path::new(app_path)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return None;
    }
    let app_name = Path::new(app_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 80 && !has_control_chars(s))?
        .to_string();
    Some((app_path.to_string(), app_name))
}

fn next_ws_token(s: &str) -> Option<(&str, &str)> {
    let trimmed = s.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.find(char::is_whitespace) {
        Some(idx) => Some((&trimmed[..idx], trimmed[idx..].trim_start())),
        None => Some((trimmed, "")),
    }
}

fn normalize_tty(raw: &str) -> Option<String> {
    let tty = raw.trim();
    if tty.is_empty() || tty == "??" || tty == "?" {
        return None;
    }
    if tty.starts_with("/dev/") {
        Some(tty.to_string())
    } else {
        Some(format!("/dev/{tty}"))
    }
}

/// Parses one line of `ps -o ppid=,tty=,comm=` preserving whitespace inside `comm`.
pub fn parse_ps_ppid_tty_comm(line: &str) -> Option<(u32, Option<String>, String)> {
    let (ppid_s, rest) = next_ws_token(line)?;
    let ppid: u32 = ppid_s.parse().ok()?;
    let (tty_s, comm_rest) = next_ws_token(rest)?;
    let comm = comm_rest.trim().to_string();
    Some((ppid, normalize_tty(tty_s), comm))
}

/// Parses one line of `ps -Ao pid=,ppid=,tty=,comm=` preserving whitespace inside `comm`.
pub fn parse_ps_pid_ppid_tty_comm(line: &str) -> Option<(u32, u32, Option<String>, String)> {
    let (pid_s, rest) = next_ws_token(line)?;
    let pid: u32 = pid_s.parse().ok()?;
    let (ppid_s, rest2) = next_ws_token(rest)?;
    let ppid: u32 = ppid_s.parse().ok()?;
    let (tty_s, comm_rest) = next_ws_token(rest2)?;
    let comm = comm_rest.trim().to_string();
    Some((pid, ppid, normalize_tty(tty_s), comm))
}

/// Walks an in-memory `pid -> (ppid, comm)` process table to find the enclosing macOS `.app` bundle
/// and the root GUI PID inside that bundle.
pub fn resolve_host_app_in_process_table(
    table: &HashMap<u32, (u32, String)>,
    start_pid: u32,
) -> Option<HostAppInfo> {
    let mut pid = start_pid;
    let mut visited = HashSet::new();
    let mut matched: Option<HostAppInfo> = None;

    for _ in 0..16 {
        if pid == 0 || !visited.insert(pid) {
            break;
        }
        let Some((ppid, comm)) = table.get(&pid) else {
            break;
        };
        if let Some((app_path, app_name)) = extract_macos_app_bundle_path(comm) {
            if !is_self_engram_app(&app_path, &app_name) {
                match &mut matched {
                    None => {
                        matched = Some(HostAppInfo {
                            app_path,
                            app_name,
                            host_pid: pid,
                        });
                    }
                    Some(cur) if cur.app_path.eq_ignore_ascii_case(&app_path) => {
                        cur.host_pid = pid;
                    }
                    Some(_) => break,
                }
            }
        } else if matched.is_some() {
            break;
        }
        if *ppid <= 1 || *ppid == pid {
            break;
        }
        pid = *ppid;
    }
    matched
}

fn query_ps_ppid_tty_comm(pid: u32) -> Option<(u32, Option<String>, String)> {
    let out = Command::new("ps")
        .args(["-o", "ppid=,tty=,comm=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().find(|l| !l.trim().is_empty())?;
    parse_ps_ppid_tty_comm(line)
}

fn walk_ancestor_host_and_tty_live(start_pid: u32) -> AncestorTerminalInfo {
    let mut info = AncestorTerminalInfo::default();
    let mut pid = start_pid;
    let mut visited = HashSet::new();

    for _ in 0..16 {
        if pid == 0 || !visited.insert(pid) {
            break;
        }
        let Some((ppid, tty, comm)) = query_ps_ppid_tty_comm(pid) else {
            break;
        };
        if info.tty.is_none() {
            info.tty = tty;
        }
        if let Some((app_path, app_name)) = extract_macos_app_bundle_path(&comm) {
            if !is_self_engram_app(&app_path, &app_name) {
                match &mut info.host_app {
                    None => {
                        info.host_app = Some(HostAppInfo {
                            app_path,
                            app_name,
                            host_pid: pid,
                        });
                    }
                    Some(cur) if cur.app_path.eq_ignore_ascii_case(&app_path) => {
                        cur.host_pid = pid;
                    }
                    Some(_) => break,
                }
            }
        } else if info.host_app.is_some() {
            break;
        }
        if ppid <= 1 || ppid == pid {
            break;
        }
        pid = ppid;
    }
    info
}

/// Resolves the macOS `.app` currently displaying a tmux pane via the attached tmux client's PID.
pub fn discover_host_app_for_tmux_pane(tmux_pane: &str) -> Option<HostAppInfo> {
    let clean = tmux_pane.trim();
    if clean.is_empty() || clean.len() > 64 || has_control_chars(clean) {
        return None;
    }
    let out = Command::new("tmux")
        .args(["display-message", "-p", "-t", clean, "#{client_pid}"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let client_pid: u32 = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())?
        .parse()
        .ok()?;
    if client_pid <= 1 {
        return None;
    }
    walk_ancestor_host_and_tty_live(client_pid).host_app
}

/// Walks the process tree upward from `start_pid` once to discover both the enclosing macOS `.app`
/// bundle and ancestor TTY, falling back to the attached tmux client when inside tmux.
pub fn discover_ancestor_host_and_tty(
    start_pid: u32,
    tmux_pane: Option<&str>,
) -> AncestorTerminalInfo {
    let mut info = walk_ancestor_host_and_tty_live(start_pid);
    if info.host_app.is_none() {
        if let Some(pane) = tmux_pane {
            info.host_app = discover_host_app_for_tmux_pane(pane);
        }
    }
    info
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_macos_app_bundle_path_handles_standard_spaces_nested_helpers_and_rejects_invalid() {
        assert_eq!(
            extract_macos_app_bundle_path("/Applications/Ghostty.app/Contents/MacOS/ghostty"),
            Some(("/Applications/Ghostty.app".into(), "Ghostty".into()))
        );
        assert_eq!(
            extract_macos_app_bundle_path("/Applications/Rio.app/Contents/MacOS/rio"),
            Some(("/Applications/Rio.app".into(), "Rio".into()))
        );
        assert_eq!(
            extract_macos_app_bundle_path(
                "/Applications/Visual Studio Code.app/Contents/MacOS/Electron"
            ),
            Some((
                "/Applications/Visual Studio Code.app".into(),
                "Visual Studio Code".into()
            ))
        );
        assert_eq!(
            extract_macos_app_bundle_path(
                "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)"
            ),
            Some(("/Applications/Cursor.app".into(), "Cursor".into()))
        );
        assert_eq!(
            extract_macos_app_bundle_path(
                "/Users/ani/Applications/Alacritty.app/Contents/MacOS/alacritty"
            ),
            Some((
                "/Users/ani/Applications/Alacritty.app".into(),
                "Alacritty".into()
            ))
        );
        assert_eq!(extract_macos_app_bundle_path("/usr/bin/zsh"), None);
        assert_eq!(
            extract_macos_app_bundle_path("/Applications/../Evil.app/Contents/MacOS/x"),
            None
        );
    }

    #[test]
    fn parses_ps_output_with_spaces_in_comm() {
        let row = parse_ps_ppid_tty_comm(
            "  925 ttys002  /Applications/Visual Studio Code.app/Contents/MacOS/Electron",
        )
        .unwrap();
        assert_eq!(row.0, 925);
        assert_eq!(row.1.as_deref(), Some("/dev/ttys002"));
        assert_eq!(
            row.2,
            "/Applications/Visual Studio Code.app/Contents/MacOS/Electron"
        );

        let full = parse_ps_pid_ppid_tty_comm(
            " 12742   925 ??       /Users/ani/Applications/My Terminal.app/Contents/MacOS/term",
        )
        .unwrap();
        assert_eq!(full.0, 12742);
        assert_eq!(full.1, 925);
        assert_eq!(full.2, None);
        assert_eq!(
            full.3,
            "/Users/ani/Applications/My Terminal.app/Contents/MacOS/term"
        );
    }

    #[test]
    fn resolve_host_app_walks_to_outermost_root_gui_pid() {
        let mut table = HashMap::new();
        table.insert(96138, (95929, "claude".into()));
        table.insert(95929, (925, "-zsh".into()));
        table.insert(925, (718, "/Applications/Warp.app/Contents/MacOS/stable".into()));
        table.insert(718, (1, "/Applications/Warp.app/Contents/MacOS/stable".into()));

        assert_eq!(
            resolve_host_app_in_process_table(&table, 96138),
            Some(HostAppInfo {
                app_path: "/Applications/Warp.app".into(),
                app_name: "Warp".into(),
                host_pid: 718,
            })
        );

        table.insert(12742, (12732, "/Users/ani/.local/bin/claude".into()));
        table.insert(12732, (12718, "/bin/zsh".into()));
        table.insert(12718, (12609, "/usr/bin/login".into()));
        table.insert(12609, (1, "/Applications/Rio.app/Contents/MacOS/rio".into()));

        assert_eq!(
            resolve_host_app_in_process_table(&table, 12742),
            Some(HostAppInfo {
                app_path: "/Applications/Rio.app".into(),
                app_name: "Rio".into(),
                host_pid: 12609,
            })
        );
    }

    #[test]
    fn recognizes_current_and_legacy_bundle_names_and_paths() {
        for name in ["Edith", "Engram"] {
            assert!(is_self_engram_app("", name));
            assert!(is_self_engram_app("", &format!("{name}.app")));
            assert!(is_self_engram_app(&format!("/Applications/{name}.app"), ""));
            assert!(is_self_engram_app(
                &format!(" /Users/ani/Applications/{}.app/ ", name.to_lowercase()),
                "Other"
            ));
        }
        assert!(!is_self_engram_app(
            "/Applications/Edith Helper.app",
            "Edith Helper"
        ));
        assert!(!is_self_engram_app("/Applications/Ghostty.app", "Ghostty"));
    }

    #[test]
    fn resolve_host_app_skips_engram_app_hook_wrapper() {
        let mut table = HashMap::new();
        table.insert(
            82219,
            (12742, "/Applications/Edith.app/Contents/MacOS/engram-hook".into()),
        );
        table.insert(12742, (12732, "claude".into()));
        table.insert(12732, (12609, "/bin/zsh".into()));
        table.insert(12609, (1, "/Applications/Ghostty.app/Contents/MacOS/ghostty".into()));

        assert_eq!(
            resolve_host_app_in_process_table(&table, 82219),
            Some(HostAppInfo {
                app_path: "/Applications/Ghostty.app".into(),
                app_name: "Ghostty".into(),
                host_pid: 12609,
            })
        );

        table.insert(
            99111,
            (96138, "/Applications/Engram.app/Contents/MacOS/engram-hook".into()),
        );
        table.insert(96138, (95929, "claude".into()));
        table.insert(95929, (925, "-zsh".into()));
        table.insert(925, (718, "/Applications/Warp.app/Contents/MacOS/stable".into()));
        table.insert(718, (1, "/Applications/Warp.app/Contents/MacOS/stable".into()));

        assert_eq!(
            resolve_host_app_in_process_table(&table, 99111),
            Some(HostAppInfo {
                app_path: "/Applications/Warp.app".into(),
                app_name: "Warp".into(),
                host_pid: 718,
            })
        );
    }
}
