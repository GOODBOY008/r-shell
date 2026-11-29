//! Portable backups carry only opted-in keys. The webview handles ciphertext and
//! ordinary configuration. Native code authenticates, validates and re-seals keys.
use crate::commands::{
    dev_master_key_path, master_key, open_from_backup, open_with_key, seal_for_backup,
    seal_with_key,
};
use crate::managed_keys::{PortableKey, Vault, MUTATION_GATE};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Emitter, Manager};

const JOURNAL_AAD: &[u8] = b"r-shell-managed-key-backup-journal-v1";
type StorageImage = BTreeMap<String, Option<String>>;

fn binding(metadata: &str) -> Vec<u8> {
    [
        b"r-shell-managed-key-backup-v1\0".as_slice(),
        metadata.as_bytes(),
    ]
    .concat()
}

fn open_keys(
    passphrase: &str,
    sealed: &str,
    metadata: &str,
    remember: bool,
) -> Result<Vec<PortableKey>, String> {
    let json =
        open_from_backup(passphrase, sealed, &binding(metadata)).map_err(|_| "BACKUP_AUTH")?;
    let mut keys: Vec<PortableKey> = serde_json::from_str(&json).map_err(|_| "BACKUP_AUTH")?;
    let mut ids = BTreeSet::new();
    for key in &mut keys {
        Vault::validate_portable(key).map_err(|_| "BACKUP_AUTH")?;
        if !ids.insert(key.id.clone()) {
            return Err("BACKUP_AUTH".into());
        }
        if !remember {
            key.passphrase = None;
        }
    }
    Ok(keys)
}

fn export_keys(
    vault: &Vault,
    passphrase: &str,
    metadata: &str,
    include_passphrases: bool,
    expected_ids: &BTreeSet<String>,
) -> Result<String, String> {
    let snapshot = vault.snapshot(include_passphrases)?;
    if !snapshot.keys.keys().eq(expected_ids.iter()) {
        return Err("BACKUP_KEYS_CHANGED".into());
    }
    let keys: Vec<_> = snapshot.keys.into_values().collect();
    let json = serde_json::to_string(&keys).map_err(|e| e.to_string())?;
    seal_for_backup(passphrase, &json, &binding(metadata))
}

