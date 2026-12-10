use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use engram_core::url_policy::validate_engram_endpoint;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const KEYCHAIN_SERVICE: &str = "computer.ani.engramd.root";
const KEYCHAIN_ACCOUNT: &str = "default";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RootCredential {
    pub host: String,
    pub token: String,
    pub workspace_slug: Option<String>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialBackend {
    MacOsKeychain,
    EncryptedFileVault,
}

impl CredentialBackend {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::MacOsKeychain => "macos-keychain",
            Self::EncryptedFileVault => "encrypted-file-vault",
        }
    }
}

pub struct CredentialStore {
    data_dir: PathBuf,
    force_file_vault: bool,
}

impl CredentialStore {
    pub fn new(data_dir: PathBuf) -> Self {
        let force_file_vault = std::env::var("ENGRAMD_USE_FILE_VAULT")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false)
            || !cfg!(target_os = "macos");
        Self {
            data_dir,
            force_file_vault,
        }
    }

    pub fn backend(&self) -> CredentialBackend {
        if self.force_file_vault {
            CredentialBackend::EncryptedFileVault
        } else {
            CredentialBackend::MacOsKeychain
        }
    }

    pub fn save(&self, cred: &RootCredential) -> Result<(), String> {
        let valid_host = validate_engram_endpoint(&cred.host)?;
        if cred.token.trim().len() < 12 {
            return Err("Root credential token is too short.".into());
        }
        let clean = RootCredential {
            host: valid_host,
            token: cred.token.trim().to_string(),
            workspace_slug: cred.workspace_slug.clone(),
            updated_at_ms: cred.updated_at_ms,
        };
        let encoded = serde_json::to_string(&clean).map_err(|e| e.to_string())?;
        if !self.force_file_vault && cfg!(target_os = "macos") {
            if macos_keychain_set(&encoded).is_ok() {
                // Remove any legacy fallback vault file once Keychain holds the secret.
                let _ = fs::remove_file(self.vault_path());
                return Ok(());
            }
        }
        self.save_encrypted_file(&encoded)
    }

    pub fn load(&self) -> Result<Option<RootCredential>, String> {
        if !self.force_file_vault && cfg!(target_os = "macos") {
            if let Ok(Some(raw)) = macos_keychain_get() {
                if let Ok(parsed) = serde_json::from_str::<RootCredential>(&raw) {
                    return Ok(Some(parsed));
                }
            }
        }
        self.load_encrypted_file()
    }

    pub fn delete(&self) -> Result<(), String> {
        if !self.force_file_vault && cfg!(target_os = "macos") {
            let _ = macos_keychain_delete();
        }
        let path = self.vault_path();
        if path.exists() {
            fs::remove_file(path).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Derives a 32-byte symmetric encryption key for the local SQLite hot cache & WAL
    /// from the stored root credential (or a locally persisted 0600 keyfile if unauthenticated).
    pub fn local_db_key(&self) -> Result<[u8; 32], String> {
        if let Ok(Some(cred)) = self.load() {
            let mut hasher = Sha256::new();
            hasher.update(b"engramd/sqlite-cache-key/v1:");
            hasher.update(cred.host.as_bytes());
            hasher.update(b":");
            hasher.update(cred.token.as_bytes());
            return Ok(hasher.finalize().into());
        }
        let key_path = self.data_dir.join("local.key");
        if let Ok(bytes) = fs::read(&key_path) {
            if bytes.len() == 32 {
                let mut out = [0u8; 32];
                out.copy_from_slice(&bytes);
                return Ok(out);
            }
        }
        fs::create_dir_all(&self.data_dir).map_err(|e| e.to_string())?;
        let mut key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);
        write_private_bytes(&key_path, &key)?;
        Ok(key)
    }

    fn vault_path(&self) -> PathBuf {
        self.data_dir.join("root-credential.vault")
    }

    fn vault_key(&self) -> Result<[u8; 32], String> {
        let key_path = self.data_dir.join("vault.key");
        if let Ok(bytes) = fs::read(&key_path) {
            if bytes.len() == 32 {
                let mut out = [0u8; 32];
                out.copy_from_slice(&bytes);
                return Ok(out);
            }
        }
        fs::create_dir_all(&self.data_dir).map_err(|e| e.to_string())?;
        let mut key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);
        write_private_bytes(&key_path, &key)?;
        Ok(key)
    }

    fn save_encrypted_file(&self, plaintext: &str) -> Result<(), String> {
        fs::create_dir_all(&self.data_dir).map_err(|e| e.to_string())?;
        let key = self.vault_key()?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
        let mut nonce_bytes = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|_| "Failed to encrypt root credential.".to_string())?;
        let envelope = format!(
            "v1:{}:{}",
            URL_SAFE_NO_PAD.encode(nonce_bytes),
            URL_SAFE_NO_PAD.encode(ciphertext)
        );
        write_private_bytes(&self.vault_path(), envelope.as_bytes())
    }

    fn load_encrypted_file(&self) -> Result<Option<RootCredential>, String> {
        let path = self.vault_path();
        if !path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let parts: Vec<&str> = raw.trim().split(':').collect();
        if parts.len() != 3 || parts[0] != "v1" {
            return Err("Corrupted credential vault envelope.".into());
        }
        let nonce_bytes = URL_SAFE_NO_PAD
            .decode(parts[1])
            .map_err(|_| "Invalid vault nonce.".to_string())?;
        let ciphertext = URL_SAFE_NO_PAD
            .decode(parts[2])
            .map_err(|_| "Invalid vault ciphertext.".to_string())?;
        if nonce_bytes.len() != 12 {
            return Err("Invalid vault nonce length.".into());
        }
        let key = self.vault_key()?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
        let plaintext = cipher
            .decrypt(Nonce::from_slice(&nonce_bytes), ciphertext.as_ref())
            .map_err(|_| "Failed to decrypt root credential.".to_string())?;
        let parsed = serde_json::from_slice::<RootCredential>(&plaintext)
            .map_err(|e| format!("Invalid root credential JSON: {e}"))?;
        Ok(Some(parsed))
    }
}

