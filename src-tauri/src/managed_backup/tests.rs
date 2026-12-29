use super::*;
use openssl::{rsa::Rsa, symm::Cipher};
use serde_json::json;

const EXPORT_PHRASE: &str = "managed backup fixture";

fn encrypted_test_key() -> String {
    let key = Rsa::generate(2048).unwrap();
    String::from_utf8(
        key.private_key_to_pem_passphrase(Cipher::aes_256_cbc(), b"key fixture")
            .unwrap(),
    )
    .unwrap()
}

/// Emit the same public envelope and bound key block that the webview writes.
fn fixture(root: &Path, authorized_key: Option<&Path>) -> serde_json::Value {
    let vault = Vault::for_test(root.join("writer/vault.enc"), [31; 32]);
    let key = vault
        .import(
            encrypted_test_key(),
            "Shared deployment key".into(),
            Some("key fixture".into()),
            true,
            true,
            None,
        )
        .unwrap();
    vault
        .import(
            encrypted_test_key(),
            "Only on this machine".into(),
            Some("key fixture".into()),
            true,
            false,
            None,
        )
        .unwrap();
    let configuration = json!({"connections":{"connections":[
        {"host":"one.test","managedKeyId":key.id},{"host":"two.test","managedKeyId":key.id}
    ],"folders":[]}});
    let metadata =
        json!({"appVersion":"fixture","data":configuration,"exportedAt":"fixture","version":2})
            .to_string();
    if let Some(path) = authorized_key {
        fs::write(
            path,
            format!(
                "{}\n",
                vault.snapshot(false).unwrap().keys[&key.id].public_key
            ),
        )
        .unwrap();
    }
    let ids = BTreeSet::from([key.id]);
    assert!(
        matches!(export_keys(&vault, EXPORT_PHRASE, &metadata, false, &BTreeSet::new()), Err(e) if e == "BACKUP_KEYS_CHANGED")
    );
    let sealed = export_keys(&vault, EXPORT_PHRASE, &metadata, false, &ids).unwrap();
    let mut output = json!({"kind":"r-shell-config","version":2,"appVersion":"fixture","exportedAt":"fixture","configuration":configuration});
    output["configuration"]["managedKeys"] = sealed.into();
    output
}

fn verify_fixture(root: &Path, mut envelope: serde_json::Value) -> Vault {
    assert!(envelope.get("data").is_none());
    let sealed = envelope["configuration"]
        .as_object_mut()
        .unwrap()
        .remove("managedKeys")
        .unwrap();
    let sealed = sealed.as_str().unwrap();
    let metadata = json!({"appVersion":"fixture","data":envelope["configuration"],"exportedAt":"fixture","version":2}).to_string();
    assert!(open_keys("wrong", sealed, &metadata, true).is_err());
    assert!(open_keys(
        EXPORT_PHRASE,
        sealed,
        &metadata.replace("one.test", "other.test"),
        true
    )
    .is_err());
    let keys = open_keys(EXPORT_PHRASE, sealed, &metadata, true).unwrap();
    assert_eq!(keys.len(), 1);
    assert!(keys[0].encrypted && keys[0].passphrase.is_none());
    let target = Vault::for_test(root.join("reader/vault.enc"), [71; 32]);
    target.restore_missing("backup-fixture", keys).unwrap();
    let available = target.snapshot(false).unwrap().keys;
    for host in envelope["configuration"]["connections"]["connections"]
        .as_array()
        .unwrap()
    {
        let entry = &available[host["managedKeyId"].as_str().unwrap()];
        assert!(
            Rsa::private_key_from_pem_passphrase(entry.text.as_bytes(), b"key fixture").is_ok()
        );
    }
    target
}

#[test]
fn portable_backup_binds_both_connections_and_excludes_device_only_secrets() {
    let dir = tempfile::tempdir().unwrap();
    verify_fixture(dir.path(), fixture(dir.path(), None));
}

