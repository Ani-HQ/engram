//! `engramd wrap`: transparent POSIX shims in `~/.edith/bin` that run
//! interactive agent sessions inside a detached PTY holder, so the same
//! session is visible from a paired phone. The wrapper always fails open:
//! anything unexpected execs the real binary untouched.

use crate::host_catalog::{self, SHIM_MARKER, SPAWN_AGENTS, spawn_agent};
use crate::live_control::{self, LiveResult};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::{self, IsTerminal, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub const RC_BEGIN: &str = "# >>> edith wrap >>>";
pub const RC_END: &str = "# <<< edith wrap <<<";
const RC_BODY: &str = "case \":$PATH:\" in *\":$HOME/.edith/bin:\"*) ;; *) export PATH=\"$HOME/.edith/bin:$PATH\" ;; esac";

/// Only `@ID@`, `@ENGRAMD@`, `@SUBCMDS@` and `@FLAGS@` are substituted, all
/// from compile-time tables or a validated, single-quoted absolute path.
const SHIM_TEMPLATE: &str = r#"#!/bin/sh
# edith-shim v1 agent=@ID@ (managed by `engramd wrap`; do not edit)
_edith_dir="${HOME}/.edith/bin"
_edith_canon=$(cd -P -- "$_edith_dir" 2>/dev/null && pwd -P || printf '%s' "$_edith_dir")
_edith_p=; _edith_ifs=$IFS; IFS=:; set -f
for _edith_d in $PATH; do
  case "$_edith_d" in
    "$_edith_dir"|"$_edith_dir/"|"") continue ;;
    "~/"*) _edith_d="${HOME}/${_edith_d#\~/}" ;;
  esac
  _edith_dc=$(cd -P -- "$_edith_d" 2>/dev/null && pwd -P || printf '%s' "$_edith_d")
  if [ "$_edith_dc" = "$_edith_canon" ] || [ "$_edith_dc" = "$_edith_dir" ]; then
    continue
  fi
  _edith_p="${_edith_p:+$_edith_p:}$_edith_d"