pub fn write_private_bytes(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| "Invalid target path.".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = parent.join(format!(
        ".{}.tmp.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("engram"),
        std::process::id()
    ));
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

fn macos_keychain_set(secret: &str) -> Result<(), String> {
    let status = Command::new("/usr/bin/security")
        .args([
            "add-generic-password",
            "-U",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            KEYCHAIN_ACCOUNT,
            "-w",
            secret,
        ])
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("security add-generic-password exited with {status}"))
    }
}

fn macos_keychain_get() -> Result<Option<String>, String> {
    let output = Command::new("/usr/bin/security")
        .args([
            "find-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            KEYCHAIN_ACCOUNT,
            "-w",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if value.is_empty() {
            Ok(None)
        } else {
            Ok(Some(value))
        }
    } else {
        Ok(None)
    }
}

fn macos_keychain_delete() -> Result<(), String> {
    let _ = Command::new("/usr/bin/security")
        .args([
            "delete-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            KEYCHAIN_ACCOUNT,
        ])
        .status();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_file_vault_roundtrip_and_zero_plaintext_on_disk() {
        let dir = std::env::temp_dir().join(format!("engramd-vault-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = CredentialStore {
            data_dir: dir.clone(),
            force_file_vault: true,
        };
        let cred = RootCredential {
            host: "https://engram.ani.computer".into(),
            token: "eng_1234567890abcdef1234567890".into(),
            workspace_slug: Some("personal".into()),
            updated_at_ms: 1700000000000,
        };
        store.save(&cred).expect("save succeeds");
        let on_disk = fs::read_to_string(dir.join("root-credential.vault")).unwrap();
        assert!(!on_disk.contains("eng_1234567890"), "token must never appear plaintext on disk");
        let loaded = store.load().unwrap().expect("should load saved credential");
        assert_eq!(loaded.token, cred.token);
        assert_eq!(loaded.host, "https://engram.ani.computer");
        store.delete().unwrap();
        assert!(store.load().unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