/// Exercise the key transported in the backup against both disposable OpenSSH
/// servers. Only the public key from the writer goes into authorized_keys.
async fn connect_restored_hosts(vault: Vault, configuration: &serde_json::Value) {
    use crate::managed_keys::ManagedAuth;
    use crate::sftp_client::SftpConfig;
    use crate::ssh::{auto_auth::AuthReply, AuthMethod, HostKeyPolicy, SshClient, SshConfig};

    for record in configuration["connections"]["connections"]
        .as_array()
        .unwrap()
    {
        let host = record["host"].as_str().unwrap();
        let id = record["managedKeyId"].as_str().unwrap();
        let reply = AuthReply {
            endpoint: "target".into(),
            managed_key_id: Some(id.into()),
            key_path: id.into(),
            key_digest: Some(id.into()),
            passphrase: Some("key fixture".into()),
            ..Default::default()
        };
        let auth_method = AuthMethod::ManagedKey {
            id: id.into(),
            revision: vault.revision_for_key(id).unwrap(),
            runtime: Some(ManagedAuth::new(
                vault.clone(),
                "fixture".into(),
                "target".into(),
                Some(reply),
                None,
            )),
        };
        let session = SshConfig {
            host: host.into(),
            port: 22,
            username: "target".into(),
            auth_method: auth_method.clone(),
            compression: false,
            keepalive_interval: None,
            keepalive_max: None,
            proxy: None,
            tunnel: None,
            host_key_policy: HostKeyPolicy::Off,
            require_known_host_key: false,
            connect_timeout: 10,
            x11: None,
            terminal_only: false,
        };
        let mut client = SshClient::new();
        client.connect(&session).await.unwrap();
        assert_eq!(
            client.execute_command("whoami").await.unwrap().trim(),
            "target"
        );
        client.disconnect().await.unwrap();
        let manager = crate::ConnectionManager::new();
        let sftp = SftpConfig {
            host: host.into(),
            port: 22,
            username: "target".into(),
            auth_method,
            tunnel: None,
            options: None,
            host_key_policy: HostKeyPolicy::Off,
            require_known_host_key: false,
            connect_timeout: 10,
        };
        manager
            .create_sftp_connection("fixture".into(), sftp)
            .await
            .unwrap();
        assert!(
            !crate::remote_editor::read_file(&manager, "fixture", "/etc/os-release")
                .await
                .unwrap()
                .unwrap()
                .is_empty()
        );
        manager.close_sftp_connection("fixture").await.unwrap();
    }
}

/// Execute once on the source OS and once on the receiving OS, sharing
/// only the encrypted fixture. No existing SSH credentials are consulted.
#[tokio::test]
#[ignore = "requires RSHELL_KEY_BACKUP_WRITE or RSHELL_KEY_BACKUP_READ on two OSes"]
async fn exchange_backup_between_operating_systems() {
    let dir = tempfile::tempdir().unwrap();
    if let Ok(path) = std::env::var("RSHELL_KEY_BACKUP_WRITE") {
        let public = std::env::var_os("RSHELL_KEY_BACKUP_PUBLIC").map(PathBuf::from);
        fs::write(
            path,
            serde_json::to_vec(&fixture(dir.path(), public.as_deref())).unwrap(),
        )
        .unwrap();
    } else {
        let path = std::env::var("RSHELL_KEY_BACKUP_READ").unwrap();
        let archive: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        let vault = verify_fixture(dir.path(), archive.clone());
        if std::env::var_os("RSHELL_KEY_BACKUP_SSH").is_some() {
            connect_restored_hosts(vault, &archive["configuration"]).await;
        }
    }
}

#[test]
fn interrupted_restore_selects_the_image_committed_with_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::for_test(dir.path().join("device/vault.enc"), [3; 32]);
    let envelope = fixture(dir.path(), None);
    let source = verify_fixture(dir.path(), envelope);
    let keys: Vec<_> = source.snapshot(false).unwrap().keys.into_values().collect();
    let before = StorageImage::from([("connections".to_owned(), None)]);
    let after = StorageImage::from([("connections".to_owned(), Some("restored hosts".to_owned()))]);
    let stage = |after: Option<StorageImage>, keys: Vec<PortableKey>| Journal {
        id: "operation".into(),
        before: before.clone(),
        after,
        keys,
    };
    let recover = |journal: Journal| journal.recovery(|id| vault.has_applied(id)).unwrap();
    assert_eq!(recover(stage(None, keys.clone())).image, before);
    assert_eq!(
        recover(stage(Some(after.clone()), keys.clone())).image,
        before
    );
    vault.restore_missing("operation", keys.clone()).unwrap();
    assert_eq!(recover(stage(Some(after.clone()), keys)).image, after);
    assert!(
        stage(Some(after), vec![])
            .recovery(|_| panic!("reference-only import touched the vault"))
            .unwrap()
            .committed
    );
}
