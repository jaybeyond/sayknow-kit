//! Pairwise trusted-device persistence (`app_data_dir/remote-trusted.json`).
//!
//! Written atomically (temp file with `0600` perms on Unix + rename), never
//! stored in OS Keychain so `named_entry` remains untouched and ad-hoc macOS
//! updates never trigger Keychain ACL prompts.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::protocol::sanitize_device_name;

pub const TRUSTED_FILE_NAME: &str = "remote-trusted.json";

#[derive(Clone, Serialize, Deserialize)]
pub struct TrustedPeerRecord {
    pub device_id: Uuid,
    pub name: String,
    pub pair_token_hex: String,
    pub paired_at: i64,
    pub last_seen: i64,
}

impl std::fmt::Debug for TrustedPeerRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TrustedPeerRecord")
            .field("device_id", &self.device_id)
            .field("name", &self.name)
            .field("pair_token_hex", &"[REDACTED]")
            .field("paired_at", &self.paired_at)
            .field("last_seen", &self.last_seen)
            .finish()
    }
}

/// Public summary exposed to the UI (never includes `pair_token_hex`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedPeerSummary {
    pub device_id: Uuid,
    pub name: String,
    pub paired_at: i64,
    pub last_seen: i64,
}

#[derive(Clone, Serialize, Deserialize)]
struct TrustedFile {
    version: u32,
    self_device_id: Uuid,
    peers: Vec<TrustedPeerRecord>,
}

impl TrustedFile {
    fn fresh() -> Self {
        Self {
            version: 1,
            self_device_id: Uuid::new_v4(),
            peers: Vec::new(),
        }
    }
}

#[derive(Clone)]
pub struct TrustedStore {
    path: PathBuf,
    data: TrustedFile,
}

impl TrustedStore {
    /// Load `remote-trusted.json` or recover cleanly from missing/corrupt data.
    /// Never overwrites disk on healthy loads or transient I/O errors (e.g.
    /// Windows sharing violations); only persists on initial creation, corrupt
    /// JSON recovery, or invalid-record pruning.
    pub fn load_or_create(path: PathBuf) -> Self {
        let (data, should_save) = match fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<TrustedFile>(&raw) {
                Ok(mut parsed) if parsed.version == 1 => {
                    let before = parsed.peers.len();
                    parsed.peers.retain(|p| decode_hex_32(&p.pair_token_hex).is_some());
                    let pruned = parsed.peers.len() != before;
                    (parsed, pruned)
                }
                _ => {
                    log::warn!("remote-trusted: corrupt store; regenerating self_device_id");
                    (TrustedFile::fresh(), true)
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => (TrustedFile::fresh(), true),
            Err(e) => {
                log::warn!("remote-trusted: transient read error ({e}); leaving on-disk store untouched");
                (TrustedFile::fresh(), false)
            }
        };
        let store = Self { path, data };
        if should_save {
            let _ = store.save();
        }
        store
    }

    pub fn self_device_id(&self) -> Uuid {
        self.data.self_device_id
    }

    pub fn list_summaries(&self) -> Vec<TrustedPeerSummary> {
        self.data
            .peers
            .iter()
            .map(|p| TrustedPeerSummary {
                device_id: p.device_id,
                name: p.name.clone(),
                paired_at: p.paired_at,
                last_seen: p.last_seen,
            })
            .collect()
    }

    pub fn is_trusted(&self, device_id: Uuid) -> bool {
        self.data.peers.iter().any(|p| p.device_id == device_id)
    }

    pub fn find_token(&self, device_id: Uuid) -> Option<Zeroizing<[u8; 32]>> {
        self.data
            .peers
            .iter()
            .find(|p| p.device_id == device_id)
            .and_then(|p| decode_hex_32(&p.pair_token_hex))
    }

    pub fn upsert_peer(
        &mut self,
        device_id: Uuid,
        name: &str,
        pair_token: &[u8; 32],
    ) -> io::Result<()> {
        let now = now_epoch_secs();
        let clean_name = sanitize_device_name(name);
        let hex = encode_hex(pair_token);
        if let Some(existing) = self.data.peers.iter_mut().find(|p| p.device_id == device_id) {
            existing.name = clean_name;
            existing.pair_token_hex = hex;
            existing.last_seen = now;
        } else {
            self.data.peers.push(TrustedPeerRecord {
                device_id,
                name: clean_name,
                pair_token_hex: hex,
                paired_at: now,
                last_seen: now,
            });
        }
        self.save()
    }

    pub fn touch_last_seen(&mut self, device_id: Uuid, name: Option<&str>) -> io::Result<()> {
        if let Some(existing) = self.data.peers.iter_mut().find(|p| p.device_id == device_id) {
            existing.last_seen = now_epoch_secs();
            if let Some(n) = name {
                existing.name = sanitize_device_name(n);
            }
            self.save()?;
        }
        Ok(())
    }

    pub fn remove_peer(&mut self, device_id: Uuid) -> io::Result<bool> {
        let before = self.data.peers.len();
        self.data.peers.retain(|p| p.device_id != device_id);
        let removed = self.data.peers.len() != before;
        if removed {
            self.save()?;
        }
        Ok(removed)
    }

    #[cfg(test)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn save(&self) -> io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_vec_pretty(&self.data)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        let tmp = self
            .path
            .with_extension(format!("tmp-{}", Uuid::new_v4()));
        write_private_file(&tmp, &json)?;
        if let Err(e) = fs::rename(&tmp, &self.path) {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        Ok(())
    }
}

fn write_private_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::write(path, bytes)
    }
}

