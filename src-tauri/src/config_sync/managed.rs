//! The native vault owns private material. The webview only exchanges host references.
use super::model::{Choice, Conflict, Records, Snapshot};
use crate::managed_keys::{PortableKey, VaultPatch, VaultSnapshot};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const KEYS: &str = "managedKeys/";
const PHRASES: &str = "keyPassphrases/";

pub(super) fn key_name(id: &str) -> String {
    format!("{KEYS}{id}")
}

pub(super) fn id_of(record: &str) -> Option<&str> {
    record
        .strip_prefix(KEYS)
        .or_else(|| record.strip_prefix(PHRASES))
}

fn valid_id(id: &str) -> bool {
    use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
    id.strip_prefix("SHA256:")
        .and_then(|s| STANDARD_NO_PAD.decode(s).ok())
        .is_some_and(|bytes| bytes.len() == 32)
}

pub(super) fn needs_v2(records: &Records) -> bool {
    records.iter().any(|(key, value)| {
        id_of(key).is_some()
            || ((key.starts_with("connections/") || key.starts_with("profiles/"))
                && (value.get("managedKeyId").is_some()
                    || value.get("tunnelManagedKeyId").is_some()
                    || value
                        .get("jumpHosts")
                        .and_then(Value::as_array)
                        .is_some_and(|hops| hops.iter().any(|h| h.get("managedKeyId").is_some()))))
    })
}

pub(super) fn validate_records(snapshot: &Snapshot) -> Result<(), String> {
    if snapshot.version == 1
        && (needs_v2(&snapshot.records) || snapshot.tombstones.iter().any(|k| id_of(k).is_some()))
    {
        return Err("SYNC_VERSION".into());
    }
    for name in snapshot.records.keys().chain(snapshot.tombstones.iter()) {
        if id_of(name).is_some_and(|id| !valid_id(id)) {
            return Err("SYNC_INVALID_DATA".into());
        }
    }
    for (name, value) in &snapshot.records {
        if let Some(id) = name.strip_prefix(KEYS) {
            if value.get("id").and_then(Value::as_str) != Some(id)
                || value.get("passphrase").is_some_and(|v| !v.is_null())
            {
                return Err("SYNC_INVALID_DATA".into());
            }
        } else if let Some(id) = name.strip_prefix(PHRASES) {
            if !snapshot.records.contains_key(&format!("{KEYS}{id}"))
                || value.get("passphrase").and_then(Value::as_str).is_none()
                || value.get("proof").and_then(Value::as_str).is_none()
            {
                return Err("SYNC_INVALID_DATA".into());
            }
        }
    }
    Ok(())
}

fn record(key: &PortableKey) -> Result<Value, String> {
    let mut value = serde_json::to_value(key).map_err(|_| "SYNC_LOCAL_SECRET")?;
    value
        .as_object_mut()
        .ok_or("SYNC_LOCAL_SECRET")?
        .remove("passphrase");
    Ok(value)
}

// A missing local record can indicate "not participating", not removal. Carry its
// previous baseline through three-way merge; only a positive withdrawal deletes it.
pub(super) fn capture(
    local: &mut Records,
    base: Option<&Snapshot>,
    vault: Option<&VaultSnapshot>,
    phrases: bool,
    previously_shared_phrases: bool,
) -> Result<(), String> {
    if let Some(base) = base {
        for (name, value) in &base.records {
            if let Some(id) = id_of(name) {
                let inaccessible =
                    vault.is_none_or(|v| !v.keys.contains_key(id) && !v.withdrawals.contains(id));
                if inaccessible
                    || (name.starts_with(PHRASES) && (!phrases || !previously_shared_phrases))
                {
                    local.insert(name.clone(), value.clone());
                }
            }
        }
    }
    if let Some(vault) = vault {
        for (id, key) in &vault.keys {
            local.insert(format!("{KEYS}{id}"), record(key)?);
            if let Some(passphrase) = key.passphrase.as_ref().filter(|_| phrases) {
                local.insert(
                    format!("{PHRASES}{id}"),
                    json!({"passphrase":passphrase,"proof":key.proof}),
                );
            }
        }
    }
    Ok(())
}

