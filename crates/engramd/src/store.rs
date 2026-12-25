use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use rand::RngCore;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_CACHE_ENTRIES: i64 = 500;
const MAX_WAL_ATTEMPTS: i64 = 8;
const MAX_SENT_WAL_ROWS: i64 = 500;
const WAL_SENT_PRUNE_INTERVAL: u64 = 50;
pub const WAL_RATE_LIMIT_COOLDOWN_MS: i64 = 30_000;
pub const WAL_TIMEOUT_COOLDOWN_MS: i64 = 10_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalItem {
    pub id: i64,
    pub request_id: String,
    pub tool_name: String,
    pub arguments_json: String,
    pub attempts: i64,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoreStats {
    pub cache_entries: i64,
    pub wal_pending: i64,
    pub wal_failed: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalWorkspaceRecord {
    pub path: String,
    pub label: String,
    pub display_path: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub updated_at_ms: i64,
}

/// Encrypted SQLite hot cache + durable offline write-ahead queue (ADR D9).
/// Every cached recall/canvas payload and queued write body is encrypted at rest
/// with AES-256-GCM before entering SQLite.
pub struct EncryptedLocalStore {
    conn: Mutex<Connection>,
    key: [u8; 32],
    sent_since_prune: AtomicU64,
    wal_cooldown_until_ms: AtomicI64,
    wal_drain_lock: Mutex<()>,
}

impl EncryptedLocalStore {
    pub fn open(db_path: &Path, key: [u8; 32]) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(db_path, std::fs::Permissions::from_mode(0o600));
        }
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;
             CREATE TABLE IF NOT EXISTS hot_cache (
               cache_key    TEXT PRIMARY KEY,
               repo         TEXT,
               nonce        BLOB NOT NULL,
               ciphertext   BLOB NOT NULL,
               updated_at   INTEGER NOT NULL,
               expires_at   INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS hot_cache_repo_idx ON hot_cache (repo, updated_at DESC);
             CREATE TABLE IF NOT EXISTS wal_queue (
               id           INTEGER PRIMARY KEY AUTOINCREMENT,
               request_id   TEXT UNIQUE NOT NULL,
               tool_name    TEXT NOT NULL,
               nonce        BLOB NOT NULL,
               ciphertext   BLOB NOT NULL,
               attempts     INTEGER NOT NULL DEFAULT 0,
               status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
               last_error   TEXT,
               created_at   INTEGER NOT NULL,
               next_retry   INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS wal_queue_due_idx ON wal_queue (status, next_retry ASC);
             CREATE INDEX IF NOT EXISTS wal_queue_status_id_idx ON wal_queue (status, id DESC);
             CREATE TABLE IF NOT EXISTS local_workspaces (
               workspace_key TEXT PRIMARY KEY,
               nonce         BLOB NOT NULL,
               ciphertext    BLOB NOT NULL,
               updated_at    INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS local_workspaces_updated_idx ON local_workspaces (updated_at DESC);",
        )
        .map_err(|e| e.to_string())?;
        let _ = prune_sent_wal_conn(&conn);
        Ok(Self {
            conn: Mutex::new(conn),
            key,
            sent_since_prune: AtomicU64::new(0),
            wal_cooldown_until_ms: AtomicI64::new(0),
            wal_drain_lock: Mutex::new(()),
        })
    }

    fn encrypt(&self, plaintext: &[u8]) -> Result<([u8; 12], Vec<u8>), String> {
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| e.to_string())?;
        let mut nonce_bytes = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut nonce_bytes);
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plaintext)
            .map_err(|_| "AES-GCM encrypt failed".to_string())?;
        Ok((nonce_bytes, ciphertext))
    }

    fn decrypt(&self, nonce_bytes: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        if nonce_bytes.len() != 12 {
            return Err("Invalid AES-GCM nonce length".into());
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| e.to_string())?;
        cipher
            .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
            .map_err(|_| "AES-GCM decrypt failed".to_string())
    }

    pub fn put_cache(&self, cache_key: &str, repo: Option<&str>, value_json: &str, ttl_ms: i64) -> Result<(), String> {
        let now = now_ms();
        let expires = now + ttl_ms.max(1_000);
        let (nonce, ciphertext) = self.encrypt(value_json.as_bytes())?;
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute(
            "INSERT INTO hot_cache (cache_key, repo, nonce, ciphertext, updated_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(cache_key) DO UPDATE SET
               repo = excluded.repo,
               nonce = excluded.nonce,
               ciphertext = excluded.ciphertext,
               updated_at = excluded.updated_at,
               expires_at = excluded.expires_at",
            params![cache_key, repo, &nonce[..], &ciphertext, now, expires],
        )
        .map_err(|e| e.to_string())?;

        // Bound hot cache to MAX_CACHE_ENTRIES (LRU eviction by updated_at).
        let _ = conn.execute(
            "DELETE FROM hot_cache WHERE cache_key IN (
               SELECT cache_key FROM hot_cache ORDER BY updated_at DESC LIMIT -1 OFFSET ?1
             )",
            params![MAX_CACHE_ENTRIES],
        );
        Ok(())
    }

    pub fn get_cache(&self, cache_key: &str) -> Result<Option<String>, String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let mut stmt = conn
            .prepare("SELECT nonce, ciphertext, expires_at FROM hot_cache WHERE cache_key = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![cache_key]).map_err(|e| e.to_string())?;
        let Some(row) = rows.next().map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let expires_at: i64 = row.get(2).map_err(|e| e.to_string())?;
        if expires_at <= now {
            return Ok(None);
        }
        let nonce: Vec<u8> = row.get(0).map_err(|e| e.to_string())?;
        let ciphertext: Vec<u8> = row.get(1).map_err(|e| e.to_string())?;
        let plain = self.decrypt(&nonce, &ciphertext)?;
        String::from_utf8(plain).map(Some).map_err(|e| e.to_string())
    }

    pub fn delete_cache(&self, cache_key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute("DELETE FROM hot_cache WHERE cache_key = ?1", params![cache_key])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_cache_by_prefix_and_suffix(
        &self,
        prefix: &str,
        suffix: &str,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let pattern = format!("{prefix}%{suffix}");
        conn.execute("DELETE FROM hot_cache WHERE cache_key LIKE ?1", params![pattern])
            .map_err(|e| e.to_string())
    }

    #[allow(dead_code)]
    pub fn get_latest_for_repo(&self, repo: &str) -> Result<Option<String>, String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT nonce, ciphertext FROM hot_cache
                 WHERE repo = ?1 AND expires_at > ?2
                 ORDER BY updated_at DESC LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![repo, now]).map_err(|e| e.to_string())?;
        let Some(row) = rows.next().map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let nonce: Vec<u8> = row.get(0).map_err(|e| e.to_string())?;
        let ciphertext: Vec<u8> = row.get(1).map_err(|e| e.to_string())?;
        let plain = self.decrypt(&nonce, &ciphertext)?;
        String::from_utf8(plain).map(Some).map_err(|e| e.to_string())
    }

    pub fn enqueue_wal(&self, request_id: &str, tool_name: &str, arguments_json: &str) -> Result<i64, String> {
        let now = now_ms();
        let (nonce, ciphertext) = self.encrypt(arguments_json.as_bytes())?;
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO wal_queue (request_id, tool_name, nonce, ciphertext, attempts, status, created_at, next_retry)
             VALUES (?1, ?2, ?3, ?4, 0, 'pending', ?5, ?5)",
            params![request_id, tool_name, &nonce[..], &ciphertext, now],
        )
        .map_err(|e| e.to_string())?;
        let id: i64 = conn
            .query_row(
                "SELECT id FROM wal_queue WHERE request_id = ?1",
                params![request_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(id)
    }

    pub fn due_wal_items(&self, limit: i64) -> Result<Vec<WalItem>, String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, request_id, tool_name, nonce, ciphertext, attempts, created_at
                 FROM wal_queue
                 WHERE status = 'pending' AND next_retry <= ?1
                 ORDER BY id ASC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![now, limit.max(1)], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })
            .map_err(|e| e.to_string())?;

        let mut items = Vec::new();
        let mut unreadable_ids = Vec::new();
        for entry in rows {
            let (id, request_id, tool_name, nonce, ciphertext, attempts, created_at_ms) =
                entry.map_err(|e| e.to_string())?;
            match self.decrypt(&nonce, &ciphertext).ok().and_then(|plain| String::from_utf8(plain).ok()) {
                Some(arguments_json) => {
                    items.push(WalItem {
                        id,
                        request_id,
                        tool_name,
                        arguments_json,
                        attempts,
                        created_at_ms,
                    });
                }
                None => unreadable_ids.push(id),
            }
        }
        drop(stmt);
        for id in unreadable_ids {
            let _ = conn.execute("DELETE FROM wal_queue WHERE id = ?1", params![id]);
        }
        Ok(items)
    }

    pub fn mark_wal_sent(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute("UPDATE wal_queue SET status = 'sent', last_error = NULL WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        let count = self.sent_since_prune.fetch_add(1, Ordering::Relaxed) + 1;
        if count % WAL_SENT_PRUNE_INTERVAL == 0 {
            let _ = prune_sent_wal_conn(&conn);
        }
        Ok(())
    }

    pub fn prune_sent_wal(&self) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        prune_sent_wal_conn(&conn)
    }

    pub fn try_lock_wal_drain(&self) -> Option<std::sync::MutexGuard<'_, ()>> {
        self.wal_drain_lock.try_lock().ok()
    }

    pub fn wal_cooldown_remaining_ms(&self) -> i64 {
        let until = self.wal_cooldown_until_ms.load(Ordering::Relaxed);
        (until - now_ms()).max(0)
    }

    pub fn set_wal_cooldown_ms(&self, duration_ms: i64) {
        let target = now_ms().saturating_add(duration_ms.max(0));
        let mut current = self.wal_cooldown_until_ms.load(Ordering::Relaxed);
        while target > current {
            match self.wal_cooldown_until_ms.compare_exchange_weak(
                current,
                target,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }
    }

    pub fn delete_wal_item(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute("DELETE FROM wal_queue WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Re-queue previously failed WAL items so a manual Retry / `POST /sync` actually re-attempts them.
    /// Permanent non-retryable validation/conflict rejections (e.g. `revision_conflict`, `record_too_large`)
    /// are pruned so they cannot wedge the Sync warning indicator permanently.
    pub fn requeue_failed_wal(&self) -> Result<usize, String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, last_error FROM wal_queue WHERE status = 'failed'")
            .map_err(|e| e.to_string())?;
        let failed_rows: Vec<(i64, String)> = stmt
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?.unwrap_or_default()))
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);

        let mut requeued = 0usize;
        for (id, err) in failed_rows {
            if is_permanent_wal_error(&err) {
                let _ = conn.execute("DELETE FROM wal_queue WHERE id = ?1", params![id]);
            } else if conn
                .execute(
                    "UPDATE wal_queue SET status = 'pending', attempts = 0, next_retry = ?1 WHERE id = ?2",
                    params![now, id],
                )
                .unwrap_or(0)
                > 0
            {
                requeued += 1;
            }
        }
        Ok(requeued)
    }

    pub fn dismiss_failed_wal(&self) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let removed = conn
            .execute("DELETE FROM wal_queue WHERE status = 'failed'", [])
            .map_err(|e| e.to_string())?;
        Ok(removed)
    }

    pub fn mark_wal_retry(&self, id: i64, error: &str) -> Result<(), String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let attempts: i64 = conn
            .query_row("SELECT attempts FROM wal_queue WHERE id = ?1", params![id], |r| r.get(0))
            .unwrap_or(0)
            + 1;
        let status = if attempts >= MAX_WAL_ATTEMPTS { "failed" } else { "pending" };
        let exp_backoff_ms = 2_000_i64.saturating_mul(1_i64 << attempts.min(6));
        let backoff_ms = if is_wal_rate_limit_or_overload_error(error) {
            exp_backoff_ms.max(WAL_RATE_LIMIT_COOLDOWN_MS)
        } else {
            exp_backoff_ms
        };
        conn.execute(
            "UPDATE wal_queue SET attempts = ?1, status = ?2, last_error = ?3, next_retry = ?4 WHERE id = ?5",
            params![attempts, status, error, now + backoff_ms, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn stats(&self) -> Result<StoreStats, String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let cache_entries: i64 = conn
            .query_row("SELECT count(*) FROM hot_cache WHERE expires_at > ?1", params![now], |r| r.get(0))
            .unwrap_or(0);
        let wal_pending: i64 = conn
            .query_row("SELECT count(*) FROM wal_queue WHERE status = 'pending'", [], |r| r.get(0))
            .unwrap_or(0);
        let wal_failed: i64 = conn
            .query_row("SELECT count(*) FROM wal_queue WHERE status = 'failed'", [], |r| r.get(0))
            .unwrap_or(0);
        Ok(StoreStats {
            cache_entries,
            wal_pending,
            wal_failed,
        })
    }

    pub fn clear_cache(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute("DELETE FROM hot_cache WHERE cache_key NOT LIKE 'pref:%'", [])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_preference(&self, key: &str, value: &str) -> Result<(), String> {
        let cache_key = format!("pref:{key}");
        self.put_cache(&cache_key, None, value, 365 * 24 * 3600 * 1000)
    }

    pub fn get_preference(&self, key: &str) -> Option<String> {
        self.get_cache(&format!("pref:{key}")).ok().flatten()
    }

    pub fn record_workspace(&self, path: &str, repo: Option<&str>, branch: Option<&str>) -> Result<(), String> {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        let path_str = canonical.to_string_lossy().to_string();
        if path_str.trim().is_empty() {
            return Ok(());
        }
        let label = canonical
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workspace")
            .to_string();
        let display_path = compact_home_display(&canonical);
        let now = now_ms();
        let rec = LocalWorkspaceRecord {
            path: path_str.clone(),
            label,
            display_path,
            repo: repo.map(str::to_string),
            branch: branch.map(str::to_string),
            updated_at_ms: now,
        };
        let encoded = serde_json::to_string(&rec).map_err(|e| e.to_string())?;
        let (nonce, ciphertext) = self.encrypt(encoded.as_bytes())?;
        let ws_key = workspace_key_hex(&path_str);
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute(
            "INSERT INTO local_workspaces (workspace_key, nonce, ciphertext, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(workspace_key) DO UPDATE SET
               nonce = excluded.nonce,
               ciphertext = excluded.ciphertext,
               updated_at = excluded.updated_at",
            params![ws_key, &nonce[..], &ciphertext, now],
        )
        .map_err(|e| e.to_string())?;
        let _ = conn.execute(
            "DELETE FROM local_workspaces WHERE workspace_key IN (
               SELECT workspace_key FROM local_workspaces ORDER BY updated_at DESC LIMIT -1 OFFSET 50
             )",
            [],
        );
        Ok(())
    }

    pub fn list_workspaces(&self, limit: usize) -> Result<Vec<LocalWorkspaceRecord>, String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT nonce, ciphertext FROM local_workspaces
                 ORDER BY updated_at DESC LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![limit.max(1) as i64], |row| {
                Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for entry in rows {
            let (nonce, ciphertext) = entry.map_err(|e| e.to_string())?;
            if let Ok(plain) = self.decrypt(&nonce, &ciphertext) {
                if let Ok(rec) = serde_json::from_slice::<LocalWorkspaceRecord>(&plain) {
                    out.push(rec);
                }
            }
        }
        Ok(out)
    }
}