pub fn generate_pair_token() -> io::Result<Zeroizing<[u8; 32]>> {
    let mut tok = Zeroizing::new([0u8; 32]);
    SystemRandom::new()
        .fill(&mut *tok)
        .map_err(|_| io::Error::other("system random failed"))?;
    Ok(tok)
}

pub fn short_id(id: Uuid) -> String {
    let s = id.simple().to_string();
    s[..8].to_string()
}

fn now_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn encode_hex(bytes: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn decode_hex_32(s: &str) -> Option<Zeroizing<[u8; 32]>> {
    if s.len() != 64 {
        return None;
    }
    let mut out = Zeroizing::new([0u8; 32]);
    for i in 0..32 {
        out[i] = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store_path(tag: &str) -> PathBuf {
        std::env::temp_dir()
            .join(format!("sayknow-remote-trusted-{tag}-{}", Uuid::new_v4()))
            .join(TRUSTED_FILE_NAME)
    }

    #[test]
    fn atomic_0600_upsert_remove_and_corrupt_recovery() {
        let path = temp_store_path("basic");
        let mut store = TrustedStore::load_or_create(path.clone());
        let peer_id = Uuid::new_v4();
        let tok = generate_pair_token().unwrap();
        store.upsert_peer(peer_id, "Office Mac", &tok).unwrap();
        assert!(store.is_trusted(peer_id));
        assert_eq!(*store.find_token(peer_id).unwrap(), *tok);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "remote-trusted.json must have 0600 mode");
        }

        // Reload persists self_device_id and peer without rewriting valid file.
        let reloaded = TrustedStore::load_or_create(path.clone());
        assert_eq!(reloaded.self_device_id(), store.self_device_id());
        assert_eq!(reloaded.list_summaries().len(), 1);
        assert_eq!(*reloaded.find_token(peer_id).unwrap(), *tok);

        // In-memory clone snapshot preserves identity and tokens with zero disk I/O.
        let snap = store.clone();
        assert_eq!(snap.self_device_id(), store.self_device_id());
        assert_eq!(*snap.find_token(peer_id).unwrap(), *tok);

        // Remove peer.
        assert!(store.remove_peer(peer_id).unwrap());
        assert!(!store.is_trusted(peer_id));
        assert!(store.find_token(peer_id).is_none());

        // Corrupt file recovers gracefully with fresh id and empty peers.
        fs::write(&path, b"{not valid json!!!").unwrap();
        let recovered = TrustedStore::load_or_create(path.clone());
        assert!(recovered.list_summaries().is_empty());
        assert_ne!(recovered.self_device_id(), store.self_device_id());

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
