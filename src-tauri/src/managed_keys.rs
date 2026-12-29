//! Device-bound SSH private keys. Only summaries cross the UI boundary.
//! Portable material is consumed by the native backup and cloud modules.
use crate::commands::{dev_master_key_path, master_key, open_with_key, seal_with_key};
use crate::ssh::auto_auth::decode_identity;
use russh::keys::{
    ssh_key::{LineEnding, SshSig},
    HashAlg, PrivateKey, PublicKey,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;

pub(crate) static MUTATION_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const VAULT_AAD: &[u8] = b"r-shell/ssh-managed-key-vault/v1";
const PROOF_NAMESPACE: &str = "r-shell/managed-ssh-private-key/v1";
const MAX_KEY_BYTES: usize = 256 * 1024;
const MAX_VAULT_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PortableKey {
    pub id: String,
    pub name: String,
    pub algorithm: String,
    pub encrypted: bool,
    pub text: String,
    pub public_key: String,
    pub proof: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passphrase: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySummary {
    pub(crate) id: String,
    name: String,
    algorithm: String,
    encrypted: bool,
    portable: bool,
    has_passphrase: bool,
    pending_withdrawal: bool,
}
#[derive(Serialize)]
pub struct InspectedKey {
    id: String,
    algorithm: String,
    encrypted: bool,
}

#[derive(Default)]
pub(crate) struct VaultSnapshot {
    pub revision: u64,
    pub keys: BTreeMap<String, PortableKey>,
    pub withdrawals: BTreeSet<String>,
    pub local_only: BTreeSet<String>,
}

#[derive(Default, Clone, Serialize, Deserialize)]
pub(crate) struct VaultPatch {
    pub upsert: Vec<PortableKey>,
    pub withdraw: BTreeSet<String>,
    pub acknowledge: BTreeSet<String>,
    #[serde(default)]
    pub preserve_passphrases: bool,
}

impl VaultPatch {
    pub fn validate(&self) -> Result<(), String> {
        let mut ids = BTreeSet::new();
        for key in &self.upsert {
            if self.withdraw.contains(&key.id) || !ids.insert(&key.id) {
                return Err("MANAGED_KEY_CONFLICT".into());
            }
            Vault::validate_portable(key)?;
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
struct Entry {
    id: String,
    name: String,
    algorithm: String,
    encrypted: bool,
    public_key: String,
    proof: String,
    // Independent, identity-bound envelopes keep private bytes sealed when
    // listing, renaming or inspecting references in the encrypted local index.
    sealed_private_key: String,
    portable: bool,
    sealed_passphrase: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Data {
    revision: u64,
    entries: BTreeMap<String, Entry>,
    withdrawals: BTreeSet<String>,
    applied: BTreeSet<String>,
}

impl Data {
    fn summary(&self, entry: &Entry) -> KeySummary {
        KeySummary {
            id: entry.id.clone(),
            name: entry.name.clone(),
            algorithm: entry.algorithm.clone(),
            encrypted: entry.encrypted,
            portable: entry.portable,
            has_passphrase: entry.sealed_passphrase.is_some(),
            pending_withdrawal: self.withdrawals.contains(&entry.id),
        }
    }
}

#[derive(Clone)]
pub(crate) struct Vault {
    file: PathBuf,
    machine_key: Arc<dyn Fn() -> Result<Vec<u8>, String> + Send + Sync>,
}

fn private_aad(id: &str) -> Vec<u8> {
    format!("r-shell/managed-key-private/v1/{id}").into_bytes()
}

fn phrase_aad(id: &str) -> Vec<u8> {
    format!("r-shell/managed-key-passphrase/v1/{id}").into_bytes()
}

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 256 && !name.chars().any(char::is_control)
}

fn encrypted_text(text: &str) -> bool {
    text.contains("BEGIN ENCRYPTED PRIVATE KEY")
        || text.contains("Proc-Type: 4,ENCRYPTED")
        || PrivateKey::from_openssh(text).is_ok_and(|key| key.is_encrypted())
}

fn decode(text: &str, phrase: Option<&str>) -> Result<(PrivateKey, bool), String> {
    if text.len() > MAX_KEY_BYTES || text.is_empty() {
        return Err("MANAGED_KEY_INVALID".into());
    }
    let locked = encrypted_text(text);
    if locked && phrase.is_none() {
        return Err("MANAGED_KEY_LOCKED".into());
    }
    decode_identity(text, phrase, locked)
        .map(|key| (key, locked))
        .map_err(|_| {
            if locked {
                "MANAGED_KEY_BAD_PASSPHRASE"
            } else {
                "MANAGED_KEY_INVALID"
            }
            .into()
        })
}

fn public_id(public: &PublicKey) -> String {
    public.fingerprint(HashAlg::Sha256).to_string()
}

impl Vault {
    #[cfg(test)]
    pub(crate) fn for_test(path: PathBuf, key: [u8; 32]) -> Self {
        Self {
            file: path,
            machine_key: Arc::new(move || Ok(key.to_vec())),
        }
    }

    pub(crate) fn update(
        &self,
        id: String,
        name: Option<String>,
        portable: Option<bool>,
        forget_passphrase: Option<bool>,
    ) -> Result<KeySummary, String> {
        self.access(|data, _| {
            let entry = data.entries.get_mut(&id).ok_or("MANAGED_KEY_MISSING")?;
            if let Some(name) = name {
                if !valid_name(&name) {
                    return Err("MANAGED_KEY_NAME".into());
                }
                entry.name = name.trim().into();
            }
            if let Some(portable) = portable {
                if !portable && entry.portable {
                    data.withdrawals.insert(id.clone());
                }
                if portable {
                    data.withdrawals.remove(&id);
                }
                entry.portable = portable;
            }
            if forget_passphrase.unwrap_or(false) {
                entry.sealed_passphrase = None;
            }
            Ok((data.summary(&data.entries[&id]), true))
        })
    }

    pub fn for_app(app: &tauri::AppHandle) -> Result<Self, String> {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let dev = dev_master_key_path(app)?;
        Ok(Self {
            file: dir
                .join(if dev.is_some() {
                    "managed-keys-dev-v1"
                } else {
                    "managed-keys-v1"
                })
                .join("vault.enc"),
            machine_key: Arc::new(move || master_key(dev.as_deref())),
        })
    }

    // The lock file stays at a fixed inode across atomic replacement. OS locks
    // also protect simultaneous app processes and are released on a crash.
    fn lock(&self) -> Result<File, String> {
        let dir = self.file.parent().ok_or("MANAGED_KEY_STORAGE")?;
        fs::create_dir_all(dir).map_err(|_| "MANAGED_KEY_STORAGE")?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("vault.lock"))
            .map_err(|_| "MANAGED_KEY_STORAGE")?;
        lock.lock().map_err(|_| "MANAGED_KEY_STORAGE")?;
        Ok(lock)
    }

    fn read_locked(&self) -> Result<(Data, Vec<u8>), String> {
        let key = (self.machine_key)()?;
        let data = match File::open(&self.file) {
            Ok(file) => {
                let sealed = bounded_text(file, MAX_VAULT_BYTES)?;
                let text =
                    open_with_key(&key, &sealed, VAULT_AAD).map_err(|_| "MANAGED_KEY_STORAGE")?;
                serde_json::from_str(&text).map_err(|_| "MANAGED_KEY_STORAGE")?
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Data::default(),
            Err(_) => return Err("MANAGED_KEY_STORAGE".into()),
        };
        Ok((data, key))
    }

    /// A cloud publisher holds this OS lock through its conditional write so
    /// another process cannot withdraw permission after the last revision check.
    pub(crate) fn lock_revision(&self, expected: u64) -> Result<File, String> {
        let lock = self.lock()?;
        if self.read_locked()?.0.revision != expected {
            return Err("SYNC_STALE".into());
        }
        Ok(lock)
    }

    fn access<T>(
        &self,
        action: impl FnOnce(&mut Data, &[u8]) -> Result<(T, bool), String>,
    ) -> Result<T, String> {
        let _lock = self.lock()?;
        let (mut data, key) = self.read_locked()?;
        let (result, changed) = action(&mut data, &key)?;
        if changed {
            let dir = self.file.parent().ok_or("MANAGED_KEY_STORAGE")?;
            data.revision = data.revision.checked_add(1).ok_or("MANAGED_KEY_STORAGE")?;
            let text = serde_json::to_string(&data).map_err(|_| "MANAGED_KEY_STORAGE")?;
            let sealed = seal_with_key(&key, &text, VAULT_AAD)?;
            if sealed.len() > MAX_VAULT_BYTES {
                return Err("MANAGED_KEY_TOO_LARGE".into());
            }
            let mut file =
                tempfile::NamedTempFile::new_in(dir).map_err(|_| "MANAGED_KEY_STORAGE")?;
            file.write_all(sealed.as_bytes())
                .and_then(|_| file.as_file().sync_all())
                .map_err(|_| "MANAGED_KEY_STORAGE")?;
            file.persist(&self.file)
                .map_err(|_| "MANAGED_KEY_STORAGE")?;
            #[cfg(unix)]
            File::open(dir)
                .and_then(|f| f.sync_all())
                .map_err(|_| "MANAGED_KEY_STORAGE")?;
        }
        Ok(result)
    }

    fn exists(&self) -> Result<bool, String> {
        self.file
            .try_exists()
            .map_err(|_| "MANAGED_KEY_STORAGE".into())
    }

    fn list(&self) -> Result<Vec<KeySummary>, String> {
        // Listing an empty vault must not create a master key in the OS keyring.
        if !self.exists()? {
            return Ok(Vec::new());
        }
        self.access(|data, _| {
            Ok((
                data.entries.values().map(|e| data.summary(e)).collect(),
                false,
            ))
        })
    }

    pub fn snapshot(&self, include_passphrases: bool) -> Result<VaultSnapshot, String> {
        if !self.exists()? {
            return Ok(VaultSnapshot::default());
        }
        self.access(|data, master| {
            let mut snapshot = VaultSnapshot {
                revision: data.revision,
                withdrawals: data.withdrawals.clone(),
                ..Default::default()
            };
            for (id, entry) in &data.entries {
                if entry.portable {
                    let mut key = PortableKey {
                        id: id.clone(),
                        name: entry.name.clone(),
                        algorithm: entry.algorithm.clone(),
                        encrypted: entry.encrypted,
                        public_key: entry.public_key.clone(),
                        proof: entry.proof.clone(),
                        text: open_with_key(master, &entry.sealed_private_key, &private_aad(id))?,
                        passphrase: None,
                    };
                    if include_passphrases {
                        key.passphrase = entry
                            .sealed_passphrase
                            .as_ref()
                            .map(|p| open_with_key(master, p, &phrase_aad(id)))
                            .transpose()?;
                    }
                    snapshot.keys.insert(id.clone(), key);
                } else {
                    snapshot.local_only.insert(id.clone());
                }
            }
            Ok((snapshot, false))
        })
    }

    pub fn validate_portable(key: &PortableKey) -> Result<(), String> {
        if !valid_name(&key.name)
            || (!key.encrypted && key.passphrase.is_some())
            || key.text.len() > MAX_KEY_BYTES
            || key.proof.len() > 32768
            || key.public_key.len() > 32768
            || key.encrypted != encrypted_text(&key.text)
        {
            return Err("MANAGED_KEY_INVALID".into());
        }
        let public = PublicKey::from_openssh(&key.public_key).map_err(|_| "MANAGED_KEY_INVALID")?;
        if public_id(&public) != key.id || public.algorithm().to_string() != key.algorithm {
            return Err("MANAGED_KEY_MISMATCH".into());
        }
        let sig = SshSig::from_pem(&key.proof).map_err(|_| "MANAGED_KEY_INVALID")?;
        public
            .verify(PROOF_NAMESPACE, key.text.as_bytes(), &sig)
            .map_err(|_| "MANAGED_KEY_MISMATCH")?;
        if !key.encrypted || key.passphrase.is_some() {
            let (parsed, _) = decode(&key.text, key.passphrase.as_deref())?;
            if public_id(parsed.public_key()) != key.id {
                return Err("MANAGED_KEY_MISMATCH".into());
            }
        }
        Ok(())
    }

    fn stored(mut key: PortableKey, master: &[u8], portable: bool) -> Result<Entry, String> {
        let phrase = key
            .passphrase
            .take()
            .map(|p| seal_with_key(master, &p, &phrase_aad(&key.id)))
            .transpose()?;
        Ok(Entry {
            sealed_private_key: seal_with_key(master, &key.text, &private_aad(&key.id))?,
            id: key.id,
            name: key.name,
            algorithm: key.algorithm,
            encrypted: key.encrypted,
            public_key: key.public_key,
            proof: key.proof,
            portable,
            sealed_passphrase: phrase,
        })
    }

    pub fn has_applied(&self, id: &str) -> Result<bool, String> {
        if !self.exists()? {
            return Ok(false);
        }
        self.access(|data, _| Ok((data.applied.contains(id), false)))
    }

    pub fn apply(
        &self,
        expected_revision: u64,
        operation_id: &str,
        patch: &VaultPatch,
    ) -> Result<(), String> {
        self.access(|data, master| {
            if data.applied.contains(operation_id) {
                return Ok(((), false));
            }
            if data.revision != expected_revision {
                return Err("SYNC_STALE".into());
            }
            patch.validate()?;
            for key in &patch.upsert {
                let previous = data.entries.get(&key.id);
                if previous.is_some_and(|e| !e.portable) || data.withdrawals.contains(&key.id) {
                    return Err("SYNC_STALE".into());
                }
                let mut entry = Self::stored(key.clone(), master, true)?;
                if patch.preserve_passphrases {
                    // A different encoding of the same key may use another
                    // passphrase. Retain a saved phrase only for identical bytes.
                    entry.sealed_passphrase = previous
                        .filter(|e| e.proof == key.proof)
                        .and_then(|e| e.sealed_passphrase.clone());
                }
                data.entries.insert(key.id.clone(), entry);
            }
            for id in &patch.withdraw {
                if let Some(entry) = data.entries.get_mut(id) {
                    entry.portable = false;
                }
            }
            for id in &patch.acknowledge {
                data.withdrawals.remove(id);
            }
            data.applied.insert(operation_id.to_owned());
            Ok(((), true))
        })
    }

    pub fn restore_missing(
        &self,
        operation_id: &str,
        keys: Vec<PortableKey>,
    ) -> Result<(), String> {
        self.access(|data, master| {
            if data.applied.contains(operation_id) {
                return Ok(((), false));
            }
            let mut ids = BTreeSet::new();
            for key in keys {
                Self::validate_portable(&key)?;
                if !ids.insert(key.id.clone()) {
                    return Err("MANAGED_KEY_CONFLICT".into());
                }
                let portable = !data.withdrawals.contains(&key.id);
                if !data.entries.contains_key(&key.id) {
                    data.entries
                        .insert(key.id.clone(), Self::stored(key, master, portable)?);
                }
            }
            data.applied.insert(operation_id.into());
            Ok(((), true))
        })
    }

    pub(crate) fn import(
        &self,
        text: String,
        name: String,
        phrase: Option<String>,
        remember: bool,
        portable: bool,
        expected_id: Option<String>,
    ) -> Result<KeySummary, String> {
        let (parsed, encrypted) = decode(&text, phrase.as_deref())?;
        let id = public_id(parsed.public_key());
        if expected_id.as_ref().is_some_and(|expected| expected != &id) {
            return Err("MANAGED_KEY_MISMATCH".into());
        }
        let name = name.trim().to_owned();
        if !valid_name(&name) {
            return Err("MANAGED_KEY_NAME".into());
        }
        self.access(|data, master| {
            if let Some(entry) = data.entries.get(&id) {
                return Ok((data.summary(entry), false));
            }
            let public_key = parsed
                .public_key()
                .to_openssh()
                .map_err(|_| "MANAGED_KEY_INVALID")?;
            // A portable backup can authenticate an encrypted source on a new
            // device without requiring the private key's original passphrase.
            let proof = parsed
                .sign(PROOF_NAMESPACE, HashAlg::Sha256, text.as_bytes())
                .and_then(|sig| sig.to_pem(LineEnding::LF))
                .map_err(|_| "MANAGED_KEY_INVALID")?;
            let key = PortableKey {
                id: id.clone(),
                algorithm: parsed.algorithm().to_string(),
                name,
                public_key,
                proof,
                text,
                encrypted,
                passphrase: if encrypted && remember { phrase } else { None },
            };
            let entry = Self::stored(key, master, portable)?;
            if portable {
                data.withdrawals.remove(&id);
            }
            let summary = data.summary(&entry);
            data.entries.insert(id, entry);
            Ok((summary, true))
        })
    }

    pub(crate) fn revision_for_key(&self, id: &str) -> Result<u64, String> {
        let fingerprint = id
            .parse::<russh::keys::ssh_key::Fingerprint>()
            .map_err(|_| "MANAGED_KEY_INVALID")?;
        if fingerprint.algorithm() != HashAlg::Sha256 || fingerprint.to_string() != id {
            return Err("MANAGED_KEY_INVALID".into());
        }
        if !self.exists()? {
            return Err(format!("MANAGED_KEY_MISSING: {id}"));
        }
        self.access(|data, _| {
            if !data.entries.contains_key(id) {
                return Err(format!("MANAGED_KEY_MISSING: {id}"));
            }
            Ok((data.revision, false))
        })
    }

    fn for_auth(&self, id: &str) -> Result<(String, Option<String>), String> {
        self.access(|data, master| {
            let entry = data
                .entries
                .get(id)
                .ok_or_else(|| format!("MANAGED_KEY_MISSING: {id}"))?;
            let phrase = entry
                .sealed_passphrase
                .as_ref()
                .map(|p| open_with_key(master, p, &phrase_aad(id)))
                .transpose()?;
            Ok((
                (
                    open_with_key(master, &entry.sealed_private_key, &private_aad(id))?,
                    phrase,
                ),
                false,
            ))
        })
    }

    pub(crate) fn remember(&self, id: &str, phrase: &str) -> Result<(), String> {
        self.access(|data, master| {
            let entry = data.entries.get_mut(id).ok_or("MANAGED_KEY_MISSING")?;
            let text = open_with_key(master, &entry.sealed_private_key, &private_aad(id))?;
            let (parsed, locked) = decode(&text, Some(phrase))?;
            if !locked || public_id(parsed.public_key()) != id {
                return Err("MANAGED_KEY_MISMATCH".into());
            }
            entry.sealed_passphrase = Some(seal_with_key(master, phrase, &phrase_aad(id))?);
            Ok(((), true))
        })
    }
}

fn bounded_text(file: File, limit: usize) -> Result<String, String> {
    if !file
        .metadata()
        .map_err(|_| "MANAGED_KEY_STORAGE")?
        .is_file()
    {
        return Err("MANAGED_KEY_INVALID".into());
    }
    let mut text = String::new();
    file.take(limit as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| "MANAGED_KEY_INVALID")?;
    if text.len() > limit {
        return Err("MANAGED_KEY_TOO_LARGE".into());
    }
    Ok(text)
}

fn input(
    app: &tauri::AppHandle,
    text: Option<String>,
    path: Option<String>,
) -> Result<String, String> {
    let value = match (text, path) {
        (Some(text), None) if text.len() <= MAX_KEY_BYTES => text,
        (None, Some(path)) => {
            let path = Path::new(&path)
                .canonicalize()
                .map_err(|_| "MANAGED_KEY_FILE")?;
            if !app.fs_scope().is_allowed(&path) {
                return Err("MANAGED_KEY_FILE".into());
            }
            bounded_text(
                File::open(path).map_err(|_| "MANAGED_KEY_FILE")?,
                MAX_KEY_BYTES,
            )?
        }
        _ => return Err("MANAGED_KEY_INVALID".into()),
    };
    Ok(value.replace("\r\n", "\n"))
}

async fn worker<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| "MANAGED_KEY_STORAGE")?
}

#[tauri::command]
pub async fn managed_key_list(app: tauri::AppHandle) -> Result<Vec<KeySummary>, String> {
    worker(move || Vault::for_app(&app)?.list()).await
}

#[tauri::command]
pub async fn managed_key_inspect(
    app: tauri::AppHandle,
    text: Option<String>,
    path: Option<String>,
    passphrase: Option<String>,
) -> Result<InspectedKey, String> {
    worker(move || {
        let text = input(&app, text, path)?;
        let (key, encrypted) = decode(&text, passphrase.as_deref())?;
        Ok(InspectedKey {
            id: public_id(key.public_key()),
            algorithm: key.algorithm().to_string(),
            encrypted,
        })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn managed_key_import(
    app: tauri::AppHandle,
    text: Option<String>,
    path: Option<String>,
    name: String,
    passphrase: Option<String>,
    remember: bool,
    portable: bool,
    expected_id: Option<String>,
) -> Result<KeySummary, String> {
    let _guard = MUTATION_GATE.lock().await;
    let handle = app.clone();
    let summary = worker(move || {
        Vault::for_app(&handle)?.import(
            input(&handle, text, path)?,
            name,
            passphrase,
            remember,
            portable,
            expected_id,
        )
    })
    .await?;
    let _ = app.emit("managed-keys-changed", ());
    Ok(summary)
}

#[tauri::command]
pub async fn managed_key_update(
    app: tauri::AppHandle,
    id: String,
    name: Option<String>,
    portable: Option<bool>,
    forget_passphrase: Option<bool>,
) -> Result<KeySummary, String> {
    let _guard = MUTATION_GATE.lock().await;
    let handle = app.clone();
    let summary =
        worker(move || Vault::for_app(&handle)?.update(id, name, portable, forget_passphrase))
            .await?;
    let _ = app.emit("managed-keys-changed", ());
    Ok(summary)
}

#[tauri::command]
pub async fn managed_key_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let _guard = MUTATION_GATE.lock().await;
    let handle = app.clone();
    worker(move || {
        Vault::for_app(&handle)?.access(|data, _| {
            let entry = data.entries.remove(&id).ok_or("MANAGED_KEY_MISSING")?;
            if entry.portable {
                data.withdrawals.insert(id);
            }
            Ok(((), true))
        })
    })
    .await?;
    let _ = app.emit("managed-keys-changed", ());
    Ok(())
}

#[derive(Clone)]
pub struct ManagedAuth {
    vault: Vault,
    attempt_id: String,
    endpoint: String,
    reply: Option<crate::ssh::auto_auth::AuthReply>,
    passphrases: Option<crate::ssh::passphrase_store::PassphraseAttempt>,
}

impl std::fmt::Debug for ManagedAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ManagedAuth")
            .field("endpoint", &self.endpoint)
            .finish_non_exhaustive()
    }
}

impl ManagedAuth {
    pub(crate) fn new(
        vault: Vault,
        attempt_id: String,
        endpoint: String,
        reply: Option<crate::ssh::auto_auth::AuthReply>,
        passphrases: Option<crate::ssh::passphrase_store::PassphraseAttempt>,
    ) -> Self {
        Self {
            vault,
            attempt_id,
            endpoint,
            reply,
            passphrases,
        }
    }
    pub(crate) fn set_reply(&mut self, reply: crate::ssh::auto_auth::AuthReply) {
        self.reply = Some(reply);
    }

    pub(crate) async fn unlock(&self, id: &str) -> anyhow::Result<(PrivateKey, Option<String>)> {
        let vault = self.vault.clone();
        let id = id.to_owned();
        let reply = self.reply.clone();
        let attempt_id = self.attempt_id.clone();
        let endpoint = self.endpoint.clone();
        tokio::task::spawn_blocking(move || {
            let (text, stored) = vault.for_auth(&id).map_err(anyhow::Error::msg)?;
            if reply.as_ref().is_some_and(|r| r.skip) {
                anyhow::bail!("Managed key {id} was skipped");
            }
            let phrase = reply
                .as_ref()
                .and_then(|r| r.passphrase.as_deref())
                .or(stored.as_deref());
            match decode(&text, phrase) {
                Ok((parsed, encrypted)) => {
                    if public_id(parsed.public_key()) != id {
                        anyhow::bail!("MANAGED_KEY_MISMATCH");
                    }
                    let remember = reply
                        .filter(|r| encrypted && r.remember)
                        .and_then(|r| r.passphrase);
                    Ok((parsed, remember))
                }
                Err(err) if err == "MANAGED_KEY_LOCKED" || err == "MANAGED_KEY_BAD_PASSPHRASE" => {
                    Err(crate::ssh::auto_auth::AuthRequired {
                        attempt_id,
                        endpoint,
                        key_path: id.clone(),
                        key_digest: id.clone(),
                        managed_key_id: Some(id),
                        reason: if phrase.is_some() {
                            "incorrect_passphrase"
                        } else {
                            "encrypted_key"
                        },
                    }
                    .into())
                }
                Err(err) => Err(anyhow::Error::msg(err)),
            }
        })
        .await?
    }

    pub(crate) fn stage(&self, id: &str, phrase: String) {
        if let Some(attempt) = &self.passphrases {
            attempt.stage_managed(self.vault.clone(), id, phrase);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openssl::{rsa::Rsa, symm::Cipher};

    #[test]
    fn listing_a_fresh_install_never_contacts_the_keyring_or_creates_a_vault() {
        let dir = tempfile::tempdir().unwrap();
        let device = dir.path().join("fresh-device");
        let vault = Vault {
            file: device.join("vault.enc"),
            machine_key: Arc::new(|| panic!("listing an empty vault requested the master key")),
        };
        assert!(vault.list().unwrap().is_empty());
        assert!(
            !device.exists(),
            "a read-only list created the vault directory"
        );
    }

    #[test]
    fn transfer_encrypted_pem_without_phrase_and_verify_identity_on_restore() {
        let dir = tempfile::tempdir().unwrap();
        let a = Vault::for_test(dir.path().join("a/vault.enc"), [19; 32]);
        let b = Vault::for_test(dir.path().join("b/vault.enc"), [94; 32]);
        let rsa = Rsa::generate(2048).unwrap();
        let phrase = "fixture passphrase";
        let pem = String::from_utf8(
            rsa.private_key_to_pem_passphrase(Cipher::aes_256_cbc(), phrase.as_bytes())
                .unwrap(),
        )
        .unwrap();
        let id = a
            .import(
                pem.clone(),
                "Servers".into(),
                Some(phrase.into()),
                true,
                true,
                None,
            )
            .unwrap()
            .id;
        let duplicate = a
            .import(
                pem,
                "Duplicate".into(),
                Some(phrase.into()),
                false,
                false,
                Some(id.clone()),
            )
            .unwrap();
        assert_eq!(duplicate.name, "Servers");
        let mut record = a.snapshot(false).unwrap().keys.remove(&id).unwrap();
        assert!(record.passphrase.is_none());
        assert!(record.encrypted);
        assert_eq!(
            a.snapshot(true).unwrap().keys[&id].passphrase.as_deref(),
            Some(phrase)
        );
        b.restore_missing("test-backup", vec![record.clone()])
            .unwrap();
        assert!(b.for_auth(&id).unwrap().1.is_none());
        assert!(b.has_applied("test-backup").unwrap());
        assert!(!fs::read_to_string(&a.file).unwrap().contains("PRIVATE KEY"));
        assert_ne!(fs::read(&a.file).unwrap(), fs::read(&b.file).unwrap());
        record.text.push(' ');
        assert!(Vault::validate_portable(&record).is_err());
        assert!(b.restore_missing("invalid", vec![record]).is_err());
        assert!(!b.has_applied("invalid").unwrap());
    }

    #[test]
    fn local_only_and_withdrawal_survive_backup_and_stale_cloud_replay() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::for_test(dir.path().join("device/vault.enc"), [37; 32]);
        let key = PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
        let text = key.to_openssh(LineEnding::LF).unwrap().to_string();
        let id = vault
            .import(text, "Local".into(), None, false, false, None)
            .unwrap()
            .id;
        assert!(vault.snapshot(true).unwrap().keys.is_empty());
        vault.update(id.clone(), None, Some(true), None).unwrap();
        let snapshot = vault.snapshot(true).unwrap();
        let record = snapshot.keys[&id].clone();
        vault.update(id.clone(), None, Some(false), None).unwrap();
        let stale = VaultPatch {
            upsert: vec![record.clone()],
            ..Default::default()
        };
        assert_eq!(
            vault.apply(snapshot.revision, "stale", &stale).unwrap_err(),
            "SYNC_STALE"
        );
        vault.restore_missing("backup", vec![record]).unwrap();
        let snapshot = vault.snapshot(false).unwrap();
        assert!(snapshot.local_only.contains(&id) && snapshot.withdrawals.contains(&id));
        let patch = VaultPatch {
            acknowledge: BTreeSet::from([id.clone()]),
            ..Default::default()
        };
        vault.apply(snapshot.revision, "ack", &patch).unwrap();
        vault.apply(snapshot.revision, "ack", &patch).unwrap();
        let after = vault.snapshot(false).unwrap();
        assert!(after.withdrawals.is_empty() && after.local_only.contains(&id));
    }
}
