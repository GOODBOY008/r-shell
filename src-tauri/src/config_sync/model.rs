use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub type Records = BTreeMap<String, Value>;
pub const ROOT: &str = "folders/$root";
pub const MAX_PLAINTEXT: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    pub version: u32,
    pub vault_id: String,
    pub revision: u64,
    pub records: Records,
    pub tombstones: BTreeSet<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub key: String,
    pub local: Option<Value>,
    pub remote: Option<Value>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    Local,
    Remote,
}

pub fn random_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn secret_key(key: &str) -> bool {
    key.starts_with("credentials/") || key.starts_with(super::shared::PREFIX)
}

// Compare authentication destinations, including inherited routing. Cosmetic
// and operational changes do not invalidate credentials; auth identity does.
pub fn binding(records: &Records, owner: &str) -> Value {
    const FIELDS: &[&str] = &[
        "host",
        "port",
        "username",
        "protocol",
        "authMethod",
        "vncAuth",
        "domain",
        "proxyType",
        "proxyHost",
        "proxyPort",
        "proxyUsername",
        "tunnelEnabled",
        "tunnelHost",
        "tunnelPort",
        "tunnelUsername",
        "tunnelAuthMethod",
        "jumpHosts",
        "profileId",
        "ftpsEnabled",
        "managedKeyId",
        "tunnelManagedKeyId",
        "askForPassword",
        "proxyCredentialId",
        "tunnelCredentialId",
    ];
    fn route(value: &Value) -> Value {
        let mut out = serde_json::Map::new();
        for key in FIELDS {
            if let Some(v) = value.get(*key) {
                out.insert((*key).into(), v.clone());
            }
        }
        if let Some(hops) = out.get_mut("jumpHosts") {
            *hops = hop_binding(hops);
        }
        Value::Object(out)
    }
    let value = records.get(owner).unwrap_or(&Value::Null);
    let profile = value
        .get("profileId")
        .and_then(Value::as_str)
        .and_then(|id| records.get(&format!("profiles/{id}")))
        .map(route);
    json!({"target": route(value), "profile": profile})
}

fn hop_binding(value: &Value) -> Value {
    let Some(hops) = value.as_array() else {
        return value.clone();
    };
    Value::Array(
        hops.iter()
            .map(|hop| {
                let Some(fields) = hop.as_object() else {
                    return hop.clone();
                };
                Value::Object(
                    fields
                        .iter()
                        .filter(|(key, _)| {
                            [
                                "host",
                                "port",
                                "addressFamily",
                                "username",
                                "authMethod",
                                "managedKeyId",
                                "credentialId",
                            ]
                            .contains(&key.as_str())
                        })
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect(),
                )
            })
            .collect(),
    )
}

pub fn binding_matches(records: &Records, owner: &str, previous: &Value) -> bool {
    // Normalize hop options in bindings from older encrypted vaults. Preserve
    // every other field so target, proxy and inherited routing still match exactly.
    let mut previous = previous.clone();
    for scope in ["target", "profile"] {
        if let Some(hops) = previous
            .get_mut(scope)
            .and_then(|route| route.get_mut("jumpHosts"))
        {
            *hops = hop_binding(hops);
        }
    }
    previous == binding(records, owner)
}

fn connection_rows(records: &Records) -> impl Iterator<Item = &Value> {
    records
        .iter()
        .filter(|(key, _)| key.starts_with("connections/") || key.starts_with("profiles/"))
        .map(|(_, row)| row)
}

// Mirror minimumConnectionVersion in connection-format.ts. Older clients
// reject unknown fields (even rdpAudio: false) and Serial's zero port.
fn needs_v4(records: &Records) -> bool {
    connection_rows(records).any(|row| {
        matches!(row["protocol"].as_str(), Some("WEB" | "Serial"))
            || row.get("serialDevice").is_some()
            || row.get("baudRate").is_some()
            || row.get("rdpAudio").is_some()
    })
}

fn has_jump_address_family(row: &Value) -> bool {
    row["jumpHosts"]
        .as_array()
        .is_some_and(|hops| hops.iter().any(|hop| hop.get("addressFamily").is_some()))
}

fn endpoints(row: &Value) -> impl Iterator<Item = &Value> {
    std::iter::once(row).chain(row["jumpHosts"].as_array().into_iter().flatten())
}

fn has_identity_restrictions(row: &Value) -> bool {
    endpoints(row).any(|endpoint| {
        endpoint.get("identityAgent").is_some() || endpoint.get("identityFiles").is_some()
    })
}

// The same record set must select the same format during capture, review
// and publication. The cloud's existing version is a floor when merging.
pub(super) fn record_version(records: &Records) -> u32 {
    if connection_rows(records).any(has_identity_restrictions) {
        8
    } else if connection_rows(records).any(has_jump_address_family) {
        7
    } else if connection_rows(records).any(super::login_policy::has_policy) {
        6
    } else if connection_rows(records).any(|row| row.get("vncAuth").is_some()) {
        5
    } else if needs_v4(records) {
        4
    } else if super::shared::needs_v3(records) {
        3
    } else if super::managed::needs_v2(records) {
        2
    } else {
        1
    }
}

