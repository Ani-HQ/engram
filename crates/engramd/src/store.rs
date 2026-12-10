use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use rand::RngCore;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_CACHE_ENTRIES: i64 = 500;
const MAX_WAL_ATTEMPTS: i64 = 8;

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

/// Encrypted SQLite hot cache + durable offline write-ahead queue (ADR D9).
/// Every cached recall/canvas payload and queued write body is encrypted at rest
/// with AES-256-GCM before entering SQLite.
pub struct EncryptedLocalStore {
    conn: Mutex<Connection>,
    key: [u8; 32],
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
             CREATE INDEX IF NOT EXISTS wal_queue_due_idx ON wal_queue (status, next_retry ASC);",
        )
        .map_err(|e| e.to_string())?;
        Ok(Self {
            conn: Mutex::new(conn),
            key,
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
        for entry in rows {
            let (id, request_id, tool_name, nonce, ciphertext, attempts, created_at_ms) =
                entry.map_err(|e| e.to_string())?;
            if let Ok(plain) = self.decrypt(&nonce, &ciphertext) {
                if let Ok(arguments_json) = String::from_utf8(plain) {
                    items.push(WalItem {
                        id,
                        request_id,
                        tool_name,
                        arguments_json,
                        attempts,
                        created_at_ms,
                    });
                }
            }
        }
        Ok(items)
    }

    pub fn mark_wal_sent(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        conn.execute("UPDATE wal_queue SET status = 'sent', last_error = NULL WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn mark_wal_retry(&self, id: i64, error: &str) -> Result<(), String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| "store lock poisoned".to_string())?;
        let attempts: i64 = conn
            .query_row("SELECT attempts FROM wal_queue WHERE id = ?1", params![id], |r| r.get(0))
            .unwrap_or(0)
            + 1;
        let status = if attempts >= MAX_WAL_ATTEMPTS { "failed" } else { "pending" };
        let backoff_ms = 2_000_i64.saturating_mul(1_i64 << attempts.min(6));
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
        let _ = std::fs::remove_file(&path);
    }
}
