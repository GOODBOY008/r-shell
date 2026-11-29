//! Remember the exact sync spaces in which this device participated. The same
//! public fingerprint can independently be in a different bucket or directory.
use super::{managed, model::Snapshot, settings::Target};
use crate::managed_keys::VaultSnapshot;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Spaces(Vec<Space>);

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Space {
    target: Target,
    vault_id: String,
    // None is confirmed participation. A proof records a conditional publication
    // that might have reached the provider just before the process/connection died.
    keys: BTreeMap<String, Option<String>>,
}

impl Space {
    fn matches(&self, target: &Target, vault_id: &str) -> bool {
        self.target.same_vault(target) && self.vault_id == vault_id
    }
}

impl Spaces {
    pub fn observe(&mut self, target: &Target, remote: &Snapshot) {
        self.0.retain_mut(|space| {
            if !space.target.same_vault(target) {
                return true;
            }
            if space.vault_id != remote.vault_id {
                return false;
            }
            space.keys.retain(|id, pending| {
                let Some(record) = remote.records.get(&managed::key_name(id)) else {
                    return false;
                };
                if pending.as_ref().is_some_and(|proof| {
                    Some(proof.as_str()) != record.get("proof").and_then(Value::as_str)
                }) {
                    return false;
                }
                *pending = None;
                true
            });
            !space.keys.is_empty()
        });
    }

    // Narrow a global withdrawal intent to the current space and acknowledge it
    // only after every previously participating target is clean.
    pub fn scope_withdrawals(
        &self,
        target: &Target,
        remote: &Snapshot,
        vault: &mut VaultSnapshot,
    ) -> BTreeSet<String> {
        let pending = std::mem::take(&mut vault.withdrawals);
        vault.local_only.extend(pending.iter().cloned());
        let mut finished = pending.clone();
        for space in &self.0 {
            if space.matches(target, &remote.vault_id) {
                vault.withdrawals.extend(
                    space
                        .keys
                        .keys()
                        .filter(|id| pending.contains(*id))
                        .cloned(),
                );
            } else {
                finished.retain(|id| !space.keys.contains_key(id));
            }
        }
        finished
    }

    pub fn participating(
        &mut self,
        target: &Target,
        candidate: &Snapshot,
        vault: &VaultSnapshot,
        before_write: bool,
    ) {
        let mut touched = BTreeMap::new();
        for (name, record) in &candidate.records {
            let Some(id) = name.strip_prefix("managedKeys/") else {
                continue;
            };
            if vault.local_only.contains(id) || vault.withdrawals.contains(id) {
                continue;
            }
            // Write-ahead receipts only for material we own. Downloaded keys
            // become participants when the received batch is ready to apply.
            if before_write && !vault.keys.contains_key(id) {
                continue;
            }
            let Some(proof) = record.get("proof").and_then(Value::as_str) else {
                continue;
            };
            touched.insert(id.to_owned(), before_write.then(|| proof.to_owned()));
        }
        let existing = self
            .0
            .iter_mut()
            .find(|s| s.matches(target, &candidate.vault_id));
        if let Some(space) = existing {
            if !before_write {
                space
                    .keys
                    .retain(|id, _| candidate.records.contains_key(&managed::key_name(id)));
            }
            for (id, receipt) in touched {
                if before_write {
                    space.keys.entry(id).or_insert(receipt);
                } else {
                    space.keys.insert(id, receipt);
                }
            }
        } else if !touched.is_empty() {
            self.0.push(Space {
                target: target.clone(),
                vault_id: candidate.vault_id.clone(),
                keys: touched,
            });
        }
        self.0.retain(|s| !s.keys.is_empty());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn target(name: &str) -> Target {
        Target::WebDav {
            url: format!("https://example.test/{name}"),
            username: "u".into(),
        }
    }
    fn remote() -> Snapshot {
        let mut snap = Snapshot {
            version: 2,
            vault_id: "same-vault-even-if-copied".into(),
            ..Default::default()
        };
        snap.records
            .insert(managed::key_name("one"), json!({"proof":"key-encoding"}));
        snap
    }
    fn intent() -> VaultSnapshot {
        VaultSnapshot {
            withdrawals: ["one".to_owned()].into(),
            ..Default::default()
        }
    }
    #[test]
    fn independent_spaces_with_the_same_key_and_vault_id_are_never_revoked() {
        let first = target("first");
        let other = target("other");
        let mut snapshot = remote();
        let mut spaces = Spaces::default();
        spaces.participating(&first, &snapshot, &VaultSnapshot::default(), false);
        let mut pending = intent();
        spaces.observe(&other, &snapshot);
        assert!(spaces
            .scope_withdrawals(&other, &snapshot, &mut pending)
            .is_empty());
        assert!(pending.withdrawals.is_empty());
        assert!(pending.local_only.contains("one"));
        let (preserved, _) = managed::merge(
            None,
            &Default::default(),
            &snapshot,
            &Default::default(),
            Some(&pending),
            false,
        );
        assert_eq!(preserved.records, snapshot.records);

        // Opting this same device into the other space too makes both locations
        // eligible. Withdrawing from one retains the local intent for the other.
        spaces.participating(&other, &snapshot, &VaultSnapshot::default(), false);
        let mut pending = intent();
        assert!(spaces
            .scope_withdrawals(&first, &snapshot, &mut pending)
            .is_empty());
        assert!(pending.withdrawals.contains("one"));
        snapshot.records.remove(&managed::key_name("one"));
        spaces.observe(&first, &snapshot);
        let mut pending = intent();
        assert!(spaces
            .scope_withdrawals(&other, &remote(), &mut pending)
            .contains("one"));
        assert!(pending.withdrawals.contains("one"));
    }

    #[test]
    fn ambiguous_upload_receipt_only_confirms_the_key_that_reached_that_target() {
        let target = target("origin");
        let remote = remote();
        let receipt = Space {
            target: target.clone(),
            vault_id: remote.vault_id.clone(),
            keys: BTreeMap::from([("one".to_string(), Some("key-encoding".to_owned()))]),
        };
        let mut matching = Spaces(vec![receipt.clone()]);
        matching.observe(&target, &remote);
        let mut withdraw = intent();
        matching.scope_withdrawals(&target, &remote, &mut withdraw);
        assert!(withdraw.withdrawals.contains("one"));
        let mut different = remote.clone();
        different
            .records
            .get_mut(&managed::key_name("one"))
            .unwrap()["proof"] = json!("unrelated other encoding");
        let mut unresolved = Spaces(vec![receipt]);
        unresolved.observe(&target, &different);
        let mut withdraw = intent();
        unresolved.scope_withdrawals(&target, &different, &mut withdraw);
        assert!(withdraw.withdrawals.is_empty());
    }
}