pub fn validate(snapshot: &Snapshot) -> Result<(), String> {
    if snapshot.version < 4 && needs_v4(&snapshot.records) {
        return Err("SYNC_VERSION".into());
    }
    validate_remote(snapshot)
}

// Early builds wrote Serial and RDP audio under v1–v3. Keep the authenticated
// remote version intact for rollback detection and upgrade consent. The
// merged candidate must pass validate() before publication. All other
// features, including Mac authentication, require their declared versions.
pub(super) fn validate_remote(snapshot: &Snapshot) -> Result<(), String> {
    if !matches!(snapshot.version, 1..=8) {
        return Err("SYNC_VERSION".into());
    }
    for row in connection_rows(&snapshot.records) {
        super::login_policy::validate(row, snapshot.version)?;
        if snapshot.version < 8 && has_identity_restrictions(row) {
            return Err("SYNC_VERSION".into());
        }
        // Neither a socket nor a file name may enter sync, even with
        // credential sync enabled. Only the two opt-outs are portable.
        for endpoint in endpoints(row) {
            if endpoint.get("identityAgent").is_some_and(|v| v != "none")
                || endpoint
                    .get("identityFiles")
                    .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
            {
                return Err("SYNC_INVALID_DATA".into());
            }
        }
        if snapshot.version < 7 && has_jump_address_family(row) {
            return Err("SYNC_VERSION".into());
        }
        // Only the first hop opens a local TCP connection.
        if row.get("addressFamily").is_some()
            || row["jumpHosts"].as_array().is_some_and(|hops| {
                hops.iter().enumerate().any(|(index, hop)| {
                    hop.get("addressFamily").is_some_and(|family| {
                        index != 0 || !matches!(family.as_str(), Some("inet" | "inet6"))
                    })
                })
            })
        {
            return Err("SYNC_INVALID_DATA".into());
        }
        if let Some(auth) = row.get("vncAuth") {
            if snapshot.version < 5 {
                return Err("SYNC_VERSION".into());
            }
            if row["protocol"] != "VNC" || auth != "macos" {
                return Err("SYNC_INVALID_DATA".into());
            }
        }
        if row["jumpHosts"]
            .as_array()
            .is_some_and(|hops| hops.iter().any(|hop| hop.get("vncAuth").is_some()))
        {
            return Err("SYNC_INVALID_DATA".into());
        }
    }
    super::managed::validate_records(snapshot)?;
    super::shared::validate(snapshot)?;
    super::web::validate(snapshot)?;
    if snapshot.vault_id.is_empty()
        || snapshot.vault_id.len() > 128
        || snapshot.records.len() > 50_000
        || snapshot.tombstones.len() > 100_000
    {
        return Err("SYNC_INVALID_DATA".into());
    }
    for key in snapshot.records.keys().chain(snapshot.tombstones.iter()) {
        if key.len() > 1024
            || ![
                "folders/",
                "connections/",
                "profiles/",
                "snippets/",
                "settings/",
                "terminal/",
                "editor/",
                "language/",
                "shortcuts/",
                "monitors/",
                "dashboards/",
                "credentials/",
                super::shared::PREFIX,
            ]
            .iter()
            .any(|p| key.starts_with(p) && key.len() > p.len())
                && super::managed::id_of(key).is_none()
        {
            return Err("SYNC_INVALID_DATA".into());
        }
    }
    if snapshot
        .records
        .keys()
        .any(|key| snapshot.tombstones.contains(key))
        || snapshot.tombstones.contains(ROOT)
    {
        return Err("SYNC_INVALID_DATA".into());
    }
    validate_references(&snapshot.records)
}