fn workspace_key_hex(path: &str) -> String {
    // Stable FNV-1a 128-bit digest split in two 64-bit lanes so no plaintext path
    // appears anywhere in SQLite indices or primary keys.
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for (idx, b) in path.as_bytes().iter().enumerate() {
        h1 ^= *b as u64;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= (*b as u64).wrapping_add(idx as u64);
        h2 = h2.wrapping_mul(0x100000001b3);
    }
    format!("ws_{h1:016x}{h2:016x}")
}

pub fn compact_home_display(path: &Path) -> String {
    if let Ok(home) = std::env::var("HOME") {
        let home_canon = std::fs::canonicalize(&home).unwrap_or_else(|_| PathBuf::from(&home));
        if let Ok(stripped) = path.strip_prefix(&home_canon) {
            let s = stripped.to_string_lossy();
            return if s.is_empty() {
                "~".to_string()
            } else {
                format!("~/{s}")
            };
        }
        if let Ok(stripped) = path.strip_prefix(&home) {
            let s = stripped.to_string_lossy();
            return if s.is_empty() {
                "~".to_string()
            } else {
                format!("~/{s}")
            };
        }
    }
    path.to_string_lossy().to_string()
}

fn prune_sent_wal_conn(conn: &Connection) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM wal_queue WHERE status = 'sent' AND id NOT IN (
           SELECT id FROM wal_queue WHERE status = 'sent' ORDER BY id DESC LIMIT ?1
         )",
        params![MAX_SENT_WAL_ROWS],
    )
    .map_err(|e| e.to_string())
}