pub(super) fn merge(
    base: Option<&Snapshot>,
    local: &Records,
    remote: &Snapshot,
    choices: &BTreeMap<String, Choice>,
    vault: Option<&VaultSnapshot>,
    phrases: bool,
) -> (Snapshot, Vec<Conflict>) {
    let mut selected = choices.clone();
    if let Some(vault) = vault {
        for id in &vault.withdrawals {
            selected.insert(format!("{KEYS}{id}"), Choice::Local);
        }
        // When the baseline had the key, a remote withdrawal supersedes offline edits.
        // A subsequent explicit opt-in after seeing the tombstone requires a review choice.
        for id in vault.keys.keys() {
            let k = format!("{KEYS}{id}");
            if remote.tombstones.contains(&k) && base.is_some_and(|b| b.records.contains_key(&k)) {
                selected.insert(k, Choice::Remote);
            }
        }
    }
    let (mut result, mut conflicts) = super::model::merge(base, local, remote, &selected);
    if let Some(vault) = vault {
        for id in &vault.withdrawals {
            for k in [format!("{KEYS}{id}"), format!("{PHRASES}{id}")] {
                if remote.records.contains_key(&k)
                    || base.is_some_and(|b| b.records.contains_key(&k))
                {
                    result.records.remove(&k);
                    result.tombstones.insert(k.clone());
                }
                conflicts.retain(|c| c.key != k);
            }
        }
    }
    // Ignore requests to publish native records outside the user's two transfer switches.
    // Preserve the cloud version byte-for-byte when a device is only editing public settings.
    for k in remote.records.keys().chain(remote.tombstones.iter()) {
        if let Some(id) = id_of(k) {
            let untouched = vault
                .is_none_or(|v| v.local_only.contains(id) && !v.withdrawals.contains(id))
                || (k.starts_with(PHRASES)
                    && !phrases
                    && !vault.is_some_and(|v| v.withdrawals.contains(id)));
            if untouched {
                if let Some(v) = remote.records.get(k) {
                    result.records.insert(k.clone(), v.clone());
                    result.tombstones.remove(k);
                } else {
                    result.records.remove(k);
                    result.tombstones.insert(k.clone());
                }
                conflicts.retain(|c| c.key != *k);
            }
        }
    }
    // A phrase is valid only for this exact original private-key encoding.
    let stale: Vec<_> = result
        .records
        .iter()
        .filter_map(|(k, v)| {
            let id = k.strip_prefix(PHRASES)?;
            let key = result.records.get(&format!("{KEYS}{id}"));
            (key.is_none() || key.and_then(|key| key.get("proof")) != v.get("proof"))
                .then(|| k.clone())
        })
        .collect();
    for k in stale {
        result.records.remove(&k);
        result.tombstones.insert(k.clone());
        conflicts.retain(|c| c.key != k);
    }
    result.version = result
        .version
        .max(super::model::record_version(&result.records));
    if result.tombstones.iter().any(|k| id_of(k).is_some()) {
        result.version = result.version.max(2);
    }
    if result
        .tombstones
        .iter()
        .any(|k| k.starts_with(super::shared::PREFIX))
    {
        result.version = result.version.max(3);
    }
    (result, conflicts)
}

// Validate upserts before the external CAS, then store this batch with the pending
// snapshot. It can be applied atomically alongside the connection write set at ACK.
pub(super) fn patch(
    snapshot: &Snapshot,
    local: &VaultSnapshot,
    phrases: bool,
) -> Result<VaultPatch, String> {
    let mut patch = VaultPatch {
        preserve_passphrases: !phrases,
        ..Default::default()
    };
    for (name, value) in &snapshot.records {
        let Some(id) = name.strip_prefix(KEYS) else {
            continue;
        };
        if local.local_only.contains(id) || local.withdrawals.contains(id) {
            continue;
        }
        let mut key: PortableKey =
            serde_json::from_value(value.clone()).map_err(|_| "SYNC_INVALID_DATA")?;
        if phrases {
            key.passphrase = snapshot
                .records
                .get(&format!("{PHRASES}{id}"))
                .and_then(|v| v.get("passphrase"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
        }
        if !local.keys.get(id).is_some_and(|existing| {
            record(existing).ok().as_ref() == Some(value)
                && (!phrases || key.passphrase == existing.passphrase)
        }) {
            patch.upsert.push(key);
        }
    }
    patch.withdraw = snapshot
        .tombstones
        .iter()
        .filter_map(|k| k.strip_prefix(KEYS))
        .filter(|id| local.keys.contains_key(*id))
        .map(ToOwned::to_owned)
        .collect::<BTreeSet<_>>();
    patch.validate().map_err(|_| "SYNC_INVALID_DATA")?;
    Ok(patch)
}

pub(super) fn empty(patch: &VaultPatch) -> bool {
    patch.upsert.is_empty() && patch.withdraw.is_empty() && patch.acknowledge.is_empty()
}