pub fn validate_references(records: &Records) -> Result<(), String> {
    if !records.contains_key(ROOT) {
        return Err("SYNC_REFERENCES".into());
    }
    // A browser destination cannot own credentials or run monitor commands.
    let session_target = |key: &str| records.get(key).filter(|row| row["protocol"] != "WEB");
    for (key, value) in records {
        if let Some(owner) = key.strip_prefix("credentials/") {
            let owner = session_target(owner).ok_or("SYNC_REFERENCES")?;
            if let Some(values) = value.get("values") {
                // Opting out of credential sync preserves old records. Check
                // the link against its bound mode. for_device filters it out
                // if the public owner has since changed authentication.
                let target = value["binding"].get("target").unwrap_or(owner);
                if target["protocol"] == "VNC" {
                    let incompatible = if target["vncAuth"] == "macos" {
                        "vncCredentialId"
                    } else {
                        "credentialId"
                    };
                    if values.get(incompatible).is_some() {
                        return Err("SYNC_REFERENCES".into());
                    }
                }
                super::shared::validate_links(records, values)?;
            }
        }
        if key.starts_with("folders/") {
            let mut seen = BTreeSet::new();
            let mut current = key.to_string();
            while current != ROOT {
                if !seen.insert(current.clone()) {
                    return Err("SYNC_REFERENCES".into());
                }
                let parent = records
                    .get(&current)
                    .and_then(|v| v.get("parentId"))
                    .and_then(Value::as_str)
                    .ok_or("SYNC_REFERENCES")?;
                current = format!("folders/{parent}");
                if !records.contains_key(&current) {
                    return Err("SYNC_REFERENCES".into());
                }
            }
        }
        if key.starts_with("connections/") {
            for (field, prefix) in [("folderId", "folders/"), ("profileId", "profiles/")] {
                if let Some(id) = value.get(field).and_then(Value::as_str) {
                    if !records.contains_key(&format!("{prefix}{id}")) {
                        return Err("SYNC_REFERENCES".into());
                    }
                }
            }
        }
        if key.starts_with("monitors/")
            && key != "monitors/$global"
            && session_target(&key.replacen("monitors/", "connections/", 1)).is_none()
        {
            return Err("SYNC_REFERENCES".into());
        }
        if key.starts_with("dashboards/") {
            let sources = value
                .get("sources")
                .and_then(Value::as_array)
                .ok_or("SYNC_INVALID_DATA")?;
            for source in sources {
                for id in source
                    .get("connectionIds")
                    .and_then(Value::as_array)
                    .ok_or("SYNC_INVALID_DATA")?
                {
                    if session_target(&format!(
                        "connections/{}",
                        id.as_str().ok_or("SYNC_INVALID_DATA")?
                    ))
                    .is_none()
                    {
                        return Err("SYNC_REFERENCES".into());
                    }
                }
            }
        }
    }
    // Paths are unique even though IDs, not paths, establish identity.
    let mut paths = BTreeSet::new();
    for key in records.keys().filter(|k| k.starts_with("folders/")) {
        if !paths.insert(folder_path(records, key)?) {
            return Err("SYNC_REFERENCES".into());
        }
    }
    Ok(())
}

fn folder_path(records: &Records, key: &str) -> Result<Vec<String>, String> {
    let mut current = key.to_owned();
    let mut result = Vec::new();
    let mut seen = BTreeSet::new();
    loop {
        if !seen.insert(current.clone()) {
            return Err("SYNC_REFERENCES".into());
        }
        let value = records.get(&current).ok_or("SYNC_REFERENCES")?;
        result.push(
            value
                .get("name")
                .and_then(Value::as_str)
                .ok_or("SYNC_INVALID_DATA")?
                .to_owned(),
        );
        if current == ROOT {
            break;
        }
        current = format!(
            "folders/{}",
            value
                .get("parentId")
                .and_then(Value::as_str)
                .ok_or("SYNC_REFERENCES")?
        );
    }
    result.reverse();
    Ok(result)
}

/// First join only: unify folders by complete path, never connections by name.
pub fn align_folders(local: &mut Records, remote: &Records) -> Result<(), String> {
    let paths: BTreeMap<_, _> = remote
        .keys()
        .filter(|k| k.starts_with("folders/"))
        .map(|k| Ok((folder_path(remote, k)?, k[8..].to_owned())))
        .collect::<Result<_, String>>()?;
    let mapping: BTreeMap<_, _> = local
        .keys()
        .filter(|k| k.starts_with("folders/"))
        .filter_map(|k| {
            folder_path(local, k)
                .ok()
                .and_then(|p| paths.get(&p).map(|id| (k[8..].to_owned(), id.clone())))
        })
        .collect();
    let mut aligned = Records::new();
    for (key, mut value) in std::mem::take(local) {
        for field in ["parentId", "folderId"] {
            if let Some(id) = value
                .get(field)
                .and_then(Value::as_str)
                .and_then(|id| mapping.get(id))
                .cloned()
            {
                value[field] = Value::String(id);
            }
        }
        let key = if let Some(id) = key.strip_prefix("folders/").and_then(|id| mapping.get(id)) {
            format!("folders/{id}")
        } else {
            key
        };
        aligned.insert(key, value);
    }
    *local = aligned;
    Ok(())
}

fn related(key: &str) -> bool {
    [
        "folders/",
        "connections/",
        "profiles/",
        "monitors/",
        "dashboards/",
        "credentials/",
        super::shared::PREFIX,
    ]
    .iter()
    .any(|prefix| key.starts_with(prefix))
}

