//! Login consent is separate from schema upgrade consent. The plan pins local
//! records and a remote revision. Choices pin the remaining merge inputs.
use super::model::{Choice, Records};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoginConsent {
    plan_id: String,
    choices: BTreeMap<String, Choice>,
    affected: BTreeSet<String>,
}

pub(super) fn has_policy(row: &Value) -> bool {
    row.get("loginPolicy").is_some()
        || row.get("tunnelLoginPolicy").is_some()
        || row["jumpHosts"]
            .as_array()
            .is_some_and(|hops| hops.iter().any(|hop| hop.get("loginPolicy").is_some()))
}

pub(super) fn validate(row: &Value, version: u32) -> Result<(), String> {
    if version < 6 && has_policy(row) {
        return Err("SYNC_VERSION".into());
    }
    let valid =
        |field: Option<&Value>| field.is_none_or(|v| matches!(v.as_str(), Some("auto" | "manual")));
    if !valid(row.get("loginPolicy"))
        || !valid(row.get("tunnelLoginPolicy"))
        || row["jumpHosts"].as_array().is_some_and(|hops| {
            hops.iter()
                .any(|hop| !valid(hop.get("loginPolicy")) || hop.get("tunnelLoginPolicy").is_some())
        })
    {
        return Err("SYNC_INVALID_DATA".into());
    }
    Ok(())
}

// Count restrictions per role and account, including repeated hops. Reordering
// hops or converting a legacy tunnel must not transfer consent by array index.
// Mirror login-policy-review.ts. Count explicit restrictions separately so
// replacing "manual" with a currently restrictive default also needs review.
fn restrictions(row: &Value) -> BTreeMap<String, (usize, usize)> {
    let mut counts = BTreeMap::new();
    if !matches!(row["protocol"].as_str(), None | Some("SSH" | "SFTP")) {
        return counts;
    }
    let mut add = |target: bool, node: &Value| {
        let ssh_target = target && row["protocol"] != "SFTP";
        let explicit = (!target || ssh_target) && node["loginPolicy"] == "manual";
        let manual = explicit
            || node["authMethod"] == "keyboard-interactive"
            || (node.get("loginPolicy").is_none() && ssh_target && row["terminalOnly"] == true);
        if manual {
            let key = json!([target, node["host"], node["port"], node["username"]]).to_string();
            let count = counts.entry(key).or_insert((0, 0));
            count.0 += 1;
            count.1 += usize::from(explicit);
        }
    };
    add(true, row);
    if let Some(hops) = row["jumpHosts"].as_array() {
        for hop in hops {
            add(false, hop);
        }
    } else if row["tunnelEnabled"] == true {
        let mut hop = json!({
            "host": row["tunnelHost"], "port": row["tunnelPort"].as_u64().unwrap_or(22),
            "username": row["tunnelUsername"], "authMethod": row["tunnelAuthMethod"],
        });
        if let Some(policy) = row.get("tunnelLoginPolicy") {
            hop["loginPolicy"] = policy.clone();
        }
        add(false, &hop);
    }
    counts
}

fn affected(local: &Records, candidate: &Records) -> BTreeSet<String> {
    local
        .iter()
        .filter(|(key, _)| key.starts_with("connections/") || key.starts_with("profiles/"))
        .filter(|(key, row)| {
            let before = restrictions(row);
            if before.is_empty() {
                return false;
            }
            let after = candidate.get(*key).map(restrictions).unwrap_or_default();
            before.into_iter().any(|(endpoint, (total, explicit))| {
                let remaining = after.get(&endpoint).copied().unwrap_or_default();
                remaining.0 < total || remaining.1 < explicit
            })
        })
        .map(|(key, _)| key.clone())
        .collect()
}

pub(super) fn require_consent(
    plan_id: &str,
    choices: &BTreeMap<String, Choice>,
    local: &Records,
    candidate: &Records,
    consent: Option<&LoginConsent>,
) -> Result<(), String> {
    let changes = affected(local, candidate);
    if changes.is_empty() && consent.is_none() {
        return Ok(());
    }
    let consent = consent.ok_or("SYNC_LOGIN_POLICY")?;
    if consent.plan_id != plan_id || &consent.choices != choices || consent.affected != changes {
        return Err("SYNC_STALE".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consent_matches_only_the_selected_merge_in_this_plan() {
        let key = "connections/a".to_string();
        let mut local = Records::new();
        local.insert(
            key.clone(),
            json!({"jumpHosts":[
                {"host":"gw","port":22,"username":"ops","loginPolicy":"manual"}
            ]}),
        );
        let mut remote = local.clone();
        remote.get_mut(&key).unwrap()["jumpHosts"][0]["username"] = json!("other");
        let choices = BTreeMap::from([(key.clone(), Choice::Remote)]);
        let consent = LoginConsent {
            plan_id: "plan".into(),
            choices: choices.clone(),
            affected: BTreeSet::from([key]),
        };
        let check = |plan, selected: &BTreeMap<_, _>, approval| {
            require_consent(plan, selected, &local, &remote, approval)
        };
        assert_eq!(
            check("plan", &choices, None),
            Err("SYNC_LOGIN_POLICY".into())
        );
        assert_eq!(check("plan", &choices, Some(&consent)), Ok(()));
        assert_eq!(
            check("other", &choices, Some(&consent)),
            Err("SYNC_STALE".into())
        );
        assert_eq!(
            check("plan", &BTreeMap::new(), Some(&consent)),
            Err("SYNC_STALE".into())
        );
    }

    #[test]
    fn checks_each_manual_restriction_even_when_others_remain() {
        let key = "profiles/x".to_string();
        let local = Records::from([(
            key.clone(),
            json!({
                "terminalOnly":true, "tunnelEnabled":true, "tunnelHost":"gw",
                "tunnelAuthMethod":"keyboard-interactive"
            }),
        )]);
        let mut candidate = Records::from([(
            key.clone(),
            json!({
                "terminalOnly":true, "jumpHosts":[{"host":"gw","port":22,"loginPolicy":"manual"}]
            }),
        )]);
        assert!(affected(&local, &candidate).is_empty());
        candidate.get_mut(&key).unwrap()["loginPolicy"] = json!("auto");
        assert!(affected(&local, &candidate).contains(&key));
        assert!(affected(&local, &Records::new()).contains(&key));
        let mut two = candidate.clone();
        let hops = two.get_mut(&key).unwrap()["jumpHosts"]
            .as_array_mut()
            .unwrap();
        hops.push(hops[0].clone());
        assert!(affected(&two, &candidate).contains(&key));
        assert!(affected(&candidate, &two).is_empty());
    }
}