#[tauri::command]
pub async fn managed_backup_export(
    app: AppHandle,
    passphrase: String,
    metadata: String,
    include_passphrases: bool,
    expected_ids: BTreeSet<String>,
) -> Result<String, String> {
    let _guard = MUTATION_GATE.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        export_keys(
            &Vault::for_app(&app)?,
            &passphrase,
            &metadata,
            include_passphrases,
            &expected_ids,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

// The vault persists the operation ID in the same atomic write as the keys.
// Without that receipt, recovery restores the pre-import configuration.
#[derive(Serialize, Deserialize)]
struct Journal {
    id: String,
    before: StorageImage,
    after: Option<StorageImage>,
    keys: Vec<PortableKey>,
}

fn journal_path(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(directory
        .join(if dev_master_key_path(app)?.is_some() {
            "managed-backup-dev"
        } else {
            "managed-backup"
        })
        .join("apply.enc"))
}

// Keep the OS lock between IPC calls while the main window updates localStorage.
// Another process may only take over an unfinished journal after its owner exits.
static IMPORT_LOCK: Mutex<Option<File>> = Mutex::new(None);

fn acquire_import_lock(path: &Path) -> Result<(), String> {
    let mut owner = IMPORT_LOCK.lock().map_err(|e| e.to_string())?;
    if owner.is_none() {
        let dir = path.parent().ok_or("Invalid backup journal path")?;
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("import.lock"))
            .map_err(|e| e.to_string())?;
        lock.try_lock()
            .map_err(|_| "Another R-Shell process is importing a backup")?;
        *owner = Some(lock);
    }
    Ok(())
}

fn release_import_lock() {
    if let Ok(mut owner) = IMPORT_LOCK.lock() {
        *owner = None;
    }
}

fn machine_key(app: &AppHandle) -> Result<Vec<u8>, String> {
    master_key(dev_master_key_path(app)?.as_deref())
}

fn read_journal(path: &Path, app: &AppHandle) -> Result<Option<Journal>, String> {
    let ciphertext = match fs::read_to_string(path) {
        Ok(value) => value,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let json = open_with_key(&machine_key(app)?, &ciphertext, JOURNAL_AAD)?;
    serde_json::from_str(&json)
        .map(Some)
        .map_err(|_| "Invalid backup journal".into())
}

fn write_journal(path: &Path, journal: &Journal, app: &AppHandle) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid backup journal path")?;
    let sealed = seal_with_key(
        &machine_key(app)?,
        &serde_json::to_string(journal).map_err(|e| e.to_string())?,
        JOURNAL_AAD,
    )?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    file.write_all(sealed.as_bytes())
        .and_then(|_| file.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.error.to_string())?;
    #[cfg(unix)]
    File::open(parent)
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn managed_backup_stage(
    app: AppHandle,
    id: String,
    before: StorageImage,
    sealed: Option<String>,
    passphrase: Option<String>,
    metadata: String,
    remember: bool,
) -> Result<(), String> {
    let _guard = MUTATION_GATE.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let path = journal_path(&app)?;
        if path.try_exists().map_err(|e| e.to_string())? {
            return Err("A backup import requires recovery".into());
        }
        let keys = match sealed {
            Some(sealed) => open_keys(
                passphrase.as_deref().ok_or("BACKUP_AUTH")?,
                &sealed,
                &metadata,
                remember,
            )?,
            None => Vec::new(),
        };
        if !keys.is_empty() && Vault::for_app(&app)?.has_applied(&id)? {
            return Err("Stale backup import".into());
        }
        acquire_import_lock(&path)?;
        if path.try_exists().map_err(|e| e.to_string())? {
            release_import_lock();
            return Err("A backup import requires recovery".into());
        }
        let result = write_journal(
            &path,
            &Journal {
                id,
                before,
                after: None,
                keys,
            },
            &app,
        );
        if result.is_err() {
            release_import_lock();
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

fn discard_journal(path: &Path) -> Result<(), String> {
    fs::remove_file(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    File::open(path.parent().ok_or("Invalid backup journal path")?)
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())?;
    release_import_lock();
    Ok(())
}

#[tauri::command]
pub async fn managed_backup_commit(
    app: AppHandle,
    id: String,
    after: StorageImage,
) -> Result<(), String> {
    let _guard = MUTATION_GATE.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let path = journal_path(&app)?;
        let mut journal = read_journal(&path, &app)?.ok_or("Missing backup journal")?;
        if journal.id != id || !journal.before.keys().eq(after.keys()) {
            return Err("Stale backup import".into());
        }
        // A durable after-image is needed if native storage commits but the
        // webview exits before the corresponding localStorage batch survives.
        journal.after = Some(after);
        write_journal(&path, &journal, &app)?;
        if !journal.keys.is_empty() {
            Vault::for_app(&app)?.restore_missing(&id, journal.keys)?;
            let _ = app.emit("managed-keys-changed", ());
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Recovery {
    id: String,
    image: StorageImage,
    committed: bool,
}

impl Journal {
    fn recovery(
        self,
        has_receipt: impl FnOnce(&str) -> Result<bool, String>,
    ) -> Result<Recovery, String> {
        if let Some(image) = self.after {
            if self.keys.is_empty() || has_receipt(&self.id)? {
                return Ok(Recovery {
                    id: self.id,
                    image,
                    committed: true,
                });
            }
        }
        Ok(Recovery {
            id: self.id,
            image: self.before,
            committed: false,
        })
    }
}

#[tauri::command]
pub async fn managed_backup_recovery(app: AppHandle) -> Result<Option<Recovery>, String> {
    let _guard = MUTATION_GATE.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let path = journal_path(&app)?;
        if !path.try_exists().map_err(|e| e.to_string())? {
            return Ok(None);
        }
        acquire_import_lock(&path)?;
        let Some(journal) = read_journal(&path, &app)? else {
            release_import_lock();
            return Ok(None);
        };
        journal
            .recovery(|id| Vault::for_app(&app)?.has_applied(id))
            .map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn managed_backup_finish(app: AppHandle, id: String) -> Result<(), String> {
    let _guard = MUTATION_GATE.lock().await;
    let path = journal_path(&app)?;
    let journal = read_journal(&path, &app)?.ok_or("Missing backup journal")?;
    if journal.id != id {
        return Err("Stale backup completion".into());
    }
    discard_journal(&path)
}

#[cfg(test)]
mod tests;