pub fn merge(
    base: Option<&Snapshot>,
    local: &Records,
    remote: &Snapshot,
    choices: &BTreeMap<String, Choice>,
) -> (Snapshot, Vec<Conflict>) {
    let empty = Records::new();
    let base_records = base.map(|b| &b.records).unwrap_or(&empty);
    let keys: BTreeSet<_> = base_records
        .keys()
        .chain(local.keys())
        .chain(remote.records.keys())
        .chain(remote.tombstones.iter())
        .cloned()
        .collect();
    let mut result = remote.clone();
    let mut conflicts = Vec::new();
    result.records.clear();
    for key in keys {
        let b = base_records.get(&key);
        let l = local.get(&key);
        let r = remote.records.get(&key);
        let choice = if let Some(c) = choices.get(&key) {
            Some(if *c == Choice::Local { l } else { r })
        } else if l == r {
            Some(l)
        } else if base.is_some() && l == b {
            Some(r)
        } else if base.is_some() && r == b && !(b.is_none() && remote.tombstones.contains(&key)) {
            Some(l)
        } else if base.is_none() && l.is_none() {
            Some(r)
        } else if base.is_none() && r.is_none() && !remote.tombstones.contains(&key) {
            Some(l)
        } else {
            choices
                .get(&key)
                .map(|c| if *c == Choice::Local { l } else { r })
        };
        let value = match choice {
            Some(value) => value,
            None => {
                // Secrets never leave Rust in conflict previews.
                let preview = |v: Option<&Value>| {
                    if let Some(id) = super::managed::id_of(&key) {
                        v.map(
                            |item| json!({"id":id,"name":item.get("name").and_then(Value::as_str)}),
                        )
                    } else if key.starts_with(super::shared::PREFIX) {
                        v.map(|item| json!({"name": item["name"], "updatedAt": item["updatedAt"]}))
                    } else if secret_key(&key) {
                        v.map(|_| json!({"saved": true}))
                    } else {
                        v.cloned()
                    }
                };
                conflicts.push(Conflict {
                    key: key.clone(),
                    local: preview(l),
                    remote: preview(r),
                });
                r
            }
        };
        if let Some(value) = value {
            result.records.insert(key.clone(), value.clone());
            result.tombstones.remove(&key);
        } else if b.is_some() || remote.tombstones.contains(&key) {
            result.tombstones.insert(key);
        }
    }
    // Deleting a connection also retires its secret; never create an orphan.
    let orphaned: Vec<_> = result
        .records
        .keys()
        .filter_map(|key| {
            key.strip_prefix("credentials/")
                .filter(|owner| !result.records.contains_key(*owner))
                .map(|_| key.clone())
        })
        .collect();
    for key in orphaned {
        result.records.remove(&key);
        result.tombstones.insert(key);
    }
    if validate_references(&result.records).is_err() {
        // The group choice replaces every public row it displays. Asking for
        // a second choice on one of those rows could repair the references
        // early and skip the group (including its format upgrade) at commit.
        conflicts.retain(|c| !related(&c.key) || secret_key(&c.key));
        if let Some(side) = choices.get("@relationships") {
            let selected = if *side == Choice::Local {
                local
            } else {
                &remote.records
            };
            let affected: BTreeSet<_> = result
                .records
                .keys()
                .chain(selected.keys())
                .chain(result.tombstones.iter())
                .filter(|k| related(k))
                .cloned()
                .collect();
            for key in affected {
                if let Some(v) = selected.get(&key) {
                    result.records.insert(key.clone(), v.clone());
                    result.tombstones.remove(&key);
                } else {
                    result.records.remove(&key);
                    result.tombstones.insert(key);
                }
            }
        } else {
            let preview = |records: &Records| {
                Value::Object(
                    records
                        .iter()
                        .filter(|(k, _)| related(k) && !secret_key(k))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                )
            };
            conflicts.push(Conflict {
                key: "@relationships".into(),
                local: Some(preview(local)),
                remote: Some(preview(&remote.records)),
            });
        }
    }
    (result, conflicts)
}

#[cfg(test)]
mod tests {
    use super::*;
    pub fn fixture() -> Snapshot {
        Snapshot {
            version: 1,
            vault_id: "test".into(),
            revision: 1,
            records: BTreeMap::from([
                (ROOT.into(), json!({"name":"All Connections"})),
                (
                    "connections/a".into(),
                    json!({"name":"A","host":"a","folderId":"$root"}),
                ),
            ]),
            ..Default::default()
        }
    }

    fn web_record() -> Value {
        json!({
            "name":"PVE", "protocol":"WEB", "host":"[::1]", "port":8006, "username":"",
            "folderId":"$root", "sortOrder":1, "favorite":true, "tags":["site"],
            "web":{"url":"https://[::1]:8006/ui?view=nodes#cluster","route":{"kind":"direct"}}
        })
    }