/// Returns true when the error represents rate limiting (429) or temporary
/// service unavailability (503) where backoff must be at least 30s.
pub fn is_wal_rate_limit_or_overload_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("status code 429")
        || lower.contains("http 429")
        || lower.contains("too many requests")
        || lower.contains("rate_limit")
        || lower.contains("rate limit")
        || lower.contains("status code 503")
        || lower.contains("http 503")
        || lower.contains("service unavailable")
}

/// Returns true when the error should stop replaying the current WAL batch and
/// cool down before trying again (429 / 503 / timeout).
pub fn is_wal_cooldown_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    is_wal_rate_limit_or_overload_error(&lower)
        || lower.contains("timed out")
        || lower.contains("timeout")
}

/// Returns true when the cloud rejected an immutable WAL payload with a deterministic
/// domain/validation error that can never succeed on retry.
pub fn is_permanent_wal_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("cloud_unreachable")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || is_wal_rate_limit_or_overload_error(&lower)
        || lower.contains("temporarily")
        || lower.contains("unavailable")
        || lower.contains("status code 502")
        || lower.contains("status code 504")
    {
        return false;
    }
    lower.contains("revision_conflict")
        || lower.contains("record_too_large")
        || lower.contains("task moved on")
        || lower.contains("invalid_arguments")
        || lower.contains("invalid_params")
        || lower.contains("validation_error")
        || lower.contains("unknown_tool")
        || lower.contains("method not found")
        || lower.contains("sphere_denied")
        || lower.contains("policy_denied")
        || lower.contains("read_only")
        || lower.contains("forbidden")
        || lower.contains("not_found")
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypts_hot_cache_and_offline_wal_in_sqlite() {
        let path = std::env::temp_dir().join(format!("engramd-store-test-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let key = [42u8; 32];
        let store = EncryptedLocalStore::open(&path, key).unwrap();
        let secret_note = r#"{"text":"Confidential architectural decision 98765"}"#;

        store.put_cache("recall:engram", Some("ani-hq/engram"), secret_note, 60_000).unwrap();
        assert_eq!(store.get_cache("recall:engram").unwrap().as_deref(), Some(secret_note));
        assert_eq!(store.get_latest_for_repo("ani-hq/engram").unwrap().as_deref(), Some(secret_note));

        let wal_id = store.enqueue_wal("req_offline_1", "remember", secret_note).unwrap();
        // Idempotent duplicate request_id returns same row ID
        assert_eq!(store.enqueue_wal("req_offline_1", "remember", secret_note).unwrap(), wal_id);

        let due = store.due_wal_items(10).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].tool_name, "remember");
        assert_eq!(due[0].arguments_json, secret_note);

        // Verify raw SQLite file contains ZERO plaintext copies of the secret note!
        let raw_bytes = std::fs::read(&path).unwrap();
        let raw_lossy = String::from_utf8_lossy(&raw_bytes);
        assert!(!raw_lossy.contains("Confidential architectural decision 98765"));

        store.mark_wal_sent(wal_id).unwrap();
        assert_eq!(store.stats().unwrap().wal_pending, 0);

        // Verify local_workspaces stores repo path encrypted at rest with zero plaintext leaks.
        store.record_workspace("/tmp/engram-secret-repo", Some("ani-hq/secret-repo"), Some("main")).unwrap();
        let listed = store.list_workspaces(10).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].repo.as_deref(), Some("ani-hq/secret-repo"));
        let raw_bytes_after = std::fs::read(&path).unwrap();
        let raw_lossy_after = String::from_utf8_lossy(&raw_bytes_after);
        assert!(!raw_lossy_after.contains("engram-secret-repo"));
        assert!(!raw_lossy_after.contains("ani-hq/secret-repo"));

        // Verify preferences survive clear_cache.
        store.set_preference("preferred_terminal", "ghostty").unwrap();
        store.clear_cache().unwrap();
        assert_eq!(store.get_preference("preferred_terminal").as_deref(), Some("ghostty"));

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn unreadable_wal_items_are_discarded_instead_of_wedging_queue() {
        let path = std::env::temp_dir().join(format!("engramd-wal-corrupt-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);

        let store_a = EncryptedLocalStore::open(&path, [1u8; 32]).unwrap();
        store_a.enqueue_wal("req_old_key", "record_action", r#"{"summary":"old"}"#).unwrap();
        drop(store_a);

        // Open same DB with a rotated key and enqueue a valid item.
        let store_b = EncryptedLocalStore::open(&path, [2u8; 32]).unwrap();
        store_b.enqueue_wal("req_new_key", "record_action", r#"{"summary":"new"}"#).unwrap();
        assert_eq!(store_b.stats().unwrap().wal_pending, 2);

        let due = store_b.due_wal_items(10).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].request_id, "req_new_key");
        // The unreadable row was marked discarded so it no longer inflates wal_pending or wal_failed.
        let stats = store_b.stats().unwrap();
        assert_eq!(stats.wal_pending, 1);
        assert_eq!(stats.wal_failed, 0);

        store_b.mark_wal_sent(due[0].id).unwrap();
        assert_eq!(store_b.stats().unwrap().wal_pending, 0);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn requeue_and_dismiss_failed_wal_handle_transient_vs_permanent_errors() {
        let path = std::env::temp_dir().join(format!("engramd-wal-retry-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);

        let store = EncryptedLocalStore::open(&path, [7u8; 32]).unwrap();
        let transient_id = store.enqueue_wal("req_net_1", "record_action", r#"{"summary":"net"}"#).unwrap();
        let conflict_id = store.enqueue_wal("req_conf_1", "checkpoint_task", r#"{"title":"stale"}"#).unwrap();

        for _ in 0..MAX_WAL_ATTEMPTS {
            store.mark_wal_retry(transient_id, "cloud_unreachable: timed out reading response").unwrap();
            store.mark_wal_retry(conflict_id, r#"{"ok":false,"code":"revision_conflict"}"#).unwrap();
        }
        assert_eq!(store.stats().unwrap().wal_failed, 2);

        // Permanent validation/conflict error is recognized; transient network timeout is retryable.
        assert!(is_permanent_wal_error(r#"{"ok":false,"code":"revision_conflict"}"#));
        assert!(is_permanent_wal_error(r#"{"ok":false,"code":"record_too_large"}"#));
        assert!(!is_permanent_wal_error("cloud_unreachable: timed out reading response"));

        // Manual Retry requeues transient failures and drops permanent conflicts.
        let requeued = store.requeue_failed_wal().unwrap();
        assert_eq!(requeued, 1);
        let stats = store.stats().unwrap();
        assert_eq!(stats.wal_failed, 0);
        assert_eq!(stats.wal_pending, 1);

        // Dismiss removes remaining failed entries cleanly.
        for _ in 0..MAX_WAL_ATTEMPTS {
            store.mark_wal_retry(transient_id, "cloud_unreachable: offline").unwrap();
        }
        assert_eq!(store.stats().unwrap().wal_failed, 1);
        assert_eq!(store.dismiss_failed_wal().unwrap(), 1);
        assert_eq!(store.stats().unwrap().wal_failed, 0);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn prunes_old_sent_wal_rows_keeping_latest_500_and_preserving_pending_failed() {
        let path = std::env::temp_dir().join(format!("engramd-wal-prune-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);

        let store = EncryptedLocalStore::open(&path, [9u8; 32]).unwrap();
        let pending_id = store.enqueue_wal("req_pending_keep", "record_action", r#"{"s":"p"}"#).unwrap();
        let failed_id = store.enqueue_wal("req_failed_keep", "record_action", r#"{"s":"f"}"#).unwrap();
        for _ in 0..MAX_WAL_ATTEMPTS {
            store.mark_wal_retry(failed_id, "cloud_unreachable: offline").unwrap();
        }
        // Insert 560 sent rows; periodic prune every 50 mark_wal_sent calls trims sent back to 500.
        let mut last_sent_id = 0i64;
        for i in 0..560 {
            let id = store.enqueue_wal(&format!("req_sent_{i}"), "record_action", r#"{"s":"ok"}"#).unwrap();
            store.mark_wal_sent(id).unwrap();
            last_sent_id = id;
        }

        let count_status = |s: &EncryptedLocalStore, st: &str| -> i64 {
            s.conn
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM wal_queue WHERE status = ?1", params![st], |r| r.get(0))
                .unwrap()
        };
        assert!(count_status(&store, "sent") <= MAX_SENT_WAL_ROWS + WAL_SENT_PRUNE_INTERVAL as i64);
        assert!(store.prune_sent_wal().unwrap() <= WAL_SENT_PRUNE_INTERVAL as usize);
        assert_eq!(count_status(&store, "sent"), MAX_SENT_WAL_ROWS);
        assert_eq!(count_status(&store, "pending"), 1);
        assert_eq!(count_status(&store, "failed"), 1);

        // Oldest sent row was removed; newest sent, pending, and failed rows remain.
        let has_id = |id: i64| -> bool {
            store
                .conn
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM wal_queue WHERE id = ?1", params![id], |r| r.get::<_, i64>(0))
                .unwrap()
                == 1
        };
        assert!(has_id(pending_id));
        assert!(has_id(failed_id));
        assert!(has_id(last_sent_id));

        // Startup open() also prunes sent rows beyond MAX_SENT_WAL_ROWS.
        for i in 560..620 {
            let id = store.enqueue_wal(&format!("req_sent_{i}"), "record_action", r#"{"s":"ok"}"#).unwrap();
            store
                .conn
                .lock()
                .unwrap()
                .execute("UPDATE wal_queue SET status = 'sent' WHERE id = ?1", params![id])
                .unwrap();
        }
        assert!(count_status(&store, "sent") > MAX_SENT_WAL_ROWS);
        drop(store);

        let reopened = EncryptedLocalStore::open(&path, [9u8; 32]).unwrap();
        assert_eq!(count_status(&reopened, "sent"), MAX_SENT_WAL_ROWS);
        assert_eq!(count_status(&reopened, "pending"), 1);
        assert_eq!(count_status(&reopened, "failed"), 1);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn rate_limit_and_overload_errors_apply_minimum_30s_backoff_and_cooldown() {
        let path = std::env::temp_dir().join(format!("engramd-wal-429-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);

        let store = EncryptedLocalStore::open(&path, [11u8; 32]).unwrap();
        let rl_id = store.enqueue_wal("req_429", "record_action", r#"{"s":"rl"}"#).unwrap();
        let err_429 = "cloud_unreachable: https://example.test/mcp: status code 429";
        assert!(!is_permanent_wal_error(err_429));
        assert!(is_wal_rate_limit_or_overload_error(err_429));
        assert!(is_wal_cooldown_error(err_429));
        assert!(is_wal_cooldown_error("status code 503"));
        assert!(is_wal_cooldown_error("io: timed out"));
        assert!(!is_wal_cooldown_error("revision_conflict"));

        let before = now_ms();
        store.mark_wal_retry(rl_id, err_429).unwrap();
        let next_retry: i64 = store
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT next_retry FROM wal_queue WHERE id = ?1", params![rl_id], |r| r.get(0))
            .unwrap();
        assert!(
            next_retry - before >= WAL_RATE_LIMIT_COOLDOWN_MS - 500,
            "expected >= 30s backoff on 429, got {}ms",
            next_retry - before
        );

        assert_eq!(store.wal_cooldown_remaining_ms(), 0);
        store.set_wal_cooldown_ms(WAL_RATE_LIMIT_COOLDOWN_MS);
        assert!(store.wal_cooldown_remaining_ms() > 25_000);
        // Setting a shorter cooldown never shortens an active longer cooldown.
        store.set_wal_cooldown_ms(5_000);
        assert!(store.wal_cooldown_remaining_ms() > 25_000);

        let _ = std::fs::remove_file(&path);
    }
}
