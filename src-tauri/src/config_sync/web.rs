//! Web entries have no authentication record. Only the direct browser
//! destination and display metadata can travel in the public configuration.
use super::model::{Records, Snapshot};
use serde_json::{json, Value};
use tauri::Url;

pub(super) fn needs_v4(records: &Records) -> bool {
    records
        .iter()
        .any(|(key, row)| key.starts_with("connections/") && row["protocol"] == "WEB")
}

pub(super) fn validate(snapshot: &Snapshot) -> Result<(), String> {
    for (key, row) in &snapshot.records {
        if !(key.starts_with("connections/") || key.starts_with("profiles/")) {
            continue;
        }
        if row["jumpHosts"].as_array().is_some_and(|hops| {
            hops.iter()
                .any(|hop| hop["protocol"] == "WEB" || hop.get("web").is_some())
        }) {
            return Err("SYNC_INVALID_DATA".into());
        }
        if row["protocol"] != "WEB" && row.get("web").is_none() {
            continue;
        }
        if snapshot.version < 4 {
            return Err("SYNC_VERSION".into());
        }
        if !key.starts_with("connections/") || row["protocol"] != "WEB" || !valid_public_fields(row)
        {
            return Err("SYNC_INVALID_DATA".into());
        }

        // The frontend canonicalizes the URL. Check the destination again
        // before merging so the projected address cannot misrepresent it.
        let web = row["web"].as_object().ok_or("SYNC_INVALID_DATA")?;
        let raw = web
            .get("url")
            .and_then(Value::as_str)
            .ok_or("SYNC_INVALID_DATA")?;
        let url = Url::parse(raw).map_err(|_| "SYNC_INVALID_DATA")?;
        if web.len() != 2
            || row["web"]["route"] != json!({"kind":"direct"})
            || !matches!(url.scheme(), "http" | "https")
            || raw.contains('\\')
            || url.as_str() != raw
            || !url.username().is_empty()
            || url.password().is_some()
            || contains_secret(&url)
            || url.host_str() != row["host"].as_str()
            || url.port() == Some(0)
            || url.port_or_known_default().map(u64::from) != row["port"].as_u64()
        {
            return Err("SYNC_INVALID_DATA".into());
        }
    }
    Ok(())
}

// Keep in sync with parseWebUrl in src/lib/web-connection.ts. Query pairs
// decode parameter names, including percent-encoded keys.
fn contains_secret(url: &Url) -> bool {
    fn sensitive_query(url: &Url) -> bool {
        url.query_pairs().any(|(key, _)| {
            matches!(
                key.to_ascii_lowercase().as_str(),
                "token"
                    | "code"
                    | "authorization"
                    | "password"
                    | "passwd"
                    | "sig"
                    | "signature"
                    | "x-amz-signature"
                    | "x-goog-signature"
                    | "accesstoken"
                    | "access_token"
                    | "access-token"
                    | "refreshtoken"
                    | "refresh_token"
                    | "refresh-token"
                    | "idtoken"
                    | "id_token"
                    | "id-token"
                    | "apikey"
                    | "api_key"
                    | "api-key"
                    | "clientsecret"
                    | "client_secret"
                    | "client-secret"
            )
        })
    }
    if sensitive_query(url) {
        return true;
    }
    let Some(fragment) = url.fragment() else {
        return false;
    };
    // OAuth callbacks may carry parameters in #token=… or #/login?code=….
    let mut parsed = url.clone();
    let mut inspect = |query: &str| {
        parsed.set_query(Some(query.strip_prefix('?').unwrap_or(query)));
        sensitive_query(&parsed)
    };
    inspect(fragment)
        || fragment
            .split_once('?')
            .is_some_and(|(_, query)| inspect(query))
}

fn valid_public_fields(row: &Value) -> bool {
    row["username"] == ""
        && row["name"].as_str().is_some_and(|s| !s.trim().is_empty())
        && row["folderId"].is_string()
        && row.as_object().is_some_and(|fields| {
            fields.iter().all(|(key, value)| match key.as_str() {
                "protocol" | "web" | "name" | "username" | "host" | "port" | "folderId" => true,
                "description" | "notes" | "color" => value.is_string(),
                // Preserve integer ordering across the JavaScript boundary.
                "sortOrder" => value.as_u64().is_some_and(|n| n < (1_u64 << 53)),
                "favorite" => value.is_boolean(),
                "tags" => value
                    .as_array()
                    .is_some_and(|tags| tags.iter().all(Value::is_string)),
                _ => false,
            })
        })
}