    #[test]
    fn serial_and_audio_require_v4_for_connections_and_profiles() {
        for key in ["connections/b", "profiles/b"] {
            let mut snapshot = fixture();
            for row in [
                json!({"protocol":"Serial","host":"COM3","port":0}),
                json!({"serialDevice":"/dev/ttyUSB0"}),
                json!({"baudRate":9600}),
                json!({"protocol":"RDP","rdpAudio":true}),
                json!({"rdpAudio":false}),
            ] {
                snapshot.records.insert(key.into(), row);
                assert_eq!(record_version(&snapshot.records), 4);
                for version in 1..=3 {
                    snapshot.version = version;
                    assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_VERSION");
                    validate_remote(&snapshot).unwrap();
                }
                snapshot.version = 4;
                validate(&snapshot).unwrap();
            }
        }
    }

    #[test]
    fn login_policy_requires_v6_on_each_owner_and_hop() {
        for owner in ["connections/a", "profiles/a"] {
            for (field, valid) in [
                (json!({"loginPolicy":"manual"}), true),
                (json!({"tunnelLoginPolicy":"auto"}), true),
                (json!({"jumpHosts":[{"loginPolicy":"manual"}]}), true),
                (json!({"jumpHosts":[{"loginPolicy":"default"}]}), false),
                (json!({"loginPolicy":null}), false),
                (json!({"tunnelLoginPolicy":true}), false),
            ] {
                let mut snapshot = fixture();
                let mut row = json!({"name":"A","host":"a","folderId":"$root"});
                row.as_object_mut()
                    .unwrap()
                    .extend(field.as_object().unwrap().clone());
                snapshot.records.insert(owner.into(), row);
                assert_eq!(record_version(&snapshot.records), 6);
                snapshot.version = 5;
                assert_eq!(validate_remote(&snapshot), Err("SYNC_VERSION".into()));
                snapshot.version = 6;
                assert_eq!(validate(&snapshot).is_ok(), valid);
            }
        }
    }

    #[test]
    fn only_the_first_jump_can_select_an_address_family_in_v7() {
        for owner in ["connections/a", "profiles/a"] {
            let mut snapshot = fixture();
            for family in ["inet", "inet6"] {
                snapshot.records.insert(
                    owner.into(),
                    json!({"folderId":"$root","loginPolicy":"auto",
                        "jumpHosts":[{"addressFamily":family},{"host":"inner"}]}),
                );
                assert_eq!(record_version(&snapshot.records), 7);
                snapshot.version = 6;
                assert_eq!(validate_remote(&snapshot), Err("SYNC_VERSION".into()));
                snapshot.version = 7;
                validate(&snapshot).unwrap();
            }
            for row in [
                json!({"addressFamily":"inet"}),
                json!({"jumpHosts":[{"addressFamily":"any"}]}),
                json!({"jumpHosts":[{"addressFamily":null}]}),
                json!({"jumpHosts":[{},{"addressFamily":"inet6"}]}),
            ] {
                snapshot.records.insert(owner.into(), row);
                assert_eq!(validate(&snapshot), Err("SYNC_INVALID_DATA".into()));
            }
        }
    }

    #[test]
    fn only_explicit_discovery_restrictions_are_portable_in_v8() {
        for owner in ["connections/a", "profiles/a"] {
            for endpoint in [
                json!({"identityAgent":"none"}),
                json!({"identityFiles":[]}),
                json!({"identityAgent":"/tmp/agent"}),
                json!({"identityAgent":null}),
                json!({"identityFiles":["/tmp/key"]}),
                json!({"identityFiles":false}),
            ] {
                let valid =
                    endpoint["identityAgent"] == "none" || endpoint["identityFiles"] == json!([]);
                for mut row in [endpoint.clone(), json!({"jumpHosts":[{},endpoint]})] {
                    let mut snapshot = fixture();
                    row["folderId"] = json!("$root");
                    snapshot.records.insert(owner.into(), row);
                    assert_eq!(record_version(&snapshot.records), 8);
                    snapshot.version = 7;
                    assert_eq!(validate_remote(&snapshot), Err("SYNC_VERSION".into()));
                    snapshot.version = 8;
                    if valid {
                        validate(&snapshot).unwrap();
                    } else {
                        assert_eq!(validate(&snapshot), Err("SYNC_INVALID_DATA".into()));
                    }
                }
            }
        }
    }

    #[test]
    fn ordinary_connections_do_not_force_a_format_upgrade() {
        let mut records = fixture().records;
        records.insert("snippets/test".into(), json!({"name":"rdpAudio"}));
        for protocol in ["SSH", "RDP", "VNC", "Telnet", "Raw"] {
            records.insert(
                "connections/b".into(),
                json!({"protocol":protocol,"port":22}),
            );
            assert_eq!(record_version(&records), 1);
        }
        records.insert("profiles/a".into(), json!({"managedKeyId":"id"}));
        assert_eq!(record_version(&records), 2);
        records.insert("connections/b".into(), json!({"askForPassword":true}));
        assert_eq!(record_version(&records), 3);
        records.insert("profiles/b".into(), json!({"rdpAudio":false}));
        assert_eq!(record_version(&records), 4);
    }