done
set +f; IFS=$_edith_ifs; PATH=$_edith_p; export PATH
_edith_real=$(command -v @ID@ 2>/dev/null) || { echo "edith: @ID@ not found on PATH" >&2; exit 127; }
case "$_edith_real" in /*) ;; *) echo "edith: @ID@ did not resolve to an absolute path" >&2; exit 127 ;; esac
if head -n 3 "$_edith_real" 2>/dev/null | grep -Fq 'edith-shim'; then
  echo "edith: @ID@ resolved to an edith shim; refusing to recurse" >&2
  exit 127
fi
unset _edith_p _edith_d _edith_dc _edith_ifs _edith_dir _edith_canon
# Recursion guard, explicit opt-out, and TTY check: run the real binary untouched.
if [ "${EDITH_WRAPPED:-}" = 1 ] || [ "${EDITH_NO_WRAP:-}" = 1 ] || ! [ -t 0 ] || ! [ -t 1 ]; then
  exec "$_edith_real" "$@"
fi
# Non-interactive invocations bypass. Subcommands are matched on $1 only, flags anywhere before "--".
case "${1:-}" in @SUBCMDS@) exec "$_edith_real" "$@" ;; esac
for _edith_a in "$@"; do
  case "$_edith_a" in --) break ;; @FLAGS@) exec "$_edith_real" "$@" ;; esac
done
EDITH_WRAPPED=1; export EDITH_WRAPPED
exec '@ENGRAMD@' wrap exec @ID@ -- "$_edith_real" "$@"
"#;

const BASE_SUBCMDS: &[&str] = &["help", "version", "completion", "completions"];
const BASE_FLAGS: &[&str] = &[
    "-p",
    "--print",
    "--version",
    "-v",
    "-V",
    "--help",
    "-h",
    "--output-format",
    "--output-format=*",
    "--input-format",
    "--input-format=*",
    "--json",
];

/// Per-agent non-interactive bypass lists (shell-safe literals only).
pub fn bypass(id: &str) -> (Vec<&'static str>, Vec<&'static str>) {
    let mut subcmds = BASE_SUBCMDS.to_vec();
    let mut flags = BASE_FLAGS.to_vec();
    match id {
        "claude" => subcmds.extend([
            "mcp",
            "config",
            "update",
            "doctor",
            "install",
            "setup-token",
            "migrate-installer",
        ]),
        "codex" => {
            subcmds.extend([
                "exec",
                "e",
                "login",
                "logout",
                "mcp",
                "mcp-server",
                "app-server",
                "apply",
                "a",
                "debug",
                "proto",
                "cloud",
            ]);
            // codex -p is --profile, which is interactive.
            flags.retain(|f| *f != "-p");
        }
        "gemini" => {
            subcmds.extend(["mcp", "extensions"]);
            flags.extend(["--prompt", "--prompt=*"]);
        }
        "agy" => {
            subcmds.extend([
                "acp",
                "agent",
                "agents",
                "changelog",
                "conversations",
                "install",
                "login",
                "logout",
                "mcp",
                "mic-serve",
                "models",
                "plugin",
                "plugins",
                "remote-control",
                "server",
                "update",
                "usage",
            ]);
            flags.extend(["--prompt", "--prompt=*"]);
        }
        "cursor-agent" => {
            flags.extend(["--list-models", "--mode", "--mode=*", "--plan"]);
        }
        "opencode" => subcmds.extend(["run", "serve", "mcp"]),
        "aider" => flags.extend(["--message", "--message=*", "-m", "--message-file", "--yes-always"]),
        _ => {}
    }
    (subcmds, flags)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WrapError {
    InvalidAction,
    UnknownAgent,
    UnsafeDirectory,
    Io,
}

impl WrapError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidAction => "invalid_action",
            Self::UnknownAgent => "unknown_agent",
            Self::UnsafeDirectory => "unsafe_directory",
            Self::Io => "io_error",
        }
    }

    pub fn status(self) -> u16 {
        match self {
            Self::InvalidAction | Self::UnknownAgent => 400,
            Self::UnsafeDirectory => 409,
            Self::Io => 500,
        }
    }
}

impl std::fmt::Display for WrapError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for WrapError {}

impl From<io::Error> for WrapError {
    fn from(_: io::Error) -> Self {
        Self::Io
    }
}

/// The engramd path is embedded single-quoted, so it may not contain a quote
/// or any control character.
pub fn validate_engramd_path(path: &Path) -> Result<String, WrapError> {
    let text = path.to_str().ok_or(WrapError::UnsafeDirectory)?;
    if !path.is_absolute() || text.contains('\'') || text.chars().any(char::is_control) {
        return Err(WrapError::UnsafeDirectory);
    }
    Ok(text.to_string())
}

pub fn render_shim(id: &str, engramd: &str) -> Result<String, WrapError> {
    let agent = spawn_agent(id).ok_or(WrapError::UnknownAgent)?;
    let engramd = validate_engramd_path(Path::new(engramd))?;
    let (subcmds, flags) = bypass(agent.id);
    Ok(SHIM_TEMPLATE
        .replace("@SUBCMDS@", &subcmds.join("|"))
        .replace("@FLAGS@", &flags.join("|"))
        .replace("@ENGRAMD@", &engramd)
        .replace("@ID@", agent.id))
}

fn marker_line(id: &str) -> String {
    format!("# {SHIM_MARKER} v1 agent={id}")
}

fn read_nofollow(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut buf = Vec::new();
    file.take(limit).read_to_end(&mut buf).ok()?;
    Some(buf)
}

/// A managed shim for `id`: line 2 carries our marker for exactly this agent.
pub fn is_managed_shim(path: &Path, id: &str) -> bool {
    let Some(bytes) = read_nofollow(path, 64 * 1024) else {
        return false;
    };
    let text = String::from_utf8_lossy(&bytes);
    let marker = marker_line(id);
    text.lines().nth(1).is_some_and(|line| {
        line == marker || line.strip_prefix(&marker).is_some_and(|rest| rest.starts_with(' '))
    })
}

pub fn shim_installed(home: &Path, id: &str) -> bool {
    is_managed_shim(&host_catalog::edith_bin_dir(home).join(id), id)
}

fn check_private_dir(path: &Path) -> Result<(), WrapError> {
    let meta = path.symlink_metadata()?;
    if meta.file_type().is_symlink()
        || !meta.is_dir()
        || meta.uid() != edith_pty::current_euid()
        || meta.mode() & 0o022 != 0
    {
        return Err(WrapError::UnsafeDirectory);
    }
    Ok(())
}

fn ensure_private_dir(path: &Path) -> Result<(), WrapError> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::DirBuilder::new().mode(0o700).create(path)?;
        }
        Err(_) => return Err(WrapError::Io),
        Ok(_) => {}
    }
    check_private_dir(path)
}

fn write_atomic(dir: &Path, name: &str, bytes: &[u8], mode: u32) -> io::Result<()> {
    let tmp = dir.join(format!(".{name}.edith-{}.tmp", hex::encode(rand::random::<[u8; 8]>())));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)?;
        file.set_permissions(fs::Permissions::from_mode(mode))?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join(name))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn selected_agents(home: &Path, agents: Option<&[String]>, default_installed: bool) -> Result<Vec<&'static str>, WrapError> {
    match agents {
        Some(list) => list
            .iter()
            .map(|id| spawn_agent(id).map(|a| a.id).ok_or(WrapError::UnknownAgent))
            .collect(),
        None => Ok(SPAWN_AGENTS
            .iter()
            .filter(|a| {
                !default_installed || host_catalog::find_trusted_agent_binary(a.binary, home).is_some()
            })
            .map(|a| a.id)
            .collect()),
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct WrapReport {
    pub changed: Vec<String>,
    pub modified: Vec<String>,
}

pub fn install(
    home: &Path,
    engramd: &Path,
    agents: Option<&[String]>,
    shell_rc: bool,
) -> Result<WrapReport, WrapError> {
    let ids = selected_agents(home, agents, true)?;
    let engramd = validate_engramd_path(engramd)?;
    let root = home.join(".edith");
    let bin = host_catalog::edith_bin_dir(home);
    check_private_dir(home).or_else(|_| {
        // $HOME may legitimately be 0755; it only has to be ours and not a symlink.
        let meta = home.symlink_metadata()?;
        if meta.file_type().is_symlink() || meta.uid() != edith_pty::current_euid() {
            return Err(WrapError::UnsafeDirectory);
        }
        Ok(())
    })?;
    ensure_private_dir(&root)?;
    ensure_private_dir(&bin)?;
    let mut report = WrapReport::default();
    for id in ids {
        let path = bin.join(id);
        let rendered = render_shim(id, &engramd)?;
        let exists = path.symlink_metadata().is_ok();
        if exists && !is_managed_shim(&path, id) {
            report.modified.push(id.into());
            continue;
        }
        if exists && read_nofollow(&path, 64 * 1024).as_deref() == Some(rendered.as_bytes()) {
            continue;
        }
        write_atomic(&bin, id, rendered.as_bytes(), 0o700)?;
        report.changed.push(id.into());
    }
    if shell_rc {
        update_shell_rc(home, true)?;
    }
    Ok(report)
}

pub fn uninstall(home: &Path, agents: Option<&[String]>, shell_rc: bool) -> Result<WrapReport, WrapError> {
    let ids = selected_agents(home, agents, false)?;
    let bin = host_catalog::edith_bin_dir(home);
    let mut report = WrapReport::default();
    if bin.symlink_metadata().is_ok() {
        check_private_dir(&bin)?;
        for id in ids {
            let path = bin.join(id);
            if path.symlink_metadata().is_err() {
                continue;
            }
            if is_managed_shim(&path, id) {
                fs::remove_file(&path)?;
                report.changed.push(id.into());
            } else {
                report.modified.push(id.into());
            }
        }
    }
    if shell_rc {
        update_shell_rc(home, false)?;
    }
    Ok(report)
}

fn rc_block() -> String {
    format!("{RC_BEGIN}\n{RC_BODY}\n{RC_END}\n")
}

/// Add or remove our marked block; everything else is preserved byte-for-byte.
pub fn edit_rc_text(text: &str, add: bool) -> String {
    let mut out = String::with_capacity(text.len() + 160);
    let mut skipping = false;
    for line in text.split_inclusive('\n') {
        let bare = line.trim_end_matches(['\n', '\r']);
        if !skipping && bare == RC_BEGIN {
            skipping = true;
            continue;
        }
        if skipping {
            if bare == RC_END {
                skipping = false;
            }
            continue;
        }
        out.push_str(line);
    }
    if add {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&rc_block());
    }
    out
}

fn rc_files(home: &Path) -> Vec<PathBuf> {
    let mut files = vec![home.join(".zshrc")];
    let bashrc = home.join(".bashrc");
    if bashrc.symlink_metadata().is_ok() {
        files.push(bashrc);
    }
    files
}

fn update_shell_rc(home: &Path, add: bool) -> Result<(), WrapError> {
    for path in rc_files(home) {
        // Dotfile managers often symlink rc files; edit the real file so the
        // link survives, but only if it is a regular file we own.
        let target = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !add {
                    continue;
                }
                path.clone()
            }
            Err(_) => return Err(WrapError::Io),
            Ok(meta) if meta.file_type().is_symlink() => fs::canonicalize(&path)?,
            Ok(_) => path.clone(),
        };
        let (current, mode) = match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if !meta.is_file() || meta.uid() != edith_pty::current_euid() {
                    return Err(WrapError::UnsafeDirectory);
                }
                (fs::read_to_string(&target).map_err(|_| WrapError::Io)?, meta.mode() & 0o777)
            }
            Err(_) => (String::new(), 0o644),
        };
        let next = edit_rc_text(&current, add);
        if next == current {
            continue;
        }
        let dir = target.parent().ok_or(WrapError::Io)?;
        let name = target.file_name().and_then(|n| n.to_str()).ok_or(WrapError::Io)?;
        write_atomic(dir, name, next.as_bytes(), mode)?;
    }
    Ok(())
}

fn rc_has_block(home: &Path) -> bool {
    fs::read_to_string(home.join(".zshrc"))
        .is_ok_and(|t| t.lines().any(|l| l.trim_end() == RC_BEGIN))
}

pub fn status(home: &Path, path_env: Option<&str>) -> Value {
    let bin = host_catalog::edith_bin_dir(home);
    let agents: Vec<Value> = SPAWN_AGENTS
        .iter()
        .map(|agent| {
            let path = bin.join(agent.id);
            let present = path.symlink_metadata().is_ok();
            let managed = present && is_managed_shim(&path, agent.id);
            json!({
                "id": agent.id,
                "label": agent.label,
                "installed": managed,
                "modified": present && !managed,
                "realBinary": host_catalog::find_trusted_agent_binary(agent.binary, home).is_some(),
            })
        })
        .collect();
    let on_path = path_env.is_some_and(|p| {
        std::env::split_paths(p).any(|d| d == bin || d == bin.join(""))
    });
    json!({
        "dir": "~/.edith/bin",
        "agents": agents,
        "shellRc": rc_has_block(home),
        "onPath": on_path,
    })
}

fn report_json(report: &WrapReport, status: Value) -> Value {
    let mut out = json!({"ok": true, "changed": report.changed, "modified": report.modified});
    if let (Some(obj), Value::Object(extra)) = (out.as_object_mut(), status) {
        obj.extend(extra);
    }
    out
}

/// `POST /admin/remote/wrap` body handler (local admin only; never relayed).
pub fn handle_admin_post(home: &Path, body: &Value) -> (u16, Value) {
    let agents: Option<Vec<String>> = match body.get("agents") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            let mut ids = Vec::new();
            for item in items {
                match item.as_str() {
                    Some(id) if spawn_agent(id).is_some() => ids.push(id.to_string()),
                    _ => return (400, json!({"error": WrapError::UnknownAgent.code()})),
                }
            }
            Some(ids)
        }
        Some(_) => return (400, json!({"error": WrapError::UnknownAgent.code()})),
    };
    let shell_rc = body.get("shellRc").and_then(Value::as_bool).unwrap_or(false);
    let result = match body.get("action").and_then(Value::as_str) {
        Some("install") => std::env::current_exe()
            .and_then(fs::canonicalize)
            .map_err(|_| WrapError::Io)
            .and_then(|exe| install(home, &exe, agents.as_deref(), shell_rc)),
        Some("uninstall") => uninstall(home, agents.as_deref(), shell_rc),
        _ => Err(WrapError::InvalidAction),
    };
    match result {
        Ok(report) => (200, report_json(&report, status(home, std::env::var("PATH").ok().as_deref()))),
        Err(err) => (err.status(), json!({"error": err.code()})),
    }
}

fn parse_agents_flag(args: &[String]) -> LiveResult<(Option<Vec<String>>, bool)> {
    let mut agents = None;
    let mut shell_rc = false;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--shell-rc" => shell_rc = true,
            "--agents" => {
                let list = it.next().ok_or("missing value for --agents")?;
                agents = Some(list.split(',').map(|s| s.trim().to_string()).collect());
            }
            other => {
                if let Some(list) = other.strip_prefix("--agents=") {
                    agents = Some(list.split(',').map(|s| s.trim().to_string()).collect());
                } else {
                    return Err(format!("unexpected argument {other}").into());
                }
            }
        }
    }
    Ok((agents, shell_rc))
}

pub fn cli(data_dir: &Path, args: &[String]) -> LiveResult<()> {
    let home = host_catalog::home_dir().ok_or("HOME is not set")?;
    match args.get(1).map(String::as_str) {
        Some("install") => {
            let (agents, shell_rc) = parse_agents_flag(&args[2..])?;
            let exe = fs::canonicalize(std::env::current_exe()?)?;
            let report = install(&home, &exe, agents.as_deref(), shell_rc)?;
            println!("{}", report_json(&report, status(&home, std::env::var("PATH").ok().as_deref())));
            if !shell_rc {
                eprintln!("Add ~/.edith/bin to the front of PATH (or rerun with --shell-rc), then open a new terminal tab.");
            }
        }
        Some("uninstall") => {
            let (agents, shell_rc) = parse_agents_flag(&args[2..])?;
            let report = uninstall(&home, agents.as_deref(), shell_rc)?;
            println!("{}", report_json(&report, status(&home, std::env::var("PATH").ok().as_deref())));
        }
        Some("status") if args.len() == 2 => {
            println!("{}", status(&home, std::env::var("PATH").ok().as_deref()));
        }
        Some("exec") => exec(data_dir, &home, &args[2..]),
        _ => {
            return Err("usage: engramd wrap install|uninstall [--agents a,b] [--shell-rc] | status | exec <agent> -- <real> [args...]".into());
        }
    }
    Ok(())
}

/// Replace this process with the real agent. Only returns on exec failure.
fn exec_real(real: &str, args: &[String]) -> ! {
    use std::os::unix::process::CommandExt;
    let err = std::process::Command::new(real).args(args).exec();
    eprintln!("edith: could not start {real}: {err}");
    std::process::exit(127);
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExecPlan {
    /// Run the real binary directly (recursion guard, no TTY, ...).
    Direct,
    /// Wrap in a detached holder and attach raw.
    Wrap,
}

/// Decide how `wrap exec` proceeds. The real binary must never be a shim.
pub fn plan_exec(home: &Path, id: &str, real: &str, env_session: bool, tty: bool) -> Result<ExecPlan, &'static str> {
    if spawn_agent(id).is_none() {
        return Err("unknown agent");
    }
    let path = Path::new(real);
    if !path.is_absolute() {
        return Err("real binary must be an absolute path");
    }
    let canonical = fs::canonicalize(path).map_err(|_| "real binary not found")?;
    let shim_dir = fs::canonicalize(host_catalog::edith_bin_dir(home))
        .unwrap_or_else(|_| host_catalog::edith_bin_dir(home));
    if canonical.starts_with(&shim_dir) || path.starts_with(host_catalog::edith_bin_dir(home)) {
        return Err("real binary resolves into ~/.edith/bin");
    }
    if host_catalog::is_shim_file(&canonical) {
        return Err("real binary is an edith shim");
    }
    if env_session || !tty {
        return Ok(ExecPlan::Direct);
    }
    Ok(ExecPlan::Wrap)
}

fn local_size() -> (u16, u16) {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    // SAFETY: TIOCGWINSZ writes a winsize into the provided struct.
    let ok = unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) } == 0;
    clamp_size(if ok { (ws.ws_col, ws.ws_row) } else { (80, 24) })
}

pub fn clamp_size((cols, rows): (u16, u16)) -> (u16, u16) {
    let cols = if cols == 0 { 80 } else { cols };
    let rows = if rows == 0 { 24 } else { rows };
    (cols.clamp(edith_pty::MIN_COLS, edith_pty::MAX_COLS), rows.clamp(edith_pty::MIN_ROWS, edith_pty::MAX_ROWS))
}

fn exec(data_dir: &Path, home: &Path, args: &[String]) -> ! {
    let [id, sep, real, rest @ ..] = args else {
        eprintln!("usage: engramd wrap exec <agent> -- <real-binary> [args...]");
        std::process::exit(2);
    };
    if sep != "--" {
        eprintln!("usage: engramd wrap exec <agent> -- <real-binary> [args...]");
        std::process::exit(2);
    }
    let tty = io::stdin().is_terminal() && io::stdout().is_terminal();
    let in_session = std::env::var_os("EDITH_SESSION_ID").is_some();
    match plan_exec(home, id, real, in_session, tty) {
        Err(reason) => {
            // Refuse rather than risk re-entering a shim.
            eprintln!("edith: {reason}");
            std::process::exit(126);
        }
        Ok(ExecPlan::Direct) => exec_real(real, rest),
        Ok(ExecPlan::Wrap) => {}
    }
    match live_control::wrap_and_attach(data_dir, real, rest, local_size()) {
        Ok(code) => std::process::exit(code),
        Err(live_control::WrapAttachError::BeforeAttach(err)) => {
            eprintln!("edith: running {id} without remote access ({err})");
            exec_real(real, rest)
        }
        Err(live_control::WrapAttachError::AfterAttach(err)) => {
            eprintln!("edith: lost the local terminal connection ({err})");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    struct Home(PathBuf);
    impl Home {
        fn new() -> Self {
            let root = fs::canonicalize(std::env::temp_dir())
                .unwrap()
                .join(format!("edith-wrap-{}", hex::encode(rand::random::<[u8; 8]>())));
            fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
            Self(root)
        }
    }
    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// A fake engramd that records how it was invoked.
    fn fake_engramd(home: &Path) -> PathBuf {
        let path = home.join("fake-engramd");
        fs::write(&path, "#!/bin/sh\necho \"WRAPPED:$EDITH_WRAPPED:$*\"\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn real_agent(home: &Path, id: &str) -> PathBuf {
        let dir = home.join("realbin");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(id);
        fs::write(&path, "#!/bin/sh\necho \"REAL:$EDITH_WRAPPED:$*\"\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        dir
    }

    fn run_shim(home: &Path, shim: &Path, real_dir: &Path, args: &[&str], env: &[(&str, &str)]) -> String {
        let path = format!("{}:{}:/usr/bin:/bin", host_catalog::edith_bin_dir(home).display(), real_dir.display());
        let mut cmd = Command::new("/bin/sh");
        cmd.arg(shim)
            .args(args)
            .env_clear()
            .env("HOME", home)
            .env("PATH", path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped());
        for (k, v) in env {
            cmd.env(k, v);
        }
        String::from_utf8(cmd.output().unwrap().stdout).unwrap()
    }

    #[test]
    fn shim_template_substitutes_only_fixed_values() {
        let shim = render_shim("codex", "/Applications/Engram.app/engramd").unwrap();
        assert!(shim.starts_with("#!/bin/sh\n# edith-shim v1 agent=codex "));
        for placeholder in ["@ID@", "@ENGRAMD@", "@SUBCMDS@", "@FLAGS@"] {
            assert!(!shim.contains(placeholder));
        }
        assert!(shim.contains("exec '/Applications/Engram.app/engramd' wrap exec codex -- \"$_edith_real\" \"$@\""));
        assert!(shim.contains("|app-server|"));
        // codex -p is --profile (interactive), so it is not a bypass flag.
        let flags_line = shim.lines().find(|l| l.contains("--) break")).unwrap();
        assert!(!flags_line.contains(" -p|") && !flags_line.contains("|-p|"));
        assert!(render_shim("claude", "/x/engramd").unwrap().contains("-p|--print"));
        assert!(render_shim("aider", "/x/engramd").unwrap().contains("--yes-always"));
        assert!(render_shim("gemini", "/x/engramd").unwrap().contains("--prompt=*"));
        assert_eq!(render_shim("engramd", "/x/engramd"), Err(WrapError::UnknownAgent));
        assert_eq!(render_shim("sh", "/x/engramd"), Err(WrapError::UnknownAgent));
        for bad in ["/x/it's/engramd", "/x/a\nb", "relative/engramd", "/x/\u{7}"] {
            assert_eq!(render_shim("claude", bad), Err(WrapError::UnsafeDirectory), "{bad:?}");
        }
    }

    #[test]
    fn shim_bypasses_without_tty_and_never_recurses() {
        let home = Home::new();
        let engramd = fake_engramd(&home.0);
        let real_dir = real_agent(&home.0, "claude");
        install(&home.0, &engramd, Some(&["claude".into()]), false).unwrap();
        let shim = host_catalog::edith_bin_dir(&home.0).join("claude");
        assert_eq!(fs::metadata(&shim).unwrap().mode() & 0o777, 0o700);
        // stdin is not a TTY here: the real binary runs untouched.
        assert_eq!(run_shim(&home.0, &shim, &real_dir, &["hello"], &[]), "REAL::hello\n");
        // Recursion guard and explicit opt-out.
        assert_eq!(run_shim(&home.0, &shim, &real_dir, &["x"], &[("EDITH_WRAPPED", "1")]), "REAL:1:x\n");
        assert_eq!(run_shim(&home.0, &shim, &real_dir, &[], &[("EDITH_NO_WRAP", "1")]), "REAL::\n");
        // The shim strips ~/.edith/bin from PATH, so the real binary resolves
        // even when the shim directory comes first.
        let out = Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("{} 2>&1", shim.display()))
            .env_clear()
            .env("HOME", &home.0)
            .env("PATH", format!("{}:/usr/bin:/bin", host_catalog::edith_bin_dir(&home.0).display()))
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(127));
        assert!(String::from_utf8_lossy(&out.stdout).contains("claude not found on PATH"));

        // Alternate PATH spellings (symlink to ~/.edith/bin, double slash) and
        // copied shims on PATH must never cause an infinite self-exec loop.
        let alias_bin = home.0.join("shim-link");
        std::os::unix::fs::symlink(host_catalog::edith_bin_dir(&home.0), &alias_bin).unwrap();
        let double_slash = format!("{}//", host_catalog::edith_bin_dir(&home.0).display());
        let out_alias = Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("{} 2>&1", shim.display()))
            .env_clear()
            .env("HOME", &home.0)
            .env("PATH", format!("{}:{double_slash}:/usr/bin:/bin", alias_bin.display()))
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(out_alias.status.code(), Some(127));
        assert!(String::from_utf8_lossy(&out_alias.stdout).contains("claude not found on PATH"));

        let decoy_dir = home.0.join("decoy-bin");
        fs::create_dir_all(&decoy_dir).unwrap();
        fs::copy(&shim, decoy_dir.join("claude")).unwrap();
        fs::set_permissions(decoy_dir.join("claude"), fs::Permissions::from_mode(0o700)).unwrap();
        let out_decoy = Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("{} 2>&1", shim.display()))
            .env_clear()
            .env("HOME", &home.0)
            .env("PATH", format!("{}:/usr/bin:/bin", decoy_dir.display()))
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(out_decoy.status.code(), Some(127));
        assert!(String::from_utf8_lossy(&out_decoy.stdout).contains("refusing to recurse"));
    }

    #[test]
    fn shim_wraps_interactive_runs_and_bypasses_per_agent_flags() {
        let home = Home::new();
        let engramd = fake_engramd(&home.0);
        let real_dir = real_agent(&home.0, "claude");
        real_agent(&home.0, "codex");
        install(&home.0, &engramd, Some(&["claude".into(), "codex".into()]), false).unwrap();
        let bin = host_catalog::edith_bin_dir(&home.0);
        // Simulate a TTY by replacing the `[ -t 0 ]` probes; the remaining
        // logic (bypass lists, recursion export) is exercised verbatim.
        let tty_shim = |id: &str| {
            let text = fs::read_to_string(bin.join(id)).unwrap();
            let patched = text.replace("! [ -t 0 ] || ! [ -t 1 ]", "false");
            let path = home.0.join(format!("tty-{id}"));
            fs::write(&path, patched).unwrap();
            path
        };
        let claude = tty_shim("claude");
        let codex = tty_shim("codex");
        let real = real_dir.join("claude");
        assert_eq!(
            run_shim(&home.0, &claude, &real_dir, &["fix", "it"], &[]),
            format!("WRAPPED:1:wrap exec claude -- {} fix it\n", real.display())
        );
        for args in [&["-p", "hi"][..], &["--print"], &["mcp", "list"], &["--output-format=json"], &["doctor"], &["x", "--version"]] {
            assert!(run_shim(&home.0, &claude, &real_dir, args, &[]).starts_with("REAL::"), "{args:?}");
        }
        // Flags after `--` are prompt text, not bypass flags.
        assert!(run_shim(&home.0, &claude, &real_dir, &["--", "-p"], &[]).starts_with("WRAPPED:1:"));
        // Subcommands match only as $1.
        assert!(run_shim(&home.0, &claude, &real_dir, &["explain", "mcp"], &[]).starts_with("WRAPPED:1:"));
        // codex: exec bypasses, -p (profile) stays wrapped.
        assert!(run_shim(&home.0, &codex, &real_dir, &["exec", "ls"], &[]).starts_with("REAL::"));
        assert!(run_shim(&home.0, &codex, &real_dir, &["-p", "work"], &[]).starts_with("WRAPPED:1:"));
    }

    #[test]
    fn install_and_uninstall_touch_only_managed_files() {
        let home = Home::new();
        let engramd = fake_engramd(&home.0);
        let bin = host_catalog::edith_bin_dir(&home.0);
        let report = install(&home.0, &engramd, Some(&["claude".into(), "gemini".into()]), false).unwrap();
        assert_eq!(report.changed, ["claude", "gemini"]);
        assert!(shim_installed(&home.0, "claude"));
        assert_eq!(fs::metadata(home.0.join(".edith")).unwrap().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(&bin).unwrap().mode() & 0o777, 0o700);
        // Idempotent.
        assert!(install(&home.0, &engramd, Some(&["claude".into()]), false).unwrap().changed.is_empty());
        // A user's own file is never overwritten or deleted.
        fs::write(bin.join("codex"), "#!/bin/sh\necho mine\n").unwrap();
        let report = install(&home.0, &engramd, Some(&["codex".into()]), false).unwrap();
        assert_eq!(report.modified, ["codex"]);
        assert_eq!(fs::read_to_string(bin.join("codex")).unwrap(), "#!/bin/sh\necho mine\n");
        let report = uninstall(&home.0, None, false).unwrap();
        assert_eq!(report.changed, ["claude", "gemini"]);
        assert_eq!(report.modified, ["codex"]);
        assert!(bin.join("codex").exists() && !bin.join("claude").exists());
        assert!(uninstall(&home.0, Some(&["bogus".into()]), false).is_err());
    }

    #[test]
    fn install_refuses_unsafe_directories() {
        use std::os::unix::fs::symlink;
        let home = Home::new();
        let engramd = fake_engramd(&home.0);
        let elsewhere = home.0.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        symlink(&elsewhere, home.0.join(".edith")).unwrap();
        assert_eq!(install(&home.0, &engramd, Some(&["claude".into()]), false), Err(WrapError::UnsafeDirectory));
        fs::remove_file(home.0.join(".edith")).unwrap();
        fs::DirBuilder::new().mode(0o777).create(home.0.join(".edith")).unwrap();
        fs::set_permissions(home.0.join(".edith"), fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(install(&home.0, &engramd, Some(&["claude".into()]), false), Err(WrapError::UnsafeDirectory));
    }

    #[test]
    fn shell_rc_block_is_added_once_and_removed_cleanly() {
        let home = Home::new();
        let original = "export FOO=1\nalias ll='ls -l'";
        fs::write(home.0.join(".zshrc"), original).unwrap();
        update_shell_rc(&home.0, true).unwrap();
        update_shell_rc(&home.0, true).unwrap();
        let text = fs::read_to_string(home.0.join(".zshrc")).unwrap();
        assert_eq!(text.matches(RC_BEGIN).count(), 1);
        assert!(text.starts_with("export FOO=1\nalias ll='ls -l'\n# >>> edith wrap >>>\n"));
        assert!(rc_has_block(&home.0));
        assert!(!home.0.join(".bashrc").exists(), ".bashrc is only edited if present");
        update_shell_rc(&home.0, false).unwrap();
        assert_eq!(fs::read_to_string(home.0.join(".zshrc")).unwrap(), "export FOO=1\nalias ll='ls -l'\n");
        // Symlinked rc files keep their link and the target is edited.
        let real = home.0.join("dotfiles-zshrc");
        fs::write(&real, "x=1\n").unwrap();
        fs::remove_file(home.0.join(".zshrc")).unwrap();
        std::os::unix::fs::symlink(&real, home.0.join(".zshrc")).unwrap();
        update_shell_rc(&home.0, true).unwrap();
        assert!(home.0.join(".zshrc").symlink_metadata().unwrap().file_type().is_symlink());
        assert!(fs::read_to_string(&real).unwrap().contains(RC_BEGIN));
    }

    #[test]
    fn exec_plan_rejects_shims_and_honors_session_guard() {
        let home = Home::new();
        let engramd = fake_engramd(&home.0);
        let real_dir = real_agent(&home.0, "claude");
        let real = real_dir.join("claude");
        let real = real.to_str().unwrap();
        install(&home.0, &engramd, Some(&["claude".into()]), false).unwrap();
        let shim = host_catalog::edith_bin_dir(&home.0).join("claude");
        assert_eq!(plan_exec(&home.0, "claude", real, false, true), Ok(ExecPlan::Wrap));
        assert_eq!(plan_exec(&home.0, "claude", real, true, true), Ok(ExecPlan::Direct));
        assert_eq!(plan_exec(&home.0, "claude", real, false, false), Ok(ExecPlan::Direct));
        assert!(plan_exec(&home.0, "claude", shim.to_str().unwrap(), false, true).is_err());
        let copy = home.0.join("copy-of-shim");
        fs::copy(&shim, &copy).unwrap();
        assert!(plan_exec(&home.0, "claude", copy.to_str().unwrap(), false, true).is_err());
        assert!(plan_exec(&home.0, "claude", "claude", false, true).is_err());
        assert!(plan_exec(&home.0, "engramd", real, false, true).is_err());
        assert_eq!(clamp_size((0, 0)), (80, 24));
        assert_eq!(clamp_size((1000, 1)), (400, 5));
    }

    #[test]
    fn admin_post_validates_action_and_agents() {
        let home = Home::new();
        assert_eq!(handle_admin_post(&home.0, &json!({"action": "nuke"})).0, 400);
        assert_eq!(
            handle_admin_post(&home.0, &json!({"action": "install", "agents": ["engramd"]})),
            (400, json!({"error": "unknown_agent"}))
        );
        let (code, body) = handle_admin_post(&home.0, &json!({"action": "uninstall", "agents": ["claude"]}));
        assert_eq!(code, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["dir"], "~/.edith/bin");
        assert_eq!(body["agents"].as_array().unwrap().len(), 7);
        let st = status(&home.0, Some(&format!("/usr/bin:{}", host_catalog::edith_bin_dir(&home.0).display())));
        assert_eq!(st["onPath"], true);
        assert_eq!(status(&home.0, Some("/usr/bin"))["onPath"], false);
    }

    #[test]
    fn agy_and_cursor_agent_shims_bypass_non_interactive_invocations() {
        let home = Home::new();
        let engramd = fake_engramd(&home.0);
        let agy_shim = render_shim("agy", engramd.to_str().unwrap()).unwrap();
        for token in ["acp", "conversations", "mcp", "server", "remote-control", "--prompt", "--prompt=*"] {
            assert!(agy_shim.contains(token), "agy shim missing {token}");
        }
        let cursor_shim = render_shim("cursor-agent", engramd.to_str().unwrap()).unwrap();
        for token in ["--list-models", "--mode", "--mode=*", "--plan"] {
            assert!(cursor_shim.contains(token), "cursor-agent shim missing {token}");
        }
    }
}
