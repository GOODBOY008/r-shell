//! Shared entries are first-class secrets. References belong to the owner's
//! authenticated credential record, never to the public connection object.
use super::model::{Records, Snapshot};
use serde_json::Value;

pub(super) const PREFIX: &str = "sharedCredentials/";
const ROLES: [(&str, &str); 5] = [
    ("credentialId", "password"),
    ("proxyCredentialId", "proxyPassword"),
    ("tunnelCredentialId", "tunnelPassword"),
    ("sudoCredentialId", "sudoPassword"),
    ("vncCredentialId", "vncPassword"),
];

pub(super) fn needs_v3(records: &Records) -> bool {
    records.iter().any(|(key, value)| {
        key.starts_with(PREFIX)
            || ((key.starts_with("connections/") || key.starts_with("profiles/"))
                && (value.get("askForPassword").is_some()
                    || value.get("proxyCredentialId").is_some()
                    || value.get("tunnelCredentialId").is_some()
                    || value
                        .get("jumpHosts")
                        .and_then(Value::as_array)
                        .is_some_and(|hops| hops.iter().any(|h| h.get("credentialId").is_some()))))
    })
}

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_$:.-".contains(&b))
}

pub(super) fn is_link(field: &str) -> bool {
    ROLES.iter().any(|(link, _)| field == *link)
}

pub(super) fn validate(snapshot: &Snapshot) -> Result<(), String> {
    if snapshot.version < 3
        && (needs_v3(&snapshot.records)
            || snapshot.tombstones.iter().any(|k| k.starts_with(PREFIX)))
    {
        return Err("SYNC_VERSION".into());
    }
    for (key, entry) in &snapshot.records {
        if let Some(id) = key.strip_prefix(PREFIX) {
            let fields = entry.as_object().ok_or("SYNC_INVALID_DATA")?;
            let values = entry
                .get("values")
                .and_then(Value::as_object)
                .ok_or("SYNC_INVALID_DATA")?;
            if !valid_id(id)
                || fields.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "name" | "username" | "domain" | "notes" | "updatedAt" | "values"
                    )
                })
                || values.len() != 1
                || !values.get("password").is_some_and(Value::is_string)
                || ["name", "updatedAt"].iter().any(|key| {
                    entry
                        .get(key)
                        .and_then(Value::as_str)
                        .is_none_or(|v| v.trim().is_empty())
                })
                || entry
                    .get("username")
                    .is_some_and(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
                || entry.get("notes").is_some_and(|v| !v.is_string())
                || entry.get("domain").is_some_and(|v| {
                    v.as_str().is_none_or(|s| s.trim().is_empty())
                        || entry.get("username").is_none()
                })
            {
                return Err("SYNC_INVALID_DATA".into());
            }
        }
    }
    Ok(())
}

pub(super) fn validate_links(records: &Records, values: &Value) -> Result<(), String> {
    for (field, password) in ROLES {
        if let Some(reference) = values.get(field) {
            let id = reference
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or("SYNC_INVALID_DATA")?;
            let entry = records
                .get(&format!("{PREFIX}{id}"))
                .ok_or("SYNC_REFERENCES")?;
            let account = entry.get("username").is_some();
            if field != "sudoCredentialId" && (field == "vncCredentialId") == account {
                return Err("SYNC_REFERENCES".into());
            }
            if values.get(password).is_some()
                || (field == "vncCredentialId" && values.get("password").is_some())
            {
                return Err("SYNC_INVALID_DATA".into());
            }
        }
    }
    if let Some(hops) = values.get("jumpHosts").and_then(Value::as_array) {
        for hop in hops {
            validate_links(records, hop)?;
        }
    }
    Ok(())
}