    #[test]
    fn mac_screen_sharing_requires_v5_and_a_distinct_credential_binding() {
        for owner in ["connections/a", "profiles/a"] {
            let mut snapshot = fixture();
            snapshot
                .records
                .insert(owner.into(), json!({"protocol":"VNC","username":"alice"}));
            let standard = binding(&snapshot.records, owner);
            snapshot.records.get_mut(owner).unwrap()["vncAuth"] = json!("macos");
            assert!(!binding_matches(&snapshot.records, owner, &standard));
            assert_eq!(record_version(&snapshot.records), 5);
            for version in 1..=4 {
                snapshot.version = version;
                assert_eq!(validate_remote(&snapshot).unwrap_err(), "SYNC_VERSION");
                assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_VERSION");
            }
            snapshot.version = 5;
            validate(&snapshot).unwrap();
            for row in [
                json!({"protocol":"SSH","vncAuth":"macos"}),
                json!({"protocol":"VNC","vncAuth":"unknown"}),
                json!({"protocol":"SSH","jumpHosts":[{"vncAuth":"macos"}]}),
            ] {
                snapshot.records.insert(owner.into(), row);
                assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_INVALID_DATA");
            }
        }
    }

    #[test]
    fn mac_login_accepts_only_account_links_and_preserves_stale_bindings_on_opt_out() {
        let owner = "connections/a";
        let secret = "credentials/connections/a";
        let records = &mut fixture().records;
        records.insert(owner.into(), json!({"protocol":"VNC","vncAuth":"macos"}));
        records.insert(
            "sharedCredentials/account".into(),
            json!({"username":"alice"}),
        );
        records.insert("sharedCredentials/pass".into(), json!({}));
        records.insert(secret.into(), json!({"values":{"vncCredentialId":"pass"}}));
        assert_eq!(validate_references(records).unwrap_err(), "SYNC_REFERENCES");
        let mac = binding(records, owner);
        records.insert(
            secret.into(),
            json!({"binding":mac,"values":{"credentialId":"account"}}),
        );
        validate_references(records).unwrap();
        records.insert(owner.into(), json!({"protocol":"VNC"}));
        validate_references(records).unwrap();
        assert!(!binding_matches(records, owner, &mac));
        records.insert(secret.into(), json!({"values":{"credentialId":"account"}}));
        assert_eq!(validate_references(records).unwrap_err(), "SYNC_REFERENCES");
        records.insert(secret.into(), json!({"values":{"vncCredentialId":"pass"}}));
        validate_references(records).unwrap();
    }

    #[test]
    fn web_requires_v4_and_only_accepts_public_direct_destinations() {
        let mut snapshot = fixture();
        let key = "connections/site";
        snapshot.records.insert(key.into(), web_record());
        for version in [1, 2, 3, 9] {
            snapshot.version = version;
            assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_VERSION");
            assert_eq!(validate_remote(&snapshot).unwrap_err(), "SYNC_VERSION");
        }
        snapshot.version = 4;
        validate(&snapshot).unwrap();
        for (path, value) in [
            ("/protocol", json!("SSH")),
            ("/name", json!("  ")),
            ("/username", json!("user")),
            ("/port", json!(443)),
            ("/sortOrder", json!(-1)),
            ("/sortOrder", json!(1_u64 << 53)),
            ("/host", json!("other.test")),
            ("/web/url", json!("ftp://[::1]:8006/")),
            ("/web/url", json!("https://user:pass@[::1]:8006/")),
            ("/web/route", json!({"kind":"ssh"})),
            (
                "/web/route",
                json!({"kind":"direct","credentialId":"hidden"}),
            ),
        ] {
            let mut row = web_record();
            *row.pointer_mut(path).unwrap() = value;
            snapshot.records.insert(key.into(), row);
            assert_eq!(
                validate(&snapshot).unwrap_err(),
                "SYNC_INVALID_DATA",
                "{path}"
            );
        }
        for field in [
            "profileId",
            "managedKeyId",
            "password",
            "credentialId",
            "authMethod",
        ] {
            let mut row = web_record();
            row[field] = json!("forbidden");
            snapshot.records.insert(key.into(), row);
            assert_eq!(
                validate(&snapshot).unwrap_err(),
                "SYNC_INVALID_DATA",
                "{field}"
            );
        }
        snapshot.records.remove(key);
        snapshot.records.insert("profiles/a".into(), web_record());
        assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_INVALID_DATA");
        snapshot.records.remove("profiles/a");
        snapshot.records.get_mut("connections/a").unwrap()["jumpHosts"] = json!([web_record()]);
        assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_INVALID_DATA");
    }

    #[test]
    fn web_rejects_sensitive_parameters_in_queries_fragments_and_spa_callbacks() {
        let mut snapshot = fixture();
        snapshot.version = 4;
        for suffix in [
            "?view=nodes&access_token=hidden",
            "?API%2Dkey=hidden",
            "?X-Amz-Signature=hidden",
            "#idtoken=hidden",
            "#?refresh-token=hidden",
            "#/login?%63ode=hidden",
            "#/login?state=ok&Client_Secret=hidden",
        ] {
            let mut site = web_record();
            site["web"]["url"] = json!(format!("https://[::1]:8006/{suffix}"));
            snapshot.records.insert("connections/site".into(), site);
            assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_INVALID_DATA");
        }
    }

    #[test]
    fn web_cannot_own_credentials_or_run_monitors() {
        let mut snapshot = fixture();
        snapshot.version = 4;
        snapshot
            .records
            .insert("connections/site".into(), web_record());
        for (key, value) in [
            ("credentials/connections/site", json!({"values":{}})),
            ("monitors/site", json!({})),
            (
                "dashboards/a",
                json!({"sources":[{"connectionIds":["site"]}]}),
            ),
        ] {
            snapshot.records.insert(key.into(), value);
            assert_eq!(validate(&snapshot).unwrap_err(), "SYNC_REFERENCES");
            snapshot.records.remove(key);
        }
    }

    #[test]
    fn selecting_a_versioned_conflict_upgrades_once_even_after_deletion() {
        assert_conflict_upgrade(web_record(), 4);
        assert_conflict_upgrade(json!({"protocol":"VNC","vncAuth":"macos"}), 5);
        assert_conflict_upgrade(json!({"protocol":"SSH","loginPolicy":"manual"}), 6);
        assert_conflict_upgrade(json!({"jumpHosts":[{"addressFamily":"inet6"}]}), 7);
        assert_conflict_upgrade(json!({"jumpHosts":[{"identityAgent":"none"}]}), 8);
    }

    fn assert_conflict_upgrade(row: Value, version: u32) {
        use super::super::managed;

        let mut remote = fixture();
        remote.version = version - 1;
        remote.tombstones.insert("sharedCredentials/old".into());
        remote.records.insert(
            "profiles/work".into(),
            json!({"managedKeyId":"SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}),
        );
        let mut local = remote.records.clone();
        local.insert("connections/a".into(), row);
        assert_eq!(record_version(&local), version);
        let (preview, conflicts) =
            managed::merge(None, &local, &remote, &BTreeMap::new(), None, false);
        assert_eq!(conflicts.len(), 1);
        assert_eq!(preview.version, version - 1);
        let choices = BTreeMap::from([("connections/a".into(), Choice::Local)]);
        let (upgraded, conflicts) = managed::merge(None, &local, &remote, &choices, None, false);
        assert!(conflicts.is_empty());
        assert_eq!(upgraded.version, version);
        validate(&upgraded).unwrap();

        local.remove("connections/a");
        assert_eq!(record_version(&local), 2);
        let (deleted, conflicts) = managed::merge(
            Some(&upgraded),
            &local,
            &upgraded,
            &BTreeMap::new(),
            None,
            false,
        );
        assert!(conflicts.is_empty());
        assert_eq!(deleted.version, version);
        assert!(deleted.tombstones.contains("connections/a"));
        validate(&deleted).unwrap();
    }

    #[test]
    fn independent_edits_converge_and_replay_is_idempotent() {
        let base = fixture();
        let mut l = base.records.clone();
        let mut r = base.clone();
        l.insert("settings/theme".into(), json!("dark"));
        r.records.get_mut("connections/a").unwrap()["name"] = json!("Renamed");
        let (merged, conflicts) = merge(Some(&base), &l, &r, &BTreeMap::new());
        assert!(conflicts.is_empty());
        assert_eq!(merged.records["settings/theme"], "dark");
        assert_eq!(merged.records["connections/a"]["name"], "Renamed");
        assert_eq!(
            merge(Some(&merged), &merged.records, &merged, &BTreeMap::new()).0,
            merged
        );
    }
    #[test]
    fn deletion_propagates_but_offline_edit_needs_choice() {
        let base = fixture();
        let mut remote = base.clone();
        remote.records.remove("connections/a");
        remote.tombstones.insert("connections/a".into());
        let (merged, c) = merge(Some(&base), &base.records, &remote, &BTreeMap::new());
        assert!(c.is_empty());
        assert!(!merged.records.contains_key("connections/a"));
        let mut local = base.records.clone();
        local.get_mut("connections/a").unwrap()["host"] = json!("other");
        assert_eq!(
            merge(Some(&base), &local, &remote, &BTreeMap::new())
                .1
                .len(),
            1
        );
        assert_eq!(merge(None, &local, &remote, &BTreeMap::new()).1.len(), 1);
    }
    #[test]
    fn rename_and_new_child_keep_stable_parent() {
        let mut base = fixture();
        base.records.insert(
            "folders/f".into(),
            json!({"name":"Work","parentId":"$root"}),
        );
        let mut remote = base.clone();
        remote.records.get_mut("folders/f").unwrap()["name"] = json!("Office");
        let mut local = base.records.clone();
        local.insert("connections/b".into(), json!({"name":"B","folderId":"f"}));
        let (merged, c) = merge(Some(&base), &local, &remote, &BTreeMap::new());
        assert!(c.is_empty());
        validate(&merged).unwrap();
        assert_eq!(merged.records["connections/b"]["folderId"], "f");
    }
    #[test]
    fn dangling_parent_has_explicit_group_resolution() {
        let mut base = fixture();
        base.records.insert(
            "folders/f".into(),
            json!({"name":"Work","parentId":"$root"}),
        );
        let mut remote = base.clone();
        remote.records.remove("folders/f");
        remote.tombstones.insert("folders/f".into());
        let mut local = base.records.clone();
        local.insert("connections/b".into(), json!({"folderId":"f"}));
        assert!(merge(Some(&base), &local, &remote, &BTreeMap::new())
            .1
            .iter()
            .any(|c| c.key == "@relationships"));
        let (merged, c) = merge(
            Some(&base),
            &local,
            &remote,
            &BTreeMap::from([("@relationships".into(), Choice::Local)]),
        );
        assert!(c.is_empty());
        validate(&merged).unwrap();
    }
    #[test]
    fn routing_binding_ignores_cosmetics_but_includes_proxy() {
        let mut records = fixture().records;
        let before = binding(&records, "connections/a");
        records.get_mut("connections/a").unwrap()["name"] = json!("Rename");
        assert_eq!(before, binding(&records, "connections/a"));
        records.get_mut("connections/a").unwrap()["proxyHost"] = json!("another");
        assert_ne!(before, binding(&records, "connections/a"));
    }

    #[test]
    fn routing_binding_ignores_hop_tuning_in_connections_and_profiles() {
        for owner in ["connections/a", "profiles/p"] {
            let mut records = fixture().records;
            records.get_mut("connections/a").unwrap()["profileId"] = json!("p");
            records.insert("profiles/p".into(), json!({"name":"Profile"}));
            records.get_mut(owner).unwrap()["jumpHosts"] = json!([
                {"host":"jump","port":22,"username":"user","authMethod":"publickey"}
            ]);
            let before = binding(&records, "connections/a");
            for (field, value) in [
                ("keepAliveInterval", json!(90)),
                ("compression", json!(true)),
                ("connectTimeout", json!(60)),
                ("keepAlive", json!(false)),
                ("serverAliveCountMax", json!(8)),
                ("requireKnownHostKey", json!(true)),
                ("identitiesOnly", json!(false)),
                ("privateKeyPath", json!("/device/key")),
            ] {
                records.get_mut(owner).unwrap()["jumpHosts"][0][field] = value;
                assert_eq!(
                    before,
                    binding(&records, "connections/a"),
                    "{owner}: {field}"
                );
            }
        }
    }

    #[test]
    fn routing_binding_tracks_ordered_hop_authentication_in_connections_and_profiles() {
        for owner in ["connections/a", "profiles/p"] {
            let mut records = fixture().records;
            records.get_mut("connections/a").unwrap()["profileId"] = json!("p");
            records.insert("profiles/p".into(), json!({"name":"Profile"}));
            records.get_mut(owner).unwrap()["jumpHosts"] = json!([
                {"host":"jump","port":22,"username":"user","authMethod":"publickey"},
                {"host":"second","port":22,"username":"user","authMethod":"publickey"}
            ]);
            let before = binding(&records, "connections/a");
            for (field, value) in [
                ("host", json!("other")),
                ("port", json!(2222)),
                ("addressFamily", json!("inet6")),
                ("username", json!("other")),
                ("authMethod", json!("password")),
            ] {
                let mut changed = records.clone();
                changed.get_mut(owner).unwrap()["jumpHosts"][0][field] = value;
                assert_ne!(
                    before,
                    binding(&changed, "connections/a"),
                    "{owner}: {field}"
                );
            }
            records.get_mut(owner).unwrap()["jumpHosts"]
                .as_array_mut()
                .unwrap()
                .reverse();
            assert_ne!(before, binding(&records, "connections/a"));
        }
    }

    #[test]
    fn deleted_connection_and_projected_override_retire_together() {
        let mut base = fixture();
        base.records
            .insert("monitors/a".into(), json!({"columns":2,"modules":[]}));
        let mut local = base.records.clone();
        local.remove("connections/a");
        local.remove("monitors/a");
        local.insert("settings/theme".into(), json!("dark"));
        let (merged, conflicts) = merge(Some(&base), &local, &base, &BTreeMap::new());
        assert!(conflicts.is_empty());
        validate(&merged).unwrap();
        assert!(merged.tombstones.contains("connections/a"));
        assert!(merged.tombstones.contains("monitors/a"));
        assert_eq!(merged.records["settings/theme"], "dark");
    }
}
